/**
 * The address of the visitor a server-rendered page is for, as the indexer gateway reads a client
 * (`clientKey` in indexer/src/server/gateway.ts): the `hops`-th X-Forwarded-For entry from the
 * right, each proxy in front of this server having appended the address it saw. Entries further
 * left are written by the client and are not trusted. The gateway charges a trusted query that
 * names a visitor (`x-client-address`) to that visitor's own rate (G5-FE-08, RCF-07).
 *
 * `SITE_TRUST_PROXY_HOPS` is the number of proxies in front of this server (0 to 5). Unset, it is
 * 1 on Vercel, whose edge sets X-Forwarded-For to the client's address, and 0 elsewhere: with 0 no
 * visitor is named and the gateway bounds the trusted lane as a whole only.
 */
export const VISITOR_HEADER = 'x-client-address'

export function trustProxyHops(env: Record<string, string | undefined>): number {
	const raw = env.SITE_TRUST_PROXY_HOPS?.trim()
	if (raw) {
		const n = Number(raw)
		if (Number.isInteger(n) && n >= 0 && n <= 5) return n
		return 0
	}
	return env.VERCEL === '1' ? 1 : 0
}

/** The visitor's address from X-Forwarded-For, or undefined when it cannot be known. */
export function visitorAddress(forwardedFor: string | null | undefined, hops: number): string | undefined {
	if (hops < 1 || !forwardedFor) return undefined
	const list = forwardedFor
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean)
	if (list.length === 0) return undefined
	const address = list[Math.max(0, list.length - hops)]
	// An address, with an optional port or brackets; the gateway normalises it and ignores the rest.
	return address.length <= 64 && /^[0-9A-Fa-f.:[\]%]+$/.test(address) ? address : undefined
}
