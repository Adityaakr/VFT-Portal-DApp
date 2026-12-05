import { describe, expect, it, vi } from 'vitest'

vi.mock('@gear-js/react-hooks', () => ({ useApi: () => ({}) }))
vi.mock('@tanstack/react-query', () => ({ useQueries: () => [] }))

import { factoryListsToken } from '@/lib/sails/use-classic-origin'

const TOKEN = `0x${'ab'.repeat(32)}`

// Re-check RCC-10: the new Classic factory answers `MemeIdOf` in bounded gas; the page must not
// read its whole `IdToAddress` table, which grows with every token.
describe('which factory lists a Classic token (RCC-10)', () => {
	it('asks MemeIdOf and never reads the whole table of a factory that has it', async () => {
		const wholeList = vi.fn(async () => [] as Array<[unknown, unknown]>)
		expect(await factoryListsToken(TOKEN, async () => BigInt(7), wholeList)).toBe(true)
		expect(await factoryListsToken(TOKEN, async () => null, wholeList)).toBe(false)
		expect(wholeList).not.toHaveBeenCalled()
	})

	it('falls back to IdToAddress for a factory without MemeIdOf (the live one)', async () => {
		const refused = async () => {
			throw new Error('unknown route')
		}
		expect(await factoryListsToken(TOKEN, refused, async () => [[1, TOKEN.toUpperCase().replace('0X', '0x')]])).toBe(true)
		expect(await factoryListsToken(TOKEN, refused, async () => [[1, `0x${'cd'.repeat(32)}`]])).toBe(false)
	})
})
