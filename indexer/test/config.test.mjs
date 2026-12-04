// Environment validation (node --test, no DB needed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
process.env.RPC_ENDPOINT ??= 'ws://127.0.0.1:9944'
process.env.FACTORY_PROGRAM ??= '0x' + '01'.repeat(32)
const { ConfigError, describeConfig, loadConfig } = await import('../lib/config.js')

const FACTORY = '0x' + 'f1'.repeat(32), LP = '0x' + 'ab'.repeat(32)
const base = { RPC_ENDPOINT: 'ws://x', FACTORY_PROGRAM: FACTORY }

test('program ids are lower-cased and validated', () => {
  const c = loadConfig({ ...base, FACTORY_PROGRAM: FACTORY.toUpperCase().replace('0X', '0x'), LAUNCHPAD_PROGRAM: '0x' + 'AB'.repeat(32) })
  assert.equal(c.factoryProgram, FACTORY)
  assert.equal(c.launchpadProgram, LP)
  for (const bad of ['0x01', 'ab'.repeat(32), '0x' + 'zz'.repeat(32), LP + '00', 'off']) {
    assert.throws(() => loadConfig({ ...base, LAUNCHPAD_PROGRAM: bad }), (e) => e instanceof ConfigError && /LAUNCHPAD_PROGRAM/.test(e.message), bad)
    assert.throws(() => loadConfig({ ...base, FACTORY_PROGRAM: bad }), (e) => e instanceof ConfigError && /FACTORY_PROGRAM/.test(e.message), bad)
  }
})

test('launchpad is optional; DNS is off unless DNS_API_URL is set', () => {
  const c = loadConfig(base)
  assert.equal(c.launchpadProgram, undefined)
  assert.equal(c.dnsApiUrl, undefined)
  assert.equal(loadConfig({ ...base, LAUNCHPAD_PROGRAM: '' }).launchpadProgram, undefined)
  assert.equal(loadConfig({ ...base, DNS_API_URL: 'off' }).dnsApiUrl, undefined)
  assert.equal(loadConfig({ ...base, DNS_API_URL: 'https://dns.example/' }).dnsApiUrl, 'https://dns.example')
  assert.throws(() => loadConfig({ ...base, DNS_API_URL: 'ftp://x' }), ConfigError)
})

test('DNS_API_URL must be https (P4B-03)', () => {
  for (const bad of ['http://dns.example', 'HTTP://dns.example', 'https://', 'dns.example'])
    assert.throws(() => loadConfig({ RPC_ENDPOINT: 'ws://x', DNS_API_URL: bad }), (e) => e instanceof ConfigError && /https:\/\//.test(e.message), bad)
  assert.equal(loadConfig({ RPC_ENDPOINT: 'ws://x', DNS_API_URL: 'HTTPS://dns.example' }).dnsApiUrl, 'HTTPS://dns.example')
})

test('FACTORY_PROGRAM takes a list of live factories; FACTORY_PROGRAM_RETIRED the dropped ones (P4B-04)', () => {
  const OTHER = '0x' + '72'.repeat(32)
  const c = loadConfig({ ...base, FACTORY_PROGRAM: ` ${FACTORY}, ${OTHER.toUpperCase().replace('0X', '0x')},${FACTORY} `, FACTORY_PROGRAM_RETIRED: LP })
  assert.equal(c.factoryProgram, FACTORY)
  assert.deepEqual(c.factoryPrograms, [FACTORY, OTHER])
  assert.deepEqual(c.retiredFactoryPrograms, [LP])
  assert.match(describeConfig(c), new RegExp(`factory: ${FACTORY}, ${OTHER} \\(FACTORY_PROGRAM`))
  assert.deepEqual(loadConfig(base).retiredFactoryPrograms, [])
  assert.throws(() => loadConfig({ ...base, FACTORY_PROGRAM: `${FACTORY},0x01` }), ConfigError)
  assert.throws(() => loadConfig({ ...base, FACTORY_PROGRAM_RETIRED: 'x' }), ConfigError)
})

test('a factory needs FACTORY_PROGRAM or an explicit DNS_API_URL', () => {
  assert.throws(() => loadConfig({ RPC_ENDPOINT: 'ws://x' }), (e) => e instanceof ConfigError && /FACTORY_PROGRAM/.test(e.message))
  const c = loadConfig({ RPC_ENDPOINT: 'ws://x', DNS_API_URL: 'https://dns.example' })
  assert.equal(c.factoryProgram, undefined)
  assert.match(describeConfig(c), /launchpad: disabled; factory: resolved by DNS name "tokenator.club" at https:\/\/dns.example, pinned after the first answer/)
})

test('the startup line names the active programs', () => {
  assert.equal(describeConfig(loadConfig({ ...base, LAUNCHPAD_PROGRAM: LP })), `[config] launchpad: ${LP}; factory: ${FACTORY} (FACTORY_PROGRAM, DNS not used)`)
})

test('MAX_TRANSFER_RECIPIENTS of earlier versions is ignored and said so (M-23)', () => {
  assert.equal(loadConfig(base).ignoredTransferRecipientCap, false)
  assert.equal('maxTransferRecipients' in loadConfig(base), false)
  const c = loadConfig({ ...base, MAX_TRANSFER_RECIPIENTS: '50' })
  assert.equal(c.ignoredTransferRecipientCap, true)
  assert.match(describeConfig(c), /MAX_TRANSFER_RECIPIENTS is ignored, every recipient is indexed/)
})
