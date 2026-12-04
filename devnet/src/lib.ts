import { GearApi, GearKeyring, HexString, generateCodeHash } from '@gear-js/api'
import { Sails, TransactionBuilder } from 'sails-js'
import { SailsIdlParser } from 'sails-js-parser'
import { stringToU8a, u8aToHex, u8aWrapBytes } from '@polkadot/util'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const NODE = process.env.NODE_ADDRESS ?? 'ws://127.0.0.1:9944'
export const UNITS = 1_000_000_000_000n // 1 VARA
export const TOKEN = 10n ** 18n

export const LP_DEAD: HexString = ('0x' + '01'.repeat(32)) as HexString

/** A signing key pair, as GearKeyring makes it (`@polkadot/keyring` is not a direct dependency). */
export type KeyringPair = Awaited<ReturnType<typeof GearKeyring.fromSuri>>

/** Genesis hash of Vara mainnet. */
export const VARA_MAINNET_GENESIS = '0xfe1b4c55fd4d668101126434206571a7838a8b6b93a6d1b95d607e78e6c53763'

/**
 * True for a throwaway chain: the node reports a Development or Local chain type (`gear --dev`
 * is Development) and the genesis is not mainnet's. How the node is reached does not count: a
 * mainnet node behind a localhost tunnel is still mainnet.
 */
export function isDevChain(chainType: string, genesis: string): boolean {
	return (chainType === 'Development' || chainType === 'Local') && genesis.toLowerCase() !== VARA_MAINNET_GENESIS
}

export function wasm(name: string): Buffer {
	return readFileSync(join(ROOT, 'wasm', name))
}

export function idl(name: string): string {
	return readFileSync(join(ROOT, 'idl', name), 'utf8')
}

/** Connects to NODE_ADDRESS whatever the chain is. Only deploy-mainnet.ts, which checks the genesis itself. */
export async function connectAny() {
	const api = await GearApi.create({ providerAddress: NODE })
	const parser = await SailsIdlParser.new()
	return { api, parser }
}

/**
 * Connects to NODE_ADDRESS and refuses anything but a dev chain. Every script here signs with
 * public dev keys (//Alice, //Bob, //Charlie, //TraderN) or spends test funds, so it must never
 * run against a live network, whatever NODE_ADDRESS says (P4A-14).
 */
export async function connect() {
	const { api, parser } = await connectAny()
	const chainType = (await api.rpc.system.chainType()).type
	const genesis = api.genesisHash.toHex()
	if (!isDevChain(chainType, genesis)) {
		const chain = (await api.rpc.system.chain()).toString()
		await api.disconnect()
		throw new Error(`refusing to run against "${chain}" (${chainType}, genesis ${genesis}): these scripts are for a local --dev chain only`)
	}
	return { api, parser }
}

export async function loadSails(api: GearApi, parser: SailsIdlParser, idlName: string, programId?: HexString) {
	const sails = new Sails(parser)
	sails.parseIdl(idl(idlName))
	sails.setApi(api)
	if (programId) sails.setProgramId(programId)
	return sails
}

export const alice = (): Promise<KeyringPair> => GearKeyring.fromSuri('//Alice')
export const bob = (): Promise<KeyringPair> => GearKeyring.fromSuri('//Bob')
export const charlie = (): Promise<KeyringPair> => GearKeyring.fromSuri('//Charlie')

export async function send<T>(tx: TransactionBuilder<T>, signer: KeyringPair, value = 0n, gas?: bigint): Promise<T> {
	tx.withAccount(signer)
	if (value > 0n) tx.withValue(value)
	if (gas) tx.withGas(gas)
	else await tx.calculateGas(true, 15)
	const { response } = await tx.signAndSend()
	return response()
}

/**
 * An image link the launchpad accepts: `ipfs://` and a 32-128 character CID (P2C-11). This is
 * IPFS's well-known example CID; the devnet tokens only need a valid link.
 */
export const PLACEHOLDER_IMAGE = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

/** Current best block number. */
export async function blockNumber(api: GearApi): Promise<number> {
	return (await api.rpc.chain.getHeader()).number.toNumber()
}

/** Waits until the chain reaches `block` (3 s blocks on a dev node). */
export async function waitForBlock(api: GearApi, block: number, timeoutMs = 600_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while ((await blockNumber(api)) < block) {
		if (Date.now() > deadline) throw new Error(`block ${block} not reached in ${timeoutMs / 1000} s`)
		await new Promise((r) => setTimeout(r, 1500))
	}
}

/** Deploys a program via a ctor TransactionBuilder and returns its program id. */
export async function deploy(tx: TransactionBuilder<unknown>, signer: KeyringPair, gas: bigint, value = 0n): Promise<HexString> {
	tx.withAccount(signer)
	if (value > 0n) tx.withValue(value)
	tx.withGas(gas)
	const { response } = await tx.signAndSend()
	await response()
	const programId = (tx as unknown as { programId?: HexString }).programId
	if (!programId) throw new Error('no programId on ctor tx')
	return programId
}

/** Uploads wasm as code only (no program) and returns its CodeId. */
export async function uploadCode(api: GearApi, signer: KeyringPair, bytes: Buffer): Promise<HexString> {
	let codeHash: HexString
	try {
		codeHash = (await api.code.upload(bytes)).codeHash
	} catch (e) {
		// The code id is the blake2 hash of the bytes, so an existing upload is reusable.
		if (String(e).includes('Code already exists')) return (await api.code.upload(bytes).catch(() => null), generateCodeHash(bytes))
		throw e
	}
	await new Promise<void>((resolve, reject) => {
		api.code
			.signAndSend(signer, ({ events, status }) => {
				if (status.isInBlock) {
					for (const { event } of events) {
						if (api.events.system.ExtrinsicFailed.is(event)) reject(new Error('code upload failed'))
					}
					resolve()
				}
			})
			.catch(reject)
	})
	return codeHash
}

export interface Deployed {
	node: string
	wvara: HexString
	rivrFactory: HexString
	rivrPairCode: HexString
	vftCode: HexString
	launchpad: HexString
	treasury: HexString
}

export const DEPLOYED_PATH = join(ROOT, 'deployed.json')

export function readDeployed(): Deployed {
	if (!existsSync(DEPLOYED_PATH)) throw new Error('run `pnpm run deploy:local` first')
	return JSON.parse(readFileSync(DEPLOYED_PATH, 'utf8'))
}

export function writeDeployed(d: Deployed) {
	writeFileSync(DEPLOYED_PATH, JSON.stringify(d, null, 2))
}

/** Tops up `to` from `from` when its free balance is below `min` (dev chain only funds Alice/Bob). */
export async function ensureFunded(api: GearApi, from: KeyringPair, to: KeyringPair, min: bigint) {
	const free = (await api.balance.findOut(to.address)).toBigInt()
	if (free >= min) return
	await new Promise<void>((resolve, reject) => {
		api.tx.balances
			.transferKeepAlive(to.address, min * 2n)
			.signAndSend(from, ({ status, dispatchError }) => {
				if (dispatchError) reject(new Error(dispatchError.toString()))
				if (status.isInBlock) resolve()
			})
			.catch(reject)
	})
}

/** 0x-prefixed 32-byte public key of a keypair (what Sails `actor_id` args expect). */
export const hexOf = (pair: KeyringPair): HexString => u8aToHex(pair.addressRaw) as HexString

export const fmtVara = (planck: bigint) => `${Number(planck / 1_000_000n) / 1_000_000} VARA`
export const fmtTokens = (units: bigint) => `${(units / TOKEN).toLocaleString()} tokens`

/**
 * The text voucher-server checks (voucher-server/src/auth.ts `sponsorMessage`): bound to the
 * chain's genesis hash and the launchpad, all hex values 0x + 64 lowercase characters.
 */
export function sponsorMessage(chain: HexString, launchpad: HexString, address: HexString, timestamp: number): string {
	return [
		'Tokenator gas sponsorship',
		`chain: ${chain}`,
		`launchpad: ${launchpad}`,
		`address: ${address}`,
		`timestamp: ${timestamp}`,
	].join('\n')
}

/** A request body as a browser wallet would make it: `signRaw` wraps the text in <Bytes>. */
export function signedRequest(pair: KeyringPair, chain: HexString, launchpad: HexString, timestamp: number) {
	const address = hexOf(pair).toLowerCase() as HexString
	const message = sponsorMessage(chain.toLowerCase() as HexString, launchpad.toLowerCase() as HexString, address, timestamp)
	const signature = u8aToHex(pair.sign(u8aWrapBytes(stringToU8a(message))))
	return { address, timestamp, signature }
}
