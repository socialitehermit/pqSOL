import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  base58Encode,
  fetchTransactionWithV2,
  isValidEdgenetTxSig,
  normalizeEdgenetTxSig,
} from "./util.js";

export { base58Encode };

/*
 * Durable replay ledger for the isolated 2-of-2 co-signer.
 *
 * Every signed response is persisted synchronously before it is returned.
 * A retry with the same operation bindings and the same transaction message
 * replays the stored response byte-for-byte. A different transaction for the
 * same proof (for example a refreshed blockhash) is a controlled replacement
 * and is allowed only when the previous signature is proven non-landing from
 * finalized chain history. Rows created by older versions of the ledger are
 * never replayed or replaced.
 */

const U64_MAX = 0xffffffffffffffffn;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export const JOURNAL_DIRECTIONS = Object.freeze([
  "edgenet-release",
  "mainnet-unlock",
]);

const KIND_BY_DIRECTION = Object.freeze({
  "edgenet-release": "release",
  "mainnet-unlock": "unlock",
});

const OP_PREFIX_BY_DIRECTION = Object.freeze({
  "edgenet-release": "e_release",
  "mainnet-unlock": "m_unlock",
});

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function requireText(value, field, maxBytes = 4096) {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `${field} is required`);
  }
  const text = value.trim();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw httpError(400, `${field} is too long`);
  }
  return text;
}

function requireProof(value) {
  const text = requireText(value, "lockTxSig", 512);
  if (/\s/.test(text)) throw httpError(400, "lockTxSig is invalid");
  const normalized = normalizeEdgenetTxSig(text);
  return normalized !== null ? normalized : text;
}

function requireHash(value, field = "txMessageHash") {
  const text = requireText(value, field, 128);
  if (!HASH_PATTERN.test(text)) {
    throw httpError(400, `${field} must be a lowercase hex digest`);
  }
  return text;
}

function requireTxSignature(value, field = "txSignature") {
  const text = requireText(value, field, 128);
  const normalized = normalizeEdgenetTxSig(text);
  if (!normalized) {
    throw httpError(
      400,
      `${field} must be a base58 transaction signature or 64-char hex V2 transaction ID`,
    );
  }
  return normalized;
}

export function isTxSignature(value) {
  return isValidEdgenetTxSig(value);
}

export function normalizeDirection(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (
    ["edgenet-release", "release", "redeem", "e_release", "e_unlock"].includes(
      text,
    )
  ) {
    return "edgenet-release";
  }
  if (
    ["mainnet-unlock", "unlock", "deposit", "m_unlock"].includes(text)
  ) {
    return "mainnet-unlock";
  }
  throw httpError(
    400,
    "direction must be edgenet-release or mainnet-unlock",
  );
}

export function kindForDirection(direction) {
  return KIND_BY_DIRECTION[normalizeDirection(direction)];
}

/** Stable operation key for one proof in one direction. */
export function opKeyFor(direction, lockTxSig) {
  const normalized = normalizeDirection(direction);
  const proof = requireProof(lockTxSig);
  return `${OP_PREFIX_BY_DIRECTION[normalized]}:${proof}`;
}

/** Solana transaction id: base58 of the first (fee payer) signature. */
export function transactionId(tx) {
  if (!tx || !Array.isArray(tx.signatures) || tx.signatures.length === 0) {
    throw httpError(400, "transaction has no signatures");
  }
  const first = tx.signatures[0]?.signature;
  if (!first || first.length !== 64) {
    throw httpError(400, "transaction has no fee payer signature");
  }
  return base58Encode(first);
}

/** Deterministic JSON so binding equality is independent of key order. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function requireBindings(bindings, { direction, lockTxSig }) {
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) {
    throw httpError(400, "operation bindings are required");
  }
  const normalized = normalizeDirection(direction);
  const proof = requireProof(lockTxSig);
  if (
    bindings.direction !== undefined &&
    normalizeDirection(bindings.direction) !== normalized
  ) {
    throw httpError(400, "operation binding direction mismatch");
  }
  if (
    bindings.kind !== undefined &&
    normalizeDirection(bindings.kind) !== normalized
  ) {
    throw httpError(400, "operation binding kind mismatch");
  }
  if (
    typeof bindings.proofTxSig !== "string" ||
    bindings.proofTxSig.trim() !== proof
  ) {
    throw httpError(400, "operation binding does not match lockTxSig");
  }
  const out = { ...bindings };
  out.direction = normalized;
  out.kind = KIND_BY_DIRECTION[normalized];
  out.proofTxSig = proof;
  for (const field of [
    "owner",
    "destination",
    "amountRaw",
    "mainnetMint",
  ]) {
    if (typeof out[field] !== "string" || !out[field].trim()) {
      throw httpError(400, `${field} is required in operation bindings`);
    }
    out[field] = out[field].trim();
  }
  if (!/^[1-9]\d*$/.test(out.amountRaw)) {
    throw httpError(
      400,
      "amountRaw in operation bindings must be a positive integer string",
    );
  }
  if (BigInt(out.amountRaw) > U64_MAX) {
    throw httpError(400, "amountRaw in operation bindings exceeds a u64");
  }
  for (const field of ["amountLamports", "amountSplRaw"]) {
    if (out[field] === undefined) continue;
    if (typeof out[field] !== "string" || !/^[1-9]\d*$/.test(out[field])) {
      throw httpError(
        400,
        `${field} in operation bindings must be a positive integer string`,
      );
    }
    if (BigInt(out[field]) > U64_MAX) {
      throw httpError(400, `${field} in operation bindings exceeds a u64`);
    }
  }
  return out;
}

function parseJson(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isModernRow(row) {
  return (
    Boolean(row) &&
    row.journalVersion === 1 &&
    typeof row.bindingsJson === "string" &&
    typeof row.responseJson === "string" &&
    typeof row.txMessageHash === "string"
  );
}

function tableColumns(db, table) {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((column) => column.name),
  );
}

function migrate(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS signed_ops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      opKey TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      mint TEXT NOT NULL,
      amountRaw TEXT NOT NULL,
      proofTxSig TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    );
  `);
  const columns = tableColumns(db, "signed_ops");
  const additions = [
    ["updatedAt", "INTEGER"],
    ["journalVersion", "INTEGER"],
    ["generation", "INTEGER NOT NULL DEFAULT 1"],
    ["bindingsJson", "TEXT"],
    ["responseJson", "TEXT"],
    ["txSignature", "TEXT"],
    ["txMessageHash", "TEXT"],
    ["recentBlockhash", "TEXT"],
    ["signedAtSlot", "INTEGER"],
    ["signedAtBlockHeight", "INTEGER"],
    ["lastValidBlockHeight", "INTEGER"],
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE signed_ops ADD COLUMN ${name} ${type}`);
    }
  }
}

function optionalNonNegativeInteger(value, field) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw httpError(500, `co-signed response has an invalid ${field}`);
  }
  return value;
}

function normalizeSignedResult(signed, { requestRecentBlockhash }) {
  if (!signed || typeof signed !== "object" || Array.isArray(signed)) {
    throw httpError(500, "co-signer produced no response");
  }
  const response =
    signed.response && typeof signed.response === "object"
      ? signed.response
      : null;
  if (!response || Array.isArray(response)) {
    throw httpError(500, "co-signer produced no response object");
  }
  if (response.ok !== true) {
    throw httpError(500, "co-signer response is not ok");
  }
  let txSignature = signed.txSignature ?? null;
  if (txSignature !== null) {
    const normalizedSig = normalizeEdgenetTxSig(txSignature);
    if (!normalizedSig) {
      throw httpError(500, "co-signed response has an invalid transaction id");
    }
    txSignature = normalizedSig;
  } else if (response.simulated !== true) {
    throw httpError(500, "co-signed response is missing its transaction id");
  }
  let recentBlockhash =
    signed.recentBlockhash ?? requestRecentBlockhash ?? null;
  if (recentBlockhash !== null) {
    if (typeof recentBlockhash !== "string" || !recentBlockhash.trim()) {
      throw httpError(
        500,
        "co-signed response has an invalid recent blockhash",
      );
    }
    recentBlockhash = recentBlockhash.trim();
  }
  if (txSignature !== null && recentBlockhash === null) {
    throw httpError(500, "co-signed response is missing its recent blockhash");
  }
  return {
    response,
    txSignature,
    recentBlockhash,
    signedAtSlot: optionalNonNegativeInteger(
      signed.signedAtSlot,
      "signedAtSlot",
    ),
    signedAtBlockHeight: optionalNonNegativeInteger(
      signed.signedAtBlockHeight,
      "signedAtBlockHeight",
    ),
    lastValidBlockHeight: optionalNonNegativeInteger(
      signed.lastValidBlockHeight,
      "lastValidBlockHeight",
    ),
  };
}

function isFinalizedSignatureStatus(status, finalizedSlot) {
  if (status?.confirmationStatus === "finalized") return true;
  if (
    status?.confirmationStatus === "confirmed" ||
    status?.confirmationStatus === "processed"
  ) {
    return false;
  }
  return (
    Number.isSafeInteger(status?.slot) &&
    status.slot <= finalizedSlot &&
    (status.confirmations === null || status.confirmations === undefined)
  );
}

async function readRetentionFloor(connection) {
  const floors = [];
  for (const method of ["getFirstAvailableBlock", "getMinimumLedgerSlot"]) {
    if (typeof connection[method] !== "function") continue;
    try {
      const floor = await connection[method]();
      if (Number.isSafeInteger(floor) && floor >= 0) floors.push(floor);
    } catch {
      // Try the other retention source; fail closed if none succeed.
    }
  }
  if (!floors.length) return null;
  // The strictest (highest) floor is the oldest slot coverage may begin at.
  return Math.max(...floors);
}

/**
 * Proves from finalized chain history that a previously co-signed transaction
 * cannot land and did not move funds. Throws when chain metadata or retention
 * coverage is missing so callers fail closed.
 */
export async function proveTransactionNonLanding(
  connection,
  {
    txSignature: signature,
    recentBlockhash,
    signedAtSlot = null,
    signedAtBlockHeight = null,
    lastValidBlockHeight = null,
  } = {},
) {
  if (!connection || typeof connection !== "object") {
    throw new Error("independent chain connection is required");
  }
  const sig = requireTxSignature(signature, "stored txSignature");
  const blockhash = requireText(recentBlockhash, "stored recentBlockhash", 128);
  if (typeof connection.getSlot !== "function") {
    throw new Error("RPC connection cannot read finalized slot");
  }
  if (typeof connection.getBlockHeight !== "function") {
    throw new Error("RPC connection cannot read finalized block height");
  }
  const [finalizedSlot, finalizedBlockHeight] = await Promise.all([
    connection.getSlot("finalized"),
    connection.getBlockHeight("finalized"),
  ]);
  if (!Number.isSafeInteger(finalizedSlot) || finalizedSlot < 0) {
    throw new Error("RPC returned an invalid finalized slot");
  }
  if (!Number.isSafeInteger(finalizedBlockHeight) || finalizedBlockHeight < 0) {
    throw new Error("RPC returned an invalid finalized block height");
  }
  if (typeof connection.getSignatureStatuses !== "function") {
    throw new Error("RPC connection cannot read signature history");
  }
  const result = await connection.getSignatureStatuses([sig], {
    searchTransactionHistory: true,
  });
  const statuses = result?.value;
  if (!Array.isArray(statuses) || statuses.length !== 1) {
    throw new Error("RPC returned a malformed signature status response");
  }
  const status = statuses[0];
  if (status) {
    if (
      status.err === null ||
      status.err === undefined ||
      status.err === false
    ) {
      // Landed successfully: never replace.
      return false;
    }
    if (!isFinalizedSignatureStatus(status, finalizedSlot)) {
      // Failed only at processed/confirmed commitment; wait for finality.
      return false;
    }
    if (typeof connection.getTransaction === "function") {
      const historical = await fetchTransactionWithV2(connection, sig, {
        commitment: "finalized",
      });
      if (historical && historical.meta && historical.meta.err == null) {
        // Contradictory history: fail closed rather than replace.
        return false;
      }
    }
    return true;
  }

  if (!Number.isSafeInteger(signedAtSlot) || signedAtSlot < 0) {
    throw new Error(
      "stored signing slot is required to prove historical lookup coverage",
    );
  }
  if (finalizedSlot < signedAtSlot) return false;
  const retentionFloor = await readRetentionFloor(connection);
  if (retentionFloor === null) {
    throw new Error("RPC connection lacks historical retention coverage");
  }
  if (retentionFloor > signedAtSlot) {
    throw new Error(
      "stored signing slot is outside the RPC node's retained history",
    );
  }
  const contextSlot = result?.context?.slot;
  if (Number.isSafeInteger(contextSlot) && contextSlot < signedAtSlot) {
    throw new Error(
      "signature status context precedes the stored signing slot",
    );
  }

  if (typeof connection.getTransaction !== "function") {
    throw new Error("RPC connection cannot read transaction history");
  }
  const historical = await fetchTransactionWithV2(connection, sig, {
    commitment: "finalized",
  });
  if (historical) {
    // Historical lookup found the transaction despite a null status.
    return false;
  }
  if (typeof connection.isBlockhashValid !== "function") {
    throw new Error("RPC connection lacks finalized blockhash validation");
  }
  const validity = await connection.isBlockhashValid(blockhash, {
    commitment: "finalized",
  });
  if (validity?.value === true) {
    // Still valid: the transaction could still land.
    return false;
  }
  if (validity?.value !== false) {
    throw new Error("RPC returned an invalid blockhash validity response");
  }
  if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
    throw new Error(
      "stored lastValidBlockHeight is required to prove blockhash expiry",
    );
  }
  if (
    Number.isSafeInteger(signedAtBlockHeight) &&
    signedAtBlockHeight >= 0 &&
    lastValidBlockHeight < signedAtBlockHeight
  ) {
    throw new Error(
      "stored blockhash expiry height predates the stored signing height",
    );
  }
  if (finalizedBlockHeight <= lastValidBlockHeight) {
    // Finalized height has not passed the blockhash expiry height yet.
    return false;
  }
  return true;
}

export class SignatureJournal {
  constructor({ db, dbPath, now = () => Date.now(), proveNonLanded = null }) {
    if (db) {
      this.db = db;
    } else {
      if (typeof dbPath !== "string" || !dbPath.trim()) {
        throw new Error("SignatureJournal requires a database path");
      }
      if (dbPath !== ":memory:") {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      }
      this.db = new DatabaseSync(dbPath);
    }
    this.now = typeof now === "function" ? now : () => Date.now();
    this.proveNonLanded =
      typeof proveNonLanded === "function" ? proveNonLanded : null;
    this.locks = new Map();
    migrate(this.db);
  }

  close() {
    this.db.close();
  }

  countSignedOps() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM signed_ops").get().n;
  }

  getSignedOp(opKey) {
    return this.db
      .prepare("SELECT * FROM signed_ops WHERE opKey = ?")
      .get(opKey);
  }

  /** Authenticated read for recovery: returns the stored transaction id. */
  status({ kind, direction, lockTxSig } = {}) {
    const normalized = normalizeDirection(direction ?? kind);
    const proof = requireProof(lockTxSig);
    const opKey = opKeyFor(normalized, proof);
    const row = this.getSignedOp(opKey);
    if (!row) return { signature: null };
    if (!isModernRow(row)) {
      throw httpError(
        409,
        `operation ${opKey} was signed by a legacy ledger row with no recorded transaction id`,
      );
    }
    const response = parseJson(row.responseJson);
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw httpError(409, `stored response for ${opKey} is unreadable`);
    }
    if (row.txSignature === null || row.txSignature === undefined) {
      if (response.simulated === true) return { signature: null };
      throw httpError(
        409,
        `signed operation ${opKey} is missing its transaction id`,
      );
    }
    if (!isTxSignature(row.txSignature)) {
      throw httpError(
        409,
        `signed operation ${opKey} has an invalid transaction id`,
      );
    }
    return { signature: row.txSignature };
  }

  async withOpLock(opKey, fn) {
    const previous = this.locks.get(opKey) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => gate);
    this.locks.set(opKey, queued);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(opKey) === queued) this.locks.delete(opKey);
    }
  }

  /**
   * Signs or replays/replaces one operation under an exclusive per-opKey lock.
   */
  async sign({
    direction,
    lockTxSig,
    bindings,
    txMessageHash,
    recentBlockhash = null,
    proveNonLanded = null,
    sign,
  } = {}) {
    const normalizedDirection = normalizeDirection(direction);
    const proof = requireProof(lockTxSig);
    const normalizedBindings = requireBindings(bindings, {
      direction: normalizedDirection,
      lockTxSig: proof,
    });
    const messageHash = requireHash(txMessageHash);
    const requestBlockhash =
      recentBlockhash === null || recentBlockhash === undefined
        ? null
        : requireText(recentBlockhash, "recentBlockhash", 128);
    if (typeof sign !== "function") {
      throw new Error("SignatureJournal.sign requires a sign callback");
    }
    const opKey = opKeyFor(normalizedDirection, proof);
    const bindingsJson = canonicalJson(normalizedBindings);
    const mint = normalizedBindings.mainnetMint;

    return this.withOpLock(opKey, async () => {
      const existing = this.getSignedOp(opKey);
      if (!existing) {
        const signed = await sign();
        const result = normalizeSignedResult(signed, {
          requestRecentBlockhash: requestBlockhash,
        });
        const now = this.now();
        try {
          this.db
            .prepare(
              `INSERT INTO signed_ops (
                 opKey, kind, mint, amountRaw, proofTxSig, createdAt, updatedAt,
                 journalVersion, generation, bindingsJson, responseJson,
                 txSignature, txMessageHash, recentBlockhash,
                 signedAtSlot, signedAtBlockHeight, lastValidBlockHeight
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              opKey,
              KIND_BY_DIRECTION[normalizedDirection],
              mint,
              normalizedBindings.amountRaw,
              proof,
              now,
              now,
              bindingsJson,
              JSON.stringify(result.response),
              result.txSignature,
              messageHash,
              result.recentBlockhash,
              result.signedAtSlot,
              result.signedAtBlockHeight,
              result.lastValidBlockHeight,
            );
        } catch (err) {
          if (String(err?.message || "").includes("UNIQUE")) {
            throw httpError(409, `operation already signed: ${opKey}`);
          }
          throw err;
        }
        return result.response;
      }

      if (!isModernRow(existing)) {
        throw httpError(
          409,
          `operation already signed in a legacy ledger row: ${opKey}`,
        );
      }
      let storedBindings;
      try {
        storedBindings = parseJson(existing.bindingsJson);
      } catch {
        storedBindings = null;
      }
      if (!storedBindings || typeof storedBindings !== "object") {
        throw httpError(409, `stored bindings for ${opKey} are unreadable`);
      }
      if (canonicalJson(storedBindings) !== bindingsJson) {
        throw httpError(
          409,
          `operation already signed with different bindings: ${opKey}`,
        );
      }
      const storedResponse = parseJson(existing.responseJson);
      if (
        !storedResponse ||
        typeof storedResponse !== "object" ||
        Array.isArray(storedResponse)
      ) {
        throw httpError(409, `stored response for ${opKey} is unreadable`);
      }

      if (existing.txMessageHash === messageHash) {
        return storedResponse;
      }

      const prover = proveNonLanded ?? this.proveNonLanded;
      if (typeof prover !== "function") {
        throw httpError(
          409,
          `previous signature for ${opKey} cannot be proven non-landing`,
        );
      }
      let proven;
      try {
        proven = await prover({
          direction: normalizedDirection,
          kind: KIND_BY_DIRECTION[normalizedDirection],
          opKey,
          txSignature: existing.txSignature,
          recentBlockhash: existing.recentBlockhash,
          txMessageHash: existing.txMessageHash,
          signedAtSlot: existing.signedAtSlot,
          signedAtBlockHeight: existing.signedAtBlockHeight,
          lastValidBlockHeight: existing.lastValidBlockHeight,
          response: storedResponse,
          bindings: storedBindings,
        });
      } catch (err) {
        if (Number.isInteger(err?.status) && err.status === 503) throw err;
        throw httpError(
          503,
          `previous signature status for ${opKey} could not be verified: ${
            err?.message || "unknown error"
          }`,
        );
      }
      if (proven !== true) {
        throw httpError(
          409,
          `previous signed transaction for ${opKey} may still land; replacement refused`,
        );
      }

      const signed = await sign();
      const result = normalizeSignedResult(signed, {
        requestRecentBlockhash: requestBlockhash,
      });
      const now = this.now();
      const updated = this.db
        .prepare(
          `UPDATE signed_ops
              SET kind = ?, mint = ?, amountRaw = ?, proofTxSig = ?, updatedAt = ?,
                  journalVersion = 1, generation = generation + 1,
                  bindingsJson = ?, responseJson = ?, txSignature = ?,
                  txMessageHash = ?, recentBlockhash = ?,
                  signedAtSlot = ?, signedAtBlockHeight = ?,
                  lastValidBlockHeight = ?
            WHERE opKey = ? AND journalVersion = 1 AND generation = ?
              AND txMessageHash = ?`,
        )
        .run(
          KIND_BY_DIRECTION[normalizedDirection],
          mint,
          normalizedBindings.amountRaw,
          proof,
          now,
          bindingsJson,
          JSON.stringify(result.response),
          result.txSignature,
          messageHash,
          result.recentBlockhash,
          result.signedAtSlot,
          result.signedAtBlockHeight,
          result.lastValidBlockHeight,
          opKey,
          existing.generation,
          existing.txMessageHash,
        );
      if (updated.changes !== 1) {
        throw httpError(
          409,
          `operation changed concurrently while replacing signature: ${opKey}`,
        );
      }
      return result.response;
    });
  }
}

export function openSignatureJournal({
  dbPath,
  db = null,
  now = () => Date.now(),
  proveNonLanded = null,
} = {}) {
  return new SignatureJournal({ db, dbPath, now, proveNonLanded });
}

export function hashTransactionMessage(messageBytes) {
  return crypto.createHash("sha256").update(messageBytes).digest("hex");
}

