import { Injectable } from '@nestjs/common';
import { intEnv } from './config';

/** Sliding window of events per key; idle keys are pruned so the map stays bounded. */
export class SlidingWindowLimiter {
  private readonly events = new Map<string, number[]>();

  constructor(readonly limit: number, readonly windowMs = 3600_000) {}

  private recent(key: string, now: number): number[] {
    return (this.events.get(key) ?? []).filter((t) => t > now - this.windowMs);
  }

  /** True while the key still has room. Records nothing. */
  hasRoom(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length < this.limit;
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

/** Service-wide budget per UTC day: number of uploads and their total bytes. */
export class DailyCaps {
  private day = '';
  private count = 0;
  private bytes = 0;

  constructor(readonly maxCount: number, readonly maxBytes: number) {}

  private roll(now: number): void {
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.count = 0;
      this.bytes = 0;
    }
  }

  /** True when not even one more upload fits today. Records nothing. */
  exhausted(now = Date.now()): boolean {
    this.roll(now);
    return this.count >= this.maxCount || this.bytes >= this.maxBytes;
  }

  /** Books one upload of `bytes` if both caps allow it; false (and nothing booked) otherwise. */
  tryReserve(bytes: number, now = Date.now()): boolean {
    this.roll(now);
    if (this.count + 1 > this.maxCount || this.bytes + bytes > this.maxBytes)
      return false;
    this.count += 1;
    this.bytes += bytes;
    return true;
  }

  /** Gives a reservation back (the pin failed, so nothing was stored). Same-day only. */
  refund(bytes: number, reservedAt: number, now = Date.now()): void {
    this.roll(now);
    if (new Date(reservedAt).toISOString().slice(0, 10) !== this.day) return;
    this.count = Math.max(0, this.count - 1);
    this.bytes = Math.max(0, this.bytes - bytes);
  }

  usage(now = Date.now()): { count: number; bytes: number } {
    this.roll(now);
    return { count: this.count, bytes: this.bytes };
  }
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

/**
 * All upload limits, built from the environment when Nest creates the provider (i.e. after
 * ConfigModule has loaded .env). State is in memory: it is per process and resets on restart.
 */
@Injectable()
export class UploadLimits {
  /** Accepted uploads per client per hour. */
  readonly accepted = new SlidingWindowLimiter(
    intEnv(process.env, 'UPLOADS_PER_IP_PER_HOUR', 20, 1),
  );
  /** Every request per client per hour, rejected ones included: bounds what rejected requests cost us. */
  readonly attempts = new SlidingWindowLimiter(
    intEnv(process.env, 'UPLOAD_ATTEMPTS_PER_IP_PER_HOUR', 120, 1),
  );
  readonly daily = new DailyCaps(
    intEnv(process.env, 'MAX_UPLOADS_PER_DAY', 1000, 1),
    intEnv(process.env, 'MAX_UPLOAD_BYTES_PER_DAY', 1024 * 1024 * 1024, 1),
  );
  readonly gate = new ConcurrencyGate(
    intEnv(process.env, 'MAX_CONCURRENT_UPLOADS', 8, 1),
  );
}
