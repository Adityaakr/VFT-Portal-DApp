// The sanitizer every chain-sourced string goes through (node --test, no DB needed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_RAW_JSON_LENGTH, cleanText, sanitizeDescription, sanitizeName, sanitizeOptionalUrl, sanitizeReason,
  sanitizeSymbol, sanitizeUrl, stripForbidden, toRawJson,
} from '../lib/sanitize.js'

const FORBIDDEN = /[\u0000-\u001F\u007F-\u009F‪-‮⁦-⁩]/

test('NUL, C0, DEL, C1 and bidi controls are stripped', () => {
  assert.equal(sanitizeName('Do\u0000ge'), 'Doge')
  assert.equal(sanitizeName('a\u0001b\u001Fc\u007Fd\u0080e\u009Ff'), 'abcdef')
  assert.equal(sanitizeName('safe‮gnp.exe'), 'safegnp.exe')
  assert.equal(sanitizeName('‪a‫b‬c‭d⁦e⁧f⁨g⁩h'), 'abcdefgh')
  let all = ''
  for (let c = 0; c <= 0x2100; c++) all += String.fromCharCode(c)
  assert.equal(FORBIDDEN.test(stripForbidden(all)), false)
  // ordinary text, accents, CJK and emoji survive
  assert.equal(sanitizeName('Dogé 犬 🐕'), 'Dogé 犬 🐕')
})

test('line breaks drop out of single-line fields and become spaces in text', () => {
  assert.equal(sanitizeName('a\nb\tc'), 'abc')
  assert.equal(sanitizeDescription('line one\r\nline two\tend'), 'line one line two end')
  assert.equal(sanitizeReason('panic:\n\u0000boom'), 'panic: boom')
})

test('lengths are capped in characters', () => {
  assert.equal(sanitizeName('n'.repeat(1000)).length, 64)
  assert.equal(sanitizeSymbol('S'.repeat(1000)).length, 16)
  assert.equal(sanitizeUrl('https://x/' + 'a'.repeat(246)).length, 256)
  assert.equal(sanitizeUrl('https://x/' + 'a'.repeat(247)), '') // a cut link would point elsewhere
  const d = sanitizeDescription('d'.repeat(5000))
  assert.equal(d.length, 500)
  assert.ok(d.endsWith('…'))
  assert.equal(sanitizeDescription('d'.repeat(500)), 'd'.repeat(500))
  // a cut never splits a surrogate pair
  const emoji = sanitizeSymbol('🐕'.repeat(40))
  assert.equal(Array.from(emoji).length, 16)
  assert.equal(emoji, '🐕'.repeat(16))
  // controls do not count towards the cap
  assert.equal(sanitizeSymbol('\u0000'.repeat(100) + 'ABC'), 'ABC')
})

test('odd inputs never throw', () => {
  assert.equal(sanitizeName(undefined), '')
  assert.equal(sanitizeName(null), '')
  assert.equal(sanitizeName(42), '42')
  assert.equal(sanitizeOptionalUrl(null), null)
  assert.equal(sanitizeOptionalUrl(undefined), null)
  assert.equal(sanitizeOptionalUrl('https://a\u0000.b'), 'https://a.b')
  assert.equal(sanitizeOptionalUrl(''), null)
  assert.equal(cleanText('\uD83D', 10), '�')
  assert.equal(cleanText('x', 0), '')
})

test('raw JSON: bigints, stripped strings, valid JSON within the cap', () => {
  const raw = toRawJson({ type: 'Launched', name: 'a\u0000b‮c', v0: 10n ** 30n, to: ['0x01'] })
  assert.deepEqual(JSON.parse(raw), { type: 'Launched', name: 'abc', v0: '1' + '0'.repeat(30), to: ['0x01'] })
  assert.equal(raw.includes('\\u0000'), false)

  const big = toRawJson({ type: 'TransferredToUsers', to: Array.from({ length: 5000 }, (_, i) => '0x' + i.toString(16).padStart(64, '0')) })
  assert.ok(big.length <= MAX_RAW_JSON_LENGTH)
  const parsed = JSON.parse(big)
  assert.equal(parsed.truncated, true)
  assert.ok(parsed.length > MAX_RAW_JSON_LENGTH)
  assert.ok(parsed.head.startsWith('{"type":"TransferredToUsers"'))

  // a head full of quotes and backslashes is escaped again and must still fit
  const nasty = toRawJson({ s: '"\\'.repeat(20000) })
  assert.ok(nasty.length <= MAX_RAW_JSON_LENGTH)
  assert.equal(JSON.parse(nasty).truncated, true)
  assert.equal(toRawJson(undefined), 'null')
})

test('invisible and format characters, separators and fillers are stripped (P4B-05)', () => {
  const invisible = [
    '\u200B', '\u200C', '\u200D', '\u200E', '\u200F', '\u061C', '\u2060', '\u2061', '\u2062', '\u2063', '\u2064',
    '\uFEFF', '\u00AD', '\u180E', '\uFFF9', '\uFFFA', '\uFFFB', '\u2028', '\u2029', '\u115F', '\u1160', '\u3164',
    '\uFFA0', '\u2800', '\u034F', '\u{E0001}', '\u{E0041}', '\u{E007F}',
  ]
  for (const c of invisible) assert.equal(sanitizeName(`Do${c}ge`), 'Doge', `U+${c.codePointAt(0).toString(16)}`)
  // a name made only of invisible characters is empty, so it cannot pass for another
  assert.equal(sanitizeName(invisible.join('')), '')
  assert.equal(sanitizeSymbol('\u3164\u3164'), '')
  // line and paragraph separators break words in text, like a newline
  assert.equal(sanitizeDescription('one\u2028two\u2029three'), 'one two three')
  // odd spaces become one plain space
  assert.equal(sanitizeName('Doge\u00A0\u2003\u3000Coin'), 'Doge Coin')
  assert.equal(sanitizeName('  Doge   Coin  '), 'Doge Coin')
  // canonically equal spellings are stored the same way
  assert.equal(sanitizeName('Doge\u0301'), sanitizeName('Dog\u00E9'))
})

test('stacked combining marks are capped; ordinary accents and scripts survive (P4B-05)', () => {
  const zalgo = 'Z' + '\u0336\u0335\u0334\u0337\u0338\u0321\u0322\u0327\u0328\u031B'.repeat(10) + 'algo'
  const out = sanitizeName(zalgo)
  assert.equal(out, 'Z\u0336\u0335\u0334\u0337algo')
  assert.equal(stripForbidden('a' + '\u0301'.repeat(50)), 'a' + '\u0301'.repeat(4))
  for (const ok of ['Tiếng Việt', 'ภาษาไทย', 'हिन्दी', 'שָׁלוֹם', 'العربية', 'Dogé 犬 🐕', '❤\uFE0F']) assert.equal(sanitizeName(ok), ok.normalize('NFC'))
})

test('links: only https:// and ipfs:// are kept (P4B-05)', () => {
  for (const ok of ['https://tokenator.club/x?y=1', 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG', 'HTTPS://X.COM/a', 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'])
    assert.equal(sanitizeUrl(ok), ok)
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'http://x.com', 'ftp://x', '//x.com', 'x.com', 'https://', 'https:// x.com', 'vbscript:x', 'ipfs:/x', ' javascript:alert(1)'])
    assert.equal(sanitizeUrl(bad), '', bad)
  assert.equal(sanitizeOptionalUrl('javascript:alert(1)'), null)
  // characters hidden inside a scheme are stripped first, then the scheme is checked
  assert.equal(sanitizeUrl('java\u200Bscript:alert(1)'), '')
  assert.equal(sanitizeUrl('ht\u200Btps://x.com'), 'https://x.com')
})
