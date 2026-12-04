#!/usr/bin/env bash
# Builds the deployable wasm from clean with the pinned toolchain (rust-toolchain.toml), the
# committed Cargo.lock (--locked) and a pinned binaryen, and records the SHA-256 of each program
# and of the lockfile in wasm-hashes.txt. `--check` rebuilds and fails if the hashes differ, so
# anyone with the same inputs can confirm that an uploaded code id comes from this source.
#
# The gear wasm builder shells out to whatever `wasm-opt` is on PATH and, without one, only
# warns and ships an unoptimised file under the `.opt.wasm` name; different binaryen releases
# also produce different bytes. So the version is checked here, and a missing or different
# `wasm-opt` is a hard error (audit 2026-12-03, M-13).
set -euo pipefail
cd "$(dirname "$0")/.."
BINARYEN_VERSION=132
programs=(launchpad tokenator_vft classic_factory)

if ! command -v wasm-opt >/dev/null 2>&1; then
    echo "error: wasm-opt (binaryen $BINARYEN_VERSION) is not on PATH; install binaryen $BINARYEN_VERSION" >&2
    exit 1
fi
found=$(wasm-opt --version | sed -E 's/^wasm-opt version ([0-9]+).*/\1/')
if [[ "$found" != "$BINARYEN_VERSION" ]]; then
    echo "error: wasm-opt is binaryen $found, the hashes are pinned to binaryen $BINARYEN_VERSION" >&2
    exit 1
fi

rm -rf target/wasm32-gear
cargo clean --release -p launchpad -p tokenator-vft -p classic-factory >/dev/null 2>&1
cargo build --release --locked -p launchpad -p tokenator-vft -p classic-factory 2>&1 | tee /dev/stderr | grep -q "wasm-opt optimizations error" && {
    echo "error: the wasm builder could not run wasm-opt" >&2
    exit 1
}
out=$(
    for p in "${programs[@]}"; do
        (cd target/wasm32-gear/release && shasum -a 256 "$p.opt.wasm")
    done
    shasum -a 256 Cargo.lock
)
header="# sha256 of target/wasm32-gear/release/*.opt.wasm and Cargo.lock; rustc $(rustc --version | cut -d' ' -f2), binaryen $BINARYEN_VERSION, cargo build --release --locked; regenerate with scripts/wasm-hashes.sh"
echo "$header"
echo "$out"
if [[ "${1:-}" == "--check" ]]; then
    diff <(echo "$out") <(grep -v '^#' wasm-hashes.txt) && echo "hashes match wasm-hashes.txt"
else
    { echo "$header"; echo "$out"; } > wasm-hashes.txt
fi
