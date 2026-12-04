import { hexToU8a, stringToU8a, u8aWrapBytes } from '@polkadot/util'
import { ed25519Verify, sr25519Verify } from '@polkadot/util-crypto'

/** How far a request's timestamp may be from the server clock, either way. */
export const SIGNATURE_WINDOW_MS = 5 * 60_000

/** The exact text a wallet signs to prove it owns `address` (0x + 64 lowercase hex). */
export function sponsorMessage(address: `0x${string}`, timestamp: number): string {
	return `Tokenator gas sponsorship\naddress: ${address}\ntimestamp: ${timestamp}`
}

type Scheme = 'sr25519' | 'ed25519'

/**
 * The signature bytes and the schemes to try. Substrate wallets sign with sr25519 or ed25519:
 * 64 bytes, or 65 with the `MultiSignature` type byte (0 = ed25519, 1 = sr25519). ECDSA
 * (65 bytes, or type byte 2) is refused: no Vara wallet the frontend supports uses it, and its
 * public-key recovery is the costly path a flood of junk signatures would exercise (P4A-06/07).
 */
function parseSignature(signature: unknown): { bytes: Uint8Array; schemes: Scheme[] } | undefined {
	if (typeof signature !== 'string' || !/^0x([0-9a-f]{128}|0[01][0-9a-f]{128})$/i.test(signature)) return undefined
	const bytes = hexToU8a(signature)
	if (bytes.length === 64) return { bytes, schemes: ['sr25519', 'ed25519'] }
	return { bytes: bytes.subarray(1), schemes: [bytes[0] === 0 ? 'ed25519' : 'sr25519'] }
}

/**
 * True when `signature` is `address`'s sr25519 or ed25519 signature over the sponsorship
 * message. Wallets wrap `signRaw` payloads in `<Bytes>…</Bytes>`; a keyring signs the bare
 * bytes. Both are accepted.
 */
export function verifySponsorSignature(address: `0x${string}`, timestamp: number, signature: unknown): boolean {
	const sig = parseSignature(signature)
	if (!sig || !/^0x[0-9a-f]{64}$/.test(address)) return false
	const key = hexToU8a(address)
	const message = stringToU8a(sponsorMessage(address, timestamp))
	for (const m of [u8aWrapBytes(message), message]) {
		for (const scheme of sig.schemes) {
			try {
				if (scheme === 'sr25519' ? sr25519Verify(m, sig.bytes, key) : ed25519Verify(m, sig.bytes, key)) return true
			} catch {
				// a malformed signature is simply not valid
			}
		}
	}
	return false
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
