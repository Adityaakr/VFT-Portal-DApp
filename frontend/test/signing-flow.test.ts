import { describe, expect, it, vi } from 'vitest'

import { gatewayUrlFor, ipfsUri, isCid } from '@/lib/ipfs'
import { CONTRACT_ERRORS, ContractError, describeError, explainContractError } from '@/lib/curve/errors'
import { TimeoutError, withTimeout } from '@/lib/timeout'
import {
	checkVoucherService,
	requestVoucher,
	sponsorshipFallbackNotice,
	sponsorshipMessage,
	voucherCaptcha,
	voucherRefusal,
	voucherRequestBody,
	voucherWidget,
	VOUCHER_TURNSTILE_ACTION,
} from '@/lib/sails/sponsorship'
import { readFileSync } from 'node:fs'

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
		for (const key of ['BadLink', 'SymbolTaken', 'NameTaken', 'InsufficientGas', 'TransfersLocked', 'DailyLaunchLimit', 'ListingDeadlinePassed']) {
			const text = explainContractError(`Panic occurred: panicked with '${key}'`)
			expect(text).toBe(CONTRACT_ERRORS[key])
			expect(text).not.toContain(key)
		}
	})

	it('has a text for every panic key and LaunchpadError variant of the launchpad (S1+S2 interface)', () => {
		const dir = `${__dirname}/../../contracts/launchpad/launchpad/app/src`
		const service = readFileSync(`${dir}/service.rs`, 'utf8') + readFileSync(`${dir}/wire.rs`, 'utf8')
		const state = readFileSync(`${dir}/state.rs`, 'utf8')
		const panics = [...service.matchAll(/panic!\("([A-Z][A-Za-z]+)/g)].map((m) => m[1])
		const variants = [...(state.match(/pub enum LaunchpadError \{([\s\S]*?)\n\}/)?.[1] ?? '').matchAll(/^ {4}([A-Z][A-Za-z]+)/gm)].map((m) => m[1])
		expect(panics).toContain('ListingDeadlinePassed')
		expect(variants).toContain('NotReclaimable')
		for (const key of new Set([...panics, ...variants])) expect(CONTRACT_ERRORS, key).toHaveProperty(key)
		// The program-wide wVARA lock is gone (re-check RCA-02): no text for a refusal that cannot happen.
		expect(service).not.toContain('WvaraBusy')
		expect(CONTRACT_ERRORS).not.toHaveProperty('WvaraBusy')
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

describe('M-20: the voucher request carries a fresh Cloudflare Turnstile token', () => {
	const chain = `0x${'ab'.repeat(32)}` as const
	const launchpad = `0x${'cd'.repeat(32)}` as const
	const VOUCHER = `0x${'9f'.repeat(32)}`
	const request = { address: '5Grw', timestamp: 1700000000000, signature: '0xsig', chain, launchpad }

	type Call = { url: string; init: { method: string; headers: Record<string, string>; body: string } }
	const stub = (status: number, body: unknown) => {
		const calls: Call[] = []
		const fetchImpl = async (url: string, init: Call['init']) => {
			calls.push({ url, init })
			return { ok: status >= 200 && status < 300, status, json: async () => body }
		}
		return { calls, fetchImpl }
	}

	it('sends the token next to address, timestamp and signature, and no token field when there is none', () => {
		expect(JSON.parse(voucherRequestBody({ ...request, turnstileToken: 'tok-1' }))).toEqual({ ...request, turnstileToken: 'tok-1' })
		for (const none of [undefined, '']) expect(JSON.parse(voucherRequestBody({ ...request, turnstileToken: none }))).not.toHaveProperty('turnstileToken')
	})

	it('without a site key sends no token (the server decides); with one, refuses to sign until the widget has produced a token', () => {
		expect(voucherCaptcha('', undefined)).toBeUndefined()
		expect(voucherCaptcha('  ', 'tok')).toBeUndefined()
		expect(voucherCaptcha('0x4AAA', 'tok')).toBe('tok')
		expect(() => voucherCaptcha('0x4AAA', '')).toThrow(/human check/)
		expect(() => voucherCaptcha('0x4AAA', undefined)).toThrow(/human check/)
	})

	it('posts JSON to /voucher and returns the voucher id', async () => {
		const { calls, fetchImpl } = stub(200, { voucherId: VOUCHER.toUpperCase().replace('0X', '0x') })
		await expect(requestVoucher('https://voucher.example', { ...request, turnstileToken: 'tok-2' }, fetchImpl)).resolves.toBe(VOUCHER)
		expect(calls).toHaveLength(1)
		expect(calls[0].url).toBe('https://voucher.example/voucher')
		expect(calls[0].init.method).toBe('POST')
		expect(calls[0].init.headers['Content-Type']).toBe('application/json')
		expect(JSON.parse(calls[0].init.body).turnstileToken).toBe('tok-2')
		await expect(requestVoucher('https://v.example', request, stub(200, { voucherId: '0x12' }).fetchImpl)).rejects.toThrow(/invalid voucher/)
	})

	it('explains a failed check (403) and unavailable sponsorship (503) plainly, and says the creator can still pay their own gas', async () => {
		const failed = await requestVoucher('https://v.example', request, stub(403, { error: 'verification failed', code: 'TURNSTILE_INVALID' }).fetchImpl).catch((e) => e)
		expect((failed as Error).message).toBe('the human check did not pass; a new one is asked for your next try')
		expect(voucherRefusal(403, { error: 'verification required', code: 'TURNSTILE_REQUIRED' })).toMatch(/human check did not pass/)
		const down = await requestVoucher('https://v.example', request, stub(503, { error: 'verification is unavailable, try again shortly', code: 'TURNSTILE_UNAVAILABLE' }).fetchImpl).catch((e) => e)
		expect((down as Error).message).toBe('free gas is unavailable right now (verification is unavailable, try again shortly)')
		expect(voucherRefusal(503, null)).toBe('free gas is unavailable right now')
		// Other refusals keep the server's own reason; a 403 that is not about the captcha is not called one.
		expect(voucherRefusal(403, { error: 'origin not allowed' })).toBe('origin not allowed')
		expect(voucherRefusal(429, { error: 'one sponsored launch per wallet per day' })).toBe('one sponsored launch per wallet per day')
		expect(voucherRefusal(500, 'x')).toBe('voucher service responded 500')
		expect(sponsorshipFallbackNotice('free gas is unavailable right now')).toMatch(
			/^Free gas is not available for this launch: free gas is unavailable right now\. You can still launch by paying your own gas/
		)
	})

	it('the launch flow checks the token before the signature, sends it, and asks the widget for a new one after every try', async () => {
		const { readFileSync } = await import('node:fs')
		const hook = readFileSync(`${__dirname}/../src/lib/sails/use-launchpad.ts`, 'utf8')
		const body = hook.slice(hook.indexOf('async function getVoucher'))
		expect(body.indexOf('voucherCaptcha(TURNSTILE_SITE_KEY, turnstileToken)')).toBeGreaterThan(0)
		expect(body.indexOf('voucherCaptcha(')).toBeLessThan(body.indexOf('signRaw.call('))
		expect(body).toMatch(/turnstileToken: captcha/)
		expect(hook).toMatch(/getVoucher\(api, account, notify, sponsorship\?\.turnstileToken\)/)
		expect(hook).toMatch(/notify\?\.\(sponsorshipFallbackNotice\(/)
		const confirm = readFileSync(`${__dirname}/../src/components/sections/tokens/create-token/confirm.tsx`, 'utf8')
		expect(confirm).toMatch(/\{ turnstileToken: voucherToken \|\| undefined \}\s*\)\.finally\(\(\) => \{[^}]*setVoucherRound\(\(n\) => n \+ 1\)/)
		expect(confirm).toMatch(/<Turnstile\s+siteKey=\{TURNSTILE_SITE_KEY\}\s+onToken=\{setVoucherToken\}\s+resetKey=\{voucherRound\}/)
	})
})

describe('re-check RCF-12: a voucher the chain refuses for payment falls back to the creator’s own gas', () => {
	it('retries only a launch refused before anything was queued, for its payment', async () => {
		const { SubmitError, isVoucherPaymentRefusal } = await import('@/lib/sails/sponsorship')
		for (const text of [
			'1010: Invalid Transaction: Inability to pay some fees (e.g. account balance too low)',
			'gearVoucher.VoucherExpired: Voucher has expired and couldn’t be used.',
			'{"module":{"index":104,"error":"0x03000000"},"name":"InexistentVoucher"} voucher',
			'balances.InsufficientBalance',
			'Invalid Transaction: Payment',
		]) {
			expect(isVoucherPaymentRefusal(new SubmitError(text)), text).toBe(true)
		}
		// The same text from after inclusion (a lost reply, a contract refusal) is never retried.
		expect(isVoucherPaymentRefusal(new Error('1010: Invalid Transaction: Inability to pay some fees'))).toBe(false)
		expect(isVoucherPaymentRefusal('voucher expired')).toBe(false)
		// A cancelled signature is not a payment refusal, whatever else it says.
		for (const text of ['Cancelled', 'Rejected by user', 'User rejected the request', 'Transaction declined', 'something unrelated']) {
			expect(isVoucherPaymentRefusal(new SubmitError(text)), text).toBe(false)
		}
	})

	it('the payment refusal no longer needs the word "voucher", and a refused voucher is not picked up again', async () => {
		const { readFileSync } = await import('node:fs')
		const hook = readFileSync(`${__dirname}/../src/lib/sails/use-launchpad.ts`, 'utf8')
		expect(hook).not.toMatch(/\/voucher\/i\.test/)
		expect(hook).toMatch(/if \(!isVoucherPaymentRefusal\(e\)\) throw e\s*refusedVouchers\.add\(voucher\.toLowerCase\(\)\)/)
		expect(hook).toMatch(/refusedVouchers\.has\(id\.toLowerCase\(\)\)\) continue/)
		// Only the signAndSend stage is wrapped: an error after inclusion is never a SubmitError.
		const run = hook.slice(hook.indexOf('async function run<T>'), hook.indexOf('function unwrap<T>'))
		expect(run).toMatch(/tx\.signAndSend\(\)\.catch\(\(e: unknown\) => \{\s*throw new SubmitError\(/)
		expect(run.match(/new SubmitError\(/g)).toHaveLength(1)
		expect(run.indexOf('new SubmitError(')).toBeLessThan(run.indexOf('await withTimeout(response()'))
	})
})

describe('re-check RCD-09: the voucher widget solves its token for the voucher action and the wallet', () => {
	const KEY = '0x' + 'ab'.repeat(32)
	it('names the action the voucher server requires and the wallet’s public key as cdata', () => {
		expect(voucherWidget(KEY)).toEqual({ action: 'voucher', cData: KEY })
		expect(voucherWidget(KEY.toUpperCase().replace('0X', '0x'))).toEqual({ action: 'voucher', cData: KEY })
		// No wallet yet (or not a public key): no cdata, and the server refuses the token.
		for (const none of [undefined, '', '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY']) expect(voucherWidget(none)).toEqual({ action: 'voucher' })
	})
	it('is the action voucher-server checks, and the page renders the voucher widget with it', () => {
		const server = readFileSync(`${__dirname}/../../voucher-server/src/turnstile.ts`, 'utf8')
		expect(server).toContain(`export const VOUCHER_ACTION = '${VOUCHER_TURNSTILE_ACTION}'`)
		const page = readFileSync(`${__dirname}/../src/components/sections/tokens/create-token/confirm.tsx`, 'utf8')
		expect(page).toMatch(/onToken=\{setVoucherToken\}[\s\S]{0,120}\{\.\.\.voucherWidget\(walletAccount\?\.decodedAddress\)\}/)
		const widget = readFileSync(`${__dirname}/../src/components/common/turnstile/turnstile.tsx`, 'utf8')
		expect(widget).toMatch(/\.\.\.\(cData \? \{ cData \} : \{\}\)/)
	})
})
