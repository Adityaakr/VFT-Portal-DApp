import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { type AppDeps, type VoucherRoute, createHandler } from '../src/app.ts'
import { ReplayGuard } from '../src/auth.ts'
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

export function voucherRoute(over: Partial<VoucherRoute> = {}): VoucherRoute {
	return {
		proxyHops: 0,
		durationBlocks: 100,
		launchGas: 120_000_000_000n,
		storeOk: () => true,
		limiter: new IssueLimiter(24 * 3600_000),
		replays: new ReplayGuard(),
		perIp: new SlidingCap(3600_000, 3),
		global: new SlidingCap(3600_000, 30),
		queued: () => 0,
		issue: async () => `0x${'11'.repeat(32)}`,
		ipTag: (b) => b,
		log: () => {},
		error: () => {},
		...over,
	}
}

