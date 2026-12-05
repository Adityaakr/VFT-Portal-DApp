'use client'

import { useState } from 'react'
import Link from 'next/link'
import Image from 'next/image'

import { Sprite } from '@/components/ui/sprite'
import {
	copyToClipboard,
	formatDistributedPercentage,
	formatUnits,
	prettyWord,
} from '@/lib/utils'
import {
	cleanText,
	getSafeHttpsUrl,
	getSafeImageSrc,
	getSafeSocialUrl,
	linkLabel,
} from '@/lib/sanitize'
import { useAlert } from '@gear-js/react-hooks'
import { HexString } from '@gear-js/api'
import { useFetchBalances } from '@/lib/hooks/use-fetch-balances'
import { useAuth } from '@/lib/hooks/use-auth'
import { Mint } from '@/components/common/token-mint'
import { CurveTokenSkeleton, CurveTokenView } from '@/components/sections/tokens/curve/curve-token-view'
import { useLaunchInfo } from '@/lib/sails/use-launchpad'
import { CLASSIC, CURVE_ENABLED } from '@/lib/consts'
import { CLASSIC_POWERS_NOTICE, classicPowers } from '@/lib/classic/powers'
import { useClassicRoles, useProgramCodeId } from '@/lib/sails/use-classic-roles'
import { noRoleHolderStatement } from '@/lib/classic/code-ids'
import { useClassicOrigin } from '@/lib/sails/use-classic-origin'
import { LEGACY_CLASSIC_NOTICE, UNKNOWN_CLASSIC_ORIGIN_NOTICE, type ClassicOrigin } from '@/lib/classic/legacy'
import { isVerifiedToken, NAMES_NOT_VERIFIED_NOTICE, VERIFIED_TOKEN_NOTE } from '@/lib/tokens/verified'

export interface IToken {
	description: string
	decimals: number
	distributed: string
	image: string
	id: `0x${string}`
	name: string
	symbol: string
	initialSupply: string
	maxSupply: string
	createdBy: HexString
	burned: string
	minted: string
	circulatingSupply: string
	holders: number
	telegram?: string
	twitter?: string
	website?: string
	discord?: string
	tokenomics?: string
}

type Props = {
	token: IToken
}

/** The live powers over this token (audit M-12): read from the token program, or a static notice. */
function CreatorPowers({
	roles,
	failed,
	codeId,
	me,
	creator,
}: {
	roles: ReturnType<typeof useClassicRoles>['data']
	failed: boolean
	/** The token program's code id from the chain: undefined while loading, null if unreadable. */
	codeId: string | null | undefined
	me?: string
	creator?: string
}) {
	const powers = roles ? classicPowers(roles) : []
	const who = (holders: string[]) =>
		holders
			.slice(0, 3)
			.map((h) => (h === me?.toLowerCase() ? 'you' : h === creator?.toLowerCase() ? `the creator (${prettyWord(h, 4)})` : prettyWord(h, 4)))
			.join(', ') + (holders.length > 3 ? ` and ${holders.length - 3} more` : '')
	return (
		<div className="w-full rounded-xl border border-[#FFB547]/40 bg-[#FFB547]/[6%] p-4 text-[12px] leading-relaxed text-[#FDFDFD]/85">
			<p className="mb-1 font-semibold text-[#FFB547]">Classic token: its roles are live</p>
			{!roles ? (
				<p>{failed ? CLASSIC_POWERS_NOTICE : 'Reading the token’s roles from the chain…'}</p>
			) : powers.length === 0 ? (
				// Only for code this site vouches for: other code can report anything (re-check RCF-08).
				<p>{noRoleHolderStatement(codeId, CLASSIC.TOKEN_CODE_IDS)}</p>
			) : (
				<ul className="flex list-disc flex-col gap-1 pl-4">
					{powers.map((p) => (
						<li key={p.role}>
							{p.role}: {who(p.holders)} {p.can}.
						</li>
					))}
				</ul>
			)}
		</div>
	)
}

/** A token made by an old Classic factory keeps the TransferToUsers bug (audit P3-10, M-12). */
function LegacyFactoryNotice({ origin }: { origin: ClassicOrigin | undefined }) {
	if (origin !== 'legacy' && origin !== 'unknown') return null
	return (
		<div className="w-full rounded-xl border border-[#FFB547]/40 bg-[#FFB547]/[6%] p-4 text-[12px] leading-relaxed text-[#FDFDFD]/85">
			<p className="mb-1 font-semibold text-[#FFB547]">
				{origin === 'legacy' ? 'Made by the old Classic factory' : 'Classic factory not confirmed'}
			</p>
			<p>{origin === 'legacy' ? LEGACY_CLASSIC_NOTICE : UNKNOWN_CLASSIC_ORIGIN_NOTICE}</p>
		</div>
	)
}

/** Names are not verified across registries (OD-8 b): said on every token not on the verified list. */
function NamesNotVerifiedNotice({ verified }: { verified: boolean }) {
	if (verified) return null
	return <p className="w-full text-[12px] leading-relaxed text-[#FDFDFD]/60">{NAMES_NOT_VERIFIED_NOTICE}</p>
}

/** Every link spells out where it goes (host and path), not just a platform icon (audit P4C-05). */
function SocialLink({ platform, href }: { platform: string; href: string }) {
	return (
		<Link href={href} target="_blank" rel="noreferrer" title={href} className="flex min-w-0 items-center gap-1.5">
			<Sprite name={platform} color="#B4FF69" className="size-5 shrink-0" />
			<span className="whitespace-nowrap text-[#FDFDFD]/80">{linkLabel(href)}</span>
		</Link>
	)
}

export function Token({ token: { id, ...rawToken } }: Props) {
	// Name, symbol and description are written by the token's creator: strip control and
	// bidi-override characters before anything below renders them.
	const token = {
		...rawToken,
		name: cleanText(rawToken.name),
		symbol: cleanText(rawToken.symbol),
		description: cleanText(rawToken.description),
	}
	const [isOpenMintModal, setIsOpenMintModal] = useState(false)
	const { walletAccount } = useAuth()
	const { balances } = useFetchBalances(isOpenMintModal, id)

	const alert = useAlert()
	// Curve tokens have a fixed supply and no roles to mint or burn; their stats live in the curve block.
	const { data: launch, isLoading: launchLoading } = useLaunchInfo(id, CURVE_ENABLED)
	const isCurve = !!launch
	const { data: roles, isError: rolesError } = useClassicRoles(id, !launchLoading && !isCurve)
	const codeId = useProgramCodeId(id, !launchLoading && !isCurve)
	const origin = useClassicOrigin(id, !launchLoading && !isCurve)
	const verified = isVerifiedToken(id)

	const onCopyLink = async () => {
		if (window) {
			await copyToClipboard({ value: window.location.href, alert })
		}
	}
	const onCopyAddress = async () => {
		await copyToClipboard({ value: id, alert })
	}

	const isAdmin = walletAccount?.decodedAddress === token.createdBy

	// Curve tokens get the trading terminal; wait for the chain before choosing a layout so it does not flash.
	if (CURVE_ENABLED && launchLoading) return <CurveTokenSkeleton />
	if (isCurve) return <CurveTokenView token={id} meta={token} />

	const tokenBalance = balances?.find(
		(balance) => balance.coin.id === id
	)?.balance

	const formattedBalance = formatUnits(
		BigInt(tokenBalance || '0'),
		token.decimals
	)

	const availableMint =
		BigInt(token.maxSupply) - BigInt(token.circulatingSupply)
	// Links come from token metadata: https only, and socials only on the platform's own hosts.
	const websiteHref = getSafeSocialUrl('website', token.website)
	const twitterHref = getSafeSocialUrl('twitter', token.twitter)
	const discordHref = getSafeSocialUrl('discord', token.discord)
	const telegramHref = getSafeSocialUrl('telegram', token.telegram)
	const tokenomicsHref = getSafeHttpsUrl(token.tokenomics)
	const imageSrc = getSafeImageSrc(token.image)

	const stats: [string, string][] = [
		['Holders', String(token.holders)],
		['Total supply', formatUnits(BigInt(token.circulatingSupply), token.decimals)],
		['Distributed', `${formatDistributedPercentage(token.distributed, token.maxSupply)}%`],
		['Minted', formatUnits(BigInt(token.minted), token.decimals)],
		['Burned', formatUnits(BigInt(token.burned), token.decimals)],
		['Initial supply', formatUnits(BigInt(token.initialSupply), token.decimals)],
		['Max supply', formatUnits(BigInt(token.maxSupply), token.decimals)],
		['Decimals', String(token.decimals)],
	]
	const canSend = !!tokenBalance && BigInt(tokenBalance) > 0 && !!walletAccount

	return (
		<section className="font-poppins my-6 flex flex-col gap-4 max-sm:my-4">
			<Mint
				isMintModalOpen={isOpenMintModal}
				available={availableMint}
				decimals={token.decimals}
				id={id}
				mintModalHandler={setIsOpenMintModal}
			/>
			<div className="flex flex-wrap items-start gap-6 rounded-2xl border border-[#2E3B55] bg-[#1D2C4B] p-5 max-sm:p-4">
				<div className="flex min-w-0 flex-1 basis-[420px] items-start gap-4">
					<Link
						href="/tokens"
						aria-label="Back to tokens"
						className="flex size-9 shrink-0 items-center justify-center rounded-full border border-[#2E3B55] text-[#FDFDFD]/80 transition hover:border-[#B4FF69] hover:text-primary"
					>
						←
					</Link>
					<Image
						src={imageSrc}
						alt={`Logo ${token.name}`}
						width={72}
						height={72}
						className="size-[72px] shrink-0 rounded-xl object-cover max-sm:size-14"
						unoptimized={true}
						onError={(e) => {
							const target = e.target as HTMLImageElement
							target.onerror = null // prevents looping
							target.src = '/images/no-token.png'
						}}
					/>
					<div className="flex min-w-0 flex-col gap-2">
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<h1 className="font-ps2p text-primary truncate text-[20px] max-sm:text-[14px]">{token.name}</h1>
							<span className="font-silkscreen text-[14px] text-[#FDFDFD]/70">{token.symbol}</span>
							{verified && (
								<span title={VERIFIED_TOKEN_NOTE} className="rounded-md border border-[#B4FF69]/60 px-1.5 text-[11px] text-primary">
									Verified
								</span>
							)}
							{tokenBalance && (
								<span className="text-[12px] text-[#FDFDFD]/60">
									You hold <span className="text-primary font-semibold">{formattedBalance}</span>
								</span>
							)}
						</div>
						<div className="flex flex-wrap items-center gap-1.5 text-[12px]">
							<button
								className="flex h-7 items-center gap-1.5 rounded-md border border-[#2E3B55] bg-[#0F1B34] px-2 text-[#FDFDFD]/80 transition hover:border-[#B4FF69]/60"
								onClick={onCopyAddress}
							>
								{prettyWord(id, 4)} <Sprite name="copy" color="#B4FF69" className="size-3" />
							</button>
							<button
								className="flex h-7 items-center gap-1.5 rounded-md border border-[#2E3B55] bg-[#0F1B34] px-2 text-[#FDFDFD]/80 transition hover:border-[#B4FF69]/60"
								onClick={onCopyLink}
							>
								<Sprite name="link" color="#B4FF69" className="size-3" /> Share
							</button>
							{tokenomicsHref && (
								<Link
									href={tokenomicsHref}
									title={tokenomicsHref}
									target="_blank"
									rel="noreferrer"
									className="flex h-7 items-center gap-1.5 rounded-md border border-[#2E3B55] bg-[#0F1B34] px-2 text-[#FDFDFD]/80 transition hover:border-[#B4FF69]/60"
								>
									<Sprite name="tokenomics" color="#B4FF69" className="size-3" /> Tokenomics ·{' '}
									<span className="whitespace-nowrap">{linkLabel(tokenomicsHref, 28)}</span>
								</Link>
							)}
							{websiteHref && <SocialLink platform="web" href={websiteHref} />}
							{twitterHref && <SocialLink platform="twitter" href={twitterHref} />}
							{discordHref && <SocialLink platform="discord" href={discordHref} />}
							{telegramHref && <SocialLink platform="telegram" href={telegramHref} />}
						</div>
						{token.description && (
							<p className="max-w-[640px] break-words text-[13px] leading-relaxed text-[#FDFDFD]/80">{token.description}</p>
						)}
						{(canSend || isAdmin) && (
							<div className="mt-1 flex flex-wrap items-center gap-2">
								{canSend && (
									<Link href={`/tokens/${id}/send/`} className="btn btn--primary px-5 py-2.5 md:py-2.5 md:text-[13px]">
										Send
									</Link>
								)}
								{isAdmin && availableMint > 0 && (
									<button
										onClick={() => setIsOpenMintModal(true)}
										className="btn border border-[#2E3B55] bg-[#0F1B34] px-5 py-2.5 text-[#FDFDFD] md:py-2.5 md:text-[13px]"
									>
										Mint tokens
									</button>
								)}
								{isAdmin && canSend && (
									<Link
										href={`/tokens/${id}/burn/`}
										className="btn border border-[#2E3B55] bg-[#0F1B34] px-5 py-2.5 text-[#FDFDFD] md:py-2.5 md:text-[13px]"
									>
										Burn
									</Link>
								)}
							</div>
						)}
					</div>
				</div>
				<CreatorPowers roles={roles} failed={rolesError} codeId={codeId} me={walletAccount?.decodedAddress} creator={token.createdBy} />
				<LegacyFactoryNotice origin={origin} />
				<NamesNotVerifiedNotice verified={verified} />
				<dl className="grid w-full max-w-[520px] grid-cols-2 gap-x-6 gap-y-2 rounded-xl border border-[#2E3B55] bg-[#0F1B34]/50 p-4 text-[12px] sm:grid-cols-4 lg:w-auto">
					{stats.map(([k, v]) => (
						<div key={k} className="flex min-w-0 flex-col gap-0.5">
							<dt className="text-[11px] text-[#FDFDFD]/55">{k}</dt>
							<dd className="truncate font-semibold tabular-nums" title={v}>
								{v}
							</dd>
						</div>
					))}
				</dl>
			</div>
		</section>
	)
}
