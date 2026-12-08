# Messages for RivrDEX

**Status: drafts. Not approved for sending.** The owners must approve the text of every message
below before it goes out (re-check of 2026-12-04, RCF-10). An earlier version of this file said
two messages were "ready to send"; they asked for less than the RivrDEX report of 2026-12-03 and
missed the ask that matters most to Tokenator (a deposit kept without LP, RCF-01 / RCA-04).

Three messages, following the owners' decisions of 2026-12-04 and 2026-12-05
(`docs/audit-2026-12-03-fixes.md`, re-check section):

1. C-02: a multisig and a timelock on every RivrDEX admin power, and the code changes, events,
   queries and publications that make a timelock checkable.
2. RCA-01 and RCA-04: a pair must not refuse or keep a depositor's funds because of a third
   party's operation, and a kept deposit must go back to the depositor without the admin.
3. P2B-03b: the bug report about pairs left `Busy` (unchanged in substance).

**Owners' decision OD-5 (i):** Curve Launch does not go to mainnet with real funds until RivrDEX's
admin is a multisig behind a timelock (message 1, points 1 and 2). Until then the risk is
disclosed in the UI and the terms (`frontend/src/lib/curve/disclosures.ts`, `POOL_RISK`). On our
side the launchpad pins the pair it finds or creates at graduation and never switches to a pair
the factory registers later (plan 4.5), so a re-pointed factory cannot redirect a pool; that does
not protect a pool already in a pair from the pair's own admin.

Send them, once approved, from the team's usual channel with RivrDEX. Nothing in them is secret:
the findings they cite concern RivrDEX's public contracts.

---

## 1. Ask: a timelocked multisig on every admin power, and what makes it checkable (C-02)

**Subject:** Request: timelocked multisig, code changes and published code for the RivrDEX admin

Hello RivrDEX team,

We are preparing Tokenator Curve Launch for Vara mainnet. Each token starts on a bonding curve.
When the curve sells out, our launchpad lists the token on RivrDEX:

- it creates or uses the wVARA/token pair through your factory
  (`0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21`);
- it deposits the pool;
- it sends every LP token to the dead address, so nobody can withdraw that liquidity.

The external audit of our launchpad (2026-12-03) and its re-check (2026-12-04) flag one risk
outside our control: the RivrDEX admin key. On mainnet it is a single signing account, the
factory admin, which also becomes the admin of every pair the factory creates. The burned LP
protects nothing while one key can move a pool. We will not launch with real funds until this is
addressed. These are the powers, as we read the deployed code:

- `Pair.MigrateAllLiquidity` moves the whole pool to an address the admin chooses.
- `Pair.SetLock(Paused)` then `Pair.RecoverPaused` pays the pair's tokens out.
- `Factory.AddPair` points the factory's registry for a token pair at another program, and can
  overwrite an existing entry.
- `UpdateConfig` (factory and pair) is unbounded: for example, a gas setting of zero stops a pair.
- Adding or changing admins, on the factory and on each pair, and changing `fee_to` or the
  treasury.
- Pausing a pair's LP token (`Vft.Pause`), which stops LP transfers, including our LP burn (we
  now defer the burn instead of blocking the listing).

**What we ask:**

1. **Multisig.** Move the factory admin and every pair's admin role to a multisig, 2-of-3 or
   stronger, with keys held by different people on different devices. Existing pairs keep the
   old key as their admin until it is replaced pair by pair: please replace it on every pair,
   not only on the factory.
2. **Timelock on everything that can move funds or change the rules.** A public delay (for
   example 24 to 72 hours) between announcing an action on chain and executing it, for
   `MigrateAllLiquidity`, `SetLock` / `RecoverPaused`, `AddPair`, `UpdateConfig`, `fee_to` and
   treasury changes, and every admin-role change (adding, removing or replacing an admin, on the
   factory and on pairs). A timelock that leaves admin changes or `UpdateConfig` immediate can be
   bypassed by changing the admin or the config first. An emergency pause can stay immediate.
   Refunds to a recorded depositor (message 2) should be exempt.
3. **Code changes, not only key changes** (items R-01 to R-03 of our report of 2026-12-03):
   - removing or delaying `migrate_all_liquidity` alone does not close the path by which the
     admin can transfer a pair's funds to an arbitrary address (R-02): please close every such
     path, or put each behind the timelock;
   - `add_pair` should never overwrite an existing registration (R-03);
   - every admin power listed above should be bounded in what it can do, not only delayed.
4. **Events** for every admin call and for every queued and executed timelocked action, so
   anyone can watch the queue.
5. **Published code and queries** (R-06):
   - the source of the deployed factory and pair, and their code ids (we read
     `0x8c0c03e478a0d73be8bfa6396cb2ba94eb06438d48d71a8416b7b3e17384d715` for the pair today;
     the live binaries differ from the public source);
   - `Admins()` and `Config()` queries on the factory and on pairs, and `Lock()` in the published
     pair IDL;
   - notice before the factory starts creating pairs from a new code id.
6. **Publish** the multisig address, its signatories (or at least their number and threshold)
   and the timelock delay, so we can link to them from our disclosures.

We are happy to share the relevant parts of both reports and to test any change on a local node
with you.

Thank you,
Tokenator team

---

## 2. Ask: never refuse or keep a depositor's funds because of someone else (RCA-01, RCA-04)

**Subject:** Request: pair lock scoped to the caller's own transfers, and a refund path for a kept deposit

Hello RivrDEX team,

Two cases found in the re-check of our launchpad (2026-12-04) come from how a pair locks itself
during `AddLiquidity`. Both reproduce against the pair code we build from `vara-amm` at
`262a01ae3f91edfda54706e10b9ab6bd3a42f917`, and the first was also run on a local node.

**Case 1: a third party's dust operation refuses our deposit.** A pair takes its lock
(`LockState::Busy`) and pauses its LP token before it pulls the caller's first token. Any account
can start an `AddLiquidity` with dust and hold the pair in that state. While it lasts, every
other caller's `AddLiquidity` fails with `AnotherTxInProgress`, and LP transfers fail. Our
launchpad now retries instead of failing, but the listing waits for as long as someone keeps the
pair busy.

**Case 2: a deposit kept without LP.** If the pair pulls one side of a deposit and the operation
then fails (a reply that times out, or the second pull failing), the pair can keep what it pulled
and issue no LP. Today only the admin can give it back (`SetLock(Paused)` then `RecoverPaused`).
For our launchpad that is most of a launch's raise: about five sixths of it is the pool. Our
contract records the amount, waits `stuck_timeout_blocks` (7 days by default), and only then lets
anyone unwind the launch; if the pool comes back later anyone can book it to the launch with
`Reclaim`, and every holder gets a share. But it comes back only if someone at RivrDEX acts, and
it should leave the pair itself (`SetLock(Paused)` then `RecoverPaused` to our launchpad): our
contract books what leaves the launch's own pair. A return from another account, in VARA or by a
swap is booked only while no other launch's pool is kept.

**What we ask:**

1. **Take the lock and pause the LP token only after the caller's first pull has succeeded**, or
   refuse a liquidity call whose sender cannot pay both sides up front.
2. **Never refuse another caller's `AddLiquidity` because of a third party's operation.** For
   example, scope the lock to the operation's own token pulls, and never pause the LP token for
   another caller's operation.
3. **A permissionless refund of a kept deposit.** Let anyone, not only the admin, finish or roll
   back an `AddLiqRefund` context after a deadline, paying what was pulled back to the depositor
   that the context recorded. That deadline must be shorter than our `stuck_timeout_blocks`
   (7 days), and a refund to the recorded depositor should be exempt from the timelock asked in
   message 1.
4. **Expose `Lock()`** in the published pair IDL, so a caller can check before depositing.

Thank you,
Tokenator team

---

## 3. Bug report: a pair stays `Busy` (and its LP token paused) after a failed `AddLiquidity` (P2B-03b)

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

**Our side:** a pair left `Busy` by someone else's dust deposit no longer fails a graduation
after the launchpad fixes of the 2026-12-04 re-check (plan 4.4): the launchpad retries, and the
LP burn is deferred and finished later. But until the pair is freed the token cannot list, so
the listing waits for as long as the pair stays `Busy`. The ask in message 2, point 2, removes
the cause.

Thank you,
Tokenator team
