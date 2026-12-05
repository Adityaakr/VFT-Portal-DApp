/**
 * Stands in for `@varan-wallet/varan-connect` (the webpack alias in next.config.mjs), so none of
 * that package ships. `@gear-js/react-hooks` imports only `injectVaranWallet`, to put the Varan
 * Telegram wallet in place of the browser wallets inside a Telegram WebView. That wallet talks to
 * connect.varan.app, which the enforced connect-src does not allow, so it could never connect
 * (audit re-check RCF-06); an earlier `#tgWebApp…` link could swap every browser wallet for it
 * (P4C-07). The site supports browser-extension wallets only.
 */
export const injectVaranWallet = (): undefined => undefined
