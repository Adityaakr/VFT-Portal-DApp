'use client'

import { useApi } from '@gear-js/react-hooks'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { GearApi, HexString, decodeAddress } from '@gear-js/api'
import { TransactionBuilder, ZERO_ADDRESS } from 'sails-js'
import { useCallback, useMemo } from 'react'

import { CURVE, CURVE_ENABLED, LAUNCHPAD, TURNSTILE_SITE_KEY } from '@/lib/consts'
import { useAuth } from '@/lib/hooks/use-auth'
import { LaunchpadProgram, type Launch, type Quote, type TokenMeta, type TradeReceipt } from './launchpad'
import { SailsProgram as VftProgram } from './meme-ft'
import { termsHash } from '@/lib/terms'
import { applicableLaunchTermChanges, termsChangeApplicableText } from '@/lib/curve/admin-changes'
import { frozenTermsMismatch, launchPayment, parseLaunchpadConfig, termsKey, type LaunchpadTerms } from '@/lib/curve/terms'
import { CONTRACT_ERRORS, ContractError, deferredBurnError, describeError, explainContractError, rawErrorText } from '@/lib/curve/errors'
import { launchMetaError } from '@/lib/curve/launch-rules'
import { heldPayouts } from '@/lib/curve/claims'
import { INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT, REPLY_TIMEOUT_MS, replyTimeoutText, withTimeout } from '@/lib/timeout'
import {
	SubmitError,
	checkVoucherService,
	isVoucherPaymentRefusal,
	refusedVouchers,
	requestVoucher,
	sponsorshipFallbackNotice,
	sponsorshipMessage,
	voucherCaptcha,
} from './sponsorship'

type RawSigner = {
	signRaw?: (raw: { address: string; data: string; type: 'bytes' }) => Promise<{ signature: string }>
}
type Signer = { address: string; decodedAddress: HexString; signer: unknown }

export const vouchersEnabled = () => CURVE_ENABLED && LAUNCHPAD.VOUCHER_API.length > 0

const VOUCHER_ID = /^0x[0-9a-f]{64}$/
const VOUCHER_API_TIMEOUT_MS = 20_000

/** Same key in every notation (SS58 or hex), as lowercase hex; undefined when it is not an address. */
const toHexKey = (address: unknown): string | undefined => {
	try {
		return decodeAddress(String(address)).toLowerCase()
	} catch {
		return undefined
	}
}

type VoucherServiceInfo = { issuer: string; genesis: HexString; launchpad: HexString }
let serviceRequest: Promise<VoucherServiceInfo> | undefined

/**
 * The voucher service's issuer, chain and launchpad, read once from `/health`. Nothing is signed
 * for a service that sponsors another launchpad or runs on another chain than the wallet's.
 */
function voucherService(api: GearApi): Promise<VoucherServiceInfo> {
	if (!serviceRequest) {
		serviceRequest = (async () => {
			const res = await fetch(`${LAUNCHPAD.VOUCHER_API}/health`, {
				signal: AbortSignal.timeout(VOUCHER_API_TIMEOUT_MS),
			})
			const body = (await res.json().catch(() => null)) as unknown
			// /health answers 503 while the keeper is behind; the identity fields are still valid.
			if (!body) throw new Error(`voucher service responded ${res.status}`)
			const checked = checkVoucherService(body, { launchpad: LAUNCHPAD.ADDRESS, genesis: api.genesisHash.toHex() })
			const issuer = toHexKey(checked.issuer)
			if (!issuer) throw new Error('voucher service did not name its issuer')
			return { issuer, genesis: checked.genesis, launchpad: checked.launchpad }
		})()
		// A failed lookup is not cached, so the next launch asks again.
		serviceRequest.catch(() => {
			serviceRequest = undefined
		})
	}
	return serviceRequest
}

const utf8ToHex = (text: string) =>
	`0x${Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('')}`

export const SPONSOR_SIGNATURE_NOTICE =
	'One signature is needed for free gas. Sign the message in your wallet; it is not a transaction and costs nothing.'

/**
 * Returns a usable voucher for `account`: an unexpired one issued by Tokenator that it already
 * holds for the launchpad (so a cancelled signature does not burn the day's sponsorship), or a
 * fresh one from the voucher service, which asks the wallet to prove ownership with one
 * signature and, when this build has a Turnstile site key, takes the page's fresh Turnstile
 * token (audit M-20). Throws with the reason when the launch cannot be sponsored.
 */
async function getVoucher(
	api: GearApi,
	account: Signer,
	notify?: (message: string) => void,
	turnstileToken?: string
): Promise<HexString> {
	const service = await voucherService(api)
	const issuer = service.issuer

	try {
		const head = (await api.rpc.chain.getHeader()).number.toNumber()
		const existing = await api.voucher.getAllForAccount(account.address, LAUNCHPAD.ADDRESS)
		for (const [id, details] of Object.entries(existing)) {
			// Anyone can issue a voucher to anyone; only Tokenator's own are used, and never one the
			// chain has already refused (re-check RCF-12).
			if (toHexKey(details.owner) !== issuer || refusedVouchers.has(id.toLowerCase())) continue
			if (Number(details.expiry) > head + 5 && VOUCHER_ID.test(id.toLowerCase())) return id.toLowerCase() as HexString
		}
	} catch {
		// fall through to the service
	}

	const signRaw = (account.signer as RawSigner | undefined)?.signRaw
	if (!signRaw) throw new Error('this wallet cannot sign messages')
	// Before the signature: a request the server would refuse for want of a token is not signed.
	const captcha = voucherCaptcha(TURNSTILE_SITE_KEY, turnstileToken)
	notify?.(SPONSOR_SIGNATURE_NOTICE)
	const timestamp = Date.now()
	const message = sponsorshipMessage({
		chain: service.genesis,
		launchpad: service.launchpad,
		address: account.decodedAddress,
		timestamp,
	})
	const { signature } = await signRaw.call(account.signer, {
		address: account.address,
		data: utf8ToHex(message),
		type: 'bytes',
	})

	return requestVoucher(
		LAUNCHPAD.VOUCHER_API,
		{
			address: account.address,
			timestamp,
			signature,
			chain: service.genesis,
			launchpad: service.launchpad,
			turnstileToken: captcha,
		},
		fetch,
		VOUCHER_API_TIMEOUT_MS
	)
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : describeError(e))

/** Thrown when gas estimation shows the message would fail, so nothing is offered for signing. */
export class WouldFailError extends Error {
	constructor(reason: string) {
		super(`This would fail on chain, so it was not sent for signing${reason ? `: ${reason}` : '.'}`)
		this.name = 'WouldFailError'
	}
}

export type LaunchResult = {
	token: HexString
	sponsored: boolean
	firstBuySkipped?: string
	/** Terms the launch froze that differ from the ones the creator reviewed (config changed in between). */
	termsChanged?: string[]
}

async function run<T>(
	tx: TransactionBuilder<T>,
	account: Signer,
	opts: { value?: bigint; voucher?: HexString } = {}
): Promise<T> {
	tx.withAccount(account.address, { signer: account.signer as never })
	if (opts.value && opts.value > BigInt(0)) tx.withValue(opts.value)
	if (opts.voucher) tx.withVoucher(opts.voucher)
	try {
		// `allowOtherPanics = false`: a message that would panic fails here, before the wallet opens.
		await tx.calculateGas(false, 15)
	} catch (e) {
		// Known contract refusals get plain words instead of the panic text.
		throw new WouldFailError(explainContractError(rawErrorText(e)).slice(0, 240))
	}
	// A transaction or reply that never arrives must not leave the page waiting forever. A refusal
	// by the wallet or the chain before anything was queued is a SubmitError, so `launch` can tell
	// a refused voucher from a failure after inclusion (re-check RCF-12).
	const { response, blockHash } = await withTimeout(
		tx.signAndSend().catch((e: unknown) => {
			throw new SubmitError(e instanceof Error ? e.message : typeof e === 'string' ? e : (JSON.stringify(e) ?? String(e)))
		}),
		INCLUSION_TIMEOUT_MS,
		INCLUSION_TIMEOUT_TEXT
	)
	try {
		return await withTimeout(response(), REPLY_TIMEOUT_MS, replyTimeoutText(blockHash))
	} catch (e) {
		throw e instanceof Error && e.name === 'TimeoutError' ? e : new ContractError(explainContractError(rawErrorText(e)))
	}
}

function unwrap<T>(res: { ok: T } | { err: unknown }): T {
	if ('ok' in res) return res.ok
	throw new ContractError(describeError((res as { err: unknown }).err))
}

export { describeError }

/** The launchpad client, or undefined when this build has no launchpad or the node is not connected. */
const useLaunchpadProgram = () => {
	const { api, isApiReady } = useApi()
	const program = useMemo(() => {
		if (!api || !CURVE_ENABLED) return undefined
		return new LaunchpadProgram(api, LAUNCHPAD.ADDRESS)
	}, [api])
	return { api, program, isReady: isApiReady && !!program }
}

/** The launchpad's on-chain `config()`. Until it has loaded nothing may be signed. */
export const useRaiseTarget = () => {
	const { program, isReady } = useLaunchpadProgram()
	return useQuery({
		queryKey: ['launchpad-config'],
		enabled: isReady,
		refetchInterval: 15_000,
		queryFn: async () => {
			const cfg = await program!.launchpad.config().withAddress(ZERO_ADDRESS).call()
			return {
				...parseLaunchpadConfig(cfg),
				headBlock: (await program!.api.rpc.chain.getHeader()).number.toNumber(),
			}
		},
	})
}

/** Admin changes waiting out the 24-hour timelock (H-03, M-06); public, so every visitor can see them coming. */
export const useQueuedChanges = () => {
	const { program, isReady } = useLaunchpadProgram()
	return useQuery({
		queryKey: ['launchpad-queued-changes'],
		enabled: isReady,
		refetchInterval: 60_000,
		queryFn: () => program!.launchpad.queuedChanges().withAddress(ZERO_ADDRESS).call(),
	})
}

/** An admin handover applied and waiting for the nominee to accept (`PendingAdmin()`), re-check RCF-09. */
export const usePendingAdmin = () => {
	const { program, isReady } = useLaunchpadProgram()
	return useQuery({
		queryKey: ['launchpad-pending-admin'],
		enabled: isReady,
		refetchInterval: 60_000,
		queryFn: async () => (await program!.launchpad.pendingAdmin().withAddress(ZERO_ADDRESS).call()) ?? null,
	})
}

export const useLaunchpad = () => {
	const { api, program, isReady } = useLaunchpadProgram()
	const { walletAccount: account } = useAuth()
	const queryClient = useQueryClient()
	// Write actions stay closed until the launchpad has answered `config()`: that proves the
	// address is a live launchpad and gives the decimals and fees the UI quotes with.
	const { data: config } = useRaiseTarget()
	const canWrite = isReady && !!config

	const deadline = useCallback(async () => {
		if (!api) return 4_294_967_295
		const header = await api.rpc.chain.getHeader()
		return header.number.toNumber() + CURVE.DEADLINE_BLOCKS
	}, [api])

	const requireAccount = () => {
		if (!account) throw new Error('Connect a wallet first')
		if (!program) throw new Error('Launchpad is not configured')
		if (!canWrite) throw new Error('The launchpad has not answered yet. Try again in a moment.')
		return { account, program }
	}

	const invalidate = (token?: HexString) => {
		queryClient.invalidateQueries({ queryKey: ['launch', token] })
		queryClient.invalidateQueries({ queryKey: ['quote', token] })
		queryClient.invalidateQueries({ queryKey: ['vft-balance', token] })
		queryClient.invalidateQueries({ queryKey: ['pending-payout', token] })
		queryClient.invalidateQueries({ queryKey: ['payouts-of'] })
		queryClient.invalidateQueries({ queryKey: ['reclaimed-owed', token] })
	}

	const launch = useCallback(
		async (
			meta: TokenMeta,
			firstBuy: bigint,
			minTokensOut: bigint,
			notify?: (message: string) => void,
			reviewed?: LaunchpadTerms,
			/** A fresh Turnstile token for the voucher request; used at most once. */
			sponsorship?: { turnstileToken?: string }
		): Promise<LaunchResult> => {
			const { account, program } = requireAccount()
			// The launchpad's own name, symbol, link and description rules: nothing it would refuse
			// is offered for signing (contract c5a4b21).
			const ruleError = launchMetaError(meta)
			if (ruleError) throw new ContractError(CONTRACT_ERRORS[ruleError])
			// The terms on the confirm screen must still be the launchpad's: a config change since
			// then (fees, graduation fee, launch fee, supply) would freeze terms the creator never saw.
			// The launch names the terms version read before them and their fee, so a change applied
			// after this check is refused on chain (RCF-03).
			const termsVersion = Number(await program.launchpad.termsVersion().withAddress(ZERO_ADDRESS).call())
			const now = parseLaunchpadConfig(await program.launchpad.config().withAddress(ZERO_ADDRESS).call())
			if (reviewed && termsKey(now) !== termsKey(reviewed)) {
				queryClient.invalidateQueries({ queryKey: ['launchpad-config'] })
				throw new Error('The launchpad’s terms changed since you reviewed them. Nothing was sent; check the new terms and confirm again.')
			}
			// `Launch` does not carry the fee the creator saw: while the admin could apply a queued
			// change to new launches' terms between this check and the block, nothing is signed
			// (re-check RCF-03; the contract will take the reviewed fee as an argument).
			const [queued, head] = await Promise.all([
				program.launchpad.queuedChanges().withAddress(ZERO_ADDRESS).call(),
				program.api.rpc.chain.getHeader().then((h) => h.number.toNumber()),
			])
			const applicable = applicableLaunchTermChanges(queued, head)
			if (applicable.length) {
				queryClient.invalidateQueries({ queryKey: ['launchpad-queued-changes'] })
				throw new Error(termsChangeApplicableText(applicable))
			}
			// The message carries the launch fee, then the first buy (M-05); a voucher pays only gas.
			const { value } = launchPayment(now, firstBuy)
			const hash = await termsHash()
			const send = (voucher?: HexString) =>
				run(program.launchpad.launch(meta, hash, minTokensOut, now.launchFeeVara, termsVersion), account, { value, voucher })

			// Sponsorship is a courtesy: whatever goes wrong with it, a 402 from the voucher server
			// included, the launch goes ahead unsponsored (re-check RCF-12). A wallet that really
			// cannot pay the launch fee is then stopped by the gas estimate, before it signs.
			let voucher: HexString | undefined
			let res: Awaited<ReturnType<typeof send>> | undefined
			if (api && vouchersEnabled()) {
				try {
					voucher = await getVoucher(api, account, notify, sponsorship?.turnstileToken)
				} catch (e) {
					notify?.(sponsorshipFallbackNotice(errorText(e)))
				}
			}
			if (voucher) {
				try {
					res = await send(voucher)
				} catch (e) {
					// Only a launch the chain refused for its payment is retried: that message was never
					// queued. Any other failure (a cancelled signature, a lost reply) must not launch twice.
					if (!isVoucherPaymentRefusal(e)) throw e
					refusedVouchers.add(voucher.toLowerCase())
					notify?.('The gas voucher could not be used. Continuing with your own gas.')
					voucher = undefined
				}
			}
			if (!res) res = await send()
			if ('ok' in res) {
				const token = res.ok as HexString
				invalidate(token)
				let termsChanged: string[] | undefined
				if (reviewed) {
					// A config change that landed between the check above and this launch's block.
					const info = await program.launchpad.launchInfo(token).withAddress(ZERO_ADDRESS).call().catch(() => null)
					const diff = info ? frozenTermsMismatch(reviewed, info) : []
					if (diff.length) termsChanged = diff
				}
				return { token, sponsored: !!voucher, termsChanged }
			}
			const err = res.err as Record<string, unknown>
			if (err && typeof err === 'object' && 'firstBuySkipped' in err) {
				// The token was created; only the first buy was refunded. Find it by creator + name.
				const count = await program.launchpad.launchCount().withAddress(ZERO_ADDRESS).call()
				const from = Math.max(0, Number(count) - 25)
				const tokens = await program.launchpad.launchesPage(from, 25).withAddress(ZERO_ADDRESS).call()
				for (const t of [...tokens].reverse()) {
					const info = await program.launchpad.launchInfo(t).withAddress(ZERO_ADDRESS).call()
					if (info && info.creator === account.decodedAddress && info.name === meta.name) {
						invalidate(t as HexString)
						return { token: t as HexString, sponsored: !!voucher, firstBuySkipped: String(err.firstBuySkipped) }
					}
				}
			}
			throw new ContractError(describeError(res.err))
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, api, canWrite]
	)

	/** Finishes an LP burn that graduation deferred because RivrDEX had paused the LP token (P3-04). Anyone may call it. */
	const burnDeferredLp = useCallback(
		async (token: HexString): Promise<bigint> => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.burnDeferredLp(token), account)
			invalidate(token)
			if ('err' in res) throw new ContractError(deferredBurnError(res.err))
			return BigInt(res.ok)
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	const buy = useCallback(
		async (token: HexString, vara: bigint, minTokensOut: bigint): Promise<TradeReceipt> => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.buy(token, minTokensOut, await deadline()), account, {
				value: vara,
			})
			invalidate(token)
			return unwrap(res)
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, deadline, canWrite]
	)

	const sell = useCallback(
		async (
			token: HexString,
			amount: bigint,
			minVaraOut: bigint
		): Promise<{ receipt: TradeReceipt; deferred: boolean }> => {
			const { account, program } = requireAccount()
			if (!api) throw new Error('Api is not ready')
			// Approve first (separate signature); the launchpad pulls with TransferFrom.
			const vft = new VftProgram(api, token)
			const allowance = await vft.vft
				.allowance(account.decodedAddress, LAUNCHPAD.ADDRESS)
				.withAddress(ZERO_ADDRESS)
				.call()
			if (BigInt(allowance) < amount) {
				await run(vft.vft.approve(LAUNCHPAD.ADDRESS, amount), account)
			}
			const res = await run(program.launchpad.sell(token, amount, minVaraOut, await deadline()), account)
			invalidate(token)
			const receipt = unwrap(res)
			// Below the existential deposit the contract holds the payout for a later claim.
			const deferred = BigInt(receipt.vara) < api.existentialDeposit.toBigInt()
			return { receipt, deferred }
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, api, deadline, canWrite]
	)

	const graduate = useCallback(
		async (token: HexString) => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.graduate(token), account)
			invalidate(token)
			return unwrap(res)
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	const reconcile = useCallback(
		async (token: HexString) => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.reconcile(token), account)
			invalidate(token)
			return unwrap(res)
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	const unwind = useCallback(
		async (token: HexString) => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.unwind(token), account)
			invalidate(token)
			return unwrap(res)
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	/**
	 * Books pool VARA that RivrDEX returned after the launch's pool was written off (`Reclaim`,
	 * RCA-04, OD-4). Anyone may call it; it returns the VARA booked. `NotReclaimable` means
	 * nothing could be attributed to this launch yet, and nothing changed.
	 */
	const reclaim = useCallback(
		async (token: HexString): Promise<bigint> => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.reclaim(token), account)
			invalidate(token)
			return BigInt(unwrap(res))
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	/** Pays the wallet its share of the VARA reclaimed for a launch it redeemed from (`ClaimReclaimed`). */
	const claimReclaimed = useCallback(
		async (token: HexString): Promise<bigint> => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.claimReclaimed(token), account)
			invalidate(token)
			return BigInt(unwrap(res))
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	const claimCreatorFees = useCallback(
		async (token: HexString) => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.claimCreatorFees(token), account)
			invalidate(token)
			return BigInt(unwrap(res))
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	const claimPayout = useCallback(
		async (token: HexString) => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.claimPayout(token), account)
			invalidate(token)
			return BigInt(unwrap(res))
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	/** Everything held for the wallet under every launch, in one reply (re-check RCB-02, RCF-04). */
	const claimAllPayouts = useCallback(
		async () => {
			const { account, program } = requireAccount()
			const res = await run(program.launchpad.claimAllPayouts(), account)
			queryClient.invalidateQueries({ queryKey: ['pending-payout'] })
			queryClient.invalidateQueries({ queryKey: ['payouts-of'] })
			return BigInt(unwrap(res))
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[account, program, canWrite]
	)

	return {
		isReady,
		/** True once `config()` has succeeded; launch, buy, sell and the rest are disabled before. */
		canWrite,
		config,
		program,
		launch,
		buy,
		sell,
		graduate,
		reconcile,
		unwind,
		reclaim,
		claimReclaimed,
		claimCreatorFees,
		claimPayout,
		burnDeferredLp,
		claimAllPayouts,
	}
}

/** Live launch state straight from the chain (never from the indexer). */
export const useLaunchInfo = (token: HexString | undefined, enabled = true) => {
	const { program, isReady } = useLaunchpad()
	return useQuery({
		queryKey: ['launch', token],
		enabled: enabled && isReady && !!token,
		refetchInterval: CURVE.QUOTE_POLL_MS,
		queryFn: async (): Promise<Launch | null> => {
			const info = await program!.launchpad.launchInfo(token!).withAddress(ZERO_ADDRESS).call()
			return info ?? null
		},
	})
}

/** What `wallet` bought of `token` in its anti-snipe window so far (`SnipeBought`, G3 N-4). */
export const useSnipeBought = (token: HexString | undefined, wallet: HexString | undefined, enabled = true) => {
	const { program, isReady } = useLaunchpad()
	return useQuery({
		queryKey: ['snipe-bought', token, wallet],
		enabled: enabled && isReady && !!token && !!wallet,
		refetchInterval: CURVE.QUOTE_POLL_MS,
		queryFn: async (): Promise<bigint> =>
			BigInt(await program!.launchpad.snipeBought(token!, wallet!).withAddress(ZERO_ADDRESS).call()),
	})
}

export const useQuote = (
	token: HexString | undefined,
	side: 'buy' | 'sell',
	amount: bigint,
	enabled = true
) => {
	const { program, isReady } = useLaunchpad()
	return useQuery({
		queryKey: ['quote', token, side, amount.toString()],
		enabled: enabled && isReady && !!token && amount > BigInt(0),
		refetchInterval: CURVE.QUOTE_POLL_MS,
		queryFn: async (): Promise<Quote> => {
			const svc = program!.launchpad
			const q = side === 'buy' ? svc.quoteBuy(token!, amount) : svc.quoteSell(token!, amount)
			return q.withAddress(ZERO_ADDRESS).call()
		},
	})
}

export const useVftBalance = (token: HexString | undefined, owner: HexString | undefined) => {
	const { api, isApiReady } = useApi()
	return useQuery({
		queryKey: ['vft-balance', token, owner],
		enabled: isApiReady && !!api && !!token && !!owner,
		refetchInterval: CURVE.QUOTE_POLL_MS,
		queryFn: async () => {
			const vft = new VftProgram(api!, token!)
			return BigInt(await vft.vft.balanceOf(owner!).withAddress(ZERO_ADDRESS).call())
		},
	})
}

export const useVaraBalance = (address: string | undefined) => {
	const { api, isApiReady } = useApi()
	return useQuery({
		queryKey: ['vara-balance', address],
		enabled: isApiReady && !!api && !!address,
		refetchInterval: CURVE.QUOTE_POLL_MS,
		queryFn: async () => (await api!.balance.findOut(address!)).toBigInt(),
	})
}

/** Sell proceeds held for `who` because they were below the existential deposit. */
export const usePendingPayout = (token: HexString | undefined, who: HexString | undefined) => {
	const { program, isReady } = useLaunchpad()
	return useQuery({
		queryKey: ['pending-payout', token, who],
		enabled: isReady && !!token && !!who,
		refetchInterval: CURVE.QUOTE_POLL_MS * 2,
		queryFn: async () => BigInt(await program!.launchpad.pendingPayout(token!, who!).withAddress(ZERO_ADDRESS).call()),
	})
}

/** Reclaimed VARA `who` can take now with `ClaimReclaimed` (`ReclaimedOwed`, RCA-04). */
export const useReclaimedOwed = (token: HexString | undefined, who: HexString | undefined, enabled = true) => {
	const { program, isReady } = useLaunchpad()
	return useQuery({
		queryKey: ['reclaimed-owed', token, who],
		enabled: enabled && isReady && !!token && !!who,
		refetchInterval: CURVE.QUOTE_POLL_MS * 2,
		queryFn: async () => BigInt(await program!.launchpad.reclaimedOwed(token!, who!).withAddress(ZERO_ADDRESS).call()),
	})
}

/**
 * Every launch under which VARA is held for `who`, with the amount (`PayoutsOf`, re-check RCF-04):
 * small sell proceeds per launch, and under the zero token a failed launch's fee and first buy.
 */
export const usePayoutsOf = (who: HexString | undefined) => {
	const { program, isReady } = useLaunchpad()
	return useQuery({
		queryKey: ['payouts-of', who],
		enabled: isReady && !!who,
		refetchInterval: CURVE.QUOTE_POLL_MS * 2,
		queryFn: async () => heldPayouts(await program!.launchpad.payoutsOf(who!).withAddress(ZERO_ADDRESS).call()),
	})
}

/** The chain's existential deposit, the least `ClaimPayout` and `ClaimCreatorFees` will send (not a hard-coded 1 VARA). */
export const useExistentialDeposit = (): bigint | undefined => {
	const { api, isApiReady } = useApi()
	return isApiReady && api ? api.existentialDeposit.toBigInt() : undefined
}
