//! G3 independent review (2026-12-06), ported to the G4 fixes (2026-12-08). The reviewer's attacks
//! against the fixes of the re-check of 2026-12-04 (report Appendix B, `g3_attacks.rs`). Every
//! test prints `G3` lines with what it observed. Where G4 wrote a fix (N-2, N-4, N-5, N-6) the
//! assertions state the fixed behaviour and fail on the code the review read (1d7f4a1); where the
//! issue stays open (RCA-01 scenario A, a third party's dust collisions) the test documents the
//! known residual and says so.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, AdminChange, GradStep, GraduationTerms, LaunchState, LaunchpadError};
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

async fn drive_to_done(h: &Harness, token: ActorId) -> Vec<String> {
    let mut log = Vec::new();
    for _ in 0..30 {
        match grad(h, token).await {
            Ok(GradStep::Done) => break,
            Ok(_) => {}
            Err(e) => log.push(e),
        }
    }
    log
}

const WORDS: [&str; 24] = [
    "Maple", "Birch", "Cedar", "Willow", "Aspen", "Rowan", "Hazel", "Linden", "Poplar", "Spruce", "Larch", "Alder",
    "Beech", "Elder", "Holly", "Juniper", "Myrtle", "Olive", "Quince", "Sorrel", "Thistle", "Violet", "Yarrow", "Zinnia",
];

/// A sold-out launch whose token sorts after wVARA (`wvara_first`) or before it. `skip` words
/// are not used (so a second call gives another launch).
async fn ready_launch_sorted(h: &Harness, wvara_first: bool, skip: usize) -> ActorId {
    for word in WORDS.iter().skip(skip) {
        let token = h.launch(&format!("{word} Coin"), &word[..4].to_uppercase()).await;
        if (h.wvara < token) == wvara_first {
            h.buy(token, BUYER, vara(1_000)).await;
            assert_eq!(h.info(token).await.state, LaunchState::Ready);
            return token;
        }
    }
    core::panic!("no token with the wanted order");
}

/// Whether `mid`, a `Graduate`, was refused because another message held the lock: the typed
/// error since G3 N-5 (it is recorded), the panic before it.
fn refused_by_lock(results: &[BlockRunResult], mid: MessageId) -> bool {
    for res in results {
        for log in res.log() {
            if log.reply_to() == Some(mid) {
                let typed = launchpad_app::wire::decode_reply::<Result<GradStep, LaunchpadError>>("Launchpad", "Graduate", log.payload());
                return typed == Ok(Err(LaunchpadError::GraduationInProgress))
                    || String::from_utf8_lossy(log.payload()).contains("GraduationInProgress");
            }
        }
    }
    false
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

/// A victim launch at `step` and the attacker's 34 forwarding programs, each holding dust wVARA
/// with the pair approved (the re-check's RCA-01 rig).
async fn rig(edit: impl FnOnce(&mut launchpad_client::Config), wvara_first: bool, step: GradStep) -> Rig {
    let h = setup_with(edit).await;
    let system = h.system();
    system.mint_to(ATTACKER, vara(100_000));
    let x = ready_launch_sorted(&h, wvara_first, 0).await;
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

fn queue_lp(h: &Harness, from: u64, method: &str, args: impl Encode, gas: u64) -> MessageId {
    h.system().get_program(h.launchpad_id).unwrap().send_bytes_with_gas(from, encode_call("Launchpad", method, args), gas, 0)
}

fn run3(h: &Harness) -> Vec<BlockRunResult> {
    let s = h.system();
    vec![s.run_next_block(), s.run_next_block(), s.run_next_block()]
}

fn short_cfg(c: &mut launchpad_client::Config) {
    c.graduation_timeout_blocks = 600;
    c.graduation.listing_deadline_blocks = 600;
    c.graduation.stuck_timeout_blocks = 700;
}

/// Hop counts at which the dust call makes the pair refuse the keeper's fresh deposit.
async fn scan_addliq_hits(wvara_first: bool) -> Vec<usize> {
    let mut hits = Vec::new();
    for hops in 2..=33usize {
        let r = rig(short_cfg, wvara_first, GradStep::AddLiquidity).await;
        let k = queue_lp(&r.h, KEEPER, "Graduate", (r.x,), 700 * GIGA);
        queue_collider(&r, hops);
        let res = run3(&r.h);
        let info = r.h.info(r.x).await;
        let refused = !info.liquidity_added && info.pre_add_balances.is_some();
        println!(
            "G3 RCA-01 scan hops {hops}: {:?}/{:?} added {} snapshot {} failed_since {:?} | keeper '{}'",
            info.state,
            info.step,
            info.liquidity_added,
            info.pre_add_balances.is_some(),
            info.failed_since,
            reply_text(&res, k).escape_debug().to_string().chars().take(80).collect::<String>()
        );
        if refused {
            hits.push(hops);
            if hits.len() >= 2 {
                break;
            }
        }
    }
    hits
}

/// RCA-01 scenario A (known residual, not fixed in the contract): the attacker answers every
/// fresh deposit of the keeper with one dust call. The launch never becomes `Failed` and cannot
/// be unwound before the listing deadline; at the deadline the attacker's collisions force the
/// unwind. The keeper pages a human before unwinding such a launch (G3 N-1,
/// `voucher-server/test/g3-keeper-attacks.test.ts`); OPERATIONS.md has the runbook.
#[tokio::test]
async fn g3_rca01_addliquidity_collisions_until_the_listing_deadline() {
    let hits = scan_addliq_hits(true).await;
    println!("G3 RCA-01: dust hop counts that refuse the keeper's deposit: {hits:?}");
    assert!(!hits.is_empty(), "no hop count refused the deposit");
    let hit = hits[0];
    let r = rig(short_cfg, true, GradStep::AddLiquidity).await;
    let system = r.h.system();
    let info = r.h.info(r.x).await;
    let deadline = info.ready_at + info.listing_deadline_blocks;
    let (mut collisions, mut keeper_calls, mut failed_seen) = (0u32, 0u32, false);
    let mut early_unwind = String::new();
    while system.block_height() < deadline {
        let before = r.h.info(r.x).await;
        let k = queue_lp(&r.h, KEEPER, "Graduate", (r.x,), 700 * GIGA);
        keeper_calls += 1;
        if before.pre_add_balances.is_none() {
            queue_collider(&r, hit);
            collisions += 1;
        }
        let res = run3(&r.h);
        let after = r.h.info(r.x).await;
        if after.liquidity_added {
            println!("G3 RCA-01: deposit landed after {collisions} collisions (keeper reply '{}')", reply_text(&res, k));
            break;
        }
        failed_seen |= after.state == LaunchState::Failed || after.failed_since.is_some();
        if early_unwind.is_empty() && collisions == 20 {
            let u = r.h.svc().unwind(r.x).with_params(|p| p.with_actor_id(actor(ATTACKER))).await;
            early_unwind = err_text(&u);
        }
    }
    let info = r.h.info(r.x).await;
    println!(
        "G3 RCA-01: at block {} (deadline {deadline}): {:?}/{:?} added {} snapshot {} failed_since {:?}; keeper calls {keeper_calls}, attacker collisions {collisions}, Failed ever: {failed_seen}; unwind tried after 20 collisions: {early_unwind}",
        system.block_height(),
        info.state,
        info.step,
        info.liquidity_added,
        info.pre_add_balances.is_some(),
        info.failed_since
    );
    if info.pre_add_balances.is_some() {
        let _ = grad(&r.h, r.x).await; // settles the last snapshot
    }
    let g = grad(&r.h, r.x).await;
    let u = r.h.svc().unwind(r.x).with_params(|p| p.with_actor_id(actor(ATTACKER))).await;
    let info = r.h.info(r.x).await;
    println!("G3 RCA-01: after the deadline: Graduate -> {g:?}; attacker's Unwind -> {}; state {:?}", err_text(&u), info.state);
    assert!(!failed_seen, "a collision made the launch Failed");
    assert!(early_unwind.contains("NotUnwindable"), "unwind before the deadline: {early_unwind}");
    assert_eq!(info.listing_extension, 0, "a pair refusal is not a starved lock: the deadline does not move");
    assert_eq!(info.state, LaunchState::Aborted, "known residual: the collisions forced the unwind at the deadline");
}

/// RCA-01 scenario B: the dust call timed against `BurnLp` defers the burn; the launch lists and
/// `BurnDeferredLp` finishes it once the collisions stop (accepted design, RCA-05).
#[tokio::test]
async fn g3_rca01_burnlp_collision_defers_the_burn_and_lists() {
    let mut found = None;
    for hops in 2..=33usize {
        let r = rig(short_cfg, true, GradStep::BurnLp).await;
        let k = queue_lp(&r.h, KEEPER, "Graduate", (r.x,), 700 * GIGA);
        queue_collider(&r, hops);
        let res = run3(&r.h);
        let info = r.h.info(r.x).await;
        let lp_here = vft_balance(r.h.system(), r.pair, r.h.launchpad_id);
        println!(
            "G3 RCA-01B hops {hops}: {:?}/{:?} deferred {} lp_burned {} LP still in launchpad {} | '{}'",
            info.state,
            info.step,
            info.lp_burn_deferred,
            info.lp_burned,
            lp_here,
            reply_text(&res, k).escape_debug().to_string().chars().take(60).collect::<String>()
        );
        if info.lp_burn_deferred {
            found = Some((hops, r));
            break;
        }
    }
    let (hops, r) = found.expect("no hop count made BurnLp fail");
    let system = r.h.system();
    for _ in 0..12 {
        if r.h.info(r.x).await.state == LaunchState::Graduated {
            break;
        }
        grad(&r.h, r.x).await.unwrap();
    }
    let info = r.h.info(r.x).await;
    let moved = call_raw(system, r.x, BUYER, encode_call("Vft", "Transfer", (actor(BUYER2), tokens(1))), 0);
    let moved: bool = launchpad_app::wire::decode_reply("Vft", "Transfer", &moved).unwrap();
    let mut blocked = 0;
    for _ in 0..5 {
        let b = queue_lp(&r.h, KEEPER, "BurnDeferredLp", (r.x,), 700 * GIGA);
        queue_collider(&r, hops.saturating_sub(4).max(2));
        let res = run3(&r.h);
        let t = reply_text(&res, b);
        if r.h.info(r.x).await.lp_burn_deferred {
            blocked += 1;
        }
        println!("G3 RCA-01B BurnDeferredLp with collision: '{}'", t.escape_debug().to_string().chars().take(80).collect::<String>());
    }
    let plain = r.h.svc().burn_deferred_lp(r.x).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    let after = r.h.info(r.x).await;
    println!(
        "G3 RCA-01B: {:?} deferred {} roles_renounced {}; holder transfer worked: {moved}; BurnDeferredLp blocked by collisions {blocked}/5; plain BurnDeferredLp -> {}; deferred after {}; LP at dead {}",
        info.state,
        info.lp_burn_deferred,
        info.roles_renounced,
        err_text(&plain),
        after.lp_burn_deferred,
        vft_balance(system, r.pair, ActorId::from(LP_DEAD))
    );
    assert_eq!(info.state, LaunchState::Graduated);
    assert!(moved, "transfers open after the deferred burn");
    assert!(!after.lp_burn_deferred, "a BurnDeferredLp without a collision burns the LP");
}

/// G3 N-2, fix written: a third party puts wVARA of the pool's size straight into the pinned pair
/// while the launch's deposit is unresolved. Before the fix `resolve_add_liquidity` read a "stray
/// deposit of the pool's size" and wrote the pool off (`Stuck`), although the pool was back in the
/// launchpad, and `Reclaim` refused for good. Now the launchpad's own wVARA decides: the pool is
/// back, the deposit is made again and the launch lists.
#[tokio::test]
async fn g3_stray_wvara_in_the_pair_writes_off_a_pool_that_came_back() {
    let hits = scan_addliq_hits(true).await;
    let hit = *hits.first().expect("a hop count refuses the deposit");
    let r = rig(short_cfg, true, GradStep::AddLiquidity).await;
    let system = r.h.system();
    queue_lp(&r.h, KEEPER, "Graduate", (r.x,), 700 * GIGA);
    queue_collider(&r, hit);
    run3(&r.h);
    let info = r.h.info(r.x).await;
    assert!(info.pre_add_balances.is_some(), "the collision left the deposit unresolved");
    let pool = info.pool_vara;
    // The attacker wraps the pool's size and sends it to the pair.
    call_raw(system, r.h.wvara, ATTACKER, encode_call("VftNativeExchange", "Mint", ()), pool);
    call_raw(system, r.h.wvara, ATTACKER, encode_call("Vft", "Transfer", (r.pair, U256::from(pool))), 0);
    system.run_to_block(info.deposit_sent_at + info.pair_settle_blocks + 1);
    let lp_wvara_before = vft_balance(system, r.h.wvara, r.h.launchpad_id);
    let g = grad(&r.h, r.x).await;
    let info = r.h.info(r.x).await;
    println!(
        "G3 STRAY: pool {pool}; launchpad holds {lp_wvara_before} wVARA; pair holds {} wVARA (reserves {:?}); Graduate -> {g:?}; state {:?} written off {} snapshot {}",
        vft_balance(system, r.h.wvara, r.pair),
        pair_reserves(system, r.pair),
        info.state,
        info.pool_written_off,
        info.pre_add_balances.is_some()
    );
    assert_ne!(info.state, LaunchState::Stuck, "the stray made a returned pool look kept");
    assert_eq!(info.pool_written_off, 0);
    assert!(info.pre_add_balances.is_none(), "the pool is back on the books");
    let log = drive_to_done(&r.h, r.x).await;
    let done = r.h.info(r.x).await;
    println!(
        "G3 STRAY: then {:?}/{:?} liquidity {} (failures {log:?}); pair reserves {:?}; launchpad wVARA {}",
        done.state,
        done.step,
        done.liquidity_added,
        pair_reserves(system, r.pair),
        vft_balance(system, r.h.wvara, r.h.launchpad_id)
    );
    assert_eq!(done.state, LaunchState::Graduated, "the launch lists despite the stray");
    assert!(vft_balance(system, r.h.wvara, r.h.launchpad_id).is_zero(), "the launchpad keeps no wVARA");
    assert!(r.h.program_balance() >= r.h.liabilities().await);
}

/// The largest buy under the anti-snipe cap at the start of a fresh curve, from the quote.
async fn largest_capped_buy(h: &Harness, token: ActorId, cap: U256) -> u128 {
    let (mut lo, mut hi) = (vara(1), vara(200));
    while hi - lo > UNITS / 10 {
        let mid = (lo + hi) / 2;
        let q = h.svc().quote_buy(token, mid).await.unwrap();
        if !q.amount_out.is_zero() && q.amount_out <= cap {
            lo = mid
        } else {
            hi = mid
        }
    }
    lo
}

/// RCB-04 / M-09 / G3 N-4, fix written: the signed terms say each wallet may buy only a capped
/// share of the curve in total during the anti-snipe window, and the window's clock stops while
/// buys are paused. On the reviewed code one wallet took 7 743 bps of a curve under a 100 bps
/// per-buy cap in a 200-block window, and a pause as long as the window removed the cap.
#[tokio::test]
async fn g3_rcb04_snipe_cap_is_per_buy_and_the_window_runs_during_a_pause() {
    let h = setup_with(|c| {
        c.snipe_window_blocks = 200;
        c.snipe_max_buy_bps = 100;
        c.creator_max_bps = 100;
    })
    .await;
    let system = h.system();
    system.mint_to(BUYER, vara(100_000));
    let token = h.launch("Sniped Coin", "SNPC").await;
    let info = h.info(token).await;
    let cap = info.snipe_max_tokens;
    let lo = largest_capped_buy(&h, token, cap).await;
    println!("G3 RCB-04: blocks spent quoting {}, window ends at {}", system.block_height(), info.snipe_until);
    let (mut buys, mut refused) = (0u32, Vec::new());
    let small = (lo / 4).max(vara(1));
    while system.block_height() + 1 < info.snipe_until {
        let value = if buys == 0 { lo } else { small };
        let res = h.svc().buy(token, U256::zero(), u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER)).with_value(value)).await;
        match res {
            Ok(Ok(_)) => buys += 1,
            other => {
                let text = err_text(&other);
                refused.push(if text.contains("SnipeLimit") { String::from("SnipeLimit") } else { text });
                if refused.len() >= 3 {
                    break;
                }
            }
        }
    }
    let held = vft_balance(system, token, actor(BUYER));
    let bought = h.svc().snipe_bought(token, actor(BUYER)).await.unwrap();
    println!(
        "G3 RCB-04: window {} blocks, cap {cap} per wallet (100 bps of the curve): one wallet made {buys} buys and holds {held} = {} bps; window total {bought}; refusals {refused:?}",
        info.snipe_until - info.created_at,
        held * U256::from(10_000u32) / info.curve_supply
    );
    assert!(held <= cap, "one wallet bought more than the cap inside the window");
    assert_eq!(bought, held);
    assert!(!refused.is_empty() && refused.iter().all(|r| r.contains("SnipeLimit")), "{refused:?}");
    // Another wallet still has its own share.
    h.buy(token, BUYER2, small).await;
    // After the window the wallet buys freely again.
    system.run_to_block(info.snipe_until);
    let after = h.svc().buy(token, U256::zero(), u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER)).with_value(vara(150))).await;
    assert!(matches!(after, Ok(Ok(_))), "after the window: {}", err_text(&after));

    // A pause right after a new launch, longer than the window: the window waits for it.
    let t2 = h.launch("Paused Coin", "PSDC").await;
    let i2 = h.info(t2).await;
    let at = system.block_height() + 1;
    h.svc().set_paused_buys(true).with_params(|p| p.with_actor_id(actor(ADMIN))).await.unwrap();
    system.run_to_block(i2.snipe_until + 1);
    let resumed = system.block_height() + 1;
    h.svc().set_paused_buys(false).with_params(|p| p.with_actor_id(actor(ADMIN))).await.unwrap();
    let paused_for = resumed - at;
    let moved = h.info(t2).await.snipe_until;
    let big = h.svc().buy(t2, U256::zero(), u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER)).with_value(vara(150))).await;
    let quote = h.svc().quote_buy(t2, vara(150)).await.unwrap().amount_out;
    let got = vft_balance(system, t2, actor(BUYER));
    println!(
        "G3 RCB-04: launch paused {paused_for} blocks of its {}-block window; window end {} -> {moved}; first big buy after the resume: {}; quote {quote}; holds {} bps",
        i2.snipe_until - i2.created_at,
        i2.snipe_until,
        err_text(&big).chars().take(40).collect::<String>(),
        got * U256::from(10_000u32) / i2.curve_supply
    );
    assert_eq!(moved, i2.snipe_until + paused_for, "the window's clock stopped while buys were paused");
    assert_eq!(h.info(t2).await.snipe_window_blocks, i2.snipe_window_blocks, "the signed window length does not move");
    assert_eq!(i2.snipe_window_blocks, 200);
    assert!(err_text(&big).contains("SnipeLimit"), "the pause removed the cap: {}", err_text(&big));
    assert!(quote.is_zero(), "the quote follows the cap");
    assert!(got.is_zero());
    system.run_to_block(moved);
    let late = h.svc().buy(t2, U256::zero(), u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER)).with_value(vara(150))).await;
    assert!(matches!(late, Ok(Ok(_))), "after the moved end: {}", err_text(&late));
}

/// G3 N-4, fix written: the signed terms say no launch can be created while buys are paused, and
/// the creator's first buy counts toward its window total. On the reviewed code only a launch
/// with a first buy was refused while paused.
#[tokio::test]
async fn g3_n4_no_launch_while_buys_are_paused_and_the_first_buy_counts() {
    let h = setup_with(|c| {
        c.snipe_window_blocks = 200;
        c.snipe_max_buy_bps = 100;
        c.creator_max_bps = 10_000;
    })
    .await;
    let fee = h.svc().config().await.unwrap().launch_fee_vara;
    h.svc().set_paused_buys(true).with_params(|p| p.with_actor_id(actor(ADMIN))).await.unwrap();
    let before = h.balance(CREATOR);
    let paused = h
        .svc()
        .launch(meta("Paused Launch", "PSL"), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(fee))
        .await;
    println!("G3 N-4: launch without a first buy while buys are paused -> {}", err_text(&paused));
    assert!(err_text(&paused).contains("BuysPaused"), "{}", err_text(&paused));
    assert!(h.balance(CREATOR) + vara(1) > before, "the value came back");
    h.svc().set_paused_buys(false).with_params(|p| p.with_actor_id(actor(ADMIN))).await.unwrap();
    // The creator's first buy uses part of its window share; a capped buy on top is refused.
    let token = h
        .svc()
        .launch(meta("First Buy", "FBY"), [7u8; 32], U256::zero(), u128::MAX, h.terms().await)
        .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(fee + vara(1)))
        .await
        .unwrap()
        .unwrap();
    let info = h.info(token).await;
    let first = vft_balance(h.system(), token, actor(CREATOR));
    assert!(!first.is_zero());
    assert_eq!(h.svc().snipe_bought(token, actor(CREATOR)).await.unwrap(), first);
    let lo = largest_capped_buy(&h, token, info.snipe_max_tokens).await;
    let again = h.svc().buy(token, U256::zero(), u32::MAX).with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(lo)).await;
    println!("G3 N-4: creator's first buy {first}, cap {}; a second capped buy -> {}", info.snipe_max_tokens, err_text(&again));
    assert!(err_text(&again).contains("SnipeLimit"), "{}", err_text(&again));
}

/// G3 N-6, fix written: the pair settle wait is frozen per launch like the other graduation
/// terms; a timelocked `Graduation` change reaches only launches created after it.
#[tokio::test]
async fn g3_n6_pair_settle_wait_is_frozen_per_launch() {
    let h = setup().await;
    let old = h.launch("Settle Old", "STO").await;
    let terms = GraduationTerms { pair_settle_blocks: PAIR_SETTLE + 100, ..graduation_terms() };
    h.admin_change(AdminChange::Graduation(terms)).await;
    let new = h.launch("Settle New", "STN").await;
    let (o, n) = (h.info(old).await, h.info(new).await);
    println!("G3 N-6: settle wait of the live launch {} (was {PAIR_SETTLE}), of a new one {}", o.pair_settle_blocks, n.pair_settle_blocks);
    assert_eq!(o.pair_settle_blocks, PAIR_SETTLE, "an admin change reached a live launch");
    assert_eq!(n.pair_settle_blocks, PAIR_SETTLE + 100);
}

/// RCB-02 on the new code (closed; residual documented): a partial sell below the existential
/// deposit is refused, a full exit is parked. How does the gas of an ordinary sell grow with the
/// number of parked entries? `G3_DUST` sets the number of dust exits (default 300; the review
/// ran 1 500 and 150 000).
#[tokio::test]
async fn g3_rcb02_parked_entries_and_sell_gas() {
    let n: u64 = std::env::var("G3_DUST").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    let h = setup().await;
    let system = h.system();
    let token = h.launch("Dusty Coin", "DSTC").await;
    system.mint_to(BUYER, vara(1_000));
    h.buy(token, BUYER, vara(50)).await;
    let small = tokens(100_000);
    assert!(vft_approve(system, token, BUYER, h.launchpad_id, small));
    let partial = h.svc().sell(token, small, 0, u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    println!("G3 RCB-02: partial dust sell -> {}", err_text(&partial).chars().take(160).collect::<String>());
    assert!(err_text(&partial).contains("SellBelowExistentialDeposit"), "{}", err_text(&partial));
    let sell_gas = |h: &Harness, who: u64| -> u64 {
        let amount = vft_balance(h.system(), token, actor(who)) / U256::from(2u32);
        assert!(vft_approve(h.system(), token, who, h.launchpad_id, amount));
        queue_lp(h, who, "Sell", (token, amount, 0u128, u32::MAX), 700 * GIGA);
        let mut burned = 0;
        for _ in 0..3 {
            let res = h.system().run_next_block();
            burned += res.gas_burned.values().sum::<u64>();
        }
        burned
    };
    system.mint_to(BUYER2, vara(1_000));
    h.buy(token, BUYER2, vara(20)).await;
    let g0 = sell_gas(&h, BUYER2);
    let base = 50_000u64;
    for i in 0..n {
        let who = base + i;
        system.mint_to(who, vara(100));
        let r = h.svc().buy(token, U256::zero(), u32::MAX).with_params(|p| p.with_actor_id(actor(who)).with_value(vara(1))).await;
        assert!(matches!(r, Ok(Ok(_))), "dust buy {i}: {}", err_text(&r));
        let all = vft_balance(system, token, actor(who));
        assert!(vft_approve(system, token, who, h.launchpad_id, all));
        let s = h.svc().sell(token, all, 0, u32::MAX).with_params(|p| p.with_actor_id(actor(who))).await;
        assert!(matches!(s, Ok(Ok(_))), "dust full exit {i}: {}", err_text(&s));
    }
    let parked = h.svc().pending_payout(token, actor(base)).await.unwrap();
    h.buy(token, BUYER2, vara(20)).await;
    let g1 = sell_gas(&h, BUYER2);
    println!(
        "G3 RCB-02: parked per dust account {parked} planck; gas of a sell (all messages of 3 blocks): 0 entries {g0}, {n} entries {g1}"
    );
    assert!(parked > 0 && parked < vara(1));
    assert!(g1 < g0 * 2, "the sell's gas grows with the parked entries: {g0} -> {g1}");
}

/// RCA-02 on the new code (closed): a starved `Graduate` on one launch, sent first in the block,
/// holds that launch's lock; it does not stop another launch's wVARA step in the same block, and
/// never starts the victim's clock.
#[tokio::test]
async fn g3_rca02_a_starved_graduate_stops_only_its_own_launch() {
    for gas in [25u64, 30, 35, 40, 45, 50, 60, 70, 80] {
        let h = setup_with(short_cfg).await;
        h.system().mint_to(ATTACKER, vara(10_000));
        let v = ready_launch_sorted(&h, true, 0).await;
        drive_to(&h, v, GradStep::AddLiquidity).await;
        let b = ready_launch_sorted(&h, true, 3).await; // Ready, next step WrapVara
        let a = queue_lp(&h, ATTACKER, "Graduate", (v,), gas * GIGA);
        let k = queue_lp(&h, KEEPER, "Graduate", (v,), 700 * GIGA);
        let kb = queue_lp(&h, KEEPER, "Graduate", (b,), 700 * GIGA);
        let res = run3(&h);
        let iv = h.info(v).await;
        let ib = h.info(b).await;
        let row = format!(
            "gas {gas}: attacker '{}' | keeper(V) '{}' refused {} | V {:?}/{:?} added {} failed_since {:?} extension {} | keeper(B) '{}' B {:?}/{:?} wrapped {}",
            reply_text(&res, a).escape_debug().to_string().chars().take(50).collect::<String>(),
            reply_text(&res, k).escape_debug().to_string().chars().take(50).collect::<String>(),
            refused_by_lock(&res, k),
            iv.state,
            iv.step,
            iv.liquidity_added,
            iv.failed_since,
            iv.listing_extension,
            reply_text(&res, kb).escape_debug().to_string().chars().take(30).collect::<String>(),
            ib.state,
            ib.step,
            ib.wrapped
        );
        println!("G3 RCA-02 {row}");
        assert!(ib.wrapped, "the bystander's wrap was stopped: {row}");
        assert!(iv.failed_since.is_none(), "a starved call started the victim's clock: {row}");
    }
}

/// G3 N-5, fix written: one launch can still be starved (an attacker's underfunded `Graduate`
/// takes the lock first in every block and the keeper's funded one is refused), but the blocks
/// the starved messages held the lock while a `Graduate` was refused no longer count toward the
/// listing deadline. On the reviewed code the attacker reached the deadline and unwound the
/// launch; now the unwind stays closed while the attack lasts and the launch lists once it stops.
/// Residual: the delay itself, for as long as the attacker pays (~1 starved message a block).
#[tokio::test]
async fn g3_n5_a_starved_graduate_never_brings_the_unwind_closer() {
    // An attacker gas at which the keeper's funded call is refused and nothing moves.
    let mut found = None;
    for gas in [40u64, 45, 50, 55, 60, 65, 70, 75, 80] {
        let h = setup_with(short_cfg).await;
        h.system().mint_to(ATTACKER, vara(10_000));
        let v = ready_launch_sorted(&h, true, 0).await;
        drive_to(&h, v, GradStep::FindOrCreatePair).await;
        let before = h.info(v).await;
        queue_lp(&h, ATTACKER, "Graduate", (v,), gas * GIGA);
        let k = queue_lp(&h, KEEPER, "Graduate", (v,), 700 * GIGA);
        let res = vec![h.system().run_next_block()];
        let after = h.info(v).await;
        let refused = refused_by_lock(&res, k);
        println!(
            "G3 N-5 scan gas {gas}: keeper refused {refused} | {:?}/{:?} -> {:?}/{:?} extension {}",
            before.state,
            before.step,
            after.state,
            after.step,
            after.listing_extension
        );
        if refused && after.step == before.step {
            found = Some((gas, h, v));
            break;
        }
    }
    let (gas, h, v) = found.expect("no attacker gas starved the keeper's call");
    let system = h.system();
    let info = h.info(v).await;
    let first_deadline = info.ready_at + info.listing_deadline_blocks;
    let (mut refused, mut rounds) = (0u32, 0u32);
    while system.block_height() < first_deadline + 50 {
        queue_lp(&h, ATTACKER, "Graduate", (v,), gas * GIGA);
        let k = queue_lp(&h, KEEPER, "Graduate", (v,), 700 * GIGA);
        let res = vec![system.run_next_block()];
        refused += refused_by_lock(&res, k) as u32;
        rounds += 1;
    }
    let info = h.info(v).await;
    let unwind = h.svc().unwind(v).with_params(|p| p.with_actor_id(actor(ATTACKER))).await;
    println!(
        "G3 N-5: {rounds} blocks of starvation at {gas} Ggas, keeper refused {refused}; {:?}/{:?}; deadline {first_deadline} -> {} (extension {}); attacker's Unwind at block {} -> {}",
        info.state,
        info.step,
        info.ready_at + info.listing_deadline_blocks + info.listing_extension,
        info.listing_extension,
        system.block_height(),
        err_text(&unwind)
    );
    assert!(refused * 10 >= rounds * 9, "the attack starved the keeper in most blocks: {refused}/{rounds}");
    assert!(info.listing_extension >= refused.min(info.listing_deadline_blocks), "every refused block moved the deadline, up to the BTA-01 cap");
    assert!(info.listing_extension <= info.listing_deadline_blocks, "BTA-01: the extension is capped");
    assert!(err_text(&unwind).contains("NotUnwindable"), "the starvation brought the unwind: {}", err_text(&unwind));
    assert!(info.failed_since.is_none());
    // The attacker stops: the keeper lists the launch.
    let log = drive_to_done(&h, v).await;
    let done = h.info(v).await;
    println!("G3 N-5: after the attack: {:?} (failures {log:?})", done.state);
    assert_eq!(done.state, LaunchState::Graduated);
}
