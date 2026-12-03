/** Thrown for an environment value the service must not start with. */
export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A whole number >= min from the environment, or the default when unset or empty. */
export function intEnv(env: Env, name: string, def: number, min = 0): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return def;
  if (
    !/^\d+$/.test(raw) ||
    Number(raw) < min ||
    !Number.isSafeInteger(Number(raw))
  ) {
    throw new ConfigError(
      `${name} must be a whole number >= ${min}, got "${raw}"`,
    );
  }
  return Number(raw);
}

export function isProduction(env: Env): boolean {
  return env.NODE_ENV === 'production';
}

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
  return intEnv(env, 'TRUST_PROXY_HOPS', 0);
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
