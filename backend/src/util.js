import crypto from "node:crypto";
import { Connection, PublicKey } from "@solana/web3.js";

/*
 * Shared helpers: HTTP errors, strict u64/decimal parsing, RPC connections with
 * hard timeouts, and base58 encoding.
 */

export const U64_MAX = 0xffffffffffffffffn;

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function wrap(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

export function requireText(value, field, maxBytes = 4096) {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `${field} is required`);
  }
  const text = value.trim();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw httpError(400, `${field} is too long`);
  }
  return text;
}

export function toPublicKey(value, field = "public key") {
  if (value instanceof PublicKey) return value;
  try {
    return new PublicKey(value);
  } catch {
    throw httpError(400, `${field} must be a valid base58 public key`);
  }
}

export function toOptionalPublicKey(value, field = "public key") {
  if (value === undefined || value === null) return null;
  if (value === "") return null;
  if (value instanceof PublicKey) return value;
  try {
    return new PublicKey(value);
  } catch {
    throw httpError(400, `${field} must be a valid base58 public key`);
  }
}

/** Parses a bigint, safe integer, or base-10 integer string into a u64. */
export function parseU64(
  value,
  field = "amount",
  { allowZero = true, max = U64_MAX } = {},
) {
  let parsed;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw httpError(400, `${field} must be an integer`);
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw httpError(400, `${field} must be a non-negative integer`);
  }
  if (parsed < 0n) {
    throw httpError(400, `${field} must be non-negative`);
  }
  if (!allowZero && parsed === 0n) {
    throw httpError(400, `${field} must be positive`);
  }
  if (parsed > max) {
    throw httpError(400, `${field} exceeds the u64 limit`);
  }
  return parsed;
}

/** Parses a base-10 decimal string/number into integer base units. */
export function parseDecimalToRaw(value, decimals, field = "amount") {
  let text;
  if (typeof value === "bigint") {
    text = value.toString();
  } else if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw httpError(400, `${field} must be a non-negative number`);
    }
    text = String(value);
    if (/[eE]/.test(text)) {
      text = value.toFixed(decimals);
    }
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    throw httpError(400, `${field} is required`);
  }
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw httpError(400, `${field} must be a decimal amount`);
  }
  const whole = match[1];
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > decimals) {
    throw httpError(
      400,
      `${field} has too many decimal places (max ${decimals})`,
    );
  }
  const scale = 10n ** BigInt(decimals);
  const padded = fraction.padEnd(decimals, "0");
  const raw = BigInt(whole) * scale + BigInt(padded || "0");
  if (raw > U64_MAX) {
    throw httpError(400, `${field} exceeds the u64 limit`);
  }
  return raw;
}

/** Formats integer base units as an exact decimal string, trimming zeros. */
export function formatDecimal(raw, decimals) {
  let value;
  if (typeof raw === "bigint") value = raw;
  else if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    value = BigInt(raw.trim());
  } else if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    value = BigInt(raw);
  } else {
    throw new TypeError("formatDecimal expects an integer");
  }
  const negative = value < 0n;
  if (negative) value = -value;
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, "0");
  const trimmed = fraction.replace(/0+$/, "");
  const body = trimmed ? `${whole}.${trimmed}` : `${whole}`;
  return negative ? `-${body}` : body;
}

export function base58Encode(bytes) {
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (!input.length) return "";
  let value = 0n;
  for (const byte of input) value = (value << 8n) | BigInt(byte);
  let encoded = "";
  while (value > 0n) {
    encoded = BASE58_ALPHABET[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  for (const byte of input) {
    if (byte !== 0) break;
    encoded = BASE58_ALPHABET[0] + encoded;
  }
  return encoded;
}

const BASE58_MAP = new Map(
  [...BASE58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]),
);

export function base58Decode(text) {
  if (typeof text !== "string" || !text.length) return Buffer.alloc(0);
  let value = 0n;
  for (const ch of text) {
    const digit = BASE58_MAP.get(ch);
    if (digit === undefined) {
      throw new Error(`Invalid base58 character: ${ch}`);
    }
    value = value * 58n + digit;
  }
  const bytes = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const ch of text) {
    if (ch !== "1") break;
    leadingZeros += 1;
  }
  return Buffer.concat([Buffer.alloc(leadingZeros), Buffer.from(bytes)]);
}

export const BASE58_TX_SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
export const V2_TX_SIG_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Normalizes a PQSOL / Solana transaction signature or V2 txid:
 * - 64-char hex (any case) -> canonical 64-char lowercase hex V2 txid
 * - base58 string that decodes to exact 64 bytes -> returned as-is
 * - anything else -> null
 */
export function normalizeEdgenetTxSig(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  if (/^[0-9a-f]{64}$/i.test(text)) {
    return text.toLowerCase();
  }
  if (BASE58_TX_SIG_PATTERN.test(text)) {
    try {
      const buf = base58Decode(text);
      if (buf.length === 64) return text;
    } catch {
      return null;
    }
  }
  return null;
}

export function isValidEdgenetTxSig(value) {
  return normalizeEdgenetTxSig(value) !== null;
}

function toPubkeyOrSame(value) {
  if (!value || value instanceof PublicKey) return value;
  if (typeof value === "string") return new PublicKey(value);
  return value;
}

/**
 * Normalizes a raw JSON-RPC `getTransaction` response (including Agave 5 V2
 * ML-DSA-44 transactions that `@solana/web3.js` v1 cannot deserialize) into the
 * shape expected by transactionAccountKeys / transactionInstructions / markets.
 */
export function normalizeRpcTransaction(tx) {
  if (!tx || typeof tx !== "object") return tx;
  const message = tx.transaction?.message;
  if (!message || typeof message !== "object") return tx;
  const rawKeys = message.staticAccountKeys ?? message.accountKeys ?? [];
  const staticAccountKeys = rawKeys.map(toPubkeyOrSame);
  const rawIxs = message.compiledInstructions ?? message.instructions ?? [];
  const compiledInstructions = rawIxs.map((ix) => {
    const data =
      typeof ix.data === "string"
        ? base58Decode(ix.data)
        : Buffer.from(ix.data ?? []);
    return {
      programIdIndex: ix.programIdIndex,
      accountKeyIndexes: ix.accountKeyIndexes ?? ix.accounts ?? [],
      data,
    };
  });
  const loaded = tx.meta?.loadedAddresses;
  const meta = tx.meta
    ? {
        ...tx.meta,
        loadedAddresses: loaded
          ? {
              writable: (loaded.writable ?? []).map(toPubkeyOrSame),
              readonly: (loaded.readonly ?? []).map(toPubkeyOrSame),
            }
          : loaded,
      }
    : tx.meta;
  return {
    ...tx,
    meta,
    transaction: {
      ...tx.transaction,
      message: {
        ...message,
        staticAccountKeys,
        compiledInstructions,
      },
    },
  };
}

/**
 * Fetches a PQSOL transaction supporting Legacy, V0, and V2 (ML-DSA-44).
 * Uses raw JSON-RPC when given a live HTTP Connection (since `@solana/web3.js`
 * v1 throws on `version: 2`), while falling back to `conn.getTransaction` for
 * mocked connections in unit tests.
 */
export async function fetchTransactionWithV2(
  conn,
  signature,
  { commitment = "finalized", timeoutMs = 15000 } = {},
) {
  const endpoint =
    typeof conn === "string"
      ? conn
      : typeof conn?.rpcEndpoint === "string" && /^https?:\/\//.test(conn.rpcEndpoint)
        ? conn.rpcEndpoint
        : null;
  if (endpoint) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransaction",
        params: [
          signature,
          {
            encoding: "json",
            commitment,
            maxSupportedTransactionVersion: 2,
          },
        ],
      }),
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    });
    if (!res.ok) {
      throw new Error(`RPC HTTP ${res.status}`);
    }
    const payload = await res.json();
    if (payload?.error) {
      throw new Error(payload.error.message || "RPC getTransaction failed");
    }
    return normalizeRpcTransaction(payload?.result ?? null);
  }
  const tx = await conn.getTransaction(signature, {
    commitment,
    maxSupportedTransactionVersion: 2,
  });
  return normalizeRpcTransaction(tx);
}

/**
 * Reads a fetch Response body as UTF-8 text, aborting once maxBytes is
 * exceeded. Throws an Error with `tooLarge = true` on overflow.
 */
export async function readTextCapped(response, maxBytes, message = "upstream response too large") {
  const limit = Number(maxBytes);
  const tooLarge = () => {
    const err = new Error(message);
    err.tooLarge = true;
    err.status = 502;
    return err;
  };
  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += chunk.length;
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            /* best effort */
          }
          throw tooLarge();
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString("utf8");
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore */
      }
    }
  }
  const text =
    typeof response.text === "function"
      ? await response.text()
      : JSON.stringify(await response.json());
  if (Buffer.byteLength(text, "utf8") > limit) throw tooLarge();
  return text;
}

export function sha256(value) {
  return crypto.createHash("sha256").update(value).digest();
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export async function withTimeout(
  promise,
  ms,
  message = "RPC request timed out",
) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Creates a JSON-RPC connection whose HTTP requests abort after timeoutMs. */
export function createConnection(
  url,
  { commitment = "confirmed", timeoutMs = 15000 } = {},
) {
  return new Connection(url, {
    commitment,
    disableRetryOnRateLimit: true,
    httpAgent: false,
    fetch: async (input, init = {}) => {
      const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
      const signal = init.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;
      return fetch(input, { ...init, signal });
    },
  });
}

function matchesAccountFilters(data, filters) {
  if (!Array.isArray(filters) || filters.length === 0) return true;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  for (const filter of filters) {
    if (!filter || typeof filter !== "object") continue;
    if (filter.dataSize !== undefined && buf.length !== Number(filter.dataSize)) {
      return false;
    }
    if (filter.memcmp) {
      const offset = Number(filter.memcmp.offset ?? 0);
      const rawBytes = filter.memcmp.bytes;
      const needle =
        filter.memcmp.encoding === "base64"
          ? Buffer.from(String(rawBytes ?? ""), "base64")
          : base58Decode(String(rawBytes ?? ""));
      if (offset < 0 || offset + needle.length > buf.length) return false;
      if (!buf.subarray(offset, offset + needle.length).equals(needle)) return false;
    }
  }
  return true;
}

/**
 * Wraps a Solana Connection's `getProgramAccounts` so it transparently falls
 * back on Agave 5 nodes (which removed secondary-index `getProgramAccounts`
 * and return JSON-RPC -32601 "Method not found").
 *
 * Discovery uses `getSignaturesForAddress(programId)` + `fetchTransactionWithV2`
 * (incrementally caching seen signatures per programId) + batched
 * `getMultipleAccountsInfo`, then applies `owner`, `dataSize`, and `memcmp`
 * filters identically to standard `getProgramAccounts`.
 */
export function withAgave5ProgramAccounts(
  conn,
  { timeoutMs = 15000, maxSignatures = 200, db = null } = {},
) {
  if (!conn || typeof conn !== "object") return conn;
  const origGetProgramAccounts =
    typeof conn.getProgramAccounts === "function"
      ? conn.getProgramAccounts.bind(conn)
      : null;
  const origGetTokenLargestAccounts =
    typeof conn.getTokenLargestAccounts === "function"
      ? conn.getTokenLargestAccounts.bind(conn)
      : null;

  let methodNotFound = false;
  let tokenLargestMethodNotFound = false;
  const stateByProgram = new Map(); // programId -> { seenSigs: Set<string>, candidates: Set<string>, hydrated: boolean }

  if (db && typeof db.exec === "function") {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS program_accounts_index (
          program_id TEXT NOT NULL,
          account_pubkey TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (program_id, account_pubkey)
        );
        CREATE INDEX IF NOT EXISTS idx_prog_accts_pid ON program_accounts_index (program_id);
      `);
    } catch {
      /* read-only or mock db */
    }
  }

  function ensureState(pidStr) {
    let state = stateByProgram.get(pidStr);
    if (!state) {
      state = { seenSigs: new Set(), candidates: new Set(), hydrated: false };
      if (db && typeof db.prepare === "function") {
        try {
          const rows = db
            .prepare("SELECT account_pubkey FROM program_accounts_index WHERE program_id = ?")
            .all(pidStr);
          for (const row of rows) {
            if (row?.account_pubkey) state.candidates.add(row.account_pubkey);
          }
        } catch {
          /* ignore */
        }
      }
      state.hydrated = true;
      stateByProgram.set(pidStr, state);
    }
    return state;
  }

  function persistCandidates(pidStr, pubkeys) {
    if (!pubkeys || !pubkeys.length) return;
    const state = ensureState(pidStr);
    const added = [];
    for (const pk of pubkeys) {
      const s = typeof pk === "string" ? pk : pk?.toBase58?.();
      if (!s || s === pidStr) continue;
      if (!state.candidates.has(s)) {
        state.candidates.add(s);
        added.push(s);
      }
    }
    if (added.length && db && typeof db.prepare === "function") {
      try {
        const stmt = db.prepare(
          `INSERT OR REPLACE INTO program_accounts_index (program_id, account_pubkey, updated_at)
           VALUES (?, ?, ?)`,
        );
        const ts = Date.now();
        for (const s of added) stmt.run(pidStr, s, ts);
      } catch {
        /* ignore */
      }
    }
  }

  async function fetchSigs(programKey, limit) {
    const endpoint =
      typeof conn.rpcEndpoint === "string" && /^https?:\/\//.test(conn.rpcEndpoint)
        ? conn.rpcEndpoint
        : null;
    if (endpoint) {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getSignaturesForAddress",
          params: [programKey.toBase58(), { limit, commitment: "confirmed" }],
        }),
        signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
      });
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
      const payload = await res.json();
      if (payload?.error) {
        throw new Error(payload.error.message || "RPC getSignaturesForAddress failed");
      }
      return Array.isArray(payload?.result) ? payload.result : [];
    }
    if (typeof conn.getSignaturesForAddress === "function") {
      return (await conn.getSignaturesForAddress(programKey, { limit }, "confirmed")) || [];
    }
    return [];
  }

  async function scanProgramAccounts(programId, config = {}) {
    const programKey = toPublicKey(programId, "programId");
    const pidStr = programKey.toBase58();
    const state = ensureState(pidStr);

    const sigs = await fetchSigs(programKey, maxSignatures);
    const newSigs = [];
    for (const entry of sigs) {
      const sig = entry?.signature;
      if (!sig || entry.err) continue;
      if (state.seenSigs.has(sig)) break;
      newSigs.push(sig);
    }

    const newlyDiscovered = [];
    for (const sig of newSigs) {
      state.seenSigs.add(sig);
      try {
        const tx = await fetchTransactionWithV2(conn, sig, {
          commitment: "confirmed",
          timeoutMs,
        });
        const msg = tx?.transaction?.message;
        const keys = msg?.staticAccountKeys ?? msg?.accountKeys ?? [];
        for (const k of keys) {
          const s = typeof k === "string" ? k : k?.toBase58?.();
          if (s && s !== pidStr) newlyDiscovered.push(s);
        }
        const loaded = tx?.meta?.loadedAddresses;
        if (loaded) {
          for (const k of [...(loaded.writable ?? []), ...(loaded.readonly ?? [])]) {
            const s = typeof k === "string" ? k : k?.toBase58?.();
            if (s && s !== pidStr) newlyDiscovered.push(s);
          }
        }
      } catch {
        /* skip unreadable or pruned tx */
      }
    }
    if (newlyDiscovered.length) persistCandidates(pidStr, newlyDiscovered);

    const candidateKeys = [...state.candidates].map((s) => new PublicKey(s));
    if (candidateKeys.length === 0) return [];

    const results = [];
    const filters = config?.filters ?? [];
    for (let i = 0; i < candidateKeys.length; i += 100) {
      const chunk = candidateKeys.slice(i, i + 100);
      const infos = await conn.getMultipleAccountsInfo(chunk, "confirmed");
      for (let j = 0; j < chunk.length; j += 1) {
        const info = infos?.[j];
        if (!info) continue;
        const ownerStr =
          typeof info.owner === "string" ? info.owner : info.owner?.toBase58?.();
        if (ownerStr !== pidStr) continue;
        if (!matchesAccountFilters(info.data, filters)) continue;
        results.push({ pubkey: chunk[j], account: info });
      }
    }
    return results;
  }

  conn.recordProgramAccounts = (programId, pubkeys) => {
    try {
      const pidStr = toPublicKey(programId, "programId").toBase58();
      persistCandidates(pidStr, pubkeys);
    } catch {
      /* ignore invalid programId */
    }
  };

  conn.getProgramAccounts = async (programId, config) => {
    if (!methodNotFound && origGetProgramAccounts) {
      try {
        return await origGetProgramAccounts(programId, config);
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/Method not found|-32601/i.test(msg)) {
          methodNotFound = true;
        } else {
          throw err;
        }
      }
    }
    return scanProgramAccounts(programId, config);
  };

  async function scanTokenLargestAccounts(mintId) {
    const mintKey = toPublicKey(mintId, "mint");
    const mintStr = mintKey.toBase58();
    const mintBuf = mintKey.toBuffer();
    const indexKey = `mint:${mintStr}`;
    const state = ensureState(indexKey);

    const sigs = await fetchSigs(mintKey, maxSignatures);
    const newSigs = [];
    for (const entry of sigs) {
      const sig = entry?.signature;
      if (!sig || entry.err) continue;
      if (state.seenSigs.has(sig)) break;
      newSigs.push(sig);
    }
    const newlyDiscovered = [];
    for (const sig of newSigs) {
      state.seenSigs.add(sig);
      try {
        const tx = await fetchTransactionWithV2(conn, sig, {
          commitment: "confirmed",
          timeoutMs,
        });
        const msg = tx?.transaction?.message;
        const keys = msg?.staticAccountKeys ?? msg?.accountKeys ?? [];
        for (const k of keys) {
          const s = typeof k === "string" ? k : k?.toBase58?.();
          if (s && s !== mintStr) newlyDiscovered.push(s);
        }
      } catch {}
    }
    if (newlyDiscovered.length) persistCandidates(indexKey, newlyDiscovered);

    let decimals = 6;
    try {
      const mintInfo = await conn.getAccountInfo(mintKey, "confirmed");
      if (mintInfo?.data && mintInfo.data.length >= 45) {
        decimals = Buffer.from(mintInfo.data)[44];
      }
    } catch {}

    const SPL_OWNERS = new Set([
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    ]);
    const candidateKeys = [...state.candidates].map((s) => new PublicKey(s));
    const accounts = [];
    for (let i = 0; i < candidateKeys.length; i += 100) {
      const chunk = candidateKeys.slice(i, i + 100);
      const infos = await conn.getMultipleAccountsInfo(chunk, "confirmed");
      for (let j = 0; j < chunk.length; j += 1) {
        const info = infos?.[j];
        if (!info?.data || info.data.length < 72) continue;
        const ownerStr =
          typeof info.owner === "string" ? info.owner : info.owner?.toBase58?.();
        if (!SPL_OWNERS.has(ownerStr)) continue;
        const buf = Buffer.from(info.data);
        if (!buf.subarray(0, 32).equals(mintBuf)) continue;
        const raw = buf.readBigUInt64LE(64);
        if (raw === 0n) continue;
        const uiAmountString = formatDecimal(raw, decimals);
        accounts.push({
          address: chunk[j],
          amount: raw.toString(),
          decimals,
          uiAmount: Number(uiAmountString),
          uiAmountString,
          _raw: raw,
        });
      }
    }
    accounts.sort((a, b) => (b._raw > a._raw ? 1 : b._raw < a._raw ? -1 : 0));
    return {
      context: { slot: 0 },
      value: accounts.slice(0, 20).map(({ _raw, ...rest }) => rest),
    };
  }

  conn.getTokenLargestAccounts = async (mintId, commitment) => {
    if (!tokenLargestMethodNotFound && origGetTokenLargestAccounts) {
      try {
        return await origGetTokenLargestAccounts(mintId, commitment);
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/Method not found|-32601/i.test(msg)) {
          tokenLargestMethodNotFound = true;
        } else {
          throw err;
        }
      }
    }
    return scanTokenLargestAccounts(mintId);
  };

  return conn;
}

