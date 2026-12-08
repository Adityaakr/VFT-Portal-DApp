/**
 * Launch terms as the UI shows them: the launchpad's current config (what a new launch gets) and
 * the terms each launch froze at creation. Pure functions, unit tested in test/curve-terms.test.ts.
 */

const BPS = BigInt(10_000)
const ZERO = BigInt(0)

/** The parts of the launchpad's on-chain `Config` the UI uses, as plain numbers and bigints. */
export type LaunchpadTerms = {
	raiseTargetVara: bigint
	graduationFeeVara: bigint
	pairCreationFeeVara: bigint
	feeBps: number
	creatorFeeBps: number
	graduationCreatorShareBps: number
	minTradeVara: bigint
	totalSupply: bigint
	curveSupply: bigint
	decimals: number
	graduationTimeoutBlocks: number
	treasury: string
	/** VARA `Launch` must carry on top of any first buy; it goes to the treasury (audit M-05). */
	launchFeeVara: bigint
	/** Anti-snipe window in blocks (0: off) and the most one wallet may buy during it in total, in bps of the curve (M-09, G3 N-4). */
	snipeWindowBlocks: number
	snipeMaxBuyBps: number
	/** Most the creator's own wallet may hold from the curve, in bps of the curve (M-09). */
	creatorMaxBps: number
	/**
	 * Graduation terms a new launch freezes (OD-3, OD-4; G3-FE-04): blocks after it sells out
	 * before a launch whose pool is not deposited may be unwound, and blocks a `Stuck` launch
	 * waits for RivrDEX before it may be unwound.
	 */
	listingDeadlineBlocks: number
	stuckTimeoutBlocks: number
	/** Wait for a RivrDEX pair to settle a deposit; frozen per launch like the others (G3 N-6). */
	pairSettleBlocks: number
}

type Num = number | string | bigint
type RawConfig = {
	raise_target_vara: Num
	graduation_fee_vara: Num
	pair_creation_fee_vara: Num
	fee_bps: Num
	creator_fee_bps: Num
	graduation_creator_share_bps: Num
	min_trade_vara: Num
	total_supply: Num
	curve_supply: Num
	token_decimals: Num
	graduation_timeout_blocks: Num
	addrs: { treasury: string }
	launch_fee_vara: Num
	snipe_window_blocks: Num
	snipe_max_buy_bps: Num
	creator_max_bps: Num
	graduation: { listing_deadline_blocks: Num; stuck_timeout_blocks: Num; pair_settle_blocks: Num }
}

/** Normalises the sails-js `Config` (numbers arrive as number | string | bigint). */
export function parseLaunchpadConfig(cfg: RawConfig): LaunchpadTerms {
	return {
		raiseTargetVara: BigInt(cfg.raise_target_vara),
		graduationFeeVara: BigInt(cfg.graduation_fee_vara),
		pairCreationFeeVara: BigInt(cfg.pair_creation_fee_vara),
		feeBps: Number(cfg.fee_bps),
		creatorFeeBps: Number(cfg.creator_fee_bps),
		graduationCreatorShareBps: Number(cfg.graduation_creator_share_bps),
		minTradeVara: BigInt(cfg.min_trade_vara),
		totalSupply: BigInt(cfg.total_supply),
		curveSupply: BigInt(cfg.curve_supply),
		decimals: Number(cfg.token_decimals),
		graduationTimeoutBlocks: Number(cfg.graduation_timeout_blocks),
		treasury: String(cfg.addrs.treasury).toLowerCase(),
		launchFeeVara: BigInt(cfg.launch_fee_vara),
		snipeWindowBlocks: Number(cfg.snipe_window_blocks),
		snipeMaxBuyBps: Number(cfg.snipe_max_buy_bps),
		creatorMaxBps: Number(cfg.creator_max_bps),
		listingDeadlineBlocks: Number(cfg.graduation.listing_deadline_blocks),
		stuckTimeoutBlocks: Number(cfg.graduation.stuck_timeout_blocks),
		pairSettleBlocks: Number(cfg.graduation.pair_settle_blocks),
	}
}

/**
 * What a `Launch` message carries (audit M-05): the launch fee, then the first buy. The contract
 * books the fee to the treasury and buys with the rest, so the first buy is `value - fee`. A
 * gas voucher pays only gas: the fee always comes from the creator's wallet.
 */
export const launchPayment = (t: Pick<LaunchpadTerms, 'launchFeeVara'>, firstBuy: bigint) => ({
	fee: t.launchFeeVara,
	firstBuy,
	value: t.launchFeeVara + firstBuy,
})

/** `part / whole` in basis points, rounded to the nearest; 0 when `whole` is 0. */
export const shareBps = (part: bigint, whole: bigint): number =>
	whole > ZERO ? Number((part * BPS * BigInt(2) + whole) / (whole * BigInt(2))) : 0

/** "16.67 %", "1 %", "0.5 %": basis points as a percentage, at most two decimals, no trailing zeros. */
export const formatBps = (bps: number): string => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')} %`

/** How a raise is split once the curve sells out. All shares are of the gross raise. */
export type RaiseSplit = {
	/** Trading fees paid on the way up (creator plus protocol). */
	tradeFeeBps: number
	/** The graduation fee: kept out of the pool, split between creator and protocol treasury. */
	graduationFeeBps: number
	/** Share of the graduation fee paid to the creator. */
	graduationCreatorShareBps: number
	/** What reaches the RivrDEX pool (before the pair creation fee, which RivrDEX keeps). */
	poolBps: number
}

/** Split of the gross raise under the launchpad's current config (what a new launch would get). */
export function raiseSplit(t: Pick<LaunchpadTerms, 'raiseTargetVara' | 'graduationFeeVara' | 'feeBps' | 'graduationCreatorShareBps'>): RaiseSplit {
	const graduationFeeBps = shareBps(t.graduationFeeVara, t.raiseTargetVara)
	return {
		tradeFeeBps: t.feeBps,
		graduationFeeBps,
		graduationCreatorShareBps: t.graduationCreatorShareBps,
		poolBps: Math.max(0, 10_000 - t.feeBps - graduationFeeBps),
	}
}

/** The terms a launch froze at creation (fields of the on-chain `Launch`). */
export type FrozenLaunchTerms = {
	fee_bps: Num
	creator_fee_bps: Num
	graduation_creator_share_bps: Num
	graduation_fee: Num
	pool_vara: Num
	graduation_timeout_blocks: Num
	launch_fee: Num
	/** Frozen at creation as well; compared after a launch when present (re-check RCF-03). */
	addrs?: { treasury: string }
	created_at?: Num
	snipe_until?: Num
	/** The window's frozen length; `snipe_until` moves while buys are paused (G3 N-4). */
	snipe_window_blocks?: Num
	snipe_max_tokens?: Num
	creator_max_tokens?: Num
	listing_deadline_blocks?: Num
	stuck_timeout_blocks?: Num
	pair_settle_blocks?: Num
}

/**
 * Split of a live launch's raise from its own frozen terms. The launch stores the pool target
 * and the graduation fee; their sum is the raise net of trading fees, so the gross raise is
 * `net / (1 - fee)`, rounded up like the contract's `gross_for_net`.
 */
export function launchRaiseSplit(l: FrozenLaunchTerms): RaiseSplit & { raiseTargetVara: bigint; graduationFeeVara: bigint } {
	const feeBps = Number(l.fee_bps)
	const graduationFeeVara = BigInt(l.graduation_fee)
	const net = BigInt(l.pool_vara) + graduationFeeVara
	const keep = BPS - BigInt(feeBps)
	const raiseTargetVara = keep > ZERO ? (net * BPS + keep - BigInt(1)) / keep : net
	return {
		...raiseSplit({ raiseTargetVara, graduationFeeVara, feeBps, graduationCreatorShareBps: Number(l.graduation_creator_share_bps) }),
		raiseTargetVara,
		graduationFeeVara,
	}
}

/** Fields of the current config that a new launch freezes; a change between review and signing aborts the launch. */
export const termsKey = (t: LaunchpadTerms) =>
	[
		t.raiseTargetVara,
		t.graduationFeeVara,
		t.pairCreationFeeVara,
		t.feeBps,
		t.creatorFeeBps,
		t.graduationCreatorShareBps,
		t.totalSupply,
		t.curveSupply,
		t.decimals,
		t.graduationTimeoutBlocks,
		t.treasury,
		t.launchFeeVara,
		t.snipeWindowBlocks,
		t.snipeMaxBuyBps,
		t.creatorMaxBps,
		t.listingDeadlineBlocks,
		t.stuckTimeoutBlocks,
		t.pairSettleBlocks,
	].join('|')

/** `supply * bps / 10 000`, rounded down like the contract's `bps_of`. */
const bpsOf = (supply: bigint, bps: number) => (supply * BigInt(bps)) / BPS

/**
 * The pool target a launch freezes from these terms, as the contract's `curve_params_for` does:
 * the raise target net of the trade fee, less the graduation fee.
 */
export const poolVaraFor = (t: Pick<LaunchpadTerms, 'raiseTargetVara' | 'feeBps' | 'graduationFeeVara'>) => {
	const net = t.raiseTargetVara - (t.raiseTargetVara * BigInt(t.feeBps)) / BPS
	return net > t.graduationFeeVara ? net - t.graduationFeeVara : ZERO
}

/**
 * Differences between the terms a user reviewed and the ones a launch actually froze: every
 * frozen term, not only the fees (re-check RCF-03). Call it right after the launch, while the
 * launch is still trading (`pool_vara` is reset at sell-out).
 */
export function frozenTermsMismatch(reviewed: LaunchpadTerms, launch: FrozenLaunchTerms): string[] {
	const out: string[] = []
	if (Number(launch.fee_bps) !== reviewed.feeBps) out.push(`trade fee ${formatBps(Number(launch.fee_bps))}`)
	if (Number(launch.creator_fee_bps) !== reviewed.creatorFeeBps)
		out.push(`creator fee ${formatBps(Number(launch.creator_fee_bps))}`)
	if (BigInt(launch.graduation_fee) !== reviewed.graduationFeeVara) out.push('graduation fee')
	if (Number(launch.graduation_creator_share_bps) !== reviewed.graduationCreatorShareBps)
		out.push(`creator share of the graduation fee ${formatBps(Number(launch.graduation_creator_share_bps))}`)
	if (Number(launch.graduation_timeout_blocks) !== reviewed.graduationTimeoutBlocks) out.push('graduation timeout')
	if (BigInt(launch.launch_fee) !== reviewed.launchFeeVara) out.push('launch fee')
	if (BigInt(launch.pool_vara) !== poolVaraFor(reviewed)) out.push('raise target')
	if (launch.addrs && String(launch.addrs.treasury).toLowerCase() !== reviewed.treasury) out.push('treasury')
	// The frozen length: `snipe_until` is the window's end as of now, later by any pause (G3 N-4).
	if (launch.snipe_window_blocks !== undefined) {
		if (Number(launch.snipe_window_blocks) !== reviewed.snipeWindowBlocks) out.push('anti-snipe window')
	} else if (launch.snipe_until !== undefined && launch.created_at !== undefined && Number(launch.snipe_until) - Number(launch.created_at) !== reviewed.snipeWindowBlocks)
		out.push('anti-snipe window')
	if (launch.snipe_max_tokens !== undefined && BigInt(launch.snipe_max_tokens) !== bpsOf(reviewed.curveSupply, reviewed.snipeMaxBuyBps))
		out.push('anti-snipe cap per wallet')
	if (launch.creator_max_tokens !== undefined && BigInt(launch.creator_max_tokens) !== bpsOf(reviewed.curveSupply, reviewed.creatorMaxBps))
		out.push('creator cap')
	if (launch.listing_deadline_blocks !== undefined && Number(launch.listing_deadline_blocks) !== reviewed.listingDeadlineBlocks)
		out.push('listing deadline')
	if (launch.stuck_timeout_blocks !== undefined && Number(launch.stuck_timeout_blocks) !== reviewed.stuckTimeoutBlocks)
		out.push('stuck timeout')
	if (launch.pair_settle_blocks !== undefined && Number(launch.pair_settle_blocks) !== reviewed.pairSettleBlocks)
		out.push('pair settle wait')
	return out
}
