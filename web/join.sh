#!/usr/bin/env bash
# PQSOL mainnet-0 node installer: non-voting full/RPC node (default) or voting validator.
# Verified network constants (override via environment):
#   PQSOL_ENTRYPOINT, PQSOL_KNOWN_VALIDATOR, PQSOL_EXPECTED_GENESIS_HASH,
#   PQSOL_EXPECTED_SHRED_VERSION, PQSOL_AGAVE_COMMIT, PQSOL_AGAVE_REPO, PQSOL_BIN_DIR
set -euo pipefail

AGAVE_VERSION="5.0.0-alpha.2"
ENTRYPOINT="${PQSOL_ENTRYPOINT:-pqsol.xyz:8201}"
KNOWN_VALIDATOR="${PQSOL_KNOWN_VALIDATOR:-CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb}"
EXPECTED_GENESIS_HASH="${PQSOL_EXPECTED_GENESIS_HASH:-AeEAq1ohxb3xFWMaiBaQx5fSkk7ptjsNd8w68sLE6Dsa}"
EXPECTED_SHRED_VERSION="${PQSOL_EXPECTED_SHRED_VERSION:-58158}"
AGAVE_COMMIT="${PQSOL_AGAVE_COMMIT:-e06f5f3c071417afe930072b3552606fe4b0cddf}"
AGAVE_REPO="${PQSOL_AGAVE_REPO:-https://github.com/socialitehermit/pqsol-agave.git}"
AGAVE_SRC="${PQSOL_AGAVE_SRC:-/opt/pqsol/agave-${AGAVE_COMMIT}}"
BIN_DIR="${PQSOL_BIN_DIR:-/usr/local/bin}"
SERVICE_FILE="${PQSOL_SERVICE_FILE:-/etc/systemd/system/pqsol-node.service}"
SERVICE_NAME="pqsol-node"

MODE="${PQSOL_MODE:-rpc}"
LEDGER_DIR="${PQSOL_LEDGER:-/var/lib/pqsol/ledger}"
KEYS_DIR="${PQSOL_KEYS:-/var/lib/pqsol/keys}"
GOSSIP_PORT="${PQSOL_GOSSIP_PORT:-8201}"
RPC_PORT="${PQSOL_RPC_PORT:-8899}"
NO_START=0
VALIDATOR_BIN=""
KEYGEN_BIN=""

log() { printf '[pqsol-join] %s\n' "$*" >&2; }
warn() { printf '[pqsol-join] WARNING: %s\n' "$*" >&2; }
die() { printf '[pqsol-join] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: join.sh [OPTIONS]

Install and start a PQSOL mainnet-0 node on Ubuntu as a non-voting full/RPC
node (default) or a voting validator.

Options:
  --mode rpc|validator     Node mode (default: rpc, non-voting full/RPC node)
  --ledger <dir>           Ledger directory (default: /var/lib/pqsol/ledger)
  --keys <dir>             Keypair directory (default: /var/lib/pqsol/keys)
  --gossip-port <port>     Gossip port (default: 8201)
  --rpc-port <port>        Local RPC port (default: 8899; WS uses rpc-port+1)
  --no-start               Write keys, config, and systemd unit without enabling/starting
  -h, --help               Show this help and exit

Verified PQSOL mainnet-0 constants (override with environment variables):
  ENTRYPOINT             $ENTRYPOINT
  KNOWN_VALIDATOR        $KNOWN_VALIDATOR
  EXPECTED_GENESIS_HASH  $EXPECTED_GENESIS_HASH
  EXPECTED_SHRED_VERSION $EXPECTED_SHRED_VERSION
  AGAVE_COMMIT           $AGAVE_COMMIT

Recommended hardware: 12+ CPU cores, 32+ GiB RAM, 200+ GiB NVMe SSD, and open
ports 8201/tcp+udp plus 8202-8300/udp (derived from --gossip-port).

Requires root (sudo) because it installs Agave into /usr/local/bin, creates
/var/lib/pqsol, and writes /etc/systemd/system/pqsol-node.service.
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --mode)
      [[ $# -ge 2 ]] || die "--mode requires rpc or validator"
      MODE="$2"; shift 2 ;;
    --mode=*) MODE="${1#*=}"; shift ;;
    --ledger)
      [[ $# -ge 2 ]] || die "--ledger requires a directory"
      LEDGER_DIR="$2"; shift 2 ;;
    --ledger=*) LEDGER_DIR="${1#*=}"; shift ;;
    --keys)
      [[ $# -ge 2 ]] || die "--keys requires a directory"
      KEYS_DIR="$2"; shift 2 ;;
    --keys=*) KEYS_DIR="${1#*=}"; shift ;;
    --gossip-port)
      [[ $# -ge 2 ]] || die "--gossip-port requires a port"
      GOSSIP_PORT="$2"; shift 2 ;;
    --gossip-port=*) GOSSIP_PORT="${1#*=}"; shift ;;
    --rpc-port)
      [[ $# -ge 2 ]] || die "--rpc-port requires a port"
      RPC_PORT="$2"; shift 2 ;;
    --rpc-port=*) RPC_PORT="${1#*=}"; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done

[[ $MODE == "rpc" || $MODE == "validator" ]] || die "--mode must be rpc or validator (got '$MODE')"
[[ -n $LEDGER_DIR ]] || die "--ledger must not be empty"
[[ -n $KEYS_DIR ]] || die "--keys must not be empty"

validate_port() {
  local value="$1" name="$2"
  [[ $value =~ ^[0-9]+$ ]] || die "$name must be a numeric TCP/UDP port (got '$value')"
  (( value >= 1 && value <= 65535 )) || die "$name must be between 1 and 65535 (got '$value')"
}
validate_port "$GOSSIP_PORT" "--gossip-port"
validate_port "$RPC_PORT" "--rpc-port"
(( GOSSIP_PORT <= 65436 )) || die "--gossip-port must be <= 65436 to leave room for the 100-port dynamic range"
(( RPC_PORT != GOSSIP_PORT )) || die "--rpc-port must differ from --gossip-port"
(( RPC_PORT < 65535 )) || die "--rpc-port must be <= 65534 so the WebSocket port (rpc-port+1) is valid"
DYNAMIC_MIN=$(( GOSSIP_PORT + 1 ))
DYNAMIC_MAX=$(( GOSSIP_PORT + 99 ))
if (( (RPC_PORT >= DYNAMIC_MIN && RPC_PORT <= DYNAMIC_MAX) || (RPC_PORT + 1 >= DYNAMIC_MIN && RPC_PORT + 1 <= DYNAMIC_MAX) )); then
  die "--rpc-port $RPC_PORT (and WS port $((RPC_PORT + 1))) must not overlap the dynamic port range ${DYNAMIC_MIN}-${DYNAMIC_MAX}"
fi

# ---------------------------------------------------------------------------
# OS / hardware preflight (warnings only)
# ---------------------------------------------------------------------------
check_os_hardware() {
  local os_id="unknown" os_ver="unknown"
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    os_id="$(awk -F= '$1=="ID"{gsub(/"/,"",$2); print $2; exit}' /etc/os-release)"
    os_ver="$(awk -F= '$1=="VERSION_ID"{gsub(/"/,"",$2); print $2; exit}' /etc/os-release)"
  fi
  if [[ $os_id != "ubuntu" ]]; then
    warn "detected OS '$os_id $os_ver'; this installer targets Ubuntu 22.04/24.04 LTS"
  else
    log "OS: Ubuntu ${os_ver:-unknown}"
  fi

  local arch; arch="$(uname -m)"
  if [[ $arch != "x86_64" && $arch != "aarch64" ]]; then
    warn "CPU architecture '$arch' is not x86_64 or aarch64; Agave builds may not be supported"
  fi

  local cores; cores="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)"
  local mem_kb=0
  if [[ -r /proc/meminfo ]]; then
    mem_kb="$(awk '/^MemTotal:/{print $2; exit}' /proc/meminfo)"
  fi
  local mem_gib=$(( mem_kb / 1024 / 1024 ))

  local probe_dir="$LEDGER_DIR"
  while [[ ! -d $probe_dir && $probe_dir != "/" ]]; do
    probe_dir="$(dirname "$probe_dir")"
  done
  local disk_kb=0
  disk_kb="$(df -Pk "$probe_dir" 2>/dev/null | awk 'NR==2{print $4}' || echo 0)"
  local disk_gib=$(( disk_kb / 1024 / 1024 ))

  log "hardware: ${cores} CPU cores, ${mem_gib} GiB RAM, ${disk_gib} GiB free on ${probe_dir}"
  if (( cores < 12 )); then warn "fewer than 12 CPU cores (${cores}); validator performance may suffer"; fi
  if (( mem_gib < 32 )); then warn "less than 32 GiB RAM (${mem_gib} GiB); snapshot replay may OOM"; fi
  if (( disk_gib < 200 )); then warn "less than 200 GiB free disk (${disk_gib} GiB); ledger growth needs NVMe space"; fi
}

# ---------------------------------------------------------------------------
# Agave 5.0.0-alpha.2 (pinned commit) resolution / build
# ---------------------------------------------------------------------------
find_validator() {
  local candidate explicit="${PQSOL_VALIDATOR_BIN:-}"
  for candidate in \
    "$explicit" \
    "$BIN_DIR/agave-validator" \
    "$(command -v agave-validator 2>/dev/null || true)" \
    "/var/lib/edgenet-l1/bin/agave-validator"; do
    [[ -n $candidate && -x $candidate ]] || continue
    if ! "$candidate" --version 2>/dev/null | head -n 1 | grep -q "$AGAVE_VERSION"; then
      continue
    fi
    if [[ -n $explicit && $candidate == "$explicit" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
    if grep -a -q -F "PQSOL_CONSENSUS_FINALITY_V1" "$candidate" 2>/dev/null; then
      printf '%s\n' "$candidate"
      return 0
    fi
    warn "skipping $candidate (missing PQSOL_CONSENSUS_FINALITY_V1 marker)"
  done
  return 1
}

find_keygen() {
  local candidate
  for candidate in \
    "${PQSOL_KEYGEN_BIN:-}" \
    "$BIN_DIR/solana-keygen" \
    "$(command -v solana-keygen 2>/dev/null || true)" \
    "/var/lib/edgenet-l1/bin/solana-keygen"; do
    [[ -n $candidate && -x $candidate ]] || continue
    if "$candidate" --version 2>/dev/null | head -n 1 | grep -q "$AGAVE_VERSION"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

build_agave() {
  command -v git >/dev/null 2>&1 || die "git is required to fetch Agave at commit $AGAVE_COMMIT"
  command -v cargo >/dev/null 2>&1 || die "cargo/rust is required to build Agave at commit $AGAVE_COMMIT"
  log "building agave-validator ${AGAVE_VERSION} from pinned commit ${AGAVE_COMMIT}"

  if [[ ! -f "$AGAVE_SRC/Cargo.toml" ]]; then
    mkdir -p "$(dirname "$AGAVE_SRC")"
    rm -rf "$AGAVE_SRC"
    log "cloning $AGAVE_REPO into $AGAVE_SRC"
    git clone --filter=blob:none --no-checkout "$AGAVE_REPO" "$AGAVE_SRC" >/dev/null 2>&1 \
      || die "git clone failed for $AGAVE_REPO"
  fi
  if [[ -d "$AGAVE_SRC/.git" ]]; then
    local head
    head="$(git -C "$AGAVE_SRC" rev-parse HEAD 2>/dev/null || true)"
    if [[ $head != "$AGAVE_COMMIT" ]]; then
      log "checking out pinned commit $AGAVE_COMMIT"
      git -C "$AGAVE_SRC" fetch --depth 1 origin "$AGAVE_COMMIT" >/dev/null 2>&1 \
        || die "git fetch failed for commit $AGAVE_COMMIT in $AGAVE_REPO"
      git -C "$AGAVE_SRC" checkout --detach FETCH_HEAD >/dev/null 2>&1 \
        || die "git checkout failed for commit $AGAVE_COMMIT"
      head="$(git -C "$AGAVE_SRC" rev-parse HEAD)"
    fi
    [[ $head == "$AGAVE_COMMIT" ]] || die "source at $AGAVE_SRC is $head, expected $AGAVE_COMMIT"
  else
    warn "$AGAVE_SRC is not a git checkout; building it as-is (expected commit $AGAVE_COMMIT)"
  fi

  local target_dir="${CARGO_TARGET_DIR:-$AGAVE_SRC/target}"
  export CARGO_TARGET_DIR="$target_dir"
  log "cargo build agave-validator (release, this can take 20-40 minutes)"
  ( cd "$AGAVE_SRC" && cargo build --release --locked --ignore-rust-version -p agave-validator ) \
    || die "failed to build agave-validator at $AGAVE_COMMIT"
  log "cargo build solana-keygen (release)"
  ( cd "$AGAVE_SRC" && cargo build --release --locked --ignore-rust-version --no-default-features -p solana-keygen ) \
    || warn "solana-keygen build failed; key generation will use the Node fallback if available"

  [[ -x "$target_dir/release/agave-validator" ]] || die "built agave-validator binary missing in $target_dir/release"
  mkdir -p "$BIN_DIR"
  install -m 0755 "$target_dir/release/agave-validator" "$BIN_DIR/agave-validator"
  VALIDATOR_BIN="$BIN_DIR/agave-validator"
  if [[ -x "$target_dir/release/solana-keygen" ]]; then
    install -m 0755 "$target_dir/release/solana-keygen" "$BIN_DIR/solana-keygen"
    KEYGEN_BIN="$BIN_DIR/solana-keygen"
  fi
  log "installed $VALIDATOR_BIN ($("$VALIDATOR_BIN" --version 2>/dev/null | head -n 1))"
}

ensure_agave() {
  if VALIDATOR_BIN="$(find_validator)"; then
    log "using existing agave-validator: $VALIDATOR_BIN ($("$VALIDATOR_BIN" --version 2>/dev/null | head -n 1))"
  else
    if [[ -n ${PQSOL_VALIDATOR_BIN:-} ]]; then
      die "PQSOL_VALIDATOR_BIN=$PQSOL_VALIDATOR_BIN is missing or not Agave $AGAVE_VERSION"
    fi
    build_agave
  fi
  if KEYGEN_BIN="$(find_keygen)"; then
    log "using solana-keygen: $KEYGEN_BIN"
  else
    KEYGEN_BIN=""
    warn "solana-keygen $AGAVE_VERSION not found; generating Ed25519 keypairs with Node crypto fallback"
  fi
}

# ---------------------------------------------------------------------------
# Safe keypair generation (never overwrites an existing non-empty key)
# ---------------------------------------------------------------------------
node_keygen() {
  local out="$1"
  node -e '
    const crypto = require("node:crypto");
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
    const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    process.stdout.write(JSON.stringify(Array.from(Buffer.concat([seed, pub]))));
  ' > "$out"
}

ensure_keypair() {
  local name="$1" path="$KEYS_DIR/$1"
  if [[ -s $path ]]; then
    chmod 600 "$path"
    log "keeping existing keypair $path"
    return 0
  fi
  if [[ -e $path ]]; then
    die "key file exists but is empty: $path (refusing to overwrite)"
  fi
  local tmp="$path.tmp.$$"
  rm -f "$tmp"
  umask 077
  if [[ -n $KEYGEN_BIN && -x $KEYGEN_BIN ]]; then
    "$KEYGEN_BIN" new --no-bip39-passphrase --silent -o "$tmp" >/dev/null 2>&1 \
      || die "solana-keygen failed for $name"
  else
    command -v node >/dev/null 2>&1 || die "neither solana-keygen nor node is available to generate $name"
    node_keygen "$tmp" || die "node Ed25519 key generation failed for $name"
  fi
  if [[ -e $path ]]; then
    rm -f "$tmp"
    log "keeping existing keypair $path"
  else
    mv "$tmp" "$path"
    chmod 600 "$path"
    log "generated keypair $path"
  fi
}

pubkey_of() {
  local path="$1"
  if [[ -n $KEYGEN_BIN && -x $KEYGEN_BIN ]]; then
    "$KEYGEN_BIN" pubkey "$path" 2>/dev/null && return 0
  fi
  node -e '
    const fs = require("node:fs");
    const b = Buffer.from(JSON.parse(fs.readFileSync(process.argv[1], "utf8"))).subarray(32, 64);
    const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = BigInt("0x" + b.toString("hex"));
    let s = "";
    while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
    for (const x of b) { if (x === 0) s = "1" + s; else break; }
    process.stdout.write(s);
  ' "$path"
}

# ---------------------------------------------------------------------------
# Preflight + install
# ---------------------------------------------------------------------------
check_os_hardware

[[ $EUID -eq 0 ]] || die "run as root (sudo bash $0 ...) to install Agave, keys, and the systemd unit"

ensure_agave
mkdir -p "$KEYS_DIR" "$LEDGER_DIR" "$(dirname "$SERVICE_FILE")"
chmod 700 "$KEYS_DIR"

log "ensuring keypairs in $KEYS_DIR (existing keys are never overwritten)"
ensure_keypair identity.json
IDENTITY_PUBKEY="$(pubkey_of "$KEYS_DIR/identity.json")"
[[ $IDENTITY_PUBKEY =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die "failed to read identity pubkey from $KEYS_DIR/identity.json"

VOTE_PUBKEY=""
STAKE_PUBKEY=""
WITHDRAWER_PUBKEY=""
if [[ $MODE == "validator" ]]; then
  ensure_keypair vote.json
  ensure_keypair stake.json
  ensure_keypair withdrawer.json
  VOTE_PUBKEY="$(pubkey_of "$KEYS_DIR/vote.json")"
  STAKE_PUBKEY="$(pubkey_of "$KEYS_DIR/stake.json")"
  WITHDRAWER_PUBKEY="$(pubkey_of "$KEYS_DIR/withdrawer.json")"
fi

# ---------------------------------------------------------------------------
# systemd unit
# ---------------------------------------------------------------------------
SERVICE_ARGS=(
  "--identity $KEYS_DIR/identity.json"
)
if [[ $MODE == "validator" ]]; then
  SERVICE_ARGS+=("--vote-account $KEYS_DIR/vote.json")
else
  SERVICE_ARGS+=("--no-voting")
fi
SERVICE_ARGS+=(
  "--ledger $LEDGER_DIR"
  "--entrypoint $ENTRYPOINT"
  "--known-validator $KNOWN_VALIDATOR"
  "--expected-genesis-hash $EXPECTED_GENESIS_HASH"
  "--expected-shred-version $EXPECTED_SHRED_VERSION"
  "--gossip-port $GOSSIP_PORT"
  "--dynamic-port-range ${DYNAMIC_MIN}-${DYNAMIC_MAX}"
  "--bind-address 0.0.0.0"
  "--rpc-bind-address 127.0.0.1"
  "--rpc-port $RPC_PORT"
  "--private-rpc"
  "--full-rpc-api"
  "--enable-rpc-transaction-history"
  "--enable-extended-tx-metadata-storage"
  "--limit-ledger-size 50000000"
  "--no-os-network-limits-test"
  "--no-xdp"
  "--log -"
)

{
  printf '[Unit]\n'
  printf 'Description=PQSOL mainnet-0 %s node (Agave %s)\n' "$MODE" "$AGAVE_VERSION"
  printf 'Wants=network-online.target time-sync.target\n'
  printf 'After=network-online.target time-sync.target\n\n'
  printf '[Service]\n'
  printf 'Type=simple\n'
  printf 'User=root\n'
  printf 'WorkingDirectory=%s\n' "$LEDGER_DIR"
  printf 'Environment=PQSOL_PQ_FINALITY=1\n'
  printf 'Environment=PQSOL_PQ_FINALITY_THRESHOLD_BPS=6667\n'
  printf 'Environment=PQSOL_PQ_FINALITY_CERT_PATH=%s/pq-finality-cert.json\n' "$LEDGER_DIR"
  printf 'ExecStartPre=/bin/sh -c '\''test -x %s && test -s %s/identity.json%s'\''\n' \
    "$VALIDATOR_BIN" "$KEYS_DIR" \
    "$([[ $MODE == validator ]] && printf ' && test -s %s/vote.json' "$KEYS_DIR")"
  printf 'ExecStart=%s' "$VALIDATOR_BIN"
  for arg in "${SERVICE_ARGS[@]}"; do
    printf ' \\\n    %s' "$arg"
  done
  printf '\n'
  printf 'LimitNOFILE=1000000\n'
  printf 'LimitMEMLOCK=infinity\n'
  printf 'Restart=on-failure\n'
  printf 'RestartSec=5\n'
  printf 'TimeoutStopSec=30\n'
  printf 'KillSignal=SIGTERM\n'
  printf 'UMask=0027\n'
  printf 'NoNewPrivileges=true\n'
  printf 'PrivateTmp=true\n'
  printf 'ProtectSystem=full\n'
  printf 'ProtectKernelTunables=true\n'
  printf 'ProtectKernelModules=true\n'
  printf 'ProtectControlGroups=true\n'
  printf 'RestrictSUIDSGID=true\n'
  printf 'LockPersonality=true\n'
  printf 'SystemCallArchitectures=native\n'
  printf 'StandardOutput=journal\n'
  printf 'StandardError=journal\n\n'
  printf '[Install]\n'
  printf 'WantedBy=multi-user.target\n'
} > "$SERVICE_FILE"
chmod 0644 "$SERVICE_FILE"
log "wrote systemd unit $SERVICE_FILE"

if [[ $NO_START -eq 0 ]]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload
    systemctl enable --now "$SERVICE_NAME"
    log "enabled and started $SERVICE_NAME"
  else
    warn "systemctl not found; unit written but not enabled/started"
  fi
else
  log "--no-start set: unit written but not enabled or started"
fi

# ---------------------------------------------------------------------------
# Next steps
# ---------------------------------------------------------------------------
cat <<EOF

PQSOL mainnet-0 ${MODE} node configured.
  identity:        $IDENTITY_PUBKEY
  ledger:          $LEDGER_DIR
  keys:            $KEYS_DIR
  gossip:          $ENTRYPOINT (local port $GOSSIP_PORT, dynamic ${DYNAMIC_MIN}-${DYNAMIC_MAX})
  local RPC:       http://127.0.0.1:$RPC_PORT (WS ws://127.0.0.1:$((RPC_PORT + 1)))
  genesis hash:    $EXPECTED_GENESIS_HASH
  shred version:   $EXPECTED_SHRED_VERSION
  known validator: $KNOWN_VALIDATOR

Health checks (wait for snapshot sync; first boot can take several minutes):
  systemctl status $SERVICE_NAME --no-pager
  journalctl -u $SERVICE_NAME -f
  curl -s http://127.0.0.1:$RPC_PORT/health
  # expected: ok
  curl -s http://127.0.0.1:$RPC_PORT -H 'content-type: application/json' \\
    -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}'
  # expected result: "$EXPECTED_GENESIS_HASH"
  curl -s http://127.0.0.1:$RPC_PORT -H 'content-type: application/json' \\
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}'
  # expected result: "ok"
EOF

if [[ $NO_START -eq 1 ]]; then
  cat <<EOF

Start when ready:
  systemctl daemon-reload && systemctl enable --now $SERVICE_NAME
EOF
fi

if [[ $MODE == "validator" ]]; then
  cat <<EOF

Voting validator next steps (PQSOL has no faucet; fund the identity from Solana Mainnet via the bridge):
  # 1. Wait until the node is caught up:
  solana config set --url http://127.0.0.1:$RPC_PORT --keypair $KEYS_DIR/identity.json
  solana catchup $IDENTITY_PUBKEY --our-localhost $RPC_PORT

  # 2. Fund identity $IDENTITY_PUBKEY with native PQSOL (bridge from Solana Mainnet \$PQSOL).

  # 3. Create and configure the vote account (withdrawer: $WITHDRAWER_PUBKEY):
  solana create-vote-account $KEYS_DIR/vote.json $KEYS_DIR/identity.json $WITHDRAWER_PUBKEY --commission 100

  # 4. Create a stake account and delegate it to the vote account ($VOTE_PUBKEY):
  solana create-stake-account $KEYS_DIR/stake.json 1 \\
    --stake-authority $IDENTITY_PUBKEY --withdraw-authority $WITHDRAWER_PUBKEY
  solana delegate-stake $STAKE_PUBKEY $VOTE_PUBKEY

  # 5. Verify the validator is voting:
  solana validators --url http://127.0.0.1:$RPC_PORT
  solana vote-account $VOTE_PUBKEY --url http://127.0.0.1:$RPC_PORT

  # Restart after vote account creation if the validator was started before it existed:
  systemctl restart $SERVICE_NAME
EOF
else
  cat <<EOF

This node is non-voting (--no-voting) and needs no stake. To become a voting validator later,
re-run with: sudo bash $0 --mode validator --ledger $LEDGER_DIR --keys $KEYS_DIR
EOF
fi
