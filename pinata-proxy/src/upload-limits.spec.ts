import {
  bodyDeadlineMs,
  ConcurrencyGate,
  DailyCaps,
  dailyLimitsFromEnv,
  KeyedConcurrencyGate,
  network32Key,
  SlidingWindowLimiter,
} from './upload-limits';

const DAY = Date.UTC(2026, 0, 15, 12);

describe('SlidingWindowLimiter', () => {
  it('counts only recorded events; checks record nothing', () => {
    const l = new SlidingWindowLimiter(2);
    for (let i = 0; i < 50; i++) expect(l.hasRoom('a', DAY)).toBe(true);
    expect(l.tryRecord('a', DAY)).toBe(true);
    expect(l.tryRecord('a', DAY + 1)).toBe(true);
    expect(l.hasRoom('a', DAY + 2)).toBe(false);
    expect(l.tryRecord('a', DAY + 2)).toBe(false);
    expect(l.hasRoom('b', DAY + 2)).toBe(true);
  });

  it('frees a slot once the event leaves the window', () => {
    const l = new SlidingWindowLimiter(1, 1000);
    expect(l.tryRecord('a', DAY)).toBe(true);
    expect(l.tryRecord('a', DAY + 999)).toBe(false);
    // The refused attempt above was not recorded, so the slot frees at DAY + 1000.
    expect(l.tryRecord('a', DAY + 1000)).toBe(true);
  });
});

const caps = (
  hardCount: number,
  hardBytes: number,
  soft: Partial<{
    softCount: number;
    softBytes: number;
    perClientAfterSoft: number;
    reservePercent: number;
  }> = {},
  onSoftCap?: (u: { count: number; bytes: number }) => void,
) =>
  new DailyCaps(
    {
      softCount: soft.softCount ?? hardCount,
      softBytes: soft.softBytes ?? hardBytes,
      hardCount,
      hardBytes,
      perClientAfterSoft: soft.perClientAfterSoft ?? 2,
      perReturningClient: 5,
      reservePercent: soft.reservePercent ?? 0,
    },
    onSoftCap,
  );

describe('DailyCaps hard ceiling', () => {
  it('caps the number of uploads per day', () => {
    const d = caps(2, 1000);
    expect(d.tryReserve('a', 1, DAY)).toBe('ok');
    expect(d.check('b', DAY)).toBe('ok');
    expect(d.tryReserve('b', 1, DAY)).toBe('ok');
    expect(d.check('c', DAY)).toBe('hard');
    expect(d.tryReserve('c', 1, DAY)).toBe('hard');
    expect(d.usage(DAY)).toEqual({ count: 2, bytes: 2 });
  });

  it('caps the total bytes per day and books nothing on a refusal', () => {
    const d = caps(100, 1000, { perClientAfterSoft: 100 });
    expect(d.tryReserve('a', 600, DAY)).toBe('ok');
    expect(d.tryReserve('b', 401, DAY)).toBe('hard');
    expect(d.usage(DAY)).toEqual({ count: 1, bytes: 600 });
    expect(d.tryReserve('b', 400, DAY)).toBe('ok');
    expect(d.check('c', DAY)).toBe('hard');
  });

  it('starts again on the next UTC day', () => {
    const d = caps(1, 1000);
    expect(d.tryReserve('a', 10, Date.UTC(2026, 0, 15, 23, 59, 59))).toBe('ok');
    expect(d.tryReserve('b', 10, Date.UTC(2026, 0, 15, 23, 59, 59, 999))).toBe(
      'hard',
    );
    expect(d.tryReserve('b', 10, Date.UTC(2026, 0, 16, 0, 0, 0))).toBe('ok');
  });

  it('refunds a failed upload, but not into another day', () => {
    const d = caps(1, 1000);
    expect(d.tryReserve('a', 10, DAY)).toBe('ok');
    d.refund('a', 10, DAY, DAY + 5);
    expect(d.usage(DAY + 5)).toEqual({ count: 0, bytes: 0 });
    expect(d.tryReserve('a', 10, DAY)).toBe('ok');
    const nextDay = DAY + 24 * 3600_000;
    expect(d.tryReserve('a', 20, nextDay)).toBe('ok');
    d.refund('a', 10, DAY, nextDay);
    expect(d.usage(nextDay)).toEqual({ count: 1, bytes: 20 });
  });
});

describe('DailyCaps soft budget (M-25 / P4B-11)', () => {
  it('after the shared budget, heavy buckets stop and fresh ones keep a small share', () => {
    const warnings: unknown[] = [];
    const d = caps(
      10_000,
      10 * 2 ** 30,
      { softCount: 1000, softBytes: 2 ** 30, perClientAfterSoft: 2 },
      (u) => warnings.push(u),
    );
    // The audit's attack: 50 buckets x 20 uploads of 16 bytes reach the 1 000 budget.
    for (let b = 0; b < 50; b++)
      for (let i = 0; i < 20; i++)
        expect(d.tryReserve(`atk${b}`, 16, DAY)).toBe('ok');
    expect(warnings).toEqual([{ count: 1000, bytes: 16000 }]);
    // Before this change everyone got 503 here until midnight.
    for (let b = 0; b < 50; b++) {
      expect(d.check(`atk${b}`, DAY)).toBe('client');
      expect(d.tryReserve(`atk${b}`, 16, DAY)).toBe('client');
    }
    expect(d.check('honest', DAY)).toBe('ok');
    expect(d.tryReserve('honest', 50_000, DAY)).toBe('ok');
    expect(d.tryReserve('honest', 50_000, DAY)).toBe('ok');
    expect(d.tryReserve('honest', 50_000, DAY)).toBe('client');
    expect(warnings).toHaveLength(1); // announced once a day
    // A refund gives the client its share back.
    d.refund('honest', 50_000, DAY, DAY);
    expect(d.check('honest', DAY)).toBe('ok');
  });

  it('also tightens on the byte budget and resets the shares at midnight', () => {
    const d = caps(10_000, 10_000, {
      softCount: 1000,
      softBytes: 1000,
      perClientAfterSoft: 1,
    });
    expect(d.tryReserve('a', 1000, DAY)).toBe('ok');
    expect(d.tryReserve('a', 1, DAY)).toBe('client');
    expect(d.tryReserve('b', 1, DAY)).toBe('ok');
    expect(d.tryReserve('b', 1, DAY)).toBe('client');
    expect(d.tryReserve('a', 1, DAY + 24 * 3600_000)).toBe('ok');
  });
});

describe('DailyCaps per-network share (review 2026-12-04, R-15)', () => {
  const MiB5 = 5 * 2 ** 20;
  it('the /64s of one /48 cannot use up the hard ceiling; everyone else still uploads', () => {
    const d = new DailyCaps(dailyLimitsFromEnv({}));
    let last = '';
    // Two 5 MiB uploads from each of 4096 /64s of 2001:db8:1::/48 (about 1000 used to reach it).
    for (let n = 0; n < 4096; n++)
      for (let i = 0; i < 2; i++)
        last = d.tryReserve(`2001:db8:1:${n.toString(16)}::/64`, MiB5, DAY);
    expect(last).toBe('client');
    expect(d.usage(DAY).bytes).toBeLessThanOrEqual(2 ** 30); // a tenth of 10 GiB
    expect(d.tryReserve('2001:db8:1:ffff::/64', MiB5, DAY)).toBe('client');
    // Other networks and IPv4 clients are not refused.
    expect(d.check('198.51.100.20', DAY)).toBe('ok');
    expect(d.tryReserve('198.51.100.20', MiB5, DAY)).toBe('ok');
    expect(d.tryReserve('2001:db8:2:1::/64', MiB5, DAY)).toBe('ok');
  });

  it('counts uploads too, refunds the share and resets it at midnight', () => {
    // Soft budget 500: a /48 may have 10 uploads (RCE-06: a fiftieth of the soft budget).
    const d = caps(5000, 1_000_000, {
      softCount: 500,
      softBytes: 1_000_000,
      perClientAfterSoft: 100,
    });
    for (let n = 0; n < 10; n++)
      expect(d.tryReserve(`2001:db8:1:${n}::/64`, 1, DAY)).toBe('ok');
    expect(d.tryReserve('2001:db8:1:99::/64', 1, DAY)).toBe('client');
    expect(d.tryReserve('2001:db8:2::/64', 1, DAY)).toBe('ok');
    d.refund('2001:db8:1:3::/64', 1, DAY, DAY);
    expect(d.tryReserve('2001:db8:1:99::/64', 1, DAY)).toBe('ok');
    expect(d.tryReserve('2001:db8:1:99::/64', 1, DAY + 24 * 3600_000)).toBe(
      'ok',
    );
  });
});

describe('dailyLimitsFromEnv', () => {
  it('derives a hard ceiling ten times the soft budget and refuses a lower one', () => {
    expect(dailyLimitsFromEnv({})).toEqual({
      softCount: 1000,
      softBytes: 2 ** 30,
      hardCount: 10_000,
      hardBytes: 10 * 2 ** 30,
      perClientAfterSoft: 2,
      perReturningClient: 5,
      reservePercent: 20,
    });
    expect(() =>
      dailyLimitsFromEnv({ UPLOAD_RETURNING_RESERVE_PERCENT: '51' }),
    ).toThrow(/UPLOAD_RETURNING_RESERVE_PERCENT/);
    expect(
      dailyLimitsFromEnv({
        MAX_UPLOADS_PER_DAY: '50',
        UPLOADS_PER_IP_AFTER_DAILY_SOFT_CAP: '3',
      }),
    ).toMatchObject({ softCount: 50, hardCount: 500, perClientAfterSoft: 3 });
    expect(() =>
      dailyLimitsFromEnv({
        MAX_UPLOADS_PER_DAY: '50',
        HARD_MAX_UPLOADS_PER_DAY: '49',
      }),
    ).toThrow(/HARD_MAX_UPLOADS_PER_DAY/);
  });
});

describe('ConcurrencyGate', () => {
  it('refuses above the cap and frees a slot on release, once', () => {
    const g = new ConcurrencyGate(2);
    const a = g.tryEnter();
    const b = g.tryEnter();
    expect(a && b).toBeTruthy();
    expect(g.tryEnter()).toBeUndefined();
    a();
    a();
    expect(g.inFlight).toBe(1);
    expect(g.tryEnter()).toBeDefined();
    expect(g.tryEnter()).toBeUndefined();
  });
});

describe('KeyedConcurrencyGate', () => {
  it('caps each key separately and frees a slot on release, once', () => {
    const g = new KeyedConcurrencyGate(2);
    const a1 = g.tryEnter('a');
    const a2 = g.tryEnter('a');
    expect(a1 && a2).toBeTruthy();
    expect(g.tryEnter('a')).toBeUndefined();
    expect(g.tryEnter('b')).toBeDefined();
    a1();
    a1();
    expect(g.inFlight('a')).toBe(1);
    expect(g.tryEnter('a')).toBeDefined();
    expect(g.tryEnter('a')).toBeUndefined();
  });
});

describe('SlidingWindowLimiter.penalize', () => {
  it('charges up to the limit and expires with the window', () => {
    const l = new SlidingWindowLimiter(5, 1000);
    l.penalize('a', 3, DAY);
    expect(l.tryRecord('a', DAY)).toBe(true);
    expect(l.tryRecord('a', DAY)).toBe(true);
    expect(l.tryRecord('a', DAY)).toBe(false);
    l.penalize('b', 99, DAY);
    expect(l.hasRoom('b', DAY + 999)).toBe(false);
    expect(l.hasRoom('b', DAY + 1000)).toBe(true);
  });
});

describe('DailyCaps network shares and returning-client reserve (re-check 2026-12-04, RCE-06)', () => {
  it('one /48 gets a fiftieth of the soft budget: 20 of 1 000 uploads (was all 1 000)', () => {
    const d = new DailyCaps(dailyLimitsFromEnv({}));
    let ok = 0;
    // The re-check's RCE-06a: 50 /64s of 2001:db8:a0::/48, 20 uploads each.
    for (let i = 0; i < 20; i++)
      for (let n = 0; n < 50; n++)
        if (
          d.tryReserve(`2001:db8:a0:${n.toString(16)}::/64`, 29, DAY) === 'ok'
        )
          ok++;
    expect(ok).toBe(20);
    // An honest IPv4 client (a home, an office, a carrier NAT) is not limited to 2 uploads.
    for (let i = 0; i < 5; i++)
      expect(d.tryReserve('203.0.113.77', 29, DAY)).toBe('ok');
  });

  it('one /32 gets a tenth of the soft budget, however many /48s it spans', () => {
    const d = new DailyCaps(dailyLimitsFromEnv({}));
    let ok = 0;
    for (let net = 0; net < 20; net++)
      for (let n = 0; n < 30; n++)
        if (
          d.tryReserve(
            `2001:db8:${net.toString(16)}:${n.toString(16)}::/64`,
            29,
            DAY,
          ) === 'ok'
        )
          ok++;
    expect(ok).toBe(100);
    expect(d.tryReserve('2001:db9:1:1::/64', 29, DAY)).toBe('ok');
    expect(network32Key('2001:db8:a0:1::/64')).toBe('2001:db8::/32');
    expect(network32Key('198.51.100.1')).toBeUndefined();
  });

  it('ten /48s no longer reach the ceiling (RCE-06b, numbers / 10): 200 of the 1 000 uploads', () => {
    const d = new DailyCaps(
      dailyLimitsFromEnv({
        MAX_UPLOADS_PER_DAY: '100',
        HARD_MAX_UPLOADS_PER_DAY: '1000',
      }),
    );
    let ok = 0;
    for (let net = 0; net < 10; net++)
      for (let n = 0; n < 50; n++)
        for (let i = 0; i < 2; i++)
          if (
            d.tryReserve(
              `2001:db8:${(0xb0 + net).toString(16)}:${n.toString(16)}::/64`,
              29,
              DAY,
            ) === 'ok'
          )
            ok++;
    // One /32 in the re-check's run: a tenth of the soft budget in all.
    expect(ok).toBe(10);
    expect(d.tryReserve('198.51.100.200', 29, DAY)).toBe('ok');
  });

  it('keeps 20 % of the budget and the ceiling for returning clients, five uploads a cookie a day', () => {
    const d = caps(100, 1_000_000, {
      softCount: 10,
      softBytes: 1_000_000,
      perClientAfterSoft: 100,
      reservePercent: 20,
    });
    // Fresh clients: the soft share is reached at 8, the ceiling at 80.
    for (let i = 0; i < 80; i++)
      expect(d.tryReserve(`198.18.${i}.1`, 1, DAY)).toBe('ok');
    expect(d.tryReserve('198.18.200.1', 1, DAY)).toBe('hard');
    expect(d.check('198.18.200.1', DAY)).toBe('hard');
    // A returning client: the reserve, five times a day per cookie.
    expect(d.check('198.18.200.1', DAY, 'cookie-a')).toBe('ok');
    for (let i = 0; i < 5; i++)
      expect(d.tryReserve(`198.18.201.${i}`, 1, DAY, 'cookie-a')).toBe('ok');
    expect(d.tryReserve('198.18.201.9', 1, DAY, 'cookie-a')).toBe('hard');
    // A refund gives the cookie its use back.
    d.refund('198.18.201.4', 1, DAY, DAY, 'cookie-a');
    expect(d.tryReserve('198.18.201.9', 1, DAY, 'cookie-a')).toBe('ok');
    for (let i = 0; i < 15; i++)
      expect(d.tryReserve(`198.18.202.${i}`, 1, DAY, `cookie-${i}`)).toBe('ok');
    expect(d.tryReserve('198.18.203.1', 1, DAY, 'cookie-z')).toBe('hard');
    expect(d.usage(DAY).count).toBe(100);
  });

  it('a returning client has a network share of its own, apart from the fresh one (G3 review, RCE-06)', () => {
    const d = caps(10_000, 10 ** 9, { softCount: 1000, softBytes: 10 ** 9 });
    for (let n = 0; n < 20; n++)
      expect(d.tryReserve(`2001:db8:1:${n}::/64`, 1, DAY)).toBe('ok');
    expect(d.tryReserve('2001:db8:1:99::/64', 1, DAY)).toBe('client');
    // the fresh share is used up; a returning client of that site still uploads
    expect(d.tryReserve('2001:db8:1:99::/64', 1, DAY, 'cookie')).toBe('ok');
    expect(d.tryReserve('2001:db8:1:98::/64', 1, DAY)).toBe('client');
  });

  it('farmed returning cookies of one /48 stop at its returning share, far below the ceiling (G3 review, RCE-06)', () => {
    // G3: one /48 with 100 farmed cookies reached the day's ceiling; honest users then got 503.
    const d = caps(10_000, 10 ** 9, { softCount: 1000, softBytes: 10 ** 9 });
    let ok = 0;
    for (let c = 0; c < 100; c++)
      for (let i = 0; i < 5; i++)
        if (d.tryReserve(`2001:db8:2:${c}::/64`, 1, DAY, `farm-${c}`) === 'ok')
          ok++;
    expect(ok).toBe(20);
    expect(d.check('203.0.113.1', DAY)).toBe('ok');
    // a refund gives the returning share its upload back
    d.refund('2001:db8:2:0::/64', 1, DAY, DAY, 'farm-0');
    expect(d.tryReserve('2001:db8:2:fff::/64', 1, DAY, 'farm-x')).toBe('ok');
    expect(d.tryReserve('2001:db8:2:ffe::/64', 1, DAY, 'farm-y')).toBe(
      'client',
    );
  });
});

describe('SlidingWindowLimiter cost per request (re-check 2026-12-04, RCE-11)', () => {
  const key = (i: number) =>
    `2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::/64`;
  const run = (keys: number) => {
    const l = new SlidingWindowLimiter(120);
    const now = Date.now();
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < keys; i++) l.tryRecord(key(i), now);
    const build = Number(process.hrtime.bigint() - t0) / 1e6;
    const t = process.hrtime.bigint();
    for (let i = 0; i < 1000; i++) l.tryRecord('203.0.113.1', now);
    return {
      build,
      each: Number(process.hrtime.bigint() - t) / 1000 / 1e6,
      size: l.size,
    };
  };

  it("40 000 clients: under 0.05 ms per request, and the attacker's own requests stay cheap", () => {
    run(1000); // warm up
    const a = run(9_000);
    const c = run(40_000);
    // eslint-disable-next-line no-console
    console.log(
      `RCE-11: ${a.each.toFixed(4)} ms per request with 9 000 live clients, ${c.each.toFixed(4)} ms with 40 000; ` +
        `building them: ${a.build.toFixed(0)} ms and ${c.build.toFixed(0)} ms`,
    );
    expect(c.size).toBe(40_001);
    expect(c.each).toBeLessThan(0.05);
    // The attacker's own 40 000 requests: 30 s of CPU before (quadratic), well under 2 s now.
    expect(c.build).toBeLessThan(2000);
  });

  it('forgets clients whose window is over, and never tracks more than maxKeys', () => {
    const l = new SlidingWindowLimiter(5, 1000, 100);
    for (let i = 0; i < 50; i++) l.tryRecord(`old${i}`, DAY);
    expect(l.size).toBe(50);
    l.tryRecord('new', DAY + 1000);
    expect(l.size).toBe(1);
    for (let i = 0; i < 500; i++) l.tryRecord(`k${i}`, DAY + 2000);
    expect(l.size).toBe(100);
    expect(l.hasRoom('k499', DAY + 2000)).toBe(true);
    // A key that records again moves to the end and outlives older ones.
    const m = new SlidingWindowLimiter(5, 1000);
    m.tryRecord('a', DAY);
    m.tryRecord('b', DAY + 500);
    m.tryRecord('a', DAY + 600);
    m.tryRecord('c', DAY + 1550);
    expect(m.size).toBe(2);
    expect(m.hasRoom('a', DAY + 1550)).toBe(true);
    for (let i = 0; i < 4; i++) m.tryRecord('a', DAY + 1550);
    expect(m.hasRoom('a', DAY + 1550)).toBe(false);
  });
});

describe('bodyDeadlineMs (re-check 2026-12-04, RCE-09)', () => {
  it('3 s plus 256 KiB/s of the declared length, never more than the configured maximum', () => {
    expect(bodyDeadlineMs(0, 20_000)).toBe(3000);
    expect(bodyDeadlineMs(1000, 20_000)).toBe(3004);
    expect(bodyDeadlineMs(256 * 1024, 20_000)).toBe(4000);
    expect(bodyDeadlineMs(5 * 1024 * 1024, 20_000)).toBe(20_000);
    expect(bodyDeadlineMs(5 * 1024 * 1024, 60_000)).toBe(23_000);
    expect(bodyDeadlineMs(1000, 2000)).toBe(2000);
  });
});
