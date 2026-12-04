import { CURVE_ENABLED, EXPLORER } from '@/lib/consts'
import { HexString } from '@gear-js/api'
import { useEffect, useState } from 'react'
import { useAuth } from './use-auth'
import { myCoins } from '@/lib/indexer/schemas'

const endpoint = EXPLORER.BACK

export type Token = {
	description: string
	decimals: number
	distributed: string
	image: string
	id: `0x${string}`
	name: string
	symbol: string
	initialSupply: string
	maxSupply: string
	admins: HexString[]
	holders: number
	createdBy: string
	circulatingSupply: string
	balance: string
	address: string
	isAdmin: boolean
	/** A curve token that has not graduated: it cannot be sent between wallets yet. */
	transferLocked: boolean
}

export type Balance = {
	balance: string
	address: string
	id: string
	coin: Omit<Token, 'balance' | 'address' | 'isAdmin' | 'transferLocked'> & {
		createdBy: string
		kind?: 'CLASSIC' | 'CURVE'
		curveLaunch?: { status: string } | null
	}
}

export type FetchCoinsResponse = {
	data: {
		accountBalances: Balance[]
		accountBalancesConnection: {
			totalCount: number
		}
	}
}

// Curve fields exist only on indexers that run the launchpad migration.
const curveFields = CURVE_ENABLED ? 'kind\n        curveLaunch { status }' : ''

// The wallet's own rows only: tokens it holds, plus tokens it created (even at a zero balance).
// The indexer filters, searches and paginates; the page never sees other wallets' balances.
const QUERY = `query FetchMyCoins($where: AccountBalanceWhereInput!, $limit: Int!, $offset: Int!) {
    accountBalances(where: $where, orderBy: [coin_timestamp_DESC, id_ASC], limit: $limit, offset: $offset) {
      balance
      address
      id
      coin {
        description
        decimals
        distributed
        image
        id
        name
        symbol
        initialSupply
        maxSupply
        admins
        createdBy
        holders
        circulatingSupply
        ${curveFields}
      }
    }
    accountBalancesConnection(orderBy: id_ASC, where: $where) {
      totalCount
    }
  }`

const MAX_PAGE_SIZE = 100

export const useFetchMyCoins = (limit = 20, offset = 0, searchQuery = '') => {
	const [totalCoins, setTotalCoins] = useState(0)
	const [tokenData, setTokenData] = useState<Token[]>([])
	const { walletAccount } = useAuth()
	const walletAddress = walletAccount?.decodedAddress
	const search = searchQuery.trim()

	useEffect(() => {
		let cancelled = false

		const getTokenData = async () => {
			if (!walletAddress) {
				setTokenData([])
				setTotalCoins(0)
				return
			}
			const byName = search ? { name_containsInsensitive: search } : {}
			const where = {
				address_eq: walletAddress,
				balance_gt: '0',
				...(search ? { coin: byName } : {}),
				OR: [{ address_eq: walletAddress, coin: { createdBy_eq: walletAddress, ...byName } }],
			}
			try {
				const response = await fetch(endpoint, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						query: QUERY,
						variables: { where, limit: Math.min(Math.max(limit, 1), MAX_PAGE_SIZE), offset: Math.max(offset, 0) },
					}),
				})
				const json = (await response.json()) as { data?: unknown }
				if (cancelled) return
				const parsed = myCoins.safeParse(json.data)
				if (!parsed.success) throw new Error('The explorer sent the wallet’s coins in an unexpected shape')
				const data = parsed.data

				setTotalCoins(data.accountBalancesConnection.totalCount)
				setTokenData(
					data.accountBalances.map(({ coin: { kind, curveLaunch, ...coin }, balance, address }) => ({
						...coin,
						balance,
						address,
						isAdmin: coin.admins.includes(walletAddress),
						transferLocked: kind === 'CURVE' && curveLaunch?.status !== 'GRADUATED',
					}))
				)
			} catch (error) {
				console.error(error)
			}
		}

		getTokenData()
		return () => {
			cancelled = true
		}
	}, [walletAddress, search, limit, offset])

	return { tokenData, totalCoins }
}
