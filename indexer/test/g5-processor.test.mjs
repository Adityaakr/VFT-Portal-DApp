// G5 review (indexer slice), processor side: RCE-05's backfill of legacy Classic coins, and the G4
// launchpad IDL (G3E-04: Reclaimed / ReclaimedPaid; the new Launch fields, GraduationInProgress and
// SnipeBought). The compiled indexer (indexer/lib) with the repo's in-memory store; no database.
// Ported from the G5 review (2026-12-08, Appendix B.16); G5-E-04 inverted for the G6 fix.
// Run: npm run build && node --test test/g5-processor.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const FACTORY = '0x' + '72'.repeat(32)
const LP = '0x' + 'aa'.repeat(32)
process.env.RPC_ENDPOINT = 'ws://127.0.0.1:9944'
process.env.FACTORY_PROGRAM = FACTORY
process.env.LAUNCHPAD_PROGRAM = LP
delete process.env.DNS_API_URL
const { lib, FakeStore, NULL, addr, T0, silent, INDEXER } = await import(pathToFileURL(path.resolve(here, 'recheck/_harness.mjs')).href)
const { LocalStorage } = await lib('processing/storage/local.storage.js')
const { EntitiesService } = await lib('processing/entities.service.js')
const { BatchService } = await lib('processing/batch.service.js')
const { EventsProcessing } = await lib('processing/events.processing.js')
const { getCoinEventsParser } = await lib('types/coin.events.js')
const { getMemeFactoryEventsParser } = await lib('types/factory.events.js')
const { getLaunchpadEventsParser } = await lib('types/launchpad.events.js')
const { LaunchpadHandler } = await lib('processing/launchpad/launchpad.handler.js')
const { DnsService } = await lib('dns/dns.service.js')
const { Coin, CurveLaunch, MemcoinFactoryEvent } = await lib('model/index.js')
const { Sails } = require('sails-js')
const { SailsIdlParser } = require('sails-js-parser')

const info = (n, source) => ({ blockNumber: n, source, destination: NULL, messageId: '0x' + n.toString(16), txHash: '0x' + n.toString(16), timestamp: new Date(T0.getTime() + n * 3000) })
const compact = (n) => { if (n < 64) return Buffer.from([n << 2]); const b = Buffer.alloc(2); b.writeUInt16LE((n << 2) | 1); return b }
const str = (v) => { const b = Buffer.from(v); return Buffer.concat([compact(b.length), b]) }
const b32 = (h) => Buffer.from(h.slice(2), 'hex')
const u = (v, n) => { const b = Buffer.alloc(n); let x = BigInt(v); for (let i = 0; i < n; i++) { b[i] = Number(x & 0xffn); x >>= 8n } return b }
const hex = (b) => '0x' + b.toString('hex')
const none = Buffer.from([0])
const memeCreated = (id, address, name, admin) => hex(Buffer.concat([
  str('MemeFactory'), str('MemeCreated'), u(id, 8), b32(address),
  str(name), str(name.slice(0, 4).toUpperCase()), Buffer.from([12]), str('desc'), str('https://x.io/i.png'), none, none, none, none, none,
  u(1000n, 32), u(1000n, 32), b32(admin),
]))
const memeRemoved = (by, id) => hex(Buffer.concat([str('MemeFactory'), str('MemeRemoved'), b32(by), u(id, 8)]))

async function mk() {
  const store = new FakeStore()
  const storage = new LocalStorage(store)
  await storage.waitInit()
  const coinParser = await getCoinEventsParser()
  const factoryParser = await getMemeFactoryEventsParser()
  const launchpadParser = await getLaunchpadEventsParser()
  return {
    store, launchpadParser,
    batch: async (fn) => {
      storage.setStore(store)
      const svc = new EntitiesService(storage, new BatchService(store), new DnsService(undefined))
      await svc.init()
      const p = new EventsProcessing(svc, factoryParser, coinParser, launchpadParser, new LaunchpadHandler(LP))
      await fn(p, svc)
      await svc.saveAll()
    },
  }
}

test('G5-E-04 inverted: the 1796500000000 backfill tags every legacy Classic coin with the indexed factory, so MemeRemoved removes it', async () => {
  const s = await mk()
  const TOKEN = '0x' + 'a1'.repeat(32)
  const CREATOR = '0x' + 'c3'.repeat(32)
  await silent(() => s.batch(async (p) => { await p.handleFactoryEvent(memeCreated(1, TOKEN, 'Legacy', CREATOR), info(1, FACTORY)) }))
  const stored = await s.store.findOne(Coin, { where: { id: TOKEN } })
  // Pre-migration code (every version up to 907ef1c^) never set Coin.factory for a MemeCreated either.
  const handlers = ['7d6705d', '06fe874', 'caf254c', '6b45480', '907ef1c^'].map((c) => {
    const src = execFileSync('git', ['-C', INDEXER, 'show', `${c}:indexer/src/processing/factory/meme-created.handler.ts`]).toString()
    return `${c}: ${/\bfactory\s*:/.test(src) ? 'sets factory' : 'no factory'}`
  })
  // A stand-in for the two tables the migration reads and the backfill writes (Postgres semantics
  // of the statements it sends; every other statement is schema).
  const M = require(path.join(INDEXER, 'db/migrations/1796500000000-Data.js'))
  const coins = [{ name: 'Legacy', meme_id: '1', kind: 'CLASSIC', factory_id: stored.factory?.id ?? null, factory_program: null }]
  const factories = [{ id: FACTORY, address: FACTORY }]
  const updates = []
  const db = {
    query: async (sql, params) => {
      if (/^SELECT "id", "address" FROM "factory"/.test(sql)) return factories
      if (/^SELECT count/.test(sql)) return [{ n: coins.filter((c) => c.kind === 'CLASSIC').length }]
      if (/^UPDATE "coin" SET "factory_program" = \$1 WHERE "kind" = 'CLASSIC'$/.test(sql)) {
        let n = 0
        for (const c of coins) if (c.kind === 'CLASSIC') { c.factory_program = params[0]; n++ }
        updates.push(n)
      } else if (/^UPDATE "coin" SET "factory_program"/.test(sql) && !/'CURVE'/.test(sql)) throw new Error(`unexpected backfill: ${sql}`)
      return []
    },
  }
  const env = { ...process.env }
  try {
    process.env.FACTORY_PROGRAM = FACTORY // the production indexer's own setting
    delete process.env.LEGACY_CLASSIC_FACTORY
    await new M().up(db)
  } finally { process.env = env }
  // After the migration the row is as the backfill left it; then the factory removes meme 1.
  await s.store.save(new Coin({ ...stored, factoryProgram: coins[0].factory_program }))
  const lines = await silent(() => s.batch(async (p) => { await p.handleFactoryEvent(memeRemoved(addr(0xad), 1), info(2, FACTORY)) }))
  const after = await s.store.findOne(Coin, { where: { id: TOKEN } })
  console.log(`G6 G5-E-04 a Classic coin from MemeCreated: coin.factory = ${stored.factory === undefined ? 'undefined (factory_id NULL in Postgres)' : stored.factory?.id}; MemeCreated handler history: ${handlers.join(', ')}; the backfill UPDATE tagged ${updates[0]} Classic row(s), factory_program = ${coins[0].factory_program}; MemeRemoved(1) of the factory afterwards: coin ${after ? 'STILL LISTED' : 'removed'}${lines.warn.length ? ` (warn: ${lines.warn.join(' | ').slice(0, 120)})` : ''}`)
  assert.equal(stored.factory, undefined)
  assert.equal(updates[0], 1)
  assert.equal(coins[0].factory_program, FACTORY)
  assert.equal(after, undefined, 'the legacy coin is removed by its MemeRemoved')
})

test('G5-E IDL (held): every launchpad event type is the same at 1d7f4a1 and HEAD; only Launch, LaunchpadError and a query changed', async () => {
  const sailsOf = async (idl) => { const s = new Sails(await SailsIdlParser.new()); s.parseIdl(idl); return s }
  const oldIdl = execFileSync('git', ['-C', INDEXER, 'show', '1d7f4a1:indexer/assets/launchpad.idl']).toString()
  const newIdl = execFileSync('git', ['-C', INDEXER, 'show', 'HEAD:indexer/assets/launchpad.idl']).toString()
  const [a, b] = [await sailsOf(oldIdl), await sailsOf(newIdl)]
  const ev = (s) => Object.fromEntries(Object.entries(s.services.Launchpad.events).map(([k, v]) => [k, typeof v.type === 'string' ? v.type : JSON.stringify(v.type)]))
  const ea = ev(a), eb = ev(b)
  // The scale types each event refers to, resolved: equal codecs encode a sample the same way.
  const changed = Object.keys({ ...ea, ...eb }).filter((k) => ea[k] !== eb[k])
  const sameCodec = Object.keys(eb).filter((k) => {
    try {
      const ta = a.registry.createType(`(String, String, ${ea[k]})`).toRawType()
      const tb = b.registry.createType(`(String, String, ${eb[k]})`).toRawType()
      return ta === tb
    } catch { return false }
  })
  console.log(`G5-E IDL: ${Object.keys(eb).length} events at HEAD; type text changed for ${JSON.stringify(changed)}; resolved codec identical for ${sameCodec.length}/${Object.keys(eb).length}`)
  assert.deepEqual(changed, [])
  assert.equal(sameCodec.length, Object.keys(eb).length)
})

test('G5-E G3E-04 (held): Reclaimed / ReclaimedPaid for unknown launches, u128-max sums, and payloads cut or extended', async () => {
  const s = await mk()
  const sails = s.launchpadParser.sails
  const typeOf = (name) => { const t = sails.services.Launchpad.events[name].type; return typeof t === 'string' ? t : JSON.stringify(t) }
  const enc = (name, value) => sails.registry.createType(`(String, String, ${typeOf(name)})`, ['Launchpad', name, value]).toHex()
  const TOKEN = '0x' + '11'.repeat(32)
  const MAX = 2n ** 128n - 1n
  const launched = {
    token: TOKEN, creator: '0x' + 'c3'.repeat(32), name: 'Curve', symbol: 'CRV', decimals: 18, description: 'd', image: 'ipfs://x',
    v0: 10n ** 12n, t0: 10n ** 27n, curve_supply: 8n * 10n ** 26n, pool_tokens: 2n * 10n ** 26n, raise_target_vara: 10n ** 16n,
    fee_bps: 100, creator_fee_bps: 50, terms_hash: '0x' + '07'.repeat(32), vft_code_id: '0x' + '08'.repeat(32),
    addrs: { rivr_factory: '0x' + '09'.repeat(32), wvara: '0x' + '0a'.repeat(32), lp_dead: '0x' + '0b'.repeat(32), treasury: '0x' + '0c'.repeat(32) },
    graduation_fee_vara: 5n * 10n ** 12n, graduation_creator_share_bps: 5000, graduation_timeout_blocks: 14400,
    launch_fee_vara: 10n ** 12n, snipe_window_blocks: 20, snipe_max_buy_bps: 100, creator_max_bps: 1000,
  }
  const errors = []
  const tryEvent = async (p, payload, n) => { try { return await p.handleLaunchpadEvent(payload, info(n, LP)) } catch (e) { errors.push(`${e.constructor.name}: ${String(e.message).slice(0, 80)}`) } }
  await silent(() => s.batch(async (p) => {
    // before its Launched (no CurveLaunch yet): logged only
    await tryEvent(p, enc('Reclaimed', { token: TOKEN, amount: 5n }), 1)
    await tryEvent(p, enc('Launched', launched), 2)
    for (let i = 0; i < 3; i++) await tryEvent(p, enc('Reclaimed', { token: TOKEN, amount: MAX }), 10 + i)
    await tryEvent(p, enc('ReclaimedPaid', { token: TOKEN, to: '0x' + 'a1'.repeat(32), amount: MAX }), 20)
    await tryEvent(p, enc('ReclaimedPaid', { token: '0x' + '99'.repeat(32), to: '0x' + 'a1'.repeat(32), amount: 1n }), 21)
  }))
  const l = await s.store.findOne(CurveLaunch, { where: { id: TOKEN } })
  const raw = [...s.store.t(MemcoinFactoryEvent).values()].filter((e) => /^Reclaimed/.test(e.type)).length
  // Cut and extended payloads of both events: a decode error stops the processor by design
  // (the launchpad is the only source of its events), it must not be anything else.
  const cutErrors = {}
  const base = Buffer.from(enc('ReclaimedPaid', { token: TOKEN, to: '0x' + 'a1'.repeat(32), amount: 7n }).slice(2), 'hex')
  for (const v of [base.subarray(0, base.length - 1), base.subarray(0, 30), Buffer.concat([base, Buffer.from([0])])]) {
    try { await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(hex(v), info(30, LP)) })) } catch (e) { cutErrors[e.constructor.name] = (cutErrors[e.constructor.name] ?? 0) + 1 }
  }
  console.log(`G5-E G3E-04: Reclaimed before Launched ignored; 3 x Reclaimed(u128 max) -> reclaimedVara ${l.reclaimedVara} (= 3 x max: ${l.reclaimedVara === 3n * MAX}); ReclaimedPaid(u128 max) -> reclaimedPaidVara ${l.reclaimedPaidVara}; status ${l.status}; raw log rows ${raw}; thrown while routing: ${JSON.stringify(errors)}; cut/extended payloads: ${JSON.stringify(cutErrors)}`)
  assert.equal(l.reclaimedVara, 3n * MAX)
  assert.equal(l.reclaimedPaidVara, MAX)
  assert.deepEqual(errors, [])
  assert.deepEqual(Object.keys(cutErrors), ['LaunchpadDecodeError'])
})
