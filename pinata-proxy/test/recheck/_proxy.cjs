// Re-check slice E: starts the REAL pinata-proxy (dist/main.js, NODE_ENV=production as in its
// Dockerfile) on a localhost port with stub-net.cjs preloaded, and small HTTP helpers.
// Ported from the re-check package (audit-mythos/e/_proxy.cjs) for stream S5: the service path,
// DEPLOY_ENV=production (as the image sets it), a known UPLOAD_COOKIE_SECRET (so a test can sign
// a returning-client cookie), and `cookie` / `onHeaders` options on upload.
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const http = require('node:http')
const net = require('node:net')
const { spawn } = require('node:child_process')
const PROXY = path.resolve(__dirname, '../..')
// Test-only key; the test signs aged cookies with it.
const COOKIE_SECRET = 'rc-e-test-cookie-secret-0123456789abcdef'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startProxy(port, env = {}) {
  const stubLog = path.join(os.tmpdir(), `rc-e-proxy-${port}-${Date.now()}.log`)
  fs.writeFileSync(stubLog, '')
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'stub-net.cjs'), 'dist/main.js'], {
    cwd: PROXY,
    env: {
      PATH: process.env.PATH, NODE_ENV: 'production', DEPLOY_ENV: 'production', PORT: String(port), TRUST_PROXY_HOPS: '1',
      UPLOAD_COOKIE_SECRET: COOKIE_SECRET,
      PINATA_API_KEY: 'PINATAKEY-0123456789', PINATA_SECRET_API_KEY: 'PINATASECRET-abcdefghijklmnop',
      TURNSTILE_SECRET: '0x4AAAAAAA-not-a-real-secret', STUB_LOG: stubLog, NO_COLOR: '1', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const deadline = Date.now() + 20_000
  while (!/Nest application successfully started/.test(out)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`proxy did not start: ${out}`)
    await sleep(100)
  }
  return {
    port, output: () => out,
    stubLog: () => fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    async stop() { child.kill('SIGTERM'); await new Promise((r) => { child.once('exit', r); setTimeout(() => { child.kill('SIGKILL'); r() }, 4000) }); fs.rmSync(stubLog, { force: true }) },
  }
}

const BOUNDARY = 'rcEboundary'
function multipart(file, { type = 'image/gif', token = 'good-token', name = 'x.gif' } = {}) {
  const parts = []
  if (token !== null) parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="turnstileToken"\r\n\r\n${token}\r\n`))
  parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), file, Buffer.from(`\r\n--${BOUNDARY}--\r\n`))
  return Buffer.concat(parts)
}
const agent = new http.Agent({ keepAlive: true, maxSockets: 6 })
function upload(port, file, { ip = '198.51.100.7', origin = 'https://tokenator.club', cookie, ...opts } = {}) {
  const body = multipart(file, opts)
  const headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'content-length': body.length, 'x-forwarded-for': ip }
  if (origin) headers.origin = origin
  if (cookie) headers.cookie = cookie
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/files/upload', method: 'POST', headers, agent }, (res) => {
      let text = ''
      res.on('data', (d) => (text += d))
      res.on('end', () => resolve({ status: res.statusCode, text, setCookie: res.headers['set-cookie'] }))
    })
    req.on('error', reject)
    req.end(body)
  })
}
/** Sends `body` in two parts: all but the last 50 bytes now, the rest after `ms`. */
function slowUpload(port, body, ip, ms) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1')
    let data = ''
    const started = Date.now()
    s.on('data', (d) => (data += d))
    s.on('error', () => {})
    s.on('close', () => resolve({ status: Number(/^HTTP\/1.1 (\d+)/.exec(data)?.[1]) || 'dropped', ms: Date.now() - started, text: data.split('\r\n\r\n')[1] ?? '' }))
    s.write(`POST /files/upload HTTP/1.1\r\nHost: x\r\nOrigin: https://tokenator.club\r\nX-Forwarded-For: ${ip}\r\nContent-Type: multipart/form-data; boundary=${BOUNDARY}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`)
    s.write(body.subarray(0, body.length - 50))
    if (ms !== Infinity) setTimeout(() => s.write(body.subarray(body.length - 50)), ms)
  })
}

// Smallest image the proxy accepts: a 1x1 GIF (35 bytes).
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([1, 0, 1, 0, 0, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]), Buffer.from([2, 2, 0x4c, 0x01, 0]), Buffer.from([0x3b])])

/** A returning-client cookie issued `ageMs` ago, signed as the proxy signs it (returning-client.ts). */
function signedCookie(ageMs) {
  const { createHmac, randomBytes } = require('node:crypto')
  const body = `v1.${(Date.now() - ageMs).toString(36)}.${randomBytes(8).toString('hex')}`
  return `tku=${body}.${createHmac('sha256', Buffer.from(COOKIE_SECRET)).update(body).digest('base64url')}`
}

module.exports = { PROXY, startProxy, upload, slowUpload, multipart, sleep, GIF, BOUNDARY, signedCookie }
