// M-16 (L0-03, P4B-17): the runtime dependencies are on maintained, patched versions and the
// images install exactly what package-lock.json pins.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const read = (path) => readFileSync(new URL(path, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const installed = (name) => JSON.parse(read(`node_modules/${name}/package.json`)).version

const parts = (v) => v.split(/[.+-]/).slice(0, 3).map(Number)
function atLeast(version, min) {
  const [a, b] = [parts(version), parts(min)]
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}

// Every copy of each package in the lock, wherever it is nested.
function lockedVersions(name) {
  return Object.entries(lock.packages)
    .filter(([path, meta]) => path.endsWith(`node_modules/${name}`) && !meta.dev)
    .map(([path, meta]) => [path, meta.version])
}

test('direct dependencies are pinned to the patched releases (M-16)', () => {
  const min = {
    '@subsquid/graphql-server': '4.12.2', // express 4.22, ws 8.21, openreader 5.5
    '@subsquid/typeorm-store': '1.9.3',
    '@subsquid/typeorm-migration': '1.4.1',
    typeorm: '0.3.31', // GHSA-9ggv-8w38-r7pm, GHSA-2rp8-mm9q-fp49
    lodash: '4.18.1', // GHSA-r5fr-rjxr-66jc, GHSA-f23m-r3pf-42rh
  }
  for (const [name, version] of Object.entries(min)) {
    assert.match(pkg.dependencies[name], /^\d/, `${name} must be pinned`)
    assert.ok(atLeast(pkg.dependencies[name], version), `${name} ${pkg.dependencies[name]} < ${version}`)
    assert.ok(atLeast(installed(name), version), `installed ${name} < ${version}`)
  }
})

test('no locked runtime copy of a package with a fixed critical/high advisory (M-16)', () => {
  const min = {
    'proxy-addr': '2.0.8', // GHSA-jqcg-44mw-7w3h (critical)
    'cross-spawn': '7.1.0', // GHSA-ghv9-86vm-4v8m (critical)
    'body-parser': '1.20.6',
    'path-to-regexp': '0.1.13',
    ws: '8.21.0',
    lodash: '4.18.1',
    typeorm: '0.3.31',
    uuid: '11.1.1', // GHSA-w5hq-g745-h8pq, also the copy Apollo Server 3 uses (override)
    '@protobufjs/utf8': '1.1.1',
  }
  // Only glob 10 (through foreground-child) brought cross-spawn into the runtime tree; glob 14 does not.
  const mayBeGone = new Set(['cross-spawn'])
  for (const [name, version] of Object.entries(min)) {
    const copies = lockedVersions(name)
    assert.ok(copies.length > 0 || mayBeGone.has(name), `${name} is not in the lock`)
    for (const [path, v] of copies) assert.ok(atLeast(v, version), `${path} ${v} < ${version}`)
  }
})

test('the GraphQL server stack has no copy of @graphql-tools, glob or minimatch with a known advisory (M-16, L0-03)', () => {
  // @subsquid/graphql-server 4.12.2 (latest) still runs Subsquid's Apollo Server 3 fork, which
  // asks for @graphql-tools/mock ^8 and schema ^8 (GHSA-7mx3-vvmw-hjmv, GHSA-c4qx-w738-7hr3 in
  // @graphql-tools/utils <= 12.0.1). package.json overrides every copy to the patched releases
  // that still support graphql 15; typeorm's glob is overridden to 14 (GHSA-3g3m-2fjr-6pw4),
  // whose minimatch 11 is patched (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4).
  const exact = {
    '@graphql-tools/utils': '12.1.0',
    '@graphql-tools/merge': '9.2.8',
    '@graphql-tools/schema': '10.1.5',
    '@graphql-tools/mock': '9.1.18',
  }
  for (const [name, version] of Object.entries(exact)) {
    assert.equal(pkg.overrides[name], version, `override ${name}`)
    const copies = lockedVersions(name)
    assert.ok(copies.length > 0, `${name} is not in the lock`)
    for (const [path, v] of copies) assert.equal(v, version, `${path} ${v}`)
  }
  assert.equal(pkg.overrides.typeorm?.glob, '14.0.7')
  for (const [name, min] of [['glob', '13.0.7'], ['minimatch', '11.0.8']]) {
    const copies = lockedVersions(name)
    assert.ok(copies.length > 0, `${name} is not in the lock`)
    for (const [path, v] of copies) assert.ok(atLeast(v, min), `${path} ${v} < ${min}`)
  }
  // graphql 15 stays: openreader and the Apollo fork need it, @graphql-tools 13 would not take it
  assert.deepEqual([...new Set(lockedVersions('graphql').map(([, v]) => v.split('.')[0]))], ['15'])
})

test('the images install only what the lock pins (M-16)', () => {
  for (const file of ['Dockerfile-explorer', 'Dockerfile-indexer']) {
    const text = read(file)
    assert.doesNotMatch(text, /@latest/, `${file} installs an unpinned package`)
    assert.doesNotMatch(text, /npm ci --production/, `${file}: use --omit=dev`)
    assert.doesNotMatch(text, /npm (i|install) (?!-g @subsquid\/cli@\d)/, `${file}: only npm ci`)
    assert.match(text, /FROM node:(2[2-9]|[3-9]\d)-alpine/, `${file}: Node 20 is end of life`)
    assert.match(text, /ADD \.npmrc \./, `${file}: engine-strict must apply`)
  }
})
