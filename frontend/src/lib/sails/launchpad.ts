/* eslint-disable */

import { CodeId, ActorId, MessageId, TransactionBuilder, QueryBuilder, getServiceNamePrefix, getFnNamePrefix, ZERO_ADDRESS } from 'sails-js';
import { GearApi, BaseGearProgram, HexString } from '@gear-js/api';
import { TypeRegistry } from '@polkadot/types';

export interface Config {
  vft_code_id: CodeId;
  addrs: Addrs;
  /**
   * Gross VARA (planck) a curve must take in before it graduates. Set by the operator from
   * the USD target and the VARA price; frozen per launch.
  */
  raise_target_vara: number | string | bigint;
  /**
   * VARA kept out of the pool at graduation to pay pair creation, LP account ED and gas.
  */
  graduation_fee_vara: number | string | bigint;
  /**
   * VARA the RivrDEX factory requires with `CreatePair` (exactly 1 VARA on mainnet).
  */
  pair_creation_fee_vara: number | string | bigint;
  total_supply: number | string | bigint;
  curve_supply: number | string | bigint;
  token_decimals: number;
  /**
   * Total trade fee in basis points of the VARA leg.
  */
  fee_bps: number;
  /**
   * Creator's share, in basis points of the VARA leg (must be <= fee_bps).
  */
  creator_fee_bps: number;
  min_trade_vara: number | string | bigint;
  /**
   * Free balance (above all liabilities) the program must keep to spawn a token.
  */
  min_free_balance: number | string | bigint;
  /**
   * Blocks after a graduation first fails (`Failed` before the deposit, or `Stuck`) before
   * anyone may `Unwind` it. A launch waiting in `Ready` is never unwound by time.
  */
  graduation_timeout_blocks: number;
  /**
   * Blocks a creator must wait between launches. Each launch costs the operating reserve the
   * new token's existential deposit, so this bounds how fast one wallet can drain it.
  */
  launch_cooldown_blocks: number;
  /**
   * Share of the graduation fee (after the pair fee) paid to the creator when the token
   * lists, in basis points; the rest goes to the treasury. Frozen per launch.
  */
  graduation_creator_share_bps: number;
  /**
   * Launches the program accepts per day (28 800 blocks). With the launch fee, this is what
   * bounds how fast the reserve and the launch cap can be used up.
  */
  max_launches_per_day: number;
  /**
   * VARA a creator pays with `Launch`, on top of any first buy, so spam launches cost
   * something (audit 2026-12-03, M-05). Booked to the launch's protocol fees (the treasury).
   * At most `MAX_LAUNCH_FEE_VARA`; frozen per launch.
  */
  launch_fee_vara: number | string | bigint;
  /**
   * Blocks after a launch during which one buy may take at most `snipe_max_buy_bps` of the
   * curve supply (audit 2026-12-03, M-09). Zero turns the window off. Frozen per launch.
  */
  snipe_window_blocks: number;
  /**
   * Most tokens one buy may take during the anti-snipe window, in basis points of the curve
   * supply. Frozen per launch.
  */
  snipe_max_buy_bps: number;
  /**
   * Most tokens the creator's own wallet may hold from the curve, in basis points of the curve
   * supply (M-09). Frozen per launch. Other wallets of the creator are not covered.
  */
  creator_max_bps: number;
  gas: GasConfig;
  /**
   * Graduation deadlines and the wait for a RivrDEX pair to settle (re-check of 2026-12-04,
   * RCA-01, RCA-03, RCA-04; owners' decisions OD-3 and OD-4).
  */
  graduation: GraduationTerms;
}

export interface Addrs {
  rivr_factory: ActorId;
  wvara: ActorId;
  lp_dead: ActorId;
  treasury: ActorId;
}

/**
 * Gas budgets for every cross-program message the launchpad sends.
*/
export interface GasConfig {
  /**
   * Gas handed to the VFT constructor when a token is spawned.
  */
  gas_for_vft_init: number | string | bigint;
  /**
   * Gas for a VFT transfer / approve / query and for wVARA mint / burn.
  */
  gas_for_token_ops: number | string | bigint;
  /**
   * Gas reserved for processing the reply of each awaited message.
  */
  gas_for_reply_deposit: number | string | bigint;
  /**
   * Blocks to wait for a reply before the await resolves with a timeout.
  */
  reply_timeout: number;
  /**
   * Gas attached to `Factory.CreatePair` (the factory spawns a Pair program from it).
  */
  gas_for_create_pair: number | string | bigint;
  /**
   * Gas attached to `Pair.AddLiquidity`; must exceed the pair's `gas_for_full_tx`.
  */
  gas_for_add_liquidity: number | string | bigint;
}

/**
 * How long a graduation may take before its holders get their exit, and how long a deposit
 * the pair has not settled is waited for.
*/
export interface GraduationTerms {
  /**
   * Blocks after `Ready` from which a launch whose pool is not deposited yet may be unwound,
   * whatever is delaying it: a third party making the pair refuse every deposit, a starved
   * `Graduate` repeated each block, a dependency down (OD-3; 7 days on mainnet). Frozen per
   * launch.
  */
  listing_deadline_blocks: number;
  /**
   * Blocks a `Stuck` launch (the pair kept its pool) waits before anyone may unwind it, so
   * RivrDEX has time to return the pool first (OD-4; 7 days on mainnet). Longer than the
   * graduation timeout. Frozen per launch.
  */
  stuck_timeout_blocks: number;
  /**
   * Blocks after our `AddLiquidity` was sent before wVARA that left without minting liquidity
   * counts as kept by the pair: the pair's handler makes up to three awaited calls, each
   * bounded by the pair's own reply timeout (`3 * (timeout + 1) + margin`).
  */
  pair_settle_blocks: number;
}

export type LaunchpadError = 
  | { SpawnFailed: string }
  | { TransferFailed: null }
  | { TradeStuck: null }
  | { NotStuck: null }
  | { Unreconcilable: null }
  | { GraduationFailed: { step: GradStep; reason: string; retryable: boolean } }
  | { NotGraduating: null }
  | { FirstBuySkipped: string }
  | { NotUnwindable: null }
  | { NothingToClaim: null }
  | { BelowExistentialDeposit: null }
  /**
   * A sell whose proceeds are below the existential deposit is taken only as a full exit.
   * `min_amount` is the fewest tokens whose sale reaches it now (`U256::MAX` if none does);
   * sell at least that, or everything held (owners' decision OD-1, RCB-02).
  */
  | { SellBelowExistentialDeposit: { min_amount: number | string | bigint } }
  /**
   * `Reclaim` found nothing it can book for this launch: no pool written off, nothing of it
   * left the pinned pair since the write-off, or no unattributed wVARA covers it yet (RCA-04,
   * G3 N-3).
  */
  | { NotReclaimable: null }
  /**
   * Another message holds the launch's lock. The refusal is recorded: if that message then
   * cannot finish its step, the blocks it held the lock move the listing deadline (G3 N-5).
  */
  | { GraduationInProgress: null };

export type GradStep = "WrapVara" | "FindOrCreatePair" | "ApproveToken" | "ApproveWvara" | "AddLiquidity" | "BurnLp" | "UnlockTransfers" | "RevokeMinter" | "RevokeBurner" | "RevokeAdmin" | "Settle" | "Done";

export interface TradeReceipt {
  seq: number | string | bigint;
  side: Side;
  vara: number | string | bigint;
  tokens: number | string | bigint;
  fee: number | string | bigint;
  price_after_e18: number | string | bigint;
  completed_curve: boolean;
}

export type Side = "Buy" | "Sell";

export interface TokenMeta {
  name: string;
  symbol: string;
  description: string;
  image: string;
  website: string | null;
  telegram: string | null;
  twitter: string | null;
  discord: string | null;
  tokenomics: string | null;
}

/**
 * An admin change waiting out the timelock (audit 2026-12-03, H-03, M-06; owners' decision of
 * 2026-12-04). Pausing buys is not one: it applies at once.
*/
export type AdminChange = 
  | { RaiseTarget: number | string | bigint }
  /**
   * Treasury of launches created after the change; live launches keep theirs.
  */
  | { Treasury: ActorId }
  | { Gas: GasConfig }
  | { Fees: { fee_bps: number; creator_fee_bps: number; graduation_fee_vara: number | string | bigint } }
  | { Limits: { min_trade_vara: number | string | bigint; min_free_balance: number | string | bigint; graduation_timeout_blocks: number; launch_cooldown_blocks: number } }
  | { LaunchPolicy: { graduation_creator_share_bps: number; max_launches_per_day: number } }
  | { LaunchFee: number | string | bigint }
  | { AntiSnipe: { snipe_window_blocks: number; snipe_max_buy_bps: number; creator_max_bps: number } }
  /**
   * Nominates the next admin; it takes over when it calls `AcceptAdmin`.
  */
  | { Admin: ActorId }
  /**
   * Listing deadline, `Stuck` timeout and pair settle wait of launches created after the
   * change; live launches keep theirs (G3 N-6).
  */
  | { Graduation: GraduationTerms };

export interface Launch {
  token: ActorId;
  creator: ActorId;
  name: string;
  symbol: string;
  state: LaunchState;
  step: GradStep;
  v0: number | string | bigint;
  t0: number | string | bigint;
  virtual_vara: number | string | bigint;
  virtual_tokens: number | string | bigint;
  curve_supply: number | string | bigint;
  real_remaining: number | string | bigint;
  pool_tokens: number | string | bigint;
  /**
   * VARA held for sell-backs (and, once Ready, for the pool).
  */
  escrow: number | string | bigint;
  pool_vara: number | string | bigint;
  graduation_fee: number | string | bigint;
  pair_creation_fee: number | string | bigint;
  creator_fees: number | string | bigint;
  protocol_fees: number | string | bigint;
  trade_seq: number | string | bigint;
  busy: PendingTrade | null;
  /**
   * Set while a graduation step, an unwind or a reconcile has a message in flight.
  */
  lock: boolean;
  /**
   * Block after which `lock` is ignored: its holder can no longer be waiting on any reply, so
   * it trapped or ran out of gas after an await and anyone may resume.
  */
  lock_expires_at: number;
  /**
   * Message that holds `lock`. Only that message releases it or applies a step's result, so a
   * continuation that resumes after its lock expired and was taken over cannot undo the new
   * holder's work (audit 2026-12-03, M-01).
  */
  lock_owner: MessageId | null;
  /**
   * The pair pinned at `FindOrCreatePair`; no later step asks the factory again (plan 4.5).
  */
  pair: ActorId;
  /**
   * This launch's escrow paid the pair fee for a `CreatePair`. It pays it once: a retry after
   * a timeout sends the fee out of the operating reserve (re-check RCA-10).
  */
  pair_created_by_us: boolean;
  wvara_is_token0: boolean;
  wrapped: boolean;
  liquidity_added: boolean;
  /**
   * Our own (token, LP) balances read just before our AddLiquidity was sent. Only our
   * deposit can lower the first and raise the second at once, so a resume after a lost reply
   * tells from them whether it landed; reserves are moved by anyone and are not trusted.
  */
  pre_add_balances: [number | string | bigint, number | string | bigint] | null;
  /**
   * Block our last `AddLiquidity` was sent. A resume that finds the pool's wVARA missing waits
   * `PAIR_SETTLE_BLOCKS` from here for the pair to finish (refund or mint) before it concludes
   * that the pair kept it.
  */
  deposit_sent_at: number;
  lp_burned: number | string | bigint;
  roles_renounced: boolean;
  created_at: number;
  ready_at: number;
  fail_reason: string;
  fail_retryable: boolean;
  /**
   * Block of the first failure since the last completed step. Failed retries keep it, so an
   * early unwind waits `graduation_timeout_blocks` from here whatever the retry traffic.
  */
  failed_since: number | null;
  /**
   * Frozen at creation, like the fees: an admin change cannot shorten a live launch's wait.
  */
  graduation_timeout_blocks: number;
  addrs: Addrs;
  terms_hash: Array<number>;
  fee_bps: number;
  creator_fee_bps: number;
  graduation_creator_share_bps: number;
  /**
   * Launch fee the creator paid (M-05). Its first part, up to the existential deposit,
   * refilled the operating reserve, which pays each spawn's deposit; the rest was booked to
   * `protocol_fees` (G3 N-4).
  */
  launch_fee: number | string | bigint;
  /**
   * Block the anti-snipe window ends (exclusive) if buys are never paused: `created_at` plus
   * the window. The window's clock stops while buys are paused, so the window really ends
   * `State::snipe_end` (G3 N-4). `LaunchInfo` returns that block here.
  */
  snipe_until: number;
  /**
   * Frozen `Config::snipe_window_blocks`: the window's length before any pause stretches it
   * (the term the creator signed; `snipe_until` moves, this does not).
  */
  snipe_window_blocks: number;
  /**
   * `State::pause_clock` when the launch was created: the window is extended by the blocks
   * buys were paused after that.
  */
  pause_clock_at_launch: number | string | bigint;
  /**
   * Most curve tokens one wallet may buy in total during the anti-snipe window (M-09, G3 N-4;
   * `State::snipe_bought`).
  */
  snipe_max_tokens: number | string | bigint;
  /**
   * Most curve tokens the creator's wallet may hold from the curve (M-09).
  */
  creator_max_tokens: number | string | bigint;
  /**
   * Curve tokens the creator's wallet holds from curve trades (buys minus sells). Transfers
   * are locked until graduation, so this is its whole balance; an approved spender can only
   * lower it, which makes the cap stricter, never looser.
  */
  creator_bought: number | string | bigint;
  /**
   * The LP transfer to the dead address failed at `BurnLp` (the pair pauses its LP token during
   * any liquidity call, anyone's, and RivrDEX's admin can pause it too), so graduation went on
   * without the burn and the LP sits in the launchpad until anyone calls `BurnDeferredLp`
   * (audit 2026-12-03, P3-04; re-check RCA-01, RCA-05).
  */
  lp_burn_deferred: boolean;
  /**
   * Frozen `GraduationTerms::listing_deadline_blocks` (OD-3).
  */
  listing_deadline_blocks: number;
  /**
   * Frozen `GraduationTerms::stuck_timeout_blocks` (OD-4).
  */
  stuck_timeout_blocks: number;
  /**
   * Frozen `GraduationTerms::pair_settle_blocks`: the settle wait of a deposit whose outcome
   * was not clean, like the other graduation terms out of an admin change's reach (G3 N-6).
  */
  pair_settle_blocks: number;
  /**
   * Blocks added to the listing deadline by contests: each time a message that could not
   * finish its step (too little gas to send or wait for its calls, a lost lock, a trap) held
   * the lock while another `Graduate` was refused for it, the blocks since the previous
   * contest (or since `Ready`), at most `CONTEST_GAP_CAP_BLOCKS`, and at least the blocks it
   * held the lock (G3 N-5, G5-A1). Whoever contests every `Graduate` at least that often
   * keeps the deadline from coming while they pay; one who contests only some of them cannot
   * run the launch into its deadline, since the others list it.
  */
  listing_extension: number;
  /**
   * Block the current lock was taken.
  */
  lock_taken_at: number;
  /**
   * A `Graduate` was refused (`GraduationInProgress`) while the current lock was held.
  */
  lock_contested: boolean;
  /**
   * Block of the last contest that moved the listing deadline (0: none yet). G5-A1.
  */
  last_contest_at: number;
  /**
   * The pinned pair's wVARA balance when the pool was written off (`Stuck`), `None` for a
   * pool never written off. `Reclaim` books at most what the pair's balance dropped since,
   * so it never books wVARA another launch's pair returned (G3 N-3).
  */
  pair_wvara_at_write_off: number | string | bigint | null;
  /**
   * wVARA of the pool the pair kept (`Stuck`) and that has not been reclaimed. It is off the
   * books; `Reclaim` books it for the holders once RivrDEX returns it (RCA-04).
  */
  pool_written_off: number | string | bigint;
  /**
   * Curve tokens sold when the launch was unwound: the holders' shares of anything reclaimed
   * later are per token of this.
  */
  sold_at_abort: number | string | bigint;
  /**
   * VARA reclaimed after the unwind, in total. Each holder's share is
   * `reclaimed * redeemed / sold_at_abort` (`ClaimReclaimed`), whenever it redeemed.
  */
  reclaimed: number | string | bigint;
}

export type LaunchState = "Trading" | "Ready" | "Graduating" | "Graduated" | "Failed" | "Aborted" | "Stuck" | "Spawning";

/**
 * A trade whose VFT transfer is in flight. The curve state has already been moved; the
 * snapshot lets a failed transfer revert it exactly.
*/
export interface PendingTrade {
  side: Side;
  trader: ActorId;
  seq: number | string | bigint;
  vara_gross: number | string | bigint;
  vara_net: number | string | bigint;
  fee_creator: number | string | bigint;
  fee_protocol: number | string | bigint;
  tokens: number | string | bigint;
  prev_virtual_vara: number | string | bigint;
  prev_virtual_tokens: number | string | bigint;
  prev_real_remaining: number | string | bigint;
  prev_escrow: number | string | bigint;
  stuck: boolean;
  /**
   * Block after which the sending message can no longer be waiting on the transfer reply, so
   * a trade still in flight was abandoned (its continuation trapped) and may be reconciled.
  */
  expires_at: number;
}

export interface QueuedChange {
  id: number | string | bigint;
  change: AdminChange;
  /**
   * First block at which the admin may apply it.
  */
  eta: number;
  /**
   * First block at which it can no longer be applied (it must be queued again).
  */
  expires_at: number;
}

export interface Quote {
  side: Side;
  amount_in: number | string | bigint;
  amount_out: number | string | bigint;
  fee_vara: number | string | bigint;
  price_after_e18: number | string | bigint;
  completes_curve: boolean;
  refund_vara: number | string | bigint;
}

export class LaunchpadProgram {
  public readonly registry: TypeRegistry;
  public readonly launchpad: LaunchpadService;
  private _program?: BaseGearProgram;

  constructor(public api: GearApi, programId?: `0x${string}`) {
    const types: Record<string, any> = {
      Config: {"vft_code_id":"[u8;32]","addrs":"Addrs","raise_target_vara":"u128","graduation_fee_vara":"u128","pair_creation_fee_vara":"u128","total_supply":"U256","curve_supply":"U256","token_decimals":"u8","fee_bps":"u16","creator_fee_bps":"u16","min_trade_vara":"u128","min_free_balance":"u128","graduation_timeout_blocks":"u32","launch_cooldown_blocks":"u32","graduation_creator_share_bps":"u16","max_launches_per_day":"u32","launch_fee_vara":"u128","snipe_window_blocks":"u32","snipe_max_buy_bps":"u16","creator_max_bps":"u16","gas":"GasConfig","graduation":"GraduationTerms"},
      Addrs: {"rivr_factory":"[u8;32]","wvara":"[u8;32]","lp_dead":"[u8;32]","treasury":"[u8;32]"},
      GasConfig: {"gas_for_vft_init":"u64","gas_for_token_ops":"u64","gas_for_reply_deposit":"u64","reply_timeout":"u32","gas_for_create_pair":"u64","gas_for_add_liquidity":"u64"},
      GraduationTerms: {"listing_deadline_blocks":"u32","stuck_timeout_blocks":"u32","pair_settle_blocks":"u32"},
      LaunchpadError: {"_enum":{"SpawnFailed":"String","TransferFailed":"Null","TradeStuck":"Null","NotStuck":"Null","Unreconcilable":"Null","GraduationFailed":{"step":"GradStep","reason":"String","retryable":"bool"},"NotGraduating":"Null","FirstBuySkipped":"String","NotUnwindable":"Null","NothingToClaim":"Null","BelowExistentialDeposit":"Null","SellBelowExistentialDeposit":{"min_amount":"U256"},"NotReclaimable":"Null","GraduationInProgress":"Null"}},
      GradStep: {"_enum":["WrapVara","FindOrCreatePair","ApproveToken","ApproveWvara","AddLiquidity","BurnLp","UnlockTransfers","RevokeMinter","RevokeBurner","RevokeAdmin","Settle","Done"]},
      TradeReceipt: {"seq":"u64","side":"Side","vara":"u128","tokens":"U256","fee":"u128","price_after_e18":"U256","completed_curve":"bool"},
      Side: {"_enum":["Buy","Sell"]},
      TokenMeta: {"name":"String","symbol":"String","description":"String","image":"String","website":"Option<String>","telegram":"Option<String>","twitter":"Option<String>","discord":"Option<String>","tokenomics":"Option<String>"},
      AdminChange: {"_enum":{"RaiseTarget":"u128","Treasury":"[u8;32]","Gas":"GasConfig","Fees":{"fee_bps":"u16","creator_fee_bps":"u16","graduation_fee_vara":"u128"},"Limits":{"min_trade_vara":"u128","min_free_balance":"u128","graduation_timeout_blocks":"u32","launch_cooldown_blocks":"u32"},"LaunchPolicy":{"graduation_creator_share_bps":"u16","max_launches_per_day":"u32"},"LaunchFee":"u128","AntiSnipe":{"snipe_window_blocks":"u32","snipe_max_buy_bps":"u16","creator_max_bps":"u16"},"Admin":"[u8;32]","Graduation":"GraduationTerms"}},
      Launch: {"token":"[u8;32]","creator":"[u8;32]","name":"String","symbol":"String","state":"LaunchState","step":"GradStep","v0":"U256","t0":"U256","virtual_vara":"U256","virtual_tokens":"U256","curve_supply":"U256","real_remaining":"U256","pool_tokens":"U256","escrow":"u128","pool_vara":"u128","graduation_fee":"u128","pair_creation_fee":"u128","creator_fees":"u128","protocol_fees":"u128","trade_seq":"u64","busy":"Option<PendingTrade>","lock":"bool","lock_expires_at":"u32","lock_owner":"Option<[u8;32]>","pair":"[u8;32]","pair_created_by_us":"bool","wvara_is_token0":"bool","wrapped":"bool","liquidity_added":"bool","pre_add_balances":"Option<(U256, U256)>","deposit_sent_at":"u32","lp_burned":"U256","roles_renounced":"bool","created_at":"u32","ready_at":"u32","fail_reason":"String","fail_retryable":"bool","failed_since":"Option<u32>","graduation_timeout_blocks":"u32","addrs":"Addrs","terms_hash":"[u8; 32]","fee_bps":"u16","creator_fee_bps":"u16","graduation_creator_share_bps":"u16","launch_fee":"u128","snipe_until":"u32","snipe_window_blocks":"u32","pause_clock_at_launch":"u64","snipe_max_tokens":"U256","creator_max_tokens":"U256","creator_bought":"U256","lp_burn_deferred":"bool","listing_deadline_blocks":"u32","stuck_timeout_blocks":"u32","pair_settle_blocks":"u32","listing_extension":"u32","lock_taken_at":"u32","lock_contested":"bool","last_contest_at":"u32","pair_wvara_at_write_off":"Option<U256>","pool_written_off":"u128","sold_at_abort":"U256","reclaimed":"u128"},
      LaunchState: {"_enum":["Trading","Ready","Graduating","Graduated","Failed","Aborted","Stuck","Spawning"]},
      PendingTrade: {"side":"Side","trader":"[u8;32]","seq":"u64","vara_gross":"u128","vara_net":"u128","fee_creator":"u128","fee_protocol":"u128","tokens":"U256","prev_virtual_vara":"U256","prev_virtual_tokens":"U256","prev_real_remaining":"U256","prev_escrow":"u128","stuck":"bool","expires_at":"u32"},
      QueuedChange: {"id":"u64","change":"AdminChange","eta":"u32","expires_at":"u32"},
      Quote: {"side":"Side","amount_in":"U256","amount_out":"U256","fee_vara":"u128","price_after_e18":"U256","completes_curve":"bool","refund_vara":"u128"},
    }

    this.registry = new TypeRegistry();
    this.registry.setKnownTypes({ types });
    this.registry.register(types);
    if (programId) {
      this._program = new BaseGearProgram(programId, api);
    }

    this.launchpad = new LaunchpadService(this);
  }

  public get programId(): `0x${string}` {
    if (!this._program) throw new Error(`Program ID is not set`);
    return this._program.id;
  }

  /**
   * `admin_nominee` lets the deployer nominate the final admin (a multisig) at deployment:
   * it takes over with `AcceptAdmin`, without waiting out the admin timelock, and the
   * deployer stays admin until then (audit 2026-12-03, M-22, H-03).
  */
  newCtorFromCode(code: Uint8Array | Buffer | HexString, config: Config, admin_nominee: ActorId | null): TransactionBuilder<null> {
    const builder = new TransactionBuilder<null>(
      this.api,
      this.registry,
      'upload_program',
      null,
      'New',
      [config, admin_nominee],
      '(Config, Option<[u8;32]>)',
      'String',
      code,
      async (programId) =>  {
        this._program = await BaseGearProgram.new(programId, this.api);
      }
    );
    return builder;
  }

  /**
   * `admin_nominee` lets the deployer nominate the final admin (a multisig) at deployment:
   * it takes over with `AcceptAdmin`, without waiting out the admin timelock, and the
   * deployer stays admin until then (audit 2026-12-03, M-22, H-03).
  */
  newCtorFromCodeId(codeId: `0x${string}`, config: Config, admin_nominee: ActorId | null) {
    const builder = new TransactionBuilder<null>(
      this.api,
      this.registry,
      'create_program',
      null,
      'New',
      [config, admin_nominee],
      '(Config, Option<[u8;32]>)',
      'String',
      codeId,
      async (programId) =>  {
        this._program = await BaseGearProgram.new(programId, this.api);
      }
    );
    return builder;
  }
}

export class LaunchpadService {
  constructor(private _program: LaunchpadProgram) {}

  /**
   * The nominee takes over as admin. Changes the previous admin queued are dropped, so the new
   * admin starts from an empty timelock.
  */
  public acceptAdmin(): TransactionBuilder<null> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<null>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'AcceptAdmin',
      null,
      null,
      'Null',
      this._program.programId,
    );
  }

  /**
   * Applies a queued change once its timelock has passed. Admin only. A config change is
   * validated again and announced with `ConfigUpdated`; an admin change nominates the new
   * admin (`AdminNominated`), who takes over with `AcceptAdmin`.
  */
  public applyChange(id: number | string | bigint): TransactionBuilder<null> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<null>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'ApplyChange',
      id,
      'u64',
      'Null',
      this._program.programId,
    );
  }

  /**
   * Finishes an LP burn that `BurnLp` deferred (P3-04, RCA-05): sends the launchpad's LP for
   * this launch to RivrDEX's dead address. Anyone may call it; it fails, changing nothing,
   * while the LP token is still paused.
  */
  public burnDeferredLp(token: ActorId): TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'BurnDeferredLp',
      token,
      '[u8;32]',
      'Result<U256, LaunchpadError>',
      this._program.programId,
    );
  }

  public buy(token: ActorId, min_tokens_out: number | string | bigint, deadline_block: number): TransactionBuilder<{ ok: TradeReceipt } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: TradeReceipt } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'Buy',
      [token, min_tokens_out, deadline_block],
      '([u8;32], U256, u32)',
      'Result<TradeReceipt, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Drops a queued change before it is applied. Admin only.
  */
  public cancelChange(id: number | string | bigint): TransactionBuilder<null> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<null>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'CancelChange',
      id,
      'u64',
      'Null',
      this._program.programId,
    );
  }

  /**
   * Pays out everything parked for the caller under every launch, in the reply, once the sum
   * reaches the existential deposit: amounts too small to claim one by one add up here
   * (re-check of 2026-12-04, RCB-02, OD-1). Emits `PayoutClaimed` per launch.
  */
  public claimAllPayouts(): TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'ClaimAllPayouts',
      null,
      null,
      'Result<u128, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Pays the creator in the reply itself, which reaches a program caller too.
  */
  public claimCreatorFees(token: ActorId): TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'ClaimCreatorFees',
      token,
      '[u8;32]',
      'Result<u128, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Pays out what is pending for the caller (deferred sell proceeds, bounced sends) in the
   * reply itself, so it reaches a program caller too. `token` zero holds refunds of launches
   * that failed to spawn.
  */
  public claimPayout(token: ActorId): TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'ClaimPayout',
      token,
      '[u8;32]',
      'Result<u128, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Anyone may trigger it; the fees always go to the launch's treasury. Called by the treasury
   * itself they come in the reply (which works for a program treasury, e.g. a multisig);
   * otherwise they are sent, and a send that bounces waits for the treasury's `ClaimPayout`.
  */
  public claimProtocolFees(token: ActorId): TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'ClaimProtocolFees',
      token,
      '[u8;32]',
      'Result<u128, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Pays the caller its share of the VARA reclaimed for a launch it redeemed from after the
   * unwind (`Reclaim`), in the reply itself: `reclaimed * redeemed / sold_at_abort`, less what
   * it was already paid (RCA-04).
  */
  public claimReclaimed(token: ActorId): TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'ClaimReclaimed',
      token,
      '[u8;32]',
      'Result<u128, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Withdraws a pending admin nomination at once: it only takes power away, so it needs no
   * timelock.
  */
  public clearAdminNomination(): TransactionBuilder<null> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<null>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'ClearAdminNomination',
      null,
      null,
      'Null',
      this._program.programId,
    );
  }

  /**
   * Runs exactly one graduation step. Permissionless; the keeper loops it until `Done`.
   * 
   * Only a real failure of a dependency marks the launch `Failed` and starts its unwind clock.
   * An attempt that made no progress (`GraduationRetry`), a message too starved to send or wait
   * for its calls, a lost lock and a trapped message all leave the launch exactly as they found
   * it (re-check RCA-01, RCA-06, RCA-11).
  */
  public graduate(token: ActorId): TransactionBuilder<{ ok: GradStep } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: GradStep } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'Graduate',
      token,
      '[u8;32]',
      'Result<GradStep, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Spawns a new VFT with the launchpad as its only admin, minter and burner and opens its
   * curve. The attached value pays the launch fee (`Config::launch_fee_vara`, M-05); anything
   * above it is the creator's first buy (the voucher only covers gas).
   * 
   * `max_launch_fee` and `terms_version` bind the terms the creator was shown: the launch is
   * refused (`LaunchTermsChanged`, value returned) if the fee is above `max_launch_fee` or a
   * config change was applied since `TermsVersion` returned `terms_version` (re-check of
   * 2026-12-04, RCF-03).
  */
  public launch(meta: TokenMeta, terms_hash: Array<number>, first_buy_min_tokens_out: number | string | bigint, max_launch_fee: number | string | bigint, terms_version: number): TransactionBuilder<{ ok: ActorId } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: ActorId } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'Launch',
      [meta, terms_hash, first_buy_min_tokens_out, max_launch_fee, terms_version],
      '(TokenMeta, [u8; 32], U256, u128, u32)',
      'Result<[u8;32], LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Puts an admin change in the timelock: it can be applied `ADMIN_DELAY_BLOCKS` (24 hours)
   * from now, by the admin, and lapses `ADMIN_GRACE_BLOCKS` after that. Every queued change is
   * public (`ChangeQueued`, `QueuedChanges`), so users see a fee, gas, limit or admin change a
   * day before it can take effect (audit 2026-12-03, H-03, M-06; owners' decision 2026-12-04).
   * A change that would not validate against the current configuration is refused here;
   * `ApplyChange` validates again against the configuration it then meets.
  */
  public queueChange(change: AdminChange): TransactionBuilder<bigint> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<bigint>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'QueueChange',
      change,
      'AdminChange',
      'u64',
      this._program.programId,
    );
  }

  /**
   * Books pool wVARA that RivrDEX returned after the launch's pool was written off (`Stuck`):
   * unwraps it into the escrow before the unwind, or after it into the pot every token sold at
   * the unwind shares, so holders who already redeemed get their part (`ClaimReclaimed`).
   * Anyone may call it, any number of times (re-check RCA-04, OD-4).
   * 
   * It books only wVARA it can attribute to this launch: what the pinned pair's wVARA dropped
   * since the write-off (less what was booked already, G3 N-3), or what the launchpad holds
   * above its books and above every other launch's written-off pool (G5-A2), whichever is
   * more; and never more than the launchpad's wVARA exceeds its books once every other
   * launch's wVARA in motion is counted (`wvara_surplus_floor`). Otherwise `NotReclaimable`,
   * changing nothing.
  */
  public reclaim(token: ActorId): TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: number | string | bigint } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'Reclaim',
      token,
      '[u8;32]',
      'Result<u128, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Resolves a trade whose transfer reply timed out from the token's `LastAdminSeq`: the
   * trade's transfer records its sequence number exactly when it moves tokens, so tokens sent
   * to the launchpad cannot change the outcome (re-check of 2026-12-04, RCC-13). Anyone may
   * call it.
  */
  public reconcile(token: ActorId): TransactionBuilder<{ ok: boolean } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: boolean } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'Reconcile',
      token,
      '[u8;32]',
      'Result<bool, LaunchpadError>',
      this._program.programId,
    );
  }

  public sell(token: ActorId, amount: number | string | bigint, min_vara_out: number | string | bigint, deadline_block: number): TransactionBuilder<{ ok: TradeReceipt } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: TradeReceipt } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'Sell',
      [token, amount, min_vara_out, deadline_block],
      '([u8;32], U256, u128, u32)',
      'Result<TradeReceipt, LaunchpadError>',
      this._program.programId,
    );
  }

  /**
   * Pauses or resumes buys and launches. Not timelocked: an emergency pause, and the resume
   * after it, apply at once (H-03). Sells, graduation, unwinds and claims never stop. The
   * anti-snipe window of every launch stands still while buys are paused (G3 N-4).
  */
  public setPausedBuys(paused: boolean): TransactionBuilder<null> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<null>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'SetPausedBuys',
      paused,
      'bool',
      'Null',
      this._program.programId,
    );
  }

  /**
   * Accepts value to top up the operating reserve that pays child-program deposits.
  */
  public topUpReserve(): TransactionBuilder<bigint> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<bigint>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'TopUpReserve',
      null,
      null,
      'u128',
      this._program.programId,
    );
  }

  /**
   * Opens the exit of a launch that will not list: pulls the pool VARA back out of wVARA and
   * reopens sells as a fee-free pro-rata redemption of the escrow. Buys stay closed for good.
   * Anyone may call it once `Launch::unwind_allowed` holds. A graduation that failed for real
   * before the deposit may be unwound `graduation_timeout_blocks` after its first failure. Any
   * launch whose pool is not deposited may be unwound `listing_deadline_blocks` after it
   * became `Ready`, whatever delays it (OD-3). A `Stuck` launch (the pair kept its pool) may be
   * unwound `stuck_timeout_blocks` after it became `Stuck`, or at once if its pool was
   * reclaimed in full (OD-4).
  */
  public unwind(token: ActorId): TransactionBuilder<{ ok: null } | { err: LaunchpadError }> {
    if (!this._program.programId) throw new Error('Program ID is not set');
    return new TransactionBuilder<{ ok: null } | { err: LaunchpadError }>(
      this._program.api,
      this._program.registry,
      'send_message',
      'Launchpad',
      'Unwind',
      token,
      '[u8;32]',
      'Result<Null, LaunchpadError>',
      this._program.programId,
    );
  }

  public admin(): QueryBuilder<ActorId> {
    return new QueryBuilder<ActorId>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'Admin',
      null,
      null,
      '[u8;32]',
    );
  }

  public config(): QueryBuilder<Config> {
    return new QueryBuilder<Config>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'Config',
      null,
      null,
      'Config',
    );
  }

  public freeBalance(): QueryBuilder<bigint> {
    return new QueryBuilder<bigint>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'FreeBalance',
      null,
      null,
      'u128',
    );
  }

  public launchCount(): QueryBuilder<number> {
    return new QueryBuilder<number>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'LaunchCount',
      null,
      null,
      'u32',
    );
  }

  /**
   * A launch whose token is still spawning is not shown.
  */
  public launchInfo(token: ActorId): QueryBuilder<Launch | null> {
    return new QueryBuilder<Launch | null>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'LaunchInfo',
      token,
      '[u8;32]',
      'Option<Launch>',
    );
  }

  /**
   * Every launch, oldest first. Grows with the program; prefer `LaunchesPage`.
  */
  public launches(): QueryBuilder<Array<ActorId>> {
    return new QueryBuilder<Array<ActorId>>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'Launches',
      null,
      null,
      'Vec<[u8;32]>',
    );
  }

  /**
   * Up to `limit` (at most `MAX_PAGE`) launches from position `offset`, oldest first.
  */
  public launchesPage(offset: number, limit: number): QueryBuilder<Array<ActorId>> {
    return new QueryBuilder<Array<ActorId>>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'LaunchesPage',
      [offset, limit],
      '(u32, u32)',
      'Vec<[u8;32]>',
    );
  }

  public nameTaken(name: string): QueryBuilder<boolean> {
    return new QueryBuilder<boolean>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'NameTaken',
      name,
      'String',
      'bool',
    );
  }

  public pausedBuys(): QueryBuilder<boolean> {
    return new QueryBuilder<boolean>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'PausedBuys',
      null,
      null,
      'bool',
    );
  }

  /**
   * Every launch under which something is parked for `who`, with the amount (zero is the
   * launch of refunds for launches that failed to spawn). `ClaimAllPayouts` pays the sum.
  */
  public payoutsOf(who: ActorId): QueryBuilder<Array<[ActorId, number | string | bigint]>> {
    return new QueryBuilder<Array<[ActorId, number | string | bigint]>>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'PayoutsOf',
      who,
      '[u8;32]',
      'Vec<([u8;32], u128)>',
    );
  }

  public pendingAdmin(): QueryBuilder<ActorId | null> {
    return new QueryBuilder<ActorId | null>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'PendingAdmin',
      null,
      null,
      'Option<[u8;32]>',
    );
  }

  public pendingPayout(token: ActorId, who: ActorId): QueryBuilder<bigint> {
    return new QueryBuilder<bigint>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'PendingPayout',
      [token, who],
      '([u8;32], [u8;32])',
      'u128',
    );
  }

  /**
   * Changes waiting out the timelock, oldest first (lapsed ones included until the next
   * `QueueChange` prunes them).
  */
  public queuedChanges(): QueryBuilder<Array<QueuedChange>> {
    return new QueryBuilder<Array<QueuedChange>>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'QueuedChanges',
      null,
      null,
      'Vec<QueuedChange>',
    );
  }

  public quoteBuy(token: ActorId, vara_in: number | string | bigint): QueryBuilder<Quote> {
    return new QueryBuilder<Quote>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'QuoteBuy',
      [token, vara_in],
      '([u8;32], u128)',
      'Quote',
    );
  }

  public quoteSell(token: ActorId, tokens_in: number | string | bigint): QueryBuilder<Quote> {
    return new QueryBuilder<Quote>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'QuoteSell',
      [token, tokens_in],
      '([u8;32], U256)',
      'Quote',
    );
  }

  /**
   * Reclaimed VARA `who` can take now with `ClaimReclaimed` (RCA-04).
  */
  public reclaimedOwed(token: ActorId, who: ActorId): QueryBuilder<bigint> {
    return new QueryBuilder<bigint>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'ReclaimedOwed',
      [token, who],
      '([u8;32], [u8;32])',
      'u128',
    );
  }

  /**
   * Curve tokens `who` bought from `token` inside its anti-snipe window: during the window it
   * may buy `snipe_max_tokens` less this (G3 N-4).
  */
  public snipeBought(token: ActorId, who: ActorId): QueryBuilder<bigint> {
    return new QueryBuilder<bigint>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'SnipeBought',
      [token, who],
      '([u8;32], [u8;32])',
      'U256',
    );
  }

  /**
   * Whether `symbol` (up to look-alikes) is taken or reserved.
  */
  public symbolTaken($symbol: string): QueryBuilder<boolean> {
    return new QueryBuilder<boolean>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'SymbolTaken',
      $symbol,
      'String',
      'bool',
    );
  }

  /**
   * Version of the launch terms: it changes with every applied config change. `Launch`
   * refuses a version that is no longer current (RCF-03).
  */
  public termsVersion(): QueryBuilder<number> {
    return new QueryBuilder<number>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'TermsVersion',
      null,
      null,
      'u32',
    );
  }

  public totalLiabilities(): QueryBuilder<bigint> {
    return new QueryBuilder<bigint>(
      this._program.api,
      this._program.registry,
      this._program.programId,
      'Launchpad',
      'TotalLiabilities',
      null,
      null,
      'u128',
    );
  }

  public subscribeToLaunchedEvent(callback: (data: { token: ActorId; creator: ActorId; name: string; symbol: string; decimals: number; description: string; image: string; v0: number | string | bigint; t0: number | string | bigint; curve_supply: number | string | bigint; pool_tokens: number | string | bigint; raise_target_vara: number | string | bigint; fee_bps: number; creator_fee_bps: number; terms_hash: Array<number>; vft_code_id: CodeId; addrs: Addrs; graduation_fee_vara: number | string | bigint; graduation_creator_share_bps: number; graduation_timeout_blocks: number; launch_fee_vara: number | string | bigint; snipe_window_blocks: number; snipe_max_buy_bps: number; creator_max_bps: number }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Launched') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","creator":"[u8;32]","name":"String","symbol":"String","decimals":"u8","description":"String","image":"String","v0":"U256","t0":"U256","curve_supply":"U256","pool_tokens":"U256","raise_target_vara":"u128","fee_bps":"u16","creator_fee_bps":"u16","terms_hash":"[u8; 32]","vft_code_id":"[u8;32]","addrs":"Addrs","graduation_fee_vara":"u128","graduation_creator_share_bps":"u16","graduation_timeout_blocks":"u32","launch_fee_vara":"u128","snipe_window_blocks":"u32","snipe_max_buy_bps":"u16","creator_max_bps":"u16"})', message.payload)[2].toJSON() as unknown as { token: ActorId; creator: ActorId; name: string; symbol: string; decimals: number; description: string; image: string; v0: number | string | bigint; t0: number | string | bigint; curve_supply: number | string | bigint; pool_tokens: number | string | bigint; raise_target_vara: number | string | bigint; fee_bps: number; creator_fee_bps: number; terms_hash: Array<number>; vft_code_id: CodeId; addrs: Addrs; graduation_fee_vara: number | string | bigint; graduation_creator_share_bps: number; graduation_timeout_blocks: number; launch_fee_vara: number | string | bigint; snipe_window_blocks: number; snipe_max_buy_bps: number; creator_max_bps: number });
      }
    });
  }

  public subscribeToBoughtEvent(callback: (data: { token: ActorId; seq: number | string | bigint; trader: ActorId; vara_in: number | string | bigint; fee: number | string | bigint; tokens_out: number | string | bigint; sold_after: number | string | bigint; escrow_after: number | string | bigint; price_after_e18: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Bought') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","seq":"u64","trader":"[u8;32]","vara_in":"u128","fee":"u128","tokens_out":"U256","sold_after":"U256","escrow_after":"u128","price_after_e18":"U256"})', message.payload)[2].toJSON() as unknown as { token: ActorId; seq: number | string | bigint; trader: ActorId; vara_in: number | string | bigint; fee: number | string | bigint; tokens_out: number | string | bigint; sold_after: number | string | bigint; escrow_after: number | string | bigint; price_after_e18: number | string | bigint });
      }
    });
  }

  public subscribeToSoldEvent(callback: (data: { token: ActorId; seq: number | string | bigint; trader: ActorId; tokens_in: number | string | bigint; fee: number | string | bigint; vara_out: number | string | bigint; deferred: boolean; sold_after: number | string | bigint; escrow_after: number | string | bigint; price_after_e18: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Sold') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","seq":"u64","trader":"[u8;32]","tokens_in":"U256","fee":"u128","vara_out":"u128","deferred":"bool","sold_after":"U256","escrow_after":"u128","price_after_e18":"U256"})', message.payload)[2].toJSON() as unknown as { token: ActorId; seq: number | string | bigint; trader: ActorId; tokens_in: number | string | bigint; fee: number | string | bigint; vara_out: number | string | bigint; deferred: boolean; sold_after: number | string | bigint; escrow_after: number | string | bigint; price_after_e18: number | string | bigint });
      }
    });
  }

  public subscribeToReadyEvent(callback: (data: { token: ActorId; escrow: number | string | bigint; pool_vara: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Ready') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","escrow":"u128","pool_vara":"u128"})', message.payload)[2].toJSON() as unknown as { token: ActorId; escrow: number | string | bigint; pool_vara: number | string | bigint });
      }
    });
  }

  public subscribeToTradeStuckEvent(callback: (data: { token: ActorId; seq: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'TradeStuck') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","seq":"u64"})', message.payload)[2].toJSON() as unknown as { token: ActorId; seq: number | string | bigint });
      }
    });
  }

  public subscribeToReconciledEvent(callback: (data: { token: ActorId; seq: number | string | bigint; committed: boolean }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Reconciled') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","seq":"u64","committed":"bool"})', message.payload)[2].toJSON() as unknown as { token: ActorId; seq: number | string | bigint; committed: boolean });
      }
    });
  }

  public subscribeToGraduationStepEvent(callback: (data: { token: ActorId; step: GradStep }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'GraduationStep') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","step":"GradStep"})', message.payload)[2].toJSON() as unknown as { token: ActorId; step: GradStep });
      }
    });
  }

  public subscribeToGraduationFailedEvent(callback: (data: { token: ActorId; step: GradStep; reason: string; retryable: boolean }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'GraduationFailed') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","step":"GradStep","reason":"String","retryable":"bool"})', message.payload)[2].toJSON() as unknown as { token: ActorId; step: GradStep; reason: string; retryable: boolean });
      }
    });
  }

  public subscribeToGraduatedEvent(callback: (data: { token: ActorId; pair: ActorId; wvara_in_pool: number | string | bigint; tokens_in_pool: number | string | bigint; lp_burned: number | string | bigint; roles_renounced: boolean; lp_burn_deferred: boolean }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Graduated') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","pair":"[u8;32]","wvara_in_pool":"u128","tokens_in_pool":"U256","lp_burned":"U256","roles_renounced":"bool","lp_burn_deferred":"bool"})', message.payload)[2].toJSON() as unknown as { token: ActorId; pair: ActorId; wvara_in_pool: number | string | bigint; tokens_in_pool: number | string | bigint; lp_burned: number | string | bigint; roles_renounced: boolean; lp_burn_deferred: boolean });
      }
    });
  }

  /**
   * `BurnLp` could not move the LP (its token paused, or the transfer's outcome unknown);
   * graduation went on without the burn (P3-04, RCA-05).
  */
  public subscribeToLpBurnDeferredEvent(callback: (data: { token: ActorId; pair: ActorId }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'LpBurnDeferred') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","pair":"[u8;32]"})', message.payload)[2].toJSON() as unknown as { token: ActorId; pair: ActorId });
      }
    });
  }

  /**
   * A deferred LP burn reached RivrDEX's dead address.
  */
  public subscribeToLpBurnedEvent(callback: (data: { token: ActorId; lp: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'LpBurned') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","lp":"U256"})', message.payload)[2].toJSON() as unknown as { token: ActorId; lp: number | string | bigint });
      }
    });
  }

  public subscribeToUnwoundEvent(callback: (data: { token: ActorId; escrow: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Unwound') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","escrow":"u128"})', message.payload)[2].toJSON() as unknown as { token: ActorId; escrow: number | string | bigint });
      }
    });
  }

  public subscribeToFeesClaimedEvent(callback: (data: { token: ActorId; to: ActorId; amount: number | string | bigint; creator: boolean }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'FeesClaimed') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","to":"[u8;32]","amount":"u128","creator":"bool"})', message.payload)[2].toJSON() as unknown as { token: ActorId; to: ActorId; amount: number | string | bigint; creator: boolean });
      }
    });
  }

  public subscribeToPayoutClaimedEvent(callback: (data: { token: ActorId; to: ActorId; amount: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'PayoutClaimed') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","to":"[u8;32]","amount":"u128"})', message.payload)[2].toJSON() as unknown as { token: ActorId; to: ActorId; amount: number | string | bigint });
      }
    });
  }

  /**
   * An admin setter changed the configuration; `config` is the whole new configuration.
  */
  public subscribeToConfigUpdatedEvent(callback: (data: { setter: string; config: Config }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'ConfigUpdated') {
        callback(this._program.registry.createType('(String, String, {"setter":"String","config":"Config"})', message.payload)[2].toJSON() as unknown as { setter: string; config: Config });
      }
    });
  }

  public subscribeToAdminNominatedEvent(callback: (data: { admin: ActorId | null }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'AdminNominated') {
        callback(this._program.registry.createType('(String, String, {"admin":"Option<[u8;32]>"})', message.payload)[2].toJSON() as unknown as { admin: ActorId | null });
      }
    });
  }

  public subscribeToAdminAcceptedEvent(callback: (data: { admin: ActorId }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'AdminAccepted') {
        callback(this._program.registry.createType('(String, String, {"admin":"[u8;32]"})', message.payload)[2].toJSON() as unknown as { admin: ActorId });
      }
    });
  }

  public subscribeToBuysPausedSetEvent(callback: (data: { paused: boolean }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'BuysPausedSet') {
        callback(this._program.registry.createType('(String, String, {"paused":"bool"})', message.payload)[2].toJSON() as unknown as { paused: boolean });
      }
    });
  }

  /**
   * An admin change entered the timelock; it can be applied from block `eta` (H-03).
  */
  public subscribeToChangeQueuedEvent(callback: (data: { id: number | string | bigint; change: AdminChange; eta: number }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'ChangeQueued') {
        callback(this._program.registry.createType('(String, String, {"id":"u64","change":"AdminChange","eta":"u32"})', message.payload)[2].toJSON() as unknown as { id: number | string | bigint; change: AdminChange; eta: number });
      }
    });
  }

  public subscribeToChangeCancelledEvent(callback: (data: { id: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'ChangeCancelled') {
        callback(this._program.registry.createType('(String, String, {"id":"u64"})', message.payload)[2].toJSON() as unknown as { id: number | string | bigint });
      }
    });
  }

  public subscribeToChangeAppliedEvent(callback: (data: { id: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'ChangeApplied') {
        callback(this._program.registry.createType('(String, String, {"id":"u64"})', message.payload)[2].toJSON() as unknown as { id: number | string | bigint });
      }
    });
  }

  /**
   * A graduation call made no progress and left nothing to settle except, at most, a deposit
   * outcome the next call resolves: the step runs again, and this is not a failure (no unwind
   * clock). Sent instead of silence, so a monitor sees every attempt (re-check RCA-11).
  */
  public subscribeToGraduationRetryEvent(callback: (data: { token: ActorId; step: GradStep }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'GraduationRetry') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","step":"GradStep"})', message.payload)[2].toJSON() as unknown as { token: ActorId; step: GradStep });
      }
    });
  }

  /**
   * The launch's state after a `Graduate` or `Unwind` call, whenever the call changed it.
   * Authoritative for an indexer, whatever other events the call sent (RCA-11).
  */
  public subscribeToGraduationStateChangedEvent(callback: (data: { token: ActorId; state: LaunchState }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'GraduationStateChanged') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","state":"LaunchState"})', message.payload)[2].toJSON() as unknown as { token: ActorId; state: LaunchState });
      }
    });
  }

  /**
   * Pool VARA that RivrDEX returned after the pool was written off (`Stuck`) was booked for the
   * launch's holders (RCA-04): back into the escrow before the unwind, after it into the
   * pot each redeemed token shares (`ClaimReclaimed`).
  */
  public subscribeToReclaimedEvent(callback: (data: { token: ActorId; amount: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'Reclaimed') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","amount":"u128"})', message.payload)[2].toJSON() as unknown as { token: ActorId; amount: number | string | bigint });
      }
    });
  }

  /**
   * A holder's share of reclaimed VARA was paid (`ClaimReclaimed`).
  */
  public subscribeToReclaimedPaidEvent(callback: (data: { token: ActorId; to: ActorId; amount: number | string | bigint }) => void | Promise<void>): Promise<() => void> {
    return this._program.api.gearEvents.subscribeToGearEvent('UserMessageSent', ({ data: { message } }) => {;
      if (!message.source.eq(this._program.programId) || !message.destination.eq(ZERO_ADDRESS)) {
        return;
      }

      const payload = message.payload.toHex();
      if (getServiceNamePrefix(payload) === 'Launchpad' && getFnNamePrefix(payload) === 'ReclaimedPaid') {
        callback(this._program.registry.createType('(String, String, {"token":"[u8;32]","to":"[u8;32]","amount":"u128"})', message.payload)[2].toJSON() as unknown as { token: ActorId; to: ActorId; amount: number | string | bigint });
      }
    });
  }
}