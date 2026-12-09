//! G5 review (2026-12-08) of the G4 fix round (`fm/tokenator-g4-fixes`, 93cb9b6): its contract
//! attacks (report Appendix B.1), ported by the G6 round. Where G6 wrote a fix the assertion is
//! inverted, so a pass means the attack no longer works:
//! - G5-A1 (High): contesting only the keeper's `Graduate` ran the launch into its listing
//!   deadline (one block of extension per contest). Now a contest stops the listing clock for
//!   the blocks since the previous one, capped (`CONTEST_GAP_CAP_BLOCKS`).
//! - G5-A2 (Medium): a pool-size stray in the pinned pair wrote off a pool that came back, and
//!   `Reclaim` could never book it. Now it books the surplus above the other written-off pools.
//!
//! The rest assert what G5 found and the record keeps: a `Launch` in flight when buys are paused
//! is created during the pause (G5-A3, Info, the terms say so), and an unwind pays early buyers
//! at the late buyers' expense (the motive for G5-A1).
mod common;

use common::*;
use launchpad_app::{state::CONTEST_GAP_CAP_BLOCKS, wire::encode_call};
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState, LaunchpadError};
use sails_rs::{gtest::BlockRunResult, prelude::*};

const GIGA: u64 = 1_000_000_000;
const ATTACKER: u64 = 77;
const DUST: u32 = 1_000;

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

/// Runs `Graduate` until the launch is `Graduated`; returns the errors met on the way.
async fn drive_to_done(h: &Harness, token: ActorId) -> Vec<String> {
    let mut log = Vec::new();
    for _ in 0..30 {
        if h.info(token).await.state == LaunchState::Graduated {
            break;
        }
        if let Err(e) = grad(h, token).await {
            log.push(e);
            h.system().run_next_block();
        }
    }
    log
}

const WORDS: [&str; 24] = [
    "Maple", "Birch", "Cedar", "Willow", "Aspen", "Rowan", "Hazel", "Linden", "Poplar", "Spruce", "Larch", "Alder",
    "Beech", "Elder", "Holly", "Juniper", "Myrtle", "Olive", "Quince", "Sorrel", "Thistle", "Violet", "Yarrow", "Zinnia",
];

/// A sold-out launch whose token sorts after wVARA (`wvara_first`) or before it, from word `skip`
/// on. Returns the launch and the index of the word used.
async fn ready_launch_sorted(h: &Harness, wvara_first: bool, skip: usize) -> (ActorId, usize) {
    for (i, word) in WORDS.iter().enumerate().skip(skip) {
        let token = h.launch(&format!("{word} Coin"), &word[..4].to_uppercase()).await;
        if (h.wvara < token) == wvara_first {
            h.system().mint_to(BUYER, vara(2_000));
            h.buy(token, BUYER, vara(1_000)).await;
            assert_eq!(h.info(token).await.state, LaunchState::Ready);
            return (token, i);
        }
    }
    core::panic!("no token with the wanted order");
}

fn short_cfg(c: &mut launchpad_client::Config) {
    c.graduation_timeout_blocks = 600;
    c.graduation.listing_deadline_blocks = 600;
    c.graduation.stuck_timeout_blocks = 700;
    c.launch_cooldown_blocks = 0;
}

fn queue_lp(h: &Harness, from: u64, method: &str, args: impl Encode, gas: u64) -> MessageId {
    h.system().get_program(h.launchpad_id).unwrap().send_bytes_with_gas(from, encode_call("Launchpad", method, args), gas, 0)
}

fn run3(h: &Harness) -> Vec<BlockRunResult> {
    let s = h.system();
    vec![s.run_next_block(), s.run_next_block(), s.run_next_block()]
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

fn refused_by_lock(results: &[BlockRunResult], mid: MessageId) -> bool {
    for res in results {
        for log in res.log() {
            if log.reply_to() == Some(mid) {
                let typed = launchpad_app::wire::decode_reply::<Result<GradStep, LaunchpadError>>("Launchpad", "Graduate", log.payload());
                return typed == Ok(Err(LaunchpadError::GraduationInProgress));
            }
        }
    }
    false
}

fn burned(results: &[BlockRunResult], mid: MessageId) -> u64 {
    results.iter().map(|r| r.gas_burned.get(&mid).copied().unwrap_or(0)).sum()
}

/// The attacker's 34 forwarding programs, each holding dust wVARA with every pair in `pairs`
/// approved (the re-check's RCA-01 rig, for several launches at once).
fn proxies_for(h: &Harness, pairs: &[ActorId]) -> Vec<ActorId> {
    let system = h.system();
    system.mint_to(ATTACKER, vara(100_000));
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
        call_raw(system, h.wvara, ATTACKER, encode_call("Vft", "Transfer", (*p, U256::from(DUST * 2))), 0);
        for pair in pairs {
            let approve = encode_call("Vft", "Approve", (*pair, U256::MAX));
            system.get_program(*p).unwrap().send_bytes(ATTACKER, (h.wvara, approve).encode());
            system.run_next_block();
        }
    }
    proxies
}

/// Queues the attacker's dust `Pair.AddLiquidity` on `pair` behind `hops` forwarding programs.
fn queue_collider(h: &Harness, proxies: &[ActorId], pair: ActorId, hops: usize) -> MessageId {
    let dust = U256::from(DUST);
    let call = encode_call("Pair", "AddLiquidity", (dust, dust, U256::zero(), U256::zero(), u64::MAX));
    let mut inner = (pair, call).encode();
    for proxy in proxies[1..hops].iter().rev() {
        inner = (*proxy, inner).encode();
    }
    h.system().get_program(proxies[0]).unwrap().send_bytes_with_gas(ATTACKER, inner, 745 * GIGA, 0)
}

/// The keeper's deposit of `token` with the attacker's dust collision at `hops`: whether the pair
/// refused it (the deposit is unresolved and nothing landed).
async fn veto_deposit(h: &Harness, proxies: &[ActorId], token: ActorId, hops: usize) -> bool {
    let pair = h.info(token).await.pair;
    queue_lp(h, KEEPER, "Graduate", (token,), 700 * GIGA);
    queue_collider(h, proxies, pair, hops);
    run3(h);
    let info = h.info(token).await;
    !info.liquidity_added && info.pre_add_balances.is_some()
}

/// G5-A2 (N-2 residual), fix written: with another launch `Stuck` (B, the precondition: the pair
/// kept its pool, H-02, simulated by moving B's pool from the launchpad into B's pair), G3's N-2
/// attack on launch A still writes A's returned pool off: while B's pool is written off the
/// launchpad cannot tell A's pool from B's, should RivrDEX return B's. On the reviewed code
/// `Reclaim(A)` could never book it (the attacker's stray never leaves A's pair) and A's holders
/// were unwound with the escrow only. Now `Reclaim(A)` books A's pool as soon as no other pool is
/// written off: here once B reclaimed its own. B books its own pool and none of A's (N-3 (a)).
#[tokio::test]
async fn g5_a2_stray_after_another_write_off_is_reclaimed_once_alone() {
    let mut done = false;
    for hops in [11usize, 12, 10, 13, 9, 14, 8, 15, 7, 16].into_iter().chain(2..=33) {
        let h = setup_with(short_cfg).await;
        let system = h.system();
        let (b, i) = ready_launch_sorted(&h, true, 0).await;
        let (a, _) = ready_launch_sorted(&h, true, i + 1).await;
        drive_to(&h, b, GradStep::AddLiquidity).await;
        drive_to(&h, a, GradStep::AddLiquidity).await;
        let (pair_a, pair_b) = (h.info(a).await.pair, h.info(b).await.pair);
        let proxies = proxies_for(&h, &[pair_a, pair_b]);
        // Both deposits are vetoed first (the same queue depth for both: no write-off yet).
        if !veto_deposit(&h, &proxies, b, hops).await {
            println!("G5 N2R: hops {hops}: B's deposit was not refused; next count");
            continue;
        }
        if !veto_deposit(&h, &proxies, a, hops).await {
            println!("G5 N2R: hops {hops}: A's deposit was not refused; next count");
            continue;
        }
        let w = |who: ActorId| vft_balance(system, h.wvara, who);
        // Precondition: B's pair kept B's pool (H-02). Move pool B from the launchpad to B's pair.
        let ib = h.info(b).await;
        let pool_b = ib.pool_vara;
        h.move_wvara(h.launchpad_id, pair_b, pool_b, &[pair_a, ATTACKER.into()]);
        system.run_to_block(ib.deposit_sent_at + ib.pair_settle_blocks + 1);
        let gb = grad(&h, b).await;
        let ib = h.info(b).await;
        println!(
            "G5 N2R: B (precondition) Graduate -> {gb:?}; B {:?} written off {}; launchpad wVARA {} pair A {} pair B {}",
            ib.state,
            ib.pool_written_off,
            w(h.launchpad_id),
            w(pair_a),
            w(pair_b)
        );
        assert_eq!(ib.state, LaunchState::Stuck, "precondition: B is Stuck");

        // The attack on A: its deposit was vetoed and its pool is back in the launchpad; the
        // attacker sends pool-size wVARA to A's pair.
        let ia = h.info(a).await;
        let pool_a = ia.pool_vara;
        call_raw(system, h.wvara, ATTACKER, encode_call("VftNativeExchange", "Mint", ()), pool_a);
        call_raw(system, h.wvara, ATTACKER, encode_call("Vft", "Transfer", (pair_a, U256::from(pool_a))), 0);
        system.run_to_block((ia.deposit_sent_at + ia.pair_settle_blocks + 1).max(system.block_height() + 1));
        let ga = grad(&h, a).await;
        let ia = h.info(a).await;
        println!(
            "G5 N2R: hops {hops}: pool A {pool_a}; A's pair wVARA {} reserves {:?}; Graduate(A) -> {ga:?}; A {:?} written off {}",
            w(pair_a),
            pair_reserves(system, pair_a),
            ia.state,
            ia.pool_written_off,
        );
        // While B's pool is written off, A's surplus may be B's returned pool: nothing booked.
        let ra = h.svc().reclaim(a).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
        println!("G5 N2R: Reclaim(A) while B is written off -> {}", err_text(&ra));
        // RivrDEX returns B's pool; B reclaims its own, then A's is no longer ambiguous.
        h.rivrdex_refund_pool(pair_b, pool_b);
        let rb = h.svc().reclaim(b).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
        let ra2 = h.svc().reclaim(a).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
        println!("G5 N2R: RivrDEX returns B's pool: Reclaim(B) -> {}; Reclaim(A) -> {}", err_text(&rb), err_text(&ra2));
        let ia = h.info(a).await;
        // A's holders: with the pool booked back in full, the unwind opens at once and they
        // redeem the escrow and the pool.
        let ua = h.svc().unwind(a).with_params(|p| p.with_actor_id(actor(BUYER))).await;
        let held_tokens = vft_balance(system, a, actor(BUYER));
        assert!(vft_approve(system, a, BUYER, h.launchpad_id, held_tokens));
        let before = h.balance(BUYER);
        let s = h.svc().sell(a, held_tokens, 0, u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER))).await;
        let got = h.balance(BUYER).saturating_sub(before);
        let liab = h.liabilities().await;
        println!(
            "G5 N2R: A {:?} written off {} escrow {}; Unwind(A) -> {}; the sole holder redeemed -> {} (got {got} planck) for a pool of {pool_a}; launchpad wVARA {}; program balance {} liabilities {liab}",
            ia.state,
            ia.pool_written_off,
            ia.escrow,
            err_text(&ua),
            err_text(&s).chars().take(40).collect::<String>(),
            w(h.launchpad_id),
            h.program_balance(),
        );

        assert_eq!(ga.as_ref().err().map(|e| e.contains("GraduationFailed")), Some(true), "Graduate(A) failed");
        assert!(err_text(&ra).contains("NotReclaimable"), "nothing booked while B's pool may be what came back");
        assert_eq!(rb.as_ref().ok().and_then(|r| r.as_ref().ok()).copied(), Some(pool_b), "B reclaims exactly its own pool");
        assert_eq!(ra2.as_ref().ok().and_then(|r| r.as_ref().ok()).copied(), Some(pool_a), "A's pool is booked once alone");
        assert_eq!(ia.pool_written_off, 0);
        assert!(matches!(ua, Ok(Ok(()))), "the unwind opens at once: {}", err_text(&ua));
        assert!(got > pool_a, "the holder redeems the pool too: {got}");
        assert!(h.program_balance() >= h.liabilities().await);
        done = true;
        break;
    }
    assert!(done, "no hop count vetoed both deposits");
}

/// A launch at `FindOrCreatePair`, an attacker `Graduate` with `gas` Ggas and the keeper's funded
/// one queued after it in the same block. Returns the harness, the launch, whether the keeper's was
/// refused for the lock, whether the step moved, the extension added and a report row.
async fn contest_once(gas: u64) -> (Harness, ActorId, bool, bool, u32, String) {
    let h = setup_with(short_cfg).await;
    h.system().mint_to(ATTACKER, vara(100_000));
    let (x, _) = ready_launch_sorted(&h, true, 0).await;
    drive_to(&h, x, GradStep::FindOrCreatePair).await;
    let before = h.info(x).await;
    let m1 = queue_lp(&h, ATTACKER, "Graduate", (x,), gas * GIGA);
    let m2 = queue_lp(&h, KEEPER, "Graduate", (x,), 700 * GIGA);
    let res = run3(&h);
    let after = h.info(x).await;
    let refused = refused_by_lock(&res, m2);
    let moved = after.step != before.step;
    let ext = after.listing_extension - before.listing_extension;
    let row = format!(
        "g {gas:>3} Ggas: keeper refused {refused} step {:?}->{:?} ext +{ext} (block {} ready_at {}) attacker burned {:.2} Ggas | attacker '{}'",
        before.step,
        after.step,
        h.system().block_height(),
        after.ready_at,
        burned(&res, m1) as f64 / 1e9,
        reply_text(&res, m1).escape_debug().to_string().chars().take(60).collect::<String>()
    );
    (h, x, refused, moved, ext, row)
}

/// G5-A1 (N-5): what one contest costs and how far it moves the listing deadline. At
/// `FindOrCreatePair`, the attacker sends a `Graduate` with gas `g` and the keeper's funded one
/// follows in the same block. On the reviewed code each contest moved the deadline by 1 to 3
/// blocks; now the first one stops the clock for the blocks since `Ready`.
#[tokio::test]
async fn g5_a1_extension_per_contest_scan() {
    let mut contests = Vec::new();
    for g in (20u64..=120).step_by(5) {
        let (h, x, refused, moved, ext, row) = contest_once(g).await;
        println!("G5 N5 {row}");
        if refused && !moved {
            let info = h.info(x).await;
            let since_ready = info.last_contest_at - info.ready_at;
            contests.push((g, ext, since_ready));
        }
    }
    println!("G5 N5: attacker gas that starves the keeper's call (gas, extension, blocks since Ready): {contests:?}");
    assert!(!contests.is_empty(), "no starved message refused the keeper's call");
    assert!(
        contests.iter().all(|(_, ext, since)| *ext == (*since).clamp(1, CONTEST_GAP_CAP_BLOCKS) && *ext > 3),
        "one contest stops the clock for the blocks since Ready"
    );
}

/// G5-A1 (N-5 + N-1) with BTA-01 ceiling: a keeper that sends one `Graduate` an "hour" (60 blocks
/// here, scaled) and an attacker who contests each of them. Each contest stops the clock for the
/// blocks since the previous one up to the BTA-01 ceiling (`listing_extension <=
/// listing_deadline_blocks`): the attacker's `Unwind` is refused past the original deadline while
/// below the ceiling, and once `Ready + 2 * listing_deadline_blocks` is reached, further contests
/// cannot extend the deadline and `Unwind` succeeds. If the contests stop before the ceiling, the
/// keeper's next `Graduate` lists the launch.
#[tokio::test]
async fn g5_a1_hourly_contests_keep_the_deadline_away() {
    let mut found = None;
    for g in (20u64..=120).step_by(5) {
        let (h, x, refused, moved, _ext, row) = contest_once(g).await;
        if refused && !moved {
            println!("G5 N5H: starving gas: {row}");
            found = Some((g, h, x));
            break;
        }
    }
    let (g, h, x) = found.expect("a starving gas");
    let system = h.system();
    let info = h.info(x).await;
    let start_deadline = info.ready_at + info.listing_deadline_blocks;
    let max_deadline = info.ready_at + 2 * info.listing_deadline_blocks;
    // Contests every 60 blocks past the original deadline, stopping just before the ceiling.
    let (mut contests, mut moved) = (1u32, 0u32);
    while system.block_height() + 100 < max_deadline {
        system.run_to_block(system.block_height() + 57);
        let before = h.info(x).await.step;
        queue_lp(&h, ATTACKER, "Graduate", (x,), g * GIGA);
        let k = queue_lp(&h, KEEPER, "Graduate", (x,), 700 * GIGA);
        let res = run3(&h);
        contests += refused_by_lock(&res, k) as u32;
        moved += (h.info(x).await.step != before) as u32;
    }
    let info = h.info(x).await;
    let deadline = info.ready_at + info.listing_deadline_blocks + info.listing_extension;
    let u = h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(ATTACKER))).await;
    let after_unwind = h.info(x).await;
    println!(
        "G5 N5H: {contests} contested keeper messages (steps moved {moved}); at block {} the deadline is {deadline} (original {start_deadline}, max {max_deadline}, extension {}, last contest {}); step {:?}; attacker's Unwind -> {}; state {:?}",
        system.block_height(),
        info.listing_extension,
        info.last_contest_at,
        info.step,
        err_text(&u),
        after_unwind.state
    );
    assert!(contests > 5 && moved == 0, "every keeper message was contested");
    assert!(system.block_height() > start_deadline, "past original deadline");
    assert!(info.listing_extension <= info.listing_deadline_blocks, "BTA-01 ceiling holds");
    assert!(deadline <= max_deadline && system.block_height() < deadline);
    assert!(err_text(&u).contains("NotUnwindable"), "contests still compensate up to the ceiling: {}", err_text(&u));
    assert_ne!(after_unwind.state, LaunchState::Aborted);
    // The attacker stops before the ceiling: the keeper's next Graduate goes through and lists.
    let log = drive_to_done(&h, x).await;
    let done = h.info(x).await;
    println!("G5 N5H: after the contests: {:?} at block {} (errors {log:?})", done.state, system.block_height());
    assert_eq!(done.state, LaunchState::Graduated);
    assert!(system.block_height() < deadline);
}

/// G5-A1 + BTA-01: contests further apart than `CONTEST_GAP_CAP_BLOCKS` stop the clock for the
/// per-contest cap only, AND total extension is capped at `listing_deadline_blocks`, so once the
/// ceiling is reached further contests add 0 and `Unwind` opens at `Ready + 2 * listing_deadline_blocks`.
#[tokio::test]
async fn g5_a1_contests_further_apart_than_the_cap_let_the_clock_run() {
    let mut gas = None;
    for g in (20u64..=120).step_by(5) {
        let (_h, _x, refused, moved, _ext, _row) = contest_once(g).await;
        if refused && !moved {
            gas = Some(g);
            break;
        }
    }
    let g = gas.expect("a starving gas");
    let h = setup_with(|c| {
        short_cfg(c);
        c.graduation.listing_deadline_blocks = 3_000;
    })
    .await;
    h.system().mint_to(ATTACKER, vara(100_000));
    let system = h.system();
    let (x, _) = ready_launch_sorted(&h, true, 0).await;
    drive_to(&h, x, GradStep::FindOrCreatePair).await;
    let mut rows = Vec::new();
    for _ in 0..4 {
        system.run_to_block(system.block_height() + CONTEST_GAP_CAP_BLOCKS + 300);
        let before = h.info(x).await.listing_extension;
        queue_lp(&h, ATTACKER, "Graduate", (x,), g * GIGA);
        queue_lp(&h, ATTACKER, "Graduate", (x,), 700 * GIGA);
        run3(&h);
        let info = h.info(x).await;
        rows.push((system.block_height(), info.listing_extension - before, info.ready_at + info.listing_deadline_blocks + info.listing_extension));
    }
    println!("G5 CAP: contests every {} blocks (block, extension added, deadline): {rows:?}", CONTEST_GAP_CAP_BLOCKS + 303);
    assert_eq!(rows[0].1, CONTEST_GAP_CAP_BLOCKS, "first contest counts the per-contest cap");
    assert_eq!(rows[1].1, CONTEST_GAP_CAP_BLOCKS, "second contest counts the per-contest cap");
    assert_eq!(rows[2].1, 3_000 - 2 * CONTEST_GAP_CAP_BLOCKS, "third contest hits the BTA-01 ceiling");
    assert_eq!(rows[3].1, 0, "fourth contest adds nothing past the ceiling");
    assert!(rows.windows(2).all(|w| w[1].2 - w[0].2 < w[1].0 - w[0].0), "the deadline approaches between contests");
    let info = h.info(x).await;
    assert_eq!(info.listing_extension, info.listing_deadline_blocks);
    let max_deadline = info.ready_at + 2 * info.listing_deadline_blocks;
    if system.block_height() < max_deadline {
        system.run_to_block(max_deadline);
    }
    let u = h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    assert!(matches!(u, Ok(Ok(()))), "Unwind opens at Ready + 2 * listing_deadline_blocks: {}", err_text(&u));
    assert_eq!(h.info(x).await.state, LaunchState::Aborted);
}

/// G5-A3 (N-4, Info): a `Launch` whose spawn is in flight when the admin pauses buys is still
/// created during the pause; its first buy is skipped and refunded (`FirstBuySkipped`). The
/// terms now say so (v6): no new launch is accepted while buys are paused.
#[tokio::test]
async fn g5_a3_launch_in_flight_completes_during_a_pause() {
    let h = setup_with(|c| {
        c.snipe_window_blocks = 200;
    })
    .await;
    let system = h.system();
    system.mint_to(CREATOR, vara(10_000));
    let terms = h.terms().await;
    let fee = h.svc().config().await.unwrap().launch_fee_vara;
    let program = system.get_program(h.launchpad_id).unwrap();
    let launch = program.send_bytes_with_value(
        CREATOR,
        encode_call("Launchpad", "Launch", (meta("Paused Birth", "PBIR"), [7u8; 32], U256::zero(), u128::MAX, terms)),
        fee + vara(10),
    );
    let pause = program.send_bytes(ADMIN, encode_call("Launchpad", "SetPausedBuys", (true,)));
    let mut res = Vec::new();
    for _ in 0..4 {
        res.push(system.run_next_block());
    }
    let reply = reply_text(&res, launch);
    let paused_ok = res.iter().any(|r| r.succeed.contains(&pause));
    let ids = h.svc().launches_page(0, 50).await.unwrap();
    let mut launches = Vec::new();
    for id in &ids {
        launches.push(h.info(*id).await);
    }
    let created_while_paused = launches.iter().any(|l| l.state == LaunchState::Trading);
    println!(
        "G5 N4P: Launch queued before SetPausedBuys(true) in the same block: pause applied {paused_ok}; Launch reply '{}'; launches {}; created while paused {created_while_paused}",
        reply.escape_debug().to_string().chars().take(120).collect::<String>(),
        launches.len()
    );
    assert!(paused_ok);
    assert!(created_while_paused && reply.contains("BuysPaused"), "the in-flight launch is created, its first buy refunded");
    // A new Launch during the pause is refused.
    let again = h
        .svc()
        .launch(meta("Paused Again", "PAGN"), [7u8; 32], U256::zero(), u128::MAX, terms)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(fee))
        .await;
    assert!(err_text(&again).contains("BuysPaused"), "{}", err_text(&again));
}

/// G5 motive for G5-A1: after an unwind every holder redeems `escrow * amount / sold`, so a buyer
/// who bought early (more tokens per VARA) gets back more than they paid, at the late buyers'
/// expense. The curve is scale-free (its virtual reserves are proportional to the raise), so the
/// ratios hold for any raise target. This is why a forced unwind pays (M-10, disclosed).
#[tokio::test]
async fn g5_unwind_pays_early_buyers_at_late_buyers_expense() {
    let h = setup_with(|c| {
        short_cfg(c);
        c.snipe_window_blocks = 0;
    })
    .await;
    let system = h.system();
    system.mint_to(BUYER2, vara(1_000));
    system.mint_to(BUYER, vara(2_000));
    system.mint_to(ATTACKER, vara(1_000));
    let x = h.launch("Early Bird", "ERLY").await;
    let raise = vara(RAISE_VARA);
    let mut early_paid = 0u128;
    for pay in [raise / 100, raise / 20, raise / 20] {
        let before = h.balance(BUYER2);
        h.buy(x, BUYER2, pay).await;
        early_paid += before - h.balance(BUYER2);
    }
    let late_before = h.balance(BUYER);
    h.buy(x, BUYER, vara(1_000)).await;
    let late_paid = late_before - h.balance(BUYER);
    let info = h.info(x).await;
    assert_eq!(info.state, LaunchState::Ready);
    system.run_to_block(info.ready_at + info.listing_deadline_blocks + 1);
    let u = h.svc().unwind(x).with_params(|p| p.with_actor_id(actor(ATTACKER))).await;
    let mut out = Vec::new();
    for who in [BUYER2, BUYER] {
        let held = vft_balance(system, x, actor(who));
        assert!(vft_approve(system, x, who, h.launchpad_id, held));
        let before = h.balance(who);
        let _ = h.svc().sell(x, held, 0, u32::MAX).with_params(|p| p.with_actor_id(actor(who))).await;
        out.push((held, h.balance(who).saturating_sub(before)));
    }
    let (early_got, late_got) = (out[0].1, out[1].1);
    println!(
        "G5 MOTIVE: raise {raise}; unwind -> {}; early buyer paid {early_paid} ({:.1}% of the raise) for {} tokens ({:.1}% of the curve), redeemed {early_got} ({:+.1}%); late buyer paid {late_paid}, redeemed {late_got} ({:+.1}%)",
        err_text(&u),
        early_paid as f64 * 100.0 / raise as f64,
        out[0].0 / U256::from(TOKEN),
        (out[0].0 * U256::from(1000u32) / U256::from(CURVE_SUPPLY_TOKENS * TOKEN)).low_u64() as f64 / 10.0,
        (early_got as f64 / early_paid as f64 - 1.0) * 100.0,
        (late_got as f64 / late_paid as f64 - 1.0) * 100.0
    );
    assert!(early_got > early_paid, "the early buyer profits from the unwind");
    assert!(late_got < late_paid);
}
