import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BACKEND_DIR = path.resolve(SRC_DIR, "..");
export const PROJECT_DIR = path.resolve(BACKEND_DIR, "..");

/** Minimal .env loader (no dependency); existing process env always wins. */
function loadDotEnv() {
  let text;
  try {
    text = fs.readFileSync(path.join(BACKEND_DIR, ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const bool = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  return fallback;
};

const text = (value, fallback = "") =>
  value === undefined || value === null ? fallback : String(value).trim();

function resolvePath(raw, fallback) {
  const value = text(raw);
  if (!value) return fallback;
  return path.isAbsolute(value) ? value : path.resolve(BACKEND_DIR, value);
}

function resolveDbPath(raw, fallback) {
  const value = text(raw);
  if (!value) return fallback;
  if (value === ":memory:") return value;
  return path.isAbsolute(value) ? value : path.resolve(BACKEND_DIR, value);
}

/* ------------------------------------------------------------------ */
/* HTTP + co-signer                                                    */
/* ------------------------------------------------------------------ */

export const HOST = text(process.env.HOST) || "127.0.0.1";
export const PORT = num(process.env.PORT, 3500);
export const COSIGNER_PORT = num(process.env.COSIGNER_PORT, 3501);
export const COSIGNER_URL = (
  text(process.env.COSIGNER_URL) || `http://127.0.0.1:${COSIGNER_PORT}`
).replace(/\/+$/, "");
export const COSIGNER_SHARED_SECRET = text(
  process.env.COSIGNER_SHARED_SECRET,
);
export const CORS_ORIGIN = text(process.env.CORS_ORIGIN) || "*";

export const PUBLIC_BASE_URL = text(process.env.PUBLIC_BASE_URL);
export const PUBLIC_SITE_URL = text(process.env.PUBLIC_SITE_URL);
export const PUBLIC_API_URL = text(process.env.PUBLIC_API_URL);
export const PUBLIC_RPC_URL = text(process.env.PUBLIC_RPC_URL);
export const EDGENET_SHRED_VERSION = (() => {
  const raw = text(process.env.EDGENET_SHRED_VERSION);
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  try {
    const infoPath = text(process.env.GENESIS_INFO_PATH) || "/var/lib/edgenet-l1/genesis-info.json";
    const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
    if (Number.isSafeInteger(info?.shredVersion) && info.shredVersion > 0) {
      return info.shredVersion;
    }
  } catch {
    /* optional */
  }
  return null;
})();

/* ------------------------------------------------------------------ */
/* Chains                                                              */
/* ------------------------------------------------------------------ */

// true  = simulated Mainnet side (opt-in for local testing; PQSOL is real)
// false = real Mainnet SPL / 2-of-2 multisig transactions (fail closed)
export const SIMULATE_MAINNET = bool(process.env.SIMULATE_MAINNET, false);

export const EDGENET_RPC_URL = text(
  process.env.EDGENET_RPC_URL,
  "http://127.0.0.1:8899",
);
export const MAINNET_RPC_URL = text(
  process.env.MAINNET_RPC_URL,
  "https://api.mainnet-beta.solana.com",
);

// Pinned public identifiers. Live operation reads these from the process env
// (or deploy.json when explicitly pinned by the deployment).
export const EDGE_MAINNET_MINT = text(process.env.EDGE_MAINNET_MINT);
export const MAINNET_BRIDGE_MULTISIG = text(
  process.env.MAINNET_BRIDGE_MULTISIG,
);
export const MAINNET_BRIDGE_VAULT = text(process.env.MAINNET_BRIDGE_VAULT);
export const EDGE_BRIDGE_PROGRAM_ID = text(process.env.EDGE_BRIDGE_PROGRAM_ID);
export const EDGE_AMM_PROGRAM_ID = text(process.env.EDGE_AMM_PROGRAM_ID);
export const NAMES_PROGRAM_ID = text(process.env.NAMES_PROGRAM_ID);
export const EDGENET_AUTHORITY_PUBKEY = text(
  process.env.EDGENET_AUTHORITY_PUBKEY || process.env.EDGE_AUTHORITY_PUBKEY,
);
export const EDGENET_COSIGNER_PUBKEY = text(
  process.env.EDGENET_COSIGNER_PUBKEY || process.env.EDGE_COSIGNER_PUBKEY,
);
export const EDGENET_AUTHORITY_PQ_PUBKEY = text(
  process.env.EDGENET_AUTHORITY_PQ_PUBKEY,
);
export const EDGENET_COSIGNER_PQ_PUBKEY = text(
  process.env.EDGENET_COSIGNER_PQ_PUBKEY,
);
export const MAINNET_PQ_VAULT_PROGRAM_ID = text(
  process.env.MAINNET_PQ_VAULT_PROGRAM_ID,
);
export const MAINNET_XMSS_AUTHORITY_ROOT = text(
  process.env.MAINNET_XMSS_AUTHORITY_ROOT,
);
export const MAINNET_XMSS_COSIGNER_ROOT = text(
  process.env.MAINNET_XMSS_COSIGNER_ROOT,
);

/* ------------------------------------------------------------------ */
/* Filesystem layout                                                    */
/* ------------------------------------------------------------------ */

export const DATA_DIR = resolvePath(
  process.env.DATA_DIR,
  path.join(BACKEND_DIR, "data"),
);
export const DB_PATH = resolveDbPath(
  process.env.DB_PATH,
  path.join(DATA_DIR, "edgenet.db"),
);
export const COSIGNER_DB_PATH = resolveDbPath(
  process.env.COSIGNER_DB_PATH,
  path.join(DATA_DIR, "cosigner.db"),
);
export const AUTHORITY_KEY_PATH = resolvePath(
  process.env.AUTHORITY_KEY_PATH,
  path.join(DATA_DIR, "authority.json"),
);
export const COSIGNER_KEY_PATH = resolvePath(
  process.env.COSIGNER_KEY_PATH,
  path.join(DATA_DIR, "cosigner.json"),
);
export const AUTHORITY_PQ_KEY_PATH = resolvePath(
  process.env.AUTHORITY_PQ_KEY_PATH,
  "",
);
export const COSIGNER_PQ_KEY_PATH = resolvePath(
  process.env.COSIGNER_PQ_KEY_PATH,
  "",
);
export const MAINNET_XMSS_AUTHORITY_PATH = resolvePath(
  process.env.MAINNET_XMSS_AUTHORITY_PATH,
  "",
);
export const MAINNET_XMSS_COSIGNER_PATH = resolvePath(
  process.env.MAINNET_XMSS_COSIGNER_PATH,
  "",
);
export const MAINNET_OPERATOR_KEY_PATH = resolvePath(
  process.env.MAINNET_OPERATOR_KEY_PATH ||
    process.env.MAINNET_BRIDGE_KEYPAIR,
  AUTHORITY_KEY_PATH,
);
export const DEPLOY_PATH = resolvePath(
  process.env.DEPLOY_PATH,
  path.join(PROJECT_DIR, "deploy.json"),
);
export const WEB_DIR = resolvePath(
  process.env.WEB_DIR,
  path.join(PROJECT_DIR, "web"),
);

/* ------------------------------------------------------------------ */
/* Timeouts, caches, rate limits                                        */
/* ------------------------------------------------------------------ */

export const RPC_TIMEOUT_MS = num(process.env.RPC_TIMEOUT_MS, 15000);
export const RPC_STATUS_TIMEOUT_MS = num(
  process.env.RPC_STATUS_TIMEOUT_MS,
  3000,
);
export const MARKETS_CACHE_TTL_MS = num(
  process.env.MARKETS_CACHE_TTL_MS,
  5000,
);
export const EXPLORER_CACHE_TTL_MS = num(
  process.env.EXPLORER_CACHE_TTL_MS,
  5000,
);
export const BRIDGE_CONFIRM_TIMEOUT_MS = num(
  process.env.BRIDGE_CONFIRM_TIMEOUT_MS,
  30000,
);
export const COSIGNER_REQUEST_TIMEOUT_MS = num(
  process.env.COSIGNER_REQUEST_TIMEOUT_MS,
  20000,
);

export const RATE_LIMIT_WINDOW_MS = num(
  process.env.RATE_LIMIT_WINDOW_MS,
  60_000,
);
export const RPC_RATE_LIMIT_MAX = num(process.env.RPC_RATE_LIMIT_MAX, 120);
export const BRIDGE_RATE_LIMIT_MAX = num(
  process.env.BRIDGE_RATE_LIMIT_MAX,
  30,
);
export const METADATA_RATE_LIMIT_MAX = num(
  process.env.METADATA_RATE_LIMIT_MAX,
  10,
);
export const API_RATE_LIMIT_MAX = num(process.env.API_RATE_LIMIT_MAX, 300);
export const NAMES_RATE_LIMIT_MAX = num(process.env.NAMES_RATE_LIMIT_MAX, 30);
export const STAKING_RATE_LIMIT_MAX = num(process.env.STAKING_RATE_LIMIT_MAX, 60);
export const RPC_MAX_BATCH = num(process.env.RPC_MAX_BATCH, 10);
export const RPC_MAX_BODY_BYTES = num(
  process.env.RPC_MAX_BODY_BYTES,
  256 * 1024,
);

/* ------------------------------------------------------------------ */
/* deploy.json reader + identifier resolution                          */
/* ------------------------------------------------------------------ */

let deployCache = { stamp: null, value: null };

export function readDeployFile() {
  let stamp = null;
  try {
    const stat = fs.statSync(DEPLOY_PATH);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    stamp = null;
  }
  if (stamp !== deployCache.stamp) {
    let value = null;
    if (stamp !== null) {
      try {
        value = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
      } catch {
        value = null;
      }
    }
    deployCache = { stamp, value };
  }
  return deployCache.value;
}

function deepGet(object, pathKeys) {
  let current = object;
  for (const key of pathKeys) {
    if (!current || typeof current !== "object") return undefined;
    current = current[key];
  }
  return current;
}

function firstText(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

export function resolveBridgeProgramId() {
  const deploy = readDeployFile();
  return firstText([
    EDGE_BRIDGE_PROGRAM_ID,
    deploy?.bridgeProgramId,
    deploy?.bridge?.programId,
    deploy?.bridgeProgram?.programId,
    deploy?.programs?.bridge,
    deploy?.bridgeProgram,
    deploy?.programId,
  ]);
}

export function resolveAmmProgramId() {
  const deploy = readDeployFile();
  return firstText([
    EDGE_AMM_PROGRAM_ID,
    deploy?.ammProgramId,
    deploy?.amm?.programId,
    deploy?.ammProgram?.programId,
    deploy?.programs?.amm,
    deploy?.ammProgram,
    deploy?.launchpadProgramId,
  ]);
}

export function resolveNamesProgramId() {
  const deploy = readDeployFile();
  return firstText([
    NAMES_PROGRAM_ID,
    deploy?.namesProgramId,
    deploy?.edgeNames?.programId,
  ]);
}

export function resolveEscrowProgramId() {
  const deploy = readDeployFile();
  return firstText([
    text(process.env.EDGE_ESCROW_PROGRAM_ID),
    deploy?.escrowProgramId,
    deploy?.edgeEscrow?.programId,
  ]);
}

export function resolveSquadsProgramId() {
  const deploy = readDeployFile();
  return firstText([
    text(process.env.PQ_SQUADS_PROGRAM_ID),
    deploy?.squadsProgramId,
    deploy?.pqSquads?.programId,
  ]);
}

export function resolveStakePoolProgramId() {
  const deploy = readDeployFile();
  return firstText([
    text(process.env.PQ_STAKE_POOL_PROGRAM_ID),
    deploy?.stakePoolProgramId,
    deploy?.pqStakePool?.programId,
  ]);
}

export function resolveAuthorityPubkey() {
  const deploy = readDeployFile();
  return firstText([
    EDGENET_AUTHORITY_PUBKEY,
    deploy?.authorityPubkey,
    deploy?.authority,
    deploy?.authorityPublicKey,
    deploy?.bridge?.authorityPubkey,
  ]);
}

export function resolveCosignerPubkey() {
  const deploy = readDeployFile();
  return firstText([
    EDGENET_COSIGNER_PUBKEY,
    deploy?.cosignerPubkey,
    deploy?.cosigner,
    deploy?.bridge?.cosignerPubkey,
  ]);
}

export function resolveL1AuthorityPubkey() {
  const deploy = readDeployFile();
  return firstText([
    EDGENET_AUTHORITY_PQ_PUBKEY,
    text(process.env.EDGENET_AUTHORITY_PQ_PUBKEY),
    deploy?.l1Authority,
    deploy?.authorityPq,
    deploy?.bridge?.l1Authority,
    resolveAuthorityPubkey(),
  ]);
}

export function resolveL1CosignerPubkey() {
  const deploy = readDeployFile();
  return firstText([
    EDGENET_COSIGNER_PQ_PUBKEY,
    text(process.env.EDGENET_COSIGNER_PQ_PUBKEY),
    deploy?.l1Cosigner,
    deploy?.cosignerPq,
    deploy?.bridge?.l1Cosigner,
    resolveCosignerPubkey(),
  ]);
}

export function resolveGenesisHash() {
  const deploy = readDeployFile();
  return firstText([
    text(process.env.EDGENET_GENESIS_HASH),
    deploy?.genesisHash,
    deploy?.edgenet?.genesisHash,
  ]);
}

