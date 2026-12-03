import {
  ConcurrencyGate,
  DailyCaps,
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

describe('DailyCaps', () => {
  it('caps the number of uploads per day', () => {
    const d = new DailyCaps(2, 1000);
    expect(d.tryReserve(1, DAY)).toBe(true);
    expect(d.exhausted(DAY)).toBe(false);
    expect(d.tryReserve(1, DAY)).toBe(true);
    expect(d.exhausted(DAY)).toBe(true);
    expect(d.tryReserve(1, DAY)).toBe(false);
    expect(d.usage(DAY)).toEqual({ count: 2, bytes: 2 });
  });

  it('caps the total bytes per day and books nothing on a refusal', () => {
    const d = new DailyCaps(100, 1000);
    expect(d.tryReserve(600, DAY)).toBe(true);
    expect(d.tryReserve(401, DAY)).toBe(false);
    expect(d.usage(DAY)).toEqual({ count: 1, bytes: 600 });
    expect(d.tryReserve(400, DAY)).toBe(true);
    expect(d.exhausted(DAY)).toBe(true);
  });

  it('starts again on the next UTC day', () => {
    const d = new DailyCaps(1, 1000);
    expect(d.tryReserve(10, Date.UTC(2026, 0, 15, 23, 59, 59))).toBe(true);
    expect(d.tryReserve(10, Date.UTC(2026, 0, 15, 23, 59, 59, 999))).toBe(
      false,
    );
    expect(d.tryReserve(10, Date.UTC(2026, 0, 16, 0, 0, 0))).toBe(true);
  });

  it('refunds a failed upload, but not into another day', () => {
    const d = new DailyCaps(1, 1000);
    expect(d.tryReserve(10, DAY)).toBe(true);
    d.refund(10, DAY, DAY + 5);
    expect(d.usage(DAY + 5)).toEqual({ count: 0, bytes: 0 });
    expect(d.tryReserve(10, DAY)).toBe(true);
    const nextDay = DAY + 24 * 3600_000;
    expect(d.tryReserve(20, nextDay)).toBe(true);
    d.refund(10, DAY, nextDay);
    expect(d.usage(nextDay)).toEqual({ count: 1, bytes: 20 });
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
