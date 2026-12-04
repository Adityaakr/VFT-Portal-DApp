import '@/styles/globals.css'
import type { Metadata } from 'next'
import { headers } from 'next/headers'
import localFont from 'next/font/local'
import { Header } from '@/components/layouts/base/header'
import { ReactNode } from 'react'
import { GearApiProvider } from '@/components/providers/gear-api'
import { AnalyticsConsent } from '@/components/common/consent/consent-banner'
import { CURVE_ENABLED } from '@/lib/consts'

const GTM_ID = 'GTM-PRHTXR49'

// Fonts come from the @fontsource packages (OFL-1.1) in node_modules, so the build makes no
// request to Google Fonts and works offline (audit P4C-16). Latin subset, as before. The font
// loader takes only literal paths.
const silkscreen = localFont({
	display: 'swap',
	src: [
		{ path: '../../node_modules/@fontsource/silkscreen/files/silkscreen-latin-400-normal.woff2', weight: '400', style: 'normal' },
		{ path: '../../node_modules/@fontsource/silkscreen/files/silkscreen-latin-700-normal.woff2', weight: '700', style: 'normal' },
	],
	variable: '--font-silkscreen',
})

const pressStart2P = localFont({
	display: 'swap',
	src: [{ path: '../../node_modules/@fontsource/press-start-2p/files/press-start-2p-latin-400-normal.woff2', weight: '400', style: 'normal' }],
	variable: '--font-ps2p',
})

const poppins = localFont({
	display: 'swap',
	src: [
		{ path: '../../node_modules/@fontsource/poppins/files/poppins-latin-400-normal.woff2', weight: '400', style: 'normal' },
		{ path: '../../node_modules/@fontsource/poppins/files/poppins-latin-600-normal.woff2', weight: '600', style: 'normal' },
	],
	variable: '--font-poppins',
})
const siteConfig = {
	name: 'Tokenator',
}

export const metadata: Metadata = {
	title: {
		default: CURVE_ENABLED ? 'Tokenator 2.0 - Launch a token on Vara' : 'Tokenator - Deploy a VFT on Vara',
		template: `%s | ${siteConfig.name}`,
	},
	description:
		CURVE_ENABLED
			? 'Launch a token on Vara on a bonding curve. When the curve sells out it lists on RivrDEX.'
			: 'Deploy a VFT smart contract to Vara Network in minutes. No code. Yours forever. After launch, list your token on RivrDEX - the native DEX on Vara Network.',
}

export default async function RootLayout({
	children,
}: Readonly<{
	children: ReactNode
}>) {
	// Set by src/proxy.ts. Reading request headers renders every page per request, which the
	// nonce-based Content-Security-Policy needs (a prerendered page would carry no nonce).
	const nonce = (await headers()).get('x-nonce') ?? undefined
	return (
		// A wallet SDK writes Telegram viewport CSS variables onto <html> before hydration.
		<html
			lang="en"
			suppressHydrationWarning
			className={`${silkscreen.variable} ${poppins.variable} ${pressStart2P.variable}`}
		>
			<body className="flex min-h-screen flex-col font-ps2p [--header-height:5.625rem] sm:[--header-height:4.375rem] lg:[--header-height:6.25rem]">
				<GearApiProvider>
					<Header />
				</GearApiProvider>
				{children}
				<AnalyticsConsent gtmId={GTM_ID} nonce={nonce} />
			</body>
		</html>
	)
}
