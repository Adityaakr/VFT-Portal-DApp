import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { launchFeeText, sponsoredLaunchText } from '@/lib/curve/disclosures'
import { CONTRACT_ERRORS, describeError, explainContractError } from '@/lib/curve/errors'
import { frozenTermsMismatch, launchPayment, parseLaunchpadConfig, termsKey } from '@/lib/curve/terms'
import { LAUNCH_FEE_UNFUNDED, VoucherRefused, requestVoucher, voucherRefusal } from '@/lib/sails/sponsorship'
import { makeLaunch } from './fixtures/launch'

const VARA = BigInt(10) ** BigInt(12)
const src = (file: string) => readFileSync(`${__dirname}/../src/${file}`, 'utf8')

const rawConfig = {
	raise_target_vara: '1414000000000000000',
	graduation_fee_vara: '235666000000000000',
	pair_creation_fee_vara: VARA.toString(),
	fee_bps: 100,
	creator_fee_bps: 50,
	graduation_creator_share_bps: 5000,
	min_trade_vara: VARA.toString(),
	total_supply: '0x033b2e3c9fd0803ce8000000',
	curve_supply: '0x0295be96e640669720000000',
	token_decimals: 18,
	graduation_timeout_blocks: 1200,
	addrs: { treasury: `0x${'A'.repeat(64)}` },
	launch_fee_vara: '0x000000000000000000000000e8d4a51000',
	snipe_window_blocks: 20,
	snipe_max_buy_bps: 100,
	creator_max_bps: 1000,
}

describe('M-05: every launch pays the launch fee, and the UI says so', () => {
	it('reads the fee and the anti-snipe settings from the config, and they are part of the reviewed terms', () => {
		const t = parseLaunchpadConfig(rawConfig)
		expect(t.launchFeeVara).toBe(VARA)
		expect([t.snipeWindowBlocks, t.snipeMaxBuyBps, t.creatorMaxBps]).toEqual([20, 100, 1000])
		// A fee or cap change between review and signing aborts the launch.
		for (const change of [{ launch_fee_vara: (VARA * BigInt(2)).toString() }, { snipe_window_blocks: 0 }, { snipe_max_buy_bps: 50 }, { creator_max_bps: 500 }])
			expect(termsKey(parseLaunchpadConfig({ ...rawConfig, ...change }))).not.toBe(termsKey(t))
		// And a launch that froze another fee says so.
		expect(frozenTermsMismatch(t, makeLaunch({ ...frozen(t), launch_fee: VARA * BigInt(3) }))).toEqual(['launch fee'])
		expect(frozenTermsMismatch(t, makeLaunch({ ...frozen(t), launch_fee: VARA }))).toEqual([])
	})

	it('the message carries the fee plus the first buy', () => {
		expect(launchPayment({ launchFeeVara: VARA }, BigInt(0))).toEqual({ fee: VARA, firstBuy: BigInt(0), value: VARA })
		expect(launchPayment({ launchFeeVara: VARA }, BigInt(5) * VARA).value).toBe(BigInt(6) * VARA)
		const hook = src('lib/sails/use-launchpad.ts')
		expect(hook).toMatch(/const \{ value \} = launchPayment\(now, firstBuy\)/)
		expect(hook).toMatch(/run\(program\.launchpad\.launch\(meta, hash, minTokensOut\), account, \{ value, voucher \}\)/)
		expect(hook).not.toMatch(/value: firstBuy/)
	})

	it('shows the fee, the total and that sponsored gas never pays the fee', () => {
		expect(launchFeeText(VARA)).toMatch(/^1 VARA, paid from your wallet with the launch \(even when gas is sponsored\) to the protocol treasury/)
		expect(launchFeeText(BigInt(1_500_000) * VARA / BigInt(1000))).toMatch(/^1,500 VARA/)
		expect(launchFeeText(BigInt(0))).toBe('none')
		expect(sponsoredLaunchText).toMatch(/^gas only: the launch fee and any first buy come from your wallet/)
		const confirm = src('components/sections/tokens/create-token/confirm.tsx')
		expect(confirm).toMatch(/<InfoRow label="Launch fee" value=\{curveConfig \? launchFeeText\(curveConfig\.launchFeeVara\)/)
		expect(confirm).toMatch(/<InfoRow label="Gas sponsored by Tokenator" value=\{sponsoredLaunchText\} \/>/)
		expect(confirm).toMatch(/Your wallet sends \{formatVara\(launchPayment\(curveConfig, firstBuyPlanck\)\.value\)\} VARA with the launch/)
		const faq = src('components/sections/homepage/faq.tsx')
		expect(faq).not.toMatch(/curve launch costs only network gas/)
		expect(faq).toMatch(/never the launch fee, so your wallet must hold the fee/)
		expect(src('components/banners/create-token.tsx')).not.toMatch(/- free/)
	})

	it('maps LaunchFeeRequired to plain words', () => {
		expect(explainContractError("Program panicked with 'LaunchFeeRequired'")).toBe(CONTRACT_ERRORS.LaunchFeeRequired)
		expect(CONTRACT_ERRORS.LaunchFeeRequired).toMatch(/did not carry the launch fee, so nothing was launched/)
		expect(describeError({ launchFeeRequired: null })).toBe(CONTRACT_ERRORS.LaunchFeeRequired)
	})

	it('re-check RCF-12: a 402 from the voucher server explains the amounts and the launch falls back to the creator’s own gas', async () => {
		const body = { error: 'x', code: LAUNCH_FEE_UNFUNDED, launchFee: '1000000000000', required: '2000000000000', balance: '5' }
		expect(voucherRefusal(402, body)).toBe(
			'this wallet needs 2 VARA to launch: the 1 VARA launch fee plus the existential deposit. Free gas covers gas only, never the launch fee'
		)
		expect(voucherRefusal(402, { code: LAUNCH_FEE_UNFUNDED })).toMatch(/^this wallet needs more VARA to launch: the launch fee plus/)
		const fetchImpl = async () => ({ ok: false, status: 402, json: async () => body })
		const refusal = await requestVoucher('https://v.invalid', { address: '0x1', timestamp: 1, signature: '0x2' } as never, fetchImpl).catch((e) => e)
		expect(refusal).toBeInstanceOf(VoucherRefused)
		expect([refusal.status, refusal.code]).toEqual([402, LAUNCH_FEE_UNFUNDED])
		const hook = src('lib/sails/use-launchpad.ts')
		// The server's view of the balance may be wrong: its refusal no longer ends the launch. Every
		// sponsorship failure gets the fallback notice; the gas estimate stops a wallet that cannot pay.
		expect(hook).not.toMatch(/LAUNCH_FEE_UNFUNDED\)\s*throw/)
		expect(hook).not.toMatch(/Not launched: \$\{e\.message\}/)
		expect(hook).toMatch(/voucher = await getVoucher\(api, account, notify, sponsorship\?\.turnstileToken\)\s*\} catch \(e\) \{\s*notify\?\.\(sponsorshipFallbackNotice\(errorText\(e\)\)\)\s*\}/)
	})
})

function frozen(t: ReturnType<typeof parseLaunchpadConfig>) {
	return {
		fee_bps: t.feeBps,
		creator_fee_bps: t.creatorFeeBps,
		graduation_fee: t.graduationFeeVara,
		graduation_creator_share_bps: t.graduationCreatorShareBps,
		graduation_timeout_blocks: t.graduationTimeoutBlocks,
	}
}
