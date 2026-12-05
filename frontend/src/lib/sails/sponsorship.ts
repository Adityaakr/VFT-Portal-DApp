/**
 * The gas-sponsorship request (audit P4A-03). The wallet signs these exact five lines; the voucher
 * server (voucher-server/src/auth.ts `sponsorMessage`) rebuilds them to verify. `chain` and
 * `launchpad` come from the server's `/health` and bind the signature to one deployment, so a
 * signature given to another site or chain is useless here and the reverse.
 */

const HEX32 = /^0x[0-9a-f]{64}$/

export type SponsorRequest = {
	chain: `0x${string}`
	launchpad: `0x${string}`
	address: `0x${string}`
	timestamp: number
}

export function sponsorshipMessage({ chain, launchpad, address, timestamp }: SponsorRequest): string {
	return [
		'Tokenator gas sponsorship',
		`chain: ${chain.toLowerCase()}`,
		`launchpad: ${launchpad.toLowerCase()}`,
		`address: ${address.toLowerCase()}`,
		`timestamp: ${timestamp}`,
	].join('\n')
}

export type VoucherService = { issuer: unknown; genesis: `0x${string}`; launchpad: `0x${string}` }

/**
 * Checks the voucher server's `/health` before anything is signed for it: it must sponsor this
 * app's launchpad on the chain the wallet is connected to. Throws with the reason otherwise.
 */
export function checkVoucherService(
	health: unknown,
	expected: { launchpad: string; genesis: string }
): VoucherService {
	const h = (health ?? {}) as { issuer?: unknown; genesis?: unknown; launchpad?: unknown }
	const genesis = String(h.genesis ?? '').toLowerCase()
	const launchpad = String(h.launchpad ?? '').toLowerCase()
	if (!HEX32.test(genesis) || !HEX32.test(launchpad)) throw new Error('voucher service did not name its chain and launchpad')
	if (launchpad !== expected.launchpad.toLowerCase()) throw new Error('voucher service sponsors a different launchpad')
	if (genesis !== expected.genesis.toLowerCase()) throw new Error('voucher service is on a different chain')
	return { issuer: h.issuer, genesis: genesis as `0x${string}`, launchpad: launchpad as `0x${string}` }
}

/**
 * The Cloudflare Turnstile token to send with a voucher request (audit M-20). Without a site key
 * in this build none is sent and the voucher server decides. With one, the page's widget must
 * have produced a token: a server with a Turnstile secret refuses a request without it, so
 * nothing is signed for it. Tokens are single-use; the caller asks the widget for a new one
 * after every request.
 */
export function voucherCaptcha(siteKey: string, token: string | undefined): string | undefined {
	if (!siteKey.trim()) return undefined
	if (!token) throw new Error('the human check for free gas has not finished')
	return token
}

/**
 * The Turnstile widget of a gas-sponsorship request (re-check RCD-09): the voucher server takes
 * only a token solved for the action `voucher` with the requesting wallet's public key as its
 * cdata (voucher-server/src/turnstile.ts, `VOUCHER_ACTION`), so a token solved elsewhere, or for
 * another wallet, gets no voucher. `decodedAddress` is the wallet's 0x public key.
 */
export const VOUCHER_TURNSTILE_ACTION = 'voucher'
export function voucherWidget(decodedAddress: string | undefined): { action: string; cData?: string } {
	const key = decodedAddress?.toLowerCase()
	return { action: VOUCHER_TURNSTILE_ACTION, ...(key && /^0x[0-9a-f]{64}$/.test(key) ? { cData: key } : {}) }
}

export type VoucherRequest = {
	address: string
	timestamp: number
	signature: string
	chain: `0x${string}`
	launchpad: `0x${string}`
	/** Omitted from the body when undefined or empty. */
	turnstileToken?: string
}

/** The JSON body of `POST /voucher`. */
export function voucherRequestBody({ address, timestamp, signature, chain, launchpad, turnstileToken }: VoucherRequest): string {
	return JSON.stringify({ address, timestamp, signature, chain, launchpad, ...(turnstileToken ? { turnstileToken } : {}) })
}

/**
 * Plain words for a refused `POST /voucher`. A failed human check (403 with a `TURNSTILE_*`
 * code) and sponsorship being unavailable (503) get their own text; anything else shows the
 * server's own short reason.
 */
export function voucherRefusal(status: number, body: unknown): string {
	const b = (body ?? {}) as { error?: unknown; code?: unknown; required?: unknown; launchFee?: unknown }
	const code = refusalCode(body)
	const detail = typeof b.error === 'string' ? b.error.slice(0, 120) : ''
	if (status === 403 && code.startsWith('TURNSTILE_')) return 'the human check did not pass; a new one is asked for your next try'
	if (status === 402 && code === LAUNCH_FEE_UNFUNDED) {
		// A voucher pays gas only: the launch fee and the existential deposit come from the wallet (M-05).
		const required = varaText(b.required)
		const fee = varaText(b.launchFee)
		return `this wallet needs ${required ? `${required} VARA` : 'more VARA'} to launch: the ${fee ? `${fee} VARA ` : ''}launch fee plus the existential deposit. Free gas covers gas only, never the launch fee`
	}
	if (status === 503) return `free gas is unavailable right now${detail ? ` (${detail})` : ''}`
	return detail || `voucher service responded ${status}`
}

/** The voucher server's code for a wallet that cannot pay the launch fee (402). */
export const LAUNCH_FEE_UNFUNDED = 'LAUNCH_FEE_UNFUNDED'

const refusalCode = (body: unknown) => {
	const code = (body as { code?: unknown } | null)?.code
	return typeof code === 'string' ? code : ''
}

/** Planck (a decimal string from the server) as VARA with at most four decimals; '' when it is not a number. */
function varaText(planck: unknown): string {
	if (typeof planck !== 'string' && typeof planck !== 'number') return ''
	try {
		const v = BigInt(planck)
		const unit = BigInt(10) ** BigInt(12)
		const frac = (v % unit).toString().padStart(12, '0').slice(0, 4).replace(/0+$/, '')
		return `${v / unit}${frac ? `.${frac}` : ''}`
	} catch {
		return ''
	}
}

/** A refusal from the voucher server, with its HTTP status and machine-readable code. */
export class VoucherRefused extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string
	) {
		super(message)
		this.name = 'VoucherRefused'
	}
}

/** What the creator is told when a launch cannot be sponsored: the launch goes ahead on their own gas. */
export const sponsorshipFallbackNotice = (reason: string) =>
	`Free gas is not available for this launch: ${reason.slice(0, 120)}. You can still launch by paying your own gas; your wallet now asks you to sign the launch.`

const VOUCHER_ID = /^0x[0-9a-f]{64}$/

type FetchLike = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
	ok: boolean
	status: number
	json: () => Promise<unknown>
}>

/** `POST <base>/voucher`; resolves to the voucher id, or throws with `voucherRefusal`'s words. */
export async function requestVoucher(
	base: string,
	request: VoucherRequest,
	fetchImpl: FetchLike = fetch,
	timeoutMs = 20_000
): Promise<`0x${string}`> {
	const res = await fetchImpl(`${base}/voucher`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: voucherRequestBody(request),
		signal: AbortSignal.timeout(timeoutMs),
	})
	if (!res.ok) {
		const refusal = await res.json().catch(() => null)
		throw new VoucherRefused(voucherRefusal(res.status, refusal), res.status, refusalCode(refusal))
	}
	const body = (await res.json().catch(() => null)) as { voucherId?: unknown } | null
	const voucherId = String(body?.voucherId ?? '').toLowerCase()
	if (!VOUCHER_ID.test(voucherId)) throw new Error('voucher service returned an invalid voucher')
	return voucherId as `0x${string}`
}

/**
 * Thrown by the launch flow when the chain did not take the signed launch (pool refusal, a failed
 * dispatch, a cancelled signature): no message was queued. Errors after the transaction was
 * included are never wrapped, so they are never retried.
 */
export class SubmitError extends Error {
	constructor(readonly detail: string) {
		super(detail)
		this.name = 'SubmitError'
	}
}

/** The text of a chain or wallet error, whatever shape sails-js or the extension gave it. */
const errorDetail = (e: unknown): string => {
	if (e instanceof SubmitError) return e.detail
	if (e instanceof Error) return e.message
	if (typeof e === 'string') return e
	try {
		return JSON.stringify(e) ?? String(e)
	} catch {
		return String(e)
	}
}

const PAYMENT_REFUSAL = /voucher|1010|invalid transaction|inability to pay|payment|insufficient ?balance|balance too low|funds/i
const USER_CANCELLED = /cancel|rejected by (the )?user|user rejected|denied|declined/i

/**
 * True when a launch sent with a voucher was refused because of how it was paid (an expired,
 * spent or unusable voucher, or any fee-payment refusal, re-check RCF-12): nothing was queued,
 * so the launch is retried at once on the creator's own gas. A cancelled signature, a lost reply
 * or a contract refusal is never retried.
 */
export function isVoucherPaymentRefusal(e: unknown): boolean {
	if (!(e instanceof SubmitError)) return false
	const text = errorDetail(e)
	return PAYMENT_REFUSAL.test(text) && !USER_CANCELLED.test(text)
}

/** Vouchers the chain refused in this page session: never offered again, even before they expire (re-check RCF-12). */
export const refusedVouchers = new Set<string>()
