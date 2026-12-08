/**
 * G5 adversarial review of G3-D-07 (FINAL_ADMIN_SIGNATORY_PROOFS, commit 2d1c7d6).
 * Pure, local, no chain: `pnpm exec tsx --test src/g5-signatory-proofs.test.ts`.
 * Each test prints its evidence with console.log.
 * Ported in G6 with G5-D-10 inverted: an `ethereum` (keccak) proof is refused.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	blake2AsU8a,
	createKeyMulti,
	cryptoWaitReady,
	decodeAddress,
	ed25519PairFromSeed,
	ed25519Sign,
	encodeAddress,
	keccakAsU8a,
	secp256k1Compress,
	secp256k1Expand,
	secp256k1PairFromSeed,
	secp256k1Sign,
	secp256k1Verify,
	signatureVerify,
	sr25519PairFromSeed,
	sr25519Sign,
} from '@polkadot/util-crypto'
import { stringToU8a, u8aConcat, u8aToHex, u8aWrapBytes } from '@polkadot/util'
import { multisigProblem, signatoryKeyProblem, signatoryProofMessage, signatoryProofProblem } from './mainnet-checks.js'

/** Only compared against the signatories by multisigProblem; any value that is not one of them. */
const DEPLOYER = `0x${'dd'.repeat(32)}`

async function holder(type: 'sr25519' | 'ed25519', name: string) {
	await cryptoWaitReady()
	const seed = blake2AsU8a(name)
	const pair = type === 'sr25519' ? sr25519PairFromSeed(seed) : ed25519PairFromSeed(seed)
	const sign = (m: Uint8Array) => (type === 'sr25519' ? sr25519Sign(m, pair) : ed25519Sign(m, pair))
	return {
		pair,
		address: u8aToHex(pair.publicKey),
		ss58: encodeAddress(pair.publicKey, 137),
		sign: (text: string, wrap = true) => u8aToHex(sign(wrap ? u8aWrapBytes(stringToU8a(text)) : stringToU8a(text))),
	}
}

/**
 * The 20 bytes signatureVerify's `ethereum` verifier compares with the last 20 bytes of the
 * signatory: keccak of the recovered public key, expanded by util-crypto's JS path (onlyJs = true).
 * With util-crypto 13.5.9 + @noble/curves 1.9.7 that JS expansion returns x||x instead of x||y, so
 * the bytes differ from the key's real Ethereum address (keccak(x||y)); either way they are a
 * function of a key the signer holds, and the signer can compute them.
 */
const verifierEthBytes = (pk: Uint8Array) => keccakAsU8a(secp256k1Expand(pk, true)).slice(-20)
const realEthAddress = (pk: Uint8Array) => keccakAsU8a(secp256k1Expand(pk, false)).slice(-20)

/** A 32-byte account whose last 20 bytes are what the `ethereum` verifier derives from a key, and whose first 12 bytes are chosen. */
function ethKeyAndAccount(seedName: string, prefix: (i: number) => Uint8Array) {
	const eth = secp256k1PairFromSeed(blake2AsU8a(seedName))
	const ethAddr = verifierEthBytes(eth.publicKey)
	for (let i = 0; i < 1000; i++) {
		const account = u8aToHex(u8aConcat(prefix(i), ethAddr))
		if (!signatoryKeyProblem(account)) return { eth, ethAddr: u8aToHex(ethAddr), account, tries: i + 1 }
	}
	return { eth, ethAddr: u8aToHex(ethAddr), account: undefined as string | undefined, tries: 1000 }
}

test('G5-D-10 (inverted): an Ethereum (keccak) key no longer "proves" a 32-byte signatory it cannot sign for on Vara', async () => {
	await cryptoWaitReady()
	const [a, b] = [await holder('sr25519', 'g5-a'), await holder('ed25519', 'g5-b')]
	// The attacker (or a confused signatory) picks 12 bytes so the account passes the curve check.
	const { eth, ethAddr, account: X, tries } = ethKeyAndAccount('g5-eth', (i) => blake2AsU8a('g5-prefix-' + i).slice(0, 12))
	assert.ok(X, 'found a prefix')
	console.log('[G5-D-10] 20 bytes the ethereum verifier derives from the key:', ethAddr, '; the key\'s real Ethereum address:', u8aToHex(realEthAddress(eth.publicKey)))
	console.log('[G5-D-10] signatory X =', X, `(12 chosen bytes + those 20 bytes; ${tries} prefix tries)`)
	console.log('[G5-D-10] signatoryKeyProblem(X) =', signatoryKeyProblem(X!))
	const multi = u8aToHex(createKeyMulti([a.address, b.address, X!], 2))
	const ms = multisigProblem(multi, [a.address, b.address, X!], DEPLOYER, [])
	console.log('[G5-D-10] multisigProblem(FINAL_ADMIN, [a, b, X]) =', ms)
	assert.equal(ms, undefined)
	const text = signatoryProofMessage(multi)
	// What polkadot.js keyring does for an `ethereum` pair: secp256k1 over keccak(message), no prefix.
	const ethSig = u8aToHex(secp256k1Sign(stringToU8a(text), eth, 'keccak'))
	const detail = signatureVerify(text, ethSig, X!)
	console.log('[G5-D-10] signatureVerify(text, ethSig, X) =', { isValid: detail.isValid, crypto: detail.crypto })
	const problem = signatoryProofProblem(multi, [a.address, b.address, X!], [a.sign(text), b.sign(text), ethSig])
	console.log('[G5-D-10] signatoryProofProblem(FINAL_ADMIN, [a, b, X], [sa, sb, ethSig]) =', problem)
	// signatureVerify still says valid (last-20-byte match); the proof check refuses the scheme.
	assert.equal(detail.isValid, true)
	assert.equal(detail.crypto, 'ethereum')
	assert.match(problem ?? '', /entry 3 is not/, 'the proof check refuses it')

	// On Vara an account signs through MultiSignature: sr25519/ed25519 with the account as the public
	// key, or ecdsa with account = blake2_256(compressed public key). The Ethereum key holder fits none.
	const msg = stringToU8a(text)
	const ecdsaBlake = u8aToHex(secp256k1Sign(msg, eth, 'blake2'))
	const asVaraEcdsa = secp256k1Verify(msg, ecdsaBlake, decodeAddress(X!), 'blake2')
	const ecdsaAccountOfThisKey = u8aToHex(blake2AsU8a(secp256k1Compress(eth.publicKey)))
	console.log('[G5-D-10] Vara ecdsa account of this key = blake2(compressed pk) =', ecdsaAccountOfThisKey, '!= X:', ecdsaAccountOfThisKey !== X)
	console.log('[G5-D-10] same key, blake2-ecdsa signature verifies for X (what a Vara extrinsic needs):', asVaraEcdsa)
	assert.equal(asVaraEcdsa, false)
	assert.notEqual(ecdsaAccountOfThisKey, X)
	// So the "proved" signatory is a key nobody can use on Vara: the 2-of-3 is silently a 2-of-2,
	// exactly what G3-D-07 meant to stop.
})

test('G5-D-10 (inverted, accidental path): a left-padded Ethereum address is refused, whatever util-crypto derives', async () => {
	await cryptoWaitReady()
	const [a, b] = [await holder('sr25519', 'g5-c'), await holder('sr25519', 'g5-d')]
	let curvePass = 0
	let realAccepted = 0
	let verifierAccepted = 0
	const N = 40
	for (let i = 0; i < N; i++) {
		const eth = secp256k1PairFromSeed(blake2AsU8a('g5-eth-acc-' + i))
		const real = u8aToHex(u8aConcat(new Uint8Array(12), realEthAddress(eth.publicKey)))
		const quirk = u8aToHex(u8aConcat(new Uint8Array(12), verifierEthBytes(eth.publicKey)))
		if (!signatoryKeyProblem(real)) curvePass++
		for (const [acct, kind] of [[real, 'real'], [quirk, 'verifier']] as const) {
			if (signatoryKeyProblem(acct)) continue
			const multi = u8aToHex(createKeyMulti([a.address, b.address, acct], 2))
			const text = signatoryProofMessage(multi)
			const p = signatoryProofProblem(multi, [a.address, b.address, acct], [a.sign(text), b.sign(text), u8aToHex(secp256k1Sign(stringToU8a(text), eth, 'keccak'))])
			if (p === undefined && multisigProblem(multi, [a.address, b.address, acct], DEPLOYER, []) === undefined) {
				if (kind === 'real') realAccepted++
				else verifierAccepted++
			}
		}
	}
	console.log(`[G5-D-10b] ${curvePass}/${N} left-padded real Ethereum addresses pass signatoryKeyProblem`)
	console.log(`[G5-D-10b] accepted end to end: real-address accounts ${realAccepted}, verifier-bytes accounts ${verifierAccepted}`)
	console.log(`[G5-D-10b] JS secp256k1Expand (onlyJs) of a key = x||x ? ${(() => { const k = secp256k1PairFromSeed(blake2AsU8a('q')).publicKey; const e = secp256k1Expand(k, true); return u8aToHex(e.slice(0, 32)) === u8aToHex(e.slice(32)) })()}`)
	assert.ok(curvePass > 0)
	assert.equal(realAccepted, 0, 'the real Ethereum address does not verify, because of the x||x quirk')
	assert.equal(verifierAccepted, 0, 'no ethereum proof is accepted')
})

test('G5-D-10 (fix check): refusing crypto === "ethereum" closes it and keeps sr25519/ed25519/ecdsa(blake2) proofs', async () => {
	await cryptoWaitReady()
	const { eth, account: X } = ethKeyAndAccount('g5-eth', (i) => blake2AsU8a('g5-prefix-' + i).slice(0, 12))
	const a = await holder('sr25519', 'g5-a')
	const multi = u8aToHex(createKeyMulti([a.address, X!, `0x${'11'.repeat(32)}`], 2))
	const text = signatoryProofMessage(multi)
	const fixed = (sig: string, who: string) => {
		const r = signatureVerify(text, sig, who)
		return r.isValid && r.crypto !== 'ethereum'
	}
	const ethSig = u8aToHex(secp256k1Sign(stringToU8a(text), eth, 'keccak'))
	const unfixed = signatureVerify(text, ethSig, X!).isValid
	const ethOk = fixed(ethSig, X!)
	const srOk = fixed(a.sign(text), a.address)
	console.log('[G5-D-10 fix] ethereum proof today:', unfixed, '; under fix:', ethOk, '; sr25519 proof under fix:', srOk)
	assert.equal(unfixed, true)
	assert.equal(ethOk, false)
	assert.equal(srOk, true)
	// The shipped check agrees with the fix as stated.
	assert.match(signatoryProofProblem(multi, [a.address, X!, `0x${'11'.repeat(32)}`], [a.sign(text), ethSig, a.sign(text)]) ?? '', /entry 2 is not/)
})

test('G5 held: an ECDSA (blake2) signatory is proved only by its own key; random signatures never verify for a chosen account', async () => {
	await cryptoWaitReady()
	// A real Substrate ecdsa account: blake2_256(compressed public key).
	let found: { pair: ReturnType<typeof secp256k1PairFromSeed>; account: string } | undefined
	let refused = 0
	for (let i = 0; i < 64 && !found; i++) {
		const pair = secp256k1PairFromSeed(blake2AsU8a('g5-ecdsa-' + i))
		const account = u8aToHex(blake2AsU8a(secp256k1Compress(pair.publicKey)))
		if (signatoryKeyProblem(account)) refused++
		else found = { pair, account }
	}
	console.log(`[G5 ecdsa] ecdsa accounts refused by signatoryKeyProblem before one passed: ${refused}`)
	assert.ok(found)
	const [a, b] = [await holder('sr25519', 'g5-e'), await holder('ed25519', 'g5-f')]
	const multi = u8aToHex(createKeyMulti([a.address, b.address, found!.account], 2))
	const text = signatoryProofMessage(multi)
	const own = u8aToHex(secp256k1Sign(stringToU8a(text), found!.pair, 'blake2'))
	const r = signatureVerify(text, own, found!.account)
	console.log('[G5 ecdsa] own blake2-ecdsa proof:', { isValid: r.isValid, crypto: r.crypto })
	assert.equal(signatoryProofProblem(multi, [a.address, b.address, found!.account], [a.sign(text), b.sign(text), own]), undefined)
	// A forger choosing (r, s, v) for a fixed account: each try recovers some key whose blake2 must equal the account (a preimage).
	const nobody = `0x${'ee'.repeat(32)}`
	let valid = 0
	const N = 3000
	for (let i = 0; i < N; i++) {
		const sig = u8aConcat(blake2AsU8a('g5-forge-' + i, 512).slice(0, 64), new Uint8Array([i % 2]))
		try {
			if (signatureVerify(text, sig, nobody).isValid) valid++
		} catch {
			// not a curve point: not valid
		}
	}
	console.log(`[G5 ecdsa] ${N} chosen 65-byte signatures against ${nobody}: ${valid} verify`)
	assert.equal(valid, 0)
})

test('G5 held: the proof is bound to the multisig (signatories + threshold) and the purpose text; order and duplicates', async () => {
	await cryptoWaitReady()
	const [a, b, c, d] = [await holder('sr25519', 'g5-h1'), await holder('ed25519', 'g5-h2'), await holder('sr25519', 'g5-h3'), await holder('sr25519', 'g5-h4')]
	const sigs = [a.address, b.address, c.address]
	const multi = u8aToHex(createKeyMulti(sigs, 2))
	const text = signatoryProofMessage(multi)
	const good = [a.sign(text), b.sign(text), c.sign(text)]
	assert.equal(signatoryProofProblem(multi, sigs, good), undefined)

	// Replay from another multisig: c's proof for {a, b, d} 2-of-3.
	const otherMulti = u8aToHex(createKeyMulti([a.address, b.address, d.address], 2))
	const replay = signatoryProofProblem(multi, sigs, [a.sign(text), b.sign(text), c.sign(signatoryProofMessage(otherMulti))])
	console.log('[G5 held] proof made for another multisig:', replay)
	assert.match(replay ?? '', /entry 3 is not/)
	// Replay from a 3-of-3 of the same signatories (another threshold = another address).
	const multi3 = u8aToHex(createKeyMulti(sigs, 3))
	const thr = signatoryProofProblem(multi, sigs, [a.sign(text), b.sign(text), c.sign(signatoryProofMessage(multi3))])
	console.log('[G5 held] proof made for the 3-of-3 of the same keys:', thr)
	assert.match(thr ?? '', /entry 3 is not/)
	// Threshold mismatch of FINAL_ADMIN itself: a 3-of-3 or 1-of-3 is refused by multisigProblem.
	for (const t of [1, 3]) {
		const m = multisigProblem(u8aToHex(createKeyMulti(sigs, t)), sigs, DEPLOYER, [])
		console.log(`[G5 held] FINAL_ADMIN = ${t}-of-3 of the signatories:`, m)
		assert.match(m ?? '', /is not the 2-of-3 multisig/)
	}
	// Same key twice in different encodings (hex and SS58) is refused before proofs are read.
	const dup = multisigProblem(multi, [a.address, a.ss58, c.address], DEPLOYER, [])
	console.log('[G5 held] same key as hex and SS58:', dup)
	assert.match(dup ?? '', /same account twice/)
	// Reordered proofs.
	const reord = signatoryProofProblem(multi, sigs, [b.sign(text), a.sign(text), c.sign(text)])
	console.log('[G5 held] proofs swapped:', reord)
	assert.match(reord ?? '', /entry 1 is not/)
	// Another purpose: a signature by c of some other text, wrapped or raw.
	for (const other of ['hello', `Tokenator: something else ${multi}`, text + ' ', text.toUpperCase()]) {
		const p = signatoryProofProblem(multi, sigs, [a.sign(text), b.sign(text), c.sign(other)])
		const q = signatoryProofProblem(multi, sigs, [a.sign(text), b.sign(text), c.sign(other, false)])
		assert.match(p ?? '', /entry 3 is not/)
		assert.match(q ?? '', /entry 3 is not/)
	}
	console.log('[G5 held] signatures of 4 other texts (raw and <Bytes>-wrapped): all refused')
	// SS58 with another network prefix verifies the same key (prefix is not part of the key): fine.
	const ss42 = encodeAddress(c.pair.publicKey, 42)
	assert.equal(signatoryProofProblem(multi, [a.address, b.ss58, ss42], good), undefined)
	console.log('[G5 held] SS58 prefix 42 / 137 / hex all name the same key: accepted (expected)')
})

test('G5 held: missing, empty or malformed proofs fail closed', async () => {
	await cryptoWaitReady()
	const [a, b, c] = [await holder('sr25519', 'g5-m1'), await holder('ed25519', 'g5-m2'), await holder('sr25519', 'g5-m3')]
	const sigs = [a.address, b.address, c.address]
	const multi = u8aToHex(createKeyMulti(sigs, 2))
	const text = signatoryProofMessage(multi)
	const cases: Array<[string, string[]]> = [
		['", ,"', ', ,'.split(',')],
		['trailing comma', `${a.sign(text)},${b.sign(text)},${c.sign(text)},`.split(',')],
		['zero 64-byte sig', [a.sign(text), b.sign(text), '0x' + '00'.repeat(64)]],
		['63 bytes', [a.sign(text), b.sign(text), c.sign(text).slice(0, -2)]],
		['67 bytes', [a.sign(text), b.sign(text), c.sign(text) + 'aabbcc']],
		['no 0x', [a.sign(text), b.sign(text), c.sign(text).slice(2)]],
		['signatory as public key of another type', [a.sign(text), b.sign(text), a.sign(text)]],
	]
	for (const [name, proofs] of cases) {
		let r: string | undefined
		let threw: unknown
		try {
			r = signatoryProofProblem(multi, sigs, proofs)
		} catch (e) {
			threw = e
		}
		console.log(`[G5 held] ${name}: ${threw ? 'THREW ' + String(threw) : r}`)
		assert.equal(threw, undefined)
		assert.ok(r, `${name} must be refused`)
	}
	// A MultiSignature-encoded (type-prefixed) signature of the right text is accepted (it is the key's own).
	const prefixed = '0x01' + c.sign(text).slice(2)
	const ok = signatoryProofProblem(multi, sigs, [a.sign(text), b.sign(text), prefixed])
	console.log('[G5 held] 0x01-prefixed sr25519 proof:', ok)
	assert.equal(ok, undefined)
})

test('G5 info: the proof text names no chain, deployer or date: any earlier proof for the same multisig is reused', async () => {
	await cryptoWaitReady()
	const [a, b, c] = [await holder('sr25519', 'g5-i1'), await holder('ed25519', 'g5-i2'), await holder('sr25519', 'g5-i3')]
	const multi = u8aToHex(createKeyMulti([a.address, b.address, c.address], 2))
	const text = signatoryProofMessage(multi)
	console.log('[G5 info] proof text:', JSON.stringify(text))
	assert.doesNotMatch(text, /genesis|0xfe1b4c55|deployer|202\d/i)
	// signatoryProofProblem takes no genesis or deployer: a rehearsal proof (testnet, same multisig) is valid for mainnet.
	assert.equal(signatoryProofProblem.length, 3)
	console.log('[G5 info] signatoryProofProblem parameters:', signatoryProofProblem.length, '(finalAdmin, signatories, proofs)')
})
