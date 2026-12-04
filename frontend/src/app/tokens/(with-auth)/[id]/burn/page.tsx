import { notFound } from 'next/navigation'

import { BurnCoin } from '@/components/sections/tokens/burn/burn'
import { serverIndexerFetch } from '@/lib/indexer/server'
import { coinByIdFrom, burnPageCoin } from '@/lib/indexer/schemas'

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

export default async function Page(props: { params: Promise<{ id: string }> }) {
	const params = await props.params

	const { id } = params

	const coinById = coinByIdFrom(burnPageCoin, await getData(id))

	if (!coinById) return notFound()

	return (
		<div className="container">
			<BurnCoin token={coinById} />
		</div>
	)
}
