// G5 review (indexer slice), upload proxy: attacks on the G4 fixes of RCE-09 (failed and
// deadline-hit bodies charged to the client and its /48, 4 reading slots per /48) and RCE-06.
// The REAL service (dist/main.js, production, stub-net.cjs for Turnstile and Pinata) via the
// repo's own harness. Ports 5680-5689.
// Ported from the G5 review (2026-12-08, Appendix B.18) and inverted for the G6 fixes: G5-E-05 (a
// hang-up before the body is complete costs what a deadline hit costs), G5-E-06 (an IPv4 /24 gets
// the 4 reading slots an IPv6 /48 gets) and G5-E-07 (a port in X-Forwarded-For is dropped).
// Run: npm run build && node --test test/g5-upload.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const path = require('node:path')
const { startProxy, upload, sleep, GIF, BOUNDARY } = require('./recheck/_proxy.cjs')

const code = (r) => { try { return JSON.parse(r.text).code ?? r.status } catch { return r.status } }

/**
 * Sends the headers of an upload that declares `length` bytes, and nothing of the body. `ip` goes in
 * X-Forwarded-For (TRUST_PROXY_HOPS=1). The socket stays open until `close()`.
 */
function hold(port, ip, length = 5 * 1024 * 1024) {
  const s = net.connect(port, '127.0.0.1')
  let data = ''
  s.on('data', (d) => (data += d))
  s.on('error', () => {})
  s.write(`POST /files/upload HTTP/1.1\r\nHost: x\r\nOrigin: https://tokenator.club\r\nX-Forwarded-For: ${ip}\r\nContent-Type: multipart/form-data; boundary=${BOUNDARY}\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`)
  return {
    status: () => Number(/^HTTP\/1.1 (\d+)/.exec(data)?.[1]) || undefined,
    code: () => /"code":"([A-Z_]+)"/.exec(data)?.[1],
    closed: () => s.destroyed || s.readableEnded,
    close: () => s.destroy(),
  }
}

test('G5-E-05 inverted: hanging up just before the body deadline costs the 20 attempts of a deadline hit', async () => {
  // A 3 s deadline (UPLOAD_BODY_TIMEOUT_MS) keeps the test short; the default 20 s scales the same.
  const proxy = await startProxy(5680, { UPLOAD_BODY_TIMEOUT_MS: '3000' })
  try {
    const run = async (ip, abortEarly) => {
      let holds = 0
      for (;;) {
        const h = hold(5680, ip)
        await sleep(150)
        if (h.status()) { h.close(); return { holds, stop: `${h.status()} ${h.code()}` } }
        holds += 1
        if (abortEarly) { await sleep(3000 - 150 - 400); h.close() } // 400 ms before the deadline
        else { await sleep(3000 + 300); h.close() } // the deadline fires first
        await sleep(100)
      }
    }
    // Two IPv4 addresses side by side, one slot each (2 per address are allowed).
    const [early, late] = await Promise.all([run('198.51.100.70', true), run('198.51.100.71', false)])
    const out = proxy.output()
    const dropped = (out.match(/not complete after \d+ ms, dropped/g) ?? []).length
    console.log(`G6 G5-E-05 held bodies per IPv4 address per hour (120 attempts): hang up 400 ms before the deadline -> ${early.holds} holds (then ${early.stop}); wait for the deadline -> ${late.holds} holds (then ${late.stop}); deadline-hit log lines ${dropped}`)
    // G5: 11 holds when hanging up early, 6 when waiting for the deadline
    assert.ok(early.holds <= 6, `${early.holds}`)
    assert.ok(late.holds <= 6, `${late.holds}`)
  } finally { await proxy.stop() }
})

test('G5-E-06 inverted: 8 IPv4 addresses of one /24 x 2 held bodies get 4 reading slots; honest IPv4 and IPv6 uploads get through', async () => {
  const proxy = await startProxy(5682)
  try {
    const held = []
    for (let a = 0; a < 8; a++) for (let i = 0; i < 2; i++) held.push(hold(5682, `198.51.100.${80 + a}`))
    await sleep(500)
    const refused = held.filter((h) => h.status()).map((h) => `${h.status()} ${h.code()}`)
    const honest4 = await upload(5682, GIF, { ip: '203.0.113.90' })
    const honest6 = await upload(5682, GIF, { ip: '2001:db8:90::1' })
    // A ninth address of the same /24 cannot add a body either.
    const ninth = hold(5682, '198.51.100.99')
    await sleep(300)
    console.log(`G6 G5-E-06 16 held bodies from 8 IPv4 addresses of one /24 (0 bytes of body sent, Content-Length 5 MiB): refused at once ${refused.length} (${[...new Set(refused)]}); honest IPv4 upload ${honest4.status} ${code(honest4)}; honest IPv6 upload ${honest6.status} ${code(honest6)}; a 9th address of the /24 ${ninth.status()} ${ninth.code()} (G5: 0 refused, honest 503 BUSY)`)
    for (const h of held) h.close()
    ninth.close()
    assert.equal(refused.length, 12)
    assert.deepEqual([...new Set(refused)], ['429 PARALLEL_LIMIT'])
    assert.equal(honest4.status, 201)
    assert.equal(honest6.status, 201)
    assert.equal(ninth.status(), 429)
  } finally { await proxy.stop() }
})

test('G5-E-06 residual, quantified: 4 IPv4 /24s x 4 held bodies still take all 16 reading slots (until their deadline)', async () => {
  const proxy = await startProxy(5683)
  try {
    const held = []
    for (let n = 0; n < 4; n++) for (let a = 0; a < 2; a++) for (let i = 0; i < 2; i++) held.push(hold(5683, `198.51.${100 + n}.${80 + a}`))
    await sleep(500)
    const refusedAtOnce = held.filter((h) => h.status()).length
    const honest4 = await upload(5683, GIF, { ip: '203.0.113.92' })
    console.log(`G6 G5-E-06 residual: 16 held bodies from 8 addresses in 4 /24s: refused at once ${refusedAtOnce}; honest IPv4 upload meanwhile ${honest4.status} ${code(honest4)}. Each hold costs its address 20 of its 120 attempts an hour, so keeping the 16 slots full takes about 16 x 180 / 6 = 480 IPv4 addresses an hour, in at least 4 /24s at a time`)
    for (const h of held) h.close()
    assert.equal(refusedAtOnce, 0)
    assert.equal(honest4.status, 503)
    await sleep(300)
    const after = await upload(5683, GIF, { ip: '203.0.113.93' })
    assert.equal(after.status, 201)
  } finally { await proxy.stop() }
})

test('G5-E-07 inverted: X-Forwarded-For entries with a port are keyed by their address', async () => {
  const proxy = await startProxy(5684)
  try {
    const keys = {}
    for (const ip of ['198.51.100.7:5555', '203.0.113.9:6666', '[2001:db8:1::1]:443', '::ffff:198.51.100.8', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:0:4136:e378:8000:63bf:1234:5678']) {
      const r = await upload(5684, GIF, { ip })
      const line = proxy.output().split('\n').reverse().find((l) => l.includes('upload from'))
      keys[ip] = `${r.status} ${/\(([^,)]+)/.exec(line ?? '')?.[1]}`
    }
    console.log(`G6 G5-E-07 X-Forwarded-For value -> status and the limiter bucket the proxy logs: ${JSON.stringify(keys)}`)
    // Two different clients with ports share one bucket: the second exhausts the first's hourly uploads.
    const a = []
    for (let i = 0; i < 20; i++) a.push(await upload(5684, GIF, { ip: '198.51.100.20:1000' }))
    const b = await upload(5684, GIF, { ip: '203.0.113.21:2000' })
    console.log(`G6 G5-E-07 20 uploads from 198.51.100.20:1000, then one from 203.0.113.21:2000 -> ${b.status} ${code(b)}`)
    assert.match(keys['198.51.100.7:5555'], /^201 198\.51\.100\.7$/)
    assert.match(keys['203.0.113.9:6666'], /^201 203\.0\.113\.9$/)
    assert.match(keys['[2001:db8:1::1]:443'], /^201 2001:db8:1:0::\/64$/)
    assert.ok(Object.values(keys).every((k) => !/unknown/.test(k)), JSON.stringify(keys))
    assert.equal(b.status, 201) // G5: 429, the two clients shared the "unknown" bucket
  } finally { await proxy.stop() }
})

test('G5-E info: a multipart subtype busboy does not serve answers 500 (it is still charged, via the hang-up path)', async () => {
  const proxy = await startProxy(5686)
  try {
    const http = require('node:http')
    const send = () => new Promise((resolve) => {
      const body = Buffer.from('x'.repeat(64))
      const req = http.request({ host: '127.0.0.1', port: 5686, path: '/files/upload', method: 'POST', headers: { origin: 'https://tokenator.club', 'x-forwarded-for': '198.51.100.30', 'content-type': 'multipart/mixed; boundary=b', 'content-length': body.length, connection: 'close' } }, (res) => {
        let text = ''
        res.on('data', (d) => (text += d))
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', (e) => resolve({ status: 'err', text: e.message }))
      req.end(body)
    })
    const r = []
    for (let i = 0; i < 15; i++) r.push(await send())
    const statuses = r.reduce((a, x) => ((a[`${x.status} ${code(x)}`] = (a[`${x.status} ${code(x)}`] ?? 0) + 1), a), {})
    // G6 (G5-E-05): 6 answers then RATE_LIMITED: 6 x (1 attempt + 20 for a body never read) > 120.
    console.log(`G5-E info: 15 bodies with Content-Type multipart/mixed from one address: ${JSON.stringify(statuses)}; first answer ${r[0].text.slice(0, 120)}; "refused ... charged" log lines ${(proxy.output().match(/charged 10 attempts/g) ?? []).length} (the charge comes from the response-close path)`)
    assert.equal(r[0].status, 500)
    assert.equal(r.filter((x) => x.status === 500).length, 6)
  } finally { await proxy.stop() }
})

test('G5-E info: limiter memory at its key cap (attempts 120/key, network 600/key) with every key full', () => {
  const { SlidingWindowLimiter } = require(path.resolve(__dirname, '../dist/upload-limits.js'))
  const measure = (limit, keys, label) => {
    global.gc?.()
    const before = process.memoryUsage().heapUsed
    const l = new SlidingWindowLimiter(limit)
    const now = Date.now()
    for (let k = 0; k < keys; k++) {
      const key = `2001:db8:${(k >> 16).toString(16)}:${(k & 0xffff).toString(16)}::/48`
      for (let n = 0; n < limit; n += 20) l.penalize(key, 20, now) // a deadline-hit body costs 20
    }
    global.gc?.()
    const mib = (process.memoryUsage().heapUsed - before) / 2 ** 20
    console.log(`G5-E info: ${label}: ${keys} keys x ${limit} timestamps -> heap +${mib.toFixed(0)} MiB (${l.size} keys kept); at 200 000 keys about ${((mib * 200_000) / keys).toFixed(0)} MiB`)
    return mib
  }
  measure(120, 20_000, 'per-client attempts')
  measure(600, 20_000, 'per-/48 attempts')
})

test('G5-E-06 daily caps on IPv4 (known residual, quantified with the defaults): addresses needed to close uploads for the day', () => {
  const { DailyCaps, dailyLimitsFromEnv } = require(path.resolve(__dirname, '../dist/upload-limits.js'))
  const caps = new DailyCaps(dailyLimitsFromEnv({}))
  const now = Date.parse('2026-12-08T01:00:00Z')
  const ip = (n) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`
  const size = 4 * 1024 // small images: the count, not the bytes, is the binding budget
  // Fresh IPv4 addresses, each uploading until refused (an hour's 20 uploads are allowed per address).
  let fresh = 0, freshAddrs = 0, n = 0
  for (; caps.check(ip(n), now) === 'ok' || caps.check(ip(n + 1), now) === 'ok'; n++) {
    let mine = 0
    while (mine < 20 && caps.tryReserve(ip(n), size, now) === 'ok') { mine++; fresh++ }
    if (mine) freshAddrs++
    if (n > 100_000) break
  }
  const honestFresh = caps.check('192.0.2.200', now)
  const honest6 = caps.check('2001:db8:77:1::/64', now)
  // Returning clients (cookie ids at least a day old), each cookie on its own IPv4 address.
  let back = 0, backAddrs = 0, cookies = 0
  for (let k = 0; k < 100_000; k++) {
    const a = ip(500_000 + k)
    const id = `cookie-${k}`
    cookies++
    let mine = 0
    while (caps.tryReserve(a, size, now, id) === 'ok') { mine++; back++ }
    if (mine) backAddrs++
    if (caps.check(ip(900_000 + k), now, `fresh-cookie-${k}`) !== 'ok') break
  }
  const honestBack = caps.check('192.0.2.201', now, 'honest-cookie')
  const u = caps.usage(now)
  console.log(`G5-E-06 daily caps, defaults (soft 1000, hard 10 000, reserve 20 %, 2 per address after the soft cap, 5 per cookie): fresh uploads ${fresh} from ${freshAddrs} IPv4 addresses, then an honest fresh IPv4 upload: ${honestFresh}, an honest IPv6 /64: ${honest6}; returning uploads ${back} from ${backAddrs} IPv4 addresses with ${cookies} cookies, then an honest returning client: ${honestBack}; usage ${JSON.stringify(u)}`)
  assert.notEqual(honestFresh, 'ok')
  assert.notEqual(honestBack, 'ok')
})

test('G5-E held: one IPv6 /48 gets 4 reading slots whatever the number of /64s it uses', async () => {
  const proxy = await startProxy(5688)
  try {
    const held = []
    for (let s = 0; s < 4; s++) for (let i = 0; i < 2; i++) held.push(hold(5688, `2001:db8:55:${s + 1}::${i + 1}`))
    await sleep(500)
    const summary = held.reduce((a, h) => { const k = h.status() ? `${h.status()} ${h.code()}` : 'held'; a[k] = (a[k] ?? 0) + 1; return a }, {})
    const otherNet = await upload(5688, GIF, { ip: '2001:db8:56::1' })
    console.log(`G5-E held: 8 held bodies from 4 /64s of one /48: ${JSON.stringify(summary)}; an upload from another /48 meanwhile: ${otherNet.status}`)
    for (const h of held) h.close()
    assert.equal(summary.held, 4)
    assert.equal(otherNet.status, 201)
  } finally { await proxy.stop() }
})
