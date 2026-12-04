import { NextResponse, type NextRequest } from 'next/server'
import { buildCsp, makeNonce, reportingEndpoints } from '@/lib/csp'

/**
 * Enforces the Content-Security-Policy on every page with a per-request nonce. Next.js reads the
 * nonce from the request's CSP header and puts it on its own scripts; the root layout passes it to
 * the consent-gated GTM snippet. Runs on Vercel and under `next start` (the Docker image) alike.
 */
export function proxy(request: NextRequest) {
	const nonce = makeNonce()
	const csp = buildCsp({ nonce, isDev: process.env.NODE_ENV !== 'production', vars: process.env })

	const requestHeaders = new Headers(request.headers)
	requestHeaders.set('x-nonce', nonce)
	requestHeaders.set('Content-Security-Policy', csp)

	const response = NextResponse.next({ request: { headers: requestHeaders } })
	response.headers.set('Content-Security-Policy', csp)
	const endpoints = reportingEndpoints(process.env)
	if (endpoints) response.headers.set('Reporting-Endpoints', endpoints)
	return response
}

export const config = {
	matcher: [
		{
			// Documents only: static files carry the baseline policy from next.config.mjs.
			source: '/((?!_next/static|_next/image|images/|favicon.ico|robots.txt|sitemap.xml).*)',
			missing: [
				{ type: 'header', key: 'next-router-prefetch' },
				{ type: 'header', key: 'purpose', value: 'prefetch' },
			],
		},
	],
}
