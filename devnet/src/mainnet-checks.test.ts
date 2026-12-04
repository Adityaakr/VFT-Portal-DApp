/**
 * Unit tests for the pure mainnet deploy checks (no chain needed): `pnpm test`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createKeyMulti, encodeAddress, randomAsU8a } from '@polkadot/util-crypto'
import { u8aToHex } from '@polkadot/util'
import { multisigProblem } from './mainnet-checks.js'

const key = () => u8aToHex(randomAsU8a(32))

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
