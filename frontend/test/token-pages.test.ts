import { beforeEach, describe, expect, it, vi } from 'vitest'

// The pages' heavy client components and the server-only fetch are replaced: what is tested is
// whether a request reaches the indexer.
const fetchMock = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ data: { coinById: null } }))
vi.mock('@/lib/indexer/server', () => ({ serverIndexerFetch: (...args: unknown[]) => fetchMock(...args) }))
vi.mock('@/components/sections/tokens/single-token/single-token', () => ({ Token: () => null }))
vi.mock('@/components/sections/tokens/curve/chain-token', () => ({ ChainToken: () => null }))
vi.mock('@/components/sections/tokens/send/send', () => ({ SendCoin: () => null }))
vi.mock('@/components/sections/tokens/burn/burn', () => ({ BurnCoin: () => null }))
vi.mock('next/navigation', () => ({
	notFound: () => {
		throw new Error('NEXT_NOT_FOUND')
	},
}))

import { isProgramId } from '@/lib/program-id'
import TokenPage from '@/app/tokens/[id]/page'
import SendPage from '@/app/tokens/(with-auth)/[id]/send/page'
import BurnPage from '@/app/tokens/(with-auth)/[id]/burn/page'

const pages = { TokenPage, SendPage, BurnPage }
const ID = `0x${'ab'.repeat(32)}`
const params = (id: string) => ({ params: Promise.resolve({ id }) })

describe('re-check RCF-07: a token page checks the id before the server queries the indexer', () => {
	beforeEach(() => fetchMock.mockClear())

	it('accepts only 0x and 64 hex digits', () => {
		expect(isProgramId(ID)).toBe(true)
		expect(isProgramId(ID.toUpperCase().replace('0X', '0x'))).toBe(true)
		for (const bad of ['<script>alert(1)</script>', ID.slice(0, -1), `${ID}0`, ID.slice(2), `${ID.slice(0, -1)}g`, '', 'tokens']) {
			expect(isProgramId(bad), bad).toBe(false)
		}
	})

	for (const [name, Page] of Object.entries(pages)) {
		it(`${name}: /tokens/<not an id> is a 404 and sends nothing upstream`, async () => {
			for (const bad of ['<script>alert(1)</script>', 'x'.repeat(5000), `${ID}/../x`]) {
				await expect(Page(params(bad) as never)).rejects.toThrow('NEXT_NOT_FOUND')
			}
			expect(fetchMock).not.toHaveBeenCalled()
		})

		it(`${name}: a program id is looked up`, async () => {
			await Page(params(ID) as never).catch(() => undefined)
			expect(fetchMock).toHaveBeenCalledTimes(1)
			expect(fetchMock.mock.calls[0][1]).toEqual({ id: ID })
		})
	}
})

describe('re-check RCF-07: the response for a malformed token id is a 404', () => {
	const ID = `0x${'ab'.repeat(32)}`
	it('the proxy sends /tokens/<not an id> (and its send and burn pages) to a path no route serves', async () => {
		const { NOT_A_TOKEN_PATH, isMalformedTokenPath, proxy } = await import('@/proxy')
		const { NextRequest } = await import('next/server')
		for (const path of ['/tokens/%3Cscript%3E', '/tokens/0x12', '/tokens/0x12/send', '/tokens/0x12/burn/', `/tokens/${ID}x`]) {
			expect(isMalformedTokenPath(path), path).toBe(true)
			const res = proxy(new NextRequest(`https://tokenator.example${path}`))
			expect(res.headers.get('x-middleware-rewrite'), path).toBe(`https://tokenator.example${NOT_A_TOKEN_PATH}`)
			expect(res.headers.get('content-security-policy'), path).toMatch(/script-src [^;]*'nonce-/)
		}
		for (const path of [`/tokens/${ID}`, `/tokens/${ID}/send`, `/tokens/${ID}/burn`, '/tokens/create', '/tokens/my', '/tokens', '/']) {
			expect(isMalformedTokenPath(path), path).toBe(false)
			expect(proxy(new NextRequest(`https://tokenator.example${path}`)).headers.get('x-middleware-rewrite'), path).toBeNull()
		}
	})
})
