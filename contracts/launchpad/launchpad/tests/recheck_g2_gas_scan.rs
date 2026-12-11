//! Gate G2 of the re-check plan (sections 4.4 and 7.1, RCA-06 and RCA-11; gate 10.4): a gas scan
//! of every command of the `Launchpad` service, in each state where it does real work, from its
//! floor to 250 Ggas.
//!
//! Every gas value starts from the same state, rebuilt from scratch (a fresh `setup` costs about
//! 0.1 s in gtest, so no state is shared between two gas values). The command is sent once with
//! that gas limit; blocks then run until its reply has come and past every reply timeout, lock and
//! trade slot it can hold. The harm list is checked; then the natural follow-up is sent with ample
//! gas (700 Ggas) and must complete; the harm list is checked again.
//!
//! Harm, any of which fails the scan:
//! - a lock or trade slot that the follow-up cannot take over or resolve once it expired;
//! - a change of a launch's `state`, `step` or `failed_since` without the event that announces it
//!   (`GraduationStateChanged`, `GraduationStep`, `GraduationFailed`, `Ready`; RCA-11);
//! - a `Failed` launch past its timeout that is neither still `Failed`, with the same clock and
//!   unwindable, nor moved on by a completed step or an unwind (RCA-06);
//! - a dead end: the follow-up with ample gas cannot complete the operation or move the launch on
//!   to trade, graduate, unwind or finish;
//! - `balance - ED < TotalLiabilities`;
//! - books that do not add up: `TotalLiabilities` against the escrows, fees, reclaimed pots and
//!   parked payouts read back from state, the curve's escrow against its virtual reserve, the
//!   curve tokens against what was sold;
//! - the launchpad's wVARA outside what its launches' flags say it must hold;
//! - `failed_since` stamped by a starved `Graduate` when the pair did not keep the pool;
//! - value lost or counted twice: the free balance (`balance - TotalLiabilities`) moving by
//!   anything but the existential deposit of a spawned token (or a top-up), a claim paid other
//!   than exactly once.
//!
//! `g2_scan_detectors_fire` plants each of these harms in a real state and checks the scan reports
//! it, so a clean scan is not a blind one.
//!
//! What a starved call changes without any event (a trade marked stuck by the trap hook, a wrap
//! booked by `handle_reply` while the continuation was starved) is reported as a note with the
//! gas range, for the reviewer; it is not on the harm list.
//!
//! Sizes:
//! - default (`cargo test --release`): the floor to 0.05 Ggas, a few values below it, then the
//!   floor + 0.5, 1 and 2 Ggas and every 10 Ggas to 250 Ggas.
//! - `G2_GAS_SCAN=full`: the floor to 0.01 Ggas; every 0.25 Ggas from the floor until the call has
//!   completed with the same outcome for 5 Ggas (to 250 Ggas for a call that cannot complete
//!   below it); every 2.5 Ggas above; and every change of outcome between two scanned values
//!   bisected to 0.01 Ggas. `G2_SCAN_THREADS` sets the worker threads per case (default 2).
//!
//! Run both wasm modes (`TOKENATOR_MAINNET_WASM` unset and `=1`). The floor is the smallest gas
//! limit at which the launchpad's code runs to an effect: below it the message is refused by the
//! runtime (out of gas, or gstd cannot reserve the gas for its system signal) and nothing changes,
//! which the scan also checks at a few values below the floor.
mod common;

use common::*;
use launchpad_app::wire::{decode_reply, encode_call, LOCK_MARGIN_BLOCKS};
use launchpad_client::{
    launchpad::events::LaunchpadEvents, AdminChange, Config, GradStep, Launch, LaunchState, LaunchpadError,
    QueuedChange, Side, TokenMeta, TradeReceipt,
};
use sails_rs::{
    client::Event as _,
    gtest::{constants::EXISTENTIAL_DEPOSIT as ED, BlockRunResult},
    prelude::*,
};
use std::{
    collections::BTreeMap,
    panic::AssertUnwindSafe,
    sync::{Once, OnceLock},
    time::Instant,
};

const GIGA: u64 = 1_000_000_000;
/// Top of every scan.
const TOP: u64 = 250 * GIGA;
/// Gas of every preparing call and every follow-up.
const AMPLE: u64 = 700 * GIGA;
/// Scan steps (full mode).
const FINE: u64 = GIGA / 4;
const COARSE: u64 = 5 * GIGA / 2;
/// Width over which a completed outcome must hold before the full scan leaves the fine step.
const SETTLED: u64 = 5 * GIGA;
/// The harness's reply timeout (`gas_config().reply_timeout`).
const REPLY_TIMEOUT: u32 = 100;
/// An account that only ever trades dust.
const DUSTY: u64 = 50;
/// Launch fee of the `Launch` scans.
const LAUNCH_FEE: u128 = 10 * UNITS;
/// Listing deadline of the deadline scan (the smallest the config accepts), so the scan does not
/// wait out seven days per gas value.
const SHORT_DEADLINE: u32 = 600;

const STEPS: [GradStep; 11] = [
    GradStep::WrapVara,
    GradStep::FindOrCreatePair,
    GradStep::ApproveToken,
    GradStep::ApproveWvara,
    GradStep::AddLiquidity,
    GradStep::BurnLp,
    GradStep::UnlockTransfers,
    GradStep::RevokeMinter,
    GradStep::RevokeBurner,
    GradStep::RevokeAdmin,
    GradStep::Settle,
];

fn g(gas: u64) -> String {
    format!("{:.2}", gas as f64 / GIGA as f64)
}

fn full_mode() -> bool {
    std::env::var("G2_GAS_SCAN").is_ok_and(|v| v.trim() == "full")
}

fn workers() -> usize {
    std::env::var("G2_SCAN_THREADS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(if full_mode() { 2 } else { 1 })
        .max(1)
}

/// gtest logs every wasm debug line; the scan runs tens of thousands of messages. Silenced for this
/// binary unless `RUST_LOG` is set. Every test calls it before any `System` exists.
fn quiet() {
    static QUIET: Once = Once::new();
    QUIET.call_once(|| {
        if std::env::var("RUST_LOG").is_err() {
            std::env::set_var("RUST_LOG", "off");
        }
    });
}

// =============================================================================== reads

/// A query answered in the overlay (`calculate_reply_for_handle`): no block runs, nothing changes.
fn read<T: Decode>(h: &Harness, program: ActorId, service: &str, method: &str, args: impl Encode) -> T {
    let info = h
        .system()
        .calculate_reply_for_handle(ADMIN, program, encode_call(service, method, args), 300 * GIGA, 0)
        .unwrap_or_else(|e| core::panic!("{service}.{method}: {e}"));
    assert!(info.code.is_success(), "{service}.{method}: {:?} {}", info.code, String::from_utf8_lossy(&info.payload));
    decode_reply(service, method, &info.payload).unwrap_or_else(|e| core::panic!("{service}.{method}: {e:?}"))
}

fn lp<T: Decode>(h: &Harness, method: &str, args: impl Encode) -> T {
    read(h, h.launchpad_id, "Launchpad", method, args)
}

fn info(h: &Harness, token: ActorId) -> Launch {
    lp::<Option<Launch>>(h, "LaunchInfo", (token,)).unwrap_or_else(|| core::panic!("no launch {token:?}"))
}

/// `who`'s balance of the VFT `token` (a curve token, wVARA, or a pair's LP).
fn tok(h: &Harness, token: ActorId, who: ActorId) -> U256 {
    read(h, token, "Vft", "BalanceOf", (who,))
}

fn reserves(h: &Harness, pair: ActorId) -> (U256, U256) {
    read(h, pair, "Pair", "GetReserves", ())
}

// =============================================================================== messages

fn lp_call(method: &str, args: impl Encode) -> Vec<u8> {
    encode_call("Launchpad", method, args)
}

fn send(h: &Harness, from: u64, payload: Vec<u8>, gas: u64, value: u128) -> MessageId {
    h.system().get_program(h.launchpad_id).unwrap().send_bytes_with_gas(from, payload, gas, value)
}

#[derive(Clone, Debug)]
struct Reply {
    ok: bool,
    code: String,
    payload: Vec<u8>,
}

impl Reply {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.payload).into_owned()
    }

    /// The runtime refused the message before the launchpad's code had an effect.
    fn refused(&self) -> bool {
        !self.ok && (self.code.contains("RanOutOfGas") || self.text().contains("reserve gas for system signal"))
    }
}

fn reply_in(results: &[BlockRunResult], mid: MessageId) -> Option<Reply> {
    results.iter().flat_map(|r| r.log().iter()).find(|l| l.reply_to() == Some(mid)).map(|l| {
        let code = l.reply_code().expect("a reply carries its code");
        Reply { ok: code.is_success(), code: format!("{code:?}"), payload: l.payload().to_vec() }
    })
}

fn events_in(h: &Harness, results: &[BlockRunResult]) -> Vec<LaunchpadEvents> {
    results
        .iter()
        .flat_map(|r| r.log().iter())
        .filter(|l| l.source() == h.launchpad_id && l.destination() == ActorId::zero())
        .filter_map(|l| LaunchpadEvents::decode_event("Launchpad", l.payload()).ok())
        .collect()
}

fn event_name(e: &LaunchpadEvents) -> String {
    let s = format!("{e:?}");
    s.split([' ', '{', '(']).next().unwrap_or("").to_string()
}

/// Sends `payload` with ample gas and runs blocks until its reply, then one more.
fn exec_payload(h: &Harness, from: u64, payload: Vec<u8>, value: u128) -> Result<Reply, String> {
    let mid = send(h, from, payload, AMPLE, value);
    let system = h.system();
    for _ in 0..60 {
        let res = system.run_next_block();
        if let Some(r) = reply_in(std::slice::from_ref(&res), mid) {
            system.run_next_block();
            return Ok(r);
        }
    }
    Err("no reply in 60 blocks".into())
}

/// A launchpad command with ample gas, decoded; a trap or panic is an `Err` with its text.
fn exec<T: Decode>(h: &Harness, from: u64, method: &str, args: impl Encode, value: u128) -> Result<T, String> {
    let r = exec_payload(h, from, lp_call(method, args), value).map_err(|e| format!("{method}: {e}"))?;
    if !r.ok {
        return Err(format!("{method}: {} {}", r.code, r.text()));
    }
    reply_value(method, &r.payload).ok_or(format!("{method}: undecodable reply"))
}

/// A reply's value. Methods returning `null` get the runtime's empty auto-reply (sails 0.10).
fn reply_value<T: Decode>(method: &str, payload: &[u8]) -> Option<T> {
    if payload.is_empty() {
        return T::decode(&mut &payload[..]).ok();
    }
    decode_reply("Launchpad", method, payload).ok()
}

/// Flattens a command that answers `Result<T, LaunchpadError>`.
fn ok<T>(r: Result<Result<T, LaunchpadError>, String>) -> Result<T, String> {
    r?.map_err(|e| format!("{e:?}"))
}

// =============================================================================== preparing

fn launch_token(h: &Harness, who: u64, name: &str, symbol: &str, value: u128) -> ActorId {
    let terms: u32 = lp(h, "TermsVersion", ());
    let args = (meta(name, symbol), [7u8; 32], U256::zero(), u128::MAX, terms);
    ok(exec::<Result<ActorId, LaunchpadError>>(h, who, "Launch", args, value)).unwrap_or_else(|e| core::panic!("launch {name}: {e}"))
}

fn buy(h: &Harness, token: ActorId, who: u64, value: u128) -> TradeReceipt {
    ok(exec::<Result<TradeReceipt, LaunchpadError>>(h, who, "Buy", (token, U256::zero(), u32::MAX), value))
        .unwrap_or_else(|e| core::panic!("buy: {e}"))
}

fn approve(h: &Harness, token: ActorId, who: u64, amount: U256) {
    // `false` only says the allowance was already `amount`.
    vft_approve(h.system(), token, who, h.launchpad_id, amount);
    assert_eq!(read::<U256>(h, token, "Vft", "Allowance", (actor(who), h.launchpad_id)), amount);
}

fn sell_now(h: &Harness, token: ActorId, who: u64, amount: U256) -> Result<TradeReceipt, String> {
    approve(h, token, who, amount);
    ok(exec::<Result<TradeReceipt, LaunchpadError>>(h, who, "Sell", (token, amount, 0u128, u32::MAX), 0))
}

fn grad(h: &Harness, token: ActorId) -> Result<GradStep, String> {
    ok(exec::<Result<GradStep, LaunchpadError>>(h, KEEPER, "Graduate", (token,), 0))
}

fn drive_to(h: &Harness, token: ActorId, step: &GradStep) {
    for _ in 0..20 {
        let l = info(h, token);
        if l.step == *step && l.state != LaunchState::Ready {
            return;
        }
        grad(h, token).unwrap_or_else(|e| core::panic!("drive_to {step:?}: {e}"));
    }
    core::panic!("never reached {step:?}");
}

/// A launch whose curve sold out to BUYER.
fn ready(h: &Harness, name: &str, symbol: &str) -> ActorId {
    let token = launch_token(h, CREATOR, name, symbol, 0);
    buy(h, token, BUYER, vara(1_000));
    assert_eq!(info(h, token).state, LaunchState::Ready);
    token
}

/// The largest metadata the rules accept: the token constructor's worst case.
fn big_meta(name: &str, symbol: &str) -> TokenMeta {
    let mut m = meta(name, symbol);
    m.name = format!("{name} {}", "a".repeat(64 - name.len() - 1));
    m.symbol = format!("{symbol}{}", "Q".repeat(16 - symbol.len()));
    m.description = "\u{1D538}".repeat(500);
    // 256 bytes each, on a host each kind of link accepts.
    let link = |host: &str| format!("https://{host}/{}", "x".repeat(256 - 9 - host.len()));
    m.image = link("img.example.org");
    m.website = Some(link("www.example.org"));
    m.telegram = Some(link("t.me"));
    m.twitter = Some(link("x.com"));
    m.discord = Some(link("discord.gg"));
    m.tokenomics = Some(link("tk.example.org"));
    m
}

/// `who` buys the minimum trade and sells everything back: a full exit below the existential
/// deposit, parked.
fn dust_round_trip(h: &Harness, token: ActorId, who: u64) {
    buy(h, token, who, vara(1));
    let held = tok(h, token, actor(who));
    let r = sell_now(h, token, who, held).unwrap_or_else(|e| core::panic!("dust sell: {e}"));
    assert!(r.vara < ED, "the round trip is not dust: {}", r.vara);
}

/// A launch that failed for real at `ApproveWvara` (wVARA paused, then resumed), past its timeout.
fn failed_past_timeout(h: &Harness) -> ActorId {
    let token = ready(h, "Failed Wrap", "FWR");
    drive_to(h, token, &GradStep::ApproveWvara);
    h.set_wvara_paused(true);
    assert!(grad(h, token).is_err());
    h.set_wvara_paused(false);
    let l = info(h, token);
    assert_eq!(l.state, LaunchState::Failed);
    h.system().run_to_block(l.failed_since.unwrap() + l.graduation_timeout_blocks);
    token
}

/// Sends the deposit step through a slow queue and stalls it past the pair's own reply timeout
/// (as `recheck_a_stuck`). True when the pair then holds the pool's wVARA with no LP minted.
fn stall_deposit(h: &Harness, token: ActorId, msgs: u32) -> bool {
    let system = h.system();
    send(h, KEEPER, lp_call("Graduate", (token,)), AMPLE, 0);
    let (mut processed, mut blocks) = (0u32, 0u32);
    while processed < msgs && blocks < 90 {
        processed += system.run_next_block_with_allowance(4 * GIGA).total_processed;
        blocks += 1;
    }
    for _ in 0..101 {
        system.run_next_block_with_allowance(1);
    }
    system.run_to_block(system.block_height() + 6);
    let l = info(h, token);
    !l.liquidity_added && tok(h, l.pair, h.launchpad_id).is_zero() && tok(h, h.wvara, l.pair) == U256::from(l.pool_vara)
}

/// A launch whose pair kept its pool: `Stuck`, pool written off. `None` if this stall position
/// does not strand it.
async fn stuck_try(msgs: u32) -> Option<(Harness, ActorId)> {
    let h = setup().await;
    let x = ready(&h, "Stalled Pool", "STP");
    drive_to(&h, x, &GradStep::AddLiquidity);
    if !stall_deposit(&h, x, msgs) {
        return None;
    }
    for _ in 0..20 {
        let _ = grad(&h, x);
        if info(&h, x).state == LaunchState::Stuck {
            return Some((h, x));
        }
        h.system().run_to_block(h.system().block_height() + 100);
    }
    None
}

/// Runs `f` on a fresh thread (its own gtest `System`) with its own runtime.
fn on_fresh_thread<T: Send>(f: impl FnOnce(&tokio::runtime::Runtime) -> T + Send) -> T {
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .stack_size(64 << 20)
            .spawn_scoped(s, || {
                let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
                f(&rt)
            })
            .unwrap()
            .join()
            .unwrap_or_else(|e| std::panic::resume_unwind(e))
    })
}

/// The stall position that strands the pool, found once per process.
fn stuck_msgs() -> u32 {
    static MSGS: OnceLock<u32> = OnceLock::new();
    *MSGS.get_or_init(|| {
        on_fresh_thread(|rt| {
            (20..=200u32)
                .step_by(2)
                .find(|&m| rt.block_on(stuck_try(m)).is_some())
                .expect("a stall position strands the pool in the pair")
        })
    })
}

async fn stuck_fixture() -> (Harness, ActorId) {
    stuck_try(stuck_msgs()).await.expect("the stall position found before strands the pool again")
}

/// A gas limit at which a trade's transfer goes out without its reply deposit, so the trade ends
/// `TradeStuck` (the middle of that band), found once per process and side.
fn stuck_trade_gas(sell: bool) -> u64 {
    static BUY: OnceLock<u64> = OnceLock::new();
    static SELL: OnceLock<u64> = OnceLock::new();
    let cell = if sell { &SELL } else { &BUY };
    *cell.get_or_init(|| {
        on_fresh_thread(|rt| {
            rt.block_on(async {
                let h = setup().await;
                let token = launch_token(&h, CREATOR, "Stuck Probe", "SKP", 0);
                buy(&h, token, BUYER, vara(100));
                let held = tok(&h, token, actor(BUYER));
                let mut band: Option<(u64, u64)> = None;
                let mut gas = 5 * GIGA;
                while gas < 200 * GIGA {
                    let (from, payload, value) = if sell {
                        (BUYER, lp_call("Sell", (token, held / 2, 0u128, u32::MAX)), 0)
                    } else {
                        (BUYER2, lp_call("Buy", (token, U256::zero(), u32::MAX)), vara(10))
                    };
                    let mid = send(&h, from, payload, gas, value);
                    let res = h.system().run_to_block(h.system().block_height() + REPLY_TIMEOUT + LOCK_MARGIN_BLOCKS + 5);
                    let stuck = reply_in(&res, mid)
                        .filter(|r| r.ok)
                        .and_then(|r| decode_reply::<Result<TradeReceipt, LaunchpadError>>("Launchpad", if sell { "Sell" } else { "Buy" }, &r.payload).ok())
                        == Some(Err(LaunchpadError::TradeStuck));
                    if info(&h, token).busy.is_some() {
                        ok(exec::<Result<bool, LaunchpadError>>(&h, KEEPER, "Reconcile", (token,), 0)).expect("reconcile the probe");
                    }
                    match (stuck, band) {
                        (true, None) => band = Some((gas, gas)),
                        (true, Some((lo, _))) => band = Some((lo, gas)),
                        (false, Some(_)) => break,
                        (false, None) => {}
                    }
                    gas += GIGA / 2;
                }
                let (lo, hi) = band.expect("a gas limit leaves the trade TradeStuck");
                lo + (hi - lo) / 2
            })
        })
    })
}

/// A gas limit at which `Graduate` at `AddLiquidity` sends the deposit without its reply deposit,
/// so the deposit is outstanding (`pre_add_balances`) for the next call to settle.
fn outstanding_deposit_gas() -> u64 {
    static GAS: OnceLock<u64> = OnceLock::new();
    *GAS.get_or_init(|| {
        on_fresh_thread(|rt| {
            // Below the band nothing is sent, in it the deposit goes out without its reply
            // deposit, above it the deposit lands. 2 Ggas steps, each from a fresh state.
            let mut found = Vec::new();
            let mut gas = 200 * GIGA;
            while gas < AMPLE {
                let (outstanding, landed) = rt.block_on(async {
                    let h = setup().await;
                    let token = ready(&h, "Deposit Probe", "DPP");
                    drive_to(&h, token, &GradStep::AddLiquidity);
                    send(&h, KEEPER, lp_call("Graduate", (token,)), gas, 0);
                    h.system().run_to_block(h.system().block_height() + 30);
                    let l = info(&h, token);
                    (l.pre_add_balances.is_some() && !l.liquidity_added, l.liquidity_added)
                });
                if outstanding {
                    found.push(gas);
                } else if landed || !found.is_empty() {
                    break;
                }
                gas += 2 * GIGA;
            }
            assert!(!found.is_empty(), "no gas limit leaves the deposit outstanding");
            found[found.len() / 2]
        })
    })
}

// =============================================================================== cases

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Case {
    LaunchPlain,
    LaunchFirstBuy,
    Buy,
    BuySellOut,
    Sell,
    SellDust,
    /// `Graduate` at `STEPS[i]`.
    Graduate(usize),
    /// `Graduate` at `AddLiquidity` with a deposit outstanding (it landed; the call settles it).
    GraduateOutstanding,
    /// `Graduate` of a launch `Failed` for real and past its timeout (RCA-06).
    GraduateFailed,
    /// `Reconcile` of a buy left `TradeStuck` whose transfer landed.
    ReconcileBuy,
    /// `Reconcile` of a sell left `TradeStuck` whose transfer did not land (no allowance).
    ReconcileSell,
    UnwindFailed,
    UnwindDeadline,
    UnwindStuck,
    /// `Reclaim` of a `Stuck` launch after RivrDEX gave its pool back.
    Reclaim,
    ClaimPayout,
    ClaimAllPayouts,
    ClaimCreatorFees,
    ClaimProtocolFees,
    ClaimReclaimed,
    BurnDeferredLp,
    QueueChange,
    QueueNomination,
    ApplyChange,
    ApplyNomination,
    CancelChange,
    SetPausedBuys,
    AcceptAdmin,
    ClearAdminNomination,
    TopUpReserve,
}

impl Case {
    fn name(self) -> String {
        match self {
            Case::Graduate(i) => format!("Graduate@{:?}", STEPS[i]),
            other => format!("{other:?}"),
        }
    }

    fn is_claim(self) -> bool {
        matches!(
            self,
            Case::ClaimPayout | Case::ClaimAllPayouts | Case::ClaimCreatorFees | Case::ClaimProtocolFees | Case::ClaimReclaimed
        )
    }
}

/// A prepared starting state and the command under scan.
struct Fx {
    h: Harness,
    case: Case,
    /// The launch the command acts on (zero for `Launch`).
    token: ActorId,
    from: u64,
    method: &'static str,
    payload: Vec<u8>,
    value: u128,
    /// Accounts whose parked payouts count in the books.
    accounts: Vec<u64>,
    /// Accounts that may hold curve tokens.
    holders: Vec<u64>,
    /// What a claim should pay, exactly once.
    claim: u128,
    /// What claims paid so far (scan and follow-up).
    paid: u128,
    /// Reclaimed VARA paid out by `ClaimReclaimed` (off the books, in no state field).
    reclaimed_paid: u128,
    /// The queued change of the admin scans.
    change_id: u64,
    /// A second launch, wrapped and waiting at `ApproveWvara`, whose wVARA shares the program's
    /// balance with the launch under scan: it must come out whole (no launch spends another's).
    bystander: Option<ActorId>,
}

impl Fx {
    fn new(h: Harness, case: Case, token: ActorId, from: u64, method: &'static str, args: impl Encode, value: u128) -> Self {
        Fx {
            h,
            case,
            token,
            from,
            method,
            payload: lp_call(method, args),
            value,
            accounts: vec![ADMIN, CREATOR, BUYER, BUYER2, KEEPER, TREASURY, DUSTY],
            holders: vec![CREATOR, BUYER, BUYER2, DUSTY],
            claim: 0,
            paid: 0,
            reclaimed_paid: 0,
            change_id: 0,
            bystander: None,
        }
    }
}

/// A launch sold out to BUYER2 and graduated up to `ApproveWvara`: its pool is wrapped and held.
fn add_bystander(h: &Harness) -> ActorId {
    let b = launch_token(h, CREATOR, "Bystander", "BYS", 0);
    buy(h, b, BUYER2, vara(1_000));
    drive_to(h, b, &GradStep::ApproveWvara);
    assert!(info(h, b).wrapped);
    b
}

async fn prepare(case: Case) -> Fx {
    let mut fx = prepare_case(case).await;
    if matches!(
        case,
        Case::Graduate(_)
            | Case::GraduateOutstanding
            | Case::GraduateFailed
            | Case::UnwindFailed
            | Case::UnwindDeadline
            | Case::UnwindStuck
            | Case::Reclaim
    ) {
        fx.bystander = Some(add_bystander(&fx.h));
    }
    fx
}

async fn prepare_case(case: Case) -> Fx {
    let fresh = |h: &Harness| h.system().mint_to(DUSTY, vara(10_000));
    match case {
        Case::LaunchPlain | Case::LaunchFirstBuy => {
            let h = setup_with(|c| c.launch_fee_vara = LAUNCH_FEE).await;
            let value = if case == Case::LaunchFirstBuy { LAUNCH_FEE + vara(50) } else { LAUNCH_FEE };
            let terms: u32 = lp(&h, "TermsVersion", ());
            let args = (big_meta("Gas Scan", "GSC"), [7u8; 32], U256::zero(), u128::MAX, terms);
            Fx::new(h, case, ActorId::zero(), CREATOR, "Launch", args, value)
        }
        Case::Buy | Case::BuySellOut => {
            let h = setup().await;
            let token = launch_token(&h, CREATOR, "Scan Buy", "SBY", 0);
            let (first, value) = if case == Case::Buy { (vara(100), vara(10)) } else { (vara(500), vara(200)) };
            buy(&h, token, BUYER, first);
            Fx::new(h, case, token, BUYER2, "Buy", (token, U256::zero(), u32::MAX), value)
        }
        Case::Sell => {
            let h = setup().await;
            let token = launch_token(&h, CREATOR, "Scan Sell", "SSL", 0);
            buy(&h, token, BUYER, vara(100));
            let held = tok(&h, token, actor(BUYER));
            approve(&h, token, BUYER, held);
            Fx::new(h, case, token, BUYER, "Sell", (token, held / 2, 0u128, u32::MAX), 0)
        }
        Case::SellDust => {
            let h = setup().await;
            fresh(&h);
            let token = launch_token(&h, CREATOR, "Scan Dust", "SDU", 0);
            buy(&h, token, BUYER, vara(100));
            buy(&h, token, DUSTY, vara(1));
            let held = tok(&h, token, actor(DUSTY));
            approve(&h, token, DUSTY, held);
            Fx::new(h, case, token, DUSTY, "Sell", (token, held, 0u128, u32::MAX), 0)
        }
        Case::Graduate(i) => {
            let h = setup().await;
            let token = ready(&h, "Scan Grad", "SGR");
            if i > 0 {
                drive_to(&h, token, &STEPS[i]);
            }
            Fx::new(h, case, token, KEEPER, "Graduate", (token,), 0)
        }
        Case::GraduateOutstanding => {
            let gas = outstanding_deposit_gas();
            let h = setup().await;
            let token = ready(&h, "Scan Grad", "SGR");
            drive_to(&h, token, &GradStep::AddLiquidity);
            send(&h, KEEPER, lp_call("Graduate", (token,)), gas, 0);
            h.system().run_to_block(h.system().block_height() + 30);
            let l = info(&h, token);
            assert!(l.pre_add_balances.is_some() && !l.liquidity_added, "the deposit is not outstanding at {} Ggas", g(gas));
            Fx::new(h, case, token, KEEPER, "Graduate", (token,), 0)
        }
        Case::GraduateFailed | Case::UnwindFailed => {
            let h = setup().await;
            let token = failed_past_timeout(&h);
            assert!(unwind_allowed(&info(&h, token), h.system().block_height() + 1));
            let method = if case == Case::GraduateFailed { "Graduate" } else { "Unwind" };
            Fx::new(h, case, token, BUYER2, method, (token,), 0)
        }
        Case::ReconcileBuy | Case::ReconcileSell => {
            let sell = case == Case::ReconcileSell;
            let gas = stuck_trade_gas(sell);
            let h = setup().await;
            let token = launch_token(&h, CREATOR, "Stuck Probe", "SKP", 0);
            buy(&h, token, BUYER, vara(100));
            let held = tok(&h, token, actor(BUYER));
            if sell {
                send(&h, BUYER, lp_call("Sell", (token, held / 2, 0u128, u32::MAX)), gas, 0);
            } else {
                send(&h, BUYER2, lp_call("Buy", (token, U256::zero(), u32::MAX)), gas, vara(10));
            }
            h.system().run_to_block(h.system().block_height() + 5);
            assert!(info(&h, token).busy.is_some_and(|b| b.stuck), "no stuck trade at {} Ggas", g(gas));
            Fx::new(h, case, token, KEEPER, "Reconcile", (token,), 0)
        }
        Case::UnwindDeadline => {
            let h = setup_with(|c| c.graduation.listing_deadline_blocks = SHORT_DEADLINE).await;
            let token = ready(&h, "Late Listing", "LTL");
            drive_to(&h, token, &GradStep::ApproveToken);
            let l = info(&h, token);
            h.system().run_to_block(l.ready_at + l.listing_deadline_blocks);
            let l = info(&h, token);
            assert!(l.state == LaunchState::Graduating && l.failed_since.is_none() && unwind_allowed(&l, h.system().block_height() + 1));
            Fx::new(h, case, token, BUYER2, "Unwind", (token,), 0)
        }
        Case::UnwindStuck => {
            let (h, token) = stuck_fixture().await;
            let l = info(&h, token);
            h.system().run_to_block(l.failed_since.unwrap() + l.stuck_timeout_blocks);
            assert!(l.state == LaunchState::Stuck && l.pool_written_off > 0 && unwind_allowed(&l, h.system().block_height() + 1));
            Fx::new(h, case, token, BUYER2, "Unwind", (token,), 0)
        }
        Case::Reclaim => {
            let (h, token) = stuck_fixture().await;
            let l = info(&h, token);
            h.rivrdex_refund_pool(l.pair, l.pool_written_off);
            let mut fx = Fx::new(h, case, token, BUYER2, "Reclaim", (token,), 0);
            fx.claim = l.pool_written_off;
            fx
        }
        Case::ClaimReclaimed => {
            let (h, token) = stuck_fixture().await;
            let l = info(&h, token);
            h.system().run_to_block(l.failed_since.unwrap() + l.stuck_timeout_blocks);
            ok(exec::<Result<(), LaunchpadError>>(&h, BUYER2, "Unwind", (token,), 0)).expect("unwind");
            let held = tok(&h, token, actor(BUYER));
            sell_now(&h, token, BUYER, held / 2).expect("redeem half");
            h.rivrdex_refund_pool(l.pair, l.pool_written_off);
            let booked = ok(exec::<Result<u128, LaunchpadError>>(&h, BUYER2, "Reclaim", (token,), 0)).expect("reclaim");
            assert_eq!(booked, l.pool_written_off);
            let owed: u128 = lp(&h, "ReclaimedOwed", (token, actor(BUYER)));
            assert!(owed >= ED);
            let mut fx = Fx::new(h, case, token, BUYER, "ClaimReclaimed", (token,), 0);
            fx.claim = owed;
            fx
        }
        Case::ClaimPayout => {
            let h = setup().await;
            fresh(&h);
            let token = launch_token(&h, CREATOR, "Scan Payout", "SPO", 0);
            buy(&h, token, BUYER, vara(100));
            dust_round_trip(&h, token, DUSTY);
            dust_round_trip(&h, token, DUSTY);
            let parked: u128 = lp(&h, "PendingPayout", (token, actor(DUSTY)));
            assert!(parked >= ED);
            let mut fx = Fx::new(h, case, token, DUSTY, "ClaimPayout", (token,), 0);
            fx.claim = parked;
            fx
        }
        Case::ClaimAllPayouts => {
            let h = setup().await;
            fresh(&h);
            let a = launch_token(&h, CREATOR, "Scan Payout", "SPO", 0);
            let b = launch_token(&h, CREATOR, "Scan Second", "SSE", 0);
            let mut parked = 0;
            for t in [a, b] {
                buy(&h, t, BUYER, vara(100));
                dust_round_trip(&h, t, DUSTY);
                let p: u128 = lp(&h, "PendingPayout", (t, actor(DUSTY)));
                assert!(p > 0 && p < ED);
                parked += p;
            }
            assert!(parked >= ED);
            let mut fx = Fx::new(h, case, a, DUSTY, "ClaimAllPayouts", (), 0);
            fx.claim = parked;
            fx
        }
        Case::ClaimCreatorFees | Case::ClaimProtocolFees => {
            let h = setup().await;
            let token = launch_token(&h, CREATOR, "Scan Fees", "SFE", 0);
            buy(&h, token, BUYER, vara(400));
            let l = info(&h, token);
            let (from, method, claim) = if case == Case::ClaimCreatorFees {
                (CREATOR, "ClaimCreatorFees", l.creator_fees)
            } else {
                (KEEPER, "ClaimProtocolFees", l.protocol_fees)
            };
            assert!(claim >= ED);
            let mut fx = Fx::new(h, case, token, from, method, (token,), 0);
            fx.claim = claim;
            fx
        }
        Case::BurnDeferredLp => {
            let h = setup().await;
            let token = ready(&h, "Scan Burn", "SBN");
            drive_to(&h, token, &GradStep::BurnLp);
            let pair = info(&h, token).pair;
            h.set_lp_paused(pair, true);
            for _ in 0..20 {
                if info(&h, token).state == LaunchState::Graduated {
                    break;
                }
                grad(&h, token).expect("graduate with the LP paused");
            }
            h.set_lp_paused(pair, false);
            let l = info(&h, token);
            assert!(l.state == LaunchState::Graduated && l.lp_burn_deferred, "{:?} deferred {}", l.state, l.lp_burn_deferred);
            Fx::new(h, case, token, BUYER2, "BurnDeferredLp", (token,), 0)
        }
        Case::QueueChange | Case::QueueNomination => {
            let h = setup().await;
            let change = if case == Case::QueueChange { AdminChange::LaunchFee(vara(5)) } else { AdminChange::Admin(actor(BUYER2)) };
            Fx::new(h, case, ActorId::zero(), ADMIN, "QueueChange", (change,), 0)
        }
        Case::ApplyChange | Case::ApplyNomination | Case::CancelChange => {
            let h = setup().await;
            let change = if case == Case::ApplyNomination { AdminChange::Admin(actor(BUYER2)) } else { AdminChange::LaunchFee(vara(5)) };
            let id: u64 = exec(&h, ADMIN, "QueueChange", (change,), 0).expect("queue");
            if case != Case::CancelChange {
                h.system().run_to_block(h.system().block_height() + ADMIN_DELAY);
            }
            let method = if case == Case::CancelChange { "CancelChange" } else { "ApplyChange" };
            let mut fx = Fx::new(h, case, ActorId::zero(), ADMIN, method, (id,), 0);
            fx.change_id = id;
            fx
        }
        Case::SetPausedBuys => {
            let h = setup().await;
            let token = launch_token(&h, CREATOR, "Scan Pause", "SPA", 0);
            Fx::new(h, case, token, ADMIN, "SetPausedBuys", (true,), 0)
        }
        Case::AcceptAdmin | Case::ClearAdminNomination => {
            let h = setup_full(|_| {}, Some(actor(BUYER2))).await;
            if case == Case::AcceptAdmin {
                Fx::new(h, case, ActorId::zero(), BUYER2, "AcceptAdmin", (), 0)
            } else {
                Fx::new(h, case, ActorId::zero(), ADMIN, "ClearAdminNomination", (), 0)
            }
        }
        Case::TopUpReserve => {
            let h = setup().await;
            Fx::new(h, case, ActorId::zero(), ADMIN, "TopUpReserve", (), vara(10))
        }
    }
}

// =============================================================================== the world

#[derive(Clone, Debug, PartialEq)]
struct PairView {
    own_lp: U256,
    dead_lp: U256,
    wvara: U256,
    reserves: (U256, U256),
}

#[derive(Clone, Debug, PartialEq)]
struct World {
    balance: u128,
    liabilities: u128,
    launches: Vec<Launch>,
    /// (account, launch, parked)
    parked: Vec<(u64, ActorId, u128)>,
    /// The launchpad's wVARA.
    wvara: U256,
    /// Per launch: the launchpad's curve tokens, the known holders' curve tokens, its pair.
    held: Vec<(U256, U256, Option<PairView>)>,
    programs: usize,
    admin: ActorId,
    pending_admin: Option<ActorId>,
    paused: bool,
    terms: u32,
    queued: Vec<u64>,
    launch_fee: u128,
    treasury: u128,
    /// VARA of trades in flight that is in the balance but not yet booked: a buy's fee (booked when
    /// it commits), a sell's proceeds (taken off the escrow when it starts, paid when it commits).
    unbooked: u128,
}

impl World {
    fn read(fx: &Fx) -> World {
        let h = &fx.h;
        let ids: Vec<ActorId> = lp(h, "Launches", ());
        let launches: Vec<Launch> = ids.iter().map(|t| info(h, *t)).collect();
        let mut parked = Vec::new();
        for &a in &fx.accounts {
            for (t, amount) in lp::<Vec<(ActorId, u128)>>(h, "PayoutsOf", (actor(a),)) {
                parked.push((a, t, amount));
            }
        }
        let held = launches
            .iter()
            .map(|l| {
                let own = tok(h, l.token, h.launchpad_id);
                let holders = fx.holders.iter().fold(U256::zero(), |s, &a| s + tok(h, l.token, actor(a)));
                let pair = (!l.pair.is_zero()).then(|| PairView {
                    own_lp: tok(h, l.pair, h.launchpad_id),
                    dead_lp: tok(h, l.pair, ActorId::from(LP_DEAD)),
                    wvara: tok(h, h.wvara, l.pair),
                    reserves: reserves(h, l.pair),
                });
                (own, holders, pair)
            })
            .collect();
        let config: Config = lp(h, "Config", ());
        let unbooked = launches
            .iter()
            .filter_map(|l| l.busy.as_ref())
            .map(|p| if p.side == Side::Buy { p.vara_gross - p.vara_net } else { p.vara_gross })
            .sum();
        World {
            balance: h.program_balance(),
            liabilities: lp(h, "TotalLiabilities", ()),
            launches,
            parked,
            wvara: tok(h, h.wvara, h.launchpad_id),
            held,
            programs: h.system().programs().len(),
            admin: lp(h, "Admin", ()),
            pending_admin: lp(h, "PendingAdmin", ()),
            paused: lp(h, "PausedBuys", ()),
            terms: lp(h, "TermsVersion", ()),
            queued: lp::<Vec<QueuedChange>>(h, "QueuedChanges", ()).iter().map(|q| q.id).collect(),
            launch_fee: config.launch_fee_vara,
            treasury: h.system().balance_of(TREASURY),
            unbooked,
        }
    }

    /// The balance nothing is owed from (trades in flight aside).
    fn free(&self) -> i128 {
        self.balance as i128 - self.liabilities as i128 - self.unbooked as i128
    }

    fn launch(&self, token: ActorId) -> Option<&Launch> {
        self.launches.iter().find(|l| l.token == token)
    }

    fn pair_of(&self, token: ActorId) -> Option<&PairView> {
        let i = self.launches.iter().position(|l| l.token == token)?;
        self.held[i].2.as_ref()
    }
}

/// Whether `Unwind` may run at `now` (a copy of `Launch::unwind_allowed`).
fn unwind_allowed(l: &Launch, now: u32) -> bool {
    let since = |wait: u32| l.failed_since.is_some_and(|at| now >= at.saturating_add(wait));
    let before_deposit = matches!(
        l.step,
        GradStep::WrapVara | GradStep::FindOrCreatePair | GradStep::ApproveToken | GradStep::ApproveWvara | GradStep::AddLiquidity
    ) && !l.liquidity_added
        && l.pre_add_balances.is_none();
    let deadline = now >= l.ready_at.saturating_add(l.listing_deadline_blocks);
    match l.state {
        LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed => {
            before_deposit && ((l.state == LaunchState::Failed && since(l.graduation_timeout_blocks)) || deadline)
        }
        LaunchState::Stuck => l.pool_written_off == 0 || since(l.stuck_timeout_blocks),
        _ => false,
    }
}

/// Whether the launch's curve tokens are all with the launchpad and the buyers (no deposit made or
/// outstanding, no trade in flight).
fn tokens_with_holders(l: &Launch) -> bool {
    l.busy.is_none()
        && match l.state {
            LaunchState::Trading | LaunchState::Ready | LaunchState::Aborted => true,
            LaunchState::Graduating | LaunchState::Failed => !l.liquidity_added && l.pre_add_balances.is_none(),
            _ => false,
        }
}

/// The invariants that must hold whatever happened.
fn check_world(fx: &Fx, w: &World, when: &str, harms: &mut Vec<String>, notes: &mut Vec<String>) {
    let now = fx.h.system().block_height() + 1;
    if w.balance < ED + w.liabilities {
        harms.push(format!("{when}: balance {} - ED is below the liabilities {}", w.balance, w.liabilities));
    }
    let owed: u128 = w.launches.iter().map(|l| l.escrow + l.creator_fees + l.protocol_fees + l.reclaimed).sum::<u128>()
        + w.parked.iter().map(|p| p.2).sum::<u128>();
    if owed.checked_sub(fx.reclaimed_paid) != Some(w.liabilities) {
        harms.push(format!(
            "{when}: books: TotalLiabilities {} but escrows, fees, reclaimed pots and parked payouts add up to {} (less {} reclaimed paid)",
            w.liabilities, owed, fx.reclaimed_paid
        ));
    }
    // wVARA: what the launches say the launchpad holds, at least; at most that plus deposits not
    // settled and pools written off (which RivrDEX may have returned).
    let books: u128 =
        w.launches.iter().filter(|l| l.wrapped && !l.liquidity_added && l.pre_add_balances.is_none()).map(|l| l.pool_vara).sum();
    let open: u128 = w.launches.iter().filter(|l| l.pre_add_balances.is_some()).map(|l| l.pool_vara).sum::<u128>()
        + w.launches.iter().map(|l| l.pool_written_off).sum::<u128>();
    if w.wvara < U256::from(books) || w.wvara > U256::from(books + open) {
        harms.push(format!("{when}: the launchpad holds {} wVARA; its launches account for {books} (+ up to {open} in motion)", w.wvara));
    }
    let supply = tokens(TOTAL_SUPPLY_TOKENS);
    for (l, (own, holders, _)) in w.launches.iter().zip(&w.held) {
        let tag = format!("{when}: launch {:?}/{:?}", l.state, l.step);
        if tokens_with_holders(l) {
            let sold = l.curve_supply - l.real_remaining;
            if *own != supply - sold || *own + *holders != supply {
                harms.push(format!("{tag}: curve tokens: launchpad {own}, holders {holders}, sold {sold}"));
            }
        }
        let curve_untouched = l.state == LaunchState::Trading || (l.state == LaunchState::Ready && !l.wrapped && !l.pair_created_by_us);
        if curve_untouched && l.busy.is_none() && U256::from(l.escrow) != l.virtual_vara - l.v0 {
            harms.push(format!("{tag}: escrow {} but the curve took in {}", l.escrow, l.virtual_vara - l.v0));
        }
        if l.lock && now < l.lock_expires_at {
            harms.push(format!("{tag}: lock held until {} (now {now})", l.lock_expires_at));
        } else if l.lock {
            notes.push(format!("{when}: the lock flag was left set; it expired at its deadline"));
        }
        if let Some(b) = &l.busy {
            if !b.stuck && now < b.expires_at {
                harms.push(format!("{tag}: trade slot held, not reconcilable before {}", b.expires_at));
            }
        }
    }
}

fn num(name: &str, a: u128, b: u128, d: &mut Vec<String>) {
    if b > a {
        d.push(format!("{name}+"));
    } else if b < a {
        d.push(format!("{name}-"));
    }
}

/// What changed in a launch, for the outcome class (the lock's deadline and owner aside).
fn launch_delta(a: &Launch, b: &Launch) -> Vec<String> {
    let mut d = Vec::new();
    if a.state != b.state {
        d.push(format!("{:?}->{:?}", a.state, b.state));
    }
    if a.step != b.step {
        d.push(format!("step->{:?}", b.step));
    }
    if a.failed_since != b.failed_since {
        d.push(format!("failed_since {:?}->{:?}", a.failed_since, b.failed_since));
    }
    if a.real_remaining != b.real_remaining {
        d.push("curve moved".into());
    }
    num("escrow", a.escrow, b.escrow, &mut d);
    num("creator_fees", a.creator_fees, b.creator_fees, &mut d);
    num("protocol_fees", a.protocol_fees, b.protocol_fees, &mut d);
    num("written_off", a.pool_written_off, b.pool_written_off, &mut d);
    num("reclaimed", a.reclaimed, b.reclaimed, &mut d);
    if a.busy != b.busy {
        d.push(
            match &b.busy {
                None => "trade settled",
                Some(p) if p.stuck => "trade stuck",
                Some(_) => "trade in flight",
            }
            .into(),
        );
    }
    if b.lock && !a.lock {
        d.push("lock left set".into());
    }
    let flag = |name: &str, x: bool, y: bool, d: &mut Vec<String>| {
        if x != y {
            d.push(format!("{name} {y}"));
        }
    };
    if a.pair != b.pair {
        d.push("pair set".into());
    }
    flag("pair fee charged", a.pair_created_by_us, b.pair_created_by_us, &mut d);
    flag("wrapped", a.wrapped, b.wrapped, &mut d);
    flag("liquidity_added", a.liquidity_added, b.liquidity_added, &mut d);
    flag("deposit outstanding", a.pre_add_balances.is_some(), b.pre_add_balances.is_some(), &mut d);
    flag("roles_renounced", a.roles_renounced, b.roles_renounced, &mut d);
    flag("lp_burn_deferred", a.lp_burn_deferred, b.lp_burn_deferred, &mut d);
    if a.lp_burned != b.lp_burned {
        d.push("lp_burned".into());
    }
    if a.fail_reason != b.fail_reason {
        d.push(format!("fail_reason '{}'", b.fail_reason));
    }
    d
}

/// What changed when `world_delta` found nothing to report: a lock taken and released, a trade
/// sequence number used.
fn quiet_change(before: &World, after: &World) -> String {
    let mut what = Vec::new();
    for (a, b) in before.launches.iter().zip(&after.launches) {
        let mut x = a.clone();
        if (a.lock_owner, a.lock_expires_at) != (b.lock_owner, b.lock_expires_at) && !b.lock {
            what.push("lock taken and released".to_string());
            x.lock_owner = b.lock_owner;
            x.lock_expires_at = b.lock_expires_at;
        }
        if a.trade_seq != b.trade_seq {
            what.push("trade seq used".to_string());
            x.trade_seq = b.trade_seq;
        }
        if x != *b {
            what.extend(fields_changed(&x, b));
        }
    }
    let mut a = before.clone();
    a.launches = after.launches.clone();
    if a != *after {
        what.push("other state".into());
    }
    what.dedup();
    if what.is_empty() { "restored".into() } else { what.join(", ") }
}

/// Names of the top-level fields whose value differs (from the pretty `Debug` output).
fn fields_changed<T: core::fmt::Debug>(a: &T, b: &T) -> Vec<String> {
    let fields = |v: &T| {
        let mut out: Vec<(String, String)> = Vec::new();
        for line in format!("{v:#?}").lines() {
            let top = line.starts_with("    ") && !line.starts_with("     ");
            match line.split_once(": ") {
                Some((name, rest)) if top => out.push((name.trim().to_string(), rest.to_string())),
                _ => {
                    if let Some(last) = out.last_mut() {
                        last.1.push_str(line);
                    }
                }
            }
        }
        out
    };
    let (fa, fb) = (fields(a), fields(b));
    fa.iter().zip(&fb).filter(|(x, y)| x != y).map(|(x, _)| format!("{} changed", x.0)).collect()
}

/// Everything that changed, compactly.
fn world_delta(before: &World, after: &World) -> Vec<String> {
    let mut d = Vec::new();
    for l in &after.launches {
        match before.launch(l.token) {
            Some(b) => d.extend(launch_delta(b, l)),
            None => d.push(format!("new launch {:?}", l.state)),
        }
    }
    for (i, l) in after.launches.iter().enumerate() {
        let Some(j) = before.launches.iter().position(|b| b.token == l.token) else { continue };
        let ((own_a, hold_a, pair_a), (own_b, hold_b, pair_b)) = (&before.held[j], &after.held[i]);
        if own_a != own_b {
            d.push(format!("launchpad tokens{}", if own_b > own_a { "+" } else { "-" }));
        }
        if hold_a != hold_b {
            d.push(format!("holders' tokens{}", if hold_b > hold_a { "+" } else { "-" }));
        }
        if let (Some(p), Some(q)) = (pair_a, pair_b) {
            if p.own_lp != q.own_lp {
                d.push(format!("launchpad LP{}", if q.own_lp > p.own_lp { "+" } else { "-" }));
            }
            if p.dead_lp != q.dead_lp {
                d.push("LP to the dead address".into());
            }
            if p.wvara != q.wvara {
                d.push(format!("pair wVARA{}", if q.wvara > p.wvara { "+" } else { "-" }));
            }
            if p.reserves != q.reserves {
                d.push("pair reserves moved".into());
            }
        }
    }
    if after.wvara != before.wvara {
        d.push(format!("launchpad wVARA{}", if after.wvara > before.wvara { "+" } else { "-" }));
    }
    if after.programs != before.programs {
        d.push(format!("programs +{}", after.programs - before.programs));
    }
    num("liabilities", before.liabilities, after.liabilities, &mut d);
    for p in &after.parked {
        let was = before.parked.iter().find(|q| q.0 == p.0 && q.1 == p.1).map_or(0, |q| q.2);
        num(&format!("parked[{}]", p.0), was, p.2, &mut d);
    }
    for q in &before.parked {
        if !after.parked.iter().any(|p| p.0 == q.0 && p.1 == q.1) {
            d.push(format!("parked[{}] claimed", q.0));
        }
    }
    if after.free() != before.free() {
        d.push(format!("free {:+}", after.free() - before.free()));
    }
    if after.admin != before.admin {
        d.push("admin changed".into());
    }
    if after.pending_admin != before.pending_admin {
        d.push(format!("nominee {:?}", after.pending_admin.map(|_| "set")));
    }
    if after.paused != before.paused {
        d.push(format!("paused {}", after.paused));
    }
    if after.terms != before.terms {
        d.push("terms+".into());
    }
    if after.queued != before.queued {
        d.push(format!("queued {}->{}", before.queued.len(), after.queued.len()));
    }
    if after.treasury != before.treasury {
        d.push("treasury paid".into());
    }
    d
}

fn err_short(e: &LaunchpadError) -> String {
    let cut = |s: &str| s.chars().take(40).collect::<String>();
    match e {
        LaunchpadError::GraduationFailed { step, reason, retryable } => {
            format!("GraduationFailed({step:?}: {reason}{})", if *retryable { "" } else { ", final" })
        }
        LaunchpadError::SpawnFailed(r) => format!("SpawnFailed({})", cut(r)),
        LaunchpadError::FirstBuySkipped(r) => format!("FirstBuySkipped({})", cut(r)),
        other => format!("{other:?}"),
    }
}

fn decoded<T: Decode>(method: &str, r: &Reply) -> Option<T> {
    if !r.ok {
        return None;
    }
    reply_value(method, &r.payload)
}

fn result_text<T>(r: Option<Result<T, LaunchpadError>>, ok: impl FnOnce(T) -> String) -> String {
    match r {
        Some(Ok(v)) => format!("Ok({})", ok(v)),
        Some(Err(e)) => format!("Err({})", err_short(&e)),
        None => "undecodable".into(),
    }
}

fn reply_summary(method: &str, rep: &Option<Reply>) -> String {
    let Some(r) = rep else { return "no reply".into() };
    if !r.ok {
        let text = r.text();
        if r.code.contains("RanOutOfGas") {
            return "out of gas".into();
        }
        if text.contains("reserve gas for system signal") {
            return "panic: no gas for the signal reservation".into();
        }
        if r.code.contains("UserspacePanic") {
            return format!("panic: {}", text.chars().take(80).collect::<String>());
        }
        return r.code.clone();
    }
    match method {
        "Graduate" => result_text(decoded::<Result<GradStep, LaunchpadError>>(method, r), |s| format!("{s:?}")),
        "Buy" | "Sell" => result_text(decoded::<Result<TradeReceipt, LaunchpadError>>(method, r), |t| {
            if t.completed_curve { "trade, sold out".into() } else { "trade".into() }
        }),
        "Launch" => result_text(decoded::<Result<ActorId, LaunchpadError>>(method, r), |_| "token".into()),
        "Reconcile" => result_text(decoded::<Result<bool, LaunchpadError>>(method, r), |c| {
            if c { "committed".into() } else { "reverted".into() }
        }),
        "Unwind" => result_text(decoded::<Result<(), LaunchpadError>>(method, r), |_| String::new()),
        "BurnDeferredLp" => result_text(decoded::<Result<U256, LaunchpadError>>(method, r), |_| "lp".into()),
        "Reclaim" | "ClaimPayout" | "ClaimAllPayouts" | "ClaimCreatorFees" | "ClaimProtocolFees" | "ClaimReclaimed" => {
            result_text(decoded::<Result<u128, LaunchpadError>>(method, r), |a| format!("{} planck", a))
        }
        _ => "Ok".into(),
    }
}

/// The amount a claim reply (or `Reclaim`) reports as paid or booked.
fn claimed(method: &str, rep: &Option<Reply>) -> Option<u128> {
    rep.as_ref().and_then(|r| decoded::<Result<u128, LaunchpadError>>(method, r)).and_then(|r| r.ok())
}

// =============================================================================== one run

#[derive(Clone, Debug)]
struct Run {
    gas: u64,
    class: String,
    /// The launchpad's code ran to an effect (the floor is the smallest gas where it does).
    ran: bool,
    /// The command did its work.
    completed: bool,
    harms: Vec<String>,
    notes: Vec<String>,
}

/// Runs blocks until the reply to `mid` and the queue are done, then past every timeout and every
/// lock or trade slot the command can have taken.
fn settle(fx: &Fx, mid: MessageId) -> Vec<BlockRunResult> {
    let system = fx.h.system();
    let start = system.block_height();
    let mut results = Vec::new();
    let mut replied = false;
    for _ in 0..30 {
        let r = system.run_next_block();
        replied |= r.log().iter().any(|l| l.reply_to() == Some(mid));
        results.push(r);
        if replied && system.queue_len() == 0 {
            break;
        }
    }
    let mut until = start + REPLY_TIMEOUT + LOCK_MARGIN_BLOCKS + 2;
    let ids: Vec<ActorId> = lp(&fx.h, "Launches", ());
    for t in ids {
        let l = info(&fx.h, t);
        if l.lock {
            until = until.max(l.lock_expires_at + 1);
        }
        if let Some(b) = &l.busy {
            until = until.max(b.expires_at + 1);
        }
    }
    if until > system.block_height() {
        results.extend(system.run_to_block(until));
    }
    results
}

async fn run_one(case: Case, gas: u64) -> Run {
    let mut fx = prepare(case).await;
    let before = World::read(&fx);
    // The scanned message runs in the next block.
    let start = fx.h.system().block_height() + 1;
    let mid = send(&fx.h, fx.from, fx.payload.clone(), gas, fx.value);
    let results = settle(&fx, mid);
    let rep = reply_in(&results, mid);
    let events = events_in(&fx.h, &results);
    if case.is_claim() || case == Case::Reclaim {
        fx.paid += claimed(fx.method, &rep).unwrap_or(0);
    }
    if case == Case::ClaimReclaimed {
        fx.reclaimed_paid = fx.paid;
    }
    let after = World::read(&fx);
    let delta = world_delta(&before, &after);
    let changed = before != after;
    let reply = reply_summary(fx.method, &rep);
    let ran = changed || rep.as_ref().is_some_and(|r| !r.refused());
    let completed = completed(&fx, &before, &rep);
    let mut ev: Vec<String> = events.iter().map(event_name).collect();
    ev.dedup();
    let class = format!(
        "{reply} | {} | events: {}",
        if delta.is_empty() { if changed { quiet_change(&before, &after) } else { "no change".to_string() } } else { delta.join(", ") },
        if ev.is_empty() { "none".into() } else { ev.join(" ") }
    );
    let (mut harms, mut notes) = (Vec::new(), Vec::new());
    check_world(&fx, &after, "after the call", &mut harms, &mut notes);
    check_call(&fx, start, &before, &after, &rep, &events, &mut harms, &mut notes);
    if let Err(e) = follow_up(&mut fx, &before, &after, &rep).await {
        harms.push(format!("dead end: {e}"));
    } else if let Some(b) = fx.bystander {
        if let Err(e) = finish(&fx.h, b, BUYER2) {
            harms.push(format!("the bystander launch is stuck: {e}"));
        }
    }
    let end = World::read(&fx);
    check_world(&fx, &end, "after the follow-up", &mut harms, &mut notes);
    check_end(&fx, &before, &after, &end, completed, &mut harms);
    Run { gas, class, ran, completed, harms, notes }
}

/// Whether the reply says the command did its work.
fn completed(fx: &Fx, before: &World, rep: &Option<Reply>) -> bool {
    let Some(r) = rep else { return false };
    if !r.ok {
        return false;
    }
    let m = fx.method;
    match m {
        "Graduate" => match decoded::<Result<GradStep, LaunchpadError>>(m, r) {
            Some(Ok(next)) => {
                let was = before.launch(fx.token).map(|l| l.step.clone());
                next == GradStep::Done || Some(next) != was
            }
            _ => false,
        },
        "Buy" | "Sell" => matches!(decoded::<Result<TradeReceipt, LaunchpadError>>(m, r), Some(Ok(_))),
        "Launch" => matches!(decoded::<Result<ActorId, LaunchpadError>>(m, r), Some(Ok(_))),
        "Reconcile" => matches!(decoded::<Result<bool, LaunchpadError>>(m, r), Some(Ok(_))),
        "Unwind" => matches!(decoded::<Result<(), LaunchpadError>>(m, r), Some(Ok(_))),
        "BurnDeferredLp" => matches!(decoded::<Result<U256, LaunchpadError>>(m, r), Some(Ok(_))),
        "Reclaim" | "ClaimPayout" | "ClaimAllPayouts" | "ClaimCreatorFees" | "ClaimProtocolFees" | "ClaimReclaimed" => {
            claimed(m, rep).is_some()
        }
        _ => true,
    }
}

/// The checks of the scanned call itself.
#[allow(clippy::too_many_arguments)]
fn check_call(
    fx: &Fx,
    start: u32,
    before: &World,
    after: &World,
    rep: &Option<Reply>,
    events: &[LaunchpadEvents],
    harms: &mut Vec<String>,
    notes: &mut Vec<String>,
) {
    let now = fx.h.system().block_height() + 1;
    let subject = if fx.token.is_zero() {
        after.launches.iter().find(|l| before.launch(l.token).is_none()).map(|l| l.token)
    } else {
        Some(fx.token)
    };
    if let Some(token) = subject {
        if let (Some(b), Some(a)) = (before.launch(token), after.launch(token)) {
            let has = |f: &dyn Fn(&LaunchpadEvents) -> bool| events.iter().any(f);
            // RCA-11: no change of state, step or clock without the event that says so.
            if a.state != b.state {
                let announced = match fx.method {
                    "Graduate" | "Unwind" => has(&|e| {
                        matches!(e, LaunchpadEvents::GraduationStateChanged { token: t, state } if *t == token && *state == a.state)
                    }),
                    _ if a.state == LaunchState::Ready => has(&|e| matches!(e, LaunchpadEvents::Ready { token: t, .. } if *t == token)),
                    _ => false,
                };
                if !announced {
                    harms.push(format!("RCA-11: state {:?} -> {:?} without its event", b.state, a.state));
                }
            }
            if a.step != b.step && !has(&|e| matches!(e, LaunchpadEvents::GraduationStep { token: t, step } if *t == token && *step == b.step)) {
                harms.push(format!("RCA-11: step {:?} -> {:?} without GraduationStep", b.step, a.step));
            }
            if a.failed_since != b.failed_since && a.failed_since.is_some() {
                let kept = after.pair_of(token).is_some_and(|p| {
                    let reserve_w = if a.wvara_is_token0 { p.reserves.0 } else { p.reserves.1 };
                    p.wvara.saturating_sub(reserve_w) >= U256::from(a.pool_vara)
                });
                if !(a.state == LaunchState::Stuck && kept) {
                    harms.push(format!(
                        "failed_since stamped ({:?} -> {:?}, state {:?}) though the pair did not keep the pool",
                        b.failed_since, a.failed_since, a.state
                    ));
                }
                if !has(&|e| matches!(e, LaunchpadEvents::GraduationFailed { token: t, .. } if *t == token)) {
                    harms.push("RCA-11: failed_since stamped without GraduationFailed".into());
                }
            }
            // RCA-06: a launch Failed past its timeout stays Failed, with its clock, and unwindable,
            // unless the call moved it on (a step completed) or unwound it.
            if b.state == LaunchState::Failed && unwind_allowed(b, start) {
                let kept = a.state == LaunchState::Failed && a.failed_since == b.failed_since && unwind_allowed(a, now);
                let moved_on = a.state == LaunchState::Graduating && a.step != b.step;
                if !(kept || moved_on || a.state == LaunchState::Aborted) {
                    harms.push(format!(
                        "RCA-06: a Failed launch past its timeout is now {:?}/{:?}, failed_since {:?}, unwindable {}",
                        a.state,
                        a.step,
                        a.failed_since,
                        unwind_allowed(a, now)
                    ));
                }
            }
            let d = launch_delta(b, a);
            if !d.is_empty() && events.is_empty() {
                notes.push(format!("changed without any event: {}", d.join(", ")));
            }
        }
    }
    // A call on one launch leaves every other launch as it was.
    for a in &after.launches {
        if Some(a.token) == subject {
            continue;
        }
        if let Some(b) = before.launch(a.token) {
            if a != b {
                harms.push(format!("another launch changed: {:?}", fields_changed(b, a)));
            }
        }
    }
    // Value: the free balance moves only by a spawned token's existential deposit, given back by
    // the fee's first part for every launch recorded (G3 N-4), or a top-up.
    let expected = match fx.case {
        Case::LaunchPlain | Case::LaunchFirstBuy => launch_free_delta(before, after),
        Case::TopUpReserve if rep.as_ref().is_some_and(|r| r.ok) => fx.value as i128,
        _ => 0,
    };
    if after.free() - before.free() != expected {
        harms.push(format!(
            "value: the free balance moved by {} planck (expected {expected}): lost or counted twice",
            after.free() - before.free()
        ));
    }
    // A trade answered with a receipt delivered exactly its tokens; an error moved none.
    if matches!(fx.case, Case::Buy | Case::BuySellOut | Case::Sell | Case::SellDust) {
        let i = before.launches.iter().position(|l| l.token == fx.token).unwrap();
        let caller_before = tok_of(before, i);
        let caller_after = tok_of(after, i);
        let receipt = rep.as_ref().and_then(|r| decoded::<Result<TradeReceipt, LaunchpadError>>(fx.method, r));
        let stuck = after.launch(fx.token).is_some_and(|l| l.busy.is_some());
        let expected = match (&receipt, fx.method) {
            (Some(Ok(t)), "Buy") => Some(caller_before + t.tokens),
            (Some(Ok(t)), _) => Some(caller_before - t.tokens),
            _ if stuck => None,
            _ => Some(caller_before),
        };
        if let Some(e) = expected {
            if caller_after != e {
                harms.push(format!("value: the trader holds {caller_after} tokens, the reply says {e}"));
            }
        }
    }
}

/// What a launch call moves the free balance by: each spawned token's existential deposit leaves
/// the reserve, and each launch recorded pays the fee's first part, up to the existential
/// deposit, back into it (G3 N-4).
fn launch_free_delta(before: &World, after: &World) -> i128 {
    let spawned = (after.programs - before.programs) as i128;
    let recorded = after.launches.len() as i128 - before.launches.len() as i128;
    -spawned * ED as i128 + recorded * before.launch_fee.min(ED) as i128
}

/// The known holders' curve tokens of launch `i` (only the trader's move in a trade).
fn tok_of(w: &World, i: usize) -> U256 {
    w.held[i].1
}

/// The checks once the follow-up ran.
fn check_end(fx: &Fx, before: &World, after: &World, end: &World, completed: bool, harms: &mut Vec<String>) {
    let expected = match fx.case {
        Case::LaunchPlain | Case::LaunchFirstBuy => launch_free_delta(before, end),
        Case::TopUpReserve if completed => fx.value as i128,
        _ => 0,
    };
    if end.free() - before.free() != expected {
        harms.push(format!("value after the follow-up: the free balance moved by {} (expected {expected})", end.free() - before.free()));
    }
    if fx.case.is_claim() || fx.case == Case::Reclaim {
        if fx.paid != fx.claim {
            harms.push(format!("value: {} paid or booked in all, {} owed exactly once", fx.paid, fx.claim));
        }
        if fx.case == Case::ClaimProtocolFees && end.treasury - before.treasury != fx.claim {
            harms.push(format!("value: the treasury received {}, the fees were {}", end.treasury - before.treasury, fx.claim));
        }
    }
    let _ = after;
}

// =============================================================================== follow-ups

fn resolve_trade(h: &Harness, token: ActorId) -> Result<(), String> {
    if info(h, token).busy.is_some() {
        ok(exec::<Result<bool, LaunchpadError>>(h, KEEPER, "Reconcile", (token,), 0)).map_err(|e| format!("Reconcile: {e}"))?;
        if info(h, token).busy.is_some() {
            return Err("Reconcile left the trade slot held".into());
        }
    }
    Ok(())
}

/// A listed launch is whole: the pool in the pair at its price, the LP burned (or deferred), every
/// role given up, transfers open, nothing left in the launchpad.
fn graduated_ok(h: &Harness, token: ActorId) -> Result<(), String> {
    let l = info(h, token);
    if l.state != LaunchState::Graduated || l.step != GradStep::Done {
        return Err(format!("not graduated: {:?}/{:?}", l.state, l.step));
    }
    let (r0, r1) = reserves(h, l.pair);
    let (w, t) = if l.wvara_is_token0 { (r0, r1) } else { (r1, r0) };
    if w != U256::from(l.pool_vara) || t != l.pool_tokens {
        return Err(format!("pair reserves ({w}, {t}) are not the pool ({}, {})", l.pool_vara, l.pool_tokens));
    }
    let own_lp = tok(h, l.pair, h.launchpad_id);
    if !l.lp_burn_deferred && (!own_lp.is_zero() || l.lp_burned.is_zero()) {
        return Err(format!("LP left in the launchpad: {own_lp}, burned {}", l.lp_burned));
    }
    for role in ["Admins", "Minters", "Burners"] {
        if !read::<Vec<ActorId>>(h, token, "Vft", role, ()).is_empty() {
            return Err(format!("{role} not empty"));
        }
    }
    if read::<bool>(h, token, "Vft", "TransfersLocked", ()) {
        return Err("transfers still locked".into());
    }
    if !tok(h, token, h.launchpad_id).is_zero() || l.escrow != 0 {
        return Err("curve tokens or escrow left in the launchpad".into());
    }
    Ok(())
}

fn graduate_done(h: &Harness, token: ActorId) -> Result<(), String> {
    let mut last = String::new();
    for _ in 0..40 {
        let l = info(h, token);
        if l.state == LaunchState::Graduated {
            return graduated_ok(h, token);
        }
        match grad(h, token) {
            Ok(step) if step == l.step => {
                // A retry (an outstanding deposit not settled yet): let the pair settle.
                h.system().run_to_block(h.system().block_height() + 120);
            }
            Ok(_) => {}
            Err(e) => last = e,
        }
    }
    let l = info(h, token);
    Err(format!("never graduated: {:?}/{:?} '{}' (last error {last})", l.state, l.step, l.fail_reason))
}

/// `who` sells everything it holds of an aborted launch; as the only holder it takes the escrow.
fn redeem_all(h: &Harness, token: ActorId, who: u64) -> Result<(), String> {
    let held = tok(h, token, actor(who));
    if held.is_zero() {
        return Ok(());
    }
    let l = info(h, token);
    let sold_all = l.curve_supply - l.real_remaining == held;
    sell_now(h, token, who, held).map_err(|e| format!("redeem: {e}"))?;
    if sold_all && info(h, token).escrow != 0 {
        return Err(format!("the only holder redeemed everything and {} is left in the escrow", info(h, token).escrow));
    }
    Ok(())
}

/// The first block at which `Unwind` may run (`None` if it never may in this state).
fn unwind_at(l: &Launch) -> Option<u32> {
    let mut at = vec![l.ready_at.saturating_add(l.listing_deadline_blocks)];
    if let Some(since) = l.failed_since {
        at.push(since.saturating_add(l.graduation_timeout_blocks));
        at.push(since.saturating_add(l.stuck_timeout_blocks));
    }
    at.sort();
    at.into_iter().find(|&b| unwind_allowed(l, b))
}

fn unwind_and_redeem(h: &Harness, token: ActorId, holder: u64) -> Result<(), String> {
    let l = info(h, token);
    let now = h.system().block_height() + 1;
    if l.state != LaunchState::Aborted && !unwind_allowed(&l, now) {
        match unwind_at(&l) {
            Some(at) if at > now => {
                h.system().run_to_block(at);
            }
            _ => return Err(format!("never unwindable: {:?}/{:?}", l.state, l.step)),
        }
    }
    if info(h, token).state != LaunchState::Aborted {
        ok(exec::<Result<(), LaunchpadError>>(h, BUYER2, "Unwind", (token,), 0)).map_err(|e| format!("Unwind: {e}"))?;
    }
    if info(h, token).state != LaunchState::Aborted {
        return Err("Unwind did not abort the launch".into());
    }
    redeem_all(h, token, holder)
}

/// Takes a launch waiting in the graduation to its end: listed, or unwound and redeemed by
/// `holder` when it may no longer list.
fn finish(h: &Harness, token: ActorId, holder: u64) -> Result<(), String> {
    let l = info(h, token);
    if l.state == LaunchState::Aborted || unwind_allowed(&l, h.system().block_height() + 1) {
        unwind_and_redeem(h, token, holder)
    } else {
        graduate_done(h, token)
    }
}

fn claim_again(fx: &mut Fx) -> Result<(), String> {
    let r = exec_payload(&fx.h, fx.from, fx.payload.clone(), 0)?;
    let reply = Some(r);
    match claimed(fx.method, &reply) {
        Some(a) => {
            fx.paid += a;
            if fx.case == Case::ClaimReclaimed {
                fx.reclaimed_paid = fx.paid;
            }
            Ok(())
        }
        None => {
            let text = reply_summary(fx.method, &reply);
            if fx.paid > 0 && (text.contains("NothingToClaim") || text.contains("NotReclaimable")) {
                Ok(())
            } else {
                Err(format!("{} again: {text}", fx.method))
            }
        }
    }
}

async fn follow_up(fx: &mut Fx, before: &World, after: &World, _rep: &Option<Reply>) -> Result<(), String> {
    let h = &fx.h;
    let token = fx.token;
    match fx.case {
        Case::LaunchPlain | Case::LaunchFirstBuy => {
            let new = after.launches.iter().find(|l| before.launch(l.token).is_none()).map(|l| l.token);
            let t = match new {
                Some(t) => t,
                None => {
                    let parked: u128 = lp(h, "PendingPayout", (ActorId::zero(), actor(CREATOR)));
                    if parked > 0 {
                        let got = ok(exec::<Result<u128, LaunchpadError>>(h, CREATOR, "ClaimPayout", (ActorId::zero(),), 0))?;
                        if got != parked {
                            return Err(format!("the refund paid {got} of {parked}"));
                        }
                    }
                    let r = exec_payload(h, CREATOR, fx.payload.clone(), fx.value)?;
                    let summary = reply_summary("Launch", &Some(r.clone()));
                    decoded::<Result<ActorId, LaunchpadError>>("Launch", &r)
                        .and_then(|x| x.ok())
                        .ok_or(format!("launching again: {summary}"))?
                }
            };
            resolve_trade(h, t)?;
            ok(exec::<Result<TradeReceipt, LaunchpadError>>(h, BUYER, "Buy", (t, U256::zero(), u32::MAX), vara(10)))
                .map_err(|e| format!("buy after the launch: {e}"))?;
            let l = info(h, t);
            if tok(h, t, actor(CREATOR)) != l.creator_bought {
                return Err(format!("the creator holds {} tokens, its curve record {}", tok(h, t, actor(CREATOR)), l.creator_bought));
            }
            Ok(())
        }
        Case::Buy | Case::BuySellOut | Case::Sell | Case::SellDust | Case::ReconcileBuy | Case::ReconcileSell => {
            resolve_trade(h, token)?;
            let l = info(h, token);
            match fx.case {
                Case::Sell | Case::ReconcileSell => {
                    let held = tok(h, token, actor(BUYER));
                    sell_now(h, token, BUYER, held / 4).map(|_| ())
                }
                Case::SellDust => {
                    let held = tok(h, token, actor(DUSTY));
                    if !held.is_zero() {
                        sell_now(h, token, DUSTY, held)?;
                    }
                    let parked: u128 = lp(h, "PendingPayout", (token, actor(DUSTY)));
                    if parked == 0 || !tok(h, token, actor(DUSTY)).is_zero() {
                        return Err(format!("the dust exit is not parked: {parked}"));
                    }
                    Ok(())
                }
                _ if l.state == LaunchState::Ready => grad(h, token).map(|_| ()),
                _ => {
                    let value = if fx.case == Case::BuySellOut { vara(200) } else { vara(10) };
                    ok(exec::<Result<TradeReceipt, LaunchpadError>>(h, BUYER2, "Buy", (token, U256::zero(), u32::MAX), value)).map(|_| ())?;
                    if fx.case == Case::BuySellOut && info(h, token).state != LaunchState::Ready {
                        return Err("the sell-out buy did not complete the curve".into());
                    }
                    Ok(())
                }
            }
        }
        Case::Graduate(_) | Case::GraduateOutstanding => graduate_done(h, token),
        Case::GraduateFailed => {
            let l = info(h, token);
            if l.state == LaunchState::Failed && unwind_allowed(&l, h.system().block_height() + 1) {
                unwind_and_redeem(h, token, BUYER)
            } else {
                graduate_done(h, token)
            }
        }
        Case::UnwindFailed | Case::UnwindDeadline | Case::UnwindStuck => unwind_and_redeem(h, token, BUYER),
        Case::Reclaim => {
            let r = exec_payload(h, BUYER2, fx.payload.clone(), 0)?;
            let reply = Some(r);
            match claimed("Reclaim", &reply) {
                Some(a) => fx.paid += a,
                None if fx.paid > 0 => {}
                None => return Err(format!("Reclaim again: {}", reply_summary("Reclaim", &reply))),
            }
            unwind_and_redeem(&fx.h, token, BUYER)
        }
        Case::ClaimPayout | Case::ClaimAllPayouts | Case::ClaimCreatorFees | Case::ClaimProtocolFees | Case::ClaimReclaimed => {
            claim_again(fx)
        }
        Case::BurnDeferredLp => {
            if info(h, token).lp_burn_deferred {
                ok(exec::<Result<U256, LaunchpadError>>(h, BUYER2, "BurnDeferredLp", (token,), 0))?;
            }
            let l = info(h, token);
            if l.lp_burn_deferred {
                return Err("the burn is still deferred".into());
            }
            graduated_ok(h, token)
        }
        Case::QueueChange | Case::QueueNomination => {
            if after.queued.len() == before.queued.len() {
                exec_payload(h, ADMIN, fx.payload.clone(), 0).and_then(|r| if r.ok { Ok(()) } else { Err(r.text()) })?;
            }
            let queued: Vec<QueuedChange> = lp(h, "QueuedChanges", ());
            if queued.len() != before.queued.len() + 1 {
                return Err(format!("{} changes queued, {} expected", queued.len(), before.queued.len() + 1));
            }
            exec::<()>(h, ADMIN, "CancelChange", (queued[0].id,), 0)
        }
        Case::ApplyChange | Case::ApplyNomination => {
            if after.queued.contains(&fx.change_id) {
                exec::<()>(h, ADMIN, "ApplyChange", (fx.change_id,), 0)?;
            }
            let w = World::read(fx);
            if !w.queued.is_empty() {
                return Err("the change is still queued".into());
            }
            if fx.case == Case::ApplyChange {
                if w.launch_fee != vara(5) || w.terms != before.terms + 1 {
                    return Err(format!("launch fee {}, terms {}", w.launch_fee, w.terms));
                }
                Ok(())
            } else {
                if w.pending_admin != Some(actor(BUYER2)) {
                    return Err("no nominee".into());
                }
                exec::<()>(&fx.h, BUYER2, "AcceptAdmin", (), 0)?;
                if lp::<ActorId>(&fx.h, "Admin", ()) != actor(BUYER2) {
                    return Err("the nominee did not take over".into());
                }
                Ok(())
            }
        }
        Case::CancelChange => {
            if after.queued.contains(&fx.change_id) {
                exec::<()>(h, ADMIN, "CancelChange", (fx.change_id,), 0)?;
            }
            if !lp::<Vec<QueuedChange>>(h, "QueuedChanges", ()).is_empty() {
                return Err("the change is still queued".into());
            }
            Ok(())
        }
        Case::SetPausedBuys => {
            if !after.paused {
                exec::<()>(h, ADMIN, "SetPausedBuys", (true,), 0)?;
            }
            let refused = exec::<Result<TradeReceipt, LaunchpadError>>(h, BUYER, "Buy", (token, U256::zero(), u32::MAX), vara(10));
            if !refused.as_ref().is_err_and(|e| e.contains("BuysPaused")) {
                return Err(format!("a buy while paused: {refused:?}"));
            }
            exec::<()>(h, ADMIN, "SetPausedBuys", (false,), 0)?;
            ok(exec::<Result<TradeReceipt, LaunchpadError>>(h, BUYER, "Buy", (token, U256::zero(), u32::MAX), vara(10))).map(|_| ())
        }
        Case::AcceptAdmin => {
            if after.admin != actor(BUYER2) {
                exec::<()>(h, BUYER2, "AcceptAdmin", (), 0)?;
            }
            let w = World::read(fx);
            if w.admin != actor(BUYER2) || w.pending_admin.is_some() {
                return Err("the nominee is not the admin".into());
            }
            Ok(())
        }
        Case::ClearAdminNomination => {
            if after.pending_admin.is_some() {
                exec::<()>(h, ADMIN, "ClearAdminNomination", (), 0)?;
            }
            if lp::<Option<ActorId>>(h, "PendingAdmin", ()).is_some() {
                return Err("the nomination is still pending".into());
            }
            Ok(())
        }
        Case::TopUpReserve => Ok(()),
    }
}

// =============================================================================== the scan

fn panic_text(e: Box<dyn std::any::Any + Send>) -> String {
    e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()
}

fn run_guarded(case: Case, gas: u64) -> Run {
    let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
    match std::panic::catch_unwind(AssertUnwindSafe(|| rt.block_on(run_one(case, gas)))) {
        Ok(r) => r,
        Err(e) => Run {
            gas,
            class: "harness panic".into(),
            ran: true,
            completed: false,
            harms: vec![format!("harness panic: {}", panic_text(e))],
            notes: vec![],
        },
    }
}

/// Runs `case` at every gas value in `gases`, on the worker threads.
fn run_many(case: Case, gases: &[u64]) -> Vec<Run> {
    let n = workers().min(gases.len()).max(1);
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..n)
            .map(|w| {
                let mine: Vec<u64> = gases.iter().copied().skip(w).step_by(n).collect();
                std::thread::Builder::new()
                    .stack_size(64 << 20)
                    .spawn_scoped(s, move || mine.into_iter().map(|gas| run_guarded(case, gas)).collect::<Vec<Run>>())
                    .unwrap()
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    })
}

struct Scan {
    case: Case,
    floor: u64,
    fine_end: u64,
    runs: Vec<Run>,
    secs: f64,
}

fn scan(case: Case) -> Scan {
    quiet();
    let started = Instant::now();
    let full = full_mode();
    let tol = if full { GIGA / 100 } else { GIGA / 20 };
    let mut runs: Vec<Run> = Vec::new();
    // The floor: the smallest gas at which the launchpad's code runs to an effect.
    let (mut lo, mut hi) = (0u64, GIGA);
    loop {
        let r = run_many(case, &[hi]).remove(0);
        let ran = r.ran;
        runs.push(r);
        if ran {
            break;
        }
        lo = hi;
        hi *= 2;
        assert!(hi <= TOP, "{}: never runs below 250 Ggas", case.name());
    }
    while hi - lo > tol {
        let mid = lo + (hi - lo) / 2;
        let r = run_many(case, &[mid]).remove(0);
        if r.ran {
            hi = mid;
        } else {
            lo = mid;
        }
        runs.push(r);
    }
    let floor = hi;
    // Below the floor nothing may change either.
    let below: Vec<u64> = [0, floor / 2, floor.saturating_sub(GIGA / 2), floor.saturating_sub(tol)]
        .into_iter()
        .filter(|&x| x < floor && !runs.iter().any(|r| r.gas == x))
        .collect();
    runs.extend(run_many(case, &below));
    let fine_end;
    if full {
        let mut next = floor;
        loop {
            let batch: Vec<u64> = (0..40).map(|i| next + i * FINE).filter(|&x| x <= TOP).collect();
            if batch.is_empty() {
                break;
            }
            next = batch[batch.len() - 1] + FINE;
            runs.extend(run_many(case, &batch));
            let tail: Vec<&Run> = {
                let mut fine: Vec<&Run> = runs.iter().filter(|r| r.gas >= floor && r.gas < next && (r.gas - floor) % FINE == 0).collect();
                fine.sort_by_key(|r| r.gas);
                fine.into_iter().rev().take((SETTLED / FINE) as usize).collect()
            };
            if tail.len() == (SETTLED / FINE) as usize && tail.iter().all(|r| r.completed && r.class == tail[0].class) {
                break;
            }
        }
        fine_end = next.min(TOP);
        let coarse: Vec<u64> = (0..).map(|i| fine_end + i * COARSE).take_while(|&x| x < TOP).chain([TOP]).collect();
        runs.extend(run_many(case, &coarse));
        // Every change of outcome between two scanned values, bisected.
        loop {
            runs.sort_by_key(|r| r.gas);
            runs.dedup_by_key(|r| r.gas);
            let probes: Vec<u64> = runs
                .windows(2)
                .filter(|w| w[0].class != w[1].class && w[1].gas - w[0].gas > tol)
                .map(|w| w[0].gas + (w[1].gas - w[0].gas) / 2)
                .collect();
            if probes.is_empty() {
                break;
            }
            runs.extend(run_many(case, &probes));
        }
    } else {
        fine_end = floor + 2 * GIGA;
        let mut grid = vec![floor + GIGA / 2, floor + GIGA, floor + 2 * GIGA];
        grid.extend((1..=25).map(|k| k * 10 * GIGA).filter(|&x| x > fine_end));
        runs.extend(run_many(case, &grid));
    }
    runs.sort_by_key(|r| r.gas);
    runs.dedup_by_key(|r| r.gas);
    Scan { case, floor, fine_end, runs, secs: started.elapsed().as_secs_f64() }
}

/// Merges `(gas, text)` items into "text at lo..hi (n values)" lines.
fn grouped(items: impl Iterator<Item = (u64, String)>) -> Vec<String> {
    let mut by: BTreeMap<String, (u64, u64, usize)> = BTreeMap::new();
    for (gas, text) in items {
        let e = by.entry(text).or_insert((gas, gas, 0));
        e.0 = e.0.min(gas);
        e.1 = e.1.max(gas);
        e.2 += 1;
    }
    by.into_iter().map(|(t, (lo, hi, n))| format!("{t}  [{}..{} Ggas, {n} values]", g(lo), g(hi))).collect()
}

fn report(s: &Scan) -> String {
    let mode = if full_mode() { "full" } else { "reduced" };
    let wasm = if mainnet_wasm() { "mainnet wasm" } else { "source wasm" };
    let steps = if full_mode() {
        format!("fine {} Ggas from the floor to {} Ggas, coarse {} Ggas to {} Ggas, changes bisected to 0.01 Ggas", g(FINE), g(s.fine_end), g(COARSE), g(TOP))
    } else {
        format!("floor to 0.05 Ggas, floor + 0.5/1/2 Ggas, then every 10 Ggas to {} Ggas", g(TOP))
    };
    let harms: Vec<(u64, String)> = s.runs.iter().flat_map(|r| r.harms.iter().map(move |h| (r.gas, h.clone()))).collect();
    let mut out = String::new();
    let _ = writeln!(
        out,
        "G2 SCAN {} [{mode}, {wasm}]: floor {} Ggas; {steps}; {} runs in {:.0} s; {} harms",
        s.case.name(),
        g(s.floor),
        s.runs.len(),
        s.secs,
        harms.len()
    );
    let mut i = 0;
    while i < s.runs.len() {
        let mut j = i;
        while j + 1 < s.runs.len() && s.runs[j + 1].class == s.runs[i].class {
            j += 1;
        }
        let _ = writeln!(out, "  {:>7} .. {:>7} Ggas ({:>4}): {}", g(s.runs[i].gas), g(s.runs[j].gas), j - i + 1, s.runs[i].class);
        i = j + 1;
    }
    let below: Vec<String> = s.runs.iter().filter(|r| r.gas < s.floor && r.ran).map(|r| g(r.gas)).collect();
    if !below.is_empty() {
        let _ = writeln!(out, "  note: the code ran to an effect below the floor found by bisection, at {} Ggas", below.join(", "));
    }
    for n in grouped(s.runs.iter().flat_map(|r| r.notes.iter().map(move |n| (r.gas, n.clone())))) {
        let _ = writeln!(out, "  note: {n}");
    }
    for h in grouped(harms.into_iter()) {
        let _ = writeln!(out, "  HARM: {h}");
    }
    out
}

fn scan_and_assert(case: Case) {
    let s = scan(case);
    let text = report(&s);
    println!("{text}");
    let harms: usize = s.runs.iter().map(|r| r.harms.len()).sum();
    assert_eq!(harms, 0, "{}", text);
}

use std::fmt::Write as _;

/// The scan's checks are not vacuous: each one reports a harm planted in a real state (a `Failed`
/// launch past its timeout, next to a wrapped bystander launch).
#[test]
fn g2_scan_detectors_fire() {
    quiet();
    on_fresh_thread(|rt| {
        rt.block_on(async {
            let fx = prepare(Case::GraduateFailed).await;
            let (a, b) = (fx.token, fx.bystander.unwrap());
            let before = World::read(&fx);
            let start = fx.h.system().block_height() + 1;
            let ia = before.launches.iter().position(|l| l.token == a).unwrap();
            let ib = before.launches.iter().position(|l| l.token == b).unwrap();
            let harms_of = |after: &World| {
                let (mut harms, mut notes) = (Vec::new(), Vec::new());
                check_world(&fx, after, "planted", &mut harms, &mut notes);
                check_call(&fx, start, &before, after, &None, &[], &mut harms, &mut notes);
                harms.join("\n")
            };
            let clean = harms_of(&before);
            assert!(clean.is_empty(), "harms in an untouched state: {clean}");
            type Plant = Box<dyn Fn(&mut World)>;
            let planted: [(&str, Plant); 9] = [
                ("RCA-06", Box::new(move |w: &mut World| w.launches[ia].state = LaunchState::Graduating)),
                ("RCA-11: state", Box::new(move |w: &mut World| w.launches[ia].state = LaunchState::Graduating)),
                ("RCA-06", Box::new(move |w: &mut World| w.launches[ia].failed_since = Some(start))),
                ("failed_since stamped", Box::new(move |w: &mut World| w.launches[ia].failed_since = Some(start))),
                ("books", Box::new(|w: &mut World| w.liabilities += 1)),
                ("below the liabilities", Box::new(|w: &mut World| w.balance = w.liabilities)),
                ("wVARA", Box::new(|w: &mut World| w.wvara -= U256::one())),
                ("another launch changed", Box::new(move |w: &mut World| w.launches[ib].step = GradStep::AddLiquidity)),
                ("curve tokens", Box::new(move |w: &mut World| w.held[ib].1 += U256::one())),
            ];
            for (what, plant) in planted {
                let mut after = before.clone();
                plant(&mut after);
                let harms = harms_of(&after);
                assert!(harms.contains(what), "planted '{what}', reported: {harms}");
            }
            // Value: the free balance moving with nothing to explain it.
            let mut after = before.clone();
            after.balance += 1;
            assert!(harms_of(&after).contains("value"));
        })
    });
}

macro_rules! scans {
    ($($(#[$m:meta])* $name:ident => $case:expr,)*) => {
        $(
            #[test]
            $(#[$m])*
            fn $name() {
                scan_and_assert($case)
            }
        )*
    };
}

scans! {
    g2_scan_launch => Case::LaunchPlain,
    g2_scan_launch_with_first_buy => Case::LaunchFirstBuy,
    g2_scan_buy => Case::Buy,
    g2_scan_buy_sell_out => Case::BuySellOut,
    g2_scan_sell => Case::Sell,
    g2_scan_sell_dust_full_exit => Case::SellDust,
    g2_scan_graduate_wrap_vara => Case::Graduate(0),
    g2_scan_graduate_find_or_create_pair => Case::Graduate(1),
    g2_scan_graduate_approve_token => Case::Graduate(2),
    g2_scan_graduate_approve_wvara => Case::Graduate(3),
    g2_scan_graduate_add_liquidity => Case::Graduate(4),
    g2_scan_graduate_burn_lp => Case::Graduate(5),
    g2_scan_graduate_unlock_transfers => Case::Graduate(6),
    g2_scan_graduate_revoke_minter => Case::Graduate(7),
    g2_scan_graduate_revoke_burner => Case::Graduate(8),
    g2_scan_graduate_revoke_admin => Case::Graduate(9),
    g2_scan_graduate_settle => Case::Graduate(10),
    #[ignore = "BTB-01: the wire::call deposit trap reverts a starved call, so no gas limit reaches this precondition"] g2_scan_graduate_outstanding_deposit => Case::GraduateOutstanding,
    g2_scan_graduate_failed_past_timeout => Case::GraduateFailed,
    #[ignore = "BTB-01: the wire::call deposit trap reverts a starved call, so no gas limit reaches this precondition"] g2_scan_reconcile_stuck_buy => Case::ReconcileBuy,
    #[ignore = "BTB-01: the wire::call deposit trap reverts a starved call, so no gas limit reaches this precondition"] g2_scan_reconcile_stuck_sell => Case::ReconcileSell,
    g2_scan_unwind_failed_past_timeout => Case::UnwindFailed,
    g2_scan_unwind_past_listing_deadline => Case::UnwindDeadline,
    g2_scan_unwind_stuck_past_timeout => Case::UnwindStuck,
    g2_scan_reclaim_returned_pool => Case::Reclaim,
    g2_scan_claim_payout => Case::ClaimPayout,
    g2_scan_claim_all_payouts => Case::ClaimAllPayouts,
    g2_scan_claim_creator_fees => Case::ClaimCreatorFees,
    g2_scan_claim_protocol_fees => Case::ClaimProtocolFees,
    g2_scan_claim_reclaimed => Case::ClaimReclaimed,
    g2_scan_burn_deferred_lp => Case::BurnDeferredLp,
    g2_scan_queue_change => Case::QueueChange,
    g2_scan_queue_admin_nomination => Case::QueueNomination,
    g2_scan_apply_change => Case::ApplyChange,
    g2_scan_apply_admin_nomination => Case::ApplyNomination,
    g2_scan_cancel_change => Case::CancelChange,
    g2_scan_set_paused_buys => Case::SetPausedBuys,
    g2_scan_accept_admin => Case::AcceptAdmin,
    g2_scan_clear_admin_nomination => Case::ClearAdminNomination,
    g2_scan_top_up_reserve => Case::TopUpReserve,
}
