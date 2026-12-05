/**
 * VARA the launchpad holds for an account (audit re-check RCF-04). Sell proceeds below the
 * existential deposit are held per launch. VARA of a launch that failed around its token's
 * creation (the launch fee and the first buy) is held under no token at all: the zero address,
 * which no token page queries. The "My tokens" page lists every entry with `PayoutsOf` and
 * claims them all at once with `ClaimAllPayouts`, whose sum need only reach the existential
 * deposit (re-check RCB-02, OD-1).
 */
import { ZERO_ADDRESS } from 'sails-js'

/** The key the launchpad keeps a failed launch's VARA under (`ActorId::zero()`). */
export const FAILED_LAUNCH_KEY = ZERO_ADDRESS as `0x${string}`

/** A claim needs at least the chain's existential deposit (`claim_payout` refuses less). */
export const claimable = (amount: bigint, existentialDeposit: bigint) => amount >= existentialDeposit

/** Button text: "Claim", or the amount the held VARA must reach first. */
export const claimButtonText = (amount: bigint, existentialDeposit: bigint, formatVara: (v: bigint) => string) =>
	claimable(amount, existentialDeposit) ? 'Claim' : `At ${formatVara(existentialDeposit)} VARA`

export type HeldPayout = { token: `0x${string}`; amount: bigint }

/** `PayoutsOf`'s answer as `{ token, amount }`, without empty entries. */
export const heldPayouts = (entries: ReadonlyArray<readonly [string, number | string | bigint]>): HeldPayout[] =>
	entries
		.map(([token, amount]) => ({ token: token.toLowerCase() as `0x${string}`, amount: BigInt(amount) }))
		.filter((p) => p.amount > BigInt(0))

/** The sum `ClaimAllPayouts` pays, and how much of it is a failed launch's VARA. */
export const payoutsSummary = (held: readonly HeldPayout[]) => {
	const failed = held.filter((p) => p.token === FAILED_LAUNCH_KEY).reduce((a, p) => a + p.amount, BigInt(0))
	const total = held.reduce((a, p) => a + p.amount, BigInt(0))
	return { total, failed, launches: held.filter((p) => p.token !== FAILED_LAUNCH_KEY).length }
}

export const SMALL_SELLS_CLAIM_TEXT =
	'Sales that paid less than the network’s existential deposit, held per token. They are claimed together, once their sum reaches it.'

export const FAILED_LAUNCH_CLAIM_TEXT =
	'VARA from a launch that failed while its token was being created (the launch fee and any first buy). The launchpad holds it for you until you claim it.'
