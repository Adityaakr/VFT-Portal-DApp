/**
 * Downloads, READ-ONLY, the code that runs on Vara mainnet behind the addresses the launchpad is
 * wired to (wVARA, the RivrDEX factory, and the pair code that factory instantiates), so the
 * launchpad gtests can run against the real binaries (audit 2026-12-03, M-14):
 *
 *   pnpm fetch:mainnet-wasm                  # MAINNET_RPC defaults to wss://rpc.vara.network
 *   (cd ../contracts/launchpad && TOKENATOR_MAINNET_WASM=1 cargo test --release)
 *
 * It holds no key, signs nothing and sends no transaction: it reads chain storage
 * (`gearProgram.programStorage`, `gearProgram.originalCodeStorage`) and makes three queries
 * (`Factory.Pairs`, wVARA `VftExtension.MinimumBalance` and `ExpiryPeriod`, dry runs), all at the
 * same finalized block. It stops at the first problem:
 * - the node is not Vara mainnet (by genesis hash);
 * - a program's code id is not the one reviewed (mainnet-checks.ts, mainnet-wasm.ts);
 * - the factory's pairs do not all run the same code;
 * - wVARA's minimum balance or allowance expiry is not what the harness reproduces (a fresh
 *   deployment of its code starts with a 1 VARA minimum balance; the live program has 0);
 * - a downloaded blob does not hash (blake2b-256) to its code id.
 * Then it writes contracts/launchpad/tests-wasm/mainnet_{wvara,rivr_factory,rivr_pair}.wasm (git
 * ignores tests-wasm/*.wasm) and prints their sha256. The gtest harness checks the code ids again.
 */
import { GearApi, HexString } from '@gear-js/api'
import { Sails } from 'sails-js'
import { SailsIdlParser } from 'sails-js-parser'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, VARA_MAINNET_GENESIS, loadSails } from './lib.js'
import {
	EXPECTED_CODE_IDS,
	MAINNET_RIVR_FACTORY,
	MAINNET_WASM_FILES,
	MAINNET_WVARA,
	WVARA_SETTINGS_IDL,
	blobProblem,
	pairCodeId,
	summaryLine,
	wvaraStateProblem,
} from './mainnet-wasm.js'

const RPC = process.env.MAINNET_RPC?.trim() || 'wss://rpc.vara.network'
const OUT_DIR = join(ROOT, '..', 'contracts', 'launchpad', 'tests-wasm')

/** `Option<Bytes>` as `gearProgram.originalCodeStorage` returns it. */
type StoredCode = { isSome: boolean; unwrap(): { toU8a(bare?: boolean): Uint8Array } }

async function main() {
	const api = await GearApi.create({ providerAddress: RPC })
	try {
		const genesis = api.genesisHash.toHex()
		const chain = (await api.rpc.system.chain()).toString()
		if (genesis !== VARA_MAINNET_GENESIS) throw new Error(`${RPC} is "${chain}" (genesis ${genesis}), not Vara mainnet`)
		const at = (await api.rpc.chain.getFinalizedHead()).toHex() as HexString
		const number = (await api.rpc.chain.getHeader(at)).number.toNumber()
		console.log(`chain ${chain} genesis ${genesis} spec ${api.runtimeVersion.specVersion.toString()}`)
		console.log(`reading at finalized block ${number} ${at}`)

		const codeIdOf = async (program: string) => (await api.programStorage.getProgram(program, at)).codeId.toHex()
		const check = (what: string, got: string, want: string) => {
			if (got.toLowerCase() !== want.toLowerCase()) {
				throw new Error(`${what} runs code ${got}, the reviewed code is ${want}: review the new code before updating the expected id`)
			}
			console.log(`${what} code id ${got} (as expected)`)
		}

		check(`wVARA ${MAINNET_WVARA}`, await codeIdOf(MAINNET_WVARA), EXPECTED_CODE_IDS.wvara)
		check(`RivrDEX factory ${MAINNET_RIVR_FACTORY}`, await codeIdOf(MAINNET_RIVR_FACTORY), EXPECTED_CODE_IDS.factory)

		// The factory keeps its pair code id in private state; every pair it created shows it.
		const parser = await SailsIdlParser.new()
		const factory = (await loadSails(api, parser, 'rivr_factory.idl', MAINNET_RIVR_FACTORY as HexString)).services.Factory
		const listed = (await factory.queries.Pairs().atBlock(at).call()) as [[string, string], string][]
		const pairs = new Map<string, string>()
		for (const [, pair] of listed) pairs.set(pair, await codeIdOf(pair))
		console.log(`factory lists ${pairs.size} pairs`)
		check(`all ${pairs.size} RivrDEX pairs`, pairCodeId(pairs), EXPECTED_CODE_IDS.pair)

		// wVARA settings a fresh deployment of its code does not have (the harness sets them).
		const settings = new Sails(parser)
		settings.parseIdl(WVARA_SETTINGS_IDL)
		settings.setApi(api)
		settings.setProgramId(MAINNET_WVARA as HexString)
		const ext = settings.services.VftExtension.queries
		const minimumBalance = BigInt(String(await ext.MinimumBalance().atBlock(at).call()))
		const expiryPeriod = Number(await ext.ExpiryPeriod().atBlock(at).call())
		const stateProblem = wvaraStateProblem(minimumBalance, expiryPeriod)
		if (stateProblem) throw new Error(stateProblem)
		console.log(`wVARA minimum balance ${minimumBalance}, allowance expiry ${expiryPeriod} blocks (as the harness sets them)`)

		mkdirSync(OUT_DIR, { recursive: true })
		const lines: string[] = []
		for (const key of ['wvara', 'factory', 'pair'] as const) {
			const codeId = EXPECTED_CODE_IDS[key]
			const stored = (await api.query.gearProgram.originalCodeStorage.at(at, codeId)) as unknown as StoredCode
			const bytes = stored.isSome ? stored.unwrap().toU8a(true) : undefined
			const problem = blobProblem(MAINNET_WASM_FILES[key], bytes, codeId)
			if (problem) throw new Error(problem)
			writeFileSync(join(OUT_DIR, MAINNET_WASM_FILES[key]), bytes!)
			lines.push(summaryLine(MAINNET_WASM_FILES[key], codeId, bytes!))
		}
		console.log(`\nwritten to ${OUT_DIR} (sha256, file):`)
		for (const line of lines) console.log(line)
		console.log('\nrun the gtests against them: TOKENATOR_MAINNET_WASM=1 cargo test --release (in contracts/launchpad)')
	} finally {
		await api.disconnect()
	}
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e)
	process.exit(1)
})
