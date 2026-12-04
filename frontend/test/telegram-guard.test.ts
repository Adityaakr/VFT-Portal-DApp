import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

import { guardInjection, isTelegramWebView } from '@/lib/wallet/telegram'

describe('P4C-07: a #tgWebApp… hash no longer swaps the browser wallets', () => {
	it('detects Telegram only by its native bridge, not by the URL hash', () => {
		const browser = { location: { hash: '#tgWebAppPlatform=x&tgWebAppVersion=1' } }
		expect(isTelegramWebView(browser)).toBe(false)
		expect(isTelegramWebView({ TelegramWebviewProxy: { postEvent() {} } })).toBe(true)
		expect(isTelegramWebView({ TelegramWebviewProxy: null })).toBe(false)
		expect(isTelegramWebView(undefined)).toBe(false)
	})

	it('runs the Varan injection only inside Telegram', () => {
		const inject = vi.fn((arg: string) => `injected ${arg}`)
		expect(guardInjection(inject, { location: { hash: '#tgWebAppPlatform=x&tgWebAppVersion=1' } })('arg')).toBeUndefined()
		expect(inject).not.toHaveBeenCalled()
		expect(guardInjection(inject, { TelegramWebviewProxy: {} })('arg')).toBe('injected arg')
		expect(inject).toHaveBeenCalledWith('arg')
	})

	it('the build routes @gear-js/react-hooks to the guard, and the package is declared', () => {
		const cfg = readFileSync(`${__dirname}/../next.config.mjs`, 'utf8')
		expect(cfg).toMatch(/'@varan-wallet\/varan-connect\$'\]\s*=\s*fileURLToPath\(\s*new URL\('\.\/src\/lib\/wallet\/varan-connect-guard\.ts'/)
		const pkg = JSON.parse(readFileSync(`${__dirname}/../package.json`, 'utf8')) as { dependencies: Record<string, string> }
		expect(pkg.dependencies['@varan-wallet/varan-connect']).toBe('1.1.0')
	})
})
