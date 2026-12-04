# Messages for RivrDEX

Two messages are ready to send to the RivrDEX team, following the owners' decisions of
2026-12-04 on the 2026-12-03 audit (`docs/audit-2026-12-03-fixes.md`):

- C-02: ask for a timelocked multisig on the factory and pair admin keys.
- P2B-03b: a bug report about pairs left `Busy`.

Send them from the team's usual channel with RivrDEX. Nothing in them is secret: the audit
findings they cite concern RivrDEX's public contracts.

What follows if RivrDEX says no to the first ask: Tokenator launches with the risk disclosed
(owners' decision 2026-12-04 on C-02). The disclosure is already in the UI and terms
(`frontend/src/lib/curve/disclosures.ts`).

---

## 1. Ask: put the RivrDEX admin keys behind a timelocked multisig (C-02)

**Subject:** Request: timelocked multisig for the RivrDEX factory and pair admin

Hello RivrDEX team,

We are about to launch Tokenator Curve Launch on Vara mainnet. Each token starts on a bonding
curve. When the curve sells out, our launchpad lists the token on RivrDEX:

- it creates or uses the wVARA/token pair through your factory
  (`0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21`);
- it deposits the pool;
- it sends every LP token to the dead address, so nobody can withdraw that liquidity.

An external audit of our launchpad (2026-12-03) flagged one risk outside our control: the RivrDEX
admin key. On mainnet this is a single signing account, the factory admin, which also becomes the
admin of every pair the factory creates. It can:

- call `MigrateAllLiquidity` on a pair, which moves the whole pool to an address the admin
  chooses;
- call `SetLock(Paused)` and then `RecoverPaused` on a pair, which pays the pair's tokens out;
- call `Factory.AddPair`, which points the factory's registry for a token pair at another
  program;
- pause a pair's LP token (`Vft.Pause`), which stops LP transfers, including the one that burns
  our LP. We now handle that case: the burn is deferred instead of blocking the listing.

The burned LP protects nothing if one key can migrate or recover the pool. Our users' liquidity,
like every RivrDEX pool's, is as safe as that key.

**What we ask:**

1. Move the factory admin and the pair admin role to a multisig: 2-of-3 or stronger, with keys
   held by different people on different devices.
2. Put the four powers above behind a public timelock, for example 24 to 72 hours between
   announcing an action on chain and executing it. An emergency pause can stay immediate.
   Anything that moves funds (`MigrateAllLiquidity`, `RecoverPaused`) and `AddPair` should wait.
3. Publish the multisig address, its signatories (or at least their number and threshold) and
   the timelock delay, so we can link to them from our disclosures.

If a timelock is not possible soon, the multisig alone already removes the single-key risk, and
we would like to know the plan and the timeline.

We are happy to share the relevant parts of the audit report and to test any change on a local
node with you.

Thank you,
Tokenator team

---

## 2. Bug report: a pair stays `Busy` (and its LP token paused) after a failed `AddLiquidity` (P2B-03b)

**Subject:** Bug: a failed `Pair.AddLiquidity` leaves the pair locked (`Busy`) and its LP token paused for good

**Affected code:** `vara-amm` at `262a01ae3f91edfda54706e10b9ab6bd3a42f917`, in
`contracts/pair/app/src/services/pair/funcs.rs`, `add_liquidity_core` (lines 46-150).
`remove_liquidity`, `swap_*` and `migrate_all_liquidity` have the same shape (they set
`LockState::Busy`, await, then free).

**What happens:**

1. `add_liquidity_core` sets `st.lock = LockState::Busy(LockCtx::AddLiqRefund { .. })` and pauses
   the LP token (`self.lp.pause.pause()`), then awaits `transfer_tokens_to_pool`.
2. If that call returns an error, `?` returns early. The error can be a reply timeout of the first
   `TransferFrom`, a failed `TransferFrom`, or the refund path's own `Err(TokenTransferFailed)`.
   Returning early skips both `self.lp.pause.resume()` and `st.lock.set_free()`.
3. `add_liquidity` is `#[export(unwrap_result)]`, so the error becomes a panic after the await. On
   Gear a trap after an await keeps every state change made before the await: `lock` stays `Busy`
   and the LP token stays paused.
4. From then on every `AddLiquidity`, `RemoveLiquidity` and swap fails with
   `AnotherTxInProgress`, and LP transfers fail, until the pair admin calls `SetLock` and
   resumes the LP token by hand.

**Who can trigger it:** anyone who can add liquidity to the pair. That includes a third party
adding dust to a pair before the token's real pool is deposited. The attacker only needs the
reply to its first `TransferFrom` to arrive after `reply_timeout` blocks (100 by default), for
example by sending when the token program is congested, or with gas just high enough to start
the transfer and too low to finish it.

**Reproduction:** our gtest
`contracts/launchpad/launchpad/tests/audit_2026_12_03.rs::p2b03b_a_pair_left_busy_before_graduation_ends_unwindable`
reproduces it against `rivr_pair.opt.wasm` built from the commit above. These are the steps:

1. `Factory.CreatePair(wvara, token)`.
2. A third party approves 1,000 wVARA planck to the pair and calls
   `Pair.AddLiquidity(1000, 1, 0, 0, u64::MAX)` with 300 Ggas.
3. The pair's `TransferFrom` to wVARA is held past `reply_timeout` (the test processes the
   messages with a gas allowance of 1 per block for 101 blocks).
4. `Pair.Lock` then returns a non-free state and stays there. Every later `AddLiquidity` fails.

**Expected:** a failed `AddLiquidity` returns what it took and leaves the pair `Free` and the LP
token unpaused.

**Suggested fix:** on every error path after the lock is taken:

- free the lock and resume the LP token before returning, and return the error instead of
  panicking after an await;
- or keep the context and let anyone (not only the admin) finish or roll back an `AddLiqRefund`
  after a deadline: refund token0 if it arrived, then free the pair.

The same treatment fits every place that sets `Busy` before an await.

**Our side:** our launchpad does not rely on the fix. A graduation that meets a `Busy` pair
fails, the launch's unwind clock starts, and holders can redeem their VARA after the timeout. But
until the pair is freed, the token cannot list on RivrDEX at all.

Thank you,
Tokenator team
