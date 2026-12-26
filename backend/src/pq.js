/**
 * SIMD-0759 Post-Quantum ML-DSA-44 + Agave 5 Transaction V2 codec.
 *
 * Works identically in Node.js and browser bundles (bundled to window.EdgePQ).
 * Every constant and wire offset matches blueshift-gg/solana-sdk@68650ae:
 *   - xi = sha256("solana-ml-dsa-44-key-derive-v1" || seed32)
 *   - (publicKey[1312], secretKey[2560]) = ML-DSA-44.KeyGen_internal(xi)
 *   - (address, bump) = findProgramAddressSync(["typed-signer", [0x01], sha256(publicKey)], SystemProgram)
 *   - sig[2420] = ML-DSA-44.Sign(message, secretKey, { context: address[32] })
 *   - V2 message = [0x82, header(3), configMask(4 LE), blockhash(32), numIx(1), numKeys(1),
 *                   keys(32*N), configValues, wireIxHeaders(4*M), ixPayloads]
 *   - V2 wire tx = messageBytes || typedSignatures (no length prefix)
 *     where each typed signature is:
 *       Ed25519:  [0x00, sig[64]]
 *       ML-DSA-44:[0x01, bump(1), publicKey[1312], sig[2420]]
 *   - V2 txid = base58(blake3("solana-tx-message-v1" || messageBytes))
 */
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { blake3 } from "@noble/hashes/blake3.js";
import { PublicKey, SystemProgram } from "@solana/web3.js";

export const KEY_DERIVATION_DOMAIN = new TextEncoder().encode(
  "solana-ml-dsa-44-key-derive-v1",
);
export const TYPED_SIGNER_SEED = new TextEncoder().encode("typed-signer");
export const TX_MESSAGE_HASH_DOMAIN = new TextEncoder().encode(
  "solana-tx-message-v1",
);

export const SCHEME_ED25519 = 0x00;
export const SCHEME_ML_DSA_44 = 0x01;

export const V2_PREFIX = 0x82; // MESSAGE_VERSION_PREFIX (0x80) | 2
export const ML_DSA_44_SEED_BYTES = 32;
export const ML_DSA_44_PUBLIC_KEY_BYTES = 1312;
export const ML_DSA_44_SIGNATURE_BYTES = 2420;
export const ML_DSA_44_TYPED_SIGNATURE_BYTES =
  1 + 1 + ML_DSA_44_PUBLIC_KEY_BYTES + ML_DSA_44_SIGNATURE_BYTES;
export const ED25519_SIGNATURE_BYTES = 64;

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
  let zeros = 0;
  while (zeros < input.length && input[zeros] === 0) zeros++;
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

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== "undefined") {
    return Buffer.from(arr).toString("base64");
  }
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    bin += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function concatBytes(...parts) {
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

export function randomSeed32() {
  const seed = new Uint8Array(ML_DSA_44_SEED_BYTES);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(seed);
    return seed;
  }
  throw new Error("WebCrypto getRandomValues unavailable");
}

/**
 * Derives a deterministic SIMD-0759 ML-DSA-44 keypair from a 32-byte seed.
 */
export function deriveMlDsa44Keypair(seedInput) {
  const seed =
    seedInput instanceof Uint8Array
      ? new Uint8Array(seedInput)
      : new Uint8Array(seedInput);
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
 * Loads an ML-DSA-44 keypair JSON file ({ scheme: "ml-dsa-44", seedHex, address? }).
 * Validates scheme, 64-char hex seed, and address match when present.
 */
export function loadMlDsa44KeypairFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("ML-DSA-44 keypair file path is required");
  }
  const fs = globalThis.process?.getBuiltinModule?.("node:fs");
  if (!fs) {
    throw new Error("loadMlDsa44KeypairFile requires Node.js filesystem access");
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`ML-DSA-44 keypair at ${filePath} must be a JSON object`);
  }
  if (raw.scheme !== undefined && raw.scheme !== "ml-dsa-44") {
    throw new Error(
      `ML-DSA-44 keypair at ${filePath} has unsupported scheme '${raw.scheme}'`,
    );
  }
  if (
    typeof raw.seedHex !== "string" ||
    !/^[0-9a-fA-F]{64}$/.test(raw.seedHex)
  ) {
    throw new Error(
      `ML-DSA-44 keypair at ${filePath} must contain a 64-char hex seedHex`,
    );
  }
  const seed = new Uint8Array(ML_DSA_44_SEED_BYTES);
  for (let i = 0; i < ML_DSA_44_SEED_BYTES; i += 1) {
    seed[i] = parseInt(raw.seedHex.slice(i * 2, i * 2 + 2), 16);
  }
  const kp = deriveMlDsa44Keypair(seed);
  if (
    raw.address !== undefined &&
    raw.address !== null &&
    String(raw.address).trim() !== ""
  ) {
    const expected = String(raw.address).trim();
    if (expected !== kp.address.toBase58()) {
      throw new Error(
        `ML-DSA-44 keypair at ${filePath} address mismatch: expected ${expected}, derived ${kp.address.toBase58()}`,
      );
    }
  }
  return kp;
}

/**
 * Encodes a SIMD-0759 ML-DSA-44 typed signature entry:
 *   [0x01, bump(1), publicKey(1312), signature(2420)] = exact 3,734 bytes.
 */
export function encodeMlDsa44TypedSignature(signer, signatureBytes) {
  if (!signer || typeof signer !== "object") {
    throw new Error("ML-DSA-44 signer is required");
  }
  if (
    !Number.isInteger(signer.bump) ||
    signer.bump < 0 ||
    signer.bump > 255
  ) {
    throw new Error("ML-DSA-44 signer bump must be a byte (0..255)");
  }
  const pk =
    signer.publicKey instanceof Uint8Array
      ? signer.publicKey
      : new Uint8Array(signer.publicKey ?? []);
  if (pk.length !== ML_DSA_44_PUBLIC_KEY_BYTES) {
    throw new Error(
      `ML-DSA-44 publicKey must be ${ML_DSA_44_PUBLIC_KEY_BYTES} bytes`,
    );
  }
  const sig =
    signatureBytes instanceof Uint8Array
      ? signatureBytes
      : new Uint8Array(signatureBytes ?? []);
  if (sig.length !== ML_DSA_44_SIGNATURE_BYTES) {
    throw new Error(
      `ML-DSA-44 signature must be ${ML_DSA_44_SIGNATURE_BYTES} bytes`,
    );
  }
  return concatBytes(Uint8Array.of(SCHEME_ML_DSA_44, signer.bump), pk, sig);
}

/**
 * Verifies a 3,734-byte SIMD-0759 ML-DSA-44 typed signature entry against
 * (messageBytes, expectedAddress), checking exact length, scheme byte 0x01,
 * canonical PDA address and bump, and FIPS-204 ML-DSA-44 signature validity.
 */
export function verifyMlDsa44TypedSignature(
  messageBytes,
  expectedAddress,
  typedSigBytes,
) {
  try {
    const typed =
      typedSigBytes instanceof Uint8Array
        ? typedSigBytes
        : new Uint8Array(typedSigBytes ?? []);
    if (typed.length !== ML_DSA_44_TYPED_SIGNATURE_BYTES) return false;
    if (typed[0] !== SCHEME_ML_DSA_44) return false;
    const bump = typed[1];
    const publicKey = typed.subarray(2, 2 + ML_DSA_44_PUBLIC_KEY_BYTES);
    const signature = typed.subarray(2 + ML_DSA_44_PUBLIC_KEY_BYTES);
    const expectedKey = toPubkey(expectedAddress);
    const pkHash = sha256(publicKey);
    const [derived, derivedBump] = PublicKey.findProgramAddressSync(
      [TYPED_SIGNER_SEED, Uint8Array.of(SCHEME_ML_DSA_44), pkHash],
      SystemProgram.programId,
    );
    if (!derived.equals(expectedKey) || derivedBump !== bump) return false;
    return verifyMlDsa44({
      message: messageBytes,
      signature,
      publicKey,
      address: expectedKey,
      bump,
    });
  } catch {
    return false;
  }
}

/**
 * Signs arbitrary bytes with ML-DSA-44 using the signer's 32-byte address as
 * the FIPS 204 context string (matching solana-ml-dsa-keypair).
 */
export function signMlDsa44(messageBytes, keypair) {
  const msg =
    messageBytes instanceof Uint8Array
      ? messageBytes
      : new Uint8Array(messageBytes);
  const context = keypair.address.toBytes();
  return ml_dsa44.sign(msg, keypair.secretKey, { context });
}

/**
 * Verifies an ML-DSA-44 signature and confirms its public key + bump derive
 * the expected 32-byte SIMD-0759 address.
 */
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
        [TYPED_SIGNER_SEED, Uint8Array.of(SCHEME_ML_DSA_44), pkHash, Uint8Array.of(bump)],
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

function toPubkey(value) {
  return value instanceof PublicKey ? value : new PublicKey(value);
}

/**
 * Compiles standard TransactionInstruction objects into exact Agave 5 V2
 * message wire bytes (SIMD-0385 + SIMD-0759).
 */
export function compileV2Message({
  feePayer,
  recentBlockhash,
  instructions,
  computeUnitLimit = 200_000,
  loadedAccountsDataSizeLimit = 1_048_576,
}) {
  const payer = toPubkey(feePayer);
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

  // Collect account meta roles (exact Solana CompiledKeys semantics)
  const metaMap = new Map();
  const upsert = (pubkey, isSigner, isWritable) => {
    const pk = toPubkey(pubkey);
    const k = pk.toBase58();
    const cur = metaMap.get(k);
    if (!cur) {
      metaMap.set(k, { pubkey: pk, isSigner: !!isSigner, isWritable: !!isWritable });
    } else {
      cur.isSigner = cur.isSigner || !!isSigner;
      cur.isWritable = cur.isWritable || !!isWritable;
    }
  };

  // Fee payer is always writable signer at index 0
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
      (ix.keys || []).map((acc) => indexMap.get(toPubkey(acc.pubkey).toBase58())),
    );
    const data =
      ix.data instanceof Uint8Array ? ix.data : new Uint8Array(ix.data || []);
    return { programIdIndex, accountIndexes, data };
  });

  // TransactionConfigMask bits:
  //   bit 2 (0b0100 = 4): compute_unit_limit (u32 LE)
  //   bit 3 (0b1000 = 8): loaded_accounts_data_size_limit (u32 LE)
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

  // Compute exact size
  // 1 (V2_PREFIX) + 3 (header) + 4 (configMask) + 32 (blockhash) + 1 (numIx) + 1 (numAddrs)
  // + 32 * numAddrs + configBytesLen + 4 * numIx (WireInstructionHeader) + sum(accIdx.len + data.len)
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

  // TransactionConfigMask (u32 LE)
  buf[off++] = configMask & 0xff;
  buf[off++] = (configMask >> 8) & 0xff;
  buf[off++] = (configMask >> 16) & 0xff;
  buf[off++] = (configMask >> 24) & 0xff;

  // LifetimeSpecifier (recent blockhash, 32 bytes)
  buf.set(blockhashBytes, off);
  off += 32;

  // NumInstructions, NumAddresses
  buf[off++] = compiledIxs.length;
  buf[off++] = ordered.length;

  // Addresses
  for (const entry of ordered) {
    buf.set(entry.pubkey.toBytes(), off);
    off += 32;
  }

  // ConfigValues (each u32 LE in bitmask order)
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

  // InstructionPayloads: per ix -> account indices then data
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

/**
 * Strictly parses SIMD-0385 / SIMD-0759 V2 message bytes back into its header,
 * account keys, config mask/values, and compiled instructions with signer and
 * writable flags. Rejects truncated, trailing, or out-of-bounds payloads.
 */
export function decodeV2Message(messageBytes) {
  const buf =
    messageBytes instanceof Uint8Array
      ? messageBytes
      : new Uint8Array(messageBytes ?? []);
  if (buf.length < 42) {
    throw new Error("V2 message too short");
  }
  if (buf[0] !== V2_PREFIX) {
    throw new Error(
      `expected V2 message prefix 0x82, got 0x${buf[0].toString(16)}`,
    );
  }
  const numRequiredSignatures = buf[1];
  const numReadonlySigned = buf[2];
  const numReadonlyUnsigned = buf[3];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const configMask = view.getUint32(4, true);
  const recentBlockhash = base58Encode(buf.subarray(8, 40));
  const numIx = buf[40];
  const numKeys = buf[41];

  if (numRequiredSignatures === 0) {
    throw new Error("V2 message must require at least 1 signature");
  }
  if (numKeys < numRequiredSignatures) {
    throw new Error(
      "V2 message has fewer account keys than required signatures",
    );
  }
  if (numReadonlySigned >= numRequiredSignatures) {
    throw new Error(
      "V2 message numReadonlySigned must be less than numRequiredSignatures",
    );
  }
  if (numReadonlyUnsigned > numKeys - numRequiredSignatures) {
    throw new Error(
      "V2 message numReadonlyUnsigned exceeds unsigned account count",
    );
  }
  if (numIx === 0) {
    throw new Error("V2 message must contain at least one instruction");
  }

  let off = 42;
  const keysEnd = off + numKeys * 32;
  if (keysEnd > buf.length) {
    throw new Error("V2 message truncated in account keys");
  }
  const accountKeys = [];
  for (let i = 0; i < numKeys; i += 1) {
    accountKeys.push(new PublicKey(buf.subarray(off, off + 32)));
    off += 32;
  }

  // TransactionConfigMask: popcount(configMask) u32 LE values in bit order.
  let bits = configMask >>> 0;
  let cfgCount = 0;
  while (bits) {
    cfgCount += bits & 1;
    bits >>>= 1;
  }
  if (off + cfgCount * 4 > buf.length) {
    throw new Error("V2 message truncated in config values");
  }
  const configValues = [];
  for (let i = 0; i < cfgCount; i += 1) {
    configValues.push(view.getUint32(off, true));
    off += 4;
  }

  // WireInstructionHeaders: [programIdIndex: u8, numAccounts: u8, dataLen: u16 LE]
  if (off + numIx * 4 > buf.length) {
    throw new Error("V2 message truncated in instruction headers");
  }
  const headers = [];
  for (let i = 0; i < numIx; i += 1) {
    const programIdIndex = buf[off];
    const numAccounts = buf[off + 1];
    const dataLen = view.getUint16(off + 2, true);
    off += 4;
    if (programIdIndex >= numKeys) {
      throw new Error(
        `V2 instruction ${i} programIdIndex ${programIdIndex} out of bounds`,
      );
    }
    headers.push({ programIdIndex, numAccounts, dataLen });
  }

  const isWritableIndex = (idx) => {
    if (idx < numRequiredSignatures) {
      return idx < numRequiredSignatures - numReadonlySigned;
    }
    return idx < numKeys - numReadonlyUnsigned;
  };

  const instructions = [];
  for (let i = 0; i < headers.length; i += 1) {
    const { programIdIndex, numAccounts, dataLen } = headers[i];
    if (off + numAccounts + dataLen > buf.length) {
      throw new Error(`V2 instruction ${i} payload truncated`);
    }
    const keys = [];
    for (let j = 0; j < numAccounts; j += 1) {
      const idx = buf[off++];
      if (idx >= numKeys) {
        throw new Error(
          `V2 instruction ${i} account index ${idx} out of bounds`,
        );
      }
      keys.push({
        pubkey: accountKeys[idx],
        isSigner: idx < numRequiredSignatures,
        isWritable: isWritableIndex(idx),
      });
    }
    const data = Buffer.from(buf.subarray(off, off + dataLen));
    off += dataLen;
    instructions.push({
      programId: accountKeys[programIdIndex],
      keys,
      data,
    });
  }

  if (off !== buf.length) {
    throw new Error(`V2 message has ${buf.length - off} trailing bytes`);
  }

  return {
    numRequiredSignatures,
    numReadonlySigned,
    numReadonlyUnsigned,
    configMask,
    configValues,
    recentBlockhash,
    accountKeys,
    signerKeys: accountKeys.slice(0, numRequiredSignatures),
    instructions,
  };
}

/**
 * Assembles a V2 wire transaction from compiled messageBytes and ordered typed
 * signature entries.
 */
export function assembleV2Transaction(messageBytes, typedSigEntries) {
  const msg =
    messageBytes instanceof Uint8Array
      ? messageBytes
      : new Uint8Array(messageBytes ?? []);
  if (!msg.length) {
    throw new Error("V2 messageBytes must not be empty");
  }
  if (!Array.isArray(typedSigEntries) || typedSigEntries.length === 0) {
    throw new Error("at least one typed signature entry is required");
  }
  const entries = typedSigEntries.map((entry) =>
    entry instanceof Uint8Array ? entry : new Uint8Array(entry ?? []),
  );
  const wireBytes = concatBytes(msg, ...entries);
  return {
    wireBytes,
    base64: bytesToBase64(wireBytes),
    txid: computeV2TxId(msg),
  };
}

export function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Computes the exact Agave 5 V2 transaction ID (64-char hex BLAKE3 of
 * "solana-tx-message-v1" || messageBytes, matching sendTransaction's return).
 */
export function computeV2TxId(messageBytes) {
  const hash = blake3(concatBytes(TX_MESSAGE_HASH_DOMAIN, messageBytes));
  return bytesToHex(hash);
}

/**
 * Builds and signs a complete Agave 5 V2 transaction supporting ML-DSA-44
 * signers, Ed25519 signers (with a `.signEd25519(msg)` or `@solana/web3.js`
 * Keypair), or mixed signers.
 *
 * Each signer object can be:
 *   - ML-DSA-44 keypair from `deriveMlDsa44Keypair` / `generateMlDsa44Keypair`
 *   - Ed25519 signer: `{ scheme: 0, address: PublicKey, sign(msg): Uint8Array }`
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
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      const sig = signMlDsa44(compiled.messageBytes, signer);
      const signMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      typedParts.push(encodeMlDsa44TypedSignature(signer, sig));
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
    } else if (typeof signer.sign === "function") {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      const sig = signer.sign(compiled.messageBytes);
      const signMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      if (sig.length !== ED25519_SIGNATURE_BYTES) {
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
    } else {
      throw new Error(`unsupported signer for ${addrStr}`);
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
