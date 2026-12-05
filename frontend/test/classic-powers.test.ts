import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { CLASSIC_POWERS_NOTICE, classicPowers, mintableUnits } from '@/lib/classic/powers'
import {
	CLASSIC_FACTORY_B,
	LEGACY_CLASSIC_NOTICE,
	UNKNOWN_CLASSIC_ORIGIN_NOTICE,
	classicOrigin,
	legacyFactories,
} from '@/lib/classic/legacy'
import { CLASSIC } from '@/lib/consts'
import { checkPublicEnv } from '../env-check.mjs'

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

describe('M-12 / P3-10 / P3-11: tokens from the old Classic factory say what they keep', () => {
	const NEW_FACTORY = `0x${'c'.repeat(64)}`
	const OLDER = `0x${'d'.repeat(64)}`
	const tokenOld = `0x${'1'.repeat(64)}`
	const tokenNew = `0x${'2'.repeat(64)}`

	it('reads NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES, factory B by default', () => {
		expect(CLASSIC_FACTORY_B).toBe('0x729fa6dda815fd49bb4cae215a9904edd3c4d941ed51448eeca94ef2f69fd6a3')
		expect(legacyFactories(undefined)).toEqual([CLASSIC_FACTORY_B])
		expect(legacyFactories(' ')).toEqual([CLASSIC_FACTORY_B])
		expect(CLASSIC.LEGACY_FACTORIES).toEqual([CLASSIC_FACTORY_B])
		expect(legacyFactories(` ${CLASSIC_FACTORY_B.toUpperCase().replace('0X', '0x')} , ${OLDER},${OLDER}`)).toEqual([CLASSIC_FACTORY_B, OLDER])
		expect(() => legacyFactories(`${CLASSIC_FACTORY_B},0x12`)).toThrow(/NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES/)
		expect(() => checkPublicEnv({ NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES: 'factory-b' })).toThrow(/NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES/)
		expect(checkPublicEnv({ NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES: `${CLASSIC_FACTORY_B},${OLDER}` })).toEqual([])
	})

	it('tells a legacy token from a new one by the factories’ own lists, and says when it cannot', () => {
		const lists = [
			{ factory: CLASSIC_FACTORY_B, tokens: [tokenOld.toUpperCase().replace('0X', '0x')] },
			{ factory: NEW_FACTORY, tokens: [tokenNew] },
		]
		const legacy = [CLASSIC_FACTORY_B]
		expect(classicOrigin(tokenOld, lists, legacy)).toBe('legacy')
		expect(classicOrigin(tokenNew, lists, legacy)).toBe('current')
		expect(classicOrigin(`0x${'3'.repeat(64)}`, lists, legacy)).toBe('unknown')
		// A list that could not be read lists nothing: the answer is unknown, never "current".
		expect(classicOrigin(tokenNew, [lists[0], { factory: NEW_FACTORY, tokens: undefined }], legacy)).toBe('unknown')
		// While the configured factory is still factory B, its tokens are legacy.
		expect(classicOrigin(tokenOld, [{ factory: CLASSIC_FACTORY_B, tokens: [tokenOld] }], legacy)).toBe('legacy')
	})

	it('discloses the TransferToUsers bug on a legacy token, and the doubt on an unconfirmed one', () => {
		expect(LEGACY_CLASSIC_NOTICE).toMatch(/created by the old Classic factory/)
		expect(LEGACY_CLASSIC_NOTICE).toMatch(/TransferToUsers/)
		expect(LEGACY_CLASSIC_NOTICE).toMatch(/lists its own address among the recipients, the sender’s own share is destroyed/)
		expect(UNKNOWN_CLASSIC_ORIGIN_NOTICE).toMatch(/could not confirm which Classic factory/)
		const page = readFileSync(`${__dirname}/../src/components/sections/tokens/single-token/single-token.tsx`, 'utf8')
		expect(page).toMatch(/useClassicOrigin\(id, !launchLoading && !isCurve\)/)
		// Shown next to the live-powers disclosure, which stays.
		expect(page).toMatch(/<CreatorPowers [^>]*\/>\s*<LegacyFactoryNotice origin=\{origin\} \/>/)
		const hook = readFileSync(`${__dirname}/../src/lib/sails/use-classic-origin.ts`, 'utf8')
		expect(hook).toMatch(/memeFactory\.idToAddress\(\)\.withAddress\(ZERO_ADDRESS\)\.call\(\)/)
	})
})

describe('re-check RCF-08: "no role holder" only for Classic token code the site vouches for', () => {
	const VFT = `0x${'c'.repeat(64)}`
	const OTHER = `0x${'d'.repeat(64)}`

	it('prints the sentence only when the chain reports a published code id', async () => {
		const { NO_ROLE_HOLDER, READING_CODE, noRoleHolderStatement } = await import('@/lib/classic/code-ids')
		expect(noRoleHolderStatement(VFT, [VFT])).toBe(NO_ROLE_HOLDER)
		expect(noRoleHolderStatement(VFT.toUpperCase().replace('0X', '0x'), [VFT])).toBe(NO_ROLE_HOLDER)
		expect(noRoleHolderStatement(undefined, [VFT])).toBe(READING_CODE)
		for (const [codeId, list] of [
			[OTHER, [VFT]],
			[VFT, []],
			[null, [VFT]],
		] as const) {
			const text = noRoleHolderStatement(codeId, list)
			expect(text).not.toBe(NO_ROLE_HOLDER)
			expect(text).not.toMatch(/can no longer be changed/)
			expect(text).toMatch(/do not rely on/)
		}
		expect(noRoleHolderStatement(OTHER, [VFT])).toContain('0xdddddddd')
	})

	it('reads the list from NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS, empty by default, and refuses a bad one at build time', async () => {
		const { classicTokenCodeIds } = await import('@/lib/classic/code-ids')
		expect(classicTokenCodeIds(undefined)).toEqual([])
		expect(classicTokenCodeIds(` ${VFT.toUpperCase().replace('0X', '0x')} ,${OTHER},${VFT}`)).toEqual([VFT, OTHER])
		expect(() => classicTokenCodeIds('0x1234')).toThrow(/NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS/)
		expect(() => checkPublicEnv({ NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS: `${VFT},nope` })).toThrow(/NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS/)
		expect(() => checkPublicEnv({ NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS: VFT })).not.toThrow()
		expect(CLASSIC.TOKEN_CODE_IDS).toEqual([])
	})

	it('the Classic page gets the sentence from that check, with the code id read from the chain', () => {
		const page = readFileSync(`${__dirname}/../src/components/sections/tokens/single-token/single-token.tsx`, 'utf8')
		expect(page).not.toContain('No account holds a mint, burn or admin role')
		expect(page).toMatch(/noRoleHolderStatement\(codeId, CLASSIC\.TOKEN_CODE_IDS\)/)
		expect(readFileSync(`${__dirname}/../src/lib/sails/use-classic-roles.ts`, 'utf8')).toMatch(/api!\.program\.codeId\(id\)/)
	})
})
