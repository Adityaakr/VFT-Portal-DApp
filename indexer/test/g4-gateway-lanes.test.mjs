// G3 review of 2026-12-08, indexer gateway residuals: RCE-01 (response bytes per address per
// minute), RCE-02 (a trusted lane with its own upstream and database pool) and the indexer side of
// RCF-07 (the trusted lane is rate-limited as a whole and per end user it names).
// Fake upstreams stand in for squid-graphql-server; no database.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

const { loadServeConfig, upstreamProcess, serverFlags, SERVER_FLAGS, describeServeConfig } = await import('../lib/server/config.js')
const { createGateway, GATEWAY_DEFAULTS } = await import('../lib/server/gateway.js')

const TOKEN = 'g4-trusted-client-token-0123456789abcdef'
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)) })
const json = (res, body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)) }
async function withLanes(options, publicHandler, trustedHandler, fn) {
  const pub = await listen(publicHandler)
  const tru = trustedHandler ? await listen(trustedHandler) : undefined
  const gw = createGateway({ ...GATEWAY_DEFAULTS, trustProxyHops: 1, upstreamPort: pub.address().port, trustedUpstreamPort: tru?.address().port, ...options })
  await new Promise((r) => gw.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${gw.address().port}/graphql`
  try { return await fn(url) } finally { for (const s of [gw, pub, tru].filter(Boolean)) { s.close(); s.closeAllConnections?.() } }
}
const post = (url, headers = {}, query = '{ coins(limit: 1) { id } }') => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query }) })
const code = async (res) => (await res.json()).errors?.[0]?.extensions?.code

test('RCE-01: response bytes are budgeted per client address per minute, and per IPv6 /48', async () => {
  const body = JSON.stringify({ data: { raw: 'r'.repeat(400_000) } })
  const MiB = 1024 * 1024
  await withLanes({ responseBytesPerMinute: MiB, networkResponseBytesPerMinute: 2 * MiB }, (req, res) => { req.resume(); json(res, body) }, undefined, async (url) => {
    const a = { 'x-forwarded-for': '198.51.100.7' }
    const statuses = []
    for (let i = 0; i < 4; i++) { const r = await post(url, a); statuses.push(r.status === 429 ? `429 ${await code(r)}` : r.status); if (r.status === 200) await r.arrayBuffer() }
    // 3 x 400 kB spends the 1 MiB budget (the third may overrun it); the fourth waits
    assert.deepEqual(statuses, [200, 200, 200, '429 RESPONSE_BUDGET'])
    const refused = await post(url, a)
    assert.equal(refused.status, 429)
    assert.ok(Number(refused.headers.get('retry-after')) >= 1)
    await refused.arrayBuffer()
    // another address has its own budget
    const other = await post(url, { 'x-forwarded-for': '198.51.100.8' })
    assert.equal(other.status, 200); await other.arrayBuffer()
    // /64s of one /48 share the network budget (2 MiB = 6 answers here)
    const net = []
    for (let i = 0; i < 8; i++) { const r = await post(url, { 'x-forwarded-for': `2001:db8:7:${i.toString(16)}::1` }); net.push(r.status); await r.arrayBuffer() }
    assert.deepEqual(net.slice(0, 5), [200, 200, 200, 200, 200])
    assert.equal(net.at(-1), 429)
    console.log(`G4 RCE-01 byte budget: one address ${JSON.stringify(statuses)}; 8 /64s of one /48 ${JSON.stringify(net)}`)
  })
})

test('RCE-01: bytes of an answer cut at the response cap are charged too', async () => {
  const big = JSON.stringify({ data: { raw: 'r'.repeat(900_000) } })
  await withLanes({ maxResponseBytes: 200_000, responseBytesPerMinute: 1024 * 1024 }, (req, res) => { req.resume(); json(res, big) }, undefined, async (url) => {
    const a = { 'x-forwarded-for': '198.51.100.9' }
    const seen = []
    for (let i = 0; i < 12; i++) { const r = await post(url, a); seen.push(r.status === 429 ? await code(r) : r.status); if (r.status !== 429) await r.arrayBuffer() }
    assert.ok(seen.includes('RESPONSE_BUDGET'), JSON.stringify(seen))
  })
})

test('RCE-02: trusted requests go to their own upstream; a full public lane does not reach them', async () => {
  const held = []
  const publicHandler = (req, res) => { req.resume(); held.push(res) } // never answers: every public slot stays busy
  let trustedServed = 0
  await withLanes({ trustedClientToken: TOKEN, maxConcurrent: 4, maxConcurrentPerClient: 4 }, publicHandler, (req, res) => { req.resume(); trustedServed++; json(res, { data: { lane: 'trusted' } }) }, async (url) => {
    const pending = Array.from({ length: 4 }, () => post(url, { 'x-forwarded-for': '203.0.113.1' }).catch(() => undefined))
    while (held.length < 4) await new Promise((r) => setTimeout(r, 20))
    const busy = await post(url, { 'x-forwarded-for': '203.0.113.2' })
    assert.equal(busy.status, 503)
    assert.equal(await code(busy), 'BUSY')
    const trusted = await post(url, { 'x-forwarded-for': '203.0.113.3', 'x-api-key': TOKEN })
    assert.equal(trusted.status, 200)
    assert.deepEqual(await trusted.json(), { data: { lane: 'trusted' } })
    assert.equal(trustedServed, 1)
    for (const res of held) json(res, { data: {} })
    await Promise.all(pending)
  })
})

test('RCE-02: the trusted lane has its own concurrency cap', async () => {
  const held = []
  await withLanes({ trustedClientToken: TOKEN, trustedMaxConcurrent: 2 }, (req, res) => { req.resume(); json(res, { data: { lane: 'public' } }) }, (req, res) => { req.resume(); held.push(res) }, async (url) => {
    const t = { 'x-api-key': TOKEN }
    const pending = [post(url, t), post(url, t)]
    while (held.length < 2) await new Promise((r) => setTimeout(r, 20))
    const third = await post(url, t)
    assert.equal(third.status, 503)
    await third.arrayBuffer()
    // the public lane is unaffected
    const pub = await post(url, { 'x-forwarded-for': '203.0.113.9' })
    assert.deepEqual(await pub.json(), { data: { lane: 'public' } })
    for (const res of held) json(res, { data: {} })
    await Promise.all(pending)
  })
})

test('RCF-07 (indexer side): random well-formed ids through the trusted key cannot send unbounded queries', async () => {
  let served = 0
  const ok = (req, res) => { req.resume(); served++; json(res, { data: { coinById: null } }) }
  await withLanes({ trustedClientToken: TOKEN, trustedRequestsPerMinute: 60, trustedBurst: 10, requestsPerMinute: 60, burst: 3 }, ok, ok, async (url) => {
    const id = () => '0x' + [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const q = () => `{ coinById(id: "${id()}") { id } }`
    // one visitor's address, named by the frontend's server: the visitor's own rate applies
    const visitor = []
    for (let i = 0; i < 5; i++) { const r = await post(url, { 'x-api-key': TOKEN, 'x-client-address': '192.0.2.10' }, q()); visitor.push(r.status); await r.arrayBuffer() }
    assert.deepEqual(visitor, [200, 200, 200, 429, 429])
    // 20 random ids (G3's probe), each from a new visitor address: the trusted lane's own rate bounds them
    const flood = []
    for (let i = 0; i < 20; i++) { const r = await post(url, { 'x-api-key': TOKEN, 'x-client-address': `192.0.2.${100 + i}` }, q()); flood.push(r.status); await r.arrayBuffer() }
    assert.equal(flood.filter((s) => s === 200).length, 10 - 3)
    assert.ok(served <= 10, `${served} queries reached the server`)
    // a public client cannot use x-client-address to pick another bucket
    const pub = []
    for (let i = 0; i < 4; i++) { const r = await post(url, { 'x-forwarded-for': '192.0.2.200', 'x-client-address': `192.0.2.${i}` }); pub.push(r.status); await r.arrayBuffer() }
    assert.deepEqual(pub, [200, 200, 200, 429])
    console.log(`G4 RCF-07 trusted lane: one visitor ${JSON.stringify(visitor)}; 20 random ids from 20 visitors ${JSON.stringify(flood)}; queries that reached the server ${served}`)
  })
})

test('RCE-02 config: one server process per lane, each with its own pool and statement timeout', () => {
  const env = { DEPLOY_ENV: 'production', GQL_PORT: '4350', GQL_TRUST_PROXY_HOPS: '1' }
  const solo = loadServeConfig(env)
  assert.equal(solo.lanes.trusted, undefined)
  assert.equal(solo.gateway.trustedUpstreamPort, undefined)
  const c = loadServeConfig({ ...env, GQL_TRUSTED_CLIENT_TOKEN: TOKEN })
  assert.deepEqual(c.lanes, { public: { port: 4351, dbPoolSize: 5, statementTimeoutMs: 1000 }, trusted: { port: 4352, dbPoolSize: 3, statementTimeoutMs: 5000 } })
  assert.equal(c.gateway.trustedUpstreamPort, 4352)
  const pub = upstreamProcess(c, '/x/run.js', {}, 'public')
  const tru = upstreamProcess(c, '/x/run.js', {}, 'trusted')
  assert.equal(pub.env.GQL_PORT, '4351'); assert.equal(tru.env.GQL_PORT, '4352')
  assert.equal(pub.env.GQL_DB_CONNECTION_POOL_SIZE, '5'); assert.equal(tru.env.GQL_DB_CONNECTION_POOL_SIZE, '3')
  const timeout = (args) => args[args.indexOf('--sql-statement-timeout') + 1]
  assert.equal(timeout(pub.args), '1000'); assert.equal(timeout(tru.args), '5000')
  assert.equal(SERVER_FLAGS[SERVER_FLAGS.indexOf('--sql-statement-timeout') + 1], '5000') // unchanged
  assert.deepEqual(serverFlags(1000).length, SERVER_FLAGS.length)
  assert.match(describeServeConfig(c), /public lane: 5 DB connections, statements <= 1000 ms.*trusted lane: 127\.0\.0\.1:4352, 3 DB connections/)
  const custom = loadServeConfig({ ...env, GQL_TRUSTED_CLIENT_TOKEN: TOKEN, GQL_PUBLIC_STATEMENT_TIMEOUT_MS: '800', GQL_PUBLIC_DB_POOL_SIZE: '6', GQL_TRUSTED_UPSTREAM_PORT: '4999' })
  assert.deepEqual(custom.lanes.public, { port: 4351, dbPoolSize: 6, statementTimeoutMs: 800 })
  assert.equal(custom.lanes.trusted.port, 4999)
  assert.throws(() => loadServeConfig({ ...env, GQL_TRUSTED_CLIENT_TOKEN: TOKEN, GQL_TRUSTED_UPSTREAM_PORT: '4351' }), /must differ/)
  assert.throws(() => upstreamProcess(solo, '/x/run.js', {}, 'trusted'), /no trusted lane/)
})
