//! Regression tests for the external audit of 2026-12-03 (`docs/audit-2026-12-03-fixes.md`).
//! Each test is named after the finding it closes and asserts the safe behaviour.
mod common;

use common::*;
use launchpad_app::wire::{decode_reply, encode_call};
use launchpad_client::{
    launchpad::{events::LaunchpadEvents, Launchpad as _},
    GradStep, LaunchState,
};
use sails_rs::{client::Event as _, prelude::*};

/// Sends one launchpad call, runs `blocks` blocks and returns the launchpad's events.
fn call_events(h: &Harness, from: u64, method: &str, args: impl Encode, value: u128, blocks: u32) -> Vec<LaunchpadEvents> {
    let system = h.system();
    let mid = system
        .get_program(h.launchpad_id)
        .unwrap()
        .send_bytes_with_value(from, encode_call("Launchpad", method, args), value);
    let (mut events, mut ok) = (Vec::new(), false);
    for _ in 0..blocks {
        let res = system.run_next_block();
        ok |= res.succeed.contains(&mid);
        for log in res.log() {
            if log.source() == h.launchpad_id && log.destination() == ActorId::zero() {
                if let Ok(e) = LaunchpadEvents::decode_event("Launchpad", log.payload()) {
                    events.push(e);
                }
            }
        }
    }
    assert!(ok, "{method} failed");
    events
}

/// Sends a launchpad call and reports whether the message failed.
fn call_fails(h: &Harness, from: u64, payload: Vec<u8>) -> bool {
    let system = h.system();
    let mid = system.get_program(h.launchpad_id).unwrap().send_bytes(from, payload);
    system.run_next_block().failed.contains(&mid)
}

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

fn donate_wvara(h: &Harness, from: u64, amount: u128) {
    call_raw(h.system(), h.wvara, from, encode_call("VftNativeExchange", "Mint", ()), amount);
    call_raw(h.system(), h.wvara, from, encode_call("Vft", "Transfer", (h.launchpad_id, U256::from(amount))), 0);
}

fn wvara_held(h: &Harness) -> U256 {
    vft_balance(h.system(), h.wvara, h.launchpad_id)
}

async fn assert_solvent(h: &Harness) {
    let (balance, liabilities) = (h.program_balance(), h.liabilities().await);
    assert!(balance >= liabilities, "balance {balance} < liabilities {liabilities}");
}

// ------------------------------------------------------------------------------- C-01

/// C-01 (a): two `Settle` steps in one block after a wVARA donation. Settle no longer burns any
/// "surplus" wVARA, so neither settle can spend the wrapped pool of a third launch.
#[tokio::test]
async fn c01_settles_in_one_block_never_spend_another_launchs_wvara() {
    let h = setup().await;
    let a1 = ready_launch(&h, "Settle One", "SA").await;
    let a2 = ready_launch(&h, "Settle Two", "SB").await;
    let c = ready_launch(&h, "Victim", "VC").await;
    drive_to(&h, a1, GradStep::Settle).await;
    drive_to(&h, a2, GradStep::Settle).await;
    assert_eq!(grad(&h, c).await.unwrap(), GradStep::FindOrCreatePair);
    let pool_c = h.info(c).await.pool_vara;
    let donation = vara(1);
    donate_wvara(&h, BUYER2, donation);
    let fees_before = h.info(a1).await.protocol_fees + h.info(a2).await.protocol_fees;

    let g1 = queue_launchpad_call(&h, BUYER2, "Graduate", (a1,), 0);
    let g2 = queue_launchpad_call(&h, BUYER2, "Graduate", (a2,), 0);
    let res = h.system().run_next_block();
    assert!(res.succeed.contains(&g1) && res.succeed.contains(&g2));
    h.system().run_to_block(h.system().block_height() + 3);
    assert_eq!(h.info(a1).await.state, LaunchState::Graduated);
    assert_eq!(h.info(a2).await.state, LaunchState::Graduated);

    // The donation stays where it was; the victim's pool is untouched.
    assert_eq!(wvara_held(&h), U256::from(pool_c + donation));
    // Settle books only each launch's own graduation-fee share as protocol fees.
    let own_share = 2 * ((vara(GRAD_FEE_VARA) - vara(PAIR_FEE_VARA)) / 2);
    let fees_after = h.info(a1).await.protocol_fees + h.info(a2).await.protocol_fees;
    assert_eq!(fees_after - fees_before, own_share);
    // The victim lists normally.
    grad_to_done(&h, c).await;
    assert_eq!(h.info(c).await.state, LaunchState::Graduated);
    assert_eq!(wvara_held(&h), U256::from(donation));
    assert_solvent(&h).await;
}

/// C-01 / M-02: if the shared wVARA balance is ever below the books, a deposit is refused
/// instead of silently using another launch's wVARA (the last depositor no longer carries it).
#[tokio::test]
async fn c01_add_liquidity_refuses_a_wvara_shortfall() {
    let h = setup().await;
    let a = ready_launch(&h, "Short One", "SO").await;
    let b = ready_launch(&h, "Short Two", "ST").await;
    drive_to(&h, a, GradStep::AddLiquidity).await;
    assert_eq!(grad(&h, b).await.unwrap(), GradStep::FindOrCreatePair);
    let expected = h.info(a).await.pool_vara + h.info(b).await.pool_vara;
    assert_eq!(wvara_held(&h), U256::from(expected));
    // Simulate a 1-planck shortfall: the test wVARA's unauthenticated balance setter, or with
    // TOKENATOR_MAINNET_WASM=1 a 1-planck burn by mainnet wVARA's burner (M-14).
    h.force_wvara_balance(h.launchpad_id, U256::from(expected - 1));
    let err = grad(&h, a).await.unwrap_err();
    assert!(err.contains("less wVARA than its books"), "{err}");
    let info = h.info(a).await;
    assert!(!info.liquidity_added && info.pre_add_balances.is_none());
    assert_eq!(wvara_held(&h), U256::from(expected - 1), "nothing was deposited");
}

// ------------------------------------------------------------------------------- C-03

/// C-03: wVARA, the RivrDEX factory, the LP burn address and the token code are fixed at
/// deployment. The old setters are gone, a treasury change only reaches future launches, every
/// config change is announced, and `Launched` publishes what the launch is bound to. (Since the
/// 2026-12-04 decisions every change also waits out the admin timelock, H-03.)
#[tokio::test]
async fn c03_dependencies_are_immutable_and_changes_are_announced() {
    let h = setup().await;
    let live = h.launch("Frozen Terms", "FZ").await;
    let frozen = h.info(live).await.addrs;

    // The removed setters are unknown routes now, whoever calls them.
    let addrs = launchpad_client::Addrs { rivr_factory: actor(BUYER), wvara: actor(BUYER), lp_dead: actor(BUYER), treasury: actor(BUYER) };
    assert!(call_fails(&h, ADMIN, encode_call("Launchpad", "SetAddresses", (addrs,))));
    assert!(call_fails(&h, ADMIN, encode_call("Launchpad", "SetVftCodeId", (CodeId::from([9u8; 32]),))));

    // The treasury can still move, for launches created afterwards, and the change is public.
    let events = call_events(&h, ADMIN, "QueueChange", (launchpad_client::AdminChange::Treasury(actor(BUYER2)),), 0, 1);
    assert!(events.iter().any(|e| matches!(e, LaunchpadEvents::ChangeQueued { .. })), "queueing is announced");
    h.system().run_to_block(h.system().block_height() + ADMIN_DELAY);
    let events = call_events(&h, ADMIN, "ApplyChange", (1u64,), 0, 1);
    let config = events
        .into_iter()
        .find_map(|e| match e {
            LaunchpadEvents::ConfigUpdated { setter, config } if setter == "Treasury" => Some(config),
            _ => None,
        })
        .expect("ConfigUpdated emitted");
    assert_eq!(config.addrs.treasury, actor(BUYER2));
    assert_eq!((config.addrs.wvara, config.addrs.rivr_factory, config.vft_code_id), (h.wvara, h.factory, h.vft_code));
    assert_eq!(h.info(live).await.addrs, frozen, "a live launch keeps its treasury");

    let terms = h.refresh_terms().await;
    let events = call_events(&h, CREATOR, "Launch", (meta("Later Terms", "LT"), [7u8; 32], U256::zero(), u128::MAX, terms), 0, 4);
    let (token, addrs, code) = events
        .into_iter()
        .find_map(|e| match e {
            LaunchpadEvents::Launched { token, addrs, vft_code_id, .. } => Some((token, addrs, vft_code_id)),
            _ => None,
        })
        .expect("Launched emitted");
    assert_eq!(addrs, h.info(token).await.addrs);
    assert_eq!(addrs.treasury, actor(BUYER2));
    assert_eq!(code, h.vft_code);

    let nominate = launchpad_client::AdminChange::Admin(actor(BUYER));
    for (method, args) in [("QueueChange", nominate.encode()), ("CancelChange", 2u64.encode()), ("SetPausedBuys", true.encode())] {
        let mut payload = encode_call("Launchpad", method, ());
        payload.extend(args);
        let mid = h.system().get_program(h.launchpad_id).unwrap().send_bytes(ADMIN, payload);
        let res = h.system().run_next_block();
        assert!(res.succeed.contains(&mid), "{method}");
        let announced = res.log().iter().any(|log| {
            log.destination() == ActorId::zero() && LaunchpadEvents::decode_event("Launchpad", log.payload()).is_ok()
        });
        assert!(announced, "{method} emits an event");
    }
}

// ------------------------------------------------------------------------------- H-03

/// H-03 / M-03: no gas budget below the measured floor is accepted, by the constructor or by
/// `SetGas`, so the admin cannot make every token call fail; a value at the floor still runs the
/// whole flow.
#[tokio::test]
async fn h03_gas_budgets_have_floors_and_the_floors_work() {
    use launchpad_app::service::{
        MIN_GAS_FOR_ADD_LIQUIDITY, MIN_GAS_FOR_CREATE_PAIR, MIN_GAS_FOR_TOKEN_OPS, MIN_GAS_FOR_VFT_INIT, MIN_REPLY_DEPOSIT,
    };
    let floors = launchpad_client::GasConfig {
        gas_for_vft_init: MIN_GAS_FOR_VFT_INIT,
        gas_for_token_ops: MIN_GAS_FOR_TOKEN_OPS,
        gas_for_reply_deposit: MIN_REPLY_DEPOSIT,
        reply_timeout: 100,
        gas_for_create_pair: MIN_GAS_FOR_CREATE_PAIR,
        gas_for_add_liquidity: MIN_GAS_FOR_ADD_LIQUIDITY,
    };
    let h = setup().await;
    let admin = |p: sails_rs::client::GtestParams| p.with_actor_id(actor(ADMIN));
    let below = [
        launchpad_client::GasConfig { gas_for_vft_init: MIN_GAS_FOR_VFT_INIT - 1, ..floors.clone() },
        launchpad_client::GasConfig { gas_for_token_ops: 0, ..floors.clone() },
        launchpad_client::GasConfig { gas_for_token_ops: MIN_GAS_FOR_TOKEN_OPS - 1, ..floors.clone() },
        launchpad_client::GasConfig { gas_for_reply_deposit: MIN_REPLY_DEPOSIT - 1, ..floors.clone() },
        launchpad_client::GasConfig { gas_for_create_pair: MIN_GAS_FOR_CREATE_PAIR - 1, ..floors.clone() },
        launchpad_client::GasConfig { gas_for_add_liquidity: MIN_GAS_FOR_ADD_LIQUIDITY - 1, ..floors.clone() },
    ];
    for gas in below {
        let res = h.svc().queue_change(launchpad_client::AdminChange::Gas(gas.clone())).with_params(admin).await;
        assert!(err_text(&res).contains("BadConfig"), "{gas:?} accepted: {}", err_text(&res));
    }
    assert_eq!(h.svc().config().await.unwrap().gas.gas_for_token_ops, gas_config().gas_for_token_ops);

    // Everything works at the floors: trade, sell, graduate, claim.
    h.set_gas(floors).await;
    let token = h.launch("Floor Gas", "FG").await;
    h.buy(token, BUYER2, vara(300)).await;
    let held = vft_balance(h.system(), token, actor(BUYER2));
    h.sell(token, BUYER2, held / 2).await;
    h.buy(token, BUYER, vara(1_000)).await;
    grad_to_done(&h, token).await;
    let paid = h.svc().claim_creator_fees(token).with_params(|p| p.with_actor_id(actor(CREATOR))).await.unwrap();
    assert!(paid.unwrap() > 0);
    assert_solvent(&h).await;
}

// ------------------------------------------------------------------------------- H-01

const GIGA: u64 = 1_000_000_000;

/// H-01: a `Graduate` with too little gas for its step, at any gas value and at any step, neither
/// marks the launch failed nor starts the unwind clock, so it cannot be used to veto a listing;
/// scanning the gas upwards still ends in a full graduation.
#[tokio::test]
async fn h01_starved_graduate_never_fails_the_launch() {
    let h = setup().await;
    let token = ready_launch(&h, "Veto Proof", "VP").await;
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    let mut gas = GIGA;
    while h.info(token).await.state != LaunchState::Graduated {
        assert!(gas < 750 * GIGA, "graduation never completed");
        program.send_bytes_with_gas(BUYER2, encode_call("Launchpad", "Graduate", (token,)), gas, 0);
        system.run_to_block(system.block_height() + 5);
        let info = h.info(token).await;
        assert!(!info.lock, "{:?} at {} Ggas left the lock set", info.step, gas / GIGA);
        assert_ne!(info.state, LaunchState::Failed, "{:?} at {} Ggas: {}", info.step, gas / GIGA, info.fail_reason);
        assert_eq!(info.failed_since, None, "{:?} at {} Ggas started the unwind clock", info.step, gas / GIGA);
        assert_solvent(&h).await;
        gas += 2 * GIGA;
    }
    // Nothing a starved call did can be used to unwind, however long one waits.
    system.run_to_block(system.block_height() + 1_001);
    let unwind = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    assert!(err_text(&unwind).contains("NotUnwindable"), "{}", err_text(&unwind));
}

/// H-01 (V1-02): at `AddLiquidity` a starved message used to store the pre-deposit snapshot and
/// fail to send the deposit; the next funded `Graduate` then resolved "nothing landed" as a
/// failure. Now the snapshot is dropped when the deposit is not sent, and a resolve that finds
/// nothing landed is a retry: the keeper's next call lists the token.
#[tokio::test]
async fn h01_starved_deposit_does_not_turn_the_next_attempt_into_a_failure() {
    let h = setup().await;
    let token = ready_launch(&h, "Snapshot Grief", "SG").await;
    drive_to(&h, token, GradStep::AddLiquidity).await;
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    // Every gas value from "cannot send the first call" to "can send everything but the deposit".
    for gas in (20..=320).step_by(4) {
        program.send_bytes_with_gas(BUYER2, encode_call("Launchpad", "Graduate", (token,)), gas * GIGA, 0);
        system.run_to_block(system.block_height() + 5);
        let info = h.info(token).await;
        if info.liquidity_added {
            break;
        }
        assert_eq!(info.failed_since, None, "{gas} Ggas started the unwind clock");
        assert!(info.pre_add_balances.is_none(), "{gas} Ggas left a snapshot of a deposit that was never sent");
        assert!(!info.lock);
    }
    if !h.info(token).await.liquidity_added {
        let next = grad(&h, token).await;
        assert_eq!(next, Ok(GradStep::BurnLp), "the funded attempt after the starved ones lists the token");
    }
    grad_to_done(&h, token).await;
    assert_eq!(h.info(token).await.failed_since, None);
}

// ------------------------------------------------------------------------------- M-01

/// Runs throttled blocks until exactly one queued message has executed. Returns false when the
/// queue is empty.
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

/// M-01: `Unwind` #1 takes the lock and waits; the queue stalls past its lock's expiry; `Unwind`
/// #2 takes the lock over and a `Graduate` arrives `hops` message generations later. The late
/// continuation of #1 used to clear the lock #2 held, and the launch could end `Aborted` with its
/// pool still wrapped, a state nothing can leave. Whatever the delay, it must not.
#[tokio::test]
async fn m01_a_late_continuation_cannot_release_someone_elses_lock() {
    for hops in 0..=6usize {
        let h = setup().await;
        let system = h.system();
        let proxies: Vec<ActorId> = (0..8u64)
            .map(|i| {
                let proxy = sails_rs::gtest::Program::from_binary_with_id(system, 4_000 + i, test_proxy::WASM_BINARY);
                proxy.send_bytes(ADMIN, Vec::<u8>::new());
                system.run_next_block();
                proxy.id()
            })
            .collect();
        let token = unwindable_launch(&h, "Stale Lock", "SL").await;
        let program = system.get_program(h.launchpad_id).unwrap();
        program.send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Unwind", (token,)), 300 * GIGA, 0);
        assert!(step_one(system), "Unwind #1 took the lock");
        program.send_bytes_with_gas(BUYER, encode_call("Launchpad", "Unwind", (token,)), 300 * GIGA, 0);
        queue_delayed(&h, &proxies, hops, BUYER2, encode_call("Launchpad", "Graduate", (token,)));
        for _ in 0..215 {
            system.run_next_block_with_allowance(1);
        }
        system.run_to_block(system.block_height() + 6);

        let info = h.info(token).await;
        assert!(
            !(info.state == LaunchState::Aborted && info.wrapped),
            "hops {hops}: Aborted with the pool still wrapped (step {:?})",
            info.step
        );
        // Whatever happened, the launch can still be finished: unwound, or graduated.
        if info.state != LaunchState::Aborted {
            let _ = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
            let after = h.info(token).await;
            if after.state != LaunchState::Aborted {
                grad_to_done(&h, token).await;
            }
        }
        let after = h.info(token).await;
        assert!(matches!(after.state, LaunchState::Aborted | LaunchState::Graduated), "hops {hops}: {:?}", after.state);
        if after.state == LaunchState::Aborted {
            assert!(!after.wrapped && after.escrow >= after.pool_vara, "hops {hops}: pool VARA back in escrow");
        }
        assert_solvent(&h).await;
    }
}

// ------------------------------------------------------------------------------- H-02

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

/// By name, so this test also builds against the code before the fix (no `Stuck` there).
fn is_stuck(state: &LaunchState) -> bool {
    format!("{state:?}") == "Stuck"
}

struct StallOutcome {
    stuck_seen: bool,
    final_state: LaunchState,
}

/// Sends the deposit step through a slow queue (`msgs` messages at 4 Ggas per block), then 101
/// blocks in which nothing runs: longer than the pair's own 100-block reply timeout, so the
/// pair's handler can time out after it pulled the pool's wVARA.
async fn stall_the_deposit(msgs: u32) -> StallOutcome {
    let h = setup().await;
    let bystander = ready_launch(&h, "Bystander", "BY").await;
    assert_eq!(grad(&h, bystander).await.unwrap(), GradStep::FindOrCreatePair);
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
    // The keeper keeps calling, long enough for any refund to arrive and the settle wait to pass.
    let mut stuck_seen = false;
    for _ in 0..8 {
        let _ = grad(&h, token).await;
        let info = h.info(token).await;
        stuck_seen |= is_stuck(&info.state);
        if info.state == LaunchState::Graduated || is_stuck(&info.state) {
            break;
        }
        // Half of `PAIR_SETTLE_BLOCKS`: the wait before a missing pool counts as kept.
        system.run_to_block(system.block_height() + 1_520);
    }
    // Whatever happened, the launch can be finished: listed, or unwound after the timeout (a
    // `Stuck` launch waits `stuck_timeout_blocks`, OD-4).
    let info = h.info(token).await;
    if info.state != LaunchState::Graduated {
        assert!(is_stuck(&info.state) || info.state == LaunchState::Failed, "msgs {msgs}: {:?}", info.state);
        let since = info.failed_since.expect("failure recorded");
        let wait = if is_stuck(&info.state) { STUCK_TIMEOUT } else { 1_000 };
        system.run_to_block((since + wait + 1).max(system.block_height() + 1));
        let unwind = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
        assert!(matches!(unwind, Ok(Ok(()))), "msgs {msgs}: unwind of {:?} -> {}", info.state, err_text(&unwind));
    }
    let final_state = h.info(token).await.state;
    // The bystander's wVARA was never touched: it lists normally afterwards.
    grad_to_done(&h, bystander).await;
    assert_eq!(h.info(bystander).await.state, LaunchState::Graduated, "msgs {msgs}: bystander");
    assert_solvent(&h).await;
    StallOutcome { stuck_seen, final_state }
}

/// H-02: a stall longer than the pair's reply timeout during the deposit. The pair used to keep
/// the pool's wVARA while the launchpad booked "nothing landed": the launch could neither list
/// nor unwind, and every other launch's unwind failed on the shared balance. Now every stall
/// position ends listed or unwound, the bystander lists, and the stuck case is reached.
#[tokio::test]
async fn h02_a_pair_that_keeps_the_pool_blocks_nobody() {
    let mut stuck = Vec::new();
    for msgs in (60..=110).step_by(2) {
        let out = stall_the_deposit(msgs).await;
        println!("H-02 stall after {msgs} messages: stuck {} final {:?}", out.stuck_seen, out.final_state);
        if out.stuck_seen {
            stuck.push(msgs);
        }
    }
    assert!(!stuck.is_empty(), "no stall position left the pool in the pair: the Stuck path was not exercised");
}

// ------------------------------------------------------------------------------- M-10

/// An unwound launch: failed for real at `ApproveWvara` (after paying the pair fee), timed out,
/// unwound.
async fn aborted_launch(h: &Harness, token: ActorId) {
    drive_to(h, token, GradStep::ApproveWvara).await;
    h.set_wvara_paused(true);
    assert!(grad(h, token).await.is_err());
    h.set_wvara_paused(false);
    let since = h.info(token).await.failed_since.unwrap();
    h.system().run_to_block(since + 1_001);
    h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    assert_eq!(h.info(token).await.state, LaunchState::Aborted);
}

/// M-10 (P5-03): after an unwind the exit was a race down the frozen curve with a 1 % fee: the
/// first seller got several times his money back and the last a fraction. Now every holder
/// redeems the same share of the escrow per token, whatever the order, and pays no fee.
#[tokio::test]
async fn m10_unwind_redemption_is_pro_rata_whatever_the_order() {
    let h = setup().await;
    let system = h.system();
    let token = h.launch("Fair Exit", "FE").await;
    h.buy(token, BUYER2, vara(100)).await; // early and cheap
    h.buy(token, BUYER, vara(1_000)).await; // late, completes the curve
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    aborted_launch(&h, token).await;

    let info = h.info(token).await;
    let (escrow, sold) = (info.escrow, info.curve_supply - info.real_remaining);
    let fees = (info.creator_fees, info.protocol_fees);
    let mut paid = 0u128;
    // The early buyer leaves first, in two parts; the late buyer last.
    let early = vft_balance(system, token, actor(BUYER2));
    let late = vft_balance(system, token, actor(BUYER));
    assert_eq!(early + late, sold);
    for (who, amount) in [(BUYER2, early / 2), (BUYER2, early - early / 2), (BUYER, late)] {
        let quote = h.svc().quote_sell(token, amount).await.unwrap();
        let receipt = h.sell(token, who, amount).await;
        assert_eq!(U256::from(receipt.vara), quote.amount_out, "the quote is what is paid");
        assert_eq!(quote.fee_vara, 0, "no exit fee");
        // Same rate for everyone: escrow * amount / sold, to the planck.
        let fair = (U256::from(escrow) * amount / sold).low_u128();
        assert!(receipt.vara.abs_diff(fair) <= 1, "{} vs fair {fair}", receipt.vara);
        paid += receipt.vara;
    }
    assert!(escrow - paid <= 2, "the escrow is paid out to the last planck ({} left)", escrow - paid);
    let after = h.info(token).await;
    assert_eq!((after.creator_fees, after.protocol_fees), fees, "redemptions charge no fee");
    assert_solvent(&h).await;
}

// ------------------------------------------------------------------------------- P2A-02

/// P2A-02 / M-08: the 1 VARA `CreatePair` fee was fronted by the operating reserve and never
/// charged to an unwound launch, so launches between step 2 and `Settle`, or unwound, ate into
/// the reserve until `balance >= liabilities` broke. It is now charged to the launch's escrow
/// when paid: the reserve is untouched at every step, listed or unwound.
async fn free_reserve(h: &Harness) -> i128 {
    h.program_balance() as i128 - h.liabilities().await as i128
}

#[tokio::test]
async fn p2a02_the_pair_fee_never_comes_out_of_the_reserve() {
    let h = setup().await;
    let listed = ready_launch(&h, "Fee Listed", "FL").await;
    let unwound = ready_launch(&h, "Fee Unwound", "FU").await;
    let reserve = free_reserve(&h).await;
    assert_eq!(grad(&h, listed).await.unwrap(), GradStep::FindOrCreatePair);
    assert_eq!(grad(&h, listed).await.unwrap(), GradStep::ApproveToken);
    assert!(h.info(listed).await.pair_created_by_us);
    assert_eq!(free_reserve(&h).await, reserve, "creating the pair did not touch the reserve");
    aborted_launch(&h, unwound).await;
    assert!(h.info(unwound).await.pair_created_by_us);
    assert_eq!(free_reserve(&h).await, reserve, "an unwound launch paid its own pair fee");
    grad_to_done(&h, listed).await;
    assert_eq!(free_reserve(&h).await, reserve, "a listed launch paid its own pair fee");
}

// ------------------------------------------------------------------------------- M-08

/// M-08 (P2C-08): `min_free_balance = 0` was accepted, and each spawn's existential deposit was
/// then paid out of buyers' escrow (balance 299 VARA against liabilities 300). The floor must
/// cover at least one spawn; at that floor, launching until `LowReserve` keeps the books whole.
#[tokio::test]
async fn m08_the_reserve_floor_covers_a_spawn() {
    let h = setup().await;
    let admin = |p: sails_rs::client::GtestParams| p.with_actor_id(actor(ADMIN));
    let limits = |min_free_balance| launchpad_client::AdminChange::Limits {
        min_trade_vara: vara(1),
        min_free_balance,
        graduation_timeout_blocks: 1_000,
        launch_cooldown_blocks: 0,
    };
    let zero = h.svc().queue_change(limits(0)).with_params(admin).await;
    assert!(err_text(&zero).contains("reserve floor"), "{}", err_text(&zero));
    let ed = vara(1);
    h.admin_change(limits(ed)).await;
    // Launch at the floor until the reserve refuses; every launch has a buyer with escrow.
    let mut launched = 0;
    // Letters no look-alike rule maps, so every name and symbol has its own key.
    const ABC: &[u8] = b"cdfghjkpqxyz";
    for i in 0..40u32 {
        let tag: String = [ABC[(i / 12) as usize] as char, ABC[(i % 12) as usize] as char].iter().collect();
        let name = format!("Floor {tag}");
        let res = h
            .svc()
            .launch(meta(&name, &format!("F{}", tag.to_ascii_uppercase())), [i as u8; 32], U256::zero(), u128::MAX, h.terms().await)
            .with_params(|p| p.with_actor_id(actor(CREATOR)).with_value(vara(10)))
            .await;
        if err_text(&res).contains("LowReserve") {
            break;
        }
        assert!(matches!(res, Ok(Ok(_))), "{}", err_text(&res));
        launched += 1;
        assert!(h.program_balance() >= h.liabilities().await, "launch {i} spent escrow");
    }
    assert!(launched > 0);
    assert_solvent(&h).await;
}

// ------------------------------------------------------------------------------- M-06

/// M-06 (P2C-05): fees for the next launch were capped only below 100 %, so one admin message
/// could take 99.99 % of a creator's first buy and every later trade. The trade fee is now at
/// most 3 % and the graduation fee at most a quarter of the raise.
#[tokio::test]
async fn m06_fee_terms_are_capped() {
    let h = setup().await;
    let admin = |p: sails_rs::client::GtestParams| p.with_actor_id(actor(ADMIN));
    use launchpad_client::AdminChange::{Fees, RaiseTarget};
    for (fee, creator, grad_fee) in [(9_999u16, 0u16, vara(3)), (301, 0, vara(3)), (100, 50, vara(RAISE_VARA) / 4 + 1)] {
        let change = Fees { fee_bps: fee, creator_fee_bps: creator, graduation_fee_vara: grad_fee };
        let res = h.svc().queue_change(change).with_params(admin).await;
        assert!(err_text(&res).contains("BadConfig"), "{fee} bps, graduation fee {grad_fee}: {}", err_text(&res));
    }
    h.set_fees(300, 100, vara(RAISE_VARA) / 4).await;
    let raise = h.svc().queue_change(RaiseTarget(vara(RAISE_VARA) * 3)).with_params(admin).await;
    assert!(raise.is_ok(), "a larger raise keeps the fee within its cap");
    let shrink = h.svc().queue_change(RaiseTarget(vara(RAISE_VARA) / 2)).with_params(admin).await;
    assert!(err_text(&shrink).contains("BadConfig"), "a smaller raise cannot lift the fee over its cap");
}

// ------------------------------------------------------------------------------- M-07

async fn try_launch(h: &Harness, m: launchpad_client::TokenMeta) -> String {
    let res = h.svc().launch(m, [0u8; 32], U256::zero(), u128::MAX, h.terms().await).with_params(|p| p.with_actor_id(actor(CREATOR))).await;
    if matches!(res, Ok(Ok(_))) { String::from("accepted") } else { err_text(&res) }
}

/// M-07 (P2C-07, P5-08): look-alike names, reused symbols, reserved brands and markup were all
/// accepted next to the originals. Every case from the report is now refused, and honest
/// distinct names still pass.
#[tokio::test]
async fn m07_look_alikes_reused_symbols_and_reserved_names_are_refused() {
    let h = setup().await;
    for (name, symbol) in [("Pepe Coin", "PEPE"), ("Illuminati", "ILL"), ("DOGECOIN", "DOGE")] {
        assert_eq!(try_launch(&h, meta(name, symbol)).await, "accepted", "{name}");
    }
    let names = [
        "Pepe Coin.", "Pepe Coin'", "Pepe-Coin", "Pepe_Coin", "PepeCoin", "Pepe C0in", "Pepe Coln", "Pepe",
        "Pepe Official", "Pepe (Official)", "The Real Pepe", "P e p e", "IIIuminati", "lIluminati", "D0GECOIN",
        "DOGECOlN",
    ];
    for (i, name) in names.iter().enumerate() {
        let out = try_launch(&h, meta(name, &format!("X{i}A"))).await;
        assert!(out.contains("NameTaken") || out.contains("BadName"), "{name}: {out}");
    }
    for symbol in ["PEPE", "pepe", "PEP3", "ILL", "1LL", "DOGE", "D0GE"] {
        let out = try_launch(&h, meta("Fresh Name", symbol)).await;
        assert!(out.contains("SymbolTaken") || out.contains("BadSymbol"), "{symbol}: {out}");
    }
    for (name, symbol) in [
        ("Tokenator Official", "TKNO"),
        ("Wrapped VARA", "WV"),
        ("Fresh One", "WVARA"),
        ("Vara Network", "VN"),
        ("Tether USD", "TUSD"),
        ("Fresh Two", "USDT"),
        ("Bitcoin Gold", "BG"),
    ] {
        let out = try_launch(&h, meta(name, symbol)).await;
        assert!(out.contains("ReservedName"), "{name}/{symbol}: {out}");
    }
    for name in ["<b>Bold</b>", "<img src=x onerror=alert(1)>", "[click](https://evil.example)", "=1+1", "-1", "\"quoted\""] {
        let out = try_launch(&h, meta(name, "MK")).await;
        assert!(out.contains("BadName"), "{name}: {out}");
    }
    for symbol in ["<svg/onload=1>", "=HYPERLINK", "A B", "", "SEVENTEENCHARSXXX"] {
        let out = try_launch(&h, meta("Markup Free", symbol)).await;
        assert!(out.contains("BadSymbol"), "{symbol}: {out}");
    }
    assert!(h.svc().symbol_taken("p3pe".into()).await.unwrap());
    assert!(h.svc().symbol_taken("usdt".into()).await.unwrap());
    assert!(!h.svc().symbol_taken("FRSH".into()).await.unwrap());
    for (name, symbol) in [("Moon Rocket", "MOON"), ("Sun Rocket", "SUN"), ("Pepe Classic", "PEPEC")] {
        assert_eq!(try_launch(&h, meta(name, symbol)).await, "accepted", "{name}");
    }
}

/// P2C-11 / P2C-12: the image had no scheme rule and links only needed an `https://` prefix;
/// the description took invisible and bidi characters but refused a line break.
#[tokio::test]
async fn p2c11_12_links_and_descriptions_are_plain() {
    let h = setup().await;
    let mut i = 0u32;
    let mut with = |edit: &dyn Fn(&mut launchpad_client::TokenMeta)| {
        i += 1;
        let mut m = meta(&format!("Link Case {}", (b'a' + i as u8) as char), &format!("LC{}", (b'A' + i as u8) as char));
        edit(&mut m);
        m
    };
    let bad_images = ["javascript:alert(1)", "data:image/png;base64,AAAA", "http://tracker.example/p.gif", "ipfs://short", ""];
    for image in bad_images {
        let out = try_launch(&h, with(&|m| m.image = image.into())).await;
        assert!(out.contains("BadLink"), "image {image}: {out}");
    }
    let bad_links = [
        "https://tokenator.club@evil.example/x",
        "https://",
        "https://evil.example/\"><script>",
        "https://evil.example/<x>",
        "https://localhost/x",
        "javascript:alert(1)",
        "https://-bad-.example",
    ];
    for link in bad_links {
        let out = try_launch(&h, with(&|m| m.website = Some(link.into()))).await;
        assert!(out.contains("BadLink"), "link {link}: {out}");
    }
    let out = try_launch(&h, with(&|m| m.website = Some(format!("https://a.example/{}", "x".repeat(300))))).await;
    assert!(out.contains("LinkTooLong"), "{out}");
    for text in ["zero\u{200B}width", "bidi\u{200F}mark", "line\u{2028}sep", "tag\u{E0041}", "blank\u{3164}", "stack e\u{301}\u{301}\u{301}", "cr\r"] {
        let out = try_launch(&h, with(&|m| m.description = text.into())).await;
        assert!(out.contains("BadDescription"), "{text:?}: {out}");
    }
    let ok = try_launch(&h, with(&|m| {
        m.description = "Two lines,\nboth fine. Café é.".into();
        m.image = "https://images.example/logo.png".into();
        m.website = Some("https://tokenator-fan.example/about?x=1#top".into());
    }))
    .await;
    assert_eq!(ok, "accepted");
}

// ------------------------------------------------------------------------------- P2C-09

/// Sends `Launch` for `name` with `gas`; returns whether it was recorded.
fn launch_with_gas(h: &Harness, name: &str, symbol: &str, gas: u64) -> bool {
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    let payload = encode_call("Launchpad", "Launch", (meta(name, symbol), [0u8; 32], U256::zero(), u128::MAX, h.terms_version.get()));
    program.send_bytes_with_gas(CREATOR, payload, gas, 0);
    system.run_to_block(system.block_height() + 3);
    false
}

/// Scans the gas of a launch upwards. Returns (least gas at which the token is spawned, least
/// gas at which the launch is recorded); between the two the token is spawned and the launch
/// starves recording it, which costs the reserve a deposit.
async fn launch_gas_window(h: &Harness, name: &str, symbol: &str) -> (u64, u64) {
    let count = h.svc().launch_count().await.unwrap();
    let mut spawned_at = None;
    let mut gas = 60 * GIGA;
    loop {
        let free = h.program_balance() as i128 - h.liabilities().await as i128;
        launch_with_gas(h, name, symbol, gas);
        if h.svc().launch_count().await.unwrap() > count {
            return (spawned_at.unwrap_or(gas), gas);
        }
        if spawned_at.is_none() && h.program_balance() as i128 - h.liabilities().await as i128 != free {
            spawned_at = Some(gas);
        }
        gas += GIGA / 2;
        assert!(gas < 400 * GIGA);
    }
}

/// P2C-09: the launch table rehashes when the launch after a boundary (896, 1 792, ...) is
/// recorded. That insert came after the spawn await, so the gas window in which a launch
/// spawns its token and then starves recording it widened by the whole rehash at every
/// boundary: launches sent with the usual gas paid a token deposit from the reserve for
/// nothing, until someone paid for the rehash. The table now grows before the spawn, so the
/// window at a boundary is as narrow as anywhere else.
#[tokio::test]
async fn p2c09_a_launch_never_starves_after_its_spawn_at_a_table_boundary() {
    let h = setup().await;
    let system = h.system();
    h.set_launch_policy(5_000, 10_000).await;
    system.mint_to(ADMIN, vara(20_000));
    h.svc().top_up_reserve().with_params(|p| p.with_actor_id(actor(ADMIN)).with_value(vara(5_000))).await.unwrap();
    system.mint_to(CREATOR, vara(50_000));
    // Letters no look-alike rule maps, so every name and symbol has its own key.
    const ABC: &[u8] = b"cdfghjkpqxyz";
    let tag = |i: u32| -> String { [i / 1728, i / 144 % 12, i / 12 % 12, i % 12].iter().map(|&d| ABC[d as usize] as char).collect() };
    let label = |i: u32| (format!("Grow {}", tag(i)), format!("G{}", tag(i).to_ascii_uppercase()));
    // Launches #1..=#1 791: the table holds 1 792 before it must grow.
    for i in 0..1_791u32 {
        let (name, symbol) = label(i);
        h.launch(&name, &symbol).await;
    }
    let (n, s) = label(1_791);
    let (spawn_a, record_a) = launch_gas_window(&h, &n, &s).await;
    let (n, s) = label(1_792);
    let (spawn_b, record_b) = launch_gas_window(&h, &n, &s).await;
    let (wa, wb) = (record_a - spawn_a, record_b - spawn_b);
    println!(
        "P2C-09 launch #1 792: spawns from {} Ggas, recorded from {} Ggas; launch #1 793 (table grows): spawns from {} Ggas, recorded from {} Ggas",
        spawn_a / GIGA, record_a / GIGA, spawn_b / GIGA, record_b / GIGA
    );
    assert!(wb <= wa + GIGA, "the boundary launch can spawn and then starve over a wider gas range ({wb} vs {wa})");
    assert_solvent(&h).await;
}

// ------------------------------------------------------------------------------- C-02

/// C-02 (scenario 3): the RivrDEX admin's `AddPair` overwrites the factory's registration. The
/// launchpad used to follow whatever answered for the token, approve it and deposit the pool
/// there. Since the re-check (RCA-08, plan 4.5) the pair read at `FindOrCreatePair` is pinned and
/// the factory is never read again: the swapped-in pair (a real pair of another token here; the
/// pair of the right tokens is `recheck_a_ports::rcp_c02_*`) gets no approval and no wVARA, and
/// the launch lists in its own pair as if nothing happened.
#[tokio::test]
async fn c02_a_pair_swapped_by_the_factory_admin_gets_nothing() {
    let h = setup().await;
    let system = h.system();
    let token = ready_launch(&h, "Pair Swap", "PSW").await;
    drive_to(&h, token, GradStep::AddLiquidity).await;
    let pair = h.info(token).await.pair;
    // A real RivrDEX pair, but of wVARA and another token.
    let other = h.launch("Other Pair", "OPR").await;
    let factory = system.get_program(h.factory).unwrap();
    let mid = factory.send_bytes_with_value(BUYER2, encode_call("Factory", "CreatePair", (h.wvara, other)), vara(1));
    system.run_to_block(system.block_height() + 3);
    let _ = mid;
    let wrong = factory_get_pair(system, h.factory, h.wvara, other);
    assert!(!wrong.is_zero());
    let mid = factory.send_bytes(ADMIN, encode_call("Factory", "AddPair", (h.wvara, token, wrong)));
    assert!(system.run_next_block().succeed.contains(&mid), "the factory admin overwrote the pair");
    assert_eq!(factory_get_pair(system, h.factory, h.wvara, token), wrong);

    grad_to_done(&h, token).await;
    let info = h.info(token).await;
    assert_eq!((info.state, info.pair), (LaunchState::Graduated, pair), "listed in the pinned pair");
    let allowance = |t: ActorId| query::<U256>(system, t, "Vft", "Allowance", (h.launchpad_id, wrong));
    assert_eq!((allowance(h.wvara), allowance(token)), (U256::zero(), U256::zero()), "nothing approved to the swapped-in pair");
    assert_eq!(pair_reserves(system, wrong), (U256::zero(), U256::zero()));
    assert_eq!(vft_balance(system, h.wvara, wrong), U256::zero());
    let (r0, r1) = pair_reserves(system, pair);
    let (t0, _) = pair_tokens(system, pair);
    let (rw, rt) = if t0 == h.wvara { (r0, r1) } else { (r1, r0) };
    assert_eq!((rw, rt), (U256::from(info.pool_vara), info.pool_tokens));
    assert_solvent(&h).await;
}

// ------------------------------------------------------------------------------- Lows

/// P2B-11: when the LP transfer's reply was lost, the retry found no LP and finished without
/// recording the burn: `Graduated` with `lp_burned == 0`. It now records what was burned. Since
/// the re-check (RCA-05) a `BurnLp` whose reply is lost defers the burn instead of holding the
/// listing; `BurnDeferredLp` then finds the LP gone and records what reached the dead address.
#[tokio::test]
async fn p2b11_a_lost_burn_reply_still_records_the_burned_lp() {
    let h = setup().await;
    let system = h.system();
    let token = ready_launch(&h, "Lost Burn", "LBN").await;
    drive_to(&h, token, GradStep::BurnLp).await;
    let program = system.get_program(h.launchpad_id).unwrap();
    program.send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Graduate", (token,)), 300 * GIGA, 0);
    for _ in 0..4 {
        assert!(step_one(system)); // Graduate, LP BalanceOf, its reply, the continuation that sends Transfer
    }
    for _ in 0..101 {
        system.run_next_block_with_allowance(1);
    }
    system.run_to_block(system.block_height() + 4);
    grad_to_done(&h, token).await;
    assert!(h.info(token).await.lp_burn_deferred, "the lost reply deferred the burn");
    let lp = h.svc().burn_deferred_lp(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
    let info = h.info(token).await;
    assert!(!info.lp_burn_deferred);
    assert_eq!(lp, info.lp_burned, "LpBurned reports what was recorded");
    let at_dead = vft_balance(system, info.pair, ActorId::from(LP_DEAD));
    assert_eq!(info.state, LaunchState::Graduated);
    assert!(!info.lp_burned.is_zero(), "the burn is recorded");
    assert_eq!(info.lp_burned + U256::from(1_000u32), at_dead, "lp_burned is what was burned");
}

/// P2C-14: the daily quota was a fixed window on `block / DAY_BLOCKS`, so two full quotas fit
/// in a few blocks across a boundary. It is now a sliding window over the last day.
#[tokio::test]
async fn p2c14_the_daily_quota_is_a_sliding_window() {
    let h = setup().await;
    let system = h.system();
    h.set_launch_policy(5_000, 3).await;
    // Three launches just before a day boundary.
    let day = launchpad_app::service::DAY_BLOCKS;
    let boundary = (system.block_height() / day + 1) * day;
    system.run_to_block(boundary - 3);
    for name in ["Quota Cf", "Quota Cg", "Quota Ch"] {
        h.launch(name, &name[6..].to_ascii_uppercase()).await;
    }
    // Past the boundary, the old window would hand out three more.
    system.run_to_block(boundary + 2);
    let out = try_launch(&h, meta("Quota Cj", "CJ")).await;
    assert!(out.contains("DailyLaunchLimit"), "{out}");
    // A day after the first of the three, one slot is free again.
    system.run_to_block(boundary - 3 + day + 2);
    assert_eq!(try_launch(&h, meta("Quota Ck", "CK")).await, "accepted");
}

/// P2A-05: quotes priced trades the entry points refuse (a sell on a `Ready` launch, a buy while
/// buys are paused). They now quote nothing for them.
#[tokio::test]
async fn p2a05_quotes_follow_the_entry_points() {
    let h = setup().await;
    let admin = |p: sails_rs::client::GtestParams| p.with_actor_id(actor(ADMIN));
    let trading = h.launch("Quote Open", "QOP").await;
    assert!(!h.svc().quote_buy(trading, vara(5)).await.unwrap().amount_out.is_zero());
    assert_eq!(h.svc().quote_buy(trading, vara(1) / 2).await.unwrap().amount_out, U256::zero(), "below the minimum trade");
    h.svc().set_paused_buys(true).with_params(admin).await.unwrap();
    assert_eq!(h.svc().quote_buy(trading, vara(5)).await.unwrap().amount_out, U256::zero(), "buys paused");
    h.svc().set_paused_buys(false).with_params(admin).await.unwrap();
    let ready = ready_launch(&h, "Quote Ready", "QRD").await;
    assert_eq!(h.svc().quote_sell(ready, tokens(1_000)).await.unwrap().amount_out, U256::zero(), "no sell once Ready");
    assert_eq!(h.svc().quote_buy(ready, vara(5)).await.unwrap().amount_out, U256::zero(), "no buy once Ready");
}

/// P2A-08 / P2C-16: a raise of a few planck (whole curve for free) and a zero pair fee were
/// accepted; the zero address could be nominated admin and a nomination never cleared.
#[tokio::test]
async fn p2a08_p2c16_config_and_admin_edges() {
    let h = setup().await;
    let admin = |p: sails_rs::client::GtestParams| p.with_actor_id(actor(ADMIN));
    use launchpad_client::AdminChange::{Admin, RaiseTarget};
    let tiny = h.svc().queue_change(RaiseTarget(vara(99))).with_params(admin).await;
    assert!(err_text(&tiny).contains("raise target below the minimum"), "{}", err_text(&tiny));
    let zero = h.svc().queue_change(Admin(ActorId::zero())).with_params(admin).await;
    assert!(err_text(&zero).contains("ZeroAddress"), "{}", err_text(&zero));
    h.admin_change(Admin(actor(BUYER))).await;
    h.admin_change(Admin(actor(ADMIN))).await; // clears the nomination
    let accept = h.svc().accept_admin().with_params(|p| p.with_actor_id(actor(BUYER))).await;
    assert!(err_text(&accept).contains("NotPendingAdmin"), "{}", err_text(&accept));
}

/// P2B-03b: a third party's dust `AddLiquidity` sent just before a stall longer than the pair's
/// reply timeout leaves the RivrDEX pair `Busy` for good, before the launch even sells out.
/// Listing then needs RivrDEX to clear its pair, but the launch must not be frozen for ever.
/// Since the re-check the pair's refusals are not the launch's failure (RCA-01: anyone can make
/// a pair refuse), so no unwind clock starts; the exit is the listing deadline counted from
/// `Ready` (OD-3), after which the holders redeem.
#[tokio::test]
async fn p2b03b_a_pair_left_busy_before_graduation_ends_unwindable() {
    let h = setup().await;
    let system = h.system();
    let mut token = ActorId::zero();
    for c in "cdfghjkpqxyz".chars() {
        let t = h.launch(&format!("Busy Pair {c}"), &format!("BP{}", c.to_ascii_uppercase())).await;
        if h.wvara < t {
            token = t;
            break;
        }
    }
    assert!(!token.is_zero(), "no token sorted after wVARA");
    h.buy(token, BUYER, vara(100)).await;

    call_raw(system, h.factory, BUYER2, encode_call("Factory", "CreatePair", (h.wvara, token)), vara(1));
    let pair = factory_get_pair(system, h.factory, h.wvara, token);
    call_raw(system, h.wvara, BUYER2, encode_call("VftNativeExchange", "Mint", ()), vara(1));
    vft_approve(system, h.wvara, BUYER2, pair, U256::from(1_000u32));
    system.get_program(pair).unwrap().send_bytes_with_gas(
        BUYER2,
        encode_call("Pair", "AddLiquidity", (U256::from(1_000u32), U256::one(), U256::zero(), U256::zero(), u64::MAX)),
        300 * GIGA,
        0,
    );
    assert!(step_one(system), "the pair took its lock and asked wVARA for the dust");
    for _ in 0..101 {
        system.run_next_block_with_allowance(1);
    }
    system.run_to_block(system.block_height() + 6);
    let lock: u8 = query(system, pair, "Pair", "Lock", ());
    assert_ne!(lock, 0, "the stall left the pair Busy (the precondition of P2B-03b)");

    h.buy(token, BUYER, vara(1_000)).await;
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    for _ in 0..12 {
        if grad(&h, token).await == Ok(GradStep::Done) {
            break;
        }
    }
    let info = h.info(token).await;
    assert_ne!(info.state, LaunchState::Graduated, "a Busy pair cannot take the deposit");
    assert_eq!(info.failed_since, None, "a refusing pair starts no unwind clock");
    let early = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&early).contains("NotUnwindable"), "{}", err_text(&early));
    system.run_to_block(info.ready_at + LISTING_DEADLINE);
    // A deposit still in flight is settled first; then the deadline closes the steps before it.
    for _ in 0..3 {
        if h.info(token).await.pre_add_balances.is_none() {
            break;
        }
        let _ = grad(&h, token).await;
    }
    let late = grad(&h, token).await;
    assert!(late.as_ref().is_err_and(|e| e.contains("ListingDeadlinePassed")), "{late:?}");
    h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await.unwrap().unwrap();
    assert_eq!(h.info(token).await.state, LaunchState::Aborted);
    let held = vft_balance(system, token, actor(BUYER));
    let before = h.balance(BUYER);
    h.sell(token, BUYER, held).await;
    assert!(h.balance(BUYER) > before, "the holder redeems");
    assert_solvent(&h).await;
}

/// P3-10: the curve token's `TransferToUsers` credited the recipients, then set the sender's
/// balance to "balance minus total", so a sender listed among the recipients lost its own share.
#[tokio::test]
async fn p3_10_transfer_to_users_keeps_the_senders_own_share() {
    let h = setup().await;
    let system = h.system();
    let token = ready_launch(&h, "Self Send", "SLF").await;
    grad_to_done(&h, token).await;
    let (mine, theirs) = (vft_balance(system, token, actor(BUYER)), vft_balance(system, token, actor(BUYER2)));
    let reply = call_raw(
        system,
        token,
        BUYER,
        encode_call("Vft", "TransferToUsers", (vec![actor(BUYER), actor(BUYER2)], tokens(10))),
        0,
    );
    assert!(decode_reply::<bool>("Vft", "TransferToUsers", &reply).unwrap());
    assert_eq!(vft_balance(system, token, actor(BUYER)), mine - tokens(10), "only the share sent to others leaves");
    assert_eq!(vft_balance(system, token, actor(BUYER2)), theirs + tokens(10));
}
