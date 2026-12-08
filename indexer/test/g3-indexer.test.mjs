// G3 slice E, indexer processor: new attacks on the RCE-05 / RCE-07 / RCE-08 fixes and on the
// RCA-11 handlers, against the compiled indexer of the worktree (indexer/lib), with the repo's own
// in-memory store (it refuses a NUL byte as Postgres does).
// RCE-08: a differential fuzz. Every event of assets/launchpad.idl is ENCODED by polkadot-js (the
// sails registry, an encoder independent of the indexer's span check) from random well-formed
// values and then decoded by the indexer's getEvent (scaleSpan + post-processing) and routed through
// the processor. Any throw on a well-formed event would stop the processor (LaunchpadDecodeError).
// Ported from the G3 review (2026-12-08, Appendix B, .g3lab/agents/e/new/g3-indexer.test.mjs).
// Run: npm run build && node --test test/g3-indexer.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const OLD_FACTORY = '0x' + '72'.repeat(32)
const NEW_FACTORY = '0x' + 'c1'.repeat(32)
const LP = '0x' + 'aa'.repeat(32)
const WVARA = '0x' + '29'.repeat(32)
process.env.RPC_ENDPOINT = 'ws://127.0.0.1:9944'
process.env.FACTORY_PROGRAM = `${NEW_FACTORY},${OLD_FACTORY}`
process.env.LAUNCHPAD_PROGRAM = LP
process.env.WVARA_PROGRAM = WVARA
delete process.env.DNS_API_URL
const { lib, FakeStore, NULL, addr, T0, silent } = await import(pathToFileURL(path.resolve(here, 'recheck/_harness.mjs')).href)
const { LocalStorage } = await lib('processing/storage/local.storage.js')
const { EntitiesService } = await lib('processing/entities.service.js')
const { BatchService } = await lib('processing/batch.service.js')
const { EventsProcessing } = await lib('processing/events.processing.js')
const { getCoinEventsParser } = await lib('types/coin.events.js')
const { getMemeFactoryEventsParser } = await lib('types/factory.events.js')
const { getLaunchpadEventsParser } = await lib('types/launchpad.events.js')
const { LaunchpadHandler } = await lib('processing/launchpad/launchpad.handler.js')
const { DnsService } = await lib('dns/dns.service.js')
const { Coin, AccountBalance, CurveLaunch } = await lib('model/index.js')

const info = (n, source) => ({ blockNumber: n, source, destination: NULL, messageId: '0x' + n.toString(16), txHash: '0x' + n.toString(16), timestamp: new Date(T0.getTime() + n * 3000) })
const compact = (n) => { if (n < 64) return Buffer.from([n << 2]); if (n < 16384) { const b = Buffer.alloc(2); b.writeUInt16LE((n << 2) | 1); return b } const b = Buffer.alloc(4); b.writeUInt32LE((n << 2) | 2); return b }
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
const transfer = (from, to, value) => hex(Buffer.concat([str('Vft'), str('Transfer'), b32(from), b32(to), u(value, 32)]))

async function mk() {
  const store = new FakeStore()
  const storage = new LocalStorage(store)
  await storage.waitInit()
  const coinParser = await getCoinEventsParser()
  const factoryParser = await getMemeFactoryEventsParser()
  const launchpadParser = await getLaunchpadEventsParser()
  return {
    store, storage, launchpadParser,
    batch: async (fn) => {
      storage.setStore(store)
      const svc = new EntitiesService(storage, new BatchService(store), new DnsService(undefined))
      await svc.init()
      const p = new EventsProcessing(svc, factoryParser, coinParser, launchpadParser, new LaunchpadHandler(LP))
      const route = async (payload, i) => {
        if (svc.isFactory(i.source)) return p.handleFactoryEvent(payload, i)
        if (i.source === LP) return p.handleLaunchpadEvent(payload, i)
        if (i.source === WVARA) return p.handleBridgeEvent(payload, i)
        return (await storage.getCoin(i.source)) ? p.handleCoinEvent(payload, i) : 'ignored'
      }
      await fn(route, p, svc)
      await svc.saveAll()
    },
  }
}

// ---- random well-formed values for a sails type --------------------------------------------------
let seed = 0x9e3779b9
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 2 ** 32 }
const pick = (a) => a[Math.floor(rnd() * a.length)]
const STRINGS = ['', 'a', 'Token', 'é', '﻿lead', 'mid﻿dle', '😀', 'x'.repeat(300), '‮bidi', 'a\u0000b', '<svg/onload=alert(1)>', 'ünïcödé'.repeat(20)]
const randBig = (bits) => { const r = rnd(); if (r < 0.2) return 0n; if (r < 0.4) return (1n << BigInt(bits)) - 1n; let x = 0n; for (let i = 0; i < bits; i += 16) x = (x << 16n) | BigInt(Math.floor(rnd() * 65536)); return x & ((1n << BigInt(bits)) - 1n) }
function gen(def, types, depth = 0) {
  if (typeof def === 'string') {
    const t = def.replace(/\s/g, '')
    const int = /^[ui](8|16|32|64|128|256)$/i.exec(t)
    if (int) { const v = randBig(Number(int[1])); return Number(int[1]) <= 32 ? Number(v) : v.toString() }
    if (t === 'bool') return rnd() < 0.5
    if (t === 'String') return pick(STRINGS)
    const arr = /^\[u8;(\d+)\]$/.exec(t)
    if (arr) return '0x' + Array.from({ length: Number(arr[1]) }, () => Math.floor(rnd() * 256).toString(16).padStart(2, '0')).join('')
    const opt = /^Option<(.+)>$/.exec(t)
    if (opt) return rnd() < 0.4 ? null : gen(opt[1], types, depth + 1)
    const vec = /^Vec<(.+)>$/.exec(t)
    if (vec) return Array.from({ length: Math.floor(rnd() * 4) }, () => gen(vec[1], types, depth + 1))
    if (t === 'Null') return null
    if (t in types) return gen(types[t], types, depth + 1)
    throw new Error(`generator: unknown type ${t}`)
  }
  if ('_enum' in def) {
    if (Array.isArray(def._enum)) return pick(def._enum)
    const [k, inner] = pick(Object.entries(def._enum))
    return inner === null || inner === 'Null' ? k : { [k]: gen(inner, types, depth + 1) }
  }
  return Object.fromEntries(Object.entries(def).map(([k, v]) => [k, gen(v, types, depth + 1)]))
}

test('RCE-08 / regression: every launchpad IDL event, 300 random well-formed encodings each, decodes and is processed without a throw', async () => {
  const s = await mk()
  const sails = s.launchpadParser.sails
  const types = sails.scaleCodecTypes
  const events = sails.services.Launchpad.events
  const failures = {}
  const counts = {}
  const stripped = {}
  const unhandled = {}
  let routed = 0
  const routeErrors = {}
  for (const [name, { type }] of Object.entries(events)) {
    counts[name] = 0
    for (let i = 0; i < 300; i++) {
      const value = gen(type, types)
      let payload
      try {
        payload = sails.registry.createType(`(String, String, ${JSON.stringify(type)})`, ['Launchpad', name, value]).toHex()
      } catch (e) { continue } // a value polkadot itself cannot encode is not an event the chain can carry
      try {
        const ev = s.launchpadParser.getEvent(payload)
        if (!ev) { unhandled[name] = (unhandled[name] ?? 0) + 1; continue }
        if (ev.type !== name) throw new Error(`decoded as ${ev.type}`)
        counts[name]++
        for (const k of ['name', 'description', 'symbol', 'reason']) if (typeof value[k] === 'string' && typeof ev[k] === 'string' && value[k] !== ev[k]) stripped[`${name}.${k}`] = `${JSON.stringify(value[k]).slice(0, 30)} -> ${JSON.stringify(ev[k]).slice(0, 30)}`
      } catch (e) {
        const key = `${name}: ${String(e.message).slice(0, 140)}`
        failures[key] = (failures[key] ?? 0) + 1
        continue
      }
      // Through the processor too: a Launched for this token first, so the token's handlers run.
      try {
        await silent(() => s.batch(async (route) => {
          if (name !== 'Launched' && typeof value.token === 'string') {
            const launched = gen(events.Launched.type, types)
            launched.token = value.token
            launched.name = 'Fuzz'; launched.symbol = 'FZ'; launched.description = 'd'; launched.image = 'ipfs://' + 'a'.repeat(46)
            await route(sails.registry.createType(`(String, String, ${JSON.stringify(events.Launched.type)})`, ['Launchpad', 'Launched', launched]).toHex(), info(1000 + routed, LP))
          }
          await route(payload, info(2000 + routed, LP))
        }))
        routed++
      } catch (e) {
        const key = `${name}: ${String(e.message).slice(0, 160)}`
        routeErrors[key] = (routeErrors[key] ?? 0) + 1
      }
    }
  }
  console.log(`G3 RCE-08 fuzz: decoded per event ${JSON.stringify(counts)}`)
  console.log(`G3 RCE-08 fuzz: decode failures (throws) on well-formed payloads: ${JSON.stringify(failures)}`)
  console.log(`G3 RCE-08 fuzz: IDL events getEvent returns nothing for (skipped as "unknown launchpad event", not stored): ${JSON.stringify(unhandled)}`)
  console.log(`G3 RCE-08 fuzz: processed ${routed}; processor errors: ${JSON.stringify(routeErrors)}`)
  console.log(`G3 RCE-08 fuzz: strings changed by decoding/cleaning (not a halt): ${JSON.stringify(stripped)}`)
  assert.deepEqual(failures, {}, 'no well-formed event is refused')
  // G4: G3E-04 (Reclaimed and ReclaimedPaid were skipped as unknown); every IDL event is handled now
  assert.deepEqual(unhandled, {}, 'every event of the IDL is decoded')
  assert.deepEqual(routeErrors, {})
})

test('RCE-08: every GradStep and LaunchState variant through GraduationRetry / GraduationStateChanged', async () => {
  const s = await mk()
  const sails = s.launchpadParser.sails
  const events = sails.services.Launchpad.events
  const enc = (name, value) => sails.registry.createType(`(String, String, ${JSON.stringify(events[name].type)})`, ['Launchpad', name, value]).toHex()
  const TOKEN = '0x' + '44'.repeat(32)
  const launched = { token: TOKEN, creator: '0x' + 'c3'.repeat(32), name: 'St', symbol: 'ST', decimals: 12, description: 'd', image: 'ipfs://' + 'a'.repeat(46), v0: 1, t0: 1, curve_supply: 800, pool_tokens: 200, raise_target_vara: 1000, fee_bps: 100, creator_fee_bps: 50, terms_hash: '0x' + '00'.repeat(32), vft_code_id: '0x' + '00'.repeat(32), addrs: { rivr_factory: '0x' + '01'.repeat(32), wvara: WVARA, lp_dead: '0x' + '02'.repeat(32), treasury: '0x' + '03'.repeat(32) }, graduation_fee_vara: 0, graduation_creator_share_bps: 0, graduation_timeout_blocks: 0, launch_fee_vara: 0, snipe_window_blocks: 0, snipe_max_buy_bps: 0, creator_max_bps: 0 }
  const rows = []
  await silent(async (lines) => {
    await s.batch(async (route) => { await route(enc('Launched', launched), info(1, LP)) })
    let n = 2
    for (const state of sails.scaleCodecTypes.LaunchState._enum) {
      await s.batch(async (route) => { await route(enc('GraduationStateChanged', { token: TOKEN, state }), info(n++, LP)) })
      const l = await s.store.findOne(CurveLaunch, { where: { id: TOKEN } })
      rows.push(`${state}->${l.status}`)
    }
    for (const step of sails.scaleCodecTypes.GradStep._enum) {
      await s.batch(async (route) => { await route(enc('GraduationRetry', { token: TOKEN, step }), info(n++, LP)) })
    }
    const l = await s.store.findOne(CurveLaunch, { where: { id: TOKEN } })
    rows.push(`after 12 GraduationRetry: ${l.status}/${l.gradStep}`)
    rows.push(`warnings: ${lines.warn.filter((w) => /unknown state/.test(w)).join(' | ')}`)
  })
  console.log(`G3 RCA-11 state map: ${rows.join(', ')}`)
})

test('RCE-05 new: both factories pending in one batch, then each factory removes its own meme 1 (and a legacy coin without factoryProgram)', async () => {
  const s = await mk()
  const OLD_TOKEN = '0x' + 'a1'.repeat(32)
  const NEW_TOKEN = '0x' + 'b1'.repeat(32)
  const LEGACY = '0x' + 'd1'.repeat(32)
  const CREATOR = '0x' + 'c3'.repeat(32)
  const names = () => [...s.store.t(Coin).values()].map((c) => c.name).sort()
  const out = []
  await silent(async () => {
    // One batch: old #1, new #1, then the NEW factory removes #1 while both are still unsaved.
    await s.batch(async (route) => {
      await route(memeCreated(1, OLD_TOKEN, 'OldOne', CREATOR), info(1, OLD_FACTORY))
      await route(memeCreated(1, NEW_TOKEN, 'NewOne', CREATOR), info(2, NEW_FACTORY))
      await route(transfer(CREATOR, addr(0xee), 5n), info(3, OLD_TOKEN))
      await route(memeRemoved(addr(0xad), 1), info(4, NEW_FACTORY))
    })
    out.push(`after NEW MemeRemoved(1) in the same batch: ${JSON.stringify(names())}`)
    // A legacy row whose factory_program the migration could not fill (NULL), meme id 2.
    await s.store.save(new Coin({ ...(await s.store.findOne(Coin, { where: { id: OLD_TOKEN } })), id: LEGACY, name: 'Legacy', memeId: '2', factoryProgram: null }))
    await s.batch(async (route) => {
      await route(memeRemoved(addr(0xad), 2), info(5, OLD_FACTORY))
      await route(memeRemoved(addr(0xad), 2), info(6, NEW_FACTORY))
    })
    out.push(`after MemeRemoved(2) from both factories: ${JSON.stringify(names())} (the legacy row with no factoryProgram is never matched)`)
    // A third program that is not a listed factory sends a well-formed MemeRemoved(1).
    await s.batch(async (route) => { out.push(`MemeRemoved from an unlisted program: ${await route(memeRemoved(addr(0xad), 1), info(7, '0x' + '99'.repeat(32)))}`) })
    out.push(`coins now: ${JSON.stringify(names())}`)
  })
  console.log(`G3 RCE-05 new: ${out.join('; ')}`)
  assert.deepEqual(names().filter((n) => n !== 'Legacy'), ['OldOne'])
})

test('robustness: truncated and extended factory and token payloads never throw out of the processor', async () => {
  const s = await mk()
  const TOKEN = '0x' + '55'.repeat(32)
  const CREATOR = '0x' + 'c3'.repeat(32)
  await silent(() => s.batch(async (route) => { await route(memeCreated(3, TOKEN, 'Robust', CREATOR), info(1, NEW_FACTORY)) }))
  const samples = [
    ['MemeCreated', memeCreated(4, '0x' + '56'.repeat(32), 'Other', CREATOR), NEW_FACTORY],
    ['MemeRemoved', memeRemoved(addr(0xad), 3), NEW_FACTORY],
    ['Transfer', transfer(CREATOR, addr(0xee), 5n), TOKEN],
  ]
  const errors = {}
  let n = 10
  for (const [what, payload, source] of samples) {
    const bytes = Buffer.from(payload.slice(2), 'hex')
    const variants = []
    for (let cut = 1; cut < bytes.length; cut++) variants.push(bytes.subarray(0, cut))
    for (const extra of [Buffer.from([0]), Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.alloc(64, 0xab)]) variants.push(Buffer.concat([bytes, extra]))
    for (const v of variants) {
      try { await silent(() => s.batch(async (route) => { await route(hex(v), info(n++, source)) })) } catch (e) {
        const key = `${what}: ${String(e.message).slice(0, 120)}`
        errors[key] = (errors[key] ?? 0) + 1
      }
    }
  }
  console.log(`G3 robustness: ${n - 10} truncated/extended factory and token payloads; errors out of the processor: ${JSON.stringify(errors)}`)
  assert.deepEqual(errors, {})
})
