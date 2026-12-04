import { describe, expect, it } from 'vitest'

import { IMAGE_HOST, cleanMultiline, cleanText, getSafeImageSrc, getSafeSocialUrl, linkLabel } from '@/lib/sanitize'
import { buildCsp } from '@/lib/csp'

const CID = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
const FALLBACK = '/images/no-token.png'

describe('P4C-04: cleanText removes invisible and fake-text characters', () => {
	it('strips zero-width, direction marks, Hangul fillers and tag characters', () => {
		const hidden = ['​', '‌', '‍', '⁠', '﻿', '‎', '‏', '؜', '‮', '⁦', '­', 'ㅤ', 'ᅟ', 'ﾠ', '\u{E0041}', ' ']
		for (const ch of hidden) expect(cleanText(`VA${ch}RA`)).toBe('VARA')
		expect(cleanText('a\u0000b\u009Fc')).toBe('abc')
	})

	it('caps stacked combining marks at two', () => {
		const zalgo = `a${'́'.repeat(30)}b`
		expect(cleanText(zalgo)).toBe(`á́b`)
		expect(cleanText('café')).toBe('café')
		expect(cleanText('é')).toBe('é')
	})

	it('keeps ordinary text, emoji and other scripts', () => {
		for (const ok of ['Doge 🐶', 'Токен', '代币', 'عملة']) expect(cleanText(ok)).toBe(ok)
	})
})

describe('P4C-05: social links are profiles, communities or invites only', () => {
	it('accepts plain profile and invite links', () => {
		expect(getSafeSocialUrl('twitter', 'https://x.com/tokenator')).toBe('https://x.com/tokenator')
		expect(getSafeSocialUrl('twitter', 'https://x.com/i/communities/1234567890')).not.toBeNull()
		expect(getSafeSocialUrl('telegram', 'https://t.me/tokenator_chat')).not.toBeNull()
		expect(getSafeSocialUrl('telegram', 'https://t.me/+AbCdEfGh1234')).not.toBeNull()
		expect(getSafeSocialUrl('discord', 'https://discord.gg/abc123')).not.toBeNull()
		expect(getSafeSocialUrl('discord', 'https://discord.com/invite/abc123')).not.toBeNull()
	})

	it('refuses OAuth, share, intent and bot links', () => {
		const bad: [Parameters<typeof getSafeSocialUrl>[0], string][] = [
			['twitter', 'https://x.com/i/oauth2/authorize?client_id=1&redirect_uri=https://evil.example'],
			['twitter', 'https://twitter.com/intent/tweet?text=send+me+VARA'],
			['twitter', 'https://x.com/intent'],
			['twitter', 'https://x.com/tokenator?ref=1'],
			['telegram', 'https://t.me/share/url?url=https://evil.example'],
			['telegram', 'https://t.me/WalletDrainBot?start=claim'],
			['telegram', 'https://t.me/walletdrainbot'],
			['discord', 'https://discord.com/oauth2/authorize?client_id=1&scope=bot'],
			['discord', 'https://discord.com/api/oauth2/authorize?client_id=1'],
			['discord', 'https://discord.com/channels/1/2'],
			['discord', 'https://evil.example/discord'],
		]
		for (const [platform, url] of bad) expect(getSafeSocialUrl(platform, url), url).toBeNull()
	})

	it('labels a link with its host and path', () => {
		expect(linkLabel('https://www.example.com/docs/tokenomics/')).toBe('example.com/docs/tokenomics')
		expect(linkLabel('https://x.com/tokenator')).toBe('x.com/tokenator')
	})
})

describe('P4C-06: token images are immutable IPFS content from our gateway only', () => {
	it('accepts ipfs:// and /ipfs/<cid> on a known gateway, always served from IMAGE_HOST', () => {
		const expected = `https://${IMAGE_HOST}/ipfs/${CID}`
		expect(getSafeImageSrc(`ipfs://${CID}`)).toBe(expected)
		expect(getSafeImageSrc(`https://sapphire-advisory-bird-981.mypinata.cloud/ipfs/${CID}`)).toBe(expected)
		expect(getSafeImageSrc(`https://gateway.pinata.cloud/ipfs/${CID}`)).toBe(expected)
		// A creator's own Pinata gateway is not contacted: the CID is fetched from ours.
		expect(getSafeImageSrc(`https://attacker.mypinata.cloud/ipfs/${CID}`)).toBe(expected)
	})

	it('refuses mutable names, query strings, extra paths and other hosts', () => {
		for (const bad of [
			'https://gateway.pinata.cloud/ipns/k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
			`https://gateway.pinata.cloud/ipfs/${CID}?viewer=123`,
			`https://gateway.pinata.cloud/ipfs/${CID}#x`,
			`https://gateway.pinata.cloud/ipfs/${CID}/other.png`,
			'https://gateway.pinata.cloud/ipfs/undefined',
			`https://evil.example/ipfs/${CID}`,
			`http://gateway.pinata.cloud/ipfs/${CID}`,
			'ipfs://undefined',
			'javascript:alert(1)',
		])
			expect(getSafeImageSrc(bad), bad).toBe(FALLBACK)
	})

	it('the CSP allows images from that one gateway only', () => {
		const img = buildCsp({ nonce: 'abcdefghijklmnop', isDev: false, vars: {} })
			.split(';')
			.map((d) => d.trim())
			.find((d) => d.startsWith('img-src'))!
		expect(img).toContain(`https://${IMAGE_HOST}`)
		expect(img).not.toContain('*.mypinata.cloud')
	})
})

describe('curve descriptions may span lines (launchpad c5a4b21)', () => {
	it('keeps line breaks in a description, turns them into spaces in single-line text', () => {
		expect(cleanMultiline('Two lines,\nboth fine.')).toBe('Two lines,\nboth fine.')
		expect(cleanMultiline('a\r\n\n\n\n\u200Bb\u202E')).toBe('a\n\nb')
		expect(cleanText('Two lines,\nboth fine.')).toBe('Two lines, both fine.')
	})
})

