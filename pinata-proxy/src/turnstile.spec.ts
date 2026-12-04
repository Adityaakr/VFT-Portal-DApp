import {
  TURNSTILE_VERIFY_URL,
  turnstileExpectation,
  verifyTurnstile,
} from './turnstile';

// The site the widget runs on (ALLOWED_ORIGINS), as siteverify reports it.
const SITE = { hostnames: ['tokenator.club'] };

describe('verifyTurnstile', () => {
  it('sends secret, token and remoteip and accepts only success', async () => {
    const post = jest.fn(async () => ({
      success: true,
      hostname: 'tokenator.club',
    }));
    await expect(
      verifyTurnstile('sec', 'tok', '203.0.113.7', SITE, post),
    ).resolves.toBe('ok');
    expect(post).toHaveBeenCalledWith(
      TURNSTILE_VERIFY_URL,
      { secret: 'sec', response: 'tok', remoteip: '203.0.113.7' },
      expect.any(Number),
    );
  });

  it('reports a refused token as invalid', async () => {
    const post = async () => ({
      success: false,
      'error-codes': ['invalid-input-response'],
    });
    await expect(
      verifyTurnstile('sec', 'tok', undefined, SITE, post),
    ).resolves.toBe('invalid');
  });

  it('R-14: refuses a token solved on another hostname, or with no hostname', async () => {
    const errors: string[] = [];
    const answer = (a: object) => async () => ({ success: true, ...a });
    for (const a of [
      {},
      { hostname: '' },
      { hostname: 'evil.example' },
      { hostname: 'tokenator.club.evil.example' },
      { hostname: 42 },
    ]) {
      await expect(
        verifyTurnstile('sec', 'tok', undefined, SITE, answer(a), (m) =>
          errors.push(m),
        ),
      ).resolves.toBe('invalid');
    }
    expect(errors.join('\n')).toContain('evil.example');
    await expect(
      verifyTurnstile(
        'sec',
        'tok',
        undefined,
        SITE,
        answer({ hostname: 'TOKENATOR.club' }),
      ),
    ).resolves.toBe('ok');
    // No allowed hostname at all: nothing is accepted.
    await expect(
      verifyTurnstile(
        'sec',
        'tok',
        undefined,
        { hostnames: [] },
        answer({ hostname: 'tokenator.club' }),
      ),
    ).resolves.toBe('invalid');
  });

  it('R-14: Cloudflare test secrets skip the hostname check', async () => {
    const example = async () => ({ success: true, hostname: 'example.com' });
    await expect(
      verifyTurnstile(
        '1x0000000000000000000000000000000AA',
        'tok',
        undefined,
        SITE,
        example,
      ),
    ).resolves.toBe('ok');
    await expect(
      verifyTurnstile('sec', 'tok', undefined, SITE, example),
    ).resolves.toBe('invalid');
  });

  it('R-14: requires the configured action, and only when one is configured', async () => {
    const answer = (action?: string) => async () => ({
      success: true,
      hostname: 'tokenator.club',
      ...(action === undefined ? {} : { action }),
    });
    const upload = { ...SITE, action: 'upload' };
    await expect(
      verifyTurnstile('sec', 'tok', undefined, upload, answer('upload')),
    ).resolves.toBe('ok');
    for (const other of [undefined, '', 'voucher'])
      await expect(
        verifyTurnstile('sec', 'tok', undefined, upload, answer(other)),
      ).resolves.toBe('invalid');
    // Without TURNSTILE_ACTION the widget's action (none today) is not checked.
    await expect(
      verifyTurnstile('sec', 'tok', undefined, SITE, answer('voucher')),
    ).resolves.toBe('ok');
  });

  it('R-14: takes the hostnames from ALLOWED_ORIGINS and the action from TURNSTILE_ACTION', () => {
    expect(
      turnstileExpectation({
        ALLOWED_ORIGINS:
          'https://tokenator.club, https://www.tokenator.club/,http://localhost:3000,not a url',
      }),
    ).toEqual({
      hostnames: ['tokenator.club', 'www.tokenator.club', 'localhost'],
      action: undefined,
    });
    expect(
      turnstileExpectation({
        NODE_ENV: 'production',
        TURNSTILE_ACTION: ' upload ',
      }),
    ).toEqual({ hostnames: ['tokenator.club'], action: 'upload' });
  });

  it('fails closed, without leaking the secret, when Cloudflare cannot answer', async () => {
    const errors: string[] = [];
    const timeout = async () => {
      throw new Error('siteverify timed out');
    };
    await expect(
      verifyTurnstile('sec', 'tok', undefined, SITE, timeout, (m) =>
        errors.push(m),
      ),
    ).resolves.toBe('unavailable');
    const badSecret = async () => ({
      success: false,
      'error-codes': ['invalid-input-secret'],
    });
    await expect(
      verifyTurnstile('sec', 'tok', undefined, SITE, badSecret, (m) =>
        errors.push(m),
      ),
    ).resolves.toBe('unavailable');
    expect(errors).toHaveLength(2);
    for (const e of errors) expect(e).not.toMatch(/\bsec\b/);
  });
});
