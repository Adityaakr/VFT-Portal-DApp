/**
 * The G3 review of 2026-12-04 (slice d: `g3-http.test.ts`, `g3-config.test.ts`), ported: the voucher
 * API attacked in-process through the real handler, with the limiters built exactly as main.ts
 * builds them from the config defaults. The limiters' clock is frozen, so "one second" is exact.
 *
 * - RCD-01 / G3-D-06: a creator's funded retry in the same minute as a flood is no longer refused
 *   (inverted); a flood of 1 000 fresh networks in one second still is (accepted residual).
 * - RCD-08 / M-20: one float collects one voucher per network (accepted residual, sponsorship off
 *   by default in production).
 * - RCD-09, RCD-11: still closed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { ReplayGuard } from '../src/auth.ts'
import { isProduction, loadConfig } from '../src/config.ts'
import { IssueLimiter, SlidingCap } from '../src/rate-limit.ts'
import { VOUCHER_ACTION, turnstileGate, verifyTurnstile } from '../src/turnstile.ts'
import { ALLOWED, post, serve, signedRequest, voucherRoute } from './helpers.ts'

const cfg = loadConfig({ LAUNCHPAD_ADDRESS: `0x${'1a'.repeat(32)}`, ISSUER_SEED: '//I', KEEPER_SEED: '//K' })
const health = () => ({ status: 200, body: {} })

/** The limiters as main.ts builds them from the default config, on clock `now`. */
function mainDefaults(now: () => number) {
	return {
		proxyHops: 1,
		limiter: new IssueLimiter(cfg.windowMs),
		replays: new ReplayGuard(),
		perIp: new SlidingCap(3600_000, cfg.perIpPerHour, now),
		global: new SlidingCap(3600_000, cfg.globalPerHour, now),
		attempts: new SlidingCap(60_000, cfg.requestsPerIpPerMinute, now),
		networkChecks: new SlidingCap(60_000, cfg.signatureChecksPerNetworkPerMinute, now),
		blockChecks: new SlidingCap(60_000, cfg.signatureChecksPerBlockPerMinute, now),
		verifications: new SlidingCap(1000, cfg.signatureChecksPerSecond, now),
		firstVerifications: new SlidingCap(1000, cfg.signatureChecksPerSecond * 5, now),
		forged: new SlidingCap(60_000, 1, now),
		unfunded: new SlidingCap(60_000, 1, now),
	}
}

const forgedBody = () => ({ address: `0x${randomBytes(32).toString('hex')}`, timestamp: Date.now(), signature: `0x${'00'.repeat(64)}` })
/** IPv6 address in /48 block `b` (0..), /56 network `n` (0..255) of it. */
const v6 = (b: number, n: number, host = 1) => `2001:db8:${b.toString(16)}:${(n << 8).toString(16)}::${host}`

async function tally(url: string, reqs: Array<{ body: unknown; ip: string }>, batch = 50) {
	const out: Record<string, number> = {}
	for (let i = 0; i < reqs.length; i += batch) {
		const res = await Promise.all(
			reqs.slice(i, i + batch).map(async (r) => {
				const x = await post(url, r.body, r.ip)
				const j = (await x.json()) as { error?: string }
				return `${x.status} ${j.error ?? 'ok'}`
			})
		)
		for (const k of res) out[k] = (out[k] ?? 0) + 1
	}
	return out
}

/**
 * The G3 scenario (a): 15 IPv6 /48s flood (every /56 to its network limit) in one frozen second,
 * then an honest first request, then a creator whose first try is refused 402 (wallet not yet
 * funded) and who retries, funded, in the same minute. Returns the three statuses.
 */
async function floodThenRetry(withForgedTracking: boolean) {
	const frozen = Date.now()
	const now = () => frozen
	const funded = new Set<string>()
	const { forged, ...rest } = mainDefaults(now)
	const route = voucherRoute({
		...rest,
		...(withForgedTracking ? { forged } : {}),
		launchFee: async (spender) => (funded.has(spender) ? { ok: true, fee: 1n } : { ok: false, fee: 1n, required: 2n, balance: 0n }),
	})
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const reqs: Array<{ body: unknown; ip: string }> = []
		for (let b = 0; b < 15; b++) for (let n = 0; n < 12; n++) for (let k = 0; k < 5; k++) reqs.push({ body: forgedBody(), ip: v6(b, n, k + 1) })
		const attack = await tally(app.url, reqs)
		assert.ok((attack['503 sponsorship is busy, try again later'] ?? 0) > 0, `the flood must exhaust the shared budget: ${JSON.stringify(attack)}`)
		const honest = await signedRequest()
		funded.add(honest.address)
		const first = await post(app.url, honest.body, '203.0.113.7')
		const h2 = await signedRequest()
		const unfunded = await post(app.url, h2.body, '203.0.114.7')
		funded.add(h2.address)
		const retry = await post(app.url, h2.sign(Date.now() + 1), '203.0.114.7')
		return { first: first.status, unfunded: unfunded.status, retry: retry.status }
	} finally {
		await app.close()
	}
}

test('G3-D-06 (RCD-01): a funded retry in the same minute as a flood is served, not 503', async () => {
	assert.deepEqual(await floodThenRetry(true), { first: 200, unfunded: 402, retry: 200 })
	// The same scenario without the forged-network record (the code before the fix): 503.
	assert.deepEqual(await floodThenRetry(false), { first: 200, unfunded: 402, retry: 503 })
})

test('G3-D-06: a network that sent a forged signature loses its place on the first-check budget for the minute', async () => {
	const frozen = Date.now()
	const now = () => frozen
	// A shared budget of 1 so it is used up by one check; the first-check budget is the default.
	const route = voucherRoute({ ...mainDefaults(now), verifications: new SlidingCap(1000, 1, now) })
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		// Someone else's network spends the shared budget (its second check).
		assert.equal((await post(app.url, forgedBody(), '192.0.2.1')).status, 401)
		assert.equal((await post(app.url, forgedBody(), '192.0.2.1')).status, 401)
		// A network whose first check is forged: 401, then its signed request meets the shared one.
		assert.equal((await post(app.url, forgedBody(), '198.51.100.1')).status, 401)
		const s = await signedRequest()
		assert.equal((await post(app.url, s.body, '198.51.100.1')).status, 503)
		// A network that only ever sent valid signatures keeps it.
		const t = await signedRequest()
		assert.equal((await post(app.url, t.body, '203.0.113.50')).status, 200)
	} finally {
		await app.close()
	}
})

test('RCD-01 residual (accepted): 1 000 fresh networks in one second still turn an honest first request away', async () => {
	const frozen = Date.now()
	const route = voucherRoute({ ...mainDefaults(() => frozen) })
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		// 1 000 fresh /56 networks, 60 per /48 (17 /48s), one forged request each, in one second.
		const reqs: Array<{ body: unknown; ip: string }> = []
		for (let i = 0; i < 1000; i++) reqs.push({ body: forgedBody(), ip: v6(100 + Math.floor(i / 60), i % 60) })
		await tally(app.url, reqs)
		const honest = await signedRequest()
		const r = await post(app.url, honest.body, '203.0.113.9')
		// Sustained, this needs 1 000 first checks a second; at 60 checks a minute per /48 (or IPv4
		// /16) that is at least 1 000 /48s or IPv4 /16 blocks flooding without pause.
		assert.equal(r.status, 503)
	} finally {
		await app.close()
	}
})

test('RCD-08 residual (accepted): one float walks through fresh wallets and collects one voucher per network', async () => {
	const required = 101n * 10n ** 12n
	const balances = new Map<string, bigint>()
	const route = voucherRoute({
		...mainDefaults(Date.now),
		launchFee: async (spender) => {
			const balance = balances.get(spender) ?? 0n
			return balance >= required ? { ok: true, fee: 100n * 10n ** 12n } : { ok: false, fee: 100n * 10n ** 12n, required, balance }
		},
	})
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const out: number[] = []
		let holder: string | undefined
		for (let i = 0; i < 6; i++) {
			const w = await signedRequest()
			// The float moves on to the next wallet before its request.
			if (holder) balances.delete(holder)
			balances.set(w.address, required)
			holder = w.address
			out.push((await post(app.url, w.body, `198.51.${100 + i}.10`)).status)
		}
		assert.deepEqual(out, [200, 200, 200, 200, 200, 200])
		// One voucher per network per hour still binds: a seventh wallet from a used network is 429.
		const w = await signedRequest()
		balances.set(w.address, required)
		assert.equal((await post(app.url, w.body, '198.51.100.10')).status, 429)
	} finally {
		await app.close()
	}
})

test('RCD-09: the Turnstile token is bound to the voucher action and the wallet; the hourly caps survive a restart; a hung siteverify ends', async () => {
	const answers: Array<Record<string, unknown>> = []
	const fetchStub = async () => ({ status: 200, text: async () => JSON.stringify(answers.shift()) })
	const gate = turnstileGate(
		{ turnstileSecret: '0xsecret-not-a-test-one', production: true, allowWithoutTurnstile: false, origins: ['https://tokenator.example'] },
		{ info: () => {}, error: () => {} },
		fetchStub
	)
	assert.equal(gate.mode, 'on')
	if (gate.mode !== 'on') return
	const wallet = `0x${'ab'.repeat(32)}`
	const base = { success: true, hostname: 'tokenator.example' }
	answers.push(
		{ ...base, action: 'upload', cdata: wallet },
		{ ...base, action: VOUCHER_ACTION, cdata: `0x${'cd'.repeat(32)}` },
		{ ...base, action: VOUCHER_ACTION },
		{ ...base, action: VOUCHER_ACTION, cdata: wallet }
	)
	const r = [await gate.verify('t', '1.2.3.4', wallet), await gate.verify('t', '1.2.3.4', wallet), await gate.verify('t', '1.2.3.4', wallet), await gate.verify('t', '1.2.3.4', wallet)]
	assert.deepEqual(r, ['invalid', 'invalid', 'invalid', 'ok'])
	const testSecret = turnstileGate({ turnstileSecret: '1x0000000000000000000000000000000AA', production: true, allowWithoutTurnstile: false }, { info: () => {}, error: () => {} })
	assert.equal(testSecret.mode, 'missing')
	const slot: Record<string, number[]> = {}
	new SlidingCap(3600_000, 1, Date.now, 10_000, { slot, save: () => {} }).allow('198.51.100.0')
	const after = new SlidingCap(3600_000, 1, Date.now, 10_000, { slot: JSON.parse(JSON.stringify(slot)), save: () => {} })
	assert.equal(after.hasRoom('198.51.100.0'), false)
	// A ref'd timer keeps the event loop alive while the abort timer (unref'd) runs.
	const keep = setTimeout(() => {}, 10_000)
	const hung = await verifyTurnstile('s', 't', undefined, (_u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason))), () => {}, 200)
	clearTimeout(keep)
	assert.equal(hung, 'unavailable')
})

test('RCD-11 / OD-11: production needs MODE; sponsorship is off in production unless turned on', () => {
	const env = { NODE_ADDRESS: 'ws://127.0.0.1:4999', LAUNCHPAD_ADDRESS: `0x${'1a'.repeat(32)}`, ISSUER_SEED: `0x${'5'.repeat(64)}`, KEEPER_SEED: `0x${'6'.repeat(64)}` }
	assert.throws(() => loadConfig({ ...env, NODE_ENV: 'production' }), /MODE is required/)
	const c = loadConfig({ ...env, NODE_ENV: 'production', MODE: 'api' })
	assert.equal(c.sponsorship ?? (c.production ? 'off' : 'on'), 'off')
	assert.equal(isProduction(false, 'Live', `0x${'ab'.repeat(32)}`), true)
})
