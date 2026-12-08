import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import {
	approxDuration,
	bindingCap,
	bpsOf,
	buyCapError,
	buyCaps,
	capText,
	firstBuyCaps,
	firstBuyMaxGross,
	maxGrossForTokens,
	plannedTokensOut,
} from '@/lib/curve/caps'
import { CONTRACT_ERRORS, explainContractError } from '@/lib/curve/errors'
import { curveParamsFor, quoteFirstBuy } from '@/lib/curve/math'
import { makeLaunch } from './fixtures/launch'

const E18 = BigInt(10) ** BigInt(18)
const VARA = BigInt(10) ** BigInt(12)
const M = BigInt(1_000_000)
const tokens = (millions: number) => BigInt(millions) * M * E18
const src = (file: string) => readFileSync(`${__dirname}/../src/${file}`, 'utf8')

const CREATOR = `0x${'2'.repeat(64)}` as const
const OTHER = `0x${'9'.repeat(64)}`

// A launch 20 blocks into its life: window until block 120, 1 % of the curve per buy, creator cap 10 %.
const launch = makeLaunch({
	creator: CREATOR,
	snipe_until: 120,
	snipe_max_tokens: tokens(8),
	creator_max_tokens: tokens(80),
	creator_bought: tokens(30),
})

describe('M-09: the trade panel knows the anti-snipe cap and the creator cap', () => {
	it('applies the window until snipe_until (exclusive) and the creator cap only to the creator’s wallet', () => {
		expect(buyCaps(launch, OTHER, 100)).toEqual({ snipe: { maxTokens: tokens(8), until: 120, blocksLeft: 20 } })
		expect(buyCaps(launch, OTHER, 119).snipe?.blocksLeft).toBe(1)
		expect(buyCaps(launch, OTHER, 120)).toEqual({})
		expect(buyCaps(launch, undefined, undefined)).toEqual({})
		expect(buyCaps(launch, CREATOR.toUpperCase().replace('0X', '0x'), 200)).toEqual({
			creator: { maxTokens: tokens(80), bought: tokens(30), remaining: tokens(50) },
		})
		expect(buyCaps({ ...launch, creator_bought: tokens(90) }, CREATOR, 200).creator?.remaining).toBe(BigInt(0))
	})

	it('G3 N-4: the anti-snipe cap binds what one wallet buys in the window in total', () => {
		expect(buyCaps(launch, OTHER, 100, BigInt(0)).snipe).toEqual({ maxTokens: tokens(8), until: 120, blocksLeft: 20 })
		const some = buyCaps(launch, OTHER, 100, tokens(5))
		expect(some.snipe).toEqual({ maxTokens: tokens(3), until: 120, blocksLeft: 20, bought: tokens(5) })
		expect(buyCapError(some, tokens(3))).toBeUndefined()
		expect(buyCapError(some, tokens(3) + BigInt(1))).toBe('SnipeLimit')
		expect(buyCaps(launch, OTHER, 100, tokens(9)).snipe?.maxTokens).toBe(BigInt(0))
		// After the window nothing is left to count.
		expect(buyCaps(launch, OTHER, 120, tokens(9))).toEqual({})
	})

	it('refuses exactly what check_buy_caps refuses', () => {
		const both = buyCaps(launch, CREATOR, 100)
		expect(buyCapError(both, tokens(8))).toBeUndefined()
		expect(buyCapError(both, tokens(8) + BigInt(1))).toBe('SnipeLimit')
		const late = buyCaps(launch, CREATOR, 500)
		expect(buyCapError(late, tokens(50))).toBeUndefined()
		expect(buyCapError(late, tokens(50) + BigInt(1))).toBe('CreatorCap')
		expect(buyCapError(buyCaps(launch, OTHER, 500), tokens(500))).toBeUndefined()
		// The tightest cap is the one to show.
		expect(bindingCap(both)).toEqual({ maxTokens: tokens(8), cap: 'SnipeLimit' })
		expect(bindingCap(buyCaps({ ...launch, creator_bought: tokens(75) }, CREATOR, 100))).toEqual({ maxTokens: tokens(5), cap: 'CreatorCap' })
		expect(bindingCap({})).toBeUndefined()
	})

	it('finds the largest VARA amount within a cap, on any curve state and fee', () => {
		const states = [
			launch,
			makeLaunch({ virtual_vara: BigInt(198_700) * VARA, virtual_tokens: tokens(1067), fee_bps: 300 }),
			makeLaunch({ virtual_vara: BigInt(700_000) * VARA, virtual_tokens: tokens(400), real_remaining: tokens(133), fee_bps: 0 }),
		]
		for (const state of states) {
			for (const cap of [BigInt(1), tokens(1), tokens(8), tokens(100) + BigInt(12345)]) {
				const max = maxGrossForTokens(state, cap)!
				expect(plannedTokensOut(state, max) <= cap, `${cap}`).toBe(true)
				expect(plannedTokensOut(state, max + BigInt(1)) > cap, `${cap}`).toBe(true)
			}
			// A cap at or above what is left never binds: a buy that sells out takes only the rest.
			expect(maxGrossForTokens(state, BigInt(state.real_remaining))).toBeUndefined()
		}
	})

	it('words the refusal with the most allowed, and maps the contract errors', () => {
		expect(capText('SnipeLimit', { tokens: '8,000,000', symbol: 'TEST', vara: '9.3', blocksLeft: 20 })).toBe(
			'This wallet may buy at most 8,000,000 TEST more until the anti-snipe window ends (about 1 min): buy at most 9.3 VARA.'
		)
		expect(capText('CreatorCap', { tokens: '50', symbol: 'TEST' })).toBe('As the creator, this wallet may take at most 50 TEST more from the curve.')
		expect([approxDuration(20), approxDuration(1200), approxDuration(28_800), approxDuration(86_400)]).toEqual([
			'about 1 min',
			'about 60 min',
			'about 24 h',
			'about 3 days',
		])
		expect(explainContractError("panicked with 'SnipeLimit'")).toBe(CONTRACT_ERRORS.SnipeLimit)
		expect(explainContractError("panicked with 'CreatorCap'")).toBe(CONTRACT_ERRORS.CreatorCap)
	})

	it('the panel computes the caps for the connected wallet at the head block, blocks an amount over them and offers the most allowed', () => {
		const panel = src('components/sections/tokens/curve/trade-panel.tsx')
		expect(panel).toMatch(/useSnipeBought\(token, walletAccount\?\.decodedAddress, windowOpen && side === 'buy'\)/)
		expect(panel).toMatch(/buyCaps\(launch, walletAccount\?\.decodedAddress, config\?\.headBlock, windowBought\)/)
		expect(panel).toMatch(/buyCapError\(caps, plannedTokensOut\(launch, amountUnits\)\)/)
		expect(panel).toMatch(/else if \(cap && capError\)\s*blocker = capText\(cap\.cap/)
		expect(panel).toMatch(/else if \(creatorCapReached\) blocker = creatorCapReachedText/)
		expect(panel).toMatch(/Use the most allowed: \{formatVara\(capMaxVara\)\} VARA/)
		expect(panel).toMatch(/label="Anti-snipe limit"/)
		expect(panel).toMatch(/label="Your creator cap"/)
		// QuoteBuy answers 0 above the anti-snipe cap: that is explained, not shown as a dash.
		expect(panel).toMatch(/quote && out === ZERO && amountUnits >= minTrade\) blocker = ZERO_QUOTE_TEXT/)
	})
})

describe('M-09: the creator’s first buy stays within both caps', () => {
	const raise = BigInt(1_414_000) * VARA
	const cfg = {
		raiseTargetVara: raise,
		graduationFeeVara: raise / BigInt(6),
		feeBps: 100,
		creatorFeeBps: 50,
		totalSupply: tokens(1000),
		curveSupply: tokens(800),
		snipeWindowBlocks: 20,
		snipeMaxBuyBps: 100,
		creatorMaxBps: 1000,
	}

	it('checks the window cap (when there is a window) and the creator cap, like launch', () => {
		expect(firstBuyCaps(cfg)).toEqual({
			creator: { maxTokens: tokens(80), bought: BigInt(0), remaining: tokens(80) },
			snipe: { maxTokens: tokens(8), until: 20, blocksLeft: 20 },
		})
		expect(firstBuyCaps({ ...cfg, snipeWindowBlocks: 0 }).snipe).toBeUndefined()
		expect(bpsOf(tokens(800), 1)).toBe(tokens(800) / BigInt(10_000))
	})

	it('the most a first buy may spend takes at most the tightest cap, and a planck more does not', () => {
		for (const c of [cfg, { ...cfg, snipeWindowBlocks: 0 }, { ...cfg, feeBps: 300, creatorFeeBps: 100, creatorMaxBps: 500 }]) {
			const cap = bindingCap(firstBuyCaps(c))!
			const max = firstBuyMaxGross(c)!
			expect(quoteFirstBuy(c, max)!.tokensOut <= cap.maxTokens).toBe(true)
			expect(buyCapError(firstBuyCaps(c), quoteFirstBuy(c, max)!.tokensOut)).toBeUndefined()
			expect(buyCapError(firstBuyCaps(c), quoteFirstBuy(c, max + BigInt(1))!.tokensOut)).toBe(cap.cap)
		}
		expect(curveParamsFor(cfg)).not.toBeNull()
	})

	it('the launch screen refuses a first buy over a cap and shows both caps', () => {
		const confirm = src('components/sections/tokens/create-token/confirm.tsx')
		expect(confirm).toMatch(/const firstCapError = firstCaps && firstBuyQuote \? buyCapError\(firstCaps, firstBuyQuote\.tokensOut\) : undefined/)
		expect(confirm).toMatch(/: firstCapError && firstCap && curveConfig\s*\? capText\(firstCap\.cap,/)
		expect(confirm).toMatch(/label="Anti-snipe and creator cap"/)
	})
})
