import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { LP_BURN_DEFERRED } from '@/lib/curve/disclosures'
import { CONTRACT_ERRORS, LP_BURN_STILL_PENDING, deferredBurnError, explainContractError } from '@/lib/curve/errors'

const src = (file: string) => readFileSync(`${__dirname}/../src/${file}`, 'utf8')

describe('P3-04: a deferred LP burn is explained and anyone can finish it', () => {
	it('says why the burn is pending and who can finish it', () => {
		expect(LP_BURN_DEFERRED).toMatch(/^The LP burn is pending\. The LP tokens could not be sent to the burn address when the launch graduated \(the RivrDEX pool was busy, or its LP token paused\)/)
		expect(LP_BURN_DEFERRED).toMatch(/still held by the launchpad contract/)
		expect(LP_BURN_DEFERRED).toMatch(/which can only send them to the burn address\. Anyone can finish the burn: Tokenator’s keeper tries every hour/)
	})

	it('reads a burn that still cannot run, and a burn already done, in plain words', () => {
		expect(deferredBurnError({ graduationFailed: { step: 'BurnLp', reason: 'Paused', retryable: true } })).toBe(`${LP_BURN_STILL_PENDING} (Paused)`)
		expect(deferredBurnError({ graduationFailed: { step: 'BurnLp', reason: '', retryable: true } })).toBe(LP_BURN_STILL_PENDING)
		expect(deferredBurnError({ nothingToClaim: null })).toBe(CONTRACT_ERRORS.NothingToClaim)
		expect(explainContractError("panicked with 'NoDeferredBurn'")).toBe(CONTRACT_ERRORS.NoDeferredBurn)
	})

	it('the graduated card shows it only when lp_burn_deferred, with a button that calls BurnDeferredLp(token)', () => {
		const card = src('components/sections/tokens/curve/graduated-card.tsx')
		expect(card).toMatch(/\{launch\.lp_burn_deferred && <DeferredLpBurn token=\{launch\.token as HexString\} \/>\}/)
		expect(card).toMatch(/await burnDeferredLp\(token\)/)
		expect(card).toMatch(/<p[^>]*>\{LP_BURN_DEFERRED\}<\/p>/)
		const hook = src('lib/sails/use-launchpad.ts')
		expect(hook).toMatch(/run\(program\.launchpad\.burnDeferredLp\(token\), account\)/)
		expect(hook).toMatch(/if \('err' in res\) throw new ContractError\(deferredBurnError\(res\.err\)\)/)
		expect(hook).toMatch(/claimPayout,\s*burnDeferredLp,\s*(claimAllPayouts,\s*)?\}/)
	})
})
