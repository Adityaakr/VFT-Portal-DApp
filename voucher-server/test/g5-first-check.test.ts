/**
 * G5 (2026-12-08), sub-reviewer: attacks on the G3-D-06 fix (app.ts `forged` record: a network
 * keeps its place on `firstVerifications` until it sends a signature that does not verify),
 * through the real handler with the limiters built as main.ts builds them from the default
 * config, on a frozen clock. Ported in G6 with G5-D-02 inverted: a second launch-fee refusal
 * (402) in the minute now spends the network's first-check place (`unfunded` record).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { ReplayGuard } from '../src/auth.ts'
import { loadConfig } from '../src/config.ts'
import { IssueLimiter, SlidingCap, ipNetworks } from '../src/rate-limit.ts'
import { ALLOWED, post, serve, signedRequest, voucherRoute } from './helpers.ts'

const say = (s: string) => console.log(`G5 ${s}`)
const cfg = loadConfig({ LAUNCHPAD_ADDRESS: `0x${'1a'.repeat(32)}`, ISSUER_SEED: '//I', KEEPER_SEED: '//K' })
const health = () => ({ status: 200, body: {} })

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

async function tally(url: string, reqs: Array<{ body: unknown; ip: string }>, batch = 50) {
	const out: Record<string, number> = {}
	for (let i = 0; i < reqs.length; i += batch) {
		const res = await Promise.all(
			reqs.slice(i, i + batch).map(async (r) => {
				const x = await post(url, r.body, r.ip)
				const j = (await x.json()) as { error?: string; code?: string }
				return `${x.status} ${j.code ?? j.error ?? 'ok'}`
			})
		)
		for (const k of res) out[k] = (out[k] ?? 0) + 1
	}
	return out
}

/** IPv4 address `i` with its own /16 block (so the per-block cap never binds). */
const scattered = (i: number) => `${11 + Math.floor(i / 250)}.${i % 250}.7.1`

/**
 * One signed body of one unfunded attacker wallet, replayed (`replays` only remembers requests
 * that passed everything) `perNetwork` times from each of `networks` scattered IPv4 networks in
 * one frozen second; then an honest creator's first request.
 */
/** `g6`: main.ts wiring now; `g4`: the forged record only (G3-D-06); `before`: neither. */
async function validSignatureFlood(wiring: 'g6' | 'g4' | 'before', networks: number, perNetwork: number) {
	const frozen = Date.now()
	const now = () => frozen
	const attacker = await signedRequest()
	const reads = { n: 0 }
	const { forged, unfunded, ...rest } = mainDefaults(now)
	const route = voucherRoute({
		...rest,
		...(wiring !== 'before' ? { forged } : {}),
		...(wiring === 'g6' ? { unfunded } : {}),
		launchFee: async (spender) => {
			reads.n++
			return spender === attacker.address ? { ok: false, fee: 1n, required: 2n, balance: 0n } : { ok: true, fee: 1n }
		},
	})
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const reqs: Array<{ body: unknown; ip: string }> = []
		for (let i = 0; i < networks; i++) for (let k = 0; k < perNetwork; k++) reqs.push({ body: attacker.body, ip: scattered(i) })
		const attack = await tally(app.url, reqs)
		const honest = await signedRequest()
		const r = await post(app.url, honest.body, '203.0.113.7')
		return { attack, honest: r.status, balanceReads: reads.n, firstUsed: rest.firstVerifications.count('all'), sharedUsed: rest.verifications.count('all') }
	} finally {
		await app.close()
	}
}

test('G5-D-02 (inverted): a second 402 in the minute spends the network\'s first-check place: 200 scattered networks no longer switch an honest first request off', async () => {
	const g6 = await validSignatureFlood('g6', 200, 5)
	const g4 = await validSignatureFlood('g4', 200, 5)
	const before = await validSignatureFlood('before', 200, 5)
	say(`200 networks x 5 replays of ONE signed unfunded body, G6 wiring: ${JSON.stringify(g6)}`)
	say(`same flood, G4 wiring (forged record only): ${JSON.stringify(g4)}`)
	say(`same flood, wiring before G3-D-06: ${JSON.stringify(before)}`)
	assert.equal(g6.honest, 200)
	assert.equal(g6.firstUsed, 401) // two first checks per attacker network + the honest request
	assert.equal(g4.honest, 503)
	assert.equal(g4.firstUsed, 1000)
	assert.equal(before.honest, 200)
	assert.equal(before.firstUsed, 201)
	// Two first checks per network: to spend the first-check budget in one second now takes 500
	// scattered networks (1 000 before G3-D-06, 200 with G4's wiring).
	const g6at500 = await validSignatureFlood('g6', 500, 5)
	say(`G6 wiring, 500 networks x 5: honest ${g6at500.honest}, first budget used ${g6at500.firstUsed}`)
	assert.equal(g6at500.honest, 503)
})

test('G5-D-02 / G3-D-06 together: one unfunded refusal still leaves the funded retry on the first-check budget', async () => {
	const frozen = Date.now()
	const now = () => frozen
	const funded = new Set<string>()
	// A shared budget of 1, already spent by someone else, so a network off the first budget gets 503.
	const route = voucherRoute({
		...mainDefaults(now),
		verifications: new SlidingCap(1000, 1, now),
		launchFee: async (spender) => (funded.has(spender) ? { ok: true, fee: 1n } : { ok: false, fee: 1n, required: 2n, balance: 0n }),
	})
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		await post(app.url, forgedBody(), '192.0.2.1')
		await post(app.url, forgedBody(), '192.0.2.1')
		const h = await signedRequest()
		assert.equal((await post(app.url, h.body, '198.51.100.7')).status, 402)
		funded.add(h.address)
		assert.equal((await post(app.url, h.sign(Date.now() + 1), '198.51.100.7')).status, 200)
		// Another wallet refused twice from one network: the third try meets the spent shared budget.
		const u = await signedRequest()
		assert.equal((await post(app.url, u.body, '203.0.113.70')).status, 402)
		assert.equal((await post(app.url, u.sign(Date.now() + 2), '203.0.113.70')).status, 402)
		funded.add(u.address)
		assert.equal((await post(app.url, u.sign(Date.now() + 3), '203.0.113.70')).status, 503)
	} finally {
		await app.close()
	}
})

test('G5 (held): the forged record cannot be escaped by writing the address differently (IPv4-mapped, case, zero padding, another host of the /56)', async () => {
	const frozen = Date.now()
	const now = () => frozen
	const pairs: Array<[string, string]> = [
		['::FFFF:198.51.100.1', '198.51.100.200'],
		['2001:DB8:0:1FF::9', '2001:0db8:0000:0100::1'],
		['[2001:db8:0:1aa::5]:443', '2001:db8:0:100:ffff::'],
	]
	const out: string[] = []
	for (const [forgedFrom, retryFrom] of pairs) {
		// A shared budget of 1, already spent by someone else, so a network off the first budget gets 503.
		const route = voucherRoute({ ...mainDefaults(now), verifications: new SlidingCap(1000, 1, now) })
		const app = await serve({ origins: [ALLOWED], health, voucher: route })
		try {
			await post(app.url, forgedBody(), '192.0.2.1')
			await post(app.url, forgedBody(), '192.0.2.1')
			const f = await post(app.url, forgedBody(), forgedFrom)
			const s = await signedRequest()
			const r = await post(app.url, s.body, retryFrom)
			out.push(`${forgedFrom} (${ipNetworks(forgedFrom.replace(/^\[|\]:\d+$/g, '')).network}) forged ${f.status} -> ${retryFrom} (${ipNetworks(retryFrom).network}) signed ${r.status}`)
			assert.equal(r.status, 503)
		} finally {
			await app.close()
		}
	}
	say(`normalisation: ${out.join(' | ')}`)
})

test('G5 (info): the forged record keeps 10 000 networks; past that the oldest forger is forgotten and is a "first" network again', () => {
	const frozen = Date.now()
	const forged = new SlidingCap(60_000, 1, () => frozen)
	const net = (i: number) => ipNetworks(`2001:db8:${(i >> 8).toString(16)}:${((i & 0xff) << 8).toString(16)}::1`).network
	for (let i = 0; i <= 10_000; i++) forged.allow(net(i))
	say(`forged record after 10 001 forging /56 networks in one minute: size ${forged.size}; network 0 still flagged: ${forged.count(net(0)) > 0}; network 10000 flagged: ${forged.count(net(10_000)) > 0}`)
	assert.equal(forged.count(net(0)), 0)
	// Through the handler, 10 001 forging networks in a minute at 60 checks per /48 a minute
	// (blockChecks) need at least ceil(10 001 / 60) = 167 /48s or IPv4 /16s.
	say(`reaching it through the handler needs >= ${Math.ceil(10_001 / cfg.signatureChecksPerBlockPerMinute)} /48s or /16s in one minute (blockChecks ${cfg.signatureChecksPerBlockPerMinute}/min)`)
})

test('G5 (held, residual): a forger on the honest creator\'s own /24 (CGNAT) takes the funded retry off the first budget, before and after the fix alike', async () => {
	const out: Record<string, number> = {}
	for (const withFix of [true, false]) {
		const frozen = Date.now()
		const now = () => frozen
		const funded = new Set<string>()
		const { forged, unfunded, ...rest } = mainDefaults(now)
		const route = voucherRoute({
			...rest,
			...(withFix ? { forged, unfunded } : {}),
			verifications: new SlidingCap(1000, 1, now),
			launchFee: async (spender) => (funded.has(spender) ? { ok: true, fee: 1n } : { ok: false, fee: 1n, required: 2n, balance: 0n }),
		})
		const app = await serve({ origins: [ALLOWED], health, voucher: route })
		try {
			await post(app.url, forgedBody(), '192.0.2.1')
			await post(app.url, forgedBody(), '192.0.2.1') // the shared budget (1) is spent
			const h = await signedRequest()
			const unfunded = await post(app.url, h.body, '100.64.7.10')
			await post(app.url, forgedBody(), '100.64.7.99') // a forger behind the same CGNAT /24
			funded.add(h.address)
			const retry = await post(app.url, h.sign(Date.now() + 1), '100.64.7.10')
			out[withFix ? 'with fix' : 'before fix'] = retry.status
			assert.equal(unfunded.status, 402)
		} finally {
			await app.close()
		}
	}
	say(`honest funded retry after a forger on its /24: ${JSON.stringify(out)}`)
	assert.deepEqual(out, { 'with fix': 503, 'before fix': 503 })
})
