import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** [package, major, lowest patched version] from `pnpm audit` (M-16, L0-03). */
const FLOORS: [string, number, string][] = [
	['zod', 4, '4.6.6'],
	['ws', 8, '8.21.0'],
	['nanoid', 3, '3.3.18'],
	['nanoid', 5, '5.1.16'],
	['postcss', 8, '8.5.18'],
	['source-map-js', 1, '1.2.2'],
	['picomatch', 4, '4.0.4'],
	['immutable', 5, '5.1.5'],
	['browserslist', 4, '4.28.7'],
	['bn.js', 5, '5.2.3'],
	['colord', 2, '2.9.4'],
	['@babel/core', 7, '7.29.6'],
	['@babel/runtime', 7, '7.26.10'],
	['baseline-browser-mapping', 2, '2.11.0'],
	// development tools (eslint, the bundle analyzer, Tailwind typography)
	['cross-spawn', 7, '7.1.0'],
	['brace-expansion', 1, '1.1.20'],
	['brace-expansion', 5, '5.0.11'],
	['js-yaml', 4, '4.3.2'],
	['flatted', 3, '3.4.2'],
	['picomatch', 2, '2.3.2'],
	['ws', 7, '7.5.14'],
	['@humanfs/node', 0, '0.16.8'],
	['postcss-selector-parser', 6, '6.1.5'],
]

const parse = (v: string) => v.split('.').map(Number)
const below = (a: string, b: string) => {
	const [x, y] = [parse(a), parse(b)]
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]
	return false
}

describe('M-16 / L0-03: no dependency below its patched version', () => {
	it('the lockfile resolves every listed package at or above the patched release of its major line', () => {
		const lock = readFileSync(join(__dirname, '..', 'pnpm-lock.yaml'), 'utf8')
		const section = lock.slice(lock.indexOf('\npackages:'), lock.indexOf('\nsnapshots:'))
		const resolved = [...section.matchAll(/^ {2}'?(@?[^@\s']+)@(\d+\.\d+\.\d+)[^:]*'?:$/gm)].map((m) => [m[1], m[2]] as const)
		expect(resolved.length).toBeGreaterThan(100)
		for (const [name, major, floor] of FLOORS) {
			const versions = resolved.filter(([n, v]) => n === name && parse(v)[0] === major).map(([, v]) => v)
			for (const v of versions) expect(below(v, floor), `${name}@${v} < ${floor}`).toBe(false)
		}
	})
})
