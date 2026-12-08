/**
 * G3 slice d, ported in G4 (2026-12-08): RCD-05 / P4A-12 and G3-D-05, the issuer's nonces
 * (issuer.ts nonceManagedSend over keeper.ts NonceSource), on a small node model. The G3 case
 * "a lost status subscription keeps its nonce for ever" is inverted: the nonce now counts as of
 * unknown fate after `silentAfterMs` and is freed once its era has ended.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NonceSource, KEEPER_ERA_BLOCKS } from '../src/keeper.ts'
import { nonceManagedSend } from '../src/issuer.ts'

const say = (s: string) => console.log(`G3 ${s}`)

/** On-chain nonce, a pool, and blocks; `poolAware` decides what the nonce read counts. */
class Node {
	head = 5000
	onChain = 7
	pool = new Map<number, string>()
	constructor(readonly poolAware: boolean) {}
	nextIndex() {
		let n = this.onChain
		if (this.poolAware) while (this.pool.has(n)) n++
		return n
	}
	/** Includes the ready prefix of the pool. */
	produce() {
		this.head++
		const included: number[] = []
		while (this.pool.has(this.onChain)) {
			this.pool.delete(this.onChain)
			included.push(this.onChain++)
		}
		return included
	}
}

function issuerOn(node: Node) {
	const nonces = new NonceSource(
		async () => node.nextIndex(),
		async () => ({ number: node.head, finalized: node.head - 2, best: node.head, signing: {} }),
		KEEPER_ERA_BLOCKS,
		{ inPool: async (h) => [...node.pool.values()].includes(h) }
	)
	const watchers = new Map<number, { resolve: () => void; reject: (e: unknown) => void; silent: boolean }>()
	const submitted: number[] = []
	let silentNext = false
	let loseNext = false
	const send = nonceManagedSend<{ hash: { toHex(): string } }>(
		nonces,
		async (tx, signing) => {
		const nonce = signing.nonce as number
		submitted.push(nonce)
		if (node.pool.has(nonce) || nonce < node.onChain) throw new Error('1014: Priority is too low: (x vs x)')
		if (!loseNext) node.pool.set(nonce, tx.hash.toHex())
		let w!: { resolve: () => void; reject: (e: unknown) => void; silent: boolean }
		const included = new Promise<undefined>((resolve, reject) => (w = { resolve: () => resolve(undefined), reject, silent: silentNext }))
		included.catch(() => undefined)
		watchers.set(nonce, w)
		silentNext = false
		loseNext = false
		return { included }
		},
		undefined,
		SILENT_MS
	)
	const block = () => {
		for (const n of node.produce()) {
			const w = watchers.get(n)
			if (w && !w.silent) w.resolve()
			watchers.delete(n)
		}
	}
	return {
		send,
		block,
		submitted,
		/** The next transaction's status subscription is lost (WsProvider drops author_* subscriptions on reconnect). */
		silenceNext: () => (silentNext = true),
		/** ...and the transaction itself is lost with the node's pool (the node restarted). */
		loseNext: () => (loseNext = true),
	}
}

const SILENT_MS = 5
const tick = () => new Promise((r) => setTimeout(r, SILENT_MS * 3))

let seq = 0
const tx = () => ({ hash: { toHex: () => `0x${(++seq).toString(16).padStart(64, '0')}` } })

test('RCD-05: five issuer transactions signed in one block get five nonces, even with a nonce read that ignores the pool', async () => {
	for (const poolAware of [true, false]) {
		const node = new Node(poolAware)
		const i = issuerOn(node)
		const res = await Promise.allSettled([i.send(tx()), i.send(tx()), i.send(tx()), i.send(tx()), i.send(tx())])
		i.block()
		say(`RCD-05 pool-aware read ${poolAware}: nonces ${JSON.stringify(i.submitted)}; refused ${res.filter((r) => r.status === 'rejected').length}; on chain now ${node.onChain}`)
		assert.deepEqual(i.submitted, [7, 8, 9, 10, 11])
	}
})

test('G3-D-05 (fix): a transaction whose status subscription is lost frees its nonce once its era has ended; later issues are not stuck behind the gap', async () => {
	const node = new Node(true)
	const i = issuerOn(node)
	await i.send(tx())
	i.block() // nonce 7 included
	// A reconnect while nonce 8 is in flight: polkadot-js does not re-create author_* subscriptions,
	// so its `included` never settles; the node that restarted lost its pool, so the transaction is
	// gone as well.
	i.silenceNext()
	i.loseNext()
	await i.send(tx())
	await tick() // the watchdog marks nonce 8 of unknown fate
	const later: number[] = []
	for (let b = 0; b < 400; b++) {
		if (b % 40 === 0) {
			const before = i.submitted.length
			await i.send(tx()).catch(() => undefined)
			later.push(i.submitted[before])
		}
		i.block()
		node.head += 1
	}
	say(`G3-D-05: nonce 8 lost with a silent subscription; nonces of the next issues over ${node.head - 5000} blocks: ${JSON.stringify(later)}; on chain now ${node.onChain}; in the pool: ${node.pool.size}`)
	assert.ok(later.includes(8), `the gap was filled: ${JSON.stringify(later)}`)
	assert.ok(node.onChain > 9, `issues after the gap were included: on chain ${node.onChain}`)
	assert.equal(node.pool.size, 0)
})

