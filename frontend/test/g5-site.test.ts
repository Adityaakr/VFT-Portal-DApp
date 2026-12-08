// G5 Appendix B (`g5-terms-cache.test.ts`, `g5-site-flows.test.ts`), the site's Low and Info
// cases, ported as regressions: each G5 case showed the gap; here it asserts that it is closed.
// G5-FE-03 and G5-FE-06 (hashed terms texts) belong to the terms bump and are not here.
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const visitorHeaders = vi.hoisted(() => ({ current: undefined as Headers | undefined }))
vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({
	headers: async () => {
		if (!visitorHeaders.current) throw new Error('headers() was called outside a request scope')
		return visitorHeaders.current
	},
}))

import { isUnwindableNow, unwindAllowed } from '@/lib/curve'
import { buyCapError, buyCaps } from '@/lib/curve/caps'
import { STUCK_BANNER, reclaimBookedText, reclaimText, stuckBlockerText } from '@/lib/curve/disclosures'
import { VISITOR_HEADER, trustProxyHops, visitorAddress } from '@/lib/indexer/client-address'
import { coinByIdFrom, tokenPageCoin } from '@/lib/indexer/schemas'
import { ResponseCache, SERVER_INDEXER_LIMITS, answerWithoutErrors } from '@/lib/indexer/server-cache'
import type { Launch } from '@/lib/sails/launchpad'
import { makeLaunch } from './fixtures/launch'

const ROOT = `${__dirname}/../..`
const src = (p: string) => readFileSync(`${ROOT}/${p}`, 'utf8')
const tradePanel = src('frontend/src/components/sections/tokens/curve/trade-panel.tsx')
const VARA = BigInt(10) ** BigInt(12)
const E18 = BigInt(10) ** BigInt(18)

describe('G5-FE-08 (Low, RCF-07): the server names the visitor; it never falls back to its own public lane', () => {
	const ID = `0x${'ab'.repeat(32)}`
	const ATTACKER = '198.51.100.7'
	let calls: { key?: string; visitor?: string; body: string }[] = []
	let reply: () => Response
	const env = { ...process.env }

	beforeEach(() => {
		calls = []
		vi.resetModules()
		vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string>; body: string }) => {
			calls.push({ key: init.headers['x-api-key'], visitor: init.headers[VISITOR_HEADER], body: init.body })
			return reply()
		})
		process.env.GQL_TRUSTED_CLIENT_TOKEN = 't'.repeat(40)
		process.env.SITE_TRUST_PROXY_HOPS = '1'
		// The client wrote the first entry; the proxy in front of the server appended the second.
		visitorHeaders.current = new Headers({ 'x-forwarded-for': `6.6.6.6, ${ATTACKER}` })
		reply = () => new Response(JSON.stringify({ data: { coinById: null } }), { status: 200 })
	})
	afterEach(() => {
		vi.unstubAllGlobals()
		visitorHeaders.current = undefined
		process.env = { ...env }
	})

	it('every uncached query carries the key and the visitor, past 60 a minute too (G5: the rest went keyless)', async () => {
		const { serverIndexerFetch } = await import('@/lib/indexer/server')
		await Promise.all(Array.from({ length: 50 }, () => serverIndexerFetch('q', { id: ID })))
		expect(calls.length).toBe(1)
		for (let i = 0; i < 200; i++) await serverIndexerFetch('q', { id: `0x${i.toString(16).padStart(64, '0')}` })
		expect(calls.length).toBe(201)
		expect(calls.filter((c) => !c.key)).toEqual([])
		expect(new Set(calls.map((c) => c.visitor))).toEqual(new Set([ATTACKER]))
	})

	it('outside a request, or with no proxy to trust, the query is still keyed and names nobody', async () => {
		const { serverIndexerFetch } = await import('@/lib/indexer/server')
		visitorHeaders.current = undefined
		await serverIndexerFetch('q', { id: ID })
		process.env.SITE_TRUST_PROXY_HOPS = '0'
		visitorHeaders.current = new Headers({ 'x-forwarded-for': ATTACKER })
		await serverIndexerFetch('q2', { id: ID })
		expect(calls.map((c) => [!!c.key, c.visitor])).toEqual([
			[true, undefined],
			[true, undefined],
		])
	})

	it('reads the visitor as the gateway reads a client: the hops-th X-Forwarded-For entry from the right', () => {
		expect(visitorAddress('6.6.6.6, 203.0.113.9', 1)).toBe('203.0.113.9')
		expect(visitorAddress('6.6.6.6, 203.0.113.9, 10.0.0.2', 2)).toBe('203.0.113.9')
		expect(visitorAddress('203.0.113.9', 3)).toBe('203.0.113.9')
		expect(visitorAddress('[2001:db8::1]:443', 1)).toBe('[2001:db8::1]:443')
		expect(visitorAddress('203.0.113.9', 0)).toBeUndefined()
		expect(visitorAddress(null, 1)).toBeUndefined()
		expect(visitorAddress('evil\r\nx-api-key: 1', 1)).toBeUndefined()
		expect(trustProxyHops({})).toBe(0)
		expect(trustProxyHops({ VERCEL: '1' })).toBe(1)
		expect(trustProxyHops({ VERCEL: '1', SITE_TRUST_PROXY_HOPS: '2' })).toBe(2)
		expect(trustProxyHops({ SITE_TRUST_PROXY_HOPS: '9' })).toBe(0)
		// The gateway charges a trusted request that names a visitor to that visitor's rate.
		const gw = src('indexer/src/server/gateway.ts')
		expect(gw).toMatch(/const endUser = req\.headers\["x-client-address"\];/)
		expect(gw).toMatch(/wait = \(user \? limiter\.take\(user\) : 0\) \|\| trustedLimiter\.take\("\\0trusted"\);/)
		expect(gw).toMatch(/list\[Math\.max\(0, list\.length - trustProxyHops\)\]/)
	})

	it('model: a random-id flood from one address no longer denies other visitors’ server-rendered pages', () => {
		// G5's model of the gateway's rate limits (the 4-in-flight cap of the public lane is not modelled).
		const gw = src('indexer/src/server/gateway.ts')
		const num = (name: string) => Number(new RegExp(`\\n  ${name}: ([0-9_]+),`).exec(gw)![1].replace(/_/g, ''))
		const d = { trusted: num('trustedRequestsPerMinute'), trustedBurst: num('trustedBurst'), pub: num('requestsPerMinute'), pubBurst: num('burst') }
		class Bucket {
			private tokens: number
			private last = 0
			constructor(
				private readonly cap: number,
				private readonly perMs: number
			) {
				this.tokens = cap
			}
			take(t: number) {
				this.tokens = Math.min(this.cap, this.tokens + (t - this.last) * this.perMs)
				this.last = t
				if (this.tokens < 1) return false
				this.tokens -= 1
				return true
			}
		}
		const simulate = (rate: number, wiring: 'g4' | 'g6') => {
			let seed = 12345 + rate
			const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
			const events: { at: number; who: string }[] = []
			for (let i = 0; i < rate * 60; i++) events.push({ at: rnd() * 60_000, who: ATTACKER })
			// Honest visitors: one uncached token page a second, each from its own address.
			for (let i = 0; i < 60; i++) events.push({ at: rnd() * 60_000, who: `203.0.113.${i}` })
			events.sort((a, b) => a.at - b.at)
			const site = new Bucket(60, 60 / 60_000)
			const trustedLane = new Bucket(d.trustedBurst, d.trusted / 60_000)
			const serverPublic = new Bucket(d.pubBurst, d.pub / 60_000)
			const perVisitor = new Map<string, Bucket>()
			let refused = 0
			for (const e of events) {
				let ok: boolean
				if (wiring === 'g4') ok = site.take(e.at) ? trustedLane.take(e.at) : serverPublic.take(e.at)
				else {
					if (!perVisitor.has(e.who)) perVisitor.set(e.who, new Bucket(d.pubBurst, d.pub / 60_000))
					ok = perVisitor.get(e.who)!.take(e.at) && trustedLane.take(e.at)
				}
				if (e.who !== ATTACKER && !ok) refused++
			}
			return refused
		}
		const rows = [5, 10, 20, 40, 80].map((r) => [r, simulate(r, 'g4'), simulate(r, 'g6')])
		console.log('[G5-FE-08] ids/s from one address -> honest renders refused of 60 (g4, g6):', JSON.stringify(rows))
		expect(simulate(20, 'g4')).toBeGreaterThan(0)
		for (const [r] of rows) expect(simulate(r, 'g6'), `${r}/s`).toBe(0)
	})
})

describe('G5-FE-07 (Info): a 200 answer carrying GraphQL errors is not cached', () => {
	const ID = `0x${'ab'.repeat(32)}`
	let calls = 0
	let reply: () => Response
	beforeEach(() => {
		calls = 0
		vi.resetModules()
		vi.stubGlobal('fetch', async () => {
			calls++
			return reply()
		})
		process.env.GQL_TRUSTED_CLIENT_TOKEN = 't'.repeat(40)
	})
	afterEach(() => vi.unstubAllGlobals())

	it('an existing Classic token is found again as soon as the indexer answers (G5: a 404 for 15 s)', async () => {
		const { serverIndexerFetch } = await import('@/lib/indexer/server')
		const q = 'query TokenById($id: String!) { coinById(id: $id) { id } }'
		reply = () => new Response(JSON.stringify({ data: null, errors: [{ message: 'Query read timeout', extensions: { code: 'STATEMENT_TIMEOUT' } }] }), { status: 200 })
		const first = await serverIndexerFetch(q, { id: ID })
		expect(coinByIdFrom(tokenPageCoin, first)).toBeNull()
		reply = () => new Response(JSON.stringify({ data: { coinById: { id: ID, name: 'Real' } } }), { status: 200 })
		const second = await serverIndexerFetch(q, { id: ID })
		expect(calls).toBe(2)
		expect(second).toEqual({ data: { coinById: { id: ID, name: 'Real' } } })
		// A clean answer is kept as before.
		await serverIndexerFetch(q, { id: ID })
		expect(calls).toBe(2)
	})

	it('the cache drops what `keep` refuses and still shares the request in flight', async () => {
		const cache = new ResponseCache<unknown>(SERVER_INDEXER_LIMITS.ttlMs, 10, () => 0)
		let loads = 0
		const bad = async () => (++loads, { errors: [{ message: 'x' }] })
		const [a, b] = await Promise.all([cache.get('k', bad, answerWithoutErrors), cache.get('k', bad, answerWithoutErrors)])
		expect(a).toBe(b)
		expect(loads).toBe(1)
		await Promise.resolve()
		expect(cache.size).toBe(0)
		expect(answerWithoutErrors({ data: {}, errors: [] })).toBe(true)
		expect(answerWithoutErrors(null)).toBe(true)
	})
})

describe('G5-FE-02 (Info): a Stuck launch booked back in full', () => {
	it('the panel says it can be unwound now, as the contract allows, and the banner says so too', () => {
		const l = makeLaunch({ state: 'Stuck' as Launch['state'], step: 'AddLiquidity', failed_since: 2_000, stuck_timeout_blocks: 201_600, pool_written_off: BigInt(0) })
		expect(isUnwindableNow(l, 2_001)).toBe(true)
		expect(stuckBlockerText(BigInt(0), unwindAllowed(l, 2_001))).toBe('Graduation stuck: its pool was booked back in full, so it can be unwound now')
		const owing = { ...l, pool_written_off: BigInt(5) }
		expect(stuckBlockerText(BigInt(5), unwindAllowed(owing, 2_001))).toBe('Graduation stuck: unwindable after the stuck timeout')
		expect(stuckBlockerText(BigInt(5), unwindAllowed(owing, 2_000 + 201_600))).toMatch(/stuck timeout has passed, so it can be unwound now/)
		expect(tradePanel).toMatch(/blocker = stuckBlockerText\(big\(launch\.pool_written_off\), config\?\.headBlock !== undefined && unwindAllowed\(launch, config\.headBlock\)\)/)
		expect(STUCK_BANNER).toMatch(/Once the stuck timeout has passed, or at once when all of its pool has been booked back, anyone can unwind it/)
	})
})

describe('G5-FE-04 (Info): a reclaimed share follows the tokens redeemed', () => {
	it('after booking on an Aborted launch the site says a holder claims once it has redeemed, not that every holder can claim now', () => {
		expect(tradePanel).not.toMatch(/Every holder can now claim/)
		expect(tradePanel).toMatch(/alert\.success\(reclaimBookedText\(formatVara\(booked\), aborted\)\)/)
		expect(reclaimBookedText('5', true)).toBe('Booked 5 VARA of returned pool to this launch. Each holder can claim its share on this page once it has redeemed its tokens.')
		expect(reclaimText(BigInt(5) * VARA, true)).toMatch(/A holder claims its share on this page once it has redeemed its tokens; one that already redeemed can claim at once\./)
		expect(reclaimText(BigInt(5) * VARA, true)).not.toMatch(/each holder, including those who already redeemed, claims/)
		// The contract: ReclaimedOwed and ClaimReclaimed read `redemptions`, which only a redemption creates.
		const service = src('contracts/launchpad/launchpad/app/src/service.rs')
		expect(service).toMatch(/if record \{\s*st\.redemptions\.entry\(\(seller, token\)\)\.or_default\(\);/)
		expect(service).toMatch(/let Some\(r\) = st\.redemptions\.get\(&\(caller, token\)\) else \{\s*return Err\(LaunchpadError::NothingToClaim\);/)
	})
})

describe('G5-FE-05 (Info): no buy is offered in the anti-snipe window until SnipeBought has answered', () => {
	it('the panel blocks the buy while what the wallet bought in the window is unknown or unreadable', () => {
		const CAP = BigInt(8_000_000) * E18
		const WALLET = `0x${'9'.repeat(64)}`
		const l = makeLaunch({ snipe_until: 1_020, snipe_max_tokens: CAP })
		// The cap maths alone cannot know (G5's case): with SnipeBought unknown it allows the buy.
		expect(buyCapError(buyCaps(l, WALLET, 1_005, undefined), CAP / BigInt(2))).toBeUndefined()
		expect(buyCapError(buyCaps(l, WALLET, 1_005, (CAP * BigInt(3)) / BigInt(4)), CAP / BigInt(2))).toBe('SnipeLimit')
		// So the panel does not offer it until SnipeBought has answered.
		expect(tradePanel).toMatch(/const windowBoughtUnknown = windowOpen && side === 'buy' && !aborted && !!walletAccount && windowBought === undefined/)
		const blockers = tradePanel.slice(tradePanel.indexOf('let blocker: string | undefined'), tradePanel.indexOf('const canSubmit'))
		expect(blockers.indexOf('else if (windowBoughtUnknown)')).toBeGreaterThan(0)
		expect(blockers.indexOf('else if (windowBoughtUnknown)')).toBeLessThan(blockers.indexOf('else if (cap && capError)'))
		expect(blockers).toMatch(/snipeBought\.isError\s*\? 'Could not read what this wallet bought in the anti-snipe window, try again in a moment'/)
		expect(tradePanel).toMatch(/disabled=\{!canSubmit\}|!canSubmit/)
	})
})
