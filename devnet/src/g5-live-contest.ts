/**
 * G5-A1 live check, on a local dev node only (`connect` refuses any other chain). Ported from the
 * G5 review (2026-12-08, its Appendix B.3) and turned into a check of the G6 fix.
 *
 * One sold-out launch at FindOrCreatePair. In each round the attacker's underfunded `Graduate`
 * (tip first) and a funded `Graduate` land in the same block, so the funded one is refused with
 * `GraduationInProgress` (a contest). Rounds are `gapBlocks` apart. Before G6 each contest moved
 * the listing deadline one block (G5 measured 6 blocks for 6 contests 2 blocks apart); now it moves
 * by the blocks since the previous contest (or since `Ready`), at most `CONTEST_GAP_CAP_BLOCKS`
 * (1,200), so the extension covers the whole contested time. Exits 1 if it does not.
 *
 * args: <attackerGgas> <rounds> [gapBlocks=2]   (G5 used 60 Ggas, 6 rounds)
 */
import { GearKeyring, type HexString } from '@gear-js/api'
import { UNITS, connect, ensureFunded, loadSails, readDeployed, send, PLACEHOLDER_IMAGE } from './lib.js'

const G = 1_000_000_000n
const CONTEST_GAP_CAP_BLOCKS = 1_200
const [gasArg, roundsArg, gapArg] = process.argv.slice(2)
if (!gasArg || !roundsArg) throw new Error('usage: g5-live-contest.ts <attackerGgas> <rounds> [gapBlocks]')
const gap = Math.max(1, Number(gapArg ?? 2))
const d = readDeployed()
const { api, parser } = await connect()
const alice = await GearKeyring.fromSuri('//Alice')
const [creator, buyer, attacker, keeper] = await Promise.all(['G5c', 'G5b', 'G5a', 'G5k'].map((s) => GearKeyring.fromSuri(`//Alice//${s}`)))
for (const k of [creator, buyer, attacker, keeper]) await ensureFunded(api, alice, k, 5_000n * UNITS)
const lp = await loadSails(api, parser, 'launchpad.idl', d.launchpad)
const L = lp.services.Launchpad
const bal = async (a: string) => (await api.balance.findOut(a)).toBigInt()
const head = async () => (await api.rpc.chain.getHeader()).number.toNumber()
const info = async (t: HexString): Promise<any> => L.queries.LaunchInfo(t).call()
const nextHead = () =>
	new Promise<number>((resolve) => {
		let first = true
		let unsub: any
		api.rpc.chain
			.subscribeNewHeads((h: any) => {
				if (first) return void (first = false)
				unsub?.()
				resolve(h.number.toNumber())
			})
			.then((u: any) => (unsub = u))
	})

const cfg: any = await L.queries.Config().call()
const fee = BigInt(cfg.launch_fee_vara)
const meta = {
	name: `Contest ${Date.now().toString(36)}`,
	symbol: 'CNT' + Array.from({ length: 4 }, () => 'CDFHJKPQXY'[Math.floor(Math.random() * 10)]).join(''),
	description: 'g5 contest',
	image: PLACEHOLDER_IMAGE,
	website: null,
	telegram: null,
	twitter: null,
	discord: null,
	tokenomics: null,
}
const tv = Number(await L.queries.TermsVersion().call())
const launched: any = await send(L.functions.Launch(meta, Array.from({ length: 32 }, () => 7), 0n, fee, tv), creator, fee)
const token = launched.ok as HexString
let li = await info(token)
console.log(`G5LIVE launched ${token}; snipe_until ${li.snipe_until}; head ${await head()}`)
while ((await head()) <= Number(li.snipe_until)) await nextHead()
await send(L.functions.Buy(token, 0n, 4_294_967_295), buyer, 1_000n * UNITS)
li = await info(token)
const readyAt = Number(li.ready_at)
console.log(`G5LIVE ${li.state}; ready_at ${readyAt}; listing deadline ${readyAt + Number(li.listing_deadline_blocks)}`)
const w: any = await send(L.functions.Graduate(token), keeper)
li = await info(token)
console.log(`G5LIVE first Graduate -> ${JSON.stringify(w)}; now ${li.state}/${li.step} extension ${li.listing_extension}`)

const payload = L.functions.Graduate.encodePayload(token) as HexString
function submit(signer: any, gasLimit: bigint, tip: bigint) {
	const ext = api.message.send({ destination: d.launchpad, payload, gasLimit, value: 0 } as any)
	return new Promise<{ block: string; msgId: string }>((resolve, reject) => {
		ext
			.signAndSend(signer, { nonce: -1, tip }, ({ status, events, dispatchError }: any) => {
				if (dispatchError) reject(new Error(dispatchError.toString()))
				else if (status.isInBlock) {
					let msgId = ''
					for (const { event } of events) if (event.section === 'gear' && event.method === 'MessageQueued') msgId = event.data.id.toHex()
					resolve({ block: status.asInBlock.toHex(), msgId })
				}
			})
			.catch(reject)
	})
}
async function replyOf(blockHash: string, msgId: string): Promise<{ block: number; text: string }> {
	let n = (await api.rpc.chain.getHeader(blockHash)).number.toNumber()
	for (let i = 0; i < 4; i++, n++) {
		while ((await head()) < n) await nextHead()
		const at = await api.at(await api.rpc.chain.getBlockHash(n))
		for (const { event } of (await at.query.system.events()) as any) {
			if (event.section !== 'gear' || event.method !== 'UserMessageSent') continue
			const m = event.data.message
			if (m.details.isSome && m.details.unwrap().to.toHex() === msgId) {
				const text = Buffer.from(m.payload.toU8a(true)).toString('utf8').replace(/[^\x20-\x7e]/g, '.')
				return { block: n, text: `#${n} ${m.details.unwrap().code.isSuccess ? 'OK' : 'ERR'} ${text.slice(0, 80)}` }
			}
		}
	}
	return { block: -1, text: '<no reply seen>' }
}

const a0 = await bal(attacker.address)
const contests: number[] = []
let previous = readyAt
let expected = 0
for (let i = 0; i < Number(roundsArg); i++) {
	const before = await info(token)
	const target = (await head()) + gap
	while ((await head()) < target) await nextHead()
	const [a, k] = await Promise.all([submit(attacker, BigInt(gasArg) * G, 10n ** 10n), submit(keeper, 700n * G, 1n)])
	const [ra, rk] = [await replyOf(a.block, a.msgId), await replyOf(k.block, k.msgId)]
	const after = await info(token)
	const moved = Number(after.listing_extension) - Number(before.listing_extension)
	if (moved > 0) {
		// A contest: the extension moved by the blocks since the previous one (or Ready), capped.
		contests.push(rk.block)
		expected += Math.min(rk.block - previous, CONTEST_GAP_CAP_BLOCKS)
		previous = rk.block
	}
	console.log(
		`G5LIVE round ${i + 1}: same block ${a.block === k.block} | attacker ${ra.text} | keeper ${rk.text} | ${before.step} -> ${after.state}/${after.step} extension ${before.listing_extension} -> ${after.listing_extension} (+${moved})`,
	)
}
const fin = await info(token)
const extension = Number(fin.listing_extension)
const spent = Number(a0 - (await bal(attacker.address))) / 1e12
console.log(
	`G5LIVE RESULT at ${gasArg} Ggas, ${gap} blocks apart: ${roundsArg} rounds, ${contests.length} contests; ${fin.state}/${fin.step}; extension ${extension} (contested time ${expected}); attacker spent ${spent} VARA`,
)
await api.disconnect()
if (contests.length === 0) {
	console.log('G5LIVE no contest landed (try another attacker gas)')
	process.exit(2)
}
if (extension < expected) {
	console.log(`G5LIVE FAIL: the extension (${extension}) does not cover the contested time (${expected}) (G5-A1)`)
	process.exit(1)
}
console.log('G5LIVE OK: the extension covers the contested time (G5-A1)')
