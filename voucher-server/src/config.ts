import { DEV_PHRASE } from '@polkadot/keyring'
import type { HexString } from '@gear-js/api'

const PLANCK_PER_VARA = 10n ** 12n

type Env = Record<string, string | undefined>

function str(env: Env, key: string, fallback?: string): string {
	const v = env[key]?.trim() || fallback
	if (!v) throw new Error(`${key} is required`)
	return v
}

/** A plain decimal within [min, max]; anything else (NaN, 1e9, -1, "12abc") is fatal. */
function num(env: Env, key: string, fallback: string, min: number, max: number, integer = true): number {
	const raw = str(env, key, fallback)
	const n = Number(raw)
	if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(n) || (integer && !Number.isInteger(n))) {
		throw new Error(`${key} must be a${integer ? ' whole' : ''} number, got "${raw}"`)
	}
	if (n < min || n > max) throw new Error(`${key} must be between ${min} and ${max}, got ${raw}`)
	return n
}

/** A VARA amount (up to 6 decimals) as planck. */
function vara(env: Env, key: string, fallback: string, min: number, max: number): bigint {
	return BigInt(Math.round(num(env, key, fallback, min, max, false) * 1e6)) * (PLANCK_PER_VARA / 10n ** 6n)
}

function origins(env: Env): string[] {
	return str(env, 'ALLOWED_ORIGINS', 'http://localhost:3000')
		.split(',')
		.map((o) => o.trim())
		.map((o) => {
			if (!URL.canParse(o) || new URL(o).origin !== o) throw new Error(`ALLOWED_ORIGINS: "${o}" is not an origin`)
			return o
		})
}

function proxyHops(env: Env): number {
	const legacy = str(env, 'TRUST_PROXY', 'false')
	if (legacy !== 'true' && legacy !== 'false') throw new Error('TRUST_PROXY must be true or false')
	return num(env, 'TRUST_PROXY_HOPS', legacy === 'true' ? '1' : '0', 0, 10)
}

/** Every setting, validated. Throws on the first bad value so the service never starts on a guess. */
export function loadConfig(env: Env) {
	const launchpad = str(env, 'LAUNCHPAD_ADDRESS')
	if (!/^0x[0-9a-f]{64}$/.test(launchpad)) throw new Error('LAUNCHPAD_ADDRESS must be 0x + 64 lowercase hex characters')
	return {
		node: str(env, 'NODE_ADDRESS', 'ws://127.0.0.1:9944'),
		launchpad: launchpad as HexString,
		issuerSeed: str(env, 'ISSUER_SEED'),
		keeperSeed: str(env, 'KEEPER_SEED'),
		// Gas a sponsored Launch may use; the voucher is sized from the chain's own gas price.
		// Gear vouchers can be limited to programs, never to one method: a voucher pays for any
		// launchpad message until it is spent or expires, so its size and lifetime are the only
		// levers (M-20).
		launchGas: BigInt(num(env, 'LAUNCH_GAS', '120000000000', 1e9, 750e9)),
		// Short lifetime: a voucher is for launching now, not a gas budget to keep (~3 s blocks;
		// 100 ≈ 5 minutes). The chain refuses to revoke a voucher before it expires, so this is
		// also how long a voucher can be used for anything else.
		durationBlocks: num(env, 'VOUCHER_DURATION_BLOCKS', '100', 20, 1200),
		windowMs: num(env, 'RATE_LIMIT_HOURS', '24', 1, 8760, false) * 3600_000,
		perIpPerHour: num(env, 'PER_IP_PER_HOUR', '3', 1, 1000),
		globalPerHour: num(env, 'GLOBAL_PER_HOUR', '30', 1, 100_000),
		// Every POST /voucher per client network, counted before the body is read (M-19).
		requestsPerIpPerMinute: num(env, 'REQUESTS_PER_IP_PER_MINUTE', '10', 1, 10_000),
		// Signature checks per second for all clients together; beyond it requests get 503.
		signatureChecksPerSecond: num(env, 'SIGNATURE_CHECKS_PER_SECOND', '50', 1, 10_000),
		// Stop issuing below this issuer balance, so a drained wallet is noticed before it is empty.
		issuerFloorPlanck: vara(env, 'ISSUER_FLOOR_VARA', '200', 0, 1e9),
		// The most one voucher may be worth and the most all vouchers of one UTC day may be worth.
		maxVoucherPlanck: vara(env, 'MAX_VOUCHER_VARA', '20', 0.001, 1000),
		// About 50 vouchers of 13.2 VARA: well under the launchpad's daily launch slots (V2-04).
		dailyBudgetPlanck: vara(env, 'DAILY_BUDGET_VARA', '700', 0.001, 1e9),
		// Issue only while the launchpad's free balance is this far above its `min_free_balance`.
		reserveMarginPlanck: vara(env, 'RESERVE_MARGIN_VARA', '5', 0, 1e6),
		proxyHops: proxyHops(env),
		origins: origins(env),
		port: num(env, 'PORT', '4010', 1, 65535),
		stateFile: env.STATE_FILE?.trim() || undefined,
		keeperMs: num(env, 'KEEPER_INTERVAL_MS', '6000', 1000, 600_000),
		keeperMaxGas: BigInt(num(env, 'KEEPER_MAX_GAS', '700000000000', 1e9, 750e9)),
		keeperDailyBudgetPlanck: vara(env, 'KEEPER_DAILY_BUDGET_VARA', '2000', 0.001, 1e9),
	}
}

export type Config = ReturnType<typeof loadConfig>

/** `//Alice`-style derivations and the well-known dev phrase: keys everybody has. */
export function isDevSeed(seed: string): boolean {
	return seed.startsWith('//') || seed.startsWith(DEV_PHRASE)
}

/** A throwaway chain, where dev seeds are the normal way to run. */
export function isDevChain(chain: string, node: string): boolean {
	const host = URL.canParse(node) ? new URL(node).hostname : ''
	return chain === 'Development' || chain.includes('Local') || ['localhost', '127.0.0.1', '[::1]'].includes(host)
}
