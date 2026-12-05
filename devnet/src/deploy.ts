import { HexString } from '@gear-js/api'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, UNITS, TOKEN, LP_DEAD, alice, connect, deploy, hexOf, loadSails, send, uploadCode, wasm, writeDeployed } from './lib.js'

const GAS = {
	gas_for_vft_init: 60_000_000_000n,
	gas_for_token_ops: 20_000_000_000n,
	gas_for_reply_deposit: 20_000_000_000n,
	reply_timeout: 100,
	gas_for_create_pair: 320_000_000_000n,
	gas_for_add_liquidity: 220_000_000_000n,
}

/** A whole number from the environment, or `fallback`. */
function envNumber(name: string, fallback: bigint): bigint {
	const raw = process.env[name]?.trim()
	if (!raw) return fallback
	if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number, got "${raw}"`)
	return BigInt(raw)
}

async function main() {
	const { api, parser } = await connect()
	const admin = await alice()
	const treasury = ('0x' + 'aa'.repeat(32)) as HexString
	console.log('node', api.runtimeVersion.specName.toString(), 'spec', api.runtimeVersion.specVersion.toString())

	// 1. wVARA stand-in (awesome-sails test app): constructor New(), then allocate the first shards.
	const wvaraSails = await loadSails(api, parser, 'wvara.idl')
	const DEPLOY_GAS = 400_000_000_000n
	// Fund the keeper account (Bob on the dev chain) so it is separate from the issuer.
	const wvara = await deploy(wvaraSails.ctors.New.fromCode(wasm('wvara.opt.wasm')), admin, DEPLOY_GAS)
	wvaraSails.setProgramId(wvara)
	await send(wvaraSails.services.VftExtension.functions.AllocateNextBalancesShard(), admin, 0n, 700_000_000_000n)
	await send(wvaraSails.services.VftExtension.functions.AllocateNextAllowancesShard(), admin, 0n, 700_000_000_000n)
	console.log('wVARA', wvara)

	// 2. RivrDEX: Pair code, then Factory.
	const rivrPairCode = await uploadCode(api, admin, wasm('rivr_pair.opt.wasm'))
	console.log('RivrDEX pair code', rivrPairCode)
	const factorySails = await loadSails(api, parser, 'rivr_factory.idl')
	const factoryConfig = {
		gas_for_token_ops: 20_000_000_000n,
		gas_for_reply_deposit: 20_000_000_000n,
		reply_timeout: 100,
		gas_for_full_tx: 100_000_000_000n,
		gas_for_pair_creation: 200_000_000_000n,
		gas_to_change_fee_to: 20_000_000_000n,
	}
	const rivrFactory = await deploy(
		factorySails.ctors.New.fromCode(
			wasm('rivr_factory.opt.wasm'),
			rivrPairCode,
			hexOf(admin),
			hexOf(admin),
			factoryConfig,
			treasury
		),
		admin,
		DEPLOY_GAS
	)
	console.log('RivrDEX factory', rivrFactory)

	// 3. Tokenator VFT code (ported build) and the launchpad.
	const vftCode = await uploadCode(api, admin, wasm('tokenator_vft.opt.wasm'))
	console.log('VFT code', vftCode)
	const lpSails = await loadSails(api, parser, 'launchpad.idl')
	const config = {
		vft_code_id: vftCode,
		addrs: { rivr_factory: rivrFactory, wvara, lp_dead: LP_DEAD, treasury },
		raise_target_vara: 600n * UNITS,
		// About a sixth of the raise stays out of the pool: pair fee, then creator and treasury halves.
		graduation_fee_vara: 100n * UNITS,
		pair_creation_fee_vara: 1n * UNITS,
		total_supply: 1_000_000_000n * TOKEN,
		curve_supply: 800_000_000n * TOKEN,
		token_decimals: 18,
		fee_bps: 100,
		creator_fee_bps: 50,
		min_trade_vara: 1n * UNITS,
		// The launchpad refuses a floor below the existential deposit (each spawn costs one).
		min_free_balance: bigMax(5n * UNITS, api.existentialDeposit.toBigInt()),
		graduation_timeout_blocks: 1_000,
		launch_cooldown_blocks: 20,
		graduation_creator_share_bps: 5_000,
		max_launches_per_day: 500,
		// Owner decisions 2026-12-04, small on a dev chain so the smoke test covers them: a launch
		// fee (M-05), a short anti-snipe window with a per-buy cap and a creator cap (M-09).
		launch_fee_vara: envNumber('LAUNCH_FEE_VARA', 1n) * UNITS,
		snipe_window_blocks: Number(envNumber('SNIPE_WINDOW_BLOCKS', 20n)),
		snipe_max_buy_bps: Number(envNumber('SNIPE_MAX_BUY_BPS', 1_000n)),
		creator_max_bps: Number(envNumber('CREATOR_MAX_BPS', 1_000n)),
		gas: GAS,
		// Re-check of 2026-12-04 (S2; owners' decisions OD-3, OD-4), short on a dev chain: the
		// listing deadline from Ready, the wait before a Stuck launch may be unwound (longer than
		// graduation_timeout_blocks) and the wait for a RivrDEX pair to settle a deposit
		// (3 * (pair reply timeout 100 + 1) + 10).
		graduation: {
			listing_deadline_blocks: Number(envNumber('LISTING_DEADLINE_BLOCKS', 2_000n)),
			stuck_timeout_blocks: Number(envNumber('STUCK_TIMEOUT_BLOCKS', 3_000n)),
			pair_settle_blocks: Number(envNumber('PAIR_SETTLE_BLOCKS', 313n)),
		},
	}
	// No nominee: //Alice stays admin on a dev chain.
	const launchpad = await deploy(lpSails.ctors.New.fromCode(wasm('launchpad.opt.wasm'), config, null), admin, DEPLOY_GAS)
	lpSails.setProgramId(launchpad)
	await send(lpSails.services.Launchpad.functions.TopUpReserve(), admin, 50n * UNITS)
	const free = await lpSails.services.Launchpad.queries.FreeBalance().call()
	console.log('launchpad', launchpad, 'free balance', free)

	const deployed = {
		node: api.provider.endpoint as string,
		wvara,
		rivrFactory,
		rivrPairCode,
		vftCode,
		launchpad,
		treasury,
	}
	writeDeployed(deployed)
	writeFileSync(
		join(ROOT, '..', 'frontend', '.env.local'),
		[
			`NEXT_PUBLIC_NODE_ADDRESS=${deployed.node}`,
			`NEXT_PUBLIC_LAUNCHPAD_ADDRESS=${deployed.launchpad}`,
			`NEXT_PUBLIC_RIVRDEX_FACTORY=${deployed.rivrFactory}`,
			`NEXT_PUBLIC_WVARA_ADDRESS=${deployed.wvara}`,
			`NEXT_PUBLIC_RIVRDEX_APP=https://app.rivrdex.io`,
			`NEXT_PUBLIC_VOUCHER_API=http://localhost:4010`,
			`NEXT_PUBLIC_EXPLORER=http://localhost:4350/graphql`,
			'',
		].join('\n')
	)
	console.log('wrote deployed.json and frontend/.env.local')
	await api.disconnect()
}

main().catch((e) => {
	console.error(e)
	process.exit(1)
})

function bigMax(a: bigint, b: bigint): bigint {
	return a > b ? a : b
}
