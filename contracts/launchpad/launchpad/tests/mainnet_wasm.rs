//! The harness switch `TOKENATOR_MAINNET_WASM` (audit 2026-12-03, M-14): the whole suite runs
//! against the RivrDEX and wVARA code built from source (default) or against the code that runs
//! on Vara mainnet (`=1`, blobs from `pnpm fetch:mainnet-wasm` in devnet/). These tests check
//! that the switch really selects that code, so a run can never claim mainnet code it did not use.
mod common;

use common::*;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::prelude::*;

#[test]
fn m14_the_switch_is_1_or_unset() {
    assert!(!parse_mainnet_switch(None));
    assert!(!parse_mainnet_switch(Some("")));
    assert!(!parse_mainnet_switch(Some("0")));
    assert!(parse_mainnet_switch(Some("1")));
    assert!(parse_mainnet_switch(Some(" 1\n")));
    for typo in ["true", "yes", "2", "mainnet"] {
        let refused = std::panic::catch_unwind(|| parse_mainnet_switch(Some(typo))).is_err();
        assert!(refused, "{typo:?} must not quietly run the default suite");
    }
}

#[tokio::test]
async fn m14_the_dependencies_are_the_selected_code() {
    let h = setup().await;
    let system = h.system();
    let name: String = query(system, h.wvara, "VftMetadata", "Name", ());
    if mainnet_wasm() {
        assert_eq!(hex(h.pair_code.into_bytes()), MAINNET_PAIR_CODE_ID);
        assert_eq!(name, "Wrapped Vara");
        // Only mainnet wVARA has the bridge's single-holder roles; the test app has AccessControl.
        let pauser: ActorId = query(system, h.wvara, "VftAdmin", "Pauser", ());
        assert_eq!(pauser, actor(ADMIN));
    } else {
        assert_ne!(hex(h.pair_code.into_bytes()), MAINNET_PAIR_CODE_ID);
        assert_ne!(name, "Wrapped Vara", "the default suite runs on the awesome-sails test app");
    }

    // Either way the pair a graduation lists on runs that code and holds the pool.
    let token = h.launch("Code Check", "CODE").await;
    h.buy(token, BUYER, vara(300)).await;
    assert!(h.buy(token, BUYER2, vara(1_000)).await.completed_curve);
    for _ in 0..20 {
        let done = h
            .svc()
            .graduate(token)
            .with_params(|p| p.with_actor_id(actor(KEEPER)))
            .await
            .expect("graduate call")
            .expect("graduate ok");
        if done == GradStep::Done {
            break;
        }
    }
    let info = h.info(token).await;
    assert_eq!(info.state, LaunchState::Graduated);
    let pair = factory_get_pair(system, h.factory, h.wvara, token);
    let (r0, r1) = pair_reserves(system, pair);
    let (t0, _) = pair_tokens(system, pair);
    let (wvara_reserve, token_reserve) = if t0 == h.wvara { (r0, r1) } else { (r1, r0) };
    assert_eq!((wvara_reserve, token_reserve), (U256::from(info.pool_vara), info.pool_tokens));
}
