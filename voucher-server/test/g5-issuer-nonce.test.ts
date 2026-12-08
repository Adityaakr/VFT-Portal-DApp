/**
 * G5 (2026-12-08), sub-reviewer: attacks on the G3-D-05 fix (issuer.ts nonceManagedSend's
 * `silentAfterMs` watchdog over keeper.ts NonceSource), with the real Issuer, the real
 * NonceSource and the real nonceManagedSend on a node model that has mortal eras:
 * - a transaction is valid in blocks [birth, birth + 64) and dropped from the pool after that;
 * - accountNextIndex counts the on-chain nonce plus the READY prefix of the pool (future
 *   transactions waiting behind a gap are not counted);
 * - a reconnect silences every live status subscription; a restart also empties the pool.
 * Time is the node:test mock clock: one block every 3 s, as main.ts assumes.
 * Ported in G6 with G5-D-01 inverted: the default watchdog is now one era.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

import { NonceSource, KEEPER_ERA_BLOCKS } from '../src/keeper.ts'
import { Issuer, type IssuerChain, Rejected, type Submitted, nonceManagedSend } from '../src/issuer.ts'
import { DailyBudget, IssueLimiter, StateFile } from '../src/rate-limit.ts'

type Hex = `0x${string}`
const say = (s: string) => console.log(`G5 ${s}`)
const BLOCK_MS = 3_000
const ERA = KEEPER_ERA_BLOCKS
const OWNER = `0x${'0e'.repeat(32)}` as Hex
const LAUNCHPAD = `0x${'1a'.repeat(32)}` as Hex
const wallet = (n: number) => `0x${(0xa000 + n).toString(16).padStart(64, '0')}` as Hex

type Tx = { kind: 'issue'; spender: Hex; hash: string }
type Watch = { resolve: (id: Hex | undefined) => void; reject: (e: unknown) => void; silent: boolean }
type Pooled = { tx: Tx; birth: number; w: Watch }

class Node {
	head = 5000
	lag = 2
	onChain = 7
	pool = new Map<number, Pooled>()
	vouchers = new Map<string, Record<string, { owner: string; expiry: number; programs: string[] }>>()
	nextVoucher = 1
	/** Every pool refusal for a nonce another live transaction still held (would be a double use). */
	conflicts: string[] = []
	included: Array<{ block: number; nonce: number; spender: string }> = []
	expired: Array<{ block: number; nonce: number; spender: string }> = []
	watchers = new Set<Watch>()
	get finalized() {
		return this.head - this.lag
	}
	nextIndex() {
		let n = this.onChain
		while (this.pool.has(n)) n++
		return n
	}
	submit(tx: Tx, nonce: number, birth: number): Promise<Hex | undefined> {
		if (nonce < this.onChain) throw new Error('1010: Invalid Transaction: Transaction is outdated')
		if (this.head + 1 >= birth + ERA) throw new Error('1010: Invalid Transaction: Transaction has an ancient birth block')
		const held = this.pool.get(nonce)
		if (held) {
			this.conflicts.push(`nonce ${nonce}: ${tx.spender.slice(-4)} vs live ${held.tx.spender.slice(-4)}`)
			throw new Error('1014: Priority is too low: (1 vs 1)')
		}
		let w!: Watch
		const included = new Promise<Hex | undefined>((resolve, reject) => (w = { resolve, reject, silent: false }))
		included.catch(() => undefined)
		this.watchers.add(w)
		this.pool.set(nonce, { tx, birth, w })
		return included
	}
	/** One block: drop what its era no longer allows, then include the ready prefix. */
	produce() {
		this.head++
		for (const [n, p] of this.pool) {
			if (this.head >= p.birth + ERA) {
				this.pool.delete(n)
				this.expired.push({ block: this.head, nonce: n, spender: p.tx.spender })
				if (!p.w.silent) p.w.reject(new Rejected('Invalid'))
			}
		}
		while (this.pool.has(this.onChain)) {
			const p = this.pool.get(this.onChain)!
			this.pool.delete(this.onChain)
			const id = `0x${(0xf000 + this.nextVoucher++).toString(16).padStart(64, '0')}` as Hex
			this.vouchers.set(p.tx.spender, { [id]: { owner: OWNER, expiry: this.head + 100, programs: [LAUNCHPAD] } })
			this.included.push({ block: this.head, nonce: this.onChain, spender: p.tx.spender })
			this.onChain++
			if (!p.w.silent) p.w.resolve(id)
		}
	}
	/** WsProvider reconnect: polkadot-js does not re-create author_* subscriptions. */
	reconnect() {
		for (const w of this.watchers) w.silent = true
		this.watchers.clear()
	}
	/** The node restarted: subscriptions and its pool are gone. */
	restart() {
		this.reconnect()
		this.pool.clear()
	}
}

const flush = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

let seq = 0
function rig(node: Node, silentAfterMs?: number) {
	const nonces = new NonceSource(
		async () => node.nextIndex(),
		async () => ({ number: node.finalized, finalized: node.finalized, best: node.head, signing: { birth: node.finalized } }),
		ERA,
		{ inPool: async (h) => [...node.pool.values()].some((p) => p.tx.hash === h) }
	)
	const takes: Array<{ block: number; nonce: number; spender: string }> = []
	const send = nonceManagedSend<Tx>(
		nonces,
		async (tx, signing) => {
			takes.push({ block: node.head, nonce: signing.nonce, spender: tx.spender })
			return { included: node.submit(tx, signing.nonce, signing.birth as number) } as Submitted
		},
		(tx) => tx.hash,
		...(silentAfterMs === undefined ? [] : [silentAfterMs])
	)
	const chain: IssuerChain<Tx> = {
		owner: OWNER,
		head: async () => node.head,
		issueTx: async (spender) => ({ tx: { kind: 'issue', spender, hash: `0x${(++seq).toString(16).padStart(64, '0')}` }, predictedId: `0x${'00'.repeat(32)}` }),
		revokeTx: () => {
			throw new Error('not used')
		},
		send,
		vouchersOf: async (spender) => ({ ...(node.vouchers.get(spender) ?? {}) }),
	}
	const store = new StateFile()
	const limiter = new IssueLimiter(24 * 3600_000, store)
	const budget = new DailyBudget(10n ** 30n)
	const issuer = new Issuer(chain, store, limiter, budget, { launchpad: LAUNCHPAD, voucherPlanck: 1n, durationBlocks: 20, ensureFunded: async () => {} }, () => {}, () => {})
	return { issuer, limiter, takes, nonces, store, budget }
}

/** Advances the clock and the chain one block at a time. */
async function blocks(node: Node, n: number, each?: (head: number) => void | Promise<void>) {
	for (let i = 0; i < n; i++) {
		mock.timers.tick(BLOCK_MS)
		node.produce()
		await flush()
		await each?.(node.head)
		await flush()
	}
}

type Outcome = { wallet: number; signedAt: number; told: string; voucherOnChain: boolean; heldForADay: boolean; recordKept: boolean }

/**
 * The scenario: the node restarts right after nonce 7 (an issue for wallet 0) entered its pool,
 * so the transaction and its subscription are lost; issue requests keep arriving every 10 blocks
 * (30 s). Returns what each requester was told and what the chain holds.
 */
async function restartScenario(silentAfterMs?: number) {
	const node = new Node()
	const { issuer, limiter, takes, store, budget } = rig(node, silentAfterMs)
	const outcomes: Outcome[] = []
	const told = new Map<number, string>()
	const ask = (k: number) => {
		outcomes.push({ wallet: k, signedAt: node.head, told: '', voucherOnChain: false, heldForADay: false, recordKept: false })
		issuer.issue(wallet(k)).then(
			(id) => told.set(k, `200 ${id.slice(-4)}`),
			(e) => told.set(k, `error: ${(e as Error).message}`)
		)
	}
	ask(0)
	await flush()
	node.restart()
	let k = 1
	await blocks(node, 500, (head) => {
		if ((head - 5000) % 10 === 0 && head <= 5400) ask(k++)
	})
	for (const o of outcomes) {
		o.told = told.get(o.wallet) ?? 'pending'
		o.voucherOnChain = node.vouchers.has(wallet(o.wallet))
		o.heldForADay = limiter.retryAfterMs(wallet(o.wallet)) > 0
		o.recordKept = store.data.vouchers.some((v) => v.spender === wallet(o.wallet))
	}
	return { node, outcomes, takes, spent: (budget as unknown as { slot: { spent: string } }).slot.spent }
}

function summarise(label: string, r: Awaited<ReturnType<typeof restartScenario>>) {
	const lostAndHeld = r.outcomes.filter((o) => !o.voucherOnChain && o.heldForADay && o.told.startsWith('error'))
	const toldErrorButIssued = r.outcomes.filter((o) => o.voucherOnChain && o.told.startsWith('error'))
	const served = r.outcomes.filter((o) => o.told.startsWith('200'))
	const gapFilledAt = r.node.included.find((x) => x.nonce === 7)
	say(`${label}: ${r.outcomes.length} issue requests, one every 10 blocks from block 5000 (restart right after the first)`)
	say(`${label}: nonce 7 (the gap) filled by the request signed at block ${gapFilledAt ? r.takes.find((t) => t.nonce === 7 && t.spender === gapFilledAt.spender)?.block : 'never'}, included at block ${gapFilledAt?.block ?? 'never'}`)
	say(`${label}: told an error, no voucher on chain, wallet held for 24 h: ${lostAndHeld.length} (signed at blocks ${lostAndHeld.map((o) => o.signedAt).join(',')})`)
	say(`${label}: told an error although the voucher landed later: ${toldErrorButIssued.length} (signed at ${toldErrorButIssued.map((o) => o.signedAt).join(',')})`)
	say(`${label}: served 200: ${served.length}; transactions that expired behind the gap: ${r.node.expired.length}; pool double-use refusals: ${r.node.conflicts.length}`)
	say(`${label}: daily budget spent for ${r.spent} vouchers (1 planck each); vouchers on chain: ${r.node.vouchers.size}`)
	return { lostAndHeld, toldErrorButIssued, served }
}

test('G5-D-01 (inverted): the watchdog waits one era, the issues\' own mortality, so fewer issues signed after a loss expire behind the gap', async () => {
	mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_765_000_000_000 })
	try {
		const now = summarise('default silentAfterMs (one era = 192 s)', await restartScenario())
		const twoEras = summarise('silentAfterMs = two eras (384 s, G4)', await restartScenario(2 * ERA * BLOCK_MS))
		// The lost transaction's own requester is lost either way (the node dropped it).
		assert.equal(now.lostAndHeld[0].wallet, 0)
		// Only that one: no issue signed after the loss expires behind the gap (8 lost with two eras).
		assert.equal(now.lostAndHeld.length, 1, `${now.lostAndHeld.length} lost now, ${twoEras.lostAndHeld.length} with two eras`)
		assert.ok(twoEras.lostAndHeld.length > 1)
		assert.ok(now.served.length > twoEras.served.length)
		// Residual: issues queued behind the gap for longer than the issuer's include timeout are
		// told an error although their voucher lands (their wallet is held, the voucher recorded).
		assert.ok(now.toldErrorButIssued.every((o) => o.heldForADay && o.recordKept))
	} finally {
		mock.timers.reset()
	}
})

test('G5 (held): a transaction that lands after the watchdog declared it lost never shares its nonce with another live transaction', async () => {
	mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_765_000_000_000 })
	try {
		const node = new Node()
		const { nonces, takes } = rig(node)
		const send = nonceManagedSend<Tx>(
			nonces,
			async (tx, signing) => {
				takes.push({ block: node.head, nonce: signing.nonce, spender: tx.spender })
				return { included: node.submit(tx, signing.nonce, signing.birth as number) }
			},
			(tx) => tx.hash
		)
		const mk = (k: number): Tx => ({ kind: 'issue', spender: wallet(k), hash: `0x${(++seq).toString(16).padStart(64, '0')}` })
		// Nonce 7 is accepted, then the subscription is lost and the chain stalls for 400 s (no blocks):
		// the watchdog (384 s) fires while the transaction is still valid in the pool.
		await send(mk(1))
		node.reconnect()
		mock.timers.tick(400_000)
		await flush()
		// New transactions while 7 is "unknown" and its era is still open.
		for (let k = 2; k <= 4; k++) {
			await send(mk(k)).catch(() => undefined)
			await flush()
		}
		say(`late landing: nonces handed out while nonce 7 was unknown and its era open: ${JSON.stringify(takes.map((t) => t.nonce))}`)
		// Blocks resume; 7 lands late, then the others.
		await blocks(node, 3)
		say(`late landing: included ${JSON.stringify(node.included.map((x) => [x.block, x.nonce]))}; pool refusals for a live nonce: ${node.conflicts.length}`)
		assert.deepEqual(takes.map((t) => t.nonce), [7, 8, 9, 10])
		assert.equal(node.conflicts.length, 0)
		assert.deepEqual(node.included.map((x) => x.nonce), [7, 8, 9, 10])
	} finally {
		mock.timers.reset()
	}
})

test('G5 (held): era boundary: an unknown nonce is reused only once finalized > birth + 65, after the last block that could include it (birth + 63)', async () => {
	let finalized = 1000
	const chainNonce = 20
	const nonces = new NonceSource(async () => chainNonce, async () => ({ number: finalized, finalized, best: finalized + 2, signing: {} }), ERA)
	const a = await nonces.take() // nonce 20, era from block 1000
	nonces.unknown(a.nonce)
	const seen: string[] = []
	for (finalized = 1062; finalized <= 1067; finalized++) {
		const b = await nonces.take()
		seen.push(`finalized ${finalized}: ${b.nonce}`)
		nonces.settled(b.nonce)
	}
	say(`era boundary (birth 1000, last includable block 1063): ${seen.join('; ')}`)
	assert.equal(seen.find((s) => s.endsWith(': 20')), 'finalized 1066: 20')
})

test('G5 (held): reconnect storm: 30 in flight, every subscription lost, half the transactions lost too; no nonce is used twice while live and every gap closes', async () => {
	mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_765_000_000_000 })
	try {
		const node = new Node()
		const { nonces, takes } = rig(node)
		const send = nonceManagedSend<Tx>(
			nonces,
			async (tx, signing) => {
				takes.push({ block: node.head, nonce: signing.nonce, spender: tx.spender })
				return { included: node.submit(tx, signing.nonce, signing.birth as number) }
			},
			(tx) => tx.hash
		)
		const mk = (k: number): Tx => ({ kind: 'issue', spender: wallet(k), hash: `0x${(++seq).toString(16).padStart(64, '0')}` })
		for (let k = 0; k < 30; k++) await send(mk(k))
		// Two reconnects in a row; the first also loses every other transaction from the pool.
		node.reconnect()
		for (const n of [...node.pool.keys()]) if (n % 2 === 0) node.pool.delete(n)
		await blocks(node, 1)
		node.reconnect()
		// Traffic goes on: one transaction every 5 blocks for 300 blocks.
		let k = 100
		await blocks(node, 300, async (head) => {
			if (head % 5 === 0) await send(mk(k++)).catch(() => undefined)
		})
		const reused = new Map<number, number>()
		for (const t of takes) reused.set(t.nonce, (reused.get(t.nonce) ?? 0) + 1)
		say(`storm: ${takes.length} nonces handed out; on chain now ${node.onChain}; included ${node.included.length}; expired in the pool ${node.expired.length}; nonces handed out twice ${[...reused.values()].filter((x) => x > 1).length}; pool refusals for a live nonce ${node.conflicts.length}; still in the pool ${node.pool.size}`)
		assert.equal(node.conflicts.length, 0)
		assert.ok(node.onChain > 7 + 30, 'every gap closed and later traffic flows')
	} finally {
		mock.timers.reset()
	}
})
