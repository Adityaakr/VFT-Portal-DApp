import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { NextRequest } from 'next/server'

import { buildCsp, makeNonce, reportingEndpoints } from '@/lib/csp'
import { proxy } from '@/proxy'

const directive = (csp: string, name: string) =>
	csp
		.split(';')
		.map((d) => d.trim())
		.find((d) => d.startsWith(`${name} `))

describe('M-17 / P4C-02: enforced, nonce-based Content-Security-Policy', () => {
	const nonce = makeNonce()
	const csp = buildCsp({ nonce, isDev: false, vars: {} })

	it('allows scripts only by nonce, never inline', () => {
		const scripts = directive(csp, 'script-src')!
		expect(scripts).toContain(`'nonce-${nonce}'`)
		expect(scripts).toContain("'strict-dynamic'")
		expect(scripts).not.toContain("'unsafe-inline'")
		expect(scripts).not.toContain("'unsafe-eval'")
	})

	it('keeps the anti-framing and base/object/form restrictions', () => {
		expect(csp).toContain("frame-ancestors 'none'")
		expect(csp).toContain("base-uri 'self'")
		expect(csp).toContain("object-src 'none'")
		expect(csp).toContain("form-action 'self'")
	})

	it('limits connect-src to the configured services', () => {
		const vars = {
			NEXT_PUBLIC_NODE_ADDRESS: 'wss://node.example',
			NEXT_PUBLIC_EXPLORER: 'https://idx.example/graphql',
			NEXT_PUBLIC_VOUCHER_API: 'https://voucher.example/',
		}
		const connect = directive(buildCsp({ nonce, isDev: false, vars }), 'connect-src')!
		expect(connect).toContain('wss://node.example')
		expect(connect).toContain('https://idx.example')
		expect(connect).toContain('https://voucher.example')
		expect(connect).not.toMatch(/(^|\s)(\*|https:|wss:)(\s|$)/)
	})

	it('allows no tag-manager or analytics origin, and frames only Turnstile when it is configured (P4C-16)', () => {
		const withTurnstile = buildCsp({ nonce, isDev: false, vars: { NEXT_PUBLIC_TURNSTILE_SITE_KEY: '0x4AAAAAAAtest' } })
		for (const policy of [csp, withTurnstile]) expect(policy).not.toMatch(/google|analytics/i)
		expect(directive(csp, 'frame-src')).toBe("frame-src 'none'")
		expect(directive(withTurnstile, 'frame-src')).toBe('frame-src https://challenges.cloudflare.com')
		expect(directive(withTurnstile, 'script-src')).toContain('https://challenges.cloudflare.com')
	})

	it('reports only when an endpoint is configured', () => {
		expect(csp).not.toContain('report-uri')
		expect(reportingEndpoints({})).toBe('')
		const vars = { CSP_REPORT_URI: 'https://reports.example/csp' }
		expect(buildCsp({ nonce, isDev: false, vars })).toContain('report-uri https://reports.example/csp; report-to csp')
		expect(reportingEndpoints(vars)).toBe('csp="https://reports.example/csp"')
		// A value that is not a URL is ignored rather than injected into the header.
		expect(buildCsp({ nonce, isDev: false, vars: { CSP_REPORT_URI: "x; script-src *" } })).not.toContain('report-uri')
	})

	it('rejects a weak or malformed nonce', () => {
		expect(() => buildCsp({ nonce: "abc'; script-src *", isDev: false, vars: {} })).toThrow()
	})

	it('makes a fresh 128-bit nonce each time', () => {
		const a = makeNonce()
		expect(a).not.toBe(makeNonce())
		expect(atob(a)).toHaveLength(16)
	})

	it('the proxy enforces the policy on the response and hands the nonce to the renderer', () => {
		const res = proxy(new NextRequest('https://tokenator.example/tokens'))
		const enforced = res.headers.get('content-security-policy')!
		expect(enforced).toMatch(/script-src [^;]*'nonce-[A-Za-z0-9+/=]+'/)
		expect(res.headers.get('content-security-policy-report-only')).toBeNull()
		// NextResponse.next({ request }) forwards overridden request headers to the page renderer.
		const forwardedNonce = res.headers.get('x-middleware-request-x-nonce')
		expect(forwardedNonce).toBeTruthy()
		expect(enforced).toContain(`'nonce-${forwardedNonce}'`)
		expect(res.headers.get('x-middleware-request-content-security-policy')).toBe(enforced)
	})
})

describe('M-17: static security headers', () => {
	it('drops the dead report-only header and keeps the framing and sniffing protections', async () => {
		const mod = (await import('../next.config.mjs')) as {
			default: { headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]> }
		}
		const all = (await mod.default.headers()).flatMap((h) => h.headers)
		const keys = all.map((h) => h.key.toLowerCase())
		expect(keys).not.toContain('content-security-policy-report-only')
		expect(keys).toContain('x-frame-options')
		expect(keys).toContain('x-content-type-options')
		expect(all.find((h) => h.key === 'Content-Security-Policy')!.value).toContain("frame-ancestors 'none'")
	})
})

describe('the proxy builds the CSP from the build-time public env (the browser bundle’s values)', () => {
	it('reads every NEXT_PUBLIC_* origin csp.ts uses as a literal process.env access, never process.env as a whole', () => {
		const proxySrc = readFileSync(`${__dirname}/../src/proxy.ts`, 'utf8')
		const cspSrc = readFileSync(`${__dirname}/../src/lib/csp.ts`, 'utf8')
		const used = [...new Set([...cspSrc.matchAll(/'(NEXT_PUBLIC_[A-Z_]+)'/g)].map((m) => m[1]))]
		expect(used.length).toBeGreaterThan(3)
		for (const name of used) expect(proxySrc, name).toContain(`process.env.${name}`)
		expect(proxySrc).not.toMatch(/vars: process\.env\b|reportingEndpoints\(process\.env\)/)
	})
})

