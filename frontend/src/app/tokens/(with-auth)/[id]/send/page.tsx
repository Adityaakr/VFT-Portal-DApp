import { SendCoin } from '@/components/sections/tokens/send/send'
import { serverIndexerFetch } from '@/lib/indexer/server'
import { HexString } from '@gear-js/api'
import { notFound } from 'next/navigation'

async function getData(id: string) {
	const query = `query TokenById($id: String!) {
        coinById(id: $id) {
			admins
			decimals
			id
			initialSupply
			maxSupply
			name
			symbol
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
			initialSupply: string
			maxSupply: string
			name: string
			symbol: string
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
			<SendCoin token={coinById} />
		</div>
	)
}
