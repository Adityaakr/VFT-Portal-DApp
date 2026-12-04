import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ADMIN_POWERS, DEFAULT_SPLIT, POOL_RISK, WVARA_RISK, graduationFeeText } from '@/lib/curve/disclosures'
import { formatBps, launchRaiseSplit, raiseSplit, shareBps } from '@/lib/curve/terms'
import { TERMS_VERSION, termsHash, termsText } from '@/lib/terms'
import { makeLaunch } from './fixtures/launch'

const VARA = BigInt(10) ** BigInt(12)
// devnet/src/deploy-mainnet.ts: raise target, a sixth of it as the graduation fee, 1 % trade fee.
const RAISE = BigInt(1_414_000) * VARA
const GRAD_FEE = RAISE / BigInt(6)
const NET = RAISE - (RAISE * BigInt(100)) / BigInt(10_000)

describe('M-11: the graduation fee is shown as what it is', () => {
	it('is 16.67 % of the raise with the shipped config, and the pool gets 82.33 %', () => {
		const split = raiseSplit({ raiseTargetVara: RAISE, graduationFeeVara: GRAD_FEE, feeBps: 100, graduationCreatorShareBps: 5000 })
		expect(split).toEqual(DEFAULT_SPLIT)
		expect(formatBps(split.graduationFeeBps)).toBe('16.67 %')
		expect(graduationFeeText(split)).toContain('16.67 % of the raise')
		expect(graduationFeeText(split)).toContain('50 % of it goes to the creator')
	})

	it('reads a live launch’s own frozen terms', () => {
		const launch = makeLaunch({ fee_bps: 100, graduation_fee: GRAD_FEE, pool_vara: NET - GRAD_FEE, graduation_creator_share_bps: 5000 })
		const split = launchRaiseSplit(launch)
		expect(split.raiseTargetVara).toBe(RAISE)
		expect(split.graduationFeeBps).toBe(1667)
		expect(split.poolBps).toBe(8233)
		// A launch frozen with other terms shows those, not the defaults.
		const other = launchRaiseSplit(makeLaunch({ fee_bps: 200, graduation_fee: BigInt(0), pool_vara: BigInt(98) * VARA }))
		expect(other.graduationFeeBps).toBe(0)
		expect(other.raiseTargetVara).toBe(BigInt(100) * VARA)
	})

	it('rounds shares to the nearest basis point', () => {
		expect(shareBps(BigInt(1), BigInt(3))).toBe(3333)
		expect(shareBps(BigInt(2), BigInt(3))).toBe(6667)
		expect(shareBps(BigInt(1), BigInt(0))).toBe(0)
		expect(formatBps(50)).toBe('0.5 %')
		expect(formatBps(100)).toBe('1 %')
	})
})

describe('M-11: no false safety claims in the UI', () => {
	const root = join(__dirname, '..', 'src')
	const files = [
		'components/sections/tokens/curve/curve-token-view.tsx',
		'components/sections/tokens/curve/trade-panel.tsx',
		'components/sections/tokens/curve/graduated-card.tsx',
		'app/layout.tsx',
		'components/sections/homepage/about-create-slider.tsx',
		'components/sections/homepage/faq.tsx',
		'app/terms/page.tsx',
		'lib/terms.ts',
		'components/sections/tokens/create-token/confirm.tsx',
	]
	const banned = [/cannot be pulled/i, /cannot withdraw/i, /small listing fee/i, /with the LP tokens burned/i, /Classic VFT costs only network gas/i]
	for (const file of files) {
		it(`${file} makes none of the refuted claims`, () => {
			const text = readFileSync(join(root, file), 'utf8')
			for (const claim of banned) expect(text).not.toMatch(claim)
		})
	}

	it('says who can still move pool liquidity, that wVARA is the bridge token, and what the admin can change', () => {
		expect(POOL_RISK).toMatch(/RivrDEX admin key can move or freeze the liquidity/)
		expect(WVARA_RISK).toMatch(/bridge token/)
		for (const power of ['pause new buys', 'gas budgets within bounds', 'fees', 'raise target', 'graduation fee', 'treasury'])
			expect(ADMIN_POWERS).toContain(power)
	})
})

describe('P4C-15: terms_hash commits to the terms text, not a version label', () => {
	it('hashes the full text, which carries the risk statements', async () => {
		const text = termsText()
		expect(text.startsWith(TERMS_VERSION)).toBe(true)
		for (const s of [POOL_RISK, WVARA_RISK, ADMIN_POWERS]) expect(text).toContain(s)
		const hash = await termsHash()
		expect(hash).toHaveLength(32)
		expect(hash).not.toEqual(await termsHash(TERMS_VERSION))
		expect(hash).not.toEqual(await termsHash(`${text} `))
	})
})
