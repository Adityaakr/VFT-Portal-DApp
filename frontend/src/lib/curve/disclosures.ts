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

/** What the launchpad admin can still do (contracts/launchpad `set_*`; audit C-03, H-03). */
export const ADMIN_POWERS =
	'The launchpad contract has no function that pays a launch’s VARA to its admin. The admin can still pause new buys on every launch (selling stays open), adjust gas budgets within bounds the contract enforces, change the minimum trade and the launch limits, hand the admin role to another account, and set the fees, raise target, graduation fee, the creator’s share of it, the graduation timeout and the treasury for launches created afterwards. A live launch keeps the fees and graduation terms it was created with.'

/** The RivrDEX admin key (audit C-02). */
export const POOL_RISK =
	'At graduation the LP tokens go to a burn address, so nobody can redeem them. That does not lock the pool: the RivrDEX admin key can move or freeze the liquidity of any RivrDEX pool, for example with MigrateAllLiquidity or by pausing the pair. That key belongs to RivrDEX, not to Tokenator, and on mainnet it is a single account.'

/** wVARA is the bridge token (audit H-04). */
export const WVARA_RISK =
	'Pools pair the token with wVARA, the Vara–Ethereum bridge token. The bridge operators can pause wVARA, which stops graduation and unwinding for every launch, and a faulty bridge mint would lower the value of the wVARA in every pool.'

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
