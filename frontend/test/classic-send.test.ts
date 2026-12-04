import { describe, expect, it, vi } from 'vitest'
import type { TransactionBuilder } from 'sails-js'

import { GAS_MARGIN_PCT, executeTransaction } from '@/lib/sails/classic-tx'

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
