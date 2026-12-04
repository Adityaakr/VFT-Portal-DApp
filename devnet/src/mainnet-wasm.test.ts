/**
 * Unit tests for the pure parts of fetch-mainnet-wasm.ts (no chain needed): `pnpm test`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateCodeHash } from '@gear-js/api'
import { EXPECTED_FACTORY_CODE_ID, EXPECTED_WVARA_CODE_ID, sha256 } from './mainnet-checks.js'
import { EXPECTED_CODE_IDS, MAINNET_WASM_FILES, blobProblem, pairCodeId, summaryLine } from './mainnet-wasm.js'

/** The smallest valid wasm module: magic + version. */
const EMPTY_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

test('M-14: a downloaded blob is used only if it hashes (blake2b-256) to its code id', () => {
	const id = generateCodeHash(EMPTY_MODULE)
	assert.equal(blobProblem('x.wasm', EMPTY_MODULE, id), undefined)
	assert.equal(blobProblem('x.wasm', EMPTY_MODULE, id.toUpperCase().replace('0X', '0x')), undefined, 'hex case does not matter')

	const tampered = EMPTY_MODULE.slice()
	tampered[7] = 1
	assert.match(blobProblem('x.wasm', tampered, id) ?? '', /hashes to 0x[0-9a-f]{64}, not its code id/)
	assert.match(blobProblem('x.wasm', undefined, id) ?? '', /no original code stored/)
	assert.match(blobProblem('x.wasm', new Uint8Array(), id) ?? '', /no original code stored/)

	const notWasm = new Uint8Array([1, 2, 3, 4, 5])
	assert.match(blobProblem('x.wasm', notWasm, generateCodeHash(notWasm)) ?? '', /not a wasm module/)
})

test('M-14: the pair code id is the one code every factory pair runs', () => {
	const a = '0x' + 'aa'.repeat(32)
	const b = '0x' + 'bb'.repeat(32)
	assert.equal(pairCodeId(new Map([['p1', a], ['p2', a.toUpperCase().replace('0X', '0x')]])), a)
	assert.throws(() => pairCodeId(new Map()), /no pairs/)
	assert.throws(() => pairCodeId(new Map([['p1', a], ['p2', b]])), /2 different codes:\n {2}p1 -> 0xaa.*\n {2}p2 -> 0xbb/s)
})

test('M-14: the files and code ids are the ones the gtest harness checks', () => {
	assert.deepEqual(MAINNET_WASM_FILES, { wvara: 'mainnet_wvara.wasm', factory: 'mainnet_rivr_factory.wasm', pair: 'mainnet_rivr_pair.wasm' })
	assert.equal(EXPECTED_CODE_IDS.wvara, EXPECTED_WVARA_CODE_ID)
	assert.equal(EXPECTED_CODE_IDS.factory, EXPECTED_FACTORY_CODE_ID)
	// contracts/launchpad/launchpad/tests/common/mod.rs holds the same three ids (MAINNET_*_CODE_ID).
	assert.equal(EXPECTED_CODE_IDS.pair, '0x8c0c03e478a0d73be8bfa6396cb2ba94eb06438d48d71a8416b7b3e17384d715')
	for (const id of Object.values(EXPECTED_CODE_IDS)) assert.match(id, /^0x[0-9a-f]{64}$/)

	const line = summaryLine('mainnet_wvara.wasm', EXPECTED_WVARA_CODE_ID, EMPTY_MODULE)
	assert.equal(line, `${sha256(EMPTY_MODULE)}  mainnet_wvara.wasm  (code id ${EXPECTED_WVARA_CODE_ID}, 8 bytes)`)
})
