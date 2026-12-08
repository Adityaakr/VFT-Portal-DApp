import { test } from 'node:test'
import assert from 'node:assert/strict'

import { KEEPER_ERA_BLOCKS, NonceSource, SpendMeter, decide, isTerminal } from '../src/keeper.ts'
import { isPoolRefusal } from '../src/util.ts'
import { MockLaunchpad, VARA, base, keeperFor, tok } from './keeper-mock.ts'

test('a pass reads a bounded set of launches, and finished ones never again (M-21, P4A-08)', async () => {
	const lp = new MockLaunchpad()
	for (let i = 1; i <= 1000; i++) lp.add(i)
	const done = [lp.add(2001, { state: 'Graduated' }), lp.add(2002, { state: 'Aborted' }), lp.add(2003, { state: 'Graduated' })]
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
	assert.deepEqual(lp.calls[0].options, { nonce: 7, tip: 10n, era: KEEPER_ERA_BLOCKS, eraFrom: 1000 })
})

test('nonces: from the node count up, skipping held ones; an unknown fate holds until its era ends (R-07)', async () => {
	let chain = 7
	let head = 1000
	let finalityLag = 0
	const source = () =>
		new NonceSource(async () => chain, async () => ({ number: head, finalized: head - finalityLag, signing: { at: head } }), 64)
	const n = async (s: NonceSource) => (await s.take()).nonce
	const nonces = source()
	// Signed at once: all distinct, though the node answers 7 to each.
	assert.deepEqual(await Promise.all([n(nonces), n(nonces), n(nonces)]), [7, 8, 9])
	nonces.settled(8) // refused by the pool
	assert.equal(await n(nonces), 8, 'a refused nonce is free at once')
	// The era options come from the checkpoint the nonce was taken at.
	assert.deepEqual((await nonces.take()).signing, { at: 1000 })

	// Re-review, case 1: a transaction ready in the pool times out (fate unknown), is counted by
	// the node, then leaves the pool unincluded. Its nonce must come back once its era is over.
	const ns = source()
	const a = await n(ns) // era from block 1000
	ns.unknown(a)
	chain = 8 // a is ready in the pool
	assert.equal(await n(ns), 8)
	chain = 7 // a left the pool: the node counts 7 again
	head = 1000 + 64
	assert.equal(await n(ns), 9, 'a can still be included up to the end of its era: not reused')
	ns.settled(9)
	head = 1000 + 64 + 2 // a's era is over
	assert.equal(await n(ns), 7, 'the gap closes: nothing stays stuck behind it')
	// However late the signing or the failure, the era is the checkpoint's: a hold taken at
	// block 1100 ends at 1166 even if the failure is seen at 1150.
	head = 1100
	chain = 10
	const late = await n(ns)
	head = 1150
	ns.unknown(late)
	head = 1165
	assert.notEqual(await n(ns), late)
	// Released by the finalized number: a reorganisation cannot take that back.
	head = 1166
	finalityLag = 3
	assert.notEqual(await n(ns), late, 'not while the end of its era is not final')
	finalityLag = 0
	assert.equal(await n(ns), late)

	// Re-review, case 2: A refused, B parked behind the gap and timed out. A new transaction
	// fills the gap; the next one must not reuse B's nonce while B may still be included.
	head = 2000
	chain = 20
	const ms = source()
	const [A, B] = await Promise.all([n(ms), n(ms)])
	ms.settled(A) // refused
	ms.unknown(B) // parked in the future queue, then timed out
	assert.equal(await n(ms), 20, 'the gap is filled')
	assert.equal(await n(ms), 22, "B's nonce is not reused while B may land")
})

test('messages signed at once never share a nonce; a refused one leaves no gap (R-07)', async () => {
	const lp = new MockLaunchpad()
	const tokens = [1, 2, 3, 4].map((n) => lp.add(n, { state: 'Ready' }))
	// The second launch's message is refused by the pool (it never enters it).
	lp.outcome = (t) => (t === tokens[1] ? { chainError: new Error('1010: Invalid Transaction: Inability to pay some fees') } : { ok: 'WrapVara' })
	const { keeper, logs } = keeperFor(lp, { submitTimeoutMs: 50 })
	// All four are signed before any reaches the pool.
	assert.equal((await keeper.tick(1000)).length, 4)
	await keeper.idle()
	lp.outcome = () => ({ ok: 'WrapVara' })
	await keeper.tick(1001)
	await keeper.idle()
	assert.ok(!logs.some((l) => l.includes('Priority is too low')), 'no nonce used twice')
	assert.equal(lp.node.pool.size, 0, 'nothing waits behind a gap')
	const all = lp.node.included
	assert.deepEqual(all, all.map((_, i) => 7 + i))
	assert.ok(all.length >= 7, `${all}`)
})

test('a transaction that left the pool unincluded does not stop the keeper for good (R-07, re-review)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	const { keeper } = keeperFor(lp, { submitTimeoutMs: 30 })
	// Congested: the message is ready in the pool but not included before the keeper gives up.
	lp.node.congested = true
	await keeper.tick(1000)
	await keeper.idle()
	assert.deepEqual([...lp.node.pool.keys()], [7])
	// It then leaves the pool without being included.
	lp.node.drop(7)
	lp.node.congested = false
	// Until its era is over the keeper does not reuse 7: its messages wait behind the gap.
	await keeper.tick(1001)
	await keeper.idle()
	assert.deepEqual(lp.node.included, [])
	// After the era, 7 is handed out again and the keeper moves on.
	lp.node.advance(64 + 6)
	for (let i = 0; i < 3; i++) {
		await keeper.tick(lp.node.head + i)
		await keeper.idle()
	}
	assert.ok(lp.node.included.length >= 2, `included ${lp.node.included}`)
	assert.deepEqual(lp.node.included, lp.node.included.map((_, i) => 7 + i))
})

test('keeper transactions carry the era of the checkpoint their nonce was taken at (R-07)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	const { keeper } = keeperFor(lp)
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(lp.calls[0].options?.era, KEEPER_ERA_BLOCKS)
	assert.equal(lp.calls[0].options?.eraFrom, 1000)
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

test('a Stuck launch is never graduated and never unwound by the keeper; its ALERT repeats hourly (RCA-04, OD-4)', async () => {
	const stuck = { ...base, state: 'Stuck', step: 'AddLiquidity', failed_since: 1000, graduation_timeout_blocks: 100, fail_retryable: true }
	assert.equal(decide(stuck, 1099), 'none', 'RivrDEX has the timeout to give the wVARA back')
	// Was 'unwind' at the timeout: one balance read wrote the pool off for good (re-check RCA-04).
	assert.equal(decide(stuck, 1100), 'none')
	assert.equal(decide({ ...stuck, liquidity_added: true, pre_add_balances: ['1', '2'] }, 1_000_000), 'none')
	assert.equal(isTerminal(stuck), false)
	const lp = new MockLaunchpad()
	lp.add(1, { ...stuck, stuck_timeout_blocks: 201_600 })
	let now = 0
	const { keeper, alerts } = keeperFor(lp, { now: () => now })
	for (let head = 1050; head < 1053; head++) assert.deepEqual(await keeper.tick(head), [])
	assert.equal(alerts().length, 1)
	assert.match(alerts()[0], /is Stuck: the pair kept the pool's wVARA .*never unwinds a Stuck launch.*OPERATIONS\.md.*from block 202600/)
	for (let head = 1100; head < 30_000; head += 1000) {
		now += 600_000
		assert.deepEqual(await keeper.tick(head), [], `block ${head}: nothing sent`)
	}
	assert.equal(lp.calls.length, 0, 'neither Graduate (the contract refuses it) nor Unwind')
	assert.ok(alerts().length >= 4, 'the ALERT repeats hourly while it lasts')
})

test('states the keeper does not know get no message (contract change tolerance)', async () => {
	assert.equal(decide({ ...base, state: 'SomethingNew' }, 10_000), 'none')
	const lp = new MockLaunchpad()
	lp.add(2, { state: 'SomethingNew' })
	const { keeper, logs } = keeperFor(lp)
	for (let head = 1000; head < 1003; head++) assert.deepEqual(await keeper.tick(head), [])
	assert.equal(lp.calls.length, 0)
	assert.equal(logs.filter((l) => l.includes('"SomethingNew"')).length, 1, 'an unknown state is logged once')
})

test('the listing deadline (OD-3): before it the keeper graduates, after it it unwinds a launch whose pool is not deposited (S2 interface)', () => {
	// ready_at 100, listing deadline 2 000 blocks: from block 2 100 the pool may be unwound.
	const at = (over: Partial<typeof base>) => ({ ...base, listing_deadline_blocks: 2_000, ...over })
	for (const state of ['Ready', 'Graduating']) {
		assert.equal(decide(at({ state }), 2_099), 'graduate', `${state} before the deadline`)
		assert.equal(decide(at({ state }), 2_100), 'unwind', `${state} at the deadline`)
		// Deposited (or possibly deposited): no longer ours to pull back; the listing goes on.
		assert.equal(decide(at({ state, step: 'BurnLp', liquidity_added: true }), 9_999), 'graduate')
		assert.equal(decide(at({ state, step: 'AddLiquidity', pre_add_balances: [1, 2] }), 9_999), 'graduate')
	}
	// A retryable failure is unwound at the deadline even before its own timeout has run.
	const failed = at({ state: 'Failed', step: 'AddLiquidity', failed_since: 2_000, graduation_timeout_blocks: 28_800 })
	assert.equal(decide(failed, 2_099), 'graduate')
	assert.equal(decide(failed, 2_100), 'unwind')
	// An IDL without the field (an older launchpad): no deadline.
	assert.equal(decide({ ...base, state: 'Graduating' }, 1_000_000), 'graduate')
})

test('ListingDeadlinePassed is a re-read, not a failure: no backoff, no tip rise, no ALERT (S2 interface)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating', step: 'ApproveWvara' })
	// The keeper read the launch just before its deadline: seen at gas estimation (nothing is
	// sent), then as a panic of a sent message.
	lp.outcome = (_t, _fn, n) => (n <= 3 ? { estimatePanic: 'ListingDeadlinePassed' } : n === 4 ? { panic: 'ListingDeadlinePassed' } : { ok: 'AddLiquidity' })
	const { keeper, alerts, logs } = keeperFor(lp, { fastRetries: 0 })
	for (let head = 1000; head < 1005; head++) {
		assert.equal((await keeper.tick(head)).length, 1, `block ${head}: read and tried again`)
		await keeper.idle()
	}
	assert.equal(lp.calls.filter((c) => c.sent).length, 2, 'only the messages that got past the estimate were sent')
	assert.ok(lp.calls.every((c) => c.options?.tip === 10n), 'the tip never rose')
	assert.deepEqual(alerts(), [])
	assert.equal(logs.filter((l) => l.includes('the launch moved on')).length, 1, 'the re-read is logged once')
})

test('a lost lock is a race (no backoff, rising tip); "nothing landed" is simply run again, at the same tip (contract 2026-12, G3 N-1)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating', step: 'AddLiquidity' })
	const failure = (reason: string) => ({ err: { graduationFailed: { step: 'AddLiquidity', reason, retryable: true } } })
	lp.outcome = (_t, _fn, n) =>
		n <= 5 ? failure('the lock expired and another call took over') : n <= 10 ? failure('nothing landed; run the step again') : { ok: 'BurnLp' }
	const { keeper } = keeperFor(lp, { fastRetries: 0 })
	for (let head = 1000; head < 1011; head++) {
		assert.equal((await keeper.tick(head)).length, 1, `block ${head}: no backoff`)
		await keeper.idle()
	}
	const tips = lp.calls.map((c) => c.options?.tip)
	assert.deepEqual(tips.slice(0, 6), [10n, 20n, 40n, 80n, 160n, 320n], 'each lost race raises the tip')
	// At a pair step "nothing landed" means a third party held the pair (RCA-01). Was: bid up like
	// a race. The pair's veto does not depend on ordering, so the tip stays where it is (G3 N-1).
	assert.deepEqual(tips.slice(6, 11), [320n, 320n, 320n, 320n, 320n], '"nothing landed" at AddLiquidity does not raise it')
	const est = (lp.estimate * 3n) / 2n
	assert.ok(lp.calls.every((c) => c.gas === est), 'neither counts as our failure: gas is not raised')

	// At any other step it is simply run again: no tip rise.
	const lp2 = new MockLaunchpad()
	lp2.add(1, { state: 'Graduating', step: 'ApproveToken' })
	lp2.outcome = (_t, _fn, n) =>
		n <= 4 ? { err: { graduationFailed: { step: 'ApproveToken', reason: 'nothing landed; run the step again', retryable: true } } } : { ok: 'ApproveWvara' }
	const k2 = keeperFor(lp2, { fastRetries: 0 }).keeper
	for (let head = 1000; head < 1005; head++) {
		assert.equal((await k2.tick(head)).length, 1)
		await k2.idle()
	}
	assert.deepEqual(lp2.calls.map((c) => c.options?.tip), [10n, 10n, 10n, 10n, 10n])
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

test('only a pool refusal frees a nonce or a wallet: a closed connection is no refusal (R-07, R-10)', () => {
	for (const refused of [
		'1010: Invalid Transaction: Transaction is outdated',
		'1012: Transaction is temporarily banned',
		'1014: Priority is too low: (10 vs 10)',
		'1011: Unknown Transaction: Could not lookup information required to validate the transaction',
		'Invalid Transaction: Inability to pay some fees',
	])
		assert.equal(isPoolRefusal(refused), true, refused)
	for (const unknown of [
		'disconnected from wss://rpc.vara.network: 1012:: Service Restart',
		'disconnected from ws://127.0.0.1:9944: 1011:: Internal Error',
		'disconnected from ws://127.0.0.1:9944: 1006:: Abnormal Closure',
		'Graduate submit timed out after 60000 ms',
	])
		assert.equal(isPoolRefusal(unknown), false, unknown)
})
