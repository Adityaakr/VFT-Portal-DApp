/**
 * Admin changes waiting out the launchpad's 24-hour timelock (audit 2026-12-03, H-03, M-06),
 * as `QueuedChanges()` returns them, in words. sails-js decodes enum variants with lower-camel
 * names (`raiseTarget`, `antiSnipe`) and large numbers as hex strings, so both are normalised.
 */
import { formatVara } from '.'
import { approxDuration } from './caps'
import { formatBps } from './terms'

type Num = number | string | bigint
type Raw = Record<string, unknown>

export type QueuedChangeLike = { id: Num; change: unknown; eta: Num; expires_at: Num }

const short = (a: unknown) => {
	const s = String(a)
	return s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-6)}` : s
}
const vara = (v: unknown, digits = 4) => formatVara(BigInt(v as Num), digits)
const blocks = (v: unknown) => `${Number(v).toLocaleString('en-US')} blocks`

/** Every field of a queued `Gas` change, in Ggas (re-check RCF-09: the box listed none). */
function gasText(v: Raw): string {
	const fields = Object.entries(v).filter(([, x]) => typeof x === 'number' || typeof x === 'string' || typeof x === 'bigint')
	if (fields.length === 0) return 'values not shown'
	return fields
		.map(([k, x]) => {
			// `reply_timeout` is a block count, not gas (G3-FE-06: it read "0 Ggas").
			if (k === 'reply_timeout') return `reply timeout ${blocks(x)}`
			const n = BigInt(x as Num)
			const ggas = Number((n * BigInt(100)) / BigInt(1_000_000_000)) / 100
			return `${k.replace(/^gas_for_/, '').replace(/_/g, ' ')} ${ggas.toLocaleString('en-US')} Ggas`
		})
		.join(', ')
}

/** An admin handover that was applied and waits for the nominee (`PendingAdmin()`); shown with the queue. */
export const pendingAdminText = (nominee: unknown) =>
	`Admin handover pending: ${short(nominee)} has been nominated and becomes the launchpad admin as soon as it accepts.`

/** One queued change in words; the variant name when it is not one this site knows. */
export function describeAdminChange(change: unknown): string {
	const [name, value] = Object.entries((change ?? {}) as Raw)[0] ?? ['', null]
	const v = (value ?? {}) as Raw
	switch (name.toLowerCase()) {
		case 'raisetarget':
			return `Raise target for new launches: ${vara(value, 0)} VARA`
		case 'treasury':
			return `Treasury for new launches: ${short(value)}`
		case 'gas':
			return `Gas budgets of the launchpad’s messages, for every launch, live ones included: ${gasText(v)}`
		case 'fees':
			return `Fees for new launches: trade fee ${formatBps(Number(v.fee_bps))} (${formatBps(Number(v.creator_fee_bps))} to the creator), graduation fee ${vara(v.graduation_fee_vara, 0)} VARA`
		case 'limits':
			return `Limits for every launch, live ones included: minimum trade ${vara(v.min_trade_vara)} VARA, operating reserve ${vara(v.min_free_balance, 0)} VARA, launch cooldown ${blocks(v.launch_cooldown_blocks)}; graduation timeout for new launches ${blocks(v.graduation_timeout_blocks)}`
		case 'launchpolicy':
			return `Launch policy: creator’s share of the graduation fee for new launches ${formatBps(Number(v.graduation_creator_share_bps))}, at most ${Number(v.max_launches_per_day).toLocaleString('en-US')} launches a day`
		case 'graduation':
			// Listing deadline and stuck timeout are frozen by each launch at creation; the pair
			// settle wait is read by live launches too (G3 N-6).
			return `Graduation terms for new launches: listing deadline ${blocks(v.listing_deadline_blocks)} after the curve sells out, stuck timeout ${blocks(v.stuck_timeout_blocks)}; wait for a RivrDEX pair to settle a deposit, for every launch, live ones included: ${blocks(v.pair_settle_blocks)}`
		case 'launchfee':
			return `Launch fee: ${vara(value)} VARA`
		case 'antisnipe':
			return `Buy caps for new launches: anti-snipe window ${blocks(v.snipe_window_blocks)} with at most ${formatBps(Number(v.snipe_max_buy_bps))} of the curve per buy, creator cap ${formatBps(Number(v.creator_max_bps))} of the curve`
		case 'admin':
			return `Admin handover to ${short(value)}: once applied, that account becomes admin as soon as it accepts`
		default:
			return name || 'Unknown change'
	}
}

export type PendingChange = { id: string; text: string; eta: number; ready: boolean; when: string }

/** Changes that can still be applied, oldest first; lapsed ones (kept until the next queue prunes them) are left out. */
export function pendingChanges(list: readonly QueuedChangeLike[], headBlock: number | undefined): PendingChange[] {
	return list
		.filter((q) => headBlock === undefined || headBlock < Number(q.expires_at))
		.sort((a, b) => Number(a.eta) - Number(b.eta))
		.map((q) => {
			const eta = Number(q.eta)
			const ready = headBlock !== undefined && headBlock >= eta
			const when = ready
				? 'can be applied now'
				: `can be applied from block ${eta.toLocaleString('en-US')}${headBlock !== undefined ? ` (${approxDuration(eta - headBlock)})` : ''}`
			return { id: String(q.id), text: describeAdminChange(q.change), eta, ready, when }
		})
}

/** Change kinds a new launch freezes (everything but gas budgets and the admin role). */
const NEW_LAUNCH_TERMS = ['raisetarget', 'treasury', 'fees', 'limits', 'launchpolicy', 'launchfee', 'antisnipe', 'graduation']

/**
 * Queued changes to the terms of new launches that can be applied right now (re-check RCF-03).
 * `Launch` does not carry the fee the creator saw, so the admin could apply one of these between
 * the confirm screen and the block: the site does not sign a launch while any is applicable.
 */
export function applicableLaunchTermChanges(list: readonly QueuedChangeLike[], headBlock: number): PendingChange[] {
	const kind = (id: string) => Object.keys((list.find((q) => String(q.id) === id)?.change ?? {}) as Raw)[0] ?? ''
	return pendingChanges(list, headBlock).filter((p) => p.ready && NEW_LAUNCH_TERMS.includes(kind(p.id).toLowerCase()))
}

/** Why a launch was not signed while such a change is applicable. */
export const termsChangeApplicableText = (changes: readonly PendingChange[]) =>
	`A queued change to the terms of new launches can be applied right now (${changes
		.map((c) => c.text)
		.join('; ')}). Nothing was sent: launch once it has been applied or has lapsed, after reviewing the terms again.`
