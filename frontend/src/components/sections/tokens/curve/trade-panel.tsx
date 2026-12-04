'use client'

import { useEffect, useMemo, useState } from 'react'
import { useAlert } from '@gear-js/react-hooks'
import { HexString } from '@gear-js/api'

import { Input } from '@/components/ui/input'
import { WalletModal } from '@/components/common/wallet-new/components/wallet-modal'
import { useAuth } from '@/lib/hooks/use-auth'
import { CURVE } from '@/lib/consts'
import {
	big,
	canGraduateNow,
	canSell,
	formatTokens,
	formatVara,
	GRAD_STEP_INDEX,
	GRAD_STEPS_TOTAL,
	isReconcilable,
	isRedeemState,
	isTradable,
	isUnwindableNow,
	minOutWithSlippage,
	parseTokens,
	parseVara,
	quoteOut,
	spotPricePlanck,
} from '@/lib/curve'
import type { Launch } from '@/lib/sails/launchpad'
import {
	describeError,
	useLaunchpad,
	useQuote,
	useVaraBalance,
	useVftBalance,
} from '@/lib/sails/use-launchpad'
import { cn } from '@/lib/utils'
import { SegmentedControl } from './segmented-control'
import { GraduatedCard } from './graduated-card'

type Side = 'buy' | 'sell'
const SLIPPAGE_OPTIONS = [50, 100, 300] // bps
const VARA_CHIPS = ['1', '5', '10', '25']
const PCT_CHIPS = [25, 50, 100]
const ZERO = BigInt(0)

type Props = {
	token: HexString
	launch: Launch
	symbol: string
}

function Row({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
	return (
		<div className="flex w-full items-center justify-between gap-3 px-3 py-2 odd:bg-[#FDFDFD]/[2%]">
			<span className="font-poppins text-[12px] font-semibold text-[#FDFDFD]/[80%]">{label}</span>
			<span className={cn('font-poppins text-right text-[12px]', highlight && 'text-primary')}>{value}</span>
		</div>
	)
}

/** Parses user input; returns undefined for anything that is not a plain positive decimal. */
function parseAmount(side: Side, raw: string, decimals: number | undefined): bigint | undefined {
	const value = raw.trim()
	if (!value) return ZERO
	if (!/^\d*\.?\d*$/.test(value) || value === '.') return undefined
	try {
		if (side === 'buy') return parseVara(value)
		// Token amounts are only parsed with the decimals the launchpad reports.
		return decimals === undefined ? undefined : parseTokens(value, decimals)
	} catch {
		return undefined
	}
}

/** What a redemption is, per state. Amounts always come from the contract's own `quote_sell`. */
const REDEEM_TEXT: Record<string, string> = {
	Aborted:
		'Graduation was unwound and buying is closed. Redeeming returns your share of the VARA this launch holds, in proportion to the tokens you hand back, with no fee.',
	Stuck:
		'The RivrDEX pair kept this launch’s pool VARA without creating the pool, so graduation cannot finish and buying is closed. Redeeming returns your share of the VARA this launch still holds, in proportion to the tokens you hand back, with no fee. After the graduation timeout anyone can unwind to recover what RivrDEX returns.',
}

export function TradePanel({ token, launch, symbol }: Props) {
	// Sell-only: an unwound or stuck launch, where selling is a fee-free pro-rata redemption.
	const aborted = isRedeemState(launch)
	const [side, setSide] = useState<Side>(aborted ? 'sell' : 'buy')
	const [amount, setAmount] = useState('')
	// Exact balance chosen with the 100 % chip, so no dust is left behind.
	const [exactAmount, setExactAmount] = useState<bigint | undefined>()
	const [slippageBps, setSlippageBps] = useState(100)
	const [pending, setPending] = useState<string | false>(false)
	const [walletOpen, setWalletOpen] = useState(false)
	const alert = useAlert()
	const { walletAccount } = useAuth()
	// The trade (side and amount) whose high price impact the user ticked; any other trade needs a new tick.
	const [impactAcceptedFor, setImpactAcceptedFor] = useState('')
	const { buy, sell, graduate, unwind, reconcile, isReady, canWrite, config } = useLaunchpad()
	const decimals = config?.decimals
	const fmtTokens = (units: bigint, digits = 2) => formatTokens(units, digits, decimals)
	const { data: varaBalance } = useVaraBalance(walletAccount?.address)
	const { data: tokenBalance } = useVftBalance(token, walletAccount?.decodedAddress)

	useEffect(() => {
		if (aborted) setSide('sell')
	}, [aborted])

	const parsed = useMemo(() => exactAmount ?? parseAmount(side, amount, decimals), [amount, side, exactAmount, decimals])
	const amountUnits = parsed ?? ZERO

	const { data: quote, isError: quoteError } = useQuote(token, side, amountUnits)
	const out = quoteOut(quote)
	const minOut = minOutWithSlippage(out, slippageBps)
	const price = spotPricePlanck(launch)
	const priceAfter = quote ? big(quote.price_after_e18) : price
	const impactBps = price > ZERO ? Math.abs(Number(((priceAfter - price) * BigInt(10000)) / price)) : 0
	const feePct = (Number(launch.fee_bps) / 100).toString()
	const sellWord = aborted ? 'Redeem' : 'Sell'
	// A redemption is pro rata, not a curve trade: it has no price impact to confirm.
	const highImpact = !aborted && !!quote && impactBps > CURVE.IMPACT_CONFIRM_BPS
	const tradeKey = `${side}:${amountUnits}`
	const impactAccepted = impactAcceptedFor === tradeKey

	const tradable = side === 'buy' ? isTradable(launch, config?.headBlock) : canSell(launch, config?.headBlock)
	const minTrade = config?.minTradeVara ?? ZERO
	const balancesLoaded = varaBalance !== undefined

	let blocker: string | undefined
	if (!isReady) blocker = 'Connecting…'
	else if (!canWrite) blocker = 'Loading the launchpad settings…'
	else if (launch.state === 'Graduating' || launch.state === 'Ready')
		blocker = `Graduating · step ${GRAD_STEP_INDEX[launch.step] ?? 1}/${GRAD_STEPS_TOTAL}`
	else if (launch.busy) blocker = 'A trade is settling, try again in a moment'
	else if (launch.state === 'Failed') blocker = 'Graduation paused'
	else if (!tradable) blocker = 'Trading is closed on this curve'
	else if (parsed === undefined) blocker = side === 'buy' ? 'Enter a VARA amount' : `Enter a ${symbol} amount`
	else if (side === 'buy' && amountUnits > ZERO && amountUnits < minTrade)
		blocker = `Minimum buy is ${formatVara(minTrade, 0)} VARA`
	else if (side === 'buy' && walletAccount && balancesLoaded && amountUnits > (varaBalance ?? ZERO) - CURVE.KEEP_VARA)
		blocker = `Insufficient VARA (keep ≥ ${formatVara(CURVE.KEEP_VARA, 0)} VARA for ED and gas)`
	else if (side === 'sell' && walletAccount && tokenBalance !== undefined && amountUnits > tokenBalance)
		blocker = `You hold ${fmtTokens(tokenBalance)} ${symbol}`
	else if (quoteError) blocker = 'Quote unavailable'

	const canSubmit =
		!!walletAccount && !blocker && amountUnits > ZERO && out > ZERO && !pending && (!highImpact || impactAccepted)

	const run = async (label: string, action: () => Promise<void>) => {
		setPending(label)
		try {
			await action()
		} catch (e) {
			alert.error(describeError(e))
		} finally {
			setPending(false)
		}
	}

	const onSubmit = () => {
		if (!walletAccount) return setWalletOpen(true)
		return run(side === 'buy' ? 'Buying' : `Approve 1/2, then ${sellWord.toLowerCase()} 2/2`, async () => {
			if (side === 'buy') {
				const receipt = await buy(token, amountUnits, minOut)
				alert.success(
					receipt.completed_curve
						? 'You completed the curve. Graduation starts now.'
						: `Bought ${fmtTokens(big(receipt.tokens))} ${symbol}`
				)
			} else {
				const { receipt, deferred } = await sell(token, amountUnits, minOut)
				const done = aborted ? 'Redeemed' : 'Sold'
				alert.success(
					deferred
						? `${done}. ${formatVara(big(receipt.vara))} VARA is held for you until your payouts reach 1 VARA; claim it below.`
						: `${done} for ${formatVara(big(receipt.vara))} VARA`
				)
			}
			setAmount('')
			setExactAmount(undefined)
		})
	}

	const onGraduate = () =>
		run('Graduating', async () => {
			const step = await graduate(token)
			alert.success(`Graduation step done: ${String(step)}`)
		})

	const onReconcile = () =>
		run('Resolving', async () => {
			await reconcile(token)
			alert.success('The stuck trade is resolved. Trading is open again.')
		})

	const onUnwind = () =>
		run('Unwinding', async () => {
			await unwind(token)
			alert.success('Graduation unwound. Holders can now redeem their tokens for the VARA the launch holds.')
		})

	if (launch.state === 'Graduated') {
		return (
			<aside className="min-w-0 rounded-2xl bg-[#1D2C4B] p-6 font-poppins border border-[#2E3B55]">
				<GraduatedCard launch={launch} />
			</aside>
		)
	}

	const actionButton = (label: string, onClick: () => void, enabled: boolean) => (
		<button
			type="button"
			onClick={onClick}
			disabled={!enabled || !!pending || !walletAccount || !canWrite}
			className="btn btn--primary font-ps2p w-full py-3 disabled:bg-[#D0D3D9]"
		>
			{label}
		</button>
	)

	return (
		<aside className="flex min-w-0 flex-col gap-5 rounded-2xl bg-[#1D2C4B] p-6 font-poppins max-sm:p-4 border border-[#2E3B55]">
			<SegmentedControl<Side>
				value={side}
				onChange={(v) => {
					setSide(v)
					setAmount('')
					setExactAmount(undefined)
				}}
				options={[
					{ value: 'buy', label: 'Buy', disabled: aborted },
					{ value: 'sell', label: sellWord },
				]}
			/>
			{aborted && (
				<p className="text-[12px] text-[#FDFDFD]/80">{REDEEM_TEXT[String(launch.state)] ?? REDEEM_TEXT.Aborted}</p>
			)}

			<Input
				label="Amount"
				placeholder="0"
				type="text"
				value={amount}
				suffix={side === 'buy' ? 'VARA' : symbol}
				onChange={(e) => {
					setExactAmount(undefined)
					setAmount(e.target.value.replace(',', '.'))
				}}
				disabled={!tradable || !!pending}
			/>
			<div className="flex flex-wrap gap-2">
				{side === 'buy'
					? VARA_CHIPS.map((chip) => (
							<button
								key={chip}
								type="button"
								onClick={() => {
									setExactAmount(undefined)
									setAmount(chip)
								}}
								className="rounded-sm border-2 border-[#2E3B55] px-2 py-1 text-[12px] transition hocus:border-primary"
							>
								{chip} VARA
							</button>
						))
					: PCT_CHIPS.map((pct) => (
							<button
								key={pct}
								type="button"
								disabled={!tokenBalance}
								onClick={() => {
									const units = ((tokenBalance ?? ZERO) * BigInt(pct)) / BigInt(100)
									setExactAmount(units)
									setAmount(fmtTokens(units, 6).replace(/,/g, ''))
								}}
								className="rounded-sm border-2 border-[#2E3B55] px-2 py-1 text-[12px] transition disabled:opacity-40 hocus:border-primary"
							>
								{pct} %
							</button>
						))}
			</div>
			{walletAccount && (
				<p className="text-[12px] text-[#FDFDFD]/80">
					Balance:{' '}
					<span className="text-primary">
						{side === 'buy'
							? `${formatVara(varaBalance ?? ZERO)} VARA`
							: `${fmtTokens(tokenBalance ?? ZERO)} ${symbol}`}
					</span>
				</p>
			)}

			<div className="rounded-lg border-2 border-[#2E3B55]">
				<Row
					label="You receive ≈"
					value={
						out > ZERO ? (side === 'buy' ? `${fmtTokens(out)} ${symbol}` : `${formatVara(out)} VARA`) : '—'
					}
				/>
				{!aborted && <Row label="Price impact" value={quote ? `${(impactBps / 100).toFixed(2)} %` : '—'} />}
				<Row label={aborted ? 'Fee' : `Fee ${feePct} %`} value={quote ? `${formatVara(big(quote.fee_vara))} VARA` : '—'} />
				<Row
					label="Min received"
					value={
						out > ZERO
							? side === 'buy'
								? `${fmtTokens(minOut)} ${symbol}`
								: `${formatVara(minOut)} VARA`
							: '—'
					}
				/>
				{quote?.completes_curve && (
					<Row label="This buy completes the curve" value={`refund ${formatVara(big(quote.refund_vara))} VARA`} highlight />
				)}
			</div>

			<div className="flex items-center justify-between gap-3">
				<span className="text-[12px] font-semibold text-[#FDFDFD]/[80%]">Slippage</span>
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

			{highImpact && !blocker && (
				<label className="flex cursor-pointer items-start gap-3 text-[12px]">
					<input
						type="checkbox"
						checked={impactAccepted}
						onChange={(e) => setImpactAcceptedFor(e.target.checked ? tradeKey : '')}
						className="mt-0.5 size-4 accent-primary"
					/>
					<span className="text-[#FF4F4F]">
						This trade moves the price by {(impactBps / 100).toFixed(1)} %. Tick to confirm you accept that.
					</span>
				</label>
			)}

			{blocker && <p className="text-[12px] text-[#FF4F4F]">{blocker}</p>}

			{isReconcilable(launch, config?.headBlock) && (
				<>
					{actionButton('Resolve stuck trade', onReconcile, true)}
					<p className="text-center text-[11px] text-[#FDFDFD]/60">
						A trade did not settle and is holding the curve. Anyone can clear it; it costs only gas.
					</p>
				</>
			)}
			{canGraduateNow(launch, config?.headBlock) && (
				<>
					{actionButton('Complete graduation', onGraduate, true)}
					<p className="text-center text-[11px] text-[#FDFDFD]/60">
						Anyone can trigger the next graduation step; it costs only gas.
					</p>
				</>
			)}
			{isUnwindableNow(launch, config?.headBlock) &&
				actionButton('Unwind and reopen sells', onUnwind, true)}
			{!['Ready', 'Failed', 'Graduating'].includes(launch.state) && (
				<button
					type="button"
					onClick={onSubmit}
					disabled={!!walletAccount && !canSubmit}
					className="btn btn--primary font-ps2p w-full py-3 disabled:bg-[#D0D3D9]"
				>
					{!walletAccount ? (
						'Connect Wallet'
					) : pending ? (
						<span className="flex w-full justify-center">
							{pending}
							<span className="w-6 after:flex after:animate-dots after:content-['']" />
						</span>
					) : side === 'buy' ? (
						`Buy ${symbol}`
					) : (
						`${sellWord} ${symbol}`
					)}
				</button>
			)}
			{side === 'sell' && (
				<p className="text-center text-[11px] text-[#FDFDFD]/60">
					{aborted ? 'Redeeming' : 'Selling'} takes two signatures: an approval, then the {aborted ? 'redemption' : 'sale'}.
				</p>
			)}
			<p className="text-center text-[11px] text-[#FDFDFD]/60">
				Trades settle in an open-source smart contract. Its admin can pause buys and change terms for future launches;
				see the About tab for what it and RivrDEX&apos;s admin can do.
			</p>
			<WalletModal onClose={() => setWalletOpen(false)} open={walletOpen} setOpen={setWalletOpen} />
		</aside>
	)
}
