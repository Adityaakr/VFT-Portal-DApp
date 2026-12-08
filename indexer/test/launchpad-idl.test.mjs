// The launchpad and curve-token IDL of 2026-12-04 (commit 8167fd1): launch terms (M-05, M-09),
// deferred LP burn (P3-04), timelocked admin changes (H-03) and the curve token's Initialized
// and role events (P3-14). Payloads are real SCALE, encoded by sails-js from the IDL files;
// an in-memory Store stands in for Postgres.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
process.env.RPC_ENDPOINT ??= 'ws://127.0.0.1:9944'
process.env.FACTORY_PROGRAM ??= '0x' + '01'.repeat(32)
const require = createRequire(import.meta.url)
const { Sails } = require('sails-js')
const { SailsIdlParser } = require('sails-js-parser')
const { LocalStorage } = await import('../lib/processing/storage/local.storage.js')
const { EntitiesService } = await import('../lib/processing/entities.service.js')
const { BatchService } = await import('../lib/processing/batch.service.js')
const { LaunchpadHandler, ADMIN_GRACE_BLOCKS, bpsOf } = await import('../lib/processing/launchpad/launchpad.handler.js')
const { EventsProcessing, LaunchpadDecodeError } = await import('../lib/processing/events.processing.js')
const { getLaunchpadEventsParser } = await import('../lib/types/launchpad.events.js')
const { getCoinEventsParser, CURVE_TOKEN_EVENTS_IDL } = await import('../lib/types/coin.events.js')
const { DnsService } = await import('../lib/dns/dns.service.js')
const { Coin, CurveLaunch, AccountBalance, AdminChange, MemcoinFactoryEvent } = await import('../lib/model/index.js')

const LP = '0x' + 'aa'.repeat(32), TOKEN = '0x' + '11'.repeat(32), PAIR = '0x' + 'bb'.repeat(32)
const A = '0x' + 'a1'.repeat(32), B = '0x' + 'b2'.repeat(32), CREATOR = '0x' + 'c3'.repeat(32)
const NULL = '0x' + '00'.repeat(32)
const T0 = new Date('2026-12-04T12:00:00Z')
const info = (n, source = LP) => ({ blockNumber: n, source, destination: NULL, messageId: '0x' + n.toString(16), txHash: '0x' + n.toString(16), timestamp: new Date(T0.getTime() + n * 3000) })

// ---------------------------------------------------------------- SCALE from the IDL files
const root = new URL('..', import.meta.url)
const repo = new URL('../..', import.meta.url)
const sailsOf = async (idl) => { const s = new Sails(await SailsIdlParser.new()); s.parseIdl(idl); return s }
const launchpadSails = await sailsOf(readFileSync(new URL('assets/launchpad.idl', root), 'utf8'))
const VFT_IDL = new URL('contracts/launchpad/idl/tokenator_vft.idl', repo)
// The curve token's own IDL when the repository is there; the fragment the parser uses otherwise.
const tokenSails = await sailsOf(existsSync(VFT_IDL) ? readFileSync(VFT_IDL, 'utf8') : CURVE_TOKEN_EVENTS_IDL)
const typeString = (t) => (typeof t === 'string' ? t : JSON.stringify(t))
const encode = (sails, service, name, value) =>
  sails.registry.createType(`(String, String, ${typeString(sails.services[service].events[name].type)})`, [service, name, value ?? null]).toHex()
const lpEvent = (name, value) => encode(launchpadSails, 'Launchpad', name, value)
const vftEvent = (name, value) => encode(tokenSails, 'Vft', name, value)

const CURVE_SUPPLY = 800_000_000n * 10n ** 18n + 7n // not a multiple of 10 000: bps_of rounds down
const POOL_TOKENS = 200_000_000n * 10n ** 18n
const launchedValue = (over = {}) => ({
  token: TOKEN, creator: CREATOR, name: 'Curve', symbol: 'CRV', decimals: 18, description: 'd', image: 'ipfs://x',
  v0: 10n ** 12n, t0: 10n ** 27n, curve_supply: CURVE_SUPPLY, pool_tokens: POOL_TOKENS, raise_target_vara: 10n ** 16n,
  fee_bps: 100, creator_fee_bps: 50, terms_hash: '0x' + '07'.repeat(32), vft_code_id: '0x' + '08'.repeat(32),
  addrs: { rivr_factory: '0x' + '09'.repeat(32), wvara: '0x' + '0a'.repeat(32), lp_dead: '0x' + '0b'.repeat(32), treasury: '0x' + '0c'.repeat(32) },
  graduation_fee_vara: 5n * 10n ** 12n, graduation_creator_share_bps: 5000, graduation_timeout_blocks: 14400,
  launch_fee_vara: 10n ** 12n, snipe_window_blocks: 20, snipe_max_buy_bps: 100, creator_max_bps: 1000,
  ...over,
})
const GAS = { gas_for_vft_init: 10_000_000_000n, gas_for_token_ops: 5_000_000_000n, gas_for_reply_deposit: 1_000_000_000n, reply_timeout: 100, gas_for_create_pair: 2n ** 63n, gas_for_add_liquidity: 30_000_000_000n }
const CONFIG = {
  vft_code_id: '0x' + '08'.repeat(32), addrs: launchedValue().addrs, raise_target_vara: 10n ** 16n, graduation_fee_vara: 5n * 10n ** 12n,
  pair_creation_fee_vara: 10n ** 12n, total_supply: 10n ** 27n, curve_supply: CURVE_SUPPLY, token_decimals: 18, fee_bps: 100, creator_fee_bps: 50,
  min_trade_vara: 10n ** 11n, min_free_balance: 10n ** 14n, graduation_timeout_blocks: 14400, launch_cooldown_blocks: 600,
  graduation_creator_share_bps: 5000, max_launches_per_day: 100, launch_fee_vara: 10n ** 12n, snipe_window_blocks: 20,
  snipe_max_buy_bps: 100, creator_max_bps: 1000, gas: GAS,
  graduation: { listing_deadline_blocks: 201_600, stuck_timeout_blocks: 201_600, pair_settle_blocks: 313 },
}
// Every AdminChange variant, as the program encodes it, and the JSON the index stores for it.
const U128_BIG = 2n ** 127n + 3n
const CHANGES = [
  ['RaiseTarget', { RaiseTarget: U128_BIG }, `"${U128_BIG}"`],
  ['Treasury', { Treasury: B }, `"${B}"`],
  ['Gas', { Gas: GAS }, JSON.stringify({ gas_for_vft_init: '10000000000', gas_for_token_ops: '5000000000', gas_for_reply_deposit: '1000000000', reply_timeout: 100, gas_for_create_pair: (2n ** 63n).toString(), gas_for_add_liquidity: '30000000000' })],
  ['Fees', { Fees: { fee_bps: 200, creator_fee_bps: 100, graduation_fee_vara: 5n * 10n ** 12n } }, '{"fee_bps":200,"creator_fee_bps":100,"graduation_fee_vara":"5000000000000"}'],
  ['Limits', { Limits: { min_trade_vara: 1n, min_free_balance: 2n, graduation_timeout_blocks: 3, launch_cooldown_blocks: 4 } }, '{"min_trade_vara":"1","min_free_balance":"2","graduation_timeout_blocks":3,"launch_cooldown_blocks":4}'],
  ['LaunchPolicy', { LaunchPolicy: { graduation_creator_share_bps: 2500, max_launches_per_day: 50 } }, '{"graduation_creator_share_bps":2500,"max_launches_per_day":50}'],
  ['LaunchFee', { LaunchFee: 0n }, '"0"'],
  ['AntiSnipe', { AntiSnipe: { snipe_window_blocks: 40, snipe_max_buy_bps: 50, creator_max_bps: 500 } }, '{"snipe_window_blocks":40,"snipe_max_buy_bps":50,"creator_max_bps":500}'],
  ['Admin', { Admin: B }, `"${B}"`],
  // Re-check of 2026-12-04 (S2; OD-3, OD-4): the graduation terms of new launches.
  ['Graduation', { Graduation: { listing_deadline_blocks: 201_600, stuck_timeout_blocks: 201_601, pair_settle_blocks: 313 } }, '{"listing_deadline_blocks":201600,"stuck_timeout_blocks":201601,"pair_settle_blocks":313}'],
]

// ---------------------------------------------------------------- in-memory Store
class FakeStore {
  tables = new Map()
  t(cls) { const k = cls.name; if (!this.tables.has(k)) this.tables.set(k, new Map()); return this.tables.get(k) }
  async save(x) { for (const e of Array.isArray(x) ? x : [x]) this.t(e.constructor).set(e.id, Object.assign(Object.create(Object.getPrototypeOf(e)), e)) }
  match(r, where) {
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && Array.isArray(v.value)) return v.value.includes(r[k])
      if (v && typeof v === 'object') return r[k]?.id === v.id
      return r[k] === v
    })
  }
  copy(r) { return Object.assign(Object.create(Object.getPrototypeOf(r)), r) }
  async findOne(cls, { where }) { const r = [...this.t(cls).values()].find((r) => this.match(r, where)); return r ? this.copy(r) : undefined }
  async find(cls, { where = {} } = {}) { return [...this.t(cls).values()].filter((r) => this.match(r, where)).map((r) => this.copy(r)) }
  async remove(x) { for (const e of Array.isArray(x) ? x : [x]) this.t(e.constructor).delete(e.id) }
}

const parser = await getLaunchpadEventsParser()
const coinParser = await getCoinEventsParser()

async function mk() {
  const store = new FakeStore()
  const storage = new LocalStorage(store)
  await storage.waitInit()
  const s = { store }
  // One batch: one handler and one EventsProcessing, as main.ts makes them.
  s.batch = async (fn) => {
    storage.setStore(store)
    const svc = new EntitiesService(storage, new BatchService(store), new DnsService(undefined))
    await svc.init()
    const p = new EventsProcessing(svc, undefined, coinParser, parser, new LaunchpadHandler(LP))
    await fn(p, svc)
    await svc.saveAll()
  }
  return s
}
const silent = async (fn) => {
  const saved = { log: console.log, warn: console.warn, error: console.error }
  const lines = { warn: [], error: [] }
  console.log = () => {}
  console.warn = (...a) => lines.warn.push(a.join(' '))
  console.error = (...a) => lines.error.push(a.join(' '))
  try { await fn(lines) } finally { Object.assign(console, saved) }
  return lines
}
const launchOf = (s) => s.store.findOne(CurveLaunch, { where: { id: TOKEN } })
const changeOf = (s, id) => s.store.findOne(AdminChange, { where: { id } })
const rawLog = (s, type) => [...s.store.t(MemcoinFactoryEvent).values()].filter((e) => e.type === type).map((e) => JSON.parse(e.raw))

// ---------------------------------------------------------------- parser

test('parser: Launched carries the launch fee and the anti-snipe terms (M-05, M-09)', () => {
  const e = parser.getEvent(lpEvent('Launched', launchedValue()))
  assert.equal(e.type, 'Launched')
  assert.deepEqual([e.launchFeeVara, e.snipeWindowBlocks, e.snipeMaxBuyBps, e.creatorMaxBps], [10n ** 12n, 20, 100, 1000])
  assert.deepEqual([e.curveSupply, e.poolTokens, e.raiseTargetVara], [CURVE_SUPPLY, POOL_TOKENS, 10n ** 16n])
})

test('parser: Graduated.lp_burn_deferred, LpBurnDeferred and LpBurned (P3-04)', () => {
  const graduated = (deferred) => parser.getEvent(lpEvent('Graduated', { token: TOKEN, pair: PAIR, wvara_in_pool: 9n, tokens_in_pool: POOL_TOKENS, lp_burned: 0n, roles_renounced: true, lp_burn_deferred: deferred }))
  assert.equal(graduated(true).lpBurnDeferred, true)
  assert.equal(graduated(false).lpBurnDeferred, false)
  assert.deepEqual(parser.getEvent(lpEvent('LpBurnDeferred', { token: TOKEN, pair: PAIR })), { type: 'LpBurnDeferred', token: TOKEN, pair: PAIR })
  assert.deepEqual(parser.getEvent(lpEvent('LpBurned', { token: TOKEN, lp: 2n ** 200n + 1n })), { type: 'LpBurned', token: TOKEN, lp: 2n ** 200n + 1n })
})

test('parser: ChangeQueued decodes every AdminChange variant into stable JSON; ids are u64 in decimal (H-03)', () => {
  for (const [kind, change, json] of CHANGES) {
    const e = parser.getEvent(lpEvent('ChangeQueued', { id: 2n ** 63n + 5n, change, eta: 4_000_000 }))
    assert.equal(e.type, 'ChangeQueued')
    assert.equal(e.id, (2n ** 63n + 5n).toString())
    assert.equal(e.kind, kind)
    assert.equal(JSON.stringify(e.change), json, kind)
    assert.equal(e.eta, 4_000_000)
  }
  // the IDL names exactly these variants
  assert.deepEqual(Object.keys(launchpadSails.scaleCodecTypes.AdminChange._enum), CHANGES.map(([k]) => k))
  assert.deepEqual(parser.getEvent(lpEvent('ChangeCancelled', { id: 7n })), { type: 'ChangeCancelled', id: '7' })
  assert.deepEqual(parser.getEvent(lpEvent('ChangeApplied', { id: 2n ** 64n - 1n })), { type: 'ChangeApplied', id: (2n ** 64n - 1n).toString() })
})

test('parser: ConfigUpdated with every setter name decodes without a token; the config is plain JSON', () => {
  for (const setter of ['RaiseTarget', 'Treasury', 'Gas', 'Fees', 'Limits', 'LaunchPolicy', 'LaunchFee', 'AntiSnipe', 'Graduation']) {
    const e = parser.getEvent(lpEvent('ConfigUpdated', { setter, config: CONFIG }))
    assert.equal(e.type, 'ConfigUpdated')
    assert.equal(e.setter, setter)
    assert.equal(e.config.total_supply, (10n ** 27n).toString())
    assert.equal(e.config.fee_bps, 100)
    assert.equal(e.config.gas.gas_for_create_pair, (2n ** 63n).toString())
    assert.equal(e.config.graduation.listing_deadline_blocks, 201_600)
    assert.equal(e.config.addrs.treasury, '0x' + '0c'.repeat(32))
  }
})

test('parser: a known event with more, fewer or other bytes than the IDL type is IDL drift, and fatal', async () => {
  const s = await mk()
  const good = lpEvent('ChangeQueued', { id: 1n, change: { LaunchFee: 5n }, eta: 10 })
  const prefix = good.slice(0, 2 + 2 * ('Launchpad'.length + 1 + 'ChangeQueued'.length + 1))
  const drifted = [
    good.slice(0, -2), // one byte short: polkadot would fill it with a zero
    good + '00', // one byte more: an event with a field the IDL lacks
    prefix + '0100000000000000' + '09', // AdminChange variant 9 does not exist
    lpEvent('Launched', launchedValue()).slice(0, -8), // the Launched of a launchpad before M-05/M-09
  ]
  await silent(() => s.batch(async (p) => {
    for (const payload of drifted) await assert.rejects(p.handleLaunchpadEvent(payload, info(1)), LaunchpadDecodeError, payload)
    assert.ok(await p.handleLaunchpadEvent(good, info(1)))
  }))
})

// ---------------------------------------------------------------- launch terms and deferred burn

test('Launched stores the terms and the caps the program derives at the same block (M-05, M-09)', async () => {
  const s = await mk()
  await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue()), info(1000)) }))
  const l = await launchOf(s)
  assert.deepEqual(
    [l.launchFeeVara, l.snipeWindowBlocks, l.snipeMaxBuyBps, l.creatorMaxBps, l.createdAtBlock, l.snipeUntilBlock],
    [10n ** 12n, 20, 100, 1000, 1000, 1020]
  )
  assert.equal(l.snipeMaxTokens, (CURVE_SUPPLY * 100n) / 10_000n)
  assert.equal(l.creatorMaxTokens, (CURVE_SUPPLY * 1000n) / 10_000n)
  assert.equal(l.snipeMaxTokens, 8_000_000n * 10n ** 18n) // the + 7 is rounded away, as the program does
  assert.equal(bpsOf(9_999n, 1), 0n)
  // a zero window leaves no anti-snipe block: snipe_until = created_at, and `now < snipe_until` never holds
  const s2 = await mk()
  await silent(() => s2.batch(async (p) => { await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue({ snipe_window_blocks: 0, launch_fee_vara: 0n })), info(5)) }))
  const l2 = await launchOf(s2)
  assert.deepEqual([l2.snipeUntilBlock, l2.createdAtBlock, l2.launchFeeVara], [5, 5, 0n])
})

test('Launched from a handler call without the terms leaves them null (rows of an older launchpad)', async () => {
  const s = await mk()
  await silent(() => s.batch(async (p, svc) => {
    await new LaunchpadHandler(LP).handle({ type: 'Launched', token: TOKEN, creator: CREATOR, name: 'N', symbol: 'S', decimals: 18, description: '', image: '', v0: 1n, t0: 1n, curveSupply: 800n, poolTokens: 200n, raiseTargetVara: 1n }, info(3), svc)
  }))
  const l = await launchOf(s)
  assert.deepEqual([l.launchFeeVara, l.snipeWindowBlocks, l.snipeUntilBlock, l.snipeMaxTokens, l.creatorMaxTokens, l.createdAtBlock], [null, null, null, null, null, 3])
})

const graduatedPayload = (lpBurned, deferred) => lpEvent('Graduated', { token: TOKEN, pair: PAIR, wvara_in_pool: 9n, tokens_in_pool: POOL_TOKENS, lp_burned: lpBurned, roles_renounced: true, lp_burn_deferred: deferred })

test('deferred LP burn: LpBurnDeferred -> Graduated (still deferred) -> LpBurned adds the LP and clears it (P3-04)', async () => {
  const s = await mk()
  const lines = await silent(() => s.batch(async (p) => {
    await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue()), info(1))
    await p.handleLaunchpadEvent(lpEvent('LpBurnDeferred', { token: TOKEN, pair: PAIR }), info(10))
  }))
  assert.match(lines.warn.join('\n'), new RegExp(`${TOKEN}: LP burn deferred, the LP token of pair ${PAIR} is paused`))
  let l = await launchOf(s)
  assert.deepEqual([l.lpBurnDeferred, l.lpBurnDeferredAt?.getTime(), l.lpBurnedAt], [true, info(10).timestamp.getTime(), undefined])
  await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(graduatedPayload(0n, true), info(20)) }))
  l = await launchOf(s)
  assert.deepEqual([l.status, l.lpBurned, l.lpBurnDeferred], ['GRADUATED', 0n, true])
  const burned = await silent(() => s.batch(async (p) => {
    await p.handleLaunchpadEvent(lpEvent('LpBurned', { token: TOKEN, lp: 777n }), info(30))
    // the program never emits it twice for one deferral; a repeat is not added again
    await p.handleLaunchpadEvent(lpEvent('LpBurned', { token: TOKEN, lp: 777n }), info(30))
  }))
  l = await launchOf(s)
  assert.deepEqual([l.lpBurned, l.lpBurnDeferred, l.lpBurnedAt.getTime(), l.lpBurnDeferredAt.getTime()], [777n, false, info(30).timestamp.getTime(), info(10).timestamp.getTime()])
  assert.match(burned.warn.join('\n'), /LpBurned without a deferred burn on record; not added/)
  assert.equal(rawLog(s, 'LpBurned').length, 2)
})

test('deferred LP burn: BurnDeferredLp between two Graduate steps, so LpBurned comes before Graduated (P3-04)', async () => {
  const s = await mk()
  await silent(() => s.batch(async (p) => {
    await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue()), info(1))
    await p.handleLaunchpadEvent(lpEvent('LpBurnDeferred', { token: TOKEN, pair: PAIR }), info(10))
    await p.handleLaunchpadEvent(lpEvent('LpBurned', { token: TOKEN, lp: 777n }), info(11))
    await p.handleLaunchpadEvent(graduatedPayload(777n, false), info(12))
  }))
  const l = await launchOf(s)
  assert.deepEqual([l.status, l.lpBurned, l.lpBurnDeferred, l.lpBurnedAt.getTime()], ['GRADUATED', 777n, false, info(11).timestamp.getTime()])
  // and a graduation that burned its LP at BurnLp never shows a deferral
  const s2 = await mk()
  await silent(() => s2.batch(async (p) => {
    await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue()), info(1))
    await p.handleLaunchpadEvent(graduatedPayload(5n, false), info(12))
  }))
  const l2 = await launchOf(s2)
  assert.deepEqual([l2.lpBurned, l2.lpBurnDeferred, l2.lpBurnDeferredAt, l2.lpBurnedAt], [5n, false, undefined, undefined])
})

// ---------------------------------------------------------------- AdminChange lifecycle (H-03)

const queued = (id, change, eta) => lpEvent('ChangeQueued', { id: BigInt(id), change, eta })
const applied = (id) => lpEvent('ChangeApplied', { id: BigInt(id) })
const cancelled = (id) => lpEvent('ChangeCancelled', { id: BigInt(id) })
const accepted = (admin) => lpEvent('AdminAccepted', { admin })
const nominated = (admin) => lpEvent('AdminNominated', { admin })
const configUpdated = (setter) => lpEvent('ConfigUpdated', { setter, config: CONFIG })

test('AdminChange: queued -> applied across batches, with a log line per queued change and nothing counted unknown', async () => {
  const s = await mk()
  const lines = await silent(() => s.batch(async (p) => {
    for (const [i, [, change]] of CHANGES.entries()) assert.ok(await p.handleLaunchpadEvent(queued(i, change, 100 + 28_800), info(100)))
    assert.equal(p.logSummary(100, 100), 0)
  }))
  const queuedLines = lines.warn.filter((l) => /ADMIN CHANGE QUEUED/.test(l))
  assert.equal(queuedLines.length, CHANGES.length)
  assert.equal(queuedLines[3], `[launchpad] ADMIN CHANGE QUEUED #3 Fees ${CHANGES[3][2]}: can be applied from block 28900 to block ${28_900 + ADMIN_GRACE_BLOCKS - 1} (queued at block 100, message 0x64)`)
  for (const [i, [kind, , json]] of CHANGES.entries()) {
    const c = await changeOf(s, String(i))
    assert.deepEqual([c.kind, c.change, c.status, c.eta, c.expiresAt, c.queuedBlock, c.queuedTx, c.resolvedBlock], [kind, json, 'QUEUED', 28_900, 28_900 + 403_200, 100, '0x64', null], kind)
    assert.equal(c.queuedAt.getTime(), info(100).timestamp.getTime())
  }
  // ApplyChange of a config change emits ConfigUpdated then ChangeApplied, in a later batch
  const later = await silent(() => s.batch(async (p) => {
    await p.handleLaunchpadEvent(configUpdated('Fees'), info(28_900))
    await p.handleLaunchpadEvent(applied(3), info(28_900))
    assert.equal(p.logSummary(28_900, 28_900), 0)
  }))
  const c = await changeOf(s, '3')
  assert.deepEqual([c.status, c.resolvedBlock, c.resolvedTx, c.resolvedAt.getTime()], ['APPLIED', 28_900, '0x70e4', info(28_900).timestamp.getTime()])
  assert.match(later.warn.join('\n'), /admin change #3 Fees APPLIED at block 28900/)
  assert.equal(later.error.length, 0)
  assert.equal(rawLog(s, 'ConfigUpdated')[0].setter, 'Fees')
  assert.equal(rawLog(s, 'ChangeQueued').length, CHANGES.length)
})

test('AdminChange: CancelChange -> CANCELLED; AcceptAdmin drops what is left -> DROPPED', async () => {
  const s = await mk()
  await silent(() => s.batch(async (p) => {
    await p.handleLaunchpadEvent(queued(0, { Admin: B }, 28_810), info(10))
    await p.handleLaunchpadEvent(queued(1, { LaunchFee: 0n }, 28_811), info(11))
    await p.handleLaunchpadEvent(queued(2, { RaiseTarget: 1n }, 28_812), info(12))
    await p.handleLaunchpadEvent(queued(3, { LaunchFee: 9n }, 28_813), info(13))
    await p.handleLaunchpadEvent(cancelled(1), info(20))
    // ApplyChange(Admin): AdminNominated then ChangeApplied
    await p.handleLaunchpadEvent(nominated(B), info(28_810))
    await p.handleLaunchpadEvent(applied(0), info(28_810))
  }))
  const lines = await silent(() => s.batch(async (p) => {
    // AcceptAdmin by B: one ChangeCancelled per queued change, then AdminAccepted, in one execution
    await p.handleLaunchpadEvent(cancelled(2), info(28_900))
    await p.handleLaunchpadEvent(cancelled(3), info(28_900))
    await p.handleLaunchpadEvent(accepted(B), info(28_900))
  }))
  const status = async (id) => (await changeOf(s, String(id))).status
  assert.deepEqual([await status(0), await status(1), await status(2), await status(3)], ['APPLIED', 'CANCELLED', 'DROPPED', 'DROPPED'])
  const dropped = await changeOf(s, '2')
  assert.deepEqual([dropped.resolvedBlock, dropped.resolvedTx], [28_900, '0x70e4'])
  assert.match(lines.warn.join('\n'), new RegExp(`admin ${B} accepted; queued change\\(s\\) dropped: #2, #3`))
  assert.deepEqual(rawLog(s, 'AdminNominated'), [{ type: 'AdminNominated', admin: B }])
})

test('AdminChange: only the ChangeCancelled run right before AdminAccepted in the same block is DROPPED', async () => {
  const s = await mk()
  await silent(() => s.batch(async (p) => {
    for (const id of [0, 1, 2, 3]) await p.handleLaunchpadEvent(queued(id, { LaunchFee: BigInt(id) }, 28_810), info(10))
    await p.handleLaunchpadEvent(cancelled(0), info(50))
    await p.handleLaunchpadEvent(accepted(A), info(51)) // a later block: not the same execution
    await p.handleLaunchpadEvent(cancelled(1), info(60))
    await p.handleLaunchpadEvent(lpEvent('BuysPausedSet', { paused: true }), info(60)) // another execution in between
    await p.handleLaunchpadEvent(accepted(B), info(60))
    await p.handleLaunchpadEvent(cancelled(2), info(61))
  }))
  // a handler is made per batch and a batch holds whole blocks: nothing carries over
  await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(accepted(B), info(61)) }))
  for (const id of ['0', '1', '2']) assert.equal((await changeOf(s, id)).status, 'CANCELLED', id)
  assert.equal((await changeOf(s, '3')).status, 'QUEUED')
  // an unknown id is reported, not created
  const lines = await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(applied(99), info(70)) }))
  assert.match(lines.warn.join('\n'), /ChangeApplied #99: no queued change with this id/)
  assert.equal(await changeOf(s, '99'), undefined)
})

test('AdminChange: expiresAt saturates at u32::MAX like the program; the change JSON is capped', async () => {
  const s = await mk()
  await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(queued(0, { LaunchFee: 1n }, 2 ** 32 - 10), info(1)) }))
  assert.equal((await changeOf(s, '0')).expiresAt, 2 ** 32 - 1)
  const s2 = await mk()
  await silent(() => s2.batch(async (p, svc) => {
    await new LaunchpadHandler(LP).handle({ type: 'ChangeQueued', id: '5', kind: 'Gas', change: { x: 'y'.repeat(5000) }, eta: 1 }, info(1), svc)
  }))
  const c = await changeOf(s2, '5')
  assert.ok(c.change.length <= 512)
  assert.equal(JSON.parse(c.change).truncated, true)
})

test('the indexer timelock constants match the program (service.rs)', (t) => {
  const service = new URL('contracts/launchpad/launchpad/app/src/service.rs', repo)
  if (!existsSync(service)) return t.skip('contract sources not present')
  const src = readFileSync(service, 'utf8')
  assert.match(src, /pub const DAY_BLOCKS: u32 = 28_800;/)
  assert.match(src, /pub const ADMIN_GRACE_BLOCKS: u32 = 14 \* DAY_BLOCKS;/)
  assert.match(src, /expires_at: eta\.saturating_add\(ADMIN_GRACE_BLOCKS\)/)
  // Set when the spawn succeeds (the record exists from before the spawn, RCB-09).
  assert.match(src, /snipe_until(: | = )created_at\.saturating_add\(config\.snipe_window_blocks\)/)
  assert.match(src, /supply \* U256::from\(bps\) \/ U256::from\(curve::BPS\)/)
  assert.equal(ADMIN_GRACE_BLOCKS, 14 * 28_800)
})

// ---------------------------------------------------------------- curve-token events (P3-14)

test('curve token: Initialized never changes supply or balances; it is recorded, not unknown', async () => {
  const s = await mk()
  const initialized = vftEvent('Initialized', { admin: LP, initial_supply: CURVE_SUPPLY + POOL_TOKENS, max_supply: CURVE_SUPPLY + POOL_TOKENS, transfers_locked: true })
  const before = await silent(() => s.batch(async (p) => {
    // the constructor's Initialized comes first; main.ts has no Coin row for it yet and skips it
    await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue()), info(1))
  }))
  assert.equal(before.error.length, 0)
  const snapshot = async () => {
    const c = await s.store.findOne(Coin, { where: { id: TOKEN } })
    const balances = [...s.store.t(AccountBalance).values()].map((b) => [b.address, b.balance])
    return [c.initialSupply, c.maxSupply, c.circulatingSupply, c.minted, c.burned, c.holders, balances]
  }
  const expected = await snapshot()
  assert.equal(expected[2], CURVE_SUPPLY + POOL_TOKENS)
  // if it ever reaches the coin handlers (after Launched), twice, it still books nothing
  await silent(() => s.batch(async (p) => {
    for (const n of [2, 3]) {
      const e = await p.handleCoinEvent(initialized, info(n, TOKEN))
      assert.deepEqual(e, { type: 'Initialized', admin: LP, initialSupply: CURVE_SUPPLY + POOL_TOKENS, maxSupply: CURVE_SUPPLY + POOL_TOKENS, transfersLocked: true })
    }
    assert.equal(p.logSummary(2, 3), 0)
  }))
  assert.deepEqual(await snapshot(), expected)
  const [raw] = rawLog(s, 'Initialized')
  assert.equal(raw.token, TOKEN)
  assert.equal(raw.initialSupply, (CURVE_SUPPLY + POOL_TOKENS).toString())
})

test('curve token: RoleGranted/RoleRevoked keep Coin.admins for the Admin role; minter and burner changes are logged only', async () => {
  const s = await mk()
  const role = (granted, r, account) => vftEvent(granted ? 'RoleGranted' : 'RoleRevoked', { role: r, account })
  const admins = async () => (await s.store.findOne(Coin, { where: { id: TOKEN } })).admins
  await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue()), info(1)) }))
  assert.deepEqual(await admins(), [LP])
  const lines = await silent(() => s.batch(async (p) => {
    // graduation: RevokeMinter, RevokeBurner, RevokeAdmin, then Graduated
    assert.deepEqual(await p.handleCoinEvent(role(false, 'Minter', LP), info(2, TOKEN)), { type: 'RoleRevoked', role: 'Minter', account: LP })
    await p.handleCoinEvent(role(false, 'Burner', LP), info(3, TOKEN))
    assert.deepEqual(await admins(), [LP])
    await p.handleCoinEvent(role(false, 'Admin', LP), info(4, TOKEN))
    assert.equal(p.logSummary(2, 4), 0)
  }))
  assert.equal(lines.error.length, 0)
  assert.deepEqual(await admins(), [])
  await silent(() => s.batch(async (p) => { await p.handleLaunchpadEvent(graduatedPayload(5n, false), info(5)) }))
  assert.deepEqual(await admins(), [])
  // a Classic token on the same build: a granted admin is added once, a revoked one removed
  await silent(() => s.batch(async (p) => {
    await p.handleCoinEvent(role(true, 'Admin', A), info(6, TOKEN))
    await p.handleCoinEvent(role(true, 'Admin', A), info(7, TOKEN))
    await p.handleCoinEvent(role(true, 'Admin', B), info(8, TOKEN))
    await p.handleCoinEvent(role(false, 'Admin', A), info(9, TOKEN))
  }))
  assert.deepEqual(await admins(), [B])
  assert.deepEqual(rawLog(s, 'RoleRevoked').slice(0, 3).map((r) => [r.role, r.account, r.token]), [['Minter', LP, TOKEN], ['Burner', LP, TOKEN], ['Admin', LP, TOKEN]])
})

test('curve token: the parser fragment declares these events exactly as the contract IDL does', (t) => {
  if (!existsSync(VFT_IDL)) return t.skip('contract IDL not present')
  const norm = (text) => text.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').replace(/ ?([{};:,=]) ?/g, '$1').replace(/,}/g, '}')
  const contract = norm(readFileSync(VFT_IDL, 'utf8'))
  const fragment = norm(CURVE_TOKEN_EVENTS_IDL)
  for (const decl of [
    'type Role=enum{Admin,Minter,Burner}',
    'TransfersUnlocked;',
    'Initialized:struct{admin:actor_id,initial_supply:u256,max_supply:u256,transfers_locked:bool}',
    'RoleGranted:struct{role:Role,account:actor_id}',
    'RoleRevoked:struct{role:Role,account:actor_id}',
  ]) {
    assert.ok(contract.includes(decl), `contract IDL: ${decl}`)
    assert.ok(fragment.includes(decl), `fragment: ${decl}`)
  }
  // and the Classic interface is not where these come from
  const classic = norm(readFileSync(new URL('assets/coin.idl', root), 'utf8'))
  for (const name of ['Initialized:', 'RoleGranted:', 'RoleRevoked:', 'TransfersUnlocked;']) assert.ok(!classic.includes(name), name)
})

test('G3E-04: Reclaimed and ReclaimedPaid decode from the launchpad IDL; nothing is counted unknown', async () => {
  assert.deepEqual(parser.getEvent(lpEvent('Reclaimed', { token: TOKEN, amount: 2n ** 100n + 3n })), { type: 'Reclaimed', token: TOKEN, amount: 2n ** 100n + 3n })
  assert.deepEqual(parser.getEvent(lpEvent('ReclaimedPaid', { token: TOKEN, to: A, amount: 9n })), { type: 'ReclaimedPaid', token: TOKEN, to: A, amount: 9n })
  const s = await mk()
  let unknown
  const lines = await silent(() => s.batch(async (p) => {
    await p.handleLaunchpadEvent(lpEvent('Launched', launchedValue()), info(1))
    // the pool was written off (Stuck), then RivrDEX returned it in two parts: Reclaim booked both
    await p.handleLaunchpadEvent(lpEvent('Reclaimed', { token: TOKEN, amount: 600n }), info(40))
    await p.handleLaunchpadEvent(lpEvent('Reclaimed', { token: TOKEN, amount: 400n }), info(41))
    unknown = p.unknown.launchpad
  }))
  let l = await launchOf(s)
  assert.deepEqual([l.reclaimedVara, l.reclaimedPaidVara, l.reclaimedAt.getTime(), l.updatedAt.getTime()], [1000n, undefined, info(41).timestamp.getTime(), info(41).timestamp.getTime()])
  await silent(() => s.batch(async (p) => {
    await p.handleLaunchpadEvent(lpEvent('ReclaimedPaid', { token: TOKEN, to: A, amount: 250n }), info(50))
    await p.handleLaunchpadEvent(lpEvent('ReclaimedPaid', { token: TOKEN, to: B, amount: 100n }), info(51))
    // a token the index does not know is logged in the raw log only
    await p.handleLaunchpadEvent(lpEvent('ReclaimedPaid', { token: '0x' + '99'.repeat(32), to: B, amount: 1n }), info(52))
  }))
  l = await launchOf(s)
  assert.deepEqual([l.reclaimedVara, l.reclaimedPaidVara, l.reclaimedAt.getTime(), l.updatedAt.getTime()], [1000n, 350n, info(41).timestamp.getTime(), info(51).timestamp.getTime()])
  assert.equal(unknown, 0)
  assert.doesNotMatch(lines.warn.join('\n'), /unknown launchpad event/)
  assert.deepEqual(rawLog(s, 'Reclaimed').map((e) => e.amount), ['600', '400'])
  assert.deepEqual(rawLog(s, 'ReclaimedPaid').map((e) => [e.to, e.amount]), [[A, '250'], [B, '100'], [B, '1']])
})
