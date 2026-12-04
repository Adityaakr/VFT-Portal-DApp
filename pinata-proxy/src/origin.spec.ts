import { requireOrigin } from './config';
import { originAllowed, requestOrigin } from './origin';

describe('requestOrigin', () => {
  it('takes Origin, else the origin of Referer', () => {
    expect(requestOrigin({ origin: 'https://Tokenator.club' })).toBe(
      'https://tokenator.club',
    );
    expect(
      requestOrigin({ referer: 'https://tokenator.club/create?a=1' }),
    ).toBe('https://tokenator.club');
    expect(
      requestOrigin({
        origin: 'https://a.example',
        referer: 'https://tokenator.club/',
      }),
    ).toBe('https://a.example');
    expect(requestOrigin({ referer: '::' })).toBe('invalid');
    expect(requestOrigin({})).toBeUndefined();
    expect(requestOrigin(undefined)).toBeUndefined();
  });
});

describe('originAllowed', () => {
  const allowed = ['https://tokenator.club', 'http://localhost:3000/'];
  it('matches whole origins only', () => {
    expect(
      originAllowed({ origin: 'https://tokenator.club' }, allowed, true),
    ).toBe(true);
    expect(
      originAllowed({ origin: 'http://localhost:3000' }, allowed, true),
    ).toBe(true);
    expect(
      originAllowed({ origin: 'http://localhost:3001' }, allowed, true),
    ).toBe(false);
    expect(
      originAllowed({ origin: 'http://tokenator.club' }, allowed, true),
    ).toBe(false);
    expect(
      originAllowed({ origin: 'https://www.tokenator.club' }, allowed, true),
    ).toBe(false);
  });
});

describe('REQUIRE_ORIGIN', () => {
  it('defaults to on in production only and refuses junk', () => {
    expect(requireOrigin({ NODE_ENV: 'production' })).toBe(true);
    expect(requireOrigin({})).toBe(false);
    expect(
      requireOrigin({ NODE_ENV: 'production', REQUIRE_ORIGIN: 'false' }),
    ).toBe(false);
    expect(requireOrigin({ REQUIRE_ORIGIN: '1' })).toBe(true);
    expect(() => requireOrigin({ REQUIRE_ORIGIN: 'yes' })).toThrow(
      /REQUIRE_ORIGIN must be true or false/,
    );
  });
});
