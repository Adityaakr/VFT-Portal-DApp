import { describe, expect, it } from 'vitest'

import { canGraduateNow, canReclaim, isUnwindableNow, unwindAllowed } from '@/lib/curve'
import type { Launch } from '@/lib/sails/launchpad'
import { makeLaunch } from './fixtures/launch'

// P5-12, G3-FE-02: the Unwind button must follow the contract's `unwind` precondition exactly:
// `Launch::unwind_allowed` (state.rs), then no lock held and no trade in flight (service.rs `unwind`).
describe('isUnwindableNow mirrors the contract', () => {
	const failed = (over: Partial<Launch> = {}) =>
		makeLaunch({ state: 'Failed', step: 'ApproveToken', ready_at: 90, failed_since: 100, graduation_timeout_blocks: 50, ...over })

	it('allows a failed pre-deposit graduation once the timeout has passed', () => {
		expect(isUnwindableNow(failed(), 150)).toBe(true)
		expect(isUnwindableNow(failed(), 149)).toBe(false)
	})

	it('unwinds Ready and Graduating launches only past their listing deadline (OD-3), never before', () => {
		const ready = makeLaunch({ state: 'Ready', step: 'WrapVara', ready_at: 10, listing_deadline_blocks: 600, graduation_timeout_blocks: 50 })
		expect(isUnwindableNow(ready, 609)).toBe(false)
		expect(isUnwindableNow(ready, 610)).toBe(true)
		const graduating = makeLaunch({ ...ready, state: 'Graduating', step: 'FindOrCreatePair' })
		expect(isUnwindableNow(graduating, 609)).toBe(false)
		expect(isUnwindableNow(graduating, 610)).toBe(true)
		// A deposit already sent is settled, not unwound, past the deadline too.
		expect(isUnwindableNow({ ...graduating, step: 'AddLiquidity', pre_add_balances: [BigInt(1), BigInt(0)] }, 10_000)).toBe(false)
	})

	it('a Failed launch past its listing deadline is unwindable inside its graduation timeout', () => {
		const l = failed({ ready_at: 10, listing_deadline_blocks: 600, failed_since: 600, graduation_timeout_blocks: 86_400 })
		expect(isUnwindableNow(l, 610)).toBe(true)
	})

	it('treats AddLiquidity as before the deposit, like the contract', () => {
		expect(isUnwindableNow(failed({ step: 'AddLiquidity' }), 200)).toBe(true)
	})

	it('refuses once liquidity may have reached the pair', () => {
		expect(isUnwindableNow(failed({ step: 'AddLiquidity', liquidity_added: true }), 200)).toBe(false)
		expect(isUnwindableNow(failed({ step: 'AddLiquidity', pre_add_balances: [BigInt(1), BigInt(0)] }), 200)).toBe(false)
		expect(isUnwindableNow(failed({ step: 'BurnLp' }), 200)).toBe(false)
	})

	it('Stuck waits for the stuck timeout, or none once the pool was reclaimed in full (OD-4)', () => {
		const stuck = makeLaunch({ state: 'Stuck' as Launch['state'], step: 'AddLiquidity', failed_since: 100, graduation_timeout_blocks: 50, stuck_timeout_blocks: 1_000, pool_written_off: BigInt(5) })
		expect(isUnwindableNow(stuck, 150)).toBe(false)
		expect(isUnwindableNow(stuck, 1_099)).toBe(false)
		expect(isUnwindableNow(stuck, 1_100)).toBe(true)
		expect(isUnwindableNow({ ...stuck, pool_written_off: BigInt(0) }, 101)).toBe(true)
	})

	it('refuses without a failure block, while locked or busy, and in other states', () => {
		expect(isUnwindableNow(failed({ failed_since: null }), 200)).toBe(false)
		expect(isUnwindableNow(failed({ lock: true, lock_expires_at: 500 }), 200)).toBe(false)
		expect(isUnwindableNow(failed(), undefined)).toBe(false)
		for (const state of ['Trading', 'Graduated', 'Aborted'] as const)
			expect(isUnwindableNow(failed({ state }), 10_000_000)).toBe(false)
	})
})

// G3 Appendix B (`g3_disclosures_vs_contract.test.ts`), ported as a regression: those cases passed
// while the site and the contract disagreed; here they assert that they agree.
describe('G3-FE-02: the site’s unwind and graduate buttons against a transcription of the contract', () => {
	/** state.rs `Launch::unwind_allowed` (+ `is_unwindable`, `listing_deadline_passed`), line for line. */
	const BEFORE_DEPOSIT = ['WrapVara', 'FindOrCreatePair', 'ApproveToken', 'ApproveWvara', 'AddLiquidity']
	function contractUnwindAllowed(l: Launch, now: number): boolean {
		const sinceFailure = (wait: number) => l.failed_since !== null && l.failed_since !== undefined && now >= Number(l.failed_since) + wait
		const isUnwindable = BEFORE_DEPOSIT.includes(String(l.step)) && !l.liquidity_added && l.pre_add_balances === null
		const deadlinePassed = now >= Number(l.ready_at) + Number(l.listing_deadline_blocks)
		switch (String(l.state)) {
			case 'Ready':
			case 'Graduating':
			case 'Failed': {
				const failedForGood = String(l.state) === 'Failed' && sinceFailure(Number(l.graduation_timeout_blocks))
				return isUnwindable && (failedForGood || deadlinePassed)
			}
			case 'Stuck':
				return BigInt(l.pool_written_off) === BigInt(0) || sinceFailure(Number(l.stuck_timeout_blocks))
			default:
				return false
		}
	}
	/** service.rs `graduate`: refused with `ListingDeadlinePassed` past the deadline before the deposit. */
	const contractGraduateRefusedByDeadline = (l: Launch, now: number) =>
		now >= Number(l.ready_at) + Number(l.listing_deadline_blocks) &&
		BEFORE_DEPOSIT.includes(String(l.step)) &&
		!l.liquidity_added &&
		l.pre_add_balances === null

	const DAY = 28_800
	const launch = (over: Partial<Launch>) =>
		makeLaunch({ listing_deadline_blocks: 7 * DAY, stuck_timeout_blocks: 7 * DAY, pool_written_off: BigInt(0), ...over })

	it('Stuck: no button at the graduation timeout, while the contract waits for the stuck timeout', () => {
		const l = launch({ state: 'Stuck' as Launch['state'], step: 'AddLiquidity', failed_since: 100, graduation_timeout_blocks: 1_000, pool_written_off: BigInt(5) })
		expect(contractUnwindAllowed(l, 1_100)).toBe(false)
		expect(isUnwindableNow(l, 1_100)).toBe(false)
	})
	it('Stuck with its pool reclaimed in full: the button shows at once, as the contract allows', () => {
		const l = launch({ state: 'Stuck' as Launch['state'], step: 'AddLiquidity', failed_since: 100, graduation_timeout_blocks: 1_000 })
		expect(contractUnwindAllowed(l, 101)).toBe(true)
		expect(isUnwindableNow(l, 101)).toBe(true)
	})
	it.each([
		['Ready', 'WrapVara', {}],
		['Graduating', 'FindOrCreatePair', {}],
		['Failed', 'ApproveToken', { failed_since: 7 * DAY, graduation_timeout_blocks: 86_400 }],
	] as const)('%s past its listing deadline: Unwind shows, Complete graduation does not (no dead end)', (state, step, over) => {
		const l = launch({ state, step, ready_at: 10, fail_retryable: true, ...over })
		const head = 10 + 7 * DAY
		expect(contractUnwindAllowed(l, head)).toBe(true)
		expect(isUnwindableNow(l, head)).toBe(true)
		expect(contractGraduateRefusedByDeadline(l, head)).toBe(true)
		expect(canGraduateNow(l, head)).toBe(false)
		// One block earlier the launch still graduates and is not unwindable.
		expect(canGraduateNow(l, head - 1)).toBe(true)
		expect(isUnwindableNow(l, head - 1)).toBe(state === 'Failed' && head - 1 >= 7 * DAY + 86_400)
	})

	it('agrees with the transcription over a sweep of states, steps, blocks and flags', () => {
		const states = ['Trading', 'Ready', 'Graduating', 'Failed', 'Stuck', 'Graduated', 'Aborted', 'Spawning']
		const steps = [...BEFORE_DEPOSIT, 'BurnLp', 'UnlockTransfers', 'Settle', 'Done']
		let checked = 0
		for (const state of states)
			for (const step of steps)
				for (const failed_since of [null, 100, 5_000])
					for (const pool_written_off of [BigInt(0), BigInt(9)])
						for (const liquidity_added of [false, true])
							for (const head of [0, 150, 699, 700, 1_149, 1_150, 5_049, 5_050, 6_000, 20_000]) {
								const l = launch({
									state: state as Launch['state'],
									step: step as Launch['step'],
									ready_at: 100,
									listing_deadline_blocks: 600,
									graduation_timeout_blocks: 50,
									stuck_timeout_blocks: 1_050,
									failed_since,
									pool_written_off,
									liquidity_added,
								})
								expect(unwindAllowed(l, head), `${state}/${step}/${failed_since}/${pool_written_off}/${liquidity_added}@${head}`).toBe(
									contractUnwindAllowed(l, head)
								)
								checked++
							}
		expect(checked).toBe(8 * 9 * 3 * 2 * 2 * 10)
	})
})

describe('G3-FE-03: Reclaim is offered where the contract books one', () => {
	it('on a Stuck or unwound launch with pool still written off, and nowhere else', () => {
		const base = { pool_written_off: BigInt(5) }
		expect(canReclaim(makeLaunch({ ...base, state: 'Stuck' as Launch['state'] }), 10)).toBe(true)
		expect(canReclaim(makeLaunch({ ...base, state: 'Aborted' }), 10)).toBe(true)
		expect(canReclaim(makeLaunch({ ...base, state: 'Aborted', pool_written_off: BigInt(0) }), 10)).toBe(false)
		for (const state of ['Trading', 'Ready', 'Graduating', 'Failed', 'Graduated'] as const)
			expect(canReclaim(makeLaunch({ ...base, state }), 10)).toBe(false)
		// A held lock makes `reclaim` panic `GraduationInProgress`.
		expect(canReclaim(makeLaunch({ ...base, state: 'Aborted', lock: true, lock_expires_at: 20 }), 10)).toBe(false)
	})
})
