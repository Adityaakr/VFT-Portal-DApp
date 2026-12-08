//! G3 independent review (2026-12-06), part 2, ported to the G4 fixes (2026-12-08): C-02
//! (RivrDEX admin) on the pinned pair, and the `Stuck` -> `Reclaim` -> `ClaimReclaimed` path
//! with several holders. Tests print `G3` lines with what they observed. C-02 and N-3 case (b)
//! are known residuals that depend on RivrDEX's admin key (not fixed: no mainnet launch with real
//! funds until that admin is a timelocked multisig, OD-5 (i)); their tests assert the residual so
//! that a change to it shows up. The pro-rata Reclaim path asserts the fixed behaviour.
mod common;

use common::*;
use launchpad_app::wire::encode_call;
use launchpad_client::{launchpad::Launchpad as _, GradStep, LaunchState};
use sails_rs::{gtest::Program, prelude::*};

const GIGA: u64 = 1_000_000_000;
const THIEF: u64 = 66;
const HOLDER3: u64 = 16;
const ROGUE_PAIR_ID: u64 = 0x611e;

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

#[derive(Encode)]
struct PairConfig {
    gas_for_token_ops: u64,
    gas_for_reply_deposit: u64,
    reply_timeout: u32,
    gas_for_full_tx: u64,
}

fn rogue_pair(h: &Harness, token: ActorId) -> ActorId {
    let system = h.system();
    let name = if mainnet_wasm() { "mainnet_rivr_pair.wasm" } else { "rivr_pair.opt.wasm" };
    let wasm = std::fs::read(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests-wasm").join(name)).unwrap();
    let rogue = Program::from_binary_with_id(system, ROGUE_PAIR_ID, wasm);
    let (t0, t1) = if h.wvara < token { (h.wvara, token) } else { (token, h.wvara) };
    let cfg = PairConfig { gas_for_token_ops: 20 * GIGA, gas_for_reply_deposit: 20 * GIGA, reply_timeout: 100, gas_for_full_tx: 100 * GIGA };
    let mut init = String::from("New").encode();
    init.extend((cfg, t0, t1, ActorId::zero(), ActorId::zero(), actor(THIEF)).encode());
    let mid = rogue.send_bytes(THIEF, init);
    assert!(system.run_next_block().succeed.contains(&mid), "rogue pair init");
    rogue.id()
}

/// C-02, known residual (third party, not fixed): the launchpad pins the pair at
/// `FindOrCreatePair`. A pair of the right two tokens that the factory admin registers BEFORE
/// that step (the token id is public from `Launched`) is the pair that gets pinned, and its admin
/// takes the pool. The keeper checks the pinned pair's code before the deposit (plan 4.5).
#[tokio::test]
async fn g3_c02_rogue_pair_registered_before_the_pin_takes_the_pool() {
    let h = setup().await;
    let system = h.system();
    system.mint_to(THIEF, vara(100));
    let token = h.launch("Redirect Early", "RDE").await;
    // Registered while the curve is still trading.
    let rogue = rogue_pair(&h, token);
    call_raw(system, h.factory, ADMIN, encode_call("Factory", "AddPair", (h.wvara, token, rogue)), 0);
    h.buy(token, BUYER, vara(1_000)).await;
    let mut log = Vec::new();
    for _ in 0..30 {
        match grad(&h, token).await {
            Ok(GradStep::Done) => break,
            Ok(_) => {}
            Err(e) => log.push(e),
        }
    }
    let info = h.info(token).await;
    println!(
        "G3 C-02 early: {:?}, pinned pair {} (rogue {rogue}); failures {log:?}; rogue pair holds wVARA {} tokens {}",
        info.state, info.pair, vft_balance(system, h.wvara, rogue), vft_balance(system, token, rogue)
    );
    call_raw(system, rogue, THIEF, encode_call("Pair", "MigrateAllLiquidity", (actor(THIEF),)), 0);
    let (w, t) = (vft_balance(system, h.wvara, actor(THIEF)), vft_balance(system, token, actor(THIEF)));
    println!("G3 C-02 early: after MigrateAllLiquidity the thief holds wVARA {w} (pool {}) and tokens {t}", info.pool_vara);
    assert_eq!(info.pair, rogue, "the rogue pair was pinned");
}

/// C-02, known residual (third party, not fixed): on the honest pair, after graduation,
/// RivrDEX's admin can still move the pool.
#[tokio::test]
async fn g3_c02_rivrdex_admin_moves_a_graduated_pool() {
    let h = setup().await;
    let system = h.system();
    let token = h.launch("Honest List", "HNL").await;
    h.buy(token, BUYER, vara(1_000)).await;
    for _ in 0..30 {
        if let Ok(GradStep::Done) = grad(&h, token).await {
            break;
        }
    }
    let info = h.info(token).await;
    assert_eq!(info.state, LaunchState::Graduated);
    let pair = info.pair;
    let mid = system.get_program(pair).unwrap().send_bytes(ADMIN, encode_call("Pair", "MigrateAllLiquidity", (actor(THIEF),)));
    let res = system.run_next_block();
    for _ in 0..5 {
        system.run_next_block();
    }
    println!(
        "G3 C-02 honest pair: MigrateAllLiquidity by the factory admin succeeded {}; thief holds wVARA {} (pool {}) tokens {}; pair reserves {:?}",
        res.succeed.contains(&mid),
        vft_balance(system, h.wvara, actor(THIEF)),
        info.pool_vara,
        vft_balance(system, token, actor(THIEF)),
        pair_reserves(system, pair)
    );
    assert!(res.succeed.contains(&mid), "known residual: the factory admin migrates a graduated pool");
}

/// The stall of the re-check (`audit_mythos_p2b_stall.rs`), at 4 Ggas a block: the deposit goes
/// through a slow queue and the pair's own awaits time out mid-deposit.
async fn stall_deposit(h: &Harness, token: ActorId, msgs: u32) -> bool {
    let system = h.system();
    let program = system.get_program(h.launchpad_id).unwrap();
    program.send_bytes_with_gas(KEEPER, encode_call("Launchpad", "Graduate", (token,)), 700 * GIGA, 0);
    let (mut processed, mut blocks) = (0u32, 0u32);
    while processed < msgs && blocks < 90 {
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

/// Where `stall_deposit` stops processing, in messages. Only a window of one or two counts
/// strands the pool, and where it falls moves with the gas every message uses: the counts G3
/// used first (so a build that strands the pool at one of them tests the same scenario as
/// before), then every count in a wide range (the mainnet RivrDEX build strands it at 64 since the
/// G4 size pass).
fn stall_starts() -> impl Iterator<Item = u32> {
    [40u32, 50, 60, 70, 80, 90, 100, 110, 120].into_iter().chain(20..=160)
}

/// A launch sold out by three holders and driven to `AddLiquidity`.
async fn three_holder_launch(h: &Harness, name: &str, symbol: &str) -> ActorId {
    let system = h.system();
    system.mint_to(HOLDER3, vara(5_000));
    let token = h.launch(name, symbol).await;
    h.buy(token, BUYER, vara(150)).await;
    h.buy(token, BUYER2, vara(150)).await;
    h.buy(token, HOLDER3, vara(1_000)).await;
    assert_eq!(h.info(token).await.state, LaunchState::Ready);
    drive_to(h, token, GradStep::AddLiquidity).await;
    token
}

fn solvent(h: &Harness, liab: u128, what: &str) {
    let bal = h.program_balance();
    println!("G3 RECLAIM {what}: program balance {bal} liabilities {liab} (free {})", bal as i128 - liab as i128);
    assert!(bal >= liab, "{what}: balance below liabilities");
}

/// `Stuck` -> unwind -> partial redemptions -> RivrDEX returns the pool -> `Reclaim` ->
/// `ClaimReclaimed`, three holders exiting in different orders. Is the pot shared pro rata and
/// does every planck stay accounted for?
#[tokio::test]
async fn g3_reclaim_after_unwind_is_shared_pro_rata() {
    let mut found = None;
    for start in stall_starts() {
        let h = setup_with(|c| {
            c.graduation_timeout_blocks = 600;
            c.graduation.stuck_timeout_blocks = 700;
        })
        .await;
        let token = three_holder_launch(&h, "Reclaim Coin", "RCLM").await;
        if stall_deposit(&h, token, start).await {
            let info = h.info(token).await;
            h.system().run_to_block(info.deposit_sent_at + PAIR_SETTLE + 1);
            let g = grad(&h, token).await;
            let info = h.info(token).await;
            println!("G3 RECLAIM: stall at {start} -> {g:?}; {:?} written off {}", info.state, info.pool_written_off);
            if info.state == LaunchState::Stuck {
                found = Some((h, token));
                break;
            }
        }
    }
    let (h, token) = found.expect("no stall position stranded the pool");
    let system = h.system();
    let info = h.info(token).await;
    let pool = info.pool_written_off;
    let paid_before = [BUYER, BUYER2, HOLDER3].map(|w| h.balance(w));
    solvent(&h, h.liabilities().await, "stuck");
    // Before the timeout: no unwind, no sells.
    let early = h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    println!("G3 RECLAIM: Unwind before the stuck timeout -> {}", err_text(&early).chars().take(120).collect::<String>());
    assert!(err_text(&early).contains("NotUnwindable"), "{}", err_text(&early));
    // Nothing has come back: Reclaim books nothing.
    let none = h.svc().reclaim(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    assert!(err_text(&none).contains("NotReclaimable"), "{}", err_text(&none));
    system.run_to_block(info.failed_since.unwrap() + info.stuck_timeout_blocks + 1);
    h.svc().unwind(token).with_params(|p| p.with_actor_id(actor(BUYER))).await.unwrap().unwrap();
    let a = h.info(token).await;
    println!("G3 RECLAIM: unwound: escrow {} sold_at_abort {} written off {}", a.escrow, a.sold_at_abort, a.pool_written_off);
    // BUYER and HOLDER3 redeem everything now (a partial redemption below the existential
    // deposit is refused), BUYER2 waits for the reclaim.
    let b1 = vft_balance(system, token, actor(BUYER));
    let half = h.svc().sell(token, b1 / U256::from(2u32), 0, u32::MAX).with_params(|p| p.with_actor_id(actor(BUYER))).await;
    println!("G3 RECLAIM: BUYER's partial redemption -> {}", err_text(&half).chars().take(100).collect::<String>());
    let r1 = h.sell(token, BUYER, b1).await;
    let b3 = vft_balance(system, token, actor(HOLDER3));
    let r3 = h.sell(token, HOLDER3, b3).await;
    println!("G3 RECLAIM: before the return: BUYER redeemed all for {}, HOLDER3 all for {}", r1.vara, r3.vara);
    solvent(&h, h.liabilities().await, "after early redemptions");
    // RivrDEX's admin gives the pool back; anyone reclaims it.
    h.rivrdex_refund_pool(info.pair, pool);
    let rc = h.svc().reclaim(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    let a = h.info(token).await;
    println!("G3 RECLAIM: Reclaim -> {}; reclaimed {} written off {}", err_text(&rc), a.reclaimed, a.pool_written_off);
    assert!(matches!(rc, Ok(Ok(_))), "{}", err_text(&rc));
    assert_eq!(a.reclaimed, pool, "the whole returned pool is booked to the holders' pot");
    assert_eq!(a.pool_written_off, 0);
    // A second Reclaim books nothing.
    let rc2 = h.svc().reclaim(token).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    println!("G3 RECLAIM: second Reclaim -> {}", err_text(&rc2));
    assert!(err_text(&rc2).contains("NotReclaimable"), "{}", err_text(&rc2));
    // Everyone exits.
    let b2 = vft_balance(system, token, actor(BUYER2));
    let r2 = h.sell(token, BUYER2, b2).await;
    let mut claims = Vec::new();
    for w in [BUYER, BUYER2, HOLDER3] {
        let owed = h.svc().reclaimed_owed(token, actor(w)).await.unwrap();
        let c = h.svc().claim_reclaimed(token).with_params(|p| p.with_actor_id(actor(w))).await;
        claims.push((w, owed, err_text(&c).chars().take(60).collect::<String>()));
    }
    let a = h.info(token).await;
    let got: Vec<i128> = [BUYER, BUYER2, HOLDER3].iter().zip(paid_before).map(|(w, b)| h.balance(*w) as i128 - b as i128).collect();
    println!(
        "G3 RECLAIM: late redemption BUYER2 {}; claims {claims:?}; escrow left {} reclaimed {}; holders' balance changes (gas included) {got:?}; sum {}",
        r2.vara, a.escrow, a.reclaimed, got.iter().sum::<i128>()
    );
    solvent(&h, h.liabilities().await, "end");
    let owed_after: Vec<u128> = {
        let mut v = Vec::new();
        for w in [BUYER, BUYER2, HOLDER3] {
            v.push(h.svc().reclaimed_owed(token, actor(w)).await.unwrap());
        }
        v
    };
    println!("G3 RECLAIM: still owed after the claims {owed_after:?}");
    assert!(owed_after.iter().all(|o| *o == 0), "every holder claimed its share");
    // Pro rata: each holder's share of the pot is its share of the tokens sold at the unwind.
    for (w, owed, text) in &claims {
        assert!(text.starts_with("Ok(Ok"), "{w}: {text}");
        let held = if *w == BUYER { b1 } else if *w == BUYER2 { b2 } else { b3 };
        let share = (U256::from(pool) * held / a.sold_at_abort).as_u128();
        assert!(owed.abs_diff(share) <= 1, "{w}: owed {owed}, pro rata {share}");
    }
}

/// G3 N-3 case (b), known residual (disclosed under OD-4 (b), depends on RivrDEX's admin key):
/// two `Stuck` launches. RivrDEX's admin sends launch A's stray deposit somewhere else (its
/// `RecoverPaused` refunds whoever the lock names) and returns launch B's pool to the launchpad.
/// `Reclaim` books at most what the launch's own pair dropped by since the write-off (the N-3
/// (a) fix), but A's pair did drop, so a `Reclaim(A)` sent first books B's returned pool and
/// B's `Reclaim` then finds nothing unattributed. The contract cannot tell where wVARA that
/// left a pair went.
#[tokio::test]
async fn g3_reclaim_two_stuck_launches_attribution() {
    let mut found = None;
    'outer: for s1 in stall_starts() {
        let h = setup_with(|c| {
            c.graduation_timeout_blocks = 600;
            c.graduation.stuck_timeout_blocks = 700;
        })
        .await;
        let a = three_holder_launch(&h, "Alpha Stuck", "ALPS").await;
        if !stall_deposit(&h, a, s1).await {
            continue;
        }
        for (i, s2) in stall_starts().enumerate() {
            // G3's names for G3's counts; the range after them repeats some counts.
            let n = if i < 9 { s2 } else { 1_000 + s2 };
            let b = h.launch(&format!("Beta Stuck {n}"), &format!("BS{n}")).await;
            // Each try sells out a new launch.
            h.system().mint_to(HOLDER3, vara(1_000));
            h.buy(b, HOLDER3, vara(1_000)).await;
            drive_to(&h, b, GradStep::AddLiquidity).await;
            if stall_deposit(&h, b, s2).await {
                found = Some((h, a, b));
                break 'outer;
            }
            // A try that did not strand its pool can leave its deposit unsettled: that wVARA is
            // in motion (`wvara_pending`), and while it is, no launch's `Reclaim` books returned
            // wVARA (C-01). Settle it, so that only A and B are off the books.
            let t = h.info(b).await;
            if t.state == LaunchState::Graduating && !t.liquidity_added {
                let system = h.system();
                system.run_to_block((t.deposit_sent_at + PAIR_SETTLE + 1).max(system.block_height() + 1));
                let settled = grad(&h, b).await;
                println!("G3 TWO: try {s2} left its deposit in motion; Graduate after the settle wait -> {settled:?}");
            }
        }
    }
    let (h, a, b) = found.expect("two stranded pools");
    let system = h.system();
    let ia = h.info(a).await;
    let ib = h.info(b).await;
    system.run_to_block(ia.deposit_sent_at.max(ib.deposit_sent_at) + PAIR_SETTLE + 1);
    let ga = grad(&h, a).await;
    let gb = grad(&h, b).await;
    let (ia, ib) = (h.info(a).await, h.info(b).await);
    println!("G3 TWO: A {ga:?} {:?} off {}; B {gb:?} {:?} off {}", ia.state, ia.pool_written_off, ib.state, ib.pool_written_off);
    // A's stray leaves A's pair for the thief; B's pool comes back to the launchpad.
    let mut set_lock = encode_call("Pair", "SetLock", (2u8, 2u8));
    set_lock.extend((actor(THIEF), h.wvara, U256::from(ia.pool_written_off)).encode());
    call_raw(system, ia.pair, ADMIN, set_lock, 0);
    call_raw(system, ia.pair, ADMIN, encode_call("Pair", "RecoverPaused", ()), 0);
    h.rivrdex_refund_pool(ib.pair, ib.pool_written_off);
    let ra = h.svc().reclaim(a).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    let rb = h.svc().reclaim(b).with_params(|p| p.with_actor_id(actor(KEEPER))).await;
    let (ia2, ib2) = (h.info(a).await, h.info(b).await);
    println!(
        "G3 TWO: thief wVARA {}; Reclaim(A) -> {}; Reclaim(B) -> {}; A escrow {} off {}; B escrow {} off {}",
        vft_balance(system, h.wvara, actor(THIEF)),
        err_text(&ra).chars().take(60).collect::<String>(),
        err_text(&rb).chars().take(60).collect::<String>(),
        ia2.escrow, ia2.pool_written_off, ib2.escrow, ib2.pool_written_off
    );
    assert!(matches!(ra, Ok(Ok(_))), "known residual: A books the returned pool: {}", err_text(&ra));
    assert!(err_text(&rb).contains("NotReclaimable"), "known residual: B finds nothing: {}", err_text(&rb));
}
