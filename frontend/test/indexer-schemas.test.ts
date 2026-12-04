import { describe, expect, it, vi } from 'vitest'

import { board, coinByIdFrom, coinList, tokenMarket, tokenPageCoin, uint } from '@/lib/indexer/schemas'
import { curveMeta } from '@/lib/curve/meta'

const ID = `0x${'a'.repeat(64)}`
const coin = (over: Record<string, unknown> = {}) => ({
	description: 'd',
	decimals: 12,
	distributed: '0',
	image: null,
	id: ID,
	name: 'Pepe',
	symbol: 'PEPE',
	initialSupply: '1000',
	maxSupply: '2000',
	admins: [ID],
	holders: 3,
	circulatingSupply: '1000',
	kind: 'CLASSIC',
	curveLaunch: null,
	...over,
})

describe('P4C-11: indexer responses are checked before rendering', () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {})

	it('accepts only plain unsigned integers where BigInt() will run', () => {
		for (const ok of ['0', '123', '9'.repeat(78)]) expect(uint.safeParse(ok).success, ok).toBe(true)
		for (const bad of ['abc', '-1', '1e5', '1.5', '', ' 1', '0x10', '9'.repeat(79)]) expect(uint.safeParse(bad).success, bad).toBe(false)
	})

	it('drops a malformed coin row (initialSupply "abc") and keeps the rest of the list', () => {
		const parsed = coinList.parse({ coins: [coin(), coin({ initialSupply: 'abc' }), coin({ id: 'nope' })], coinsConnection: { totalCount: 3 } })
		expect(parsed.coins).toHaveLength(1)
		expect(() => BigInt(parsed.coins[0].initialSupply)).not.toThrow()
		expect(parsed.coins[0].image).toBe('')
	})

	it('treats a malformed coinById as missing, on the server pages and in the client hook', () => {
		const tokenCoin = { ...coin(), createdBy: ID, minted: '0', burned: '0', telegram: null, twitter: 'https://x.com/a', website: null, discord: null, tokenomics: null }
		expect(coinByIdFrom(tokenPageCoin, { data: { coinById: tokenCoin } })?.twitter).toBe('https://x.com/a')
		expect(coinByIdFrom(tokenPageCoin, { data: { coinById: { ...tokenCoin, maxSupply: 'abc' } } })).toBeNull()
		expect(coinByIdFrom(tokenPageCoin, { data: { coinById: null } })).toBeNull()
		expect(coinByIdFrom(tokenPageCoin, null)).toBeNull()
	})

	it('drops malformed board rows and trades instead of failing the board', () => {
		const row = {
			id: ID, creator: ID, status: 'TRADING', v0: '1', t0: '2', curveSupply: '1', priceE18: '1', progressBps: 0, tradeCount: 0,
			volumeVara: '0', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', graduatedAt: null, pair: null, poolVara: null,
			coin: { name: 'n', symbol: 's', image: null, description: '', holders: 0, website: null, twitter: null, telegram: null, discord: null },
			spark: [], before: [], ath: [], day: [],
		}
		const trade = { id: 't', side: 'BUY', trader: ID, vara: '1', tokens: '1', timestamp: '2026-12-01T00:00:00Z', launch: { id: ID, coin: { symbol: 's', image: null } } }
		const parsed = board.parse({ curveLaunches: [row, { ...row, priceE18: 'NaN' }], recent: [trade, { ...trade, vara: '1e30' }, { ...trade, side: 'HOLD' }] })
		expect(parsed.curveLaunches).toHaveLength(1)
		expect(parsed.recent).toHaveLength(1)
		expect(tokenMarket.safeParse({ curveLaunchById: null, coinById: null, curveTrades: [], accountBalances: [{ address: ID, balance: 'x' }] }).data?.accountBalances).toEqual([])
	})

	it('shows a curve token’s on-chain name and symbol, not the indexer’s copy', () => {
		const shown = curveMeta({ name: 'Indexer Name', symbol: 'IDX', description: 'a‮b' }, { name: 'Chain Name', symbol: 'CHN' })
		expect(shown).toMatchObject({ name: 'Chain Name', symbol: 'CHN', description: 'ab' })
		expect(curveMeta({ name: 'Indexer', symbol: 'IDX' }, undefined)).toMatchObject({ name: 'Indexer', symbol: 'IDX' })
	})
})
