/**
 * Risk statements shown wherever the app describes how a curve launch ends. One source so the
 * token page, the create flow, the FAQ and the terms say the same thing (audit M-11: the UI had
 * claimed the liquidity "cannot be pulled", that the admin "cannot withdraw" and that the
 * graduation fee was "a small listing fee").
 */
import { formatBps, type RaiseSplit } from './terms'

/** Defaults of the shipped deployment (devnet/src/deploy-mainnet.ts). Live figures come from the chain. */
export const DEFAULT_SPLIT: RaiseSplit = {
	tradeFeeBps: 100,
	graduationFeeBps: 1667,
	graduationCreatorShareBps: 5000,
	poolBps: 8233,
}

/**
 * What the launchpad admin can still do (audit C-03, H-03, M-06; owners' decision 2026-12-04):
 * pausing buys is immediate, every other change goes through `QueueChange` → 24 h →
 * `ApplyChange` (ADMIN_DELAY_BLOCKS, ADMIN_GRACE_BLOCKS), and the fee caps are MAX_FEE_BPS and
 * MAX_GRADUATION_FEE_BPS in service.rs.
 */
export const ADMIN_POWERS =
	'The launchpad contract has no function that pays a launch’s VARA to its admin. The admin can pause new buys on every launch at once (selling stays open). Every other change waits 24 hours in a public queue that anyone can read before it can take effect, and lapses if it is not applied within 14 days after that: adjusting gas budgets within bounds the contract enforces, changing the minimum trade and the launch limits, handing the admin role to another account, and setting the fees, raise target, graduation fee, the creator’s share of it, the graduation timeout, the launch fee, the anti-snipe settings and the treasury for launches created afterwards. The contract caps the trade fee at 3 % and the graduation fee at 25 % of the raise. A live launch keeps the fees, graduation terms, treasury, anti-snipe window and creator cap it was created with: no admin change touches them.'

/** Shown above the list of queued admin changes (`QueuedChanges`). */
export const QUEUED_CHANGES_INTRO =
	'The launchpad admin has queued these changes. Each waits 24 hours in public before it can take effect; the terms a live launch was created with do not change.'

/** The launch fee and the buy caps, for the terms (M-05, M-09). */
export const LAUNCH_FEE_AND_CAPS =
	'Every launch pays the launch fee shown on the launch screen, on top of any first buy. It goes to the protocol treasury, and a gas voucher never pays it. For the first blocks after a launch (the anti-snipe window) one buy may take only a capped share of the curve, and the creator’s own wallet may hold only a capped share of the curve until graduation; the launch screen shows the figures, and each launch keeps the ones it was created with.'

/** The RivrDEX admin key (audit C-02). */
export const POOL_RISK =
	'At graduation the LP tokens go to a burn address, so nobody can redeem them. That does not lock the pool: the RivrDEX admin key can move or freeze the liquidity of any RivrDEX pool, for example with MigrateAllLiquidity or by pausing the pair. That key belongs to RivrDEX, not to Tokenator, and on mainnet it is a single account.'

/** wVARA is the bridge token (audit H-04). */
export const WVARA_RISK =
	'Pools pair the token with wVARA, the Vara–Ethereum bridge token. The bridge operators can pause wVARA, which stops graduation and unwinding for every launch, and a faulty bridge mint would lower the value of the wVARA in every pool.'

/**
 * Holding up a graduation (audit H-01; owners' decision 17). A step that only ran out of gas is not
 * a failure (service.rs `graduate`), so paying gas every block delays a graduation without failing it.
 */
export const GRADUATION_DELAY_RISK =
	'Anyone can hold up a graduation by keeping it busy and paying gas for every block they do so. That only delays it: it does not fail the graduation or start an unwind, and graduation continues once they stop.'

/**
 * A RivrDEX pair that keeps a deposit (audit H-02; owners' decision 17): the launch becomes `Stuck`,
 * is unwindable after its graduation timeout, and `unwind_wrapped` takes the pool VARA back only if
 * RivrDEX returned it by then; otherwise it is written off and the exit opens with the escrow left.
 */
export const STUCK_POOL_RISK =
	'If a RivrDEX pool takes a launch’s VARA without issuing LP tokens, the launch is marked stuck. Once its graduation timeout has passed, anyone can unwind it, and holders redeem pro-rata, without a fee, from the VARA the contract still holds. The VARA the pool kept is not recovered unless RivrDEX returns it before the unwind.'

/**
 * No way out for VARA except the launch flows (audit P2A-06, P2C-17; owners' decision 18): the
 * launchpad pays only sellers, refunds, the creator, the launch's treasury and pending payouts.
 */
export const NO_WITHDRAWAL =
	'The contract has no withdrawal function. No admin can take a launch’s VARA, the contract’s reserve or VARA sent to it by mistake.'

/**
 * Amounts below the existential deposit and rounding (audit P2A-01, P2A-09, P2A-10, P2A-12; owners'
 * decision 18): `pay_or_park` parks a payout below the deposit per (launch, account), and
 * `claim_payout` / `claim_creator_fees` refuse it until it reaches the deposit (BelowExistentialDeposit).
 */
export const SMALL_AMOUNTS =
	'A payout smaller than Vara’s existential deposit cannot be sent to an account. The contract keeps it for that account and launch, and the account can claim it once such amounts add up to the deposit; a smaller remainder stays in the contract. Amounts are rounded to the smallest unit (planck), and what rounding leaves after every holder has exited stays in the contract.'

/**
 * Allowances on a curve token (audit P3-13). The transfer lock makes an approval given before
 * graduation look harmless, but the allowance stays and works once transfers open.
 */
export const ALLOWANCE_RISK =
	'An approval (allowance) you give on a curve token while it is locked, before graduation, cannot be used yet, but it stays in place: it becomes spendable by that spender as soon as the token lists on RivrDEX. Approve only spenders you trust.'

/** What the sell flow's approval covers: `use-launchpad` `sell` approves the launchpad for exactly the amount sold. */
export const sellApprovalText = (redeem = false) =>
	`${redeem ? 'Redeeming' : 'Selling'} takes two signatures: an approval that lets the launchpad take exactly the amount you ${redeem ? 'redeem' : 'sell'}, no more, then the ${redeem ? 'redemption' : 'sale'}.`

/** "16.67 % of the raise; after RivrDEX's pair creation fee, 50 % of it goes to the creator and the rest to the protocol treasury". */
export const graduationFeeText = (split: Pick<RaiseSplit, 'graduationFeeBps' | 'graduationCreatorShareBps'>) =>
	`${formatBps(split.graduationFeeBps)} of the raise; after RivrDEX’s pair creation fee, ${formatBps(split.graduationCreatorShareBps)} of it goes to the creator and the rest to the protocol treasury`

/** One sentence on where the raise goes once the curve sells out. */
export const raiseSplitText = (split: RaiseSplit) =>
	`Of the VARA raised, ${formatBps(split.tradeFeeBps)} is paid in trade fees on the way and ${formatBps(split.graduationFeeBps)} is the graduation fee (after RivrDEX’s pair creation fee, ${formatBps(split.graduationCreatorShareBps)} of it to the creator and the rest to the protocol treasury); the remaining ${formatBps(split.poolBps)} goes into the RivrDEX pool with the reserved tokens.`

/** Planck as VARA (12 decimals), at most four decimals, like `formatVara`; kept here so this module stays dependency-free. */
const varaAmount = (planck: bigint) => {
	const unit = BigInt(10) ** BigInt(12)
	const frac = (planck % unit).toString().padStart(12, '0').slice(0, 4).replace(/0+$/, '')
	return `${(planck / unit).toLocaleString('en-US')}${frac ? `.${frac}` : ''}`
}

/** The launch fee (audit M-05): what it is, where it goes, and that a voucher never pays it. */
export const launchFeeText = (fee: bigint) =>
	fee > BigInt(0)
		? `${varaAmount(fee)} VARA, paid from your wallet with the launch (even when gas is sponsored) to the protocol treasury, on top of any first buy`
		: 'none'

/** The gas-sponsorship row on the launch screen: a voucher pays gas only (M-05). */
export const sponsoredLaunchText =
	'gas only: the launch fee and any first buy come from your wallet, so it must hold them · one launch per wallet per day · your wallet asks for one extra signature to prove it is yours'

/** A graduation whose LP burn was deferred because RivrDEX had paused the pair's LP token (audit P3-04). */
export const LP_BURN_DEFERRED =
	'The LP burn is pending. RivrDEX had paused this pool’s LP token when the launch graduated, so graduation finished without the burn and the LP tokens are still held by the launchpad contract. Anyone can finish the burn once RivrDEX resumes the LP token: Tokenator’s keeper tries every hour, and the button below does it from your wallet for the cost of gas.'
