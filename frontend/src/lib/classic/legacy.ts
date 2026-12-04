/**
 * Classic tokens made by the old Classic factories (audit M-12, P3-10, P3-11). The owners deploy
 * a new Classic factory (fixed `TransferToUsers`, refund on error, look-alike name matching) and
 * point NEXT_PUBLIC_CONTRACT_ADDRESS at it; tokens the old factories made cannot be patched and
 * keep their bug, so their pages say so and the send form guards against it.
 *
 * Which factory made a token is read from the factories' own `IdToAddress` lists: the indexer
 * keeps one factory row per database, so its `Coin.factory` cannot tell.
 */

/** Factory B, the live Classic factory before the new one (the fallback in src/lib/consts.ts). */
export const CLASSIC_FACTORY_B = '0x729fa6dda815fd49bb4cae215a9904edd3c4d941ed51448eeca94ef2f69fd6a3'

const PROGRAM_ID = /^0x[0-9a-f]{64}$/

/**
 * NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES: comma-separated program ids of the old Classic factories.
 * Unset or empty means factory B. Throws on anything that is not a program id (env-check.mjs
 * refuses to build with one).
 */
export function legacyFactories(value: string | undefined): `0x${string}`[] {
	const ids = (value ?? '')
		.split(',')
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean)
	if (ids.length === 0) return [CLASSIC_FACTORY_B]
	for (const id of ids) {
		if (!PROGRAM_ID.test(id)) {
			throw new Error(`NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES must list program ids, 0x followed by 64 hex digits (got ${JSON.stringify(id.slice(0, 80))})`)
		}
	}
	return [...new Set(ids)] as `0x${string}`[]
}

/** `legacy`: an old factory lists it. `current`: only a factory that is not legacy lists it. `unknown`: none does, or a list could not be read. */
export type ClassicOrigin = 'legacy' | 'current' | 'unknown'

export function classicOrigin(
	token: string,
	lists: { factory: string; tokens: readonly string[] | undefined }[],
	legacy: readonly string[]
): ClassicOrigin {
	const t = token.toLowerCase()
	const isLegacy = (factory: string) => legacy.includes(factory.toLowerCase())
	const listsToken = (l: { tokens: readonly string[] | undefined }) => !!l.tokens?.some((x) => x.toLowerCase() === t)
	if (lists.some((l) => isLegacy(l.factory) && listsToken(l))) return 'legacy'
	if (lists.some((l) => !isLegacy(l.factory) && listsToken(l))) return 'current'
	return 'unknown'
}

/** On the page of a token an old factory made. */
export const LEGACY_CLASSIC_NOTICE =
	'This token was created by the old Classic factory. Its send-to-many function (TransferToUsers) has a bug: if the sender lists its own address among the recipients, the sender’s own share is destroyed instead of kept. This site refuses such a list; other tools may not.'

/** When the factory that made a Classic token could not be confirmed. */
export const UNKNOWN_CLASSIC_ORIGIN_NOTICE =
	'This site could not confirm which Classic factory created this token. Tokens from the old Classic factory have a send-to-many bug: a sender that lists its own address among the recipients loses its own share. Never include your own address when sending to several users.'

/** The send form's refusal (for every Classic token: sending to yourself in a list is never needed). */
export const SELF_IN_RECIPIENTS =
	'Remove your own address from the recipients. On tokens from the old Classic factory, listing yourself destroys your own share.'

/** Whether `sender` is among `recipients` (hex public keys, compared case-insensitively). */
export const includesSender = (sender: string | undefined, recipients: readonly string[]) =>
	!!sender && recipients.some((r) => r.toLowerCase() === sender.toLowerCase())
