/**
 * The launchpad's curve math (contracts/launchpad/launchpad/app/src/curve.rs and `plan_buy` /
 * `curve_params_for` in service.rs), ported to bigint with the same integer rounding. A fresh
 * launch's curve is fully determined by the launchpad config, so the create flow can quote the
 * creator's first buy before the token exists and send a real `first_buy_min_tokens_out`
 * instead of 0 (audit M-06 / P2C-05).
 */
import type { LaunchpadTerms } from './terms'

const BPS = BigInt(10_000)
const ZERO = BigInt(0)
const ONE = BigInt(1)

export type FeeSplit = { net: bigint; fee: bigint; creator: bigint; protocol: bigint }

/** `split_fee`: fee is `fee_bps` of gross, the creator's part is `creator_bps` of gross (at most the fee). */
export function splitFee(gross: bigint, feeBps: number, creatorBps: number): FeeSplit {
	const fee = (gross * BigInt(feeBps)) / BPS
	const creatorRaw = (gross * BigInt(creatorBps)) / BPS
	const creator = creatorRaw < fee ? creatorRaw : fee
	return { net: gross - fee, fee, creator, protocol: fee - creator }
}

/** `gross_for_net`: smallest gross whose fee split leaves at least `net`. */
export function grossForNet(net: bigint, feeBps: number): bigint {
	const keep = BPS - BigInt(feeBps)
	const gross = (net * BPS) / keep
	return splitFee(gross, feeBps, 0).net >= net ? gross : gross + ONE
}

export type CurveParams = { v0: bigint; t0: bigint }

/** `derive_params`; null where the contract returns None. */
export function deriveParams(netRaise: bigint, poolVara: bigint, curveSupply: bigint, poolTokens: bigint): CurveParams | null {
	const denominator = poolVara * curveSupply - netRaise * poolTokens
	if (denominator <= ZERO) return null
	const a = (netRaise * curveSupply * poolTokens) / denominator
	if (a === ZERO) return null
	return { t0: curveSupply + a, v0: (netRaise * a) / curveSupply }
}

/** `buy_tokens_out`: `vt * dv / (vs + dv)`. */
export const buyTokensOut = (vs: bigint, vt: bigint, varaIn: bigint): bigint =>
	varaIn === ZERO ? ZERO : (vt * varaIn) / (vs + varaIn)

/** `buy_cost_for_tokens`: `ceil(vs * dt / (vt - dt))`. */
export function buyCostForTokens(vs: bigint, vt: bigint, tokensOut: bigint): bigint {
	if (tokensOut === ZERO) return ZERO
	const remaining = vt - tokensOut
	const numerator = vs * tokensOut
	const q = numerator / remaining
	return numerator % remaining === ZERO ? q : q + ONE
}

type CurveTerms = Pick<
	LaunchpadTerms,
	'raiseTargetVara' | 'graduationFeeVara' | 'feeBps' | 'creatorFeeBps' | 'totalSupply' | 'curveSupply'
>

/** `curve_params_for`: the curve every launch created under `t` starts on; null when the contract would panic. */
export function curveParamsFor(t: CurveTerms): (CurveParams & { poolVara: bigint; poolTokens: bigint }) | null {
	const net = splitFee(t.raiseTargetVara, t.feeBps, t.creatorFeeBps).net
	const poolVara = net - t.graduationFeeVara
	if (poolVara < ZERO) return null
	const poolTokens = t.totalSupply - t.curveSupply
	const params = deriveParams(net, poolVara, t.curveSupply, poolTokens)
	return params && { ...params, poolVara, poolTokens }
}

export type FirstBuyQuote = {
	/** Tokens the buyer receives (capped at the curve supply, like `plan_buy`). */
	tokensOut: bigint
	/** VARA actually spent and refunded (non-zero refund only when the first buy sells out the curve). */
	grossUsed: bigint
	refund: bigint
	completesCurve: boolean
}

/**
 * What a first buy of `gross` planck gets on a fresh launch under the config `t`: the contract's
 * `plan_buy` on a curve that starts at `curve_params_for(config)`. Null when no curve can be
 * derived from the config (the launch would fail anyway) or the buy yields nothing.
 */
export function quoteFirstBuy(t: CurveTerms, gross: bigint): FirstBuyQuote | null {
	const params = curveParamsFor(t)
	if (!params || gross <= ZERO) return null
	const split = splitFee(gross, t.feeBps, t.creatorFeeBps)
	const out = buyTokensOut(params.v0, params.t0, split.net)
	if (out === ZERO) return null
	if (out < t.curveSupply) return { tokensOut: out, grossUsed: gross, refund: ZERO, completesCurve: false }
	// Sell-out: capped at the curve supply, charged only for it, the rest refunded.
	const netNeeded = buyCostForTokens(params.v0, params.t0, t.curveSupply)
	const net = netNeeded < split.net ? netNeeded : split.net
	const grossNeeded = grossForNet(net, t.feeBps)
	const grossUsed = grossNeeded < gross ? grossNeeded : gross
	return { tokensOut: t.curveSupply, grossUsed, refund: gross - grossUsed, completesCurve: true }
}
