#!/usr/bin/env bash
# Builds the third-party wasm the launchpad gtests load (RivrDEX factory and pair, wVARA) into
# tests-wasm/. They are not committed; run this once on a fresh clone, then `cargo test --release`.
set -euo pipefail
cd "$(dirname "$0")/.."
VARA_AMM_REV=262a01ae3f91edfda54706e10b9ab6bd3a42f917
AWESOME_SAILS_REV=1ec79913e969b75d016c63c4d78d8eb913eb13b9 # full hash: a short one is not a pin (audit 2026-12-03, L0-04)
TOOLCHAIN=1.91.0
vendor="${VENDOR_DIR:-../../vendor}"
mkdir -p "$vendor" tests-wasm

checkout() { # url dir rev
    [[ -d "$2/.git" ]] || git clone --quiet "$1" "$2"
    git -C "$2" fetch --quiet origin
    git -C "$2" checkout --quiet --force "$3"
}

checkout https://github.com/gear-foundation/vara-amm.git "$vendor/vara-amm" "$VARA_AMM_REV"
checkout https://github.com/gear-tech/awesome-sails.git "$vendor/awesome-sails" "$AWESOME_SAILS_REV"

# vara-amm tracks awesome-sails by version; pin it to the revision the wVARA build uses.
sed -i.bak -E "s|(awesome-sails[a-z-]* = \{ git = \"https://github.com/gear-tech/awesome-sails\"), version = \"[^\"]*\"|\1, rev = \"$AWESOME_SAILS_REV\"|" "$vendor/vara-amm/contracts/Cargo.toml"
rm -f "$vendor/vara-amm/contracts/Cargo.toml.bak"

(cd "$vendor/vara-amm/contracts" && cargo "+$TOOLCHAIN" build --release)
(cd "$vendor/awesome-sails" && cargo "+$TOOLCHAIN" build --release -p awesome-sails-test-app)

cp "$vendor/vara-amm/contracts/target/wasm32-gear/release/factory.opt.wasm" tests-wasm/rivr_factory.opt.wasm
cp "$vendor/vara-amm/contracts/target/wasm32-gear/release/pair.opt.wasm" tests-wasm/rivr_pair.opt.wasm
cp "$vendor/awesome-sails/target/wasm32-gear/release/awesome_sails_test_app.opt.wasm" tests-wasm/wvara.opt.wasm
shasum -a 256 tests-wasm/*.opt.wasm
