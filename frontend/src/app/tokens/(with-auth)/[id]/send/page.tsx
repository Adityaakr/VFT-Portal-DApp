import { SendCoin } from '@/components/sections/tokens/send/send'
import { serverIndexerFetch } from '@/lib/indexer/server'
import { isProgramId } from '@/lib/program-id'
import { coinByIdFrom, sendPageCoin } from '@/lib/indexer/schemas'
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

export default async function Page(props: { params: Promise<{ id: string }> }) {
	const params = await props.params

	const { id } = params
	// Not a program id: nothing to look up, and no query reaches the indexer (re-check RCF-07).
	if (!isProgramId(id)) return notFound()

	const coinById = coinByIdFrom(sendPageCoin, await getData(id))

	if (!coinById) return notFound()

	return (
		<div className="container">
			<SendCoin token={coinById} />
		</div>
	)
}
