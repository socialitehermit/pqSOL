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

