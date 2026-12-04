/**
 * The launchpad's admin timelock (audit 2026-12-03, H-03): a config or admin change is queued
 * (`QueueChange`), can be applied 24 h later (`eta`) and expires 14 days after that. The keeper
 * reads `QueuedChanges()` every pass, so a change shows up as an ALERT a day before it can take
 * effect, and /health lists what is pending.
 */

/** Vara's block time, for the "in ~N h" hints only (DAY_BLOCKS = 28,800). */
const BLOCK_MS = 3_000
/** The launchpad keeps at most 16 queued changes; anything past this is ignored as malformed. */
const MAX_ENTRIES = 64

export type PendingChange = {
	id: string
	/** The `AdminChange` variant, as the IDL names it (Fees, LaunchFee, Admin, ...). */
	kind: string
	/** Its fields, amounts as decimal planck strings. */
	detail: unknown
	eta: number
	expiresAt: number
	/** Seen first by this process at (ms). */
	seenAt: number
}

export type TimelockStatus = {
	/** Last successful read (ms), null before the first. */
	readAt: number | null
	error?: string
	head: number | null
	count: number
	pending: (PendingChange & { applicable: boolean; expired: boolean; blocksToEta: number | null })[]
}

/**
 * sails-js decodes a u64/u128 as a number when small and as 0x-hex when large; an actor id is
 * 64 hex digits. Amounts become decimal strings, actor ids stay hex.
 */
function normalise(v: unknown): unknown {
	if (typeof v === 'string' && /^0x[0-9a-fA-F]{1,32}$/.test(v)) return BigInt(v).toString()
	if (typeof v === 'bigint') return v.toString()
	if (Array.isArray(v)) return v.map(normalise)
	if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalise(x)]))
	return v
}

/** `{ launchFee: 5000000000000 }` → `{ kind: 'LaunchFee', detail: '5000000000000' }`. */
export function describeChange(change: unknown): { kind: string; detail: unknown } {
	if (typeof change === 'string') return { kind: change.charAt(0).toUpperCase() + change.slice(1), detail: null }
	if (change && typeof change === 'object' && Object.keys(change).length === 1) {
		const [[k, v]] = Object.entries(change)
		return { kind: k.charAt(0).toUpperCase() + k.slice(1), detail: normalise(v) }
	}
	return { kind: 'Unknown', detail: normalise(change) }
}

function idOf(v: unknown): string | null {
	if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v)
	if (typeof v === 'bigint' && v >= 0n) return v.toString()
	if (typeof v === 'string' && /^(\d+|0x[0-9a-fA-F]+)$/.test(v)) return BigInt(v).toString()
	return null
}

function blockOf(v: unknown): number | null {
	const n = typeof v === 'string' ? Number(v) : v
	return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null
}

const json = (v: unknown) => JSON.stringify(v)

function hours(blocks: number): string {
	return `~${((blocks * BLOCK_MS) / 3_600_000).toFixed(1)} h`
}

export class TimelockWatch {
	private readonly pending = new Map<string, PendingChange>()
	private readAt: number | null = null
	private error?: string
	private head: number | null = null
	private running = false
	private malformedLogged = false

	constructor(
		/** `QueuedChanges()` (bounded by a timeout). */
		private readonly read: () => Promise<unknown>,
		private readonly log: (line: string) => void = console.log,
		private readonly now: () => number = Date.now
	) {}

	/** One read; never throws. A read still running is not doubled. */
	async check(head?: number): Promise<void> {
		if (head !== undefined) this.head = head
		if (this.running) return
		this.running = true
		try {
			const list = await this.read()
			if (!Array.isArray(list)) throw new Error(`QueuedChanges returned ${json(list)?.slice(0, 120)}`)
			if (this.error) this.log('[keeper] admin timelock: QueuedChanges can be read again')
			this.error = undefined
			this.readAt = this.now()
			this.apply(list.slice(0, MAX_ENTRIES))
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e)
			// Logged when reads start failing, not on every block.
			if (this.error === undefined)
				this.log(`[keeper] WARNING admin timelock: cannot read QueuedChanges (${message}); queued changes are not watched until it works`)
			this.error = message
		} finally {
			this.running = false
		}
	}

	private apply(list: unknown[]) {
		const current = new Set<string>()
		for (const entry of list) {
			const e = entry as { id?: unknown; change?: unknown; eta?: unknown; expires_at?: unknown } | null
			const id = idOf(e?.id)
			const eta = blockOf(e?.eta)
			const expiresAt = blockOf(e?.expires_at)
			if (id === null || eta === null || expiresAt === null) {
				if (!this.malformedLogged) this.log(`[keeper] ALERT admin timelock: a queued change could not be read: ${json(normalise(entry))?.slice(0, 300)}`)
				this.malformedLogged = true
				continue
			}
			current.add(id)
			if (this.pending.has(id)) continue
			const { kind, detail } = describeChange(e?.change)
			this.pending.set(id, { id, kind, detail, eta, expiresAt, seenAt: this.now() })
			const when = this.head === null ? '' : eta > this.head ? ` (in ${hours(eta - this.head)}, head ${this.head})` : ` (now, head ${this.head})`
			this.log(
				`[keeper] ALERT admin timelock: change #${id} queued: ${kind} ${json(detail)}${kind === 'Admin' ? ' (an admin handover)' : ''}; ` +
					`it can be applied from block ${eta}${when} and expires at block ${expiresAt}. If nobody on the team queued it, ` +
					'the admin (the multisig) should cancel it with CancelChange before then and treat a signer key as compromised (H-03)'
			)
		}
		for (const [id, p] of this.pending) {
			if (current.has(id)) continue
			this.pending.delete(id)
			this.log(`[keeper] admin timelock: change #${id} (${p.kind}) left the queue: applied, cancelled or expired`)
		}
	}

	status(): TimelockStatus {
		const head = this.head
		return {
			readAt: this.readAt,
			...(this.error ? { error: this.error } : {}),
			head,
			count: this.pending.size,
			pending: [...this.pending.values()].map((p) => ({
				...p,
				applicable: head !== null && head >= p.eta && head < p.expiresAt,
				expired: head !== null && head >= p.expiresAt,
				blocksToEta: head === null ? null : Math.max(0, p.eta - head),
			})),
		}
	}
}
