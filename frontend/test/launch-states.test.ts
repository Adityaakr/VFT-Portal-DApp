import { describe, expect, it } from 'vitest'

import { canGraduateNow, canSell, isRedeemState, isTradable, isUnwindableNow, statusLabel } from '@/lib/curve'
import type { Launch } from '@/lib/sails/launchpad'
import { makeLaunch } from './fixtures/launch'

// The contract adds `Stuck` (the pair kept the pool: no trading, unwindable after the timeout) and
// makes selling on Aborted launches a fee-free pro-rata redemption.
const withState = (state: string, over: Partial<Launch> = {}) => makeLaunch({ ...over, state: state as Launch['state'] })

describe('launch states the UI did not know about', () => {
	it('labels Stuck and survives an unknown state', () => {
		expect(statusLabel('Stuck')).toBe('Graduation stuck')
		expect(statusLabel('Aborted')).toBe('Redeem only')
		expect(statusLabel('SomethingNew')).toBe('Closed')
		expect(statusLabel(undefined)).toBe('Closed')
	})

	it('treats Aborted as redeem-only: no buys, sells allowed', () => {
		const l = withState('Aborted')
		expect(isRedeemState(l)).toBe(true)
		expect(canSell(l, 10)).toBe(true)
		expect(isTradable(l, 10)).toBe(false)
		expect(canGraduateNow(l, 10)).toBe(false)
		expect(isRedeemState(withState('Trading'))).toBe(false)
	})

	it('shows Stuck as closed, not as live trading: no buys, no sells, no graduate', () => {
		const l = withState('Stuck')
		expect(isRedeemState(l)).toBe(false)
		expect(canSell(l, 10)).toBe(false)
		expect(isTradable(l, 10)).toBe(false)
		expect(canGraduateNow(l, 10)).toBe(false)
	})

	it('closes everything on an unknown state', () => {
		const l = withState('SomethingNew')
		expect(isRedeemState(l)).toBe(false)
		expect(canSell(l, 10)).toBe(false)
		expect(isTradable(l, 10)).toBe(false)
		expect(canGraduateNow(l, 10)).toBe(false)
		expect(isUnwindableNow(l, 10_000)).toBe(false)
	})

	it('offers Unwind on a Stuck launch only after its stuck timeout, not the graduation timeout (G3-FE-02)', () => {
		const l = withState('Stuck', { failed_since: 100, graduation_timeout_blocks: 50, stuck_timeout_blocks: 500, pool_written_off: BigInt(7) })
		expect(isUnwindableNow(l, 150)).toBe(false)
		expect(isUnwindableNow(l, 599)).toBe(false)
		expect(isUnwindableNow(l, 600)).toBe(true)
		expect(isUnwindableNow({ ...l, busy: null, lock: true, lock_expires_at: 1000 }, 600)).toBe(false)
	})
})
