import type { Account, AlertContainerFactory } from '@gear-js/react-hooks'
import type { TransactionBuilder } from 'sails-js'

import { ContractError, contractErrorKey, describeError, explainContractError, rawErrorText } from '../curve/errors'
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

/** A Classic creation the factory answered with the zero address (M-12, P3-11). */
export const CLASSIC_NOT_CREATED =
	'Your token was not created: the factory could not start the token program, so it sent the VARA you attached back with its reply. Only network gas was spent; please try again.'

const isZeroReply = (reply: unknown) =>
	typeof reply === 'string'
		? /^0x0{64}$/i.test(reply)
		: (reply instanceof Uint8Array || Array.isArray(reply)) && reply.length === 32 && Array.from(reply as ArrayLike<number>).every((b) => b === 0)

/**
 * The new Classic factory's reply to `CreateFungibleProgram`: the new token's id, or the zero
 * address when the spawn failed after the factory sent it, in which case the reply carries the
 * whole attached value back to the creator (contracts/launchpad/classic-factory). Throws a
 * readable error for the zero address, so the create page never reports such a reply as a success.
 */
export function createdTokenId<T>(reply: T): T {
	if (isZeroReply(reply)) throw new ContractError(CLASSIC_NOT_CREATED)
	return reply
}

/**
 * The new Classic factory answered with the zero address but announced `SpawnPending` for this
 * creator (RCC-07, G3-FE-05): the token program did not answer within the factory's wait. Nothing
 * was sent back yet; the name stays taken and the VARA attached is held until anyone calls
 * `ResolveSpawn(program)`, which lists the token or frees the name and refunds. Retrying the
 * same name meanwhile is refused (`NameTaken`), so the page offers the settlement instead.
 */
export const classicSpawnPendingText = (value: string) =>
	`Your token’s creation is still pending: the token program did not answer within the factory’s wait. Nothing is lost: the factory holds your ${value} VARA and keeps the name reserved for this creation. Once the token program has answered, anyone can settle it: the token is then listed (and the VARA above the existential deposit sent back), or, if it was not created, the name is freed and all ${value} VARA is refunded. Do not create it again under the same name meanwhile: that is refused.`

export class ClassicSpawnPendingError extends ContractError {
	constructor(
		public readonly program: `0x${string}`,
		public readonly value: bigint,
		formatVara: (v: bigint) => string
	) {
		super(classicSpawnPendingText(formatVara(value)))
	}
}

type SpawnPendingEvent = { creator: string; program: string; value: number | string | bigint }

/** This creator's `SpawnPending`, if the factory announced one (newest first wins). */
export function spawnPendingFor(events: readonly SpawnPendingEvent[], creator: string): SpawnPendingEvent | undefined {
	const me = creator.toLowerCase()
	return [...events].reverse().find((e) => String(e.creator).toLowerCase() === me)
}

/** `ResolveSpawn`'s answer in words; `listed` true when the token now exists. */
export function spawnResolutionText(
	res: unknown,
	formatVara: (v: bigint) => string
): { listed: boolean; settled: boolean; text: string } {
	const [variant, value] = Object.entries((res ?? {}) as Record<string, unknown>)[0] ?? ['', null]
	switch (variant.toLowerCase()) {
		case 'listed':
			return { listed: true, settled: true, text: 'Your token was created and is now listed. The VARA above the existential deposit was sent back.' }
		case 'refunded':
			return {
				listed: false,
				settled: true,
				text: `Your token was not created. The name is free again and ${formatVara(BigInt(value as string | number | bigint))} VARA was refunded to you.`,
			}
		default:
			return {
				listed: false,
				settled: false,
				text: 'The token program has not answered yet, so nothing changed. Try again in a few minutes.',
			}
	}
}

/** The new Classic factory's name refusals (P3-11), in Classic words: the shared texts speak of curve tokens. */
export const CLASSIC_ERRORS: Record<string, string> = {
	NameTaken:
		'A Classic token with this name, or one that looks the same, already exists (case, spaces, punctuation, look-alike characters and words like Coin, Token or Official are ignored). Choose another name.',
	SymbolTaken:
		'A Classic token with this symbol, or one that looks the same (O/0, I/l/1 and so on), already exists. Choose another symbol.',
}

/** Readable text for a Classic factory panic: Classic wording where it differs, else the shared text. */
export function explainClassicError(text: string): string {
	const key = contractErrorKey(text)
	return key && CLASSIC_ERRORS[key] ? CLASSIC_ERRORS[key] : explainContractError(text)
}
