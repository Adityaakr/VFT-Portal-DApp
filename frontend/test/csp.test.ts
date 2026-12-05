import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { NextRequest } from 'next/server'

import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { buildCsp, makeNonce, reportingEndpoints } from '@/lib/csp'
import { staticCsp } from '@/lib/csp-sources.mjs'
import { config as proxyConfig, proxy } from '@/proxy'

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
		const cspSrc =
			readFileSync(`${__dirname}/../src/lib/csp.ts`, 'utf8') + readFileSync(`${__dirname}/../src/lib/csp-sources.mjs`, 'utf8')
		const used = [...new Set([...cspSrc.matchAll(/'(NEXT_PUBLIC_[A-Z_]+)'/g)].map((m) => m[1]))]
		expect(used.length).toBeGreaterThan(3)
		for (const name of used) expect(proxySrc, name).toContain(`process.env.${name}`)
		expect(proxySrc).not.toMatch(/vars: process\.env\b|reportingEndpoints\(process\.env\)/)
	})
})


describe('re-check RCF-02: no document is served without script-src and connect-src', () => {
	// The proxy's matcher, as Next.js applies it: the whole path must match.
	const matcher = proxyConfig.matcher as string[]
	const covered = (path: string) => matcher.some((source) => new RegExp(`^${source}$`).test(path))
	const PUBLIC = join(__dirname, '..', 'public')
	const files = (dir: string): string[] =>
		readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]))

	it('skips only files that exist: the build assets, the optimizer, the favicon and public/', () => {
		const publicFiles = files(PUBLIC).map((f) => `/${relative(PUBLIC, f).split('\\').join('/')}`)
		expect(publicFiles.length).toBeGreaterThan(5)
		for (const path of [...publicFiles, '/_next/static/chunks/main.js', '/_next/image', '/favicon.ico']) {
			expect(covered(path), path).toBe(false)
		}
	})

	it('covers every other path, the 404 documents under the static prefixes included', () => {
		// The re-check's probe (section 9): each of these was the app shell under the baseline only.
		for (const path of [
			'/',
			'/tokens',
			'/images/nope',
			'/images/coin.png.html',
			'/images/',
			'/favicon.icoX',
			'/robots.txt',
			'/robots.txtX',
			'/sitemap.xml',
			'/sitemap.xmlX',
			'/_next/imageX',
			'/sprites/other.svg',
		]) {
			expect(covered(path), path).toBe(true)
		}
	})

	it('exempts no request by header, so a prefetch response that becomes a document has the nonce policy', () => {
		for (const m of proxyConfig.matcher as unknown[]) expect(typeof m).toBe('string')
	})

	it('the static policy (every response the proxy skips) allows scripts only from our origin, never inline', () => {
		for (const isDev of [false, true]) {
			const policy = staticCsp({}, isDev)
			expect(directive(policy, 'script-src')).toBe("script-src 'self'")
			expect(policy).not.toMatch(/script-src[^;]*(unsafe|nonce)/)
			expect(directive(policy, 'default-src')).toBe("default-src 'self'")
			for (const d of ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'"]) expect(policy).toContain(d)
		}
	})

	it('the static policy has the same connect-src and img-src as the proxy’s, for any configuration', () => {
		const configs = [
			{},
			{
				NEXT_PUBLIC_NODE_ADDRESS: 'wss://node.example',
				NEXT_PUBLIC_EXPLORER: 'https://idx.example/graphql',
				NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS: 'https://up.example/files/upload',
				NEXT_PUBLIC_VOUCHER_API: 'https://voucher.example',
				NEXT_PUBLIC_IPFS_GETAWAY: 'https://gw.example/ipfs',
			},
		]
		for (const vars of configs) {
			for (const isDev of [false, true]) {
				const proxyPolicy = buildCsp({ nonce: makeNonce(), isDev, vars })
				const staticPolicy = staticCsp(vars, isDev)
				expect(directive(staticPolicy, 'connect-src')).toBe(directive(proxyPolicy, 'connect-src'))
				expect(directive(staticPolicy, 'img-src')).toBe(directive(proxyPolicy, 'img-src'))
			}
		}
	})

	it('next.config.mjs sends the static policy on every path', async () => {
		const mod = (await import('../next.config.mjs')) as {
			default: { headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]> }
		}
		const all = await mod.default.headers()
		const everyPath = all.find((h) => h.source === '/:path*')!
		const csp = everyPath.headers.find((h) => h.key === 'Content-Security-Policy')!.value
		expect(directive(csp, 'script-src')).toBe("script-src 'self'")
		expect(directive(csp, 'connect-src')).toContain('wss://rpc.vara.network')
	})
})
