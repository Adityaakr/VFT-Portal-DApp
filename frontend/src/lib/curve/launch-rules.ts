/**
 * The launch metadata rules shared by the launchpad and the Classic factory
 * (contracts/launchpad/names/src/lib.rs: `name_ok`, `symbol_ok`, `skeleton`, `name_key`,
 * `is_reserved`, `check_link`, `description_ok`), ported one to one so the create forms refuse
 * what the chain would refuse before anything is signed (audit M-07, P2C-07, P5-08, P2C-11,
 * P2C-12, P3-11). Keep in step with that crate, lists in the same order.
 */

export type LaunchRuleError = 'BadName' | 'BadSymbol' | 'ReservedName' | 'BadLink' | 'LinkTooLong' | 'BadDescription'

const LOOK_ALIKE: Record<string, string> = {
	'0': 'o',
	'1': 'l',
	i: 'l',
	'2': 'z',
	'3': 'e',
	'4': 'a',
	'5': 's',
	'6': 'b',
	'7': 't',
	'8': 'b',
	'9': 'g',
}

/**
 * ASCII case folded, everything but letters and digits dropped, and the look-alike glyphs mapped
 * together (0/o, 1/l/i, 2/z, 3/e, 4/a, 5/s, 6/b, 7/t, 8/b, 9/g, rn/m, vv/w).
 */
export function skeleton(s: string): string {
	let out = ''
	for (const c of s) {
		if (!/^[A-Za-z0-9]$/.test(c)) continue
		const lower = c.toLowerCase()
		out += LOOK_ALIKE[lower] ?? lower
	}
	return out.replaceAll('rn', 'm').replaceAll('vv', 'w')
}

/** Words that do not make a name different (`Pepe`, `Pepe Official`, `The Real Pepe`, `PepeCoin`). */
export const FILLER_WORDS = ['official', 'real', 'the', 'token', 'coin', 'original'] as const
const FILLER = FILLER_WORDS.map(skeleton)

/**
 * Names and symbols nobody may launch, compared by skeleton: tickers and short names of the
 * platform, the chain, wrapped VARA, the DEX, the tokens bridged to Vara and the best-known assets ...
 */
export const RESERVED_EXACT = [
	'vara',
	'wvara',
	'gear',
	'rivr',
	'tkn',
	'usdt',
	'usdc',
	'wusdt',
	'wusdc',
	'dai',
	'btc',
	'wbtc',
	'eth',
	'weth',
	'dot',
	'ksm',
	'sol',
	'bnb',
	'xrp',
	'ada',
] as const
/** ... and brand names that may not appear anywhere in a name or symbol. */
export const RESERVED_ANYWHERE = [
	'tokenator',
	'varanetwork',
	'wrappedvara',
	'varabridge',
	'varaeth',
	'gearprotocol',
	'gearfoundation',
	'geartech',
	'supportersdao',
	'rivrdex',
	'tether',
	'usdcoin',
	'bitcoin',
	'ethereum',
	'polkadot',
	'kusama',
	'binance',
] as const

/** Uniqueness key of a name: what `name_taken` compares. */
export function nameKey(name: string): string {
	const words = name.split(/[^A-Za-z0-9]/u).filter((w) => w !== '' && !FILLER.includes(skeleton(w)))
	let key = skeleton(words.join(''))
	// Filler glued on as a suffix goes too, while three or more characters are left.
	for (;;) {
		const f = FILLER.find((f) => key.endsWith(f) && key.length >= f.length + 3)
		if (!f) break
		key = key.slice(0, key.length - f.length)
	}
	return key === '' ? skeleton(name) : key
}

/** Uniqueness key of a symbol: what `symbol_taken` compares. */
export const symbolKey = (symbol: string) => skeleton(symbol)

export function isReserved(key: string): boolean {
	return RESERVED_EXACT.some((r) => skeleton(r) === key) || RESERVED_ANYWHERE.some((r) => key.includes(skeleton(r)))
}

/** 1-64 Latin letters, digits, spaces and `. , ' & ! ? -`, starting with a letter or digit. */
export const nameOk = (name: string) => /^[A-Za-z0-9][A-Za-z0-9 .,'&!?-]{0,63}$/.test(name)

/** 1-16 Latin letters or digits. */
export const symbolOk = (symbol: string) => /^[A-Za-z0-9]{1,16}$/.test(symbol)

export const nameReserved = (name: string) => isReserved(nameKey(name))
export const symbolReserved = (symbol: string) => isReserved(symbolKey(symbol))

const MARKUP = `"'<>\\\``

/** `check_link`: an https link with a plain dotted host, or for the image also `ipfs://<cid>`. */
export function checkLink(link: string, image: boolean): 'BadLink' | 'LinkTooLong' | null {
	if (new TextEncoder().encode(link).length > 256) return 'LinkTooLong'
	for (const c of link) {
		const code = c.codePointAt(0)!
		if (code < 0x21 || code > 0x7e || MARKUP.includes(c)) return 'BadLink'
	}
	if (image && link.startsWith('ipfs://')) return /^[A-Za-z0-9]{32,128}$/.test(link.slice(7)) ? null : 'BadLink'
	if (!link.startsWith('https://')) return 'BadLink'
	const rest = link.slice('https://'.length)
	const end = rest.search(/[/?#]/)
	const host = end === -1 ? rest : rest.slice(0, end)
	const hostOk =
		host.includes('.') &&
		/^[A-Za-z0-9.-]+$/.test(host) &&
		host.split('.').every((label) => label !== '' && !label.startsWith('-') && !label.endsWith('-'))
	return hostOk ? null : 'BadLink'
}

const inRange = (c: number, lo: number, hi: number) => c >= lo && c <= hi

/** Control (but not `\n`), format, invisible, bidi, tag and blank characters. */
function bannedInDescription(c: number): boolean {
	if ((c <= 0x1f && c !== 0x0a) || inRange(c, 0x7f, 0x9f)) return true
	return (
		[0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xfeff, 0xffa0].includes(c) ||
		inRange(c, 0x180b, 0x180f) ||
		inRange(c, 0x200b, 0x200f) ||
		inRange(c, 0x2028, 0x202e) ||
		inRange(c, 0x2060, 0x206f) ||
		inRange(c, 0xfe00, 0xfe0f) ||
		inRange(c, 0xfff0, 0xfffb) ||
		inRange(c, 0xe0000, 0xe0fff)
	)
}

const isCombining = (c: number) =>
	inRange(c, 0x0300, 0x036f) || inRange(c, 0x1ab0, 0x1aff) || inRange(c, 0x1dc0, 0x1dff) || inRange(c, 0x20d0, 0x20ff) || inRange(c, 0xfe20, 0xfe2f)

/** Rust's `str::lines().count()`: a final `\n` does not start another line. */
export const lineCount = (text: string) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0))

/** `description_ok`: at most 500 characters and 20 lines; line breaks allowed, invisible characters not. */
export function descriptionOk(text: string): boolean {
	let stacked = 0
	let chars = 0
	for (const ch of text) {
		const c = ch.codePointAt(0)!
		if (bannedInDescription(c)) return false
		stacked = isCombining(c) ? stacked + 1 : 0
		if (stacked > 2) return false
		chars += 1
	}
	return chars <= 500 && lineCount(text) <= 20
}

export type LaunchMetaInput = {
	name: string
	symbol: string
	description: string
	image: string
	website?: string | null
	telegram?: string | null
	twitter?: string | null
	discord?: string | null
	tokenomics?: string | null
}

/** The error the launchpad would panic with for `meta`, checked in the contract's order; null when it passes. */
export function launchMetaError(meta: LaunchMetaInput): LaunchRuleError | null {
	if (!nameOk(meta.name)) return 'BadName'
	if (!symbolOk(meta.symbol)) return 'BadSymbol'
	if (nameReserved(meta.name) || symbolReserved(meta.symbol)) return 'ReservedName'
	const image = checkLink(meta.image, true)
	if (image) return image
	for (const link of [meta.website, meta.telegram, meta.twitter, meta.discord, meta.tokenomics]) {
		if (link == null) continue
		const err = checkLink(link, false)
		if (err) return err
	}
	if (!descriptionOk(meta.description)) return 'BadDescription'
	return null
}
