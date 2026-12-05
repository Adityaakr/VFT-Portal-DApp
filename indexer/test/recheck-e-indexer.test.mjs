// Re-check slice E, indexer: M-23 / P4B-01, P4B-02, P4B-06, P4B-12 (verification) and the new
// findings RCE-05 (cross-factory memeId) and RCE-08 (fatal-drift check and a leading U+FEFF).
// Ported from the re-check package (audit-mythos/e/rc-e-indexer.test.mjs). RCE-05, RCE-07 and
// RCE-08 are inverted (stream S5): each asserted the finding and now asserts the fix. The RCA-11
// handlers are tested at the end, against the launchpad IDL with the two events added.
// Run: npm run build && node --test test/recheck-e-indexer.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
const OLD_FACTORY = '0x' + '72'.repeat(32) // the factory production tokens came from
const NEW_FACTORY = '0x' + 'c1'.repeat(32) // contracts/launchpad/classic-factory of this branch
const LP = '0x' + 'aa'.repeat(32)
const WVARA = '0x' + '29'.repeat(32)
process.env.RPC_ENDPOINT = 'ws://127.0.0.1:9944'
// The list the developers' .env.example asks for: "the live one first, plus any earlier one".
process.env.FACTORY_PROGRAM = `${NEW_FACTORY},${OLD_FACTORY}`
process.env.LAUNCHPAD_PROGRAM = LP
process.env.WVARA_PROGRAM = WVARA
delete process.env.DNS_API_URL
const { lib, FakeStore, NULL, addr, T0, silent } = await import('./recheck/_harness.mjs')
const { LocalStorage } = await lib('processing/storage/local.storage.js')
const { EntitiesService } = await lib('processing/entities.service.js')
const { BatchService } = await lib('processing/batch.service.js')
const { EventsProcessing, LaunchpadDecodeError } = await lib('processing/events.processing.js')
const { getCoinEventsParser } = await lib('types/coin.events.js')
const { getMemeFactoryEventsParser } = await lib('types/factory.events.js')
const { getLaunchpadEventsParser } = await lib('types/launchpad.events.js')
const { LaunchpadHandler } = await lib('processing/launchpad/launchpad.handler.js')
const { DnsService } = await lib('dns/dns.service.js')
const { Coin, AccountBalance, Transfer, CurveLaunch, AdminChange } = await lib('model/index.js')

const CREATOR = '0x' + 'c3'.repeat(32)
const WHALE = '0x' + 'ee'.repeat(32)
const info = (n, source) => ({ blockNumber: n, source, destination: NULL, messageId: '0x' + n.toString(16), txHash: '0x' + n.toString(16), timestamp: new Date(T0.getTime() + n * 3000) })
const compact = (n) => { if (n < 64) return Buffer.from([n << 2]); if (n < 16384) { const b = Buffer.alloc(2); b.writeUInt16LE((n << 2) | 1); return b } const b = Buffer.alloc(4); b.writeUInt32LE((n << 2) | 2); return b }
const str = (v) => { const b = Buffer.from(v); return Buffer.concat([compact(b.length), b]) }
const b32 = (hex) => Buffer.from(hex.slice(2), 'hex')
const u = (v, n) => { const b = Buffer.alloc(n); let x = BigInt(v); for (let i = 0; i < n; i++) { b[i] = Number(x & 0xffn); x >>= 8n } return b }
const hex = (b) => '0x' + b.toString('hex')
const none = Buffer.from([0])
const memeCreated = (id, address, name, symbol, supply, admin) => hex(Buffer.concat([
  str('MemeFactory'), str('MemeCreated'), u(id, 8), b32(address),
  str(name), str(symbol), Buffer.from([12]), str('desc'), str('https://x.io/i.png'), none, none, none, none, none,
  u(supply, 32), u(supply, 32), b32(admin),
]))
const memeRemoved = (by, id) => hex(Buffer.concat([str('MemeFactory'), str('MemeRemoved'), b32(by), u(id, 8)]))
const minted = (to, value) => hex(Buffer.concat([str('Vft'), str('Minted'), b32(to), u(value, 32)]))
const transfer = (from, to, value) => hex(Buffer.concat([str('Vft'), str('Transfer'), b32(from), b32(to), u(value, 32)]))
const toUsers = (from, to, value) => hex(Buffer.concat([str('Vft'), str('TransferredToUsers'), b32(from), compact(to.length), ...to.map(b32), u(value, 32)]))
const roleGranted = (account) => hex(Buffer.concat([str('Vft'), str('RoleGranted'), Buffer.from([0]), b32(account)]))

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
      // main.ts routing: factory list, launchpad, wVARA, then a known coin.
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
const SUPPLY = 1_000_000_000n
const TOKEN = '0x' + '11'.repeat(32)
const balances = (s, token) => [...s.store.t(AccountBalance).values()].filter((b) => b.coin.id === token)
const balanceOf = (s, token, a) => balances(s, token).find((b) => b.address === a)?.balance
const coinOf = (s, id) => s.store.findOne(Coin, { where: { id } })

test('M-23 / P4B-01 fixed: every recipient of a 10 000-entry TransferredToUsers is indexed', async () => {
  const s = await mk()
  const dust = Array.from({ length: 500 }, (_, i) => addr(0x10000 + i))
  const to = [...dust, ...Array.from({ length: 9_500 }, () => WHALE)]
  await silent(async () => {
    await s.batch(async (route) => { await route(memeCreated(1, TOKEN, 'Rug', 'RUG', SUPPLY, CREATOR), info(1, OLD_FACTORY)) })
    await s.batch(async (route, p) => { await route(toUsers(CREATOR, to, SUPPLY / 10_000n), info(2, TOKEN)); assert.equal(p.logSummary(2, 2), 0) })
  })
  const sum = balances(s, TOKEN).reduce((a, b) => a + b.balance, 0n)
  const c = await coinOf(s, TOKEN)
  console.log(`RECHECK M-23 whale indexed balance ${balanceOf(s, TOKEN, WHALE)} (95% of supply); sum of indexed balances ${sum} of ${SUPPLY}; holders=${c.holders}; transfer rows ${s.store.t(Transfer).size}`)
  assert.equal(balanceOf(s, TOKEN, WHALE), 950_000_000n)
  assert.equal(sum, SUPPLY)
  assert.equal(c.holders, 501)
  // The whale sells: no negative row.
  await silent(() => s.batch(async (route) => { await route(transfer(WHALE, addr(7), 900_000_000n), info(3, TOKEN)) }))
  assert.equal(balanceOf(s, TOKEN, WHALE), 50_000_000n)
})

test('P4B-02 fixed: a sender the index shows at zero never lowers the holder count; no negative balance', async () => {
  const s = await mk()
  await silent(async () => {
    await s.batch(async (route) => { await route(memeCreated(1, TOKEN, 'Rug', 'RUG', SUPPLY, CREATOR), info(1, OLD_FACTORY)) })
    // An address the index has no balance for burns 100 times (an index behind the chain).
    await s.batch(async (route) => { for (let i = 0; i < 100; i++) await route(transfer(WHALE, NULL, 1n), info(10 + i, TOKEN)) })
  })
  const c = await coinOf(s, TOKEN)
  console.log(`RECHECK P4B-02 holders after 100 burns from an un-indexed wallet: ${c.holders} (was 1); its balance row: ${balanceOf(s, TOKEN, WHALE)}`)
  assert.equal(c.holders, 1)
  assert.ok((balanceOf(s, TOKEN, WHALE) ?? 0n) >= 0n)
})

test('P4B-06 and P4B-12 fixed: unknown sources cost no query; a coin minted in the batch that created it keeps the mint', async () => {
  const s = await mk()
  await silent(async () => {
    await s.batch(async (route) => {
      await route(memeCreated(1, TOKEN, 'Rug', 'RUG', SUPPLY, CREATOR), info(1, OLD_FACTORY))
      await route(minted(CREATOR, 5n), info(1, TOKEN))
    })
  })
  assert.equal((await coinOf(s, TOKEN)).minted, 5n)
  s.store.queries.length = 0
  await silent(() => s.batch(async (route) => { for (let i = 0; i < 5000; i++) assert.equal(await route(transfer(CREATOR, WHALE, 1n), info(20, addr(0x9000 + (i % 50)))), 'ignored') }))
  console.log(`RECHECK P4B-06 5000 events from 50 programs that are not coins -> ${s.store.queries.filter((q) => q === 'Coin').length} SELECTs on coin; P4B-12 minted=5 kept`)
  assert.equal(s.store.queries.filter((q) => q === 'Coin').length, 0)
})

test('RCE-05 inverted: MemeRemoved of one factory removes that factory\'s token only, never the other\'s with the same meme_id', async () => {
  const s = await mk()
  const OLD_TOKEN = '0x' + 'a1'.repeat(32) // meme #1 of the production factory, with holders
  const NEW_TOKEN = '0x' + 'b1'.repeat(32) // meme #1 of the new Classic factory (its counter starts at 1 too)
  await silent(async () => {
    await s.batch(async (route) => {
      await route(memeCreated(1, OLD_TOKEN, 'Good', 'GOOD', SUPPLY, CREATOR), info(1, OLD_FACTORY))
      await route(transfer(CREATOR, WHALE, 400n), info(2, OLD_TOKEN))
    })
    await s.batch(async (route) => { await route(memeCreated(1, NEW_TOKEN, 'Spam', 'SPAM', SUPPLY, addr(0x51)), info(3, NEW_FACTORY)) })
    // The admin of the NEW factory removes its spam token #1 (ClassicFactory.RemoveMeme(1)).
    await s.batch(async (route, p) => { await route(memeRemoved(addr(0xad), 1), info(4, NEW_FACTORY)); assert.equal(p.logSummary(4, 4), 0) })
  })
  const left = [...s.store.t(Coin).values()].map((c) => `${c.name} (memeId ${c.memeId}, factory ${c.factoryProgram.slice(0, 6)})`)
  console.log(`RECHECK RCE-05 after NEW factory's MemeRemoved{meme_id:1}: coins left in the index = ${JSON.stringify(left)}; balances of the old token: ${balances(s, OLD_TOKEN).length}`)
  assert.ok(await coinOf(s, OLD_TOKEN), 'the OLD factory\'s token is still listed')
  assert.equal(await coinOf(s, NEW_TOKEN), undefined, 'the token the admin named is removed')
  assert.equal(balances(s, OLD_TOKEN).length, 2)
  // Later events of the old token are still indexed.
  await silent(() => s.batch(async (route) => { await route(transfer(WHALE, CREATOR, 1n), info(5, OLD_TOKEN)) }))
  assert.equal(balanceOf(s, OLD_TOKEN, WHALE), 399n)
  // And the old factory's own MemeRemoved{1} removes the old token.
  await silent(() => s.batch(async (route) => { await route(memeRemoved(addr(0xad), 1), info(6, OLD_FACTORY)) }))
  assert.equal(await coinOf(s, OLD_TOKEN), undefined)
})

test('RCE-07 inverted: Coin.admins keeps at most 16 addresses; adminCount counts every grant and revocation', async () => {
  const s = await mk()
  const N = 2000
  const roleRevoked = (account) => hex(Buffer.concat([str('Vft'), str('RoleRevoked'), Buffer.from([0]), b32(account)]))
  await silent(async () => {
    await s.batch(async (route) => { await route(memeCreated(9, TOKEN, 'Adm', 'ADM', SUPPLY, CREATOR), info(1, NEW_FACTORY)) })
    await s.batch(async (route) => { for (let i = 0; i < N; i++) await route(roleGranted(addr(0x70000 + i)), info(2 + i, TOKEN)) })
  })
  let c = await coinOf(s, TOKEN)
  const bytes = Buffer.byteLength(JSON.stringify(c.admins))
  console.log(`RECHECK RCE-07 ${N} RoleGranted(Admin) events -> Coin.admins has ${c.admins.length} entries (${bytes} bytes as JSON), adminCount ${c.adminCount}`)
  assert.equal(c.admins.length, 16)
  assert.equal(c.admins[0], CREATOR)
  assert.equal(c.adminCount, N + 1)
  assert.ok(bytes <= 18 * 64, 'within the @byteWeight of 18 nodes (schema.graphql)')
  // A revocation of a stored admin and of one past the first 16: both counted.
  await silent(() => s.batch(async (route) => {
    await route(roleRevoked(addr(0x70000)), info(5000, TOKEN))
    await route(roleRevoked(addr(0x70000 + 1500)), info(5001, TOKEN))
  }))
  c = await coinOf(s, TOKEN)
  assert.equal(c.admins.length, 15)
  assert.equal(c.adminCount, N - 1)
})

test('RCE-08 inverted: a valid string that starts with U+FEFF decodes; truncated and extended payloads are still refused', async () => {
  const s = await mk()
  const sails = s.launchpadParser.sails
  const type = sails.services.Launchpad.events.Launched.type
  const enc = (description) => sails.registry.createType(`(String, String, ${JSON.stringify(type)})`, ['Launchpad', 'Launched', {
    token: TOKEN, creator: CREATOR, name: 'Bom', symbol: 'BOM', decimals: 12, description, image: 'ipfs://' + 'a'.repeat(46),
    v0: 1, t0: 1, curve_supply: 800, pool_tokens: 200, raise_target_vara: 1000, launch_fee_vara: 0, snipe_window_blocks: 0, snipe_max_buy_bps: 0, creator_max_bps: 0,
  }]).toHex()
  const ok = s.launchpadParser.getEvent(enc('plain text'))
  assert.equal(ok.type, 'Launched')
  // Truncated and extended payloads are refused: the check does what it says.
  const good = enc('plain text')
  assert.throws(() => s.launchpadParser.getEvent(good.slice(0, -2)), /the payload ends|the IDL type spans/)
  assert.throws(() => s.launchpadParser.getEvent(good + '00'), /the IDL type spans/)
  // A well-formed event whose description starts with a byte order mark: the span is read from
  // the payload's bytes, so it is not drift.
  const bom = s.launchpadParser.getEvent(enc('﻿hello'))
  console.log(`RECHECK RCE-08 Launched with description "\\uFEFFhello": decoded as ${bom.type}, description ${JSON.stringify(bom.description)}`)
  assert.equal(bom.type, 'Launched')
  await silent(() => s.batch(async (route) => { await route(enc('﻿hello'), info(9, LP)) }))
  assert.ok(s.store.t(CurveLaunch).get(TOKEN), 'the launch is indexed')
})

test('sound: admin, timelock and wVARA events are taken only from the configured programs; AdminChange JSON is capped', async () => {
  const s = await mk()
  const sails = s.launchpadParser.sails
  const ev = (name, value) => sails.registry.createType(`(String, String, ${JSON.stringify(sails.services.Launchpad.events[name].type)})`, ['Launchpad', name, value]).toHex()
  const queued = ev('ChangeQueued', { id: 7, change: { Treasury: CREATOR }, eta: 1000 })
  const paused = hex(Buffer.concat([str('VftAdmin'), str('Paused')]))
  const ATTACKER = '0x' + '66'.repeat(32)
  await silent(async () => {
    await s.batch(async (route) => {
      assert.equal(await route(queued, info(1, ATTACKER)), 'ignored')
      assert.equal(await route(paused, info(1, ATTACKER)), 'ignored')
      assert.equal(await route(ev('BuysPausedSet', { paused: true }), info(1, ATTACKER)), 'ignored')
    })
  })
  assert.equal(s.store.t(AdminChange).size, 0)
  await silent(async () => {
    await s.batch(async (route) => {
      await route(queued, info(2, LP))
      assert.equal((await route(paused, info(2, WVARA))).kind, 'Paused')
      // a known coin that emits a look-alike launchpad or wVARA event: decoded by the coin parser only
      await route(memeCreated(3, TOKEN, 'Tok', 'TOK', SUPPLY, CREATOR), info(2, OLD_FACTORY))
      assert.equal(await route(queued, info(3, TOKEN)), null)
      assert.equal(await route(paused, info(3, TOKEN)), null)
    })
  })
  const rows = [...s.store.t(AdminChange).values()]
  console.log(`RECHECK sound: AdminChange rows ${rows.length}: #${rows[0].id} ${rows[0].kind} ${rows[0].change} status ${rows[0].status}`)
  assert.equal(rows.length, 1)
  assert.ok(rows[0].change.length <= 512)
  assert.equal(s.store.t(CurveLaunch).size, 0)
})

test('P4B-05 partly fixed: invisible characters and javascript: links are gone; markup, user-info hosts and look-alike letters stay', async () => {
  const { sanitizeUrl, sanitizeName } = await lib('sanitize.js')
  const kept = ['https://a.b/"onmouseover="alert(1)', 'https://a.b/<script>alert(1)</script>', 'https://tokenator.club@evil.example/login', 'https://evil.example\\@tokenator.club']
  for (const u of kept) { console.log(`RECHECK P4B-05 sanitizeUrl(${JSON.stringify(u)}) -> ${JSON.stringify(sanitizeUrl(u))}`); assert.equal(sanitizeUrl(u), u) }
  for (const u of ['javascript:alert(1)', 'data:text/html,x', 'http://a.b/', 'https://']) assert.equal(sanitizeUrl(u), '')
  assert.equal(sanitizeName('USDT\u200b'), 'USDT')
  assert.equal(sanitizeName('V\u0430ra Doge'), 'V\u0430ra Doge') // Cyrillic a: a Classic token of the old factory can still mirror a curve token's name
  console.log(`RECHECK P4B-05 sanitizeName keeps a Cyrillic look-alike: ${JSON.stringify(sanitizeName('V\u0430ra Doge'))} (U+0430)`)
})

test('P4B-07 fixed: batch bookkeeping is linear in the number of touched rows', async () => {
  const time = async (n) => {
    const s = await mk()
    await silent(() => s.batch(async (route) => { await route(memeCreated(1, TOKEN, 'Rug', 'RUG', SUPPLY, CREATOR), info(1, OLD_FACTORY)) }))
    const t = Date.now()
    await silent(() => s.batch(async (route) => { for (let i = 0; i < n; i++) await route(transfer(CREATOR, addr(0x200000 + i), 1n), info(2, TOKEN)) }))
    return Date.now() - t
  }
  const a = await time(4000), b = await time(16000)
  console.log(`RECHECK P4B-07 4000 transfers in one batch: ${a} ms; 16000 transfers: ${b} ms; ratio ${(b / a).toFixed(1)}x for 4x the events (was 8.7x to 13.8x)`)
  assert.ok(b / a < 7)
})

test('RCA-11: GraduationRetry and GraduationStateChanged are applied to the launch (IDL with the two events added)', async () => {
  const { readFileSync } = await import('node:fs')
  const { LaunchpadEventsParser } = await lib('types/launchpad.events.js')
  const { CurveStatus } = await lib('model/index.js')
  // Stream S2 adds the events to the program; until its IDL lands they are added here to the
  // indexer's copy, with the shape the plan names (GraduationRetry { token, step },
  // GraduationStateChanged { token, state: LaunchState, step: Option<GradStep> }).
  const idl = readFileSync('assets/launchpad.idl', 'utf8').replace(/  events \{\n/, `  events {
    GraduationRetry: struct {
      token: actor_id,
      step: GradStep,
    };
    GraduationStateChanged: struct {
      token: actor_id,
      state: LaunchState,
      step: opt GradStep,
    };
`)
  assert.ok(idl.includes('GraduationRetry'))
  const parser = new LaunchpadEventsParser()
  await parser.init(idl)
  const sails = parser.sails
  const ev = (name, value) => sails.registry.createType(`(String, String, ${JSON.stringify(sails.services.Launchpad.events[name].type)})`, ['Launchpad', name, value]).toHex()
  const launched = ev('Launched', { token: TOKEN, creator: CREATOR, name: 'Ret', symbol: 'RET', decimals: 12, description: 'd', image: 'ipfs://' + 'a'.repeat(46), v0: 1, t0: 1, curve_supply: 800, pool_tokens: 200, raise_target_vara: 1000, launch_fee_vara: 0, snipe_window_blocks: 0, snipe_max_buy_bps: 0, creator_max_bps: 0 })
  const failed = ev('GraduationFailed', { token: TOKEN, step: 'AddLiquidity', reason: 'pair busy', retryable: true })
  const retry = ev('GraduationRetry', { token: TOKEN, step: 'AddLiquidity' })
  const toReady = ev('GraduationStateChanged', { token: TOKEN, state: 'Ready', step: null })
  const toGraduating = ev('GraduationStateChanged', { token: TOKEN, state: 'Graduating', step: 'AddLiquidity' })
  const toStuck = ev('GraduationStateChanged', { token: TOKEN, state: 'Stuck', step: 'AddLiquidity' })
  assert.deepEqual(parser.getEvent(retry), { type: 'GraduationRetry', token: TOKEN, step: 'AddLiquidity' })
  assert.deepEqual(parser.getEvent(toReady), { type: 'GraduationStateChanged', token: TOKEN, state: 'Ready', step: null })

  const store = new FakeStore()
  const storage = new LocalStorage(store)
  await storage.waitInit()
  const batch = async (fn) => {
    storage.setStore(store)
    const svc = new EntitiesService(storage, new BatchService(store), new DnsService(undefined))
    await svc.init()
    const p = new EventsProcessing(svc, await getMemeFactoryEventsParser(), await getCoinEventsParser(), parser, new LaunchpadHandler(LP))
    await fn((payload, n) => p.handleLaunchpadEvent(payload, info(n, LP)))
    await svc.saveAll()
  }
  const launch = () => store.t(CurveLaunch).get(TOKEN)
  const seen = []
  await silent(async () => {
    await batch(async (route) => { await route(launched, 1); await route(failed, 2) })
    seen.push(`${launch().status}/${launch().failReason}`)
    await batch(async (route) => { await route(retry, 3) })
    seen.push(`${launch().status}/${launch().gradStep}/${launch().failReason}`)
    await batch(async (route) => { await route(toReady, 4) })
    seen.push(launch().status)
    await batch(async (route) => { await route(toGraduating, 5) })
    seen.push(`${launch().status}/${launch().gradStep}`)
    await batch(async (route) => { await route(toStuck, 6) })
    seen.push(launch().status)
  })
  console.log(`RECHECK RCA-11 GraduationFailed -> Retry -> StateChanged(Ready) -> StateChanged(Graduating) -> StateChanged(Stuck): ${seen.join(' -> ')}`)
  assert.deepEqual(seen, [
    `${CurveStatus.FAILED}/pair busy`,
    `${CurveStatus.GRADUATING}/AddLiquidity/null`,
    CurveStatus.READY,
    `${CurveStatus.GRADUATING}/AddLiquidity`,
    CurveStatus.POOL_STUCK,
  ])
})
