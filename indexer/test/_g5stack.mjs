// G5 sub-review (indexer slice): starts the REAL `serve:prod` stack (gateway + one
// squid-graphql-server per lane + check.ts) against a REAL throwaway Postgres given by G5_PG_PORT
// (default: not set -> tests that need it are skipped), or against test/recheck/fake-pg.cjs.
// Also reports the RSS of the gateway and of each lane's server.
import { spawn, execFileSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const INDEXER = path.resolve(here, '..')
export const PG_PORT = process.env.G5_PG_PORT
export const PG_DB = process.env.G5_PG_DB ?? 'g5'

export async function startStack(port, env = {}, { realPg = true } = {}) {
  const logFile = path.join(os.tmpdir(), `g5-fakepg-${port}-${Date.now()}.log`)
  fs.writeFileSync(logFile, '')
  const db = realPg
    ? { DB_HOST: '127.0.0.1', DB_PORT: PG_PORT, DB_NAME: PG_DB, DB_USER: 'g5', DB_PASS: 'x' }
    : { DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'x', DB_USER: 'x', DB_PASS: 'x', NODE_OPTIONS: `--require ${path.join(here, 'recheck/fake-pg.cjs')}`, FAKE_PG_LOG: logFile }
  const child = spawn(process.execPath, ['lib/server/serve.js'], {
    cwd: INDEXER,
    env: { PATH: process.env.PATH, GQL_PORT: String(port), GQL_TRUST_PROXY_HOPS: '1', DEPLOY_ENV: 'production', ...db, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const lanes = env.GQL_TRUSTED_CLIENT_TOKEN ? 2 : 1
  const deadline = Date.now() + 30_000
  while ((out.match(/listening on port/g) ?? []).length < lanes) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`stack did not start:\n${out}`)
    await sleep(100)
  }
  await sleep(300)
  const rssKiB = (pid) => { try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) } catch { return NaN } }
  const kids = () => { try { return execFileSync('pgrep', ['-P', String(child.pid)]).toString().trim().split('\n').map(Number) } catch { return [] } }
  return {
    port,
    child,
    url: `http://127.0.0.1:${port}/graphql`,
    upstreamUrl: `http://127.0.0.1:${port + 1}/graphql`,
    output: () => out,
    alive: () => child.exitCode === null && child.signalCode === null,
    gatewayRssMiB: () => Math.round(rssKiB(child.pid) / 1024),
    laneRssMiB: () => kids().map((p) => Math.round(rssKiB(p) / 1024)),
    sql: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        await new Promise((r) => { child.once('exit', r); setTimeout(() => { child.kill('SIGKILL'); r() }, 7000) })
      }
      for (const p of kids()) { try { process.kill(p, 'SIGKILL') } catch {} }
      fs.rmSync(logFile, { force: true })
    },
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** POSTs and counts the response bytes without keeping them (first 300 bytes kept). */
export function postCount(url, body, headers = {}, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url)
    const started = Date.now()
    const data = typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, (res) => {
      let bytes = 0
      let head = ''
      res.on('data', (c) => { bytes += c.length; if (head.length < 300) head += c.toString('latin1').slice(0, 300 - head.length) })
      res.on('end', () => resolve({ status: res.statusCode, bytes, ms: Date.now() - started, head, request: Buffer.byteLength(data) }))
      res.on('error', (e) => resolve({ status: 'err', bytes, ms: Date.now() - started, head: String(e), request: Buffer.byteLength(data) }))
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('client timeout')))
    req.on('error', (e) => resolve({ status: 'err', bytes: 0, ms: Date.now() - started, head: String(e.message), request: Buffer.byteLength(data) }))
    req.end(data)
  })
}

export const codeOf = (r) => /"code":"([A-Z_]+)"/.exec(r.head)?.[1]
export const tally = (list) => list.reduce((a, r) => { const k = `${r.status}${codeOf(r) ? ' ' + codeOf(r) : ''}`; a[k] = (a[k] ?? 0) + 1; return a }, {})
