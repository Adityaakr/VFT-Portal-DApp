// Build-time checks of the public settings (audit P4C-14, L1-06). They are compiled into the
// browser bundle, so a typo would otherwise ship: the Classic factory address was not checked at
// all, and a staging build could quietly fall back to the production services.

export const PROGRAM_ID = /^0x[0-9a-fA-F]{64}$/

/** What a build is for: NEXT_PUBLIC_DEPLOY_ENV. */
export const DEPLOY_ENVS = ['production', 'staging', 'development']

/** Hosts of the production frontend and services (docs/staging.md section 1). A staging build may not use them. */
export const PRODUCTION_HOSTS = [
	'tokenator.club',
	'www.tokenator.club',
	'explorer.tokenator.club',
	'pinata-proxy.tokenator.club',
	'explorer-production-ecd5.up.railway.app',
	'pinata-proxy-production.up.railway.app',
]

/** Production program ids the code knows: the live Classic factory B (the fallback in src/lib/consts.ts). */
export const PRODUCTION_PROGRAM_IDS = ['0x729fa6dda815fd49bb4cae215a9904edd3c4d941ed51448eeca94ef2f69fd6a3']

/** Service URLs a staging build must set itself: unset, src/lib/consts.ts would use the production ones. */
export const STAGING_SERVICE_URLS = ['NEXT_PUBLIC_EXPLORER', 'NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS', 'NEXT_PUBLIC_VOUCHER_API']
/** Program ids a staging build must set itself, to its own (non-production) programs. */
export const STAGING_PROGRAMS = ['NEXT_PUBLIC_LAUNCHPAD_ADDRESS', 'NEXT_PUBLIC_CONTRACT_ADDRESS']

const csv = (value) =>
	(value ?? '')
		.split(',')
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean)

/**
 * The build's deploy environment, from NEXT_PUBLIC_DEPLOY_ENV (`production`, `staging` or
 * `development`; anything else is an error). Unset, it is `development` under `next dev` and
 * `production` for other builds (today's behaviour: the local checks and the Docker image need no
 * new setting), except on Vercel (VERCEL=1), where it must be set, so a staging project that
 * forgot it cannot build as production and fall back to the production services (audit L1-06).
 */
export function deployEnv(vars) {
	const raw = (vars.NEXT_PUBLIC_DEPLOY_ENV ?? '').trim()
	if (raw) {
		if (!DEPLOY_ENVS.includes(raw)) {
			throw new Error(`NEXT_PUBLIC_DEPLOY_ENV must be one of ${DEPLOY_ENVS.join(', ')} (got ${JSON.stringify(raw.slice(0, 40))})`)
		}
		return raw
	}
	if (vars.NODE_ENV === 'development') return 'development'
	if (vars.VERCEL === '1') {
		throw new Error('NEXT_PUBLIC_DEPLOY_ENV is not set: on Vercel each project must say whether it is production or staging')
	}
	return 'production'
}

/**
 * Why `vars` are not a staging configuration; [] when they are. Every service URL and program id
 * must be set (so no production fallback is used), service URLs must be https and none may be a
 * production host or program. Build-time PRODUCTION_HOSTS and PRODUCTION_PROGRAM_IDS
 * (comma-separated) add to the lists above, e.g. the production launchpad once it exists.
 */
export function stagingProblems(vars) {
	const problems = []
	const hosts = [...PRODUCTION_HOSTS, ...csv(vars.PRODUCTION_HOSTS)]
	const ids = [...PRODUCTION_PROGRAM_IDS, ...csv(vars.PRODUCTION_PROGRAM_IDS)]
	for (const name of STAGING_SERVICE_URLS) {
		const value = (vars[name] ?? '').trim()
		if (!value) {
			problems.push(`${name} is not set (a staging build never falls back to the production service)`)
			continue
		}
		let url
		try {
			url = new URL(value)
		} catch {
			problems.push(`${name} is not a URL`)
			continue
		}
		const host = url.hostname.toLowerCase().replace(/\.$/, '')
		if (url.protocol !== 'https:') problems.push(`${name} must be an https URL`)
		else if (hosts.includes(host)) problems.push(`${name} points at the production host ${host}`)
	}
	for (const name of STAGING_PROGRAMS) {
		const value = (vars[name] ?? '').trim().toLowerCase()
		if (!value) problems.push(`${name} is not set (a staging build never falls back to a production program)`)
		else if (!PROGRAM_ID.test(value)) problems.push(`${name} is not 0x followed by 64 hex digits`)
		else if (ids.includes(value)) problems.push(`${name} is a production program`)
	}
	return problems
}

/**
 * Throws when NEXT_PUBLIC_CONTRACT_ADDRESS is set but is not 0x + 64 hex digits (Classic launches
 * pay 1 VARA to that program), when NEXT_PUBLIC_DEPLOY_ENV is invalid (or unset on Vercel), and
 * when a staging build is not fully pointed at non-production services. Returns warnings for
 * settings that only switch a feature off.
 */
export function checkPublicEnv(vars) {
	const factory = (vars.NEXT_PUBLIC_CONTRACT_ADDRESS ?? '').trim()
	if (factory && !PROGRAM_ID.test(factory)) {
		throw new Error(
			`NEXT_PUBLIC_CONTRACT_ADDRESS must be the Classic factory's program id, 0x followed by 64 hex digits (got ${JSON.stringify(factory.slice(0, 80))})`
		)
	}
	for (const id of csv(vars.NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES)) {
		if (!PROGRAM_ID.test(id)) {
			throw new Error(
				`NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES must list Classic factory program ids, 0x followed by 64 hex digits, separated by commas (got ${JSON.stringify(id.slice(0, 80))})`
			)
		}
	}
	for (const id of csv(vars.NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS)) {
		if (!PROGRAM_ID.test(id)) {
			throw new Error(
				`NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS must list code ids, 0x followed by 64 hex digits, separated by commas (got ${JSON.stringify(id.slice(0, 80))})`
			)
		}
	}
	if (deployEnv(vars) === 'staging') {
		const problems = stagingProblems(vars)
		if (problems.length) throw new Error(`NEXT_PUBLIC_DEPLOY_ENV is staging, but:\n- ${problems.join('\n- ')}`)
	}
	for (const id of csv(vars.NEXT_PUBLIC_VERIFIED_TOKENS)) {
		if (!PROGRAM_ID.test(id)) {
			throw new Error(
				`NEXT_PUBLIC_VERIFIED_TOKENS must list token program ids, 0x followed by 64 hex digits, separated by commas (got ${JSON.stringify(id.slice(0, 80))})`
			)
		}
	}
	const warnings = []
	const launchpad = (vars.NEXT_PUBLIC_LAUNCHPAD_ADDRESS ?? '').trim()
	if (launchpad && !PROGRAM_ID.test(launchpad)) {
		warnings.push('NEXT_PUBLIC_LAUNCHPAD_ADDRESS is set but is not 0x + 64 hex digits: Curve Launch is off in this build.')
	}
	return warnings
}
