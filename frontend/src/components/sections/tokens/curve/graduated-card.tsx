'use client'

import Link from 'next/link'
import { Sprite } from '@/components/ui/sprite'
import { big, formatTokens, formatVara, rivrdexPoolUrl, rivrdexTradeUrl } from '@/lib/curve'
import { shortAddress } from '@/lib/sanitize'
import type { Launch } from '@/lib/sails/launchpad'
import { POOL_RISK } from '@/lib/curve/disclosures'

export function GraduatedCard({ launch }: { launch: Launch }) {
	const pair = launch.pair as string
	return (
		<div className="flex flex-col gap-5">
			<h3 className="uppercase max-sm:text-[14px]">Graduated</h3>
			<p className="font-poppins text-[14px] text-[#FDFDFD]/80">
				Trading moved to RivrDEX. The curve sent {formatVara(big(launch.pool_vara), 0)}{' '}
				<span className="font-silkscreen">VARA</span> and {formatTokens(big(launch.pool_tokens), 0)} tokens into the
				pool.{big(launch.lp_burned) > BigInt(0) && ' The LP tokens were sent to the burn address.'}
				{launch.roles_renounced && ' Every mint, burn and admin role on the token is renounced.'}
			</p>
			<p className="font-poppins text-[12px] text-[#FDFDFD]/60">{POOL_RISK}</p>
			<Link
				href={rivrdexTradeUrl(launch.token as string, pair)}
				target="_blank"
				rel="noreferrer"
				className="btn btn--primary w-full gap-2 py-3"
			>
				Trade on RivrDEX
				<Sprite name="arrow-right-up" className="size-4" aria-hidden />
			</Link>
			<a
				href={rivrdexPoolUrl(pair)}
				target="_blank"
				rel="noreferrer"
				className="link link-primary font-poppins mx-auto text-[14px]"
			>
				View pool
			</a>
			<p className="font-poppins text-center text-[11px] text-[#FDFDFD]/60">
				Pool {shortAddress(pair)}. Check it matches on RivrDEX before you trade.
			</p>
		</div>
	)
}
