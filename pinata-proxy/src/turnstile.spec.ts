import { TURNSTILE_VERIFY_URL, verifyTurnstile } from './turnstile';

describe('verifyTurnstile', () => {
  it('sends secret, token and remoteip and accepts only success', async () => {
    const post = jest.fn(async () => ({ success: true }));
    await expect(
      verifyTurnstile('sec', 'tok', '203.0.113.7', post),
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
    await expect(verifyTurnstile('sec', 'tok', undefined, post)).resolves.toBe(
      'invalid',
    );
  });

  it('fails closed, without leaking the secret, when Cloudflare cannot answer', async () => {
    const errors: string[] = [];
    const timeout = async () => {
      throw new Error('siteverify timed out');
    };
    await expect(
      verifyTurnstile('sec', 'tok', undefined, timeout, (m) => errors.push(m)),
    ).resolves.toBe('unavailable');
    const badSecret = async () => ({
      success: false,
      'error-codes': ['invalid-input-secret'],
    });
    await expect(
      verifyTurnstile('sec', 'tok', undefined, badSecret, (m) =>
        errors.push(m),
      ),
    ).resolves.toBe('unavailable');
    expect(errors).toHaveLength(2);
    for (const e of errors) expect(e).not.toMatch(/\bsec\b/);
  });
});
