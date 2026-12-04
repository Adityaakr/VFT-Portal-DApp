import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { RateLimiter } from 'limiter';

export const PINATA_PIN_FILE_URL =
  'https://api.pinata.cloud/pinning/pinFileToIPFS';
export const MAX_429_RETRIES = 3;
export const RETRY_DELAY_MS = 5000;
// Wall-clock deadline for one pin request (upload of at most 5 MiB plus the answer). Four tries
// and the 5+10+15 s waits stay under the 120 s idle-socket timeout of main.ts.
export const PINATA_TIMEOUT_MS = 20_000;
// Pinata answers a few hundred bytes; anything far larger is not an answer we want to buffer.
export const MAX_ANSWER_BYTES = 64 * 1024;
// A CID as Pinata returns it (CIDv0 `Qm…`, or CIDv1 base32/base58): letters and digits only.
const CID = /^[A-Za-z0-9]{10,128}$/;

/** The pin name: the content's sha256. The client's file name never reaches Pinata or the logs. */
export function contentName(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** A failed pin. `status` is Pinata's HTTP status when it answered at all. */
export class PinataError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PinataError';
  }
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: FormData;
    signal: AbortSignal;
  },
) => Promise<Response>;

/** Reads at most `max` bytes of the body; a larger body is cancelled and rejected. */
export async function readBounded(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new PinataError(`answer larger than ${max} bytes`, res.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Pins files on Pinata with one plain HTTPS request (no SDK: the old `@pinata/sdk` pulled in
 * vulnerable axios and form-data versions and hid the HTTP status of a 429).
 */
@Injectable()
export class PinataService {
  private logger = new Logger(PinataService.name);
  private readonly apiKey: string;
  private readonly secretKey: string;
  private limiter: RateLimiter;
  // Replaced in tests so a retry does not really wait and no request leaves the process.
  sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  fetch: FetchLike = (url, init) => globalThis.fetch(url, init);

  constructor(private configService: ConfigService) {
    this.apiKey = this.configService.getOrThrow<string>('PINATA_API_KEY');
    this.secretKey = this.configService.getOrThrow<string>(
      'PINATA_SECRET_API_KEY',
    );
    this.limiter = new RateLimiter({
      tokensPerInterval: 150,
      interval: 'minute',
    });
  }

  /** Never lets a credential into a message that may be logged or thrown. */
  private redact(text: string): string {
    let out = text;
    for (const secret of [this.apiKey, this.secretKey]) {
      if (secret && secret.length >= 4)
        out = out.split(secret).join('[redacted]');
    }
    // One short line: no control characters from a remote answer in our logs.
    return out.replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').slice(0, 200);
  }

  private async pinOnce(content: Buffer, fileName: string): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(content)]), fileName);
    form.append('pinataMetadata', JSON.stringify({ name: fileName }));
    form.append('pinataOptions', JSON.stringify({ cidVersion: 0 }));
    let res: Response;
    try {
      res = await this.fetch(PINATA_PIN_FILE_URL, {
        method: 'POST',
        headers: {
          pinata_api_key: this.apiKey,
          pinata_secret_api_key: this.secretKey,
        },
        body: form,
        signal: AbortSignal.timeout(PINATA_TIMEOUT_MS),
      });
    } catch (e) {
      // Network failure or timeout: the name and message only (the cause may hold the request).
      throw new PinataError(
        this.redact(
          `request failed: ${e?.name ?? 'Error'} ${e?.message ?? ''}`,
        ),
      );
    }
    const text = await readBounded(res, MAX_ANSWER_BYTES);
    if (!res.ok) {
      throw new PinataError(
        this.redact(`Pinata answered HTTP ${res.status}: ${text}`),
        res.status,
      );
    }
    let hash: unknown;
    try {
      hash = JSON.parse(text)?.IpfsHash;
    } catch {
      throw new PinataError('Pinata answered without JSON', res.status);
    }
    if (typeof hash !== 'string' || !CID.test(hash)) {
      throw new PinataError('Pinata answered without an IpfsHash', res.status);
    }
    return hash;
  }

  async uploadFile(content: Buffer, retries = 0): Promise<string> {
    const fileName = contentName(content);
    try {
      await this.limiter.removeTokens(1);
      this.logger.log(`uploading file ${fileName} to IPFS`);
      const hash = await this.pinOnce(content, fileName);
      this.logger.log(`file ${fileName} uploaded to IPFS`);
      return hash;
    } catch (e) {
      if (
        e instanceof PinataError &&
        e.status === 429 &&
        retries < MAX_429_RETRIES
      ) {
        // 5 s, 10 s, 15 s: short enough to stay inside the request's socket timeout.
        await this.sleep(RETRY_DELAY_MS * (retries + 1));
        return this.uploadFile(content, retries + 1);
      }
      // Any other failure must surface; returning undefined would answer 200 with no hash.
      throw e;
    }
  }
}
