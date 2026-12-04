import { describe, expect, it } from 'vitest'

import { checkPublicEnv } from '../env-check.mjs'
import { programIdFromEnv } from '@/lib/consts'

const ID = `0x${'Ab'.repeat(32)}`
const FALLBACK = `0x${'0'.repeat(64)}` as const

describe('P4C-14: the Classic factory address from the environment is validated', () => {
	it('refuses to build with a malformed factory id and accepts a valid or unset one', () => {
		for (const bad of ['0x1234', 'abc', `${ID}0`, `0x${'g'.repeat(64)}`]) {
			expect(() => checkPublicEnv({ NEXT_PUBLIC_CONTRACT_ADDRESS: bad }), bad).toThrow(/NEXT_PUBLIC_CONTRACT_ADDRESS/)
		}
		expect(checkPublicEnv({ NEXT_PUBLIC_CONTRACT_ADDRESS: ID })).toEqual([])
		expect(checkPublicEnv({})).toEqual([])
	})

	it('warns when a launchpad address is set but malformed (Curve Launch then stays off)', () => {
		expect(checkPublicEnv({ NEXT_PUBLIC_LAUNCHPAD_ADDRESS: '0x12' })).toHaveLength(1)
		expect(checkPublicEnv({ NEXT_PUBLIC_LAUNCHPAD_ADDRESS: ID })).toEqual([])
	})

	it('the runtime helper normalises, falls back when unset and never returns a malformed id', () => {
		expect(programIdFromEnv('X', ` ${ID} `, FALLBACK)).toBe(ID.toLowerCase())
		expect(programIdFromEnv('X', '', FALLBACK)).toBe(FALLBACK)
		expect(programIdFromEnv('X', undefined, FALLBACK)).toBe(FALLBACK)
		expect(() => programIdFromEnv('X', '0x12', FALLBACK)).toThrow(/X must be/)
	})
})
