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
/**
 * The widget action of the voucher request's Turnstile check (re-check RCD-09). The page renders
 * the voucher widget with `action: 'voucher'` and `cdata: <the wallet's 0x public key>`, so a
 * token solved for the upload widget, or for another wallet, is refused.
 */
export const VOUCHER_ACTION = 'voucher'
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
	timeoutMs = TURNSTILE_TIMEOUT_MS,
	hostnames: readonly string[] = [],
	/** What the token must have been solved for: the widget's action and its cdata (RCD-09). */
	expect: { action?: string; cdata?: string } = {}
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
		const answer = JSON.parse(text) as { success?: unknown; hostname?: unknown; action?: unknown; cdata?: unknown; 'error-codes'?: unknown }
		if (answer?.success === true) {
			// A token is good for any site that shows the widget with our site key; only one solved
			// on our own pages counts (review 2026-12-04, R-09).
			const hostname = typeof answer.hostname === 'string' ? answer.hostname.toLowerCase() : ''
			if (hostnames.length && !hostnames.includes(hostname)) {
				onError(`siteverify token solved on hostname "${hostname.slice(0, 100)}", not one of ALLOWED_ORIGINS`)
				return 'invalid'
			}
			// A token solved for another widget of the same site key (the image upload) or for
			// another wallet is not this request's human check (re-check RCD-09).
			if (expect.action !== undefined && answer.action !== expect.action) {
				onError(`siteverify token solved for action "${String(answer.action ?? '').slice(0, 40)}", not "${expect.action}"`)
				return 'invalid'
			}
			if (expect.cdata !== undefined && (typeof answer.cdata !== 'string' || answer.cdata.toLowerCase() !== expect.cdata.toLowerCase())) {
				onError('siteverify token was solved for another wallet (cdata does not match)')
				return 'invalid'
			}
			return 'ok'
		}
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
	/** `wallet`: the 0x public key the request is for; the token's cdata must name it (RCD-09). */
	| { mode: 'on'; verify: (token: string, remoteIp: string, wallet?: string) => Promise<TurnstileOutcome> }
	| { mode: 'off' }
	| { mode: 'missing' }

/** Cloudflare's test secrets answer for every site with hostname example.com: no check with them. */
function isTestSecret(secret: string): boolean {
	return /^[123]x0{31}AA$/.test(secret)
}

export function turnstileGate(
	cfg: { turnstileSecret?: string; production: boolean; allowWithoutTurnstile: boolean; origins?: readonly string[] },
	log: { info: (m: string) => void; error: (m: string) => void } = { info: console.log, error: console.error },
	fetchImpl: FetchLike = fetch
): TurnstileGate {
	const secret = cfg.turnstileSecret
	// Cloudflare's always-pass test secret checks nothing: in production it counts as no secret.
	if (secret && isTestSecret(secret) && cfg.production) {
		log.error(
			"[voucher] ERROR TURNSTILE_SECRET is one of Cloudflare's test secrets, which check nothing; in production " +
				'voucher issuing is OFF (every POST /voucher gets 503) until a real secret is set. The keeper is not affected.'
		)
		return { mode: 'missing' }
	}
	if (secret) {
		// The widget runs on the frontend's pages: ALLOWED_ORIGINS names them.
		const hostnames = isTestSecret(secret) ? [] : (cfg.origins ?? []).map((o) => new URL(o).hostname)
		log.info(
			`[voucher] Turnstile is on: POST /voucher needs a turnstileToken that Cloudflare accepts` +
				(hostnames.length ? `, solved on ${hostnames.join(', ')}` : '')
		)
		// Cloudflare's test secrets answer with no action and no cdata: nothing to bind them to.
		const bind = !isTestSecret(secret)
		return {
			mode: 'on',
			verify: (token, remoteIp, wallet) =>
				verifyTurnstile(
					secret,
					token,
					remoteIp,
					fetchImpl,
					(m) => log.error(`[voucher] Turnstile ${m}`),
					TURNSTILE_TIMEOUT_MS,
					hostnames,
					bind ? { action: VOUCHER_ACTION, cdata: wallet } : {}
				),
		}
	}
	if (cfg.production && !cfg.allowWithoutTurnstile) {
		log.error(
			'[voucher] ERROR TURNSTILE_SECRET is not set in production (NODE_ENV=production or a public chain): voucher issuing is OFF (every POST /voucher ' +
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
