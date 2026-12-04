import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GearApi, GearKeyring, HexString } from '@gear-js/api'
import type { SubmittableExtrinsic } from '@polkadot/api/types'
import { u8aToHex } from '@polkadot/util'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { Sails } from 'sails-js'
import { SailsIdlParser } from 'sails-js-parser'

import { HttpError, createHandler } from './app.ts'
import { ReplayGuard } from './auth.ts'
import { isDevChain, isDevSeed, loadConfig } from './config.ts'
import { Keeper, withTimeout } from './keeper.ts'
import { DailyBudget, IssueLimiter, SlidingCap, StateFile } from './rate-limit.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const READ_MS = 20_000
/** Blocks added to a voucher's recorded expiry, so a revoke is never sent a block early. */
const EXPIRY_MARGIN_BLOCKS = 20
/** A voucher that still cannot be revoked this long after it expired (~7 days) is given up on. */
const ABANDON_AFTER_BLOCKS = 201_600
const SWEEP_MS = 10 * 60_000
const SWEEP_BATCH = 20

/** The chain refused the extrinsic for good; `message` is the error's name. */
class Rejected extends Error {}

async function main() {
	const cfg = loadConfig(process.env)
	await cryptoWaitReady()
	const api = await withTimeout(GearApi.create({ providerAddress: cfg.node }), 60_000, 'node connection')
	// A dropped node connection leaves the API object unusable here; exit so the supervisor
	// (systemd / docker restart policy) brings the service back with a fresh connection.
	api.on('disconnected', () => {
		console.error('[voucher] node disconnected, exiting for a clean restart')
		process.exit(1)
	})
	const read = <T>(p: Promise<T>, what: string) => withTimeout(p, READ_MS, what)

	const chain = (await read(api.rpc.system.chain(), 'chain name')).toString()
	// Part of the text every sponsorship request signs; published in /health for the frontend.
	const genesis = api.genesisHash.toHex()
	if ((isDevSeed(cfg.issuerSeed) || isDevSeed(cfg.keeperSeed)) && !isDevChain(chain, cfg.node)) {
		throw new Error(`ISSUER_SEED / KEEPER_SEED is a public dev seed; refusing to use it on "${chain}"`)
	}
	const issuer = await GearKeyring.fromSuri(cfg.issuerSeed)
	const keeperSigner = await GearKeyring.fromSuri(cfg.keeperSeed)
	if (issuer.address === keeperSigner.address) {
		throw new Error('ISSUER_SEED and KEEPER_SEED are the same account; their nonces would collide')
	}
	if (cfg.durationBlocks < api.voucher.minDuration || cfg.durationBlocks > api.voucher.maxDuration) {
		throw new Error(`VOUCHER_DURATION_BLOCKS must be ${api.voucher.minDuration}..${api.voucher.maxDuration} on this chain`)
	}

	const valuePerGas = BigInt(
		((api.consts as any).gearBank.gasMultiplier.toJSON() as { valuePerGas: string | number }).valuePerGas
	)
	// 10 % headroom for the transaction fee on top of the message gas.
	const VOUCHER_PLANCK = (cfg.launchGas * valuePerGas * 11n) / 10n
	if (VOUCHER_PLANCK > cfg.maxVoucherPlanck || VOUCHER_PLANCK > cfg.dailyBudgetPlanck) {
		throw new Error(`a voucher would be ${VOUCHER_PLANCK} planck, above MAX_VOUCHER_VARA or DAILY_BUDGET_VARA`)
	}
	console.log(`[voucher] ${chain}: ${valuePerGas} planck/gas -> voucher ${VOUCHER_PLANCK} planck for ${cfg.launchGas} gas`)

	// An unusable state file disables issuing (503) but must not stop the keeper.
	const store = new StateFile(cfg.stateFile ?? join(ROOT, 'voucher-state.json'))
	const saveQuietly = () => {
		try {
			store.save()
		} catch (e) {
			console.error(`[voucher] ALERT cannot write the state file: ${String(e)}`)
		}
	}
	const limiter = new IssueLimiter(cfg.windowMs, store)
	const budget = new DailyBudget(cfg.dailyBudgetPlanck, store.data.budget, () => store.save())
	const replays = new ReplayGuard()
	const perIp = new SlidingCap(3600_000, cfg.perIpPerHour)
	const global = new SlidingCap(3600_000, cfg.globalPerHour)
	const attempts = new SlidingCap(60_000, cfg.requestsPerIpPerMinute)
	const verifications = new SlidingCap(1000, cfg.signatureChecksPerSecond)
	// IPs are logged only as a short hash, salted per process so it cannot be reversed by listing.
	const logSalt = randomBytes(16)
	const ipTag = (ip: string) => createHash('sha256').update(logSalt).update(ip).digest('hex').slice(0, 8)

	const sails = new Sails(await SailsIdlParser.new())
	sails.parseIdl(readFileSync(join(ROOT, 'idl', 'launchpad.idl'), 'utf8'))
	sails.setApi(api)
	sails.setProgramId(cfg.launchpad)
	const launchpad = sails.services.Launchpad.queries
	const keeper = new Keeper(api, sails, keeperSigner, {
		valuePerGas,
		maxGas: cfg.keeperMaxGas,
		budget: new DailyBudget(cfg.keeperDailyBudgetPlanck, store.ok ? store.data.keeperBudget : undefined, saveQuietly),
		keepAlivePlanck: api.existentialDeposit.toBigInt(),
	})

	// The issuer signs one extrinsic at a time (issues and revokes alike), so nonces never collide
	// and two requests for one address cannot both pass the limiter.
	let queue: Promise<unknown> = Promise.resolve()
	let queued = 0
	function serial<T>(job: () => Promise<T>): Promise<T> {
		queued++
		const run = queue.then(job).finally(() => queued--)
		queue = run.catch(() => undefined)
		return run
	}

	/**
	 * Signs and sends as the issuer; resolves once the extrinsic is in a block, with the id from
	 * its `VoucherIssued` event if it has one.
	 */
	function submit(tx: SubmittableExtrinsic<'promise'>, what: string): Promise<HexString | undefined> {
		return withTimeout(
			new Promise<HexString | undefined>((resolve, reject) => {
				tx.signAndSend(issuer, ({ status, dispatchError, events }) => {
					if (dispatchError) {
						const name = dispatchError.isModule
							? api.registry.findMetaError(dispatchError.asModule).name
							: dispatchError.type
						reject(new Rejected(name))
					} else if (status.isInBlock) {
						for (const { event } of events) {
							if (api.events.gearVoucher.VoucherIssued.is(event)) return resolve(event.data[2].toHex())
						}
						resolve(undefined)
					} else if (status.isDropped || status.isInvalid || status.isUsurped) reject(new Rejected(status.type))
				}).catch((e) => reject(new Rejected(String(e))))
			}),
			60_000,
			what
		)
	}

	/** Why sponsorship is paused right now, if it is; refreshed by every attempt to issue. */
	let paused: string | undefined

	/** Refuses while the issuer, the daily budget or the launchpad's reserve cannot back a launch. */
	async function ensureFunded() {
		const [balance, free, config] = await Promise.all([
			read(api.balance.findOut(issuer.address), 'issuer balance'),
			read(launchpad.FreeBalance().call(), 'FreeBalance'),
			read(launchpad.Config().call(), 'Config'),
		])
		const minFree = BigInt((config as { min_free_balance: string | number | bigint }).min_free_balance)
		paused = undefined
		if (balance.toBigInt() < cfg.issuerFloorPlanck + VOUCHER_PLANCK) paused = 'issuer balance is at its floor'
		else if (!budget.covers(VOUCHER_PLANCK)) paused = 'daily budget is spent'
		// Below its reserve the launchpad rejects every Launch (LowReserve); a voucher would be wasted.
		else if (BigInt(free as string | number | bigint) < minFree + cfg.reserveMarginPlanck) paused = 'launchpad reserve is low'
		if (paused) {
			console.error(`[voucher] ALERT sponsorship is paused: ${paused}`)
			throw new HttpError(503, 'sponsorship is paused')
		}
	}

	const dropVoucher = (record: unknown) => {
		store.data.vouchers = store.data.vouchers.filter((v) => v !== record)
		store.save()
	}

	async function issueVoucher(spender: HexString): Promise<HexString> {
		await ensureFunded()
		const head = (await read(api.rpc.chain.getHeader(), 'head')).number.toNumber()
		const { extrinsic, voucherId: predicted } = await api.voucher.issue(
			spender,
			VOUCHER_PLANCK,
			cfg.durationBlocks,
			[cfg.launchpad],
			false
		)
		// Record first: a crash or a timeout after sending must not allow a second voucher, and the
		// sweeper must know about a voucher that may exist.
		const record = { id: predicted as string, spender, expiry: head + cfg.durationBlocks + EXPIRY_MARGIN_BLOCKS }
		store.data.vouchers.push(record)
		budget.spend(VOUCHER_PLANCK)
		limiter.record(spender, 'pending')
		try {
			// The id depends on the issuer's on-chain counter, so only the event is authoritative.
			const voucherId = await submit(extrinsic, 'voucher issue')
			if (!voucherId) throw new Error('no VoucherIssued event in the block')
			record.id = voucherId
			limiter.record(spender, voucherId)
			return voucherId
		} catch (e) {
			// Only a definite refusal frees the address; after a timeout the voucher may exist.
			if (e instanceof Rejected) {
				limiter.forget(spender)
				budget.refund(VOUCHER_PLANCK)
				dropVoucher(record)
			}
			throw e
		}
	}

	/** Revokes expired vouchers so whatever the spender did not use returns to the issuer. */
	async function sweep() {
		if (!store.ok) return
		const head = (await read(api.rpc.chain.getHeader(), 'head')).number.toNumber()
		for (const v of store.data.vouchers.filter((v) => head > v.expiry).slice(0, SWEEP_BATCH)) {
			await serial(async () => {
				try {
					await submit(api.voucher.revoke(v.spender, v.id), 'voucher revoke')
					console.log(`[voucher] revoked ${v.id}`)
					dropVoucher(v)
				} catch (e) {
					const gone = e instanceof Rejected && e.message === 'InexistentVoucher'
					if (gone || head > v.expiry + ABANDON_AFTER_BLOCKS) dropVoucher(v)
					if (!gone) console.error(`[voucher] revoke ${v.id} failed: ${String(e)}`)
				}
			})
		}
	}

	const server = createServer(
		createHandler({
			origins: cfg.origins,
			health: () => {
				const keeperTickAgeMs = keeper.lastTickAt ? Date.now() - keeper.lastTickAt : null
				const ok = api.isConnected && keeperTickAgeMs !== null && keeperTickAgeMs < Math.max(300_000, 10 * cfg.keeperMs)
				return {
					status: ok ? 200 : 503,
					body: {
						ok,
						// What a browser needs to build the signed text (see auth.ts `sponsorMessage`).
						genesis,
						launchpad: cfg.launchpad,
						issuer: u8aToHex(issuer.publicKey),
						keeperTickAgeMs,
						issuing: store.ok && !paused,
					},
				}
			},
			voucher: {
				genesis,
				launchpad: cfg.launchpad,
				proxyHops: cfg.proxyHops,
				durationBlocks: cfg.durationBlocks,
				launchGas: cfg.launchGas,
				storeOk: () => store.ok,
				limiter,
				replays,
				perIp,
				global,
				attempts,
				verifications,
				queued: () => queued,
				issue: (spender) =>
					serial(async () => {
						if (limiter.retryAfterMs(spender) > 0) throw new HttpError(429, 'one gas-sponsored launch per wallet per day')
						return issueVoucher(spender)
					}),
				ipTag,
				log: (m) => console.log(m),
				error: (m, e) => console.error(m, e),
			},
		})
	)
	// Slow or idle clients must not hold sockets open.
	server.headersTimeout = 10_000
	server.requestTimeout = 15_000
	server.keepAliveTimeout = 5_000

	server.listen(cfg.port, () => console.log(`[voucher] listening on :${cfg.port} for launchpad ${cfg.launchpad}`))
	setInterval(() => {
		keeper.tick().catch((e) => console.error('[keeper] tick failed', e))
	}, cfg.keeperMs)
	setInterval(() => {
		sweep().catch((e) => console.error('[voucher] sweep failed', e))
	}, SWEEP_MS)
	for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0))
}

main().catch((e) => {
	console.error(e)
	process.exit(1)
})
