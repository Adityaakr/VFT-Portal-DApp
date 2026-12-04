import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { CLASSIC_POWERS_NOTICE, classicPowers, mintableUnits } from '@/lib/classic/powers'

const A = `0x${'a'.repeat(64)}`
const B = `0x${'b'.repeat(64)}`

describe('M-12: the Classic token page discloses the live roles', () => {
	it('lists mint, burn-from-anyone and admin powers with their holders', () => {
		const powers = classicPowers({ admins: [A], minters: [A], burners: [A, B], maxSupply: BigInt(100), totalSupply: BigInt(40) })
		expect(powers.map((p) => p.role)).toEqual(['Minter', 'Burner', 'Admin'])
		expect(powers[0].can).toMatch(/mint new tokens up to the max supply/)
		expect(powers[1].can).toMatch(/burn tokens from any holder/)
		expect(powers[1].holders).toEqual([A, B])
		expect(powers[2].can).toMatch(/shut the token program down/)
		expect(mintableUnits({ maxSupply: BigInt(100), totalSupply: BigInt(40) })).toBe(BigInt(60))
	})

	it('says when nothing is left to mint and when no role is held', () => {
		expect(classicPowers({ admins: [], minters: [A], burners: [], maxSupply: BigInt(5), totalSupply: BigInt(5) })[0].can).toMatch(
			/max supply is reached/
		)
		expect(classicPowers({ admins: [], minters: [], burners: [], maxSupply: BigInt(5), totalSupply: BigInt(1) })).toEqual([])
	})

	it('falls back to a static notice naming every power', () => {
		for (const power of ['mint', 'burn tokens from any holder', 'image, links and description', 'shut the token program down'])
			expect(CLASSIC_POWERS_NOTICE).toContain(power)
	})

	it('the Classic page renders the disclosure', () => {
		const src = readFileSync(`${__dirname}/../src/components/sections/tokens/single-token/single-token.tsx`, 'utf8')
		expect(src).toMatch(/<CreatorPowers /)
		expect(src).toMatch(/useClassicRoles\(id/)
	})
})
