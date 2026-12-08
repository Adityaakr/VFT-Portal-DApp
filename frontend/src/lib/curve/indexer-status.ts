/**
 * The indexer's `CurveStatus` (indexer/schema.graphql). `STUCK` is a live launch with one trade
 * whose transfer timed out; `POOL_STUCK` is the launchpad's `LaunchState::Stuck` (the RivrDEX pair
 * kept the pool's wVARA): no trading and no retry, unwindable after the graduation timeout. A
 * status this build does not know is shown as closed, never as live.
 */
export const CURVE_STATUSES = ['TRADING', 'STUCK', 'READY', 'GRADUATING', 'GRADUATED', 'FAILED', 'ABORTED', 'POOL_STUCK'] as const
export type CurveStatus = (typeof CURVE_STATUSES)[number]

/** Statuses in which the curve still trades (buys and sells). */
export const isLiveStatus = (status: string) => status === 'TRADING' || status === 'STUCK'

export const CURVE_STATUS_LABEL: Record<CurveStatus, string> = {
	TRADING: 'On curve',
	STUCK: 'On curve',
	READY: 'Curve complete',
	GRADUATING: 'Graduating',
	GRADUATED: 'Graduated',
	FAILED: 'Graduation failed',
	ABORTED: 'Redeem only',
	POOL_STUCK: 'Graduation stuck',
}

export const curveStatusLabel = (status: string) => CURVE_STATUS_LABEL[status as CurveStatus] ?? 'Closed'

/** One line for a token page or tooltip. */
export const CURVE_STATUS_HINT: Partial<Record<CurveStatus, string>> = {
	POOL_STUCK: 'Graduation stuck: the RivrDEX pair kept the pool. No trading; anyone can unwind it after its stuck timeout, then holders redeem.',
	FAILED: 'A graduation step failed. Anyone can retry it, or, if no liquidity reached the pool, unwind it after the graduation timeout or once the listing deadline has passed.',
	ABORTED: 'Graduation was unwound. Holders can redeem their tokens for their share of the VARA the curve holds.',
}
