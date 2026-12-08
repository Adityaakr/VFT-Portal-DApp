//! Shared gtest harness: deploys the real RivrDEX Factory + Pair code, a wVARA program, the
//! ported Tokenator VFT code and the launchpad, then exposes raw-message helpers for the
//! programs we have no generated client for.
//!
//! Which RivrDEX and wVARA code (audit 2026-12-03, M-14):
//! - default: `tests-wasm/{rivr_factory,rivr_pair,wvara}.opt.wasm`, built from public source by
//!   `scripts/build-vendor-wasm.sh` (wVARA is the awesome-sails test app);
//! - `TOKENATOR_MAINNET_WASM=1`: `tests-wasm/mainnet_{rivr_factory,rivr_pair,wvara}.wasm`, the
//!   code that runs on Vara mainnet behind the launchpad's addresses, fetched read-only with
//!   `pnpm fetch:mainnet-wasm` in `devnet/`. Each blob must hash to its mainnet code id. Every
//!   test runs both ways; the one wVARA capability the mainnet code lacks (the test app's
//!   unauthenticated `Test.Set`) is replaced by its admin burn (`Harness::force_wvara_balance`).
#![allow(dead_code)]

use launchpad_app::wire::{decode_reply, encode_call};
use launchpad_client::{
    launchpad::Launchpad as LaunchpadService, AdminChange, Addrs, Config, GasConfig, GraduationTerms, Launchpad as _,
    LaunchpadCtors as _, LaunchpadProgram, TokenMeta,
};
use sails_rs::{
    client::*,
    gtest::{Program, System},
    prelude::*,
};
use std::path::PathBuf;

pub const UNITS: u128 = 1_000_000_000_000; // 1 VARA in planck
pub const TOKEN: u128 = 1_000_000_000_000_000_000; // 1 token (18 decimals)

pub const ADMIN: u64 = 10;
pub const CREATOR: u64 = 11;
pub const BUYER: u64 = 12;
pub const BUYER2: u64 = 13;
pub const KEEPER: u64 = 14;
pub const TREASURY: u64 = 900;
pub const FEE_TO: u64 = 901;
pub const FACTORY_ID: u64 = 1000;
pub const WVARA_ID: u64 = 1001;
pub const LP_DEAD: [u8; 32] = [1u8; 32];

pub const RAISE_VARA: u128 = 600;
pub const GRAD_FEE_VARA: u128 = 3;
pub const PAIR_FEE_VARA: u128 = 1;
pub const TOTAL_SUPPLY_TOKENS: u128 = 1_000_000_000;
pub const CURVE_SUPPLY_TOKENS: u128 = 800_000_000;

pub struct Harness {
    pub env: GtestEnv,
    pub launchpad: Actor<LaunchpadProgram, GtestEnv>,
    pub launchpad_id: ActorId,
    pub factory: ActorId,
    pub wvara: ActorId,
    pub vft_code: CodeId,
    /// The code the RivrDEX factory instantiates for every pair.
    pub pair_code: CodeId,
    /// The launchpad's `TermsVersion` as the harness last knew it: `admin_change` keeps it up to
    /// date, `refresh_terms` reads it. A query costs a block in gtest, so launches do not ask.
    pub terms_version: std::cell::Cell<u32>,
}

fn wasm_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests-wasm")
}

fn read_wasm(name: &str) -> Vec<u8> {
    let path = wasm_dir().join(name);
    std::fs::read(&path).unwrap_or_else(|e| core::panic!("missing {} ({e}); see tests-wasm/README.md", path.display()))
}

/// Code ids on Vara mainnet, read 2026-12-04 (`devnet/src/mainnet-wasm.ts` holds the same):
/// wVARA 0x29c42c66…9d17, the RivrDEX factory 0x943b74e9…3f21, and the one code all 18 pairs of
/// that factory run.
pub const MAINNET_WVARA_CODE_ID: &str = "5b3bbfc1b40940103431bea530de275b4255820aad88b5876657f4d9e3a77af7";
pub const MAINNET_FACTORY_CODE_ID: &str = "c30c5aacde3745a04922b9aa04986d963e68036449c50c133e08ae9c8e3e723f";
pub const MAINNET_PAIR_CODE_ID: &str = "8c0c03e478a0d73be8bfa6396cb2ba94eb06438d48d71a8416b7b3e17384d715";

/// True when `TOKENATOR_MAINNET_WASM=1`: the harness deploys the mainnet RivrDEX and wVARA code.
pub fn mainnet_wasm() -> bool {
    parse_mainnet_switch(std::env::var("TOKENATOR_MAINNET_WASM").ok().as_deref())
}

/// `1` selects the mainnet code; unset, empty or `0` the source builds; anything else is a
/// mistake that must not quietly run the default suite.
pub fn parse_mainnet_switch(value: Option<&str>) -> bool {
    match value.map(str::trim) {
        None | Some("") | Some("0") => false,
        Some("1") => true,
        Some(other) => core::panic!("TOKENATOR_MAINNET_WASM must be 1 (mainnet code) or unset, got {other:?}"),
    }
}

pub fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// Reads `tests-wasm/<name>` and fails unless it is the mainnet code `code_id` (blake2b-256 of
/// the blob, as gtest and the chain compute it).
fn read_mainnet_wasm(system: &System, name: &str, code_id: &str) -> Vec<u8> {
    let path = wasm_dir().join(name);
    let bytes = std::fs::read(&path).unwrap_or_else(|e| {
        core::panic!(
            "TOKENATOR_MAINNET_WASM=1 but {} cannot be read ({e}): run `pnpm fetch:mainnet-wasm` in devnet/ first",
            path.display()
        )
    });
    let got = hex(system.submit_code(bytes.clone()).into_bytes());
    assert_eq!(got, code_id, "{} is not the mainnet code: run `pnpm fetch:mainnet-wasm` in devnet/ again", path.display());
    bytes
}

/// Writes to the process's stderr, past libtest's capture, so the line shows in a normal run.
fn announce(line: &str) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "{line}");
}

/// Mainnet wVARA (the bridge's wrapped-vara program) is built for two networks: constructor
/// `New(network)`, where variant 0 is "Wrapped Vara" / "WVARA" and 1 "Wrapped Testnet Vara" /
/// "WTVARA" (both pairs of names are in the blob). The harness checks the metadata after init.
const MAINNET_WVARA_NETWORK: u8 = 0;

/// Live wVARA settings that a fresh `New(0)` does not have (`pnpm fetch:mainnet-wasm` checks they
/// are still these): the constructor sets a 1 VARA minimum balance, under which wVARA refuses a
/// transfer that leaves a balance below it; live wVARA has 0. The allowance expiry is the same.
pub const MAINNET_WVARA_MINIMUM_BALANCE: u128 = 0;
pub const MAINNET_WVARA_EXPIRY_PERIOD: u32 = 28_800;

pub fn actor(id: u64) -> ActorId {
    ActorId::from(id)
}

pub fn vara(n: u128) -> u128 {
    n * UNITS
}

pub fn tokens(n: u128) -> U256 {
    U256::from(n) * U256::from(TOKEN)
}

/// Sends raw bytes to a program and returns the successful reply payload.
pub fn call_raw(system: &System, program: ActorId, from: u64, payload: Vec<u8>, value: u128) -> Vec<u8> {
    let program = system.get_program(program).expect("program exists");
    let mid = program.send_bytes_with_value(from, payload, value);
    let result = system.run_next_block();
    assert!(
        result.succeed.contains(&mid),
        "message to {:?} failed: {:?}",
        program.id(),
        result.failed
    );
    result
        .log()
        .iter()
        .find(|log| log.reply_to() == Some(mid))
        .map(|log| log.payload().to_vec())
        .expect("reply present")
}

pub fn query<T: Decode>(system: &System, program: ActorId, service: &str, method: &str, args: impl Encode) -> T {
    let reply = call_raw(system, program, ADMIN, encode_call(service, method, args), 0);
    decode_reply(service, method, &reply).expect("decodable reply")
}

pub fn vft_balance(system: &System, token: ActorId, who: ActorId) -> U256 {
    query(system, token, "Vft", "BalanceOf", (who,))
}

pub fn vft_roles(system: &System, token: ActorId, which: &str) -> Vec<ActorId> {
    query(system, token, "Vft", which, ())
}

pub fn vft_approve(system: &System, token: ActorId, from: u64, spender: ActorId, value: U256) -> bool {
    let reply = call_raw(system, token, from, encode_call("Vft", "Approve", (spender, value)), 0);
    decode_reply("Vft", "Approve", &reply).unwrap()
}

pub fn factory_get_pair(system: &System, factory: ActorId, a: ActorId, b: ActorId) -> ActorId {
    query(system, factory, "Factory", "GetPair", (a, b))
}

pub fn pair_reserves(system: &System, pair: ActorId) -> (U256, U256) {
    query(system, pair, "Pair", "GetReserves", ())
}

pub fn pair_tokens(system: &System, pair: ActorId) -> (ActorId, ActorId) {
    query(system, pair, "Pair", "GetTokens", ())
}

#[derive(Encode)]
struct FactoryConfig {
    gas_for_token_ops: u64,
    gas_for_reply_deposit: u64,
    reply_timeout: u32,
    gas_for_full_tx: u64,
    gas_for_pair_creation: u64,
    gas_to_change_fee_to: u64,
}

pub fn gas_config() -> GasConfig {
    GasConfig {
        gas_for_vft_init: 60_000_000_000,
        gas_for_token_ops: 20_000_000_000,
        gas_for_reply_deposit: 20_000_000_000,
        reply_timeout: 100,
        gas_for_create_pair: 320_000_000_000,
        gas_for_add_liquidity: 220_000_000_000,
    }
}

pub fn config(vft_code: CodeId, factory: ActorId, wvara: ActorId) -> Config {
    Config {
        vft_code_id: vft_code,
        addrs: Addrs {
            rivr_factory: factory,
            wvara,
            lp_dead: ActorId::from(LP_DEAD),
            treasury: actor(TREASURY),
        },
        raise_target_vara: vara(RAISE_VARA),
        graduation_fee_vara: vara(GRAD_FEE_VARA),
        pair_creation_fee_vara: vara(PAIR_FEE_VARA),
        total_supply: tokens(TOTAL_SUPPLY_TOKENS),
        curve_supply: tokens(CURVE_SUPPLY_TOKENS),
        token_decimals: 18,
        fee_bps: 100,
        creator_fee_bps: 50,
        min_trade_vara: vara(1),
        min_free_balance: vara(5),
        graduation_timeout_blocks: 1_000,
        launch_cooldown_blocks: 0,
        graduation_creator_share_bps: 5_000,
        max_launches_per_day: 1_000,
        // Off unless a test turns them on (M-05, M-09).
        launch_fee_vara: 0,
        snipe_window_blocks: 0,
        snipe_max_buy_bps: 10_000,
        creator_max_bps: 10_000,
        gas: gas_config(),
        graduation: graduation_terms(),
    }
}

/// Listing deadline after `Ready` (OD-3): 7 days, as on mainnet, so the older tests that wait
/// out an admin delay with a launch in `Ready` still list it.
pub const LISTING_DEADLINE: u32 = 7 * launchpad_app::service::DAY_BLOCKS;
/// Wait of a `Stuck` launch before it may be unwound in the tests (OD-4; 7 days on mainnet).
pub const STUCK_TIMEOUT: u32 = 3_000;
/// The test pair's settle wait: three awaits of its 100-block reply timeout, plus the margin.
pub const PAIR_SETTLE: u32 = 3 * (100 + 1) + 10;

pub fn graduation_terms() -> GraduationTerms {
    GraduationTerms {
        listing_deadline_blocks: LISTING_DEADLINE,
        stuck_timeout_blocks: STUCK_TIMEOUT,
        pair_settle_blocks: PAIR_SETTLE,
    }
}

/// Blocks an admin change waits in the timelock (H-03).
pub const ADMIN_DELAY: u32 = launchpad_app::service::ADMIN_DELAY_BLOCKS;

pub fn meta(name: &str, symbol: &str) -> TokenMeta {
    TokenMeta {
        name: name.into(),
        symbol: symbol.into(),
        description: "A curve-launched token".into(),
        image: "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku".into(),
        website: None,
        telegram: None,
        twitter: None,
        discord: None,
        tokenomics: None,
    }
}

/// keccak256("PAUSER_ROLE"): the role awesome-sails' `VftAdmin` requires for `Pause`/`Resume`.
const WVARA_PAUSER_ROLE: [u8; 32] = [
    0x65, 0xd7, 0xa2, 0x8e, 0x32, 0x65, 0xb3, 0x7a, 0x64, 0x74, 0x92, 0x9f, 0x33, 0x65, 0x21, 0xb3, 0x32, 0xc1, 0x68,
    0x1b, 0x93, 0x3f, 0x6c, 0xb9, 0xf3, 0x37, 0x66, 0x73, 0x44, 0x0d, 0x86, 0x2a,
];

pub async fn setup() -> Harness {
    setup_with(|_| {}).await
}

/// `setup` with a change to the constructor config (the program addresses and the token code
/// can only be set there).
pub async fn setup_with(edit: impl FnOnce(&mut Config)) -> Harness {
    setup_full(edit, None).await
}

/// `setup_with`, and the constructor's `admin_nominee` (M-22, H-03).
pub async fn setup_full(edit: impl FnOnce(&mut Config), admin_nominee: Option<ActorId>) -> Harness {
    let system = System::new();
    system.init_logger_with_default_filter("gwasm=debug,gtest=info,sails_rs=debug");
    for user in [ADMIN, CREATOR, BUYER, BUYER2, KEEPER] {
        system.mint_to(user, vara(1_000_000));
    }

    let mainnet = mainnet_wasm();
    if mainnet {
        static BANNER: std::sync::Once = std::sync::Once::new();
        BANNER.call_once(|| {
            announce(&format!(
                "TOKENATOR_MAINNET_WASM=1: RivrDEX factory {MAINNET_FACTORY_CODE_ID}, pair {MAINNET_PAIR_CODE_ID} \
                 and wVARA {MAINNET_WVARA_CODE_ID} are the Vara mainnet code"
            ))
        });
    }

    // RivrDEX: Pair code + Factory program (same config its own tests use). The mainnet factory
    // has the same constructor.
    let pair_code = if mainnet {
        system.submit_code(read_mainnet_wasm(&system, "mainnet_rivr_pair.wasm", MAINNET_PAIR_CODE_ID))
    } else {
        system.submit_code(read_wasm("rivr_pair.opt.wasm"))
    };
    let factory_id = {
    let factory_wasm = if mainnet {
        read_mainnet_wasm(&system, "mainnet_rivr_factory.wasm", MAINNET_FACTORY_CODE_ID)
    } else {
        read_wasm("rivr_factory.opt.wasm")
    };
    let factory = Program::from_binary_with_id(&system, FACTORY_ID, factory_wasm);
    let factory_cfg = FactoryConfig {
        gas_for_token_ops: 20_000_000_000,
        gas_for_reply_deposit: 20_000_000_000,
        reply_timeout: 100,
        gas_for_full_tx: 100_000_000_000,
        gas_for_pair_creation: 200_000_000_000,
        gas_to_change_fee_to: 20_000_000_000,
    };
    let mut init = String::from("New").encode();
    init.extend((pair_code, actor(ADMIN), actor(FEE_TO), factory_cfg, actor(TREASURY)).encode());
    let mid = factory.send_bytes(ADMIN, init);
    let res = system.run_next_block();
    assert!(res.succeed.contains(&mid), "factory init failed");
    factory.id()
    };

    // wVARA: awesome-sails test app (Vft + VftNativeExchange), constructor `New()`.
    let wvara_id = if mainnet {
        deploy_mainnet_wvara(&system)
    } else {
    let wvara = Program::from_binary_with_id(&system, WVARA_ID, read_wasm("wvara.opt.wasm"));
    let mid = wvara.send_bytes(ADMIN, String::from("New").encode());
    let res = system.run_next_block();
    assert!(res.succeed.contains(&mid), "wvara init failed");
    // awesome-sails VFT storage is sharded and allocated lazily: the first shard must be
    // allocated before any mint (mainnet wVARA has done this long ago).
    for method in ["AllocateNextBalancesShard", "AllocateNextAllowancesShard"] {
        let mid = wvara.send_bytes(ADMIN, encode_call("VftExtension", method, ()));
        let res = system.run_next_block();
        assert!(res.succeed.contains(&mid), "wvara {method} failed");
    }
    // Let ADMIN pause wVARA (see `Harness::set_wvara_paused`).
    let mid = wvara.send_bytes(ADMIN, encode_call("AccessControl", "GrantRole", (WVARA_PAUSER_ROLE, actor(ADMIN))));
    let res = system.run_next_block();
    assert!(res.succeed.contains(&mid), "wvara GrantRole failed");
    wvara.id()
    };

    let vft_code = system.submit_code(tokenator_vft::WASM_BINARY);
    let launchpad_code = system.submit_code(launchpad::WASM_BINARY);

    let env = GtestEnv::new(system, actor(ADMIN));
    let launchpad = env
        .deploy::<LaunchpadProgram>(launchpad_code, b"launchpad".to_vec())
        .new(
            {
                let mut cfg = config(vft_code, factory_id, wvara_id);
                edit(&mut cfg);
                cfg
            },
            admin_nominee,
        )
        .await
        .expect("launchpad deploys");
    let launchpad_id = launchpad.id();
    // Operating reserve: pays child-program deposits and pair creation.
    launchpad
        .launchpad()
        .top_up_reserve()
        .with_params(|p| p.with_actor_id(actor(ADMIN)).with_value(vara(50)))
        .await
        .expect("top up");

    Harness {
        env,
        launchpad,
        launchpad_id,
        factory: factory_id,
        wvara: wvara_id,
        vft_code,
        pair_code,
        terms_version: std::cell::Cell::new(0),
    }
}

/// Mainnet wVARA, deployed by ADMIN with `New(Network::Mainnet)`. Its VFT storage is sharded like
/// the test app's, so the same first shards are allocated. It has no AccessControl: one admin,
/// minter, burner and pauser (`VftAdmin.Admin`/`Minter`/`Burner`/`Pauser`), which the constructor
/// gives the deployer. On mainnet they are the bridge's accounts; here ADMIN plays all of them, so
/// `set_wvara_paused` pauses wVARA as the bridge pauser can (audit 2026-12-03, H-04).
fn deploy_mainnet_wvara(system: &System) -> ActorId {
    let code = read_mainnet_wasm(system, "mainnet_wvara.wasm", MAINNET_WVARA_CODE_ID);
    let wvara = Program::from_binary_with_id(system, WVARA_ID, code);
    let mut init = String::from("New").encode();
    init.push(MAINNET_WVARA_NETWORK);
    let mid = wvara.send_bytes(ADMIN, init);
    let res = system.run_next_block();
    assert!(res.succeed.contains(&mid), "mainnet wvara init failed");
    for method in ["AllocateNextBalancesShard", "AllocateNextAllowancesShard"] {
        let mid = wvara.send_bytes(ADMIN, encode_call("VftExtension", method, ()));
        let res = system.run_next_block();
        assert!(res.succeed.contains(&mid), "mainnet wvara {method} failed");
    }
    let set = encode_call("VftAdmin", "SetMinimumBalance", (U256::from(MAINNET_WVARA_MINIMUM_BALANCE),));
    let mid = wvara.send_bytes(ADMIN, set);
    let res = system.run_next_block();
    assert!(res.succeed.contains(&mid), "mainnet wvara SetMinimumBalance failed");
    let id = wvara.id();
    let minimum: U256 = query(system, id, "VftExtension", "MinimumBalance", ());
    let expiry: u32 = query(system, id, "VftExtension", "ExpiryPeriod", ());
    let live = (U256::from(MAINNET_WVARA_MINIMUM_BALANCE), MAINNET_WVARA_EXPIRY_PERIOD);
    assert_eq!((minimum, expiry), live, "mainnet wVARA settings");
    let name: String = query(system, id, "VftMetadata", "Name", ());
    let symbol: String = query(system, id, "VftMetadata", "Symbol", ());
    let decimals: u8 = query(system, id, "VftMetadata", "Decimals", ());
    let meta = (name.as_str(), symbol.as_str(), decimals);
    assert_eq!(meta, ("Wrapped Vara", "WVARA", 12), "mainnet wVARA built for another network");
    for role in ["Admin", "Minter", "Burner", "Pauser"] {
        let holder: ActorId = query(system, id, "VftAdmin", role, ());
        assert_eq!(holder, actor(ADMIN), "mainnet wVARA {role} is not the deployer");
    }
    id
}

impl Harness {
    pub fn system(&self) -> &System {
        self.env.system()
    }

    /// Pauses or resumes wVARA. While it is paused every wVARA mint, burn, transfer and approval
    /// fails, as on mainnet when the bridge pauser pauses wVARA (audit 2026-12-03, H-04). Tests use
    /// it to make a graduation step fail for real: gas budgets below the measured floors are
    /// refused (H-03) and a starved `Graduate` records no failure (H-01).
    /// Pauses or resumes the LP token of a RivrDEX pair, as RivrDEX's admin (the factory's
    /// admin, `ADMIN` here) can on mainnet (audit 2026-12-03, P3-04).
    pub fn set_lp_paused(&self, pair: ActorId, paused: bool) {
        let method = if paused { "Pause" } else { "Resume" };
        call_raw(self.system(), pair, ADMIN, encode_call("Vft", method, ()), 0);
    }

    /// RivrDEX's admin gives back wVARA a pair kept from a failed deposit, the way it can on
    /// mainnet: it records that the pair owes the launchpad an `AddLiquidity` refund of `amount`
    /// (`SetLock(Paused(AddLiqRefund))`) and runs it (`RecoverPaused`), which frees the pair.
    pub fn rivrdex_refund_pool(&self, pair: ActorId, amount: u128) {
        // `LockState::Paused` and `LockCtx::AddLiqRefund` are both variant 2.
        let mut set_lock = encode_call("Pair", "SetLock", (2u8, 2u8));
        set_lock.extend((self.launchpad_id, self.wvara, U256::from(amount)).encode());
        call_raw(self.system(), pair, ADMIN, set_lock, 0);
        call_raw(self.system(), pair, ADMIN, encode_call("Pair", "RecoverPaused", ()), 0);
    }

    pub fn set_wvara_paused(&self, paused: bool) {
        let method = if paused { "Pause" } else { "Resume" };
        call_raw(self.system(), self.wvara, ADMIN, encode_call("VftAdmin", method, ()), 0);
    }

    /// Sets `who`'s wVARA balance to `value` without moving any VARA, to fake a shortfall.
    /// Source-built wVARA: its unauthenticated `Test.Set`, which replaces the whole balance and
    /// allowance maps, so every other account is left with no wVARA and no allowance (G5-A5);
    /// use `move_wvara` to keep other balances. Mainnet wVARA has no `Test` service: ADMIN, its
    /// burner and minter here, burns or mints the difference with `VftAdmin`, and the new balance
    /// is checked.
    pub fn force_wvara_balance(&self, who: ActorId, value: U256) {
        let system = self.system();
        if !mainnet_wasm() {
            let set = (Vec::<(ActorId, ActorId, U256, u32)>::new(), vec![(who, value)], 100u32);
            call_raw(system, self.wvara, ADMIN, encode_call("Test", "Set", set), 0);
            return;
        }
        let held = vft_balance(system, self.wvara, who);
        if value < held {
            call_raw(system, self.wvara, ADMIN, encode_call("VftAdmin", "Burn", (who, held - value)), 0);
        } else if value > held {
            call_raw(system, self.wvara, ADMIN, encode_call("VftAdmin", "Mint", (who, value - held)), 0);
        }
        assert_eq!(vft_balance(system, self.wvara, who), value, "mainnet wVARA balance not forced");
    }

    /// Moves `amount` wVARA from `from` to `to` without a message from either (a pair that kept
    /// a pool, H-02), keeping every balance in `keep` as it is. Mainnet wVARA: burn and mint, one
    /// account each. Source-built wVARA: one `Test.Set` naming every account that matters, since
    /// it clears the rest (G5-A5; from G5's `g5_attacks.rs`).
    pub fn move_wvara(&self, from: ActorId, to: ActorId, amount: u128, keep: &[ActorId]) {
        let system = self.system();
        let (f, t) = (vft_balance(system, self.wvara, from), vft_balance(system, self.wvara, to));
        if mainnet_wasm() {
            self.force_wvara_balance(from, f - U256::from(amount));
            self.force_wvara_balance(to, t + U256::from(amount));
            return;
        }
        let mut balances = vec![(from, f - U256::from(amount)), (to, t + U256::from(amount))];
        for k in keep {
            balances.push((*k, vft_balance(system, self.wvara, *k)));
        }
        // `Test.Set` refuses a zero balance.
        balances.retain(|(_, v)| !v.is_zero());
        let set = (Vec::<(ActorId, ActorId, U256, u32)>::new(), balances, 100u32);
        call_raw(system, self.wvara, ADMIN, encode_call("Test", "Set", set), 0);
    }

    pub fn svc(&self) -> Service<launchpad_client::launchpad::LaunchpadImpl, GtestEnv> {
        self.launchpad.launchpad()
    }

    /// The `TermsVersion` a launch names (RCF-03), as last known (see `terms_version`).
    pub async fn terms(&self) -> u32 {
        self.terms_version.get()
    }

    /// Reads the launchpad's `TermsVersion` (one block in gtest) and remembers it.
    pub async fn refresh_terms(&self) -> u32 {
        let v = self.svc().terms_version().await.unwrap();
        self.terms_version.set(v);
        v
    }

    pub async fn launch(&self, name: &str, symbol: &str) -> ActorId {
        self.svc()
            .launch(meta(name, symbol), [7u8; 32], U256::zero(), u128::MAX, self.terms().await)
            .with_params(|p| p.with_actor_id(actor(CREATOR)))
            .await
            .expect("launch call")
            .expect("launch ok")
    }

    pub async fn buy(&self, token: ActorId, who: u64, value: u128) -> launchpad_client::TradeReceipt {
        self.svc()
            .buy(token, U256::zero(), u32::MAX)
            .with_params(|p| p.with_actor_id(actor(who)).with_value(value))
            .await
            .expect("buy call")
            .expect("buy ok")
    }

    pub async fn sell(&self, token: ActorId, who: u64, amount: U256) -> launchpad_client::TradeReceipt {
        assert!(vft_approve(self.system(), token, who, self.launchpad_id, amount));
        self.svc()
            .sell(token, amount, 0, u32::MAX)
            .with_params(|p| p.with_actor_id(actor(who)))
            .await
            .expect("sell call")
            .expect("sell ok")
    }

    pub async fn info(&self, token: ActorId) -> launchpad_client::Launch {
        self.svc().launch_info(token).await.expect("query").expect("launch exists")
    }

    pub fn balance(&self, who: u64) -> u128 {
        self.system().balance_of(who)
    }
}

/// Sends a Launchpad call as raw bytes WITHOUT running a block, so several messages can be
/// queued into the same block (needed to exercise the busy lock / graduation lock).
pub fn queue_launchpad_call(h: &Harness, from: u64, method: &str, args: impl Encode, value: u128) -> MessageId {
    let program = h.system().get_program(h.launchpad_id).expect("launchpad");
    program.send_bytes_with_value(from, encode_call("Launchpad", method, args), value)
}

/// Debug-formats a result and appends the UTF-8 text of any byte list in it, so panic payloads
/// returned as `ReplyHasError(code, [112, 97, ...])` become searchable text.
pub fn err_text<T: core::fmt::Debug>(res: &Result<T, impl core::fmt::Debug>) -> String {
    let raw = match res {
        Ok(v) => format!("Ok({v:?})"),
        Err(e) => format!("{e:?}"),
    };
    let mut decoded = String::new();
    if let (Some(start), Some(end)) = (raw.find('['), raw.rfind(']')) {
        let bytes: Vec<u8> = raw[start + 1..end]
            .split(',')
            .filter_map(|n| n.trim().parse::<u8>().ok())
            .collect();
        decoded = String::from_utf8_lossy(&bytes).into_owned();
    }
    format!("{raw} :: {decoded}")
}

impl Harness {
    /// Queues an admin change, waits out the timelock and applies it (H-03).
    pub async fn admin_change(&self, change: AdminChange) {
        self.admin_change_as(ADMIN, change).await
    }

    /// `admin_change` sent by `who` (after a handover).
    pub async fn admin_change_as(&self, who: u64, change: AdminChange) {
        let by = |p: GtestParams| p.with_actor_id(actor(who));
        let bumps = !matches!(change, AdminChange::Admin(_));
        let id = self.svc().queue_change(change).with_params(by).await.expect("queue_change");
        self.system().run_to_block(self.system().block_height() + ADMIN_DELAY);
        self.svc().apply_change(id).with_params(by).await.expect("apply_change");
        // Every applied config change moves `TermsVersion` on by one.
        if bumps {
            self.terms_version.set(self.terms_version.get() + 1);
        }
    }

    pub async fn set_gas(&self, gas: GasConfig) {
        self.admin_change(AdminChange::Gas(gas)).await;
    }

    pub async fn set_limits(&self, min_trade_vara: u128, min_free_balance: u128, graduation_timeout_blocks: u32, launch_cooldown_blocks: u32) {
        self.admin_change(AdminChange::Limits { min_trade_vara, min_free_balance, graduation_timeout_blocks, launch_cooldown_blocks })
            .await;
    }

    pub async fn set_fees(&self, fee_bps: u16, creator_fee_bps: u16, graduation_fee_vara: u128) {
        self.admin_change(AdminChange::Fees { fee_bps, creator_fee_bps, graduation_fee_vara }).await;
    }

    pub async fn set_launch_policy(&self, graduation_creator_share_bps: u16, max_launches_per_day: u32) {
        self.admin_change(AdminChange::LaunchPolicy { graduation_creator_share_bps, max_launches_per_day }).await;
    }

    pub fn program_balance(&self) -> u128 {
        self.system().balance_of(self.launchpad_id)
    }

    pub async fn liabilities(&self) -> u128 {
        self.svc().total_liabilities().await.expect("query")
    }
}
