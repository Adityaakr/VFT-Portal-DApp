import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ReplayGuard } from '../src/auth.ts'
import { SlidingCap } from '../src/rate-limit.ts'
import { ALLOWED, CountingCap, GENESIS, LAUNCHPAD, post, serve, signedRequest, voucherRoute } from './helpers.ts'

const health = () => ({ status: 200, body: { ok: true, issuer: `0x${'22'.repeat(32)}` } })

test('GET /health is readable cross-origin from an allowed origin (M-18, P4A-13)', async () => {
	const app = await serve({ origins: [ALLOWED], health, voucher: voucherRoute() })
	try {
		const ok = await fetch(`${app.url}/health`, { headers: { Origin: ALLOWED } })
		assert.equal(ok.status, 200)
		assert.equal(ok.headers.get('access-control-allow-origin'), ALLOWED)
		assert.match(ok.headers.get('vary') ?? '', /Origin/)
		assert.equal(((await ok.json()) as { issuer: string }).issuer, `0x${'22'.repeat(32)}`)

		// A 503 (keeper not ready yet) must be readable too, so the page can say why.
		const down = await serve({ origins: [ALLOWED], health: () => ({ status: 503, body: { ok: false } }) })
		try {
			const r = await fetch(`${down.url}/health`, { headers: { Origin: ALLOWED } })
			assert.equal(r.status, 503)
			assert.equal(r.headers.get('access-control-allow-origin'), ALLOWED)
		} finally {
			await down.close()
		}

		const other = await fetch(`${app.url}/health`, { headers: { Origin: 'https://evil.example' } })
		assert.equal(other.headers.get('access-control-allow-origin'), null, 'origins not on the list get no CORS grant')

		const pre = await fetch(`${app.url}/health`, {
			method: 'OPTIONS',
			headers: { Origin: ALLOWED, 'Access-Control-Request-Method': 'GET' },
		})
		assert.equal(pre.status, 204)
		assert.equal(pre.headers.get('access-control-allow-origin'), ALLOWED)
		assert.match(pre.headers.get('access-control-allow-methods') ?? '', /GET/)
	} finally {
		await app.close()
	}
})

test('without the voucher route only /health is served', async () => {
	const app = await serve({ origins: [ALLOWED], health })
	try {
		assert.equal((await fetch(`${app.url}/health`)).status, 200)
		const r = await fetch(`${app.url}/voucher`, { method: 'POST', body: '{}', headers: { Origin: ALLOWED } })
		assert.equal(r.status, 404)
	} finally {
		await app.close()
	}
})

test('a network over its voucher cap is refused before any signature check or replay record (M-19, P4A-01)', async () => {
	const verifications = new CountingCap(1000, 1000)
	const replays = new ReplayGuard(300_000, Date.now, 5)
	const route = voucherRoute({ proxyHops: 1, verifications, replays })
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		// The attacker's network takes its 3 vouchers, then floods with fresh signed requests.
		for (let i = 0; i < 3; i++) assert.equal((await post(app.url, (await signedRequest()).body, '203.0.113.9')).status, 200)
		const checksBefore = verifications.calls
		const statuses = new Set<number>()
		for (let i = 0; i < 40; i++) statuses.add((await post(app.url, (await signedRequest()).body, '203.0.113.9')).status)
		assert.deepEqual([...statuses], [429], 'refused by the per-network cap')
		assert.equal(verifications.calls, checksBefore, 'no signature was checked for them')
		assert.equal(replays.size, 3, 'nothing was stored for them')

		// Honest wallets from other networks are served, even with the guard at its size limit.
		for (let i = 0; i < 4; i++) {
			const r = await post(app.url, (await signedRequest()).body, `198.51.100.${10 + i}`)
			assert.equal(r.status, 200, `honest wallet ${i}`)
		}
		assert.equal(replays.size, 5, 'the guard stays bounded')
	} finally {
		await app.close()
	}
})

test('forged requests are throttled per network before their signatures are checked (M-19, P4A-07)', async () => {
	const verifications = new CountingCap(1000, 1000)
	const route = voucherRoute({ proxyHops: 1, verifications, attempts: new SlidingCap(60_000, 5) })
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const { address } = await signedRequest()
		const forged = { address, timestamp: Date.now(), signature: `0x${'ab'.repeat(64)}` }
		const statuses: number[] = []
		for (let i = 0; i < 30; i++) statuses.push((await post(app.url, forged, '203.0.113.7')).status)
		assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401])
		assert.ok(statuses.slice(5).every((s) => s === 429), 'then refused without any work')
		assert.equal(verifications.calls, 5, 'only the first five were verified')
		// Junk that is not even JSON costs a slot too, and nothing more.
		const junk = await fetch(`${app.url}/voucher`, { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.7' }, body: 'x' })
		assert.equal(junk.status, 429)
		// Another network is unaffected.
		assert.equal((await post(app.url, (await signedRequest()).body, '198.51.100.20')).status, 200)
	} finally {
		await app.close()
	}
})

test('a global signature-check budget bounds the CPU a distributed flood can take (M-19, P4A-07)', async () => {
	const route = voucherRoute({ proxyHops: 1, verifications: new CountingCap(1000, 3) })
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const { address } = await signedRequest()
		const forged = (i: number) => ({ address, timestamp: Date.now() + i, signature: `0x${'cd'.repeat(64)}` })
		const statuses: number[] = []
		for (let i = 0; i < 6; i++) statuses.push((await post(app.url, forged(i), `203.0.113.${i + 1}`)).status)
		assert.deepEqual(statuses, [401, 401, 401, 503, 503, 503])
	} finally {
		await app.close()
	}
})

test('a replayed request is 409 and a second request from the same wallet is 429 (P4A-15)', async () => {
	const app = await serve({ origins: [ALLOWED], health, voucher: voucherRoute({ proxyHops: 1 }) })
	try {
		const w = await signedRequest()
		assert.equal((await post(app.url, w.body, '198.51.100.30')).status, 200)
		const replay = await post(app.url, w.body, '198.51.100.31')
		assert.equal(replay.status, 409)
		assert.match(((await replay.json()) as { error: string }).error, /already used/)
		const again = await post(app.url, w.sign(Date.now() + 1), '198.51.100.32')
		assert.equal(again.status, 429)
		assert.match(((await again.json()) as { error: string }).error, /per wallet/)
	} finally {
		await app.close()
	}
})

test('requests signed for another deployment are refused (P4A-03)', async () => {
	const app = await serve({ origins: [ALLOWED], health, voucher: voucherRoute({ proxyHops: 1 }) })
	try {
		const staging = await signedRequest(Date.now(), GENESIS, `0x${'2b'.repeat(32)}`)
		assert.equal((await post(app.url, staging.body, '198.51.100.40')).status, 401, 'signed for another launchpad')
		const named = await post(app.url, { ...staging.body, launchpad: `0x${'2b'.repeat(32)}` }, '198.51.100.40')
		assert.equal(named.status, 400, 'a client that names the wrong launchpad is told which one is served')
		assert.equal(((await named.json()) as { launchpad: string }).launchpad, LAUNCHPAD)
		const otherChain = await signedRequest(Date.now(), `0x${'52'.repeat(32)}`)
		assert.equal((await post(app.url, otherChain.body, '198.51.100.41')).status, 401, 'signed for another chain')
		const good = await signedRequest()
		assert.equal((await post(app.url, { ...good.body, chain: GENESIS, launchpad: LAUNCHPAD }, '198.51.100.42')).status, 200)
	} finally {
		await app.close()
	}
})

test('the service warns once when requests arrive through an undeclared proxy (P4A-04)', async () => {
	const logs: string[] = []
	const app = await serve({ origins: [ALLOWED], health, voucher: voucherRoute({ proxyHops: 0, log: (m) => logs.push(m) }) })
	try {
		for (let i = 0; i < 3; i++) await post(app.url, (await signedRequest()).body, `198.51.100.${50 + i}`)
		const warnings = logs.filter((l) => l.includes('WARNING'))
		assert.equal(warnings.length, 1, 'once, not per request')
		assert.match(warnings[0], /TRUST_PROXY_HOPS=0/)
	} finally {
		await app.close()
	}
})

test('a failed issue that sent nothing gives back the network and hourly slots; a timed-out one keeps them (R-10)', async () => {
	const global = new SlidingCap(3600_000, 30)
	let failure: 'before-send' | 'unknown' = 'before-send'
	const route = voucherRoute({
		proxyHops: 1,
		global,
		issue: async (spender) => {
			// Like the issuer: a failure before sending leaves the wallet free; after a timeout
			// the voucher may exist and the wallet stays held.
			if (failure === 'unknown') route.limiter.record(spender, 'pending')
			throw new Error(failure === 'before-send' ? 'issuer balance below its floor' : 'voucher issue timed out')
		},
	})
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		// An outage: far more failed attempts than the network's 3 vouchers an hour.
		for (let i = 0; i < 6; i++) assert.equal((await post(app.url, (await signedRequest()).body, '203.0.113.9')).status, 500)
		assert.ok(route.perIp.hasRoom('203.0.113.9'), 'the network can still get a voucher once the issuer is back')
		assert.ok(global.hasRoom('all'))
		failure = 'unknown'
		for (let i = 0; i < 3; i++) assert.equal((await post(app.url, (await signedRequest()).body, '203.0.113.9')).status, 500)
		assert.equal(route.perIp.hasRoom('203.0.113.9'), false, 'vouchers that may exist still count')
	} finally {
		await app.close()
	}
})
