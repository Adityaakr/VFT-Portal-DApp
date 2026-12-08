'use client'

import React, { useState } from 'react'
import dynamic from 'next/dynamic'
import Image from 'next/image'
import { useAtom } from 'jotai'

import { ICreateTokenForm } from './schema'
import { useAlert } from '@gear-js/react-hooks'
import { createdTokenAtom, launchModeAtom, stepAtom } from '.'
import { Created } from './created'
import { cn, getGatewayUrl, parseUnits, uploadToIpfs } from '@/lib/utils'
import { useMessages, useResolveSpawn } from '@/lib/sails/use-send-message-factory'
import { ClassicSpawnPendingError, spawnResolutionText } from '@/lib/sails/classic-tx'
import { useAuth } from '@/lib/hooks/use-auth'
import { Input } from '@/components/ui/input'
import { describeError, useLaunchpad, vouchersEnabled } from '@/lib/sails/use-launchpad'
import { voucherWidget } from '@/lib/sails/sponsorship'
import { formatTokens, formatVara, minOutWithSlippage, parseVara } from '@/lib/curve'
import { quoteFirstBuy } from '@/lib/curve/math'
import { CURVE, CURVE_ENABLED, TURNSTILE_SITE_KEY } from '@/lib/consts'
import { POOL_RISK, raiseSplitText } from '@/lib/curve/disclosures'
import { formatBps, launchPayment, raiseSplit } from '@/lib/curve/terms'
import { graduationTermsText, launchFeeText, sponsoredLaunchText } from '@/lib/curve/disclosures'
import { approxDuration, bindingCap, buyCapError, capText, firstBuyCaps, firstBuyMaxGross } from '@/lib/curve/caps'
import Link from 'next/link'
import { QueuedChangesNotice } from '@/components/sections/tokens/curve/queued-changes'

// The literal env check lets the bundler drop the widget (and Cloudflare's script) from builds
// that have no site key.
const Turnstile = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
	? dynamic(() => import('@/components/common/turnstile/turnstile'), { ssr: false })
	: null

interface Props {
	data: ICreateTokenForm | undefined
}

const SLIPPAGE_OPTIONS = [50, 100, 300] // bps

function InfoRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex w-full items-center justify-between p-3 odd:bg-[#FDFDFD]/[2%]">
			<span className="font-poppins text-[12px] font-semibold text-[#FDFDFD]/[80%]">{label}</span>
			<p className="ml-2 text-right text-[x-small]">{value}</p>
		</div>
	)
}

export const ConfirmCreate = ({ data }: Props) => {
	const [isPending, setIsPending] = useState(false)
	const [, setStep] = useAtom(stepAtom)
	const [mode] = useAtom(launchModeAtom)
	const [, setCreatedToken] = useAtom(createdTokenAtom)
	const [isCreated, setIsCreated] = useState(false)
	const [imageLink, setImageLink] = useState('')
	const [firstBuy, setFirstBuy] = useState('')
	const [acceptTerms, setAcceptTerms] = useState(false)
	// A Classic creation the factory reported as `SpawnPending` (G3-FE-05): settled with `ResolveSpawn`.
	const [pendingSpawn, setPendingSpawn] = useState<{ program: `0x${string}`; text: string } | undefined>()
	const [resolving, setResolving] = useState(false)
	const resolveSpawn = useResolveSpawn()
	const [slippageBps, setSlippageBps] = useState(100)
	const { walletAccount } = useAuth()
	const sendMessage = useMessages()
	const { launch, canWrite, config: curveConfig } = useLaunchpad()
	const alert = useAlert()
	const curve = mode === 'curve' && CURVE_ENABLED
	// Human check for the image upload; a token works once, so a new one is asked for after each try.
	const [turnstileToken, setTurnstileToken] = useState('')
	const [turnstileRound, setTurnstileRound] = useState(0)
	// A second check for the gas-sponsorship request (M-20); its own widget, so each request gets a
	// fresh token of its own (tokens are single-use).
	const sponsored = curve && vouchersEnabled()
	const [voucherToken, setVoucherToken] = useState('')
	const [voucherRound, setVoucherRound] = useState(0)
	// The image already pinned in this session, so a retried signature does not upload it again.
	const [uploaded, setUploaded] = useState<{ file: File; url: string } | undefined>(undefined)

	const onCreate = async () => {
		if (!data) return
		if (!walletAccount) {
			alert.error('Connect a wallet first')
			return
		}
		setIsPending(true)

		try {
			let ipfsUrl = uploaded && uploaded.file === data.image ? uploaded.url : undefined
			if (!ipfsUrl) {
				;[ipfsUrl] = await uploadToIpfs([data.image], turnstileToken || undefined).finally(() => {
					if (Turnstile) setTurnstileRound((n) => n + 1)
				})
				setUploaded({ file: data.image, url: ipfsUrl })
			}
			const linkIPFSImage = getGatewayUrl(ipfsUrl)
			setImageLink(linkIPFSImage)
			if (!walletAccount || !linkIPFSImage) return

			const external_links = {
				image: linkIPFSImage,
				website: data?.external_links?.website || null,
				telegram: data?.external_links?.telegram || null,
				twitter: data?.external_links?.twitter || null,
				discord: data?.external_links?.discord || null,
				tokenomics: data?.external_links?.tokenomics || null,
			}

			if (curve) {
				if (!curveConfig) return
				const value = firstBuy ? parseVara(firstBuy) : BigInt(0)
				// The least the first buy may return: the quote on the reviewed config, less the chosen
				// slippage. If the config changes before the launch lands, the contract refunds the buy.
				const quote = value > BigInt(0) ? quoteFirstBuy(curveConfig, value) : null
				if (value > BigInt(0) && !quote) throw new Error('This first buy cannot be quoted on the current launchpad config.')
				const minTokensOut = quote ? minOutWithSlippage(quote.tokensOut, slippageBps) : BigInt(0)
				const result = await launch(
					{
						name: data.name,
						symbol: data.symbol,
						description: data.description,
						...external_links,
					},
					value,
					minTokensOut,
					(message) => alert.info(message),
					curveConfig,
					{ turnstileToken: voucherToken || undefined }
				).finally(() => {
					// Spent or not, the next try asks the widget for a new token.
					if (Turnstile && sponsored) setVoucherRound((n) => n + 1)
				})
				setCreatedToken(result.token)
				if (result.firstBuySkipped) {
					alert.error(`Token launched, but the first buy was refunded (${result.firstBuySkipped}). You can buy from the token page.`)
				}
				if (result.termsChanged) {
					alert.error(`The launchpad’s terms changed while your launch was in flight; your token has: ${result.termsChanged.join(', ')}. See its About tab.`)
				}
				setIsCreated(true)
				return
			}

			const decimals = data.decimals || 0
			// parsing here and not in the schema,
			// because the schema values are being set to come back to previous step
			const inititalSupply = parseUnits(data.initial_supply?.toString() || '0', decimals).toString()
			const maxSupply = parseUnits(data.max_supply?.toString() || '0', decimals).toString()

			const sendMessageResult = await sendMessage('createFungibleProgram', {
				name: data.name,
				symbol: data.symbol,
				decimals,
				description: data.description,
				external_links,
				initial_supply: inititalSupply,
				max_supply: maxSupply,
				admin_id: walletAccount.decodedAddress,
			})

			if (sendMessageResult) {
				setIsCreated(true)
			}
		} catch (error) {
			if (error instanceof ClassicSpawnPendingError) {
				setPendingSpawn({ program: error.program, text: error.message })
				return
			}
			console.error('Error sending message:', error)
			alert.error(describeError(error))
		} finally {
			setIsPending(false)
		}
	}

	const onResolveSpawn = async () => {
		if (!pendingSpawn) return
		setResolving(true)
		try {
			const outcome = spawnResolutionText(await resolveSpawn(pendingSpawn.program), (v) => formatVara(v))
			if (outcome.listed) {
				alert.success(outcome.text)
				setPendingSpawn(undefined)
				setIsCreated(true)
			} else if (outcome.settled) {
				alert.info(outcome.text)
				setPendingSpawn(undefined)
			} else alert.info(outcome.text)
		} catch (error) {
			alert.error(describeError(error))
		} finally {
			setResolving(false)
		}
	}

	const firstBuyPlanck = (() => {
		try {
			return firstBuy ? parseVara(firstBuy) : BigInt(0)
		} catch {
			return -BigInt(1)
		}
	})()
	const firstBuyQuote =
		curveConfig && firstBuyPlanck > BigInt(0) ? quoteFirstBuy(curveConfig, firstBuyPlanck) : null
	// The first buy is the creator's, inside the anti-snipe window (M-09): the contract refuses the
	// whole launch if it takes more than either cap.
	const firstCaps = curveConfig ? firstBuyCaps(curveConfig) : undefined
	const firstCap = firstCaps ? bindingCap(firstCaps) : undefined
	const firstCapError = firstCaps && firstBuyQuote ? buyCapError(firstCaps, firstBuyQuote.tokensOut) : undefined
	const firstBuyMax = curveConfig ? firstBuyMaxGross(curveConfig) : undefined
	const firstBuyError =
		firstBuyPlanck < BigInt(0)
			? 'Enter a VARA amount'
			: firstBuyPlanck > BigInt(0) && curveConfig && firstBuyPlanck < curveConfig.minTradeVara
				? `Minimum first buy is ${formatVara(curveConfig.minTradeVara, 0)} VARA`
				: firstBuyPlanck > BigInt(0) && curveConfig && !firstBuyQuote
					? 'This amount cannot be quoted on the current launchpad config'
					: firstCapError && firstCap && curveConfig
						? capText(firstCap.cap, {
								tokens: formatTokens(firstCap.maxTokens, 0, curveConfig.decimals),
								symbol: data?.symbol ?? '',
								vara: firstBuyMax !== undefined ? formatVara(firstBuyMax) : undefined,
								first: true,
							})
						: ''
	// A curve launch waits for the launchpad's on-chain config: fees and supply shown here come from it.
	const canConfirm =
		!isPending &&
		(!Turnstile || !!turnstileToken || uploaded?.file === data?.image) &&
		(!curve || (acceptTerms && !firstBuyError && canWrite && !!curveConfig))

	return (
		<div className="flex flex-col items-center gap-3 overflow-hidden">
			<h1 className="text-primary text-[28px] max-sm:text-center max-sm:text-[16px]">
				{curve ? 'Launch Token' : 'Create Token'}
			</h1>
			<div className="bg-blue-light flex w-[660px] flex-col gap-6 rounded-[40px] p-10 max-sm:w-full max-sm:rounded-[20px]">
				<div className="mx-auto w-2/5 max-sm:w-[70%]">
					<ol className="flex w-full items-center">
						<li className="after:border-primary flex w-full items-center text-[#0F1B34] after:inline-block after:h-1 after:w-full after:border-4 after:border-b after:content-['']">
							<span className="bg-primary flex size-10 shrink-0 items-center justify-center rounded-full max-sm:size-7 max-sm:text-[12px]">
								1
							</span>
						</li>
						<li
							className={cn(
								"flex w-full items-center text-[#0F1B34] after:inline-block after:h-1 after:w-full after:border-4 after:border-b after:border-[#D0D3D9] after:content-['']",
								isCreated && 'after:border-primary'
							)}
						>
							<span className="bg-primary flex size-10 shrink-0 items-center justify-center rounded-full max-sm:size-7 max-sm:text-[12px]">
								2
							</span>
						</li>
						<li className="flex w-0 items-center text-[#0F1B34] max-sm:w-auto">
							<span
								className={cn(
									'flex size-10 shrink-0 items-center justify-center rounded-full bg-[#D0D3D9] max-sm:size-7 max-sm:text-[12px]',
									isCreated && 'bg-primary'
								)}
							>
								3
							</span>
						</li>
					</ol>
				</div>
				{!isCreated ? (
					<>
						<h3 className="text-center uppercase">Confirm Details</h3>
						{data && (
							<div className="font-poppins flex flex-col gap-5 break-words">
								<div className="flex justify-center">
									<Image
										src={URL.createObjectURL(data.image)}
										alt={`Logo ${data.name}`}
										width={100}
										height={100}
										unoptimized={true}
										className="size-25 rounded-full object-cover"
										onError={(e) => {
											const target = e.target as HTMLImageElement
											target.onerror = null // prevents looping
											target.src = '/images/no-token.png'
										}}
									/>
								</div>

								<div className="flex justify-between">
									<div className="w-1/2">
										<span className="text-sm text-[#A4AAB6]">Name/Symbol</span>
										<p>
											{data.name}
											<span className="text-sm opacity-80"> {data.symbol}</span>
										</p>
									</div>

									<div className="w-1/2">
										<span className="text-sm text-[#A4AAB6]">{curve ? 'Supply / Curve target' : 'Decimals'}</span>
										<p>
											{curve
												? curveConfig
													? `${formatTokens(curveConfig.totalSupply, 0, curveConfig.decimals)} / ${formatVara(curveConfig.raiseTargetVara, 0)} VARA`
													: 'Loading…'
												: data.decimals}
										</p>
									</div>
								</div>

								{!curve && (
									<div className="flex justify-between">
										<div className="w-1/2">
											<span className="text-sm text-[#A4AAB6]">Initial Supply</span>
											<p>{data.initial_supply?.toLocaleString('us')}</p>
										</div>

										<div className="w-1/2">
											<span className="text-sm text-[#A4AAB6]">Max Supply</span>
											<p>{data.max_supply?.toLocaleString('us')}</p>
										</div>
									</div>
								)}

								{(data.external_links.website || data.external_links.twitter) && (
									<div className="flex justify-between max-sm:flex-col">
										{data.external_links.website && (
											<div className="w-1/2 max-sm:w-full">
												<span className="text-sm text-[#A4AAB6]">Website</span>
												<p className="">{data.external_links.website}</p>
											</div>
										)}

										{data.external_links.twitter && (
											<div className="w-1/2 max-sm:w-full">
												<span className="text-sm text-[#A4AAB6]">Twitter</span>
												<p>{data.external_links.twitter}</p>
											</div>
										)}
									</div>
								)}

								{(data.external_links.telegram || data.external_links.discord) && (
									<div className="flex justify-between max-sm:flex-col">
										{data.external_links.telegram && (
											<div className="w-1/2 max-sm:w-full">
												<span className="text-sm text-[#A4AAB6]">Telegram</span>
												<p>{data.external_links.telegram}</p>
											</div>
										)}

										{data.external_links.discord && (
											<div className="w-1/2 max-sm:w-full">
												<span className="text-sm text-[#A4AAB6]">Discord</span>
												<p>{data.external_links.discord}</p>
											</div>
										)}
									</div>
								)}

								<div className="break-words">
									<span className="text-sm text-[#A4AAB6]">Description</span>
									<p className="whitespace-pre-line break-words">{data.description}</p>
								</div>

								{curve && (
									<>
										<div className="flex flex-col rounded-lg border-2 border-[#2E3B55]">
											<InfoRow label="Launch fee" value={curveConfig ? launchFeeText(curveConfig.launchFeeVara) : 'Loading…'} />
											{vouchersEnabled() && <InfoRow label="Gas sponsored by Tokenator" value={sponsoredLaunchText} />}
											<InfoRow
												label={curveConfig ? `Trade fee ${formatBps(curveConfig.feeBps)}` : 'Trade fee'}
												value={
													curveConfig
														? `${formatBps(curveConfig.creatorFeeBps)} you / ${formatBps(curveConfig.feeBps - curveConfig.creatorFeeBps)} protocol`
														: 'Loading…'
												}
											/>
											<InfoRow
												label={
													curveConfig
														? `Graduation fee ${formatBps(raiseSplit(curveConfig).graduationFeeBps)} of the raise`
														: 'Graduation fee'
												}
												value={
													curveConfig
														? `${formatVara(curveConfig.graduationFeeVara, 0)} VARA · after RivrDEX’s ${formatVara(curveConfig.pairCreationFeeVara, 0)} VARA pair fee, ${formatBps(curveConfig.graduationCreatorShareBps)} of it to you`
														: 'Loading…'
												}
											/>
											<InfoRow
												label="Lists on RivrDEX"
												value={curveConfig ? `when the curve sells out · ${raiseSplitText(raiseSplit(curveConfig))}` : 'Loading…'}
											/>
											<InfoRow
												label="Graduation deadlines"
												value={curveConfig ? graduationTermsText(curveConfig) : 'Loading…'}
											/>
											<InfoRow label="Token roles" value="held by the launchpad until graduation, then given up" />
											{curveConfig && (
												<InfoRow
													label="Anti-snipe and creator cap"
													value={`${
														curveConfig.snipeWindowBlocks > 0
															? `for ${curveConfig.snipeWindowBlocks} blocks (${approxDuration(curveConfig.snipeWindowBlocks)}) after launch one buy, yours included, may take at most ${formatBps(curveConfig.snipeMaxBuyBps)} of the curve · `
															: ''
													}your wallet may hold at most ${formatBps(curveConfig.creatorMaxBps)} of the curve until graduation`}
												/>
											)}
											<p className="p-3 text-[11px] leading-relaxed text-[#FDFDFD]/60">{POOL_RISK}</p>
										</div>
										<QueuedChangesNotice />
										<Input
											label="First buy (optional)"
											placeholder="0"
											type="number"
											min="0"
											step="any"
											value={firstBuy}
											suffix="VARA"
											onChange={(e) => setFirstBuy(e.target.value)}
											error={firstBuyError}
											tooltip="Buy at the opening price in the same transaction. It is your VARA, not the voucher's, and it is shown publicly as 'Creator holds X %'."
										/>
										{firstBuyQuote && curveConfig && !firstBuyError && (
											<>
												<p className="text-sm text-[#A4AAB6]">
													You receive about {formatTokens(firstBuyQuote.tokensOut, 0, curveConfig.decimals)} {data.symbol} (at
													least {formatTokens(minOutWithSlippage(firstBuyQuote.tokensOut, slippageBps), 0, curveConfig.decimals)},
													or the buy is refunded) for {formatVara(firstBuyQuote.grossUsed)} VARA including the trade fee.
													{firstBuyQuote.completesCurve &&
														` This buys the whole curve: ${formatVara(firstBuyQuote.refund)} VARA is refunded and the token graduates.`}{' '}
													Keep ≥ {formatVara(CURVE.KEEP_VARA, 0)} VARA for gas.
												</p>
												<div className="flex items-center justify-between gap-3">
													<span className="text-sm text-[#A4AAB6]">Slippage</span>
													<div className="flex gap-2">
														{SLIPPAGE_OPTIONS.map((bps) => (
															<button
																key={bps}
																type="button"
																onClick={() => setSlippageBps(bps)}
																className={cn(
																	'rounded-sm border-2 px-2 py-1 text-[12px] transition',
																	slippageBps === bps ? 'border-primary text-primary' : 'border-[#2E3B55] hocus:border-primary'
																)}
															>
																{bps / 100} %
															</button>
														))}
													</div>
												</div>
											</>
										)}
										{curveConfig && firstBuyPlanck >= BigInt(0) && (
											<p className="text-sm text-[#A4AAB6]">
												Your wallet sends {formatVara(launchPayment(curveConfig, firstBuyPlanck).value)} VARA with the launch: the{' '}
												{formatVara(curveConfig.launchFeeVara)} VARA launch fee
												{firstBuyPlanck > BigInt(0) ? ` and your ${formatVara(firstBuyPlanck)} VARA first buy` : ''}, plus network gas
												{sponsored ? ' (sponsored when free gas is available)' : ''}.
											</p>
										)}
										<label className="flex cursor-pointer items-start gap-3 text-sm">
											<input
												type="checkbox"
												checked={acceptTerms}
												onChange={(e) => setAcceptTerms(e.target.checked)}
												className="mt-1 size-4 accent-primary"
											/>
											<span className="text-[#FDFDFD]/80">
												I accept the{' '}
												<Link href="/terms" target="_blank" className="link link-primary">
													Tokenator curve launch terms
												</Link>
												. The token is mine to promote; the curve
												contract, not Tokenator, holds buyers&apos; VARA until graduation.
											</span>
										</label>
									</>
								)}
							</div>
						)}

						{Turnstile && (
							<div className="font-poppins flex flex-col gap-2">
								<Turnstile siteKey={TURNSTILE_SITE_KEY} onToken={setTurnstileToken} resetKey={turnstileRound} />
								<p className="text-center text-[12px] text-[#FDFDFD]/60">
									A quick check that you are human, so the image upload stays free for everyone.
								</p>
							</div>
						)}

						{Turnstile && sponsored && (
							<div className="font-poppins flex flex-col gap-2">
								<Turnstile
									siteKey={TURNSTILE_SITE_KEY}
									onToken={setVoucherToken}
									resetKey={voucherRound}
									{...voucherWidget(walletAccount?.decodedAddress)}
								/>
								<p className="text-center text-[12px] text-[#FDFDFD]/60">
									One more check, for free gas. If it does not pass, you can still launch by paying your own gas.
								</p>
							</div>
						)}

						{pendingSpawn && (
							<div className="font-poppins flex flex-col gap-3 rounded-lg border-2 border-[#2E3B55] p-4 text-[12px]">
								<p className="text-[#FDFDFD]/85">{pendingSpawn.text}</p>
								<p className="break-all text-[#FDFDFD]/60">Token program: {pendingSpawn.program}</p>
								<button
									type="button"
									className="bg-primary w-full rounded-lg py-3 text-black disabled:bg-[#D0D3D9]"
									onClick={onResolveSpawn}
									disabled={resolving}
								>
									{resolving ? 'Settling…' : 'Settle the creation'}
								</button>
							</div>
						)}

						<div className="mt-7 flex gap-3">
							<button
								className="mx-auto w-full rounded-lg bg-[#0F1B34] py-3 text-white max-sm:text-[3vw]"
								onClick={() => setStep('create')}
								disabled={isPending}
							>
								Back
							</button>
							<button
								className="bg-primary mx-auto w-full rounded-lg py-3 text-black disabled:bg-[#D0D3D9]"
								onClick={onCreate}
								disabled={!canConfirm || !!pendingSpawn}
							>
								{isPending ? (
									<span className="mx-auto flex w-1/2 max-sm:w-4/5 max-sm:text-[3vw]">
										Pending
										<span className="after:animate-dots w-full after:flex after:content-['']"></span>
									</span>
								) : curve ? (
									'Launch'
								) : (
									'Confirm'
								)}
							</button>
						</div>
					</>
				) : (
					<Created name={data!.name} image={imageLink} launched={curve} />
				)}
			</div>
		</div>
	)
}
