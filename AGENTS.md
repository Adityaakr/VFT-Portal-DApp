# AGENTS.md

Guide for any agent (or person) reviewing, testing or attacking this branch. Read it before
running anything. Everything here is about the `tokenator-v2` branch.

## What this is

Tokenator is a token launchpad on Vara (Gear). This branch holds two products in one repo:

- **Classic** (live today): a factory mints a fixed-supply token straight to the creator.
- **Curve Launch (v2)**: a token starts on a bonding curve held by one launchpad program. When
  the curve sells out, the launchpad lists the token on RivrDEX, burns the LP tokens and gives
  up every token role. Launching is free for creators.

Curve is off unless `NEXT_PUBLIC_LAUNCHPAD_ADDRESS` is a valid program id; without it the site
is Classic only.

## Status: read this first

- **Not deployed anywhere public.** The launchpad has never run on mainnet. There is no Vara
  testnet in use; the only chain to test on is a local dev node.
- **Tested in the simulator only.** The contract suite (gtest) and the service unit tests pass.
  The full flow on a real node, the browser flows, the indexer's database migration and the
  Docker images were **not** run after the December 2026 changes. Treat every script in
  `devnet/` as unverified against the current contract until you have run it.
- **No external audit.** `docs/audit/audit-2026-12.md` is an internal AI-assisted review. It
  lists each finding, its fix and its test, and the risks accepted on purpose.
- **Never use real keys.** Local testing needs only the node's built-in dev accounts
  (`//Alice`, `//Bob`, `//Charlie`). Do not put a mainnet seed in any file or command here.

## Layout

| Path | What it is | Stack |
|---|---|---|
| `contracts/launchpad/launchpad` | The launchpad program (`app/src/{service,state,curve,wire}.rs`) and its gtests (`tests/`) | Rust 1.91.0, sails-rs 0.10.2, gstd 1.10 |
| `contracts/launchpad/vft` | The curve token (transfer-locked until graduation) | same |
| `contracts/launchpad/idl` | Generated interfaces; copies live in `devnet/idl`, `indexer/assets`, `voucher-server/idl` | |
| `contracts/fungible-token`, `contracts/meme-factory` | Classic contracts (older toolchain, unchanged here) | |
| `voucher-server` | Keeper (sends `Graduate` / `Unwind` / `Reconcile`) and free-gas voucher API | Node 22, TypeScript |
| `indexer` | Subsquid processor and GraphQL API | Node, Postgres |
| `frontend` | Next.js 16 app | pnpm |
| `pinata-proxy` | Image upload proxy (NestJS) | npm |
| `devnet` | Scripts for a local node: deploy, smoke test, mainnet deploy script | pnpm, tsx |
| `docs/audit`, `docs/plans`, `docs/staging.md` | Audit records, design, staging runbook | |

## How Curve Launch works (the parts worth attacking)

1. **Launch** spawns a token with constructor `NewLocked`. The launchpad is its only admin,
   minter and burner. While locked, a transfer must have the launchpad as sender or recipient.
2. **Buy / Sell** move along a constant-product curve with virtual reserves. A trade takes a
   per-launch lock; a trade whose token transfer times out is marked stuck and anyone can call
   `Reconcile`.
3. The last buy puts the launch in **Ready**. Anyone can call `Graduate`; each call runs one
   step: `WrapVara → FindOrCreatePair → ApproveToken → ApproveWvara → AddLiquidity → BurnLp →
   UnlockTransfers → RevokeMinter → RevokeBurner → RevokeAdmin → Settle → Done`.
4. **AddLiquidity** deposits only into an empty pair, at exactly `pool_vara / pool_tokens`.
5. **Settle** splits what the pool did not take (the graduation fee, less the 1 VARA pair fee)
   between the creator and the treasury.
6. A graduation that keeps failing can be **unwound** after `graduation_timeout_blocks`; the
   pool VARA comes back and holders sell back on the curve. A launch waiting in Ready is never
   unwound by time.

Invariants that must always hold:

- The program's balance is at least `TotalLiabilities` (escrows, fees, pending payouts).
- One launch can never spend another launch's wVARA (all launches share one wVARA balance).
- Before graduation no curve token is held by anyone but buyers and the launchpad.
- After graduation: the pair holds exactly `pool_vara` wVARA and `pool_tokens` tokens, the LP
  sits at the dead address, the launchpad holds no wVARA, no curve tokens and no token role.
- No state is a dead end: every launch can trade, graduate, be unwound, or is finished.

## Fast checks (no node needed)

```bash
# Contracts. First time only: build the RivrDEX and wVARA wasm the tests load (not committed).
cd contracts/launchpad
./scripts/build-vendor-wasm.sh          # clones vara-amm and awesome-sails into ../../vendor
cargo test --release                    # expect 66 tests, 0 failed
cargo clippy --release --all-targets    # expect no warnings
./scripts/wasm-hashes.sh --check        # deployable wasm matches wasm-hashes.txt

cd ../../voucher-server && pnpm install && pnpm typecheck && pnpm test   # 22 pass
cd ../indexer && npm ci && npm test                                      # 33 pass, 2 todo
cd ../pinata-proxy && npm ci && npm run build && npm test                # 30 pass
cd ../frontend && pnpm install && npx tsc --noEmit && pnpm build
```

`frontend`'s `pnpm lint` is broken on this branch (the Tailwind ESLint plugin does not load
under Tailwind 4); `tsc` errors of the form `TS2307 … .svg/.webp` disappear after one build.
gtest logs are very noisy: filter with `| grep -E "^test result|FAILED|panicked"`.

## Full local run (the test that still has to be done)

Needs the `gear` node binary 1.10.x, Node 22, pnpm, and Postgres if you run the indexer.

```bash
# 1. Build the deployable wasm and give the scripts their artifacts.
cd contracts/launchpad && cargo build --release
mkdir -p ../../devnet/wasm
cp target/wasm32-gear/release/{launchpad,tokenator_vft}.opt.wasm ../../devnet/wasm/
cp tests-wasm/*.opt.wasm ../../devnet/wasm/

# 2. Start a throwaway chain (own terminal). State is lost when it stops.
gear --dev --tmp --rpc-port 9944 --rpc-cors all

# 3. Deploy wVARA, the RivrDEX factory, the token code and the launchpad as //Alice.
cd devnet && pnpm install
pnpm run deploy        # writes devnet/deployed.json and frontend/.env.local

# 4. One launch end to end: launch → buy → sell → sell out → graduate → on-chain asserts.
pnpm smoke             # must print SMOKE OK
```

Then the services, each in its own terminal:

```bash
# Keeper + voucher API. Dev seeds are accepted only because the chain is a dev chain.
cd voucher-server && cp .env.example .env
#   LAUNCHPAD_ADDRESS=<launchpad from devnet/deployed.json>
#   ISSUER_SEED=//Bob        KEEPER_SEED=//Charlie      (must be two different accounts)
pnpm start             # GET http://localhost:4010/health → ok:true after the first keeper tick

# Frontend, already pointed at the local node by step 3.
cd frontend && pnpm dev   # http://localhost:3000, connect a wallet that holds //Alice
```

The indexer (`indexer/`, see its README and `.env.example`) needs Postgres, `RPC_ENDPOINT`
set to the local node and `LAUNCHPAD_PROGRAM` set to the launchpad id **before** its first
run: it records that id and refuses to start with a different one. Running it against a
`--dev` node has not been tried on this branch.

Known gaps in the local tooling, so you do not lose time on them:

- `devnet`'s `pnpm keeper` points at a file that does not exist. Use `voucher-server`.
- `devnet/src/gasless.ts` still posts the old unsigned voucher request; the server now wants
  `{ address, timestamp, signature }` and will answer 400. The message to sign is
  `Tokenator gas sponsorship\naddress: <0x + 64 hex public key>\ntimestamp: <unix ms>`.
- `devnet/src/deploy-mainnet.ts` is for mainnet only and refuses any other chain. Do not run it.

## What to verify by hand on the local node

| Check | Expected |
|---|---|
| Wallet-to-wallet `Vft.Transfer` of a curve token before graduation | Fails with `TransfersLocked` |
| `Factory.CreatePair` then `Pair.AddLiquidity` by a holder before graduation | Pair is created, the deposit fails, reserves stay (0, 0) |
| `Graduate` sent by an account that is not the keeper | Works; any account can drive every step |
| Stop the keeper, sell out a curve, wait past the timeout, call `Unwind` | `NotUnwindable`; `Graduate` still completes |
| `Graduate` with too little gas at each step, then with enough | Launch stays resumable, lock is released, ends Graduated |
| After graduation | Reserves equal `pool_vara` / `pool_tokens`; LP at the dead address; `Admins`, `Minters`, `Burners` empty; transfers open |
| `ClaimCreatorFees` after graduation | Pays trade fees plus the creator's half of the graduation fee |
| `POST /voucher` without a signature, with a stale timestamp, replayed, twice for one wallet | 400, 400, 409, 429 |
| Sponsored launch from a wallet with 0 VARA | Launch succeeds; the expired voucher is revoked by the sweeper later |
| `Launch` with a NUL byte in the description or a non-https link | Rejected (`BadDescription` / `LinkTooLong`) |
| More than `max_launches_per_day` launches in one day | `DailyLaunchLimit`; low-gas failed launches do not use up the limit |

## Where to attack

Past findings and their regression tests are in `docs/audit/audit-2026-12.md`,
`contracts/launchpad/launchpad/tests/audit2_poc.rs`, `hardening.rs` and `feedback.rs`. Good
places to push harder:

- **Message ordering and timeouts.** Every cross-program call can time out and its reply can
  arrive later; `handle_reply` books wVARA mints and burns. Two guards have no reproducing
  test: the re-wrap after a half-finished unwind and the wait for a pending wVARA reply.
- **The shared wVARA balance** (`wvara_expected`) across several launches graduating and
  unwinding at once.
- **The RivrDEX pair** (`vendor/vara-amm` after the build script): a pair that errors but
  keeps what it pulled, a pair left Busy, the factory replacing a pair mid-race.
- **Gas starvation** of any entry point at any gas value (see the scanning tests in
  `hardening.rs` for the technique).
- **Free launches**: the daily limit, the per-creator cooldown, the reserve
  (`min_free_balance`), the 10,000-launch cap.
- **The voucher server**: spending a voucher on calls other than `Launch`, budget and limit
  bypasses, the state file, `X-Forwarded-For` handling.
- **The indexer**: metadata that survives the contract's checks but breaks Postgres or the UI,
  events from programs other than the configured ones, query cost limits.
- **The frontend**: token names, symbols, links and images are attacker-controlled input.

Risks already known and accepted (do not report them as new): a day's free launch quota can be
used up by many wallets; curve tokens cannot be sent between wallets before graduation;
RivrDEX's pair admin can call `migrate_all_liquidity`; someone paying gas every block for the
whole timeout can force a graduation to fail and be unwound.

## Rules for changing this repo

- Run the fast checks for every part you touch, and add a test that fails without your fix.
- After any change to a contract's public interface: rebuild, copy
  `target/wasm32-gear/release/launchpad.idl` to `contracts/launchpad/idl`, `devnet/idl`,
  `indexer/assets` and `voucher-server/idl`, regenerate `frontend/src/lib/sails/launchpad.ts`
  (sails-js-cli 0.5.1; keep the class name `LaunchpadService` and the exported types), and run
  `scripts/wasm-hashes.sh`.
- `frontend/src/lib/sails/vft.idl` and `indexer/assets/coin.idl` are the Classic token
  interface. Do not overwrite them with the curve token's.
- Never panic after an `await` in the launchpad: state changes before the await are kept and a
  trap leaves locks set. Return an error instead; `on_trap` hooks only release locks.
- Keep the launchpad address in environment variables, never in code. Never commit seeds,
  `deployed*.json`, `.env` files or wasm.
- Do not deploy, push to `main` or `staging`, or touch production services without the owners
  asking for it.
