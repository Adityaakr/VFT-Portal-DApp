// G5 review (indexer slice), G3E-01 / RCE-05: the guard added to db/migrations/1796500000000-Data.js.
// No database is touched: as in recheck-e-migrations.test.cjs, `up()` runs against a stand-in
// `db.query`. This stand-in models the two tables the guard and the backfill read (factory, coin)
// and applies the backfill UPDATE with Postgres' semantics (UPDATE coin ... FROM factory WHERE
// coin.factory_id = factory.id AND coin.kind = 'CLASSIC'), so the tags each coin ends up with can
// be read back and looked up as LocalStorage.getByMemeId does (meme_id and factory_program).
//
// The guard refuses a factory row whose id differs from its address. But the code that ran before
// this migration (907ef1c^) also indexed TWO factories with id = address: with FACTORY_PROGRAM=X,Y
// EntitiesService.isFactory accepted MemeCreated of both, every coin was stored under the one
// factory row (LocalStorage.loadFactory: findOne(Factory)), and checkFactoryPrograms left that
// row's address at X because X stayed listed. That code's own DNS warning told operators to do
// exactly this: "To index another factory, set FACTORY_PROGRAM=<id>,<address>,<dns answer>".
// Ported from the G5 review (2026-12-08, Appendix B.17); G5-E-03 and the control inverted for the
// G6 fix (the migration now tags Classic coins with the one factory the database indexed, read
// from FACTORY_PROGRAM and the factory row, and refuses when that is not certain).
// Run: node --test test/g5-g3e01-backfill-guard.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const INDEXER = path.resolve(__dirname, '..')
const M = require(path.join(INDEXER, 'db/migrations/1796500000000-Data.js'))
const X = '0x' + 'a'.repeat(64) // the factory first indexed, still listed
const Y = '0x' + 'b'.repeat(64) // the second factory of FACTORY_PROGRAM=X,Y

/** A stand-in for the factory and coin tables, enough for migration 1796500000000. */
function standIn(factories, coins) {
  const statements = []
  const db = {
    query: async (sql, params) => {
      statements.push(sql)
      if (/^SELECT "id", "address" FROM "factory"/.test(sql)) return factories.map((f) => ({ ...f }))
      if (/^SELECT count\(\*\)::int AS "n" FROM "coin" WHERE "kind" = 'CLASSIC'/.test(sql)) {
        return [{ n: coins.filter((c) => c.kind === 'CLASSIC').length }]
      }
      if (/^UPDATE "coin" SET "factory_program" = \$1 WHERE "kind" = 'CLASSIC'$/.test(sql)) {
        for (const c of coins) if (c.kind === 'CLASSIC') c.factory_program = params[0]
        return []
      }
      if (/^UPDATE "coin" SET "factory_program"/.test(sql) && !/'CURVE'/.test(sql)) throw new Error(`unexpected backfill: ${sql}`)
      return [] // ALTER / CREATE INDEX / the curve and admin backfills: not needed here
    },
  }
  return { db, statements, coins }
}

/** Runs migration 1796500000000 with these environment variables (the processor's own). */
async function upWith(db, env) {
  const saved = { ...process.env }
  try {
    delete process.env.FACTORY_PROGRAM
    delete process.env.LEGACY_CLASSIC_FACTORY
    Object.assign(process.env, env)
    await new M().up(db)
  } finally { process.env = saved }
}

/** LocalStorage.getByMemeId: findOne(Coin, { where: { memeId, factoryProgram } }). */
const lookup = (coins, memeId, factoryProgram) =>
  coins.filter((c) => c.meme_id === memeId && c.factory_program === factoryProgram).map((c) => c.name)

test('G5-E-03 inverted: a FACTORY_PROGRAM=X,Y database is refused before any change; with X alone, or X named, its coins are tagged X', async () => {
  // What 907ef1c^ stored with FACTORY_PROGRAM=X,Y: one factory row (id = address = X), and a
  // MemeCreated(meme 1) from each factory (Classic coins carry no factory row: G5-E-04).
  const fresh = () => [
    { name: 'FromX', meme_id: '1', kind: 'CLASSIC', factory_id: null },
    { name: 'FromY', meme_id: '1', kind: 'CLASSIC', factory_id: null },
  ]
  const twoListed = standIn([{ id: X, address: X }], fresh())
  let refused
  try { await upWith(twoListed.db, { FACTORY_PROGRAM: `${X},${Y}` }) } catch (e) { refused = e.message }
  // The operator states the factory that created every stored Classic coin (one-factory history).
  const named = standIn([{ id: X, address: X }], [{ name: 'FromX', meme_id: '1', kind: 'CLASSIC', factory_id: null }])
  await upWith(named.db, { FACTORY_PROGRAM: `${X},${Y}`, LEGACY_CLASSIC_FACTORY: X.toUpperCase().replace('0X', '0x') })
  // A name the database never recorded is refused.
  const wrong = standIn([{ id: X, address: X }], fresh())
  await assert.rejects(upWith(wrong.db, { FACTORY_PROGRAM: `${X},${Y}`, LEGACY_CLASSIC_FACTORY: Y }), /LEGACY_CLASSIC_FACTORY=.*must name one program, and one this database recorded/)
  // One factory listed and recorded: the production case.
  const one = standIn([{ id: X, address: X }], [{ name: 'FromX', meme_id: '1', kind: 'CLASSIC', factory_id: null }])
  await upWith(one.db, { FACTORY_PROGRAM: X })
  console.log(
    `G6 G5-E-03: FACTORY_PROGRAM=X,Y -> ${refused ? 'REFUSED after ' + twoListed.statements.length + ' SELECTs' : 'applied'}; ` +
      `LEGACY_CLASSIC_FACTORY=X -> MemeRemoved(1) of X matches ${JSON.stringify(lookup(named.coins, '1', X))}; ` +
      `FACTORY_PROGRAM=X -> MemeRemoved(1) of X matches ${JSON.stringify(lookup(one.coins, '1', X))}`
  )
  assert.match(refused, /G5-E-03.*LEGACY_CLASSIC_FACTORY=<that program>/s)
  assert.ok(twoListed.statements.every((s) => /^SELECT /.test(s)), twoListed.statements.join('\n'))
  assert.ok(twoListed.coins.every((c) => c.factory_program === undefined))
  assert.deepEqual(lookup(named.coins, '1', X), ['FromX'])
  assert.deepEqual(lookup(one.coins, '1', X), ['FromX'])
  assert.deepEqual(lookup(one.coins, '1', Y), [])
})

test('G5-E-03 context: the pre-migration code accepted events of every listed factory under one factory row', () => {
  // Static evidence from the tree that ran before the migration (907ef1c^).
  const show = (file) => execFileSync('git', ['-C', INDEXER, 'show', `907ef1c^:indexer/${file}`]).toString()
  const entities = show('src/processing/entities.service.ts')
  const storage = show('src/processing/storage/local.storage.ts')
  const isFactory = /return config\.factoryPrograms\.includes\(source\);/.test(entities)
  const advice = /To index another factory, set ` \+\s*`FACTORY_PROGRAM=\$\{\[\.\.\.new Set\(\[factory\.id, factory\.address, dnsAddress\]\)\]/.test(entities)
  const oneRow = /this\.store\.findOne\(Factory, \{ where: \{\} \}\)/.test(storage)
  const keepsAddress = /if \(!listed\.includes\(factory\.address\)\) \{/.test(storage)
  console.log(`G5-E-03 907ef1c^: isFactory accepts every FACTORY_PROGRAM entry: ${isFactory}; one factory row (findOne): ${oneRow}; address changed only when no longer listed: ${keepsAddress}; DNS warning advises FACTORY_PROGRAM=<id>,<address>,<dns>: ${advice}`)
  assert.ok(isFactory && oneRow && keepsAddress && advice)
})

test('G5-E-03 control: id X / address Y (G3E-01), no factory row, or a bad id are refused before any change; one factory, or no Classic coin, migrates', async () => {
  const a = standIn([{ id: X, address: Y }], [{ name: 'FromX', meme_id: '1', kind: 'CLASSIC', factory_id: null }])
  await assert.rejects(upWith(a.db, { FACTORY_PROGRAM: `${X},${Y}` }), /G3E-01/)
  await assert.rejects(upWith(a.db, {}), /G3E-01/) // DNS mode
  assert.ok(a.statements.every((s) => /^SELECT /.test(s)))
  const none = standIn([], [{ name: 'FromX', meme_id: '1', kind: 'CLASSIC', factory_id: null }])
  await assert.rejects(upWith(none.db, { FACTORY_PROGRAM: X }), /no factory row/)
  await assert.rejects(upWith(standIn([{ id: X, address: X }], none.coins).db, { FACTORY_PROGRAM: 'not-a-program' }), /FACTORY_PROGRAM must list 0x/)
  const b = standIn([{ id: X, address: X }], [{ name: 'FromX', meme_id: '1', kind: 'CLASSIC', factory_id: X }])
  await upWith(b.db, {}) // DNS mode, one program recorded
  assert.equal(b.coins[0].factory_program, X)
  const c = standIn([{ id: X, address: Y }], [{ name: 'Curve', meme_id: '1', kind: 'CURVE', factory_id: X }])
  await upWith(c.db, { FACTORY_PROGRAM: `${X},${Y}` }) // no Classic coin: nothing to mis-tag
  assert.ok(!c.statements.some((s) => /^UPDATE .*WHERE "kind" = 'CLASSIC'$/.test(s)))
  console.log(`G6 G5-E-03 control: id X / address Y -> refused after ${a.statements.length} SELECTs (two runs); one factory -> applied (${b.statements.length} statements)`)
})
