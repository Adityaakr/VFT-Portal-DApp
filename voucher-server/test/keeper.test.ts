import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { HexString } from '@gear-js/api'
import type { KeyringPair } from '@polkadot/keyring/types'

import { Keeper, type KeeperOptions, type KeeperTx, type LaunchView, SpendMeter, decide, isTerminal } from '../src/keeper.ts'
import { DailyBudget } from '../src/rate-limit.ts'

const tok = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as HexString
const VARA = 10n ** 12n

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
class MockLaunchpad {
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

test('a pass reads a bounded set of launches, and finished ones never again (M-21, P4A-08)', async () => {
	const lp = new MockLaunchpad()
	for (let i = 1; i <= 1000; i++) lp.add(i)
	const done = [lp.add(2001, { state: 'Graduated' }), lp.add(2002, { state: 'Aborted' }), lp.add(2003, { state: 'Stuck' })]
	const ready = lp.add(3000, { state: 'Ready' })
	lp.outcome = () => ({ ok: 'WrapVara' })
	const { keeper } = keeperFor(lp)
	let head = 1000
	// Discovery: 200 new launches per pass.
	for (let i = 0; i < 6; i++) await keeper.tick(head++)
	await keeper.idle()
	for (const t of done) assert.equal(lp.readsOf(t), 1, 'finished launches are read once')
	assert.equal(keeper.status().launches.finished, 3)

	// From now on, each pass reads the driven launch plus 50 trading ones, at 1004 launches as at 10.
	for (let i = 0; i < 10; i++) {
		const before = lp.totalReads()
		await keeper.tick(head++)
		await keeper.idle()
		assert.ok(lp.totalReads() - before <= 51, `pass ${i} read ${lp.totalReads() - before}`)
	}
	for (const t of done) assert.equal(lp.readsOf(t), 1, 'and never again')
	assert.ok(lp.readsOf(ready) >= 10, 'the launch being driven is read every pass')

	// A trading launch that sells out is picked up by its Ready event at once.
	lp.launches.set(tok(999), { ...base, state: 'Ready' })
	keeper.wake(tok(999))
	const sent = await keeper.tick(head++)
	assert.ok(sent.some((s) => s.token === tok(999) && s.action === 'graduate'))
	await keeper.idle()
	// An event on a finished launch (a stuck sell after an unwind) brings it back too.
	lp.launches.set(done[1], { ...base, state: 'Aborted', busy: { stuck: true, expires_at: 0 } })
	keeper.wake(done[1])
	assert.deepEqual(
		(await keeper.tick(head++)).filter((s) => s.token === done[1]),
		[{ token: done[1], action: 'reconcile' }]
	)
})

test('a transaction that is never included does not hold up the pass (M-21, P4A-08)', async () => {
	const lp = new MockLaunchpad()
	const stuck = lp.add(1, { state: 'Ready' })
	const other = lp.add(2, { state: 'Ready' })
	lp.outcome = (t) => (t === stuck ? 'stall' : { ok: 'WrapVara' })
	const { keeper, logs } = keeperFor(lp, { submitTimeoutMs: 100 })
	const started = Date.now()
	const sent = await keeper.tick(1000)
	assert.ok(Date.now() - started < 50, 'the pass did not wait for the stuck transaction')
	assert.deepEqual(
		sent.map((s) => s.token),
		[stuck, other]
	)
	// While it is pending, the stuck launch gets no second message; the other one goes on.
	await new Promise((r) => setTimeout(r, 5))
	const again = await keeper.tick(1001)
	assert.deepEqual(
		again.map((s) => s.token),
		[other]
	)
	await keeper.idle()
	assert.ok(logs.some((l) => l.includes(`graduate ${stuck} failed`) && l.includes('timed out')))
	// Single flight per launch: never two messages for one launch at once.
	assert.equal(lp.calls.filter((c) => c.token === stuck && c.sent).length, 1)
})

test('keeper messages use the pool-aware nonce and carry a tip (M-21, H-01)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	const { keeper } = keeperFor(lp)
	await keeper.tick(1000)
	await keeper.idle()
	assert.deepEqual(lp.calls[0].options, { nonce: -1, tip: 10n })
})

test('a Graduate blocked by someone else is retried in the next block, with a rising tip and an ALERT (H-01, V1-04)', async () => {
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair' })
	// A griefer's message holds the lock in each block the keeper tries, 15 times over.
	lp.outcome = (_t, _fn, n) => (n <= 15 ? { panic: 'GraduationInProgress' } : { ok: 'FindOrCreatePair' })
	const { keeper, alerts, logs } = keeperFor(lp)
	for (let head = 1000; head < 1016; head++) {
		const sent = await keeper.tick(head)
		assert.equal(sent.length, 1, `block ${head}: sent again, no backoff`)
		await keeper.idle()
	}
	const tips = lp.calls.map((c) => c.options?.tip)
	assert.deepEqual(tips.slice(0, 8), [10n, 20n, 40n, 80n, 160n, 320n, 640n, 1000n], 'the tip doubles up to its maximum')
	assert.equal(tips[15], 1000n)
	assert.equal(alerts().length, 1, 'one ALERT, on the first blocked attempt')
	assert.match(alerts()[0], /blocked .*GraduationInProgress.*another message holds/)
	assert.ok(logs.some((l) => l.includes(`graduate ${t} -> {"ok":"FindOrCreatePair"}`)))
	// Success resets the tip.
	await keeper.tick(1020)
	await keeper.idle()
	assert.equal(lp.calls.at(-1)!.options?.tip, 10n)
})

test('a lock seen at gas estimation costs nothing: no message is sent (H-01, P4A-09)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating' })
	lp.outcome = (_t, _fn, n) => (n <= 2 ? { estimatePanic: 'TradeInProgress' } : { ok: 'WrapVara' })
	const { keeper } = keeperFor(lp)
	for (let head = 1000; head < 1003; head++) {
		await keeper.tick(head)
		await keeper.idle()
	}
	assert.deepEqual(
		lp.calls.map((c) => c.sent),
		[false, false, true]
	)
})

test('the first failure the keeper did not cause is an ALERT and is retried at once (H-01, P2B-10, P5-01)', async () => {
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Failed', step: 'AddLiquidity', failed_since: 880, fail_reason: 'send failed' })
	const { keeper, alerts } = keeperFor(lp)
	const sent = await keeper.tick(900)
	assert.deepEqual(sent, [{ token: t, action: 'graduate' }])
	await keeper.idle()
	assert.equal(alerts().length, 1)
	assert.match(alerts()[0], /failed at block 880 .*did not send/)
	// Seen once is enough: no repeat for the same failure.
	await keeper.tick(901)
	await keeper.idle()
	assert.equal(alerts().length, 1)
})

test('a failure stamped by the keeper itself is not reported as foreign', async () => {
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Graduating', step: 'AddLiquidity' })
	lp.outcome = () => {
		// Our own message fails the step and stamps failed_since in its block.
		lp.launches.set(t, { ...base, state: 'Failed', step: 'AddLiquidity', failed_since: 1001, fail_reason: 'callee replied with an error' })
		return { err: { graduationFailed: { step: 'AddLiquidity', reason: 'callee replied with an error', retryable: true } } }
	}
	const { keeper, alerts } = keeperFor(lp)
	await keeper.tick(1000)
	await keeper.idle()
	await keeper.tick(1002)
	await keeper.idle()
	assert.deepEqual(alerts(), [])
})

test('own failures are retried in consecutive blocks before backing off (H-01, V1-02)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating', step: 'AddLiquidity' })
	lp.outcome = () => ({ err: { graduationFailed: { step: 'AddLiquidity', reason: 'callee replied with an error', retryable: true } } })
	const { keeper } = keeperFor(lp, { fastRetries: 3 })
	const sentPerBlock: number[] = []
	for (let head = 1000; head < 1006; head++) {
		sentPerBlock.push((await keeper.tick(head)).length)
		await keeper.idle()
	}
	assert.deepEqual(sentPerBlock, [1, 1, 1, 1, 0, 0], 'four attempts in four blocks, then the backoff (clock frozen)')
})

test('a GraduationFailed event the keeper did not cause is an ALERT and resets its backoff (H-01)', async () => {
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Graduating' })
	lp.outcome = () => ({ err: { graduationFailed: { step: 'WrapVara', reason: 'x', retryable: true } } })
	const { keeper, alerts } = keeperFor(lp, { fastRetries: 0 })
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal((await keeper.tick(1001)).length, 0, 'backing off after its own failure')
	// Its own failure's event (same blocks) is not reported ...
	keeper.onGraduationFailed(t, { step: 'WrapVara', reason: 'x' })
	assert.equal(alerts().length, 0)
	// ... a later one is somebody else's.
	assert.equal((await keeper.tick(1005)).length, 0)
	keeper.onGraduationFailed(t, { step: 'FindOrCreatePair', reason: 'send failed' })
	assert.match(alerts().at(-1)!, /GraduationFailed .* did not send/)
	assert.equal((await keeper.tick(1010)).length, 1, 'retried at once')
})

test('Stuck and other states the keeper does not drive get no message (contract change tolerance)', async () => {
	assert.equal(decide({ ...base, state: 'Stuck' }, 10_000), 'none')
	assert.equal(isTerminal({ ...base, state: 'Stuck' }), true)
	assert.equal(decide({ ...base, state: 'SomethingNew' }, 10_000), 'none')
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Stuck' })
	lp.add(2, { state: 'SomethingNew' })
	const { keeper, logs } = keeperFor(lp)
	for (let head = 1000; head < 1003; head++) assert.deepEqual(await keeper.tick(head), [])
	assert.equal(lp.calls.length, 0)
	assert.equal(logs.filter((l) => l.includes('"SomethingNew"')).length, 1, 'an unknown state is logged once')
})

test('a retry does not lock KEEPER_MAX_GAS: the estimate grows with our failures instead (P4A-09)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating' })
	lp.outcome = () => ({ err: { graduationFailed: { step: 'WrapVara', reason: 'x', retryable: true } } })
	const { keeper } = keeperFor(lp)
	for (let head = 1000; head < 1004; head++) {
		await keeper.tick(head)
		await keeper.idle()
	}
	const est = (lp.estimate * 3n) / 2n
	assert.deepEqual(
		lp.calls.map((c) => c.gas),
		[est, est * 2n, est * 4n, est * 8n]
	)
	assert.ok(lp.calls.every((c) => c.gas! < 700_000_000_000n), 'never the 700e9 ceiling while estimates work')
})

test('a keeper that cannot pay says so in its status and an ALERT, and sends nothing (P4A-09)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	// 71 VARA used to be "too little" for any message (700e9 gas); now the real need decides.
	const { keeper, alerts } = keeperFor(lp, {}, VARA / 2n)
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(lp.calls.filter((c) => c.sent).length, 0)
	assert.equal(keeper.status().canSend, false)
	assert.equal(keeper.status().balance, String(VARA / 2n))
	assert.match(alerts()[0], /holds 500000000000 planck .* needs \d+\. Top it up/)

	const rich = keeperFor(lp, {}, 100n * VARA)
	await rich.keeper.tick(1000)
	await rich.keeper.idle()
	assert.equal(rich.keeper.status().canSend, true)
	assert.equal(lp.calls.filter((c) => c.sent).length, 1, 'a modest balance is enough for an estimated message')
})

test('chain errors are logged readably and a non-retryable failure is an ALERT (P4A-09)', async () => {
	const lp = new MockLaunchpad()
	const a = lp.add(1, { state: 'Ready' })
	const b = lp.add(2, { state: 'Failed', step: 'BurnLp', fail_retryable: false, failed_since: 990, fail_reason: 'pair refused' })
	lp.outcome = () => ({ chainError: { method: 'InsufficientBalance', name: 'InsufficientBalance', docs: 'Not enough balance' } })
	const { keeper, logs, alerts } = keeperFor(lp)
	await keeper.tick(1000)
	await keeper.idle()
	const line = logs.find((l) => l.includes(`graduate ${a} failed`))!
	assert.match(line, /InsufficientBalance: Not enough balance/)
	assert.ok(!logs.some((l) => l.includes('[object Object]')))
	assert.ok(alerts().some((l) => l.includes(b) && l.includes('cannot be retried')), 'non-retryable failure alerted')
})

test('the spend meter charges drops, credits gas refunds, and ignores top-ups', () => {
	const m = new SpendMeter(5)
	assert.equal(m.observe(1000n), 0n, 'first reading')
	assert.equal(m.observe(900n), 100n, 'gas locked: charged')
	assert.equal(m.observe(990n), -90n, 'unused gas back: credited')
	assert.equal(m.observe(5000n), -10n, 'a top-up is credited only up to the recent charges')
	assert.equal(m.observe(6000n), 0n)
	assert.equal(m.observe(5990n), 10n)
})
