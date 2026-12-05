import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { ConfigError } from './config';

/**
 * Returning-client cookie (re-check 2026-12-04, RCE-06). An accepted upload without a valid cookie
 * gets one; from 24 hours after it was issued, an upload that carries it may use the part of the
 * daily budget kept for returning clients and is not held to its network's share. So whoever uses
 * up the budget with fresh addresses and fresh Turnstile tokens cannot also take the reserve: that
 * would need cookies earned by accepted uploads on an earlier day.
 *
 * The value is `v1.<issued ms, base 36>.<16 random hex>.<HMAC-SHA256, base64url>`. It names no
 * one and holds nothing but its issue time. A cookie is never re-issued while it is valid, so its
 * age cannot be reset.
 */
export const RETURNING_COOKIE = 'tku';
/** Age from which a cookie counts as a returning client's. */
export const RETURNING_MIN_AGE_MS = 24 * 3600_000;
/** Age past which a cookie is ignored (and a new one is issued on the next accepted upload). */
export const RETURNING_MAX_AGE_MS = 30 * 24 * 3600_000;
/** Shortest UPLOAD_COOKIE_SECRET accepted. */
export const MIN_COOKIE_SECRET_LENGTH = 32;

export type ReturningCookie = { id: string; issuedAt: number };

/** The cookie's value from a `Cookie` request header, if present. */
export function cookieValue(
  header: string | string[] | undefined,
  name = RETURNING_COOKIE,
): string | undefined {
  const text = Array.isArray(header) ? header.join('; ') : header;
  if (!text || text.length > 8192) return undefined;
  for (const part of text.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name)
      return part.slice(eq + 1).trim();
  }
  return undefined;
}

/**
 * The secret that signs the cookie: UPLOAD_COOKIE_SECRET, or a random one per process when unset
 * (cookies then lapse at every restart, so the reserve serves only clients who uploaded since).
 */
export function cookieSecret(env: Record<string, string | undefined>): {
  secret: Buffer;
  configured: boolean;
} {
  const raw = env.UPLOAD_COOKIE_SECRET?.trim();
  if (!raw) return { secret: randomBytes(32), configured: false };
  if (raw.length < MIN_COOKIE_SECRET_LENGTH) {
    throw new ConfigError(
      `UPLOAD_COOKIE_SECRET must be at least ${MIN_COOKIE_SECRET_LENGTH} characters (for example \`openssl rand -hex 32\`)`,
    );
  }
  return { secret: Buffer.from(raw, 'utf8'), configured: true };
}

export class ReturningClients {
  constructor(
    private readonly secret: Buffer,
    private readonly secure: boolean,
  ) {}

  private mac(body: string): string {
    return createHmac('sha256', this.secret).update(body).digest('base64url');
  }

  /** A new cookie value issued at `now`. */
  issue(now = Date.now()): string {
    const body = `v1.${now.toString(36)}.${randomBytes(8).toString('hex')}`;
    return `${body}.${this.mac(body)}`;
  }

  /** The cookie in `header` if it is ours, unaltered and not expired (any age up to 30 days). */
  read(
    header: string | string[] | undefined,
    now = Date.now(),
  ): ReturningCookie | undefined {
    const value = cookieValue(header);
    if (!value || value.length > 128) return undefined;
    const m =
      /^(v1\.([0-9a-z]{1,12})\.([0-9a-f]{16}))\.([A-Za-z0-9_-]{43})$/.exec(
        value,
      );
    if (!m) return undefined;
    const want = Buffer.from(this.mac(m[1]));
    const have = Buffer.from(m[4]);
    if (want.length !== have.length || !timingSafeEqual(want, have))
      return undefined;
    const issuedAt = parseInt(m[2], 36);
    // A minute of clock skew between replicas aside, a cookie from the future is not ours.
    if (!(issuedAt <= now + 60_000) || now - issuedAt > RETURNING_MAX_AGE_MS)
      return undefined;
    return { id: m[3], issuedAt };
  }

  /** The id of a cookie old enough to use the returning-client reserve, else undefined. */
  returningId(
    header: string | string[] | undefined,
    now = Date.now(),
  ): string | undefined {
    const cookie = this.read(header, now);
    return cookie && now - cookie.issuedAt >= RETURNING_MIN_AGE_MS
      ? cookie.id
      : undefined;
  }

  /**
   * The Set-Cookie header for `value`. The upload is a cross-site request from the frontend, so
   * production sends `SameSite=None; Secure`; elsewhere (plain http on localhost) `SameSite=Lax`.
   */
  setCookie(value: string): string {
    const attrs = [
      `${RETURNING_COOKIE}=${value}`,
      `Max-Age=${Math.floor(RETURNING_MAX_AGE_MS / 1000)}`,
      'Path=/files',
      'HttpOnly',
    ];
    attrs.push(this.secure ? 'Secure; SameSite=None' : 'SameSite=Lax');
    return attrs.join('; ');
  }
}
