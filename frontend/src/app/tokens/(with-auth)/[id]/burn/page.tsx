import { notFound } from 'next/navigation'

import { BurnCoin } from '@/components/sections/tokens/burn/burn'
import { serverIndexerFetch } from '@/lib/indexer/server'
import { HexString } from '@gear-js/api'

async function getData(id: string) {
	const query = `query TokenById($id: String!) {
        coinById(id: $id) {
			admins
			decimals
			id
			name
			symbol
			createdBy
          }
      }`

	return serverIndexerFetch(query, { id })
}

type ITokenResponse = {
	data: {
		coinById: {
			admins: HexString[]
			decimals: number
			id: HexString
			name: string
			symbol: string
			createdBy: HexString
		}
	}
}

export default async function Page(props: { params: Promise<{ id: string }> }) {
	const params = await props.params

	const { id } = params

	const data = (await getData(id)) as ITokenResponse

	if (!data || !data.data.coinById) return notFound()

	const {
		data: { coinById },
	} = data

	return (
		<div className="container">
			<BurnCoin token={coinById} />
		</div>
	)
}
