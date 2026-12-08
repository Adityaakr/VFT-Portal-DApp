/**
 * The re-check of 2026-12-04, slice d (`rcd-keeper.test.ts`), inverted: each PoC there passed
 * while the bug was present; here the same scenario, as the fix plan (report.md 5.2, 6) describes
 * it, asserts the fix. Each test fails on the code before the fix (5f0d2d6).
 * Plus the keeper parts of plan 4.4 (RCA-01), 4.5 (C-02) and 5.1 (RCA-04).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { healthProblems } from '../src/app.ts'
import { Keeper, NonceSource, type KeeperOptions } from '../src/keeper.ts'
import { DailyBudget, KeyedDailyBudget } from '../src/rate-limit.ts'
import { MockLaunchpad, VARA, keeperFor, tok } from './keeper-mock.ts'

const health = (k: Keeper) =>
	healthProblems('keeper', { connected: true, keeperTickAgeMs: 0, keeperMs: 6000, keeperCanSend: k.status().canSend, keeperProblems: k.status().problems })

test('RCD-02: launches that stay driven without a message no longer starve a later launch', async () => {
	const lp = new MockLaunchpad()
	// 100 launches the keeper keeps in its driving set without ever sending for them.
	for (let i = 1; i <= 100; i++) lp.add(i, { state: 'Stuck', failed_since: 990, fail_reason: 'pair kept the pool' })
	const victim = lp.add(500, { state: 'Trading' })
	const { keeper } = keeperFor(lp)
	await keeper.tick(999)
	const readsBefore = lp.readsOf(victim)
	lp.launches.get(victim)!.state = 'Ready'
	let dispatched = 0
	for (let head = 1000; head < 1200; head++) {
		keeper.wake(victim)
		dispatched += (await keeper.tick(head)).length
		await keeper.idle()
	}
	// Was: read 0 times, 0 messages in 200 passes.
	assert.ok(lp.readsOf(victim) - readsBefore >= 190, `read ${lp.readsOf(victim) - readsBefore} times`)
	assert.ok(dispatched >= 190, `${dispatched} messages`)

	// Without the event: the trading rotation finds it, and from then on it is read every pass.
	const lpB = new MockLaunchpad()
	for (let i = 1; i <= 100; i++) lpB.add(i, { state: 'Stuck', failed_since: 990 })
	const vB = lpB.add(500, { state: 'Trading' })
	const kB = keeperFor(lpB).keeper
	await kB.tick(999)
	lpB.launches.get(vB)!.state = 'Ready'
	lpB.outcome = () => {
		lpB.launches.get(vB)!.state = 'Graduating'
		return { ok: 'WrapVara' }
	}
	let steps = 0
	for (let head = 1000; head < 1200; head++) {
		steps += (await kB.tick(head)).length
		await kB.idle()
	}
	// Was: exactly 1 step, then never read again.
	assert.ok(steps >= 190, `${steps} steps`)
})

test('RCD-02: with more actionable launches than hotPerTick, every one is still served, in rotation', async () => {
	const lp = new MockLaunchpad()
	for (let i = 1; i <= 30; i++) lp.add(i, { state: 'Graduating' })
	const { keeper } = keeperFor(lp, { hotPerTick: 10, maxInFlight: 10 })
	const served = new Set<string>()
	for (let head = 1000; head < 1010; head++) {
		for (const s of await keeper.tick(head)) served.add(s.token)
		await keeper.idle()
	}
	assert.equal(served.size, 30)
})

test('RCD-03: a "1016 Immediately Dropped" answer frees its nonce once the pool confirms it is not there', async () => {
	const lp = new MockLaunchpad()
	const a = lp.add(1, { state: 'Ready' })
	lp.add(2, { state: 'Ready' })
	lp.outcome = (t, _fn, n) =>
		t === a && n === 1 ? { chainError: new Error("1016: Immediately Dropped: The transaction couldn't enter the pool because of the limit") } : { ok: 'WrapVara' }
	const { keeper } = keeperFor(lp, { submitTimeoutMs: 20, now: () => lp.node.head * 3000 })
	let firstIncludedAt = 0
	for (let i = 0; i < 400 && !firstIncludedAt; i++) {
		await keeper.tick(lp.node.head)
		await keeper.idle()
		if (lp.node.included.length) firstIncludedAt = lp.node.head
		lp.node.advance(1)
	}
	// Was: nothing of the keeper's included for 66+ blocks.
	assert.ok(firstIncludedAt > 0 && firstIncludedAt - 1000 < 5, `stalled ${firstIncludedAt - 1000} blocks`)
	assert.equal(lp.node.included[0], 7, 'the nonce the dropped transaction had is used again at once')
})

test('RCD-03b: with finality stalled, a nonce of unknown fate is released on the best chain, and finality lag is reported', async () => {
	const chain = 7
	let best = 1000
	const finalized = 1000
	const lags: number[] = []
	const ns = new NonceSource(
		async () => chain,
		async () => ({ number: best, finalized, best, signing: {} }),
		64,
		{ onLag: (b) => lags.push(b) }
	)
	const first = (await ns.take()).nonce
	ns.unknown(first)
	const later: number[] = []
	for (let i = 0; i < 5; i++) {
		best += 1000
		const t = await ns.take()
		later.push(t.nonce)
		ns.unknown(t.nonce)
	}
	// Was: 8, 9, 10, 11, 12: every later message parked behind the gap at 7.
	assert.ok(later.includes(7), `nonces ${later.join(', ')}`)
	assert.ok(lags.length >= 5, 'each take with finality lagging is reported')

	// While the pool still holds the transaction, it keeps its nonce.
	const held = new NonceSource(async () => 3, async () => ({ number: best, finalized, best, signing: {} }), 64, { inPool: async () => true })
	const n = (await held.take()).nonce
	held.unknown(n, '0xabc')
	best += 1000
	assert.notEqual((await held.take()).nonce, n)
})

test('RCD-04 (H-01 keeper side): an attacker who wins every block on one launch no longer switches the keeper off for the others', async () => {
	const lp2 = new MockLaunchpad()
	const victim = lp2.add(1, { state: 'Graduating', step: 'FindOrCreatePair' })
	const other = lp2.add(2, { state: 'Ready' })
	lp2.outcome = (tk) => (tk === other ? { ok: 'WrapVara' } : { panic: 'GraduationInProgress' })
	let balance = 5_000n * VARA
	const budget = new DailyBudget(2_000n * VARA)
	const logs: string[] = []
	const chain = {
		head: async () => lp2.node.head,
		balance: async () => balance,
		nextNonce: async () => lp2.node.nextIndex(),
		checkpoint: async () => ({ number: lp2.node.head, finalized: lp2.node.head, signing: { era: 64, eraFrom: lp2.node.head } }),
	}
	const opts: KeeperOptions = {
		valuePerGas: 100n,
		maxGas: 700_000_000_000n,
		budget,
		keepAlivePlanck: VARA,
		tipPlanck: VARA / 100n,
		maxTipPlanck: VARA,
		now: () => 0,
		stallBlocks: 100,
	}
	const k = new Keeper(chain, lp2.port(), { address: 'kKeeper' } as never, opts, (m) => logs.push(m))
	lp2.launches.get(other)!.state = 'Trading'
	let heldAt = 0
	for (let blocks = 0; blocks < 5000; blocks++) {
		const sentNow = await k.tick(lp2.node.head)
		await k.idle()
		for (const s of sentNow) if (s.token !== other) balance -= VARA / 4n + (lp2.calls.at(-1)!.options!.tip ?? 0n)
		lp2.node.advance(1)
		if (logs.some((l) => l.includes(`budget for ${victim} today is spent`))) {
			heldAt = blocks
			break
		}
	}
	assert.ok(heldAt > 0, 'the contested launch is held once its own share is spent')
	assert.ok(!logs.some((l) => l.includes('daily keeper budget reached')), 'the global budget is untouched')
	const spent = Number((5_000n * VARA - balance) / VARA)
	assert.ok(spent <= 210, `spent ${spent} VARA on the contested launch (its share is 200)`)
	// /health is red while the launch is held, and says why.
	assert.match(health(k).join(' | '), /held for the day, their keeper budget spent|without progress/)

	lp2.launches.get(other)!.state = 'Ready'
	k.wake(other)
	const callsBefore = lp2.calls.length
	for (let i = 0; i < 20; i++) {
		await k.tick(lp2.node.head)
		await k.idle()
		lp2.node.advance(1)
	}
	// Was: 0 messages for any launch until UTC midnight, /health ok.
	const after = lp2.calls.slice(callsBefore).filter((c) => c.sent && c.token === other).length
	assert.ok(after > 0, `the other launch got ${after} messages`)
	// The contested launch is no longer held for the day (G5-A1: contesting only its hourly probe ran
	// it into its listing deadline): it goes on at the base tip, one message per `vetoPaceBlocks`
	// (10) at most, from the global budget.
	const toVictim = lp2.calls.slice(callsBefore).filter((c) => c.sent && c.token === victim)
	assert.ok(toVictim.length <= 3, `the contested launch got ${toVictim.length} messages in 20 blocks`)
	assert.ok(toVictim.every((c) => c.options?.tip === VARA / 100n), 'at the base tip')
})

test('RCD-04: a spent global budget, and a launch without progress while the keeper sends, turn /health red', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair' })
	lp.outcome = () => ({ panic: 'GraduationInProgress' })
	const { keeper } = keeperFor(lp, { stallBlocks: 20 })
	for (let head = 1000; head < 1019; head++) {
		await keeper.tick(head)
		await keeper.idle()
	}
	assert.deepEqual(health(keeper), [])
	await keeper.tick(1020)
	await keeper.idle()
	assert.match(health(keeper).join(' | '), /without progress for 20\+ blocks while the keeper sends/)

	const lp2 = new MockLaunchpad()
	lp2.add(1, { state: 'Ready' })
	const k2 = keeperFor(lp2, { budget: new DailyBudget(1n) }).keeper
	await k2.tick(1000)
	await k2.idle()
	assert.match(health(k2).join(' | '), /daily budget is spent/)
})

test('RCD-04: the tip ceiling rises with the pool at stake and is capped by the launch budget', async () => {
	const lp = new MockLaunchpad()
	// 1 000 000 VARA in the pool: 0.1 % is 1 000 VARA, far above the 1 VARA floor.
	lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair', pool_vara: (1_000_000n * VARA).toString() })
	lp.outcome = () => ({ panic: 'GraduationInProgress' })
	const { keeper } = keeperFor(lp, {
		tipPlanck: VARA / 100n,
		maxTipPlanck: VARA,
		launchBudget: new KeyedDailyBudget(50n * VARA),
	})
	for (let head = 1000; head < 1020; head++) {
		await keeper.tick(head)
		await keeper.idle()
	}
	const tips = lp.calls.filter((c) => c.sent).map((c) => c.options!.tip!)
	// Was: never above KEEPER_MAX_TIP_VARA (1 VARA), whatever was at stake.
	assert.ok(tips.some((t) => t > VARA), `tips ${tips.map((t) => Number(t) / 1e12).join(', ')}`)
	const gasCost = ((lp.estimate * 3n) / 2n) * 100n
	assert.ok(tips.every((t) => t + gasCost <= 50n * VARA), 'never above what the launch budget has left')
})

test('RCD-06 (H-04 keeper side): after a wVARA pause, a launch failed during it is listed, not unwound', async () => {
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Failed', step: 'WrapVara', failed_since: 1000, fail_retryable: true, fail_reason: 'wVARA mint failed: paused', graduation_timeout_blocks: 600 })
	let paused = true
	const { keeper } = keeperFor(lp, { wvaraPaused: () => paused })
	let sent = 0
	for (let head = 1001; head < 1700; head += 10) sent += (await keeper.tick(head)).length
	assert.equal(sent, 0)
	paused = false
	const next = await keeper.tick(1700)
	await keeper.idle()
	// Was: [{ token, action: 'unwind' }]: the clock had run through the pause.
	assert.deepEqual(next, [{ token: t, action: 'graduate' }])

	// A launch that failed before the pause and never wrapped is unwound even while it lasts.
	const lp2 = new MockLaunchpad()
	const u = lp2.add(1, { state: 'Trading' })
	let p2 = false
	const k2 = keeperFor(lp2, { wvaraPaused: () => p2 }).keeper
	await k2.tick(500)
	Object.assign(lp2.launches.get(u)!, { state: 'Failed', step: 'FindOrCreatePair', failed_since: 400, graduation_timeout_blocks: 100, wrapped: false })
	k2.wake(u)
	p2 = true
	assert.deepEqual(await k2.tick(1000), [{ token: u, action: 'unwind' }])
})

test('RCA-01 keeper part: a Retry at the pair is retried next block at the base tip with an ALERT, hourly while it lasts (G3 N-1)', async () => {
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Graduating', step: 'AddLiquidity' })
	// The re-check's launchpad (S2) answers a Retry with Ok naming the step it ran (plus a
	// GraduationRetry event), where progress names the next one.
	lp.outcome = () => ({ ok: 'AddLiquidity' })
	let now = 0
	const { keeper, alerts } = keeperFor(lp, { fastRetries: 0, now: () => now })
	for (let head = 1000; head < 1010; head++) {
		assert.equal((await keeper.tick(head)).length, 1, `block ${head}: no backoff`)
		await keeper.idle()
	}
	const tips = lp.calls.map((c) => c.options!.tip!)
	// Was [10, 20, 40, 80]: a rising tip buys nothing against a pair veto and only spent the
	// launch's share faster (G3 N-1).
	assert.deepEqual(tips.slice(0, 4), [10n, 10n, 10n, 10n])
	assert.equal(alerts().length, 1)
	assert.match(alerts()[0], /pair refused or timed out the AddLiquidity step .*no progress \(GraduationRetry\).*RCA-01/)
	now += 3_600_000
	await keeper.tick(1011)
	await keeper.idle()
	assert.equal(alerts().length, 2, 'again after an hour')
	assert.ok(lp.calls.every((c) => c.gas === (lp.estimate * 3n) / 2n), 'not our failure: gas is not raised')

	// The GraduationRetry event from someone else's message alerts too.
	const lp2 = new MockLaunchpad()
	const k2 = keeperFor(lp2)
	k2.keeper.onGraduationRetry(t, { step: 'BurnLp', reason: 'LP token paused' })
	assert.match(k2.alerts()[0], /BurnLp step.*did not send/)
})

test('C-02 keeper part: the keeper refuses to approve to or deposit into a pair whose code is not the reviewed one', async () => {
	const GOOD = `0x${'8c'.repeat(32)}`
	const ROGUE = `0x${'66'.repeat(32)}`
	const pairOk = `0x${'0a'.repeat(32)}`
	const pairBad = `0x${'0b'.repeat(32)}`
	const lp = new MockLaunchpad()
	const ok = lp.add(1, { state: 'Graduating', step: 'ApproveToken', pair: pairOk })
	const bad = lp.add(2, { state: 'Graduating', step: 'AddLiquidity', pair: pairBad })
	const early = lp.add(3, { state: 'Graduating', step: 'FindOrCreatePair', pair: `0x${'00'.repeat(32)}` })
	const reads: string[] = []
	const { keeper, alerts } = keeperFor(lp, { pairCodeIds: [GOOD] }, undefined, {
		codeIdOf: async (p) => {
			reads.push(p)
			return p === pairOk ? GOOD : ROGUE
		},
	})
	const sent = await keeper.tick(1000)
	await keeper.idle()
	assert.deepEqual(sent.map((s) => s.token).sort(), [ok, early].sort())
	assert.ok(!lp.calls.some((c) => c.token === bad), 'nothing sent toward the rogue pair')
	assert.match(alerts().join('\n'), new RegExp(`refusing to drive the graduation of ${bad} at AddLiquidity: its pair ${pairBad} runs code ${ROGUE}`))
	await keeper.tick(1001)
	await keeper.idle()
	assert.equal(reads.filter((r) => r === pairBad).length, 1, 'a code id is read once per pair')
	// An unwind of such a launch is not held: it pulls the pool back.
	assert.equal(lp.calls.filter((c) => c.token === bad).length, 0)
})

test('RCA-04 keeper part: with two Stuck launches the keeper sends nothing for either, ever', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Stuck', step: 'AddLiquidity', failed_since: 1000, graduation_timeout_blocks: 100 })
	lp.add(2, { state: 'Stuck', step: 'AddLiquidity', failed_since: 1000, graduation_timeout_blocks: 100 })
	const { keeper } = keeperFor(lp)
	for (let head = 1000; head < 3000; head += 50) assert.deepEqual(await keeper.tick(head), [])
	assert.equal(lp.calls.length, 0)
	void tok
})
