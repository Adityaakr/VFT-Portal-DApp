import { describe, expect, it, vi } from 'vitest'
import type { TransactionBuilder } from 'sails-js'

import { readFileSync } from 'node:fs'

import { CLASSIC_NOT_CREATED, GAS_MARGIN_PCT, createdTokenId, executeTransaction } from '@/lib/sails/classic-tx'
import { describeError } from '@/lib/curve/errors'
import { SELF_IN_RECIPIENTS, includesSender } from '@/lib/classic/legacy'

function fakeTx(opts: { gas?: () => Promise<unknown>; reply?: () => Promise<unknown> }) {
	const tx = {
		withAccount: vi.fn(),
		calculateGas: vi.fn(opts.gas ?? (() => Promise.resolve())),
		signAndSend: vi.fn(() =>
			Promise.resolve({ msgId: '0x1', blockHash: '0xabc', txHash: '0x2', isFinalized: Promise.resolve(true), response: opts.reply ?? (() => Promise.resolve(true)) })
		),
	}
	return tx as typeof tx & TransactionBuilder<boolean>
}
const account = { address: '5Grw', signer: {} as never }
const alerts = () => ({ success: vi.fn(), error: vi.fn() })

describe('P4C-08: Classic send reports the program reply, not the block', () => {
	it('fails when the token program answers false, even though the block finalized', async () => {
		const tx = fakeTx({ reply: () => Promise.resolve(false) })
		const alert = alerts()
		expect(await executeTransaction(tx, account, alert)).toBe(false)
		expect(alert.success).not.toHaveBeenCalled()
		expect(alert.error).toHaveBeenCalledWith(expect.stringMatching(/refused/))
	})

	it('fails on an error reply with readable text', async () => {
		const tx = fakeTx({ reply: () => Promise.reject(new Error("Program panicked with 'Unauthorized'")) })
		const alert = alerts()
		expect(await executeTransaction(tx, account, alert)).toBe(false)
		expect(alert.error).toHaveBeenCalledWith('This account is not allowed to do that.')
	})

	it('adds a gas margin and does not open the wallet when the estimate fails', async () => {
		const tx = fakeTx({ gas: () => Promise.reject(new Error('estimate failed')) })
		const alert = alerts()
		expect(await executeTransaction(tx, account, alert)).toBe(false)
		expect(tx.calculateGas).toHaveBeenCalledWith(false, GAS_MARGIN_PCT)
		expect(GAS_MARGIN_PCT).toBeGreaterThan(0)
		expect(tx.signAndSend).not.toHaveBeenCalled()
		expect(alert.error).toHaveBeenCalledWith(expect.stringMatching(/not sent for signing/))
	})

	it('succeeds only on a true reply', async () => {
		const tx = fakeTx({})
		const alert = alerts()
		expect(await executeTransaction(tx, account, alert)).toBe(true)
		expect(alert.success).toHaveBeenCalled()
	})
})

describe('P3-10: the send-to-many form refuses a list that contains the sender', () => {
	const me = `0x${'a'.repeat(64)}`
	const other = `0x${'b'.repeat(64)}`

	it('finds the sender in the recipients, whatever the case', () => {
		expect(includesSender(me, [other, me.toUpperCase().replace('0X', '0x')])).toBe(true)
		expect(includesSender(me, [other])).toBe(false)
		expect(includesSender(undefined, [me])).toBe(false)
		expect(SELF_IN_RECIPIENTS).toMatch(/Remove your own address/)
	})

	it('the form shows the reason, keeps Send disabled and never sends such a list', () => {
		const form = readFileSync(`${__dirname}/../src/components/sections/tokens/send/send-admin.tsx`, 'utf8')
		expect(form).toMatch(/const selfListed = includesSender\(walletAccount\?\.decodedAddress, addresses\)/)
		expect(form).toMatch(/\|\| selfListed\) return/)
		expect(form).toMatch(/disabled=\{\s*addresses\.length === 0 \|\|\s*selfListed \|\|/)
		expect(form).toMatch(/\{selfListed && <p[^>]*>\{SELF_IN_RECIPIENTS\}<\/p>\}/)
	})
})

describe('M-12 / P3-11: a failed Classic spawn is not reported as created', () => {
	it('a zero-address reply throws "not created, your VARA was returned"; a token id passes through', () => {
		const zero = `0x${'0'.repeat(64)}`
		expect(() => createdTokenId(zero)).toThrow(CLASSIC_NOT_CREATED)
		expect(() => createdTokenId(zero.toUpperCase().replace('0X', '0x'))).toThrow(CLASSIC_NOT_CREATED)
		expect(() => createdTokenId(new Uint8Array(32))).toThrow(CLASSIC_NOT_CREATED)
		expect(CLASSIC_NOT_CREATED).toMatch(/not created.*sent the VARA you attached back/)
		const id = `0x${'0'.repeat(63)}1`
		expect(createdTokenId(id)).toBe(id)
		// The create page shows the text as it is.
		let thrown: unknown
		try {
			createdTokenId(zero)
		} catch (e) {
			thrown = e
		}
		expect(describeError(thrown)).toBe(CLASSIC_NOT_CREATED)
	})

	it('the factory hook checks the reply before it says "Successfully"', () => {
		const hook = readFileSync(`${__dirname}/../src/lib/sails/use-send-message-factory.ts`, 'utf8')
		const check = hook.indexOf('createdTokenId(await withTimeout(response()')
		expect(check).toBeGreaterThan(0)
		expect(check).toBeLessThan(hook.indexOf("alert.success('Successfully')"))
	})
})
