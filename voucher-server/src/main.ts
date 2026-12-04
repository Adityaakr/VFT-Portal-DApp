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
import { Issuer, type IssuerChain, describeError, submitTx } from './issuer.ts'
import { Keeper, type LaunchpadPort, withTimeout } from './keeper.ts'
import { DailyBudget, IssueLimiter, SlidingCap, StateFile } from './rate-limit.ts'
import { WVARA_PAUSE_IDL, WvaraMonitor, wvaraFromConfig } from './wvara.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const READ_MS = 20_000
/** Blocks added to a voucher's recorded expiry, so a revoke is never sent a block early. */
const EXPIRY_MARGIN_BLOCKS = 2
/** Vouchers live minutes, so expired ones are looked for every minute and revoked at once. */
const SWEEP_MS = 60_000
/** How often the wVARA pause state is read. */
const WVARA_CHECK_MS = 60_000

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
	const chainType = (await read(api.rpc.system.chainType(), 'chain type')).type
	if ((isDevSeed(cfg.issuerSeed) || isDevSeed(cfg.keeperSeed)) && !isDevChain(chainType, genesis)) {
		throw new Error(`ISSUER_SEED / KEEPER_SEED is a public dev seed; refusing to use it on "${chain}" (${chainType}, genesis ${genesis})`)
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
	const store = new StateFile(cfg.stateFile ?? join(ROOT, 'voucher-state.json'), console.error, {
		requireExisting: cfg.production && !cfg.stateFileInit,
	})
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
	// wVARA's pauser is a bridge account: watch it (H-04).
	const wvaraAddress =
		cfg.wvaraAddress ?? (await read(launchpad.Config().call(), 'Config').then(wvaraFromConfig, () => null))
	let wvaraQuery: (() => Promise<boolean>) | null = null
	if (wvaraAddress) {
		const wvaraSails = new Sails(await SailsIdlParser.new())
		wvaraSails.parseIdl(WVARA_PAUSE_IDL)
		wvaraSails.setApi(api)
		wvaraSails.setProgramId(wvaraAddress as HexString)
		wvaraQuery = async () => Boolean(await read(wvaraSails.services.VftAdmin.queries.IsPaused().call(), 'wVARA IsPaused'))
	} else console.error('[keeper] no wVARA address (WVARA_ADDRESS or the launchpad Config): its pause state is not monitored')
	const wvara = new WvaraMonitor(wvaraAddress, wvaraQuery)
	await wvara.check()
	setInterval(() => void wvara.check(), WVARA_CHECK_MS)

	const keeper = new Keeper(
		{
			head: async () => (await read(api.rpc.chain.getHeader(), 'head')).number.toNumber(),
			balance: async () => (await read(api.balance.findOut(keeperSigner.address), 'keeper balance')).toBigInt(),
		},
		sails.services.Launchpad as unknown as LaunchpadPort,
		keeperSigner,
		{
			valuePerGas,
			maxGas: cfg.keeperMaxGas,
			budget: new DailyBudget(cfg.keeperDailyBudgetPlanck, store.ok ? store.data.keeperBudget : undefined, saveQuietly),
			keepAlivePlanck: api.existentialDeposit.toBigInt(),
			tipPlanck: cfg.keeperTipPlanck,
			maxTipPlanck: cfg.keeperMaxTipPlanck,
			fastRetries: cfg.keeperFastRetries,
			wvaraPaused: () => wvara.isKnownPaused(),
		}
	)

	const send = (tx: SubmittableExtrinsic<'promise'>) =>
		submitTx(tx, issuer, {
			errorName: (e) => (e.isModule ? api.registry.findMetaError(e.asModule).name : e.type),
			issuedId: (events) => {
				const issued = events.find(({ event }) => api.events.gearVoucher.VoucherIssued.is(event))
				return issued ? (issued.event.data[2].toHex() as HexString) : undefined
			},
		})

	const chainForIssuer: IssuerChain<SubmittableExtrinsic<'promise'>> = {
		owner: u8aToHex(issuer.publicKey),
		head: async () => (await read(api.rpc.chain.getHeader(), 'head')).number.toNumber(),
		issueTx: async (spender, planck, duration, programs) => {
			const { extrinsic, voucherId } = await read(api.voucher.issue(spender, planck, duration, programs, false), 'voucher issue')
			return { tx: extrinsic, predictedId: voucherId }
		},
		revokeTx: (spender, id) => api.voucher.revoke(spender, id),
		send,
		vouchersOf: (spender) => read(api.voucher.getAllForAccount(spender), 'vouchers of spender'),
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

	const issuerService = new Issuer(chainForIssuer, store, limiter, budget, {
		launchpad: cfg.launchpad,
		voucherPlanck: VOUCHER_PLANCK,
		durationBlocks: cfg.durationBlocks,
		ensureFunded,
		expiryMarginBlocks: EXPIRY_MARGIN_BLOCKS,
	})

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
						// Balance, whether it can pay for its next message, launches it tracks.
						keeper: keeper.status(),
						// Paused wVARA blocks every listing and unwind (H-04).
						wvara: wvara.status(),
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
				queued: () => issuerService.queued,
				issue: (spender) => issuerService.issue(spender),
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

	// A voucher has done its job once its wallet launched: note it so it is revoked first.
	sails.services.Launchpad.events.Launched.subscribe((e: { creator: string }) => issuerService.onLaunched(e.creator)).catch(
		(e: unknown) => console.error(`[voucher] cannot watch Launched events: ${describeError(e)}`)
	)

	server.listen(cfg.port, () => {
		console.log(`[voucher] listening on :${cfg.port} for launchpad ${cfg.launchpad}`)
		console.log(
			cfg.proxyHops === 0
				? '[voucher] TRUST_PROXY_HOPS=0: per-IP limits use the socket address (no proxy in front)'
				: `[voucher] TRUST_PROXY_HOPS=${cfg.proxyHops}: per-IP limits use the ${cfg.proxyHops}. X-Forwarded-For entry from the right`
		)
	})
	// One pass per block, so a retry can go out in the very next block (H-01); the interval is a
	// fallback should the head subscription stall.
	const tick = (head?: number) => keeper.tick(head).catch((e) => console.error(`[keeper] tick failed: ${describeError(e)}`))
	api.rpc.chain.subscribeNewHeads((h) => void tick(h.number.toNumber())).catch((e) =>
		console.error(`[keeper] cannot follow new blocks, polling every ${cfg.keeperMs} ms: ${describeError(e)}`)
	)
	setInterval(() => {
		if (Date.now() - keeper.lastTickAt >= cfg.keeperMs) void tick()
	}, cfg.keeperMs)
	// Events bring launches that need the keeper into the next pass, whatever the scan order.
	const events = sails.services.Launchpad.events
	const watch = (name: string, f: (e: Record<string, unknown>) => void) =>
		events[name].subscribe(f).catch((e: unknown) => console.error(`[keeper] cannot watch ${name} events: ${describeError(e)}`))
	watch('Ready', (e) => keeper.wake(e.token as HexString))
	watch('TradeStuck', (e) => keeper.wake(e.token as HexString))
	watch('GraduationFailed', (e) => keeper.onGraduationFailed(e.token as HexString, e))
	setInterval(() => {
		issuerService.sweep().catch((e) => console.error(`[voucher] sweep failed: ${describeError(e)}`))
	}, SWEEP_MS)
	for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0))
}

main().catch((e) => {
	console.error(e)
	process.exit(1)
})
