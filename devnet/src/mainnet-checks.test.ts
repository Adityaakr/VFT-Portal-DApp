/**
 * Unit tests for the pure mainnet deploy checks (no chain needed): `pnpm test`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RistrettoPoint, ed25519 } from '@noble/curves/ed25519'
import { createKeyMulti, encodeAddress } from '@polkadot/util-crypto'
import { u8aToHex } from '@polkadot/util'
import {
	DEV_ACCOUNTS,
	devKeyProblem,
	launchFeeProblem,
	multisigDepositWarnings,
	multisigProblem,
	pairCodeProblems,
	reserveTopUp,
	seedProblem,
	signatoryKeyProblem,
} from './mainnet-checks.js'
import { EXPECTED_PAIR_CODE_ID } from './mainnet-wasm.js'

/** A real public key someone holds the secret of (signatories must be curve points, RCD-10). */
const key = () => u8aToHex(ed25519.getPublicKey(ed25519.utils.randomPrivateKey()))
const srKey = () => u8aToHex(RistrettoPoint.BASE.multiply(1n + (BigInt(u8aToHex(ed25519.utils.randomPrivateKey())) % 2n ** 250n)).toRawBytes())

test('M-22: FINAL_ADMIN must be the 2-of-3 multisig of its three signatories', () => {
	const [a, b, c, deployer, dev] = [key(), key(), key(), key(), key()]
	const multi = u8aToHex(createKeyMulti([a, b, c], 2))
	assert.equal(multisigProblem(multi, [a, b, c], deployer), undefined)
	// SS58 signatories, in any order, give the same multisig.
	assert.equal(multisigProblem(multi, [encodeAddress(c, 137), a, encodeAddress(b)], deployer), undefined)

	assert.match(multisigProblem(u8aToHex(createKeyMulti([a, b, c], 3)), [a, b, c], deployer) ?? '', /not the 2-of-3 multisig/)
	assert.match(multisigProblem(a, [a, b, c], deployer) ?? '', /not the 2-of-3 multisig/, 'a single account is not a multisig')
	assert.match(multisigProblem(multi, [a, b], deployer) ?? '', /exactly 3/)
	assert.match(multisigProblem(multi, [a, b, c, key()], deployer) ?? '', /exactly 3/)
	assert.match(multisigProblem(multi, [a, a, c], deployer) ?? '', /same account twice/)
	assert.match(multisigProblem(u8aToHex(createKeyMulti([a, b, deployer], 2)), [a, b, deployer], deployer) ?? '', /deployer/)
	assert.match(multisigProblem(u8aToHex(createKeyMulti([a, b, dev], 2)), [a, b, dev], deployer, [dev]) ?? '', /dev account/)
	assert.match(multisigProblem(multi, [a, b, 'not-an-address'], deployer) ?? '', /invalid address/)
})

test('R-11: a signatory must be a 32-byte account, not any hex', () => {
	const [a, b, deployer] = [key(), key(), key()]
	for (const odd of ['0x01', a.slice(0, 64), `${a}00`]) {
		const multi = u8aToHex(createKeyMulti([a, b, odd], 2))
		assert.match(multisigProblem(multi, [a, b, odd], deployer) ?? '', /not a 32-byte account/, odd)
	}
})

test('RCD-10: a signatory must be a key someone can hold: not zero, not the identity, not noise', () => {
	const [a, b, deployer] = [key(), key(), key()]
	assert.equal(signatoryKeyProblem(a), undefined, 'ed25519')
	assert.equal(signatoryKeyProblem(srKey()), undefined, 'sr25519 (ristretto255)')
	const zero = `0x${'00'.repeat(32)}`
	const identity = `0x01${'00'.repeat(31)}` // the ed25519 identity point
	// The re-check's case: three "accounts" nobody holds keys for still formed a valid multisig.
	for (const [bad, why] of [
		[zero, /all zeros/],
		[identity, /identity or a small-order/],
		[`0x${'ff'.repeat(32)}`, /not an sr25519 or ed25519 public key/],
	] as const) {
		assert.match(signatoryKeyProblem(bad) ?? '', why)
		const multi = u8aToHex(createKeyMulti([a, b, bad], 2))
		assert.match(multisigProblem(multi, [a, b, bad], deployer) ?? '', why, `was accepted: ${bad}`)
	}
})

test('RCD-10: a dev account written as its hex seed is refused by its derived key', async () => {
	const { GearKeyring } = await import('@gear-js/api')
	const devKeys = await Promise.all(DEV_ACCOUNTS.map(async (d) => u8aToHex((await GearKeyring.fromSuri(d)).publicKey)))
	// //Alice's raw mini-secret: 0x + 64 hex, so seedProblem lets it through.
	const aliceHex = '0xe5be9a5092b81bca64be81d212e7f2f9eba183bb7a90954f7b76361f6edb5c0a'
	assert.equal(seedProblem(aliceHex), undefined)
	const derived = u8aToHex((await GearKeyring.fromSuri(aliceHex)).publicKey)
	assert.match(devKeyProblem(derived, devKeys) ?? '', /public dev account/)
	assert.equal(devKeyProblem(key(), devKeys), undefined)
})

test('M-05 / OD-10: LAUNCH_FEE_VARA=0 is refused, as is anything above the contract cap', () => {
	assert.match(launchFeeProblem(0n) ?? '', /above 0/)
	assert.equal(launchFeeProblem(1n), undefined)
	assert.equal(launchFeeProblem(100n), undefined)
	assert.match(launchFeeProblem(101n) ?? '', /capped at 100/)
})

test('RCD-10: every pair the factory lists must run the reviewed pair code', () => {
	const want = EXPECTED_PAIR_CODE_ID
	const p = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
	assert.deepEqual(pairCodeProblems([[p(1), want], [p(2), want.toUpperCase().replace('0X', '0x')]], want), { failures: [] })
	const rogue = `0x${'66'.repeat(32)}`
	const r = pairCodeProblems([[p(1), want], [p(2), rogue], [p(3), null]], want)
	assert.equal(r.failures.length, 2)
	assert.match(r.failures[0], new RegExp(`${p(2)} runs code ${rogue}, not the reviewed pair`))
	assert.match(r.failures[1], /program missing/)
	assert.match(pairCodeProblems([], want).warning ?? '', /lists no pairs/)
})

test('RCD-10: signatories that cannot pay the first approval deposit are warned about', () => {
	const UNIT = 10n ** 12n
	const base = 20n * UNIT
	const factor = 5n * UNIT
	const ed = 10n * UNIT
	// base + 2 * factor + ED = 40 VARA
	const w = multisigDepositWarnings(
		[
			['a', 40n * UNIT],
			['b', 39n * UNIT],
			['c', 0n],
		],
		base,
		factor,
		ed
	)
	assert.equal(w.length, 2)
	assert.match(w[0], /signatory b holds .* reserves 30000000000000 planck/)
	assert.match(w[1], /signatory c/)
})

test('RCD-10: a resumed run tops the reserve up to RESERVE_VARA, never down', () => {
	assert.equal(reserveTopUp(0n, 5000n), 5000n, 'an interrupted run before TopUpReserve')
	assert.equal(reserveTopUp(1200n, 5000n), 3800n)
	assert.equal(reserveTopUp(5000n, 5000n), 0n)
	assert.equal(reserveTopUp(9000n, 5000n), 0n)
})
