/**
 * Classic token code this site vouches for (audit re-check RCF-08). A Classic token's roles are
 * read from the token program itself; a program with other code can answer anything, and the
 * Classic factory's admin can change the code of later tokens at once. So "no role holder, the
 * supply can no longer change" is printed only for a program whose code id, read from the chain,
 * is on the published list: NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS, comma-separated code ids (the
 * `# code id` lines of the release's wasm-hashes.txt, and the code id of the old factories'
 * token). Unset, the site vouches for none. docs/OPERATIONS.md section 5 says what to set.
 */

const CODE_ID = /^0x[0-9a-f]{64}$/

/** Throws on anything that is not a code id (env-check.mjs refuses to build with one). */
export function classicTokenCodeIds(value: string | undefined): `0x${string}`[] {
	const ids = (value ?? '')
		.split(',')
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean)
	for (const id of ids) {
		if (!CODE_ID.test(id)) {
			throw new Error(
				`NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS must list code ids, 0x followed by 64 hex digits (got ${JSON.stringify(id.slice(0, 80))})`
			)
		}
	}
	return [...new Set(ids)] as `0x${string}`[]
}

export const NO_ROLE_HOLDER =
	'No account holds a mint, burn or admin role on this token: its supply and details can no longer be changed.'

export const READING_CODE = 'Reading the token’s code from the chain…'

const short = (id: string) => `${id.slice(0, 10)}…${id.slice(-6)}`

/** What a Classic page may say when the token program reports no role holder. */
export function noRoleHolderStatement(codeId: string | null | undefined, published: readonly string[]): string {
	if (codeId === undefined) return READING_CODE
	if (codeId && published.includes(codeId.toLowerCase())) return NO_ROLE_HOLDER
	const which = codeId ? `its code (code id ${short(codeId.toLowerCase())}) is not` : 'its code could not be read, so it is not known to be'
	return `The token program reports no mint, burn or admin role holder, but ${which} one of the Classic token codes this site checks. A program with other code can report anything: do not rely on its supply or details staying as they are.`
}
