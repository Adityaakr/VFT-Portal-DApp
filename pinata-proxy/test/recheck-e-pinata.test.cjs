// Re-check slice E, pinata-proxy: M-25 / P4B-11, P4B-10, P4B-13, P4B-14, P4B-15 and R-14..R-16.
// The REAL service runs (dist/main.js, DEPLOY_ENV=production, Turnstile on) on localhost; Pinata
// and Cloudflare are answered by recheck/stub-net.cjs. TRUST_PROXY_HOPS=1, so the test speaks for
// many client addresses through X-Forwarded-For, as the hosting edge would.
//
// Ported from the re-check package (audit-mythos/e/rc-e-pinata.test.cjs). Stream S5 inverted
// RCE-06, RCE-09, RCE-10, RCE-11 and the RCE-12 config cases: each asserted the finding and now
// asserts the fix. The P4B / R-14..R-16 verification rows are kept as written.
// Run: npm run build && node --test test/recheck-e-pinata.test.cjs   (npm test runs it too)
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const zlib = require('node:zlib')
const { PROXY, startProxy, upload, slowUpload, multipart, sleep, GIF, signedCookie } = require('./recheck/_proxy.cjs')
const dist = (m) => require(path.join(PROXY, 'dist', m))
const sharp = require(require.resolve('sharp', { paths: [PROXY] }))

const pool = async (jobs, width) => { let i = 0; await Promise.all(Array.from({ length: width }, async () => { while (i < jobs.length) await jobs[i++]() })) }
const tally = (other, r) => { const k = (() => { try { return JSON.parse(r.text).code ?? r.status } catch { return r.status } })(); other[k] = (other[k] ?? 0) + 1 }

test('RCE-06a inverted: one IPv6 /48 gets a fiftieth of the shared budget; an honest client afterwards is not limited (defaults)', async () => {
  const proxy = await startProxy(4710)
  try {
    let ok = 0
    const other = {}
    const jobs = []
    for (let i = 0; i < 20; i++) for (let n = 0; n < 50; n++) jobs.push(async () => { const r = await upload(4710, GIF, { ip: `2001:db8:a0:${n.toString(16)}::1` }); if (r.status === 201) ok++; else tally(other, r) })
    await pool(jobs, 6)
    console.log(`RECHECK RCE-06a one /48 (2001:db8:a0::/48), 50 of its /64s x 20 uploads: ${ok} accepted; refused: ${JSON.stringify(other)}`)
    assert.equal(ok, 20, 'a fiftieth of MAX_UPLOADS_PER_DAY (1 000)')
    // G3 review (RCE-09): the /48 also has 600 attempts an hour, so its last 400 requests are refused
    // before the daily check
    assert.equal(other.RATE_LIMITED, 1000 - 600)
    assert.equal(other.DAILY_CLIENT_LIMIT, 600 - 20)
    assert.doesNotMatch(proxy.output(), /daily soft cap reached/)
    const honest = []
    for (let i = 0; i < 3; i++) honest.push(await upload(4710, GIF, { ip: '203.0.113.77' }))
    console.log(`RECHECK RCE-06a an honest client afterwards (one IPv4 address): ${honest.map((r) => r.status).join(', ')}`)
    assert.deepEqual(honest.map((r) => r.status), [201, 201, 201])
    const more = await upload(4710, GIF, { ip: '2001:db8:a0:ffff::1' })
    console.log(`RECHECK RCE-06a the same /48 from a fresh /64: HTTP ${more.status} ${more.text}`)
    assert.equal(more.status, 429)
  } finally { await proxy.stop() }
})

test('RCE-06b inverted: ten /48s no longer reach the ceiling (daily numbers / 10); everyone else still uploads', async () => {
  const proxy = await startProxy(4711, { MAX_UPLOADS_PER_DAY: '100', HARD_MAX_UPLOADS_PER_DAY: '1000' })
  try {
    let ok = 0
    const other = {}
    const up = (ip) => async () => { const r = await upload(4711, GIF, { ip }); if (r.status === 201) ok++; else tally(other, r) }
    const jobs = []
    for (let i = 0; i < 20; i++) for (let n = 0; n < 5; n++) jobs.push(up(`2001:db8:b0:${n.toString(16)}::1`))
    for (let net = 1; net <= 9; net++) for (let i = 0; i < 2; i++) for (let n = 0; n < 50; n++) jobs.push(up(`2001:db8:b${net}:${n.toString(16)}::1`))
    await pool(jobs, 6)
    console.log(`RECHECK RCE-06b ten /48s of one /32, 5 + 9 x 50 /64s: ${ok} uploads accepted (was 999 of the 1 000 ceiling); refused: ${JSON.stringify(other)}`)
    assert.equal(ok, 10, 'a tenth of MAX_UPLOADS_PER_DAY for the /32')
    const victim = await upload(4711, GIF, { ip: '198.51.100.200' })
    console.log(`RECHECK RCE-06b next honest user (new address, valid token): HTTP ${victim.status}`)
    assert.equal(victim.status, 201)
  } finally { await proxy.stop() }
})

test('RCE-06c: a fifth of the budget is kept for returning clients; a fresh cookie or none does not reach it', async () => {
  // The soft-cap share per client is lifted so that only the ceiling and its reserve are in play.
  const proxy = await startProxy(4712, { MAX_UPLOADS_PER_DAY: '10', HARD_MAX_UPLOADS_PER_DAY: '100', UPLOADS_PER_IP_AFTER_DAILY_SOFT_CAP: '100' })
  try {
    let ok = 0
    const other = {}
    let issued
    const jobs = []
    // Fresh clients (IPv4: no network share, 20 an hour each) fill 80 of the 100.
    for (let i = 0; i < 20; i++) for (let a = 0; a < 5; a++) jobs.push(async () => {
      const r = await upload(4712, GIF, { ip: `198.18.7.${a}` })
      if (r.status === 201) { ok++; issued ??= r.setCookie?.[0] } else tally(other, r)
    })
    await pool(jobs, 2)
    console.log(`RECHECK RCE-06c fresh clients: ${ok} accepted of a ceiling of 100; refused: ${JSON.stringify(other)}; cookie issued: ${issued?.replace(/=v1\.[^;]+/, '=v1.…')}`)
    assert.equal(ok, 80)
    assert.match(issued, /^tku=v1\.[0-9a-z]+\.[0-9a-f]{16}\.[\w-]{43}; Max-Age=2592000; Path=\/files; HttpOnly; Secure; SameSite=None$/)
    const none = await upload(4712, GIF, { ip: '198.18.8.1' })
    const fresh = await upload(4712, GIF, { ip: '198.18.8.2', cookie: issued.split(';')[0] })
    const forged = await upload(4712, GIF, { ip: '198.18.8.3', cookie: signedCookie(25 * 3600_000).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) })
    const aged = await upload(4712, GIF, { ip: '198.18.8.4', cookie: signedCookie(25 * 3600_000) })
    console.log(`RECHECK RCE-06c no cookie: ${none.status}; cookie issued just now: ${fresh.status}; forged: ${forged.status}; cookie 25 h old: ${aged.status} (no new cookie: ${aged.setCookie === undefined})`)
    assert.equal(none.status, 503)
    assert.equal(fresh.status, 503)
    assert.equal(forged.status, 503)
    assert.equal(aged.status, 201)
    assert.equal(aged.setCookie, undefined, 'a valid cookie is never re-issued')
  } finally { await proxy.stop() }
})

test('RCE-09 inverted: slow bodies hold reading slots only; an honest upload gets an upload slot', async () => {
  // UPLOAD_BODY_TIMEOUT_MS=3000 as in the re-check's run (a small body gets 3 s anyway).
  const proxy = await startProxy(4620, { UPLOAD_BODY_TIMEOUT_MS: '3000' })
  try {
    const body = multipart(GIF, { token: 'bad-token' })
    const rounds = []
    for (let round = 0; round < 3; round++) {
      const held = []
      for (let b = 0; b < 4; b++) for (let i = 0; i < 2; i++) held.push(slowUpload(4620, body, `192.0.2.${10 + b}`, 2600))
      await sleep(600)
      const honest = await upload(4620, GIF, { ip: '203.0.113.5' })
      const done = await Promise.all(held)
      rounds.push({ honest: `${honest.status}${honest.status === 201 ? '' : ` ${JSON.parse(honest.text).code}`}`, attacker: [...new Set(done.map((d) => `${d.status} after ${Math.round(d.ms / 100) / 10}s`))].join('; ') })
    }
    for (const [i, r] of rounds.entries()) console.log(`RECHECK RCE-09 round ${i + 1}: 4 buckets x 2 slow bodies -> honest upload: ${r.honest}; the slow requests ended: ${r.attacker}`)
    assert.ok(rounds.every((r) => r.honest === '201'), 'the honest upload is served every round (was 503 BUSY)')
    // Each slow body carried a refused token: TURNSTILE_FAIL_PENALTY (10) attempts each, so a
    // bucket without solved tokens has 120 / 11 = 10 tries an hour.
    const tries = []
    for (let i = 0; i < 12; i++) tries.push((await upload(4620, GIF, { ip: '192.0.2.77', token: 'bad' })).status)
    console.log(`RECHECK RCE-09 one bucket with refused tokens, 12 tries: ${tries.join(' ')}`)
    assert.deepEqual(tries.slice(0, 10), new Array(10).fill(403))
    assert.equal(tries[11], 429)
    const stalled = await slowUpload(4620, body, '192.0.2.99', Infinity)
    console.log(`RECHECK RCE-09 a body that never completes: ${stalled.status} after ${(stalled.ms / 1000).toFixed(1)} s (penalised: ${/not complete after/.test(proxy.output())})`)
    assert.ok(stalled.ms < 4000)
    assert.match(proxy.output(), /not complete after 3000 ms/)
    // The estimate this line printed (960 buckets) was wrong: bodies that failed in the upload
    // parser cost nothing, so 169 /64s of one /48 held every slot (G3 review, RCE-09). See
    // test/g4-rce06-09.test.cjs for what the charges and the per-/48 reading slots change.
    console.log('RECHECK RCE-09 at the defaults (16 reading slots, 2 per bucket and 4 per IPv6 /48, 3 s + 256 KiB/s per body, 10 or 20 attempts charged to the bucket and its /48 for a body that fails, misses its deadline or has no solved token): an IPv6 site holds at most 4 reading slots, so holding all 16 takes 4 /48s or 8 IPv4 addresses at a time, each spending its attempts at 10 to 20 per body')
  } finally { await proxy.stop() }
})

test('RCE-10 inverted: every file is refused or re-encoded to WebP pixels only; the GIF frame bomb and 40 MP are refused', async () => {
  const { inspectImage } = dist('image-check.js')
  const { reencodeImage } = dist('image-reencode.js')
  const seg = (marker, data) => { const len = Buffer.alloc(2); len.writeUInt16BE(data.length + 2); return Buffer.concat([Buffer.from([0xff, marker]), len, data]) }
  const jpegWith = (comment) => Buffer.concat([
    Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')), seg(0xfe, Buffer.from(comment)),
    seg(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x00, 0xff, 0xd9]),
  ])
  // The same comments in a JPEG libvips can decode (the skeleton above has no tables).
  const realJpeg = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 120, b: 200 } } }).jpeg().toBuffer()
  const realJpegWith = (comment) => Buffer.concat([realJpeg.subarray(0, 2), seg(0xfe, Buffer.from(comment)), realJpeg.subarray(2)])
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]) }
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const png = (w, h, extra = []) => { const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1; return Buffer.concat([SIG, chunk('IHDR', ihdr), ...extra, chunk('IDAT', zlib.deflateSync(Buffer.alloc(h * (1 + Math.ceil(w / 8))), { level: 9 })), chunk('IEND', Buffer.alloc(0))]) }
  const zipInPng = () => {
    const name = Buffer.from('a.txt'), data = Buffer.from('hello from inside a png')
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc(data), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc(data), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28)
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(30 + name.length + data.length, 16); eocd.writeUInt16LE(4 + 12 + 4 + 4, 20)
    return Buffer.concat([local, name, data, central, name, eocd])
  }
  const gifJs = Buffer.concat([
    Buffer.from('GIF89a'), Buffer.from('=\t1\n', 'latin1'), Buffer.from(';/*', 'latin1'),
    Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]), Buffer.from([2, 2, 0x4c, 0x01, 0]),
    Buffer.from([0x21, 0xfe]), (() => { const js = Buffer.from('*/;globalThis.RAN="script ran";//'); return Buffer.concat([Buffer.from([js.length]), js]) })(), Buffer.from([0]),
    Buffer.from([0x3b]),
  ])
  const gifBomb = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([1, 0, 1, 0, 0, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 0x30, 0x75, 0x30, 0x75, 0]), Buffer.from([2, 2, 0x4c, 0x01, 0]), Buffer.from([0x3b])])
  const PAYLOAD = /<svg|onload|onerror|<img|<meta|javascript:|globalThis|PK\x03\x04|hello from inside/i
  const cases = {
    'JPEG, comment <svg/onload=...> (no space before the handler)': jpegWith('<svg/onload=alert(document.domain)>'),
    'JPEG, comment <img ... onerror=> behind 301 characters of attributes': jpegWith(`<img src=x ${'a'.repeat(301)} onerror=alert(1)>`),
    'JPEG, comment <meta http-equiv=refresh> + <a href=javascript:>': jpegWith('<meta http-equiv=refresh content="0;url=https://evil.example/"><a href=javascript:alert(1)>x</a>'),
    'decodable JPEG, comment <svg/onload=...>': realJpegWith('<svg/onload=alert(document.domain)>'),
    'decodable JPEG, comment <img ... onerror=> behind 301 characters': realJpegWith(`<img src=x ${'a'.repeat(301)} onerror=alert(1)>`),
    'decodable JPEG, comment <meta http-equiv=refresh> + <a href=javascript:>': realJpegWith('<meta http-equiv=refresh content="0;url=https://evil.example/"><a href=javascript:alert(1)>x</a>'),
    'GIF that is also a JavaScript program': gifJs,
    'PNG with a ZIP archive in a chunk': png(1, 1, [chunk('ziPf', zipInPng())]),
    'GIF, logical screen 1x1, frame descriptor 30000x30000': gifBomb,
    'PNG 8192 x 4882 (40 megapixels)': png(8192, 4882),
  }
  const outcome = {}
  for (const [what, buf] of Object.entries(cases)) {
    const r = inspectImage(buf)
    let line
    if (!r.ok) line = `refused by the check (${r.reason})`
    else {
      try {
        const out = await reencodeImage(buf, r.type)
        assert.equal(out.buffer.toString('latin1', 8, 12), 'WEBP', what)
        assert.doesNotMatch(out.buffer.toString('latin1'), PAYLOAD, what)
        line = `re-encoded: ${out.type} ${out.width}x${out.height}, ${out.buffer.length} bytes, payload gone`
      } catch (e) {
        line = `refused at decode (${e.message.slice(0, 90)})`
      }
    }
    outcome[what] = line
    console.log(`RECHECK RCE-10 ${what}: ${line}, ${buf.length} bytes in`)
  }
  assert.match(outcome['GIF, logical screen 1x1, frame descriptor 30000x30000'], /^refused by the check \(GIF frame/)
  assert.match(outcome['PNG 8192 x 4882 (40 megapixels)'], /^refused by the check \(image too large/)
  for (const what of ['decodable JPEG, comment <svg/onload=...>', 'decodable JPEG, comment <img ... onerror=> behind 301 characters', 'decodable JPEG, comment <meta http-equiv=refresh> + <a href=javascript:>', 'PNG with a ZIP archive in a chunk'])
    assert.match(outcome[what], /^re-encoded: image\/webp/, what)
  // The first audit's polyglots: still refused.
  const old = {
    'jpeg magic + html': Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('<!doctype html><html><body><script>1</script></body></html>')]),
    'gif magic + javascript': Buffer.from('GIF89a/*\u0001\u0001*/=1;alert(document.domain)//'),
    'png magic + zip': Buffer.concat([SIG, Buffer.from('PK\u0003\u0004'), Buffer.alloc(64)]),
    'png 30000x30000': png(30000, 30000),
    'jpeg + <script> in a comment': jpegWith('<script>alert(1)</script>'),
    'valid gif + appended zip header': Buffer.concat([GIF, Buffer.from('PK\u0003\u0004hello')]),
  }
  for (const [what, buf] of Object.entries(old)) { const r = inspectImage(buf); console.log(`RECHECK P4B-10 (first audit) ${what}: ${r.ok ? 'ACCEPTED' : `refused (${r.reason})`}`); assert.equal(r.ok, false) }
  // Over HTTP, through the whole service: what reaches Pinata is a WebP without the markup.
  const proxy = await startProxy(4630)
  try {
    const r = await upload(4630, cases['decodable JPEG, comment <svg/onload=...>'], { type: 'image/jpeg', ip: '203.0.113.9' })
    const pinned = proxy.stubLog().find((l) => l.pinata)
    console.log(`RECHECK RCE-10 over HTTP: HTTP ${r.status}; handed to Pinata: ${pinned?.pinata} bytes starting ${JSON.stringify(pinned?.head)}, markup: ${pinned?.markup}`)
    assert.equal(r.status, 201)
    assert.match(pinned.head, /^RIFF....WEBP/s)
    assert.equal(pinned.markup, false)
    const skeleton = await upload(4630, cases['JPEG, comment <svg/onload=...> (no space before the handler)'], { type: 'image/jpeg', ip: '203.0.113.9' })
    console.log(`RECHECK RCE-10 over HTTP, the re-check's undecodable JPEG: HTTP ${skeleton.status} ${skeleton.text.slice(0, 120)}`)
    assert.equal(skeleton.status, 400)
    assert.equal(proxy.stubLog().filter((l) => l.pinata).length, 1)
  } finally { await proxy.stop() }
})

test('P4B-13, P4B-14, R-14, R-16 and what a client receives on each failure', async () => {
  const proxy = await startProxy(4640)
  const rows = []
  const row = async (what, p) => { const r = await p; rows.push(`| ${what} | ${r.status} | ${r.text.replace(/\|/g, '/').slice(0, 150)} |`); return r }
  try {
    assert.equal((await row('good upload', upload(4640, GIF, { ip: '203.0.113.1' }))).status, 201)
    assert.equal((await row('Origin: https://evil.example', upload(4640, GIF, { ip: '203.0.113.2', origin: 'https://evil.example' }))).status, 403)
    assert.equal((await row('Origin: null', upload(4640, GIF, { ip: '203.0.113.2', origin: 'null' }))).status, 403)
    assert.equal((await row('no Origin, no Referer (production)', upload(4640, GIF, { ip: '203.0.113.2', origin: '' }))).status, 403)
    assert.equal((await row('Origin: https://tokenator.club.evil.example', upload(4640, GIF, { ip: '203.0.113.2', origin: 'https://tokenator.club.evil.example' }))).status, 403)
    assert.equal((await row('no turnstileToken', upload(4640, GIF, { ip: '203.0.113.3', token: null }))).status, 403)
    assert.equal((await row('bad turnstileToken', upload(4640, GIF, { ip: '203.0.113.3', token: 'bad' }))).status, 403)
    assert.equal((await row('bad token + a file that is not an image (R-16: Turnstile first)', upload(4640, Buffer.from('not an image'), { ip: '203.0.113.3', token: 'bad' }))).status, 403)
    assert.equal((await row('good token + a file that is not an image', upload(4640, Buffer.from('GIF89a not an image'), { ip: '203.0.113.3' }))).status, 400)
    assert.equal((await row('declared image/svg+xml', upload(4640, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), { ip: '203.0.113.3', type: 'image/svg+xml' }))).status, 400)
    assert.equal((await row('5 MiB + 1 byte', upload(4640, Buffer.concat([GIF, Buffer.alloc(5 * 1024 * 1024)]), { ip: '203.0.113.4' }))).status, 413)
    const spoof = []
    for (let i = 0; i < 25; i++) spoof.push((await upload(4640, GIF, { ip: `6.6.6.6, 10.1.0.${i}` })).status)
    console.log(`RECHECK P4B-14 25 uploads from one socket with 25 X-Forwarded-For values (limit 20 per client): ${spoof.filter((s) => s === 201).length} accepted`)
    const fixed = []
    for (let i = 0; i < 25; i++) fixed.push((await upload(4640, GIF, { ip: `10.9.9.${i}, 203.0.113.250` })).status)
    console.log(`RECHECK P4B-14 25 uploads with a forged first entry and the proxy's entry last: ${fixed.filter((s) => s === 201).length} accepted, then ${fixed.at(-1)}`)
    assert.equal(fixed.filter((s) => s === 201).length, 20)
    console.log('RECHECK pinata-proxy answers (real service, production mode):\n| request | HTTP | body |\n|---|---|---|\n' + rows.join('\n'))
    assert.doesNotMatch(rows.join('\n') + proxy.output(), /PINATAKEY|PINATASECRET|0x4AAAAAAA/)
    assert.doesNotMatch(rows.join('\n'), /node_modules|at \w+ \(/)
  } finally { await proxy.stop() }
  const failing = await startProxy(4641, { PINATA_STUB: '401' })
  try {
    const r = await upload(4641, GIF, { ip: '203.0.113.1' })
    const logLine = failing.output().split('\n').find((l) => /failed to upload/.test(l)) ?? ''
    console.log(`RECHECK Pinata 401 echoing the keys -> client: HTTP ${r.status} ${r.text}; log: ${logLine.replace(/^.*ERROR/, 'ERROR').slice(0, 170)}`)
    assert.equal(r.status, 400)
    assert.doesNotMatch(r.text + failing.output(), /PINATAKEY|PINATASECRET/)
  } finally { await failing.stop() }
})

test('RCE-12 / RCE-06 inverted: what the service refuses to start with', async () => {
  const tryStart = async (env) => { try { const p = await startProxy(4650, env); await p.stop(); return 'started' } catch (e) { return String(e.message).replace(/\s+/g, ' ').slice(0, 170) } }
  const cases = {
    'no TURNSTILE_SECRET': [{ TURNSTILE_SECRET: '' }, /TURNSTILE_SECRET must be set in production/],
    'Cloudflare always-pass test secret': [{ TURNSTILE_SECRET: '1x0000000000000000000000000000000AA' }, /test secrets/],
    'no TRUST_PROXY_HOPS': [{ TRUST_PROXY_HOPS: '' }, /TRUST_PROXY_HOPS must be set/],
    'TRUST_PROXY_HOPS=6': [{ TRUST_PROXY_HOPS: '6' }, /from 0 to 5/],
    'ALLOW_UPLOADS_WITHOUT_TURNSTILE=true, no secret (was: started)': [{ TURNSTILE_SECRET: '', ALLOW_UPLOADS_WITHOUT_TURNSTILE: 'true' }, /ALLOW_UPLOADS_WITHOUT_TURNSTILE is not accepted in production/],
    'NODE_ENV and DEPLOY_ENV unset, no secret, no hops (was: started)': [{ NODE_ENV: '', DEPLOY_ENV: '', TURNSTILE_SECRET: '', TRUST_PROXY_HOPS: '' }, /DEPLOY_ENV must be "production" or "development"/],
    'DEPLOY_ENV=production alone, no secret': [{ NODE_ENV: '', TURNSTILE_SECRET: '' }, /TURNSTILE_SECRET must be set in production/],
    'UPLOAD_COOKIE_SECRET of 8 characters': [{ UPLOAD_COOKIE_SECRET: 'short123' }, /UPLOAD_COOKIE_SECRET must be at least 32/],
  }
  for (const [what, [env, want]] of Object.entries(cases)) {
    const got = await tryStart(env)
    console.log(`RECHECK config ${what}: ${got}`)
    assert.match(got, want, what)
  }
  assert.equal(await tryStart({}), 'started')
  assert.equal(await tryStart({ NODE_ENV: '', DEPLOY_ENV: 'development', TURNSTILE_SECRET: '', TRUST_PROXY_HOPS: '' }), 'started')
})

test('RCE-11 inverted: the attempt limiter costs the same per request with 9 000 or 40 000 live clients', () => {
  const { SlidingWindowLimiter } = dist('upload-limits.js')
  const run = (keys) => {
    const l = new SlidingWindowLimiter(120)
    const now = Date.now()
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < keys; i++) l.tryRecord(`2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::/64`, now)
    const build = Number(process.hrtime.bigint() - t0) / 1e6
    const t = process.hrtime.bigint()
    for (let i = 0; i < 100; i++) l.tryRecord('203.0.113.1', now)
    return { build, each: Number(process.hrtime.bigint() - t) / 100 / 1e6 }
  }
  run(2000)
  const a = run(9_000), b = run(20_000), c = run(40_000)
  console.log(`RECHECK RCE-11 one honest request's attempt check costs ${a.each.toFixed(4)} ms with 9 000 live buckets, ${b.each.toFixed(4)} ms with 20 000, ${c.each.toFixed(4)} ms with 40 000 (was 0.0033, 0.50, 1.94)`)
  console.log(`RECHECK RCE-11 server CPU spent on the attacker's own requests (one per /64): ${a.build.toFixed(0)} ms for 9 000, ${b.build.toFixed(0)} ms for 20 000, ${c.build.toFixed(0)} ms for 40 000 (was 8, 4526, 29626)`)
  assert.ok(c.each < 0.05)
  assert.ok(c.build < 2000)
})
