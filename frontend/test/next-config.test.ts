import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'

/** Installed version of a direct dependency (sharp does not export its package.json). */
const installed = (name: string): string =>
	JSON.parse(readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), 'utf8')).version

/** Compares dotted numeric versions: true when `v` >= `min`. */
const atLeast = (v: string, min: string) => {
	const a = v.split('.').map(Number)
	const b = min.split('.').map(Number)
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
	}
	return true
}

type ImagesConfig = { remotePatterns?: unknown[]; localPatterns?: { pathname: string; search?: string }[]; unoptimized?: boolean }

describe('M-16 / P4C-01: dependencies and the image optimizer', () => {
	let images: ImagesConfig

	beforeAll(async () => {
		// The audited config allow-listed the gateway as soon as this was set.
		process.env.NEXT_PUBLIC_IPFS_GETAWAY = 'https://sapphire-advisory-bird-981.mypinata.cloud/ipfs'
		const mod = (await import('../next.config.mjs')) as { default: { images: ImagesConfig } }
		images = mod.default.images
	})

	it('runs a Next.js release without the published critical/high advisories', () => {
		// GHSA-2464-fhr4-w9xw and GHSA-673q-mjm6-r5xr are fixed in 16.4.1, the last SVG/cache ones in 16.4.5.
		expect(atLeast(installed('next'), '16.4.5')).toBe(true)
	})

	it('runs a sharp release with the patched libvips, libheif and librsvg', () => {
		expect(atLeast(installed('sharp'), '0.35.5')).toBe(true)
	})

	it('never lets /_next/image fetch a remote (attacker-chosen) image', () => {
		expect(images.unoptimized === true || (images.remotePatterns ?? []).length === 0).toBe(true)
	})

	it('optimizes only bundled images, without query strings', () => {
		for (const p of images.localPatterns ?? []) {
			expect(p.pathname === '/_next/static/media/**' || p.pathname === '/images/**').toBe(true)
			expect(p.search).toBe('')
		}
	})
})
