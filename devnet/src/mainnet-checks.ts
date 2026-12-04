/**
 * Pure checks for deploy-mainnet.ts, kept apart so they can be exercised without a chain.
 */
import { createHash } from 'node:crypto'
import { createKeyMulti, decodeAddress, mnemonicValidate } from '@polkadot/util-crypto'
import { u8aToHex } from '@polkadot/util'

/** The public development phrase every Substrate node ships with: never a real key. */
export const DEV_PHRASE = 'bottom drive obey lake curtain smoke basket hold race lonely fit walk'

/** Accounts everybody holds the keys to on any Substrate chain. */
export const DEV_ACCOUNTS = ['//Alice', '//Bob', '//Charlie', '//Dave', '//Eve', '//Ferdie']

/**
 * Code ids of the programs the launchpad is wired to, as read from Vara mainnet on 2026-12-03
 * (`api.program.codeId`). A different code id means a different program behind the hard-coded
 * address than the one reviewed; override with WVARA_CODE_ID / RIVR_FACTORY_CODE_ID only after
 * checking the new code.
 */
export const EXPECTED_WVARA_CODE_ID = '0x5b3bbfc1b40940103431bea530de275b4255820aad88b5876657f4d9e3a77af7'
export const EXPECTED_FACTORY_CODE_ID = '0xc30c5aacde3745a04922b9aa04986d963e68036449c50c133e08ae9c8e3e723f'

/** The two files deploy-mainnet.ts deploys; both must be listed in wasm-hashes.txt. */
export const DEPLOYED_WASM = ['launchpad.opt.wasm', 'tokenator_vft.opt.wasm']

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** `<sha256>  <file>` lines of contracts/launchpad/wasm-hashes.txt; `#` lines are comments. */
export function parseWasmHashes(text: string): Map<string, string> {
	const out = new Map<string, string>()
	for (const raw of text.split('\n')) {
		const line = raw.trim()
		if (!line || line.startsWith('#')) continue
		const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line)
		if (!m) throw new Error(`wasm-hashes.txt: cannot read "${line}"`)
		out.set(m[2], m[1])
	}
	return out
}

/** Every way the wasm about to be deployed differs from the reviewed build; empty when none. */
export function wasmHashProblems(files: Record<string, Uint8Array>, hashesText: string): string[] {
	const expected = parseWasmHashes(hashesText)
	const problems: string[] = []
	for (const name of DEPLOYED_WASM) {
		const want = expected.get(name)
		const bytes = files[name]
		if (!want) problems.push(`${name} is not listed in wasm-hashes.txt`)
		else if (!bytes) problems.push(`${name} is missing`)
		else if (sha256(bytes) !== want) problems.push(`${name} has sha256 ${sha256(bytes)}, wasm-hashes.txt says ${want}`)
	}
	return problems
}

/**
 * Why `seed` must not hold mainnet admin rights, or undefined. Accepted: a 12 to 24 word BIP-39
 * mnemonic with a valid checksum (optionally followed by a `//derivation`) or 0x + 64 hex. Dev
 * seeds, the public dev phrase and short strings (which would be padded into a guessable raw
 * seed) are refused.
 */
export function seedProblem(seed: string): string | undefined {
	if (seed.startsWith('//') || seed.startsWith(DEV_PHRASE)) return 'is a public dev seed'
	if (/^0x[0-9a-fA-F]{64}$/.test(seed)) return undefined
	const slash = seed.indexOf('/')
	const words = (slash === -1 ? seed : seed.slice(0, slash)).trim().split(/\s+/)
	if ([12, 15, 18, 21, 24].includes(words.length) && mnemonicValidate(words.join(' '))) return undefined
	return 'must be a 12 to 24 word BIP-39 mnemonic (optionally with a //derivation) or 0x + 64 hex characters'
}

/** A whole number from the environment; anything else ("1e6", "-1", "12abc", "1.5") is fatal. */
export function wholeNumber(name: string, raw: string | undefined, fallback?: string): bigint {
	const v = raw?.trim() || fallback
	if (v === undefined) throw new Error(`set ${name}`)
	if (!/^\d+$/.test(v)) throw new Error(`${name} must be a whole number, got "${v}"`)
	return BigInt(v)
}

/** Signatories and threshold FINAL_ADMIN must be built from (audit 2026-12-03, M-22). */
export const FINAL_ADMIN_SIGNATORIES = 3
export const FINAL_ADMIN_THRESHOLD = 2

/**
 * Why `finalAdmin` (0x hex) is not the 2-of-3 multisig of `signatories` (SS58 or 0x hex), or
 * undefined. The three signatories must be distinct and none may be the deployer (`deployer`,
 * 0x hex) or a public dev account (`devAccounts`, 0x hex).
 */
export function multisigProblem(
	finalAdmin: string,
	signatories: string[],
	deployer: string,
	devAccounts: string[] = []
): string | undefined {
	let keys: string[]
	try {
		keys = signatories.map((s) => u8aToHex(decodeAddress(s.trim())))
	} catch (e) {
		return `FINAL_ADMIN_SIGNATORIES holds an invalid address (${String(e)})`
	}
	// `decodeAddress` takes 0x hex of any length as it is: a short or truncated key would make a
	// multisig nobody can sign for (review 2026-12-04, R-11).
	const short = signatories.find((_, i) => keys[i].length !== 66)
	if (short !== undefined) return `FINAL_ADMIN_SIGNATORIES: ${short.trim()} is not a 32-byte account (SS58, or 0x and 64 hex digits)`
	if (keys.length !== FINAL_ADMIN_SIGNATORIES) return `FINAL_ADMIN_SIGNATORIES must list exactly ${FINAL_ADMIN_SIGNATORIES} addresses, got ${keys.length}`
	if (new Set(keys).size !== keys.length) return 'FINAL_ADMIN_SIGNATORIES lists the same account twice'
	if (keys.includes(deployer.toLowerCase())) return 'the deployer hot key must not be a FINAL_ADMIN signatory'
	const dev = keys.find((k) => devAccounts.map((d) => d.toLowerCase()).includes(k))
	if (dev) return `FINAL_ADMIN signatory ${dev} is a public dev account`
	const multi = u8aToHex(createKeyMulti(keys, FINAL_ADMIN_THRESHOLD))
	if (multi !== finalAdmin.toLowerCase()) {
		return `FINAL_ADMIN ${finalAdmin} is not the ${FINAL_ADMIN_THRESHOLD}-of-${FINAL_ADMIN_SIGNATORIES} multisig of FINAL_ADMIN_SIGNATORIES (that is ${multi})`
	}
	return undefined
}

/** Line for a mismatch between what the chain says and what was expected, or undefined. */
export function mismatch(what: string, got: unknown, want: unknown): string | undefined {
	const norm = (x: unknown) => (typeof x === 'string' ? x.toLowerCase() : String(x))
	return norm(got) === norm(want) ? undefined : `${what}: chain says ${String(got)}, expected ${String(want)}`
}
