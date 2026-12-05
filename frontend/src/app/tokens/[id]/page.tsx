import { Token } from '@/components/sections/tokens/single-token/single-token'
import { notFound } from 'next/navigation'
import { CURVE_ENABLED } from '@/lib/consts'
import { serverIndexerFetch } from '@/lib/indexer/server'
import { isProgramId } from '@/lib/program-id'
import { coinByIdFrom, tokenPageCoin } from '@/lib/indexer/schemas'
import { ChainToken } from '@/components/sections/tokens/curve/chain-token'

async function getData(id: string) {
	const query = `query TokenById($id: String!) {
        coinById(id: $id) {
            description
            decimals
            distributed
            image
            id
            name
            symbol
			telegram
			twitter
			website
			discord
			tokenomics
			initialSupply
			maxSupply
			createdBy
			minted
			burned
			circulatingSupply
			holders
          }
      }`

	return serverIndexerFetch(query, { id })
}

export default async function Page(props: { params: Promise<{ id: string }> }) {
	const params = await props.params

	const { id } = params
	// Not a program id: nothing to look up, and no query reaches the indexer (re-check RCF-07).
	if (!isProgramId(id)) return notFound()

	const curveEnabled = CURVE_ENABLED
	// Without the launchpad, behave exactly as before (indexer errors surface to the error page).
	const json = curveEnabled ? await getData(id).catch(() => null) : await getData(id)
	// A missing or malformed record (audit P4C-11) is treated alike: curve tokens fall back to the chain.
	const coinById = coinByIdFrom(tokenPageCoin, json)

	if (!coinById) {
		// Curve tokens exist on chain before the indexer has seen them.
		if (curveEnabled) {
			return (
				<div className="container xl:max-w-[1440px]">
					<ChainToken id={id} />
				</div>
			)
		}
		return notFound()
	}

	return (
		<div className="container xl:max-w-[1440px]">
			<Token token={coinById} />
		</div>
	)
}
