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
  assert.equal(sanitizeUrl('https://x/' + 'a'.repeat(1000)).length, 256)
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
