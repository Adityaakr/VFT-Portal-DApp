import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { describeAdminChange, pendingChanges, pendingAdminText } from '@/lib/curve/admin-changes'
import { ADMIN_POWERS, ALLOWANCE_RISK, LAUNCH_FEE_AND_CAPS, QUEUED_CHANGES_INTRO } from '@/lib/curve/disclosures'
import { CONTRACT_ERRORS, explainContractError } from '@/lib/curve/errors'
import { TERMS_VERSION, termsText } from '@/lib/terms'

const VARA = BigInt(10) ** BigInt(12)
const src = (file: string) => readFileSync(`${__dirname}/../src/${file}`, 'utf8')
const ADMIN = `0x${'ab'.repeat(32)}`

describe('H-03 / M-06: the UI says admin changes are timelocked and fees capped', () => {
	it('every change but pausing buys waits 24 hours in public, fees are capped, and frozen terms never change', () => {
		expect(ADMIN_POWERS).toMatch(/pause new buys on every launch at once \(selling stays open\)/)
		expect(ADMIN_POWERS).toMatch(/Every other change waits 24 hours in a public queue/)
		expect(ADMIN_POWERS).toMatch(/can then be applied at any moment in the next 14 days, after which it lapses/)
		expect(ADMIN_POWERS).toMatch(/caps the trade fee at 3 % and the graduation fee at 25 % of the raise/)
		expect(ADMIN_POWERS).toMatch(/A live launch keeps the fees, graduation terms, treasury, anti-snipe window and creator cap it was created with: no admin change touches them/)
		expect(QUEUED_CHANGES_INTRO).toMatch(/waits 24 hours in public/)
	})

	it('the terms carry the new statements, under a new version', () => {
		expect(TERMS_VERSION).toBe('tokenator-curve-terms-v6')
		const text = termsText()
		for (const s of [ADMIN_POWERS, LAUNCH_FEE_AND_CAPS, ALLOWANCE_RISK]) expect(text).toContain(s)
	})

	it('the FAQ and the trade panel no longer say the admin changes terms at will', () => {
		expect(src('components/sections/homepage/faq.tsx')).toMatch(/caps the trade fee at 3 % and the graduation\s+fee at 25 % of the raise, and a fee change waits 24 hours in a public queue/)
		const panel = src('components/sections/tokens/curve/trade-panel.tsx')
		expect(panel).not.toMatch(/pause buys and change terms for future launches/)
		expect(panel).toMatch(/Its admin can pause buys at once; any other change waits 24 hours\s+in a public queue/)
	})

	it('describes every queued change the contract can hold, as sails-js decodes it', () => {
		expect(describeAdminChange({ raiseTarget: (BigInt(2_000_000) * VARA).toString() })).toBe('Raise target for new launches: 2000000 VARA')
		expect(describeAdminChange({ treasury: ADMIN })).toBe(`Treasury for new launches: ${ADMIN.slice(0, 8)}…${ADMIN.slice(-6)}`)
		expect(describeAdminChange({ gas: { reply_timeout_blocks: 1 } })).toMatch(/^Gas budgets/)
		// Re-check RCF-09: the values are shown, and that they reach live launches.
		expect(describeAdminChange({ gas: { gas_for_token_ops: 20_000_000_000, gas_for_reply_deposit: '0x2540be400' } })).toBe(
			'Gas budgets of the launchpad’s messages, for every launch, live ones included: token ops 20 Ggas, reply deposit 10 Ggas'
		)
		expect(describeAdminChange({ fees: { fee_bps: 300, creator_fee_bps: 150, graduation_fee_vara: `0x${(BigInt(1000) * VARA).toString(16)}` } })).toBe(
			'Fees for new launches: trade fee 3 % (1.5 % to the creator), graduation fee 1000 VARA'
		)
		expect(
			describeAdminChange({ limits: { min_trade_vara: VARA.toString(), min_free_balance: (BigInt(50) * VARA).toString(), graduation_timeout_blocks: 1200, launch_cooldown_blocks: 600 } })
		).toBe('Limits for every launch, live ones included: minimum trade 1 VARA, operating reserve 50 VARA, launch cooldown 600 blocks; graduation timeout for new launches 1,200 blocks')
		expect(describeAdminChange({ launchPolicy: { graduation_creator_share_bps: 5000, max_launches_per_day: 200 } })).toBe(
			'Launch policy: creator’s share of the graduation fee for new launches 50 %, at most 200 launches a day'
		)
		expect(describeAdminChange({ launchFee: (VARA * BigInt(5)).toString() })).toBe('Launch fee: 5 VARA')
		expect(describeAdminChange({ antiSnipe: { snipe_window_blocks: 20, snipe_max_buy_bps: 100, creator_max_bps: 1000 } })).toBe(
			'Buy caps for new launches: anti-snipe window 20 blocks with at most 1 % of the curve per wallet, creator cap 10 % of the curve'
		)
		expect(describeAdminChange({ Admin: ADMIN })).toBe('Admin handover to 0xababab…ababab: once applied, that account becomes admin as soon as it accepts')
		// Re-check RCF-09: an applied handover still waiting for the nominee is shown, not dropped.
		expect(pendingAdminText(ADMIN)).toBe('Admin handover pending: 0xababab…ababab has been nominated and becomes the launchpad admin as soon as it accepts.')
		expect(describeAdminChange({ somethingNew: 1 })).toBe('somethingNew')
	})

	it('lists the changes that can still be applied, oldest first, with when', () => {
		const list = [
			{ id: 2, change: { launchFee: VARA.toString() }, eta: 30_000, expires_at: 433_200 },
			{ id: 1, change: { raiseTarget: VARA.toString() }, eta: 1_000, expires_at: 404_200 },
			{ id: 0, change: { launchFee: '0' }, eta: 10, expires_at: 500 },
		]
		const pending = pendingChanges(list, 1_200)
		expect(pending.map((c) => c.id)).toEqual(['1', '2'])
		expect(pending[0]).toMatchObject({ ready: true, when: 'can be applied now' })
		expect(pending[1]).toMatchObject({ ready: false, when: 'can be applied from block 30,000 (about 24 h)' })
		expect(pendingChanges([], 1)).toEqual([])
	})

	it('shows the queue on the launch screen and the token page, from QueuedChanges()', () => {
		expect(src('lib/sails/use-launchpad.ts')).toMatch(/program!\.launchpad\.queuedChanges\(\)\.withAddress\(ZERO_ADDRESS\)\.call\(\)/)
		const notice = src('components/sections/tokens/curve/queued-changes.tsx')
		expect(notice).toMatch(/if \(pending\.length === 0 && !nominee\) return null/)
		expect(notice).toMatch(/\{nominee && <p>\{pendingAdminText\(nominee\)\}<\/p>\}/)
		expect(src('lib/sails/use-launchpad.ts')).toMatch(/program!\.launchpad\.pendingAdmin\(\)\.withAddress\(ZERO_ADDRESS\)\.call\(\)/)
		expect(src('components/sections/tokens/create-token/confirm.tsx')).toMatch(/<QueuedChangesNotice \/>/)
		expect(src('components/sections/tokens/curve/curve-token-view.tsx')).toMatch(/<p>\{ADMIN_POWERS\}<\/p>\s*<\/div>\s*<QueuedChangesNotice \/>/)
	})

	it('maps the timelock errors', () => {
		for (const key of ['ChangeNotFound', 'ChangeNotReady', 'ChangeExpired', 'TooManyQueuedChanges', 'ZeroAddress'])
			expect(explainContractError(`panicked with '${key}'`), key).toBe(CONTRACT_ERRORS[key])
	})
})
