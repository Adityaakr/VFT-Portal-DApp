/**
 * The launch metadata rules shared by the launchpad, the Classic factory and the token itself
 * (contracts/launchpad/names/src/lib.rs: `name_ok`, `symbol_ok`, `skeleton`, `unique_skeleton`,
 * `name_key`, `symbol_key`, `name_reserved`, `symbol_reserved`, `check_link_as`, `description_ok`),
 * ported one to one so the create forms refuse what the chain would refuse before anything is
 * signed (audit M-07, P2C-07, P5-08, P2C-11, P2C-12, P3-11; re-check RCC-01 to RCC-05; G3-C-01,
 * G3-C-02). Keep in step with that crate, lists in the same order. `test/launch-rules.test.ts`
 * runs the crate's parity corpus.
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

/** `fold_letters`: ASCII case folded, everything but letters and digits dropped, look-alike digits mapped. */
function foldLetters(s: string, foldFive: boolean): string {
	let out = ''
	for (const c of s) {
		if (!/^[A-Za-z0-9]$/.test(c)) continue
		const lower = c.toLowerCase()
		out += foldFive && lower === '5' ? 's' : (LOOK_ALIKE[lower] ?? lower)
	}
	return out
}

function fold(s: string, foldMore: boolean): string {
	const out = foldLetters(s, foldMore)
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

/** `holds_doubled`: the word contains the brand, some letters perhaps doubled (`Vaara`, `VaaraCat`, `TeetherCash`). */
function holdsDoubled(word: string, brand: string): boolean {
	const runAt = (s: string, at: number, c: string) => {
		let n = 0
		while (at + n < s.length && s[at + n] === c) n++
		return n
	}
	for (let start = 0; start < word.length; start++) {
		let i = start
		let j = 0
		let held = true
		while (j < brand.length) {
			const run = runAt(brand, j, brand[j])
			const have = runAt(word, i, brand[j])
			if (have < run) {
				held = false
				break
			}
			i += have
			j += run
		}
		if (held) return true
	}
	return false
}

/** `one_edit`: one letter added, dropped, changed (not the first), or two neighbours swapped. */
function oneEdit(a: string, b: string): boolean {
	if (a === b) return false
	let p = 0
	while (p < a.length && p < b.length && a[p] === b[p]) p++
	if (a.length === b.length) {
		const changed = p > 0 && a.slice(p + 1) === b.slice(p + 1)
		const swapped = p + 1 < a.length && a[p] === b[p + 1] && a[p + 1] === b[p] && a.slice(p + 2) === b.slice(p + 2)
		return changed || swapped
	}
	if (a.length + 1 === b.length) return a.slice(p) === b.slice(p + 1)
	if (b.length + 1 === a.length) return a.slice(p + 1) === b.slice(p)
	return false
}

/** Words that do not make a name different (`Pepe`, `Pepe Official`, `The Real Pepe`, `Pepe Token`). */
export const FILLER_WORDS = ['official', 'real', 'the', 'token', 'coin', 'original'] as const
/** Filler words also stripped when glued on as a suffix (`PepeCoin`); not `the` or `real` (RCC-03). */
export const FILLER_SUFFIXES = ['coin', 'token', 'official', 'original'] as const
/** Filler words also stripped when glued on in front (`ThePepe`, `RealPepe`; RCC-02). */
export const FILLER_PREFIXES = ['the', 'real', 'official', 'original', 'token'] as const
/** What must be left of a key for a glued filler prefix to go (`Theory` keeps its `the`). */
export const MIN_KEY_AFTER_PREFIX = 4
/**
 * Brands refused anywhere inside a word, as consecutive whole words of a name (also with a
 * plural `s`), with doubled letters, and from six letters on with one edit (RCC-01, RCC-02).
 */
export const RESERVED_BRANDS = [
	'vara', 'wvara', 'usdt', 'usdc', 'wusdt', 'wusdc', 'rivr', 'tokenator', 'usdcoin', 'tether', 'bitcoin',
	'ethereum', 'polkadot', 'kusama', 'binance', 'solana', 'cardano', 'ripple', 'gearprotocol', 'gearfoundation',
	'geartech', 'geartechnologies', 'supportersdao',
] as const
/** Brands matched inside one word only (`Polka Dot` is an ordinary phrase). */
export const WORD_ONLY_BRANDS = ['polkadot'] as const
/** Brands checked for one edit: those of six letters or more. */
const MIN_EDIT_BRAND = 6
/** Tickers: refused as a symbol, with an affix or a version number, and spelled with separators. */
export const RESERVED_TICKERS = ['gear', 'dot', 'sol', 'ada', 'dai', 'tkn', 'btc', 'eth', 'ksm', 'bnb', 'xrp', 'weth', 'wbtc', 'ether'] as const
/** The tickers that are ordinary words, fine as a name on their own. */
export const WORD_TICKERS = ['gear', 'dot', 'sol', 'ada', 'dai'] as const
/** Tickers refused inside any word or symbol with at most `STRONG_TICKER_SLACK` more letters. */
export const STRONG_TICKERS = ['tkn', 'btc', 'ksm', 'bnb', 'xrp'] as const
export const STRONG_TICKER_SLACK = 3
/** What turns a ticker into an impersonation, glued on (`xDOT`) or as the next word (`Wrapped BTC`). */
export const TICKER_AFFIXES = ['x', 'w', 'st', 'real', 'official', 'classic', 'wrapped', 'bridged', 'staked', 'original', 'token', 'coin'] as const
/** Affixes of wrapped and staked tokens, glued on: in front of every ticker, behind the non-word ones. */
export const GLUED_AFFIXES = ['s', 'r', 'a', 'b', 'e', 'h', 'l', 'm', 't', 'v', 'z', 'cb', 'wst', 'ren', 'frx', 'jito', 're'] as const
/** Real prefixes of staked and wrapped SOL, DOT and DAI, for that ticker only (`jupSOL`, `xcDOT`, `cDAI`; G5-C-02). */
export const WORD_TICKER_PREFIXES: readonly (readonly [string, readonly string[]])[] = [
	['sol', ['jup', 'bonk', 'laine', 'd', 'j', 'scn', 'bb', 'bn', 'pico', 'hub', 'dao', 'fwd', 'phase']],
	['dot', ['xc', 'n', 'q', 'c', 'lc']],
	['dai', ['wx', 'c', 'sp', 'yv']],
]
/** Tickers a symbol may not end with after up to `SYMBOL_TICKER_SLACK` letters; the strong ones may not begin one (G5-C-02). */
export const SYMBOL_SUFFIX_TICKERS = ['tkn', 'btc', 'eth', 'ksm', 'bnb', 'xrp'] as const
export const SYMBOL_TICKER_SLACK = 5

const FILLER = FILLER_WORDS.map(uniqueSkeleton)
const FILLER_SUFFIX = FILLER_SUFFIXES.map(uniqueSkeleton)
const FILLER_PREFIX = FILLER_PREFIXES.map(uniqueSkeleton)
const BRANDS = RESERVED_BRANDS.map(skeleton)
const WORD_ONLY = WORD_ONLY_BRANDS.map(skeleton)
const TICKERS = RESERVED_TICKERS.map(skeleton)
const WORD_TICKER = WORD_TICKERS.map(skeleton)
const STRONG = STRONG_TICKERS.map(skeleton)
const AFFIXES = TICKER_AFFIXES.map(skeleton)
const GLUED = GLUED_AFFIXES.map(skeleton)
const REAL_PREFIXES = WORD_TICKER_PREFIXES.map(([t, p]) => [skeleton(t), p.map(skeleton)] as const)
const SYMBOL_SUFFIX = SYMBOL_SUFFIX_TICKERS.map(skeleton)

const words = (s: string) => s.split(/[^A-Za-z0-9]/u).filter((w) => w !== '')

/** `joined_words`: the words, with every run of one-character words joined (`B.T.C`). */
function joinedWords(s: string): string[] {
	const out: string[] = []
	let run = false
	for (const w of words(s)) {
		const single = w.length === 1
		if (single && run && out.length > 0) out[out.length - 1] += w
		else out.push(w)
		run = single
	}
	return out
}

/**
 * `key_word`: a number keeps its digits, also written with O, o, I, i or l when it starts with a
 * digit or has more digits than letters (`I984` = `1984`; G5-C-03); two or more digits glued to the
 * end are a number (`Route66`); anything else is `unique_skeleton`.
 */
function keyWord(word: string): string {
	const digits = word.replace(/[^0-9]/gu, '').length
	if (digits > 0 && /^[0-9OoIil]+$/u.test(word) && (/^[0-9]/u.test(word) || 2 * digits > word.length)) {
		return word.replace(/[Oo]/gu, '0').replace(/[Iil]/gu, '1')
	}
	const tail = /[0-9]*$/u.exec(word)?.[0] ?? ''
	return tail.length >= 2 ? uniqueSkeleton(word.slice(0, word.length - tail.length)) + tail : uniqueSkeleton(word)
}

/** Uniqueness key of a name: what `name_taken` compares. */
export function nameKey(name: string): string {
	let key = ''
	for (const word of words(name)) {
		const folded = keyWord(word)
		if (!FILLER.includes(folded)) key += folded
	}
	// Filler glued on in front goes, while four or more characters are left.
	for (;;) {
		const f = FILLER_PREFIX.find((f) => key.startsWith(f) && key.length >= f.length + MIN_KEY_AFTER_PREFIX)
		if (!f) break
		key = key.slice(f.length)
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
export const symbolKey = (symbol: string) => keyWord(symbol)

/** `prefix_affixes`: nothing, one affix (either list), or two of `TICKER_AFFIXES`. */
const prefixAffixes = (rest: string) =>
	rest === '' || AFFIXES.includes(rest) || GLUED.includes(rest) || AFFIXES.some((a) => rest.startsWith(a) && AFFIXES.includes(rest.slice(a.length)))

/** `is_title_case`: one capital, then small letters only. */
function isTitleCase(raw: string): boolean {
	const letters = raw.replace(/[^A-Za-z]/gu, '')
	return /^[A-Z][a-z]*$/u.test(letters)
}

/** A ticker with affixes glued on (two in front, one behind), or with a version number (`xDOT`, `ETH2`, `sBTC`). */
function tickerWithAffix(raw: string, folded: string, ticker: string, title: boolean): boolean {
	const wordTicker = WORD_TICKER.includes(ticker)
	const exempt = title && raw.length > 1 && isTitleCase(raw)
	for (let at = folded.indexOf(ticker); at !== -1; at = folded.indexOf(ticker, at + 1)) {
		const before = folded.slice(0, at)
		const after = folded.slice(at + ticker.length)
		const afterOk = after === '' || AFFIXES.includes(after) || (!wordTicker && GLUED.includes(after))
		const realPrefix = REAL_PREFIXES.some(([t, p]) => t === ticker && p.includes(before))
		if ((before !== '' || after !== '') && afterOk && (prefixAffixes(before) || realPrefix) && !(exempt && at > 0)) return true
	}
	const stem = raw.replace(/[0-9]+$/u, '')
	return stem.length < raw.length && stem !== '' && skeleton(stem) === ticker
}

/** `capital_run_is_ticker`: a mixed-case word with a run of two or more capitals that is a ticker (`sDOT`). */
function capitalRunIsTicker(raw: string): boolean {
	if (!/[a-z]/u.test(raw)) return false
	return raw.split(/[^A-Z]/u).some((run) => run.length >= 2 && TICKERS.includes(skeleton(run)))
}

/** `holds_strong_ticker`: a strong ticker with at most `STRONG_TICKER_SLACK` more letters. */
const holdsStrongTicker = (folded: string) => STRONG.some((t) => folded.length <= t.length + STRONG_TICKER_SLACK && folded.includes(t))

/** `word_is_brand`: contains a brand, also with doubled letters, or is one with (six letters on) one edit. */
const wordIsBrand = (folded: string, strong: string) =>
	BRANDS.some((brand) => folded.includes(brand) || holdsDoubled(strong, brand) || (brand.length >= MIN_EDIT_BRAND && oneEdit(folded, brand)))

/** `parts`: a word cut where its case or digits change (`VaaraCat`, `XVaara`, `Binanse2`). */
function parts(raw: string): string[] {
	const out: string[] = []
	let start = 0
	const digit = (c: string) => c >= '0' && c <= '9'
	const lower = (c: string) => c >= 'a' && c <= 'z'
	const upper = (c: string) => c >= 'A' && c <= 'Z'
	for (let i = 1; i <= raw.length; i++) {
		const cut =
			i === raw.length ||
			digit(raw[i - 1]) !== digit(raw[i]) ||
			(lower(raw[i - 1]) && upper(raw[i])) ||
			(upper(raw[i - 1]) && upper(raw[i]) && i + 1 < raw.length && lower(raw[i + 1]))
		if (cut) {
			out.push(raw.slice(start, i))
			start = i
		}
	}
	return out
}

/** `part_is_edited_brand`: a part of a word that has several is a brand of six letters or more with one edit (G5-C-01). */
function partIsEditedBrand(raw: string): boolean {
	const ps = parts(raw)
	return ps.length > 1 && ps.some((part) => BRANDS.some((brand) => brand.length >= MIN_EDIT_BRAND && oneEdit(skeleton(part), brand)))
}

/** Whether a run of consecutive whole words spells `brand`, the last perhaps with a plural `s`. */
function wordsSpell(ws: string[], brand: string): boolean {
	for (let start = 0; start < ws.length; start++) {
		let rest = brand
		for (let i = start; i < ws.length; i++) {
			if (ws[i].endsWith('s') && ws[i].slice(0, -1) === rest) return true
			if (!rest.startsWith(ws[i])) break
			rest = rest.slice(ws[i].length)
			if (rest === '') return true
		}
	}
	return false
}

/** `name_reserved`: a brand, a ticker with an affix, or a ticker that is not an ordinary word. */
export function nameReserved(name: string): boolean {
	const raw = joinedWords(name)
	const folded = raw.map(skeleton)
	const cored = folded.filter((w) => !FILLER.includes(w))
	for (const brand of BRANDS) {
		if (!WORD_ONLY.includes(brand) && (wordsSpell(folded, brand) || wordsSpell(cored, brand))) return true
	}
	for (const ticker of TICKERS) {
		if (!WORD_TICKER.includes(ticker) && (wordsSpell(folded, ticker) || wordsSpell(cored, ticker))) return true
	}
	const isAffix = (j: number) => j >= 0 && j < folded.length && AFFIXES.includes(folded[j])
	for (let i = 0; i < folded.length; i++) {
		if (wordIsBrand(folded[i], foldLetters(raw[i], true)) || partIsEditedBrand(raw[i]) || holdsStrongTicker(folded[i]) || capitalRunIsTicker(raw[i])) return true
		for (const ticker of TICKERS) {
			if (tickerWithAffix(raw[i], folded[i], ticker, true)) return true
			if (folded[i] === ticker && (!WORD_TICKER.includes(ticker) || isAffix(i - 1) || isAffix(i + 1))) return true
		}
	}
	return false
}

/** `symbol_reserved`: a brand (also doubled or one edit), a ticker, a ticker with affixes or a version, a strong ticker, a ticker ending it after a few letters. */
export function symbolReserved(symbol: string): boolean {
	const s = skeleton(symbol)
	const beside = (t: string) => s.length > t.length && s.length <= t.length + SYMBOL_TICKER_SLACK
	return (
		wordIsBrand(s, foldLetters(symbol, true)) ||
		partIsEditedBrand(symbol) ||
		holdsStrongTicker(s) ||
		SYMBOL_SUFFIX.some((t) => beside(t) && s.endsWith(t)) ||
		STRONG.some((t) => beside(t) && s.startsWith(t)) ||
		TICKERS.some((t) => s === t || tickerWithAffix(symbol, s, t, false))
	)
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
export const DISCORD_HOSTS = ['discord.gg', 'discord.com', 'www.discord.com', 'discordapp.com', 'www.discordapp.com'] as const
/** Top-level names that never reach the public internet (RCC-05). */
export const PRIVATE_TLDS = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'localdomain', 'test', 'invalid', 'arpa', 'onion', 'alt'] as const
/** Public domains that answer every name under them with a private or loopback address (RCC-05). */
export const LOOPBACK_DOMAINS = ['nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me', 'vcap.me', 'lacolhost.com'] as const

/**
 * `check_link_as`: `https://` and a plain host name (no user part, no IP literal, no punycode
 * label, no private or loopback name, no IPv4 address spelled as labels), printable ASCII without
 * quotes, angle brackets, backslashes or backticks. The image may also be `ipfs://<cid>`; the
 * Telegram, X and Discord links must use their own hosts (RCC-05).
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
	const rawHost = end === -1 ? rest : rest.slice(0, end)
	const rawLabels = rawHost.split('.')
	const rawTld = rawLabels[rawLabels.length - 1]
	const hostOk =
		rawHost.includes('.') &&
		/^[A-Za-z0-9.-]+$/.test(rawHost) &&
		rawLabels.every((l) => l !== '' && !l.startsWith('-') && !l.endsWith('-') && !l.toLowerCase().startsWith('xn--')) &&
		rawTld.length >= 2 &&
		/^[A-Za-z]/.test(rawTld)
	if (!hostOk) return 'BadLink'
	const host = rawHost.toLowerCase()
	const labels = host.split('.')
	const tld = labels[labels.length - 1]
	const under = (d: string) => host === d || host.endsWith(`.${d}`)
	let numericRun = 0
	const ipv4Inside = labels.some((l) => {
		numericRun = /^[0-9]+$/.test(l) ? numericRun + 1 : 0
		return numericRun >= 4
	})
	if ((PRIVATE_TLDS as readonly string[]).includes(tld) || LOOPBACK_DOMAINS.some(under) || ipv4Inside) return 'BadLink'
	const allowed: readonly string[] | null =
		kind === 'telegram' ? TELEGRAM_HOSTS : kind === 'twitter' ? TWITTER_HOSTS : kind === 'discord' ? DISCORD_HOSTS : null
	return allowed === null || allowed.includes(host) ? null : 'BadLink'
}

/** `check_link`: the image rules, or those of a website. */
export const checkLink = (link: string, image: boolean) => checkLinkAs(link, image ? 'image' : 'website')

const inRange = (c: number, lo: number, hi: number) => c >= lo && c <= hi

/** Control (but not `\n`), format, invisible, bidi, tag, replacement, noncharacter and blank characters. */
function bannedInDescription(c: number): boolean {
	if ((c <= 0x1f && c !== 0x0a) || inRange(c, 0x7f, 0x9f)) return true
	if ((c & 0xfffe) === 0xfffe) return true
	return (
		[0x00ad, 0x034f, 0x061c, 0x06dd, 0x070f, 0x0890, 0x0891, 0x08e2, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xfeff, 0xffa0, 0x110bd, 0x110cd].includes(c) ||
		inRange(c, 0x0600, 0x0605) ||
		inRange(c, 0x180b, 0x180f) ||
		c === 0x200b ||
		c === 0x200e ||
		c === 0x200f ||
		inRange(c, 0x2028, 0x202e) ||
		inRange(c, 0x2060, 0x206f) ||
		inRange(c, 0xfdd0, 0xfdef) ||
		inRange(c, 0xfe00, 0xfe0e) ||
		inRange(c, 0xfff0, 0xffff) ||
		inRange(c, 0x13430, 0x1343f) ||
		inRange(c, 0x1bca0, 0x1bca3) ||
		inRange(c, 0x1d173, 0x1d17a) ||
		inRange(c, 0xe0000, 0xe0fff)
	)
}

/** Combining marks that may not stack more than two deep (the general blocks, Cyrillic's and Thai's). */
const isCombining = (c: number) =>
	inRange(c, 0x0300, 0x036f) ||
	inRange(c, 0x0483, 0x0489) ||
	c === 0x0e31 ||
	inRange(c, 0x0e34, 0x0e3a) ||
	inRange(c, 0x0e47, 0x0e4e) ||
	inRange(c, 0x1ab0, 0x1aff) ||
	inRange(c, 0x1dc0, 0x1dff) ||
	inRange(c, 0x20d0, 0x20ff) ||
	inRange(c, 0xfe20, 0xfe2f)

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
 * not, and text that is not empty must show something (RCC-05). ZWNJ, ZWJ and VS16 are allowed
 * after a visible character, at most two in a row.
 */
export function descriptionOk(text: string): boolean {
	let stacked = 0
	let joined = 0
	let afterVisible = false
	let shows = false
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
		shows ||= afterVisible
		stacked = isCombining(c) ? stacked + 1 : 0
		if (stacked > 2) return false
	}
	return (text === '' || shows) && chars <= 500 && lineCount(text) <= 20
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
