import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { BOARD_POLL_MS, RECENT_TRADES, dayBucketsFrom, deriveBoard, trendScore, type BoardRow } from '@/lib/curve/market'

const VARA = '1000000000000'
const now = Date.parse('2026-12-04T12:30:00Z')

const row = (id: string, day: BoardRow['day']): BoardRow => ({
	id: `0x${id}`,
	creator: '0x',
	status: 'TRADING',
	v0: '1000',
	t0: '1000',
	curveSupply: '800',
	priceE18: '1000000000000000000',
	progressBps: 0,
	tradeCount: 0,
	volumeVara: '0',
	createdAt: '2026-12-01T00:00:00Z',
	updatedAt: '2026-12-04T12:00:00Z',
	graduatedAt: null,
	pair: null,
	poolVara: null,
	coin: { name: id, symbol: id, image: null, description: '', holders: 1, website: null, twitter: null, telegram: null, discord: null },
	spark: [],
	before: [],
	ath: [],
	day,
})

describe('P4C-10 / P5-10: board numbers come from each launch’s own data', () => {
	it('sums a launch’s own hourly candles for 24h volume and trades', () => {
		const [a] = deriveBoard([row('A', [{ volumeVara: `${5}${VARA.slice(1)}`, trades: 3 }, { volumeVara: VARA, trades: 2 }])], now)
		expect(a.vol24h).toBe(6)
		expect(a.trades24h).toBe(5)
	})

	it('one token’s self-trading cannot zero another token’s figures', () => {
		const spam = row('SPAM', [{ volumeVara: VARA, trades: 100_000 }])
		const honest = row('HONEST', [{ volumeVara: `${42}${VARA.slice(1)}`, trades: 7 }])
		const [, h] = deriveBoard([spam, honest], now)
		expect(h.trades24h).toBe(7)
		expect(h.vol24h).toBe(42)
	})

	it('trending ranks by volume, so trade count alone does not lift a token', () => {
		const t = { updatedAt: new Date(now).toISOString() }
		expect(trendScore({ ...t, vol24h: 10 }, now)).toBeGreaterThan(trendScore({ ...t, vol24h: 1 }, now))
		const [many, big] = deriveBoard([row('M', [{ volumeVara: VARA, trades: 5000 }]), row('B', [{ volumeVara: `${50}${VARA.slice(1)}`, trades: 2 }])], now)
		expect(trendScore(big, now)).toBeGreaterThan(trendScore(many, now))
	})

	it('asks for 24 hourly buckets, a short trade feed and polls every 30 s', () => {
		expect(dayBucketsFrom(now)).toBe('2026-12-03T13:00:00.000Z')
		expect(RECENT_TRADES).toBeLessThanOrEqual(50)
		expect(BOARD_POLL_MS).toBeGreaterThanOrEqual(30_000)
		const src = readFileSync(`${__dirname}/../src/lib/curve/market.ts`, 'utf8')
		expect(src).not.toMatch(/limit: 5000/)
	})
})
