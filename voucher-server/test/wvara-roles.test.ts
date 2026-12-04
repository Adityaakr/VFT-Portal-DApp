import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compactAddLength, stringToU8a, u8aConcat, u8aToHex } from '@polkadot/util'
import { keccakAsHex } from '@polkadot/util-crypto'
import { Sails } from 'sails-js'
import { SailsIdlParser } from 'sails-js-parser'

import { loadConfig } from '../src/config.ts'
import {
	ACCESS_CONTROL_ROLE_IDS,
	MAX_MEMBERS_PER_ROLE,
	WVARA_IDL,
	WvaraMonitor,
	type WvaraRoleQueries,
	parseExpectedRoles,
} from '../src/wvara.ts'
import { MockLaunchpad, keeperFor } from './keeper-mock.ts'

const WVARA = `0x${'29'.repeat(32)}`
const a = (n: number) => `0x${n.toString(16).padStart(2, '0').repeat(32)}`
// Mainnet wVARA's holders as the audit read them (evidence/logs/p3-mainnet-wvara-roles.log).
const BRIDGE_ADMIN = '0x6d6f646c70792f6765746862306272696467655f61646d696e00000000000000'
const BRIDGE_PAUSER = '0x6d6f646c70792f6765746862346272696467655f706175736572000000000000'
const TOKEN_MANAGER = '0x440e8faddaef7e9cc7230564fd062cd807d4a957d2dfe61da8638ee633d72f7f'

/** Mainnet's layout: one holder per role behind VftAdmin.Admin / Minter / Burner / Pauser. */
function singleHolderWvara() {
	const holders: Record<string, string> = { Admin: BRIDGE_ADMIN, Minter: TOKEN_MANAGER, Burner: TOKEN_MANAGER, Pauser: BRIDGE_PAUSER }
	let reads = 0
	const queries: WvaraRoleQueries = {
		single: async (q) => (reads++, holders[q]),
		members: async () => {
			throw new Error('not used')
		},
		memberCount: async () => {
			throw new Error('not used')
		},
	}
	return { holders, queries, reads: () => reads }
}

test('a change of any wVARA role holder is an ALERT and shows in /health until it is undone (H-04, L1-04)', async () => {
	let now = 1_000
	const logs: string[] = []
	const w = singleHolderWvara()
	const m = new WvaraMonitor(WVARA, async () => false, (l) => logs.push(l), () => now, { queries: w.queries })
	await m.check()
	assert.equal(logs.length, 0, 'the first read is the baseline')
	const first = m.status().roles
	assert.deepEqual(first.current, { admin: [BRIDGE_ADMIN], minter: [TOKEN_MANAGER], burner: [TOKEN_MANAGER], pauser: [BRIDGE_PAUSER] })
	assert.deepEqual(first.baseline, first.current)
	assert.deepEqual(first.unexpected, [])
	assert.equal(first.monitored, true)
	assert.equal(w.reads(), 4, 'four queries per check, whatever happens')

	now += 60_000
	w.holders.Minter = a(0x66)
	await m.check()
	assert.equal(logs.length, 1)
	assert.match(logs[0], new RegExp(`^\\[keeper\\] ALERT wVARA ${WVARA} minter role changed: ${TOKEN_MANAGER} -> ${a(0x66)}`))
	let s = m.status()
	assert.deepEqual(s.roles.unexpected, ['minter'])
	assert.deepEqual(s.changes, [{ at: 61_000, kind: 'role', role: 'minter', from: [TOKEN_MANAGER], to: [a(0x66)] }])

	now += 60_000
	await m.check()
	assert.equal(logs.length, 1, 'not every minute')
	now += 3_600_000
	await m.check()
	assert.equal(logs.length, 2, 'but again every hour while it differs from the baseline')
	assert.match(logs[1], /ALERT .* minter role is still/)

	// A role set to the zero address has no holder.
	w.holders.Minter = TOKEN_MANAGER
	w.holders.Pauser = `0x${'00'.repeat(32)}`
	now += 60_000
	await m.check()
	assert.equal(logs.length, 4)
	assert.match(logs[2], /minter role changed: 0x6666.* -> 0x440e/)
	assert.match(logs[3], /pauser role changed: 0x6d6f.* -> nobody/)
	s = m.status()
	assert.deepEqual(s.roles.unexpected, ['pauser'])
	assert.deepEqual(s.roles.current?.pauser, [])
	assert.equal(s.changes.length, 3)
})

test('WVARA_EXPECTED_ROLES is checked from the first read; roles it omits use the first read (H-04)', async () => {
	const logs: string[] = []
	const w = singleHolderWvara()
	const expected = parseExpectedRoles(`admin=${BRIDGE_ADMIN}, pauser=${a(0x77)}`)
	const m = new WvaraMonitor(WVARA, async () => false, (l) => logs.push(l), () => 5, { queries: w.queries, expected })
	await m.check()
	assert.equal(logs.length, 1)
	assert.match(logs[0], new RegExp(`ALERT wVARA .* pauser role is held by ${BRIDGE_PAUSER}, WVARA_EXPECTED_ROLES says ${a(0x77)}`))
	const s = m.status()
	assert.equal(s.roles.expectedFromEnv, true)
	assert.deepEqual(s.roles.unexpected, ['pauser'])
	assert.deepEqual(s.roles.baseline, { admin: [BRIDGE_ADMIN], pauser: [a(0x77)], minter: [TOKEN_MANAGER], burner: [TOKEN_MANAGER] })
	assert.deepEqual(s.changes, [{ at: 5, kind: 'role', role: 'pauser', from: [a(0x77)], to: [BRIDGE_PAUSER] }])
})

test('WVARA_EXPECTED_ROLES is parsed strictly, read by the keeper only (H-04)', () => {
	assert.equal(parseExpectedRoles(undefined), undefined)
	assert.equal(parseExpectedRoles('  '), undefined)
	assert.deepEqual(parseExpectedRoles(`minter=${a(0x0b)},minter=${a(0x0a).toUpperCase().replace('0X', '0x')},burner=${a(0x0b)}`), {
		minter: [a(0x0a), a(0x0b)],
		burner: [a(0x0b)],
	})
	for (const bad of ['minter', `owner=${a(1)}`, 'admin=0x1234', `admin:${a(1)}`]) {
		assert.throws(() => parseExpectedRoles(bad), /WVARA_EXPECTED_ROLES/, bad)
	}
	const lp = { LAUNCHPAD_ADDRESS: `0x${'ab'.repeat(32)}` }
	const keeper = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'
	const issuer = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
	assert.deepEqual(loadConfig({ ...lp, MODE: 'keeper', KEEPER_SEED: keeper, WVARA_EXPECTED_ROLES: `admin=${BRIDGE_ADMIN}` }).wvaraExpectedRoles, {
		admin: [BRIDGE_ADMIN],
	})
	assert.throws(() => loadConfig({ ...lp, MODE: 'keeper', KEEPER_SEED: keeper, WVARA_EXPECTED_ROLES: 'admin=x' }), /WVARA_EXPECTED_ROLES/)
	assert.equal(loadConfig({ ...lp, MODE: 'api', ISSUER_SEED: issuer, WVARA_EXPECTED_ROLES: 'admin=x' }).wvaraExpectedRoles, undefined)
})

test('a wVARA with AccessControl (dev chains) is read by role id, a bounded number of members per role (H-04)', async () => {
	assert.equal(ACCESS_CONTROL_ROLE_IDS.admin, `0x${'00'.repeat(32)}`, 'DEFAULT_ADMIN_ROLE')
	assert.equal(ACCESS_CONTROL_ROLE_IDS.minter, keccakAsHex('MINTER_ROLE', 256))
	const members: Record<string, string[]> = {
		[ACCESS_CONTROL_ROLE_IDS.admin]: [a(1)],
		[ACCESS_CONTROL_ROLE_IDS.minter]: [a(2), a(3)],
		[ACCESS_CONTROL_ROLE_IDS.burner]: Array.from({ length: 40 }, (_, i) => a(0x10 + i)),
		[ACCESS_CONTROL_ROLE_IDS.pauser]: [a(1)],
	}
	const asked: Array<[string, number]> = []
	const queries: WvaraRoleQueries = {
		single: async () => {
			throw new Error("panicked with 'Unknown request: VftAdmin'")
		},
		members: async (id, limit) => (asked.push([id, limit]), members[id].slice(0, limit)),
		memberCount: async (id) => members[id].length,
	}
	const logs: string[] = []
	const m = new WvaraMonitor(WVARA, async () => false, (l) => logs.push(l), () => 0, { queries })
	await m.check()
	const s = m.status().roles
	assert.equal(s.monitored, true)
	assert.deepEqual(s.current?.minter, [a(2), a(3)])
	assert.equal(s.current?.burner.length, MAX_MEMBERS_PER_ROLE + 1)
	assert.equal(s.current?.burner.at(-1), `+${40 - MAX_MEMBERS_PER_ROLE} more`)
	assert.ok(asked.every(([, limit]) => limit === MAX_MEMBERS_PER_ROLE))
	assert.equal(logs.length, 0)

	// A 41st burner beyond the members read is still a change.
	members[ACCESS_CONTROL_ROLE_IDS.burner].push(a(0xee))
	await m.check()
	assert.equal(logs.length, 1)
	assert.match(logs[0], /ALERT .* burner role changed: .*\+24 more -> .*\+25 more/)
})

test('a wVARA without role queries is tolerated; failed reads are reported once and never throw (H-04)', async () => {
	const logs: string[] = []
	const unknown = async () => {
		throw new Error("panicked with 'Unknown request: AccessControl'")
	}
	const none = new WvaraMonitor(WVARA, async () => true, (l) => logs.push(l), () => 0, {
		queries: { single: unknown, members: unknown, memberCount: unknown },
	})
	await none.check()
	await none.check()
	assert.equal(none.status().roles.monitored, false)
	assert.equal(none.isKnownPaused(), true, 'the pause check still runs')
	assert.equal(logs.filter((l) => /roles are not monitored/.test(l)).length, 1, 'said once')

	logs.length = 0
	const w = singleHolderWvara()
	let fail = false
	const flaky: WvaraRoleQueries = {
		...w.queries,
		single: async (q) => {
			if (fail) throw new Error(`wVARA ${q} timed out after 20000 ms`)
			return w.queries.single(q)
		},
	}
	const m = new WvaraMonitor(WVARA, async () => false, (l) => logs.push(l), () => 0, { queries: flaky })
	await m.check()
	fail = true
	await m.check()
	await m.check()
	const s = m.status().roles
	assert.match(s.error ?? '', /timed out/)
	assert.deepEqual(s.current?.admin, [BRIDGE_ADMIN], 'the last read is kept')
	assert.equal(logs.length, 1, 'reported once')
	assert.match(logs[0], /cannot read the roles of wVARA/)
	fail = false
	await m.check()
	assert.equal(m.status().roles.error, undefined)

	// A holder that is not an actor id is a failed read, not a crash.
	const junk = new WvaraMonitor(WVARA, null, () => {}, () => 0, { queries: { ...w.queries, single: async () => 'junk' } })
	await junk.check()
	assert.match(junk.status().roles.error ?? '', /not an actor id/)
})

test('checks do not pile up when the node is slow (H-04)', async () => {
	let release!: () => void
	let reads = 0
	const slow = new Promise<void>((r) => (release = r))
	const w = singleHolderWvara()
	const m = new WvaraMonitor(WVARA, async () => (reads++, await slow, false), () => {}, () => 0, { queries: w.queries })
	const first = m.check()
	await m.check()
	await m.check()
	release()
	await first
	assert.equal(reads, 1)
	assert.equal(w.reads(), 4)
})

test('a role change alerts but does not hold the keeper; a pause does (H-04)', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	const w = singleHolderWvara()
	let paused = false
	const m = new WvaraMonitor(WVARA, async () => paused, () => {}, () => 0, { queries: w.queries })
	const { keeper } = keeperFor(lp, { wvaraPaused: () => m.isKnownPaused() })
	await m.check()
	w.holders.Admin = a(0x99)
	await m.check()
	assert.deepEqual(m.status().roles.unexpected, ['admin'])
	assert.deepEqual((await keeper.tick(1000)).map((s) => s.action), ['graduate'])
	await keeper.idle()
	lp.add(2, { state: 'Ready' })
	paused = true
	await m.check()
	assert.deepEqual((await keeper.tick(1001)).map((s) => s.action), [])
})

test('the inline IDL encodes the role queries the way mainnet and awesome-sails expect (H-04)', async () => {
	const sails = new Sails(await SailsIdlParser.new())
	sails.parseIdl(WVARA_IDL)
	const prefix = (service: string, fn: string) => u8aConcat(compactAddLength(stringToU8a(service)), compactAddLength(stringToU8a(fn)))
	const asked: string[] = []
	let answer: Uint8Array = new Uint8Array()
	sails.setApi({
		specVersion: 20101,
		blockGasLimit: { toBigInt: () => 1n },
		message: {
			calculateReply: async (q: { payload: Uint8Array; destination: string }) => {
				asked.push(u8aToHex(q.payload))
				const payload = Object.assign(u8aConcat(q.payload.slice(0, prefixLength(q.payload)), answer), { toU8a: () => new Uint8Array() })
				return { code: { isSuccess: true }, payload }
			},
		},
	} as never)
	sails.setProgramId(WVARA as `0x${string}`)

	answer = new Uint8Array(32).fill(0x6d)
	assert.equal(await sails.services.VftAdmin.queries.Pauser().call(), `0x${'6d'.repeat(32)}`)
	assert.equal(asked[0], u8aToHex(prefix('VftAdmin', 'Pauser')))

	const role = ACCESS_CONTROL_ROLE_IDS.pauser
	answer = u8aConcat(new Uint8Array([4]), new Uint8Array(32).fill(0x01)) // vec of one actor id
	assert.deepEqual(await sails.services.AccessControl.queries.GetRoleMembers(role, { offset: 0, limit: 16 }).call(), [`0x${'01'.repeat(32)}`])
	// role id, Some, offset 0 (u32 LE), limit 16 (u32 LE)
	assert.equal(asked[1], u8aToHex(u8aConcat(prefix('AccessControl', 'GetRoleMembers'), role, '0x01', '0x00000000', '0x10000000')))
})

/** Length of the two SCALE strings (service, method) at the start of a Sails payload. */
function prefixLength(payload: Uint8Array): number {
	let at = 0
	for (let i = 0; i < 2; i++) {
		const len = payload[at] >> 2 // single-byte compact: names here are under 64 bytes
		at += 1 + len
	}
	return at
}
