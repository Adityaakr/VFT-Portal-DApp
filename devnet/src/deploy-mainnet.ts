/**
 * Deploys the launchpad to Vara MAINNET. Only an operator runs it, by hand, from a terminal;
 * never in CI, never against another chain (it refuses any genesis but mainnet's).
 *
 *   NODE_ADDRESS=wss://rpc.vara.network CONFIRM_MAINNET=yes \
 *   ADMIN_SEED_FILE=./deployer.seed            # chmod 600; or ADMIN_SEED='…' (leaks into history)
 *   FINAL_ADMIN=<2-of-3 multisig address>      # required: the admin after the handover (M-22)
 *   FINAL_ADMIN_SIGNATORIES=<a>,<b>,<c>        # required: its three signatories, checked against it
 *   FINAL_ADMIN_SIGNATORY_PROOFS=<sa>,<sb>,<sc> # required: each signatory's signature of the proof text (G3-D-07)
 *   TREASURY=<address> RAISE_TARGET_VARA=1414000 LAUNCH_FEE_VARA=<1..100> \
 *   [GRADUATION_FEE_VARA=…] [RESERVE_VARA=5000] [MAX_LAUNCHES_PER_DAY=200] \
 *   [SNIPE_WINDOW_BLOCKS=100] [SNIPE_MAX_BUY_BPS=100] [CREATOR_MAX_BPS=500] \
 *   [FINAL_ADMIN_WAIT_MINUTES=60] [RIVR_PAIR_CODE_ID=<reviewed pair code>] \
 *   npx tsx src/deploy-mainnet.ts
 *
 * What it does, in order, stopping at the first problem (M-22, C-03):
 * 1. checks devnet/wasm/{launchpad,tokenator_vft}.opt.wasm against contracts/launchpad/wasm-hashes.txt;
 * 2. checks the node is Vara mainnet by genesis hash (not by its name);
 * 3. reads, without sending anything, the hard-coded wVARA (code id, name, symbol, decimals, not
 *    paused) and RivrDEX factory (code id, answers FeeTo, every listed pair runs the reviewed
 *    pair code), the deployer's balance, and warns when no signatory can pay the multisig
 *    deposit of the first approval (RCD-10);
 * 4. prints the whole configuration and waits for the operator to type a confirmation;
 * 5. uploads the token code, deploys the launchpad with FINAL_ADMIN nominated in its constructor
 *    and prints its program id at once (also written to deployed-mainnet.json before the deploy
 *    is sent);
 * 6. checks the deployed code, Config and `PendingAdmin`, tops up the reserve;
 * 7. waits until FINAL_ADMIN has called `AcceptAdmin` and `Admin()` returns it. Until then the
 *    deployer's hot key is still the admin: the script exits with status 2 and prints no
 *    frontend/indexer settings. RESUME_LAUNCHPAD=<program id> runs, for a launchpad already
 *    deployed and with the same settings, the Config check of step 6, tops the reserve up to
 *    RESERVE_VARA while the deployer is still the admin (RCD-10), then step 7; if the nomination
 *    is gone, it queues one through the 24-hour admin timelock (`QueueChange`) and, run again
 *    after the eta, applies it (H-03).
 *
 * FINAL_ADMIN must be the 2-of-3 multisig of FINAL_ADMIN_SIGNATORIES (owners' decision
 * 2026-12-04, M-22): the script derives the multisig address itself and stops on any mismatch.
 * Each signatory must also prove it holds its key (G3-D-07): FINAL_ADMIN_SIGNATORY_PROOFS lists,
 * in the same order, each one's signature of the text the script prints when a proof is missing
 * (`signatoryProofMessage`), made with polkadot.js apps "Sign and verify", the extension or
 * `subkey sign`. Without proofs a mistyped key that happens to be a curve point would pass, and a
 * 2-of-3 would silently be a 2-of-2.
 */
import { GearKeyring, HexString, generateCodeHash } from '@gear-js/api'
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto'
import { u8aToHex } from '@polkadot/util'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { type KeyringPair, LP_DEAD, ROOT, TOKEN, UNITS, VARA_MAINNET_GENESIS, connectAny, hexOf, loadSails, send, uploadCode, wasm } from './lib.js'
import {
	DEPLOYED_WASM,
	DEV_ACCOUNTS,
	multisigProblem,
	multisigDepositWarnings,
	signatoryProofMessage,
	signatoryProofProblem,
	devKeyProblem,
	launchFeeProblem,
	pairCodeProblems,
	reserveTopUp,
	EXPECTED_PAIR_CODE_ID,
	EXPECTED_FACTORY_CODE_ID,
	EXPECTED_WVARA_CODE_ID,
	mismatch,
	seedProblem,
	sha256,
	wasmHashProblems,
	wholeNumber,
} from './mainnet-checks.js'

// Read from app.rivrdex.io's config and checked on chain 2026-10-31 and 2026-12-03 (the factory
// has live wVARA pairs; wVARA reports "Wrapped Vara" / WVARA / 12 decimals). Step 3 re-checks.
const RIVR_FACTORY: HexString = '0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21'
const WVARA: HexString = '0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17'

const GAS = {
	gas_for_vft_init: 60_000_000_000n,
	gas_for_token_ops: 20_000_000_000n,
	gas_for_reply_deposit: 20_000_000_000n,
	reply_timeout: 100,
	gas_for_create_pair: 320_000_000_000n,
	gas_for_add_liquidity: 220_000_000_000n,
}
const DEPLOY_GAS = 400_000_000_000n
const DAY_BLOCKS = 28_800 // 3 s blocks
/** Graduation terms of new launches (re-check of 2026-12-04; OD-3, OD-4). */
const GRADUATION = { listing_deadline_blocks: 7 * DAY_BLOCKS, stuck_timeout_blocks: 7 * DAY_BLOCKS, pair_settle_blocks: 3 * (100 + 1) + 10 }
const HASHES_FILE = join(ROOT, '..', 'contracts', 'launchpad', 'wasm-hashes.txt')
const OUT_FILE = join(ROOT, 'deployed-mainnet.json')
const CONFIRMATION = 'DEPLOY TO VARA MAINNET'

function env(name: string): string {
	const v = process.env[name]?.trim()
	if (!v) throw new Error(`set ${name}`)
	return v
}

/** Accepts SS58 or 0x hex and returns the 32-byte hex form Sails `actor_id` args expect. */
const actorId = (addr: string): HexString => u8aToHex(decodeAddress(addr)) as HexString

/** The deployer's secret: from a file only its owner can read, or (discouraged) the environment. */
function adminSeed(): string {
	const file = process.env.ADMIN_SEED_FILE?.trim()
	let seed: string
	if (file) {
		const mode = statSync(file).mode & 0o777
		if (mode & 0o077) throw new Error(`ADMIN_SEED_FILE ${file} is readable by others (mode ${mode.toString(8)}); chmod 600 it`)
		seed = readFileSync(file, 'utf8').trim()
	} else {
		seed = env('ADMIN_SEED')
		console.warn('WARNING ADMIN_SEED in the environment can end up in shell history; prefer ADMIN_SEED_FILE')
	}
	const problem = seedProblem(seed)
	if (problem) throw new Error(`the deployer seed ${problem}`)
	return seed
}

/** Records progress as it happens, so an interrupted run still leaves the program id behind. */
function record(update: Record<string, unknown>) {
	const before = existsSync(OUT_FILE) ? JSON.parse(readFileSync(OUT_FILE, 'utf8')) : {}
	writeFileSync(OUT_FILE, JSON.stringify({ ...before, ...update, updatedAt: new Date().toISOString() }, null, 2))
}

async function confirm(summary: string) {
	console.log(`\n${summary}\n`)
	if (process.env.CONFIRM_MAINNET !== 'yes') throw new Error('set CONFIRM_MAINNET=yes to deploy to mainnet')
	if (!process.stdin.isTTY) throw new Error('run this from an interactive terminal: it asks for a typed confirmation')
	const rl = createInterface({ input: process.stdin, output: process.stdout })
	const answer = await rl.question(`Type "${CONFIRMATION}" to go on: `)
	rl.close()
	if (answer.trim() !== CONFIRMATION) throw new Error('not confirmed; nothing was sent')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
	const finalAdmin = actorId(env('FINAL_ADMIN'))
	const resume = process.env.RESUME_LAUNCHPAD?.trim() ? actorId(process.env.RESUME_LAUNCHPAD.trim()) : undefined
	const waitMinutes = Number(wholeNumber('FINAL_ADMIN_WAIT_MINUTES', process.env.FINAL_ADMIN_WAIT_MINUTES, '60'))

	// 1. The wasm must be the reviewed build.
	const files = Object.fromEntries(DEPLOYED_WASM.map((n) => [n, wasm(n)]))
	const problems = wasmHashProblems(files, readFileSync(HASHES_FILE, 'utf8'))
	if (problems.length) throw new Error(`the wasm in devnet/wasm is not the reviewed build:\n  ${problems.join('\n  ')}`)

	const admin = await GearKeyring.fromSuri(adminSeed())
	if (finalAdmin === hexOf(admin)) throw new Error('FINAL_ADMIN must not be the deployer: the deployer key is a hot key')
	const devKeys: string[] = []
	for (const dev of DEV_ACCOUNTS) {
		devKeys.push(hexOf(await GearKeyring.fromSuri(dev)))
		if (finalAdmin === devKeys[devKeys.length - 1]) throw new Error(`FINAL_ADMIN is the public dev account ${dev}`)
	}
	// A dev account's raw hex seed passes seedProblem; its derived key does not (RCD-10).
	const devDeployer = devKeyProblem(hexOf(admin), devKeys)
	if (devDeployer) throw new Error(devDeployer)
	const signatories = env('FINAL_ADMIN_SIGNATORIES').split(',')
	const multisig = multisigProblem(finalAdmin, signatories, hexOf(admin), devKeys)
	if (multisig) throw new Error(multisig)
	await cryptoWaitReady()
	const proofs = process.env.FINAL_ADMIN_SIGNATORY_PROOFS?.trim()
	if (!proofs) {
		throw new Error(
			`set FINAL_ADMIN_SIGNATORY_PROOFS: each signatory, in the order of FINAL_ADMIN_SIGNATORIES, signs the text\n` +
				`  ${signatoryProofMessage(finalAdmin)}\n` +
				'(polkadot.js apps: Developer > Sign and verify; or subkey sign) and the three signatures are listed, comma-separated (G3-D-07)'
		)
	}
	const proofProblem = signatoryProofProblem(finalAdmin, signatories, proofs.split(','))
	if (proofProblem) throw new Error(proofProblem)
	const settings = readSettings()

	// A new deployment must not overwrite the record of an earlier one.
	if (!resume && existsSync(OUT_FILE)) {
		throw new Error(`${OUT_FILE} exists from an earlier run: move it away first (or set RESUME_LAUNCHPAD)`)
	}

	// 2. Mainnet, by genesis hash.
	const { api, parser } = await connectAny()
	const genesis = api.genesisHash.toHex()
	const chain = (await api.rpc.system.chain()).toString()
	if (genesis !== VARA_MAINNET_GENESIS) throw new Error(`connected to "${chain}" (genesis ${genesis}), not Vara mainnet`)
	console.log('chain', chain, 'genesis', genesis, 'spec', api.runtimeVersion.specVersion.toString(), 'deployer', admin.address)
	// The first signatory to approve AcceptAdmin through the multisig reserves a deposit (RCD-10).
	const multisigConsts = (api.consts as any).multisig
	for (const line of multisigDepositWarnings(
		await Promise.all(signatories.map(async (s) => [s.trim(), (await api.balance.findOut(actorId(s.trim()))).toBigInt()] as [string, bigint])),
		BigInt(multisigConsts.depositBase.toString()),
		BigInt(multisigConsts.depositFactor.toString()),
		api.existentialDeposit.toBigInt()
	)) {
		console.warn(line)
	}

	const lpSails = await loadSails(api, parser, 'launchpad.idl')
	const L = lpSails.services.Launchpad
	if (resume) {
		lpSails.setProgramId(resume)
		const code = await api.program.codeId(resume)
		const want = generateCodeHash(files['launchpad.opt.wasm'])
		if (code.toLowerCase() !== want.toLowerCase()) throw new Error(`${resume} runs code ${code}, not the reviewed launchpad ${want}`)
		// A resumed run checks what an interrupted one may not have reached (RCD-10): the Config
		// is what these settings say, and the reserve is topped up to RESERVE_VARA.
		const resumeProblems = await configProblems(L, settings, admin, finalAdmin, undefined)
		if (resumeProblems.length) throw new Error(`launchpad ${resume} is not configured as these settings say:\n  ${resumeProblems.join('\n  ')}`)
		const free = BigInt(String(await L.queries.FreeBalance().call()))
		const topUp = reserveTopUp(free, settings.reserve)
		await confirm(
			`About to ${topUp > 0n ? `top up the reserve of launchpad ${resume} by ${topUp} planck and ` : ''}` +
				`hand its admin role on VARA MAINNET to ${finalAdmin}.`
		)
		if (topUp > 0n && String(await L.queries.Admin().call()).toLowerCase() === hexOf(admin)) {
			await send(L.functions.TopUpReserve(), admin, topUp)
			console.log('reserve topped up; free balance', await L.queries.FreeBalance().call())
		} else if (topUp > 0n) {
			console.warn(`WARNING the reserve is ${topUp} planck short of RESERVE_VARA and the deployer is no longer the admin: FINAL_ADMIN must send TopUpReserve`)
		}
		await handOver(api, L, admin, finalAdmin, resume, waitMinutes)
		return
	}

	const { treasury, raise, gradFee, reserve, maxLaunchesPerDay, launchFee, snipeWindow, snipeMaxBuyBps, creatorMaxBps } = settings
	if (treasury === hexOf(admin)) console.warn('WARNING TREASURY is the deployer hot key')

	// 3. Read-only pre-flight of what the launchpad will be wired to.
	const failures: string[] = []
	const wvaraCode = process.env.WVARA_CODE_ID?.trim() || EXPECTED_WVARA_CODE_ID
	const factoryCode = process.env.RIVR_FACTORY_CODE_ID?.trim() || EXPECTED_FACTORY_CODE_ID
	for (const [name, id, code] of [
		['wVARA', WVARA, wvaraCode],
		['RivrDEX factory', RIVR_FACTORY, factoryCode],
	] as const) {
		if (!(await api.program.exists(id))) failures.push(`${name} ${id} does not exist`)
		else failures.push(mismatch(`${name} ${id} code id`, await api.program.codeId(id), code) ?? '')
	}
	const w = (await loadSails(api, parser, 'wvara.idl', WVARA)).services
	const q = async (what: string, f: () => Promise<unknown>) => {
		try {
			return await f()
		} catch (e) {
			failures.push(`${what} failed: ${String(e)}`)
			return undefined
		}
	}
	failures.push(
		mismatch('wVARA Name', await q('wVARA Name', () => w.VftMetadata.queries.Name().call()), 'Wrapped Vara') ?? '',
		mismatch('wVARA Symbol', await q('wVARA Symbol', () => w.VftMetadata.queries.Symbol().call()), 'WVARA') ?? '',
		mismatch('wVARA Decimals', await q('wVARA Decimals', () => w.VftMetadata.queries.Decimals().call()), 12) ?? '',
		mismatch('wVARA IsPaused', await q('wVARA IsPaused', () => w.VftAdmin.queries.IsPaused().call()), false) ?? ''
	)
	const factory = (await loadSails(api, parser, 'rivr_factory.idl', RIVR_FACTORY)).services.Factory
	const feeTo = await q('factory FeeTo', () => factory.queries.FeeTo().call())
	// The pair code the launch pools will live in (RCD-10, C-02). The factory has no query for the
	// code it spawns: read the code of the pairs it lists.
	const pairCode = process.env.RIVR_PAIR_CODE_ID?.trim() || EXPECTED_PAIR_CODE_ID
	const listed = ((await q('factory Pairs', () => factory.queries.Pairs().call())) ?? []) as Array<[unknown, HexString]>
	const pairCodes = await Promise.all(
		listed.map(async ([, pair]) => [pair, (await api.program.exists(pair)) ? await api.program.codeId(pair) : null] as [string, string | null])
	)
	const pairCheck = pairCodeProblems(pairCodes, pairCode)
	failures.push(...pairCheck.failures)
	if (pairCheck.warning) console.warn(pairCheck.warning)
	const valuePerGas = BigInt(((api.consts as any).gearBank.gasMultiplier.toJSON() as { valuePerGas: string | number }).valuePerGas)
	// An upper bound: the reserve, plus the locked gas of the code upload, the deploy and three messages.
	const need = reserve + 5n * DEPLOY_GAS * valuePerGas + 10n * UNITS
	const balance = (await api.balance.findOut(admin.address)).toBigInt()
	if (balance < need) failures.push(`deployer holds ${balance} planck, needs about ${need}`)
	const finalAdminBalance = (await api.balance.findOut(finalAdmin)).toBigInt()
	const failed = failures.filter(Boolean)
	if (failed.length) throw new Error(`pre-flight failed, nothing was sent:\n  ${failed.join('\n  ')}`)

	await confirm(
		[
			'About to deploy to VARA MAINNET:',
			`  deployer        ${admin.address} (${hexOf(admin)}), balance ${balance} planck`,
			`  final admin     ${finalAdmin}${finalAdminBalance === 0n ? '  (holds 0 VARA: it needs some to call AcceptAdmin)' : ''}`,
			`  treasury        ${treasury}`,
			`  raise target    ${raise / UNITS} VARA, graduation fee ${gradFee / UNITS} VARA, reserve ${reserve / UNITS} VARA`,
			`  launches/day    ${maxLaunchesPerDay}, launch fee ${launchFee / UNITS} VARA`,
			`  anti-snipe      ${snipeWindow} blocks, ${snipeMaxBuyBps / 100} % of the curve per buy; creator cap ${creatorMaxBps / 100} %`,
			`  admin changes   wait ${DAY_BLOCKS} blocks (24 h) in the timelock; final admin nominated in the constructor`,
			`  wVARA           ${WVARA} (code ${wvaraCode})`,
			`  RivrDEX factory ${RIVR_FACTORY} (code ${factoryCode}, fee_to ${String(feeTo)})`,
			`  RivrDEX pairs   ${pairCodes.length} listed, all code ${pairCode}; keeper PAIR_CODE_IDS=${pairCode}`,
			...DEPLOYED_WASM.map((n) => `  ${n.padEnd(22)} sha256 ${sha256(files[n])}`),
		].join('\n')
	)

	// 5. Deploy.
	const vftCode = await uploadCode(api, admin, files['tokenator_vft.opt.wasm'])
	if (vftCode.toLowerCase() !== generateCodeHash(files['tokenator_vft.opt.wasm']).toLowerCase()) throw new Error(`token code id ${vftCode} is not the reviewed wasm's`)
	console.log('VFT code', vftCode)
	const config = {
		vft_code_id: vftCode,
		addrs: { rivr_factory: RIVR_FACTORY, wvara: WVARA, lp_dead: LP_DEAD, treasury },
		raise_target_vara: raise,
		graduation_fee_vara: gradFee,
		pair_creation_fee_vara: 1n * UNITS,
		total_supply: 1_000_000_000n * TOKEN,
		curve_supply: 800_000_000n * TOKEN,
		token_decimals: 18,
		fee_bps: 100,
		creator_fee_bps: 50,
		min_trade_vara: 1n * UNITS,
		// The launchpad refuses a floor below the existential deposit (each spawn costs one).
		min_free_balance: bigMax(5n * UNITS, api.existentialDeposit.toBigInt()),
		graduation_timeout_blocks: DAY_BLOCKS,
		launch_cooldown_blocks: DAY_BLOCKS,
		graduation_creator_share_bps: 5_000,
		max_launches_per_day: maxLaunchesPerDay,
		launch_fee_vara: launchFee,
		snipe_window_blocks: snipeWindow,
		snipe_max_buy_bps: snipeMaxBuyBps,
		creator_max_bps: creatorMaxBps,
		gas: GAS,
		// Re-check of 2026-12-04 (S2): owners' decisions OD-3 (listing deadline 7 days from Ready)
		// and OD-4 (a Stuck launch may be unwound after 7 days); RivrDEX's pair settles a deposit
		// within 3 * (its reply timeout of 100 blocks + 1) + 10 blocks.
		graduation: GRADUATION,
	}
	// FINAL_ADMIN is nominated by the constructor, so the handover needs no 24-hour wait.
	const ctor = lpSails.ctors.New.fromCode(files['launchpad.opt.wasm'], config, finalAdmin)
	const launchpad = (ctor as unknown as { programId: HexString }).programId
	// Known before anything is sent: an interrupted run still tells the operator where to look.
	console.log(`\nLAUNCHPAD PROGRAM ID ${launchpad} (deploying; not ready for use)\n`)
	record({ stage: 'deploying', genesis, launchpad, vftCode, rivrFactory: RIVR_FACTORY, wvara: WVARA, treasury, finalAdmin, deployer: hexOf(admin) })
	ctor.withAccount(admin)
	ctor.withGas(DEPLOY_GAS)
	const { response } = await ctor.signAndSend()
	await response()
	lpSails.setProgramId(launchpad)

	// 6. What runs on chain is what was reviewed and configured.
	const code = await api.program.codeId(launchpad)
	if (code.toLowerCase() !== generateCodeHash(files['launchpad.opt.wasm']).toLowerCase()) throw new Error(`the launchpad runs code ${code}, not the reviewed wasm`)
	const deployedProblems = await configProblems(L, settings, admin, finalAdmin, vftCode)
	if (deployedProblems.length) throw new Error(`the deployed launchpad is not configured as sent:\n  ${deployedProblems.join('\n  ')}`)
	await send(L.functions.TopUpReserve(), admin, reserve)
	console.log('launchpad', launchpad, 'free balance', await L.queries.FreeBalance().call())
	record({ stage: 'deployed' })

	// 7. Hand the admin role to FINAL_ADMIN and wait for it to take it.
	await handOver(api, L, admin, finalAdmin, launchpad, waitMinutes)
}

/** The deployment settings from the environment; refuses what the owners ruled out. */
function readSettings() {
	const treasury = actorId(env('TREASURY'))
	const raise = wholeNumber('RAISE_TARGET_VARA', process.env.RAISE_TARGET_VARA) * UNITS
	// What the pool does not take: by default a sixth of the raise, split between the creator and
	// the treasury after the 1 VARA pair fee.
	const gradFee = process.env.GRADUATION_FEE_VARA?.trim()
		? wholeNumber('GRADUATION_FEE_VARA', process.env.GRADUATION_FEE_VARA) * UNITS
		: raise / 6n
	const reserve = wholeNumber('RESERVE_VARA', process.env.RESERVE_VARA, '5000') * UNITS
	const maxLaunchesPerDay = Number(wholeNumber('MAX_LAUNCHES_PER_DAY', process.env.MAX_LAUNCHES_PER_DAY, '200'))
	// Owner decisions 2026-12-04: a small launch fee, chosen explicitly and above 0 (M-05, OD-10;
	// the contract caps it at 100 VARA), and a short anti-snipe window with a per-buy cap and a
	// creator cap (M-09).
	const feeVara = wholeNumber('LAUNCH_FEE_VARA', process.env.LAUNCH_FEE_VARA)
	const feeProblem = launchFeeProblem(feeVara)
	if (feeProblem) throw new Error(feeProblem)
	const launchFee = feeVara * UNITS
	const snipeWindow = Number(wholeNumber('SNIPE_WINDOW_BLOCKS', process.env.SNIPE_WINDOW_BLOCKS, '100'))
	const snipeMaxBuyBps = Number(wholeNumber('SNIPE_MAX_BUY_BPS', process.env.SNIPE_MAX_BUY_BPS, '100'))
	const creatorMaxBps = Number(wholeNumber('CREATOR_MAX_BPS', process.env.CREATOR_MAX_BPS, '500'))
	if (raise === 0n || gradFee >= raise) throw new Error('RAISE_TARGET_VARA must be above 0 and above GRADUATION_FEE_VARA')
	return { treasury, raise, gradFee, reserve, maxLaunchesPerDay, launchFee, snipeWindow, snipeMaxBuyBps, creatorMaxBps }
}

/**
 * Every way the launchpad's Config differs from `settings`; empty when none. `vftCode` is checked
 * when known (a fresh deploy); the admin is the deployer until the handover, FINAL_ADMIN after it.
 */
async function configProblems(L: any, settings: ReturnType<typeof readSettings>, admin: KeyringPair, finalAdmin: HexString, vftCode: HexString | undefined) {
	const s = settings
	const onChain = (await L.queries.Config().call()) as Record<string, any> & { addrs: Record<string, string> }
	const currentAdmin = String(await L.queries.Admin().call()).toLowerCase()
	return [
		mismatch('Config.addrs.wvara', onChain.addrs.wvara, WVARA),
		mismatch('Config.addrs.rivr_factory', onChain.addrs.rivr_factory, RIVR_FACTORY),
		mismatch('Config.addrs.treasury', onChain.addrs.treasury, s.treasury),
		vftCode === undefined ? undefined : mismatch('Config.vft_code_id', onChain.vft_code_id, vftCode),
		mismatch('Config.raise_target_vara', BigInt(onChain.raise_target_vara), s.raise),
		mismatch('Config.graduation_fee_vara', BigInt(onChain.graduation_fee_vara), s.gradFee),
		mismatch('Config.launch_fee_vara', BigInt(onChain.launch_fee_vara), s.launchFee),
		mismatch('Config.max_launches_per_day', onChain.max_launches_per_day, s.maxLaunchesPerDay),
		mismatch('Config.snipe_window_blocks', onChain.snipe_window_blocks, s.snipeWindow),
		mismatch('Config.snipe_max_buy_bps', onChain.snipe_max_buy_bps, s.snipeMaxBuyBps),
		mismatch('Config.creator_max_bps', onChain.creator_max_bps, s.creatorMaxBps),
		mismatch('Config.graduation.listing_deadline_blocks', onChain.graduation?.listing_deadline_blocks, GRADUATION.listing_deadline_blocks),
		mismatch('Config.graduation.stuck_timeout_blocks', onChain.graduation?.stuck_timeout_blocks, GRADUATION.stuck_timeout_blocks),
		mismatch('Config.graduation.pair_settle_blocks', onChain.graduation?.pair_settle_blocks, GRADUATION.pair_settle_blocks),
		currentAdmin === finalAdmin ? undefined : mismatch('Admin', currentAdmin, hexOf(admin)),
		currentAdmin === finalAdmin ? undefined : mismatch('PendingAdmin', await L.queries.PendingAdmin().call(), finalAdmin),
	].filter((x): x is string => Boolean(x))
}

/**
 * Waits until `finalAdmin` has accepted the nomination. If the nomination is gone, nominates it
 * again through the admin timelock: queues `Admin(finalAdmin)`, and on a later run after the eta
 * applies it. Exits with status 2 while the deployer is still the admin: a deployment is not
 * finished until its hot key holds no rights (M-22, H-03).
 */
async function handOver(
	api: Awaited<ReturnType<typeof connectAny>>['api'],
	L: any,
	admin: KeyringPair,
	finalAdmin: HexString,
	launchpad: HexString,
	waitMinutes: number
) {
	const current = String(await L.queries.Admin().call()).toLowerCase()
	if (current !== finalAdmin) {
		if (current !== hexOf(admin)) throw new Error(`the launchpad admin is ${current}: neither the deployer nor FINAL_ADMIN`)
		const pending = (await L.queries.PendingAdmin().call()) as string | null
		if (String(pending).toLowerCase() !== finalAdmin) await renominate(api, L, admin, finalAdmin, launchpad)
		record({ stage: 'admin-nominated' })
		console.log(`\nFINAL_ADMIN ${finalAdmin} is nominated. It must now call Launchpad.AcceptAdmin on ${launchpad}.`)
		console.log(`Waiting up to ${waitMinutes} minutes for it...`)
		const deadline = Date.now() + waitMinutes * 60_000
		let lastNote = Date.now()
		while (String(await L.queries.Admin().call()).toLowerCase() !== finalAdmin) {
			if (Date.now() >= deadline) {
				record({ stage: 'admin-pending' })
				console.error(
					`\nALERT the deployer hot key ${hexOf(admin)} is STILL the admin of ${launchpad}.\n` +
						'Do not publish this launchpad. Once FINAL_ADMIN has called AcceptAdmin, run again with\n' +
						`RESUME_LAUNCHPAD=${launchpad} (same FINAL_ADMIN and deployer seed) to verify and finish.`
				)
				await api.disconnect()
				process.exit(2)
			}
			if (Date.now() - lastNote >= 60_000) {
				lastNote = Date.now()
				console.log(`  still waiting for AcceptAdmin (${Math.ceil((deadline - Date.now()) / 60_000)} min left)`)
			}
			await sleep(6_000)
		}
	}
	const pending = (await L.queries.PendingAdmin().call()) as string | null
	if (pending !== null && pending !== undefined) throw new Error(`PendingAdmin is still set (${pending}) after the handover`)
	record({ stage: 'done', admin: finalAdmin })
	console.log(`\nAdmin of ${launchpad} is ${finalAdmin}; the deployer key holds no rights. Wrote deployed-mainnet.json.`)
	console.log(`\nNEXT_PUBLIC_LAUNCHPAD_ADDRESS=${launchpad}\nLAUNCHPAD_PROGRAM=${launchpad}\nLAUNCHPAD_ADDRESS=${launchpad}`)
	await api.disconnect()
}

/** Queues, or once its timelock has passed applies, `AdminChange::Admin(finalAdmin)`; exits 2 while it waits. */
async function renominate(api: Awaited<ReturnType<typeof connectAny>>['api'], L: any, admin: KeyringPair, finalAdmin: HexString, launchpad: HexString) {
	const isNomination = (c: any) => Object.entries(c.change ?? {}).some(([k, v]) => k.toLowerCase() === 'admin' && String(v).toLowerCase() === finalAdmin)
	const queued = ((await L.queries.QueuedChanges().call()) as any[]).filter(isNomination)
	const now = (await api.rpc.chain.getHeader()).number.toNumber()
	const ready = queued.find((c) => now >= Number(c.eta) && now < Number(c.expires_at))
	if (ready) {
		await send(L.functions.ApplyChange(ready.id), admin)
		const nominee = String(await L.queries.PendingAdmin().call()).toLowerCase()
		if (nominee !== finalAdmin) throw new Error(`PendingAdmin is ${nominee} after ApplyChange, expected ${finalAdmin}`)
		return
	}
	const waiting = queued.find((c) => now < Number(c.eta))
	if (!waiting) await send(L.functions.QueueChange({ Admin: finalAdmin }), admin)
	const eta = waiting ? Number(waiting.eta) : now + DAY_BLOCKS
	record({ stage: 'admin-queued' })
	console.error(
		`\nThe nomination of ${finalAdmin} waits in the admin timelock until block ${eta} (now ${now}, about ` +
			`${Math.ceil(((eta - now) * 3) / 3600)} h). Run again with RESUME_LAUNCHPAD=${launchpad} after that block.`
	)
	await api.disconnect()
	process.exit(2)
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e)
	process.exit(1)
})

function bigMax(a: bigint, b: bigint): bigint {
	return a > b ? a : b
}
