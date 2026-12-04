import {
	Account,
	AlertContainerFactory,
	useAlert,
	useApi,
} from '@gear-js/react-hooks'
import { CONTRACT_ADDRESS } from '../consts'
import { useCallback } from 'react'
import { SailsProgram, Init } from './meme-factory'
import { ActorId, TransactionBuilder } from 'sails-js'
import { useAuth } from '../hooks/use-auth'
import { WouldFailError } from './use-launchpad'
import { ContractError, rawErrorText } from '../curve/errors'
import { INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT, REPLY_TIMEOUT_MS, replyTimeoutText, withTimeout } from '../timeout'
import { createdTokenId, explainClassicError } from './classic-tx'

export enum MessageTypes {
	CREATE_FUNGIBLE_PROGRAM = 'createFungibleProgram',
}

const executeTransaction = async (
	transaction: TransactionBuilder<ActorId>,
	account: Account,
	alert: AlertContainerFactory
) => {
	transaction.withAccount(account.address, { signer: account.signer })
	transaction.withValue(BigInt(1e12))
	try {
		await transaction.calculateGas(true, 10)
	} catch (e) {
		throw new WouldFailError(explainClassicError(rawErrorText(e)).slice(0, 200))
	}

	const { response, blockHash } = await withTimeout(transaction.signAndSend(), INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT)
	const reply = await withTimeout(response(), REPLY_TIMEOUT_MS, replyTimeoutText(blockHash)).catch((e: unknown) => {
		// A refusal in the reply (a name taken meanwhile): the factory panicked, so the VARA came back.
		throw e instanceof Error && e.name === 'TimeoutError' ? e : new ContractError(explainClassicError(rawErrorText(e)))
	})
	// A zero-address reply is a failed spawn whose VARA came back with the reply, not a token.
	const result = createdTokenId(reply)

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
					alert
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
