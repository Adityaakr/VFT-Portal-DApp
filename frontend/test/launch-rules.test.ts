import { describe, expect, it } from 'vitest'

import {
	checkLink,
	checkLinkAs,
	descriptionOk,
	launchMetaError,
	lineCount,
	nameKey,
	nameOk,
	nameReserved,
	RESERVED_BRANDS,
	RESERVED_TICKERS,
	skeleton,
	symbolKey,
	symbolOk,
	symbolReserved,
	TICKER_AFFIXES,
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
		// rn/m, vv/w and 5/s no longer merge keys (RCC-03); a name of filler words only is its own key
		expect(nameKey('Burn')).not.toBe(nameKey('Bum'))
		expect(nameKey('Vvave')).not.toBe(nameKey('Wave'))
		expect(nameKey('Level 5')).not.toBe(nameKey('Levels'))
		expect(nameKey('Breathe')).not.toBe(nameKey('Brea'))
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
		// A brand is refused anywhere in a name now (RCC-01).
		expect(nameReserved('My Vara Coin')).toBe(true)
	})

	// contracts/launchpad/names/tests/recheck_c_names.rs, `s3_plan_5_5_impersonation_and_honest_sets`
	// and the inverted re-check PoCs (RCC-01 to RCC-04).
	it('refuses impersonations and accepts honest names like name_reserved / symbol_reserved', () => {
		for (const name of ['Bitcoin', 'USD Coin', 'OfficialVara', 'Vara Classic', 'xVARA', 'Staked VARA', 'RealUSDT', 'Bridged USDT', 'Wrapped BTC', 'Solana', 'Wrapped Dot', 'Real Sol', 'xDOT', 'ETH2', 'Bit Coin', 'Dot Coin', 'Gear Token', 'Polkadot Dress', 'Tetherball'])
			expect(nameReserved(name), name).toBe(true)
		for (const symbol of ['VARAX', 'XVARA', 'USDTV', 'WETH2', 'DOT', 'XDOT', 'DOT2', 'SOL', 'GEAR', 'STDOT', 'WBTC', 'BTC']) expect(symbolReserved(symbol), symbol).toBe(true)
		for (const name of ['Dot', 'The Dot', 'Gear', 'Sol', 'Ada', '50L', 'Polka Dot', 'Polka Dots', 'Gear Technology', 'Burn', 'Bum', 'Pepe', 'Moon Cat']) expect(nameReserved(name), name).toBe(false)
		expect([symbolReserved('CAT5'), symbolReserved('CATS')]).toEqual([false, false])
		expect(symbolKey('CAT5')).not.toBe(symbolKey('CATS'))
		for (const text of ['\u2764\uFE0F', '\u26A0\uFE0F', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}']) expect(descriptionOk(text), text).toBe(true)
		for (const text of ['\u200Dlead', 'a\u200D\u200D\u200Db', 'a \uFE0F', '\uFE0E']) expect(descriptionOk(text), JSON.stringify(text)).toBe(false)
	})

	// contracts/launchpad/names/tests/g3_names_cases.rs and recheck_c_names.rs, stream G4-names: the
	// re-check's stricter rules (RCC-02), the honest names and collisions G3 found (G3-C-01), and the
	// remaining link and description cases (RCC-05).
	it('refuses glued brand look-alikes and staked tickers, and keys look-alike numbers as numbers (G5-C-01..03, G6)', () => {
		// G5-C-01: a part set apart by case or digits, and doubled letters anywhere.
		for (const n of ['VaaraCat', 'Vaara2', 'XVaara', 'RivvrSwap', 'TeetherCash', 'KusammaInu', 'Binanse2', 'EtheriumCat']) expect(nameReserved(n)).toBe(true)
		for (const n of ['Triple', 'Grapple', 'Rippling', 'Solanum', 'Christiana', 'Cardamom', 'McDonald', 'iPhone']) expect(nameReserved(n)).toBe(false)
		expect(nameReserved('Etheriumx')).toBe(false) // residual: no change of case or digit
		// G5-C-02: symbols ending with a ticker, beginning with a strong one, real prefixes.
		for (const s of ['OSETH', 'EZETH', 'ANKRETH', 'SOLVBTC', 'PUMPBTC', 'BTCPUMP', 'BNBCHAIN', 'JUPSOL', 'BONKSOL', 'XCDOT', 'CDAI', 'WXDAI', 'TEETH']) {
			expect(symbolReserved(s)).toBe(true)
		}
		for (const s of ['INF', 'XRPLEDGER', 'ETHICS', 'METHOD', 'NADA', 'DOTS']) expect(symbolReserved(s)).toBe(false)
		expect(nameReserved('Kenneth')).toBe(false)
		// G5-C-03: look-alike numbers and glued numbers of two digits or more.
		for (const [a, b] of [['1984', 'I984'], ['420', '42O'], ['2008', '2OO8'], ['Area 51', 'Area 5l'], ['Route 66', 'Route66'], ['Agent 47', 'Agent47']]) {
			expect(nameKey(a)).toBe(nameKey(b))
		}
		expect(symbolKey('1OOO')).toBe(symbolKey('1000'))
		expect(nameKey('P3P3')).toBe(nameKey('Pepe'))
		expect(nameKey('L0L')).toBe(nameKey('Lol'))
		expect(nameKey('Pepe2')).not.toBe(nameKey('Pepe 2')) // residual: one digit may be a look-alike letter
		expect(nameKey('Route 66')).not.toBe(nameKey('Route 88'))
	})

	it('applies the stricter reserved rules and keeps the honest names of G3-C-01 (G4)', () => {
		for (const name of ['Vaara', 'Ether', 'Teether', 'Etherium', 'Binanse', 'B.T.C', 'Wrapped B.T.C', 'E T H', 'Bit Coins', 'Gear Technologies', 'sBTC', 'cbBTC', 'wstETH', 'jitoSOL', 'vDOT', 'DOTs', 'Btcat'])
			expect(nameReserved(name), name).toBe(true)
		for (const symbol of ['BTCB', 'SBTC', 'WSTETH', 'MSOL', 'LDOT', 'XETHX', 'WWDOT', 'VAARA']) expect(symbolReserved(symbol), symbol).toBe(true)
		for (const name of ['Dai', 'Samurai Dai', 'Dal Makhani', 'Bellwether', 'Wada', 'Stada', 'Xada', 'Seth', 'Teeth', 'Ethan', 'Finance', 'Triple', 'Locksmith', 'Ethereal', 'Gear Technology', 'Polka Dots'])
			expect(nameReserved(name), name).toBe(false)
		for (const symbol of ['DOTS', 'ADAM', 'GEARS', 'SOLAR', 'ETHAN']) expect(symbolReserved(symbol), symbol).toBe(false)
		for (const [a, b] of [['Route 66', 'Route 88'], ['1984', '1964'], ['Agent 86', 'Agent 68'], ['Cat 2', 'Catz']]) expect(nameKey(a), `${a} / ${b}`).not.toBe(nameKey(b))
		for (const copy of ['ThePepe', 'RealPepe', 'OfficialPepe', 'TokenPepe']) expect(nameKey(copy), copy).toBe(nameKey('Pepe'))
		expect(nameKey('Theory')).not.toBe(nameKey('Ory'))
		for (const link of ['https://127.0.0.1.nip.io/x', 'https://localtest.me/', 'https://a.localhost/', 'https://metadata.google.internal/', 'https://printer.local/', 'https://10.0.0.1.example.com/'])
			expect(checkLink(link, true), link).toBe('BadLink')
		expect(checkLinkAs('https://evil.example/invite', 'discord')).toBe('BadLink')
		expect(checkLinkAs('https://discord.gg/tokenator', 'discord')).toBeNull()
		for (const text of ['\u00A0\u00A0', '\u3000', '\n\n', '\uFFFC', '\uFFFD', 'a\u{1D173}b', 'a\u{1BCA0}b', `a${'\u0489'.repeat(3)}`]) expect(descriptionOk(text), JSON.stringify(text)).toBe(false)
		for (const text of ['', '\u0E17\u0E35\u0E48', '\u05D0\u05B0\u05B0\u05B0']) expect(descriptionOk(text), JSON.stringify(text)).toBe(true)
	})

	it('checks each link with its own rules, like check_link_as (RCC-05)', () => {
		for (const link of ['https://127.0.0.1/x', 'https://0x7f.1/x', 'https://xn--80ak6aa92e.com/x', 'https://a.1b/x', 'https://a.b/x']) expect(checkLink(link, false), link).toBe('BadLink')
		expect(checkLinkAs('https://t.me/pepe', 'telegram')).toBeNull()
		expect(checkLinkAs('https://evil.example/pepe', 'telegram')).toBe('BadLink')
		expect(checkLinkAs('https://x.com/pepe', 'twitter')).toBeNull()
		expect(checkLinkAs('https://twitter.com.evil.example/pepe', 'twitter')).toBe('BadLink')
		expect(launchMetaError(meta({ telegram: 'https://evil.example/join' }))).toBe('BadLink')
		expect(launchMetaError(meta({ telegram: 'https://t.me/join', twitter: 'https://x.com/j' }))).toBeNull()
	})

	// The full differential check runs the contract crate's corpus when it is given:
	//   RC_CORPUS_OUT=/tmp/names-corpus.tsv cargo test --release -p tokenator-names --test recheck_c_names \
	//     recheck_c_write_frontend_parity_corpus   (in contracts/launchpad)
	//   NAMES_PARITY_CORPUS=/tmp/names-corpus.tsv pnpm test
	it.skipIf(!process.env.NAMES_PARITY_CORPUS)('agrees with the contract crate on its parity corpus', async () => {
		const { readFileSync } = await import('node:fs')
		const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
		const fromHex = (h: string) => decoder.decode(Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16)))
		const port: Record<string, (s: string) => string> = {
			name_ok: (s) => String(nameOk(s)),
			symbol_ok: (s) => String(symbolOk(s)),
			name_key: nameKey,
			symbol_key: symbolKey,
			name_reserved: (s) => String(nameReserved(s)),
			symbol_reserved: (s) => String(symbolReserved(s)),
			link: (s) => checkLink(s, false) ?? 'ok',
			image: (s) => checkLink(s, true) ?? 'ok',
			telegram: (s) => checkLinkAs(s, 'telegram') ?? 'ok',
			twitter: (s) => checkLinkAs(s, 'twitter') ?? 'ok',
			discord: (s) => checkLinkAs(s, 'discord') ?? 'ok',
			website: (s) => checkLinkAs(s, 'website') ?? 'ok',
			tokenomics: (s) => checkLinkAs(s, 'tokenomics') ?? 'ok',
			description: (s) => String(descriptionOk(s)),
		}
		const differences: string[] = []
		for (const line of readFileSync(process.env.NAMES_PARITY_CORPUS!, 'utf8').split('\n')) {
			if (!line) continue
			const [kind, hex, contract] = line.split('\t')
			const input = fromHex(hex)
			if (port[kind](input) !== contract) differences.push(`${kind} ${JSON.stringify(input)}`)
		}
		expect(differences.slice(0, 10)).toEqual([])
		expect(differences.length).toBe(0)
	}, 300_000)

	// contracts/launchpad/names/src/lib.rs, unit test `m07_reviewed_lists_and_look_alikes`.
	it('matches the reviewed reserved lists and look-alike digits of the shared names crate (M-07)', () => {
		expect(skeleton('9EAR')).toBe(skeleton('gear'))
		expect(skeleton('2ebra')).toBe(skeleton('zebra'))
		expect(skeleton('6oo6')).toBe(skeleton('boob'))
		for (const reserved of ['WUSDC', 'wUSDT', 'WETH', 'W8TC', 'DAI', 'KSM', 'S0L', 'BNB', 'XRP', 'ADA', '9ear', 'Gear'])
			expect(symbolReserved(reserved), reserved).toBe(true)
		for (const name of ['Gear Foundation Fan', 'Supporters DAO Club', 'Vara Bridge Coin', 'VaraEth', 'Kusama Kat', 'Binance Moon'])
			expect(nameReserved(name), name).toBe(true)
		// Ordinary names that merely contain a short reserved ticker stay allowed.
		for (const name of ['Solar Cat', 'Adam', 'Ethan Dog', 'Daisy', 'Dotty', 'Gearbox Hero']) expect(nameReserved(name), name).toBe(false)
		// The filler words never hide a reserved name.
		expect(nameReserved('The Official Vara Token')).toBe(true)
		expect(nameKey('Pepe Coin')).toBe(nameKey('PEPE-OFFICIAL'))
		expect(nameKey('D0GECOIN')).toBe(nameKey('Doge'))
		expect([RESERVED_BRANDS.length, RESERVED_TICKERS.length, TICKER_AFFIXES.length]).toEqual([23, 14, 12])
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
		// G4 (RCC-05): Discord's own hosts only, with a message that says so; private hosts refused.
		const links = (over: Record<string, string>) => ({ external_links: { website: '', telegram: '', twitter: '', discord: '', tokenomics: '', ...over } })
		expect(form(links({ discord: 'https://discord.gg/tokenator' }))).toBe(true)
		const evil = createCurveTokenSchema.safeParse({
			name: 'Fresh Name',
			symbol: 'FRSH',
			description: 'A token',
			image: { size: 10, type: 'image/png' },
			first_buy: '',
			accept_terms: true,
			...links({ discord: 'https://discord.gg.evil.example/x' }),
		})
		expect(evil.success).toBe(false)
		expect(evil.error?.issues.map((i) => i.message)).toContain('Use an https:// link on discord.gg, discord.com, discordapp.com')
		expect(form(links({ website: 'https://127.0.0.1.nip.io/' }))).toBe(false)
		expect(form(links({ tokenomics: 'https://printer.local/doc' }))).toBe(false)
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
		// `Gear` (and its look-alike `9ear`) is an ordinary word and a fine name since RCC-03; it stays
		// refused as a symbol.
		expect(classic({ name: '9ear' })).toBe(true)
		expect(classic({ symbol: '9EAR' })).toBe(false)
		for (const name of ['Wrapped Vara', 'Vara', 'Gear Foundation Fan', 'Tokenator Fans', ' Leading space', '=1+1', 'Café', 'x'.repeat(65)])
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
