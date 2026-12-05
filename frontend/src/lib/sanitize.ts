import { ADDRESS } from '@/lib/consts'
import { IPFS_CID } from '@/lib/ipfs'

/**
 * Token metadata (name, symbol, description, links, image) is written by whoever launched the
 * token, so everything here treats it as attacker-controlled.
 */

// Characters that hide, reorder or fake text (audit P4C-04): C0/C1 controls and DEL; every Unicode
// format character (Cf: zero-width space/joiners, LRM/RLM/ALM, bidi embeddings, overrides and
// isolates, word joiner, BOM, soft hyphen, tag characters, interlinear annotations); line and
// paragraph separators; the grapheme joiner; and the blank Hangul / Khmer fillers. Built with
// `new RegExp` because Unicode property escapes need the `u` flag.
const UNSAFE_TEXT = new RegExp(
	'[\\u0000-\\u001F\\u007F-\\u009F\\p{Cf}\\u2028\\u2029\\u034F\\u115F\\u1160\\u17B4\\u17B5\\u3164\\uFFA0]',
	'gu'
)
// More than two combining marks on one character only serves to smear text over its neighbours.
const STACKED_MARKS = new RegExp('(\\p{M}{2})\\p{M}+', 'gu')

/** Strips invisible, format and control characters and caps stacked combining marks; a line break becomes a space. */
export function cleanText(value?: string | null) {
	return value ? value.replace(/\r?\n/g, ' ').replace(UNSAFE_TEXT, '').replace(STACKED_MARKS, '$1') : ''
}

/**
 * `cleanText` for a curve description, which may span lines (the launchpad allows `\n` since
 * c5a4b21): line breaks are kept, at most one blank line in a row. Render with `whitespace-pre-line`.
 */
export function cleanMultiline(value?: string | null) {
	if (!value) return ''
	return value
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((line) => cleanText(line))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
}

/** `cleanText`, cut to `max` characters so a long name cannot break a table or a feed. */
export function cleanLabel(value: string | null | undefined, max: number) {
	const chars = Array.from(cleanText(value).trim())
	return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

export const NAME_MAX = 32
export const SYMBOL_MAX = 12

/** Short address for feeds, shown beside a symbol so look-alike tickers can be told apart. */
export function shortAddress(address: string) {
	return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}

export function getSafeHttpsUrl(value?: string | null) {
	if (!value) return null

	try {
		const url = new URL(value.trim())

		if (url.protocol !== 'https:') {
			return null
		}
		// Credentials in a link only serve to disguise the real host (https://x.com@evil.example).
		if (url.username || url.password) {
			return null
		}

		return url.toString()
	} catch {
		return null
	}
}

export type SocialPlatform = 'website' | 'twitter' | 'telegram' | 'discord'

/**
 * What a social link may be (audit P4C-05): a profile, community or invite on the platform's own
 * host, without a query string. OAuth consent pages, share intents, bot deep links and other
 * action URLs would otherwise render under the platform's icon. `website` may be any https host;
 * it is always shown with its hostname.
 */
const SOCIAL_RULES: Record<Exclude<SocialPlatform, 'website'>, { hosts: string[]; paths: RegExp[] }> = {
	twitter: {
		hosts: ['x.com', 'twitter.com'],
		paths: [
			/^\/(?!(?:i|intent|share|home|settings|login|logout|oauth|search|explore|messages|compose|notifications)\/?$)[A-Za-z0-9_]{1,15}\/?$/i,
			/^\/i\/communities\/\d{1,25}\/?$/,
		],
	},
	telegram: {
		hosts: ['t.me', 'telegram.me'],
		// Usernames, but not bots (`…bot`: a bot link with ?start= runs a command), plus invite links.
		paths: [
			/^\/(?!(?:share|addstickers|addemoji|addtheme|proxy|socks|login|iv|setlanguage|confirmphone|joinchat)\/?$)(?![A-Za-z0-9_]*bot\/?$)[A-Za-z][A-Za-z0-9_]{3,31}\/?$/i,
			/^\/(\+|joinchat\/)[A-Za-z0-9_-]{8,64}\/?$/,
		],
	},
	discord: {
		hosts: ['discord.gg', 'discord.com'],
		paths: [/^\/(?!(?:oauth2|api|login|channels|app|invite)\/?$)[A-Za-z0-9-]{2,32}\/?$/i, /^\/invite\/[A-Za-z0-9-]{2,32}\/?$/],
	},
}

const hostOf = (url: URL) => url.hostname.toLowerCase().replace(/^www\./, '')

/**
 * A link from token metadata, checked at render time: https only, and for social platforms only
 * a profile, community or invite on that platform's own hosts. Returns null for anything else.
 */
export function getSafeSocialUrl(platform: SocialPlatform, value?: string | null) {
	const safeUrl = getSafeHttpsUrl(value)
	if (!safeUrl) return null
	if (platform === 'website') return safeUrl
	const url = new URL(safeUrl)
	const rule = SOCIAL_RULES[platform]
	if (!rule.hosts.includes(hostOf(url)) || url.search || url.hash || url.port) return null
	if (platform === 'discord' && hostOf(url) === 'discord.com' && !url.pathname.startsWith('/invite/')) return null
	if (platform === 'discord' && hostOf(url) === 'discord.gg' && url.pathname.startsWith('/invite/')) return null
	return rule.paths.some((re) => re.test(url.pathname)) ? safeUrl : null
}

/**
 * Public suffixes of more than one label that token links commonly use, and hosting platforms
 * whose subdomains belong to different people (from the Public Suffix List). For these the
 * registrable domain keeps one more label.
 */
const MULTI_LABEL_SUFFIXES = new Set([
	'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'net.uk',
	'com.au', 'net.au', 'org.au', 'co.nz', 'org.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'or.kr',
	'com.br', 'com.cn', 'com.hk', 'com.sg', 'com.tw', 'com.tr', 'com.mx', 'com.ar', 'co.in', 'co.za',
	'co.id', 'com.my', 'com.ph', 'com.vn', 'com.ua', 'co.il', 'com.pl', 'eu.org',
	'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app',
	'firebaseapp.com', 'herokuapp.com', 'onrender.com', 'up.railway.app', 'fly.dev', 'glitch.me',
	'notion.site', 'gitbook.io', 'medium.com', 'substack.com', 'blogspot.com', 'wordpress.com',
	'carrd.co', 'webflow.io', 'framer.website', 'wixsite.com', 'mypinata.cloud', 'surge.sh',
])

/**
 * The registrable domain of a host (its "eTLD+1"): the part one owner controls, the one people
 * must read. IP literals and single-label hosts are returned unchanged.
 */
export function registrableDomain(host: string) {
	const h = host.toLowerCase().replace(/\.$/, '')
	if (/^\[|^\d+(\.\d+){3}$/.test(h)) return h
	const labels = h.split('.')
	if (labels.length <= 2) return h
	for (let n = labels.length - 1; n >= 2; n--) {
		if (MULTI_LABEL_SUFFIXES.has(labels.slice(-n).join('.'))) return labels.slice(-(n + 1)).join('.')
	}
	return labels.slice(-2).join('.')
}

/**
 * Where a link goes, as people should read it (audit P4C-05, re-check RCF-05): the registrable
 * domain always in full, then as much of the path as fits, cut from the left; subdomains only
 * when the whole host fits. A label is never cut on the right, so `tokenator.club.evil.example`
 * reads `…evil.example`, not `tokenator.club…`. At most `max` characters; the full URL goes in
 * the link's title. Render it without CSS truncation.
 */
export function linkLabel(url: string, max = 32) {
	try {
		const u = new URL(url)
		const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
		const path = u.pathname.replace(/\/+$/, '')
		if (host.length + path.length <= max) return `${host}${path}`
		const domain = registrableDomain(host)
		const head = domain === host ? domain : `…${domain}`
		if (head.length > max) return `…${domain.slice(-(max - 1))}`
		const room = max - head.length
		if (path.length <= room) return `${head}${path}`
		return room >= 3 ? `${head}…${path.slice(-(room - 1))}` : head
	} catch {
		return ''
	}
}

const PINATA_DEDICATED = 'sapphire-advisory-bird-981.mypinata.cloud'
const PINATA_PUBLIC = 'gateway.pinata.cloud'

const gatewayHost = (() => {
	try {
		return new URL(ADDRESS.IPFS_GETAWAY).hostname.toLowerCase()
	} catch {
		return ''
	}
})()

/**
 * The one host token images are loaded from: the configured gateway, except that the project's
 * dedicated Pinata gateway is read through Pinata's public one (as before).
 */
export const IMAGE_HOST = !gatewayHost || gatewayHost === PINATA_DEDICATED ? PINATA_PUBLIC : gatewayHost

/** Gateways a stored image URL may name. Whatever it names, the image is loaded from `IMAGE_HOST`. */
const isKnownGateway = (host: string) => host === gatewayHost || host === PINATA_PUBLIC || host.endsWith('.mypinata.cloud')

/**
 * Token image URL to load, or `fallback` (audit P4C-06). Only immutable content is shown: an
 * `ipfs://<cid>` URI or `https://<known gateway>/ipfs/<cid>` with no further path, query or
 * fragment, and it is always fetched from `IMAGE_HOST`. A creator's own gateway (which could
 * log viewers or serve different bytes), `/ipns/` names (mutable after launch) and query strings
 * (per-view tracking) all fall back to the placeholder.
 */
export function getSafeImageSrc(value?: string | null, fallback: string = '/images/no-token.png') {
	if (!value) return fallback
	const raw = value.trim()
	let cid: string | undefined
	const ipfs = /^ipfs:\/\/([^/?#]+)$/.exec(raw)
	if (ipfs) cid = ipfs[1]
	else {
		const safeUrl = getSafeHttpsUrl(raw)
		if (!safeUrl) return fallback
		const url = new URL(safeUrl)
		if (url.search || url.hash || url.port || !isKnownGateway(url.hostname.toLowerCase())) return fallback
		const path = /^\/ipfs\/([^/]+)$/.exec(url.pathname)
		cid = path?.[1]
	}
	if (!cid || !IPFS_CID.test(cid)) return fallback
	return `https://${IMAGE_HOST}/ipfs/${cid}`
}
