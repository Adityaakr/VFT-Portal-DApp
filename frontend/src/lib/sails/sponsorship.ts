/**
 * The gas-sponsorship request (audit P4A-03). The wallet signs these exact five lines; the voucher
 * server (voucher-server/src/auth.ts `sponsorMessage`) rebuilds them to verify. `chain` and
 * `launchpad` come from the server's `/health` and bind the signature to one deployment, so a
 * signature given to another site or chain is useless here and the reverse.
 */

const HEX32 = /^0x[0-9a-f]{64}$/

export type SponsorRequest = {
	chain: `0x${string}`
	launchpad: `0x${string}`
	address: `0x${string}`
	timestamp: number
}

export function sponsorshipMessage({ chain, launchpad, address, timestamp }: SponsorRequest): string {
	return [
		'Tokenator gas sponsorship',
		`chain: ${chain.toLowerCase()}`,
		`launchpad: ${launchpad.toLowerCase()}`,
		`address: ${address.toLowerCase()}`,
		`timestamp: ${timestamp}`,
	].join('\n')
}

export type VoucherService = { issuer: unknown; genesis: `0x${string}`; launchpad: `0x${string}` }

/**
 * Checks the voucher server's `/health` before anything is signed for it: it must sponsor this
 * app's launchpad on the chain the wallet is connected to. Throws with the reason otherwise.
 */
export function checkVoucherService(
	health: unknown,
	expected: { launchpad: string; genesis: string }
): VoucherService {
	const h = (health ?? {}) as { issuer?: unknown; genesis?: unknown; launchpad?: unknown }
	const genesis = String(h.genesis ?? '').toLowerCase()
	const launchpad = String(h.launchpad ?? '').toLowerCase()
	if (!HEX32.test(genesis) || !HEX32.test(launchpad)) throw new Error('voucher service did not name its chain and launchpad')
	if (launchpad !== expected.launchpad.toLowerCase()) throw new Error('voucher service sponsors a different launchpad')
	if (genesis !== expected.genesis.toLowerCase()) throw new Error('voucher service is on a different chain')
	return { issuer: h.issuer, genesis: genesis as `0x${string}`, launchpad: launchpad as `0x${string}` }
}
