import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Unit tests for pure helpers (sanitizers, curve math, error mapping, config). No browser, no node.
export default defineConfig({
	resolve: {
		alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
	},
	test: {
		include: ['test/**/*.test.ts'],
		environment: 'node',
	},
})
