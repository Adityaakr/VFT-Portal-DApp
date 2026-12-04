import { Injectable, Logger } from '@nestjs/common';
import { networkKey } from './client-key';
import { intEnv, uploadBodyTimeoutMs } from './config';

/** Sliding window of events per key; idle keys are pruned so the map stays bounded. */
export class SlidingWindowLimiter {
  private readonly events = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs = 3600_000,
  ) {}

  private recent(key: string, now: number): number[] {
    return (this.events.get(key) ?? []).filter((t) => t > now - this.windowMs);
  }

  /** True while the key still has room. Records nothing. */
  hasRoom(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length < this.limit;
  }

  /** Records up to `n` extra events (never past the limit): a penalty for an abusive request. */
  penalize(key: string, n: number, now = Date.now()): void {
    const recent = this.recent(key, now);
    for (let i = 0; i < n && recent.length < this.limit; i++) recent.push(now);
    this.events.set(key, recent);
  }

  /** Records one event if the key has room; false (and nothing recorded) otherwise. */
  tryRecord(key: string, now = Date.now()): boolean {
    const recent = this.recent(key, now);
    if (recent.length >= this.limit) {
      this.events.set(key, recent);
      return false;
    }
    recent.push(now);
    this.events.set(key, recent);
    if (this.events.size > 10_000) {
      for (const [k, v] of this.events)
        if (!v.some((t) => t > now - this.windowMs)) this.events.delete(k);
    }
    return true;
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
};

/**
 * Share of the hard ceiling (count and bytes) one network may use per UTC day: a tenth, so at
 * least ten networks are needed to switch uploads off for everyone. With the default ceiling of
 * ten times the soft budget the share equals the soft budget. A network is an IPv6 /48
 * (`networkKey`): per-/64 buckets alone let about 1 000 /64s of one /48 reach the 10 GiB ceiling
 * (review 2026-12-04, R-15). IPv4 clients have no network share: each address is already bound
 * by its own limits. A network past its share gets `client`, like a bucket past its soft-cap
 * share.
 */
export const NETWORK_SHARE_OF_HARD = 10;

/** `client`: this client's share is used today; `hard`: the service-wide ceiling is reached. */
export type DailyVerdict = 'ok' | 'client' | 'hard';

/** Per UTC day: the service-wide soft and hard budgets and each client's uploads. */
export class DailyCaps {
  private day = '';
  private count = 0;
  private bytes = 0;
  private perClient = new Map<string, number>();
  private perNetwork = new Map<string, { count: number; bytes: number }>();
  private softAnnounced = false;

  constructor(
    readonly limits: DailyLimits,
    private readonly onSoftCap: (usage: {
      count: number;
      bytes: number;
    }) => void = () => undefined,
  ) {}

  private roll(now: number): void {
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.count = 0;
      this.bytes = 0;
      this.perClient = new Map();
      this.perNetwork = new Map();
      this.softAnnounced = false;
    }
  }

  private softReached(): boolean {
    return (
      this.count >= this.limits.softCount || this.bytes >= this.limits.softBytes
    );
  }

  private verdict(key: string, bytes: number): DailyVerdict {
    if (
      this.count + 1 > this.limits.hardCount ||
      this.bytes + bytes > this.limits.hardBytes
    )
      return 'hard';
    const network = networkKey(key);
    if (network !== undefined) {
      const net = this.perNetwork.get(network) ?? { count: 0, bytes: 0 };
      if (
        net.count + 1 >
          Math.ceil(this.limits.hardCount / NETWORK_SHARE_OF_HARD) ||
        net.bytes + bytes >
          Math.ceil(this.limits.hardBytes / NETWORK_SHARE_OF_HARD)
      )
        return 'client';
    }
    if (
      this.softReached() &&
      (this.perClient.get(key) ?? 0) >= this.limits.perClientAfterSoft
    )
      return 'client';
    return 'ok';
  }

  /** Whether `key` could upload (at least a minimal file) today. Records nothing. */
  check(key: string, now = Date.now()): DailyVerdict {
    this.roll(now);
    return this.verdict(key, 1);
  }

  /** Books one upload of `bytes` for `key` if the budgets allow it; nothing is booked otherwise. */
  tryReserve(key: string, bytes: number, now = Date.now()): DailyVerdict {
    this.roll(now);
    const verdict = this.verdict(key, bytes);
    if (verdict !== 'ok') return verdict;
    this.count += 1;
    this.bytes += bytes;
    this.perClient.set(key, (this.perClient.get(key) ?? 0) + 1);
    const network = networkKey(key);
    if (network !== undefined) {
      const net = this.perNetwork.get(network) ?? { count: 0, bytes: 0 };
      this.perNetwork.set(network, {
        count: net.count + 1,
        bytes: net.bytes + bytes,
      });
    }
    if (!this.softAnnounced && this.softReached()) {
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
  ): void {
    this.roll(now);
    if (new Date(reservedAt).toISOString().slice(0, 10) !== this.day) return;
    this.count = Math.max(0, this.count - 1);
    this.bytes = Math.max(0, this.bytes - bytes);
    const used = this.perClient.get(key) ?? 0;
    if (used <= 1) this.perClient.delete(key);
    else this.perClient.set(key, used - 1);
    const network = networkKey(key);
    const net =
      network === undefined ? undefined : this.perNetwork.get(network);
    if (network !== undefined && net) {
      if (net.count <= 1) this.perNetwork.delete(network);
      else
        this.perNetwork.set(network, {
          count: net.count - 1,
          bytes: Math.max(0, net.bytes - bytes),
        });
    }
  }

  usage(now = Date.now()): { count: number; bytes: number } {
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
  return { softCount, softBytes, hardCount, hardBytes, perClientAfterSoft };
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
  readonly daily = new DailyCaps(dailyLimitsFromEnv(process.env), (u) =>
    this.logger.warn(
      `daily soft cap reached (${u.count} uploads, ${u.bytes} bytes today): until 00:00 UTC each ` +
        `client may upload only up to ${this.daily.limits.perClientAfterSoft} files today. ` +
        `If this is not organic use, look for many client buckets in the upload log.`,
    ),
  );
  readonly gate = new ConcurrencyGate(
    intEnv(process.env, 'MAX_CONCURRENT_UPLOADS', 8, 1),
  );
  /** Uploads in flight per client bucket (a share of `gate`). */
  readonly perClientGate = new KeyedConcurrencyGate(
    intEnv(process.env, 'MAX_CONCURRENT_UPLOADS_PER_IP', 2, 1),
  );
  /** The whole body must arrive within this time, or the connection is dropped. */
  readonly bodyTimeoutMs = uploadBodyTimeoutMs(process.env);
}
