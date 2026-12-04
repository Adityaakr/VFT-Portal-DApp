//! Regression tests for the external audit of 2026-12-03 (`docs/audit-2026-12-03-fixes.md`).
//! Each test is named after the finding it closes and asserts the safe behaviour.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::prelude::*;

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
