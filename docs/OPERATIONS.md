# Operations

How the team runs the keys, admin changes, monitoring and code review for Tokenator. The rules
here follow the owners' decisions of 2026-12-04 on the 2026-12-03 audit
(`docs/audit-2026-12-03-fixes.md`). Finding ids are in brackets.

Nothing here has been done on mainnet yet. Practise every procedure on a local dev node first
(`AGENTS.md`, "Full local run").

## 1. Keys and who holds them

| Key | Holds | Kind | Notes |
|---|---|---|---|
| Launchpad admin | Every launchpad admin change: fees, gas, limits, treasury, raise, launch policy, launch fee, anti-snipe terms, admin handover; also `SetPausedBuys` | **2-of-3 multisig** (M-22) | Changes wait 24 h in the timelock (H-03). It never reaches user VARA: no withdraw path exists (P2A-06, P2C-17). |
| New Classic factory admin | Gas settings, delisting, admin handover | **2-of-3 multisig**, the only admin (M-12, L1-05) | The token code is fixed by the constructor. Gas and admin changes wait 24 h (`QueueChange`, `ApplyChange`; the nominee then calls `AcceptAdmin`, within 14 days); delisting (`RemoveMeme`) is instant and emits `MemeRemoved` (RCC-14, OD-6). |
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
4. Fund the multisig with a few VARA. Each `asMulti` call pays a deposit and gas from it.
5. Rehearse on a dev node:
   - build a 2-of-3 multisig of three throwaway accounts;
   - send a program message from it: `multisig.asMulti(threshold 2, other signatories, null,
     gear.sendMessage(destination, payload, gasLimit, value, keepAlive), maxWeight)` from the
     first signatory, then the same call from the second;
   - check the message arrived.

**Calling the launchpad from the multisig.** Build the payload with sails-js, without sending it:
`LaunchpadService.functions.AcceptAdmin()` or `.QueueChange(...)`, then read
`tx.extrinsic.method.args` (destination, payload, gas). Calculate the gas from the multisig's
address. Then wrap the `gear.sendMessage` call in `multisig.asMulti` as above. Two signatories
must approve the same call data.

## 3. Deploying the launchpad and handing it to the multisig (M-22, H-03)

`devnet/src/deploy-mainnet.ts` does this. Only run it when the owners ask for a mainnet
deployment.

1. `FINAL_ADMIN=<multisig address>` and `FINAL_ADMIN_SIGNATORIES=<a>,<b>,<c>` are both required.
   The script derives the 2-of-3 multisig of the three signatories and stops if it differs from
   `FINAL_ADMIN`, if a signatory repeats, is the deployer or is a dev account.
2. It also needs `TREASURY`, `RAISE_TARGET_VARA` and `LAUNCH_FEE_VARA`. The launch fee has no
   default: it is a business choice (M-05), capped at 100 VARA by the contract.
3. Optional: `SNIPE_WINDOW_BLOCKS` (default 100, about 5 minutes), `SNIPE_MAX_BUY_BPS` (default
   100, 1 % of the curve per buy during the window) and `CREATOR_MAX_BPS` (default 500, 5 % of the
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
  changes emit `ConfigUpdated` and reach only launches created afterwards; every launch keeps the
  terms it was created with. An admin change nominates the new admin, who must `AcceptAdmin`.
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
  - `Admin(actor_id)`.
- Caps every change must respect:
  - trade fee at most 3 % (300 bps), graduation fee at most 25 % of the raise (M-06);
  - launch fee at most 100 VARA;
  - anti-snipe window at most 1,200 blocks, per-buy cap 0.1 % to 100 %;
  - graduation timeout 600 to 86,400 blocks, 30 minutes to 3 days (P5-13);
  - gas budgets above the measured floors.
- **Not timelocked**:
  - `SetPausedBuys(true|false)`, the emergency switch. It stops buys and first buys only; sells,
    graduation, unwinds and claims keep working.
  - `ClearAdminNomination()`, which only takes power away.

**If the keeper reports a queued change nobody on the team queued**, treat one multisig signer as
compromised:

1. Cancel the change with `CancelChange(id)`; two other signers must sign.
2. Move the admin role to a new multisig with fresh keys through the timelock, and announce it.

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
   (`NEXT_PUBLIC_CLASSIC_LEGACY_FACTORIES`). Creators of old and new Classic tokens keep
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
and not production hosts or programs. Production sets `NEXT_PUBLIC_DEPLOY_ENV=production`. See
`docs/staging.md`.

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
