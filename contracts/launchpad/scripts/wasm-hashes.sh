#!/usr/bin/env bash
# Builds the deployable wasm with the pinned toolchain (rust-toolchain.toml), the committed
# Cargo.lock (--locked) and binaryen 132, and records in wasm-hashes.txt the SHA-256 of each
# program, its Vara code id (blake2b-256 of the same bytes) and the SHA-256 of Cargo.lock.
# `--check` rebuilds and fails unless the result equals wasm-hashes.txt, so anyone with the same
# inputs can confirm that an uploaded code id comes from this source. CI runs `--check` on every
# change under contracts/ and on each release tag (.github/workflows/contracts-wasm.yml).
# The built files and their hashes are copied to target/deploy/; deploy those (or a release's
# assets).
#
# What the bytes depend on, and how each input is fixed (audit 2026-12-03, M-13):
# - rustc: the channel in rust-toolchain.toml. Any other rustc is an error here.
# - binaryen: the gear wasm builder runs whatever `wasm-opt` is on PATH and, without one, only
#   warns and ships an unoptimised file under the `.opt.wasm` name; releases differ in output.
#   Anything but binaryen 132 is an error here.
# - crate versions: the builder compiles each program in a generated project
#   (target/release/build/<package>-<hash>/out) that never sees the workspace Cargo.lock; it only
#   copies a Cargo.lock lying next to the program's own Cargo.toml and otherwise resolves every
#   crate afresh from crates.io. launchpad/, vft/ and classic-factory/ therefore hold a symlink to
#   ../Cargo.lock, and after the build every crate in each generated lockfile is checked against
#   Cargo.lock.
# - the absolute path of the sources: the generated project depends on the program by absolute
#   path, cargo hashes that path into the crate metadata of every workspace crate, and the hashes
#   change the order of code and data in the wasm. The same commit built in two directories gives
#   different bytes. So the workspace is copied to BUILD_DIR, the same absolute path on every
#   host, and built there. CARGO_HOME and the checkout's own path do not matter.
#   `--remap-path-prefix` does not remove this (re-check M-13, tried on 2026-12-05 with rustc
#   1.91.0 and binaryen 132): the gear wasm builder drops RUSTFLAGS and CARGO_ENCODED_RUSTFLAGS
#   before it builds the wasm, and the same remap passed as CARGO_TARGET_WASM32V1_NONE_RUSTFLAGS
#   left the bytes unchanged in both /tmp/tokenator-wasm-build and another directory, which
#   still differed from each other. The path enters through cargo's crate metadata hash, which no
#   stable flag trims. Keep BUILD_DIR fixed.
set -euo pipefail
cd "$(dirname "$0")/.."
BINARYEN_VERSION=132
BUILD_DIR=/tmp/tokenator-wasm-build # not configurable: it is an input of the hashes
programs=(launchpad tokenator_vft classic_factory) # wasm file names
packages=(launchpad tokenator-vft classic-factory) # their cargo packages
dirs=(launchpad vft classic-factory)               # and directories

die() { echo "error: $*" >&2; exit 1; }
check=false
case "${1:-}" in
    "") ;;
    --check) check=true ;;
    *) die "usage: $0 [--check]" ;;
esac

command -v wasm-opt >/dev/null 2>&1 || die "wasm-opt (binaryen $BINARYEN_VERSION) is not on PATH; install binaryen $BINARYEN_VERSION"
found=$(wasm-opt --version | sed -E 's/^wasm-opt version ([0-9]+).*/\1/')
[[ "$found" == "$BINARYEN_VERSION" ]] || die "wasm-opt is binaryen $found, the hashes are pinned to binaryen $BINARYEN_VERSION"
channel=$(sed -nE 's/^channel *= *"([^"]+)".*/\1/p' rust-toolchain.toml)
rustc_version=$(rustc --version | cut -d' ' -f2)
[[ "$rustc_version" == "$channel" ]] || die "rustc is $rustc_version, rust-toolchain.toml pins $channel (RUSTUP_TOOLCHAIN or a +toolchain overrides it)"
command -v python3 >/dev/null 2>&1 || die "python3 is needed for the blake2b-256 code ids"
command -v rsync >/dev/null 2>&1 || die "rsync is needed to copy the workspace to $BUILD_DIR"
for d in "${dirs[@]}"; do
    cmp -s Cargo.lock "$d/Cargo.lock" || die "$d/Cargo.lock must be a symlink to ../Cargo.lock: the wasm builder takes the program's crate versions from it"
done
if command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$@"; }; else sha256() { shasum -a 256 "$@"; }; fi
code_id() { python3 -I -c 'import hashlib, sys; print("0x" + hashlib.blake2b(open(sys.argv[1], "rb").read(), digest_size=32).hexdigest())' "$1"; }
lock_entries() { # Cargo.lock -> one sorted "name version source" line per package
    awk '/^\[\[package\]\]/ { if (n != "") print n, v, s; n = v = s = "" }
         /^name = / { n = $3 } /^version = / { v = $3 } /^source = / { s = $3 }
         END { if (n != "") print n, v, s }' "$1" | tr -d '"' | LC_ALL=C sort -u
}

# One build at a time in BUILD_DIR, always from an empty target directory.
mkdir "$BUILD_DIR.lock" 2>/dev/null || die "$BUILD_DIR.lock exists: another build is running (remove it if none is)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" "$BUILD_DIR.lock"' EXIT
src=$(pwd)
mkdir -p "$BUILD_DIR"
rsync -a --delete --exclude /target/ --exclude '/tests-wasm/*.wasm' --exclude .binpath "$src/" "$BUILD_DIR/"
cd "$BUILD_DIR"
# Paths are passed as written: on macOS /tmp is a symlink to /private/tmp, and cargo would take the
# resolved working directory, not the path Linux sees. Checked below on the generated manifests.
manifest="$BUILD_DIR/Cargo.toml"
export CARGO_TARGET_DIR="$BUILD_DIR/target"
wasm_dir="$CARGO_TARGET_DIR/wasm32-gear/release"
rm -rf "$CARGO_TARGET_DIR"
cargo build --manifest-path "$manifest" --release --locked -p launchpad -p tokenator-vft -p classic-factory 2>&1 | tee "$tmp/build.log" >&2
if grep -q "wasm-opt optimizations error" "$tmp/build.log"; then die "the wasm builder could not run wasm-opt"; fi

# The generated project of each program must have used exactly the crates of Cargo.lock.
lock_entries Cargo.lock >"$tmp/workspace.lock"
for i in "${!packages[@]}"; do
    pkg=${packages[$i]}
    inner=()
    for f in "$CARGO_TARGET_DIR/release/build/$pkg"-*/out/Cargo.lock; do
        if [[ "$f" =~ /$pkg-[0-9a-f]{16}/out/Cargo\.lock$ ]]; then inner+=("$f"); fi
    done
    [[ ${#inner[@]} -eq 1 ]] || die "expected one generated Cargo.lock for $pkg, found ${#inner[@]}"
    grep -qF "path = \"$BUILD_DIR/${dirs[$i]}\"" "${inner[0]%.lock}.toml" || die "$pkg was not built from $BUILD_DIR/${dirs[$i]} (see ${inner[0]%.lock}.toml); the hashes depend on that path"
    extra=$(lock_entries "${inner[0]}" | grep -v "^$pkg-wasm " | LC_ALL=C comm -23 - "$tmp/workspace.lock")
    [[ -z "$extra" ]] || die "$pkg was built with crates that are not in Cargo.lock:"$'\n'"$extra"
    [[ -f "$wasm_dir/${programs[$i]}.opt.wasm" ]] || die "$wasm_dir/${programs[$i]}.opt.wasm was not built"
done

{
    echo "# sha256 of the deployable wasm and of Cargo.lock; rustc $rustc_version, binaryen $BINARYEN_VERSION, cargo build --release --locked in $BUILD_DIR; regenerate with scripts/wasm-hashes.sh"
    for p in "${programs[@]}"; do echo "# code id (blake2b-256) $(code_id "$wasm_dir/$p.opt.wasm")  $p.opt.wasm"; done
    for p in "${programs[@]}"; do (cd "$wasm_dir" && sha256 "$p.opt.wasm"); done
    sha256 Cargo.lock
} >"$tmp/hashes"
cd "$src"
rm -rf target/deploy
mkdir -p target/deploy
for p in "${programs[@]}"; do cp "$wasm_dir/$p.opt.wasm" target/deploy/; done
cp "$tmp/hashes" target/deploy/wasm-hashes.txt
cat "$tmp/hashes"
if $check; then
    diff wasm-hashes.txt "$tmp/hashes" >&2 || die "the build differs from wasm-hashes.txt (< committed, > this build)"
    echo "hashes match wasm-hashes.txt; the wasm is in target/deploy/"
else
    cp "$tmp/hashes" wasm-hashes.txt
    echo "wrote wasm-hashes.txt; the wasm is in target/deploy/"
fi
