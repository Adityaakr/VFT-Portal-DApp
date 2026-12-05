// The parts of the Content-Security-Policy that do not depend on the per-request nonce. Plain ESM,
// so next.config.mjs (static policy for every response) and src/lib/csp.ts (the nonce policy the
// proxy sets on documents) read the same origins and cannot drift apart. Defaults mirror
// src/lib/consts.ts.

/** @typedef {Record<string, string | undefined>} CspEnv */

/** @param {CspEnv} vars @param {string} name @param {string} fallback */
const env = (vars, name, fallback) => {
	const v = vars[name]
	return v && v.trim() ? v.trim() : fallback
}

/**
 * Origin of a URL for a CSP source list ('' when the value is empty or not an http(s)/ws(s) URL).
 * @param {string} value
 */
export const cspOrigin = (value) => {
	try {
		const url = new URL(value)
		return ['https:', 'http:', 'wss:', 'ws:'].includes(url.protocol) ? url.origin : ''
	} catch {
		return ''
	}
}

/** @param {...(string | false | undefined)} sources */
export const sourceList = (...sources) => sources.filter(Boolean).join(' ')

/** Directives every response carries, whatever else it gets. */
export const BASELINE_CSP = ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'"]

/**
 * Image origin: the one gateway `getSafeImageSrc` loads token images from (`IMAGE_HOST`).
 * @param {CspEnv} vars
 */
export const imageOrigins = (vars) => {
	const gateway = cspOrigin(env(vars, 'NEXT_PUBLIC_IPFS_GETAWAY', 'https://sapphire-advisory-bird-981.mypinata.cloud/ipfs'))
	return [!gateway || gateway === 'https://sapphire-advisory-bird-981.mypinata.cloud' ? 'https://gateway.pinata.cloud' : gateway]
}

/**
 * Everything the app may connect to: its node, indexer, upload proxy and voucher API.
 * @param {CspEnv} vars
 * @param {boolean} isDev
 */
export const connectSources = (vars, isDev) =>
	sourceList(
		"'self'",
		cspOrigin(env(vars, 'NEXT_PUBLIC_NODE_ADDRESS', 'wss://rpc.vara.network')),
		cspOrigin(env(vars, 'NEXT_PUBLIC_EXPLORER', 'https://explorer.tokenator.club/graphql')),
		cspOrigin(env(vars, 'NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS', 'https://pinata-proxy.tokenator.club/files/upload')),
		cspOrigin(env(vars, 'NEXT_PUBLIC_VOUCHER_API', '')),
		isDev && 'ws: http://localhost:*'
	)

/**
 * The policy of every response the proxy does not see: static files, and any document Next.js
 * renders outside the proxy's matcher (a 404 under a static prefix, audit re-check RCF-02).
 * Scripts only from our own origin and never inline, so such a document runs none of the app's
 * inline bootstrap: it stays inert instead of running without a policy. `connect-src` is the
 * full one, so nothing that does run can reach another host.
 * @param {CspEnv} vars
 * @param {boolean} isDev
 */
export const staticCsp = (vars, isDev) =>
	[
		"default-src 'self'",
		"script-src 'self'",
		"style-src 'self' 'unsafe-inline'",
		`img-src ${sourceList("'self'", 'data:', 'blob:', ...imageOrigins(vars))}`,
		"font-src 'self' data:",
		`connect-src ${connectSources(vars, isDev)}`,
		"frame-src 'none'",
		"worker-src 'self' blob:",
		"manifest-src 'self'",
		...BASELINE_CSP,
	].join('; ')
