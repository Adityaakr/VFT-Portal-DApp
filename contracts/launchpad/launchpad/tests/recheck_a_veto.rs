//! Re-check of 2026-12-04, slice A: `recheck_a_veto.rs`, inverted (plan 4.4 RCA-01, RCA-05; OD-3).
//!
//! The PoCs showed that a third party could make the launch's own, fully funded step fail for
//! real: RivrDEX's pair refuses `AddLiquidity` with `AnotherTxInProgress` while any other
//! liquidity call is in flight, and pauses its LP token meanwhile; anyone can start one with a
//! dust `AddLiquidity`, timed through forwarding programs. At `AddLiquidity` that stamped the
//! unwind clock and forced an unwind after the timeout; at `BurnLp` it kept the launch `Failed`
//! with no exit at all. They passed on 5f0d2d6.
//!
//! Now a refused deposit is settled by the next call and a refused LP burn is deferred: neither
//! is the launch's failure, so no clock starts. What the attacker can still buy is delay, priced
//! per keeper attempt and bounded by the listing deadline counted from `Ready` (OD-3). The same
//! collisions now assert exactly that.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::{gtest::BlockRunResult, prelude::*};

const GIGA: u64 = 1_000_000_000;
const ATTACKER: u64 = 77;
const TIMEOUT: u32 = 600;

async fn grad(h: &Harness, token: ActorId) -> Result<GradStep, String> {
    match h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await {
        Ok(Ok(step)) => Ok(step),
        Ok(Err(e)) => Err(format!("{e:?}")),
        Err(e) => Err(format!("trap: {}", err_text::<()>(&Err(e)))),
    }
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

const WORDS: [&str; 24] = [
    "Maple", "Birch", "Cedar", "Willow", "Aspen", "Rowan", "Hazel", "Linden", "Poplar", "Spruce", "Larch", "Alder",
    "Beech", "Elder", "Holly", "Juniper", "Myrtle", "Olive", "Quince", "Sorrel", "Thistle", "Violet", "Yarrow", "Zinnia",
];

/// A sold-out launch whose token sorts after wVARA (`wvara_first`) or before it.
async fn ready_launch_sorted(h: &Harness, wvara_first: bool) -> ActorId {
    for word in WORDS {
        let token = h.launch(&format!("{word} Coin"), &word[..4].to_uppercase()).await;
        if (h.wvara < token) == wvara_first {
            h.buy(token, BUYER, vara(1_000)).await;
            assert_eq!(h.info(token).await.state, LaunchState::Ready);
            return token;
        }
    }
    core::panic!("no token with the wanted order");
}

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

struct Rig {
    h: Harness,
    x: ActorId,
    pair: ActorId,
    proxies: Vec<ActorId>,
}

const DUST: u32 = 1_000;

/// A victim launch at `step` and the attacker's forwarding programs, each holding 1000 planck of
/// wVARA with the pair approved for it. `listing_deadline` as in the launch's terms.
async fn rig(wvara_first: bool, step: GradStep, listing_deadline: u32) -> Rig {
    let h = setup_with(|c| {
        c.graduation_timeout_blocks = TIMEOUT;
        c.graduation.listing_deadline_blocks = listing_deadline;
    })
    .await;
    let system = h.system();
    system.mint_to(ATTACKER, vara(100_000));
    let x = ready_launch_sorted(&h, wvara_first).await;
    drive_to(&h, x, step).await;
    let pair = h.info(x).await.pair;
    let proxies: Vec<ActorId> = (0..34u64)
        .map(|i| {
            let proxy = sails_rs::gtest::Program::from_binary_with_id(system, 4_000 + i, test_proxy::WASM_BINARY);
            proxy.send_bytes(ATTACKER, Vec::<u8>::new());
            system.run_next_block();
            proxy.id()
        })
        .collect();
    call_raw(system, h.wvara, ATTACKER, encode_call("VftNativeExchange", "Mint", ()), vara(1));
    for p in &proxies {
        call_raw(system, h.wvara, ATTACKER, encode_call("Vft", "Transfer", (*p, U256::from(DUST))), 0);
        let approve = encode_call("Vft", "Approve", (pair, U256::MAX));
        system.get_program(*p).unwrap().send_bytes(ATTACKER, (h.wvara, approve).encode());
        system.run_next_block();
    }
    Rig { h, x, pair, proxies }
}

/// Queues the attacker's dust `Pair.AddLiquidity` behind `hops` forwarding programs.
fn queue_collider(r: &Rig, hops: usize) -> MessageId {
    let dust = U256::from(DUST);
    let call = encode_call("Pair", "AddLiquidity", (dust, dust, U256::zero(), U256::zero(), u64::MAX));
    let mut inner = (r.pair, call).encode();
    for proxy in r.proxies[1..hops].iter().rev() {
        inner = (*proxy, inner).encode();
    }
    r.h.system().get_program(r.proxies[0]).unwrap().send_bytes_with_gas(ATTACKER, inner, 745 * GIGA, 0)
}

fn queue_graduate(h: &Harness, from: u64, token: ActorId) -> MessageId {
    h.system().get_program(h.launchpad_id).unwrap().send_bytes_with_gas(
        from,
        encode_call("Launchpad", "Graduate", (token,)),
        700 * GIGA,
        0,
    )
}

/// One block: the keeper's funded `Graduate(X)` first, the attacker's delayed dust deposit after
/// it, at every delay the re-check scanned. Asserts no outcome is a failure; returns the delays
/// at which the pair refused the keeper's deposit (it still does: that is RivrDEX's behaviour).
async fn scan(wvara_first: bool) -> Vec<usize> {
    let mut refused = Vec::new();
    for hops in 8..=32usize {
        let r = rig(wvara_first, GradStep::AddLiquidity, LISTING_DEADLINE).await;
        let system = r.h.system();
        let k = queue_graduate(&r.h, KEEPER, r.x);
        queue_collider(&r, hops);
        let res = vec![system.run_next_block(), system.run_next_block(), system.run_next_block()];
        let info = r.h.info(r.x).await;
        let reply = reply_text(&res, k);
        println!(
            "RECHECK V scan wvara_first {wvara_first} hops {hops}: X {:?}/{:?} added {} snapshot {} failed_since {:?} | keeper reply '{}'",
            info.state,
            info.step,
            info.liquidity_added,
            info.pre_add_balances.is_some(),
            info.failed_since,
            reply.escape_debug().to_string().chars().take(90).collect::<String>()
        );
        assert_ne!(info.state, LaunchState::Failed, "hops {hops}: the pair's refusal failed the launch");
        assert_eq!(info.failed_since, None, "hops {hops}: an unwind clock started");
        if !info.liquidity_added {
            refused.push(hops);
            // The refused deposit is settled by the next call and the launch then lists.
            graduate_fully(&r.h, r.x).await;
        }
    }
    refused
}

/// RCA-01 at `AddLiquidity`, inverted: at every delay the pair's refusal leaves the launch
/// `Graduating` with no clock (before: `Failed`, clock stamped), and the next calls list it.
#[tokio::test]
async fn rcv_third_party_pair_collision_no_longer_fails_the_launch() {
    let refused = scan(true).await;
    println!("RECHECK V inverted: the pair refused the keeper's deposit at hop counts {refused:?}; none was a failure");
    assert!(!refused.is_empty(), "no delay made the pair refuse the deposit: the scenario was not exercised");
}

/// A dust delay at which the pair refuses the keeper's deposit.
async fn colliding_hops() -> usize {
    for hops in [14usize, 16, 18, 12, 20, 10, 22] {
        let r = rig(true, GradStep::AddLiquidity, LISTING_DEADLINE).await;
        let system = r.h.system();
        queue_graduate(&r.h, KEEPER, r.x);
        queue_collider(&r, hops);
        for _ in 0..3 {
            system.run_next_block();
        }
        if !r.h.info(r.x).await.liquidity_added {
            return hops;
        }
    }
    core::panic!("no colliding delay found");
}

/// One block of the veto: the keeper's `Graduate(X)` first, a bystander's after it, and the
/// attacker's dust call last when the keeper's call is a deposit attempt. Returns whether the
/// attempt was a deposit, and whether the bystander was refused.
async fn veto_block(r: &Rig, hops: usize, y: ActorId) -> (bool, bool) {
    let (h, x) = (&r.h, r.x);
    let deposit_attempt = h.info(x).await.pre_add_balances.is_none();
    queue_graduate(h, KEEPER, x);
    let b = queue_graduate(h, KEEPER, y);
    if deposit_attempt {
        queue_collider(r, hops);
    }
    let res = vec![h.system().run_next_block()];
    let refused = reply_text(&res, b).contains("WvaraBusy");
    (deposit_attempt, refused)
}

/// The veto with a keeper that retries every block with full gas, past the old 600-block
/// timeout: before, the launch was unwound at the timeout. Now no clock runs, nobody can unwind
/// it, a bystander lists meanwhile, and the launch lists as soon as the attacker stops.
#[tokio::test]
async fn rcv_collision_on_every_attempt_no_longer_forces_an_unwind() {
    let hops = colliding_hops().await;
    let r = rig(true, GradStep::AddLiquidity, LISTING_DEADLINE).await;
    let (h, x) = (&r.h, r.x);
    let system = h.system();
    let y = {
        let t = h.launch("Bystander", "BYS").await;
        h.buy(t, BUYER, vara(1_000)).await;
        t
    };
    let before = h.balance(ATTACKER);
    let start = system.block_height();
    let (mut deposits, mut bystander_refused) = (0u32, 0u32);
    while system.block_height() < start + TIMEOUT + 50 {
        let (deposit, refused) = veto_block(&r, hops, y).await;
        deposits += deposit as u32;
        bystander_refused += refused as u32;
        let info = h.info(x).await;
        assert!(!info.liquidity_added, "the attacker missed a deposit: the veto did not hold");
        assert_eq!((info.failed_since, info.state == LaunchState::Failed), (None, false), "a failure was stamped");
    }
    let spent = before - h.balance(ATTACKER);
    println!(
        "RECHECK V veto inverted (hops {hops}): {} blocks, {deposits} deposit attempts refused by the pair, no failure; attacker spent {} planck per refused attempt; bystander refused {bystander_refused} times, now {:?}",
        system.block_height() - start,
        spent / deposits.max(1) as u128,
        h.info(y).await.state
    );
    assert_eq!(bystander_refused, 0);
    assert_eq!(h.info(y).await.state, LaunchState::Graduated, "the bystander listed meanwhile");
    let unwind = h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(ATTACKER))).await;
    assert!(err_text(&unwind).contains("NotUnwindable"), "{}", err_text(&unwind));
    // The attacker stops: the launch lists.
    graduate_fully(h, x).await;
    let info = h.info(x).await;
    assert_eq!((info.state, info.failed_since), (LaunchState::Graduated, None));
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), U256::zero());
    assert!(h.program_balance() >= h.liabilities().await);
}

/// The veto kept up for good: the listing deadline bounds it (OD-3). Past the deadline nobody
/// can start another deposit, the launch is unwound and every holder redeems the whole escrow.
#[tokio::test]
async fn rcv_a_veto_kept_up_ends_at_the_listing_deadline() {
    const DEADLINE: u32 = 1_200;
    let hops = colliding_hops().await;
    let r = rig(true, GradStep::AddLiquidity, DEADLINE).await;
    let (h, x) = (&r.h, r.x);
    let system = h.system();
    let y = {
        let t = h.launch("Bystander", "BYS").await;
        h.buy(t, BUYER, vara(1_000)).await;
        t
    };
    let deadline = h.info(x).await.ready_at + DEADLINE;
    let early = h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    assert!(err_text(&early).contains("NotUnwindable"));
    let mut deposits = 0u32;
    while system.block_height() < deadline {
        let (deposit, refused) = veto_block(&r, hops, y).await;
        deposits += deposit as u32;
        assert!(!refused);
        let info = h.info(x).await;
        assert!(!info.liquidity_added && info.failed_since.is_none());
    }
    // A deposit still pending is settled; then the steps before the deposit are closed.
    for _ in 0..3 {
        if h.info(x).await.pre_add_balances.is_none() {
            break;
        }
        let _ = grad(h, x).await;
    }
    let late = grad(h, x).await;
    assert!(late.as_ref().is_err_and(|e| e.contains("ListingDeadlinePassed")), "{late:?}");
    let escrow = h.info(x).await.escrow;
    h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    let info = h.info(x).await;
    println!(
        "RECHECK V deadline: {deposits} refused deposits, then at block {} (deadline {deadline}) Unwind -> {:?}, escrow {} -> {} (pool {})",
        system.block_height(),
        info.state,
        escrow,
        info.escrow,
        info.pool_vara
    );
    assert_eq!(info.state, LaunchState::Aborted);
    assert_eq!(info.escrow, escrow + info.pool_vara, "the whole pool came back to the escrow");
    let held = vft_balance(system, x, actor(BUYER));
    let before = h.balance(BUYER);
    h.sell(x, BUYER, held).await;
    assert!(h.balance(BUYER) > before);
    graduate_fully(h, y).await;
    assert!(h.program_balance() >= h.liabilities().await);
}

/// RCA-05 inverted: the same collision at `BurnLp`, one or two dust calls. Before, it made the LP
/// transfer fail for real (`Failed`, no exit) or deferred the burn. Now it never fails the
/// launch: the burn goes through or is deferred, the launch lists, and `BurnDeferredLp` then
/// sends the LP to the dead address.
#[tokio::test]
async fn rcv_collision_at_burn_lp_never_fails_and_the_burn_completes() {
    let mut deferred_at = Vec::new();
    for (h1, h2) in [(2usize, 0usize), (3, 0), (2, 4), (2, 5), (2, 6), (2, 7), (3, 5), (3, 6), (3, 7), (3, 8)] {
        let r = rig(true, GradStep::BurnLp, LISTING_DEADLINE).await;
        let (h, x) = (&r.h, r.x);
        let system = h.system();
        let k = queue_graduate(h, KEEPER, x);
        queue_collider(&r, h1);
        if h2 != 0 {
            queue_collider(&r, h2);
        }
        let res = vec![system.run_next_block(), system.run_next_block(), system.run_next_block()];
        let info = h.info(x).await;
        println!(
            "RECHECK V burn hops ({h1},{h2}): X {:?}/{:?} lp_burn_deferred {} lp_burned {} failed_since {:?} | keeper reply '{}'",
            info.state,
            info.step,
            info.lp_burn_deferred,
            info.lp_burned,
            info.failed_since,
            reply_text(&res, k).escape_debug().to_string().chars().take(60).collect::<String>()
        );
        assert_ne!(info.state, LaunchState::Failed, "({h1},{h2})");
        assert_eq!(info.failed_since, None, "({h1},{h2})");
        graduate_fully(h, x).await;
        let done = h.info(x).await;
        assert!(!query::<bool>(system, x, "Vft", "TransfersLocked", ()), "({h1},{h2}): transfers open");
        if done.lp_burn_deferred {
            deferred_at.push((h1, h2));
            system.run_to_block(system.block_height() + 30);
            let lp = h.svc().burn_deferred_lp(x).with_params(|p| p.with_actor_id(actor(BUYER))).await;
            assert!(matches!(lp, Ok(Ok(_))), "({h1},{h2}): {}", err_text(&lp));
        }
        let done = h.info(x).await;
        assert!(!done.lp_burn_deferred && !done.lp_burned.is_zero(), "({h1},{h2})");
        assert_eq!(vft_balance(system, r.pair, h.launchpad_id), U256::zero(), "({h1},{h2}): no LP left in the launchpad");
        assert!(h.program_balance() >= h.liabilities().await);
    }
    println!("RECHECK V burn inverted: the burn was deferred at {deferred_at:?}, never failed, and always completed");
    assert!(!deferred_at.is_empty(), "no collision reached the LP burn: the scenario was not exercised");
}

/// RCA-01 at `BurnLp`, inverted: 40 funded keeper attempts each answered by a dust call used to
/// keep the launch `Failed` at `BurnLp`, transfer-locked, with sells closed and no unwind. Now
/// the first collision defers the burn and the launch lists; the collisions that follow cannot
/// touch it, and the deferred burn completes once they stop.
#[tokio::test]
async fn rcv_collision_at_burn_lp_cannot_keep_holders_locked() {
    let r = rig(true, GradStep::BurnLp, LISTING_DEADLINE).await;
    let (h, x) = (&r.h, r.x);
    let system = h.system();
    let attempts = 40u32;
    let mut failed = 0u32;
    let mut listed_after = None;
    for i in 0..attempts {
        queue_graduate(h, KEEPER, x);
        queue_collider(&r, 2);
        system.run_next_block();
        system.run_next_block();
        let info = h.info(x).await;
        failed += (info.state == LaunchState::Failed) as u32;
        if info.state == LaunchState::Graduated && listed_after.is_none() {
            listed_after = Some(i + 1);
        }
        system.run_to_block(system.block_height() + 30);
    }
    let info = h.info(x).await;
    let locked: bool = query(system, x, "Vft", "TransfersLocked", ());
    println!(
        "RECHECK V burn-freeze inverted: {failed}/{attempts} attempts left the launch Failed; listed after {listed_after:?} attempts; deferred {}; transfers locked {locked}",
        info.lp_burn_deferred
    );
    assert_eq!(failed, 0);
    assert_eq!(info.state, LaunchState::Graduated);
    assert!(!locked, "holders can move their tokens");
    if info.lp_burn_deferred {
        h.svc().burn_deferred_lp(x).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    }
    assert_eq!(vft_balance(system, r.pair, h.launchpad_id), U256::zero());
    assert!(h.program_balance() >= h.liabilities().await);
}
