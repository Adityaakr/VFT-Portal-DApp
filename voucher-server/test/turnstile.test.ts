import { test } from 'node:test'
import assert from 'node:assert/strict'

import { loadConfig } from '../src/config.ts'
import { type FetchLike, TURNSTILE_VERIFY_URL, turnstileGate, verifyTurnstile } from '../src/turnstile.ts'
import { ALLOWED, CountingCap, post, serve, signedRequest, stubTurnstile, voucherRoute } from './helpers.ts'

const SECRET = 'cf-secret-0123456789'
const health = () => ({ status: 200, body: { ok: true } })

/** A fetch that answers `status` / `body` and records each request's form. */
function stubFetch(answer: { status?: number; body?: unknown } | (() => never)) {
	const calls: Array<{ url: string; method: string; form: URLSearchParams; signal: AbortSignal }> = []
	const fetchImpl: FetchLike = async (url, init) => {
		calls.push({ url, method: init.method, form: new URLSearchParams(init.body), signal: init.signal })
		if (typeof answer === 'function') answer()
		const a = answer as { status?: number; body?: unknown }
		return { status: a.status ?? 200, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) }
	}
	return { fetchImpl, calls }
}

test('siteverify gets secret, token and remoteip, and only success is ok (M-20)', async () => {
	const { fetchImpl, calls } = stubFetch({ body: { success: true } })
	assert.equal(await verifyTurnstile(SECRET, 'tok', '203.0.113.7', fetchImpl), 'ok')
	assert.equal(calls[0].url, TURNSTILE_VERIFY_URL)
	assert.equal(calls[0].method, 'POST')
	assert.deepEqual(Object.fromEntries(calls[0].form), { secret: SECRET, response: 'tok', remoteip: '203.0.113.7' })
	assert.ok(calls[0].signal instanceof AbortSignal, 'the request has a deadline')

	const refused = stubFetch({ body: { success: false, 'error-codes': ['invalid-input-response'] } })
	assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, refused.fetchImpl), 'invalid')
	assert.equal(refused.calls[0].form.has('remoteip'), false)
	const spent = stubFetch({ body: { success: false, 'error-codes': ['timeout-or-duplicate'] } })
	assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, spent.fetchImpl), 'invalid', 'a token is good once')
	assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, stubFetch({ body: { success: 'true' } }).fetchImpl), 'invalid')
})

test('Cloudflare down, slow, non-200 or refusing our secret fails closed, without leaking the secret (M-20)', async () => {
	const errors: string[] = []
	const onError = (m: string) => errors.push(m)
	const down = stubFetch(() => {
		throw new TypeError('fetch failed')
	})
	assert.equal(await verifyTurnstile(SECRET, 'tok', '203.0.113.7', down.fetchImpl, onError), 'unavailable')
	for (const status of [500, 502, 429, 403]) {
		assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, stubFetch({ status, body: { success: true } }).fetchImpl, onError), 'unavailable', `HTTP ${status}`)
	}
	assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, stubFetch({ body: '<html>' }).fetchImpl, onError), 'unavailable', 'not JSON')
	assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, stubFetch({ body: 'x'.repeat(70_000) }).fetchImpl, onError), 'unavailable')
	for (const code of ['invalid-input-secret', 'missing-input-secret', 'internal-error']) {
		const r = stubFetch({ body: { success: false, 'error-codes': [code] } })
		assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, r.fetchImpl, onError), 'unavailable', code)
	}
	// A Cloudflare that never answers is cut at the deadline.
	const hang: FetchLike = (_url, init) =>
		new Promise((_, reject) => {
			// Stands in for the open socket that keeps the process alive (AbortSignal.timeout does not).
			const socket = setTimeout(() => {}, 10_000)
			init.signal.addEventListener('abort', () => {
				clearTimeout(socket)
				reject(init.signal.reason)
			})
		})
	const started = Date.now()
	assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, hang, onError, 50), 'unavailable')
	assert.ok(Date.now() - started < 2000)
	assert.equal(errors.length, 11)
	for (const e of errors) assert.ok(!e.includes(SECRET), e)
})

test('a token solved on another site is refused; test secrets skip the hostname check (R-09)', async () => {
	const log = { info: () => {}, error: () => {} }
	const origins = ['https://tokenator.club', 'https://www.tokenator.club']
	const gate = (hostname: unknown, secret = SECRET) =>
		turnstileGate(
			{ turnstileSecret: secret, production: true, allowWithoutTurnstile: false, origins },
			log,
			stubFetch({ body: { success: true, hostname, action: 'voucher' } }).fetchImpl
		)
	const outcome = async (g: ReturnType<typeof turnstileGate>) => (g.mode === 'on' ? g.verify('tok', '198.51.100.1') : g.mode)
	assert.equal(await outcome(gate('tokenator.club')), 'ok')
	assert.equal(await outcome(gate('www.tokenator.club')), 'ok')
	assert.equal(await outcome(gate('evil.example')), 'invalid', 'solved on a page that copied the site key')
	assert.equal(await outcome(gate(undefined)), 'invalid', 'no hostname')
	// Cloudflare's always-pass test secret answers hostname example.com for every site; it checks
	// nothing, so production refuses it (issuing off) and only development uses it.
	assert.equal(await outcome(gate('example.com', '1x0000000000000000000000000000000AA')), 'missing')
	const dev = turnstileGate(
		{ turnstileSecret: '1x0000000000000000000000000000000AA', production: false, allowWithoutTurnstile: false, origins },
		log,
		stubFetch({ body: { success: true, hostname: 'example.com' } }).fetchImpl
	)
	assert.equal(await outcome(dev), 'ok')
	// Without origins (direct callers of verifyTurnstile) nothing changes.
	assert.equal(await verifyTurnstile(SECRET, 'tok', undefined, stubFetch({ body: { success: true, hostname: 'x' } }).fetchImpl), 'ok')
})

test('the gate: a secret turns it on; production without one turns issuing off unless overridden (M-20)', async () => {
	const lines: string[] = []
	const log = { info: (m: string) => lines.push(`info ${m}`), error: (m: string) => lines.push(`error ${m}`) }
	const { fetchImpl, calls } = stubFetch({ body: { success: true, action: 'voucher' } })

	const on = turnstileGate({ turnstileSecret: SECRET, production: true, allowWithoutTurnstile: false }, log, fetchImpl)
	assert.equal(on.mode, 'on')
	assert.equal(on.mode === 'on' && (await on.verify('tok', '198.51.100.1')), 'ok')
	assert.equal(calls[0].form.get('secret'), SECRET)
	assert.equal(calls[0].form.get('remoteip'), '198.51.100.1')
	// The override is for running without a secret; it never turns a configured check off.
	assert.equal(turnstileGate({ turnstileSecret: SECRET, production: true, allowWithoutTurnstile: true }, log).mode, 'on')

	lines.length = 0
	assert.equal(turnstileGate({ production: true, allowWithoutTurnstile: false }, log).mode, 'missing')
	assert.equal(lines.length, 1)
	assert.match(lines[0], /^error \[voucher\] ERROR TURNSTILE_SECRET is not set .* issuing is OFF/)
	assert.match(lines[0], /ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes/)

	lines.length = 0
	assert.equal(turnstileGate({ production: true, allowWithoutTurnstile: true }, log).mode, 'off')
	assert.match(lines[0], /^info \[voucher\] WARNING ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes/)
	lines.length = 0
	assert.equal(turnstileGate({ production: false, allowWithoutTurnstile: false }, log).mode, 'off', 'development')
	assert.match(lines[0], /not production/)
})

test('config: the API reads TURNSTILE_SECRET, the keeper does not; the override is yes or no (M-20)', () => {
	const lp = { LAUNCHPAD_ADDRESS: `0x${'ab'.repeat(32)}` }
	const issuer = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
	const keeper = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'
	const both = loadConfig({ ...lp, ISSUER_SEED: issuer, KEEPER_SEED: keeper, TURNSTILE_SECRET: ` ${SECRET} ` })
	assert.equal(both.turnstileSecret, SECRET)
	assert.equal(both.allowWithoutTurnstile, false)
	assert.equal(loadConfig({ ...lp, MODE: 'api', ISSUER_SEED: issuer, TURNSTILE_SECRET: SECRET }).turnstileSecret, SECRET)
	assert.equal(loadConfig({ ...lp, MODE: 'api', ISSUER_SEED: issuer, TURNSTILE_SECRET: '  ' }).turnstileSecret, undefined)
	assert.equal(loadConfig({ ...lp, MODE: 'keeper', KEEPER_SEED: keeper, TURNSTILE_SECRET: SECRET }).turnstileSecret, undefined)
	const prod = loadConfig({ ...lp, MODE: 'keeper', KEEPER_SEED: keeper, NODE_ENV: 'production' })
	assert.equal(prod.production, true, 'a production keeper without a Turnstile secret still loads')
	assert.equal(
		loadConfig({ ...lp, ISSUER_SEED: issuer, KEEPER_SEED: keeper, ALLOW_VOUCHERS_WITHOUT_TURNSTILE: 'yes' }).allowWithoutTurnstile,
		true
	)
	assert.throws(
		() => loadConfig({ ...lp, ISSUER_SEED: issuer, KEEPER_SEED: keeper, ALLOW_VOUCHERS_WITHOUT_TURNSTILE: 'true' }),
		/ALLOW_VOUCHERS_WITHOUT_TURNSTILE must be yes or no/
	)
})

test('with Turnstile on, a voucher needs a token Cloudflare accepts, checked for the client address (M-20, P4A-02)', async () => {
	const t = stubTurnstile('ok')
	const app = await serve({ origins: [ALLOWED], health, voucher: voucherRoute({ proxyHops: 1, turnstile: t.gate }) })
	try {
		const w = await signedRequest()
		const r = await post(app.url, { ...w.body, turnstileToken: 'good-token' }, '198.51.100.60')
		assert.equal(r.status, 200)
		assert.deepEqual(t.calls, [{ token: 'good-token', ip: '198.51.100.60' }])
	} finally {
		await app.close()
	}
})

test('a missing or malformed token is refused before the signature is checked or Cloudflare is asked (M-20)', async () => {
	const t = stubTurnstile('ok')
	const verifications = new CountingCap(1000, 1000)
	const app = await serve({ origins: [ALLOWED], health, voucher: voucherRoute({ proxyHops: 1, verifications, turnstile: t.gate }) })
	try {
		const w = await signedRequest()
		const missing = await post(app.url, w.body, '198.51.100.61')
		assert.equal(missing.status, 403)
		assert.equal(((await missing.json()) as { code: string }).code, 'TURNSTILE_REQUIRED')
		assert.equal((await post(app.url, { ...w.body, turnstileToken: '' }, '198.51.100.61')).status, 403)
		for (const bad of [42, ['tok'], 'x'.repeat(2049)]) {
			const r = await post(app.url, { ...w.body, turnstileToken: bad }, '198.51.100.61')
			assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 20))
			assert.equal(((await r.json()) as { code: string }).code, 'TURNSTILE_MALFORMED')
		}
		assert.equal(verifications.calls, 0, 'no signature was checked')
		assert.equal(t.calls.length, 0, 'Cloudflare was not asked')
		// The same signed request with a token goes through.
		assert.equal((await post(app.url, { ...w.body, turnstileToken: 'tok' }, '198.51.100.61')).status, 200)
	} finally {
		await app.close()
	}
})

test('Cloudflare is asked only for requests that passed the signature, replay and limit checks (M-20)', async () => {
	const t = stubTurnstile('ok')
	const app = await serve({ origins: [ALLOWED], health, voucher: voucherRoute({ proxyHops: 1, turnstile: t.gate }) })
	try {
		const w = await signedRequest()
		const forged = { address: w.address, timestamp: Date.now(), signature: `0x${'ab'.repeat(64)}`, turnstileToken: 'tok' }
		assert.equal((await post(app.url, forged, '198.51.100.62')).status, 401)
		const stale = await signedRequest(Date.now() - 10 * 60_000)
		assert.equal((await post(app.url, { ...stale.body, turnstileToken: 'tok' }, '198.51.100.62')).status, 400)
		assert.equal(t.calls.length, 0, 'no call for a forged or stale request')

		assert.equal((await post(app.url, { ...w.body, turnstileToken: 'tok' }, '198.51.100.63')).status, 200)
		assert.equal(t.calls.length, 1)
		assert.equal((await post(app.url, { ...w.body, turnstileToken: 'tok2' }, '198.51.100.64')).status, 409, 'replay')
		assert.equal((await post(app.url, { ...w.sign(Date.now() + 1), turnstileToken: 'tok3' }, '198.51.100.65')).status, 429, 'wallet limit')
		assert.equal(t.calls.length, 1, 'no call for a replay or a wallet over its limit')
	} finally {
		await app.close()
	}
})

test('a refused token is 403 and uses up nothing; the request may be retried with a new token (M-20)', async () => {
	let outcome: 'ok' | 'invalid' = 'invalid'
	const calls: string[] = []
	const gate = { mode: 'on' as const, verify: async (token: string) => (calls.push(token), outcome) }
	const route = voucherRoute({ proxyHops: 1, turnstile: gate })
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const w = await signedRequest()
		for (let i = 0; i < 3; i++) {
			const r = await post(app.url, { ...w.body, turnstileToken: `bad${i}` }, '198.51.100.66')
			assert.equal(r.status, 403)
			assert.equal(((await r.json()) as { code: string }).code, 'TURNSTILE_INVALID')
		}
		assert.equal(route.perIp.hasRoom('198.51.100.66'), true)
		assert.equal(route.replays.size, 0, 'the signature is not used up')
		outcome = 'ok'
		assert.equal((await post(app.url, { ...w.body, turnstileToken: 'good' }, '198.51.100.66')).status, 200)
		assert.deepEqual(calls, ['bad0', 'bad1', 'bad2', 'good'])
	} finally {
		await app.close()
	}
})

test('Cloudflare unreachable is 503 and issues nothing (fail closed, M-20)', async () => {
	let issued = 0
	const t = stubTurnstile('unavailable')
	const route = voucherRoute({ proxyHops: 1, turnstile: t.gate })
	const issue = route.issue
	route.issue = (s) => (issued++, issue(s))
	const app = await serve({ origins: [ALLOWED], health, voucher: route })
	try {
		const r = await post(app.url, { ...(await signedRequest()).body, turnstileToken: 'tok' }, '198.51.100.67')
		assert.equal(r.status, 503)
		assert.equal(((await r.json()) as { code: string }).code, 'TURNSTILE_UNAVAILABLE')
		assert.equal(issued, 0)
		assert.equal(route.replays.size, 0)
	} finally {
		await app.close()
	}
})

test('production without a Turnstile secret: every request is 503 at once; the override issues without a token (M-20)', async () => {
	const verifications = new CountingCap(1000, 1000)
	const off = await serve({
		origins: [ALLOWED],
		health,
		voucher: voucherRoute({ proxyHops: 1, verifications, turnstile: turnstileGate({ production: true, allowWithoutTurnstile: false }, { info() {}, error() {} }) }),
	})
	try {
		const r = await post(off.url, { ...(await signedRequest()).body, turnstileToken: 'tok' }, '198.51.100.68')
		assert.equal(r.status, 503)
		assert.deepEqual(await r.json(), { error: 'sponsorship is off: the captcha is not configured', code: 'TURNSTILE_NOT_CONFIGURED' })
		assert.equal(verifications.calls, 0)
		assert.equal((await fetch(`${off.url}/health`)).status, 200, '/health still answers')
	} finally {
		await off.close()
	}
	const overridden = await serve({
		origins: [ALLOWED],
		health,
		voucher: voucherRoute({ proxyHops: 1, turnstile: turnstileGate({ production: true, allowWithoutTurnstile: true }, { info() {}, error() {} }) }),
	})
	try {
		assert.equal((await post(overridden.url, (await signedRequest()).body, '198.51.100.69')).status, 200)
	} finally {
		await overridden.close()
	}
})
