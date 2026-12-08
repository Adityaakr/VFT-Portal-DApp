import type { HexString } from '@gear-js/api'
import type { KeyringPair } from '@polkadot/keyring/types'

import { type DailyBudget, KeyedDailyBudget } from './rate-limit.ts'
import { describeError, isNotInPool, isPoolRefusal, withTimeout } from './util.ts'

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
	/** The pool VARA has been wrapped into wVARA; an unwind of a launch that is not needs no wVARA. */
	wrapped?: boolean
	/** VARA the launch puts in its pool: what is at stake in its listing (sets its tip ceiling, RCD-04). */
	pool_vara?: number | string | bigint
	/** Blocks after which anyone may `Unwind` a `Stuck` launch (plan 5.1, OD-4); not sent by the keeper. */
	stuck_timeout_blocks?: number | string
	/**
	 * Blocks after `ready_at` from which a launch whose pool is not deposited may be unwound, and
	 * `Graduate` refuses its steps before the deposit (`ListingDeadlinePassed`; plan 4.4, OD-3).
	 */
	listing_deadline_blocks?: number | string
	/**
	 * Blocks added to the listing deadline: blocks a message that could not finish its step held
	 * the launch's lock while a `Graduate` was refused for it (G3 N-5). Absent before G4: 0.
	 */
	listing_extension?: number | string
	/** wVARA of a `Stuck` launch's pool that RivrDEX has not returned yet; `Reclaim` books it (RCA-04). */
	pool_written_off?: number | string | bigint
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
 * States the keeper watches. `Stuck` (the pair kept the pool's wVARA) is never graduated
 * (`Graduate` refuses it) and never unwound by the keeper (RCA-04): it is read in rotation so its
 * ALERT repeats. Anything else (Trading, or a state it does not know) only waits.
 */
const ACTIVE_STATES = ['Ready', 'Graduating', 'Failed', 'Stuck']

/**
 * Panics that mean another message holds the launch right now (a graduation lock, a trade or a
 * wrap in flight, a reconcile). They are the contract's own panic texts; the keeper did not
 * cause them, so they never slow it down.
 */
const CONTENTION_PANICS = ['GraduationInProgress', 'TradeInProgress', 'ReconcileInProgress']
/**
 * Panics that mean the launch moved on since the keeper read it: its listing deadline passed, so
 * `Graduate` refuses the steps before the deposit and the launch is to be unwound (plan 4.4, OD-3).
 * Not the keeper's failure: read the launch again in the next pass, no backoff, no tip rise. (The
 * program-wide wVARA lock and its `WvaraBusy` are gone with the re-check's books, plan 4.3.)
 */
const REREAD_PANICS = ['ListingDeadlinePassed']
/** `CallError::LockLost`: our message's lock expired and another call took over (a race). */
const LOCK_LOST = 'the lock expired and another call took over'
/** `CallError::Retry`: nothing landed and nothing changed; the step simply runs again. */
const NOTHING_LANDED = 'nothing landed; run the step again'
/**
 * Steps at which a `Retry` means RivrDEX's pair refused or timed us out (another caller's
 * operation held its lock, or it paused its LP token): a third party is delaying the listing.
 * It is retried in the next block with an ALERT (re-check RCA-01, plan 4.4), but at the same tip:
 * such a veto works whatever the order of the messages, so a higher tip buys nothing (G3 N-1).
 */
const PAIR_STEPS = ['AddLiquidity', 'BurnLp']
/**
 * A pair refusal, or another message holding the launch, counts as recent for this long. A launch
 * whose deposit the pair refused this recently is never held for the day, and the keeper pages a
 * human instead of unwinding a launch obstructed this recently at its listing deadline (G3 N-1).
 */
export const OBSTRUCTION_MEMORY_MS = 86_400_000
/**
 * Blocks between two of the keeper's messages for a launch over its share of the day: one held for
 * the day, or one obstructed (the pair refusing its deposit, other messages holding it) once the
 * global budget is down to its reserve (about an hour, G3 N-1). Below the launchpad's
 * `CONTEST_GAP_CAP_BLOCKS` (1,200): a contest of each of these messages then stops the listing
 * clock for all the blocks between them (G5-A1).
 */
export const SLOW_PACE_BLOCKS = 1_100
/**
 * Steps after the pair was pinned and before liquidity exists: the keeper approves our tokens
 * to the pair and deposits into it, so it first checks the pair's code (C-02, plan 4.5).
 */
const PAIR_CHECK_STEPS = ['ApproveToken', 'ApproveWvara', 'AddLiquidity']
/** The code of every pair the RivrDEX mainnet factory has created (contracts/launchpad/tests-wasm). */
export const MAINNET_PAIR_CODE_ID = '0x8c0c03e478a0d73be8bfa6396cb2ba94eb06438d48d71a8416b7b3e17384d715'
const ZERO_ACTOR = `0x${'00'.repeat(32)}`

/**
 * Since G3 N-5 the launchpad answers a `Graduate` refused for the lock with a typed error, which
 * sails-js decodes with a camelCase key (`{"graduationInProgress":null}`), not a panic: match
 * either spelling.
 */
export function isContention(message: string): boolean {
	const m = message.toLowerCase()
	return CONTENTION_PANICS.some((p) => m.includes(p.toLowerCase()))
}

export function isReread(message: string): boolean {
	return REREAD_PANICS.some((p) => message.includes(p))
}

/** The `GraduationFailed` payload of a reply error, however sails-js cased the variant. */
function graduationFailure(err: unknown): { step?: unknown; reason?: unknown; retryable?: unknown } | undefined {
	const e = err as Record<string, { step?: unknown; reason?: unknown; retryable?: unknown }> | null
	return e?.graduationFailed ?? e?.GraduationFailed
}

/**
 * A "run the step again" answer given as an error, however it is cased: `GraduationFailed {
 * reason: NOTHING_LANDED }` (the launchpad before the re-check) or a `GraduationRetry` error
 * variant (the plan's sketch of the interface). The launchpad of the re-check (S2) answers a
 * Retry with `Ok(step)`, the same step, plus a `GraduationRetry` event: see `send`.
 */
function graduationRetry(err: unknown): { step?: unknown; reason?: unknown } | undefined {
	const e = err as Record<string, { step?: unknown; reason?: unknown } | null> | null
	const r = e?.graduationRetry ?? e?.GraduationRetry
	if (r !== undefined) return r ?? {}
	const failed = graduationFailure(err)
	return failed && String(failed.reason ?? '') === NOTHING_LANDED ? failed : undefined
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

	/** When `key` may be tried again (ms since epoch); 0 when it may now. */
	nextAt(key: string): number {
		return this.state.get(key)?.nextAt ?? 0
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
		// A launch that reached its target is listed, unless its pool is still not deposited at its
		// listing deadline: then `Graduate` refuses it and its holders get their exit (OD-3).
		case 'Ready':
		case 'Graduating':
			return pastListingDeadline(launch, head) && unwindable(launch) ? 'unwind' : 'graduate'
		case 'Failed': {
			// A failure anyone can force is retried for the whole timeout (or until the listing
			// deadline); only then, and only while the pool VARA can still be pulled back, is the
			// launch unwound.
			if ((timedOut(launch, head) || pastListingDeadline(launch, head)) && unwindable(launch)) return 'unwind'
			return launch.fail_retryable ? 'graduate' : 'none'
		}
		// The pair kept the pool. `Graduate` refuses it, and the keeper never unwinds it: one
		// balance read would decide for good that the pool is lost, and with two Stuck launches
		// the first to unwind would take the other's return (re-check RCA-04, owner decision
		// OD-4). An operator follows the runbook; anyone may unwind it after its own timeout.
		case 'Stuck':
			return 'none'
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

/** Once our AddLiquidity may have reached the pair, the VARA is no longer ours to pull back. */
function unwindable(launch: LaunchView): boolean {
	return UNWINDABLE_STEPS.includes(launch.step) && !launch.liquidity_added && launch.pre_add_balances === null
}

/**
 * The launch's listing deadline: `ready_at` plus its listing deadline plus the blocks starved
 * messages held its lock (G3 N-5; mirrors `Launch::listing_deadline`). `undefined` without terms.
 */
export function listingDeadline(launch: LaunchView): number | undefined {
	if (launch.listing_deadline_blocks === undefined || launch.listing_deadline_blocks === null) return undefined
	return Number(launch.ready_at) + Number(launch.listing_deadline_blocks) + Number(launch.listing_extension ?? 0)
}

/** The launch's listing deadline, counted from `Ready`, has passed (OD-3; mirrors `listing_deadline_passed`). */
export function pastListingDeadline(launch: LaunchView, head: number): boolean {
	const deadline = listingDeadline(launch)
	return deadline !== undefined && head >= deadline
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
/** A pair delaying a listing, a Stuck launch, a refused pair: ALERT once, then hourly while it lasts. */
const HOURLY = 3_600_000
/**
 * The wVARA monitor reads the pause once a minute (about 20 blocks): a pause the keeper first
 * sees at block B may have begun this many blocks earlier (RCD-06).
 */
const PAUSE_NOTICE_BLOCKS = 40
/** `Graduate` attempts after a wVARA pause for a launch whose failure fell inside it (RCD-06). */
const PAUSE_RETRIES = 3
/** Pause windows remembered for RCD-06. */
const PAUSES_KEPT = 16
/**
 * A deferred LP burn is tried again this long after a failed attempt: it fails (and costs a
 * failed message's gas) for as long as RivrDEX keeps the LP token paused (P3-04).
 */
export const BURN_LP_RETRY_MS = 3_600_000
/** Deferred burns listed in /health (the count covers all of them). */
const DEFERRED_LISTED = 20

/** JSON for log lines: bigints as decimal strings. */
const toJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x))

/** The hash of a signed keeper transaction, when the builder exposes it. */
function txHash(tx: KeeperTx): string | undefined {
	try {
		return tx.extrinsic?.hash.toHex()
	} catch {
		return undefined
	}
}

/** One keeper message as sails-js builds it (the subset the keeper uses). */
export type KeeperTx = {
	withAccount(account: KeyringPair, options?: { nonce?: number; tip?: bigint } & Record<string, unknown>): unknown
	withGas(gas: bigint): unknown
	calculateGas(): Promise<unknown>
	readonly gasInfo: { min_limit: { toString(): string } } | undefined
	signAndSend(): Promise<{ response: () => Promise<unknown> }>
	/** The extrinsic, signed once `signAndSend` has run: its hash finds it in the node's pool (RCD-03). */
	readonly extrinsic?: { hash: { toHex(): string } }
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
	/** Whether the node's pool holds the extrinsic with this hash (`author_pendingExtrinsics`, RCD-03). */
	inPool?(hash: string): Promise<boolean>
	/** The code id a program runs, or null when there is no such program (C-02, plan 4.5). */
	codeIdOf?(program: HexString): Promise<string | null>
}

/**
 * `number` is the block a transaction's era is anchored on, `finalized` the finalized block and
 * `best` (when known; else `number`) the best block, all read before signing.
 */
export type Checkpoint = { number: number; finalized: number; best?: number; signing: Record<string, unknown> }

export type NonceSourceOptions = {
	/** Whether the node's pool still holds an extrinsic; lets a nonce go once it does not (RCD-03). */
	inPool?: (hash: string) => Promise<boolean>
	/** Told when the best block runs more than half an era ahead of the finalized one (RCD-03). */
	onLag?: (best: number, finalized: number) => void
	/**
	 * Blocks past the end of its era, counted on the best chain, after which a nonce of unknown fate
	 * is free even while finality stalls; default one era.
	 */
	releaseAfterBlocks?: number
}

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
	/** Held nonces: the checkpoint their transaction's era starts from, their fate and hash. */
	private held = new Map<number, { fate: 'sending' | 'unknown'; from: number; hash?: string }>()
	private queue: Promise<unknown> = Promise.resolve()
	private readonly releaseAfter: number

	constructor(
		private readonly readNonce: () => Promise<number>,
		private readonly readCheckpoint: () => Promise<Checkpoint>,
		private readonly eraBlocks = KEEPER_ERA_BLOCKS,
		private readonly opts: NonceSourceOptions = {}
	) {
		this.releaseAfter = opts.releaseAfterBlocks ?? eraBlocks
	}

	/** A nonce and the era options for a transaction to be signed with them. */
	take(): Promise<{ nonce: number; signing: Record<string, unknown> }> {
		const run = this.queue.then(async () => {
			const checkpoint = await this.readCheckpoint()
			const best = checkpoint.best ?? checkpoint.number
			if (best - checkpoint.finalized > this.eraBlocks / 2) this.opts.onLag?.(best, checkpoint.finalized)
			const chain = await this.readNonce()
			for (const [n, h] of this.held) {
				if (h.fate !== 'unknown') continue
				// The end of its era frees a nonce of unknown fate: the node also counts a
				// transaction merely ready in its pool, and that one can still drop out. An era
				// from block B ends at B + period; compared with the finalized number, which no
				// reorganisation takes back, with one more block of margin.
				if (h.from + this.eraBlocks + 1 < checkpoint.finalized) {
					this.held.delete(n)
					continue
				}
				// Finality can stall while blocks go on (RCD-03b): then the best chain decides, once it
				// is `releaseAfter` blocks past the era's end and the pool does not hold the transaction.
				// Only a reorganisation deeper than that could still include it, and a nonce handed out
				// twice costs one refused transaction, never a double spend.
				if (best > h.from + this.eraBlocks + this.releaseAfter && !(await this.stillInPool(h.hash))) this.held.delete(n)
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
	unknown(nonce: number, hash?: string) {
		const h = this.held.get(nonce)
		if (!h) return
		h.fate = 'unknown'
		if (hash) h.hash = hash
	}

	/**
	 * The node said the transaction did not enter its pool (`1016 Immediately Dropped`, `1002`,
	 * `1015`). Free at once when its pending extrinsics confirm it, else held like an unknown fate
	 * (RCD-03): one such answer no longer parks every later message for an era.
	 */
	async notInPool(nonce: number, hash?: string) {
		if (hash && this.opts.inPool && !(await this.stillInPool(hash))) this.settled(nonce)
		else this.unknown(nonce, hash)
	}

	/** Whether the pool may still hold `hash`; true when the node does not answer. */
	private async stillInPool(hash?: string): Promise<boolean> {
		// Nothing to ask: past the era on the best chain is all that can be known.
		if (!hash || !this.opts.inPool) return false
		try {
			return await withTimeout(this.opts.inPool(hash), READ_MS, 'pending extrinsics')
		} catch {
			return true
		}
	}
}

export type KeeperOptions = {
	/** Planck charged per unit of gas (`gearBank.gasMultiplier`). */
	valuePerGas: bigint
	/** Ceiling for one message's gas, and the amount used when estimation fails. */
	maxGas: bigint
	/** What the keeper may spend per UTC day; beyond it the keeper only logs, and /health is red. */
	budget: DailyBudget
	/**
	 * What the keeper may spend on one launch per UTC day; default a tenth of `budget`, in memory.
	 * A launch that spent its share is held while the others go on (RCD-04, owner decision OD-7).
	 */
	launchBudget?: KeyedDailyBudget
	/** Balance that must stay in the account on top of one message's gas. */
	keepAlivePlanck: bigint
	/** Tip on every keeper transaction, so a 1-planck tip cannot order a griefer ahead of it (H-01). */
	tipPlanck: bigint
	/**
	 * The tip doubles with each consecutive failed or contested attempt on a launch, on one UTC day
	 * and at one state and step, up to the launch's ceiling: this, or `tipCeilingBps` of its pool
	 * VARA when that is more, but never more than `tipShareBps` of the launch's daily share nor
	 * than what that share has left (RCD-04, G3 N-1).
	 */
	maxTipPlanck: bigint
	/** Basis points of a launch's pool VARA its tip may reach per message (OD-7: 10 = 0.1 %). */
	tipCeilingBps?: number
	/**
	 * Basis points of a launch's daily share (`launchBudget.limit`) one message may tip at most;
	 * default 500 (5 %: 10 VARA of a 200 VARA share). One message can then never spend the day's
	 * share on its own (G3 N-1).
	 */
	tipShareBps?: number
	/**
	 * Blocks between the keeper's messages for a launch whose share of the day is spent while the
	 * pair keeps refusing its deposit (default 10). Such a launch is never held for the day: it is
	 * driven at the base tip, from the global budget (G3 N-1).
	 */
	vetoPaceBlocks?: number
	/**
	 * Basis points of the global daily budget those over-share messages leave for the launches still
	 * within their share (default 2500); below it they go out once per `SLOW_PACE_BLOCKS` only.
	 */
	overShareReserveBps?: number
	/** Blocks a launch may go without progress while the keeper sends for it before /health is red. */
	stallBlocks?: number
	/**
	 * Code ids (lower-case 0x hex) a pair may run for the keeper to approve and deposit into it
	 * (C-02, plan 4.5); undefined: not checked.
	 */
	pairCodeIds?: string[]
	/** Own failures retried in the very next block before backing off. */
	fastRetries?: number
	/** Launches found since the last pass, read per pass. */
	newPerTick?: number
	/** Launches still trading, re-read per pass in rotation (events bring the urgent ones sooner). */
	coldPerTick?: number
	/**
	 * Launches the keeper is driving, read per pass at most: the ones with something to do first,
	 * then the ones only waiting (Stuck, backing off, held), in rotation (RCD-02).
	 */
	hotPerTick?: number
	readConcurrency?: number
	/** Keeper messages awaiting their block or reply at once. */
	maxInFlight?: number
	submitTimeoutMs?: number
	replyTimeoutMs?: number
	now?: () => number
	/** True while wVARA is known to be paused: graduations and unwinds would only fail (H-04). */
	wvaraPaused?: () => boolean
	/**
	 * When the keeper last saw each launch's graduation obstructed (G3 N-1), by launch id. Pass the
	 * state file's record with `saveObstructions` so a restart does not forget a launch someone is
	 * obstructing, and unwind it at its deadline without paging (G5-A6); default: in memory only.
	 */
	obstructions?: Record<string, Obstruction>
	/** Called after `obstructions` changed. */
	saveObstructions?: () => void
}

/** The keeper saw a launch's graduation obstructed: last when (ms) and at which block, and how often. */
export type Obstruction = { at: number; head: number; step: string; pair: number; contended: number }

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

/** Up to `n` of `items`, starting at `start` (wrapping), and where the next call should start. */
function rotating<T>(items: T[], start: number, n: number): { taken: T[]; next: number } {
	if (!items.length || n <= 0) return { taken: [], next: start }
	const k = Math.min(n, items.length)
	const from = start % items.length
	return { taken: Array.from({ length: k }, (_, i) => items[(from + i) % items.length]), next: from + k }
}

/** A planck amount as sails-js decodes it; 0 for anything else. */
function planckOf(v: unknown): bigint {
	try {
		if (typeof v === 'bigint') return v
		if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v)
		if (typeof v === 'string' && /^(\d+|0x[0-9a-fA-F]+)$/.test(v)) return BigInt(v)
	} catch {
		// fall through
	}
	return 0n
}

/** The next UTC midnight after `ms`. */
function nextUtcMidnight(ms: number): number {
	const d = new Date(ms)
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** The gas estimate already hit another message's lock: sending now would only panic. */
class ContendedError extends Error {}
/** The gas estimate found the launch moved on (its listing deadline passed): read it again. */
class RereadError extends Error {}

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
 * with each consecutive lost race or own failure (on one UTC day and at one state, and never
 * above a small part of the launch's daily share), and the first such failure is an ALERT.
 * A pair that refuses the deposit (RCA-01) does not raise the tip, never gets its launch held
 * for the day, and makes the keeper page a human rather than unwind the launch at its listing
 * deadline (G3 N-1).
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
	/**
	 * Consecutive failed or contested attempts per launch since its last success, counted on one
	 * UTC day (`day`) at one state and step (`key`, as in `progress`): a new day or any change of
	 * state starts again from the base tip (G3 N-1).
	 */
	private readonly streak = new Map<HexString, { n: number; day: string; key: string }>()
	/**
	 * When the keeper last saw a launch's graduation obstructed: the pair refusing a pair step
	 * (`pair`) or another message holding the launch (`contended`), with the block and counts.
	 * `o.obstructions`, kept in the state file when one is given (G5-A6).
	 */
	private get obstructed(): Record<string, Obstruction> {
		return this.o.obstructions
	}
	/** Launches over their share whose deposit the pair refuses: the block their next message may go out in (G3 N-1). */
	private readonly overSharePace = new Map<HexString, { next: number; day: string }>()
	/** Launches at their listing deadline whose unwind the keeper withholds, and until when (ms, G3 N-1). */
	private readonly unwindWithheld = new Map<HexString, number>()
	/** Blocks in which the keeper's own failing `Graduate` may have stamped `failed_since`. */
	private readonly ownFailure = new Map<HexString, { from: number; to: number }>()
	/** The `failed_since` already examined per launch. */
	private readonly seenFailure = new Map<HexString, string>()
	private readonly unknownStates = new Set<string>()
	/**
	 * Driven launches with nothing to do now, and from when (ms) they may have: `Infinity` means
	 * only in rotation (RCD-02). Absent: read every pass.
	 */
	private readonly waitingUntil = new Map<HexString, number>()
	private idleCursor = 0
	/** Pass counter, and per due launch the pass it was last read in and last sent for (G3-D-04). */
	private passSeq = 0
	private readonly lastRead = new Map<HexString, number>()
	private readonly lastSent = new Map<HexString, number>()
	/** Each launch's pool VARA, last read: what its tip ceiling scales with (RCD-04). */
	private readonly poolVara = new Map<HexString, bigint>()
	/** Cost of the keeper's messages per launch that may have been paid since the last balance read. */
	private unmetered = new Map<HexString, bigint>()
	/** Per launch: its state and step as last read, since when, and the keeper's messages since. */
	private readonly progress = new Map<HexString, { key: string; since: number; sends: number }>()
	/** Code id per pair already read (null: no such program). */
	private readonly pairCodes = new Map<string, string | null>()
	/** Launches held because their own budget for the day (the UTC day named) is spent. */
	private readonly heldForBudget = new Map<HexString, string>()
	/** The UTC day on which the global budget was found spent, until a message fits again. */
	private budgetSpentOn?: string
	private finalityLag?: { best: number; finalized: number; at: number }
	/** Block the current wVARA pause counts from (`-Infinity`: it began before the keeper saw wVARA). */
	private pauseStart?: number
	private sawUnpaused = false
	private readonly pauses: Array<{ from: number; to: number }> = []
	/** `token:failed_since` → Graduate attempts after a pause that the failure fell inside (RCD-06). */
	private readonly pauseRetries = new Map<string, number>()
	/** When a launch's re-read (it moved on since the keeper read it) was last logged. */
	private readonly rereadLogged = new Map<HexString, number>()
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
	private readonly o: Required<Omit<KeeperOptions, 'budget' | 'launchBudget' | 'pairCodeIds'>> & {
		budget: DailyBudget
		launchBudget: KeyedDailyBudget
		pairCodeIds?: string[]
	}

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
			tipCeilingBps: 10,
			tipShareBps: 500,
			vetoPaceBlocks: 10,
			overShareReserveBps: 2_500,
			stallBlocks: 100,
			obstructions: {},
			saveObstructions: () => {},
			...opts,
			launchBudget: opts.launchBudget ?? new KeyedDailyBudget(opts.budget.limit / 10n, {}, () => {}, opts.now ?? Date.now),
		}
		this.backoff = new Backoff(6_000, 3_600_000, 12, this.o.now, this.o.fastRetries)
		this.nonces = new NonceSource(
			() => this.read(this.chain.nextNonce(), 'keeper nonce'),
			() => this.read(this.chain.checkpoint(), 'checkpoint'),
			KEEPER_ERA_BLOCKS,
			{
				inPool: this.chain.inPool ? (hash) => this.chain.inPool!(hash) : undefined,
				onLag: (best, finalized) => {
					this.finalityLag = { best, finalized, at: this.o.now() }
					this.alert(
						'finality',
						`finality lags: best block ${best}, finalized ${finalized}. Keeper nonces of unknown fate are released on the best chain once their era is over`
					)
				},
			}
		)
	}

	private read<T>(p: Promise<T>, what: string): Promise<T> {
		return withTimeout(p, READ_MS, what)
	}

	/** Logs a line an operator must act on, at most once per `everyMs` per kind. */
	private alert(kind: string, msg: string, everyMs = ALERT_EVERY_MS) {
		const now = this.o.now()
		const last = this.alerted.get(kind)
		if (last !== undefined && now - last < everyMs) return
		this.alerted.set(kind, now)
		this.log(`[keeper] ALERT ${msg}`)
	}

	private setPlace(token: HexString, place: Place) {
		this.place.set(token, place)
		if (place !== 'hot') {
			this.lastRead.delete(token)
			this.lastSent.delete(token)
		}
	}

	/** Something happened to `token` (an event): read it in the next pass, whatever it was. */
	wake(token: HexString) {
		const t = token.toLowerCase() as HexString
		this.setPlace(t, 'hot')
		this.waitingUntil.delete(t)
	}

	/**
	 * A `GraduationRetry` event (new launchpad interface, plan 4.4): a step answered "nothing left,
	 * run it again" without failing the launch. At a pair step, from a message the keeper did not
	 * send, it means a third party is holding the pair up: ALERT at once and hourly (RCA-01).
	 */
	onGraduationRetry(token: HexString, detail: { step?: unknown; reason?: unknown } = {}) {
		const t = token.toLowerCase() as HexString
		this.wake(t)
		if (this.inflight.has(t) || !PAIR_STEPS.includes(String(detail.step))) return
		this.noteObstruction(t, 'pair', String(detail.step))
		this.pairAlert(t, String(detail.step), `${String(detail.reason ?? 'no progress (GraduationRetry)')}, in a message the keeper did not send`)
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

	/**
	 * The launches this pass reads: driven ones, new ones, and a slice of the trading ones. Driven
	 * launches with something to do come first; those only waiting (Stuck, a backoff not yet due,
	 * one that cannot be retried, held for its budget or a wVARA pause) share what is left of
	 * `hotPerTick`, in rotation. Both groups rotate, so no number of launches ahead of it keeps a
	 * launch from being read (RCD-02).
	 */
	private pick(): HexString[] {
		const now = this.o.now()
		const due: HexString[] = []
		const waiting: HexString[] = []
		const fresh: HexString[] = []
		for (const [t, p] of this.place) {
			if (this.inflight.has(t)) continue
			if (p === 'hot') {
				const until = this.waitingUntil.get(t)
				if (until === undefined || now >= until) due.push(t)
				else waiting.push(t)
			} else if (p === 'fresh' && fresh.length < this.o.newPerTick) fresh.push(t)
		}
		// Due launches are read least recently read first, and sent for least recently sent first:
		// neither `hotPerTick` nor the in-flight limit can serve the same few every pass (RCD-02,
		// G3-D-04: the cursor advanced by the whole due list, so the first eight took every slot).
		const seq = (m: Map<HexString, number>, t: HexString) => m.get(t) ?? -1
		due.sort((a, b) => seq(this.lastRead, a) - seq(this.lastRead, b))
		const first = { taken: due.slice(0, this.o.hotPerTick) }
		first.taken.sort((a, b) => seq(this.lastSent, a) - seq(this.lastSent, b))
		this.passSeq++
		for (const t of first.taken) this.lastRead.set(t, this.passSeq)
		const rest = rotating(waiting, this.idleCursor, this.o.hotPerTick - first.taken.length)
		this.idleCursor = rest.next
		const hot = [...first.taken, ...rest.taken]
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
		if (isTerminal(info)) {
			// Unwound with part of its pool still written off: only RivrDEX can return it, and then
			// anyone books it with `Reclaim`. The keeper cannot see the return, so it tells a human
			// once, when it finds the launch (G3-D-09); OPERATIONS.md has the Stuck runbook.
			if (info.state === 'Aborted' && BigInt(info.pool_written_off ?? 0) > 0n) {
				this.alert(
					`writtenoff:${token}`,
					`${token} was unwound with ${String(info.pool_written_off)} planck of its pool written off: ask RivrDEX to return it, then send Reclaim(${token}) so its holders can claim it`,
					Number.MAX_SAFE_INTEGER
				)
			}
			return this.setPlace(token, 'terminal')
		}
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

	/**
	 * Follows wVARA's pause: the window of each pause, so a failure stamped inside one is not
	 * taken as the launch's own (RCD-06). A pause first seen at block B may have begun up to
	 * `PAUSE_NOTICE_BLOCKS` earlier; one already on when the keeper started has no known start.
	 */
	private trackPause(paused: boolean) {
		if (paused) {
			this.pauseStart ??= this.sawUnpaused ? this.lastHead - PAUSE_NOTICE_BLOCKS : -Infinity
			return
		}
		if (this.pauseStart !== undefined) {
			this.pauses.push({ from: this.pauseStart, to: this.lastHead })
			if (this.pauses.length > PAUSES_KEPT) this.pauses.shift()
			this.pauseStart = undefined
			// Everything held for the pause is read again at once.
			this.waitingUntil.clear()
		}
		this.sawUnpaused = true
	}

	/** The launch's `failed_since` falls inside a wVARA pause (the current one or a past one). */
	private failedDuringPause(info: LaunchView): boolean {
		if (info.failed_since === null || info.failed_since === undefined) return false
		const at = Number(info.failed_since)
		if (this.pauseStart !== undefined && at >= this.pauseStart) return true
		return this.pauses.some((p) => at >= p.from && at <= p.to)
	}

	/** Whether `action` moves wVARA: a graduation step, or an unwind of a launch that may hold wVARA. */
	private needsWvara(action: KeeperAction, info: LaunchView): boolean {
		return action === 'graduate' || (action === 'unwind' && info.wrapped !== false)
	}

	/** Notes the launch's state and step; a change is progress (RCD-04). */
	private trackProgress(token: HexString, info: LaunchView) {
		if (isTerminal(info)) {
			this.progress.delete(token)
			return
		}
		const key = `${info.state}/${info.step}/${info.busy ? 'busy' : ''}/${String(info.failed_since ?? '')}`
		const p = this.progress.get(token)
		if (!p || p.key !== key) {
			this.progress.set(token, { key, since: this.lastHead, sends: 0 })
			// Any change of state starts the tip again from its base (G3 N-1).
			this.streak.delete(token)
		}
	}

	/** Consecutive contested or failed attempts on `token` today at its current state (G3 N-1). */
	private streakOf(token: HexString): number {
		const s = this.streak.get(token)
		if (!s) return 0
		if (s.day !== utcDay(this.o.now()) || s.key !== (this.progress.get(token)?.key ?? '')) {
			this.streak.delete(token)
			return 0
		}
		return s.n
	}

	private bumpStreak(token: HexString) {
		this.streak.set(token, { n: this.streakOf(token) + 1, day: utcDay(this.o.now()), key: this.progress.get(token)?.key ?? '' })
	}

	/** The keeper saw `token`'s graduation obstructed: by the pair at `step`, or by another message. */
	private noteObstruction(token: HexString, kind: 'pair' | 'contended', step: string) {
		const o = this.obstructed[token] ?? { at: 0, head: 0, step, pair: 0, contended: 0 }
		o.at = this.o.now()
		o.head = this.lastHead
		if (step) o.step = step
		o[kind] += 1
		this.obstructed[token] = o
		this.o.saveObstructions()
	}

	/** The obstruction of `token` seen within `OBSTRUCTION_MEMORY_MS`, if any. */
	private recentObstruction(token: HexString) {
		const o = this.obstructed[token]
		if (!o) return undefined
		if (this.o.now() - o.at >= OBSTRUCTION_MEMORY_MS) {
			delete this.obstructed[token]
			this.o.saveObstructions()
			return undefined
		}
		return o
	}

	/**
	 * Another message held `token` against the keeper recently (a lock contest). Over its share
	 * such a launch is paced like a vetoed one, not held for the day: holding it let a third party
	 * who contested only the keeper's hourly probe run the launch into its deadline (G5-A1).
	 */
	private recentlyContested(token: HexString): boolean {
		const o = this.recentObstruction(token)
		return !!o && o.contended > 0
	}

	/** The pair refused `token`'s pair step recently and the launch is still at it: its deposit is being vetoed. */
	private depositVetoed(token: HexString, step: string | undefined): boolean {
		const o = this.recentObstruction(token)
		return !!o && o.pair > 0 && step !== undefined && PAIR_STEPS.includes(step)
	}

	/**
	 * Whether the keeper may approve to and deposit into this launch's pair: its code id must be
	 * one of `pairCodeIds` (C-02, plan 4.5). A rogue pair registered at the factory would pass the
	 * launchpad's own checks; this catches it before the keeper drives the pool into it. Advisory
	 * (anyone may call `Graduate`), so a refusal is an ALERT for people to act on.
	 */
	private async pairAllowed(token: HexString, info: LaunchView): Promise<boolean> {
		const ids = this.o.pairCodeIds
		if (!ids || !PAIR_CHECK_STEPS.includes(info.step)) return true
		const pair = typeof info.pair === 'string' ? info.pair.toLowerCase() : ''
		// No pair yet: FindOrCreatePair has not run, and it is what pins one.
		if (!/^0x[0-9a-f]{64}$/.test(pair) || pair === ZERO_ACTOR) return true
		let code = this.pairCodes.get(pair)
		if (code === undefined) {
			if (!this.chain.codeIdOf) {
				this.alert('pair-code', `PAIR_CODE_IDS is set but the keeper cannot read code ids: not driving ${token} at ${info.step}`, HOURLY)
				return false
			}
			try {
				const read = await this.read(this.chain.codeIdOf(pair as HexString), 'pair code id')
				code = read === null ? null : read.toLowerCase()
				// A program never changes its code: one read per pair.
				this.pairCodes.set(pair, code)
			} catch (e) {
				this.log(`[keeper] cannot read the code id of pair ${pair} of ${token}: ${describeError(e)}; not driving it this pass`)
				return false
			}
		}
		if (code !== null && ids.includes(code)) return true
		this.alert(
			`pair-code:${token}`,
			`refusing to drive the graduation of ${token} at ${info.step}: its pair ${pair} runs code ${code ?? '(no program)'}, ` +
				`not one of PAIR_CODE_IDS (${ids.join(', ')}). It may be a rogue pair (C-02): check it before anyone sends Graduate`,
			HOURLY
		)
		return false
	}

	/** One pass; returns the messages it sent (their outcome is logged when it arrives). */
	async tick(head?: number): Promise<Dispatched[]> {
		if (this.running) return []
		this.running = true
		try {
			this.lastHead = head ?? (await this.read(this.chain.head(), 'head'))
			const paused = this.o.wvaraPaused()
			this.trackPause(paused)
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
				this.trackProgress(token, info)
				if (info.pool_vara !== undefined) this.poolVara.set(token, planckOf(info.pool_vara))
				this.waitingUntil.delete(token)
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
				// A failure stamped while wVARA was paused is the pause's, not the launch's: after the
				// resume the keeper tries to list it before it unwinds it, and while the pause lasts it
				// waits rather than unwind (RCD-06).
				let pauseRetry: string | undefined
				if (
					action === 'unwind' &&
					info.state === 'Failed' &&
					info.fail_retryable &&
					!pastListingDeadline(info, this.lastHead) &&
					this.failedDuringPause(info)
				) {
					const key = `${token}:${String(info.failed_since)}`
					if (paused) {
						this.waitingUntil.set(token, Infinity)
						continue
					}
					if ((this.pauseRetries.get(key) ?? 0) < PAUSE_RETRIES) {
						action = 'graduate'
						pauseRetry = key
					}
				}
				if (info.state === 'Stuck') this.reportStuck(token, info)
				if (action === 'none') {
					// Waiting for a lock or a trade to expire is a matter of blocks: read it every pass.
					if (!info.busy && !info.lock) this.waitingUntil.set(token, Infinity)
					continue
				}
				if (this.inflight.has(token)) continue
				if (action === 'burnlp') {
					// Hourly, whatever the failures: it fails until RivrDEX resumes the LP token.
					const at = this.deferred.get(token)?.nextAttemptAt ?? 0
					if (at > this.o.now()) {
						this.waitingUntil.set(token, at)
						continue
					}
				} else if (!this.backoff.ready(`${token}:${action}`)) {
					this.waitingUntil.set(token, this.backoff.nextAt(`${token}:${action}`))
					continue
				}
				// A paused wVARA fails every step that moves it, and the unwind of a launch that holds
				// wVARA: wait for it to resume (the monitor raises the ALERT). Reconcile, the deferred
				// LP burn and the unwind of a launch that never wrapped do not touch wVARA (RCD-06).
				if (paused && this.needsWvara(action, info)) {
					this.waitingUntil.set(token, Infinity)
					continue
				}
				// Over its own budget for the day (RCD-04): a held Graduate goes out at the base tip once its
				// pace allows (hourly), so the keeper comes back when a griefer stops; anything else waits
				// for UTC midnight. A launch whose deposit the pair keeps refusing, or whose messages another
				// message keeps holding, is not held at all: it goes on at its own pace (G3 N-1, G5-A1).
				const today = utcDay(this.o.now())
				const graduateStep = info.state === 'Ready' ? 'WrapVara' : info.step
				let pace = this.overSharePace.get(token)
				if (pace && pace.day !== today) {
					this.overSharePace.delete(token)
					pace = undefined
				}
				if (this.heldForBudget.get(token) === today) {
					if (action === 'graduate' && (this.depositVetoed(token, graduateStep) || this.recentlyContested(token))) this.heldForBudget.delete(token)
					else if (action !== 'graduate' || !pace) {
						this.waitingUntil.set(token, nextUtcMidnight(this.o.now()))
						continue
					}
				}
				if (pace && action === 'graduate' && this.lastHead < pace.next) continue
				// At its listing deadline a launch whose graduation was obstructed within the last day
				// (the pair refusing its deposit, or messages holding it) may be the target of a forced
				// unwind: the keeper pages a human instead of unwinding it itself, and unwinds only a
				// day after the last obstruction. Anyone may still send the Unwind (G3 N-1).
				if (action === 'unwind' && pastListingDeadline(info, this.lastHead)) {
					const ob = this.recentObstruction(token)
					if (ob) {
						const until = ob.at + OBSTRUCTION_MEMORY_MS
						this.unwindWithheld.set(token, until)
						this.waitingUntil.set(token, until)
						this.alert(
							`page-unwind:${token}`,
							`PAGE: ${token} reached its listing deadline (block ${listingDeadline(info)}) while its graduation ` +
								`was being obstructed (${ob.pair} pair refusals, ${ob.contended} contested messages; the last at block ${ob.head}). Someone may be ` +
								`forcing an unwind (RCA-01, N-1). The keeper does not unwind it before ${new Date(until).toISOString()}; anyone else still may. ` +
								'An operator must look now: see "A launch held or obstructed by a third party" in docs/OPERATIONS.md',
							HOURLY
						)
						continue
					}
				}
				this.unwindWithheld.delete(token)
				if (action === 'graduate' && !(await this.pairAllowed(token, info))) {
					this.waitingUntil.set(token, Infinity)
					continue
				}
				// Every launch read is still classified; one that finds no free slot is sent for in a
				// later pass, ahead of those sent for in this one (RCD-02, G3-D-04).
				if (this.inflight.size >= this.o.maxInFlight) continue
				if (pauseRetry) this.pauseRetries.set(pauseRetry, (this.pauseRetries.get(pauseRetry) ?? 0) + 1)
				if (action === 'unwind') {
					this.alert(
						`unwind:${token}`,
						pastListingDeadline(info, this.lastHead)
							? `unwinding ${token}: its pool is not deposited and its listing deadline (block ${listingDeadline(info)}) has passed (OD-3)`
							: `unwinding ${token}: its graduation has failed since block ${String(info.failed_since)}, past its timeout`
					)
				}
				this.dispatch(token, action, action === 'graduate' ? (info.state === 'Ready' ? 'WrapVara' : info.step) : undefined)
				this.lastSent.set(token, this.passSeq)
				const p = this.progress.get(token)
				// The deferred LP burn fails by design while RivrDEX keeps the LP token paused.
				if (p && action !== 'burnlp') p.sends++
				sent.push({ token, action })
			}
			this.lastTickAt = this.o.now()
			return sent
		} finally {
			this.running = false
		}
	}

	/**
	 * Charges the budget with what the account really spent since the last pass (net of refunds),
	 * and each launch's budget with its share of it: in proportion to the cost of the keeper's
	 * messages for it that may have been paid meanwhile (RCD-04). Refunds are credited to the
	 * global budget only, so a launch's share is never understated.
	 */
	private async refreshBalance() {
		const weights = this.unmetered
		this.unmetered = new Map()
		try {
			this.balance = await this.read(this.chain.balance(), 'keeper balance')
		} catch (e) {
			for (const [t, w] of weights) this.unmetered.set(t, (this.unmetered.get(t) ?? 0n) + w)
			throw e
		}
		const spent = this.meter.observe(this.balance)
		if (spent > 0n) this.o.budget.spend(spent)
		else if (spent < 0n) this.o.budget.refund(-spent)
		if (spent <= 0n || !weights.size) return
		const entries = [...weights]
		const total = entries.reduce((a, [, w]) => a + w, 0n)
		if (total <= 0n) return
		let given = 0n
		entries.forEach(([t, w], i) => {
			const share = i === entries.length - 1 ? spent - given : (spent * w) / total
			given += share
			this.o.launchBudget.spend(t, share)
		})
	}

	/** Resolves when every message sent so far has its outcome. */
	async idle() {
		while (this.inflight.size) await Promise.allSettled([...this.inflight.values()])
	}

	private dispatch(token: HexString, action: Exclude<KeeperAction, 'none'>, step?: string) {
		const job = this.send(token, action, step)
			.catch((e) => this.log(`[keeper] ${action} ${token} crashed: ${describeError(e)}`))
			.finally(() => this.inflight.delete(token))
		this.inflight.set(token, job)
	}

	/**
	 * The most the keeper tips for one message of this launch: `maxTipPlanck`, or `tipCeilingBps`
	 * of its pool VARA when that is more. What is at stake sets the price of outbidding the keeper,
	 * not one fixed setting (RCD-04, OD-7); `send` also keeps it within the launch's budget.
	 */
	private tipCeiling(token: HexString): bigint {
		const byPool = ((this.poolVara.get(token) ?? 0n) * BigInt(this.o.tipCeilingBps)) / 10_000n
		let ceiling = byPool > this.o.maxTipPlanck ? byPool : this.o.maxTipPlanck
		// One message never tips more than a small part of the launch's share of the day, so a few
		// outbid messages cannot spend that share (G3 N-1).
		const byShare = (this.o.launchBudget.limit * BigInt(this.o.tipShareBps)) / 10_000n
		if (byShare < ceiling) ceiling = byShare
		return ceiling > this.o.tipPlanck ? ceiling : this.o.tipPlanck
	}

	private tipFor(token: HexString): bigint {
		const doublings = BigInt(Math.min(this.streakOf(token), 64))
		const tip = this.o.tipPlanck << doublings
		const ceiling = this.tipCeiling(token)
		return tip < ceiling ? tip : ceiling
	}

	/**
	 * A launch whose pair kept its pool: an ALERT, repeated hourly while it lasts. The keeper never
	 * unwinds it (RCA-04, OD-4): one balance read must not write the pool off for good.
	 */
	private reportStuck(token: HexString, info: LaunchView) {
		const from =
			info.failed_since === null || info.failed_since === undefined || info.stuck_timeout_blocks === undefined
				? undefined
				: Number(info.failed_since) + Number(info.stuck_timeout_blocks)
		this.alert(
			`stuck:${token}`,
			`launch ${token} is Stuck: the pair kept the pool's wVARA without minting liquidity (${info.fail_reason ?? '?'}). ` +
				'The keeper never unwinds a Stuck launch (RCA-04): ask RivrDEX to return the pool and follow the Stuck-pool ' +
				`runbook in docs/OPERATIONS.md. Anyone may unwind it ${from === undefined ? 'once its stuck timeout has passed' : `from block ${from}`}; ` +
				'a pool returned later is booked by Reclaim',
			HOURLY
		)
	}

	/** A third party is delaying a listing at the pair: ALERT at once, then hourly while it lasts (RCA-01). */
	private pairAlert(token: HexString, step: string, reason: string) {
		this.alert(
			`pair:${token}`,
			`the pair refused or timed out the ${step} step of ${token} (${reason}); nothing left the launchpad. ` +
				`Another caller's operation may be holding the pair (RCA-01): retrying every block at tip ${this.tipFor(token)} planck ` +
				'(a higher tip does not help against the pair), and not holding the launch for the day while it lasts',
			HOURLY
		)
	}

	/**
	 * The launchpad answered "nothing left, run the step again". At a pair step it is a third
	 * party's doing: no backoff and an ALERT (RCA-01, plan 4.4), but no tip rise: the pair's veto
	 * does not depend on the order of the messages (G3 N-1). Anywhere else simply again.
	 */
	private retried(token: HexString, key: string, action: string, r: { step?: unknown; reason?: unknown }) {
		this.backoff.contended(key)
		const step = String(r.step ?? '')
		if (PAIR_STEPS.includes(step)) {
			this.noteObstruction(token, 'pair', step)
			this.pairAlert(token, step, String(r.reason ?? NOTHING_LANDED))
			return
		}
		this.log(`[keeper] ${action} ${token}: ${String(r.reason ?? NOTHING_LANDED)}`)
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

	/** The launch moved on since it was read: read it again next pass, no backoff and no tip rise. */
	private reread(token: HexString, key: string, action: string, reason: string) {
		this.backoff.contended(key)
		this.wake(token)
		const now = this.o.now()
		const last = this.rereadLogged.get(token)
		if (last !== undefined && now - last < ALERT_EVERY_MS) return
		this.rereadLogged.set(token, now)
		this.log(`[keeper] ${action} ${token} refused: ${reason} (the launch moved on); reading it again`)
	}

	/**
	 * Another message held the launch: no backoff, and an ALERT the first time. The tip rises
	 * only when our own message lost (`raise`): a lock already held when the gas was estimated is
	 * not a lost ordering, and no message was sent (G3 N-1).
	 */
	private contended(token: HexString, key: string, action: string, reason: string, raise = true) {
		if (raise) this.bumpStreak(token)
		this.noteObstruction(token, 'contended', '')
		this.backoff.contended(key)
		this.alert(
			`contended:${token}`,
			`${action} ${token} was blocked (${reason}): another message holds this launch; retrying every block, tip now ${this.tipFor(token)} planck`
		)
	}

	/** `step`: for `graduate`, the step the launch was at when the keeper read it. */
	private async send(token: HexString, action: Exclude<KeeperAction, 'none'>, step?: string) {
		const key = `${token}:${action}`
		const name = FN[action]
		const { valuePerGas, keepAlivePlanck, budget, launchBudget } = this.o
		let tip = this.tipFor(token)
		const tx = this.svc.functions[name](token)
		// The nonce is taken right before signing (R-07); this one only serves the gas estimate.
		tx.withAccount(this.signer, { nonce: -1, tip })
		let gas: bigint
		try {
			gas = await this.gasFor(tx, name, this.backoff.failures(key))
		} catch (e) {
			if (e instanceof ContendedError) return this.contended(token, key, action, e.message, false)
			if (e instanceof RereadError) return this.reread(token, key, action, e.message)
			throw e
		}
		// Spend guards: none is the launch's fault, so none counts as a failure.
		const gasCost = gas * valuePerGas
		// Never tip more than the launch's own budget has left after the gas (RCD-04).
		const left = launchBudget.remaining(token) - gasCost
		if (tip > left) tip = left > 0n ? left : 0n
		// A Graduate over the launch's share of the day goes at the base tip, from the global budget,
		// at a pace (G3 N-1): every `vetoPaceBlocks` while the pair keeps refusing its deposit or
		// another message keeps holding the launch (such a launch is never held for the day), else
		// once an hour while it is held. Holding it until midnight let a few vetoes a day stop the
		// keeper and run the launch into its listing deadline (G3 N-1), and so did contesting only the
		// held launch's hourly probe (G5-A1).
		const overShare = action === 'graduate' && !launchBudget.covers(token, gasCost + tip)
		const vetoed = overShare && this.depositVetoed(token, step)
		const obstructed = vetoed || (overShare && this.recentlyContested(token))
		if (overShare) tip = this.o.tipPlanck
		const cost = gasCost + tip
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
			this.budgetSpentOn = utcDay(this.o.now())
			this.alert('budget', `daily keeper budget reached; not sending ${action} ${token}. /health is red until UTC midnight`)
			return
		}
		this.budgetSpentOn = undefined
		const today = utcDay(this.o.now())
		if (overShare && !obstructed && this.heldForBudget.get(token) !== today) {
			// One launch's share of the day: a launch somebody keeps outbidding the keeper on spends
			// its own share, then is held while every other launch keeps going (RCD-04); it is still
			// tried at the base tip once an hour (G3 N-1).
			this.heldForBudget.set(token, today)
			this.overSharePace.set(token, { next: this.lastHead + SLOW_PACE_BLOCKS, day: today })
			this.alert(
				`launch-budget:${token}`,
				`the keeper's budget for ${token} today is spent (${launchBudget.spent(token)} of ${launchBudget.limit} planck); ` +
					`holding it until UTC midnight while the other launches go on, except one Graduate at the base tip every ${SLOW_PACE_BLOCKS} blocks. ` +
					'Someone may be outbidding the keeper on it (RCD-04)'
			)
			return
		}
		if (overShare) {
			// The launches within their share keep a reserve of the global budget: below it, one
			// message an hour (G3 N-1).
			const reserve = (budget.limit * BigInt(this.o.overShareReserveBps)) / 10_000n
			const slow = !obstructed || !budget.covers(cost + this.reserved + reserve)
			const pace = slow ? SLOW_PACE_BLOCKS : this.o.vetoPaceBlocks
			this.overSharePace.set(token, { next: this.lastHead + pace, day: today })
			if (obstructed) {
				this.heldForBudget.delete(token)
				this.alert(
					`veto-over-share:${token}`,
					`the keeper's budget for ${token} today is spent while ${vetoed ? 'the pair keeps refusing its deposit (RCA-01)' : 'other messages keep holding it (G5-A1)'}. ` +
						`Not holding it: sending Graduate at the base tip every ${pace} blocks from the global budget, so the delay still ` +
						`costs whoever ${vetoed ? 'vetoes' : 'contests'} each attempt. An operator should look: see "A launch held or obstructed by a third party" in docs/OPERATIONS.md`,
					HOURLY
				)
			}
		}
		// Unwind, Reconcile and BurnDeferredLp over the launch's share wait for the next day (RCD-04).
		else if (!launchBudget.covers(token, cost)) {
			this.heldForBudget.set(token, today)
			this.alert(
				`launch-budget:${token}`,
				`the keeper's budget for ${token} today is spent (${launchBudget.spent(token)} of ${launchBudget.limit} planck); ` +
					`holding it until UTC midnight while the other launches go on. Someone may be outbidding the keeper on it (RCD-04)`
			)
			return
		}
		if (!overShare || obstructed) this.heldForBudget.delete(token)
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
			this.meterFor(token, cost)
			const result = (await withTimeout(response(), this.o.replyTimeoutMs, `${name} reply`)) as
				| { ok?: unknown; err?: unknown }
				| undefined
			if (result && typeof result === 'object' && 'err' in result) throw new ReplyError(result.err)
			// The re-check's launchpad (S2) answers a Retry with `Ok` naming the step it ran, plus a
			// `GraduationRetry` event; progress names the next step. At a pair step a Retry means a
			// third party held the pair up: next block and an ALERT, at the same tip (RCA-01, G3 N-1).
			const answered = result && typeof result === 'object' && 'ok' in result ? String(result.ok) : undefined
			if (action === 'graduate' && step !== undefined && answered === step && PAIR_STEPS.includes(step)) {
				return this.retried(token, key, action, { step, reason: 'the step made no progress (GraduationRetry)' })
			}
			this.backoff.succeeded(key, action === 'reconcile' ? RECONCILE_GAP_MS : 0)
			this.streak.delete(token)
			// Progress over the launch's share: the next step may go out at once, still at the base
			// tip; an obstruction puts it back on its pace (G3 N-1).
			const paced = this.overSharePace.get(token)
			if (paced) paced.next = 0
			this.log(`[keeper] ${action} ${token} -> ${toJson(result)}`)
			// Read it again next pass: the launch is finished once its LP is burned.
			if (action === 'burnlp') this.wake(token)
		} catch (e) {
			// Chain errors arrive as objects; log their name and docs, not "[object Object]" (P4A-09).
			const message = describeError(e)
			if (nonce !== undefined) {
				const hash = txHash(tx)
				// Refused by the pool: free now. Never entered it (`1016` and kin): free once the pool
				// confirms it (RCD-03). Anything else (a timeout, a dropped connection) may still be
				// in the pool: held until its era ends.
				if (isPoolRefusal(message)) this.nonces.settled(nonce)
				else if (isNotInPool(message)) await this.nonces.notInPool(nonce, hash)
				else {
					this.nonces.unknown(nonce, hash)
					this.meterFor(token, cost) // it may have been paid for
				}
			}
			if (isReread(message)) return this.reread(token, key, action, message)
			if (isContention(message)) return this.contended(token, key, action, message)
			if (action === 'burnlp') return this.burnLpFailed(token, message)
			if (e instanceof ReplyError) {
				const failed = graduationFailure(e.err)
				const reason = String(failed?.reason ?? '')
				// Our lock expired while we waited and another call took over: a race, not our failure.
				if (reason === LOCK_LOST) return this.contended(token, key, action, reason)
				// Nothing landed and nothing changed: run the step again next pass.
				const retry = graduationRetry(e.err)
				if (retry) return this.retried(token, key, action, retry)
				// Our own message failed the step and may have stamped `failed_since`. A send
				// failure or a call sent without its reply deposit (too little gas, RCA-06) is
				// returned without touching the launch.
				if (reason !== 'send failed' && !reason.startsWith('sent without a reply deposit')) {
					this.ownFailure.set(token, { from: sentAt, to: this.lastHead + 2 })
				}
				if (failed && failed.retryable === false) {
					this.alert(`stopped:${token}`, `graduation of ${token} failed at ${String(failed.step)} and cannot be retried (${String(failed.reason)}); it needs an operator`)
				}
			}
			this.bumpStreak(token)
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
			if (isReread(message)) throw new RereadError(message)
			return maxGas
		}
	}

	/** Notes a cost that may have left the balance for `token`'s message (see `refreshBalance`). */
	private meterFor(token: HexString, cost: bigint) {
		this.unmetered.set(token, (this.unmetered.get(token) ?? 0n) + cost)
	}

	/**
	 * What is wrong, for /health to turn red on (RCD-04): the daily budget is spent, launches are
	 * held because their own budget is spent, launches make no progress while the keeper keeps
	 * sending for them, finality lags. Empty when nothing is.
	 */
	problems(): string[] {
		const now = this.o.now()
		const today = utcDay(now)
		const out: string[] = []
		if (this.budgetSpentOn === today) out.push('the keeper daily budget is spent: nothing is sent until UTC midnight')
		const held = [...this.heldForBudget].filter(([, day]) => day === today).map(([t]) => t)
		if (held.length) out.push(`${held.length} launch(es) held for the day, their keeper budget spent: ${held.slice(0, 5).join(', ')}`)
		const paced = [...this.overSharePace].filter(([, p]) => p.day === today).map(([t]) => t)
		if (paced.length) {
			out.push(`${paced.length} launch(es) over their keeper budget while the pair refuses their deposit, driven at the base tip: ${paced.slice(0, 5).join(', ')}`)
		}
		const withheld = [...this.unwindWithheld].filter(([, until]) => now < until).map(([t]) => t)
		if (withheld.length) {
			out.push(`${withheld.length} launch(es) at their listing deadline after an obstructed graduation, unwind withheld for an operator: ${withheld.slice(0, 5).join(', ')}`)
		}
		const stalled = [...this.progress]
			.filter(([, p]) => p.sends > 0 && this.lastHead - p.since >= this.o.stallBlocks)
			.map(([t, p]) => `${t} (${p.key.split('/').slice(0, 2).join('/')} since block ${p.since}, ${p.sends} messages)`)
		if (stalled.length) {
			out.push(`${stalled.length} launch(es) without progress for ${this.o.stallBlocks}+ blocks while the keeper sends for them: ${stalled.slice(0, 5).join(', ')}`)
		}
		if (this.finalityLag && now - this.finalityLag.at < ALERT_EVERY_MS) {
			out.push(`finality lags: best block ${this.finalityLag.best}, finalized ${this.finalityLag.finalized}`)
		}
		return out
	}

	/** For /health. */
	status() {
		const count = (p: Place) => [...this.place.values()].filter((x) => x === p).length
		return {
			address: this.signer.address,
			balance: this.balance?.toString() ?? null,
			// False when the last message could not be paid for: the keeper is idle until topped up.
			canSend: this.canSend,
			// Why /health is red, if it is (RCD-04).
			problems: this.problems(),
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
