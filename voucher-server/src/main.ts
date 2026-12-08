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

import { HttpError, type VoucherRoute, createHandler, healthProblems } from './app.ts'
import { ReplayGuard } from './auth.ts'
import { VARA_MAINNET_GENESIS, isDevChain, isDevSeed, isProduction, loadConfig } from './config.ts'
import { Issuer, type IssuerChain, describeError, nonceManagedSend, submitTx } from './issuer.ts'
import { type Checkpoint, KEEPER_ERA_BLOCKS, Keeper, type LaunchpadPort, MAINNET_PAIR_CODE_ID, NonceSource, withTimeout } from './keeper.ts'
import { DailyBudget, IssueLimiter, KeyedDailyBudget, SlidingCap, StateFile } from './rate-limit.ts'
import { LaunchFeeGate, launchFeeFromConfig } from './launch-fee.ts'
import { TimelockWatch } from './timelock.ts'
import { turnstileGate } from './turnstile.ts'
import { WVARA_IDL, WvaraMonitor, type WvaraRoleQueries, wvaraFromConfig } from './wvara.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const READ_MS = 20_000
/** Blocks added to a voucher's recorded expiry, so a revoke is never sent a block early. */
const EXPIRY_MARGIN_BLOCKS = 2
/** Vouchers live minutes, so expired ones are looked for every minute and revoked at once. */
const SWEEP_MS = 60_000
/** How often the wVARA pause state and role holders are read. */
const WVARA_CHECK_MS = 60_000
/** Accounts whose keys everybody has; their seeds, in any spelling, are refused off dev chains. */
const DEV_ACCOUNTS = ['//Alice', '//Bob', '//Charlie', '//Dave', '//Eve', '//Ferdie']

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
	const seeds = [cfg.issuerSeed, cfg.keeperSeed].filter((x): x is string => x !== undefined)
	if (seeds.some(isDevSeed) && !isDevChain(chainType, genesis)) {
		throw new Error(`ISSUER_SEED / KEEPER_SEED is a public dev seed; refusing to use it on "${chain}" (${chainType}, genesis ${genesis})`)
	}
	// Fail closed: on a public chain the production safeguards apply whatever NODE_ENV says (R-08).
	const production = isProduction(cfg.production, chainType, genesis)
	if (production && !cfg.production) {
		console.log(`[voucher] NODE_ENV is not production, but "${chain}" is a public chain: production safeguards are on`)
	}
	const runApi = cfg.mode !== 'keeper'
	const runKeeper = cfg.mode !== 'api'
	const issuer = cfg.issuerSeed === undefined ? undefined : await GearKeyring.fromSuri(cfg.issuerSeed)
	const keeperSigner = cfg.keeperSeed === undefined ? undefined : await GearKeyring.fromSuri(cfg.keeperSeed)
	// A dev account's key written as its raw hex seed is still a key everybody has (RCD-10).
	if (!isDevChain(chainType, genesis)) {
		const dev = new Set<string>()
		for (const uri of DEV_ACCOUNTS) dev.add((await GearKeyring.fromSuri(uri)).address)
		if ([issuer, keeperSigner].some((k) => k && dev.has(k.address))) {
			throw new Error(`ISSUER_SEED / KEEPER_SEED is the key of a public dev account; refusing to use it on "${chain}"`)
		}
	}
	// In split mode each process holds one key; the operator must still use two accounts.
	if (issuer && keeperSigner && issuer.address === keeperSigner.address) {
		throw new Error('ISSUER_SEED and KEEPER_SEED are the same account; their nonces would collide')
	}
	if (runApi && (cfg.durationBlocks < api.voucher.minDuration || cfg.durationBlocks > api.voucher.maxDuration)) {
		throw new Error(`VOUCHER_DURATION_BLOCKS must be ${api.voucher.minDuration}..${api.voucher.maxDuration} on this chain`)
	}
	console.log(`[voucher] MODE=${cfg.mode}: running ${[runApi && 'the voucher API', runKeeper && 'the keeper'].filter(Boolean).join(' and ')}`)

	const valuePerGas = BigInt(
		((api.consts as any).gearBank.gasMultiplier.toJSON() as { valuePerGas: string | number }).valuePerGas
	)
	// 10 % headroom for the transaction fee on top of the message gas.
	const VOUCHER_PLANCK = (cfg.launchGas * valuePerGas * 11n) / 10n
	if (runApi && (VOUCHER_PLANCK > cfg.maxVoucherPlanck || VOUCHER_PLANCK > cfg.dailyBudgetPlanck)) {
		throw new Error(`a voucher would be ${VOUCHER_PLANCK} planck, above MAX_VOUCHER_VARA or DAILY_BUDGET_VARA`)
	}
	console.log(`[voucher] ${chain}: ${valuePerGas} planck/gas -> voucher ${VOUCHER_PLANCK} planck for ${cfg.launchGas} gas`)

	// An unusable state file disables issuing (503) but must not stop the keeper. A keeper-only
	// process keeps only its gas budget, in its own file; losing it resets that budget (warned).
	const store =
		cfg.mode === 'keeper'
			? new StateFile(cfg.keeperStateFile ?? join(ROOT, 'keeper-state.json'), console.error)
			: new StateFile(cfg.stateFile ?? join(ROOT, 'voucher-state.json'), console.error, {
					requireExisting: production && !cfg.stateFileInit,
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
	// The hourly caps survive a restart (RCD-09): a restart must not hand out a fresh hour.
	const capStore = (name: string) => ({ slot: (store.data.caps[name] ??= {}), save: saveQuietly })
	const perIp = new SlidingCap(3600_000, cfg.perIpPerHour, Date.now, 10_000, store.ok ? capStore('perNetwork') : undefined)
	const global = new SlidingCap(3600_000, cfg.globalPerHour, Date.now, 10_000, store.ok ? capStore('global') : undefined)
	const attempts = new SlidingCap(60_000, cfg.requestsPerIpPerMinute)
	const networkChecks = new SlidingCap(60_000, cfg.signatureChecksPerNetworkPerMinute)
	const blockChecks = new SlidingCap(60_000, cfg.signatureChecksPerBlockPerMinute)
	const verifications = new SlidingCap(1000, cfg.signatureChecksPerSecond)
	// A network's first check in the minute: a CPU ceiling, not a share (RCD-01).
	const firstVerifications = new SlidingCap(1000, cfg.signatureChecksPerSecond * 5)
	// Networks that sent a forged signature this minute lose their place on it (G3-D-06).
	const forged = new SlidingCap(60_000, 1)
	// ... and so do networks with a second launch-fee refusal this minute (G5-D-02).
	const unfunded = new SlidingCap(60_000, 1)
	// Gas sponsorship is off in production unless the owners turn it on (OD-11, RCD-08).
	const sponsorship = cfg.sponsorship ?? (production ? 'off' : 'on')
	if (runApi) {
		console.log(
			sponsorship === 'on'
				? `[voucher] gas sponsorship is ON${production ? ' (SPONSORSHIP=on)' : ' (not production)'}`
				: '[voucher] gas sponsorship is OFF: every POST /voucher gets 503 SPONSORSHIP_OFF. Set SPONSORSHIP=on to issue vouchers'
		)
	}
	// IPs are logged only as a short hash, salted per process so it cannot be reversed by listing.
	const logSalt = randomBytes(16)
	const ipTag = (ip: string) => createHash('sha256').update(logSalt).update(ip).digest('hex').slice(0, 8)

	const sails = new Sails(await SailsIdlParser.new())
	sails.parseIdl(readFileSync(join(ROOT, 'idl', 'launchpad.idl'), 'utf8'))
	sails.setApi(api)
	sails.setProgramId(cfg.launchpad)
	const launchpad = sails.services.Launchpad.queries

	/**
	 * The block a transaction's era starts at, chosen before signing so its end is known (R-07):
	 * the finalized block, unless finality lags so far that an era from it would be nearly over;
	 * then the best block. `best` lets a nonce go while finality stalls (RCD-03).
	 */
	const checkpoint = async (): Promise<Checkpoint> => {
		const best = await read(api.rpc.chain.getHeader(), 'checkpoint')
		const finalized = await read(api.rpc.chain.getHeader(await read(api.rpc.chain.getFinalizedHead(), 'finalized head')), 'checkpoint')
		const lagging = best.number.toNumber() - finalized.number.toNumber() > KEEPER_ERA_BLOCKS / 2
		const anchor = lagging ? best : finalized
		const number = anchor.number.toNumber()
		return {
			number,
			finalized: finalized.number.toNumber(),
			best: best.number.toNumber(),
			signing: {
				blockHash: anchor.hash.toHex(),
				era: api.registry.createType('ExtrinsicEra', { current: number, period: KEEPER_ERA_BLOCKS }),
			},
		}
	}
	/** Whether this node's pool holds the extrinsic with `hash` (RCD-03). */
	const inPool = async (hash: string) =>
		(await read(api.rpc.author.pendingExtrinsics(), 'pending extrinsics')).some((x) => x.hash.toHex() === hash)
	async function startKeeper(keeperSigner: Awaited<ReturnType<typeof GearKeyring.fromSuri>>) {
		// The pair code the keeper drives the pool into (C-02): the reviewed mainnet pair on
		// mainnet unless PAIR_CODE_IDS says otherwise; elsewhere only when PAIR_CODE_IDS is set.
		const pairCodeIds = cfg.pairCodeIds ?? (genesis.toLowerCase() === VARA_MAINNET_GENESIS ? [MAINNET_PAIR_CODE_ID] : undefined)
		console.log(
			pairCodeIds
				? `[keeper] pairs must run code ${pairCodeIds.join(' or ')} before the keeper approves to or deposits into them`
				: '[keeper] WARNING PAIR_CODE_IDS is not set: the code of a launch\'s pair is not checked before the keeper deposits into it'
		)
		// wVARA's pauser, admin, minter and burner are bridge accounts: watch them (H-04).
		const wvaraAddress =
			cfg.wvaraAddress ?? (await read(launchpad.Config().call(), 'Config').then(wvaraFromConfig, () => null))
		let wvaraQuery: (() => Promise<boolean>) | null = null
		let roleQueries: WvaraRoleQueries | null = null
		if (wvaraAddress) {
			const wvaraSails = new Sails(await SailsIdlParser.new())
			wvaraSails.parseIdl(WVARA_IDL)
			wvaraSails.setApi(api)
			wvaraSails.setProgramId(wvaraAddress as HexString)
			const { VftAdmin, AccessControl } = wvaraSails.services
			wvaraQuery = async () => Boolean(await read(VftAdmin.queries.IsPaused().call(), 'wVARA IsPaused'))
			roleQueries = {
				single: (q) => read(VftAdmin.queries[q]().call(), `wVARA ${q}`),
				members: (roleId, limit) => read(AccessControl.queries.GetRoleMembers(roleId, { offset: 0, limit }).call(), 'wVARA GetRoleMembers'),
				memberCount: (roleId) => read(AccessControl.queries.GetRoleMemberCount(roleId).call(), 'wVARA GetRoleMemberCount'),
			}
		} else console.error('[keeper] no wVARA address (WVARA_ADDRESS or the launchpad Config): its pause state and roles are not monitored')
		const wvara = new WvaraMonitor(wvaraAddress, wvaraQuery, console.log, Date.now, {
			queries: roleQueries,
			expected: cfg.wvaraExpectedRoles,
		})
		await wvara.check()
		setInterval(() => void wvara.check(), WVARA_CHECK_MS)

		const keeper = new Keeper(
			{
				head: async () => (await read(api.rpc.chain.getHeader(), 'head')).number.toNumber(),
				balance: async () => (await read(api.balance.findOut(keeperSigner.address), 'keeper balance')).toBigInt(),
				nextNonce: async () => (await read(api.rpc.system.accountNextIndex(keeperSigner.address), 'keeper nonce')).toNumber(),
				checkpoint,
				inPool,
				// The pair's code before the keeper approves to it and deposits into it (C-02).
				codeIdOf: async (program) =>
					(await read(api.program.exists(program), 'program exists')) ? await read(api.program.codeId(program), 'code id') : null,
			},
			sails.services.Launchpad as unknown as LaunchpadPort,
			keeperSigner,
			{
				valuePerGas,
				maxGas: cfg.keeperMaxGas,
				budget: new DailyBudget(cfg.keeperDailyBudgetPlanck, store.ok ? store.data.keeperBudget : undefined, saveQuietly),
				// A tenth of the day's budget per launch unless set (OD-7, RCD-04); kept across restarts.
				launchBudget: new KeyedDailyBudget(
					cfg.keeperLaunchBudgetPlanck ?? cfg.keeperDailyBudgetPlanck / 10n,
					store.ok ? store.data.keeperLaunchBudgets : undefined,
					saveQuietly
				),
				keepAlivePlanck: api.existentialDeposit.toBigInt(),
				tipPlanck: cfg.keeperTipPlanck,
				maxTipPlanck: cfg.keeperMaxTipPlanck,
				tipCeilingBps: cfg.keeperTipCeilingBps,
				tipShareBps: cfg.keeperTipShareBps,
				vetoPaceBlocks: cfg.keeperVetoPaceBlocks,
				fastRetries: cfg.keeperFastRetries,
				hotPerTick: cfg.keeperHotPerTick,
				stallBlocks: cfg.keeperStallBlocks,
				pairCodeIds,
				wvaraPaused: () => wvara.isKnownPaused(),
				// Kept across restarts, so the keeper still pages at the deadline of a launch someone
				// was obstructing before it restarted (G5-A6).
				...(store.ok ? { obstructions: store.data.keeperObstructions, saveObstructions: saveQuietly } : {}),
			}
		)

		// The admin timelock (H-03): every pass reads the queued changes; a new one is an ALERT.
		const timelock = new TimelockWatch(() => read(launchpad.QueuedChanges().call(), 'QueuedChanges'))

		// One pass per block, so a retry can go out in the very next block (H-01); the interval is a
		// fallback should the head subscription stall.
		const tick = (head?: number) => {
			void timelock.check(head)
			return keeper.tick(head).catch((e) => console.error(`[keeper] tick failed: ${describeError(e)}`))
		}
		api.rpc.chain.subscribeNewHeads((h) => void tick(h.number.toNumber())).catch((e) =>
			console.error(`[keeper] cannot follow new blocks, polling every ${cfg.keeperMs} ms: ${describeError(e)}`)
		)
		setInterval(() => {
			if (Date.now() - keeper.lastTickAt >= cfg.keeperMs) void tick()
		}, cfg.keeperMs)
		// Events bring launches that need the keeper into the next pass, whatever the scan order.
		const events = sails.services.Launchpad.events
		const watch = (name: string, f: (e: Record<string, unknown>) => void) => {
			// An event the launchpad's IDL does not have (an older IDL file) is skipped, not a crash.
			if (!events[name]) return console.log(`[keeper] the launchpad IDL has no ${name} event; not watching it`)
			return events[name].subscribe(f).catch((e: unknown) => console.error(`[keeper] cannot watch ${name} events: ${describeError(e)}`))
		}
		watch('Ready', (e) => keeper.wake(e.token as HexString))
		watch('TradeStuck', (e) => keeper.wake(e.token as HexString))
		watch('GraduationFailed', (e) => keeper.onGraduationFailed(e.token as HexString, e))
		// A paused LP token deferred the LP burn: alert, then try BurnDeferredLp hourly (P3-04).
		watch('LpBurnDeferred', (e) => keeper.onLpBurnDeferred(e.token as HexString, e.pair))
		watch('LpBurned', (e) => keeper.wake(e.token as HexString))
		// "Nothing left, run the step again": at a pair step, someone may be holding the pair (RCA-01).
		watch('GraduationRetry', (e) => keeper.onGraduationRetry(e.token as HexString, e))
		// Every state change of a graduation (RCA-11), and a written-off pool booked back (RCA-04).
		watch('GraduationStateChanged', (e) => keeper.wake(e.token as HexString))
		watch('Reclaimed', (e) => keeper.wake(e.token as HexString))
		return { keeper, wvara, timelock }
	}

	async function startApi(issuer: Awaited<ReturnType<typeof GearKeyring.fromSuri>>) {
		// Issues and revokes take their nonces from the node's count of the issuer's transactions,
		// pool included, plus those still in flight: `nonce: -1` reads the on-chain nonce on Vara,
		// so two issuer transactions in one block got the same one (RCD-05).
		const issuerNonces = new NonceSource(
			async () => (await read(api.rpc.system.accountNextIndex(issuer.address), 'issuer nonce')).toNumber(),
			checkpoint,
			KEEPER_ERA_BLOCKS,
			{ inPool }
		)
		const send = nonceManagedSend<SubmittableExtrinsic<'promise'>>(issuerNonces, (tx, signing) =>
			submitTx(
				tx,
				issuer,
				{
					errorName: (e) => (e.isModule ? api.registry.findMetaError(e.asModule).name : e.type),
					issuedId: (events) => {
						const issued = events.find(({ event }) => api.events.gearVoucher.VoucherIssued.is(event))
						return issued ? (issued.event.data[2].toHex() as HexString) : undefined
					},
				},
				signing
			)
		)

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

		// A voucher has done its job once its wallet launched: note it so it is revoked first.
		sails.services.Launchpad.events.Launched.subscribe((e: { creator: string }) => issuerService.onLaunched(e.creator)).catch(
			(e: unknown) => console.error(`[voucher] cannot watch Launched events: ${describeError(e)}`)
		)
		setInterval(() => {
			issuerService.sweep().catch((e) => console.error(`[voucher] sweep failed: ${describeError(e)}`))
		}, SWEEP_MS)

		// Production without TURNSTILE_SECRET: issuing off and an ERROR now; the keeper is unaffected.
		const turnstile = turnstileGate({ ...cfg, production })
		// The wallet itself pays the launch fee; the voucher only pays gas (M-05).
		const launchFee = new LaunchFeeGate({
			readFee: async () => launchFeeFromConfig(await read(launchpad.Config().call(), 'Config')),
			balanceOf: async (address) => (await read(api.balance.findOut(address), 'wallet balance')).toBigInt(),
			existentialDeposit: api.existentialDeposit.toBigInt(),
		})

		const route: VoucherRoute = {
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
			networkChecks,
			blockChecks,
			verifications,
			firstVerifications,
			forged,
			unfunded,
			sponsorship,
			turnstile,
			launchFee: (spender) => launchFee.check(spender),
			queued: () => issuerService.queued,
			issue: (spender) => issuerService.issue(spender),
			ipTag,
			log: (m) => console.log(m),
			error: (m, e) => console.error(m, e),
		}
		return {
			route,
			issuer: u8aToHex(issuer.publicKey),
			issuing: () => sponsorship === 'on' && store.ok && !paused && turnstile.mode !== 'missing',
			turnstile: turnstile.mode,
		}
	}

	const keeperPart = runKeeper && keeperSigner ? await startKeeper(keeperSigner) : undefined
	const apiPart = runApi && issuer ? await startApi(issuer) : undefined

	// Every mode answers /health; only a process that runs the API answers POST /voucher.
	const server = createServer(
		createHandler({
			origins: cfg.origins,
			health: () => {
				const keeperTickAgeMs = keeperPart?.keeper.lastTickAt ? Date.now() - keeperPart.keeper.lastTickAt : null
				const keeperStatus = keeperPart?.keeper.status()
				const problems = healthProblems(cfg.mode, {
					connected: api.isConnected,
					keeperTickAgeMs,
					keeperMs: cfg.keeperMs,
					keeperCanSend: keeperStatus?.canSend,
					keeperProblems: keeperStatus?.problems,
				})
				const ok = problems.length === 0
				return {
					status: ok ? 200 : 503,
					body: {
						ok,
						// Why it is not ok (RCD-04): monitoring pages on these.
						...(ok ? {} : { problems }),
						mode: cfg.mode,
						// What a browser needs to build the signed text (see auth.ts `sponsorMessage`).
						genesis,
						launchpad: cfg.launchpad,
						// turnstile: on (a token is required), off, or missing (production without a
						// secret: issuing is off). Not part of `ok`, so the keeper is never restarted for it.
						...(apiPart
							? { issuer: apiPart.issuer, sponsorship, issuing: apiPart.issuing(), turnstile: apiPart.turnstile }
							: {}),
						...(keeperPart
							? {
									keeperTickAgeMs,
									// Balance, whether it can pay for its next message, launches it tracks.
									keeper: keeperStatus,
									// Paused wVARA blocks every listing and unwind; its role holders can
									// mint, burn or pause it (H-04): pause state, roles and changes seen.
									// Not part of `ok`: a restart would only reset the role baseline.
									wvara: keeperPart.wvara.status(),
									// Admin changes queued in the launchpad's 24 h timelock (H-03). Not part of
									// `ok` either: a pending change is news for people, not a reason to restart.
									timelock: keeperPart.timelock.status(),
								}
							: {}),
					},
				}
			},
			voucher: apiPart?.route,
		})
	)
	// Slow or idle clients must not hold sockets open.
	server.headersTimeout = 10_000
	server.requestTimeout = 15_000
	server.keepAliveTimeout = 5_000

	server.listen(cfg.port, () => {
		console.log(`[voucher] listening on :${cfg.port} for launchpad ${cfg.launchpad}`)
		if (!apiPart) return
		console.log(
			cfg.proxyHops === 0
				? '[voucher] TRUST_PROXY_HOPS=0: per-IP limits use the socket address (no proxy in front)'
				: `[voucher] TRUST_PROXY_HOPS=${cfg.proxyHops}: per-IP limits use the ${cfg.proxyHops}. X-Forwarded-For entry from the right`
		)
	})
	for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0))
}

main().catch((e) => {
	console.error(e)
	process.exit(1)
})
