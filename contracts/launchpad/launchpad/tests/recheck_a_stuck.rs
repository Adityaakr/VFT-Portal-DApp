//! Re-check of 2026-12-04, slice A: `recheck_a_stuck.rs`, inverted (plan 4.3 RCA-03, 5.1 RCA-04,
//! OD-4). The `Stuck` path (H-02) end to end, with the stall of `audit_mythos_p2b_stall.rs` (a
//! deposit sent through a slow queue, then more blocks without processing than the pair's own
//! reply timeout). The PoCs showed, on 5f0d2d6:
//!   S1: while the launch waited out the settle window (3013 blocks), its outstanding deposit
//!       refused every other launch's wrap, deposit and unwind;
//!   S2: the write-off was final: wVARA that RivrDEX returned after the unwind never reached the
//!       holders;
//!   S3: with two launches `Stuck`, the one unwound first took the other's returned pool (R-03).
//!
//! Now nothing else waits on a `Stuck` launch, the pool is written off for `Reclaim`, which books
//! it whenever it comes back (into the escrow, or after the unwind into a pot every redeemed
//! token shares), and `Reclaim` books a returned pool only for the launch whose pair gave it up.
//! RivrDEX's return is the real one: its admin's `SetLock` + `RecoverPaused` on the pair.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::prelude::*;

const GIGA: u64 = 1_000_000_000;
const WORDS: [&str; 26] = [
    "Maple", "Birch", "Cedar", "Willow", "Aspen", "Rowan", "Hazel", "Linden", "Poplar", "Spruce", "Larch", "Alder", "Beech",
    "Elder", "Holly", "Juniper", "Myrtle", "Olive", "Quince", "Sorrel", "Thistle", "Violet", "Yarrow", "Zinnia", "Fennel", "Garnet",
];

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

fn wvara_held(h: &Harness) -> U256 {
    vft_balance(h.system(), h.wvara, h.launchpad_id)
}

async fn reclaim(h: &Harness, token: ActorId) -> Result<u128, String> {
    match h.svc().reclaim(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await {
        Ok(Ok(amount)) => Ok(amount),
        other => Err(err_text(&other)),
    }
}

/// Sends `token`'s deposit step through a slow queue and stalls it past the pair's timeout.
/// True when the pair then holds the pool's wVARA with no liquidity minted to the launchpad.
async fn stall_deposit(h: &Harness, token: ActorId, msgs: u32) -> bool {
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
    let info = h.info(token).await;
    let in_pair = vft_balance(system, h.wvara, info.pair);
    let lp = vft_balance(system, info.pair, h.launchpad_id);
    !info.liquidity_added && lp.is_zero() && in_pair == U256::from(info.pool_vara)
}

/// A harness with one launch whose pool the pair kept, plus a bystander at AddLiquidity and one
/// that is Ready. `None` when this stall position did not strand the pool.
async fn stranded(msgs: u32) -> Option<(Harness, ActorId, ActorId, ActorId)> {
    let h = setup().await;
    let by = ready_launch(&h, "Bystander", "BYS").await;
    drive_to(&h, by, GradStep::AddLiquidity).await;
    let by2 = ready_launch(&h, "Second Bystander", "BYT").await;
    let x = ready_launch(&h, "Stalled", "STD").await;
    drive_to(&h, x, GradStep::AddLiquidity).await;
    if stall_deposit(&h, x, msgs).await {
        Some((h, x, by, by2))
    } else {
        None
    }
}

/// Keeps calling `Graduate(token)` until the launch is parked as `Stuck`.
async fn park(h: &Harness, token: ActorId) {
    let system = h.system();
    for _ in 0..20 {
        let _ = grad(h, token).await;
        if h.info(token).await.state == LaunchState::Stuck {
            return;
        }
        system.run_to_block(system.block_height() + 100);
    }
    core::panic!("never parked: {:?}", h.info(token).await.state);
}

/// S1 and S2 inverted. S1: while the stalled launch waits for its pair to settle, the two
/// bystanders are never refused and both list; the launch parks as `Stuck` and stamps no other
/// launch. S2: anyone unwinds it after `stuck_timeout_blocks`; a holder redeems part of its
/// tokens; RivrDEX then gives the pool back; `Reclaim` books it once, and the holder gets its
/// share of the returned pool for what it redeemed before and after.
#[tokio::test]
async fn rcs_s1_s2_a_stuck_launch_blocks_nobody_and_a_returned_pool_reaches_the_holders() {
    let mut found = None;
    for msgs in (60..=110).step_by(2) {
        if let Some(s) = stranded(msgs).await {
            found = Some((msgs, s));
            break;
        }
    }
    let (msgs, (h, x, by, by2)) = found.expect("a stall position strands the pool in the pair");
    let system = h.system();
    let info = h.info(x).await;
    let pool = info.pool_vara;
    let sent_at = info.deposit_sent_at;
    println!(
        "RECHECK S1 (msgs {msgs}): X {:?}/{:?} snapshot {} failed_since {:?}; pair holds {} wVARA (pool {pool}); deposit sent at block {sent_at}, now {}",
        info.state,
        info.step,
        info.pre_add_balances.is_some(),
        info.failed_since,
        vft_balance(system, h.wvara, info.pair),
        system.block_height()
    );

    // S1: the bystanders go first, while X is unresolved: never refused, both list.
    for t in [by, by2] {
        for _ in 0..30 {
            match grad(&h, t).await {
                Ok(GradStep::Done) => break,
                Err(e) => assert!(!e.contains("WvaraBusy"), "a bystander was refused: {e}"),
                Ok(_) => {}
            }
        }
        assert_eq!(h.info(t).await.state, LaunchState::Graduated);
    }
    assert!(h.info(x).await.state != LaunchState::Stuck, "X was not parked by the bystanders' calls");
    park(&h, x).await;
    let parked = h.info(x).await;
    println!(
        "RECHECK S1 inverted: both bystanders listed while X was unresolved; X parked as Stuck at block {}, {} blocks after its deposit (settle wait {PAIR_SETTLE}); written off {}",
        system.block_height(),
        system.block_height() - sent_at,
        parked.pool_written_off
    );
    assert_eq!(parked.pool_written_off, pool);
    assert!(system.block_height() - sent_at >= PAIR_SETTLE);
    assert!(h.program_balance() >= h.liabilities().await);

    // Nothing to reclaim while the pair still holds the pool; no unwind before the stuck timeout.
    assert!(reclaim(&h, x).await.unwrap_err().contains("NotReclaimable"));
    let early = h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&early).contains("NotUnwindable"));

    // S2: anyone unwinds X at its stuck timeout; the pool is written off for now.
    system.run_to_block(parked.failed_since.unwrap() + STUCK_TIMEOUT);
    h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
    let ax = h.info(x).await;
    assert_eq!(ax.state, LaunchState::Aborted);
    assert!(ax.escrow < pool / 100);
    // The holder redeems half before RivrDEX gives anything back.
    let holder_tokens = vft_balance(system, x, actor(BUYER));
    let mut redeemed = h.sell(x, BUYER, holder_tokens / 2).await.vara;

    // RivrDEX's admin gives the pool back out of the pair; anyone books it, once.
    h.rivrdex_refund_pool(ax.pair, pool);
    assert_eq!(reclaim(&h, x).await, Ok(pool));
    assert!(reclaim(&h, x).await.unwrap_err().contains("NotReclaimable"), "booked once");
    let rx = h.info(x).await;
    assert_eq!((rx.reclaimed, rx.pool_written_off), (pool, 0));
    // The holder's share of the returned pool for the half it already redeemed...
    let first = h.svc().claim_reclaimed(x).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    // ...then it redeems the rest and claims again.
    redeemed += h.sell(x, BUYER, holder_tokens - holder_tokens / 2).await.vara;
    let second = h.svc().claim_reclaimed(x).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    println!(
        "RECHECK S2 inverted: Unwind at the stuck timeout, escrow {}; RivrDEX returned {pool}; Reclaim booked it; the holder of all {} tokens redeemed {redeemed} and claimed {first} + {second}; launchpad wVARA now {}",
        ax.escrow,
        holder_tokens / U256::from(TOKEN),
        wvara_held(&h)
    );
    assert!(redeemed.abs_diff(ax.escrow) <= 2, "the escrow reached the holder");
    assert!((first + second).abs_diff(pool) <= 2, "the holder of every token gets the whole returned pool");
    let nothing = h.svc().claim_reclaimed(x).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    assert!(err_text(&nothing).contains("NothingToClaim"));
    assert_eq!(wvara_held(&h), U256::zero(), "no wVARA stranded in the launchpad");
    assert!(h.program_balance() >= h.liabilities().await);
}

/// S3 inverted (the developers' R-03): two launches `Stuck`; RivrDEX gives back the pool of the
/// SECOND one. Before, whoever unwound the first launch first took it. Now `Reclaim` of the first
/// launch is refused (its own pair still holds its pool), `Reclaim` of the second books it, and
/// each unwind keeps to its own escrow.
#[tokio::test]
async fn rcs_s3_a_returned_pool_goes_to_its_own_launch() {
    let mut done = false;
    'outer: for msgs in (60..=110).step_by(2) {
        let Some((h, a, by, by2)) = stranded(msgs).await else { continue };
        let system = h.system();
        park(&h, a).await;
        for t in [by, by2] {
            graduate_fully(&h, t).await;
        }
        for msgs2 in (60..=110).step_by(2) {
            let word = WORDS[((msgs2 - 60) / 2) as usize % WORDS.len()];
            let b = ready_launch(&h, &format!("{word} Token"), &word[..4].to_uppercase()).await;
            drive_to(&h, b, GradStep::AddLiquidity).await;
            if !stall_deposit(&h, b, msgs2).await {
                // It listed or was refunded: finish it and try another position.
                for _ in 0..30 {
                    if grad(&h, b).await == Ok(GradStep::Done) {
                        break;
                    }
                }
                continue;
            }
            park(&h, b).await;
            let (ia, ib) = (h.info(a).await, h.info(b).await);
            // RivrDEX returns B's pool (it names B); A's stays in A's pair.
            h.rivrdex_refund_pool(ib.pair, ib.pool_vara);
            let ra = reclaim(&h, a).await;
            assert!(ra.as_ref().is_err_and(|e| e.contains("NotReclaimable")), "A took B's pool: {ra:?}");
            assert_eq!(reclaim(&h, b).await, Ok(ib.pool_vara));
            // B is whole again and can be unwound at once; A waits out its stuck timeout.
            h.svc().unwind(b).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
            system.run_to_block(ia.failed_since.unwrap() + STUCK_TIMEOUT);
            h.svc().unwind(a).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
            let (fa, fb) = (h.info(a).await, h.info(b).await);
            println!(
                "RECHECK S3 inverted (msgs {msgs},{msgs2}): RivrDEX returned B's pool {}; Reclaim(A) refused; Reclaim(B) booked it; A escrow {} -> {} (written off {}), B escrow {} -> {}",
                ib.pool_vara, ia.escrow, fa.escrow, fa.pool_written_off, ib.escrow, fb.escrow
            );
            assert_eq!(fa.escrow, ia.escrow, "A booked nothing of B's pool");
            assert_eq!(fa.pool_written_off, ia.pool_vara, "A's own pool is still owed to A");
            assert_eq!(fb.escrow, ib.escrow + ib.pool_vara, "B's holders get their returned pool");
            assert!(h.program_balance() >= h.liabilities().await);
            // A's pool comes back later: A's holders get it too.
            h.rivrdex_refund_pool(ia.pair, ia.pool_vara);
            assert_eq!(reclaim(&h, a).await, Ok(ia.pool_vara));
            assert_eq!(h.info(a).await.reclaimed, ia.pool_vara);
            assert_eq!(wvara_held(&h), U256::zero());
            assert!(h.program_balance() >= h.liabilities().await);
            done = true;
            break 'outer;
        }
    }
    assert!(done, "could not get two launches Stuck at once");
}

/// A donation of the pool's size while the launch's own pair still holds its pool. Until G5-A2
/// `Reclaim` booked only wVARA that left the pair, so a gift was never booked, nor was a pool
/// that came back by another route, nor one returned while a third party's wVARA stayed in the
/// pair (G5-A2: stranded for good). Now it also books the launchpad's wVARA above its books and
/// above every other launch's written-off pool: with no other pool written off, that can be no
/// other launch's, so it reaches this launch's holders (a gift at worst, at the giver's cost).
/// With another pool written off it is not booked (`g5_attacks::g5_a2_*`). Once booked, the
/// pool the pair still holds is owed to nobody: returned later, it is not booked twice.
#[tokio::test]
async fn rcs_a_donation_is_booked_only_above_other_written_off_pools() {
    let mut found = None;
    for msgs in (60..=110).step_by(2) {
        if let Some(s) = stranded(msgs).await {
            found = Some(s);
            break;
        }
    }
    let (h, x, _, _) = found.expect("a stall position strands the pool in the pair");
    let system = h.system();
    park(&h, x).await;
    let before = h.info(x).await;
    let pool = before.pool_vara;
    call_raw(system, h.wvara, BUYER2, encode_call("VftNativeExchange", "Mint", ()), pool);
    call_raw(system, h.wvara, BUYER2, encode_call("Vft", "Transfer", (h.launchpad_id, U256::from(pool))), 0);
    let r = reclaim(&h, x).await;
    assert_eq!(r, Ok(pool), "no other pool is written off: the surplus is booked to this launch");
    let info = h.info(x).await;
    assert_eq!((info.state, info.pool_written_off, info.escrow), (LaunchState::Stuck, 0, before.escrow + pool));
    assert!(h.program_balance() >= h.liabilities().await);
    // RivrDEX returns the pool the pair kept: nothing is owed any more, nothing is booked twice.
    h.rivrdex_refund_pool(before.pair, pool);
    let again = reclaim(&h, x).await;
    assert!(again.as_ref().is_err_and(|e| e.contains("NotReclaimable")), "{again:?}");
    assert_eq!(h.info(x).await.escrow, before.escrow + pool);
    assert!(h.program_balance() >= h.liabilities().await);
}

/// RCA-04 fairness: two holders, one redeems before RivrDEX returns the pool and one after. Each
/// gets the escrow and the returned pool pro rata to its tokens, whatever the order (OD-4: early
/// redeemers share).
#[tokio::test]
async fn rcs_early_and_late_redeemers_share_a_returned_pool_pro_rata() {
    let mut found = None;
    for msgs in (60..=110).step_by(2) {
        let h = setup().await;
        let x = h.launch("Two Holders", "TWH").await;
        h.buy(x, BUYER2, vara(150)).await;
        h.buy(x, BUYER, vara(1_000)).await;
        assert_eq!(h.info(x).await.state, LaunchState::Ready);
        drive_to(&h, x, GradStep::AddLiquidity).await;
        if stall_deposit(&h, x, msgs).await {
            found = Some((h, x));
            break;
        }
    }
    let (h, x) = found.expect("a stall position strands the pool in the pair");
    let system = h.system();
    park(&h, x).await;
    system.run_to_block(h.info(x).await.failed_since.unwrap() + STUCK_TIMEOUT);
    h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
    let info = h.info(x).await;
    let (escrow, pool, sold) = (info.escrow, info.pool_written_off, info.sold_at_abort);
    let (early, late) = (vft_balance(system, x, actor(BUYER2)), vft_balance(system, x, actor(BUYER)));
    assert_eq!(early + late, sold);

    // The early holder leaves before anything comes back.
    let early_redeemed = h.sell(x, BUYER2, early).await.vara;
    let none = h.svc().claim_reclaimed(x).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&none).contains("NothingToClaim"));
    h.rivrdex_refund_pool(info.pair, pool);
    assert_eq!(reclaim(&h, x).await, Ok(pool));
    // The late holder leaves after.
    let late_redeemed = h.sell(x, BUYER, late).await.vara;
    let mut got = [0u128; 2];
    for (i, who) in [BUYER2, BUYER].into_iter().enumerate() {
        got[i] = h.svc().claim_reclaimed(x).with_params(|p| p.with_actor_id(actor(who))).await.unwrap().unwrap();
    }
    let fair = |tokens: U256, of: u128| (U256::from(of) * tokens / sold).low_u128();
    println!(
        "RECHECK RCA-04 fairness: escrow {escrow}, pool {pool}; early holder {early_redeemed} + {} (fair {} + {}), late holder {late_redeemed} + {} (fair {} + {})",
        got[0],
        fair(early, escrow),
        fair(early, pool),
        got[1],
        fair(late, escrow),
        fair(late, pool)
    );
    assert!(early_redeemed.abs_diff(fair(early, escrow)) <= 1 && late_redeemed.abs_diff(fair(late, escrow)) <= 1);
    assert!(got[0].abs_diff(fair(early, pool)) <= 1, "the early holder shares the returned pool");
    assert!(got[1].abs_diff(fair(late, pool)) <= 1);
    assert!(pool - got[0] - got[1] <= 2, "the pool is paid out to the last planck or two");
    assert!(h.program_balance() >= h.liabilities().await);
}
