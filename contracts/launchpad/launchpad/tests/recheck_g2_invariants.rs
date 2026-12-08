//! G2 (2026-12-05): the re-check's model-based invariant fuzz (`recheck_c_invariants.rs`, slice C
//! of the 2026-12-04 re-check), ported onto the integrated branch and extended with the actions
//! the fixes added:
//! - dust sells: `SellBelowExistentialDeposit` for a partial sale whose proceeds are below the
//!   existential deposit (its `min_amount` checked against an independent mirror), a full exit
//!   parked instead, `ClaimAllPayouts`, and `PayoutsOf` compared with the model;
//! - a `Graduate` starved at random gas (1 to 700 Ggas) at any step;
//! - a third party holding the RivrDEX pair: a dust `AddLiquidity` sent through forwarding
//!   programs in the same block as the launch's own step (the `recheck_a_veto.rs` pattern), its
//!   own `CreatePair` before the launch looks for the pair, and a holder's direct deposit;
//! - wVARA replies that arrive after the launchpad's reply timeout, for a wrap and for an unwind's
//!   burn, with a `Graduate` sent while the reply is still due (the pending-reply guard), and the
//!   re-wrap after a half-finished unwind;
//! - wVARA paused at a wrap (a retry, no clock), an approval or a deposit (a failure), an unwind;
//! - `Reclaim` with RivrDEX returning a kept pool in full, in part or late
//!   (`Harness::rivrdex_refund_pool`), then `ClaimReclaimed` and `ReclaimedOwed`;
//! - the listing deadline: one block before it `Unwind` is still refused (unless the launch's own
//!   failure timed out); from it, `Graduate` before the deposit panics `ListingDeadlinePassed`
//!   and anyone may `Unwind`;
//! - `AdminChange::Graduation`, changes the configuration must refuse, an early `ApplyChange`,
//!   `CancelChange`, a second `ApplyChange`, and `Launch` naming stale terms (`LaunchTermsChanged`).
//!
//! The original actions stay: launch (fee, first buy, anti-snipe and creator caps), buy, sell,
//! claims, graduation steps, a deferred LP burn, forced failures, several launches in one block,
//! admin changes through the timelock and the buy pause, stuck trades settled by `Reconcile`, a
//! deposit stalled inside the pair (`Stuck`), wVARA and curve-token donations.
//!
//! After EVERY step:
//!   I1  program balance - ED >= total_liabilities (and `FreeBalance` is exactly the difference:
//!       every fourth step and at the end, as each view costs a query)
//!   I2  the launchpad's wVARA == pools wrapped and not deposited + donations + returned pools
//!       not yet reclaimed, plus the pools of deposits still outstanding (each in or out)
//!   I6  program balance == model balance, to the planck; no tracked account moved but the actors
//!   books: total_liabilities == escrows + fees + parked payouts + reclaimed VARA still owed
//!   own books: each launch's escrow, creator fees and protocol fees equal the model's, which
//!       moves them only by that launch's own operations (one launch never spends another's)
//!   frozen terms: no admin change reaches a live launch's fees, caps, timeouts or treasury
//!   curve relations per state; token inventory; creator cap; quotes equal execution
//!   `PayoutsOf` for every user equals the model (every fourth step, at each `ClaimAllPayouts`
//!       and at the end); `ReclaimedOwed` equals the mirror
//!   no lock or trade left over; events: a launch whose state or step moved under a message the
//!       harness sent raw emitted `GraduationStateChanged` / `GraduationStep` for it
//! At the end of a sequence every launch is driven to Trading, Graduated or Aborted (no dead
//! end), deferred LP burns are completed, everyone exits and claims, and what is left is reported.
//!
//! Size: G2_SEEDS sequences per worker (default 3) x 8 workers, G2_STEPS steps each (default 60),
//! so a plain `cargo test --release` runs this file in about a minute. Larger runs are opt-in,
//! e.g. `G2_SEEDS=125 G2_STEPS=60` (1000 sequences). G2_MODE pins the weighting (0 trading,
//! 1 graduations, 2 stalls; default seed % 3), G2_BASE offsets the seeds, G2_VERBOSE prints each
//! stall's and collision's outcome, G2_PROFILE the seconds spent per op.
mod common;

use common::*;
use launchpad_app::{
    curve,
    wire::{decode_reply, encode_call},
};
use launchpad_client::{
    launchpad::Launchpad as _, AdminChange, Config, GasConfig, GradStep, GraduationTerms, Launch, LaunchState, LaunchpadError, Side,
    TradeReceipt,
};
use sails_rs::{
    client::GtestParams,
    gtest::{constants::EXISTENTIAL_DEPOSIT as ED, BlockRunResult, Program},
    prelude::*,
};
use std::collections::{BTreeMap, BTreeSet};

const USERS: [u64; 5] = [CREATOR, BUYER, BUYER2, 21, 22];
const TREASURY2: u64 = 902;
/// Sends the third party's messages (forwarders, `CreatePair`); never tracked.
const ATTACKER: u64 = 77;
/// Sends the raw `Graduate` / `Unwind` messages of starved, stalled and colliding steps; never
/// tracked, so a late gas refund cannot look like a balance change.
const RUNNER: u64 = 78;
const GIGA: u64 = 1_000_000_000;
/// Upper bound on what gtest bills one acting account for gas in a single step.
const GAS_TOL: u128 = 8 * UNITS;
/// A whole graduation step (pair creation, add-liquidity) burns far more gas than a trade.
const GRAD_GAS_TOL: u128 = 80 * UNITS;
/// Late gas refunds from an account's earlier messages: 0.001 VARA at most.
const BYSTANDER_TOL: i128 = 1_000_000_000;
/// wVARA each forwarding program holds for the dust `AddLiquidity` (`recheck_a_veto.rs`).
const DUST: u32 = 1_000;
const PROXIES: u64 = 34;
const BPS: u128 = 10_000;
/// The longest jump to a listing deadline the fuzzer makes (empty blocks cost run time).
const MAX_DEADLINE_JUMP: u32 = 45_000;

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn below(&mut self, n: u128) -> u128 {
        if n == 0 {
            return 0;
        }
        (((self.next() as u128) << 64) | self.next() as u128) % n
    }
    fn range(&mut self, lo: u128, hi: u128) -> u128 {
        lo + self.below(hi - lo + 1)
    }
    fn pick<T: Copy>(&mut self, xs: &[T]) -> T {
        xs[self.below(xs.len() as u128) as usize]
    }
}

#[derive(Clone, Debug)]
struct Plan {
    gross_used: u128,
    refund: u128,
    fee: u128,
    net: u128,
    tokens_out: U256,
    completes: bool,
}

/// Independent mirror of `service.rs::plan_buy`.
fn plan_buy(l: &Launch, gross: u128) -> Plan {
    let split = curve::split_fee(gross, l.fee_bps, l.creator_fee_bps);
    let out = curve::buy_tokens_out(l.virtual_vara, l.virtual_tokens, U256::from(split.net));
    if out < l.real_remaining {
        return Plan {
            gross_used: gross,
            refund: 0,
            fee: split.fee,
            net: split.net,
            tokens_out: out,
            completes: false,
        };
    }
    let need = curve::buy_cost_for_tokens(l.virtual_vara, l.virtual_tokens, l.real_remaining);
    let need = need.min(U256::from(split.net)).low_u128();
    let gross_used = curve::gross_for_net(need, l.fee_bps).min(gross);
    let split = curve::split_fee(gross_used, l.fee_bps, l.creator_fee_bps);
    Plan {
        gross_used,
        refund: gross - gross_used,
        fee: split.fee,
        net: split.net,
        tokens_out: l.real_remaining,
        completes: true,
    }
}

/// Mirror of `service.rs::sell_payout` + the `sell` checks before the transfer: (gross, net,
/// fee), or None when the contract must refuse the amount.
fn plan_sell(l: &Launch, amount: U256) -> Option<(u128, u128, u128)> {
    if amount.is_zero() {
        return None;
    }
    if l.state == LaunchState::Aborted {
        let sold = l.curve_supply - l.real_remaining;
        if amount > sold {
            return None;
        }
        let gross = (U256::from(l.escrow) * amount / sold).low_u128();
        return (gross > 0).then_some((gross, gross, 0));
    }
    let gross = curve::sell_vara_out(l.virtual_vara, l.virtual_tokens, amount);
    if gross > U256::from(l.escrow) {
        return None;
    }
    let split = curve::split_fee(gross.low_u128(), l.fee_bps, l.creator_fee_bps);
    (split.net > 0).then_some((gross.low_u128(), split.net, split.fee))
}

/// Independent mirror of `service.rs::min_sell_for_net`: the fewest tokens whose sale nets `net`.
fn min_sell_for_net(l: &Launch, net: u128) -> Option<U256> {
    let sold = l.curve_supply - l.real_remaining;
    let ceil_div = |a: U256, b: U256| (a + b - U256::one()) / b;
    if l.state == LaunchState::Aborted {
        if l.escrow == 0 {
            return None;
        }
        let amount = ceil_div(U256::from(net) * sold, U256::from(l.escrow));
        return (amount <= sold).then_some(amount);
    }
    let gross = U256::from(curve::gross_for_net(net, l.fee_bps));
    if gross > U256::from(l.escrow) || l.virtual_vara <= gross {
        return None;
    }
    let amount = ceil_div(gross * l.virtual_tokens, l.virtual_vara - gross);
    (amount <= sold).then_some(amount)
}

fn bps_of(supply: U256, bps: u16) -> U256 {
    supply * U256::from(bps) / U256::from(10_000u32)
}

/// The step `graduate` will run and what it answers when it succeeds.
fn effective_step(l: &Launch) -> Option<(GradStep, GradStep)> {
    match l.state {
        LaunchState::Ready => Some((GradStep::WrapVara, GradStep::FindOrCreatePair)),
        LaunchState::Graduating | LaunchState::Failed => {
            if rewrap(l) {
                // A re-wrap after a half-finished unwind: answers the step the launch is at.
                Some((GradStep::WrapVara, l.step.clone()))
            } else {
                Some((l.step.clone(), next_step(&l.step)))
            }
        }
        _ => None,
    }
}

fn rewrap(l: &Launch) -> bool {
    matches!(l.state, LaunchState::Graduating | LaunchState::Failed) && l.step != GradStep::WrapVara && !l.wrapped && !l.liquidity_added
}

fn next_step(s: &GradStep) -> GradStep {
    use GradStep::*;
    match s {
        WrapVara => FindOrCreatePair,
        FindOrCreatePair => ApproveToken,
        ApproveToken => ApproveWvara,
        ApproveWvara => AddLiquidity,
        AddLiquidity => BurnLp,
        BurnLp => UnlockTransfers,
        UnlockTransfers => RevokeMinter,
        RevokeMinter => RevokeBurner,
        RevokeBurner => RevokeAdmin,
        RevokeAdmin => Settle,
        Settle | Done => Done,
    }
}

fn before_deposit(s: &GradStep) -> bool {
    matches!(
        s,
        GradStep::WrapVara | GradStep::FindOrCreatePair | GradStep::ApproveToken | GradStep::ApproveWvara | GradStep::AddLiquidity
    )
}

fn uses_wvara(s: &GradStep) -> bool {
    matches!(s, GradStep::WrapVara | GradStep::AddLiquidity)
}

/// Mirror of `Launch::is_unwindable`.
fn is_unwindable(l: &Launch) -> bool {
    before_deposit(&l.step) && !l.liquidity_added && l.pre_add_balances.is_none()
}

/// Mirror of `Launch::listing_deadline_passed`.
fn deadline_passed(l: &Launch, now: u32) -> bool {
    now >= l.ready_at.saturating_add(l.listing_deadline_blocks)
}

/// Mirror of `Launch::unwind_allowed` (OD-3, OD-4).
fn unwind_allowed(l: &Launch, now: u32) -> bool {
    let since = |wait: u32| l.failed_since.is_some_and(|at| now >= at.saturating_add(wait));
    match l.state {
        LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed => {
            is_unwindable(l) && ((l.state == LaunchState::Failed && since(l.graduation_timeout_blocks)) || deadline_passed(l, now))
        }
        LaunchState::Stuck => l.pool_written_off == 0 || since(l.stuck_timeout_blocks),
        _ => false,
    }
}

/// Why `graduate` panics at block `now`, from the record alone (no wVARA reply is due at rest).
fn grad_refusal(l: &Launch, now: u32) -> Option<&'static str> {
    if l.state == LaunchState::Graduated {
        return None;
    }
    if l.busy.is_some() {
        return Some("TradeInProgress");
    }
    if l.lock && now < l.lock_expires_at {
        return Some("GraduationInProgress");
    }
    match l.state {
        LaunchState::Ready | LaunchState::Graduating => {}
        LaunchState::Failed if !l.fail_retryable => return Some("NotRetryable"),
        LaunchState::Failed => {}
        _ => return Some("NotGraduating"),
    }
    if deadline_passed(l, now) && is_unwindable(l) {
        return Some("ListingDeadlinePassed");
    }
    None
}

/// What a refused or starved message must leave exactly as it found it.
type Core = (LaunchState, GradStep, u128, bool, bool, Option<u32>, bool, u128);
fn core(l: &Launch) -> Core {
    (
        l.state.clone(),
        l.step.clone(),
        l.escrow,
        l.wrapped,
        l.liquidity_added,
        l.failed_since,
        l.pair_created_by_us,
        l.pool_written_off,
    )
}

/// A launch's terms, frozen at creation: no admin change may reach them.
#[derive(Clone, PartialEq, Debug)]
struct Frozen {
    fees: (u16, u16, u128, u128, u16, u128),
    caps: (u32, U256, U256),
    waits: (u32, u32, u32),
    treasury: ActorId,
    curve: (U256, U256, U256, U256),
}

fn frozen(l: &Launch) -> Frozen {
    Frozen {
        fees: (
            l.fee_bps,
            l.creator_fee_bps,
            l.graduation_fee,
            l.pair_creation_fee,
            l.graduation_creator_share_bps,
            l.launch_fee,
        ),
        // `LaunchInfo` gives the window's end as of now, moved by pauses (G3 N-4); `check`
        // compares it with the model's window (the length frozen at the launch, pauses added).
        caps: (0, l.snipe_max_tokens, l.creator_max_tokens),
        waits: (l.graduation_timeout_blocks, l.listing_deadline_blocks, l.stuck_timeout_blocks),
        treasury: l.addrs.treasury,
        curve: (l.v0, l.t0, l.curve_supply, l.pool_tokens),
    }
}

fn fresh_params(c: &Config) -> Option<curve::CurveParams> {
    let net = curve::split_fee(c.raise_target_vara, c.fee_bps, c.creator_fee_bps).net;
    let pool = net.checked_sub(c.graduation_fee_vara)?;
    curve::derive_params(U256::from(net), U256::from(pool), c.curve_supply, c.total_supply - c.curve_supply)
}

/// Independent mirror of the parts of `validate_config` the fuzzer's admin changes can break.
fn config_ok(c: &Config) -> bool {
    const MAX_WAIT: u32 = 30 * 28_800;
    let Some(params) = fresh_params(c) else { return false };
    let min_net = curve::split_fee(c.min_trade_vara, c.fee_bps, c.creator_fee_bps).net;
    let t = &c.graduation;
    c.creator_fee_bps <= c.fee_bps
        && c.fee_bps <= 300
        && c.graduation_fee_vara <= c.raise_target_vara / 10_000 * 2_500
        && c.graduation_fee_vara >= c.pair_creation_fee_vara
        && c.min_free_balance >= ED
        && c.min_free_balance <= vara(1_000)
        && c.min_trade_vara > 0
        && c.min_trade_vara <= vara(100)
        && c.raise_target_vara >= vara(100)
        && (600..=86_400).contains(&c.graduation_timeout_blocks)
        && c.launch_fee_vara <= vara(100)
        && (c.launch_fee_vara == 0 || c.launch_fee_vara >= ED)
        && c.snipe_window_blocks <= 1_200
        && (10..=10_000).contains(&c.snipe_max_buy_bps)
        && c.creator_max_bps <= 10_000
        && c.creator_max_bps >= c.snipe_max_buy_bps
        && (600..=MAX_WAIT).contains(&t.listing_deadline_blocks)
        && t.stuck_timeout_blocks > c.graduation_timeout_blocks
        && t.stuck_timeout_blocks <= MAX_WAIT
        && (43..=3_013).contains(&t.pair_settle_blocks)
        && curve::buy_tokens_out(params.v0, params.t0, U256::from(min_net)) <= bps_of(c.curve_supply, c.snipe_max_buy_bps)
}

/// Mirror of `service.rs::apply_to_config`.
fn apply_change_to(c: &mut Config, change: &AdminChange) {
    match change.clone() {
        AdminChange::RaiseTarget(v) => c.raise_target_vara = v,
        AdminChange::Treasury(t) => c.addrs.treasury = t,
        AdminChange::Gas(g) => c.gas = g,
        AdminChange::Fees {
            fee_bps,
            creator_fee_bps,
            graduation_fee_vara,
        } => {
            c.fee_bps = fee_bps;
            c.creator_fee_bps = creator_fee_bps;
            c.graduation_fee_vara = graduation_fee_vara;
        }
        AdminChange::Limits {
            min_trade_vara,
            min_free_balance,
            graduation_timeout_blocks,
            launch_cooldown_blocks,
        } => {
            c.min_trade_vara = min_trade_vara;
            c.min_free_balance = min_free_balance;
            c.graduation_timeout_blocks = graduation_timeout_blocks;
            c.launch_cooldown_blocks = launch_cooldown_blocks;
        }
        AdminChange::LaunchPolicy {
            graduation_creator_share_bps,
            max_launches_per_day,
        } => {
            c.graduation_creator_share_bps = graduation_creator_share_bps;
            c.max_launches_per_day = max_launches_per_day;
        }
        AdminChange::LaunchFee(v) => c.launch_fee_vara = v,
        AdminChange::AntiSnipe {
            snipe_window_blocks,
            snipe_max_buy_bps,
            creator_max_bps,
        } => {
            c.snipe_window_blocks = snipe_window_blocks;
            c.snipe_max_buy_bps = snipe_max_buy_bps;
            c.creator_max_bps = creator_max_bps;
        }
        AdminChange::Graduation(t) => c.graduation = t,
        AdminChange::Admin(_) => {}
    }
}

/// A name and symbol whose look-alike keys are unique per `n` and never reserved.
fn unique(n: u32) -> (String, String) {
    const ALPHABET: &[u8] = b"abcdefgjkpqstuxyz";
    let mut s = String::from("zq");
    let mut n = n;
    for _ in 0..3 {
        s.push(ALPHABET[(n % 17) as usize] as char);
        n /= 17;
    }
    let symbol = s.to_uppercase();
    (format!("Fuzz {s}"), symbol)
}

/// The events `program` emitted in `results` whose name is `name`, as their encoded fields.
fn events_named(results: &[BlockRunResult], program: ActorId, name: &str) -> Vec<Vec<u8>> {
    let mut prefix = String::from("Launchpad").encode();
    prefix.extend(String::from(name).encode());
    results
        .iter()
        .flat_map(|r| r.log().iter())
        .filter(|log| log.source() == program && log.destination() == ActorId::zero())
        .filter_map(|log| log.payload().strip_prefix(prefix.as_slice()).map(<[u8]>::to_vec))
        .collect()
}

fn reply_in(results: &[BlockRunResult], mid: MessageId) -> Option<Vec<u8>> {
    results
        .iter()
        .flat_map(|r| r.log().iter())
        .find(|l| l.reply_to() == Some(mid))
        .map(|l| l.payload().to_vec())
}

fn trapped(results: &[BlockRunResult], mid: MessageId) -> bool {
    results.iter().any(|r| r.failed.contains(&mid))
}

fn answered(results: &[BlockRunResult], mid: MessageId) -> bool {
    reply_in(results, mid).is_some() || trapped(results, mid)
}

struct ML {
    token: ActorId,
    creator: u64,
    held: BTreeMap<u64, U256>,
    /// Curve tokens holders sent straight to the launchpad.
    donated: U256,
    k: U256,
    graduated_checked: bool,
    /// Went through a deposit stalled inside the pair: its token inventory is the pair's to say,
    /// and its graduation answers are taken as they come.
    irregular: bool,
    /// The launch's own books, moved only by its own operations.
    escrow: u128,
    creator_fees: u128,
    protocol_fees: u128,
    frozen: Frozen,
    pair: ActorId,
    /// The LP token of its pair is paused by RivrDEX's admin (a deferred burn waits for it).
    lp_paused: bool,
    /// wVARA of the written-off pool still inside the pair, and returned but not reclaimed.
    stray: u128,
    returned: u128,
    /// Tokens each holder redeemed while the reclaim pot was open, and what it was paid of it.
    redeemed: BTreeMap<u64, U256>,
    reclaim_paid: BTreeMap<u64, u128>,
    reclaim_paid_total: u128,
    /// The anti-snipe window: its start, its length, the pause clock at the launch, and what
    /// each wallet bought inside it (G3 N-4).
    created_at: u32,
    window: u32,
    pause_at_launch: u64,
    window_bought: BTreeMap<ActorId, U256>,
}

macro_rules! stats {
    ($($f:ident),* $(,)?) => {
        #[derive(Default, Debug, Clone)]
        struct Stats {
            $($f: u128,)*
            max_gas_billed: u128,
        }
        impl Stats {
            fn add(&mut self, o: &Stats) {
                $( self.$f += o.$f; )*
                self.max_gas_billed = self.max_gas_billed.max(o.max_gas_billed);
            }
        }
    };
}

stats!(
    sequences,
    steps,
    checks,
    buys,
    sells,
    redemptions,
    full_exits_parked,
    dust_refusals,
    parked_refunds,
    rejected,
    cap_refusals,
    claims,
    claim_all,
    launches,
    launch_refusals,
    terms_changed_refusals,
    launch_fees_paid,
    grad_steps,
    deposit_retries,
    graduated,
    paused_wrap_retries,
    forced_failures,
    unwinds,
    deadline_refusals,
    deadline_unwinds,
    concurrent_blocks,
    admin_changes,
    admin_refused,
    admin_cancelled,
    graduation_term_changes,
    pauses,
    stuck_trades,
    reconciled_commit,
    reconciled_revert,
    stalled_deposits,
    stuck_pools,
    stuck_unwinds,
    pools_returned,
    reclaims,
    reclaim_refused,
    reclaimed_vara,
    reclaim_took_donation,
    reclaim_cross_launch,
    reclaim_claims,
    deferred_lp,
    deferred_lp_burned,
    donations,
    quote_checks,
    sold_out,
    starved_grads,
    starved_progress,
    starved_noop,
    starved_deposit_pending,
    vetoes,
    veto_deposits,
    veto_retries,
    veto_deferred,
    third_party_pairs,
    direct_pair_calls,
    wvara_reply_stalls,
    unwind_reply_stalls,
    unwind_query_stalls,
    stall_missed,
    pending_reply_guards,
    rewraps,
    drain_graduations,
    drain_unwinds,
    stranded_dust,
    stranded_escrow,
    stranded_escrow_no_tokens,
    stranded_wvara,
);

struct World {
    h: Harness,
    seed: u64,
    rng: Rng,
    launches: Vec<ML>,
    /// Expected program balance, to the planck.
    bal: u128,
    /// Expected parked payouts: (launch token bytes, user) -> amount (token zero: a refund).
    pending: BTreeMap<([u8; 32], u64), u128>,
    cfg: Config,
    /// The launchpad's `TermsVersion`, as the model counts it (RCF-03).
    terms_version: u32,
    paused: bool,
    /// The pause clock (G3 N-4): when the current pause began, and the blocks of ended pauses.
    paused_since: Option<u32>,
    paused_blocks: u64,
    /// wVARA sent to the launchpad by users and never booked to a launch.
    wvara_donated: u128,
    /// 0: mostly trading; 1: mostly graduations, many in one block; 2: stalls and stuck pools.
    mode: u64,
    force_stall_msgs: Option<u32>,
    names: u32,
    proxies: Vec<ActorId>,
    proxy_pairs: BTreeSet<[u8; 32]>,
    stats: Stats,
    /// Seconds spent per op (and in `check`, last), printed with G2_PROFILE.
    op_secs: [f64; 19],
    trace: Vec<String>,
}

impl Drop for World {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!(
                "=== G2 fuzz failure: seed {} mode {} after {} steps; last ops:",
                self.seed, self.mode, self.stats.steps
            );
            for line in self.trace.iter().rev().take(40).rev() {
                eprintln!("    {line}");
            }
        }
    }
}

type Snap = Vec<(u64, u128)>;

impl World {
    async fn new(seed: u64) -> Self {
        let mut rng = Rng::new(seed ^ 0xA5A5);
        // The launch terms, different in every sequence.
        let launch_fee = rng.pick(&[0u128, 0, vara(2), vara(10)]);
        let snipe_window = rng.pick(&[0u32, 0, 40, 400]);
        let snipe_bps = rng.pick(&[150u16, 500, 2_000, 10_000]);
        // The creator cap may not be below the anti-snipe cap (validate_config).
        let creator_bps = rng.pick(&[300u16, 2_000, 10_000, 10_000]).max(snipe_bps);
        // Graduation terms (OD-3, OD-4): a short listing deadline makes it the common exit.
        let listing = rng.pick(&[600u32, 5_000, 40_000, LISTING_DEADLINE]);
        let stuck = rng.pick(&[1_500u32, STUCK_TIMEOUT, 30_000]);
        let settle = rng.pick(&[PAIR_SETTLE, PAIR_SETTLE, 600]);
        let h = setup_with(|c| {
            c.launch_fee_vara = launch_fee;
            c.snipe_window_blocks = snipe_window;
            c.snipe_max_buy_bps = snipe_bps;
            c.creator_max_bps = creator_bps;
            c.graduation = GraduationTerms {
                listing_deadline_blocks: listing,
                stuck_timeout_blocks: stuck,
                pair_settle_blocks: settle,
            };
        })
        .await;
        for u in [21u64, 22, ATTACKER, RUNNER] {
            h.system().mint_to(u, vara(1_000_000));
        }
        let bal = h.program_balance();
        let cfg = h.svc().config().await.unwrap();
        let terms_version = h.refresh_terms().await;
        let mut w = World {
            h,
            seed,
            rng: Rng::new(seed),
            launches: Vec::new(),
            bal,
            pending: BTreeMap::new(),
            cfg,
            terms_version,
            paused: false,
            paused_since: None,
            paused_blocks: 0,
            wvara_donated: 0,
            mode: env_u64("G2_MODE", seed % 3),
            force_stall_msgs: None,
            names: 0,
            proxies: Vec::new(),
            proxy_pairs: BTreeSet::new(),
            stats: Stats::default(),
            op_secs: [0.0; 19],
            trace: Vec::new(),
        };
        assert_eq!(w.h.liabilities().await, 0);
        let free = w.h.svc().free_balance().await.unwrap();
        assert_eq!(free + ED, bal, "value_available excludes exactly the program's own ED");
        w.stats.sequences = 1;
        w.note(format!("terms: fee {launch_fee} snipe {snipe_window}/{snipe_bps} creator {creator_bps} listing {listing} stuck {stuck} settle {settle}"));
        w
    }

    fn note(&mut self, s: String) {
        self.trace
            .push(format!("[{} @{}] {s}", self.stats.steps, self.h.system().block_height()));
    }

    fn sys(&self) -> &sails_rs::gtest::System {
        self.h.system()
    }

    fn pick_idx(&mut self, n: usize) -> usize {
        self.rng.below(n as u128) as usize
    }

    fn user(&mut self) -> u64 {
        USERS[self.pick_idx(5)]
    }

    fn snap(&self) -> Snap {
        USERS
            .iter()
            .chain([TREASURY, TREASURY2, KEEPER].iter())
            .map(|u| (*u, self.h.balance(*u)))
            .collect()
    }

    fn treasury_of(&self, l: &Launch) -> u64 {
        if l.addrs.treasury == actor(TREASURY) {
            TREASURY
        } else {
            assert_eq!(l.addrs.treasury, actor(TREASURY2));
            TREASURY2
        }
    }

    fn expect_deltas(&mut self, before: &Snap, expected: &[(u64, i128)], what: &str) {
        self.expect_deltas_tol(before, expected, what, GAS_TOL)
    }

    /// `expected`: (account, exact value delta ignoring gas). Listed accounts may additionally
    /// have paid gas (never a treasury); every other tracked account must be untouched.
    fn expect_deltas_tol(&mut self, before: &Snap, expected: &[(u64, i128)], what: &str, gas_tol: u128) {
        for (who, was) in before {
            let now = self.h.balance(*who) as i128;
            let was = *was as i128;
            match expected.iter().filter(|(u, _)| u == who).map(|(_, d)| *d).reduce(|a, b| a + b) {
                None if *who == KEEPER => assert!(
                    now <= was + BYSTANDER_TOL && was - now <= gas_tol as i128,
                    "{what}: keeper moved by {}",
                    now - was
                ),
                None => assert!(
                    (0..=BYSTANDER_TOL).contains(&(now - was)),
                    "{what}: bystander {who} balance moved by {}",
                    now - was
                ),
                Some(d) if *who == TREASURY || *who == TREASURY2 => assert_eq!(now - was, d, "{what}: treasury delta"),
                Some(d) => {
                    let gas = was + d - now;
                    assert!(
                        (-BYSTANDER_TOL..=gas_tol as i128).contains(&gas),
                        "{what}: account {who} moved by {} but expected {d} minus gas (gas would be {gas})",
                        now - was
                    );
                    self.stats.max_gas_billed = self.stats.max_gas_billed.max(gas.max(0) as u128);
                }
            }
        }
    }

    fn pending_of(&self, token: ActorId, who: u64) -> u128 {
        self.pending.get(&(token.into_bytes(), who)).copied().unwrap_or(0)
    }

    fn park(&mut self, token: ActorId, who: u64, amount: u128) {
        *self.pending.entry((token.into_bytes(), who)).or_default() += amount;
    }

    /// The model's `PayoutsOf(who)`: (token, parked), by token.
    fn model_payouts(&self, who: u64) -> Vec<(ActorId, u128)> {
        let mut v: Vec<(ActorId, u128)> = self
            .pending
            .iter()
            .filter(|((_, u), a)| *u == who && **a > 0)
            .map(|((t, _), a)| (ActorId::from(*t), *a))
            .collect();
        v.sort_by_key(|(t, _)| t.into_bytes());
        v
    }

    async fn info(&self, i: usize) -> Launch {
        self.h.info(self.launches[i].token).await
    }

    /// Height of the block the next message sent will execute in.
    fn next_block(&self) -> u32 {
        self.sys().block_height() + 1
    }

    /// Blocks buys were paused in all, up to block `at` (G3 N-4).
    fn pause_clock(&self, at: u32) -> u64 {
        self.paused_blocks + self.paused_since.map_or(0, |since| u64::from(at.saturating_sub(since)))
    }

    /// Records a pause or resume executed in block `at`.
    fn note_pause(&mut self, paused: bool, at: u32) {
        match (self.paused, paused) {
            (false, true) => self.paused_since = Some(at),
            (true, false) => {
                let since = self.paused_since.take().expect("a pause began");
                self.paused_blocks += u64::from(at - since);
            }
            _ => {}
        }
        self.paused = paused;
    }

    /// The block launch `i`'s anti-snipe window ends (exclusive) as of block `at`: its clock
    /// stops while buys are paused.
    fn window_end(&self, i: usize, at: u32) -> u32 {
        let ml = &self.launches[i];
        let paused = self.pause_clock(at) - ml.pause_at_launch;
        ml.created_at + ml.window + paused as u32
    }

    fn index_of(&self, token: ActorId) -> usize {
        self.launches.iter().position(|m| m.token == token).expect("a modelled launch")
    }

    fn wvara_held(&self) -> U256 {
        vft_balance(self.sys(), self.h.wvara, self.h.launchpad_id)
    }

    fn send_raw(&self, from: u64, method: &str, args: impl Encode, gas: u64, value: u128) -> MessageId {
        self.sys()
            .get_program(self.h.launchpad_id)
            .unwrap()
            .send_bytes_with_gas(from, encode_call("Launchpad", method, args), gas, value)
    }

    fn run(&self, n: u32) -> Vec<BlockRunResult> {
        (0..n).map(|_| self.sys().run_next_block()).collect()
    }

    /// Runs blocks until every message in `mids` is answered (at most `max`), then `extra` more.
    fn run_until(&self, mids: &[MessageId], max: u32, extra: u32) -> Vec<BlockRunResult> {
        let mut results = Vec::new();
        for _ in 0..max {
            results.push(self.sys().run_next_block());
            if mids.iter().all(|m| answered(&results, *m)) {
                break;
            }
        }
        results.extend(self.run(extra));
        results
    }

    /// A launch whose state or step moved under a message the harness sent raw emitted the
    /// event that says so (the keeper and the indexer follow them).
    fn check_grad_events(&self, results: &[BlockRunResult], token: ActorId, l0: &Launch, l1: &Launch, what: &str) {
        let lp = self.h.launchpad_id;
        let states: Vec<LaunchState> = events_named(results, lp, "GraduationStateChanged")
            .iter()
            .filter_map(|e| <(ActorId, LaunchState)>::decode(&mut e.as_slice()).ok())
            .filter(|(t, _)| *t == token)
            .map(|(_, s)| s)
            .collect();
        if l1.state != l0.state {
            assert!(
                states.contains(&l1.state),
                "[{what}] {:?} -> {:?} without GraduationStateChanged ({states:?})",
                l0.state,
                l1.state
            );
        }
        let steps: Vec<GradStep> = events_named(results, lp, "GraduationStep")
            .iter()
            .filter_map(|e| <(ActorId, GradStep)>::decode(&mut e.as_slice()).ok())
            .filter(|(t, _)| *t == token)
            .map(|(_, s)| s)
            .collect();
        if l1.step != l0.step && l1.state != LaunchState::Aborted {
            assert!(
                steps.contains(&l0.step),
                "[{what}] step {:?} -> {:?} without GraduationStep ({steps:?})",
                l0.step,
                l1.step
            );
        }
    }

    // ------------------------------------------------------------------ invariants

    /// Every invariant, after every step.
    async fn check(&mut self, what: &str) {
        self.stats.checks += 1;
        let liab = self.h.liabilities().await;
        let bal = self.h.program_balance();
        assert_eq!(
            bal,
            self.bal,
            "[{what}] I6: program balance {bal} != model {} (diff {})",
            self.bal,
            bal as i128 - self.bal as i128
        );
        assert!(bal >= liab + ED, "[{what}] I1: balance {bal} - ED < liabilities {liab}");
        // The per-user views cost a query each: every fourth check (and at every claim, and at
        // the end of a sequence). The liabilities, which include every parked payout, every time.
        let views = self.stats.checks.is_multiple_of(4) || what.starts_with("drain") || what.starts_with("finished");
        if views {
            let free = self.h.svc().free_balance().await.unwrap();
            assert_eq!(free, bal - ED - liab, "[{what}] free_balance view");
        }
        let mut books = 0u128;
        let mut wvara_base = 0u128;
        let mut deposits: Vec<u128> = Vec::new();
        for i in 0..self.launches.len() {
            let at = self.next_block();
            let l = self.info(i).await;
            assert_eq!(l.snipe_until, self.window_end(i, at), "[{what}] launch {i}: the window's end, pauses counted");
            let ml = &self.launches[i];
            assert_eq!(
                (l.escrow, l.creator_fees, l.protocol_fees),
                (ml.escrow, ml.creator_fees, ml.protocol_fees),
                "[{what}] launch {i}: escrow and fees differ from its own books"
            );
            assert_eq!(frozen(&l), ml.frozen, "[{what}] launch {i}: a frozen term changed");
            assert!(
                l.reclaimed >= ml.reclaim_paid_total,
                "[{what}] launch {i}: paid more reclaimed VARA than reclaimed"
            );
            books += l.escrow + l.creator_fees + l.protocol_fees + (l.reclaimed - ml.reclaim_paid_total);
            let k = l.virtual_vara * l.virtual_tokens;
            assert!(l.busy.is_none(), "[{what}] launch {i} left a trade in flight");
            assert!(
                !l.lock,
                "[{what}] launch {i} left locked (expires at {}, now {})",
                l.lock_expires_at,
                self.sys().block_height()
            );
            let on_curve = (l.virtual_vara.saturating_sub(l.v0)).low_u128();
            let sold = l.curve_supply - l.real_remaining;
            let held_total = ml.held.values().fold(U256::zero(), |a, b| a + *b);
            let pair_fee = if l.pair_created_by_us { l.pair_creation_fee } else { 0 };
            if l.state != LaunchState::Graduated {
                assert_eq!(sold, held_total + ml.donated, "[{what}] launch {i}: sold != held + donated");
                let creator_holds = ml.held.get(&ml.creator).copied().unwrap_or_default();
                assert!(
                    l.creator_bought <= l.creator_max_tokens,
                    "[{what}] creator cap exceeded on launch {i}"
                );
                // The counter follows curve trades only, so a donation leaves it above the balance.
                assert!(
                    l.creator_bought >= creator_holds,
                    "[{what}] creator_bought below the creator's balance"
                );
            }
            if l.pre_add_balances.is_some() {
                assert!(
                    l.wrapped && !l.liquidity_added && l.step == GradStep::AddLiquidity,
                    "[{what}] launch {i}: deposit outstanding out of place"
                );
            }
            match l.state {
                LaunchState::Trading => {
                    assert!(k >= ml.k, "[{what}] k decreased on launch {i}");
                    assert!(k >= l.v0 * l.t0);
                    assert_eq!(l.virtual_tokens - l.real_remaining, l.t0 - l.curve_supply, "[{what}] vt - rr");
                    assert_eq!(l.escrow, on_curve, "[{what}] escrow != vs - v0");
                    assert!(!l.wrapped && l.pool_written_off == 0 && l.reclaimed == 0);
                    let all_back = curve::sell_vara_out(l.virtual_vara, l.virtual_tokens, sold);
                    assert!(all_back <= U256::from(l.escrow), "[{what}] escrow cannot cover a full sell-back");
                }
                LaunchState::Aborted => {
                    assert!(
                        !l.wrapped && l.pre_add_balances.is_none(),
                        "[{what}] launch {i} aborted with its pool still wrapped"
                    );
                    assert!(l.sold_at_abort >= sold, "[{what}] launch {i}: sold more after the unwind");
                }
                LaunchState::Ready => {
                    assert_eq!(l.escrow, on_curve);
                    assert_eq!(l.pool_vara, l.escrow - l.graduation_fee);
                    assert!(l.real_remaining.is_zero() && !l.wrapped);
                }
                LaunchState::Graduating | LaunchState::Failed => {
                    assert!(l.real_remaining.is_zero());
                    if l.wrapped || l.liquidity_added {
                        assert_eq!(
                            l.escrow + l.pool_vara + pair_fee,
                            on_curve,
                            "[{what}] wrapped: escrow + pool + pair fee"
                        );
                    } else {
                        assert_eq!(l.escrow + pair_fee, on_curve, "[{what}] unwrapped: escrow + pair fee");
                    }
                }
                LaunchState::Stuck => {
                    assert!(
                        !l.wrapped && !l.liquidity_added && l.pre_add_balances.is_none(),
                        "[{what}] stuck launch flags"
                    );
                    assert!(l.failed_since.is_some());
                    assert_eq!(
                        l.escrow + pair_fee + l.pool_written_off,
                        on_curve,
                        "[{what}] stuck: escrow + pair fee + written off"
                    );
                }
                LaunchState::Graduated => {
                    assert_eq!(l.escrow, 0);
                    assert!(l.wrapped && l.liquidity_added);
                }
                LaunchState::Spawning => core::panic!("[{what}] a Spawning launch is visible"),
            }
            if l.wrapped && !l.liquidity_added {
                if l.pre_add_balances.is_some() {
                    deposits.push(l.pool_vara);
                } else {
                    wvara_base += l.pool_vara;
                }
            }
            // ReclaimedOwed equals the mirror for every holder that redeemed from the pot.
            if l.state == LaunchState::Aborted && l.reclaimed > 0 {
                let rows: Vec<(u64, U256, u128)> = ml
                    .redeemed
                    .iter()
                    .map(|(u, t)| (*u, *t, ml.reclaim_paid.get(u).copied().unwrap_or(0)))
                    .collect();
                for (u, t, paid) in rows {
                    let share = (U256::from(l.reclaimed) * t / l.sold_at_abort).low_u128();
                    let owed = self.h.svc().reclaimed_owed(l.token, actor(u)).await.unwrap();
                    assert_eq!(owed, share - paid, "[{what}] ReclaimedOwed of {u} on launch {i}");
                }
            }
            self.launches[i].k = if l.state == LaunchState::Trading { k } else { self.launches[i].k };
            if l.state == LaunchState::Graduated && !self.launches[i].graduated_checked {
                self.check_graduated(i, &l);
            }
        }
        if views {
            for who in USERS {
                let list = self.h.svc().payouts_of(actor(who)).await.unwrap();
                assert_eq!(list, self.model_payouts(who), "[{what}] PayoutsOf({who})");
            }
        }
        books += self.pending.values().sum::<u128>();
        assert_eq!(
            liab, books,
            "[{what}] liabilities != escrows + fees + parked payouts + reclaimed owed"
        );
        let held = self.wvara_held();
        let surplus = self.wvara_donated + self.launches.iter().map(|m| m.returned).sum::<u128>();
        let base = U256::from(wvara_base + surplus);
        assert!(
            held >= base,
            "[{what}] I2: wVARA held {held} below wrapped pools {wvara_base} + surplus {surplus}"
        );
        let extra = (held - base).low_u128();
        let mut sums = BTreeSet::from([0u128]);
        for d in &deposits {
            sums = sums.iter().flat_map(|s| [*s, s + d]).collect();
        }
        assert!(
            sums.contains(&extra) && held - base <= U256::from(u128::MAX),
            "[{what}] I2: wVARA held {held} = wrapped {wvara_base} + surplus {surplus} + {extra}, not a set of outstanding deposits {deposits:?}"
        );
    }

    fn check_graduated(&mut self, i: usize, l: &Launch) {
        let sys = self.h.system();
        let token = l.token;
        let pair = factory_get_pair(sys, self.h.factory, self.h.wvara, token);
        assert_eq!(pair, l.pair);
        let (t0, _) = pair_tokens(sys, pair);
        let (r0, r1) = pair_reserves(sys, pair);
        let (rw, rt) = if t0 == self.h.wvara { (r0, r1) } else { (r1, r0) };
        assert_eq!(rw, U256::from(l.pool_vara), "pool wVARA reserve");
        assert_eq!(rt, l.pool_tokens, "pool token reserve");
        assert_eq!(
            vft_balance(sys, token, self.h.launchpad_id),
            U256::zero(),
            "curve tokens left in the launchpad"
        );
        let lp_here = vft_balance(sys, pair, self.h.launchpad_id);
        let lp_dead = vft_balance(sys, pair, ActorId::from(LP_DEAD));
        if l.lp_burn_deferred {
            assert!(!lp_here.is_zero(), "deferred burn: the LP is still in the launchpad");
            assert!(l.lp_burned.is_zero());
        } else {
            assert_eq!(lp_here, U256::zero());
            assert!(!lp_dead.is_zero());
            assert_eq!(
                l.lp_burned + U256::from(1_000u32),
                lp_dead,
                "lp_burned + the pair's minimum liquidity"
            );
        }
        assert!(l.roles_renounced);
        for role in ["Admins", "Minters", "Burners"] {
            assert!(vft_roles(sys, token, role).is_empty());
        }
        let mut total = l.pool_tokens + self.launches[i].donated;
        for u in USERS {
            let b = vft_balance(sys, token, actor(u));
            assert_eq!(
                b,
                self.launches[i].held.get(&u).copied().unwrap_or_default(),
                "holder balance after graduation"
            );
            total += b;
        }
        assert_eq!(total, l.curve_supply + l.pool_tokens, "token supply conserved through graduation");
        // Donated curve tokens went to the dead address at Settle.
        assert_eq!(vft_balance(sys, token, ActorId::from(LP_DEAD)), self.launches[i].donated);
        self.launches[i].graduated_checked = true;
        self.stats.graduated += 1;
    }

    fn check_tokens(&self, i: usize, l: &Launch, who: u64) {
        let sys = self.h.system();
        let token = self.launches[i].token;
        assert_eq!(
            vft_balance(sys, token, actor(who)),
            self.launches[i].held.get(&who).copied().unwrap_or_default(),
            "holder {who} token balance"
        );
        if !l.liquidity_added && !self.launches[i].irregular {
            assert_eq!(
                vft_balance(sys, token, self.h.launchpad_id),
                l.real_remaining + l.pool_tokens + self.launches[i].donated,
                "launchpad inventory"
            );
        }
    }

    // ------------------------------------------------------------------ booking

    /// Books the balance and the launch's own books for what graduation messages changed, from
    /// the launch's own flags and amounts (never from the balance, which `check` then compares).
    fn book_grad(&mut self, i: usize, l0: &Launch, l1: &Launch) {
        let ml = &mut self.launches[i];
        if !l1.pair.is_zero() {
            ml.pair = l1.pair;
        }
        if !l0.wrapped && l1.wrapped {
            // The mint's reply was booked: the pool left the escrow as wVARA.
            self.bal -= l1.pool_vara;
            ml.escrow -= l1.pool_vara;
        }
        if l0.wrapped && !l1.wrapped {
            if l1.state == LaunchState::Stuck {
                // The pair kept it: written off, nothing comes back now.
                assert_eq!(l1.pool_written_off, l1.pool_vara, "a stuck pool is written off whole");
                ml.stray = l1.pool_vara;
            } else {
                // The burn's reply was booked: the pool's VARA is back in the escrow.
                self.bal += l1.pool_vara;
                ml.escrow += l1.pool_vara;
            }
        }
        if !l0.pair_created_by_us && l1.pair_created_by_us {
            self.bal -= l0.pair_creation_fee;
            ml.escrow -= l0.pair_creation_fee;
        }
        if l0.state != LaunchState::Graduated && l1.state == LaunchState::Graduated {
            let to_creator = ml.escrow * l0.graduation_creator_share_bps as u128 / BPS;
            ml.creator_fees += to_creator;
            ml.protocol_fees += ml.escrow - to_creator;
            ml.escrow = 0;
        }
    }

    /// Books a committed sell (curve or redemption) of `amount` by `who`.
    fn book_sell(&mut self, i: usize, l0: &Launch, who: u64, amount: U256, gross: u128, net: u128) {
        let token = self.launches[i].token;
        *self.launches[i].held.get_mut(&who).expect("seller holds") -= amount;
        if l0.state == LaunchState::Aborted {
            if l0.pool_written_off > 0 || l0.reclaimed > 0 {
                *self.launches[i].redeemed.entry(who).or_default() += amount;
            }
        } else {
            let split = curve::split_fee(gross, l0.fee_bps, l0.creator_fee_bps);
            self.launches[i].creator_fees += split.creator;
            self.launches[i].protocol_fees += split.protocol;
        }
        self.launches[i].escrow -= gross;
        if net < ED {
            self.park(token, who, net);
        } else {
            self.bal -= net;
        }
    }

    /// Books a committed buy of plan `p` by `who` (the parked refund is booked by the caller).
    /// `at`: the block the buy started in (its window entry is made there, G3 N-4).
    fn book_buy(&mut self, i: usize, l0: &Launch, who: u64, p: &Plan, at: u32) {
        let split = curve::split_fee(p.gross_used, l0.fee_bps, l0.creator_fee_bps);
        assert_eq!(split.net, p.net);
        if at < self.window_end(i, at) {
            *self.launches[i].window_bought.entry(actor(who)).or_default() += p.tokens_out;
        }
        let ml = &mut self.launches[i];
        ml.escrow += p.net;
        ml.creator_fees += split.creator;
        ml.protocol_fees += split.protocol;
        *ml.held.entry(who).or_default() += p.tokens_out;
        self.bal += p.gross_used;
    }

    // ------------------------------------------------------------------ trading

    async fn op_launch(&mut self) {
        if self.launches.len() >= 6 {
            return self.op_buy_random().await;
        }
        let creator = self.user();
        let fee = self.cfg.launch_fee_vara;
        let buy_value = match self.rng.below(8) {
            0 | 1 => vara(self.rng.range(1, 60)),
            2 => self.rng.range(1, vara(1) - 1), // below the minimum trade
            3 => vara(self.rng.range(600, 900)), // sells the curve out at launch
            _ => 0,
        };
        // Sometimes the fee is short by a planck.
        let short_fee = fee > 0 && self.rng.below(10) == 0;
        let value = if short_fee { fee - 1 } else { fee + buy_value };
        let buy_value = if short_fee { 0 } else { buy_value };
        // RCF-03: sometimes the creator was shown other terms than the current ones.
        let (max_fee, version) = match self.rng.below(24) {
            0 if fee > 0 => (fee - 1, self.terms_version),
            1 => (u128::MAX, self.terms_version.wrapping_sub(1)),
            2 => (u128::MAX, self.terms_version.wrapping_add(1)),
            3..=6 => (fee, self.terms_version),
            _ => (u128::MAX, self.terms_version),
        };
        self.names += 1;
        let (name, symbol) = unique(self.names);
        let c = self.cfg.clone();
        let params = fresh_params(&c).expect("the configuration has a curve");
        let liab = self.h.liabilities().await;
        let mut refusal: Option<&str> = None;
        if max_fee < fee || version != self.terms_version {
            refusal = Some("LaunchTermsChanged");
        } else if self.paused {
            // No launch while buys are paused (G3 N-4).
            refusal = Some("BuysPaused");
        } else if short_fee {
            refusal = Some("LaunchFeeRequired");
        } else if buy_value != 0 && buy_value < c.min_trade_vara {
            refusal = Some("BelowMinTrade");
        } else if self.bal - ED - liab < c.min_free_balance {
            refusal = Some("LowReserve");
        } else if buy_value != 0 {
            let split = curve::split_fee(buy_value, c.fee_bps, c.creator_fee_bps);
            let out = curve::buy_tokens_out(params.v0, params.t0, U256::from(split.net));
            let out = out.min(c.curve_supply);
            if out.is_zero() {
                refusal = Some("Slippage");
            } else if c.snipe_window_blocks > 0 && out > bps_of(c.curve_supply, c.snipe_max_buy_bps) {
                refusal = Some("SnipeLimit");
            } else if out > bps_of(c.curve_supply, c.creator_max_bps) {
                refusal = Some("CreatorCap");
            }
        }
        self.note(format!("launch {name} by {creator} with {value} (fee {fee}, first buy {buy_value}, max fee {max_fee}, version {version}) expecting {refusal:?}"));
        let before = self.snap();
        let res = self
            .h
            .svc()
            .launch(meta(&name, &symbol), [self.seed as u8; 32], U256::zero(), max_fee, version)
            .with_params(|p| p.with_actor_id(actor(creator)).with_value(value))
            .await;
        if let Some(reason) = refusal {
            let text = err_text(&res);
            assert!(
                res.is_err() && text.contains(reason),
                "launch should have been refused with {reason}: {text}"
            );
            self.expect_deltas(&before, &[(creator, 0)], "refused launch");
            self.stats.launch_refusals += 1;
            match reason {
                "SnipeLimit" | "CreatorCap" => self.stats.cap_refusals += 1,
                "LaunchTermsChanged" => self.stats.terms_changed_refusals += 1,
                _ => {}
            }
            return;
        }
        let token = res.expect("launch call").expect("launch ok");
        let l = self.h.info(token).await;
        assert_eq!(l.creator, actor(creator));
        assert_eq!(l.launch_fee, fee);
        assert_eq!((l.v0, l.t0), (params.v0, params.t0));
        assert_eq!(l.snipe_max_tokens, bps_of(c.curve_supply, c.snipe_max_buy_bps));
        assert_eq!(l.creator_max_tokens, bps_of(c.curve_supply, c.creator_max_bps));
        assert_eq!(
            (l.fee_bps, l.creator_fee_bps, l.graduation_fee, l.graduation_creator_share_bps),
            (c.fee_bps, c.creator_fee_bps, c.graduation_fee_vara, c.graduation_creator_share_bps)
        );
        assert_eq!(
            (l.graduation_timeout_blocks, l.listing_deadline_blocks, l.stuck_timeout_blocks),
            (
                c.graduation_timeout_blocks,
                c.graduation.listing_deadline_blocks,
                c.graduation.stuck_timeout_blocks
            ),
            "the launch froze the current graduation terms"
        );
        assert_eq!(l.addrs.treasury, c.addrs.treasury);
        // Rebuild the fresh curve to price the first buy independently.
        let mut fresh = l.clone();
        fresh.virtual_vara = l.v0;
        fresh.virtual_tokens = l.t0;
        fresh.real_remaining = l.curve_supply;
        let mut held = BTreeMap::new();
        let mut paid = fee;
        let mut expect_creator = -(fee as i128);
        // The fee's first part, up to the existential deposit, refills the reserve (G3 N-4).
        let (mut escrow, mut creator_fees, mut protocol_fees) = (0u128, 0u128, fee - fee.min(ED));
        let mut window_bought = BTreeMap::new();
        if buy_value > 0 {
            let p = plan_buy(&fresh, buy_value);
            let split = curve::split_fee(p.gross_used, c.fee_bps, c.creator_fee_bps);
            escrow = p.net;
            creator_fees = split.creator;
            protocol_fees += split.protocol;
            assert_eq!(l.real_remaining, l.curve_supply - p.tokens_out);
            assert_eq!(l.creator_bought, p.tokens_out);
            held.insert(creator, p.tokens_out);
            if c.snipe_window_blocks > 0 {
                window_bought.insert(actor(creator), p.tokens_out);
            }
            paid += p.gross_used;
            expect_creator -= p.gross_used as i128;
            if p.refund > 0 && p.refund < ED {
                // Parked, not returned (P2A-04).
                paid += p.refund;
                expect_creator -= p.refund as i128;
                self.park(token, creator, p.refund);
                self.stats.parked_refunds += 1;
            }
            if p.completes {
                assert_eq!(l.state, LaunchState::Ready);
                self.stats.sold_out += 1;
            }
            self.stats.buys += 1;
        }
        assert_eq!(
            (l.escrow, l.creator_fees, l.protocol_fees),
            (escrow, creator_fees, protocol_fees),
            "launch fee and first buy books"
        );
        // The child program's existential deposit comes out of the reserve (and the fee's
        // first part goes back into it, as free balance).
        self.bal = self.bal - ED + paid;
        self.stats.launch_fees_paid += fee;
        self.launches.push(ML {
            token,
            creator,
            held,
            donated: U256::zero(),
            k: l.v0 * l.t0,
            graduated_checked: false,
            irregular: false,
            escrow,
            creator_fees,
            protocol_fees,
            frozen: frozen(&l),
            pair: ActorId::zero(),
            lp_paused: false,
            stray: 0,
            returned: 0,
            redeemed: BTreeMap::new(),
            reclaim_paid: BTreeMap::new(),
            reclaim_paid_total: 0,
            created_at: l.created_at,
            window: c.snipe_window_blocks,
            pause_at_launch: self.pause_clock(l.created_at),
            window_bought,
        });
        self.expect_deltas(&before, &[(creator, expect_creator)], "launch");
        let i = self.launches.len() - 1;
        let l = self.info(i).await;
        self.check_tokens(i, &l, creator);
        self.stats.launches += 1;
    }

    async fn op_buy_random(&mut self) {
        if self.launches.is_empty() {
            return;
        }
        let mut i = self.pick_idx(self.launches.len());
        // Mostly a launch that is still trading, when there is one.
        if self.rng.below(5) != 0 {
            let mut trading = Vec::new();
            for j in 0..self.launches.len() {
                if self.info(j).await.state == LaunchState::Trading {
                    trading.push(j);
                }
            }
            if !trading.is_empty() {
                i = trading[self.pick_idx(trading.len())];
            }
        }
        let who = if self.rng.below(4) == 0 {
            self.launches[i].creator
        } else {
            self.user()
        };
        let sell_out_bias = if self.mode == 0 { 0 } else { 14 };
        let value = match self.rng.below(43 + sell_out_bias) {
            43.. => vara(self.rng.range(700, 2_500)),
            40..=42 => {
                // Just over what the rest of the curve costs: the refund is below the
                // existential deposit and must be parked, not dropped (P2A-04).
                let l = self.info(i).await;
                let net = curve::buy_cost_for_tokens(l.virtual_vara, l.virtual_tokens, l.real_remaining).low_u128();
                curve::gross_for_net(net, l.fee_bps) + self.rng.range(1, ED - 1)
            }
            0 => self.cfg.min_trade_vara - 1, // below the minimum trade
            1..=4 => self.cfg.min_trade_vara,
            5..=7 => self.rng.range(vara(1), vara(2)),
            8..=10 => vara(self.rng.range(300, 2_000)), // usually sells the curve out
            11..=16 => vara(self.rng.range(60, 220)),
            _ => self.rng.range(vara(1), vara(60)),
        };
        let mode = self.rng.below(8);
        self.buy(i, who, value, mode).await;
    }

    /// Why `buy` refuses this plan for `who` in block `at` (the caps), if it does.
    /// The window counts what the wallet bought in it, and its clock stops while buys are
    /// paused (G3 N-4).
    fn cap_refusal(&self, l: &Launch, who: ActorId, plan: &Plan, at: u32) -> Option<&'static str> {
        let i = self.index_of(l.token);
        let bought = self.launches[i].window_bought.get(&who).copied().unwrap_or_default();
        if at < self.window_end(i, at) && bought + plan.tokens_out > l.snipe_max_tokens {
            return Some("SnipeLimit");
        }
        if who == l.creator && l.creator_bought + plan.tokens_out > l.creator_max_tokens {
            return Some("CreatorCap");
        }
        None
    }

    /// mode 0: min_tokens_out one above the quote (must fail); 1..: exactly the quote; 7: zero.
    async fn buy(&mut self, i: usize, who: u64, value: u128, mode: u128) {
        let token = self.launches[i].token;
        let l0 = self.info(i).await;
        let quote_block = self.next_block();
        let q = self.h.svc().quote_buy(token, value).await.unwrap();
        let p = plan_buy(&l0, value);
        // The view quotes nothing for a buy the entry point would refuse (P2A-05, M-09); the
        // creator cap depends on the buyer and is not part of the quote.
        let refused_by_state = self.paused || l0.state != LaunchState::Trading || value < self.cfg.min_trade_vara;
        let quoted = if refused_by_state || self.cap_refusal(&l0, ActorId::zero(), &p, quote_block).is_some() {
            plan_buy(&l0, 0)
        } else {
            p.clone()
        };
        assert_eq!(q.side, Side::Buy);
        assert_eq!(
            (q.amount_out, q.fee_vara, q.refund_vara, q.completes_curve),
            (quoted.tokens_out, quoted.fee, quoted.refund, quoted.completes),
            "quote_buy vs mirror"
        );
        self.stats.quote_checks += 1;
        let exec_block = self.next_block();
        let cap = self.cap_refusal(&l0, actor(who), &p, exec_block);
        let tradable = !refused_by_state && !p.tokens_out.is_zero() && cap.is_none();
        let min_out = match mode {
            0 => p.tokens_out + U256::one(),
            7 => U256::zero(),
            _ => p.tokens_out,
        };
        self.note(format!(
            "buy launch {i} by {who} value {value} mode {mode} (tradable {tradable}, cap {cap:?}, paused {})",
            self.paused
        ));
        let before = self.snap();
        let res = self
            .h
            .svc()
            .buy(token, min_out, u32::MAX)
            .with_params(|p| p.with_actor_id(actor(who)).with_value(value))
            .await;
        if !tradable || mode == 0 {
            assert!(res.is_err(), "buy should have been rejected: {res:?}");
            if let (Some(reason), true) = (cap, !refused_by_state && mode != 0) {
                assert!(err_text(&res).contains(reason), "expected {reason}: {}", err_text(&res));
                self.stats.cap_refusals += 1;
            }
            self.expect_deltas(&before, &[(who, 0)], "rejected buy");
            self.stats.rejected += 1;
            return;
        }
        let r: TradeReceipt = res.expect("buy call").expect("buy ok");
        assert_eq!(r.side, Side::Buy);
        assert_eq!(r.tokens, p.tokens_out, "executed tokens != plan");
        assert_eq!(r.fee, p.fee, "executed fee != plan");
        assert_eq!(r.vara, p.gross_used, "executed gross != plan");
        assert_eq!(r.completed_curve, p.completes);
        if quoted.tokens_out == p.tokens_out {
            assert_eq!(r.price_after_e18, q.price_after_e18, "price after != quote");
        }
        assert_eq!(r.seq, l0.trade_seq + 1);
        let i_window = self.index_of(token);
        if exec_block < self.window_end(i_window, exec_block) {
            let bought = self.launches[i_window].window_bought.get(&actor(who)).copied().unwrap_or_default();
            assert!(
                bought + r.tokens <= l0.snipe_max_tokens,
                "a wallet bought more than the cap inside the anti-snipe window"
            );
        }
        self.book_buy(i, &l0, who, &p, exec_block);
        let mut cost = p.gross_used;
        if p.refund > 0 && p.refund < ED {
            cost += p.refund;
            self.bal += p.refund;
            self.park(token, who, p.refund);
            self.stats.parked_refunds += 1;
        }
        self.expect_deltas(&before, &[(who, -(cost as i128))], "buy");
        let l1 = self.info(i).await;
        if p.completes {
            assert_eq!(l1.state, LaunchState::Ready);
            self.stats.sold_out += 1;
        } else {
            assert_eq!(l1.state, LaunchState::Trading);
        }
        self.check_tokens(i, &l1, who);
        self.stats.buys += 1;
    }

    async fn op_sell_random(&mut self) {
        let mut holders = Vec::new();
        for (i, ml) in self.launches.iter().enumerate() {
            for (u, amt) in &ml.held {
                if !amt.is_zero() {
                    holders.push((i, *u, *amt));
                }
            }
        }
        if holders.is_empty() {
            return self.op_buy_random().await;
        }
        let (i, who, have) = holders[self.pick_idx(holders.len())];
        let amount = match self.rng.below(12) {
            0 => have + U256::one(),                             // more than held
            1 => U256::one(),                                    // one base unit
            2 | 3 => have,                                       // everything: a full exit
            4 => tokens(self.rng.range(1, 3_000_000)).min(have), // dust: below ED
            5 => have / U256::from(self.rng.range(2, 50)),
            _ => have * U256::from(self.rng.range(1, 9_999)) / U256::from(10_000u32),
        };
        let mode = self.rng.below(8);
        self.sell(i, who, amount, mode).await;
    }

    async fn sell(&mut self, i: usize, who: u64, amount: U256, mode: u128) {
        let token = self.launches[i].token;
        let l0 = self.info(i).await;
        let have = self.launches[i].held.get(&who).copied().unwrap_or_default();
        let open = matches!(l0.state, LaunchState::Trading | LaunchState::Aborted);
        let plan = plan_sell(&l0, amount);
        let (q_net, q_fee) = if amount.is_zero() {
            (0, 0)
        } else {
            let q = self.h.svc().quote_sell(token, amount).await.unwrap();
            assert_eq!(q.side, Side::Sell);
            // The view quotes zero where `sell` refuses the amount or the state.
            let mirror = match (open, &plan) {
                (true, Some((_, net, fee))) => (*net, *fee),
                _ => (0, 0),
            };
            assert_eq!((q.amount_out, q.fee_vara), (U256::from(mirror.0), mirror.1), "quote_sell vs mirror");
            self.stats.quote_checks += 1;
            mirror
        };
        let min_out = match mode {
            0 => q_net + 1,
            7 => 0,
            _ => q_net,
        };
        self.note(format!(
            "sell launch {i} by {who} amount {amount} of {have} mode {mode} state {:?}",
            l0.state
        ));
        if !amount.is_zero() {
            // `Approve` returns false when the allowance already had this value; that is fine.
            let _ = vft_approve(self.h.system(), token, who, self.h.launchpad_id, amount);
        }
        let before = self.snap();
        let res = self
            .h
            .svc()
            .sell(token, amount, min_out, u32::MAX)
            .with_params(|p| p.with_actor_id(actor(who)))
            .await;
        if !(open && plan.is_some() && mode != 0) {
            assert!(res.is_err(), "sell should have been refused before the transfer: {res:?}");
            self.expect_deltas(&before, &[(who, 0)], "rejected sell");
            self.stats.rejected += 1;
            return;
        }
        let (gross, net, fee) = plan.unwrap();
        if net < ED && amount != have {
            // OD-1: proceeds below the existential deposit only for a seller that leaves with
            // everything it holds; `min_amount` is the smallest sale that nets the deposit.
            let min_amount = min_sell_for_net(&l0, ED).unwrap_or(U256::MAX);
            assert_eq!(
                res.expect("sell call"),
                Err(LaunchpadError::SellBelowExistentialDeposit { min_amount }),
                "a partial sell netting {net} < ED"
            );
            if min_amount != U256::MAX {
                let at_min = plan_sell(&l0, min_amount).expect("min_amount sells");
                assert!(at_min.1 >= ED, "min_amount {min_amount} nets {} < ED", at_min.1);
                if min_amount > U256::one() {
                    let below = plan_sell(&l0, min_amount - U256::one()).map_or(0, |p| p.1);
                    assert!(below < ED, "min_amount {min_amount} is not the smallest: one less nets {below}");
                }
            }
            assert_eq!(core(&self.info(i).await), core(&l0));
            self.expect_deltas(&before, &[(who, 0)], "dust sell refused");
            self.stats.dust_refusals += 1;
            return;
        }
        if amount > have {
            assert_eq!(
                res.expect("sell call"),
                Err(LaunchpadError::TransferFailed),
                "a sell above the balance"
            );
            self.expect_deltas(&before, &[(who, 0)], "sell above the balance");
            self.stats.rejected += 1;
            return;
        }
        let r: TradeReceipt = res.expect("sell call").expect("sell ok");
        assert_eq!(
            (r.side, r.vara, r.fee, r.tokens),
            (Side::Sell, q_net, q_fee, amount),
            "executed sell != quote"
        );
        assert_eq!((net, fee), (q_net, q_fee));
        self.book_sell(i, &l0, who, amount, gross, net);
        if net < ED {
            self.expect_deltas(&before, &[(who, 0)], "full exit, parked");
            self.stats.full_exits_parked += 1;
        } else {
            self.expect_deltas(&before, &[(who, net as i128)], "sell");
        }
        let l1 = self.info(i).await;
        assert_eq!(l1.escrow, l0.escrow - gross);
        assert_eq!(l1.state, l0.state);
        self.check_tokens(i, &l1, who);
        if l0.state == LaunchState::Aborted {
            assert_eq!(fee, 0, "a redemption charges no fee");
            self.stats.redemptions += 1;
        }
        self.stats.sells += 1;
    }

    async fn op_claim(&mut self) {
        if self.launches.is_empty() {
            return;
        }
        let i = self.pick_idx(self.launches.len());
        let token = self.launches[i].token;
        let l0 = self.info(i).await;
        let before = self.snap();
        match self.rng.below(7) {
            0 => {
                let creator = self.launches[i].creator;
                let stranger = USERS.iter().copied().find(|u| *u != creator).unwrap();
                let bad = self
                    .h
                    .svc()
                    .claim_creator_fees(token)
                    .with_params(|p| p.with_actor_id(actor(stranger)))
                    .await;
                assert!(bad.is_err());
                self.note(format!("claim creator fees launch {i} ({})", l0.creator_fees));
                let res = self
                    .h
                    .svc()
                    .claim_creator_fees(token)
                    .with_params(|p| p.with_actor_id(actor(creator)))
                    .await
                    .expect("claim call");
                let want = l0.creator_fees;
                if want == 0 {
                    assert_eq!(res, Err(LaunchpadError::NothingToClaim));
                    self.expect_deltas(&before, &[(creator, 0), (stranger, 0)], "empty creator claim");
                } else if want < ED {
                    assert_eq!(res, Err(LaunchpadError::BelowExistentialDeposit));
                    self.expect_deltas(&before, &[(creator, 0), (stranger, 0)], "dust creator claim");
                } else {
                    assert_eq!(res, Ok(want));
                    self.bal -= want;
                    self.launches[i].creator_fees = 0;
                    self.expect_deltas(&before, &[(creator, want as i128), (stranger, 0)], "creator claim");
                    self.stats.claims += 1;
                    let again = self
                        .h
                        .svc()
                        .claim_creator_fees(token)
                        .with_params(|p| p.with_actor_id(actor(creator)))
                        .await
                        .unwrap();
                    assert_eq!(again, Err(LaunchpadError::NothingToClaim));
                }
            }
            1 | 2 => {
                // Anyone triggers it; the launch's own treasury is paid, sometimes by itself.
                let treasury = self.treasury_of(&l0);
                let by_treasury = self.rng.below(3) == 0;
                let caller = if by_treasury { treasury } else { KEEPER };
                if by_treasury {
                    self.sys().mint_to(treasury, vara(100));
                }
                let before = self.snap();
                self.note(format!("claim protocol fees launch {i} ({}) by {caller}", l0.protocol_fees));
                let res = self
                    .h
                    .svc()
                    .claim_protocol_fees(token)
                    .with_params(|p| p.with_actor_id(actor(caller)))
                    .await
                    .expect("claim call");
                let want = l0.protocol_fees;
                if want == 0 {
                    assert_eq!(res, Err(LaunchpadError::NothingToClaim));
                } else if want < ED {
                    assert_eq!(res, Err(LaunchpadError::BelowExistentialDeposit));
                } else {
                    assert_eq!(res, Ok(want));
                    self.bal -= want;
                    self.launches[i].protocol_fees = 0;
                    self.stats.claims += 1;
                    if by_treasury {
                        // Paid in the reply; the treasury also paid gas.
                        let now = self.h.balance(treasury) as i128;
                        let was = before.iter().find(|(u, _)| *u == treasury).unwrap().1 as i128;
                        let gas = was + want as i128 - now;
                        assert!((0..=GAS_TOL as i128).contains(&gas), "treasury self-claim: moved by {}", now - was);
                    } else {
                        self.expect_deltas(&before, &[(treasury, want as i128)], "protocol claim");
                    }
                }
            }
            3 | 4 => {
                let who = self.user();
                let want = self.pending_of(token, who);
                self.note(format!("claim payout launch {i} by {who} ({want})"));
                let res = self
                    .h
                    .svc()
                    .claim_payout(token)
                    .with_params(|p| p.with_actor_id(actor(who)))
                    .await
                    .expect("claim call");
                if want == 0 {
                    assert_eq!(res, Err(LaunchpadError::NothingToClaim));
                    self.expect_deltas(&before, &[(who, 0)], "empty payout claim");
                } else if want < ED {
                    assert_eq!(res, Err(LaunchpadError::BelowExistentialDeposit));
                    self.expect_deltas(&before, &[(who, 0)], "dust payout claim");
                } else {
                    assert_eq!(res, Ok(want));
                    self.bal -= want;
                    self.pending.remove(&(token.into_bytes(), who));
                    self.expect_deltas(&before, &[(who, want as i128)], "payout claim");
                    self.stats.claims += 1;
                }
            }
            _ => self.claim_all(None).await,
        }
    }

    /// `ClaimAllPayouts` by `who` (or anyone): everything parked for it, across launches, in one
    /// payment, once it adds up to the existential deposit.
    async fn claim_all(&mut self, who: Option<u64>) {
        let who = who.unwrap_or_else(|| self.user());
        let list = self.h.svc().payouts_of(actor(who)).await.unwrap();
        let model = self.model_payouts(who);
        assert_eq!(list, model, "PayoutsOf({who}) before ClaimAllPayouts");
        let total: u128 = model.iter().map(|(_, a)| *a).sum();
        self.note(format!("claim all payouts by {who} ({total} over {} launches)", model.len()));
        let before = self.snap();
        let res = self
            .h
            .svc()
            .claim_all_payouts()
            .with_params(|p| p.with_actor_id(actor(who)))
            .await
            .expect("claim all call");
        if total == 0 {
            assert_eq!(res, Err(LaunchpadError::NothingToClaim));
            self.expect_deltas(&before, &[(who, 0)], "empty claim all");
        } else if total < ED {
            assert_eq!(res, Err(LaunchpadError::BelowExistentialDeposit));
            self.expect_deltas(&before, &[(who, 0)], "dust claim all");
        } else {
            assert_eq!(res, Ok(total));
            self.bal -= total;
            self.pending.retain(|(_, u), _| *u != who);
            self.expect_deltas(&before, &[(who, total as i128)], "claim all");
            assert!(
                self.h.svc().payouts_of(actor(who)).await.unwrap().is_empty(),
                "PayoutsOf after ClaimAllPayouts"
            );
            self.stats.claim_all += 1;
        }
    }

    // ------------------------------------------------------------------ graduation

    /// One `Graduate` of launch `i` through the client. The answer is predicted from the record:
    /// a refusal (panic), the next step, or (a deposit outstanding) the same step again. With
    /// `lenient` (after a stall, at the end of a sequence) any answer is taken and booked.
    async fn grad_once(&mut self, i: usize, caller: u64, lenient: bool) -> Result<GradStep, String> {
        let token = self.launches[i].token;
        let l0 = self.info(i).await;
        let at = self.next_block();
        let refusal = grad_refusal(&l0, at);
        let eff = effective_step(&l0);
        self.note(format!(
            "graduate launch {i} {:?}/{:?} by {caller} (expect {eff:?}, refusal {refusal:?})",
            l0.state, l0.step
        ));
        let before = self.snap();
        let res = self.h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(caller))).await;
        let l1 = self.info(i).await;
        if let Some(reason) = refusal {
            let text = err_text(&res);
            assert!(
                res.is_err() && text.contains(reason),
                "graduate of launch {i} should have been refused with {reason}: {text}"
            );
            assert_eq!(core(&l1), core(&l0), "a refused Graduate changed the launch");
            self.expect_deltas_tol(&before, &[(caller, 0)], "refused graduate", GRAD_GAS_TOL);
            return Err(reason.into());
        }
        let r = match res {
            Ok(r) => r,
            Err(e) => {
                assert!(lenient, "graduate of launch {i} trapped: {}", err_text::<()>(&Err(e)));
                return Err("trap".into());
            }
        };
        if l0.state == LaunchState::Graduated {
            assert_eq!(r, Ok(GradStep::Done));
            return Ok(GradStep::Done);
        }
        let (step, answer) = eff.expect("a graduating launch has a step");
        if !lenient {
            let retry_ok = step == GradStep::AddLiquidity && l0.pre_add_balances.is_some();
            match &r {
                Ok(next) if *next == answer => {}
                Ok(next) if retry_ok && *next == GradStep::AddLiquidity => self.stats.deposit_retries += 1,
                other => core::panic!("graduation of launch {i} at {step:?} answered {other:?}, expected Ok({answer:?})"),
            }
        }
        if let Ok(next) = &r {
            assert_eq!(&l1.step, next, "the launch is at the step Graduate answered");
            if rewrap(&l0) {
                assert!(
                    l1.wrapped && l1.state == l0.state && l1.failed_since == l0.failed_since,
                    "a re-wrap is not progress"
                );
                self.stats.rewraps += 1;
            }
        }
        self.book_grad(i, &l0, &l1);
        let exp: Vec<(u64, i128)> = if USERS.contains(&caller) { vec![(caller, 0)] } else { vec![] };
        self.expect_deltas_tol(&before, &exp, "graduate", GRAD_GAS_TOL);
        self.stats.grad_steps += 1;
        r.map_err(|e| format!("{e:?}"))
    }

    async fn op_graduate(&mut self) {
        let mut ready = Vec::new();
        for i in 0..self.launches.len() {
            if effective_step(&self.info(i).await).is_some() {
                ready.push(i);
            }
        }
        if ready.is_empty() {
            if let Some(ml) = self.launches.first() {
                let token = ml.token;
                let l = self.h.info(token).await;
                let res = self.h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
                match l.state {
                    LaunchState::Graduated => assert_eq!(res.unwrap(), Ok(GradStep::Done)),
                    LaunchState::Trading | LaunchState::Aborted | LaunchState::Stuck => assert!(res.is_err()),
                    _ => {}
                }
                self.stats.rejected += 1;
            }
            return;
        }
        let i = ready[self.pick_idx(ready.len())];
        let lenient = self.launches[i].irregular;
        let n = self.rng.range(1, 5);
        // In the graduation-heavy mode half of the calls leave the steps that use the shared
        // wVARA to `op_concurrent`, so several launches meet there in one block.
        let park = self.mode == 1 && self.rng.below(2) == 0;
        for _ in 0..n {
            let l0 = self.info(i).await;
            let Some((step, _)) = effective_step(&l0) else { break };
            if park && uses_wvara(&step) {
                return self.op_buy_random().await;
            }
            // Sometimes the pair's LP token is paused right at the burn (P3-04).
            let defer = step == GradStep::BurnLp && !self.launches[i].lp_paused && self.rng.below(3) == 0;
            if defer {
                self.h.set_lp_paused(l0.pair, true);
                self.launches[i].lp_paused = true;
            }
            let caller = if self.rng.below(2) == 0 { KEEPER } else { self.user() };
            let res = self.grad_once(i, caller, lenient).await;
            if matches!(&res, Err(e) if e == "ListingDeadlinePassed") {
                self.stats.deadline_refusals += 1;
                let who = self.user();
                assert!(
                    self.unwind_try(i, who, false).await,
                    "a launch past its listing deadline is unwound by anyone"
                );
                self.stats.deadline_unwinds += 1;
                return;
            }
            if defer && res.is_ok() {
                assert!(
                    self.info(i).await.lp_burn_deferred,
                    "a paused LP token must defer the burn, not block the listing"
                );
                self.stats.deferred_lp += 1;
            }
            self.check("graduate step").await;
            if res.is_err() {
                return;
            }
        }
    }

    /// `BurnDeferredLp` on a launch whose burn was deferred: refused while the LP token is still
    /// paused, then burns everything once it is resumed.
    async fn op_burn_deferred(&mut self) {
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            if !l.lp_burn_deferred || l.state != LaunchState::Graduated {
                continue;
            }
            self.burn_deferred(i, &l).await;
            return;
        }
        self.op_graduate().await
    }

    async fn burn_deferred(&mut self, i: usize, l: &Launch) {
        let token = self.launches[i].token;
        let sys = self.h.system();
        let lp_here = vft_balance(sys, l.pair, self.h.launchpad_id);
        let dead_before = vft_balance(sys, l.pair, ActorId::from(LP_DEAD));
        let who = self.user();
        self.note(format!(
            "burn deferred LP of launch {i} by {who} (LP paused {})",
            self.launches[i].lp_paused
        ));
        let before = self.snap();
        if self.launches[i].lp_paused {
            let paused = self
                .h
                .svc()
                .burn_deferred_lp(token)
                .with_params(|p| p.with_actor_id(actor(who)))
                .await
                .expect("call");
            assert!(
                matches!(paused, Err(LaunchpadError::GraduationFailed { .. })),
                "burn while paused: {paused:?}"
            );
            assert!(self.info(i).await.lp_burn_deferred);
            self.h.set_lp_paused(l.pair, false);
            self.launches[i].lp_paused = false;
        }
        let burned = self
            .h
            .svc()
            .burn_deferred_lp(token)
            .with_params(|p| p.with_actor_id(actor(who)))
            .await
            .expect("call")
            .expect("burn ok");
        assert_eq!(burned, lp_here, "everything the launchpad held is burned");
        let sys = self.h.system();
        assert_eq!(vft_balance(sys, l.pair, self.h.launchpad_id), U256::zero());
        assert_eq!(vft_balance(sys, l.pair, ActorId::from(LP_DEAD)), dead_before + lp_here);
        let l1 = self.info(i).await;
        assert!(!l1.lp_burn_deferred && l1.lp_burned == lp_here);
        let again = self
            .h
            .svc()
            .burn_deferred_lp(token)
            .with_params(|p| p.with_actor_id(actor(who)))
            .await;
        assert!(again.is_err(), "a second burn must be refused");
        self.expect_deltas_tol(&before, &[(who, 0)], "burn deferred LP", GRAD_GAS_TOL);
        self.stats.deferred_lp_burned += 1;
    }

    /// Anyone's `Unwind`, predicted from the record: refused (`NotUnwindable`), refused by a
    /// paused wVARA (nothing moves), or done. Returns whether the launch was unwound.
    async fn unwind_try(&mut self, i: usize, who: u64, wvara_paused: bool) -> bool {
        let token = self.launches[i].token;
        let l0 = self.info(i).await;
        let at = self.next_block();
        let allowed = unwind_allowed(&l0, at);
        self.note(format!(
            "unwind launch {i} {:?}/{:?} by {who} at {at} (allowed {allowed}, wrapped {})",
            l0.state, l0.step, l0.wrapped
        ));
        let before = self.snap();
        let res = self.h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(who))).await;
        let l1 = self.info(i).await;
        if !allowed {
            assert!(
                err_text(&res).contains("NotUnwindable"),
                "unwind of launch {i} should be refused: {}",
                err_text(&res)
            );
            assert_eq!(core(&l1), core(&l0));
            self.expect_deltas_tol(&before, &[(who, 0)], "refused unwind", GRAD_GAS_TOL);
            self.stats.rejected += 1;
            return false;
        }
        let r = res.expect("unwind call");
        if wvara_paused && l0.wrapped {
            // The burn fails: nothing moves, the launch keeps its state and clock.
            assert!(
                matches!(r, Err(LaunchpadError::GraduationFailed { retryable: true, .. })),
                "unwind with wVARA paused: {r:?}"
            );
            assert_eq!(core(&l1), core(&l0));
            self.expect_deltas_tol(&before, &[(who, 0)], "unwind refused by wVARA", GRAD_GAS_TOL);
            return false;
        }
        r.unwrap_or_else(|e| core::panic!("unwind of launch {i} failed: {e:?}"));
        assert_eq!(l1.state, LaunchState::Aborted);
        assert_eq!(l1.sold_at_abort, l1.curve_supply - l1.real_remaining);
        if l0.wrapped {
            assert_eq!(l1.escrow, l0.escrow + l0.pool_vara);
        } else {
            assert_eq!(l1.escrow, l0.escrow);
        }
        self.book_grad(i, &l0, &l1);
        self.expect_deltas_tol(&before, &[(who, 0)], "unwind", GRAD_GAS_TOL);
        self.stats.unwinds += 1;
        if l0.state == LaunchState::Stuck {
            self.stats.stuck_unwinds += 1;
        }
        true
    }

    /// Makes a graduation step meet a paused wVARA (as its pauser can on mainnet): a wrap is
    /// retried later with no failure (RCD-06); an approval or a deposit fails for real, and the
    /// launch is either left `Failed` for a later resume or waits out the timeout and unwinds.
    async fn op_fail_graduation(&mut self) {
        let mut cands = Vec::new();
        for i in 0..self.launches.len() {
            if self.launches[i].irregular {
                continue;
            }
            let l = self.info(i).await;
            if let Some((step, _)) = effective_step(&l) {
                if matches!(step, GradStep::WrapVara | GradStep::ApproveWvara | GradStep::AddLiquidity)
                    && !(step == GradStep::WrapVara && l.wrapped)
                    && grad_refusal(&l, self.next_block() + 4).is_none()
                {
                    cands.push(i);
                }
            }
        }
        if cands.is_empty() {
            return self.op_graduate().await;
        }
        let i = cands[self.pick_idx(cands.len())];
        let token = self.launches[i].token;
        let l0 = self.info(i).await;
        let (step, _) = effective_step(&l0).unwrap();
        self.h.set_wvara_paused(true);
        let at = self.next_block();
        if grad_refusal(&l0, at).is_some() {
            self.h.set_wvara_paused(false);
            return;
        }
        self.note(format!("wVARA paused under launch {i} at {step:?} ({:?})", l0.state));
        let before = self.snap();
        let res = self
            .h
            .svc()
            .graduate(token)
            .with_params(|p| p.with_actor_id(actor(KEEPER)))
            .await
            .expect("graduate call");
        let l1 = self.info(i).await;
        self.expect_deltas_tol(&before, &[], "graduate with wVARA paused", GRAD_GAS_TOL);
        if step == GradStep::WrapVara {
            // RCD-06: the mint is refused with its value; the step runs again later.
            let answer = if rewrap(&l0) { l0.step.clone() } else { GradStep::WrapVara };
            assert_eq!(res, Ok(answer), "a paused wrap is retried");
            assert_eq!(core(&l1), core(&l0), "a paused wrap moved the launch");
            self.stats.paused_wrap_retries += 1;
            self.h.set_wvara_paused(false);
            return;
        }
        assert!(
            matches!(res, Err(LaunchpadError::GraduationFailed { retryable: true, .. })),
            "{res:?}"
        );
        assert_eq!(l1.state, LaunchState::Failed);
        assert!(l1.failed_since.is_some());
        if l0.failed_since.is_some() {
            assert_eq!(l1.failed_since, l0.failed_since, "a failure keeps the first failure's clock");
        }
        assert_eq!(
            (l1.escrow, l1.wrapped, l1.pair_created_by_us),
            (l0.escrow, l0.wrapped, l0.pair_created_by_us),
            "a failed step moved value"
        );
        self.stats.forced_failures += 1;
        // An unwind now is refused before the timeout; past it, the paused burn moves nothing.
        let who = self.user();
        if self.unwind_try(i, who, true).await {
            self.h.set_wvara_paused(false);
            return;
        }
        let choice = self.rng.below(4);
        if choice == 0 {
            let l1 = self.info(i).await;
            let sys = self.h.system();
            sys.run_to_block((l1.failed_since.unwrap() + l1.graduation_timeout_blocks).max(sys.block_height() + 1));
            let who = self.user();
            if self.unwind_try(i, who, true).await {
                self.h.set_wvara_paused(false);
                return;
            }
        }
        self.h.set_wvara_paused(false);
        self.check("forced failure").await;
        let l1 = self.info(i).await;
        if (choice == 0 || choice == 3) && l1.state == LaunchState::Failed && l1.wrapped && is_unwindable(&l1) && self.rng.below(2) == 0 {
            // Unwound once its timeout is over, with the burn's reply arriving late: the
            // half-finished unwind that anyone may then re-wrap or finish.
            let opens = l1.failed_since.unwrap() + l1.graduation_timeout_blocks;
            return self.wvara_stall_on(i, true, opens).await;
        }
        if choice == 1 || choice == 2 {
            let l1 = self.info(i).await;
            if l1.state != LaunchState::Failed {
                return;
            }
            let sys = self.h.system();
            sys.run_to_block((l1.failed_since.unwrap() + l1.graduation_timeout_blocks).max(sys.block_height() + 1));
            let who = self.user();
            let done = self.unwind_try(i, who, false).await;
            assert!(
                done || !is_unwindable(&l1),
                "a failure before the deposit unwinds after its timeout"
            );
        }
    }

    /// Runs throttled blocks until exactly one queued message has executed.
    fn step_one(&self) -> bool {
        let mut allowance = GIGA;
        loop {
            let res = self.sys().run_next_block_with_allowance(allowance);
            if res.total_processed == 0 {
                return false;
            }
            if !res.gas_burned.is_empty() {
                return true;
            }
            allowance += GIGA / 4;
            assert!(allowance < 60 * GIGA, "a message needs more than 60 Ggas in one go");
        }
    }

    /// Runs throttled blocks until `k` dispatches have executed (one at a time when each needs
    /// most of a block's allowance); returns how many ran.
    fn run_dispatches(&self, k: usize) -> usize {
        let (mut done, mut allowance) = (0usize, GIGA);
        while done < k {
            let res = self.sys().run_next_block_with_allowance(allowance);
            if res.total_processed == 0 {
                break;
            }
            if res.gas_burned.is_empty() {
                allowance += GIGA / 4;
                assert!(allowance < 60 * GIGA, "a message needs more than 60 Ggas in one go");
            } else {
                done += res.gas_burned.len();
                allowance = GIGA;
            }
        }
        done
    }

    /// A trade whose token transfer is answered only after the launchpad's reply timeout (the
    /// queue stalls): the trade is left `stuck`, the launch is closed to everything else, and
    /// anyone's `Reconcile` settles it from the token's `LastAdminSeq` (RCC-13): committed
    /// exactly when the transfer moved the tokens.
    async fn op_stuck_trade(&mut self) {
        let mut cands = Vec::new();
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            if l.state == LaunchState::Trading {
                cands.push((i, l));
            }
        }
        if cands.is_empty() {
            return self.op_buy_random().await;
        }
        let pos = self.pick_idx(cands.len());
        let (i, l0) = cands.swap_remove(pos);
        let token = self.launches[i].token;
        let seller = self.launches[i].held.iter().find(|(_, a)| !a.is_zero()).map(|(u, a)| (*u, *a));
        // 0: a buy that lands; 1: a sell that lands (a dust sell only as a full exit); 2: a sell
        // whose transfer fails (no allowance).
        let kind = match (self.rng.below(3), seller) {
            (0, _) | (_, None) => 0,
            (k, Some(_)) => k,
        };
        let launchpad_id = self.h.launchpad_id;
        let exec_block = self.next_block();
        let (mid, who, landed, before);
        let mut buy_plan = None;
        let mut sell_plan = None;
        if kind == 0 {
            who = self.user();
            let value = self.rng.range(vara(1), vara(30)).max(self.cfg.min_trade_vara);
            let p = plan_buy(&l0, value);
            if self.paused
                || p.tokens_out.is_zero()
                || p.completes
                || self.cap_refusal(&l0, actor(who), &p, exec_block + 3).is_some()
                || self.cap_refusal(&l0, actor(who), &p, exec_block).is_some()
            {
                return self.op_buy_random().await;
            }
            self.note(format!("stuck buy on launch {i} by {who} value {value}"));
            before = self.snap();
            mid = self.sys().get_program(launchpad_id).unwrap().send_bytes_with_gas(
                who,
                encode_call("Launchpad", "Buy", (token, U256::zero(), u32::MAX)),
                300 * GIGA,
                value,
            );
            buy_plan = Some(p);
            landed = true;
        } else {
            let (s, have) = seller.unwrap();
            who = s;
            let amount = (have / U256::from(self.rng.range(1, 4))).max(U256::one());
            let Some(plan) = plan_sell(&l0, amount) else {
                return self.op_buy_random().await;
            };
            // Kind 2: the allowance is one unit short, so `TransferFromSeq` fails.
            let allowance = if kind == 1 { amount } else { amount - U256::one() };
            let _ = vft_approve(self.sys(), token, who, self.h.launchpad_id, allowance);
            self.note(format!(
                "stuck sell on launch {i} by {who} amount {amount} of {have} (allowance {allowance}, net {})",
                plan.1
            ));
            before = self.snap();
            mid = self.sys().get_program(launchpad_id).unwrap().send_bytes_with_gas(
                who,
                encode_call("Launchpad", "Sell", (token, amount, 0u128, u32::MAX)),
                300 * GIGA,
                0,
            );
            // A dust sell moves the tokens only as a full exit (OD-1).
            landed = kind == 1 && (plan.1 >= ED || amount == have);
            sell_plan = Some((amount, plan));
        }
        assert!(self.step_one(), "the trade message ran");
        // Nothing runs for longer than the launchpad's reply timeout.
        for _ in 0..(self.cfg.gas.reply_timeout + 3) {
            self.sys().run_next_block_with_allowance(1);
        }
        let results = self.run(8);
        let reply = reply_in(&results, mid).expect("the trade answered");
        let method = if kind == 0 { "Buy" } else { "Sell" };
        let answer: Result<TradeReceipt, LaunchpadError> = decode_reply("Launchpad", method, &reply).expect("decodable");
        assert_eq!(
            answer,
            Err(LaunchpadError::TradeStuck),
            "a transfer answered after the timeout leaves the trade stuck"
        );
        let l1 = self.info(i).await;
        let busy = l1.busy.clone().expect("the trade holds the launch");
        assert!(busy.stuck);
        self.stats.stuck_trades += 1;
        // The launch is closed to every other entry point until the trade is settled.
        let other = self.user();
        assert!(self
            .h
            .svc()
            .buy(token, U256::zero(), u32::MAX)
            .with_params(|p| p.with_actor_id(actor(other)).with_value(vara(2)))
            .await
            .is_err());
        assert!(self
            .h
            .svc()
            .graduate(token)
            .with_params(|p| p.with_actor_id(actor(KEEPER)))
            .await
            .is_err());
        // Anyone settles it; donations no longer decide anything.
        let settler = self.user();
        let committed = self
            .h
            .svc()
            .reconcile(token)
            .with_params(|p| p.with_actor_id(actor(settler)))
            .await
            .expect("reconcile call")
            .expect("reconcile ok");
        assert_eq!(
            committed, landed,
            "Reconcile commits exactly the trades whose transfer moved the tokens"
        );
        let mut deltas: Vec<(u64, i128)> = vec![(settler, 0), (other, 0)];
        if let Some(p) = buy_plan {
            self.book_buy(i, &l0, who, &p, exec_block);
            deltas.push((who, -(p.gross_used as i128)));
            self.stats.buys += 1;
        }
        if let Some((amount, (gross, net, _))) = sell_plan {
            if committed {
                self.book_sell(i, &l0, who, amount, gross, net);
                deltas.push((who, if net < ED { 0 } else { net as i128 }));
                if net < ED {
                    self.stats.full_exits_parked += 1;
                }
                self.stats.sells += 1;
            } else {
                deltas.push((who, 0));
            }
        }
        if committed {
            self.stats.reconciled_commit += 1;
        } else {
            self.stats.reconciled_revert += 1;
        }
        self.expect_deltas_tol(&before, &deltas, "stuck trade + reconcile", 60 * UNITS);
        let l2 = self.info(i).await;
        assert!(l2.busy.is_none());
        self.check_tokens(i, &l2, who);
        // A second reconcile has nothing to settle.
        assert!(self
            .h
            .svc()
            .reconcile(token)
            .with_params(|p| p.with_actor_id(actor(settler)))
            .await
            .is_err());
    }

    /// The deposit step sent through a slow queue and then a stall longer than the pair's own
    /// reply timeout, so the pair's handler can time out after it pulled the pool's wVARA (H-02).
    /// Whatever comes of it is taken from the launch's own record; the invariants then say
    /// whether the books still match the balances.
    async fn op_stall_deposit(&mut self) {
        let mut cands = Vec::new();
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            // The pair pulls the pool's wVARA first only when wVARA sorts before the token.
            let far = !deadline_passed(&l, self.next_block() + 4_000);
            if matches!(l.state, LaunchState::Ready | LaunchState::Graduating)
                && before_deposit(&l.step)
                && !l.liquidity_added
                && l.pre_add_balances.is_none()
                && self.h.wvara < self.launches[i].token
                && !self.launches[i].irregular
                && far
            {
                cands.push(i);
            }
        }
        if cands.is_empty() {
            return self.op_graduate().await;
        }
        let i = cands[self.pick_idx(cands.len())];
        // Bring it to the deposit step.
        for _ in 0..6 {
            let l0 = self.info(i).await;
            let Some((step, _)) = effective_step(&l0) else { break };
            if step == GradStep::AddLiquidity {
                break;
            }
            if self.grad_once(i, KEEPER, false).await.is_err() {
                return;
            }
            self.check("graduate step before a stall").await;
        }
        let l0 = self.info(i).await;
        if !(l0.step == GradStep::AddLiquidity
            && l0.wrapped
            && l0.wvara_is_token0
            && l0.state == LaunchState::Graduating
            && l0.pre_add_balances.is_none())
        {
            return;
        }
        let token = self.launches[i].token;
        let msgs = match self.force_stall_msgs {
            Some(msgs) => msgs,
            // Where a stall lands inside the deposit (`g2_stall_scan`): 36-42 the launchpad's own
            // wait times out, 43-44 the deposit lands, 45-50 the pair keeps the pool's wVARA,
            // 51-55 the pair keeps the tokens; from about 56 the deposit is over first.
            None if self.rng.below(5) != 0 => self.rng.range(36, 56) as u32,
            None => self.rng.range(57, 110) as u32,
        };
        self.note(format!("stall the deposit of launch {i} after {msgs} messages"));
        self.launches[i].irregular = true;
        self.stats.stalled_deposits += 1;
        let wvara_before = self.wvara_held();
        self.send_raw(RUNNER, "Graduate", (token,), 700 * GIGA, 0);
        let (mut processed, mut blocks) = (0u32, 0u32);
        while processed < msgs && blocks < 90 {
            // 4 Ggas a block: every launchpad message fits one block's allowance.
            processed += self.sys().run_next_block_with_allowance(4 * GIGA).total_processed;
            blocks += 1;
        }
        for _ in 0..101 {
            self.sys().run_next_block_with_allowance(1);
        }
        self.sys().run_to_block(self.sys().block_height() + 6);
        let settle = self.cfg.graduation.pair_settle_blocks;
        for _ in 0..8 {
            let l = self.info(i).await;
            if matches!(l.state, LaunchState::Graduated | LaunchState::Stuck)
                || (l.pre_add_balances.is_none() && l.state == LaunchState::Failed)
            {
                break;
            }
            if l.pre_add_balances.is_none() && !l.lock && l.step != GradStep::AddLiquidity {
                break;
            }
            if grad_refusal(&l, self.next_block()).is_some() {
                break;
            }
            let _ = self.h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
            let l = self.info(i).await;
            if l.pre_add_balances.is_some() {
                // The wait before a missing pool counts as kept by the pair.
                self.sys()
                    .run_to_block(self.sys().block_height().max(l.deposit_sent_at + settle) + 2);
            }
        }
        let l1 = self.info(i).await;
        self.note(format!(
            "  -> state {:?} step {:?} wrapped {} added {} reason {:?}",
            l1.state, l1.step, l1.wrapped, l1.liquidity_added, l1.fail_reason
        ));
        if std::env::var("G2_VERBOSE").is_ok() {
            println!(
                "G2-STALL seed {} msgs {msgs}: state {:?} step {:?} wrapped {} added {} pending {} reason {:?}",
                self.seed,
                l1.state,
                l1.step,
                l1.wrapped,
                l1.liquidity_added,
                l1.pre_add_balances.is_some(),
                l1.fail_reason
            );
        }
        // No native VARA moves in a deposit; the wVARA either stayed, went into liquidity, or
        // was kept by the pair.
        self.book_grad(i, &l0, &l1);
        let wvara_after = self.wvara_held();
        match l1.state {
            LaunchState::Stuck => {
                assert_eq!(
                    wvara_before - wvara_after,
                    U256::from(l0.pool_vara),
                    "a stuck pool is exactly the pool's wVARA"
                );
                let sys = self.h.system();
                let in_pair = vft_balance(sys, self.h.wvara, l1.pair);
                let (r0, r1) = pair_reserves(sys, l1.pair);
                let reserve_w = if l1.wvara_is_token0 { r0 } else { r1 };
                assert_eq!(in_pair - reserve_w, U256::from(l0.pool_vara), "the pair holds the stray pool");
                self.stats.stuck_pools += 1;
            }
            _ if l1.liquidity_added => assert_eq!(wvara_before - wvara_after, U256::from(l0.pool_vara)),
            _ if l1.pre_add_balances.is_some() => {}
            _ => assert_eq!(wvara_before, wvara_after, "nothing landed, nothing left"),
        }
    }

    /// RivrDEX's admin returns `amount` of a kept pool to the launchpad.
    fn refund(&mut self, i: usize, amount: u128) {
        if amount == 0 {
            return;
        }
        let pair = self.launches[i].pair;
        self.note(format!("RivrDEX returns {amount} of launch {i}'s kept pool"));
        self.h.rivrdex_refund_pool(pair, amount);
        self.launches[i].stray -= amount;
        self.launches[i].returned += amount;
        self.stats.pools_returned += 1;
    }

    /// `Reclaim`, predicted: refused while nothing of the launch's own pool left its pair since
    /// the write-off, or nothing above the books is held; otherwise it books the smallest of the
    /// owed amount, what left the pair and the surplus (G3 N-3), to the escrow before the unwind
    /// and to the holders' pot after it.
    async fn reclaim(&mut self, i: usize) -> Result<u128, LaunchpadError> {
        let token = self.launches[i].token;
        let l0 = self.info(i).await;
        let owed = l0.pool_written_off;
        let surplus = self.wvara_donated + self.launches.iter().map(|m| m.returned).sum::<u128>();
        // A deposit outstanding elsewhere counts as owed whether or not its wVARA has left yet:
        // the surplus the contract sees is then between `surplus - pending` and `surplus`.
        let mut pending_out = 0u128;
        for j in 0..self.launches.len() {
            let l = self.info(j).await;
            if l.pre_add_balances.is_some() {
                pending_out += l.pool_vara;
            }
        }
        let own = self.launches[i].returned;
        let refused = !matches!(l0.state, LaunchState::Stuck | LaunchState::Aborted) || owed == 0 || own == 0;
        let (lo, hi) = if refused {
            (0, 0)
        } else {
            (surplus.saturating_sub(pending_out).min(owed).min(own), surplus.min(owed).min(own))
        };
        let who = self.user();
        self.note(format!(
            "reclaim launch {i} by {who} (owed {owed}, stray {}, surplus {surplus}, pending {pending_out}) expecting {lo}..={hi}",
            self.launches[i].stray
        ));
        let before = self.snap();
        let res = self
            .h
            .svc()
            .reclaim(token)
            .with_params(|p| p.with_actor_id(actor(who)))
            .await
            .expect("reclaim call");
        match &res {
            Ok(a) => assert!(
                *a > 0 && (lo..=hi).contains(a),
                "Reclaim of launch {i} booked {a}, expected {lo}..={hi}"
            ),
            Err(e) => assert!(
                lo == 0 && *e == LaunchpadError::NotReclaimable,
                "Reclaim of launch {i} refused with {e:?}, expected {lo}..={hi}"
            ),
        }
        let l1 = self.info(i).await;
        match res {
            Ok(amount) => {
                self.bal += amount;
                assert_eq!(l1.pool_written_off, owed - amount);
                if l0.state == LaunchState::Stuck {
                    self.launches[i].escrow += amount;
                    assert_eq!(l1.reclaimed, 0);
                } else {
                    assert_eq!(l1.reclaimed, l0.reclaimed + amount);
                }
                // Whose wVARA was it? Its own returned pool first, then donations; anything
                // beyond is another launch's returned pool.
                let own = self.launches[i].returned.min(amount);
                self.launches[i].returned -= own;
                let mut rest = amount - own;
                let from_donations = self.wvara_donated.min(rest);
                self.wvara_donated -= from_donations;
                rest -= from_donations;
                self.stats.reclaim_took_donation += (from_donations > 0) as u128;
                if rest > 0 {
                    self.stats.reclaim_cross_launch += 1;
                    println!(
                        "G2-FINDING seed {} step {}: Reclaim of launch {i} booked {rest} planck of another launch's returned pool",
                        self.seed, self.stats.steps
                    );
                    self.note(format!("  -> FINDING: {rest} of another launch's returned pool"));
                    for m in self.launches.iter_mut() {
                        let take = m.returned.min(rest);
                        m.returned -= take;
                        rest -= take;
                    }
                }
                self.stats.reclaims += 1;
                self.stats.reclaimed_vara += amount;
            }
            Err(_) => {
                assert_eq!(core(&l1), core(&l0));
                self.stats.reclaim_refused += 1;
            }
        }
        self.expect_deltas_tol(&before, &[(who, 0)], "reclaim", GRAD_GAS_TOL);
        res
    }

    /// `ClaimReclaimed` by `who`, predicted from its redemptions (ReclaimedOwed checked first).
    async fn claim_reclaimed(&mut self, i: usize, who: u64) {
        let token = self.launches[i].token;
        let l = self.info(i).await;
        let tokens_redeemed = self.launches[i].redeemed.get(&who).copied();
        let paid = self.launches[i].reclaim_paid.get(&who).copied().unwrap_or(0);
        let owed = tokens_redeemed.map_or(0, |t| {
            if l.sold_at_abort.is_zero() {
                0
            } else {
                (U256::from(l.reclaimed) * t / l.sold_at_abort).low_u128() - paid
            }
        });
        assert_eq!(
            self.h.svc().reclaimed_owed(token, actor(who)).await.unwrap(),
            owed,
            "ReclaimedOwed({who}) on launch {i}"
        );
        let expected = if owed == 0 {
            Err(LaunchpadError::NothingToClaim)
        } else if owed < ED {
            Err(LaunchpadError::BelowExistentialDeposit)
        } else {
            Ok(owed)
        };
        self.note(format!("claim reclaimed of launch {i} by {who} expecting {expected:?}"));
        let before = self.snap();
        let res = self
            .h
            .svc()
            .claim_reclaimed(token)
            .with_params(|p| p.with_actor_id(actor(who)))
            .await
            .expect("claim reclaimed call");
        assert_eq!(res, expected, "ClaimReclaimed({who}) on launch {i}");
        if let Ok(amount) = res {
            self.bal -= amount;
            *self.launches[i].reclaim_paid.entry(who).or_default() += amount;
            self.launches[i].reclaim_paid_total += amount;
            self.expect_deltas(&before, &[(who, amount as i128)], "claim reclaimed");
            self.stats.reclaim_claims += 1;
        } else {
            self.expect_deltas(&before, &[(who, 0)], "refused claim reclaimed");
        }
    }

    /// A launch whose deposit the pair kept (`Stuck`), and the pool RivrDEX may return later:
    /// `Reclaim` refused while the pair holds it, an early unwind refused, then the pool returned
    /// in full before the unwind (reclaimed into the escrow, unwound at once), in part, or only
    /// after the unwind (reclaimed into the holders' pot, `ClaimReclaimed`).
    async fn op_reclaim(&mut self) {
        let mut stuck = Vec::new();
        let mut aborted = Vec::new();
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            if l.state == LaunchState::Failed && self.launches[i].irregular && is_unwindable(&l) {
                // A stalled deposit that ended as an ordinary failure: unwound after its timeout.
                let since = l.failed_since.unwrap();
                self.sys()
                    .run_to_block((since + l.graduation_timeout_blocks).max(self.sys().block_height() + 1));
                assert!(self.unwind_try(i, KEEPER, false).await);
                return;
            }
            if l.state == LaunchState::Stuck {
                stuck.push(i);
            } else if l.state == LaunchState::Aborted && (l.pool_written_off > 0 || l.reclaimed > 0 || self.launches[i].returned > 0) {
                aborted.push(i);
            }
        }
        if !aborted.is_empty() && (stuck.is_empty() || self.rng.below(2) == 0) {
            let i = aborted[self.pick_idx(aborted.len())];
            let l = self.info(i).await;
            let stray = self.launches[i].stray;
            if stray > 0 && self.rng.below(3) != 0 {
                let part = if self.rng.below(2) == 0 { stray } else { stray / 2 };
                self.refund(i, part);
            }
            if l.pool_written_off > 0 {
                let _ = self.reclaim(i).await;
            }
            for _ in 0..2 {
                let holders: Vec<u64> = self.launches[i].redeemed.keys().copied().collect();
                let who = if !holders.is_empty() && self.rng.below(4) != 0 {
                    holders[self.pick_idx(holders.len())]
                } else {
                    self.user()
                };
                self.claim_reclaimed(i, who).await;
            }
            return;
        }
        if stuck.is_empty() {
            return self.op_graduate().await;
        }
        let i = stuck[self.pick_idx(stuck.len())];
        let l = self.info(i).await;
        if self.launches[i].stray >= l.pool_written_off && self.rng.below(2) == 0 {
            // While the pair still holds the pool nothing is reclaimed, whatever the launchpad
            // holds (a donation is never taken for the pool).
            assert_eq!(self.reclaim(i).await, Err(LaunchpadError::NotReclaimable));
        }
        let since = l.failed_since.expect("a stuck launch has its clock");
        let opens = since + l.stuck_timeout_blocks;
        if self.sys().block_height() + 3 < opens && l.pool_written_off > 0 {
            if self.rng.below(2) == 0 {
                // The unwind's own block is the last one before the stuck timeout.
                self.sys().run_to_block(opens - 3);
            }
            let who = self.user();
            assert!(!self.unwind_try(i, who, false).await, "a stuck launch unwound before its timeout");
        }
        let stray = self.launches[i].stray;
        let who = self.user();
        match self.rng.below(4) {
            0 => {
                // The whole pool comes back before the timeout: into the escrow, and the
                // launch may be unwound at once.
                self.refund(i, stray);
                let _ = self.reclaim(i).await;
                if self.info(i).await.pool_written_off == 0 {
                    assert!(
                        self.unwind_try(i, who, false).await,
                        "a launch whose pool was reclaimed in full unwinds at once"
                    );
                }
            }
            1 => {
                self.refund(i, stray / 2);
                let _ = self.reclaim(i).await;
                let l = self.info(i).await;
                self.sys()
                    .run_to_block((since + l.stuck_timeout_blocks).max(self.sys().block_height() + 1));
                assert!(self.unwind_try(i, who, false).await);
            }
            2 => {
                // Returned, but nobody reclaims it yet.
                self.refund(i, stray);
            }
            _ => {
                self.sys().run_to_block(opens.max(self.sys().block_height() + 1));
                assert!(self.unwind_try(i, who, false).await, "a stuck launch unwinds after its timeout");
            }
        }
    }

    /// Several messages in ONE block on distinct launches (trades, graduation steps, unwinds),
    /// plus a second buy on an already-busy launch that must bounce with its value. There is no
    /// program-wide wVARA lock any more (RCA-02): every graduation step and unwind must go
    /// through, with the shared wVARA books exact.
    async fn op_concurrent(&mut self) {
        #[derive(Debug)]
        enum Act {
            Buy {
                who: u64,
                plan: Box<Plan>,
                l0: Box<Launch>,
            },
            Sell {
                who: u64,
                amount: U256,
                gross: u128,
                net: u128,
                fee: u128,
                l0: Box<Launch>,
            },
            Grad {
                step: GradStep,
                answer: GradStep,
                l0: Box<Launch>,
            },
            Unwind {
                l0: Box<Launch>,
            },
            DupBuy {
                who: u64,
            },
        }
        let mut order: Vec<usize> = (0..self.launches.len()).collect();
        for j in (1..order.len()).rev() {
            let k = self.rng.below(j as u128 + 1) as usize;
            order.swap(j, k);
        }
        let exec_block = self.next_block() + 14; // generous: the queries below also take blocks
        let now = self.sys().block_height();
        let mut acts: Vec<(usize, Act)> = Vec::new();
        for i in order.into_iter().take(5) {
            if self.launches[i].irregular {
                continue;
            }
            let l = self.info(i).await;
            let token = self.launches[i].token;
            match l.state {
                LaunchState::Trading | LaunchState::Aborted => {
                    let seller = self.launches[i].held.iter().find(|(_, a)| !a.is_zero()).map(|(u, a)| (*u, *a));
                    let want_sell = l.state == LaunchState::Aborted || self.rng.below(2) == 0;
                    if let (true, Some((who, have))) = (want_sell, seller) {
                        let mut amount = have / U256::from(self.rng.range(1, 4));
                        if plan_sell(&l, amount).is_some_and(|p| p.1 < ED) {
                            amount = have; // a dust sale only as a full exit
                        }
                        if let Some((gross, net, fee)) = plan_sell(&l, amount) {
                            if net >= ED || amount == have {
                                let _ = vft_approve(self.h.system(), token, who, self.h.launchpad_id, amount);
                                acts.push((
                                    i,
                                    Act::Sell {
                                        who,
                                        amount,
                                        gross,
                                        net,
                                        fee,
                                        l0: Box::new(l),
                                    },
                                ));
                            }
                        }
                    } else if l.state == LaunchState::Trading && !self.paused {
                        let who = self.user();
                        let value = self.rng.range(vara(1), vara(40)).max(self.cfg.min_trade_vara);
                        let p = plan_buy(&l, value);
                        let capped = self.cap_refusal(&l, actor(who), &p, now).is_some()
                            || self.cap_refusal(&l, actor(who), &p, exec_block).is_some();
                        if !p.tokens_out.is_zero() && !p.completes && !capped {
                            acts.push((
                                i,
                                Act::Buy {
                                    who,
                                    plan: Box::new(p),
                                    l0: Box::new(l),
                                },
                            ));
                        }
                    }
                }
                LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed | LaunchState::Stuck => {
                    let can_unwind = unwind_allowed(&l, now + 1) && unwind_allowed(&l, exec_block);
                    let can_grad = grad_refusal(&l, now + 1).is_none() && grad_refusal(&l, exec_block).is_none();
                    if can_unwind && (!can_grad || self.rng.below(2) == 0) {
                        acts.push((i, Act::Unwind { l0: Box::new(l) }));
                    } else if can_grad && l.state != LaunchState::Stuck {
                        let (step, answer) = effective_step(&l).unwrap();
                        acts.push((
                            i,
                            Act::Grad {
                                step,
                                answer,
                                l0: Box::new(l),
                            },
                        ));
                    }
                }
                LaunchState::Graduated | LaunchState::Spawning => {}
            }
        }
        if acts.len() < 2 {
            return self.op_buy_random().await;
        }
        if let Some((i, _)) = acts.iter().find(|(_, a)| matches!(a, Act::Buy { .. } | Act::Sell { .. })) {
            let i = *i;
            if self.info(i).await.state == LaunchState::Trading {
                let pos = acts.iter().position(|(j, _)| *j == i).unwrap();
                let who = self.user();
                acts.insert(pos + 1, (i, Act::DupBuy { who }));
            }
        }
        let names: Vec<String> = acts
            .iter()
            .map(|(i, a)| match a {
                Act::Buy { who, plan, .. } => format!("{i}:buy({who},{})", plan.gross_used),
                Act::Sell { who, amount, .. } => format!("{i}:sell({who},{amount})"),
                Act::Grad { step, .. } => format!("{i}:grad({step:?})"),
                Act::Unwind { .. } => format!("{i}:unwind"),
                Act::DupBuy { who } => format!("{i}:dupbuy({who})"),
            })
            .collect();
        self.note(format!("concurrent block: {names:?}"));
        let before = self.snap();
        let mut mids = Vec::new();
        for (i, act) in &acts {
            let token = self.launches[*i].token;
            let mid = match act {
                Act::Buy { who, plan, .. } => queue_launchpad_call(&self.h, *who, "Buy", (token, U256::zero(), u32::MAX), plan.gross_used),
                Act::Sell { who, amount, .. } => queue_launchpad_call(&self.h, *who, "Sell", (token, *amount, 0u128, u32::MAX), 0),
                Act::Grad { .. } => queue_launchpad_call(&self.h, KEEPER, "Graduate", (token,), 0),
                Act::Unwind { .. } => queue_launchpad_call(&self.h, KEEPER, "Unwind", (token,), 0),
                Act::DupBuy { who } => queue_launchpad_call(&self.h, *who, "Buy", (token, U256::zero(), u32::MAX), vara(3)),
            };
            mids.push(mid);
        }
        let results = self.run_until(&mids, 40, 1);
        let mut expected: Vec<(u64, i128)> = Vec::new();
        for ((i, act), mid) in acts.iter().zip(&mids) {
            let i = *i;
            let token = self.launches[i].token;
            match act {
                Act::Buy { who, plan, l0 } => {
                    assert!(!trapped(&results, *mid), "concurrent buy on launch {i} failed");
                    let r: Result<TradeReceipt, LaunchpadError> =
                        decode_reply("Launchpad", "Buy", &reply_in(&results, *mid).unwrap()).unwrap();
                    let r = r.expect("concurrent buy ok");
                    assert_eq!(
                        (r.vara, r.tokens, r.fee),
                        (plan.gross_used, plan.tokens_out, plan.fee),
                        "concurrent buy receipt"
                    );
                    self.book_buy(i, l0, *who, plan, exec_block);
                    expected.push((*who, -(plan.gross_used as i128)));
                    self.stats.buys += 1;
                }
                Act::Sell {
                    who,
                    amount,
                    gross,
                    net,
                    fee,
                    l0,
                } => {
                    assert!(!trapped(&results, *mid), "concurrent sell on launch {i} failed");
                    let r: Result<TradeReceipt, LaunchpadError> =
                        decode_reply("Launchpad", "Sell", &reply_in(&results, *mid).unwrap()).unwrap();
                    let r = r.expect("concurrent sell ok");
                    assert_eq!((r.vara, r.tokens, r.fee), (*net, *amount, *fee), "concurrent sell receipt");
                    self.book_sell(i, l0, *who, *amount, *gross, *net);
                    expected.push((*who, if *net < ED { 0 } else { *net as i128 }));
                    if l0.state == LaunchState::Aborted {
                        self.stats.redemptions += 1;
                    }
                    self.stats.sells += 1;
                }
                Act::Grad { step, answer, l0 } => {
                    let l1 = self.info(i).await;
                    assert!(
                        !trapped(&results, *mid),
                        "concurrent graduate on launch {i} at {step:?} was refused: {:?}",
                        reply_in(&results, *mid).map(|b| String::from_utf8_lossy(&b).into_owned())
                    );
                    let r: Result<GradStep, LaunchpadError> =
                        decode_reply("Launchpad", "Graduate", &reply_in(&results, *mid).unwrap()).unwrap();
                    let next = r.unwrap_or_else(|e| core::panic!("concurrent graduation step {step:?} of launch {i} failed: {e:?}"));
                    let retry_ok = *step == GradStep::AddLiquidity && l0.pre_add_balances.is_some() && next == GradStep::AddLiquidity;
                    assert!(
                        next == *answer || retry_ok,
                        "concurrent graduation of launch {i} at {step:?} answered {next:?}, expected {answer:?}"
                    );
                    assert_eq!(l1.step, next);
                    self.check_grad_events(&results, token, l0, &l1, "concurrent graduate");
                    self.book_grad(i, l0, &l1);
                    self.stats.grad_steps += 1;
                }
                Act::Unwind { l0 } => {
                    let l1 = self.info(i).await;
                    assert!(!trapped(&results, *mid), "concurrent unwind on launch {i} was refused");
                    let r: Result<(), LaunchpadError> = decode_reply("Launchpad", "Unwind", &reply_in(&results, *mid).unwrap()).unwrap();
                    r.unwrap_or_else(|e| core::panic!("concurrent unwind of launch {i} failed: {e:?}"));
                    assert_eq!(l1.state, LaunchState::Aborted);
                    if l0.wrapped {
                        assert_eq!(l1.escrow, l0.escrow + l0.pool_vara);
                    }
                    self.check_grad_events(&results, token, l0, &l1, "concurrent unwind");
                    self.book_grad(i, l0, &l1);
                    self.stats.unwinds += 1;
                    if l0.state == LaunchState::Stuck {
                        self.stats.stuck_unwinds += 1;
                    }
                }
                Act::DupBuy { who } => {
                    assert!(trapped(&results, *mid), "a second trade on a busy launch was accepted");
                    expected.push((*who, 0));
                    self.stats.rejected += 1;
                }
            }
        }
        self.expect_deltas_tol(&before, &expected, "concurrent block", GRAD_GAS_TOL * 4);
        self.stats.concurrent_blocks += 1;
    }

    /// A `Graduate` sent raw with too little gas for its step (1 to 700 Ggas), at any step: it is
    /// refused, starved before or after its calls, or does the step. A starved attempt is never
    /// the launch's failure: no clock, no `Failed`, no `Stuck`, no lock left, and every moved
    /// state or step has its event (H-01, RCA-06).
    async fn op_starve(&mut self) {
        let mut cands = Vec::new();
        for i in 0..self.launches.len() {
            if !self.launches[i].irregular && effective_step(&self.info(i).await).is_some() {
                cands.push(i);
            }
        }
        if cands.is_empty() {
            return self.op_graduate().await;
        }
        let i = cands[self.pick_idx(cands.len())];
        let token = self.launches[i].token;
        let gas = match self.rng.below(4) {
            0 => self.rng.range(1, 30),
            1 => self.rng.range(30, 120),
            2 => self.rng.range(120, 400),
            _ => self.rng.range(400, 699),
        } as u64
            * GIGA
            + self.rng.below(GIGA as u128) as u64;
        let l0 = self.info(i).await;
        let at = self.next_block();
        let refusal = grad_refusal(&l0, at);
        self.note(format!(
            "starved graduate of launch {i} {:?}/{:?} with {gas} gas (refusal {refusal:?})",
            l0.state, l0.step
        ));
        let before = self.snap();
        let mid = self.send_raw(RUNNER, "Graduate", (token,), gas, 0);
        let results = self.run_until(&[mid], 12, 2);
        let l1 = self.info(i).await;
        let reply = reply_in(&results, mid).map(|b| String::from_utf8_lossy(&b).into_owned());
        assert!(!l1.lock, "a starved Graduate ({gas} gas) left launch {i} locked: {reply:?}");
        if refusal.is_some() {
            assert_eq!(core(&l1), core(&l0), "a refused starved Graduate changed the launch");
            self.stats.rejected += 1;
            return;
        }
        if l1.failed_since.is_some() {
            assert_eq!(
                l1.failed_since, l0.failed_since,
                "a starved Graduate ({gas} gas) started the unwind clock of launch {i}: {reply:?}"
            );
        }
        assert!(
            !(l1.state == LaunchState::Failed && l0.state != LaunchState::Failed) && l1.state != LaunchState::Stuck,
            "a starved Graduate ({gas} gas) failed launch {i}: {:?} -> {:?} ({}) {reply:?}",
            l0.state,
            l1.state,
            l1.fail_reason
        );
        self.check_grad_events(&results, token, &l0, &l1, "starved graduate");
        self.book_grad(i, &l0, &l1);
        let progressed = l1.step != l0.step || l1.state != l0.state;
        self.stats.starved_grads += 1;
        if progressed {
            self.stats.starved_progress += 1;
        } else {
            self.stats.starved_noop += 1;
        }
        if l1.pre_add_balances.is_some() && l0.pre_add_balances.is_none() {
            self.stats.starved_deposit_pending += 1;
        }
        self.note(format!(
            "  -> {:?}/{:?} wrapped {} pending {} ({reply:?})",
            l1.state,
            l1.step,
            l1.wrapped,
            l1.pre_add_balances.is_some()
        ));
        self.expect_deltas_tol(&before, &[], "starved graduate", GRAD_GAS_TOL);
    }

    /// Runs launch `i`'s graduation, one strict step at a time, up to `target`; whether it is there.
    async fn drive_to(&mut self, i: usize, target: GradStep) -> bool {
        for _ in 0..12 {
            let l = self.info(i).await;
            if l.state == LaunchState::Graduating && l.step == target {
                return true;
            }
            if effective_step(&l).is_none() || grad_refusal(&l, self.next_block()).is_some() {
                return false;
            }
            let caller = self.user();
            if self.grad_once(i, caller, false).await.is_err() {
                return false;
            }
            self.check("graduate step").await;
        }
        false
    }

    /// The attacker's forwarding programs, each holding dust wVARA with `pair` approved.
    fn ensure_proxies(&mut self, pair: ActorId) {
        let sys = self.h.system();
        if self.proxies.is_empty() {
            for k in 0..PROXIES {
                let proxy = Program::from_binary_with_id(sys, 4_000 + k, test_proxy::WASM_BINARY);
                proxy.send_bytes(ATTACKER, Vec::<u8>::new());
                sys.run_next_block();
                self.proxies.push(proxy.id());
            }
            call_raw(sys, self.h.wvara, ATTACKER, encode_call("VftNativeExchange", "Mint", ()), vara(1));
            for p in &self.proxies {
                call_raw(
                    sys,
                    self.h.wvara,
                    ATTACKER,
                    encode_call("Vft", "Transfer", (*p, U256::from(DUST))),
                    0,
                );
            }
        }
        if self.proxy_pairs.insert(pair.into_bytes()) {
            for p in &self.proxies {
                let approve = encode_call("Vft", "Approve", (pair, U256::MAX));
                sys.get_program(*p).unwrap().send_bytes(ATTACKER, (self.h.wvara, approve).encode());
                sys.run_next_block();
            }
        }
    }

    /// Queues the attacker's dust `Pair.AddLiquidity` behind `hops` forwarding programs.
    fn queue_collider(&self, pair: ActorId, hops: usize) -> MessageId {
        let dust = U256::from(DUST);
        let call = encode_call("Pair", "AddLiquidity", (dust, dust, U256::zero(), U256::zero(), u64::MAX));
        let mut inner = (pair, call).encode();
        for proxy in self.proxies[1..hops].iter().rev() {
            inner = (*proxy, inner).encode();
        }
        self.sys()
            .get_program(self.proxies[0])
            .unwrap()
            .send_bytes_with_gas(ATTACKER, inner, 745 * GIGA, 0)
    }

    /// A third party holds the launch's RivrDEX pair: its own `CreatePair` before the launch looks
    /// for one (and a holder's deposit straight into the empty pair), or a dust `AddLiquidity`
    /// timed through forwarding programs into the block of the launch's deposit or LP burn
    /// (RCA-01, RCA-05). Neither is the launch's failure: no clock, no `Failed`; a refused deposit
    /// is settled by the next call, a refused burn is deferred.
    async fn op_veto(&mut self) {
        if self.rng.below(3) == 0 {
            let mut cands = Vec::new();
            for i in 0..self.launches.len() {
                let l = self.info(i).await;
                if matches!(l.state, LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed)
                    && matches!(l.step, GradStep::WrapVara | GradStep::FindOrCreatePair)
                    && l.pair.is_zero()
                    && !self.launches[i].irregular
                {
                    cands.push(i);
                }
            }
            if !cands.is_empty() {
                let i = cands[self.pick_idx(cands.len())];
                return self.third_party_pair(i).await;
            }
        }
        let mut cands = Vec::new();
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            let at_step = (l.step == GradStep::AddLiquidity && !l.liquidity_added) || (l.step == GradStep::BurnLp && !l.lp_burn_deferred);
            if l.state == LaunchState::Graduating
                && at_step
                && !self.launches[i].irregular
                && grad_refusal(&l, self.next_block() + 80).is_none()
            {
                cands.push(i);
            }
        }
        if cands.is_empty() {
            // Bring a launch that is graduating to the deposit (or, at times, to the burn).
            let target = if self.rng.below(10) < 7 {
                GradStep::AddLiquidity
            } else {
                GradStep::BurnLp
            };
            let mut ready = Vec::new();
            for i in 0..self.launches.len() {
                let l = self.info(i).await;
                if matches!(l.state, LaunchState::Ready | LaunchState::Graduating)
                    && before_deposit(&l.step)
                    && l.pre_add_balances.is_none()
                    && !self.launches[i].irregular
                    && !deadline_passed(&l, self.next_block() + 200)
                {
                    ready.push(i);
                }
            }
            // The pair pulls wVARA first only when it sorts first: then a dust call can hold the
            // pair while the deposit's first transfer is out (`recheck_a_veto.rs`).
            let wvara_first: Vec<usize> = ready.iter().copied().filter(|j| self.h.wvara < self.launches[*j].token).collect();
            if !wvara_first.is_empty() && self.rng.below(5) != 0 {
                ready = wvara_first;
            }
            if ready.is_empty() {
                return self.op_graduate().await;
            }
            let i = ready[self.pick_idx(ready.len())];
            if !self.drive_to(i, target).await {
                return;
            }
            cands.push(i);
        }
        let i = cands[self.pick_idx(cands.len())];
        let token = self.launches[i].token;
        let pair = self.info(i).await.pair;
        self.ensure_proxies(pair);
        let l0 = self.info(i).await;
        if grad_refusal(&l0, self.next_block()).is_some() {
            return;
        }
        // The launch's `Graduate` first, the dust call after it, delayed by `hops` forwarders so it
        // reaches the pair while the launch's call is in flight. The delays that collide are the
        // ones `recheck_a_veto.rs` found: 10 to 22 hops at the deposit, 2 or 3 (and a second call
        // 4 to 8 hops behind) at the burn; a few random others.
        let (h1, h2) = match (l0.step == GradStep::AddLiquidity, self.rng.below(5)) {
            (_, 0) => (self.rng.range(2, PROXIES as u128 - 2) as usize, 0),
            (true, _) => (self.rng.range(9, 20) as usize, 0),
            (false, k) => (self.rng.range(2, 3) as usize, if k < 3 { self.rng.range(4, 8) as usize } else { 0 }),
        };
        self.note(format!(
            "collide a dust AddLiquidity ({h1}/{h2} hops) with launch {i}'s {:?}",
            l0.step
        ));
        let before = self.snap();
        let g = self.send_raw(RUNNER, "Graduate", (token,), 700 * GIGA, 0);
        let mut mids = vec![g, self.queue_collider(pair, h1)];
        if h2 != 0 {
            mids.push(self.queue_collider(pair, h2));
        }
        let results = self.run_until(&mids, 16, 2);
        let l1 = self.info(i).await;
        let reply = reply_in(&results, g).map(|b| String::from_utf8_lossy(&b).into_owned());
        assert!(!l1.lock, "launch {i} left locked after a collision");
        if l1.failed_since.is_some() {
            assert_eq!(
                l1.failed_since, l0.failed_since,
                "a third party started launch {i}'s unwind clock: {reply:?}"
            );
        }
        assert!(
            !matches!(l1.state, LaunchState::Failed | LaunchState::Stuck),
            "a third party failed launch {i}: {:?} ({}) {reply:?}",
            l1.state,
            l1.fail_reason
        );
        match l0.step {
            GradStep::AddLiquidity => {
                assert!(
                    (l1.liquidity_added && l1.step == GradStep::BurnLp) || l1.step == GradStep::AddLiquidity,
                    "deposit under collision: {:?} {reply:?}",
                    l1.step
                );
                self.stats.veto_deposits += 1;
                if !l1.liquidity_added {
                    self.stats.veto_retries += 1;
                }
            }
            _ => {
                assert_eq!(l1.step, GradStep::UnlockTransfers, "LP burn under collision: {reply:?}");
                if l1.lp_burn_deferred {
                    self.stats.veto_deferred += 1;
                }
            }
        }
        let (r0, r1) = pair_reserves(self.sys(), pair);
        if l1.liquidity_added {
            let (rw, rt) = if l1.wvara_is_token0 { (r0, r1) } else { (r1, r0) };
            assert_eq!(
                (rw, rt),
                (U256::from(l1.pool_vara), l1.pool_tokens),
                "the attacker added nothing to the pool"
            );
        } else {
            assert_eq!(
                (r0, r1),
                (U256::zero(), U256::zero()),
                "the pair stays empty until the launch's deposit"
            );
        }
        if std::env::var("G2_VERBOSE").is_ok() {
            println!(
                "G2-VETO seed {} {:?} hops {h1}/{h2} wvara first {}: {:?}/{:?} added {} pending {} deferred {}",
                self.seed,
                l0.step,
                l0.wvara_is_token0,
                l1.state,
                l1.step,
                l1.liquidity_added,
                l1.pre_add_balances.is_some(),
                l1.lp_burn_deferred
            );
        }
        self.check_grad_events(&results, token, &l0, &l1, "collision");
        self.book_grad(i, &l0, &l1);
        self.expect_deltas_tol(&before, &[], "collision", GRAD_GAS_TOL);
        self.stats.vetoes += 1;
    }

    async fn third_party_pair(&mut self, i: usize) {
        let token = self.launches[i].token;
        self.note(format!("a third party creates launch {i}'s pair"));
        let sys = self.h.system();
        let mid = sys.get_program(self.h.factory).unwrap().send_bytes_with_value(
            ATTACKER,
            encode_call("Factory", "CreatePair", (self.h.wvara, token)),
            vara(1),
        );
        let _ = self.run_until(&[mid], 8, 1);
        let pair = factory_get_pair(self.sys(), self.h.factory, self.h.wvara, token);
        if pair.is_zero() {
            self.note("  -> the factory refused it".into());
            return;
        }
        self.stats.third_party_pairs += 1;
        // A holder deposits straight into the empty pair: the curve token is locked, so the
        // deposit fails, the holder keeps both tokens and the pair stays empty.
        let holder = self.launches[i].held.iter().find(|(_, a)| !a.is_zero()).map(|(u, a)| (*u, *a));
        let Some((who, have)) = holder else { return };
        if self.rng.below(2) == 0 {
            return;
        }
        let sys = self.h.system();
        let wv = vara(1) / 2;
        let w_before = vft_balance(sys, self.h.wvara, actor(who));
        call_raw(sys, self.h.wvara, who, encode_call("VftNativeExchange", "Mint", ()), wv);
        let _ = vft_approve(sys, self.h.wvara, who, pair, U256::from(wv));
        let amt = (have / U256::from(10u32)).max(U256::one());
        let _ = vft_approve(sys, token, who, pair, amt);
        let (t0, _) = pair_tokens(sys, pair);
        let (a0, a1) = if t0 == self.h.wvara {
            (U256::from(wv), amt)
        } else {
            (amt, U256::from(wv))
        };
        let mid = sys.get_program(pair).unwrap().send_bytes_with_gas(
            who,
            encode_call("Pair", "AddLiquidity", (a0, a1, U256::zero(), U256::zero(), u64::MAX)),
            700 * GIGA,
            0,
        );
        let _ = self.run_until(&[mid], 10, 2);
        let sys = self.h.system();
        assert_eq!(
            pair_reserves(sys, pair),
            (U256::zero(), U256::zero()),
            "a holder's deposit before graduation must fail"
        );
        assert_eq!(vft_balance(sys, token, actor(who)), have, "the holder keeps its curve tokens");
        assert_eq!(
            vft_balance(sys, self.h.wvara, actor(who)),
            w_before + U256::from(wv),
            "the holder keeps its wVARA"
        );
        self.stats.direct_pair_calls += 1;
    }

    /// A wVARA reply that arrives after the launchpad's reply timeout: the mint of a wrap, or the
    /// burn of an unwind. Before it is booked, a `Graduate` of the same launch is refused (the
    /// pending-reply guard); when it arrives `handle_reply` books it all the same. After a late
    /// burn the launch may re-wrap (a `Graduate` that is not progress) or unwind.
    async fn op_wvara_stall(&mut self) {
        let mut wraps = Vec::new();
        let mut burns = Vec::new();
        for i in 0..self.launches.len() {
            if self.launches[i].irregular {
                continue;
            }
            let l = self.info(i).await;
            let soon = self.next_block() + 3;
            // A launch whose late mint was already booked wraps nothing (`step_wrap` returns at once).
            if effective_step(&l).is_some_and(|(s, _)| s == GradStep::WrapVara) && !l.wrapped && grad_refusal(&l, soon).is_none() {
                wraps.push(i);
            }
            // A wrapped launch before its deposit whose unwind opens soon (its failure's timeout,
            // or its listing deadline): the fuzzer waits for it.
            if l.wrapped && matches!(l.state, LaunchState::Graduating | LaunchState::Failed) && is_unwindable(&l) {
                let mut opens = l.ready_at.saturating_add(l.listing_deadline_blocks);
                if let (LaunchState::Failed, Some(at)) = (&l.state, l.failed_since) {
                    opens = opens.min(at + l.graduation_timeout_blocks);
                }
                if opens <= self.sys().block_height() + MAX_DEADLINE_JUMP {
                    burns.push((i, opens));
                }
            }
        }
        let wraps: Vec<(usize, u32)> = wraps.into_iter().map(|i| (i, 0)).collect();
        let unwind = !burns.is_empty() && (wraps.is_empty() || self.rng.below(2) == 0);
        let pool = if unwind { &burns } else { &wraps };
        if pool.is_empty() {
            return self.op_graduate().await;
        }
        let (i, opens) = pool[self.pick_idx(pool.len())];
        self.wvara_stall_on(i, unwind, opens).await
    }

    /// The late wVARA reply of launch `i`'s wrap (`Graduate`) or, from block `opens`, of its
    /// unwind's burn (see `op_wvara_stall`).
    async fn wvara_stall_on(&mut self, i: usize, unwind: bool, opens: u32) {
        let token = self.launches[i].token;
        if unwind && self.next_block() < opens {
            self.sys().run_to_block(opens - 1);
        }
        let l0 = self.info(i).await;
        let at = self.next_block();
        let ok = if unwind {
            unwind_allowed(&l0, at)
        } else {
            grad_refusal(&l0, at).is_none()
        };
        if !ok {
            return;
        }
        let method = if unwind { "Unwind" } else { "Graduate" };
        // How many dispatches run before the queue freezes. A wrap sends the mint from the
        // `Graduate` itself (1). An unwind first asks wVARA for the launchpad's balance and sends
        // the burn from its continuation: the call, the query, its reply and the continuation (4)
        // stall the burn; sometimes the query itself is stalled instead (1).
        let burn_stall = unwind && self.rng.below(4) != 0;
        let k = if burn_stall { 4 } else { 1 };
        self.note(format!(
            "{method} of launch {i} frozen after {k} dispatches ({:?}/{:?})",
            l0.state, l0.step
        ));
        let before = self.snap();
        let mid = self.send_raw(RUNNER, method, (token,), 700 * GIGA, 0);
        let ran = self.run_dispatches(k);
        for _ in 0..(self.cfg.gas.reply_timeout + 3) {
            self.sys().run_next_block_with_allowance(1);
        }
        // Sent while the wVARA reply is still due: it must be refused.
        let guard = self.send_raw(RUNNER, "Graduate", (token,), 700 * GIGA, 0);
        let results = self.run_until(&[mid, guard], 10, 2);
        let l1 = self.info(i).await;
        assert!(!l1.lock, "launch {i} left locked after a late wVARA reply");
        let guard_text = reply_in(&results, guard)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let guard_refused = trapped(&results, guard) && guard_text.contains("GraduationInProgress");
        let reply = reply_in(&results, mid).expect("the message answered");
        // Did the queue freeze between the wVARA call and its reply? Then the call gave up
        // (`GraduationFailed`), the reply is booked late, and the guard met the pending reply.
        let late = if unwind {
            let r: Result<(), LaunchpadError> = decode_reply("Launchpad", "Unwind", &reply).expect("decodable unwind reply");
            match r {
                Err(LaunchpadError::GraduationFailed { retryable: true, .. }) if !l1.wrapped => {
                    assert_eq!(
                        (l1.state.clone(), l1.step.clone(), l1.failed_since),
                        (l0.state.clone(), l0.step.clone(), l0.failed_since)
                    );
                    assert_eq!(l1.escrow, l0.escrow + l0.pool_vara, "the late burn's VARA is back in the escrow");
                    self.stats.unwind_reply_stalls += 1;
                    true
                }
                Err(LaunchpadError::GraduationFailed { retryable: true, .. }) => {
                    // The balance query timed out instead: no burn was sent. Unless the guard
                    // then ran a step of its own, nothing moved.
                    if trapped(&results, guard) {
                        assert_eq!(core(&l1), core(&l0), "a timed-out balance query moved the launch");
                    }
                    self.stats.unwind_query_stalls += 1;
                    false
                }
                Ok(()) => {
                    assert_eq!(l1.state, LaunchState::Aborted);
                    self.stats.stall_missed += 1;
                    false
                }
                other => core::panic!("unwind with a late burn answered {other:?}"),
            }
        } else {
            let r: Result<GradStep, LaunchpadError> = decode_reply("Launchpad", "Graduate", &reply).expect("decodable graduate reply");
            assert!(l1.wrapped, "the mint is booked, late or not");
            match r {
                Err(LaunchpadError::GraduationFailed { retryable: true, .. }) => {
                    // A wVARA timeout is a real failure of the step: Failed, with its clock.
                    assert_eq!(l1.state, LaunchState::Failed);
                    assert!(l1.failed_since.is_some());
                    if l0.failed_since.is_some() {
                        assert_eq!(l1.failed_since, l0.failed_since);
                    }
                    self.stats.wvara_reply_stalls += 1;
                    true
                }
                Ok(_) => {
                    self.stats.stall_missed += 1;
                    false
                }
                other => core::panic!("graduate with a late mint answered {other:?}"),
            }
        };
        if late {
            assert!(
                guard_refused,
                "a Graduate ran while launch {i}'s wVARA reply was due ({ran} dispatches before the freeze): {guard_text}"
            );
            self.stats.pending_reply_guards += 1;
        }
        self.check_grad_events(&results, token, &l0, &l1, "late wVARA reply");
        self.book_grad(i, &l0, &l1);
        self.expect_deltas_tol(&before, &[], "late wVARA reply", GRAD_GAS_TOL);
        if unwind && l1.state != LaunchState::Aborted {
            self.check("late burn").await;
            // The half-finished unwind: anyone re-wraps it (a Graduate) or finishes it.
            if self.rng.below(2) == 0 && grad_refusal(&l1, self.next_block()).is_none() {
                let _ = self.grad_once(i, KEEPER, false).await;
            } else {
                let who = self.user();
                self.unwind_try(i, who, false).await;
            }
        }
    }

    /// The listing deadline (OD-3): one block before it a launch that has not deposited still
    /// cannot be unwound (unless its own failure timed out); from it, `Graduate` before the
    /// deposit panics `ListingDeadlinePassed` and anyone unwinds it.
    async fn op_deadline(&mut self) {
        let h = self.sys().block_height();
        let mut cands = Vec::new();
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            if matches!(l.state, LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed)
                && is_unwindable(&l)
                && !self.launches[i].irregular
            {
                let d = l.ready_at.saturating_add(l.listing_deadline_blocks);
                if d <= h + MAX_DEADLINE_JUMP {
                    cands.push((i, d));
                }
            }
        }
        if cands.is_empty() {
            return self.op_graduate().await;
        }
        let (i, d) = cands[self.pick_idx(cands.len())];
        let token = self.launches[i].token;
        let l = self.info(i).await;
        if d > self.sys().block_height() + 3 {
            self.sys().run_to_block(d - 2);
            let allowed = unwind_allowed(&l, d - 1);
            assert!(!deadline_passed(&l, d - 1));
            self.note(format!(
                "unwind launch {i} one block before its listing deadline {d} (allowed {allowed})"
            ));
            let before = self.snap();
            let res = self.h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
            assert_eq!(self.sys().block_height(), d - 1, "the unwind ran in the block before the deadline");
            let l1 = self.info(i).await;
            if allowed {
                res.expect("unwind call").expect("unwind ok");
                self.book_grad(i, &l, &l1);
                self.expect_deltas_tol(&before, &[(BUYER, 0)], "unwind before the deadline", GRAD_GAS_TOL);
                self.stats.unwinds += 1;
                return;
            }
            assert!(err_text(&res).contains("NotUnwindable"), "{}", err_text(&res));
            assert_eq!(core(&l1), core(&l));
        }
        let at = self.next_block();
        assert!(deadline_passed(&l, at));
        self.note(format!("graduate launch {i} past its listing deadline {d} (at {at})"));
        let res = self.h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
        assert!(
            err_text(&res).contains("ListingDeadlinePassed"),
            "graduate past the deadline: {}",
            err_text(&res)
        );
        assert_eq!(core(&self.info(i).await), core(&l));
        self.stats.deadline_refusals += 1;
        let who = self.user();
        assert!(
            self.unwind_try(i, who, false).await,
            "anyone unwinds a launch past its listing deadline"
        );
        self.stats.deadline_unwinds += 1;
    }

    // ------------------------------------------------------------------ admin, donations, misc

    /// An admin change through the timelock (24 hours of blocks pass), or the immediate pause.
    /// Changes the configuration cannot take are refused when queued; some are applied too early
    /// and cancelled, or applied twice.
    async fn op_admin(&mut self) {
        if self.rng.below(3) == 0 || self.paused {
            let paused = !self.paused;
            let at = self.next_block();
            self.note_pause(paused, at);
            self.note(format!("set paused buys {paused} at {at}"));
            self.h
                .svc()
                .set_paused_buys(paused)
                .with_params(|p| p.with_actor_id(actor(ADMIN)))
                .await
                .expect("pause");
            self.stats.pauses += 1;
            return;
        }
        let c = self.cfg.clone();
        let change = match self.rng.below(9) {
            0 => {
                let fee_bps = self.rng.pick(&[0u16, 30, 100, 300]);
                let creator_fee_bps = self.rng.below(fee_bps as u128 + 1) as u16;
                let graduation_fee_vara =
                    self.rng
                        .pick(&[c.pair_creation_fee_vara, vara(3), c.raise_target_vara / 8, c.raise_target_vara / 4]);
                AdminChange::Fees {
                    fee_bps,
                    creator_fee_bps,
                    graduation_fee_vara,
                }
            }
            1 => AdminChange::LaunchFee(self.rng.pick(&[0u128, vara(1), vara(7), vara(100), ED - 1])),
            2 => AdminChange::AntiSnipe {
                snipe_window_blocks: self.rng.pick(&[0u32, 30, 1_200]),
                snipe_max_buy_bps: self.rng.pick(&[10u16, 100, 2_500, 10_000]),
                creator_max_bps: self.rng.pick(&[0u16, 200, 5_000, 10_000]),
            },
            3 => AdminChange::Limits {
                min_trade_vara: self.rng.pick(&[vara(1) / 2, vara(1), vara(3)]),
                min_free_balance: self.rng.pick(&[ED, vara(5)]),
                graduation_timeout_blocks: self.rng.pick(&[600u32, 1_000, 2_000, 5_000]),
                launch_cooldown_blocks: 0,
            },
            4 => AdminChange::LaunchPolicy {
                graduation_creator_share_bps: self.rng.pick(&[0u16, 2_500, 5_000, 10_000]),
                max_launches_per_day: 1_000,
            },
            5 => AdminChange::RaiseTarget(self.rng.pick(&[vara(150), vara(600), vara(2_000)]).max(c.graduation_fee_vara * 4)),
            6 => AdminChange::Treasury(actor(self.rng.pick(&[TREASURY, TREASURY2]))),
            7 => {
                // Pairs the costliest step (ten calls in `AddLiquidity`) still fits in a block with.
                let (ops, deposit) = self.rng.pick(&[(20u64, 20u64), (25, 20), (22, 22), (20, 12)]);
                AdminChange::Gas(GasConfig {
                    gas_for_token_ops: ops * GIGA,
                    gas_for_reply_deposit: deposit * GIGA,
                    ..gas_config()
                })
            }
            _ => AdminChange::Graduation(GraduationTerms {
                listing_deadline_blocks: self.rng.pick(&[599u32, 600, 3_000, 40_000, LISTING_DEADLINE]),
                stuck_timeout_blocks: self.rng.pick(&[1_000u32, 1_500, STUCK_TIMEOUT, 30_000]),
                pair_settle_blocks: self.rng.pick(&[42u32, PAIR_SETTLE, 600]),
            }),
        };
        let mut next = c.clone();
        apply_change_to(&mut next, &change);
        let valid = config_ok(&next);
        self.note(format!("admin change {change:?} (valid {valid})"));
        let by_admin = |p: GtestParams| p.with_actor_id(actor(ADMIN));
        let queued = self.h.svc().queue_change(change.clone()).with_params(by_admin).await;
        if !valid {
            assert!(
                err_text(&queued).contains("BadConfig"),
                "a change the configuration cannot take was queued: {}",
                err_text(&queued)
            );
            self.stats.admin_refused += 1;
            return;
        }
        let id = queued.unwrap_or_else(|e| core::panic!("a valid change was refused: {}", err_text::<()>(&Err(e))));
        if self.rng.below(8) == 0 {
            // Applied before its eta: refused. Cancelled: nothing changes, it is gone.
            let early = self.h.svc().apply_change(id).with_params(by_admin).await;
            assert!(err_text(&early).contains("ChangeNotReady"), "{}", err_text(&early));
            self.h.svc().cancel_change(id).with_params(by_admin).await.expect("cancel");
            self.sys().run_to_block(self.sys().block_height() + ADMIN_DELAY);
            let late = self.h.svc().apply_change(id).with_params(by_admin).await;
            assert!(err_text(&late).contains("ChangeNotFound"), "{}", err_text(&late));
            assert_eq!(
                self.h.svc().config().await.unwrap(),
                c,
                "a cancelled change reached the configuration"
            );
            assert_eq!(self.h.svc().terms_version().await.unwrap(), self.terms_version);
            self.stats.admin_cancelled += 1;
            return;
        }
        self.sys().run_to_block(self.sys().block_height() + ADMIN_DELAY);
        self.h.svc().apply_change(id).with_params(by_admin).await.expect("apply_change");
        self.terms_version = self.terms_version.wrapping_add(1);
        if self.rng.below(6) == 0 {
            let twice = self.h.svc().apply_change(id).with_params(by_admin).await;
            assert!(
                err_text(&twice).contains("ChangeNotFound"),
                "a change applied twice: {}",
                err_text(&twice)
            );
        }
        self.cfg = self.h.svc().config().await.unwrap();
        assert_eq!(self.cfg, next, "the applied change is exactly the queued one");
        assert_eq!(
            self.h.svc().terms_version().await.unwrap(),
            self.terms_version,
            "TermsVersion moves by one per applied change"
        );
        self.h.terms_version.set(self.terms_version);
        if matches!(change, AdminChange::Graduation(_)) {
            self.stats.graduation_term_changes += 1;
        }
        self.stats.admin_changes += 1;
    }

    /// wVARA or curve tokens sent straight to the launchpad by a user.
    async fn op_donate(&mut self) {
        let who = self.user();
        if self.rng.below(2) == 0 || self.launches.is_empty() {
            let amount = self.rng.range(1, vara(3));
            self.note(format!("{who} donates {amount} wVARA"));
            call_raw(self.sys(), self.h.wvara, who, encode_call("VftNativeExchange", "Mint", ()), amount);
            call_raw(
                self.sys(),
                self.h.wvara,
                who,
                encode_call("Vft", "Transfer", (self.h.launchpad_id, U256::from(amount))),
                0,
            );
            self.wvara_donated += amount;
            self.stats.donations += 1;
            return;
        }
        // Curve tokens: allowed while locked, because the launchpad is the token's admin.
        let i = self.pick_idx(self.launches.len());
        let l = self.info(i).await;
        let have = self.launches[i].held.get(&who).copied().unwrap_or_default();
        if have.is_zero()
            || !matches!(l.state, LaunchState::Trading | LaunchState::Ready | LaunchState::Graduating)
            || self.launches[i].irregular
        {
            return;
        }
        let amount = (have / U256::from(self.rng.range(2, 20))).max(U256::one());
        self.note(format!("{who} donates {amount} curve tokens of launch {i}"));
        let reply = call_raw(
            self.sys(),
            self.launches[i].token,
            who,
            encode_call("Vft", "Transfer", (self.h.launchpad_id, amount)),
            0,
        );
        assert_eq!(decode_reply::<bool>("Vft", "Transfer", &reply), Ok(true));
        *self.launches[i].held.get_mut(&who).unwrap() -= amount;
        self.launches[i].donated += amount;
        self.stats.donations += 1;
    }

    async fn op_misc(&mut self) {
        match self.rng.below(4) {
            0 => {
                let who = self.user();
                let value = vara(self.rng.range(1, 5));
                self.note(format!("top up {value} by {who}"));
                let before = self.snap();
                self.h
                    .svc()
                    .top_up_reserve()
                    .with_params(|p| p.with_actor_id(actor(who)).with_value(value))
                    .await
                    .expect("top up");
                self.bal += value;
                self.expect_deltas(&before, &[(who, -(value as i128))], "top up");
            }
            _ => {
                let Some(ml) = self.launches.first() else { return };
                let token = ml.token;
                let who = self.user();
                let before = self.snap();
                let which = self.rng.below(10);
                self.note(format!("negative op {which} by {who}"));
                let user = |p: GtestParams| p.with_actor_id(actor(who));
                let refused = match which {
                    0 => self
                        .h
                        .svc()
                        .sell(token, tokens(1), 0, u32::MAX)
                        .with_params(|p| p.with_actor_id(actor(who)).with_value(vara(2)))
                        .await
                        .is_err(),
                    1 => self
                        .h
                        .svc()
                        .claim_payout(token)
                        .with_params(|p| p.with_actor_id(actor(who)).with_value(vara(2)))
                        .await
                        .is_err(),
                    2 => self.h.svc().reconcile(token).with_params(user).await.is_err(),
                    3 => {
                        let l = self.h.info(token).await;
                        if unwind_allowed(&l, self.next_block()) {
                            true // anyone may unwind it now; `unwind_try` covers that
                        } else {
                            self.h.svc().unwind(token).with_params(user).await.is_err()
                        }
                    }
                    4 => self
                        .h
                        .svc()
                        .buy(token, U256::zero(), 0)
                        .with_params(|p| p.with_actor_id(actor(who)).with_value(vara(2)))
                        .await
                        .is_err(),
                    5 => self.h.svc().set_paused_buys(true).with_params(user).await.is_err(),
                    6 => self
                        .h
                        .svc()
                        .queue_change(AdminChange::LaunchFee(0))
                        .with_params(user)
                        .await
                        .is_err(),
                    7 => self.h.svc().apply_change(1).with_params(user).await.is_err(),
                    8 => self
                        .h
                        .svc()
                        .claim_all_payouts()
                        .with_params(|p| p.with_actor_id(actor(who)).with_value(vara(2)))
                        .await
                        .is_err(),
                    _ => self
                        .h
                        .svc()
                        .graduate(token)
                        .with_params(|p| p.with_actor_id(actor(who)).with_value(vara(2)))
                        .await
                        .is_err(),
                };
                assert!(refused, "negative op {which} was accepted");
                self.expect_deltas(&before, &[(who, 0)], "negative op");
                self.stats.rejected += 1;
            }
        }
    }

    async fn step(&mut self) {
        self.stats.steps += 1;
        // Weights per mode: launch, buy, sell, claim, graduate, fail, concurrent, admin, stuck
        // trade, stall deposit, reclaim, burn deferred, donate, misc, starve, veto, late wVARA
        // reply, deadline.
        const WEIGHTS: [[u128; 18]; 3] = [
            [14, 60, 44, 16, 22, 6, 10, 5, 6, 2, 3, 3, 4, 4, 6, 3, 3, 3],
            [14, 36, 14, 8, 40, 12, 36, 5, 4, 3, 4, 6, 2, 2, 12, 10, 8, 6],
            [14, 40, 14, 6, 28, 8, 14, 4, 8, 24, 20, 4, 6, 2, 8, 6, 10, 6],
        ];
        let weights = WEIGHTS[self.mode as usize];
        let mut roll = self.rng.below(weights.iter().sum());
        let mut op = 0;
        while roll >= weights[op] {
            roll -= weights[op];
            op += 1;
        }
        let started = std::time::Instant::now();
        match op {
            0 => self.op_launch().await,
            1 => self.op_buy_random().await,
            2 => self.op_sell_random().await,
            3 => self.op_claim().await,
            4 => self.op_graduate().await,
            5 => self.op_fail_graduation().await,
            6 => self.op_concurrent().await,
            7 => self.op_admin().await,
            8 => self.op_stuck_trade().await,
            9 => self.op_stall_deposit().await,
            10 => self.op_reclaim().await,
            11 => self.op_burn_deferred().await,
            12 => self.op_donate().await,
            13 => self.op_misc().await,
            14 => self.op_starve().await,
            15 => self.op_veto().await,
            16 => self.op_wvara_stall().await,
            _ => self.op_deadline().await,
        }
        self.op_secs[op] += started.elapsed().as_secs_f64();
        let started = std::time::Instant::now();
        self.check("step").await;
        self.op_secs[18] += started.elapsed().as_secs_f64();
    }

    /// No dead end: drives launch `i` to Trading, Graduated or Aborted with ordinary calls,
    /// waiting out whatever timeout or deadline stands in the way.
    async fn finish(&mut self, i: usize) {
        let mut failures = 0;
        for _ in 0..60 {
            let l = self.info(i).await;
            match l.state {
                LaunchState::Trading | LaunchState::Graduated | LaunchState::Aborted => return,
                LaunchState::Stuck => {
                    let stray = self.launches[i].stray;
                    if stray > 0 && self.rng.below(2) == 0 {
                        self.refund(i, stray);
                        let _ = self.reclaim(i).await;
                    }
                    let l = self.info(i).await;
                    if !unwind_allowed(&l, self.next_block()) {
                        let opens = l.failed_since.unwrap() + l.stuck_timeout_blocks;
                        self.sys().run_to_block(opens.max(self.sys().block_height() + 1));
                    }
                    assert!(self.unwind_try(i, KEEPER, false).await, "a stuck launch past its timeout unwinds");
                    self.stats.drain_unwinds += 1;
                }
                LaunchState::Ready | LaunchState::Graduating | LaunchState::Failed => {
                    let at = self.next_block();
                    let refusal = grad_refusal(&l, at);
                    if unwind_allowed(&l, at) && (refusal.is_some() || failures > 3 || self.rng.below(4) == 0) {
                        assert!(self.unwind_try(i, BUYER, false).await);
                        self.stats.drain_unwinds += 1;
                        continue;
                    }
                    if let Some(reason) = refusal {
                        core::panic!(
                            "dead end: launch {i} ({:?}/{:?}) can neither graduate ({reason}) nor unwind",
                            l.state,
                            l.step
                        );
                    }
                    if failures > 3 && l.state == LaunchState::Failed && is_unwindable(&l) {
                        // Keeps failing: wait out the failure's timeout, then unwind.
                        let opens = l.failed_since.unwrap() + l.graduation_timeout_blocks;
                        self.sys().run_to_block(opens.max(self.sys().block_height() + 1));
                        continue;
                    }
                    if let Some(sent) = l.pre_add_balances.map(|_| l.deposit_sent_at) {
                        let settle = self.cfg.graduation.pair_settle_blocks;
                        if self.sys().block_height() < sent + settle {
                            self.sys().run_to_block(sent + settle);
                        }
                    }
                    let res = self.grad_once(i, KEEPER, true).await;
                    let l1 = self.info(i).await;
                    if res.is_err() || l1.state == LaunchState::Failed {
                        failures += 1;
                    }
                    if l1.state == LaunchState::Graduated {
                        self.stats.drain_graduations += 1;
                    }
                }
                LaunchState::Spawning => core::panic!("launch {i} is still spawning"),
            }
        }
        let l = self.info(i).await;
        assert!(
            matches!(l.state, LaunchState::Trading | LaunchState::Graduated | LaunchState::Aborted),
            "dead end: launch {i} is still {:?} at {:?} ({}) after 60 rounds",
            l.state,
            l.step,
            l.fail_reason
        );
    }

    /// End of a sequence: no launch is left in a dead end, deferred burns are done, everybody
    /// exits what can be exited and claims what can be claimed. What is left owed is, by
    /// construction, unreachable; it is reported, not hidden.
    async fn drain(&mut self) {
        if self.paused {
            let at = self.next_block();
            self.note_pause(false, at);
            self.h
                .svc()
                .set_paused_buys(false)
                .with_params(|p| p.with_actor_id(actor(ADMIN)))
                .await
                .expect("unpause");
        }
        for i in 0..self.launches.len() {
            self.finish(i).await;
            self.check("finished").await;
        }
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            if l.lp_burn_deferred {
                self.burn_deferred(i, &l).await;
            }
            assert!(!self.info(i).await.lp_burn_deferred, "launch {i} ends with its LP not burned");
            // A pool returned after the unwind reaches the holders.
            if l.state == LaunchState::Aborted && (self.launches[i].stray > 0 || self.launches[i].returned > 0) {
                let stray = self.launches[i].stray;
                self.refund(i, stray);
                if self.info(i).await.pool_written_off > 0 {
                    let _ = self.reclaim(i).await;
                }
            }
        }
        self.check("finished and burned").await;
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            if matches!(l.state, LaunchState::Trading | LaunchState::Aborted) {
                // Every outstanding token is covered by the escrow: a full sell-back while
                // trading, the pro-rata redemption when aborted.
                if l.state == LaunchState::Aborted {
                    let owed: u128 = self.launches[i].held.values().filter_map(|t| plan_sell(&l, *t)).map(|p| p.0).sum();
                    assert!(owed <= l.escrow, "launch {i}: redemptions {owed} above the escrow {}", l.escrow);
                }
                let holders: Vec<(u64, U256)> = self.launches[i].held.iter().map(|(u, a)| (*u, *a)).collect();
                for (who, have) in holders {
                    if !have.is_zero() && plan_sell(&self.info(i).await, have).is_some() {
                        self.stats.steps += 1;
                        self.sell(i, who, have, 7).await;
                        self.check("drain sell").await;
                    }
                }
            }
        }
        for i in 0..self.launches.len() {
            let token = self.launches[i].token;
            let l = self.info(i).await;
            if l.creator_fees >= ED {
                let c = self.launches[i].creator;
                self.h
                    .svc()
                    .claim_creator_fees(token)
                    .with_params(|p| p.with_actor_id(actor(c)))
                    .await
                    .unwrap()
                    .unwrap();
                self.bal -= l.creator_fees;
                self.launches[i].creator_fees = 0;
            }
            if l.protocol_fees >= ED {
                self.h
                    .svc()
                    .claim_protocol_fees(token)
                    .with_params(|p| p.with_actor_id(actor(KEEPER)))
                    .await
                    .unwrap()
                    .unwrap();
                self.bal -= l.protocol_fees;
                self.launches[i].protocol_fees = 0;
            }
            if l.state == LaunchState::Aborted && l.reclaimed > 0 {
                let holders: Vec<u64> = self.launches[i].redeemed.keys().copied().collect();
                for who in holders {
                    self.claim_reclaimed(i, who).await;
                }
            }
        }
        for who in USERS {
            if self.model_payouts(who).iter().map(|(_, a)| *a).sum::<u128>() >= ED {
                self.claim_all(Some(who)).await;
            }
        }
        self.check("drained").await;
        for i in 0..self.launches.len() {
            let l = self.info(i).await;
            let sold = l.curve_supply - l.real_remaining;
            let held_total = self.launches[i].held.values().fold(U256::zero(), |a, b| a + *b);
            if matches!(l.state, LaunchState::Trading | LaunchState::Aborted) && held_total.is_zero() {
                // No holder is left (only donated tokens count as sold), yet this stays booked.
                self.stats.stranded_escrow += l.escrow;
                if sold.is_zero() {
                    assert!(
                        l.escrow < 100_000,
                        "launch {i}: {} planck of escrow with no token outstanding",
                        l.escrow
                    );
                    self.stats.stranded_escrow_no_tokens += l.escrow;
                }
            }
            if matches!(l.state, LaunchState::Graduated | LaunchState::Aborted) {
                self.stats.stranded_dust += l.creator_fees + l.protocol_fees + (l.reclaimed - self.launches[i].reclaim_paid_total);
            }
        }
        self.stats.stranded_dust += self.pending.values().sum::<u128>();
        self.stats.stranded_wvara += self.wvara_donated + self.launches.iter().map(|m| m.returned + m.stray).sum::<u128>();
    }
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|s| s.parse().ok()).unwrap_or(default)
}

async fn run_worker(worker: u64) {
    let seeds = env_u64("G2_SEEDS", 3);
    let steps = env_u64("G2_STEPS", 60);
    let base = env_u64("G2_BASE", 0);
    let started = std::time::Instant::now();
    let mut total = Stats::default();
    let mut secs = [0.0f64; 19];
    for n in 0..seeds {
        let seed = base + 1_000 * (worker + 1) + n;
        let mut w = World::new(seed).await;
        // Two launches up front so cross-launch effects are in play from the start.
        w.op_launch().await;
        w.op_launch().await;
        w.check("setup").await;
        for _ in 0..steps {
            w.step().await;
        }
        w.drain().await;
        println!(
            "G2-SEQ worker {worker} seed {seed} mode {}: {} steps, {} launches, {} graduated, {} unwinds, {} stuck pools, worker clock {:.1}s",
            w.mode,
            w.stats.steps,
            w.stats.launches,
            w.stats.graduated,
            w.stats.unwinds,
            w.stats.stuck_pools,
            started.elapsed().as_secs_f64()
        );
        total.add(&w.stats);
        for (t, s) in secs.iter_mut().zip(w.op_secs) {
            *t += s;
        }
    }
    if std::env::var("G2_PROFILE").is_ok() {
        println!("G2-PROFILE worker {worker}: seconds per op {secs:.1?}");
    }
    println!(
        "G2-FUZZ worker {worker} (mainnet wasm {}): {seeds} sequences x {steps} steps in {:.1}s: {total:?}",
        mainnet_wasm(),
        started.elapsed().as_secs_f64()
    );
}

macro_rules! workers {
    ($($name:ident = $n:expr),*) => {$(
        #[tokio::test]
        async fn $name() {
            run_worker($n).await;
        }
    )*};
}

workers!(
    g2_fuzz_worker_0 = 0,
    g2_fuzz_worker_1 = 1,
    g2_fuzz_worker_2 = 2,
    g2_fuzz_worker_3 = 3,
    g2_fuzz_worker_4 = 4,
    g2_fuzz_worker_5 = 5,
    g2_fuzz_worker_6 = 6,
    g2_fuzz_worker_7 = 7
);

/// Where a stall leaves the deposit, by how many messages ran before the queue froze: one fresh
/// world per position, a sold-out launch whose pair pulls the wVARA first. Opt-in (it tunes the
/// fuzzer's stall positions): `cargo test --release --test recheck_g2_invariants g2_stall_scan
/// -- --ignored --nocapture`.
#[tokio::test]
#[ignore]
async fn g2_stall_scan() {
    let mut outcomes: BTreeMap<String, Vec<u32>> = BTreeMap::new();
    let mut seed = env_u64("G2_SCAN_SEED", 90_000);
    // A seed whose listing deadline leaves room for a stall (op_stall_deposit skips one near it).
    while World::new(seed).await.cfg.graduation.listing_deadline_blocks < 5_000 {
        seed += 1;
    }
    println!("G2 stall scan: seed {seed}");
    for msgs in env_u64("G2_SCAN_FROM", 36) as u32..=env_u64("G2_SCAN_TO", 120) as u32 {
        // The same world for every position, so only the stall moves.
        let mut w = World::new(seed).await;
        w.mode = 2;
        w.force_stall_msgs = Some(msgs);
        let mut i = None;
        for _ in 0..12 {
            let n = w.launches.len();
            w.op_launch().await;
            if w.launches.len() > n && w.h.wvara < w.launches[n].token {
                i = Some(n);
                break;
            }
        }
        let Some(i) = i else { continue };
        if w.info(i).await.state == LaunchState::Trading {
            let l0 = w.info(i).await;
            // Past the anti-snipe window, by someone other than the creator: one buy sells out.
            if w.next_block() < l0.snipe_until {
                w.sys().run_to_block(l0.snipe_until);
            }
            let buyer = USERS.iter().copied().find(|u| actor(*u) != l0.creator).unwrap();
            w.buy(i, buyer, vara(5_000), 7).await;
        }
        w.check("scan setup").await;
        w.op_stall_deposit().await;
        w.check("scan stall").await;
        let l = w.info(i).await;
        outcomes
            .entry(format!(
                "{:?}/{:?} pending {} ({})",
                l.state,
                l.step,
                l.pre_add_balances.is_some(),
                l.fail_reason
            ))
            .or_default()
            .push(msgs);
    }
    for (outcome, at) in &outcomes {
        println!("G2 stall scan: {outcome} after {at:?} messages");
    }
}

/// G2 contract finding (G3 N-3 (a)), fix written: `Reclaim` took the launchpad's whole unbooked
/// wVARA surplus up to the launch's written-off amount once its pair held less than that amount,
/// so when RivrDEX returned a kept pool only in part, the rest was taken from whatever else was
/// unbooked: another launch's returned pool that nobody had reclaimed yet, or donations. Launch
/// B's holders were then paid with launch A's VARA and A's `Reclaim` came up short, against the
/// invariant "one launch can never spend another launch's wVARA" (AGENTS.md). `Reclaim` now books
/// at most what the launch's own pair dropped by since the write-off. Steps: two sold-out launches
/// whose deposits the pair keeps (`Stuck`); RivrDEX returns A's pool in full and half of B's;
/// anyone calls `Reclaim(B)`. The fuzzer counts each occurrence as `reclaim_cross_launch` and
/// prints a `G2-FINDING` line.
#[tokio::test]
async fn g2_finding_reclaim_takes_another_launchs_returned_pool() {
    let mut seed = env_u64("G2_SCAN_SEED", 90_000);
    while World::new(seed).await.cfg.graduation.listing_deadline_blocks < 5_000 {
        seed += 1;
    }
    let mut w = World::new(seed).await;
    w.mode = 2;
    let mut stuck = Vec::new();
    // Stall positions at which the pair keeps the pool (`g2_stall_scan`: 45 to 50).
    let mut positions = [47u32, 46, 48, 49, 45, 50].into_iter().cycle();
    while stuck.len() < 2 && w.launches.len() < 6 {
        let n = w.launches.len();
        w.op_launch().await;
        if w.launches.len() == n || w.h.wvara > w.launches[n].token {
            continue;
        }
        let l0 = w.info(n).await;
        if l0.state == LaunchState::Trading {
            if w.next_block() < l0.snipe_until {
                w.sys().run_to_block(l0.snipe_until);
            }
            let buyer = USERS.iter().copied().find(|u| actor(*u) != l0.creator).unwrap();
            w.buy(n, buyer, vara(5_000), 7).await;
        }
        w.check("finding setup").await;
        w.force_stall_msgs = positions.next();
        w.op_stall_deposit().await;
        w.check("finding stall").await;
        if w.info(n).await.state == LaunchState::Stuck {
            stuck.push(n);
        }
    }
    assert_eq!(stuck.len(), 2, "two launches whose pair kept the pool");
    let (a, b) = (stuck[0], stuck[1]);
    let (pool_a, pool_b) = (w.launches[a].stray, w.launches[b].stray);
    // RivrDEX returns A's pool in full (nobody has reclaimed it yet) and half of B's.
    w.refund(a, pool_a);
    w.refund(b, pool_b / 2);
    w.check("pools returned").await;
    let got_b = w.reclaim(b).await.expect("Reclaim(B) booked");
    w.check("reclaim B").await;
    let got_a = w.reclaim(a).await.unwrap_or(0);
    w.check("reclaim A").await;
    println!("G2-FINDING repro (seed {seed}): pools A {pool_a} B {pool_b}; B got back {}, Reclaim(B) booked {got_b}; then Reclaim(A) booked {got_a}", pool_b / 2);
    assert!(
        got_b <= pool_b / 2 && got_a == pool_a,
        "Reclaim(B) booked {got_b} planck while only {} of B's pool came back: {} planck of A's returned pool went to B, and A recovered {got_a} of {pool_a}",
        pool_b / 2,
        got_b - pool_b / 2
    );
}
