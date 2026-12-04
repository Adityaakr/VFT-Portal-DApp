import {
  ConcurrencyGate,
  DailyCaps,
  dailyLimitsFromEnv,
  KeyedConcurrencyGate,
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

describe('dailyLimitsFromEnv', () => {
  it('derives a hard ceiling ten times the soft budget and refuses a lower one', () => {
    expect(dailyLimitsFromEnv({})).toEqual({
      softCount: 1000,
      softBytes: 2 ** 30,
      hardCount: 10_000,
      hardBytes: 10 * 2 ** 30,
      perClientAfterSoft: 2,
    });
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
