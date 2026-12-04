import { useEffect, useState } from 'react'
import { HexString } from '@gear-js/api'
import { CURVE_ENABLED, EXPLORER } from '@/lib/consts'
import { coinList } from '@/lib/indexer/schemas'

const endpoint = EXPLORER.BACK

export interface Token {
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
	circulatingSupply: string
	kind?: 'CLASSIC' | 'CURVE'
	curveLaunch?: { status: string; progressBps: number } | null
}

export type CoinFilter = 'all' | 'curve' | 'graduated' | 'classic'

/** Curve fields exist only on indexers that run the launchpad migration. */
const curveFieldsEnabled = () => CURVE_ENABLED

const FILTER_WHERE: Record<CoinFilter, string> = {
	all: '',
	curve: 'kind_eq: CURVE, curveLaunch: { status_in: [TRADING, STUCK, READY, GRADUATING] }',
	graduated: 'curveLaunch: { status_eq: GRADUATED }',
	classic: 'kind_eq: CLASSIC',
}

export const useFetchCoins = (limit = 20, offset = 0, searchQuery = '', filter: CoinFilter = 'all') => {
	const [totalCoins, setTotalCoins] = useState(0)
	const [tokenData, setTokenData] = useState<Token[]>([])

	const normalizedSearchQuery = searchQuery.trim()
	const hasSearchQuery = normalizedSearchQuery.length > 0
	const searchDefinition = hasSearchQuery ? ', $search: String!' : ''
	const curve = curveFieldsEnabled()
	const conditions = [
		hasSearchQuery ? 'name_containsInsensitive: $search' : '',
		curve ? FILTER_WHERE[filter] : '',
	].filter(Boolean)
	const whereClause = conditions.length ? `, where: { ${conditions.join(', ')} }` : ''
	const curveFields = curve ? 'kind\n            curveLaunch { status progressBps }' : ''

	const query = `query FetchCoins($limit: Int!, $offset: Int!${searchDefinition}) {
        coins(limit: $limit, offset: $offset, orderBy: id_ASC${whereClause}) {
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
            holders
            circulatingSupply
            ${curveFields}
        }
		coinsConnection(orderBy: id_ASC${whereClause}) {
			totalCount
		}
    }`
	const variables = hasSearchQuery
		? { limit, offset, search: normalizedSearchQuery }
		: { limit, offset }

	// A string, so the effect re-runs exactly when the request changes.
	const body = JSON.stringify({ query, variables })

	useEffect(() => {
		const fetchCoins = async () => {
			try {
				const response = await fetch(endpoint, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body,
				})
				const { data } = await response.json()
				const parsed = coinList.safeParse(data)
				if (!parsed.success) throw new Error('The explorer sent the coin list in an unexpected shape')

				setTotalCoins(parsed.data.coinsConnection.totalCount)
				setTokenData(parsed.data.coins)
			} catch (error) {
				console.error('Failed to fetch coins:', error)
			}
		}

		fetchCoins()
	}, [body])

	return { tokenData, totalCoins }
}
