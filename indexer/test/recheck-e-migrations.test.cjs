// Static check: does the migration set produce the schema the TypeORM entities (lib/model) expect?
// Re-check slice E (ported from target/tokenator/audit-mythos/p4b/migrations-vs-models.test.cjs).
// Ported from the re-check package (audit-mythos/e/rc-e-migrations.test.cjs) for stream S5's
// migration 1796500000000 (RCE-05, RCE-07): the replay also reads UPDATE (data only, skipped)
// and ALTER COLUMN ... DROP/SET DEFAULT, and the negative control leaves out the last three
// migrations. The migrations were also applied to Postgres 17 (see the S5 report).
// Run: npm run build && node --test test/recheck-e-migrations.test.cjs
//
// Postgres cannot run in the audit sandbox (initdb: shmget "Operation not permitted"), so the
// migrations are NOT applied here. Instead the DDL of db/migrations/*.js is replayed into an
// in-memory table model and compared with the entity metadata TypeORM builds for the same naming
// strategy the squid uses. This catches missing/extra columns, nullability, types and indexes;
// it does not prove that Postgres accepts every statement.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const INDEXER = path.resolve(__dirname, '..')
const req = (m) => require(require.resolve(m, { paths: [INDEXER] }))

function replayMigrations(skipLast = 0) {
  const dir = path.join(INDEXER, 'db/migrations')
  const tables = new Map() // table -> Map(column -> {type, notNull, default})
  const indexes = new Map() // name -> {table, columns, unique}
  const stmts = []
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
  const files = all.slice(0, all.length - skipLast)
  const fake = { query: async (sql) => { stmts.push(sql) } }
  return (async () => {
    for (const f of files) { const M = require(path.join(dir, f)); await new M().up(fake) }
    const parseCol = (def) => {
      const m = /^"([^"]+)"\s+(.*)$/.exec(def.trim())
      if (!m) return null
      const rest = m[2]
      const type = rest.replace(/\s+NOT NULL.*$/i, '').replace(/\s+DEFAULT.*$/i, '').trim().toLowerCase()
      return [m[1], { type, notNull: /NOT NULL/i.test(rest), default: (/DEFAULT\s+(.+)$/i.exec(rest) || [])[1] }]
    }
    for (const sql of stmts) {
      let m
      if ((m = /^CREATE TABLE "([^"]+)" \((.*)\)$/s.exec(sql))) {
        const cols = new Map()
        // split on commas that are not inside parentheses
        let depth = 0, cur = ''; const parts = []
        for (const ch of m[2]) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { parts.push(cur); cur = '' } else cur += ch }
        parts.push(cur)
        for (const part of parts) { if (/^\s*CONSTRAINT/i.test(part)) continue; const c = parseCol(part); if (c) cols.set(c[0], c[1]) }
        tables.set(m[1], cols)
      } else if ((m = /^ALTER TABLE "([^"]+)" ADD "([^"]+)" (.*)$/s.exec(sql)) && !/^ALTER TABLE "[^"]+" ADD CONSTRAINT/.test(sql)) {
        const c = parseCol(`"${m[2]}" ${m[3]}`); tables.get(m[1]).set(c[0], c[1])
      } else if ((m = /^CREATE (UNIQUE )?INDEX "([^"]+)" ON "([^"]+)" \(([^)]*)\)/.exec(sql))) {
        indexes.set(m[2], { table: m[3], columns: m[4].replace(/"/g, '').split(',').map((s) => s.trim()), unique: Boolean(m[1]) })
      } else if ((m = /^DROP INDEX "public"\."([^"]+)"/.exec(sql))) {
        indexes.delete(m[1])
      } else if (/^ALTER TABLE "[^"]+" ADD CONSTRAINT/.test(sql)) {
        // foreign keys: not compared
      } else if ((m = /^ALTER TABLE "([^"]+)" ALTER COLUMN "([^"]+)" DROP DEFAULT$/.exec(sql))) {
        delete tables.get(m[1]).get(m[2]).default
      } else if ((m = /^ALTER TABLE "([^"]+)" ALTER COLUMN "([^"]+)" SET DEFAULT (.+)$/.exec(sql))) {
        tables.get(m[1]).get(m[2]).default = m[3]
      } else if (/^(UPDATE "[^"]+" SET |SELECT )/.test(sql)) {
        // a backfill of existing rows, or a read before it (G3E-01): data, not schema
      } else throw new Error(`unparsed migration statement: ${sql.slice(0, 80)}`)
    }
    return { tables, indexes, files, count: stmts.length }
  })()
}

async function compare(skipLast) {
  process.env.DB_NAME ??= 'x'
  const { DataSource } = req('typeorm')
  const { createOrmConfig } = req('@subsquid/typeorm-config')
  const cfg = createOrmConfig({ projectDir: INDEXER })
  const ds = new DataSource(cfg)
  await ds.buildMetadatas() // no connection is opened
  const { tables, indexes, files, count } = await replayMigrations(skipLast)
  const problems = []
  const notes = []
  const norm = (t) => ({ 'character varying': 'varchar', 'timestamp with time zone': 'timestamptz', int4: 'integer', bool: 'boolean' }[t] ?? t)
  const entityTables = new Set()
  for (const meta of ds.entityMetadatas) {
    entityTables.add(meta.tableName)
    const cols = tables.get(meta.tableName)
    if (!cols) { problems.push(`table ${meta.tableName} is not created by any migration`); continue }
    const seen = new Set()
    for (const c of meta.columns) {
      seen.add(c.databaseName)
      const db = cols.get(c.databaseName)
      if (!db) { problems.push(`${meta.tableName}.${c.databaseName}: column missing from migrations`); continue }
      let want = norm(ds.driver.normalizeType(c)) + (c.isArray ? ' array' : '')
      if (c.length) want = `${want.replace(' array', '')}(${c.length})${c.isArray ? ' array' : ''}`
      const have = db.type.split(' ').map((w) => norm(w)).join(' ').replace('character varying', 'varchar').replace('timestamp with time zone', 'timestamptz')
      if (have !== want) problems.push(`${meta.tableName}.${c.databaseName}: type ${have} in migrations, ${want} in entity`)
      const entityNotNull = !c.isNullable
      if (db.notNull !== entityNotNull) problems.push(`${meta.tableName}.${c.databaseName}: NOT NULL=${db.notNull} in migrations, ${entityNotNull} in entity`)
      if (db.default !== undefined) notes.push(`${meta.tableName}.${c.databaseName} has DEFAULT ${db.default} in the database only`)
    }
    for (const name of cols.keys()) if (!seen.has(name)) problems.push(`${meta.tableName}.${name}: column exists in migrations but not in the entity`)
    const dbIdx = [...indexes.values()].filter((i) => i.table === meta.tableName)
    for (const idx of meta.indices) {
      const want = idx.columns.map((c) => c.databaseName)
      const hit = dbIdx.find((i) => i.columns.join() === want.join() && i.unique === idx.isUnique)
      if (!hit) problems.push(`${meta.tableName}: index on (${want}) unique=${idx.isUnique} missing from migrations`)
    }
    for (const i of dbIdx) {
      const hit = meta.indices.find((idx) => idx.columns.map((c) => c.databaseName).join() === i.columns.join())
      if (!hit) problems.push(`${meta.tableName}: migrations keep an index on (${i.columns}) the entity does not declare`)
    }
  }
  for (const t of tables.keys()) if (!entityTables.has(t)) problems.push(`table ${t} is created by migrations but has no entity`)
  console.log(`migrations: ${files.length} files, ${count} statements; entities: ${ds.entityMetadatas.map((m) => m.tableName).sort().join(', ')}`)
  for (const n of notes) console.log(`note: ${n}`)
  for (const p of problems) console.log(`MISMATCH: ${p}`)
  console.log(`mismatches: ${problems.length}`)
  return problems
}

test('migrations replayed in order yield the tables, columns and indexes of the compiled entities', async () => {
  assert.deepEqual(await compare(0), [])
})

test('negative control: without the last four migrations the comparison reports the new tables and columns', async () => {
  const problems = await compare(4)
  assert.ok(problems.some((p) => /curve_launch\.reclaimed_vara: column missing/.test(p))) // G3E-04
  assert.ok(problems.some((p) => /coin\.factory_program: column missing/.test(p)))
  assert.ok(problems.some((p) => /coin\.admin_count: column missing/.test(p)))
  assert.ok(problems.some((p) => /table admin_change is not created/.test(p)))
  assert.ok(problems.some((p) => /table bridge_event is not created/.test(p)))
  assert.ok(problems.some((p) => /curve_launch\.lp_burn_deferred: column missing/.test(p)))
})

test('schema.graphql (what the GraphQL API selects) maps onto columns the migrations create', async () => {
  const { loadModel, resolveGraphqlSchema } = req('@subsquid/openreader/lib/tools')
  const { toSnakeCase } = req('@subsquid/util-naming')
  const model = loadModel(resolveGraphqlSchema(INDEXER))
  const { tables } = await replayMigrations()
  const problems = []
  let checked = 0
  for (const [name, entity] of Object.entries(model)) {
    if (entity.kind !== 'entity') continue
    const cols = tables.get(toSnakeCase(name))
    if (!cols) { problems.push(`no table for ${name}`); continue }
    for (const [prop, def] of Object.entries(entity.properties)) {
      const kind = def.type.kind
      if (kind === 'lookup' || kind === 'list-lookup') continue // derived side of a relation
      const col = kind === 'fk' ? `${toSnakeCase(prop)}_id` : toSnakeCase(prop)
      checked += 1
      if (!cols.has(col)) problems.push(`${name}.${prop}: column ${col} missing`)
    }
  }
  console.log(`schema.graphql properties checked against migration columns: ${checked}; missing: ${problems.length}`)
  assert.deepEqual(problems, [])
})

test('G3E-01: migration 1796500000000 refuses a database whose factory row names two programs', async () => {
  const M = require(path.join(INDEXER, 'db/migrations/1796500000000-Data.js'))
  const X = '0x' + 'a'.repeat(64)
  const Y = '0x' + 'b'.repeat(64)
  const run = async (factory, classicCoins) => {
    const stmts = []
    const db = {
      query: async (sql) => {
        stmts.push(sql)
        if (/^SELECT "id", "address" FROM "factory"/.test(sql)) return factory
        if (/^SELECT count\(\*\)/.test(sql)) return [{ n: classicCoins }]
        return []
      },
    }
    await new M().up(db)
    return stmts
  }
  // one factory (or an empty database): migrated as before
  assert.ok((await run([{ id: X, address: X }], 5)).some((s) => /ADD "factory_program"/.test(s)))
  assert.ok((await run([], 0)).some((s) => /ADD "factory_program"/.test(s)))
  // the row was first indexed with X and now names Y, but there are no Classic coins: nothing to mis-tag
  assert.ok((await run([{ id: X, address: Y }], 0)).some((s) => /ADD "factory_program"/.test(s)))
  // X then Y with Classic coins: refused before any statement changes the database
  await assert.rejects(run([{ id: X, address: Y }], 3), /G3E-01.*re-index into an empty database/s)
  const seen = []
  const db = { query: async (sql) => { seen.push(sql); return /FROM "factory"/.test(sql) ? [{ id: X, address: Y }] : [{ n: 3 }] } }
  await assert.rejects(new M().up(db))
  assert.ok(seen.every((s) => /^SELECT /.test(s)), seen.join('\n'))
  console.log(`G4 G3E-01: refused with only ${seen.length} SELECTs run`)
})
