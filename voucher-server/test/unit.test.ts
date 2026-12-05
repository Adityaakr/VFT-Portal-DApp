import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blake2AsU8a, decodeAddress, signatureVerify } from '@polkadot/util-crypto'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Keyring } from '@polkadot/keyring'
import { stringToU8a, u8aToHex, u8aWrapBytes } from '@polkadot/util'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { healthy } from '../src/app.ts'
import { ReplayGuard, sponsorMessage, verifySponsorSignature } from '../src/auth.ts'
import { VARA_MAINNET_GENESIS, isDevChain, isDevSeed, isProduction, loadConfig, seedProblem } from '../src/config.ts'
import { DailyBudget, IssueLimiter, SlidingCap, StateFile, clientIp, ipBucket, normaliseAddress, proxyWarning } from '../src/rate-limit.ts'
import { Backoff, decide, isSettled, withTimeout } from '../src/keeper.ts'

const HOUR = 3600_000
// Public BIP-39 test vectors: valid checksums, never funded.
const ISSUER_WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const KEEPER_WORDS = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'

test('limiter allows one voucher per address per window', () => {
	let now = 1_000_000
	const limiter = new IssueLimiter(24 * HOUR, undefined, () => now)
	assert.equal(limiter.retryAfterMs('0xAB'), 0)
	limiter.record('0xAB', '0xv1')
	assert.equal(limiter.retryAfterMs('0xab'), 24 * HOUR, 'case-insensitive')
	now += 23 * HOUR
	assert.equal(limiter.retryAfterMs('0xab'), HOUR)
	now += HOUR
	assert.equal(limiter.retryAfterMs('0xab'), 0)
	assert.equal(limiter.lastVoucher('0xAB'), '0xv1')
})

test('addresses normalise from SS58 and hex, and reject junk', () => {
	const alice = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
	const hex = normaliseAddress(alice, (a) => decodeAddress(a))
	assert.equal(hex, '0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d')
	assert.equal(normaliseAddress(hex, (a) => decodeAddress(a)), hex)
	assert.equal(normaliseAddress('nope', (a) => decodeAddress(a)), undefined)
	assert.equal(normaliseAddress(42, (a) => decodeAddress(a)), undefined)
})

const launch = {
	state: 'Trading',
	step: 'WrapVara',
	ready_at: 100,
	fail_retryable: true,
	failed_since: null as number | null,
	graduation_timeout_blocks: 1000,
	busy: null as { stuck: boolean; expires_at: number } | null,
	lock: false,
	lock_expires_at: 0,
	liquidity_added: false,
	pre_add_balances: null as unknown,
}

test('keeper decides for every state', () => {
	assert.equal(decide({ ...launch, state: 'Trading' }, 150), 'none')
	assert.equal(decide({ ...launch, state: 'Graduating' }, 150), 'graduate')
	assert.equal(decide({ ...launch, state: 'Graduated' }, 150), 'none')
	assert.equal(decide({ ...launch, state: 'Aborted' }, 150), 'none')
	// Ready is always graduated: time alone never unwinds a launch that hit its target.
	assert.equal(decide({ ...launch, state: 'Ready' }, 150), 'graduate')
	assert.equal(decide({ ...launch, state: 'Ready' }, 1_000_000), 'graduate')
})

test('keeper retries a failed launch, then unwinds it only while that is still possible', () => {
	const failed = { ...launch, state: 'Failed', step: 'FindOrCreatePair', failed_since: 200 }
	assert.equal(decide(failed, 250), 'graduate')
	assert.equal(decide(failed, 1199), 'graduate', 'one block before the timeout')
	assert.equal(decide(failed, 1200), 'unwind')
	assert.equal(decide({ ...failed, fail_retryable: false }, 250), 'none')
	assert.equal(decide({ ...failed, fail_retryable: false }, 1200), 'unwind')
	for (const step of ['WrapVara', 'FindOrCreatePair', 'ApproveToken', 'ApproveWvara', 'AddLiquidity']) {
		assert.equal(decide({ ...failed, step }, 1200), 'unwind', step)
	}
	for (const step of ['BurnLp', 'UnlockTransfers', 'RevokeMinter', 'RevokeBurner', 'RevokeAdmin', 'Settle', 'Done']) {
		assert.equal(decide({ ...failed, step }, 5000), 'graduate', `${step} never unwinds`)
		assert.equal(decide({ ...failed, step, fail_retryable: false }, 5000), 'none', step)
	}
	// Liquidity that may have reached the pair cannot be pulled back.
	const adding = { ...failed, step: 'AddLiquidity' }
	assert.equal(decide({ ...adding, liquidity_added: true }, 1200), 'graduate')
	assert.equal(decide({ ...adding, pre_add_balances: ['1', '2'] }, 1200), 'graduate')
	assert.equal(decide({ ...failed, failed_since: null }, 5000), 'graduate', 'no failure block, no unwind')
})

test('keeper waits for locks and reconciles stuck trades in any state', () => {
	// Locks: held until they expire, then the step is resumed.
	assert.equal(decide({ ...launch, state: 'Graduating', lock: true, lock_expires_at: 400 }, 150), 'none')
	assert.equal(decide({ ...launch, state: 'Graduating', lock: true, lock_expires_at: 400 }, 400), 'graduate')
	// Trades in flight: reconciled once stuck or expired.
	const busy = { ...launch, busy: { stuck: false, expires_at: 300 } }
	assert.equal(decide(busy, 150), 'none')
	assert.equal(decide(busy, 300), 'reconcile')
	assert.equal(decide({ ...busy, busy: { stuck: true, expires_at: 300 } }, 150), 'reconcile')
	assert.equal(decide({ ...busy, state: 'Aborted', busy: { stuck: true, expires_at: 300 } }, 150), 'reconcile')
})

test('only finished launches with no trade in flight are skipped', () => {
	assert.equal(isSettled({ ...launch, state: 'Graduated' }), true)
	assert.equal(isSettled({ ...launch, state: 'Aborted' }), true)
	assert.equal(isSettled({ ...launch, state: 'Aborted', busy: { stuck: true, expires_at: 1 } }), false)
	for (const state of ['Trading', 'Ready', 'Graduating', 'Failed']) assert.equal(isSettled({ ...launch, state }), false)
})

test('sliding caps limit per key and recover after the window', () => {
	let now = 0
	const cap = new SlidingCap(3600_000, 2, () => now)
	assert.equal(cap.allow('1.2.3.4'), true)
	assert.equal(cap.allow('1.2.3.4'), true)
	assert.equal(cap.allow('1.2.3.4'), false)
	assert.equal(cap.allow('5.6.7.8'), true, 'other keys unaffected')
	now += 3600_001
	assert.equal(cap.allow('1.2.3.4'), true)
})

test('keeper backoff is per action, grows, and never gives up', () => {
	let now = 0
	const b = new Backoff(1000, 60_000, 3, () => now)
	assert.equal(b.ready('t:graduate'), true)
	b.failed('t:graduate')
	assert.equal(b.ready('t:graduate'), false)
	assert.equal(b.ready('t:unwind'), true, 'another action on the same launch is not held back')
	assert.equal(b.ready('u:graduate'), true, 'nor is another launch')
	now += 2000
	assert.equal(b.ready('t:graduate'), true)
	b.failed('t:graduate')
	assert.equal(b.alerting('t:graduate'), false)
	b.failed('t:graduate')
	assert.equal(b.failures('t:graduate'), 3)
	assert.equal(b.alerting('t:graduate'), true)
	now += 59_999
	assert.equal(b.ready('t:graduate'), false, 'parked for the long interval')
	now += 1
	assert.equal(b.ready('t:graduate'), true, 'but retried after it, for ever')
	b.failed('t:graduate')
	now += 60_000
	assert.equal(b.ready('t:graduate'), true)
	b.succeeded('t:graduate')
	assert.equal(b.failures('t:graduate'), 0)
	assert.equal(b.ready('t:graduate'), true)
})

test('a successful reconcile still waits out its minimum gap', () => {
	let now = 0
	const b = new Backoff(1000, 60_000, 3, () => now)
	b.failed('t:reconcile')
	b.succeeded('t:reconcile', 30_000)
	assert.equal(b.failures('t:reconcile'), 0)
	assert.equal(b.ready('t:reconcile'), false)
	assert.equal(b.ready('t:graduate'), true)
	now += 30_000
	assert.equal(b.ready('t:reconcile'), true)
})

test('withTimeout rejects slow promises', async () => {
	await assert.rejects(withTimeout(new Promise(() => {}), 10, 'slow'), /timed out/)
	assert.equal(await withTimeout(Promise.resolve(7), 10, 'fast'), 7)
})

const CHAIN = '0xfe1b4c55fd4d668101126434206571a7838a8b6b93a6d1b95d607e78e6c53763' as const
const LAUNCHPAD = `0x${'1a'.repeat(32)}` as const
const req = (address: `0x${string}`, timestamp: number) => ({ chain: CHAIN, launchpad: LAUNCHPAD, address, timestamp })

test('the sponsorship message is exactly what the frontend signs, bound to the chain and the launchpad (P4A-03)', () => {
	const address = '0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d'
	assert.equal(
		sponsorMessage(req(address, 1764700000000)),
		[
			'Tokenator gas sponsorship',
			'chain: 0xfe1b4c55fd4d668101126434206571a7838a8b6b93a6d1b95d607e78e6c53763',
			`launchpad: 0x${'1a'.repeat(32)}`,
			'address: 0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d',
			'timestamp: 1764700000000',
		].join('\n')
	)
})

test('a signature for another chain or another launchpad does not verify (P4A-03)', async () => {
	await cryptoWaitReady()
	const ts = 1764700000000
	const pair = new Keyring({ type: 'sr25519' }).addFromUri('//Alice')
	const address = u8aToHex(pair.publicKey)
	const signFor = (r: Parameters<typeof sponsorMessage>[0]) => u8aToHex(pair.sign(u8aWrapBytes(stringToU8a(sponsorMessage(r)))))
	const good = req(address, ts)
	assert.equal(verifySponsorSignature(good, signFor(good)), true)
	const staging = { ...good, launchpad: `0x${'2b'.repeat(32)}` as const }
	assert.equal(verifySponsorSignature(good, signFor(staging)), false, 'signed for another launchpad')
	const testnet = { ...good, chain: `0x${'52'.repeat(32)}` as const }
	assert.equal(verifySponsorSignature(good, signFor(testnet)), false, 'signed for another chain')
	// The text without the chain and launchpad lines (the old format) is refused too.
	const old = u8aToHex(pair.sign(u8aWrapBytes(stringToU8a(`Tokenator gas sponsorship\naddress: ${address}\ntimestamp: ${ts}`))))
	assert.equal(verifySponsorSignature(good, old), false, 'the old, unbound text')
	assert.equal(verifySponsorSignature({ ...good, chain: CHAIN.toUpperCase() as `0x${string}` }, signFor(good)), false, 'hex must be lowercase')
})

test('signatures verify wrapped and raw, for sr25519 and ed25519', async () => {
	await cryptoWaitReady()
	const ts = 1764700000000
	for (const type of ['sr25519', 'ed25519'] as const) {
		const pair = new Keyring({ type }).addFromUri('//Alice')
		const other = new Keyring({ type }).addFromUri('//Bob')
		const address = u8aToHex(pair.publicKey)
		const message = stringToU8a(sponsorMessage(req(address, ts)))
		// What a wallet's signRaw({ type: 'bytes' }) signs, and what a bare keyring signs.
		const wrapped = u8aToHex(pair.sign(u8aWrapBytes(message)))
		const raw = u8aToHex(pair.sign(message))
		assert.equal(verifySponsorSignature(req(address, ts), wrapped), true, `${type} wrapped`)
		assert.equal(verifySponsorSignature(req(address, ts), raw), true, `${type} raw`)
		assert.equal(verifySponsorSignature(req(address, ts + 1), wrapped), false, 'another timestamp')
		assert.equal(verifySponsorSignature(req(u8aToHex(other.publicKey), ts), wrapped), false, 'another address')
		assert.equal(verifySponsorSignature(req(address, ts), u8aToHex(other.sign(u8aWrapBytes(message)))), false, 'another signer')
	}
	const address = u8aToHex(new Keyring({ type: 'sr25519' }).addFromUri('//Alice').publicKey)
	for (const junk of [undefined, null, 42, '', '0x', '0x1234', 'zz'.repeat(64), `0x${'00'.repeat(64)}`, `0x${'0'.repeat(129)}`]) {
		assert.equal(verifySponsorSignature(req(address, ts), junk), false, String(junk))
	}
})

test('signatures carrying the MultiSignature type byte verify for their own scheme only (P4A-06)', async () => {
	await cryptoWaitReady()
	const ts = 1764700000000
	for (const [type, prefix, wrong] of [
		['sr25519', '01', '00'],
		['ed25519', '00', '01'],
	] as const) {
		const pair = new Keyring({ type }).addFromUri('//Alice')
		const address = u8aToHex(pair.publicKey)
		const sig = u8aToHex(pair.sign(u8aWrapBytes(stringToU8a(sponsorMessage(req(address, ts)))))).slice(2)
		assert.equal(verifySponsorSignature(req(address, ts), `0x${prefix}${sig}`), true, `${type} with its type byte`)
		assert.equal(verifySponsorSignature(req(address, ts), `0x${wrong}${sig}`), false, `${type} under the other type byte`)
	}
})

test('ECDSA signatures are refused, so junk cannot trigger public-key recovery (P4A-06, P4A-07)', async () => {
	await cryptoWaitReady()
	const ts = 1764700000000
	const pair = new Keyring({ type: 'ecdsa' }).addFromUri('//Alice')
	// What `signatureVerify` would accept for an ECDSA key: its blake2 account id as the address.
	const address = u8aToHex(blake2AsU8a(pair.publicKey))
	const message = u8aWrapBytes(stringToU8a(sponsorMessage(req(address, ts))))
	const sig = u8aToHex(pair.sign(message))
	assert.equal(signatureVerify(message, sig, address).isValid, true, 'the library itself accepts it')
	assert.equal(verifySponsorSignature(req(address, ts), sig), false, '65-byte ECDSA')
	assert.equal(verifySponsorSignature(req(address, ts), `0x02${sig.slice(2)}`), false, 'ECDSA with its type byte')
	// Junk of the ECDSA length is rejected before any cryptography.
	const started = performance.now()
	for (let i = 0; i < 200; i++) verifySponsorSignature(req(address, ts), `0x${'ab'.repeat(65)}`)
	assert.ok(performance.now() - started < 200, '200 junk 65-byte signatures are cheap to refuse')
})

test('a signed request is accepted once, and a full guard forgets its oldest entry (P4A-01)', () => {
	let now = 1_000_000
	const guard = new ReplayGuard(300_000, () => now, 2)
	assert.equal(guard.seen('0xa', now), false)
	assert.equal(guard.claim('0xa', now), true)
	assert.equal(guard.seen('0xa', now), true)
	assert.equal(guard.claim('0xa', now), false, 'replayed')
	assert.equal(guard.claim('0xa', now + 1), true, 'a new timestamp is a new request')
	// Full: the next caller is still served (the old guard refused everyone from here on).
	assert.equal(guard.claim('0xb', now), true, 'full: forget the oldest rather than refuse')
	assert.equal(guard.size, 2)
	assert.equal(guard.seen('0xa', now), false, 'the oldest entry went')
	assert.equal(guard.seen('0xa', now + 1), true)
	now += 300_002
	assert.equal(guard.seen('0xb', now - 300_002), false, 'expired entries no longer count')
	assert.equal(guard.claim('0xc', now), true)
})

test('client ip is taken from the right of X-Forwarded-For by hop count', () => {
	const socket = '10.0.0.9'
	assert.equal(clientIp('6.6.6.6', socket, 0), socket, 'no proxy: the header is ignored')
	assert.equal(clientIp('6.6.6.6, 1.2.3.4', socket, 1), '1.2.3.4', 'the spoofed left entry is ignored')
	assert.equal(clientIp('6.6.6.6, 1.2.3.4, 10.0.0.2', socket, 2), '1.2.3.4')
	assert.equal(clientIp(['6.6.6.6', '1.2.3.4'], socket, 1), '1.2.3.4', 'repeated headers')
	assert.equal(clientIp(undefined, socket, 1), socket, 'no header: the socket')
	assert.equal(clientIp('1.2.3.4', socket, 2), socket, 'header shorter than the proxy chain: the socket')
	assert.equal(clientIp('6.6.6.6, not-an-ip', socket, 1), undefined)
	assert.equal(clientIp('1.2.3.4, <script>', socket, 1), undefined)
	assert.equal(clientIp(undefined, undefined, 0), undefined)
	assert.equal(clientIp(undefined, 'fe80::1%eth0', 0), 'fe80::1', 'zone id dropped')
	assert.equal(clientIp('2001:db8::1', socket, 1), '2001:db8::1')
	// Ports appended by some proxies no longer turn every request into a 400 (P4A-04).
	assert.equal(clientIp('6.6.6.6, 198.51.100.7:51234', socket, 1), '198.51.100.7')
	assert.equal(clientIp('[2001:db8::7]:443', socket, 1), '2001:db8::7')
	assert.equal(clientIp(undefined, '198.51.100.7:80', 0), '198.51.100.7')
})

test('a TRUST_PROXY_HOPS that does not match the proxies is reported (P4A-04)', () => {
	assert.equal(proxyWarning(undefined, 0), undefined, 'no proxy, no header')
	assert.equal(proxyWarning('1.2.3.4', 1), undefined, 'one proxy, one entry')
	assert.equal(proxyWarning('6.6.6.6, 1.2.3.4', 1), undefined, 'a client-sent entry on the left is expected')
	assert.equal(proxyWarning('1.2.3.4', 0)?.kind, 'unexpected-header')
	assert.match(proxyWarning('1.2.3.4', 0)!.message, /shares one per-IP bucket/)
	assert.equal(proxyWarning(undefined, 1)?.kind, 'short-header')
	assert.equal(proxyWarning('1.2.3.4', 2)?.kind, 'short-header')
	assert.ok(!proxyWarning('203.0.113.9', 0)!.message.includes('203.0.113.9'), 'no address is logged')
})

test('ipv6 is bucketed by /56, ipv4 by address (M-20)', () => {
	assert.equal(ipBucket('1.2.3.4'), '1.2.3.4')
	assert.equal(ipBucket('::ffff:1.2.3.4'), '1.2.3.4', 'mapped ipv4')
	assert.equal(ipBucket('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:0::/56')
	assert.equal(ipBucket('2001:db8:1:2::1'), '2001:db8:1:0::/56')
	assert.equal(ipBucket('2001:0DB8:0001:0002::ffff'), '2001:db8:1:0::/56', 'case and leading zeros')
	assert.equal(ipBucket('2001:db8::1'), '2001:db8:0:0::/56')
	assert.equal(ipBucket('2001:db8:1:ab12::1'), '2001:db8:1:ab00::/56')
	// The 256 /64s of one /56 (what one subscriber usually gets) share a single bucket.
	const buckets = new Set<string>()
	for (let i = 0; i < 256; i++) buckets.add(ipBucket(`2001:db8:77:${(0x4400 + i).toString(16)}::1`))
	assert.equal(buckets.size, 1, 'one /56, one bucket')
	assert.equal(ipBucket('2001:db8:1:100::1') === ipBucket('2001:db8:1:ff::1'), false, 'neighbouring /56')
	assert.equal(ipBucket('::1'), '0:0:0:0::/56')
	assert.equal(ipBucket('fe80::'), 'fe80:0:0:0::/56')
})

test('voucher defaults are short and small (M-20, V2-04)', () => {
	const cfg = loadConfig({
		LAUNCHPAD_ADDRESS: `0x${'ab'.repeat(32)}`,
		ISSUER_SEED: ISSUER_WORDS,
		KEEPER_SEED: KEEPER_WORDS,
	})
	// Was 100 (five minutes): the chain's minimum, one minute, bounds what a voucher pays for (RCD-08).
	assert.equal(cfg.durationBlocks, 20, 'about one minute')
	// Was 3: one voucher per network per hour, so a float walked through wallets gets one (RCD-08).
	assert.equal(cfg.perIpPerHour, 1)
	assert.equal(cfg.globalPerHour, 30)
	assert.equal(cfg.dailyBudgetPlanck, 700n * 10n ** 12n)
	assert.equal(cfg.maxVoucherPlanck, 20n * 10n ** 12n)
	assert.throws(() =>
		loadConfig({ LAUNCHPAD_ADDRESS: `0x${'ab'.repeat(32)}`, ISSUER_SEED: ISSUER_WORDS, KEEPER_SEED: KEEPER_WORDS, VOUCHER_DURATION_BLOCKS: '28800' })
	)
})

test('the limiter map is capped and peeking does not record', () => {
	let now = 0
	const cap = new SlidingCap(3600_000, 1, () => now, 3)
	assert.equal(cap.hasRoom('a'), true)
	assert.equal(cap.size, 0, 'hasRoom records nothing')
	for (const k of ['a', 'b', 'c']) assert.equal(cap.allow(k), true)
	assert.equal(cap.hasRoom('a'), false)
	assert.equal(cap.allow('a'), false)
	assert.equal(cap.allow('d'), true)
	assert.equal(cap.size, 3, 'the oldest key was evicted')
	assert.equal(cap.hasRoom('a'), true)
	assert.equal(cap.hasRoom('d'), false)
	assert.equal(cap.allow('e'), true)
	assert.equal(cap.size, 3)
	assert.equal(cap.hasRoom('b'), true, 'least recently used goes first')
	assert.equal(cap.hasRoom('d'), false)
})

test('the daily budget is a hard cap that resets at UTC midnight', () => {
	let now = Date.UTC(2026, 0, 1, 23, 0)
	const slot = { day: '', spent: '0' }
	let saves = 0
	const budget = new DailyBudget(100n, slot, () => saves++, () => now)
	assert.equal(budget.covers(100n), true)
	budget.spend(60n)
	assert.equal(budget.covers(40n), true)
	assert.equal(budget.covers(41n), false)
	budget.spend(40n)
	assert.equal(budget.covers(1n), false)
	budget.refund(40n)
	assert.equal(budget.covers(40n), true)
	assert.deepEqual(slot, { day: '2026-01-01', spent: '60' })
	assert.equal(saves, 3, 'every change is persisted')
	now += 3600_000
	assert.equal(budget.covers(100n), true, 'a new day')
	budget.refund(40n)
	assert.deepEqual(slot, { day: '2026-01-02', spent: '0' }, 'a refund never goes below zero')
})

test('the state file survives restarts, is written atomically and prunes old entries', () => {
	const dir = mkdtempSync(join(tmpdir(), 'voucher-state-'))
	const file = join(dir, 'state.json')
	let now = 1_000_000
	const store = new StateFile(file)
	const limiter = new IssueLimiter(24 * HOUR, store, () => now)
	limiter.record('0xAA', '0xv1')
	store.data.vouchers.push({ id: '0xv1', spender: '0xaa', expiry: 700 })
	new DailyBudget(100n, store.data.budget, () => store.save(), () => now).spend(7n)
	assert.deepEqual(readdirSync(dir), ['state.json'], 'no temp file left behind')

	const reopened = new StateFile(file)
	assert.equal(reopened.ok, true)
	assert.equal(new IssueLimiter(24 * HOUR, reopened, () => now).retryAfterMs('0xaa'), 24 * HOUR)
	assert.deepEqual(reopened.data.vouchers, [{ id: '0xv1', spender: '0xaa', expiry: 700 }])
	assert.equal(reopened.data.budget.spent, '7')

	now += 24 * HOUR
	const later = new StateFile(file)
	new IssueLimiter(24 * HOUR, later, () => now).record('0xBB', '0xv2')
	assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).issued), ['0xbb'], 'expired entry pruned')
	assert.equal(later.data.vouchers.length, 1, 'voucher records are kept until revoked')
})

test('the old state format is still read', () => {
	const file = join(mkdtempSync(join(tmpdir(), 'voucher-state-')), 'state.json')
	writeFileSync(file, JSON.stringify({ '0xaa': { at: 500, voucherId: '0xv1' } }))
	const store = new StateFile(file)
	assert.equal(store.ok, true)
	assert.equal(new IssueLimiter(24 * HOUR, store, () => 1000).lastVoucher('0xAA'), '0xv1')
	assert.deepEqual(store.data.vouchers, [])
})

test('a corrupt state file disables issuing instead of crashing or resetting', () => {
	for (const content of ['{ "issued": ', '[]', '"x"', '{"issued":{"0xaa":{"at":"soon"}}}', '{"issued":{},"budget":{"day":"","spent":"1e9"}}']) {
		const file = join(mkdtempSync(join(tmpdir(), 'voucher-state-')), 'state.json')
		writeFileSync(file, content)
		const logs: string[] = []
		const store = new StateFile(file, (m) => logs.push(m))
		assert.equal(store.ok, false, content)
		assert.match(logs[0], /ALERT/)
		assert.throws(() => store.save(), /unusable/)
		assert.equal(readFileSync(file, 'utf8'), content, 'the bad file is left for the operator')
	}
	const logs: string[] = []
	assert.equal(new StateFile(join(tmpdir(), 'no-such-dir-voucher', 'state.json'), (m) => logs.push(m)).ok, false)
	assert.equal(logs.filter((l) => l.includes('ALERT')).length, 1, 'an unwritable path is caught at startup')
})

test('config fails closed', () => {
	const good = {
		LAUNCHPAD_ADDRESS: `0x${'ab'.repeat(32)}`,
		ISSUER_SEED: ISSUER_WORDS,
		KEEPER_SEED: KEEPER_WORDS,
	}
	const cfg = loadConfig(good)
	assert.equal(cfg.proxyHops, 0)
	assert.equal(cfg.dailyBudgetPlanck, 700n * 10n ** 12n)
	assert.equal(cfg.launchGas, 120_000_000_000n)
	assert.equal(loadConfig({ ...good, TRUST_PROXY: 'true' }).proxyHops, 1, 'legacy flag')
	assert.equal(loadConfig({ ...good, TRUST_PROXY: 'true', TRUST_PROXY_HOPS: '2' }).proxyHops, 2)
	assert.equal(loadConfig({ ...good, ISSUER_FLOOR_VARA: '0.5' }).issuerFloorPlanck, 5n * 10n ** 11n)
	const bad: Array<Record<string, string>> = [
		{ LAUNCHPAD_ADDRESS: '' },
		{ LAUNCHPAD_ADDRESS: `0x${'AB'.repeat(32)}` },
		{ LAUNCHPAD_ADDRESS: '0x1234' },
		{ LAUNCHPAD_ADDRESS: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY' },
		{ ISSUER_SEED: '' },
		{ KEEPER_SEED: ' ' },
		// Short strings would be padded into a guessable raw seed (P4A-10).
		{ ISSUER_SEED: 'changeme' },
		{ KEEPER_SEED: 'TODO' },
		{ ISSUER_SEED: 'x'.repeat(32) },
		{ ISSUER_SEED: 'legal winner thank year wave sausage worth useful legal winner thank thank' },
		{ KEEPER_SEED: `0x${'ab'.repeat(31)}` },
		{ LAUNCH_GAS: 'abc' },
		{ LAUNCH_GAS: '1e12' },
		{ LAUNCH_GAS: '999999999999999' },
		{ VOUCHER_DURATION_BLOCKS: '0' },
		{ VOUCHER_DURATION_BLOCKS: '600.5' },
		{ RATE_LIMIT_HOURS: '-1' },
		{ RATE_LIMIT_HOURS: 'NaN' },
		{ PER_IP_PER_HOUR: '0' },
		{ GLOBAL_PER_HOUR: 'Infinity' },
		{ ISSUER_FLOOR_VARA: '-5' },
		{ DAILY_BUDGET_VARA: '0' },
		{ MAX_VOUCHER_VARA: '100000' },
		{ PORT: '70000' },
		{ KEEPER_INTERVAL_MS: '10' },
		{ KEEPER_MAX_GAS: '0' },
		{ KEEPER_DAILY_BUDGET_VARA: 'lots' },
		{ TRUST_PROXY: 'yes' },
		{ TRUST_PROXY_HOPS: '-1' },
		{ TRUST_PROXY_HOPS: '50' },
		{ ALLOWED_ORIGINS: '*' },
		{ ALLOWED_ORIGINS: 'https://tokenator.app/path' },
	]
	for (const override of bad) assert.throws(() => loadConfig({ ...good, ...override }), Error, JSON.stringify(override))
})

test('dev seeds are recognised and allowed only on dev chains', () => {
	assert.equal(isDevSeed('//Alice'), true)
	assert.equal(isDevSeed('//Bob//stash'), true)
	assert.equal(isDevSeed('bottom drive obey lake curtain smoke basket hold race lonely fit walk//Alice'), true)
	assert.equal(isDevSeed('legal winner thank year wave sausage worth useful legal winner thank yellow'), false)
	// Decided by the chain's own type and genesis, not by the node's address (P4A-10).
	const devGenesis = `0x${'12'.repeat(32)}`
	assert.equal(isDevChain('Development', devGenesis), true)
	assert.equal(isDevChain('Local', devGenesis), true)
	assert.equal(isDevChain('Live', devGenesis), false, 'a public network')
	assert.equal(isDevChain('Custom', devGenesis), false)
	assert.equal(isDevChain('Development', VARA_MAINNET_GENESIS), false, 'mainnet never counts as dev')
	assert.equal(isDevChain('Development', VARA_MAINNET_GENESIS.toUpperCase().replace('0X', '0x')), false)
})

test('hot-wallet seeds must be real mnemonics or 32-byte hex (P4A-10)', () => {
	assert.equal(seedProblem(ISSUER_WORDS), undefined)
	assert.equal(seedProblem(`${ISSUER_WORDS}//keeper`), undefined, 'with a derivation path')
	assert.equal(seedProblem(`0x${'ab'.repeat(32)}`), undefined)
	assert.equal(seedProblem('//Alice'), undefined, 'dev seeds pass here; the chain check refuses them off dev chains')
	for (const weak of ['changeme', 'TODO', 'a'.repeat(32), 'correct horse battery staple', `0x${'ab'.repeat(16)}`]) {
		assert.match(seedProblem(weak) ?? '', /mnemonic/, weak)
	}
})

test('a missing state file is reported, and in production disables issuing until initialised (P4A-05)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'voucher-state-'))
	const file = join(dir, 'state.json')
	const logs: string[] = []
	const prod = new StateFile(file, (m) => logs.push(m), { requireExisting: true })
	assert.equal(prod.ok, false, 'fails closed')
	assert.equal(prod.missing, true)
	assert.match(logs[0], /ALERT .*does not exist.*STATE_FILE_INIT=yes/)
	assert.deepEqual(readdirSync(dir), [], 'nothing was created behind the operator')
	assert.throws(() => prod.save(), /unusable/)

	const first = new StateFile(file, (m) => logs.push(m))
	assert.equal(first.ok, true, 'the first start (or dev) goes on')
	assert.match(logs[1], /WARNING .*does not exist/)
	assert.deepEqual(readdirSync(dir), ['state.json'])

	const later = new StateFile(file, (m) => logs.push(m), { requireExisting: true })
	assert.equal(later.ok, true, 'an existing file is fine in production')
	assert.equal(later.missing, false)
	assert.equal(logs.length, 2, 'and is not reported')

	const base = { LAUNCHPAD_ADDRESS: `0x${'ab'.repeat(32)}`, ISSUER_SEED: ISSUER_WORDS, KEEPER_SEED: KEEPER_WORDS }
	assert.equal(loadConfig({ ...base, MODE: 'both', NODE_ENV: 'production' }).production, true)
	assert.equal(loadConfig(base).production, false)
	assert.equal(loadConfig({ ...base, STATE_FILE_INIT: 'yes' }).stateFileInit, true)
	assert.throws(() => loadConfig({ ...base, STATE_FILE_INIT: 'true' }), /yes or no/)
})

test('contested attempts never grow the backoff; own failures get fast retries first (H-01)', () => {
	let now = 0
	const b = new Backoff(1000, 60_000, 12, () => now, 2)
	for (let i = 0; i < 20; i++) {
		b.contended('t:graduate')
		assert.equal(b.ready('t:graduate'), true, `contested attempt ${i}: retry at once`)
	}
	assert.equal(b.failures('t:graduate'), 0)
	b.failed('t:graduate')
	assert.equal(b.ready('t:graduate'), true, 'fast retry 1')
	b.failed('t:graduate')
	assert.equal(b.ready('t:graduate'), true, 'fast retry 2')
	b.failed('t:graduate')
	assert.equal(b.ready('t:graduate'), false, 'then the backoff')
	now += 2000
	assert.equal(b.ready('t:graduate'), true)
	b.reset('t:graduate')
	assert.equal(b.failures('t:graduate'), 0)
})

test('MODE splits the API and the keeper into processes that each hold one key (M-19)', () => {
	const lp = { LAUNCHPAD_ADDRESS: `0x${'ab'.repeat(32)}` }
	// Default: both, as before, and both seeds are required.
	const both = loadConfig({ ...lp, ISSUER_SEED: ISSUER_WORDS, KEEPER_SEED: KEEPER_WORDS })
	assert.equal(both.mode, 'both')
	assert.throws(() => loadConfig({ ...lp, ISSUER_SEED: ISSUER_WORDS }), /KEEPER_SEED is required/)
	// The API process needs no keeper key, and does not read one even if it is set.
	const apiOnly = loadConfig({ ...lp, MODE: 'api', ISSUER_SEED: ISSUER_WORDS, KEEPER_SEED: KEEPER_WORDS })
	assert.equal(apiOnly.mode, 'api')
	assert.equal(apiOnly.keeperSeed, undefined)
	assert.equal(loadConfig({ ...lp, MODE: 'api', ISSUER_SEED: ISSUER_WORDS }).issuerSeed, ISSUER_WORDS)
	// The keeper process needs no issuer key.
	const keeperOnly = loadConfig({ ...lp, MODE: 'keeper', KEEPER_SEED: KEEPER_WORDS, KEEPER_STATE_FILE: '/data/keeper.json' })
	assert.equal(keeperOnly.issuerSeed, undefined)
	assert.equal(keeperOnly.keeperStateFile, '/data/keeper.json')
	assert.throws(() => loadConfig({ ...lp, MODE: 'keeper', ISSUER_SEED: ISSUER_WORDS }), /KEEPER_SEED is required/)
	assert.throws(() => loadConfig({ ...lp, MODE: 'all', ISSUER_SEED: ISSUER_WORDS, KEEPER_SEED: KEEPER_WORDS }), /MODE must be/)
	// Two processes on one state file would overwrite each other.
	assert.throws(
		() => loadConfig({ ...lp, MODE: 'keeper', KEEPER_SEED: KEEPER_WORDS, STATE_FILE: '/data/s.json', KEEPER_STATE_FILE: '/data/s.json' }),
		/must be different/
	)
})

test('/health ok depends only on the parts the process runs (M-19)', () => {
	const fresh = { connected: true, keeperTickAgeMs: 1000, keeperMs: 6000 }
	const stale = { connected: true, keeperTickAgeMs: null, keeperMs: 6000 }
	assert.equal(healthy('api', stale), true, 'an API process does not wait for a keeper it does not run')
	assert.equal(healthy('keeper', stale), false)
	assert.equal(healthy('both', stale), false)
	assert.equal(healthy('keeper', fresh), true)
	assert.equal(healthy('both', { ...fresh, keeperTickAgeMs: 300_001 }), false)
	assert.equal(healthy('api', { ...fresh, connected: false }), false)
	// A keeper that cannot pay for its next message is not healthy (P4A-09).
	assert.equal(healthy('keeper', { ...fresh, keeperCanSend: false }), false)
	assert.equal(healthy('both', { ...fresh, keeperCanSend: true }), true)
	assert.equal(healthy('api', { ...fresh, keeperCanSend: false }), true)
})

test('production safeguards: NODE_ENV=production, or any chain that is not a dev chain (R-08)', () => {
	const devGenesis = `0x${'11'.repeat(32)}`
	assert.equal(isProduction(false, 'Development', devGenesis), false, 'gear --dev')
	assert.equal(isProduction(false, 'Local', devGenesis), false)
	assert.equal(isProduction(true, 'Development', devGenesis), true, 'asked for')
	assert.equal(isProduction(false, 'Live', devGenesis), true, 'a public chain without NODE_ENV')
	assert.equal(isProduction(false, 'Development', VARA_MAINNET_GENESIS), true, 'mainnet that calls itself a dev chain')
})
