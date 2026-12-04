import { z } from 'zod'

import { EXPLORER } from '@/lib/consts'

/** Shared indexer helpers for the curve components. */
/** POST a query to the indexer and check the answer against `schema` (audit P4C-11). */
export async function gql<S extends z.ZodType>(query: string, variables: Record<string, unknown>, schema: S): Promise<z.output<S>> {
	const res = await fetch(EXPLORER.BACK, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ query, variables }),
	})
	if (!res.ok) throw new Error(`Explorer responded ${res.status}`)
	const json = (await res.json()) as { data?: unknown; errors?: { message: string }[] }
	if (json.errors?.length || !json.data) throw new Error(json.errors?.[0]?.message ?? 'Explorer error')
	const parsed = schema.safeParse(json.data)
	if (!parsed.success) throw new Error('The explorer sent data in an unexpected shape')
	return parsed.data
}

export function timeAgo(iso: string) {
	const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000))
	if (s < 60) return `${s}s ago`
	if (s < 3600) return `${Math.floor(s / 60)}m ago`
	if (s < 86400) return `${Math.floor(s / 3600)}h ago`
	return `${Math.floor(s / 86400)}d ago`
}
