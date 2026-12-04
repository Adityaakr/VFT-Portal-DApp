// Build-time checks of the public program ids (audit P4C-14). They are compiled into the browser
// bundle, so a typo would otherwise ship: the Classic factory address was not checked at all.

export const PROGRAM_ID = /^0x[0-9a-fA-F]{64}$/

/**
 * Throws when NEXT_PUBLIC_CONTRACT_ADDRESS is set but is not 0x + 64 hex digits (Classic launches
 * pay 1 VARA to that program). Returns warnings for settings that only switch a feature off.
 */
export function checkPublicEnv(vars) {
	const factory = (vars.NEXT_PUBLIC_CONTRACT_ADDRESS ?? '').trim()
	if (factory && !PROGRAM_ID.test(factory)) {
		throw new Error(
			`NEXT_PUBLIC_CONTRACT_ADDRESS must be the Classic factory's program id, 0x followed by 64 hex digits (got ${JSON.stringify(factory.slice(0, 80))})`
		)
	}
	const warnings = []
	const launchpad = (vars.NEXT_PUBLIC_LAUNCHPAD_ADDRESS ?? '').trim()
	if (launchpad && !PROGRAM_ID.test(launchpad)) {
		warnings.push('NEXT_PUBLIC_LAUNCHPAD_ADDRESS is set but is not 0x + 64 hex digits: Curve Launch is off in this build.')
	}
	return warnings
}
