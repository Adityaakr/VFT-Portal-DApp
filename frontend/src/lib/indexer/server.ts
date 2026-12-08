import 'server-only'

import { EXPLORER } from '@/lib/consts'
import { indexerHeaders } from './headers'
import { ResponseCache, SERVER_INDEXER_LIMITS, TokenBucket } from './server-cache'

const cache = new ResponseCache<unknown>(SERVER_INDEXER_LIMITS.ttlMs, SERVER_INDEXER_LIMITS.maxEntries)
const trusted = new TokenBucket(
	SERVER_INDEXER_LIMITS.trustedPerMinute,
	SERVER_INDEXER_LIMITS.trustedPerMinute / 60_000
)

/**
 * POST a GraphQL query from a server component, with the trusted-client key so server-rendered
 * pages do not share one per-client rate budget at the gateway. `server-only` makes a client
 * import a build error, so the token cannot reach the browser bundle.
 *
 * Answers are cached per query and variables for a few seconds, and only so many queries a
 * minute carry the key (re-check RCF-07): random token ids cannot spend the server's own budget.
 */
export async function serverIndexerFetch(query: string, variables: Record<string, unknown>): Promise<unknown> {
	return cache.get(JSON.stringify([query, variables]), async () => {
		const res = await fetch(EXPLORER.BACK, {
			method: 'POST',
			headers: indexerHeaders(trusted.take() ? process.env.GQL_TRUSTED_CLIENT_TOKEN : undefined),
			body: JSON.stringify({ query, variables }),
			cache: 'no-store',
		})
		if (!res.ok) throw new Error(`Indexer responded ${res.status}`)
		return res.json()
	})
}
