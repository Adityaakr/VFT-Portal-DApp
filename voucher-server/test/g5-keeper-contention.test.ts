/**
 * G5 review (2026-12-08) of the G4 keeper fix (N-1), its test B.2 ported by the G6 round with the
 * G5-A1 fix: what forcing the unwind of a sold-out launch costs a third party, by route, with the
 * keeper and mainnet parameters (as in g3-keeper-attacks.test.ts: base tip 0.01 VARA, max tip
 * 1 VARA, ceiling 10 bps, daily budget 2000 VARA, launch share 200 VARA, 0.3 VARA of fee and burnt
 * gas per keeper message). G5 ran a 7-day listing deadline; here it is 2 days, which changes the
 * totals, not the per-day figures (the keeper's budget and pace are per UTC day).
 *
 * Route A, lock contention (N-5 starvation): before each keeper Graduate the attacker gets a
 * Graduate starved of gas included first; it takes the lock and fails, and the keeper's Graduate
 * is refused with the typed `GraduationInProgress`. Attacker cost per contest: 0.63 VARA (G3's node
 * measurement) plus a tip one planck above the keeper's.
 * - At 93cb9b6 the contract moved the listing deadline one block per contest and the keeper held a
 *   contested launch for the day, probing it hourly: 385 contests (about 1,720 VARA) ran the launch
 *   into its deadline and the keeper unwound it.
 * - Now (G5-A1) the mock follows the contract: each contest stops the listing clock for the blocks
 *   since the previous one, at most `CONTEST_GAP_CAP_BLOCKS` (1,200). And the keeper paces a
 *   contested launch over its share like a vetoed one, every `vetoPaceBlocks` from the global
 *   budget, instead of holding it for the day.
 *
 * Route B, pair veto (RCA-01): each keeper deposit is refused by a dust call at the pair. Attacker
 * cost per veto: 4.09 VARA (G3's node measurement); the deadline does not move.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Keeper, SLOW_PACE_BLOCKS, type KeeperChain, type KeeperOptions, type Obstruction } from '../src/keeper.ts'
import { DailyBudget, KeyedDailyBudget } from '../src/rate-limit.ts'
import { MockLaunchpad, VARA } from './keeper-mock.ts'

const DAY_BLOCKS = 28_800
const T0 = Date.UTC(2026, 11, 7, 0, 0, 30)
const H0 = 1000
const POOL_VARA = (1_414_000n * 5n * VARA) / 6n
const MSG_BURN = (3n * VARA) / 10n
const BASE_TIP = VARA / 100n
const SHARE = 200n * VARA
const DEADLINE = 2 * DAY_BLOCKS
const STARVED = (63n * VARA) / 100n
const VETO = (409n * VARA) / 100n
/** `launchpad_app::state::CONTEST_GAP_CAP_BLOCKS`. */
const CONTEST_GAP_CAP_BLOCKS = 1_200

function keeperOn(lp: MockLaunchpad, extra: Partial<KeeperOptions> = {}) {
	const now = () => T0 + (lp.node.head - H0) * 3000
	const logs: string[] = []
	// Every call is charged once it is sent; scanned from where the last read stopped (a call is
	// marked sent before the keeper reads its balance again).
	let scanned = 0
	let spent = 0n
	const balance = () => {
		for (; scanned < lp.calls.length; scanned++) {
			const c = lp.calls[scanned]
			if (c.sent) spent += MSG_BURN + (c.options?.tip ?? 0n)
		}
		return 100_000n * VARA - spent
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
		...extra,
	}
	const keeper = new Keeper(chain, lp.port(), { address: 'kKeeper' } as never, opts, (m) => logs.push(m))
	return { keeper, logs, now, keeperSpent: () => (balance(), spent) }
}

const fmt = (p: bigint) => (Number(p) / 1e12).toFixed(2)

async function run(route: 'contend' | 'veto', days: number) {
	const lp = new MockLaunchpad()
	const x = lp.add(1, {
		state: 'Graduating',
		step: route === 'veto' ? 'AddLiquidity' : 'FindOrCreatePair',
		ready_at: H0,
		pool_vara: POOL_VARA.toString(),
		listing_deadline_blocks: DEADLINE,
		listing_extension: 0,
	})
	const l = () => lp.launches.get(x)!
	const deadline = () => Number(l().ready_at) + DEADLINE + Number(l().listing_extension ?? 0)
	let attacker = 0n
	let contests = 0
	let lastContest = 0
	const perDay = new Map<number, number>()
	lp.outcome = (_t, fn) => {
		if (fn === 'Unwind') {
			l().state = 'Aborted'
			return { ok: null }
		}
		if (lp.node.head >= deadline()) return { estimatePanic: 'ListingDeadlinePassed' }
		return route === 'veto' ? { ok: 'AddLiquidity' } : { err: { graduationInProgress: null } }
	}
	const k = keeperOn(lp)
	let seen = 0
	const end = H0 + days * DAY_BLOCKS
	while (lp.node.head < end && l().state !== 'Aborted') {
		await k.keeper.tick(lp.node.head)
		await k.keeper.idle()
		const fresh = lp.calls.slice(seen).filter((c) => c.sent && c.fn === 'Graduate' && c.token === x)
		seen = lp.calls.length
		for (const c of fresh) {
			const tip = c.options?.tip ?? 0n
			contests++
			const day = Math.floor((lp.node.head - H0) / DAY_BLOCKS)
			perDay.set(day, (perDay.get(day) ?? 0) + 1)
			if (route === 'contend') {
				attacker += STARVED + tip + 1n
				// `Launch::extend_listing`: the blocks since the previous contest (or Ready), capped.
				const head = lp.node.head
				const since = Math.min(head - Math.max(lastContest, Number(l().ready_at)), CONTEST_GAP_CAP_BLOCKS)
				l().listing_extension = Number(l().listing_extension ?? 0) + Math.max(1, since)
				lastContest = head
			} else attacker += VETO
		}
		// One block at a time while the keeper sends every block; larger steps while it is paced.
		lp.node.advance(fresh.length > 0 ? 1 : 9)
	}
	return {
		route,
		contests,
		perDay: [...perDay.values()],
		attackerVara: fmt(attacker),
		keeperVara: fmt(k.keeperSpent()),
		extension: Number(l().listing_extension ?? 0),
		deadlinePassedAt: deadline(),
		head: lp.node.head,
		unwound: l().state === 'Aborted',
		paged: k.logs.some((m) => m.includes(`PAGE: ${x}`)),
		held: k.logs.some((m) => m.includes('holding it until UTC midnight')),
		paced: k.logs.some((m) => m.includes('other messages keep holding it (G5-A1)')),
	}
}

test('G5-A1 (fix): contesting every keeper message for twice the deadline no longer forces the unwind; the contested launch is paced, not held', async () => {
	const a = await run('contend', 4)
	console.log(`G5 KEEPER contend: ${JSON.stringify(a)}`)
	// Was: held for the day, probed hourly; 385 contests (1,719 VARA) and the keeper unwound it.
	assert.equal(a.held, false, 'a contested launch is not held for the day')
	assert.ok(a.paced, 'it is paced from the global budget')
	assert.equal(a.unwound, false, 'no unwind')
	assert.ok(a.deadlinePassedAt > a.head, `the deadline (${a.deadlinePassedAt}) stays ahead of the chain (${a.head})`)
	assert.ok(a.deadlinePassedAt >= a.head + DEADLINE - CONTEST_GAP_CAP_BLOCKS, 'about a full term after the last contest')
	// More than one keeper message an hour, every day: the attacker pays for each.
	assert.ok(a.perDay.every((n) => n > DAY_BLOCKS / SLOW_PACE_BLOCKS), `messages per day ${a.perDay}`)
	// G5's 7-day run of the old code: 1,719 VARA forced the unwind. Four days of delay now cost more.
	assert.ok(Number(a.attackerVara) > 4 * 1_719, `the delay alone costs the attacker ${a.attackerVara} VARA`)
})

test('G5-A1: the pair-veto route is unchanged: a vetoed launch is paced, never held, and the deadline does not move', async () => {
	const b = await run('veto', 4)
	console.log(`G5 KEEPER veto:    ${JSON.stringify(b)}`)
	assert.equal(b.held, false)
	assert.equal(b.extension, 0)
	assert.ok(b.unwound && b.paged, 'paged at the deadline, then unwound a day later')
	assert.ok(Number(b.attackerVara) > 25_000, `${b.attackerVara} VARA (G5: 98,495 over 7 days)`)
})

test('G5-A6 (fix): the obstruction memory survives a restart; at the deadline the new keeper pages instead of unwinding', async () => {
	const lp = new MockLaunchpad()
	const x = lp.add(1, {
		state: 'Graduating',
		step: 'AddLiquidity',
		ready_at: H0,
		pool_vara: POOL_VARA.toString(),
		listing_deadline_blocks: 600,
		listing_extension: 0,
	})
	const l = () => lp.launches.get(x)!
	const unwinds: number[] = []
	lp.outcome = (_t, fn) => {
		if (fn === 'Unwind') {
			unwinds.push(lp.node.head)
			l().state = 'Aborted'
			return { ok: null }
		}
		if (lp.node.head >= H0 + 600) return { estimatePanic: 'ListingDeadlinePassed' }
		return { ok: 'AddLiquidity' } // a pair veto: the deposit made no progress
	}
	// The state file's record, as main.ts passes it.
	const store: Record<string, Obstruction> = {}
	let saves = 0
	const first = keeperOn(lp, { obstructions: store, saveObstructions: () => saves++ })
	for (let i = 0; i < 20; i++) {
		await first.keeper.tick(lp.node.head)
		await first.keeper.idle()
		lp.node.advance(1)
	}
	assert.ok(store[x]?.pair > 0, `the vetoes are recorded: ${JSON.stringify(store[x])}`)
	assert.ok(saves > 0)
	// The keeper restarts (a new process reading the same state file) and the deadline passes.
	const saved = JSON.parse(JSON.stringify(store)) as Record<string, Obstruction>
	lp.node.advance(H0 + 600 - lp.node.head + 1)
	const second = keeperOn(lp, { obstructions: saved })
	for (let i = 0; i < 5; i++) {
		await second.keeper.tick(lp.node.head)
		await second.keeper.idle()
		lp.node.advance(1)
	}
	console.log(`G5-A6: after the restart: unwinds ${unwinds.length}, paged ${second.logs.some((m) => m.includes(`PAGE: ${x}`))}`)
	assert.equal(unwinds.length, 0, 'the restarted keeper does not unwind a launch obstructed within the day')
	assert.ok(second.logs.some((m) => m.includes(`PAGE: ${x}`)), 'it pages')
	// Without the record (the keeper before G6), the restarted keeper unwinds at once.
	const lp2 = new MockLaunchpad()
	const y = lp2.add(1, { state: 'Graduating', step: 'AddLiquidity', ready_at: H0, pool_vara: POOL_VARA.toString(), listing_deadline_blocks: 600 })
	lp2.node.advance(H0 + 600 - lp2.node.head + 1)
	const u2: number[] = []
	lp2.outcome = (_t, fn) => {
		if (fn === 'Unwind') {
			u2.push(lp2.node.head)
			lp2.launches.get(y)!.state = 'Aborted'
			return { ok: null }
		}
		return { estimatePanic: 'ListingDeadlinePassed' }
	}
	const forgetful = keeperOn(lp2)
	for (let i = 0; i < 5; i++) {
		await forgetful.keeper.tick(lp2.node.head)
		await forgetful.keeper.idle()
		lp2.node.advance(1)
	}
	assert.equal(u2.length, 1, 'without the record it unwinds without paging')
})
