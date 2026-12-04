// Hardening regressions against the compiled code with an in-memory Store (node --test, no DB).
import { test } from 'node:test'
import assert from 'node:assert/strict'
process.env.RPC_ENDPOINT ??= 'ws://127.0.0.1:9944'
process.env.FACTORY_PROGRAM ??= '0x' + '01'.repeat(32)
const { config } = await import('../lib/config.js')
const { LocalStorage } = await import('../lib/processing/storage/local.storage.js')
const { EntitiesService } = await import('../lib/processing/entities.service.js')
const { BatchService } = await import('../lib/processing/batch.service.js')
const { LaunchpadHandler } = await import('../lib/processing/launchpad/launchpad.handler.js')
const { TransferredToUsersHandler } = await import('../lib/processing/coin/transferred-to-users.handler.js')
const { MintedHandler } = await import('../lib/processing/coin/minted.handler.js')
const { TransferredHandler } = await import('../lib/processing/coin/transferred.handler.js')
const { BurnedHandler } = await import('../lib/processing/coin/burned.handler.js')
const { MemeCreatedHandler } = await import('../lib/processing/factory/meme-created.handler.js')
const { EventsProcessing, LaunchpadDecodeError } = await import('../lib/processing/events.processing.js')
const { getLaunchpadEventsParser } = await import('../lib/types/launchpad.events.js')
const { getCoinEventsParser, CoinEventType } = await import('../lib/types/coin.events.js')
const { getMemeFactoryEventsParser } = await import('../lib/types/factory.events.js')
const { DnsService } = await import('../lib/dns/dns.service.js')
const { Coin, CurveLaunch, AccountBalance, Factory, Transfer, MemcoinFactoryEvent } = await import('../lib/model/index.js')

const FACTORY = process.env.FACTORY_PROGRAM
const LP = '0x' + 'aa'.repeat(32), TOKEN = '0x' + '11'.repeat(32), PAIR = '0x' + 'bb'.repeat(32)
const A = '0x' + 'a1'.repeat(32), B = '0x' + 'b2'.repeat(32), CREATOR = '0x' + 'c3'.repeat(32)
const NULL = '0x' + '00'.repeat(32)
const addr = (i) => '0x' + i.toString(16).padStart(64, '0')
const T0 = new Date('2026-10-19T12:00:00Z')
const info = (n, source = TOKEN) => ({ blockNumber: n, source, destination: NULL, messageId: '0x' + n.toString(16), txHash: '0x' + n.toString(16), timestamp: new Date(T0.getTime() + n * 1000) })

// Like Postgres: a NUL byte in a text value fails the whole save.
const hasNul = (v) => (typeof v === 'string' ? v.includes('\u0000') : Array.isArray(v) ? v.some(hasNul) : false)

class FakeStore {
  tables = new Map()
  queries = []
  t(cls) { const k = cls.name; if (!this.tables.has(k)) this.tables.set(k, new Map()); return this.tables.get(k) }
  async save(x) {
    for (const e of Array.isArray(x) ? x : [x]) {
      for (const [k, v] of Object.entries(e)) if (hasNul(v)) throw new Error(`invalid byte sequence for encoding "UTF8": 0x00 (${e.constructor.name}.${k})`)
      this.t(e.constructor).set(e.id, Object.assign(Object.create(Object.getPrototypeOf(e)), e))
    }
  }
  match(r, where) {
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && Array.isArray(v.value)) return v.value.includes(r[k]) // In([...])
      if (v && typeof v === 'object') return r[k]?.id === v.id
      return r[k] === v
    })
  }
  copy(r) { return Object.assign(Object.create(Object.getPrototypeOf(r)), r) }
  async findOne(cls, { where }) { this.queries.push(cls.name); const r = [...this.t(cls).values()].find((r) => this.match(r, where)); return r ? this.copy(r) : undefined }
  async find(cls, { where = {} } = {}) { this.queries.push(cls.name); return [...this.t(cls).values()].filter((r) => this.match(r, where)).map((r) => this.copy(r)) }
  async remove(x) { for (const e of Array.isArray(x) ? x : [x]) this.t(e.constructor).delete(e.id) }
}

async function mk(store = new FakeStore()) {
  const storage = new LocalStorage(store)
  await storage.waitInit()
  const state = { store, storage }
  state.batch = async (fn) => {
    storage.setStore(store)
    const svc = new EntitiesService(storage, new BatchService(store), new DnsService(undefined))
    await svc.init()
    await fn(svc)
    await svc.saveAll()
  }
  return state
}
const coinOf = (s) => s.store.findOne(Coin, { where: { id: TOKEN } })
const balanceOf = async (s, a) => (await s.store.findOne(AccountBalance, { where: { address: a, coin: { id: TOKEN } } }))?.balance ?? 0n
const launched = { type: 'Launched', token: TOKEN, creator: CREATOR, name: 'N', symbol: 'S', decimals: 18, description: '', image: '', v0: 10n ** 12n, t0: 10n ** 27n, curveSupply: 800n, poolTokens: 200n, raiseTargetVara: 1000n }
const lp = new LaunchpadHandler(LP)
const toUsers = (svc, n, from, to, amount) => new TransferredToUsersHandler().handle({ type: 'TransferredToUsers', from, to, amount }, info(n), svc)
const silent = async (fn) => {
  const saved = { log: console.log, warn: console.warn, error: console.error }
  const lines = { warn: [], error: [] }
  console.log = () => {}
  console.warn = (...a) => lines.warn.push(a.join(' '))
  console.error = (...a) => lines.error.push(a.join(' '))
  try { await fn(lines) } finally { Object.assign(console, saved) }
  return lines
}

// SCALE: compact-length-prefixed strings, Sails event = service name + event name + body
const str = (v) => { const b = Buffer.from(v); assert.ok(b.length < 64); return Buffer.concat([Buffer.from([b.length << 2]), b]) }
const bytes32 = (hex) => Buffer.from(hex.slice(2), 'hex')
const u = (v, n) => { const b = Buffer.alloc(n); let x = BigInt(v); for (let i = 0; i < n; i++) { b[i] = Number(x & 0xffn); x >>= 8n } return b }
const hex = (b) => '0x' + b.toString('hex')
const launchedPayload = (name, description) => hex(Buffer.concat([
  str('Launchpad'), str('Launched'), bytes32(TOKEN), bytes32(CREATOR), str(name), str('SYM'), Buffer.from([18]), str(description), str('ipfs://x'),
  u(10n ** 12n, 32), u(10n ** 27n, 32), u(800, 32), u(200, 32), u(1000, 16), u(100, 2), u(50, 2), Buffer.alloc(32, 7),
  // since C-03: vft_code_id, addrs { rivr_factory, wvara, lp_dead, treasury }, graduation fee, creator share, timeout
  Buffer.alloc(32, 8), Buffer.alloc(32, 9), Buffer.alloc(32, 10), Buffer.alloc(32, 11), Buffer.alloc(32, 12), u(5n * 10n ** 12n, 16), u(5000, 2), u(14400, 4),
  // since M-05 / M-09: launch fee, anti-snipe window, snipe cap, creator cap
  u(10n ** 12n, 16), u(20, 4), u(100, 2), u(1000, 2),
]))

test('a NUL byte in launched token metadata is stripped before it reaches Postgres', async () => {
  const s = await mk()
  const parser = await getLaunchpadEventsParser()
  await silent(async () => {
    await s.batch(async (svc) => {
      const p = new EventsProcessing(svc, undefined, undefined, parser, lp)
      const event = await p.handleLaunchpadEvent(launchedPayload('Do\u0000ge‮', 'a\u0000b\nc'), info(1, LP))
      assert.equal(event.name, 'Doge')
      assert.equal(p.logSummary(1, 1), 0)
    })
  })
  const c = await coinOf(s)
  assert.equal(c.name, 'Doge')
  assert.equal(c.description, 'ab c')
  const [row] = [...s.store.t(MemcoinFactoryEvent).values()]
  assert.equal(JSON.parse(row.raw).name, 'Doge')
})

test('a graduation the pair left stuck (LaunchState::Stuck) is POOL_STUCK, then ABORTED by Unwind; a retryable failure stays FAILED', async () => {
  const parser = await getLaunchpadEventsParser()
  const failed = (retryable) => hex(Buffer.concat([str('Launchpad'), str('GraduationFailed'), bytes32(TOKEN), Buffer.from([4]), str("the pair kept the pool's wVARA without minting liquidity"), Buffer.from([retryable ? 1 : 0])]))
  const unwound = hex(Buffer.concat([str('Launchpad'), str('Unwound'), bytes32(TOKEN), u(7n, 16)]))
  const statusAfter = async (payloads) => {
    const s = await mk()
    await silent(() => s.batch(async (svc) => {
      const p = new EventsProcessing(svc, undefined, undefined, parser, lp)
      await p.handleLaunchpadEvent(launchedPayload('N', 'd'), info(1, LP))
      for (const [i, payload] of payloads.entries()) assert.ok(await p.handleLaunchpadEvent(payload, info(2 + i, LP)))
    }))
    return s.store.findOne(CurveLaunch, { where: { id: TOKEN } })
  }
  const stuck = await statusAfter([failed(false)])
  assert.deepEqual([stuck.status, stuck.gradStep, stuck.failReason], ['POOL_STUCK', 'AddLiquidity', "the pair kept the pool's wVARA without minting liquidity"])
  assert.equal((await statusAfter([failed(false), unwound])).status, 'ABORTED')
  assert.equal((await statusAfter([failed(true)])).status, 'FAILED')
})

test('handlers sanitize even an event that did not come through the parser', async () => {
  const s = await mk()
  await silent(() => s.batch(async (svc) => {
    await lp.handle({ ...launched, name: 'x\u0000'.repeat(200), symbol: 'S\u0000YM', description: 'd'.repeat(9000), image: 'i'.repeat(9000) }, info(1, LP), svc)
    await lp.handle({ type: 'GraduationFailed', token: TOKEN, step: 'AddLiquidity', reason: 'r\u0000'.repeat(5000), retryable: true }, info(2, LP), svc)
    await new MemeCreatedHandler().handle({ type: 'MemeCreated', address: PAIR, memeId: '7', config: { name: 'M\u0000', symbol: 'M', decimals: 12, description: 'x\u0007', initialSupply: 5n, maxSupply: 5n, admin: A, initialCapacity: 5n, image: 'ipfs://u\u0000', twitter: null, telegram: 'https://t.me/t‮', discord: undefined, website: 'https://w/' + 'w'.repeat(999), tokenomics: 'javascript:alert(1)' } }, info(3, FACTORY), svc)
  }))
  const c = await coinOf(s)
  // an over-long link is dropped, not cut into another link
  assert.equal(c.name.length, 64); assert.equal(c.symbol, 'SYM'); assert.equal(c.description.length, 500); assert.equal(c.image, '')
  const l = await s.store.findOne(CurveLaunch, { where: { id: TOKEN } })
  assert.equal(l.failReason.length, 500); assert.equal(l.status, 'FAILED')
  const m = await s.store.findOne(Coin, { where: { id: PAIR } })
  assert.deepEqual([m.name, m.description, m.image, m.twitter, m.telegram, m.discord, m.website, m.tokenomics], ['M', 'x', 'ipfs://u', null, 'https://t.me/t', null, null, null])
})

test('graduation: the new step names are stored as they come; removed and unknown events are ignored', async () => {
  const s = await mk()
  const parser = await getLaunchpadEventsParser()
  const steps = ['WrapVara', 'FindOrCreatePair', 'ApproveToken', 'ApproveWvara', 'AddLiquidity', 'BurnLp', 'UnlockTransfers', 'RevokeMinter', 'RevokeBurner', 'RevokeAdmin', 'Settle', 'Done']
  const lines = await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, undefined, undefined, parser, lp)
    await lp.handle(launched, info(1, LP), svc)
    for (const [i, step] of steps.entries()) {
      // unit enum variant = its index in the IDL
      const event = await p.handleLaunchpadEvent(hex(Buffer.concat([str('Launchpad'), str('GraduationStep'), bytes32(TOKEN), Buffer.from([i])])), info(2 + i, LP))
      assert.equal(event?.step, step)
      assert.equal((await svc.getCurveLaunch(TOKEN)).gradStep, step)
    }
    // an event the contract no longer has, one it does not have yet, another service, and bytes that are no Sails event
    for (const payload of [
      hex(Buffer.concat([str('Launchpad'), str('ImbalancedListing'), bytes32(TOKEN), bytes32(PAIR), u(1, 32), u(2, 32)])),
      hex(Buffer.concat([str('Launchpad'), str('Mystery'), Buffer.alloc(8)])),
      hex(Buffer.concat([str('Other'), str('Launched'), Buffer.alloc(8)])),
      '0x01', '0x00', '0xff'.padEnd(20, 'f'),
    ]) assert.equal(await p.handleLaunchpadEvent(payload, info(50, LP)), null)
    assert.equal(p.logSummary(1, 50), 0)
  }))
  assert.equal(lines.error.length, 0)
  assert.match(lines.warn.at(-1), /blocks 1-50: 6 unknown event\(s\) ignored \(launchpad 6\)/)
})

test('the launchpad admin events (C-03, P2C-13, H-03) decode without a token, go to the event log, and change no launch', async () => {
  const s = await mk()
  const parser = await getLaunchpadEventsParser()
  const lines = await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, undefined, undefined, parser, lp)
    const launchedEvent = await p.handleLaunchpadEvent(launchedPayload('N', 'd'), info(1, LP))
    assert.equal(launchedEvent?.type, 'Launched')
    assert.equal(launchedEvent.raiseTargetVara, 1000n)
    const decoded = []
    for (const payload of [
      hex(Buffer.concat([str('Launchpad'), str('AdminNominated'), Buffer.from([1]), bytes32(A)])),
      hex(Buffer.concat([str('Launchpad'), str('AdminNominated'), Buffer.from([0])])),
      hex(Buffer.concat([str('Launchpad'), str('AdminAccepted'), bytes32(A)])),
      hex(Buffer.concat([str('Launchpad'), str('BuysPausedSet'), Buffer.from([1])])),
    ]) decoded.push(await p.handleLaunchpadEvent(payload, info(2, LP)))
    assert.deepEqual(decoded, [
      { type: 'AdminNominated', admin: A },
      { type: 'AdminNominated', admin: null },
      { type: 'AdminAccepted', admin: A },
      { type: 'BuysPausedSet', paused: true },
    ])
    assert.equal(p.logSummary(1, 2), 0)
  }))
  assert.equal(lines.error.length, 0)
  assert.equal(lines.warn.length, 0)
  assert.equal((await coinOf(s)).name, 'N')
  const types = [...s.store.t(MemcoinFactoryEvent).values()].map((e) => e.type)
  assert.deepEqual(types.sort(), ['AdminAccepted', 'AdminNominated', 'AdminNominated', 'BuysPausedSet', 'Launched'])
})

test('a launchpad event the IDL names but cannot decode is fatal', async () => {
  const s = await mk()
  const parser = await getLaunchpadEventsParser()
  // GraduationStep with a step index the IDL does not have: IDL drift
  const drifted = hex(Buffer.concat([str('Launchpad'), str('GraduationStep'), bytes32(TOKEN), Buffer.from([200])]))
  await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, undefined, undefined, parser, lp)
    await assert.rejects(p.handleLaunchpadEvent(drifted, info(9, LP)), (e) => e instanceof LaunchpadDecodeError && /9-0x9: cannot decode a launchpad event/.test(e.message))
  }))
})

test('handler errors stay isolated, are counted, and the batch says so at error level', async () => {
  const s = await mk()
  const parser = await getLaunchpadEventsParser()
  const coinParser = await getCoinEventsParser()
  const boom = { handle: async () => { throw new Error('boom') } }
  const lines = await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, undefined, coinParser, parser, boom)
    assert.equal(await p.handleLaunchpadEvent(launchedPayload('N', ''), info(1, LP)), null)
    assert.equal(await p.handleLaunchpadEvent(launchedPayload('N', ''), info(2, LP)), null)
    // a curve token event coin.idl does not know (TransfersUnlocked) is recorded: not an error, not unknown (P3-14)
    assert.deepEqual(await p.handleCoinEvent(hex(Buffer.concat([str('Vft'), str('TransfersUnlocked')])), info(3)), { type: 'TransfersUnlocked' })
    assert.equal(await p.handleCoinEvent(hex(Buffer.concat([str('Nope'), str('Transfer')])), info(3)), null)
    assert.equal(p.logSummary(1, 3), 2)
    assert.equal(p.logSummary(4, 4), 0) // counters are per batch
  }))
  assert.equal(lines.error.filter((l) => /DROPPED/.test(l)).length, 1)
  assert.match(lines.error.at(-1), /blocks 1-3: 2 event\(s\) DROPPED after a handler error \(launchpad 2\)/)
  assert.match(lines.warn.at(-1), /1 unknown event\(s\) ignored \(coin 1\)/)
})

test('TransferredToUsers: duplicates folded, zero address and self skipped, one balance query', async () => {
  const s = await mk()
  await silent(async () => {
    await s.batch(async (svc) => { await lp.handle(launched, info(1, LP), svc) })
    await s.batch(async (svc) => { await toUsers(svc, 2, LP, [A], 10n) }) // A is stored
    s.store.queries.length = 0
    await s.batch(async (svc) => { await toUsers(svc, 3, LP, [A, B, A, NULL, LP, A, PAIR], 5n) })
  })
  assert.equal(s.store.queries.filter((q) => q === 'AccountBalance').length, 2) // the sender + one batched read
  assert.equal(await balanceOf(s, A), 25n)
  assert.equal(await balanceOf(s, B), 5n)
  assert.equal(await balanceOf(s, PAIR), 5n)
  assert.equal(await balanceOf(s, NULL), 0n)
  assert.equal(await balanceOf(s, LP), 1000n - 10n - 7n * 5n) // the sender pays for every entry
  const rows = [...s.store.t(Transfer).values()].filter((t) => t.blockNumber === 3)
  assert.deepEqual(rows.map((t) => [t.to, t.amount]).sort(), [[A, 15n], [B, 5n], [PAIR, 5n]].sort())
  assert.equal((await coinOf(s)).holders, 3) // A, B, PAIR; the launchpad is excluded
})

test('TransferredToUsers: every recipient is indexed, past 500 and with repeats (M-23, P4B-01)', async () => {
  const s = await mk()
  // The audit's shape: 500 throw-away addresses first, then the wallet to hide, listed 9 500 times.
  const dust = Array.from({ length: 500 }, (_, i) => addr(0x1000 + i))
  const WHALE = addr(0xfeed)
  const value = 2n
  const to = [...dust, ...Array(9500).fill(WHALE)]
  const lines = await silent(async () => {
    await s.batch(async (svc) => { await lp.handle({ ...launched, curveSupply: 800_000n, poolTokens: 200_000n }, info(1, LP), svc) })
    s.store.queries.length = 0
    await s.batch(async (svc) => { await toUsers(svc, 2, LP, to, value) })
  })
  // Balances are still read in bounded chunks: the sender plus one query per 1 000 recipients.
  assert.equal(s.store.queries.filter((q) => q === 'AccountBalance').length, 2)
  assert.equal(lines.error.length, 0)
  assert.equal(await balanceOf(s, WHALE), 9500n * value)
  for (const d of [dust[0], dust[250], dust[499]]) assert.equal(await balanceOf(s, d), value)
  assert.equal(await balanceOf(s, LP), 1_000_000n - 10_000n * value)
  // Nothing is created or lost: the indexed balances add up to the supply.
  const total = [...s.store.t(AccountBalance).values()].reduce((sum, b) => sum + b.balance, 0n)
  assert.equal(total, 1_000_000n)
  const rows = [...s.store.t(Transfer).values()].filter((t) => t.blockNumber === 2)
  assert.equal(rows.length, 501) // one row per distinct recipient, repeats folded
  assert.equal(rows.find((t) => t.to === WHALE).amount, 9500n * value)
  assert.equal((await coinOf(s)).holders, 501) // the launchpad is excluded

  // When the hidden wallet moves its tokens later, its row never goes negative.
  await silent(() => s.batch(async (svc) => { await new TransferredHandler().handle({ type: 'Transferred', from: WHALE, to: A, amount: 9000n * value }, info(3), svc) }))
  assert.equal(await balanceOf(s, WHALE), 500n * value)
  assert.equal(await balanceOf(s, A), 9000n * value)
})

test('TransferredToUsers: more than 1 000 distinct recipients are read in chunks and all indexed', async () => {
  const s = await mk()
  const many = Array.from({ length: 2500 }, (_, i) => addr(0x1000 + i))
  await silent(async () => {
    await s.batch(async (svc) => { await lp.handle({ ...launched, curveSupply: 800_000n, poolTokens: 200_000n }, info(1, LP), svc) })
    s.store.queries.length = 0
    await s.batch(async (svc) => { await toUsers(svc, 2, LP, [...many, many[0], many[2499]], 1n) })
  })
  assert.equal(s.store.queries.filter((q) => q === 'AccountBalance').length, 1 + 3) // sender + ceil(2500 / 1000)
  assert.equal([...s.store.t(Transfer).values()].length, 2500)
  assert.equal(s.store.t(AccountBalance).size, 2500 + 1)
  assert.equal(await balanceOf(s, many[0]), 2n)
  assert.equal(await balanceOf(s, many[2499]), 2n)
  assert.equal(await balanceOf(s, many[1234]), 1n)
  assert.equal(await balanceOf(s, LP), 1_000_000n - 2502n)
  assert.equal((await coinOf(s)).holders, 2500)
})

test('holders: excluded addresses never count in Minted, Burned and TransferredToUsers', async () => {
  const s = await mk()
  await silent(() => s.batch(async (svc) => {
    await lp.handle(launched, info(1, LP), svc)
    await lp.handle({ type: 'Graduated', token: TOKEN, pair: PAIR, wvaraInPool: 1n, tokensInPool: 1n, lpBurned: 1n, rolesRenounced: false }, info(2, LP), svc)
    await new MintedHandler().handle({ type: 'Minted', to: PAIR, amount: 10n }, info(3), svc)
    await new MintedHandler().handle({ type: 'Minted', to: A, amount: 10n }, info(3), svc)
    await toUsers(svc, 4, A, [PAIR, B], 5n) // A is emptied, B is new, PAIR is excluded
    await new BurnedHandler().handle({ type: 'Burned', from: PAIR, amount: 15n }, info(5), svc) // PAIR to zero: not a holder leaving
    await toUsers(svc, 6, LP, [PAIR], 1000n) // the excluded launchpad is emptied
  }))
  assert.equal((await coinOf(s)).holders, 1) // only B
  assert.equal(await balanceOf(s, A), 0n)
  assert.equal(await balanceOf(s, B), 5n)
})

test('a Classic coin created and minted in one batch counts the mint (P4B-12)', async () => {
  const s = await mk()
  const coinParser = await getCoinEventsParser()
  const created = { type: 'MemeCreated', address: TOKEN, memeId: '9', config: { name: 'M', symbol: 'M', decimals: 12, description: '', initialSupply: 100n, maxSupply: 1000n, admin: A, initialCapacity: 100n, image: 'ipfs://x', twitter: null, telegram: null, discord: null, website: null, tokenomics: null } }
  // Vft/Minted { to: B, value: 50 }
  const minted = hex(Buffer.concat([str('Vft'), str('Minted'), bytes32(B), u(50, 32)]))
  const lines = await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, undefined, coinParser)
    await new MemeCreatedHandler().handle(created, info(1, FACTORY), svc)
    assert.equal((await p.handleCoinEvent(minted, info(2)))?.type, 'Minted')
    assert.equal(p.logSummary(1, 2), 0)
  }))
  assert.equal(lines.error.length, 0)
  const c = await coinOf(s)
  assert.equal(c.minted, 50n)
  assert.equal(c.circulatingSupply, 150n)
  assert.equal(c.holders, 2)
  assert.equal(await balanceOf(s, B), 50n)
})

test('events from programs that are not coins cost no coin query; known, new and removed coins resolve (P4B-06)', async () => {
  const s = await mk()
  await silent(() => s.batch(async (svc) => { await lp.handle(launched, info(1, LP), svc) }))
  const NEW = addr(0xabc), SPAM = addr(0x5ba5)
  s.store.queries.length = 0
  await silent(() => s.batch(async (svc) => {
    // what main.ts does for every UserMessageSent to the zero address
    for (let i = 0; i < 5000; i++) assert.equal(await s.storage.getCoin(i % 2 ? SPAM : addr(0x9000 + i)), undefined)
    assert.equal(s.store.queries.filter((q) => q === 'Coin').length, 0)
    assert.equal((await s.storage.getCoin(TOKEN))?.id, TOKEN) // known from an earlier batch: one query
    await new MemeCreatedHandler().handle({ type: 'MemeCreated', address: NEW, memeId: '5', config: { name: 'N', symbol: 'N', decimals: 0, description: '', initialSupply: 1n, maxSupply: 1n, admin: A, initialCapacity: 1n, image: 'ipfs://x', twitter: null, telegram: null, discord: null, website: null, tokenomics: null } }, info(2, FACTORY), svc)
    assert.equal((await s.storage.getCoin(NEW))?.id, NEW) // created in this batch
  }))
  assert.equal(s.store.queries.filter((q) => q === 'Coin').length, 1) // TOKEN only; NEW was never stored
  await silent(() => s.batch(async (svc) => {
    const coin = await svc.getCoin(NEW)
    await svc.removeCoin(coin)
    assert.equal(await s.storage.getCoin(NEW), undefined) // removed in this batch: its row is still stored
  }))
})

const optStr = (v) => (v === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), str(v)]))
const classic = (address, memeId) => ({ type: 'MemeCreated', address, memeId, config: { name: 'C', symbol: 'C', decimals: 12, description: 'old', initialSupply: 100n, maxSupply: 100n, admin: A, initialCapacity: 100n, image: 'ipfs://old', twitter: 'https://x.com/old', telegram: null, discord: null, website: null, tokenomics: null } })

test('metadata changes and Killed from the token are indexed (P4B-16)', async () => {
  const s = await mk()
  const coinParser = await getCoinEventsParser()
  const lines = await silent(async () => {
    await s.batch(async (svc) => { await new MemeCreatedHandler().handle(classic(TOKEN, '1'), info(1, FACTORY), svc) })
    await s.batch(async (svc) => {
      const p = new EventsProcessing(svc, undefined, coinParser)
      for (const payload of [
        hex(Buffer.concat([str('Vft'), str('DescriptionChanged'), str('new\u200B text\u0000')])),
        hex(Buffer.concat([str('Vft'), str('ImageLinkChanged'), str('ipfs://new')])),
      ]) assert.ok(await p.handleCoinEvent(payload, info(2)))
      assert.equal(p.logSummary(2, 2), 0)
    })
  })
  assert.equal(lines.error.length, 0)
  let c = await coinOf(s)
  assert.deepEqual([c.description, c.image, c.twitter], ['new text', 'ipfs://new', 'https://x.com/old'])

  await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, undefined, coinParser)
    // ExternalLinks { image, website, telegram, twitter, discord, tokenomics }
    await p.handleCoinEvent(hex(Buffer.concat([str('Vft'), str('ExternalLinksChanged'), str('https://img.example/a.png'), optStr('https://site.example'), optStr(null), optStr('javascript:alert(1)'), optStr('https://discord.gg/x'), optStr(null)])), info(3))
  }))
  c = await coinOf(s)
  assert.deepEqual([c.image, c.website, c.telegram, c.twitter, c.discord, c.tokenomics], ['https://img.example/a.png', 'https://site.example', null, null, 'https://discord.gg/x', null])

  // a refused image link replaces the old one with nothing rather than keeping a stale image
  await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, undefined, coinParser)
    await p.handleCoinEvent(hex(Buffer.concat([str('Vft'), str('ImageLinkChanged'), str('data:text/html,x')])), info(4))
    await p.handleCoinEvent(hex(Buffer.concat([str('Vft'), str('Killed'), bytes32(B)])), info(5))
  }))
  c = await coinOf(s)
  assert.equal(c.image, '')
  assert.equal(c.killedInheritor, B)
  assert.equal(c.killedAt.getTime(), info(5).timestamp.getTime())
  assert.equal(await balanceOf(s, A), 100n) // history and balances stay
})

test('MemeRemoved from the factory removes the coin, also one created in the same batch (P4B-16)', async () => {
  const s = await mk()
  const factoryParser = await getMemeFactoryEventsParser()
  const removed = (id) => hex(Buffer.concat([str('MemeFactory'), str('MemeRemoved'), bytes32(A), u(id, 8)]))
  const OTHER = addr(0x77)
  await silent(() => s.batch(async (svc) => {
    await new MemeCreatedHandler().handle(classic(TOKEN, '1'), info(1, FACTORY), svc)
    await new MemeCreatedHandler().handle(classic(OTHER, '2'), info(1, FACTORY), svc)
    await toUsers(svc, 1, A, [B], 10n)
  }))
  assert.equal(s.store.t(Transfer).size, 1)
  const lines = await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, factoryParser, undefined)
    assert.equal((await p.handleFactoryEvent(removed(1), info(2, FACTORY)))?.type, 'MemeRemoved')
    // the coin is gone for the rest of the batch already
    assert.equal(await svc.getCoin(TOKEN), undefined)
    assert.equal(p.logSummary(2, 2), 0)
  }))
  assert.equal(lines.error.length, 0)
  assert.equal(await coinOf(s), undefined)
  assert.equal(s.store.t(Transfer).size, 0)
  assert.equal([...s.store.t(AccountBalance).values()].filter((b) => b.coin.id === TOKEN).length, 0)
  assert.ok(await s.store.findOne(Coin, { where: { id: OTHER } }))

  const NEW = addr(0x88)
  await silent(() => s.batch(async (svc) => {
    const p = new EventsProcessing(svc, factoryParser, undefined)
    await new MemeCreatedHandler().handle(classic(NEW, '3'), info(3, FACTORY), svc)
    await p.handleFactoryEvent(removed(3), info(3, FACTORY))
  }))
  assert.equal(await s.store.findOne(Coin, { where: { id: NEW } }), undefined)
})

test('every event of coin.idl is applied or knowingly ignored; no dead admin handlers (P4B-16)', async () => {
  const coinParser = await getCoinEventsParser()
  const declared = Object.keys(coinParser.sails.services.Vft.events).sort()
  const ignored = ['Approval'] // allowances are not indexed
  const applied = { Transfer: 'Transferred' }
  for (const name of declared) {
    if (ignored.includes(name)) continue
    assert.ok(Object.values(CoinEventType).includes(applied[name] ?? name), `${name} is neither applied nor ignored`)
  }
  assert.equal('AdminAdded' in CoinEventType, false)
  assert.equal('AdminRemoved' in CoinEventType, false)
})

test('launchpad id: recorded on first run, kept, and a change refuses to start', async () => {
  const saved = config.launchpadProgram
  const start = async (store, launchpad) => { config.launchpadProgram = launchpad; const st = new LocalStorage(store); await st.waitInit(); return st }
  try {
    await silent(async (lines) => {
      const store = new FakeStore()
      // a database that never had a launchpad records nothing
      assert.equal((await start(store, undefined)).getFactory().launchpadProgram, undefined)
      // the first id is recorded (with a warning, the database already has blocks)
      assert.equal((await start(store, LP)).getFactory().launchpadProgram, LP)
      assert.match(lines.warn.join('\n'), /launchpad events before the current block are not indexed/)
      assert.equal((await store.findOne(Factory, { where: {} })).launchpadProgram, LP)
      assert.equal((await store.findOne(Factory, { where: {} })).id, FACTORY)
      // the same id starts
      await start(store, LP)
      // another id, or none, does not
      await assert.rejects(start(store, PAIR), /LAUNCHPAD_PROGRAM changed: this database was indexed with 0xaa.*now it is 0xbb/)
      await assert.rejects(start(store, undefined), /LAUNCHPAD_PROGRAM changed.*now it is not set/)
      assert.equal((await store.findOne(Factory, { where: {} })).launchpadProgram, LP)
      // a fresh database records without the warning
      lines.warn.length = 0
      assert.equal((await start(new FakeStore(), LP)).getFactory().launchpadProgram, LP)
      assert.equal(lines.warn.length, 0)
    })
  } finally { config.launchpadProgram = saved }
})

// Runs fn with config fields replaced, as a process started with that environment would see them.
async function withConfig(patch, fn) {
  const saved = Object.fromEntries(Object.keys(patch).map((k) => [k, config[k]]))
  Object.assign(config, patch)
  try { return await fn() } finally { Object.assign(config, saved) }
}
const OLD = '0x' + '0d'.repeat(32), LIVE = '0x' + '72'.repeat(32), EVIL = '0x' + 'ee'.repeat(32)
const factoryRow = (id, address) => { const store = new FakeStore(); store.save(new Factory({ id, address, meta: '', coinMeta: '' })); return store }
const started = async (store, dns = { enabled: false }) => {
  const storage = new LocalStorage(store)
  await storage.waitInit()
  const svc = new EntitiesService(storage, new BatchService(store), dns)
  await svc.init()
  await svc.saveAll()
  return svc
}

test('FACTORY_PROGRAM: DNS is never asked; a recorded factory it does not list refuses to start (P4B-04)', async () => {
  const dns = { enabled: true, getAddressByName: async () => { throw new Error('DNS must not be asked') } }
  // Production today: id = the first FACTORY_PROGRAM, address = the live factory an older version took from DNS.
  await silent(async (lines) => {
    await withConfig({ factoryProgram: OLD, factoryPrograms: [OLD], retiredFactoryPrograms: [] }, async () => {
      await assert.rejects(started(factoryRow(OLD, LIVE), dns), new RegExp(`indexed factory ${LIVE}, which FACTORY_PROGRAM \\(${OLD}\\) does not list.*FACTORY_PROGRAM=${OLD},${LIVE}.*FACTORY_PROGRAM_RETIRED=${LIVE}`))
      assert.match(lines.error.join('\n'), /would no\s+longer be indexed/)
    })
    await withConfig({ factoryProgram: LIVE, factoryPrograms: [LIVE], retiredFactoryPrograms: [] }, async () => {
      await assert.rejects(started(factoryRow(OLD, LIVE), dns), new RegExp(`indexed factory ${OLD}, which`))
    })
    // Both listed: both are indexed and the row is left alone.
    await withConfig({ factoryProgram: OLD, factoryPrograms: [OLD, LIVE], retiredFactoryPrograms: [] }, async () => {
      const store = factoryRow(OLD, LIVE)
      const svc = await started(store, dns)
      assert.deepEqual([svc.isFactory(OLD), svc.isFactory(LIVE), svc.isFactory(EVIL)], [true, true, false])
      assert.equal((await store.findOne(Factory, { where: {} })).address, LIVE)
    })
    // Dropped on purpose: the address is put back to the listed factory.
    await withConfig({ factoryProgram: OLD, factoryPrograms: [OLD], retiredFactoryPrograms: [LIVE] }, async () => {
      const store = factoryRow(OLD, LIVE)
      const svc = await started(store, dns)
      assert.deepEqual([svc.isFactory(OLD), svc.isFactory(LIVE)], [true, false])
      assert.equal((await store.findOne(Factory, { where: {} })).address, OLD)
    })
  })
})

test('DNS mode: the first factory is pinned; a later, different DNS answer is refused (P4B-03)', async () => {
  let answer = LIVE
  const dns = { enabled: true, getAddressByName: async () => answer }
  await withConfig({ factoryProgram: undefined, factoryPrograms: [], retiredFactoryPrograms: [], dnsApiUrl: 'https://dns.example' }, async () => {
    const lines = await silent(async () => {
      // a new database learns the factory once
      const store = new FakeStore()
      const storage = new LocalStorage(store, async () => answer)
      await storage.waitInit()
      assert.equal((await store.findOne(Factory, { where: {} })).address, LIVE)
      // then DNS answers something else, on every batch
      answer = EVIL
      for (let i = 0; i < 3; i++) {
        storage.setStore(store)
        const svc = new EntitiesService(storage, new BatchService(store), dns)
        await svc.init()
        await svc.saveAll()
        assert.deepEqual([svc.isFactory(LIVE), svc.isFactory(EVIL)], [true, false])
      }
      assert.equal((await store.findOne(Factory, { where: {} })).address, LIVE)
    })
    const refused = lines.error.filter((l) => l.includes(`DNS names factory ${EVIL}`))
    assert.equal(refused.length, 1) // reported once, not per batch
  })
})

test('DNS: disabled without a URL; an outage neither throws out of the refresh nor is retried per batch', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  try {
    globalThis.fetch = async () => { calls += 1; throw new Error('network down') }
    const off = new DnsService(undefined)
    assert.equal(off.enabled, false)
    assert.equal(await off.getAddressByName('tokenator.club'), undefined)
    assert.equal(calls, 0)

    const dns = new DnsService('https://dns.example')
    await silent(async () => {
      await dns.fetchContractAddress() // what the interval calls: must not reject
      assert.equal(calls, 1)
      await assert.rejects(dns.getAddressByName('tokenator.club'), /network down/)
      assert.equal(await dns.getAddressByName('tokenator.club'), undefined) // cooling down
      assert.equal(calls, 2)
    })

    // every fetch carries a timeout signal; a bad address is rejected, a good one lower-cased
    let signal
    globalThis.fetch = async (_url, init) => { signal = init?.signal; return { ok: true, status: 200, json: async () => ({ address: 'javascript:alert(1)' }) } }
    await assert.rejects(new DnsService('https://dns.example').getAddressByName('x'), /Address not found/)
    assert.ok(signal instanceof AbortSignal)
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ address: '0x' + 'AB'.repeat(32) }) })
    assert.equal(await new DnsService('https://dns.example').getAddressByName('x'), '0x' + 'ab'.repeat(32))
    globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({}) })
    await assert.rejects(new DnsService('https://dns.example').getAddressByName('x'), /HTTP 502/)
  } finally { globalThis.fetch = realFetch }
})
