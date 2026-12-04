# Test matrix

Updated 2026-12-04 (P2C-19). Counts are the `#[test]` and `#[tokio::test]` functions in the source on that date.

Contracts: in `contracts/launchpad`, run `./scripts/build-vendor-wasm.sh` once (it builds the RivrDEX and wVARA wasm the gtests load), then `cargo test --release`. There are 92 tests: 17 unit tests and 75 gtests. Services: `npm test` in `indexer`, `pnpm test` in `voucher-server`, `npm test` in `pinata-proxy`; each run prints its own counts. The devnet scripts run against `gear --dev`.

## Contract: unit tests (17)

| File | Tests | What they prove |
|---|---|---|
| `launchpad/app/src/curve.rs` | 7 | `derive_params_matches_plan_numbers` (plan parameters fall out of the solver); `selling_out_the_curve_raises_the_net_target`; `final_curve_price_equals_pool_opening_price` (no-arb within 0.1 %); `round_trip_never_favours_the_trader`; `buy_cost_inverts_tokens_out`; `fee_split_is_exact`; `derive_params_rejects_pool_below_average_price` |
| `launchpad/app/src/wire.rs` | 3 | `call_payload_is_service_method_args`, `reply_prefix_is_checked`, `vft_init_payload_starts_with_constructor_name`: the hand-written Sails v1 wire format |
| `launchpad/app/src/state.rs` | 6 | wVARA mints and burns booked by their reply, an unwrap booked only for the value received, a reverted burn restored on the books, a bounced payout that does not grow the payout table in `handle_reply`, in-flight trades expiring at their deadline, `Reconcile` tolerating donations in the trader's favour |
| `launchpad/app/src/service.rs` | 1 | `p2a11_a_stale_trade_never_touches_a_newer_one` |

## Contract: gtest against real RivrDEX + wVARA wasm (75)

| File | Tests | What they prove |
|---|---|---|
| `launch.rs` | 7 | VFT owned by launchpad with full supply and equal max; case-insensitive names; first buy at floor; `LowReserve`; spawn failure refunds and releases the name; first-buy slippage rejected before the spawn; per-creator launch cooldown |
| `trade.rs` | 10 | Buy/sell books, fees, liabilities; slippage refund; sell-out cap with exact refund and `Ready`; fee claims; creator cannot burn curve inventory; busy lock; forced transfer failure reverts and refunds; dust payouts deferred and claimable; k never decreases and program stays solvent |
| `graduation.rs` | 7 | Full listing (pair, reserves, LP at dead, roles empty, liabilities); price continuity ≤ 0.3 %; no trades while graduating; pre-created empty pair reused; concurrent Graduate runs once; failed step resumes and charges the pair fee once; unwind after wrap |
| `feedback.rs` (Phase 4 attacker) | 8 | Value conservation through a full lifecycle; unwind after pair creation lets every seller exit; concurrency (buy+sell, sell+sell, buy+graduate, double claims, graduate+unwind); curve edges and rounding drift; authorization and value rejection on every admin and non-payable method; donations of wVARA, LP and tokens; every graduation step starved then resumed; name normalisation and length limits |
| `hardening.rs` | 7 | Gas scans of `graduate` and `buy` at every gas value; a forced early failure is retried, not unwound; a persistent early failure unwinds after the timeout; a bounced payout to a program is re-credited and claimable; setters are bounded and live launches keep their timeout; paged launch queries |
| `audit_poc.rs` | 3 | October 2026 PoCs: starved `graduate`, sub-ED refund, send succeeds but the reply deposit fails |
| `audit2_poc.rs` | 11 | December 2026 audit: no pair can be seeded before graduation; transfer lock; graduation fee split; `Ready` never unwound; daily limit; two-step admin; hostile metadata; re-wrap after a half-finished unwind (the scan did not hit that window); a lost deposit reply plus a token donation (produces a lost reply by throttling the queue); racing pair creation; low-gas launches keep their daily slot |
| `audit_2026_12_03.rs` | 22 | 2026-12-03 audit fixes, one test per finding (the id starts each test name): C-01, C-02, C-03, H-01 (two), H-02 (stall scan), H-03, M-01 (stall scan), M-06, M-07, M-08, M-10, P2A-02, P2A-05, P2A-08/P2C-16, P2B-03b (stall), P2B-11, P2C-09, P2C-11/12, P2C-14, P3-10 |

## Live dev node (`devnet/`)

These scripts last passed in October 2026. They have not been run against the contract after the December 2026 changes.

| Script | Proves |
|---|---|
| `deploy.ts` (`pnpm run deploy:local`) | Whole stack deploys with sails-js 0.5.1 + @gear-js/api 0.44.2 |
| `smoke.ts` | Launch with first buy → buy → sell → sell-out → every graduation step → pool, LP and roles verified on chain (`SMOKE OK`) |
| `gasless.ts` | A 0-VARA wallet launches through a voucher and still has 0 VARA; second voucher refused (429); keeper graduates unattended (`GASLESS OK`) |

## Indexer and services

| Suite | Proves |
|---|---|
| `indexer/test/*.test.mjs` | Handlers (`launchpad.handler`, `feedback.sim`, `batch.service`), metadata sanitising (`sanitize`), GraphQL gateway and query limits (`gateway`, `graphql-limits`), configuration (`config`), dependency pins (`dependencies`), hardening regressions (`hardening`) |
| `voucher-server/test/*.test.ts` | `unit` (rate limits, addresses, signed sponsorship requests, keeper decisions and backoff, daily budget, state file, config, `MODE`, `/health`), `http`, `issuer`, `keeper`, `wvara` |
| `pinata-proxy/src/*.spec.ts` | Config, client key, origin check, Turnstile, upload limits, image check, controller, Pinata client, dependency pins |
| Live squid run against the dev node (October 2026) | Launch, 4 trades, 5 candles, graduation steps, `GRADUATED` with pair/LP/roles; holders exclude launchpad and pair. Not repeated after the December 2026 changes |
| Migration on a populated DB (October 2026) | Existing coins backfilled as `CLASSIC`. The later migrations were not run on a populated database |

## Known gaps

- **Reply timeouts**: gtest delivers replies in the same block unless the queue is throttled. `a_lost_deposit_reply_and_a_token_donation_do_not_freeze_the_launch` loses a deposit reply that way, and `audit_2026_12_03.rs` has stall scans (H-02, M-01, P2B-03b). No test produces a timed-out trade transfer reply; `Reconcile` is exercised after a starved buy. Two guards have no reproducing test: the re-wrap after a half-finished unwind and the wait for a pending wVARA reply.
- **Retryability**: a failure after the deposit can only be retried; there is no admin escape hatch (finding C7, audit P2C-15). The one non-retryable case, a pair that kept the pool's wVARA, moves the launch to `Stuck`, which can be unwound after the timeout.
- **Gas floors** were measured in gtest 1.10 against the RivrDEX build the tests use; the `service.rs` comment asks to re-check the RivrDEX ones against the factory a deployment uses.
- **Mainnet RivrDEX bytecode**: the tests build vara-amm at commit `262a01ae3f91edfda54706e10b9ab6bd3a42f917` (pinned in `contracts/launchpad/scripts/build-vendor-wasm.sh`). `devnet/src/deploy-mainnet.ts` checks the mainnet factory's code id against the one read on 2026-12-03; whether that code matches the pinned commit is not checked.
- **The ported VFT** replaces the live Tokenator VFT for curve tokens. It adds the transfer lock to the live token's interface (`NewLocked`, `UnlockTransfers`, the `TransfersLocked` query and the `TransfersUnlocked` event; see `contracts/launchpad/idl/tokenator_vft.idl`). It is new code and in audit scope.
