import { defineConfig, globalIgnores } from 'eslint/config'
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals'
import prettier from 'eslint-config-prettier/flat'
import tailwindcss from 'eslint-plugin-tailwindcss'
import { fileURLToPath } from 'node:url'

// eslint-plugin-tailwindcss 3.x cannot load Tailwind 4 (`tailwindcss/resolveConfig` is gone), which
// made `pnpm lint` crash before it checked a single file. 4.x reads the CSS entry point instead.
export default defineConfig([
	globalIgnores([
		'.next/**',
		'node_modules/**',
		'next-env.d.ts',
		'coverage/**',
		// Generated sails-js clients (regenerate, do not edit).
		'src/lib/sails/launchpad.ts',
		'src/lib/sails/meme-ft.ts',
		'src/lib/sails/meme-factory.ts',
	]),
	...nextCoreWebVitals,
	prettier,
	tailwindcss.configs['flat/recommended'] ?? tailwindcss.configs.recommended,
	{
		settings: {
			tailwindcss: {
				// Absolute: the plugin resolves relative paths from the nearest package.json, and
				// src/lib/sails has its own.
				cssConfigPath: fileURLToPath(new URL('./src/styles/globals.css', import.meta.url)),
				callees: ['cn'],
			},
			next: {
				rootDir: true,
			},
		},
		rules: {
			'@next/next/no-html-link-for-pages': 'off',
			'react/jsx-key': 'off',
			'tailwindcss/no-custom-classname': 'off',
			'tailwindcss/classnames-order': 'off',
			// Spelling preferences of Tailwind 4; the classes they flag work as written.
			'tailwindcss/enforces-canonical-classname': 'off',
			'tailwindcss/no-unnecessary-arbitrary-value': 'off',
			'tailwindcss/enforces-shorthand': 'off',
			// React Compiler readiness checks from eslint-plugin-react-hooks 7. The app does not run the
			// compiler; the mount-flag effects they flag are deliberate (client-only wallet code).
			'react-hooks/set-state-in-effect': 'off',
			'react-hooks/incompatible-library': 'off',
		},
	},
])
