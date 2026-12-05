/** Rejects with "`what` timed out" when `p` has not settled within `ms`. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>
	return Promise.race([
		p,
		new Promise<T>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
		}),
	]).finally(() => clearTimeout(timer))
}

/** A readable one-line description of anything thrown, including chain error objects. */
export function describeError(e: unknown): string {
	if (e instanceof Error) return e.message || e.name
	if (typeof e === 'string') return e
	if (e && typeof e === 'object') {
		const o = e as { method?: unknown; name?: unknown; docs?: unknown }
		if (typeof o.method === 'string' || typeof o.name === 'string') {
			return `${String(o.method ?? o.name)}${typeof o.docs === 'string' && o.docs ? `: ${o.docs}` : ''}`
		}
		try {
			return JSON.stringify(e, (_, x) => (typeof x === 'bigint' ? x.toString() : x))
		} catch {
			// fall through
		}
	}
	return String(e)
}

/**
 * A node's answer that means the transaction is not in its pool and was not sent on: refused as
 * invalid (bad nonce, fees, stale), unknown, banned, or outpriced by one with the same nonce. Any
 * other failure to submit (a dropped connection, a timeout) leaves its fate unknown (R-07, R-10).
 */
export function isPoolRefusal(message: string): boolean {
	// The code must open the message: a WebSocket close reads "disconnected from <url>: 1012::
	// Service Restart" (1011 and 1012 are close codes too), and that is no refusal.
	return /^\s*(1010|1011|1012|1014):\s|^\s*(Invalid Transaction|Priority is too low|Transaction is temporarily banned)\b/i.test(message)
}

/**
 * A node's answer that says the transaction did not enter its pool, but that is not a plain
 * refusal: `1016 Immediately Dropped` (the pool is at its limit), `1002` (verification failed)
 * and `1015` (cycle detected). The caller frees the nonce once the node's pending extrinsics
 * confirm the transaction is not there (re-check RCD-03).
 */
export function isNotInPool(message: string): boolean {
	return /^\s*(1002|1015|1016):\s|^\s*(Immediately Dropped|Verification Error|Cycle Detected)\b/i.test(message)
}
