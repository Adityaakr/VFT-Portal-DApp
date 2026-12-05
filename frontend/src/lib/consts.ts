import { HexString } from '@gear-js/api'
import { deployEnv, stagingProblems } from '../../env-check.mjs'
import { legacyFactories } from './classic/legacy'
import { classicTokenCodeIds } from './classic/code-ids'

/**
 * `production`, `staging` or `development` (NEXT_PUBLIC_DEPLOY_ENV; env-check.mjs refuses a bad
 * value at build time). Every value below is read as a literal `process.env.NEXT_PUBLIC_*`, so it
 * is the one inlined into the bundle.
 */
export const DEPLOY_ENV = deployEnv({
	NEXT_PUBLIC_DEPLOY_ENV: process.env.NEXT_PUBLIC_DEPLOY_ENV,
	NODE_ENV: process.env.NODE_ENV,
})

// A staging bundle never runs on a production fallback below or against a production service
// (audit L1-06). next.config.mjs already refuses to build such a configuration; this is the same
// check where the values are used.
if (DEPLOY_ENV === 'staging') {
	const problems = stagingProblems({
		NEXT_PUBLIC_EXPLORER: process.env.NEXT_PUBLIC_EXPLORER,
		NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS: process.env.NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS,
		NEXT_PUBLIC_VOUCHER_API: process.env.NEXT_PUBLIC_VOUCHER_API,
		NEXT_PUBLIC_LAUNCHPAD_ADDRESS: process.env.NEXT_PUBLIC_LAUNCHPAD_ADDRESS,
		NEXT_PUBLIC_CONTRACT_ADDRESS: process.env.NEXT_PUBLIC_CONTRACT_ADDRESS,
	})
	if (problems.length) throw new Error(`Staging build misconfigured: ${problems.join('; ')}`)
}

const publicEnv = (value: string | undefined, fallback: string) =>
	value && value.trim() ? value : fallback

export const ADDRESS = {
	NODE: publicEnv(
		process.env.NEXT_PUBLIC_NODE_ADDRESS,
		'wss://rpc.vara.network',
	),
	IPFS_UPLOAD: publicEnv(
		process.env.NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS,
		'https://pinata-proxy.tokenator.club/files/upload',
	),
	IPFS_GETAWAY: publicEnv(
		process.env.NEXT_PUBLIC_IPFS_GETAWAY,
		'https://sapphire-advisory-bird-981.mypinata.cloud/ipfs',
	),
}

/** A program id from the environment: the fallback when unset, and never a malformed value (P4C-14). */
export function programIdFromEnv(name: string, value: string | undefined, fallback: HexString): HexString {
	const v = (value ?? '').trim()
	if (!v) return fallback
	if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${name} must be 0x followed by 64 hex digits`)
	return v.toLowerCase() as HexString
}

export const CONTRACT_ADDRESS = {
	/** The Classic factory; next.config.mjs (env-check.mjs) refuses to build with a malformed one. */
	ADDRESS: programIdFromEnv(
		'NEXT_PUBLIC_CONTRACT_ADDRESS',
		process.env.NEXT_PUBLIC_CONTRACT_ADDRESS,
		'0x729fa6dda815fd49bb4cae215a9904edd3c4d941ed51448eeca94ef2f69fd6a3',
	),
}

export const CLASSIC = {
	/** The old Classic factories (NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES; default factory B): their tokens keep the TransferToUsers bug. */
	LEGACY_FACTORIES: legacyFactories(process.env.NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES),
	/** Classic token code ids this site vouches for (NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS; default none, re-check RCF-08). */
	TOKEN_CODE_IDS: classicTokenCodeIds(process.env.NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS),
}

export const EXPLORER = {
	BACK: publicEnv(
		process.env.NEXT_PUBLIC_EXPLORER,
		'https://explorer.tokenator.club/graphql',
	),
}

/** The launchpad address, normalised. Anything that is not 0x + 64 hex digits counts as unset. */
const launchpadAddress = (process.env.NEXT_PUBLIC_LAUNCHPAD_ADDRESS ?? '').trim().toLowerCase()

/** True when this build points at a launchpad; every Curve Launch surface is gated on it. */
export const CURVE_ENABLED = /^0x[0-9a-f]{64}$/.test(launchpadAddress)

export const LAUNCHPAD = {
	ADDRESS: (CURVE_ENABLED ? launchpadAddress : '') as HexString,
	VOUCHER_API: publicEnv(process.env.NEXT_PUBLIC_VOUCHER_API, '').trim().replace(/\/+$/, ''),
	RIVRDEX_APP: publicEnv(
		process.env.NEXT_PUBLIC_RIVRDEX_APP,
		'https://app.rivrdex.io',
	),
}

/** Cloudflare Turnstile site key for image uploads and gas-sponsorship requests. Empty means the widget is never loaded. */
export const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? '').trim()

export const CURVE = {
	VARA_DECIMALS: 12,
	/** Display fallback only; trades use `token_decimals` from the launchpad's on-chain config. */
	TOKEN_DECIMALS: 18,
	/** Blocks a trade stays valid after signing (~3 s blocks). */
	DEADLINE_BLOCKS: 60,
	QUOTE_POLL_MS: 3000,
	/** Keep this much VARA aside for the existential deposit and gas. */
	KEEP_VARA: BigInt(2) * BigInt(10) ** BigInt(12),
	/** Price impact above which a trade needs an explicit confirmation tick. */
	IMPACT_CONFIRM_BPS: 1500,
}
