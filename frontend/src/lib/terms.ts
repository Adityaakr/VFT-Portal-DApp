/**
 * The curve launch terms. The /terms page renders exactly these sections, and a launch records
 * the SHA-256 of `termsText()` on chain as `terms_hash` (audit P4C-15: it used to hash only the
 * version label, so the hash said nothing about what the creator accepted). Any change to the
 * text changes the hash; bump the version with it. v3 (2026-12-04): the admin timelock and fee
 * caps (H-03, M-06), the launch fee and buy caps (M-05, M-09), allowances (P3-13), and graduation
 * delay, stuck pools, no withdrawal and small amounts (H-01, H-02, P2A-01/06/09/10/12, P2C-17).
 * v4 (2026-12-05, re-check of 2026-12-04): the statements of RCF-01 and RCF-09 rewritten for the
 * owners' decisions OD-1, OD-3, OD-4, OD-9, OD-10 and OD-12 (stuck pools, the listing deadline,
 * per-wallet buy caps, small sells, the reserve, the timelock); "open source" removed until the
 * source is published (it lives in a fork no page links to).
 * v5 (2026-12-08, G3 review): the listing deadline and the stuck timeout are named as terms each
 * launch freezes and shows, not as a fixed 7 days; an unwind redeems what the launch still holds,
 * not "all the VARA it raised" (G3-FE-04, G3-FE-07, RCF-09).
 * v6 (2026-12-08, G5 review): how refused graduation calls move the listing deadline and that
 * they can also delay an unwind (G5-A1); what `Reclaim` books (G5-A2); which small payouts add
 * up across launches (G5-FE-03);
 * a launch sent just before a pause (G5-A3); the graduation terms among the admin's changes
 * (G5-FE-06). The v5 label had been on two different texts (G5-FE-06).
 */
import {
	ADMIN_POWERS,
	ALLOWANCE_RISK,
	DEFAULT_SPLIT,
	GRADUATION_DELAY_RISK,
	LAUNCH_FEE_AND_CAPS,
	NO_WITHDRAWAL,
	POOL_RISK,
	SMALL_AMOUNTS,
	STUCK_POOL_RISK,
	WVARA_RISK,
	graduationFeeText,
} from './curve/disclosures'
import { formatBps } from './curve/terms'

export const TERMS_VERSION = 'tokenator-curve-terms-v6'

export const TERMS_SECTIONS: readonly (readonly [string, readonly string[]])[] = [
	[
		'What Tokenator is',
		[
			'Tokenator is an interface to smart contracts on Vara Network. It lets you create tokens and trade them on a bonding curve. Anyone can call the contracts without this website.',
			`Trades settle in the Curve Launch contract. ${ADMIN_POWERS}`,
			NO_WITHDRAWAL,
		],
	],
	[
		'Curve launches',
		[
			'A curve token has a fixed supply. With the default settings it is 1,000,000,000 tokens: 800,000,000 are sold on the bonding curve and 200,000,000 are reserved for the RivrDEX pool. The launch screen shows the figures that will apply before you sign.',
			`Each curve trade pays a fee on the VARA side, ${formatBps(DEFAULT_SPLIT.tradeFeeBps)} with the default settings: half to the token creator and half to the protocol treasury.`,
			LAUNCH_FEE_AND_CAPS,
			`When the curve sells out, anyone can trigger graduation. The contract keeps a graduation fee out of the pool: with the default settings ${graduationFeeText(DEFAULT_SPLIT)}. It adds the rest of the VARA the curve raised (about ${formatBps(DEFAULT_SPLIT.poolBps)} of the raise) and the reserved tokens to a RivrDEX pool at the curve’s final price, sends the LP tokens to a burn address and gives up every mint, burn and admin role on the token. Each launch keeps the fee terms it was created with; its token page shows them.`,
			POOL_RISK,
			WVARA_RISK,
			'If graduation keeps failing before any liquidity reaches the pool, anyone can unwind it once the launch’s graduation timeout has passed since the first failure, and holders can then redeem their tokens for the VARA the launch still holds. Each launch keeps the graduation timeout, listing deadline and stuck timeout it was created with; the launch screen shows them before you sign, and the token page shows each launch’s own. Buying stays closed after an unwind. Redemption is pro-rata per token, not per VARA paid: those who bought early redeem more than they paid per token, those who bought late less.',
			STUCK_POOL_RISK,
			GRADUATION_DELAY_RISK,
		],
	],
	[
		'Your responsibilities as a creator',
		[
			'You confirm you have the right to use the name, symbol and image of your token and that it does not impersonate a person, project or brand.',
			'You are responsible for how you describe and promote your token. Tokenator does not endorse any token.',
			'Your acceptance of these terms is recorded on chain with your launch as the SHA-256 hash of this text, shown at the bottom of this page.',
		],
	],
	[
		'Risks',
		[
			'Token prices can fall to zero. Most curve tokens never sell out. Smart contracts can contain bugs. Only use VARA you can afford to lose.',
			ALLOWANCE_RISK,
			SMALL_AMOUNTS,
			'Removing a token from this interface does not remove it from the chain.',
		],
	],
	[
		'Reporting',
		[
			'To report a token that impersonates someone or uses content you own, contact the Tokenator team with the token address. We may stop showing it in this interface.',
		],
	],
]

/** The canonical text a launch's `terms_hash` commits to: version line, then each section. */
export const termsText = () =>
	[TERMS_VERSION, ...TERMS_SECTIONS.map(([title, paras]) => [title, ...paras].join('\n'))].join('\n\n')

/** SHA-256 of `text` (default: the current terms) as the 32 bytes `Launch` takes. */
export async function termsHash(text: string = termsText()): Promise<number[]> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return Array.from(new Uint8Array(digest))
}

export const toHex = (bytes: number[]) => `0x${bytes.map((b) => b.toString(16).padStart(2, '0')).join('')}`
