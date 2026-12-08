/**
 * Bounds what server-rendered pages spend at the indexer gateway (re-check RCF-07, G3 residual):
 * every well-formed `/tokens/<id>` used to send one keyed query, so 20 random ids cost 20 queries
 * of the server's trusted budget. Pure and clock-injected so it is unit tested; `server.ts` wires it.
 *
 * `ResponseCache`: one answer per query and variables, kept `ttlMs`, at most `maxEntries` (oldest
 * dropped first), so a page or an id asked again within the TTL costs nothing, a missing id
 * included. Concurrent asks for the same key share one request. A failed load, and an answer
 * `keep` refuses (a GraphQL error carried in a 200, G5-FE-07), is not kept.
 *
 * Who pays for an uncached query is the gateway's per-visitor rate (`server.ts` names the visitor
 * in `x-client-address`, G5-FE-08), not a budget of the site's own.
 */

type Entry<T> = { at: number; value: Promise<T> }

export class ResponseCache<T> {
	private readonly entries = new Map<string, Entry<T>>()

	constructor(
		private readonly ttlMs: number,
		private readonly maxEntries: number,
		private readonly now: () => number = Date.now
	) {}

	/** The cached answer for `key`, or `load()`'s; a failed load, or one `keep` refuses, is not kept. */
	get(key: string, load: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
		const t = this.now()
		const hit = this.entries.get(key)
		if (hit && t - hit.at < this.ttlMs) return hit.value
		if (hit) this.entries.delete(key)
		const value = load()
		this.entries.set(key, { at: t, value })
		const drop = () => {
			if (this.entries.get(key)?.value === value) this.entries.delete(key)
		}
		value.then((v) => {
			if (!keep(v)) drop()
		}, drop)
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value
			if (oldest === undefined) break
			this.entries.delete(oldest)
		}
		return value
	}

	get size() {
		return this.entries.size
	}
}

/** A GraphQL answer worth keeping: one without `errors` (G5-FE-07). */
export const answerWithoutErrors = (answer: unknown): boolean => {
	const errors = (answer as { errors?: unknown } | null)?.errors
	return !(Array.isArray(errors) && errors.length > 0)
}

/** Defaults: 15 s per answer, 5 000 answers. */
export const SERVER_INDEXER_LIMITS = {
	ttlMs: 15_000,
	maxEntries: 5_000,
} as const
