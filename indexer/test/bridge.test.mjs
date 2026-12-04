// wVARA bridge monitoring (H-04): pause, resume, exit and role changes of the wVARA program are
// stored as BridgeEvent and logged as ALERT; everything else it emits is ignored (node --test, no DB).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keccakAsHex } from '@polkadot/util-crypto'
process.env.RPC_ENDPOINT ??= 'ws://127.0.0.1:9944'
process.env.FACTORY_PROGRAM ??= '0x' + '01'.repeat(32)
const { parseBridgeEvent, describeBridgeEvent, ROLE_IDS, MAX_PAYLOAD_BYTES } = await import('../lib/types/wvara.events.js')
const { EventsProcessing } = await import('../lib/processing/events.processing.js')
const { BatchService } = await import('../lib/processing/batch.service.js')
const { BridgeEvent } = await import('../lib/model/index.js')

const WVARA = '0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17'
const ADMIN = '0x6d6f646c70792f6765746862306272696467655f61646d696e00000000000000' // modlpy/gethb0bridge_admin
const PAUSER = '0x6d6f646c70792f6765746862346272696467655f706175736572000000000000'
const A = '0x' + 'a1'.repeat(32), B = '0x' + 'b2'.repeat(32)
const MINTER_ROLE = keccakAsHex('MINTER_ROLE'), PAUSER_ROLE = keccakAsHex('PAUSER_ROLE')
const NULL = '0x' + '00'.repeat(32)

// SCALE: compact-length-prefixed strings, Sails event = service name + event name + body
const str = (v) => { const b = Buffer.from(v); assert.ok(b.length < 64); return Buffer.concat([Buffer.from([b.length << 2]), b]) }
const b32 = (hex) => Buffer.from(hex.slice(2), 'hex')
const ev = (service, name, ...body) => '0x' + Buffer.concat([str(service), str(name), ...body]).toString('hex')
const info = (n) => ({ blockNumber: n, source: WVARA, destination: NULL, messageId: '0x' + n.toString(16), txHash: '0x' + n.toString(16), timestamp: new Date(Date.UTC(2026, 11, 4, 0, 0, n)) })

const silent = async (fn) => {
  const saved = { log: console.log, warn: console.warn, error: console.error }
  const lines = { log: [], warn: [], error: [] }
  console.log = (...a) => lines.log.push(a.join(' '))
  console.warn = (...a) => lines.warn.push(a.join(' '))
  console.error = (...a) => lines.error.push(a.join(' '))
  try { await fn(lines) } finally { Object.assign(console, saved) }
  return lines
}

test('the role ids are those of awesome-sails 0.2 (zero bytes for the admin, keccak256 of the name)', () => {
  assert.deepEqual(ROLE_IDS, {
    [NULL]: 'admin',
    [keccakAsHex('MINTER_ROLE')]: 'minter',
    [keccakAsHex('BURNER_ROLE')]: 'burner',
    [keccakAsHex('PAUSER_ROLE')]: 'pauser',
  })
})

test('mainnet wVARA: pause, resume, exit and the four single-address role changes (H-04)', () => {
  assert.deepEqual(parseBridgeEvent(ev('VftAdmin', 'Paused')), { kind: 'Paused', role: null, account: null, sender: null, detail: null, payload: '0x', bodyBytes: 0, wellFormed: true })
  assert.equal(parseBridgeEvent(ev('VftAdmin', 'Resumed')).kind, 'Resumed')
  for (const [name, role] of [['AdminChanged', 'admin'], ['MinterChanged', 'minter'], ['BurnerChanged', 'burner'], ['PauserChanged', 'pauser']]) {
    const e = parseBridgeEvent(ev('VftAdmin', name, b32(A)))
    assert.deepEqual(e, { kind: name, role, account: A, sender: null, detail: null, payload: A, bodyBytes: 32, wellFormed: true }, name)
  }
  const exited = parseBridgeEvent(ev('VftAdmin', 'Exited', b32(B)))
  assert.equal(exited.account, B)
  assert.equal(exited.role, null)
  assert.equal(describeBridgeEvent(WVARA, parseBridgeEvent(ev('VftAdmin', 'PauserChanged', b32(PAUSER)))), `wVARA ${WVARA} PauserChanged, role pauser, account ${PAUSER}`)
})

test('dev-chain stand-in: AccessControl role grants, revocations and admin-role changes (H-04)', () => {
  const granted = parseBridgeEvent(ev('AccessControl', 'RoleGranted', b32(MINTER_ROLE), b32(A), b32(ADMIN)))
  assert.deepEqual({ ...granted, payload: undefined }, { kind: 'RoleGranted', role: 'minter', account: A, sender: ADMIN, detail: null, payload: undefined, bodyBytes: 96, wellFormed: true })
  const revoked = parseBridgeEvent(ev('AccessControl', 'RoleRevoked', b32(NULL), b32(B), b32(B)))
  assert.equal(revoked.role, 'admin')
  // an unknown role keeps its id
  const other = '0x' + '7e'.repeat(32)
  assert.equal(parseBridgeEvent(ev('AccessControl', 'RoleGranted', b32(other), b32(A), b32(ADMIN))).role, other)
  const adminChanged = parseBridgeEvent(ev('AccessControl', 'RoleAdminChanged', b32(PAUSER_ROLE), b32(NULL), b32(MINTER_ROLE), b32(ADMIN)))
  assert.equal(adminChanged.role, 'pauser')
  assert.equal(adminChanged.detail, 'admin role admin -> minter')
  assert.equal(adminChanged.sender, ADMIN)
  assert.equal(adminChanged.account, null)
  assert.match(describeBridgeEvent(WVARA, granted), /RoleGranted, role minter, account 0xa1a1.*, by 0x6d6f/)
})

test('a body of an unexpected size is still reported, raw and bounded, never thrown (H-04)', () => {
  const twoWords = parseBridgeEvent(ev('VftAdmin', 'AdminChanged', b32(A), b32(B)))
  assert.equal(twoWords.wellFormed, false)
  assert.equal(twoWords.account, null, 'no account is guessed from a body of the wrong size')
  assert.equal(twoWords.role, 'admin')
  assert.equal(twoWords.payload, A + B.slice(2))
  assert.match(describeBridgeEvent(WVARA, twoWords), /AdminChanged, role admin, \(unexpected body of 64 bytes: 0xa1a1/)
  assert.equal(parseBridgeEvent(ev('VftAdmin', 'Paused', Buffer.from([1]))).wellFormed, false)
  assert.equal(parseBridgeEvent(ev('AccessControl', 'RoleGranted', b32(MINTER_ROLE), b32(A))).account, null)
  const huge = parseBridgeEvent(ev('VftAdmin', 'Exited', Buffer.alloc(5000, 1)))
  assert.equal(huge.payload.length, 2 + 2 * MAX_PAYLOAD_BYTES)
  assert.equal(huge.bodyBytes, 5000)
})

test('every other wVARA event and anything that is not a Sails event is ignored (H-04)', () => {
  for (const payload of [
    ev('Vft', 'Transfer', b32(A), b32(B), Buffer.alloc(32)),
    ev('Vft', 'Approval', b32(A), b32(B), Buffer.alloc(32)),
    ev('VftAdmin', 'MinterTookPlace'),
    ev('VftAdmin', 'BurnerTookPlace'),
    ev('VftAdmin', 'ExpiryPeriodChanged', Buffer.alloc(4)),
    ev('VftAdmin', 'MinimumBalanceChanged', Buffer.alloc(32)),
    ev('VftNativeExchangeAdmin', 'FailedMint', b32(A), Buffer.alloc(32)),
    // a known name under the wrong service
    ev('Vft', 'Paused'),
    ev('AccessControl', 'AdminChanged', b32(A)),
    ev('VftAdmin', 'RoleGranted', b32(MINTER_ROLE), b32(A), b32(B)),
    ev('VftAdmin', 'toString'),
    '0x',
    '0xff',
    '0xzz',
    '0x' + 'ff'.repeat(40),
  ]) assert.equal(parseBridgeEvent(payload), undefined, payload.slice(0, 40))
})

test('handleBridgeEvent stores one row per event under a replay-stable id and logs an ALERT (H-04)', async () => {
  const stored = []
  const svc = { addBridgeEvent: (e) => stored.push(e) }
  const p = new EventsProcessing(svc, undefined, undefined)
  const lines = await silent(async () => {
    assert.equal((await p.handleBridgeEvent(ev('VftAdmin', 'Paused'), info(10))).kind, 'Paused')
    assert.equal((await p.handleBridgeEvent(ev('VftAdmin', 'AdminChanged', b32(A)), info(11))).account, A)
    assert.equal(await p.handleBridgeEvent(ev('Vft', 'Transfer', b32(A), b32(B), Buffer.alloc(32)), info(12)), null)
    assert.equal((await p.handleBridgeEvent(ev('VftAdmin', 'PauserChanged', b32(A), b32(B)), info(13))).wellFormed, false)
    assert.equal(p.logSummary(10, 13), 0, 'nothing was dropped')
    assert.equal(p.logSummary(14, 14), 0)
  })
  assert.equal(stored.length, 3, 'the transfer is not stored')
  assert.ok(stored.every((e) => e instanceof BridgeEvent))
  assert.deepEqual(
    { ...stored[1] },
    { id: '11-0xb', program: WVARA, kind: 'AdminChanged', role: 'admin', account: A, sender: null, detail: null, payload: A, blockNumber: 11, timestamp: info(11).timestamp, txHash: '0xb' }
  )
  assert.equal(stored[2].account, null)
  const alerts = lines.error.filter((l) => l.includes('[wvara] ALERT'))
  assert.equal(alerts.length, 3)
  assert.match(alerts[0], new RegExp(`^\\[wvara\\] ALERT 10-0xa: wVARA ${WVARA} Paused$`))
  assert.match(alerts[2], /PauserChanged, role pauser, \(unexpected body of 64 bytes/)
  // the batch summary says so once, at error level, and the counter is per batch
  assert.equal(lines.error.filter((l) => /1 wVARA event\(s\) had an unexpected body/.test(l)).length, 1)
  assert.equal(lines.warn.length, 0, 'ignored wVARA events are not reported as unknown')
  assert.equal(lines.log.length, 0)
})

test('bridge events are written once per id at the end of the batch (H-04)', async () => {
  const saved = []
  const store = { save: async (x) => { for (const e of Array.isArray(x) ? x : [x]) saved.push(e) } }
  const batch = new BatchService(store)
  const row = (n) => new BridgeEvent({ id: `${n}-0x1`, program: WVARA, kind: 'Paused', payload: '0x', blockNumber: n, timestamp: new Date(0), txHash: '0x1' })
  batch.addBridgeEvent(row(1))
  batch.addBridgeEvent(row(1)) // a replayed block
  batch.addBridgeEvent(row(2))
  await batch.saveAll()
  assert.deepEqual(saved.filter((e) => e instanceof BridgeEvent).map((e) => e.id), ['1-0x1', '2-0x1'])
  saved.length = 0
  await batch.saveAll()
  assert.equal(saved.filter((e) => e instanceof BridgeEvent).length, 0, 'cleared after the save')
})
