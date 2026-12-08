import { Injectable, Logger } from '@nestjs/common';
import { networkKey } from './client-key';
import { intEnv, isProduction, uploadBodyTimeoutMs } from './config';
import { cookieSecret, ReturningClients } from './returning-client';

/**
 * Keys a limiter tracks at most. Past it the least recently active key is forgotten (its window
 * starts again), so memory stays bounded whatever the number of clients. Each key costs at most
 * `limit` timestamps.
 */
export const MAX_TRACKED_KEYS = 200_000;

/**
 * Sliding window of events per key. The map is kept in order of each key's latest event (a key
 * that records an event moves to the end), so the keys whose window is over are always at the
 * front: each call drops them from there and stops at the first live key. The cost of a request
 * does not grow with the number of clients (re-check 2026-12-04, RCE-11: the old prune scanned
 * every key on each request past 10 000).
 */
export class SlidingWindowLimiter {
  private readonly events = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs = 3600_000,
    readonly maxKeys = MAX_TRACKED_KEYS,
  ) {}

  /** Forgets the keys at the front whose latest event is out of the window. */
  private evict(now: number): void {
    for (const [key, times] of this.events) {
      if (times[times.length - 1] > now - this.windowMs) break;
      this.events.delete(key);
    }
    while (this.events.size > this.maxKeys) {
      const oldest = this.events.keys().next();
      if (oldest.done) break;
      this.events.delete(oldest.value);
    }
  }

  private recent(key: string, now: number): number[] {
    const times = this.events.get(key);
    if (!times) return [];
    let first = 0;
    while (first < times.length && times[first] <= now - this.windowMs) first++;
    return first ? times.slice(first) : times;
  }

  /** Stores `times` for `key` as its most recent entry (moves it to the end of the order). */
  private store(key: string, times: number[], now: number): void {
    this.events.delete(key);
    if (times.length) this.events.set(key, times);
    this.evict(now);
  }

  /** True while the key still has room. Records nothing. */
  hasRoom(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length < this.limit;
  }

  /** Records up to `n` extra events (never past the limit): a penalty for an abusive request. */
  penalize(key: string, n: number, now = Date.now()): void {
    const recent = this.recent(key, now);
    const room = Math.max(0, Math.min(n, this.limit - recent.length));
    if (room) this.store(key, [...recent, ...new Array(room).fill(now)], now);
    else if (recent.length)
      this.events.set(key, recent); // keeps its place: no new event
    else this.events.delete(key);
  }

  /** Records one event if the key has room; false (and nothing recorded) otherwise. */
  tryRecord(key: string, now = Date.now()): boolean {
    const recent = this.recent(key, now);
    if (recent.length >= this.limit) {
      if (recent !== this.events.get(key)) this.events.set(key, recent);
      return false;
    }
    this.store(key, [...recent, now], now);
    return true;
  }

  /** Keys tracked now (for tests and monitoring). */
  get size(): number {
    return this.events.size;
  }
}

export type DailyLimits = {
  /**
   * Shared budget for the whole service (uploads, bytes). While it lasts, only the per-IP hourly
   * limit applies. Once it is used up the service does not stop: each client bucket may then
   * upload only until it has `perClientAfterSoft` uploads today, so clients that have not uploaded
   * yet keep their small share and the buckets that used up the budget get nothing more.
   */
  softCount: number;
  softBytes: number;
  /** Absolute ceiling (Pinata cost protection), far above organic use: 503 for everyone. */
  hardCount: number;
  hardBytes: number;
  /** Uploads per client bucket per UTC day once the soft budget is used (counting earlier ones). */
  perClientAfterSoft: number;
  /** Uploads per returning-client cookie per UTC day that may use the reserve (RCE-06). */
  perReturningClient: number;
  /** Percent of the soft budget and of the ceiling only returning clients may fill (RCE-06). */
  reservePercent: number;
};

/**
 * Daily shares of one IPv6 network (re-check 2026-12-04, RCE-06): a /48 (`networkKey`, usually one
 * site) may use a fiftieth of the shared soft budget per UTC day and a /32 (usually one provider's
 * allocation) a tenth, counts and bytes alike. One /48 with its 65 536 /64 buckets used up the
 * whole soft budget before (the R-15 share was a tenth of the ceiling, i.e. the soft budget), and
 * ten /48s reached the ceiling. IPv4 clients have no network share: each address is bound by its
 * own limits. A network past its share gets `client`, like a bucket past its soft-cap share.
 *
 * Returning clients have a share of their own of the same size in each network (G3 review
 * 2026-12-08, RCE-06): they used to skip the shares, and one /48 with 100 farmed cookies reached
 * the day's ceiling. A site whose fresh share is used up still serves the people who uploaded
 * before, up to a second share.
 */
export const NETWORK48_SHARE_OF_SOFT = 50;
export const NETWORK32_SHARE_OF_SOFT = 10;

/**
 * Default part of the soft budget and of the ceiling kept for returning clients (RCE-06): uploads
 * that carry a valid returning-client cookie (see `returning-client.ts`) may use the whole budget;
 * every other upload only the first 80 %. Whoever spends the budget with fresh addresses and fresh
 * Turnstile tokens leaves the last fifth to people who uploaded on an earlier day.
 */
export const RETURNING_RESERVE_PERCENT = 20;

/** `client`: this client's share is used today; `hard`: the service-wide ceiling is reached. */
export type DailyVerdict = 'ok' | 'client' | 'hard';

type Usage = { count: number; bytes: number };

/** The IPv6 /32 of a `clientKey` /64 bucket, or undefined for IPv4 and `unknown`. */
export function network32Key(key: string): string | undefined {
  if (!key.endsWith('::/64')) return undefined;
  return `${key.split(':').slice(0, 2).join(':')}::/32`;
}

/** Per UTC day: the service-wide soft and hard budgets and each client's uploads. */
export class DailyCaps {
  private day = '';
  private count = 0;
  private bytes = 0;
  private perClient = new Map<string, number>();
  /** Per network: fresh uploads under the network key, returning ones under `<key>|returning`. */
  private perNetwork = new Map<string, Usage>();
  private perReturning = new Map<string, number>();
  private softAnnounced = false;

  constructor(
    readonly limits: DailyLimits,
    private readonly onSoftCap: (usage: Usage) => void = () => undefined,
  ) {}

  private roll(now: number): void {
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.count = 0;
      this.bytes = 0;
      this.perClient = new Map();
      this.perNetwork = new Map();
      this.perReturning = new Map();
      this.softAnnounced = false;
    }
  }

  /** The fraction of a budget an upload may fill: all of it for a returning client, else 80 %. */
  private part(limit: number, returning: boolean): number {
    return returning
      ? limit
      : Math.floor((limit * (100 - this.limits.reservePercent)) / 100);
  }

  private softReached(returning: boolean): boolean {
    return (
      this.count >= this.part(this.limits.softCount, returning) ||
      this.bytes >= this.part(this.limits.softBytes, returning)
    );
  }

  /** The network buckets an upload counts in: fresh and returning uploads apart (RCE-06). */
  private networks(key: string, returning: boolean): Array<[string, number]> {
    const out: Array<[string, number]> = [];
    const suffix = returning ? '|returning' : '';
    const n48 = networkKey(key);
    if (n48 !== undefined) out.push([n48 + suffix, NETWORK48_SHARE_OF_SOFT]);
    const n32 = network32Key(key);
    if (n32 !== undefined) out.push([n32 + suffix, NETWORK32_SHARE_OF_SOFT]);
    return out;
  }

  /** A returning-client id that may still use the reserve today, else undefined. */
  private returningId(returning: string | undefined): string | undefined {
    if (returning === undefined) return undefined;
    const used = this.perReturning.get(returning) ?? 0;
    return used < this.limits.perReturningClient ? returning : undefined;
  }

  private verdict(
    key: string,
    bytes: number,
    returning: string | undefined,
  ): DailyVerdict {
    const back = returning !== undefined;
    if (
      this.count + 1 > this.part(this.limits.hardCount, back) ||
      this.bytes + bytes > this.part(this.limits.hardBytes, back)
    )
      return 'hard';
    // A returning client is held to its network's returning share, not to the fresh one: a site
    // whose share fresh addresses used up still serves the people who uploaded before (RCE-06).
    for (const [network, share] of this.networks(key, back)) {
      const net = this.perNetwork.get(network) ?? { count: 0, bytes: 0 };
      if (
        net.count + 1 > Math.ceil(this.limits.softCount / share) ||
        net.bytes + bytes > Math.ceil(this.limits.softBytes / share)
      )
        return 'client';
    }
    if (
      this.softReached(back) &&
      (this.perClient.get(key) ?? 0) >= this.limits.perClientAfterSoft
    )
      return 'client';
    return 'ok';
  }

  /**
   * Whether `key` could upload (at least a minimal file) today. Records nothing. `returning`: the
   * id of a valid returning-client cookie, if the request carries one.
   */
  check(key: string, now = Date.now(), returning?: string): DailyVerdict {
    this.roll(now);
    return this.verdict(key, 1, this.returningId(returning));
  }

  /**
   * Books one upload of `bytes` for `key` if the budgets allow it; nothing is booked otherwise.
   * `returning`: as for `check`; pass the same id to `refund`.
   */
  tryReserve(
    key: string,
    bytes: number,
    now = Date.now(),
    returning?: string,
  ): DailyVerdict {
    this.roll(now);
    const id = this.returningId(returning);
    const verdict = this.verdict(key, bytes, id);
    if (verdict !== 'ok') return verdict;
    this.count += 1;
    this.bytes += bytes;
    this.perClient.set(key, (this.perClient.get(key) ?? 0) + 1);
    for (const [network] of this.networks(key, id !== undefined)) {
      const net = this.perNetwork.get(network) ?? { count: 0, bytes: 0 };
      this.perNetwork.set(network, {
        count: net.count + 1,
        bytes: net.bytes + bytes,
      });
    }
    if (id !== undefined)
      this.perReturning.set(id, (this.perReturning.get(id) ?? 0) + 1);
    if (!this.softAnnounced && this.softReached(false)) {
      this.softAnnounced = true;
      this.onSoftCap(this.usage(now));
    }
    return 'ok';
  }

  /** Gives a reservation back (the pin failed, so nothing was stored). Same-day only. */
  refund(
    key: string,
    bytes: number,
    reservedAt: number,
    now = Date.now(),
    returning?: string,
  ): void {
    this.roll(now);
    if (new Date(reservedAt).toISOString().slice(0, 10) !== this.day) return;
    this.count = Math.max(0, this.count - 1);
    this.bytes = Math.max(0, this.bytes - bytes);
    const down = (map: Map<string, number>, k: string) => {
      const used = map.get(k) ?? 0;
      if (used <= 1) map.delete(k);
      else map.set(k, used - 1);
    };
    down(this.perClient, key);
    // Booked as a returning upload when the cookie had room then, i.e. when it has a use now.
    const back =
      returning !== undefined && (this.perReturning.get(returning) ?? 0) > 0;
    if (back) down(this.perReturning, returning);
    for (const [network] of this.networks(key, back)) {
      const net = this.perNetwork.get(network);
      if (!net) continue;
      if (net.count <= 1) this.perNetwork.delete(network);
      else
        this.perNetwork.set(network, {
          count: net.count - 1,
          bytes: Math.max(0, net.bytes - bytes),
        });
    }
  }

  usage(now = Date.now()): Usage {
    this.roll(now);
    return { count: this.count, bytes: this.bytes };
  }
}

/** The daily budgets from the environment (see `.env.example`). */
export function dailyLimitsFromEnv(
  env: Record<string, string | undefined>,
): DailyLimits {
  const softCount = intEnv(env, 'MAX_UPLOADS_PER_DAY', 1000, 1);
  const softBytes = intEnv(
    env,
    'MAX_UPLOAD_BYTES_PER_DAY',
    1024 * 1024 * 1024,
    1,
  );
  const hardCount = intEnv(
    env,
    'HARD_MAX_UPLOADS_PER_DAY',
    softCount * 10,
    softCount,
  );
  const hardBytes = intEnv(
    env,
    'HARD_MAX_UPLOAD_BYTES_PER_DAY',
    softBytes * 10,
    softBytes,
  );
  const perClientAfterSoft = intEnv(
    env,
    'UPLOADS_PER_IP_AFTER_DAILY_SOFT_CAP',
    2,
    1,
  );
  const perReturningClient = intEnv(
    env,
    'UPLOADS_PER_RETURNING_CLIENT_PER_DAY',
    5,
    1,
  );
  const reservePercent = intEnv(
    env,
    'UPLOAD_RETURNING_RESERVE_PERCENT',
    RETURNING_RESERVE_PERCENT,
    0,
    50,
  );
  return {
    softCount,
    softBytes,
    hardCount,
    hardBytes,
    perClientAfterSoft,
    perReturningClient,
    reservePercent,
  };
}

/** Caps the uploads in flight. `tryEnter` returns a release function that is safe to call twice. */
export class ConcurrencyGate {
  private active = 0;

  constructor(readonly max: number) {}

  tryEnter(): (() => void) | undefined {
    if (this.active >= this.max) return undefined;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
  }

  get inFlight(): number {
    return this.active;
  }
}

/** Caps the uploads in flight per client bucket, so one client cannot hold every global slot. */
export class KeyedConcurrencyGate {
  private readonly active = new Map<string, number>();

  constructor(readonly maxPerKey: number) {}

  tryEnter(key: string): (() => void) | undefined {
    const used = this.active.get(key) ?? 0;
    if (used >= this.maxPerKey) return undefined;
    this.active.set(key, used + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.active.get(key) ?? 1) - 1;
      if (left <= 0) this.active.delete(key);
      else this.active.set(key, left);
    };
  }

  inFlight(key: string): number {
    return this.active.get(key) ?? 0;
  }
}

/**
 * All upload limits, built from the environment when Nest creates the provider (i.e. after
 * ConfigModule has loaded .env). State is in memory: it is per process and resets on restart.
 */
@Injectable()
export class UploadLimits {
  private readonly logger = new Logger(UploadLimits.name);
  /** Accepted uploads per client per hour. */
  readonly accepted = new SlidingWindowLimiter(
    intEnv(process.env, 'UPLOADS_PER_IP_PER_HOUR', 20, 1),
  );
  /** Every request per client per hour, rejected ones included: bounds what rejected requests cost us. */
  readonly attempts = new SlidingWindowLimiter(
    intEnv(process.env, 'UPLOAD_ATTEMPTS_PER_IP_PER_HOUR', 120, 1),
  );
  /**
   * The same per IPv6 /48 (G3 review 2026-12-08, RCE-09): a /48 holds 65 536 /64 buckets, and 169
   * of them kept every reading slot busy with small bodies, each well inside its own attempts.
   */
  readonly networkAttempts = new SlidingWindowLimiter(
    intEnv(process.env, 'UPLOAD_ATTEMPTS_PER_NETWORK_PER_HOUR', 600, 1),
  );
  readonly daily = new DailyCaps(dailyLimitsFromEnv(process.env), (u) =>
    this.logger.warn(
      `daily soft cap reached (${u.count} uploads, ${u.bytes} bytes today): until 00:00 UTC each ` +
        `client may upload only up to ${this.daily.limits.perClientAfterSoft} files today. ` +
        `If this is not organic use, look for many client buckets in the upload log.`,
    ),
  );
  /**
   * Uploads processed at the same time (Turnstile, image check and re-encode, pin) and, below, per
   * client bucket. Taken only once the whole body has arrived (re-check 2026-12-04, RCE-09): a
   * slow body no longer holds one of these.
   */
  readonly gate = new ConcurrencyGate(
    intEnv(process.env, 'MAX_CONCURRENT_UPLOADS', 8, 1),
  );
  readonly perClientGate = new KeyedConcurrencyGate(
    intEnv(process.env, 'MAX_CONCURRENT_UPLOADS_PER_IP', 2, 1),
  );
  /** Bodies being received at the same time, in total and per client bucket (RCE-09). */
  readonly readingGate = new ConcurrencyGate(
    intEnv(process.env, 'MAX_READING_UPLOADS', 16, 1),
  );
  readonly perClientReadingGate = new KeyedConcurrencyGate(
    intEnv(process.env, 'MAX_READING_UPLOADS_PER_IP', 2, 1),
  );
  /** Bodies being received at the same time per IPv6 /48 (G3 review, RCE-09). */
  readonly perNetworkReadingGate = new KeyedConcurrencyGate(
    intEnv(process.env, 'MAX_READING_UPLOADS_PER_NETWORK', 4, 1),
  );
  /** Signs and reads the returning-client cookie (RCE-06). */
  readonly returning = new ReturningClients(
    cookieSecret(process.env).secret,
    isProduction(process.env),
  );
  /** The longest any body may take to arrive (UPLOAD_BODY_TIMEOUT_MS). */
  readonly bodyTimeoutMs = uploadBodyTimeoutMs(process.env);

  /** The deadline of one body of `length` declared bytes (see `bodyDeadlineMs`). */
  bodyDeadline(length: number): number {
    return bodyDeadlineMs(length, this.bodyTimeoutMs);
  }

  /**
   * Records one attempt for the client bucket and its IPv6 /48; false (the client or its network
   * is out of attempts) otherwise.
   */
  tryAttempt(key: string, now = Date.now()): boolean {
    if (!this.attempts.tryRecord(key, now)) return false;
    const network = networkKey(key);
    return (
      network === undefined || this.networkAttempts.tryRecord(network, now)
    );
  }

  /**
   * Charges `n` extra attempts to the client bucket and to its IPv6 /48: for a body that missed its
   * deadline, failed in the upload parser or the image check, or came without a valid Turnstile
   * token (G3 review 2026-12-08, RCE-09).
   */
  penalize(key: string, n: number, now = Date.now()): void {
    this.attempts.penalize(key, n, now);
    const network = networkKey(key);
    if (network !== undefined) this.networkAttempts.penalize(network, n, now);
  }
}

/** Every body gets this long, whatever its size. */
export const BODY_GRACE_MS = 3000;
/** The slowest upload rate a body may arrive at past the grace time (2 Mbit/s). */
export const MIN_BODY_BYTES_PER_SECOND = 256 * 1024;

/**
 * The time a body of `length` declared bytes may take to arrive, counted from its headers: 3 s
 * plus the time at 256 KiB/s, at most UPLOAD_BODY_TIMEOUT_MS. A small body that trickles in is
 * dropped after about 3 s instead of the full timeout, and a large one must keep sending the bytes
 * it declared (RCE-09: bodies that ended just under one 20 s deadline held every slot).
 */
export function bodyDeadlineMs(length: number, maxMs: number): number {
  const ms =
    BODY_GRACE_MS +
    Math.ceil((Math.max(0, length) * 1000) / MIN_BODY_BYTES_PER_SECOND);
  return Math.min(maxMs, ms);
}
