#!/usr/bin/env bash
# Builds the third-party wasm the launchpad gtests load (RivrDEX factory and pair, wVARA) into
# tests-wasm/. They are not committed; run this once on a fresh clone, then `cargo test --release`.
# VENDOR_DIR (default ../../vendor) holds the checkouts; TESTS_WASM_DIR (default tests-wasm) gets
# the wasm. The bytes depend on the absolute path of VENDOR_DIR (see wasm-hashes.sh for why), so
# two checkouts build working but different test binaries.
set -euo pipefail
cd "$(dirname "$0")/.."
VARA_AMM_REV=262a01ae3f91edfda54706e10b9ab6bd3a42f917
AWESOME_SAILS_REV=1ec79913e969b75d016c63c4d78d8eb913eb13b9 # full hash: a short one is not a pin (audit 2026-12-03, L0-04)
AWESOME_SAILS_URL=https://github.com/gear-tech/awesome-sails
TOOLCHAIN=1.91.0
# The wVARA stand-in's sails-rs. awesome-sails' own Cargo.lock holds 0.10.2, whose generated service
# code drops the value of a reply whose result is `()` (sails-macros-core 0.10.4 sends it), so its
# VftNativeExchange would not pay VARA back and the launchpad's unwind tests fail. The tests have
# always run against a 0.10.4 build.
WVARA_SAILS_RS=0.10.4
vendor="${VENDOR_DIR:-../../vendor}"
out="${TESTS_WASM_DIR:-tests-wasm}"
mkdir -p "$vendor" "$out"

die() { echo "error: $*" >&2; exit 1; }

checkout() { # url dir rev
    [[ -d "$2/.git" ]] || git clone --quiet "$1" "$2"
    git -C "$2" fetch --quiet origin
    git -C "$2" checkout --quiet --force "$3"
    [[ "$(git -C "$2" rev-parse HEAD)" == "$3" ]] || die "$2 is not at $3"
}

checkout https://github.com/gear-foundation/vara-amm.git "$vendor/vara-amm" "$VARA_AMM_REV"
checkout "$AWESOME_SAILS_URL.git" "$vendor/awesome-sails" "$AWESOME_SAILS_REV"
amm="$vendor/vara-amm/contracts"
sails="$vendor/awesome-sails"

lock_entries() { # Cargo.lock -> one sorted "name version source" line per package
    awk '/^\[\[package\]\]/ { if (n != "") print n, v, s; n = v = s = "" }
         /^name = / { n = $3 } /^version = / { v = $3 } /^source = / { s = $3 }
         END { if (n != "") print n, v, s }' "$1" | tr -d '"' | LC_ALL=C sort -u
}
check_awesome_sails() { # Cargo.lock: every awesome-sails package must come from AWESOME_SAILS_REV
    local found
    found=$(lock_entries "$1" | awk -v url="git+$AWESOME_SAILS_URL" 'index($3, url) == 1')
    [[ -n "$found" ]] || die "$1 has no awesome-sails package; the pin cannot be checked"
    if grep -v -E "#$AWESOME_SAILS_REV\$" <<<"$found" >&2; then
        die "$1: the awesome-sails packages above are not at $AWESOME_SAILS_REV"
    fi
}

# The pin (audit 2026-12-03, L0-02). vara-amm declares awesome-sails as `git = ..., version =
# "0.2.0"` with no rev; its committed Cargo.lock holds it at AWESOME_SAILS_REV. The gear wasm builder
# compiles each program in a generated project that ignores the workspace Cargo.lock and only copies
# a Cargo.lock lying next to the program's own Cargo.toml; without one it resolves awesome-sails to
# master, which no longer builds vara-amm. So each program gets a copy of its workspace's committed
# lockfile, the workspace builds with --locked, and every generated lockfile is checked afterwards.
# Nothing upstream is edited, so nothing can silently fail to match.
seed_lock() { # workspace dir, program dir relative to it
    if git -C "$1" ls-files --error-unmatch "$2/Cargo.lock" >/dev/null 2>&1; then
        die "$1/$2 now ships its own Cargo.lock; check it pins what this script expects, then drop the copy"
    fi
    cp "$1/Cargo.lock" "$1/$2/Cargo.lock"
}
check_generated() { # workspace dir, cargo package: its one generated lockfile uses only workspace crates
    local inner=() f extra
    for f in "$1"/target/release/build/"$2"-*/out/Cargo.lock; do
        if [[ "$f" =~ /$2-[0-9a-f]{16}/out/Cargo\.lock$ ]]; then inner+=("$f"); fi
    done
    [[ ${#inner[@]} -eq 1 ]] || die "expected one generated Cargo.lock for $2, found ${#inner[@]}"
    extra=$(lock_entries "${inner[0]}" | grep -v "^$2-wasm " | LC_ALL=C comm -23 - <(lock_entries "$1/Cargo.lock"))
    [[ -z "$extra" ]] || die "$2 was built with crates that are not in $1/Cargo.lock:"$'\n'"$extra"
    echo "${inner[0]}"
}

check_awesome_sails "$amm/Cargo.lock"
seed_lock "$amm" factory
seed_lock "$amm" pair
(cd "$sails" && cargo "+$TOOLCHAIN" update --quiet -p sails-rs --precise "$WVARA_SAILS_RS")
seed_lock "$sails" tests/awesome-sails-test/app

# Clean builds of the programs, so each has exactly one generated project to check.
(cd "$amm" && cargo "+$TOOLCHAIN" clean --release -p factory -p pair >/dev/null 2>&1 || true)
(cd "$sails" && cargo "+$TOOLCHAIN" clean --release -p awesome-sails-test-app >/dev/null 2>&1 || true)
(cd "$amm" && cargo "+$TOOLCHAIN" build --release --locked)
(cd "$sails" && cargo "+$TOOLCHAIN" build --release --locked -p awesome-sails-test-app)

check_awesome_sails "$amm/Cargo.lock"
for program in factory pair; do
    generated=$(check_generated "$amm" "$program")
    check_awesome_sails "$generated"
done
generated=$(check_generated "$sails" awesome-sails-test-app)
used=$(lock_entries "$generated" | awk '$1 == "sails-rs" { print $2 }')
[[ "$used" == "$WVARA_SAILS_RS" ]] || die "the wVARA build used sails-rs ${used:-none}, not $WVARA_SAILS_RS"
echo "awesome-sails is $AWESOME_SAILS_REV in vara-amm and in the factory and pair builds; every program used its workspace's Cargo.lock; wVARA used sails-rs $WVARA_SAILS_RS"

cp "$amm/target/wasm32-gear/release/factory.opt.wasm" "$out/rivr_factory.opt.wasm"
cp "$amm/target/wasm32-gear/release/pair.opt.wasm" "$out/rivr_pair.opt.wasm"
cp "$sails/target/wasm32-gear/release/awesome_sails_test_app.opt.wasm" "$out/wvara.opt.wasm"
shasum -a 256 "$out"/*.opt.wasm
