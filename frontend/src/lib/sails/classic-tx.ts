import type { Account, AlertContainerFactory } from '@gear-js/react-hooks'
import type { TransactionBuilder } from 'sails-js'

import { describeError, explainContractError, rawErrorText } from '../curve/errors'
import { INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT, REPLY_TIMEOUT_MS, replyTimeoutText, withTimeout } from '../timeout'

/** Gas estimate margin: the bare estimate can fall short when state moves between estimate and run. */
export const GAS_MARGIN_PCT = 15

/**
 * Sends a Classic token message and reports the program's own answer (audit P4C-08): success only
 * when the reply is `true`. A message that would fail is caught at gas estimation and never
 * offered for signing; a refused one (`false` or an error reply) is reported as a failure, and a
 * transaction or reply that never arrives times out with a clear message.
 */
export const executeTransaction = async (
	transaction: TransactionBuilder<boolean>,
	account: Pick<Account, 'address' | 'signer'>,
	alert: Pick<AlertContainerFactory, 'success' | 'error'>
): Promise<boolean> => {
	transaction.withAccount(account.address, { signer: account.signer as never })
	try {
		await transaction.calculateGas(false, GAS_MARGIN_PCT)
	} catch (e) {
		alert.error(`This would fail on chain, so it was not sent for signing: ${explainContractError(rawErrorText(e)).slice(0, 200)}`)
		return false
	}

	try {
		const { response, blockHash } = await withTimeout(transaction.signAndSend(), INCLUSION_TIMEOUT_MS, INCLUSION_TIMEOUT_TEXT)
		const ok = await withTimeout(response(), REPLY_TIMEOUT_MS, replyTimeoutText(blockHash))
		if (ok !== true) {
			alert.error('The token program refused this operation. Nothing was changed.')
			return false
		}
		alert.success('Done')
		return true
	} catch (e) {
		alert.error(describeError(e))
		return false
	}
}
