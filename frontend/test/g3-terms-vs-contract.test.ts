// G3 N-4 and N-5 (G4 port of the reviewer's `g3_disclosures_vs_contract.test.ts`, the
// LAUNCH_FEE_AND_CAPS and delay parts; the unwind, Reclaim and Graduation-change parts are in
// `g3-site.test.ts`). The reviewer's cases passed while the signed launch terms said four things
// the contract did not do. Here each statement is pinned next to the contract code that now does
// it, and next to the frontend logic that mirrors it. The gtests that prove the behaviour on chain
// are named in each case (contracts/launchpad/launchpad/tests/g3_attacks.rs).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { buyCapError, buyCaps } from '@/lib/curve/caps'
import { GRADUATION_DELAY_RISK, LAUNCH_FEE_AND_CAPS, STUCK_POOL_RISK, launchFeeText } from '@/lib/curve/disclosures'
import { listingDeadline, listingDeadlinePassed } from '@/lib/curve'
import { frozenTermsMismatch, parseLaunchpadConfig } from '@/lib/curve/terms'
import { makeLaunch } from './fixtures/launch'

const contract = (file: string) => readFileSync(`${__dirname}/../../contracts/launchpad/launchpad/app/src/${file}`, 'utf8')
const service = contract('service.rs')
const state = contract('state.rs')
/** The source of `fn name(` up to its closing brace at the same indentation. */
const fnBody = (src: string, name: string) => {
	const start = src.search(new RegExp(`\\bfn ${name}\\(`))
	expect(start, name).toBeGreaterThan(-1)
	const lineStart = src.lastIndexOf('\n', start) + 1
	const indent = /^\s*/.exec(src.slice(lineStart, start))![0]
	const end = src.indexOf(`\n${indent}}\n`, start)
	expect(end, name).toBeGreaterThan(start)
	return src.slice(start, end)
}

const E18 = BigInt(10) ** BigInt(18)
const VARA = BigInt(10) ** BigInt(12)
const CAP = BigInt(8_000_000) * E18
const WALLET = `0x${'9'.repeat(64)}`

describe('G3 N-4: the signed launch terms match the contract', () => {
	it('(1) each wallet may buy only a capped share in total: check_buy_caps adds what the wallet bought in the window (g3_rcb04_…)', () => {
		expect(LAUNCH_FEE_AND_CAPS).toMatch(/each wallet may buy only a capped share of the curve in total/)
		const check = fnBody(service, 'check_buy_caps')
		expect(check).toMatch(/now < st\.snipe_end\(launch, now\)/)
		expect(check).toMatch(/snipe_bought_by\(launch\.token, buyer\)\.saturating_add\(tokens_out\) > launch\.snipe_max_tokens/)
		// The trade panel refuses the same: ten buys at the cap from one wallet are not ten caps.
		const l = makeLaunch({ snipe_until: 1_020, snipe_max_tokens: CAP })
		let bought = BigInt(0)
		let refused = 0
		for (let block = 1_000; block < 1_010; block++) {
			const caps = buyCaps(l, WALLET, block, bought)
			if (buyCapError(caps, CAP / BigInt(4)) === 'SnipeLimit') refused++
			else bought += CAP / BigInt(4)
		}
		expect(bought).toBe(CAP)
		expect(refused).toBe(6)
	})

	it('(2) the window’s clock stops while buys are paused: snipe_end adds the paused blocks since the launch', () => {
		expect(LAUNCH_FEE_AND_CAPS).toMatch(/while buys are paused the window’s clock stops/)
		expect(fnBody(state, 'snipe_end')).toMatch(/pause_clock\(now\)\.saturating_sub\(launch\.pause_clock_at_launch\)/)
		expect(fnBody(state, 'set_paused')).toMatch(/paused_since/)
		// LaunchInfo returns the moved end, the frozen length stays what the creator signed.
		expect(service).toMatch(/view\.snipe_until = st\.snipe_end\(l, exec::block_height\(\)\)/)
		const t = parseLaunchpadConfig({
			raise_target_vara: '1414000000000000000', graduation_fee_vara: '235666000000000000', pair_creation_fee_vara: '1000000000000',
			fee_bps: 100, creator_fee_bps: 50, graduation_creator_share_bps: 5000, min_trade_vara: '1000000000000',
			total_supply: '0x033b2e3c9fd0803ce8000000', curve_supply: '0x0295be96e640669720000000', token_decimals: 18,
			graduation_timeout_blocks: 1200, addrs: { treasury: `0x${'a'.repeat(64)}` }, launch_fee_vara: '10000000000000',
			snipe_window_blocks: 20, snipe_max_buy_bps: 100, creator_max_bps: 1000,
			graduation: { listing_deadline_blocks: 201_600, stuck_timeout_blocks: 201_600, pair_settle_blocks: 313 },
		} as never)
		// Only the window is looked at here; the other terms of the fixture may differ.
		const paused = makeLaunch({ created_at: 1_000, snipe_until: 1_020 + 4_000, snipe_window_blocks: 20 } as never)
		expect(frozenTermsMismatch(t, paused)).not.toContain('anti-snipe window')
		expect(frozenTermsMismatch(t, { ...paused, snipe_window_blocks: 40 })).toContain('anti-snipe window')
	})

	it('(3) no launch can be created while buys are paused: Launch refuses before it looks at the first buy (g3_n4_no_launch_…)', () => {
		// G5-A3 (v6): a launch already sent before the pause may still be created, its first buy refunded.
		expect(LAUNCH_FEE_AND_CAPS).toMatch(/and no new launch is accepted \(a launch sent just before the pause may still be created, with its first buy refunded\)/)
		const launch = fnBody(service, 'launch')
		const paused = launch.indexOf('if st.paused_buys {')
		expect(paused).toBeGreaterThan(-1)
		expect(launch.slice(paused, paused + 80)).toMatch(/panic!\("BuysPaused"\)/)
		expect(launch.indexOf('if buy_value != 0')).toBeGreaterThan(paused)
	})

	it('(4) the fee’s first part, up to the existential deposit, refills the reserve (decisions m05, recheck_b_m05)', () => {
		expect(LAUNCH_FEE_AND_CAPS).toMatch(/first part, up to Vara’s existential deposit \(1 VARA\), refills the contract’s operating reserve/)
		expect(service).toMatch(/let to_reserve = fee\.min\(wire::existential_deposit\(\)\);/)
		expect(service).toMatch(/launch\.protocol_fees = fee - to_reserve;/)
		expect(launchFeeText(BigInt(10) * VARA)).toMatch(/up to 1 VARA refills the contract’s operating reserve and the rest goes to the protocol treasury/)
	})
})

describe('G3 N-5: a starved graduation moves the listing deadline, so the delay disclosure says so', () => {
	it('the contract counts the blocks a starved holder kept the lock while a Graduate was refused (g3_n5_…)', () => {
		expect(fnBody(state, 'listing_deadline')).toMatch(/listing_extension/)
		expect(fnBody(state, 'extend_listing')).toMatch(/lock_contested/)
		// G5-A1: the blocks since the previous contest, capped, not only the blocks the lock was held.
		expect(fnBody(state, 'extend_listing')).toMatch(/self\.last_contest_at\.max\(self\.ready_at\)[\s\S]{0,80}\.min\(CONTEST_GAP_CAP_BLOCKS\)/)
		expect(state).toMatch(/pub const CONTEST_GAP_CAP_BLOCKS: u32 = 1_200;/)
		expect(GRADUATION_DELAY_RISK).toMatch(/moves the launch’s listing deadline later by the time since the previous refusal, up to about an hour each time/)
		expect(GRADUATION_DELAY_RISK).toMatch(/If the RivrDEX pool is kept busy until the launch’s listing deadline/)
	})

	it('the site counts the extension like the contract', () => {
		const l = makeLaunch({ state: 'Graduating', step: 'FindOrCreatePair', ready_at: 100, listing_deadline_blocks: 1_000, listing_extension: 250 } as never)
		expect(listingDeadline(l)).toBe(1_350)
		expect(listingDeadlinePassed(l, 1_349)).toBe(false)
		expect(listingDeadlinePassed(l, 1_350)).toBe(true)
	})
})

describe('G3 N-3: Reclaim books only what left the launch’s own pair; case (b) is disclosed', () => {
	it('reclaim_pool bounds the booking by the pinned pair’s drop since the write-off (g2_finding_reclaim_…, g3_reclaim_two_stuck_…)', () => {
		const reclaim = fnBody(service, 'reclaim_pool')
		expect(reclaim).toMatch(/pair_wvara_at_write_off/)
		// G5-A2: or the surplus above every other written-off pool.
		expect(reclaim).toMatch(/let others = st\.written_off_total\.saturating_sub\(owed\);/)
		expect(reclaim).toMatch(/left_pair\.max\(floor\.saturating_sub\(others\)\)/)
		expect(STUCK_POOL_RISK).toMatch(/A launch is booked only what left its own RivrDEX pool after the pool kept it, or VARA the contract holds beyond its books and beyond what every other stuck launch’s pool kept/)
		expect(STUCK_POOL_RISK).toMatch(/whichever is booked first may take the other’s/)
	})
})
