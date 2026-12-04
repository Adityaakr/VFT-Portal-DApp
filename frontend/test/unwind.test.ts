import { describe, expect, it } from 'vitest'

import { isUnwindableNow } from '@/lib/curve'
import { makeLaunch } from './fixtures/launch'

// P5-12: the Unwind button must follow the contract's `unwind` precondition exactly.
describe('isUnwindableNow mirrors the contract', () => {
	const failed = (over = {}) =>
		makeLaunch({ state: 'Failed', step: 'ApproveToken', failed_since: 100, graduation_timeout_blocks: 50, ...over })

	it('allows a failed pre-deposit graduation once the timeout has passed', () => {
		expect(isUnwindableNow(failed(), 150)).toBe(true)
		expect(isUnwindableNow(failed(), 149)).toBe(false)
	})

	it('never unwinds a launch waiting in Ready, however old', () => {
		expect(isUnwindableNow(makeLaunch({ state: 'Ready', ready_at: 1, graduation_timeout_blocks: 50 }), 1_000_000)).toBe(false)
	})

	it('treats AddLiquidity as before the deposit, like the contract', () => {
		expect(isUnwindableNow(failed({ step: 'AddLiquidity' }), 200)).toBe(true)
	})

	it('refuses once liquidity may have reached the pair', () => {
		expect(isUnwindableNow(failed({ step: 'AddLiquidity', liquidity_added: true }), 200)).toBe(false)
		expect(isUnwindableNow(failed({ step: 'AddLiquidity', pre_add_balances: [BigInt(1), BigInt(0)] }), 200)).toBe(false)
		expect(isUnwindableNow(failed({ step: 'BurnLp' }), 200)).toBe(false)
	})

	it('refuses without a failure block, while locked or busy, and in other states', () => {
		expect(isUnwindableNow(failed({ failed_since: null }), 200)).toBe(false)
		expect(isUnwindableNow(failed({ lock: true, lock_expires_at: 500 }), 200)).toBe(false)
		expect(isUnwindableNow(failed(), undefined)).toBe(false)
		for (const state of ['Trading', 'Graduating', 'Graduated', 'Aborted'] as const)
			expect(isUnwindableNow(failed({ state }), 200)).toBe(false)
	})
})
