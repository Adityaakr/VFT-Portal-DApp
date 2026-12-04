import { hexToU8a, stringToU8a, u8aWrapBytes } from '@polkadot/util'
import { ed25519Verify, sr25519Verify } from '@polkadot/util-crypto'

/** How far a request's timestamp may be from the server clock, either way. */
export const SIGNATURE_WINDOW_MS = 5 * 60_000

/**
 * What a sponsorship request is bound to. `chain` is the genesis hash of the chain the service
 * is connected to and `launchpad` its LAUNCHPAD_ADDRESS, so a signature given to one deployment
 * (staging, production, another site showing the same text) is useless at another (P4A-03).
 * All hex values are 0x + 64 lowercase hex characters.
 */
export type SponsorRequest = {
	chain: `0x${string}`
	launchpad: `0x${string}`
	address: `0x${string}`
	timestamp: number
}

/** The exact text a wallet signs; the frontend helper builds the same five lines. */
export function sponsorMessage({ chain, launchpad, address, timestamp }: SponsorRequest): string {
	return [
		'Tokenator gas sponsorship',
		`chain: ${chain}`,
		`launchpad: ${launchpad}`,
		`address: ${address}`,
		`timestamp: ${timestamp}`,
	].join('\n')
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

const HEX32 = /^0x[0-9a-f]{64}$/

/**
 * True when `signature` is `request.address`'s sr25519 or ed25519 signature over the
 * sponsorship message for `request`. Wallets wrap `signRaw` payloads in `<Bytes>…</Bytes>`;
 * a keyring signs the bare bytes. Both are accepted.
 */
export function verifySponsorSignature(request: SponsorRequest, signature: unknown): boolean {
	const sig = parseSignature(signature)
	if (!sig || ![request.chain, request.launchpad, request.address].every((h) => HEX32.test(h))) return false
	const key = hexToU8a(request.address)
	const message = stringToU8a(sponsorMessage(request))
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

/**
 * Remembers each accepted (address, timestamp) for as long as its timestamp stays acceptable.
 *
 * It is a courtesy check (a replay gets a clear 409), not the abuse control: the persisted
 * one-voucher-per-wallet limiter is what stops a second voucher. So when it is full it forgets
 * its oldest entry instead of refusing everyone (P4A-01), and the caller only stores requests
 * that passed every limit and the signature check, which bounds how fast it can fill.
 */
export class ReplayGuard {
	private entries = new Map<string, number>()

	constructor(
		private readonly windowMs = SIGNATURE_WINDOW_MS,
		private readonly now: () => number = Date.now,
		private readonly maxKeys = 50_000
	) {}

	/** Whether this pair was already accepted (and has not expired); records nothing. */
	seen(address: string, timestamp: number): boolean {
		const until = this.entries.get(`${address}:${timestamp}`)
		return until !== undefined && until >= this.now()
	}

	/** Records the pair; false when it was already recorded. Never refuses because it is full. */
	claim(address: string, timestamp: number): boolean {
		const key = `${address}:${timestamp}`
		if (this.seen(address, timestamp)) return false
		if (this.entries.size >= this.maxKeys) {
			const t = this.now()
			for (const [k, until] of this.entries) if (until < t) this.entries.delete(k)
			// Still full: drop the oldest entries (the map keeps insertion order).
			for (const k of this.entries.keys()) {
				if (this.entries.size < this.maxKeys) break
				this.entries.delete(k)
			}
		}
		this.entries.delete(key)
		this.entries.set(key, timestamp + this.windowMs)
		return true
	}

	get size() {
		return this.entries.size
	}
}
