'use client'

import { useApi } from '@gear-js/react-hooks'
import { useQuery } from '@tanstack/react-query'
import { ZERO_ADDRESS } from 'sails-js'

import type { ClassicRoles } from '@/lib/classic/powers'
import { SailsProgram } from './meme-ft'

/** The live role holders and supplies of a Classic token, read from the token program itself. */
export function useClassicRoles(id: `0x${string}`, enabled = true) {
	const { api, isApiReady } = useApi()
	return useQuery({
		queryKey: ['classic-roles', id],
		enabled: enabled && isApiReady && !!api,
		staleTime: 60_000,
		retry: 1,
		queryFn: async (): Promise<ClassicRoles> => {
			const vft = new SailsProgram(api!, id).vft
			const [admins, minters, burners, maxSupply, totalSupply] = await Promise.all([
				vft.admins().withAddress(ZERO_ADDRESS).call(),
				vft.minters().withAddress(ZERO_ADDRESS).call(),
				vft.burners().withAddress(ZERO_ADDRESS).call(),
				vft.maxSupply().withAddress(ZERO_ADDRESS).call(),
				vft.totalSupply().withAddress(ZERO_ADDRESS).call(),
			])
			const hex = (a: unknown) => String(a).toLowerCase()
			return {
				admins: admins.map(hex),
				minters: minters.map(hex),
				burners: burners.map(hex),
				maxSupply: BigInt(maxSupply),
				totalSupply: BigInt(totalSupply),
			}
		},
	})
}

/**
 * The code id of a program, read from the chain (re-check RCF-08). `null` when it cannot be read,
 * `undefined` while loading.
 */
export function useProgramCodeId(id: `0x${string}`, enabled = true): string | null | undefined {
	const { api, isApiReady } = useApi()
	const q = useQuery({
		queryKey: ['program-code-id', id],
		enabled: enabled && isApiReady && !!api,
		staleTime: 300_000,
		retry: 1,
		queryFn: async () => String(await api!.program.codeId(id)).toLowerCase(),
	})
	if (q.isError) return null
	return q.data
}
