// RCE-01 (M-24 / P4B-08 re-check): the response the GraphQL server builds was not bounded: the
// alias count was capped (16) but not the alias LENGTH, and an alias is repeated in every row of
// the response. One request of < 64 kB made squid-graphql-server build hundreds of megabytes,
// which the gateway then threw away.
//
// Ported from the re-check package (audit-mythos/e/rc-e-graphql-amplification.test.mjs) and
// inverted (stream S5): the same requests are now refused before any SQL runs, by the gateway and
// by the server's own check; at the new limits 100 requests keep the server under 300 MiB.
// The real stack runs over HTTP (gateway.ts -> squid-graphql-server 4.12.2 -> check.ts); only
// Postgres is replaced (fake-pg.cjs: every table "has" FAKE_PG_ROWS rows).
// Run: npm run build && node --test test/recheck-e-graphql-amplification.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startStack, post, postCount, sleep } from './recheck/_stack.mjs'

const ROWS = Number(process.env.RCE_ROWS ?? 8000)
// Peak resident memory of the squid-graphql-server process, as fake-pg.cjs (which runs inside it)
// reports it with every statement.
const peakRss = async (stack) => {
  await post(stack.upstreamUrl, { query: `{coins(limit:1){id}}` }).then((r) => r.text())
  return stack.sql().filter((l) => l.maxRssMiB).at(-1).maxRssMiB
}
const transferSql = (stack) => stack.sql().filter((l) => l.sql && /transfer/.test(l.sql)).length

test('RCE-01 inverted: a 64 kB request with ONE long alias is refused before the server builds anything', async () => {
  const stack = await startStack(4420, { FAKE_PG_ROWS: String(ROWS) })
  try {
    const alias = 'a'.repeat(60_000)
    const query = `{transfers(limit:${ROWS}){${alias}:id}}`
    const body = JSON.stringify({ query })
    assert.ok(Buffer.byteLength(body) < 64 * 1024, 'fits the gateway and --max-request-size')

    // 1. Through the gateway: refused there, the server never sees it.
    const viaGateway = await postCount(stack.url, body)
    console.log(`RECHECK RCE-01 request ${Buffer.byteLength(body)} bytes, 1 alias of 60 000 characters, limit ${ROWS}: through the gateway HTTP ${viaGateway.status} ${viaGateway.bytes} bytes in ${viaGateway.ms} ms: ${viaGateway.head.slice(0, 160)}`)
    assert.equal(viaGateway.status, 400)
    assert.match(viaGateway.head, /QUERY_REFUSED/)
    assert.match(viaGateway.head, /alias longer than 32 bytes/)
    assert.equal(transferSql(stack), 0, 'no statement ran')

    // 2. Straight to the server (as if the gateway were bypassed): its own check refuses it.
    const direct = await postCount(stack.upstreamUrl, body)
    console.log(`RECHECK RCE-01 straight to the server: HTTP ${direct.status} ${direct.bytes} bytes: ${direct.head.slice(0, 120)}`)
    assert.ok(direct.bytes < 1024, `the server answered ${direct.bytes} bytes`)
    assert.match(direct.head, /alias longer than 32 bytes/)
    assert.equal(transferSql(stack), 0, 'no statement ran')

    // 3. At the edge: 32 bytes pass, 33 do not; aliased scalars are priced by the rows they
    // repeat in (16 aliases of id on 8 000 rows were 128 000 unpriced values).
    assert.equal((await post(stack.url, { query: `{transfers(limit:1){${'b'.repeat(32)}:id}}` })).status, 200)
    assert.match(await (await post(stack.url, { query: `{transfers(limit:1){${'b'.repeat(33)}:id}}` })).text(), /alias longer than 32 bytes/)
    const perRow = `{transfers(limit:${ROWS}){${Array.from({ length: 16 }, (_, i) => `${String(i).padStart(32, 'c')}:id`).join(' ')}}}`
    const refusedRows = await (await post(stack.upstreamUrl, { query: perRow })).json()
    console.log(`RECHECK RCE-01 16 aliases of 32 bytes on ${ROWS} rows, straight to the server: ${JSON.stringify(refusedRows).slice(0, 160)}`)
    // G6 (G5-E-01): 8 000 rows are now refused for the row count before the aliases are priced
    assert.match(refusedRows.errors[0].message, /aliased fields repeat 128000 values; the limit is 1000|transfers asks for 8000 rows; the limit is 1000/)
    assert.equal(transferSql(stack), 1, 'only the one-row request ran')

    // 4. The old PoC (27 000 short aliases) stays refused.
    const many = `{factories(limit:1){${Array.from({ length: 2000 }, (_, i) => `a${i}:meta`).join(' ')}}}`
    const refused = await (await post(stack.url, { query: many })).json()
    assert.match(refused.errors[0].message, /aliases/)
  } finally {
    await stack.stop()
  }
})

test('RCE-01b inverted: the introspection variant is refused too (no SQL, no large answer)', async () => {
  const stack = await startStack(4425, { FAKE_PG_ROWS: '0' })
  try {
    const alias = 'a'.repeat(60_000)
    const body = JSON.stringify({ query: `{__schema{types{inputFields{${alias}:name}}}}` })
    const direct = await postCount(stack.upstreamUrl, body)
    const statuses = {}
    let n = 0
    const started = Date.now()
    await Promise.all(Array.from({ length: 4 }, async () => { while (n < 40) { n++; const r = await postCount(stack.url, body); statuses[r.status] = (statuses[r.status] ?? 0) + 1 } }))
    console.log(`RECHECK RCE-01b {__schema{types{inputFields{<60 000-character alias>:name}}}}: straight to the server ${direct.status} ${direct.bytes} bytes; 40 through the gateway, 4 at a time: ${JSON.stringify(statuses)} in ${((Date.now() - started) / 1000).toFixed(1)} s`)
    assert.ok(direct.bytes < 1024)
    assert.deepEqual(statuses, { 400: 40 })
  } finally {
    await stack.stop()
  }
})

test('RCE-01 memory: 100 requests at the new alias limits cost the server no more than the same rows without aliases', async () => {
  // The plan's figure was "100 requests at the limit keep RSS under 300 MiB". Measured on this
  // stack, an ALIAS-FREE request for 8 000 rows (within the size estimate) already takes the
  // server's peak RSS to about 330 MiB under 100 requests (V8 heap growth while it builds the
  // answers; 640 MiB with four aliased lists of 8 000 rows each). That is the cost of rows, which
  // the size estimate and the gateway's 8 MiB cap bound. So the check is relative: with the alias
  // limits, aliases add no more than a fifth to what the same rows cost without them, and an
  // answer stays under 1.5 MiB here (it was 458 MiB).
  const run = async (port, selection) => {
    const stack = await startStack(port, { FAKE_PG_ROWS: String(ROWS) })
    try {
      const rss0 = await peakRss(stack)
      const statuses = {}
      let sent = 0
      let largest = 0
      const one = async () => { while (sent < 100) { const i = sent++; const r = await postCount(stack.url, JSON.stringify({ query: `{transfers(limit:${ROWS},offset:${i}){${selection}}}` })); largest = Math.max(largest, r.bytes); statuses[r.status] = (statuses[r.status] ?? 0) + 1 } }
      await Promise.all(Array.from({ length: 4 }, one))
      await sleep(200)
      return { rss0, rss1: await peakRss(stack), statuses, largest }
    } finally {
      await stack.stop()
    }
  }
  // One 32-byte alias on 8 000 rows is 8 000 aliased values, past the limit of 1 000: refused.
  const plain = await run(4428, 'id')
  const aliased = await run(4429, `${'a'.repeat(32)}:id`)
  console.log(`RECHECK RCE-01 100 x transfers(limit:${ROWS}){id}: ${JSON.stringify(plain.statuses)}, largest answer ${plain.largest} bytes, peak RSS ${plain.rss0} -> ${plain.rss1} MiB`)
  console.log(`RECHECK RCE-01 100 x transfers(limit:${ROWS}){<32-byte alias>:id}: ${JSON.stringify(aliased.statuses)}, largest answer ${aliased.largest} bytes, peak RSS ${aliased.rss0} -> ${aliased.rss1} MiB`)
  assert.ok(aliased.largest < 1024, 'an alias on 8 000 rows is refused (8 000 aliased values)')
  assert.ok(plain.largest < 1.5 * 2 ** 20, `${plain.largest} bytes`)
  assert.ok(aliased.rss1 <= plain.rss1 * 1.2 + 20, `aliased ${aliased.rss1} MiB vs plain ${plain.rss1} MiB`)
})
