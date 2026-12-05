'use client'

import { useState } from 'react'
import { HexString } from '@gear-js/api'
import { useAlert } from '@gear-js/react-hooks'

import { CURVE_ENABLED } from '@/lib/consts'
import { formatVara } from '@/lib/curve'
import { FAILED_LAUNCH_CLAIM_TEXT, SMALL_SELLS_CLAIM_TEXT, claimButtonText, claimable, payoutsSummary } from '@/lib/curve/claims'
import { useAuth } from '@/lib/hooks/use-auth'
import { describeError, useExistentialDeposit, useLaunchpad, usePayoutsOf } from '@/lib/sails/use-launchpad'

/**
 * VARA the launchpad holds for this wallet (audit re-check RCF-04): a launch that failed around
 * its token's creation (under the zero token, which no token page shows) and sales below the
 * existential deposit under any launch. Read with `PayoutsOf`, claimed in one `ClaimAllPayouts`.
 */
export function LaunchRefunds() {
	const { walletAccount } = useAuth()
	const me = walletAccount?.decodedAddress as HexString | undefined
	const { data: held } = usePayoutsOf(CURVE_ENABLED ? me : undefined)
	const { claimAllPayouts } = useLaunchpad()
	const ed = useExistentialDeposit()
	const alert = useAlert()
	const [busy, setBusy] = useState(false)
	if (!CURVE_ENABLED || !me || !held) return null
	const { total, failed, launches } = payoutsSummary(held)
	if (total <= BigInt(0)) return null

	const claim = async () => {
		setBusy(true)
		try {
			alert.success(`Claimed ${formatVara(await claimAllPayouts())} VARA`)
		} catch (e) {
			alert.error(describeError(e))
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className="mb-6 flex flex-col gap-3 rounded-xl border border-[#B4FF69]/40 bg-[#B4FF69]/[4%] p-4 text-[13px] md:flex-row md:items-center md:justify-between">
			<div className="flex flex-col gap-1">
				<span className="font-semibold text-[#B4FF69]">Held for you: {formatVara(total)} VARA</span>
				{failed > BigInt(0) && (
					<span className="text-[#FDFDFD]/75">
						{formatVara(failed)} VARA: {FAILED_LAUNCH_CLAIM_TEXT}
					</span>
				)}
				{launches > 0 && (
					<span className="text-[#FDFDFD]/75">
						{formatVara(total - failed)} VARA from {launches} {launches === 1 ? 'token' : 'tokens'}: {SMALL_SELLS_CLAIM_TEXT}
					</span>
				)}
			</div>
			<button
				type="button"
				disabled={busy || ed === undefined || !claimable(total, ed)}
				onClick={claim}
				className="btn btn--primary shrink-0 px-5 py-2.5 disabled:bg-[#D0D3D9]"
			>
				{ed === undefined ? 'Claim all' : claimable(total, ed) ? 'Claim all' : claimButtonText(total, ed, (v) => formatVara(v))}
			</button>
		</div>
	)
}
