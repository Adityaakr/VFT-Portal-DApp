// G5 review (indexer slice): attacks on the G4 fixes of the GraphQL API (RCE-01 byte pricing and
// byte budget, RCE-02 lanes, RCF-07 trusted lane). The REAL serve:prod stack (gateway + one
// squid-graphql-server per lane + check.ts), production mode, GQL_TRUST_PROXY_HOPS=1 (the
// X-Forwarded-For entry stands for the client's address).
// - Tests marked [pg] need a REAL throwaway Postgres with the indexer's tables and the G5 seed
//   (.g5lab/sub-indexer/seed-balances.sql, seed-balances-150k.sql, seed-transfers.sql):
//   G5_PG_PORT=55432. Skipped otherwise.
// - The others use test/recheck/fake-pg.cjs.
// Ports 5690-5699.
// Ported from the G5 review (2026-12-08, Appendix B.15) and inverted for the G6 fixes:
// G5-E-01 (every list needs a limit of at most 1000) and G5-E-02 (a budget of server time per
// address). G5-E-01 is refused before any SQL, so it runs on fake-pg here; G5-E-02 runs on fake-pg
// with every SELECT taking 1 s (what the 1 s statement timeout leaves of G5's slow filter), and on
// the real seeded Postgres when G5_PG_PORT is set (not run for G6: no seed in this tree).
// Run: npm run build && node --test --test-concurrency=1 test/g5-gateway.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { startStack, postCount, sleep, tally, codeOf, PG_PORT } from './_g5stack.mjs'

const require = createRequire(import.meta.url)
const { loadModel } = require('@subsquid/openreader/lib/tools')
const { getSchemaBuilder } = require('@subsquid/openreader/lib/dialect')
const { parse, Kind } = require('graphql')
const { checkOperation, LIMITS } = await import('../lib/server-extension/check.js')
const model = loadModel(new URL('../schema.graphql', import.meta.url).pathname)
const schema = (await getSchemaBuilder({ model })).build()

/** The byte price check.ts gives a query (what the "4 MiB" cap compares). */
function price(query, variables) {
  const doc = parse(query)
  const op = doc.definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION)
  const fragments = new Map(doc.definitions.filter((d) => d.kind === Kind.FRAGMENT_DEFINITION).map((d) => [d.name.value, d]))
  return checkOperation(schema, op, fragments, variables, { introspection: false }).bytes
}

const PG = { skip: !PG_PORT && 'G5_PG_PORT not set (needs the seeded throwaway Postgres)' }
const C150 = '0x' + '0'.repeat(62) + '14' // the seeded coin with 150 000 holders
const TOKEN = 'g5-trusted-client-token-0123456789abcdef'

test('G5-E-01 inverted: Coin.balances without limit is refused by the check before any SQL, on both lanes and through the gateway', async () => {
  const stack = await startStack(5690, { FAKE_PG_ROWS: '150000', GQL_TRUSTED_CLIENT_TOKEN: TOKEN }, { realPg: false })
  try {
    // One root field: the coin with 150 000 holders (seed-balances-150k.sql).
    const one = (k) => `{coins(where:{id_eq:"${C150}",holders_gt:${k}},limit:1){balances{address balance}}}`
    // Six root fields (--max-root-fields 6), each the same coin.
    const six = (k) => '{' + Array.from({ length: 6 }, (_, i) => `r${i}:coins(where:{id_eq:"${C150}",holders_gt:${k}},limit:1){balances{address balance}}`).join(' ') + '}'
    for (const [label, q] of [['1 root field', one], ['6 root fields', six]]) {
      assert.throws(() => price(q(0)), /balances is a list: give it a limit of at most 1000 rows/)
      const sql0 = stack.sql().filter((l) => l.sql).length
      const up = await postCount(stack.upstreamUrl, { query: q(0) })
      const trusted = await postCount(stack.url, { query: q(2) }, { 'x-forwarded-for': '10.1.0.2', 'x-api-key': TOKEN })
      const gw = await postCount(stack.url, { query: q(1) }, { 'x-forwarded-for': '10.1.0.1' })
      const sql = stack.sql().filter((l) => l.sql).length - sql0
      console.log(`G6 G5-E-01 [${label}] request ${up.request} B: public lane's server ${up.status} ${up.bytes} B in ${up.ms} ms (${up.head.slice(0, 90)}); trusted lane ${trusted.status}; through the gateway ${gw.status} ${gw.bytes} B; SQL statements ${sql} (G5: 200 with 24.6 MiB / 147.6 MiB built)`)
      for (const r of [up, trusted, gw]) {
        assert.equal(r.status, 400)
        assert.ok(r.bytes < 1024, `${r.bytes}`)
        assert.match(r.head, /balances is a list/)
      }
      assert.equal(sql, 0)
    }
    // 4 addresses x 4 six-root requests at once: every one is refused at once.
    const t0 = Date.now()
    const attack = await Promise.all(Array.from({ length: 16 }, (_, i) => postCount(stack.url, { query: six(100 + i) }, { 'x-forwarded-for': `10.2.${i >> 2}.1` })))
    const took = Date.now() - t0
    const honest = await postCount(stack.url, { query: '{coins(limit:1){id}}' }, { 'x-forwarded-for': '10.9.0.1' })
    console.log(`G6 G5-E-01 4 addresses x 4 six-root requests at once: ${JSON.stringify(tally(attack))} in ${took} ms; lane RSS ${stack.laneRssMiB().join('/')} MiB; an honest client then: ${honest.status}`)
    assert.ok(attack.every((r) => r.status === 400 && /balances is a list/.test(r.head)), JSON.stringify(tally(attack)))
    assert.equal(honest.status, 200)
  } finally { await stack.stop() }
})

/**
 * G5's G5-E-02 run: 4 addresses keep 4 slow requests in flight each (and wait Retry-After on a
 * refusal) for T ms; honest browser clients (a new address each) and the trusted lane query
 * meanwhile. Returns the tallies.
 */
async function holdThePublicLane(stack, slow, T) {
  const one = await postCount(stack.url, { query: slow(0) }, { 'x-forwarded-for': '10.3.9.9' })
  await sleep(1500)
  const started = Date.now()
  const stopAt = started + T
  const attack = []
  let n = 1
  const attackers = Array.from({ length: 4 }, (_, c) => Array.from({ length: 4 }, async () => {
    while (Date.now() < stopAt) {
      const r = await postCount(stack.url, { query: slow(n++) }, { 'x-forwarded-for': `10.3.${c}.1` })
      r.at = Date.now() - started
      attack.push(r)
      if (r.status === 429 || r.status === 503) await sleep(1000) // Retry-After: 1
    }
  })).flat()
  await sleep(1000)
  const loop = async (headers) => {
    const out = []
    let i = 0
    while (Date.now() < stopAt - 1000) {
      const r = await postCount(stack.url, { query: `{coins(limit:1,offset:${i % 10}){id}}` }, typeof headers === 'function' ? headers(i) : headers)
      r.at = Date.now() - started
      out.push(r)
      i++
      await sleep(250)
    }
    return out
  }
  const [honest, trusted] = await Promise.all([
    loop((i) => ({ 'x-forwarded-for': `10.4.${i >> 8}.${i & 255}` })),
    loop({ 'x-forwarded-for': '10.5.0.1', 'x-api-key': TOKEN }),
  ])
  await Promise.all(attackers)
  return { one, attack, honest, trusted }
}

const ms = (list) => { const s = list.map((r) => r.ms).sort((a, b) => a - b); return s.length ? `median ${s[s.length >> 1]} ms, worst ${s.at(-1)} ms` : '-' }

test('G5-E-02 inverted (fake-pg, every SELECT 1 s): 4 addresses x 4 slow requests in flight no longer hold the public lane', async () => {
  const stack = await startStack(5696, { FAKE_PG_ROWS: '10', FAKE_PG_DELAY_MS: '1000', GQL_TRUSTED_CLIENT_TOKEN: TOKEN }, { realPg: false })
  try {
    const slow = (n) => `{coins(limit:10,where:{transfers_some:{amount_gt:"${1000999999 + n}"}}){id}}`
    const T = 30_000
    const { one, attack, honest, trusted } = await holdThePublicLane(stack, slow, T)
    const late = honest.filter((r) => r.at > 5_000)
    const served = attack.filter((r) => r.status === 200)
    console.log(`G6 G5-E-02 [every SELECT 1 s] one alone: ${one.status} in ${one.ms} ms. 4 addresses x 4 in flight for ${T / 1000} s: ${JSON.stringify(tally(attack))} (${served.length} served, about ${(served.length / 4 / (T / 60_000)).toFixed(0)} per address per minute). Honest browser clients (a new address each), whole run: ${JSON.stringify(tally(honest))}, ${ms(honest)}; after the first 5 s: ${JSON.stringify(tally(late))}. Trusted lane: ${JSON.stringify(tally(trusted))}, ${ms(trusted)} (G5: honest 503 BUSY 171 of 171)`)
    assert.ok((tally(attack)['429 SERVER_TIME_BUDGET'] ?? 0) > 0)
    // each address is served about its budget: 6 s at once, then 12 s a minute, plus what it had in flight
    assert.ok(served.length <= 4 * (6 + 12 * (T / 60_000) + 4 + 4), `${served.length}`)
    assert.ok(late.length > 10)
    assert.ok(late.filter((r) => r.status === 200).length >= 0.9 * late.length, JSON.stringify(tally(late)))
    assert.ok(trusted.every((r) => r.status === 200), JSON.stringify(tally(trusted)))
  } finally { await stack.stop() }
})

test('[pg] G5-E-02 inverted (RCE-02): a few addresses no longer hold the public lane', PG, async () => {
  const stack = await startStack(5692, { GQL_TRUSTED_CLIENT_TOKEN: TOKEN })
  try {
    // SQL that runs into the 1 s statement timeout: no transfer is above 1 000 999 999, so the
    // EXISTS scans all 3 M transfers (G3's slowest allowed filter).
    const slow = (n) => `{coins(limit:10,where:{transfers_some:{amount_gt:"${1000999999 + n}"}}){id}}`
    const T = 45_000
    const { one, attack, honest, trusted } = await holdThePublicLane(stack, slow, T)
    const late = honest.filter((r) => r.at > 15_000)
    console.log(`G6 G5-E-02 [slow SQL, cut at 1 s] one alone: ${one.status} ${codeOf(one) ?? ''} in ${one.ms} ms. 4 addresses x 4 in flight for ${T / 1000} s: ${JSON.stringify(tally(attack))}. Honest browser clients (a new address each), whole run: ${JSON.stringify(tally(honest))}, ${ms(honest)}; after the first 15 s: ${JSON.stringify(tally(late))}. Trusted lane: ${JSON.stringify(tally(trusted))}, ${ms(trusted)}`)
    assert.ok((tally(attack)['429 SERVER_TIME_BUDGET'] ?? 0) > 0)
    assert.ok(late.filter((r) => r.status === 200).length >= 0.9 * late.length, JSON.stringify(tally(late)))
  } finally { await stack.stop() }
})

test('G5-E lanes (held): no header form reaches the trusted lane without the exact token', async () => {
  // Every SELECT takes 8 s; the public lane (cap 4) is held by 4 slow requests of one address. A
  // probe that reaches the public lane is refused at once (503 BUSY); one that reaches the trusted
  // lane is served after 8 s. All probes run at the same time, while the public lane is full.
  const stack = await startStack(5694, { FAKE_PG_ROWS: '1', FAKE_PG_DELAY_MS: '8000', GQL_TRUSTED_CLIENT_TOKEN: TOKEN, GQL_MAX_CONCURRENT: '4', GQL_MAX_CONCURRENT_PER_CLIENT: '4' }, { realPg: false })
  try {
    const slow = (i, headers) => postCount(stack.url, JSON.stringify({ query: `{transfers(limit:1,offset:${i}){id}}` }), headers)
    const held = Array.from({ length: 4 }, (_, i) => slow(i, { 'x-forwarded-for': '10.6.0.1' }))
    await sleep(500)
    const probes = {
      'no key': {},
      'wrong key': { 'x-api-key': TOKEN.slice(0, -1) + 'x' },
      'key upper-cased': { 'x-api-key': TOKEN.toUpperCase() },
      'key twice (two header lines)': { 'x-api-key': [TOKEN, TOKEN] },
      'key as Authorization: Bearer': { authorization: `Bearer ${TOKEN}` },
      'x-client-address only': { 'x-client-address': '10.6.0.9' },
      'key with a trailing space (HTTP trims it)': { 'x-api-key': TOKEN + ' ' },
      'X-API-KEY (header names are case-insensitive)': { 'X-API-KEY': TOKEN },
    }
    const entries = Object.entries(probes)
    const results = await Promise.all(entries.map(([, h], i) => slow(10 + i, { 'x-forwarded-for': `10.7.0.${i + 1}`, ...h })))
    const out = Object.fromEntries(entries.map(([what], i) => [what, `${results[i].status}${codeOf(results[i]) ? ' ' + codeOf(results[i]) : ''} in ${results[i].ms} ms`]))
    console.log(`G5-E lanes, public lane full: ${JSON.stringify(out)}`)
    for (const [what, s] of Object.entries(out)) {
      if (/trailing space|case-insensitive/.test(what)) assert.match(s, /^200 /, what)
      else assert.match(s, /^503 BUSY/, what)
    }
    await Promise.all(held)
  } finally { await stack.stop() }
})

test('G5-E budget keys (held, with notes): which addresses share a byte budget', async () => {
  const { clientKey, networkOf } = await import('../lib/server/gateway.js')
  const cases = [
    ['1.1.1.1, 10.0.0.5', 'client-written entry, proxy appended 10.0.0.5'],
    [['6.6.6.6', '10.0.0.5'], 'two X-Forwarded-For lines'],
    ['10.0.0.5:4444', 'port'],
    ['[2001:db8:1:2::1]:443', 'bracketed IPv6 with port'],
    ['2001:DB8:1:2::1%eth0', 'upper case and zone id'],
    ['::ffff:10.0.0.5', 'IPv4-mapped, dotted'],
    ['::ffff:a00:5', 'IPv4-mapped, hex'],
    ['::ffff:a00:6', 'another IPv4-mapped, hex'],
    ['2002:c000:204::1', '6to4 of 192.0.2.4'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'Teredo client A'],
    ['2001:0:4136:e378:8000:63bf:1234:5678', 'Teredo client B (same relay)'],
    ['garbage', 'garbage entry (falls back to the socket)'],
  ]
  const rows = cases.map(([xff, what]) => {
    const key = clientKey('127.0.0.1', xff, 1)
    return `${what}: ${JSON.stringify(xff)} -> ${key} (network ${networkOf(key)})`
  })
  console.log('G5-E budget keys (GQL_TRUST_PROXY_HOPS=1):\n  ' + rows.join('\n  '))
  assert.equal(clientKey('127.0.0.1', '1.1.1.1, 10.0.0.5', 1), '10.0.0.5')
  assert.equal(clientKey('127.0.0.1', ['6.6.6.6', '10.0.0.5'], 1), '10.0.0.5')
  // Hex IPv4-mapped forms are not folded: they share one /64 (and /48) bucket.
  assert.equal(clientKey('127.0.0.1', '::ffff:a00:5', 1), clientKey('127.0.0.1', '::ffff:a00:6', 1))
})

test('[pg] G5-E pricing sweep (held except G5-E-01): real answers vs the check.ts price for many query shapes', PG, async () => {
  const stack = await startStack(5698)
  try {
    const all = 'id name symbol decimals initialSupply maxSupply website telegram twitter discord description image screenshots admins adminCount distributed minted burned circulatingSupply holders createdBy timestamp kind excludedHolders memeId factoryProgram killedAt'
    const queries = {
      'coins x20, every scalar': `{coins(limit:20){${all}}}`,
      'coins x20 via a fragment spread 3 times under aliases': `{a:coins(limit:20){...F} b:coins(limit:20,offset:0){...F} c:coins(limit:20,offset:1){...F}} fragment F on Coin{${all}}`,
      'inline fragment + @include(if:true) + __typename': `query($t:Boolean!){coins(limit:20){__typename ... on Coin @include(if:$t){${all}}}}`,
      'coinsConnection edges/node/cursor/pageInfo/totalCount, first 20': `{coinsConnection(orderBy:id_ASC,first:20){totalCount pageInfo{hasNextPage endCursor} edges{cursor node{${all}}}}}`,
      'limit from a variable (20)': `query($n:Int){coins(limit:$n){${all}}}`,
      'transfers x1000, every scalar': '{transfers(limit:1000){id blockNumber timestamp extrinsicHash from to amount}}',
      'transfers x200 with coin{} nested': `{transfers(limit:200){id amount coin{name symbol description website}}}`,
      'accountBalances x1000': '{accountBalances(limit:1000){id address balance}}',
      'coins x1 balances(limit:1000)': '{coins(limit:1){balances(limit:1000){id address balance}}}',
    }
    const rows = []
    for (const [what, query] of Object.entries(queries)) {
      const variables = /\$t/.test(query) ? { t: true } : /\$n/.test(query) ? { n: 20 } : undefined
      const p = price(query, variables)
      const r = await postCount(stack.upstreamUrl, { query, variables })
      rows.push(`| ${what} | ${p} | ${r.status} ${r.bytes} | ${(r.bytes / p).toFixed(2)} |`)
      await sleep(1100) // past the 1 s dumb cache
    }
    assert.throws(() => price(`{coins(where:{id_eq:"${C150}"},limit:1){balances{id address balance}}}`), /balances is a list/) // G5-E-01
    console.log('G5-E pricing sweep (real Postgres, coins with every text field at its cap):\n| query | check.ts price (B) | answer (HTTP, B) | answer / price |\n|---|---|---|---|\n' + rows.join('\n'))
  } finally { await stack.stop() }
})
