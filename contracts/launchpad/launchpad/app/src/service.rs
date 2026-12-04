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
        Side::Buy => st.settle(escrow_delta),
        Side::Sell => st.owe(escrow_delta),
    }
}

/// Validates a buy without touching state. Callers before an await turn `Err` into a panic
/// (so attached value returns); callers after an await refund explicitly.
fn check_buy(st: &State, token: &ActorId, gross: u128, min_tokens_out: U256) -> Result<BuyPlan, &'static str> {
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
    Ok(plan)
}

/// After an attempt that changed nothing: a launch that had failed before keeps its failure (and
/// its unwind clock), any other goes on graduating.
fn restore_state_after_no_progress(launch: &mut Launch) {
    launch.state = if launch.failed_since.is_some() { LaunchState::Failed } else { LaunchState::Graduating };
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

/// Look-alike skeleton shared by names and symbols: ASCII case folded, everything but letters
/// and digits dropped, and the usual look-alike glyphs mapped together (0/o, 1/l/i, 3/e, 4/a,
/// 5/s, 7/t, 8/b, rn/m, vv/w), so `Pepe Coin.`, `PEPE-COIN`, `D0GECOIN` and `IIIuminati` meet the original.
fn skeleton(s: &str) -> String {
    let folded: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| match c.to_ascii_lowercase() {
            '0' => 'o',
            '1' | 'i' => 'l',
            '3' => 'e',
            '4' => 'a',
            '5' => 's',
            '7' => 't',
            '8' => 'b',
            c => c,
        })
        .collect();
    folded.replace("rn", "m").replace("vv", "w")
}

/// Words that do not make a name different: `Pepe`, `Pepe Official`, `The Real Pepe` and
/// `Pepe Token` are one name.
const FILLER_WORDS: [&str; 6] = ["official", "real", "the", "token", "coin", "original"];

/// Names and symbols nobody may launch, compared by skeleton: tickers and short names of the
/// platform, the chain, wrapped VARA, the DEX and the best-known assets ...
const RESERVED_EXACT: [&str; 10] = ["vara", "wvara", "gear", "rivr", "usdt", "usdc", "btc", "eth", "dot", "tkn"];
/// ... and brand names that may not appear anywhere in a name or symbol.
const RESERVED_ANYWHERE: [&str; 10] = [
    "tokenator", "varanetwork", "wrappedvara", "gearprotocol", "rivrdex", "tether", "usdcoin", "bitcoin",
    "ethereum", "polkadot",
];

/// Uniqueness key of a launch name (audit 2026-12-03, M-07, P2C-07, P5-08).
fn name_key(name: &str) -> String {
    let words: Vec<&str> = name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty() && !FILLER_WORDS.iter().any(|f| skeleton(f) == skeleton(w)))
        .collect();
    let mut key = skeleton(&words.concat());
    // Filler glued on as a suffix (`PepeCoin`, `PepeOfficial`) goes too, as long as a real
    // name of three or more characters is left.
    while let Some(f) = FILLER_WORDS.iter().map(|f| skeleton(f)).find(|f| key.ends_with(f.as_str()) && key.len() >= f.len() + 3) {
        key.truncate(key.len() - f.len());
    }
    // A name made only of filler words is its own key.
    if key.is_empty() { skeleton(name) } else { key }
}

/// Uniqueness key of a symbol.
fn symbol_key(symbol: &str) -> String {
    skeleton(symbol)
}

fn is_reserved(key: &str) -> bool {
    RESERVED_EXACT.iter().any(|r| skeleton(r) == key) || RESERVED_ANYWHERE.iter().any(|r| key.contains(skeleton(r).as_str()))
}

/// A name: 1-64 bytes of Latin letters, digits, spaces and `. , ' & ! ? -`, starting with a
/// letter or digit. No markup, no spreadsheet formula, no look-alike Unicode.
fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || " .,'&!?-".contains(c))
}

/// A symbol: 1-16 Latin letters or digits.
fn symbol_ok(symbol: &str) -> bool {
    !symbol.is_empty() && symbol.len() <= 16 && symbol.chars().all(|c| c.is_ascii_alphanumeric())
}

/// A link: `https://` and a plain host name (no user part, so `https://tokenator.club@evil` is
/// refused), then printable ASCII without quotes, angle brackets, backslashes or backticks. An
/// image may also be `ipfs://<cid>` (audit 2026-12-03, P2C-11).
fn check_link(link: &str, image: bool) -> Result<(), &'static str> {
    if link.len() > 256 {
        return Err("LinkTooLong");
    }
    let markup = |c: char| !c.is_ascii_graphic() || "\"'<>\\`".contains(c);
    if link.chars().any(markup) {
        return Err("BadLink");
    }
    if image {
        if let Some(cid) = link.strip_prefix("ipfs://") {
            let ok = (32..=128).contains(&cid.len()) && cid.chars().all(|c| c.is_ascii_alphanumeric());
            return if ok { Ok(()) } else { Err("BadLink") };
        }
    }
    let rest = link.strip_prefix("https://").ok_or("BadLink")?;
    let host = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    let label_ok = |l: &str| !l.is_empty() && !l.starts_with('-') && !l.ends_with('-');
    let host_ok = host.contains('.')
        && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        && host.split('.').all(label_ok);
    if host_ok { Ok(()) } else { Err("BadLink") }
}

/// A description: at most 500 characters and 20 lines. Line breaks are allowed; control,
/// format, invisible, bidi, tag and blank characters are not, and combining marks may not
/// stack (audit 2026-12-03, P2C-12).
fn description_ok(text: &str) -> bool {
    let banned = |c: char| {
        (c.is_control() && c != '\n')
            || matches!(
                c,
                '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}'
                    | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
                    | '\u{2060}'..='\u{206F}' | '\u{2800}' | '\u{3164}' | '\u{FE00}'..='\u{FE0F}'
                    | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF0}'..='\u{FFFB}' | '\u{E0000}'..='\u{E0FFF}'
            )
    };
    let combining = |c: char| {
        matches!(c, '\u{0300}'..='\u{036F}' | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}' | '\u{FE20}'..='\u{FE2F}')
    };
    let mut stacked = 0;
    for c in text.chars() {
        if banned(c) {
            return false;
        }
        stacked = if combining(c) { stacked + 1 } else { 0 };
        if stacked > 2 {
            return false;
        }
    }
    text.chars().count() <= 500 && text.lines().count() <= 20
}

fn fail_reason(err: &CallError) -> String {
    String::from(err.describe())
}

/// Callee gas limits of every message a graduation step may send, worst case.
fn step_calls(step: GradStep, g: &GasConfig) -> Vec<u64> {
    let t = g.gas_for_token_ops;
    match step {
        GradStep::WrapVara => vec![t],
        GradStep::FindOrCreatePair => vec![t, g.gas_for_create_pair, t, t],
        GradStep::ApproveToken | GradStep::ApproveWvara => vec![t],
        GradStep::AddLiquidity => vec![t, t, t, t, t, t, t, t, t, g.gas_for_add_liquidity],
        GradStep::BurnLp
        | GradStep::UnlockTransfers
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

/// Launches one program will hold. Each costs about 1.4 KB of the 32 MiB a Gear program may
/// use (state, map overhead, name and order entries); past the memory limit every allocating
/// message would trap, sells and claims included. The cap keeps well clear of that; later
/// launches go to a successor launchpad. Growing the tables also costs gas at each doubling
/// (about 302 Ggas at launch #7 169); `launch` pays it before its spawn await (P2C-09, P2C-19).
pub const MAX_LAUNCHES: usize = 10_000;
pub const MAX_PAGE: u32 = 100;
/// Blocks in a day at 3 s blocks; the window of `Config::max_launches_per_day`.
pub const DAY_BLOCKS: u32 = 28_800;

/// Most gas one message may carry on Vara (the per-block limit).
pub const MAX_MESSAGE_GAS: u64 = 750_000_000_000;
/// Lowest accepted gas budgets (audit 2026-12-03, H-03 and M-03). With less, every sell, buy,
/// graduation step and unwind would fail at once, so not even the admin may set less. Measured
/// in gtest 1.10 against the RivrDEX, wVARA and token programs this repository tests with
/// (`docs/audit-2026-12-03-fixes.md`): a token operation needs 3 Ggas, a token constructor less
/// than 5 Ggas, `handle_reply` 2 Ggas to book a wVARA mint or re-credit a bounced payout. The
/// floors keep at least twice that. The two RivrDEX calls are bounded by what the factory and the
/// pair themselves demand (200 Ggas to spawn a pair and a 100 Ggas `gas_for_full_tx` in the
/// shipped factory config; measured 220 and 120 Ggas): re-check them against the factory a
/// deployment uses.
/// LP a RivrDEX pair mints to the dead address on its first deposit (Uniswap V2's
/// `MINIMUM_LIQUIDITY`).
pub const RIVR_MINIMUM_LIQUIDITY: u32 = 1_000;
/// Smallest raise target a config may set: 100 VARA (P2A-08).
pub const MIN_RAISE_VARA: u128 = 100_000_000_000_000;
/// Highest trade fee (3 %) and graduation fee (25 % of the raise) a config may set (M-06).
pub const MAX_FEE_BPS: u16 = 300;
pub const MAX_GRADUATION_FEE_BPS: u16 = 2_500;
pub const MIN_GAS_FOR_TOKEN_OPS: u64 = 10_000_000_000;
pub const MIN_GAS_FOR_VFT_INIT: u64 = 10_000_000_000;
pub const MIN_REPLY_DEPOSIT: u64 = 10_000_000_000;
pub const MIN_GAS_FOR_CREATE_PAIR: u64 = 240_000_000_000;
pub const MIN_GAS_FOR_ADD_LIQUIDITY: u64 = 140_000_000_000;
pub const REPLY_TIMEOUT_BLOCKS: core::ops::RangeInclusive<u32> = 10..=1_000;
/// Gives the keeper time to retry a forced failure before anyone may unwind (about 30 minutes
/// to 30 days at 3 s blocks).
pub const GRADUATION_TIMEOUT_BLOCKS: core::ops::RangeInclusive<u32> = 600..=864_000;
/// Blocks a resume waits, after sending `AddLiquidity`, before it treats wVARA that left the
/// launchpad without minting liquidity as kept by the pair: the pair's own handler makes up to
/// three awaited calls, each bounded by its reply timeout (RivrDEX ships 100 blocks; this
/// allows 1 000).
pub const PAIR_SETTLE_BLOCKS: u32 = 3 * 1_001 + wire::LOCK_MARGIN_BLOCKS;

/// Steps that move or read the shared wVARA balance and so take the program-wide wVARA lock.
fn uses_wvara(step: GradStep) -> bool {
    matches!(step, GradStep::WrapVara | GradStep::AddLiquidity)
}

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
/// Fees, supplies and the raise are frozen per launch at creation, and so is the graduation
/// timeout. Gas stays global on purpose: if runtime costs rise, live launches must be fixable,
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
    check(c.min_trade_vara > 0, "min trade");
    check(c.graduation_creator_share_bps as u128 <= curve::BPS, "creator share");
    check(c.max_launches_per_day > 0 && c.max_launches_per_day <= MAX_LAUNCHES as u32, "launches per day");
    // A raise of a few planck makes `v0` zero and hands the whole curve to the first buyer, and
    // a zero pair fee lets that pass the other checks (audit 2026-12-03, P2A-08).
    check(c.raise_target_vara >= MIN_RAISE_VARA, "raise target below the minimum");
    check(c.pair_creation_fee_vara > 0, "pair fee");
    check(GRADUATION_TIMEOUT_BLOCKS.contains(&c.graduation_timeout_blocks), "graduation timeout");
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
    let ok = net.checked_sub(c.graduation_fee_vara).is_some_and(|pool_vara| {
        curve::derive_params(
            U256::from(net),
            U256::from(pool_vara),
            c.curve_supply,
            c.total_supply - c.curve_supply,
        )
        .is_some()
    });
    check(ok, "curve");
}

/// First block at which a message making `calls` awaited calls can no longer be running: each
/// await resolves (reply or timeout) within `reply_timeout` blocks.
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
    // ------------------------------------------------------------------ launch

    /// Spawns a new VFT with the launchpad as its only admin, minter and burner and opens its
    /// curve. Any attached value is the creator's first buy (the voucher only covers gas).
    #[export]
    pub async fn launch(
        &mut self,
        meta: TokenMeta,
        terms_hash: [u8; 32],
        first_buy_min_tokens_out: U256,
    ) -> Result<ActorId, LaunchpadError> {
        let creator = msg::source();
        let value = msg::value();
        let (payload, gas, config, name_key, symbol_key) = self.with_state_mut(|st| {
            // Names, symbols, links and the description are shown on every token page and stored
            // by the indexer: only plain text, unique up to look-alikes (M-07, P2C-07, P2C-11/12).
            if !name_ok(&meta.name) {
                panic!("BadName")
            }
            if !symbol_ok(&meta.symbol) {
                panic!("BadSymbol")
            }
            let name_key = name_key(&meta.name);
            let symbol_key = symbol_key(&meta.symbol);
            if is_reserved(&name_key) || is_reserved(&symbol_key) {
                panic!("ReservedName")
            }
            let links = [&meta.website, &meta.telegram, &meta.twitter, &meta.discord, &meta.tokenomics];
            if let Err(reason) = check_link(&meta.image, true)
                .and_then(|()| links.iter().flat_map(|l| l.as_deref()).try_for_each(|l| check_link(l, false)))
            {
                panic!("{reason}")
            }
            if !description_ok(&meta.description) {
                panic!("BadDescription")
            }
            if st.names.contains(&name_key) {
                panic!("NameTaken")
            }
            if st.symbols.contains(&symbol_key) {
                panic!("SymbolTaken")
            }
            if st.launch_order.len() >= MAX_LAUNCHES {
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
            if st.recent_launches.len() >= st.config.max_launches_per_day as usize {
                panic!("DailyLaunchLimit")
            }
            st.recent_launches.push_back(now);
            st.last_launch_by_creator.insert(creator, now);
            if value != 0 {
                if st.paused_buys {
                    panic!("BuysPaused")
                }
                if value < st.config.min_trade_vara {
                    panic!("BelowMinTrade")
                }
            }
            let free = exec::value_available()
                .saturating_sub(value)
                .saturating_sub(st.total_liabilities);
            if free < st.config.min_free_balance {
                panic!("LowReserve")
            }
            if value != 0 {
                // The curve of a fresh launch is fully determined by config, so the first buy can
                // be quoted before the spawn await; a later mismatch is refunded, never trapped.
                let (params, _, _) = curve_params_for(&st.config);
                let split = curve::split_fee(value, st.config.fee_bps, st.config.creator_fee_bps);
                let out = curve::buy_tokens_out(params.v0, params.t0, U256::from(split.net));
                if out < first_buy_min_tokens_out || out.is_zero() {
                    panic!("Slippage")
                }
            }
            st.names.insert(name_key.clone());
            st.symbols.insert(symbol_key.clone());
            // Grow the launch tables now, in the part of the message that is paid before the
            // spawn: an insert after the await that has to rehash could starve a normal launch
            // after its token was spawned (audit 2026-12-03, P2C-09).
            st.launches.reserve(1);
            st.launch_order.reserve(1);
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
                name_key,
                symbol_key,
            )
        });

        // A trap after the spawn await (before the launch is recorded) frees the name and makes
        // the creator's VARA claimable again. The cooldown stays: the spawn may have happened
        // and cost the reserve its existential deposit, so starving it must not be repeatable.
        let (hook_name, hook_symbol, hook_creator) = (name_key.clone(), symbol_key.clone(), creator);
        self.on_trap(move |st| {
            st.names.remove(&hook_name);
            st.symbols.remove(&hook_symbol);
            if value > 0 {
                st.credit_payout(ActorId::zero(), hook_creator, value);
            }
        });
        // Same rule as `wire::call`: only a failure before the spawn is queued may refund.
        let spawned: Result<ActorId, String> = match ProgramGenerator::create_program_bytes_with_gas_for_reply(
            config.vft_code_id,
            payload,
            gas.gas_for_vft_init,
            0,
            0,
        ) {
            Err(e) => {
                // Nothing was sent (typically too little gas), so the day's slot is given back:
                // otherwise cheap failing calls could use up the daily limit.
                self.with_state_mut(|st| {
                    st.recent_launches.pop_back();
                });
                Err(format!("{e:?}"))
            }
            Ok(future) => {
                if gas.gas_for_reply_deposit != 0 {
                    exec::reply_deposit(future.waiting_reply_to, gas.gas_for_reply_deposit)
                        .unwrap_or_else(|_| panic!("ReplyDepositFailed"));
                }
                future
                    .up_to(Some(gas.reply_timeout))
                    .unwrap_or_else(|_| panic!("ReplyWaitFailed"))
                    .await
                    .map(|(token, _)| token)
                    .map_err(|e| format!("{e:?}"))
            }
        };
        let token = match spawned {
            Ok(token) => token,
            Err(reason) => {
                self.with_state_mut(|st| {
                    st.names.remove(&name_key);
                    st.symbols.remove(&symbol_key);
                    st.last_launch_by_creator.remove(&creator);
                });
                self.pay(ActorId::zero(), creator, value);
                return Err(LaunchpadError::SpawnFailed(reason));
            }
        };

        let (params, pool_vara_target, pool_tokens) = curve_params_for(&config);
        self.with_state_mut(|st| {
            let launch = Launch {
                token,
                creator,
                name: meta.name.clone(),
                symbol: meta.symbol.clone(),
                state: LaunchState::Trading,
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
                protocol_fees: 0,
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
                created_at: exec::block_height(),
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
            };
            st.launches.insert(token, launch);
            st.launch_order.push(token);
        });
        self.emit_event(Event::Launched {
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
        })
        .expect("event");

        if value > 0 {
            // The first buy runs through the same path as any other buy. Nothing may panic
            // after the spawn await, so a failed check or transfer refunds the creator and
            // leaves the launch open.
            match self.with_state(|st| check_buy(st, &token, value, first_buy_min_tokens_out)) {
                Ok(plan) => {
                    let _ = self.run_buy(token, creator, plan).await;
                }
                Err(reason) => {
                    self.pay(token, creator, value);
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
            .with_state(|st| check_buy(st, &token, gross, min_tokens_out))
            .unwrap_or_else(|reason| panic!("{reason}"));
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
            let (gross, split) = sell_payout(launch, amount).unwrap_or_else(|reason| panic!("{reason}"));
            if split.net < min_vara_out {
                panic!("Slippage")
            }
            if split.net == 0 {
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
            st.settle(gross);
            pending
        });
        let seq = pending.seq;
        self.on_trap(move |st| mark_stuck(st, token, seq));
        let me = exec::program_id();
        let result = wire::vft_transfer_from(token, seller, me, amount, &gas).await;
        if !self.with_state(|st| holds_trade(st, &token, pending.seq)) {
            // `reconcile` already settled this trade: its outcome stands.
            return Err(LaunchpadError::TradeStuck);
        }
        match result {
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
            | Err(CallError::PairMismatch)
            | Err(CallError::PairChanged) => {
                self.with_state_mut(|st| revert_trade(st, token, &pending));
                Err(LaunchpadError::TransferFailed)
            }
            // An undecodable success reply may still mean the transfer happened: reconcile.
            Err(CallError::Timeout) | Err(CallError::Decode) => {
                self.with_state_mut(|st| mark_stuck(st, token, pending.seq));
                self.emit_event(Event::TradeStuck { token, seq: pending.seq }).expect("event");
                Err(LaunchpadError::TradeStuck)
            }
        }
    }

    /// Resolves a trade whose transfer reply timed out by reading the VFT balance the launchpad
    /// actually holds. Anyone may call it.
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
            launch.take_lock(msg::id(), lock_deadline(now, 1, &gas));
            pending
        });
        let owner = msg::id();
        self.on_trap(move |st| st.launch_mut(&token).release_lock(owner));
        let me = exec::program_id();
        let held = wire::vft_balance_of(token, me, &gas).await;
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
        let held = held.map_err(|_| LaunchpadError::Unreconcilable)?;
        let (committed_expected, reverted_expected) = self.with_state(|st| {
            let launch = st.launch(&token);
            (
                launch.real_remaining + launch.pool_tokens,
                pending.prev_real_remaining + launch.pool_tokens,
            )
        });
        let outcome = pending.reconcile_outcome(held, committed_expected, reverted_expected);
        if outcome == Some(true) {
            self.commit_trade(token, &pending);
            self.emit_event(Event::Reconciled { token, seq: pending.seq, committed: true })
                .expect("event");
            Ok(true)
        } else if outcome == Some(false) {
            self.with_state_mut(|st| revert_trade(st, token, &pending));
            if pending.side == Side::Buy {
                self.pay(token, pending.trader, pending.vara_gross);
            }
            self.emit_event(Event::Reconciled { token, seq: pending.seq, committed: false })
                .expect("event");
            Ok(false)
        } else {
            Err(LaunchpadError::Unreconcilable)
        }
    }

    // ------------------------------------------------------------------ graduation

    /// Runs exactly one graduation step. Permissionless; the keeper loops it until `Done`.
    #[export]
    pub async fn graduate(&mut self, token: ActorId) -> Result<GradStep, LaunchpadError> {
        ensure_no_value();
        let gas = self.gas();
        if self.with_state(|st| st.launch(&token).state == LaunchState::Graduated) {
            return Ok(GradStep::Done);
        }
        let (step, launch) = self.with_state_mut(|st| {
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
                panic!("GraduationInProgress")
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
            // An unwind whose continuation was starved has already unwrapped the pool VARA;
            // going on without it would spend other launches' wVARA, so wrap again first.
            let step = if !launch.wrapped && !launch.liquidity_added { GradStep::WrapVara } else { step };
            let calls = step_calls(step, &gas);
            launch.state = LaunchState::Graduating;
            launch.step = step;
            launch.take_lock(msg::id(), lock_deadline(now, calls.len(), &gas));
            let launch = launch.clone();
            if uses_wvara(step) {
                if !st.wvara_free_for(&token, now) {
                    panic!("WvaraBusy")
                }
                st.wvara_owner = Some(token);
            }
            (step, launch)
        });
        let owner = msg::id();
        self.on_trap(move |st| st.release_launch_lock(token, owner));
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
        match outcome {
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
                self.emit_event(Event::GraduationStep { token, step }).expect("event");
                if next == GradStep::Done {
                    let launch = self.with_state(|st| st.launch(&token).clone());
                    self.emit_event(Event::Graduated {
                        token,
                        pair: launch.pair,
                        wvara_in_pool: launch.pool_vara,
                        tokens_in_pool: launch.pool_tokens,
                        lp_burned: launch.lp_burned,
                        roles_renounced: launch.roles_renounced,
                    })
                    .expect("event");
                }
                Ok(next)
            }
            // The pair kept the pool's wVARA: the launch waits for RivrDEX, then may be unwound.
            Err(CallError::PoolStuck) => {
                let reason = fail_reason(&CallError::PoolStuck);
                self.with_state_mut(|st| {
                    let launch = st.launch_mut(&token);
                    launch.state = LaunchState::Stuck;
                    launch.fail_reason = reason.clone();
                    launch.fail_retryable = false;
                    launch.failed_since = Some(exec::block_height());
                });
                self.emit_event(Event::GraduationFailed { token, step, reason: reason.clone(), retryable: false })
                    .expect("event");
                Err(LaunchpadError::GraduationFailed { step, reason, retryable: false })
            }
            // Nothing landed and nothing is pending: the same step runs again, no failure.
            Err(CallError::Retry) => {
                self.with_state_mut(|st| restore_state_after_no_progress(st.launch_mut(&token)));
                Ok(step)
            }
            // The caller's own message could not do the step (too little gas to send its calls)
            // or lost its lock. Anyone could cause that at no cost, so it is not a failure of the
            // launch: no `Failed` state and no unwind clock (audit 2026-12-03, H-01).
            Err(err) if err.is_caller_side() => {
                if owned {
                    self.with_state_mut(|st| restore_state_after_no_progress(st.launch_mut(&token)));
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
                self.emit_event(Event::GraduationFailed {
                    token,
                    step,
                    reason: reason.clone(),
                    retryable,
                })
                .expect("event");
                Err(LaunchpadError::GraduationFailed { step, reason, retryable })
            }
        }
    }

    /// Pulls the pool VARA back out of wVARA after a failed graduation and reopens
    /// sells at the frozen curve. Buys stay closed for good.
    #[export]
    pub async fn unwind(&mut self, token: ActorId) -> Result<(), LaunchpadError> {
        ensure_no_value();
        let gas = self.gas();
        let calls = [gas.gas_for_token_ops; 3];
        let launch = self.with_state_mut(|st| {
            let launch = st.launch_mut(&token);
            let timeout = launch.graduation_timeout_blocks;
            let now = exec::block_height();
            // Only a failed graduation can be unwound, and only after the whole timeout: a
            // failure anyone can force (by starving a step of gas) must not abort the listing
            // while retries are possible. A launch that is merely waiting in `Ready` is never
            // unwound: anyone may call `graduate`.
            // A `Stuck` launch (the pair kept its pool) waits the same timeout, so RivrDEX can
            // return the wVARA first; then the exit opens with whatever came back.
            let timed_out = launch.failed_since.is_some_and(|at| now >= at.saturating_add(timeout));
            let unwindable = match launch.state {
                LaunchState::Failed => launch.is_unwindable(),
                LaunchState::Stuck => true,
                _ => false,
            };
            if !(unwindable && timed_out) {
                panic!("NotUnwindable")
            }
            if launch.lock_held(now) || launch.busy.is_some() {
                panic!("GraduationInProgress")
            }
            launch.take_lock(msg::id(), lock_deadline(now, calls.len(), &gas));
            let launch = launch.clone();
            if !st.wvara_free_for(&token, now) {
                panic!("WvaraBusy")
            }
            st.wvara_owner = Some(token);
            launch
        });
        let owner = msg::id();
        self.on_trap(move |st| st.release_launch_lock(token, owner));
        let result = self.unwind_wrapped(&launch, &gas).await;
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
            l.escrow
        });
        self.emit_event(Event::Unwound { token, escrow }).expect("event");
        Ok(())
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
        self.emit_event(Event::FeesClaimed { token, to: caller, amount, creator: true })
            .expect("event");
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
        self.emit_event(Event::FeesClaimed { token, to: treasury, amount, creator: false })
            .expect("event");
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
            let amount = st.pending_payouts.get(&(token, caller)).copied().unwrap_or(0);
            if amount == 0 {
                return Err(LaunchpadError::NothingToClaim);
            }
            if amount < wire::existential_deposit() {
                return Err(LaunchpadError::BelowExistentialDeposit);
            }
            // A send to the caller still awaiting its reply keeps the key, so its bounce never
            // grows the table inside `handle_reply` (M-04).
            if st.payout_in_flight(token, caller) {
                st.pending_payouts.insert((token, caller), 0);
            } else {
                st.pending_payouts.remove(&(token, caller));
            }
            st.settle(amount);
            Ok(amount)
        });
        let amount = match amount {
            Ok(amount) => amount,
            Err(err) => return Err(err).into(),
        };
        self.emit_event(Event::PayoutClaimed { token, to: caller, amount }).expect("event");
        CommandReply::new(Ok(amount)).with_value(amount)
    }

    // ------------------------------------------------------------------ queries

    #[export]
    pub fn quote_buy(&self, token: ActorId, vara_in: u128) -> Quote {
        self.with_state(|st| {
            let launch = st.launch(&token);
            // Nothing for a buy `buy` would refuse (P2A-05).
            let refused = st.paused_buys || launch.state != LaunchState::Trading || vara_in < st.config.min_trade_vara;
            let plan = plan_buy(launch, if refused { 0 } else { vara_in });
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

    #[export]
    pub fn launch_info(&self, token: ActorId) -> Option<Launch> {
        self.with_state(|st| st.launches.get(&token).cloned())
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

    #[export]
    pub fn pending_payout(&self, token: ActorId, who: ActorId) -> u128 {
        self.with_state(|st| st.pending_payouts.get(&(token, who)).copied().unwrap_or(0))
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
        self.with_state(|st| exec::value_available().saturating_sub(st.total_liabilities))
    }

    #[export]
    pub fn name_taken(&self, name: String) -> bool {
        self.with_state(|st| st.names.contains(&name_key(&name)))
    }

    /// Whether `symbol` (up to look-alikes) is taken or reserved.
    #[export]
    pub fn symbol_taken(&self, symbol: String) -> bool {
        let key = symbol_key(&symbol);
        self.with_state(|st| st.symbols.contains(&key)) || is_reserved(&key)
    }

    // ------------------------------------------------------------------ admin

    /// Applies `change` to a copy of the config and stores it only if it validates. The program
    /// addresses and the token code are constructor-only: no setter may change them (C-03).
    fn update_config(&mut self, setter: &str, change: impl FnOnce(&mut Config)) {
        let mut config = self.with_state(|st| st.config.clone());
        let frozen = |c: &Config| (c.vft_code_id, c.addrs.rivr_factory, c.addrs.wvara, c.addrs.lp_dead);
        let before = frozen(&config);
        change(&mut config);
        if frozen(&config) != before {
            panic!("ImmutableConfig")
        }
        validate_config(&config);
        self.with_state_mut(|st| st.config = config.clone());
        self.emit_event(Event::ConfigUpdated { setter: String::from(setter), config }).expect("event");
    }

    #[export]
    pub fn set_raise_target(&mut self, raise_target_vara: u128) {
        ensure_no_value();
        self.ensure_admin();
        self.update_config("SetRaiseTarget", |c| c.raise_target_vara = raise_target_vara);
    }

    /// Treasury of launches created from now on; live launches keep the one frozen at creation.
    /// wVARA, the RivrDEX factory, the LP burn address and the token code cannot be changed after
    /// deployment: new dependencies need a new launchpad (audit 2026-12-03, C-03).
    #[export]
    pub fn set_treasury(&mut self, treasury: ActorId) {
        ensure_no_value();
        self.ensure_admin();
        self.update_config("SetTreasury", |c| c.addrs.treasury = treasury);
    }

    #[export]
    pub fn set_gas(&mut self, gas: GasConfig) {
        ensure_no_value();
        self.ensure_admin();
        self.update_config("SetGas", |c| c.gas = gas);
    }

    #[export]
    pub fn set_fees(&mut self, fee_bps: u16, creator_fee_bps: u16, graduation_fee_vara: u128) {
        ensure_no_value();
        self.ensure_admin();
        self.update_config("SetFees", |c| {
            c.fee_bps = fee_bps;
            c.creator_fee_bps = creator_fee_bps;
            c.graduation_fee_vara = graduation_fee_vara;
        });
    }

    #[export]
    pub fn set_limits(
        &mut self,
        min_trade_vara: u128,
        min_free_balance: u128,
        graduation_timeout_blocks: u32,
        launch_cooldown_blocks: u32,
    ) {
        ensure_no_value();
        self.ensure_admin();
        self.update_config("SetLimits", |c| {
            c.min_trade_vara = min_trade_vara;
            c.min_free_balance = min_free_balance;
            c.graduation_timeout_blocks = graduation_timeout_blocks;
            c.launch_cooldown_blocks = launch_cooldown_blocks;
        });
    }

    #[export]
    pub fn set_launch_policy(&mut self, graduation_creator_share_bps: u16, max_launches_per_day: u32) {
        ensure_no_value();
        self.ensure_admin();
        self.update_config("SetLaunchPolicy", |c| {
            c.graduation_creator_share_bps = graduation_creator_share_bps;
            c.max_launches_per_day = max_launches_per_day;
        });
    }

    /// Names the next admin. Nothing changes until that account calls `accept_admin`, so a
    /// mistyped address cannot lock the admin out.
    /// Nominating the zero address is refused; nominating the current admin clears a pending
    /// nomination (P2C-16).
    #[export]
    pub fn set_admin(&mut self, admin: ActorId) {
        ensure_no_value();
        self.ensure_admin();
        if admin.is_zero() {
            panic!("ZeroAddress")
        }
        let nominee = (admin != msg::source()).then_some(admin);
        self.with_state_mut(|st| st.pending_admin = nominee);
        self.emit_event(Event::AdminNominated { admin: nominee }).expect("event");
    }

    #[export]
    pub fn accept_admin(&mut self) {
        ensure_no_value();
        let admin = msg::source();
        self.with_state_mut(|st| {
            if st.pending_admin != Some(admin) {
                panic!("NotPendingAdmin")
            }
            st.admin = admin;
            st.pending_admin = None;
        });
        self.emit_event(Event::AdminAccepted { admin }).expect("event");
    }

    #[export]
    pub fn set_paused_buys(&mut self, paused: bool) {
        ensure_no_value();
        self.ensure_admin();
        self.with_state_mut(|st| st.paused_buys = paused);
        self.emit_event(Event::BuysPausedSet { paused }).expect("event");
    }

    #[export]
    pub fn paused_buys(&self) -> bool {
        self.with_state(|st| st.paused_buys)
    }

    /// Accepts value to top up the operating reserve that pays child-program deposits.
    #[export]
    pub fn top_up_reserve(&mut self) -> u128 {
        self.with_state(|st| exec::value_available().saturating_sub(st.total_liabilities))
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
        let pending = self.with_state_mut(|st| apply_buy(st, token, buyer, &plan));
        let seq = pending.seq;
        self.on_trap(move |st| mark_stuck(st, token, seq));
        if refund > 0 {
            // Excess over the sell-out cost goes straight back before the await; below the
            // existential deposit it is parked, as the runtime would drop it (P2A-04).
            self.pay_or_park(token, buyer, refund);
        }
        let result = wire::vft_transfer(token, buyer, pending.tokens, &gas).await;
        if !self.with_state(|st| holds_trade(st, &token, pending.seq)) {
            // `reconcile` already settled this trade: its outcome stands.
            return Err(LaunchpadError::TradeStuck);
        }
        match result {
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
            | Err(CallError::PairMismatch)
            | Err(CallError::PairChanged) => {
                self.with_state_mut(|st| revert_trade(st, token, &pending));
                self.pay_or_park(token, buyer, pending.vara_gross);
                Err(LaunchpadError::TransferFailed)
            }
            // An undecodable success reply may still mean the transfer happened: reconcile.
            Err(CallError::Timeout) | Err(CallError::Decode) => {
                self.with_state_mut(|st| mark_stuck(st, token, pending.seq));
                self.emit_event(Event::TradeStuck { token, seq: pending.seq }).expect("event");
                Err(LaunchpadError::TradeStuck)
            }
        }
    }

    /// Books the fees of a successful trade, clears the lock, pays a seller, flips the launch
    /// to `Ready` when the curve sold out and emits the trade events.
    fn commit_trade(&mut self, token: ActorId, pending: &PendingTrade) -> TradeReceipt {
        let (receipt, ready_event) = self.with_state_mut(|st| {
            let launch = st.launch_mut(&token);
            launch.creator_fees += pending.fee_creator;
            launch.protocol_fees += pending.fee_protocol;
            launch.busy = None;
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
            (receipt, ready_event)
        });
        let (sold_after, escrow_after) =
            self.with_state(|st| (st.launch(&token).sold(), st.launch(&token).escrow));
        match pending.side {
            Side::Buy => {
                self.emit_event(Event::Bought {
                    token,
                    seq: pending.seq,
                    trader: pending.trader,
                    vara_in: pending.vara_gross,
                    fee: receipt.fee,
                    tokens_out: pending.tokens,
                    sold_after,
                    escrow_after,
                    price_after_e18: receipt.price_after_e18,
                })
                .expect("event");
            }
            Side::Sell => {
                let deferred = self.pay_seller(token, pending);
                self.emit_event(Event::Sold {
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
                })
                .expect("event");
            }
        }
        if let Some(event) = ready_event {
            self.emit_event(event).expect("event");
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
        let track = self.track_wvara(launch.token, WvaraOp::Wrap, launch.pool_vara);
        wire::wvara_mint(launch.addrs.wvara, launch.pool_vara, gas, track).await
    }

    fn track_wvara(&self, token: ActorId, op: WvaraOp, amount: u128) -> impl FnOnce(MessageId) {
        let state = Rc::clone(self.state);
        move |id| {
            state.borrow_mut().track_wvara_sent(id, token, op, amount);
        }
    }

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
            let fee = launch.pair_creation_fee;
            let charged = self.with_state_mut(|st| {
                let l = st.launch_mut(&launch.token);
                if l.escrow < fee {
                    return false;
                }
                l.escrow -= fee;
                l.pair_created_by_us = true;
                st.settle(fee);
                true
            });
            if !charged {
                return Err(CallError::Arithmetic);
            }
            let created = wire::factory_create_pair(factory, wvara, launch.token, fee, gas).await;
            if let Err(err) = created {
                if matches!(err, CallError::Send | CallError::Reply) {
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

    async fn step_add_liquidity(&mut self, launch: &Launch, me: ActorId, gas: &GasConfig) -> Result<(), CallError> {
        if launch.liquidity_added {
            return Ok(());
        }
        if let Some(before) = launch.pre_add_balances {
            return self.resolve_add_liquidity(launch, me, before, gas).await;
        }
        // Curve tokens are locked until this deposit, so the pair must be empty. If it is not,
        // nothing is deposited at someone else's price: the step fails and the launch can be
        // unwound, which gives every holder the sell-back.
        // The factory can replace its pair while two `CreatePair` calls race, so the pair is
        // read again here, after any such race has settled, and the liquidity never goes to a
        // pair the factory has forgotten. The factory's admin can also register any address
        // (C-02): a changed pair is followed only if it is a pair of wVARA and this token, the
        // switch is recorded as a failure with its own reason (the keeper alerts on it), and
        // the next call approves and checks the new pair from scratch. Anything else fails, so
        // nothing is approved to it and the launch can be unwound.
        let registered =
            wire::factory_get_pair(launch.addrs.rivr_factory, launch.addrs.wvara, launch.token, gas).await?;
        if registered.is_zero() {
            return Err(CallError::PairMismatch);
        }
        if registered != launch.pair {
            let (token0, token1) = wire::pair_get_tokens(registered, gas).await?;
            self.guard(&launch.token)?;
            if !is_pair_of(token0, token1, launch.addrs.wvara, launch.token) {
                return Err(CallError::PairMismatch);
            }
            self.with_state_mut(|st| {
                let l = st.launch_mut(&launch.token);
                l.pair = registered;
                l.wvara_is_token0 = token0 == launch.addrs.wvara;
            });
            return Err(CallError::PairChanged);
        }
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
        // that balance is below what the books expect, depositing would spend another launch's
        // wVARA and leave the shortfall with whoever deposits or unwinds last (C-01, M-02).
        let held_w = wire::vft_balance_of(launch.addrs.wvara, me, gas).await?;
        if held_w < U256::from(self.with_state(|st| st.wvara_expected)) {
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
            // An error reply does not prove the pair gave back what it pulled: a pair handler
            // that timed out mid-deposit replies with an error and keeps it (audit 2026-12-03,
            // H-02). Like a timeout, it is settled by the next call, which first withdraws the
            // pair's allowances and then reads the balances.
            Err(err) => Err(err),
        }
    }

    /// Settles a deposit whose reply was lost. First withdraws the pair's allowances, so a
    /// deposit still queued can no longer land; then a higher LP balance than before the send
    /// means it did land. Otherwise the snapshot is
    /// dropped and the step fails retryably.
    async fn resolve_add_liquidity(
        &mut self,
        launch: &Launch,
        me: ActorId,
        (held_before, lp_before): (U256, U256),
        gas: &GasConfig,
    ) -> Result<(), CallError> {
        wire::vft_approve(launch.token, launch.pair, U256::zero(), gas).await?;
        wire::vft_approve(launch.addrs.wvara, launch.pair, U256::zero(), gas).await?;
        let lp = wire::vft_balance_of(launch.pair, me, gas).await?;
        // LP alone decides whether it landed: while the token is locked only our deposit can
        // mint LP to us, whereas the token balance can be raised by anyone donating to us.
        let _ = held_before;
        if lp > lp_before {
            self.guard(&launch.token)?;
            self.end_deposit(launch, true);
            return Ok(());
        }
        // No liquidity. Was the pool's wVARA given back? Our deposit is already off
        // `wvara_expected`, and while we hold the wVARA lock nothing else moves the balance, so
        // the pool is back exactly when the balance covers the books plus the pool. The
        // allowances were withdrawn first: any pull the pair still had queued ran before that.
        let held_w = wire::vft_balance_of(launch.addrs.wvara, me, gas).await?;
        self.guard(&launch.token)?;
        let expected = self.with_state(|st| st.wvara_expected);
        if held_w >= U256::from(expected) + U256::from(launch.pool_vara) {
            // The deposit never landed: the next call deposits afresh. That is not a failure,
            // so a snapshot left by someone else's message cannot be turned into one (H-01).
            self.end_deposit(launch, false);
            return Err(CallError::Retry);
        }
        if exec::block_height() < launch.deposit_sent_at.saturating_add(PAIR_SETTLE_BLOCKS) {
            // The pair may still be refunding or minting: look again later.
            return Err(CallError::Retry);
        }
        // The pair kept the wVARA (H-02). The pool stays off the books, so other launches can
        // still list and unwind, and the launch becomes `Stuck`.
        self.with_state_mut(|st| {
            if st.deposit_outstanding == Some(launch.token) {
                st.deposit_outstanding = None;
            }
            let l = st.launch_mut(&launch.token);
            l.pre_add_balances = None;
            l.wrapped = false;
        });
        Err(CallError::PoolStuck)
    }

    /// Records a deposit about to be sent: the snapshot for a resume, and the pool taken off
    /// `wvara_expected` at once (pessimistic booking, see `State::track_wvara_sent`).
    fn begin_deposit(&mut self, launch: &Launch, balances: (U256, U256)) {
        self.with_state_mut(|st| {
            st.wvara_expected = st.wvara_expected.saturating_sub(launch.pool_vara);
            st.deposit_outstanding = Some(launch.token);
            let l = st.launch_mut(&launch.token);
            l.pre_add_balances = Some(balances);
            l.deposit_sent_at = exec::block_height();
        });
    }

    /// Settles the outstanding deposit: it landed, or nothing left and the pool is ours again.
    fn end_deposit(&mut self, launch: &Launch, landed: bool) {
        self.with_state_mut(|st| {
            if !landed {
                st.wvara_expected += launch.pool_vara;
            }
            if st.deposit_outstanding == Some(launch.token) {
                st.deposit_outstanding = None;
            }
            let l = st.launch_mut(&launch.token);
            l.pre_add_balances = None;
            l.liquidity_added |= landed;
        });
    }

    /// Liquidity found in the pair with no deposit outstanding: the pool left our balance.
    fn mark_liquidity_added(&mut self, launch: &Launch) {
        self.with_state_mut(|st| {
            st.wvara_expected = st.wvara_expected.saturating_sub(launch.pool_vara);
            let l = st.launch_mut(&launch.token);
            l.liquidity_added = true;
            l.pre_add_balances = None;
        });
    }

    async fn step_burn_lp(&mut self, launch: &Launch, me: ActorId, gas: &GasConfig) -> Result<(), CallError> {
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

    /// Pulls the pool VARA back out of wVARA; `handle_reply` books the burn.
    async fn unwind_wrapped(&mut self, launch: &Launch, gas: &GasConfig) -> Result<(), CallError> {
        if self.with_state(|st| st.wvara_op_pending(&launch.token)) {
            return Err(CallError::Timeout);
        }
        if launch.state == LaunchState::Stuck {
            // Did RivrDEX give the pool's wVARA back? Under the wVARA lock the balance is exact:
            // anything above the books is ours to take back (a donation can only add to it). If
            // not, the pool is written off and the exit opens with the escrow that is left.
            let held = wire::vft_balance_of(launch.addrs.wvara, exec::program_id(), gas).await?;
            self.guard(&launch.token)?;
            let expected = self.with_state(|st| st.wvara_expected);
            if held < U256::from(expected) + U256::from(launch.pool_vara) {
                return Ok(());
            }
            self.with_state_mut(|st| {
                st.wvara_expected += launch.pool_vara;
                st.launch_mut(&launch.token).wrapped = true;
            });
        }
        if !self.with_state(|st| st.launch(&launch.token).wrapped) {
            return Ok(());
        }
        // The wVARA balance is shared by every wrapped launch. If it is below what the books
        // expect, this launch's wVARA may be gone (a deposit that landed unnoticed), and
        // burning would spend another launch's.
        let held = wire::vft_balance_of(launch.addrs.wvara, exec::program_id(), gas).await?;
        if held < U256::from(self.with_state(|st| st.wvara_expected)) {
            return Err(CallError::WvaraShortfall);
        }
        let track = self.track_wvara(launch.token, WvaraOp::Unwrap, launch.pool_vara);
        wire::wvara_burn(launch.addrs.wvara, U256::from(launch.pool_vara), gas, track).await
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
