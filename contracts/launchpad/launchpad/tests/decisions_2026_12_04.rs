//! Regression tests for the owners' decisions of 2026-12-04 on the open items of the
//! 2026-12-03 audit (`docs/audit-2026-12-03-fixes.md`). Each test is named after the finding it
//! closes and asserts the decided behaviour.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::{gtest::BlockRunResult, prelude::*};

/// Sends one launchpad call as raw bytes, runs `blocks` blocks and returns every block result.
fn run_call(h: &Harness, from: u64, method: &str, args: impl Encode, value: u128, blocks: u32) -> (MessageId, Vec<BlockRunResult>) {
    let system = h.system();
    let mid = system
        .get_program(h.launchpad_id)
        .unwrap()
        .send_bytes_with_value(from, encode_call("Launchpad", method, args), value);
    (mid, (0..blocks).map(|_| system.run_next_block()).collect())
}

/// The events `program` emitted in `results` whose name is `name`, as their encoded fields.
fn events_named(results: &[BlockRunResult], program: ActorId, service: &str, name: &str) -> Vec<Vec<u8>> {
    let mut prefix = String::from(service).encode();
    prefix.extend(String::from(name).encode());
    results
        .iter()
        .flat_map(|r| r.log().iter())
        .filter(|log| log.source() == program && log.destination() == ActorId::zero())
        .filter_map(|log| log.payload().strip_prefix(prefix.as_slice()).map(<[u8]>::to_vec))
        .collect()
}

async fn grad(h: &Harness, token: ActorId) -> Result<GradStep, String> {
    match h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await {
        Ok(Ok(step)) => Ok(step),
        Ok(Err(e)) => Err(format!("{e:?}")),
        Err(e) => Err(format!("trap: {}", err_text::<()>(&Err(e)))),
    }
}

// ------------------------------------------------------------------------------- P3-14

/// Mirror of the curve token's `Role` enum (`Admin`, `Minter`, `Burner`).
#[derive(Debug, PartialEq, Eq, Decode)]
enum Role {
    Admin,
    Minter,
    Burner,
}

/// P3-14: the curve token announces its initial supply (to the launchpad, with transfers
/// locked) when it is created, and every role the launchpad gives up at graduation.
#[tokio::test]
async fn p3_14_curve_token_announces_its_initial_mint_and_role_changes() {
    let h = setup().await;
    let (_, results) = run_call(&h, CREATOR, "Launch", (meta("Event Token", "EVT"), [7u8; 32], U256::zero(), u128::MAX, h.terms_version.get()), 0, 3);
    let token = *h.svc().launches().await.unwrap().last().expect("launched");
    let init = events_named(&results, token, "Vft", "Initialized");
    assert_eq!(init.len(), 1, "one Initialized event from the constructor");
    let (admin, initial, max, locked) = <(ActorId, U256, U256, bool)>::decode(&mut init[0].as_slice()).unwrap();
    assert_eq!((admin, initial, max, locked), (h.launchpad_id, tokens(TOTAL_SUPPLY_TOKENS), tokens(TOTAL_SUPPLY_TOKENS), true));

    h.buy(token, BUYER, vara(1_000)).await;
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    let mut revoked = Vec::new();
    for _ in 0..30 {
        if h.info(token).await.state == LaunchState::Graduated {
            break;
        }
        let (_, results) = run_call(&h, KEEPER, "Graduate", (token,), 0, 4);
        for raw in events_named(&results, token, "Vft", "RoleRevoked") {
            revoked.push(<(Role, ActorId)>::decode(&mut raw.as_slice()).unwrap());
        }
    }
    assert_eq!(h.info(token).await.state, LaunchState::Graduated);
    assert_eq!(
        revoked,
        vec![(Role::Minter, h.launchpad_id), (Role::Burner, h.launchpad_id), (Role::Admin, h.launchpad_id)],
        "each role the launchpad gives up is announced once"
    );
    let _ = grad(&h, token).await;
}

// ------------------------------------------------------------------------------- M-07

/// M-07 (reviewed 2026-12-04): the tokens bridged to Vara, more major tickers and the
/// platform's organisations are reserved, and `9` / `2` / `6` fold like the other look-alikes.
#[tokio::test]
async fn m07_bridged_tokens_and_organisations_are_reserved() {
    let h = setup().await;
    for (name, symbol) in [("Wrapped Coin", "WUSDC"), ("Bridged", "W3TH"), ("Gear Foundation Fan", "GFF"), ("Supporters DAO Club", "SDC"), ("Ninth", "9EAR")] {
        let res = h
            .svc()
            .launch(meta(name, symbol), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
            .with_params(|p| p.with_actor_id(actor(CREATOR)))
            .await;
        assert!(err_text(&res).contains("ReservedName"), "{name} / {symbol}: {}", err_text(&res));
    }
    // An ordinary name with a short ticker inside it still launches.
    h.launch("Solar Cat", "SOLCAT").await;
}

fn admin(p: sails_rs::client::GtestParams) -> sails_rs::client::GtestParams {
    p.with_actor_id(actor(ADMIN))
}

// ------------------------------------------------------------------------- H-03 / M-06

/// H-03 / M-06: every admin change (fees, gas, limits, treasury, raise, launch policy, launch
/// fee, anti-snipe terms, the admin itself) waits 24 hours in a public queue before it can be
/// applied, lapses if not applied within 14 days, and can be cancelled. Pausing buys is the one
/// immediate switch.
#[tokio::test]
async fn h03_admin_changes_wait_out_a_24_hour_timelock() {
    use launchpad_app::service::{ADMIN_DELAY_BLOCKS, ADMIN_GRACE_BLOCKS, MAX_QUEUED_CHANGES};
    use launchpad_client::AdminChange::{Fees, LaunchFee};
    assert_eq!(ADMIN_DELAY_BLOCKS, 28_800, "24 hours at 3 s blocks");
    let h = setup().await;
    let system = h.system();
    let fees = Fees { fee_bps: 300, creator_fee_bps: 100, graduation_fee_vara: vara(5) };

    let (_, results) = run_call(&h, ADMIN, "QueueChange", (fees.clone(),), 0, 1);
    assert_eq!(events_named(&results, h.launchpad_id, "Launchpad", "ChangeQueued").len(), 1, "queueing is public");
    let queued = h.svc().queued_changes().await.unwrap();
    assert_eq!(queued.len(), 1);
    let (id, eta) = (queued[0].id, queued[0].eta);
    assert_eq!(queued[0].expires_at, eta + ADMIN_GRACE_BLOCKS);

    // Not before the eta, not by anyone but the admin, and nothing changes meanwhile.
    let early = h.svc().apply_change(id).with_params(admin).await;
    assert!(err_text(&early).contains("ChangeNotReady"), "{}", err_text(&early));
    system.run_to_block(eta - 2);
    let early = h.svc().apply_change(id).with_params(admin).await;
    assert!(err_text(&early).contains("ChangeNotReady"), "one block early: {}", err_text(&early));
    assert_eq!(h.svc().config().await.unwrap().fee_bps, 100);
    let stranger = h.svc().apply_change(id).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    assert!(err_text(&stranger).contains("Unauthorized"), "{}", err_text(&stranger));
    assert!(system.block_height() >= eta - 1);
    h.svc().apply_change(id).with_params(admin).await.unwrap();
    let config = h.svc().config().await.unwrap();
    assert_eq!((config.fee_bps, config.creator_fee_bps, config.graduation_fee_vara), (300, 100, vara(5)));
    assert!(h.svc().queued_changes().await.unwrap().is_empty());
    let again = h.svc().apply_change(id).with_params(admin).await;
    assert!(err_text(&again).contains("ChangeNotFound"), "applied once only: {}", err_text(&again));

    // A cancelled change cannot be applied; a lapsed one neither.
    let cancelled = h.svc().queue_change(LaunchFee(vara(1))).with_params(admin).await.unwrap();
    h.svc().cancel_change(cancelled).with_params(admin).await.unwrap();
    system.run_to_block(system.block_height() + ADMIN_DELAY_BLOCKS);
    let gone = h.svc().apply_change(cancelled).with_params(admin).await;
    assert!(err_text(&gone).contains("ChangeNotFound"), "{}", err_text(&gone));
    let lapsing = h.svc().queue_change(LaunchFee(vara(2))).with_params(admin).await.unwrap();
    system.run_to_block(system.block_height() + ADMIN_DELAY_BLOCKS + ADMIN_GRACE_BLOCKS);
    let lapsed = h.svc().apply_change(lapsing).with_params(admin).await;
    assert!(err_text(&lapsed).contains("ChangeExpired"), "{}", err_text(&lapsed));
    assert_eq!(h.svc().config().await.unwrap().launch_fee_vara, 0);

    // The queue is bounded; the lapsed entry made room again.
    for _ in 0..MAX_QUEUED_CHANGES {
        h.svc().queue_change(LaunchFee(vara(1))).with_params(admin).await.unwrap();
    }
    let full = h.svc().queue_change(LaunchFee(vara(1))).with_params(admin).await;
    assert!(err_text(&full).contains("TooManyQueuedChanges"), "{}", err_text(&full));

    // The emergency switch stays immediate.
    h.svc().set_paused_buys(true).with_params(admin).await.unwrap();
    assert!(h.svc().paused_buys().await.unwrap());
}

/// H-03 / M-22: handing the admin role over goes through the timelock too, and the new admin
/// must accept it; changes the old admin left queued are dropped at the handover.
#[tokio::test]
async fn h03_admin_handover_is_timelocked_and_clears_the_queue() {
    use launchpad_client::AdminChange::{Admin, LaunchFee};
    let h = setup().await;
    let pending = h.svc().queue_change(LaunchFee(vara(50))).with_params(admin).await.unwrap();
    let handover = h.svc().queue_change(Admin(actor(BUYER))).with_params(admin).await.unwrap();
    let early = h.svc().apply_change(handover).with_params(admin).await;
    assert!(err_text(&early).contains("ChangeNotReady"), "{}", err_text(&early));
    assert_eq!(h.svc().pending_admin().await.unwrap(), None, "no nomination before the timelock");
    h.system().run_to_block(h.system().block_height() + ADMIN_DELAY);
    h.svc().apply_change(handover).with_params(admin).await.unwrap();
    assert_eq!(h.svc().pending_admin().await.unwrap(), Some(actor(BUYER)));
    assert_eq!(h.svc().admin().await.unwrap(), actor(ADMIN), "the admin stays until the nominee accepts");
    let (_, results) = run_call(&h, BUYER, "AcceptAdmin", (), 0, 1);
    assert_eq!(h.svc().admin().await.unwrap(), actor(BUYER));
    assert_eq!(events_named(&results, h.launchpad_id, "Launchpad", "ChangeCancelled"), vec![pending.encode()]);
    assert!(h.svc().queued_changes().await.unwrap().is_empty(), "the old admin's queue is dropped");
    let old = h.svc().queue_change(LaunchFee(vara(1))).with_params(admin).await;
    assert!(err_text(&old).contains("Unauthorized"), "{}", err_text(&old));

    // A nomination can be withdrawn at once.
    h.admin_change_as(BUYER, Admin(actor(BUYER2))).await;
    assert_eq!(h.svc().pending_admin().await.unwrap(), Some(actor(BUYER2)));
    h.svc().clear_admin_nomination().with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap();
    let accept = h.svc().accept_admin().with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&accept).contains("NotPendingAdmin"), "{}", err_text(&accept));
}

/// M-22: the deployer can nominate the final admin (a multisig) in the constructor, so the
/// handover at deployment needs no 24-hour wait; the deployer is admin until it is accepted.
#[tokio::test]
async fn m22_the_constructor_nominates_the_final_admin() {
    let h = setup_full(|_| {}, Some(actor(BUYER2))).await;
    assert_eq!(h.svc().admin().await.unwrap(), actor(ADMIN));
    assert_eq!(h.svc().pending_admin().await.unwrap(), Some(actor(BUYER2)));
    h.svc().accept_admin().with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap();
    assert_eq!(h.svc().admin().await.unwrap(), actor(BUYER2));
    assert_eq!(h.svc().pending_admin().await.unwrap(), None);
}

// ------------------------------------------------------------------------------- M-05

/// M-05: a launch pays `launch_fee_vara` (capped at 100 VARA, changed only through the
/// timelock). Too little value is refused and returned; the fee is booked to the treasury and
/// anything above it is the creator's first buy.
#[tokio::test]
async fn m05_launches_pay_a_capped_fee() {
    use launchpad_app::service::MAX_LAUNCH_FEE_VARA;
    let fee = vara(10);
    let h = setup_with(|c| c.launch_fee_vara = fee).await;
    let before = h.balance(CREATOR);
    let short = h
        .svc()
        .launch(meta("Fee Short", "FSH"), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(fee - 1))
        .await;
    assert!(err_text(&short).contains("LaunchFeeRequired"), "{}", err_text(&short));
    assert!(h.balance(CREATOR) > before - vara(1), "the value comes back");

    let liabilities = h.liabilities().await;
    let reserve_before = h.program_balance() - liabilities;
    let token = h
        .svc()
        .launch(meta("Fee Paid", "FPD"), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(fee))
        .await
        .unwrap()
        .unwrap();
    let info = h.info(token).await;
    // The fee's first part, up to the existential deposit, refills the reserve that paid the
    // token's deposit; the rest is the treasury's (G3 N-4: what the signed terms say).
    let ed = vara(1);
    assert_eq!((info.launch_fee, info.protocol_fees, info.escrow), (fee, fee - ed, 0));
    assert_eq!(h.liabilities().await, liabilities + fee - ed);
    let reserve_after = h.program_balance() - h.liabilities().await;
    assert_eq!(reserve_after, reserve_before, "the fee's first part paid the token's deposit back into the reserve");
    assert_eq!(vft_balance(h.system(), token, actor(CREATOR)), U256::zero(), "no first buy");

    // Value above the fee is the first buy.
    let token2 = h
        .svc()
        .launch(meta("Fee And Buy", "FAB"), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(fee + vara(20)))
        .await
        .unwrap()
        .unwrap();
    let info2 = h.info(token2).await;
    assert!(info2.escrow > 0 && info2.escrow < vara(20));
    assert!(info2.protocol_fees > fee - vara(1), "the fee's treasury part plus the first buy's protocol fee");
    assert!(!vft_balance(h.system(), token2, actor(CREATOR)).is_zero());

    // The fee goes to the frozen treasury.
    let t = h.balance(TREASURY);
    h.svc().claim_protocol_fees(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap().unwrap();
    assert_eq!(h.balance(TREASURY), t + fee - vara(1));

    // Capped, and changed only through the timelock.
    let over = h.svc().queue_change(launchpad_client::AdminChange::LaunchFee(MAX_LAUNCH_FEE_VARA + 1)).with_params(admin).await;
    assert!(err_text(&over).contains("BadConfig"), "{}", err_text(&over));
    h.admin_change(launchpad_client::AdminChange::LaunchFee(0)).await;
    h.launch("Free Again", "FAG").await;
    assert!(h.program_balance() >= h.liabilities().await);
}

// ------------------------------------------------------------------------------- M-09

/// M-09: for `snipe_window_blocks` after a launch no single buy may take more than
/// `snipe_max_buy_bps` of the curve; quotes follow. After the window large buys work again.
#[tokio::test]
async fn m09_large_buys_wait_for_the_anti_snipe_window() {
    let h = setup_with(|c| {
        c.snipe_window_blocks = 100;
        c.snipe_max_buy_bps = 100; // 1 % of the curve per buy
    })
    .await;
    let token = h.launch("Snipe Guard", "SNG").await;
    let info = h.info(token).await;
    assert_eq!(info.snipe_until, info.created_at + 100);
    assert_eq!(info.snipe_max_tokens, tokens(CURVE_SUPPLY_TOKENS) / 100);

    let small = h.svc().quote_buy(token, vara(1)).await.unwrap().amount_out;
    assert!(!small.is_zero() && small <= info.snipe_max_tokens);
    assert!(h.svc().quote_buy(token, vara(300)).await.unwrap().amount_out.is_zero(), "no quote over the cap");
    let big = h
        .svc()
        .buy(token, U256::zero(), u32::MAX)
        .with_params(|p| p.with_actor_id(actor(BUYER)).with_value(vara(300)))
        .await;
    assert!(err_text(&big).contains("SnipeLimit"), "{}", err_text(&big));
    h.buy(token, BUYER2, vara(1)).await;

    h.system().run_to_block(info.snipe_until);
    assert!(!h.svc().quote_buy(token, vara(300)).await.unwrap().amount_out.is_zero());
    h.buy(token, BUYER, vara(300)).await;
    assert!(vft_balance(h.system(), token, actor(BUYER)) > info.snipe_max_tokens);

    // The window and cap are bounded.
    use launchpad_client::AdminChange::AntiSnipe;
    for (w, bps, creator) in [(1_201u32, 100u16, 10_000u16), (100, 9, 10_000), (100, 100, 10_001)] {
        let change = AntiSnipe { snipe_window_blocks: w, snipe_max_buy_bps: bps, creator_max_bps: creator };
        let res = h.svc().queue_change(change).with_params(admin).await;
        assert!(err_text(&res).contains("BadConfig"), "{w} {bps} {creator}: {}", err_text(&res));
    }
}

/// M-09: the creator's wallet may buy at most `creator_max_bps` of the curve, first buy
/// included; selling makes room again. Other wallets are not limited by it.
#[tokio::test]
async fn m09_the_creator_buys_at_most_its_cap() {
    // 5 % of the curve. The anti-snipe cap (window off) may not exceed the creator cap (RCB-05).
    let h = setup_with(|c| {
        c.creator_max_bps = 500;
        c.snipe_max_buy_bps = 500;
    })
    .await;
    let cap = tokens(CURVE_SUPPLY_TOKENS) * 5 / 100;
    // Every fresh curve is the same: find a first buy well inside the cap.
    let probe = h.launch("Probe Curve", "PRB").await;
    let mut first = vara(1); // the minimum trade
    while h.svc().quote_buy(probe, first * 2).await.unwrap().amount_out < cap / 2 {
        first *= 2;
    }
    let greedy = h
        .svc()
        .launch(meta("Greedy Dev", "GRD"), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(vara(300)))
        .await;
    assert!(err_text(&greedy).contains("CreatorCap"), "first buy over the cap: {}", err_text(&greedy));

    let token = h
        .svc()
        .launch(meta("Modest Dev", "MDV"), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(first))
        .await
        .unwrap()
        .unwrap();
    let info = h.info(token).await;
    assert_eq!(info.creator_max_tokens, cap);
    let held = vft_balance(h.system(), token, actor(CREATOR));
    assert_eq!(info.creator_bought, held);
    assert!(!held.is_zero() && held < cap);

    let over = h
        .svc()
        .buy(token, U256::zero(), u32::MAX)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(vara(200)))
        .await;
    assert!(err_text(&over).contains("CreatorCap"), "{}", err_text(&over));
    h.buy(token, BUYER, vara(200)).await; // anyone else may
    h.sell(token, CREATOR, held).await;
    assert_eq!(h.info(token).await.creator_bought, U256::zero());
    h.buy(token, CREATOR, first).await;
    assert!(h.info(token).await.creator_bought <= cap);
}

// ------------------------------------------------------------------------------- P5-13

/// P5-13: the graduation timeout (how long holders may wait on a failing graduation before
/// anyone can unwind) is at most 3 days, down from 30. A `Stuck` launch must wait longer than a
/// failed one (OD-4), so the stuck timeout here is the mainnet 7 days.
#[tokio::test]
async fn p5_13_the_graduation_timeout_is_at_most_three_days() {
    use launchpad_client::AdminChange::Limits;
    let h = setup_with(|c| c.graduation.stuck_timeout_blocks = 7 * launchpad_app::service::DAY_BLOCKS).await;
    let limits = |graduation_timeout_blocks| Limits {
        min_trade_vara: vara(1),
        min_free_balance: vara(5),
        graduation_timeout_blocks,
        launch_cooldown_blocks: 0,
    };
    let long = h.svc().queue_change(limits(86_401)).with_params(admin).await;
    assert!(err_text(&long).contains("graduation timeout"), "{}", err_text(&long));
    h.svc().queue_change(limits(86_400)).with_params(admin).await.unwrap();
}

// ------------------------------------------------------------------------------- P3-04

/// P3-04: if RivrDEX's admin pauses the pair's LP token, `BurnLp` cannot move the LP. The
/// listing goes on without the burn (transfers unlock, roles are given up), the LP waits in the
/// launchpad, and anyone finishes the burn with `BurnDeferredLp` once the token is resumed.
#[tokio::test]
async fn p3_04_a_paused_lp_token_defers_the_burn_without_blocking_the_listing() {
    let h = setup().await;
    let token = h.launch("Paused Pool", "PPL").await;
    h.buy(token, BUYER, vara(1_000)).await;
    for _ in 0..12 {
        let info = h.info(token).await;
        if info.step == GradStep::BurnLp && info.state == LaunchState::Graduating {
            break;
        }
        grad(&h, token).await.unwrap();
    }
    let info = h.info(token).await;
    assert_eq!(info.step, GradStep::BurnLp);
    let pair = info.pair;
    h.set_lp_paused(pair, true);

    let mut deferred = 0;
    for _ in 0..12 {
        if h.info(token).await.state == LaunchState::Graduated {
            break;
        }
        let (_, results) = run_call(&h, KEEPER, "Graduate", (token,), 0, 4);
        deferred += events_named(&results, h.launchpad_id, "Launchpad", "LpBurnDeferred").len();
    }
    let info = h.info(token).await;
    assert_eq!(info.state, LaunchState::Graduated, "{:?} {}", info.step, info.fail_reason);
    assert_eq!(deferred, 1);
    assert!(info.lp_burn_deferred && info.lp_burned.is_zero());
    assert!(vft_roles(h.system(), token, "Admins").is_empty(), "every role is given up");

    // While paused the burn cannot finish and nothing changes.
    let still = h.svc().burn_deferred_lp(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(matches!(still, Ok(Err(_))), "{still:?}");
    assert!(h.info(token).await.lp_burn_deferred);

    h.set_lp_paused(pair, false);
    let lp = h.svc().burn_deferred_lp(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
    assert!(!lp.is_zero());
    let info = h.info(token).await;
    assert!(!info.lp_burn_deferred);
    assert_eq!(info.lp_burned, lp);
    assert_eq!(vft_balance(h.system(), pair, h.launchpad_id), U256::zero());
    // RivrDEX keeps its minimum liquidity (1 000 LP) at the same address.
    assert_eq!(vft_balance(h.system(), pair, ActorId::from(LP_DEAD)), lp + U256::from(1_000u32));
    let twice = h.svc().burn_deferred_lp(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&twice).contains("NoDeferredBurn"), "{}", err_text(&twice));
    assert!(h.program_balance() >= h.liabilities().await);
}
