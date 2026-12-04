/**
 * The indexer gateway (indexer/src/server/gateway.ts) gives requests carrying
 * `x-api-key: <GQL_TRUSTED_CLIENT_TOKEN>` their own budget instead of the per-client rate limit.
 * Only the frontend's server sends it: the token is a server-side env var, never NEXT_PUBLIC.
 */
export const TRUSTED_CLIENT_HEADER = 'x-api-key'

export function indexerHeaders(trustedToken?: string): Record<string, string> {
	const headers: Record<string, string> = { 'Content-Type': 'application/json' }
	const token = trustedToken?.trim()
	if (token) headers[TRUSTED_CLIENT_HEADER] = token
	return headers
}
