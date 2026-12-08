// Re-check slice E: the GraphQL gateway (indexer/src/server/gateway.ts) in front of the REAL
// squid-graphql-server 4.12.2, over HTTP on localhost. Postgres is replaced by fake-pg.cjs.
// Ported from the re-check package (audit-mythos/e/rc-e-gateway.test.mjs). RCE-02, RCE-03 and
// RCE-04 are inverted: each asserted the finding and now asserts the fix (stream S5); RCE-12's
// production checks are added. The record check, the probe table and R-13 are as written.
// Run: npm run build && node --test test/recheck-e-gateway.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import zlib from 'node:zlib'
import { startStack, post, raw, sleep } from './recheck/_stack.mjs'

const q = (query, variables) => JSON.stringify({ query, variables })
const httpPost = (path, headers, body) =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}Connection: close\r\n\r\n` + body

test('RCE-02 inverted: 16 stalled bodies from 4 client buckets hold no slot; honest clients and the trusted key are served', async () => {
  // GQL_TRUST_PROXY_HOPS=1 so the test can speak for several client addresses, as Railway's edge would.
  const TOKEN = 't'.repeat(40)
  const stack = await startStack(4430, { GQL_TRUST_PROXY_HOPS: '1', FAKE_PG_ROWS: '1', GQL_TRUSTED_CLIENT_TOKEN: TOKEN })
  const sockets = []
  const answers = []
  try {
    const started = Date.now()
    // 4 addresses (4 IPv6 /64s of one home /56, or 4 IPv4 addresses), 4 requests each: headers,
    // 10 of 1000 declared body bytes, then silence. No query ever reaches the server.
    for (let client = 0; client < 4; client++) {
      for (let i = 0; i < 4; i++) {
        const s = net.connect(4430, '127.0.0.1')
        s.on('error', () => {})
        let data = ''
        s.on('data', (d) => (data += d))
        s.on('close', () => answers.push({ status: /^HTTP\/1.1 (\d+)/.exec(data)?.[1] ?? 'closed', ms: Date.now() - started }))
        s.write(`POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nX-Forwarded-For: 2001:db8:0:${client}::1\r\nContent-Length: 1000\r\n\r\n{"query": `)
        sockets.push(s)
      }
    }
    await sleep(500)
    const honest = async (headers = {}) => {
      const res = await post(stack.url, { query: '{__typename}' }, { 'x-forwarded-for': '203.0.113.50', ...headers })
      return `${res.status} ${(await res.text()).slice(0, 90)}`
    }
    const first = await honest()
    const trusted = await honest({ 'x-api-key': TOKEN })
    console.log(`RECHECK RCE-02 16 stalled requests from 4 buckets in place; an honest client (203.0.113.50) gets: ${first}; the trusted key gets: ${trusted}`)
    assert.match(first, /^200 /)
    assert.match(trusted, /^200 /)
    // Twelve honest clients at once, all while the 16 stalled bodies are still open.
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => post(stack.url, { query: '{__typename}' }, { 'x-forwarded-for': `198.51.100.${i + 1}` }).then((r) => r.status)))
    assert.deepEqual([...new Set(many)], [200])
    // The four /64s are one /48: 8 bodies of it are read at once (429 for the rest); those are
    // answered 408 at the body deadline (5 s), not held for 20 s.
    while (answers.length < 16 && Date.now() - started < 15_000) await sleep(200)
    const statuses = answers.reduce((m, a) => ({ ...m, [a.status]: (m[a.status] ?? 0) + 1 }), {})
    const latest = Math.max(...answers.map((a) => a.ms))
    console.log(`RECHECK RCE-02 the stalled requests ended with ${JSON.stringify(statuses)} after at most ${(latest / 1000).toFixed(1)} s; 12 more honest clients meanwhile: ${JSON.stringify(many)}`)
    assert.equal(answers.length, 16)
    assert.deepEqual(statuses, { 408: 8, 429: 8 })
    assert.ok(latest < 8000)
    assert.equal(stack.sql().filter((l) => l.sql).length, 0, 'no statement ran for the stalled requests')
  } finally {
    for (const s of sockets) s.destroy()
    await stack.stop()
  }
})

test('RCE-02 (own lane): with every public slot busy, the trusted key still gets through on its own upstream', async () => {
  const TOKEN = 't'.repeat(40)
  // Every SELECT takes 3 s; 16 clients fill the 16 public slots. Since the G3 review (RCE-02) the
  // trusted key has a server process and database pool of its own, so no public slot is kept for it.
  const stack = await startStack(4435, { GQL_TRUST_PROXY_HOPS: '1', FAKE_PG_ROWS: '1', FAKE_PG_DELAY_MS: '3000', GQL_TRUSTED_CLIENT_TOKEN: TOKEN })
  try {
    const slow = (i, headers = {}) => post(stack.url, { query: `{transfers(limit:1,offset:${i}){id}}` }, { 'x-forwarded-for': `198.51.100.${i + 1}`, ...headers }).then((r) => r.status)
    const held = Array.from({ length: 16 }, (_, i) => slow(i))
    await sleep(800)
    const busy = await slow(50)
    const started = Date.now()
    const trusted = await slow(60, { 'x-api-key': TOKEN })
    console.log(`RECHECK RCE-02 16 slots busy: the next client gets ${busy}; the trusted key gets ${trusted} after ${Date.now() - started} ms`)
    assert.equal(busy, 503)
    assert.equal(trusted, 200)
    assert.deepEqual([...new Set(await Promise.all(held))], [200])
  } finally {
    await stack.stop()
  }
})

test('RCE-03 inverted: a client that hangs up keeps its slot until the server answers; the caps bound the statements in flight', async () => {
  // Every SELECT "takes" 4 s here (the statement timeout is 5 s): a stand-in for a statement that
  // scans or sorts a large table. What is measured is the mechanism, not Postgres.
  const stack = await startStack(4440, { FAKE_PG_ROWS: '1', FAKE_PG_DELAY_MS: '4000' })
  try {
    const statuses = {}
    const one = (i) => new Promise((resolve) => {
      const body = q(`{transfers(limit:1,offset:${i},orderBy:amount_DESC){id}}`) // distinct: no cache hit
      const s = net.connect(4440, '127.0.0.1')
      let data = ''
      s.on('data', (d) => (data += d))
      s.on('error', () => {})
      s.on('close', () => { const st = /^HTTP\/1.1 (\d+)/.exec(data)?.[1] ?? 'hung up'; statuses[st] = (statuses[st] ?? 0) + 1; resolve() })
      s.write(httpPost('/graphql', { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, body))
      setTimeout(() => s.destroy(), 40) // gone before the answer
    })
    const N = 100 // inside the burst of 120 of ONE client address
    const started = Date.now()
    const all = []
    for (let i = 0; i < N; i++) { all.push(one(i)); await sleep(15) }
    await Promise.all(all)
    await sleep(4500)
    const done = stack.sql().filter((l) => l.sql)
    const peak = Math.max(0, ...done.map((l) => l.peak))
    console.log(`RECHECK RCE-03 one client sent ${N} requests in ${((Date.now() - started - 4500) / 1000).toFixed(1)} s and hung up on each after 40 ms: ${JSON.stringify(statuses)}`)
    console.log(`RECHECK RCE-03 statements the server ran: ${done.length}; peak in flight ${peak} (gateway caps: 4 per client, 16 in total)`)
    assert.ok(peak <= 4, `peak ${peak} statements in flight for one client`)
    assert.ok(done.length <= 8, `${done.length} statements ran`)
    assert.ok((statuses['429'] ?? 0) > 0, 'the client was refused once it held 4 slots')
  } finally {
    await stack.stop()
  }
})

test('RCE-04 inverted: every error the gateway sends is JSON, with no stack trace, path or database address', async () => {
  const noLeak = (text) => { assert.doesNotMatch(text, /node_modules|SyntaxError|<html|<!DOCTYPE|ECONNREFUSED|127\.0\.0\.1:1/i) }
  for (const deploy of ['development', 'production']) {
    const port = deploy === 'production' ? 4455 : 4450
    const stack = await startStack(port, { FAKE_PG_ROWS: '1', FAKE_PG_OFF: '1', DEPLOY_ENV: deploy })
    try {
      const bad = await post(stack.url, '{"query":')
      const text = await bad.text()
      console.log(`RECHECK RCE-04 (${deploy}) malformed JSON -> HTTP ${bad.status} ${bad.headers.get('content-type')}: ${text}`)
      assert.equal(bad.status, 400)
      assert.match(bad.headers.get('content-type'), /application\/json/)
      assert.equal(JSON.parse(text).errors[0].extensions.code, 'BAD_REQUEST')
      noLeak(text)
      // A path the router cannot decode: Express' final handler page in development, never
      // forwarded in production.
      const uri = await raw(port, `GET /graphql/%E0%A4%A HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
      console.log(`RECHECK RCE-04 (${deploy}) GET /graphql/%E0%A4%A -> ${uri.split('\r\n')[0]} ${uri.split('\r\n\r\n')[1]}`)
      assert.match(uri.split('\r\n\r\n')[1], /^\{"errors"/)
      noLeak(uri)
      // The database is unreachable: a generic message, not its host and port.
      const db = await (await post(stack.url, { query: '{coins(limit:1){id}}' })).text()
      console.log(`RECHECK RCE-04 (${deploy}) database down -> ${db}`)
      noLeak(db)
      assert.match(db, /Internal server error/)
      const val = await (await post(stack.url, { query: '{nope}' })).text()
      assert.doesNotMatch(val, /stacktrace|node_modules/)
    } finally {
      await stack.stop()
    }
  }
})

test('RCE-12: production serves POST /graphql only, refuses introspection, rate-limits preflights, and does not start without DEPLOY_ENV', async () => {
  const stack = await startStack(4457, { FAKE_PG_ROWS: '1', DEPLOY_ENV: 'production', GQL_RATE_LIMIT_BURST: '5', GQL_RATE_LIMIT_PER_MINUTE: '1' })
  try {
    const console_ = await fetch(stack.url, { headers: { accept: 'text/html' } })
    const getQuery = await fetch(`${stack.url}?query=${encodeURIComponent('{coins(limit:1){id}}')}`)
    const assets = await fetch(stack.url.replace('/graphql', '/console/'))
    const intro = await (await post(stack.url, { query: '{__schema{queryType{name}}}' })).text()
    const direct = await (await post(stack.upstreamUrl, { query: '{__schema{queryType{name}}}' })).text()
    console.log(`RECHECK RCE-12 production: GraphiQL GET -> ${console_.status}, GET ?query= -> ${getQuery.status}, /console/ -> ${assets.status}; introspection -> ${intro.slice(0, 120)}; straight to the server -> ${direct.slice(0, 120)}`)
    assert.equal(console_.status, 405)
    assert.equal(getQuery.status, 405)
    assert.equal(assets.status, 404)
    assert.match(intro, /introspection/i)
    assert.doesNotMatch(intro, /"queryType"/)
    assert.match(direct, /introspection/i)
    // the burst is 5 and one request was already spent per call above: preflights now run out too
    const pre = []
    for (let i = 0; i < 3; i++) pre.push((await fetch(stack.url, { method: 'OPTIONS', headers: { origin: 'https://x.example', 'access-control-request-method': 'POST' } })).status)
    console.log(`RECHECK RCE-12 OPTIONS after the burst: ${pre.join(', ')}`)
    assert.ok(pre.includes(429))
  } finally {
    await stack.stop()
  }
  const missing = await startStack(4459, { DEPLOY_ENV: '', EXPECT_EXIT: '1' })
  console.log(`RECHECK RCE-12 serve:prod without DEPLOY_ENV: exit ${missing.exitCode}: ${missing.output().trim().slice(0, 160)}`)
  assert.equal(missing.exitCode, 1)
  assert.match(missing.output(), /DEPLOY_ENV must be/)
})

test('record check (R-17): the real server refuses a JSON array by itself; it never ran batches', async () => {
  const stack = await startStack(4460, { FAKE_PG_ROWS: '1' })
  try {
    const batch = JSON.stringify(Array.from({ length: 3 }, () => ({ query: '{__typename}' })))
    const direct = await post(stack.upstreamUrl, batch)
    const body = await direct.json()
    console.log(`RECHECK R-17 straight to squid-graphql-server: HTTP ${direct.status} "${body.errors?.[0]?.message}"`)
    assert.equal(direct.status, 400)
    assert.equal(body.errors[0].message, 'Operation batching disabled.')
    // The same in UTF-16 with a declared charset (what the record says "got through").
    const u16 = Buffer.from(batch, 'utf16le')
    const direct16 = await post(stack.upstreamUrl, u16, { 'content-type': 'application/json; charset=utf-16le' })
    console.log(`RECHECK R-17 UTF-16LE batch straight to the server: HTTP ${direct16.status} ${(await direct16.text()).slice(0, 80)}`)
    assert.equal(direct16.status, 400)
    const viaGw = await post(stack.url, batch)
    assert.equal(viaGw.status, 400)
    assert.match(await viaGw.text(), /BATCH_REFUSED/)
  } finally {
    await stack.stop()
  }
})

test('sound: request shapes that could have slipped past the gateway or check.ts (real server)', async () => {
  const stack = await startStack(4470, { FAKE_PG_ROWS: '1' })
  const rows = []
  const reached = () => stack.sql().filter((l) => l.sql).length
  const tryIt = async (name, send, expect) => {
    stack.clearSql()
    let status, text
    try { const res = await send(); status = res.status; text = (await res.text()).replace(/\s+/g, ' ').slice(0, 110) } catch (e) { status = 'ERR'; text = String(e.cause?.code ?? e.message) }
    const sql = reached()
    rows.push(`| ${name} | ${status} | ${sql} | ${text.replace(/\|/g, '/')} |`)
    if (expect) expect({ status, text, sql })
  }
  try {
    const refusedNoSql = ({ sql }) => assert.equal(sql, 0)
    const J = { 'content-type': 'application/json' }
    await tryIt('plain query', () => post(stack.url, q('{coins(limit:1){id}}')), ({ status, sql }) => { assert.equal(status, 200); assert.equal(sql, 1) })
    await tryIt('17 aliases', () => post(stack.url, q(`{coins(limit:1){${Array.from({ length: 17 }, (_, i) => `a${i}:id`).join(' ')}}}`)), refusedNoSql)
    await tryIt('17 aliases through a fragment spread 17 times', () => post(stack.url, q(`{coins(limit:1){${Array.from({ length: 17 }, () => '...F').join(' ')}}} fragment F on Coin{a:id}`)), ({ sql }) => assert.ok(sql <= 1))
    await tryIt('alias under @include(if:false) x17', () => post(stack.url, q(`{coins(limit:1){id ${Array.from({ length: 17 }, (_, i) => `a${i}:id @include(if:false)`).join(' ')}}}`)), refusedNoSql)
    await tryIt('raw filter as a literal', () => post(stack.url, q('{memcoinFactoryEvents(limit:1,where:{raw_containsInsensitive:"x"}){id}}')), refusedNoSql)
    await tryIt('raw filter in a variable', () => post(stack.url, q('query($w:MemcoinFactoryEventWhereInput){memcoinFactoryEvents(limit:1,where:$w){id}}', { w: { raw_eq: 'x' } })), refusedNoSql)
    await tryIt('raw filter in a variable default', () => post(stack.url, q('query($w:MemcoinFactoryEventWhereInput={raw_gt:"x"}){memcoinFactoryEvents(limit:1,where:$w){id}}')), refusedNoSql)
    await tryIt('raw filter nested in AND list from a variable', () => post(stack.url, q('query($w:[MemcoinFactoryEventWhereInput!]){memcoinFactoryEvents(limit:1,where:{AND:$w}){id}}', { w: [{ OR: [{ raw_startsWith: 'x' }] }] })), refusedNoSql)
    await tryIt('raw filter, single object where a list is expected', () => post(stack.url, q('query($w:MemcoinFactoryEventWhereInput){memcoinFactoryEvents(limit:1,where:{AND:$w}){id}}', { w: { raw_endsWith: 'x' } })), refusedNoSql)
    await tryIt('description filter through a relation', () => post(stack.url, q('{transfers(limit:1,where:{coin:{description_contains:"x"}}){id}}')), refusedNoSql)
    await tryIt('substring filter through a _some relation', () => post(stack.url, q('{coins(limit:1,where:{transfers_some:{from_contains:"x"}}){id}}')), refusedNoSql)
    await tryIt('sort on raw via variable (string for an enum)', () => post(stack.url, q('query($o:[MemcoinFactoryEventOrderByInput!]){memcoinFactoryEvents(limit:1,orderBy:$o){id}}', { o: ['raw_DESC'] })), refusedNoSql)
    await tryIt('sort on a relation text (coin_description_ASC_NULLS_LAST)', () => post(stack.url, q('{transfers(limit:1,orderBy:coin_description_ASC_NULLS_LAST){id}}')), refusedNoSql)
    await tryIt('connection with a raw filter', () => post(stack.url, q('{memcoinFactoryEventsConnection(orderBy:id_ASC,where:{raw_not_contains:"x"}){totalCount}}')), refusedNoSql)
    await tryIt('two operations, the heavy one selected by operationName', () => post(stack.url, JSON.stringify({ query: 'query A{coins(limit:1){id}} query B{memcoinFactoryEvents(limit:1,where:{raw_contains:"x"}){id}}', operationName: 'B' })), refusedNoSql)
    await tryIt('mutation / subscription', () => post(stack.url, q('subscription{coins(limit:1){id}}')), ({ sql }) => assert.equal(sql, 0))
    await tryIt('7 root fields', () => post(stack.url, q(`{${Array.from({ length: 7 }, (_, i) => `q${i}:coins(limit:1){id}`).join(' ')}}`)), ({ sql }) => assert.equal(sql, 0))
    await tryIt('list without a limit', () => post(stack.url, q('{transfers{id}}')), ({ sql }) => assert.equal(sql, 0))
    await tryIt('GET ?query= with a raw filter', () => fetch(`${stack.url}?query=${encodeURIComponent('{memcoinFactoryEvents(limit:1,where:{raw_contains:"x"}){id}}')}`), refusedNoSql)
    await tryIt('GET ?query= with variables', () => fetch(`${stack.url}?query=${encodeURIComponent('query($w:MemcoinFactoryEventWhereInput){memcoinFactoryEvents(limit:1,where:$w){id}}')}&variables=${encodeURIComponent('{"w":{"raw_contains":"x"}}')}`), refusedNoSql)
    await tryIt('persisted query: register a refused query, then GET by hash', async () => {
      const query = '{memcoinFactoryEvents(limit:1,where:{raw_contains:"x"}){id}}'
      const { createHash } = await import('node:crypto')
      const ext = { persistedQuery: { version: 1, sha256Hash: createHash('sha256').update(query).digest('hex') } }
      await post(stack.url, JSON.stringify({ query, extensions: ext }))
      return fetch(`${stack.url}?extensions=${encodeURIComponent(JSON.stringify(ext))}`, { headers: { accept: 'application/json' } })
    }, refusedNoSql)
    await tryIt('GET /graphql from a browser (Accept: text/html)', () => fetch(stack.url, { headers: { accept: 'text/html' } }), ({ status }) => assert.equal(status, 200))
    await tryIt('JSON array (batch)', () => post(stack.url, '[{"query":"{__typename}"}]'), ({ status, sql }) => { assert.equal(status, 400); assert.equal(sql, 0) })
    await tryIt('batch behind whitespace and a BOM', () => post(stack.url, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(' \n[{"query":"{coins(limit:1){id}}"}]')])), ({ sql }) => assert.equal(sql, 0))
    await tryIt('batch behind a form feed', () => post(stack.url, '\f[{"query":"{coins(limit:1){id}}"}]'), ({ sql }) => assert.equal(sql, 0))
    await tryIt('batch as application/graphql', () => post(stack.url, '[{"query":"{coins(limit:1){id}}"}]', { 'content-type': 'application/graphql' }), ({ sql }) => assert.equal(sql, 0))
    await tryIt('batch, gzip body with Content-Encoding', () => post(stack.url, zlib.gzipSync('[{"query":"{coins(limit:1){id}}"}]'), { 'content-encoding': 'gzip' }), ({ sql }) => assert.equal(sql, 0))
    await tryIt('batch, deflate body', () => post(stack.url, zlib.deflateSync('[{"query":"{coins(limit:1){id}}"}]'), { 'content-encoding': 'deflate' }), ({ sql }) => assert.equal(sql, 0))
    await tryIt('batch, UTF-16LE declared', () => post(stack.url, Buffer.from('[{"query":"{coins(limit:1){id}}"}]', 'utf16le'), { 'content-type': 'application/json; charset=utf-16le' }), ({ status, sql }) => { assert.equal(status, 415); assert.equal(sql, 0) })
    await tryIt('batch, UTF-16LE declared in a second Content-Type header', async () => {
      const body = Buffer.from('[{"query":"{coins(limit:1){id}}"}]', 'utf16le')
      const text = await raw(4470, Buffer.concat([Buffer.from(`POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Type: application/json; charset=utf-16le\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`), body]))
      return { status: Number(/^HTTP\/1.1 (\d+)/.exec(text)?.[1]), text: async () => text.split('\r\n\r\n')[1] ?? '' }
    }, ({ sql }) => assert.equal(sql, 0))
    await tryIt('multipart body', () => post(stack.url, '--b\r\nContent-Disposition: form-data; name="operations"\r\n\r\n{"query":"{coins(limit:1){id}}"}\r\n--b--\r\n', { 'content-type': 'multipart/form-data; boundary=b' }), ({ sql }) => assert.equal(sql, 0))
    await tryIt('urlencoded body', () => post(stack.url, 'query=' + encodeURIComponent('{coins(limit:1){id}}'), { 'content-type': 'application/x-www-form-urlencoded' }), ({ sql }) => assert.equal(sql, 0))
    await tryIt('chunked body, array split over chunks', async () => {
      const text = await raw(4470, `POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n  \r\n1\r\n[\r\n21\r\n{"query":"{coins(limit:1){id}}"}]\r\n0\r\n\r\n`)
      return { status: Number(/^HTTP\/1.1 (\d+)/.exec(text)?.[1]), text: async () => text.split('\r\n\r\n').slice(1).join(' ') }
    }, ({ status, sql }) => { assert.equal(status, 400); assert.equal(sql, 0) })
    await tryIt('pipelined second request carrying a batch', async () => {
      const a = '{"query":"{__typename}"}', b = '[{"query":"{coins(limit:1){id}}"}]'
      const text = await raw(4470, `POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${a.length}\r\n\r\n${a}POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${b.length}\r\nConnection: close\r\n\r\n${b}`)
      return { status: [...text.matchAll(/HTTP\/1.1 (\d+)/g)].map((m) => m[1]).join('+'), text: async () => text.split('\r\n\r\n').at(-1) }
    }, ({ sql }) => assert.equal(sql, 0))
    await tryIt('Content-Length and Transfer-Encoding together', async () => {
      const text = await raw(4470, `POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`)
      return { status: Number(/^HTTP\/1.1 (\d+)/.exec(text)?.[1]) || 'closed', text: async () => text.split('\r\n\r\n').slice(1).join(' ') }
    }, ({ sql }) => assert.equal(sql, 0))
    await tryIt('WebSocket upgrade (graphql-transport-ws)', async () => {
      const text = await raw(4470, `GET /graphql HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: graphql-transport-ws\r\n\r\n`, { timeoutMs: 3000 })
      return { status: Number(/^HTTP\/1.1 (\d+)/.exec(text)?.[1]) || 'closed', text: async () => text.split('\r\n')[0] }
    }, ({ status, sql }) => { assert.notEqual(status, 101); assert.equal(sql, 0) })
    await tryIt('introspection (__schema, full)', () => post(stack.url, q('{__schema{types{name fields{name args{name type{name ofType{name}}} type{name ofType{name ofType{name}}}}}}}')), ({ status }) => assert.equal(status, 200))
    await tryIt('two __schema fields', () => post(stack.url, q('{a:__schema{types{name}} b:__schema{types{name}}}')), refusedNoSql)
    await tryIt('65 kB body', () => post(stack.url, q('{coins(limit:1){id}}' + ' '.repeat(66_000))), ({ status, sql }) => { assert.equal(status, 413); assert.equal(sql, 0) })
    console.log('RECHECK gateway/check probes (real server; "SQL" = statements that reached the database layer):')
    console.log('| request | HTTP | SQL | answer |\n|---|---|---|---|\n' + rows.join('\n'))
  } finally {
    await stack.stop()
  }
})

test('sound (R-13): the upstream server listens on 127.0.0.1 only; the gateway on every interface', async () => {
  const stack = await startStack(4480, { FAKE_PG_ROWS: '1', GQL_UPSTREAM_HOST: '0.0.0.0' })
  try {
    const os = await import('node:os')
    const external = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address
    const tryConnect = (host, port) => new Promise((resolve) => { const s = net.connect({ host, port, timeout: 1500 }); s.on('connect', () => { s.destroy(); resolve('open') }); s.on('error', (e) => resolve(e.code)); s.on('timeout', () => { s.destroy(); resolve('timeout') }) })
    const res = { loopbackUpstream: await tryConnect('127.0.0.1', 4481) }
    if (external) { res.externalUpstream = await tryConnect(external, 4481); res.externalGateway = await tryConnect(external, 4480) }
    console.log(`RECHECK R-13 (GQL_UPSTREAM_HOST=0.0.0.0 in the environment is overridden) ${JSON.stringify(res)}${external ? '' : ' (no non-loopback interface in the sandbox: external side not checked)'}`)
    assert.equal(res.loopbackUpstream, 'open')
    if (external && res.externalGateway === 'open') assert.notEqual(res.externalUpstream, 'open')
  } finally {
    await stack.stop()
  }
})
