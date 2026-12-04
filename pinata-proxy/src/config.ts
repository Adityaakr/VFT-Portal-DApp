/** Thrown for an environment value the service must not start with. */
export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A whole number in [min, max] from the environment, or the default when unset or empty. */
export function intEnv(
  env: Env,
  name: string,
  def: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return def;
  if (
    !/^\d+$/.test(raw) ||
    Number(raw) < min ||
    Number(raw) > max ||
    !Number.isSafeInteger(Number(raw))
  ) {
    const range =
      max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `from ${min} to ${max}`;
    throw new ConfigError(
      `${name} must be a whole number ${range}, got "${raw}"`,
    );
  }
  return Number(raw);
}

export function isProduction(env: Env): boolean {
  return env.NODE_ENV === 'production';
}

// No deployment has more proxies than this in front of it; a larger number is a typo.
export const MAX_TRUST_PROXY_HOPS = 5;

/**
 * Number of reverse proxies in front of this service. With the wrong value every client shares the
 * proxy's address (too low) or can forge its own with X-Forwarded-For (too high), so production
 * must state it explicitly; 0 means the service is reached directly.
 */
export function trustProxyHops(env: Env): number {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (raw === undefined || raw === '') {
    if (isProduction(env)) {
      throw new ConfigError(
        'TRUST_PROXY_HOPS must be set when NODE_ENV=production: the number of reverse proxies in ' +
          'front of this service (0 if clients connect directly). Without it the per-IP upload limit ' +
          'cannot identify clients.',
      );
    }
    return 0;
  }
  return intEnv(env, 'TRUST_PROXY_HOPS', 0, 0, MAX_TRUST_PROXY_HOPS);
}

/** The startup line that says how the client address is taken (the per-IP limits depend on it). */
export function describeProxyTrust(hops: number): string {
  if (hops === 0) {
    return 'TRUST_PROXY_HOPS=0: the client is the socket address; X-Forwarded-For is ignored';
  }
  return (
    `TRUST_PROXY_HOPS=${hops}: the client is entry ${hops} from the right of X-Forwarded-For. ` +
    `This must equal the number of proxies that append to that header, and the port must not be ` +
    `reachable around them, or clients choose their own rate-limit bucket`
  );
}

/** Browser origins allowed to upload. The localhost default exists only outside production. */
export function allowedOrigins(env: Env): string[] {
  const def = isProduction(env)
    ? 'https://tokenator.club'
    : 'https://tokenator.club,http://localhost:3000';
  return (env.ALLOWED_ORIGINS?.trim() || def)
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

/** A yes/no switch from the environment; the default when unset or empty. */
export function boolEnv(env: Env, name: string, def: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return def;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new ConfigError(`${name} must be true or false, got "${env[name]}"`);
}

/**
 * Whether an upload without any browser origin (no `Origin`, no `Referer`) is refused. On by
 * default in production, so a page on another site cannot hide its origin; off elsewhere, so curl
 * and local tools keep working.
 */
export function requireOrigin(env: Env): boolean {
  return boolEnv(env, 'REQUIRE_ORIGIN', isProduction(env));
}

/**
 * The Cloudflare Turnstile secret, or undefined when uploads run without the check. Production
 * refuses to start without it: the per-IP limits alone let anyone with a few dozen addresses use
 * up the daily budget, so running unprotected must be an explicit choice
 * (`ALLOW_UPLOADS_WITHOUT_TURNSTILE=true`).
 */
/**
 * Cloudflare's test secrets (always pass, always fail, token already spent) answer hostname
 * example.com for every site: the hostname is not checked with them, and production refuses
 * them, since the always-pass one checks nothing. Same rule as voucher-server/src/turnstile.ts
 * (review 2026-12-04, R-14).
 */
export function isTestSecret(secret: string): boolean {
  return /^[123]x0{31}AA$/.test(secret);
}

export function turnstileSecret(env: Env): string | undefined {
  const secret = env.TURNSTILE_SECRET?.trim() || undefined;
  if (secret && isTestSecret(secret) && isProduction(env)) {
    throw new ConfigError(
      "TURNSTILE_SECRET is one of Cloudflare's test secrets, which check nothing: not in production.",
    );
  }
  if (
    !secret &&
    isProduction(env) &&
    !boolEnv(env, 'ALLOW_UPLOADS_WITHOUT_TURNSTILE', false)
  ) {
    throw new ConfigError(
      'TURNSTILE_SECRET must be set when NODE_ENV=production (and NEXT_PUBLIC_TURNSTILE_SITE_KEY ' +
        'in the frontend). To run without the check anyway, set ALLOW_UPLOADS_WITHOUT_TURNSTILE=true.',
    );
  }
  return secret;
}

/**
 * The Turnstile widget action an upload token must carry, or undefined to not check it. Unset by
 * default: the frontend's widget sets no action today (review 2026-12-04, R-14).
 */
export function turnstileAction(env: Env): string | undefined {
  return env.TURNSTILE_ACTION?.trim() || undefined;
}

/** Time in which the whole upload body must arrive (default 20 s: 5 MiB at about 2 Mbit/s). */
export function uploadBodyTimeoutMs(env: Env): number {
  return intEnv(env, 'UPLOAD_BODY_TIMEOUT_MS', 20_000, 1000, 600_000);
}
