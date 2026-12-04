/**
 * Content-Security-Policy for every page, built per request by `src/proxy.ts` with a fresh nonce.
 *
 * Scripts run only with the request's nonce (`'strict-dynamic'` passes trust on to the chunks,
 * the consent-gated GTM loader and the Turnstile script those nonce'd scripts insert). There is
 * no `'unsafe-inline'` for scripts, so an injected inline script does not run. `connect-src`
 * limits where a compromised dependency or tag could send data and which RPC it could swap in.
 *
 * Pure module (no Next.js imports) so it can be unit tested. Defaults mirror `src/lib/consts.ts`.
 */

export type CspEnv = Record<string, string | undefined>

const env = (vars: CspEnv, name: string, fallback: string) => {
	const v = vars[name]
	return v && v.trim() ? v.trim() : fallback
}

/** Origin of a URL for a CSP source list ('' when the value is empty or not an http(s)/ws(s) URL). */
export const cspOrigin = (value: string) => {
	try {
		const url = new URL(value)
		return ['https:', 'http:', 'wss:', 'ws:'].includes(url.protocol) ? url.origin : ''
	} catch {
		return ''
	}
}

const list = (...sources: (string | false | undefined)[]) => sources.filter(Boolean).join(' ')

/** Directives that hold even for responses the proxy does not see (static files). */
export const BASELINE_CSP = ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'"]

/** Google Tag Manager, injected by the consent banner and only after the visitor accepts. */
const GTM_SCRIPT = 'https://www.googletagmanager.com'
const GTM_CONNECT = 'https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com'
const TURNSTILE = 'https://challenges.cloudflare.com'

/** Image origin: the one gateway `getSafeImageSrc` loads token images from (`IMAGE_HOST`). */
export const imageOrigins = (vars: CspEnv) => {
	const gateway = cspOrigin(env(vars, 'NEXT_PUBLIC_IPFS_GETAWAY', 'https://sapphire-advisory-bird-981.mypinata.cloud/ipfs'))
	return [!gateway || gateway === 'https://sapphire-advisory-bird-981.mypinata.cloud' ? 'https://gateway.pinata.cloud' : gateway]
}

export type CspOptions = {
	nonce: string
	isDev: boolean
	vars: CspEnv
}

export function buildCsp({ nonce, isDev, vars }: CspOptions): string {
	if (!/^[A-Za-z0-9+/=_-]{16,}$/.test(nonce)) throw new Error('CSP nonce must be at least 16 base64 characters')
	const node = cspOrigin(env(vars, 'NEXT_PUBLIC_NODE_ADDRESS', 'wss://rpc.vara.network'))
	const explorer = cspOrigin(env(vars, 'NEXT_PUBLIC_EXPLORER', 'https://explorer.tokenator.club/graphql'))
	const upload = cspOrigin(env(vars, 'NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS', 'https://pinata-proxy.tokenator.club/files/upload'))
	const voucher = cspOrigin(env(vars, 'NEXT_PUBLIC_VOUCHER_API', ''))
	const turnstile = env(vars, 'NEXT_PUBLIC_TURNSTILE_SITE_KEY', '') ? TURNSTILE : ''
	const reportUri = cspOrigin(env(vars, 'CSP_REPORT_URI', '')) ? env(vars, 'CSP_REPORT_URI', '') : ''

	const directives = [
		"default-src 'self'",
		// 'self' and the hosts are fallbacks for browsers without 'strict-dynamic' (CSP 2); modern
		// browsers ignore them and trust only the nonce. 'wasm-unsafe-eval' is the wallet crypto.
		`script-src ${list("'self'", `'nonce-${nonce}'`, "'strict-dynamic'", "'wasm-unsafe-eval'", isDev && "'unsafe-eval'", GTM_SCRIPT, turnstile)}`,
		// Inline style attributes (animations, progress bars). No nonce here: a nonce would make
		// browsers ignore 'unsafe-inline' and drop every style="" attribute.
		"style-src 'self' 'unsafe-inline'",
		`img-src ${list("'self'", 'data:', 'blob:', ...imageOrigins(vars), GTM_SCRIPT)}`,
		"font-src 'self' data:",
		`connect-src ${list("'self'", node, explorer, upload, voucher, GTM_CONNECT, isDev && 'ws: http://localhost:*')}`,
		`frame-src ${list(turnstile || "'none'", turnstile && GTM_SCRIPT)}`,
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
