import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { LAUNCH_FEE_AND_CAPS, STUCK_BANNER, stuckUnwindText } from '@/lib/curve/disclosures'
import { lockedSendText } from '@/lib/curve/send-text'
import { TERMS_SECTIONS } from '@/lib/terms'

const src = (file: string) => readFileSync(`${__dirname}/../src/${file}`, 'utf8')
const VARA = BigInt(10) ** BigInt(12)

describe('re-check RCF-01: a stuck launch says what an unwind writes off, where it is done', () => {
	it('states the kept pool and the share holders redeem, from the launch’s own figures', () => {
		// Default terms: escrow left ≈ 1/6 of what reached the contract, pool ≈ 5/6.
		const text = stuckUnwindText({ escrow: (BigInt(233_000) * VARA).toString(), pool_vara: (BigInt(1_164_194) * VARA).toString() })
		expect(text).toBe(
			'Unwinding writes off the 1,164,194 VARA the RivrDEX pool kept, for now: holders then redeem pro-rata only the 233,000 VARA this launch still holds, about 16.67 % of what reached the contract. If RivrDEX returns the kept VARA later, anyone can book it back to this launch, and every holder, including those who already redeemed, can claim a share of it.'
		)
		expect(stuckUnwindText({ escrow: 0, pool_vara: 0 })).toMatch(/about 0 % of what reached the contract/)
	})

	it('the warning sits at the unwind button of a stuck launch, and the banner says the keeper does not unwind it', () => {
		const panel = src('components/sections/tokens/curve/trade-panel.tsx')
		expect(panel).toMatch(/String\(launch\.state\) === 'Stuck' && \([\s\S]{0,200}\{stuckUnwindText\(launch\)\}[\s\S]{0,120}actionButton\('Unwind and open redemptions'/)
		expect(STUCK_BANNER).toMatch(/Tokenator’s keeper does not unwind a stuck launch/)
		expect(src('components/sections/tokens/curve/curve-token-view.tsx')).toMatch(/\{STUCK_BANNER\}/)
	})
})

describe('re-check RCF-09 / M-11: statements no stronger than the code', () => {
	it('anti-snipe caps are per wallet, the pause stops the window, and the creator cap binds one wallet', () => {
		expect(LAUNCH_FEE_AND_CAPS).not.toMatch(/one buy may take only/)
		expect(LAUNCH_FEE_AND_CAPS).toMatch(/each wallet may buy only a capped share of the curve in total; while buys are paused the window’s clock stops, and no new launch is accepted/)
		expect(LAUNCH_FEE_AND_CAPS).toMatch(/The caps bind wallets, not people/)
	})

	it('the send page says what is possible in each state', () => {
		expect(lockedSendText('Trading')).toMatch(/you can sell it back on the curve/)
		for (const s of ['Ready', 'Graduating', 'Failed', 'Stuck', 'Aborted']) expect(lockedSendText(s)).not.toMatch(/sell it back on the curve/)
		expect(lockedSendText('Aborted')).toMatch(/will never graduate.*Redeem/)
		expect(src('components/sections/tokens/send/send.tsx')).toMatch(/\{lockedSendText\(launch\?\.state\)\}/)
	})

	it('no "open source" claim while the source is unpublished, and no "free and instant"', () => {
		const flat = TERMS_SECTIONS.flatMap(([, p]) => p).join('\n')
		expect(flat).not.toMatch(/open source/i)
		for (const f of ['components/sections/homepage/faq.tsx', 'components/sections/tokens/curve/trade-panel.tsx']) expect(src(f)).not.toMatch(/open-source/)
		expect(src('components/sections/homepage/about-create.tsx')).not.toMatch(/free and instant/)
	})

	it('the privacy page names Turnstile (Cloudflare) and the image gateway (RCF-13)', () => {
		const privacy = src('app/privacy/page.tsx')
		expect(privacy).toMatch(/Cloudflare Turnstile.*challenges\.cloudflare\.com/)
		expect(privacy).toMatch(/IPFS gateway \(Pinata\), which sees your IP address/)
	})
})
