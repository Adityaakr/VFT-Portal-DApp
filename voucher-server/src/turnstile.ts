import { describeError } from './util.ts'

/**
 * Cloudflare Turnstile on `POST /voucher` (M-20, P4A-02). Wallet keys are free, so a captcha is
 * what makes each voucher cost a person some effort. Mirrors pinata-proxy/src/turnstile.ts: a
 * Cloudflare that cannot answer is `unavailable`, never `ok` (fail closed).
 */
export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
export const TURNSTILE_TIMEOUT_MS = 5000
/** A Turnstile token is at most 2048 characters. */
export const TURNSTILE_TOKEN_MAX = 2048
/** siteverify answers are a few hundred bytes; anything far larger is not one. */
const MAX_ANSWER_CHARS = 64 * 1024

export type TurnstileOutcome = 'ok' | 'invalid' | 'unavailable'

/** The part of `fetch` used here, so tests can stub it. */
export type FetchLike = (
	url: string,
	init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<{ status: number; text: () => Promise<string> }>

/**
 * Asks Cloudflare whether `token` is good. Network trouble, a timeout, a non-200 answer or a
 * refusal that is our fault (bad secret, Cloudflare internal error) are `unavailable`; only a
 * token Cloudflare looked at and refused is `invalid`. `onError` never receives the secret.
 */
export async function verifyTurnstile(
	secret: string,
	token: string,
	remoteIp: string | undefined,
	fetchImpl: FetchLike = fetch,
	onError: (message: string) => void = () => {},
	timeoutMs = TURNSTILE_TIMEOUT_MS
): Promise<TurnstileOutcome> {
	const form = new URLSearchParams({ secret, response: token })
	if (remoteIp) form.set('remoteip', remoteIp)
	try {
		const res = await fetchImpl(TURNSTILE_VERIFY_URL, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: form.toString(),
			// Wall-clock deadline for the whole exchange, body included.
			signal: AbortSignal.timeout(timeoutMs),
		})
		if (res.status !== 200) {
			onError(`siteverify answered HTTP ${res.status}`)
			return 'unavailable'
		}
		const text = await res.text()
		if (text.length > MAX_ANSWER_CHARS) {
			onError('siteverify answer too large')
			return 'unavailable'
		}
		const answer = JSON.parse(text) as { success?: unknown; 'error-codes'?: unknown }
		if (answer?.success === true) return 'ok'
		const codes = Array.isArray(answer?.['error-codes']) ? answer['error-codes'].map(String) : []
		// A bad secret or a Cloudflare fault is our problem, not the client's.
		if (codes.some((c) => c === 'invalid-input-secret' || c === 'missing-input-secret' || c === 'internal-error')) {
			onError(`siteverify refused: ${codes.join(',')}`)
			return 'unavailable'
		}
		return 'invalid'
	} catch (e) {
		onError(`siteverify failed: ${describeError(e)}`)
		return 'unavailable'
	}
}

/**
 * Whether `POST /voucher` checks Turnstile:
 * - `on`: TURNSTILE_SECRET is set; every request needs a token Cloudflare accepts.
 * - `off`: no secret outside production, or ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes set on purpose.
 * - `missing`: production without a secret and without the override. Issuing is off (503); the
 *   keeper and /health keep running.
 */
export type TurnstileGate =
	| { mode: 'on'; verify: (token: string, remoteIp: string) => Promise<TurnstileOutcome> }
	| { mode: 'off' }
	| { mode: 'missing' }

export function turnstileGate(
	cfg: { turnstileSecret?: string; production: boolean; allowWithoutTurnstile: boolean },
	log: { info: (m: string) => void; error: (m: string) => void } = { info: console.log, error: console.error },
	fetchImpl: FetchLike = fetch
): TurnstileGate {
	const secret = cfg.turnstileSecret
	if (secret) {
		log.info('[voucher] Turnstile is on: POST /voucher needs a turnstileToken that Cloudflare accepts')
		return {
			mode: 'on',
			verify: (token, remoteIp) =>
				verifyTurnstile(secret, token, remoteIp, fetchImpl, (m) => log.error(`[voucher] Turnstile ${m}`)),
		}
	}
	if (cfg.production && !cfg.allowWithoutTurnstile) {
		log.error(
			'[voucher] ERROR TURNSTILE_SECRET is not set and NODE_ENV=production: voucher issuing is OFF (every POST /voucher ' +
				'gets 503). Set TURNSTILE_SECRET (and NEXT_PUBLIC_TURNSTILE_SITE_KEY in the frontend), or set ' +
				'ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes to issue without the check. The keeper is not affected.'
		)
		return { mode: 'missing' }
	}
	log.info(
		cfg.production
			? '[voucher] WARNING ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes: vouchers are issued without a Turnstile check'
			: '[voucher] TURNSTILE_SECRET is not set: vouchers are issued without a Turnstile check (not production)'
	)
	return { mode: 'off' }
}
