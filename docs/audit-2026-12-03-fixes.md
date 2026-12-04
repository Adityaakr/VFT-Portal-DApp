# Audit 2026-12-03: fixes and open decisions

The external audit of Tokenator Curve Launch v2 (report `Tokenator-Curve-Launch-v2-Audit-2026-12-03.pdf`, evidence zip of the same name) reviewed commit `d00963e`. This file lists every finding id in that report, what the auditor recommended, and what this branch did about it.

- Branch: `audit-fixes-2026-12-03`, pushed to `github.com/shashwatweb3/VFT-Portal-DApp`. Base `d00963e`; head `14e34ec` when this file was written.
- Nothing was deployed and no transaction was sent to any network. The full local-node run in AGENTS.md was not done (see "Not run").
- Each fix is its own commit referencing the finding ids. Contract fixes have a gtest or unit test that fails on the code before the fix, unless the row says otherwise.

## How to read the tables

- **Location** is the auditor's, at `d00963e`; line numbers have moved since.
- **Status**: `fixed`; `partly fixed` (the open part is in "Needs decision"); `needs-decision` (no code change; the reason is given and the owners must decide); `not applicable` (refuted, a correction, or no defect); `same as X` (the auditor filed it again under another id; the status of X in brackets).
- Contract tests are under `contracts/launchpad/launchpad/`; the new ones are in `tests/audit_2026_12_03.rs`. Service tests are under each package.

## Summary

- 179 finding ids in the report: 32 in the register (Critical, High, Medium) and 147 in the phase and verification reports. 62 of these are the same issue filed under a second id.
- Register: 20 fixed, 9 partly fixed, 3 needs decision.
- All distinct findings: 75 fixed, 14 partly fixed, 21 needs decision, 7 not applicable.

## 1. Register: Critical, High and Medium

| ID | Severity | Location (at d00963e) | Auditor recommendation | Resolution | Commits | Regression test |
|---|---|---|---|---|---|---|
| C-01 | Critical | `contracts/launchpad/launchpad/app/src/service.rs:1633-1644`, `state.rs:352-355` | Drop the "donated wVARA" recovery at Settle; never spend wVARA another launch owns; check the shared balance before a deposit. | **fixed**. Settle no longer burns a "surplus"; AddLiquidity refuses when the held wVARA is below the books plus this pool (`WvaraShortfall`); every wVARA step runs under one program-wide wVARA lock with bookings made when sent. | 849b08f, ff648b4 | `tests/audit_2026_12_03.rs`: `c01_settles_in_one_block_never_spend_another_launchs_wvara`, `c01_add_liquidity_refuses_a_wvara_shortfall` |
| C-02 | Critical (third-party privileged key) | vendor `pair/app/src/services/pair/mod.rs:261-266, 341-347`, `funcs.rs:288-357, 707-767`; `factory/app/src/li… | RivrDEX admin on a timelocked multisig; pin the pair chosen at FindOrCreatePair and refuse a changed one; disclose the admin's powers. | **partly fixed**. Launchpad side: a changed factory registration is followed only to a pair of wVARA and this token (`PairChanged`/`PairMismatch`), and nothing is approved to anything else. UI and terms disclose the RivrDEX admin's powers. Not fixable here: the RivrDEX admin key can still call `MigrateAllLiquidity`, `SetLock`+`RecoverPaused` or `AddPair`; a program cannot read another program's code id on Gear, so the pair code cannot be pinned on chain. | 3a68465, 480f385 | `tests/audit_2026_12_03.rs`: `c02_a_pair_swapped_by_the_factory_admin_gets_nothing`; frontend `test/disclosures.test.ts` |
| C-03 | Critical (launchpad admin key) | `service.rs:1230-1249` (`set_addresses`, `set_vft_code_id`), `state.rs:345-355`, `service.rs:1638-1644, 1671-… | Make wVARA, the factory, the LP burn address and the token code constructor-only (or timelocked); book unwraps by the value received; announce every admin change. | **fixed**. The four dependencies have no setter; `set_treasury` is the only address setter and applies to new launches. Unwrap/Recover are booked from `msg::value()` of the reply. Every setter, nomination and acceptance emits an event; `Launched` carries the frozen addresses and code id. The mainnet deploy script does not finish until `FINAL_ADMIN` has accepted. | e5ab6bc, c11f4cf, 5b3d617 | `tests/audit_2026_12_03.rs`: `c03_dependencies_are_immutable_and_changes_are_announced`; unit `state::tests::c03_unwrap_is_booked_only_for_the_value_received`; indexer `test/hardening.test.mjs` |
| H-01 | High | `service.rs:883-907, 960-969, 993-1002, 1529-1545`; `voucher-server/src/keeper.ts:42-75, 240-275` | Require the step's gas before taking the lock; do not stamp `failed_since` for a failure the caller caused; keeper tips, no backoff on contention. | **fixed**. A Graduate that cannot send its calls (`Send`) or lost its lock (`LockLost`) restores the state and stamps nothing; `failed_since` is the first real failure (`get_or_insert`); locks belong to the message that took them. Keeper: bounded per-block passes, no backoff when blocked, rising tip, ALERT on the first foreign failure. Residual: someone paying gas every block can delay a graduation for as long as they pay (no longer fail or unwind it). | 92d0057, c69968c, 7f707fa | `tests/audit_2026_12_03.rs`: `h01_starved_graduate_never_fails_the_launch`, `h01_starved_deposit_does_not_turn_the_next_attempt_into_a_failure`; voucher-server `test/keeper.test.ts` |
| H-02 | High | `service.rs:1534-1546, 1553-1572, 1681-1684`; vendor `pair/…/funcs.rs:89-98`, `token_operations.rs:74-77`, `m… | An exit that does not depend on RivrDEX or on message timing: an explicit Stuck state after a deposit that took the pool without minting LP. | **fixed**. A pair that kept the pool's wVARA without minting LP (after the pair's settle window) parks the launch in `LaunchState::Stuck`; it blocks no other launch and is unwindable after the timeout, holders redeem pro-rata from what is left. Keeper, indexer (`POOL_STUCK`) and UI follow the new state. The wVARA the pair kept is written off (see needs-decision). | ff648b4, f3d7d0f, 7f707fa, 0a662c3, d1779d8 | `tests/audit_2026_12_03.rs`: `h02_a_pair_that_keeps_the_pool_blocks_nobody` (stall scan over the whole deposit window); unit `state::tests::h02_a_reverted_burn_is_restored_on_the_books`; indexer `test/launchpad.handler.test.mjs`; frontend `test/launch-states.test.ts` |
| H-03 | High (launchpad admin key) | `service.rs:1237-1242, 345-355` | Lower bounds for every gas field; admin changes behind a timelock. | **partly fixed**. Every gas field has a measured floor (`MIN_*` in `service.rs`, reply deposit 10 Ggas) and the total is bounded above, so no in-bounds value stops trades. No timelock was added (needs-decision). | cbed2e7 | `tests/audit_2026_12_03.rs`: `h03_gas_budgets_have_floors_and_the_floors_work` |
| H-04 | High (external dependency) | — (third party); launchpad `service.rs:1437-1446, 1671-1687` | A written decision to depend on the bridge token, disclosure to users, monitoring of pause and admin roles. | **partly fixed**. Disclosed in the UI and terms (`WVARA_RISK`). The keeper polls `VftAdmin.IsPaused`, raises an ALERT, reports it in `/health` and holds graduations and unwinds while paused. The dependency itself is a product decision. | 480f385, 5180f97 | frontend `test/disclosures.test.ts`; voucher-server `test/wvara.test.ts` |
| M-01 (P2B-04) | Medium | `service.rs:883-907, 929, 1003-1012`; `state.rs:196-200` | Locks owned by the message that took them; a late continuation must not release someone else's lock. | **fixed**. `Launch.lock_owner` holds the message id; release and continuation checks compare it (`owns_lock`). | 92d0057 | `tests/audit_2026_12_03.rs`: `m01_a_late_continuation_cannot_release_someone_elses_lock` |
| M-02 (P2B-09, P2A-03, P2C-10) | Medium | `state.rs:269`; `service.rs:1522-1534, 1681-1684` | Per-launch wVARA custody, or a program-wide lock and a custody check before a deposit. | **fixed**. One wVARA for all launches (constructor-only), one program-wide wVARA lock for WrapVara/AddLiquidity/Unwind, bookings when sent, shortfall check before the deposit. | 849b08f, e5ab6bc, ff648b4 | `tests/audit_2026_12_03.rs`: `c01_*`, `h02_*` |
| M-03 (P2C-01, P2A-07, P2B-06) | Medium | `service.rs:300-301, 347`; `state.rs:323-334` | Raise the reply-deposit floor above what `handle_reply` needs. | **fixed**. `MIN_REPLY_DEPOSIT` is 10 Ggas (measured need about 2 Ggas, more at large tables). | cbed2e7 | `tests/audit_2026_12_03.rs`: `h03_gas_budgets_have_floors_and_the_floors_work` |
| M-04 (V2-02) | Medium | `state.rs:315-319`; `service.rs:429-439` | Never grow `pending_payouts` inside `handle_reply`. | **fixed**. The message that sends a payout creates its key first; a bounce only adds to it. | bc2c64c | unit `state::tests::m04_a_bounced_payout_never_grows_the_payout_table_in_handle_reply` |
| M-05 (P2C-04, P5-07) | Medium | `service.rs:293, 503-518, 527-532` | Make spam launches cost something or need a human check. | **partly fixed**. Sliding daily window (P2C-14), reserve floor covers each spawn (M-08), tighter voucher caps. A launch is still free apart from gas; the team accepts quota exhaustion (needs-decision: human check or a fee). | 9f721df, 304c970, ead3762 | `tests/audit_2026_12_03.rs`: `p2c14_the_daily_quota_is_a_sliding_window` |
| M-06 (P2C-05) | Medium | `service.rs:333, 1251-1260`; `frontend/…/create-token/confirm.tsx:99` | Cap the fees; protect the first buy with a real minimum; consider a delay on fee increases. | **partly fixed**. Trade fee capped at 3 %, graduation fee at 25 % of the raise; the create flow quotes the first buy and sends a slippage-bounded `first_buy_min_tokens_out` and refuses to sign if the terms changed. No delay on fee increases (needs-decision). | dcabf3b, 1a4ad1b | `tests/audit_2026_12_03.rs`: `m06_fee_terms_are_capped`; frontend `test/curve-math.test.ts`, `test/signing-flow.test.ts` |
| M-07 (P2C-07, P5-08) | Medium | `service.rs:249-252, 469-481` | Unique symbols, a stricter name key, a scheme rule for the image. | **fixed**. Names and symbols are plain ASCII and unique up to look-alikes (skeleton key, filler words); brand names are reserved; links need an https host, images an https host or an `ipfs://` CID. The frontend applies the same rules before signing. | c5a4b21, 8718ab0 | `tests/audit_2026_12_03.rs`: `m07_look_alikes_reused_symbols_and_reserved_names_are_refused`; frontend `test/launch-rules.test.ts` |
| M-08 (P2C-08, P2A-02) | Medium | `service.rs:527-532, 1460-1465` | A reserve floor that covers a spawn; charge the pair fee to the launch. | **fixed**. `min_free_balance` must be at least the existential deposit; the pair fee leaves the launch's escrow when paid and is returned if the call fails. | 304c970, dc08cbe | `tests/audit_2026_12_03.rs`: `m08_the_reserve_floor_covers_a_spawn`, `p2a02_the_pair_fee_never_comes_out_of_the_reserve` |
| M-09 (P5-02) | Medium | `service.rs:203-225, 519-542` | Decide on creator and wallet caps or vesting. | **needs-decision**. Economic design; no code change. | — | — |
| M-10 (P5-03, P5-13) | Medium | `service.rs:743, 1018-1022` | Unwind pro-rata and without a fee instead of reopening the curve. | **fixed**. After an unwind every holder redeems `escrow * amount / sold`, fee-free, whatever the order. | dc08cbe | `tests/audit_2026_12_03.rs`: `m10_unwind_redemption_is_pro_rata_whatever_the_order` |
| M-11 (P3-05, P4C-03, P5-06) | Medium | `frontend/…/curve/curve-token-view.tsx:421-423`, trade panel, terms | Correct the UI and terms: liquidity is not unpullable, the admin is not powerless, the graduation fee is a share of the raise. | **fixed**. One source for the copy (`frontend/src/lib/curve/disclosures.ts`); fee shown as a share of the raise from config and from each launch's frozen terms. | 480f385, 4877dd4 | frontend `test/disclosures.test.ts` |
| M-12 (P3-07) | Medium | `contracts/fungible-token` | Disclose the Classic creator's live mint, burn-any and admin powers. | **partly fixed**. The Classic token page reads and shows the creator's live powers. The Classic contracts are live and unchanged (needs-decision). | 873f893 | frontend `test/classic-powers.test.ts` |
| M-13 (L0-01) | Medium | `.gitignore:11`, `wasm-hashes.txt` | Commit `Cargo.lock`, build `--locked`, pin binaryen, make a missing `wasm-opt` an error, regenerate hashes in CI. | **partly fixed**. Lockfile committed (its sha256 matches the auditor's generated lockfile), `--locked`, binaryen 132 required by version, a missing or failing `wasm-opt` is an error, the lockfile hash is recorded. `wasm-hashes.sh --check` reproduces the hashes. No CI exists in this repo to run it on a clean runner (needs-decision). | 830b7c7 | `scripts/wasm-hashes.sh --check` |
| M-14 (L0-02, L1-01) | Medium | `scripts/build-vendor-wasm.sh`, tests | Test against the binaries read from mainnet (RivrDEX factory and pair, wVARA), not stand-ins. | **needs-decision**. Not done here. The auditor's mainnet-binary gtests (`audit_mythos_lead_mainnet_code.rs`) need the mainnet wasm fetched read-only; that is a decision for the owners. | — | — |
| M-15 (L1-02) | Medium | `Cargo.toml` (gstd 1.10) | Build and test on the runtime mainnet runs (Gear 2.1.1, spec 20101). | **needs-decision**. Contracts still use gstd/gtest 1.10. The auditor ran deploy and smoke on a 2.1.1 dev node (SMOKE OK). A toolchain upgrade is out of scope. | — | — |
| M-16 (L0-03, P4C-01) | Medium | `frontend/package.json:38`, `pinata-proxy/package.json:24-28` | Upgrade Next.js and sharp; replace NestJS 8; patch flagged packages. | **partly fixed**. frontend: next 16.5.0, sharp 0.35.6, `pnpm audit --prod` clean. pinata-proxy: NestJS 11, `@pinata/sdk` replaced, `npm audit --omit=dev` 0. indexer: 21 advisories down to 14 (0 critical); the rest sit under Apollo Server 3 in `@subsquid/graphql-server` (needs-decision). frontend dev: 2 moderate (minimatch under typescript-eslint). | 494c5cb, c6a8725, 9918ae2, 0ab1a1f, 9c6a56a, 60679d3 | frontend `test/dependencies.test.ts`; indexer `test/dependencies.test.mjs`; pinata-proxy `src/dependencies.spec.ts`; `pnpm audit --prod`, `npm audit --omit=dev` |
| M-17 (P4C-02, L1-07) | Medium | `frontend/next.config.mjs` | Enforce the CSP. | **fixed**. Nonce-based CSP enforced on every page from `src/proxy.ts`, built from build-time env. | a402600, bad4249 | frontend `test/csp.test.ts` |
| M-18 (P4A-13) | Medium | `voucher-server/src/main.ts` (`/health`) | CORS on `/health`. | **fixed**. Every JSON reply carries `Vary: Origin` and ACAO for allowed origins; OPTIONS 204. | b49c31b | voucher-server `test/http.test.ts` |
| M-19 (P4A-01, P4A-07) | Medium | `voucher-server/src/auth.ts`, `main.ts` | Limits before signature checks and the replay store; replay store must not fail closed; separate keeper process. | **fixed**. Checks in cost order, replay store bounded per window, `MODE=api\|keeper\|both`. | 29fedef, 03ef7e2 | voucher-server `test/http.test.ts`, `test/unit.test.ts` |
| M-20 (P4A-02) | Medium | `voucher-server/src/main.ts` | Scope vouchers to `Launch`, short and small, revoke when used. | **partly fixed**. Shorter, smaller vouchers, /56 IPv6 buckets, tighter caps, used vouchers revoked first at expiry. Gear scopes vouchers to programs only and refuses early revocation (`IrrevocableYet`), so a voucher can pay any launchpad call for its 100 blocks. Human check: needs-decision. | ead3762 | voucher-server `test/issuer.test.ts`, `test/unit.test.ts` |
| M-21 (P4A-08) | Medium | `voucher-server/src/keeper.ts` | Keeper scan must not grow with launches; no head-of-line blocking; no nonce reuse. | **fixed**. Bounded per-block passes, non-blocking sends, pool-aware nonces. | c69968c | voucher-server `test/keeper.test.ts` |
| M-22 (P4A-11) | Medium | `devnet/src/deploy-mainnet.ts` | Deployer hot key must not stay admin; verify wasm hashes and the wired dependencies. | **fixed**. `FINAL_ADMIN` required, wasm and genesis checked, wVARA and factory pre-flighted read-only, typed confirmation, program id printed first, exit 2 until `FINAL_ADMIN` accepted. Never run against any network. | c11f4cf | devnet `mainnet-checks.ts` helper checks (manual, 17/17) |
| M-23 (P4B-01) | Medium | `indexer/src` (`TransferredToUsers`) | Index every `TransferredToUsers` recipient. | **fixed**. No 500 cap; recipients processed in chunks. | dbbd67d | indexer `test/hardening.test.mjs`, `test/config.test.mjs` |
| M-24 (P4B-08) | Medium | `indexer/package.json` (`serve:prod`) | Byte weights, alias and cost caps, rate limits on the GraphQL API. | **fixed**. `@byteWeight`, alias/depth/field caps, gateway with per-client rate and concurrency limits and byte caps. | b1f8a5d, 1bc2b50 | indexer `test/graphql-limits.test.mjs`, `test/gateway.test.mjs` |
| M-25 (P4B-11) | Medium | `pinata-proxy/src/upload-limits.ts` | The daily upload cap must not be a global off switch. | **fixed**. Soft cap degrades to a per-client share; hard ceiling 10x; Turnstile required in production. | 2695dda, 318fd58 | pinata-proxy `src/upload-limits.spec.ts`, `src/file.controller.spec.ts` |

## 2. Phase and verification findings

| ID | Severity | Location (at d00963e) | Auditor recommendation | Resolution | Commits | Regression test |
|---|---|---|---|---|---|---|
| L0-01 | Medium | `.gitignore:11`, `contracts/launchpad/wasm-hashes.txt`, `contracts/launchpad/scripts/wasm-hashes.sh` | See M-13. | **same as M-13** (partly fixed) | — | — |
| L0-02 | Medium | `contracts/launchpad/scripts/build-vendor-wasm.sh:21-22` | Pin vara-amm's awesome-sails dependency upstream instead of patching it with sed. | **needs-decision**. The vendor build still pins awesome-sails with a `sed` edit of vara-amm's manifest; a clean upstream fix belongs to vara-amm. | — | — |
| L0-03 | Medium | `frontend/package.json:38`, `pinata-proxy/package.json:24-28`, `indexer/package.json:19` | See M-16. | **same as M-16** (partly fixed) | — | — |
| L0-04 | Low | `contracts/launchpad/scripts/build-vendor-wasm.sh:8` | Pin awesome-sails by its full hash. | **fixed**. `AWESOME_SAILS_REV=1ec79913e969b75d016c63c4d78d8eb913eb13b9` (the commit the short hash resolved to). | fdce23b | not re-run (the script clones from GitHub) |
| L0-05 | Info | `.DS_Store`, `contracts/.DS_Store`, `contracts/fungible-token/.DS_Store`, `contracts/meme-factory/.DS_Store` | Remove committed `.DS_Store` files. | **fixed**. Untracked and ignored. | 9394806 | — |
| L0-06 | Info | `git log bb6d178..HEAD` | Signed, reviewed commits for code that holds funds. | **needs-decision**. History cannot change here; signing and review are a process decision. | — | — |
| L0-07 | Info | `AGENTS.md` (removed from the working tree, kept as `evidence/ai-instructions-from-archive/AGENTS.md.txt`) li… | Do not ship instructions that tell reviewers what not to report. | **needs-decision**. AGENTS.md is the owners' instructions file, so only its factual errors were corrected here (branch name, audit status, test counts, commands, the accepted risk that H-01 changed). The "do not report them as new" wording stays until the owners decide. | dc8cc8f | — |
| L1-01 | Medium | `contracts/launchpad/scripts/build-vendor-wasm.sh`, `contracts/launchpad/tests-wasm/README.md`, `devnet/src/d… | See M-14. | **same as M-14** (needs-decision) | — | — |
| L1-02 | Medium | `contracts/launchpad/Cargo.toml:14-19`, `AGENTS.md` ("Needs the gear node binary 1.10.x") | See M-15. | **same as M-15** (needs-decision) | — | — |
| L1-03 | High (trust) | — (third party) | See C-02. | **same as C-02** (partly fixed). Third-party key (RivrDEX factory admin is a single hot key on mainnet). | — | — |
| L1-04 | High (trust) | — (third party) | See H-04. | **same as H-04** (partly fixed). Third-party roles (bridge admin, pauser, minter, burner). | — | — |
| L1-05 | Low | `frontend/src/lib/consts.ts:24`, `contracts/meme-factory` | Move the live Classic factory admin to a multisig. | **needs-decision**. Operations on a live contract; nothing in this repo changes it. | — | — |
| L1-06 | Low | `docs/staging.md`, live `stg.tokenator.club` | Point staging at a non-production backend. | **needs-decision**. Hosting configuration, outside the repo. | — | — |
| L1-07 | Low | live `tokenator.club` | See M-17. | **same as M-17** (fixed) | — | — |
| P2A-01 | Low | `service.rs:443-450, 1043, 1072, 1105`; `state.rs:265` | Make sub-ED amounts claimable or sweepable. | **needs-decision**. Sub-ED proceeds are still parked per (launch, account). Options: pay them once the account holds the ED, or sweep them to the treasury after a full exit. Unchanged pending a decision. | — | — |
| P2A-02 | Low | `service.rs:1460-1465, 1658-1665, 1212-1214` | See M-08. | **same as M-08** (fixed) | — | — |
| P2A-03 | Medium | `state.rs:269`; `service.rs:662, 1681-1684, 1638-1640` | See M-02. | **same as M-02** (fixed). One wVARA for all launches now (constructor-only), so the two-wVARA case cannot arise. | — | — |
| P2A-04 | Low | `service.rs:1336-1339, 429-439` | Park sub-ED refunds like sub-ED sell proceeds. | **fixed**. Refunds and reverted-buy repayments below the ED are parked as a pending payout. | 9f721df | `tests/audit_poc.rs`: `poc_resdisc_001_sub_ed_refund_is_not_lost` |
| P2A-05 | Info | `service.rs:1123-1161` | Quotes must follow the entry points' state and pause checks. | **fixed**. `quote_buy` quotes nothing while buys are paused, outside Trading or below the minimum trade; `quote_sell` nothing outside Trading/Aborted. | 9f721df | `tests/audit_2026_12_03.rs`: `p2a05_quotes_follow_the_entry_points` |
| P2A-06 | Info | `service.rs:1320-1322`; all exports | A way to recover over-funding and leftovers; refuse value on views. | **needs-decision**. The reserve still only goes in. A withdraw entry point gives the admin a path to VARA, which the design avoids; decision needed. | — | — |
| P2A-07 | Medium | `service.rs:301, 347, 876-878, 1441-1443, 1635-1637, 1672-1674`; `state.rs:276, 323-334` | See M-03. | **same as M-03** (fixed) | — | — |
| P2A-08 | Info | `service.rs:327-368`; `curve.rs:24-44` | Bound raise target and pair fee. | **fixed**. Raise target at least 100 VARA, pair fee above zero; fees capped (M-06). | 9f721df, dcabf3b | `tests/audit_2026_12_03.rs`: `p2a08_p2c16_config_and_admin_edges` |
| P2A-09 | Info | `curve.rs:47-52, 55-67, 95-105, 108-116` | Rounding notes (planck-scale). | **needs-decision**. No change: every rounding is at most a planck per trade and favours the program except the floored fee. Recorded as accepted. | — | — |
| P2A-10 | Info | `service.rs:752-787, 1018-1022` | Rounding surplus has no owner; unwound holders pay the fee. | **partly fixed**. Unwound holders now redeem fee-free and pro-rata (M-10). The planck-scale surplus after every holder exits stays booked: needs-decision (accept or sweep). | dc08cbe | `tests/audit_2026_12_03.rs`: `m10_*` |
| P2A-11 | Info | `service.rs:227-231, 793, 846, 1341, 1362-1368` | Commit, revert and stuck-marking should check the trade's sequence number. | **fixed**. `mark_stuck` acts only on its own trade; a continuation whose trade was already settled by `reconcile` changes nothing. | 6bd85c1 | unit `service::tests::p2a11_a_stale_trade_never_touches_a_newer_one` |
| P2A-12 | Info | `state.rs:263-265`; `service.rs:289-293` | Bound or account for `pending_payouts` and `last_launch_by_creator`. | **needs-decision**. Not measured or bounded; both grow by one entry per account at most. Recorded with P2A-01. | — | — |
| P2B-01 | Critical | `contracts/launchpad/launchpad/app/src/service.rs:1633-1644`, `state.rs:352-355` | See C-01. | **same as C-01** (fixed) | — | — |
| P2B-02 | — | vendor `funcs.rs:58-60, 913-952` | (Hypothesis refuted by the auditor.) | **not applicable**. Refuted in the audit. | — | — |
| P2B-03 | High | `service.rs:1534-1546` (esp. 1539-1543), `1553-1572` (esp. 1566-1571), `1681-1684`; vendor `pair/app/src/serv… | See H-02. | **same as H-02** (fixed) | — | — |
| P2B-03b | Medium | vendor files as above | A third party must not be able to brick the pair before graduation. | **partly fixed**. The pair being left `Busy` is a RivrDEX bug (needs-decision with RivrDEX). The launchpad side is safe: the deposit fails, the unwind clock starts and holders redeem after the timeout. | ff648b4, b5bff5b | `tests/audit_2026_12_03.rs`: `p2b03b_a_pair_left_busy_before_graduation_ends_unwindable` (guards the fallback; passes on the old code too) |
| P2B-04 | Medium (impact: permanent freeze) | `service.rs:372-376, 883-885, 903-907, 929, 1003-1012, 1018-1022`, `state.rs:196-200, 235-237`, `wire.rs:83` | See M-01. | **same as M-01** (fixed) | — | — |
| P2B-06 | Medium | `service.rs:300-301, 347`; `lib.rs:44-51`; `state.rs:323-357`; `service.rs:876-878, 1635-1637, 1672-1674` | See M-03. | **same as M-03** (fixed) | — | — |
| P2B-09 | Medium | `service.rs:1681-1684`, `state.rs:268-269, 336-357`, `service.rs:1522-1534` | See M-02. | **same as M-02** (fixed) | — | — |
| P2B-10 | Low/Medium | `service.rs:997-1002`; `voucher-server/src/keeper.ts:42-75, 240-275` | Keeper must not give a griefer a cheap schedule. | **fixed**. Keeper part of H-01: no backoff when blocked, rising tip, retry in consecutive blocks. | c69968c | voucher-server `test/keeper.test.ts` |
| P2B-11 | Info | `service.rs:1587-1600` | Record the LP burn even when its reply was lost. | **fixed**. A retry that finds no LP reads the dead address's LP balance (minus the pair's minimum liquidity) into `lp_burned`. | 9f721df | `tests/audit_2026_12_03.rs`: `p2b11_a_lost_burn_reply_still_records_the_burned_lp` |
| P2B-12 | Info | `state.rs:345-355` | Book a burn by the value its reply carried. | **fixed**. Unwrap/Recover booked from `msg::value()` (C-03). | e5ab6bc | unit `state::tests::c03_unwrap_is_booked_only_for_the_value_received` |
| P2B-13 | Info | `service.rs:1464-1471, 1658` | Charge the pair fee to whoever paid it. | **fixed**. The pair fee leaves the launch's escrow when paid and is restored on `Send`/`Reply` failure; Settle no longer charges it. | dc08cbe | `tests/audit_2026_12_03.rs`: `p2a02_the_pair_fee_never_comes_out_of_the_reserve` |
| P2C-01 | High | `service.rs:300-301,347`; `state.rs:323-334,359-361`; `service.rs:876-878,1441-1443,1635-1637,1672-1674` | See M-03. | **same as M-03** (fixed) | — | — |
| P2C-02 | High | `service.rs:1230-1249`, `340-344`, `662` | See C-03. | **same as C-03** (fixed) | — | — |
| P2C-03 | High | `service.rs:1237-1242`, `345-355` | See H-03. | **same as H-03** (partly fixed) | — | — |
| P2C-04 | High (availability) | `service.rs:293,503-518,527-532`; `devnet/src/deploy-mainnet.ts:73-77` | See M-05. | **same as M-05** (partly fixed) | — | — |
| P2C-05 | Medium | `service.rs:333,1251-1260,1223-1228`; `frontend/src/components/sections/tokens/create-token/confirm.tsx:99` | See M-06. | **same as M-06** (partly fixed) | — | — |
| P2C-06 | Medium | `service.rs:993-1002,960-969` | A starved Graduate must not stamp `failed_since` on a Ready launch. | **fixed**. Caller-side failures stamp nothing (H-01); a launch in Ready is never unwound by time. | 92d0057 | `tests/audit_2026_12_03.rs`: `h01_starved_graduate_never_fails_the_launch` |
| P2C-07 | Medium | `service.rs:249-252,469-481` | See M-07. | **same as M-07** (fixed) | — | — |
| P2C-08 | Medium | `service.rs:527-532,1460-1465,327-368` | See M-08. | **same as M-08** (fixed) | — | — |
| P2C-09 | Low | `service.rs:668-669` (after the await at `605`), `543` | Grow the launch tables before the spawn await. | **fixed**. `launches` and `launch_order` reserve their slot before the await, so the rehash is paid by a message that still has its gas. | d818f64 | `tests/audit_2026_12_03.rs`: `p2c09_a_launch_never_starves_after_its_spawn_at_a_table_boundary` |
| P2C-10 | Low | `state.rs:269`; `service.rs:1681-1684`, `1231-1235` | See M-02. | **same as M-02** (fixed) | — | — |
| P2C-11 | Low | `service.rs:482-494` | Scheme rule for the image; real https links. | **fixed**. Image: https host or `ipfs://` CID; links: https with a real host, no markup characters. | c5a4b21 | `tests/audit_2026_12_03.rs`: `p2c11_12_links_and_descriptions_are_plain` |
| P2C-12 | Low | `service.rs:495-499` | Refuse invisible characters; allow line breaks. | **fixed**. Descriptions refuse control, format and invisible ranges and more than two stacked combining marks; `\n` allowed, at most 20 lines. | c5a4b21 | `tests/audit_2026_12_03.rs`: `p2c11_12_links_and_descriptions_are_plain` |
| P2C-13 | Low | `service.rs:16-106,1223-1322` | Events for every admin change; a `paused_buys` query; frozen addresses in `Launched`. | **fixed**. Every setter emits `ConfigUpdated`, nominations and acceptance emit events, `paused_buys` query, `Launched` carries the frozen terms. | e5ab6bc | `tests/audit_2026_12_03.rs`: `c03_dependencies_are_immutable_and_changes_are_announced` |
| P2C-14 | Low | `service.rs:506-518` | A sliding daily window. | **fixed**. The quota counts launches in the last `DAY_BLOCKS` blocks; a failed spawn gives its slot back. The per-source cooldown is unchanged (it is no obstacle to fresh wallets; accepted with M-05). | 9f721df | `tests/audit_2026_12_03.rs`: `p2c14_the_daily_quota_is_a_sliding_window` |
| P2C-15 | Low | `wire.rs:41-43`; `service.rs:889-894` | A way out of a failure after the deposit; drop the always-true `is_retryable`. | **fixed**. `Stuck` plus unwind is the way out (H-02); the dead `is_retryable` is gone. | ff648b4, 4aadcfc | `tests/audit_2026_12_03.rs`: `h02_*` |
| P2C-16 | Info | `service.rs:1293-1309`; `devnet/src/deploy-mainnet.ts:55,86-89` | Refuse a zero nominee; let a nomination be cleared; make the final admin mandatory. | **fixed**. Zero nominee refused (`ZeroAddress`); nominating the current admin clears the nomination; the mainnet deploy requires `FINAL_ADMIN`. | 9f721df, c11f4cf | `tests/audit_2026_12_03.rs`: `p2a08_p2c16_config_and_admin_edges` |
| P2C-17 | Info | `service.rs:1319-1322,1076` | Reserve withdrawal; setters for pair fee and supplies; treasury rotation for live launches. | **needs-decision**. Unchanged by design: no admin path to VARA, frozen per-launch terms. Decision needed (with P2A-06). | — | — |
| P2C-18 | Info | see catalogue | See L0-07. | **same as L0-07** (needs-decision) | — | — |
| P2C-19 | Info | see "Mismatches" | Make the docs and comments match the code. | **fixed**. Code comments corrected; `docs/audit`, `docs/plans`, `docs/staging.md` and `AGENTS.md` corrected; historical audit records carry a superseded note. | 4aadcfc, 14e34ec, dc8cc8f | — |
| P2C-20 | — | `service.rs:569-578` | (Could not be produced by the auditor.) | **not applicable**. No finding. | — | — |
| P3-01 | High (Critical impact; needs the RivrDEX admin key — on mainnet a single signing account) | `vendor/vara-amm/contracts/pair/app/src/services/pair/mod.rs:261-266`, `funcs.rs:288-357` | See C-02. | **same as C-02** (partly fixed). `MigrateAllLiquidity` (RivrDEX pair admin). | — | — |
| P3-02 | High (same key) | `pair/mod.rs:341-347`, `funcs.rs:707-767` | See C-02. | **same as C-02** (partly fixed). `SetLock(Paused)` + `RecoverPaused` (RivrDEX pair admin). | — | — |
| P3-03 | High (factory admin, same key) | `vendor/vara-amm/contracts/factory/app/src/lib.rs:148-163`; `contracts/launchpad/launchpad/app/src/service.rs… | See C-02. | **same as C-02** (partly fixed). `Factory.AddPair` re-pointing: launchpad side fixed in 3a68465. | — | — |
| P3-04 | Medium | `state.rs:92-108`, `state.rs:231-233`, `service.rs:1587-1609`; `pair/app/src/services/lp_token/mod.rs:246-254` | Graduation must not depend on the LP token staying unpaused. | **needs-decision**. If the RivrDEX admin pauses the LP token after the deposit, BurnLp fails and transfers stay locked. Finishing graduation without the burn changes the "LP at the dead address" guarantee; the same key can already take the pool (C-02). Decision needed. | — | — |
| P3-05 | Medium | `frontend/src/components/sections/tokens/curve/curve-token-view.tsx:421-422` (the explicit claim); `curve/gra… | See M-11. | **same as M-11** (fixed) | — | — |
| P3-06 | Medium | `service.rs:1230-1235`, `service.rs:340-344`, `service.rs:1594`, `service.rs:1649` | `lp_dead` must not be admin-settable. | **fixed**. Constructor-only (C-03). | e5ab6bc | `tests/audit_2026_12_03.rs`: `c03_dependencies_are_immutable_and_changes_are_announced` |
| P3-07 | Medium (live product) | `contracts/fungible-token/app/src/services/extended_vft/mod.rs:71-73,110-142,183-201` | See M-12. | **same as M-12** (partly fixed) | — | — |
| P3-08 | Medium | `service.rs:1437-1446`, `service.rs:1671-1687` | See H-04. | **same as H-04** (partly fixed). A wVARA pause blocks listing and unwind; the keeper holds and alerts. | — | — |
| P3-09 | Low | `contracts/launchpad/scripts/build-vendor-wasm.sh:26,30`, `tests/common/mod.rs:206-220`, `devnet/idl/wvara.id… | See M-14. | **same as M-14** (needs-decision). The test wVARA is the awesome-sails test app (it has an unauthenticated `Test.Set`). | — | — |
| P3-10 | Low | `contracts/launchpad/vft/app/src/lib.rs:236-269`; `contracts/fungible-token/app/src/services/extended_vft/fun… | `TransferToUsers` must not destroy the sender's own share. | **partly fixed**. Curve token fixed: the sender is debited before recipients are credited. The live Classic token (`contracts/fungible-token`) has the same bug and is unchanged (needs-decision: deployed tokens cannot be patched). | fb2b0b5 | `tests/audit_2026_12_03.rs`: `p3_10_transfer_to_users_keeps_the_senders_own_share` |
| P3-11 | Low | `contracts/meme-factory/app/src/service.rs:149-203` | Classic factory: refund attached value on error; stricter name uniqueness. | **needs-decision**. Live Classic factory, unchanged here. | — | — |
| P3-12 | Info | `vft/app/src/lib.rs:137-139,384-406` | (Info) Approved spenders can push tokens into the launchpad while locked. | **needs-decision**. Standard allowance semantics; tokens cannot be taken. Recorded as accepted. | — | — |
| P3-13 | Info | `vft/app/src/lib.rs:354-371` | (Info) Allowances given while locked become spendable at graduation; worth a UI note. | **needs-decision**. No UI note added yet. | — | — |
| P3-14 | Info | `vft/app/src/lib.rs:77-105,303-341` | (Info) No events for the initial mint or role changes in the curve token. | **needs-decision**. The indexer rebuilds curve balances from launchpad and transfer events; adding token events changes the token interface. Recorded. | — | — |
| P3-15 | Info | `docs/audit/threat-model.md:39`, `docs/audit/invariants.md:16` | Docs describe a removed `AlignPrice` step and cite missing tests. | **fixed**. Docs corrected (P2C-19). | 14e34ec | — |
| P3-16 | Info | `service.rs:1244-1249` | `set_vft_code_id` takes effect at once with no event. | **fixed**. Constructor-only (C-03). | e5ab6bc | `tests/audit_2026_12_03.rs`: `c03_*` |
| P4A-01 | Medium | `voucher-server/src/main.ts:291` vs `:293-296`; `src/auth.ts:42-45` | See M-19. | **same as M-19** (fixed) | — | — |
| P4A-02 | Medium | `voucher-server/src/main.ts:199-205`, `:289-297`; `src/rate-limit.ts:185-192` | See M-20. | **same as M-20** (partly fixed) | — | — |
| P4A-03 | Low | `voucher-server/src/auth.ts:8-10`, `:28-49`; `docs/staging.md:84` | Bind the signed text to the chain and deployment. | **fixed**. Five-line text with genesis and launchpad; `/health` publishes them; frontend signs it. | a6ecbd1, c8f548a | voucher-server `test/unit.test.ts`, `test/http.test.ts`; frontend `test/signing-flow.test.ts` |
| P4A-04 | Low | `voucher-server/src/rate-limit.ts:169-182`; `src/config.ts:40-44`; `voucher-server/.env.example:36`; `docs/st… | `TRUST_PROXY_HOPS` must match the proxies. | **fixed**. A warning when XFF does not fit the hop count; `ip:port` entries accepted; documented. | 7777a54 | voucher-server `test/unit.test.ts`, `test/http.test.ts` |
| P4A-05 | Low | `voucher-server/src/rate-limit.ts:53-56`; `src/main.ts:103`, `:113`; `voucher-server/Dockerfile:19-27` | A missing state file must not reset limits silently. | **fixed**. WARNING; in production issuing is off until `STATE_FILE_INIT=yes`. | fe2351c | voucher-server `test/unit.test.ts` |
| P4A-06 | Info | `voucher-server/src/auth.ts:18-21`; `voucher-server/test/unit.test.ts:166` | Accept only sr25519/ed25519. | **fixed**. ECDSA refused. | d224dd0 | voucher-server `test/unit.test.ts` |
| P4A-07 | Medium | `voucher-server/src/main.ts:277-287`; `src/auth.ts:16-25` | See M-19. | **same as M-19** (fixed) | — | — |
| P4A-08 | Medium | `voucher-server/src/keeper.ts:223-237`, `:112-114`, `:259-260`, `:43-62`; `src/main.ts:254-255` | See M-21. | **same as M-21** (fixed) | — | — |
| P4A-09 | Low | `voucher-server/src/keeper.ts:198-208`, `:246-249`, `:270`; `src/main.ts:255` | No 700e9 gas on every retry; balance in `/health`. | **fixed**. Gas from the estimate, real cost checked against the balance, `/health` not ok when the keeper cannot pay. | 8393e2d, 67d65c2 | voucher-server `test/keeper.test.ts`, `test/unit.test.ts` |
| P4A-10 | Low | `voucher-server/src/config.ts:53-54`, `:82-90`; `src/main.ts:80-84`; `devnet/src/deploy-mainnet.ts:55` | Refuse weak raw seeds; detect dev chains by chain identity. | **fixed**. BIP-39 or 0x+64 hex only; dev seeds only on Development/Local chains. | 5e521f9 | voucher-server `test/unit.test.ts` |
| P4A-11 | Medium | `devnet/src/deploy-mainnet.ts:43-93`; `devnet/src/lib.ts:65-87` | See M-22. | **same as M-22** (fixed) | — | — |
| P4A-12 | Low | `voucher-server/src/main.ts:147-167`, `:196-228`, `:231-247` | Pool-aware nonce; no 60 s head-of-line wait; real voucher id. | **fixed** | 76908e6 | voucher-server `test/issuer.test.ts` |
| P4A-13 | Medium | `voucher-server/src/main.ts:252-263`; `frontend/src/lib/sails/use-launchpad.ts:37-47` | See M-18. | **same as M-18** (fixed) | — | — |
| P4A-14 | Info | `devnet/package.json:8`; `devnet/src/gasless.ts:28-33`; `devnet/README.md:8`; `devnet/src/lib.ts:11`, `:39-41… | Fix the local tooling. | **partly fixed**. `keeper` script removed, `deploy:local`, `gasless.ts` signs the new text, devnet `tsc` clean, image on Node 22. Duplicate `@polkadot/util` copies remain (needs registry access to bump). | 130b9fc, 046fabd, 03ef7e2 | devnet `tsc --noEmit` |
| P4A-15 | Info | `evidence/ai-instructions-from-archive/AGENTS.md.txt`, "Risks already known and accepted (do not report them… | Replay should answer 409; the accepted-risk text should mention sponsored gas. | **fixed**. Replay 409, second request from a wallet 429; AGENTS.md wording updated. | 29fedef, dc8cc8f | voucher-server `test/http.test.ts` |
| P4B-01 | Medium | `indexer/src/processing/coin/transferred-to-users.handler.ts:35-45,57`; `indexer/src/config.ts:77-80`; `index… | See M-23. | **same as M-23** (fixed) | — | — |
| P4B-02 | Low | `indexer/src/processing/coin/transferred.handler.ts:57-61,85-87`; `indexer/src/types/balance.utils.ts:11-16` | Floor the holder count; correct the accounting. | **fixed** | 01c69c4 | indexer `test/feedback.sim.test.mjs` |
| P4B-03 | Low | `indexer/src/processing/entities.service.ts:40-55,59-65`; `indexer/src/config.ts:47-54`; `indexer/src/dns/dns… | DNS mode: https only, pin the first factory. | **fixed** | 265a65c | indexer `test/config.test.mjs`, `test/hardening.test.mjs` |
| P4B-04 | Low (Medium if the production env is stale) | `indexer/src/processing/entities.service.ts:28-38,59-62` | Startup guard for a stale `FACTORY_PROGRAM`. | **fixed**. Accepts a list; refuses to start when a recorded factory is not listed. | 265a65c | indexer `test/config.test.mjs`, `test/hardening.test.mjs` |
| P4B-05 | Low | `indexer/src/sanitize.ts:20,74-78` | Strip invisible and bidi characters; refuse javascript:/data: links. | **fixed** | 7830229 | indexer `test/sanitize.test.mjs` |
| P4B-06 | Low | `indexer/src/main.ts:117`; `indexer/src/processing/storage/local.storage.ts:64-77` | Remember coin misses. | **fixed** | 72bf38f | indexer `test/hardening.test.mjs` |
| P4B-07 | Info | `indexer/src/processing/batch.service.ts:109-113` | Linear `safelyPush`. | **fixed**. Updates keyed by id (80 000 updates: 18.9 s before, under 1 s now). | e632d98 | indexer `test/batch.service.test.mjs` |
| P4B-08 | Medium | `indexer/schema.graphql:4-5,146`; `indexer/package.json:13`; `indexer/commands.json:62-76` | See M-24. | **same as M-24** (fixed) | — | — |
| P4B-09 | Low | `indexer/schema.graphql` (all `String` fields); `indexer/db/migrations/1713263964454-Data.js:5` | Indexes or limits on filterable text fields. | **fixed**. New indexes; substring filters limited to name/symbol; sorts on large text refused. | b1f8a5d | indexer `test/graphql-limits.test.mjs` |
| P4B-10 | Low | `pinata-proxy/src/file.controller.ts:57-79,204-210` | Validate whole images. | **fixed**. Full PNG/JPEG/GIF/WEBP structure parsed; polyglots and oversized images refused. | 7f39807 | pinata-proxy `src/image-check.spec.ts`, `src/file.controller.spec.ts` |
| P4B-11 | Medium | `pinata-proxy/src/upload-limits.ts:112-122`; `pinata-proxy/src/file.controller.ts:104-110,251-257`; `pinata-p… | See M-25. | **same as M-25** (fixed) | — | — |
| P4B-12 | Info | `indexer/src/processing/factory/meme-created.handler.ts:44-69`; `indexer/src/processing/coin/minted.handler.t… | Initialise `minted`. | **fixed** | 6447e2d | indexer `test/hardening.test.mjs` |
| P4B-13 | Low | `pinata-proxy/src/main.ts:22`; `pinata-proxy/src/file.controller.ts:171-198` | Origin control for uploads. | **fixed**. Origin/Referer must be an allowed frontend. | 9edaa35 | pinata-proxy `src/origin.spec.ts`, `src/file.controller.spec.ts` |
| P4B-14 | Info | `pinata-proxy/src/config.ts:31-44`; `pinata-proxy/src/main.ts:21`; `docs/staging.md:77` | `TRUST_PROXY_HOPS` must match the proxies. | **fixed**. Values above 5 refused; active setting logged. | 9c1e00d | pinata-proxy `src/config.spec.ts` |
| P4B-15 | Low | `pinata-proxy/src/upload-limits.ts:123-125`; `pinata-proxy/src/file.controller.ts:130-153`; `pinata-proxy/src… | Slow bodies must not hold every upload slot. | **fixed**. Per-client slots, 20 s body deadline. | a1572b1 | pinata-proxy `src/upload-limits.spec.ts`, `src/file.controller.spec.ts` |
| P4B-16 | Info | `indexer/src/processing/events.processing.ts:28-32`; `indexer/src/types/coin.events.ts:17-24` | Register ignored events. | **fixed**. MemeRemoved, metadata changes and Killed indexed; dead handlers removed. | 10b0fd8 | indexer `test/hardening.test.mjs` |
| P4B-17 | Info | `indexer/Dockerfile-explorer:26`; `pinata-proxy/package.json:24-28` | Pin the explorer CLI; leave NestJS 8. | **fixed** | 60679d3, 0ab1a1f, 9c6a56a | — |
| P4C-01 | Medium (High on a glibc self-hosted image) | `frontend/package.json:38,44`; `frontend/next.config.mjs:111-122` | See M-16. | **same as M-16** (partly fixed) | — | — |
| P4C-02 | Medium | `frontend/next.config.mjs:43,49-70` | See M-17. | **same as M-17** (fixed) | — | — |
| P4C-03 | Medium | `frontend/src/components/sections/tokens/curve/curve-token-view.tsx:421-423`; `trade-panel.tsx:385`; `homepag… | See M-11. | **same as M-11** (fixed) | — | — |
| P4C-04 | Low | `frontend/src/lib/sanitize.ts:10-21` | Strip format and filler characters, cap combining marks. | **fixed** | 26fc250 | frontend `test/sanitize.test.ts` |
| P4C-05 | Low | `frontend/src/lib/sanitize.ts:54-71`; `single-token.tsx:115,185-193` | Restrict social links and show their target. | **fixed** | 26fc250 | frontend `test/sanitize.test.ts` |
| P4C-06 | Low | `frontend/src/lib/sanitize.ts:94-113` | Image allow-list by CID through our gateway. | **fixed** | 26fc250 | frontend `test/sanitize.test.ts` |
| P4C-07 | Low | `@gear-js/react-hooks@0.19.1 dist/index.js` (`qe() && Fe(Ve)`); `@varan-wallet/varan-connect@1.1.0 dist/esm/v… | Inject the Telegram wallet only inside a real Telegram WebView. | **fixed** | 9d5ed9e | frontend `test/telegram-guard.test.ts` |
| P4C-08 | Low (pre-existing, Classic) | `frontend/src/lib/sails/use-send-message-ft.ts:39-66` | Classic send/mint/burn must read the program's reply. | **fixed** | 12108b9 | frontend `test/classic-send.test.ts` |
| P4C-09 | Low (pre-existing, Classic) | `frontend/src/lib/utils.ts:110-112`; `send-user.tsx:24-27`; `send-admin.tsx:32-35`; `burn.tsx:45-48`; `mint-m… | Amount parsing must not throw; add error boundaries. | **fixed** | a001e31 | frontend `test/amounts.test.ts` |
| P4C-10 | Low | `frontend/src/lib/curve/market.ts:118-158`; `curve-board.tsx:29-48` | Board stats from bounded per-token data. | **fixed**. 24 h stats from each launch's hourly candles; 30 recent trades; 30 s poll. | 7292762, 3344838 | frontend `test/board.test.ts`; indexer `test/graphql-limits.test.mjs` |
| P4C-11 | Low | `frontend/src/lib/requests.ts:4-16` (unused schema); `all-coins/table.columns.tsx:83-118`; `single-token.tsx:… | Validate indexer responses; show on-chain name and symbol. | **fixed** | 0da46c8 | frontend `test/indexer-schemas.test.ts` |
| P4C-12 | Low (pre-existing, Classic) | `single-token.tsx:118-239`; `contracts/fungible-token/app/src/services/extended_vft/mod.rs:130-214` | See M-12. | **same as M-12** (partly fixed) | — | — |
| P4C-13 | Info | see §4 | (Info) Classic regression summary. | **not applicable**. Describes what changed for Classic users; no defect. | — | — |
| P4C-14 | Info | `frontend/src/lib/consts.ts:21-43`; `use-launchpad.ts:166-206`; `curve-token-view.tsx:388-392`; `faq.tsx:62-1… | Show the launchpad address and frozen terms; validate the factory env. | **fixed** | 480f385, b5ec4ca | frontend `test/env-check.test.ts`, `test/disclosures.test.ts` |
| P4C-15 | Info | `use-launchpad.ts:57-58,125-145,256`; `confirm.tsx:76,99`; `curve/index.ts:136-140` | Validate the CID, time out missing replies, map errors, hash the real terms, bind the sponsorship text. | **fixed** | c8f548a, 1a4ad1b | frontend `test/signing-flow.test.ts`, `test/disclosures.test.ts` |
| P4C-16 | Info | `frontend/src/app/layout.tsx:3,12-31`; `frontend/Dockerfile:1,9,16`; `pnpm-lock.yaml` | Offline fonts, no X-Powered-By, HSTS, pinned image. | **partly fixed**. Done: local fonts, HSTS, no X-Powered-By, image pinned by digest, `.dockerignore`. Open: GTM on signing pages, terms marked draft, HSTS preload, duplicate `@polkadot/util` (needs-decision). | 9bb8809 | frontend `test/hosting.test.ts` |
| P4C-17 | Info | `frontend/patches/@gear-js__react-hooks@0.19.1.patch` | (Info) Benign react-hooks patch. | **not applicable**. Reviewed; no change. | — | — |
| P5-01 | High | `contracts/launchpad/launchpad/app/src/service.rs:883-885,960-969,997-999`; `voucher-server/src/keeper.ts:43-… | See H-01. | **same as H-01** (fixed) | — | — |
| P5-02 | Medium | `service.rs:203-225,519-542,690-703` | See M-09. | **same as M-09** (needs-decision) | — | — |
| P5-03 | Medium | `service.rs:743-789,985-1025` | See M-10. | **same as M-10** (fixed) | — | — |
| P5-04 | Low | `service.rs:920-926,1604-1609` | (Low) The sender of UnlockTransfers can be the first DEX trader. | **needs-decision**. Graduation steps are permissionless by design; the first trade after listing is open to whoever acts first. Recorded as accepted. | — | — |
| P5-05a | High (accepted by the team; re-assessed) | `vendor/vara-amm/contracts/pair/app/src/services/pair/mod.rs:262`; `funcs.rs:288-357` | See C-02. | **same as C-02** (partly fixed). `MigrateAllLiquidity` by the RivrDEX pair admin. | — | — |
| P5-05b | High | `service.rs:1455-1484,1499-1512`; `vendor/vara-amm/contracts/factory/app/src/lib.rs:149-162` | See C-02. | **same as C-02** (partly fixed). `AddPair` by the RivrDEX factory admin: launchpad side fixed in 3a68465. | — | — |
| P5-05c | Medium | `service.rs:1230-1235`; `docs/plans/01-curve-launch.md:109` | See C-03. | **same as C-03** (fixed) | — | — |
| P5-05d | Medium | `service.rs:327-355,1237-1242` | See H-03. | **same as H-03** (partly fixed) | — | — |
| P5-06 | Low | `devnet/src/deploy-mainnet.ts:46-48,76`; `frontend/src/components/sections/tokens/create-token/confirm.tsx:31… | See M-11. | **same as M-11** (fixed) | — | — |
| P5-07 | Medium (accepted by the team; re-assessed) | `service.rs:293,503-517,527-532` | See M-05. | **same as M-05** (partly fixed) | — | — |
| P5-08 | Low | `service.rs:249-252,471-481,500-502` | See M-07. | **same as M-07** (fixed) | — | — |
| P5-09 | Low | `service.rs:441-450,1097-1111` | See P2A-01. | **same as P2A-01** (needs-decision) | — | — |
| P5-10 | Low | `frontend/src/components/sections/tokens/curve/curve-board.tsx:29-32,333`; `frontend/src/lib/curve/market.ts:… | See P4C-10. | **same as P4C-10** (fixed) | — | — |
| P5-11 | Low | `service.rs:203-225,752-760`; `trade-panel.tsx:41,81` | (Low) Sandwiching is bounded by the slippage setting. | **needs-decision**. Loss is bounded by the user's slippage (1 % default); recorded as accepted. | — | — |
| P5-12 | Info | `frontend/src/lib/curve/index.ts:119-134` vs `service.rs:997-999`, `state.rs:111-120` | The UI's unwind button must match the contract. | **fixed** | 54c2fa1, 0a662c3 | frontend `test/unwind.test.ts`, `test/launch-states.test.ts` |
| P5-13 | Info | `service.rs:743,985-1005`; vft `contracts/launchpad/vft/app/src/lib.rs:137` | (Info) From Ready to UnlockTransfers holders can neither sell nor transfer; bound the timeout. | **needs-decision**. Unchanged: the graduation timeout is bounded by `validate_config`; whether to lower its maximum is a decision. | — | — |
| V1-01 | High | `contracts/launchpad/launchpad/app/src/service.rs:883-885,901-903,960-969,997-1002`; `voucher-server/src/keep… | See H-01. | **same as H-01** (fixed) | — | — |
| V1-02 | High (variant of V1-01, same root fix) | `service.rs:1529,1544-1545,1553-1572` | See H-01. | **same as H-01** (fixed). Deposit variant: a starved AddLiquidity no longer turns the next attempt into a failure. | — | — |
| V1-03 | Info (correction to P5-01) | — | (Info) Correction to P5-01's economics. | **not applicable** | — | — |
| V1-04 | Low | `voucher-server/src/keeper.ts:58-62,238-242,257-273` | See P2B-10. | **same as P2B-10** (fixed) | — | — |
| V1-05 | Info | — | (Info) Holes in P5-01's proposed fixes. | **not applicable**. Taken into account: caller-side failures stamp nothing but the first real failure keeps the clock (`get_or_insert`), so no freeze without an unwind clock. | — | — |
| V2-01 | Critical (needs the admin key; one config transaction) | `state.rs:336-357`, `service.rs:1638-1644`, `1671-1687`, `1063-1091`, `1230-1235` | See C-03. | **same as C-03** (fixed) | — | — |
| V2-02 | Medium | `state.rs:315-328`, `service.rs:429-450`, `lib.rs:44-51` | See M-04. | **same as M-04** (fixed) | — | — |
| V2-03 | Info | gstd `async_runtime/signals.rs:68-88`, `msg/async.rs:41-47` | (Info) Late replies do not make `handle_reply` panic. | **not applicable**. Confirms existing behaviour. | — | — |
| V2-04 | Low | `voucher-server/src/config.ts:62-72`, `main.ts:285-304` | See M-20. | **same as M-20** (partly fixed). Voucher defaults tightened in ead3762. | — | — |

## 3. Findings without an id

| Finding (auditor's lead notes) | Resolution | Commit | Test |
|---|---|---|---|
| GraphQL errors returned stack traces with absolute paths | **fixed**: the gateway keeps only `message`, `locations`, `path`, `extensions.code` | 1bc2b50 | indexer `test/gateway.test.mjs` |
| The frontend relied on an undeclared `@varan-wallet/varan-connect` | **fixed**: declared (1.1.0) | 9d5ed9e | frontend `test/telegram-guard.test.ts` |
| A replayed `POST /voucher` returned 429 where the guide said 409 | **fixed**: replay 409, second request from the same wallet 429 | 29fedef | voucher-server `test/http.test.ts` |
| `pnpm lint` did not run under Tailwind 4 | **fixed**: lint runs and passes | 2a80660 | `pnpm lint` |
| `devnet` `pnpm keeper` pointed at a missing file; `gasless.ts` posted the old unsigned request | **fixed** (P4A-14) | 130b9fc | devnet `tsc --noEmit` |

## 4. Needs decision

Each line is a decision for the owners. None blocks reviewing or merging this branch; several (C-02, H-04, M-14, M-15, M-20, M-22) should be settled before a mainnet deployment.

- needs-decision: C-02: RivrDEX keeps admin powers over every pool (MigrateAllLiquidity, SetLock+RecoverPaused, AddPair, LP pause). Ask RivrDEX for a timelocked multisig, list on another DEX, or launch with this risk disclosed (it is, in the UI and terms).
- needs-decision: H-01: Residual: an attacker paying gas every block can delay (not fail) a graduation. Decide whether to require Graduate callers to prepay the step's gas or accept it.
- needs-decision: H-02: In `Stuck`, the wVARA the pair kept is written off for that launch. Decide whether to add an admin-free recovery once RivrDEX releases it, or accept.
- needs-decision: H-03: No timelock on admin changes (gas, fees, limits, pause, admin handover). Decide whether to add one and its delay.
- needs-decision: H-04: Decide to depend on the bridge wVARA (pausable by the bridge, mintable by its VftManager) or use another quote asset.
- needs-decision: M-05: Free launches can still use up the daily quota (accepted by the team). Decide on a human check, a launch fee, or the current limits.
- needs-decision: M-06: Fee caps are 3 % (trade) and 25 % of the raise (graduation). Confirm the caps and decide whether increases need a delay.
- needs-decision: M-07: Confirm the reserved name lists (`RESERVED_EXACT`, `RESERVED_ANYWHERE` in `service.rs`) and the look-alike rules.
- needs-decision: M-09: Creator and sybil buys have no cap, vesting or anti-snipe window. Economic decision.
- needs-decision: M-12: The live Classic contracts keep creator mint, burn-any and admin powers; the page now shows them. Decide whether to ship a new Classic token code.
- needs-decision: M-13: Run `scripts/wasm-hashes.sh --check` in CI on a clean runner and publish the lockfile hash with each release (no CI exists in this repo).
- needs-decision: M-14: Run the gtests against the mainnet RivrDEX and wVARA binaries (fetched read-only, as the auditor did) before mainnet.
- needs-decision: M-15: Contracts build on gstd 1.10 while mainnet runs Gear 2.1.1. Decide on a toolchain upgrade or a full run on a 2.1.1 node.
- needs-decision: M-16: indexer: 14 production advisories remain under Apollo Server 3 (`@subsquid/graphql-server`); frontend: 2 moderate dev-only (minimatch under typescript-eslint). Decide on the upgrades.
- needs-decision: M-20: Vouchers pay any launchpad call for their 100 blocks (Gear limitation). Decide on a human check (Turnstile/hCaptcha), on-chain-history gating, or no sponsorship on mainnet; confirm the budget numbers.
- needs-decision: M-22: `FINAL_ADMIN` should be a multisig or cold account; operations decision.
- needs-decision: L0-02: Ask vara-amm to pin awesome-sails upstream, or keep the sed patch in the vendor build.
- needs-decision: L0-06: Require signed commits and a second reviewer for contract changes.
- needs-decision: L0-07: Decide whether to keep an AI-reviewer guide in the repo, the "do not report them as new" line in AGENTS.md, and the reviewer prompts under `docs/audit/runs/`.
- needs-decision: L1-05: Move the live Classic factory admin from a hot key to a multisig.
- needs-decision: L1-06: Point the staging frontend at non-production services.
- needs-decision: P2A-01: Sub-ED proceeds and fees stay parked per (launch, account). Pay them once the account holds the ED, sweep them to the treasury after a full exit, or accept (also P5-09).
- needs-decision: P2A-06: The reserve and over-funding cannot be withdrawn. A withdraw path gives the admin access to VARA; decide (also P2C-17).
- needs-decision: P2A-09: Accept the planck-scale rounding listed by the auditor.
- needs-decision: P2A-10: Accept or sweep the rounding surplus left after every holder exits.
- needs-decision: P2A-12: Accept or bound the growth of `pending_payouts` and `last_launch_by_creator`.
- needs-decision: P2B-03b: A RivrDEX pair can be left Busy by a stall (RivrDEX bug); report it to RivrDEX. The launchpad falls back to an unwind.
- needs-decision: P2C-17: No setter for the pair fee, supplies or decimals; the treasury of a live launch cannot be rotated; the reserve cannot be withdrawn. Confirm or change.
- needs-decision: P3-04: If the RivrDEX admin pauses the LP token after the deposit, BurnLp fails and transfers stay locked. Decide whether graduation may finish without the burn.
- needs-decision: P3-10: The live Classic token has the same TransferToUsers bug; it cannot be patched in deployed tokens. Decide whether to ship a new Classic token code.
- needs-decision: P3-11: Live Classic factory keeps value on error and matches names exactly. Decide on a new factory.
- needs-decision: P3-12: Accept that approved spenders can push tokens into the launchpad while locked.
- needs-decision: P3-13: Add a UI note that allowances given before graduation become spendable at graduation.
- needs-decision: P3-14: Decide whether the curve token should emit events for the initial mint and role changes (interface change).
- needs-decision: P4A-14: Bump `@polkadot/util`, `@polkadot/util-crypto` and `@polkadot/keyring` to 13.5.9 in devnet and voucher-server (needs registry access).
- needs-decision: P4C-16: Google Tag Manager on signing pages; the terms page marked draft pending legal review; HSTS `includeSubDomains; preload`; the board's top banner ranking.
- needs-decision: P5-04: Accept that whoever drives UnlockTransfers can be first to trade on the DEX.
- needs-decision: P5-11: Accept sandwiching bounded by the user's slippage (1 % default).
- needs-decision: P5-13: Holders can neither sell nor transfer from Ready until UnlockTransfers. Decide whether to lower the maximum graduation timeout.

## 5. Commands and results

Final run on 2026-12-04 at the head above, on macOS, Rust 1.91.0, Node 22, binaryen 132. Each command ran from its package directory; no node, no network call to any chain.

| Package | Command | Result |
|---|---|---|
| contracts | `cargo test --release` | 92 passed, 0 failed (20 test binaries: 17 unit tests, 75 gtests; `tests/audit_2026_12_03.rs` has 22) |
| contracts | `cargo clippy --release --all-targets` | no warnings |
| contracts | `./scripts/wasm-hashes.sh --check` (clean rebuild, `--locked`, binaryen 132) | hashes match `wasm-hashes.txt` |
| voucher-server | `pnpm typecheck`, `pnpm test` | typecheck clean; 69 tests, 69 pass |
| devnet | `pnpm exec tsc --noEmit` | clean |
| indexer | `npm test` (tsc, then `node --test`) | 66 tests, 66 pass, 0 todo |
| pinata-proxy | `npm run build`, `npm test` | build ok; 9 suites, 64 tests, 64 pass |
| frontend | `npx tsc --noEmit`, `pnpm lint`, `pnpm test`, `pnpm build` | tsc 0 errors; lint exit 0, 0 warnings; 20 files, 110 tests pass; build ok |

Before this work the suites had: contracts 66 tests, voucher-server 22, indexer 33 (+2 todo), pinata-proxy 30, frontend none (and `pnpm lint` did not run).

Deployable wasm (`contracts/launchpad/wasm-hashes.txt`):

```
e50f771ec03ba29e905bd64a72320bb1dfcf2e6eb70a57b05cb6299897f0c420  launchpad.opt.wasm
c9126559de19eefea52394a2ec475005503c2dcefa97f5a4373e76404fea1e3a  tokenator_vft.opt.wasm
40de4ead510e972b049615bf20f84c2718796d70e05e029db4755c8107414693  Cargo.lock
```

How each contract fix was checked: the source files from before the fix were put back in the worktree, the new test was run and seen to fail, then the fixed files were restored (no git reset or stash). The service, indexer, proxy and frontend fixes were checked the same way by the agents that made them; their per-commit notes are in the commit messages.

Other checks run during the work:

- `npm audit --omit=dev`: indexer 21 advisories (2 critical) before, 14 (0 critical) after; pinata-proxy 21 before, 0 after. `pnpm audit --prod` in frontend: clean.
- Indexer migrations applied, reverted and re-applied on a throw-away Postgres on a unix socket; the GraphQL gateway was smoke-tested against it (all frontend queries 200; oversized, aliased and deep queries refused; rate limit 429; no stack traces).
- Frontend: headless Chrome against `next start` on 127.0.0.1 with a fake indexer (CSP nonce, Telegram injection guard); the contract's launch-rule functions and the frontend's port agreed on 40,000 random inputs.
- devnet: the mainnet deploy script's helpers checked offline (17/17), and its `wasm-hashes.txt` parser reads the new file (programs plus `Cargo.lock`).

## 6. Not run

- The full local-node run in AGENTS.md (`gear --dev`, `pnpm run deploy:local`, `pnpm smoke`, the services against it, the hand-check table). No node was started.
- Any testnet or mainnet transaction, deployment or signed request.
- Docker image builds (no Docker on the machine used).
- The vendor build script after the full-hash pin (it clones from GitHub); the test wasm in `tests-wasm/` was built before and is unchanged.
- Tests against the mainnet RivrDEX and wVARA binaries (M-14) and on a Gear 2.1.1 node (M-15).

## 7. What changed for deployment

- The launchpad constructor takes wVARA, the RivrDEX factory, the LP burn address and the token code id once; they cannot be changed later. `min_free_balance` must be at least the existential deposit; the raise target at least 100 VARA; fees at most 3 % (trade) and 25 % of the raise (graduation); every gas field has a floor.
- New launch state `Stuck` and new launch fields (`lock_owner`, `deposit_sent_at`); new query `SymbolTaken`; new events for every admin change. The IDL copies and `frontend/src/lib/sails/launchpad.ts` are regenerated.
- Service configuration (voucher-server `MODE`, keeper tip and wVARA settings, indexer `FACTORY_PROGRAM` list and `GQL_TRUST_PROXY_HOPS`, pinata-proxy Turnstile and origin settings, frontend `GQL_TRUSTED_CLIENT_TOKEN`): see `docs/staging.md` and each package's `.env.example`. Some services refuse to start until these are set.
