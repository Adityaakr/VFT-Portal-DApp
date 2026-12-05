// Ported from the re-check package (audit-mythos/e/_stack.mjs) into the indexer's tests.
// Re-check slice E: starts the REAL `serve:prod` stack of the fix tree (gateway + squid-graphql-server
// + src/server-extension/check.ts) on localhost, with Postgres replaced by fake-pg.cjs.
import { spawn } from 'node:child_process'
import path from 'node:path'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const INDEXER = path.resolve(here, '../..')

export async function startStack(port, env = {}) {
  const logFile = path.join(os.tmpdir(), `rc-e-fakepg-${port}-${Date.now()}.log`)
  fs.writeFileSync(logFile, '')
  const child = spawn(process.execPath, ['lib/server/serve.js'], {
    cwd: INDEXER,
    env: {
      PATH: process.env.PATH,
      GQL_PORT: String(port),
      GQL_TRUST_PROXY_HOPS: '0',
      // serve:prod refuses to start without it (RCE-12); a test that needs production says so.
      DEPLOY_ENV: 'development',
      DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'x', DB_USER: 'x', DB_PASS: 'x',
      NODE_OPTIONS: `--require ${path.join(here, 'fake-pg.cjs')}`,
      FAKE_PG_LOG: logFile,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const deadline = Date.now() + 20_000
  while (!/listening on port/.test(out)) {
    if (env.EXPECT_EXIT && child.exitCode !== null) return { exitCode: child.exitCode, output: () => out, stop: async () => {} }
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`stack did not start:\n${out}`)
    await sleep(100)
  }
  await sleep(200)
  return {
    port,
    upstreamPort: port + 1,
    url: `http://127.0.0.1:${port}/graphql`,
    upstreamUrl: `http://127.0.0.1:${port + 1}/graphql`,
    output: () => out,
    sql: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    clearSql: () => fs.writeFileSync(logFile, ''),
    async stop() {
      child.kill('SIGTERM')
      await new Promise((r) => { child.once('exit', r); setTimeout(() => { child.kill('SIGKILL'); r() }, 6000) })
      fs.rmSync(logFile, { force: true })
    },
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const post = (url, body, headers = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) })

/** A raw HTTP exchange on a socket: returns status line, headers and body text. */
export function raw(port, text, { holdMs = 0, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1')
    let data = ''
    const done = () => { clearTimeout(t); resolve(data) }
    const t = setTimeout(() => { s.destroy(); done() }, timeoutMs)
    s.on('connect', () => s.write(text))
    s.on('data', (d) => { data += d; if (!holdMs) { /* keep reading until close */ } })
    s.on('close', done)
    s.on('error', done)
    if (holdMs) setTimeout(() => s.destroy(), holdMs)
  })
}

/** Posts and counts the response bytes without keeping them. */
export function postCount(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const started = Date.now()
    import('node:http').then(({ default: http }) => {
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
        let bytes = 0
        let head = ''
        res.on('data', (c) => { bytes += c.length; if (head.length < 200) head += c.toString('latin1').slice(0, 200) })
        res.on('end', () => resolve({ status: res.statusCode, bytes, ms: Date.now() - started, head }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(body)
    })
  })
}
