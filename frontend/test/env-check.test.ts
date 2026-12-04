import { afterEach, describe, expect, it, vi } from 'vitest'

import { checkPublicEnv, deployEnv, stagingProblems } from '../env-check.mjs'
import { programIdFromEnv } from '@/lib/consts'

const ID = `0x${'Ab'.repeat(32)}`
const FALLBACK = `0x${'0'.repeat(64)}` as const

describe('P4C-14: the Classic factory address from the environment is validated', () => {
	it('refuses to build with a malformed factory id and accepts a valid or unset one', () => {
		for (const bad of ['0x1234', 'abc', `${ID}0`, `0x${'g'.repeat(64)}`]) {
			expect(() => checkPublicEnv({ NEXT_PUBLIC_CONTRACT_ADDRESS: bad }), bad).toThrow(/NEXT_PUBLIC_CONTRACT_ADDRESS/)
		}
		expect(checkPublicEnv({ NEXT_PUBLIC_CONTRACT_ADDRESS: ID })).toEqual([])
		expect(checkPublicEnv({})).toEqual([])
	})

	it('warns when a launchpad address is set but malformed (Curve Launch then stays off)', () => {
		expect(checkPublicEnv({ NEXT_PUBLIC_LAUNCHPAD_ADDRESS: '0x12' })).toHaveLength(1)
		expect(checkPublicEnv({ NEXT_PUBLIC_LAUNCHPAD_ADDRESS: ID })).toEqual([])
	})

	it('the runtime helper normalises, falls back when unset and never returns a malformed id', () => {
		expect(programIdFromEnv('X', ` ${ID} `, FALLBACK)).toBe(ID.toLowerCase())
		expect(programIdFromEnv('X', '', FALLBACK)).toBe(FALLBACK)
		expect(programIdFromEnv('X', undefined, FALLBACK)).toBe(FALLBACK)
		expect(() => programIdFromEnv('X', '0x12', FALLBACK)).toThrow(/X must be/)
	})
})

describe('L1-06: a staging build never talks to production services', () => {
	const FACTORY_B = '0x729fa6dda815fd49bb4cae215a9904edd3c4d941ed51448eeca94ef2f69fd6a3'
	const STAGING = {
		NEXT_PUBLIC_DEPLOY_ENV: 'staging',
		NEXT_PUBLIC_EXPLORER: 'https://explorer-stg.tokenator.club/graphql',
		NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS: 'https://pinata-proxy-stg.tokenator.club/files/upload',
		NEXT_PUBLIC_VOUCHER_API: 'https://voucher-stg.up.railway.app',
		NEXT_PUBLIC_LAUNCHPAD_ADDRESS: `0x${'1a'.repeat(32)}`,
		NEXT_PUBLIC_CONTRACT_ADDRESS: `0x${'2b'.repeat(32)}`,
	}

	it('reads NEXT_PUBLIC_DEPLOY_ENV: one of three values; unset is development under next dev, production elsewhere, and an error on Vercel', () => {
		for (const env of ['production', 'staging', 'development']) expect(deployEnv({ NEXT_PUBLIC_DEPLOY_ENV: ` ${env} ` })).toBe(env)
		for (const bad of ['prod', 'Staging', 'stagging', 'test']) expect(() => deployEnv({ NEXT_PUBLIC_DEPLOY_ENV: bad }), bad).toThrow(/NEXT_PUBLIC_DEPLOY_ENV must be one of/)
		expect(deployEnv({ NODE_ENV: 'development' })).toBe('development')
		expect(deployEnv({ NODE_ENV: 'production' })).toBe('production')
		expect(deployEnv({})).toBe('production')
		expect(() => deployEnv({ NODE_ENV: 'production', VERCEL: '1' })).toThrow(/NEXT_PUBLIC_DEPLOY_ENV is not set/)
		expect(() => checkPublicEnv({ VERCEL: '1' })).toThrow(/NEXT_PUBLIC_DEPLOY_ENV is not set/)
		expect(checkPublicEnv({ VERCEL: '1', NEXT_PUBLIC_DEPLOY_ENV: 'production' })).toEqual([])
	})

	it('accepts a staging build pointed at its own services and programs', () => {
		expect(stagingProblems(STAGING)).toEqual([])
		expect(checkPublicEnv(STAGING)).toEqual([])
	})

	it('refuses a staging build that leaves any service or program unset (the production fallbacks would be used)', () => {
		for (const name of ['NEXT_PUBLIC_EXPLORER', 'NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS', 'NEXT_PUBLIC_VOUCHER_API', 'NEXT_PUBLIC_LAUNCHPAD_ADDRESS', 'NEXT_PUBLIC_CONTRACT_ADDRESS']) {
			for (const unset of ['', '  ', undefined]) {
				const vars = { ...STAGING, [name]: unset }
				expect(() => checkPublicEnv(vars), name).toThrow(new RegExp(`${name} is not set`))
			}
		}
		// The same settings are fine for production and development, which use the fallbacks.
		for (const env of ['production', 'development']) expect(checkPublicEnv({ NEXT_PUBLIC_DEPLOY_ENV: env })).toEqual([])
	})

	it('refuses a staging build that points at a production host or program', () => {
		const prodUrls: [string, string][] = [
			['NEXT_PUBLIC_EXPLORER', 'https://explorer.tokenator.club/graphql'],
			['NEXT_PUBLIC_EXPLORER', 'https://EXPLORER.Tokenator.Club./graphql'],
			['NEXT_PUBLIC_EXPLORER', 'https://explorer-production-ecd5.up.railway.app/graphql'],
			['NEXT_PUBLIC_EXPLORER', 'https://stg@explorer.tokenator.club/graphql'],
			['NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS', 'https://pinata-proxy.tokenator.club/files/upload'],
			['NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS', 'https://pinata-proxy-production.up.railway.app:443/files/upload'],
			['NEXT_PUBLIC_VOUCHER_API', 'https://tokenator.club/voucher'],
		]
		for (const [name, url] of prodUrls) expect(() => checkPublicEnv({ ...STAGING, [name]: url }), url).toThrow(new RegExp(`${name} points at the production host`))
		expect(() => checkPublicEnv({ ...STAGING, NEXT_PUBLIC_CONTRACT_ADDRESS: FACTORY_B.toUpperCase().replace('0X', '0x') })).toThrow(/NEXT_PUBLIC_CONTRACT_ADDRESS is a production program/)
		// Production ids and hosts the code does not know come from the build environment.
		const prodLaunchpad = `0x${'3c'.repeat(32)}`
		const extra = { PRODUCTION_PROGRAM_IDS: ` ${prodLaunchpad} , 0x${'4d'.repeat(32)}`, PRODUCTION_HOSTS: 'voucher.tokenator.club' }
		expect(stagingProblems({ ...STAGING, ...extra })).toEqual([])
		expect(() => checkPublicEnv({ ...STAGING, ...extra, NEXT_PUBLIC_LAUNCHPAD_ADDRESS: prodLaunchpad })).toThrow(/NEXT_PUBLIC_LAUNCHPAD_ADDRESS is a production program/)
		expect(() => checkPublicEnv({ ...STAGING, ...extra, NEXT_PUBLIC_VOUCHER_API: 'https://voucher.tokenator.club' })).toThrow(/NEXT_PUBLIC_VOUCHER_API points at the production host/)
		// Not https, not a URL, not a program id.
		expect(stagingProblems({ ...STAGING, NEXT_PUBLIC_EXPLORER: 'http://explorer-stg.tokenator.club/graphql' })).toEqual(['NEXT_PUBLIC_EXPLORER must be an https URL'])
		expect(stagingProblems({ ...STAGING, NEXT_PUBLIC_VOUCHER_API: 'voucher-stg' })).toEqual(['NEXT_PUBLIC_VOUCHER_API is not a URL'])
		expect(stagingProblems({ ...STAGING, NEXT_PUBLIC_LAUNCHPAD_ADDRESS: '0x12' })).toEqual(['NEXT_PUBLIC_LAUNCHPAD_ADDRESS is not 0x followed by 64 hex digits'])
	})

	describe('src/lib/consts.ts checks the inlined values again where they are used', () => {
		afterEach(() => {
			vi.unstubAllEnvs()
			vi.resetModules()
		})
		const load = async (vars: Record<string, string>) => {
			vi.resetModules()
			for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v)
			return import('@/lib/consts')
		}

		it('a staging bundle without its own services fails instead of using the production fallbacks', async () => {
			await expect(load({ NEXT_PUBLIC_DEPLOY_ENV: 'staging' })).rejects.toThrow(/Staging build misconfigured: NEXT_PUBLIC_EXPLORER is not set/)
			await expect(load({ ...STAGING, NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS: 'https://pinata-proxy.tokenator.club/files/upload' })).rejects.toThrow(/production host/)
		})

		it('a staging bundle with its own services uses them; production keeps the fallbacks', async () => {
			const staging = await load(STAGING)
			expect(staging.DEPLOY_ENV).toBe('staging')
			expect(staging.EXPLORER.BACK).toBe(STAGING.NEXT_PUBLIC_EXPLORER)
			expect(staging.ADDRESS.IPFS_UPLOAD).toBe(STAGING.NEXT_PUBLIC_IPFS_UPLOAD_ADDRESS)
			expect(staging.CONTRACT_ADDRESS.ADDRESS).toBe(STAGING.NEXT_PUBLIC_CONTRACT_ADDRESS)
			vi.unstubAllEnvs()
			const production = await load({ NEXT_PUBLIC_DEPLOY_ENV: 'production', NEXT_PUBLIC_EXPLORER: '', NEXT_PUBLIC_CONTRACT_ADDRESS: '' })
			expect(production.EXPLORER.BACK).toBe('https://explorer.tokenator.club/graphql')
			expect(production.CONTRACT_ADDRESS.ADDRESS).toBe(FACTORY_B)
		})
	})
})
