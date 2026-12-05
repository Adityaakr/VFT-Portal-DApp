// Re-check slice E: P4B-03 (DNS mode) and P4B-04 (stale FACTORY_PROGRAM). The indexer reads its
// configuration once per process, so each case runs in a child process.
// Run: node --test target/tokenator-fix/audit-mythos/e/rc-e-indexer-config.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const here = path.dirname(fileURLToPath(import.meta.url))
const A = '0x' + 'd2'.repeat(32), B = '0x' + '72'.repeat(32), N = '0x' + 'c1'.repeat(32), EVIL = '0x' + '66'.repeat(32)
const run = (env) => {
  let text
  try { text = execFileSync(process.execPath, [path.join(here, 'recheck', '_config-child.mjs')], { env: { PATH: process.env.PATH, RPC_ENDPOINT: 'ws://127.0.0.1:9944', ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { return { exit: e.status, stderr: String(e.stderr).trim().slice(0, 200) } }
  return JSON.parse(text.split('RESULT ')[1])
}

test('P4B-04 fixed: a database that indexed factory B does not start with FACTORY_PROGRAM=A alone', () => {
  const row = JSON.stringify({ id: A, address: B })
  const stale = run({ FACTORY_PROGRAM: A, ROW: row, CHECK: `${A},${B}` })
  console.log(`RECHECK P4B-04 stale env: ${stale.error}`)
  assert.match(stale.error, /does not list/)
  const listed = run({ FACTORY_PROGRAM: `${N},${A},${B}`, ROW: row, CHECK: `${A},${B},${N},${EVIL}` })
  console.log(`RECHECK P4B-04 FACTORY_PROGRAM=new,A,B: accepts ${JSON.stringify(listed.accepts)}; row address ${listed.row.address.slice(0, 6)}`)
  assert.deepEqual(Object.values(listed.accepts), [true, true, true, false])
  const retired = run({ FACTORY_PROGRAM: N, FACTORY_PROGRAM_RETIRED: `${A},${B}`, ROW: row, CHECK: `${A},${B},${N}` })
  console.log(`RECHECK P4B-04 FACTORY_PROGRAM=new + RETIRED=A,B: accepts ${JSON.stringify(retired.accepts)}; row id ${retired.row.id.slice(0, 6)} address ${retired.row.address.slice(0, 6)}; log: ${retired.log[0]}`)
  assert.deepEqual(Object.values(retired.accepts), [false, false, true])
})

test('P4B-03 fixed: DNS mode needs https and never replaces the pinned factory', () => {
  const http = run({ DNS_API_URL: 'http://dns.example' })
  console.log(`RECHECK P4B-03 http DNS URL: exit ${http.exit} ${http.stderr}`)
  assert.equal(http.exit, 1)
  const forged = run({ DNS_API_URL: 'https://dns.example', DNS_ANSWER: EVIL, ROW: JSON.stringify({ id: B, address: B }), CHECK: `${B},${EVIL}` })
  console.log(`RECHECK P4B-03 forged DNS answer on a populated database: accepts ${JSON.stringify(forged.accepts)}; row address ${forged.row?.address?.slice(0, 6)}; ${forged.error ?? forged.log?.[0] ?? ''}`)
  assert.equal(forged.accepts['0x6666'], false)
  assert.equal(forged.row.address, B)
})
