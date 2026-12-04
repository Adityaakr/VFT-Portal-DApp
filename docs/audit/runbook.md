# Runbook

Updated 2026-12-04 to match the code after the 2026-12-03 audit fixes (`docs/audit-2026-12-03-fixes.md`). Service settings for each deployment are in `docs/staging.md`.

## Deployment order (mainnet)

1. Build: in `contracts/launchpad`, `./scripts/wasm-hashes.sh --check` builds `launchpad.opt.wasm` and `tokenator_vft.opt.wasm` with `cargo build --release --locked` (Rust 1.91.0, binaryen 132) and compares them and `Cargo.lock` with `wasm-hashes.txt`. Copy the two files to `devnet/wasm/`.
2. Deploy with `devnet/src/deploy-mainnet.ts`. It refuses any chain but Vara mainnet (by genesis hash). It checks both wasm files against `wasm-hashes.txt`, checks the wVARA and RivrDEX factory code ids, prints the whole configuration and waits for a typed confirmation. It uploads `tokenator_vft.opt.wasm` and refuses a token code id that is not that file's.
3. The `Config` it sends:
   - `vft_code_id`; `addrs`: RivrDEX factory, wVARA, `lp_dead = 0x0101…01`, `TREASURY`. These four addresses and the code id cannot be changed after deployment (C-03).
   - `raise_target_vara = RAISE_TARGET_VARA`; `graduation_fee_vara = GRADUATION_FEE_VARA`, by default a sixth of the raise; `pair_creation_fee_vara = 1 VARA`.
   - supply 1e27 / curve 8e26 base units; `fee_bps = 100`; `creator_fee_bps = 50`; `graduation_creator_share_bps = 5 000`.
   - `min_trade_vara = 1 VARA`; `min_free_balance = max(5 VARA, existential deposit)`; `graduation_timeout_blocks = launch_cooldown_blocks = 28 800` (one day at 3 s blocks); `max_launches_per_day = MAX_LAUNCHES_PER_DAY` (default 200); `gas` as in the script.
   - The contract refuses (`validate_config`): a trade fee above 3 % (`MAX_FEE_BPS`) or a creator fee above the trade fee; a graduation fee above 25 % of the raise (`MAX_GRADUATION_FEE_BPS`) or below the pair fee; a raise below 100 VARA; a zero pair fee; `min_free_balance` below the existential deposit; a graduation timeout outside 600 to 864 000 blocks; a reply timeout outside 10 to 1 000 blocks; any gas budget below its floor (`MIN_*` constants in `service.rs`, for example `MIN_REPLY_DEPOSIT` = 10 Ggas); a costliest message above the block limit (750 Ggas).
   - `devnet/src/deploy.ts` (local dev node only) uses its own values: a 600 VARA raise, a 100 VARA graduation fee, a 1 000-block timeout, a 20-block cooldown, 500 launches a day.
4. The script tops up the reserve with `TopUpReserve` (`RESERVE_VARA`, default 5 000 VARA). Size it for expected launches (each spawn costs the reserve one existential deposit). The pair-creation fee comes out of each launch's escrow, not the reserve.
5. Admin handover: the script nominates `FINAL_ADMIN` (`SetAdmin`) and does not finish until `FINAL_ADMIN` has called `AcceptAdmin` and `Admin()` returns it. Until then the deployer's hot key is the admin; the script exits with status 2 and prints no frontend or indexer settings. `RESUME_LAUNCHPAD=<program id>` runs this step again. Whether `FINAL_ADMIN` is a multisig is an operations decision: the code and the script accept any account except the deployer and the public dev accounts.
6. Start `voucher-server` as two services from one image: `MODE=api` (issuer) and `MODE=keeper` (keeper), with `LAUNCHPAD_ADDRESS`, funded wallets, `ALLOWED_ORIGINS`.
7. Indexer: set `LAUNCHPAD_PROGRAM` before its first run (it records the id and refuses a different one later); `npm start` applies the migrations.
8. Frontend: set `NEXT_PUBLIC_LAUNCHPAD_ADDRESS`, `NEXT_PUBLIC_VOUCHER_API`, `NEXT_PUBLIC_RIVRDEX_APP` at build time. Without a valid `NEXT_PUBLIC_LAUNCHPAD_ADDRESS` the site is Classic only.

Mainnet steps 2–8 are one-way doors and need explicit sign-off.

## Keys

| Key | Holds | Risk if leaked | Mitigation |
|---|---|---|---|
| Deployer | Admin until `FINAL_ADMIN` accepts | Same as the admin key until the handover | Seed in a file (`ADMIN_SEED_FILE`, mode 600); finish the handover before the launchpad is published |
| Launchpad admin (`FINAL_ADMIN`) | Pause buys; gas budgets; global limits; terms of future launches; admin handover | Pause buys on every launch, live ones included. Raise gas budgets for every launch within the bounds (sells and graduations need more gas but still fit in a block). Set `min_trade_vara` (buys only), `min_free_balance`, `launch_cooldown_blocks` and `max_launches_per_day`, which can stop new launches. Give future launches other terms within the caps: trade fee up to 3 %, graduation fee up to 25 % of the raise, creator share, timeout, and a treasury of its choice. Nominate another admin. It cannot take escrow, fees or pending payouts, change wVARA, the factory, the LP burn address or the token code, change a live launch's frozen terms, or set gas below the floors | Whether it is a multisig is an operations decision. Every change emits an event (`ConfigUpdated`, `BuysPausedSet`, `AdminNominated`, `AdminAccepted`): watch them |
| Issuer (`ISSUER_SEED`, `MODE=api`) | Voucher budget | Budget drained in vouchers | Small balance; `DAILY_BUDGET_VARA`, `ISSUER_FLOOR_VARA`; alert on `ALERT` log lines |
| Keeper (`KEEPER_SEED`, `MODE=keeper`) | Gas for Graduate/Unwind/Reconcile | Gas only, up to `KEEPER_DAILY_BUDGET_VARA` a day | Small balance; graduation is permissionless anyway |
| Treasury | Protocol fees and its share of graduation fees | Fees | A program account (for example a multisig) works: bounced payouts are re-credited and claimable |

## Monitoring

- `free_balance()` query (program balance minus liabilities): alert below `min_free_balance × 5`.
- Launches in `Failed`, `Ready` or `Stuck` for more than a few minutes: keeper `ALERT` lines; indexer `curveLaunches(where: { status_in: [FAILED, READY, POOL_STUCK] })` (`POOL_STUCK` is the contract's `Stuck`).
- `TradeStuck` events: call `Reconcile(token)`.
- Admin events: `ConfigUpdated`, `BuysPausedSet`, `AdminNominated`, `AdminAccepted`.
- Indexer `seq gap` warnings: a missed event; reindex the range.
- voucher-server: `GET /health` on each service (`ok`, `mode`, `keeper.canSend`, `keeper.balance`, `wvara.paused`), 5xx rate, issuer balance, and every log line containing `ALERT`.

## Incidents

- **Graduation stuck at a step**: read `launch_info(token).fail_reason`; fix the cause (gas budgets via `SetGas`, within the floors; RivrDEX pair busy: retry); call `Graduate`. A `Graduate` sent with too little gas does not fail the launch. If the launch is `Failed` before the deposit (WrapVara to AddLiquidity, nothing deposited, no deposit pending) and cannot proceed, `Unwind` is possible once the launch's `graduation_timeout_blocks` have passed since the first failure; it takes the pool VARA back to escrow and opens redemption. A failure after the deposit can only be retried. A `Stuck` launch (the pair kept the pool's wVARA) can be unwound after the same timeout and takes back whatever RivrDEX returned. A launch in `Ready` is never unwound by time: call `Graduate`.
- **wVARA paused**: the keeper holds graduations and unwinds until it resumes (`/health` `wvara.paused`).
- **Trade stuck after a timeout**: `Reconcile(token)` resolves it from the real VFT balance.
- **Buys must stop**: `SetPausedBuys(true)`. It stops buys, and launches that carry a first buy, on every launch. Sells, claims, `Graduate`, `Unwind` and `Reconcile` do not check it. Other admin calls still reach live launches: gas budgets (within the bounds) and `min_trade_vara` (buys).
- **Admin key leaked**: see Keys for what it can do. Nominate a new admin and accept from it; review the last `ConfigUpdated` events and restore the values.
- **Bad token content**: hide it in the frontend/indexer; the chain state cannot be removed. Unpin the image via Pinata if it violates the terms.
