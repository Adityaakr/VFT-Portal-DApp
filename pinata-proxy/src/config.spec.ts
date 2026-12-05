import {
  allowedOrigins,
  ConfigError,
  deployEnv,
  describeProxyTrust,
  intEnv,
  isProduction,
  MAX_TRUST_PROXY_HOPS,
  trustProxyHops,
  turnstileSecret,
} from './config';

describe('trustProxyHops', () => {
  it('is mandatory in production', () => {
    expect(() => trustProxyHops({ NODE_ENV: 'production' })).toThrow(
      ConfigError,
    );
    expect(() =>
      trustProxyHops({ NODE_ENV: 'production', TRUST_PROXY_HOPS: ' ' }),
    ).toThrow(/TRUST_PROXY_HOPS must be set/);
    expect(
      trustProxyHops({ NODE_ENV: 'production', TRUST_PROXY_HOPS: '0' }),
    ).toBe(0);
    expect(
      trustProxyHops({ NODE_ENV: 'production', TRUST_PROXY_HOPS: '2' }),
    ).toBe(2);
  });

  it('defaults to 0 elsewhere and refuses junk everywhere', () => {
    expect(trustProxyHops({})).toBe(0);
    for (const bad of ['true', '-1', '1.5', 'one', '6', '99', '1e3'])
      expect(() => trustProxyHops({ TRUST_PROXY_HOPS: bad })).toThrow(
        ConfigError,
      );
  });
});

describe('TRUST_PROXY_HOPS bounds and startup line (P4B-14)', () => {
  it('accepts 0 to MAX_TRUST_PROXY_HOPS only', () => {
    expect(MAX_TRUST_PROXY_HOPS).toBe(5);
    expect(trustProxyHops({ TRUST_PROXY_HOPS: '5' })).toBe(5);
    expect(() => trustProxyHops({ TRUST_PROXY_HOPS: '6' })).toThrow(
      /TRUST_PROXY_HOPS must be a whole number from 0 to 5/,
    );
  });

  it('says how the client address is chosen', () => {
    expect(describeProxyTrust(0)).toMatch(/X-Forwarded-For is ignored/);
    expect(describeProxyTrust(1)).toMatch(
      /entry 1 from the right of X-Forwarded-For.*must equal the number of proxies/,
    );
  });
});

describe('allowedOrigins', () => {
  it('drops localhost from the default in production only', () => {
    expect(allowedOrigins({ NODE_ENV: 'production' })).toEqual([
      'https://tokenator.club',
    ]);
    expect(allowedOrigins({})).toContain('http://localhost:3000');
    expect(
      allowedOrigins({
        NODE_ENV: 'production',
        ALLOWED_ORIGINS: 'https://a.example, https://b.example',
      }),
    ).toEqual(['https://a.example', 'https://b.example']);
  });
});

describe('intEnv', () => {
  it('uses the default when unset and enforces the minimum', () => {
    expect(intEnv({}, 'X', 7)).toBe(7);
    expect(intEnv({ X: '3' }, 'X', 7, 1)).toBe(3);
    expect(() => intEnv({ X: '0' }, 'X', 7, 1)).toThrow(ConfigError);
    expect(intEnv({ X: '9' }, 'X', 7, 1, 9)).toBe(9);
    expect(() => intEnv({ X: '10' }, 'X', 7, 1, 9)).toThrow(ConfigError);
  });
});

describe('turnstileSecret (M-25)', () => {
  it('is mandatory in production, with no opt-out (RCE-06)', () => {
    expect(() => turnstileSecret({ NODE_ENV: 'production' })).toThrow(
      /TURNSTILE_SECRET must be set in production/,
    );
    expect(() => turnstileSecret({ DEPLOY_ENV: 'production' })).toThrow(
      /TURNSTILE_SECRET must be set in production/,
    );
    expect(() =>
      turnstileSecret({ NODE_ENV: 'production', TURNSTILE_SECRET: '  ' }),
    ).toThrow(ConfigError);
    expect(
      turnstileSecret({ NODE_ENV: 'production', TURNSTILE_SECRET: ' s3cret ' }),
    ).toBe('s3cret');
    // R-14: Cloudflare's test secrets check nothing; only outside production.
    expect(() =>
      turnstileSecret({
        NODE_ENV: 'production',
        TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',
      }),
    ).toThrow(/test secrets/);
    expect(
      turnstileSecret({
        TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',
      }),
    ).toBe('1x0000000000000000000000000000000AA');
    // Re-check 2026-12-04, RCE-06: the opt-out made the daily budgets free to use up; it was
    // accepted in production, and is refused now, with or without a secret.
    expect(() =>
      turnstileSecret({
        NODE_ENV: 'production',
        ALLOW_UPLOADS_WITHOUT_TURNSTILE: 'true',
      }),
    ).toThrow(/ALLOW_UPLOADS_WITHOUT_TURNSTILE is not accepted in production/);
    expect(() =>
      turnstileSecret({
        DEPLOY_ENV: 'production',
        TURNSTILE_SECRET: 's3cret',
        ALLOW_UPLOADS_WITHOUT_TURNSTILE: '1',
      }),
    ).toThrow(ConfigError);
    expect(
      turnstileSecret({
        DEPLOY_ENV: 'development',
        ALLOW_UPLOADS_WITHOUT_TURNSTILE: 'true',
      }),
    ).toBeUndefined();
    expect(() =>
      turnstileSecret({
        NODE_ENV: 'production',
        ALLOW_UPLOADS_WITHOUT_TURNSTILE: 'yes please',
      }),
    ).toThrow(ConfigError);
    expect(turnstileSecret({})).toBeUndefined();
  });
});

describe('deployEnv (re-check 2026-12-04, RCE-12)', () => {
  it('must be stated: production or development, nothing else', () => {
    expect(() => deployEnv({})).toThrow(/DEPLOY_ENV must be/);
    expect(() => deployEnv({ NODE_ENV: 'production' })).toThrow(
      /DEPLOY_ENV must be/,
    );
    expect(() => deployEnv({ DEPLOY_ENV: 'prod' })).toThrow(ConfigError);
    expect(deployEnv({ DEPLOY_ENV: 'production' })).toBe('production');
    expect(deployEnv({ DEPLOY_ENV: 'development' })).toBe('development');
  });

  it('is production if either variable says so', () => {
    expect(
      deployEnv({ DEPLOY_ENV: 'development', NODE_ENV: 'production' }),
    ).toBe('production');
    expect(isProduction({ DEPLOY_ENV: 'production' })).toBe(true);
    expect(isProduction({ NODE_ENV: 'production' })).toBe(true);
    expect(isProduction({ DEPLOY_ENV: 'development' })).toBe(false);
    // DEPLOY_ENV=production alone switches every safeguard on, NODE_ENV unset.
    expect(() => trustProxyHops({ DEPLOY_ENV: 'production' })).toThrow(
      /TRUST_PROXY_HOPS must be set in production/,
    );
    expect(allowedOrigins({ DEPLOY_ENV: 'production' })).toEqual([
      'https://tokenator.club',
    ]);
  });
});
