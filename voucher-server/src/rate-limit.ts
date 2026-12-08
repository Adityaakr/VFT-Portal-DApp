import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'

/**
 * One issued voucher, kept until it has been revoked so its unused balance comes back.
 * `confirmed` is false while `id` is only the predicted id (the event was not seen yet);
 * records written before the field existed have it unset and are looked up when in doubt.
 */
export type VoucherRecord = { id: string; spender: string; expiry: number; confirmed?: boolean; launched?: boolean }

type State = {
	issued: Record<string, { at: number; voucherId: string }>
	vouchers: VoucherRecord[]
	budget: BudgetSlot
	keeperBudget: BudgetSlot
	/** The keeper's spending per launch for the current UTC day (re-check RCD-04). */
	keeperLaunchBudgets: Record<string, BudgetSlot>
	/** Launches whose graduation the keeper saw obstructed lately (G3 N-1), kept across restarts (G5-A6). */
	keeperObstructions: Record<string, { at: number; head: number; step: string; pair: number; contended: number }>
	/** Hourly caps (vouchers per network, all vouchers): event times per key (re-check RCD-09). */
	caps: Record<string, Record<string, number[]>>
}

/** A running total for one UTC day, in planck. */
export type BudgetSlot = { day: string; spent: string }

const emptyState = (): State => ({
	issued: {},
	vouchers: [],
	budget: { day: '', spent: '0' },
	keeperBudget: { day: '', spent: '0' },
	keeperLaunchBudgets: {},
	keeperObstructions: {},
	caps: {},
})

function parseState(text: string): State {
	const raw = JSON.parse(text)
	const isObject = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x)
	if (!isObject(raw)) throw new Error('not a JSON object')
	// Files written before the budget and the voucher records existed are a bare address map.
	const state: State = 'issued' in raw ? { ...emptyState(), ...raw } : { ...emptyState(), issued: raw }
	const ok =
		isObject(state.issued) &&
		Object.values(state.issued).every((x) => isObject(x) && Number.isFinite(x.at) && typeof x.voucherId === 'string') &&
		Array.isArray(state.vouchers) &&
		state.vouchers.every(
			(v) =>
				isObject(v) &&
				typeof v.id === 'string' &&
				typeof v.spender === 'string' &&
				Number.isFinite(v.expiry) &&
				['undefined', 'boolean'].includes(typeof v.confirmed) &&
				['undefined', 'boolean'].includes(typeof v.launched)
		) &&
		isObject(state.keeperLaunchBudgets) &&
		[state.budget, state.keeperBudget, ...Object.values(state.keeperLaunchBudgets)].every(
			(b) => isObject(b) && typeof b.day === 'string' && /^\d+$/.test(b.spent)
		) &&
		isObject(state.keeperObstructions) &&
		Object.values(state.keeperObstructions).every(
			(o) =>
				isObject(o) &&
				Number.isFinite(o.at) &&
				Number.isFinite(o.head) &&
				typeof o.step === 'string' &&
				Number.isFinite(o.pair) &&
				Number.isFinite(o.contended)
		) &&
		isObject(state.caps) &&
		Object.values(state.caps).every(
			(cap) => isObject(cap) && Object.values(cap).every((times) => Array.isArray(times) && times.every((t) => Number.isFinite(t)))
		)
	if (!ok) throw new Error('unexpected shape')
	return state
}

/**
 * The JSON file behind the limits, the budget and the voucher records. A restart must not reset
 * them (the spam they guard against is cheap to retry), so a file that cannot be read or written
 * leaves `ok` false and the caller stops issuing rather than starting from an empty state.
 *
 * A file that does not exist is the same danger in disguise: a redeploy without its volume
 * resets every limit and budget and forgets the vouchers to revoke (P4A-05). It is always
 * reported, and with `requireExisting` (production, unless STATE_FILE_INIT=yes for the very
 * first start) it disables issuing like a corrupt file does.
 */
export class StateFile {
	data = emptyState()
	ok = true
	/** The file was absent at startup. */
	missing = false

	constructor(
		private readonly file?: string,
		log: (msg: string) => void = console.error,
		opts: { requireExisting?: boolean } = {}
	) {
		if (!file) return
		try {
			if (existsSync(file)) this.data = parseState(readFileSync(file, 'utf8'))
			else {
				this.missing = true
				if (opts.requireExisting) {
					this.ok = false
					log(
						`[voucher] ALERT state file ${file} does not exist: is its persistent volume mounted? Voucher issuing is ` +
							'disabled. For the very first start of a new deployment, set STATE_FILE_INIT=yes once, then remove it.'
					)
					return
				}
				log(
					`[voucher] WARNING state file ${file} does not exist; starting with empty limits, budgets and voucher ` +
						'records. Expected only on the first start: keep it on a persistent volume.'
				)
			}
			this.save()
		} catch (e) {
			this.ok = false
			log(`[voucher] ALERT state file ${file} is unusable (${String(e)}); voucher issuing is disabled until it is repaired`)
		}
	}

	/**
	 * Atomic: a crash mid-write leaves the previous file, never a truncated one. Readable by the
	 * service's own user only (re-check RCD-11): it holds no secret, but it lists every wallet that
	 * was sponsored and when.
	 */
	save() {
		if (!this.file) return
		if (!this.ok) throw new Error('state file is unusable')
		const tmp = `${this.file}.tmp`
		writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
		// `mode` applies only when the file is created; a leftover temporary file keeps its own.
		chmodSync(tmp, 0o600)
		renameSync(tmp, this.file)
	}
}

/** One voucher per address per window. */
export class IssueLimiter {
	constructor(
		private readonly windowMs: number,
		private readonly store: StateFile = new StateFile(),
		private readonly now: () => number = Date.now
	) {
		this.prune()
	}

	private get issued() {
		return this.store.data.issued
	}

	private prune() {
		for (const [address, { at }] of Object.entries(this.issued)) {
			if (at + this.windowMs <= this.now()) delete this.issued[address]
		}
	}

	/** Milliseconds until `address` may receive another voucher; 0 when allowed now. */
	retryAfterMs(address: string): number {
		const last = this.issued[address.toLowerCase()]
		if (!last) return 0
		return Math.max(0, last.at + this.windowMs - this.now())
	}

	record(address: string, voucherId: string) {
		this.prune()
		this.issued[address.toLowerCase()] = { at: this.now(), voucherId }
		this.store.save()
	}

	forget(address: string) {
		delete this.issued[address.toLowerCase()]
		this.store.save()
	}

	lastVoucher(address: string): string | undefined {
		return this.issued[address.toLowerCase()]?.voucherId
	}
}

/**
 * A hard cap on what may be spent per UTC day, in planck. `slot` is where the running total
 * lives (pass the state file's slot and its `save` to make it survive restarts).
 */
export class DailyBudget {
	constructor(
		readonly limit: bigint,
		private readonly slot: BudgetSlot = { day: '', spent: '0' },
		private readonly save: () => void = () => {},
		private readonly now: () => number = Date.now
	) {}

	private get spent(): bigint {
		const day = new Date(this.now()).toISOString().slice(0, 10)
		if (this.slot.day !== day) Object.assign(this.slot, { day, spent: '0' })
		return BigInt(this.slot.spent)
	}

	covers(amount: bigint): boolean {
		return this.spent + amount <= this.limit
	}

	spend(amount: bigint) {
		this.slot.spent = (this.spent + amount).toString()
		this.save()
	}

	/** Gives back a spend that did not happen (never below zero, e.g. across midnight). */
	refund(amount: bigint) {
		const spent = this.spent
		this.slot.spent = (spent > amount ? spent - amount : 0n).toString()
		this.save()
	}
}

/**
 * A daily cap per key (the keeper: per launch, re-check RCD-04), in planck, next to the global
 * `DailyBudget`. One contested launch can then spend at most its own share of a day, and the
 * other launches keep theirs. `slots` is where the totals live (the keeper's state file); entries
 * of an earlier day are dropped as they are met, and at most `maxKeys` are kept.
 */
export class KeyedDailyBudget {
	constructor(
		readonly limit: bigint,
		private readonly slots: Record<string, BudgetSlot> = {},
		private readonly save: () => void = () => {},
		private readonly now: () => number = Date.now,
		private readonly maxKeys = 10_000
	) {}

	private today(): string {
		return new Date(this.now()).toISOString().slice(0, 10)
	}

	/** Planck spent for `key` today. */
	spent(key: string): bigint {
		const slot = this.slots[key]
		return slot && slot.day === this.today() ? BigInt(slot.spent) : 0n
	}

	/** Planck `key` may still spend today. */
	remaining(key: string): bigint {
		const left = this.limit - this.spent(key)
		return left > 0n ? left : 0n
	}

	covers(key: string, amount: bigint): boolean {
		return this.spent(key) + amount <= this.limit
	}

	spend(key: string, amount: bigint) {
		if (amount <= 0n) return
		this.set(key, this.spent(key) + amount)
	}

	/** Gives back a spend that did not happen (never below zero). */
	refund(key: string, amount: bigint) {
		if (amount <= 0n) return
		const spent = this.spent(key)
		this.set(key, spent > amount ? spent - amount : 0n)
	}

	/** Keys whose share of today is spent. */
	exhausted(): string[] {
		const day = this.today()
		return Object.entries(this.slots)
			.filter(([, s]) => s.day === day && BigInt(s.spent) >= this.limit)
			.map(([k]) => k)
	}

	private set(key: string, spent: bigint) {
		const day = this.today()
		for (const [k, s] of Object.entries(this.slots)) if (s.day !== day) delete this.slots[k]
		delete this.slots[key]
		this.slots[key] = { day, spent: spent.toString() }
		const keys = Object.keys(this.slots)
		// Oldest first (insertion order): a key over the cap is forgotten, never another's total raised.
		for (let i = 0; keys.length - i > this.maxKeys; i++) delete this.slots[keys[i]]
		this.save()
	}
}

/** Accepts SS58 or 0x-hex 32-byte addresses; returns the 0x hex public key or undefined. */
export function normaliseAddress(input: unknown, decode: (a: string) => Uint8Array): `0x${string}` | undefined {
	if (typeof input !== 'string' || input.length < 40 || input.length > 70) return undefined
	try {
		const bytes = decode(input)
		if (bytes.length !== 32) return undefined
		return `0x${Buffer.from(bytes).toString('hex')}`
	} catch {
		return undefined
	}
}

/**
 * The client's address as seen through `hops` trusted proxies. Each proxy appends the peer it
 * saw to X-Forwarded-For, so the entry `hops` from the RIGHT is the one our own proxies vouch
 * for; anything further left is whatever the client sent. With 0 hops, or a header shorter than
 * the proxy chain, only the socket address is trusted. Undefined when the result is not an IP.
 */
export function clientIp(
	forwardedFor: string | string[] | undefined,
	socketAddress: string | undefined,
	hops: number
): string | undefined {
	const chain = forwardedChain(forwardedFor)
	const ip = stripPort(((hops > 0 && chain.at(-hops)) || socketAddress)?.replace(/%.*$/, ''))
	return ip && isIP(ip) ? ip : undefined
}

function forwardedChain(forwardedFor: string | string[] | undefined): string[] {
	return [forwardedFor ?? []]
		.flat()
		.join(',')
		.split(',')
		.map((x) => x.trim())
		.filter(Boolean)
}

/** Some proxies append `ip:port` or `[ipv6]:port`; the port is not part of the client's identity. */
function stripPort(entry: string | undefined): string | undefined {
	if (!entry) return entry
	const v6 = /^\[([0-9a-fA-F:.]+)\](?::\d+)?$/.exec(entry)
	if (v6) return v6[1]
	const v4 = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(entry)
	return v4 ? v4[1] : entry
}

/**
 * Signs that TRUST_PROXY_HOPS does not match the proxies really in front of the service
 * (P4A-04), for a one-time log line. With too few hops every client behind the proxy shares one
 * per-IP bucket; with too many, the client chooses its own "IP". Only the count of entries is
 * reported, never an address.
 */
export function proxyWarning(
	forwardedFor: string | string[] | undefined,
	hops: number
): { kind: 'unexpected-header' | 'short-header'; message: string } | undefined {
	const n = forwardedChain(forwardedFor).length
	if (hops === 0 && n > 0) {
		return {
			kind: 'unexpected-header',
			message:
				`requests carry X-Forwarded-For (${n} entr${n === 1 ? 'y' : 'ies'}) but TRUST_PROXY_HOPS=0: every client ` +
				'behind that proxy shares one per-IP bucket. Set TRUST_PROXY_HOPS to the number of proxies that append to it.',
		}
	}
	if (hops > 0 && n < hops) {
		return {
			kind: 'short-header',
			message:
				`X-Forwarded-For has ${n} entr${n === 1 ? 'y' : 'ies'}, fewer than TRUST_PROXY_HOPS=${hops}: the socket address ` +
				'is used instead. Either a proxy does not append, or TRUST_PROXY_HOPS is too high (then clients could pick their own IP).',
		}
	}
	return undefined
}

/**
 * Rate-limit key for an IP: the address itself for IPv4, the /56 for IPv6. Providers hand a
 * subscriber a /56 (or a /48), so bucketing by /64 gave one client up to 256 buckets (M-20).
 */
export function ipBucket(ip: string): string {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
	if (mapped) return mapped[1]
	if (isIP(ip) !== 6) return ip
	const [head, tail] = ip.split('::').map((part) => (part ? part.split(':') : []))
	const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head
	const words = groups.slice(0, 4).map((g) => parseInt(g, 16))
	words[3] &= 0xff00
	return `${words.map((w) => w.toString(16)).join(':')}::/56`
}

/**
 * The prefixes a client's signature checks are counted under (re-check RCD-01): its network (an
 * IPv4 /24, an IPv6 /56) and the wider block around it (an IPv4 /16, an IPv6 /48). Many addresses
 * of one provider or one tunnel account share them, so a sender who spreads forged requests over
 * thousands of addresses still meets one small budget per block instead of draining the global one.
 */
export function ipNetworks(ip: string): { network: string; block: string } {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
	const v4 = mapped ? mapped[1] : isIP(ip) === 4 ? ip : undefined
	if (v4) {
		const [a, b, c] = v4.split('.')
		return { network: `${a}.${b}.${c}.0/24`, block: `${a}.${b}.0.0/16` }
	}
	const network = ipBucket(ip)
	const words = network.replace('::/56', '').split(':')
	return { network, block: `${words.slice(0, 3).join(':')}::/48` }
}

/** Where a `SlidingCap` keeps its events across restarts (re-check RCD-09): a state-file slot. */
export type CapStore = { slot: Record<string, number[]>; save: () => void }

/**
 * At most `max` events per key in a sliding window. The map holds at most `maxKeys` keys: expired
 * ones go first, then the least recently used, so it cannot grow without bound. With `store` the
 * events survive a restart, so a restart does not hand out a fresh hour.
 */
export class SlidingCap {
	private events = new Map<string, number[]>()

	constructor(
		private readonly windowMs: number,
		private readonly max: number,
		private readonly now: () => number = Date.now,
		private readonly maxKeys = 10_000,
		private readonly store?: CapStore
	) {
		if (!store) return
		for (const [key, times] of Object.entries(store.slot)) {
			const recent = times.filter((x) => x > this.now() - this.windowMs)
			if (recent.length) this.events.set(key, recent)
		}
	}

	/** Writes the live events to the store; expired keys are left out. */
	private persist() {
		if (!this.store) return
		const slot = this.store.slot
		for (const k of Object.keys(slot)) delete slot[k]
		for (const [k, times] of this.events) {
			const recent = times.filter((x) => x > this.now() - this.windowMs)
			if (recent.length) slot[k] = recent
		}
		this.store.save()
	}

	private recent(key: string): number[] {
		const t = this.now()
		return (this.events.get(key) ?? []).filter((x) => x > t - this.windowMs)
	}

	/** Events of `key` in the window. */
	count(key: string): number {
		return this.recent(key).length
	}

	/** Whether `allow(key)` would pass, without recording anything. */
	hasRoom(key: string): boolean {
		return this.recent(key).length < this.max
	}

	allow(key: string): boolean {
		const recent = this.recent(key)
		if (recent.length >= this.max) return false
		recent.push(this.now())
		// Re-insert so the map's order is least recently used first.
		this.events.delete(key)
		this.events.set(key, recent)
		if (this.events.size > this.maxKeys) {
			for (const k of this.events.keys()) if (!this.recent(k).length) this.events.delete(k)
			for (const k of this.events.keys()) {
				if (this.events.size <= this.maxKeys) break
				this.events.delete(k)
			}
		}
		this.persist()
		return true
	}

	/** Gives back the newest slot of `key`: the request it was taken for issued nothing. */
	release(key: string) {
		this.events.get(key)?.pop()
		this.persist()
	}

	get size() {
		return this.events.size
	}
}
