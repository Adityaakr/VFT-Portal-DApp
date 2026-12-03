import { stringToU8a, u8aWrapBytes } from '@polkadot/util'
import { signatureVerify } from '@polkadot/util-crypto'

/** How far a request's timestamp may be from the server clock, either way. */
export const SIGNATURE_WINDOW_MS = 5 * 60_000

/** The exact text a wallet signs to prove it owns `address` (0x + 64 lowercase hex). */
export function sponsorMessage(address: `0x${string}`, timestamp: number): string {
	return `Tokenator gas sponsorship\naddress: ${address}\ntimestamp: ${timestamp}`
}

/**
 * True when `signature` is `address`'s signature over the sponsorship message. Wallets wrap
 * `signRaw` payloads in `<Bytes>…</Bytes>`; a keyring signs the bare bytes. Both are accepted.
 */
export function verifySponsorSignature(address: `0x${string}`, timestamp: number, signature: unknown): boolean {
	// 64 bytes (sr25519, ed25519), 65 (ecdsa), or either with a one-byte type prefix.
	if (typeof signature !== 'string' || !/^0x([0-9a-f]{2}){64,66}$/i.test(signature)) return false
	const message = stringToU8a(sponsorMessage(address, timestamp))
	try {
		return [u8aWrapBytes(message), message].some((m) => signatureVerify(m, signature, address).isValid)
	} catch {
		return false
	}
}

/** Remembers each (address, timestamp) for as long as its timestamp stays acceptable. */
export class ReplayGuard {
	private seen = new Map<string, number>()

	constructor(
		private readonly windowMs = SIGNATURE_WINDOW_MS,
		private readonly now: () => number = Date.now,
		private readonly maxKeys = 50_000
	) {}

	/** False when this pair was already used, or when the guard is full (fail closed). */
	claim(address: string, timestamp: number): boolean {
		const t = this.now()
		const key = `${address}:${timestamp}`
		if (this.seen.has(key)) return false
		if (this.seen.size >= this.maxKeys) {
			for (const [k, until] of this.seen) if (until < t) this.seen.delete(k)
			if (this.seen.size >= this.maxKeys) return false
		}
		this.seen.set(key, timestamp + this.windowMs)
		return true
	}
}
