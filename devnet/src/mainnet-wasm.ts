/**
 * Pure parts of fetch-mainnet-wasm.ts (audit 2026-12-03, M-14), kept apart so they can be tested
 * without a chain: which mainnet programs are read, the code ids they must have, and the checks a
 * downloaded blob must pass before the gtests may load it.
 */
import { generateCodeHash } from '@gear-js/api'
import { EXPECTED_FACTORY_CODE_ID, EXPECTED_PAIR_CODE_ID, EXPECTED_WVARA_CODE_ID, sha256 } from './mainnet-checks.js'

/** The programs the launchpad is wired to on mainnet (same addresses as deploy-mainnet.ts). */
export const MAINNET_WVARA = '0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17'
export const MAINNET_RIVR_FACTORY = '0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21'

/**
 * Code id of every pair the mainnet RivrDEX factory has created, read on 2026-12-03 (audit,
 * `gearProgram.programStorage` of a wVARA pair) and on 2026-12-04 (all pairs of `Factory.Pairs`).
 * The factory has no query for the code it instantiates, so its pairs are the evidence.
 * Defined in mainnet-checks.ts, which deploy-mainnet.ts checks the live pairs against.
 */
export { EXPECTED_PAIR_CODE_ID }

/**
 * Live wVARA settings the gtest harness reproduces, because the constructor's defaults differ:
 * a fresh `New(0)` starts with a 1 VARA minimum balance (a transfer that would leave a balance
 * below it is refused), the live program has 0. Read 2026-12-03 (audit) and 2026-12-04.
 */
export const MAINNET_WVARA_STATE = { minimumBalance: 0n, expiryPeriod: 28_800 } as const

/** Only the two wVARA queries the script needs (the IDL in devnet/idl is the test app's). */
export const WVARA_SETTINGS_IDL = `service VftExtension {
  query ExpiryPeriod : () -> u32;
  query MinimumBalance : () -> u256;
};`

/** Why the live wVARA settings are not the ones the harness reproduces, or undefined. */
export function wvaraStateProblem(minimumBalance: bigint, expiryPeriod: number): string | undefined {
	const want = MAINNET_WVARA_STATE
	if (minimumBalance === want.minimumBalance && expiryPeriod === want.expiryPeriod) return undefined
	return (
		`live wVARA has minimum balance ${minimumBalance} and expiry period ${expiryPeriod}, the gtest harness ` +
		`reproduces ${want.minimumBalance} and ${want.expiryPeriod}: update MAINNET_WVARA_* in tests/common/mod.rs and here`
	)
}

/** File names under contracts/launchpad/tests-wasm that the gtest harness loads with TOKENATOR_MAINNET_WASM=1. */
export const MAINNET_WASM_FILES = {
	wvara: 'mainnet_wvara.wasm',
	factory: 'mainnet_rivr_factory.wasm',
	pair: 'mainnet_rivr_pair.wasm',
} as const

export const EXPECTED_CODE_IDS = {
	wvara: EXPECTED_WVARA_CODE_ID,
	factory: EXPECTED_FACTORY_CODE_ID,
	pair: EXPECTED_PAIR_CODE_ID,
} as const

/**
 * The one code id all the factory's pairs share, or an error listing them. `pairs` maps a pair id
 * to its code id; a factory that ever instantiated two different pair codes cannot be pinned to
 * one blob and needs a human look.
 */
export function pairCodeId(pairs: Map<string, string>): string {
	if (pairs.size === 0) throw new Error('the factory lists no pairs: cannot learn its pair code id')
	const ids = new Set([...pairs.values()].map((c) => c.toLowerCase()))
	if (ids.size !== 1) {
		const lines = [...pairs].map(([pair, code]) => `  ${pair} -> ${code}`).join('\n')
		throw new Error(`the factory's pairs run ${ids.size} different codes:\n${lines}`)
	}
	return [...ids][0]
}

/** Why `bytes` must not be used as the code `codeId`, or undefined when its blake2b-256 is `codeId`. */
export function blobProblem(what: string, bytes: Uint8Array | undefined, codeId: string): string | undefined {
	if (!bytes || bytes.length === 0) return `${what}: no original code stored for ${codeId}`
	const got = generateCodeHash(bytes)
	if (got.toLowerCase() !== codeId.toLowerCase()) return `${what}: blob hashes to ${got}, not its code id ${codeId}`
	if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) return `${what}: not a wasm module`
	return undefined
}

/** One line of the summary the script prints (and the report records). */
export function summaryLine(file: string, codeId: string, bytes: Uint8Array): string {
	return `${sha256(bytes)}  ${file}  (code id ${codeId}, ${bytes.length} bytes)`
}
