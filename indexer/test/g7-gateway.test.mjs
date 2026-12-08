// G7-1 (Low; ported from the G7 review's Appendix A.2, 2026-12-08): the G5-E-02 server-time and
// byte budgets per network grouped only IPv6, so every IPv4 address was its own network and one
// IPv4 /24 held 256 times the server time of an IPv6 /48. G7 measured, on this stack with every
// SELECT taking 1 s: 64 addresses of one /24, each with 4 slow queries in flight for 45 s, left
// honest clients 17 answers and 32 `503 BUSY` after the first 15 s. With `networkOf` grouping an
// IPv4 address by its /24 (as the upload proxy groups reading slots), the /24 shares one network
// budget and the honest clients are served.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startStack, postCount, sleep, tally } from './_g5stack.mjs'

const TOKEN = 'g5-trusted-client-token-0123456789abcdef'
const slow = (n) => `{coins(limit:10,where:{transfers_some:{amount_gt:"${1000999999 + n}"}}){id}}`

test('G7-1 (fix): networkOf groups an IPv4 address by its /24', async () => {
  const { networkOf } = await import('../lib/server/gateway.js')
  assert.equal(networkOf('10.3.0.1'), '10.3.0.0/24')
  assert.equal(networkOf('10.3.0.254'), networkOf('10.3.0.1'))
  assert.notEqual(networkOf('10.3.1.1'), networkOf('10.3.0.1'))
  assert.equal(networkOf('2001:db8:1:2::/64'), '2001:db8:1::/48')
})

test('G7-1 (fix): 64 addresses of one IPv4 /24 no longer hold the public lane', async () => {
  const N = 64
  const T = 45_000
  const stack = await startStack(5701, { FAKE_PG_ROWS: '10', FAKE_PG_DELAY_MS: '1000', GQL_TRUSTED_CLIENT_TOKEN: TOKEN }, { realPg: false })
  try {
    const started = Date.now()
    const stopAt = started + T
    const attack = []
    let n = 1
    const attackers = Array.from({ length: N }, (_, c) =>
      Array.from({ length: 4 }, async () => {
        while (Date.now() < stopAt) {
          const r = await postCount(stack.url, { query: slow(n++) }, { 'x-forwarded-for': `10.3.0.${c + 1}` })
          r.at = Date.now() - started
          attack.push(r)
          if (r.status === 429 || r.status === 503) await sleep(1000)
        }
      }),
    ).flat()
    await sleep(1000)
    const honest = []
    let i = 0
    while (Date.now() < stopAt - 1000) {
      const r = await postCount(stack.url, { query: `{coins(limit:1,offset:${i % 10}){id}}` }, { 'x-forwarded-for': `10.4.${i >> 8}.${i & 255}` })
      r.at = Date.now() - started
      honest.push(r)
      i++
      await sleep(250)
    }
    await Promise.all(attackers)
    const late = honest.filter((r) => r.at > 15_000)
    console.log(`G7-1 ${N} IPv4 addresses of one /24 x 4 slow in flight, ${T / 1000} s: attack ${JSON.stringify(tally(attack))}; honest after 15 s ${JSON.stringify(tally(late))}`)
    assert.ok(late.length >= 10, `honest requests after 15 s: ${late.length}`)
    // Was (G7, before the fix): {"200":17,"503 BUSY":32}.
    assert.deepEqual(tally(late), { 200: late.length }, 'every honest request after the first 15 s is answered')
    assert.ok((tally(attack)['429 SERVER_TIME_BUDGET'] ?? 0) > 0, 'the /24 runs into its network budget')
  } finally {
    await stack.stop()
  }
})
