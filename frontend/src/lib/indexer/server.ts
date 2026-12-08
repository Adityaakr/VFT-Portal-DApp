import 'server-only'

import { headers } from 'next/headers'

import { EXPLORER } from '@/lib/consts'
import { VISITOR_HEADER, trustProxyHops, visitorAddress } from './client-address'
import { indexerHeaders } from './headers'
import { ResponseCache, SERVER_INDEXER_LIMITS, answerWithoutErrors } from './server-cache'

const cache = new ResponseCache<unknown>(SERVER_INDEXER_LIMITS.ttlMs, SERVER_INDEXER_LIMITS.maxEntries)

/** The visitor this request renders for; undefined outside a request or when it cannot be known. */
async function currentVisitor(): Promise<string | undefined> {
	try {
		return visitorAddress((await headers()).get('x-forwarded-for'), trustProxyHops(process.env))
	} catch {
		return undefined
	}
}

/**
 * POST a GraphQL query from a server component, with the trusted-client key so server-rendered
 * pages do not share one per-client rate budget at the gateway. `server-only` makes a client
 * import a build error, so the token cannot reach the browser bundle.
 *
 * Answers are cached per query and variables for a few seconds (re-check RCF-07); an answer with
 * GraphQL errors is not kept (G5-FE-07). Every query names the visitor it is for in
 * `x-client-address`, so the gateway charges it to that visitor's own rate and to the trusted
 * lane: random token ids spend the asker's budget, never a public lane shared by every visitor
 * of the site (G5-FE-08).
 */
export async function serverIndexerFetch(query: string, variables: Record<string, unknown>): Promise<unknown> {
	const visitor = await currentVisitor()
	return cache.get(
		JSON.stringify([query, variables]),
		async () => {
			const h = indexerHeaders(process.env.GQL_TRUSTED_CLIENT_TOKEN)
			if (visitor) h[VISITOR_HEADER] = visitor
			const res = await fetch(EXPLORER.BACK, {
				method: 'POST',
				headers: h,
				body: JSON.stringify({ query, variables }),
				cache: 'no-store',
			})
			if (!res.ok) throw new Error(`Indexer responded ${res.status}`)
			return res.json()
		},
		answerWithoutErrors
	)
}
