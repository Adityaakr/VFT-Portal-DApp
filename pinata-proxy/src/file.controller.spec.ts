import { ExecutionContext, HttpException, Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { EventEmitter } from 'events';
import { NEVER } from 'rxjs';
import {
  armBodyDeadline,
  FileController,
  multerToHttp,
  MAX_BODY_BYTES,
  SLOW_BODY_PENALTY,
  TURNSTILE_FAIL_PENALTY,
  UploadGateInterceptor,
  UploadProcessingInterceptor,
  UploadRateGuard,
} from './file.controller';
import { RETURNING_COOKIE, ReturningClients } from './returning-client';
import sharp from 'sharp';

/** A real, decodable JPEG (the fixture's JPEG is a structural skeleton only). */
const realJpeg = (width: number, height: number) =>
  sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 40, b: 40 },
    },
  })
    .jpeg()
    .toBuffer();
import { jpeg, png } from './__fixtures__/images';
import { originAllowed } from './origin';
import { contentName } from './pinata.service';
import {
  bodyDeadlineMs,
  ConcurrencyGate,
  DailyCaps,
  KeyedConcurrencyGate,
  SlidingWindowLimiter,
  UploadLimits,
} from './upload-limits';

/** The bytes the controller handed to Pinata on its `n`th pin (a re-encode, never the upload). */
const pinned = (pinata: { uploadFile: jest.Mock }, n = 0): Buffer =>
  pinata.uploadFile.mock.calls[n][0];
const isWebp = (b: Buffer) =>
  b.toString('latin1', 0, 4) === 'RIFF' &&
  b.toString('latin1', 8, 12) === 'WEBP';

// A real (tiny) PNG: the controller checks the whole file, not just the signature.
const PNG = png(4, 4);
const file = (buffer = PNG, originalname = 'evil\nname.png') =>
  ({ buffer, size: buffer.length, originalname, mimetype: 'image/png' }) as any;

function setup(
  opts: {
    perIp?: number;
    dayCount?: number;
    dayBytes?: number;
    softCount?: number;
    afterSoft?: number;
    turnstile?: string;
    requireOrigin?: boolean;
    slots?: number;
    perClientSlots?: number;
    perNetworkSlots?: number;
    networkAttempts?: number;
    reservePercent?: number;
  } = {},
) {
  const limits = {
    accepted: new SlidingWindowLimiter(opts.perIp ?? 2),
    attempts: new SlidingWindowLimiter(1000),
    daily: new DailyCaps({
      softCount: opts.softCount ?? opts.dayCount ?? 100,
      softBytes: opts.dayBytes ?? 1_000_000,
      hardCount: opts.dayCount ?? 100,
      hardBytes: opts.dayBytes ?? 1_000_000,
      perClientAfterSoft: opts.afterSoft ?? 2,
      perReturningClient: 5,
      reservePercent: opts.reservePercent ?? 0,
    }),
    gate: new ConcurrencyGate(opts.slots ?? 1),
    perClientGate: new KeyedConcurrencyGate(opts.perClientSlots ?? 2),
    readingGate: new ConcurrencyGate(opts.slots ?? 1),
    perClientReadingGate: new KeyedConcurrencyGate(opts.perClientSlots ?? 2),
    perNetworkReadingGate: new KeyedConcurrencyGate(opts.perNetworkSlots ?? 4),
    networkAttempts: new SlidingWindowLimiter(opts.networkAttempts ?? 1000),
    tryAttempt: UploadLimits.prototype.tryAttempt,
    penalize: UploadLimits.prototype.penalize,
    returning: new ReturningClients(Buffer.alloc(32, 7), false),
    bodyTimeoutMs: 20_000,
    bodyDeadline: (length: number) => bodyDeadlineMs(length, 20_000),
  } as any;
  const pinata = { uploadFile: jest.fn(async () => 'QmHash') };
  const turnstile = {
    enabled: opts.turnstile !== undefined,
    verify: jest.fn(async () => opts.turnstile),
  };
  const controller = new FileController(
    pinata as any,
    limits,
    turnstile as any,
  );
  const origins = {
    allows: (headers: any) =>
      originAllowed(
        headers,
        ['https://tokenator.club'],
        opts.requireOrigin ?? false,
      ),
  } as any;
  const guard = new UploadRateGuard(limits, origins);
  const ctx = (ip: string, headers: Record<string, string> = {}) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          ip,
          headers: { 'content-length': '1000', ...headers },
        }),
        getResponse: () => ({}),
      }),
    }) as unknown as ExecutionContext;
  return { limits, pinata, turnstile, controller, guard, ctx };
}

const rejection = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (err) => err,
  );
  expect(e).toBeInstanceOf(HttpException);
  return { status: e.getStatus(), body: e.getResponse() };
};

describe('upload limits in the controller', () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m) => void logged.push(String(m)));
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((m) => void logged.push(String(m)));
  });
  afterEach(() => jest.restoreAllMocks());

  it('does not count rejected requests against the per-IP limit', async () => {
    const { controller, guard, ctx, pinata } = setup({ perIp: 2 });
    const req = { ip: '203.0.113.7' };
    for (let i = 0; i < 20; i++) {
      expect(guard.canActivate(ctx(req.ip))).toBe(true);
      await rejection(controller.upload([], {}, req));
      await rejection(
        controller.upload([file(Buffer.from('<html>'))], {}, req),
      );
    }
    expect(pinata.uploadFile).not.toHaveBeenCalled();
    // Still two accepted uploads left, then the limit applies.
    await controller.upload([file()], {}, req);
    await controller.upload([file()], {}, req);
    expect(await rejection(controller.upload([file()], {}, req))).toEqual({
      status: 429,
      body: {
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: 'too many uploads, try again later',
      },
    });
    expect(() => guard.canActivate(ctx(req.ip))).toThrow(HttpException);
    expect(pinata.uploadFile).toHaveBeenCalledTimes(2);
  });

  it('shares one per-IP budget across an IPv6 /64', async () => {
    const { controller, guard, ctx } = setup({ perIp: 1 });
    await controller.upload([file()], {}, { ip: '2001:db8:1:2::aaaa' });
    expect(
      (
        await rejection(
          controller.upload([file()], {}, { ip: '2001:db8:1:2::bbbb' }),
        )
      ).status,
    ).toBe(429);
    expect(() => guard.canActivate(ctx('2001:db8:1:2:9::1'))).toThrow(
      HttpException,
    );
    expect(guard.canActivate(ctx('2001:db8:1:3::1'))).toBe(true);
  });

  it('rejects beyond the hard daily ceiling before pinning', async () => {
    const byCount = setup({ perIp: 100, dayCount: 1 });
    await byCount.controller.upload([file()], {}, { ip: '203.0.113.1' });
    const r = await rejection(
      byCount.controller.upload([file()], {}, { ip: '203.0.113.2' }),
    );
    expect(r.status).toBe(503);
    expect((r.body as any).code).toBe('DAILY_CAP_REACHED');
    expect(byCount.pinata.uploadFile).toHaveBeenCalledTimes(1);
    expect(() => byCount.guard.canActivate(byCount.ctx('203.0.113.3'))).toThrow(
      HttpException,
    );

    // The budget counts the bytes pinned, i.e. the re-encode (RCE-10).
    const probe = setup();
    await probe.controller.upload([file()], {}, { ip: '203.0.113.1' });
    const byBytes = setup({
      perIp: 100,
      dayBytes: pinned(probe.pinata).length + 10,
    });
    await byBytes.controller.upload([file()], {}, { ip: '203.0.113.1' });
    expect(
      (
        await rejection(
          byBytes.controller.upload([file()], {}, { ip: '203.0.113.2' }),
        )
      ).status,
    ).toBe(503);
    expect(byBytes.pinata.uploadFile).toHaveBeenCalledTimes(1);
    // The refused upload did not use up the other client's per-IP budget.
    expect(byBytes.limits.accepted.hasRoom('203.0.113.2')).toBe(true);
  });

  it('M-25: a used-up daily budget is no off switch for clients that have not uploaded', async () => {
    let now = Date.UTC(2026, 0, 15, 1);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const { controller, guard, ctx, pinata } = setup({
      perIp: 20,
      softCount: 1000,
      dayCount: 10_000,
      afterSoft: 2,
    });
    // The audit's reproduction used 50 IPv6 /64s of one /56; one IPv6 network now has a share of
    // its own (RCE-06, tested below), so the many buckets here are IPv4 addresses.
    const attacker = (b: number) => `198.18.0.${b}`;
    for (let b = 0; b < 50; b++) {
      for (let i = 0; i < 20; i++) {
        expect(guard.canActivate(ctx(attacker(b)))).toBe(true);
        await controller.upload([file()], {}, { ip: attacker(b) });
      }
    }
    expect(pinata.uploadFile).toHaveBeenCalledTimes(1000);
    // Before: every client got 503 DAILY_CAP_REACHED until 00:00 UTC.
    const honest = { ip: '198.51.100.20' };
    expect(guard.canActivate(ctx(honest.ip))).toBe(true);
    await expect(controller.upload([file()], {}, honest)).resolves.toEqual([
      { fileName: contentName(pinned(pinata)), ipfsHash: 'QmHash' },
    ]);
    // An hour later the attacker's hourly limit is free again, its daily share is not.
    now += 3600_000 + 1;
    const g = (() => {
      try {
        guard.canActivate(ctx(attacker(7)));
      } catch (e) {
        return { status: e.getStatus(), code: e.getResponse().code };
      }
    })();
    expect(g).toEqual({ status: 429, code: 'DAILY_CLIENT_LIMIT' });
    const r = await rejection(
      controller.upload([file()], {}, { ip: attacker(7) }),
    );
    expect(r.status).toBe(429);
    expect((r.body as any).code).toBe('DAILY_CLIENT_LIMIT');
    expect(pinata.uploadFile).toHaveBeenCalledTimes(1001);
    expect(logged.join('\n')).toContain('upload from 198.51.100.20');
  });

  it('refunds the daily budget when the pin fails and logs the message only', async () => {
    const { controller, pinata, limits } = setup();
    const leaky: any = new Error('pin failed');
    leaky.config = { headers: { pinata_secret_api_key: 'SECRET-KEY' } };
    pinata.uploadFile.mockRejectedValueOnce(leaky);
    expect(
      (await rejection(controller.upload([file()], {}, { ip: '203.0.113.7' })))
        .status,
    ).toBe(400);
    expect(limits.daily.usage()).toEqual({ count: 0, bytes: 0 });
    expect(logged.join('\n')).toContain('pin failed');
    expect(logged.join('\n')).not.toContain('SECRET-KEY');
  });

  it('P4B-10: refuses an image polyglot before anything is counted or pinned', async () => {
    const { controller, pinata, limits } = setup();
    const req = { ip: '203.0.113.7' };
    for (const buf of [
      // Signature-only files that the old 3-12 byte sniff accepted.
      Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff]),
        Buffer.from('<html><script>x</script>'),
      ]),
      Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(92)]),
      Buffer.concat([jpeg(), Buffer.from('<html>')]),
      png(30000, 30000),
    ]) {
      const r = await rejection(controller.upload([file(buf)], {}, req));
      expect(r.status).toBe(400);
      expect((r.body as any).message).toMatch(
        /^only jpeg, png, webp or gif images \(/,
      );
    }
    expect(pinata.uploadFile).not.toHaveBeenCalled();
    expect(limits.daily.usage()).toEqual({ count: 0, bytes: 0 });
    await controller.upload([file(await realJpeg(64, 64))], {}, req);
    expect(logged.join('\n')).toContain('image/jpeg 64x64 -> image/webp 64x64');
  });

  it('passes only a re-encode of the pixels to Pinata and never the client file name (RCE-10)', async () => {
    const { controller, pinata } = setup();
    const out = await controller.upload([file()], {}, { ip: '203.0.113.7' });
    const sent = pinned(pinata);
    expect(isWebp(sent)).toBe(true);
    expect(sent.equals(PNG)).toBe(false);
    expect(out).toEqual([{ fileName: contentName(sent), ipfsHash: 'QmHash' }]);
    expect(logged.join('\n')).not.toContain('evil');
  });

  it('RCE-10: the markup in a JPEG comment never reaches Pinata', async () => {
    const { controller, pinata } = setup();
    const seg = (marker: number, data: Buffer) => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(data.length + 2);
      return Buffer.concat([Buffer.from([0xff, marker]), len, data]);
    };
    const base = await realJpeg(8, 8);
    // The comment goes right after SOI; <svg/onload=...> passes the markup pattern.
    const evil = Buffer.concat([
      base.subarray(0, 2),
      seg(0xfe, Buffer.from('<svg/onload=alert(document.domain)>')),
      base.subarray(2),
    ]);
    await controller.upload(
      [{ ...file(evil), mimetype: 'image/jpeg' }],
      {},
      { ip: '203.0.113.7' },
    );
    const sent = pinned(pinata);
    expect(isWebp(sent)).toBe(true);
    expect(sent.toString('latin1')).not.toMatch(/onload|<svg/i);
  });

  it('RCE-06: an accepted upload without a cookie gets one, a valid one is never re-issued', async () => {
    const { controller, limits } = setup();
    const headers: string[] = [];
    const res = { setHeader: (_: string, v: string) => void headers.push(v) };
    await controller.upload([file()], {}, { ip: '203.0.113.7' }, res);
    expect(headers).toHaveLength(1);
    expect(headers[0]).toMatch(
      new RegExp(
        `^${RETURNING_COOKIE}=v1\\.[0-9a-z]+\\.[0-9a-f]{16}\\.[\\w-]{43}; Max-Age=2592000; Path=/files; HttpOnly; SameSite=Lax$`,
      ),
    );
    const cookie = headers[0].split(';')[0];
    await controller.upload(
      [file()],
      {},
      { ip: '203.0.113.7', headers: { cookie } },
      res,
    );
    expect(headers).toHaveLength(1);
    // A refused upload gets none.
    await rejection(
      controller.upload(
        [file(Buffer.from('<html>'))],
        {},
        { ip: '203.0.113.8' },
        res,
      ),
    );
    expect(headers).toHaveLength(1);
    expect(limits.returning.read(cookie)).toBeDefined();
  });

  it('RCE-06: the reserve of the daily budget is for returning clients (cookie at least a day old)', async () => {
    const now = Date.UTC(2026, 0, 15, 1);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const { controller, guard, ctx, pinata, limits } = setup({
      perIp: 100,
      dayCount: 10,
      softCount: 10,
      afterSoft: 1,
      reservePercent: 20,
    });
    const aged = `${RETURNING_COOKIE}=${limits.returning.issue(now - 25 * 3600_000)}`;
    const fresh = `${RETURNING_COOKIE}=${limits.returning.issue(now - 3600_000)}`;
    // Fresh clients fill 80 %: eight uploads from eight addresses.
    for (let i = 0; i < 8; i++)
      await controller.upload([file()], {}, { ip: `198.18.1.${i}` });
    const code = async (ip: string, cookie?: string) => {
      try {
        guard.canActivate(ctx(ip, cookie ? { cookie } : {}));
        await controller.upload(
          [file()],
          {},
          { ip, headers: cookie ? { cookie } : {} },
        );
        return 201;
      } catch (e) {
        return `${e.getStatus()} ${e.getResponse().code}`;
      }
    };
    expect(await code('198.18.2.1')).toBe('503 DAILY_CAP_REACHED');
    expect(await code('198.18.2.2', fresh)).toBe('503 DAILY_CAP_REACHED');
    expect(
      await code(
        '198.18.2.3',
        'tku=v1.forged.0000000000000000.' + 'A'.repeat(43),
      ),
    ).toBe('503 DAILY_CAP_REACHED');
    expect(await code('198.18.2.4', aged)).toBe(201);
    expect(await code('198.18.2.5', aged)).toBe(201);
    expect(await code('198.18.2.6', aged)).toBe('503 DAILY_CAP_REACHED');
    expect(pinata.uploadFile).toHaveBeenCalledTimes(10);
  });

  it('RCE-06: one IPv6 /48 may use a fiftieth of the daily budget, a /32 a tenth', async () => {
    const { controller, pinata } = setup({
      perIp: 100,
      softCount: 1000,
      dayCount: 10_000,
    });
    let ok = 0;
    let last = '';
    for (let n = 0; n < 50; n++)
      for (let i = 0; i < 2; i++) {
        try {
          await controller.upload(
            [file()],
            {},
            { ip: `2001:db8:a0:${n.toString(16)}::1` },
          );
          ok++;
        } catch (e) {
          last = e.getResponse().code;
        }
      }
    expect(ok).toBe(20);
    expect(last).toBe('DAILY_CLIENT_LIMIT');
    // Other /48s of the same /32 share 100 uploads in all.
    for (let net = 1; net <= 9; net++)
      for (let i = 0; i < 25; i++) {
        try {
          await controller.upload(
            [file()],
            {},
            {
              ip: `2001:db8:${(0xa0 + net).toString(16)}:${i.toString(16)}::1`,
            },
          );
          ok++;
        } catch {
          // past the share
        }
      }
    expect(ok).toBe(100);
    expect(pinata.uploadFile).toHaveBeenCalledTimes(100);
  });

  it('requires and checks the Turnstile token before pinning when enabled', async () => {
    const bad = setup({ turnstile: 'invalid' });
    const req = { ip: '203.0.113.7' };
    const missing = await rejection(bad.controller.upload([file()], {}, req));
    expect(missing.status).toBe(403);
    expect((missing.body as any).code).toBe('TURNSTILE_REQUIRED');
    expect(bad.turnstile.verify).not.toHaveBeenCalled();
    const invalid = await rejection(
      bad.controller.upload([file()], { turnstileToken: 'tok' }, req),
    );
    expect(invalid.status).toBe(403);
    expect((invalid.body as any).code).toBe('TURNSTILE_INVALID');
    expect(bad.turnstile.verify).toHaveBeenCalledWith('tok', req.ip);
    expect(bad.pinata.uploadFile).not.toHaveBeenCalled();
    expect(bad.limits.accepted.hasRoom('203.0.113.7')).toBe(true);
    expect(bad.limits.daily.usage().count).toBe(0);
    // RCE-09: each refused token costs TURNSTILE_FAIL_PENALTY attempts.
    expect((bad.limits.attempts as any).events.get('203.0.113.7')).toHaveLength(
      2 * TURNSTILE_FAIL_PENALTY,
    );

    const down = setup({ turnstile: 'unavailable' });
    expect(
      (
        await rejection(
          down.controller.upload([file()], { turnstileToken: 'tok' }, req),
        )
      ).status,
    ).toBe(503);

    const ok = setup({ turnstile: 'ok' });
    await ok.controller.upload([file()], { turnstileToken: 'tok' }, req);
    expect(ok.pinata.uploadFile).toHaveBeenCalledTimes(1);

    const off = setup();
    await off.controller.upload([file()], {}, req);
    expect(off.turnstile.verify).not.toHaveBeenCalled();
  });
});

describe('Turnstile before the upload is inspected (review 2026-12-04, R-16)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('refuses a missing or bad token before the image is checked', async () => {
    // The module object itself, so the controller's call is the one spied on.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const imageCheck = jest.spyOn(require('./image-check'), 'inspectImage');
    const { controller, pinata, limits, turnstile } = setup({
      turnstile: 'invalid',
    });
    const req = { ip: '203.0.113.7' };
    const garbage = file(Buffer.from('<html>'));
    const missing = await rejection(controller.upload([garbage], {}, req));
    expect((missing.body as any).code).toBe('TURNSTILE_REQUIRED');
    const invalid = await rejection(
      controller.upload([garbage], { turnstileToken: 'tok' }, req),
    );
    expect((invalid.body as any).code).toBe('TURNSTILE_INVALID');
    expect(turnstile.verify).toHaveBeenCalledTimes(1);
    expect(imageCheck).not.toHaveBeenCalled();
    expect(pinata.uploadFile).not.toHaveBeenCalled();
    expect(limits.daily.usage().count).toBe(0);
  });

  it('a verified token still gets the image check', async () => {
    const { controller, pinata } = setup({ turnstile: 'ok' });
    const r = await rejection(
      controller.upload(
        [file(Buffer.from('<html>'))],
        { turnstileToken: 'tok' },
        { ip: '203.0.113.7' },
      ),
    );
    expect(r.status).toBe(400);
    expect(pinata.uploadFile).not.toHaveBeenCalled();
  });

  it('the guard charges the attempt before the body is read', () => {
    const { guard, ctx, limits } = setup();
    limits.attempts = new SlidingWindowLimiter(2);
    expect(guard.canActivate(ctx('203.0.113.7'))).toBe(true);
    expect(guard.canActivate(ctx('203.0.113.7'))).toBe(true);
    expect(() => guard.canActivate(ctx('203.0.113.7'))).toThrow(HttpException);
    expect(limits.attempts.hasRoom('203.0.113.7')).toBe(false);
  });
});

describe('UploadRateGuard origin check (P4B-13)', () => {
  const status = (fn: () => unknown) => {
    try {
      fn();
      return 'passed';
    } catch (e) {
      return `${e.getStatus()} ${e.getResponse().code}`;
    }
  };

  it('refuses another site before anything is recorded, in every environment', () => {
    for (const requireOrigin of [true, false]) {
      const { guard, ctx, limits } = setup({ requireOrigin });
      for (const headers of [
        { origin: 'https://evil.example' },
        { origin: 'null' },
        { origin: 'https://tokenator.club.evil.example' },
        { referer: 'https://evil.example/page' },
        { referer: 'not a url' },
      ]) {
        expect(
          status(() => guard.canActivate(ctx('203.0.113.9', headers))),
        ).toBe('403 ORIGIN_NOT_ALLOWED');
      }
      // A cross-site page cannot spend its visitors' per-IP budget.
      for (let i = 0; i < 2000; i++)
        status(() =>
          guard.canActivate(
            ctx('203.0.113.9', { origin: 'https://evil.example' }),
          ),
        );
      expect(limits.attempts.hasRoom('203.0.113.9')).toBe(true);
    }
  });

  it('accepts the allowed origin, or its Referer when Origin is absent', () => {
    const { guard, ctx } = setup({ requireOrigin: true });
    expect(
      status(() =>
        guard.canActivate(ctx('1.1.1.1', { origin: 'https://tokenator.club' })),
      ),
    ).toBe('passed');
    expect(
      status(() =>
        guard.canActivate(
          ctx('1.1.1.2', { origin: 'HTTPS://Tokenator.club/' }),
        ),
      ),
    ).toBe('passed');
    expect(
      status(() =>
        guard.canActivate(
          ctx('1.1.1.3', { referer: 'https://tokenator.club/create?x=1' }),
        ),
      ),
    ).toBe('passed');
  });

  it('refuses a request with no origin at all only when required (production default)', () => {
    expect(
      status(() =>
        setup({ requireOrigin: true }).guard.canActivate(
          setup().ctx('1.1.1.1'),
        ),
      ),
    ).toBe('403 ORIGIN_NOT_ALLOWED');
    expect(
      status(() =>
        setup({ requireOrigin: false }).guard.canActivate(
          setup().ctx('1.1.1.1'),
        ),
      ),
    ).toBe('passed');
  });
});

describe('UploadGateInterceptor', () => {
  it('answers 503 when full and always releases the slot', async () => {
    const { limits, ctx } = setup();
    const gate = new UploadGateInterceptor(limits);
    await lastValueFrom(
      gate.intercept(ctx('1.1.1.1'), { handle: () => of('done') }),
    );
    expect(limits.readingGate.inFlight).toBe(0);
    await expect(
      lastValueFrom(
        gate.intercept(ctx('1.1.1.1'), {
          handle: () => throwError(() => new Error('boom')),
        }),
      ),
    ).rejects.toThrow('boom');
    expect(limits.readingGate.inFlight).toBe(0);

    const hold = limits.readingGate.tryEnter();
    let thrown: any;
    try {
      gate.intercept(ctx('1.1.1.1'), { handle: () => of('x') });
    } catch (e) {
      thrown = e;
    }
    expect(thrown.getStatus()).toBe(503);
    expect(thrown.getResponse().code).toBe('BUSY');
    hold();
  });

  it('P4B-15: one client cannot hold more than its share of the reading slots', () => {
    const { limits, ctx } = setup({ slots: 8, perClientSlots: 2 });
    const gate = new UploadGateInterceptor(limits);
    const status = (ip: string) => {
      try {
        gate.intercept(ctx(ip), { handle: () => NEVER });
        return 'in';
      } catch (e) {
        return `${e.getStatus()} ${e.getResponse().code}`;
      }
    };
    // Eight stalled bodies from one client used to take all eight slots.
    expect(status('203.0.113.7')).toBe('in');
    expect(status('203.0.113.7')).toBe('in');
    for (let i = 0; i < 6; i++)
      expect(status('203.0.113.7')).toBe('429 PARALLEL_LIMIT');
    // The same /64 is one client.
    expect(status('2001:db8::1')).toBe('in');
    expect(status('2001:db8::2')).toBe('in');
    expect(status('2001:db8::3')).toBe('429 PARALLEL_LIMIT');
    expect(limits.readingGate.inFlight).toBe(4);
    expect(status('198.51.100.1')).toBe('in');
  });

  it('P4B-15: a body that does not arrive in time is dropped, its slots freed and the client charged', () => {
    jest.useFakeTimers();
    try {
      const { limits } = setup({ slots: 8, perClientSlots: 2 });
      const gate = new UploadGateInterceptor(limits);
      const req: any = Object.assign(new EventEmitter(), {
        ip: '203.0.113.7',
        // A 5 MiB body: 3 s + 20 s at 256 KiB/s, capped at UPLOAD_BODY_TIMEOUT_MS (20 s).
        headers: { 'content-length': String(5 * 1024 * 1024) },
        complete: false,
        destroyed: false,
        destroy: jest.fn(function () {
          this.destroyed = true;
          this.emit('close');
        }),
      });
      const ctxWith = {
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => ({}),
        }),
      } as unknown as ExecutionContext;
      const sub = gate
        .intercept(ctxWith, { handle: () => NEVER })
        .subscribe({ error: () => undefined });
      expect(limits.readingGate.inFlight).toBe(1);
      expect(limits.perClientReadingGate.inFlight('203.0.113.7')).toBe(1);
      jest.advanceTimersByTime(19_999);
      expect(req.destroy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(req.destroy).toHaveBeenCalledTimes(1);
      expect(limits.readingGate.inFlight).toBe(0);
      expect(limits.perClientReadingGate.inFlight('203.0.113.7')).toBe(0);
      expect(SLOW_BODY_PENALTY).toBeGreaterThan(1);
      const attempts = new SlidingWindowLimiter(SLOW_BODY_PENALTY);
      attempts.penalize('x', SLOW_BODY_PENALTY);
      expect(attempts.hasRoom('x')).toBe(false);
      // The penalty went to this client's attempt budget (setup allows 1000 attempts per hour).
      expect((limits.attempts as any).events.get('203.0.113.7')).toHaveLength(
        SLOW_BODY_PENALTY,
      );
      sub.unsubscribe();
    } finally {
      jest.useRealTimers();
    }
  });

  it('armBodyDeadline leaves a body that arrived in time alone', () => {
    jest.useFakeTimers();
    try {
      const req: any = Object.assign(new EventEmitter(), {
        complete: false,
        destroy: jest.fn(),
      });
      const expired = jest.fn();
      armBodyDeadline(req, 1000, expired);
      req.complete = true;
      req.emit('end');
      jest.advanceTimersByTime(5000);
      expect(expired).not.toHaveBeenCalled();
      expect(req.destroy).not.toHaveBeenCalled();
      // A body already complete when the deadline fires (no 'end' seen yet) is not dropped either.
      const late: any = Object.assign(new EventEmitter(), {
        complete: false,
        destroy: jest.fn(),
      });
      armBodyDeadline(late, 1000, expired);
      late.complete = true;
      jest.advanceTimersByTime(1000);
      expect(late.destroy).not.toHaveBeenCalled();
      expect(expired).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('maps multer errors Nest does not know to 4xx', () => {
    expect(
      multerToHttp({
        name: 'MulterError',
        code: 'LIMIT_FILE_SIZE',
        message: 'File too large',
      }).getStatus(),
    ).toBe(413);
    expect(
      multerToHttp({
        name: 'MulterError',
        code: 'LIMIT_FIELD_NESTING',
        message: 'x',
      }).getStatus(),
    ).toBe(400);
    const other = new Error('other');
    expect(multerToHttp(other)).toBe(other);
  });
});

describe('reading and processing phases (re-check 2026-12-04, RCE-09)', () => {
  const ctxOf = (req: any) =>
    ({
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({}),
      }),
    }) as unknown as ExecutionContext;
  const bodyReq = (ip: string, length: number | undefined) =>
    Object.assign(new EventEmitter(), {
      ip,
      headers: length === undefined ? {} : { 'content-length': String(length) },
      complete: false,
      destroy: jest.fn(function () {
        this.emit('close');
      }),
    });
  const code = (fn: () => unknown) => {
    try {
      fn();
      return 'in';
    } catch (e) {
      return `${e.getStatus()} ${e.getResponse().code ?? e.getResponse().message}`;
    }
  };

  it('a body without Content-Length, or longer than an upload can be, is refused before reading', () => {
    const { limits } = setup({ slots: 8 });
    const gate = new UploadGateInterceptor(limits);
    const next = { handle: () => NEVER };
    expect(
      code(() => gate.intercept(ctxOf(bodyReq('1.1.1.1', undefined)), next)),
    ).toBe('411 LENGTH_REQUIRED');
    expect(
      code(() =>
        gate.intercept(ctxOf(bodyReq('1.1.1.1', MAX_BODY_BYTES + 1)), next),
      ),
    ).toBe('413 File too large');
    expect(limits.readingGate.inFlight).toBe(0);
  });

  it('a small body that trickles in is dropped after about 3 s, not the full deadline', () => {
    jest.useFakeTimers();
    try {
      const { limits } = setup({ slots: 8 });
      const gate = new UploadGateInterceptor(limits);
      const req = bodyReq('203.0.113.7', 1000);
      gate
        .intercept(ctxOf(req), { handle: () => NEVER })
        .subscribe({ error: () => undefined });
      jest.advanceTimersByTime(3000);
      expect(req.destroy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(4);
      expect(req.destroy).toHaveBeenCalledTimes(1);
      expect(limits.readingGate.inFlight).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('the reading slots are free once the body has arrived; upload slots are taken only then', () => {
    const { limits } = setup({ slots: 8, perClientSlots: 2 });
    const reading = new UploadGateInterceptor(limits);
    const processing = new UploadProcessingInterceptor(limits);
    const req = bodyReq('203.0.113.7', 1000);
    reading.intercept(ctxOf(req), { handle: () => NEVER }).subscribe();
    expect(limits.readingGate.inFlight).toBe(1);
    expect(limits.gate.inFlight).toBe(0);
    req.emit('end');
    expect(limits.readingGate.inFlight).toBe(0);
    expect(limits.perClientReadingGate.inFlight('203.0.113.7')).toBe(0);
    const sub = processing
      .intercept(ctxOf(req), { handle: () => NEVER })
      .subscribe();
    expect(limits.gate.inFlight).toBe(1);
    sub.unsubscribe();
    expect(limits.gate.inFlight).toBe(0);
  });

  it('the IPv4 addresses of one /24 share its reading slots, as the /64s of a /48 do (G5-E-06)', () => {
    const { limits } = setup({ slots: 8, perClientSlots: 2 });
    limits.readingGate = new ConcurrencyGate(16);
    const reading = new UploadGateInterceptor(limits);
    const refused: string[] = [];
    for (let a = 0; a < 8; a++)
      for (let i = 0; i < 2; i++) {
        try {
          reading
            .intercept(ctxOf(bodyReq(`198.51.100.${80 + a}`, 1000)), {
              handle: () => NEVER,
            })
            .subscribe();
        } catch (e) {
          refused.push(
            ((e as HttpException).getResponse() as { code: string }).code,
          );
        }
      }
    expect(limits.readingGate.inFlight).toBe(4);
    expect(refused).toHaveLength(12);
    expect(new Set(refused)).toEqual(new Set(['PARALLEL_LIMIT']));
  });

  it('eight slow bodies from four clients leave the upload slots to an honest upload', async () => {
    const { limits } = setup({ slots: 8, perClientSlots: 2 });
    limits.readingGate = new ConcurrencyGate(16);
    const reading = new UploadGateInterceptor(limits);
    const processing = new UploadProcessingInterceptor(limits);
    for (let b = 0; b < 4; b++)
      for (let i = 0; i < 2; i++)
        reading
          // four clients of four networks (one /24 gets MAX_READING_UPLOADS_PER_NETWORK, G5-E-06)
          .intercept(ctxOf(bodyReq(`192.0.${2 + b}.10`, 1000)), {
            handle: () => NEVER,
          })
          .subscribe({ error: () => undefined });
    expect(limits.readingGate.inFlight).toBe(8);
    const honest = bodyReq('203.0.113.5', 1000);
    await lastValueFrom(
      reading.intercept(ctxOf(honest), { handle: () => of('read') }),
    );
    await expect(
      lastValueFrom(
        processing.intercept(ctxOf(honest), { handle: () => of('pinned') }),
      ),
    ).resolves.toBe('pinned');
    expect(limits.gate.inFlight).toBe(0);
  });
});
