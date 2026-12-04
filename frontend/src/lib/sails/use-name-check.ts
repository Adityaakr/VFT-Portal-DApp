'use client'

import { useApi } from '@gear-js/react-hooks'
import { useQuery } from '@tanstack/react-query'
import { ZERO_ADDRESS } from 'sails-js'
import { useMemo } from 'react'

import { CURVE_ENABLED, LAUNCHPAD } from '@/lib/consts'
import { useDebounce } from '@/lib/hooks/use-debounce'
import { nameOk, nameReserved, symbolOk, symbolReserved } from '@/lib/curve/launch-rules'
import { LaunchpadProgram } from './launchpad'

/**
 * Live "already taken" checks for the create form: the launchpad's `name_taken` and
 * `symbol_taken`, which compare up to look-alikes. Only well-formed, unreserved values are sent;
 * the form's own rules report the rest. A failed lookup reports nothing (the launch's gas estimate
 * still refuses a taken name before anything is signed).
 */
export function useLaunchNameCheck(name: string, symbol: string, enabled: boolean) {
	const { api, isApiReady } = useApi()
	const program = useMemo(
		() => (enabled && CURVE_ENABLED && api && isApiReady ? new LaunchpadProgram(api, LAUNCHPAD.ADDRESS) : undefined),
		[api, isApiReady, enabled]
	)
	const debouncedName = useDebounce(name, 400)
	const debouncedSymbol = useDebounce(symbol, 400)

	const nameQuery = useQuery({
		queryKey: ['launch-name-taken', LAUNCHPAD.ADDRESS, debouncedName],
		enabled: !!program && nameOk(debouncedName) && !nameReserved(debouncedName),
		staleTime: 15_000,
		retry: false,
		queryFn: () => program!.launchpad.nameTaken(debouncedName).withAddress(ZERO_ADDRESS).call(),
	})
	const symbolQuery = useQuery({
		queryKey: ['launch-symbol-taken', LAUNCHPAD.ADDRESS, debouncedSymbol],
		enabled: !!program && symbolOk(debouncedSymbol) && !symbolReserved(debouncedSymbol),
		staleTime: 15_000,
		retry: false,
		queryFn: () => program!.launchpad.symbolTaken(debouncedSymbol).withAddress(ZERO_ADDRESS).call(),
	})

	return {
		nameTaken: nameQuery.data === true && debouncedName === name,
		symbolTaken: symbolQuery.data === true && debouncedSymbol === symbol,
	}
}
