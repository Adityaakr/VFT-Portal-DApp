import { NextResponse, type NextRequest } from 'next/server'
import { buildCsp, makeNonce, reportingEndpoints } from '@/lib/csp'

/**
 * Enforces the Content-Security-Policy on every page with a per-request nonce. Next.js reads the
 * nonce from the request's CSP header and puts it on its own scripts. Runs on Vercel and under
 * `next start` (the Docker image) alike.
 */
/**
 * The origins the browser bundle talks to. Each is read as a literal `process.env.NEXT_PUBLIC_*`, so
 * Next inlines the build-time value, the same one compiled into the client: reading `process.env`
 * as a whole would take the server's run-time environment, which may differ (or lack the vars)
 * and would then block the app's own node, indexer and upload calls. CSP_REPORT_URI stays a
 * run-time setting.
 */
const cspVars = () => ({
	NEXT_PUBLIC_NODE_ADDRESS: process.env.NEXT_PUBLIC_NODE_ADDRESS,
	NEXT_PUBLIC_EXPLORER: process.env.NEXT_PUBLIC_EXPLORER,
	NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS: process.env.NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS,
	NEXT_PUBLIC_IPFS_GETAWAY: process.env.NEXT_PUBLIC_IPFS_GETAWAY,
	NEXT_PUBLIC_VOUCHER_API: process.env.NEXT_PUBLIC_VOUCHER_API,
	NEXT_PUBLIC_TURNSTILE_SITE_KEY: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY,
	CSP_REPORT_URI: process.env.CSP_REPORT_URI,
})

export function proxy(request: NextRequest) {
	const nonce = makeNonce()
	const vars = cspVars()
	const csp = buildCsp({ nonce, isDev: process.env.NODE_ENV !== 'production', vars })

	const requestHeaders = new Headers(request.headers)
	requestHeaders.set('x-nonce', nonce)
	requestHeaders.set('Content-Security-Policy', csp)

	const response = NextResponse.next({ request: { headers: requestHeaders } })
	response.headers.set('Content-Security-Policy', csp)
	const endpoints = reportingEndpoints(vars)
	if (endpoints) response.headers.set('Reporting-Endpoints', endpoints)
	return response
}

/**
 * Paths the proxy skips, each matched to its end: the build's own assets (`/_next/static/…`), the
 * image optimizer's one route, the favicon and the files in `public/`. Every other path, a 404
 * under `/images/` or `/favicon.icoX` included, is a document the proxy covers (audit re-check
 * RCF-02); what it skips still carries the static policy of next.config.mjs. A new file in
 * `public/` must be added here (test/csp.test.ts checks the list against the directory).
 * Prefetch requests are not exempt: the nonce costs nothing there, and the response may become
 * the document.
 */
export const config = {
	matcher: [
		'/((?!_next/static/|_next/image$|favicon\\.ico$|images/(?:banner-t-l-mobile\\.svg|banner-t-l\\.svg|banner-t-r-mobile\\.svg|banner-t-r\\.svg|coin\\.gif|coin\\.png|logo-tokenator\\.svg|no-token\\.png|splash\\.gif)$|sprites/icons\\.svg$).*)',
	],
}
