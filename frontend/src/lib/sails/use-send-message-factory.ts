import {
	Account,
	AlertContainerFactory,
	useAlert,
	useApi,
} from '@gear-js/react-hooks'
import { CONTRACT_ADDRESS } from '../consts'
import { useCallback } from 'react'
import { SailsProgram, Init, type SpawnResolution } from './meme-factory'
import { ActorId, TransactionBuilder } from 'sails-js'
import { useAuth } from '../hooks/use-auth'
import { WouldFailError } from './use-launchpad'
import { ContractError, rawErrorText } from '../curve/errors'
import { INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT, REPLY_TIMEOUT_MS, replyTimeoutText, withTimeout } from '../timeout'
import { ClassicSpawnPendingError, createdTokenId, explainClassicError, spawnPendingFor } from './classic-tx'
import { formatVara } from '../curve'

/** How long to look for the factory's `SpawnPending` after a zero reply: it is emitted by the same message. */
const SPAWN_PENDING_WAIT_MS = 6_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export enum MessageTypes {
	CREATE_FUNGIBLE_PROGRAM = 'createFungibleProgram',
}

const executeTransaction = async (
	transaction: TransactionBuilder<ActorId>,
	account: Account,
	alert: AlertContainerFactory,
	program: SailsProgram
) => {
	transaction.withAccount(account.address, { signer: account.signer })
	transaction.withValue(BigInt(1e12))
	try {
		await transaction.calculateGas(true, 10)
	} catch (e) {
		throw new WouldFailError(explainClassicError(rawErrorText(e)).slice(0, 200))
	}

	// The new factory answers a creation whose token did not reply in time with the zero address,
	// like a failed one, and tells them apart only by `SpawnPending` (RCC-07, G3-FE-05): listen
	// for it from before the send. The live factory has no such event; nothing is then seen.
	const pendingEvents: { creator: string; program: string; value: number | string | bigint }[] = []
	const unsubscribe = await program.memeFactory
		.subscribeToSpawnPendingEvent((e) => {
			pendingEvents.push(e)
		})
		.catch(() => undefined)
	let result: ActorId
	try {
		const { response, blockHash } = await withTimeout(transaction.signAndSend(), INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT)
		const reply = await withTimeout(response(), REPLY_TIMEOUT_MS, replyTimeoutText(blockHash)).catch((e: unknown) => {
			// A refusal in the reply (a name taken meanwhile): the factory panicked, so the VARA came back.
			throw e instanceof Error && e.name === 'TimeoutError' ? e : new ContractError(explainClassicError(rawErrorText(e)))
		})
		try {
			// A zero-address reply is a failed spawn whose VARA came back with the reply, not a token,
			// unless the factory announced the creation as pending.
			result = createdTokenId(reply)
		} catch (notCreated) {
			for (let waited = 0; waited <= SPAWN_PENDING_WAIT_MS; waited += 500) {
				const pending = spawnPendingFor(pendingEvents, account.decodedAddress)
				if (pending)
					throw new ClassicSpawnPendingError(pending.program as `0x${string}`, BigInt(pending.value), (v) => formatVara(v))
				await sleep(500)
			}
			throw notCreated
		}
	} finally {
		unsubscribe?.()
	}

	alert.success('Successfully')

	return result
}

export const useMessages = () => {
	const { api, isApiReady } = useApi()
	const { walletAccount: account } = useAuth()
	const alert = useAlert()

	const sendMessage = useCallback(
		async (messageType: string, payload: Init) => {
			if (!account) throw new Error('Account is not found')
			if (!api) throw new Error('Api is not ready')

			const programId = CONTRACT_ADDRESS.ADDRESS

			const program = new SailsProgram(api, programId)

			const executeMessage = async (
				transactionBuilder: TransactionBuilder<ActorId>
			) => {
				const resultTransaction = await executeTransaction(
					transactionBuilder,
					account,
					alert,
					program
				)
				return resultTransaction
			}

			switch (messageType) {
				case MessageTypes.CREATE_FUNGIBLE_PROGRAM:
					return executeMessage(
						program.memeFactory.createFungibleProgram(payload)
					)
				default:
					throw new Error(`Unsupported message type: ${messageType}`)
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[api, isApiReady, account]
	)

	return sendMessage
}

/** Readable text for a `ResolveSpawn` refusal (new Classic factory). */
const resolveSpawnError = (e: unknown) => {
	const text = rawErrorText(e)
	if (/NotPending/.test(text)) return 'This creation is no longer pending: it was already settled. Check your tokens.'
	if (/SpawnInFlight/.test(text)) return 'This creation is still waiting for the token program and will settle by itself. Try again in a few minutes.'
	return explainClassicError(text)
}

/**
 * Sends `ResolveSpawn(program)` to the Classic factory (G3-FE-05): lists a token that was
 * created, or frees the name and refunds one that was not. Anyone may call it.
 */
export const useResolveSpawn = () => {
	const { api } = useApi()
	const { walletAccount: account } = useAuth()
	return useCallback(
		async (program: `0x${string}`): Promise<SpawnResolution> => {
			if (!account) throw new Error('Connect a wallet first')
			if (!api) throw new Error('Api is not ready')
			const factory = new SailsProgram(api, CONTRACT_ADDRESS.ADDRESS)
			const tx = factory.memeFactory.resolveSpawn(program)
			tx.withAccount(account.address, { signer: account.signer })
			try {
				await tx.calculateGas(false, 10)
			} catch (e) {
				throw new WouldFailError(resolveSpawnError(e).slice(0, 200))
			}
			const { response, blockHash } = await withTimeout(tx.signAndSend(), INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT)
			return withTimeout(response(), REPLY_TIMEOUT_MS, replyTimeoutText(blockHash)).catch((e: unknown) => {
				throw e instanceof Error && e.name === 'TimeoutError' ? e : new ContractError(resolveSpawnError(e))
			})
		},
		[api, account]
	)
}
