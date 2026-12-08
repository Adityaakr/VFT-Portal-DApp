// G5 (independent adversarial review of 93cb9b6, sub-review "names"): the frontend port of the
// names rules (src/lib/curve/launch-rules.ts) against the contract crate, on the G5 corpus that
// contracts/launchpad/names/tests/g5_names_attacks.rs (`g5_write_parity_corpus`) writes: every
// G5 attack input, /usr/share/dict/words and propernames (as written, Title-case, capitals),
// 100 000 random pairs with tickers and filler words, G5 links and descriptions.
//   G5_CORPUS=<path> pnpm -C frontend exec vitest run test/g5_names_parity.test.ts
// Default path: tokenator-g5-corpus.tsv in the system's temp directory, where the Rust test writes
// it by default. Skipped when the file is missing. Ported by stream G6-names (G5 Appendix B.6);
// the corpus now also holds the G5-C-01..03 fixes' edge cases.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { checkLink, checkLinkAs, descriptionOk, nameKey, nameOk, nameReserved, symbolKey, symbolOk, symbolReserved } from '@/lib/curve/launch-rules'

const corpus = process.env.G5_CORPUS ?? join(tmpdir(), 'tokenator-g5-corpus.tsv')

describe('G5 names parity', () => {
	it.skipIf(!existsSync(corpus))('agrees with the contract crate on the G5 corpus', () => {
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
		const perKind: Record<string, number> = {}
		let cases = 0
		for (const line of readFileSync(corpus, 'utf8').split('\n')) {
			if (!line) continue
			const [kind, hex, contract] = line.split('\t')
			const input = fromHex(hex)
			cases += 1
			perKind[kind] = (perKind[kind] ?? 0) + 1
			const got = port[kind](input)
			if (got !== contract) differences.push(`${kind} ${JSON.stringify(input)}: contract ${contract}, frontend ${got}`)
		}
		const summary = `G5 parity: ${cases} cases ${JSON.stringify(perKind)}; ${differences.length} differences ${JSON.stringify(differences.slice(0, 20))}`
		console.log(summary)
		// Evidence for the record (vitest may hide the console of a passing test).
		writeFileSync(`${corpus}.result.txt`, `${summary}\n`)
		expect(differences.slice(0, 20)).toEqual([])
		expect(cases).toBeGreaterThan(1_000_000)
	}, 600_000)

	// A JS string can hold a lone surrogate; Rust's String cannot. The client encodes the text as
	// UTF-8 (TextEncoder), which turns it into U+FFFD, a character the contract refuses.
	it('lone surrogates: the form accepts what the chain receives as U+FFFD', () => {
		const text = 'gm \uD83D frens'
		const bytes = new TextEncoder().encode(text)
		const onChain = new TextDecoder().decode(bytes)
		const line = `G5 lone surrogate: descriptionOk(form text) = ${descriptionOk(text)}; UTF-8 bytes ${Buffer.from(bytes).toString('hex')}; descriptionOk(text the chain decodes) = ${descriptionOk(onChain)}`
		console.log(line)
		writeFileSync(`${corpus}.surrogate.txt`, `${line}\n`)
		expect(descriptionOk(text)).toBe(true)
		expect(onChain.includes('�')).toBe(true)
		expect(descriptionOk(onChain)).toBe(false)
	})
})
