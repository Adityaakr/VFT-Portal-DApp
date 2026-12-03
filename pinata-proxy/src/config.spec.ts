import { allowedOrigins, ConfigError, intEnv, trustProxyHops } from './config';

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
    for (const bad of ['true', '-1', '1.5', 'one'])
      expect(() => trustProxyHops({ TRUST_PROXY_HOPS: bad })).toThrow(
        ConfigError,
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
  });
});
