# Curve Launch — audit package

Scope, build, and how to reproduce every claim. First prepared 2026-10-19 on branch `feat/curve-launch`, as an uncommitted working tree. Updated 2026-12-04 to match the code after the 2026-12-03 audit fixes (`docs/audit-2026-12-03-fixes.md`; P2C-19 item 12). Design: `docs/plans/01-curve-launch.md` (v3; its changelog lists what was built differently).

## In scope

| Component | Path | Holds value? |
|---|---|---|
| Launchpad program | `contracts/launchpad/launchpad/app/src/` (`service.rs`, `state.rs`, `curve.rs`, `wire.rs`, `lib.rs`) | **Yes** — escrowed VARA, fees, pending payouts, operating reserve |
| Tokenator VFT (port to sails-rs 0.10.2, with a transfer lock until graduation) | `contracts/launchpad/vft/app/src/lib.rs` | Token balances |
| Voucher issuer + graduation keeper | `voucher-server/src/` | Issuer and keeper hot wallets |
| Indexer additions | `indexer/src/processing/launchpad/`, `indexer/src/types/launchpad.events.ts`, `indexer/src/server/` (GraphQL gateway), migrations `indexer/db/migrations/1792413001821-Data.js` and later | No |
| Frontend trade flow | `frontend/src/lib/sails/use-launchpad.ts`, `frontend/src/components/sections/tokens/curve/` | No |

Third party, used as-is and not reviewed by the team: RivrDEX Factory/Pair (`gear-foundation/vara-amm` commit `262a01ae3f91edfda54706e10b9ab6bd3a42f917`, built with awesome-sails `1ec79913e969b75d016c63c4d78d8eb913eb13b9`) and wVARA (`awesome-sails` VftNativeExchange, same commit). Both commits are pinned in `contracts/launchpad/scripts/build-vendor-wasm.sh`. Tests run against their real wasm, built from source. Reviewers may include them; their admin powers are listed in `threat-model.md`.

## Toolchain

- Rust 1.91.0 (pinned in `contracts/launchpad/rust-toolchain.toml`; 1.99 links gear 1.10 wasm with undefined `gr_*` symbols).
- binaryen 132 (`wasm-opt`) for the deployable wasm; `scripts/wasm-hashes.sh` refuses any other version.
- sails-rs `=0.10.2`, gstd/gtest `=1.10.0`. Release profile has `overflow-checks = true`.
- IDL v1 (parsed by sails-js 0.5.1 in the frontend, indexer and services).

## Reproduce

```bash
# third-party wasm used by the tests (commits pinned in the script)
cd contracts/launchpad && ./scripts/build-vendor-wasm.sh

cd contracts/launchpad && cargo test --release           # counts: docs/audit-2026-12-03-fixes.md §5
cd contracts/launchpad && ./scripts/wasm-hashes.sh --check  # deployable wasm matches wasm-hashes.txt
cd indexer && npm test
cd voucher-server && pnpm test && pnpm typecheck
cd pinata-proxy && npm run build && npm test

# live local node: Gear 2.1.1 dev node, see AGENTS.md "Full local run" (results: docs/audit-2026-12-03-fixes.md §5)
gear --dev --tmp --rpc-port 9944 --rpc-cors all
cd devnet && pnpm install && pnpm run deploy:local && pnpm smoke   # SMOKE OK
pnpm gasless   # needs voucher-server running; GASLESS OK
```

## Documents

- `threat-model.md`: actors, assets, trust boundaries, attack list with the control for each.
- `invariants.md`: what must always hold, and the test that checks it.
- `test-matrix.md`: every test, what it proves, and known gaps.
- `runbook.md`: deployment order, keys, monitoring, incident playbooks.
- `findings.md`: results of the internal adversarial pass (Phase 4) and their status (historical, 2026-10-19).
- `mainnet-audit-2026-10.md`: internal pre-mainnet audit and its remediation (historical, October 2026).
- `audit-2026-12.md`: internal end-to-end audit (historical, December 2026).
- `docs/audit-2026-12-03-fixes.md`: the 2026-12-03 audit findings and their fixes.
