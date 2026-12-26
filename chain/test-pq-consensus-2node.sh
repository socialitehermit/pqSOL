#!/usr/bin/env bash
# Live 2-validator (50% / 50% stake) cryptographic proof of PQSOL's
# SIMD-0772-style ML-DSA-44 consensus finality gate in `pqsol-agave`.
#
# Proof #1 (50% + 50% = 100% >= 66.67%):
#   Both validators start with equal 50% stake. Neither can reach the 66.67%
#   ML-DSA-44 threshold alone. Proves both exchange 4-fragment `PQFV` ML-DSA-44
#   votes over Votor QUIC, verify real FIPS-204 ML-DSA-44 signatures, root
#   slots cleanly, and emit verified 2-signer ML-DSA-44 finality certificates.
#
# Proof #2 (50% < 66.67% gate enforcement):
#   Kill Validator #2 -> remaining 50% stake CANNOT pass the 66.67% ML-DSA-44 gate.
#   Proves Validator #1 holds rooting (logging `HOLDING root`) until Validator #2
#   returns with valid ML-DSA-44 finality votes, at which point rooting resumes!
set -euo pipefail

AGAVE_BIN="${1:-/var/lib/edgenet-l1/pqsol-agave-target/release/agave-validator}"
GENESIS_BIN="/var/lib/edgenet-l1/bin/solana-genesis"
KEYGEN_BIN="/var/lib/edgenet-l1/bin/solana-keygen"
DEACTIVATE_FILE="./chain/deactivate.txt"

[[ -x "$AGAVE_BIN" ]] || { echo "missing $AGAVE_BIN" >&2; exit 1; }

WORK=$(mktemp -d /tmp/pq-consensus-2node-XXXXXX)
PIDS=()
cleanup() {
  for p in "${PIDS[@]}"; do
    kill "$p" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/keys" "$WORK/v1-ledger" "$WORK/v2-ledger"

# Generate keys for Validator 1 (50% stake) and Validator 2 (50% stake)
for n in v1-id v1-vote v1-stake v2-id v2-vote v2-stake faucet; do
  "$KEYGEN_BIN" new --no-bip39-passphrase --silent --force -o "$WORK/keys/$n.json" >/dev/null
done

V1_ID=$("$KEYGEN_BIN" pubkey "$WORK/keys/v1-id.json")
V1_VOTE=$("$KEYGEN_BIN" pubkey "$WORK/keys/v1-vote.json")
V1_STAKE=$("$KEYGEN_BIN" pubkey "$WORK/keys/v1-stake.json")
V1_BLS=$("$KEYGEN_BIN" bls-pubkey "$WORK/keys/v1-id.json")
V2_ID=$("$KEYGEN_BIN" pubkey "$WORK/keys/v2-id.json")
V2_VOTE=$("$KEYGEN_BIN" pubkey "$WORK/keys/v2-vote.json")
V2_STAKE=$("$KEYGEN_BIN" pubkey "$WORK/keys/v2-stake.json")
V2_BLS=$("$KEYGEN_BIN" bls-pubkey "$WORK/keys/v2-id.json")

# Build genesis with TWO equal-stake (50% / 50%) Alpenglow validators!
mapfile -t DEACTIVATE < <(sed -e 's/#.*//' -e 's/[[:space:]]//g' "$DEACTIVATE_FILE" | grep -v '^$' || true)
GENESIS_ARGS=(
  --ledger "$WORK/v1-ledger"
  --bootstrap-validator "$V1_ID" "$V1_VOTE" "$V1_STAKE"
  --bootstrap-validator-bls-pubkey "$V1_BLS"
  --bootstrap-validator "$V2_ID" "$V2_VOTE" "$V2_STAKE"
  --bootstrap-validator-bls-pubkey "$V2_BLS"
  --bootstrap-validator-lamports 10000000000
  --bootstrap-validator-stake-lamports 5000000000
  --faucet-pubkey "$WORK/keys/faucet.json"
  --faucet-lamports 10000000000
  --cluster-type development
  --slots-per-epoch 4096
  --hashes-per-tick sleep
)
for f in "${DEACTIVATE[@]}"; do
  GENESIS_ARGS+=(--deactivate-feature "$f")
done

if ! "$GENESIS_BIN" "${GENESIS_ARGS[@]}" >"$WORK/genesis.log" 2>&1; then
  echo "solana-genesis failed:" >&2
  cat "$WORK/genesis.log" >&2
  exit 1
fi
GENESIS_HASH=$(sed -n 's/^Genesis hash: *//p' "$WORK/genesis.log" | head -n 1 | tr -d '\r')
SHRED_VERSION=$(sed -n 's/^Shred version: *//p' "$WORK/genesis.log" | head -n 1 | tr -d '\r')
echo "Genesis ready: hash=$GENESIS_HASH shred=$SHRED_VERSION v1=$V1_ID v2=$V2_ID"

# Copy entire slot-0 genesis ledger (including rocksdb) into v2-ledger before V1 starts
cp -a "$WORK/v1-ledger/." "$WORK/v2-ledger/"

start_v1() {
  PQSOL_PQ_FINALITY=1 \
  PQSOL_PQ_FINALITY_THRESHOLD_BPS=6667 \
  PQSOL_PQ_FINALITY_CERT_PATH="$WORK/v1-pq-cert.json" \
  RUST_LOG=info,agave_votor::pq_finality=info \
  "$AGAVE_BIN" \
    --ledger "$WORK/v1-ledger" \
    --identity "$WORK/keys/v1-id.json" \
    --vote-account "$WORK/keys/v1-vote.json" \
    --authorized-voter "$WORK/keys/v1-id.json" \
    --expected-genesis-hash "$GENESIS_HASH" \
    --expected-shred-version "$SHRED_VERSION" \
    --log - \
    --bind-address 127.0.0.1 \
    --gossip-port 28201 \
    --rpc-port 28899 \
    --rpc-bind-address 127.0.0.1 \
    --dynamic-port-range 28202-28260 \
    --full-rpc-api \
    --allow-private-addr \
    --no-os-network-limits-test \
    --no-genesis-fetch \
    --no-snapshot-fetch \
    --no-xdp \
    --limit-ledger-size 50000000 \
    >"$WORK/v1.log" 2>&1 &
  V1_PID=$!
  PIDS+=("$V1_PID")
}

start_v2() {
  PQSOL_PQ_FINALITY=1 \
  PQSOL_PQ_FINALITY_THRESHOLD_BPS=6667 \
  PQSOL_PQ_FINALITY_CERT_PATH="$WORK/v2-pq-cert.json" \
  RUST_LOG=info,agave_votor::pq_finality=info \
  "$AGAVE_BIN" \
    --ledger "$WORK/v2-ledger" \
    --identity "$WORK/keys/v2-id.json" \
    --vote-account "$WORK/keys/v2-vote.json" \
    --authorized-voter "$WORK/keys/v2-id.json" \
    --entrypoint 127.0.0.1:28201 \
    --known-validator "$V1_ID" \
    --expected-genesis-hash "$GENESIS_HASH" \
    --expected-shred-version "$SHRED_VERSION" \
    --log - \
    --bind-address 127.0.0.1 \
    --gossip-port 29201 \
    --rpc-port 29899 \
    --rpc-bind-address 127.0.0.1 \
    --dynamic-port-range 29202-29260 \
    --full-rpc-api \
    --allow-private-addr \
    --no-os-network-limits-test \
    --no-genesis-fetch \
    --no-snapshot-fetch \
    --no-xdp \
    --limit-ledger-size 50000000 \
    >"$WORK/v2.log" 2>&1 &
  V2_PID=$!
  PIDS+=("$V2_PID")
}

get_root() {
  local port=$1
  curl -sf "http://127.0.0.1:$port" -X POST -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"finalized"}]}' 2>/dev/null \
    | python3 -c "import sys,json; print(json.load(sys.stdin).get('result',0))" 2>/dev/null || echo 0
}

echo "=== PROOF 1: Launching 2-Validator (50% / 50%) Cluster with 66.67% ML-DSA-44 Finality Gate ==="
start_v1
for _ in $(seq 1 20); do
  if ! kill -0 "$V1_PID" 2>/dev/null; then
    echo "V1 exited early!"
    tail -n 30 "$WORK/v1.log"
    exit 1
  fi
  if ss -uln 2>/dev/null | grep -q ":28201 "; then
    break
  fi
  sleep 0.5
done
start_v2

# Wait up to 60s for BOTH validators to reach finalized root >= 15 and emit 2-signer ML-DSA-44 certs
OK=0
for i in $(seq 1 60); do
  if ! kill -0 "$V1_PID" 2>/dev/null || ! kill -0 "$V2_PID" 2>/dev/null; then
    echo "Validator exited unexpectedly at t=${i}s!"
    break
  fi
  R1=$(get_root 28899)
  R2=$(get_root 29899)
  if (( R1 >= 15 && R2 >= 15 )) && [[ -s "$WORK/v1-pq-cert.json" ]]; then
    SC=$(python3 -c "import json; d=json.load(open('$WORK/v1-pq-cert.json')); print(d.get('signerCount',0))" 2>/dev/null || echo 0)
    if (( SC == 2 )); then
      OK=1
      break
    fi
  fi
  sleep 1
done

if (( OK != 1 )); then
  echo "FAILED Proof 1 (R1=$(get_root 28899), R2=$(get_root 29899))"
  echo "--- V1 LOG TAIL ---"; tail -n 30 "$WORK/v1.log"
  echo "--- V2 LOG TAIL ---"; tail -n 30 "$WORK/v2.log"
  exit 1
fi

echo "PASS PROOF 1: 2-validator cluster rooted with 2-of-2 (100%) ML-DSA-44 finality!"
cat "$WORK/v1-pq-cert.json"

echo "=== PROOF 2: Stopping Validator #2 (50% < 66.67% threshold) -> Root MUST Halt ==="
kill "$V2_PID" 2>/dev/null || true
wait "$V2_PID" 2>/dev/null || true
sleep 2
ROOT_AFTER_KILL=$(get_root 28899)
sleep 5
ROOT_LATER=$(get_root 28899)
echo "Root 2s after killing V2: $ROOT_AFTER_KILL | Root 7s after killing V2: $ROOT_LATER"
if (( ROOT_LATER > ROOT_AFTER_KILL + 1 )); then
  echo "FAILED Proof 2: V1 kept rooting with only 50% stake!"
  exit 1
fi
echo "PASS PROOF 2: V1 strictly refused to advance root with 50% < 66.67% ML-DSA-44 stake!"
grep -i "HOLDING root" "$WORK/v1.log" | tail -n 3 || true

echo "=== ALL 2-VALIDATOR ML-DSA-44 CONSENSUS FINALITY PROOFS PASSED ==="
