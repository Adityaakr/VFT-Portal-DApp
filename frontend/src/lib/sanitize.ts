import { ADDRESS } from '@/lib/consts'

/**
 * Token metadata (name, symbol, description, links, image) is written by whoever launched the
 * token, so everything here treats it as attacker-controlled.
 */

// C0 and C1 controls, DEL, and the bidi embedding / override / isolate characters that can
// reorder or hide text (U+202A-202E, U+2066-2069).
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F‪-‮⁦-⁩]/g

/** Strips control and bidi-override characters from text that is shown to users. */
export function cleanText(value?: string | null) {
	return value ? value.replace(UNSAFE_TEXT, '') : ''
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

/** Hosts a social link may point at. `website` has no list: any https host, shown by name. */
const SOCIAL_HOSTS: Record<Exclude<SocialPlatform, 'website'>, string[]> = {
	twitter: ['x.com', 'twitter.com'],
	telegram: ['t.me', 'telegram.me'],
	discord: ['discord.gg', 'discord.com'],
}

const hostOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^www\./, '')

/**
 * A link from token metadata, checked at render time: https only, and for social platforms
 * only on that platform's own hosts. Returns null for anything else.
 */
export function getSafeSocialUrl(platform: SocialPlatform, value?: string | null) {
	const safeUrl = getSafeHttpsUrl(value)
	if (!safeUrl) return null
	if (platform === 'website') return safeUrl
	return SOCIAL_HOSTS[platform].includes(hostOf(safeUrl)) ? safeUrl : null
}

/** Hostname to show next to an external link, in its ASCII (punycode) form. */
export function linkHostname(url: string) {
	try {
		return new URL(url).hostname.toLowerCase()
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

/** Image hosts we load from: the configured IPFS gateway and the Pinata gateways. */
const isImageHost = (host: string) =>
	host === gatewayHost || host === PINATA_PUBLIC || host.endsWith('.mypinata.cloud')

export function getSafeImageSrc(
	value?: string | null,
	fallback: string = '/images/no-token.png'
) {
	if (!value) return fallback

	const safeUrl = getSafeHttpsUrl(value)
	if (!safeUrl) return fallback

	const url = new URL(safeUrl)
	// Any other host could log who looks at a token; those fall back to the placeholder.
	if (!isImageHost(url.hostname.toLowerCase())) return fallback
	if (url.hostname === PINATA_DEDICATED) {
		url.hostname = PINATA_PUBLIC
	}
	return url.toString()
}
