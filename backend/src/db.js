import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_PATH } from "./config.js";

/*
 * SQLite (node:sqlite DatabaseSync) WAL store for the PQSOL L1 backend.
 * Exact integer amounts are stored as TEXT so u64 values never pass through
 * IEEE-754 Numbers.
 */

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS bridge_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL,
  mainnet_mint TEXT,
  amount_spl_raw TEXT NOT NULL,
  amount_lamports TEXT NOT NULL,
  mainnet_sender TEXT,
  edgenet_recipient TEXT,
  mainnet_recipient TEXT,
  edgenet_user TEXT,
  mainnet_lock_tx_sig TEXT,
  edgenet_release_tx_sig TEXT,
  edgenet_return_tx_sig TEXT,
  mainnet_unlock_tx_sig TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS bridge_transfers_deposit_lock
  ON bridge_transfers (mainnet_lock_tx_sig)
  WHERE mainnet_lock_tx_sig IS NOT NULL AND direction = 'deposit';
CREATE UNIQUE INDEX IF NOT EXISTS bridge_transfers_return_sig
  ON bridge_transfers (edgenet_return_tx_sig)
  WHERE edgenet_return_tx_sig IS NOT NULL AND direction = 'return';
CREATE INDEX IF NOT EXISTS bridge_transfers_created
  ON bridge_transfers (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS bridge_transfers_sender
  ON bridge_transfers (mainnet_sender);
CREATE INDEX IF NOT EXISTS bridge_transfers_recipient
  ON bridge_transfers (edgenet_recipient);
CREATE INDEX IF NOT EXISTS bridge_transfers_mainnet_recipient
  ON bridge_transfers (mainnet_recipient);

CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  owner TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  fingerprint TEXT,
  proofs TEXT NOT NULL DEFAULT '[]',
  refs TEXT NOT NULL DEFAULT '{}',
  receipt TEXT,
  error TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS operations_owner_status
  ON operations (owner, status, createdAt);
CREATE INDEX IF NOT EXISTS operations_status_kind
  ON operations (status, kind);
CREATE INDEX IF NOT EXISTS operations_fingerprint
  ON operations (fingerprint);

CREATE TABLE IF NOT EXISTS token_metadata (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  description TEXT NOT NULL,
  uri TEXT NOT NULL,
  image_url TEXT NOT NULL,
  image_bytes BLOB,
  image_width INTEGER,
  image_height INTEGER,
  document TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS token_metadata_uri ON token_metadata (uri);

CREATE TABLE IF NOT EXISTS trades_cache (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT NOT NULL,
  side TEXT NOT NULL,
  trader TEXT NOT NULL,
  edge_amount TEXT NOT NULL,
  token_amount TEXT NOT NULL,
  fee TEXT NOT NULL,
  signature TEXT NOT NULL,
  slot INTEGER,
  log_index INTEGER NOT NULL,
  block_time INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (signature, log_index)
);
CREATE INDEX IF NOT EXISTS trades_cache_mint_id
  ON trades_cache (mint, id DESC);
CREATE INDEX IF NOT EXISTS trades_cache_signature
  ON trades_cache (signature);

CREATE TABLE IF NOT EXISTS known_markets (
  mint TEXT PRIMARY KEY,
  discovered_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pq_tx_archive (
  txid TEXT PRIMARY KEY,
  slot INTEGER NOT NULL,
  block_time INTEGER,
  wire_bytes INTEGER NOT NULL,
  wire_base64 TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  archived_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pq_tx_archive_slot
  ON pq_tx_archive (slot DESC, archived_at DESC);

CREATE TABLE IF NOT EXISTS known_names (
  name TEXT PRIMARY KEY,
  owner TEXT,
  target TEXT,
  first_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS known_names_first_seen
  ON known_names (first_seen DESC, name ASC);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function nowMs() {
  return Date.now();
}

export function applySchema(db) {
  db.exec(SCHEMA);
  return db;
}

export function openDatabase(dbPath = DB_PATH) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    applySchema(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    throw err;
  }
}

let singleton = null;

export function getDb() {
  if (!singleton) singleton = openDatabase(DB_PATH);
  return singleton;
}

export function closeDb() {
  if (singleton) {
    try {
      singleton.close();
    } catch {
      /* already closed */
    }
    singleton = null;
  }
}

/* ------------------------------------------------------------------ */
/* meta                                                                */
/* ------------------------------------------------------------------ */

export function getMeta(key, db = getDb()) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : null;
}

export function setMeta(key, value, db = getDb()) {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, String(value));
}

/* ------------------------------------------------------------------ */
/* operations journal                                                  */
/* ------------------------------------------------------------------ */

function parseJson(value, fallback) {
  if (typeof value !== "string" || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function mapOperation(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    owner: row.owner,
    stage: row.stage,
    status: row.status,
    fingerprint: row.fingerprint,
    proofs: parseJson(row.proofs, []),
    refs: parseJson(row.refs, {}),
    receipt: row.receipt ? parseJson(row.receipt, row.receipt) : null,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function insertOperation(operation = {}, db = getDb()) {
  const now = operation.now ?? nowMs();
  const createdAt = operation.createdAt ?? now;
  const updatedAt = operation.updatedAt ?? createdAt;
  db.prepare(
    `INSERT INTO operations
       (id, kind, owner, stage, status, fingerprint, proofs, refs, receipt, error, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    operation.id,
    operation.kind,
    operation.owner ?? "",
    operation.stage ?? "init",
    operation.status ?? "pending",
    operation.fingerprint ?? null,
    JSON.stringify(operation.proofs ?? []),
    JSON.stringify(operation.refs ?? {}),
    operation.receipt === undefined || operation.receipt === null
      ? null
      : JSON.stringify(operation.receipt),
    operation.error ?? null,
    createdAt,
    updatedAt,
  );
  return getOperation(operation.id, db);
}

const OPERATION_COLUMNS = Object.freeze({
  kind: "kind",
  owner: "owner",
  stage: "stage",
  status: "status",
  fingerprint: "fingerprint",
  proofs: "proofs",
  refs: "refs",
  receipt: "receipt",
  error: "error",
});

export function updateOperation(id, patch = {}, db = getDb()) {
  const sets = [];
  const params = [];
  for (const [key, column] of Object.entries(OPERATION_COLUMNS)) {
    if (patch[key] === undefined) continue;
    let value = patch[key];
    if (key === "proofs") value = JSON.stringify(value ?? []);
    if (key === "refs") value = JSON.stringify(value ?? {});
    if (key === "receipt") {
      value = value === null ? null : JSON.stringify(value);
    }
    sets.push(`${column} = ?`);
    params.push(value);
  }
  sets.push("updatedAt = ?");
  params.push(patch.updatedAt ?? nowMs());
  params.push(id);
  db.prepare(`UPDATE operations SET ${sets.join(", ")} WHERE id = ?`).run(
    ...params,
  );
  return getOperation(id, db);
}

export function getOperation(id, db = getDb()) {
  const row = db.prepare("SELECT * FROM operations WHERE id = ?").get(id);
  return mapOperation(row);
}

export function listOperations({ limit = 50, db = getDb() } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  return db
    .prepare("SELECT * FROM operations ORDER BY createdAt DESC LIMIT ?")
    .all(safeLimit)
    .map(mapOperation);
}

/* ------------------------------------------------------------------ */
/* bridge transfers                                                    */
/* ------------------------------------------------------------------ */

function mapTransfer(row) {
  if (!row) return null;
  return {
    id: row.id,
    direction: row.direction,
    mainnetMint: row.mainnet_mint,
    amountSplRaw: row.amount_spl_raw,
    amountLamports: row.amount_lamports,
    mainnetSender: row.mainnet_sender,
    edgenetRecipient: row.edgenet_recipient,
    mainnetRecipient: row.mainnet_recipient,
    edgenetUser: row.edgenet_user,
    mainnetLockTxSig: row.mainnet_lock_tx_sig,
    edgenetReleaseTxSig: row.edgenet_release_tx_sig,
    edgenetReturnTxSig: row.edgenet_return_tx_sig,
    mainnetUnlockTxSig: row.mainnet_unlock_tx_sig,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function stringAmount(value) {
  if (typeof value === "bigint") return value.toString();
  return value === undefined || value === null ? null : String(value);
}

export function insertBridgeTransfer(record = {}, db = getDb()) {
  const now = record.now ?? nowMs();
  const createdAt = record.createdAt ?? now;
  const updatedAt = record.updatedAt ?? createdAt;
  const result = db
    .prepare(
      `INSERT INTO bridge_transfers (
         direction, mainnet_mint, amount_spl_raw, amount_lamports,
         mainnet_sender, edgenet_recipient, mainnet_recipient, edgenet_user,
         mainnet_lock_tx_sig, edgenet_release_tx_sig, edgenet_return_tx_sig,
         mainnet_unlock_tx_sig, status, error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.direction,
      record.mainnetMint ?? null,
      stringAmount(record.amountSplRaw),
      stringAmount(record.amountLamports),
      record.mainnetSender ?? null,
      record.edgenetRecipient ?? null,
      record.mainnetRecipient ?? null,
      record.edgenetUser ?? null,
      record.mainnetLockTxSig ?? null,
      record.edgenetReleaseTxSig ?? null,
      record.edgenetReturnTxSig ?? null,
      record.mainnetUnlockTxSig ?? null,
      record.status ?? "pending",
      record.error ?? null,
      createdAt,
      updatedAt,
    );
  return getBridgeTransfer(Number(result.lastInsertRowid), db);
}

const TRANSFER_COLUMNS = Object.freeze({
  mainnetMint: "mainnet_mint",
  amountSplRaw: "amount_spl_raw",
  amountLamports: "amount_lamports",
  mainnetSender: "mainnet_sender",
  edgenetRecipient: "edgenet_recipient",
  mainnetRecipient: "mainnet_recipient",
  edgenetUser: "edgenet_user",
  mainnetLockTxSig: "mainnet_lock_tx_sig",
  edgenetReleaseTxSig: "edgenet_release_tx_sig",
  edgenetReturnTxSig: "edgenet_return_tx_sig",
  mainnetUnlockTxSig: "mainnet_unlock_tx_sig",
  status: "status",
  error: "error",
});

export function updateBridgeTransfer(id, patch = {}, db = getDb()) {
  const sets = [];
  const params = [];
  for (const [key, column] of Object.entries(TRANSFER_COLUMNS)) {
    if (patch[key] === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(
      key === "amountSplRaw" || key === "amountLamports"
        ? stringAmount(patch[key])
        : patch[key],
    );
  }
  sets.push("updated_at = ?");
  params.push(patch.updatedAt ?? nowMs());
  params.push(id);
  db.prepare(
    `UPDATE bridge_transfers SET ${sets.join(", ")} WHERE id = ?`,
  ).run(...params);
  return getBridgeTransfer(id, db);
}

export function getBridgeTransfer(id, db = getDb()) {
  const row = db.prepare("SELECT * FROM bridge_transfers WHERE id = ?").get(id);
  return mapTransfer(row);
}

export function findBridgeTransferByLockSig(sig, db = getDb()) {
  const row = db
    .prepare(
      `SELECT * FROM bridge_transfers
        WHERE mainnet_lock_tx_sig = ? AND direction = 'deposit' LIMIT 1`,
    )
    .get(sig);
  return mapTransfer(row);
}

export function findBridgeTransferByReturnSig(sig, db = getDb()) {
  const row = db
    .prepare(
      `SELECT * FROM bridge_transfers
        WHERE edgenet_return_tx_sig = ? AND direction = 'return' LIMIT 1`,
    )
    .get(sig);
  return mapTransfer(row);
}

export function listBridgeTransfers({
  address = null,
  limit = 50,
  db = getDb(),
} = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  if (!address) {
    return db
      .prepare("SELECT * FROM bridge_transfers ORDER BY id DESC LIMIT ?")
      .all(safeLimit)
      .map(mapTransfer);
  }
  return db
    .prepare(
      `SELECT * FROM bridge_transfers
        WHERE mainnet_sender = ? OR edgenet_recipient = ?
           OR mainnet_recipient = ? OR edgenet_user = ?
           OR mainnet_lock_tx_sig = ? OR edgenet_release_tx_sig = ?
           OR edgenet_return_tx_sig = ? OR mainnet_unlock_tx_sig = ?
        ORDER BY id DESC LIMIT ?`,
    )
    .all(
      address,
      address,
      address,
      address,
      address,
      address,
      address,
      address,
      safeLimit,
    )
    .map(mapTransfer);
}

/* ------------------------------------------------------------------ */
/* token metadata                                                      */
/* ------------------------------------------------------------------ */

function mapMetadata(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    symbol: row.symbol,
    description: row.description,
    uri: row.uri,
    imageUrl: row.image_url,
    imageBytes: row.image_bytes,
    imageWidth: row.image_width,
    imageHeight: row.image_height,
    document: row.document,
    createdAt: row.created_at,
  };
}

export function insertTokenMetadata(record = {}, db = getDb()) {
  const createdAt = record.createdAt ?? nowMs();
  const document =
    typeof record.document === "string"
      ? record.document
      : JSON.stringify(record.document ?? {});
  db.prepare(
    `INSERT INTO token_metadata (
       id, name, symbol, description, uri, image_url,
       image_bytes, image_width, image_height, document, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.name,
    record.symbol,
    record.description,
    record.uri,
    record.imageUrl,
    record.imageBytes ?? null,
    record.imageWidth ?? null,
    record.imageHeight ?? null,
    document,
    createdAt,
  );
  return getTokenMetadata(record.id, db);
}

export function getTokenMetadata(id, db = getDb()) {
  const row = db.prepare("SELECT * FROM token_metadata WHERE id = ?").get(id);
  return mapMetadata(row);
}

export function findTokenMetadataByUri(uri, db = getDb()) {
  const row = db
    .prepare("SELECT * FROM token_metadata WHERE uri = ? LIMIT 1")
    .get(uri);
  return mapMetadata(row);
}

/* ------------------------------------------------------------------ */
/* trades cache                                                        */
/* ------------------------------------------------------------------ */

function mapTrade(row) {
  if (!row) return null;
  return {
    id: row.id,
    mint: row.mint,
    side: row.side,
    trader: row.trader,
    edgeAmount: row.edge_amount,
    tokenAmount: row.token_amount,
    fee: row.fee,
    signature: row.signature,
    slot: row.slot,
    logIndex: row.log_index,
    blockTime: row.block_time,
    createdAt: row.created_at,
  };
}

export function insertTrade(trade = {}, db = getDb()) {
  const createdAt = trade.createdAt ?? nowMs();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO trades_cache (
         mint, side, trader, edge_amount, token_amount, fee,
         signature, slot, log_index, block_time, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      trade.mint,
      trade.side,
      trade.trader,
      stringAmount(trade.edgeAmount),
      stringAmount(trade.tokenAmount),
      stringAmount(trade.fee),
      trade.signature,
      trade.slot === undefined || trade.slot === null
        ? null
        : Number(trade.slot),
      Number(trade.logIndex ?? 0),
      trade.blockTime === undefined || trade.blockTime === null
        ? null
        : Number(trade.blockTime),
      createdAt,
    );
  return Number(result.changes) > 0;
}

export function listTradesForMint(
  mint,
  { limit = 50, db = getDb() } = {},
) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  return db
    .prepare(
      `SELECT * FROM trades_cache WHERE mint = ?
        ORDER BY id DESC LIMIT ?`,
    )
    .all(mint, safeLimit)
    .map(mapTrade);
}

export function listRecentTrades({ limit = 50, db = getDb() } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  return db
    .prepare("SELECT * FROM trades_cache ORDER BY id DESC LIMIT ?")
    .all(safeLimit)
    .map(mapTrade);
}

/* ------------------------------------------------------------------ */
/* known markets (persists discovered mints across ledger pruning)     */
/* ------------------------------------------------------------------ */

export function rememberMarketMint(mint, db = getDb()) {
  if (typeof mint !== "string" || !mint) return false;
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO known_markets (mint, discovered_at)
       VALUES (?, ?)`,
    )
    .run(mint, nowMs());
  return Number(result.changes) > 0;
}

export function listKnownMarketMints(db = getDb()) {
  return db
    .prepare("SELECT mint FROM known_markets ORDER BY discovered_at ASC")
    .all()
    .map((row) => row.mint);
}

/* ------------------------------------------------------------------ */
/* known .pq names (edge-names index across ledger pruning)            */
/* ------------------------------------------------------------------ */

function mapKnownName(row) {
  if (!row) return null;
  return {
    name: row.name,
    owner: row.owner ?? null,
    target: row.target ?? null,
    firstSeen: Number(row.first_seen),
  };
}

/**
 * Inserts or refreshes a known .pq name. Accepts either
 * `rememberName({ name, owner, target, firstSeen }, db)` or
 * `rememberName(name, owner, target, db)`. `first_seen` is preserved on update.
 */
export function rememberName(entry, ownerOrDb, target, db = getDb()) {
  let row;
  if (typeof entry === "string") {
    if (ownerOrDb && typeof ownerOrDb.prepare === "function") {
      db = ownerOrDb;
      row = { name: entry, owner: target ?? null, target: null };
    } else {
      row = { name: entry, owner: ownerOrDb ?? null, target: target ?? null };
    }
  } else if (entry && typeof entry === "object") {
    row = entry;
    if (ownerOrDb && typeof ownerOrDb.prepare === "function") db = ownerOrDb;
  } else {
    throw new TypeError("rememberName expects a name or entry object");
  }
  if (typeof row.name !== "string" || !row.name) return null;
  const firstSeen = Number.isFinite(row.firstSeen) ? row.firstSeen : nowMs();
  db.prepare(
    `INSERT INTO known_names (name, owner, target, first_seen)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       owner = COALESCE(excluded.owner, known_names.owner),
       target = COALESCE(excluded.target, known_names.target)`,
  ).run(row.name, row.owner ?? null, row.target ?? null, firstSeen);
  const saved = db
    .prepare("SELECT * FROM known_names WHERE name = ?")
    .get(row.name);
  return mapKnownName(saved);
}

export function listKnownNames(options = {}, maybeDb) {
  let db = maybeDb;
  let limit = 200;
  if (options && typeof options.prepare === "function") {
    db = options;
  } else if (options && typeof options === "object") {
    if (Number.isFinite(options.limit)) limit = options.limit;
    if (options.db) db = options.db;
  }
  const handle = db ?? getDb();
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
  return handle
    .prepare(
      "SELECT * FROM known_names ORDER BY first_seen DESC, name ASC LIMIT ?",
    )
    .all(safeLimit)
    .map(mapKnownName);
}

/* ------------------------------------------------------------------ */
/* pq_tx_archive (persists finalized V2 ML-DSA-44 txs past pruning)    */
/* ------------------------------------------------------------------ */

function mapPqArchiveRow(row) {
  if (!row) return null;
  let summary = {};
  try {
    summary = JSON.parse(row.summary_json || "{}");
  } catch {
    summary = {};
  }
  return {
    txid: row.txid,
    slot: Number(row.slot),
    blockTime: row.block_time === null || row.block_time === undefined ? null : Number(row.block_time),
    wireBytes: Number(row.wire_bytes),
    wireBase64: row.wire_base64,
    summary,
    archivedAt: Number(row.archived_at),
  };
}

export function upsertPqTxArchive(entry, db = getDb()) {
  if (!entry || typeof entry.txid !== "string" || !entry.txid || typeof entry.wireBase64 !== "string") {
    return false;
  }
  const now = nowMs();
  const result = db
    .prepare(
      `INSERT INTO pq_tx_archive (txid, slot, block_time, wire_bytes, wire_base64, summary_json, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(txid) DO UPDATE SET
         slot = excluded.slot,
         block_time = COALESCE(excluded.block_time, pq_tx_archive.block_time),
         wire_bytes = excluded.wire_bytes,
         wire_base64 = excluded.wire_base64,
         summary_json = excluded.summary_json`,
    )
    .run(
      entry.txid.toLowerCase(),
      Number(entry.slot ?? 0),
      entry.blockTime === undefined || entry.blockTime === null ? null : Number(entry.blockTime),
      Number(entry.wireBytes ?? 0),
      entry.wireBase64,
      JSON.stringify(entry.summary ?? {}),
      now,
    );
  return Number(result.changes) > 0;
}

export function getPqTxArchive(txid, db = getDb()) {
  if (typeof txid !== "string" || !txid) return null;
  const row = db
    .prepare("SELECT * FROM pq_tx_archive WHERE txid = ?")
    .get(txid.toLowerCase());
  return mapPqArchiveRow(row);
}

export function listPqTxArchive({ limit = 20, db = getDb() } = {}) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  return db
    .prepare("SELECT * FROM pq_tx_archive ORDER BY slot DESC, archived_at DESC LIMIT ?")
    .all(safeLimit)
    .map(mapPqArchiveRow);
}

