import { PublicKey } from "@solana/web3.js";
import {
  EDGENET_RPC_URL,
  RPC_TIMEOUT_MS,
  readDeployFile,
} from "./config.js";
import {
  createConnection,
  httpError,
  parseU64,
  toPublicKey,
  withTimeout,
} from "./util.js";
import { getDb } from "./db.js";

/*
 * `edge-escrow` scheduled & conditional $PQSOL payment indexer.
 *
 * Schedules are discovered from the program's signature history (both
 * EDGE_SCHEDULE_CREATE logs and compiled tag-0 instructions) and persisted in
 * SQLite so they survive ledger pruning. Account reads and ABI decoding match
 * programs/edge-escrow/src/state.rs byte for byte.
 */

export const ESCROW_DISCRIMINATOR = Buffer.from("EDGESC01", "ascii");
export const ESCROW_ACCOUNT_SIZE = 188;
export const ESCROW_SEED = Buffer.from("escrow", "utf8");
export const VAULT_SEED = Buffer.from("escrow-vault", "utf8");
export const MAX_MEMO_LEN = 55;
export const ESCROW_STATUS = Object.freeze({
  LOCKED: 0,
  CLAIMED: 1,
  CANCELLED: 2,
});

const DEFAULT_CACHE_TTL_MS = 5000;
const CREATE_LOG_RE = /EDGE_SCHEDULE_CREATE:([1-9A-HJ-NP-Za-km-z]{32,44}):/;
const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map(
  [...BASE58_ALPHABET].map((char, index) => [char, index]),
);

const KNOWN_SCHEDULES_SCHEMA = `
CREATE TABLE IF NOT EXISTS known_schedules (
  escrow TEXT PRIMARY KEY,
  discovered_at INTEGER NOT NULL
)`;

function resolveEscrowProgramId() {
  const env = process.env.ESCROW_PROGRAM_ID;
  if (typeof env === "string" && env.trim()) return env.trim();
  const deploy = readDeployFile();
  const candidates = [
    deploy?.escrowProgramId,
    deploy?.edgeEscrow?.programId,
    deploy?.escrow?.programId,
    deploy?.programs?.escrow,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

function base58Decode(text) {
  if (typeof text !== "string" || !text) return null;
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros += 1;
  const bytes = [];
  for (let i = zeros; i < text.length; i += 1) {
    const digit = BASE58_MAP.get(text[i]);
    if (digit === undefined) return null;
    let carry = digit;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = Buffer.alloc(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[zeros + i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

function instructionDataBytes(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (Array.isArray(raw)) return Buffer.from(raw);
  if (typeof raw === "string") {
    const decoded = base58Decode(raw);
    if (decoded) return decoded;
  }
  return Buffer.alloc(0);
}

function keyString(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value.toBase58 === "function") return value.toBase58();
  return String(value);
}

function coerceAccountData(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === "string") {
    try {
      return Buffer.from(raw, "base64");
    } catch {
      return null;
    }
  }
  if (Array.isArray(raw) && raw[0] === "base64" && typeof raw[1] === "string") {
    return Buffer.from(raw[1], "base64");
  }
  return null;
}

function edgeNumber(raw) {
  return Number(raw) / 1e9;
}

function u64le(value, field = "value") {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(parseU64(value, field), 0);
  return buffer;
}

/* ------------------------------------------------------------------ */
/* edge-escrow: account layout + PDAs                                  */
/* ------------------------------------------------------------------ */

/** Canonical escrow PDA: `[b"escrow", sender, schedule_id_le8]`. */
export function deriveEscrowPda(programId, sender, scheduleId) {
  const programKey = toPublicKey(programId, "escrowProgramId");
  const senderKey = toPublicKey(sender, "sender");
  const scheduleIdLe = u64le(scheduleId, "scheduleId");
  return PublicKey.findProgramAddressSync(
    [ESCROW_SEED, senderKey.toBuffer(), scheduleIdLe],
    programKey,
  )[0];
}

/** Canonical vault PDA: `[b"escrow-vault", escrow_pda]`. */
export function deriveEscrowVaultPda(programId, escrowPda) {
  const programKey = toPublicKey(programId, "escrowProgramId");
  const escrowKey = toPublicKey(escrowPda, "escrowPda");
  return PublicKey.findProgramAddressSync(
    [VAULT_SEED, escrowKey.toBuffer()],
    programKey,
  )[0];
}

/** Decodes the fixed 188-byte `EscrowAccount` layout (discriminator EDGESC01). */
export function decodeEscrowAccount(data) {
  let buffer;
  if (Buffer.isBuffer(data)) buffer = data;
  else if (data instanceof Uint8Array) buffer = Buffer.from(data);
  else if (typeof data === "string") buffer = Buffer.from(data, "base64");
  else if (Array.isArray(data) && typeof data[0] === "string") {
    buffer = Buffer.from(data[0], "base64");
  } else {
    throw httpError(400, "EscrowAccount data is unreadable");
  }
  if (buffer.length < ESCROW_ACCOUNT_SIZE) {
    throw httpError(
      400,
      `EscrowAccount must be at least ${ESCROW_ACCOUNT_SIZE} bytes`,
    );
  }
  if (!buffer.subarray(0, 8).equals(ESCROW_DISCRIMINATOR)) {
    throw httpError(400, "EscrowAccount discriminator mismatch");
  }
  const memoLen = buffer[132];
  if (memoLen > MAX_MEMO_LEN) {
    throw httpError(
      400,
      `EscrowAccount memo_len exceeds ${MAX_MEMO_LEN} bytes`,
    );
  }
  const unlockTimestamp = buffer.readBigInt64LE(88);
  if (unlockTimestamp < 0n) {
    throw httpError(400, "EscrowAccount unlock_timestamp must be non-negative");
  }
  return {
    sender: new PublicKey(buffer.subarray(8, 40)).toBase58(),
    recipient: new PublicKey(buffer.subarray(40, 72)).toBase58(),
    scheduleId: buffer.readBigUInt64LE(72),
    amountLamports: buffer.readBigUInt64LE(80),
    unlockTimestamp,
    unlockSlot: buffer.readBigUInt64LE(96),
    minRecipientBalance: buffer.readBigUInt64LE(104),
    createdSlot: buffer.readBigUInt64LE(112),
    settledSlot: buffer.readBigUInt64LE(120),
    status: buffer[128],
    cancellable: buffer[129],
    escrowBump: buffer[130],
    vaultBump: buffer[131],
    memoLen,
    memo: buffer.subarray(133, 133 + memoLen).toString("utf8"),
  };
}

/**
 * Encodes the `CreateSchedule` instruction payload:
 * [0, schedule_id, amount, unlock_timestamp, unlock_slot,
 *  min_recipient_balance, cancellable, memo_len, memo_bytes] (43 + memoLen).
 */
export function encodeCreateScheduleData({
  scheduleId,
  amountLamports,
  unlockTimestamp = 0n,
  unlockSlot = 0n,
  minRecipientBalance = 0n,
  cancellable = 0,
  memo = "",
} = {}) {
  const amount = parseU64(amountLamports, "amountLamports");
  if (amount === 0n) {
    throw httpError(400, "amountLamports must be greater than zero");
  }
  const timestamp = parseU64(unlockTimestamp, "unlockTimestamp");
  if (timestamp > 0x7fffffffffffffffn) {
    throw httpError(400, "unlockTimestamp exceeds the i64 limit");
  }
  const slot = parseU64(unlockSlot, "unlockSlot");
  const minBalance = parseU64(
    minRecipientBalance,
    "minRecipientBalance",
  );
  if (timestamp === 0n && slot === 0n && minBalance === 0n) {
    throw httpError(400, "at least one release condition is required");
  }
  let cancellableByte;
  if (cancellable === true) cancellableByte = 1;
  else if (cancellable === false) cancellableByte = 0;
  else {
    const n = Number(cancellable ?? 0);
    if (n !== 0 && n !== 1) {
      throw httpError(400, "cancellable must be 0 or 1");
    }
    cancellableByte = n;
  }
  let memoBytes;
  if (Buffer.isBuffer(memo) || memo instanceof Uint8Array) {
    memoBytes = Buffer.from(memo);
  } else if (memo === undefined || memo === null) {
    memoBytes = Buffer.alloc(0);
  } else {
    memoBytes = Buffer.from(String(memo), "utf8");
  }
  if (memoBytes.length > MAX_MEMO_LEN) {
    throw httpError(
      400,
      `memo must be at most ${MAX_MEMO_LEN} UTF-8 bytes`,
    );
  }
  const buffer = Buffer.alloc(43 + memoBytes.length);
  buffer[0] = 0; // TAG_CREATE_SCHEDULE
  buffer.writeBigUInt64LE(parseU64(scheduleId, "scheduleId"), 1);
  buffer.writeBigUInt64LE(amount, 9);
  buffer.writeBigInt64LE(timestamp, 17);
  buffer.writeBigUInt64LE(slot, 25);
  buffer.writeBigUInt64LE(minBalance, 33);
  buffer[41] = cancellableByte;
  buffer[42] = memoBytes.length;
  memoBytes.copy(buffer, 43);
  return buffer;
}

/* ------------------------------------------------------------------ */
/* schedules service                                                   */
/* ------------------------------------------------------------------ */

function normalizeStatusFilter(status) {
  if (status === undefined || status === null) return null;
  const value = String(status).trim().toLowerCase();
  if (!value || value === "all") return null;
  if (value === "canceled") return "cancelled";
  if (
    value === "locked" ||
    value === "claimable" ||
    value === "claimed" ||
    value === "cancelled" ||
    value === "settled"
  ) {
    return value;
  }
  throw httpError(
    400,
    "status must be one of all, locked, claimable, claimed, cancelled, settled",
  );
}

function computeStats(schedules) {
  let locked = 0;
  let claimable = 0;
  let claimed = 0;
  let cancelled = 0;
  let lockedLamports = 0n;
  for (const schedule of schedules) {
    if (schedule.status === ESCROW_STATUS.LOCKED) {
      lockedLamports += BigInt(schedule.amountLamports);
      if (schedule.claimable) claimable += 1;
      else locked += 1;
    } else if (schedule.status === ESCROW_STATUS.CLAIMED) {
      claimed += 1;
    } else if (schedule.status === ESCROW_STATUS.CANCELLED) {
      cancelled += 1;
    }
  }
  return {
    total: schedules.length,
    locked,
    claimable,
    claimed,
    cancelled,
    totalLockedEdge: edgeNumber(lockedLamports),
  };
}

function buildSchedule(
  decoded,
  { escrowPda, vaultPda, currentSlot, currentTimestamp, recipientLamports },
) {
  const locked = decoded.status === ESCROW_STATUS.LOCKED;
  const timestampMet =
    decoded.unlockTimestamp <= 0n ||
    BigInt(currentTimestamp) >= decoded.unlockTimestamp;
  const slotMet =
    decoded.unlockSlot === 0n ||
    (currentSlot !== null && BigInt(currentSlot) >= decoded.unlockSlot);
  const balanceMet =
    decoded.minRecipientBalance === 0n ||
    (recipientLamports !== null &&
      recipientLamports >= decoded.minRecipientBalance);
  const claimable = locked && timestampMet && slotMet && balanceMet;
  let statusLabel;
  if (decoded.status === ESCROW_STATUS.CLAIMED) statusLabel = "claimed";
  else if (decoded.status === ESCROW_STATUS.CANCELLED) statusLabel = "cancelled";
  else statusLabel = claimable ? "claimable" : "locked";
  return {
    escrowPda,
    vaultPda,
    sender: decoded.sender,
    recipient: decoded.recipient,
    scheduleId: decoded.scheduleId.toString(),
    amountLamports: decoded.amountLamports.toString(),
    amountEdge: edgeNumber(decoded.amountLamports),
    unlockTimestamp: Number(decoded.unlockTimestamp),
    unlockSlot: Number(decoded.unlockSlot),
    minRecipientBalance: decoded.minRecipientBalance.toString(),
    minRecipientBalanceEdge: edgeNumber(decoded.minRecipientBalance),
    createdSlot: Number(decoded.createdSlot),
    settledSlot: Number(decoded.settledSlot),
    status: decoded.status,
    statusLabel,
    cancellable: decoded.cancellable === 1,
    claimable,
    timestampMet,
    slotMet,
    balanceMet,
    recipientBalanceLamports:
      recipientLamports === null ? null : recipientLamports.toString(),
    recipientBalanceEdge:
      recipientLamports === null ? null : edgeNumber(recipientLamports),
    conditions: {
      unlockTimestamp: Number(decoded.unlockTimestamp),
      unlockSlot: Number(decoded.unlockSlot),
      minRecipientBalance: decoded.minRecipientBalance.toString(),
      minRecipientBalanceEdge: edgeNumber(decoded.minRecipientBalance),
    },
    escrowBump: decoded.escrowBump,
    vaultBump: decoded.vaultBump,
    memo: decoded.memo,
  };
}

export function createSchedulesService(options = {}) {
  const programIdText = options.escrowProgramId ?? resolveEscrowProgramId();
  let programKey = null;
  if (programIdText) {
    try {
      programKey = toPublicKey(programIdText, "escrowProgramId");
    } catch {
      programKey = null;
    }
  }
  const programKeyText = programKey ? programKey.toBase58() : null;
  const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const connectionRef = options.connection ?? null;
  let connection = connectionRef;
  let db = options.db ?? null;
  let schemaReady = false;
  let hydrated = false;
  const MAX_SEEN_PROGRAM_SIGS = 50_000;
  const knownEscrows = new Set();
  const seenProgramSigs = new Set();
  let cache = null;
  let schedulesInFlight = null;
  let rpcSeq = 0;

  function rememberProgramSig(sig) {
    if (seenProgramSigs.has(sig)) return;
    if (seenProgramSigs.size >= MAX_SEEN_PROGRAM_SIGS) {
      const oldest = seenProgramSigs.values().next().value;
      if (oldest !== undefined) seenProgramSigs.delete(oldest);
    }
    seenProgramSigs.add(sig);
  }

  const rpcUrl =
    options.rpcUrl ??
    (typeof connectionRef?.rpcEndpoint === "string"
      ? connectionRef.rpcEndpoint
      : EDGENET_RPC_URL);
  const hasRawRpc = Boolean(
    options.rpcUrl || connectionRef?.rpcEndpoint || !connectionRef,
  );

  function getConnection() {
    if (!connection) {
      connection = createConnection(rpcUrl, {
        commitment: "confirmed",
        timeoutMs: rpcTimeoutMs,
      });
    }
    return connection;
  }

  function ensureSchema(handle) {
    handle.exec(KNOWN_SCHEDULES_SCHEMA);
    schemaReady = true;
  }

  function getDbHandle() {
    if (!db) db = getDb();
    if (!schemaReady) ensureSchema(db);
    return db;
  }

  if (db) {
    try {
      ensureSchema(db);
    } catch {
      /* schema will be retried lazily */
    }
  }

  function hydrateKnown() {
    if (hydrated) return;
    try {
      const rows = getDbHandle()
        .prepare("SELECT escrow FROM known_schedules ORDER BY discovered_at ASC")
        .all();
      for (const row of rows) {
        if (typeof row?.escrow === "string" && row.escrow) {
          try {
            knownEscrows.add(toPublicKey(row.escrow).toBase58());
          } catch {
            /* ignore malformed row */
          }
        }
      }
      hydrated = true;
    } catch {
      /* ignore if db unavailable; retry on next read */
    }
  }

  function recordKnownEscrow(escrow) {
    if (typeof escrow !== "string" || !escrow) return;
    let canonical;
    try {
      canonical = toPublicKey(escrow, "escrow").toBase58();
    } catch {
      return;
    }
    if (knownEscrows.has(canonical)) return;
    knownEscrows.add(canonical);
    try {
      getDbHandle()
        .prepare(
          `INSERT OR IGNORE INTO known_schedules (escrow, discovered_at)
           VALUES (?, ?)`,
        )
        .run(canonical, now());
    } catch {
      /* ignore if db unavailable */
    }
  }

  async function rawRpc(method, params) {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcSeq,
        method,
        params,
      }),
      signal: AbortSignal.timeout(rpcTimeoutMs),
    });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    const body = await response.json();
    if (body?.error) throw new Error(body.error.message || "RPC error");
    return body?.result ?? null;
  }

  async function fetchTransaction(signature) {
    if (connectionRef && typeof connectionRef.getTransaction === "function") {
      try {
        return await withTimeout(
          connectionRef.getTransaction(signature, {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 2,
          }),
          rpcTimeoutMs,
          "getTransaction timed out",
        );
      } catch (err) {
        // @solana/web3.js v1 rejects transaction version 2 responses; fall
        // back to raw JSON-RPC so legacy/v0 and v2 ML-DSA-44 txs all decode.
        if (!hasRawRpc) throw err;
      }
    }
    const result = await rawRpc("getTransaction", [
      signature,
      {
        encoding: "json",
        commitment: "confirmed",
        maxSupportedTransactionVersion: 2,
      },
    ]);
    return result;
  }

  function escrowsFromTransaction(tx) {
    const found = new Set();
    if (!tx || tx.meta?.err) return found;
    const add = (candidate) => {
      if (typeof candidate !== "string" || !candidate) return;
      try {
        found.add(toPublicKey(candidate).toBase58());
      } catch {
        /* ignore malformed candidate */
      }
    };
    for (const line of tx.meta?.logMessages ?? tx.meta?.logs ?? []) {
      const match = CREATE_LOG_RE.exec(String(line));
      if (match) add(match[1]);
    }
    const message = tx.transaction?.message ?? tx.message ?? {};
    const staticKeys =
      message.staticAccountKeys ?? message.accountKeys ?? [];
    const loaded = tx.meta?.loadedAddresses ?? {};
    const keys = [
      ...staticKeys,
      ...(loaded.writable ?? []),
      ...(loaded.readonly ?? []),
    ];
    const instructions =
      message.compiledInstructions ?? message.instructions ?? [];
    for (const ix of instructions) {
      const programId = keyString(keys[ix?.programIdIndex]);
      if (!programId || programId !== programKeyText) continue;
      const accounts = ix.accountKeyIndexes ?? ix.accounts ?? [];
      if (!Array.isArray(accounts) || accounts.length <= 2) continue;
      const data = instructionDataBytes(ix.data);
      if (data.length === 0 || data[0] !== 0) continue;
      // CreateSchedule account index 2 is the escrow PDA.
      add(keyString(keys[accounts[2]]));
    }
    return found;
  }

  async function discoverFromSignatures() {
    if (!programKey) return;
    const conn = getConnection();
    if (typeof conn.getSignaturesForAddress !== "function") return;
    let before;
    for (let page = 0; page < 10; page += 1) {
      const sigs = await withTimeout(
        conn.getSignaturesForAddress(programKey, {
          limit: 100,
          before,
          commitment: "confirmed",
        }),
        rpcTimeoutMs,
        "getSignaturesForAddress timed out",
      );
      if (!Array.isArray(sigs) || !sigs.length) break;
      let hitSeen = false;
      for (const entry of sigs) {
        const sig = entry?.signature;
        if (!sig) continue;
        if (seenProgramSigs.has(sig)) {
          hitSeen = true;
          continue;
        }
        rememberProgramSig(sig);
        if (entry.err) continue;
        try {
          const tx = await fetchTransaction(sig);
          for (const escrow of escrowsFromTransaction(tx)) {
            recordKnownEscrow(escrow);
          }
        } catch {
          /* skip individual failed transaction fetch */
        }
      }
      if (hitSeen || sigs.length < 100) break;
      before = sigs[sigs.length - 1]?.signature;
    }
  }

  async function getMultipleAccounts(keys) {
    if (!keys.length) return [];
    const conn = getConnection();
    const out = [];
    for (let i = 0; i < keys.length; i += 100) {
      const slice = keys.slice(i, i + 100);
      if (typeof conn.getMultipleAccountsInfo === "function") {
        const infos = await withTimeout(
          conn.getMultipleAccountsInfo(slice, "confirmed"),
          rpcTimeoutMs,
          "getMultipleAccountsInfo timed out",
        );
        out.push(...(Array.isArray(infos) ? infos : []));
      } else {
        const result = await rawRpc("getMultipleAccounts", [
          slice.map((key) => key.toBase58()),
          { encoding: "base64", commitment: "confirmed" },
        ]);
        out.push(...(Array.isArray(result?.value) ? result.value : []));
      }
    }
    return out;
  }

  async function readSlot() {
    try {
      const conn = getConnection();
      const slot =
        typeof conn.getSlot === "function"
          ? await withTimeout(
              conn.getSlot("confirmed"),
              rpcTimeoutMs,
              "getSlot timed out",
            )
          : await rawRpc("getSlot", ["confirmed"]);
      return Number.isSafeInteger(slot) ? slot : null;
    } catch {
      return null;
    }
  }

  function ownerMatches(info) {
    if (!info?.owner) return true;
    try {
      return toPublicKey(info.owner).equals(programKey);
    } catch {
      return false;
    }
  }

  async function readRawSchedules({ force = false } = {}) {
    const ts = now();
    if (!force && cache && cache.expiresAt > ts) return cache.value;
    if (schedulesInFlight) return schedulesInFlight;
    const pending = (async () => {
    hydrateKnown();
    const currentTimestamp = Math.floor(ts / 1000);
    let value = {
      schedules: [],
      currentSlot: null,
      currentTimestamp,
      online: false,
    };
    if (programKey) {
      try {
        await discoverFromSignatures();
      } catch {
        /* graceful offline / partial discovery */
      }
      let currentSlot = await readSlot();
      const escrowKeys = [];
      for (const escrow of knownEscrows) {
        try {
          escrowKeys.push(toPublicKey(escrow));
        } catch {
          /* skip malformed */
        }
      }
      let infos = [];
      try {
        infos = await getMultipleAccounts(escrowKeys);
      } catch {
        infos = [];
      }
      const decoded = [];
      for (let i = 0; i < escrowKeys.length; i += 1) {
        const info = infos[i];
        if (!info?.data) continue;
        if (!ownerMatches(info)) continue;
        const data = coerceAccountData(info.data);
        if (!data) continue;
        try {
          const account = decodeEscrowAccount(data);
          decoded.push({
            account,
            escrowPda: escrowKeys[i].toBase58(),
            vaultPda: deriveEscrowVaultPda(
              programKey,
              escrowKeys[i],
            ).toBase58(),
          });
        } catch {
          /* ignore malformed escrow account */
        }
      }
      const recipientsNeeded = [
        ...new Set(
          decoded
            .filter(
              (entry) =>
                entry.account.status === ESCROW_STATUS.LOCKED &&
                entry.account.minRecipientBalance > 0n,
            )
            .map((entry) => entry.account.recipient),
        ),
      ];
      const recipientBalances = new Map();
      if (recipientsNeeded.length) {
        try {
          const recipientKeys = recipientsNeeded.map((addr) =>
            toPublicKey(addr),
          );
          const recipientInfos = await getMultipleAccounts(recipientKeys);
          recipientKeys.forEach((key, index) => {
            const info = recipientInfos[index];
            recipientBalances.set(
              key.toBase58(),
              BigInt(info?.lamports ?? 0),
            );
          });
        } catch {
          /* balance conditions stay unmet when balances are unavailable */
        }
      }
      const schedules = decoded.map(({ account, escrowPda, vaultPda }) => {
        const needsBalance =
          account.status === ESCROW_STATUS.LOCKED &&
          account.minRecipientBalance > 0n;
        const balance = needsBalance
          ? recipientBalances.get(account.recipient) ?? null
          : null;
        return buildSchedule(account, {
          escrowPda,
          vaultPda,
          currentSlot,
          currentTimestamp,
          recipientLamports: balance,
        });
      });
      schedules.sort((a, b) => {
        if (b.createdSlot !== a.createdSlot) {
          return b.createdSlot - a.createdSlot;
        }
        const left = BigInt(a.scheduleId);
        const right = BigInt(b.scheduleId);
        if (left === right) return 0;
        return right > left ? 1 : -1;
      });
      value = {
        schedules,
        currentSlot,
        currentTimestamp,
        online: true,
      };
    }
      cache = { value, expiresAt: ts + ttl };
      return value;
    })();
    schedulesInFlight = pending;
    try {
      return await pending;
    } finally {
      if (schedulesInFlight === pending) schedulesInFlight = null;
    }
  }

  async function listSchedules({ address, status, force = false } = {}) {
    const addressFilter =
      address === undefined || address === null || address === ""
        ? null
        : toPublicKey(address, "address").toBase58();
    const statusFilter = normalizeStatusFilter(status);
    const raw = await readRawSchedules({ force });
    const stats = computeStats(raw.schedules);
    const schedules = raw.schedules.filter((schedule) => {
      if (
        addressFilter &&
        schedule.sender !== addressFilter &&
        schedule.recipient !== addressFilter
      ) {
        return false;
      }
      if (!statusFilter) return true;
      if (statusFilter === "settled") {
        return (
          schedule.status === ESCROW_STATUS.CLAIMED ||
          schedule.status === ESCROW_STATUS.CANCELLED
        );
      }
      return schedule.statusLabel === statusFilter;
    });
    return {
      escrowProgramId: programKeyText,
      currentSlot: raw.currentSlot,
      currentTimestamp: raw.currentTimestamp,
      stats,
      schedules,
    };
  }

  async function getSchedule(escrowAddress) {
    if (!programKey) {
      throw httpError(503, "escrow program id is not configured");
    }
    const escrowKey = toPublicKey(escrowAddress, "escrowAddress");
    const canonical = escrowKey.toBase58();
    const raw = await readRawSchedules();
    const cached = raw.schedules.find(
      (schedule) => schedule.escrowPda === canonical,
    );
    if (cached) return cached;
    const conn = getConnection();
    let info = null;
    try {
      if (typeof conn.getAccountInfo === "function") {
        info = await withTimeout(
          conn.getAccountInfo(escrowKey, "confirmed"),
          rpcTimeoutMs,
          "getAccountInfo timed out",
        );
      } else {
        const result = await rawRpc("getAccountInfo", [
          canonical,
          { encoding: "base64", commitment: "confirmed" },
        ]);
        info = result?.value ?? null;
      }
    } catch {
      info = null;
    }
    if (!info?.data || !ownerMatches(info)) {
      throw httpError(404, "schedule not found");
    }
    const data = coerceAccountData(info.data);
    if (!data) throw httpError(404, "schedule not found");
    let account;
    try {
      account = decodeEscrowAccount(data);
    } catch {
      throw httpError(404, "schedule not found");
    }
    recordKnownEscrow(canonical);
    const currentSlot = await readSlot();
    const currentTimestamp = Math.floor(now() / 1000);
    let recipientLamports = null;
    if (
      account.status === ESCROW_STATUS.LOCKED &&
      account.minRecipientBalance > 0n
    ) {
      try {
        const infos = await getMultipleAccounts([
          toPublicKey(account.recipient),
        ]);
        recipientLamports = BigInt(infos[0]?.lamports ?? 0);
      } catch {
        recipientLamports = null;
      }
    }
    const schedule = buildSchedule(account, {
      escrowPda: canonical,
      vaultPda: deriveEscrowVaultPda(programKey, escrowKey).toBase58(),
      currentSlot,
      currentTimestamp,
      recipientLamports,
    });
    cache = null;
    return schedule;
  }

  return {
    get escrowProgramId() {
      return programKeyText;
    },
    listSchedules,
    getSchedule,
    async getKnownEscrows() {
      hydrateKnown();
      return [...knownEscrows];
    },
  };
}
