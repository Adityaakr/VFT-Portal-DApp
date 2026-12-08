/**
 * Pure checks for deploy-mainnet.ts, kept apart so they can be exercised without a chain.
 */
import { createHash } from 'node:crypto'
import { RistrettoPoint, ed25519 } from '@noble/curves/ed25519'
import { createKeyMulti, decodeAddress, mnemonicValidate, signatureVerify } from '@polkadot/util-crypto'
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
/**
 * The RivrDEX pair code the factory spawns, as read from every mainnet pair on 2026-12-03 (the
 * same id `mainnet-wasm.ts` checks). The factory has no query for it; deploy-mainnet reads the
 * code of the pairs it lists instead (re-check RCD-10). Override with RIVR_PAIR_CODE_ID only after
 * checking the new code; the keeper checks it again before every deposit (PAIR_CODE_IDS).
 */
export const EXPECTED_PAIR_CODE_ID = '0x8c0c03e478a0d73be8bfa6396cb2ba94eb06438d48d71a8416b7b3e17384d715'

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

/**
 * Why the account `key` (0x + 64 hex) cannot sign, or undefined (re-check RCD-10). An all-zero
 * key, the identity or a small-order point, or 32 bytes that are neither an sr25519 (ristretto255)
 * nor an ed25519 public key belong to no secret key: a multisig signatory like that makes a 2-of-3
 * a 2-of-2, and one more lost key locks the launchpad's admin role for good. (An ECDSA account is
 * a hash and cannot be told apart from noise: it is refused as a signatory too.)
 */
export function signatoryKeyProblem(key: string): string | undefined {
	const hex = key.toLowerCase().replace(/^0x/, '')
	if (!/^[0-9a-f]{64}$/.test(hex)) return 'is not 32 bytes'
	if (/^0+$/.test(hex)) return 'is all zeros: nobody holds its key'
	let ristretto = false
	try {
		ristretto = !RistrettoPoint.fromHex(hex).equals(RistrettoPoint.ZERO)
	} catch {
		// not an sr25519 key; maybe ed25519
	}
	if (ristretto) return undefined
	try {
		const p = ed25519.ExtendedPoint.fromHex(hex)
		if (p.isSmallOrder()) return 'is the identity or a small-order point: nobody holds its key'
		return undefined
	} catch {
		return 'is not an sr25519 or ed25519 public key: nobody holds its key'
	}
}

/**
 * The text each FINAL_ADMIN signatory signs to show it holds its key (G3-D-07, RCD-10 a). It names
 * the multisig, so a proof made for one handover is not a proof for another.
 */
export function signatoryProofMessage(finalAdmin: string): string {
	return `Tokenator: I hold this key and approve it as a signatory of FINAL_ADMIN ${finalAdmin.toLowerCase()}`
}

/**
 * Why `proofs` do not show that every one of `signatories` holds its key, or undefined (G3-D-07).
 * A public key alone cannot show it: about half of all 32-byte values decode as a curve point, so
 * a mistyped or invented key passes `signatoryKeyProblem`. `proofs[i]` must be the signature of
 * `signatoryProofMessage(finalAdmin)` by `signatories[i]` (sr25519, ed25519 or blake2 ecdsa, never
 * an `ethereum` keccak signature (G5-D-10); signed raw
 * or wrapped in <Bytes> as the polkadot.js extension and apps "Sign and verify" do).
 * Call after `cryptoWaitReady()`.
 */
export function signatoryProofProblem(finalAdmin: string, signatories: string[], proofs: string[]): string | undefined {
	const message = signatoryProofMessage(finalAdmin)
	if (proofs.length !== signatories.length) {
		return `FINAL_ADMIN_SIGNATORY_PROOFS must hold one signature per FINAL_ADMIN_SIGNATORIES entry, in the same order (got ${proofs.length} for ${signatories.length})`
	}
	for (const [i, signatory] of signatories.entries()) {
		const proof = proofs[i].trim()
		let valid = false
		try {
			// Only the schemes a Vara account signs with. `ethereum` (keccak) compares just the last 20
			// bytes of the signatory, so a key nobody can use on Vara would "prove" a crafted 32-byte
			// account (G5-D-10).
			const r = /^0x[0-9a-fA-F]+$/.test(proof) ? signatureVerify(message, proof, signatory.trim()) : undefined
			valid = !!r?.isValid && ['sr25519', 'ed25519', 'ecdsa'].includes(r.crypto)
		} catch {
			// malformed signature or address: not a proof
		}
		if (!valid) return `FINAL_ADMIN_SIGNATORY_PROOFS: entry ${i + 1} is not ${signatory.trim()}'s signature of "${message}"`
	}
	return undefined
}

/**
 * Why the deployer's derived key must not be used, or undefined: a dev account written as its
 * raw hex seed passes `seedProblem` (it is 0x + 64 hex) but is still a key everybody has (RCD-10).
 */
export function devKeyProblem(key: string, devKeys: string[], what = 'the deployer seed'): string | undefined {
	return devKeys.map((d) => d.toLowerCase()).includes(key.toLowerCase()) ? `${what} is the key of a public dev account` : undefined
}

/**
 * Why LAUNCH_FEE_VARA is not acceptable, or undefined: the owners chose a small fee, above 0
 * (M-05, OD-10: the first 1 VARA of each fee refills the reserve), and the contract caps it at 100.
 */
export function launchFeeProblem(feeVara: bigint): string | undefined {
	if (feeVara === 0n) return 'LAUNCH_FEE_VARA must be above 0: a free launch leaves the spawn deposit and the daily quota unpaid (M-05)'
	if (feeVara > 100n) return 'LAUNCH_FEE_VARA is capped at 100 by the contract'
	return undefined
}

/**
 * The pair code id checks against what the factory spawns (RCD-10): the code of every pair the
 * factory lists must be `want`. No pairs means nothing to read: a warning, not a failure.
 */
export function pairCodeProblems(pairCodes: Array<[pair: string, code: string | null]>, want: string): { failures: string[]; warning?: string } {
	if (pairCodes.length === 0) {
		return { failures: [], warning: 'WARNING the RivrDEX factory lists no pairs: the code its pairs run could not be checked (the keeper checks each pair before depositing)' }
	}
	const failures = pairCodes
		.filter(([, code]) => code === null || code.toLowerCase() !== want.toLowerCase())
		.map(([pair, code]) => `RivrDEX pair ${pair} runs code ${code ?? '(none: program missing)'}, not the reviewed pair ${want}`)
	return { failures }
}

/**
 * Signatories that cannot pay the first approval of a multisig call (RCD-10). The first approver
 * reserves `depositBase + threshold * depositFactor` until the call executes; with less than that
 * plus the existential deposit free, `AcceptAdmin` through the multisig never starts.
 */
export function multisigDepositWarnings(
	balances: Array<[signatory: string, free: bigint]>,
	depositBase: bigint,
	depositFactor: bigint,
	existentialDeposit: bigint,
	threshold = FINAL_ADMIN_THRESHOLD
): string[] {
	const need = depositBase + BigInt(threshold) * depositFactor + existentialDeposit
	return balances
		.filter(([, free]) => free < need)
		.map(
			([who, free]) =>
				`WARNING signatory ${who} holds ${free} planck; the first approver of a multisig call reserves ` +
				`${depositBase + BigInt(threshold) * depositFactor} planck (plus ${existentialDeposit} to stay alive): fund at least one signatory with ${need}`
		)
}

/** What `TopUpReserve` must add so the free balance reaches `reserve`; 0 when it already does. */
export function reserveTopUp(freeBalance: bigint, reserve: bigint): bigint {
	return freeBalance >= reserve ? 0n : reserve - freeBalance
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
	for (const [i, k] of keys.entries()) {
		const bad = signatoryKeyProblem(k)
		if (bad) return `FINAL_ADMIN_SIGNATORIES: ${signatories[i].trim()} ${bad}`
	}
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
