import { describeError } from './util.ts'

/**
 * The one wVARA query the monitor needs, as a minimal Sails IDL. Mainnet wVARA (the
 * Vara-Ethereum bridge token) answers `VftAdmin.IsPaused`, and so does the awesome-sails
 * stand-in used on dev chains; a wVARA that does not is tolerated (reported as unknown).
 */
export const WVARA_PAUSE_IDL = `service VftAdmin {
  query IsPaused : () -> bool;
};
`

const REPEAT_ALERT_MS = 300_000

export type WvaraStatus = {
	address: string | null
	/** null: not known (no address, no such query, or not read yet). */
	paused: boolean | null
	checkedAt: number | null
	monitored: boolean
	error?: string
}

/**
 * Watches whether wVARA is paused (H-04). Its pauser is a bridge account, not Tokenator: while
 * it is paused every graduation step that moves wVARA and every unwind fail, and a failed step
 * starts a launch's unwind clock. So a pause is an ALERT (repeated while it lasts), shows in
 * /health, and the keeper holds its graduations and unwinds until wVARA resumes.
 */
export class WvaraMonitor {
	private paused: boolean | null = null
	private checkedAt: number | null = null
	private monitored: boolean
	private error?: string
	private lastAlertAt = 0
	private loggedError?: string

	constructor(
		private readonly address: string | null,
		private readonly isPaused: (() => Promise<boolean>) | null,
		private readonly log: (msg: string) => void = console.log,
		private readonly now: () => number = Date.now
	) {
		this.monitored = !!address && !!isPaused
	}

	/** True only when wVARA is known to be paused. */
	isKnownPaused(): boolean {
		return this.paused === true
	}

	async check() {
		if (!this.monitored || !this.isPaused) return
		try {
			const paused = await this.isPaused()
			if (paused && (this.paused !== true || this.now() - this.lastAlertAt >= REPEAT_ALERT_MS)) {
				this.lastAlertAt = this.now()
				this.log(
					`[keeper] ALERT wVARA ${this.address} is PAUSED by its pauser: listings and unwinds fail for every launch until it ` +
						'resumes; the keeper is holding graduations and unwinds'
				)
			} else if (!paused && this.paused === true) {
				this.log(`[keeper] wVARA ${this.address} is no longer paused; graduations and unwinds resume`)
			}
			this.paused = paused
			this.checkedAt = this.now()
			this.error = undefined
			this.loggedError = undefined
		} catch (e) {
			const message = describeError(e)
			if (/unknown (request|call)/i.test(message)) {
				// This wVARA has no such query: tolerated, reported as not monitored.
				this.monitored = false
				this.paused = null
				this.log(`[keeper] wVARA ${this.address} does not answer VftAdmin.IsPaused (${message}); its pause state is not monitored`)
				return
			}
			// A failed read keeps the last known value.
			this.error = message
			if (this.loggedError !== message) {
				this.loggedError = message
				this.log(`[keeper] cannot read the pause state of wVARA ${this.address}: ${message}`)
			}
		}
	}

	status(): WvaraStatus {
		return {
			address: this.address,
			paused: this.paused,
			checkedAt: this.checkedAt,
			monitored: this.monitored,
			...(this.error ? { error: this.error } : {}),
		}
	}
}

/** The wVARA address from the launchpad's `Config` (`addrs.wvara`), if it has one. */
export function wvaraFromConfig(config: unknown): string | null {
	const addrs = (config as { addrs?: { wvara?: unknown } } | null)?.addrs
	const w = typeof addrs?.wvara === 'string' ? addrs.wvara.toLowerCase() : null
	return w && /^0x[0-9a-f]{64}$/.test(w) ? w : null
}
