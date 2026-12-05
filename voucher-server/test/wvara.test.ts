import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compactAddLength, stringToU8a, u8aConcat, u8aToHex } from '@polkadot/util'
import { Sails } from 'sails-js'
import { SailsIdlParser } from 'sails-js-parser'

import { WVARA_IDL, WvaraMonitor, wvaraFromConfig } from '../src/wvara.ts'
import { MockLaunchpad, keeperFor } from './keeper-mock.ts'

const WVARA = `0x${'29'.repeat(32)}`

test('a paused wVARA is an ALERT, repeated while it lasts, and shows in the status (H-04)', async () => {
	let now = 0
	let paused = false
	const logs: string[] = []
	const m = new WvaraMonitor(WVARA, async () => paused, (l) => logs.push(l), () => now)
	await m.check()
	const { roles, changes, ...pause } = m.status()
	assert.deepEqual(pause, { address: WVARA, paused: false, checkedAt: 0, monitored: true })
	assert.equal(roles.monitored, false, 'no role queries given')
	assert.deepEqual(changes, [])
	assert.equal(logs.length, 0)
	paused = true
	await m.check()
	assert.equal(m.isKnownPaused(), true)
	assert.match(logs[0], /ALERT wVARA .* is PAUSED/)
	now += 60_000
	await m.check()
	assert.equal(logs.length, 1, 'not every minute')
	now += 300_000
	await m.check()
	assert.equal(logs.length, 2, 'but again every five minutes')
	paused = false
	await m.check()
	assert.match(logs[2], /ALERT wVARA .* no longer paused/, 'the resume is an ALERT too (H-04)')
	assert.equal(m.isKnownPaused(), false)
	// /health lists each transition once, not the reminders.
	assert.deepEqual(m.status().changes, [
		{ at: 0, kind: 'paused' },
		{ at: 360_000, kind: 'resumed' },
	])
})

test('a wVARA without the query is tolerated and a failed read keeps the last value (H-04)', async () => {
	const logs: string[] = []
	const unsupported = new WvaraMonitor(
		WVARA,
		async () => {
			throw new Error("panicked with 'Unknown request: VftAdmin'")
		},
		(l) => logs.push(l)
	)
	await unsupported.check()
	const { roles: _r, changes: _c, ...pause } = unsupported.status()
	assert.deepEqual(pause, { address: WVARA, paused: null, checkedAt: null, monitored: false })
	await unsupported.check()
	assert.equal(logs.length, 1, 'said once')

	let fail = false
	const flaky = new WvaraMonitor(WVARA, async () => {
		if (fail) throw new Error('wVARA IsPaused timed out after 20000 ms')
		return true
	}, () => {})
	await flaky.check()
	fail = true
	await flaky.check()
	assert.equal(flaky.isKnownPaused(), true, 'still paused as far as we know')
	assert.match(flaky.status().error ?? '', /timed out/)

	assert.equal(new WvaraMonitor(null, null).status().monitored, false)
	assert.equal(wvaraFromConfig({ addrs: { wvara: WVARA.toUpperCase().replace('0X', '0x') } }), WVARA)
	assert.equal(wvaraFromConfig({ vft_code_id: '0x' }), null, 'a Config without addrs (contract changes) is tolerated')
	assert.equal(wvaraFromConfig(null), null)
})

test('the inline IDL asks wVARA VftAdmin.IsPaused and decodes its answer (H-04)', async () => {
	const sails = new Sails(await SailsIdlParser.new())
	sails.parseIdl(WVARA_IDL)
	const prefix = u8aConcat(compactAddLength(stringToU8a('VftAdmin')), compactAddLength(stringToU8a('IsPaused')))
	let asked: string | undefined
	sails.setApi({
		specVersion: 20101,
		blockGasLimit: { toBigInt: () => 1n },
		message: {
			calculateReply: async (q: { payload: Uint8Array; destination: string }) => {
				asked = `${q.destination} ${u8aToHex(q.payload)}`
				const payload = Object.assign(u8aConcat(prefix, new Uint8Array([1])), { toU8a: () => new Uint8Array() })
				return { code: { isSuccess: true }, payload }
			},
		},
	} as never)
	sails.setProgramId(WVARA as `0x${string}`)
	assert.equal(await sails.services.VftAdmin.queries.IsPaused().call(), true)
	assert.equal(asked, `${WVARA} ${u8aToHex(prefix)}`)
})

test('the keeper holds graduations and unwinds that move wVARA while it is paused, not reconciles (H-04, RCD-06)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	// Failed long before the pause, past its timeout, its pool already wrapped: the unwind burns wVARA.
	lp.add(2, { state: 'Failed', failed_since: 0, graduation_timeout_blocks: 10, wrapped: true })
	lp.add(3, { state: 'Trading' })
	// The same but never wrapped: its unwind needs no wVARA, so the pause does not hold it (RCD-06).
	lp.add(4, { state: 'Failed', failed_since: 0, graduation_timeout_blocks: 10, wrapped: false })
	let paused = false
	const { keeper } = keeperFor(lp, { wvaraPaused: () => paused })
	lp.launches.get(lp.order[0])!.state = 'Trading'
	lp.launches.get(lp.order[1])!.state = 'Trading'
	lp.launches.get(lp.order[3])!.state = 'Trading'
	await keeper.tick(900) // wVARA seen unpaused: the pause that follows has a known start
	await keeper.idle()
	lp.launches.get(lp.order[0])!.state = 'Ready'
	lp.launches.get(lp.order[1])!.state = 'Failed'
	lp.launches.get(lp.order[3])!.state = 'Failed'
	lp.launches.get(lp.order[2])!.busy = { stuck: true, expires_at: 0 }
	for (const t of lp.order) keeper.wake(t)
	paused = true
	const held = await keeper.tick(1000)
	assert.deepEqual(held.map((s) => s.action).sort(), ['reconcile', 'unwind'])
	assert.equal(held.find((s) => s.action === 'unwind')!.token, lp.order[3])
	await keeper.idle()
	lp.launches.get(lp.order[3])!.state = 'Aborted' // what its unwind did
	paused = false
	const resumed = await keeper.tick(1001)
	assert.deepEqual(resumed.map((s) => s.action).sort(), ['graduate', 'unwind'])
})
