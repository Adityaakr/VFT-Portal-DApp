import { CURVE, LAUNCHPAD } from '@/lib/consts'
import { formatUnits, parseUnits } from '@/lib/utils'
import type { Launch, LaunchState, Quote } from '@/lib/sails/launchpad'

export type CurveStatus = LaunchState

/** sails-js returns numbers as number | string | bigint; normalise once at the edge. */
export const big = (v: number | string | bigint | null | undefined): bigint =>
	v === null || v === undefined ? BigInt(0) : BigInt(v)

export const formatVara = (planck: bigint, digits = 4) => {
	const full = formatUnits(planck, CURVE.VARA_DECIMALS)
	const [int, frac = ''] = full.split('.')
	const trimmed = frac.slice(0, digits).replace(/0+$/, '')
	return trimmed ? `${int}.${trimmed}` : int
}

/** `decimals` comes from the launchpad's on-chain config; the constant is only a display fallback. */
export const formatTokens = (units: bigint, digits = 2, decimals: number = CURVE.TOKEN_DECIMALS) => {
	const full = formatUnits(units, decimals)
	const [int, frac = ''] = full.split('.')
	const withSep = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
	const trimmed = frac.slice(0, digits).replace(/0+$/, '')
	return trimmed ? `${withSep}.${trimmed}` : withSep
}

export const parseVara = (value: string) => parseUnits(value || '0', CURVE.VARA_DECIMALS)
export const parseTokens = (value: string, decimals: number = CURVE.TOKEN_DECIMALS) =>
	parseUnits(value || '0', decimals)

/** Spot price in planck per whole token, from the launch's virtual reserves. */
export const spotPricePlanck = (launch: Launch): bigint => {
	const vt = big(launch.virtual_tokens)
	if (vt === BigInt(0)) return BigInt(0)
	// Always the 1e18 scale of `price_after_e18`, whatever the token's decimals, so the two compare.
	return (big(launch.virtual_vara) * BigInt(10) ** BigInt(18)) / vt
}

/** `price_after_e18` is planck per token base unit times 1e18, i.e. planck per whole token. */
export const priceE18ToPlanckPerToken = (priceE18: bigint) => priceE18

export const soldTokens = (launch: Launch) =>
	big(launch.curve_supply) - big(launch.real_remaining)

export const progressBps = (launch: Launch): number => {
	const supply = big(launch.curve_supply)
	if (supply === BigInt(0)) return 0
	return Number((soldTokens(launch) * BigInt(10000)) / supply)
}

/** Mirrors `Launch::lock_held`: a lock past `lock_expires_at` was abandoned and no longer blocks.
 * Without a head block the lock is taken at face value. */
export const lockHeld = (launch: Launch, headBlock?: number) =>
	launch.lock && (headBlock === undefined || headBlock < Number(launch.lock_expires_at))

export const isTradable = (launch: Launch | null | undefined, headBlock?: number) =>
	!!launch && launch.state === 'Trading' && !launch.busy && !lockHeld(launch, headBlock)

/**
 * States in which `sell` is a fee-free, pro-rata redemption of the VARA the launch still holds:
 * an unwound graduation (`Aborted`). The contract prices it; the UI always shows the on-chain
 * `quote_sell`. A `Stuck` launch (the pair kept the pool) has no exit until it is unwound.
 */
const REDEEM_STATES = ['Aborted']
export const isRedeemState = (launch: Launch | null | undefined) => !!launch && REDEEM_STATES.includes(String(launch.state))

export const canSell = (launch: Launch | null | undefined, headBlock?: number) =>
	!!launch && (launch.state === 'Trading' || isRedeemState(launch)) && !launch.busy && !lockHeld(launch, headBlock)

/** A trade whose token transfer never settled: flagged stuck, or past the block it could still
 * be waiting on. Anyone may send `reconcile` for it (mirrors the keeper's rule). */
export const isReconcilable = (launch: Launch, headBlock?: number) =>
	!!launch.busy && (launch.busy.stuck || (headBlock !== undefined && headBlock >= Number(launch.busy.expires_at)))

/** Steps before the deposit into the pair (mirrors `GradStep::is_before_deposit`). */
const BEFORE_DEPOSIT_STEPS = ['WrapVara', 'FindOrCreatePair', 'ApproveToken', 'ApproveWvara', 'AddLiquidity']

/** Mirrors `Launch::is_unwindable`: the pool has not reached the pair, so it can still go back to the holders. */
export const poolNotDeposited = (launch: Launch) =>
	BEFORE_DEPOSIT_STEPS.includes(String(launch.step)) && !launch.liquidity_added && launch.pre_add_balances === null

/**
 * Mirrors `Launch::listing_deadline` (OD-3): `listing_deadline_blocks` after the launch became
 * `Ready`, plus the blocks a graduation call that could not finish its step held the launch while
 * another `Graduate` was refused (`listing_extension`, G3 N-5).
 */
export const listingDeadline = (launch: Launch) =>
	Number(launch.ready_at) + Number(launch.listing_deadline_blocks) + Number(launch.listing_extension ?? 0)

/** Mirrors `Launch::listing_deadline_passed`. */
export const listingDeadlinePassed = (launch: Launch, headBlock: number) => headBlock >= listingDeadline(launch)

/**
 * Graduation is permissionless: anyone may send `graduate` while a step is waiting to run. Past
 * the listing deadline the contract refuses a step before the deposit (`ListingDeadlinePassed`),
 * so the site offers the unwind instead (G3-FE-02).
 */
export const canGraduateNow = (launch: Launch, headBlock?: number) =>
	!launch.busy &&
	!lockHeld(launch, headBlock) &&
	(launch.state === 'Ready' || launch.state === 'Graduating' || (launch.state === 'Failed' && launch.fail_retryable)) &&
	!(headBlock !== undefined && listingDeadlinePassed(launch, headBlock) && poolNotDeposited(launch))

/** Curve tokens move only to and from the launchpad until they graduate. */
export const isTransferLocked = (launch: Launch | null | undefined) => !!launch && launch.state !== 'Graduated'

export const minOutWithSlippage = (amountOut: bigint, slippageBps: number) =>
	amountOut - (amountOut * BigInt(slippageBps)) / BigInt(10000)

export const quoteOut = (quote: Quote | undefined) => (quote ? big(quote.amount_out) : BigInt(0))

const rivrdexBase = () => LAUNCHPAD.RIVRDEX_APP.replace(/\/+$/, '')

/** RivrDEX pool page for a graduated token's pair. */
export const rivrdexPoolUrl = (pair: string) => `${rivrdexBase()}/pool/${encodeURIComponent(pair)}`

/**
 * RivrDEX trade page for a graduated token. RivrDEX documents no deep-link scheme, so the token
 * and its pair travel as query parameters; update this once RivrDEX confirms one.
 */
export const rivrdexTradeUrl = (token: string, pair: string) =>
	`${rivrdexBase()}/trade?token=${encodeURIComponent(token)}&pair=${encodeURIComponent(pair)}`

export const STATUS_LABEL: Record<CurveStatus | 'Stuck', string> = {
	Trading: 'On curve',
	Ready: 'Curve complete',
	Graduating: 'Graduating',
	Graduated: 'Graduated',
	Failed: 'Graduation paused',
	Aborted: 'Redeem only',
	Stuck: 'Graduation stuck',
	// Never shown by `LaunchInfo` or the listings; here for the type (RCB-09).
	Spawning: 'Launching',
}

/** Label of a launch state; a state this build does not know yet gets a neutral label, not a crash. */
export const statusLabel = (state: unknown): string =>
	(STATUS_LABEL as Record<string, string>)[String(state)] ?? 'Closed'

export const GRAD_STEP_INDEX: Record<string, number> = {
	WrapVara: 1,
	FindOrCreatePair: 2,
	ApproveToken: 3,
	ApproveWvara: 4,
	AddLiquidity: 5,
	BurnLp: 6,
	UnlockTransfers: 7,
	RevokeMinter: 8,
	RevokeBurner: 9,
	RevokeAdmin: 10,
	Settle: 11,
	Done: 11,
}
export const GRAD_STEPS_TOTAL = 11

/**
 * Mirrors `Launch::unwind_allowed` (state.rs) line for line, all frozen per launch:
 * - `Ready`, `Graduating`, `Failed` with the pool not deposited: a `Failed` launch once its
 *   graduation timeout has passed since the first failure; any of them once the listing deadline
 *   has passed since `Ready` (OD-3).
 * - `Stuck`: once the stuck timeout has passed since the failure, or at once when `Reclaim` has
 *   booked the whole written-off pool (OD-4).
 */
export const unwindAllowed = (launch: Launch, headBlock: number) => {
	const sinceFailure = (wait: number) =>
		launch.failed_since !== null && launch.failed_since !== undefined && headBlock >= Number(launch.failed_since) + wait
	switch (String(launch.state)) {
		case 'Ready':
		case 'Graduating':
		case 'Failed': {
			const failedForGood = launch.state === 'Failed' && sinceFailure(Number(launch.graduation_timeout_blocks))
			return poolNotDeposited(launch) && (failedForGood || listingDeadlinePassed(launch, headBlock))
		}
		case 'Stuck':
			return big(launch.pool_written_off) === BigInt(0) || sinceFailure(Number(launch.stuck_timeout_blocks))
		default:
			return false
	}
}

/**
 * The unwind button shows only when the contract's `unwind` will run: `unwind_allowed`, and no
 * lock or trade in flight (`GraduationInProgress`). Without a head block nothing is offered
 * (G3-FE-02: it used to follow the old rule and missed the listing deadline and stuck timeout).
 */
export const isUnwindableNow = (launch: Launch, headBlock?: number) =>
	headBlock !== undefined && !lockHeld(launch, headBlock) && !launch.busy && unwindAllowed(launch, headBlock)

/**
 * `Reclaim` can book something for this launch: its pool was written off (`Stuck`, or unwound
 * from `Stuck`) and not all of it has come back. Whether RivrDEX returned it is only known on
 * chain; the contract answers `NotReclaimable` otherwise, changing nothing (RCA-04, OD-4).
 */
export const canReclaim = (launch: Launch, headBlock?: number) =>
	(String(launch.state) === 'Stuck' || launch.state === 'Aborted') &&
	big(launch.pool_written_off) > BigInt(0) &&
	!lockHeld(launch, headBlock)
