/**
 * Why a curve token cannot be sent yet, by launch state (audit re-check RCF-09: the send page said
 * "you can sell it back on the curve" in states where nothing can be sold, and "sending opens when
 * it graduates" for a launch that will never graduate).
 */
export function lockedSendText(state: unknown): string {
	const head = 'This token cannot be sent between wallets until its launch graduates to RivrDEX.'
	switch (String(state ?? '')) {
		case 'Trading':
			return `${head} Until then you can sell it back on the curve.`
		case 'Ready':
		case 'Graduating':
			return `${head} The curve has sold out and the launch is listing on RivrDEX; selling on the curve is closed.`
		case 'Failed':
			return `${head} Its graduation has stopped at a step that can be retried or, once eligible, unwound; selling on the curve is closed until then.`
		case 'Stuck':
			return `${head} Its graduation is stuck: the RivrDEX pool kept the VARA without creating the pool. Selling is closed; the token page says what happens next.`
		case 'Aborted':
			return 'This launch was unwound and will never graduate, so its token cannot be sent. Redeem it for your share of the VARA on the token page.'
		default:
			return `${head} The token page shows what you can do with it now.`
	}
}
