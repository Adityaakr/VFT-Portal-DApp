import type { HexString } from '@gear-js/api'
import type { KeyringPair } from '@polkadot/keyring/types'

import type { DailyBudget } from './rate-limit.ts'
import { describeError, isPoolRefusal, withTimeout } from './util.ts'

export { withTimeout }

export type LaunchView = {
	state: string
	step: string
	ready_at: number | string
	fail_retryable: boolean
	fail_reason?: string
	failed_since: number | string | null
	graduation_timeout_blocks: number | string
	busy: { stuck: boolean; expires_at: number | string } | null
	lock: boolean
	lock_expires_at: number | string
	liquidity_added: boolean
	pre_add_balances: unknown | null
	/** The message holding the lock (contract 2026-12); not used by the keeper. */
	lock_owner?: unknown
	deposit_sent_at?: number | string
	/** The RivrDEX pair (contract 2026-12). */
	pair?: string
	/** The LP token was paused at `BurnLp`: the LP waits in the launchpad for `BurnDeferredLp` (P3-04). */
	lp_burn_deferred?: boolean
}

export type KeeperAction = 'graduate' | 'unwind' | 'reconcile' | 'burnlp' | 'none'

/**
 * Mirrors `GradStep::is_unwindable`: a failure up to and including AddLiquidity can still be
 * unwound. The contract has the last word; a `NotUnwindable` rejection is an ordinary failure.
 */
const UNWINDABLE_STEPS = ['WrapVara', 'FindOrCreatePair', 'ApproveToken', 'ApproveWvara', 'AddLiquidity']

/** States in which the keeper has nothing left to do. A trade in flight still needs a Reconcile. */
const TERMINAL_STATES = ['Graduated', 'Aborted']
/**
 * States the keeper drives forward. `Stuck` (the pair kept the pool's wVARA) is never graduated
 * (`Graduate` refuses it); like `Failed` it is unwound once its timeout has passed. Anything else
 * (Trading, or a state it does not know) only waits.
 */
const ACTIVE_STATES = ['Ready', 'Graduating', 'Failed', 'Stuck']

/**
 * Panics that mean another message holds the launch right now (a graduation lock, a trade or a
 * wrap in flight, a reconcile). They are the contract's own panic texts; the keeper did not
 * cause them, so they never slow it down.
 */
const CONTENTION_PANICS = ['GraduationInProgress', 'TradeInProgress', 'ReconcileInProgress']
/**
 * Another launch holds the program-wide wVARA lock or has a deposit outstanding (for up to
 * ~3 000 blocks). Nobody is racing this launch: retry on the next pass, no backoff, no tip rise.
 */
const WAIT_PANICS = ['WvaraBusy']
/** `CallError::LockLost`: our message's lock expired and another call took over (a race). */
const LOCK_LOST = 'the lock expired and another call took over'
/** `CallError::Retry`: nothing landed and nothing changed; the step simply runs again. */
const NOTHING_LANDED = 'nothing landed; run the step again'

export function isContention(message: string): boolean {
	return CONTENTION_PANICS.some((p) => message.includes(p))
}

export function isWait(message: string): boolean {
	return WAIT_PANICS.some((p) => message.includes(p))
}

/** The `GraduationFailed` payload of a reply error, however sails-js cased the variant. */
function graduationFailure(err: unknown): { step?: unknown; reason?: unknown; retryable?: unknown } | undefined {
	const e = err as Record<string, { step?: unknown; reason?: unknown; retryable?: unknown }> | null
	return e?.graduationFailed ?? e?.GraduationFailed
}

/**
 * Backoff per key (`token:action`) so an action that keeps failing does not burn gas every
 * block. The first `fastRetries` failures are retried at once (in the next block); after that
 * the delay doubles from `baseMs`. From `maxFailures` on, the key is retried every `maxMs`.
 * Failures the keeper did not cause (`contended`) never grow the delay.
 */
export class Backoff {
	private state = new Map<string, { failures: number; nextAt: number }>()

	constructor(
		private readonly baseMs = 6_000,
		private readonly maxMs = 3_600_000,
		private readonly maxFailures = 12,
		private readonly now: () => number = Date.now,
		private readonly fastRetries = 0
	) {}

	ready(key: string): boolean {
		const s = this.state.get(key)
		return !s || this.now() >= s.nextAt
	}

	failed(key: string) {
		const failures = this.failures(key) + 1
		const delay =
			failures <= this.fastRetries
				? 0
				: failures >= this.maxFailures
					? this.maxMs
					: Math.min(this.maxMs, this.baseMs * 2 ** (failures - this.fastRetries))
		this.state.set(key, { failures, nextAt: this.now() + delay })
	}

	/** Someone else held the launch: try again at once, without counting it as our failure. */
	contended(key: string) {
		this.state.set(key, { failures: this.failures(key), nextAt: 0 })
	}

	/** Clears the failures; `minGapMs` keeps the key parked for that long all the same. */
	succeeded(key: string, minGapMs = 0) {
		if (minGapMs > 0) this.state.set(key, { failures: 0, nextAt: this.now() + minGapMs })
		else this.state.delete(key)
	}

	/** Forgets the failures, e.g. once a failure turns out to be someone else's. */
	reset(key: string) {
		this.state.delete(key)
	}

	failures(key: string): number {
		return this.state.get(key)?.failures ?? 0
	}

	/** Failing for so long that an operator should look. */
	alerting(key: string): boolean {
		return this.failures(key) >= this.maxFailures
	}
}

/**
 * What the keeper should do for one launch. Pure so it can be tested without a chain.
 * Graduation is permissionless; the keeper exists only so nobody has to remember to call it.
 */
export function decide(launch: LaunchView, head: number): KeeperAction {
	// A trade whose reply timed out, or whose message died after sending, waits for Reconcile.
	if (launch.busy) return launch.busy.stuck || head >= Number(launch.busy.expires_at) ? 'reconcile' : 'none'
	// A lock past its expiry was abandoned by a trapped message; the next call resumes the step.
	if (launch.lock && head < Number(launch.lock_expires_at)) return 'none'
	switch (launch.state) {
		// A launch that reached its target is always listed: time alone never unwinds it.
		case 'Ready':
		case 'Graduating':
			return 'graduate'
		case 'Failed': {
			// A failure anyone can force is retried for the whole timeout; only then, and only
			// while the pool VARA can still be pulled back, is the launch unwound.
			// Once our AddLiquidity may have reached the pair, the VARA is no longer ours to pull back.
			const unwindable =
				UNWINDABLE_STEPS.includes(launch.step) && !launch.liquidity_added && launch.pre_add_balances === null
			if (timedOut(launch, head) && unwindable) return 'unwind'
			return launch.fail_retryable ? 'graduate' : 'none'
		}
		// The pair kept the pool: `Graduate` refuses, RivrDEX has the timeout to give the wVARA
		// back, then the launch is unwound with whatever came back.
		case 'Stuck':
			return timedOut(launch, head) ? 'unwind' : 'none'
		// Listed, but RivrDEX had paused the LP token at BurnLp: the LP still has to reach the
		// dead address. `BurnDeferredLp` fails harmlessly while the LP token stays paused (P3-04).
		case 'Graduated':
			return launch.lp_burn_deferred ? 'burnlp' : 'none'
		// Trading, and every state the keeper does not drive (Aborted, or one added later):
		// nothing to send.
		default:
			return 'none'
	}
}

/** `graduation_timeout_blocks` have passed since the first failure. */
function timedOut(launch: LaunchView, head: number): boolean {
	return (
		launch.failed_since !== null &&
		launch.failed_since !== undefined &&
		head >= Number(launch.failed_since) + Number(launch.graduation_timeout_blocks)
	)
}

/** Nothing is left for the keeper to do, now or later (unless an event says otherwise). */
export function isTerminal(launch: LaunchView): boolean {
	return TERMINAL_STATES.includes(launch.state) && !launch.busy && !launch.lp_burn_deferred
}

/** @deprecated name kept for callers of the first version: same as `isTerminal`. */
export const isSettled = isTerminal

type KeeperFn = 'Graduate' | 'Unwind' | 'Reconcile' | 'BurnDeferredLp'
const FN: Record<Exclude<KeeperAction, 'none'>, KeeperFn> = {
	graduate: 'Graduate',
	unwind: 'Unwind',
	reconcile: 'Reconcile',
	burnlp: 'BurnDeferredLp',
}
const PAGE = 100
/** Every chain read is bounded, so one hung RPC call cannot stall the keeper. */
const READ_MS = 20_000
/** A griefer who keeps forcing stuck trades gets at most one Reconcile per launch per this. */
const RECONCILE_GAP_MS = 30_000
const ALERT_EVERY_MS = 300_000
/**
 * A deferred LP burn is tried again this long after a failed attempt: it fails (and costs a
 * failed message's gas) for as long as RivrDEX keeps the LP token paused (P3-04).
 */
export const BURN_LP_RETRY_MS = 3_600_000
/** Deferred burns listed in /health (the count covers all of them). */
const DEFERRED_LISTED = 20

/** JSON for log lines: bigints as decimal strings. */
const toJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x))

/** One keeper message as sails-js builds it (the subset the keeper uses). */
export type KeeperTx = {
	withAccount(account: KeyringPair, options?: { nonce?: number; tip?: bigint } & Record<string, unknown>): unknown
	withGas(gas: bigint): unknown
	calculateGas(): Promise<unknown>
	readonly gasInfo: { min_limit: { toString(): string } } | undefined
	signAndSend(): Promise<{ response: () => Promise<unknown> }>
}

/** The launchpad service as sails-js exposes it (the subset the keeper uses). */
export type LaunchpadPort = {
	queries: {
		LaunchCount(): { call(): Promise<unknown> }
		LaunchesPage(offset: number, limit: number): { call(): Promise<unknown> }
		LaunchInfo(token: HexString): { call(): Promise<unknown> }
	}
	functions: Record<KeeperFn, (token: HexString) => KeeperTx>
}

/** Chain reads the keeper needs besides the launchpad. */
export type KeeperChain = {
	head(): Promise<number>
	/** The keeper account's free balance, in planck. */
	balance(): Promise<bigint>
	/** The keeper account's next nonce, counting its transactions in the pool. */
	nextNonce(): Promise<number>
	/**
	 * A recent block to anchor a transaction's era on: its number, the signer options that make a
	 * transaction mortal from it for `KEEPER_ERA_BLOCKS` (`era` and `blockHash`), and the
	 * finalized block number now.
	 */
	checkpoint(): Promise<Checkpoint>
}

export type Checkpoint = { number: number; finalized: number; signing: Record<string, unknown> }

/**
 * Blocks a keeper transaction stays valid (its mortal era, from a checkpoint the keeper chose).
 * Past them it can never be included, so a nonce whose fate is unknown is free again (R-07).
 */
export const KEEPER_ERA_BLOCKS = 64

/**
 * Nonces for the keeper's transactions (review 2026-12-04, R-07). Up to `maxInFlight` messages
 * are signed at once. With `nonce: -1` each asked the node for the next nonce, and two that asked
 * before either reached the pool got the same one: the second was refused or replaced the first.
 *
 * Each nonce is the lowest one, from the node's count up (the node counts the transactions in a
 * block and those ready in the pool), that no transaction of ours may still hold:
 * - a transaction being sent holds its nonce;
 * - one the pool refused frees it at once;
 * - one that was neither refused nor seen in a block (a timeout, a dropped connection) may sit
 *   in the pool, ready or waiting behind a gap, or be gone. It holds its nonce until its era
 *   has ended, when it can no longer be included; then the nonce is free, so a gap it left
 *   closes. The era is anchored on a checkpoint read here, before signing, so its end is known
 *   exactly, whenever the signing itself happens.
 * Nothing is counted ahead of the node: a nonce the node no longer counts (a transaction dropped
 * from the pool) is handed out again once nothing of ours holds it.
 */
export class NonceSource {
	/** Held nonces: the checkpoint their transaction's era starts from, and their fate. */
	private held = new Map<number, { fate: 'sending' | 'unknown'; from: number }>()
	private queue: Promise<unknown> = Promise.resolve()

	constructor(
		private readonly readNonce: () => Promise<number>,
		private readonly readCheckpoint: () => Promise<Checkpoint>,
		private readonly eraBlocks = KEEPER_ERA_BLOCKS
	) {}

	/** A nonce and the era options for a transaction to be signed with them. */
	take(): Promise<{ nonce: number; signing: Record<string, unknown> }> {
		const run = this.queue.then(async () => {
			const checkpoint = await this.readCheckpoint()
			const chain = await this.readNonce()
			for (const [n, h] of this.held) {
				// Only the end of its era frees a nonce of unknown fate: the node also counts a
				// transaction merely ready in its pool, and that one can still drop out. An era
				// from block B ends at B + period; compared with the finalized number, which no
				// reorganisation takes back, with one more block of margin.
				if (h.fate === 'unknown' && h.from + this.eraBlocks + 1 < checkpoint.finalized) this.held.delete(n)
			}
			let n = chain
			while (this.held.has(n)) n++
			this.held.set(n, { fate: 'sending', from: checkpoint.number })
			return { nonce: n, signing: checkpoint.signing }
		})
		this.queue = run.catch(() => undefined)
		return run
	}

	/** The transaction is in a block, or the pool refused it: the node's count says the rest. */
	settled(nonce: number) {
		this.held.delete(nonce)
	}

	/** Its fate is unknown (a timeout, a lost connection): held until its era has ended. */
	unknown(nonce: number) {
		const h = this.held.get(nonce)
		if (h) h.fate = 'unknown'
	}
}

export type KeeperOptions = {
	/** Planck charged per unit of gas (`gearBank.gasMultiplier`). */
	valuePerGas: bigint
	/** Ceiling for one message's gas, and the amount used when estimation fails. */
	maxGas: bigint
	/** What the keeper may spend per UTC day; beyond it the keeper only logs. */
	budget: DailyBudget
	/** Balance that must stay in the account on top of one message's gas. */
	keepAlivePlanck: bigint
	/** Tip on every keeper transaction, so a 1-planck tip cannot order a griefer ahead of it (H-01). */
	tipPlanck: bigint
	/** The tip doubles with each consecutive failed or contested attempt on a launch, up to this. */
	maxTipPlanck: bigint
	/** Own failures retried in the very next block before backing off. */
	fastRetries?: number
	/** Launches found since the last pass, read per pass. */
	newPerTick?: number
	/** Launches still trading, re-read per pass in rotation (events bring the urgent ones sooner). */
	coldPerTick?: number
	/** Launches the keeper is driving, read per pass at most. */
	hotPerTick?: number
	readConcurrency?: number
	/** Keeper messages awaiting their block or reply at once. */
	maxInFlight?: number
	submitTimeoutMs?: number
	replyTimeoutMs?: number
	now?: () => number
	/** True while wVARA is known to be paused: graduations and unwinds would only fail (H-04). */
	wvaraPaused?: () => boolean
}

export type KeeperResult = { token: HexString; action: KeeperAction; result: unknown }
export type Dispatched = { token: HexString; action: Exclude<KeeperAction, 'none'> }

type Place = 'fresh' | 'hot' | 'cold' | 'terminal'

/**
 * Turns balance readings into spending. A drop is charged. A rise within `windowReadings` of
 * charges is a gas refund (gas is locked when a message is sent and its unused part comes back
 * when it ends), so it is credited back up to what was charged in that window; anything beyond
 * is a top-up and is not credited.
 */
export class SpendMeter {
	private last?: bigint
	private recent: bigint[] = []

	constructor(private readonly windowReadings = 20) {}

	/** Planck to charge (positive) or to credit back (negative) for this reading. */
	observe(balance: bigint): bigint {
		const before = this.last
		this.last = balance
		if (before === undefined) return 0n
		let delta = before - balance
		if (delta > 0n) {
			this.recent.push(delta)
		} else if (delta < 0n) {
			let credit = 0n
			let rise = -delta
			while (rise > 0n && this.recent.length) {
				const take = this.recent[this.recent.length - 1] < rise ? this.recent[this.recent.length - 1] : rise
				credit += take
				rise -= take
				this.recent[this.recent.length - 1] -= take
				if (this.recent[this.recent.length - 1] === 0n) this.recent.pop()
			}
			delta = -credit
			this.recent.push(0n)
		} else this.recent.push(0n)
		if (this.recent.length > this.windowReadings) this.recent.shift()
		return delta
	}
}

/** Runs `f` over `items` with at most `limit` calls in flight. */
async function mapLimit<T, R>(items: T[], limit: number, f: (t: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length)
	let next = 0
	const worker = async () => {
		while (next < items.length) {
			const i = next++
			out[i] = await f(items[i])
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
	return out
}

/** The gas estimate already hit another message's lock: sending now would only panic. */
class ContendedError extends Error {}
/** The gas estimate found wVARA busy with another launch: wait, nothing to send yet. */
class WaitError extends Error {}

class ReplyError extends Error {
	constructor(readonly err: unknown) {
		super(JSON.stringify(err, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))
	}
}

/**
 * Drives launches through graduation, unwind and reconcile.
 *
 * Each pass (one per block) reads only the launches that need attention: the ones it is driving
 * (Ready, Graduating, Failed, or with a trade in flight), the ones found since the last pass, and
 * a fixed slice of the launches still trading, in rotation. Launches that are finished for good
 * are never read again. So a pass costs the same at 10 launches and at 10 000 (M-21).
 *
 * Messages are sent without waiting: a pass never stands behind a transaction that is slow to be
 * included, at most one message per launch is in flight, and each is signed with the next free
 * nonce counting the keeper's transactions still in the pool.
 *
 * Against a griefer who makes the keeper's `Graduate` fail (H-01): a failure the keeper did not
 * cause (another message holds the launch, or someone else's message failed the step) is
 * retried in the next block without backing off, every transaction carries a tip that doubles
 * with each consecutive failure, and the first such failure is an ALERT.
 */
export class Keeper {
	/** When the last pass ended (ms since epoch); 0 before the first. */
	lastTickAt = 0
	private running = false
	private lastHead = 0
	private tokens: HexString[] = []
	private readonly place = new Map<HexString, Place>()
	private cursor = 0
	private readonly inflight = new Map<HexString, Promise<void>>()
	private readonly backoff: Backoff
	private readonly alerted = new Map<string, number>()
	/** Consecutive failed or contested attempts per launch, since its last success. */
	private readonly streak = new Map<HexString, number>()
	/** Blocks in which the keeper's own failing `Graduate` may have stamped `failed_since`. */
	private readonly ownFailure = new Map<HexString, { from: number; to: number }>()
	/** The `failed_since` already examined per launch. */
	private readonly seenFailure = new Map<HexString, string>()
	private readonly unknownStates = new Set<string>()
	/** `token:failed_since` of Stuck launches already reported. */
	private readonly stuckSeen = new Set<string>()
	/** When a launch's wait for wVARA was last logged. */
	private readonly waitLogged = new Map<HexString, number>()
	/** Graduated launches whose LP burn was deferred (P3-04), and the keeper's attempts to finish it. */
	private readonly deferred = new Map<
		HexString,
		{ since: number; pair: string | null; attempts: number; nextAttemptAt: number; lastError?: string }
	>()
	private balance?: bigint
	/** Planck held back for messages in flight (their gas and tip), not yet seen leaving the balance. */
	private reserved = 0n
	/** Whether the last attempt to send could be paid for; false means the account needs a top-up. */
	private canSend = true
	private readonly meter = new SpendMeter()
	private readonly nonces: NonceSource
	private readonly o: Required<Omit<KeeperOptions, 'budget'>> & { budget: DailyBudget }

	constructor(
		private readonly chain: KeeperChain,
		private readonly svc: LaunchpadPort,
		private readonly signer: KeyringPair,
		opts: KeeperOptions,
		private readonly log: (msg: string) => void = console.log
	) {
		this.o = {
			fastRetries: 3,
			newPerTick: 200,
			coldPerTick: 50,
			hotPerTick: 100,
			readConcurrency: 8,
			maxInFlight: 8,
			submitTimeoutMs: 60_000,
			replyTimeoutMs: 120_000,
			now: Date.now,
			wvaraPaused: () => false,
			...opts,
		}
		this.backoff = new Backoff(6_000, 3_600_000, 12, this.o.now, this.o.fastRetries)
		this.nonces = new NonceSource(
			() => this.read(this.chain.nextNonce(), 'keeper nonce'),
			() => this.read(this.chain.checkpoint(), 'checkpoint')
		)
	}

	private read<T>(p: Promise<T>, what: string): Promise<T> {
		return withTimeout(p, READ_MS, what)
	}

	/** Logs a line an operator must act on, at most once per `ALERT_EVERY_MS` per kind. */
	private alert(kind: string, msg: string) {
		const now = this.o.now()
		const last = this.alerted.get(kind)
		if (last !== undefined && now - last < ALERT_EVERY_MS) return
		this.alerted.set(kind, now)
		this.log(`[keeper] ALERT ${msg}`)
	}

	private setPlace(token: HexString, place: Place) {
		this.place.set(token, place)
	}

	/** Something happened to `token` (an event): read it in the next pass, whatever it was. */
	wake(token: HexString) {
		this.setPlace(token.toLowerCase() as HexString, 'hot')
	}

	/**
	 * A `GraduationFailed` event. If the keeper has no message in flight for that launch and did
	 * not just fail it itself, the failure is somebody else's: alert at once and retry without
	 * waiting out any backoff (H-01).
	 */
	onGraduationFailed(token: HexString, detail: { step?: unknown; reason?: unknown } = {}) {
		const t = token.toLowerCase() as HexString
		this.wake(t)
		if (this.inflight.has(t)) return
		const own = this.ownFailure.get(t)
		if (own && this.lastHead <= own.to) return
		this.alert(
			`foreign-event:${t}`,
			`GraduationFailed for ${t} at ${String(detail.step)} (${String(detail.reason)}) from a message the keeper did not send; retrying every block`
		)
		this.backoff.reset(`${t}:graduate`)
	}

	/** An `LpBurnDeferred` event: report it now and try `BurnDeferredLp` in the next pass. */
	onLpBurnDeferred(token: HexString, pair?: unknown) {
		const t = token.toLowerCase() as HexString
		this.wake(t)
		this.noteDeferral(t, typeof pair === 'string' ? pair : null)
	}

	/** One ALERT when a deferred LP burn is first seen, by event or by reading the launch. */
	private noteDeferral(token: HexString, pair: string | null) {
		const known = this.deferred.get(token)
		if (known) {
			known.pair ??= pair
			return
		}
		this.deferred.set(token, { since: this.o.now(), pair, attempts: 0, nextAttemptAt: 0 })
		this.log(
			`[keeper] ALERT LP burn of ${token} is deferred: RivrDEX had paused the LP token of pair ${pair ?? '?'}, so the ` +
				'launch listed without burning its LP, which waits in the launchpad. The keeper tries BurnDeferredLp ' +
				`every ${BURN_LP_RETRY_MS / 60_000} minutes (anyone may call it); ask RivrDEX to resume the LP token (P3-04)`
		)
	}

	/** Keeps the deferral list in step with what the launch says. */
	private trackDeferral(token: HexString, info: LaunchView) {
		if (info.lp_burn_deferred) return this.noteDeferral(token, typeof info.pair === 'string' ? info.pair : null)
		const known = this.deferred.get(token)
		if (!known || info.state !== 'Graduated') return
		this.deferred.delete(token)
		this.log(`[keeper] the deferred LP burn of ${token} is done: its LP reached the dead address`)
	}

	/** The launch list only grows, so only the new tail is fetched. */
	private async refreshTokens() {
		const count = Number(await this.read(this.svc.queries.LaunchCount().call(), 'LaunchCount'))
		while (this.tokens.length < count) {
			const page = (await this.read(this.svc.queries.LaunchesPage(this.tokens.length, PAGE).call(), 'LaunchesPage')) as HexString[]
			if (!page.length) break
			for (const raw of page) {
				const t = raw.toLowerCase() as HexString
				this.tokens.push(t)
				if (!this.place.has(t)) this.setPlace(t, 'fresh')
			}
		}
	}

	/** The launches this pass reads: driven ones, new ones, and a slice of the trading ones. */
	private pick(): HexString[] {
		const hot: HexString[] = []
		const fresh: HexString[] = []
		for (const [t, p] of this.place) {
			if (this.inflight.has(t)) continue
			if (p === 'hot' && hot.length < this.o.hotPerTick) hot.push(t)
			else if (p === 'fresh' && fresh.length < this.o.newPerTick) fresh.push(t)
		}
		const cold: HexString[] = []
		for (let scanned = 0; scanned < this.tokens.length && cold.length < this.o.coldPerTick; scanned++) {
			const t = this.tokens[this.cursor]
			this.cursor = (this.cursor + 1) % this.tokens.length
			if (this.place.get(t) === 'cold' && !this.inflight.has(t)) cold.push(t)
		}
		return [...hot, ...fresh, ...cold]
	}

	private classify(token: HexString, info: LaunchView) {
		if (info.busy || ACTIVE_STATES.includes(info.state)) return this.setPlace(token, 'hot')
		if (isTerminal(info)) return this.setPlace(token, 'terminal')
		// A deferred LP burn is retried hourly, so its launch is re-read in the trading rotation.
		if (info.state !== 'Trading' && !info.lp_burn_deferred && !this.unknownStates.has(info.state)) {
			this.unknownStates.add(info.state)
			this.log(`[keeper] launch state "${info.state}" is not one the keeper drives; leaving such launches alone`)
		}
		this.setPlace(token, 'cold')
	}

	/** A `failed_since` the keeper's own message did not stamp is someone else's failure (H-01). */
	private checkFailure(token: HexString, info: LaunchView) {
		if (info.state !== 'Failed' || info.failed_since === null) return
		const since = String(info.failed_since)
		if (this.seenFailure.get(token) === since) return
		this.seenFailure.set(token, since)
		const own = this.ownFailure.get(token)
		const at = Number(info.failed_since)
		if (own && at >= own.from && at <= own.to) return
		this.alert(
			`foreign:${token}:${since}`,
			`graduation of ${token} failed at block ${since} (step ${info.step}: ${info.fail_reason ?? '?'}) in a message the keeper did not send; retrying every block`
		)
		this.backoff.reset(`${token}:graduate`)
	}

	/** One pass; returns the messages it sent (their outcome is logged when it arrives). */
	async tick(head?: number): Promise<Dispatched[]> {
		if (this.running) return []
		this.running = true
		try {
			this.lastHead = head ?? (await this.read(this.chain.head(), 'head'))
			await this.refreshTokens()
			await this.refreshBalance()
			const picked = this.pick()
			const infos = await mapLimit(picked, this.o.readConcurrency, (t) =>
				this.read(this.svc.queries.LaunchInfo(t).call(), 'LaunchInfo').then(
					(i) => i as LaunchView | null,
					(e) => {
						// One unreadable launch must not hide the others.
						this.log(`[keeper] cannot read ${t}: ${describeError(e)}`)
						return undefined
					}
				)
			)
			const sent: Dispatched[] = []
			for (const [i, token] of picked.entries()) {
				const info = infos[i]
				if (info === undefined) continue
				if (info === null) {
					this.setPlace(token, 'cold')
					continue
				}
				this.classify(token, info)
				this.checkFailure(token, info)
				this.trackDeferral(token, info)
				let action = decide(info, this.lastHead)
				if (info.state === 'Failed' && !info.fail_retryable && action === 'none') {
					this.alert(
						`stopped:${token}`,
						`graduation of ${token} failed at ${info.step} and cannot be retried (${info.fail_reason ?? '?'}); it needs an operator`
					)
				}
				// An unwind the contract keeps refusing must not park a launch that can still graduate.
				if (action === 'unwind' && info.state === 'Failed' && info.fail_retryable && !this.backoff.ready(`${token}:unwind`)) {
					action = 'graduate'
				}
				if (info.state === 'Stuck') this.reportStuck(token, info)
				if (action === 'none' || this.inflight.has(token)) continue
				if (action === 'burnlp') {
					// Hourly, whatever the failures: it fails until RivrDEX resumes the LP token.
					if ((this.deferred.get(token)?.nextAttemptAt ?? 0) > this.o.now()) continue
				} else if (!this.backoff.ready(`${token}:${action}`)) continue
				// A paused wVARA fails every step that moves it and every unwind, and a failed step
				// starts the unwind clock: wait for it to resume (the monitor raises the ALERT). The
				// deferred LP burn does not touch wVARA.
				if (action !== 'reconcile' && action !== 'burnlp' && this.o.wvaraPaused()) continue
				if (this.inflight.size >= this.o.maxInFlight) break
				if (action === 'unwind') {
					this.alert(
						`unwind:${token}`,
						`unwinding ${token}: its graduation has failed since block ${String(info.failed_since)}, past its timeout`
					)
				}
				this.dispatch(token, action)
				sent.push({ token, action })
			}
			this.lastTickAt = this.o.now()
			return sent
		} finally {
			this.running = false
		}
	}

	/** Charges the budget with what the account really spent since the last pass (net of refunds). */
	private async refreshBalance() {
		this.balance = await this.read(this.chain.balance(), 'keeper balance')
		const spent = this.meter.observe(this.balance)
		if (spent > 0n) this.o.budget.spend(spent)
		else if (spent < 0n) this.o.budget.refund(-spent)
	}

	/** Resolves when every message sent so far has its outcome. */
	async idle() {
		while (this.inflight.size) await Promise.allSettled([...this.inflight.values()])
	}

	private dispatch(token: HexString, action: Exclude<KeeperAction, 'none'>) {
		const job = this.send(token, action)
			.catch((e) => this.log(`[keeper] ${action} ${token} crashed: ${describeError(e)}`))
			.finally(() => this.inflight.delete(token))
		this.inflight.set(token, job)
	}

	private tipFor(token: HexString): bigint {
		const doublings = BigInt(Math.min(this.streak.get(token) ?? 0, 30))
		const tip = this.o.tipPlanck << doublings
		return tip < this.o.maxTipPlanck ? tip : this.o.maxTipPlanck
	}

	/** A launch whose pair kept its pool: one ALERT, and when it can be unwound. */
	private reportStuck(token: HexString, info: LaunchView) {
		const key = `${token}:${String(info.failed_since)}`
		if (this.stuckSeen.has(key)) return
		this.stuckSeen.add(key)
		const at = info.failed_since === null ? '?' : Number(info.failed_since) + Number(info.graduation_timeout_blocks)
		this.log(
			`[keeper] ALERT launch ${token} is Stuck: the pair kept the pool's wVARA without minting liquidity ` +
				`(${info.fail_reason ?? '?'}). Ask RivrDEX to return it; the keeper unwinds the launch from block ${at}`
		)
	}

	/**
	 * `BurnDeferredLp` failed, most likely because the LP token is still paused: expected, so no
	 * backoff growth and no "needs an operator" ALERT (the deferral was alerted once already).
	 */
	private burnLpFailed(token: HexString, message: string) {
		const d = this.deferred.get(token)
		const next = this.o.now() + BURN_LP_RETRY_MS
		if (d) {
			d.attempts += 1
			d.nextAttemptAt = next
			d.lastError = message
		} else this.deferred.set(token, { since: this.o.now(), pair: null, attempts: 1, nextAttemptAt: next, lastError: message })
		this.log(`[keeper] BurnDeferredLp ${token} failed (is the LP token still paused?): ${message}; next try in ${BURN_LP_RETRY_MS / 60_000} minutes`)
	}

	/** wVARA is busy with another launch: retry on the next pass, no backoff and no tip rise. */
	private waiting(token: HexString, key: string, action: string, reason: string) {
		this.backoff.contended(key)
		const now = this.o.now()
		const last = this.waitLogged.get(token)
		if (last !== undefined && now - last < ALERT_EVERY_MS) return
		this.waitLogged.set(token, now)
		this.log(`[keeper] ${action} ${token} waits: ${reason} (another launch is using wVARA); retrying every block`)
	}

	/** Another message held the launch: no backoff, a higher tip, and an ALERT the first time. */
	private contended(token: HexString, key: string, action: string, reason: string) {
		this.streak.set(token, (this.streak.get(token) ?? 0) + 1)
		this.backoff.contended(key)
		this.alert(
			`contended:${token}`,
			`${action} ${token} was blocked (${reason}): another message holds this launch; retrying every block, tip now ${this.tipFor(token)} planck`
		)
	}

	private async send(token: HexString, action: Exclude<KeeperAction, 'none'>) {
		const key = `${token}:${action}`
		const name = FN[action]
		const { valuePerGas, keepAlivePlanck, budget } = this.o
		const tip = this.tipFor(token)
		const tx = this.svc.functions[name](token)
		// The nonce is taken right before signing (R-07); this one only serves the gas estimate.
		tx.withAccount(this.signer, { nonce: -1, tip })
		let gas: bigint
		try {
			gas = await this.gasFor(tx, name, this.backoff.failures(key))
		} catch (e) {
			if (e instanceof ContendedError) return this.contended(token, key, action, e.message)
			if (e instanceof WaitError) return this.waiting(token, key, action, e.message)
			throw e
		}
		// Spend guards: neither is the launch's fault, so neither counts as a failure.
		const cost = gas * valuePerGas + tip
		const available = (this.balance ?? 0n) - this.reserved
		if (available < cost + keepAlivePlanck) {
			this.canSend = false
			this.alert(
				'balance',
				`keeper ${this.signer.address} holds ${this.balance ?? '?'} planck (${this.reserved} held for messages in flight); ` +
					`${action} ${token} needs ${cost + keepAlivePlanck}. Top it up: nothing is being sent`
			)
			return
		}
		if (!budget.covers(cost + this.reserved)) {
			this.alert('budget', `daily keeper budget reached; not sending ${action} ${token}`)
			return
		}
		this.canSend = true
		this.reserved += cost
		const sentAt = this.lastHead
		let nonce: number | undefined
		try {
			tx.withGas(gas)
			const taken = await this.nonces.take()
			nonce = taken.nonce
			// The era is anchored on the checkpoint the nonce was taken at (see NonceSource).
			tx.withAccount(this.signer, { nonce, tip, ...taken.signing })
			const { response } = await withTimeout(tx.signAndSend(), this.o.submitTimeoutMs, `${name} submit`)
			this.nonces.settled(nonce)
			nonce = undefined // in a block: used
			const result = (await withTimeout(response(), this.o.replyTimeoutMs, `${name} reply`)) as
				| { ok?: unknown; err?: unknown }
				| undefined
			if (result && typeof result === 'object' && 'err' in result) throw new ReplyError(result.err)
			this.backoff.succeeded(key, action === 'reconcile' ? RECONCILE_GAP_MS : 0)
			this.streak.delete(token)
			this.log(`[keeper] ${action} ${token} -> ${toJson(result)}`)
			// Read it again next pass: the launch is finished once its LP is burned.
			if (action === 'burnlp') this.wake(token)
		} catch (e) {
			if (nonce !== undefined) {
				// Refused by the pool: free now. Anything else (a timeout, a dropped connection)
				// may still be in the pool: held until its era ends.
				if (isPoolRefusal(describeError(e))) this.nonces.settled(nonce)
				else this.nonces.unknown(nonce)
			}
			// Chain errors arrive as objects; log their name and docs, not "[object Object]" (P4A-09).
			const message = describeError(e)
			if (isWait(message)) return this.waiting(token, key, action, message)
			if (isContention(message)) return this.contended(token, key, action, message)
			if (action === 'burnlp') return this.burnLpFailed(token, message)
			if (e instanceof ReplyError) {
				const failed = graduationFailure(e.err)
				const reason = String(failed?.reason ?? '')
				// Our lock expired while we waited and another call took over: a race, not our failure.
				if (reason === LOCK_LOST) return this.contended(token, key, action, reason)
				// Nothing landed and nothing changed: run the step again next pass.
				if (reason === NOTHING_LANDED) {
					this.backoff.contended(key)
					this.log(`[keeper] ${action} ${token}: ${reason}`)
					return
				}
				// Our own message failed the step and may have stamped `failed_since`. A send
				// failure (too little gas) is returned without touching the launch.
				if (reason !== 'send failed') this.ownFailure.set(token, { from: sentAt, to: this.lastHead + 2 })
				if (failed && failed.retryable === false) {
					this.alert(`stopped:${token}`, `graduation of ${token} failed at ${String(failed.step)} and cannot be retried (${String(failed.reason)}); it needs an operator`)
				}
			}
			this.streak.set(token, (this.streak.get(token) ?? 0) + 1)
			this.backoff.failed(key)
			this.log(`[keeper] ${action} ${token} failed (gas ${gas}, tip ${tip}): ${message}`)
			if (this.backoff.alerting(key)) {
				this.alert(key, `${action} ${token} failed ${this.backoff.failures(key)} times; retrying hourly, needs an operator`)
			}
		} finally {
			this.reserved -= cost
		}
	}

	/**
	 * Gas for one message: the node's estimate plus half, doubled for each failure of ours in a
	 * row (a step a low estimate starved gets more next time), never above the ceiling. The
	 * ceiling itself is used only when the estimate fails, so a retry no longer locks
	 * KEEPER_MAX_GAS (70 VARA at mainnet prices) every time (P4A-09).
	 */
	private async gasFor(tx: KeeperTx, what: string, failures: number): Promise<bigint> {
		const { maxGas } = this.o
		try {
			await withTimeout(tx.calculateGas(), READ_MS, `${what} gas estimate`)
			const gas = ((BigInt(tx.gasInfo!.min_limit.toString()) * 3n) / 2n) << BigInt(Math.min(failures, 8))
			return gas < maxGas ? gas : maxGas
		} catch (e) {
			const message = describeError(e)
			if (isContention(message)) throw new ContendedError(message)
			if (isWait(message)) throw new WaitError(message)
			return maxGas
		}
	}

	/** For /health. */
	status() {
		const count = (p: Place) => [...this.place.values()].filter((x) => x === p).length
		return {
			address: this.signer.address,
			balance: this.balance?.toString() ?? null,
			// False when the last message could not be paid for: the keeper is idle until topped up.
			canSend: this.canSend,
			inFlight: this.inflight.size,
			launches: { driving: count('hot'), trading: count('cold'), new: count('fresh'), finished: count('terminal') },
			// Listed launches whose LP still waits in the launchpad for BurnDeferredLp (P3-04).
			lpBurnDeferred: {
				count: this.deferred.size,
				launches: [...this.deferred].slice(0, DEFERRED_LISTED).map(([token, d]) => ({
					token,
					pair: d.pair,
					since: d.since,
					attempts: d.attempts,
					nextAttemptAt: d.nextAttemptAt,
					...(d.lastError ? { lastError: d.lastError } : {}),
				})),
			},
		}
	}
}
