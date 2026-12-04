import { ExecutionContext, HttpException, Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { EventEmitter } from 'events';
import { NEVER } from 'rxjs';
import {
  armBodyDeadline,
  FileController,
  multerToHttp,
  SLOW_BODY_PENALTY,
  UploadGateInterceptor,
  UploadRateGuard,
} from './file.controller';
import { jpeg, png } from './__fixtures__/images';
import { originAllowed } from './origin';
import { contentName } from './pinata.service';
import {
  ConcurrencyGate,
  DailyCaps,
  KeyedConcurrencyGate,
  SlidingWindowLimiter,
} from './upload-limits';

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
    }),
    gate: new ConcurrencyGate(opts.slots ?? 1),
    perClientGate: new KeyedConcurrencyGate(opts.perClientSlots ?? 2),
    bodyTimeoutMs: 20_000,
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
        getRequest: () => ({ ip, headers }),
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

    const byBytes = setup({ perIp: 100, dayBytes: PNG.length + 10 });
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
    // The audit's reproduction: 50 IPv6 /64s of one /56, 20 tiny "images" each.
    const attacker = (b: number) => `2001:db8:0:${b.toString(16)}::1`;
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
      { fileName: contentName(PNG), ipfsHash: 'QmHash' },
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
    await controller.upload([file(jpeg(64, 64))], {}, req);
    expect(logged.join('\n')).toContain('image/jpeg 64x64');
  });

  it('passes only the bytes to Pinata and never the client file name', async () => {
    const { controller, pinata } = setup();
    const out = await controller.upload([file()], {}, { ip: '203.0.113.7' });
    expect(pinata.uploadFile).toHaveBeenCalledWith(PNG);
    expect(out).toEqual([{ fileName: contentName(PNG), ipfsHash: 'QmHash' }]);
    expect(logged.join('\n')).not.toContain('evil');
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
    expect(limits.gate.inFlight).toBe(0);
    await expect(
      lastValueFrom(
        gate.intercept(ctx('1.1.1.1'), {
          handle: () => throwError(() => new Error('boom')),
        }),
      ),
    ).rejects.toThrow('boom');
    expect(limits.gate.inFlight).toBe(0);

    const hold = limits.gate.tryEnter();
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

  it('P4B-15: one client cannot hold more than its share of the upload slots', () => {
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
    expect(limits.gate.inFlight).toBe(4);
    expect(status('198.51.100.1')).toBe('in');
  });

  it('P4B-15: a body that does not arrive in time is dropped, its slots freed and the client charged', () => {
    jest.useFakeTimers();
    try {
      const { limits } = setup({ slots: 8, perClientSlots: 2 });
      const gate = new UploadGateInterceptor(limits);
      const req: any = Object.assign(new EventEmitter(), {
        ip: '203.0.113.7',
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
      expect(limits.gate.inFlight).toBe(1);
      expect(limits.perClientGate.inFlight('203.0.113.7')).toBe(1);
      jest.advanceTimersByTime(19_999);
      expect(req.destroy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(req.destroy).toHaveBeenCalledTimes(1);
      expect(limits.gate.inFlight).toBe(0);
      expect(limits.perClientGate.inFlight('203.0.113.7')).toBe(0);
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
