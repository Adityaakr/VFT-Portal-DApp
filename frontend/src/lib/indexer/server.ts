import 'server-only'

import { EXPLORER } from '@/lib/consts'
import { indexerHeaders } from './headers'

/**
 * POST a GraphQL query from a server component, with the trusted-client key so server-rendered
 * pages do not share one per-client rate budget at the gateway. `server-only` makes a client
 * import a build error, so the token cannot reach the browser bundle.
 */
export async function serverIndexerFetch(query: string, variables: Record<string, unknown>): Promise<unknown> {
	const res = await fetch(EXPLORER.BACK, {
		method: 'POST',
		headers: indexerHeaders(process.env.GQL_TRUSTED_CLIENT_TOKEN),
		body: JSON.stringify({ query, variables }),
		cache: 'no-store',
	})
	if (!res.ok) throw new Error(`Indexer responded ${res.status}`)
	return res.json()
}
