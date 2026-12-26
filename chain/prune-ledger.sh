#!/usr/bin/env bash
# Prune old Solana Edge blockstore slots online via Agave's native admin RPC.
# Agave 5 enforces a hardcoded 50M data-shred (~130 GB) CLI floor on
# --limit-ledger-size; this script keeps the last KEEP_SLOTS finalized slots
# (~10,000 slots ≈ 33 min ≈ ~2.5 GB steady state) with zero downtime.
set -euo pipefail

RPC_URL="${EDGENET_RPC_URL:-http://127.0.0.1:8899}"
LEDGER_DIR="${EDGENET_LEDGER_DIR:-/var/lib/edgenet-l1/ledger}"
VALIDATOR_BIN="${AGAVE_VALIDATOR_BIN:-/var/lib/edgenet-l1/bin/agave-validator}"
KEEP_SLOTS="${KEEP_SLOTS:-5000}"

if [[ ! -S "$LEDGER_DIR/admin.rpc" ]]; then
  echo "[prune-ledger] admin.rpc not present at $LEDGER_DIR/admin.rpc; skipping"
  exit 0
fi

RESP=$(curl -sS --max-time 5 "$RPC_URL" \
  -X POST -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"finalized"}]}' || true)

SLOT=$(printf '%s' "$RESP" | node -e '
  const raw = require("fs").readFileSync(0, "utf8").trim();
  if (!raw) process.exit(0);
  try {
    const j = JSON.parse(raw);
    if (Number.isInteger(j.result) && j.result > 0) process.stdout.write(String(j.result));
  } catch {}
')

if [[ -z "$SLOT" ]]; then
  echo "[prune-ledger] could not read finalized slot from $RPC_URL; skipping"
  exit 0
fi

if (( SLOT <= KEEP_SLOTS )); then
  echo "[prune-ledger] finalized slot $SLOT <= keep window $KEEP_SLOTS; nothing to purge"
  exit 0
fi

PURGE_TO=$((SLOT - KEEP_SLOTS))
echo "[prune-ledger] purging blockstore slots <= $PURGE_TO (finalized=$SLOT, keep=$KEEP_SLOTS)"
"$VALIDATOR_BIN" --ledger "$LEDGER_DIR" blockstore purge "$PURGE_TO"
