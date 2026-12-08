import type { Launch } from '@/lib/sails/launchpad'

const ZERO = `0x${'0'.repeat(64)}` as const
const E18 = BigInt(10) ** BigInt(18)
const VARA = BigInt(10) ** BigInt(12)

/** A launch as the shipped config creates it (1e9 supply, 800M on the curve, raise 1,414,000 VARA). */
export function makeLaunch(overrides: Partial<Launch> = {}): Launch {
	// Untyped, then cast: it also carries the fields the next generated client adds
	// (`lock_owner`, `deposit_sent_at`), so it compiles before and after the regeneration.
	const base = {
		token: `0x${'1'.repeat(64)}`,
		creator: `0x${'2'.repeat(64)}`,
		name: 'Test Token',
		symbol: 'TEST',
		state: 'Trading',
		step: 'WrapVara',
		v0: BigInt(0),
		t0: BigInt(0),
		virtual_vara: BigInt(1000) * VARA,
		virtual_tokens: BigInt(1_000_000_000) * E18,
		curve_supply: BigInt(800_000_000) * E18,
		real_remaining: BigInt(800_000_000) * E18,
		pool_tokens: BigInt(200_000_000) * E18,
		escrow: BigInt(0),
		pool_vara: BigInt(1_164_193) * VARA,
		graduation_fee: BigInt(235_666) * VARA,
		pair_creation_fee: VARA,
		creator_fees: BigInt(0),
		protocol_fees: BigInt(0),
		trade_seq: BigInt(0),
		busy: null,
		lock: false,
		lock_expires_at: 0,
		pair: ZERO,
		pair_created_by_us: false,
		wvara_is_token0: false,
		wrapped: false,
		liquidity_added: false,
		pre_add_balances: null,
		lp_burned: BigInt(0),
		roles_renounced: false,
		created_at: 1,
		ready_at: 0,
		fail_reason: '',
		fail_retryable: false,
		failed_since: null,
		graduation_timeout_blocks: 1000,
		addrs: { rivr_factory: ZERO, wvara: ZERO, lp_dead: ZERO, treasury: ZERO },
		terms_hash: [],
		fee_bps: 100,
		creator_fee_bps: 50,
		graduation_creator_share_bps: 5000,
		lock_owner: null,
		deposit_sent_at: 0,
		launch_fee: BigInt(0),
		snipe_until: 0,
		snipe_max_tokens: BigInt(0),
		creator_max_tokens: BigInt(800_000_000) * E18,
		creator_bought: BigInt(0),
		lp_burn_deferred: false,
		// Graduation terms and the reclaim books (OD-3, OD-4, RCA-04): 7 days at 3-second blocks.
		listing_deadline_blocks: 201_600,
		stuck_timeout_blocks: 201_600,
		pool_written_off: BigInt(0),
		sold_at_abort: BigInt(0),
		reclaimed: BigInt(0),
	}
	return { ...base, ...overrides } as Launch
}
