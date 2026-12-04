import { describe, expect, it } from 'vitest'

import {
	checkLink,
	descriptionOk,
	isReserved,
	launchMetaError,
	lineCount,
	nameKey,
	nameOk,
	nameReserved,
	RESERVED_ANYWHERE,
	RESERVED_EXACT,
	skeleton,
	symbolKey,
	symbolOk,
	symbolReserved,
} from '@/lib/curve/launch-rules'
import { createCurveTokenSchema, createTokenSchema } from '@/components/sections/tokens/create-token/schema'
import { CONTRACT_ERRORS, explainContractError } from '@/lib/curve/errors'

// The vectors of contracts/launchpad/launchpad/tests/audit_2026_12_03.rs (contract c5a4b21).
const meta = (over: Partial<Parameters<typeof launchMetaError>[0]> = {}) => ({
	name: 'Fresh Name',
	symbol: 'FRSH',
	description: 'ok',
	image: `ipfs://${'b'.repeat(59)}`,
	website: null,
	telegram: null,
	twitter: null,
	discord: null,
	tokenomics: null,
	...over,
})

describe('the create form mirrors the launchpad launch checks (M-07, P2C-07, P2C-11, P2C-12)', () => {
	it('folds look-alike names together like name_key', () => {
		const originals = { 'Pepe Coin': 'pepe', Illuminati: nameKey('Illuminati'), DOGECOIN: 'doge' }
		expect(nameKey('Pepe Coin')).toBe('pepe')
		expect(nameKey('DOGECOIN')).toBe('doge')
		const taken = new Set(Object.values(originals))
		for (const name of ['Pepe Coin.', "Pepe Coin'", 'Pepe-Coin', 'PepeCoin', 'Pepe C0in', 'Pepe Coln', 'Pepe', 'Pepe Official', 'The Real Pepe', 'P e p e', 'IIIuminati', 'lIluminati', 'D0GECOIN', 'DOGECOlN']) {
			expect(taken.has(nameKey(name)), name).toBe(true)
		}
		for (const name of ['Moon Rocket', 'Sun Rocket', 'Pepe Classic']) expect(taken.has(nameKey(name)), name).toBe(false)
		// rn/m and vv/w; a name of filler words only is its own key
		expect(nameKey('Burn')).toBe(nameKey('Bum'))
		expect(nameKey('Vvave')).toBe(nameKey('Wave'))
		expect(nameKey('The Token')).toBe('thetoken')
	})

	it('folds look-alike symbols like symbol_key', () => {
		const taken = new Set(['PEPE', 'ILL', 'DOGE'].map(symbolKey))
		for (const s of ['PEPE', 'pepe', 'PEP3', 'ILL', '1LL', 'DOGE', 'D0GE', 'p3pe']) expect(taken.has(symbolKey(s)), s).toBe(true)
		expect(taken.has(symbolKey('FRSH'))).toBe(false)
	})

	it('reserves platform, chain and asset names', () => {
		for (const [name, symbol] of [['Tokenator Official', 'TKNO'], ['Wrapped VARA', 'WV'], ['Fresh One', 'WVARA'], ['Vara Network', 'VN'], ['Tether USD', 'TUSD'], ['Fresh Two', 'USDT'], ['Bitcoin Gold', 'BG']]) {
			expect(launchMetaError(meta({ name, symbol })), `${name}/${symbol}`).toBe('ReservedName')
		}
		expect(symbolReserved('usdt')).toBe(true)
		expect(nameReserved('Vara Coin')).toBe(true)
		expect(nameReserved('My Vara Coin')).toBe(false)
	})

	// contracts/launchpad/names/src/lib.rs, unit test `m07_reviewed_lists_and_look_alikes`.
	it('matches the reviewed reserved lists and look-alike digits of the shared names crate (M-07)', () => {
		expect(skeleton('9EAR')).toBe(skeleton('gear'))
		expect(skeleton('2ebra')).toBe(skeleton('zebra'))
		expect(skeleton('6oo6')).toBe(skeleton('boob'))
		for (const reserved of ['WUSDC', 'wUSDT', 'WETH', 'W8TC', 'DAI', 'KSM', 'S0L', 'BNB', 'XRP', 'ADA', '9ear', 'Gear'])
			expect(isReserved(symbolKey(reserved)), reserved).toBe(true)
		for (const name of ['Gear Foundation Fan', 'Supporters DAO Club', 'Vara Bridge Coin', 'VaraEth', 'Kusama Kat', 'Binance Moon'])
			expect(isReserved(nameKey(name)), name).toBe(true)
		// Ordinary names that merely contain a short reserved ticker stay allowed.
		for (const name of ['Solar Cat', 'Adam', 'Ethan Dog', 'Daisy', 'Dotty', 'Gearbox Hero']) expect(isReserved(nameKey(name)), name).toBe(false)
		// The filler words still fold away before the reserved check.
		expect(isReserved(nameKey('The Official Vara Token'))).toBe(true)
		expect(nameKey('Pepe Coin')).toBe(nameKey('PEPE-OFFICIAL'))
		expect(nameKey('D0GECOIN')).toBe(nameKey('Doge'))
		expect([RESERVED_EXACT.length, RESERVED_ANYWHERE.length]).toEqual([20, 17])
	})

	it('accepts only plain names and symbols', () => {
		for (const name of ['<b>Bold</b>', '<img src=x onerror=alert(1)>', '[click](https://evil.example)', '=1+1', '-1', '"quoted"', '', 'x'.repeat(65), 'Café'])
			expect(nameOk(name), name).toBe(false)
		for (const name of ["Rock 'n' Roll!", 'A', 'Q&A, ok? yes-no.', 'x'.repeat(64)]) expect(nameOk(name), name).toBe(true)
		for (const symbol of ['<svg/onload=1>', '=HYPERLINK', 'A B', '', 'SEVENTEENCHARSXXX']) expect(symbolOk(symbol), symbol).toBe(false)
		expect(symbolOk('A1')).toBe(true)
	})

	it('checks links like check_link', () => {
		for (const image of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'http://tracker.example/p.gif', 'ipfs://short', ''])
			expect(checkLink(image, true), image).toBe('BadLink')
		for (const link of ['https://tokenator.club@evil.example/x', 'https://', 'https://evil.example/"><script>', 'https://evil.example/<x>', 'https://localhost/x', 'javascript:alert(1)', 'https://-bad-.example', 'https://t.me:8443/x', 'https://a.example/a b'])
			expect(checkLink(link, false), link).toBe('BadLink')
		expect(checkLink(`https://a.example/${'x'.repeat(300)}`, false)).toBe('LinkTooLong')
		expect(checkLink('https://tokenator-fan.example/about?x=1#top', false)).toBeNull()
		expect(checkLink('https://images.example/logo.png', true)).toBeNull()
		expect(checkLink(`ipfs://${'Q'.repeat(46)}`, true)).toBeNull()
		expect(checkLink(`ipfs://${'Q'.repeat(46)}`, false)).toBe('BadLink')
	})

	it('checks descriptions like description_ok', () => {
		for (const text of ['zero​width', 'bidi‏mark', 'line sep', 'tag\u{E0041}', 'blankㅤ', 'stack é́́', 'cr\r', 'nul\u0000'])
			expect(descriptionOk(text), JSON.stringify(text)).toBe(false)
		expect(descriptionOk('Two lines,\nboth fine. Café é.')).toBe(true)
		expect(descriptionOk('é́')).toBe(true)
		expect(descriptionOk('é'.repeat(500))).toBe(true)
		expect(descriptionOk('x'.repeat(501))).toBe(false)
		expect(descriptionOk(Array(20).fill('l').join('\n') + '\n')).toBe(true)
		expect(descriptionOk(Array(21).fill('l').join('\n'))).toBe(false)
		expect([lineCount(''), lineCount('a'), lineCount('a\n'), lineCount('\n'), lineCount('a\n\nb')]).toEqual([0, 1, 1, 1, 3])
	})

	it('the curve form refuses what the chain refuses, and accepts the contract’s good case', () => {
		const form = (over: Record<string, unknown>) =>
			createCurveTokenSchema.safeParse({
				name: 'Fresh Name',
				symbol: 'FRSH',
				description: 'Two lines,\nboth fine.',
				image: { size: 10, type: 'image/png' },
				external_links: { website: '', telegram: '', twitter: '', discord: '', tokenomics: '' },
				first_buy: '',
				accept_terms: true,
				...over,
			}).success
		expect(form({})).toBe(true)
		expect(form({ name: 'Pepe 2' })).toBe(true)
		expect(form({ name: '=1+1' })).toBe(false)
		expect(form({ name: 'Wrapped Vara' })).toBe(false)
		expect(form({ symbol: 'USDT' })).toBe(false)
		expect(form({ description: 'zero​width' })).toBe(false)
		expect(form({ external_links: { website: 'https://tokenator.club@evil.example/x', telegram: '', twitter: '', discord: '', tokenomics: '' } })).toBe(false)
		expect(form({ external_links: { website: '', telegram: '@tokenator_fan', twitter: '@fan', discord: '', tokenomics: '' } })).toBe(true)
	})

	it('the Classic form applies the same name and symbol rules, which the new Classic factory enforces (P3-11)', () => {
		const classic = (over: Record<string, unknown>) =>
			createTokenSchema.safeParse({
				name: 'Fresh Name',
				symbol: 'FRSH',
				decimals: 12,
				description: 'A token',
				image: { size: 10, type: 'image/png' },
				external_links: { website: '', telegram: '', twitter: '', discord: '', tokenomics: '' },
				initial_supply: 1000,
				max_supply: 2000,
				...over,
			}).success
		expect(classic({})).toBe(true)
		for (const name of ['Wrapped Vara', 'Vara', 'Gear Foundation Fan', '9ear', 'Tokenator Fans', ' Leading space', '=1+1', 'Café', 'x'.repeat(65)])
			expect(classic({ name }), name).toBe(false)
		for (const symbol of ['USDT', 'WETH', 'S0L', 'A B', 'SEVENTEENCHARSXXX', ''])
			expect(classic({ symbol }), symbol).toBe(false)
		// What the shared rules allow is allowed for Classic too (it used to refuse digits and punctuation).
		for (const name of ['Pepe 2', "Rock 'n' Roll!", 'A', 'Solar Cat']) expect(classic({ name }), name).toBe(true)
		expect(classic({ symbol: 'P2' })).toBe(true)
	})

	it('maps every rule error to readable text, and the launch hook checks before signing', async () => {
		for (const key of ['BadName', 'BadSymbol', 'ReservedName', 'BadLink', 'LinkTooLong', 'BadDescription', 'NameTaken', 'SymbolTaken'])
			expect(explainContractError(`panicked with '${key}'`), key).toBe(CONTRACT_ERRORS[key])
		const { readFileSync } = await import('node:fs')
		const hook = readFileSync(`${__dirname}/../src/lib/sails/use-launchpad.ts`, 'utf8')
		expect(hook).toMatch(/launchMetaError\(meta\)/)
	})
})
