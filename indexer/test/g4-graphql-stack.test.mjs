// G3 review of 2026-12-08, RCE-01 and RCE-02 residuals on the real stack. RCE-01 ported from .g3lab/agents/e/new/g3-rce01-graphql.test.mjs
// and inverted: the real serve:prod stack (gateway -> squid-graphql-server -> check.ts) with
// Postgres replaced by test/recheck/fake-pg.cjs (every table "has" FAKE_PG_ROWS rows; raw is about
// 16 KiB, the indexer's own cap). Ports 4490-4495.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startStack, postCount } from './recheck/_stack.mjs'

const A = (i) => `a${String(i).padStart(2, '0')}${'x'.repeat(29)}` // 32-byte aliases (the cap)

test('G3 RCE-01 residual inverted: aliased or plain copies of raw are refused before the server builds anything', async () => {
  const stack = await startStack(4490, { FAKE_PG_ROWS: '8000', GQL_TRUST_PROXY_HOPS: '1' })
  try {
    const queries = {
      'no alias, raw x 234 rows (G3: 3.7 MiB)': `{memcoinFactoryEvents(limit:234){raw}}`,
      'raw + 1 alias x 234 rows (G3: 7.3 MiB delivered)': `{memcoinFactoryEvents(limit:234){raw ${A(0)}:raw}}`,
      '16 aliases x 62 rows': `{memcoinFactoryEvents(limit:62){${Array.from({ length: 16 }, (_, i) => `${A(i)}:raw`).join(' ')}}}`,
      'raw + 4 aliases x 234 rows (G3: 18.3 MiB built)': `{memcoinFactoryEvents(limit:234){raw ${Array.from({ length: 4 }, (_, i) => `${A(i)}:raw`).join(' ')}}}`,
      'connection edges first:5000, 1 aliased id (G3E-06)': `{transfersConnection(orderBy:id_ASC,first:5000){edges{node{${A(0)}:id}}}}`,
    }
    for (const [what, query] of Object.entries(queries)) {
      stack.clearSql()
      const body = JSON.stringify({ query })
      const up = await postCount(stack.upstreamUrl, body)
      const gw = await postCount(stack.url, body, { 'x-forwarded-for': '10.0.0.1' })
      const sql = stack.sql().filter((l) => l.sql).length
      console.log(`G4 RCE-01 ${what}: request ${Buffer.byteLength(body)} B -> server ${up.status} ${up.bytes} B, gateway ${gw.status} ${gw.bytes} B, SQL statements ${sql}: ${up.head.slice(0, 110)}`)
      assert.ok(up.bytes < 1024, `${what}: the server answered ${up.bytes} bytes`)
      assert.match(up.head, /query refused: (the answer could take|aliased fields repeat|transfersConnection asks for 5000 rows)/)
      assert.equal(sql, 0, `${what}: no SQL runs`)
    }
    // the largest raw page the byte price admits is served
    const ok = await postCount(stack.url, JSON.stringify({ query: '{memcoinFactoryEvents(limit:85){raw}}' }), { 'x-forwarded-for': '10.0.0.2' })
    assert.equal(ok.status, 200)
    assert.ok(ok.bytes > 85 * 16_000 && ok.bytes < 4 * 2 ** 20, `${ok.bytes} bytes`)
  } finally { await stack.stop() }
})

test('G3 RCE-01 residual inverted: three addresses inside their limits get their byte budget, not gigabytes', async () => {
  const stack = await startStack(4493, { FAKE_PG_ROWS: '8000', GQL_TRUST_PROXY_HOPS: '1', GQL_RESPONSE_BYTES_PER_MINUTE: String(8 * 2 ** 20) })
  try {
    const query = '{memcoinFactoryEvents(limit:85){raw}}' // the largest the byte price admits, ~1.4 MB each
    const statuses = {}
    let delivered = 0
    const started = Date.now()
    await Promise.all([1, 2, 3].map(async (c) => {
      let n = 0
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (n < 120) {
          const i = n++
          const r = await postCount(stack.url, JSON.stringify({ query: query.replace('limit:85', `limit:85,offset:${c * 1000 + i}`) }), { 'x-forwarded-for': `10.0.${c}.1` })
          const code = /"code":"([A-Z_]+)"/.exec(r.head)?.[1]
          statuses[`${r.status}${code ? ' ' + code : ''}`] = (statuses[`${r.status}${code ? ' ' + code : ''}`] ?? 0) + 1
          if (r.status === 200) delivered += r.bytes
        }
      }))
    }))
    const took = Date.now() - started
    const honest = await postCount(stack.url, JSON.stringify({ query: '{coins(limit:1){id}}' }), { 'x-forwarded-for': '10.9.9.9' })
    console.log(`G4 RCE-01 load: 3 addresses x 120 requests of the largest raw page, budget 8 MiB/min each: ${JSON.stringify(statuses)} in ${(took / 1000).toFixed(1)} s; delivered ${(delivered / 2 ** 20).toFixed(1)} MiB (G3: 2.57 GiB with raw + 1 alias); honest 4th address ${honest.status}`)
    // each address gets its budget plus at most the answers already in flight when it ran out
    assert.ok(delivered < 3 * (8 + 4 * 1.5 + 2) * 2 ** 20, `${delivered} bytes`)
    assert.ok((statuses['429 RESPONSE_BUDGET'] ?? 0) > 0)
    assert.equal(honest.status, 200)
  } finally { await stack.stop() }
})

test('G3 RCE-02 inverted: serve:prod starts one server per lane, each with its own pool and statement timeout', async () => {
  const TOKEN = 'g4-trusted-client-token-0123456789abcdef'
  // Every SELECT takes 1.5 s; the public lane's 4 slots are held by slow public queries.
  const stack = await startStack(4495, { FAKE_PG_ROWS: '1', FAKE_PG_DELAY_MS: '1500', GQL_TRUST_PROXY_HOPS: '1', GQL_TRUSTED_CLIENT_TOKEN: TOKEN, GQL_MAX_CONCURRENT: '4', GQL_MAX_CONCURRENT_PER_CLIENT: '4' })
  try {
    const pools = stack.sql().filter((l) => l.pool).map((l) => l.pool)
    console.log(`G4 RCE-02 pools the two servers opened: ${JSON.stringify(pools)}`)
    assert.deepEqual(pools.map((p) => `${p.max}/${p.statement_timeout}`).sort(), ['3/5000', '5/1000'])
    assert.match(stack.output(), /public lane: 5 DB connections, statements <= 1000 ms.*trusted lane: 127\.0\.0\.1:4497, 3 DB connections, statements <= 5000 ms/)
    const slow = (i, headers) => postCount(stack.url, JSON.stringify({ query: `{transfers(limit:1,offset:${i}){id}}` }), headers)
    const held = Array.from({ length: 4 }, (_, i) => slow(i, { 'x-forwarded-for': '10.3.0.1' }))
    await new Promise((r) => setTimeout(r, 300))
    const busy = await slow(10, { 'x-forwarded-for': '10.4.0.1' })
    const trusted = await slow(11, { 'x-forwarded-for': '10.5.0.1', 'x-api-key': TOKEN })
    console.log(`G4 RCE-02 public lane full: an honest client gets ${busy.status}; the trusted key gets ${trusted.status} in ${trusted.ms} ms (G3: median 4.75 s, worst 8.5 s)`)
    assert.equal(busy.status, 503)
    assert.equal(trusted.status, 200)
    assert.ok(trusted.ms < 3000, `${trusted.ms} ms`)
    await Promise.all(held)
  } finally { await stack.stop() }
})
