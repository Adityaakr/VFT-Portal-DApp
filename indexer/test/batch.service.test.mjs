// BatchService bookkeeping (node --test, no DB needed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
process.env.RPC_ENDPOINT ??= 'ws://127.0.0.1:9944'
process.env.FACTORY_PROGRAM ??= '0x' + '01'.repeat(32)
const { BatchService } = await import('../lib/processing/batch.service.js')
const { AccountBalance, Coin } = await import('../lib/model/index.js')

class RecordingStore {
  saved = []
  async save(x) { this.saved.push(...(Array.isArray(x) ? x : [x])) }
  async find() { return [] }
  async remove() {}
}

test('an entity updated many times is written once, with its last state', async () => {
  const store = new RecordingStore()
  const batch = new BatchService(store)
  const coin = new Coin({ id: 'c' })
  for (let i = 0; i < 5; i++) batch.addBalanceUpdate(new AccountBalance({ id: 'b1', address: 'a', coin, balance: BigInt(i) }))
  batch.addBalanceUpdate(new AccountBalance({ id: 'b2', address: 'b', coin, balance: 7n }))
  batch.addCoinUpdate(new Coin({ id: 'c', holders: 1 }))
  batch.addCoinUpdate(new Coin({ id: 'c', holders: 2 }))
  await batch.saveAll()
  const balances = store.saved.filter((e) => e instanceof AccountBalance)
  assert.deepEqual(balances.map((b) => [b.id, b.balance]).sort(), [['b1', 4n], ['b2', 7n]])
  assert.deepEqual(store.saved.filter((e) => e instanceof Coin).map((c) => c.holders), [2])
  // the batch is empty again
  store.saved.length = 0
  await batch.saveAll()
  assert.equal(store.saved.length, 0)
})

test('recording updates is linear in the batch size (P4B-07)', () => {
  const batch = new BatchService(new RecordingStore())
  const coin = new Coin({ id: 'c' })
  const rows = Array.from({ length: 40_000 }, (_, i) => new AccountBalance({ id: `b${i}`, address: `a${i}`, coin, balance: 1n }))
  const started = performance.now()
  for (const row of rows) batch.addBalanceUpdate(row)
  for (const row of rows) batch.addBalanceUpdate(row) // touched twice, as a busy batch does
  const ms = performance.now() - started
  // Rebuilding an array per update (the old safelyPush) takes many seconds for this; a map, a few ms.
  assert.ok(ms < 1000, `80 000 updates took ${ms.toFixed(0)} ms`)
})
