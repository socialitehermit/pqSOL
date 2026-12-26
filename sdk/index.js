/**
 * @pqsol/sdk — PQSOL mainnet-0 developer SDK.
 *
 * Wire formats match backend/src/pq.js, backend/src/programs.js and
 * backend/src/schedules.js verbatim:
 *   - SIMD-0759 ML-DSA-44 V2 transactions (Agave 5)
 *   - edge-bridge / edge-amm / edge-escrow instruction bytes, accounts and PDAs
 *   - u128 constant-product quote math
 */
import crypto from "node:crypto";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { blake3 } from "@noble/hashes/blake3.js";
import {
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";

export const PQSOL_CONFIG = Object.freeze({
  rpcUrl: "https://pqsol.xyz/rpc",
  wsUrl: "wss://pqsol.xyz/rpc",
  apiUrl: "https://pqsol.xyz",
  entrypoint: "pqsol.xyz:8201",
  knownValidator: "CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb",
  genesisHash: "AeEAq1ohxb3xFWMaiBaQx5fSkk7ptjsNd8w68sLE6Dsa",
  shredVersion: 58158,
  agaveCommit: "e06f5f3c071417afe930072b3552606fe4b0cddf",
  edgeBridge: "ASQwY8JA3ieFwCwZQ16Ux4WUpTrn9CyoZjUSTuxXbq1V",
  edgeAmm: "6KVLS1MCAWVFaVvEKWT7YePB93QcFiP4aRnJCNMAp35K",
  edgeEscrow: "6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS",
  edgeNames: "8GnTdD3aTFvvfZZtVmSqvkq9W2CVWLvgoxkY8dki9ZSE",
  pqSquads: "7Yz2UXgftVQnokTooQPxiZdtqyVAFdB2GyBEma9Esf7m",
  pqStakePool: "7SEYZU9fwDGscDoC1EkVpQjwJpMva558nBxk9RH8ndyZ",
  mainnetVault: "6V1r29r6c42nR6X5i9N7cW9k4gZ5u4V4rM1J9V8m7n6q",
  mainnetMint: "kDSSosY1N6kYikrfgfLUnE587xqgXKZtdKjeXAupump",
});

const U64_MAX = 0xffffffffffffffffn;
const I64_MAX = 0x7fffffffffffffffn;
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

/* ------------------------------------------------------------------ */
/* primitives                                                          */
/* ------------------------------------------------------------------ */

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = (() => {
  const m = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE58_ALPHABET.length; i++) {
    m[BASE58_ALPHABET.charCodeAt(i)] = i;
  }
  return m;
})();

export function base58Encode(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (input.length === 0) return "";
  let zeros = 0;
  while (zeros < input.length && input[zeros] === 0) zeros++;
  if (zeros === input.length) return "1".repeat(zeros);
  const digits = [0];
  for (let i = zeros; i < input.length; i++) {
    let carry = input[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

export function base58Decode(str) {
  if (typeof str !== "string" || !str.length) {
    throw new Error("invalid base58 string");
  }
  let zeros = 0;
  while (zeros < str.length && str[zeros] === "1") zeros++;
  const bytes = [0];
  for (let i = zeros; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const val = code < 128 ? BASE58_MAP[code] : -1;
    if (val < 0) throw new Error(`invalid base58 character '${str[i]}'`);
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[zeros + i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

export function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== "undefined") return Buffer.from(arr).toString("base64");
  let bin = "";
  for (let i = 0; i < arr.length; i += 0x8000) {
    bin += String.fromCharCode(...arr.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function toPubkey(value, field = "pubkey") {
  if (value instanceof PublicKey) return value;
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${field} must be a valid base58 public key`);
  }
}

function toBigInt(value, field = "value", max = U64_MAX) {
  let parsed;
  if (typeof value === "bigint") parsed = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) {
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw new Error(`${field} must be a non-negative integer`);
  }
  if (parsed < 0n) throw new Error(`${field} must be non-negative`);
  if (parsed > max) throw new Error(`${field} exceeds ${max}`);
  return parsed;
}

function toU64(value, field = "value") {
  return toBigInt(value, field, U64_MAX);
}

function toU16(value, field = "value") {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw new Error(`${field} must be a u16`);
  }
  return n;
}

function toU8(value, field = "value") {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xff) {
    throw new Error(`${field} must be a u8`);
  }
  return n;
}

function toBoolByte(value, field = "value") {
  if (typeof value === "boolean") return value ? 1 : 0;
  const n = Number(value);
  if (n !== 0 && n !== 1) throw new Error(`${field} must be 0 or 1`);
  return n;
}

function fixedBytes(value, maxLen, field) {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > maxLen) {
    throw new Error(`${field} must be at most ${maxLen} bytes`);
  }
  return bytes;
}

function readFixedString(buffer, offset, len, maxLen, field) {
  if (len > maxLen) throw new Error(`${field} length exceeds ${maxLen}`);
  if (offset + len > buffer.length) throw new Error(`${field} is truncated`);
  return buffer.subarray(offset, offset + len).toString("utf8");
}

function writePubkey(buffer, offset, value, field) {
  toPubkey(value, field).toBuffer().copy(buffer, offset);
}

function readPubkey(buffer, offset) {
  return new PublicKey(buffer.subarray(offset, offset + 32));
}

function u64le(value, field) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(toU64(value, field), 0);
  return buffer;
}

function assertSizeAndDiscriminator(data, size, discriminator, label) {
  let buffer;
  try {
    buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  } catch {
    throw new Error(`${label} account data is unreadable`);
  }
  if (buffer.length !== size) {
    throw new Error(`${label} must be exactly ${size} bytes`);
  }
  if (!buffer.subarray(0, 8).equals(discriminator)) {
    throw new Error(`${label} discriminator mismatch`);
  }
  return buffer;
}

/* ------------------------------------------------------------------ */
/* SIMD-0759 ML-DSA-44 + Agave 5 Transaction V2                        */
/* ------------------------------------------------------------------ */

const KEY_DERIVATION_DOMAIN = new TextEncoder().encode(
  "solana-ml-dsa-44-key-derive-v1",
);
const TYPED_SIGNER_SEED = new TextEncoder().encode("typed-signer");
const TX_MESSAGE_HASH_DOMAIN = new TextEncoder().encode(
  "solana-tx-message-v1",
);
const SCHEME_ED25519 = 0x00;
const SCHEME_ML_DSA_44 = 0x01;
const V2_PREFIX = 0x82;
const ML_DSA_44_SEED_BYTES = 32;
const ML_DSA_44_PUBLIC_KEY_BYTES = 1312;
const ML_DSA_44_SIGNATURE_BYTES = 2420;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
  0x04, 0x22, 0x04, 0x20,
]);

function randomSeed32() {
  const seed = new Uint8Array(ML_DSA_44_SEED_BYTES);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(seed);
    return seed;
  }
  throw new Error("WebCrypto getRandomValues unavailable");
}

/** Derives a deterministic SIMD-0759 ML-DSA-44 keypair from a 32-byte seed. */
export function deriveMlDsa44Keypair(seedInput) {
  const seed = new Uint8Array(seedInput);
  if (seed.length !== ML_DSA_44_SEED_BYTES) {
    throw new Error(`ML-DSA-44 seed must be ${ML_DSA_44_SEED_BYTES} bytes`);
  }
  const xi = sha256(concatBytes(KEY_DERIVATION_DOMAIN, seed));
  const { publicKey, secretKey } = ml_dsa44.keygen(xi);
  const pkHash = sha256(publicKey);
  const [address, bump] = PublicKey.findProgramAddressSync(
    [TYPED_SIGNER_SEED, Uint8Array.of(SCHEME_ML_DSA_44), pkHash],
    SystemProgram.programId,
  );
  return {
    scheme: SCHEME_ML_DSA_44,
    type: "ml-dsa-44",
    seed,
    publicKey,
    secretKey,
    address,
    addressBase58: address.toBase58(),
    bump,
  };
}

export function generateMlDsa44Keypair() {
  return deriveMlDsa44Keypair(randomSeed32());
}

/**
 * Signs bytes with ML-DSA-44 using the signer's 32-byte address as the
 * FIPS 204 context string (matching solana-ml-dsa-keypair).
 */
export function signMlDsa44(messageBytes, keypair) {
  const msg =
    messageBytes instanceof Uint8Array
      ? messageBytes
      : new Uint8Array(messageBytes);
  const context = keypair.address.toBytes();
  return ml_dsa44.sign(msg, keypair.secretKey, { context });
}

/** Verifies an ML-DSA-44 signature and confirms its public key + bump derive the expected address. */
export function verifyMlDsa44({
  signature,
  message,
  publicKey,
  address,
  bump = null,
}) {
  try {
    const sigBytes =
      signature instanceof Uint8Array ? signature : new Uint8Array(signature);
    const msgBytes =
      message instanceof Uint8Array ? message : new Uint8Array(message);
    const pkBytes =
      publicKey instanceof Uint8Array ? publicKey : new Uint8Array(publicKey);
    const addrKey =
      address instanceof PublicKey ? address : new PublicKey(address);
    const addrBytes = addrKey.toBytes();
    if (
      sigBytes.length !== ML_DSA_44_SIGNATURE_BYTES ||
      pkBytes.length !== ML_DSA_44_PUBLIC_KEY_BYTES
    ) {
      return false;
    }
    const pkHash = sha256(pkBytes);
    if (bump !== null && bump !== undefined) {
      const derived = PublicKey.createProgramAddressSync(
        [
          TYPED_SIGNER_SEED,
          Uint8Array.of(SCHEME_ML_DSA_44),
          pkHash,
          Uint8Array.of(bump),
        ],
        SystemProgram.programId,
      );
      if (!derived.equals(addrKey)) return false;
    } else {
      const [derived] = PublicKey.findProgramAddressSync(
        [TYPED_SIGNER_SEED, Uint8Array.of(SCHEME_ML_DSA_44), pkHash],
        SystemProgram.programId,
      );
      if (!derived.equals(addrKey)) return false;
    }
    return ml_dsa44.verify(sigBytes, msgBytes, pkBytes, { context: addrBytes });
  } catch {
    return false;
  }
}

/**
 * Compiles TransactionInstruction objects into exact Agave 5 V2 message wire
 * bytes (SIMD-0385 + SIMD-0759).
 */
export function compileV2Message({
  feePayer,
  recentBlockhash,
  instructions,
  computeUnitLimit = 200_000,
  loadedAccountsDataSizeLimit = 1_048_576,
}) {
  const payer = toPubkey(feePayer, "feePayer");
  const blockhashBytes =
    recentBlockhash instanceof Uint8Array
      ? recentBlockhash
      : base58Decode(recentBlockhash);
  if (blockhashBytes.length !== 32) {
    throw new Error("recentBlockhash must be 32 bytes");
  }
  if (!Array.isArray(instructions) || instructions.length === 0) {
    throw new Error("at least one instruction is required");
  }
  if (instructions.length > 255) {
    throw new Error("too many instructions for V2 message");
  }

  const metaMap = new Map();
  const upsert = (pubkey, isSigner, isWritable) => {
    const pk = toPubkey(pubkey);
    const k = pk.toBase58();
    const cur = metaMap.get(k);
    if (!cur) {
      metaMap.set(k, {
        pubkey: pk,
        isSigner: !!isSigner,
        isWritable: !!isWritable,
      });
    } else {
      cur.isSigner = cur.isSigner || !!isSigner;
      cur.isWritable = cur.isWritable || !!isWritable;
    }
  };

  upsert(payer, true, true);
  for (const ix of instructions) {
    for (const acc of ix.keys || []) {
      upsert(acc.pubkey, acc.isSigner, acc.isWritable);
    }
    upsert(ix.programId, false, false);
  }

  const payerKey = payer.toBase58();
  const writableSigners = [metaMap.get(payerKey)];
  const readonlySigners = [];
  const writableNonSigners = [];
  const readonlyNonSigners = [];

  for (const [k, entry] of metaMap.entries()) {
    if (k === payerKey) continue;
    if (entry.isSigner) {
      if (entry.isWritable) writableSigners.push(entry);
      else readonlySigners.push(entry);
    } else if (entry.isWritable) {
      writableNonSigners.push(entry);
    } else {
      readonlyNonSigners.push(entry);
    }
  }

  const ordered = [
    ...writableSigners,
    ...readonlySigners,
    ...writableNonSigners,
    ...readonlyNonSigners,
  ];
  if (ordered.length > 255) {
    throw new Error("too many accounts for V2 message");
  }

  const indexMap = new Map();
  ordered.forEach((entry, idx) => indexMap.set(entry.pubkey.toBase58(), idx));

  const numRequiredSignatures = writableSigners.length + readonlySigners.length;
  const numReadonlySigned = readonlySigners.length;
  const numReadonlyUnsigned = readonlyNonSigners.length;

  const compiledIxs = instructions.map((ix) => {
    const programIdIndex = indexMap.get(toPubkey(ix.programId).toBase58());
    const accountIndexes = Uint8Array.from(
      (ix.keys || []).map((acc) =>
        indexMap.get(toPubkey(acc.pubkey).toBase58()),
      ),
    );
    const data =
      ix.data instanceof Uint8Array ? ix.data : new Uint8Array(ix.data || []);
    return { programIdIndex, accountIndexes, data };
  });

  // TransactionConfigMask bits: 0b0100 = compute_unit_limit, 0b1000 = loaded_accounts_data_size_limit
  let configMask = 0;
  const configVals = [];
  if (computeUnitLimit > 0) {
    configMask |= 0b0100;
    configVals.push(computeUnitLimit >>> 0);
  }
  if (loadedAccountsDataSizeLimit > 0) {
    configMask |= 0b1000;
    configVals.push(loadedAccountsDataSizeLimit >>> 0);
  }
  const configBytesLen = configVals.length * 4;

  let payloadBytes = 0;
  for (const ix of compiledIxs) {
    payloadBytes += ix.accountIndexes.length + ix.data.length;
  }
  const totalLen =
    1 +
    3 +
    4 +
    32 +
    1 +
    1 +
    ordered.length * 32 +
    configBytesLen +
    compiledIxs.length * 4 +
    payloadBytes;
  const buf = new Uint8Array(totalLen);
  let off = 0;

  buf[off++] = V2_PREFIX;
  buf[off++] = numRequiredSignatures;
  buf[off++] = numReadonlySigned;
  buf[off++] = numReadonlyUnsigned;

  buf[off++] = configMask & 0xff;
  buf[off++] = (configMask >> 8) & 0xff;
  buf[off++] = (configMask >> 16) & 0xff;
  buf[off++] = (configMask >> 24) & 0xff;

  buf.set(blockhashBytes, off);
  off += 32;

  buf[off++] = compiledIxs.length;
  buf[off++] = ordered.length;

  for (const entry of ordered) {
    buf.set(entry.pubkey.toBytes(), off);
    off += 32;
  }

  for (const v of configVals) {
    buf[off++] = v & 0xff;
    buf[off++] = (v >> 8) & 0xff;
    buf[off++] = (v >> 16) & 0xff;
    buf[off++] = (v >> 24) & 0xff;
  }

  // WireInstructionHeaders: [program_id_index: u8, num_accounts: u8, data_len: u16 LE]
  for (const ix of compiledIxs) {
    buf[off++] = ix.programIdIndex;
    buf[off++] = ix.accountIndexes.length;
    buf[off++] = ix.data.length & 0xff;
    buf[off++] = (ix.data.length >> 8) & 0xff;
  }

  for (const ix of compiledIxs) {
    buf.set(ix.accountIndexes, off);
    off += ix.accountIndexes.length;
    buf.set(ix.data, off);
    off += ix.data.length;
  }

  return {
    messageBytes: buf,
    accountKeys: ordered.map((e) => e.pubkey),
    signerKeys: ordered.slice(0, numRequiredSignatures).map((e) => e.pubkey),
    numRequiredSignatures,
  };
}

/** Exact Agave 5 V2 transaction ID: 64-char hex BLAKE3("solana-tx-message-v1" || messageBytes). */
export function computeV2TxId(messageBytes) {
  const hash = blake3(concatBytes(TX_MESSAGE_HASH_DOMAIN, messageBytes));
  return bytesToHex(hash);
}

function signEd25519WithSecretKey(messageBytes, signer) {
  const secret = new Uint8Array(signer.secretKey);
  const seed = secret.length === 64 ? secret.subarray(0, 32) : secret;
  if (seed.length !== 32) {
    throw new Error("Ed25519 secret key must be 32 or 64 bytes");
  }
  const key = crypto.createPrivateKey({
    key: Buffer.from(concatBytes(ED25519_PKCS8_PREFIX, seed)),
    format: "der",
    type: "pkcs8",
  });
  return new Uint8Array(crypto.sign(null, messageBytes, key));
}

/**
 * Builds and signs a complete Agave 5 V2 transaction.
 * Signers may be ML-DSA-44 keypairs (from derive/generateMlDsa44Keypair),
 * @solana/web3.js Ed25519 Keypairs (e.g. fresh market mints), or custom
 * Ed25519 signers `{ scheme: 0, address, sign(messageBytes) }`.
 */
export function buildSignedV2Transaction({
  feePayer,
  recentBlockhash,
  instructions,
  signers,
}) {
  const compiled = compileV2Message({ feePayer, recentBlockhash, instructions });
  const signerByAddr = new Map();
  for (const s of signers || []) {
    const addr = s.address ? toPubkey(s.address) : toPubkey(s.publicKey);
    signerByAddr.set(addr.toBase58(), s);
  }

  const typedParts = [];
  const signatureDetails = [];

  for (const expectedKey of compiled.signerKeys) {
    const addrStr = expectedKey.toBase58();
    const signer = signerByAddr.get(addrStr);
    if (!signer) {
      throw new Error(`missing signer for required account ${addrStr}`);
    }
    if (signer.scheme === SCHEME_ML_DSA_44 || signer.type === "ml-dsa-44") {
      const t0 =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const sig = signMlDsa44(compiled.messageBytes, signer);
      const signMs =
        (typeof performance !== "undefined" ? performance.now() : Date.now()) -
        t0;
      typedParts.push(
        concatBytes(
          Uint8Array.of(SCHEME_ML_DSA_44, signer.bump),
          signer.publicKey,
          sig,
        ),
      );
      signatureDetails.push({
        scheme: "ml-dsa-44",
        address: addrStr,
        bump: signer.bump,
        publicKeyBytes: signer.publicKey.length,
        signatureBytes: sig.length,
        publicKey: signer.publicKey,
        signature: sig,
        signMs,
      });
    } else {
      let sig;
      const t0 =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      if (typeof signer.sign === "function") {
        sig = signer.sign(compiled.messageBytes);
        if (sig && typeof sig.then === "function") {
          throw new Error(`async signer for ${addrStr} is not supported`);
        }
      } else if (signer.secretKey) {
        sig = signEd25519WithSecretKey(compiled.messageBytes, signer);
      } else {
        throw new Error(`unsupported signer for ${addrStr}`);
      }
      const signMs =
        (typeof performance !== "undefined" ? performance.now() : Date.now()) -
        t0;
      if (!(sig instanceof Uint8Array) || sig.length !== ED25519_SIGNATURE_BYTES) {
        throw new Error("Ed25519 signature must be 64 bytes");
      }
      typedParts.push(concatBytes(Uint8Array.of(SCHEME_ED25519), sig));
      signatureDetails.push({
        scheme: "ed25519",
        address: addrStr,
        publicKeyBytes: 32,
        signatureBytes: sig.length,
        signature: sig,
        signMs,
      });
    }
  }

  const wireBytes = concatBytes(compiled.messageBytes, ...typedParts);
  const txid = computeV2TxId(compiled.messageBytes);

  return {
    wireBytes,
    base64: bytesToBase64(wireBytes),
    txid,
    messageBytes: compiled.messageBytes,
    signatures: signatureDetails,
  };
}

/* ------------------------------------------------------------------ */
/* PDAs + account decoders                                             */
/* ------------------------------------------------------------------ */

const BRIDGE_CONFIG_SEED = Buffer.from("edge-bridge-config", "utf8");
const BRIDGE_VAULT_SEED = Buffer.from("edge-bridge-vault", "utf8");
const DEPOSIT_SEED = Buffer.from("deposit", "utf8");
const AMM_CONFIG_SEED = Buffer.from("amm-config", "utf8");
const BURN_SINK_SEED = Buffer.from("amm-burn-sink", "utf8");
const TREASURY_SEED = Buffer.from("amm-treasury", "utf8");
const POOL_SEED = Buffer.from("pool", "utf8");
const EDGE_VAULT_SEED = Buffer.from("edge-vault", "utf8");
const TOKEN_VAULT_SEED = Buffer.from("token-vault", "utf8");
const ESCROW_SEED = Buffer.from("escrow", "utf8");
const ESCROW_VAULT_SEED = Buffer.from("escrow-vault", "utf8");

const MARKET_CONFIG_SIZE = 146;
const POOL_SIZE = 396;
const MARKET_CONFIG_DISCRIMINATOR = Buffer.from("EDGAMM01", "ascii");
const POOL_DISCRIMINATOR = Buffer.from("EDGPOL01", "ascii");
const POOL_MAX_NAME_BYTES = 32;
const POOL_MAX_SYMBOL_BYTES = 10;
const POOL_MAX_URI_BYTES = 128;
const MAX_MEMO_LEN = 55;

function normalizeDepositId(value) {
  let bytes;
  if (Buffer.isBuffer(value)) bytes = value;
  else if (value instanceof Uint8Array) bytes = Buffer.from(value);
  else if (typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value)) {
    bytes = Buffer.from(value, "hex");
  } else {
    throw new Error("depositId must be 32 bytes");
  }
  if (bytes.length !== 32) throw new Error("depositId must be 32 bytes");
  return bytes;
}

/** Deposit id = SHA-256 of the canonical mainnet lock transaction signature string. */
export function depositIdForSignature(signature) {
  if (typeof signature !== "string" || !signature.trim()) {
    throw new Error("mainnet lock tx signature is required");
  }
  return new Uint8Array(sha256(Buffer.from(signature.trim(), "utf8")));
}

export function deriveBridgeConfigPda(programId = PQSOL_CONFIG.edgeBridge) {
  return PublicKey.findProgramAddressSync(
    [BRIDGE_CONFIG_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveBridgeVaultPda(programId = PQSOL_CONFIG.edgeBridge) {
  return PublicKey.findProgramAddressSync(
    [BRIDGE_VAULT_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveProcessedDepositPda(programId, depositId) {
  return PublicKey.findProgramAddressSync(
    [DEPOSIT_SEED, normalizeDepositId(depositId)],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveMarketConfigPda(programId = PQSOL_CONFIG.edgeAmm) {
  return PublicKey.findProgramAddressSync(
    [AMM_CONFIG_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveBurnSinkPda(programId = PQSOL_CONFIG.edgeAmm) {
  return PublicKey.findProgramAddressSync(
    [BURN_SINK_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveTreasuryPda(programId = PQSOL_CONFIG.edgeAmm) {
  return PublicKey.findProgramAddressSync(
    [TREASURY_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function derivePoolPda(programId, mint) {
  return PublicKey.findProgramAddressSync(
    [POOL_SEED, toPubkey(mint, "mint").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveEdgeVaultPda(programId, mint) {
  return PublicKey.findProgramAddressSync(
    [EDGE_VAULT_SEED, toPubkey(mint, "mint").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveTokenVaultPda(programId, mint) {
  return PublicKey.findProgramAddressSync(
    [TOKEN_VAULT_SEED, toPubkey(mint, "mint").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

/** Canonical escrow PDA: `[b"escrow", sender, schedule_id_le8]`. */
export function deriveEscrowPda(programId, sender, scheduleId) {
  return PublicKey.findProgramAddressSync(
    [
      ESCROW_SEED,
      toPubkey(sender, "sender").toBuffer(),
      u64le(scheduleId, "scheduleId"),
    ],
    toPubkey(programId, "programId"),
  )[0];
}

/** Canonical vault PDA: `[b"escrow-vault", escrow_pda]`. */
export function deriveEscrowVaultPda(programId, escrowPda) {
  return PublicKey.findProgramAddressSync(
    [ESCROW_VAULT_SEED, toPubkey(escrowPda, "escrowPda").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

/** Decodes the fixed 146-byte MarketConfig account (discriminator EDGAMM01). */
export function decodeMarketConfig(data) {
  const buffer = assertSizeAndDiscriminator(
    data,
    MARKET_CONFIG_SIZE,
    MARKET_CONFIG_DISCRIMINATOR,
    "MarketConfig",
  );
  return {
    authority: readPubkey(buffer, 8).toBase58(),
    launchFeeLamports: buffer.readBigUInt64LE(40),
    tradeFeeBps: buffer.readUInt16LE(48),
    burnShareBps: buffer.readUInt16LE(50),
    graduationEdgeLamports: buffer.readBigUInt64LE(52),
    virtualEdgeLamports: buffer.readBigUInt64LE(60),
    totalMarkets: buffer.readBigUInt64LE(68),
    totalVolumeEdge: buffer.readBigUInt64LE(76),
    totalFeesCollected: buffer.readBigUInt64LE(84),
    totalFeesBurned: buffer.readBigUInt64LE(92),
    reserved: Buffer.from(buffer.subarray(100, 132)),
    totalTrades: buffer.readBigUInt64LE(132),
    paused: buffer[140],
    configBump: buffer[141],
    burnBump: buffer[142],
    treasuryBump: buffer[143],
    pad: buffer.readUInt16LE(144),
  };
}

/** Decodes the fixed 396-byte Pool account (discriminator EDGPOL01). */
export function decodePool(data) {
  const buffer = assertSizeAndDiscriminator(
    data,
    POOL_SIZE,
    POOL_DISCRIMINATOR,
    "Pool",
  );
  return {
    mint: readPubkey(buffer, 8).toBase58(),
    creator: readPubkey(buffer, 40).toBase58(),
    tokenVault: readPubkey(buffer, 72).toBase58(),
    edgeVault: readPubkey(buffer, 104).toBase58(),
    virtualEdgeReserves: buffer.readBigUInt64LE(136),
    virtualTokenReserves: buffer.readBigUInt64LE(144),
    realEdgeReserves: buffer.readBigUInt64LE(152),
    realTokenReserves: buffer.readBigUInt64LE(160),
    totalSupply: buffer.readBigUInt64LE(168),
    createdSlot: buffer.readBigUInt64LE(176),
    graduatedSlot: buffer.readBigUInt64LE(184),
    volumeEdge: buffer.readBigUInt64LE(192),
    tradeCount: buffer.readBigUInt64LE(200),
    graduated: buffer[208],
    decimals: buffer[209],
    poolBump: buffer[210],
    edgeVaultBump: buffer[211],
    tokenVaultBump: buffer[212],
    nameLen: buffer[213],
    name: readFixedString(buffer, 214, buffer[213], POOL_MAX_NAME_BYTES, "name"),
    symbolLen: buffer[246],
    symbol: readFixedString(
      buffer,
      247,
      buffer[246],
      POOL_MAX_SYMBOL_BYTES,
      "symbol",
    ),
    uriLen: buffer[257],
    uri: readFixedString(buffer, 258, buffer[257], POOL_MAX_URI_BYTES, "uri"),
  };
}

/* ------------------------------------------------------------------ */
/* instruction builders                                                */
/* ------------------------------------------------------------------ */

function encodeBuyData({ edgeInLamports, minTokensOut } = {}) {
  const buffer = Buffer.alloc(17);
  buffer[0] = 2; // AMM_IX.BUY
  buffer.writeBigUInt64LE(toU64(edgeInLamports, "edgeInLamports"), 1);
  buffer.writeBigUInt64LE(toU64(minTokensOut, "minTokensOut"), 9);
  return buffer;
}

function encodeSellData({ tokensIn, minEdgeOutLamports } = {}) {
  const buffer = Buffer.alloc(17);
  buffer[0] = 3; // AMM_IX.SELL
  buffer.writeBigUInt64LE(toU64(tokensIn, "tokensIn"), 1);
  buffer.writeBigUInt64LE(
    toU64(minEdgeOutLamports, "minEdgeOutLamports"),
    9,
  );
  return buffer;
}

function encodeCreateMarketData({
  name,
  symbol,
  uri = "",
  initialBuyEdgeLamports = 0n,
  minTokensOut = 0n,
} = {}) {
  const nameBytes = fixedBytes(name ?? "", POOL_MAX_NAME_BYTES, "name");
  const symbolBytes = fixedBytes(symbol ?? "", POOL_MAX_SYMBOL_BYTES, "symbol");
  const uriBytes = fixedBytes(uri ?? "", POOL_MAX_URI_BYTES, "uri");
  return Buffer.concat([
    Buffer.from([1, nameBytes.length]), // AMM_IX.CREATE_MARKET
    nameBytes,
    Buffer.from([symbolBytes.length]),
    symbolBytes,
    Buffer.from([uriBytes.length]),
    uriBytes,
    u64le(initialBuyEdgeLamports, "initialBuyEdgeLamports"),
    u64le(minTokensOut, "minTokensOut"),
  ]);
}

function encodeReturnToMainnetData({ amountLamports, mainnetRecipient } = {}) {
  const buffer = Buffer.alloc(41);
  buffer[0] = 2; // BRIDGE_IX.RETURN_TO_MAINNET
  buffer.writeBigUInt64LE(toU64(amountLamports, "amountLamports"), 1);
  writePubkey(buffer, 9, mainnetRecipient, "mainnetRecipient");
  return buffer;
}

/**
 * CreateSchedule payload: [0, schedule_id(u64), amount(u64), unlock_timestamp(i64),
 * unlock_slot(u64), min_recipient_balance(u64), cancellable(u8), memo_len(u8), memo] (43 + memoLen).
 */
function encodeCreateScheduleData({
  scheduleId,
  amountLamports,
  unlockTimestamp = 0n,
  unlockSlot = 0n,
  minRecipientBalance = 0n,
  cancellable = 0,
  memo = "",
} = {}) {
  const amount = toU64(amountLamports, "amountLamports");
  if (amount === 0n) {
    throw new Error("amountLamports must be greater than zero");
  }
  const timestamp = toBigInt(unlockTimestamp, "unlockTimestamp", I64_MAX);
  const slot = toU64(unlockSlot, "unlockSlot");
  const minBalance = toU64(minRecipientBalance, "minRecipientBalance");
  if (timestamp === 0n && slot === 0n && minBalance === 0n) {
    throw new Error("at least one release condition is required");
  }
  const cancellableByte = toBoolByte(cancellable, "cancellable");
  let memoBytes;
  if (Buffer.isBuffer(memo) || memo instanceof Uint8Array) {
    memoBytes = Buffer.from(memo);
  } else if (memo === undefined || memo === null) {
    memoBytes = Buffer.alloc(0);
  } else {
    memoBytes = Buffer.from(String(memo), "utf8");
  }
  if (memoBytes.length > MAX_MEMO_LEN) {
    throw new Error(`memo must be at most ${MAX_MEMO_LEN} UTF-8 bytes`);
  }
  const buffer = Buffer.alloc(43 + memoBytes.length);
  buffer[0] = 0; // TAG_CREATE_SCHEDULE
  buffer.writeBigUInt64LE(toU64(scheduleId, "scheduleId"), 1);
  buffer.writeBigUInt64LE(amount, 9);
  buffer.writeBigInt64LE(timestamp, 17);
  buffer.writeBigUInt64LE(slot, 25);
  buffer.writeBigUInt64LE(minBalance, 33);
  buffer[41] = cancellableByte;
  buffer[42] = memoBytes.length;
  memoBytes.copy(buffer, 43);
  return buffer;
}

function buildSwapInstruction({
  programId,
  trader,
  traderTokenAccount,
  configPda = deriveMarketConfigPda(programId),
  burnSinkPda = deriveBurnSinkPda(programId),
  treasuryPda = deriveTreasuryPda(programId),
  mint,
  poolPda = derivePoolPda(programId, mint),
  edgeVaultPda = deriveEdgeVaultPda(programId, mint),
  tokenVaultPda = deriveTokenVaultPda(programId, mint),
  tokenProgram = TOKEN_PROGRAM_ID,
  systemProgram = SystemProgram.programId,
  data,
}) {
  const traderKey = toPubkey(trader, "trader");
  const traderAta = traderTokenAccount
    ? toPubkey(traderTokenAccount, "traderTokenAccount")
    : traderKey;
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: traderKey, isSigner: true, isWritable: true },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(burnSinkPda, "burnSinkPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(treasuryPda, "treasuryPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(mint, "mint"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(poolPda, "poolPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(edgeVaultPda, "edgeVaultPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(tokenVaultPda, "tokenVaultPda"), isSigner: false, isWritable: true },
      { pubkey: traderAta, isSigner: false, isWritable: true },
      { pubkey: toPubkey(tokenProgram, "tokenProgram"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildBuyInstruction({
  programId = PQSOL_CONFIG.edgeAmm,
  buyer,
  buyerTokenAccount,
  edgeInLamports,
  minTokensOut = 0n,
  ...accounts
} = {}) {
  return buildSwapInstruction({
    programId,
    trader: buyer,
    traderTokenAccount: buyerTokenAccount,
    ...accounts,
    data: encodeBuyData({ edgeInLamports, minTokensOut }),
  });
}

export function buildSellInstruction({
  programId = PQSOL_CONFIG.edgeAmm,
  seller,
  sellerTokenAccount,
  tokensIn,
  minEdgeOutLamports = 0n,
  ...accounts
} = {}) {
  return buildSwapInstruction({
    programId,
    trader: seller,
    traderTokenAccount: sellerTokenAccount,
    ...accounts,
    data: encodeSellData({ tokensIn, minEdgeOutLamports }),
  });
}

export function buildCreateMarketInstruction({
  programId = PQSOL_CONFIG.edgeAmm,
  creator,
  name,
  symbol,
  uri = "",
  initialBuyEdgeLamports = 0n,
  minTokensOut = 0n,
  mint,
  configPda = deriveMarketConfigPda(programId),
  burnSinkPda = deriveBurnSinkPda(programId),
  treasuryPda = deriveTreasuryPda(programId),
  poolPda = derivePoolPda(programId, mint),
  edgeVaultPda = deriveEdgeVaultPda(programId, mint),
  tokenVaultPda = deriveTokenVaultPda(programId, mint),
  creatorTokenAccount = null,
  tokenProgram = TOKEN_PROGRAM_ID,
  systemProgram = SystemProgram.programId,
  rent = SYSVAR_RENT_PUBKEY,
} = {}) {
  const creatorKey = toPubkey(creator, "creator");
  const creatorAta = creatorTokenAccount
    ? toPubkey(creatorTokenAccount, "creatorTokenAccount")
    : creatorKey;
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(burnSinkPda, "burnSinkPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(treasuryPda, "treasuryPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(mint, "mint"), isSigner: true, isWritable: true },
      { pubkey: toPubkey(poolPda, "poolPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(edgeVaultPda, "edgeVaultPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(tokenVaultPda, "tokenVaultPda"), isSigner: false, isWritable: true },
      { pubkey: creatorAta, isSigner: false, isWritable: true },
      { pubkey: toPubkey(tokenProgram, "tokenProgram"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(rent, "rent"), isSigner: false, isWritable: false },
    ],
    data: encodeCreateMarketData({
      name,
      symbol,
      uri,
      initialBuyEdgeLamports,
      minTokensOut,
    }),
  });
}

export function buildReturnToMainnetInstruction({
  programId = PQSOL_CONFIG.edgeBridge,
  user,
  amountLamports,
  mainnetRecipient,
  configPda = deriveBridgeConfigPda(programId),
  vaultPda = deriveBridgeVaultPda(programId),
  systemProgram = SystemProgram.programId,
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(user, "user"), isSigner: true, isWritable: true },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(vaultPda, "vaultPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: encodeReturnToMainnetData({ amountLamports, mainnetRecipient }),
  });
}

export function buildCreateScheduleInstruction({
  programId = PQSOL_CONFIG.edgeEscrow,
  sender,
  recipient,
  scheduleId,
  amountLamports,
  unlockTimestamp = 0n,
  unlockSlot = 0n,
  minRecipientBalance = 0n,
  cancellable = 0,
  memo = "",
  escrowPda = deriveEscrowPda(programId, sender, scheduleId),
  vaultPda = deriveEscrowVaultPda(programId, escrowPda),
  systemProgram = SystemProgram.programId,
} = {}) {
  const senderKey = toPubkey(sender, "sender");
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: senderKey, isSigner: true, isWritable: true },
      { pubkey: toPubkey(recipient, "recipient"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(escrowPda, "escrowPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(vaultPda, "vaultPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: encodeCreateScheduleData({
      scheduleId,
      amountLamports,
      unlockTimestamp,
      unlockSlot,
      minRecipientBalance,
      cancellable,
      memo,
    }),
  });
}

export function buildClaimScheduleInstruction({
  programId = PQSOL_CONFIG.edgeEscrow,
  caller,
  recipient,
  escrowPda,
  vaultPda = deriveEscrowVaultPda(programId, escrowPda),
  systemProgram = SystemProgram.programId,
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(caller, "caller"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(recipient, "recipient"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(escrowPda, "escrowPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(vaultPda, "vaultPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(1), // TAG_CLAIM_SCHEDULE
  });
}

export function buildCancelScheduleInstruction({
  programId = PQSOL_CONFIG.edgeEscrow,
  sender,
  escrowPda,
  vaultPda = deriveEscrowVaultPda(programId, escrowPda),
  systemProgram = SystemProgram.programId,
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(sender, "sender"), isSigner: true, isWritable: true },
      { pubkey: toPubkey(escrowPda, "escrowPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(vaultPda, "vaultPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(2), // TAG_CANCEL_SCHEDULE
  });
}

/* ------------------------------------------------------------------ */
/* constant-product quotes (u128 parity with CONTRACT.md)              */
/* ------------------------------------------------------------------ */

function pickBigInt(obj, keys, fallback) {
  for (const key of keys) {
    const value = obj?.[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isInteger(value)) {
      return BigInt(value);
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      return BigInt(value.trim());
    }
    throw new TypeError(`${key} must be an unsigned integer`);
  }
  return fallback;
}

function readPoolReserves(pool = {}) {
  const graduated = Boolean(
    typeof pool.graduated === "boolean" ? pool.graduated : Number(pool.graduated ?? 0) !== 0,
  );
  const virtualEdgeReserves = pickBigInt(
    pool,
    ["virtualEdgeReserves", "virtual_edge_reserves"],
    0n,
  );
  const virtualTokenReserves = pickBigInt(
    pool,
    ["virtualTokenReserves", "virtual_token_reserves"],
    0n,
  );
  const realEdgeReserves = pickBigInt(
    pool,
    ["realEdgeReserves", "real_edge_reserves"],
    0n,
  );
  const realTokenReserves = pickBigInt(
    pool,
    ["realTokenReserves", "real_token_reserves"],
    0n,
  );
  return {
    graduated,
    virtualEdgeReserves,
    virtualTokenReserves,
    realEdgeReserves,
    realTokenReserves,
    activeEdgeReserves: graduated ? realEdgeReserves : virtualEdgeReserves,
    activeTokenReserves: graduated ? realTokenReserves : virtualTokenReserves,
  };
}

function readPoolFees(pool, config) {
  return {
    tradeFeeBps: pickBigInt(
      config,
      ["tradeFeeBps", "trade_fee_bps"],
      pickBigInt(pool, ["tradeFeeBps", "trade_fee_bps"], 100n),
    ),
    burnShareBps: pickBigInt(
      config,
      ["burnShareBps", "burn_share_bps"],
      pickBigInt(pool, ["burnShareBps", "burn_share_bps"], 8000n),
    ),
    graduationEdgeLamports: pickBigInt(
      config,
      ["graduationEdgeLamports", "graduation_edge_lamports"],
      pickBigInt(
        pool,
        ["graduationEdgeLamports", "graduation_edge_lamports"],
        500_000_000_000_000n,
      ),
    ),
  };
}

/**
 * Buy quote: fee = edgeIn * tradeFeeBps / 10_000; burnFee = fee * burnShareBps / 10_000;
 * netEdge = edgeIn - fee; tokensOut = netEdge * tRes / (eRes + netEdge).
 */
export function quoteBuy(edgeInLamports, pool = {}, config = {}) {
  const edgeIn = toU64(edgeInLamports, "edgeInLamports");
  const reserves = readPoolReserves(pool);
  const fees = readPoolFees(pool, config);
  const fee = (edgeIn * fees.tradeFeeBps) / 10_000n;
  const burnFee = (fee * fees.burnShareBps) / 10_000n;
  const treasuryFee = fee - burnFee;
  const netEdge = edgeIn - fee;
  const eRes = reserves.activeEdgeReserves;
  const tRes = reserves.activeTokenReserves;
  const denom = eRes + netEdge;
  const tokensOut = denom === 0n ? 0n : (netEdge * tRes) / denom;
  const maxTokensOut =
    reserves.realTokenReserves > 0n ? reserves.realTokenReserves - 1n : 0n;
  const exceedsTokenReserve =
    reserves.realTokenReserves === 0n || tokensOut > maxTokensOut;
  const newRealEdgeReserves = reserves.realEdgeReserves + netEdge;
  const newVirtualEdgeReserves = reserves.virtualEdgeReserves + netEdge;
  const newRealTokenReserves = reserves.realTokenReserves - tokensOut;
  const newVirtualTokenReserves = reserves.virtualTokenReserves - tokensOut;
  const graduatedNow =
    !reserves.graduated &&
    fees.graduationEdgeLamports > 0n &&
    newRealEdgeReserves >= fees.graduationEdgeLamports;
  return {
    side: "buy",
    edgeIn,
    fee,
    burnFee,
    treasuryFee,
    netEdge,
    tokensOut,
    maxTokensOut,
    exceedsTokenReserve,
    activeEdgeReserves: eRes,
    activeTokenReserves: tRes,
    newRealEdgeReserves,
    newVirtualEdgeReserves,
    newRealTokenReserves,
    newVirtualTokenReserves,
    graduatedNow,
    graduated: reserves.graduated || graduatedNow,
    tradeFeeBps: fees.tradeFeeBps,
    burnShareBps: fees.burnShareBps,
  };
}

/**
 * Sell quote: grossEdgeOut = tokensIn * eRes / (tRes + tokensIn);
 * fee = grossEdgeOut * tradeFeeBps / 10_000; netEdgeOut = grossEdgeOut - fee.
 */
export function quoteSell(tokensIn, pool = {}, config = {}) {
  const tokens = toU64(tokensIn, "tokensIn");
  const reserves = readPoolReserves(pool);
  const fees = readPoolFees(pool, config);
  const eRes = reserves.activeEdgeReserves;
  const tRes = reserves.activeTokenReserves;
  const denom = tRes + tokens;
  const rawGrossEdgeOut = denom === 0n ? 0n : (tokens * eRes) / denom;
  const capped = rawGrossEdgeOut > reserves.realEdgeReserves;
  const grossEdgeOut = capped ? reserves.realEdgeReserves : rawGrossEdgeOut;
  const fee = (grossEdgeOut * fees.tradeFeeBps) / 10_000n;
  const burnFee = (fee * fees.burnShareBps) / 10_000n;
  const treasuryFee = fee - burnFee;
  const netEdgeOut = grossEdgeOut - fee;
  const newRealEdgeReserves = reserves.realEdgeReserves - grossEdgeOut;
  const newVirtualEdgeReserves = reserves.virtualEdgeReserves - grossEdgeOut;
  const newRealTokenReserves = reserves.realTokenReserves + tokens;
  const newVirtualTokenReserves = reserves.virtualTokenReserves + tokens;
  return {
    side: "sell",
    tokensIn: tokens,
    rawGrossEdgeOut,
    grossEdgeOut,
    capped,
    fee,
    burnFee,
    treasuryFee,
    netEdgeOut,
    activeEdgeReserves: eRes,
    activeTokenReserves: tRes,
    newRealEdgeReserves,
    newVirtualEdgeReserves,
    newRealTokenReserves,
    newVirtualTokenReserves,
    tradeFeeBps: fees.tradeFeeBps,
    burnShareBps: fees.burnShareBps,
  };
}

/* ------------------------------------------------------------------ */
/* PqsolClient                                                         */
/* ------------------------------------------------------------------ */

export class PqsolClient {
  constructor({
    rpcUrl = PQSOL_CONFIG.rpcUrl,
    wsUrl = PQSOL_CONFIG.wsUrl,
    apiUrl,
    ammProgramId = PQSOL_CONFIG.edgeAmm,
    commitment = "confirmed",
    timeoutMs = 15_000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new Error("PqsolClient requires fetch (Node.js 22+ global fetch)");
    }
    this.rpcUrl = rpcUrl;
    this.wsUrl = wsUrl;
    this.apiUrl = (
      apiUrl ??
      (rpcUrl.endsWith("/rpc") ? rpcUrl.slice(0, -4) : PQSOL_CONFIG.apiUrl)
    ).replace(/\/+$/, "");
    this.ammProgramId = ammProgramId;
    this.commitment = commitment;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this._rpcId = 0;
  }

  async rpc(method, params = []) {
    const id = ++this._rpcId;
    const res = await this.fetchImpl(this.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`PQSOL RPC HTTP ${res.status}`);
    const body = await res.json();
    if (body?.error) {
      const err = new Error(body.error.message || `PQSOL RPC error (${method})`);
      err.code = body.error.code;
      err.data = body.error.data;
      throw err;
    }
    if (!body || !("result" in body)) {
      throw new Error(`Invalid JSON-RPC response for ${method}`);
    }
    return body.result;
  }

  async _getJson(path) {
    const url = `${this.apiUrl}${path}`;
    const res = await this.fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`PQSOL API HTTP ${res.status} (${path})`);
    return res.json();
  }

  getNetwork() {
    return this._getJson("/api/network");
  }

  async getBalance(addr) {
    const address = toPubkey(addr, "address").toBase58();
    const res = await this.rpc("getBalance", [
      address,
      { commitment: this.commitment },
    ]);
    const value = res && typeof res === "object" && "value" in res ? res.value : res;
    return BigInt(value ?? 0);
  }

  /** Always passes maxSupportedTransactionVersion: 2 (required for ML-DSA-44 V2 txs). */
  getTransaction(sigOrV2Hex) {
    return this.rpc("getTransaction", [
      String(sigOrV2Hex),
      {
        encoding: "json",
        commitment: this.commitment,
        maxSupportedTransactionVersion: 2,
      },
    ]);
  }

  async sendV2Transaction(built) {
    if (!built || (!built.base64 && !built.wireBytes)) {
      throw new Error("sendV2Transaction requires a built V2 transaction");
    }
    const base64 = built.base64 ?? bytesToBase64(built.wireBytes);
    const sig = await this.rpc("sendTransaction", [
      base64,
      {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: this.commitment,
        maxRetries: 3,
      },
    ]);
    const expected = typeof built.txid === "string" ? built.txid.toLowerCase() : "";
    if (expected && sig && String(sig).toLowerCase() !== expected) {
      throw new Error(`RPC returned transaction id ${sig}, expected ${expected}`);
    }
    return sig ? String(sig) : expected;
  }

  async sendTransferPq(keypair, to, lamports, { recentBlockhash } = {}) {
    if (!keypair || !(keypair.address || keypair.addressBase58)) {
      throw new Error("sendTransferPq requires an ML-DSA-44 keypair");
    }
    const from = keypair.address ?? keypair.addressBase58;
    const amount = toU64(lamports, "lamports");
    if (amount === 0n) throw new Error("lamports must be greater than zero");
    let blockhash = recentBlockhash;
    if (!blockhash) {
      const latest = await this.rpc("getLatestBlockhash", [
        { commitment: this.commitment },
      ]);
      blockhash = latest?.value?.blockhash ?? latest?.blockhash;
      if (!blockhash) throw new Error("RPC did not return a recent blockhash");
    }
    const ix = SystemProgram.transfer({
      fromPubkey: toPubkey(from, "from"),
      toPubkey: toPubkey(to, "to"),
      lamports: amount,
    });
    const built = buildSignedV2Transaction({
      feePayer: from,
      recentBlockhash: blockhash,
      instructions: [ix],
      signers: [keypair],
    });
    const signature = await this.sendV2Transaction(built);
    return { signature, txid: built.txid, blockhash, built };
  }

  getMarkets() {
    return this._getJson("/api/markets");
  }

  getMarket(mint) {
    return this._getJson(`/api/markets/${encodeURIComponent(String(mint))}`);
  }

  getSchedules(wallet, { status } = {}) {
    const query = new URLSearchParams();
    if (wallet) query.set("address", String(wallet));
    if (status) query.set("status", String(status));
    const qs = query.toString();
    return this._getJson(`/api/schedules${qs ? `?${qs}` : ""}`);
  }

  /** Reads and decodes the on-chain Pool account (raw bigint reserves for quoteBuy/quoteSell). */
  async getPool(mint) {
    const poolPda = derivePoolPda(this.ammProgramId, mint);
    const res = await this.rpc("getAccountInfo", [
      poolPda.toBase58(),
      { encoding: "base64", commitment: this.commitment },
    ]);
    const info = res?.value ?? res;
    if (!info?.data) return null;
    const raw = Array.isArray(info.data) ? info.data[0] : info.data;
    if (typeof raw !== "string") return null;
    return decodePool(Buffer.from(raw, "base64"));
  }
}
