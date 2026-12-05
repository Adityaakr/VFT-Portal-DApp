// Re-check slice E: shared harness for the indexer PoCs (node:test, no DB), ported from the first
// audit (target/tokenator/audit-mythos/p4b/_harness.mjs). An in-memory store stands in for
// Postgres; the compiled indexer of the fix tree (indexer/lib) is imported read-only.
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const INDEXER = path.resolve(here, '../..')
// The indexer reads ./assets/*.idl relative to the cwd.
process.chdir(INDEXER)

export const lib = (rel) => import(pathToFileURL(path.join(INDEXER, 'lib', rel)).href)

const hasNul = (v) => (typeof v === 'string' ? v.includes('\u0000') : Array.isArray(v) ? v.some(hasNul) : false)

export class FakeStore {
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

export const NULL = '0x' + '00'.repeat(32)
export const addr = (i) => '0x' + i.toString(16).padStart(64, '0')
export const T0 = new Date('2026-12-01T12:00:00Z')

export async function silent(fn) {
  const saved = { log: console.log, warn: console.warn, error: console.error }
  const lines = { warn: [], error: [] }
  console.log = () => {}
  console.warn = (...a) => lines.warn.push(a.join(' '))
  console.error = (...a) => lines.error.push(a.join(' '))
  try { await fn(lines) } finally { Object.assign(console, saved) }
  return lines
}
