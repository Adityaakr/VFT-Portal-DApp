import type { HexString } from '@gear-js/api'
import type { KeyringPair } from '@polkadot/keyring/types'

import { Keeper, type KeeperOptions, type KeeperTx, type LaunchView } from '../src/keeper.ts'
import { DailyBudget } from '../src/rate-limit.ts'

export const tok = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as HexString
export const VARA = 10n ** 12n

export const base: LaunchView = {
	state: 'Trading',
	step: 'WrapVara',
	ready_at: 100,
	fail_retryable: true,
	fail_reason: '',
	failed_since: null,
	graduation_timeout_blocks: 28_800,
	busy: null,
	lock: false,
	lock_expires_at: 0,
	liquidity_added: false,
	pre_add_balances: null,
}

type Call = { token: HexString; fn: string; options?: { nonce?: number; tip?: bigint }; gas?: bigint; sent: boolean }
/** What a call does: a reply (`{ ok }` / `{ err }`), a thrown panic, or a transaction that never lands. */
type Outcome = { ok?: unknown; err?: unknown } | { panic: string } | 'stall' | { estimatePanic: string } | { chainError: unknown }

/** A launchpad with launches in memory; every read and every message is recorded. */
export class MockLaunchpad {
	order: HexString[] = []
	launches = new Map<HexString, LaunchView>()
	reads = new Map<HexString, number>()
	calls: Call[] = []
	/** Decides each call's outcome; default: `{ ok: 'WrapVara' }`. */
	outcome: (token: HexString, fn: string, n: number) => Outcome = () => ({ ok: 'WrapVara' })
	estimate = 50_000_000_000n

	add(n: number, launch: Partial<LaunchView> = {}) {
		const t = tok(n)
		this.order.push(t)
		this.launches.set(t, { ...base, ...launch })
		return t
	}

	readsOf(t: HexString) {
		return this.reads.get(t) ?? 0
	}

	totalReads() {
		return [...this.reads.values()].reduce((a, b) => a + b, 0)
	}

	private tx(token: HexString, fn: string): KeeperTx {
		const call: Call = { token, fn, sent: false }
		this.calls.push(call)
		const n = this.calls.filter((c) => c.token === token && c.fn === fn).length
		const outcome = this.outcome(token, fn, n)
		let gasInfo: { min_limit: { toString(): string } } | undefined
		return {
			withAccount: (_a, options) => (call.options = options),
			withGas: (g) => (call.gas = g),
			calculateGas: async () => {
				if (typeof outcome === 'object' && 'estimatePanic' in outcome) throw new Error(`panicked with '${outcome.estimatePanic}'`)
				gasInfo = { min_limit: this.estimate }
			},
			get gasInfo() {
				return gasInfo
			},
			signAndSend: async () => {
				call.sent = true
				if (outcome === 'stall') return new Promise<never>(() => {})
				if (typeof outcome === 'object' && 'chainError' in outcome) throw outcome.chainError
				return {
					response: async () => {
						if (typeof outcome === 'object' && 'panic' in outcome) throw new Error(`panicked with '${outcome.panic}'`)
						return outcome
					},
				}
			},
		}
	}

	port() {
		return {
			queries: {
				LaunchCount: () => ({ call: async () => this.order.length }),
				LaunchesPage: (offset: number, limit: number) => ({ call: async () => this.order.slice(offset, offset + limit) }),
				LaunchInfo: (t: HexString) => ({
					call: async () => {
						this.reads.set(t, this.readsOf(t) + 1)
						return this.launches.get(t) ?? null
					},
				}),
			},
			functions: {
				Graduate: (t: HexString) => this.tx(t, 'Graduate'),
				Unwind: (t: HexString) => this.tx(t, 'Unwind'),
				Reconcile: (t: HexString) => this.tx(t, 'Reconcile'),
				BurnDeferredLp: (t: HexString) => this.tx(t, 'BurnDeferredLp'),
			},
		}
	}
}

export function keeperFor(lp: MockLaunchpad, over: Partial<KeeperOptions> = {}, balance = 10_000n * VARA) {
	const logs: string[] = []
	const chain = { head: async () => 1000, balance: async () => balance }
	const signer = { address: 'kKeeper' } as unknown as KeyringPair
	const keeper = new Keeper(
		chain,
		lp.port(),
		signer,
		{
			valuePerGas: 100n,
			maxGas: 700_000_000_000n,
			budget: new DailyBudget(1_000_000n * VARA),
			keepAlivePlanck: VARA,
			tipPlanck: 10n,
			maxTipPlanck: 1000n,
			now: () => 0, // the clock never moves: only "retry at once" can retry in these tests
			...over,
		},
		(m) => logs.push(m)
	)
	return { keeper, logs, alerts: () => logs.filter((l) => l.includes('ALERT')) }
}

