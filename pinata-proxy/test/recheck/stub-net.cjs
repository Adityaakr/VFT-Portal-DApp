// Re-check slice E. Preloaded (node -r) into the REAL pinata-proxy (dist/main.js) so that nothing
// leaves the machine: Pinata's pinFileToIPFS and Cloudflare's siteverify are answered here.
// Ported from the re-check package (audit-mythos/e/stub-net.cjs) for stream S5: the Pinata stub
// also logs the first bytes of what it receives and whether they hold markup (RCE-10).
// STUB_LOG: file that gets one JSON line per stubbed call. PINATA_STUB=401 makes Pinata refuse
// with a body that echoes the request's key headers (to test that they never reach a client).
const fs = require('node:fs')
const https = require('node:https')
const { EventEmitter } = require('node:events')
const log = (o) => { if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(o) + '\n') }

const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://api.pinata.cloud/')) throw new Error(`stub-net: unexpected fetch ${url}`)
  let bytes = 0
  const file = init?.body?.get?.('file')
  if (file) bytes = file.size
  const data = file ? Buffer.from(await file.arrayBuffer()) : Buffer.alloc(0)
  log({ pinata: bytes, head: data.subarray(0, 16).toString('latin1'), markup: /<svg|onload|onerror|<script|javascript:|PK\x03\x04|globalThis/i.test(data.toString('latin1')) })
  if (process.env.PINATA_STUB === '401') {
    return new Response(JSON.stringify({ error: `bad key ${init.headers.pinata_api_key} / ${init.headers.pinata_secret_api_key}` }), { status: 401 })
  }
  return new Response(JSON.stringify({ IpfsHash: 'Qm' + 'S'.repeat(44), PinSize: bytes }), { status: 200 })
}
void realFetch

const realRequest = https.request
https.request = function (url, options, cb) {
  if (!String(url).startsWith('https://challenges.cloudflare.com/')) return realRequest.apply(this, arguments)
  const req = new EventEmitter()
  req.destroy = (e) => { if (e) req.emit('error', e); req.emit('close') }
  req.end = (body) => {
    const form = new URLSearchParams(String(body))
    const token = form.get('response')
    log({ turnstile: token.slice(0, 20), remoteip: form.get('remoteip') })
    const res = new EventEmitter()
    res.statusCode = 200
    setImmediate(() => {
      cb(res)
      // A solved token: solved on the site itself, as a solving service does.
      const answer = token.startsWith('good') ? { success: true, hostname: 'tokenator.club', action: '' } : { success: false, 'error-codes': ['invalid-input-response'] }
      res.emit('data', Buffer.from(JSON.stringify(answer)))
      res.emit('end')
      req.emit('close')
    })
  }
  return req
}
