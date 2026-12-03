import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import PinataClient from '@pinata/sdk';
import { createHash } from 'crypto';
import { RateLimiter } from 'limiter';
import { Readable } from 'stream';

export const MAX_429_RETRIES = 3;
export const RETRY_DELAY_MS = 5000;

/** The pin name: the content's sha256. The client's file name never reaches Pinata or the logs. */
export function contentName(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

@Injectable()
export class PinataService {
  private logger = new Logger(PinataService.name);
  private readonly pinata: PinataClient;
  private limiter: RateLimiter;
  // Replaced in tests so a retry does not really wait.
  sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  constructor(private configService: ConfigService) {
    const apiKey = this.configService.getOrThrow<string>('PINATA_API_KEY');
    const secretKey = this.configService.getOrThrow<string>(
      'PINATA_SECRET_API_KEY',
    );
    this.limiter = new RateLimiter({
      tokensPerInterval: 150,
      interval: 'minute',
    });
    this.pinata = new PinataClient(apiKey, secretKey);
  }

  async uploadFile(content: Buffer, retries = 0): Promise<string> {
    const fileName = contentName(content);
    try {
      await this.limiter.removeTokens(1);
      this.logger.log(`uploading file ${fileName} to IPFS`);
      // A stream can be read once, so every attempt gets a fresh one over the same bytes.
      const pinataInfo = await this.pinata.pinFileToIPFS(
        Readable.from(content),
        {
          pinataMetadata: {
            name: fileName,
          },
          pinataOptions: { cidVersion: 0 },
        },
      );
      this.logger.log(`file ${fileName} uploaded to IPFS`);
      return pinataInfo.IpfsHash;
    } catch (e) {
      if (String(e?.message).includes('429') && retries < MAX_429_RETRIES) {
        // 5 s, 10 s, 15 s: short enough to stay inside the request's socket timeout.
        await this.sleep(RETRY_DELAY_MS * (retries + 1));
        return this.uploadFile(content, retries + 1);
      }
      // Any other failure must surface; returning undefined would answer 200 with no hash.
      throw e;
    }
  }
}
