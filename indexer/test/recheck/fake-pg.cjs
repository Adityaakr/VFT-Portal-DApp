// Re-check slice E. Preloaded (NODE_OPTIONS=--require) into the REAL `serve:prod` stack so that
// squid-graphql-server runs unchanged over HTTP without Postgres (which cannot start in the audit
// sandbox). Only `pg.Pool` is replaced: every SQL statement the server generates is logged and
// answered with canned rows, as a table of FAKE_PG_ROWS rows would.
//
// Env: FAKE_PG_ROWS (rows every table "has", default 0), FAKE_PG_DELAY_MS (time a SELECT takes),
// FAKE_PG_LOG (file: one JSON line per statement and the peak number of statements in flight).
const path = require('node:path')
const fs = require('node:fs')
const INDEXER = path.resolve(__dirname, '../..')
let pg
try { pg = require(require.resolve('pg', { paths: [INDEXER] })) } catch { pg = undefined }

if (pg && !process.env.FAKE_PG_OFF) {
  const ROWS = Number(process.env.FAKE_PG_ROWS ?? 0)
  const DELAY = Number(process.env.FAKE_PG_DELAY_MS ?? 0)
  const LOG = process.env.FAKE_PG_LOG
  let inFlight = 0
  let peak = 0
  let connected = 0
  let peakConnected = 0
  const log = (o) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(o) + '\n') }
  const valueFor = (expr, i) => {
    if (/"raw"/.test(expr)) return JSON.stringify({ truncated: true, length: 99999, head: 'x'.repeat(16 * 1024 - 60) })
    if (/"meta"|"coin_meta"/.test(expr)) return 'm'.repeat(4131)
    if (/"description"|"fail_reason"/.test(expr)) return 'd'.repeat(500)
    if (/count\(/i.test(expr)) return String(ROWS)
    return '0x' + i.toString(16).padStart(64, '0')
  }
  class FakeClient {
    async query(q, params = []) {
      const text = typeof q === 'string' ? q : q.text
      if (!/^\s*SELECT/i.test(text)) return { rows: [], rowCount: 0 }
      inFlight += 1
      peak = Math.max(peak, inFlight)
      const started = Date.now()
      try {
        if (DELAY) await new Promise((r) => setTimeout(r, DELAY))
        const cols = [...text.matchAll(/([^,]+?) AS _c(\d+)/g)].filter((m, i, a) => a.findIndex((x) => x[2] === m[2]) === i)
        const m = /LIMIT\s+(\$(\d+)|\d+)\s*(OFFSET\s+\S+\s*)?$/i.exec(text.trim())
        let limit = ROWS
        if (m) limit = m[2] ? Number(params[Number(m[2]) - 1]) : Number(m[1])
        const n = Math.min(limit, ROWS)
        const rows = Array.from({ length: n }, (_, i) => cols.map((c) => valueFor(c[1], i)))
        log({ sql: text.replace(/\s+/g, ' ').slice(0, 300), params: params.length, rows: n, ms: Date.now() - started, inFlight, peak, connected, peakConnected, maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) })
        return { rows, rowCount: n }
      } finally {
        inFlight -= 1
      }
    }
    release() { connected -= 1 }
  }
  class FakePool {
    constructor(options) { this.options = options; log({ pool: { max: options?.max, statement_timeout: options?.statement_timeout } }) }
    async connect() { connected += 1; peakConnected = Math.max(peakConnected, connected); return new FakeClient() }
    async end() {}
    on() { return this }
  }
  pg.Pool = FakePool
}
