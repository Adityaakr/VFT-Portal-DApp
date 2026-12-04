import type { IncomingMessage, ServerResponse } from 'node:http'
import { decodeAddress } from '@polkadot/util-crypto'

import { ReplayGuard, SIGNATURE_WINDOW_MS, verifySponsorSignature } from './auth.ts'
import { IssueLimiter, SlidingCap, clientIp, ipBucket, normaliseAddress } from './rate-limit.ts'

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

/** What the voucher route needs; absent when this process only runs the keeper. */
export type VoucherRoute = {
	proxyHops: number
	durationBlocks: number
	launchGas: bigint
	/** False while the state file is unusable: issuing is off, the rest keeps running. */
	storeOk: () => boolean
	limiter: IssueLimiter
	replays: ReplayGuard
	perIp: SlidingCap
	global: SlidingCap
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

/** The HTTP handler of the service: `GET /health` and `POST /voucher`. */
export function createHandler(deps: AppDeps) {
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
			if (!v.storeOk()) throw new HttpError(503, 'sponsorship is paused')
			const body = await readJson(req)
			const spender = normaliseAddress(body.address, (a) => decodeAddress(a))
			if (!spender) throw new HttpError(400, 'invalid address')
			const { timestamp } = body
			const now = Date.now()
			if (!Number.isSafeInteger(timestamp) || Math.abs(now - (timestamp as number)) > SIGNATURE_WINDOW_MS) {
				throw new HttpError(400, 'timestamp must be unix milliseconds within 5 minutes of server time', { serverTime: now })
			}
			if (!verifySponsorSignature(spender, timestamp as number, body.signature)) {
				throw new HttpError(401, 'invalid signature')
			}

			const wait = v.limiter.retryAfterMs(spender)
			if (wait > 0) throw new HttpError(429, 'one gas-sponsored launch per wallet per day', { retryAfterMs: wait })
			if (!v.replays.claim(spender, timestamp as number)) throw new HttpError(409, 'this signature was already used')
			// The global cap comes first, so a flood that is refused anyway never grows the per-IP map.
			if (v.queued() >= MAX_QUEUED || !v.global.hasRoom('all')) throw new HttpError(503, 'sponsorship is busy, try again later')
			const ip = clientIp(req.headers['x-forwarded-for'], req.socket.remoteAddress, v.proxyHops)
			if (!ip) throw new HttpError(400, 'cannot determine the client address')
			if (!v.perIp.allow(ipBucket(ip))) throw new HttpError(429, 'too many sponsored launches from this network')
			v.global.allow('all')

			const voucherId = await v.issue(spender)
			v.log(`[voucher] issued ${voucherId} to ${spender} from ip#${v.ipTag(ipBucket(ip))}`)
			return json(res, 200, { voucherId, durationBlocks: v.durationBlocks, gasLimit: v.launchGas.toString() }, origin)
		} catch (e) {
			if (e instanceof HttpError) return json(res, e.status, { error: e.message, ...e.extra }, origin)
			v.error('[voucher] error', e)
			return json(res, 500, { error: 'could not issue voucher' }, origin)
		}
	}
}
