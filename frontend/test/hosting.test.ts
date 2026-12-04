import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8')

describe('P4C-16: build and hosting hygiene', () => {
	it('sends HSTS for two years, every subdomain and the preload list, and no X-Powered-By, from the app itself (the Docker path has no Vercel edge)', async () => {
		const config = (await import('../next.config.mjs')).default as {
			poweredByHeader?: boolean
			headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]>
		}
		expect(config.poweredByHeader).toBe(false)
		const all = (await config.headers()).find((h) => h.source === '/:path*')!.headers
		expect(all.find((h) => h.key === 'Strict-Transport-Security')?.value).toBe('max-age=63072000; includeSubDomains; preload')
	})

	it('loads no Google Tag Manager or analytics script on any page: every page can reach the wallet', () => {
		const files = (dir: string): string[] =>
			readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
				e.isDirectory() ? files(join(dir, e.name)) : /\.(tsx?|mjs)$/.test(e.name) ? [join(dir, e.name)] : []
			)
		const sources = files('src')
		expect(sources.length).toBeGreaterThan(50)
		for (const file of [...sources, 'next.config.mjs']) {
			const text = read(file)
			expect(text, file).not.toMatch(/googletagmanager|google-analytics|analytics\.google|GTM-[A-Z0-9]|dataLayer|gtag\(/)
		}
		expect(read('src/app/layout.tsx')).not.toMatch(/Analytics|Consent/)
	})

	it('keeps the terms and privacy pages marked as drafts pending legal review', () => {
		expect(read('src/app/terms/page.tsx')).toContain('Draft pending legal review.')
		expect(read('src/app/privacy/page.tsx')).toContain('Draft pending legal review.')
	})

	it('loads fonts from local files, not Google Fonts at build time', () => {
		const layout = read('src/app/layout.tsx')
		expect(layout).not.toMatch(/next\/font\/google/)
		const paths = [...layout.matchAll(/path: '([^']+\.woff2)'/g)].map((m) => m[1])
		expect(paths.length).toBe(5)
		for (const p of paths) expect(existsSync(join(ROOT, 'src/app', p)), p).toBe(true)
	})

	it('pins the Docker base image by digest and keeps node_modules and .env files out of the build context', () => {
		const docker = read('Dockerfile')
		expect(docker).toMatch(/^ARG NODE_IMAGE=node:\d+\.\d+\.\d+-alpine[\d.]*@sha256:[0-9a-f]{64}$/m)
		for (const from of docker.match(/^FROM .*/gm)!) expect(from).toMatch(/^FROM \$\{NODE_IMAGE\} AS /)
		expect(docker).toMatch(/pnpm@\d+\.\d+\.\d+/)
		const ignore = read('.dockerignore').split('\n')
		for (const entry of ['node_modules', '.next', '.env', '.env.*']) expect(ignore).toContain(entry)
	})
})
