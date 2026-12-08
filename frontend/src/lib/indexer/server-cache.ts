/**
 * Bounds what server-rendered pages spend at the indexer gateway (re-check RCF-07, G3 residual):
 * every well-formed `/tokens/<id>` used to send one keyed query, so 20 random ids cost 20 queries
 * of the server's trusted budget. Pure and clock-injected so it is unit tested; `server.ts` wires it.
 *
 * - `ResponseCache`: one answer per query and variables, kept `ttlMs`, at most `maxEntries`
 *   (oldest dropped first), so a page or an id asked again within the TTL costs nothing, a
 *   missing id included. Concurrent asks for the same key share one request.
 * - `TokenBucket`: how many queries per window may carry the trusted key. Past it a query goes
 *   out without the key, on the per-client lane every visitor has, so nobody can spend the
 *   server's own budget faster than this.
 */

export class TokenBucket {
	private tokens: number
	private last: number

	constructor(
		private readonly capacity: number,
		private readonly refillPerMs: number,
		private readonly now: () => number = Date.now
	) {
		this.tokens = capacity
		this.last = now()
	}

	/** Takes one token if there is one. */
	take(): boolean {
		const t = this.now()
		this.tokens = Math.min(this.capacity, this.tokens + (t - this.last) * this.refillPerMs)
		this.last = t
		if (this.tokens < 1) return false
		this.tokens -= 1
		return true
	}
}

type Entry<T> = { at: number; value: Promise<T> }

export class ResponseCache<T> {
	private readonly entries = new Map<string, Entry<T>>()

	constructor(
		private readonly ttlMs: number,
		private readonly maxEntries: number,
		private readonly now: () => number = Date.now
	) {}

	/** The cached answer for `key`, or `load()`'s; a failed load is not kept. */
	get(key: string, load: () => Promise<T>): Promise<T> {
		const t = this.now()
		const hit = this.entries.get(key)
		if (hit && t - hit.at < this.ttlMs) return hit.value
		if (hit) this.entries.delete(key)
		const value = load()
		this.entries.set(key, { at: t, value })
		value.catch(() => {
			if (this.entries.get(key)?.value === value) this.entries.delete(key)
		})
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

/** Defaults: 15 s per answer, 5 000 answers, 60 keyed queries a minute (burst 60). */
export const SERVER_INDEXER_LIMITS = {
	ttlMs: 15_000,
	maxEntries: 5_000,
	trustedPerMinute: 60,
} as const
