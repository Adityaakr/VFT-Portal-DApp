import BundleAnalyzer from '@next/bundle-analyzer'

import { createRequire } from 'node:module'

const withBundleAnalyzer = BundleAnalyzer({
	enabled: process.env.ANALYZE === 'true',
})

const require = createRequire(import.meta.url)

// ---------------------------------------------------------------- security headers
// Defaults mirror src/lib/consts.ts; keep the two in step.
const env = (name, fallback) => (process.env[name] && process.env[name].trim() ? process.env[name].trim() : fallback)

/** Origin of a URL for a CSP source list ('' when the value is empty or not a URL). */
const origin = (value) => {
	try {
		return value ? new URL(value).origin : ''
	} catch {
		return ''
	}
}

const nodeOrigin = origin(env('NEXT_PUBLIC_NODE_ADDRESS', 'wss://rpc.vara.network'))
const explorerOrigin = origin(env('NEXT_PUBLIC_EXPLORER', 'https://explorer.tokenator.club/graphql'))
const uploadOrigin = origin(env('NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS', 'https://pinata-proxy.tokenator.club/files/upload'))
const gatewayOrigin = origin(env('NEXT_PUBLIC_IPFS_GETAWAY', 'https://sapphire-advisory-bird-981.mypinata.cloud/ipfs'))
const voucherOrigin = origin(env('NEXT_PUBLIC_VOUCHER_API', ''))
const turnstile = env('NEXT_PUBLIC_TURNSTILE_SITE_KEY', '') ? 'https://challenges.cloudflare.com' : ''
// Google Tag Manager is injected by the consent banner, and only after the visitor accepts.
const gtmScript = 'https://www.googletagmanager.com'
const gtmConnect = 'https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com'
const isDev = process.env.NODE_ENV !== 'production'

const list = (...sources) => sources.filter(Boolean).join(' ')

// Always enforced. These cannot break the app: nothing embeds it, and it has no plugins, no
// <base> and no cross-origin form posts. (frame-ancestors is ignored in a report-only policy.)
const baseline = ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'"]

// The full policy. Wallet extensions inject from their own content scripts, which the page's
// CSP does not govern. 'unsafe-inline' is needed by Next.js bootstrap scripts and the GTM
// snippet (no nonce without per-request rendering); 'wasm-unsafe-eval' by the wallet crypto.
const full = [
	"default-src 'self'",
	`script-src ${list("'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", isDev && "'unsafe-eval'", gtmScript, turnstile)}`,
	"style-src 'self' 'unsafe-inline'",
	// Token images load only from the IPFS gateways (see getSafeImageSrc); everything else is ours.
	`img-src ${list("'self'", 'data:', 'blob:', gatewayOrigin, 'https://gateway.pinata.cloud', 'https://*.mypinata.cloud', gtmScript)}`,
	"font-src 'self' data:",
	`connect-src ${list("'self'", nodeOrigin, explorerOrigin, uploadOrigin, voucherOrigin, gtmConnect, isDev && 'ws: http://localhost:*')}`,
	`frame-src ${list(turnstile || "'none'", turnstile && gtmScript)}`,
	"worker-src 'self' blob:",
	"manifest-src 'self'",
	...baseline,
]

// The full policy ships as report-only until it has been smoke-tested in a browser on staging
// (wallet connect, launch, trade, image upload, consent banner). Build with CSP_ENFORCE=true to
// enforce it; the baseline above is enforced either way.
const enforceFull = process.env.CSP_ENFORCE === 'true'

const securityHeaders = [
	{ key: 'Content-Security-Policy', value: (enforceFull ? full : baseline).join('; ') },
	...(enforceFull ? [] : [{ key: 'Content-Security-Policy-Report-Only', value: full.join('; ') }]),
	{ key: 'X-Content-Type-Options', value: 'nosniff' },
	{ key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
	{ key: 'X-Frame-Options', value: 'DENY' },
	{
		key: 'Permissions-Policy',
		value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()',
	},
]

/** @type {import('next').NextConfig} */
const nextConfig = {
	reactStrictMode: true,
	env: {
		// Always inlined (as '' when unset) so the bundler can drop the Turnstile widget entirely.
		NEXT_PUBLIC_TURNSTILE_SITE_KEY: env('NEXT_PUBLIC_TURNSTILE_SITE_KEY', ''),
	},
	output: 'standalone',
	async headers() {
		return [
			{ source: '/:path*', headers: securityHeaders },
			{
				source:
					'/((?!_next/static|_next/image|images/|favicon.ico|robots.txt|sitemap.xml).*)',
				headers: [
					{
						key: 'Cache-Control',
						value: 'no-store',
					},
				],
			},
		]
	},
	webpack: (config) => {
		// fix for:
		// Module parse failed: 'import' and 'export' may appear only with 'sourceType: module'
		config.resolve.alias['@varan-wallet/varan-connect$'] =
			require.resolve('@varan-wallet/varan-connect')

		return config
	},

	// The image optimizer only resizes our own bundled images. Token logos are rendered with
	// `unoptimized` straight from the IPFS gateway, so `/_next/image` never fetches or decodes a
	// remote, attacker-chosen file (no remotePatterns), and only these local paths are accepted.
	images: {
		remotePatterns: [],
		localPatterns: [
			{ pathname: '/_next/static/media/**', search: '' },
			{ pathname: '/images/**', search: '' },
		],
		dangerouslyAllowSVG: false,
	},
}

export default withBundleAnalyzer(nextConfig)
