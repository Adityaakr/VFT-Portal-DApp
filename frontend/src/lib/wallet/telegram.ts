/**
 * @gear-js/react-hooks injects the "Varan" Telegram wallet in place of `window.injectedWeb3`
 * whenever the page URL's hash carries `tgWebAppPlatform` and `tgWebAppVersion`, so any link
 * ending in `#tgWebAppPlatform=x&tgWebAppVersion=1` swapped every browser wallet out for a
 * remote one (audit P4C-07). The hash proves nothing; a real Telegram WebView exposes its native
 * bridge. Inside an iframe (Telegram Web) the app cannot run at all: its CSP forbids framing.
 */

type TelegramWindow = { TelegramWebviewProxy?: unknown }

/** True only inside Telegram's own WebView (mobile and desktop apps), which provides the bridge. */
export const isTelegramWebView = (w: unknown = typeof window === 'undefined' ? undefined : window): boolean =>
	!!w && typeof (w as TelegramWindow).TelegramWebviewProxy === 'object' && (w as TelegramWindow).TelegramWebviewProxy !== null

/** Wraps the wallet injection so it runs only inside a real Telegram WebView. */
export function guardInjection<A extends unknown[], R>(inject: (...args: A) => R, w?: unknown) {
	return (...args: A): R | undefined => (isTelegramWebView(w ?? (typeof window === 'undefined' ? undefined : window)) ? inject(...args) : undefined)
}
