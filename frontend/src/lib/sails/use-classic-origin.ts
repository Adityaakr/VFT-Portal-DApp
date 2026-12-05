'use client'

import { useApi } from '@gear-js/react-hooks'
import { useQueries } from '@tanstack/react-query'
import { QueryBuilder, ZERO_ADDRESS } from 'sails-js'

import { CLASSIC, CONTRACT_ADDRESS } from '@/lib/consts'
import { classicOrigin, type ClassicOrigin } from '@/lib/classic/legacy'
import { SailsProgram as FactoryProgram } from './meme-factory'

/**
 * `MemeFactory.MemeIdOf(address)`: the new Classic factory's bounded lookup (re-check RCC-10).
 * Hand-written because `meme-factory.ts` is generated from the live factory's interface, which
 * does not have it.
 */
function memeIdOf(factory: FactoryProgram, token: `0x${string}`): QueryBuilder<number | string | bigint | null> {
	return new QueryBuilder<number | string | bigint | null>(
		factory.api,
		factory.registry,
		factory.programId,
		'MemeFactory',
		'MemeIdOf',
		token,
		'[u8;32]',
		'Option<u64>'
	)
}

/**
 * Whether a factory lists `token`. A factory with `MemeIdOf` (the new Classic factory) answers in
 * bounded gas; one without it (the live factory and older ones) refuses the unknown query, and
 * then its whole `IdToAddress` list is read, which grows with every token it made.
 */
export async function factoryListsToken(
	token: string,
	byAddress: () => Promise<number | string | bigint | null | undefined>,
	wholeList: () => Promise<Array<[unknown, unknown]>>
): Promise<boolean> {
	try {
		const id = await byAddress()
		return id !== null && id !== undefined
	} catch {
		const pairs = await wholeList()
		return pairs.some(([, address]) => String(address).toLowerCase() === token.toLowerCase())
	}
}

/**
 * Which Classic factory made `token` (audit M-12, P3-10): the old factories and the current one
 * are asked whether they list it, read-only. Undefined while the answers load.
 */
export function useClassicOrigin(token: `0x${string}`, enabled = true): ClassicOrigin | undefined {
	const { api, isApiReady } = useApi()
	const legacy = CLASSIC.LEGACY_FACTORIES
	const factories = [...new Set([...legacy, CONTRACT_ADDRESS.ADDRESS.toLowerCase() as `0x${string}`])]
	const lists = useQueries({
		queries: factories.map((factory) => ({
			queryKey: ['classic-factory-lists', factory, token.toLowerCase()],
			enabled: enabled && isApiReady && !!api,
			staleTime: 300_000,
			retry: 1,
			queryFn: async () => {
				const program = new FactoryProgram(api!, factory)
				const listed = await factoryListsToken(
					token,
					() => memeIdOf(program, token).withAddress(ZERO_ADDRESS).call(),
					() => program.memeFactory.idToAddress().withAddress(ZERO_ADDRESS).call()
				)
				return listed ? [token.toLowerCase()] : []
			},
		})),
	})
	// A lookup that failed counts as not listing the token; one still loading leaves the answer open.
	if (!enabled || lists.some((q) => q.isPending)) return undefined
	return classicOrigin(
		token,
		factories.map((factory, i) => ({ factory, tokens: lists[i].data })),
		legacy
	)
}
