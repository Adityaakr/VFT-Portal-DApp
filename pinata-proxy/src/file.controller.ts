import {
  BadRequestException,
  Body,
  CallHandler,
  CanActivate,
  Controller,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NestInterceptor,
  PayloadTooLargeException,
  Post,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { Express } from 'express';
import { Observable, throwError } from 'rxjs';
import { catchError, finalize } from 'rxjs/operators';
import { clientKey } from './client-key';
import { OriginPolicy } from './origin';
import { contentName, PinataService } from './pinata.service';
import { TurnstileService, TURNSTILE_TOKEN_MAX } from './turnstile';
import { DailyVerdict, UploadLimits } from './upload-limits';

// Server-side mirrors of the create form's checks: the browser limits are advisory only.
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_FILES = 1;
export const ALLOWED_MIME = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
];
// Multipart shape: one file plus the optional `turnstileToken` text field, nothing else.
export const MAX_FIELDS = 2;
export const MAX_FIELD_BYTES = 4096;
export const MAX_FIELD_NAME_BYTES = 100;
export const MAX_HEADER_PAIRS = 20;

/** Every rejection added by the limits carries a stable `code` next to Nest's usual fields. */
export function reject(
  status: HttpStatus,
  code: string,
  message: string,
): HttpException {
  return new HttpException({ statusCode: status, code, message }, status);
}

/**
 * Identifies the real image type from its first bytes. The client's Content-Type is not trusted:
 * an HTML or SVG file labelled image/png would otherwise be pinned and served from our gateway.
 */
export function sniffImage(buf: Buffer): string | undefined {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png';
  if (
    buf.length >= 6 &&
    ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))
  )
    return 'image/gif';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  return undefined;
}

/** Throws the answer for a daily-budget refusal; returns for `ok`. */
export function dailyRefusal(verdict: DailyVerdict): void {
  if (verdict === 'hard') {
    throw reject(
      HttpStatus.SERVICE_UNAVAILABLE,
      'DAILY_CAP_REACHED',
      'the daily upload limit of this service is reached, try again tomorrow',
    );
  }
  if (verdict === 'client') {
    // The shared budget is used up: only clients that uploaded little today still get a share.
    throw reject(
      HttpStatus.TOO_MANY_REQUESTS,
      'DAILY_CLIENT_LIMIT',
      'uploads from your network are limited for today, try again tomorrow',
    );
  }
}

/**
 * Cheap checks that run as a guard, i.e. before multer buffers the upload. First the browser
 * origin (see `originAllowed`), then the client's `clientKey` bucket of `req.ip` (which honours
 * the `trust proxy` setting in main.ts). Only the attempt is recorded here; an upload counts
 * against the per-IP limit and the daily caps in the controller, once it has been accepted.
 */
@Injectable()
export class UploadRateGuard implements CanActivate {
  constructor(
    private readonly limits: UploadLimits,
    private readonly origins: OriginPolicy,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx
      .switchToHttp()
      .getRequest<{ ip?: string; headers?: Record<string, any> }>();
    if (!this.origins.allows(req.headers)) {
      throw reject(
        HttpStatus.FORBIDDEN,
        'ORIGIN_NOT_ALLOWED',
        'uploads are accepted from the Tokenator website only',
      );
    }
    const key = clientKey(req.ip);
    if (
      !this.limits.attempts.tryRecord(key) ||
      !this.limits.accepted.hasRoom(key)
    ) {
      throw reject(
        HttpStatus.TOO_MANY_REQUESTS,
        'RATE_LIMITED',
        'too many uploads, try again later',
      );
    }
    dailyRefusal(this.limits.daily.check(key));
    return true;
  }
}

/** Turns a multer error Nest does not map (multer 2.x codes, aborted requests) into a 4xx. */
export function multerToHttp(error: any): any {
  if (error instanceof HttpException) return error;
  if (error?.code === 'LIMIT_FILE_SIZE')
    return new PayloadTooLargeException(error.message);
  if (error?.name === 'MulterError' || error?.message === 'Request aborted') {
    return new BadRequestException(error.message);
  }
  return error;
}

// Attempts charged to a client whose body did not arrive in time: with the default 120 attempts
// per hour a client can stall at most a handful of uploads per hour.
export const SLOW_BODY_PENALTY = 20;

type BodyRequest = {
  complete?: boolean;
  readableEnded?: boolean;
  once: (event: string, cb: () => void) => unknown;
  removeListener: (event: string, cb: () => void) => unknown;
  destroy: (error?: Error) => unknown;
};

/**
 * Drops the connection unless the request body has fully arrived within `ms` (a client that sends
 * a few bytes and stalls would otherwise hold an upload slot until the server's request timeout).
 * Calls `onExpire` first. Returns a function that disarms the deadline.
 */
export function armBodyDeadline(
  req: BodyRequest,
  ms: number,
  onExpire: () => void,
): () => void {
  if (req.complete || req.readableEnded) return () => undefined;
  let timer: NodeJS.Timeout | undefined;
  const disarm = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    req.removeListener('end', disarm);
    req.removeListener('close', disarm);
  };
  timer = setTimeout(() => {
    const arrived = req.complete || req.readableEnded;
    disarm();
    if (arrived) return;
    onExpire();
    req.destroy(new Error('upload body timeout'));
  }, ms);
  timer.unref?.();
  req.once('end', disarm);
  req.once('close', disarm);
  return disarm;
}

/**
 * Caps the uploads in flight, per client bucket and in total, and bounds how long a body may take.
 * Listed before the multer interceptor, so the slots are taken before any body is buffered and are
 * released when the request ends, however it ends.
 */
@Injectable()
export class UploadGateInterceptor implements NestInterceptor {
  private logger = new Logger(UploadGateInterceptor.name);

  constructor(private readonly limits: UploadLimits) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Partial<BodyRequest> & { ip?: string }>();
    const key = clientKey(req?.ip);
    const releaseClient = this.limits.perClientGate.tryEnter(key);
    if (!releaseClient) {
      throw reject(
        HttpStatus.TOO_MANY_REQUESTS,
        'PARALLEL_LIMIT',
        'too many uploads from your network at the same time, try again shortly',
      );
    }
    const releaseGlobal = this.limits.gate.tryEnter();
    if (!releaseGlobal) {
      releaseClient();
      throw reject(
        HttpStatus.SERVICE_UNAVAILABLE,
        'BUSY',
        'too many uploads in progress, try again shortly',
      );
    }
    let disarm: () => void = () => undefined;
    const release = () => {
      disarm();
      releaseGlobal();
      releaseClient();
    };
    if (typeof req?.once === 'function' && typeof req.destroy === 'function') {
      disarm = armBodyDeadline(
        req as BodyRequest,
        this.limits.bodyTimeoutMs,
        () => {
          this.limits.attempts.penalize(key, SLOW_BODY_PENALTY);
          this.logger.warn(
            `upload body from ${key} not complete after ${this.limits.bodyTimeoutMs} ms, dropped`,
          );
          release();
        },
      );
    }
    // A client that disconnects mid-body may never complete the stream below.
    http
      .getResponse<{ once?: (e: string, cb: () => void) => void }>()
      ?.once?.('close', release);
    return next.handle().pipe(
      catchError((error) => throwError(() => multerToHttp(error))),
      finalize(release),
    );
  }
}

export type Result = {
  fileName: string;
  ipfsHash?: string;
  error?: string;
};

@Controller('files')
export class FileController {
  private logger = new Logger(FileController.name);

  constructor(
    private readonly pinataService: PinataService,
    private readonly limits: UploadLimits,
    private readonly turnstile: TurnstileService,
  ) {}

  @Post('upload')
  @UseGuards(UploadRateGuard)
  @UseInterceptors(
    UploadGateInterceptor,
    AnyFilesInterceptor({
      limits: {
        fileSize: MAX_FILE_BYTES,
        files: MAX_FILES,
        fields: MAX_FIELDS,
        parts: MAX_FILES + MAX_FIELDS,
        fieldSize: MAX_FIELD_BYTES,
        fieldNameSize: MAX_FIELD_NAME_BYTES,
        headerPairs: MAX_HEADER_PAIRS,
      },
      fileFilter: (_req, file, cb) =>
        ALLOWED_MIME.includes(file.mimetype)
          ? cb(null, true)
          : cb(
              new BadRequestException('only jpeg, png, webp or gif images'),
              false,
            ),
    }),
  )
  async upload(
    @UploadedFiles() files: Express.Multer.File[],
    @Body() body: { turnstileToken?: unknown },
    @Req() req: { ip?: string },
  ): Promise<Result[]> {
    const ip = req.ip || 'unknown';
    const key = clientKey(req.ip);
    if (!files?.length) {
      throw new BadRequestException('no file');
    }
    for (const file of files) {
      if (!file.size || !file.buffer?.length)
        throw new BadRequestException('empty file');
      if (sniffImage(file.buffer) === undefined) {
        throw new BadRequestException('only jpeg, png, webp or gif images');
      }
    }
    if (this.turnstile.enabled) {
      const token = body?.turnstileToken;
      if (
        typeof token !== 'string' ||
        !token ||
        token.length > TURNSTILE_TOKEN_MAX
      ) {
        throw reject(
          HttpStatus.FORBIDDEN,
          'TURNSTILE_REQUIRED',
          'verification required: turnstileToken is missing',
        );
      }
      const outcome = await this.turnstile.verify(token, req.ip);
      if (outcome === 'unavailable') {
        throw reject(
          HttpStatus.SERVICE_UNAVAILABLE,
          'TURNSTILE_UNAVAILABLE',
          'verification is unavailable, try again shortly',
        );
      }
      if (outcome !== 'ok') {
        throw reject(
          HttpStatus.FORBIDDEN,
          'TURNSTILE_INVALID',
          'verification failed, reload the page and try again',
        );
      }
    }
    // The upload is now accepted, and only now does it count. No await between the three steps,
    // so concurrent requests cannot pass the same free slot.
    const bytes = files.reduce((sum, f) => sum + f.buffer.length, 0);
    const reservedAt = Date.now();
    if (!this.limits.accepted.hasRoom(key, reservedAt)) {
      throw reject(
        HttpStatus.TOO_MANY_REQUESTS,
        'RATE_LIMITED',
        'too many uploads, try again later',
      );
    }
    dailyRefusal(this.limits.daily.tryReserve(key, bytes, reservedAt));
    this.limits.accepted.tryRecord(key, reservedAt);
    // The pin name is the content hash: the client's file name is neither logged nor forwarded.
    const names = files.map((file) => contentName(file.buffer));
    // Every upload is logged with its source so a takedown request can be traced.
    this.logger.log(
      `upload from ${ip} (${key}): ${files
        .map(
          (f, i) => `${names[i]} ${sniffImage(f.buffer)} ${f.buffer.length}B`,
        )
        .join(', ')}`,
    );
    try {
      const results = await Promise.all(
        files.map((file) => this.pinataService.uploadFile(file.buffer)),
      );
      return results.map((response, index) => {
        return {
          fileName: names[index],
          ipfsHash: response,
        };
      });
    } catch (error) {
      // Nothing was stored, so the daily budget gets the reservation back (the per-IP count stays).
      this.limits.daily.refund(key, bytes, reservedAt);
      // Message only: the SDK's error object can carry the API keys in `config.headers`.
      this.logger.error(
        `failed to upload ${names.join(', ')}: ${error?.message}`,
      );
      throw new BadRequestException('failed to upload files');
    }
  }
}
