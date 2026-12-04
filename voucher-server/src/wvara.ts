import { keccakAsHex } from '@polkadot/util-crypto'

import { describeError } from './util.ts'

/**
 * The wVARA queries the monitor needs, as a minimal Sails IDL. Mainnet wVARA (the Vara-Ethereum
 * bridge token, an older awesome-sails build) answers `VftAdmin.IsPaused` and names one holder
 * per privileged role with `VftAdmin.Admin`, `Minter`, `Burner` and `Pauser` (verified by the
 * audit's read-only probe, evidence/logs/p3-mainnet-wvara-probe.log). The awesome-sails 0.2
 * stand-in used on dev chains (devnet/idl/wvara.idl) has no such queries and keeps role members
 * in `AccessControl` instead. A wVARA that answers neither is tolerated (reported as unknown).
 */
export const WVARA_IDL = `type Pagination = struct {
  offset: u32,
  limit: u32,
};

service VftAdmin {
  query Admin : () -> actor_id;
  query Burner : () -> actor_id;
  query IsPaused : () -> bool;
  query Minter : () -> actor_id;
  query Pauser : () -> actor_id;
};

service AccessControl {
  query GetRoleMemberCount : (role_id: [u8, 32]) -> u32;
  query GetRoleMembers : (role_id: [u8, 32], query: opt Pagination) -> vec actor_id;
};
`

/** The privileged wVARA roles: whoever holds one can mint, burn, pause, or hand roles out. */
export const ROLE_NAMES = ['admin', 'minter', 'burner', 'pauser'] as const
export type RoleName = (typeof ROLE_NAMES)[number]
/** Holders of each role, lower-case hex, sorted; a truncated list ends with `+N more`. */
export type RoleSnapshot = Record<RoleName, string[]>

/** Mainnet's single-holder queries, by role. */
export const SINGLE_ROLE_QUERY: Record<RoleName, 'Admin' | 'Minter' | 'Burner' | 'Pauser'> = {
	admin: 'Admin',
	minter: 'Minter',
	burner: 'Burner',
	pauser: 'Pauser',
}

/** awesome-sails 0.2 role ids: DEFAULT_ADMIN_ROLE is zero, the others keccak256 of their name. */
export const ACCESS_CONTROL_ROLE_IDS: Record<RoleName, `0x${string}`> = {
	admin: `0x${'00'.repeat(32)}`,
	minter: keccakAsHex('MINTER_ROLE', 256),
	burner: keccakAsHex('BURNER_ROLE', 256),
	pauser: keccakAsHex('PAUSER_ROLE', 256),
}

/** Members read per role and check: the work per check is fixed whatever the chain holds. */
export const MAX_MEMBERS_PER_ROLE = 16

/** The role queries, already bounded by a timeout (see main.ts). */
export type WvaraRoleQueries = {
	single: (query: 'Admin' | 'Minter' | 'Burner' | 'Pauser') => Promise<unknown>
	members: (roleId: `0x${string}`, limit: number) => Promise<unknown>
	memberCount: (roleId: `0x${string}`) => Promise<unknown>
}

const REPEAT_ALERT_MS = 300_000
/** A role that differs from the baseline is reported again this often until the process restarts. */
const REPEAT_ROLE_ALERT_MS = 3_600_000
const MAX_CHANGES = 20
const ZERO = `0x${'00'.repeat(32)}`

const isUnknownQuery = (message: string) => /unknown (request|call)/i.test(message)

function holder(v: unknown): string {
	const h = (typeof v === 'string' ? v : String(v)).toLowerCase()
	if (!/^0x[0-9a-f]{64}$/.test(h)) throw new Error(`wVARA answered a role holder that is not an actor id: ${h.slice(0, 80)}`)
	return h
}

/** Sorted, de-duplicated, without the zero address (an unset role). */
function holders(list: unknown[], total = list.length): string[] {
	const out = [...new Set(list.map(holder))].filter((h) => h !== ZERO).sort()
	if (total > list.length) out.push(`+${total - list.length} more`)
	return out
}

const sameHolders = (a: string[] | undefined, b: string[] | undefined) =>
	!!a && !!b && a.length === b.length && a.every((x, i) => x === b[i])

const show = (h: string[] | undefined | null) => (h && h.length ? h.join(' ') : 'nobody')

/**
 * Parses WVARA_EXPECTED_ROLES: comma-separated `role=0x<64 hex>` entries, a role repeated for
 * each of its holders, e.g. `admin=0x6d6f…,pauser=0x6d6f…,minter=0x440e…,burner=0x440e…`.
 * Roles it does not name are compared with the first read instead.
 */
export function parseExpectedRoles(value: string | undefined): Partial<RoleSnapshot> | undefined {
	const v = value?.trim()
	if (!v) return undefined
	const out: Partial<RoleSnapshot> = {}
	for (const entry of v.split(',').map((e) => e.trim()).filter(Boolean)) {
		const m = /^(admin|minter|burner|pauser)=(0x[0-9a-fA-F]{64})$/.exec(entry)
		if (!m) throw new Error(`WVARA_EXPECTED_ROLES: "${entry}" is not role=0x + 64 hex (roles: ${ROLE_NAMES.join(', ')})`)
		const role = m[1] as RoleName
		out[role] = holders([...(out[role] ?? []), m[2]])
	}
	return out
}

export type WvaraChange = {
	at: number
	kind: 'paused' | 'resumed' | 'role'
	role?: RoleName
	from?: string[] | null
	to?: string[]
}

export type WvaraRolesStatus = {
	monitored: boolean
	/** Holders at the last successful read; null before it. */
	current: RoleSnapshot | null
	/** What `current` is compared with: WVARA_EXPECTED_ROLES where it names a role, else the first read. */
	baseline: Partial<RoleSnapshot> | null
	expectedFromEnv: boolean
	/** Roles whose holders differ from the baseline right now. */
	unexpected: RoleName[]
	checkedAt: number | null
	error?: string
}

export type WvaraStatus = {
	address: string | null
	/** null: not known (no address, no such query, or not read yet). */
	paused: boolean | null
	checkedAt: number | null
	monitored: boolean
	error?: string
	roles: WvaraRolesStatus
	/** Pause/resume transitions and role changes this process has seen, oldest first (at most 20). */
	changes: WvaraChange[]
}

export type WvaraRoleOptions = {
	queries: WvaraRoleQueries | null
	expected?: Partial<RoleSnapshot>
}

/**
 * Watches wVARA (H-04, L1-04, P3-08). Its pauser, admin, minter and burner are bridge accounts,
 * not Tokenator. While it is paused every graduation step that moves wVARA and every unwind
 * fail, and a failed step starts a launch's unwind clock. So a pause is an ALERT (repeated while
 * it lasts), shows in /health, and the keeper holds its graduations and unwinds until wVARA
 * resumes; the resume is an ALERT too. Whoever holds a role can mint unbacked wVARA, burn any
 * holder's (a pair's included) or pause it, so every change of a role's holders is an ALERT and
 * shows in /health, against the first read or WVARA_EXPECTED_ROLES. A failed read is reported
 * and keeps the last known values; nothing here ever throws into the keeper.
 */
export class WvaraMonitor {
	private paused: boolean | null = null
	private checkedAt: number | null = null
	private monitored: boolean
	private error?: string
	private lastAlertAt = 0
	private loggedError?: string

	private rolesMonitored: boolean
	private roleStyle: 'single' | 'access-control' = 'single'
	private roles: RoleSnapshot | null = null
	private baseline: Partial<RoleSnapshot> | null
	private rolesCheckedAt: number | null = null
	private rolesError?: string
	private loggedRolesError?: string
	private roleAlertAt = new Map<RoleName, number>()
	private changes: WvaraChange[] = []
	private running = false

	constructor(
		private readonly address: string | null,
		private readonly isPaused: (() => Promise<boolean>) | null,
		private readonly log: (msg: string) => void = console.log,
		private readonly now: () => number = Date.now,
		private readonly roleOptions: WvaraRoleOptions = { queries: null }
	) {
		this.monitored = !!address && !!isPaused
		this.rolesMonitored = !!address && !!roleOptions.queries
		this.baseline = roleOptions.expected ? { ...roleOptions.expected } : null
	}

	/** True only when wVARA is known to be paused. */
	isKnownPaused(): boolean {
		return this.paused === true
	}

	/** One pause read and one role read (at most 8 queries); a check still running is not doubled. */
	async check() {
		if (this.running) return
		this.running = true
		try {
			await this.checkPause()
			await this.checkRoles()
		} finally {
			this.running = false
		}
	}

	private record(change: WvaraChange) {
		this.changes.push(change)
		if (this.changes.length > MAX_CHANGES) this.changes.shift()
	}

	private async checkPause() {
		if (!this.monitored || !this.isPaused) return
		try {
			const paused = await this.isPaused()
			if (paused && (this.paused !== true || this.now() - this.lastAlertAt >= REPEAT_ALERT_MS)) {
				if (this.paused !== true) this.record({ at: this.now(), kind: 'paused' })
				this.lastAlertAt = this.now()
				this.log(
					`[keeper] ALERT wVARA ${this.address} is PAUSED by its pauser: listings and unwinds fail for every launch until it ` +
						'resumes; the keeper is holding graduations and unwinds'
				)
			} else if (!paused && this.paused === true) {
				this.record({ at: this.now(), kind: 'resumed' })
				this.log(`[keeper] ALERT wVARA ${this.address} is no longer paused (resumed by its pauser); graduations and unwinds resume`)
			}
			this.paused = paused
			this.checkedAt = this.now()
			this.error = undefined
			this.loggedError = undefined
		} catch (e) {
			const message = describeError(e)
			if (isUnknownQuery(message)) {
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

	/** Reads every role's holders with the query style this wVARA answers. */
	private async readRoles(q: WvaraRoleQueries): Promise<RoleSnapshot> {
		const out = {} as RoleSnapshot
		if (this.roleStyle === 'single') {
			const answers = await Promise.all(ROLE_NAMES.map((r) => q.single(SINGLE_ROLE_QUERY[r])))
			ROLE_NAMES.forEach((r, i) => (out[r] = holders([answers[i]])))
			return out
		}
		const answers = await Promise.all(
			ROLE_NAMES.map(async (r) => {
				const id = ACCESS_CONTROL_ROLE_IDS[r]
				const [count, members] = await Promise.all([q.memberCount(id), q.members(id, MAX_MEMBERS_PER_ROLE)])
				const list = Array.isArray(members) ? members.slice(0, MAX_MEMBERS_PER_ROLE) : []
				return holders(list, Math.max(Number(count) || 0, list.length))
			})
		)
		ROLE_NAMES.forEach((r, i) => (out[r] = answers[i]))
		return out
	}

	private async checkRoles() {
		const q = this.roleOptions.queries
		if (!this.rolesMonitored || !q) return
		let snapshot: RoleSnapshot
		try {
			try {
				snapshot = await this.readRoles(q)
			} catch (e) {
				// No single-holder queries: the AccessControl layout of newer awesome-sails builds.
				if (this.roleStyle !== 'single' || !isUnknownQuery(describeError(e))) throw e
				this.roleStyle = 'access-control'
				snapshot = await this.readRoles(q)
			}
		} catch (e) {
			const message = describeError(e)
			if (isUnknownQuery(message)) {
				this.rolesMonitored = false
				this.log(`[keeper] wVARA ${this.address} answers neither VftAdmin role queries nor AccessControl (${message}); its roles are not monitored`)
				return
			}
			this.rolesError = message
			if (this.loggedRolesError !== message) {
				this.loggedRolesError = message
				this.log(`[keeper] cannot read the roles of wVARA ${this.address}: ${message}`)
			}
			return
		}

		const at = this.now()
		const first = this.roles === null
		const baseline = (this.baseline ??= {})
		for (const role of ROLE_NAMES) {
			const now = snapshot[role]
			// The first read is the baseline of every role WVARA_EXPECTED_ROLES does not name.
			if (first && !baseline[role]) {
				baseline[role] = now
				continue
			}
			const before = this.roles?.[role]
			if (!first && !sameHolders(before, now)) {
				this.record({ at, kind: 'role', role, from: before ?? null, to: now })
				this.roleAlertAt.set(role, at)
				this.log(
					`[keeper] ALERT wVARA ${this.address} ${role} role changed: ${show(before)} -> ${show(now)} ` +
						'(a wVARA role holder can mint, burn any balance, or pause it)'
				)
			} else if (first && !sameHolders(baseline[role], now)) {
				this.record({ at, kind: 'role', role, from: baseline[role], to: now })
				this.roleAlertAt.set(role, at)
				this.log(`[keeper] ALERT wVARA ${this.address} ${role} role is held by ${show(now)}, WVARA_EXPECTED_ROLES says ${show(baseline[role])}`)
			} else if (!sameHolders(baseline[role], now) && at - (this.roleAlertAt.get(role) ?? 0) >= REPEAT_ROLE_ALERT_MS) {
				// Still not what it was: said again every hour while it differs from the baseline.
				this.roleAlertAt.set(role, at)
				this.log(`[keeper] ALERT wVARA ${this.address} ${role} role is still ${show(now)}, was ${show(baseline[role])}`)
			}
		}
		this.roles = snapshot
		this.rolesCheckedAt = at
		this.rolesError = undefined
		this.loggedRolesError = undefined
	}

	status(): WvaraStatus {
		const current = this.roles
		const unexpected = current ? ROLE_NAMES.filter((r) => this.baseline?.[r] && !sameHolders(this.baseline[r], current[r])) : []
		return {
			address: this.address,
			paused: this.paused,
			checkedAt: this.checkedAt,
			monitored: this.monitored,
			...(this.error ? { error: this.error } : {}),
			roles: {
				monitored: this.rolesMonitored,
				current,
				baseline: this.baseline,
				expectedFromEnv: !!this.roleOptions.expected,
				unexpected,
				checkedAt: this.rolesCheckedAt,
				...(this.rolesError ? { error: this.rolesError } : {}),
			},
			changes: [...this.changes],
		}
	}
}

/** The wVARA address from the launchpad's `Config` (`addrs.wvara`), if it has one. */
export function wvaraFromConfig(config: unknown): string | null {
	const addrs = (config as { addrs?: { wvara?: unknown } } | null)?.addrs
	const w = typeof addrs?.wvara === 'string' ? addrs.wvara.toLowerCase() : null
	return w && /^0x[0-9a-f]{64}$/.test(w) ? w : null
}
