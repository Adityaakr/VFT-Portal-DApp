//! Stream S1 of the re-check plan (contract storage and gas): the re-check's proofs of concept for
//! RCB-01, RCB-02, RCB-03, RCB-05, RCB-07, RCB-09/RCC-11 and RCC-13, inverted, and the tests the
//! plan adds for them. An inverted test keeps the name of the proof it comes from, so the
//! re-check's command lines still find it; its comment says what the proof showed and what the
//! test now requires.
//!
//! The scale runs are ignored by default; run one with
//!   cargo test --release --test recheck_s1 <name> -- --ignored --nocapture
//! and both wasm modes (`TOKENATOR_MAINNET_WASM=1`).
mod common;

use common::*;
use launchpad_app::{
    curve,
    service::{
        LAUNCH_SPARE_GAS, MAX_GRADUATION_WAIT_BLOCKS, MAX_LAUNCH_COOLDOWN_BLOCKS, MAX_MIN_FREE_BALANCE, MAX_MIN_TRADE_VARA,
        MIN_GAS_FOR_ADD_LIQUIDITY, MIN_GAS_FOR_CREATE_PAIR, MIN_GAS_FOR_TOKEN_OPS, MIN_GAS_FOR_VFT_INIT, MIN_REPLY_DEPOSIT,
    },
    wire::{decode_reply, encode_call, vft_init_payload, VftExternalLinks, VftInit},
};
use launchpad_client::{
    launchpad::Launchpad as _, AdminChange, GasConfig, GradStep, LaunchState, LaunchpadError, TradeReceipt,
};
use sails_rs::{
    client::GtestParams,
    gtest::{constants::EXISTENTIAL_DEPOSIT as ED, BlockRunResult, Program, System},
    prelude::*,
};

const GIGA: u64 = 1_000_000_000;

fn g(gas: u64) -> String {
    format!("{:.3}", gas as f64 / GIGA as f64)
}

fn admin(p: GtestParams) -> GtestParams {
    p.with_actor_id(actor(ADMIN))
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

async fn free(h: &Harness) -> i128 {
    h.program_balance() as i128 - h.liabilities().await as i128
}

/// Names and symbols no look-alike rule maps onto each other.
fn label(prefix: &str, i: u32) -> (String, String) {
    const ABC: &[u8] = b"cdfghjkpqxyz";
    let tag: String = [i / 1728, i / 144 % 12, i / 12 % 12, i % 12].iter().map(|&d| ABC[d as usize] as char).collect();
    (format!("{prefix} {tag}"), format!("{}{}", &prefix[..1].to_ascii_uppercase(), tag.to_ascii_uppercase()))
}

/// The largest metadata the rules accept (64-byte name, 16-byte symbol, 500 four-byte
/// characters of description, six 256-byte links): the token constructor's worst case.
fn big_meta(name: &str, symbol: &str) -> launchpad_client::TokenMeta {
    let mut m = meta(name, symbol);
    m.name = format!("{name} {}", "a".repeat(64 - name.len() - 1));
    m.symbol = format!("{symbol}{}", "Q".repeat(16 - symbol.len()));
    m.description = "\u{1D538}".repeat(500);
    let link = |p: &str| format!("https://{p}.example.org/{}", "x".repeat(256 - 21 - p.len()));
    m.image = link("img");
    m.website = Some(link("www"));
    m.telegram = Some(link("tg"));
    m.twitter = Some(link("tw"));
    m.discord = Some(link("dc"));
    m.tokenomics = Some(link("tk"));
    m
}

fn launch_payload(h: &Harness, m: launchpad_client::TokenMeta) -> Vec<u8> {
    encode_call("Launchpad", "Launch", (m, [0u8; 32], U256::zero(), u128::MAX, h.terms_version.get()))
}

async fn try_launch(h: &Harness, who: u64, name: &str, symbol: &str, value: u128) -> Result<ActorId, String> {
    let res = h
        .svc()
        .launch(meta(name, symbol), [0u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(who)).with_value(value))
        .await;
    match res {
        Ok(Ok(t)) => Ok(t),
        other => Err(err_text(&other)),
    }
}

fn reply_of<T: Decode>(res: &BlockRunResult, mid: MessageId, method: &str) -> Option<Result<T, LaunchpadError>> {
    let log = res.log().iter().find(|l| l.reply_to() == Some(mid))?;
    decode_reply::<Result<T, LaunchpadError>>("Launchpad", method, log.payload()).ok()
}

fn send(h: &Harness, from: u64, method: &str, args: impl Encode, gas: u64, value: u128) -> MessageId {
    let program = h.system().get_program(h.launchpad_id).unwrap();
    program.send_bytes_with_gas(from, encode_call("Launchpad", method, args), gas, value)
}

fn send_token(h: &Harness, token: ActorId, from: u64, method: &str, args: impl Encode, gas: u64) -> MessageId {
    h.system().get_program(token).unwrap().send_bytes_with_gas(from, encode_call("Vft", method, args), gas, 0)
}

async fn slot(h: &Harness, token: ActorId) -> Option<bool> {
    h.info(token).await.busy.map(|p| p.stuck)
}

async fn grad(h: &Harness, token: ActorId) -> Result<GradStep, String> {
    match h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await {
        Ok(Ok(step)) => Ok(step),
        Ok(Err(e)) => Err(format!("{e:?}")),
        Err(e) => Err(format!("trap: {}", err_text::<()>(&Err(e)))),
    }
}

async fn grad_to_done(h: &Harness, token: ActorId) {
    for _ in 0..30 {
        if grad(h, token).await == Ok(GradStep::Done) {
            return;
        }
    }
    let info = h.info(token).await;
    core::panic!("never graduated: {:?} {:?} {}", info.state, info.step, info.fail_reason);
}

async fn drive_to(h: &Harness, token: ActorId, step: GradStep) {
    for _ in 0..20 {
        let info = h.info(token).await;
        if info.step == step && info.state != LaunchState::Ready {
            return;
        }
        grad(h, token).await.unwrap_or_else(|e| core::panic!("drive_to {step:?}: {e}"));
    }
    core::panic!("never reached {step:?}");
}

/// Fails the graduation for real at `ApproveWvara` (wVARA paused), waits the timeout, unwinds.
async fn abort(h: &Harness, token: ActorId) {
    drive_to(h, token, GradStep::ApproveWvara).await;
    h.set_wvara_paused(true);
    assert!(grad(h, token).await.is_err());
    h.set_wvara_paused(false);
    let info = h.info(token).await;
    h.system().run_to_block(info.failed_since.unwrap() + info.graduation_timeout_blocks + 1);
    h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap().unwrap();
    assert_eq!(h.info(token).await.state, LaunchState::Aborted);
}

/// A config for curves that never sell out in a test: tiny trades, a huge raise.
fn endless(c: &mut launchpad_client::Config) {
    c.raise_target_vara = vara(100_000_000);
    c.graduation_fee_vara = vara(1_000_000);
    c.min_trade_vara = vara(1) / 1_000;
}

// =============================================================================== RCB-02

/// The gas of consecutive messages, in windows of 200. A table that rebuilds shows as one
/// message far above its neighbours (the hash tables cost 4.4 to 150 Ggas more at a boundary);
/// an ordered table shows as a median that grows slowly with the table's depth.
#[derive(Default)]
struct GasTrace {
    window: Vec<u64>,
    first_median: Option<u64>,
    prev_median: Option<u64>,
    last_median: u64,
    /// Largest excess of one message over the median of the window before it, and where.
    worst_excess: (u64, u32),
    /// Most gas one message burned, and which.
    max: (u64, u32),
    n: u32,
}

impl GasTrace {
    fn push(&mut self, burn: u64) {
        self.n += 1;
        if burn > self.max.0 {
            self.max = (burn, self.n);
        }
        if let Some(m) = self.prev_median {
            if burn.saturating_sub(m) > self.worst_excess.0 {
                self.worst_excess = (burn - m, self.n);
            }
        }
        self.window.push(burn);
        if self.window.len() == 200 {
            self.window.sort_unstable();
            let median = self.window[100];
            self.first_median.get_or_insert(median);
            self.prev_median = Some(median);
            self.last_median = median;
            if std::env::var("S1_TRACE").is_ok() {
                eprintln!("TRACE {:>7}: min {} median {} max {}", self.n, g(self.window[0]), g(median), g(self.window[199]));
            }
            self.window.clear();
        }
    }

    fn report(&self, what: &str) -> String {
        format!(
            "{what}: {} messages; median of the first 200 {} Ggas, of the last {} Ggas; largest excess over the window before {} Ggas (message {}); most {} Ggas (message {})",
            self.n,
            g(self.first_median.unwrap_or(0)),
            g(self.last_median),
            g(self.worst_excess.0),
            self.worst_excess.1,
            g(self.max.0),
            self.max.1
        )
    }

    /// No step of more than `step` Ggas, and the median grown by at most `growth` Ggas. The
    /// growth is bounded in Ggas, not in percent: it follows how the table's nodes fall on memory
    /// pages, which differs with the heap's history (the same sells grow 1.7 Ggas with the
    /// stand-in wVARA and RivrDEX and 2.8 Ggas with the mainnet binaries by 3 600 entries).
    fn assert_flat(&self, step: u64, growth: u64) {
        assert!(self.worst_excess.0 <= step * GIGA, "a step: message {} cost {} Ggas above its window", self.worst_excess.1, g(self.worst_excess.0));
        self.assert_median_growth(growth);
    }

    fn assert_median_growth(&self, growth: u64) {
        let first = self.first_median.expect("at least one window");
        assert!(self.last_median <= first + growth * GIGA, "the median grew from {} to {} Ggas", g(first), g(self.last_median));
    }

    /// A token call's budget keeps 1.5 times the most any one of them burned (RCG-05). Rare token
    /// calls cost more than their neighbours (2.8 Ggas more at 20 000 holders, growing slowly with
    /// the table; not a rebuild), so the rule is on the worst call, not on a step.
    fn assert_within_budget(&self, budget: u64) {
        assert!(self.max.0 * 3 / 2 <= budget, "message {} burned {} Ggas: a budget of {} Ggas keeps less than 1.5 times that", self.max.1, g(self.max.0), g(budget));
    }
}

/// What `handle_reply` burns to re-credit a bounced payout, with the payout table as large as
/// the test made it (the reply deposit floor must keep 1.5 times that, RCB-03). A fee send to a
/// program treasury bounces (a program cannot run a gasless message), and the only launchpad
/// execution after the claim is the reply handler. The claim creates the payout entry first, so
/// the handler only updates it (M-04). Launches one token: a launch's treasury is the one it was
/// created with.
async fn bounced_payout_reply_gas(h: &Harness) -> u64 {
    let system = h.system();
    let proxy = Program::from_binary_with_id(system, 4_000, test_proxy::WASM_BINARY);
    let init = proxy.send_bytes(ADMIN, Vec::<u8>::new());
    assert!(system.run_next_block().succeed.contains(&init));
    h.admin_change(AdminChange::Treasury(proxy.id())).await;
    let token = h.launch("Bounced Fees", "BNF").await;
    let buyer = 40_000_100u64;
    system.mint_to(buyer, vara(1_000));
    h.buy(token, buyer, vara(400)).await;
    let fees = h.info(token).await.protocol_fees;
    assert!(fees >= ED);
    let program = system.get_program(h.launchpad_id).unwrap();
    let claim = program.send_bytes_with_gas(KEEPER, encode_call("Launchpad", "ClaimProtocolFees", (token,)), 100 * GIGA, 0);
    let mut results = vec![system.run_next_block()];
    assert!(results[0].succeed.contains(&claim), "the claim failed");
    results.extend(system.run_to_block(system.block_height() + 3));
    let reply = results.iter().flat_map(|r| r.gas_burned.iter()).filter(|(id, _)| **id != claim).map(|(_, g)| *g).max().unwrap_or(0);
    assert_eq!(h.svc().pending_payout(token, proxy.id()).await.unwrap(), fees, "the bounced send is owed again");
    reply
}

/// One fresh account buys `gross` of `token` and sells everything it got: a full exit, parked
/// when it is below the existential deposit. Returns the sell's receipt and the gas the
/// seller's message burned (both executions).
fn dust_round_trip(h: &Harness, token: ActorId, who: u64, gross: u128) -> (TradeReceipt, u64) {
    let system = h.system();
    system.mint_to(who, vara(200));
    send(h, who, "Buy", (token, U256::zero(), u32::MAX), 100 * GIGA, gross);
    system.run_next_block();
    let held = vft_balance(system, token, actor(who));
    assert!(!held.is_zero(), "dust buy {who} delivered nothing");
    send_token(h, token, who, "Approve", (h.launchpad_id, held), 100 * GIGA);
    let mid = send(h, who, "Sell", (token, held, 0u128, u32::MAX), 700 * GIGA, 0);
    let res = system.run_next_block();
    let receipt = match reply_of::<TradeReceipt>(&res, mid, "Sell") {
        Some(Ok(r)) => r,
        other => core::panic!("dust sell of {who} failed: {other:?} (succeeded {})", res.succeed.contains(&mid)),
    };
    (receipt, res.gas_burned.get(&mid).copied().unwrap_or(0))
}

/// Sends `Sell` with rising gas limits until the message gets past its first execution (the
/// token transfer is sent). Returns (gas limit, whether the whole sell succeeded and paid).
/// A sell too short of gas to wait for the transfer's reply either traps or, since the re-check's
/// RCA-06 change (`CallError::Unwaited`), ends with `TradeStuck`; both leave the trade stuck.
fn starve_sell(h: &Harness, token: ActorId, who: u64, amount: U256, from_ggas: u64) -> (u64, bool) {
    let system = h.system();
    let before = vft_balance(system, token, actor(who));
    let mut gas = from_ggas * GIGA;
    loop {
        let mid = send(h, who, "Sell", (token, amount, 0u128, u32::MAX), gas, 0);
        let res = system.run_next_block();
        if vft_balance(system, token, actor(who)) < before {
            return (gas, matches!(reply_of::<TradeReceipt>(&res, mid, "Sell"), Some(Ok(_))));
        }
        gas += GIGA / 2;
        assert!(gas < 200 * GIGA, "no gas limit up to 200 Ggas gets a sell past its first execution");
    }
}

/// `Reconcile` with rising gas limits. Returns (first gas limit at which the message got past
/// its first execution and trapped later, how many such trapped attempts, gas limit of the
/// first success).
async fn reconcile_search(h: &Harness, token: ActorId, from_ggas: u64) -> (Option<u64>, u32, u64) {
    let system = h.system();
    let mut gas = from_ggas * GIGA;
    let mut first_trap = None;
    let mut traps = 0;
    loop {
        let mid = send(h, KEEPER, "Reconcile", (token,), gas, 0);
        let res = system.run_next_block();
        if let Some(Ok(committed)) = reply_of::<bool>(&res, mid, "Reconcile") {
            assert!(committed, "the tokens moved, so the sell must be committed");
            return (first_trap, traps, gas);
        }
        if !res.succeed.contains(&mid) && res.gas_burned.len() > 1 {
            first_trap.get_or_insert(gas);
            traps += 1;
            assert_eq!(slot(h, token).await, Some(true), "a trapped Reconcile must leave the trade stuck");
        }
        gas += GIGA / 2;
        assert!(gas < 300 * GIGA, "Reconcile never succeeded below 300 Ggas");
    }
}

/// Lowest gas limit (to 0.1 Ggas) at which `who`'s sell of `amount` on `token` completes and is
/// paid; a starved attempt is reconciled before the next.
async fn smallest_paid_sell(h: &Harness, token: ActorId, who: u64, amount: U256) -> u64 {
    let system = h.system();
    let (mut lo, mut hi) = (5 * GIGA, 300 * GIGA);
    while hi - lo > GIGA / 10 {
        let mid_gas = lo + (hi - lo) / 2;
        let mid = send(h, who, "Sell", (token, amount, 0u128, u32::MAX), mid_gas, 0);
        let res = system.run_next_block();
        system.run_to_block(system.block_height() + 2);
        let ok = matches!(reply_of::<TradeReceipt>(&res, mid, "Sell"), Some(Ok(_)));
        if slot(h, token).await.is_some() {
            h.svc().reconcile(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap().unwrap();
        }
        if ok {
            hi = mid_gas
        } else {
            lo = mid_gas
        }
    }
    hi
}

/// Inverted (S1, RCB-02; owners' decision OD-1 (a)). The proof bought the minimum (1 VARA),
/// found the smallest sell the launchpad accepted by doubling the amount from one unit, and
/// parked its proceeds (below the existential deposit) for good; selling the rest parked again.
/// Now a partial sell whose proceeds are below the deposit is refused before anything moves,
/// with the smallest amount that would be paid; the whole balance still sells and is parked; and
/// the owner cannot claim dust alone while nobody else can touch it.
#[tokio::test]
async fn recheck_g_mainnet_limits_allow_parked_dust() {
    let h = setup().await;
    let system = h.system();
    let cfg = h.svc().config().await.unwrap();
    assert_eq!((cfg.min_trade_vara, cfg.fee_bps, cfg.gas.gas_for_token_ops), (vara(1), 100, 20 * GIGA));
    let token = h.launch("Dust One", "DSC").await;
    let sell = |who: u64, amount: U256| {
        let mid = send(&h, who, "Sell", (token, amount, 0u128, u32::MAX), 100 * GIGA, 0);
        let res = system.run_next_block();
        reply_of::<TradeReceipt>(&res, mid, "Sell")
    };

    // The smallest buyer: no partial sell of a 1 VARA buy can reach the deposit.
    let who = 31_000_001u64;
    system.mint_to(who, vara(100));
    let low = send(&h, who, "Buy", (token, U256::zero(), u32::MAX), 100 * GIGA, vara(1) - 1);
    assert!(system.run_next_block().failed.contains(&low), "a buy below the minimum must be refused");
    let buy = send(&h, who, "Buy", (token, U256::zero(), u32::MAX), 100 * GIGA, vara(1));
    assert!(system.run_next_block().succeed.contains(&buy));
    let held = vft_balance(system, token, actor(who));
    assert!(vft_approve(system, token, who, h.launchpad_id, held));
    let mut amount = U256::one();
    let mut named = 0;
    while amount < held {
        // A sell worth nothing at all panics (`ZeroOutput`); any other partial sell is refused
        // with the dust rule's error.
        match sell(who, amount) {
            None => assert_eq!(named, 0, "partial sell of {amount} panicked after a dust refusal"),
            Some(Err(LaunchpadError::SellBelowExistentialDeposit { .. })) => named += 1,
            other => core::panic!("partial sell of {amount}: {other:?}"),
        }
        amount *= U256::from(2u8);
    }
    assert!(named > 0);
    assert_eq!(vft_balance(system, token, actor(who)), held, "a refused sell moves nothing");
    assert_eq!(h.svc().pending_payout(token, actor(who)).await.unwrap(), 0, "and parks nothing");
    assert!(h.info(token).await.busy.is_none());
    // The whole balance: accepted and parked.
    let all = sell(who, held).unwrap().unwrap();
    assert!(all.vara > 0 && all.vara < ED);
    assert_eq!(h.svc().pending_payout(token, actor(who)).await.unwrap(), all.vara);
    let claim = |from: u64| {
        let mid = send(&h, from, "ClaimPayout", (token,), 100 * GIGA, 0);
        reply_of::<u128>(&system.run_next_block(), mid, "ClaimPayout")
    };
    assert_eq!(claim(who), Some(Err(LaunchpadError::BelowExistentialDeposit)));
    assert_eq!(claim(ADMIN), Some(Err(LaunchpadError::NothingToClaim)));

    // A larger holder: the refusal names the smallest amount that is paid, and it is exact.
    let big = 31_000_002u64;
    system.mint_to(big, vara(100));
    h.buy(token, big, vara(3)).await;
    let held = vft_balance(system, token, actor(big));
    assert!(vft_approve(system, token, big, h.launchpad_id, held));
    let Some(Err(LaunchpadError::SellBelowExistentialDeposit { min_amount })) = sell(big, held / U256::from(1_000u16)) else {
        core::panic!("a small sell must be refused with the minimum amount")
    };
    assert!(min_amount > U256::one() && min_amount < held, "{min_amount} of {held}");
    let below = sell(big, min_amount - U256::one());
    assert!(matches!(below, Some(Err(LaunchpadError::SellBelowExistentialDeposit { .. }))), "{below:?}");
    let program_before = h.program_balance();
    let paid = sell(big, min_amount).unwrap().unwrap();
    assert!(paid.vara >= ED, "the minimum amount is paid ({})", paid.vara);
    assert_eq!(h.svc().payouts_of(actor(big)).await.unwrap(), vec![], "a paid sell parks nothing");
    assert_eq!(program_before - h.program_balance(), paid.vara, "the proceeds left the program");
    println!(
        "RECHECK g mainnet limits (S1): partial dust sells refused; whole balance of a 1 VARA buy parked {} planck; smallest paid sell {min_amount} units for {} planck",
        all.vara, paid.vara
    );
}

/// Inverted (S1, RCB-02). The proof parked dust from fresh accounts and showed the sell that
/// adds payout entry 897, 1 793 or 3 585 paying for a table rebuild (+4.4, +8.8, +17.8 Ggas, the
/// "payout table grew" lines), an ordinary sell starved at 1 792 entries, and `Reconcile`
/// paying the rebuild. The table is ordered now and every entry is created before the await, so:
/// - the sell that adds an entry has no step: none costs more than 4 Ggas above the median of
///   the 200 before it (a hash-table rebuild cost 4.4 to 150 Ggas more), and the median grows by
///   at most 5 Ggas. Stream S1 alone measured 6.1 Ggas at first, 7.8 Ggas at 3 600 entries (8.9
///   with the mainnet binaries) and 8.3 Ggas at 30 000. With S2's graduation code merged (G2,
///   2026-12-05) the median starts at 6.3 Ggas, is 10.4 Ggas at 3 600 entries (9.8 with the
///   mainnet binaries) and stays between 10.0 and 10.7 Ggas from 4 000 to 30 000 entries: the
///   growth levels off (it follows how the heap's pages are touched, not the table's size), so
///   the bound is 5 Ggas, not S1's 4;
/// - at 599 and at 1 792 entries a starved ordinary sell is reconciled for the same gas;
/// - four first-time sellers on four tokens in one block, at 447, 895, 1 791 and 3 583 entries,
///   each with the frontend's limit (the smallest limit that completes a sell, plus 10 %), are
///   all paid;
/// - at the end, a sell at any gas limit from 5 to 120 Ggas either is refused, completes, or
///   is left stuck for a `Reconcile` that settles it; the books hold throughout.
#[tokio::test]
async fn recheck_g_payout_table_doubling_and_trap() {
    let limit = env_u64("RECHECK_G_DUST", 3_600) as u32;
    let h = setup_with(endless).await;
    let system = h.system();
    let token = h.launch("Dust One", "DSC").await;
    let quiet = [h.launch("Quiet Token", "QTK").await, h.launch("Calm Token", "CLM").await];
    let mut side = Vec::new();
    for k in 0..4u32 {
        let (name, symbol) = label("Side", k);
        side.push(h.launch(&name, &symbol).await);
    }
    // Two ordinary holders on tokens the dust never touches, with allowances in place.
    let victims = [BUYER, BUYER2];
    for k in 0..2 {
        h.buy(quiet[k], victims[k], vara(40)).await;
        let held = vft_balance(system, quiet[k], actor(victims[k]));
        assert!(vft_approve(system, quiet[k], victims[k], h.launchpad_id, held));
    }
    // Four first-time sellers per boundary, one on each side token.
    let boundaries = [447u32, 895, 1_791, 3_583];
    let seller = |b: usize, k: usize| 50_000_000u64 + (b * 10 + k) as u64;
    for b in 0..boundaries.len() {
        for (k, &token) in side.iter().enumerate() {
            system.mint_to(seller(b, k), vara(100));
            h.buy(token, seller(b, k), vara(5)).await;
            let held = vft_balance(system, token, actor(seller(b, k)));
            assert!(vft_approve(system, token, seller(b, k), h.launchpad_id, held));
        }
    }
    // The frontend's limit for a sell.
    let prober = 40_000_001u64;
    system.mint_to(prober, vara(5_000));
    h.buy(side[0], prober, vara(300)).await;
    let held = vft_balance(system, side[0], actor(prober));
    assert!(vft_approve(system, side[0], prober, h.launchpad_id, U256::MAX));
    let smallest = smallest_paid_sell(&h, side[0], prober, held / U256::from(100u8)).await;
    let frontend = smallest / 100 * 110;
    println!("RECHECK g dust (S1): smallest gas limit that completes a paid sell {} Ggas; frontend limit {} Ggas", g(smallest), g(frontend));

    let mut trace = GasTrace::default();
    let mut control = None;
    let mut entries = 0u32;
    for i in 1..=limit {
        // Concurrent first-time sellers at the old boundaries.
        if let Some(b) = boundaries.iter().position(|&n| n == entries) {
            // Balances first: a query runs a block of its own.
            let amounts: Vec<U256> = (0..4).map(|k| vft_balance(system, side[k], actor(seller(b, k))) / U256::from(2u8)).collect();
            let mids: Vec<(MessageId, u64, u128)> = (0..4)
                .map(|k| {
                    let who = seller(b, k);
                    (send(&h, who, "Sell", (side[k], amounts[k], 0u128, u32::MAX), frontend, 0), who, h.balance(who))
                })
                .collect();
            let res = system.run_next_block();
            for (k, (mid, who, before)) in mids.into_iter().enumerate() {
                let reply = reply_of::<TradeReceipt>(&res, mid, "Sell");
                let Some(Ok(receipt)) = reply else {
                    core::panic!("at {entries} entries the first-time seller on side token {k} was not paid: {reply:?}")
                };
                assert!(receipt.vara >= ED);
                assert!(h.balance(who) + frontend as u128 * 100 > before + receipt.vara, "seller {k} at {entries} entries was not paid");
                assert_eq!(h.svc().payouts_of(actor(who)).await.unwrap(), vec![], "seller {k} at {entries} entries: nothing parked");
                assert_eq!(slot(&h, side[k]).await, None);
            }
            println!("RECHECK g dust (S1): at {entries} entries four first-time sellers in one block with {} Ggas each: all paid", g(frontend));
        }
        // The starved ordinary sells: at 599 entries (control) and at 1 792 (the old full table).
        if entries == 599 || entries == 1_792 {
            let k = if entries == 599 { 0 } else { 1 };
            let (t, who_v) = (quiet[k], victims[k]);
            let held = vft_balance(system, t, actor(who_v));
            let (gas, done) = starve_sell(&h, t, who_v, held / U256::from(4u8), 30);
            assert!(!done, "the smallest gas limit that gets the transfer out cannot also finish the sell");
            assert_eq!(slot(&h, t).await, Some(true), "the trap hook marks the trade stuck");
            let (first_trap, traps, ok_gas) = reconcile_search(&h, t, 5).await;
            assert_eq!(slot(&h, t).await, None);
            assert!(h.svc().pending_payout(t, actor(who_v)).await.unwrap() == 0, "the seller was paid, nothing parked");
            println!(
                "RECHECK g dust (S1): at {entries} entries a sell starved at {} Ggas; Reconcile trapped {traps} times (first {:?}), first success at {} Ggas",
                g(gas),
                first_trap.map(g),
                g(ok_gas)
            );
            match control {
                None => control = Some(ok_gas),
                Some(c) => assert!(ok_gas <= c + GIGA, "Reconcile at 1 792 entries needs {} Ggas against {} at 599", g(ok_gas), g(c)),
            }
        }
        let (receipt, burn) = dust_round_trip(&h, token, 30_000_000 + i as u64, vara(1) / 100);
        assert!(receipt.vara > 0 && receipt.vara < ED);
        entries += 1;
        trace.push(burn);
        if entries.is_multiple_of(1_000) {
            let parked = h.svc().pending_payout(token, actor(30_000_000 + i as u64)).await.unwrap();
            assert_eq!(parked, receipt.vara, "entry {entries}");
        }
    }
    println!("RECHECK g dust (S1): {}", trace.report("sells that add an entry"));
    trace.assert_flat(4, 5);
    let reply = bounced_payout_reply_gas(&h).await;
    println!("RECHECK g dust (S1): at {entries} entries the reply handler re-credited a bounced payout with {} Ggas", g(reply));
    assert!(reply * 3 / 2 <= MIN_REPLY_DEPOSIT, "the reply deposit floor keeps less than 1.5 times {}", g(reply));

    // A sell at any gas limit: refused, completed, or stuck and settled by `Reconcile`.
    let scanner = 40_000_002u64;
    system.mint_to(scanner, vara(5_000));
    h.buy(side[1], scanner, vara(1_000)).await;
    let chunk = vft_balance(system, side[1], actor(scanner)) / U256::from(400u16);
    assert!(vft_approve(system, side[1], scanner, h.launchpad_id, U256::MAX));
    let (mut refused, mut done, mut stuck) = (0u32, 0u32, 0u32);
    let mut gas = 5 * GIGA;
    while gas <= 120 * GIGA {
        let held = vft_balance(system, side[1], actor(scanner));
        let mid = send(&h, scanner, "Sell", (side[1], chunk, 0u128, u32::MAX), gas, 0);
        let res = system.run_next_block();
        system.run_to_block(system.block_height() + 2);
        if slot(&h, side[1]).await.is_some() {
            assert_eq!(slot(&h, side[1]).await, Some(true), "a sell at {} Ggas left a live trade behind", g(gas));
            let committed = h.svc().reconcile(side[1]).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap().unwrap();
            assert_eq!(committed, vft_balance(system, side[1], actor(scanner)) < held);
            assert_eq!(slot(&h, side[1]).await, None);
            stuck += 1;
        } else if matches!(reply_of::<TradeReceipt>(&res, mid, "Sell"), Some(Ok(_))) {
            done += 1;
        } else {
            assert_eq!(vft_balance(system, side[1], actor(scanner)), held, "a refused sell at {} Ggas moved tokens", g(gas));
            refused += 1;
        }
        assert!(h.program_balance() >= h.liabilities().await, "books at {} Ggas", g(gas));
        gas += GIGA / 2;
    }
    println!("RECHECK g dust (S1): sells from 5 to 120 Ggas at {entries} entries: {refused} refused, {done} completed, {stuck} stuck and reconciled");
    assert!(done > 0);
}

/// Inverted (S1, RCB-02). The proof parked 800 entries (a table with room for 896) and then let
/// paid sells by fresh accounts create and remove their keys: removals left tombstones, and a
/// paid sell paid for a rebuild although no entry was added. The ordered table has no
/// tombstones: 3 000 paid sells on top of 800 entries, none costs 3 Ggas more than the first.
#[tokio::test]
async fn recheck_g_paid_sells_use_up_the_payout_table() {
    let paid_sells = env_u64("RECHECK_G_PAID", 3_000) as u32;
    let h = setup_with(endless).await;
    let system = h.system();
    let token = h.launch("Dust One", "DSC").await;
    let dust: u32 = 800;
    for i in 1..=dust {
        dust_round_trip(&h, token, 30_000_000 + i as u64, vara(1) / 100);
    }
    let big = vara(3);
    let mut base = 0u64;
    let mut jump = None;
    for n in 1..=paid_sells {
        let who = 40_000_000 + n as u64;
        system.mint_to(who, vara(300));
        send(&h, who, "Buy", (token, U256::zero(), u32::MAX), 100 * GIGA, big);
        system.run_next_block();
        let out = vft_balance(system, token, actor(who));
        send_token(&h, token, who, "Approve", (h.launchpad_id, out), 300 * GIGA);
        let vara_before = h.balance(who);
        let mid = send(&h, who, "Sell", (token, out, 0u128, u32::MAX), 700 * GIGA, 0);
        let res = system.run_next_block();
        assert!(res.succeed.contains(&mid), "paid sell {n} failed");
        assert!(h.balance(who) > vara_before, "sell {n} was not paid");
        let own = res.gas_burned.get(&mid).copied().unwrap_or(0);
        if n == 1 {
            base = own;
        }
        if own > base + 3 * GIGA {
            jump = Some((n, own));
            break;
        }
    }
    assert_eq!(h.svc().payouts_of(actor(40_000_001)).await.unwrap(), vec![], "a paid seller keeps no entry");
    println!("RECHECK g tombstones (S1): {paid_sells} paid sells on top of {dust} entries; first {} Ggas; jump {jump:?}", g(base));
    assert!(jump.is_none(), "paid sell {:?} cost {} Ggas against {}", jump.map(|j| j.0), jump.map(|j| g(j.1)).unwrap_or_default(), g(base));
}

thread_local! {
    static PREV_OUT: std::cell::Cell<U256> = const { std::cell::Cell::new(U256::zero()) };
}

/// Inverted (S1, RCB-02, the wall). The proof parked dust until the table's rebuild no longer
/// fit in any message: the sell of dust account #229 377 trapped, and from then on no token
/// could be sold, nor its trade reconciled. With the ordered table, 300 000 entries (two tokens
/// alternating) park without a trap and without a step, with the token calls and the reply
/// deposit at their floors: no sell costs more than 8 Ggas above the median of the 200 before it
/// (the largest such excess grows slowly with the table: 1.7 Ggas at 3 600 entries, 4.0 at
/// 80 000, 4.8 at 120 000, with the mainnet binaries), and the median grows by at most 7 Ggas
/// (6.1 Ggas at first, 9.3 at 80 000, 9.9 at 120 000). The reply handler re-credits a bounced
/// payout within two thirds of the deposit floor. Afterwards an ordinary holder of each token,
/// and of a token the dust never touched, sells and is paid, and others still buy.
#[tokio::test]
#[ignore = "slow: 300 000 dust sells"]
async fn recheck_b_payout_table_memory_wall() {
    let limit = env_u64("RECHECK_B_DUST", 300_000) as u32;
    // At the floors: every token call and every reply handler runs on the least gas a config may
    // give it, with the table at its largest.
    let h = setup_with(|c| {
        endless(c);
        c.gas.gas_for_token_ops = MIN_GAS_FOR_TOKEN_OPS;
        c.gas.gas_for_reply_deposit = MIN_REPLY_DEPOSIT;
    })
    .await;
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    let t = [h.launch("Dust One", "DSC").await, h.launch("Dust Two", "DSD").await];
    let quiet = h.launch("Quiet Token", "QTK").await;
    let fresh = h.launch("Fresh Token", "FRK").await;
    h.buy(t[0], BUYER, vara(50)).await;
    h.buy(t[1], BUYER, vara(50)).await;
    h.buy(quiet, BUYER2, vara(50)).await;
    let mut vs = [U256::zero(); 2];
    let mut vt = [U256::zero(); 2];
    for k in 0..2 {
        let info = h.info(t[k]).await;
        (vs[k], vt[k]) = (info.virtual_vara, info.virtual_tokens);
    }
    let gross = vara(1) / 100;
    let net = curve::split_fee(gross, 100, 50).net;
    let started = std::time::Instant::now();
    let mut trace = GasTrace::default();
    for i in 0..limit {
        let k = (i % 2) as usize;
        let who = 30_000_000 + i as u64;
        system.mint_to(who, vara(200));
        let out = curve::buy_tokens_out(vs[k], vt[k], U256::from(net));
        vs[k] += U256::from(net);
        vt[k] -= out;
        program.send_bytes_with_gas(who, encode_call("Launchpad", "Buy", (t[k], U256::zero(), u32::MAX)), 100 * GIGA, gross);
        system.get_program(t[k]).unwrap().send_bytes_with_gas(who, encode_call("Vft", "Approve", (h.launchpad_id, out)), 20 * GIGA, 0);
        // The previous account sells its whole balance on the other token.
        let sell = (i > 0).then(|| {
            let (j, seller) = (1 - k, who - 1);
            let amount = PREV_OUT.with(|c| c.get());
            let g = curve::sell_vara_out(vs[j], vt[j], amount);
            vs[j] -= g;
            vt[j] += amount;
            program.send_bytes_with_gas(seller, encode_call("Launchpad", "Sell", (t[j], amount, 0u128, u32::MAX)), 700 * GIGA, 0)
        });
        let res = system.run_next_block();
        if let Some(mid) = sell {
            assert!(res.succeed.contains(&mid), "the sell of dust account #{i} failed ({:.0} s)", started.elapsed().as_secs_f64());
            trace.push(res.gas_burned.get(&mid).copied().unwrap_or(0));
            if i % 20_000 == 0 {
                println!("RECHECK b dust (S1): {} ({:.0} s)", trace.report("dust sells"), started.elapsed().as_secs_f64());
            }
        }
        PREV_OUT.with(|c| c.set(out));
    }
    println!("RECHECK b dust (S1): {}", trace.report("dust sells"));
    let reply = bounced_payout_reply_gas(&h).await;
    println!("RECHECK b dust (S1): at {limit} entries the reply handler re-credited a bounced payout with {} Ggas", g(reply));
    assert!(reply * 3 / 2 <= MIN_REPLY_DEPOSIT, "the reply deposit floor keeps less than 1.5 times {}", g(reply));
    // An ordinary holder sells a tenth of its position on each token, and is paid.
    for (token, who) in [(t[0], BUYER), (t[1], BUYER), (quiet, BUYER2)] {
        let held = vft_balance(system, token, actor(who));
        let program_before = h.program_balance();
        let receipt = h.sell(token, who, held / U256::from(10u8)).await;
        // Paid in full at once (the seller's own balance also pays the sell's gas).
        assert!(receipt.vara >= ED);
        assert_eq!(program_before - h.program_balance(), receipt.vara, "the seller was paid");
        assert_eq!(h.svc().payouts_of(actor(who)).await.unwrap(), vec![], "nothing parked");
        assert_eq!(slot(&h, token).await, None);
    }
    for token in [t[0], quiet, fresh] {
        h.buy(token, KEEPER, vara(2)).await;
    }
    assert!(h.program_balance() >= h.liabilities().await);
    // Last, so that the checks above run whatever the gas did.
    trace.assert_flat(8, 7);
}

/// OD-1 (a) in an unwind: a written-off pool leaves the holders an escrow to redeem pro rata.
/// A small holder's whole position redeems (and is parked if below the deposit); a partial
/// redemption below the deposit is refused with the smallest amount that is paid; parked dust
/// of several launches adds up for `ClaimAllPayouts`.
#[tokio::test]
async fn od1_a_small_holder_of_an_aborted_launch_redeems_by_a_full_exit() {
    let h = setup().await;
    let system = h.system();
    let token = h.launch("Abort Me", "ABM").await;
    let small = 31_000_010u64;
    system.mint_to(small, vara(100));
    // A late buyer pays above the curve's average price, so its pro-rata share is smaller.
    h.buy(token, BUYER, vara(500)).await;
    h.buy(token, small, vara(1)).await;
    h.buy(token, BUYER, vara(1_000)).await;
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    abort(&h, token).await;
    let held = vft_balance(system, token, actor(small));
    assert!(vft_approve(system, token, small, h.launchpad_id, held));
    let half = h.svc().sell(token, held / U256::from(2u8), 0, u32::MAX).with_params(|p| p.with_actor_id(actor(small))).await.unwrap();
    assert!(matches!(half, Err(LaunchpadError::SellBelowExistentialDeposit { .. })), "{half:?}");
    let all = h.svc().sell(token, held, 0, u32::MAX).with_params(|p| p.with_actor_id(actor(small))).await.unwrap().unwrap();
    assert!(all.vara > 0 && all.vara < ED, "{}", all.vara);
    assert_eq!(h.svc().payouts_of(actor(small)).await.unwrap(), vec![(token, all.vara)]);
    // The big holder: the minimum amount is exact in an unwind too.
    let held = vft_balance(system, token, actor(BUYER));
    assert!(vft_approve(system, token, BUYER, h.launchpad_id, held));
    let Err(LaunchpadError::SellBelowExistentialDeposit { min_amount }) =
        h.svc().sell(token, held / U256::from(1_000_000u32), 0, u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap()
    else {
        core::panic!("a small redemption must be refused with the minimum amount")
    };
    let below = h.svc().sell(token, min_amount - U256::one(), 0, u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap();
    assert!(matches!(below, Err(LaunchpadError::SellBelowExistentialDeposit { .. })), "{below:?}");
    let paid = h.svc().sell(token, min_amount, 0, u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    assert!(paid.vara >= ED);
    assert!(h.program_balance() >= h.liabilities().await);
}

// =============================================================================== RCB-01

fn deploy_plain_token(system: &System, id: u64, admin: u64) -> Program<'_> {
    let token = Program::from_binary_with_id(system, id, tokenator_vft::WASM_BINARY);
    let init = VftInit {
        name: "Plain".into(),
        symbol: "PLN".into(),
        decimals: 18,
        description: String::new(),
        external_links: VftExternalLinks {
            image: "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku".into(),
            website: None,
            telegram: None,
            twitter: None,
            discord: None,
            tokenomics: None,
        },
        initial_supply: tokens(1_000_000_000),
        max_supply: tokens(1_000_000_000),
        admin_id: actor(admin),
    };
    let mid = token.send_bytes(admin, vft_init_payload(&init));
    let res = system.run_next_block();
    assert!(res.succeed.contains(&mid), "token init failed");
    token
}

/// Grows `token`'s balance table to `holders` with `TransferToUsers` batches from its admin.
fn grow_holders(system: &System, token: &Program<'_>, admin: u64, holders: &mut u32, target: u32, first_id: u64) {
    while *holders < target {
        let n = (target - *holders).min(200);
        let to: Vec<ActorId> = (0..n).map(|k| actor(first_id + (*holders + k) as u64)).collect();
        let mid = token.send_bytes_with_gas(admin, encode_call("Vft", "TransferToUsers", (to, U256::one())), 700 * GIGA, 0);
        assert!(system.run_next_block().succeed.contains(&mid));
        *holders += n;
    }
}

/// Inverted (S1, RCB-01). The proof deployed the curve token alone and measured the `Transfer`
/// that adds a holder at each table boundary: the one past 7 168 holders cost 28.955 Ggas and
/// the one past 14 336 cost 56.035 Ggas, against about 1 Ggas for its neighbours. With the
/// ordered table the holder that used to rebuild costs what its neighbours cost (within 20 %).
#[tokio::test]
async fn recheck_g_token_table_rebuild_cost() {
    let system = System::new();
    system.init_logger_with_default_filter("gwasm=debug,gtest=info,sails_rs=debug");
    system.mint_to(ADMIN, vara(1_000_000));
    let token = deploy_plain_token(&system, 7_000, ADMIN);
    let top = env_u64("RECHECK_G_HOLDERS", 14_340) as u32;
    let mut holders = 1u32; // the admin
    let mut next = 50_000_000u64;
    let mut transfer_one = |holders: &mut u32| {
        let mid = token.send_bytes_with_gas(ADMIN, encode_call("Vft", "Transfer", (actor(next), U256::one())), 700 * GIGA, 0);
        next += 1;
        let res = system.run_next_block();
        assert!(res.succeed.contains(&mid));
        *holders += 1;
        res.gas_burned.get(&mid).copied().unwrap_or(0)
    };
    let base = transfer_one(&mut holders);
    println!("RECHECK g token (S1): Transfer to a new holder, holder #{holders}: {} Ggas", g(base));
    for boundary in [448u32, 896, 1_792, 3_584, 7_168, 14_336] {
        if boundary + 2 > top {
            break;
        }
        grow_holders(&system, &token, ADMIN, &mut holders, boundary - 1, 60_000_000);
        let fills = transfer_one(&mut holders);
        let grows = transfer_one(&mut holders);
        let after = transfer_one(&mut holders);
        println!(
            "RECHECK g token (S1): holder #{boundary} {} Ggas; holder #{} (used to rebuild) {} Ggas; holder #{} {} Ggas",
            g(fills),
            boundary + 1,
            g(grows),
            boundary + 2,
            g(after)
        );
        assert!(grows <= fills + fills / 5 && grows <= after + after / 5, "holder #{} costs {} Ggas against {}", boundary + 1, g(grows), g(fills));
    }
}

/// New holders buy one after another with `gas_for_token_ops` at `budget`; returns the trace of
/// what the token call of each buy burned. Every buy must deliver; a partial sell and a full
/// exit must work afterwards.
async fn holder_table(holders: u32, budget: u64) -> GasTrace {
    let h = setup_with(move |c| {
        endless(c);
        c.gas.gas_for_token_ops = budget;
    })
    .await;
    let system = h.system();
    let token = h.launch("Many Holders", "MNH").await;
    h.buy(token, BUYER, vara(50)).await;
    let program = system.get_program(h.launchpad_id).unwrap();
    let payload = encode_call("Launchpad", "Buy", (token, U256::zero(), u32::MAX));
    let mut trace = GasTrace::default();
    for i in 0..holders {
        let who = 10_000_000 + i as u64;
        system.mint_to(who, vara(100));
        let mid = program.send_bytes_with_value(who, payload.clone(), vara(1) / 100);
        let res = system.run_next_block();
        let burn = res.gas_burned.iter().filter(|(id, _)| **id != mid).map(|(_, g)| *g).max().unwrap_or(0);
        let reply = reply_of::<TradeReceipt>(&res, mid, "Buy");
        assert!(matches!(reply, Some(Ok(_))), "buy #{} by a new holder failed: {reply:?} (token call burned {} Ggas, budget {})", i + 1, g(burn), g(budget));
        trace.push(burn);
        if i % 1_000 == 999 {
            assert!(!vft_balance(system, token, actor(who)).is_zero(), "buy #{} delivered nothing", i + 1);
        }
    }
    // Existing holders: a partial sell (above the deposit) and a small holder's full exit.
    let held = vft_balance(system, token, actor(BUYER));
    h.sell(token, BUYER, held / U256::from(2u8)).await;
    let all = vft_balance(system, token, actor(10_000_002));
    h.sell(token, 10_000_002, all).await;
    system.mint_to(20_000_000, vara(100));
    h.buy(token, 20_000_000, vara(1)).await;
    trace
}

/// RCB-01 at the token-op floor, past the old boundaries 1 793 and 3 585 (where the rebuild cost
/// about 7 and 14.5 Ggas). Fails on the hash-table token at 3 585 holders.
#[tokio::test]
async fn rcb01_new_holders_past_the_old_boundaries_at_the_token_ops_floor() {
    let trace = holder_table(env_u64("RECHECK_B_HOLDERS", 3_600) as u32, MIN_GAS_FOR_TOKEN_OPS).await;
    println!("RECHECK b holders (S1): {}", trace.report("token calls of new holders' buys"));
    trace.assert_median_growth(1);
    trace.assert_within_budget(MIN_GAS_FOR_TOKEN_OPS);
}

/// Inverted (S1, RCB-01). The proof added new holders with a 20 Ggas token budget until buy
/// #7 168 failed; after that every new holder's buy and every partial sell failed, whatever gas
/// the buyer sent. Now 20 000 new holders buy at the 10 Ggas floor: the median token call stays
/// where it started (2.4 Ggas), the most any one burns is at most two thirds of the budget, and
/// partial sells and full exits work afterwards.
#[tokio::test]
#[ignore = "slow: 20 000 buys"]
async fn recheck_b_holder_table_growth_vs_token_ops_budget() {
    let holders = env_u64("RECHECK_B_HOLDERS", 20_000) as u32;
    let budget = env_u64("RECHECK_B_TOKEN_OPS_GGAS", MIN_GAS_FOR_TOKEN_OPS / GIGA) * GIGA;
    let trace = holder_table(holders, budget).await;
    println!("RECHECK b holders (S1): budget {} Ggas: {}", g(budget), trace.report("token calls of new holders' buys"));
    trace.assert_median_growth(1);
    trace.assert_within_budget(budget);
}

/// RCB-01, the allowance table: a holder with 3 584 outstanding allowances (a full table of the
/// old token: the next write rebuilt it inside the launchpad's token budget) sells part of what
/// it approved, leaving an allowance behind, at the token-op floor. Fails on the hash-table
/// token.
#[tokio::test]
async fn rcb01_a_sell_at_an_old_allowance_table_boundary() {
    let h = setup_with(|c| c.gas.gas_for_token_ops = MIN_GAS_FOR_TOKEN_OPS).await;
    let system = h.system();
    let token = h.launch("Many Allowances", "MNA").await;
    h.buy(token, BUYER, vara(50)).await;
    let held = vft_balance(system, token, actor(BUYER));
    // A first sell, for the token call's cost with one allowance.
    assert!(vft_approve(system, token, BUYER, h.launchpad_id, held));
    let mid = send(&h, BUYER, "Sell", (token, held / U256::from(10u8), 0u128, u32::MAX), 300 * GIGA, 0);
    let res = system.run_next_block();
    assert!(matches!(reply_of::<TradeReceipt>(&res, mid, "Sell"), Some(Ok(_))));
    let small = res.gas_burned.iter().filter(|(id, _)| **id != mid).map(|(_, g)| *g).max().unwrap_or(0);
    // 3 583 more allowances to other spenders, many per block.
    let t = system.get_program(token).unwrap();
    for chunk in 0..36u64 {
        for k in 0..100u64 {
            let n = chunk * 100 + k;
            if n >= 3_583 {
                break;
            }
            t.send_bytes_with_gas(BUYER, encode_call("Vft", "Approve", (actor(70_000_000 + n), U256::one())), 20 * GIGA, 0);
        }
        system.run_next_block();
    }
    assert_eq!(
        query::<U256>(system, token, "Vft", "Allowance", (actor(BUYER), actor(70_000_000 + 3_582))),
        U256::one(),
        "all approvals landed"
    );
    let left = vft_balance(system, token, actor(BUYER));
    let mid = send(&h, BUYER, "Sell", (token, left / U256::from(4u8), 0u128, u32::MAX), 300 * GIGA, 0);
    let res = system.run_next_block();
    let reply = reply_of::<TradeReceipt>(&res, mid, "Sell");
    let burn = res.gas_burned.iter().filter(|(id, _)| **id != mid).map(|(_, g)| *g).max().unwrap_or(0);
    println!("RECHECK allowances (S1): token call with 1 allowance {} Ggas, with 3 584 {} Ggas; sell {reply:?}", g(small), g(burn));
    assert!(matches!(reply, Some(Ok(_))), "the sell at a full allowance table failed: {reply:?}");
    assert!(burn <= small + small / 5, "{} against {}", g(burn), g(small));
    let allowance: U256 = query(system, token, "Vft", "Allowance", (actor(BUYER), h.launchpad_id));
    assert!(!allowance.is_zero(), "an allowance is left behind");
}

/// RCG-05: what the token's operations burn up to 100 000 holders and 10 000 allowances, against
/// the token-op floor, which must keep 1.5 times the worst case. Every message is measured, not a
/// sample: the holders arrive one `TransferSeq` each (a buy's token call), the allowances one
/// `Approve` each (what every seller sends), then 2 000 holders leave by a whole-balance
/// `TransferFromSeq` (a full exit's token call, which removes entries), then each call the
/// launchpad makes runs again on the full tables.
#[tokio::test]
#[ignore = "slow: 100 000 holders"]
async fn rcg05_token_ops_at_1e5_holders_and_1e4_allowances() {
    let system = System::new();
    system.mint_to(ADMIN, vara(1_000_000));
    let token = deploy_plain_token(&system, 7_000, ADMIN);
    let target = env_u64("RCG05_HOLDERS", 100_000);
    let allowances = env_u64("RCG05_ALLOWANCES", 10_000);
    let first = 60_000_000u64;
    let mut seq = 0u64;
    // Sends one message per payload from `from(i)`, 200 to a block, and traces what each burned.
    let batch = |what: &str, count: u64, from: &dyn Fn(u64) -> u64, payload: &mut dyn FnMut(u64) -> Vec<u8>| {
        let mut trace = GasTrace::default();
        for chunk in 0..count.div_ceil(200) {
            let ids: Vec<_> = (chunk * 200..((chunk + 1) * 200).min(count))
                .map(|i| token.send_bytes_with_gas(from(i), payload(i), 700 * GIGA, 0))
                .collect();
            let res = system.run_next_block();
            for id in ids {
                assert!(res.succeed.contains(&id), "{what}: message {} failed", trace.n + 1);
                trace.push(res.gas_burned.get(&id).copied().unwrap_or(0));
            }
        }
        println!("RCG-05 (S1) {}", trace.report(what));
        trace
    };
    let grow = batch("holders arrive (TransferSeq)", target - 1, &|_| ADMIN, &mut |i| {
        seq += 1;
        encode_call("Vft", "TransferSeq", (actor(first + i), U256::one(), seq))
    });
    for i in 0..allowances {
        system.mint_to(first + i, vara(100));
    }
    let approve = batch("allowances to the admin (Approve)", allowances, &|i| first + i, &mut |_| encode_call("Vft", "Approve", (actor(ADMIN), tokens(1))));
    let pulls = 2_000.min(allowances);
    let exits = batch("full exits (TransferFromSeq, whole balance)", pulls, &|_| ADMIN, &mut |i| {
        seq += 1;
        encode_call("Vft", "TransferFromSeq", (actor(first + i), actor(ADMIN), U256::one(), seq, true))
    });
    let mut worst = [&grow, &approve, &exits].iter().map(|t| t.max.0).max().unwrap();
    let mut measure = |what: &str, from: u64, payload: Vec<u8>| {
        let mid = token.send_bytes_with_gas(from, payload, 700 * GIGA, 0);
        let res = system.run_next_block();
        assert!(res.succeed.contains(&mid), "{what} failed");
        let burn = res.gas_burned.get(&mid).copied().unwrap_or(0);
        println!("RCG-05 (S1) on the full tables: {what} {} Ggas", g(burn));
        worst = worst.max(burn);
    };
    for k in 0..3u64 {
        seq += 1;
        measure("TransferSeq to a new holder", ADMIN, encode_call("Vft", "TransferSeq", (actor(90_000_000 + k), U256::one(), seq)));
        seq += 1;
        measure("TransferSeq to a holder", ADMIN, encode_call("Vft", "TransferSeq", (actor(first + pulls + 1_000 + k), U256::one(), seq)));
        seq += 1;
        let partial = (actor(first + pulls + k), actor(ADMIN), U256::one(), seq, false);
        measure("TransferFromSeq leaving an allowance", ADMIN, encode_call("Vft", "TransferFromSeq", partial));
        measure("Transfer to a new holder", ADMIN, encode_call("Vft", "Transfer", (actor(91_000_000 + k), U256::one())));
        measure("Approve a new spender", first + pulls + 10 + k, encode_call("Vft", "Approve", (actor(92_000_000 + k), tokens(1))));
    }
    println!("RCG-05 (S1): worst token operation {} Ggas; floor {} Ggas", g(worst), g(MIN_GAS_FOR_TOKEN_OPS));
    assert!(worst * 3 / 2 <= MIN_GAS_FOR_TOKEN_OPS, "the floor keeps less than 1.5 times the worst case");
}

/// Brings a curve token to `small_buyers + 1` buyers, the last of whom buys the whole rest,
/// optionally after a holder gave one unit to the launchpad, and graduates it.
async fn graduation_at_a_boundary(tag: &str, small_buyers: u32, donate: bool) {
    let h = setup_with(|c| c.min_trade_vara = vara(1) / 1_000).await;
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    let token = h.launch("Many Holders", "MNH").await;
    let t = system.get_program(token).unwrap();
    let buy = encode_call("Launchpad", "Buy", (token, U256::zero(), u32::MAX));
    let first = 10_000_000u64;
    for i in 0..small_buyers {
        let who = first + i as u64;
        system.mint_to(who, vara(100));
        program.send_bytes_with_value(who, buy.clone(), vara(1) / 100);
        system.run_next_block();
    }
    assert!(!vft_balance(system, token, actor(first + small_buyers as u64 - 1)).is_zero(), "the last small buy failed");
    if donate {
        let mid = t.send_bytes_with_gas(first, encode_call("Vft", "Transfer", (h.launchpad_id, U256::one())), 100 * GIGA, 0);
        assert!(system.run_next_block().succeed.contains(&mid));
    }
    let last = 20_000_000u64;
    system.mint_to(last, vara(5_000));
    let mid = send(&h, last, "Buy", (token, U256::zero(), u32::MAX), 300 * GIGA, vara(700));
    assert!(system.run_next_block().succeed.contains(&mid));
    assert_eq!(h.info(token).await.state, LaunchState::Ready, "the curve did not sell out");
    grad_to_done(&h, token).await;
    let info = h.info(token).await;
    let pair = info.pair;
    let (r0, r1) = pair_reserves(system, pair);
    println!("RECHECK g grad[{tag}] (S1): {small_buyers} small buyers + the buyer of the rest: graduated; reserves {r0} / {r1}");
    assert_eq!(info.state, LaunchState::Graduated);
    assert!(h.program_balance() >= h.liabilities().await);
}

/// Inverted (S1, RCB-01). The proof filled the token's balance table exactly (7 167 buyers and
/// the launchpad) before the curve sold out: the pair is a new holder and its pull of the pool
/// tokens (on RivrDEX's own budget) failed, so the graduation failed at `AddLiquidity`. Now
/// it graduates, with and without a unit given to the launchpad.
#[tokio::test]
#[ignore = "slow: 7 167 buys per run"]
async fn recheck_g_graduation_with_a_full_holder_table() {
    let n = env_u64("RECHECK_G_BUYERS", 7_167) as u32;
    graduation_at_a_boundary("full, no donation", n - 1, false).await;
    graduation_at_a_boundary("full, donation", n - 1, true).await;
}

/// Inverted (S1, RCB-01, `Settle`): one buyer fewer and one unit given to the launchpad, so the
/// pair takes the table's last old slot and `Settle` sends the unit to the burn address (a new
/// holder) on the launchpad's token budget. Now it graduates.
#[tokio::test]
#[ignore = "slow: 7 166 buys"]
async fn recheck_g_settle_with_a_full_holder_table() {
    let n = env_u64("RECHECK_G_BUYERS", 7_167) as u32;
    graduation_at_a_boundary("one short, donation (Settle)", n - 2, true).await;
}

// =============================================================================== RCB-09 / RCC-11

/// Launches `count` tokens from CREATOR, named from `from` on.
async fn fill_launches(h: &Harness, from: u32, count: u32, fee: u128) -> u64 {
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    let mut usual = 0u64;
    for n in from..from + count {
        let (name, symbol) = label("Grow", n);
        let mid = program.send_bytes_with_value(CREATOR, launch_payload(h, meta(&name, &symbol)), fee);
        let res = system.run_next_block();
        assert!(res.succeed.contains(&mid), "setup launch {n} failed");
        if n + 20 > from + count {
            usual = usual.max(res.gas_burned[&mid]);
        }
    }
    usual
}

/// Two launches in one block: the first from ATTACKER with the default gas, the second from
/// BUYER with `limit` and a first buy. Both must be recorded, nothing parked.
async fn twins(h: &Harness, n: u32, limit: u64, fee: u128) {
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    let count = h.svc().launch_count().await.unwrap();
    let reserve = h.svc().free_balance().await.unwrap();
    let (a, sa) = label("Twin", n);
    let (b, sb) = label("Twin", n + 1);
    let first = program.send_bytes_with_value(777, launch_payload(h, meta(&a, &sa)), fee);
    let second = program.send_bytes_with_gas(BUYER, launch_payload(h, meta(&b, &sb)), limit, fee + vara(40));
    let res = system.run_next_block();
    assert!(res.succeed.contains(&first));
    let trapped = res.failed.contains(&second);
    system.run_to_block(system.block_height() + 3);
    let now = h.svc().launch_count().await.unwrap();
    let parked = h.svc().pending_payout(ActorId::zero(), actor(BUYER)).await.unwrap();
    println!(
        "RECHECK RCC-11 (S1): launches #{} and #{} in one block, the second with {} Ggas: trapped {trapped}; recorded {}; parked {parked}",
        count + 1,
        count + 2,
        g(limit),
        now - count
    );
    assert!(!trapped, "the second launch trapped");
    assert_eq!(now, count + 2, "both launches are recorded");
    assert_eq!(parked, 0);
    assert!(h.svc().name_taken(b).await.unwrap());
    // Each token's deposit came out of the reserve; the fee's first part, up to one deposit,
    // put it back (G3 N-4).
    let refill = 2 * fee.min(ED);
    assert_eq!(h.svc().free_balance().await.unwrap(), reserve - 2 * ED + refill, "the reserve paid the two tokens' deposits");
    assert!(h.program_balance() >= h.liabilities().await + ED);
}

/// Inverted (S1, RCB-09 / RCC-11). The proof made 895 launches, then two in one block, the second
/// with the frontend's limit (estimate + 15 %): its continuation had to grow the launch table
/// after the spawn and trapped, leaving an orphaned token, a used slot and the creator's VARA
/// parked under token zero. The launch is now recorded (state `Spawning`) before the spawn's
/// await and the order list and day window reserve room for every launch in flight. Both are
/// recorded, at the old hash-table boundary (896) and the order list's (1 024).
#[tokio::test]
async fn recheck_c_rcc11_second_launch_in_flight_at_a_table_boundary_is_lost() {
    let fee = vara(5);
    let h = setup_with(move |c| {
        c.launch_fee_vara = fee;
        c.max_launches_per_day = 10_000;
    })
    .await;
    let system = h.system();
    system.mint_to(ADMIN, vara(20_000));
    h.svc().top_up_reserve().with_params(|p| p.with_actor_id(actor(ADMIN)).with_value(vara(5_000))).await.unwrap();
    system.mint_to(777, vara(100_000));
    system.mint_to(CREATOR, vara(100_000));
    system.mint_to(BUYER, vara(100_000));
    let gas = gas_config();
    for boundary in [896u32, 1_024] {
        let have = h.svc().launch_count().await.unwrap();
        let usual = fill_launches(&h, have, boundary - 1 - have, fee).await;
        assert_eq!(h.svc().launch_count().await.unwrap(), boundary - 1);
        let limit = (gas.gas_for_vft_init + gas.gas_for_reply_deposit + 10 * GIGA + usual) / 100 * 115;
        twins(&h, boundary, limit, fee).await;
    }
}

/// Inverted (S1, RCB-09). The proof made 1 791 launches and then two in one block, for every
/// gas limit from 100 to 130 Ggas: from 102 to 124 Ggas the second spawned its token and then
/// starved. Now both are recorded at every limit.
#[tokio::test]
#[ignore = "slow: 1 791 launches per gas value"]
async fn recheck_b_p2c09_two_launches_in_one_block_at_a_table_boundary() {
    let fee = vara(10);
    for ggas in (100..=130).step_by(2) {
        let h = setup_with(move |c| {
            c.launch_fee_vara = fee;
            c.max_launches_per_day = 10_000;
        })
        .await;
        let system = h.system();
        system.mint_to(ADMIN, vara(20_000));
        h.svc().top_up_reserve().with_params(|p| p.with_actor_id(actor(ADMIN)).with_value(vara(5_000))).await.unwrap();
        system.mint_to(CREATOR, vara(100_000));
        system.mint_to(777, vara(1_000));
        system.mint_to(BUYER, vara(1_000));
        fill_launches(&h, 0, 1_791, fee).await;
        twins(&h, 20_000, ggas * GIGA, fee).await;
    }
}

/// RCB-09 at every old boundary of the launch tables (hash table 896 × 2^k, order list and day
/// window 1 024 × 2^k), up to launch #7 169.
#[tokio::test]
#[ignore = "slow: 7 169 launches"]
async fn rcb09_two_launches_in_flight_at_every_old_boundary() {
    let fee = vara(5);
    let h = setup_with(move |c| {
        c.launch_fee_vara = fee;
        c.max_launches_per_day = 10_000;
    })
    .await;
    let system = h.system();
    system.mint_to(ADMIN, vara(200_000));
    h.svc().top_up_reserve().with_params(|p| p.with_actor_id(actor(ADMIN)).with_value(vara(20_000))).await.unwrap();
    system.mint_to(777, vara(100_000));
    system.mint_to(CREATOR, vara(1_000_000));
    system.mint_to(BUYER, vara(100_000));
    let gas = gas_config();
    for boundary in [896u32, 1_024, 1_792, 2_048, 3_584, 4_096, 7_168] {
        let have = h.svc().launch_count().await.unwrap();
        let usual = fill_launches(&h, have, boundary - 1 - have, fee).await;
        let limit = (gas.gas_for_vft_init + gas.gas_for_reply_deposit + 10 * GIGA + usual) / 100 * 115;
        twins(&h, boundary, limit, fee).await;
    }
}

// =============================================================================== RCB-03

/// One `Launch` with an explicit gas limit and `value` attached. Returns (recorded, reserve
/// lost, credited back as a pending payout).
async fn launch_with_gas(h: &Harness, who: u64, n: u32, gas: u64, value: u128, big: bool) -> (bool, i128, u128) {
    let system = h.system();
    system.mint_to(who, vara(500));
    let (reserve, count) = (free(h).await, h.svc().launch_count().await.unwrap());
    let (name, symbol) = label("Starve", n);
    let m = if big { big_meta(&name, &symbol) } else { meta(&name, &symbol) };
    let program = system.get_program(h.launchpad_id).unwrap();
    program.send_bytes_with_gas(who, launch_payload(h, m), gas, value);
    system.run_to_block(system.block_height() + 3);
    let recorded = h.svc().launch_count().await.unwrap() > count;
    let credited = h.svc().pending_payout(ActorId::zero(), actor(who)).await.unwrap();
    (recorded, reserve - free(h).await, credited)
}

/// Scans the gas limit of a `Launch` carrying the fee and a minimum first buy under gas config
/// `gas_cfg`. Returns (lowest gas at which the launch is recorded, the gas limits at which the
/// token is spawned, nothing is recorded and the whole value is credited back).
async fn starve_window(gas_cfg: GasConfig, fee: u128, big: bool) -> (u64, Option<(u64, u64)>) {
    let value = fee + vara(1);
    let h = setup_with(move |c| {
        c.launch_fee_vara = fee;
        c.gas = gas_cfg;
        c.max_launches_per_day = 10_000;
    })
    .await;
    h.system().mint_to(ADMIN, vara(100_000));
    h.svc().top_up_reserve().with_params(|p| p.with_actor_id(actor(ADMIN)).with_value(vara(50_000))).await.unwrap();
    let (mut lo, mut hi) = (5 * GIGA, 300 * GIGA);
    let mut n = 0u32;
    while hi - lo > GIGA / 100 {
        let mid = lo + (hi - lo) / 2;
        let (recorded, _, _) = launch_with_gas(&h, 400_000 + n as u64, n, mid, value, big).await;
        n += 1;
        if recorded {
            hi = mid
        } else {
            lo = mid
        }
    }
    let (mut bottom, mut top) = (None, None);
    let mut gas = hi.saturating_sub(70 * GIGA).max(5 * GIGA);
    while gas < hi + 60 * GIGA {
        let (recorded, lost, credited) = launch_with_gas(&h, 400_000 + n as u64, n, gas, value, big).await;
        n += 1;
        if !recorded && lost > 0 && credited == value {
            bottom.get_or_insert(gas);
            top = Some(gas);
        }
        gas += GIGA / 2;
    }
    (hi, bottom.zip(top))
}

fn floors() -> GasConfig {
    GasConfig {
        gas_for_vft_init: MIN_GAS_FOR_VFT_INIT,
        gas_for_token_ops: MIN_GAS_FOR_TOKEN_OPS,
        gas_for_reply_deposit: MIN_REPLY_DEPOSIT,
        reply_timeout: 100,
        gas_for_create_pair: MIN_GAS_FOR_CREATE_PAIR,
        gas_for_add_liquidity: MIN_GAS_FOR_ADD_LIQUIDITY,
    }
}

/// Inverted (S1, RCB-03). The proof scanned the gas limit of a launch with a fee and a first
/// buy: with the budgets at their floors (10/10/10 Ggas) a window of limits spawned the token
/// and then starved, so the trap hook handed the fee back while the reserve paid the token's
/// deposit (and the day's slot was used). The init budget must now cover the first buy's token
/// call and reply deposit plus 9 Ggas, because the launch's continuation runs on its refund:
/// no window at the floors nor with the shipped budgets, with the largest metadata.
#[tokio::test]
async fn recheck_b_m05_starved_launch_and_the_fee() {
    let fee = vara(10);
    let shipped = starve_window(gas_config(), fee, true).await;
    println!("RECHECK b M-05 starve (S1), shipped budgets: recorded from {} Ggas; window {:?}", g(shipped.0), shipped.1);
    let at_floors = starve_window(floors(), fee, true).await;
    println!("RECHECK b M-05 starve (S1), floors: recorded from {} Ggas; window {:?}", g(at_floors.0), at_floors.1);
    assert!(shipped.1.is_none(), "a launch starves after its spawn with the shipped budgets: {shipped:?}");
    assert!(at_floors.1.is_none(), "a launch starves after its spawn at the floors: {at_floors:?}");
}

/// RCB-03: the rule behind the floor. A config whose init budget does not cover the first buy's
/// token call, reply deposit and the spare is refused, whatever the other budgets; one at the
/// rule is accepted.
#[tokio::test]
async fn rcb03_the_init_budget_covers_the_first_buy() {
    let h = setup().await;
    let c0 = h.svc().config().await.unwrap().gas;
    for (ops, dep) in [(MIN_GAS_FOR_TOKEN_OPS, MIN_REPLY_DEPOSIT), (20 * GIGA, 20 * GIGA), (30 * GIGA, 10 * GIGA)] {
        let at = GasConfig { gas_for_token_ops: ops, gas_for_reply_deposit: dep, gas_for_vft_init: ops + dep + LAUNCH_SPARE_GAS, ..c0.clone() };
        let below = GasConfig { gas_for_vft_init: ops + dep + LAUNCH_SPARE_GAS - 1, ..at.clone() };
        let res = h.svc().queue_change(AdminChange::Gas(below.clone())).with_params(admin).await;
        assert!(err_text(&res).contains("BadConfig"), "{below:?} accepted: {}", err_text(&res));
        let res = h.svc().queue_change(AdminChange::Gas(at.clone())).with_params(admin).await;
        assert!(res.is_ok(), "{at:?}: {}", err_text(&res));
    }
    assert_eq!(MIN_GAS_FOR_VFT_INIT, MIN_GAS_FOR_TOKEN_OPS + MIN_REPLY_DEPOSIT + LAUNCH_SPARE_GAS);
}

// =============================================================================== RCB-05 / RCB-07

/// Inverted (S1, RCB-05). The proof queued, among others, a minimum trade of `u128::MAX` (buys
/// impossible), a reserve floor of `u128::MAX` (launches impossible), a cooldown of `u32::MAX`
/// (one launch per wallet ever), and an anti-snipe window whose per-buy cap is below the minimum
/// trade with a creator cap of 0: all accepted. Those are refused now, by the field caps and the
/// relational checks; the other extremes are still accepted and every value just outside a
/// bound is refused.
#[tokio::test]
async fn recheck_b_admin_extremes_the_bounds_accept() {
    let h = setup().await;
    let c0 = h.svc().config().await.unwrap();
    // A `Stuck` launch waits longer than a failed one (S2, OD-4): the longest failure timeout is
    // refused while the harness's short stuck timeout is in force, and accepted once the stuck
    // timeout is at its own cap.
    let longest = AdminChange::Limits {
        min_trade_vara: MAX_MIN_TRADE_VARA,
        min_free_balance: MAX_MIN_FREE_BALANCE,
        graduation_timeout_blocks: 86_400,
        launch_cooldown_blocks: MAX_LAUNCH_COOLDOWN_BLOCKS,
    };
    let res = h.svc().queue_change(longest).with_params(admin).await;
    assert!(err_text(&res).contains("stuck timeout"), "{}", err_text(&res));
    h.admin_change(AdminChange::Graduation(launchpad_client::GraduationTerms {
        stuck_timeout_blocks: MAX_GRADUATION_WAIT_BLOCKS,
        ..c0.graduation.clone()
    }))
    .await;
    let ok_changes = vec![
        AdminChange::Limits {
            min_trade_vara: MAX_MIN_TRADE_VARA,
            min_free_balance: MAX_MIN_FREE_BALANCE,
            graduation_timeout_blocks: 86_400,
            launch_cooldown_blocks: MAX_LAUNCH_COOLDOWN_BLOCKS,
        },
        AdminChange::Fees { fee_bps: 300, creator_fee_bps: 0, graduation_fee_vara: vara(150) },
        AdminChange::LaunchFee(vara(100)),
        AdminChange::LaunchFee(ED),
        AdminChange::LaunchPolicy { graduation_creator_share_bps: 0, max_launches_per_day: 1 },
        AdminChange::AntiSnipe { snipe_window_blocks: 1_200, snipe_max_buy_bps: 100, creator_max_bps: 100 },
        AdminChange::RaiseTarget(vara(1_000_000_000)),
        AdminChange::Treasury(actor(ADMIN)),
        AdminChange::Gas(GasConfig { reply_timeout: 10, ..c0.gas.clone() }),
        AdminChange::Gas(GasConfig { reply_timeout: 1_000, ..c0.gas.clone() }),
    ];
    for change in ok_changes {
        let res = h.svc().queue_change(change.clone()).with_params(admin).await;
        assert!(res.is_ok() || err_text(&res).contains("TooManyQueuedChanges"), "{change:?}: {}", err_text(&res));
        if let Ok(id) = res {
            h.svc().cancel_change(id).with_params(admin).await.unwrap();
        }
    }
    let limits = |min_trade_vara, min_free_balance, launch_cooldown_blocks| AdminChange::Limits {
        min_trade_vara,
        min_free_balance,
        graduation_timeout_blocks: 1_000,
        launch_cooldown_blocks,
    };
    let refused = vec![
        // The proof's accepted extremes.
        AdminChange::Limits { min_trade_vara: u128::MAX, min_free_balance: u128::MAX, graduation_timeout_blocks: 86_400, launch_cooldown_blocks: u32::MAX },
        AdminChange::AntiSnipe { snipe_window_blocks: 1_200, snipe_max_buy_bps: 10, creator_max_bps: 0 },
        // Each cap alone.
        limits(MAX_MIN_TRADE_VARA + 1, vara(5), 0),
        limits(vara(1), MAX_MIN_FREE_BALANCE + 1, 0),
        limits(vara(1), vara(5), MAX_LAUNCH_COOLDOWN_BLOCKS + 1),
        // The relations: creator cap below the per-buy cap; the minimum trade above the per-buy
        // cap on a fresh curve (10 bps of a 600 VARA raise is less than 1 VARA's worth).
        AdminChange::AntiSnipe { snipe_window_blocks: 0, snipe_max_buy_bps: 100, creator_max_bps: 99 },
        AdminChange::AntiSnipe { snipe_window_blocks: 1_200, snipe_max_buy_bps: 10, creator_max_bps: 10_000 },
        // RCB-07: a launch fee between 0 and the existential deposit.
        AdminChange::LaunchFee(1),
        AdminChange::LaunchFee(ED - 1),
        // The re-check's just-outside values.
        AdminChange::Fees { fee_bps: 301, creator_fee_bps: 0, graduation_fee_vara: vara(3) },
        AdminChange::Fees { fee_bps: 100, creator_fee_bps: 101, graduation_fee_vara: vara(3) },
        AdminChange::Fees { fee_bps: 100, creator_fee_bps: 50, graduation_fee_vara: vara(150) + 1 },
        AdminChange::Fees { fee_bps: 100, creator_fee_bps: 50, graduation_fee_vara: vara(1) - 1 },
        AdminChange::LaunchFee(vara(100) + 1),
        AdminChange::LaunchPolicy { graduation_creator_share_bps: 10_001, max_launches_per_day: 1 },
        AdminChange::LaunchPolicy { graduation_creator_share_bps: 0, max_launches_per_day: 0 },
        AdminChange::LaunchPolicy { graduation_creator_share_bps: 0, max_launches_per_day: 10_001 },
        AdminChange::AntiSnipe { snipe_window_blocks: 1_201, snipe_max_buy_bps: 10, creator_max_bps: 10_000 },
        AdminChange::AntiSnipe { snipe_window_blocks: 0, snipe_max_buy_bps: 9, creator_max_bps: 10_000 },
        AdminChange::AntiSnipe { snipe_window_blocks: 0, snipe_max_buy_bps: 10_001, creator_max_bps: 10_000 },
        AdminChange::AntiSnipe { snipe_window_blocks: 0, snipe_max_buy_bps: 10_000, creator_max_bps: 10_001 },
        AdminChange::RaiseTarget(vara(100) - 1),
        AdminChange::Treasury(ActorId::zero()),
        AdminChange::Admin(ActorId::zero()),
        limits(0, vara(5), 0),
        limits(1, vara(1) - 1, 0),
        AdminChange::Limits { min_trade_vara: vara(1), min_free_balance: vara(5), graduation_timeout_blocks: 599, launch_cooldown_blocks: 0 },
        AdminChange::Limits { min_trade_vara: vara(1), min_free_balance: vara(5), graduation_timeout_blocks: 86_401, launch_cooldown_blocks: 0 },
        AdminChange::Gas(GasConfig { reply_timeout: 9, ..c0.gas.clone() }),
        AdminChange::Gas(GasConfig { reply_timeout: 1_001, ..c0.gas.clone() }),
    ];
    for change in refused {
        let res = h.svc().queue_change(change.clone()).with_params(admin).await;
        assert!(err_text(&res).contains("BadConfig") || err_text(&res).contains("ZeroAddress"), "{change:?} accepted: {}", err_text(&res));
    }
}

/// Inverted (S1, RCB-05). The proof set a 1 200-block window with a 0.1 % per-buy cap, which on
/// a 600 VARA raise is less than the minimum trade buys: nobody, the creator included, could buy
/// for the whole window. That config is refused now, and the smallest per-buy cap that admits
/// the minimum trade is accepted and lets the minimum trade buy at once.
#[tokio::test]
async fn recheck_b_m09_window_can_refuse_every_buy() {
    let h = setup().await;
    let shut = AdminChange::AntiSnipe { snipe_window_blocks: 1_200, snipe_max_buy_bps: 10, creator_max_bps: 10_000 };
    let res = h.svc().queue_change(shut).with_params(admin).await;
    assert!(err_text(&res).contains("BadConfig"), "{}", err_text(&res));
    // The smallest cap that admits 1 VARA on this curve, found with the contract's own math.
    let info = {
        let t = h.launch("Probe Curve", "PRC").await;
        h.info(t).await
    };
    let c = h.svc().config().await.unwrap();
    let out = curve::buy_tokens_out(info.virtual_vara, info.virtual_tokens, U256::from(curve::split_fee(c.min_trade_vara, c.fee_bps, c.creator_fee_bps).net));
    let bps = (out * U256::from(10_000u32)).div_mod(c.curve_supply).0.low_u32() as u16 + 1;
    h.admin_change(AdminChange::AntiSnipe { snipe_window_blocks: 1_200, snipe_max_buy_bps: bps, creator_max_bps: bps }).await;
    let token = h.launch("Open Window", "OPW").await;
    assert!(!h.svc().quote_buy(token, vara(1)).await.unwrap().amount_out.is_zero());
    h.buy(token, BUYER, vara(1)).await;
    println!("RECHECK b M-09 (S1): a 10 bps cap is refused; {bps} bps (the smallest that admits 1 VARA) lets the minimum trade buy in the window");
}

/// Inverted (S1, RCB-07). The proof set a launch fee of half a VARA (below the existential
/// deposit): a launch that never traded held a fee nobody could claim. Such a fee is refused
/// now. The fee's first deposit refills the reserve (G3 N-4), so a fee of one deposit leaves the
/// treasury nothing, a fee that would leave it less than one deposit is refused too, and the
/// treasury's part of a fee of two deposits can be claimed on its own.
#[tokio::test]
async fn recheck_b_m05_a_sub_ed_fee_cannot_be_claimed_alone() {
    let h = setup().await;
    for bad in [vara(1) / 2, ED + ED / 2] {
        let res = h.svc().queue_change(AdminChange::LaunchFee(bad)).with_params(admin).await;
        assert!(err_text(&res).contains("BadConfig"), "{bad}: {}", err_text(&res));
    }
    h.admin_change(AdminChange::LaunchFee(ED)).await;
    let t = try_launch(&h, CREATOR, "Small Fee", "SMF", ED).await.unwrap();
    assert_eq!(h.info(t).await.protocol_fees, 0, "one deposit of fee refills the reserve only");
    let got = h.svc().claim_protocol_fees(t).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap();
    assert_eq!(got, Err(LaunchpadError::NothingToClaim));
    h.admin_change(AdminChange::LaunchFee(2 * ED)).await;
    let t = try_launch(&h, BUYER2, "Two Fee", "TWF", 2 * ED).await.unwrap();
    let got = h.svc().claim_protocol_fees(t).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap();
    assert_eq!(got, Ok(ED));
}

// =============================================================================== RCC-13

fn step_one(system: &System) -> bool {
    let mut allowance = GIGA;
    loop {
        let res = system.run_next_block_with_allowance(allowance);
        if res.total_processed == 0 {
            return false;
        }
        if !res.gas_burned.is_empty() {
            return true;
        }
        allowance += GIGA / 4;
        assert!(allowance < 60 * GIGA);
    }
}

/// Lets `mid` run its first execution, stalls the queue past the launchpad's reply timeout and
/// returns the launchpad's answer.
fn stall_past_the_timeout(system: &System, mid: MessageId) -> Option<Result<TradeReceipt, LaunchpadError>> {
    assert!(step_one(system));
    for _ in 0..103 {
        system.run_next_block_with_allowance(1);
    }
    let mut answer = None;
    for _ in 0..8 {
        let res = system.run_next_block();
        if let Some(l) = res.log().iter().find(|l| l.reply_to() == Some(mid)) {
            answer = decode_reply::<Result<TradeReceipt, LaunchpadError>>("Launchpad", "Sell", l.payload()).ok();
        }
    }
    answer
}

/// Inverted (S1, RCC-13). The proof had a holder send tokens straight to the launchpad, then an
/// account holding none "sold" that amount; the token refused, the reply came after the
/// timeout, and `Reconcile`, which read the launchpad's token balance, paid the attacker for
/// tokens it never delivered. `Reconcile` now reads the token's `LastAdminSeq`, which only the
/// trade's own transfer sets: the undelivered sell is reverted and the attacker gets nothing. A
/// delivered sell whose reply timed out is still committed and paid.
#[tokio::test]
async fn recheck_c_rcc13_a_sell_never_delivered_is_paid_from_donated_tokens() {
    const ATTACKER: u64 = 777;
    let h = setup().await;
    let system = h.system();
    system.mint_to(ATTACKER, vara(1_000));
    let token = h.launch("Gift One", "GFT").await;
    let bought = h.buy(token, BUYER, vara(200)).await;
    let donated = bought.tokens / U256::from(2u32);
    let reply = call_raw(system, token, BUYER, encode_call("Vft", "Transfer", (h.launchpad_id, donated)), 0);
    assert_eq!(decode_reply::<bool>("Vft", "Transfer", &reply), Ok(true));
    let info = h.info(token).await;
    assert_eq!(vft_balance(system, token, h.launchpad_id), info.real_remaining + info.pool_tokens + donated);

    let before = h.balance(ATTACKER);
    let mid = send(&h, ATTACKER, "Sell", (token, donated, 0u128, u32::MAX), 300 * GIGA, 0);
    assert_eq!(stall_past_the_timeout(system, mid), Some(Err(LaunchpadError::TradeStuck)));
    let committed = h.svc().reconcile(token).with_params(|p| p.with_actor_id(actor(ATTACKER))).await.unwrap().unwrap();
    system.run_to_block(system.block_height() + 2);
    let gained = h.balance(ATTACKER) as i128 - before as i128;
    println!("RECHECK RCC-13 (S1): reconcile committed = {committed}; the attacker delivered 0 tokens and is up {gained} planck (gas only)");
    assert!(!committed, "an undelivered sell must be reverted");
    assert!(gained <= 0);
    assert_eq!(h.svc().pending_payout(token, actor(ATTACKER)).await.unwrap(), 0);
    let info = h.info(token).await;
    assert_eq!(vft_balance(system, token, h.launchpad_id), info.real_remaining + info.pool_tokens + donated, "the donation is untouched");
    assert!(h.program_balance() >= h.liabilities().await + ED);

    // A real seller whose reply times out: committed and paid.
    let left = vft_balance(system, token, actor(BUYER));
    assert!(vft_approve(system, token, BUYER, h.launchpad_id, left));
    let quote = h.svc().quote_sell(token, left).await.unwrap().amount_out;
    let before = h.balance(BUYER);
    let mid = send(&h, BUYER, "Sell", (token, left, 0u128, u32::MAX), 300 * GIGA, 0);
    assert_eq!(stall_past_the_timeout(system, mid), Some(Err(LaunchpadError::TradeStuck)));
    assert!(vft_balance(system, token, actor(BUYER)).is_zero(), "the tokens moved");
    let committed = h.svc().reconcile(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap().unwrap();
    system.run_to_block(system.block_height() + 2);
    assert!(committed, "a delivered sell must be committed");
    // Paid the quote, less the seller's gas for the approval and the 300 Ggas sell that stalled.
    // G4: the larger code of the stricter name rules and of the G3 fixes put that gas just over
    // the old allowance of 1 VARA (1.009 VARA), so the allowance is 2 VARA (the attacker above
    // pays 1.94 VARA).
    assert!(h.balance(BUYER) as i128 - before as i128 > quote.low_u128() as i128 - vara(2) as i128);
    assert!(h.program_balance() >= h.liabilities().await + ED);
}

/// RCC-13, the token's side: `TransferSeq` / `TransferFromSeq` are for an admin, take only a
/// sequence number above the last one recorded, record it only when tokens move, and
/// `TransferFromSeq` with `whole_balance` moves nothing unless it is the whole balance.
#[tokio::test]
async fn rcc13_the_tokens_sequence_routes() {
    let system = System::new();
    system.mint_to(ADMIN, vara(1_000));
    system.mint_to(BUYER, vara(1_000));
    let token = deploy_plain_token(&system, 7_000, ADMIN);
    let id = token.id();
    let run = |from: u64, method: &str, payload: Vec<u8>| -> Option<bool> {
        let mid = token.send_bytes(from, payload);
        let res = system.run_next_block();
        if !res.succeed.contains(&mid) {
            return None;
        }
        let log = res.log().iter().find(|l| l.reply_to() == Some(mid))?;
        decode_reply::<bool>("Vft", method, log.payload()).ok()
    };
    let last = || query::<u64>(&system, id, "Vft", "LastAdminSeq", ());
    assert_eq!(last(), 0);
    assert_eq!(run(ADMIN, "TransferSeq", encode_call("Vft", "TransferSeq", (actor(BUYER), tokens(10), 5u64))), Some(true));
    assert_eq!(last(), 5);
    assert_eq!(run(ADMIN, "TransferSeq", encode_call("Vft", "TransferSeq", (actor(BUYER), tokens(1), 5u64))), None, "a repeated seq");
    assert_eq!(run(ADMIN, "TransferSeq", encode_call("Vft", "TransferSeq", (actor(BUYER), tokens(1), 4u64))), None, "an older seq");
    assert_eq!(run(BUYER, "TransferSeq", encode_call("Vft", "TransferSeq", (actor(ADMIN), tokens(1), 9u64))), None, "not an admin");
    assert_eq!(last(), 5);
    // Whole balance only: a partial pull moves nothing and records nothing.
    assert_eq!(run(BUYER, "Approve", encode_call("Vft", "Approve", (actor(ADMIN), tokens(10)))), Some(true));
    let pull = |value: U256, seq: u64| encode_call("Vft", "TransferFromSeq", (actor(BUYER), actor(ADMIN), value, seq, true));
    assert_eq!(run(ADMIN, "TransferFromSeq", pull(tokens(4), 6)), Some(false));
    assert_eq!(vft_balance(&system, id, actor(BUYER)), tokens(10));
    assert_eq!(last(), 5);
    assert_eq!(run(ADMIN, "TransferFromSeq", pull(tokens(10), 6)), Some(true));
    assert_eq!(vft_balance(&system, id, actor(BUYER)), U256::zero());
    assert_eq!(last(), 6);
}

// =============================================================================== RCF-03 (interface)

/// RCF-03, the contract side (stream S1 owns the interface batch): a launch names the highest
/// launch fee it accepts and the terms version it was shown. A raised fee or any applied config
/// change refuses it (`LaunchTermsChanged`) and the value comes back.
#[tokio::test]
async fn rcf03_a_launch_is_refused_when_its_terms_changed() {
    let h = setup_with(|c| c.launch_fee_vara = vara(5)).await;
    let system = h.system();
    let v0 = h.refresh_terms().await;
    let attempt = |max_fee: u128, version: u32, value: u128, n: u32| {
        let (name, symbol) = label("Terms", n);
        let payload = encode_call("Launchpad", "Launch", (meta(&name, &symbol), [0u8; 32], U256::zero(), max_fee, version));
        let program = system.get_program(h.launchpad_id).unwrap();
        let mid = program.send_bytes_with_gas(CREATOR, payload, 300 * GIGA, value);
        let res = system.run_next_block();
        (res.succeed.contains(&mid), res)
    };
    system.mint_to(CREATOR, vara(1_000));
    let before = h.balance(CREATOR);
    let (ok, _) = attempt(vara(5) - 1, v0, vara(5), 0);
    assert!(!ok, "a fee above the launch's maximum");
    let (ok, _) = attempt(vara(5), v0 + 1, vara(5), 1);
    assert!(!ok, "a terms version that is not the current one");
    assert!(before - h.balance(CREATOR) < vara(1), "the value came back (gas only)");
    h.admin_change(AdminChange::LaunchFee(vara(7))).await;
    let v1 = h.svc().terms_version().await.unwrap();
    assert_ne!(v1, v0);
    let (ok, _) = attempt(vara(10), v0, vara(7), 2);
    assert!(!ok, "a launch shown the old terms");
    let (ok, _) = attempt(vara(7), v1, vara(7), 3);
    assert!(ok, "a launch shown the current terms");
    assert_eq!(h.svc().launch_count().await.unwrap(), 1);
}

/// BTB-01 / BTB-02: under-funded buys swept across the gas window where the first execution
/// sends its token call but cannot pay the reply deposit, about 500 times. With the vendored
/// gstd signal cleanups and the `wire::call` deposit trap, none of them may leave a trade stuck,
/// and a bystander's buy must not get dearer (no signal-table growth).
#[tokio::test]
async fn btb01_underfunded_buys_leave_no_stuck_trade_or_signal_growth() {
    let h = setup().await;
    let system = h.system();
    let token = h.launch("Starved Buys", "STB").await;
    h.buy(token, BUYER, vara(50)).await;
    let bystander = |who: u64| {
        system.mint_to(who, vara(100));
        let mid = send(&h, who, "Buy", (token, U256::zero(), u32::MAX), 100 * GIGA, vara(1));
        let res = system.run_next_block();
        assert!(matches!(reply_of::<TradeReceipt>(&res, mid, "Buy"), Some(Ok(_))), "bystander buy failed");
        res.gas_burned.get(&mid).copied().unwrap_or(0)
    };
    let before = bystander(32_000_001);
    let attacker = 32_000_002u64;
    system.mint_to(attacker, vara(10_000));
    let mut gas = 5 * GIGA;
    for _ in 0..500 {
        send(&h, attacker, "Buy", (token, U256::zero(), u32::MAX), gas, vara(1));
        system.run_next_block();
        assert_ne!(slot(&h, token).await, Some(true), "an under-funded buy at {gas} gas left the trade stuck");
        gas += GIGA / 10;
    }
    system.run_to_block(system.block_height() + 2);
    let after = bystander(32_000_003);
    assert!(after <= before + GIGA / 2, "bystander buy gas climbed from {before} to {after}");
}
