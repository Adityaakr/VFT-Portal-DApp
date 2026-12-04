/**
 * Deploys the launchpad to Vara mainnet. Run it yourself; the seed never leaves your shell:
 *
 *   NODE_ADDRESS=wss://rpc.vara.network CONFIRM_MAINNET=yes ADMIN_SEED='…' \
 *   TREASURY=<address> RAISE_TARGET_VARA=1414000 [GRADUATION_FEE_VARA=…] [FINAL_ADMIN=<address>] \
 *   npx tsx src/deploy-mainnet.ts
 *
 * FINAL_ADMIN only nominates the next admin: that account must then call `AcceptAdmin`.
 */
import { GearKeyring, HexString } from '@gear-js/api'
import { decodeAddress } from '@polkadot/util-crypto'
import { u8aToHex } from '@polkadot/util'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, UNITS, TOKEN, LP_DEAD, connectAny as connect, deploy, hexOf, loadSails, send, uploadCode, wasm } from './lib.js'

// Read from app.rivrdex.io's config and checked on chain 2026-10-31 (the factory has live wVARA
// pairs; wVARA reports "Wrapped Vara" / WVARA / 12 decimals).
const RIVR_FACTORY: HexString = '0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21'
const WVARA: HexString = '0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17'

const GAS = {
	gas_for_vft_init: 60_000_000_000n,
	gas_for_token_ops: 20_000_000_000n,
	gas_for_reply_deposit: 20_000_000_000n,
	reply_timeout: 100,
	gas_for_create_pair: 320_000_000_000n,
	gas_for_add_liquidity: 220_000_000_000n,
}
const DEPLOY_GAS = 400_000_000_000n
const DAY_BLOCKS = 28_800 // 3 s blocks

function env(name: string): string {
	const v = process.env[name]?.trim()
	if (!v) throw new Error(`set ${name}`)
	return v
}

/** Accepts SS58 or 0x hex and returns the 32-byte hex form Sails `actor_id` args expect. */
const actorId = (addr: string): HexString => u8aToHex(decodeAddress(addr)) as HexString

async function main() {
	if (process.env.CONFIRM_MAINNET !== 'yes') throw new Error('set CONFIRM_MAINNET=yes to deploy to mainnet')
	const treasury = actorId(env('TREASURY'))
	const raise = BigInt(env('RAISE_TARGET_VARA')) * UNITS
	// What the pool does not take: by default a sixth of the raise (about $100 of $600), split
	// between the creator and the treasury after the 1 VARA pair fee.
	const gradFee = process.env.GRADUATION_FEE_VARA ? BigInt(process.env.GRADUATION_FEE_VARA) * UNITS : raise / 6n
	const reserve = BigInt(process.env.RESERVE_VARA ?? '5000') * UNITS
	const newAdmin = process.env.FINAL_ADMIN ? actorId(process.env.FINAL_ADMIN) : undefined

	const { api, parser } = await connect()
	const chain = (await api.rpc.system.chain()).toString()
	if (chain !== 'Vara Network') throw new Error(`connected to "${chain}", not Vara mainnet`)
	const admin = await GearKeyring.fromSuri(env('ADMIN_SEED'))
	console.log('chain', chain, 'spec', api.runtimeVersion.specVersion.toString(), 'deployer', admin.address)

	const vftCode = await uploadCode(api, admin, wasm('tokenator_vft.opt.wasm'))
	console.log('VFT code', vftCode)
	const lpSails = await loadSails(api, parser, 'launchpad.idl')
	const config = {
		vft_code_id: vftCode,
		addrs: { rivr_factory: RIVR_FACTORY, wvara: WVARA, lp_dead: LP_DEAD, treasury },
		raise_target_vara: raise,
		graduation_fee_vara: gradFee,
		pair_creation_fee_vara: 1n * UNITS,
		total_supply: 1_000_000_000n * TOKEN,
		curve_supply: 800_000_000n * TOKEN,
		token_decimals: 18,
		fee_bps: 100,
		creator_fee_bps: 50,
		min_trade_vara: 1n * UNITS,
		min_free_balance: 5n * UNITS,
		graduation_timeout_blocks: DAY_BLOCKS,
		launch_cooldown_blocks: DAY_BLOCKS,
		graduation_creator_share_bps: 5_000,
		max_launches_per_day: Number(process.env.MAX_LAUNCHES_PER_DAY ?? '200'),
		gas: GAS,
	}
	const launchpad = await deploy(lpSails.ctors.New.fromCode(wasm('launchpad.opt.wasm'), config), admin, DEPLOY_GAS)
	lpSails.setProgramId(launchpad)
	await send(lpSails.services.Launchpad.functions.TopUpReserve(), admin, reserve)
	const free = await lpSails.services.Launchpad.queries.FreeBalance().call()
	console.log('launchpad', launchpad, 'free balance', free)

	if (newAdmin && newAdmin !== hexOf(admin)) {
		await send(lpSails.services.Launchpad.functions.SetAdmin(newAdmin), admin)
		console.log('admin nominated:', newAdmin, '(it must call AcceptAdmin to take over)')
	}

	const out = { node: api.provider.endpoint, launchpad, vftCode, rivrFactory: RIVR_FACTORY, wvara: WVARA, treasury, raise: raise.toString(), graduationFee: gradFee.toString() }
	writeFileSync(join(ROOT, 'deployed-mainnet.json'), JSON.stringify(out, null, 2))
	console.log('wrote deployed-mainnet.json\n\nNEXT_PUBLIC_LAUNCHPAD_ADDRESS=' + launchpad + '\nLAUNCHPAD_PROGRAM=' + launchpad)
	await api.disconnect()
}

main().catch((e) => {
	console.error(e)
	process.exit(1)
})
