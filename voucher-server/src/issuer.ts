import { HttpError } from './app.ts'
import { describeError, isNotInPool, isPoolRefusal, withTimeout } from './util.ts'
import type { DailyBudget, IssueLimiter, StateFile, VoucherRecord } from './rate-limit.ts'

type Hex = `0x${string}`

/** The chain refused the extrinsic for good (pool refusal or dispatch error); `message` names it. */
export class Rejected extends Error {}

/** A transaction the pool accepted; `included` settles once it is in a block. */
export type Submitted = {
	/** The `VoucherIssued` id when the extrinsic issued one; rejects with `Rejected` on a refusal. */
	included: Promise<Hex | undefined>
}

/** A voucher as the chain holds it. */
export type ChainVoucher = { owner: string; expiry: number; programs: string[] | null }

/** What the issuer needs from the chain; `main.ts` implements it with gear-js. */
export type IssuerChain<Tx = unknown> = {
	/** The issuer's public key, 0x + 64 lowercase hex. */
	owner: Hex
	head(): Promise<number>
	/** Builds an issue extrinsic; `predictedId` is only a guess from a chain-wide counter. */
	issueTx(spender: Hex, planck: bigint, durationBlocks: number, programs: Hex[]): Promise<{ tx: Tx; predictedId: Hex }>
	revokeTx(spender: string, voucherId: string): Tx
	/**
	 * Signs with the next free nonce, counting the issuer's transactions still in the pool and
	 * those in flight (`nonceManagedSend`, RCD-05), and resolves as soon as the pool accepted it.
	 * Rejects with `Rejected` when the pool refuses it.
	 */
	send(tx: Tx): Promise<Submitted>
	/** Every voucher `spender` holds, by id. */
	vouchersOf(spender: string): Promise<Record<string, ChainVoucher>>
}

export type IssuerOptions = {
	launchpad: Hex
	voucherPlanck: bigint
	durationBlocks: number
	/** Throws an HttpError (503) while sponsorship is paused (balance, budget, reserve). */
	ensureFunded: () => Promise<void>
	/** Blocks added to a voucher's recorded expiry, so a revoke is never sent a block early. */
	expiryMarginBlocks?: number
	/** A record whose voucher cannot be revoked this long after it expired is given up on. */
	abandonAfterBlocks?: number
	/** How long to wait for the pool to accept a transaction, and for it to reach a block. */
	sendTimeoutMs?: number
	includeTimeoutMs?: number
	sweepBatch?: number
}

/**
 * Issues and revokes vouchers as the issuer account.
 *
 * Only signing and handing a transaction to the pool are serialised; waiting for the block
 * happens outside the queue, so one slow transaction no longer holds every other request for a
 * minute, and the next transaction is signed with the next nonce instead of the same one (P4A-12).
 */
export class Issuer<Tx = unknown> {
	private queue: Promise<unknown> = Promise.resolve()
	/** Requests waiting for the issuer's queue right now. */
	queued = 0
	private readonly margin: number
	private readonly abandonAfter: number
	private readonly sendMs: number
	private readonly includeMs: number
	private readonly batch: number

	constructor(
		private readonly chain: IssuerChain<Tx>,
		private readonly store: StateFile,
		private readonly limiter: IssueLimiter,
		private readonly budget: DailyBudget,
		private readonly opts: IssuerOptions,
		private readonly log: (msg: string) => void = console.log,
		private readonly warn: (msg: string) => void = console.error
	) {
		this.margin = opts.expiryMarginBlocks ?? 2
		this.abandonAfter = opts.abandonAfterBlocks ?? 201_600
		this.sendMs = opts.sendTimeoutMs ?? 30_000
		this.includeMs = opts.includeTimeoutMs ?? 60_000
		this.batch = opts.sweepBatch ?? 20
	}

	private serial<T>(job: () => Promise<T>): Promise<T> {
		this.queued++
		const run = this.queue.then(job).finally(() => this.queued--)
		this.queue = run.catch(() => undefined)
		return run
	}

	private get vouchers(): VoucherRecord[] {
		return this.store.data.vouchers
	}

	private drop(record: VoucherRecord) {
		this.store.data.vouchers = this.vouchers.filter((v) => v !== record)
		this.store.save()
	}

	/** Issues one voucher to `spender`; resolves with its id as the chain reported it. */
	async issue(spender: Hex): Promise<Hex> {
		const { record, submitted } = await this.serial(async () => {
			// Re-checked inside the queue: two requests for one wallet cannot both pass.
			if (this.limiter.retryAfterMs(spender) > 0) throw new HttpError(429, 'one gas-sponsored launch per wallet per day')
			await this.opts.ensureFunded()
			const head = await this.chain.head()
			const { tx, predictedId } = await this.chain.issueTx(spender, this.opts.voucherPlanck, this.opts.durationBlocks, [
				this.opts.launchpad,
			])
			// Record first: a crash or a timeout after sending must not allow a second voucher, and
			// the sweeper must know about a voucher that may exist. The predicted id is a guess
			// until the event (or a lookup on chain) confirms it.
			const record: VoucherRecord = {
				id: predictedId,
				spender,
				expiry: head + this.opts.durationBlocks + this.margin,
				confirmed: false,
			}
			this.vouchers.push(record)
			this.budget.spend(this.opts.voucherPlanck)
			this.limiter.record(spender, 'pending')
			try {
				return { record, submitted: await withTimeout(this.chain.send(tx), this.sendMs, 'voucher submit') }
			} catch (e) {
				// Only a definite refusal frees the wallet; after a timeout the voucher may exist.
				if (e instanceof Rejected) this.undo(record)
				throw e
			}
		})
		try {
			const id = await withTimeout(submitted.included, this.includeMs, 'voucher issue')
			if (!id) throw new Error('no VoucherIssued event in the block')
			this.confirm(record, id)
			return id
		} catch (e) {
			if (e instanceof Rejected) {
				this.undo(record)
				throw e
			}
			// The outcome is unknown: the chain says whether a voucher of ours exists.
			const found = await this.findOnChain(record).catch(() => undefined)
			if (found) {
				this.confirm(record, found.id, found.expiry)
				return found.id
			}
			throw e
		}
	}

	private undo(record: VoucherRecord) {
		this.limiter.forget(record.spender)
		this.budget.refund(this.opts.voucherPlanck)
		this.drop(record)
	}

	private confirm(record: VoucherRecord, id: Hex, chainExpiry?: number) {
		record.id = id
		record.confirmed = true
		if (chainExpiry !== undefined) record.expiry = chainExpiry + this.margin
		this.limiter.record(record.spender, id)
	}

	/**
	 * The voucher of ours, for the launchpad, that `record` stands for: the newest one held by
	 * its spender that no other record already names.
	 */
	private async findOnChain(record: VoucherRecord): Promise<{ id: Hex; expiry: number } | undefined> {
		const held = await this.chain.vouchersOf(record.spender)
		const known = new Set(this.vouchers.filter((v) => v !== record).map((v) => v.id))
		let best: { id: Hex; expiry: number } | undefined
		for (const [id, v] of Object.entries(held)) {
			if (v.owner.toLowerCase() !== this.chain.owner || known.has(id)) continue
			if (v.programs && !v.programs.includes(this.opts.launchpad)) continue
			if (!best || v.expiry > best.expiry) best = { id: id as Hex, expiry: v.expiry }
		}
		return best
	}

	/**
	 * The wallet launched, so its voucher has done its job. The chain refuses to revoke a
	 * voucher before it expires (`IrrevocableYet`), so it is marked and revoked first thing once
	 * it does (M-20); until then the spender could still use it for other launchpad calls.
	 */
	onLaunched(creator: string) {
		const spender = creator.toLowerCase()
		let marked = false
		for (const v of this.vouchers) {
			if (v.spender === spender && !v.launched) {
				v.launched = true
				marked = true
				this.log(`[voucher] ${v.id} paid for a Launch by ${spender}; revoking it once it expires (block ${v.expiry})`)
			}
		}
		if (!marked) return
		try {
			this.store.save()
		} catch {
			// an unusable state file has already raised its own ALERT
		}
	}

	/** Revokes expired vouchers so whatever the spender did not use returns to the issuer. */
	async sweep() {
		if (!this.store.ok) return
		const head = await this.chain.head()
		// Used vouchers first: nothing honest will ever be paid with them again.
		const due = this.vouchers
			.filter((v) => head > v.expiry)
			.sort((a, b) => Number(!!b.launched) - Number(!!a.launched))
			.slice(0, this.batch)
		for (const v of due) await this.revokeOne(v, head)
	}

	private async revokeOne(v: VoucherRecord, head: number) {
		try {
			if (!v.confirmed) {
				// The id may be the prediction: look the real one up before revoking anything.
				const found = await this.findOnChain(v)
				if (!found) {
					// Nothing of ours: the issue never landed. Kept a while in case the node lags.
					if (head > v.expiry + this.opts.durationBlocks) {
						this.log(`[voucher] no voucher of ours for ${v.spender} on chain; dropping its record`)
						this.drop(v)
					}
					return
				}
				Object.assign(v, { id: found.id, confirmed: true, expiry: found.expiry + this.margin })
				this.store.save()
				if (head <= v.expiry) return
			}
			const submitted = await this.serial(() => withTimeout(this.chain.send(this.chain.revokeTx(v.spender, v.id)), this.sendMs, 'revoke submit'))
			await withTimeout(submitted.included, this.includeMs, 'voucher revoke')
			this.log(`[voucher] revoked ${v.id}`)
			this.drop(v)
		} catch (e) {
			const name = e instanceof Rejected ? e.message : ''
			if (name === 'InexistentVoucher' || name === 'IrrevocableYet') {
				// The record is wrong about the id or the expiry: the chain decides (P4A-12).
				const found = await this.findOnChain(v).catch(() => undefined)
				if (!found) {
					this.log(`[voucher] ${v.id} is already gone; dropping its record`)
					this.drop(v)
					return
				}
				if (found.id !== v.id || found.expiry + this.margin !== v.expiry) {
					this.log(`[voucher] record for ${v.spender} corrected to ${found.id}, expiring at block ${found.expiry}`)
					Object.assign(v, { id: found.id, confirmed: true, expiry: found.expiry + this.margin })
					this.store.save()
					return
				}
			}
			this.warn(`[voucher] revoke ${v.id} failed: ${describeError(e)}`)
			if (head > v.expiry + this.abandonAfter) {
				this.warn(`[voucher] ALERT giving up on revoking ${v.id} of ${v.spender}; revoke it by hand`)
				this.drop(v)
			}
		}
	}
}

export { describeError }

/** The part of a polkadot-js extrinsic `submitTx` uses. */
export type Signable<Result> = {
	signAndSend(account: unknown, options: { nonce: number } & Record<string, unknown>, cb: (result: Result) => void): Promise<() => void>
	/** Set once signed: finds the transaction in the node's pool (RCD-03). */
	readonly hash?: { toHex(): string }
}

/** A nonce and the era options to sign one transaction with (see `NonceSource`). */
export type Signing = { nonce: number } & Record<string, unknown>

/** What `nonceManagedSend` needs of `NonceSource`. */
export type Nonces = {
	take(): Promise<{ nonce: number; signing: Record<string, unknown> }>
	settled(nonce: number): void
	unknown(nonce: number, hash?: string): void
	notInPool(nonce: number, hash?: string): Promise<void>
}

/**
 * Sends every issuer transaction (issues and the sweeper's revokes) with a nonce from one
 * `NonceSource` (re-check RCD-05). With `nonce: -1` polkadot-js asks the runtime's
 * `AccountNonceApi`, which on Vara is the on-chain nonce and ignores the pool: two issuer
 * transactions signed in one block got the same nonce and the second was refused (`1014`).
 * The nonce is held until the transaction is in a block or refused; an unknown fate holds it
 * until its era has ended.
 */
export function nonceManagedSend<Tx>(
	nonces: Nonces,
	submit: (tx: Tx, signing: Signing) => Promise<Submitted>,
	hashOf: (tx: Tx) => string | undefined = (tx) => (tx as { hash?: { toHex(): string } }).hash?.toHex(),
	/**
	 * How long a transaction may go without a status before its fate counts as unknown (held until
	 * its era ends, then freed). polkadot-js drops `author_*` subscriptions on a reconnect, so
	 * `included` may never settle; without this the nonce stayed held for good and every later
	 * issuer transaction queued behind the gap until a restart (G3-D-05). Default: one era of
	 * 3-second blocks, the issues' own mortality. Marking the fate unknown frees nothing by itself:
	 * the nonce is still held until its era has ended on the finalized chain. A longer wait (it was
	 * two eras) let issues signed after the loss expire behind the gap, each one an error, a 24 h
	 * wallet hold and a spent budget slot (G5-D-01).
	 */
	silentAfterMs = 64 * 3_000
): (tx: Tx) => Promise<Submitted> {
	const fate = async (nonce: number, tx: Tx, e: unknown) => {
		const message = e instanceof Rejected ? e.message : describeError(e)
		if (e instanceof Rejected || isPoolRefusal(message)) nonces.settled(nonce)
		else if (isNotInPool(message)) await nonces.notInPool(nonce, safeHash(hashOf, tx))
		else nonces.unknown(nonce, safeHash(hashOf, tx))
	}
	return async (tx) => {
		const { nonce, signing } = await nonces.take()
		let submitted: Submitted
		try {
			submitted = await submit(tx, { ...signing, nonce })
		} catch (e) {
			await fate(nonce, tx, e)
			throw e
		}
		// The first of: its status, or no status for `silentAfterMs` (G3-D-05). Once the wait has
		// run out, a late status changes nothing: the nonce is held as unknown until its era ends,
		// and a late answer must not free a nonce another transaction may hold by then.
		let decided = false
		const timer = setTimeout(() => {
			if (decided) return
			decided = true
			nonces.unknown(nonce, safeHash(hashOf, tx))
		}, silentAfterMs)
		;(timer as { unref?: () => void }).unref?.()
		submitted.included
			.then(
				() => {
					if (decided) return
					decided = true
					clearTimeout(timer)
					nonces.settled(nonce)
				},
				(e) => {
					if (decided) return
					decided = true
					clearTimeout(timer)
					return fate(nonce, tx, e)
				}
			)
			.catch(() => undefined)
		return submitted
	}
}

function safeHash<Tx>(hashOf: (tx: Tx) => string | undefined, tx: Tx): string | undefined {
	try {
		return hashOf(tx)
	} catch {
		return undefined
	}
}

type TxResult<E, Ev> = {
	status: { isInBlock: boolean; isDropped: boolean; isInvalid: boolean; isUsurped: boolean; type: string }
	dispatchError?: E
	events: Ev[]
}

/**
 * Signs with `signing` (its nonce and era: see `nonceManagedSend`) and resolves as soon as the
 * pool accepted the transaction. `included` settles when it is in a block, with
 * `issuedId(events)`. `nonce: -1`, the default, is not pool-aware on Vara (RCD-05): use it only
 * for a transaction that is alone in its block.
 */
export function submitTx<E, Ev>(
	tx: Signable<TxResult<E, Ev>>,
	signer: unknown,
	decode: { errorName: (e: E) => string; issuedId: (events: Ev[]) => Hex | undefined },
	signing: Signing = { nonce: -1 }
): Promise<Submitted> {
	let settle!: { resolve: (id: Hex | undefined) => void; reject: (e: unknown) => void }
	const included = new Promise<Hex | undefined>((resolve, reject) => (settle = { resolve, reject }))
	included.catch(() => undefined) // observed by the caller; never an unhandled rejection
	let unsub: (() => void) | undefined
	let done = false
	const finish = (f: () => void) => {
		if (done) return
		done = true
		f()
		unsub?.()
	}
	return tx
		.signAndSend(signer, signing, ({ status, dispatchError, events }) => {
			if (dispatchError) finish(() => settle.reject(new Rejected(decode.errorName(dispatchError))))
			else if (status.isInBlock) finish(() => settle.resolve(decode.issuedId(events)))
			else if (status.isInvalid || status.isUsurped) finish(() => settle.reject(new Rejected(status.type)))
			// Dropped from this node's pool only: it may have reached other nodes and still be
			// included, so its fate is unknown, not a refusal (review 2026-12-04, R-10).
			else if (status.isDropped) finish(() => settle.reject(new Error(`voucher transaction ${status.type}`)))
		})
		.then((u) => {
			unsub = u
			if (done) u()
			return { included }
		})
		.catch((e) => {
			const message = describeError(e)
			// The pool refused it (bad nonce, priority, balance): nothing was sent. Any other
			// failure (the connection dropped while submitting) may have sent it (R-10).
			throw isPoolRefusal(message) ? new Rejected(message) : new Error(`voucher submit failed: ${message}`)
		})
}
