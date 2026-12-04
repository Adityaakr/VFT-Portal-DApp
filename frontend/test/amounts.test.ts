import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { amountError, safeParseUnits } from '@/lib/utils'

describe('P4C-09: amount fields never throw while rendering', () => {
	it('parses plain decimals', () => {
		expect(safeParseUnits('1000', 2)).toBe(BigInt(100000))
		expect(safeParseUnits('0.5', 18)).toBe(BigInt(5) * BigInt(10) ** BigInt(17))
		expect(safeParseUnits('.5', 1)).toBe(BigInt(5))
		expect(safeParseUnits('7.', 0)).toBe(BigInt(7))
	})

	it('returns undefined instead of throwing on what a number input accepts', () => {
		for (const bad of ['1e5', '1E5', '-1', '0x10', '1,5', '.', '', ' ', 'NaN', 'Infinity', '1.2.3'])
			expect(() => safeParseUnits(bad, 18)).not.toThrow()
		for (const bad of ['1e5', '-1', '0x10', '1,5', '.', 'Infinity']) expect(safeParseUnits(bad, 18), bad).toBeUndefined()
		expect(amountError('1e5', 18)).toMatch(/plain decimal/)
		expect(amountError('', 18)).toBeUndefined()
		expect(amountError('12.5', 18)).toBeUndefined()
	})

	it('the Classic forms use it and the app has error boundaries', () => {
		const root = `${__dirname}/../src`
		for (const f of [
			'components/sections/tokens/send/send-user.tsx',
			'components/sections/tokens/send/send-admin.tsx',
			'components/sections/tokens/burn/burn.tsx',
			'components/common/token-mint/components/mint-modal/mint-modal.tsx',
		]) {
			const src = readFileSync(`${root}/${f}`, 'utf8')
			expect(src, f).not.toMatch(/\bparseUnits\(inputAmount/)
			expect(src, f).toMatch(/safeParseUnits\(inputAmount/)
		}
		expect(existsSync(`${root}/app/error.tsx`)).toBe(true)
		expect(existsSync(`${root}/app/global-error.tsx`)).toBe(true)
	})
})
