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
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { Express } from 'express';
import { Observable, throwError } from 'rxjs';
import { catchError, finalize } from 'rxjs/operators';
import { clientKey, readingNetworkKey } from './client-key';
import { inspectImage } from './image-check';
import { reencodeImage, ReencodeError } from './image-reencode';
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
// Largest body a well-formed upload can have: the file, the token field and multipart framing.
export const MAX_BODY_BYTES = MAX_FILE_BYTES + MAX_FIELD_BYTES + 16 * 1024;
// Attempts charged for an upload whose Turnstile token is missing or refused (re-check 2026-12-04,
// RCE-09): with the default 120 attempts an hour a client without solved tokens gets about ten
// tries an hour, not 120.
export const TURNSTILE_FAIL_PENALTY = 10;
// Attempts charged to a client (and its IPv6 /48) whose body failed in the upload parser or the
// image check, or that hung up before its body was complete (G3 review 2026-12-08, RCE-09): such a
// body cost nothing before, so 100 of them in a row were followed by an accepted upload, and small
// bodies sent just under the deadline kept every reading slot busy.
export const FAILED_BODY_PENALTY = 10;

/** Marks a refusal of the uploaded body itself (RCE-09): the upload gate charges it. */
const BODY_FAILED = Symbol('uploadBodyFailed');
export function bodyFailure<E extends HttpException>(e: E): E {
  (e as unknown as Record<symbol, boolean>)[BODY_FAILED] = true;
  return e;
}
export function isBodyFailure(e: unknown): boolean {
  return Boolean(
    e && typeof e === 'object' && (e as Record<symbol, boolean>)[BODY_FAILED],
  );
}
/** Set on the request once multer has parsed the whole body (UploadProcessingInterceptor). */
const BODY_PARSED = Symbol('uploadBodyParsed');

/** Every rejection added by the limits carries a stable `code` next to Nest's usual fields. */
export function reject(
  status: HttpStatus,
  code: string,
  message: string,
): HttpException {
  return new HttpException({ statusCode: status, code, message }, status);
}

// The image check lives in image-check.ts; re-exported for callers of the old name.
export { sniffImage } from './image-check';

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
    const now = Date.now();
    if (!this.origins.allows(req.headers)) {
      throw reject(
        HttpStatus.FORBIDDEN,
        'ORIGIN_NOT_ALLOWED',
        'uploads are accepted from the Tokenator website only',
      );
    }
    const key = clientKey(req.ip);
    if (!this.limits.tryAttempt(key) || !this.limits.accepted.hasRoom(key)) {
      throw reject(
        HttpStatus.TOO_MANY_REQUESTS,
        'RATE_LIMITED',
        'too many uploads, try again later',
      );
    }
    // A returning client's cookie lets it use the reserve of the daily budget (RCE-06).
    const returning = this.limits.returning.returningId(
      req.headers?.cookie,
      now,
    );
    dailyRefusal(this.limits.daily.check(key, now, returning));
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

/** The declared body length, or undefined when absent or malformed. */
function declaredLength(
  headers: Record<string, any> | undefined,
): number | undefined {
  const raw = headers?.['content-length'];
  if (typeof raw !== 'string' || !/^\d{1,12}$/.test(raw)) return undefined;
  return Number(raw);
}

/**
 * The reading phase: caps the bodies being received, per client bucket and in total, and bounds
 * how long each may take (`UploadLimits.bodyDeadline`: 3 s plus 256 KiB/s of its declared length).
 * Listed before the multer interceptor, so the reading slots are taken before any body is buffered;
 * they are released as soon as the body has arrived, or when the request ends however it ends.
 * The upload slots proper are taken after the body, by `UploadProcessingInterceptor` (re-check
 * 2026-12-04, RCE-09: bodies that ended just under one 20 s deadline held every upload slot). A
 * body without Content-Length (chunked) is refused: browsers always send it for a form upload.
 */
@Injectable()
export class UploadGateInterceptor implements NestInterceptor {
  private logger = new Logger(UploadGateInterceptor.name);

  constructor(private readonly limits: UploadLimits) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<
      Partial<BodyRequest> & { ip?: string; headers?: Record<string, any> }
    >();
    const key = clientKey(req?.ip);
    const length = declaredLength(req?.headers);
    if (length === undefined) {
      throw reject(
        HttpStatus.LENGTH_REQUIRED,
        'LENGTH_REQUIRED',
        'the upload must declare its Content-Length',
      );
    }
    if (length > MAX_BODY_BYTES) {
      throw new PayloadTooLargeException('File too large');
    }
    const releaseClient = this.limits.perClientReadingGate.tryEnter(key);
    if (!releaseClient) {
      throw reject(
        HttpStatus.TOO_MANY_REQUESTS,
        'PARALLEL_LIMIT',
        'too many uploads from your network at the same time, try again shortly',
      );
    }
    // An IPv6 /48 holds 65 536 client buckets: it gets a few reading slots, not 2 per bucket
    // (RCE-09); so does an IPv4 /24 (G5-E-06).
    const network = readingNetworkKey(key);
    const releaseNetwork =
      network === undefined
        ? () => undefined
        : this.limits.perNetworkReadingGate.tryEnter(network);
    if (!releaseNetwork) {
      releaseClient();
      throw reject(
        HttpStatus.TOO_MANY_REQUESTS,
        'PARALLEL_LIMIT',
        'too many uploads from your network at the same time, try again shortly',
      );
    }
    const releaseGlobal = this.limits.readingGate.tryEnter();
    if (!releaseGlobal) {
      releaseNetwork();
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
      releaseNetwork();
      releaseClient();
    };
    // One charge per request, whichever way its body fails (RCE-09).
    let charged = false;
    const charge = (n: number) => {
      if (charged) return;
      charged = true;
      this.limits.penalize(key, n);
    };
    if (typeof req?.once === 'function' && typeof req.destroy === 'function') {
      const ms = this.limits.bodyDeadline(length);
      disarm = armBodyDeadline(req as BodyRequest, ms, () => {
        charge(SLOW_BODY_PENALTY);
        this.logger.warn(
          `upload body from ${key} (${length} bytes declared) not complete after ${ms} ms, dropped`,
        );
        release();
      });
      // The body has arrived: the reading slots are free for the next client.
      req.once('end', release);
    }
    // A client that disconnects mid-body may never complete the stream below; one that hangs up
    // before its body is complete is charged like a body that missed its deadline (RCE-09): it held
    // a reading slot just as long, and hanging up just before the deadline cost half (G5-E-05).
    http
      .getResponse<{ once?: (e: string, cb: () => void) => void }>()
      ?.once?.('close', () => {
        if (!(req?.complete || req?.readableEnded)) charge(SLOW_BODY_PENALTY);
        release();
      });
    return next.handle().pipe(
      catchError((error) => {
        const answer = multerToHttp(error);
        // Refused by the upload parser (before the controller ran) or by the image check.
        const parserRefused =
          !(req as Record<symbol, unknown>)?.[BODY_PARSED] &&
          answer instanceof HttpException &&
          (answer.getStatus() === HttpStatus.BAD_REQUEST ||
            answer.getStatus() === HttpStatus.PAYLOAD_TOO_LARGE);
        if (parserRefused || isBodyFailure(error)) {
          charge(FAILED_BODY_PENALTY);
          this.logger.warn(
            `upload body from ${key} refused (${answer?.message ?? 'error'}): charged ${FAILED_BODY_PENALTY} attempts`,
          );
        }
        return throwError(() => answer);
      }),
      finalize(release),
    );
  }
}

/**
 * The processing phase, listed after the multer interceptor: the whole body is in memory before
 * an upload slot (per client bucket and in total) is taken for the Turnstile check, the image
 * check and re-encode and the pin (RCE-09). Released when the request ends.
 */
@Injectable()
export class UploadProcessingInterceptor implements NestInterceptor {
  constructor(private readonly limits: UploadLimits) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    const req = ctx.switchToHttp().getRequest<{ ip?: string }>();
    // Multer has parsed the whole body: a refusal from here on is not the parser's (RCE-09).
    if (req) (req as Record<symbol, unknown>)[BODY_PARSED] = true;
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
    return next.handle().pipe(
      finalize(() => {
        releaseGlobal();
        releaseClient();
      }),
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
    UploadProcessingInterceptor,
  )
  async upload(
    @UploadedFiles() files: Express.Multer.File[],
    @Body() body: { turnstileToken?: unknown },
    @Req() req: { ip?: string; headers?: Record<string, any> },
    @Res({ passthrough: true })
    res?: { setHeader?: (name: string, value: string) => unknown },
  ): Promise<Result[]> {
    const ip = req.ip || 'unknown';
    const key = clientKey(req.ip);
    const cookie = this.limits.returning.read(req.headers?.cookie);
    // A missing or refused token costs extra attempts (RCE-09).
    const turnstileFailed = (e: HttpException) => {
      this.limits.penalize(key, TURNSTILE_FAIL_PENALTY);
      return e;
    };
    // The token comes in the multipart body (frontend/src/lib/utils.ts), so it can be read only
    // after multer; the attempt is already charged in UploadRateGuard, before the body. A request
    // without a good token stops here, before the whole image is decoded and checked
    // (review 2026-12-04, R-16).
    if (this.turnstile.enabled) {
      const token = body?.turnstileToken;
      if (
        typeof token !== 'string' ||
        !token ||
        token.length > TURNSTILE_TOKEN_MAX
      ) {
        throw turnstileFailed(
          reject(
            HttpStatus.FORBIDDEN,
            'TURNSTILE_REQUIRED',
            'verification required: turnstileToken is missing',
          ),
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
        throw turnstileFailed(
          reject(
            HttpStatus.FORBIDDEN,
            'TURNSTILE_INVALID',
            'verification failed, reload the page and try again',
          ),
        );
      }
    }
    if (!files?.length) {
      throw bodyFailure(new BadRequestException('no file'));
    }
    const types: string[] = [];
    const images: Buffer[] = [];
    for (const file of files) {
      if (!file.size || !file.buffer?.length)
        throw bodyFailure(new BadRequestException('empty file'));
      // The whole file is checked, not only its first bytes (see image-check.ts).
      const check = inspectImage(file.buffer);
      if (check.ok === false) {
        throw bodyFailure(
          new BadRequestException(
            `only jpeg, png, webp or gif images (${check.reason})`,
          ),
        );
      }
      // What is pinned is a fresh encode of the pixels, never the uploaded bytes (RCE-10).
      let image;
      try {
        image = await reencodeImage(file.buffer, check.type);
      } catch (e) {
        if (e instanceof ReencodeError)
          throw bodyFailure(
            new BadRequestException(
              `only jpeg, png, webp or gif images (${e.message})`,
            ),
          );
        throw e;
      }
      images.push(image.buffer);
      types.push(
        `${check.type} ${check.width}x${check.height} -> ${image.type} ${image.width}x${image.height}`,
      );
    }
    // The upload is now accepted, and only now does it count. No await between the three steps,
    // so concurrent requests cannot pass the same free slot.
    const bytes = images.reduce((sum, b) => sum + b.length, 0);
    const reservedAt = Date.now();
    const returning = this.limits.returning.returningId(
      req.headers?.cookie,
      reservedAt,
    );
    if (!this.limits.accepted.hasRoom(key, reservedAt)) {
      throw reject(
        HttpStatus.TOO_MANY_REQUESTS,
        'RATE_LIMITED',
        'too many uploads, try again later',
      );
    }
    dailyRefusal(
      this.limits.daily.tryReserve(key, bytes, reservedAt, returning),
    );
    this.limits.accepted.tryRecord(key, reservedAt);
    // The pin name is the content hash: the client's file name is neither logged nor forwarded.
    const names = images.map((image) => contentName(image));
    // Every upload is logged with its source so a takedown request can be traced.
    this.logger.log(
      `upload from ${ip} (${key}${returning ? ', returning' : ''}): ${images
        .map((b, i) => `${names[i]} ${types[i]} ${b.length}B`)
        .join(', ')}`,
    );
    try {
      const results = await Promise.all(
        images.map((image) => this.pinataService.uploadFile(image)),
      );
      // A client without a valid cookie gets one: from tomorrow it is a returning client (RCE-06).
      if (!cookie)
        res?.setHeader?.(
          'Set-Cookie',
          this.limits.returning.setCookie(this.limits.returning.issue()),
        );
      return results.map((response, index) => {
        return {
          fileName: names[index],
          ipfsHash: response,
        };
      });
    } catch (error) {
      // Nothing was stored, so the daily budget gets the reservation back (the per-IP count stays).
      this.limits.daily.refund(key, bytes, reservedAt, Date.now(), returning);
      // Message only: the SDK's error object can carry the API keys in `config.headers`.
      this.logger.error(
        `failed to upload ${names.join(', ')}: ${error?.message}`,
      );
      throw new BadRequestException('failed to upload files');
    }
  }
}
