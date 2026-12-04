import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BURN_LP_RETRY_MS, decide, isTerminal } from '../src/keeper.ts'
import { MockLaunchpad, base, keeperFor, tok } from './keeper-mock.ts'

const PAIR = `0x${'9a'.repeat(32)}`

test('a graduated launch whose LP burn was deferred is not finished: the keeper sends BurnDeferredLp (P3-04)', () => {
	const deferred = { ...base, state: 'Graduated', lp_burn_deferred: true, pair: PAIR }
	assert.equal(decide(deferred, 1000), 'burnlp')
	assert.equal(isTerminal(deferred), false)
	assert.equal(decide({ ...deferred, lp_burn_deferred: false }, 1000), 'none')
	assert.equal(isTerminal({ ...deferred, lp_burn_deferred: false }), true)
	assert.equal(decide({ ...deferred, lock: true, lock_expires_at: 2000 }, 1000), 'none', 'a held lock still waits')
})

test('a deferred LP burn is an ALERT once, retried hourly while it fails, and listed in /health (P3-04)', async () => {
	let now = 0
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Graduated', lp_burn_deferred: true, pair: PAIR })
	let paused = true
	lp.outcome = (_t, fn) => (fn === 'BurnDeferredLp' ? (paused ? { err: 'TransferFailed' } : { ok: 1000 }) : { ok: 'WrapVara' })
	const { keeper, logs, alerts } = keeperFor(lp, { now: () => now, wvaraPaused: () => true })

	// wVARA being paused does not hold it: the burn does not touch wVARA.
	assert.deepEqual((await keeper.tick(1000)).map((s) => s.action), ['burnlp'])
	await keeper.idle()
	assert.equal(alerts().length, 1)
	assert.match(alerts()[0], new RegExp(`ALERT LP burn of ${t} is deferred: .*pair ${PAIR}`))
	assert.match(logs.at(-1)!, /BurnDeferredLp .* failed \(is the LP token still paused\?\).*next try in 60 minutes/)
	let s = keeper.status().lpBurnDeferred
	assert.equal(s.count, 1)
	assert.deepEqual(s.launches[0], { token: t, pair: PAIR, since: 0, attempts: 1, nextAttemptAt: BURN_LP_RETRY_MS, lastError: '"TransferFailed"' })

	// Not every block, and never a "needs an operator" flood.
	for (let i = 1; i <= 20; i++) {
		now += 60_000
		assert.deepEqual(await keeper.tick(1000 + i), [], `minute ${i}`)
	}
	now = BURN_LP_RETRY_MS
	assert.deepEqual((await keeper.tick(1100)).map((s) => s.action), ['burnlp'])
	await keeper.idle()
	assert.equal(keeper.status().lpBurnDeferred.launches[0].attempts, 2)
	assert.equal(alerts().length, 1, 'the deferral was alerted once')
	assert.equal(lp.calls.filter((c) => c.fn === 'BurnDeferredLp').length, 2)

	// RivrDEX resumes the LP token: the burn goes through and the launch is finished.
	paused = false
	now += BURN_LP_RETRY_MS
	await keeper.tick(1200)
	await keeper.idle()
	lp.launches.set(t, { ...lp.launches.get(t)!, lp_burn_deferred: false })
	await keeper.tick(1201)
	assert.match(logs.join('\n'), /the deferred LP burn of .* is done/)
	s = keeper.status().lpBurnDeferred
	assert.equal(s.count, 0)
	assert.equal(keeper.status().launches.finished, 1)
	const reads = lp.readsOf(t)
	await keeper.tick(1202)
	assert.equal(lp.readsOf(t), reads, 'a finished launch is not read again')
})

test('the LpBurnDeferred event alerts at once with the pair, and the read that follows does not repeat it (P3-04)', async () => {
	const lp = new MockLaunchpad()
	const t = lp.add(1, { state: 'Graduated', lp_burn_deferred: true })
	lp.outcome = () => ({ err: 'TransferFailed' })
	const { keeper, alerts } = keeperFor(lp)
	await keeper.tick(1000)
	await keeper.idle()
	keeper.onLpBurnDeferred(tok(2), PAIR)
	keeper.onLpBurnDeferred(tok(2), PAIR)
	assert.equal(alerts().length, 2, 'one per launch')
	assert.match(alerts()[1], new RegExp(`${tok(2)} is deferred: .*pair ${PAIR}`))
	assert.equal(keeper.status().lpBurnDeferred.count, 2)
	assert.ok(keeper.status().lpBurnDeferred.launches.some((l) => l.token === t && l.pair === null))
})
