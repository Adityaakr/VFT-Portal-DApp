/**
 * The re-check of 2026-12-04, slice d (`rcd-http.test.ts` and the live `nonce-probe.ts`,
 * `api-e2e.ts`), inverted for RCD-01, RCD-05, RCD-08, RCD-09 and RCD-11, plus the seed part of
 * RCD-10: the same scenarios, as the fix plan describes them, assert the fix. Each test fails on
 * the code before the fix (5f0d2d6).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ReplayGuard } from '../src/auth.ts'
import { loadConfig, seedProblem } from '../src/config.ts'
import { Rejected, type Submitted, nonceManagedSend, submitTx } from '../src/issuer.ts'
import { NonceSource } from '../src/keeper.ts'
import { IssueLimiter, SlidingCap, StateFile, ipBucket, ipNetworks } from '../src/rate-limit.ts'
import { turnstileGate } from '../src/turnstile.ts'
import { GENESIS, LAUNCHPAD, post, serve, signedRequest, stubTurnstile, voucherRoute } from './helpers.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const cfg = loadConfig({ LAUNCHPAD_ADDRESS: LAUNCHPAD, ISSUER_SEED: '//I', KEEPER_SEED: '//K' })
const health = () => ({ status: 200, body: { ok: true } })
const label = async (r: Response) => `${r.status} ${((await r.json()) as { error?: string }).error ?? 'ok'}`
const tally = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {})

/** The limiters exactly as main.ts builds them from the default config. */
function realRoute(over: Parameters<typeof voucherRoute>[0] = {}) {
	return voucherRoute({
		proxyHops: 1,
		limiter: new IssueLimiter(cfg.windowMs),
		replays: new ReplayGuard(),
		perIp: new SlidingCap(3600_000, cfg.perIpPerHour),
		global: new SlidingCap(3600_000, cfg.globalPerHour),
		attempts: new SlidingCap(60_000, cfg.requestsPerIpPerMinute),
		networkChecks: new SlidingCap(60_000, cfg.signatureChecksPerNetworkPerMinute),
		blockChecks: new SlidingCap(60_000, cfg.signatureChecksPerBlockPerMinute),
		verifications: new SlidingCap(1000, cfg.signatureChecksPerSecond),
		firstVerifications: new SlidingCap(1000, cfg.signatureChecksPerSecond * 5),
		...over,
	})
}

test('RCD-01: forged requests from thousands of networks no longer turn honest requests away', async () => {
	// Generous global caps so only the signature budgets are under test.
	const app = await serve({
		origins: ['http://localhost:3000'],
		health,
		voucher: realRoute({ perIp: new SlidingCap(3600_000, 100), global: new SlidingCap(3600_000, 10_000) }),
	})
	try {
		const forged = () => ({ address: `0x${'cd'.repeat(32)}`, timestamp: Date.now(), signature: `0x${'5a'.repeat(64)}` })
		const honest: Promise<string>[] = []
		const attacker: Promise<string>[] = []
		let ipSeq = 0
		// As in the re-check: each attacker network sends 10 a minute, a new /56 every 10 requests;
		// the worst case for the block budget, every /56 in its own /48.
		const attackerIp = () => `2001:${(0x1000 + Math.floor(ipSeq++ / 10)).toString(16)}:5::1`
		// 3600 forged requests (the re-check's 600 a second for 6 s) from 360 networks, sent as fast
		// as the loop can, with an honest request after every 150: a fixed count, so a slow
		// machine changes nothing.
		// At most 50 requests in flight: more overflows the listen backlog (128 on macOS).
		let inFlight = 0
		const waiters: Array<() => void> = []
		const limited = async (f: () => Promise<string>) => {
			while (inFlight >= 50) await new Promise<void>((r) => waiters.push(r))
			inFlight++
			try {
				return await f()
			} finally {
				inFlight--
				waiters.shift()?.()
			}
		}
		let sent = 0
		while (sent < 3600) {
			const ip = attackerIp()
			attacker.push(limited(() => post(app.url, forged(), ip).then(label)))
			sent++
			if (inFlight >= 50) await new Promise<void>((r) => waiters.push(r))
			if (sent % 150 === 0) {
				const s = await signedRequest()
				// Each honest creator from its own provider (a different /16).
				honest.push(post(app.url, s.body, `100.${honest.length + 1}.7.9`).then(label))
				await new Promise((r) => setTimeout(r, 1))
			}
		}
		const a = tally(await Promise.all(attacker))
		const h = tally(await Promise.all(honest))
		// Was: 25 of 26 honest requests "503 sponsorship is busy".
		assert.equal(honest.length, 24)
		assert.deepEqual(Object.keys(h), ['200 ok'], `honest: ${JSON.stringify(h)}; attacker: ${JSON.stringify(a)}`)
	} finally {
		await app.close()
	}
})

test('RCD-01: networks and blocks are /24 and /16 for IPv4, /56 and /48 for IPv6', () => {
	assert.deepEqual(ipNetworks('203.0.113.9'), { network: '203.0.113.0/24', block: '203.0.0.0/16' })
	assert.deepEqual(ipNetworks('::ffff:203.0.113.9'), { network: '203.0.113.0/24', block: '203.0.0.0/16' })
	assert.deepEqual(ipNetworks('2001:db8:0:1ff::1'), { network: ipBucket('2001:db8:0:1ff::1'), block: '2001:db8:0::/48' })
	assert.equal(ipNetworks('2001:db8:5:100::1').block, '2001:db8:5::/48')
	assert.notEqual(ipNetworks('2001:db8:5:100::1').block, ipNetworks('2001:db8:6:100::1').block)
})

/**
 * A node as polkadot-js sees it on Vara: `nonce: -1` asks the runtime's `AccountNonceApi`, the
 * on-chain nonce; `accountNextIndex` also counts the account's transactions in the pool.
 */
class NonceNode {
	onChain = 0
	pool = new Set<number>()
	nextIndex() {
		let n = this.onChain
		while (this.pool.has(n)) n++
		return n
	}
	block() {
		while (this.pool.delete(this.onChain)) this.onChain++
	}
	tx() {
		type Result = { status: { isInBlock: boolean; isDropped: boolean; isInvalid: boolean; isUsurped: boolean; type: string }; events: never[] }
		return {
			signAndSend: async (_signer: unknown, options: { nonce: number }, _cb: (r: Result) => void) => {
				const nonce = options.nonce === -1 ? this.onChain : options.nonce
				if (this.pool.has(nonce)) throw new Error('1014: Priority is too low: (6351 vs 6351)')
				this.pool.add(nonce)
				return () => {}
			},
		}
	}
}

const decode = { errorName: () => 'x', issuedId: () => undefined }

test('RCD-05: two issuer transactions in one block both reach the pool', async () => {
	// The bug, as the re-check measured it: `nonce: -1` gives both the on-chain nonce.
	const old = new NonceNode()
	await submitTx(old.tx(), {}, decode)
	await assert.rejects(submitTx(old.tx(), {}, decode), (e) => e instanceof Rejected && /1014/.test(e.message))

	// The fix: one nonce source for issues and revokes, from the node's count, pool included.
	const node = new NonceNode()
	const nonces = new NonceSource(
		async () => node.nextIndex(),
		async () => ({ number: 10, finalized: 10, signing: { era: 'e' } })
	)
	const signed: Array<Record<string, unknown>> = []
	const send = nonceManagedSend<ReturnType<NonceNode['tx']>>(nonces, (tx, signing) => {
		signed.push(signing)
		return submitTx(tx, {}, decode, signing)
	})
	const results = await Promise.allSettled([send(node.tx()), send(node.tx()), send(node.tx())])
	assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled'])
	assert.deepEqual(signed.map((s) => s.nonce), [0, 1, 2])
	assert.ok(signed.every((s) => s.era === 'e'), 'signed with the era of the checkpoint')
	node.block()
	assert.equal(node.onChain, 3)
})

test('RCD-05: a refused issuer transaction frees its nonce; an unknown fate holds it', async () => {
	const taken: number[] = []
	const settled: number[] = []
	const unknown: number[] = []
	let next = 0
	const nonces = {
		take: async () => {
			taken.push(next)
			return { nonce: next++, signing: {} }
		},
		settled: (n: number) => settled.push(n),
		unknown: (n: number) => unknown.push(n),
		notInPool: async (n: number) => void settled.push(n),
	}
	const refused = nonceManagedSend(nonces, async () => {
		throw new Rejected('1010: Invalid Transaction')
	})
	await assert.rejects(refused({}))
	const lost = nonceManagedSend(nonces, async () => {
		throw new Error('voucher submit failed: disconnected')
	})
	await assert.rejects(lost({}))
	let include!: () => void
	const ok = nonceManagedSend(nonces, async () => ({ included: new Promise((r) => (include = () => r(undefined))) }) as Submitted)
	await ok({})
	include()
	await new Promise((r) => setTimeout(r, 5))
	assert.deepEqual([settled, unknown], [[0, 2], [1]])
})

test('RCD-08: sponsorship can be off (the production default), and refuses before anything else', async () => {
	const { gate, calls } = stubTurnstile('ok')
	let feeReads = 0
	const route = realRoute({
		sponsorship: 'off',
		turnstile: gate,
		launchFee: async () => {
			feeReads++
			return { ok: true, fee: 0n }
		},
	})
	const app = await serve({ origins: ['http://localhost:3000'], health, voucher: route })
	try {
		const r = await post(app.url, { ...(await signedRequest()).body, turnstileToken: 'tok' })
		assert.equal(r.status, 503)
		assert.equal(((await r.json()) as { code: string }).code, 'SPONSORSHIP_OFF')
		assert.deepEqual([feeReads, calls.length, route.verifications instanceof SlidingCap], [0, 0, true])
	} finally {
		await app.close()
	}
	assert.equal(cfg.sponsorship, undefined, 'unset: main.ts turns it off in production, on on a dev chain')
	assert.equal(loadConfig({ LAUNCHPAD_ADDRESS: LAUNCHPAD, ISSUER_SEED: '//I', KEEPER_SEED: '//K', SPONSORSHIP: 'on' }).sponsorship, 'on')
	assert.throws(() => loadConfig({ LAUNCHPAD_ADDRESS: LAUNCHPAD, ISSUER_SEED: '//I', KEEPER_SEED: '//K', SPONSORSHIP: 'yes' }), /on or off/)
})

test('RCD-08/RCD-09: six fresh wallets from one network get one voucher an hour, across a restart too', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'rcd08-'))
	const file = join(dir, 'state.json')
	const routeFrom = (store: StateFile) => {
		const capStore = (name: string) => ({ slot: (store.data.caps[name] ??= {}), save: () => store.save() })
		return realRoute({
			perIp: new SlidingCap(3600_000, cfg.perIpPerHour, Date.now, 10_000, capStore('perNetwork')),
			global: new SlidingCap(3600_000, cfg.globalPerHour, Date.now, 10_000, capStore('global')),
		})
	}
	const ip = '198.51.100.40'
	const first = await serve({ origins: ['http://localhost:3000'], health, voucher: routeFrom(new StateFile(file, () => {})) })
	const out: string[] = []
	try {
		for (let i = 0; i < 6; i++) out.push(await label(await post(first.url, (await signedRequest()).body, ip)))
	} finally {
		await first.close()
	}
	// Was: up to PER_IP_PER_HOUR=3 per network, six with a float walked through six networks' wallets.
	assert.deepEqual(tally(out), { '200 ok': 1, '429 too many sponsored launches from this network': 5 })
	// A restart reads the hour back from the state file (was: a fresh hour).
	const second = await serve({ origins: ['http://localhost:3000'], health, voucher: routeFrom(new StateFile(file, () => {})) })
	try {
		assert.equal(await label(await post(second.url, (await signedRequest()).body, ip)), '429 too many sponsored launches from this network')
		assert.equal(await label(await post(second.url, (await signedRequest()).body, '198.51.100.41')), '200 ok')
	} finally {
		await second.close()
	}
	const saved = JSON.parse(readFileSync(file, 'utf8')) as { caps: Record<string, Record<string, number[]>> }
	assert.equal(saved.caps.global.all.length, 2)
})

test('RCD-09: a Turnstile token must be solved for the voucher widget and for the requesting wallet', async () => {
	const answer = (body: object) => async () => ({ status: 200, text: async () => JSON.stringify(body) })
	const wallet = `0x${'ab'.repeat(32)}`
	const gate = (body: object) =>
		turnstileGate(
			{ turnstileSecret: 'real-secret', production: true, allowWithoutTurnstile: false, origins: ['https://tokenator.club'] },
			{ info: () => {}, error: () => {} },
			answer(body) as never
		)
	const verify = (body: object) => {
		const g = gate(body)
		return g.mode === 'on' ? g.verify('t', '1.2.3.4', wallet) : g.mode
	}
	const good = { success: true, hostname: 'tokenator.club', action: 'voucher', cdata: wallet }
	assert.equal(await verify(good), 'ok')
	// Was 'ok': a token solved for the upload widget of the same site key.
	assert.equal(await verify({ ...good, action: 'upload' }), 'invalid')
	assert.equal(await verify({ ...good, action: undefined }), 'invalid')
	assert.equal(await verify({ ...good, cdata: `0x${'cd'.repeat(32)}` }), 'invalid', 'solved for another wallet')
	assert.equal(await verify({ ...good, cdata: undefined }), 'invalid')
	assert.equal(await verify({ ...good, cdata: wallet.toUpperCase().replace('0X', '0x') }), 'ok')

	// The route passes the requesting wallet to the check.
	const seen: Array<string | undefined> = []
	const route = realRoute({
		turnstile: {
			mode: 'on',
			verify: async (_t, _ip, w) => {
				seen.push(w)
				return 'ok'
			},
		},
	})
	const app = await serve({ origins: ['http://localhost:3000'], health, voucher: route })
	try {
		const s = await signedRequest()
		assert.equal((await post(app.url, { ...s.body, turnstileToken: 'tok' })).status, 200)
		assert.deepEqual(seen, [s.address])
	} finally {
		await app.close()
	}
})

test('RCD-11: the state file is mode 0600, MODE has no default in production, the image is pinned', () => {
	const dir = mkdtempSync(join(tmpdir(), 'rcd11-'))
	const file = join(dir, 'state.json')
	writeFileSync(`${file}.tmp`, '{}', { mode: 0o644 }) // a leftover from a crash
	new StateFile(file, () => {}).save()
	assert.equal(statSync(file).mode & 0o777, 0o600)

	const base = { LAUNCHPAD_ADDRESS: LAUNCHPAD, ISSUER_SEED: '//I', KEEPER_SEED: '//K' }
	assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production' }), /MODE is required in production/)
	assert.equal(loadConfig({ ...base, NODE_ENV: 'production', MODE: 'api' }).mode, 'api')
	assert.equal(loadConfig(base).mode, 'both', 'outside production the default stays')

	const docker = readFileSync(join(ROOT, 'Dockerfile'), 'utf8')
	assert.match(docker, /^ARG NODE_IMAGE=node:[\w.-]+@sha256:[0-9a-f]{64}$/m, 'base image pinned by digest')
	assert.match(docker, /^FROM \$\{NODE_IMAGE\}/m)
	assert.doesNotMatch(docker, /^ENV MODE=/m, 'no MODE default in the image')
	assert.doesNotMatch(docker, /npm install -g pnpm/, 'pnpm comes through corepack')
	const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { packageManager?: string }
	assert.match(pkg.packageManager ?? '', /^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/, 'corepack checks pnpm against this hash')
})

test('RCD-10 (seeds): an all-zero hex seed is refused', () => {
	assert.match(seedProblem(`0x${'00'.repeat(32)}`) ?? '', /all zeros/)
	assert.equal(seedProblem(`0x${'ab'.repeat(32)}`), undefined)
	void GENESIS
})
