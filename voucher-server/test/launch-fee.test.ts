import { test } from 'node:test'
import assert from 'node:assert/strict'

import { LaunchFeeGate, formatVara, launchFeeFromConfig, planck } from '../src/launch-fee.ts'
import { ALLOWED, CountingCap, post, serve, signedRequest, stubTurnstile, voucherRoute } from './helpers.ts'

const VARA = 10n ** 12n
const ED = VARA
const health = () => ({ status: 200, body: { ok: true } })

test('the launch fee is read from Config in any encoding sails-js uses (M-05)', () => {
	assert.equal(launchFeeFromConfig({ launch_fee_vara: 5_000_000_000_000 }), 5n * VARA)
	assert.equal(launchFeeFromConfig({ launch_fee_vara: '0x000000000000000000038d7ea4c68000' }), 1000n * VARA)
	assert.equal(launchFeeFromConfig({ launch_fee_vara: '7' }), 7n)
	assert.equal(launchFeeFromConfig({ launch_fee_vara: 9n }), 9n)
	assert.equal(launchFeeFromConfig({ min_free_balance: 1 }), 0n, 'a Config without the field has no fee')
	assert.throws(() => planck('1e3'))
	assert.throws(() => planck(-1))
	assert.equal(formatVara(5n * VARA), '5')
	assert.equal(formatVara(1_500_000_000_000n), '1.5')
	assert.equal(formatVara(1n), '0.000000000001')
})

test('a wallet must hold the fee plus the existential deposit; the fee read is cached and shared (M-05)', async () => {
	let now = 0
	let fee = 5n * VARA
	let feeReads = 0
	const balances = new Map<string, bigint>([
		['0xrich', 6n * VARA],
		['0xedge', 6n * VARA - 1n],
	])
	const gate = new LaunchFeeGate({
		readFee: async () => (feeReads++, fee),
		balanceOf: async (a) => balances.get(a) ?? 0n,
		existentialDeposit: ED,
		ttlMs: 60_000,
		now: () => now,
	})
	assert.deepEqual(await gate.check('0xrich' as `0x${string}`), { ok: true, fee: 5n * VARA })
	assert.deepEqual(await gate.check('0xedge' as `0x${string}`), { ok: false, fee: 5n * VARA, required: 6n * VARA, balance: 6n * VARA - 1n })
	assert.equal((await gate.check('0xpoor' as `0x${string}`)).ok, false)
	assert.equal(feeReads, 1, 'one read within the TTL')
	await Promise.all([gate.fee(), gate.fee(), gate.fee()])
	assert.equal(feeReads, 1)

	fee = 0n
	now += 60_000
	assert.deepEqual(await gate.check('0xpoor' as `0x${string}`), { ok: true, fee: 0n }, 'no fee, no balance needed')
	assert.equal(feeReads, 2)

	// A failed read is not cached: the next call reads again.
	const flaky = new LaunchFeeGate({
		readFee: async () => {
			feeReads++
			if (feeReads === 3) throw new Error('Config timed out after 20000 ms')
			return VARA
		},
		balanceOf: async () => 0n,
		existentialDeposit: ED,
	})
	await assert.rejects(flaky.check('0xa' as `0x${string}`), /timed out/)
	assert.equal((await flaky.check('0xa' as `0x${string}`)).ok, false)
})

test('a wallet that cannot pay the launch fee gets 402 before Turnstile, using up nothing (M-05)', async () => {
	const t = stubTurnstile('ok')
	const checked: string[] = []
	let funded = false
	const route = voucherRoute({
		proxyHops: 1,
		turnstile: t.gate,
		launchFee: async (spender) => {
			checked.push(spender)
			return funded ? { ok: true, fee: 5n * VARA } : { ok: false, fee: 5n * VARA, required: 6n * VARA, balance: 2n * VARA }
		},
	})
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const w = await signedRequest()
		const r = await post(app.url, { ...w.body, turnstileToken: 'tok' }, '198.51.100.80')
		assert.equal(r.status, 402)
		const body = (await r.json()) as Record<string, string>
		assert.deepEqual(body, {
			error: 'this wallet needs 6 VARA to launch: free gas pays the gas, not the 5 VARA launch fee',
			code: 'LAUNCH_FEE_UNFUNDED',
			launchFee: (5n * VARA).toString(),
			required: (6n * VARA).toString(),
			balance: (2n * VARA).toString(),
		})
		assert.deepEqual(checked, [w.address])
		// The frontend shows at most 120 characters of `error` (sponsorship.ts voucherRefusal).
		const longest = `this wallet needs ${formatVara(10n ** 30n - 1n)} VARA to launch: free gas pays the gas, not the ${formatVara(10n ** 30n - 2n)} VARA launch fee`
		assert.ok(body.error.length <= 120 && longest.indexOf(' VARA to launch') < 120)
		assert.equal(t.calls.length, 0, 'Cloudflare was not asked')
		assert.equal(route.replays.size, 0, 'the signature is not used up')
		assert.equal(route.perIp.hasRoom('198.51.100.80'), true)
		assert.equal(route.limiter.retryAfterMs(w.address), 0, 'the wallet keeps its daily voucher')

		// Once funded, the same signed request goes through.
		funded = true
		assert.equal((await post(app.url, { ...w.body, turnstileToken: 'tok' }, '198.51.100.80')).status, 200)
		assert.equal(t.calls.length, 1)
	} finally {
		await app.close()
	}
})

test('the balance is read only for signed requests; a failed read is 503 and uses up nothing (M-05)', async () => {
	const checked: string[] = []
	const verifications = new CountingCap(1000, 1000)
	const route = voucherRoute({
		proxyHops: 1,
		verifications,
		launchFee: async (spender) => {
			checked.push(spender)
			throw new Error('wallet balance timed out after 20000 ms')
		},
	})
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const w = await signedRequest()
		const forged = { address: w.address, timestamp: Date.now(), signature: `0x${'ab'.repeat(64)}` }
		assert.equal((await post(app.url, forged, '198.51.100.81')).status, 401)
		assert.equal(checked.length, 0, 'no balance read for a forged request')
		const r = await post(app.url, w.body, '198.51.100.81')
		assert.equal(r.status, 503)
		assert.equal(((await r.json()) as { code: string }).code, 'LAUNCH_FEE_UNKNOWN')
		assert.equal(route.replays.size, 0)
	} finally {
		await app.close()
	}
})
