Third-party wasm used by the launchpad gtests (not committed; rebuild with `scripts/build-vendor-wasm.sh`):
- rivr_factory.opt.wasm / rivr_pair.opt.wasm: gear-foundation/vara-amm commit 262a01ae3f91edfda54706e10b9ab6bd3a42f917 (awesome-sails pinned to 1ec79913e969b75d016c63c4d78d8eb913eb13b9), Rust 1.91.0. These are built from public source, not read from mainnet (audit 2026-12-03, M-14).
- wvara.opt.wasm: gear-tech/awesome-sails commit 1ec79913e969b75d016c63c4d78d8eb913eb13b9 `tests/awesome-sails-test/app` (Vft + VftNativeExchange + VftMetadata), Rust 1.91.0. A test stand-in: mainnet wVARA is the bridge token (audit 2026-12-03, P3-09, H-04).

Each program is built from a copy of its own repository's committed `Cargo.lock` with `--locked` (no `sed`
edit; audit L0-02), except that the wVARA stand-in uses sails-rs 0.10.4: with 0.10.2 a burn does not pay its
VARA back. The bytes also depend on the absolute vendor directory, so two machines can build different
bytes from the same commits.

The code that runs on Vara mainnet (not committed either; `pnpm fetch:mainnet-wasm` in `devnet/` reads it
from chain storage, read-only, and checks each blob hashes to its code id):

| File | Mainnet program | Code id | sha256 |
|---|---|---|---|
| mainnet_wvara.wasm | wVARA 0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17 | 0x5b3bbfc1b40940103431bea530de275b4255820aad88b5876657f4d9e3a77af7 | 8db884721461c780863c300975d0a93e1939dc44d0c3f649984abbfb4ac542fc |
| mainnet_rivr_factory.wasm | RivrDEX factory 0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21 | 0xc30c5aacde3745a04922b9aa04986d963e68036449c50c133e08ae9c8e3e723f | 62357f8457bf42e41a463b931600edd89d24a92008887119f52dca32feaa42c7 |
| mainnet_rivr_pair.wasm | the code of all 18 pairs that factory has created | 0x8c0c03e478a0d73be8bfa6396cb2ba94eb06438d48d71a8416b7b3e17384d715 | f83332098ec6140ae7257688f2b2cc9fa35287b7eb4ee308615d0bd3a81b0242 |

`TOKENATOR_MAINNET_WASM=1 cargo test --release` runs the whole launchpad suite against these instead of
the source builds (`tests/common/mod.rs`; it refuses a blob whose code id is not the one above). Mainnet
wVARA is constructed with `New(0)` (network: mainnet, "Wrapped Vara"/"WVARA"/12 decimals) and gives
its deployer, ADMIN in the tests, its single admin, minter, burner and pauser roles. Its constructor sets
a 1 VARA minimum balance (wVARA then refuses a transfer that leaves a balance below it); live wVARA has
0, so the harness sets 0 (`pnpm fetch:mainnet-wasm` checks the live minimum balance and allowance expiry
are still 0 and 28 800 blocks).
