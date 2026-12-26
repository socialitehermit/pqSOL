#!/usr/bin/env bash
# Builds all Edgenet L1 programs as SBPFv3.
#
# Edgenet (Agave 5) rejects SBPF v0/v1/v2 at genesis, so every program must be
# built with the 3.1.14 driver + platform-tools v1.57 (--arch v3).
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

DRIVER="${SBF_DRIVER:-$HOME/.local/share/solana/install/active_release/bin/cargo-build-sbf}"
if [[ ! -x "$DRIVER" ]]; then
  DRIVER="$(command -v cargo-build-sbf)"
fi

build_one() {
  local crate="$1"
  shift
  local manifest="$DIR/$crate/Cargo.toml"
  local deploy_dir="$DIR/$crate/target/deploy"
  local src
  local elf="$deploy_dir/$crate.so"

  echo "== building $crate (SBPFv3) =="
  "$DRIVER" --arch v3 --tools-version v1.57 --manifest-path "$manifest" "$@"

  # cargo-build-sbf names the artifact after the lib target (underscores for
  # hyphenated package names). Always prefer that fresh artifact, then copy it
  # to the hyphenated <crate>.so name (e.g. edge-bridge.so).
  src="$deploy_dir/${crate//-/_}.so"
  [[ -f "$src" ]] || src="$elf"
  if [[ ! -f "$src" ]]; then
    echo "error: compiled ELF not found for $crate" >&2
    exit 1
  fi
  if [[ "$src" != "$elf" ]]; then
    cp -f "$src" "$elf"
  fi

  local flags
  flags="$(od -A n -t u4 -j 48 -N 4 "$elf" | tr -d ' ')"
  if [[ "$flags" != "3" ]]; then
    echo "error: $crate ELF e_flags=$flags (expected SBPFv3 e_flags=3)" >&2
    exit 1
  fi

  printf 'built %s (e_flags=%s, %d bytes)\n' \
    "$elf" "$flags" "$(stat -c %s "$elf")"
}

for crate in edge-bridge edge-amm edge-escrow edge-names pq-squads pq-stake-pool; do
  build_one "$crate" "$@"
done

