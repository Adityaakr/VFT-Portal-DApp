import { useEffect, useState } from 'react'
import { EXPLORER } from '@/lib/consts'
import { useAuth } from './use-auth'
import { walletBalances } from '@/lib/indexer/schemas'

const endpoint = EXPLORER.BACK

export type Balances = {
	address: string
	balance: string
	coin: {
		id: `0x${string}`
	}
}

const PAGE_SIZE = 200
/** Upper bound on pages per wallet, so one account can never make the page download without end. */
const MAX_PAGES = 10

// The indexer filters by wallet (and by coin when one is asked for); nothing is filtered client-side.
const QUERY = `query WalletBalances($where: AccountBalanceWhereInput!, $limit: Int!, $offset: Int!) {
  accountBalances(where: $where, orderBy: id_ASC, limit: $limit, offset: $offset) {
    address
    balance
    coin {
      id
      name
    }
  }
}`

async function fetchPage(where: Record<string, unknown>, limit: number, offset: number): Promise<Balances[]> {
	const response = await fetch(endpoint, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ query: QUERY, variables: { where, limit, offset } }),
		cache: 'no-store',
	})
	const { data } = await response.json()
	const parsed = walletBalances.safeParse(data)
	if (!parsed.success) throw new Error('The explorer sent balances in an unexpected shape')
	return parsed.data.accountBalances
}

/**
 * Balances of the connected wallet. With `coinId` only that coin's balance is fetched (one row);
 * without it the wallet's balances are read page by page.
 */
export const useFetchBalances = (trigger?: boolean, coinId?: string) => {
	const [balances, setBalances] = useState<Balances[]>([])
	const { walletAccount } = useAuth()
	const address = walletAccount?.decodedAddress

	useEffect(() => {
		let cancelled = false

		const getBalancesData = async () => {
			if (!address) {
				setBalances([])
				return
			}
			try {
				const where = coinId ? { address_eq: address, coin: { id_eq: coinId } } : { address_eq: address }
				const rows: Balances[] = []
				for (let page = 0; page < (coinId ? 1 : MAX_PAGES); page++) {
					const batch = await fetchPage(where, coinId ? 1 : PAGE_SIZE, page * PAGE_SIZE)
					rows.push(...batch)
					if (batch.length < PAGE_SIZE) break
				}
				if (!cancelled) setBalances(rows)
			} catch (error) {
				console.error(error)
			}
		}

		getBalancesData()
		return () => {
			cancelled = true
		}
	}, [address, trigger, coinId])

	return { balances }
}
