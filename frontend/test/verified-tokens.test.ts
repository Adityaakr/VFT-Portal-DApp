import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { isVerifiedToken, NAMES_NOT_VERIFIED_NOTICE, verifiedTokens } from '@/lib/tokens/verified'
import { checkPublicEnv } from '../env-check.mjs'

const A = `0x${'ab'.repeat(32)}`

// Owners' decision OD-8 (b), re-check RCC-02: names are not verified across the two registries;
// the page says so, and tokens on the verified list are marked.
describe('names are not verified; a verified list marks checked tokens (OD-8 b)', () => {
	it('reads the list, any case, and refuses anything that is not a program id', () => {
		const list = verifiedTokens(` ${A.toUpperCase().replace('0X', '0x')} ,`)
		expect(isVerifiedToken(A, list)).toBe(true)
		expect(isVerifiedToken(`0x${'cd'.repeat(32)}`, list)).toBe(false)
		expect(verifiedTokens(undefined).size).toBe(0)
		expect(() => verifiedTokens('0x1234')).toThrow(/NEXT_PUBLIC_VERIFIED_TOKENS/)
		expect(() => checkPublicEnv({ NEXT_PUBLIC_VERIFIED_TOKENS: 'vara' })).toThrow(/NEXT_PUBLIC_VERIFIED_TOKENS/)
		expect(() => checkPublicEnv({ NEXT_PUBLIC_VERIFIED_TOKENS: A })).not.toThrow()
	})

	it('the token page shows the notice unless the token is verified, and the badge when it is', () => {
		expect(NAMES_NOT_VERIFIED_NOTICE).toMatch(/not verified/)
		const page = readFileSync(`${__dirname}/../src/components/sections/tokens/single-token/single-token.tsx`, 'utf8')
		expect(page).toMatch(/<NamesNotVerifiedNotice verified=\{verified\} \/>/)
		expect(page).toMatch(/const verified = isVerifiedToken\(id\)/)
		expect(page).toMatch(/\{verified && \(/)
	})
})
