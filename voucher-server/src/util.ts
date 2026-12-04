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
