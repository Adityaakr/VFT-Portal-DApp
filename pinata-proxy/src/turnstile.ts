import { Injectable, Logger } from '@nestjs/common';
import * as https from 'https';
import { turnstileSecret } from './config';

export const TURNSTILE_VERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_TIMEOUT_MS = 5000;
// A Turnstile token is at most 2048 characters.
export const TURNSTILE_TOKEN_MAX = 2048;

export type TurnstileOutcome = 'ok' | 'invalid' | 'unavailable';
export type PostForm = (
  url: string,
  form: Record<string, string>,
  timeoutMs: number,
) => Promise<any>;

/** POSTs a urlencoded form and parses the JSON answer (at most 64 KiB, within `timeoutMs`). */
export const postForm: PostForm = (url, form, timeoutMs) =>
  new Promise((resolve, reject) => {
    const body = new URLSearchParams(form).toString();
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 64 * 1024)
            return req.destroy(new Error('siteverify answer too large'));
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(
              new Error(
                `siteverify answered HTTP ${res.statusCode} without JSON`,
              ),
            );
          }
        });
        res.on('error', reject);
      },
    );
    // Wall-clock deadline for the whole exchange, not just socket inactivity.
    const timer = setTimeout(
      () => req.destroy(new Error('siteverify timed out')),
      timeoutMs,
    );
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end(body);
  });

/** Asks Cloudflare whether the token is good. Network trouble is `unavailable`, never `ok`. */
export async function verifyTurnstile(
  secret: string,
  token: string,
  remoteIp: string | undefined,
  post: PostForm = postForm,
  onError: (message: string) => void = () => undefined,
): Promise<TurnstileOutcome> {
  const form: Record<string, string> = { secret, response: token };
  if (remoteIp) form.remoteip = remoteIp;
  try {
    const answer = await post(TURNSTILE_VERIFY_URL, form, TURNSTILE_TIMEOUT_MS);
    if (answer?.success === true) return 'ok';
    const codes: string[] = Array.isArray(answer?.['error-codes'])
      ? answer['error-codes']
      : [];
    // A bad secret or a Cloudflare fault is our problem, not the client's.
    if (
      codes.some(
        (c) =>
          c === 'invalid-input-secret' ||
          c === 'missing-input-secret' ||
          c === 'internal-error',
      )
    ) {
      onError(`siteverify refused: ${codes.join(',')}`);
      return 'unavailable';
    }
    return 'invalid';
  } catch (error) {
    onError(`siteverify failed: ${error?.message}`);
    return 'unavailable';
  }
}

@Injectable()
export class TurnstileService {
  private logger = new Logger(TurnstileService.name);
  private readonly secret = turnstileSecret(process.env);

  /**
   * False when TURNSTILE_SECRET is unset (outside production, or with
   * ALLOW_UPLOADS_WITHOUT_TURNSTILE=true): uploads are then accepted without a token.
   */
  get enabled(): boolean {
    return this.secret !== undefined;
  }

  verify(
    token: string,
    remoteIp: string | undefined,
  ): Promise<TurnstileOutcome> {
    return verifyTurnstile(this.secret, token, remoteIp, postForm, (m) =>
      this.logger.error(m),
    );
  }
}
