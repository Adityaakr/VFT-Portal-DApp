// M-24 (P4B-08), P4B-09 and the stack-trace Low: what the public GraphQL API serves.
// No database: openreader's own schema and size estimate run with a stub that returns no rows.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const { loadModel } = require('@subsquid/openreader/lib/tools')
const { getSchemaBuilder } = require('@subsquid/openreader/lib/dialect')
const { ResponseSizeLimit } = require('@subsquid/openreader/lib/util/limit')
const { parse, execute, validate, getIntrospectionQuery } = require('graphql')
const { requestCheck, LIMITS } = await import('../lib/server-extension/check.js')

const root = new URL('..', import.meta.url)
const model = loadModel(new URL('schema.graphql', root).pathname)
const schema = (await getSchemaBuilder({ model })).build()
// The --max-response-size of serve:prod (src/server/config.ts).
const MAX_NODES = 120000

const T24 = '2026-12-03T00:00:00.000Z'
const ID = '0x' + 'a'.repeat(64)

// Every operation the frontend sends (frontend/src: app/tokens/**/page.tsx, lib/hooks/use-fetch-*.ts,
// lib/curve/market.ts, components/sections/tokens/curve/price-chart.tsx), with the largest limits
// and every variant of its dynamic where-clauses.
const coinsQuery = (search, where) => `query FetchCoins($limit: Int!, $offset: Int!${search ? ', $search: String!' : ''}) {
  coins(limit: $limit, offset: $offset, orderBy: id_ASC${where ? `, where: { ${where} }` : ''}) {
    description decimals distributed image id name symbol initialSupply maxSupply admins holders circulatingSupply
    kind
    curveLaunch { status progressBps }
  }
  coinsConnection(orderBy: id_ASC${where ? `, where: { ${where} }` : ''}) { totalCount }
}`
const FILTERS = ['', 'kind_eq: CURVE, curveLaunch: { status_in: [TRADING, STUCK, READY, GRADUATING] }', 'curveLaunch: { status_eq: GRADUATED }', 'kind_eq: CLASSIC']
const FRONTEND = [
  ['send page', `query TokenById($id: String!) { coinById(id: $id) { admins decimals id initialSupply maxSupply name symbol } }`, { id: ID }],
  ['burn page', `query TokenById($id: String!) { coinById(id: $id) { admins decimals id name symbol createdBy } }`, { id: ID }],
  ['token page', `query TokenById($id: String!) { coinById(id: $id) { description decimals distributed image id name symbol telegram twitter website discord tokenomics initialSupply maxSupply createdBy minted burned circulatingSupply holders } }`, { id: ID }],
  ...FILTERS.flatMap((f) => [
    [`coins ${f || 'all'}`, coinsQuery(false, f), { limit: 50, offset: 0 }],
    [`coins ${f || 'all'} + search`, coinsQuery(true, ['name_containsInsensitive: $search', f].filter(Boolean).join(', ')), { limit: 50, offset: 0, search: 'pepe' }],
  ]),
  ['wallet balances', `query WalletBalances($where: AccountBalanceWhereInput!, $limit: Int!, $offset: Int!) { accountBalances(where: $where, orderBy: id_ASC, limit: $limit, offset: $offset) { address balance coin { id name } } }`, { where: { address_eq: ID, coin: { id_eq: ID } }, limit: 200, offset: 1800 }],
  ['my coins', `query FetchMyCoins($where: AccountBalanceWhereInput!, $limit: Int!, $offset: Int!) {
    accountBalances(where: $where, orderBy: [coin_timestamp_DESC, id_ASC], limit: $limit, offset: $offset) {
      balance address id
      coin { description decimals distributed image id name symbol initialSupply maxSupply admins createdBy holders circulatingSupply kind curveLaunch { status } }
    }
    accountBalancesConnection(orderBy: id_ASC, where: $where) { totalCount }
  }`, { where: { address_eq: ID, balance_gt: '0', coin: { name_containsInsensitive: 's' }, OR: [{ address_eq: ID, coin: { createdBy_eq: ID, name_containsInsensitive: 's' } }] }, limit: 100, offset: 0 }],
  ['curve board', `query Board($t24: DateTime!, $h24: DateTime!) {
    curveLaunches(where: { status_in: [TRADING, STUCK, READY, GRADUATING, GRADUATED] }, orderBy: updatedAt_DESC, limit: 100) {
      id creator status v0 t0 curveSupply priceE18 progressBps tradeCount volumeVara createdAt updatedAt graduatedAt pair poolVara
      coin { name symbol image description holders website twitter telegram discord }
      spark: candles(where: { interval_eq: 300 }, orderBy: bucketStart_DESC, limit: 96) { close }
      before: trades(where: { timestamp_lt: $t24 }, orderBy: seq_DESC, limit: 1) { priceAfterE18 }
      ath: candles(where: { interval_eq: 3600 }, orderBy: high_DESC, limit: 1) { high }
      day: candles(where: { interval_eq: 3600, bucketStart_gte: $h24 }, orderBy: bucketStart_DESC, limit: 24) { volumeVara trades }
    }
    recent: curveTrades(orderBy: timestamp_DESC, limit: 30) {
      id side trader vara tokens timestamp
      launch { id coin { symbol image } }
    }
  }`, { t24: T24, h24: T24 }],
  ['token market', `query TokenMarket($token: String!, $t24: DateTime!) {
    curveLaunchById(id: $token) {
      createdAt v0 t0 curveSupply priceE18 volumeVara tradeCount
      ath: candles(where: { interval_eq: 60 }, orderBy: high_DESC, limit: 1) { high }
      before: trades(where: { timestamp_lt: $t24 }, orderBy: seq_DESC, limit: 1) { priceAfterE18 }
    }
    coinById(id: $token) { holders excludedHolders }
    curveTrades(where: { launch: { id_eq: $token } }, orderBy: seq_DESC, limit: 1000) { seq side trader vara tokens priceAfterE18 timestamp }
    accountBalances(where: { coin: { id_eq: $token }, balance_gt: "0" }, orderBy: balance_DESC, limit: 100) { address balance }
  }`, { token: ID, t24: T24 }],
  ['candles', `query Candles($token: String!, $interval: Int!) {
    curveLaunchById(id: $token) { v0 t0 }
    curveCandles(where: { launch: { id_eq: $token }, interval_eq: $interval }, orderBy: bucketStart_DESC, limit: 1000) { bucketStart open high low close volumeVara }
  }`, { token: ID, interval: 60 }],
]

/** Nodes the server's size check charges for `query` (refused above --max-response-size). */
async function estimate(query, variables) {
  const document = parse(query)
  assert.deepEqual(validate(schema, document).map((e) => e.message), [])
  const limit = new ResponseSizeLimit(1e12)
  const openreader = { dbType: 'postgres', responseSizeLimit: limit, subscriptionResponseSizeLimit: limit, executeQuery: async () => [] }
  const result = await execute({ schema, document, contextValue: { openreader }, variableValues: variables, rootValue: {} })
  return 1e12 - limit.value
}

const check = (query, variables) => {
  const document = parse(query)
  const operation = document.definitions.find((d) => d.kind === 'OperationDefinition')
  return requestCheck({ operation, request: { variables }, schema })
}
const aliases = (n, field = 'meta') => Array.from({ length: n }, (_, i) => `a${i}: ${field}`).join(' ')

test('every frontend query fits the size estimate and passes the request check (M-24, P4B-09)', async () => {
  for (const [name, query, variables] of FRONTEND) {
    const nodes = await estimate(query, variables)
    assert.ok(nodes <= MAX_NODES * 0.8, `${name}: ${nodes} nodes, limit ${MAX_NODES}`)
    assert.equal(await check(query, variables), true, name)
  }
  assert.equal(await check(getIntrospectionQuery()), true, 'introspection (GraphiQL)')
})

test('heavy fields are priced by @byteWeight: aliases and the event log cannot amplify (M-24)', async () => {
  // P4B-08: 27 000 aliases of Factory.meta, and memcoinFactoryEvents(5000) { raw ×6 }
  const oneMeta = await estimate(`{ factories(limit: 1) { meta } }`)
  assert.ok(oneMeta >= 128)
  // openreader 5.5 prices a scalar once however many aliases select it (each alias is still sent):
  // the estimate cannot see the 27 000 aliases, so the request check's alias cap is what bounds them
  assert.equal(await estimate(`{ factories(limit: 1) { ${aliases(27000)} } }`), oneMeta)
  assert.match(await check(`{ factories(limit: 1) { ${aliases(27000)} } }`), /27000 aliases/)
  assert.ok((await estimate(`{ memcoinFactoryEvents(limit: 5000) { a: raw b: raw c: raw d: raw e: raw f: raw } }`)) > MAX_NODES)
  // a raw of 16 Ki code units (48 KiB encoded) costs 768 nodes: the estimate admits 156 such rows
  // (G3 review 2026-12-08, RCE-01), and the request check's byte price admits 85 (4 MiB)
  assert.ok((await estimate(`{ memcoinFactoryEvents(limit: 160) { raw } }`)) > MAX_NODES)
  assert.ok((await estimate(`{ memcoinFactoryEvents(limit: 150) { raw } }`)) <= MAX_NODES)
  assert.match(await check(`{ memcoinFactoryEvents(limit: 150) { raw } }`), /could take \d+ bytes; the limit is 4194304/)
  assert.equal(await check(`{ memcoinFactoryEvents(limit: 85) { raw } }`), true)
  assert.ok((await estimate(`{ coins(limit: 5000) { description } }`)) > MAX_NODES)
  // and whatever the estimate admits, the aliases cap holds in the request check
  assert.match(await check(`{ factories(limit: 1) { ${aliases(LIMITS.maxAliases + 1)} } }`), /aliases; the limit is 16/)
  assert.equal(await check(`{ factories(limit: 1) { ${aliases(LIMITS.maxAliases)} } }`), true)
})

test('request check: fragment bombs, depth, field count and introspection are bounded (M-24)', async () => {
  // each fragment doubles the previous one: 2^30 selections if expanded
  let bomb = 'fragment F0 on Coin { id name }\n'
  for (let i = 1; i <= 30; i++) bomb += `fragment F${i} on Coin { ...F${i - 1} ...F${i - 1} }\n`
  assert.match(await check(`{ coins(limit: 1) { ...F30 } }\n${bomb}`), /fields; the limit is 300/)
  assert.match(await check(`{ coins(limit: 1) { ${Array.from({ length: 301 }, () => 'id').join(' ')} } }`), /fields; the limit is 300/)
  assert.match(await check(`{ accountBalances(limit: 1) { coin { factory { coins(limit: 1) { balances(limit: 1) { coin { id } } } } } } }`), /deeper than 6 levels/)
  // depth through a fragment counts where the fragment is spread
  assert.match(await check(`{ accountBalances(limit: 1) { coin { factory { coins(limit: 1) { ...B } } } } } fragment B on Coin { balances(limit: 1) { coin { id } } }`), /deeper than 6 levels/)
  // aliases hidden in a fragment are counted per spread
  assert.match(await check(`{ factories(limit: 1) { ...M ...M } } fragment M on Factory { ${aliases(9)} }`), /18 aliases/)
  assert.match(await check(`{ a: __schema { queryType { name } } b: __schema { queryType { name } } }`), /one __schema or __type/)
})

test('filters and sorts that scan large tables or large text are refused (P4B-09)', async () => {
  const refused = [
    [`{ memcoinFactoryEvents(limit: 10, where: { raw_containsInsensitive: "x" }) { id } }`, /MemcoinFactoryEvent.raw cannot be filtered on/],
    [`{ memcoinFactoryEvents(limit: 10, where: { raw_eq: "x" }) { id } }`, /raw cannot be filtered on/],
    [`{ coins(limit: 10, where: { description_contains: "x" }) { id } }`, /description cannot be filtered on/],
    [`{ transfers(limit: 10, where: { from_contains: "ab" }) { id } }`, /substring filter from_contains is not served on Transfer/],
    [`{ transfers(limit: 10, where: { coin: { createdBy_startsWith: "0x" } }) { id } }`, /createdBy_startsWith is not served on Coin/],
    [`{ transfers(limit: 10, where: { OR: [{ to_endsWith: "1" }] }) { id } }`, /to_endsWith/],
    [`{ coins(limit: 10, orderBy: description_ASC) { id } }`, /cannot sort on description/],
    [`{ accountBalances(limit: 10, orderBy: [id_ASC, coin_description_DESC_NULLS_LAST]) { id } }`, /cannot sort on description/],
    [`{ memcoinFactoryEvents(limit: 10, orderBy: raw_ASC) { id } }`, /cannot sort on raw/],
  ]
  for (const [query, message] of refused) assert.match(await check(query), message, query)
  // the same, passed as variables
  assert.match(await check(`query Q($w: TransferWhereInput) { transfers(limit: 1, where: $w) { id } }`, { w: { from_containsInsensitive: 'a' } }), /not served on Transfer/)
  assert.match(await check(`query Q($o: [CoinOrderByInput!]) { coins(limit: 1, orderBy: $o) { id } }`, { o: ['factory_meta_ASC'] }), /cannot sort on meta/)
  // input nesting and size
  let deep = '{ id_eq: "x" }'
  for (let i = 0; i < 9; i++) deep = `{ AND: [${deep}] }`
  assert.match(await check(`{ coins(limit: 1, where: ${deep}) { id } }`), /arguments are nested deeper/)
  assert.match(await check(`query Q($w: CoinWhereInput) { coins(limit: 1, where: $w) { id } }`, { w: { OR: Array.from({ length: 201 }, () => ({ holders_gt: 1 })) } }), /more than 200 fields/)
  // indexed equality filters stay open
  for (const query of [
    `{ transfers(limit: 10, where: { from_eq: "0x1", to_in: ["0x2"] }, orderBy: timestamp_DESC) { id } }`,
    `{ memcoinFactoryEvents(limit: 10, where: { type_eq: "MemeCreated", blockNumber_gt: 5 }, orderBy: blockNumber_DESC) { id type } }`,
    `{ coins(limit: 10, where: { symbol_containsInsensitive: "x", createdBy_eq: "0x1" }) { id } }`,
  ]) assert.equal(await check(query), true, query)
})

test('the schema indexes the equality-filtered columns of the large tables (P4B-09)', () => {
  const text = readFileSync(new URL('schema.graphql', root), 'utf8')
  for (const [type, field] of [['Transfer', 'from'], ['Transfer', 'to'], ['Coin', 'createdBy'], ['MemcoinFactoryEvent', 'type'], ['MemcoinFactoryEvent', 'blockNumber'], ['MemcoinFactoryEvent', 'timestamp'], ['MemcoinFactoryEvent', 'txHash']]) {
    const body = text.slice(text.indexOf(`type ${type} @entity`))
    assert.match(body.slice(0, body.indexOf('\n}')), new RegExp(`\\n  ${field}: [^\\n]*@index`), `${type}.${field}`)
  }
  const migrations = readFileSync(new URL('db/migrations/1796400000001-Data.js', root), 'utf8')
  for (const column of ['"transfer" ("from")', '"transfer" ("to")', '"coin" ("created_by")', '"memcoin_factory_event" ("type")'])
    assert.ok(migrations.includes(column), column)
})

test('bridgeEvents (H-04) are served under the same limits; payload is priced and never filtered on', async () => {
  const monitor = `query BridgeEvents { bridgeEvents(orderBy: blockNumber_DESC, limit: 100, where: { kind_in: ["Paused", "Resumed", "AdminChanged", "PauserChanged"] }) { id program kind role account sender detail payload blockNumber timestamp txHash } }`
  assert.ok((await estimate(monitor)) <= MAX_NODES * 0.8)
  assert.equal(await check(monitor), true)
  // a 1 KiB payload costs 16 nodes: the size cap holds however many rows are asked for
  assert.ok((await estimate(`{ bridgeEvents(limit: 10000) { payload } }`)) > MAX_NODES)
  assert.match(await check(`{ bridgeEvents(limit: 10, where: { payload_contains: "ab" }) { id } }`), /BridgeEvent.payload cannot be filtered on/)
  assert.match(await check(`{ bridgeEvents(limit: 10, orderBy: payload_ASC) { id } }`), /cannot sort on payload/)
  assert.match(await check(`{ bridgeEvents(limit: 10, where: { account_startsWith: "0x" }) { id } }`), /not served on BridgeEvent/)
  const text = readFileSync(new URL('schema.graphql', root), 'utf8')
  const body = text.slice(text.indexOf('type BridgeEvent @entity'))
  for (const field of ['kind', 'blockNumber', 'timestamp']) assert.match(body.slice(0, body.indexOf('\n}')), new RegExp(`\\n  ${field}: [^\\n]*@index`), field)
  const migration = readFileSync(new URL('db/migrations/1796400000002-Data.js', root), 'utf8')
  for (const column of ['"bridge_event" ("kind")', '"bridge_event" ("block_number")', '"bridge_event" ("timestamp")']) assert.ok(migration.includes(column), column)
})

test('adminChanges (H-03) are served under the same limits; change is priced and never filtered or sorted on', async () => {
  const monitor = `query QueuedChanges($head: Int!) { adminChanges(where: { status_eq: QUEUED, expiresAt_gt: $head }, orderBy: queuedBlock_DESC, limit: 100) { id kind change eta expiresAt status queuedBlock queuedAt queuedTx resolvedBlock resolvedAt resolvedTx } }`
  assert.ok((await estimate(monitor, { head: 1 })) <= MAX_NODES * 0.8)
  assert.equal(await check(monitor, { head: 1 }), true)
  const history = `{ adminChanges(where: { kind_in: ["Admin", "Treasury"], status_in: [APPLIED, DROPPED] }, orderBy: [queuedAt_DESC], limit: 50) { id kind status resolvedBlock } }`
  assert.equal(await check(history), true)
  // a 512-character change costs 16 nodes: the size cap holds however many rows are asked for
  assert.ok((await estimate(`{ adminChanges(limit: 10000) { change } }`)) > MAX_NODES)
  assert.match(await check(`{ adminChanges(limit: 10, where: { change_contains: "Admin" }) { id } }`), /AdminChange.change cannot be filtered on/)
  assert.match(await check(`{ adminChanges(limit: 10, where: { change_eq: "x" }) { id } }`), /AdminChange.change cannot be filtered on/)
  assert.match(await check(`{ adminChanges(limit: 10, orderBy: change_ASC) { id } }`), /cannot sort on change/)
  assert.match(await check(`{ adminChanges(limit: 10, where: { kind_startsWith: "A" }) { id } }`), /not served on AdminChange/)
  assert.match(await check(`{ adminChanges(limit: 1) { ${aliases(LIMITS.maxAliases + 1, 'change')} } }`), /aliases; the limit is 16/)
  const text = readFileSync(new URL('schema.graphql', root), 'utf8')
  const body = text.slice(text.indexOf('type AdminChange @entity'))
  for (const field of ['kind', 'expiresAt', 'status', 'queuedBlock', 'queuedAt']) assert.match(body.slice(0, body.indexOf('\n}')), new RegExp(`\\n  ${field}: [^\\n]*@index`), field)
  assert.match(body, /\n  change: String! @byteWeight\(value: 16\.0\)/)
  const migration = readFileSync(new URL('db/migrations/1796400000003-Data.js', root), 'utf8')
  for (const column of ['"admin_change" ("kind")', '"admin_change" ("expires_at")', '"admin_change" ("status")', '"admin_change" ("queued_block")', '"admin_change" ("queued_at")']) assert.ok(migration.includes(column), column)
})

test('the new CurveLaunch fields (M-05, M-09, P3-04) are served and cheap', async () => {
  const query = `query Terms($token: String!) { curveLaunchById(id: $token) { launchFeeVara snipeWindowBlocks snipeMaxBuyBps creatorMaxBps createdAtBlock snipeUntilBlock snipeMaxTokens creatorMaxTokens lpBurned lpBurnDeferred lpBurnDeferredAt lpBurnedAt } }`
  assert.ok((await estimate(query, { token: ID })) <= 20)
  assert.equal(await check(query, { token: ID }), true)
  const pending = `{ curveLaunches(where: { lpBurnDeferred_eq: true }, orderBy: graduatedAt_DESC, limit: 100) { id pair lpBurnDeferredAt } }`
  assert.ok((await estimate(pending)) <= MAX_NODES * 0.8)
  assert.equal(await check(pending), true)
})

test('a fragment spread many times counts its arguments every time (review 2026-12-04, R-12)', async () => {
  // 50 input fields per field: 3 in F, and H (1 field) spread twice through G: 250, over 200.
  const where = `{ OR: [${Array.from({ length: 49 }, () => '{ holders_gt: 1 }').join(', ')}] }`
  const spreads = Array.from({ length: 5 }, (_, i) => `c${i}: coins(limit: 1, where: ${where}) { id }`)
  const once = `query Q { ...F } fragment F on Query { ${spreads[0]} }`
  assert.equal(await check(once), true)
  const fragmentQuery = `query Q { ...F ...G } fragment F on Query { ${spreads.slice(0, 3).join(' ')} } fragment G on Query { ...H ...H } fragment H on Query { ${spreads[3]} }`
  assert.deepEqual(validate(schema, parse(fragmentQuery)).map((e) => e.message), [])
  assert.match(await check(fragmentQuery), /more than 200 fields/)
})

test('variable defaults are checked like supplied variables (review 2026-12-04, R-12)', async () => {
  // Sent with no variables, execution applies the defaults: the check must see them too.
  const refused = [
    [`query Q($w: MemcoinFactoryEventWhereInput = { raw_containsInsensitive: "x" }) { memcoinFactoryEvents(limit: 10, where: $w) { id } }`, /MemcoinFactoryEvent.raw cannot be filtered on/],
    [`query Q($o: [MemcoinFactoryEventOrderByInput!] = [raw_ASC]) { memcoinFactoryEvents(limit: 10, orderBy: $o) { id } }`, /cannot sort on raw/],
    [`query Q($w: TransferWhereInput = { from_containsInsensitive: "a" }) { transfers(limit: 1, where: $w) { id } }`, /not served on Transfer/],
    [`query Q($w: CoinWhereInput = { OR: [${Array.from({ length: 201 }, () => '{ holders_gt: 1 }').join(', ')}] }) { coins(limit: 1, where: $w) { id } }`, /more than 200 fields/],
  ]
  for (const [query, message] of refused) {
    assert.deepEqual(validate(schema, parse(query)).map((e) => e.message), [], query)
    assert.match(await check(query), message, query)
    assert.match(await check(query, {}), message, query)
  }
  // a supplied value (null included) replaces the default, as in execution
  const defaulted = refused[0][0]
  assert.equal(await check(defaulted, { w: { type_eq: 'MemeCreated' } }), true)
  assert.equal(await check(defaulted, { w: null }), true)
  // an allowed default still works
  const search = `query Q($limit: Int = 50, $w: CoinWhereInput = { name_containsInsensitive: "pepe" }, $o: [CoinOrderByInput!] = [id_ASC]) { coins(limit: $limit, where: $w, orderBy: $o) { id name } }`
  assert.ok((await estimate(search)) <= MAX_NODES * 0.8)
  assert.equal(await check(search), true)
  // a supplied variable that is refused is still refused when another one has a default
  assert.match(await check(search, { w: { description_contains: 'x' } }), /description cannot be filtered on/)
})

// G3 review 2026-12-08, RCE-01 residual: the size estimate counts values, not bytes, and prices a
// scalar once however many aliases select it. The request check now prices every selected field at
// its stored byte cap, each alias counted, and refuses an answer that could pass 4 MiB.
const A = (i) => `a${String(i).padStart(2, '0')}${'x'.repeat(29)}` // 32-byte aliases (the cap)
test('G3 RCE-01 residual: heavy scalars are priced by their byte cap, every alias counted', async () => {
  const refused = {
    'no alias, raw x 234 rows (3.7 MiB)': `{memcoinFactoryEvents(limit:234){raw}}`,
    'raw + 1 alias x 234 rows (7.3 MiB)': `{memcoinFactoryEvents(limit:234){raw ${A(0)}:raw}}`,
    '16 aliases x 62 rows': `{memcoinFactoryEvents(limit:62){${Array.from({ length: 16 }, (_, i) => `${A(i)}:raw`).join(' ')}}}`,
    'raw + 4 aliases x 234 rows (18.3 MiB)': `{memcoinFactoryEvents(limit:234){raw ${Array.from({ length: 4 }, (_, i) => `${A(i)}:raw`).join(' ')}}}`,
    'raw + 1 alias x 50 rows': `{memcoinFactoryEvents(limit:50){raw ${A(0)}:raw}}`,
    'raw through a fragment spread twice': `{memcoinFactoryEvents(limit:50){...F ...G}} fragment F on MemcoinFactoryEvent{raw} fragment G on MemcoinFactoryEvent{${A(1)}:raw}`,
    'factories meta x 600': `{factories(limit:600){meta}}`,
    'coins, every link and the description x 1000': `{coins(limit:1000){description website telegram twitter discord tokenomics image}}`,
    'raw in a connection, first 100 (openreader default)': `{memcoinFactoryEventsConnection(orderBy:id_ASC){edges{node{raw}}}}`,
  }
  for (const [what, query] of Object.entries(refused)) {
    assert.deepEqual(validate(schema, parse(query)).map((e) => e.message), [], what)
    assert.match(await check(query), /could take \d+ bytes; the limit is 4194304/, what)
  }
  // the same field without the copy, on fewer rows, still passes
  assert.equal(await check(`{memcoinFactoryEvents(limit:50){raw}}`), true)
  assert.equal(await check(`{memcoinFactoryEventsConnection(orderBy:id_ASC,first:50){edges{node{raw}}}}`), true)
})

test('G3E-06: a connection\'s edges are priced at its first, not at 1000 rows', async () => {
  // G3 probe: edges with first:5000 and one aliased id were counted as 1000 cells and passed;
  // first above 1000 is now refused outright (G5-E-01), so the pricing is shown at 600 x 2 aliases
  assert.match(await check(`{transfersConnection(orderBy:id_ASC,first:5000){edges{node{${A(0)}:id}}}}`), /transfersConnection asks for 5000 rows; the limit is 1000/)
  assert.match(await check(`{transfersConnection(orderBy:id_ASC,first:600){edges{node{${A(0)}:id ${A(1)}:id}}}}`), /aliased fields repeat 1200 values/)
  assert.equal(await check(`{transfersConnection(orderBy:id_ASC,first:500){edges{node{${A(0)}:id ${A(1)}:id}}}}`), true)
})

test('FIELD_BYTES prices every @byteWeight field at least at its weight (64 bytes a node)', async () => {
  const { FIELD_BYTES, DEFAULT_FIELD_BYTES } = await import('../lib/server-extension/check.js')
  const text = readFileSync(new URL('schema.graphql', root), 'utf8')
  let type
  let n = 0
  for (const line of text.split('\n')) {
    const t = /^type (\w+) @entity/.exec(line)
    if (t) type = t[1]
    const f = /^  (\w+): .*@byteWeight\(value: ([\d.]+)\)/.exec(line)
    if (!f) continue
    n++
    const bytes = FIELD_BYTES[`${type}.${f[1]}`] ?? DEFAULT_FIELD_BYTES
    assert.ok(bytes >= Number(f[2]) * 64, `${type}.${f[1]}: ${bytes} bytes < ${f[2]} x 64`)
  }
  assert.ok(n >= 16, `${n} weighted fields`)
  // the caps of src/sanitize.ts, at 4 bytes a character
  const { MAX_RAW_JSON_LENGTH, MAX_DESCRIPTION_LENGTH, MAX_URL_LENGTH, MAX_NAME_LENGTH } = await import('../lib/sanitize.js')
  assert.ok(FIELD_BYTES['MemcoinFactoryEvent.raw'] >= 3 * MAX_RAW_JSON_LENGTH)
  assert.ok(FIELD_BYTES['Coin.description'] >= 4 * MAX_DESCRIPTION_LENGTH)
  assert.ok(FIELD_BYTES['Coin.website'] >= 4 * MAX_URL_LENGTH)
  assert.ok(FIELD_BYTES['Coin.name'] >= 4 * MAX_NAME_LENGTH)
})

test('G5-E-01: every list of entities needs a limit of at most 1000, nested or not; Coin.balances without one is refused', async () => {
  const C150 = '0x' + '0'.repeat(62) + '14'
  const refused = {
    // G5's 153-byte request: priced 192 192 B, built 24.6 MiB for a coin with 150 000 holders
    'Coin.balances without limit (G5-E-01)': [`{coins(where:{id_eq:"${C150}",holders_gt:0},limit:1){balances{address balance}}}`, /balances is a list: give it a limit of at most 1000 rows/],
    'six root fields of it': ['{' + Array.from({ length: 6 }, (_, i) => `r${i}:coins(where:{id_eq:"${C150}"},limit:1){balances{address balance}}`).join(' ') + '}', /balances is a list/],
    'coinById { balances }': [`{coinById(id:"${C150}"){balances{address}}}`, /balances is a list/],
    'Coin.transfers without limit': [`{coinById(id:"${C150}"){transfers{id}}}`, /transfers is a list/],
    'CurveLaunch.trades without limit': [`{curveLaunchById(id:"${C150}"){trades{seq}}}`, /trades is a list/],
    'Factory.coins without limit': ['{factories(limit:1){coins{id}}}', /coins is a list/],
    'a root list without limit': ['{memcoinFactoryEvents{raw}}', /memcoinFactoryEvents is a list/],
    'a root list by id without limit': [`{coins(where:{id_eq:"${C150}"}){id}}`, /coins is a list/],
    'balances(limit:5000)': [`{coinById(id:"${C150}"){balances(limit:5000){address}}}`, /balances asks for 5000 rows; the limit is 1000/],
    'limit from a variable above the cap': ['query($n:Int){coins(limit:$n){id}}', /coins asks for 1001 rows/, { n: 1001 }],
    'limit as a null variable': ['query($n:Int){coins(limit:$n){id}}', /coins is a list/, { n: null }],
    'an aliased list without limit': [`{coinById(id:"${C150}"){h:balances{address}}}`, /h is a list/],
    'in a fragment': [`{coinById(id:"${C150}"){...F}} fragment F on Coin{balances{address}}`, /balances is a list/],
    'connection first:1001': ['{coinsConnection(orderBy:id_ASC,first:1001){edges{node{id}}}}', /coinsConnection asks for 1001 rows/],
  }
  for (const [what, [query, why, variables]] of Object.entries(refused)) {
    assert.deepEqual(validate(schema, parse(query)).map((e) => e.message), [], what)
    assert.match(String(await check(query, variables)), why, what)
  }
  // with a limit the same lists pass, priced at that limit
  assert.equal(await check(`{coins(where:{id_eq:"${C150}"},limit:1){balances(limit:1000){address balance}}}`), true)
  assert.equal(await check('query($n:Int){coins(limit:$n){id}}', { n: 1000 }), true)
  assert.equal(await check(`{coinsConnection(orderBy:id_ASC){totalCount}}`), true)
  assert.equal(await check(getIntrospectionQuery()), true, 'introspection lists are not entity lists')
})
