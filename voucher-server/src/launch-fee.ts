/**
 * The launch fee (audit 2026-12-03, M-05). `Launch` must carry at least `Config.launch_fee_vara`
 * as value, and a voucher pays gas only, never value. So a voucher for a wallet that cannot pay
 * the fee would only buy a failing `Launch` (`LaunchFeeRequired`): the API refuses it up front.
 */

/** A planck amount as sails-js decodes it: a number, a decimal or 0x string, or a bigint. */
export function planck(v: unknown): bigint {
	if (typeof v === 'bigint') return v
	if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v)
	if (typeof v === 'string' && /^(\d+|0x[0-9a-fA-F]+)$/.test(v)) return BigInt(v)
	throw new Error(`not a planck amount: ${String(v).slice(0, 80)}`)
}

/** `launch_fee_vara` of the launchpad's `Config`; a config without the field has no fee. */
export function launchFeeFromConfig(config: unknown): bigint {
	const fee = (config as { launch_fee_vara?: unknown } | null)?.launch_fee_vara
	return fee === undefined || fee === null ? 0n : planck(fee)
}

/** VARA (12 decimals) for messages, without trailing zeros. */
export function formatVara(p: bigint): string {
	const whole = p / 10n ** 12n
	const frac = (p % 10n ** 12n).toString().padStart(12, '0').replace(/0+$/, '')
	return frac ? `${whole}.${frac}` : `${whole}`
}

export type LaunchFeeCheck =
	| { ok: true; fee: bigint }
	/** The wallet's free balance is below `required` (the fee plus the existential deposit). */
	| { ok: false; fee: bigint; required: bigint; balance: bigint }

export type LaunchFeeOptions = {
	/** Reads `Config.launch_fee_vara` (bounded by a timeout). */
	readFee: () => Promise<bigint>
	/** A wallet's free balance in planck (bounded by a timeout). */
	balanceOf: (address: `0x${string}`) => Promise<bigint>
	/** Paying the fee must not take the wallet below this, or the transfer fails. */
	existentialDeposit: bigint
	/** How long a fee read is reused. A fee change waits 24 h in the timelock (H-03). */
	ttlMs?: number
	now?: () => number
}

/** Whether a wallet can pay the launch fee; the fee is read at most once per `ttlMs`. */
export class LaunchFeeGate {
	private cached?: { fee: bigint; at: number }
	private reading?: Promise<bigint>
	private readonly ttlMs: number
	private readonly now: () => number

	constructor(private readonly o: LaunchFeeOptions) {
		this.ttlMs = o.ttlMs ?? 60_000
		this.now = o.now ?? Date.now
	}

	/** The current fee; concurrent callers share one read. */
	async fee(): Promise<bigint> {
		if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.fee
		this.reading ??= this.o.readFee().then(
			(fee) => {
				this.cached = { fee, at: this.now() }
				this.reading = undefined
				return fee
			},
			(e) => {
				this.reading = undefined
				throw e
			}
		)
		return this.reading
	}

	async check(address: `0x${string}`): Promise<LaunchFeeCheck> {
		const fee = await this.fee()
		if (fee === 0n) return { ok: true, fee }
		const balance = await this.o.balanceOf(address)
		const required = fee + this.o.existentialDeposit
		return balance >= required ? { ok: true, fee } : { ok: false, fee, required, balance }
	}
}
