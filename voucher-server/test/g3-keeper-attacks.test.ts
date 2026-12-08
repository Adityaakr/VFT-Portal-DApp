/**
 * The keeper attacks of the independent review at gate G3 (report §3 N-1, Appendix B
 * `g3-keeper-attacks.test.ts`), ported. Each one passed there while the bug was present; here the
 * same scenario asserts the fix (G4 fix round). Parameters are the mainnet ones where the keeper
 * reads them: KEEPER_TIP_VARA 0.01, KEEPER_MAX_TIP_VARA 1, KEEPER_TIP_CEILING_BPS 10,
 * KEEPER_DAILY_BUDGET_VARA 2000, launch share 200 (a tenth), gasMultiplier 100 planck/gas, the
 * pool_vara of a 1 414 000 VARA raise less a sixth, and a listing deadline of 7 days.
 *
 * The keeper's balance is modelled from what the mock node includes: every keeper message costs
 * 0.3 VARA of fee and burnt gas plus its tip. The clock moves 3 s per block from 00:00:30 UTC.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { HexString } from '@gear-js/api'
import { healthProblems } from '../src/app.ts'
import { Keeper, SLOW_PACE_BLOCKS, type KeeperChain, type KeeperOptions } from '../src/keeper.ts'
import { DailyBudget, KeyedDailyBudget } from '../src/rate-limit.ts'
import { MockLaunchpad, VARA } from './keeper-mock.ts'

const DAY_BLOCKS = 28_800
const T0 = Date.UTC(2026, 11, 7, 0, 0, 30)
const H0 = 1000
const POOL_VARA = (1_414_000n * 5n * VARA) / 6n
const MSG_BURN = (3n * VARA) / 10n
const BASE_TIP = VARA / 100n
const SHARE = 200n * VARA
const TIP_CAP = (SHARE * 500n) / 10_000n // 5 % of the launch's share
const STEPS = ['WrapVara', 'FindOrCreatePair', 'ApproveToken', 'ApproveWvara', 'AddLiquidity', 'BurnLp', 'UnlockTransfers', 'RevokeMinter', 'RevokeBurner', 'RevokeAdmin', 'Settle', 'Done']

/** A keeper on `lp` with mainnet defaults, a clock tied to the mock head, and a modelled balance. */
function mainnetKeeper(lp: MockLaunchpad, over: Partial<KeeperOptions> = {}, startBalance = 100_000n * VARA, t0 = T0) {
	const now = () => t0 + (lp.node.head - H0) * 3000
	const logs: string[] = []
	const spentBy = new Map<string, bigint>()
	let charged = 0
	const balance = () => {
		const sent = lp.calls.filter((c) => c.sent)
		for (; charged < sent.length; charged++) {
			const c = sent[charged]
			spentBy.set(c.token, (spentBy.get(c.token) ?? 0n) + MSG_BURN + (c.options?.tip ?? 0n))
		}
		let total = 0n
		for (const x of spentBy.values()) total += x
		return startBalance - total
	}
	const chain: KeeperChain = {
		head: async () => lp.node.head,
		balance: async () => balance(),
		nextNonce: async () => lp.node.nextIndex(),
		checkpoint: async () => ({ number: lp.node.head, finalized: lp.node.head, signing: { era: 64, eraFrom: lp.node.head } }),
		inPool: async (h: string) => lp.node.hasHash(h),
	}
	const opts: KeeperOptions = {
		valuePerGas: 100n,
		maxGas: 700_000_000_000n,
		budget: new DailyBudget(2_000n * VARA, { day: '', spent: '0' }, () => {}, now),
		launchBudget: new KeyedDailyBudget(SHARE, {}, () => {}, now),
		keepAlivePlanck: VARA,
		tipPlanck: BASE_TIP,
		maxTipPlanck: VARA,
		tipCeilingBps: 10,
		stallBlocks: 100,
		now,
		...over,
	}
	const keeper = new Keeper(chain, lp.port(), { address: 'kKeeper' } as never, opts, (m) => logs.push(m))
	const health = () =>
		healthProblems('keeper', { connected: true, keeperTickAgeMs: 0, keeperMs: 6000, keeperCanSend: keeper.status().canSend, keeperProblems: keeper.status().problems })
	return { keeper, logs, now, spentBy, health }
}

async function block(lp: MockLaunchpad, keeper: Keeper) {
	const sent = await keeper.tick(lp.node.head)
	await keeper.idle()
	lp.node.advance(1)
	return sent
}

/** Moves the mock chain to the first block after the next UTC midnight. */
function toNextMidnight(lp: MockLaunchpad, now: () => number, t0 = T0) {
	const d = new Date(now())
	const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
	lp.node.head = H0 + Math.ceil((midnight - t0) / 3000) + 1
}

/** Records the head at which each message of `fn` was signed, through the shared port. */
function recordHeads(lp: MockLaunchpad, fn: 'Graduate' | 'Unwind', heads: number[]) {
	const port = lp.port()
	const orig = port.functions[fn]
	port.functions[fn] = (t: HexString) => {
		const tx = orig(t)
		const sign = tx.signAndSend
		tx.signAndSend = async () => {
			heads.push(lp.node.head)
			return sign()
		}
		return tx
	}
	lp.port = () => port
	return port
}

test('G3 N-1 (fix): an outbid ladder tips at most 5 % of the launch share, the launch is still tried after its share is spent (paced, G5-A1), and the next day starts at the base tip', async () => {
	const lp = new MockLaunchpad()
	const x = lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: 7 * DAY_BLOCKS })
	let attacking = true
	lp.outcome = (t) => (t === x && attacking ? { panic: 'GraduationInProgress' } : { ok: 'ApproveToken' })
	const k = mainnetKeeper(lp)
	let blocks = 0
	while (!k.logs.some((l) => l.includes(`budget for ${x} today is spent`)) && blocks < 4000) {
		await block(lp, k.keeper)
		blocks++
	}
	const tips = lp.calls.filter((c) => c.sent && c.token === x).map((c) => c.options!.tip!)
	// Was: the tip doubled up to 0.1 % of the pool (1 178 VARA), capped only by the share left.
	assert.ok(tips.every((t) => t <= TIP_CAP), `tips ${tips.map((t) => Number(t) / 1e12).join(', ')}`)
	assert.ok(tips.length > 15, `the share lasts ${tips.length} outbid messages`)

	// The attacker stops. Was: no keeper message for the launch until UTC midnight.
	attacking = false
	const headStop = lp.node.head
	const before = lp.calls.length
	for (let i = 0; i < SLOW_PACE_BLOCKS + 5; i++) await block(lp, k.keeper)
	const back = lp.calls.slice(before).filter((c) => c.sent && c.token === x)
	assert.ok(back.length >= 1, `the keeper came back within an hour of block ${headStop}`)
	assert.ok(back.every((c) => c.options!.tip === BASE_TIP), 'at the base tip')

	// Next UTC day: was a first tip of 192.5 VARA (the streak survived the hold).
	attacking = true
	toNextMidnight(lp, k.now)
	const n0 = lp.calls.length
	await block(lp, k.keeper)
	const first = lp.calls.slice(n0).find((c) => c.sent && c.token === x)
	assert.equal(first?.options?.tip, BASE_TIP, 'the first message of a new day carries the base tip')
})

test('G3 N-1 (fix): a pair veto does not raise the tip and never holds the launch for the day', async () => {
	const lp = new MockLaunchpad()
	const x = lp.add(1, { state: 'Graduating', step: 'AddLiquidity', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: 7 * DAY_BLOCKS })
	// Every keeper Graduate at AddLiquidity answers Ok(AddLiquidity) + GraduationRetry: the deposit
	// refused by a pair kept busy by a third party's dust call (RCA-01), or the resolve after it.
	lp.outcome = () => ({ ok: 'AddLiquidity' })
	const k = mainnetKeeper(lp)
	const perWindow: number[] = []
	for (let w = 0; w < 10; w++) {
		const n = lp.calls.length
		for (let i = 0; i < 100; i++) await block(lp, k.keeper)
		perWindow.push(lp.calls.slice(n).filter((c) => c.sent && c.token === x).length)
	}
	const sent = lp.calls.filter((c) => c.sent && c.token === x)
	assert.ok(sent.every((c) => c.options!.tip === BASE_TIP), 'every message at the base tip')
	// Was: held after ~16 messages until UTC midnight. The share (200 VARA at 0.31 a message) lasts
	// ~645 blocks; past it the keeper goes on every 10 blocks from the global budget.
	assert.ok(
		perWindow.every((m) => m >= 9),
		`Graduate messages per 100 blocks: ${JSON.stringify(perWindow)}`
	)
	assert.ok(!k.logs.some((l) => l.includes('holding it until UTC midnight')), 'never held for the day')
	assert.ok(k.logs.some((l) => l.includes('Not holding it')), 'the over-share ALERT says why')
	assert.match(k.health().join(' | '), /over their keeper budget while the pair refuses their deposit/)
})

test('G3 N-1 (fix): through a UTC day boundary with vetoes, the keeper keeps driving the launch', async () => {
	const lp = new MockLaunchpad()
	// 23:00:30 UTC, with a small share so it is spent before midnight.
	const t0 = Date.UTC(2026, 11, 7, 23, 0, 30)
	const x = lp.add(1, { state: 'Graduating', step: 'AddLiquidity', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: 7 * DAY_BLOCKS })
	lp.outcome = () => ({ ok: 'AddLiquidity' })
	const now = () => t0 + (lp.node.head - H0) * 3000
	const heads: number[] = []
	recordHeads(lp, 'Graduate', heads)
	const k = mainnetKeeper(lp, { launchBudget: new KeyedDailyBudget(20n * VARA, {}, () => {}, now) }, 100_000n * VARA, t0)
	const midnight = H0 + 1200 - 10
	// Two hours: the hour before midnight and the hour after.
	for (let i = 0; i < 2400; i++) await block(lp, k.keeper)
	const gaps = heads.slice(1).map((h, i) => h - heads[i])
	assert.ok(Math.max(...gaps) <= 10, `the longest gap between two keeper messages is ${Math.max(...gaps)} blocks`)
	const after = heads.filter((h) => h > midnight)
	assert.ok(after.length > 0 && after[0] - midnight <= 10, 'driven across midnight')
	// The new day's share: every block again, until it is spent too.
	assert.ok(after.slice(0, 20).every((h, i, a) => i === 0 || h - a[i - 1] === 1), 'a fresh share sends every block')
	assert.ok(lp.calls.filter((c) => c.sent).every((c) => c.options!.tip === BASE_TIP))
	assert.ok(!k.logs.some((l) => l.includes('holding it until UTC midnight')))
	void x
})

test('G3 N-1 (fix): ~vetoes every day for 7 days: the keeper drives the launch every day and pages a human instead of unwinding it at the deadline', async () => {
	const lp = new MockLaunchpad()
	const DEADLINE = 7 * DAY_BLOCKS
	const x = lp.add(1, { state: 'Graduating', step: 'AddLiquidity', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: DEADLINE })
	lp.outcome = (t, fn) => {
		const l = lp.launches.get(t)!
		if (fn === 'Unwind') {
			l.state = 'Aborted'
			return { ok: null }
		}
		if (lp.node.head >= Number(l.ready_at) + DEADLINE) return { estimatePanic: 'ListingDeadlinePassed' }
		return { ok: 'AddLiquidity' }
	}
	const graduates: number[] = []
	const unwinds: number[] = []
	recordHeads(lp, 'Graduate', graduates)
	recordHeads(lp, 'Unwind', unwinds)
	const k = mainnetKeeper(lp)
	const perDay: number[] = []
	let pagedBeforeUnwind = false
	for (let day = 0; day < 10 && lp.launches.get(x)!.state !== 'Aborted'; day++) {
		const n = graduates.length
		for (let i = 0; i < 1200 && lp.launches.get(x)!.state !== 'Aborted'; i++) {
			await block(lp, k.keeper)
			if (!unwinds.length && k.logs.some((l) => l.includes(`PAGE: ${x}`))) pagedBeforeUnwind = true
		}
		perDay.push(graduates.length - n)
		toNextMidnight(lp, k.now)
	}
	// Was [15,1,1,1,1,1,1,1,0]: held each day after ~8 vetoes, then unwound by the keeper itself.
	assert.ok(perDay.slice(0, 7).every((m) => m >= 600), `keeper Graduate messages per day: ${JSON.stringify(perDay)}`)
	assert.ok(pagedBeforeUnwind, 'the keeper paged a human at the deadline')
	const lastVeto = graduates.filter((h) => h < H0 + DEADLINE).at(-1)!
	assert.equal(unwinds.length, 1)
	assert.ok(unwinds[0] >= lastVeto + DAY_BLOCKS, `the keeper unwound at block ${unwinds[0]}, a day after the last veto at ${lastVeto}`)
})

test('G3 N-1 (fix): a sustained lock contest (N1b) still lists nothing, but the keeper pages and waits a day before it unwinds', async () => {
	const lp = new MockLaunchpad()
	const DEADLINE = 7 * DAY_BLOCKS
	const x = lp.add(1, { state: 'Ready', step: 'WrapVara', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: DEADLINE })
	let concededAbove = 100n * VARA
	lp.outcome = (t, fn) => {
		const l = lp.launches.get(t)!
		if (fn === 'Unwind') {
			l.state = 'Aborted'
			return { ok: null }
		}
		if (!l.liquidity_added && lp.node.head >= Number(l.ready_at) + DEADLINE) return { estimatePanic: 'ListingDeadlinePassed' }
		return { ok: '__decide__' } as never
	}
	const contested: number[] = []
	const port = lp.port()
	const origGraduate = port.functions.Graduate
	port.functions.Graduate = (t: HexString) => {
		const tx = origGraduate(t)
		const sign = tx.signAndSend
		tx.signAndSend = async () => {
			const r = await sign()
			const c = lp.calls.at(-1)!
			const tip = c.options?.tip ?? 0n
			const l = lp.launches.get(t)!
			const response = async () => {
				// The attacker outbids every message it can afford to: here every one tipped at most
				// 100 VARA, which, with the per-message cap, is all of them.
				if (tip <= concededAbove) {
					contested.push(lp.node.head)
					throw new Error(`panicked with 'GraduationInProgress'`)
				}
				const next = STEPS[STEPS.indexOf(l.state === 'Ready' ? 'WrapVara' : l.step) + 1]
				l.state = next === 'Done' ? 'Graduated' : 'Graduating'
				l.step = next
				return { ok: next }
			}
			return { ...r, response }
		}
		return tx
	}
	lp.port = () => port
	const unwinds: number[] = []
	recordHeads(lp, 'Unwind', unwinds)
	const k = mainnetKeeper(lp)
	for (let day = 0; day < 10 && !['Aborted', 'Graduated'].includes(lp.launches.get(x)!.state); day++) {
		for (let i = 0; i < 1200 && !['Aborted', 'Graduated'].includes(lp.launches.get(x)!.state); i++) await block(lp, k.keeper)
		toNextMidnight(lp, k.now)
	}
	const tips = lp.calls.filter((c) => c.sent && c.fn === 'Graduate').map((c) => c.options!.tip!)
	assert.ok(tips.every((t) => t <= TIP_CAP), 'no message tips more than 5 % of the share')
	assert.ok(k.logs.some((l) => l.includes(`PAGE: ${x}`)), 'paged at the deadline')
	assert.equal(unwinds.length, 1)
	assert.ok(unwinds[0] >= contested.at(-1)! + DAY_BLOCKS, 'unwound only a day after the last contest')
	// This mock keeps the deadline where it was. The contract does not: there is no gas check, so
	// an underfunded Graduate can still hold the lock and have the keeper's refused (G5-A1), but each
	// such contest stops the listing clock for the blocks since the previous one, up to 1,200
	// (`CONTEST_GAP_CAP_BLOCKS`), and the keeper paces a contested launch instead of holding it for
	// the day. Contesting every keeper message then keeps the deadline away for as long as the
	// attacker pays for each, and contesting only some lets the others list the launch
	// (g5-keeper-contention.test.ts).
	concededAbove = 0n
})

test('G3 N-1 (fix): a lock seen at the gas estimate does not raise the tip of the next real message', async () => {
	const lp = new MockLaunchpad()
	const x = lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair', pool_vara: POOL_VARA.toString(), listing_deadline_blocks: 7 * DAY_BLOCKS, ready_at: H0 })
	lp.outcome = (_t, _fn, n) => (n <= 15 ? { estimatePanic: 'GraduationInProgress' } : { ok: 'ApproveToken' })
	const k = mainnetKeeper(lp)
	for (let i = 0; i < 16; i++) await block(lp, k.keeper)
	const sent = lp.calls.filter((c) => c.sent)
	// Was: 192.5 VARA after 15 free estimate-time contests.
	assert.equal(sent[0].options!.tip, BASE_TIP)
	void x
})

test('G3 N-1: 9-11 pair-vetoed launches spend the global budget, yet an uncontested launch Ready afterwards still lists the same hour', async () => {
	for (const nContested of [9, 10, 11]) {
		const lp = new MockLaunchpad()
		const contested: HexString[] = []
		for (let i = 1; i <= nContested; i++) contested.push(lp.add(i, { state: 'Graduating', step: 'AddLiquidity', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: 7 * DAY_BLOCKS }))
		const victim = lp.add(50, { state: 'Trading' })
		lp.outcome = (t) => {
			if (t !== victim) return { ok: 'AddLiquidity' }
			const l = lp.launches.get(t)!
			const next = STEPS[STEPS.indexOf(l.state === 'Ready' ? 'WrapVara' : l.step) + 1]
			l.state = next === 'Done' ? 'Graduated' : 'Graduating'
			l.step = next
			if (next === 'BurnLp') l.liquidity_added = true
			return { ok: next }
		}
		const k = mainnetKeeper(lp)
		for (let i = 0; i < 300; i++) await block(lp, k.keeper)
		lp.launches.get(victim)!.state = 'Ready'
		lp.launches.get(victim)!.ready_at = lp.node.head
		k.keeper.wake(victim)
		for (let i = 0; i < 1200; i++) await block(lp, k.keeper)
		assert.equal(lp.launches.get(victim)!.state, 'Graduated', `${nContested} vetoed launches: an uncontested launch still lists`)
	}
})

test('G3-D-04 (fix): with more actionable launches than maxInFlight, every one is served in rotation', async () => {
	for (const repliesEvery of [1, 2]) {
		const lp = new MockLaunchpad()
		const all: HexString[] = []
		for (let i = 1; i <= 20; i++) all.push(lp.add(i, { state: 'Graduating', step: 'ApproveToken' }))
		all.push(lp.add(100, { state: 'Graduating', step: 'ApproveToken' }))
		lp.outcome = () => ({ ok: 'ApproveWvara' }) // the mock keeps the state: stays actionable
		const k = mainnetKeeper(lp)
		const served = new Map<string, number>()
		for (let i = 0; i < 200; i++) {
			for (const s of await k.keeper.tick(lp.node.head)) served.set(s.token, (served.get(s.token) ?? 0) + 1)
			if (i % repliesEvery === repliesEvery - 1) await k.keeper.idle()
			lp.node.advance(1)
		}
		await k.keeper.idle()
		const counts = all.map((t) => served.get(t) ?? 0)
		// Was [200 x8, 0 x13]: the cursor advanced by the whole due list and the first eight took
		// every free slot.
		assert.ok(counts.every((c) => c > 0), `messages per launch (replies every ${repliesEvery} passes): ${JSON.stringify(counts)}`)
	}
})

test('G3 N-1, G3-D-09: Stuck after a full Reclaim, and Aborted with a pool still written off: the keeper sends nothing for either and reports the written-off pool once', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Stuck', step: 'AddLiquidity', failed_since: 900, stuck_timeout_blocks: 7 * DAY_BLOCKS, pool_written_off: '0', fail_reason: 'the pair kept the pool' })
	lp.add(2, { state: 'Aborted', step: 'AddLiquidity', pool_written_off: (1000n * VARA).toString() })
	const k = mainnetKeeper(lp)
	for (let i = 0; i < 50; i++) await block(lp, k.keeper)
	assert.equal(lp.calls.filter((c) => c.sent).length, 0)
	// G3-D-09: the written-off pool of the Aborted launch is reported once, for a human.
	const alerts = k.logs.filter((l) => l.includes('written off: ask RivrDEX to return it'))
	assert.equal(alerts.length, 1, k.logs.join('\n'))
})

test('G3 N-1: ListingDeadlinePassed at the estimate is a re-read; without obstruction the next pass unwinds at the base tip', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair', ready_at: 0, listing_deadline_blocks: 1000 })
	lp.node.head = 999
	lp.outcome = (_t, fn) => (fn === 'Graduate' ? { estimatePanic: 'ListingDeadlinePassed' } : { ok: null })
	const k = mainnetKeeper(lp)
	await block(lp, k.keeper)
	await block(lp, k.keeper)
	const sent = lp.calls.filter((c) => c.sent)
	assert.deepEqual(sent.map((c) => c.fn), ['Unwind'])
	assert.equal(sent[0].options!.tip, BASE_TIP)
})

test('G3 N-5: blocks a starved message held the lock move the listing deadline, and the keeper does not unwind before it', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair', ready_at: 0, listing_deadline_blocks: 1000, listing_extension: 300 })
	lp.node.head = 1100
	lp.outcome = () => ({ ok: null })
	const k = mainnetKeeper(lp)
	await block(lp, k.keeper)
	await block(lp, k.keeper)
	const sent = lp.calls.filter((c) => c.sent).map((c) => c.fn)
	assert.ok(sent.length > 0 && sent.every((fn) => fn === 'Graduate'), `before the moved deadline: ${JSON.stringify(sent)}`)
})

test('G3 N-5: the typed GraduationInProgress refusal is contention: no backoff, no own failure, sent again next block', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Graduating', step: 'FindOrCreatePair', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: 7 * DAY_BLOCKS })
	lp.outcome = (_t, fn) => (fn === 'Graduate' ? { err: { graduationInProgress: null } } : { ok: null })
	const k = mainnetKeeper(lp)
	for (let i = 0; i < 6; i++) await block(lp, k.keeper)
	const sent = lp.calls.filter((c) => c.sent && c.fn === 'Graduate')
	assert.ok(sent.length >= 5, `Graduate every block while contested: ${sent.length}`)
	assert.ok(k.logs.some((l) => l.includes('another message holds this launch')), k.logs.join('\n'))
})

test('G3 N-1: the unwind withheld at the deadline turns /health red and says why', async () => {
	const lp = new MockLaunchpad()
	const x = lp.add(1, { state: 'Graduating', step: 'AddLiquidity', ready_at: H0, listing_deadline_blocks: 50, pool_vara: POOL_VARA.toString() })
	lp.outcome = (t, fn) => {
		if (fn === 'Unwind') return { ok: null }
		return lp.node.head >= H0 + 50 ? { estimatePanic: 'ListingDeadlinePassed' } : { ok: 'AddLiquidity' }
	}
	const k = mainnetKeeper(lp)
	for (let i = 0; i < 80; i++) await block(lp, k.keeper)
	assert.equal(lp.calls.filter((c) => c.sent && c.fn === 'Unwind').length, 0)
	assert.match(k.health().join(' | '), /unwind withheld for an operator/)
	assert.ok(k.logs.some((l) => l.includes(`PAGE: ${x}`) && l.includes('pair refusals')))
})
