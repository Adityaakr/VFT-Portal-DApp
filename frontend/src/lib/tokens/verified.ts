/**
 * Owners' decision OD-8 (b), re-check RCC-02: the launchpad and the Classic factory keep separate
 * name registries, and the name rules only stop look-alikes within one of them, so a name on this
 * site proves nothing about who made the token. The page says so, and tokens the operators have
 * checked are listed in NEXT_PUBLIC_VERIFIED_TOKENS and marked.
 */

const PROGRAM_ID = /^0x[0-9a-f]{64}$/

/**
 * NEXT_PUBLIC_VERIFIED_TOKENS: comma-separated token program ids. Unset or empty means none.
 * Throws on anything that is not a program id (env-check.mjs refuses to build with one).
 */
export function verifiedTokens(value: string | undefined): ReadonlySet<string> {
	const ids = (value ?? '')
		.split(',')
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean)
	for (const id of ids) {
		if (!PROGRAM_ID.test(id)) {
			throw new Error(`NEXT_PUBLIC_VERIFIED_TOKENS must list token program ids, 0x followed by 64 hex digits (got ${JSON.stringify(id.slice(0, 80))})`)
		}
	}
	return new Set(ids)
}

export const VERIFIED_TOKENS = verifiedTokens(process.env.NEXT_PUBLIC_VERIFIED_TOKENS)

export const isVerifiedToken = (id: string, list: ReadonlySet<string> = VERIFIED_TOKENS) => list.has(id.toLowerCase())

/** Shown on every token that is not on the verified list. */
export const NAMES_NOT_VERIFIED_NOTICE =
	'Token names and symbols are chosen by whoever creates the token and are not verified. Another token, on Curve Launch or Classic, may use a similar name. Check the token address before you buy or send.'

/** The badge's tooltip. */
export const VERIFIED_TOKEN_NOTE = 'On the list of tokens the Tokenator team has checked. Always compare the token address.'
