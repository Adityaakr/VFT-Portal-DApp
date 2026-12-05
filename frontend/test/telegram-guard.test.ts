import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { injectVaranWallet } from '@/lib/wallet/varan-connect-stub'

describe('P4C-07, re-check RCF-06: the Varan Telegram wallet is not shipped', () => {
	it('the stub @gear-js/react-hooks gets never injects a wallet, whatever the page URL says', () => {
		const w = globalThis as { injectedWeb3?: unknown; location?: unknown }
		const before = w.injectedWeb3
		expect(injectVaranWallet()).toBeUndefined()
		expect(w.injectedWeb3).toBe(before)
	})

	it('the build routes @varan-wallet/varan-connect to the stub, and the package is not a dependency', () => {
		const cfg = readFileSync(`${__dirname}/../next.config.mjs`, 'utf8')
		expect(cfg).toMatch(/'@varan-wallet\/varan-connect\$'\]\s*=\s*fileURLToPath\(\s*new URL\('\.\/src\/lib\/wallet\/varan-connect-stub\.ts'/)
		expect(cfg).not.toMatch(/varan-connect-real|require\.resolve\('@varan-wallet/)
		const pkg = JSON.parse(readFileSync(`${__dirname}/../package.json`, 'utf8')) as { dependencies: Record<string, string> }
		expect(pkg.dependencies['@varan-wallet/varan-connect']).toBeUndefined()
	})

	it('the stub exports what @gear-js/react-hooks imports from the package, and nothing reaches connect.varan.app', () => {
		const hooks = readFileSync(`${__dirname}/../node_modules/@gear-js/react-hooks/dist/index.js`, 'utf8')
		const imported = [...hooks.matchAll(/import \{([^}]*)\} from "@varan-wallet\/varan-connect"/g)].flatMap((m) =>
			m[1].split(',').map((x) => x.trim().split(/\s+as\s+/)[0])
		)
		expect(imported).toEqual(['injectVaranWallet'])
		expect(readFileSync(`${__dirname}/../src/lib/wallet/varan-connect-stub.ts`, 'utf8')).not.toMatch(/import /)
	})
})
