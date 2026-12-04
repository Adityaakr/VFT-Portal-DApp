//! Regression tests for the external audit of 2026-12-03 (`docs/audit-2026-12-03-fixes.md`).
//! Each test is named after the finding it closes and asserts the safe behaviour.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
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
    // Simulate a 1-planck shortfall with the test wVARA's unauthenticated balance setter.
    call_raw(
        h.system(),
        h.wvara,
        ADMIN,
        encode_call("Test", "Set", (Vec::<(ActorId, ActorId, U256, u32)>::new(), vec![(h.launchpad_id, U256::from(expected - 1))], 100u32)),
        0,
    );
    let err = grad(&h, a).await.unwrap_err();
    assert!(err.contains("less wVARA than its books"), "{err}");
    let info = h.info(a).await;
    assert!(!info.liquidity_added && info.pre_add_balances.is_none());
    assert_eq!(wvara_held(&h), U256::from(expected - 1), "nothing was deposited");
}

// ------------------------------------------------------------------------------- C-03

/// C-03: wVARA, the RivrDEX factory, the LP burn address and the token code are fixed at
/// deployment. The old setters are gone, `SetTreasury` only reaches future launches, every config
/// change is announced, and `Launched` publishes what the launch is bound to.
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
    let events = call_events(&h, ADMIN, "SetTreasury", (actor(BUYER2),), 0, 1);
    let config = events
        .into_iter()
        .find_map(|e| match e {
            LaunchpadEvents::ConfigUpdated { setter, config } if setter == "SetTreasury" => Some(config),
            _ => None,
        })
        .expect("ConfigUpdated emitted");
    assert_eq!(config.addrs.treasury, actor(BUYER2));
    assert_eq!((config.addrs.wvara, config.addrs.rivr_factory, config.vft_code_id), (h.wvara, h.factory, h.vft_code));
    assert_eq!(h.info(live).await.addrs, frozen, "a live launch keeps its treasury");

    let events = call_events(&h, CREATOR, "Launch", (meta("Later Terms", "LT"), [7u8; 32], U256::zero()), 0, 4);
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

    for (method, args) in [("SetAdmin", actor(BUYER).encode()), ("SetPausedBuys", true.encode())] {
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
        let res = h.svc().set_gas(gas.clone()).with_params(admin).await;
        assert!(err_text(&res).contains("BadConfig"), "{gas:?} accepted: {}", err_text(&res));
    }
    assert_eq!(h.svc().config().await.unwrap().gas.gas_for_token_ops, gas_config().gas_for_token_ops);

    // Everything works at the floors: trade, sell, graduate, claim.
    h.svc().set_gas(floors).with_params(admin).await.unwrap();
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
