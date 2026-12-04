import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { TRUSTED_CLIENT_HEADER, indexerHeaders } from '@/lib/indexer/headers'

const SRC = join(__dirname, '..', 'src')
const files = (dir: string): string[] =>
	readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]))

describe('server-rendered pages send the indexer trusted-client key (lead: indexer 1bc2b50)', () => {
	it('adds x-api-key only when a token is configured', () => {
		expect(TRUSTED_CLIENT_HEADER).toBe('x-api-key')
		expect(indexerHeaders('k'.repeat(32))['x-api-key']).toBe('k'.repeat(32))
		expect(indexerHeaders(undefined)).toEqual({ 'Content-Type': 'application/json' })
		expect(indexerHeaders('  ')).toEqual({ 'Content-Type': 'application/json' })
	})

	it('every server page fetches through serverIndexerFetch, and only server-only code reads the token', () => {
		for (const page of ['app/tokens/[id]/page.tsx', 'app/tokens/(with-auth)/[id]/send/page.tsx', 'app/tokens/(with-auth)/[id]/burn/page.tsx']) {
			const src = readFileSync(join(SRC, page), 'utf8')
			expect(src, page).toMatch(/serverIndexerFetch\(/)
			expect(src, page).not.toMatch(/EXPLORER\.BACK/)
		}
		const readers = files(SRC).filter((f) => readFileSync(f, 'utf8').includes('process.env.GQL_TRUSTED_CLIENT_TOKEN'))
		expect(readers.map((f) => f.slice(SRC.length + 1))).toEqual(['lib/indexer/server.ts'])
		expect(readFileSync(join(SRC, 'lib/indexer/server.ts'), 'utf8')).toMatch(/^import 'server-only'/)
		expect(files(SRC).some((f) => readFileSync(f, 'utf8').includes('NEXT_PUBLIC_GQL_TRUSTED'))).toBe(false)
	})
})
