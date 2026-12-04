import { describe, expect, it } from 'vitest'

import { minOutWithSlippage } from '@/lib/curve'
import { buyCostForTokens, buyTokensOut, curveParamsFor, deriveParams, grossForNet, quoteFirstBuy, splitFee } from '@/lib/curve/math'

const E18 = BigInt(10) ** BigInt(18)
const VARA = BigInt(10) ** BigInt(12)
const M = BigInt(1_000_000)
const tokens = (millions: number) => BigInt(millions) * M * E18
const vara = (whole: number) => BigInt(whole) * VARA
const abs = (x: bigint) => (x < BigInt(0) ? -x : x)

// The same vectors as contracts/launchpad/launchpad/app/src/curve.rs `mod tests`.
describe('curve math matches the contract', () => {
	const p = deriveParams(vara(594), vara(592), tokens(800), tokens(200))!

	it('derive_params matches the plan numbers', () => {
		const aMillions = (p.t0 - tokens(800)) / E18 / M
		expect(aMillions >= BigInt(267) && aMillions <= BigInt(268)).toBe(true)
		const v0 = p.v0 / VARA
		expect(v0 >= BigInt(198) && v0 <= BigInt(199)).toBe(true)
	})

	it('selling out the curve raises the net target', () => {
		expect(abs(buyCostForTokens(p.v0, p.t0, tokens(800)) - vara(594)) < vara(1)).toBe(true)
	})

	it('buy cost inverts tokens out', () => {
		const out = buyTokensOut(p.v0, p.t0, vara(37))
		const cost = buyCostForTokens(p.v0, p.t0, out)
		expect(cost <= vara(37)).toBe(true)
		expect(buyTokensOut(p.v0, p.t0, cost) >= out).toBe(true)
	})

	it('fee split is exact and gross_for_net leaves at least the net', () => {
		expect(splitFee(BigInt(10_000) * VARA, 100, 50)).toEqual({
			net: BigInt(9_900) * VARA,
			fee: BigInt(100) * VARA,
			creator: BigInt(50) * VARA,
			protocol: BigInt(50) * VARA,
		})
		for (const net of [BigInt(1), BigInt(99), vara(594), BigInt(123_456_789)]) {
			const g = grossForNet(net, 100)
			expect(splitFee(g, 100, 0).net >= net).toBe(true)
			expect(g <= (net * BigInt(10_000)) / BigInt(9_900) + BigInt(1)).toBe(true)
		}
	})

	it('refuses a config whose pool opens below the curve average, like derive_params', () => {
		expect(deriveParams(vara(594), vara(100), tokens(800), tokens(200))).toBeNull()
	})
})

describe('M-06: the first buy is quoted from the config, never sent with min-out 0', () => {
	// The shipped mainnet config (devnet/src/deploy-mainnet.ts).
	const raise = BigInt(1_414_000) * VARA
	const cfg = {
		raiseTargetVara: raise,
		graduationFeeVara: raise / BigInt(6),
		feeBps: 100,
		creatorFeeBps: 50,
		totalSupply: tokens(1000),
		curveSupply: tokens(800),
	}

	it('quotes what plan_buy gives on a fresh curve', () => {
		const params = curveParamsFor(cfg)!
		const q = quoteFirstBuy(cfg, vara(100))!
		expect(q.tokensOut).toBe(buyTokensOut(params.v0, params.t0, splitFee(vara(100), 100, 50).net))
		expect(q.tokensOut > BigInt(0)).toBe(true)
		expect(q.refund).toBe(BigInt(0))
		expect(q.completesCurve).toBe(false)
	})

	it('caps a first buy that sells out the curve and refunds the rest', () => {
		const q = quoteFirstBuy(cfg, raise * BigInt(2))!
		expect(q.completesCurve).toBe(true)
		expect(q.tokensOut).toBe(cfg.curveSupply)
		expect(q.grossUsed + q.refund).toBe(raise * BigInt(2))
		// Selling the whole curve costs the raise target, up to integer rounding.
		expect(abs(q.grossUsed - raise) < vara(2)).toBe(true)
	})

	it('a slippage-reduced minimum is positive and below the quote', () => {
		const q = quoteFirstBuy(cfg, vara(10))!
		const min = minOutWithSlippage(q.tokensOut, 100)
		expect(min > BigInt(0)).toBe(true)
		expect(min < q.tokensOut).toBe(true)
	})

	it('the minimum is above what the buy gets once the curve is repriced, so the contract refuses it', () => {
		const q = quoteFirstBuy(cfg, vara(1000))!
		const min = minOutWithSlippage(q.tokensOut, 100)
		const repriced = { ...cfg, raiseTargetVara: raise * BigInt(2), graduationFeeVara: (raise * BigInt(2)) / BigInt(6) }
		expect(quoteFirstBuy(repriced, vara(1000))!.tokensOut < min).toBe(true)
		// With min-out 0 (the audited behaviour) the same buy would have gone through.
		expect(quoteFirstBuy(repriced, vara(1000))!.tokensOut >= BigInt(0)).toBe(true)
	})

	it('gives no quote when the config cannot make a curve', () => {
		expect(quoteFirstBuy({ ...cfg, graduationFeeVara: raise }, vara(10))).toBeNull()
		expect(quoteFirstBuy(cfg, BigInt(0))).toBeNull()
	})
})

describe('M-06: the create flow sends the quoted minimum', () => {
	it('confirm.tsx passes a slippage-bounded quote, not a literal 0, as first_buy_min_tokens_out', async () => {
		const { readFileSync } = await import('node:fs')
		const src = readFileSync(`${__dirname}/../src/components/sections/tokens/create-token/confirm.tsx`, 'utf8')
		expect(src).not.toMatch(/value,\s*BigInt\(0\),/)
		expect(src).toMatch(/minOutWithSlippage\(quote\.tokensOut, slippageBps\)/)
		expect(src).toMatch(/value,\s*minTokensOut,/)
	})
})
