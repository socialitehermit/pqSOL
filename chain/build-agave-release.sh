#!/usr/bin/env bash
# Build pinned Agave 5 binaries for Edgenet L1 from the unmodified archive source.
#
# Source: /var/lib/edgenet-archive/agave-4a6dd2f873daba301e5e67733742a0cde7295a42
# Builds: solana-genesis, agave-validator (native Linux io_uring intact), solana-keygen
# Installs into: /var/lib/edgenet-l1/bin/
set -euo pipefail

AGAVE_SRC="${AGAVE_SRC_DIR:-/var/lib/edgenet-archive/agave-4a6dd2f873daba301e5e67733742a0cde7295a42}"
WARM_CARGO_HOME="${EDGENET_CARGO_HOME:-/var/lib/edgenet-archive/restore-build/work/cargo}"
BASE_DIR="${EDGENET_L1_HOME:-/var/lib/edgenet-l1}"
BIN_DIR="$BASE_DIR/bin"
TARGET_DIR="${CARGO_TARGET_DIR:-$BASE_DIR/target}"

MIN_DISK_GIB=35
MIN_RAM_GIB=12

log() { printf '[build-agave-release] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

check_free_disk() {
    local path=$1
    local avail_kb need_kb
    avail_kb=$(df -Pk "$path" | awk 'NR == 2 { print $4 }')
    need_kb=$((MIN_DISK_GIB * 1024 * 1024))
    if [[ -z $avail_kb || ! $avail_kb =~ ^[0-9]+$ ]]; then
        die "unable to determine free disk space for $path"
    fi
    if (( avail_kb < need_kb )); then
        die "insufficient free disk on $path: $((avail_kb / 1024 / 1024)) GiB available, need >= ${MIN_DISK_GIB} GiB"
    fi
    log "disk check OK for $path: $((avail_kb / 1024 / 1024)) GiB available"
}

check_available_ram() {
    local avail_kb need_kb
    avail_kb=$(awk '/^MemAvailable:/ { print $2; exit }' /proc/meminfo)
    need_kb=$((MIN_RAM_GIB * 1024 * 1024))
    if [[ -z $avail_kb || ! $avail_kb =~ ^[0-9]+$ ]]; then
        die "unable to determine MemAvailable from /proc/meminfo"
    fi
    if (( avail_kb < need_kb )); then
        die "insufficient available RAM: $((avail_kb / 1024 / 1024)) GiB available, need >= ${MIN_RAM_GIB} GiB"
    fi
    log "RAM check OK: $((avail_kb / 1024 / 1024)) GiB available"
}

command -v cargo >/dev/null 2>&1 || die "cargo not found in PATH"
[[ -d $AGAVE_SRC ]] || die "Agave source directory not found: $AGAVE_SRC"
[[ -f $AGAVE_SRC/Cargo.toml && -f $AGAVE_SRC/Cargo.lock ]] || die "Agave workspace manifest/lockfile missing in $AGAVE_SRC"
[[ -d $WARM_CARGO_HOME ]] || die "warm CARGO_HOME not found: $WARM_CARGO_HOME"
[[ -w $WARM_CARGO_HOME ]] || die "warm CARGO_HOME is not writable by $(id -un): $WARM_CARGO_HOME"

mkdir -p "$BIN_DIR" "$TARGET_DIR"
check_free_disk "$BASE_DIR"
check_free_disk "$TARGET_DIR"
check_available_ram

# Agave Cargo.toml requires rust-version = "1.99.1" and rust-toolchain.toml pins
# 1.99.1, but genesis/validator/keygen use no nightly features. Prefer an
# installed 1.99.1 toolchain; otherwise use the installed stable toolchain
# offline with --ignore-rust-version instead of forcing a rustup download.
# Callers may still override with RUSTUP_TOOLCHAIN.
if [[ -z ${RUSTUP_TOOLCHAIN:-} ]] && command -v rustup >/dev/null 2>&1; then
    if rustup toolchain list 2>/dev/null | grep -q '^1\.99\.1'; then
        export RUSTUP_TOOLCHAIN=1.99.1
        log "using installed Rust toolchain 1.99.1"
    elif rustup toolchain list 2>/dev/null | grep -q '^stable'; then
        export RUSTUP_TOOLCHAIN=stable
        log "WARNING: Rust 1.99.1 not installed; using stable ($(RUSTUP_TOOLCHAIN=stable rustc --version)) with --ignore-rust-version"
    fi
fi

export CARGO_HOME="$WARM_CARGO_HOME"
export CARGO_TARGET_DIR="$TARGET_DIR"
export CARGO_INCREMENTAL=0
export CARGO_TERM_COLOR=always

cd "$AGAVE_SRC"

# solana-genesis has default feature "agave-unstable-api" which enables its bin target.
# agave-validator ships the single default binary. solana-keygen is built without
# default features (remote-wallet-hidraw) so it only needs the local key operations
# used by init-genesis.sh (new, pubkey, bls-pubkey).
log "building solana-genesis (release)"
cargo build --release --locked --ignore-rust-version -p solana-genesis

log "building agave-validator (release)"
cargo build --release --locked --ignore-rust-version -p agave-validator

log "building solana-keygen (release, no default features)"
cargo build --release --locked --ignore-rust-version --no-default-features -p solana-keygen

for bin in solana-genesis agave-validator solana-keygen; do
    [[ -x "$TARGET_DIR/release/$bin" ]] || die "expected built binary missing: $TARGET_DIR/release/$bin"
    install -m 0755 "$TARGET_DIR/release/$bin" "$BIN_DIR/$bin"
done

log "installed binaries into $BIN_DIR"
"$BIN_DIR/solana-genesis" --version
"$BIN_DIR/agave-validator" --version
"$BIN_DIR/solana-keygen" --version

genesis_help=$("$BIN_DIR/solana-genesis" --help 2>&1)
grep -q -- '--bootstrap-validator-bls-pubkey' <<<"$genesis_help" \
    || die "installed solana-genesis is missing --bootstrap-validator-bls-pubkey"
validator_help=$("$BIN_DIR/agave-validator" --help 2>&1)
grep -q -- '--full-rpc-api' <<<"$validator_help" \
    || die "installed agave-validator is missing --full-rpc-api"
log "build complete"

