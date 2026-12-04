/**
 * Shapes of every indexer response the app renders (audit P4C-11: responses were used unchecked,
 * so one malformed numeric string such as `initialSupply: "abc"` threw in `BigInt()` while
 * rendering and took the page down). Numbers that reach `BigInt()` must be plain decimal strings.
 * In lists a malformed row is dropped and the rest still render; a malformed single record is
 * treated as missing.
 */
import { z } from 'zod'
import type { HexString } from '@gear-js/api'

/** An unsigned integer up to u256 as a decimal string: exactly what `BigInt()` accepts. */
export const uint = z.string().regex(/^\d{1,78}$/, 'not an unsigned integer')
const int = z.number().int().safe()
const count = int.nonnegative()
const isoDate = z.string().refine((s) => Number.isFinite(Date.parse(s)), 'not a date')
export const hexId = z
	.string()
	.regex(/^0x[0-9a-fA-F]{64}$/, 'not a 32-byte id')
	.transform((s) => s as HexString)
const optional = z
	.string()
	.nullish()
	.transform((v) => v ?? undefined)

/** An array whose malformed items are dropped (and counted in the console) instead of failing the list. */
export function lenientArray<T extends z.ZodType>(item: T, what: string) {
	return z.array(z.unknown()).transform((rows) => {
		const out: z.output<T>[] = []
		for (const row of rows) {
			const parsed = item.safeParse(row)
			if (parsed.success) out.push(parsed.data)
		}
		if (out.length < rows.length) console.warn(`indexer: dropped ${rows.length - out.length} malformed ${what} row(s)`)
		return out
	})
}

// ---------------------------------------------------------------- coins

const coin = z.object({
	id: hexId,
	name: z.string(),
	symbol: z.string(),
	description: z.string(),
	decimals: int.min(0).max(255),
	image: z
		.string()
		.nullable()
		.transform((v) => v ?? ''),
	distributed: uint,
	initialSupply: uint,
	maxSupply: uint,
	circulatingSupply: uint,
	minted: uint,
	burned: uint,
	holders: count,
	admins: z.array(z.string().transform((s) => s as HexString)),
	createdBy: hexId,
	website: optional,
	twitter: optional,
	telegram: optional,
	discord: optional,
	tokenomics: optional,
	kind: z.enum(['CLASSIC', 'CURVE']).optional(),
})

/** `coinById` on the token page (server and client). */
export const tokenPageCoin = coin.pick({
	description: true,
	decimals: true,
	distributed: true,
	image: true,
	id: true,
	name: true,
	symbol: true,
	telegram: true,
	twitter: true,
	website: true,
	discord: true,
	tokenomics: true,
	initialSupply: true,
	maxSupply: true,
	createdBy: true,
	minted: true,
	burned: true,
	circulatingSupply: true,
	holders: true,
})
export const sendPageCoin = coin.pick({ admins: true, decimals: true, id: true, initialSupply: true, maxSupply: true, name: true, symbol: true })
export const burnPageCoin = coin.pick({ admins: true, decimals: true, id: true, name: true, symbol: true, createdBy: true })

/** `{ data: { coinById } }` from a raw GraphQL response, or null when missing or malformed. */
export function coinByIdFrom<T extends z.ZodType>(schema: T, json: unknown): z.output<T> | null {
	const raw = (json as { data?: { coinById?: unknown } } | null)?.data?.coinById
	if (raw == null) return null
	const parsed = schema.safeParse(raw)
	if (!parsed.success) console.warn('indexer: malformed coinById', parsed.error.issues.slice(0, 3))
	return parsed.success ? parsed.data : null
}

const coinListRow = coin
	.pick({
		description: true,
		decimals: true,
		distributed: true,
		image: true,
		id: true,
		name: true,
		symbol: true,
		initialSupply: true,
		maxSupply: true,
		admins: true,
		holders: true,
		circulatingSupply: true,
		kind: true,
	})
	.extend({ curveLaunch: z.object({ status: z.string(), progressBps: int }).nullish() })

export const coinList = z.object({
	coins: lenientArray(coinListRow, 'coin'),
	coinsConnection: z.object({ totalCount: count }),
})

const myCoinRow = z.object({
	balance: uint,
	address: z.string(),
	id: z.string(),
	coin: coinListRow
		.omit({ curveLaunch: true })
		.extend({ createdBy: hexId, curveLaunch: z.object({ status: z.string() }).nullish() }),
})

export const myCoins = z.object({
	accountBalances: lenientArray(myCoinRow, 'balance'),
	accountBalancesConnection: z.object({ totalCount: count }),
})

export const walletBalances = z.object({
	accountBalances: lenientArray(z.object({ address: z.string(), balance: uint, coin: z.object({ id: hexId }) }), 'balance'),
})

// ---------------------------------------------------------------- curve board

const boardRow = z.object({
	id: hexId,
	creator: z.string(),
	status: z.string(),
	v0: uint,
	t0: uint,
	curveSupply: uint,
	priceE18: uint,
	progressBps: int,
	tradeCount: count,
	volumeVara: uint,
	createdAt: isoDate,
	updatedAt: isoDate,
	graduatedAt: isoDate.nullable(),
	pair: z.string().nullable(),
	poolVara: uint.nullable(),
	coin: z.object({
		name: z.string(),
		symbol: z.string(),
		image: z.string().nullable(),
		description: z.string(),
		holders: count,
		website: z.string().nullable(),
		twitter: z.string().nullable(),
		telegram: z.string().nullable(),
		discord: z.string().nullable(),
	}),
	spark: z.array(z.object({ close: uint })),
	before: z.array(z.object({ priceAfterE18: uint })),
	ath: z.array(z.object({ high: uint })),
	/** This launch's hourly candles of the last 24 hours: its own volume and trade count. */
	day: z.array(z.object({ volumeVara: uint, trades: count })),
})

const side = z.enum(['BUY', 'SELL'])

const boardTrade = z.object({
	id: z.string(),
	side,
	trader: z.string(),
	vara: uint,
	tokens: uint,
	timestamp: isoDate,
	launch: z.object({ id: hexId, coin: z.object({ symbol: z.string(), image: z.string().nullable() }) }),
})

export const board = z.object({
	curveLaunches: lenientArray(boardRow, 'launch'),
	recent: lenientArray(boardTrade, 'trade'),
})

export type BoardRow = z.output<typeof boardRow>
export type BoardTrade = z.output<typeof boardTrade>

// ---------------------------------------------------------------- token page market data

const tokenTrade = z.object({
	seq: count,
	side,
	trader: z.string(),
	vara: uint,
	tokens: uint,
	priceAfterE18: uint,
	timestamp: isoDate,
})

const holderRow = z.object({ address: z.string(), balance: uint })

export const tokenMarket = z.object({
	curveLaunchById: z
		.object({
			createdAt: isoDate,
			v0: uint,
			t0: uint,
			curveSupply: uint,
			priceE18: uint,
			volumeVara: uint,
			tradeCount: count,
			ath: z.array(z.object({ high: uint })),
			before: z.array(z.object({ priceAfterE18: uint })),
		})
		.nullable(),
	coinById: z.object({ holders: count, excludedHolders: z.array(z.string()) }).nullable(),
	curveTrades: lenientArray(tokenTrade, 'trade'),
	accountBalances: lenientArray(holderRow, 'holder'),
})

export type TokenTrade = z.output<typeof tokenTrade>
export type HolderRow = z.output<typeof holderRow>

const candle = z.object({ bucketStart: isoDate, open: uint, high: uint, low: uint, close: uint, volumeVara: uint })

export const candles = z.object({
	curveLaunchById: z.object({ v0: uint, t0: uint }).nullable(),
	curveCandles: lenientArray(candle, 'candle'),
})
