import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
	ADMIN_POWERS,
	ALLOWANCE_RISK,
	DEFAULT_SPLIT,
	GRADUATION_DELAY_RISK,
	NO_WITHDRAWAL,
	POOL_RISK,
	SMALL_AMOUNTS,
	STUCK_POOL_RISK,
	WVARA_RISK,
	graduationFeeText,
	sellApprovalText,
} from '@/lib/curve/disclosures'
import { CONTRACT_ERRORS } from '@/lib/curve/errors'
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

describe('P3-13: allowances given while a curve token is locked', () => {
	const root = join(__dirname, '..', 'src')
	const read = (file: string) => readFileSync(join(root, file), 'utf8')

	it('says a pre-graduation allowance becomes spendable once the token lists, and the sell approval is for the exact amount', () => {
		expect(ALLOWANCE_RISK).toMatch(/while it is locked, before graduation/)
		expect(ALLOWANCE_RISK).toMatch(/becomes spendable by that spender as soon as the token lists/)
		expect(sellApprovalText()).toMatch(/^Selling takes two signatures: an approval that lets the launchpad take exactly the amount you sell, no more/)
		expect(sellApprovalText(true)).toMatch(/^Redeeming takes two signatures: .*exactly the amount you redeem/)
	})

	it('the copy matches the code: the sell flow approves the launchpad for the amount sold, nothing more', () => {
		const hook = read('lib/sails/use-launchpad.ts')
		const approvals = [...hook.matchAll(/\.approve\(([^)]*)\)/g)].map((m) => m[1])
		expect(approvals).toEqual(['LAUNCHPAD.ADDRESS, amount'])
		expect(hook).toMatch(/sell\(token, amount, minVaraOut,/)
	})

	it('is shown where the user approves (the sell side of the trade panel), in the FAQ and on the token page', () => {
		const panel = read('components/sections/tokens/curve/trade-panel.tsx')
		expect(panel).toMatch(/side === 'sell' && \(\s*<>\s*<p[^>]*>\{sellApprovalText\(aborted\)\}<\/p>\s*<p[^>]*>\{ALLOWANCE_RISK\}<\/p>/)
		expect(read('components/sections/homepage/faq.tsx')).toMatch(/<p>\{sellApprovalText\(\)\}<\/p>\s*<p>\{ALLOWANCE_RISK\}<\/p>/)
		expect(read('components/sections/tokens/curve/curve-token-view.tsx')).toContain('<p>{ALLOWANCE_RISK}</p>')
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

describe('Owner decisions 17 and 18: graduation delay, stuck pools, no withdrawal, small amounts', () => {
	it('states each fact as the contract has it', () => {
		// Re-check RCA-01/RCA-02 with OD-3: a delay of this launch only, bounded by the launch's own
		// listing deadline (G3-FE-04), after which it is unwound (G3 N-5); an unwind redeems what the
		// launch holds, net of the trade fees and any pair fee, not the whole raise (G3-FE-07).
		expect(GRADUATION_DELAY_RISK).toMatch(/or the RivrDEX pool it deposits into, busy, and paying gas for every attempt they block.*That delays this launch only: it does not fail the graduation and other launches go on/)
		// G5-A1 (v6): a refusal moves the deadline by the time since the previous one, capped at about an
		// hour (`CONTEST_GAP_CAP_BLOCKS`), and the same refusals can delay an unwind; v5 said "by as much".
		expect(GRADUATION_DELAY_RISK).toMatch(/each graduation call refused for it moves the launch’s listing deadline later by the time since the previous refusal, up to about an hour each time: blocking every call keeps the deadline away for as long as they pay, and a call they do not block lets graduation go on/)
		expect(GRADUATION_DELAY_RISK).toMatch(/whoever pays for them can also delay an unwind for as long as they pay/)
		expect(GRADUATION_DELAY_RISK).not.toMatch(/by as much/)
		expect(GRADUATION_DELAY_RISK).toMatch(/If the RivrDEX pool is kept busy until the launch’s listing deadline \(7 days after it sold out with the default settings, later by any such refusals; the launch screen and the token page show each launch’s own\) and the pool has not reached RivrDEX by then, the launch can no longer list: from then on anyone can unwind it/)
		expect(GRADUATION_DELAY_RISK).toMatch(/redeem pro-rata, without a fee, the VARA the launch still holds: what the curve raised, less the trade fees already paid and, if the launch had created its RivrDEX pair, RivrDEX’s pair creation fee\.$/)
		expect(GRADUATION_DELAY_RISK).not.toMatch(/all the VARA it raised/)
		// Re-check RCF-01/RCA-04 with OD-4: the keeper never unwinds a stuck launch, the stuck timeout, how much is left, Reclaim.
		expect(STUCK_POOL_RISK).toMatch(/Tokenator’s keeper does not unwind a stuck launch/)
		expect(STUCK_POOL_RISK).toMatch(/Once its stuck timeout has passed \(7 days with the default settings\), anyone can unwind it/)
		expect(STUCK_POOL_RISK).toMatch(/about a sixth of the raise/)
		expect(STUCK_POOL_RISK).toMatch(/including those who already redeemed, can claim a pro-rata share of it/)
		expect(STUCK_POOL_RISK).not.toMatch(/before the unwind/)
		expect(NO_WITHDRAWAL).toMatch(/^The contract has no withdrawal function\. No admin can take a launch’s VARA, the contract’s reserve or VARA sent to it by mistake\.$/)
		// Re-check RCB-02 with OD-1: partial sells below the deposit are refused, held amounts are claimed across launches.
		expect(SMALL_AMOUNTS).toMatch(/smaller than Vara’s existential deposit cannot be sent.*A sell that would pay less than the deposit is refused unless it sells the whole balance.*across all launches at once, once it adds up to the deposit; a smaller remainder stays in the contract/)
		// G5-FE-03 (v6): only trade and refund payouts add up across launches (`ClaimAllPayouts` sums
		// `payouts`); creator fees and a reclaimed share are claimed per launch from the deposit up.
		expect(SMALL_AMOUNTS).toMatch(/such a payout, and any other trade or refund payout below the deposit, is kept/)
		expect(SMALL_AMOUNTS).toMatch(/A creator’s fees and a holder’s share of a returned pool are claimed per launch, and only once they reach the deposit; below it they stay in the contract/)
		expect(SMALL_AMOUNTS).toMatch(/rounded to the smallest unit \(planck\)/)
		// claim_payout refuses any amount below the deposit, whatever the caller holds.
		expect(CONTRACT_ERRORS.BelowExistentialDeposit).not.toMatch(/once your account holds VARA/)
		expect(CONTRACT_ERRORS.BelowExistentialDeposit).toMatch(/claimed once your pending amounts for this token reach the deposit/)
	})

	it('all four are in the terms, under v6, and the stuck-pool risk is in the graduation FAQ', () => {
		const text = termsText()
		expect(TERMS_VERSION).toBe('tokenator-curve-terms-v6')
		for (const s of [GRADUATION_DELAY_RISK, STUCK_POOL_RISK, NO_WITHDRAWAL, SMALL_AMOUNTS]) expect(text).toContain(s)
		// Next to the unwind paragraph, and the no-withdrawal statement with the admin powers.
		expect(text).toMatch(/Buying stays closed after an unwind\.[^\n]*\n[^\n]*marked stuck[^\n]*\n[^\n]*hold up a graduation/)
		// Re-check RCF-09: redemption is pro-rata per token, not per VARA paid.
		expect(text).toMatch(/Buying stays closed after an unwind\. Redemption is pro-rata per token, not per VARA paid/)
		expect(text.indexOf(NO_WITHDRAWAL)).toBe(text.indexOf(ADMIN_POWERS) + ADMIN_POWERS.length + 1)
		const faq = readFileSync(join(__dirname, '..', 'src', 'components/sections/homepage/faq.tsx'), 'utf8')
		expect(faq).toMatch(/<p>\{WVARA_RISK\}<\/p>\s*<p>\{STUCK_POOL_RISK\}<\/p>/)
	})
})
