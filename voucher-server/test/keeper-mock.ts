import type { HexString } from '@gear-js/api'
import type { KeyringPair } from '@polkadot/keyring/types'

import { KEEPER_ERA_BLOCKS, Keeper, type KeeperChain, type KeeperOptions, type KeeperTx, type LaunchView } from '../src/keeper.ts'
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

type Call = {
	token: HexString
	fn: string
	options?: { nonce?: number; tip?: bigint; era?: number; eraFrom?: number }
	gas?: bigint
	sent: boolean
	/** Set when signed, like the extrinsic's hash. */
	hash?: string
}

/**
 * The keeper account as its node sees it (R-07): the nonce on chain and the transactions in the
 * pool. A transaction whose nonce is next (after the chain and the ready ones) is ready; one
 * above a gap waits in the future queue. Ready ones are included at once unless `congested`.
 * The node's next nonce (`accountNextIndex`) counts the chain and the ready ones, not the
 * future ones. A transaction leaves the pool when it is included, dropped, or its era ends; the
 * sender hears only of an inclusion or of a refusal when it submits.
 */
export class MockNode {
	head = 1000
	onChain = 7
	congested = false
	pool = new Map<number, { until: number; include: () => void; hash?: string }>()
	/** Nonces included, in order. */
	included: number[] = []

	nextIndex(): number {
		let n = this.onChain
		while (this.pool.has(n)) n++
		return n
	}

	/**
	 * Submits a transaction mortal for `era` blocks from block `from` (default: now); resolves
	 * when it is included (never, if it leaves the pool otherwise).
	 */
	submit(nonce: number, era = 128, from = this.head, hash?: string): Promise<void> {
		if (nonce < this.onChain) throw new Error('1010: Invalid Transaction: Transaction is outdated')
		if (this.pool.has(nonce)) throw new Error('1014: Priority is too low: (1 vs 1)')
		return new Promise<void>((include) => {
			this.pool.set(nonce, { until: from + era, include, hash })
			this.process()
		})
	}

	/** Whether the pool holds a transaction with this hash (`author_pendingExtrinsics`). */
	hasHash(hash: string): boolean {
		return [...this.pool.values()].some((t) => t.hash === hash)
	}

	/** The transaction leaves the pool without being included (another node's pool, a restart). */
	drop(nonce: number) {
		this.pool.delete(nonce)
	}

	advance(blocks: number) {
		this.head += blocks
		this.process()
	}

	process() {
		for (const [n, t] of this.pool) if (t.until < this.head) this.pool.delete(n)
		while (!this.congested && this.pool.has(this.onChain)) {
			const t = this.pool.get(this.onChain)!
			this.pool.delete(this.onChain)
			this.included.push(this.onChain)
			this.onChain++
			t.include()
		}
	}
}

/**
 * What a call does: a reply (`{ ok }` / `{ err }`), a thrown panic, a transaction the pool refuses
 * (`chainError`), or one whose inclusion the keeper never hears of (`stall`: it is included, but
 * the status subscription is lost).
 */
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
	node = new MockNode()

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
			get extrinsic() {
				return call.hash ? { hash: { toHex: () => call.hash! } } : undefined
			},
			signAndSend: async () => {
				call.sent = true
				call.hash = `0x${this.calls.indexOf(call).toString(16).padStart(64, '0')}`
				if (typeof outcome === 'object' && 'chainError' in outcome) throw outcome.chainError
				// -1 is the node's next nonce when the transaction is signed.
				const nonce = call.options?.nonce === -1 || call.options?.nonce === undefined ? this.node.nextIndex() : call.options.nonce
				await new Promise((r) => setTimeout(r, 1)) // signing and submitting take a moment
				const included = this.node.submit(nonce, call.options?.era, call.options?.eraFrom, call.hash)
				// Like sails-js: resolves once the transaction is in a block.
				await included
				if (outcome === 'stall') return new Promise<never>(() => {})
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

export function keeperFor(
	lp: MockLaunchpad,
	over: Partial<KeeperOptions> = {},
	balance = 10_000n * VARA,
	chainOver: Partial<KeeperChain> = {}
) {
	const logs: string[] = []
	const chain: KeeperChain = {
		head: async () => lp.node.head,
		balance: async () => balance,
		nextNonce: async () => lp.node.nextIndex(),
		// The mock node reads the era from these options as the real signer would.
		checkpoint: async () => ({ number: lp.node.head, finalized: lp.node.head, signing: { era: KEEPER_ERA_BLOCKS, eraFrom: lp.node.head } }),
		inPool: async (hash: string) => lp.node.hasHash(hash),
		...chainOver,
	}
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

