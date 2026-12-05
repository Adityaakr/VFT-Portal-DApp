import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { type AppDeps, type VoucherRoute, createHandler } from '../src/app.ts'
import { Keyring } from '@polkadot/keyring'
import { stringToU8a, u8aToHex, u8aWrapBytes } from '@polkadot/util'
import { cryptoWaitReady } from '@polkadot/util-crypto'

import { ReplayGuard, sponsorMessage } from '../src/auth.ts'
import { IssueLimiter, SlidingCap } from '../src/rate-limit.ts'

export const ALLOWED = 'http://localhost:3000'

/** The handler on an ephemeral port; `close` when done. */
export async function serve(deps: AppDeps): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
	const server = createServer(createHandler(deps))
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address() as AddressInfo
	return {
		url: `http://127.0.0.1:${port}`,
		server,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	}
}

export const GENESIS = `0x${'fe'.repeat(32)}` as const
export const LAUNCHPAD = `0x${'1a'.repeat(32)}` as const

export function voucherRoute(over: Partial<VoucherRoute> = {}): VoucherRoute {
	const route: VoucherRoute = {
		genesis: GENESIS,
		launchpad: LAUNCHPAD,
		proxyHops: 0,
		durationBlocks: 100,
		launchGas: 120_000_000_000n,
		storeOk: () => true,
		limiter: new IssueLimiter(24 * 3600_000),
		replays: new ReplayGuard(),
		perIp: new SlidingCap(3600_000, 3),
		global: new SlidingCap(3600_000, 30),
		attempts: new SlidingCap(60_000, 1000),
		networkChecks: new SlidingCap(60_000, 1000),
		blockChecks: new SlidingCap(60_000, 1000),
		verifications: new CountingCap(1000, 1000),
		sponsorship: 'on',
		turnstile: { mode: 'off' },
		launchFee: async () => ({ ok: true, fee: 0n }),
		queued: () => 0,
		// Like the issuer: the wallet's slot is taken once its voucher is issued.
		issue: async (spender) => {
			const id = `0x${'11'.repeat(32)}`
			route.limiter.record(spender, id)
			return id
		},
		ipTag: (b) => b,
		log: () => {},
		error: () => {},
		...over,
	}
	return route
}

/** A SlidingCap that counts how often it was asked (to see whether a signature was checked). */
export class CountingCap extends SlidingCap {
	calls = 0
	allow(key: string): boolean {
		this.calls++
		return super.allow(key)
	}
}

let seq = 0
/** A fresh sr25519 wallet and a correctly signed POST /voucher body for it. */
export async function signedRequest(timestamp = Date.now(), chain: `0x${string}` = GENESIS, launchpad: `0x${string}` = LAUNCHPAD) {
	await cryptoWaitReady()
	const pair = new Keyring({ type: 'sr25519' }).addFromUri(`//Wallet${++seq}`)
	const address = u8aToHex(pair.publicKey)
	const sign = (ts: number) => ({
		address,
		timestamp: ts,
		signature: u8aToHex(pair.sign(u8aWrapBytes(stringToU8a(sponsorMessage({ chain, launchpad, address, timestamp: ts }))))),
	})
	return { address, body: sign(timestamp), sign }
}

/** A Turnstile gate that answers `outcome` and records what it was asked. */
export function stubTurnstile(outcome: 'ok' | 'invalid' | 'unavailable' = 'ok') {
	const calls: Array<{ token: string; ip: string }> = []
	const gate = {
		mode: 'on' as const,
		verify: async (token: string, ip: string) => {
			calls.push({ token, ip })
			return outcome
		},
	}
	return { gate, calls }
}

/** POST /voucher from the client network `ip` (the route must trust one proxy hop). */
export function post(url: string, body: unknown, ip = '198.51.100.1') {
	return fetch(`${url}/voucher`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: ALLOWED, 'X-Forwarded-For': ip },
		body: JSON.stringify(body),
	})
}
