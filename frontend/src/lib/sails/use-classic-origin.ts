'use client'

import { useApi } from '@gear-js/react-hooks'
import { useQueries } from '@tanstack/react-query'
import { ZERO_ADDRESS } from 'sails-js'

import { CLASSIC, CONTRACT_ADDRESS } from '@/lib/consts'
import { classicOrigin, type ClassicOrigin } from '@/lib/classic/legacy'
import { SailsProgram as FactoryProgram } from './meme-factory'

/**
 * Which Classic factory made `token` (audit M-12, P3-10): the old factories and the current one
 * are asked for their `IdToAddress` lists, read-only. Undefined while the lists load.
 */
export function useClassicOrigin(token: `0x${string}`, enabled = true): ClassicOrigin | undefined {
	const { api, isApiReady } = useApi()
	const legacy = CLASSIC.LEGACY_FACTORIES
	const factories = [...new Set([...legacy, CONTRACT_ADDRESS.ADDRESS.toLowerCase() as `0x${string}`])]
	const lists = useQueries({
		queries: factories.map((factory) => ({
			queryKey: ['classic-factory-tokens', factory],
			enabled: enabled && isApiReady && !!api,
			staleTime: 300_000,
			retry: 1,
			queryFn: async () => {
				const pairs = await new FactoryProgram(api!, factory).memeFactory.idToAddress().withAddress(ZERO_ADDRESS).call()
				return pairs.map(([, address]) => String(address).toLowerCase())
			},
		})),
	})
	// A list that failed counts as not listing the token; one still loading leaves the answer open.
	if (!enabled || lists.some((q) => q.isPending)) return undefined
	return classicOrigin(
		token,
		factories.map((factory, i) => ({ factory, tokens: lists[i].data })),
		legacy
	)
}
