/**
 * The launch metadata rules shared by the launchpad, the Classic factory and the token's setters
 * (contracts/launchpad/names/src/lib.rs: `name_ok`, `symbol_ok`, `skeleton`, `unique_skeleton`,
 * `name_key`, `name_reserved`, `symbol_reserved`, `check_link_as`, `description_ok`), ported one
 * to one so the create forms refuse what the chain would refuse before anything is signed (audit
 * M-07, P2C-07, P5-08, P2C-11, P2C-12, P3-11; re-check RCC-01 to RCC-05). Keep in step with that
 * crate, lists in the same order. `test/launch-rules.test.ts` runs the crate's parity corpus.
 */

export type LaunchRuleError = 'BadName' | 'BadSymbol' | 'ReservedName' | 'BadLink' | 'LinkTooLong' | 'BadDescription'

const LOOK_ALIKE: Record<string, string> = {
	'0': 'o',
	'1': 'l',
	i: 'l',
	'2': 'z',
	'3': 'e',
	'4': 'a',
	'6': 'b',
	'7': 't',
	'8': 'b',
	'9': 'g',
}

function fold(s: string, foldMore: boolean): string {
	let out = ''
	for (const c of s) {
		if (!/^[A-Za-z0-9]$/.test(c)) continue
		const lower = c.toLowerCase()
		out += foldMore && lower === '5' ? 's' : (LOOK_ALIKE[lower] ?? lower)
	}
	return foldMore ? out.replaceAll('rn', 'm').replaceAll('vv', 'w') : out
}

/**
 * Skeleton for the reserved check: ASCII case folded, everything but letters and digits dropped,
 * and every look-alike mapped together (0/o, 1/l/i, 2/z, 3/e, 4/a, 5/s, 6/b, 7/t, 8/b, 9/g,
 * rn/m, vv/w).
 */
export const skeleton = (s: string) => fold(s, true)

/** Skeleton for uniqueness keys: as `skeleton`, but 5/s, rn/m and vv/w stay apart (RCC-03). */
export const uniqueSkeleton = (s: string) => fold(s, false)

/** Words that do not make a name different (`Pepe`, `Pepe Official`, `The Real Pepe`, `Pepe Token`). */
export const FILLER_WORDS = ['official', 'real', 'the', 'token', 'coin', 'original'] as const
/** Filler words also stripped when glued on as a suffix (`PepeCoin`); not `the` or `real` (RCC-03). */
export const FILLER_SUFFIXES = ['coin', 'token', 'official', 'original'] as const
/** Brands refused anywhere inside a word, and as consecutive whole words of a name (RCC-01, RCC-02). */
export const RESERVED_BRANDS = [
	'vara', 'wvara', 'usdt', 'usdc', 'wusdt', 'wusdc', 'wbtc', 'weth', 'rivr', 'tokenator', 'usdcoin',
	'tether', 'bitcoin', 'ethereum', 'polkadot', 'kusama', 'binance', 'solana', 'cardano', 'ripple',
	'gearprotocol', 'gearfoundation', 'geartech', 'supportersdao',
] as const
/** Brands matched inside one word only (`Polka Dot` is an ordinary phrase). */
export const WORD_ONLY_BRANDS = ['polkadot'] as const
/** Short tickers: refused as a symbol, and with an affix or a version number. */
export const RESERVED_TICKERS = ['gear', 'dot', 'sol', 'ada', 'tkn', 'dai', 'btc', 'eth', 'ksm', 'bnb', 'xrp'] as const
/** The tickers that are ordinary words, fine as a name on their own. */
export const WORD_TICKERS = ['gear', 'dot', 'sol', 'ada'] as const
/** What turns a ticker into an impersonation, glued on (`xDOT`) or as the next word (`Wrapped BTC`). */
export const TICKER_AFFIXES = ['x', 'w', 'st', 'real', 'official', 'classic', 'wrapped', 'bridged', 'staked', 'original', 'token', 'coin'] as const

const FILLER = FILLER_WORDS.map(uniqueSkeleton)
const FILLER_SUFFIX = FILLER_SUFFIXES.map(uniqueSkeleton)
const BRANDS = RESERVED_BRANDS.map(skeleton)
const WORD_ONLY = WORD_ONLY_BRANDS.map(skeleton)
const TICKERS = RESERVED_TICKERS.map(skeleton)
const WORD_TICKER = WORD_TICKERS.map(skeleton)
const AFFIXES = TICKER_AFFIXES.map(skeleton)

const words = (s: string) => s.split(/[^A-Za-z0-9]/u).filter((w) => w !== '')

/** Uniqueness key of a name: what `name_taken` compares. */
export function nameKey(name: string): string {
	let key = ''
	for (const word of words(name)) {
		const folded = uniqueSkeleton(word)
		if (!FILLER.includes(folded)) key += folded
	}
	// Filler glued on as a suffix goes too, while three or more characters are left.
	for (;;) {
		const f = FILLER_SUFFIX.find((f) => key.endsWith(f) && key.length >= f.length + 3)
		if (!f) break
		key = key.slice(0, key.length - f.length)
	}
	return key === '' ? uniqueSkeleton(name) : key
}

/** Uniqueness key of a symbol: what `symbol_taken` compares. */
export const symbolKey = (symbol: string) => uniqueSkeleton(symbol)

/** A word that is a ticker with an affix glued on, or with a version number (`xDOT`, `ETH2`). */
function tickerWithAffix(raw: string, folded: string, ticker: string): boolean {
	if (AFFIXES.some((a) => folded === a + ticker || folded === ticker + a)) return true
	const stem = raw.replace(/[0-9]+$/u, '')
	return stem.length < raw.length && stem !== '' && skeleton(stem) === ticker
}

/** Whether a run of consecutive whole words spells `brand`. */
function wordsSpell(ws: string[], brand: string): boolean {
	for (let start = 0; start < ws.length; start++) {
		let rest = brand
		for (let i = start; i < ws.length; i++) {
			if (!rest.startsWith(ws[i])) break
			rest = rest.slice(ws[i].length)
			if (rest === '') return true
		}
	}
	return false
}

/** `name_reserved`: a brand, a ticker with an affix, or a ticker that is not an ordinary word. */
export function nameReserved(name: string): boolean {
	const raw = words(name)
	const folded = raw.map(skeleton)
	const cored = folded.filter((w) => !FILLER.includes(w))
	for (const brand of BRANDS) {
		if (folded.some((w) => w.includes(brand))) return true
		if (!WORD_ONLY.includes(brand) && (wordsSpell(folded, brand) || wordsSpell(cored, brand))) return true
	}
	const isAffix = (j: number) => j >= 0 && j < folded.length && AFFIXES.includes(folded[j])
	for (let i = 0; i < folded.length; i++) {
		for (const ticker of TICKERS) {
			if (tickerWithAffix(raw[i], folded[i], ticker)) return true
			if (folded[i] === ticker && (!WORD_TICKER.includes(ticker) || isAffix(i - 1) || isAffix(i + 1))) return true
		}
	}
	return false
}

/** `symbol_reserved`: contains a brand, is a ticker, or is a ticker with an affix or version. */
export function symbolReserved(symbol: string): boolean {
	const s = skeleton(symbol)
	return BRANDS.some((b) => s.includes(b)) || TICKERS.some((t) => s === t || tickerWithAffix(symbol, s, t))
}

/** 1-64 Latin letters, digits, spaces and `. , ' & ! ? -`, starting with a letter or digit. */
export const nameOk = (name: string) => /^[A-Za-z0-9][A-Za-z0-9 .,'&!?-]{0,63}$/.test(name)

/** 1-16 Latin letters or digits. */
export const symbolOk = (symbol: string) => /^[A-Za-z0-9]{1,16}$/.test(symbol)

const MARKUP = `"'<>\\\``

/** Which link of a token's metadata a URL is (`LinkKind`). */
export type LinkKind = 'image' | 'website' | 'telegram' | 'twitter' | 'discord' | 'tokenomics'

export const TELEGRAM_HOSTS = ['t.me', 'telegram.me', 'telegram.org', 'www.telegram.org'] as const
export const TWITTER_HOSTS = ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'mobile.x.com'] as const

/**
 * `check_link_as`: `https://` and a plain host name (no user part, no IP literal, no punycode
 * label), printable ASCII without quotes, angle brackets, backslashes or backticks. The image may
 * also be `ipfs://<cid>`; the Telegram and X links must use their own hosts (RCC-05).
 */
export function checkLinkAs(link: string, kind: LinkKind): 'BadLink' | 'LinkTooLong' | null {
	if (new TextEncoder().encode(link).length > 256) return 'LinkTooLong'
	for (const c of link) {
		const code = c.codePointAt(0)!
		if (code < 0x21 || code > 0x7e || MARKUP.includes(c)) return 'BadLink'
	}
	if (kind === 'image' && link.startsWith('ipfs://')) return /^[A-Za-z0-9]{32,128}$/.test(link.slice(7)) ? null : 'BadLink'
	if (!link.startsWith('https://')) return 'BadLink'
	const rest = link.slice('https://'.length)
	const end = rest.search(/[/?#]/)
	const host = end === -1 ? rest : rest.slice(0, end)
	const labels = host.split('.')
	const tld = labels[labels.length - 1]
	const hostOk =
		host.includes('.') &&
		/^[A-Za-z0-9.-]+$/.test(host) &&
		labels.every((l) => l !== '' && !l.startsWith('-') && !l.endsWith('-') && !l.toLowerCase().startsWith('xn--')) &&
		tld.length >= 2 &&
		/^[A-Za-z]/.test(tld)
	if (!hostOk) return 'BadLink'
	const allowed: readonly string[] | null = kind === 'telegram' ? TELEGRAM_HOSTS : kind === 'twitter' ? TWITTER_HOSTS : null
	return allowed === null || allowed.includes(host.toLowerCase()) ? null : 'BadLink'
}

/** `check_link`: the image rules, or those of a website. */
export const checkLink = (link: string, image: boolean) => checkLinkAs(link, image ? 'image' : 'website')

const inRange = (c: number, lo: number, hi: number) => c >= lo && c <= hi

/** Control (but not `\n`), format, invisible, bidi, tag and blank characters. */
function bannedInDescription(c: number): boolean {
	if ((c <= 0x1f && c !== 0x0a) || inRange(c, 0x7f, 0x9f)) return true
	return (
		[0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xfeff, 0xffa0].includes(c) ||
		inRange(c, 0x180b, 0x180f) ||
		c === 0x200b ||
		c === 0x200e ||
		c === 0x200f ||
		inRange(c, 0x2028, 0x202e) ||
		inRange(c, 0x2060, 0x206f) ||
		inRange(c, 0xfe00, 0xfe0e) ||
		inRange(c, 0xfff0, 0xfffb) ||
		inRange(c, 0xe0000, 0xe0fff)
	)
}

const isCombining = (c: number) =>
	inRange(c, 0x0300, 0x036f) || inRange(c, 0x1ab0, 0x1aff) || inRange(c, 0x1dc0, 0x1dff) || inRange(c, 0x20d0, 0x20ff) || inRange(c, 0xfe20, 0xfe2f)

/** Rust's `str::lines().count()`: a final `\n` does not start another line. */
export const lineCount = (text: string) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0))

/** ZWNJ, ZWJ and the emoji selector VS16, which emoji and some scripts need (RCC-04). */
const isJoiner = (c: number) => c === 0x200c || c === 0x200d || c === 0xfe0f

/** Rust's `char::is_whitespace` (Unicode White_Space). */
const isWhitespace = (c: number) =>
	inRange(c, 0x09, 0x0d) ||
	c === 0x20 ||
	c === 0x85 ||
	c === 0xa0 ||
	c === 0x1680 ||
	inRange(c, 0x2000, 0x200a) ||
	c === 0x2028 ||
	c === 0x2029 ||
	c === 0x202f ||
	c === 0x205f ||
	c === 0x3000

/**
 * `description_ok`: at most 500 characters and 20 lines; line breaks allowed, invisible characters
 * not. ZWNJ, ZWJ and VS16 are allowed after a visible character, at most two in a row.
 */
export function descriptionOk(text: string): boolean {
	let stacked = 0
	let joined = 0
	let afterVisible = false
	let chars = 0
	for (const ch of text) {
		const c = ch.codePointAt(0)!
		chars += 1
		if (bannedInDescription(c)) return false
		if (isJoiner(c)) {
			joined += 1
			if (!afterVisible || joined > 2) return false
			continue
		}
		joined = 0
		afterVisible = !isWhitespace(c)
		stacked = isCombining(c) ? stacked + 1 : 0
		if (stacked > 2) return false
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
	const image = checkLinkAs(meta.image, 'image')
	if (image) return image
	const links: [string | null | undefined, LinkKind][] = [
		[meta.website, 'website'],
		[meta.telegram, 'telegram'],
		[meta.twitter, 'twitter'],
		[meta.discord, 'discord'],
		[meta.tokenomics, 'tokenomics'],
	]
	for (const [link, kind] of links) {
		if (link == null) continue
		const err = checkLinkAs(link, kind)
		if (err) return err
	}
	if (!descriptionOk(meta.description)) return 'BadDescription'
	return null
}
