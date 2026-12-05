'use client'

import { useState } from 'react'
import { HexString } from '@gear-js/api'
import { useAlert } from '@gear-js/react-hooks'

import { CURVE_ENABLED } from '@/lib/consts'
import { formatVara } from '@/lib/curve'
import { FAILED_LAUNCH_CLAIM_TEXT, FAILED_LAUNCH_KEY, claimButtonText, claimable } from '@/lib/curve/claims'
import { useAuth } from '@/lib/hooks/use-auth'
import { describeError, useExistentialDeposit, useLaunchpad, usePendingPayout } from '@/lib/sails/use-launchpad'

/**
 * VARA the launchpad holds for this wallet from a launch that failed around its token's creation
 * (audit re-check RCF-04). Token pages only show what is held for their own token; this is the
 * one place the zero-token entry is shown and claimed.
 */
export function LaunchRefunds() {
	const { walletAccount } = useAuth()
	const me = walletAccount?.decodedAddress as HexString | undefined
	const { data: held } = usePendingPayout(CURVE_ENABLED ? FAILED_LAUNCH_KEY : undefined, me)
	const { claimPayout } = useLaunchpad()
	const ed = useExistentialDeposit()
	const alert = useAlert()
	const [busy, setBusy] = useState(false)
	if (!CURVE_ENABLED || !me || !held || held <= BigInt(0)) return null

	const claim = async () => {
		setBusy(true)
		try {
			alert.success(`Claimed ${formatVara(await claimPayout(FAILED_LAUNCH_KEY))} VARA`)
		} catch (e) {
			alert.error(describeError(e))
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className="mb-6 flex flex-col gap-3 rounded-xl border border-[#B4FF69]/40 bg-[#B4FF69]/[4%] p-4 text-[13px] md:flex-row md:items-center md:justify-between">
			<div className="flex flex-col gap-1">
				<span className="font-semibold text-[#B4FF69]">Held for you: {formatVara(held)} VARA</span>
				<span className="text-[#FDFDFD]/75">{FAILED_LAUNCH_CLAIM_TEXT}</span>
			</div>
			<button
				type="button"
				disabled={busy || ed === undefined || !claimable(held, ed)}
				onClick={claim}
				className="btn btn--primary shrink-0 px-5 py-2.5 disabled:bg-[#D0D3D9]"
			>
				{ed === undefined ? 'Claim' : claimButtonText(held, ed, (v) => formatVara(v))}
			</button>
		</div>
	)
}
