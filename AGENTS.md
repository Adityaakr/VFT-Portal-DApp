# AGENTS.md

Guide for any agent (or person) reviewing, testing or attacking this branch. Read it before
running anything. Everything here is about the Curve Launch code on this branch.

## What this is

Tokenator is a token launchpad on Vara (Gear). This branch holds two products in one repo:

- **Classic** (live today): a factory mints a fixed-supply token straight to the creator. A new
  Classic factory (`contracts/launchpad/classic-factory`, not deployed) spawns the fixed token
  code; the live factory and its tokens are unchanged.
- **Curve Launch (v2)**: a token starts on a bonding curve held by one launchpad program. When
  the curve sells out, the launchpad lists the token on RivrDEX, burns the LP tokens and gives
  up every token role. A launch pays a small launch fee set by the admin (at most 100 VARA); its
  gas can be sponsored.

Curve is off unless `NEXT_PUBLIC_LAUNCHPAD_ADDRESS` is a valid program id; without it the site
is Classic only.

## Status: read this first

- **Not deployed anywhere public.** The launchpad has never run on mainnet. There is no Vara
  testnet in use; the only chain to test on is a local dev node.
- **Tested in the simulator and on one dev node.** The contract suite (gtest) and the service
  unit tests pass. On 2026-12-04 the full local run below passed on a Gear **2.1.1** dev node (the
  mainnet runtime): `deploy:local`, `smoke`, `gasless` with the voucher server and keeper, and a
  graduation resumed after 60 underfunded calls. The gtests also pass against the mainnet
  RivrDEX and wVARA binaries (`TOKENATOR_MAINNET_WASM=1`, M-14). On 2026-12-05 the branch with
  the re-check fixes merged (gate G2) passed the same run on 2.1.1, plus the indexer against the
  node and the re-check's live attack scripts. On 2026-12-08 the G4 branch passed `deploy:local`
  and `smoke` on 2.1.1, after a size pass: with the names merge the launchpad had grown past
  Gear's limit on instrumented code (524,288 bytes; the upload failed with `CodeTooLarge`), which
  gtest does not check. `launchpad/tests/code_size.rs` checks it now. Later on 2026-12-08 the G6
  branch (`7efeaf0`) passed the full gate: both gtest builds, every service suite, the wasm
  hashes, and `deploy:local`, `smoke` and the G5-A1 live check on 2.1.1 (the record's last
  section). **Not** run on a node: the browser flows. The Docker images were not built.
- **One external audit, of the code before its fixes.** An external audit reviewed commit
  `d00963e` on 2026-12-03. `docs/audit-2026-12-03-fixes.md` lists every finding, its fix, the
  owners' decision of 2026-12-04 where there was one, and the test for it. A re-check of the fix
  branch (2026-12-04) found that 16 of the 32 Critical, High and Medium findings are fixed, 13
  partly fixed, 2 accepted and 1 (C-02, RivrDEX's key) not fixed, and reported new findings
  (RCA-01 to RCG-05, one Critical). The fixes for those are in progress; the record's section
  "Re-check of 2026-12-04" gives the status of each, and none is fixed until it passes the gate.
  Later reviews of this branch (G3, 2026-12-06; G5, 2026-12-08) and the fix rounds after them
  (G4, G6) are in the record's last sections. G7 (2026-12-08) reviewed the G6 round (its diff
  only) and found G5's blockers closed; its verdict: go for mainnet apart from C-02 (the record's
  last section).
  `docs/OPERATIONS.md` covers keys, the admin timelock and monitoring.
  `docs/audit/audit-2026-12.md` is an earlier internal AI-assisted review.
- **Early mainnet beta:** what such a run would rely on, the trade-offs the owners accepted and
  what is not met yet are in "Early mainnet beta" below. Access is not restricted by code.
- **Never use real keys.** Local testing needs only the node's built-in dev accounts
  (`//Alice`, `//Bob`, `//Charlie`). Do not put a mainnet seed in any file or command here.

## Layout

| Path | What it is | Stack |
|---|---|---|
| `contracts/launchpad/launchpad` | The launchpad program (`app/src/{service,state,curve,wire}.rs`) and its gtests (`tests/`) | Rust 1.91.0, sails-rs 0.10.2, gstd 1.10 |
| `contracts/launchpad/vft` | The curve token (transfer-locked until graduation; also the new Classic token) | same |
| `contracts/launchpad/classic-factory` | New Classic factory (live factory's interface; spawns the token above) | same |
| `contracts/launchpad/names` | Name, symbol, link and description rules shared by the launchpad and the Classic factory | same |
| `contracts/launchpad/idl` | Generated interfaces; copies live in `devnet/idl`, `indexer/assets`, `voucher-server/idl` | |
| `contracts/fungible-token`, `contracts/meme-factory` | Classic contracts (older toolchain, unchanged here) | |
| `voucher-server` | Keeper (sends `Graduate` / `Unwind` / `Reconcile`) and free-gas voucher API | Node 22, TypeScript |
| `indexer` | Subsquid processor and GraphQL API | Node, Postgres |
| `frontend` | Next.js 16 app | pnpm |
| `pinata-proxy` | Image upload proxy (NestJS) | npm |
| `devnet` | Scripts for a local node: deploy, smoke test, mainnet deploy script | pnpm, tsx |
| `docs/audit`, `docs/plans`, `docs/staging.md` | Audit records, design, staging runbook | |
| `docs/OPERATIONS.md`, `docs/rivrdex-asks.md`, `.github/` | Keys, multisig, timelock, monitoring; messages for RivrDEX; CODEOWNERS and CI | |

## How Curve Launch works (the parts worth attacking)

1. **Launch** takes the launch fee plus an optional first buy, then spawns a token with
   constructor `NewLocked`. The fee's first part, up to the existential deposit, refills the
   operating reserve and the rest is the treasury's (so the fee is 0, exactly 1 ED or at least
   2 ED). No launch is created while buys are paused (`BuysPaused`). The launchpad is the token's
   only admin, minter and burner. While locked, a transfer must have the launchpad as sender or
   recipient. Every launch keeps the fees, anti-snipe window and creator cap it was created with.
2. **Buy / Sell** move along a constant-product curve with virtual reserves. A trade takes a
   per-launch lock; a trade whose token transfer times out is marked stuck and anyone can call
   `Reconcile`. During the anti-snipe window each wallet may buy only a capped share of the
   curve in total, the creator's first buy included (`SnipeLimit`; `SnipeBought` reads a
   wallet's total), and the window's clock stops while buys are paused (`LaunchInfo.snipe_until`
   is the end as of now, `snipe_window_blocks` the signed length). The creator's wallet may buy
   only up to its cap (`CreatorCap`).
3. The last buy puts the launch in **Ready**. Anyone can call `Graduate`; each call runs one
   step: `WrapVara → FindOrCreatePair → ApproveToken → ApproveWvara → AddLiquidity → BurnLp →
   UnlockTransfers → RevokeMinter → RevokeBurner → RevokeAdmin → Settle → Done`.
4. **AddLiquidity** deposits only into an empty pair, at exactly `pool_vara / pool_tokens`.
   A pair error, timeout or unreadable reply at AddLiquidity is retried by the next `Graduate`
   (the deposit is settled from the pair's balances) and starts no unwind clock. **BurnLp** that
   fails for any reason but the caller's (a third party's call keeping the pair busy, RivrDEX
   pausing the LP token) sets `lp_burn_deferred` and goes on; anyone calls `BurnDeferredLp` once
   the cause is gone.
5. **Settle** splits what the pool did not take (the graduation fee, less the 1 VARA pair fee)
   between the creator and the treasury.
6. A graduation that keeps failing before the deposit can be **unwound**
   `graduation_timeout_blocks` after its first failure, and any launch whose pool is not
   deposited (Ready included) `listing_deadline_blocks` after it became Ready, whatever delayed
   it, plus `listing_extension`: each time a message that could not finish its step held the
   launch while another `Graduate` was refused (`GraduationInProgress`, an error reply), the
   blocks since the previous such contest, at most `CONTEST_GAP_CAP_BLOCKS` (1,200; G5-A1).
   Contesting every `Graduate` keeps the deadline away while someone pays for it (a delay, of an
   unwind too); contesting only some lets the others list the launch. From then on `Graduate`
   refuses the steps before the deposit (`ListingDeadlinePassed`).
   The pool VARA comes back and holders redeem the escrow pro-rata, without a fee. A launch whose
   pair kept the pool (`Stuck`) waits `stuck_timeout_blocks`, or none once `Reclaim` has booked
   all of its pool; VARA reclaimed after an unwind is claimed with `ClaimReclaimed`. A Graduate
   that only ran out of gas is not a failure. Each launch keeps the graduation terms it was
   created with.
7. **Admin changes** (fees, gas, limits, treasury, raise, launch policy, launch fee, anti-snipe
   terms, graduation terms, admin handover) go through `QueueChange` and wait 28,800 blocks (24 h) before
   `ApplyChange`; they lapse 14 days later and can be cancelled. Only `SetPausedBuys` and
   `ClearAdminNomination` act at once. No admin function pays VARA out.

Invariants that must always hold:

- The program's balance is at least `TotalLiabilities` (escrows, fees, pending payouts).
- One launch can never spend another launch's wVARA (all launches share one wVARA balance).
- Before graduation no curve token is held by anyone but buyers and the launchpad.
- After graduation: the pair holds exactly `pool_vara` wVARA and `pool_tokens` tokens, the LP
  sits at the dead address (or, while `lp_burn_deferred`, with the launchpad until
  `BurnDeferredLp`), the launchpad holds no wVARA, no curve tokens and no token role.
- No admin change reaches a live launch's frozen terms (fees, treasury, raise, launch fee,
  anti-snipe terms, graduation timeout and graduation terms, the pair settle wait included), and
  none applies before its eta. `Gas` and the rest of `Limits` (minimum trade, reserve, cooldown)
  apply to every launch, live ones included.
- No state is a dead end: every launch can trade, graduate, be unwound, or is finished.

## Fast checks (no node needed)

```bash
# Contracts. First time only: build the RivrDEX and wVARA wasm the tests load (not committed).
# rust-toolchain.toml pins 1.91.0 for this directory; from anywhere else use `cargo +1.91.0`
# with --manifest-path, or the wasm link fails with undefined gr_* symbols.
cd contracts/launchpad
./scripts/build-vendor-wasm.sh          # clones vara-amm and awesome-sails into ../../vendor
cargo test --release                    # expect 309 passed, 0 failed, 8 ignored (slow scale runs
                                        # and the fuzz's stall map)
# Same suite against the code that runs on Vara mainnet (RivrDEX factory and pair, wVARA).
# Read-only fetch, no key: writes tests-wasm/mainnet_*.wasm after checking the code ids.
pnpm -C ../../devnet install && pnpm -C ../../devnet fetch:mainnet-wasm
TOKENATOR_MAINNET_WASM=1 cargo test --release   # expect the same count, 0 failed
cargo clippy --release --all-targets    # expect no warnings
./scripts/wasm-hashes.sh --check        # needs binaryen 132, python3, rsync; builds in /tmp/tokenator-wasm-build;
                                        # the wasm lands in target/deploy/ and matches wasm-hashes.txt

cd ../../voucher-server && pnpm install && pnpm typecheck && pnpm test   # 163 pass
cd ../indexer && npm ci && npm test                                      # 156 pass, 2 skipped
cd ../pinata-proxy && npm ci && npm run build && npm test                # 96 + 21 pass
cd ../frontend && pnpm install && npx tsc --noEmit && pnpm lint && pnpm test && pnpm build   # 260 pass, 1 skipped
```

In `frontend`, `tsc` errors of the form `TS2307 … .svg/.webp` disappear after one build.
gtest logs are very noisy: filter with `| grep -E "^test result|FAILED|panicked"`.

## Full local run (the test that still has to be done)

Needs the `gear` node binary 2.1.1 (the mainnet runtime; the 2026-12-04 run used
`2.1.1-f176a80c9e1`), Node 22, pnpm, and Postgres if you run the indexer.

```bash
# 1. Build the deployable wasm and give the scripts their artifacts.
cd contracts/launchpad && cargo build --release --locked
mkdir -p ../../devnet/wasm
cp target/wasm32-gear/release/{launchpad,tokenator_vft}.opt.wasm ../../devnet/wasm/
# (a mainnet or staging deploy takes target/deploy/ from wasm-hashes.sh or a release instead:
#  the bytes depend on the build path, see docs/OPERATIONS.md §11)
cp tests-wasm/*.opt.wasm ../../devnet/wasm/

# 2. Start a throwaway chain (own terminal). State is lost when it stops.
gear --dev --tmp --rpc-port 9944 --rpc-cors all

# 3. Deploy wVARA, the RivrDEX factory, the token code and the launchpad as //Alice.
cd devnet && pnpm install
pnpm run deploy:local  # writes devnet/deployed.json and frontend/.env.local

# 4. One launch end to end: launch (with the fee) → anti-snipe refusal → timelock refusal and
#    cancel → buy → sell → sell out → graduate → on-chain asserts.
pnpm smoke             # must print SMOKE OK
```

Then the services, each in its own terminal:

```bash
# Keeper + voucher API. Dev seeds are accepted only because the chain is a dev chain.
cd voucher-server && cp .env.example .env
#   LAUNCHPAD_ADDRESS=<launchpad from devnet/deployed.json>
#   ISSUER_SEED=//Bob        KEEPER_SEED=//Charlie      (must be two different accounts)
#   leave TURNSTILE_SECRET unset (Turnstile is off outside production; gasless sends no token)
pnpm start             # reads .env; MODE=both by default (start:api / start:keeper run one each)
                       # GET http://localhost:4010/health → ok:true after the first keeper tick

# Frontend, already pointed at the local node by step 3.
cd frontend && pnpm dev   # http://localhost:3000, connect a wallet that holds //Alice
```

The indexer (`indexer/`, see its README and `.env.example`) needs Postgres, `RPC_ENDPOINT`
set to the local node and `LAUNCHPAD_PROGRAM` set to the launchpad id **before** its first
run: it records that id and refuses to start with a different one. It has run against a `--dev`
node (2026-12-05). `sqd` is the Subsquid CLI (`@subsquid/cli`, installed globally in the image);
without it, apply the migrations with `./node_modules/.bin/squid-typeorm-migration apply`, and
never with `npx sqd`, which fetches an unrelated npm package of that name.

Known gaps in the local tooling, so you do not lose time on them:

- The keeper runs from `voucher-server`; `devnet` has no keeper script.
- `devnet`'s `pnpm gasless` asks the voucher API for a sponsored launch. It funds the fresh
  wallet with the launch fee plus the existential deposit, since a voucher never pays the fee.
  The request body is `{ address, timestamp, signature }` (plus `turnstileToken` when the server
  has `TURNSTILE_SECRET`), and the message to sign is
  `Tokenator gas sponsorship\nchain: <genesis hash>\nlaunchpad: <launchpad id>\naddress: <0x + 64 hex public key>\ntimestamp: <unix ms>`
  (`/health` publishes `genesis` and `launchpad`).
- The `devnet` scripts refuse any chain that is not a dev chain.
- `devnet/src/deploy-mainnet.ts` is for mainnet only and refuses any other chain. Do not run it.

## What to verify by hand on the local node

| Check | Expected |
|---|---|
| Wallet-to-wallet `Vft.Transfer` of a curve token before graduation | Fails with `TransfersLocked` |
| `Factory.CreatePair` then `Pair.AddLiquidity` by a holder before graduation | Pair is created, the deposit fails, reserves stay (0, 0) |
| `Graduate` sent by an account that is not the keeper | Works; any account can drive every step |
| `QueueChange`, then `ApplyChange` before the eta; `CancelChange` | `ChangeNotReady`; the change is dropped (`ChangeCancelled`) and the keeper logs an ALERT when it is queued |
| A buy above the anti-snipe cap during the window, or one wallet's buys adding up past it; the creator buying past its cap | `SnipeLimit` (and `QuoteBuy` answers 0 for a single buy above the cap); `CreatorCap` |
| `Launch` while buys are paused, with or without a first buy | `BuysPaused` |
| `Launch` without the launch fee attached | `LaunchFeeRequired` |
| RivrDEX admin pauses the pair's LP token (`Vft.Pause`) before `BurnLp`, then resumes it | Graduation reaches Done with `lp_burn_deferred`; `BurnDeferredLp` then burns the LP (`LpBurned`) |
| Stop the keeper, sell out a curve, wait past the timeout, call `Unwind` | `NotUnwindable`; `Graduate` still completes |
| `Graduate` with too little gas at each step, then with enough | Launch stays resumable, lock is released, ends Graduated |
| After graduation | Reserves equal `pool_vara` / `pool_tokens`; LP at the dead address; `Admins`, `Minters`, `Burners` empty; transfers open |
| `ClaimCreatorFees` after graduation | Pays trade fees plus the creator's half of the graduation fee |
| `POST /voucher` without a signature, with a stale timestamp, replayed, twice for one wallet | 400, 400, 409, 429 (Turnstile off); from an address that already got its voucher this hour (`PER_IP_PER_HOUR`, 1 by default) the replay is 429 too; with `TURNSTILE_SECRET` set, no token is 403 `TURNSTILE_REQUIRED` |
| Sponsored launch from a wallet holding only the launch fee plus the existential deposit | Launch succeeds; the expired voucher is revoked by the sweeper later |
| `POST /voucher` for a wallet holding less than the launch fee plus the existential deposit | 402 `LAUNCH_FEE_UNFUNDED` |
| `Launch` with a NUL byte in the description or a non-https link | Rejected (`BadDescription` / `BadLink`) |
| More than `max_launches_per_day` launches within `DAY_BLOCKS` blocks | `DailyLaunchLimit`; a launch whose spawn was never sent (too little gas) does not use up the limit |

## Where to attack

Past findings and their regression tests are in `docs/audit-2026-12-03-fixes.md` (external
audit), `docs/audit/audit-2026-12.md`, and `contracts/launchpad/launchpad/tests/`
(`audit_2026_12_03.rs`, `audit2_poc.rs`, `hardening.rs`, `feedback.rs`). Good places to push
harder:

- **Message ordering and timeouts.** Every cross-program call can time out and its reply can
  arrive later; `handle_reply` books wVARA mints and burns. There is no program-wide wVARA lock:
  wVARA in motion is booked pessimistically (`wvara_pending`, `wvara_in_flight`), an outflow when
  it is sent and an inflow when its reply arrives, and only the launch whose own wrap or unwrap
  reply is still due waits for it (`GraduationInProgress`).
- **The shared wVARA balance** (`wvara_expected`) across several launches graduating and
  unwinding at once.
- **The RivrDEX pair** (`vendor/vara-amm` after the build script): a pair that errors but
  keeps what it pulled, a pair left Busy, the factory replacing a pair mid-race.
- **Gas starvation** of any entry point at any gas value (see the scanning tests in
  `hardening.rs` for the technique).
- **Launches**: the launch fee, the daily limit, the per-creator cooldown, the reserve
  (`min_free_balance`), the 10,000-launch cap, the anti-snipe window and creator cap.
- **The admin timelock**: a change applied early, twice, after it lapsed, or after a handover;
  anything that reaches a live launch's terms.
- **The deferred LP burn**: a launch that reaches Done with the LP not at the dead address.
- **The new Classic factory**: value kept on a refusal or failed spawn, name uniqueness.
- **The voucher server**: spending a voucher on calls other than `Launch`, budget and limit
  bypasses, the state file, `X-Forwarded-For` handling.
- **The indexer**: metadata that survives the contract's checks but breaks Postgres or the UI,
  events from programs other than the configured ones, query cost limits.
- **The frontend**: token names, symbols, links and images are attacker-controlled input.

Known risks and their status. Findings about them are welcome, especially where the status is
wrong; each row's status is the record's (`docs/audit-2026-12-03-fixes.md`, sections 1, 2 and
"Re-check of 2026-12-04"), in its vocabulary. G3's own findings (N-1 to N-8 and the rest) and
what the G4 round did about each are in the record's section "G3 review of 2026-12-06"; G5's
(G5-A1 to G5-FE-09) and what the G6 round did, in its last section.

| Risk | Status | Where |
|---|---|---|
| A day's launch quota can be used up by many wallets that pay the launch fee | Accepted (owners, 2026-12-04) | record §4 |
| Curve tokens cannot be sent between wallets before graduation | Accepted (design) | record §4 |
| RivrDEX's admin key can migrate a pool, recover a paused pair or re-point the factory | Not fixed (third party): no mainnet launch with real funds until RivrDEX's admin is a timelocked multisig (OD-5 (i)) | C-02, RCA-08; `docs/rivrdex-asks.md` |
| A third party keeps a RivrDEX pair busy with dust: the deposit is retried, never failed, but kept up until the listing deadline it ends in an unwind (not only a delay); at BurnLp the burn is deferred and the launch lists | Not fixed (G3: partly closed; the keeper no longer forces the unwind, N-1) | RCA-01, RCA-05, N-1 |
| Someone paying for a message that holds the launch each time a `Graduate` is sent delays one launch's graduation for as long as they pay (other launches go on). Each refused `Graduate` moves the listing deadline by the blocks since the previous one (at most 1,200), so contesting only some, such as the keeper's, cannot force the unwind; contesting every one also delays an unwind while it lasts | Not fixed (G3 closed the global part; the per-launch delay is OD-3's trade-off, N-5; G5-A1 fix written / tested in G6, not re-reviewed) | H-01, RCA-02, RCA-03, RCD-04, N-5, G5-A1 |
| In `Stuck`, the wVARA the pair kept is written off at the first unwind; `Reclaim` books back what has left the launch's own pair since, or the launchpad's wVARA above its books and every other written-off pool (G5-A2), and with two launches Stuck at once and RivrDEX's admin sending one pool elsewhere, whichever is booked first may take the other's | Not fixed (OD-4 (b): own timeout, no keeper unwind, `Reclaim`; N-3 case (b) disclosed; G5-A2 fix written / tested in G6, not re-reviewed) | H-02, RCA-04, RCF-01, N-2, N-3, G5-A2 |
| Payouts below the existential deposit are parked per (account, launch); a partial sell below it is refused, and 150,000 dust exits added about 3 Ggas to a sell in G3's run | Not fixed (Critical; G3 closed it on `1d7f4a1`, the record moves it after the next review) | P2A-12, RCB-02 |
| The contract has no withdrawal path: the reserve and planck rounding stay in it | Accepted (owners, 2026-12-04) | P2A-06, P2C-17 |
| Whoever drives UnlockTransfers can trade first on the DEX; sandwiching is bounded by the buyer's slippage | Accepted (owners, 2026-12-04) | record §4 |
| Approved spenders can push tokens into the launchpad while transfers are locked | Accepted; `Reconcile` reads that balance | RCC-13 |
| With gas sponsorship on, a voucher pays any launchpad call and the operator pays the gas of what passes Turnstile | Not fixed (OD-11) | M-20, RCD-08 |

## Early mainnet beta: scope, explicit trade-offs and limits

**Approval requested.**
- *Decision requested:* approval to run Curve Launch on Vara mainnet as an early closed beta for
  invited users. This is not a public launch: opening the site and the indexer to everyone, and
  announcing it, are outside the request.
- *Code:* this branch at `756de34` (the G6 gate at `7efeaf0` plus the G7-1 indexer fix). Later
  commits change documents and one code comment; the deployable wasm is the one recorded in
  `contracts/launchpad/wasm-hashes.txt` (launchpad sha256 `2aba5196…`, code id `0xb8b132be…`).
- *Closed-beta operating limits:*
  - Invitation is operational: no code restricts who calls the program (see "Access" below). The
    program id and the site are shared with invited users only.
  - The raise target, launches per day, launch fee, anti-snipe window and caps, and creator cap
    are set at deploy (`deploy-mainnet.ts` prints them for confirmation) and read back on chain
    with `Config()`. The values for the beta are the owners' choice at deploy. They are not
    recorded in this repo.
  - Launches live at once are bounded only by launches per day and the 10,000 total.
  - Pause: `SetPausedBuys`, sent by the 2-of-3 multisig admin, takes effect at once.
  - Monitoring and incident response: the keeper's `ALERT` and `ALERT PAGE` lines and `/health`;
    runbooks in `docs/OPERATIONS.md` §4 and §6.
- *Conditions attached:*
  - C-02 (OD-5 (i)): no launch with real funds until RivrDEX's admin is a timelocked multisig.
    The owners' decision if RivrDEX refuses is to launch with the risk disclosed (`POOL_RISK` in
    the UI and the terms).
  - G7-1 to G7-3: G7-1's fix is written but not reviewed, G7-2 is accepted (OD-3), G7-3 is not
    fixed. G7-1 and G7-3 are to be settled before the public indexer opens.
- *Exit from the closed beta:* no separate criteria are recorded. What this repo records as unmet
  for a public launch is under "Not met" below.
- *Evidence:* G7's verdict (go for mainnet apart from C-02, a review of the G6 diff) and the G6
  gate are at the end of the record's "G5 review of 2026-12-08"; the record's id tables and
  "Evidence" below.

What a first, limited mainnet run of Curve Launch (the early mainnet beta) would rely on, as the
code and the mainnet deploy script (`devnet/src/deploy-mainnet.ts`) stand at the G6 gate
(`7efeaf0`) plus the G7 follow-ups after it. Each line names where it is enforced; "operational"
means that no code enforces it. Every id is in `docs/audit-2026-12-03-fixes.md`.

**Access: not restricted by code.** `Launch`, `Buy`, `Sell`, `Graduate`, `Unwind`, `Reclaim`,
`Reconcile` and the claims accept any account (`launchpad/app/src/service.rs`). There is no
allowlist, invite or access gate in the contract, the frontend or the voucher server, and anyone
can call the program without the site. "Limited access" is therefore operational only (who is
told). What the code bounds is how much and how fast:

| Bound | Enforced by | Mainnet script |
|---|---|---|
| VARA one launch can raise; frozen per launch | `Config::raise_target_vara`; `validate_config`: at least `MIN_RAISE_VARA` (100 VARA), **no maximum** | `RAISE_TARGET_VARA`, required, no default |
| New launches (no separate cap on launches live at once) | `max_launches_per_day` per `DAY_BLOCKS` (`DailyLaunchLimit`); `MAX_LAUNCHES` 10,000 in total (`LaunchCapReached`) | default 200 a day |
| One launch per creator wallet per cooldown | `launch_cooldown_blocks` (`LaunchCooldown`) | 28,800 blocks (24 h) |
| Launch fee; frozen per launch | `launch_fee_vara` ≤ `MAX_LAUNCH_FEE_VARA` (100 VARA); a launch without it fails (`LaunchFeeRequired`) | `LAUNCH_FEE_VARA`, 1 to 100, required |
| Per wallet in the anti-snipe window | window ≤ `MAX_SNIPE_WINDOW_BLOCKS` (1,200); each wallet's total ≤ `snipe_max_buy_bps` (`SnipeLimit`) | 100 blocks, 1 % of the curve |
| Creator's own wallet (not its other wallets) | `creator_max_bps` (`CreatorCap`) | 5 % of the curve |
| Fees; frozen per launch | `MAX_FEE_BPS` 3 %, graduation fee ≤ 25 % of the raise | 1 % (0.5 % to the creator); a sixth of the raise |
| Small amounts | `min_trade_vara`; payouts below the existential deposit are parked per (account, launch) and a partial sell below it is refused (signed terms, `SMALL_AMOUNTS`) | 1 VARA |

Gas sponsorship is off on a public chain unless `SPONSORSHIP=on` (`voucher-server/src/main.ts`,
OD-11); with it on, issuing needs `TURNSTILE_SECRET` unless `ALLOW_VOUCHERS_WITHOUT_TURNSTILE=yes`.

**Switches, admin, upgrades.** The admin is a 2-of-3 multisig: `deploy-mainnet.ts` refuses to
deploy without `FINAL_ADMIN`, its three signatories and their signed proofs, nominates it in the
constructor and waits for its `AcceptAdmin` (M-22). `SetPausedBuys` acts at once and stops buys
and new launches; selling, graduation, unwinds and claims stay open, and no admin switch stops
them. Every other change waits 28,800 blocks (`QueueChange` / `ApplyChange`), lapses 14 days later
and never reaches a live launch's frozen terms (H-03). No admin function pays VARA out; there is no
withdrawal path. There is no upgrade path in code: the launchpad has no upgrade or migration entry
point, so a new version is a new program, launches on the old one stay there, and the site points
at one program (`NEXT_PUBLIC_LAUNCHPAD_ADDRESS`).

**Keeper and monitoring.** The keeper (`voucher-server`, `MODE=keeper`) has no privilege in the
contract: anyone can send what it sends. It spends a hot key's VARA within
`KEEPER_DAILY_BUDGET_VARA` (default 2,000) and `KEEPER_LAUNCH_BUDGET_VARA` (default 200 a launch);
if it stops, a graduation waits for anyone's `Graduate`. It never unwinds a `Stuck` launch, and at
the listing deadline it pages (`ALERT PAGE`) instead of unwinding a launch obstructed in the last
24 h. Alerts, monitoring and runbooks: `docs/OPERATIONS.md` §4 and §6.

**Accepted trade-offs** (owners' decisions: record §4 and "Re-check of 2026-12-04"):

| Id | Accepted | Bound |
|---|---|---|
| OD-3 (N-5, G5-A1, G7-2) | Whoever contests every `Graduate` of a launch delays its listing; a launch that cannot list (its pool kept busy, RivrDEX paused) is kept from its deadline, and its holders from unwinding, by a self-contest at least every 1,200 blocks | That launch only, for as long as they pay: about 0.67 VARA a contest on the 2.1.1 node, and G7 measured 1 to 1.25 VARA an hour (26 to 33 VARA a day) for the self-contest; each contest moves the deadline by the blocks since the previous one, capped at 1,200; no VARA is lost, the escrow stays booked |
| RCA-01 (not fixed) | A RivrDEX pair kept busy until the listing deadline ends in an unwind, not a listing | Holders redeem pro-rata what the launch holds, less the trade fees paid and the 1 VARA pair fee |
| OD-4 (b) (H-02, RCA-04, N-3 (b)) | A pair that keeps a deposit leaves the launch `Stuck`; only RivrDEX's admin can return the pool; unwindable after `stuck_timeout_blocks` (7 days) | That launch's pool, about five sixths of its raise, until returned; with two launches `Stuck`, the first booked may take the other's |
| Decision 18, OD-1 | No withdrawal path; payouts below the existential deposit parked; rounding stays in the contract | Below one existential deposit per (account, launch) |
| Record §4 | A day's launch quota used up by paying wallets; transfers locked before graduation; front-running at `UnlockTransfers` | New launches wait a day (costs the spammer `launch_fee × max_launches_per_day`); the buyer's slippage |
| OD-11 (M-20, RCD-08) | With sponsorship on, a voucher pays any launchpad call | `DAILY_BUDGET_VARA` (default 700) |
| Decision 2 (H-04) | wVARA's admin can pause it or change its roles | Monitored (`WVARA_EXPECTED_ROLES`, indexer `BridgeEvent`); a pause holds graduations and unwinds that move wVARA, not curve trading |
| Code size | Gear's limit on instrumented code is 524,288 bytes | Launchpad 498,601 (25,687 below); `code_size.rs` fails above 512,000 |

Open Lows and Infos (among them G7-3, G7-4, G5-A7, G5-C-04 to G5-C-13, G5-D-03, G5-D-11,
G5-D-12, G5-FE-01, G5-FE-09, G3-C-05, G3-C-06, G3E-02, G3E-03, G3E-05, G3E-07) are in the record
with their status.

**Review status.** G7 (2026-12-08), an independent review of the G6 round (the diff
`93cb9b6..7efeaf0` only, not the whole code base): go for
mainnet apart from C-02, once the regenerated `wasm-hashes.txt` (H-1) and the record's G5/G6
section (H-2) were committed (both are). It found G5-A1, G5-A2 and G5-E-01 closed, G5-E-02, E-06
and D-02 partly closed, no new High or Medium, and three Lows: G7-1 (one IPv4 /24 could hold the
indexer's public lane; fix written / tested after the review, `networkOf`), G7-2 (the OD-3 row
above) and G7-3 (about 6 visitors use up the trusted lane the site's server shares; not fixed).

**Not met, or outside this repo:**
- C-02 (owners' gate, OD-5 (i)): no launch with real funds until RivrDEX's admin is a timelocked
  multisig. Today that key can move or take any graduated pool and any kept deposit. The record
  lists the asks in `docs/rivrdex-asks.md` as drafts, not yet approved.
- The record's status columns still read Not fixed for the re-check rows, RCB-02 (Critical)
  included (G3 found it closed; the record moves it after the next review); the G3, G5 and G7
  verdicts are in their own sections. Nobody has reviewed the G7-1 fix.
- Before the public indexer opens (G7, G5): G7-3, a lower per-visitor rate on the trusted lane,
  or a rate-limiting proxy in front of the gateway and the upload proxy (also G5-E-06's remedy).
- Never deployed on mainnet or a public testnet. Not run: the browser flows on a node, the Docker
  images, the G4 and G6 indexer migrations on real Postgres (stand-in database only).
- The owners' actions in the record §4 "Left for the owners": multisig setup and handover
  rehearsal, Turnstile, wVARA monitoring settings, the Classic factory's admin, branch
  protection, staging, the legal review of the terms.

**Evidence.** The record's id tables give each finding's fix commit, test and status: sections 1 and
2 (external audit), "Re-check of 2026-12-04", "G3 review of 2026-12-06" and "G5 review of
2026-12-08", which ends with the G6 gate and the G7 review. Tests:
`contracts/launchpad/launchpad/tests/` (one file per round: `audit_2026_12_03.rs`, `recheck_*.rs`,
`g3_attacks*.rs`, `g5_attacks.rs`), `voucher-server/test/`, and
`frontend/test/g3-terms-vs-contract.test.ts` for the signed terms (`frontend/src/lib/terms.ts`, v6)
against the contract. Deployable bytes: `contracts/launchpad/wasm-hashes.txt`
(`scripts/wasm-hashes.sh --check`). Reproduce: "Fast checks" above (in `contracts/launchpad`,
`cargo test --release` and `TOKENATOR_MAINNET_WASM=1 cargo test --release`, 309 passed each at the
G6 gate) and "Full local run" (`pnpm run deploy:local`, `pnpm smoke` on a 2.1.1 dev node), then
`pnpm -C devnet g5:contest 60 6` on the same node.

## Rules for changing this repo

- Run the fast checks for every part you touch, and add a test that fails without your fix.
- After any change to a contract's public interface: rebuild, copy
  `target/wasm32-gear/release/launchpad.idl` to `contracts/launchpad/idl`, `devnet/idl`,
  `indexer/assets` and `voucher-server/idl` (and `tokenator_vft.idl` to `contracts/launchpad/idl`
  and `devnet/idl`, `classic_factory.idl` to `contracts/launchpad/idl`), regenerate `frontend/src/lib/sails/launchpad.ts`
  (sails-js-cli 0.5.1; keep the class name `LaunchpadService` and the exported types), and run
  `scripts/wasm-hashes.sh`.
- `frontend/src/lib/sails/vft.idl` and `indexer/assets/coin.idl` are the Classic token
  interface. Do not overwrite them with the curve token's.
- A test that needs a wVARA or RivrDEX capability must pass both ways (`TOKENATOR_MAINNET_WASM`
  unset and `=1`). Mainnet wVARA has one admin, minter, burner and pauser (`VftAdmin`), no
  `AccessControl` and no `Test` service; use `Harness::set_wvara_paused` and
  `Harness::force_wvara_balance`.
- Never panic after an `await` in the launchpad: state changes before the await are kept and a
  trap leaves locks set. Return an error instead; `on_trap` hooks only release locks and restore
  what their entry point recorded before its awaits. The code does not follow this everywhere
  yet: `wire::call_tracked` (the wVARA mint and burn) and `wire::send_value` (VARA paid out) trap
  on purpose when their reply deposit fails, so the queued message is discarded with them, and
  the hooks restore the launch (RCA-06), though a sell left stuck this way emits no `TradeStuck`
  until someone calls `Reconcile`; `Launch` panics with `ReplyDepositFailed` and `ReplyWaitFailed` after sending the spawn; and
  the event trap (`emit_or_trap`, which panics with `event`) is reachable after awaits (RCB-08).
  Do not add new cases.
- Keep the launchpad address in environment variables, never in code. Never commit seeds,
  `deployed*.json`, `.env` files or wasm.
- Do not deploy, push to `main` or `staging`, or touch production services without the owners
  asking for it.
