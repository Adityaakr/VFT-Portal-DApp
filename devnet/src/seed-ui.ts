import { HexString } from '@gear-js/api'
import { UNITS, alice, bob, connect, ensureFunded, charlie, loadSails, readDeployed, send, waitForBlock, PLACEHOLDER_IMAGE } from './lib.js'

/** Creates one launch that stays on the curve (~25 % sold) for UI checks. */
const d = readDeployed()
const { api, parser } = await connect()
const L = (await loadSails(api, parser, 'launchpad.idl', d.launchpad)).services.Launchpad
const creator = await alice()
const meta = {
	name: `Demo Curve ${Date.now().toString(36).slice(-4)}`,
	symbol: 'DEMO' + Array.from({ length: 3 }, () => 'CDFHJKPQXY'[Math.floor(Math.random() * 10)]).join(''),
	description: 'A token still on its bonding curve, for UI checks.',
	image: PLACEHOLDER_IMAGE,
	website: null, telegram: null, twitter: null, discord: null, tokenomics: null,
}
// The launch fee, then a 20 VARA first buy; larger buys wait for the anti-snipe window (M-05, M-09).
const fee = BigInt(((await L.queries.Config().call()) as any).launch_fee_vara)
// RCF-03: the launch names the fee it accepts and the terms version it was shown.
const terms = Number(await L.queries.TermsVersion().call())
const res: any = await send(L.functions.Launch(meta, Array(32).fill(7), 0n, fee, terms), creator, fee + 20n * UNITS)
const token = res.ok as HexString
await waitForBlock(api, Number(((await L.queries.LaunchInfo(token).call()) as any).snipe_until))
await ensureFunded(api, creator, await charlie(), 500n * UNITS)
await send(L.functions.Buy(token, 0n, 4_294_967_295), await bob(), 40n * UNITS)
await send(L.functions.Buy(token, 0n, 4_294_967_295), await charlie(), 25n * UNITS)
console.log('SEEDED', token)
await api.disconnect()
