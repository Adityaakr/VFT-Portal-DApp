import { describe, expect, it, vi } from 'vitest'

import { gatewayUrlFor, ipfsUri, isCid } from '@/lib/ipfs'
import { CONTRACT_ERRORS, ContractError, describeError, explainContractError } from '@/lib/curve/errors'
import { TimeoutError, withTimeout } from '@/lib/timeout'
import { checkVoucherService, sponsorshipMessage } from '@/lib/sails/sponsorship'

const CID_V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
const CID_V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

describe('P4C-15: the upload proxy cannot put ipfs://undefined on chain', () => {
	it('accepts real CIDs only', () => {
		expect(isCid(CID_V0)).toBe(true)
		expect(isCid(CID_V1)).toBe(true)
		for (const bad of [undefined, null, 'undefined', '', 'Qm123', `${CID_V0}/x`, `${CID_V0}?a=1`, 'ipfs://' + CID_V0, 42])
			expect(isCid(bad)).toBe(false)
		expect(ipfsUri(CID_V0)).toBe(`ipfs://${CID_V0}`)
		expect(() => ipfsUri(undefined)).toThrow()
		expect(() => ipfsUri('undefined')).toThrow()
	})

	it('builds the gateway URL only from an ipfs://<cid> URI', () => {
		expect(gatewayUrlFor('https://gw.example/ipfs/', `ipfs://${CID_V1}`)).toBe(`https://gw.example/ipfs/${CID_V1}`)
		expect(() => gatewayUrlFor('https://gw.example/ipfs', 'ipfs://undefined')).toThrow()
		expect(() => gatewayUrlFor('https://gw.example/ipfs', `ipfs://${CID_V0}/../x`)).toThrow()
		expect(() => gatewayUrlFor('https://gw.example/ipfs', 'https://evil.example/x.png')).toThrow()
	})
})

describe('P4C-15: contract error keys become readable text', () => {
	it('maps panic text, including the new keys', () => {
		for (const key of ['BadLink', 'SymbolTaken', 'NameTaken', 'InsufficientGas', 'TransfersLocked', 'DailyLaunchLimit', 'WvaraBusy']) {
			const text = explainContractError(`Panic occurred: panicked with '${key}'`)
			expect(text).toBe(CONTRACT_ERRORS[key])
			expect(text).not.toContain(key)
		}
	})

	it('maps LaunchpadError results with sails-js lower-camel variants', () => {
		expect(describeError({ transferFailed: null })).toBe(CONTRACT_ERRORS.TransferFailed)
		expect(describeError({ nothingToClaim: null })).toBe(CONTRACT_ERRORS.NothingToClaim)
		expect(describeError({ graduationFailed: { step: 'AddLiquidity', reason: 'Timeout', retryable: true } })).toMatch(
			/^Graduation step AddLiquidity failed: Timeout Anyone can retry it\.$/
		)
	})

	it('keeps already-readable errors and unknown text as they are', () => {
		expect(describeError(new ContractError('Slippage happened, nothing was traded.'))).toBe('Slippage happened, nothing was traded.')
		expect(explainContractError('network unreachable')).toBe('network unreachable')
		expect(describeError(new Error("panicked with 'NameTaken'"))).toBe(CONTRACT_ERRORS.NameTaken)
	})
})

describe('P4C-15: a transaction or reply that never arrives does not hang the page', () => {
	it('rejects with a TimeoutError after the deadline', async () => {
		vi.useFakeTimers()
		const never = new Promise<never>(() => {})
		const waiting = withTimeout(never, 1000, 'gave up').catch((e) => e)
		await vi.advanceTimersByTimeAsync(1000)
		const err = await waiting
		expect(err).toBeInstanceOf(TimeoutError)
		expect((err as Error).message).toBe('gave up')
		vi.useRealTimers()
	})

	it('passes a prompt result through', async () => {
		await expect(withTimeout(Promise.resolve(7), 1000, 'x')).resolves.toBe(7)
		await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'x')).rejects.toThrow('boom')
	})
})

describe('P4A-03: the sponsorship message is bound to the chain and the launchpad', () => {
	const chain = `0x${'ab'.repeat(32)}` as const
	const launchpad = `0x${'cd'.repeat(32)}` as const
	const address = `0x${'ef'.repeat(32)}` as const

	it('is exactly the five lines the voucher server verifies', () => {
		expect(sponsorshipMessage({ chain, launchpad, address, timestamp: 1700000000000 })).toBe(
			`Tokenator gas sponsorship\nchain: ${chain}\nlaunchpad: ${launchpad}\naddress: ${address}\ntimestamp: 1700000000000`
		)
		expect(sponsorshipMessage({ chain, launchpad, address: address.toUpperCase().replace('0X', '0x') as `0x${string}`, timestamp: 1 })).toContain(
			`address: ${address}`
		)
	})

	it('refuses to sign for a service on another launchpad or chain', () => {
		const health = { ok: true, genesis: chain, launchpad, issuer: address }
		expect(checkVoucherService(health, { launchpad, genesis: chain })).toMatchObject({ genesis: chain, launchpad })
		expect(() => checkVoucherService(health, { launchpad: `0x${'11'.repeat(32)}`, genesis: chain })).toThrow(/different launchpad/)
		expect(() => checkVoucherService(health, { launchpad, genesis: `0x${'22'.repeat(32)}` })).toThrow(/different chain/)
		expect(() => checkVoucherService({ issuer: address }, { launchpad, genesis: chain })).toThrow(/did not name/)
	})
})
