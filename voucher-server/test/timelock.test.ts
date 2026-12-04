import { test } from 'node:test'
import assert from 'node:assert/strict'

import { TimelockWatch, describeChange } from '../src/timelock.ts'

const ADMIN = `0x${'11'.repeat(32)}`

// What sails-js gives for `QueuedChanges()`: variants lower-first, small numbers as numbers, large
// u128 as 0x-hex (checked against sails-js 0.5.1 and the launchpad IDL).
const fees = { id: 7, change: { fees: { fee_bps: 150, creator_fee_bps: 50, graduation_fee_vara: 500_000_000_000_000 } }, eta: 29_000, expires_at: 432_200 }
const handover = { id: 8, change: { admin: ADMIN }, eta: 29_100, expires_at: 432_300 }
const target = { id: 9, change: { raiseTarget: '0x000000000000000029a2241af62c0000' }, eta: 29_200, expires_at: 432_400 }

test('a queued change is decoded: variant as in the IDL, amounts as decimal planck, actor ids kept (H-03)', () => {
	assert.deepEqual(describeChange(fees.change), {
		kind: 'Fees',
		detail: { fee_bps: 150, creator_fee_bps: 50, graduation_fee_vara: 500_000_000_000_000 },
	})
	assert.deepEqual(describeChange(target.change), { kind: 'RaiseTarget', detail: '3000000000000000000' })
	assert.deepEqual(describeChange(handover.change), { kind: 'Admin', detail: ADMIN })
	assert.deepEqual(describeChange({ launchFee: 5_000_000_000_000 }), { kind: 'LaunchFee', detail: 5_000_000_000_000 })
})

test('each change not seen before is one ALERT with its content and eta; pending changes are in the status (H-03)', async () => {
	let queue: unknown[] = []
	let reads = 0
	const logs: string[] = []
	const w = new TimelockWatch(async () => (reads++, queue), (l) => logs.push(l), () => 5)
	const alerts = () => logs.filter((l) => l.includes('ALERT'))

	await w.check(200)
	assert.equal(alerts().length, 0)
	assert.deepEqual(w.status(), { readAt: 5, head: 200, count: 0, pending: [] })

	queue = [fees]
	await w.check(201)
	await w.check(202)
	assert.equal(alerts().length, 1, 'once, not every block')
	assert.match(
		alerts()[0],
		/ALERT admin timelock: change #7 queued: Fees \{"fee_bps":150,"creator_fee_bps":50,"graduation_fee_vara":500000000000000\}; it can be applied from block 29000 \(in ~24\.0 h, head 201\) and expires at block 432200\..*CancelChange.*\(H-03\)/
	)

	queue = [fees, handover, target]
	await w.check(300)
	assert.equal(alerts().length, 3)
	assert.match(alerts()[1], /change #8 queued: Admin "0x1{64}" \(an admin handover\)/)
	assert.match(alerts()[2], /change #9 queued: RaiseTarget "3000000000000000000"/)
	const s = w.status()
	assert.equal(s.count, 3)
	assert.deepEqual(s.pending[0], {
		id: '7',
		kind: 'Fees',
		detail: { fee_bps: 150, creator_fee_bps: 50, graduation_fee_vara: 500_000_000_000_000 },
		eta: 29_000,
		expiresAt: 432_200,
		seenAt: 5,
		applicable: false,
		expired: false,
		blocksToEta: 28_700,
	})

	// Applicable from eta, expired from expires_at (the contract refuses `now >= expires_at`).
	await w.check(29_000)
	assert.equal(w.status().pending[0].applicable, true)
	await w.check(432_200)
	assert.deepEqual([w.status().pending[0].applicable, w.status().pending[0].expired], [false, true])

	// A change that leaves the queue is logged (no ALERT); the others stay pending.
	queue = [handover, target]
	await w.check(432_201)
	assert.match(logs.at(-1)!, /change #7 \(Fees\) left the queue: applied, cancelled or expired/)
	assert.equal(alerts().length, 3)
	assert.deepEqual(
		w.status().pending.map((p) => p.id),
		['8', '9']
	)
	assert.equal(reads, 7)
})

test('a failed read is logged once and shown in the status; a hung read is not doubled; ids may be hex (H-03)', async () => {
	const logs: string[] = []
	let fail = true
	let release: (v: unknown[]) => void = () => {}
	let hang = false
	let reads = 0
	const w = new TimelockWatch(
		() => {
			reads++
			if (hang) return new Promise<unknown[]>((r) => (release = r))
			return fail ? Promise.reject(new Error('QueuedChanges timed out after 20000 ms')) : Promise.resolve([{ ...fees, id: '0x1000000000000000' }])
		},
		(l) => logs.push(l)
	)
	await w.check(10)
	await w.check(11)
	assert.equal(logs.length, 1)
	assert.match(logs[0], /WARNING admin timelock: cannot read QueuedChanges \(QueuedChanges timed out after 20000 ms\)/)
	assert.equal(w.status().error, 'QueuedChanges timed out after 20000 ms')
	assert.equal(w.status().readAt, null)

	fail = false
	await w.check(12)
	assert.match(logs[1], /can be read again/)
	assert.match(logs[2], /ALERT admin timelock: change #1152921504606846976 queued: Fees/)
	assert.equal(w.status().error, undefined)

	hang = true
	const first = w.check(13)
	await w.check(14)
	assert.equal(reads, 4, 'one read at a time')
	release([])
	await first
	assert.equal(w.status().count, 0)
	assert.equal(w.status().head, 14)
})

test('a malformed queue entry is an ALERT once and does not hide the others (H-03)', async () => {
	const logs: string[] = []
	const w = new TimelockWatch(async () => [{ id: 'x', change: {}, eta: 1 }, fees], (l) => logs.push(l))
	await w.check(1)
	await w.check(2)
	assert.equal(logs.filter((l) => l.includes('could not be read')).length, 1)
	assert.equal(w.status().count, 1)
})
