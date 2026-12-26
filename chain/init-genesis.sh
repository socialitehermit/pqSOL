#!/usr/bin/env bash
# Generate Edgenet L1 Slot-0 keys, primordial accounts, ledger genesis, and genesis-info.json.
#
# Defaults (overridable with EDGENET_L1_HOME for staging/dry runs):
#   keys:     /var/lib/edgenet-l1/keys
#   ledger:   /var/lib/edgenet-l1/ledger
#   info:     /var/lib/edgenet-l1/genesis-info.json
#   binaries: /var/lib/edgenet-l1/bin/{solana-genesis,solana-keygen}
set -euo pipefail

CHAIN_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BASE_DIR="${EDGENET_L1_HOME:-/var/lib/edgenet-l1}"
KEYS_DIR="$BASE_DIR/keys"
LEDGER_DIR="$BASE_DIR/ledger"
INFO_FILE="$BASE_DIR/genesis-info.json"
PRIMORDIAL_FILE="$BASE_DIR/primordial-accounts.yml"
GENESIS_LOG="$BASE_DIR/genesis-build.log"
GENESIS_BIN="$BASE_DIR/bin/solana-genesis"
KEYGEN_BIN="$BASE_DIR/bin/solana-keygen"
DEACTIVATE_FILE="$CHAIN_DIR/deactivate.txt"

SYSTEM_PROGRAM_ID="11111111111111111111111111111111"
VAULT_LAMPORTS="1000000000000000000"   # 1,000,000,000 PQSOL (9 decimals)
AUTHORITY_LAMPORTS="3000000000"        # 3 PQSOL (ML-DSA-44 Slot-0 init txs + operator gas)
LAMPORTS_PER_SIGNATURE="100000000"     # 0.1 PQSOL flat uniform L1 gas per signature
FEE_BURN_PERCENT="50"                  # 50% burned at protocol level / 50% block producer
VALIDATOR_LAMPORTS="1000000000"        # 1 PQSOL bootstrap validator identity
VALIDATOR_STAKE_LAMPORTS="1000000000"  # 1 PQSOL initial stake (100% of genesis stake)

umask 077
log() { printf '[init-genesis] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

usage() {
    cat <<'EOF'
Usage: init-genesis.sh [--force]

Generates keys under /var/lib/edgenet-l1/keys, primordial-accounts.yml,
the ledger at /var/lib/edgenet-l1/ledger, and genesis-info.json.

  --force   Regenerate existing keypairs, ledger, and info file.
            Without --force, existing keypairs are kept and an existing
            initialized ledger is left untouched.
EOF
}

FORCE=0
RESET_LEDGER=0
while (( $# > 0 )); do
    case "$1" in
        --force) FORCE=1 ;;
        --reset-ledger) RESET_LEDGER=1 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown argument: $1" ;;
    esac
    shift
done

[[ -x $GENESIS_BIN ]] || die "missing $GENESIS_BIN; run $CHAIN_DIR/build-agave-release.sh first"
[[ -x $KEYGEN_BIN ]] || die "missing $KEYGEN_BIN; run $CHAIN_DIR/build-agave-release.sh first"
command -v node >/dev/null 2>&1 || die "node is required for derive-pda.mjs"
[[ -f $CHAIN_DIR/derive-pda.mjs ]] || die "missing $CHAIN_DIR/derive-pda.mjs"
[[ -f $DEACTIVATE_FILE ]] || die "missing $DEACTIVATE_FILE"

mapfile -t DEACTIVATE < <(
    sed -e 's/#.*//' -e 's/[[:space:]]//g' "$DEACTIVATE_FILE" | grep -v '^$' || true
)
(( ${#DEACTIVATE[@]} > 0 )) || die "no feature pubkeys found in $DEACTIVATE_FILE"
for feature in "${DEACTIVATE[@]}"; do
    [[ $feature =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] \
        || die "invalid feature pubkey in $DEACTIVATE_FILE: $feature"
done

KEY_NAMES=(
    identity.json
    vote.json
    stake.json
    withdrawer.json
    bridge-program.json
    amm-program.json
    escrow-program.json
    names-program.json
    squads-program.json
    stake-pool-program.json
    authority.json
    cosigner.json
    deployer.json
)

# Preserve an already-initialized chain unless --force or --reset-ledger is given.
# --reset-ledger wipes ONLY the ledger and info file while keeping ALL existing keypairs.
if [[ -f $LEDGER_DIR/genesis.bin && $FORCE -eq 0 && $RESET_LEDGER -eq 0 ]]; then
    if [[ -f $INFO_FILE ]]; then
        missing_key=0
        for name in "${KEY_NAMES[@]}"; do
            [[ -s $KEYS_DIR/$name ]] || missing_key=1
        done
        if (( missing_key == 0 )); then
            log "ledger and $INFO_FILE already exist; keeping existing genesis (use --force to regenerate)"
            exit 0
        fi
        die "ledger exists but one or more keypairs are missing; use --force to regenerate everything"
    fi
    die "ledger exists without $INFO_FILE; use --force to regenerate"
fi

mkdir -p "$KEYS_DIR"
chmod 711 "$KEYS_DIR"

log "ensuring durable keypairs in $KEYS_DIR"
for name in "${KEY_NAMES[@]}"; do
    key_path="$KEYS_DIR/$name"
    if [[ -s $key_path && $FORCE -eq 0 ]]; then
        chmod 600 "$key_path"
        continue
    fi
    if [[ -e $key_path && ! -s $key_path && $FORCE -eq 0 ]]; then
        die "key file exists but is empty: $key_path"
    fi
    "$KEYGEN_BIN" new --no-bip39-passphrase --silent --force -o "$key_path" >/dev/null
    chmod 600 "$key_path"
done

key_pubkey() {
    local file=$1
    local pk
    pk=$("$KEYGEN_BIN" pubkey "$file" 2>/dev/null) || die "failed to read pubkey from $file"
    [[ $pk =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die "invalid pubkey '$pk' from $file"
    printf '%s' "$pk"
}

IDENTITY_PK=$(key_pubkey "$KEYS_DIR/identity.json")
VOTE_PK=$(key_pubkey "$KEYS_DIR/vote.json")
STAKE_PK=$(key_pubkey "$KEYS_DIR/stake.json")
WITHDRAWER_PK=$(key_pubkey "$KEYS_DIR/withdrawer.json")
BRIDGE_PROGRAM_ID=$(key_pubkey "$KEYS_DIR/bridge-program.json")
AMM_PROGRAM_ID=$(key_pubkey "$KEYS_DIR/amm-program.json")
ESCROW_PROGRAM_ID=$(key_pubkey "$KEYS_DIR/escrow-program.json")
NAMES_PROGRAM_ID=$(key_pubkey "$KEYS_DIR/names-program.json")
SQUADS_PROGRAM_ID=$(key_pubkey "$KEYS_DIR/squads-program.json")
STAKE_POOL_PROGRAM_ID=$(key_pubkey "$KEYS_DIR/stake-pool-program.json")
AUTHORITY_PK=$(key_pubkey "$KEYS_DIR/authority.json")
COSIGNER_PK=$(key_pubkey "$KEYS_DIR/cosigner.json")
DEPLOYER_PK=$(key_pubkey "$KEYS_DIR/deployer.json")
if [[ -s "$KEYS_DIR/authority-pq.json" ]]; then
    AUTHORITY_PQ_PK=$(node -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); process.stdout.write(j.address);" "$KEYS_DIR/authority-pq.json")
else
    AUTHORITY_PQ_PK="$AUTHORITY_PK"
fi
if [[ -s "$KEYS_DIR/cosigner-pq.json" ]]; then
    COSIGNER_PQ_PK=$(node -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); process.stdout.write(j.address);" "$KEYS_DIR/cosigner-pq.json")
else
    COSIGNER_PQ_PK="$COSIGNER_PK"
fi

# Agave 5 derives the validator's BLS keypair from the identity keypair (the
# default --authorized-voter in validator/src/commands/run/execute.rs and
# votor/src/voting_utils.rs). solana-genesis requires this compressed BLS
# pubkey for the bootstrap validator's VoteStateV4 account.
BLS_PK=$("$KEYGEN_BIN" bls-pubkey "$KEYS_DIR/identity.json" 2>/dev/null) \
    || die "failed to derive BLS pubkey from identity.json"
[[ $BLS_PK =~ ^[1-9A-HJ-NP-Za-km-z]+$ ]] || die "invalid BLS pubkey '$BLS_PK'"

log "deriving edge-bridge/edge-amm PDAs"
PDA_JSON=$(node "$CHAIN_DIR/derive-pda.mjs" \
    --keypair "$KEYS_DIR/bridge-program.json" \
    --amm-keypair "$KEYS_DIR/amm-program.json" \
    --format json)
pda_field() {
    PDA_JSON="$PDA_JSON" node -e '
        const j = JSON.parse(process.env.PDA_JSON);
        const v = j[process.argv[1]];
        if (v === null || v === undefined) process.exit(1);
        process.stdout.write(String(v));
    ' "$1"
}
BRIDGE_CONFIG_PDA=$(pda_field bridgeConfigPda)
BRIDGE_VAULT_PDA=$(pda_field bridgeVaultPda)
AMM_CONFIG_PDA=$(pda_field ammConfigPda)
AMM_BURN_SINK_PDA=$(pda_field ammBurnSinkPda)
AMM_TREASURY_PDA=$(pda_field ammTreasuryPda)
[[ $BRIDGE_VAULT_PDA != "$DEPLOYER_PK" ]] || die "vault PDA collides with deployer keypair"

log "writing $PRIMORDIAL_FILE (vault ${VAULT_LAMPORTS} lamports, ML-DSA-44 authority ${AUTHORITY_PQ_PK} ${AUTHORITY_LAMPORTS} lamports; no faucet)"
{
    node "$CHAIN_DIR/derive-pda.mjs" \
        --keypair "$KEYS_DIR/bridge-program.json" \
        --amount "$VAULT_LAMPORTS" \
        --format yaml
    printf '%s:\n  balance: %s\n  owner: "%s"\n  data: ""\n  executable: false\n' \
        "$AUTHORITY_PQ_PK" "$AUTHORITY_LAMPORTS" "$SYSTEM_PROGRAM_ID"
} > "$PRIMORDIAL_FILE.tmp.$$"
mv "$PRIMORDIAL_FILE.tmp.$$" "$PRIMORDIAL_FILE"
chmod 600 "$PRIMORDIAL_FILE"

# AGAVE 5 CLI NOTE (verified in genesis/src/main.rs at commit 4a6dd2f8):
# clap 2.33.3 gives --faucet-pubkey a default value and declares
# .requires("faucet-lamports"), so omitting faucet flags fails argument
# validation. Passing --faucet-pubkey with the System-owned bridge vault PDA
# and --faucet-lamports 1 satisfies clap, and the later
# --primordial-accounts-file load overwrites that same Pubkey in GenesisConfig
# with the exact 1,000,000,000 PQSOL vault balance above. No faucet account is
# ever added to genesis, and no extra lamports remain anywhere.
SPL_PROG_DIR="${SPL_PROGRAMS_DIR:-/var/lib/edgenet-archive/agave-4a6dd2f873daba301e5e67733742a0cde7295a42/program-binaries/src/programs}"
BPF_LOADER_2="BPFLoader2111111111111111111111111111111111"
BPF_LOADER_UPGRADEABLE="BPFLoaderUpgradeab1e11111111111111111111111"
BRIDGE_SO="${CHAIN_DIR}/../programs/edge-bridge/target/deploy/edge-bridge.so"
AMM_SO="${CHAIN_DIR}/../programs/edge-amm/target/deploy/edge-amm.so"
ESCROW_SO="${CHAIN_DIR}/../programs/edge-escrow/target/deploy/edge-escrow.so"
NAMES_SO="${CHAIN_DIR}/../programs/edge-names/target/deploy/edge-names.so"
SQUADS_SO="${CHAIN_DIR}/../programs/pq-squads/target/deploy/pq-squads.so"
STAKE_POOL_SO="${CHAIN_DIR}/../programs/pq-stake-pool/target/deploy/pq-stake-pool.so"

for f in \
    "$SPL_PROG_DIR/spl_p_token-1.0.0.so" \
    "$SPL_PROG_DIR/spl_token_2022-11.1.0.so" \
    "$SPL_PROG_DIR/spl_associated_token_account-1.1.1.so" \
    "$SPL_PROG_DIR/spl_memo-1.0.0.so" \
    "$SPL_PROG_DIR/spl_memo-3.0.0.so" \
    "$SPL_PROG_DIR/spl_memo-4.0.0.so" \
    "$BRIDGE_SO" \
    "$AMM_SO" \
    "$ESCROW_SO" \
    "$NAMES_SO" \
    "$SQUADS_SO" \
    "$STAKE_POOL_SO"
do
    [[ -s $f ]] || die "missing required genesis program binary: $f"
done

GENESIS_ARGS=(
    --cluster-type development
    --ledger "$LEDGER_DIR"
    --bootstrap-validator "$IDENTITY_PK" "$VOTE_PK" "$STAKE_PK"
    --bootstrap-validator-bls-pubkey "$BLS_PK"
    --bootstrap-validator-lamports "$VALIDATOR_LAMPORTS"
    --bootstrap-validator-stake-lamports "$VALIDATOR_STAKE_LAMPORTS"
    --primordial-accounts-file "$PRIMORDIAL_FILE"
    --inflation none
    --target-lamports-per-signature "$LAMPORTS_PER_SIGNATURE"
    --target-signatures-per-slot 0
    --fee-burn-percentage "$FEE_BURN_PERCENT"
    --faucet-pubkey "$BRIDGE_VAULT_PDA"
    --faucet-lamports 1
    --upgradeable-program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA "$BPF_LOADER_UPGRADEABLE" "$SPL_PROG_DIR/spl_p_token-1.0.0.so" none
    --upgradeable-program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb "$BPF_LOADER_UPGRADEABLE" "$SPL_PROG_DIR/spl_token_2022-11.1.0.so" none
    --bpf-program ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL "$BPF_LOADER_2" "$SPL_PROG_DIR/spl_associated_token_account-1.1.1.so"
    --bpf-program Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo "$BPF_LOADER_2" "$SPL_PROG_DIR/spl_memo-1.0.0.so"
    --bpf-program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr "$BPF_LOADER_2" "$SPL_PROG_DIR/spl_memo-3.0.0.so"
    --upgradeable-program Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH "$BPF_LOADER_UPGRADEABLE" "$SPL_PROG_DIR/spl_memo-4.0.0.so" none
    --upgradeable-program "$BRIDGE_PROGRAM_ID" "$BPF_LOADER_UPGRADEABLE" "$BRIDGE_SO" "$AUTHORITY_PQ_PK"
    --upgradeable-program "$AMM_PROGRAM_ID" "$BPF_LOADER_UPGRADEABLE" "$AMM_SO" "$AUTHORITY_PQ_PK"
    --upgradeable-program "$ESCROW_PROGRAM_ID" "$BPF_LOADER_UPGRADEABLE" "$ESCROW_SO" "$AUTHORITY_PQ_PK"
    --upgradeable-program "$NAMES_PROGRAM_ID" "$BPF_LOADER_UPGRADEABLE" "$NAMES_SO" "$AUTHORITY_PQ_PK"
    --upgradeable-program "$SQUADS_PROGRAM_ID" "$BPF_LOADER_UPGRADEABLE" "$SQUADS_SO" "$AUTHORITY_PQ_PK"
    --upgradeable-program "$STAKE_POOL_PROGRAM_ID" "$BPF_LOADER_UPGRADEABLE" "$STAKE_POOL_SO" "$AUTHORITY_PQ_PK"
)
for feature in "${DEACTIVATE[@]}"; do
    GENESIS_ARGS+=(--deactivate-feature "$feature")
done

if [[ $RESET_LEDGER -eq 1 || $FORCE -eq 1 ]]; then
    log "wiping existing ledger directory $LEDGER_DIR (keys in $KEYS_DIR preserved)"
    rm -rf "$LEDGER_DIR"
fi

log "running solana-genesis (${#DEACTIVATE[@]} deactivated features)"
if ! "$GENESIS_BIN" "${GENESIS_ARGS[@]}" >"$GENESIS_LOG" 2>&1; then
    log "solana-genesis failed; output follows:"
    sed 's/^/  /' "$GENESIS_LOG" >&2 || true
    die "solana-genesis failed"
fi

[[ -s $LEDGER_DIR/genesis.bin ]] || die "solana-genesis did not create $LEDGER_DIR/genesis.bin"
[[ -s $LEDGER_DIR/genesis.tar.bz2 ]] || die "solana-genesis did not create $LEDGER_DIR/genesis.tar.bz2"

GENESIS_HASH=$(sed -n 's/^Genesis hash: *//p' "$GENESIS_LOG" | head -n 1 | tr -d '\r')
SHRED_VERSION=$(sed -n 's/^Shred version: *//p' "$GENESIS_LOG" | head -n 1 | tr -d '\r')
[[ $GENESIS_HASH =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die "failed to parse Genesis hash from $GENESIS_LOG"
[[ $SHRED_VERSION =~ ^[0-9]+$ ]] || die "failed to parse Shred version from $GENESIS_LOG"

INFO_TMP="$INFO_FILE.tmp.$$"
export GENESIS_HASH SHRED_VERSION LEDGER_DIR KEYS_DIR PRIMORDIAL_FILE GENESIS_LOG DEACTIVATE_FILE
export DEACTIVATE_COUNT="${#DEACTIVATE[@]}"
export IDENTITY_PK VOTE_PK STAKE_PK WITHDRAWER_PK BLS_PK
export BRIDGE_PROGRAM_ID AMM_PROGRAM_ID ESCROW_PROGRAM_ID NAMES_PROGRAM_ID SQUADS_PROGRAM_ID STAKE_POOL_PROGRAM_ID
export BRIDGE_CONFIG_PDA BRIDGE_VAULT_PDA AMM_CONFIG_PDA AMM_BURN_SINK_PDA AMM_TREASURY_PDA
export AUTHORITY_PK COSIGNER_PK AUTHORITY_PQ_PK COSIGNER_PQ_PK DEPLOYER_PK SYSTEM_PROGRAM_ID
export VAULT_LAMPORTS AUTHORITY_LAMPORTS LAMPORTS_PER_SIGNATURE FEE_BURN_PERCENT
export CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
node - "$INFO_TMP" <<'NODE'
const fs = require('node:fs');
const e = process.env;
const info = {
    network: 'PQSOL',
    clusterType: 'development',
    genesisHash: e.GENESIS_HASH,
    shredVersion: Number(e.SHRED_VERSION),
    inflation: 'none',
    faucet: null,
    lamportsPerSignature: Number(e.LAMPORTS_PER_SIGNATURE),
    feeBurnPercent: Number(e.FEE_BURN_PERCENT),
    ledger: e.LEDGER_DIR,
    keysDir: e.KEYS_DIR,
    primordialAccountsFile: e.PRIMORDIAL_FILE,
    genesisBuildLog: e.GENESIS_LOG,
    rpcUrl: e.PUBLIC_RPC_URL || '/rpc',
    localRpcUrl: 'http://127.0.0.1:8899',
    localWsUrl: 'ws://127.0.0.1:8900',
    deactivatedFeatureCount: Number(e.DEACTIVATE_COUNT),
    deactivatedFeaturesFile: e.DEACTIVATE_FILE,
    validator: {
        identity: e.IDENTITY_PK,
        voteAccount: e.VOTE_PK,
        stakeAccount: e.STAKE_PK,
        withdrawer: e.WITHDRAWER_PK,
        blsPubkey: e.BLS_PK,
    },
    programs: {
        bridgeProgramId: e.BRIDGE_PROGRAM_ID,
        ammProgramId: e.AMM_PROGRAM_ID,
        escrowProgramId: e.ESCROW_PROGRAM_ID,
        namesProgramId: e.NAMES_PROGRAM_ID,
        squadsProgramId: e.SQUADS_PROGRAM_ID,
        stakePoolProgramId: e.STAKE_POOL_PROGRAM_ID,
    },
    pdas: {
        bridgeConfig: e.BRIDGE_CONFIG_PDA,
        bridgeVault: e.BRIDGE_VAULT_PDA,
        ammConfig: e.AMM_CONFIG_PDA,
        ammBurnSink: e.AMM_BURN_SINK_PDA,
        ammTreasury: e.AMM_TREASURY_PDA,
    },
    accounts: {
        authority: e.AUTHORITY_PK,
        cosigner: e.COSIGNER_PK,
        deployer: e.DEPLOYER_PK,
        bridgeVault: {
            address: e.BRIDGE_VAULT_PDA,
            lamports: e.VAULT_LAMPORTS,
            edge: '1000000000',
            owner: e.SYSTEM_PROGRAM_ID,
        },
        authorityGas: {
            address: e.AUTHORITY_PQ_PK,
            lamports: e.AUTHORITY_LAMPORTS,
            edge: '3',
            owner: e.SYSTEM_PROGRAM_ID,
        },
    },
    keypairs: {
        identity: `${e.KEYS_DIR}/identity.json`,
        vote: `${e.KEYS_DIR}/vote.json`,
        stake: `${e.KEYS_DIR}/stake.json`,
        withdrawer: `${e.KEYS_DIR}/withdrawer.json`,
        bridgeProgram: `${e.KEYS_DIR}/bridge-program.json`,
        ammProgram: `${e.KEYS_DIR}/amm-program.json`,
        escrowProgram: `${e.KEYS_DIR}/escrow-program.json`,
        authority: `${e.KEYS_DIR}/authority.json`,
        cosigner: `${e.KEYS_DIR}/cosigner.json`,
        deployer: `${e.KEYS_DIR}/deployer.json`,
    },
    createdAt: e.CREATED_AT,
};
fs.writeFileSync(process.argv[2], `${JSON.stringify(info, null, 2)}\n`);
NODE
mv "$INFO_TMP" "$INFO_FILE"
chmod 644 "$INFO_FILE"

log "genesis complete"
log "  genesis hash:  $GENESIS_HASH"
log "  shred version: $SHRED_VERSION"
log "  base gas:      0.1 PQSOL (${LAMPORTS_PER_SIGNATURE} lamports/sig, ${FEE_BURN_PERCENT}% burn)"
log "  bridge vault:  $BRIDGE_VAULT_PDA (1,000,000,000 PQSOL)"
log "  authority gas: $AUTHORITY_PK (20 PQSOL)"
log "  info:          $INFO_FILE"
