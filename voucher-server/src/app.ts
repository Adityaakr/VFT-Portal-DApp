import type { IncomingMessage, ServerResponse } from 'node:http'
import { decodeAddress } from '@polkadot/util-crypto'

import { ReplayGuard, SIGNATURE_WINDOW_MS, verifySponsorSignature } from './auth.ts'
import { IssueLimiter, SlidingCap, clientIp, ipBucket, ipNetworks, normaliseAddress, proxyWarning } from './rate-limit.ts'
import { type LaunchFeeCheck, formatVara } from './launch-fee.ts'
import { TURNSTILE_TOKEN_MAX, type TurnstileGate } from './turnstile.ts'

/** Requests allowed to wait for the issuer at once; each can take a block or more. */
export const MAX_QUEUED = 20

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly extra: Record<string, unknown> = {}
	) {
		super(message)
	}
}

/**
 * Every JSON reply. A browser may read it only when `origin` (already checked against
 * ALLOWED_ORIGINS) is echoed back; `Vary: Origin` keeps caches from serving one origin's
 * answer to another.
 */
export function json(res: ServerResponse, status: number, body: unknown, origin?: string) {
	res.writeHead(status, {
		'Content-Type': 'application/json',
		Vary: 'Origin',
		...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
	})
	res.end(JSON.stringify(body))
}

export async function readJson(req: IncomingMessage, limit = 4096): Promise<Record<string, unknown>> {
	let size = 0
	const chunks: Buffer[] = []
	for await (const chunk of req) {
		size += (chunk as Buffer).length
		if (size > limit) throw new HttpError(413, 'body too large')
		chunks.push(chunk as Buffer)
	}
	try {
		const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
		return parsed as Record<string, unknown>
	} catch {
		throw new HttpError(400, 'body must be a JSON object')
	}
}

export type HealthInput = {
	connected: boolean
	keeperTickAgeMs: number | null
	keeperMs: number
	keeperCanSend?: boolean
	/** What the keeper itself reports as wrong (budget spent, a launch with no progress, ...). */
	keeperProblems?: string[]
}

/**
 * Why the parts this process runs are not working; empty when they are. The node connection,
 * and for a process that runs the keeper: a pass within the last `max(5 min, 10 intervals)`, a
 * balance that pays for its next message (P4A-09), and none of the keeper's own problems: a
 * spent daily budget, a launch held because its own budget is spent, a launch that makes no
 * progress while the keeper keeps sending for it, stalled finality (re-check RCD-04). An
 * API-only process does not depend on a keeper it does not run (M-19).
 */
export function healthProblems(mode: 'api' | 'keeper' | 'both', s: HealthInput): string[] {
	if (!s.connected) return ['not connected to the node']
	if (mode === 'api') return []
	const out: string[] = []
	if (s.keeperCanSend === false) out.push('the keeper cannot pay for its next message: top it up')
	if (s.keeperTickAgeMs === null || s.keeperTickAgeMs >= Math.max(300_000, 10 * s.keeperMs)) out.push('no recent keeper pass')
	out.push(...(s.keeperProblems ?? []))
	return out
}

/** Whether `healthProblems` finds nothing. */
export function healthy(mode: 'api' | 'keeper' | 'both', s: HealthInput): boolean {
	return healthProblems(mode, s).length === 0
}

/** What the voucher route needs; absent when this process only runs the keeper. */
export type VoucherRoute = {
	/** Genesis hash of the connected chain and the launchpad: both are part of the signed text. */
	genesis: `0x${string}`
	launchpad: `0x${string}`
	proxyHops: number
	durationBlocks: number
	launchGas: bigint
	/** False while the state file is unusable: issuing is off, the rest keeps running. */
	storeOk: () => boolean
	limiter: IssueLimiter
	replays: ReplayGuard
	/** Vouchers per client network per hour. */
	perIp: SlidingCap
	/** Vouchers per hour, all clients together. */
	global: SlidingCap
	/** Every request per client network, counted before the body is even read. */
	attempts: SlidingCap
	/**
	 * Signature checks per network (IPv4 /24, IPv6 /56) and per block (IPv4 /16, IPv6 /48), taken
	 * before the global budget: a sender spread over thousands of addresses meets one small budget
	 * per block and cannot use up the global one (re-check RCD-01).
	 */
	networkChecks: SlidingCap
	blockChecks: SlidingCap
	/** Signature checks, all clients together: bounds the CPU a flood of forged requests takes. */
	verifications: SlidingCap
	/**
	 * A network's first signature check in the minute is counted here instead, a ceiling a few
	 * times `verifications`: a creator, usually alone on its network, is never queued behind a
	 * flood whose networks spend the shared budget with their later checks (RCD-01). Unset: the
	 * shared budget.
	 */
	firstVerifications?: SlidingCap
	/**
	 * Networks that lost their place on `firstVerifications` for the minute: they sent a signature
	 * that did not verify, or a second request refused for the launch fee. A creator whose first,
	 * valid request was refused (402, the wallet was not funded yet) retries on that budget, not
	 * behind a flood on the shared one (G3-D-06); a sender of valid signatures for an unfunded
	 * wallet gets at most two first checks a minute per network, not all of `networkChecks`
	 * (G5-D-02). Unset: only a network's first check of the minute uses it.
	 */
	forged?: SlidingCap
	/** Networks refused for the launch fee (402) in the last minute: the first is forgiven (G5-D-02). */
	unfunded?: SlidingCap
	/**
	 * `off`: no voucher is issued (503 SPONSORSHIP_OFF) and nothing else is looked at. The default
	 * in production until the owners turn sponsorship on (owner decision OD-11, re-check RCD-08).
	 */
	sponsorship: 'on' | 'off'
	/** Cloudflare Turnstile (M-20): checked last, right before issuing (see turnstile.ts). */
	turnstile: TurnstileGate
	/** Whether the wallet can pay the launch fee a voucher cannot carry (M-05, see launch-fee.ts). */
	launchFee: (spender: `0x${string}`) => Promise<LaunchFeeCheck>
	/** Requests waiting for the issuer right now. */
	queued: () => number
	/** Issues one voucher to `spender` (re-checks the wallet limit inside the issuer's queue). */
	issue: (spender: `0x${string}`) => Promise<string>
	/** Short, unreversible tag of a client network for the logs. */
	ipTag: (bucket: string) => string
	log: (msg: string) => void
	error: (msg: string, e: unknown) => void
}

export type AppDeps = {
	origins: string[]
	/** Status and body of `GET /health`. */
	health: () => { status: number; body: Record<string, unknown> }
	voucher?: VoucherRoute
}

/**
 * The `turnstileToken` of a request body. Absent is 403 (the page did not run the widget);
 * present but not a token-shaped string is a malformed body (400).
 */
export function turnstileToken(value: unknown): string {
	if (value === undefined || value === null || value === '') {
		throw new HttpError(403, 'verification required: turnstileToken is missing', { code: 'TURNSTILE_REQUIRED' })
	}
	if (typeof value !== 'string' || value.length > TURNSTILE_TOKEN_MAX) {
		throw new HttpError(400, `turnstileToken must be a string of at most ${TURNSTILE_TOKEN_MAX} characters`, {
			code: 'TURNSTILE_MALFORMED',
		})
	}
	return value
}

/** The HTTP handler of the service: `GET /health` and `POST /voucher`. */
export function createHandler(deps: AppDeps) {
	const warned = new Set<string>()
	return async (req: IncomingMessage, res: ServerResponse) => {
		const origin = req.headers.origin && deps.origins.includes(req.headers.origin) ? req.headers.origin : undefined
		const path = req.url?.split('?')[0]
		if (req.method === 'OPTIONS') {
			res.writeHead(204, {
				Vary: 'Origin',
				...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
				'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
				'Access-Control-Allow-Headers': 'Content-Type',
				'Access-Control-Max-Age': '600',
			})
			return res.end()
		}
		if (path === '/health') {
			// The frontend reads the issuer from here before it asks for a voucher, so a browser
			// on an allowed origin must be able to read it (M-18).
			if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' }, origin)
			const { status, body } = deps.health()
			return json(res, status, body, origin)
		}
		const v = deps.voucher
		if (path !== '/voucher' || req.method !== 'POST' || !v) return json(res, 404, { error: 'not found' }, origin)
		if (req.headers.origin && !origin) return json(res, 403, { error: 'origin not allowed' })

		try {
			if (v.sponsorship === 'off') {
				throw new HttpError(503, 'gas sponsorship is off on this deployment: launch with your own gas', { code: 'SPONSORSHIP_OFF' })
			}
			if (!v.storeOk()) throw new HttpError(503, 'sponsorship is paused')
			if (v.turnstile.mode === 'missing') {
				throw new HttpError(503, 'sponsorship is off: the captcha is not configured', { code: 'TURNSTILE_NOT_CONFIGURED' })
			}
			// Cheapest checks first; the signature and then the Turnstile call, the only costly
			// steps, come last (M-19, M-20).
			const forwarded = req.headers['x-forwarded-for']
			const proxy = proxyWarning(forwarded, v.proxyHops)
			if (proxy && !warned.has(proxy.kind)) {
				warned.add(proxy.kind)
				v.log(`[voucher] WARNING ${proxy.message}`)
			}
			const ip = clientIp(forwarded, req.socket.remoteAddress, v.proxyHops)
			if (!ip) throw new HttpError(400, 'cannot determine the client address')
			const bucket = ipBucket(ip)
			if (!v.attempts.allow(bucket)) throw new HttpError(429, 'too many requests from this network, slow down')
			// Peeks only: these are recorded once the request has passed every check.
			if (v.queued() >= MAX_QUEUED || !v.global.hasRoom('all')) throw new HttpError(503, 'sponsorship is busy, try again later')
			if (!v.perIp.hasRoom(bucket)) throw new HttpError(429, 'too many sponsored launches from this network')

			const body = await readJson(req)
			const spender = normaliseAddress(body.address, (a) => decodeAddress(a))
			if (!spender) throw new HttpError(400, 'invalid address')
			const { timestamp } = body
			const now = Date.now()
			if (!Number.isSafeInteger(timestamp) || Math.abs(now - (timestamp as number)) > SIGNATURE_WINDOW_MS) {
				throw new HttpError(400, 'timestamp must be unix milliseconds within 5 minutes of server time', { serverTime: now })
			}
			// Optional, for a clearer error than "invalid signature" when a client signed for another deployment.
			for (const field of ['chain', 'launchpad'] as const) {
				const expected = field === 'chain' ? v.genesis : v.launchpad
				if (body[field] !== undefined && String(body[field]).toLowerCase() !== expected) {
					throw new HttpError(400, `this service sponsors ${field} ${expected}`, { [field]: expected })
				}
			}
			// Only its shape here; Cloudflare is asked once everything else has passed.
			const captcha = v.turnstile.mode === 'on' ? turnstileToken(body.turnstileToken) : undefined
			// A replayed request is 409 whatever happened to the original; a new request from a
			// wallet that already has its voucher is 429 (P4A-15).
			if (v.replays.seen(spender, timestamp as number)) throw new HttpError(409, 'this signature was already used')
			const wait = v.limiter.retryAfterMs(spender)
			if (wait > 0) throw new HttpError(429, 'one gas-sponsored launch per wallet per day', { retryAfterMs: wait })
			// The network's and its block's share first, then the global budget: a distributed
			// sender exhausts its own blocks, not everyone's (re-check RCD-01).
			const { network, block } = ipNetworks(ip)
			const first = v.forged ? v.forged.count(network) === 0 : v.networkChecks.count(network) === 0
			if (!v.networkChecks.allow(network) || !v.blockChecks.allow(block)) {
				throw new HttpError(429, 'too many requests from this network, slow down')
			}
			const budget = first && v.firstVerifications ? v.firstVerifications : v.verifications
			if (!budget.allow('all')) throw new HttpError(503, 'sponsorship is busy, try again later')
			const request = { chain: v.genesis, launchpad: v.launchpad, address: spender, timestamp: timestamp as number }
			if (!verifySponsorSignature(request, body.signature)) {
				v.forged?.allow(network)
				throw new HttpError(401, 'invalid signature')
			}
			// A voucher pays gas, never value: a wallet that cannot pay the launch fee would only get
			// a failing Launch (M-05). After the signature, so only signed requests cost a balance
			// read; before Turnstile and before any limit is taken, so the refusal uses up nothing.
			let funds: LaunchFeeCheck
			try {
				funds = await v.launchFee(spender)
			} catch (e) {
				v.error('[voucher] cannot check the launch fee', e)
				throw new HttpError(503, 'cannot check the launch fee right now, try again shortly', { code: 'LAUNCH_FEE_UNKNOWN' })
			}
			if (!funds.ok) {
				// One refusal keeps the network's first-check place for the funded retry (G3-D-06);
				// a second one in the minute spends it, so one signed body or wallet replayed from
				// many networks cannot hold the first-check budget (G5-D-02).
				if (v.unfunded && !v.unfunded.allow(network)) v.forged?.allow(network)
				throw new HttpError(
					402,
					// The frontend shows the first 120 characters: the amounts come first.
					`this wallet needs ${formatVara(funds.required)} VARA to launch: free gas pays the gas, not the ` +
						`${formatVara(funds.fee)} VARA launch fee`,
					{
						code: 'LAUNCH_FEE_UNFUNDED',
						launchFee: funds.fee.toString(),
						required: funds.required.toString(),
						balance: funds.balance.toString(),
					}
				)
			}
			// Last check before issuing: a request reaches Cloudflare only with a valid signature,
			// unreplayed, from a wallet and a network under their limits, so it cannot be used to
			// make this service flood Cloudflare. A refused token counts against nothing: the same
			// signed request may be retried with a new token.
			if (v.turnstile.mode === 'on' && captcha !== undefined) {
				const outcome = await v.turnstile.verify(captcha, ip, spender)
				if (outcome === 'unavailable') {
					throw new HttpError(503, 'verification is unavailable, try again shortly', { code: 'TURNSTILE_UNAVAILABLE' })
				}
				if (outcome !== 'ok') {
					throw new HttpError(403, 'verification failed, reload the page and try again', { code: 'TURNSTILE_INVALID' })
				}
			}

			// Only a request that passed everything is counted and remembered (the peeks above were
			// before an await, so the caps are checked again as they are taken).
			if (!v.perIp.allow(bucket)) throw new HttpError(429, 'too many sponsored launches from this network')
			if (!v.global.allow('all')) throw new HttpError(503, 'sponsorship is busy, try again later')
			if (!v.replays.claim(spender, timestamp as number)) throw new HttpError(409, 'this signature was already used')

			let voucherId: string
			try {
				voucherId = await v.issue(spender)
			} catch (e) {
				// The issuer leaves the wallet free only when no voucher can exist: it failed before
				// sending, or the chain refused. Then the network's and the hour's slots go back, so
				// an outage does not use up a network's vouchers (review 2026-12-04, R-10). After a
				// timeout the voucher may exist: the wallet stays held and the slots stay taken.
				if (v.limiter.retryAfterMs(spender) === 0) {
					v.perIp.release(bucket)
					v.global.release('all')
				}
				throw e
			}
			v.log(`[voucher] issued ${voucherId} to ${spender} from ip#${v.ipTag(bucket)}`)
			return json(res, 200, { voucherId, durationBlocks: v.durationBlocks, gasLimit: v.launchGas.toString() }, origin)
		} catch (e) {
			if (e instanceof HttpError) return json(res, e.status, { error: e.message, ...e.extra }, origin)
			v.error('[voucher] error', e)
			return json(res, 500, { error: 'could not issue voucher' }, origin)
		}
	}
}
