//! Regression tests for the December 2026 end-to-end audit. Before the fixes a pair seeded
//! ahead of graduation could take a launch's raised VARA; now curve tokens cannot reach a pair
//! until the launchpad has listed them.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::prelude::*;

/// Attacker creates the pair and tries to seed it. Returns the pair and whether the deposit landed.
fn try_seed_pair(h: &Harness, who: u64, token: ActorId, wvara_amt: U256, token_amt: U256) -> (ActorId, bool) {
    let system = h.system();
    call_raw(system, h.factory, who, encode_call("Factory", "CreatePair", (h.wvara, token)), vara(1));
    let pair = factory_get_pair(system, h.factory, h.wvara, token);
    call_raw(system, h.wvara, who, encode_call("VftNativeExchange", "Mint", ()), wvara_amt.low_u128().max(vara(1)));
    assert!(vft_approve(system, h.wvara, who, pair, wvara_amt));
    assert!(vft_approve(system, token, who, pair, token_amt));
    let (t0, _) = pair_tokens(system, pair);
    let (a0, a1) = if t0 == h.wvara { (wvara_amt, token_amt) } else { (token_amt, wvara_amt) };
    let mid = system.get_program(pair).unwrap().send_bytes_with_gas(
        who,
        encode_call("Pair", "AddLiquidity", (a0, a1, U256::zero(), U256::zero(), u64::MAX)),
        300_000_000_000,
        0,
    );
    let res = system.run_next_block();
    system.run_to_block(system.block_height() + 3);
    (pair, res.succeed.contains(&mid))
}

async fn graduate_fully(h: &Harness, token: ActorId) {
    for _ in 0..25 {
        let step = h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
        if matches!(step, Ok(Ok(GradStep::Done))) {
            break;
        }
    }
}

fn transfer(h: &Harness, token: ActorId, from: u64, to: ActorId, value: U256) -> bool {
    let mid = h.system().get_program(token).unwrap().send_bytes_with_gas(
        from,
        encode_call("Vft", "Transfer", (to, value)),
        20_000_000_000,
        0,
    );
    h.system().run_next_block().succeed.contains(&mid)
}

/// The December PoC: a pair seeded with dust at an absurd price made the launchpad deposit a
/// quarter of the pool VARA against a fraction of a token. The seed can no longer happen, and
/// the listing takes all of the pool VARA at exactly the curve's final price.
#[tokio::test]
async fn a_pair_cannot_be_seeded_before_graduation() {
    let h = setup().await;
    let token = h.launch("Seed Lock", "SL").await;
    h.buy(token, BUYER2, vara(300)).await;
    let (pair, seeded) = try_seed_pair(&h, BUYER2, token, U256::from(640_000_000u64), U256::from(1u64));
    assert!(!seeded, "a holder moved curve tokens into a pair before graduation");
    assert_eq!(pair_reserves(h.system(), pair), (U256::zero(), U256::zero()));
    assert_eq!(vft_balance(h.system(), token, pair), U256::zero());

    h.buy(token, BUYER, vara(1_000)).await;
    let info = h.info(token).await;
    assert_eq!(info.state, LaunchState::Ready);
    graduate_fully(&h, token).await;
    assert_eq!(h.info(token).await.state, LaunchState::Graduated);
    let (r0, r1) = pair_reserves(h.system(), pair);
    let (t0, _) = pair_tokens(h.system(), pair);
    let (rw, rt) = if t0 == h.wvara { (r0, r1) } else { (r1, r0) };
    assert_eq!((rw, rt), (U256::from(info.pool_vara), info.pool_tokens), "listed at the curve's final price");
    assert_eq!(vft_balance(h.system(), h.wvara, h.launchpad_id), U256::zero());
}

/// Until graduation a curve token only moves between a holder and the launchpad; afterwards
/// it is an ordinary token.
#[tokio::test]
async fn curve_tokens_are_locked_until_graduation() {
    let h = setup().await;
    let token = h.launch("Locked", "LK").await;
    h.buy(token, BUYER2, vara(300)).await;
    let held = vft_balance(h.system(), token, actor(BUYER2));
    assert!(!transfer(&h, token, BUYER2, actor(BUYER), U256::from(1u64)), "wallet-to-wallet transfer");
    assert_eq!(vft_balance(h.system(), token, actor(BUYER2)), held);
    // Selling back still works: the launchpad is the other side.
    h.sell(token, BUYER2, held / 2).await;

    h.buy(token, BUYER, vara(1_000)).await;
    graduate_fully(&h, token).await;
    assert_eq!(h.info(token).await.state, LaunchState::Graduated);
    assert!(transfer(&h, token, BUYER2, actor(BUYER), U256::from(1u64)), "transfer after graduation");
}

/// What the pool does not take is the graduation fee: the pair fee comes out of it and the rest
/// is split between the creator and the treasury.
#[tokio::test]
async fn graduation_fee_is_split_between_creator_and_treasury() {
    let h = setup().await;
    let token = h.launch("Fee Split", "FS").await;
    h.buy(token, BUYER, vara(1_000)).await;
    let before = h.info(token).await;
    graduate_fully(&h, token).await;
    let after = h.info(token).await;
    assert_eq!(after.state, LaunchState::Graduated);
    let fee = before.escrow - before.pool_vara - before.pair_creation_fee;
    let to_creator = after.creator_fees - before.creator_fees;
    let to_treasury = after.protocol_fees - before.protocol_fees;
    assert_eq!(to_creator, fee / 2);
    assert_eq!(to_creator + to_treasury, fee);
    assert_eq!(after.escrow, 0);
}

/// A launch that sold out is not cancelled for waiting: before its listing deadline (OD-3, seven
/// days from `Ready`; `recheck_graduation::od3_*`) only a graduation that keeps failing can be
/// unwound.
#[tokio::test]
async fn a_ready_launch_cannot_be_unwound_however_long_it_waits() {
    let h = setup().await;
    let token = h.launch("Patient", "PT").await;
    h.buy(token, BUYER, vara(1_000)).await;
    h.system().run_to_block(h.system().block_height() + 5_000);
    let res = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&res).contains("NotUnwindable"), "{}", err_text(&res));
    graduate_fully(&h, token).await;
    assert_eq!(h.info(token).await.state, LaunchState::Graduated);
}

#[tokio::test]
async fn launches_are_limited_per_day() {
    let h = setup().await;
    h.set_launch_policy(5_000, 2).await;
    h.launch("Day One A", "DA").await;
    h.launch("Day One B", "DB").await;
    let third = h.svc().launch(meta("Day One C", "DC"), [0u8; 32], U256::zero(), u128::MAX, h.terms().await).with_params(|p| p.with_actor_id(actor(CREATOR))).await;
    assert!(err_text(&third).contains("DailyLaunchLimit"), "{}", err_text(&third));
    h.system().run_to_block(h.system().block_height() + 28_800);
    h.launch("Day Two A", "DC").await;
}

#[tokio::test]
async fn admin_changes_hands_only_when_accepted() {
    let h = setup().await;
    let mut s = h.svc();
    h.admin_change(launchpad_client::AdminChange::Admin(actor(BUYER))).await;
    assert_eq!(s.admin().await.unwrap(), actor(ADMIN));
    let stranger = s.accept_admin().with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&stranger).contains("NotPendingAdmin"));
    s.accept_admin().with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap();
    assert_eq!(s.admin().await.unwrap(), actor(BUYER));
}

/// Metadata that would break the indexer's database or carry a non-https link is refused.
#[tokio::test]
async fn hostile_metadata_is_rejected() {
    let h = setup().await;
    let mut nul = meta("Nul Byte", "NB");
    nul.description = "hello\u{0}world".into();
    let res = h.svc().launch(nul, [0u8; 32], U256::zero(), u128::MAX, h.terms().await).with_params(|p| p.with_actor_id(actor(CREATOR))).await;
    assert!(err_text(&res).contains("BadDescription"), "{}", err_text(&res));
    let mut link = meta("Bad Link", "BL");
    link.website = Some("javascript:alert(1)".into());
    let res = h.svc().launch(link, [0u8; 32], U256::zero(), u128::MAX, h.terms().await).with_params(|p| p.with_actor_id(actor(CREATOR))).await;
    assert!(err_text(&res).contains("BadLink"), "{}", err_text(&res));
}

/// Whatever gas an `unwind` carries, another launch's wVARA is never spent. If the unwind is
/// cut short after its burn was booked (the launch stays `Failed`, unwrapped), `graduate`
/// wraps again before going on. The scan did not hit that window in gtest, so the guard is
/// also covered by the branch below whenever it does.
#[tokio::test]
async fn a_half_finished_unwind_is_rewrapped_before_graduating() {
    const GIGA: u64 = 1_000_000_000;
    let h = setup().await;
    // A second launch that has wrapped its pool VARA: the shared balance a bug would spend.
    let other = h.launch("Bystander", "BY").await;
    h.buy(other, BUYER2, vara(1_000)).await;
    let step = h.svc().graduate(other).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    assert_eq!(step.unwrap().unwrap(), GradStep::FindOrCreatePair);
    let other_wvara = U256::from(h.info(other).await.pool_vara);

    let token = h.launch("Half Unwound", "HU").await;
    h.buy(token, BUYER, vara(1_000)).await;
    for expected in [GradStep::FindOrCreatePair, GradStep::ApproveToken, GradStep::ApproveWvara] {
        let step = h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
        assert_eq!(step.unwrap().unwrap(), expected);
    }
    h.set_wvara_paused(true);
    assert!(h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().is_err());
    h.set_wvara_paused(false);
    let since = h.info(token).await.failed_since.unwrap();
    h.system().run_to_block(since + 1_000);

    // Scan the unwind's gas upwards until the burn is booked but the message did not finish.
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    let mut gas = GIGA;
    let mut half_unwound = false;
    while gas < 200 * GIGA {
        let _ = program.send_bytes_with_gas(BUYER2, encode_call("Launchpad", "Unwind", (token,)), gas, 0);
        system.run_to_block(system.block_height() + 5);
        let info = h.info(token).await;
        if !info.wrapped {
            half_unwound = info.state == LaunchState::Failed;
            break;
        }
        gas += GIGA / 4;
    }
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), other_wvara, "only the bystander's wVARA is held");
    if half_unwound {
        graduate_fully(&h, token).await;
        assert_eq!(h.info(token).await.state, LaunchState::Graduated);
    } else {
        assert_eq!(h.info(token).await.state, LaunchState::Aborted);
    }
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), other_wvara, "the bystander's wVARA is untouched");
    assert!(h.program_balance() >= h.liabilities().await);
    graduate_fully(&h, other).await;
    assert_eq!(h.info(other).await.state, LaunchState::Graduated);
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), U256::zero());
}

// ---------------------------------------------------------------------------------------------
// Regression tests for the adversarial review of the fixes above (C1, C2, C3).

const REVIEW_GIGA: u64 = 1_000_000_000;
/// Gas per throttled block: enough for the dearest single message the step sends (a wVARA
/// `BalanceOf` needs more than 3 Ggas), little enough to slow the queue down.
const ALLOW: u64 = 6;

/// Drives a launch to `AddLiquidity`, then sends the deposit through a congested queue: blocks
/// with a small gas allowance until `msgs` messages ran, then twelve blocks that run nothing,
/// so the launchpad's wait (10 blocks) times out while the pair is still working.
/// Returns the setup if that produced "reply lost, deposit landed".
async fn lose_the_add_liquidity_reply(msgs: u32) -> Option<(Harness, ActorId, ActorId, ActorId)> {
    let h = setup().await;
    // A second launch that has wrapped its pool VARA: the shared balance a bug would spend.
    let other = h.launch("Bystander", "BY").await;
    h.buy(other, BUYER, vara(1_000)).await;
    let step = h.svc().graduate(other).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    assert_eq!(step.unwrap().unwrap(), GradStep::FindOrCreatePair);

    let token = h.launch("Lost Reply", "LR").await;
    h.buy(token, BUYER2, vara(450)).await;
    h.buy(token, BUYER, vara(1_000)).await;
    for _ in 0..4 {
        h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await.unwrap().unwrap();
    }
    assert_eq!(h.info(token).await.step, GradStep::AddLiquidity);
    let pair = h.info(token).await.pair;
    let mut gas = gas_config();
    gas.reply_timeout = 10;
    h.set_gas(gas).await;
    {
        let system = h.system();
        let program = system.get_program(h.launchpad_id).unwrap();
        program.send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Graduate", (token,)), 700 * REVIEW_GIGA, 0);
        let (mut processed, mut blocks) = (0u32, 0u32);
        while processed < msgs && blocks < 300 {
            processed += system.run_next_block_with_allowance(ALLOW * REVIEW_GIGA).total_processed;
            blocks += 1;
        }
        for _ in 0..12 {
            system.run_next_block_with_allowance(1);
        }
        system.run_to_block(system.block_height() + 5);
    }
    h.set_gas(gas_config()).await;
    let info = h.info(token).await;
    let funded = pair_reserves(h.system(), pair) != (U256::zero(), U256::zero());
    (info.pre_add_balances.is_some() && !info.liquidity_added && funded).then_some((h, token, other, pair))
}

/// Review C1. The deposit landed but its reply was lost, and a holder then sends `pool_tokens`
/// to the launchpad (allowed while locked) so its token balance is back where it was. The resume
/// must still see the deposit (by the LP it holds), finish the listing and leave the other
/// launch's wVARA alone; before the fix the launch froze and its unwind burned the bystander's.
#[tokio::test]
async fn a_lost_deposit_reply_and_a_token_donation_do_not_freeze_the_launch() {
    let mut found = None;
    // The window depends on how many messages the step sends before the deposit; search it.
    for msgs in (20..=70).step_by(2) {
        if let Some(case) = lose_the_add_liquidity_reply(msgs).await {
            found = Some(case);
            break;
        }
    }
    let (h, token, other, pair) = found.expect("no throttle setting produced a lost AddLiquidity reply");
    let system = h.system();
    let info = h.info(token).await;
    // A deposit whose reply was lost is settled by the next call, not a failure: the launch
    // stays `Graduating` and no unwind clock runs (re-check RCA-01 / RCA-03).
    assert_eq!((info.state, info.failed_since), (LaunchState::Graduating, None));
    let other_wvara = U256::from(h.info(other).await.pool_vara);
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), other_wvara, "only the bystander's wVARA is left");

    assert!(transfer(&h, token, BUYER2, h.launchpad_id, info.pool_tokens), "donation to the launchpad");
    // Not unwindable while the deposit is unresolved, however long it waits.
    system.run_to_block(system.block_height() + 1_100);
    let unwind = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER2))).await;
    assert!(err_text(&unwind).contains("NotUnwindable"), "{}", err_text(&unwind));

    graduate_fully(&h, token).await;
    let done = h.info(token).await;
    assert_eq!(done.state, LaunchState::Graduated, "{:?} {:?} {}", done.state, done.step, done.fail_reason);
    assert!(done.liquidity_added && done.pre_add_balances.is_none());
    let (r0, r1) = pair_reserves(system, pair);
    let (t0, _) = pair_tokens(system, pair);
    let (rw, rt) = if t0 == h.wvara { (r0, r1) } else { (r1, r0) };
    assert_eq!((rw, rt), (U256::from(done.pool_vara), done.pool_tokens), "deposited exactly once");
    assert_eq!(vft_balance(system, pair, h.launchpad_id), U256::zero(), "LP burned");
    assert!(!query::<bool>(system, token, "Vft", "TransfersLocked", ()));
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), other_wvara, "the bystander's wVARA is untouched");
    assert!(h.program_balance() >= h.liabilities().await);

    graduate_fully(&h, other).await;
    assert_eq!(h.info(other).await.state, LaunchState::Graduated);
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), U256::zero());
}

/// Review C2. `Factory.CreatePair` checks for the pair before its await and records it after,
/// so two racing creates both succeed and the second replaces the first. A `Graduate` timed
/// between the two records reads the pair the factory then forgets.
///
/// Since the re-check (C-02 / RCA-08, plan 4.5, OD-5) the pair read at `FindOrCreatePair` is
/// pinned: no later step follows the factory, because a re-registration is exactly how the
/// factory's admin redirects a pool. The race therefore lists in the pinned pair, a genuine
/// RivrDEX pair, and nothing reaches the one the factory reports now; the frontend and indexer
/// take the pair from `Launch.pair`. Before the fix the deposit followed the factory.
#[tokio::test]
async fn racing_pair_creation_lists_in_the_pinned_pair() {
    let h = setup().await;
    let token = h.launch("Race", "RC").await;
    h.buy(token, BUYER, vara(1_000)).await;
    let step = h.svc().graduate(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    assert_eq!(step.unwrap().unwrap(), GradStep::FindOrCreatePair);

    let system = h.system();
    // Two forwarding hops delay the Graduate just enough to read between the two records.
    let proxies: Vec<_> = [4_000u64, 4_001]
        .into_iter()
        .map(|id| {
            let proxy = sails_rs::gtest::Program::from_binary_with_id(system, id, test_proxy::WASM_BINARY);
            proxy.send_bytes(ADMIN, Vec::<u8>::new());
            system.run_next_block();
            proxy
        })
        .collect();
    let factory = system.get_program(h.factory).unwrap();
    let create = encode_call("Factory", "CreatePair", (h.wvara, token));
    let first = factory.send_bytes_with_value(BUYER2, create.clone(), vara(1));
    let graduate = encode_call("Launchpad", "Graduate", (token,));
    proxies[0].send_bytes_with_gas(
        BUYER2,
        (proxies[1].id(), (h.launchpad_id, graduate).encode()).encode(),
        400 * REVIEW_GIGA,
        0,
    );
    let second = factory.send_bytes_with_value(BUYER2, create, vara(1));
    let res = system.run_next_block();
    assert!(res.succeed.contains(&first) && res.succeed.contains(&second), "both creates went through");
    system.run_to_block(system.block_height() + 3);

    let stale = h.info(token).await.pair;
    let registered = factory_get_pair(system, h.factory, h.wvara, token);
    assert!(!stale.is_zero() && stale != registered, "the race was not reproduced: the test no longer covers the fix");

    graduate_fully(&h, token).await;
    let info = h.info(token).await;
    assert_eq!(info.state, LaunchState::Graduated, "{:?} {}", info.step, info.fail_reason);
    assert_eq!(info.pair, stale, "listed on the pair pinned at FindOrCreatePair");
    let (r0, r1) = pair_reserves(system, stale);
    let (t0, _) = pair_tokens(system, stale);
    let (rw, rt) = if t0 == h.wvara { (r0, r1) } else { (r1, r0) };
    assert_eq!((rw, rt), (U256::from(info.pool_vara), info.pool_tokens));
    assert_eq!(pair_reserves(system, registered), (U256::zero(), U256::zero()), "nothing followed the factory's new record");
    assert_eq!(vft_balance(system, h.wvara, registered), U256::zero());
    assert_eq!(vft_balance(system, h.wvara, h.launchpad_id), U256::zero());
    assert_eq!(vft_balance(system, token, h.launchpad_id), U256::zero());
}

/// Review C3. A `Launch` with too little gas to spawn the token fails before anything is sent.
/// It must not use up a slot of the daily limit, or one wallet could close launches for a day
/// for a fraction of a VARA.
#[tokio::test]
async fn launches_that_cannot_spawn_do_not_use_the_daily_limit() {
    let h = setup().await;
    h.set_launch_policy(5_000, 3).await;
    h.set_limits(vara(1), vara(5), 1_000, 500).await;
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    for i in 0..6 {
        let name = format!("Cheap {}", ["A", "B", "C", "D", "E", "F"][i]);
        let mid = program.send_bytes_with_gas(
            BUYER2,
            encode_call("Launchpad", "Launch", (meta(&name, "CH"), [0u8; 32], U256::zero(), u128::MAX, h.terms_version.get())),
            20 * REVIEW_GIGA,
            0,
        );
        let res = system.run_next_block();
        let reply = res.log().iter().find(|l| l.reply_to() == Some(mid)).map(|l| l.payload().to_vec()).unwrap_or_default();
        assert!(
            res.succeed.contains(&mid) && String::from_utf8_lossy(&reply).contains("NotEnoughGas"),
            "the low-gas launch no longer fails at the spawn: the test no longer covers the fix"
        );
    }
    assert_eq!(h.svc().launch_count().await.unwrap(), 0);
    // All three slots of the day are still there, and the fourth launch is refused.
    for (name, symbol, who) in [("Honest A", "HA", CREATOR), ("Honest B", "HB", BUYER), ("Honest C", "HC", KEEPER)] {
        let res = h.svc().launch(meta(name, symbol), [0u8; 32], U256::zero(), u128::MAX, h.terms().await).with_params(|p| p.with_actor_id(actor(who))).await;
        assert!(matches!(res, Ok(Ok(_))), "{}", err_text(&res));
    }
    let fourth = h.svc().launch(meta("Honest D", "HD"), [0u8; 32], U256::zero(), u128::MAX, h.terms().await).with_params(|p| p.with_actor_id(actor(ADMIN))).await;
    assert!(err_text(&fourth).contains("DailyLaunchLimit"), "{}", err_text(&fourth));
}
