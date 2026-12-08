import { DEV_PHRASE } from '@polkadot/keyring'
import { mnemonicValidate } from '@polkadot/util-crypto'
import type { HexString } from '@gear-js/api'

import { parseExpectedRoles } from './wvara.ts'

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

function optionalHex(env: Env, key: string): HexString | undefined {
	const v = env[key]?.trim()
	if (!v) return undefined
	if (!/^0x[0-9a-f]{64}$/.test(v)) throw new Error(`${key} must be 0x + 64 lowercase hex characters`)
	return v as HexString
}

/** A comma-separated list of 0x + 64 hex code ids (any case), lower-cased; undefined when unset. */
function codeIds(env: Env, key: string): string[] | undefined {
	const v = env[key]?.trim()
	if (!v) return undefined
	return v.split(',').map((x) => {
		const id = x.trim().toLowerCase()
		if (!/^0x[0-9a-f]{64}$/.test(id)) throw new Error(`${key}: "${x.trim()}" is not 0x + 64 hex characters`)
		return id
	})
}

function onOff(env: Env, key: string): 'on' | 'off' | undefined {
	const v = env[key]?.trim()
	if (!v) return undefined
	if (v !== 'on' && v !== 'off') throw new Error(`${key} must be on or off`)
	return v
}

function yesNo(env: Env, key: string): boolean {
	const v = str(env, key, 'no')
	if (v !== 'yes' && v !== 'no') throw new Error(`${key} must be yes or no`)
	return v === 'yes'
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

/**
 * Why `seed` cannot be a hot wallet's secret, or undefined when it can. Accepted: a BIP-39
 * mnemonic of 12 to 24 words with a valid checksum (optionally followed by a `//derivation`),
 * 0x + 64 hex characters (a raw 32-byte seed), or a public dev seed, which the service accepts
 * only on a dev chain. Anything else (`changeme`, `TODO`, a short password) would be padded into
 * a raw seed anyone can guess (P4A-10).
 */
export function seedProblem(seed: string): string | undefined {
	// All zeros is a "seed" anyone can guess (re-check RCD-10).
	if (/^0x0{64}$/.test(seed)) return 'must not be all zeros'
	if (isDevSeed(seed) || /^0x[0-9a-fA-F]{64}$/.test(seed)) return undefined
	const slash = seed.indexOf('/')
	const words = (slash === -1 ? seed : seed.slice(0, slash)).trim().split(/\s+/)
	if ([12, 15, 18, 21, 24].includes(words.length) && mnemonicValidate(words.join(' '))) return undefined
	return 'must be a 12 to 24 word BIP-39 mnemonic (optionally with a //derivation) or 0x + 64 hex characters'
}

function seed(env: Env, key: string): string {
	const v = str(env, key)
	const problem = seedProblem(v)
	if (problem) throw new Error(`${key} ${problem}`)
	return v
}

/**
 * What this process runs (M-19): `api` the voucher API and its sweeper (holds ISSUER_SEED only),
 * `keeper` the keeper (holds KEEPER_SEED only), `both` everything in one process. Run `api` and
 * `keeper` as two processes so a flood of HTTP requests cannot slow the keeper and a compromise
 * of the public API does not expose the keeper's key. With NODE_ENV=production (the image) MODE
 * has no default: one container must not end up holding both seeds by omission (re-check
 * RCD-11). Elsewhere it defaults to `both`.
 */
export type Mode = 'api' | 'keeper' | 'both'
const MODES: Mode[] = ['api', 'keeper', 'both']

function mode(env: Env): Mode {
	if (!env.MODE?.trim() && env.NODE_ENV?.trim() === 'production') {
		throw new Error('MODE is required in production: api (ISSUER_SEED only), keeper (KEEPER_SEED only) or both')
	}
	const v = str(env, 'MODE', 'both')
	if (!MODES.includes(v as Mode)) throw new Error(`MODE must be one of ${MODES.join(', ')}, got "${v}"`)
	return v as Mode
}

/** Every setting, validated. Throws on the first bad value so the service never starts on a guess. */
export function loadConfig(env: Env) {
	const launchpad = str(env, 'LAUNCHPAD_ADDRESS')
	if (!/^0x[0-9a-f]{64}$/.test(launchpad)) throw new Error('LAUNCHPAD_ADDRESS must be 0x + 64 lowercase hex characters')
	const m = mode(env)
	const stateFile = env.STATE_FILE?.trim() || undefined
	const keeperStateFile = env.KEEPER_STATE_FILE?.trim() || undefined
	// Two processes writing one file would overwrite each other's limits and budgets.
	if (stateFile && keeperStateFile && stateFile === keeperStateFile) {
		throw new Error('STATE_FILE and KEEPER_STATE_FILE must be different files')
	}
	return {
		mode: m,
		node: str(env, 'NODE_ADDRESS', 'ws://127.0.0.1:9944'),
		launchpad: launchpad as HexString,
		// Each process holds only the key it uses.
		issuerSeed: m === 'keeper' ? undefined : seed(env, 'ISSUER_SEED'),
		keeperSeed: m === 'api' ? undefined : seed(env, 'KEEPER_SEED'),
		// Gas a sponsored Launch may use; the voucher is sized from the chain's own gas price.
		// Gear vouchers can be limited to programs, never to one method: a voucher pays for any
		// launchpad message until it is spent or expires, so its size and lifetime are the only
		// levers (M-20).
		launchGas: BigInt(num(env, 'LAUNCH_GAS', '120000000000', 1e9, 750e9)),
		// Gas sponsorship: `off` refuses every voucher (503 SPONSORSHIP_OFF). Unset, it is off in
		// production and on on a dev chain (main.ts decides): the owners chose to launch mainnet
		// without sponsorship and turn it on once demand shows (OD-11, re-check RCD-08).
		sponsorship: onOff(env, 'SPONSORSHIP'),
		// Short lifetime: a voucher is for launching now, not a gas budget to keep (~3 s blocks;
		// 20 ≈ 1 minute, the chain's minimum). The chain refuses to revoke a voucher before it
		// expires, so this is also how long a voucher can be used for any other launchpad call
		// (re-check RCD-08).
		durationBlocks: num(env, 'VOUCHER_DURATION_BLOCKS', '20', 20, 1200),
		windowMs: num(env, 'RATE_LIMIT_HOURS', '24', 1, 8760, false) * 3600_000,
		// One voucher per client network per hour: a float walked through fresh wallets gets one
		// (re-check RCD-08). Kept in the state file, so a restart does not reset it (RCD-09).
		perIpPerHour: num(env, 'PER_IP_PER_HOUR', '1', 1, 1000),
		globalPerHour: num(env, 'GLOBAL_PER_HOUR', '30', 1, 100_000),
		// Every POST /voucher per client network, counted before the body is read (M-19).
		requestsPerIpPerMinute: num(env, 'REQUESTS_PER_IP_PER_MINUTE', '10', 1, 10_000),
		// Signature checks per minute per client network (IPv4 /24, IPv6 /56) and per block around
		// it (IPv4 /16, IPv6 /48), taken before the global budget, so forged requests spread over
		// many addresses cannot use up the global one (re-check RCD-01).
		signatureChecksPerNetworkPerMinute: num(env, 'SIGNATURE_CHECKS_PER_NETWORK_PER_MINUTE', '5', 1, 10_000),
		signatureChecksPerBlockPerMinute: num(env, 'SIGNATURE_CHECKS_PER_BLOCK_PER_MINUTE', '60', 1, 100_000),
		// Signature checks per second for all clients together; beyond it requests get 503. One
		// check costs 33-79 µs: 200 a second is under 2 % of a core.
		signatureChecksPerSecond: num(env, 'SIGNATURE_CHECKS_PER_SECOND', '200', 1, 10_000),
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
		stateFile,
		// MODE=keeper keeps its daily gas budget here, apart from the API's state file.
		keeperStateFile,
		// In production a missing state file disables issuing, except on the first start (P4A-05).
		// NODE_ENV=production asks for it; main.ts also applies it on any public chain (R-08).
		production: env.NODE_ENV?.trim() === 'production',
		stateFileInit: yesNo(env, 'STATE_FILE_INIT'),
		keeperMs: num(env, 'KEEPER_INTERVAL_MS', '6000', 1000, 600_000),
		keeperMaxGas: BigInt(num(env, 'KEEPER_MAX_GAS', '700000000000', 1e9, 750e9)),
		// Tip on every keeper transaction, doubled per consecutive failed or blocked attempt on a
		// launch up to the maximum, so a griefer's 1-planck tip cannot order it behind (H-01).
		keeperTipPlanck: vara(env, 'KEEPER_TIP_VARA', '0.01', 0, 100),
		keeperMaxTipPlanck: vara(env, 'KEEPER_MAX_TIP_VARA', '1', 0, 1000),
		// The tip ceiling of a launch rises with what is at stake: up to this many basis points of
		// its pool VARA per message (10 = 0.1 %), never below KEEPER_MAX_TIP_VARA, and never more
		// than the launch's own budget has left (owner decision OD-7, re-check RCD-04).
		keeperTipCeilingBps: num(env, 'KEEPER_TIP_CEILING_BPS', '10', 0, 10_000),
		// One message never tips more than this share of the launch's daily budget (basis points;
		// 500 = 5 %), so a few outbid messages cannot spend the day's share (G3 N-1).
		keeperTipShareBps: num(env, 'KEEPER_TIP_SHARE_BPS', '500', 1, 10_000),
		// Blocks between Graduates for a launch over its share whose deposit the pair keeps
		// refusing: never held for the day, it goes on at the base tip at this pace (G3 N-1).
		keeperVetoPaceBlocks: num(env, 'KEEPER_VETO_PACE_BLOCKS', '10', 1, 28_800),
		// Own failures retried in the next block before exponential backoff starts.
		keeperFastRetries: num(env, 'KEEPER_FAST_RETRIES', '3', 0, 20),
		keeperDailyBudgetPlanck: vara(env, 'KEEPER_DAILY_BUDGET_VARA', '2000', 0.001, 1e9),
		// What the keeper may spend on one launch per UTC day; unset, a tenth of the daily budget.
		// A launch that spends its share is held (ALERT, /health red) while the others go on, and
		// still gets one Graduate at the base tip an hour; one whose deposit the pair keeps refusing
		// is not held (owner decision OD-7, re-check RCD-04, G3 N-1).
		keeperLaunchBudgetPlanck: env.KEEPER_LAUNCH_BUDGET_VARA?.trim()
			? vara(env, 'KEEPER_LAUNCH_BUDGET_VARA', '200', 0.001, 1e9)
			: undefined,
		// Launches the keeper reads per pass among those it drives; the ones with something to do
		// come first, the rest in rotation (re-check RCD-02).
		keeperHotPerTick: num(env, 'KEEPER_HOT_PER_TICK', '100', 1, 10_000),
		// A launch the keeper keeps sending for without any change of state or step for this many
		// blocks turns /health red (re-check RCD-04).
		keeperStallBlocks: num(env, 'KEEPER_STALL_BLOCKS', '100', 10, 1_000_000),
		// Code ids a RivrDEX pair may run for the keeper to approve and deposit into it; unset, the
		// reviewed mainnet pair on mainnet and no check elsewhere (C-02, plan 4.5).
		pairCodeIds: codeIds(env, 'PAIR_CODE_IDS'),
		// wVARA whose pause state and roles are watched; by default the launchpad's configured one (H-04).
		wvaraAddress: optionalHex(env, 'WVARA_ADDRESS'),
		// Who should hold wVARA's admin, minter, burner and pauser roles; roles it does not name are
		// compared with the keeper's first read (H-04, L1-04).
		wvaraExpectedRoles: m === 'api' ? undefined : parseExpectedRoles(env.WVARA_EXPECTED_ROLES),
		// Cloudflare Turnstile secret for POST /voucher (M-20); read by the API process only.
		// Unset in production disables issuing unless ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes.
		turnstileSecret: m === 'keeper' ? undefined : env.TURNSTILE_SECRET?.trim() || undefined,
		allowWithoutTurnstile: yesNo(env, 'ALLOW_VOUCHERS_WITHOUT_TURNSTILE'),
	}
}

export type Config = ReturnType<typeof loadConfig>

/** `//Alice`-style derivations and the well-known dev phrase: keys everybody has. */
export function isDevSeed(seed: string): boolean {
	return seed.startsWith('//') || seed.startsWith(DEV_PHRASE)
}

/**
 * Whether the production safeguards apply: a missing state file or a missing Turnstile secret
 * turns issuing off. NODE_ENV=production is one way to ask for them; any chain that is not a
 * throwaway dev chain is another, so a service started on a public chain without NODE_ENV (a
 * plain `pnpm start`, another image) does not quietly lose them (review 2026-12-04, R-08).
 */
export function isProduction(nodeEnvProduction: boolean, chainType: string, genesis: string): boolean {
	return nodeEnvProduction || !isDevChain(chainType, genesis)
}

/** Genesis hash of Vara mainnet: never a dev chain, whatever its node reports. */
export const VARA_MAINNET_GENESIS = '0xfe1b4c55fd4d668101126434206571a7838a8b6b93a6d1b95d607e78e6c53763'

/**
 * A throwaway chain, where dev seeds are the normal way to run. Decided by what the chain says
 * about itself (`system_chainType`: `gear --dev` is Development, a local testnet is Local, a
 * public network is Live) and by its genesis hash, never by how the node is reached: a mainnet
 * node on localhost or behind a tunnel is still mainnet (P4A-10).
 */
export function isDevChain(chainType: string, genesis: string): boolean {
	return (chainType === 'Development' || chainType === 'Local') && genesis.toLowerCase() !== VARA_MAINNET_GENESIS
}
