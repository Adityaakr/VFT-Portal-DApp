//! Regression tests for the independent review of the audit fixes (2026-12-04,
//! `docs/audit-2026-12-03-fixes.md` section 8). Each test fails on `ae92717`, the head the fixes
//! were first reported complete at, except `r01_…`, which passes there too: it pins the invariant
//! that made R-01 unexploitable.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::prelude::*;

const GIGA: u64 = 1_000_000_000;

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

fn wvara_held(h: &Harness) -> U256 {
    vft_balance(h.system(), h.wvara, h.launchpad_id)
}

async fn assert_solvent(h: &Harness) {
    let (balance, liabilities) = (h.program_balance(), h.liabilities().await);
    assert!(balance >= liabilities, "balance {balance} < liabilities {liabilities}");
}

/// A launch that has wrapped its pool VARA and waits at `FindOrCreatePair`: the shared wVARA a
/// bug would spend.
async fn bystander(h: &Harness) -> (ActorId, U256) {
    let token = ready_launch(h, "Bystander", "BY").await;
    assert_eq!(grad(h, token).await.unwrap(), GradStep::FindOrCreatePair);
    (token, U256::from(h.info(token).await.pool_vara))
}

/// A wrapped launch that failed for real at `ApproveWvara` and whose timeout has passed.
async fn unwindable_launch(h: &Harness, name: &str, symbol: &str) -> ActorId {
    let token = ready_launch(h, name, symbol).await;
    drive_to(h, token, GradStep::ApproveWvara).await;
    h.set_wvara_paused(true);
    assert!(grad(h, token).await.is_err());
    h.set_wvara_paused(false);
    let info = h.info(token).await;
    assert_eq!(info.state, LaunchState::Failed);
    h.system().run_to_block(info.failed_since.unwrap() + 1_000);
    token
}

/// Runs throttled blocks until exactly one queued message has executed.
fn step_one(system: &sails_rs::gtest::System) -> bool {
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
        assert!(allowance < 30 * GIGA, "a message needs more than 30 Ggas in one go");
    }
}

// ------------------------------------------------------------------------------- R-01

/// Queues `payload` for the launchpad behind `hops` forwarding programs (0 = directly).
fn queue_delayed(h: &Harness, proxies: &[ActorId], hops: usize, from: u64, payload: Vec<u8>) {
    let system = h.system();
    if hops == 0 {
        system.get_program(h.launchpad_id).unwrap().send_bytes_with_gas(from, payload, 300 * GIGA, 0);
        return;
    }
    let mut inner = (h.launchpad_id, payload).encode();
    for proxy in proxies[1..hops].iter().rev() {
        inner = (*proxy, inner).encode();
    }
    system.get_program(proxies[0]).unwrap().send_bytes_with_gas(from, inner, 300 * GIGA, 0);
}

/// Two `Unwind`s of one launch race through a congested queue: #1 takes the lock and reads the
/// wVARA balance, #2 arrives `hops` message generations later, and after `before_stall` more
/// messages nothing runs until every lock taken so far has expired. Returns the state after.
struct Race {
    h: Harness,
    token: ActorId,
    by: ActorId,
    by_pool: U256,
    pool: u128,
    escrow_before: u128,
}

async fn race_two_unwinds(hops: usize, before_stall: usize) -> Race {
    let h = setup().await;
    let system = h.system();
    let proxies: Vec<ActorId> = (0..4u64)
        .map(|i| {
            let proxy = sails_rs::gtest::Program::from_binary_with_id(system, 4_000 + i, test_proxy::WASM_BINARY);
            proxy.send_bytes(ADMIN, Vec::<u8>::new());
            system.run_next_block();
            proxy.id()
        })
        .collect();
    let reply_timeout = h.svc().config().await.unwrap().gas.reply_timeout;
    let (by, by_pool) = bystander(&h).await;
    let token = unwindable_launch(&h, "Double Burn", "DB").await;
    let (pool, escrow_before) = {
        let info = h.info(token).await;
        (info.pool_vara, info.escrow)
    };
    let program = system.get_program(h.launchpad_id).unwrap();
    program.send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Unwind", (token,)), 300 * GIGA, 0);
    assert!(step_one(system), "Unwind #1 took the lock");
    queue_delayed(&h, &proxies, hops, BUYER, encode_call("Launchpad", "Unwind", (token,)));
    for _ in 0..before_stall {
        if !step_one(system) {
            break;
        }
    }
    for _ in 0..(3 * (reply_timeout + 1) + 20) {
        system.run_next_block_with_allowance(1);
    }
    system.run_to_block(system.block_height() + 20);
    Race { h, token, by, by_pool, pool, escrow_before }
}

/// R-01: `unwind_wrapped` sent its burn without checking it still held the lock. The review
/// feared that a continuation delayed past its lock's expiry, after a second `Unwind` took over
/// and read the balance, would burn the pool twice, out of the bystander's wVARA. It cannot:
/// gstd answers `Timeout` to a continuation that runs after its await's deadline, and the lock
/// outlives every deadline (`lock_deadline`). This scans every interleaving of the two unwinds
/// and the congestion and checks the invariant directly; the check before the burn is now there
/// as well, so it stays true if an await is added without updating the budget.
#[tokio::test]
async fn r01_late_unwind_continuations_never_burn_twice() {
    for hops in 0..=3usize {
        for before_stall in 1..=6usize {
            let Race { h, token, by, by_pool, pool, escrow_before } = race_two_unwinds(hops, before_stall).await;
            let tag = format!("hops {hops} pre {before_stall}");
            let info = h.info(token).await;
            assert!(info.escrow <= escrow_before + pool, "{tag}: the pool was credited twice");
            assert!(wvara_held(&h) >= by_pool, "{tag}: the bystander's wVARA was spent");
            // Whoever finishes the exit, the pool comes back exactly once.
            if info.state != LaunchState::Aborted {
                let again = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
                assert!(matches!(again, Ok(Ok(()))), "{tag}: {}", err_text(&again));
            }
            let info = h.info(token).await;
            assert_eq!(info.state, LaunchState::Aborted, "{tag}");
            assert!(!info.wrapped, "{tag}");
            assert_eq!(info.escrow, escrow_before + pool, "{tag}: the pool came back once, not twice");
            assert_eq!(wvara_held(&h), by_pool, "{tag}: the bystander's wVARA is untouched");
            assert_solvent(&h).await;
            grad_to_done(&h, by).await;
            assert_eq!(h.info(by).await.state, LaunchState::Graduated, "{tag}: the bystander lists");
            assert_eq!(wvara_held(&h), U256::zero());
            assert_solvent(&h).await;
        }
    }
}

// ------------------------------------------------------------------------------- R-05

/// R-05: an unwind whose burn landed but whose continuation lost its lock leaves the launch
/// `Failed` with its pool unwrapped. `Graduate` then wraps the pool again before going on, and
/// that re-wrap counted as a completed step: it cleared `failed_since`, so the unwind clock
/// started over. Anyone could repeat it each timeout and keep the holders from ever exiting.
/// The re-wrap now puts the launch back exactly where it failed, clock included.
#[tokio::test]
async fn r05_rewrapping_a_half_finished_unwind_keeps_the_unwind_clock() {
    let mut exercised = false;
    'scan: for hops in 0..=3usize {
        for before_stall in 1..=6usize {
            let Race { h, token, by, .. } = race_two_unwinds(hops, before_stall).await;
            let info = h.info(token).await;
            if info.state != LaunchState::Failed || info.wrapped {
                continue;
            }
            exercised = true;
            let tag = format!("hops {hops} pre {before_stall}");
            let (since, failed_step) = (info.failed_since, info.step);
            assert!(since.is_some(), "{tag}");

            let rewrap = grad(&h, token).await;
            let after = h.info(token).await;
            assert_eq!(rewrap, Ok(failed_step), "{tag}: the re-wrap returns to the step that failed");
            assert!(after.wrapped, "{tag}: the pool is wrapped again");
            assert_eq!(after.state, LaunchState::Failed, "{tag}: still failed");
            assert_eq!(after.failed_since, since, "{tag}: the unwind clock was not reset");
            // The timeout has long passed: the exit is open right away.
            let unwind = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
            assert!(matches!(unwind, Ok(Ok(()))), "{tag}: {}", err_text(&unwind));
            assert_eq!(h.info(token).await.state, LaunchState::Aborted, "{tag}");
            assert_solvent(&h).await;
            grad_to_done(&h, by).await;
            assert_eq!(wvara_held(&h), U256::zero(), "{tag}");
            assert_solvent(&h).await;
            break 'scan;
        }
    }
    assert!(exercised, "no interleaving left a half-finished unwind");
}

/// R-05, found by the re-review of the fix: a re-wrap that did not succeed (wVARA paused, or a
/// `Graduate` sent with too little gas to send the mint) left `WrapVara` as the launch's step, so
/// the next call ran it as an ordinary step and its success reset the unwind clock anyway. Every
/// attempt, failed or starved, must leave the failed step and the clock in place.
#[tokio::test]
async fn r05_a_failed_or_starved_rewrap_keeps_the_unwind_clock_too() {
    let mut exercised = false;
    'scan: for hops in 0..=3usize {
        for before_stall in 1..=6usize {
            let Race { h, token, by, .. } = race_two_unwinds(hops, before_stall).await;
            let info = h.info(token).await;
            if info.state != LaunchState::Failed || info.wrapped {
                continue;
            }
            exercised = true;
            let tag = format!("hops {hops} pre {before_stall}");
            let (since, failed_step) = (info.failed_since, info.step);
            let kept = |i: &launchpad_client::Launch, what: &str| {
                assert_eq!(i.failed_since, since, "{tag}: {what}: the unwind clock was reset");
                assert_eq!(i.step, failed_step, "{tag}: {what}: the failed step was forgotten");
            };

            // A re-wrap refused because wVARA is paused: since the re-check (RCD-06) that is a
            // retry, not a failure, and it keeps the failure and its clock all the same.
            h.set_wvara_paused(true);
            assert_eq!(grad(&h, token).await, Ok(failed_step.clone()), "{tag}");
            h.set_wvara_paused(false);
            let i = h.info(token).await;
            kept(&i, "after a refused re-wrap");
            assert_eq!((i.state, i.wrapped), (LaunchState::Failed, false), "{tag}");

            // Re-wraps sent with too little gas, at every level up to one that wraps.
            let system = h.system();
            let program = system.get_program(h.launchpad_id).unwrap();
            let mut gas = GIGA;
            while !h.info(token).await.wrapped {
                assert!(gas < 60 * GIGA, "{tag}: never wrapped");
                program.send_bytes_with_gas(BUYER2, encode_call("Launchpad", "Graduate", (token,)), gas, 0);
                system.run_to_block(system.block_height() + 3);
                let i = h.info(token).await;
                kept(&i, &format!("after a re-wrap with {gas} gas"));
                assert_eq!(i.state, LaunchState::Failed, "{tag}");
                gas += GIGA / 2;
            }
            // The exit is open right away: the timeout has long passed.
            let unwind = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
            assert!(matches!(unwind, Ok(Ok(()))), "{tag}: {}", err_text(&unwind));
            assert_eq!(h.info(token).await.state, LaunchState::Aborted, "{tag}");
            assert_solvent(&h).await;
            grad_to_done(&h, by).await;
            assert_eq!(wvara_held(&h), U256::zero(), "{tag}");
            assert_solvent(&h).await;
            break 'scan;
        }
    }
    assert!(exercised, "no interleaving left a half-finished unwind");
}

// ------------------------------------------------------------------------------- R-02

/// A sold-out launch whose token sorts after wVARA, so the pair pulls the pool's wVARA first.
async fn ready_launch_wvara_token0(h: &Harness, prefix: &str) -> ActorId {
    for i in 0..60u8 {
        let token = h.launch(&format!("{prefix} {}", (b'a' + (i % 26)) as char).repeat(1 + i as usize / 26), "WT").await;
        if h.wvara < token {
            h.buy(token, BUYER, vara(1_000)).await;
            return token;
        }
    }
    core::panic!("no token sorted after wVARA");
}

/// Drives a launch into `Stuck` (the pair kept the pool's wVARA), as in the H-02 test: the deposit
/// runs through a slow queue, then a stall longer than the pair's reply timeout. Returns `None`
/// for a stall position that did not leave the pool in the pair.
async fn stuck_launch(msgs: u32) -> Option<(Harness, ActorId, ActorId, U256)> {
    let h = setup().await;
    let (by, by_pool) = bystander(&h).await;
    let token = ready_launch_wvara_token0(&h, "Stall").await;
    drive_to(&h, token, GradStep::AddLiquidity).await;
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
    for _ in 0..8 {
        let _ = grad(&h, token).await;
        let info = h.info(token).await;
        if format!("{:?}", info.state) == "Stuck" {
            return Some((h, token, by, by_pool));
        }
        if info.state == LaunchState::Graduated {
            return None;
        }
        system.run_to_block(system.block_height() + 1_520);
    }
    None
}

/// R-02: a `Stuck` launch whose pool RivrDEX gave back. The first `Unwind` booked the pool again
/// and sent the burn; if the burn failed (wVARA paused), the next `Unwind` booked it a second
/// time, wrote the pool off and ended `Aborted` with the pool still wrapped. Since the re-check
/// (RCA-04, OD-4) `Unwind` never books a written-off pool: `Reclaim` does, from evidence that it
/// is this launch's. A `Reclaim` whose burn fails books nothing and leaves the pool written off,
/// the next one books it once, and the launch can then be unwound at once.
#[tokio::test]
async fn r02_a_returned_stuck_pool_whose_burn_failed_is_still_reclaimed() {
    let mut exercised = false;
    for msgs in (60..=110).step_by(2) {
        let Some((h, token, by, by_pool)) = stuck_launch(msgs).await else { continue };
        exercised = true;
        let info = h.info(token).await;
        let pool = info.pool_vara;
        assert_eq!(info.pool_written_off, pool, "msgs {msgs}");
        let escrow_before = info.escrow;
        // RivrDEX's admin gives the pool back out of the pair.
        h.rivrdex_refund_pool(info.pair, pool);

        h.set_wvara_paused(true);
        let first = h.svc().reclaim(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
        assert!(!matches!(first, Ok(Ok(_))), "msgs {msgs}: the burn cannot land while wVARA is paused");
        h.set_wvara_paused(false);
        let i = h.info(token).await;
        assert_eq!((i.state, i.pool_written_off, i.escrow), (LaunchState::Stuck, pool, escrow_before), "msgs {msgs}: nothing booked");

        let second = h.svc().reclaim(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
        assert_eq!(second.as_ref().ok().and_then(|r| r.as_ref().ok()), Some(&pool), "msgs {msgs}: {}", err_text(&second));
        let again = h.svc().reclaim(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
        assert!(err_text(&again).contains("NotReclaimable"), "msgs {msgs}: booked once: {}", err_text(&again));
        // Reclaimed in full: no need to wait out the stuck timeout.
        h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
        let after = h.info(token).await;
        assert_eq!(after.state, LaunchState::Aborted, "msgs {msgs}");
        assert!(!after.wrapped, "msgs {msgs}: Aborted with the pool still wrapped");
        assert_eq!(after.escrow, escrow_before + pool, "msgs {msgs}: the returned pool is back in escrow");
        assert_eq!(wvara_held(&h), by_pool, "msgs {msgs}: only the bystander's wVARA is left");
        assert_solvent(&h).await;
        grad_to_done(&h, by).await;
        assert_eq!(wvara_held(&h), U256::zero());
        assert_solvent(&h).await;
        break;
    }
    assert!(exercised, "no stall position left the pool in the pair: the Stuck path was not exercised");
}
