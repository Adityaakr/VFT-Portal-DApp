import { Injectable, Logger } from '@nestjs/common';
import * as https from 'https';
import {
  allowedOrigins,
  isTestSecret,
  turnstileAction,
  turnstileSecret,
} from './config';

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

/**
 * What a good siteverify answer must also say: the widget ran on one of our sites (`hostname`),
 * and, when TURNSTILE_ACTION is set, for that action. `success` alone only says the token was
 * solved for our site key, on whatever page shows it (review 2026-12-04, R-14).
 */
export type TurnstileExpectation = { hostnames: string[]; action?: string };

/** The hostnames of ALLOWED_ORIGINS and the optional TURNSTILE_ACTION. */
export function turnstileExpectation(
  env: Record<string, string | undefined>,
): TurnstileExpectation {
  const hostnames: string[] = [];
  for (const origin of allowedOrigins(env)) {
    try {
      hostnames.push(new URL(origin).hostname.toLowerCase());
    } catch {
      // Not a URL: matches no hostname.
    }
  }
  return { hostnames, action: turnstileAction(env) };
}

/** Asks Cloudflare whether the token is good. Network trouble is `unavailable`, never `ok`. */
export async function verifyTurnstile(
  secret: string,
  token: string,
  remoteIp: string | undefined,
  expected: TurnstileExpectation,
  post: PostForm = postForm,
  onError: (message: string) => void = () => undefined,
): Promise<TurnstileOutcome> {
  const form: Record<string, string> = { secret, response: token };
  if (remoteIp) form.remoteip = remoteIp;
  try {
    const answer = await post(TURNSTILE_VERIFY_URL, form, TURNSTILE_TIMEOUT_MS);
    if (answer?.success === true) {
      // Fails closed: no hostname, or one we do not serve, is a refusal.
      const hostname =
        typeof answer.hostname === 'string'
          ? answer.hostname.toLowerCase()
          : '';
      if (
        !isTestSecret(secret) &&
        (!hostname || !expected.hostnames.includes(hostname))
      ) {
        onError(
          `siteverify token solved on hostname "${String(answer.hostname ?? '').slice(0, 100)}", ` +
            `not one of ALLOWED_ORIGINS`,
        );
        return 'invalid';
      }
      if (expected.action !== undefined && answer.action !== expected.action)
        return 'invalid';
      return 'ok';
    }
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
  private readonly expected = turnstileExpectation(process.env);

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
    return verifyTurnstile(
      this.secret,
      token,
      remoteIp,
      this.expected,
      postForm,
      (m) => this.logger.error(m),
    );
  }
}
