# Operations

How the team runs the keys, admin changes, monitoring and code review for Tokenator. The rules
here follow the owners' decisions of 2026-12-04 on the 2026-12-03 audit
(`docs/audit-2026-12-03-fixes.md`). Finding ids are in brackets.

Nothing here has been done on mainnet yet. Practise every procedure on a local dev node first
(`AGENTS.md`, "Full local run").

The re-check of 2026-12-04 found that parts of this document failed as written (RCD-07, RCF-11)
and that `Stuck` launches had no procedure (RCF-01); this version corrects them. Where a step
depends on a contract or keeper change of the re-check fix plan that has not landed yet, it says so.

## 1. Keys and who holds them

| Key | Holds | Kind | Notes |
|---|---|---|---|
| Launchpad admin | Every launchpad admin change: fees, gas, limits, treasury, raise, launch policy, launch fee, anti-snipe terms, admin handover; also `SetPausedBuys` | **2-of-3 multisig** (M-22) | Changes wait 24 h in the timelock (H-03). It never reaches user VARA: no withdraw path exists (P2A-06, P2C-17). |
| New Classic factory admin | Gas settings, delisting, admin handover | **2-of-3 multisig**, the only admin (M-12, L1-05) | The token code is fixed by the constructor. Gas and admin changes wait 24 h (`QueueChange`, `ApplyChange`; the nominee then calls `AcceptAdmin`, within 14 days); delisting (`RemoveMeme`) is instant, emits `MemeRemoved` and frees the delisted token's name and symbol for a new creation (RCC-14, OD-6, RCC-08). Delisting is the remedy for a squatted name: a creation costs only the existential deposit and gas. |
| Live Classic factory admin (`0x729fa6dd…9fd6a3`) | Same powers on the old factory | Hot key today, plus the multisig after §5 | Admins can be added but never removed on this factory. |
| Treasury | Receives protocol fees and the treasury half of the graduation fee | Multisig or cold account | Frozen per launch at creation. |
| Keeper (`KEEPER_SEED`) | Pays gas for `Graduate`, `Unwind`, `Reconcile`, `BurnDeferredLp` | Hot key, small balance | No rights: every keeper call is permissionless. |
| Voucher issuer (`ISSUER_SEED`) | Funds gas vouchers | Hot key, budget-capped | Must differ from the keeper key. |
| Deployer | Deploys the launchpad | Hot key, used once | Holds no rights after the handover (§3). |
| RivrDEX admin | Factory and every pair, including `MigrateAllLiquidity` | Third party, single key today | Disclosed to users (C-02). The ask for a timelocked multisig is in `docs/rivrdex-asks.md`. |
| Bridge (wVARA) admin, pauser, minter, burner | wVARA | Third party | Monitored (H-04, §6). |

## 2. Setting up the 2-of-3 multisig (M-22)

Vara has Substrate's `multisig` pallet. A multisig account has no key of its own. Its address is
derived from the sorted signatory addresses and the threshold, and any 2 of the 3 signatories
approve each call.

1. Choose three signatories, each a different person with their own hardware wallet (Ledger or
   Polkadot Vault). None of them may be the deployer key, the keeper, the issuer or a public dev
   account.
2. Derive the multisig address, threshold 2, in Polkadot.js Apps (Accounts → Multisig) connected
   to Vara, or with `createKeyMulti([a, b, c], 2)` from `@polkadot/util-crypto`.
   `devnet/src/mainnet-checks.ts` (`multisigProblem`) does the same derivation and refuses
   anything else.
3. Record the address (SS58 prefix 137) and the three signatories in the team's password manager
   and in `deployed-mainnet.json` (which is never committed).
4. **Fund the first approver, not only the multisig.** The first `asMulti` of an operation
   reserves a deposit from the **approving signatory's own account**, not from the multisig:
   `depositBase + threshold × depositFactor`, which is **1,390.5 VARA** for a 2-of-3 at runtime
   20101 (re-check RCD-07: with 50 VARA the first approval failed with
   `balances.InsufficientBalance`). Read the two constants from the chain
   (`api.consts.multisig.depositBase`, `.depositFactor`) before relying on the figure. The deposit
   comes back when the operation executes or is cancelled. Every signatory who may approve first
   must hold it, plus fees. The multisig itself pays only what the wrapped call spends (gas and
   any value), so keep a few VARA in it as well.
5. Rehearse on a dev node, with three dev accounts:
   - build a 2-of-3 multisig of three throwaway accounts;
   - send a program message from it. The first signatory calls
     `multisig.asMulti(2, [other signatories], null, call, maxWeight)` with
     `call = gear.sendMessage(destination, payload, gasLimit, value, keepAlive)`;
   - read the **timepoint** of that first approval, `{ height, index }`: the block number and
     the extrinsic's index in it (`api.query.multisig.multisigs(multisig, callHash)` returns
     it as `when`);
   - the second signatory sends the same call with that timepoint in place of `null`. With
     `null` it fails with `multisig.NoTimepoint` (re-check RCD-07);
   - check the message arrived and that the first signatory's deposit came back.

**Calling the launchpad from the multisig.** Build the payload with sails-js, without sending it:
`LaunchpadService.functions.AcceptAdmin()` or `.QueueChange(...)`, then read
`tx.extrinsic.method.args` (destination, payload, gas). Calculate the gas from the multisig's
address. Then wrap the `gear.sendMessage` call in `multisig.asMulti` as above. Two signatories
must approve the same call data: the first with timepoint `null`, the second with the first
approval's timepoint.

## 3. Deploying the launchpad and handing it to the multisig (M-22, H-03)

`devnet/src/deploy-mainnet.ts` does this. Only run it when the owners ask for a mainnet
deployment.

1. `FINAL_ADMIN=<multisig address>` and `FINAL_ADMIN_SIGNATORIES=<a>,<b>,<c>` are both required.
   The script derives the 2-of-3 multisig of the three signatories and stops if it differs from
   `FINAL_ADMIN`, if a signatory repeats, is the deployer or is a dev account.
   `FINAL_ADMIN_SIGNATORY_PROOFS=<sa>,<sb>,<sc>` is required too (G3-D-07): each signatory, in the
   same order, signs the text the script prints when the proofs are missing
   (`Tokenator: I hold this key and approve it as a signatory of FINAL_ADMIN <multisig hex>`) with
   polkadot.js apps (Developer > Sign and verify), the extension or `subkey sign`. The script
   stops unless each signature verifies against its signatory: a mistyped key nobody holds would
   otherwise turn the 2-of-3 into a 2-of-2. Only sr25519, ed25519 or Substrate ecdsa signatures
   count; an Ethereum-style (keccak) signature is refused, since it checks only 20 bytes of the
   account (G5-D-10).
2. It also needs `TREASURY`, `RAISE_TARGET_VARA` and `LAUNCH_FEE_VARA`. The launch fee has no
   default: it is a business choice (M-05), capped at 100 VARA by the contract. Its first part, up
   to the existential deposit (1 VARA), refills the operating reserve that pays for each token's
   creation; the rest is the treasury's. So the contract accepts 0, exactly 1 VARA (all to the
   reserve) or at least 2 VARA, never a treasury part below 1 VARA (G3 N-4).
3. Optional: `SNIPE_WINDOW_BLOCKS` (default 100, about 5 minutes), `SNIPE_MAX_BUY_BPS` (default
   100, 1 % of the curve per wallet in total during the window; the window's clock stops while
   buys are paused, G3 N-4) and `CREATOR_MAX_BPS` (default 500, 5 % of the
   curve for the creator's wallet) (M-09).
4. The constructor nominates `FINAL_ADMIN` (`New(config, admin_nominee)`), so the handover does
   not wait for the timelock. The script checks `PendingAdmin`.
5. The multisig calls `AcceptAdmin` (§2). The script waits and exits with status 2 until
   `Admin()` is the multisig. Until then, do not publish the launchpad address.
6. If the nomination was lost (for example cleared with `ClearAdminNomination`), rerun with
   `RESUME_LAUNCHPAD=<id>`. The script queues `QueueChange({ Admin })`. A second run 24 h later
   applies it, and the multisig then accepts.

## 4. Changing the launchpad configuration: the 24-hour timelock (H-03, M-06)

Every admin change goes through a public queue. The admin must be the multisig, so each step
needs two signatures.

- `QueueChange(change)` returns an id and emits `ChangeQueued { id, change, eta }`. The change can
  be applied from block `eta` = now + 28,800 (24 h at 3 s blocks).
- `ApplyChange(id)` (admin, from `eta` until `eta` + 14 days) validates the change again. Config
  changes emit `ConfigUpdated`. Fees, raise target, treasury, launch policy, launch fee,
  anti-snipe terms and graduation terms (listing deadline, stuck timeout and pair settle wait, the
  last one frozen per launch since G3 N-6) reach only launches created afterwards: every launch
  keeps the terms it was created with. `Gas` and `Limits` (minimum trade, reserve, cooldown) apply
  to every launch at once, live ones included; only the graduation timeout in `Limits` is frozen
  per launch. An
  admin change nominates the new admin, who must `AcceptAdmin`. A ready change can be applied at
  any moment of its 14-day window, so watch the whole queue, not only new entries.
- `CancelChange(id)` (admin) drops a queued change. `AcceptAdmin` by a new admin drops everything
  the previous admin had queued.
- At most 16 changes wait at once. A lapsed change is pruned by the next `QueueChange`.
- `QueuedChanges()` lists them; the keeper (§6) and the site show them.
- `AdminChange` is one of:
  - `RaiseTarget`, `Treasury`, `Gas`;
  - `Fees { fee_bps, creator_fee_bps, graduation_fee_vara }`;
  - `Limits { min_trade_vara, min_free_balance, graduation_timeout_blocks, launch_cooldown_blocks }`;
  - `LaunchPolicy { graduation_creator_share_bps, max_launches_per_day }`;
  - `LaunchFee(u128)`;
  - `AntiSnipe { snipe_window_blocks, snipe_max_buy_bps, creator_max_bps }`;
  - `Graduation { listing_deadline_blocks, stuck_timeout_blocks, pair_settle_blocks }`;
  - `Admin(actor_id)`.
- Caps every change must respect:
  - trade fee at most 3 % (300 bps), graduation fee at most 25 % of the raise (M-06);
  - launch fee at most 100 VARA, and 0, 1 VARA or at least 2 VARA (G3 N-4);
  - anti-snipe window at most 1,200 blocks, per-wallet cap 0.1 % to 100 %;
  - graduation timeout 600 to 86,400 blocks, 30 minutes to 3 days (P5-13);
  - gas budgets above the measured floors.
- **Not timelocked**:
  - `SetPausedBuys(true|false)`, the emergency switch. It stops buys and first buys only; sells,
    graduation, unwinds and claims keep working.
  - `ClearAdminNomination()`, which only takes power away.

**If the keeper reports a queued change nobody on the team queued**, the quorum is compromised,
not one signer. `QueueChange` needs two approvals of the 2-of-3 multisig, so a change nobody
queued proves that two signatories' keys (or two approvals obtained from them) are in someone
else's hands (re-check RCD-07, RCF-11). The one honest signer cannot cancel it alone, and the
attacker can cancel or re-queue at will. What the 24 hours buy is time for users, not for a fix:

1. **Within the hour:** announce on every channel the site and the team use, with the decoded
   change, its id and its `eta` block. Say what it does to live launches: `Gas` and `Limits`
   reach them; fee, raise, treasury, launch-fee, anti-snipe and graduation-term changes reach
   only new launches;
   an `Admin` change hands over the launchpad (pausing buys, queueing anything).
2. **Ask users to act before `eta`:** do not launch; sellers and holders decide whether to exit
   while the current terms hold. Graduation, unwinds, sells and claims keep working; the admin
   has no function that pays VARA out (§4).
3. **Turn the site to read-only** for launches (stop showing the launch screen) and point the
   voucher server's issuer off (`MODE=keeper`), so the operator does not sponsor launches under
   terms about to change.
4. **If two honest signatories remain** (the attacker had only approvals, not keys), cancel the
   change with `CancelChange(id)` from them, then rotate: create a new multisig with fresh keys,
   queue `Admin(new multisig)`, and have it `AcceptAdmin` after the 24 hours. `AcceptAdmin`
   drops everything the previous admin queued. If only one honest signatory remains, nothing on
   chain can stop the change: steps 1 to 3 are the whole response.
5. Write up what happened and how the keys were taken before anything is relaunched.

## 5. Classic factory (M-12, P3-10, P3-11, L1-05)

New Classic tokens come from the new factory (`contracts/launchpad/classic-factory`). It spawns
the fixed token code (`tokenator_vft` with constructor `New`):

- `TransferToUsers` no longer destroys the sender's share (P3-10);
- the factory never keeps a creator's VARA (P3-11);
- names follow the shared look-alike and reserved-name rules (M-07);
- the token has no `Kill`, so the name of a token it lists stays with a live program (RCC-08);
  its metadata setters apply the launch rules (RCC-09); a role has at most 16 holders (RCE-07).
  Only old Classic tokens keep `Kill`.

It answers on the live factory's interface (`frontend/src/lib/sails/meme-factory.idl`), so the
frontend and indexer keep working unchanged, except that the live factory's instant admin
methods are gone (RCC-14; `classic-factory/tests/idl_compat.rs` lists them). A failed spawn
answers with the zero address and returns the whole value. A spawn whose reply comes after
`SPAWN_REPLY_TIMEOUT_BLOCKS` answers with the zero address and emits `SpawnPending`: its name
and the creator's value are held until anyone calls `ResolveSpawn(<program>)`, which lists the
token or refunds the creator (RCC-07). Watch for `SpawnPending` and call it.

Deploying it, on a dev node first:

1. Upload `tokenator_vft.opt.wasm` as code. The launchpad uses the same code id with `NewLocked`.
2. Deploy `classic_factory.opt.wasm` with `New(config)`, where:
   - `meme_code_id` = that code id;
   - `factory_admin_account = [<multisig>]` (or `[<deployer>, <multisig>]`: the multisig then
     takes over with `AcceptAdmin` within 14 days);
   - `gas_for_program = 15_000_000_000` (check it with a gas estimate on the node);
   - `gas_for_reply_deposit = 10_000_000_000`.
3. Frontend: set `NEXT_PUBLIC_CONTRACT_ADDRESS=<new factory>`. Indexer: set
   `FACTORY_PROGRAM=<new factory>,0x729fa6dda815fd49bb4cae215a9904edd3c4d941ed51448eeca94ef2f69fd6a3`,
   new first, and keep `MIN_BLOCK_NUMBER` at the old factory's start.
4. Token pages of the old factory's tokens disclose the `TransferToUsers` bug
   (`NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES`). A Classic page says "no account holds a role: its
   supply and details can no longer be changed" only for a token whose program code id, read
   from the chain, is listed in `NEXT_PUBLIC_CLASSIC_TOKEN_CODE_IDS` (comma-separated `0x` + 64
   hex; empty by default, and the build refuses a malformed list). Set it to the code ids of the
   Classic token code whose role functions you have reviewed, after checking them as in §11;
   otherwise the page says the program's answers cannot be relied on (re-check RCF-08). Creators of old and new Classic tokens keep
   mint-to-max, burn-any and `Kill`, and the token page shows those powers.

**The live factory's admin (L1-05).** The live factory can add admins but has no way to remove
one.

1. Call `AddAdminToFactory(<multisig>)` from the current admin key.
2. Move that key to cold storage: it cannot be revoked. Once the site points at the new factory,
   its powers reach only tokens someone creates through it directly:
   - `UpdateCodeId` applies only to tokens created afterwards;
   - `RemoveMeme` only delists a token.

## 6. Monitoring (H-03, H-04, P3-04)

The keeper (`voucher-server`, `MODE=keeper` or `both`) logs `ALERT` lines and publishes the state
in `GET /health`. Ship its logs to an alerting channel and page on every `ALERT`.

| What | Where | Action |
|---|---|---|
| wVARA paused or resumed | `ALERT`, `/health.wvara.paused` | Graduations and unwinds wait while it is paused, and the keeper holds them. Check the bridge's announcement. |
| wVARA admin, minter, burner or pauser changed | `ALERT`, `/health.wvara.roles` (pin the expected holders with `WVARA_EXPECTED_ROLES`) | Find out who changed it and why, before the next graduation. |
| Admin change queued | `ALERT` with the decoded change and eta, `/health.timelock.pending` | Confirm a teammate queued it, or cancel it (§4). |
| LP burn deferred (RivrDEX paused a pair's LP token) | `ALERT` once, `/health.keeper.lpBurnDeferred` | The keeper retries `BurnDeferredLp` hourly. Ask RivrDEX why the LP token is paused. |
| Keeper balance low or `canSend: false` | `/health.keeper` | Top up the keeper. |
| A launch is `Stuck` (the RivrDEX pair kept the pool without issuing LP) | keeper `ALERT … Ask RivrDEX to return it`; the token page's banner | Follow "Stuck launches" below. Do not unwind it. |
| A pair error at `AddLiquidity` (the pair is busy with someone else's operation, RCA-01) | keeper `ALERT` on the first error of a launch and hourly while it lasts (keeper change of the re-check fix plan, stream S4) | The launch retries; nothing is lost. Check whether a third party keeps the pair busy; if it lasts, tell RivrDEX (`docs/rivrdex-asks.md`, message 2) and note the listing deadline (OD-3). |
| A launch held for the day (`ALERT the keeper's budget for … today is spent`, `/health` "held for the day") | keeper `ALERT`, `/health.keeper.problems` | Follow "A launch held or obstructed by a third party" below. |
| A launch unwound with part of its pool written off (`ALERT … was unwound with … written off`, once, G3-D-09) | keeper `ALERT` | "Stuck launches" below, step 5: ask RivrDEX to return it, then `Reclaim`. |
| A launch over its budget while the pair refuses its deposit (`ALERT … Not holding it`) | keeper `ALERT` hourly, `/health.keeper.problems` | Same runbook. The keeper keeps sending; nothing to stop. |
| `ALERT PAGE: … reached its listing deadline while its graduation was being obstructed` | keeper `ALERT`, `/health.keeper.problems` "unwind withheld" | Same runbook, step 4: someone may be forcing an unwind. Act within the day. |

**Stuck launches (RCF-01, RCA-04; owners' decision OD-4 (b)).** A `Stuck` launch is one whose
RivrDEX pair took the pool VARA (about five sixths of the raise with the default terms) and
issued no LP. Holders cannot trade; the pool comes back only if RivrDEX's admin returns it.

1. **Do not unwind.** An unwind writes the pool off for the time being: holders then redeem only
   what the launch still holds, about a sixth of the raise. The keeper never unwinds a `Stuck`
   launch (OD-4 (b), RCA-04); there is no setting for it. The contract allows anyone to unwind it
   only after `stuck_timeout_blocks` (7 days by default, frozen per launch at its creation), or
   at once when `Reclaim` has booked the whole pool back.
2. **Same day:** write to RivrDEX with the pair id, the launch's token id, the amount kept
   (`pool_vara`) and the block of the failed deposit, and ask them to return it to the
   launchpad **from the pair itself** (`Pair.SetLock(Paused)` then `RecoverPaused` to the
   launchpad): `Reclaim` books what leaves the launch's own pair. VARA, wVARA from another
   account or a swap is booked only while no other launch's pool is written off (G5-A2, G5-A4).
   Use message 2 of `docs/rivrdex-asks.md` for the background.
3. Tell holders on the token page's channel what happened and that the team has asked RivrDEX.
4. **If RivrDEX returns the pool before the timeout**, call `Reclaim(token)` (anyone can; stream
   S2) to book it back to the launch, then `Graduate` or `Unwind` as the launch's state allows.
   `Reclaim` books what the launch's own pair has dropped by since the write-off (G3 N-3), or
   the launchpad's wVARA above its books and above every other launch's written-off pool
   (G5-A2), and never more than the launchpad's wVARA above its books. With two `Stuck` launches,
   ask RivrDEX which pool it returned and reclaim that launch first: if RivrDEX's admin sent one
   launch's wVARA elsewhere and returned the other's, the contract cannot tell them apart, and a
   `Reclaim` of the first would book the second's pool (G3 N-3 case (b), disclosed in the terms).
5. **If the timeout passes without an answer**, the owners decide whether to unwind (anyone can
   from then on). If the pool comes back after the unwind, `Reclaim(token)` books it to the
   launch and every holder, including those who already redeemed, claims a pro-rata share
   (`ClaimReclaimed`).

**A launch held or obstructed by a third party (RCD-04, RCA-01, G3 N-1).** The keeper drives a
graduation one step per message. Someone can get in its way in two ways: by holding the launch
with an underfunded message of their own ordered before each `Graduate` (the keeper's is refused
with the typed error `GraduationInProgress`), or by keeping the RivrDEX pair busy with a dust
operation so the pair refuses the deposit (`GraduationRetry` at `AddLiquidity`). Neither loses
VARA; both delay the listing. Each refused `Graduate` (a contest) moves the listing deadline by the
blocks since the previous contest, at most 1,200 (`listing_extension`, `CONTEST_GAP_CAP_BLOCKS`;
G3 N-5, G5-A1). Whoever contests every `Graduate` keeps the deadline away for as long as they pay
(about 0.64 VARA a contest in the G3 review's node run): the launch neither lists nor reaches its
deadline, so holders wait. Whoever contests only some of them cannot run the launch into its
deadline: the others list it. Until G6 a contest moved the deadline one block, and contesting only
the keeper's hourly probe forced the unwind for about 1,700 VARA (G5-A1). The residual: the same
contests, once an hour, keep the deadline away while the pair is kept busy, so a third party who
pays for both can delay an unwind too (a launch whose own step failed can still be unwound after
its graduation timeout). Whether the refused `Graduate` carried enough gas is not checked: a gas
check the gas estimator can pass is not possible in the contract. Keeping the pair busy does not
move the deadline: a pair obstruction that lasts until the listing deadline
(`listing_deadline_blocks` after `Ready`, 7 days by default, plus `listing_extension`) ends in an
unwind.

What the keeper does on its own:
- Its tip doubles per lost race up to 5 % of the launch's daily share (`KEEPER_TIP_SHARE_BPS`),
  and starts again from the base tip each UTC day and whenever the launch moves. A pair refusal
  does not raise the tip: ordering does not help against it.
- A launch that spent its daily share (`KEEPER_LAUNCH_BUDGET_VARA`) is held, but still gets one
  `Graduate` at the base tip every 1,100 blocks (about an hour), so the keeper comes back when the
  griefer stops.
- A launch whose deposit the pair keeps refusing, or whose `Graduate` other messages keep holding
  (contests, G5-A1), is never held: past its share it gets a `Graduate` at the base tip every
  `KEEPER_VETO_PACE_BLOCKS` blocks from the global budget (every 1,100 blocks when only a quarter
  of the global budget is left, under the contract's 1,200-block cap per contest).
- At the listing deadline, if the launch was obstructed in the last 24 h, the keeper does not
  unwind it: it logs `ALERT PAGE` hourly and unwinds only 24 h after the last obstruction. The
  memory of obstructions is kept in the keeper's state file (`STATE_FILE` or `KEEPER_STATE_FILE`),
  so a restart does not forget it (G5-A6).

What to do:
1. Read the launch (`LaunchInfo`): its state and step, `ready_at`, `listing_deadline_blocks`,
   `listing_extension` (the deadline is their sum).
   Find who sends the competing messages or the pair's dust operations (the explorer, by block).
2. If it is the pair: tell RivrDEX with the pair id and blocks (`docs/rivrdex-asks.md`,
   message 2). Each refused deposit costs the griefer about 4 VARA, and the keeper keeps trying.
3. Anyone may call `Graduate`, so a teammate can add attempts from another account with enough
   gas; a holder can too. Tell holders on the token page's channel what is going on.
4. On `ALERT PAGE` at the deadline: the launch can no longer graduate (`Graduate` refuses
   `ListingDeadlinePassed`), and anyone may unwind it; the keeper waits a day so the owners hear
   of it first. Decide with the owners whether to let the keeper unwind it after the day, and
   tell the holders. Do not try to stop the unwind: it is the holders' exit.
5. Raise the budgets (`KEEPER_LAUNCH_BUDGET_VARA`, `KEEPER_DAILY_BUDGET_VARA`) only if the
   keeper's balance can carry it; the per-launch share is what keeps one contested launch from
   stopping the others.

The indexer stores wVARA's pause, resume, exit and role events as `BridgeEvent` rows with an
`ALERT` log line when `WVARA_PROGRAM` is set.

## 7. Gas sponsorship (M-05, M-20)

- `POST /voucher` requires a Cloudflare Turnstile token when `TURNSTILE_SECRET` is set. The
  frontend's widget uses `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, the same site key as image uploads.
- In production (`NODE_ENV=production`) without a secret, the server issues nothing. The only
  exception is `ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes`, which is not recommended.
- A voucher pays gas only. The launch fee comes from the creator's wallet, so the server refuses
  a voucher (402 `LAUNCH_FEE_UNFUNDED`) to a wallet that cannot pay the fee plus the existential
  deposit.
- Free-quota abuse: the daily launch quota and the per-creator cooldown still apply, and the
  operator pays the gas of what Turnstile lets through (accepted risk).

## 8. Staging (L1-06)

A staging frontend build sets `NEXT_PUBLIC_DEPLOY_ENV=staging`. It then refuses to build or start
unless the explorer, upload proxy, voucher API, launchpad and Classic factory are its own, set,
and not production hosts or programs. The production project sets
`NEXT_PUBLIC_DEPLOY_ENV=production` for its Production environment only; its Preview
deployments set `development`, so a branch preview is never built as production (re-check
RCF-11). See `docs/staging.md`.

**Content-Security-Policy.** Every response carries a policy (re-check RCF-02): documents the
proxy handles get the nonce policy from `src/lib/csp.ts`; everything else, including a 404
document under `/images/` or `/_next/`, gets the static policy of `next.config.mjs`
(`script-src 'self'`, the same `connect-src` and `img-src`). Both read their origins from
`src/lib/csp-sources.mjs`. A new service the browser must reach goes there. The Varan Telegram
wallet is no longer bundled (RCF-06): it could never connect under the policy.

## 9. Code review, signing and branch protection (L0-06)

- `.github/CODEOWNERS` makes the contract, deploy and service code need a code owner's review.
- **Signed commits.** Every maintainer signs commits:
  `git config --global gpg.format ssh`, `git config --global user.signingkey ~/.ssh/<key>.pub`,
  `git config --global commit.gpgsign true`, and add the same key to GitHub as a *Signing key*.
- **Branch protection** on `main` and `staging` (Settings → Branches, or a ruleset):
  - Require a pull request before merging, with **at least 1 approval** (2 for changes under
    `contracts/`, which CODEOWNERS enforces by requiring a code owner who is not the author).
  - **Require review from Code Owners**, and dismiss stale approvals when new commits are pushed.
  - **Require signed commits.**
  - Require status checks to pass: `rebuild and check wasm-hashes.txt` (workflow
    `contracts-wasm`; it reports "skipped" on pull requests that touch neither `contracts/` nor
    the workflows, which branch protection accepts). Require branches to be up to date before
    merging.
  - Require linear history; block force pushes and deletions; do not allow bypassing, including
    for administrators.
- A contract change merges only with its gtest and a regenerated `wasm-hashes.txt`
  (`contracts/launchpad/scripts/wasm-hashes.sh`). The CI rebuilds the wasm on a clean runner and
  fails on any difference (M-13).

## 10. Before a mainnet deployment

- Run the fast checks in `AGENTS.md`, including `scripts/wasm-hashes.sh --check`.
- Run the gtests against the mainnet RivrDEX and wVARA binaries: `pnpm fetch:mainnet-wasm` in
  `devnet`, then `TOKENATOR_MAINNET_WASM=1 cargo test --release` (M-14, `AGENTS.md`).
- Deploy only a release's wasm assets or `contracts/launchpad/target/deploy/` (§11).
- Run the full local run on a Gear 2.1.1 dev node (the mainnet runtime): `deploy:local`, `smoke`,
  `gasless` with the keeper (M-15).
- Rehearse the multisig handover (§2, §3) on the dev node.
- Get the owners' go-ahead. The deployment itself is theirs to order.

## 11. Releases and verifying the deployed code (M-13)

**What a release publishes.** Pushing a tag `vX.Y.Z` runs `.github/workflows/release.yml`. It
rebuilds the deployable wasm on a clean `ubuntu-24.04` runner with
`contracts/launchpad/scripts/wasm-hashes.sh --check`, which fails, and publishes nothing, unless
the bytes equal the committed `contracts/launchpad/wasm-hashes.txt`. It then attaches to the
GitHub release:

- `launchpad.opt.wasm`, `tokenator_vft.opt.wasm`, `classic_factory.opt.wasm`;
- `wasm-hashes.txt`: the sha256 of each wasm, its Vara code id (blake2b-256) and the sha256 of
  `contracts/launchpad/Cargo.lock`;
- `Cargo.lock.sha256`: the lockfile hash on its own.

An asset already attached to a release is never replaced.

**Cutting a release.**

1. On the release commit, run `contracts/launchpad/scripts/wasm-hashes.sh`. It needs the rustc
   of `rust-toolchain.toml` with `wasm32v1-none`, binaryen 132, python3 and rsync, and it builds
   in `/tmp/tokenator-wasm-build` (a fixed path: the bytes depend on the build path). Commit
   `wasm-hashes.txt` with the contract change.
2. Wait for the `rebuild and check wasm-hashes.txt` check to pass on that commit.
3. Tag with a signed tag and push it: `git tag -s vX.Y.Z`, then push the tag.

Deploy only the release assets or `contracts/launchpad/target/deploy/` (the script's output).
`deploy-mainnet.ts` refuses any other bytes. A plain `cargo build` in the checkout gives working
wasm with other bytes, because the build path is part of them.

**Why the build path is fixed (re-check M-13).** The bytes depend on the absolute path the
workspace is built in. The re-check fix plan proposed `--remap-path-prefix` to remove that; tried
on 2026-12-05 it does not (the gear wasm builder drops `RUSTFLAGS`, and a per-target remap left
the bytes unchanged at two paths that still differ), so `wasm-hashes.sh` keeps building in
`/tmp/tokenator-wasm-build`. On that path, on macOS arm64 with rustc 1.91.0 and binaryen 132, the
committed `wasm-hashes.txt` reproduced exactly on 2026-12-05.

**The first CI run.** The committed hashes were made on macOS arm64. Whether a Linux runner gives
the same bytes is not yet known. If the first run disagrees, its artifact holds the Linux
hashes; the owners then choose the canonical build host and commit its hashes.

**Verifying a program on chain.** On Vara, a program's code id is the blake2b-256 of its wasm.

1. Read the code id from the chain, read-only: with `@gear-js/api`,
   `await api.program.codeHash(programId)`. For tokens, use the launchpad config's
   `vft_code_id` (curve tokens) or the Classic factory's `MemeCodeId()` (Classic tokens).
2. Compare it with the `# code id` line of the release's `wasm-hashes.txt`. To hash an asset
   yourself: `b2sum -l 256 launchpad.opt.wasm` (GNU coreutils), or
   `python3 -c 'import hashlib,sys;print(hashlib.blake2b(open(sys.argv[1],"rb").read(),digest_size=32).hexdigest())' launchpad.opt.wasm`.
   Then check the assets' sha256 against `wasm-hashes.txt` (`sha256sum -c`).
3. To check that the assets come from the source: check out the tag, install the rustc of
   `contracts/launchpad/rust-toolchain.toml` (with `rustup target add wasm32v1-none`) and
   binaryen 132, and run `contracts/launchpad/scripts/wasm-hashes.sh --check`. It must report
   that the hashes match. Its `Cargo.lock` line is the lockfile hash the release published.
