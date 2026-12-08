// G3 review of 2026-12-08, upload proxy residuals, ported as attacks on the REAL service
// (dist/main.js, production, stub-net.cjs for Turnstile and Pinata):
// - RCE-09: a body that fails in the upload parser or the image check, or misses its deadline, is
//   charged to its client bucket and its IPv6 /48; a /48 gets a few reading slots, not 2 per /64.
// - RCE-06: returning-client cookies no longer skip a network's daily share.
// Run: npm run build && node --test test/g4-rce06-09.test.cjs   (ports 4730-4736)
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const { startProxy, upload, multipart, sleep, GIF, BOUNDARY, signedCookie } = require('./recheck/_proxy.cjs')

const code = (r) => { try { return JSON.parse(r.text).code ?? r.status } catch { return r.status } }
const tally = (list) => list.reduce((a, r) => { const k = `${r.status} ${code(r)}`; a[k] = (a[k] ?? 0) + 1; return a }, {})

/** POSTs `body` as a multipart upload with the given boundary in the header. */
function rawUpload(port, body, { ip, boundary = BOUNDARY } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/files/upload', method: 'POST', headers: { origin: 'https://tokenator.club', 'x-forwarded-for': ip, 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length, connection: 'close' } }, (res) => {
      let text = ''
      res.on('data', (d) => (text += d))
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

/** Sends the headers and all but the last 10 bytes of `body`, and holds the connection. */
function heldUpload(port, body, ip) {
  const s = net.connect(port, '127.0.0.1')
  let data = ''
  s.on('data', (d) => (data += d))
  s.on('error', () => {})
  s.write(`POST /files/upload HTTP/1.1\r\nHost: x\r\nOrigin: https://tokenator.club\r\nX-Forwarded-For: ${ip}\r\nContent-Type: multipart/form-data; boundary=${BOUNDARY}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`)
  s.write(body.subarray(0, body.length - 10))
  return { socket: s, status: () => Number(/^HTTP\/1.1 (\d+)/.exec(data)?.[1]) || undefined, text: () => data.split('\r\n\r\n')[1] ?? '' }
}

test('G3 RCE-09: 100 bodies that fail in the upload parser are charged; the next real upload is refused', async () => {
  const proxy = await startProxy(4730)
  try {
    // The form ends before its closing boundary: multer (busboy) refuses it after reading it all.
    const truncated = multipart(GIF).subarray(0, -20)
    const failed = []
    for (let i = 0; i < 100; i++) failed.push(await rawUpload(4730, truncated, { ip: '198.51.100.40' }))
    const real = await upload(4730, GIF, { ip: '198.51.100.40' })
    console.log(`G4 RCE-09 parser failures from one address: ${JSON.stringify(tally(failed))}; then a real upload: ${real.status} ${code(real)} (G3: 201)`)
    assert.ok(failed.filter((r) => r.status === 400).length <= 11, 'at most 120 / 11 parser failures an hour')
    assert.equal(real.status, 429)
    assert.equal(code(real), 'RATE_LIMITED')
    assert.match(proxy.output(), /refused .*charged 10 attempts/)
    // another address is not affected
    assert.equal((await upload(4730, GIF, { ip: '198.51.100.41' })).status, 201)
  } finally { await proxy.stop() }
})

test('G3 RCE-09: files that fail the image check are charged too', async () => {
  const proxy = await startProxy(4731)
  try {
    const bad = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64, 0x41)])
    const failed = []
    for (let i = 0; i < 20; i++) failed.push(await upload(4731, bad, { ip: '198.51.100.42' }))
    console.log(`G4 RCE-09 image-check failures from one address: ${JSON.stringify(tally(failed))}`)
    assert.ok(failed.filter((r) => r.status === 400).length <= 11)
    assert.ok(failed.some((r) => code(r) === 'RATE_LIMITED'))
  } finally { await proxy.stop() }
})

test('G3 RCE-09: the /64s of one /48 hold at most 4 reading slots; an honest upload still gets through', async () => {
  const proxy = await startProxy(4732)
  try {
    // G3: 169 /64s of one /48 kept every reading slot busy with bodies held under the deadline.
    const body = multipart(GIF)
    const held = []
    for (let i = 0; i < 40; i++) held.push(heldUpload(4732, body, `2001:db8:77:${i.toString(16)}::1`))
    await sleep(600)
    const early = held.filter((h) => h.status() !== undefined)
    const honest = await upload(4732, GIF, { ip: '203.0.113.60' })
    const sameSite = await upload(4732, GIF, { ip: '2001:db8:77:ffff::1' })
    console.log(`G4 RCE-09 40 /64s of one /48 with held bodies: ${early.length} refused at once (${[...new Set(early.map((h) => h.status() + ' ' + (/"code":"([A-Z_]+)"/.exec(h.text())?.[1])))]}); honest IPv4 upload ${honest.status}; a fresh /64 of the same /48 ${sameSite.status} ${code(sameSite)}`)
    assert.equal(early.length, 36, 'every held body past the 4 of the network is refused')
    assert.ok(early.every((h) => h.status() === 429 && /PARALLEL_LIMIT/.test(h.text())))
    assert.equal(honest.status, 201)
    assert.equal(sameSite.status, 429)
    for (const h of held) h.socket.destroy()
  } finally { await proxy.stop() }
})

test('G3 RCE-09: bodies that miss their deadline are charged to the /48 as well; then its fresh /64s are refused', async () => {
  const proxy = await startProxy(4733, { UPLOAD_ATTEMPTS_PER_NETWORK_PER_HOUR: '100' })
  try {
    const body = multipart(GIF)
    // Six rounds of 4 /64s each (the network's reading slots): each body misses its ~3 s deadline.
    let round = 0
    for (; round < 6; round++) {
      const held = Array.from({ length: 4 }, (_, i) => heldUpload(4733, body, `2001:db8:78:${(round * 4 + i).toString(16)}::1`))
      await sleep(3600)
      for (const h of held) h.socket.destroy()
    }
    const fresh = await upload(4733, GIF, { ip: '2001:db8:78:ffff::1' })
    const other = await upload(4733, GIF, { ip: '2001:db8:79::1' })
    console.log(`G4 RCE-09 24 deadline-hit bodies from 24 /64s of one /48 (network budget 100 attempts): a fresh /64 of it gets ${fresh.status} ${code(fresh)}; another /48 gets ${other.status}`)
    assert.equal(fresh.status, 429)
    assert.equal(code(fresh), 'RATE_LIMITED')
    assert.equal(other.status, 201)
    assert.match(proxy.output(), /not complete after \d+ ms, dropped/)
  } finally { await proxy.stop() }
})

test('G3 RCE-06: 100 farmed returning cookies in one /48 stay inside the network\'s share; the day\'s ceiling is not reached', async () => {
  // Daily numbers divided by 10 as in RCE-06b: soft 100, ceiling 1 000, a /48 may take 2 a day.
  const proxy = await startProxy(4734, { MAX_UPLOADS_PER_DAY: '100', HARD_MAX_UPLOADS_PER_DAY: '1000' })
  try {
    const results = []
    for (let i = 0; i < 100; i++) {
      const cookie = signedCookie(25 * 3600_000)
      for (let n = 0; n < 5; n++) results.push(await upload(4734, GIF, { ip: `2001:db8:80:${i.toString(16)}::1`, cookie }))
    }
    const ok = results.filter((r) => r.status === 201).length
    const honest = await upload(4734, GIF, { ip: '203.0.113.61' })
    const neighbour = await upload(4734, GIF, { ip: '2001:db8:81::1' })
    console.log(`G4 RCE-06 one /48, 100 farmed cookies x 5 uploads: ${ok} accepted (G3: the ceiling); refused ${JSON.stringify(tally(results.filter((r) => r.status !== 201)))}; honest IPv4 ${honest.status}; another /48 ${neighbour.status}`)
    assert.equal(ok, 2, 'the /48\'s returning share: soft 100 / 50')
    assert.ok(!results.some((r) => code(r) === 'DAILY_CAP_REACHED'))
    assert.equal(honest.status, 201)
    assert.equal(neighbour.status, 201)
    // and fresh uploads of that /48 still have their own share
    assert.equal((await upload(4734, GIF, { ip: '2001:db8:80:fff0::1' })).status, 201)
  } finally { await proxy.stop() }
})
