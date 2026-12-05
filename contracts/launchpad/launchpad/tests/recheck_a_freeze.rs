//! Re-check of 2026-12-04, slice A: `recheck_a_freeze.rs`, inverted (plan 4.3 RCA-02/03, 4.4
//! RCA-06). The re-check's PoCs showed the program-wide wVARA lock as a platform-wide freeze: a
//! cheap `Graduate` on a launch at `AddLiquidity` held the launch lock and the wVARA lock across
//! the block's queue (T1); a deposit whose continuation was starved left `deposit_outstanding`,
//! which refused every other launch (T2); and a trapped `Graduate` turned a `Failed` launch whose
//! timeout had passed into `Graduating`, closing its unwind (T3). They passed on 5f0d2d6.
//!
//! The wVARA lock is gone: the books are pessimistic (an outflow is debited when sent, an inflow
//! credited when its reply comes) and each launch checks only that the shared balance covers the
//! books. A trapped or starved `Graduate` gives the launch back as it found it. The same
//! scenarios now assert that nobody else is refused and nothing is stamped or lost.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::{gtest::BlockRunResult, prelude::*};

const GIGA: u64 = 1_000_000_000;
const ATTACKER: u64 = 77;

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

fn send(h: &Harness, from: u64, method: &str, token: ActorId, gas: u64) -> MessageId {
    h.system().get_program(h.launchpad_id).unwrap().send_bytes_with_gas(
        from,
        encode_call("Launchpad", method, (token,)),
        gas,
        0,
    )
}

/// Text of the reply to `mid` in the given block results (panic text for a trap).
fn reply_text(results: &[BlockRunResult], mid: MessageId) -> String {
    for res in results {
        for log in res.log() {
            if log.reply_to() == Some(mid) {
                return String::from_utf8_lossy(log.payload()).into_owned();
            }
        }
    }
    String::from("<no reply>")
}

/// T1 inverted: a cheap `Graduate` of the attacker's launch at `AddLiquidity`, first in every
/// block, used to refuse every other launch's wrap, deposit and unwind (`WvaraBusy`, 25 of 25
/// blocks for each). Now, at every gas limit the re-check scanned and through the same 25-block
/// attack, no other launch is refused: the unwind goes through, the sold-out launches list, and
/// nothing is stamped on the attacker's launch either.
#[tokio::test]
async fn rca_cheap_graduate_no_longer_blocks_other_launches() {
    let h = setup().await;
    let system = h.system();
    system.mint_to(ATTACKER, vara(100_000));
    let z = unwindable_launch(&h, "Victim Unwind", "VZ").await;
    let w = ready_launch(&h, "Victim Deposit", "VW").await;
    drive_to(&h, w, GradStep::AddLiquidity).await;
    let mut ys = Vec::new();
    for i in 0..6u8 {
        ys.push(ready_launch(&h, &format!("Victim Ready {}", (b'a' + i) as char), &format!("VY{}", (b'A' + i) as char)).await);
    }
    let x = ready_launch(&h, "Attacker Launch", "AX").await;
    drive_to(&h, x, GradStep::AddLiquidity).await;

    // The re-check's scan: the attacker's Graduate(X) at each limit, a victim's step after it.
    for (i, gas) in [30u64, 40, 45, 50, 55, 60, 70].into_iter().enumerate() {
        let y = ys[i.min(4)];
        let before = h.info(y).await;
        let a = send(&h, ATTACKER, "Graduate", x, gas * GIGA);
        let v = send(&h, KEEPER, "Graduate", y, 700 * GIGA);
        let res = vec![system.run_next_block(), system.run_next_block()];
        let (ra, rv) = (reply_text(&res, a), reply_text(&res, v));
        println!("RECHECK T1 scan gas {gas} Ggas: attacker reply '{}' | victim reply '{}'", ra.escape_debug(), rv.escape_debug());
        assert!(!rv.contains("WvaraBusy") && !rv.contains("panicked"), "{gas} Ggas: the victim was refused: {rv}");
        let after = h.info(y).await;
        assert!(after.step != before.step || after.state != before.state, "{gas} Ggas: the victim made no progress");
    }
    let y = ys[5];
    assert_eq!(h.info(y).await.state, LaunchState::Ready);

    // The attack: every block the attacker's message is first; the keeper's and a holder's follow.
    let cheap = 55 * GIGA;
    let blocks = 25u32;
    let before = h.balance(ATTACKER);
    let mut refused = 0u32;
    for _ in 0..blocks {
        let _a = send(&h, ATTACKER, "Graduate", x, cheap);
        let gy = send(&h, KEEPER, "Graduate", y, 700 * GIGA);
        let gw = send(&h, KEEPER, "Graduate", w, 700 * GIGA);
        let uz = send(&h, BUYER, "Unwind", z, 700 * GIGA);
        let res = vec![system.run_next_block()];
        for mid in [gy, gw, uz] {
            refused += reply_text(&res, mid).contains("WvaraBusy") as u32;
        }
    }
    let spent = before - h.balance(ATTACKER);
    let (ix, iy, iw, iz) = (h.info(x).await, h.info(y).await, h.info(w).await, h.info(z).await);
    println!(
        "RECHECK T1 inverted: {blocks} blocks, attacker first with {} Ggas: {refused} victim messages refused; attacker spent {} planck per block; X {:?}/{:?} failed_since {:?}; Y {:?}/{:?}; W {:?}/{:?}; Z {:?}",
        cheap / GIGA,
        spent / blocks as u128,
        ix.state,
        ix.step,
        ix.failed_since,
        iy.state,
        iy.step,
        iw.state,
        iw.step,
        iz.state
    );
    assert_eq!(refused, 0, "no victim message was refused for wVARA");
    assert_eq!(iz.state, LaunchState::Aborted, "the timed-out victim was unwound");
    assert_eq!(iw.state, LaunchState::Graduated, "the victim at AddLiquidity listed");
    assert!(iy.state == LaunchState::Graduated || (iy.state == LaunchState::Graduating && iy.failed_since.is_none()), "{:?}", iy.state);
    assert_eq!(ix.failed_since, None, "the attacker's starved messages stamp nothing");
    assert!(h.program_balance() >= h.liabilities().await);

    // Everybody finishes, the scanned victims and the attacker's launch too.
    for t in ys.iter().copied().chain([x]) {
        graduate_fully(&h, t).await;
    }
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), U256::zero(), "no wVARA left behind");
    assert!(h.program_balance() >= h.liabilities().await);
}

/// One launch at AddLiquidity whose `Graduate` is sent with `gas`; returns the launch after it.
async fn deposit_with_gas(gas: u64) -> (Harness, ActorId, launchpad_client::Launch) {
    let h = setup().await;
    h.system().mint_to(ATTACKER, vara(100_000));
    let x = ready_launch(&h, "Attacker Launch", "AX").await;
    drive_to(&h, x, GradStep::AddLiquidity).await;
    send(&h, ATTACKER, "Graduate", x, gas);
    h.system().run_to_block(h.system().block_height() + 3);
    let info = h.info(x).await;
    (h, x, info)
}

/// T2 inverted: a deposit sent by a `Graduate` whose continuation is starved used to leave
/// `deposit_outstanding`, refusing every other launch until it was resolved. Around the gas limit
/// at which the deposit is first sent, no outcome now stamps the launch, and a bystander's
/// graduation is never refused, with the starved deposit unresolved or while the attacker keeps
/// re-sending cheap `Graduate`s of its own launch. One uncontested call then settles the deposit.
#[tokio::test]
async fn rca_starved_deposit_continuation_blocks_no_other_launch() {
    // Bisect the gas limit between "the deposit is not sent" and "it is sent".
    let (mut lo, mut hi) = (200u64 * GIGA, 700u64 * GIGA);
    while hi - lo > GIGA / 200 {
        let mid = lo + (hi - lo) / 2;
        let (_, _, info) = deposit_with_gas(mid).await;
        assert_eq!(info.failed_since, None, "{mid} gas");
        if info.liquidity_added || info.pre_add_balances.is_some() {
            hi = mid;
        } else {
            lo = mid;
        }
    }
    println!("RECHECK T2: boundary: not sent at {lo} gas, sent at {hi} gas");
    // From the boundary up: every outcome is clean; keep the first that left a deposit pending.
    let mut found = None;
    let mut g = lo;
    for _ in 0..40 {
        let (_, _, info) = deposit_with_gas(g).await;
        assert_eq!(info.failed_since, None, "{g} gas: no clock");
        assert_ne!(info.state, LaunchState::Failed, "{g} gas");
        assert!(!info.lock, "{g} gas: the lock was released");
        if found.is_none() && info.pre_add_balances.is_some() && !info.liquidity_added {
            found = Some(g);
        }
        g += GIGA / 100;
    }
    let Some(g) = found else {
        println!("RECHECK T2: no gas value from {lo} left the deposit unsettled; every outcome was clean");
        return;
    };
    let (h, x, info) = deposit_with_gas(g).await;
    let system = h.system();
    println!(
        "RECHECK T2: Graduate(X) with {g} gas: deposit pending: state {:?}/{:?} snapshot {} lock {} failed_since {:?}",
        info.state, info.step, info.pre_add_balances.is_some(), info.lock, info.failed_since
    );

    // A bystander sells out afterwards; nobody sends anything for X: it graduates regardless.
    let y = ready_launch(&h, "Bystander", "BY").await;
    for _ in 0..6 {
        let r = grad(&h, y).await;
        assert!(!matches!(&r, Err(e) if e.contains("WvaraBusy")), "bystander refused: {r:?}");
    }
    assert_eq!(h.info(y).await.failed_since, None);

    // The attacker re-sends cheap Graduate(X)s ahead of the keeper each block: the bystander
    // is never refused. (X itself may be delayed by its own lock: that delay is priced and
    // bounded by the listing deadline, OD-3.)
    let cheap = 50 * GIGA;
    let mut busy = 0u32;
    for _ in 0..15 {
        let _a = send(&h, ATTACKER, "Graduate", x, cheap);
        let _k = send(&h, KEEPER, "Graduate", x, 700 * GIGA);
        let gy = send(&h, KEEPER, "Graduate", y, 700 * GIGA);
        let res = vec![system.run_next_block()];
        busy += reply_text(&res, gy).contains("WvaraBusy") as u32;
    }
    assert_eq!(busy, 0);
    graduate_fully(&h, y).await;
    graduate_fully(&h, x).await;
    assert_eq!(h.info(x).await.failed_since, None);
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), U256::zero());
    assert!(h.program_balance() >= h.liabilities().await);
}

/// T3 inverted: a cheap `Graduate` that trapped in a continuation turned a `Failed` launch whose
/// timeout had passed into `Graduating`, and `Unwind` answered `NotUnwindable`. Now the trap hook
/// gives the launch back as it found it (RCA-06): at every gas limit up to the one that makes
/// real progress, the launch stays `Failed`, with its clock, unlocked and unwindable.
#[tokio::test]
async fn rca_trapped_graduate_keeps_a_failed_launch_failed_and_unwindable() {
    let h = setup().await;
    let system = h.system();
    system.mint_to(ATTACKER, vara(100_000));
    let z = ready_launch(&h, "Victim Unwind", "VZ").await;
    drive_to(&h, z, GradStep::AddLiquidity).await;
    h.set_wvara_paused(true);
    assert!(grad(&h, z).await.is_err());
    h.set_wvara_paused(false);
    let info = h.info(z).await;
    assert_eq!((info.state, info.step), (LaunchState::Failed, GradStep::AddLiquidity));
    let since = info.failed_since;
    system.run_to_block(since.unwrap() + 1_000);
    let mut attempts = 0u32;
    let mut progressed = None;
    for gas in (20..=250u64).step_by(2) {
        let a = send(&h, ATTACKER, "Graduate", z, gas * GIGA);
        let res = vec![system.run_next_block(), system.run_next_block()];
        let after = h.info(z).await;
        if after.liquidity_added || after.pre_add_balances.is_some() {
            progressed = Some(gas);
            break;
        }
        attempts += 1;
        let reply = reply_text(&res, a);
        assert_eq!(
            (after.state, after.step, after.failed_since, after.lock),
            (LaunchState::Failed, GradStep::AddLiquidity, since, false),
            "{gas} Ggas ('{}'): the launch was not given back as found",
            reply.escape_debug()
        );
    }
    println!("RECHECK T3 inverted: {attempts} starved or trapped attempts left the launch Failed and unlocked; real progress from {progressed:?} Ggas");
    assert!(attempts > 0);
    // Whichever way it went, the launch can be finished: unwound if it is still Failed, else listed.
    if progressed.is_none() {
        h.svc().unwind(z).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
        assert_eq!(h.info(z).await.state, LaunchState::Aborted);
        let held = vft_balance(system, z, actor(BUYER));
        let before = h.balance(BUYER);
        h.sell(z, BUYER, held).await;
        assert!(h.balance(BUYER) > before, "the holder redeems");
    } else {
        graduate_fully(&h, z).await;
    }
    assert!(h.program_balance() >= h.liabilities().await);
}
