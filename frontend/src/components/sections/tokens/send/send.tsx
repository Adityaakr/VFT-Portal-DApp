'use client'

import React from 'react'
import Link from 'next/link'
import { HexString } from '@gear-js/api'

import { BackButton } from '@/components/common/back-button'

import { useFetchBalances } from '@/lib/hooks/use-fetch-balances'
import { useAuth } from '@/lib/hooks/use-auth'
import { formatUnits } from '@/lib/utils'
import { CURVE_ENABLED } from '@/lib/consts'
import { isTransferLocked } from '@/lib/curve'
import { cleanText } from '@/lib/sanitize'
import { useLaunchInfo } from '@/lib/sails/use-launchpad'
import { SendAdmin } from './send-admin'
import { SendUser } from './send-user'

export interface IToken {
	admins: HexString[]
	decimals: number
	id: HexString
	initialSupply: string
	maxSupply: string
	name: string
	symbol: string
}

export type Props = {
	token: IToken
}

export const SendCoin = ({ token }: Props) => {
	const { balances } = useFetchBalances(undefined, token.id)

	const { walletAccount } = useAuth()
	// A curve token moves only through the curve until it graduates; the chain is asked, not the indexer.
	const { data: launch, isLoading: launchLoading } = useLaunchInfo(token.id, CURVE_ENABLED)
	const transferLocked = isTransferLocked(launch)

	const tokenBalance =
		balances.find((b) => b.coin.id === token.id)?.balance || '0'

	const formattedBalance = formatUnits(BigInt(tokenBalance), token.decimals)

	const isAdmin = token.admins.find(
		(admin) => admin === walletAccount?.decodedAddress
	)
	return (
		<div className="ju my-10 flex items-start max-sm:flex-col">
			<BackButton />
			<div className="flex flex-col items-center gap-3 max-sm:w-full">
				<div className="flex items-center justify-between">
					<h1 className="text-primary text-[28px] max-sm:text-[16px]">Send</h1>
				</div>

				<div className="bg-blue-light flex w-[660px] flex-col gap-6 rounded-[40px] p-10 max-sm:w-full max-sm:rounded-[20px] max-sm:px-4 max-sm:py-10">
					<h3 className="text-center uppercase">{cleanText(token.name)}</h3>
					<p className="font-poppins text-primary text-center text-[16px] font-medium">
						{formattedBalance} {cleanText(token.symbol)}
					</p>

					{CURVE_ENABLED && launchLoading ? (
						<div className="h-24 animate-pulse rounded-lg bg-[#FDFDFD]/[4%]" />
					) : transferLocked ? (
						<div className="font-poppins flex flex-col items-center gap-4 text-center">
							<p className="text-[14px] text-[#FDFDFD]/80">
								This token is still on its bonding curve, so it cannot be sent between wallets yet. Sending opens
								when it graduates to RivrDEX. Until then you can sell it back on the curve.
							</p>
							<Link href={`/tokens/${token.id}`} className="btn btn--primary px-5 py-2.5 md:py-2.5 md:text-[13px]">
								Open token page
							</Link>
						</div>
					) : (
						<div className="font-poppins flex flex-col gap-3">
							Send to
							{isAdmin ? (
								<SendAdmin
									id={token.id}
									tokenBalance={tokenBalance}
									decimals={token.decimals}
								/>
							) : (
								walletAccount && (
									<SendUser
										id={token.id}
										tokenBalance={tokenBalance}
										decimals={token.decimals}
									/>
								)
							)}
						</div>
					)}
				</div>
			</div>
		</div>
	)
}
