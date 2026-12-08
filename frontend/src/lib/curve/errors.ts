/**
 * Readable text for the launchpad's and the curve token's error keys (audit P4C-15: users saw raw
 * keys such as `transferFailed`). Panics arrive as text containing the key; `LaunchpadError`
 * results arrive as `{ variant: value }` with lower-camel variant names (sails-js).
 */

export const CONTRACT_ERRORS: Record<string, string> = {
	// Launch
	BadName:
		'The name was refused: use 1 to 64 Latin letters, digits, spaces and . , \' & ! ? -, starting with a letter or digit.',
	BadSymbol: 'The symbol was refused: use 1 to 16 Latin letters or digits.',
	ReservedName:
		'This name or symbol is reserved: it matches a platform, chain or well-known asset name (such as VARA, wVARA, RivrDEX, USDT, BTC or Tokenator).',
	BadDescription:
		'The description was refused: at most 500 characters and 20 lines, without invisible, bidi or tag characters, and at most two stacked accents.',
	BadLink:
		'A link was refused: links must be https:// with a plain host name (no user@ part), without spaces, quotes, < >, backslashes or backticks; the image may also be ipfs://<cid>.',
	LinkTooLong: 'A link was refused: links may be at most 256 characters long.',
	NameTaken:
		'A curve token with this name, or one that looks the same, already exists (case, spaces, punctuation, look-alike characters and words like Coin, Token or Official are ignored). Choose another name.',
	SymbolTaken: 'A curve token with this symbol, or one that looks the same (O/0, I/l/1 and so on), already exists. Choose another symbol.',
	DailyLaunchLimit: 'Tokenator has reached its launch limit for today. Your token was not launched; please try again tomorrow.',
	LaunchCooldown: 'This wallet launched a token recently and must wait before launching another.',
	LaunchCapReached: 'The launchpad has reached its maximum number of launches.',
	LowReserve: 'The launchpad’s operating reserve is too low to launch right now. Please try again later.',
	SpawnFailed:
		'The token program could not be created, so nothing was launched. The launch fee and first buy you sent were sent back to you, or, if they could not be sent, are held for you: claim them under My tokens. Please try again.',
	FirstBuySkipped: 'the first buy could not be made and was refunded',
	LaunchFeeRequired:
		'The launch did not carry the launch fee, so nothing was launched. The fee is shown on the launch screen and is paid from your wallet, even when gas is sponsored.',
	LaunchTermsChanged:
		'The launchpad’s terms or launch fee changed since you reviewed them, so nothing was launched and your VARA was returned. Check the new terms and confirm again.',
	// Trading
	BuysPaused: 'Buying is paused by the launchpad admin. Selling stays open.',
	SnipeLimit:
		'During the first blocks after a launch (the anti-snipe window) each wallet may buy only a small share of the curve in total, and this buy would go over what is left of it. Buy less, or wait until the window ends.',
	CreatorCap:
		'The creator’s own wallet may hold only a capped share of the curve before graduation, and this buy would go over it. Buy less.',
	BelowMinTrade: 'The amount is below the minimum trade.',
	Slippage: 'The price moved beyond your slippage tolerance, so nothing was traded. Check the new quote and try again.',
	DeadlineExpired: 'The trade was not included in time and expired. Nothing was traded; please try again.',
	TradeInProgress: 'Another trade on this token is settling. Try again in a few seconds.',
	NotTrading: 'This token is not trading on the curve any more.',
	ZeroInput: 'Enter an amount.',
	ZeroOutput: 'The amount is too small to get anything back.',
	EscrowExhausted: 'The curve does not hold enough VARA for this sale.',
	SellBelowExistentialDeposit:
		'This sale would pay less than the network’s existential deposit (1 VARA). Sell a larger amount, or sell everything you hold: a full exit below 1 VARA is kept for you and can be claimed with your other small amounts.',
	TransferFailed: 'The token transfer failed, so the trade was reverted. Check your balance and approval and try again.',
	TradeStuck: 'The token transfer did not settle in time. The trade is marked stuck; anyone can resolve it from the token page.',
	TransfersLocked: 'Curve tokens cannot be sent between wallets before the token graduates.',
	// Graduation, unwind, reconcile
	GraduationInProgress: 'A graduation step is already running for this token. Try again in a minute.',
	NotGraduating: 'This token is not graduating.',
	NotRetryable: 'This graduation step cannot be retried.',
	ListingDeadlinePassed:
		'This token’s listing deadline has passed before its pool reached RivrDEX, so it can no longer be listed. Nothing was changed: it can now be unwound, and holders redeem their share of the curve’s VARA.',
	NotUnwindable:
		'This graduation cannot be unwound yet. A launch whose pool is not on RivrDEX can be unwound after a failure has lasted its timeout, or once its listing deadline has passed; a launch whose pool is stuck in the pair, once RivrDEX has returned it or its stuck timeout has passed.',
	NotReclaimable:
		'There is no returned pool to book for this token: RivrDEX has not sent its pool back to the launchpad, or it was already booked. Nothing was changed.',
	GraduationFailed: 'A graduation step failed.',
	NotStuck: 'There is no stuck trade to resolve.',
	ReconcileInProgress: 'The stuck trade is already being resolved.',
	Unreconcilable: 'The stuck trade cannot be resolved yet.',
	NoDeferredBurn: 'This token has no pending LP burn: it has already been done.',
	// Claims and payouts
	NothingToClaim: 'There is nothing to claim.',
	BelowExistentialDeposit:
		'The amount is below the network’s existential deposit, which cannot be sent to an account. It is kept for you and can be claimed once your pending amounts for this token reach the deposit.',
	// Generic
	InsufficientGas: 'The message did not carry enough gas for this step. Nothing was changed; please try again.',
	Unauthorized: 'This account is not allowed to do that.',
	ValueNotAccepted: 'This call does not take VARA.',
	LaunchNotFound: 'This token is not a launch of this launchpad.',
	ImmutableConfig: 'That part of the launchpad config cannot be changed.',
	BadConfig: 'The launchpad config was refused.',
	CurveParams: 'The launchpad config cannot make a curve.',
	RaiseBelowGraduationFee: 'The raise target is below the graduation fee.',
	ReplyDepositFailed: 'A reply deposit failed. Please try again.',
	ReplyWaitFailed: 'Waiting for a reply failed. Please try again.',
	LiabilityOverflow: 'The launchpad’s books refused this operation.',
	LiabilityUnderflow: 'The launchpad’s books refused this operation.',
	NotPendingAdmin: 'This account is not the nominated admin.',
	// Admin timelock (H-03, M-06)
	ChangeNotFound: 'There is no queued change with this id.',
	ChangeNotReady: 'This change is still in its 24-hour waiting period.',
	ChangeExpired: 'This change was not applied within its window and has lapsed; it has to be queued again.',
	TooManyQueuedChanges: 'Too many changes are queued; apply or cancel one first.',
	ZeroAddress: 'The zero address cannot be used here.',
}

const KEYS = Object.keys(CONTRACT_ERRORS).sort((a, b) => b.length - a.length)
const KEY_PATTERN = new RegExp(`\\b(${KEYS.join('|')})\\b`, 'i')
const byLowerKey = new Map(KEYS.map((k) => [k.toLowerCase(), k]))

/** The known error key in `text` (a panic message, an error string), if any. */
export function contractErrorKey(text: string): string | undefined {
	const match = KEY_PATTERN.exec(text)
	return match ? byLowerKey.get(match[1].toLowerCase()) : undefined
}

/** Readable text for a panic or error message; the original text when no key is known. */
export function explainContractError(text: string): string {
	const key = contractErrorKey(text)
	return key ? CONTRACT_ERRORS[key] : text
}

/** An error whose message is already readable (mapped from a contract key or written for users). */
export class ContractError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'ContractError'
	}
}

const READABLE = new Set(['ContractError', 'WouldFailError', 'TimeoutError'])

/** The raw text of a thrown value, for matching error keys. */
export const rawErrorText = (e: unknown): string =>
	e instanceof Error ? e.message : typeof e === 'string' ? e : (JSON.stringify(e) ?? String(e))

/** Readable text for a `LaunchpadError` result (or any thrown value). */
export function describeError(err: unknown): string {
	if (typeof err === 'string') return explainContractError(err)
	if (err instanceof Error) return READABLE.has(err.name) ? err.message : explainContractError(err.message)
	if (err && typeof err === 'object') {
		const [variant, value] = Object.entries(err as Record<string, unknown>)[0] ?? ['Error', null]
		const key = byLowerKey.get(variant.toLowerCase())
		if (value && typeof value === 'object' && 'reason' in value) {
			const v = value as { step?: unknown; reason?: unknown; retryable?: unknown }
			const reason = String(v.reason ?? '').slice(0, 160)
			return `Graduation step ${String(v.step)} failed${reason ? `: ${explainContractError(reason)}` : ''}${v.retryable ? ' Anyone can retry it.' : ''}`
		}
		if (key) return CONTRACT_ERRORS[key]
		return value ? `${variant}: ${String(value)}` : variant
	}
	return String(err)
}

/** A `BurnDeferredLp` that ran but could not burn (P3-04): the LP token is most likely still paused. */
export const LP_BURN_STILL_PENDING =
	'The LP burn could not finish, most likely because RivrDEX still has the LP token paused. Nothing changed; anyone can try again later.'

/** Readable text for a `BurnDeferredLp` error result. */
export function deferredBurnError(err: unknown): string {
	const value = err && typeof err === 'object' ? Object.values(err as Record<string, unknown>)[0] : undefined
	if (value && typeof value === 'object' && 'reason' in value) {
		const reason = String((value as { reason?: unknown }).reason ?? '').slice(0, 120)
		return reason ? `${LP_BURN_STILL_PENDING} (${reason})` : LP_BURN_STILL_PENDING
	}
	return describeError(err)
}
