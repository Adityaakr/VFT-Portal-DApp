'use client'

import Script from 'next/script'
import { useEffect, useRef, useState } from 'react'

type TurnstileApi = {
	render: (
		container: HTMLElement,
		options: {
			sitekey: string
			theme?: 'dark' | 'light' | 'auto'
			action?: string
			cData?: string
			callback: (token: string) => void
			'expired-callback'?: () => void
			'error-callback'?: () => void
		}
	) => string
	remove: (widgetId: string) => void
}

declare global {
	interface Window {
		turnstile?: TurnstileApi
	}
}

type Props = {
	siteKey: string
	/** Called with a fresh token, and with '' when it expires or the check fails. */
	onToken: (token: string) => void
	/** Change this to throw the widget away and ask for a new token (a token works once). */
	resetKey?: number
	/** What the token is for; the server that checks it may require it (`voucherWidget`, RCD-09). */
	action?: string
	/** Data bound into the token (the voucher's wallet, RCD-09); a new value renders a new widget. */
	cData?: string
}

/**
 * Cloudflare Turnstile check for image uploads and gas-sponsorship requests (one widget each).
 * Loaded with `next/dynamic` and only when the build has a site key, so neither this file nor
 * Cloudflare's script ships otherwise.
 */
export default function Turnstile({ siteKey, onToken, resetKey = 0, action, cData }: Props) {
	const container = useRef<HTMLDivElement>(null)
	const [loaded, setLoaded] = useState(() => typeof window !== 'undefined' && !!window.turnstile)
	const onTokenRef = useRef(onToken)
	useEffect(() => {
		onTokenRef.current = onToken
	}, [onToken])

	useEffect(() => {
		if (!loaded || !container.current || !window.turnstile) return
		const api = window.turnstile
		const id = api.render(container.current, {
			sitekey: siteKey,
			theme: 'dark',
			...(action ? { action } : {}),
			...(cData ? { cData } : {}),
			callback: (token) => onTokenRef.current(token),
			'expired-callback': () => onTokenRef.current(''),
			'error-callback': () => onTokenRef.current(''),
		})
		return () => {
			onTokenRef.current('')
			api.remove(id)
		}
	}, [loaded, siteKey, resetKey, action, cData])

	return (
		<>
			<Script
				src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
				strategy="afterInteractive"
				onReady={() => setLoaded(true)}
			/>
			<div ref={container} className="flex min-h-[65px] justify-center" />
		</>
	)
}
