/**
 * IPFS content ids as the upload proxy returns them. Anything else (`undefined`, an error text, a
 * path) must never reach the chain as a token image (audit P4C-15: `ipfs://undefined` was possible).
 */

/** CIDv0 (base58btc `Qm…`, 46 chars) or CIDv1 in lower-case base32 (`b…`, e.g. `bafy…`). */
export const IPFS_CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,100})$/

export const isCid = (value: unknown): value is string => typeof value === 'string' && IPFS_CID.test(value)

/** `ipfs://<cid>`; throws when `cid` is not a CID. */
export function ipfsUri(cid: unknown): string {
	if (!isCid(cid)) throw new Error('The image upload did not return a valid IPFS content id. Nothing was sent; try again.')
	return `ipfs://${cid}`
}

/** `<gateway>/<cid>` for an `ipfs://<cid>` URI; throws on anything else. */
export function gatewayUrlFor(gateway: string, uri: string): string {
	const match = /^ipfs:\/\/([^/?#]+)$/.exec(uri)
	if (!match || !isCid(match[1])) throw new Error('Not an ipfs://<cid> image URI.')
	return `${gateway.replace(/\/+$/, '')}/${match[1]}`
}
