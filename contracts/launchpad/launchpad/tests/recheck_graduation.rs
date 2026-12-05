//! Regression tests for the re-check of 2026-12-04, graduation stream (S2), for the rows that had
//! no PoC of their own: RCA-10 (pair fee after a timeout), RCA-11 (events for every state change),
//! RCD-06 (a wVARA pause at `WrapVara`), OD-3 (the listing deadline) and the new graduation terms.
//! Each fails on 5f0d2d6.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, AdminChange, GradStep, GraduationTerms, LaunchState};
use sails_rs::{gtest::BlockRunResult, prelude::*};

const GIGA: u64 = 1_000_000_000;

async fn grad(h: &Harness, token: ActorId) -> Result<GradStep, String> {
    match h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await {
        Ok(Ok(step)) => Ok(step),
        Ok(Err(e)) => Err(format!("{e:?}")),
        Err(e) => Err(format!("trap: {}", err_text::<()>(&Err(e)))),
    }
}

async fn ready_launch(h: &Harness, name: &str, symbol: &str) -> ActorId {
    let token = h.launch(name, symbol).await;
    h.buy(token, BUYER, vara(1_000)).await;
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    token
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

async fn graduate_fully(h: &Harness, token: ActorId) {
    for _ in 0..30 {
        if grad(h, token).await == Ok(GradStep::Done) {
            return;
        }
    }
    let info = h.info(token).await;
    core::panic!("never graduated: {:?} {:?} {}", info.state, info.step, info.fail_reason);
}

async fn assert_solvent(h: &Harness) {
    let (balance, liabilities) = (h.program_balance(), h.liabilities().await);
    assert!(balance >= liabilities, "insolvent: balance {balance} < liabilities {liabilities}");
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

/// Sends one launchpad call for `token` from `from` with `gas`, runs three blocks.
fn call_raw_gas(h: &Harness, from: u64, method: &str, token: ActorId, gas: u64) -> Vec<BlockRunResult> {
    let system = h.system();
    system.get_program(h.launchpad_id).unwrap().send_bytes_with_gas(from, encode_call("Launchpad", method, (token,)), gas, 0);
    (0..3).map(|_| system.run_next_block()).collect()
}

fn state_changes(h: &Harness, results: &[BlockRunResult]) -> Vec<(ActorId, LaunchState)> {
    events_named(results, h.launchpad_id, "GraduationStateChanged")
        .iter()
        .map(|e| <(ActorId, LaunchState)>::decode(&mut e.as_slice()).unwrap())
        .collect()
}

fn retries(h: &Harness, results: &[BlockRunResult]) -> Vec<(ActorId, GradStep)> {
    events_named(results, h.launchpad_id, "GraduationRetry")
        .iter()
        .map(|e| <(ActorId, GradStep)>::decode(&mut e.as_slice()).unwrap())
        .collect()
}

// ------------------------------------------------------------------------------- RCA-10

/// Sends `Graduate(token)` through a slow queue (`msgs` messages at 3 Ggas per block), then 101
/// blocks in which nothing runs: longer than the 100-block reply timeout.
fn stall_graduate(h: &Harness, token: ActorId, msgs: u32) {
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    program.send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Graduate", (token,)), 700 * GIGA, 0);
    let (mut processed, mut blocks) = (0u32, 0u32);
    while processed < msgs && blocks < 90 {
        // 4 Ggas a block: every launchpad message must fit in one block's allowance (the
        // ordered tables of the re-check of 2026-12-04 made each about 0.25 Ggas dearer).
        processed += system.run_next_block_with_allowance(4 * GIGA).total_processed;
        blocks += 1;
    }
    for _ in 0..101 {
        system.run_next_block_with_allowance(1);
    }
    system.run_to_block(system.block_height() + 6);
}

/// RCA-10: a `CreatePair` whose reply timed out kept the fee charged, and when the factory had not
/// created the pair the next attempt charged the escrow again: after `graduation_fee / pair_fee`
/// such timeouts the step failed with `Arithmetic`. The fee is now charged to the escrow once per
/// launch; a retry's fee comes out of the operating reserve, never out of anyone's escrow.
#[tokio::test]
async fn rca10_a_create_pair_that_times_out_charges_the_escrow_once() {
    let h = setup().await;
    let system = h.system();
    let token = ready_launch(&h, "Pair Fee", "PFE").await;
    assert_eq!(grad(&h, token).await, Ok(GradStep::FindOrCreatePair));
    let escrow = h.info(token).await.escrow;
    for attempt in 1..=3 {
        stall_graduate(&h, token, 12);
        let info = h.info(token).await;
        assert!(info.fail_reason.contains("timed out"), "attempt {attempt}: {}", info.fail_reason);
        assert!(factory_get_pair(system, h.factory, h.wvara, token).is_zero(), "attempt {attempt}: no pair was created");
        assert!(info.pair_created_by_us, "attempt {attempt}");
        assert_eq!(escrow - info.escrow, vara(PAIR_FEE_VARA), "attempt {attempt}: the escrow paid the pair fee once");
        assert_solvent(&h).await;
    }
    drive_to(&h, token, GradStep::ApproveToken).await;
    let info = h.info(token).await;
    assert!(!info.pair.is_zero());
    assert_eq!(escrow - info.escrow, vara(PAIR_FEE_VARA), "still once after the pair was created");
    graduate_fully(&h, token).await;
    assert_solvent(&h).await;
}

// ------------------------------------------------------------------------------- RCA-11

/// RCA-11: a retry, a caller-side failure, a re-wrap or a trap changed `state` without any event,
/// so an indexer could disagree with the chain until the next real step. Every attempt now sends
/// an event (`GraduationRetry` when it made no progress), and every change of `state` by
/// `Graduate` or `Unwind` sends `GraduationStateChanged` with the new state.
#[tokio::test]
async fn rca11_every_graduation_state_change_has_an_event() {
    let h = setup().await;
    let token = ready_launch(&h, "Event Trail", "EVT").await;
    let id = h.launchpad_id;

    // A retry from Ready (wVARA paused at the wrap): an event, and no state change to report.
    h.set_wvara_paused(true);
    let res = call_raw_gas(&h, KEEPER, "Graduate", token, 700 * GIGA);
    assert_eq!(retries(&h, &res), vec![(token, GradStep::WrapVara)]);
    assert!(state_changes(&h, &res).is_empty());
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    h.set_wvara_paused(false);

    // The first real step: Ready -> Graduating.
    let res = call_raw_gas(&h, KEEPER, "Graduate", token, 700 * GIGA);
    assert_eq!(events_named(&res, id, "GraduationStep").len(), 1);
    assert_eq!(state_changes(&h, &res), vec![(token, LaunchState::Graduating)]);

    // A real failure: Graduating -> Failed. Failing again changes nothing: no second change event.
    drive_to(&h, token, GradStep::ApproveWvara).await;
    h.set_wvara_paused(true);
    let res = call_raw_gas(&h, KEEPER, "Graduate", token, 700 * GIGA);
    assert_eq!(events_named(&res, id, "GraduationFailed").len(), 1);
    assert_eq!(state_changes(&h, &res), vec![(token, LaunchState::Failed)]);
    let res = call_raw_gas(&h, KEEPER, "Graduate", token, 700 * GIGA);
    assert_eq!(events_named(&res, id, "GraduationFailed").len(), 1);
    assert!(state_changes(&h, &res).is_empty());
    h.set_wvara_paused(false);

    // Starved attempts leave the launch Failed and say so with a retry, or (a trap) say nothing
    // and change nothing; never a silent change of state.
    let since = h.info(token).await.failed_since;
    for gas in (10..=60u64).step_by(5) {
        let res = call_raw_gas(&h, BUYER2, "Graduate", token, gas * GIGA);
        let info = h.info(token).await;
        if info.state != LaunchState::Failed {
            assert_eq!(state_changes(&h, &res), vec![(token, info.state)], "{gas} Ggas");
            break;
        }
        assert_eq!(info.failed_since, since, "{gas} Ggas");
        assert!(state_changes(&h, &res).is_empty(), "{gas} Ggas");
        assert!(events_named(&res, id, "GraduationFailed").is_empty(), "{gas} Ggas: a starved call is no failure");
    }

    // Back on track: Failed -> Graduating, then Graduated.
    if h.info(token).await.state == LaunchState::Failed {
        let res = call_raw_gas(&h, KEEPER, "Graduate", token, 700 * GIGA);
        assert_eq!(state_changes(&h, &res), vec![(token, LaunchState::Graduating)]);
    }
    let mut last = Vec::new();
    for _ in 0..20 {
        if h.info(token).await.state == LaunchState::Graduated {
            break;
        }
        last = call_raw_gas(&h, KEEPER, "Graduate", token, 700 * GIGA);
    }
    assert_eq!(state_changes(&h, &last), vec![(token, LaunchState::Graduated)]);

    // An unwind: -> Aborted.
    let other = ready_launch(&h, "Event Unwind", "EVU").await;
    drive_to(&h, other, GradStep::ApproveWvara).await;
    h.set_wvara_paused(true);
    assert!(grad(&h, other).await.is_err());
    h.set_wvara_paused(false);
    h.system().run_to_block(h.info(other).await.failed_since.unwrap() + 1_000);
    let res = call_raw_gas(&h, BUYER, "Unwind", other, 700 * GIGA);
    assert_eq!(events_named(&res, id, "Unwound").len(), 1);
    assert_eq!(state_changes(&h, &res), vec![(other, LaunchState::Aborted)]);
}

// ------------------------------------------------------------------------------- RCD-06

/// RCD-06 (contract part): while wVARA was paused, anyone's `Graduate` failed at `WrapVara` and
/// started the unwind clock; a pause longer than the graduation timeout then turned the listing
/// into an unwind. A wrap refused while wVARA reports itself paused is now a retry: no failure,
/// no clock, and the launch lists once wVARA is resumed.
#[tokio::test]
async fn rcd06_a_wvara_pause_at_the_wrap_starts_no_clock() {
    let h = setup().await;
    let system = h.system();
    let token = ready_launch(&h, "Paused Wrap", "PWR").await;
    h.set_wvara_paused(true);
    for _ in 0..5 {
        // A third party pokes the launch through a pause longer than the 1,000-block timeout.
        let r = h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
        assert!(matches!(r, Ok(Ok(GradStep::WrapVara))), "{}", err_text(&r));
        let info = h.info(token).await;
        assert_eq!((info.state, info.failed_since, info.wrapped), (LaunchState::Ready, None, false));
        system.run_to_block(system.block_height() + 300);
    }
    let unwind = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&unwind).contains("NotUnwindable"), "{}", err_text(&unwind));
    h.set_wvara_paused(false);
    graduate_fully(&h, token).await;
    assert_eq!(h.info(token).await.failed_since, None);
    assert_solvent(&h).await;
}

// ------------------------------------------------------------------------------- OD-3

/// OD-3: a launch that has not deposited its pool `listing_deadline_blocks` after it became
/// `Ready` goes back to its holders. Before the deadline a waiting launch cannot be unwound;
/// from it, no step before the deposit runs and anyone can unwind it, with the whole pool back
/// in the escrow. A launch past the deposit is unaffected and lists. On 5f0d2d6 a launch that
/// never failed could not be unwound at all, however long it waited.
#[tokio::test]
async fn od3_a_launch_that_does_not_list_by_its_deadline_goes_back_to_its_holders() {
    let h = setup().await;
    let system = h.system();
    let waiting = ready_launch(&h, "Never Driven", "NVD").await;
    let wrapped = ready_launch(&h, "Half Driven", "HFD").await;
    drive_to(&h, wrapped, GradStep::ApproveToken).await;
    let deposited = ready_launch(&h, "Deposited", "DPD").await;
    drive_to(&h, deposited, GradStep::BurnLp).await;
    let deadline = h.info(waiting).await.ready_at + LISTING_DEADLINE;
    assert!(h.info(deposited).await.ready_at + LISTING_DEADLINE >= deadline);

    // Each call runs in the next block: these run just before the first deadline.
    system.run_to_block(deadline - 5);
    for t in [waiting, wrapped, deposited] {
        let early = h.svc().unwind(t).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
        assert!(err_text(&early).contains("NotUnwindable"), "{}", err_text(&early));
    }
    system.run_to_block(h.info(deposited).await.ready_at + LISTING_DEADLINE);
    for t in [waiting, wrapped] {
        let late = grad(&h, t).await;
        assert!(late.as_ref().is_err_and(|e| e.contains("ListingDeadlinePassed")), "{late:?}");
        let escrow = h.info(t).await.escrow;
        h.svc().unwind(t).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
        let info = h.info(t).await;
        assert_eq!(info.state, LaunchState::Aborted);
        let back = if t == wrapped { info.pool_vara } else { 0 };
        assert_eq!(info.escrow, escrow + back, "the whole pool is back in the escrow");
    }
    // Past the deposit, the deadline changes nothing.
    let unwind = h.svc().unwind(deposited).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&unwind).contains("NotUnwindable"));
    graduate_fully(&h, deposited).await;
    let held = vft_balance(system, waiting, actor(BUYER));
    let before = h.balance(BUYER);
    h.sell(waiting, BUYER, held).await;
    assert!(h.balance(BUYER) > before);
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), U256::zero());
    assert_solvent(&h).await;
}

/// The listing deadline, the stuck timeout and the pair's settle wait are admin terms behind the
/// 24-hour timelock, bounded, and a live launch keeps the deadline and stuck timeout it was
/// created with.
#[tokio::test]
async fn od3_od4_graduation_terms_are_bounded_timelocked_and_frozen_per_launch() {
    let h = setup().await;
    let admin = |p: sails_rs::client::GtestParams| p.with_actor_id(actor(ADMIN));
    let day = launchpad_app::service::DAY_BLOCKS;
    let terms = |listing_deadline_blocks, stuck_timeout_blocks, pair_settle_blocks| GraduationTerms {
        listing_deadline_blocks,
        stuck_timeout_blocks,
        pair_settle_blocks,
    };
    for (bad, reason) in [
        (terms(599, STUCK_TIMEOUT, PAIR_SETTLE), "listing deadline"),
        (terms(30 * day + 1, STUCK_TIMEOUT, PAIR_SETTLE), "listing deadline"),
        (terms(LISTING_DEADLINE, 1_000, PAIR_SETTLE), "stuck timeout"),
        (terms(LISTING_DEADLINE, 30 * day + 1, PAIR_SETTLE), "stuck timeout"),
        (terms(LISTING_DEADLINE, STUCK_TIMEOUT, 10), "pair settle wait"),
    ] {
        let r = h.svc().queue_change(AdminChange::Graduation(bad)).with_params(admin).await;
        assert!(err_text(&r).contains(reason), "{reason}: {}", err_text(&r));
    }
    let live = h.launch("Live Terms", "LVT").await;
    let id = h.svc().queue_change(AdminChange::Graduation(terms(10 * day, 10 * day, PAIR_SETTLE + 100))).with_params(admin).await.unwrap();
    let early = h.svc().apply_change(id).with_params(admin).await;
    assert!(err_text(&early).contains("ChangeNotReady"), "{}", err_text(&early));
    h.system().run_to_block(h.system().block_height() + ADMIN_DELAY);
    h.svc().apply_change(id).with_params(admin).await.unwrap();
    // An applied change moves `TermsVersion` on (RCF-03): a launch names the new one.
    h.refresh_terms().await;
    let g = h.svc().config().await.unwrap().graduation;
    assert_eq!((g.listing_deadline_blocks, g.stuck_timeout_blocks, g.pair_settle_blocks), (10 * day, 10 * day, PAIR_SETTLE + 100));
    let old = h.info(live).await;
    assert_eq!((old.listing_deadline_blocks, old.stuck_timeout_blocks), (LISTING_DEADLINE, STUCK_TIMEOUT), "the live launch kept its terms");
    let fresh = h.launch("Fresh Terms", "FRT").await;
    let new = h.info(fresh).await;
    assert_eq!((new.listing_deadline_blocks, new.stuck_timeout_blocks), (10 * day, 10 * day));
}
