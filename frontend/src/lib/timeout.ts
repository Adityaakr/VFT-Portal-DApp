/** A wait that gave up. The awaited operation may still complete; callers must say so. */
export class TimeoutError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'TimeoutError'
	}
}

/** `promise`, or a `TimeoutError` with `message` after `ms`. The timer never outlives the promise. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new TimeoutError(message)), ms)
	})
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Signing (the wallet may wait on the user) plus inclusion in a block. */
export const INCLUSION_TIMEOUT_MS = 10 * 60_000
/** From inclusion to the program's reply (a launch spawns a program and waits on it). */
export const REPLY_TIMEOUT_MS = 3 * 60_000

export const INCLUSION_TIMEOUT_TEXT =
	'No block included the transaction within 10 minutes. It may still go through: check your wallet’s activity and refresh this page before you try again.'
export const replyTimeoutText = (blockHash?: string) =>
	`The transaction is on chain${blockHash ? ` (block ${blockHash.slice(0, 10)}…)` : ''} but the program has not replied within 3 minutes. It may still complete: refresh this page in a minute before you try again.`
