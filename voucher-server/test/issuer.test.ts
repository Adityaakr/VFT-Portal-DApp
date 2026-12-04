import { test } from 'node:test'
import assert from 'node:assert/strict'

import { type ChainVoucher, Issuer, type IssuerChain, Rejected, type Submitted, submitTx } from '../src/issuer.ts'
import { DailyBudget, IssueLimiter, StateFile } from '../src/rate-limit.ts'

type Hex = `0x${string}`
const LAUNCHPAD = `0x${'1a'.repeat(32)}` as Hex
const OWNER = `0x${'0e'.repeat(32)}` as Hex
const addr = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex
const vid = (n: number) => `0x${(0xf000 + n).toString(16).padStart(64, '0')}` as Hex

type Tx = { kind: 'issue' | 'revoke'; spender: string; id: string }

/**
 * A chain that holds vouchers per spender and lets each test decide what happens to every
 * transaction: included with the real id, refused, or left in the pool for ever.
 */
class MockChain implements IssuerChain<Tx> {
	owner = OWNER
	headNumber = 1000
	counter = 0
	vouchers = new Map<string, Record<string, ChainVoucher>>()
	sent: Tx[] = []
	/** Decides the fate of the next transactions, in order; default: included. */
	fates: Array<'include' | 'stall' | { reject: string } | { poolReject: string }> = []

	async head() {
		return this.headNumber
	}
	async issueTx(spender: Hex, _planck: bigint, duration: number) {
		// The prediction is the chain-wide counter now; the real id is whatever it is at inclusion.
		return { tx: { kind: 'issue' as const, spender, id: String(duration) }, predictedId: vid(this.counter) }
	}
	revokeTx(spender: string, id: string): Tx {
		return { kind: 'revoke', spender, id }
	}
	/** Another account issues a voucher: the chain-wide counter moves. */
	foreignIssue() {
		this.counter++
	}
	land(tx: Tx): Hex | undefined {
		if (tx.kind === 'issue') {
			const id = vid(this.counter++)
			this.vouchers.set(tx.spender, {
				...(this.vouchers.get(tx.spender) ?? {}),
				[id]: { owner: OWNER, expiry: this.headNumber + Number(tx.id), programs: [LAUNCHPAD] },
			})
			return id
		}
		const held = this.vouchers.get(tx.spender) ?? {}
		if (!held[tx.id]) throw new Rejected('InexistentVoucher')
		if (held[tx.id].expiry > this.headNumber) throw new Rejected('IrrevocableYet')
		delete held[tx.id]
		return undefined
	}
	async send(tx: Tx): Promise<Submitted> {
		this.sent.push(tx)
		const fate = this.fates.shift() ?? 'include'
		if (typeof fate === 'object' && 'poolReject' in fate) throw new Rejected(fate.poolReject)
		let landNow: () => void = () => {}
		const included = new Promise<Hex | undefined>((resolve, reject) => {
			if (fate === 'stall') {
				// Sits in the pool; lands later when the test says so.
				landNow = () => {
					try {
						resolve(this.land(tx))
					} catch (e) {
						reject(e)
					}
				}
				this.stalled.push(landNow)
				return
			}
			if (typeof fate === 'object') return reject(new Rejected(fate.reject))
			try {
				resolve(this.land(tx))
			} catch (e) {
				reject(e)
			}
		})
		included.catch(() => undefined)
		return { included }
	}
	stalled: Array<() => void> = []
	async vouchersOf(spender: string) {
		return { ...(this.vouchers.get(spender) ?? {}) }
	}
}

function setup(over: { includeTimeoutMs?: number } = {}) {
	const chain = new MockChain()
	const store = new StateFile()
	const limiter = new IssueLimiter(24 * 3600_000, store)
	const budget = new DailyBudget(1000n, store.data.budget)
	const logs: string[] = []
	const issuer = new Issuer(
		chain,
		store,
		limiter,
		budget,
		{
			launchpad: LAUNCHPAD,
			voucherPlanck: 10n,
			durationBlocks: 100,
			ensureFunded: async () => {},
			expiryMarginBlocks: 2,
			includeTimeoutMs: over.includeTimeoutMs ?? 1000,
		},
		(m) => logs.push(m),
		(m) => logs.push(m)
	)
	return { chain, store, limiter, budget, issuer, logs }
}

test('a transaction stuck in the pool does not hold the next request (P4A-12)', async () => {
	const { chain, issuer } = setup({ includeTimeoutMs: 400 })
	chain.fates = ['stall', 'include']
	const started = Date.now()
	const b = issuer.issue(addr(0xb)).catch((e) => e as Error)
	const c = await issuer.issue(addr(0xc))
	assert.ok(Date.now() - started < 300, 'C was not queued behind B for its whole timeout')
	assert.match(c, /^0x/)
	assert.match(String(await b), /timed out/, 'B itself times out')
})

test('after a timeout the real voucher id is read from the chain, not the prediction (P4A-12)', async () => {
	const { chain, issuer, store, limiter } = setup({ includeTimeoutMs: 100 })
	chain.fates = ['stall']
	const pending = issuer.issue(addr(0xb)).catch((e) => e as Error)
	await new Promise((r) => setTimeout(r, 20))
	// Someone else issues a voucher meanwhile, then B lands: B's real id is not the predicted one.
	chain.foreignIssue()
	chain.stalled.shift()!()
	const result = await pending
	const real = Object.keys(chain.vouchers.get(addr(0xb))!)[0]
	assert.equal(result, real, 'the id the chain holds')
	assert.notEqual(real, vid(0), 'which differs from the prediction')
	assert.deepEqual(
		store.data.vouchers.map((v) => [v.id, v.confirmed]),
		[[real, true]]
	)
	assert.equal(limiter.lastVoucher(addr(0xb)), real)
})

test('the sweeper revokes the real voucher of a record that only holds the prediction (P4A-12)', async () => {
	const { chain, issuer, store } = setup({ includeTimeoutMs: 50 })
	chain.fates = ['stall']
	await assert.rejects(issuer.issue(addr(0xb)), /timed out/)
	assert.equal(store.data.vouchers[0].confirmed, false, 'still a guess')
	chain.foreignIssue()
	chain.stalled.shift()!() // lands after the request gave up
	const real = Object.keys(chain.vouchers.get(addr(0xb))!)[0]
	assert.notEqual(store.data.vouchers[0].id, real)

	chain.headNumber += 200
	await issuer.sweep() // looks the voucher up and corrects the record
	await issuer.sweep()
	assert.deepEqual(chain.vouchers.get(addr(0xb)), {}, 'the real voucher was revoked')
	assert.deepEqual(store.data.vouchers, [])
	const revoked = chain.sent.filter((t) => t.kind === 'revoke').map((t) => t.id)
	assert.ok(!revoked.includes(vid(0)), 'the predicted id was never revoked')
})

test('InexistentVoucher does not drop a record while a voucher of ours is still on chain (P4A-12)', async () => {
	const { chain, issuer, store, logs } = setup()
	const id = await issuer.issue(addr(0xd))
	// A record that names the wrong id: the revoke fails with InexistentVoucher.
	store.data.vouchers[0].id = vid(999)
	chain.headNumber += 200
	await issuer.sweep()
	assert.equal(store.data.vouchers.length, 1, 'kept')
	assert.equal(store.data.vouchers[0].id, id, 'and corrected from the chain')
	await issuer.sweep()
	assert.deepEqual(store.data.vouchers, [])
	assert.deepEqual(chain.vouchers.get(addr(0xd)), {})
	assert.ok(logs.some((l) => l.includes(`revoked ${id}`)))

	// A record from an older state file (no `confirmed` field) is checked against the chain first.
	const id2 = await issuer.issue(addr(0x1d))
	Object.assign(store.data.vouchers[0], { id: vid(998), confirmed: undefined })
	chain.headNumber += 200
	await issuer.sweep()
	assert.deepEqual(store.data.vouchers, [])
	assert.ok(!chain.sent.some((t) => t.kind === 'revoke' && t.id === vid(998)), 'the wrong id was never sent')
	assert.ok(logs.some((l) => l.includes(`revoked ${id2}`)))
})

test('a voucher that is really gone is dropped, and a refused issue frees the wallet (P4A-12)', async () => {
	const { chain, issuer, store, limiter, budget } = setup()
	const id = await issuer.issue(addr(0xe))
	delete chain.vouchers.get(addr(0xe))![id] // the spender declined it, say
	chain.headNumber += 200
	await issuer.sweep()
	assert.deepEqual(store.data.vouchers, [])

	chain.fates = [{ poolReject: '1014: Priority is too low' }]
	await assert.rejects(issuer.issue(addr(0xf)), Rejected)
	assert.equal(limiter.retryAfterMs(addr(0xf)), 0, 'the wallet may ask again')
	assert.equal(budget.covers(1000n - 10n), true, 'only the first voucher is charged')
	assert.equal(store.data.vouchers.length, 0)
})

test('a revoke before expiry (IrrevocableYet) corrects the recorded expiry instead of failing for ever', async () => {
	const { chain, issuer, store } = setup()
	await issuer.issue(addr(0x10))
	store.data.vouchers[0].expiry = chain.headNumber - 1 // wrong: the chain says later
	await issuer.sweep()
	assert.equal(store.data.vouchers.length, 1)
	assert.equal(store.data.vouchers[0].expiry, chain.headNumber + 100 + 2)
})

test('issuer transactions are signed with the next free nonce, counting the pool (P4A-08, P4A-12)', async () => {
	const seen: unknown[] = []
	let cb!: (r: unknown) => void
	const tx = {
		signAndSend: async (_signer: unknown, options: { nonce: number }, statusCb: (r: never) => void) => {
			seen.push(options)
			cb = statusCb as (r: unknown) => void
			return () => {}
		},
	}
	const status = (over: Partial<Record<'isInBlock' | 'isDropped' | 'isInvalid' | 'isUsurped', boolean>>) => ({
		isInBlock: false,
		isDropped: false,
		isInvalid: false,
		isUsurped: false,
		type: 'Ready',
		...over,
	})
	const { included } = await submitTx(tx, 'signer', { errorName: () => 'X', issuedId: () => vid(7) })
	assert.deepEqual(seen, [{ nonce: -1 }])
	// Resolved on pool acceptance; inclusion comes later.
	cb({ status: status({ isInBlock: true }), events: [] })
	assert.equal(await included, vid(7))

	const refused = {
		signAndSend: async () => {
			throw new Error('1014: Priority is too low: (1000 vs 1000)')
		},
	}
	await assert.rejects(submitTx(refused, 'signer', { errorName: () => 'X', issuedId: () => undefined }), Rejected)

	const { included: dropped } = await submitTx(tx, 'signer', { errorName: () => 'X', issuedId: () => undefined })
	cb({ status: { ...status({ isDropped: true }), type: 'Dropped' }, events: [] })
	await assert.rejects(dropped, /Dropped/)
	// Dropped from one pool may still land: not a refusal, so the wallet is not freed (R-10).
	await assert.rejects(dropped, (e) => !(e instanceof Rejected))

	const { included: invalid } = await submitTx(tx, 'signer', { errorName: () => 'X', issuedId: () => undefined })
	cb({ status: { ...status({ isInvalid: true }), type: 'Invalid' }, events: [] })
	await assert.rejects(invalid, Rejected)

	// A connection lost while submitting: the transaction may be out. Not a refusal (R-10).
	const lost = {
		signAndSend: async () => {
			// 1012 is also a pool error code; here it is the WebSocket close code of a node restart.
			throw new Error('disconnected from wss://rpc.vara.network: 1012:: Service Restart')
		},
	}
	await assert.rejects(submitTx(lost, 'signer', { errorName: () => 'X', issuedId: () => undefined }), (e) => !(e instanceof Rejected))
})

test('a voucher whose wallet launched is marked and revoked first once it expires (M-20)', async () => {
	const { chain, issuer, store, logs } = setup()
	const idle = await issuer.issue(addr(0x20))
	const used = await issuer.issue(addr(0x21))
	issuer.onLaunched(addr(0x21).toUpperCase().replace('0X', '0x'))
	assert.deepEqual(
		store.data.vouchers.map((v) => [v.id, !!v.launched]),
		[
			[idle, false],
			[used, true],
		]
	)
	assert.ok(logs.some((l) => l.includes(`${used} paid for a Launch`)))
	// The chain refuses an early revoke, so nothing is sent before the expiry ...
	await issuer.sweep()
	assert.equal(chain.sent.filter((t) => t.kind === 'revoke').length, 0)
	// ... and right after it (100 blocks + a 2-block margin), the used voucher goes first.
	chain.headNumber += 103
	const batchOfOne = new Issuer(chain, store, new IssueLimiter(1), new DailyBudget(1n), {
		launchpad: LAUNCHPAD,
		voucherPlanck: 1n,
		durationBlocks: 100,
		ensureFunded: async () => {},
		sweepBatch: 1,
	}, () => {}, () => {})
	await batchOfOne.sweep()
	assert.deepEqual(
		chain.sent.filter((t) => t.kind === 'revoke').map((t) => t.id),
		[used]
	)
})
