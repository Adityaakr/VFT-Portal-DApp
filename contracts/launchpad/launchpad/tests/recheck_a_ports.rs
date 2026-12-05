//! Re-check of 2026-12-04, slice A: `recheck_a_ports.rs` (ports of the original PoCs to the new
//! API), with the one that showed an issue inverted (plan 4.5, RCA-08; plan 4.3).
//!   * C-02 / P3-03: `audit_mythos_p3_rivrdex.rs::p3_factory_admin_add_pair_redirects_the_listing`
//!     (a pair built from the same code, same two tokens, admin = thief, registered with
//!     `Factory.AddPair` mid-graduation). On 5f0d2d6 the launchpad followed it and the thief took
//!     the whole pool. The pair is now pinned at `FindOrCreatePair`: the rogue pair gets nothing.
//!   * C-01 / P2B-01: `audit_mythos_p2b_settle_race.rs` (a) and (b), and the same interleavings
//!     against the wVARA steps (deposit, unwind, wrap in one block at every delay). These asserted
//!     the safe behaviour already; with the wVARA lock gone, none of the delayed steps is refused.
//!   * M-03: the gas floors cover the wrap's booking and the unwind (safe behaviour, unchanged).
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::{gtest::Program, prelude::*};

const GIGA: u64 = 1_000_000_000;
const THIEF: u64 = 66;
const ROGUE_PAIR_ID: u64 = 7_777;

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

fn wvara_held(h: &Harness) -> U256 {
    vft_balance(h.system(), h.wvara, h.launchpad_id)
}

#[derive(Encode)]
struct PairConfig {
    gas_for_token_ops: u64,
    gas_for_reply_deposit: u64,
    reply_timeout: u32,
    gas_for_full_tx: u64,
}

/// C-02 / P3-03, the ORIGINAL PoC, inverted. A pair of the right two tokens whose admin is the
/// thief answers `GetTokens` exactly like the honest one, and the factory's admin registers it
/// over the honest pair mid-graduation. The launchpad used to follow it (`PairChanged`), approve
/// it and deposit the pool there, and the thief took it with `MigrateAllLiquidity`. Now the
/// launch lists in the pair it pinned, with no failure on the way, and the rogue pair gets no
/// approval, no wVARA and no tokens.
#[tokio::test]
async fn rcp_c02_a_rogue_pair_of_the_right_tokens_gets_nothing() {
    let h = setup().await;
    let system = h.system();
    system.mint_to(THIEF, vara(100));
    let token = ready_launch(&h, "Redirect", "RDR").await;
    drive_to(&h, token, GradStep::AddLiquidity).await;
    let honest_pair = h.info(token).await.pair;

    let name = if mainnet_wasm() { "mainnet_rivr_pair.wasm" } else { "rivr_pair.opt.wasm" };
    let wasm = std::fs::read(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests-wasm").join(name)).unwrap();
    let rogue = Program::from_binary_with_id(system, ROGUE_PAIR_ID, wasm);
    let (t0, t1) = if h.wvara < token { (h.wvara, token) } else { (token, h.wvara) };
    let cfg = PairConfig {
        gas_for_token_ops: 20_000_000_000,
        gas_for_reply_deposit: 20_000_000_000,
        reply_timeout: 100,
        gas_for_full_tx: 100_000_000_000,
    };
    let mut init = String::from("New").encode();
    init.extend((cfg, t0, t1, ActorId::zero(), ActorId::zero(), actor(THIEF)).encode());
    let mid = rogue.send_bytes(THIEF, init);
    assert!(system.run_next_block().succeed.contains(&mid), "rogue pair init");
    let rogue_id = rogue.id();
    // The factory admin registers it over the honest pair, mid-graduation.
    call_raw(system, h.factory, ADMIN, encode_call("Factory", "AddPair", (h.wvara, token, rogue_id)), 0);
    assert_eq!(factory_get_pair(system, h.factory, h.wvara, token), rogue_id);

    let mut log = Vec::new();
    for _ in 0..30 {
        match grad(&h, token).await {
            Ok(GradStep::Done) => break,
            Ok(_) => {}
            Err(e) => log.push(e),
        }
    }
    let info = h.info(token).await;
    let allowance = |t: ActorId| query::<U256>(system, t, "Vft", "Allowance", (h.launchpad_id, rogue_id));
    println!("RECHECK C-02 inverted: failures on the way {log:?}");
    println!(
        "RECHECK C-02 inverted: launch {:?}, pair {} (honest {honest_pair}, rogue {rogue_id}), rogue pair holds wVARA {} tokens {}, honest pair holds wVARA {}",
        info.state,
        info.pair,
        vft_balance(system, h.wvara, rogue_id),
        vft_balance(system, token, rogue_id),
        vft_balance(system, h.wvara, honest_pair)
    );
    assert!(log.is_empty(), "the redirect caused no failure");
    assert_eq!(info.state, LaunchState::Graduated);
    assert_eq!(info.pair, honest_pair, "the launchpad listed on its pinned pair");
    assert_eq!((allowance(h.wvara), allowance(token)), (U256::zero(), U256::zero()), "nothing approved to the rogue pair");
    assert_eq!((vft_balance(system, h.wvara, rogue_id), vft_balance(system, token, rogue_id)), (U256::zero(), U256::zero()));
    let (r0, r1) = pair_reserves(system, honest_pair);
    let (rw, rt) = if t0 == h.wvara { (r0, r1) } else { (r1, r0) };
    assert_eq!((rw, rt), (U256::from(info.pool_vara), info.pool_tokens), "the pool is in the honest pair");
    // The thief's migration of the rogue pair takes nothing.
    rogue.send_bytes(THIEF, encode_call("Pair", "MigrateAllLiquidity", (actor(THIEF),)));
    system.run_next_block();
    let (w, t) = (vft_balance(system, h.wvara, actor(THIEF)), vft_balance(system, token, actor(THIEF)));
    println!("RECHECK C-02 inverted: after MigrateAllLiquidity the thief holds wVARA {w} and tokens {t}");
    assert_eq!((w, t), (U256::zero(), U256::zero()));
}

fn deploy_proxies(system: &sails_rs::gtest::System, n: u64) -> Vec<ActorId> {
    (0..n)
        .map(|i| {
            let proxy = Program::from_binary_with_id(system, 4_000 + i, test_proxy::WASM_BINARY);
            proxy.send_bytes(ADMIN, Vec::<u8>::new());
            system.run_next_block();
            proxy.id()
        })
        .collect()
}

/// Queues `payload` for the launchpad behind `hops` forwarding programs (0 = directly).
fn queue_delayed(h: &Harness, proxies: &[ActorId], hops: usize, from: u64, payload: Vec<u8>) {
    let system = h.system();
    if hops == 0 {
        system.get_program(h.launchpad_id).unwrap().send_bytes_with_gas(from, payload, 700 * GIGA, 0);
        return;
    }
    let mut inner = (h.launchpad_id, payload).encode();
    for proxy in proxies[1..hops].iter().rev() {
        inner = (*proxy, inner).encode();
    }
    system.get_program(proxies[0]).unwrap().send_bytes_with_gas(from, inner, 700 * GIGA, 0);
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

/// What the books imply the launchpad must hold in wVARA: the pool of every launch that is
/// wrapped and has not deposited.
async fn books(h: &Harness, launches: &[ActorId]) -> u128 {
    let mut sum = 0;
    for t in launches {
        let i = h.info(*t).await;
        if i.wrapped && !i.liquidity_added {
            sum += i.pool_vara;
        }
    }
    sum
}

/// C-01 / P2B-01 (b), the ORIGINAL interleaving: `Graduate(A)` at Settle with `Unwind(B)` landing
/// `hops` generations later, a third launch's pool wrapped. Asserts the SAFE behaviour.
#[tokio::test]
async fn rcp_c01b_unwind_inside_a_settle_takes_nothing() {
    for hops in 0..=9usize {
        let h = setup().await;
        let system = h.system();
        let proxies = deploy_proxies(system, 10);
        let b = unwindable_launch(&h, "Unwind Me", "UWM").await;
        let a = ready_launch(&h, "Settler", "STL").await;
        let c = ready_launch(&h, "Victim", "VCT").await;
        drive_to(&h, a, GradStep::Settle).await;
        assert_eq!(grad(&h, c).await.unwrap(), GradStep::FindOrCreatePair);
        let fees_before = h.info(a).await.protocol_fees;
        let own_share = h.info(a).await.escrow / 2;
        system.get_program(h.launchpad_id).unwrap().send_bytes_with_gas(BUYER2, encode_call("Launchpad", "Graduate", (a,)), 700 * GIGA, 0);
        queue_delayed(&h, &proxies, hops, BUYER2, encode_call("Launchpad", "Unwind", (b,)));
        system.run_to_block(system.block_height() + 5);
        let held = wvara_held(&h);
        let expect = books(&h, &[a, b, c]).await;
        let (ia, ib) = (h.info(a).await, h.info(b).await);
        println!(
            "RECHECK C-01b hops {hops}: wVARA held {held} books {expect}; A {:?} protocol fees +{} (own share {own_share}); B {:?}",
            ia.state,
            ia.protocol_fees - fees_before,
            ib.state
        );
        assert_eq!(held, U256::from(expect), "hops {hops}: the shared balance equals the books");
        assert_eq!(ia.protocol_fees - fees_before, own_share, "hops {hops}: Settle booked only its own fee share");
        let (balance, liabilities) = (h.program_balance(), h.liabilities().await);
        assert!(balance >= liabilities, "hops {hops}: solvent");
    }
}

/// The same race against the wVARA steps: a deposit, an unwind and a wrap of three different
/// launches meet in one block at every pair of delays, with a 1-planck wVARA donation in the
/// balance. The shared balance must equal the books plus the donation, nothing may be refused,
/// and every launch must still be able to finish. Asserts the SAFE behaviour.
#[tokio::test]
async fn rcp_c01_new_wvara_steps_interleaved_keep_the_books_exact() {
    let mut refused = 0u32;
    let mut cases = 0u32;
    for i in [0usize, 1, 2, 3, 5, 8, 13, 21] {
        for j in [0usize, 2, 4, 7, 11, 16, 22] {
            let h = setup().await;
            let system = h.system();
            let proxies = deploy_proxies(system, 24);
            let b = unwindable_launch(&h, "Unwind Me", "UWM").await;
            let a = ready_launch(&h, "Depositor", "DPS").await;
            let c = ready_launch(&h, "Wrapper", "WRP").await;
            drive_to(&h, a, GradStep::AddLiquidity).await;
            call_raw(system, h.wvara, BUYER2, encode_call("VftNativeExchange", "Mint", ()), vara(1));
            call_raw(system, h.wvara, BUYER2, encode_call("Vft", "Transfer", (h.launchpad_id, U256::one())), 0);
            system.get_program(h.launchpad_id).unwrap().send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Graduate", (a,)), 700 * GIGA, 0);
            queue_delayed(&h, &proxies, i, BUYER2, encode_call("Launchpad", "Unwind", (b,)));
            queue_delayed(&h, &proxies[..], j, BUYER, encode_call("Launchpad", "Graduate", (c,)));
            system.run_to_block(system.block_height() + 6);
            let held = wvara_held(&h);
            let expect = books(&h, &[a, b, c]).await;
            let (ia, ib, ic) = (h.info(a).await, h.info(b).await, h.info(c).await);
            cases += 1;
            refused += (ib.state != LaunchState::Aborted) as u32 + (ic.state == LaunchState::Ready) as u32;
            assert_eq!(held, U256::from(expect) + U256::one(), "delays ({i},{j}): balance = books + donation; A {:?}/{:?} B {:?} C {:?}", ia.state, ia.step, ib.state, ic.state);
            assert!(h.program_balance() >= h.liabilities().await, "delays ({i},{j}): solvent");
            // Everybody can still finish.
            if ib.state != LaunchState::Aborted {
                h.svc().unwind(b).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
            }
            for t in [a, c] {
                for _ in 0..30 {
                    if grad(&h, t).await == Ok(GradStep::Done) {
                        break;
                    }
                }
                assert_eq!(h.info(t).await.state, LaunchState::Graduated, "delays ({i},{j})");
            }
            assert_eq!(wvara_held(&h), U256::one(), "delays ({i},{j}): only the donation is left");
            assert!(h.program_balance() >= h.liabilities().await);
        }
    }
    println!("RECHECK C-01 new design: {cases} interleavings, books exact in all; {refused} of the {} delayed wVARA steps were refused and had to be sent again", cases * 2);
    // On 5f0d2d6 every one of them was refused (WvaraBusy); the program-wide lock is gone.
    assert_eq!(refused, 0, "a launch's wVARA step was refused because of another launch's");
}

/// M-03 / P2B-06 / P2C-01: at the contract's own gas floors (reply deposit 10 Ggas, token ops
/// 10 Ggas) the wVARA mint and burn are still booked by `handle_reply`, an unwind works and the
/// holders redeem. Also prints what each execution of the wrap step burned. Asserts the SAFE
/// behaviour.
#[tokio::test]
async fn rcp_m03_gas_floors_cover_wrap_booking_and_unwind() {
    use launchpad_app::service::{MIN_GAS_FOR_ADD_LIQUIDITY, MIN_GAS_FOR_CREATE_PAIR, MIN_GAS_FOR_TOKEN_OPS, MIN_GAS_FOR_VFT_INIT, MIN_REPLY_DEPOSIT};
    let h = setup_with(|c| {
        c.gas.gas_for_vft_init = MIN_GAS_FOR_VFT_INIT;
        c.gas.gas_for_token_ops = MIN_GAS_FOR_TOKEN_OPS;
        c.gas.gas_for_reply_deposit = MIN_REPLY_DEPOSIT;
        c.gas.gas_for_create_pair = MIN_GAS_FOR_CREATE_PAIR;
        c.gas.gas_for_add_liquidity = MIN_GAS_FOR_ADD_LIQUIDITY;
        c.gas.reply_timeout = 10;
    })
    .await;
    let system = h.system();
    let token = ready_launch(&h, "Floor Gas", "FLG").await;
    let escrow = h.info(token).await.escrow;
    let mid = system.get_program(h.launchpad_id).unwrap().send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Graduate", (token,)), 100 * GIGA, 0);
    let res = system.run_next_block();
    let mut burned: Vec<(bool, u64)> = res.gas_burned.iter().map(|(id, g)| (*id == mid, *g)).collect();
    burned.sort();
    println!("RECHECK M-03 wrap step at the floors: gas burned per message (true = the Graduate message, all its executions): {burned:?}");
    let info = h.info(token).await;
    assert!(info.wrapped && info.step == GradStep::FindOrCreatePair, "the mint was booked by handle_reply with a 10 Ggas reply deposit");
    drive_to(&h, token, GradStep::ApproveWvara).await;
    h.set_wvara_paused(true);
    assert!(grad(&h, token).await.is_err());
    h.set_wvara_paused(false);
    system.run_to_block(h.info(token).await.failed_since.unwrap() + 1_000);
    h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    let after = h.info(token).await;
    println!("RECHECK M-03 unwind at the floors: {:?} wrapped {} escrow {} (before the wrap {escrow}, pair fee 1 VARA paid)", after.state, after.wrapped, after.escrow);
    assert_eq!((after.state, after.wrapped), (LaunchState::Aborted, false));
    assert_eq!(after.escrow, escrow - vara(PAIR_FEE_VARA));
    let held = vft_balance(system, token, actor(BUYER));
    h.sell(token, BUYER, held).await;
    assert!(h.program_balance() >= h.liabilities().await);
}
