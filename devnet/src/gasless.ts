import { GearKeyring, HexString } from '@gear-js/api'
import { mnemonicGenerate } from '@polkadot/util-crypto'
import { UNITS, alice, connect, ensureFunded, fmtVara, hexOf, loadSails, readDeployed, send, signedRequest, waitForBlock, PLACEHOLDER_IMAGE } from './lib.js'

/**
 * Gas sponsorship on the dev node, against a running voucher-server (MODE=both, or api + keeper):
 * 1. a fresh wallet holding only the launch fee (0 VARA when the fee is 0) signs a sponsorship
 *    request, gets a voucher and launches a token (gas paid by the voucher, fee by the wallet:
 *    a voucher cannot carry value, M-05);
 * 2. an unsigned request is 400; the same signed request again and a new signed request from the
 *    same wallet are refused (409 and 429, or both 429 once this address used its hourly voucher);
 * 3. a separate funded wallet sells out the curve and the keeper graduates it unattended.
 * The buyer is a new wallet, never //Bob or //Charlie, which the voucher-server may be using as
 * its issuer or keeper (their nonces would collide).
 */
const VOUCHER_API = process.env.VOUCHER_API ?? 'http://127.0.0.1:4010'
const ORIGIN = process.env.VOUCHER_ORIGIN ?? 'http://localhost:3000'

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(`ASSERT: ${msg}`)
}

async function main() {
	const d = readDeployed()
	const { api, parser } = await connect()
	const lp = await loadSails(api, parser, 'launchpad.idl', d.launchpad)
	const L = lp.services.Launchpad

	const fresh = await GearKeyring.fromMnemonic(mnemonicGenerate(), 'fresh')
	assert((await api.balance.findOut(fresh.address)).toBigInt() === 0n, 'fresh wallet starts with 0 VARA')
	// The launch fee comes from the wallet (plus the existential deposit that keeps it alive).
	const fee = BigInt(((await L.queries.Config().call()) as any).launch_fee_vara)
	if (fee > 0n) await ensureFunded(api, await alice(), fresh, fee + api.existentialDeposit.toBigInt())
	const before = (await api.balance.findOut(fresh.address)).toBigInt()

	// The service publishes what the text is bound to; it must be this chain and this launchpad.
	const health = (await (await fetch(`${VOUCHER_API}/health`, { headers: { Origin: ORIGIN } })).json()) as {
		genesis?: string
		launchpad?: string
	}
	const genesis = api.genesisHash.toHex() as HexString
	assert(health.genesis === genesis, `voucher-server is on this chain (it says ${health.genesis}, the node ${genesis})`)
	assert(health.launchpad === d.launchpad.toLowerCase(), `voucher-server serves this launchpad (it says ${health.launchpad})`)

	const post = (body: unknown) =>
		fetch(`${VOUCHER_API}/voucher`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
			body: JSON.stringify(body),
		})
	const unsigned = await post({ address: hexOf(fresh) })
	assert(unsigned.status === 400, `unsigned request refused (got ${unsigned.status})`)
	const body = signedRequest(fresh, genesis, d.launchpad, Date.now())
	const first = await post(body)
	assert(first.status === 200, `voucher issued (got ${first.status}: ${await first.clone().text()})`)
	const { voucherId } = (await first.json()) as { voucherId: HexString }
	console.log('voucher', voucherId)
	// The address's hourly cap (PER_IP_PER_HOUR, 1 by default since the re-check's RCD-01) is
	// checked before the replay and the wallet rules: from the one address of this script, the
	// replay and the wallet's second request are refused by that cap (429). From an address under
	// its cap they are 409 and 429 (voucher-server's tests cover both).
	const capped = (status: number, text: string) => status === 429 && /from this network/.test(text)
	const replay = await post(body)
	const replayText = await replay.text()
	assert(replay.status === 409 || capped(replay.status, replayText), `replayed request refused (got ${replay.status}: ${replayText})`)
	console.log(`replay refused: ${replay.status} ${replayText}`)
	const second = await post(signedRequest(fresh, genesis, d.launchpad, Date.now() + 1))
	const secondText = await second.text()
	assert(second.status === 429, `second voucher for the same wallet refused (got ${second.status}: ${secondText})`)
	console.log(`second request refused: ${second.status} ${secondText}`)

	const meta = {
		name: `Gasless ${Date.now().toString(36)}`,
		symbol: 'GAS' + Array.from({ length: 4 }, () => 'CDFHJKPQXY'[Math.floor(Math.random() * 10)]).join(''),
		description: 'launched with a voucher',
		image: PLACEHOLDER_IMAGE,
		website: null,
		telegram: null,
		twitter: null,
		discord: null,
		tokenomics: null,
	}
	// RCF-03: the launch names the fee it accepts and the terms version it was shown.
	const terms = Number(await L.queries.TermsVersion().call())
	const tx = L.functions.Launch(meta, Array(32).fill(1), 0n, fee, terms)
	tx.withAccount(fresh)
	if (fee > 0n) tx.withValue(fee)
	tx.withVoucher(voucherId)
	tx.withGas(110_000_000_000n)
	const { response } = await tx.signAndSend()
	const launched: any = await response()
	assert(launched.ok, `gasless launch failed: ${JSON.stringify(launched)}`)
	const token = launched.ok as HexString
	const after = (await api.balance.findOut(fresh.address)).toBigInt()
	console.log('gasless launch', token, '| creator balance', fmtVara(before), '->', fmtVara(after))
	assert(after === before - fee, 'creator paid the launch fee and no gas')
	const info: any = await L.queries.LaunchInfo(token).call()
	assert(info.creator === hexOf(fresh), 'creator recorded as the fresh wallet')
	// Large buys wait for the anti-snipe window to end (M-09).
	await waitForBlock(api, Number(info.snipe_until))

	// Sell out with a wallet of its own, then wait for the keeper.
	const buyer = await GearKeyring.fromMnemonic(mnemonicGenerate(), 'buyer')
	await ensureFunded(api, await alice(), buyer, 2_000n * UNITS)
	const done: any = await send(L.functions.Buy(token, 0n, 4_294_967_295), buyer, 1_000n * UNITS)
	assert(done.ok?.completed_curve, 'curve completed')
	const deadline = Date.now() + 180_000
	let state = ''
	while (Date.now() < deadline) {
		state = ((await L.queries.LaunchInfo(token).call()) as any).state
		if (state === 'Graduated') break
		await new Promise((r) => setTimeout(r, 3000))
	}
	assert(state === 'Graduated', `keeper graduated the launch (state ${state})`)
	console.log('keeper graduated', token)
	console.log('GASLESS OK')
	await api.disconnect()
}

main().catch((e) => {
	console.error(e)
	process.exit(1)
})
