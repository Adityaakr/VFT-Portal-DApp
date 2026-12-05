/**
 * Content-Security-Policy for every page, built per request by `src/proxy.ts` with a fresh nonce.
 *
 * Scripts run only with the request's nonce (`'strict-dynamic'` passes trust on to the chunks and
 * the Turnstile script those nonce'd scripts insert). There is no `'unsafe-inline'` for scripts,
 * so an injected inline script does not run. `connect-src` limits where a compromised dependency
 * could send data and which RPC it could swap in. No third-party tag or analytics origin is
 * allowed: every page can reach the wallet, so none loads Google Tag Manager (audit P4C-16).
 *
 * Pure module (no Next.js imports) so it can be unit tested. Defaults mirror `src/lib/consts.ts`.
 */

import { BASELINE_CSP, connectSources, cspOrigin, imageOrigins, sourceList as list } from './csp-sources.mjs'

export { BASELINE_CSP, cspOrigin, imageOrigins }

export type CspEnv = Record<string, string | undefined>

const env = (vars: CspEnv, name: string, fallback: string) => {
	const v = vars[name]
	return v && v.trim() ? v.trim() : fallback
}

const TURNSTILE = 'https://challenges.cloudflare.com'

export type CspOptions = {
	nonce: string
	isDev: boolean
	vars: CspEnv
}

export function buildCsp({ nonce, isDev, vars }: CspOptions): string {
	if (!/^[A-Za-z0-9+/=_-]{16,}$/.test(nonce)) throw new Error('CSP nonce must be at least 16 base64 characters')
	const turnstile = env(vars, 'NEXT_PUBLIC_TURNSTILE_SITE_KEY', '') ? TURNSTILE : ''
	const reportUri = cspOrigin(env(vars, 'CSP_REPORT_URI', '')) ? env(vars, 'CSP_REPORT_URI', '') : ''

	const directives = [
		"default-src 'self'",
		// 'self' and the hosts are fallbacks for browsers without 'strict-dynamic' (CSP 2); modern
		// browsers ignore them and trust only the nonce. 'wasm-unsafe-eval' is the wallet crypto.
		`script-src ${list("'self'", `'nonce-${nonce}'`, "'strict-dynamic'", "'wasm-unsafe-eval'", isDev && "'unsafe-eval'", turnstile)}`,
		// Inline style attributes (animations, progress bars). No nonce here: a nonce would make
		// browsers ignore 'unsafe-inline' and drop every style="" attribute.
		"style-src 'self' 'unsafe-inline'",
		`img-src ${list("'self'", 'data:', 'blob:', ...imageOrigins(vars))}`,
		"font-src 'self' data:",
		`connect-src ${connectSources(vars, isDev)}`,
		`frame-src ${turnstile || "'none'"}`,
		"worker-src 'self' blob:",
		"manifest-src 'self'",
		...BASELINE_CSP,
	]
	if (reportUri) directives.push(`report-uri ${reportUri}`, 'report-to csp')
	return directives.join('; ')
}

/** `Reporting-Endpoints` value for `report-to csp`, or '' when no report endpoint is configured. */
export const reportingEndpoints = (vars: CspEnv) => {
	const uri = env(vars, 'CSP_REPORT_URI', '')
	return cspOrigin(uri) ? `csp="${uri.replace(/"/g, '')}"` : ''
}

/** 128 random bits, base64. */
export function makeNonce(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16))
	return btoa(String.fromCharCode(...bytes))
}
