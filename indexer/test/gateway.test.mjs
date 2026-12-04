// M-24 (P4B-08) and the stack-trace Low: the gateway in front of the GraphQL API (serve:prod).
// A fake upstream stands in for squid-graphql-server; no database.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'

const { SERVER_FLAGS, loadServeConfig, describeServeConfig, GatewayConfigError } = await import('../lib/server/config.js')
const { createGateway, clientKey, sanitizeError, sanitizeBody, RateLimiter, GATEWAY_DEFAULTS } = await import('../lib/server/gateway.js')
const root = new URL('..', import.meta.url)

function upstream(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler)
    s.listen(0, '127.0.0.1', () => resolve(s))
  })
}
async function withGateway(options, handler, fn) {
  const up = await upstream(handler)
  const gw = createGateway({ ...GATEWAY_DEFAULTS, upstreamPort: up.address().port, ...options })
  await new Promise((r) => gw.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${gw.address().port}/graphql`
  try { return await fn(url) } finally { gw.close(); up.close(); gw.closeAllConnections?.(); up.closeAllConnections?.() }
}
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
const graphql = (res, json) => { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(json)) }

// The body squid-graphql-server sends for a failed SQL statement (captured from 4.12.2).
const DB_ERROR = {
  errors: [{
    message: 'relation "squid_processor.status" does not exist',
    locations: [{ line: 1, column: 3 }],
    path: ['squidStatus'],
    extensions: { code: 'INTERNAL_SERVER_ERROR', exception: { name: 'error', severity: 'ERROR', code: '42P01', file: 'parse_relation.c', routine: 'parserOpenTable', sql: 'SELECT f.height FROM squid_processor.status AS f', parameters: [], stacktrace: ['error: relation "squid_processor.status" does not exist', '    at /Users/someone/tokenator/indexer/node_modules/pg/lib/client.js:694:17'] } },
  }],
  data: { squidStatus: null },
}

test('gateway: error bodies keep message, path and code, never a stack trace, path or SQL (Low)', async () => {
  await withGateway({}, (req, res) => graphql(res, DB_ERROR), async (url) => {
    const text = await (await post(url, { query: '{ squidStatus { height } }' })).text()
    assert.doesNotMatch(text, /stacktrace|node_modules|\/Users\/|SELECT|parse_relation|routine/)
    assert.deepEqual(JSON.parse(text), { errors: [{ message: 'Internal database error', locations: [{ line: 1, column: 3 }], path: ['squidStatus'], extensions: { code: 'INTERNAL_SERVER_ERROR' } }], data: { squidStatus: null } })
  })
  const validation = { message: 'Cannot query field "nope" on type "Coin".', extensions: { code: 'GRAPHQL_VALIDATION_FAILED', exception: { stacktrace: ['GraphQLError: ...', '    at /srv/node_modules/graphql/validation/x.js:1'] } } }
  assert.deepEqual(sanitizeError(validation), { message: validation.message, extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } })
  assert.equal(sanitizeError({ message: 'canceling statement due to statement timeout', extensions: { code: 'INTERNAL_SERVER_ERROR', exception: { code: '57014', sql: 'SELECT 1' } } }).message, 'Query cancelled: it ran longer than the statement timeout')
  const ok = Buffer.from('{"data":{"coins":[{"name":"errors"}]}}')
  assert.equal(sanitizeBody(ok), ok)
  // details on request, for development
  await withGateway({ exposeErrorDetails: true }, (req, res) => graphql(res, DB_ERROR), async (url) => {
    assert.match(await (await post(url, { query: '{ x }' })).text(), /stacktrace/)
  })
})

test('gateway: a response over the byte cap is cut off upstream and replaced by an error (M-24)', async () => {
  const big = { data: { factories: [{ meta: 'm'.repeat(300_000) }] } }
  await withGateway({ maxResponseBytes: 100_000 }, (req, res) => graphql(res, big), async (url) => {
    const res = await post(url, { query: '{ factories(limit: 1) { meta } }' })
    assert.equal(res.status, 400)
    assert.deepEqual((await res.json()).errors[0].extensions, { code: 'RESPONSE_TOO_LARGE' })
  })
  await withGateway({ maxResponseBytes: 400_000 }, (req, res) => graphql(res, big), async (url) => {
    const res = await post(url, { query: '{ factories(limit: 1) { meta } }' })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).data.factories[0].meta.length, 300_000)
  })
})

test('gateway: request byte cap, declared or streamed (M-24)', async () => {
  let reached = 0
  await withGateway({ maxRequestBytes: 1024 }, (req, res) => { reached++; req.resume(); req.on('end', () => graphql(res, { data: {} })) }, async (url) => {
    assert.equal((await post(url, 'x'.repeat(2000))).status, 413)
    // chunked, no content-length
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: new ReadableStream({ start(c) { for (let i = 0; i < 4; i++) c.enqueue(new TextEncoder().encode('y'.repeat(500))); c.close() } }), duplex: 'half' }).catch((e) => e)
    assert.ok(res instanceof Error || res.status === 413)
    assert.equal((await post(url, { query: '{ a }' })).status, 200)
  })
  assert.ok(reached <= 2)
})

test('gateway: per-client rate and concurrency limits; a trusted server token skips them (M-24)', async () => {
  const pending = []
  await withGateway({ requestsPerMinute: 60, burst: 3, maxConcurrentPerClient: 2, maxConcurrent: 3, trustedClientToken: 't'.repeat(32) },
    (req, res) => { req.resume(); if (req.headers['x-hold']) pending.push(res); else graphql(res, { data: { ok: req.headers['x-api-key'] ?? null } }) },
    async (url) => {
      const codes = []
      for (let i = 0; i < 5; i++) codes.push((await post(url, { query: '{ a }' })).status)
      assert.deepEqual(codes, [200, 200, 200, 429, 429])
      const limited = await post(url, { query: '{ a }' })
      assert.equal(limited.headers.get('retry-after'), '1')
      assert.equal(limited.headers.get('access-control-allow-origin'), '*')
      assert.equal((await limited.json()).errors[0].extensions.code, 'RATE_LIMITED')
      // the trusted token is not limited per client and is not passed upstream
      const trusted = await post(url, { query: '{ a }' }, { 'x-api-key': 't'.repeat(32) })
      assert.equal(trusted.status, 200)
      assert.deepEqual(await trusted.json(), { data: { ok: null } })
      assert.equal((await post(url, { query: '{ a }' }, { 'x-api-key': 'wrong' })).status, 429)
      // a CORS preflight does not use the budget
      assert.notEqual((await fetch(url, { method: 'OPTIONS' })).status, 429)
    })
  await withGateway({ maxConcurrentPerClient: 2, maxConcurrent: 3, trustedClientToken: 't'.repeat(32) },
    (req, res) => { req.resume(); if (req.headers['x-hold']) pending.push(res); else graphql(res, { data: {} }) },
    async (url) => {
      const held = [post(url, { query: '{ a }' }, { 'x-hold': '1' }), post(url, { query: '{ a }' }, { 'x-hold': '1' })]
      while (pending.length < 2) await new Promise((r) => setTimeout(r, 10))
      const third = await post(url, { query: '{ a }' })
      assert.equal(third.status, 429)
      assert.equal((await third.json()).errors[0].extensions.code, 'PARALLEL_LIMIT')
      held.push(post(url, { query: '{ a }' }, { 'x-hold': '1', 'x-api-key': 't'.repeat(32) }))
      while (pending.length < 3) await new Promise((r) => setTimeout(r, 10))
      const fourth = await post(url, { query: '{ a }' }, { 'x-api-key': 't'.repeat(32) })
      assert.equal(fourth.status, 503) // the global cap holds for everyone
      for (const res of pending.splice(0)) graphql(res, { data: {} })
      for (const r of await Promise.all(held)) assert.equal(r.status, 200)
      assert.equal((await post(url, { query: '{ a }' })).status, 200) // slots are released
    })
})

test('gateway: client address from the socket or the trusted X-Forwarded-For hop; IPv6 by /64', () => {
  assert.equal(clientKey('10.0.0.1', '1.2.3.4', 0), '10.0.0.1') // header ignored without trusted hops
  assert.equal(clientKey('10.0.0.1', '6.6.6.6, 1.2.3.4', 1), '1.2.3.4') // what the proxy appended
  assert.equal(clientKey('10.0.0.1', ['6.6.6.6', '1.2.3.4, 10.0.0.9'], 2), '1.2.3.4')
  assert.equal(clientKey('10.0.0.1', '1.2.3.4:5678', 1), '1.2.3.4')
  assert.equal(clientKey('10.0.0.1', 'garbage', 1), '10.0.0.1')
  assert.equal(clientKey('::ffff:10.0.0.1', undefined, 0), '10.0.0.1')
  assert.equal(clientKey('10.0.0.1', '2001:db8:1:2:aaaa::1', 1), '2001:db8:1:2::/64')
  assert.equal(clientKey('10.0.0.1', '[2001:db8:1:2:bbbb::7]:443', 1), '2001:db8:1:2::/64')
  let now = 0
  const limiter = new RateLimiter(60, 2, () => now)
  assert.deepEqual([limiter.take('a'), limiter.take('a'), limiter.take('a') > 0], [0, 0, true])
  now += 1000
  assert.equal(limiter.take('a'), 0) // one token a second
})

test('serve:prod runs the gateway; GQL_TRUST_PROXY_HOPS must be set (M-24)', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
  assert.equal(pkg.scripts['serve:prod'], 'node lib/server/serve.js')
  const commands = JSON.parse(readFileSync(new URL('commands.json', root), 'utf8'))
  assert.deepEqual(commands.commands['serve:prod'].cmd, ['node', 'lib/server/serve.js'])
  assert.match(readFileSync(new URL('Dockerfile-explorer', root), 'utf8'), /CMD \["npm", "run", "serve:prod"\]/)

  assert.throws(() => loadServeConfig({}), (e) => e instanceof GatewayConfigError && /GQL_TRUST_PROXY_HOPS must be set/.test(e.message))
  assert.throws(() => loadServeConfig({ GQL_TRUST_PROXY_HOPS: '6' }), GatewayConfigError)
  assert.throws(() => loadServeConfig({ GQL_TRUST_PROXY_HOPS: '1', GQL_TRUSTED_CLIENT_TOKEN: 'short' }), GatewayConfigError)
  const c = loadServeConfig({ GQL_PORT: '4350', GQL_TRUST_PROXY_HOPS: '1' })
  assert.equal(c.publicPort, 4350)
  assert.equal(c.gateway.upstreamPort, 4351)
  assert.equal(c.gateway.trustProxyHops, 1)
  assert.equal(c.gateway.exposeErrorDetails, false)
  assert.equal(c.gateway.logClientAddress, false)
  assert.match(describeServeConfig(c), /X-Forwarded-For entry 1 from the right.*error details hidden/)
  for (const flag of ['--max-root-fields', '--sql-statement-timeout', '--max-request-size'])
    assert.ok(SERVER_FLAGS.includes(flag), flag)
  // test/graphql-limits.test.mjs checks the frontend's queries against this value
  assert.equal(SERVER_FLAGS[SERVER_FLAGS.indexOf('--max-response-size') + 1], '120000')
})
