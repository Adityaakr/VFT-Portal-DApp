//! Regression tests for the owners' decisions of 2026-12-04 on the open items of the
//! 2026-12-03 audit (`docs/audit-2026-12-03-fixes.md`). Each test is named after the finding it
//! closes and asserts the decided behaviour.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::{gtest::BlockRunResult, prelude::*};

/// Sends one launchpad call as raw bytes, runs `blocks` blocks and returns every block result.
fn run_call(h: &Harness, from: u64, method: &str, args: impl Encode, value: u128, blocks: u32) -> (MessageId, Vec<BlockRunResult>) {
    let system = h.system();
    let mid = system
        .get_program(h.launchpad_id)
        .unwrap()
        .send_bytes_with_value(from, encode_call("Launchpad", method, args), value);
    (mid, (0..blocks).map(|_| system.run_next_block()).collect())
}

/// The events `program` emitted in `results` whose name is `name`, as their encoded fields.
fn events_named(results: &[BlockRunResult], program: ActorId, service: &str, name: &str) -> Vec<Vec<u8>> {
    let mut prefix = String::from(service).encode();
    prefix.extend(String::from(name).encode());
    results
        .iter()
        .flat_map(|r| r.log().iter())
        .filter(|log| log.source() == program && log.destination() == ActorId::zero())
        .filter_map(|log| log.payload().strip_prefix(prefix.as_slice()).map(<[u8]>::to_vec))
        .collect()
}

async fn grad(h: &Harness, token: ActorId) -> Result<GradStep, String> {
    match h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await {
        Ok(Ok(step)) => Ok(step),
        Ok(Err(e)) => Err(format!("{e:?}")),
        Err(e) => Err(format!("trap: {}", err_text::<()>(&Err(e)))),
    }
}

// ------------------------------------------------------------------------------- P3-14

/// Mirror of the curve token's `Role` enum (`Admin`, `Minter`, `Burner`).
#[derive(Debug, PartialEq, Eq, Decode)]
enum Role {
    Admin,
    Minter,
    Burner,
}

/// P3-14: the curve token announces its initial supply (to the launchpad, with transfers
/// locked) when it is created, and every role the launchpad gives up at graduation.
#[tokio::test]
async fn p3_14_curve_token_announces_its_initial_mint_and_role_changes() {
    let h = setup().await;
    let (_, results) = run_call(&h, CREATOR, "Launch", (meta("Event Token", "EVT"), [7u8; 32], U256::zero()), 0, 3);
    let token = *h.svc().launches().await.unwrap().last().expect("launched");
    let init = events_named(&results, token, "Vft", "Initialized");
    assert_eq!(init.len(), 1, "one Initialized event from the constructor");
    let (admin, initial, max, locked) = <(ActorId, U256, U256, bool)>::decode(&mut init[0].as_slice()).unwrap();
    assert_eq!((admin, initial, max, locked), (h.launchpad_id, tokens(TOTAL_SUPPLY_TOKENS), tokens(TOTAL_SUPPLY_TOKENS), true));

    h.buy(token, BUYER, vara(1_000)).await;
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    let mut revoked = Vec::new();
    for _ in 0..30 {
        if h.info(token).await.state == LaunchState::Graduated {
            break;
        }
        let (_, results) = run_call(&h, KEEPER, "Graduate", (token,), 0, 4);
        for raw in events_named(&results, token, "Vft", "RoleRevoked") {
            revoked.push(<(Role, ActorId)>::decode(&mut raw.as_slice()).unwrap());
        }
    }
    assert_eq!(h.info(token).await.state, LaunchState::Graduated);
    assert_eq!(
        revoked,
        vec![(Role::Minter, h.launchpad_id), (Role::Burner, h.launchpad_id), (Role::Admin, h.launchpad_id)],
        "each role the launchpad gives up is announced once"
    );
    let _ = grad(&h, token).await;
}

// ------------------------------------------------------------------------------- M-07

/// M-07 (reviewed 2026-12-04): the tokens bridged to Vara, more major tickers and the
/// platform's organisations are reserved, and `9` / `2` / `6` fold like the other look-alikes.
#[tokio::test]
async fn m07_bridged_tokens_and_organisations_are_reserved() {
    let h = setup().await;
    for (name, symbol) in [("Wrapped Coin", "WUSDC"), ("Bridged", "W3TH"), ("Gear Foundation Fan", "GFF"), ("Supporters DAO Club", "SDC"), ("Ninth", "9EAR")] {
        let res = h
            .svc()
            .launch(meta(name, symbol), [7u8; 32], U256::zero())
            .with_params(|p| p.with_actor_id(actor(CREATOR)))
            .await;
        assert!(err_text(&res).contains("ReservedName"), "{name} / {symbol}: {}", err_text(&res));
    }
    // An ordinary name with a short ticker inside it still launches.
    h.launch("Solar Cat", "SOLCAT").await;
}
