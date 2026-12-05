/**
 * VARA the launchpad holds for an account (audit re-check RCF-04). Sell proceeds below the
 * existential deposit are held per launch. VARA of a launch that failed around its token's
 * creation (the launch fee and the first buy) is held under no token at all: the zero address,
 * which no token page queries. The "My tokens" page reads that entry and claims it.
 */
import { ZERO_ADDRESS } from 'sails-js'

/** The key the launchpad keeps a failed launch's VARA under (`ActorId::zero()`). */
export const FAILED_LAUNCH_KEY = ZERO_ADDRESS as `0x${string}`

/** A claim needs at least the chain's existential deposit (`claim_payout` refuses less). */
export const claimable = (amount: bigint, existentialDeposit: bigint) => amount >= existentialDeposit

/** Button text: "Claim", or the amount the held VARA must reach first. */
export const claimButtonText = (amount: bigint, existentialDeposit: bigint, formatVara: (v: bigint) => string) =>
	claimable(amount, existentialDeposit) ? 'Claim' : `At ${formatVara(existentialDeposit)} VARA`

export const FAILED_LAUNCH_CLAIM_TEXT =
	'VARA from a launch that failed while its token was being created (the launch fee and any first buy). The launchpad holds it for you until you claim it.'
