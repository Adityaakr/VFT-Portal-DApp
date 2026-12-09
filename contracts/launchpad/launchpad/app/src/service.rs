use crate::{
    curve,
    state::*,
    wire::{self, CallError},
};
extern crate alloc;

use alloc::rc::Rc;
use gstd::prog::ProgramGenerator;
use sails_rs::{
    cell::RefCell,
    gstd::{exec, msg},
    prelude::*,
};

#[event]
#[derive(Debug, Clone, Encode, Decode, TypeInfo)]
pub enum Event {
    Launched {
        token: ActorId,
        creator: ActorId,
        name: String,
        symbol: String,
        decimals: u8,
        description: String,
        image: String,
        v0: U256,
        t0: U256,
        curve_supply: U256,
        pool_tokens: U256,
        raise_target_vara: u128,
        fee_bps: u16,
        creator_fee_bps: u16,
        terms_hash: [u8; 32],
        /// Everything else frozen into the launch at creation, so an indexer or a monitor can
        /// see exactly which programs and terms it uses (audit 2026-12-03, C-03, P2C-13).
        vft_code_id: CodeId,
        addrs: Addrs,
        graduation_fee_vara: u128,
        graduation_creator_share_bps: u16,
        graduation_timeout_blocks: u32,
        /// Launch fee the creator paid (M-05) and the anti-snipe and creator-cap terms (M-09).
        launch_fee_vara: u128,
        snipe_window_blocks: u32,
        snipe_max_buy_bps: u16,
        creator_max_bps: u16,
    },
    Bought {
        token: ActorId,
        seq: u64,
        trader: ActorId,
        vara_in: u128,
        fee: u128,
        tokens_out: U256,
        sold_after: U256,
        escrow_after: u128,
        price_after_e18: U256,
    },
    Sold {
        token: ActorId,
        seq: u64,
        trader: ActorId,
        tokens_in: U256,
        fee: u128,
        vara_out: u128,
        deferred: bool,
        sold_after: U256,
        escrow_after: u128,
        price_after_e18: U256,
    },
    Ready {
        token: ActorId,
        escrow: u128,
        pool_vara: u128,
    },
    TradeStuck {
        token: ActorId,
        seq: u64,
    },
    Reconciled {
        token: ActorId,
        seq: u64,
        committed: bool,
    },
    GraduationStep {
        token: ActorId,
        step: GradStep,
    },
    GraduationFailed {
        token: ActorId,
        step: GradStep,
        reason: String,
        retryable: bool,
    },
    Graduated {
        token: ActorId,
        pair: ActorId,
        wvara_in_pool: u128,
        tokens_in_pool: U256,
        lp_burned: U256,
        roles_renounced: bool,
        /// The LP transfer at `BurnLp` failed or its outcome was unknown (the pair pauses its LP
        /// token during every liquidity call, anyone's): the LP waits in the launchpad for
        /// `BurnDeferredLp` (P3-04, RCA-05).
        lp_burn_deferred: bool,
    },
    /// `BurnLp` could not move the LP (its token paused, or the transfer's outcome unknown);
    /// graduation went on without the burn (P3-04, RCA-05).
    LpBurnDeferred {
        token: ActorId,
        pair: ActorId,
    },
    /// A deferred LP burn reached RivrDEX's dead address.
    LpBurned {
        token: ActorId,
        lp: U256,
    },
    Unwound {
        token: ActorId,
        escrow: u128,
    },
    FeesClaimed {
        token: ActorId,
        to: ActorId,
        amount: u128,
        creator: bool,
    },
    PayoutClaimed {
        token: ActorId,
        to: ActorId,
        amount: u128,
    },
    /// An admin setter changed the configuration; `config` is the whole new configuration.
    ConfigUpdated {
        setter: String,
        config: Config,
    },
    AdminNominated {
        admin: Option<ActorId>,
    },
    AdminAccepted {
        admin: ActorId,
    },
    BuysPausedSet {
        paused: bool,
    },
    /// An admin change entered the timelock; it can be applied from block `eta` (H-03).
    ChangeQueued {
        id: u64,
        change: AdminChange,
        eta: u32,
    },
    ChangeCancelled {
        id: u64,
    },
    ChangeApplied {
        id: u64,
    },
    /// A graduation call made no progress and left nothing to settle except, at most, a deposit
    /// outcome the next call resolves: the step runs again, and this is not a failure (no unwind
    /// clock). Sent instead of silence, so a monitor sees every attempt (re-check RCA-11).
    GraduationRetry {
        token: ActorId,
        step: GradStep,
    },
    /// The launch's state after a `Graduate` or `Unwind` call, whenever the call changed it.
    /// Authoritative for an indexer, whatever other events the call sent (RCA-11).
    GraduationStateChanged {
        token: ActorId,
        state: LaunchState,
    },
    /// Pool VARA that RivrDEX returned after the pool was written off (`Stuck`) was booked for the
    /// launch's holders (RCA-04): back into the escrow before the unwind, after it into the
    /// pot each redeemed token shares (`ClaimReclaimed`).
    Reclaimed {
        token: ActorId,
        amount: u128,
    },
    /// A holder's share of reclaimed VARA was paid (`ClaimReclaimed`).
    ReclaimedPaid {
        token: ActorId,
        to: ActorId,
        amount: u128,
    },
}

/// Everything a buy needs to move the curve, computed before any state is touched.
struct BuyPlan {
    gross_used: u128,
    refund: u128,
    split: curve::FeeSplit,
    tokens_out: U256,
    completes_curve: bool,
}

// ---------------------------------------------------------------------- stateless helpers

fn ensure_no_value() {
    if msg::value() != 0 {
        panic!("ValueNotAccepted")
    }
}

fn plan_buy(launch: &Launch, gross: u128) -> BuyPlan {
    let split = curve::split_fee(gross, launch.fee_bps, launch.creator_fee_bps);
    let net = U256::from(split.net);
    let mut tokens_out = curve::buy_tokens_out(launch.virtual_vara, launch.virtual_tokens, net);
    if tokens_out < launch.real_remaining {
        return BuyPlan {
            gross_used: gross,
            refund: 0,
            split,
            tokens_out,
            completes_curve: false,
        };
    }
    // Sell-out: cap to what is left, charge only for it, refund the rest.
    tokens_out = launch.real_remaining;
    let net_needed = curve::buy_cost_for_tokens(launch.virtual_vara, launch.virtual_tokens, tokens_out);
    let net_needed = net_needed.min(net).low_u128();
    let gross_used = curve::gross_for_net(net_needed, launch.fee_bps).min(gross);
    let split = curve::split_fee(gross_used, launch.fee_bps, launch.creator_fee_bps);
    BuyPlan {
        gross_used,
        refund: gross - gross_used,
        split,
        tokens_out,
        completes_curve: true,
    }
}

/// Applies a planned buy to the curve and records it as the in-flight trade.
fn apply_buy(st: &mut State, token: ActorId, buyer: ActorId, plan: &BuyPlan) -> PendingTrade {
    let expires_at = lock_deadline(exec::block_height(), 1, &st.config.gas);
    let launch = st.launch_mut(&token);
    launch.trade_seq += 1;
    let pending = PendingTrade {
        side: Side::Buy,
        trader: buyer,
        seq: launch.trade_seq,
        vara_gross: plan.gross_used,
        vara_net: plan.split.net,
        fee_creator: plan.split.creator,
        fee_protocol: plan.split.protocol,
        tokens: plan.tokens_out,
        prev_virtual_vara: launch.virtual_vara,
        prev_virtual_tokens: launch.virtual_tokens,
        prev_real_remaining: launch.real_remaining,
        prev_escrow: launch.escrow,
        stuck: false,
        expires_at,
    };
    launch.virtual_vara += U256::from(plan.split.net);
    launch.virtual_tokens -= plan.tokens_out;
    launch.real_remaining -= plan.tokens_out;
    launch.escrow += plan.split.net;
    launch.busy = Some(pending.clone());
    st.owe(plan.split.net);
    st.add_in_flight(plan.split.creator + plan.split.protocol);
    pending
}

/// Whether a pair's tokens are exactly wVARA and `token` (in either order).
fn is_pair_of(token0: ActorId, token1: ActorId, wvara: ActorId, token: ActorId) -> bool {
    (token0, token1) == (wvara, token) || (token0, token1) == (token, wvara)
}

/// What selling `amount` pays (gross, fee split), or why `sell` refuses it. While trading this is
/// the curve, less the trade fee. After an unwind it is a fee-free pro-rata redemption of the
/// escrow, `escrow * amount / sold`, so the order in which holders leave changes nothing and
/// any shortfall (a written-off pool, the pair fee) is shared (audit 2026-12-03, M-10, P5-03).
fn sell_payout(launch: &Launch, amount: U256) -> Result<(u128, curve::FeeSplit), &'static str> {
    if launch.state == LaunchState::Aborted {
        let sold = launch.sold();
        if amount > sold {
            return Err("EscrowExhausted");
        }
        let gross = (U256::from(launch.escrow) * amount / sold).low_u128();
        return Ok((gross, curve::split_fee(gross, 0, 0)));
    }
    let gross = curve::sell_vara_out(launch.virtual_vara, launch.virtual_tokens, amount);
    if gross > U256::from(launch.escrow) {
        return Err("EscrowExhausted");
    }
    let gross = gross.low_u128();
    Ok((gross, curve::split_fee(gross, launch.fee_bps, launch.creator_fee_bps)))
}

/// Removes `token`'s `Spawning` record, if it still has one.
/// Before a buy's await: inside the anti-snipe window, creates the wallet's window entry so the
/// commit only updates it; past the window, drops a few of the launch's old entries (G3 N-4).
fn note_window_buy(st: &mut State, token: ActorId, buyer: ActorId) {
    let now = exec::block_height();
    if now < st.snipe_end(st.launch(&token), now) {
        st.snipe_bought.entry((token, buyer)).or_default();
    } else {
        st.prune_snipe(token, SNIPE_PRUNE);
    }
}

fn drop_spawning(st: &mut State, token: ActorId) -> bool {
    if st.launches.get(&token).is_some_and(|l| l.state == LaunchState::Spawning) {
        let creator = st.launch(&token).creator;
        st.launches.remove(&token);
        st.snipe_bought.remove(&(token, creator));
        st.spawning = st.spawning.saturating_sub(1);
        return true;
    }
    false
}

/// Fewest tokens whose sale nets at least `net` on `launch` as it stands, or `None` when no
/// amount the launch can buy back does (re-check of 2026-12-04, RCB-02, OD-1).
fn min_sell_for_net(launch: &Launch, net: u128) -> Option<U256> {
    let net = U256::from(net);
    if launch.state == LaunchState::Aborted {
        // floor(escrow * amount / sold) >= net, without a fee.
        let (escrow, sold) = (U256::from(launch.escrow), launch.sold());
        if escrow.is_zero() {
            return None;
        }
        let (q, r) = (net * sold).div_mod(escrow);
        let amount = if r.is_zero() { q } else { q + U256::one() };
        return (amount <= sold).then_some(amount);
    }
    // floor(vs * dt / (vt + dt)) >= gross  <=>  dt * (vs - gross) >= gross * vt.
    let gross = U256::from(curve::gross_for_net(net.low_u128(), launch.fee_bps));
    let (vs, vt) = (launch.virtual_vara, launch.virtual_tokens);
    if gross > U256::from(launch.escrow) || vs <= gross {
        return None;
    }
    let (q, r) = (gross * vt).div_mod(vs - gross);
    let amount = if r.is_zero() { q } else { q + U256::one() };
    (amount <= launch.sold()).then_some(amount)
}

fn revert_trade(st: &mut State, token: ActorId, pending: &PendingTrade) {
    let launch = st.launch_mut(&token);
    launch.virtual_vara = pending.prev_virtual_vara;
    launch.virtual_tokens = pending.prev_virtual_tokens;
    launch.real_remaining = pending.prev_real_remaining;
    let escrow_delta = if pending.side == Side::Buy {
        launch.escrow - pending.prev_escrow
    } else {
        pending.prev_escrow - launch.escrow
    };
    launch.escrow = pending.prev_escrow;
    launch.busy = None;
    match pending.side {
        Side::Buy => {
            st.settle(escrow_delta);
            st.sub_in_flight(pending.fee_creator + pending.fee_protocol);
        }
        Side::Sell => {
            st.owe(escrow_delta);
            st.sub_in_flight(pending.vara_gross);
        }
    }
}

/// The per-launch buy caps (audit 2026-12-03, M-09): during the anti-snipe window each wallet
/// may buy at most `snipe_max_tokens` in total, the window's clock stopped while buys are paused
/// (G3 N-4), and the creator's wallet may hold at most `creator_max_tokens` from the curve.
fn check_buy_caps(st: &State, launch: &Launch, buyer: ActorId, tokens_out: U256, now: u32) -> Result<(), &'static str> {
    if now < st.snipe_end(launch, now)
        && st.snipe_bought_by(launch.token, buyer).saturating_add(tokens_out) > launch.snipe_max_tokens
    {
        return Err("SnipeLimit");
    }
    if buyer == launch.creator && launch.creator_bought.saturating_add(tokens_out) > launch.creator_max_tokens {
        return Err("CreatorCap");
    }
    Ok(())
}

/// Share `bps` of `supply`.
fn bps_of(supply: U256, bps: u16) -> U256 {
    supply * U256::from(bps) / U256::from(curve::BPS)
}

/// Validates a buy without touching state. Callers before an await turn `Err` into a panic
/// (so attached value returns); callers after an await refund explicitly.
fn check_buy(
    st: &State,
    token: &ActorId,
    buyer: ActorId,
    gross: u128,
    min_tokens_out: U256,
) -> Result<BuyPlan, &'static str> {
    if st.paused_buys {
        return Err("BuysPaused");
    }
    if gross < st.config.min_trade_vara {
        return Err("BelowMinTrade");
    }
    let launch = st.launches.get(token).ok_or("LaunchNotFound")?;
    if launch.state != LaunchState::Trading {
        return Err("NotTrading");
    }
    if launch.busy.is_some() || launch.lock_held(exec::block_height()) {
        return Err("TradeInProgress");
    }
    let plan = plan_buy(launch, gross);
    if plan.tokens_out < min_tokens_out {
        return Err("Slippage");
    }
    if plan.tokens_out.is_zero() {
        return Err("ZeroOutput");
    }
    check_buy_caps(st, launch, buyer, plan.tokens_out, exec::block_height())?;
    Ok(plan)
}

/// What a `Graduate` call found when it took the lock. An attempt that made no progress, a
/// message that lost its lock and a message that trapped all put it back, so none of them
/// changes the launch's state or its unwind clock (re-check RCA-06).
#[derive(Clone)]
struct GradSnapshot {
    state: LaunchState,
    failed_since: Option<u32>,
    fail_reason: String,
    fail_retryable: bool,
}

impl GradSnapshot {
    fn of(launch: &Launch) -> Self {
        Self {
            state: launch.state,
            failed_since: launch.failed_since,
            fail_reason: launch.fail_reason.clone(),
            fail_retryable: launch.fail_retryable,
        }
    }

    fn restore(&self, launch: &mut Launch) {
        launch.state = self.state;
        launch.failed_since = self.failed_since;
        launch.fail_reason.clone_from(&self.fail_reason);
        launch.fail_retryable = self.fail_retryable;
    }
}

/// Marks trade `seq` stuck, if it still holds the launch's trade slot: a continuation or trap
/// hook never touches a later trade (audit 2026-12-03, P2A-11).
fn mark_stuck(st: &mut State, token: ActorId, seq: u64) {
    if let Some(p) = st.launch_mut(&token).busy.as_mut().filter(|p| p.seq == seq) {
        p.stuck = true;
    }
}

/// Whether trade `seq` still holds the launch's trade slot. A trade whose reply came after its
/// expiry may already have been settled by `reconcile`, and its slot reused (P2A-11).
fn holds_trade(st: &State, token: &ActorId, seq: u64) -> bool {
    st.launch(token).busy.as_ref().is_some_and(|p| p.seq == seq)
}

fn curve_params_for(config: &Config) -> (curve::CurveParams, u128, U256) {
    let net = curve::split_fee(config.raise_target_vara, config.fee_bps, config.creator_fee_bps).net;
    let pool_vara = net
        .checked_sub(config.graduation_fee_vara)
        .unwrap_or_else(|| panic!("RaiseBelowGraduationFee"));
    let pool_tokens = config.total_supply - config.curve_supply;
    let params = curve::derive_params(
        U256::from(net),
        U256::from(pool_vara),
        config.curve_supply,
        pool_tokens,
    )
    .unwrap_or_else(|| panic!("CurveParams"));
    (params, pool_vara, pool_tokens)
}

// Launch metadata rules (look-alike keys, reserved names, link and description checks) live in
// `tokenator-names`, shared with the Classic factory (audit 2026-12-03, M-07).
use tokenator_names::{
    check_external_links, description_ok, name_keys, name_ok, name_reserved, symbol_keys, symbol_ok, symbol_reserved,
};

fn fail_reason(err: &CallError) -> String {
    String::from(err.describe())
}

/// Callee gas limits of every message a graduation step may send, worst case.
fn step_calls(step: GradStep, g: &GasConfig) -> Vec<u64> {
    let t = g.gas_for_token_ops;
    match step {
        // The mint, then the pause check on an error (RCD-06).
        GradStep::WrapVara => vec![t, t],
        GradStep::FindOrCreatePair => vec![t, g.gas_for_create_pair, t, t],
        GradStep::ApproveToken | GradStep::ApproveWvara => vec![t],
        // A fresh deposit makes six reads and approvals and the deposit; settling an earlier one
        // makes seven (two approvals withdrawn, LP and wVARA read, the pair's wVARA, reserves and
        // lock). Seven entries count the awaits of either (R-01, BTA-04).
        GradStep::AddLiquidity => vec![t, t, t, t, t, t, g.gas_for_add_liquidity],
        // Two reads, or a read and the transfer (P3-04, RCA-05).
        GradStep::BurnLp => vec![t, t],
        GradStep::UnlockTransfers
        | GradStep::RevokeMinter
        | GradStep::RevokeBurner
        | GradStep::RevokeAdmin => vec![t, t],
        GradStep::Settle => vec![t; 5],
        GradStep::Done => vec![],
    }
}

/// Entry for a tracked value send in `gas_needed`: no callee gas, only its reply deposit.
const VALUE_SEND: u64 = 0;

/// Gas a message making `calls` needs in total: callee gas, reply deposits and our own
/// continuations. Only used to bound the config; the runtime's gas estimate covers callers.
fn gas_needed(g: &GasConfig, calls: &[u64]) -> u64 {
    calls.iter().fold(0u64, |acc, callee| {
        acc.saturating_add(*callee)
            .saturating_add(g.gas_for_reply_deposit)
            .saturating_add(wire::CONTINUATION_GAS)
    })
}

/// Launches one program will hold, spawning ones included; later launches go to a successor
/// launchpad. The launch tables are ordered maps, which grow a node at a time, and `Launch`
/// reserves room in the order list and the daily window for every launch in flight before its
/// await, so no launch pays for a table rebuild after its spawn (P2C-09, P2C-19; re-check of
/// 2026-12-04, RCB-09, RCC-11).
pub const MAX_LAUNCHES: usize = 10_000;
pub const MAX_PAGE: u32 = 100;
/// Blocks in a day at 3 s blocks; the window of `Config::max_launches_per_day`.
pub const DAY_BLOCKS: u32 = 28_800;

/// Most gas one message may carry on Vara (the per-block limit).
pub const MAX_MESSAGE_GAS: u64 = 750_000_000_000;
/// LP a RivrDEX pair mints to the dead address on its first deposit (Uniswap V2's
/// `MINIMUM_LIQUIDITY`).
pub const RIVR_MINIMUM_LIQUIDITY: u32 = 1_000;
/// Smallest raise target a config may set: 100 VARA (P2A-08).
pub const MIN_RAISE_VARA: u128 = 100_000_000_000_000;
/// Highest trade fee (3 %) and graduation fee (25 % of the raise) a config may set (M-06).
pub const MAX_FEE_BPS: u16 = 300;
pub const MAX_GRADUATION_FEE_BPS: u16 = 2_500;
/// Lowest accepted gas budgets (audit 2026-12-03, H-03 and M-03). With less, every sell, buy,
/// graduation step and unwind would fail at once, so not even the admin may set less. Each keeps
/// 1.5 times the worst case measured in gtest 1.10 against the RivrDEX, wVARA and token programs
/// this repository tests with (re-check of 2026-12-04, RCG-05 and RCB-03; `tests/recheck_s1.rs`):
/// - a token operation burns at most 6.63 Ggas over 100 000 holders arriving one by one, 10 000
///   allowances and 2 000 full exits (typically 1.5 to 2.5 Ggas; a few calls, every few hundred,
///   cost up to about 4.6 Ggas more, and that excess grows slowly with the tables), so the floor
///   keeps 1.5 times the worst case at that size and little more: re-measure before relying on
///   it with larger tables;
/// - `handle_reply` burns 2.5 Ggas to re-credit a bounced payout with 3 600 parked payouts, and
///   runs on this floor with 300 000;
/// - the token constructor and the launch continuation: see `LAUNCH_SPARE_GAS`.
///
/// The two RivrDEX calls are bounded by what the factory and the pair themselves demand
/// (200 Ggas to spawn a pair and a 100 Ggas `gas_for_full_tx` in the shipped factory config;
/// measured 220 and 120 Ggas): re-check them against the factory a deployment uses.
pub const MIN_GAS_FOR_TOKEN_OPS: u64 = 10_000_000_000;
pub const MIN_REPLY_DEPOSIT: u64 = 10_000_000_000;
/// What a `Launch` continuation needs beyond the first buy's token call and reply deposit: the
/// gas the token's constructor burns and the continuation's own work. The waiting launch is
/// refunded the unused part of `gas_for_vft_init`, and that refund is what its continuation runs
/// on, so a smaller init budget let a gas limit spawn the token and then starve the launch
/// (re-check of 2026-12-04, RCB-03). Measured in gtest 1.10 with the largest metadata the rules
/// allow: a starved window exists up to `gas_for_token_ops + gas_for_reply_deposit + 6 Ggas`
/// (10/10: 25, 20/20: 44, 10/20: 35 Ggas) and none above it. This keeps 1.5 times that.
pub const LAUNCH_SPARE_GAS: u64 = 9_000_000_000;
/// The init floor follows from the rule above with the other two budgets at their floors.
pub const MIN_GAS_FOR_VFT_INIT: u64 = MIN_GAS_FOR_TOKEN_OPS + MIN_REPLY_DEPOSIT + LAUNCH_SPARE_GAS;
pub const MIN_GAS_FOR_CREATE_PAIR: u64 = 240_000_000_000;
pub const MIN_GAS_FOR_ADD_LIQUIDITY: u64 = 140_000_000_000;
pub const REPLY_TIMEOUT_BLOCKS: core::ops::RangeInclusive<u32> = 10..=1_000;
/// Gives the keeper time to retry a forced failure before anyone may unwind (30 minutes to 3 days
/// at 3 s blocks). Holders can neither sell nor transfer while a graduation waits, so the upper
/// bound was lowered from 30 days (audit 2026-12-03, P5-13; owners' decision 2026-12-04).
pub const GRADUATION_TIMEOUT_BLOCKS: core::ops::RangeInclusive<u32> = 600..=86_400;
/// Blocks an admin change waits between `QueueChange` and `ApplyChange`: 24 hours at 3 s blocks
/// (audit 2026-12-03, H-03, M-06; owners' decision 2026-12-04). A constant, so no admin call can
/// shorten it. Pausing buys is not timelocked.
pub const ADMIN_DELAY_BLOCKS: u32 = DAY_BLOCKS;
/// Blocks after its eta during which a queued change may still be applied (14 days); after that
/// it lapses and has to be queued again, so a forgotten change cannot land by surprise.
pub const ADMIN_GRACE_BLOCKS: u32 = 14 * DAY_BLOCKS;
/// Most admin changes queued at once.
pub const MAX_QUEUED_CHANGES: usize = 16;
/// Highest launch fee a config may set: 100 VARA (M-05).
pub const MAX_LAUNCH_FEE_VARA: u128 = 100_000_000_000_000;
/// Highest minimum trade a config may set: 100 VARA. A higher one would stop buys like a pause
/// that `PausedBuys` does not show (re-check of 2026-12-04, RCB-05).
pub const MAX_MIN_TRADE_VARA: u128 = 100_000_000_000_000;
/// Highest operating-reserve floor a config may set: 1 000 VARA (RCB-05). Above what the program
/// holds, it refuses every launch.
pub const MAX_MIN_FREE_BALANCE: u128 = 1_000_000_000_000_000;
/// Longest per-creator launch cooldown: 7 days at 3 s blocks (RCB-05).
pub const MAX_LAUNCH_COOLDOWN_BLOCKS: u32 = 7 * DAY_BLOCKS;
/// Longest anti-snipe window: 1 hour at 3 s blocks (M-09).
pub const MAX_SNIPE_WINDOW_BLOCKS: u32 = 1_200;
/// Smallest per-buy cap during the anti-snipe window: 0.1 % of the curve supply, so a window
/// never stops buying altogether.
pub const MIN_SNIPE_MAX_BUY_BPS: u16 = 10;
/// Window entries of a launch whose window ended that one trade on it drops (`State::prune_snipe`).
pub const SNIPE_PRUNE: usize = 8;
/// Bounds of `GraduationTerms::pair_settle_blocks`: the pair's handler makes up to three awaited
/// calls, each bounded by the pair's own reply timeout, so the wait is `3 * (timeout + 1)` plus a
/// margin, for a pair timeout within `REPLY_TIMEOUT_BLOCKS` (RivrDEX ships 100 blocks; the
/// upper bound, the old constant, allows 1 000). Set it from the deployed pair's real timeout
/// (re-check RCA-03, plan 4.3 point 6).
pub const PAIR_SETTLE_BLOCKS: core::ops::RangeInclusive<u32> =
    3 * (*REPLY_TIMEOUT_BLOCKS.start() + 1) + wire::LOCK_MARGIN_BLOCKS..=3 * (*REPLY_TIMEOUT_BLOCKS.end() + 1) + wire::LOCK_MARGIN_BLOCKS;
/// Longest listing deadline and `Stuck` timeout the config accepts.
pub const MAX_GRADUATION_WAIT_BLOCKS: u32 = 30 * DAY_BLOCKS;

const ALL_STEPS: [GradStep; 12] = [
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
    GradStep::Done,
];

/// Panics unless `c` is a configuration every entrypoint can work with. Run by the constructor
/// and by every setter on the would-be result, so no admin call can leave a bad config behind.
/// Fees, supplies and the raise are frozen per launch at creation, and so are the graduation
/// timeout, the listing deadline and the stuck timeout. Gas stays global on purpose: if runtime costs rise, live launches must be fixable,
/// so it is bounded here instead (the costliest message must still fit in a block).
pub fn validate_config(c: &Config) {
    let check = |ok: bool, reason: &str| {
        if !ok {
            panic!("BadConfig: {}", reason)
        }
    };
    check(c.creator_fee_bps <= c.fee_bps && c.fee_bps <= MAX_FEE_BPS, "fees");
    // The graduation fee is bounded by the raise, so one admin message cannot take most of a
    // launch's VARA (audit 2026-12-03, M-06, P2C-05).
    check(
        c.graduation_fee_vara <= c.raise_target_vara / curve::BPS * MAX_GRADUATION_FEE_BPS as u128,
        "graduation fee above its cap",
    );
    check(c.graduation_fee_vara >= c.pair_creation_fee_vara, "graduation fee below pair fee");
    // Every spawn costs the reserve the new program's existential deposit; below this floor it
    // would be paid out of buyers' escrow (audit 2026-12-03, M-08, P2C-08).
    check(c.min_free_balance >= wire::existential_deposit(), "reserve floor below the existential deposit");
    check(!c.curve_supply.is_zero() && c.curve_supply < c.total_supply, "supplies");
    check(c.min_trade_vara > 0 && c.min_trade_vara <= MAX_MIN_TRADE_VARA, "min trade");
    check(c.min_free_balance <= MAX_MIN_FREE_BALANCE, "reserve floor above its cap");
    check(c.launch_cooldown_blocks <= MAX_LAUNCH_COOLDOWN_BLOCKS, "launch cooldown");
    check(c.graduation_creator_share_bps as u128 <= curve::BPS, "creator share");
    check(c.max_launches_per_day > 0 && c.max_launches_per_day <= MAX_LAUNCHES as u32, "launches per day");
    // A raise of a few planck makes `v0` zero and hands the whole curve to the first buyer, and
    // a zero pair fee lets that pass the other checks (audit 2026-12-03, P2A-08).
    check(c.raise_target_vara >= MIN_RAISE_VARA, "raise target below the minimum");
    check(c.pair_creation_fee_vara > 0, "pair fee");
    check(GRADUATION_TIMEOUT_BLOCKS.contains(&c.graduation_timeout_blocks), "graduation timeout");
    check(c.launch_fee_vara <= MAX_LAUNCH_FEE_VARA, "launch fee above its cap");
    // A launch fee below the existential deposit could never be claimed on its own (re-check of
    // 2026-12-04, RCB-07). Its first existential deposit refills the reserve (G3 N-4), so the
    // treasury's part, the rest, must be zero or claimable on its own too.
    let ed = wire::existential_deposit();
    check(
        c.launch_fee_vara == 0 || c.launch_fee_vara == ed || c.launch_fee_vara >= ed.saturating_mul(2),
        "launch fee below the existential deposit, or leaving the treasury less than one",
    );
    check(c.snipe_window_blocks <= MAX_SNIPE_WINDOW_BLOCKS, "anti-snipe window");
    check(
        (MIN_SNIPE_MAX_BUY_BPS..=curve::BPS as u16).contains(&c.snipe_max_buy_bps),
        "anti-snipe buy cap",
    );
    check(c.creator_max_bps as u128 <= curve::BPS, "creator cap");
    // The creator may always buy at least what the anti-snipe cap lets anyone buy (RCB-05).
    check(c.creator_max_bps >= c.snipe_max_buy_bps, "creator cap below the anti-snipe cap");
    // A `Stuck` launch must wait longer than a failed one, so RivrDEX has time to return the
    // pool (OD-4). The listing deadline is independent of the failure timeout (OD-3).
    let t = &c.graduation;
    check(
        (*GRADUATION_TIMEOUT_BLOCKS.start()..=MAX_GRADUATION_WAIT_BLOCKS).contains(&t.listing_deadline_blocks),
        "listing deadline",
    );
    check(
        t.stuck_timeout_blocks > c.graduation_timeout_blocks && t.stuck_timeout_blocks <= MAX_GRADUATION_WAIT_BLOCKS,
        "stuck timeout",
    );
    check(PAIR_SETTLE_BLOCKS.contains(&t.pair_settle_blocks), "pair settle wait");
    let a = &c.addrs;
    check(
        ![a.rivr_factory, a.wvara, a.lp_dead, a.treasury].iter().any(|x| x.is_zero()),
        "zero address",
    );
    let g = &c.gas;
    check(REPLY_TIMEOUT_BLOCKS.contains(&g.reply_timeout), "reply timeout");
    check(g.gas_for_reply_deposit >= MIN_REPLY_DEPOSIT, "reply deposit");
    check(g.gas_for_token_ops >= MIN_GAS_FOR_TOKEN_OPS, "token ops gas");
    check(g.gas_for_vft_init >= MIN_GAS_FOR_VFT_INIT, "token init gas");
    // A launch's continuation runs on the init budget's refund (RCB-03).
    check(
        g.gas_for_vft_init >= g.gas_for_token_ops.saturating_add(g.gas_for_reply_deposit).saturating_add(LAUNCH_SPARE_GAS),
        "token init gas below the first buy's",
    );
    check(g.gas_for_create_pair >= MIN_GAS_FOR_CREATE_PAIR, "create pair gas");
    check(g.gas_for_add_liquidity >= MIN_GAS_FOR_ADD_LIQUIDITY, "add liquidity gas");
    let launch = [g.gas_for_vft_init, g.gas_for_token_ops, VALUE_SEND, VALUE_SEND];
    let costliest = ALL_STEPS
        .iter()
        .map(|s| gas_needed(g, &step_calls(*s, g)))
        .chain([gas_needed(g, &launch)])
        .max()
        .unwrap_or(0);
    check(costliest <= MAX_MESSAGE_GAS, "gas exceeds the block limit");
    // The curve must derive (raise covers fees, pool opens at or above the curve's last price).
    let net = curve::split_fee(c.raise_target_vara, c.fee_bps, c.creator_fee_bps).net;
    let params = net.checked_sub(c.graduation_fee_vara).and_then(|pool_vara| {
        curve::derive_params(
            U256::from(net),
            U256::from(pool_vara),
            c.curve_supply,
            c.total_supply - c.curve_supply,
        )
    });
    let Some(params) = params else {
        return check(false, "curve");
    };
    // The minimum trade must fit under the anti-snipe cap where tokens are cheapest, at the start
    // of a fresh curve; otherwise nobody could buy during the window (RCB-05).
    let min_trade_net = curve::split_fee(c.min_trade_vara, c.fee_bps, c.creator_fee_bps).net;
    check(
        curve::buy_tokens_out(params.v0, params.t0, U256::from(min_trade_net)) <= bps_of(c.curve_supply, c.snipe_max_buy_bps),
        "minimum trade above the anti-snipe cap",
    );
}

/// Writes a config change into `c` (an `AdminChange::Admin` changes nothing here).
fn apply_to_config(c: &mut Config, change: &AdminChange) {
    match change.clone() {
        AdminChange::RaiseTarget(raise_target_vara) => c.raise_target_vara = raise_target_vara,
        AdminChange::Treasury(treasury) => c.addrs.treasury = treasury,
        AdminChange::Gas(gas) => c.gas = gas,
        AdminChange::Fees { fee_bps, creator_fee_bps, graduation_fee_vara } => {
            c.fee_bps = fee_bps;
            c.creator_fee_bps = creator_fee_bps;
            c.graduation_fee_vara = graduation_fee_vara;
        }
        AdminChange::Limits { min_trade_vara, min_free_balance, graduation_timeout_blocks, launch_cooldown_blocks } => {
            c.min_trade_vara = min_trade_vara;
            c.min_free_balance = min_free_balance;
            c.graduation_timeout_blocks = graduation_timeout_blocks;
            c.launch_cooldown_blocks = launch_cooldown_blocks;
        }
        AdminChange::LaunchPolicy { graduation_creator_share_bps, max_launches_per_day } => {
            c.graduation_creator_share_bps = graduation_creator_share_bps;
            c.max_launches_per_day = max_launches_per_day;
        }
        AdminChange::LaunchFee(launch_fee_vara) => c.launch_fee_vara = launch_fee_vara,
        AdminChange::AntiSnipe { snipe_window_blocks, snipe_max_buy_bps, creator_max_bps } => {
            c.snipe_window_blocks = snipe_window_blocks;
            c.snipe_max_buy_bps = snipe_max_buy_bps;
            c.creator_max_bps = creator_max_bps;
        }
        AdminChange::Graduation(terms) => c.graduation = terms,
        AdminChange::Admin(_) => {}
    }
}

/// The `setter` name `ConfigUpdated` carries for a change.
fn change_name(change: &AdminChange) -> &'static str {
    match change {
        AdminChange::RaiseTarget(_) => "RaiseTarget",
        AdminChange::Treasury(_) => "Treasury",
        AdminChange::Gas(_) => "Gas",
        AdminChange::Fees { .. } => "Fees",
        AdminChange::Limits { .. } => "Limits",
        AdminChange::LaunchPolicy { .. } => "LaunchPolicy",
        AdminChange::LaunchFee(_) => "LaunchFee",
        AdminChange::AntiSnipe { .. } => "AntiSnipe",
        AdminChange::Admin(_) => "Admin",
        AdminChange::Graduation(_) => "Graduation",
    }
}

/// First block at which a message making `calls` awaited calls can no longer be running: each
/// await resolves (reply or timeout) within `reply_timeout` blocks.
///
/// This is also what keeps a late continuation from acting on a lock it lost: gstd answers
/// `Timeout` to an await whose continuation runs at or after its deadline, even when the reply did
/// arrive. Until a message's first `Timeout`, every continuation that resumes with a real result
/// therefore runs before the lock it took can expire. That holds only while a message makes at
/// most `calls` awaits: every `step_calls` entry and every `lock_deadline(_, n, _)` must count all
/// of them (review 2026-12-04, R-01). After a `Timeout` a message can run arbitrarily late and a
/// later await of it can succeed after the lock expired, so every write after an await still
/// calls `guard` first (or is behind the `owns_lock` check in `graduate` and `unwind`).
fn lock_deadline(now: u32, calls: usize, g: &GasConfig) -> u32 {
    let per_call = g.reply_timeout.saturating_add(1);
    now.saturating_add(per_call.saturating_mul(calls as u32))
        .saturating_add(wire::LOCK_MARGIN_BLOCKS)
}

pub struct LaunchpadService<'a> {
    state: &'a Rc<RefCell<State>>,
}

impl<'a> LaunchpadService<'a> {
    pub fn new(state: &'a Rc<RefCell<State>>) -> Self {
        Self { state }
    }

    /// Runs `recover` on the state if a later continuation of this message traps (runs out of
    /// gas or panics after an await), so a starved message cannot leave a lock or trade behind.
    /// gstd system-reserves gas for the signal on every async message and drops the hook when
    /// the message completes; a later call replaces it. `lock_expires_at` stays as a backstop.
    ///
    /// This replaces an up-front `gas_available` guard: that syscall is forbidden during RPC
    /// gas estimation, and any headroom check beyond actual use fails the estimator's second
    /// pass, so wallets could not send to the program at all.
    fn on_trap(&self, mut recover: impl FnMut(&mut State) + 'static) {
        let state = Rc::clone(self.state);
        gstd::critical::set_hook(move || recover(&mut state.borrow_mut()));
    }

    fn with_state<R>(&self, f: impl FnOnce(&State) -> R) -> R {
        f(&self.state.borrow())
    }

    fn with_state_mut<R>(&self, f: impl FnOnce(&mut State) -> R) -> R {
        f(&mut self.state.borrow_mut())
    }

    /// `Err(LockLost)` unless this message still holds `token`'s lock. Checked after an await,
    /// before a step writes anything (audit 2026-12-03, M-01).
    fn guard(&self, token: &ActorId) -> Result<(), CallError> {
        if self.with_state(|st| st.launch(token).owns_lock(msg::id())) {
            Ok(())
        } else {
            Err(CallError::LockLost)
        }
    }

    fn gas(&self) -> GasConfig {
        self.with_state(|st| st.config.gas.clone())
    }

    fn ensure_admin(&self) {
        if self.with_state(|st| st.admin) != msg::source() {
            panic!("Unauthorized")
        }
    }


    /// Pays out `amount`, which must no longer be on the books. A send the runtime refuses
    /// becomes a pending payout at once, and one that later bounces becomes one in
    /// `handle_reply`; either way `to` can `ClaimPayout` it. Returns whether the value went out.
    fn pay(&self, token: ActorId, to: ActorId, amount: u128) -> bool {
        if amount == 0 {
            return true;
        }
        if let Some(id) = wire::send_value(to, amount, self.gas().gas_for_reply_deposit) {
            self.with_state_mut(|st| st.track_payout_sent(id, token, to, amount));
            return true;
        }
        self.with_state_mut(|st| st.credit_payout(token, to, amount));
        false
    }

    /// Pays a seller, deferring amounts below the existential deposit until they add up to it.
    /// Returns whether the payout was deferred.
    fn pay_seller(&self, token: ActorId, pending: &PendingTrade) -> bool {
        !self.pay_or_park(token, pending.trader, pending.vara_net)
    }

    /// Pays `amount` (no longer on the books) to `to`, or parks it as a pending payout when it
    /// is below the existential deposit, which the runtime would drop on the way to an account
    /// that holds less than the deposit. Returns whether the value went out.
    fn pay_or_park(&self, token: ActorId, to: ActorId, amount: u128) -> bool {
        if amount != 0 && amount < wire::existential_deposit() {
            self.with_state_mut(|st| st.credit_payout(token, to, amount));
            return false;
        }
        self.pay(token, to, amount)
    }

}

#[sails_rs::service(events = Event)]
impl<'a> LaunchpadService<'a> {
    /// Emits `event`, never trapping: on the graduation paths it runs after awaits, where a
    /// trap would keep the state changed before the await (re-check RCA-06, RCB-08).
    fn emit(&mut self, event: Event) {
        let _ = self.emit_event(event);
    }

    /// Emits `event` and traps if it cannot be sent (RCB-08). One function for every such call,
    /// so the call sites stay small (Gear's code-size limit).
    #[inline(never)]
    fn emit_or_trap(&mut self, event: Event) {
        if self.emit_event(event).is_err() {
            panic!("event");
        }
    }

    // ------------------------------------------------------------------ launch

    /// Spawns a new VFT with the launchpad as its only admin, minter and burner and opens its
    /// curve. The attached value pays the launch fee (`Config::launch_fee_vara`, M-05); anything
    /// above it is the creator's first buy (the voucher only covers gas).
    ///
    /// `max_launch_fee` and `terms_version` bind the terms the creator was shown: the launch is
    /// refused (`LaunchTermsChanged`, value returned) if the fee is above `max_launch_fee` or a
    /// config change was applied since `TermsVersion` returned `terms_version` (re-check of
    /// 2026-12-04, RCF-03).
    #[export]
    pub async fn launch(
        &mut self,
        meta: TokenMeta,
        terms_hash: [u8; 32],
        first_buy_min_tokens_out: U256,
        max_launch_fee: u128,
        terms_version: u32,
    ) -> Result<ActorId, LaunchpadError> {
        let creator = msg::source();
        let value = msg::value();
        let (payload, gas, config, name_k, symbol_k, fee, buy_value) = self.with_state_mut(|st| {
            if st.config.launch_fee_vara > max_launch_fee || terms_version != st.config_version {
                panic!("LaunchTermsChanged")
            }
            // No launch is created while buys are paused, as the signed terms say (G3 N-4).
            if st.paused_buys {
                panic!("BuysPaused")
            }
            // Every launch pays the fee (M-05); the rest of the value is the first buy.
            let fee = st.config.launch_fee_vara;
            let buy_value = value.checked_sub(fee).unwrap_or_else(|| panic!("LaunchFeeRequired"));
            // Names, symbols, links and the description are shown on every token page and stored
            // by the indexer: only plain text, unique up to look-alikes (M-07, P2C-07, P2C-11/12).
            if !name_ok(&meta.name) {
                panic!("BadName")
            }
            if !symbol_ok(&meta.symbol) {
                panic!("BadSymbol")
            }
            let name_k = name_keys(&meta.name);
            let symbol_k = symbol_keys(&meta.symbol);
            if name_reserved(&meta.name) || symbol_reserved(&meta.symbol) {
                panic!("ReservedName")
            }
            if let Err(reason) = check_external_links(
                &meta.image,
                meta.website.as_deref(),
                meta.telegram.as_deref(),
                meta.twitter.as_deref(),
                meta.discord.as_deref(),
                meta.tokenomics.as_deref(),
            ) {
                panic!("{reason}")
            }
            if !description_ok(&meta.description) {
                panic!("BadDescription")
            }
            if st.names.contains(&name_k.0) || name_k.1.as_ref().is_some_and(|k| st.names.contains(k)) {
                panic!("NameTaken")
            }
            if st.symbols.contains(&symbol_k.0) || symbol_k.1.as_ref().is_some_and(|k| st.symbols.contains(k)) {
                panic!("SymbolTaken")
            }
            // Spawning launches hold their slot in `launches` (RCB-09, RCC-11).
            if st.launches.len() >= MAX_LAUNCHES {
                panic!("LaunchCapReached")
            }
            let now = exec::block_height();
            if let Some(last) = st.last_launch_by_creator.get(&creator) {
                if now < last.saturating_add(st.config.launch_cooldown_blocks) {
                    panic!("LaunchCooldown")
                }
            }
            while st.recent_launches.front().is_some_and(|at| at.saturating_add(DAY_BLOCKS) <= now) {
                st.recent_launches.pop_front();
            }
            // A launch uses the day's slot once its token spawned; until then it is counted through
            // `spawning`, and a launch whose spawn fails, or that runs out of gas after it, gives
            // the slot back (re-check of 2026-12-04, RCB-03).
            if st.recent_launches.len() + st.spawning as usize >= st.config.max_launches_per_day as usize {
                panic!("DailyLaunchLimit")
            }
            st.last_launch_by_creator.insert(creator, now);
            if buy_value != 0 && buy_value < st.config.min_trade_vara {
                panic!("BelowMinTrade")
            }
            let free = st.free_reserve(exec::value_available().saturating_sub(value));
            if free < st.config.min_free_balance {
                panic!("LowReserve")
            }
            if buy_value != 0 {
                // The curve of a fresh launch is fully determined by config, so the first buy can
                // be quoted before the spawn await; a later mismatch is refunded, never trapped.
                let (params, _, _) = curve_params_for(&st.config);
                let split = curve::split_fee(buy_value, st.config.fee_bps, st.config.creator_fee_bps);
                let out = curve::buy_tokens_out(params.v0, params.t0, U256::from(split.net));
                if out < first_buy_min_tokens_out || out.is_zero() {
                    panic!("Slippage")
                }
                // The first buy is the creator's, inside the anti-snipe window (M-09). A buy past
                // the end of the curve takes the whole curve and has the rest refunded.
                let c = &st.config;
                let out = out.min(c.curve_supply);
                if c.snipe_window_blocks > 0 && out > bps_of(c.curve_supply, c.snipe_max_buy_bps) {
                    panic!("SnipeLimit")
                }
                if out > bps_of(c.curve_supply, c.creator_max_bps) {
                    panic!("CreatorCap")
                }
            }
            st.names.insert(name_k.0.clone());
            if let Some(k) = &name_k.1 {
                st.names.insert(k.clone());
            }
            st.symbols.insert(symbol_k.0.clone());
            if let Some(k) = &symbol_k.1 {
                st.symbols.insert(k.clone());
            }
            // The creator's refund entry exists before the await, so a refund after it, or the
            // trap hook, only updates it (RCB-02).
            st.open_payout(ActorId::zero(), creator);
            let init = wire::VftInit {
                name: meta.name.clone(),
                symbol: meta.symbol.clone(),
                decimals: st.config.token_decimals,
                description: meta.description.clone(),
                external_links: wire::VftExternalLinks {
                    image: meta.image.clone(),
                    website: meta.website.clone(),
                    telegram: meta.telegram.clone(),
                    twitter: meta.twitter.clone(),
                    discord: meta.discord.clone(),
                    tokenomics: meta.tokenomics.clone(),
                },
                initial_supply: st.config.total_supply,
                max_supply: st.config.total_supply,
                admin_id: exec::program_id(),
            };
            (
                wire::vft_init_payload(&init),
                st.config.gas.clone(),
                st.config.clone(),
                name_k,
                symbol_k,
                fee,
                buy_value,
            )
        });

        // Same rule as `wire::call`: only a failure before the spawn is queued may refund.
        let future = match ProgramGenerator::create_program_bytes_with_gas_for_reply(
            config.vft_code_id,
            payload,
            gas.gas_for_vft_init,
            0,
            0,
        ) {
            Ok(future) => future,
            Err(e) => {
                // Nothing was sent (typically too little gas): the name and the cooldown are
                // given back, and the slot was never taken.
                self.with_state_mut(|st| {
                    st.names.remove(&name_k.0);
                    if let Some(k) = &name_k.1 {
                        st.names.remove(k);
                    }
                    st.symbols.remove(&symbol_k.0);
                    if let Some(k) = &symbol_k.1 {
                        st.symbols.remove(k);
                    }
                    st.last_launch_by_creator.remove(&creator);
                });
                self.pay_or_park(ActorId::zero(), creator, value);
                self.with_state_mut(|st| st.close_payout(ActorId::zero(), creator));
                return Err(LaunchpadError::SpawnFailed(format!("{e:?}")));
            }
        };
        let token = future.program_id;
        let (params, pool_vara_target, pool_tokens) = curve_params_for(&config);
        // The launch is recorded before the await, in state `Spawning`: it holds its slot in the
        // tables, so nothing after the spawn grows them, even with other launches in flight
        // (re-check of 2026-12-04, RCB-09, RCC-11). Its first buy's payout entry is created too.
        self.with_state_mut(|st| {
            let launch = Launch {
                token,
                creator,
                name: meta.name.clone(),
                symbol: meta.symbol.clone(),
                state: LaunchState::Spawning,
                step: GradStep::WrapVara,
                v0: params.v0,
                t0: params.t0,
                virtual_vara: params.v0,
                virtual_tokens: params.t0,
                curve_supply: config.curve_supply,
                real_remaining: config.curve_supply,
                pool_tokens,
                escrow: 0,
                pool_vara: pool_vara_target,
                graduation_fee: config.graduation_fee_vara,
                pair_creation_fee: config.pair_creation_fee_vara,
                creator_fees: 0,
                trade_seq: 0,
                busy: None,
                lock: false,
                lock_expires_at: 0,
                lock_owner: None,
                pair: ActorId::zero(),
                pair_created_by_us: false,
                wvara_is_token0: false,
                wrapped: false,
                liquidity_added: false,
                pre_add_balances: None,
                deposit_sent_at: 0,
                lp_burned: U256::zero(),
                roles_renounced: false,
                created_at: 0,
                ready_at: 0,
                fail_reason: String::new(),
                fail_retryable: false,
                failed_since: None,
                graduation_timeout_blocks: config.graduation_timeout_blocks,
                addrs: config.addrs.clone(),
                terms_hash,
                fee_bps: config.fee_bps,
                creator_fee_bps: config.creator_fee_bps,
                graduation_creator_share_bps: config.graduation_creator_share_bps,
                launch_fee: fee,
                snipe_until: 0,
                snipe_window_blocks: 0,
                pause_clock_at_launch: 0,
                snipe_max_tokens: bps_of(config.curve_supply, config.snipe_max_buy_bps),
                creator_max_tokens: bps_of(config.curve_supply, config.creator_max_bps),
                creator_bought: U256::zero(),
                lp_burn_deferred: false,
                listing_deadline_blocks: config.graduation.listing_deadline_blocks,
                stuck_timeout_blocks: config.graduation.stuck_timeout_blocks,
                pair_settle_blocks: config.graduation.pair_settle_blocks,
                listing_extension: 0,
                lock_taken_at: 0,
                lock_contested: false,
                last_contest_at: 0,
                pair_wvara_at_write_off: None,
                pool_written_off: 0,
                sold_at_abort: U256::zero(),
                reclaimed: 0,
                // Booked when the spawn succeeds.
                protocol_fees: 0,
            };
            st.launches.insert(token, launch);
            st.spawning += 1;
            st.add_in_flight(value);
            // Room for every launch in flight, so none of their pushes after the await
            // reallocates.
            st.launch_order.reserve(st.spawning as usize);
            st.recent_launches.reserve(st.spawning as usize);
            if buy_value > 0 {
                st.open_payout(token, creator);
                // The first buy is inside the anti-snipe window: its entry exists before the
                // await too (G3 N-4).
                if config.snipe_window_blocks > 0 {
                    st.snipe_bought.entry((token, creator)).or_default();
                }
            }
        });
        // A trap after the spawn await, before the launch is recorded, reverts the continuation:
        // the hook then drops the `Spawning` record, frees the name and the slot, and makes the
        // creator's VARA claimable again. The cooldown stays: the spawn may have happened and cost
        // the reserve its existential deposit, so starving it must not be repeatable.
        let (hook_name, hook_symbol) = (name_k.clone(), symbol_k.clone());
        self.on_trap(move |st| {
            if drop_spawning(st, token) {
                st.sub_in_flight(value);
            }
            st.names.remove(&hook_name.0);
            if let Some(k) = &hook_name.1 {
                st.names.remove(k);
            }
            st.symbols.remove(&hook_symbol.0);
            if let Some(k) = &hook_symbol.1 {
                st.symbols.remove(k);
            }
            if value > 0 {
                st.credit_payout(ActorId::zero(), creator, value);
            }
            st.close_payout(token, creator);
            st.close_payout(ActorId::zero(), creator);
        });
        if gas.gas_for_reply_deposit != 0 {
            exec::reply_deposit(future.waiting_reply_to, gas.gas_for_reply_deposit)
                .unwrap_or_else(|_| panic!("ReplyDepositFailed"));
        }
        let spawned = future
            .up_to(Some(gas.reply_timeout))
            .unwrap_or_else(|_| panic!("ReplyWaitFailed"))
            .await
            .map_err(|e| format!("{e:?}"));
        if let Err(reason) = spawned {
            self.with_state_mut(|st| {
                if drop_spawning(st, token) {
                    st.sub_in_flight(value);
                }
                st.names.remove(&name_k.0);
                if let Some(k) = &name_k.1 {
                    st.names.remove(k);
                }
                st.symbols.remove(&symbol_k.0);
                if let Some(k) = &symbol_k.1 {
                    st.symbols.remove(k);
                }
                st.last_launch_by_creator.remove(&creator);
                st.close_payout(token, creator);
            });
            // Parked if below the existential deposit, which the runtime would drop (P2A-04).
            self.pay_or_park(ActorId::zero(), creator, value);
            self.with_state_mut(|st| st.close_payout(ActorId::zero(), creator));
            return Err(LaunchpadError::SpawnFailed(reason));
        }

        let created_at = exec::block_height();
        let to_reserve = fee.min(wire::existential_deposit());
        self.with_state_mut(|st| {
            let pause_clock = st.pause_clock(created_at);
            let launch = st.launch_mut(&token);
            launch.state = LaunchState::Trading;
            launch.created_at = created_at;
            launch.snipe_until = created_at.saturating_add(config.snipe_window_blocks);
            launch.snipe_window_blocks = config.snipe_window_blocks;
            launch.pause_clock_at_launch = pause_clock;
            // The launch fee's first part, up to the existential deposit, stays in the operating
            // reserve, which just paid the token's deposit; the rest is the treasury's from here
            // on (M-05; G3 N-4: what the signed terms say).
            launch.protocol_fees = fee - to_reserve;
            st.spawning -= 1;
            st.sub_in_flight(value);
            // Room was reserved before the await: no reallocation here.
            st.launch_order.push(token);
            st.recent_launches.push_back(created_at);
            st.owe(fee - to_reserve);
            st.close_payout(ActorId::zero(), creator);
        });
        self.emit_or_trap(Event::Launched {
            token,
            creator,
            name: meta.name,
            symbol: meta.symbol,
            decimals: config.token_decimals,
            description: meta.description,
            image: meta.image,
            v0: params.v0,
            t0: params.t0,
            curve_supply: config.curve_supply,
            pool_tokens,
            raise_target_vara: config.raise_target_vara,
            fee_bps: config.fee_bps,
            creator_fee_bps: config.creator_fee_bps,
            terms_hash,
            vft_code_id: config.vft_code_id,
            addrs: config.addrs.clone(),
            graduation_fee_vara: config.graduation_fee_vara,
            graduation_creator_share_bps: config.graduation_creator_share_bps,
            graduation_timeout_blocks: config.graduation_timeout_blocks,
            launch_fee_vara: fee,
            snipe_window_blocks: config.snipe_window_blocks,
            snipe_max_buy_bps: config.snipe_max_buy_bps,
            creator_max_bps: config.creator_max_bps,
        });

        if buy_value > 0 {
            // The first buy runs through the same path as any other buy. Nothing may panic
            // after the spawn await, so a failed check or transfer refunds the creator and
            // leaves the launch open.
            match self.with_state(|st| check_buy(st, &token, creator, buy_value, first_buy_min_tokens_out)) {
                Ok(plan) => {
                    let _ = self.run_buy(token, creator, plan).await;
                }
                Err(reason) => {
                    self.pay_or_park(token, creator, buy_value);
                    self.with_state_mut(|st| st.close_payout(token, creator));
                    return Err(LaunchpadError::FirstBuySkipped(String::from(reason)));
                }
            }
        }
        Ok(token)
    }

    // ------------------------------------------------------------------ trading

    #[export]
    pub async fn buy(
        &mut self,
        token: ActorId,
        min_tokens_out: U256,
        deadline_block: u32,
    ) -> Result<TradeReceipt, LaunchpadError> {
        if exec::block_height() > deadline_block {
            panic!("DeadlineExpired")
        }
        let buyer = msg::source();
        let gross = msg::value();
        let plan = self
            .with_state(|st| check_buy(st, &token, buyer, gross, min_tokens_out))
            .unwrap_or_else(|reason| panic!("{reason}"));
        self.with_state_mut(|st| note_window_buy(st, token, buyer));
        self.run_buy(token, buyer, plan).await
    }

    #[export]
    pub async fn sell(
        &mut self,
        token: ActorId,
        amount: U256,
        min_vara_out: u128,
        deadline_block: u32,
    ) -> Result<TradeReceipt, LaunchpadError> {
        ensure_no_value();
        if exec::block_height() > deadline_block {
            panic!("DeadlineExpired")
        }
        let seller = msg::source();
        let gas = self.gas();
        let ed = wire::existential_deposit();
        let pending = self.with_state_mut(|st| {
            let launch = st.launch(&token);
            if !matches!(launch.state, LaunchState::Trading | LaunchState::Aborted) {
                panic!("NotTrading")
            }
            if launch.busy.is_some() || launch.lock_held(exec::block_height()) {
                panic!("TradeInProgress")
            }
            if amount.is_zero() {
                panic!("ZeroInput")
            }
            if exec::block_height() >= st.snipe_end(launch, exec::block_height()) {
                st.prune_snipe(token, SNIPE_PRUNE);
            }
            let launch = st.launch(&token);
            let (gross, split) = sell_payout(launch, amount).unwrap_or_else(|reason| panic!("{reason}"));
            if split.net < min_vara_out {
                panic!("Slippage")
            }
            if split.net == 0 && !launch.reclaim_open() {
                panic!("ZeroOutput")
            }
            let launch = st.launch_mut(&token);
            launch.trade_seq += 1;
            let pending = PendingTrade {
                side: Side::Sell,
                trader: seller,
                seq: launch.trade_seq,
                vara_gross: gross,
                vara_net: split.net,
                fee_creator: split.creator,
                fee_protocol: split.protocol,
                tokens: amount,
                prev_virtual_vara: launch.virtual_vara,
                prev_virtual_tokens: launch.virtual_tokens,
                prev_real_remaining: launch.real_remaining,
                prev_escrow: launch.escrow,
                stuck: false,
                expires_at: lock_deadline(exec::block_height(), 1, &gas),
            };
            launch.virtual_vara = launch.virtual_vara.saturating_sub(U256::from(gross));
            launch.virtual_tokens += amount;
            launch.real_remaining += amount;
            launch.escrow -= gross;
            launch.busy = Some(pending.clone());
            let record = launch.reclaim_open();
            st.settle(gross);
            st.add_in_flight(gross);
            // The seller's payout entry exists before the await, so the continuation, a
            // `Reconcile` or a bounce in `handle_reply` only updates it (RCB-02).
            st.open_payout(token, seller);
            // A holder redeeming from a launch whose pool was written off shares anything
            // reclaimed later (RCA-04). The entry is created here, before the await, so the
            // continuation only updates it and never grows the table.
            if record {
                st.redemptions.entry((seller, token)).or_default();
            }
            pending
        });
        let seq = pending.seq;
        self.on_trap(move |st| mark_stuck(st, token, seq));
        let me = exec::program_id();
        // Proceeds below the existential deposit are parked, so they are taken only from a seller
        // who leaves with everything it holds: the token refuses a partial transfer (owners'
        // decision OD-1).
        let dust = pending.vara_net < ed;
        let result = wire::vft_transfer_from_seq(token, seller, me, amount, pending.seq, dust, &gas).await;
        if !self.with_state(|st| holds_trade(st, &token, pending.seq)) {
            // `reconcile` already settled this trade: its outcome stands.
            return Err(LaunchpadError::TradeStuck);
        }
        let outcome = match result {
            Ok(true) => Ok(self.commit_trade(token, &pending)),
            Ok(false) if dust => {
                let min_amount = self.with_state_mut(|st| {
                    revert_trade(st, token, &pending);
                    min_sell_for_net(st.launch(&token), ed).unwrap_or(U256::MAX)
                });
                Err(LaunchpadError::SellBelowExistentialDeposit { min_amount })
            }
            Ok(false)
            | Err(CallError::Send)
            | Err(CallError::Reply)
            | Err(CallError::Arithmetic)
            | Err(CallError::PoolNotEmpty)
            | Err(CallError::WvaraShortfall)
            | Err(CallError::Retry)
            | Err(CallError::LockLost)
            | Err(CallError::PoolStuck)
            | Err(CallError::TokenShortfall)
            | Err(CallError::PairMismatch) => {
                self.with_state_mut(|st| revert_trade(st, token, &pending));
                Err(LaunchpadError::TransferFailed)
            }
            // An undecodable success reply may still mean the transfer happened, and so may a
            // transfer sent without its reply deposit (RCA-06): reconcile.
            Err(CallError::Timeout) | Err(CallError::Decode) | Err(CallError::Unwaited) => {
                self.with_state_mut(|st| mark_stuck(st, token, pending.seq));
                self.emit_or_trap(Event::TradeStuck { token, seq: pending.seq });
                return Err(LaunchpadError::TradeStuck);
            }
        };
        self.with_state_mut(|st| st.close_payout(token, seller));
        outcome
    }

    /// Resolves a trade whose transfer reply timed out from the token's `LastAdminSeq`: the
    /// trade's transfer records its sequence number exactly when it moves tokens, so tokens sent
    /// to the launchpad cannot change the outcome (re-check of 2026-12-04, RCC-13). Anyone may
    /// call it.
    #[export]
    pub async fn reconcile(&mut self, token: ActorId) -> Result<bool, LaunchpadError> {
        ensure_no_value();
        let gas = self.gas();
        let pending = self.with_state_mut(|st| {
            let now = exec::block_height();
            let launch = st.launch_mut(&token);
            if launch.lock_held(now) {
                panic!("ReconcileInProgress")
            }
            // A trade whose sending message trapped after the send is reconciled like a timeout.
            let pending = match &launch.busy {
                Some(p) if p.reconcilable(now) => p.clone(),
                _ => panic!("NotStuck"),
            };
            launch.take_lock(msg::id(), now, lock_deadline(now, 1, &gas));
            pending
        });
        let owner = msg::id();
        self.on_trap(move |st| st.launch_mut(&token).release_lock(owner));
        let last_seq = wire::vft_last_admin_seq(token, &gas).await;
        let owned = self.with_state_mut(|st| {
            let launch = st.launch_mut(&token);
            let owned = launch.owns_lock(owner);
            launch.release_lock(owner);
            owned
        });
        // Another call reconciled the trade while this one waited past its lock.
        if !owned || self.with_state(|st| st.launch(&token).busy.as_ref().map(|p| p.seq)) != Some(pending.seq) {
            return Err(LaunchpadError::Unreconcilable);
        }
        let last_seq = last_seq.map_err(|_| LaunchpadError::Unreconcilable)?;
        let outcome = pending.reconcile_outcome(last_seq);
        let result = if outcome == Some(true) {
            self.commit_trade(token, &pending);
            self.emit_or_trap(Event::Reconciled { token, seq: pending.seq, committed: true });
            Ok(true)
        } else if outcome == Some(false) {
            self.with_state_mut(|st| revert_trade(st, token, &pending));
            if pending.side == Side::Buy {
                // Parked if below the existential deposit, which the runtime would drop (P2A-04).
                self.pay_or_park(token, pending.trader, pending.vara_gross);
            }
            self.emit_or_trap(Event::Reconciled { token, seq: pending.seq, committed: false });
            Ok(false)
        } else {
            return Err(LaunchpadError::Unreconcilable);
        };
        self.with_state_mut(|st| st.close_payout(token, pending.trader));
        result
    }

    // ------------------------------------------------------------------ graduation

    /// Runs exactly one graduation step. Permissionless; the keeper loops it until `Done`.
    ///
    /// Only a real failure of a dependency marks the launch `Failed` and starts its unwind clock.
    /// An attempt that made no progress (`GraduationRetry`), a message too starved to send or wait
    /// for its calls, a lost lock and a trapped message all leave the launch exactly as they found
    /// it (re-check RCA-01, RCA-06, RCA-11).
    #[export]
    pub async fn graduate(&mut self, token: ActorId) -> Result<GradStep, LaunchpadError> {
        ensure_no_value();
        let gas = self.gas();
        if self.with_state(|st| st.launch(&token).state == LaunchState::Graduated) {
            return Ok(GradStep::Done);
        }
        let taken = self.with_state_mut(|st| {
            let now = exec::block_height();
            // A wrap or unwrap whose reply is still due would be booked after this step ran.
            if st.wvara_op_pending(&token) {
                panic!("GraduationInProgress")
            }
            let launch = st.launch_mut(&token);
            if launch.busy.is_some() {
                panic!("TradeInProgress")
            }
            if launch.lock_held(now) {
                // Refused, and recorded (an error, not a panic): if the holder cannot finish its
                // step, the blocks it held the lock do not count toward the listing deadline
                // (G3 N-5).
                launch.lock_contested = true;
                return None;
            }
            let step = match launch.state {
                LaunchState::Ready => GradStep::WrapVara,
                LaunchState::Graduating => launch.step,
                LaunchState::Failed => {
                    if !launch.fail_retryable {
                        panic!("NotRetryable")
                    }
                    launch.step
                }
                _ => panic!("NotGraduating"),
            };
            // The deadline is final (OD-3): past it nobody can start or restart a step before
            // the deposit, so a third party who keeps the deposit failing cannot also keep the
            // unwind away by having a new deposit in flight each time a holder tries.
            if launch.listing_deadline_passed(now) && launch.is_unwindable() {
                panic!("ListingDeadlinePassed")
            }
            let snapshot = GradSnapshot::of(launch);
            // An unwind whose continuation was starved has already unwrapped the pool VARA;
            // going on without it would spend other launches' wVARA, so wrap again first. That
            // re-wrap only undoes the half-finished unwind: it is not progress, so it must not
            // reset the unwind clock (review 2026-12-04, R-05).
            let rewrap = step != GradStep::WrapVara && !launch.wrapped && !launch.liquidity_added;
            let failed_step = step;
            let step = if rewrap { GradStep::WrapVara } else { step };
            let calls = step_calls(step, &gas);
            launch.state = LaunchState::Graduating;
            // A re-wrap keeps the failed step on record: whatever becomes of this message (an
            // error, a timeout, a starved send, a lost lock), the next call re-wraps again and
            // never mistakes the re-wrap for the step it has to run.
            launch.step = if rewrap { failed_step } else { step };
            launch.take_lock(msg::id(), now, lock_deadline(now, calls.len(), &gas));
            Some((step, launch.clone(), rewrap, failed_step, snapshot))
        });
        let Some((step, launch, rewrap, failed_step, snapshot)) = taken else {
            return Err(LaunchpadError::GraduationInProgress);
        };
        let owner = msg::id();
        // A message that traps after an await (out of gas, or a panic) gives the launch back as
        // it found it: a `Failed` launch stays `Failed`, with its clock, and stays unwindable
        // (RCA-06). Progress already booked (a mint, a deposit snapshot) is kept: the step is
        // idempotent and the next call resumes it.
        let on_trap = snapshot.clone();
        self.on_trap(move |st| {
            let l = st.launch_mut(&token);
            if l.owns_lock(owner) {
                on_trap.restore(l);
                // A message that trapped did not finish its step: the blocks it held the lock do
                // not count toward the listing deadline (G3 N-5).
                l.extend_listing(exec::block_height());
                l.release_lock(owner);
            }
        });
        let me = exec::program_id();
        let outcome: Result<(), CallError> = match step {
            GradStep::WrapVara => self.step_wrap(&launch, &gas).await,
            GradStep::FindOrCreatePair => self.step_find_or_create_pair(&launch, &gas).await,
            GradStep::ApproveToken => wire::vft_approve(token, launch.pair, launch.pool_tokens, &gas)
                .await
                .map(|_| ()),
            GradStep::ApproveWvara => {
                wire::vft_approve(launch.addrs.wvara, launch.pair, U256::from(launch.pool_vara), &gas)
                    .await
                    .map(|_| ())
            }
            GradStep::AddLiquidity => self.step_add_liquidity(&launch, me, &gas).await,
            GradStep::BurnLp => self.step_burn_lp(&launch, me, &gas).await,
            GradStep::UnlockTransfers => self.step_unlock(&launch, &gas).await,
            GradStep::RevokeMinter => self.step_revoke(&launch, me, "Minters", "RevokeMinterRole", &gas).await,
            GradStep::RevokeBurner => self.step_revoke(&launch, me, "Burners", "RevokeBurnerRole", &gas).await,
            GradStep::RevokeAdmin => self.step_revoke(&launch, me, "Admins", "RevokeAdminRole", &gas).await,
            GradStep::Settle => self.step_settle(&launch, me, &gas).await,
            GradStep::Done => Ok(()),
        };
        let owned = self.with_state_mut(|st| {
            let owned = st.launch(&token).owns_lock(owner);
            st.release_launch_lock(token, owner);
            owned
        });
        if step == GradStep::Done {
            return Ok(GradStep::Done);
        }
        // A continuation that outlived its lock leaves the launch to whoever took it over.
        let outcome = if owned { outcome } else { Err(CallError::LockLost) };
        // A re-wrap is reported as the step the launch is at, as stored: the indexer and the
        // keeper show that step.
        let step = if rewrap { failed_step } else { step };
        let result = match outcome {
            // The half-finished unwind is undone: the launch is back where it failed, with its
            // failure, its reason and its unwind clock, and the failed step runs next (R-05).
            // No `GraduationStep` event: for the indexer that is progress, and there is none.
            Ok(()) if rewrap => {
                self.with_state_mut(|st| snapshot.restore(st.launch_mut(&token)));
                self.emit(Event::GraduationRetry { token, step });
                Ok(failed_step)
            }
            Ok(()) => {
                let next = step.next();
                self.with_state_mut(|st| {
                    let launch = st.launch_mut(&token);
                    launch.step = next;
                    launch.fail_reason = String::new();
                    launch.failed_since = None;
                    if next == GradStep::Done {
                        launch.state = LaunchState::Graduated;
                    }
                });
                self.emit(Event::GraduationStep { token, step });
                if next == GradStep::Done {
                    let launch = self.with_state(|st| st.launch(&token).clone());
                    self.emit(Event::Graduated {
                        token,
                        pair: launch.pair,
                        wvara_in_pool: launch.pool_vara,
                        tokens_in_pool: launch.pool_tokens,
                        lp_burned: launch.lp_burned,
                        roles_renounced: launch.roles_renounced,
                        lp_burn_deferred: launch.lp_burn_deferred,
                    });
                }
                Ok(next)
            }
            // The pair kept the pool's wVARA, settled by `resolve_add_liquidity`: the pool is
            // written off, the launch waits `stuck_timeout_blocks` for RivrDEX and may then be
            // unwound; `Reclaim` books the pool whenever it comes back (RCA-04, OD-4).
            Err(CallError::PoolStuck) => {
                let reason = fail_reason(&CallError::PoolStuck);
                self.with_state_mut(|st| {
                    let launch = st.launch_mut(&token);
                    launch.state = LaunchState::Stuck;
                    launch.fail_reason = reason.clone();
                    launch.fail_retryable = false;
                    launch.failed_since = Some(exec::block_height());
                });
                self.emit(Event::GraduationFailed { token, step, reason: reason.clone(), retryable: false });
                Err(LaunchpadError::GraduationFailed { step, reason, retryable: false })
            }
            // Nothing landed, or what is outstanding is settled by the next call: the step runs
            // again, no failure (RCA-01).
            Err(CallError::Retry) => {
                self.with_state_mut(|st| snapshot.restore(st.launch_mut(&token)));
                self.emit(Event::GraduationRetry { token, step });
                Ok(step)
            }
            // The caller's own message could not do the step (too little gas to send or wait for
            // its calls) or lost its lock. Anyone could cause that at no cost, so it is not a
            // failure of the launch: no `Failed` state and no unwind clock (audit 2026-12-03,
            // H-01; RCA-06).
            // The blocks it held the lock do not count toward the listing deadline, so starving
            // graduation never brings the unwind closer (G3 N-5); a lock lost to an expiry was
            // counted by the message that took it over.
            Err(err) if err.is_caller_side() => {
                if owned {
                    self.with_state_mut(|st| {
                        let l = st.launch_mut(&token);
                        snapshot.restore(l);
                        l.extend_listing(exec::block_height());
                    });
                    self.emit(Event::GraduationRetry { token, step });
                }
                Err(LaunchpadError::GraduationFailed { step, reason: fail_reason(&err), retryable: true })
            }
            Err(err) => {
                let reason = fail_reason(&err);
                // Every failure here leaves the step to be run again; the one that cannot be
                // retried, a pair that kept the pool, is `PoolStuck` above (P2C-15).
                let retryable = true;
                self.with_state_mut(|st| {
                    let launch = st.launch_mut(&token);
                    launch.state = LaunchState::Failed;
                    launch.fail_reason = reason.clone();
                    launch.fail_retryable = retryable;
                    launch.failed_since.get_or_insert(exec::block_height());
                });
                self.emit(Event::GraduationFailed {
                    token,
                    step,
                    reason: reason.clone(),
                    retryable,
                });
                Err(LaunchpadError::GraduationFailed { step, reason, retryable })
            }
        };
        let state = self.with_state(|st| st.launch(&token).state);
        if state != snapshot.state {
            self.emit(Event::GraduationStateChanged { token, state });
        }
        result
    }

    /// Opens the exit of a launch that will not list: pulls the pool VARA back out of wVARA and
    /// reopens sells as a fee-free pro-rata redemption of the escrow. Buys stay closed for good.
    /// Anyone may call it once `Launch::unwind_allowed` holds. A graduation that failed for real
    /// before the deposit may be unwound `graduation_timeout_blocks` after its first failure. Any
    /// launch whose pool is not deposited may be unwound `listing_deadline_blocks` after it
    /// became `Ready`, whatever delays it (OD-3). A `Stuck` launch (the pair kept its pool) may be
    /// unwound `stuck_timeout_blocks` after it became `Stuck`, or at once if its pool was
    /// reclaimed in full (OD-4).
    #[export]
    pub async fn unwind(&mut self, token: ActorId) -> Result<(), LaunchpadError> {
        ensure_no_value();
        let gas = self.gas();
        // A wVARA balance read and the burn.
        let calls = 2;
        let launch = self.with_state_mut(|st| {
            let launch = st.launch_mut(&token);
            let now = exec::block_height();
            if !launch.unwind_allowed(now) {
                panic!("NotUnwindable")
            }
            if launch.lock_held(now) || launch.busy.is_some() {
                panic!("GraduationInProgress")
            }
            launch.take_lock(msg::id(), now, lock_deadline(now, calls, &gas));
            launch.clone()
        });
        let owner = msg::id();
        self.on_trap(move |st| st.release_launch_lock(token, owner));
        // A `Stuck` launch's pool is off the books: there is nothing to unwrap. Whatever RivrDEX
        // returns later is booked by `Reclaim`, never decided here from one balance read (RCA-04).
        let result = if launch.state == LaunchState::Stuck {
            Ok(())
        } else {
            self.unwind_wrapped(&launch, &gas).await
        };
        let owned = self.with_state_mut(|st| {
            let owned = st.launch(&token).owns_lock(owner);
            st.release_launch_lock(token, owner);
            owned
        });
        let result = if owned { result } else { Err(CallError::LockLost) };
        result.map_err(|err| LaunchpadError::GraduationFailed {
            step: launch.step,
            reason: fail_reason(&err),
            retryable: true,
        })?;
        let escrow = self.with_state_mut(|st| {
            let l = st.launch_mut(&token);
            l.state = LaunchState::Aborted;
            l.sold_at_abort = l.sold();
            l.escrow
        });
        self.emit(Event::Unwound { token, escrow });
        self.emit(Event::GraduationStateChanged { token, state: LaunchState::Aborted });
        Ok(())
    }

    /// Books pool wVARA that RivrDEX returned after the launch's pool was written off (`Stuck`):
    /// unwraps it into the escrow before the unwind, or after it into the pot every token sold at
    /// the unwind shares, so holders who already redeemed get their part (`ClaimReclaimed`).
    /// Anyone may call it, any number of times (re-check RCA-04, OD-4).
    ///
    /// It books only wVARA it can attribute to this launch: what the pinned pair's wVARA dropped
    /// since the write-off (less what was booked already, G3 N-3), or what the launchpad holds
    /// above its books and above every other launch's written-off pool (G5-A2), whichever is
    /// more; and never more than the launchpad's wVARA exceeds its books once every other
    /// launch's wVARA in motion is counted (`wvara_surplus_floor`). Otherwise `NotReclaimable`,
    /// changing nothing.
    #[export]
    pub async fn reclaim(&mut self, token: ActorId) -> Result<u128, LaunchpadError> {
        ensure_no_value();
        let gas = self.gas();
        // The pair's wVARA, our wVARA, the burn.
        let calls = 3;
        let launch = self.with_state_mut(|st| {
            let now = exec::block_height();
            let pending = st.wvara_op_pending(&token);
            let launch = st.launch_mut(&token);
            if !matches!(launch.state, LaunchState::Stuck | LaunchState::Aborted) || launch.pool_written_off == 0 {
                return None;
            }
            if pending || launch.lock_held(now) {
                panic!("GraduationInProgress")
            }
            launch.take_lock(msg::id(), now, lock_deadline(now, calls, &gas));
            Some(launch.clone())
        });
        let Some(launch) = launch else {
            return Err(LaunchpadError::NotReclaimable);
        };
        let owner = msg::id();
        self.on_trap(move |st| st.release_launch_lock(token, owner));
        let result = self.reclaim_pool(&launch, &gas).await;
        let owned = self.with_state_mut(|st| {
            let owned = st.launch(&token).owns_lock(owner);
            st.release_launch_lock(token, owner);
            owned
        });
        match result {
            Ok(amount) => {
                self.emit(Event::Reclaimed { token, amount });
                Ok(amount)
            }
            Err(CallError::Retry) if owned => Err(LaunchpadError::NotReclaimable),
            Err(err) => {
                let err = if owned { err } else { CallError::LockLost };
                Err(LaunchpadError::GraduationFailed { step: launch.step, reason: fail_reason(&err), retryable: true })
            }
        }
    }

    /// Finishes an LP burn that `BurnLp` deferred (P3-04, RCA-05): sends the launchpad's LP for
    /// this launch to RivrDEX's dead address. Anyone may call it; it fails, changing nothing,
    /// while the LP token is still paused.
    #[export]
    pub async fn burn_deferred_lp(&mut self, token: ActorId) -> Result<U256, LaunchpadError> {
        ensure_no_value();
        let gas = self.gas();
        let launch = self.with_state_mut(|st| {
            let now = exec::block_height();
            let launch = st.launch_mut(&token);
            if !launch.lp_burn_deferred {
                panic!("NoDeferredBurn")
            }
            if launch.lock_held(now) {
                panic!("GraduationInProgress")
            }
            launch.take_lock(msg::id(), now, lock_deadline(now, 3, &gas));
            launch.clone()
        });
        let owner = msg::id();
        self.on_trap(move |st| st.release_launch_lock(token, owner));
        let lp_before = launch.lp_burned;
        let result = self.burn_lp(&launch, exec::program_id(), &gas).await;
        let owned = self.with_state_mut(|st| {
            let owned = st.launch(&token).owns_lock(owner);
            st.release_launch_lock(token, owner);
            owned
        });
        let result = if owned { result } else { Err(CallError::LockLost) };
        if let Err(err) = result {
            return Err(LaunchpadError::GraduationFailed { step: GradStep::BurnLp, reason: fail_reason(&err), retryable: true });
        }
        let lp = self.with_state_mut(|st| {
            let l = st.launch_mut(&token);
            l.lp_burn_deferred = false;
            l.lp_burned.saturating_sub(lp_before)
        });
        self.emit(Event::LpBurned { token, lp });
        Ok(lp)
    }

    /// Pays the caller its share of the VARA reclaimed for a launch it redeemed from after the
    /// unwind (`Reclaim`), in the reply itself: `reclaimed * redeemed / sold_at_abort`, less what
    /// it was already paid (RCA-04).
    #[export]
    pub fn claim_reclaimed(&mut self, token: ActorId) -> CommandReply<Result<u128, LaunchpadError>> {
        ensure_no_value();
        let caller = msg::source();
        let amount = self.with_state_mut(|st| {
            let launch = st.launch(&token);
            let Some(r) = st.redemptions.get(&(caller, token)) else {
                return Err(LaunchpadError::NothingToClaim);
            };
            let amount = launch.reclaimed_share(r.tokens).saturating_sub(r.paid);
            if amount == 0 {
                return Err(LaunchpadError::NothingToClaim);
            }
            if amount < wire::existential_deposit() {
                return Err(LaunchpadError::BelowExistentialDeposit);
            }
            if let Some(r) = st.redemptions.get_mut(&(caller, token)) {
                r.paid += amount;
            }
            st.settle(amount);
            Ok(amount)
        });
        let amount = match amount {
            Ok(amount) => amount,
            Err(err) => return Err(err).into(),
        };
        self.emit(Event::ReclaimedPaid { token, to: caller, amount });
        CommandReply::new(Ok(amount)).with_value(amount)
    }

    // ------------------------------------------------------------------ claims

    /// Pays the creator in the reply itself, which reaches a program caller too.
    #[export]
    pub fn claim_creator_fees(&mut self, token: ActorId) -> CommandReply<Result<u128, LaunchpadError>> {
        ensure_no_value();
        let caller = msg::source();
        let amount = self.with_state_mut(|st| {
            let launch = st.launch_mut(&token);
            if launch.creator != caller {
                panic!("Unauthorized")
            }
            let amount = launch.creator_fees;
            if amount == 0 {
                return Err(LaunchpadError::NothingToClaim);
            }
            if amount < wire::existential_deposit() {
                return Err(LaunchpadError::BelowExistentialDeposit);
            }
            launch.creator_fees = 0;
            st.settle(amount);
            Ok(amount)
        });
        let amount = match amount {
            Ok(amount) => amount,
            Err(err) => return Err(err).into(),
        };
        self.emit_or_trap(Event::FeesClaimed { token, to: caller, amount, creator: true });
        CommandReply::new(Ok(amount)).with_value(amount)
    }

    /// Anyone may trigger it; the fees always go to the launch's treasury. Called by the treasury
    /// itself they come in the reply (which works for a program treasury, e.g. a multisig);
    /// otherwise they are sent, and a send that bounces waits for the treasury's `ClaimPayout`.
    #[export]
    pub fn claim_protocol_fees(&mut self, token: ActorId) -> CommandReply<Result<u128, LaunchpadError>> {
        ensure_no_value();
        let caller = msg::source();
        let claimed = self.with_state_mut(|st| {
            let launch = st.launch_mut(&token);
            let amount = launch.protocol_fees;
            if amount == 0 {
                return Err(LaunchpadError::NothingToClaim);
            }
            if amount < wire::existential_deposit() {
                return Err(LaunchpadError::BelowExistentialDeposit);
            }
            launch.protocol_fees = 0;
            let treasury = launch.addrs.treasury;
            st.settle(amount);
            Ok((amount, treasury))
        });
        let (amount, treasury) = match claimed {
            Ok(claimed) => claimed,
            Err(err) => return Err(err).into(),
        };
        self.emit_or_trap(Event::FeesClaimed { token, to: treasury, amount, creator: false });
        if caller == treasury {
            return CommandReply::new(Ok(amount)).with_value(amount);
        }
        self.pay(token, treasury, amount);
        Ok(amount).into()
    }

    /// Pays out what is pending for the caller (deferred sell proceeds, bounced sends) in the
    /// reply itself, so it reaches a program caller too. `token` zero holds refunds of launches
    /// that failed to spawn.
    #[export]
    pub fn claim_payout(&mut self, token: ActorId) -> CommandReply<Result<u128, LaunchpadError>> {
        ensure_no_value();
        let caller = msg::source();
        let amount = self.with_state_mut(|st| {
            let amount = st.parked(token, caller);
            if amount == 0 {
                return Err(LaunchpadError::NothingToClaim);
            }
            if amount < wire::existential_deposit() {
                return Err(LaunchpadError::BelowExistentialDeposit);
            }
            // A send to the caller still awaiting its reply keeps the entry, so its bounce is
            // credited to it in `handle_reply` (M-04).
            Ok(st.take_parked(token, caller))
        });
        let amount = match amount {
            Ok(amount) => amount,
            Err(err) => return Err(err).into(),
        };
        self.emit_or_trap(Event::PayoutClaimed { token, to: caller, amount });
        CommandReply::new(Ok(amount)).with_value(amount)
    }

    /// Pays out everything parked for the caller under every launch, in the reply, once the sum
    /// reaches the existential deposit: amounts too small to claim one by one add up here
    /// (re-check of 2026-12-04, RCB-02, OD-1). Emits `PayoutClaimed` per launch.
    #[export]
    pub fn claim_all_payouts(&mut self) -> CommandReply<Result<u128, LaunchpadError>> {
        ensure_no_value();
        let caller = msg::source();
        let claimed = self.with_state_mut(|st| {
            let parked = st.payouts_of(caller);
            let total = parked.iter().try_fold(0u128, |acc, (_, a)| acc.checked_add(*a));
            let total = total.unwrap_or_else(|| panic!("LiabilityOverflow"));
            if total == 0 {
                return Err(LaunchpadError::NothingToClaim);
            }
            if total < wire::existential_deposit() {
                return Err(LaunchpadError::BelowExistentialDeposit);
            }
            for (token, _) in &parked {
                st.take_parked(*token, caller);
            }
            Ok((total, parked))
        });
        let (total, parked) = match claimed {
            Ok(claimed) => claimed,
            Err(err) => return Err(err).into(),
        };
        for (token, amount) in parked {
            self.emit_or_trap(Event::PayoutClaimed { token, to: caller, amount });
        }
        CommandReply::new(Ok(total)).with_value(total)
    }

    // ------------------------------------------------------------------ queries

    #[export]
    pub fn quote_buy(&self, token: ActorId, vara_in: u128) -> Quote {
        self.with_state(|st| {
            let launch = st.launch(&token);
            // Nothing for a buy `buy` would refuse (P2A-05), including one above the anti-snipe
            // cap (M-09). The caps that depend on the buyer (the creator cap, what the wallet
            // already bought in the window: `SnipeBought`) are not applied here.
            let refused = st.paused_buys || launch.state != LaunchState::Trading || vara_in < st.config.min_trade_vara;
            let mut plan = plan_buy(launch, if refused { 0 } else { vara_in });
            if check_buy_caps(st, launch, ActorId::zero(), plan.tokens_out, exec::block_height()).is_err() {
                plan = plan_buy(launch, 0);
            }
            let vs = launch.virtual_vara + U256::from(plan.split.net);
            let vt = launch.virtual_tokens - plan.tokens_out;
            Quote {
                side: Side::Buy,
                amount_in: U256::from(vara_in),
                amount_out: plan.tokens_out,
                fee_vara: plan.split.fee,
                price_after_e18: curve::price_e18(vs, vt),
                completes_curve: plan.completes_curve,
                refund_vara: plan.refund,
            }
        })
    }

    #[export]
    pub fn quote_sell(&self, token: ActorId, tokens_in: U256) -> Quote {
        self.with_state(|st| {
            let launch = st.launch(&token);
            // What `sell` would pay; nothing for an amount or a state it would reject (P2A-05).
            let open = matches!(launch.state, LaunchState::Trading | LaunchState::Aborted);
            let (gross, split) = sell_payout(launch, tokens_in)
                .ok()
                .filter(|_| open)
                .unwrap_or((0, curve::split_fee(0, 0, 0)));
            let vs = launch.virtual_vara.saturating_sub(U256::from(gross));
            let vt = launch.virtual_tokens + tokens_in;
            Quote {
                side: Side::Sell,
                amount_in: tokens_in,
                amount_out: U256::from(split.net),
                fee_vara: split.fee,
                price_after_e18: curve::price_e18(vs, vt),
                completes_curve: false,
                refund_vara: 0,
            }
        })
    }

    /// A launch whose token is still spawning is not shown.
    #[export]
    pub fn launch_info(&self, token: ActorId) -> Option<Launch> {
        self.with_state(|st| {
            st.launches.get(&token).filter(|l| l.state != LaunchState::Spawning).map(|l| {
                // The block the window ends as of now, its clock stopped while buys were paused.
                let mut view = l.clone();
                view.snipe_until = st.snipe_end(l, exec::block_height());
                view
            })
        })
    }

    /// Curve tokens `who` bought from `token` inside its anti-snipe window: during the window it
    /// may buy `snipe_max_tokens` less this (G3 N-4).
    #[export]
    pub fn snipe_bought(&self, token: ActorId, who: ActorId) -> U256 {
        self.with_state(|st| st.snipe_bought_by(token, who))
    }

    /// Every launch, oldest first. Grows with the program; prefer `LaunchesPage`.
    #[export]
    pub fn launches(&self) -> Vec<ActorId> {
        self.with_state(|st| st.launch_order.clone())
    }

    /// Up to `limit` (at most `MAX_PAGE`) launches from position `offset`, oldest first.
    #[export]
    pub fn launches_page(&self, offset: u32, limit: u32) -> Vec<ActorId> {
        let limit = limit.min(MAX_PAGE) as usize;
        self.with_state(|st| st.launch_order.iter().skip(offset as usize).take(limit).copied().collect())
    }

    #[export]
    pub fn launch_count(&self) -> u32 {
        self.with_state(|st| st.launch_order.len() as u32)
    }

    /// Reclaimed VARA `who` can take now with `ClaimReclaimed` (RCA-04).
    #[export]
    pub fn reclaimed_owed(&self, token: ActorId, who: ActorId) -> u128 {
        self.with_state(|st| {
            let Some(launch) = st.launches.get(&token) else { return 0 };
            st.redemptions
                .get(&(who, token))
                .map_or(0, |r| launch.reclaimed_share(r.tokens).saturating_sub(r.paid))
        })
    }

    #[export]
    pub fn pending_payout(&self, token: ActorId, who: ActorId) -> u128 {
        self.with_state(|st| st.parked(token, who))
    }

    /// Every launch under which something is parked for `who`, with the amount (zero is the
    /// launch of refunds for launches that failed to spawn). `ClaimAllPayouts` pays the sum.
    #[export]
    pub fn payouts_of(&self, who: ActorId) -> Vec<(ActorId, u128)> {
        self.with_state(|st| st.payouts_of(who))
    }

    /// Version of the launch terms: it changes with every applied config change. `Launch`
    /// refuses a version that is no longer current (RCF-03).
    #[export]
    pub fn terms_version(&self) -> u32 {
        self.with_state(|st| st.config_version)
    }

    #[export]
    pub fn config(&self) -> Config {
        self.with_state(|st| st.config.clone())
    }

    #[export]
    pub fn pending_admin(&self) -> Option<ActorId> {
        self.with_state(|st| st.pending_admin)
    }

    #[export]
    pub fn admin(&self) -> ActorId {
        self.with_state(|st| st.admin)
    }

    #[export]
    pub fn total_liabilities(&self) -> u128 {
        self.with_state(|st| st.total_liabilities)
    }

    #[export]
    pub fn free_balance(&self) -> u128 {
        self.with_state(|st| st.free_reserve(exec::value_available()))
    }

    #[export]
    pub fn name_taken(&self, name: String) -> bool {
        let (k0, k1) = name_keys(&name);
        self.with_state(|st| st.names.contains(&k0) || k1.as_ref().is_some_and(|k| st.names.contains(k)))
    }

    /// Whether `symbol` (up to look-alikes) is taken or reserved.
    #[export]
    pub fn symbol_taken(&self, symbol: String) -> bool {
        let (k0, k1) = symbol_keys(&symbol);
        self.with_state(|st| st.symbols.contains(&k0) || k1.as_ref().is_some_and(|k| st.symbols.contains(k)))
            || symbol_reserved(&symbol)
    }

    // ------------------------------------------------------------------ admin

    /// Applies `change` to a copy of the config and stores it only if it validates. The program
    /// addresses and the token code are constructor-only: no change may touch them (C-03).
    fn update_config(&mut self, setter: &str, change: impl FnOnce(&mut Config)) {
        let mut config = self.with_state(|st| st.config.clone());
        let frozen = |c: &Config| (c.vft_code_id, c.addrs.rivr_factory, c.addrs.wvara, c.addrs.lp_dead);
        let before = frozen(&config);
        change(&mut config);
        if frozen(&config) != before {
            panic!("ImmutableConfig")
        }
        validate_config(&config);
        self.with_state_mut(|st| {
            st.config = config.clone();
            st.config_version = st.config_version.wrapping_add(1);
        });
        self.emit_or_trap(Event::ConfigUpdated { setter: String::from(setter), config });
    }

    /// Puts an admin change in the timelock: it can be applied `ADMIN_DELAY_BLOCKS` (24 hours)
    /// from now, by the admin, and lapses `ADMIN_GRACE_BLOCKS` after that. Every queued change is
    /// public (`ChangeQueued`, `QueuedChanges`), so users see a fee, gas, limit or admin change a
    /// day before it can take effect (audit 2026-12-03, H-03, M-06; owners' decision 2026-12-04).
    /// A change that would not validate against the current configuration is refused here;
    /// `ApplyChange` validates again against the configuration it then meets.
    #[export]
    pub fn queue_change(&mut self, change: AdminChange) -> u64 {
        ensure_no_value();
        self.ensure_admin();
        match &change {
            AdminChange::Admin(admin) if admin.is_zero() => panic!("ZeroAddress"),
            AdminChange::Admin(_) => {}
            config_change => {
                let mut config = self.with_state(|st| st.config.clone());
                apply_to_config(&mut config, config_change);
                validate_config(&config);
            }
        }
        let now = exec::block_height();
        let queued = self.with_state_mut(|st| {
            st.queued_changes.retain(|q| now < q.expires_at);
            if st.queued_changes.len() >= MAX_QUEUED_CHANGES {
                panic!("TooManyQueuedChanges")
            }
            let eta = now.saturating_add(ADMIN_DELAY_BLOCKS);
            let queued = QueuedChange {
                id: st.next_change_id,
                change,
                eta,
                expires_at: eta.saturating_add(ADMIN_GRACE_BLOCKS),
            };
            st.next_change_id += 1;
            st.queued_changes.push(queued.clone());
            queued
        });
        self.emit_or_trap(Event::ChangeQueued { id: queued.id, change: queued.change, eta: queued.eta });
        queued.id
    }

    /// Applies a queued change once its timelock has passed. Admin only. A config change is
    /// validated again and announced with `ConfigUpdated`; an admin change nominates the new
    /// admin (`AdminNominated`), who takes over with `AcceptAdmin`.
    #[export]
    pub fn apply_change(&mut self, id: u64) {
        ensure_no_value();
        self.ensure_admin();
        let now = exec::block_height();
        let queued = self.with_state_mut(|st| {
            let at = st.queued_changes.iter().position(|q| q.id == id).unwrap_or_else(|| panic!("ChangeNotFound"));
            let q = &st.queued_changes[at];
            if now < q.eta {
                panic!("ChangeNotReady")
            }
            if now >= q.expires_at {
                panic!("ChangeExpired")
            }
            st.queued_changes.remove(at)
        });
        match queued.change {
            AdminChange::Admin(admin) => {
                let nominee = self.with_state_mut(|st| {
                    let nominee = (admin != st.admin).then_some(admin);
                    st.pending_admin = nominee;
                    nominee
                });
                self.emit_or_trap(Event::AdminNominated { admin: nominee });
            }
            change => self.update_config(change_name(&change), |c| apply_to_config(c, &change)),
        }
        self.emit_or_trap(Event::ChangeApplied { id });
    }

    /// Drops a queued change before it is applied. Admin only.
    #[export]
    pub fn cancel_change(&mut self, id: u64) {
        ensure_no_value();
        self.ensure_admin();
        self.with_state_mut(|st| {
            let at = st.queued_changes.iter().position(|q| q.id == id).unwrap_or_else(|| panic!("ChangeNotFound"));
            st.queued_changes.remove(at);
        });
        self.emit_or_trap(Event::ChangeCancelled { id });
    }

    /// Withdraws a pending admin nomination at once: it only takes power away, so it needs no
    /// timelock.
    #[export]
    pub fn clear_admin_nomination(&mut self) {
        ensure_no_value();
        self.ensure_admin();
        self.with_state_mut(|st| st.pending_admin = None);
        self.emit_or_trap(Event::AdminNominated { admin: None });
    }

    /// Changes waiting out the timelock, oldest first (lapsed ones included until the next
    /// `QueueChange` prunes them).
    #[export]
    pub fn queued_changes(&self) -> Vec<QueuedChange> {
        self.with_state(|st| st.queued_changes.clone())
    }

    /// The nominee takes over as admin. Changes the previous admin queued are dropped, so the new
    /// admin starts from an empty timelock.
    #[export]
    pub fn accept_admin(&mut self) {
        ensure_no_value();
        let admin = msg::source();
        let dropped = self.with_state_mut(|st| {
            if st.pending_admin != Some(admin) {
                panic!("NotPendingAdmin")
            }
            st.admin = admin;
            st.pending_admin = None;
            core::mem::take(&mut st.queued_changes)
        });
        for q in dropped {
            self.emit_or_trap(Event::ChangeCancelled { id: q.id });
        }
        self.emit_or_trap(Event::AdminAccepted { admin });
    }

    /// Pauses or resumes buys and launches. Not timelocked: an emergency pause, and the resume
    /// after it, apply at once (H-03). Sells, graduation, unwinds and claims never stop. The
    /// anti-snipe window of every launch stands still while buys are paused (G3 N-4).
    #[export]
    pub fn set_paused_buys(&mut self, paused: bool) {
        ensure_no_value();
        self.ensure_admin();
        self.with_state_mut(|st| st.set_paused(paused, exec::block_height()));
        self.emit_or_trap(Event::BuysPausedSet { paused });
    }

    #[export]
    pub fn paused_buys(&self) -> bool {
        self.with_state(|st| st.paused_buys)
    }

    /// Accepts value to top up the operating reserve that pays child-program deposits.
    #[export]
    pub fn top_up_reserve(&mut self) -> u128 {
        self.with_state(|st| st.free_reserve(exec::value_available()))
    }

    // ---------------------------------------------------------------- internal (not exported)

    async fn run_buy(
        &mut self,
        token: ActorId,
        buyer: ActorId,
        plan: BuyPlan,
    ) -> Result<TradeReceipt, LaunchpadError> {
        let gas = self.gas();
        let refund = plan.refund;
        let pending = self.with_state_mut(|st| {
            // The buyer's payout entry exists before the await, so a refund after it, a
            // `Reconcile` or a bounce in `handle_reply` only updates it (RCB-02).
            st.open_payout(token, buyer);
            apply_buy(st, token, buyer, &plan)
        });
        let seq = pending.seq;
        self.on_trap(move |st| mark_stuck(st, token, seq));
        if refund > 0 {
            // Excess over the sell-out cost goes straight back before the await; below the
            // existential deposit it is parked, as the runtime would drop it (P2A-04).
            self.pay_or_park(token, buyer, refund);
        }
        let result = wire::vft_transfer_seq(token, buyer, pending.tokens, pending.seq, &gas).await;
        if !self.with_state(|st| holds_trade(st, &token, pending.seq)) {
            // `reconcile` already settled this trade: its outcome stands.
            return Err(LaunchpadError::TradeStuck);
        }
        let outcome = match result {
            Ok(true) => Ok(self.commit_trade(token, &pending)),
            Ok(false)
            | Err(CallError::Send)
            | Err(CallError::Reply)
            | Err(CallError::Arithmetic)
            | Err(CallError::PoolNotEmpty)
            | Err(CallError::WvaraShortfall)
            | Err(CallError::Retry)
            | Err(CallError::LockLost)
            | Err(CallError::PoolStuck)
            | Err(CallError::TokenShortfall)
            | Err(CallError::PairMismatch) => {
                self.with_state_mut(|st| revert_trade(st, token, &pending));
                self.pay_or_park(token, buyer, pending.vara_gross);
                Err(LaunchpadError::TransferFailed)
            }
            // An undecodable success reply may still mean the transfer happened, and so may a
            // transfer sent without its reply deposit (RCA-06): reconcile.
            Err(CallError::Timeout) | Err(CallError::Decode) | Err(CallError::Unwaited) => {
                self.with_state_mut(|st| mark_stuck(st, token, pending.seq));
                self.emit_or_trap(Event::TradeStuck { token, seq: pending.seq });
                return Err(LaunchpadError::TradeStuck);
            }
        };
        self.with_state_mut(|st| st.close_payout(token, buyer));
        outcome
    }

    /// Books the fees of a successful trade, clears the lock, pays a seller, flips the launch
    /// to `Ready` when the curve sold out and emits the trade events.
    fn commit_trade(&mut self, token: ActorId, pending: &PendingTrade) -> TradeReceipt {
        let (receipt, ready_event) = self.with_state_mut(|st| {
            let launch = st.launch_mut(&token);
            launch.creator_fees += pending.fee_creator;
            launch.protocol_fees += pending.fee_protocol;
            launch.busy = None;
            if pending.trader == launch.creator {
                launch.creator_bought = match pending.side {
                    Side::Buy => launch.creator_bought.saturating_add(pending.tokens),
                    Side::Sell => launch.creator_bought.saturating_sub(pending.tokens),
                };
            }
            let redeemed = pending.side == Side::Sell && launch.reclaim_open();
            let completed = pending.side == Side::Buy && launch.real_remaining.is_zero();
            let mut ready_event = None;
            if completed {
                launch.state = LaunchState::Ready;
                launch.ready_at = exec::block_height();
                launch.pool_vara = launch.escrow.saturating_sub(launch.graduation_fee);
                ready_event = Some(Event::Ready {
                    token,
                    escrow: launch.escrow,
                    pool_vara: launch.pool_vara,
                });
            }
            let receipt = TradeReceipt {
                seq: pending.seq,
                side: pending.side,
                vara: match pending.side {
                    Side::Buy => pending.vara_gross,
                    Side::Sell => pending.vara_net,
                },
                tokens: pending.tokens,
                fee: pending.fee_creator + pending.fee_protocol,
                price_after_e18: launch.price_e18(),
                completed_curve: completed,
            };
            st.owe(pending.fee_creator + pending.fee_protocol);
            match pending.side {
                Side::Buy => st.sub_in_flight(pending.fee_creator + pending.fee_protocol),
                Side::Sell => st.sub_in_flight(pending.vara_gross),
            }
            // A buy inside the anti-snipe window counts toward the wallet's total; its entry was
            // created before the await, so this never grows the table (G3 N-4).
            if pending.side == Side::Buy {
                if let Some(bought) = st.snipe_bought.get_mut(&(token, pending.trader)) {
                    bought.tokens = bought.tokens.saturating_add(pending.tokens);
                }
            }
            if redeemed {
                if let Some(r) = st.redemptions.get_mut(&(pending.trader, token)) {
                    r.tokens = r.tokens.saturating_add(pending.tokens);
                }
            }
            (receipt, ready_event)
        });
        let (sold_after, escrow_after) =
            self.with_state(|st| (st.launch(&token).sold(), st.launch(&token).escrow));
        match pending.side {
            Side::Buy => {
                self.emit_or_trap(Event::Bought {
                    token,
                    seq: pending.seq,
                    trader: pending.trader,
                    vara_in: pending.vara_gross,
                    fee: receipt.fee,
                    tokens_out: pending.tokens,
                    sold_after,
                    escrow_after,
                    price_after_e18: receipt.price_after_e18,
                });
            }
            Side::Sell => {
                let deferred = self.pay_seller(token, pending);
                self.emit_or_trap(Event::Sold {
                    token,
                    seq: pending.seq,
                    trader: pending.trader,
                    tokens_in: pending.tokens,
                    fee: receipt.fee,
                    vara_out: pending.vara_net,
                    deferred,
                    sold_after,
                    escrow_after,
                    price_after_e18: receipt.price_after_e18,
                });
            }
        }
        if let Some(event) = ready_event {
            self.emit_or_trap(event);
        }
        receipt
    }

    /// The mint is booked by `handle_reply` (see `State::wvara_in_flight`), so by the time this
    /// continuation resumes it is either booked or was reverted.
    async fn step_wrap(&mut self, launch: &Launch, gas: &GasConfig) -> Result<(), CallError> {
        if launch.wrapped {
            return Ok(());
        }
        if self.with_state(|st| st.wvara_op_pending(&launch.token)) {
            return Err(CallError::Timeout);
        }
        // The mint's value comes out of this launch's escrow. After an unwind that a broken
        // wVARA underpaid, the escrow can hold less than the pool: wrapping the pool then would
        // spend other launches' VARA, and booking it would underflow in `handle_reply`
        // (review 2026-12-04, R-04).
        if self.with_state(|st| st.launch(&launch.token).escrow) < launch.pool_vara {
            return Err(CallError::Arithmetic);
        }
        let track = self.track_wvara(launch.token, WvaraOp::Wrap, launch.pool_vara);
        let Err(err) = wire::wvara_mint(launch.addrs.wvara, launch.pool_vara, gas, track).await else {
            return Ok(());
        };
        // A paused wVARA refuses every mint: an outside event, not this launch's failure, so it
        // must not start the unwind clock and abort the listing (re-check RCD-06). The mint was
        // reverted with its value; the step simply runs again once wVARA resumes.
        if err == CallError::Reply && wire::wvara_is_paused(launch.addrs.wvara, gas).await == Ok(true) {
            return Err(CallError::Retry);
        }
        Err(err)
    }

    fn track_wvara(&self, token: ActorId, op: WvaraOp, amount: u128) -> impl FnOnce(MessageId) {
        let state = Rc::clone(self.state);
        move |id| {
            state.borrow_mut().track_wvara_sent(id, token, op, amount);
        }
    }

    /// Finds the factory's pair for wVARA and the token, or creates it, and pins it: no later
    /// step asks the factory again, so a pair the factory's admin registers afterwards is never
    /// followed (re-check RCA-08 / C-02, plan 4.5). The pair's `AddLiquidity` does not consult the
    /// factory, so the pinned pair keeps working if the factory is re-pointed. Its code is
    /// checked off-chain (the keeper, the frontend): no syscall reads another program's code id.
    async fn step_find_or_create_pair(&mut self, launch: &Launch, gas: &GasConfig) -> Result<(), CallError> {
        let factory = launch.addrs.rivr_factory;
        let wvara = launch.addrs.wvara;
        let mut pair = wire::factory_get_pair(factory, wvara, launch.token, gas).await?;
        self.guard(&launch.token)?;
        if pair.is_zero() {
            // The pair fee is charged to this launch's escrow when it is sent: out of the
            // graduation fee if the token lists, out of the holders' redemption if it is unwound.
            // The operating reserve never fronts it (audit 2026-12-03, P2A-02, M-08). Booked
            // before the await, so a continuation starved after the pair exists cannot drop the
            // charge; a send that never went out, or a rejection (the factory refunds the value),
            // gives it back. A trap after a rejection keeps the charge: the program then holds
            // the fee above its books, never below (P2B-13).
            //
            // It is charged once per launch (re-check RCA-10): after a `CreatePair` whose
            // outcome is unknown (a timeout), the charge stays and a retry reuses it. The retry's
            // value then comes from the operating reserve above the books, never from anyone's
            // escrow, and only while the reserve keeps `min_free_balance`; whichever call the
            // factory refuses refunds its value there, so the books never count it twice.
            let fee = launch.pair_creation_fee;
            let charged_now = self.with_state_mut(|st| {
                let free = st.free_reserve(exec::value_available());
                let floor = st.config.min_free_balance.saturating_add(fee);
                let l = st.launch_mut(&launch.token);
                if l.pair_created_by_us {
                    return if free >= floor { Ok(false) } else { Err(CallError::Arithmetic) };
                }
                if l.escrow < fee {
                    return Err(CallError::Arithmetic);
                }
                l.escrow -= fee;
                l.pair_created_by_us = true;
                st.settle(fee);
                Ok(true)
            })?;
            let created = wire::factory_create_pair(factory, wvara, launch.token, fee, gas).await;
            if let Err(err) = created {
                if charged_now && matches!(err, CallError::Send | CallError::Reply) {
                    self.guard(&launch.token)?;
                    self.with_state_mut(|st| {
                        let l = st.launch_mut(&launch.token);
                        l.pair_created_by_us = false;
                        l.escrow += fee;
                        st.owe(fee);
                    });
                }
                return Err(err);
            }
            pair = wire::factory_get_pair(factory, wvara, launch.token, gas).await?;
            if pair.is_zero() {
                return Err(CallError::Reply);
            }
        }
        let (token0, token1) = wire::pair_get_tokens(pair, gas).await?;
        self.guard(&launch.token)?;
        if !is_pair_of(token0, token1, wvara, launch.token) {
            return Err(CallError::PairMismatch);
        }
        self.with_state_mut(|st| {
            let l = st.launch_mut(&launch.token);
            l.pair = pair;
            l.wvara_is_token0 = token0 == wvara;
        });
        Ok(())
    }

    /// Deposits the pool into the pinned pair, which must be empty, at exactly
    /// `pool_vara / pool_tokens`.
    ///
    /// The pair answers any deposit with an error while another caller's liquidity call is in
    /// flight, and anyone can start one with dust (re-check RCA-01). So a deposit whose outcome
    /// is not a clean success (an error reply, a timeout, an undecodable reply) is not a failure
    /// of the launch: the snapshot stays and the next `Graduate` settles it
    /// (`resolve_add_liquidity`), which either finds the liquidity, finds the pool back and
    /// deposits afresh, or, once the pair has had time to settle, finds that the pair kept it
    /// (`Stuck`). None of that stamps the unwind clock; the listing deadline bounds the delay
    /// (OD-3). The settling runs in the next call rather than in this message: its six more
    /// awaits would put this step above the per-message gas bound, and a message cannot ask how
    /// much gas it has left (`gr_gas_available` is forbidden during gas estimation).
    async fn step_add_liquidity(&mut self, launch: &Launch, me: ActorId, gas: &GasConfig) -> Result<(), CallError> {
        if launch.liquidity_added {
            return Ok(());
        }
        if let Some(before) = launch.pre_add_balances {
            return self.resolve_add_liquidity(launch, me, before, gas).await;
        }
        // Curve tokens are locked until this deposit, so the pair must be empty. If it is not,
        // nothing is deposited at someone else's price: the step fails and the launch can be
        // unwound, which gives every holder the sell-back. The pair is the one pinned at
        // `FindOrCreatePair`; the factory is not asked again (plan 4.5).
        let (r0, r1) = wire::pair_get_reserves(launch.pair, gas).await?;
        if !r0.is_zero() || !r1.is_zero() {
            // While the token is locked only our own deposit can have minted LP to us.
            if !wire::vft_balance_of(launch.pair, me, gas).await?.is_zero() {
                self.guard(&launch.token)?;
                self.mark_liquidity_added(launch);
                return Ok(());
            }
            return Err(CallError::PoolNotEmpty);
        }
        let amount_w = U256::from(launch.pool_vara);
        let amount_t = launch.pool_tokens;
        // The pair pulls `pool_vara` out of the wVARA balance every wrapped launch shares. If
        // that balance is below what the books say the program must hold (an outside event: no
        // operation of the launchpad can cause it under pessimistic books), depositing could
        // spend another launch's wVARA (C-01, M-02).
        let churn_before = self.with_state(|st| st.wvara_churn);
        let held_w = wire::vft_balance_of(launch.addrs.wvara, me, gas).await?;
        if self.with_state(|st| st.wvara_short(WvaraReading { held: held_w, churn_before })) {
            return Err(CallError::WvaraShortfall);
        }
        // A resolved earlier attempt withdrew the allowances; approve the exact deposit.
        wire::vft_approve(launch.token, launch.pair, amount_t, gas).await?;
        wire::vft_approve(launch.addrs.wvara, launch.pair, amount_w, gas).await?;
        let held = wire::vft_balance_of(launch.token, me, gas).await?;
        // A pair that failed mid-deposit can keep the pool's tokens and give the wVARA back.
        // Depositing again would only fail; this is a real failure, so after the timeout the
        // launch can be unwound (audit 2026-12-03, H-02).
        if held < amount_t {
            return Err(CallError::TokenShortfall);
        }
        let lp = wire::vft_balance_of(launch.pair, me, gas).await?;
        self.guard(&launch.token)?;
        self.begin_deposit(launch, (held, lp));
        let (amount0, amount1) = if launch.wvara_is_token0 { (amount_w, amount_t) } else { (amount_t, amount_w) };
        // An empty pool takes exactly what is offered, so the minimums are the amounts.
        let (min0, min1) = (amount0, amount1);
        let deadline_ms = exec::block_timestamp().saturating_add(10 * 60 * 1000);
        let sent = wire::pair_add_liquidity(launch.pair, amount0, amount1, min0, min1, deadline_ms, gas).await;
        // Not sent at all: nothing can land, so there is nothing for a resume to resolve. A
        // starved message must not leave a snapshot that turns the next funded attempt into a
        // failure (audit 2026-12-03, H-01 / V1-02).
        if sent == Err(CallError::Send) {
            self.end_deposit(launch, false);
            return Err(CallError::Send);
        }
        self.guard(&launch.token)?;
        match sent {
            Ok(()) => {
                self.end_deposit(launch, true);
                Ok(())
            }
            // Sent without its reply deposit: caller-side, and the snapshot stays for the next
            // call to settle.
            Err(CallError::Unwaited) => Err(CallError::Unwaited),
            // An error reply does not prove the pair gave back what it pulled: a pair handler
            // that timed out mid-deposit replies with an error and keeps it (audit 2026-12-03,
            // H-02), and an error is what a third party's dust call earns us (RCA-01). Like a
            // timeout, it is settled by the next call, which first withdraws the pair's
            // allowances and then reads the balances. Not a failure.
            Err(_) => Err(CallError::Retry),
        }
    }

    /// Settles a deposit whose outcome was not a clean success. First withdraws the pair's
    /// allowances, so a deposit still queued can no longer land; then a higher LP balance than
    /// before the send means it did land. Otherwise it decides from the launchpad's wVARA, read
    /// against the pessimistic books (plan 4.3 point 5):
    /// - `ceiling < pool`: the pool is certainly not back. Once the pair has had the launch's
    ///   `pair_settle_blocks` to refund or mint, the pair kept it: `Stuck`.
    /// - `floor >= pool` above every other launch's written-off pool: the pool is back whatever
    ///   the pair holds (G3 N-2); the books take it again and the next call deposits afresh
    ///   (`Retry`).
    /// - `floor >= pool` only counting written-off pools, and the pair holds no stray deposit of
    ///   the pool's size: the pool is back too.
    /// - Anything else is not known yet (other launches' wVARA in motion): `Retry`, keeping the
    ///   snapshot; after the settle wait, a stray of the pool's size in the pair means `Stuck`.
    async fn resolve_add_liquidity(
        &mut self,
        launch: &Launch,
        me: ActorId,
        (_held_before, lp_before): (U256, U256),
        gas: &GasConfig,
    ) -> Result<(), CallError> {
        wire::vft_approve(launch.token, launch.pair, U256::zero(), gas).await?;
        wire::vft_approve(launch.addrs.wvara, launch.pair, U256::zero(), gas).await?;
        let lp = wire::vft_balance_of(launch.pair, me, gas).await?;
        // LP alone decides whether it landed: while the token is locked only our deposit can
        // mint LP to us, whereas the token balance can be raised by anyone donating to us.
        if lp > lp_before {
            self.guard(&launch.token)?;
            self.end_deposit(launch, true);
            return Ok(());
        }
        let pool = launch.pool_vara;
        let churn_before = self.with_state(|st| st.wvara_churn);
        let held_w = wire::vft_balance_of(launch.addrs.wvara, me, gas).await?;
        self.guard(&launch.token)?;
        let reading = WvaraReading { held: held_w, churn_before };
        let (floor, ceiling, others_written_off) = self.with_state(|st| {
            let ceiling = held_w
                .saturating_add(U256::from(st.wvara_slack(churn_before)))
                .saturating_sub(U256::from(st.wvara_expected));
            (st.wvara_surplus_floor(reading, pool), ceiling, st.written_off_total)
        });
        // The launch's own settle wait, frozen at its creation (G3 N-6).
        let settled = exec::block_height() >= launch.deposit_sent_at.saturating_add(launch.pair_settle_blocks);
        let not_back = ceiling < U256::from(pool);
        if not_back {
            if !settled {
                // The pair may still be refunding or minting: look again later.
                return Err(CallError::Retry);
            }
            let in_pair = wire::vft_balance_of(launch.addrs.wvara, launch.pair, gas).await?;
            self.guard(&launch.token)?;
            return self.mark_pool_stuck(launch, in_pair);
        }
        // The launchpad's own wVARA shows the pool back, above every written-off pool RivrDEX
        // could have returned for another launch: whatever the pair holds, the pool is ours
        // again. A third party's wVARA sent to the pair cannot make a returned pool look kept
        // (G3 N-2).
        if floor.saturating_sub(others_written_off) >= pool {
            self.end_deposit(launch, false);
            return Err(CallError::Retry);
        }
        // Per-pair evidence: wVARA above the pair's reserve is a deposit it pulled and did not
        // mint for. One of the pool's size means the pool may still be there, and the surplus
        // we see may be someone else's (a donation, another launch's returned pool). Query
        // `Pair.Lock()` alongside the balance read (BTA-04): another user's in-flight deposit
        // holds `Busy(AddLiqRefund { user != me, .. })` until the pair refunds it, and must
        // return `Retry` rather than writing off our healthy launch.
        let in_pair = wire::vft_balance_of(launch.addrs.wvara, launch.pair, gas).await?;
        let (r0, r1) = wire::pair_get_reserves(launch.pair, gas).await?;
        let pair_lock = wire::pair_lock(launch.pair, me, gas).await?;
        self.guard(&launch.token)?;
        let reserve_w = if launch.wvara_is_token0 { r0 } else { r1 };
        let stray_in_pair = in_pair.saturating_sub(reserve_w) >= U256::from(pool);
        if !stray_in_pair && floor >= pool {
            // The deposit never landed and the pool is ours again: the next call deposits
            // afresh. That is not a failure, so a snapshot left by someone else's message cannot
            // be turned into one (H-01).
            self.end_deposit(launch, false);
            return Err(CallError::Retry);
        }
        // Write off only if `Pair.Lock()` is `Busy`/`Paused` naming the launchpad, or `Free` with
        // a pool-size stray after the settle wait. A lock naming another user must retry (BTA-04).
        if stray_in_pair && settled && pair_lock != wire::PairLock::HeldForOther {
            return self.mark_pool_stuck(launch, in_pair);
        }
        Err(CallError::Retry)
    }

    /// The pair kept the pool's wVARA (H-02). The pool stays off the books, written off for
    /// `Reclaim`, so other launches can still list and unwind, and the launch becomes `Stuck`.
    /// `in_pair` is the pair's wVARA now: `Reclaim` books at most what it drops by (G3 N-3).
    fn mark_pool_stuck(&mut self, launch: &Launch, in_pair: U256) -> Result<(), CallError> {
        self.with_state_mut(|st| {
            st.unpend_wvara(launch.pool_vara);
            st.written_off_total = st.written_off_total.saturating_add(launch.pool_vara);
            let l = st.launch_mut(&launch.token);
            l.pre_add_balances = None;
            l.wrapped = false;
            l.pool_written_off = launch.pool_vara;
            l.pair_wvara_at_write_off = Some(in_pair);
        });
        Err(CallError::PoolStuck)
    }

    /// Records a deposit about to be sent: the snapshot for a resume, and the pool moved from
    /// the books into the wVARA in motion at once (pessimistic booking, plan 4.3 point 1).
    fn begin_deposit(&mut self, launch: &Launch, balances: (U256, U256)) {
        self.with_state_mut(|st| {
            st.debit_wvara(launch.pool_vara);
            st.pend_wvara(launch.pool_vara);
            let l = st.launch_mut(&launch.token);
            l.pre_add_balances = Some(balances);
            l.deposit_sent_at = exec::block_height();
        });
    }

    /// Settles the outstanding deposit: it landed, or nothing left and the pool is ours again.
    fn end_deposit(&mut self, launch: &Launch, landed: bool) {
        self.with_state_mut(|st| {
            st.unpend_wvara(launch.pool_vara);
            if !landed {
                st.credit_wvara(launch.pool_vara);
            }
            let l = st.launch_mut(&launch.token);
            l.pre_add_balances = None;
            l.liquidity_added |= landed;
        });
    }

    /// Liquidity found in the pair with no deposit outstanding: the pool left our balance.
    fn mark_liquidity_added(&mut self, launch: &Launch) {
        self.with_state_mut(|st| {
            st.debit_wvara(launch.pool_vara);
            let l = st.launch_mut(&launch.token);
            l.liquidity_added = true;
            l.pre_add_balances = None;
        });
    }

    /// Sends our LP to RivrDEX's dead address. If the transfer fails or its outcome is unknown,
    /// the burn is deferred instead of blocking the listing: the pair pauses its LP token while
    /// any liquidity call is in flight, anyone's, so a third party can time a dust call to make
    /// the transfer fail (re-check RCA-05), and RivrDEX's admin can pause it too. The LP stays in
    /// the launchpad, which has no way to move it anywhere but the dead address, and anyone may
    /// finish the burn with `BurnDeferredLp` (audit 2026-12-03, P3-04; owners' decision
    /// 2026-12-04). `burn_lp` records an LP that left anyway (`lp == 0`). Only a caller-side
    /// outcome (too little gas, a lost lock) is not deferred: the next call simply runs it.
    async fn step_burn_lp(&mut self, launch: &Launch, me: ActorId, gas: &GasConfig) -> Result<(), CallError> {
        let Err(err) = self.burn_lp(launch, me, gas).await else {
            return Ok(());
        };
        if err.is_caller_side() {
            return Err(err);
        }
        self.guard(&launch.token)?;
        self.with_state_mut(|st| st.launch_mut(&launch.token).lp_burn_deferred = true);
        self.emit(Event::LpBurnDeferred { token: launch.token, pair: launch.pair });
        Ok(())
    }

    async fn burn_lp(&mut self, launch: &Launch, me: ActorId, gas: &GasConfig) -> Result<(), CallError> {
        let lp = wire::vft_balance_of(launch.pair, me, gas).await?;
        if lp.is_zero() {
            // Liquidity was verified in the previous step, so no LP means it already went out.
            // If the transfer's reply was lost, record what reached the dead address: the pair
            // was empty before our deposit and nobody else can add liquidity while the token is
            // locked, so it holds our LP and the pair's locked minimum liquidity (P2B-11).
            if launch.lp_burned.is_zero() {
                let dead = wire::vft_balance_of(launch.pair, launch.addrs.lp_dead, gas).await?;
                self.guard(&launch.token)?;
                let ours = dead.saturating_sub(U256::from(RIVR_MINIMUM_LIQUIDITY));
                self.with_state_mut(|st| st.launch_mut(&launch.token).lp_burned = ours);
            }
            return Ok(());
        }
        // The pair's LP token is its own "Vft" service; LP_DEAD is RivrDEX's burn address.
        let moved = wire::vft_transfer(launch.pair, launch.addrs.lp_dead, lp, gas).await?;
        if !moved {
            return Err(CallError::Reply);
        }
        // Like every write after an await (R-06). If the lock was lost, the next call finds no
        // LP left and records what reached the dead address, above.
        self.guard(&launch.token)?;
        self.with_state_mut(|st| st.launch_mut(&launch.token).lp_burned += lp);
        Ok(())
    }

    /// Opens transfers once the liquidity is in and its LP is burned. Skipped when already open,
    /// so a resume never repeats it.
    async fn step_unlock(&mut self, launch: &Launch, gas: &GasConfig) -> Result<(), CallError> {
        if !wire::vft_transfers_locked(launch.token, gas).await? {
            return Ok(());
        }
        wire::vft_unlock_transfers(launch.token, gas).await
    }

    /// Revokes one of our own VFT roles, skipping the call when it is already gone (so a resume
    /// after RevokeAdmin never hits "Not admin").
    async fn step_revoke(
        &mut self,
        launch: &Launch,
        me: ActorId,
        holders_query: &str,
        revoke_method: &str,
        gas: &GasConfig,
    ) -> Result<(), CallError> {
        let holders = wire::vft_role_holders(launch.token, holders_query, gas).await?;
        if !holders.contains(&me) {
            return Ok(());
        }
        wire::vft_revoke_role(launch.token, revoke_method, me, gas).await
    }

    async fn step_settle(&mut self, launch: &Launch, me: ActorId, gas: &GasConfig) -> Result<(), CallError> {
        let admins = wire::vft_role_holders(launch.token, "Admins", gas).await?;
        let minters = wire::vft_role_holders(launch.token, "Minters", gas).await?;
        let burners = wire::vft_role_holders(launch.token, "Burners", gas).await?;
        let renounced = admins.is_empty() && minters.is_empty() && burners.is_empty();
        // Settle never touches wVARA. The balance is shared by every wrapped launch and other
        // launches' mints, burns and deposits interleave with this message's awaits, so a
        // "surplus" measured here can belong to another launch (audit 2026-12-03, C-01). wVARA
        // donated to the launchpad simply stays there.
        // Curve tokens left in the launchpad (donations, an uncommitted trade) are burned to
        // RivrDEX's dead address so nothing is stranded in the launchpad.
        let tokens_left = wire::vft_balance_of(launch.token, me, gas).await?;
        if !tokens_left.is_zero() {
            let moved = wire::vft_transfer(launch.token, launch.addrs.lp_dead, tokens_left, gas).await?;
            if !moved {
                return Err(CallError::Reply);
            }
        }
        self.guard(&launch.token)?;
        self.with_state_mut(|st| {
            let l = st.launch_mut(&launch.token);
            l.roles_renounced = renounced;
            // The pair fee already left the escrow when the pair was created. What is left of the
            // graduation fee is split between the creator and the treasury.
            let to_creator = l.escrow * l.graduation_creator_share_bps as u128 / curve::BPS;
            l.creator_fees += to_creator;
            l.protocol_fees += l.escrow - to_creator;
            l.escrow = 0;
        });
        Ok(())
    }

    /// Pulls the pool VARA back out of wVARA; `handle_reply` books the burn. Never called for a
    /// `Stuck` launch: its pool is off the books, and `Reclaim` books whatever comes back.
    async fn unwind_wrapped(&mut self, launch: &Launch, gas: &GasConfig) -> Result<(), CallError> {
        if self.with_state(|st| st.wvara_op_pending(&launch.token)) {
            return Err(CallError::Timeout);
        }
        if !self.with_state(|st| st.launch(&launch.token).wrapped) {
            return Ok(());
        }
        // The wVARA balance is shared by every wrapped launch. If it is below what the books say
        // the program must hold (an outside event), this launch's wVARA may be gone, and burning
        // would spend another launch's.
        let churn_before = self.with_state(|st| st.wvara_churn);
        let held = wire::vft_balance_of(launch.addrs.wvara, exec::program_id(), gas).await?;
        // A continuation that got this balance still holds its lock (see `lock_deadline`); the
        // check keeps that true if an await is ever added here without updating the budget, as
        // a burn sent by a message that lost its lock could burn the pool twice (R-01).
        self.guard(&launch.token)?;
        if self.with_state(|st| st.wvara_short(WvaraReading { held, churn_before })) {
            return Err(CallError::WvaraShortfall);
        }
        let track = self.track_wvara(launch.token, WvaraOp::Unwrap, launch.pool_vara);
        wire::wvara_burn(launch.addrs.wvara, U256::from(launch.pool_vara), gas, track).await
    }

    /// `Reclaim`'s work: the evidence, then the burn of what can be attributed. `Retry` means
    /// nothing can be booked yet.
    async fn reclaim_pool(&mut self, launch: &Launch, gas: &GasConfig) -> Result<u128, CallError> {
        let wvara = launch.addrs.wvara;
        // Two kinds of evidence, each enough on its own; never more than the launchpad's wVARA
        // above its books (`wvara_surplus_floor`) nor more than is written off.
        // - wVARA that left the pinned pair: the pair's balance dropped since the write-off by
        //   more than was booked already. Another launch's pool returned to the launchpad, or
        //   one returned only in part, is not counted here (G3 N-3). Where the pair's wVARA
        //   went the launchpad cannot see: RivrDEX's admin can send it elsewhere and return
        //   another launch's pool, which this then books (disclosed, OD-4 (b)).
        // - The surplus above every other launch's written-off pool: even if each came back in
        //   full, that much is not theirs, so it is this pool (or a donation). A pool that came
        //   back while a third party's wVARA stays in the pair is booked this way once no other
        //   pool is written off (G5-A2).
        let in_pair = wire::vft_balance_of(wvara, launch.pair, gas).await?;
        let booked = launch.pool_vara.saturating_sub(launch.pool_written_off);
        let left_pair = launch
            .pair_wvara_at_write_off
            .unwrap_or_default()
            .saturating_sub(in_pair)
            .saturating_sub(U256::from(booked));
        let left_pair = if left_pair > U256::from(u128::MAX) { u128::MAX } else { left_pair.low_u128() };
        let churn_before = self.with_state(|st| st.wvara_churn);
        let held = wire::vft_balance_of(wvara, exec::program_id(), gas).await?;
        self.guard(&launch.token)?;
        let reading = WvaraReading { held, churn_before };
        let (short, amount) = self.with_state(|st| {
            let owed = st.launch(&launch.token).pool_written_off;
            let floor = st.wvara_surplus_floor(reading, 0);
            let others = st.written_off_total.saturating_sub(owed);
            let attributable = left_pair.max(floor.saturating_sub(others));
            (st.wvara_short(reading), floor.min(owed).min(attributable))
        });
        if short {
            return Err(CallError::WvaraShortfall);
        }
        if amount == 0 {
            return Err(CallError::Retry);
        }
        let track = self.track_wvara(launch.token, WvaraOp::Reclaim, amount);
        wire::wvara_burn(wvara, U256::from(amount), gas, track).await?;
        Ok(amount)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{PendingTrade, Side};

    fn zeroed<T: Decode>() -> T {
        T::decode(&mut &[0u8; 4096][..]).unwrap()
    }

    fn trade(seq: u64) -> PendingTrade {
        let mut t: PendingTrade = zeroed();
        t.side = Side::Buy;
        t.seq = seq;
        t
    }

    /// P2A-11: the trap hook and the timeout path marked "whatever trade" stuck, and a late
    /// continuation committed or reverted it. They now act only on their own trade.
    #[test]
    fn p2a11_a_stale_trade_never_touches_a_newer_one() {
        let token = ActorId::from(7u64);
        let mut st = State::new(zeroed(), ActorId::zero());
        let mut launch: Launch = zeroed();
        launch.token = token;
        launch.busy = Some(trade(2));
        st.launches.insert(token, launch);
        mark_stuck(&mut st, token, 1);
        assert!(!st.launch(&token).busy.as_ref().unwrap().stuck, "trade 1 cannot mark trade 2");
        assert!(!holds_trade(&st, &token, 1));
        assert!(holds_trade(&st, &token, 2));
        mark_stuck(&mut st, token, 2);
        assert!(st.launch(&token).busy.as_ref().unwrap().stuck);
    }
}
