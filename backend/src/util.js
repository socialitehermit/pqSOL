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

