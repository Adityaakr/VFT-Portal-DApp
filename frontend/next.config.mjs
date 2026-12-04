import BundleAnalyzer from '@next/bundle-analyzer'

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

import { checkPublicEnv } from './env-check.mjs'

for (const warning of checkPublicEnv(process.env)) console.warn(`warning: ${warning}`)

const withBundleAnalyzer = BundleAnalyzer({
	enabled: process.env.ANALYZE === 'true',
})

const require = createRequire(import.meta.url)

// ---------------------------------------------------------------- security headers
const env = (name, fallback) => (process.env[name] && process.env[name].trim() ? process.env[name].trim() : fallback)

// The full Content-Security-Policy is built per request with a nonce in src/proxy.ts
// (src/lib/csp.ts) and is always enforced. This baseline also covers what the proxy does not
// see (static files): nothing embeds the app, and it has no plugins, no <base> and no
// cross-origin form posts.
const baseline = ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'"]

const securityHeaders = [
	{ key: 'Content-Security-Policy', value: baseline.join('; ') },
	{ key: 'X-Content-Type-Options', value: 'nosniff' },
	{ key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
	{ key: 'X-Frame-Options', value: 'DENY' },
	// Two years, every subdomain, and eligible for the browsers' preload list (P4C-16). Sent by the
	// app itself so the Docker image (next start, no Vercel edge) has it too.
	{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
	{
		key: 'Permissions-Policy',
		value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()',
	},
]

/** @type {import('next').NextConfig} */
const nextConfig = {
	reactStrictMode: true,
	// No `X-Powered-By: Next.js` (P4C-16).
	poweredByHeader: false,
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
		// The CommonJS build: the ESM one fails with "'import' and 'export' may appear only with
		// 'sourceType: module'". @gear-js/react-hooks gets a guard instead, which injects the Varan
		// wallet only inside a real Telegram WebView, not for any link with a #tgWebApp… hash (P4C-07).
		config.resolve.alias['@varan-wallet/varan-connect-real$'] = require.resolve('@varan-wallet/varan-connect')
		config.resolve.alias['@varan-wallet/varan-connect$'] = fileURLToPath(
			new URL('./src/lib/wallet/varan-connect-guard.ts', import.meta.url)
		)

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
