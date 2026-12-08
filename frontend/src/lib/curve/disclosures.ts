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
	'The launchpad contract has no function that pays a launch’s VARA to its admin. The admin can pause new buys on every launch at once (selling stays open). Every other change waits 24 hours in a public queue that anyone can read before it can take effect, and can then be applied at any moment in the next 14 days, after which it lapses: so watch the whole queue, not only new entries. Such changes are: adjusting gas budgets within bounds the contract enforces and changing the minimum trade and the launch limits, which reach live launches too; handing the admin role to another account, which also needs that account to accept; and setting the fees, raise target, graduation fee, the creator’s share of it, the graduation timeout, the listing deadline, the stuck timeout, the wait before an unclear RivrDEX deposit is settled, the launch fee, the anti-snipe settings and the treasury for launches created afterwards. The contract caps the trade fee at 3 % and the graduation fee at 25 % of the raise. A live launch keeps the fees, graduation terms, treasury, anti-snipe window and creator cap it was created with: no admin change touches them.'

/** Shown above the list of queued admin changes (`QueuedChanges`). */
export const QUEUED_CHANGES_INTRO =
	'The launchpad admin has queued these changes. Each waits 24 hours in public and can then be applied at any moment for 14 days. Gas budgets and limits apply to every launch, live ones included; the fees and terms a live launch was created with do not change.'

/** The launch fee and the buy caps, for the terms (M-05, M-09). */
export const LAUNCH_FEE_AND_CAPS =
	'Every launch pays the launch fee shown on the launch screen, on top of any first buy, and a gas voucher never pays it. Its first part, up to Vara’s existential deposit (1 VARA), refills the contract’s operating reserve, which pays for creating each token; the rest goes to the protocol treasury. For the first blocks after a launch (the anti-snipe window) each wallet may buy only a capped share of the curve in total; while buys are paused the window’s clock stops, and no new launch is accepted (a launch sent just before the pause may still be created, with its first buy refunded). The creator’s own wallet may hold only a capped share of the curve until graduation. The caps bind wallets, not people: other wallets of the creator, or of anyone, are not covered. The launch screen shows the figures, and each launch keeps the ones it was created with.'

/** The RivrDEX admin key (audit C-02). */
export const POOL_RISK =
	'At graduation the LP tokens go to a burn address, so nobody can redeem them. That does not lock the pool: the RivrDEX admin key can move or freeze the liquidity of any RivrDEX pool, for example with MigrateAllLiquidity or by pausing the pair. That key belongs to RivrDEX, not to Tokenator, and on mainnet it is a single account.'

/** wVARA is the bridge token (audit H-04). */
export const WVARA_RISK =
	'Pools pair the token with wVARA, the Vara–Ethereum bridge token. The bridge operators can pause wVARA, which stops graduation and unwinding for every launch, and a faulty bridge mint would lower the value of the wVARA in every pool.'

/**
 * Holding up a graduation (audit H-01; owners' decision 17). A step that only ran out of gas is not
 * a failure (service.rs `graduate`), so paying gas every block delays a graduation without failing it.
 * The listing deadline is the launch's frozen `listing_deadline_blocks` from `ready_at` (OD-3); what
 * an unwind leaves to redeem is the escrow: the raise less the trade fees already paid out and the
 * pair creation fee if this launch created its pair (service.rs `step_find_pair`), not the whole
 * raise (G3-FE-07, RCF-09). Each `Graduate` refused while a call that could not finish held the
 * launch moves the deadline by the blocks since the previous refusal, at most
 * `CONTEST_GAP_CAP_BLOCKS` (1,200, about an hour; `listing_extension`, G3 N-5, G5-A1): refusing
 * every call keeps the deadline away while it lasts, also while the pool is kept busy, and a call
 * left alone lets graduation go on. Keeping the RivrDEX pool busy until the deadline, with no
 * refusals, still ends in an unwind (RCA-01). v5 said holding the launch moved the deadline "by
 * as much" as it was held: one block per refusal, so refusing only the keeper's hourly call ran
 * the launch into its deadline (G5-A1).
 */
export const GRADUATION_DELAY_RISK =
	'Anyone can hold up a graduation by keeping it, or the RivrDEX pool it deposits into, busy, and paying gas for every attempt they block. That delays this launch only: it does not fail the graduation and other launches go on. If they stop, graduation continues. While they hold the launch itself, each graduation call refused for it moves the launch’s listing deadline later by the time since the previous refusal, up to about an hour each time: blocking every call keeps the deadline away for as long as they pay, and a call they do not block lets graduation go on. Such refusals keep the deadline away even while the RivrDEX pool is kept busy, so whoever pays for them can also delay an unwind for as long as they pay. If the RivrDEX pool is kept busy until the launch’s listing deadline (7 days after it sold out with the default settings, later by any such refusals; the launch screen and the token page show each launch’s own) and the pool has not reached RivrDEX by then, the launch can no longer list: from then on anyone can unwind it, and holders redeem pro-rata, without a fee, the VARA the launch still holds: what the curve raised, less the trade fees already paid and, if the launch had created its RivrDEX pair, RivrDEX’s pair creation fee.'

/**
 * A RivrDEX pair that keeps a deposit (audit H-02; owners' decision 17): the launch becomes `Stuck`,
 * is unwindable after its graduation timeout, and `unwind_wrapped` takes the pool VARA back only if
 * RivrDEX returned it by then; otherwise it is written off and the exit opens with the escrow left.
 * `reclaim_pool` books what left the launch's own pair (G3 N-3) or the surplus above every other
 * written-off pool (G5-A2, v6).
 */
export const STUCK_POOL_RISK =
	'If a RivrDEX pool takes a launch’s VARA without issuing LP tokens, the launch is marked stuck. Tokenator’s keeper does not unwind a stuck launch: the team asks RivrDEX to return the VARA first. Once its stuck timeout has passed (7 days with the default settings), anyone can unwind it, and holders then redeem pro-rata, without a fee, only the VARA the contract still holds: with the default terms about a sixth of the raise. The contract records the VARA the pool kept; if RivrDEX returns it later, anyone can book it back to that launch, and every holder, including those who already redeemed, can claim a pro-rata share of it. A launch is booked only what left its own RivrDEX pool after the pool kept it, or VARA the contract holds beyond its books and beyond what every other stuck launch’s pool kept, so another launch’s VARA is not booked to it; but if RivrDEX’s admin sends one stuck launch’s VARA elsewhere and returns another’s, the contract cannot tell them apart, and whichever is booked first may take the other’s.'

/**
 * No way out for VARA except the launch flows (audit P2A-06, P2C-17; owners' decision 18): the
 * launchpad pays only sellers, refunds, the creator, the launch's treasury and pending payouts.
 */
export const NO_WITHDRAWAL =
	'The contract has no withdrawal function. No admin can take a launch’s VARA, the contract’s reserve or VARA sent to it by mistake.'

/**
 * Amounts below the existential deposit and rounding (audit P2A-01, P2A-09, P2A-10, P2A-12; owners'
 * decision 18): `pay_or_park` parks a trade or refund payout below the deposit per (launch,
 * account), `claim_payout` refuses it until it reaches the deposit and `ClaimAllPayouts` sums
 * those across launches; `claim_creator_fees` and `claim_reclaimed` refuse below the deposit per
 * launch and park nothing (BelowExistentialDeposit). v5 said every payout below the deposit adds
 * up across launches (G5-FE-03).
 */
export const SMALL_AMOUNTS =
	'A payout smaller than Vara’s existential deposit cannot be sent to an account. A sell that would pay less than the deposit is refused unless it sells the whole balance; such a payout, and any other trade or refund payout below the deposit, is kept for that account, which can claim what is kept for it, across all launches at once, once it adds up to the deposit; a smaller remainder stays in the contract. A creator’s fees and a holder’s share of a returned pool are claimed per launch, and only once they reach the deposit; below it they stay in the contract. Amounts are rounded to the smallest unit (planck), and what rounding leaves after every holder has exited stays in the contract.'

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
		? `${varaAmount(fee)} VARA, paid from your wallet with the launch (even when gas is sponsored), on top of any first buy: up to 1 VARA refills the contract’s operating reserve and the rest goes to the protocol treasury`
		: 'none'

/** The gas-sponsorship row on the launch screen: a voucher pays gas only (M-05). */
export const sponsoredLaunchText =
	'gas only: the launch fee and any first buy come from your wallet, so it must hold them · one launch per wallet per day · your wallet asks for one extra signature to prove it is yours'

/** A graduation whose LP burn was deferred because RivrDEX had paused the pair's LP token (audit P3-04). */
export const LP_BURN_DEFERRED =
	'The LP burn is pending. The LP tokens could not be sent to the burn address when the launch graduated (the RivrDEX pool was busy, or its LP token paused), so graduation finished without the burn and the LP tokens are still held by the launchpad contract, which can only send them to the burn address. Anyone can finish the burn: Tokenator’s keeper tries every hour, and the button below does it from your wallet for the cost of gas.'

/**
 * What unwinding a stuck launch does, at the button that does it (audit re-check RCF-01): the
 * pool the RivrDEX pair kept is written off for now, and holders redeem only what the launch
 * still holds. `escrow` and `pool_vara` are the launch's own fields.
 */
export function stuckUnwindText(launch: {
	escrow: bigint | number | string
	pool_vara: bigint | number | string
	/** What is still off the books after any `Reclaim` (absent in older clients: the whole pool). */
	pool_written_off?: bigint | number | string
}): string {
	const left = BigInt(launch.escrow)
	const kept = launch.pool_written_off === undefined ? BigInt(launch.pool_vara) : BigInt(launch.pool_written_off)
	// Booked back in full by `Reclaim`: `unwind_allowed` opens at once and nothing is written off.
	if (launch.pool_written_off !== undefined && kept === BigInt(0))
		return `RivrDEX’s pool VARA has been booked back to this launch in full. Unwinding writes nothing off: holders then redeem pro-rata, without a fee, the ${varaAmount(left)} VARA this launch holds.`
	const total = left + kept
	const share = total > BigInt(0) ? formatBps(Number((left * BigInt(10_000)) / total)) : '0 %'
	return `Unwinding writes off the ${varaAmount(kept)} VARA the RivrDEX pool kept, for now: holders then redeem pro-rata only the ${varaAmount(left)} VARA this launch still holds, about ${share} of what reached the contract. If RivrDEX returns the kept VARA later, anyone can book it back to this launch, and every holder, including those who already redeemed, can claim a share of it.`
}

/** Blocks as an approximate duration at Vara's 3-second blocks ("7 days", "24 hours"). */
const blocksAsTime = (blocks: number) => {
	const hours = (blocks * 3) / 3600
	if (hours >= 48 && Number.isInteger(hours / 24)) return `${hours / 24} days`
	if (hours >= 1) return `${Number(hours.toFixed(1))} hours`
	return `${Math.round((blocks * 3) / 60)} minutes`
}

/**
 * The graduation terms a new launch freezes, for the launch screen and the token page (G3-FE-04):
 * the graduation timeout, the listing deadline (OD-3) and the stuck timeout (OD-4), each as the
 * contract counts it (`Launch::unwind_allowed`).
 */
export const graduationTermsText = (t: { graduationTimeoutBlocks: number; listingDeadlineBlocks: number; stuckTimeoutBlocks: number }) =>
	`if a graduation step fails before the pool reaches RivrDEX, anyone can unwind ${t.graduationTimeoutBlocks.toLocaleString('en-US')} blocks (about ${blocksAsTime(t.graduationTimeoutBlocks)}) after the first failure · if the pool has not reached RivrDEX ${t.listingDeadlineBlocks.toLocaleString('en-US')} blocks (about ${blocksAsTime(t.listingDeadlineBlocks)}) after the curve sold out, later while graduation calls are refused because another call holds the launch (each refusal adds the time since the previous one, up to about an hour), it is no longer listed and anyone can unwind · if the RivrDEX pair keeps the pool, anyone can unwind ${t.stuckTimeoutBlocks.toLocaleString('en-US')} blocks (about ${blocksAsTime(t.stuckTimeoutBlocks)}) after that, or at once if the pool has been booked back in full`

/**
 * `Reclaim` at the button that sends it (G3-FE-03, RCF-01): what it does and that it changes
 * nothing when RivrDEX has not returned the pool. `pool_written_off` is the launch's own field.
 */
export const reclaimText = (writtenOff: bigint, aborted: boolean) =>
	`The RivrDEX pair kept ${varaAmount(writtenOff)} VARA of this launch’s pool. If RivrDEX has sent it back to the launchpad, anyone can book it to this launch for the cost of gas: ${
		aborted
			? 'it is then shared pro-rata by every token sold when the launch was unwound. A holder claims its share on this page once it has redeemed its tokens; one that already redeemed can claim at once.'
			: 'it goes back into what holders redeem once the launch is unwound.'
	} If nothing has come back yet, the call books nothing and changes nothing.`

/** The alert after `Reclaim` booked `booked` VARA (formatted); a share follows the tokens redeemed (G5-FE-04). */
export const reclaimBookedText = (booked: string, aborted: boolean) =>
	aborted
		? `Booked ${booked} VARA of returned pool to this launch. Each holder can claim its share on this page once it has redeemed its tokens.`
		: `Booked ${booked} VARA of returned pool to this launch. Holders redeem it once the launch is unwound.`

/**
 * The trade panel's line on a Stuck launch (G5-FE-02): the contract lets it be unwound at once
 * when no pool is written off any more, otherwise after the stuck timeout (`unwind_allowed`).
 */
export const stuckBlockerText = (writtenOff: bigint, allowedNow: boolean) =>
	!allowedNow
		? 'Graduation stuck: unwindable after the stuck timeout'
		: writtenOff === BigInt(0)
			? 'Graduation stuck: its pool was booked back in full, so it can be unwound now'
			: 'Graduation stuck: its stuck timeout has passed, so it can be unwound now'

/** The claim row of a holder's share of reclaimed VARA (`ClaimReclaimed`). */
export const RECLAIMED_SHARE_LABEL = 'Your share of the returned pool VARA'

/** The banner of a stuck launch (re-check RCF-01). */
export const STUCK_BANNER =
	'Graduation is stuck: the RivrDEX pair kept the pool VARA without creating the pool. Trading is closed. Tokenator’s keeper does not unwind a stuck launch; the team asks RivrDEX to return the VARA. Once the stuck timeout has passed, or at once when all of its pool has been booked back, anyone can unwind it from the trade panel: read what that writes off before you do.'
