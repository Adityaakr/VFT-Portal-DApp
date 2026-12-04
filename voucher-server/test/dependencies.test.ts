// M-16 / P4A-14: the @polkadot util family is on 13.5.9 and the lockfile holds exactly one copy
// of it, so the keys and signatures this service checks go through one implementation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')

const VERSION = '13.5.9'
const DIRECT = ['@polkadot/util', '@polkadot/util-crypto', '@polkadot/keyring']
// Released together with util and pinned exactly by it: two copies of any is two copies of util.
const FAMILY = [
	...DIRECT,
	'@polkadot/networks',
	'@polkadot/x-bigint',
	'@polkadot/x-global',
	'@polkadot/x-randomvalues',
	'@polkadot/x-textdecoder',
	'@polkadot/x-textencoder',
]

/** Every version of `name` in pnpm-lock.yaml, from its `name@version` keys. */
function lockedVersions(lock: string, name: string): string[] {
	const versions = new Set<string>()
	const key = new RegExp(`^ {2}'?${name.replace('/', '\\/')}@(\\d[^('":]*)`, 'gm')
	for (const m of lock.matchAll(key)) versions.add(m[1])
	return [...versions]
}

test('@polkadot/util, util-crypto and keyring are pinned to 13.5.9 (M-16, P4A-14)', () => {
	const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string> }
	for (const name of DIRECT) {
		assert.equal(pkg.dependencies[name], VERSION, name)
		const installed = JSON.parse(read(`node_modules/${name}/package.json`)) as { version: string }
		assert.equal(installed.version, VERSION, `installed ${name}`)
	}
})

test('the lockfile has one copy of each @polkadot util package (P4A-14)', () => {
	const lock = read('pnpm-lock.yaml')
	for (const name of FAMILY) assert.deepEqual(lockedVersions(lock, name), [VERSION], name)
})

test('the node connection uses a patched ws (GHSA-37g9-w4hg-h9qr, M-16)', () => {
	// @polkadot/x-ws (the RPC client) accepts ^8.18.0; below 8.23.0 a peer can exhaust memory
	// with pings answered by unbounded automatic pongs.
	const versions = lockedVersions(read('pnpm-lock.yaml'), 'ws')
	assert.ok(versions.length > 0)
	for (const v of versions) {
		const [major, minor] = v.split('.').map(Number)
		assert.ok(major > 8 || (major === 8 && minor >= 23), `ws ${v}`)
	}
})
