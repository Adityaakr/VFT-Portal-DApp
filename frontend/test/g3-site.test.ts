// G3 review (2026-12-08), site stream: the frontend cases of Appendix B
// (`frontend/test/g3_disclosures_vs_contract.test.ts`) that this stream owns, turned into
// regressions. Each one passed in G3 while the gap existed; here it asserts the gap is closed.
// The four launch-terms sentences of LAUNCH_FEE_AND_CAPS (N-4) belong to the lead stream.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { applicableLaunchTermChanges, describeAdminChange } from '@/lib/curve/admin-changes'
import {
	GRADUATION_DELAY_RISK,
	RECLAIMED_SHARE_LABEL,
	STUCK_POOL_RISK,
	graduationTermsText,
	reclaimText,
	stuckUnwindText,
} from '@/lib/curve/disclosures'
import { frozenTermsMismatch, parseLaunchpadConfig, termsKey } from '@/lib/curve/terms'
import { termsText } from '@/lib/terms'
import { ResponseCache, TokenBucket } from '@/lib/indexer/server-cache'
import { ClassicSpawnPendingError, spawnPendingFor, spawnResolutionText } from '@/lib/sails/classic-tx'
import { makeLaunch } from './fixtures/launch'

const DAY_BLOCKS = 28_800
const VARA = BigInt(10) ** BigInt(12)
const SRC = join(__dirname, '../src')
const src = (file: string) => readFileSync(join(SRC, file), 'utf8')
const files = (dir: string): string[] =>
	readdirSync(dir).flatMap((f) => {
		const p = join(dir, f)
		return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : []
	})

const raw = {
	raise_target_vara: '1414000000000000000',
	graduation_fee_vara: '235666000000000000',
	pair_creation_fee_vara: '1000000000000',
	fee_bps: 100,
	creator_fee_bps: 50,
	graduation_creator_share_bps: 5000,
	min_trade_vara: '1000000000000',
	total_supply: '0x033b2e3c9fd0803ce8000000',
	curve_supply: '0x0295be96e640669720000000',
	token_decimals: 18,
	graduation_timeout_blocks: 1200,
	addrs: { treasury: `0x${'a'.repeat(64)}` },
	launch_fee_vara: '10000000000000',
	snipe_window_blocks: 20,
	snipe_max_buy_bps: 100,
	creator_max_bps: 1000,
	graduation: { listing_deadline_blocks: 7 * DAY_BLOCKS, stuck_timeout_blocks: 7 * DAY_BLOCKS, pair_settle_blocks: 313 },
}

describe('G3-FE-04: the graduation terms are part of what a creator reviews and signs', () => {
	const change = { Graduation: { listing_deadline_blocks: 30 * DAY_BLOCKS, stuck_timeout_blocks: 30 * DAY_BLOCKS, pair_settle_blocks: 400 } }

	it('the queued Graduation change is described with its values, all three for new launches only (N-6)', () => {
		expect(describeAdminChange(change)).toBe(
			'Graduation terms for new launches: listing deadline 864,000 blocks after the curve sells out, stuck timeout 864,000 blocks, wait for a RivrDEX pair to settle a deposit 400 blocks'
		)
	})

	it('an applicable Graduation change stops the site from signing a launch, like the other new-launch terms', () => {
		const q = [{ id: 1, change, eta: 10, expires_at: 10 + 14 * DAY_BLOCKS }]
		expect(applicableLaunchTermChanges(q, 100).map((c) => c.id)).toEqual(['1'])
	})

	it('the listing deadline, the stuck timeout and (frozen per launch since G3 N-6) the pair settle wait are in the reviewed terms key', () => {
		const base = termsKey(parseLaunchpadConfig(raw))
		for (const g of [
			{ ...raw.graduation, listing_deadline_blocks: 600 },
			{ ...raw.graduation, stuck_timeout_blocks: 1201 },
			{ ...raw.graduation, pair_settle_blocks: 400 },
		])
			expect(termsKey(parseLaunchpadConfig({ ...raw, graduation: g }))).not.toBe(base)
	})

	it('a launch that froze other graduation terms says so after the launch', () => {
		const t = parseLaunchpadConfig(raw)
		const l = makeLaunch({ graduation_timeout_blocks: 1200, fee_bps: 100, creator_fee_bps: 50, graduation_creator_share_bps: 5000, graduation_fee: BigInt(raw.graduation_fee_vara), launch_fee: BigInt(raw.launch_fee_vara) })
		const frozen = { ...l, pool_vara: BigInt(0), listing_deadline_blocks: 600, stuck_timeout_blocks: 1201 }
		const out = frozenTermsMismatch(t, frozen)
		expect(out).toContain('listing deadline')
		expect(out).toContain('stuck timeout')
	})

	it('the launch screen and the token page show each launch’s own figures', () => {
		expect(graduationTermsText({ graduationTimeoutBlocks: DAY_BLOCKS, listingDeadlineBlocks: 7 * DAY_BLOCKS, stuckTimeoutBlocks: 7 * DAY_BLOCKS })).toBe(
			'if a graduation step fails before the pool reaches RivrDEX, anyone can unwind 28,800 blocks (about 24 hours) after the first failure · if the pool has not reached RivrDEX 201,600 blocks (about 7 days) after the curve sold out, later by any blocks a graduation call that could not finish held the launch, it is no longer listed and anyone can unwind · if the RivrDEX pair keeps the pool, anyone can unwind 201,600 blocks (about 7 days) after that, or at once if the pool has been booked back in full'
		)
		expect(src('components/sections/tokens/create-token/confirm.tsx')).toMatch(/label="Graduation deadlines"[\s\S]{0,80}graduationTermsText\(curveConfig\)/)
		const view = src('components/sections/tokens/curve/curve-token-view.tsx')
		expect(view).toMatch(/'Listing deadline',[\s\S]{0,80}launch\.listing_deadline_blocks/)
		expect(view).toMatch(/'Stuck timeout', `\$\{Number\(launch\.stuck_timeout_blocks\)/)
	})

	it('the hashed terms no longer state a fixed 7 days as the rule, only as the default', () => {
		expect(GRADUATION_DELAY_RISK).not.toMatch(/7 days after it sold out, anyone can unwind/)
		expect(GRADUATION_DELAY_RISK).toMatch(/7 days after it sold out with the default settings, later by any such blocks; the launch screen and the token page show each launch’s own/)
		expect(STUCK_POOL_RISK).toMatch(/7 days with the default settings/)
		expect(termsText()).toMatch(/Each launch keeps the graduation timeout, listing deadline and stuck timeout it was created with/)
	})
})

describe('G3-FE-07 / RCF-09: statements no stronger than the code', () => {
	it('an unwind redeems what the launch holds, net of trade fees and any pair fee, not "all the VARA it raised"', () => {
		expect(termsText()).not.toMatch(/all the VARA it raised/)
		expect(GRADUATION_DELAY_RISK).toMatch(/less the trade fees already paid and, if the launch had created its RivrDEX pair, RivrDEX’s pair creation fee/)
	})

	it('a stuck launch is unwindable after its stuck timeout, not its graduation timeout', () => {
		expect(src('lib/curve/indexer-status.ts')).toMatch(/anyone can unwind it after its stuck timeout/)
		expect(src('components/sections/tokens/curve/trade-panel.tsx')).toMatch(/unwindable after the stuck timeout/)
	})

	it('the small-sell notice reads the chain’s existential deposit instead of a hard-coded 1 VARA', () => {
		const panel = src('components/sections/tokens/curve/trade-panel.tsx')
		expect(panel).not.toMatch(/until your payouts reach 1 VARA/)
		expect(panel).toMatch(/useExistentialDeposit\(\)/)
	})

	it('a queued reply timeout is shown in blocks, not as gas (G3-FE-06)', () => {
		const text = describeAdminChange({
			gas: { gas_for_vft_init: 5_000_000_000, gas_for_token_ops: 10_000_000_000, gas_for_reply_deposit: 3_000_000_000, reply_timeout: 1_000, gas_for_create_pair: 50_000_000_000, gas_for_add_liquidity: 60_000_000_000 },
		})
		expect(text).toMatch(/reply timeout 1,000 blocks/)
		expect(text).not.toMatch(/reply timeout 0 Ggas/)
		expect(text).toMatch(/vft init 5 Ggas/)
	})
})

describe('G3-FE-03 / RCF-01 / RCC-12: Reclaim and ClaimReclaimed are offered', () => {
	const callers = (re: RegExp) =>
		files(SRC)
			.filter((p) => !p.endsWith('lib/sails/launchpad.ts'))
			.filter((p) => re.test(readFileSync(p, 'utf8')))
			.map((p) => p.slice(SRC.length + 1))

	it('the hooks call Reclaim, ClaimReclaimed and ReclaimedOwed', () => {
		expect(callers(/launchpad\.reclaim\(/)).toEqual(['lib/sails/use-launchpad.ts'])
		expect(callers(/launchpad\.claimReclaimed\(/)).toEqual(['lib/sails/use-launchpad.ts'])
		expect(callers(/launchpad\.reclaimedOwed\(/)).toEqual(['lib/sails/use-launchpad.ts'])
	})

	it('the trade panel offers the booking and the claims card the holder’s share', () => {
		const panel = src('components/sections/tokens/curve/trade-panel.tsx')
		expect(panel).toMatch(/canReclaim\(launch, config\?\.headBlock\) && \([\s\S]{0,300}reclaimText\(big\(launch\.pool_written_off\), aborted\)[\s\S]{0,120}actionButton\('Book returned pool VARA', onReclaim/)
		const view = src('components/sections/tokens/curve/curve-token-view.tsx')
		expect(view).toMatch(/useReclaimedOwed\(token, me,/)
		expect(view).toMatch(/row\(RECLAIMED_SHARE_LABEL, reclaimedOwed!, \(\) => claim\(claimReclaimed,/)
		expect(RECLAIMED_SHARE_LABEL).toBe('Your share of the returned pool VARA')
	})

	it('the button text says what booking does, before and after the unwind, and that it can book nothing', () => {
		expect(reclaimText(BigInt(591) * VARA, true)).toMatch(/kept 591 VARA of this launch’s pool.*shared pro-rata by every token sold when the launch was unwound, and each holder, including those who already redeemed, claims their share on this page\. If nothing has come back yet, the call books nothing and changes nothing\.$/)
		expect(reclaimText(BigInt(591) * VARA, false)).toMatch(/goes back into what holders redeem once the launch is unwound/)
	})

	it('the unwind warning counts only what is still written off, and says when nothing is', () => {
		expect(stuckUnwindText({ escrow: BigInt(2) * VARA, pool_vara: BigInt(591) * VARA, pool_written_off: BigInt(100) * VARA })).toMatch(/^Unwinding writes off the 100 VARA the RivrDEX pool kept/)
		expect(stuckUnwindText({ escrow: BigInt(593) * VARA, pool_vara: BigInt(591) * VARA, pool_written_off: 0 })).toBe(
			'RivrDEX’s pool VARA has been booked back to this launch in full. Unwinding writes nothing off: holders then redeem pro-rata, without a fee, the 593 VARA this launch holds.'
		)
	})
})

describe('G3-FE-05: a Classic SpawnPending is not reported as "not created, try again"', () => {
	const me = `0x${'b'.repeat(64)}`
	const other = `0x${'c'.repeat(64)}`

	it('finds this creator’s SpawnPending among the factory’s events', () => {
		const events = [
			{ creator: other, program: `0x${'1'.repeat(64)}`, value: 5 },
			{ creator: me.toUpperCase().replace('0X', '0x'), program: `0x${'2'.repeat(64)}`, value: '1000000000000' },
		]
		expect(spawnPendingFor(events, me)?.program).toBe(`0x${'2'.repeat(64)}`)
		expect(spawnPendingFor(events.slice(0, 1), me)).toBeUndefined()
	})

	it('says the creation is pending, the VARA is held and the name reserved, and not to retry the name', () => {
		const e = new ClassicSpawnPendingError(`0x${'2'.repeat(64)}`, VARA, () => '1')
		expect(e.name).toBe('ContractError')
		expect(e.message).toMatch(/still pending/)
		expect(e.message).toMatch(/holds your 1 VARA and keeps the name reserved/)
		expect(e.message).toMatch(/Do not create it again under the same name meanwhile: that is refused/)
		expect(e.message).not.toMatch(/try again/i)
	})

	it('reads each ResolveSpawn outcome', () => {
		const fmt = (v: bigint) => (v / VARA).toString()
		expect(spawnResolutionText({ listed: 7 }, fmt)).toMatchObject({ listed: true, settled: true })
		expect(spawnResolutionText({ refunded: (BigInt(2) * VARA).toString() }, fmt)).toEqual({
			listed: false,
			settled: true,
			text: 'Your token was not created. The name is free again and 2 VARA was refunded to you.',
		})
		expect(spawnResolutionText({ unresolved: null }, fmt)).toMatchObject({ listed: false, settled: false })
	})

	it('the create flow listens for SpawnPending before sending and offers ResolveSpawn', () => {
		const hook = src('lib/sails/use-send-message-factory.ts')
		expect(hook.indexOf('subscribeToSpawnPendingEvent')).toBeGreaterThan(-1)
		expect(hook.indexOf('subscribeToSpawnPendingEvent')).toBeLessThan(hook.indexOf('transaction.signAndSend()'))
		expect(hook).toMatch(/memeFactory\.resolveSpawn\(program\)/)
		const confirm = src('components/sections/tokens/create-token/confirm.tsx')
		expect(confirm).toMatch(/error instanceof ClassicSpawnPendingError/)
		expect(confirm).toMatch(/Settle the creation/)
	})
})

describe('RCF-07 (site side): server-rendered token pages cannot spend the trusted indexer budget per random id', () => {
	it('answers the same query from cache within the TTL, and again after it', async () => {
		let t = 0
		let loads = 0
		const cache = new ResponseCache<number>(15_000, 10, () => t)
		const load = async () => ++loads
		expect(await cache.get('a', load)).toBe(1)
		t = 14_999
		expect(await cache.get('a', load)).toBe(1)
		t = 15_000
		expect(await cache.get('a', load)).toBe(2)
	})

	it('shares one request among concurrent asks, keeps no failure, and stays bounded', async () => {
		let loads = 0
		const cache = new ResponseCache<number>(15_000, 3, () => 0)
		const slow = () => new Promise<number>((r) => setTimeout(() => r(++loads), 5))
		const [a, b] = await Promise.all([cache.get('k', slow), cache.get('k', slow)])
		expect([a, b, loads]).toEqual([1, 1, 1])
		await expect(cache.get('bad', () => Promise.reject(new Error('503')))).rejects.toThrow('503')
		await Promise.resolve()
		expect(await cache.get('bad', async () => 42)).toBe(42)
		for (const k of ['x', 'y', 'z', 'w']) await cache.get(k, async () => 0)
		expect(cache.size).toBe(3)
	})

	it('lets only so many queries a minute carry the trusted key', () => {
		let t = 0
		const bucket = new TokenBucket(60, 60 / 60_000, () => t)
		let keyed = 0
		for (let i = 0; i < 1_000; i++) if (bucket.take()) keyed++
		expect(keyed).toBe(60)
		t = 30_000
		keyed = 0
		for (let i = 0; i < 1_000; i++) if (bucket.take()) keyed++
		expect(keyed).toBe(30)
	})

	it('the server fetch goes through both', () => {
		const server = src('lib/indexer/server.ts')
		expect(server).toMatch(/cache\.get\(JSON\.stringify\(\[query, variables\]\)/)
		expect(server).toMatch(/indexerHeaders\(trusted\.take\(\) \? process\.env\.GQL_TRUSTED_CLIENT_TOKEN : undefined\)/)
	})
})
