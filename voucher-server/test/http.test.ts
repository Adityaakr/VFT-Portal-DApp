import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ALLOWED, serve, voucherRoute } from './helpers.ts'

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
