/**
 * Stands in for `@varan-wallet/varan-connect` (see the webpack alias in next.config.mjs): the
 * same exports, but the wallet injection runs only inside a real Telegram WebView (P4C-07).
 */
import * as real from '@varan-wallet/varan-connect-real'
import { guardInjection } from './telegram'

export const injectVaranWallet = guardInjection(real.injectVaranWallet)
export const sendConnect = real.sendConnect
export const sendSignedTransaction = real.sendSignedTransaction
export const getData = real.getData
