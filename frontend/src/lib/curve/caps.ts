/**
 * The per-launch buy caps (audit 2026-12-03, M-09), as the launchpad applies them:
 * `check_buy_caps` for trades and the first-buy checks in `launch` (service.rs).
 *
 * - Anti-snipe: until block `snipe_until` (exclusive), each wallet may buy at most `snipe_max_tokens`
 *   in total (`SnipeBought` so far). `snipe_until` stops moving forward only while buys are not
 *   paused: `LaunchInfo` returns the end as of now (G3 N-4).
 * - Creator cap: the creator's own wallet may hold at most `creator_max_tokens` from the curve
 *   (`creator_bought` so far). Other wallets of the creator are not covered.
 *
 * `QuoteBuy` returns 0 for a buy above the anti-snipe cap and does not know the buyer, so it never
 * applies the creator cap or what the wallet already bought in the window: the trade panel works
 * them out here, on the launch's own curve.
 */
import { buyTokensOut, curveParamsFor, splitFee } from './math'
import type { LaunchpadTerms } from './terms'

const BPS = BigInt(10_000)
const ZERO = BigInt(0)
const ONE = BigInt(1)

type Num = number | string | bigint

export type CapError = 'SnipeLimit' | 'CreatorCap'

/** The curve state a buy moves along (fields of the on-chain `Launch`). */
export type CurveState = { virtual_vara: Num; virtual_tokens: Num; real_remaining: Num; fee_bps: Num }

export type CapLaunch = CurveState & {
	creator: string
	snipe_until: Num
	snipe_max_tokens: Num
	creator_max_tokens: Num
	creator_bought: Num
}

export type BuyCaps = {
	/**
	 * Set while the anti-snipe window is open at `headBlock`: `maxTokens` is what this wallet may
	 * still buy in the window, `bought` what it bought in it so far.
	 */
	snipe?: { maxTokens: bigint; until: number; blocksLeft: number; bought?: bigint }
	/** Set when the buyer is the launch's creator. */
	creator?: { maxTokens: bigint; bought: bigint; remaining: bigint }
}

/**
 * The caps that apply to `buyer` at `headBlock`; none while the head block is unknown.
 * `windowBought` is the buyer's `SnipeBought` (tokens bought in the window so far).
 */
export function buyCaps(l: CapLaunch, buyer: string | undefined, headBlock: number | undefined, windowBought?: bigint): BuyCaps {
	const caps: BuyCaps = {}
	const until = Number(l.snipe_until)
	if (headBlock !== undefined && headBlock < until) {
		const cap = BigInt(l.snipe_max_tokens)
		if (windowBought === undefined || windowBought === ZERO) {
			caps.snipe = { maxTokens: cap, until, blocksLeft: until - headBlock }
		} else {
			const left = cap > windowBought ? cap - windowBought : ZERO
			caps.snipe = { maxTokens: left, until, blocksLeft: until - headBlock, bought: windowBought }
		}
	}
	if (buyer && buyer.toLowerCase() === String(l.creator).toLowerCase()) {
		const maxTokens = BigInt(l.creator_max_tokens)
		const bought = BigInt(l.creator_bought)
		caps.creator = { maxTokens, bought, remaining: maxTokens > bought ? maxTokens - bought : ZERO }
	}
	return caps
}

/** `check_buy_caps`: why the contract would refuse a buy of `tokensOut`, if it would. */
export function buyCapError(caps: BuyCaps, tokensOut: bigint): CapError | undefined {
	if (caps.snipe && tokensOut > caps.snipe.maxTokens) return 'SnipeLimit'
	if (caps.creator && caps.creator.bought + tokensOut > caps.creator.maxTokens) return 'CreatorCap'
	return undefined
}

/** The tightest cap on one buy, and which one it is; undefined when no cap applies. */
export function bindingCap(caps: BuyCaps): { maxTokens: bigint; cap: CapError } | undefined {
	const snipe = caps.snipe ? { maxTokens: caps.snipe.maxTokens, cap: 'SnipeLimit' as const } : undefined
	const creator = caps.creator ? { maxTokens: caps.creator.remaining, cap: 'CreatorCap' as const } : undefined
	if (snipe && creator) return creator.maxTokens < snipe.maxTokens ? creator : snipe
	return snipe ?? creator
}

/** `plan_buy`'s tokens: the curve's answer for the net of `gross`, at most what is left on the curve. */
export function plannedTokensOut(l: CurveState, gross: bigint): bigint {
	const net = splitFee(gross, Number(l.fee_bps), 0).net
	const out = buyTokensOut(BigInt(l.virtual_vara), BigInt(l.virtual_tokens), net)
	const left = BigInt(l.real_remaining)
	return out < left ? out : left
}

/**
 * The most VARA one buy may spend and still take at most `maxTokens`; undefined when every buy
 * does (a buy that sells out the curve takes only what is left, and that is within the cap).
 */
export function maxGrossForTokens(l: CurveState, maxTokens: bigint): bigint | undefined {
	if (maxTokens >= BigInt(l.real_remaining)) return undefined
	const vs = BigInt(l.virtual_vara)
	const vt = BigInt(l.virtual_tokens)
	const room = vt - maxTokens - ONE
	if (room <= ZERO) return undefined
	// `vt * n / (vs + n) <= maxTokens` holds exactly for nets below ceil((max + 1) * vs / room).
	const limit = (maxTokens + ONE) * vs
	const netMax = (limit + room - ONE) / room - ONE
	return maxGrossWithNet(netMax, Number(l.fee_bps))
}

/** The largest gross whose fee split leaves a net of at most `netMax` (the net grows with the gross, by 0 or 1 a step). */
function maxGrossWithNet(netMax: bigint, feeBps: number): bigint {
	const keep = BPS - BigInt(feeBps)
	if (netMax < ZERO || keep <= ZERO) return ZERO
	const net = (gross: bigint) => splitFee(gross, feeBps, 0).net
	let gross = ((netMax + ONE) * BPS) / keep
	while (gross > ZERO && net(gross) > netMax) gross -= ONE
	while (net(gross + ONE) <= netMax) gross += ONE
	return gross
}

/** Share `bps` of `supply`, as the contract's `bps_of`. */
export const bpsOf = (supply: bigint, bps: number) => (supply * BigInt(bps)) / BPS

type FirstBuyTerms = Pick<
	LaunchpadTerms,
	| 'raiseTargetVara'
	| 'graduationFeeVara'
	| 'feeBps'
	| 'creatorFeeBps'
	| 'totalSupply'
	| 'curveSupply'
	| 'snipeWindowBlocks'
	| 'snipeMaxBuyBps'
	| 'creatorMaxBps'
>

/**
 * The caps on the creator's first buy, which `launch` checks against the config: it is always
 * inside the window (when there is one) and always the creator's. `until` is relative here.
 */
export function firstBuyCaps(t: FirstBuyTerms): BuyCaps {
	const caps: BuyCaps = { creator: { maxTokens: bpsOf(t.curveSupply, t.creatorMaxBps), bought: ZERO, remaining: bpsOf(t.curveSupply, t.creatorMaxBps) } }
	if (t.snipeWindowBlocks > 0) caps.snipe = { maxTokens: bpsOf(t.curveSupply, t.snipeMaxBuyBps), until: t.snipeWindowBlocks, blocksLeft: t.snipeWindowBlocks }
	return caps
}

/** The first buy's largest VARA amount within its caps; undefined when the caps never bind. */
export function firstBuyMaxGross(t: FirstBuyTerms): bigint | undefined {
	const params = curveParamsFor(t)
	const cap = bindingCap(firstBuyCaps(t))
	if (!params || !cap) return undefined
	return maxGrossForTokens(
		{ virtual_vara: params.v0, virtual_tokens: params.t0, real_remaining: t.curveSupply, fee_bps: t.feeBps },
		cap.maxTokens
	)
}

/** Seconds per block on Vara. */
export const BLOCK_SECONDS = 3

/** "about 45 min", "about 3 h", "about 2 days": a block count as rough wall time. */
export function approxDuration(blocks: number): string {
	const minutes = Math.max(1, Math.round((Math.max(0, blocks) * BLOCK_SECONDS) / 60))
	if (minutes < 120) return `about ${minutes} min`
	const hours = Math.round(minutes / 60)
	if (hours < 48) return `about ${hours} h`
	return `about ${Math.round(hours / 24)} days`
}

/** Why a buy over a cap is refused, with the most it may be. `tokens` and `vara` are formatted amounts. */
export function capText(cap: CapError, o: { tokens: string; symbol: string; vara?: string; blocksLeft?: number; first?: boolean }): string {
	const most = o.vara ? `: buy at most ${o.vara} VARA` : ''
	if (cap === 'SnipeLimit') {
		const ends = o.first ? 'during the first blocks after launch' : `until the anti-snipe window ends${o.blocksLeft !== undefined ? ` (${approxDuration(o.blocksLeft)})` : ''}`
		return o.first
			? `Each wallet may buy at most ${o.tokens} ${o.symbol} in total ${ends}${most}.`
			: `This wallet may buy at most ${o.tokens} ${o.symbol} more ${ends}${most}.`
	}
	return `As the creator, this wallet may take at most ${o.tokens} ${o.symbol} more from the curve${most}.`
}

/** The creator's wallet already holds its whole cap: it cannot buy before graduation. */
export const creatorCapReachedText = (tokens: string, symbol: string) =>
	`As the creator, this wallet already holds its cap of ${tokens} ${symbol} from the curve, so it cannot buy more before graduation. Selling stays open.`

/** When `QuoteBuy` answers 0 for an amount above the minimum: the window may be open on chain, or buys paused. */
export const ZERO_QUOTE_TEXT =
	'The launchpad quotes nothing for this buy right now: buys may be paused, or the amount is above the anti-snipe cap of one wallet in the first blocks after launch. Try a smaller amount or wait.'
