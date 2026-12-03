import { GearApi, HexString } from '@gear-js/api'
import type { KeyringPair } from '@polkadot/keyring/types'
import { Sails, TransactionBuilder } from 'sails-js'

import type { DailyBudget } from './rate-limit.ts'

export type LaunchView = {
	state: string
	step: string
	ready_at: number | string
	fail_retryable: boolean
	failed_since: number | string | null
	graduation_timeout_blocks: number | string
	busy: { stuck: boolean; expires_at: number | string } | null
	lock: boolean
	lock_expires_at: number | string
	liquidity_added: boolean
	pre_add_balances: unknown | null
}

export type KeeperAction = 'graduate' | 'unwind' | 'reconcile' | 'none'

/**
 * Mirrors `GradStep::is_unwindable`: a failure up to and including AddLiquidity can still be
 * unwound. The contract has the last word; a `NotUnwindable` rejection is an ordinary failure.
 */
const UNWINDABLE_STEPS = ['WrapVara', 'FindOrCreatePair', 'ApproveToken', 'ApproveWvara', 'AddLiquidity']

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>
	return Promise.race([
		p,
		new Promise<T>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
		}),
	]).finally(() => clearTimeout(timer))
}

/**
 * Exponential backoff per key (`token:action`) so an action that keeps failing does not burn gas
 * every tick. It never gives up: from `maxFailures` on, the key is retried every `maxMs`.
 */
export class Backoff {
	private state = new Map<string, { failures: number; nextAt: number }>()

	constructor(
		private readonly baseMs = 6_000,
		private readonly maxMs = 3_600_000,
		private readonly maxFailures = 12,
		private readonly now: () => number = Date.now
	) {}

	ready(key: string): boolean {
		const s = this.state.get(key)
		return !s || this.now() >= s.nextAt
	}

	failed(key: string) {
		const failures = this.failures(key) + 1
		const delay = failures >= this.maxFailures ? this.maxMs : Math.min(this.maxMs, this.baseMs * 2 ** failures)
		this.state.set(key, { failures, nextAt: this.now() + delay })
	}

	/** Clears the failures; `minGapMs` keeps the key parked for that long all the same. */
	succeeded(key: string, minGapMs = 0) {
		if (minGapMs > 0) this.state.set(key, { failures: 0, nextAt: this.now() + minGapMs })
		else this.state.delete(key)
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
			const timedOut =
				launch.failed_since !== null &&
				head >= Number(launch.failed_since) + Number(launch.graduation_timeout_blocks)
			// Once our AddLiquidity may have reached the pair, the VARA is no longer ours to pull back.
			const unwindable =
				UNWINDABLE_STEPS.includes(launch.step) && !launch.liquidity_added && launch.pre_add_balances === null
			if (timedOut && unwindable) return 'unwind'
			return launch.fail_retryable ? 'graduate' : 'none'
		}
		default:
			return 'none'
	}
}

/** Nothing is left for the keeper to do, now or later. */
export function isSettled(launch: LaunchView): boolean {
	return (launch.state === 'Graduated' || launch.state === 'Aborted') && !launch.busy
}

const FN: Record<Exclude<KeeperAction, 'none'>, 'Graduate' | 'Unwind' | 'Reconcile'> = {
	graduate: 'Graduate',
	unwind: 'Unwind',
	reconcile: 'Reconcile',
}
const PAGE = 100
/** Every chain read is bounded, so one hung RPC call cannot stall the keeper. */
const READ_MS = 20_000
/** Settled launches are skipped; this often they are all read again in case that was wrong. */
const RESCAN_TICKS = 100
/** A griefer who keeps forcing stuck trades gets at most one Reconcile per launch per this. */
const RECONCILE_GAP_MS = 30_000
const ALERT_EVERY_MS = 300_000

export type KeeperOptions = {
	/** Planck charged per unit of gas (`gearBank.gasMultiplier`). */
	valuePerGas: bigint
	/** Ceiling for one message's gas, and the amount used when estimation fails. */
	maxGas: bigint
	/** What the keeper may spend per UTC day; beyond it the keeper only logs. */
	budget: DailyBudget
	/** Balance that must stay in the account on top of one message's gas. */
	keepAlivePlanck: bigint
}

export type KeeperResult = { token: HexString; action: KeeperAction; result: unknown }

export class Keeper {
	/** When the last complete pass ended (ms since epoch); 0 before the first. */
	lastTickAt = 0
	private running = false
	private ticks = 0
	private tokens: HexString[] = []
	private readonly settled = new Set<HexString>()
	private readonly backoff = new Backoff()
	private readonly alerted = new Map<string, number>()

	constructor(
		private readonly api: GearApi,
		private readonly sails: Sails,
		private readonly signer: KeyringPair,
		private readonly opts: KeeperOptions,
		private readonly log: (msg: string) => void = console.log
	) {}

	private get svc() {
		return this.sails.services.Launchpad
	}

	private read<T>(p: Promise<T>, what: string): Promise<T> {
		return withTimeout(p, READ_MS, what)
	}

	/** Logs a line an operator must act on, at most once per `ALERT_EVERY_MS` per kind. */
	private alert(kind: string, msg: string) {
		if (Date.now() - (this.alerted.get(kind) ?? 0) < ALERT_EVERY_MS) return
		this.alerted.set(kind, Date.now())
		this.log(`[keeper] ALERT ${msg}`)
	}

	/** The launch list only grows, so only the new tail is fetched. */
	private async refreshTokens() {
		if (this.ticks++ % RESCAN_TICKS === 0) {
			this.tokens = []
			this.settled.clear()
		}
		const count = Number(await this.read(this.svc.queries.LaunchCount().call(), 'LaunchCount'))
		while (this.tokens.length < count) {
			const page = (await this.read(
				this.svc.queries.LaunchesPage(this.tokens.length, PAGE).call(),
				'LaunchesPage'
			)) as HexString[]
			if (!page.length) break
			this.tokens.push(...page)
		}
	}

	/**
	 * Gas for one message: the node's estimate plus half, never above the ceiling. The ceiling
	 * itself is used when estimation fails and on every retry, so a low estimate cannot keep
	 * starving a step (a starved step counts as a failure towards the unwind timeout).
	 */
	private async gasFor(tx: TransactionBuilder<unknown>, what: string, estimate: boolean): Promise<bigint> {
		const { maxGas } = this.opts
		if (!estimate) return maxGas
		try {
			await withTimeout(tx.calculateGas(), READ_MS, `${what} gas estimate`)
			const gas = (BigInt(tx.gasInfo.min_limit.toString()) * 3n) / 2n
			return gas < maxGas ? gas : maxGas
		} catch {
			return maxGas
		}
	}

	private balance(): Promise<bigint> {
		return this.read(this.api.balance.findOut(this.signer.address), 'keeper balance').then((b) => b.toBigInt())
	}

	/** One pass over every unsettled launch; returns the actions taken. */
	async tick(): Promise<KeeperResult[]> {
		if (this.running) return []
		this.running = true
		try {
			const head = (await this.read(this.api.rpc.chain.getHeader(), 'head')).number.toNumber()
			await this.refreshTokens()
			let balance = await this.balance()
			const done: KeeperResult[] = []
			for (const token of this.tokens) {
				if (this.settled.has(token)) continue
				let info: LaunchView | null
				try {
					info = (await this.read(this.svc.queries.LaunchInfo(token).call(), 'LaunchInfo')) as LaunchView | null
				} catch (e) {
					// One unreadable launch must not hide the others.
					this.log(`[keeper] cannot read ${token}: ${String(e)}`)
					continue
				}
				if (!info) continue
				if (isSettled(info)) {
					this.settled.add(token)
					continue
				}
				let action = decide(info, head)
				// An unwind the contract keeps refusing must not park a launch that can still graduate.
				if (action === 'unwind' && info.fail_retryable && !this.backoff.ready(`${token}:unwind`)) action = 'graduate'
				const key = `${token}:${action}`
				if (action === 'none' || !this.backoff.ready(key)) continue

				// Spend guards: neither is the launch's fault, so neither counts as a failure.
				const { maxGas, valuePerGas, keepAlivePlanck, budget } = this.opts
				if (balance < maxGas * valuePerGas + keepAlivePlanck) {
					this.alert('balance', `keeper ${this.signer.address} holds ${balance} planck, too little to send; top it up`)
					break
				}
				const tx = this.svc.functions[FN[action]](token).withAccount(this.signer)
				const gas = await this.gasFor(tx, FN[action], this.backoff.failures(key) === 0)
				const cost = gas * valuePerGas
				if (!budget.covers(cost)) {
					this.alert('budget', `daily keeper budget reached; not sending ${action} ${token}`)
					break
				}
				try {
					tx.withGas(gas)
					const { response } = await withTimeout(tx.signAndSend(), 60_000, `${FN[action]} submit`)
					const result = (await withTimeout(response(), 120_000, `${FN[action]} reply`)) as
						| { ok?: unknown; err?: unknown }
						| undefined
					if (result && 'err' in result) throw new Error(JSON.stringify(result.err))
					this.backoff.succeeded(key, action === 'reconcile' ? RECONCILE_GAP_MS : 0)
					this.log(`[keeper] ${action} ${token} -> ${JSON.stringify(result)}`)
					done.push({ token, action, result })
				} catch (e) {
					// One stuck launch must not block the others; retried with exponential backoff.
					this.backoff.failed(key)
					this.log(`[keeper] ${action} ${token} failed: ${String(e)}`)
					if (this.backoff.alerting(key)) {
						this.alert(key, `${action} ${token} failed ${this.backoff.failures(key)} times; retrying hourly, needs an operator`)
					}
				}
				// Charge what the message really took (unused gas is refunded); if the balance
				// cannot be read, assume all of it.
				const after = await this.balance().catch(() => balance - cost)
				budget.spend(balance > after ? balance - after : 0n)
				balance = after
			}
			this.lastTickAt = Date.now()
			return done
		} finally {
			this.running = false
		}
	}
}
