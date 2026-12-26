import crypto from "node:crypto";
import {
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { U64_MAX, httpError } from "./util.js";

/*
 * Exact binary layouts, instruction builders/decoders, PDA helpers and u128
 * constant-product math for the two PQSOL L1 programs. Byte-for-byte match
 * with CONTRACT.md.
 */

function invalid(message) {
  return httpError(400, message);
}

function toPubkey(value, field = "pubkey") {
  if (value instanceof PublicKey) return value;
  try {
    return new PublicKey(value);
  } catch {
    throw invalid(`${field} must be a valid base58 public key`);
  }
}

function pubkeyString(value, field = "pubkey") {
  return toPubkey(value, field).toBase58();
}

function toBigInt(value, field = "value", max = U64_MAX) {
  let parsed;
  if (typeof value === "bigint") parsed = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) {
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw invalid(`${field} must be a non-negative integer`);
  }
  if (parsed < 0n) throw invalid(`${field} must be non-negative`);
  if (parsed > max) throw invalid(`${field} exceeds ${max}`);
  return parsed;
}

function toU64(value, field = "value") {
  return toBigInt(value, field, U64_MAX);
}

function toU16(value, field = "value") {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw invalid(`${field} must be a u16`);
  }
  return n;
}

function toU8(value, field = "value") {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xff) {
    throw invalid(`${field} must be a u8`);
  }
  return n;
}

function toBoolByte(value, field = "value") {
  if (typeof value === "boolean") return value ? 1 : 0;
  const n = Number(value);
  if (n !== 0 && n !== 1) throw invalid(`${field} must be 0 or 1`);
  return n;
}

function fixedBytes(value, maxLen, field) {
  if (typeof value !== "string") {
    throw invalid(`${field} must be a string`);
  }
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > maxLen) {
    throw invalid(`${field} must be at most ${maxLen} bytes`);
  }
  return bytes;
}

function readFixedString(buffer, offset, len, maxLen, field) {
  if (len > maxLen) throw invalid(`${field} length exceeds ${maxLen}`);
  if (offset + len > buffer.length) {
    throw invalid(`${field} is truncated`);
  }
  return buffer.subarray(offset, offset + len).toString("utf8");
}

function assertSizeAndDiscriminator(data, size, discriminator, label) {
  let buffer;
  try {
    buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  } catch {
    throw invalid(`${label} account data is unreadable`);
  }
  if (buffer.length !== size) {
    throw invalid(`${label} must be exactly ${size} bytes`);
  }
  if (!buffer.subarray(0, 8).equals(discriminator)) {
    throw invalid(`${label} discriminator mismatch`);
  }
  return buffer;
}

function normalizeDepositId(value) {
  let bytes;
  if (Buffer.isBuffer(value)) bytes = value;
  else if (value instanceof Uint8Array) bytes = Buffer.from(value);
  else if (typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value)) {
    bytes = Buffer.from(value, "hex");
  } else {
    throw invalid("depositId must be 32 bytes");
  }
  if (bytes.length !== 32) throw invalid("depositId must be 32 bytes");
  return bytes;
}

function readPubkey(buffer, offset) {
  return new PublicKey(buffer.subarray(offset, offset + 32));
}

function writePubkey(buffer, offset, value, field) {
  toPubkey(value, field).toBuffer().copy(buffer, offset);
}

function u64le(value, field) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(toU64(value, field), 0);
  return buffer;
}

function u16le(value, field) {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(toU16(value, field), 0);
  return buffer;
}

/* ------------------------------------------------------------------ */
/* edge-bridge: constants, layouts, PDAs                               */
/* ------------------------------------------------------------------ */

export const BRIDGE_CONFIG_SIZE = 147;
export const PROCESSED_DEPOSIT_SIZE = 56;
export const BRIDGE_CONFIG_DISCRIMINATOR = Buffer.from("EDGBRG01", "ascii");
export const PROCESSED_DEPOSIT_DISCRIMINATOR = Buffer.from(
  "EDGDEP01",
  "ascii",
);

export const BRIDGE_CONFIG_SEED = Buffer.from("edge-bridge-config", "utf8");
export const BRIDGE_VAULT_SEED = Buffer.from("edge-bridge-vault", "utf8");
export const DEPOSIT_SEED = Buffer.from("deposit", "utf8");

export const BRIDGE_TAG_ROTATE_AUTHORITY = 4;

export const BRIDGE_IX = Object.freeze({
  INIT_BRIDGE: 0,
  RELEASE_TO_EDGENET: 1,
  RETURN_TO_MAINNET: 2,
  UPDATE_CONFIG: 3,
  ROTATE_AUTHORITY: BRIDGE_TAG_ROTATE_AUTHORITY,
});

export const BRIDGE_INIT_DATA_SIZE = 49;
export const BRIDGE_RELEASE_DATA_SIZE = 41;
export const BRIDGE_RETURN_DATA_SIZE = 41;
export const BRIDGE_UPDATE_CONFIG_DATA_SIZE = 50;
export const BRIDGE_ROTATE_AUTHORITY_DATA_SIZE = 65;

export const MIN_BRIDGE_LAMPORTS = 1_000_000_000n;
export const LAMPORTS_PER_SPL_RAW = 1000n;

export const BRIDGED_TOKEN_SEED = Buffer.from("bridged-token", "utf8");
export const BRIDGED_TOKEN_VAULT_SEED = Buffer.from("bridged-token-vault", "utf8");
export const GUARDIAN_SET_SEED = Buffer.from("guardian-set", "utf8");
export const BRIDGED_TOKEN_DISCRIMINATOR = Buffer.from("EDGBTC01", "ascii");
export const GUARDIAN_SET_DISCRIMINATOR = Buffer.from("EDGGRD01", "ascii");
export const BRIDGED_TOKEN_SIZE = 128;
export const GUARDIAN_SET_SIZE = 248;

export function deriveBridgedTokenPda(programId, mainnetMint) {
  return PublicKey.findProgramAddressSync(
    [BRIDGED_TOKEN_SEED, toPubkey(mainnetMint, "mainnetMint").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveBridgedTokenVaultPda(programId, mainnetMint) {
  return PublicKey.findProgramAddressSync(
    [BRIDGED_TOKEN_VAULT_SEED, toPubkey(mainnetMint, "mainnetMint").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveGuardianSetPda(programId) {
  return PublicKey.findProgramAddressSync(
    [GUARDIAN_SET_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function decodeBridgedTokenConfig(data) {
  const buf = assertSizeAndDiscriminator(
    data,
    BRIDGED_TOKEN_SIZE,
    BRIDGED_TOKEN_DISCRIMINATOR,
    "BridgedTokenConfig",
  );
  return {
    mainnetMint: readPubkey(buf, 8).toBase58(),
    edgenetMint: readPubkey(buf, 40).toBase58(),
    maxAmountRaw: buf.readBigUInt64LE(72),
    totalReleasedRaw: buf.readBigUInt64LE(80),
    totalReturnedRaw: buf.readBigUInt64LE(88),
    releaseCount: buf.readBigUInt64LE(96),
    decimals: buf[104],
    paused: buf[105] !== 0,
    bump: buf[106],
    vaultBump: buf[107],
  };
}

export function decodeGuardianSet(data) {
  const buf = assertSizeAndDiscriminator(
    data,
    GUARDIAN_SET_SIZE,
    GUARDIAN_SET_DISCRIMINATOR,
    "GuardianSet",
  );
  const threshold = buf[8];
  const count = Math.min(7, buf[9]);
  const guardians = [];
  for (let i = 0; i < count; i += 1) {
    guardians.push(readPubkey(buf, 24 + i * 32).toBase58());
  }
  return {
    threshold,
    count,
    bump: buf[10],
    setIndex: buf.readUInt32LE(12),
    guardians,
  };
}

export function buildReturnSplToMainnetInstruction({
  programId,
  user,
  mainnetMint,
  userTokenAccount,
  amountRaw,
  mainnetRecipient,
  tokenProgram = TOKEN_PROGRAM_ID,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const userPk = toPubkey(user, "user");
  const mMintPk = toPubkey(mainnetMint, "mainnetMint");
  const data = Buffer.alloc(41);
  data[0] = 7; // ReturnSplToMainnet
  data.writeBigUInt64LE(toU64(amountRaw, "amountRaw"), 1);
  toPubkey(mainnetRecipient, "mainnetRecipient").toBuffer().copy(data, 9);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: userPk, isSigner: true, isWritable: true },
      { pubkey: deriveBridgeConfigPda(pid), isSigner: false, isWritable: false },
      { pubkey: deriveBridgedTokenPda(pid, mMintPk), isSigner: false, isWritable: true },
      { pubkey: deriveBridgedTokenVaultPda(pid, mMintPk), isSigner: false, isWritable: true },
      { pubkey: toPubkey(userTokenAccount, "userTokenAccount"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(tokenProgram, "tokenProgram"), isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function deriveBridgeConfigPda(programId) {
  return PublicKey.findProgramAddressSync(
    [BRIDGE_CONFIG_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveBridgeVaultPda(programId) {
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

/** Deposit id = SHA-256 of the canonical mainnet lock transaction signature string. */
export function depositIdForSignature(signature) {
  if (typeof signature !== "string" || !signature.trim()) {
    throw invalid("mainnet lock tx signature is required");
  }
  return crypto
    .createHash("sha256")
    .update(Buffer.from(signature.trim(), "utf8"))
    .digest();
}

export function encodeBridgeConfig(config = {}) {
  const buffer = Buffer.alloc(BRIDGE_CONFIG_SIZE);
  BRIDGE_CONFIG_DISCRIMINATOR.copy(buffer, 0);
  writePubkey(buffer, 8, config.authority ?? SystemProgram.programId, "authority");
  writePubkey(buffer, 40, config.cosigner ?? SystemProgram.programId, "cosigner");
  writePubkey(
    buffer,
    72,
    config.mainnetMint ?? SystemProgram.programId,
    "mainnetMint",
  );
  buffer.writeBigUInt64LE(
    toU64(config.maxReleaseLamports ?? 0n, "maxReleaseLamports"),
    104,
  );
  buffer.writeBigUInt64LE(
    toU64(config.maxReturnLamports ?? 0n, "maxReturnLamports"),
    112,
  );
  buffer.writeBigUInt64LE(
    toU64(config.totalReleased ?? 0n, "totalReleased"),
    120,
  );
  buffer.writeBigUInt64LE(
    toU64(config.totalReturned ?? 0n, "totalReturned"),
    128,
  );
  buffer.writeBigUInt64LE(
    toU64(config.releaseCount ?? 0n, "releaseCount"),
    136,
  );
  buffer[144] = toU8(config.paused ?? 0, "paused");
  buffer[145] = toU8(config.configBump ?? 0, "configBump");
  buffer[146] = toU8(config.vaultBump ?? 0, "vaultBump");
  return buffer;
}

export function decodeBridgeConfig(data) {
  const buffer = assertSizeAndDiscriminator(
    data,
    BRIDGE_CONFIG_SIZE,
    BRIDGE_CONFIG_DISCRIMINATOR,
    "BridgeConfig",
  );
  return {
    authority: readPubkey(buffer, 8).toBase58(),
    cosigner: readPubkey(buffer, 40).toBase58(),
    mainnetMint: readPubkey(buffer, 72).toBase58(),
    maxReleaseLamports: buffer.readBigUInt64LE(104),
    maxReturnLamports: buffer.readBigUInt64LE(112),
    totalReleased: buffer.readBigUInt64LE(120),
    totalReturned: buffer.readBigUInt64LE(128),
    releaseCount: buffer.readBigUInt64LE(136),
    paused: buffer[144],
    configBump: buffer[145],
    vaultBump: buffer[146],
  };
}

export function encodeProcessedDeposit(deposit = {}) {
  const buffer = Buffer.alloc(PROCESSED_DEPOSIT_SIZE);
  PROCESSED_DEPOSIT_DISCRIMINATOR.copy(buffer, 0);
  normalizeDepositId(deposit.depositId).copy(buffer, 8);
  buffer.writeBigUInt64LE(
    toU64(deposit.amountLamports ?? 0n, "amountLamports"),
    40,
  );
  buffer.writeBigUInt64LE(
    toU64(deposit.processedSlot ?? 0n, "processedSlot"),
    48,
  );
  return buffer;
}

export function decodeProcessedDeposit(data) {
  const buffer = assertSizeAndDiscriminator(
    data,
    PROCESSED_DEPOSIT_SIZE,
    PROCESSED_DEPOSIT_DISCRIMINATOR,
    "ProcessedDeposit",
  );
  return {
    depositId: Buffer.from(buffer.subarray(8, 40)),
    amountLamports: buffer.readBigUInt64LE(40),
    processedSlot: buffer.readBigUInt64LE(48),
  };
}

/* ------------------------------------------------------------------ */
/* edge-bridge: instructions                                           */
/* ------------------------------------------------------------------ */

export function encodeInitBridgeData({
  mainnetMint,
  maxReleaseLamports,
  maxReturnLamports,
} = {}) {
  const buffer = Buffer.alloc(BRIDGE_INIT_DATA_SIZE);
  buffer[0] = BRIDGE_IX.INIT_BRIDGE;
  writePubkey(buffer, 1, mainnetMint, "mainnetMint");
  buffer.writeBigUInt64LE(
    toU64(maxReleaseLamports, "maxReleaseLamports"),
    33,
  );
  buffer.writeBigUInt64LE(toU64(maxReturnLamports, "maxReturnLamports"), 41);
  return buffer;
}

export function encodeReleaseToEdgenetData({
  depositId,
  amountLamports,
} = {}) {
  const buffer = Buffer.alloc(BRIDGE_RELEASE_DATA_SIZE);
  buffer[0] = BRIDGE_IX.RELEASE_TO_EDGENET;
  normalizeDepositId(depositId).copy(buffer, 1);
  buffer.writeBigUInt64LE(toU64(amountLamports, "amountLamports"), 33);
  return buffer;
}

export function encodeReturnToMainnetData({
  amountLamports,
  mainnetRecipient,
} = {}) {
  const buffer = Buffer.alloc(BRIDGE_RETURN_DATA_SIZE);
  buffer[0] = BRIDGE_IX.RETURN_TO_MAINNET;
  buffer.writeBigUInt64LE(toU64(amountLamports, "amountLamports"), 1);
  writePubkey(buffer, 9, mainnetRecipient, "mainnetRecipient");
  return buffer;
}

export function encodeUpdateConfigData({
  paused,
  maxReleaseLamports,
  maxReturnLamports,
  mainnetMint,
} = {}) {
  const buffer = Buffer.alloc(BRIDGE_UPDATE_CONFIG_DATA_SIZE);
  buffer[0] = BRIDGE_IX.UPDATE_CONFIG;
  buffer[1] = toBoolByte(paused, "paused");
  buffer.writeBigUInt64LE(
    toU64(maxReleaseLamports, "maxReleaseLamports"),
    2,
  );
  buffer.writeBigUInt64LE(toU64(maxReturnLamports, "maxReturnLamports"), 10);
  writePubkey(buffer, 18, mainnetMint, "mainnetMint");
  return buffer;
}

export function buildInitBridgeInstruction({
  programId,
  authority,
  cosigner,
  mainnetMint,
  maxReleaseLamports,
  maxReturnLamports,
  configPda = deriveBridgeConfigPda(programId),
  vaultPda = deriveBridgeVaultPda(programId),
  systemProgram = SystemProgram.programId,
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(authority, "authority"), isSigner: true, isWritable: true },
      { pubkey: toPubkey(cosigner, "cosigner"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(vaultPda, "vaultPda"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: encodeInitBridgeData({
      mainnetMint,
      maxReleaseLamports,
      maxReturnLamports,
    }),
  });
}

export function buildReleaseToEdgenetInstruction({
  programId,
  authority,
  cosigner,
  recipient,
  depositId,
  amountLamports,
  configPda = deriveBridgeConfigPda(programId),
  vaultPda = deriveBridgeVaultPda(programId),
  processedDepositPda = deriveProcessedDepositPda(programId, depositId),
  systemProgram = SystemProgram.programId,
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(authority, "authority"), isSigner: true, isWritable: true },
      { pubkey: toPubkey(cosigner, "cosigner"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(vaultPda, "vaultPda"), isSigner: false, isWritable: true },
      {
        pubkey: toPubkey(processedDepositPda, "processedDepositPda"),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: toPubkey(recipient, "recipient"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: encodeReleaseToEdgenetData({ depositId, amountLamports }),
  });
}

export function buildReturnToMainnetInstruction({
  programId,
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

export function encodeBridgeRotateAuthorityData({
  newAuthority,
  newCosigner,
} = {}) {
  const buffer = Buffer.alloc(BRIDGE_ROTATE_AUTHORITY_DATA_SIZE);
  buffer[0] = BRIDGE_TAG_ROTATE_AUTHORITY;
  writePubkey(buffer, 1, newAuthority, "newAuthority");
  writePubkey(buffer, 33, newCosigner, "newCosigner");
  return buffer;
}

export function buildUpdateConfigInstruction({
  programId,
  authority,
  cosigner,
  paused,
  maxReleaseLamports,
  maxReturnLamports,
  mainnetMint,
  configPda = deriveBridgeConfigPda(programId),
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(authority, "authority"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(cosigner, "cosigner"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
    ],
    data: encodeUpdateConfigData({
      paused,
      maxReleaseLamports,
      maxReturnLamports,
      mainnetMint,
    }),
  });
}

export function buildBridgeRotateAuthorityInstruction({
  programId,
  authority,
  cosigner,
  newAuthority,
  newCosigner,
  configPda = deriveBridgeConfigPda(programId),
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(authority, "authority"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(cosigner, "cosigner"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
    ],
    data: encodeBridgeRotateAuthorityData({ newAuthority, newCosigner }),
  });
}

export function decodeBridgeInstructionData(data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  if (!buffer.length) throw invalid("bridge instruction data is empty");
  const tag = buffer[0];
  if (tag === BRIDGE_IX.INIT_BRIDGE) {
    if (buffer.length !== BRIDGE_INIT_DATA_SIZE) {
      throw invalid(`InitBridge data must be ${BRIDGE_INIT_DATA_SIZE} bytes`);
    }
    return {
      tag,
      tagName: "InitBridge",
      mainnetMint: readPubkey(buffer, 1).toBase58(),
      maxReleaseLamports: buffer.readBigUInt64LE(33),
      maxReturnLamports: buffer.readBigUInt64LE(41),
    };
  }
  if (tag === BRIDGE_IX.RELEASE_TO_EDGENET) {
    if (buffer.length !== BRIDGE_RELEASE_DATA_SIZE) {
      throw invalid(
        `ReleaseToEdgenet data must be ${BRIDGE_RELEASE_DATA_SIZE} bytes`,
      );
    }
    return {
      tag,
      tagName: "ReleaseToEdgenet",
      depositId: Buffer.from(buffer.subarray(1, 33)),
      amountLamports: buffer.readBigUInt64LE(33),
    };
  }
  if (tag === BRIDGE_IX.RETURN_TO_MAINNET) {
    if (buffer.length !== BRIDGE_RETURN_DATA_SIZE) {
      throw invalid(
        `ReturnToMainnet data must be ${BRIDGE_RETURN_DATA_SIZE} bytes`,
      );
    }
    return {
      tag,
      tagName: "ReturnToMainnet",
      amountLamports: buffer.readBigUInt64LE(1),
      mainnetRecipient: readPubkey(buffer, 9).toBase58(),
    };
  }
  if (tag === BRIDGE_IX.UPDATE_CONFIG) {
    if (buffer.length !== BRIDGE_UPDATE_CONFIG_DATA_SIZE) {
      throw invalid(
        `UpdateConfig data must be ${BRIDGE_UPDATE_CONFIG_DATA_SIZE} bytes`,
      );
    }
    return {
      tag,
      tagName: "UpdateConfig",
      paused: buffer[1],
      maxReleaseLamports: buffer.readBigUInt64LE(2),
      maxReturnLamports: buffer.readBigUInt64LE(10),
      mainnetMint: readPubkey(buffer, 18).toBase58(),
    };
  }
  if (tag === BRIDGE_TAG_ROTATE_AUTHORITY) {
    if (buffer.length !== BRIDGE_ROTATE_AUTHORITY_DATA_SIZE) {
      throw invalid(
        `RotateAuthority data must be ${BRIDGE_ROTATE_AUTHORITY_DATA_SIZE} bytes`,
      );
    }
    return {
      tag,
      tagName: "RotateAuthority",
      newAuthority: readPubkey(buffer, 1).toBase58(),
      newCosigner: readPubkey(buffer, 33).toBase58(),
    };
  }
  throw invalid(`unknown bridge instruction tag ${tag}`);
}

/* ------------------------------------------------------------------ */
/* edge-amm: constants, layouts, PDAs                                  */
/* ------------------------------------------------------------------ */

export const MARKET_CONFIG_SIZE = 146;
export const POOL_SIZE = 396;
export const MARKET_CONFIG_DISCRIMINATOR = Buffer.from("EDGAMM01", "ascii");
export const POOL_DISCRIMINATOR = Buffer.from("EDGPOL01", "ascii");

export const AMM_CONFIG_SEED = Buffer.from("amm-config", "utf8");
export const BURN_SINK_SEED = Buffer.from("amm-burn-sink", "utf8");
export const TREASURY_SEED = Buffer.from("amm-treasury", "utf8");
export const POOL_SEED = Buffer.from("pool", "utf8");
export const EDGE_VAULT_SEED = Buffer.from("edge-vault", "utf8");
export const TOKEN_VAULT_SEED = Buffer.from("token-vault", "utf8");

export const AMM_TAG_ROTATE_AUTHORITY = 6;

export const AMM_IX = Object.freeze({
  INIT_MARKET_CONFIG: 0,
  CREATE_MARKET: 1,
  BUY: 2,
  SELL: 3,
  WITHDRAW_TREASURY: 4,
  UPDATE_MARKET_CONFIG: 5,
  ROTATE_AUTHORITY: AMM_TAG_ROTATE_AUTHORITY,
});

export const AMM_INIT_CONFIG_DATA_SIZE = 29;
export const AMM_UPDATE_CONFIG_DATA_SIZE = 30;
export const AMM_BUY_DATA_SIZE = 17;
export const AMM_SELL_DATA_SIZE = 17;
export const AMM_WITHDRAW_TREASURY_DATA_SIZE = 9;
export const AMM_ROTATE_AUTHORITY_DATA_SIZE = 33;

export const AMM_DEFAULTS = Object.freeze({
  launchFeeLamports: 1_000_000_000_000n,
  tradeFeeBps: 100,
  burnShareBps: 8000,
  graduationEdgeLamports: 500_000_000_000_000n,
  virtualEdgeLamports: 150_000_000_000_000n,
  totalSupplyRaw: 1_000_000_000_000_000n,
  initialVirtualTokenReserves: 1_073_000_000_000_000n,
  initialRealTokenReserves: 1_000_000_000_000_000n,
});

export const POOL_MAX_NAME_BYTES = 32;
export const POOL_MAX_SYMBOL_BYTES = 10;
export const POOL_MAX_URI_BYTES = 128;

export function deriveMarketConfigPda(programId) {
  return PublicKey.findProgramAddressSync(
    [AMM_CONFIG_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveBurnSinkPda(programId) {
  return PublicKey.findProgramAddressSync(
    [BURN_SINK_SEED],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveTreasuryPda(programId) {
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

export function encodeMarketConfig(config = {}) {
  const buffer = Buffer.alloc(MARKET_CONFIG_SIZE);
  MARKET_CONFIG_DISCRIMINATOR.copy(buffer, 0);
  writePubkey(buffer, 8, config.authority ?? SystemProgram.programId, "authority");
  buffer.writeBigUInt64LE(
    toU64(config.launchFeeLamports ?? 0n, "launchFeeLamports"),
    40,
  );
  buffer.writeUInt16LE(toU16(config.tradeFeeBps ?? 0, "tradeFeeBps"), 48);
  buffer.writeUInt16LE(toU16(config.burnShareBps ?? 0, "burnShareBps"), 50);
  buffer.writeBigUInt64LE(
    toU64(config.graduationEdgeLamports ?? 0n, "graduationEdgeLamports"),
    52,
  );
  buffer.writeBigUInt64LE(
    toU64(config.virtualEdgeLamports ?? 0n, "virtualEdgeLamports"),
    60,
  );
  buffer.writeBigUInt64LE(
    toU64(config.totalMarkets ?? 0n, "totalMarkets"),
    68,
  );
  buffer.writeBigUInt64LE(
    toU64(config.totalVolumeEdge ?? 0n, "totalVolumeEdge"),
    76,
  );
  buffer.writeBigUInt64LE(
    toU64(config.totalFeesCollected ?? 0n, "totalFeesCollected"),
    84,
  );
  buffer.writeBigUInt64LE(
    toU64(config.totalFeesBurned ?? 0n, "totalFeesBurned"),
    92,
  );
  let reserved = Buffer.alloc(32);
  if (Buffer.isBuffer(config.reserved) || config.reserved instanceof Uint8Array) {
    const raw = Buffer.from(config.reserved);
    if (raw.length !== 32) throw invalid("reserved must be 32 bytes");
    reserved = raw;
  } else if (typeof config.reserved === "string" && config.reserved) {
    const raw = Buffer.from(config.reserved, "hex");
    if (raw.length !== 32) throw invalid("reserved must be 32 bytes hex");
    reserved = raw;
  }
  reserved.copy(buffer, 100);
  buffer.writeBigUInt64LE(
    toU64(config.totalTrades ?? 0n, "totalTrades"),
    132,
  );
  buffer[140] = toU8(config.paused ?? 0, "paused");
  buffer[141] = toU8(config.configBump ?? 0, "configBump");
  buffer[142] = toU8(config.burnBump ?? 0, "burnBump");
  buffer[143] = toU8(config.treasuryBump ?? 0, "treasuryBump");
  buffer.writeUInt16LE(toU16(config.pad ?? 0, "pad"), 144);
  return buffer;
}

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

export function encodePool(pool = {}) {
  const buffer = Buffer.alloc(POOL_SIZE);
  POOL_DISCRIMINATOR.copy(buffer, 0);
  writePubkey(buffer, 8, pool.mint ?? SystemProgram.programId, "mint");
  writePubkey(buffer, 40, pool.creator ?? SystemProgram.programId, "creator");
  writePubkey(
    buffer,
    72,
    pool.tokenVault ?? SystemProgram.programId,
    "tokenVault",
  );
  writePubkey(
    buffer,
    104,
    pool.edgeVault ?? SystemProgram.programId,
    "edgeVault",
  );
  buffer.writeBigUInt64LE(
    toU64(pool.virtualEdgeReserves ?? 0n, "virtualEdgeReserves"),
    136,
  );
  buffer.writeBigUInt64LE(
    toU64(pool.virtualTokenReserves ?? 0n, "virtualTokenReserves"),
    144,
  );
  buffer.writeBigUInt64LE(
    toU64(pool.realEdgeReserves ?? 0n, "realEdgeReserves"),
    152,
  );
  buffer.writeBigUInt64LE(
    toU64(pool.realTokenReserves ?? 0n, "realTokenReserves"),
    160,
  );
  buffer.writeBigUInt64LE(
    toU64(pool.totalSupply ?? 0n, "totalSupply"),
    168,
  );
  buffer.writeBigUInt64LE(
    toU64(pool.createdSlot ?? 0n, "createdSlot"),
    176,
  );
  buffer.writeBigUInt64LE(
    toU64(pool.graduatedSlot ?? 0n, "graduatedSlot"),
    184,
  );
  buffer.writeBigUInt64LE(toU64(pool.volumeEdge ?? 0n, "volumeEdge"), 192);
  buffer.writeBigUInt64LE(toU64(pool.tradeCount ?? 0n, "tradeCount"), 200);
  buffer[208] = toU8(pool.graduated ?? 0, "graduated");
  buffer[209] = toU8(pool.decimals ?? 6, "decimals");
  buffer[210] = toU8(pool.poolBump ?? 0, "poolBump");
  buffer[211] = toU8(pool.edgeVaultBump ?? 0, "edgeVaultBump");
  buffer[212] = toU8(pool.tokenVaultBump ?? 0, "tokenVaultBump");

  const name = fixedBytes(pool.name ?? "", POOL_MAX_NAME_BYTES, "name");
  buffer[213] = name.length;
  name.copy(buffer, 214);

  const symbol = fixedBytes(
    pool.symbol ?? "",
    POOL_MAX_SYMBOL_BYTES,
    "symbol",
  );
  buffer[246] = symbol.length;
  symbol.copy(buffer, 247);

  const uri = fixedBytes(pool.uri ?? "", POOL_MAX_URI_BYTES, "uri");
  buffer[257] = uri.length;
  uri.copy(buffer, 258);

  const pad = Buffer.alloc(10);
  if (Buffer.isBuffer(pool.pad) || pool.pad instanceof Uint8Array) {
    const raw = Buffer.from(pool.pad);
    if (raw.length !== 10) throw invalid("pad must be 10 bytes");
    raw.copy(pad, 0);
  }
  pad.copy(buffer, 386);
  return buffer;
}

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
    name: readFixedString(
      buffer,
      214,
      buffer[213],
      POOL_MAX_NAME_BYTES,
      "name",
    ),
    symbolLen: buffer[246],
    symbol: readFixedString(
      buffer,
      247,
      buffer[246],
      POOL_MAX_SYMBOL_BYTES,
      "symbol",
    ),
    uriLen: buffer[257],
    uri: readFixedString(
      buffer,
      258,
      buffer[257],
      POOL_MAX_URI_BYTES,
      "uri",
    ),
    creatorFeeBps: buffer.readUInt16LE(386),
    feeSharingActive: buffer[388] !== 0,
    block0ExtraBurnBps: buffer.readUInt16LE(389),
    block0WindowSlots: buffer[391],
    holderRewardsActive: buffer[392] !== 0,
    feeAuthorityLocked: buffer[393] !== 0,
  };
}

/* ------------------------------------------------------------------ */
/* edge-amm: instructions                                              */
/* ------------------------------------------------------------------ */

export function encodeInitMarketConfigData({
  launchFeeLamports,
  tradeFeeBps,
  burnShareBps,
  graduationEdgeLamports,
  virtualEdgeLamports,
} = {}) {
  const buffer = Buffer.alloc(AMM_INIT_CONFIG_DATA_SIZE);
  buffer[0] = AMM_IX.INIT_MARKET_CONFIG;
  buffer.writeBigUInt64LE(toU64(launchFeeLamports, "launchFeeLamports"), 1);
  buffer.writeUInt16LE(toU16(tradeFeeBps, "tradeFeeBps"), 9);
  buffer.writeUInt16LE(toU16(burnShareBps, "burnShareBps"), 11);
  buffer.writeBigUInt64LE(
    toU64(graduationEdgeLamports, "graduationEdgeLamports"),
    13,
  );
  buffer.writeBigUInt64LE(
    toU64(virtualEdgeLamports, "virtualEdgeLamports"),
    21,
  );
  return buffer;
}

export function encodeCreateMarketData({
  name,
  symbol,
  uri = "",
  initialBuyEdgeLamports = 0n,
  minTokensOut = 0n,
} = {}) {
  const nameBytes = fixedBytes(name ?? "", POOL_MAX_NAME_BYTES, "name");
  const symbolBytes = fixedBytes(
    symbol ?? "",
    POOL_MAX_SYMBOL_BYTES,
    "symbol",
  );
  const uriBytes = fixedBytes(uri ?? "", POOL_MAX_URI_BYTES, "uri");
  return Buffer.concat([
    Buffer.from([AMM_IX.CREATE_MARKET, nameBytes.length]),
    nameBytes,
    Buffer.from([symbolBytes.length]),
    symbolBytes,
    Buffer.from([uriBytes.length]),
    uriBytes,
    u64le(initialBuyEdgeLamports, "initialBuyEdgeLamports"),
    u64le(minTokensOut, "minTokensOut"),
  ]);
}

export function encodeBuyData({ edgeInLamports, minTokensOut } = {}) {
  const buffer = Buffer.alloc(AMM_BUY_DATA_SIZE);
  buffer[0] = AMM_IX.BUY;
  buffer.writeBigUInt64LE(toU64(edgeInLamports, "edgeInLamports"), 1);
  buffer.writeBigUInt64LE(toU64(minTokensOut, "minTokensOut"), 9);
  return buffer;
}

export function encodeSellData({ tokensIn, minEdgeOutLamports } = {}) {
  const buffer = Buffer.alloc(AMM_SELL_DATA_SIZE);
  buffer[0] = AMM_IX.SELL;
  buffer.writeBigUInt64LE(toU64(tokensIn, "tokensIn"), 1);
  buffer.writeBigUInt64LE(
    toU64(minEdgeOutLamports, "minEdgeOutLamports"),
    9,
  );
  return buffer;
}

export function encodeWithdrawTreasuryData({ amountLamports } = {}) {
  const buffer = Buffer.alloc(AMM_WITHDRAW_TREASURY_DATA_SIZE);
  buffer[0] = AMM_IX.WITHDRAW_TREASURY;
  buffer.writeBigUInt64LE(toU64(amountLamports, "amountLamports"), 1);
  return buffer;
}

export function encodeAmmRotateAuthorityData({ newAuthority } = {}) {
  const buffer = Buffer.alloc(AMM_ROTATE_AUTHORITY_DATA_SIZE);
  buffer[0] = AMM_TAG_ROTATE_AUTHORITY;
  writePubkey(buffer, 1, newAuthority, "newAuthority");
  return buffer;
}

export function buildInitMarketConfigInstruction({
  programId,
  authority,
  launchFeeLamports,
  tradeFeeBps,
  burnShareBps,
  graduationEdgeLamports,
  virtualEdgeLamports,
  configPda = deriveMarketConfigPda(programId),
  burnSinkPda = deriveBurnSinkPda(programId),
  treasuryPda = deriveTreasuryPda(programId),
  systemProgram = SystemProgram.programId,
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(authority, "authority"), isSigner: true, isWritable: true },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(burnSinkPda, "burnSinkPda"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(treasuryPda, "treasuryPda"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: encodeInitMarketConfigData({
      launchFeeLamports,
      tradeFeeBps,
      burnShareBps,
      graduationEdgeLamports,
      virtualEdgeLamports,
    }),
  });
}

export function buildCreateMarketInstruction({
  programId,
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
  programId,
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
  programId,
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

export function buildWithdrawTreasuryInstruction({
  programId,
  authority,
  amountLamports,
  configPda = deriveMarketConfigPda(programId),
  treasuryPda = deriveTreasuryPda(programId),
  recipient,
  systemProgram = SystemProgram.programId,
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(authority, "authority"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: false },
      { pubkey: toPubkey(treasuryPda, "treasuryPda"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(recipient, "recipient"), isSigner: false, isWritable: true },
      { pubkey: toPubkey(systemProgram, "systemProgram"), isSigner: false, isWritable: false },
    ],
    data: encodeWithdrawTreasuryData({ amountLamports }),
  });
}

export function buildAmmRotateAuthorityInstruction({
  programId,
  authority,
  newAuthority,
  configPda = deriveMarketConfigPda(programId),
} = {}) {
  return new TransactionInstruction({
    programId: toPubkey(programId, "programId"),
    keys: [
      { pubkey: toPubkey(authority, "authority"), isSigner: true, isWritable: false },
      { pubkey: toPubkey(configPda, "configPda"), isSigner: false, isWritable: true },
    ],
    data: encodeAmmRotateAuthorityData({ newAuthority }),
  });
}

export function decodeAmmInstructionData(data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  if (!buffer.length) throw invalid("amm instruction data is empty");
  const tag = buffer[0];
  if (tag === AMM_IX.INIT_MARKET_CONFIG) {
    if (buffer.length !== AMM_INIT_CONFIG_DATA_SIZE) {
      throw invalid(
        `InitMarketConfig data must be ${AMM_INIT_CONFIG_DATA_SIZE} bytes`,
      );
    }
    return {
      tag,
      tagName: "InitMarketConfig",
      launchFeeLamports: buffer.readBigUInt64LE(1),
      tradeFeeBps: buffer.readUInt16LE(9),
      burnShareBps: buffer.readUInt16LE(11),
      graduationEdgeLamports: buffer.readBigUInt64LE(13),
      virtualEdgeLamports: buffer.readBigUInt64LE(21),
    };
  }
  if (tag === AMM_IX.CREATE_MARKET) {
    let offset = 1;
    const readLenString = (maxLen, field) => {
      if (offset >= buffer.length) throw invalid(`${field} length is missing`);
      const len = buffer[offset];
      offset += 1;
      if (len > maxLen) throw invalid(`${field} exceeds ${maxLen} bytes`);
      if (offset + len > buffer.length) throw invalid(`${field} is truncated`);
      const value = buffer.subarray(offset, offset + len).toString("utf8");
      offset += len;
      return value;
    };
    const name = readLenString(POOL_MAX_NAME_BYTES, "name");
    const symbol = readLenString(POOL_MAX_SYMBOL_BYTES, "symbol");
    const uri = readLenString(POOL_MAX_URI_BYTES, "uri");
    if (offset + 16 !== buffer.length) {
      throw invalid("CreateMarket data has an unexpected length");
    }
    const initialBuyEdgeLamports = buffer.readBigUInt64LE(offset);
    const minTokensOut = buffer.readBigUInt64LE(offset + 8);
    return {
      tag,
      tagName: "CreateMarket",
      name,
      symbol,
      uri,
      initialBuyEdgeLamports,
      minTokensOut,
    };
  }
  if (tag === AMM_IX.BUY) {
    if (buffer.length !== AMM_BUY_DATA_SIZE) {
      throw invalid(`Buy data must be ${AMM_BUY_DATA_SIZE} bytes`);
    }
    return {
      tag,
      tagName: "Buy",
      edgeInLamports: buffer.readBigUInt64LE(1),
      minTokensOut: buffer.readBigUInt64LE(9),
    };
  }
  if (tag === AMM_IX.SELL) {
    if (buffer.length !== AMM_SELL_DATA_SIZE) {
      throw invalid(`Sell data must be ${AMM_SELL_DATA_SIZE} bytes`);
    }
    return {
      tag,
      tagName: "Sell",
      tokensIn: buffer.readBigUInt64LE(1),
      minEdgeOutLamports: buffer.readBigUInt64LE(9),
    };
  }
  if (tag === AMM_IX.WITHDRAW_TREASURY) {
    if (buffer.length !== AMM_WITHDRAW_TREASURY_DATA_SIZE) {
      throw invalid(
        `WithdrawTreasury data must be ${AMM_WITHDRAW_TREASURY_DATA_SIZE} bytes`,
      );
    }
    return {
      tag,
      tagName: "WithdrawTreasury",
      amountLamports: buffer.readBigUInt64LE(1),
    };
  }
  if (tag === AMM_IX.UPDATE_MARKET_CONFIG) {
    if (buffer.length !== AMM_UPDATE_CONFIG_DATA_SIZE) {
      throw invalid(
        `UpdateMarketConfig data must be ${AMM_UPDATE_CONFIG_DATA_SIZE} bytes`,
      );
    }
    const paused = buffer[29];
    if (paused > 1) {
      throw invalid("UpdateMarketConfig paused must be 0 or 1");
    }
    return {
      tag,
      tagName: "UpdateMarketConfig",
      launchFeeLamports: buffer.readBigUInt64LE(1),
      tradeFeeBps: buffer.readUInt16LE(9),
      burnShareBps: buffer.readUInt16LE(11),
      graduationEdgeLamports: buffer.readBigUInt64LE(13),
      virtualEdgeLamports: buffer.readBigUInt64LE(21),
      paused,
    };
  }
  if (tag === AMM_TAG_ROTATE_AUTHORITY) {
    if (buffer.length !== AMM_ROTATE_AUTHORITY_DATA_SIZE) {
      throw invalid(
        `RotateAuthority data must be ${AMM_ROTATE_AUTHORITY_DATA_SIZE} bytes`,
      );
    }
    return {
      tag,
      tagName: "RotateAuthority",
      newAuthority: readPubkey(buffer, 1).toBase58(),
    };
  }
  throw invalid(`unknown amm instruction tag ${tag}`);
}

/* ------------------------------------------------------------------ */
/* edge-amm: constant-product quote math (u128 parity)                 */
/* ------------------------------------------------------------------ */

function asBigInt(value, field) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw invalid(`${field} must be a non-negative integer`);
}

function asBps(value, field) {
  return BigInt(toU16(value, field));
}

export function poolActiveReserves(pool = {}) {
  const graduated = Boolean(pool.graduated);
  const virtualEdgeReserves = asBigInt(
    pool.virtualEdgeReserves,
    "virtualEdgeReserves",
  );
  const virtualTokenReserves = asBigInt(
    pool.virtualTokenReserves,
    "virtualTokenReserves",
  );
  const realEdgeReserves = asBigInt(pool.realEdgeReserves, "realEdgeReserves");
  const realTokenReserves = asBigInt(
    pool.realTokenReserves,
    "realTokenReserves",
  );
  return {
    graduated,
    edgeReserves: graduated ? realEdgeReserves : virtualEdgeReserves,
    tokenReserves: graduated ? realTokenReserves : virtualTokenReserves,
    virtualEdgeReserves,
    virtualTokenReserves,
    realEdgeReserves,
    realTokenReserves,
  };
}

/**
 * Buy quote using the exact integer formula from CONTRACT.md:
 *   fee = edgeIn * tradeFeeBps / 10_000
 *   burnFee = fee * burnShareBps / 10_000
 *   netEdge = edgeIn - fee
 *   tokensOut = netEdge * tRes / (eRes + netEdge)
 */
export function computeBuyQuote({
  edgeInLamports,
  tradeFeeBps = 100,
  burnShareBps = 8000,
  graduated = false,
  virtualEdgeReserves,
  virtualTokenReserves,
  realEdgeReserves,
  realTokenReserves,
  minTokensOut = 0n,
  graduationEdgeLamports = null,
} = {}) {
  const edgeIn = asBigInt(edgeInLamports, "edgeInLamports");
  if (edgeIn <= 0n) throw invalid("edgeInLamports must be positive");
  const feeBps = asBps(tradeFeeBps, "tradeFeeBps");
  const burnBps = asBps(burnShareBps, "burnShareBps");
  const minOut = asBigInt(minTokensOut, "minTokensOut");
  const { edgeReserves, tokenReserves, realTokenReserves: realTokens } =
    poolActiveReserves({
      graduated,
      virtualEdgeReserves,
      virtualTokenReserves,
      realEdgeReserves,
      realTokenReserves,
    });
  if (edgeReserves === 0n || tokenReserves === 0n) {
    throw invalid("pool has no active liquidity");
  }
  if (realTokens <= 1n) {
    throw invalid("pool real token reserves are exhausted");
  }

  const fee = (edgeIn * feeBps) / 10_000n;
  const burnFee = (fee * burnBps) / 10_000n;
  const treasuryFee = fee - burnFee;
  const netEdge = edgeIn - fee;
  const tokensOut = (netEdge * tokenReserves) / (edgeReserves + netEdge);
  if (tokensOut <= 0n) throw invalid("tokens_out must be positive");
  if (tokensOut < minOut) {
    throw invalid(
      `slippage: tokens_out ${tokensOut} is below min_tokens_out ${minOut}`,
    );
  }
  if (tokensOut > realTokens - 1n) {
    throw invalid("tokens_out would empty the pool real token reserves");
  }

  const newRealEdgeReserves = asBigInt(
    realEdgeReserves,
    "realEdgeReserves",
  ) + netEdge;
  const newVirtualEdgeReserves =
    asBigInt(virtualEdgeReserves, "virtualEdgeReserves") + netEdge;
  const newRealTokenReserves =
    asBigInt(realTokenReserves, "realTokenReserves") - tokensOut;
  const newVirtualTokenReserves =
    asBigInt(virtualTokenReserves, "virtualTokenReserves") - tokensOut;

  const graduationEdge =
    graduationEdgeLamports === null || graduationEdgeLamports === undefined
      ? null
      : asBigInt(graduationEdgeLamports, "graduationEdgeLamports");
  const graduatedNow =
    !graduated &&
    graduationEdge !== null &&
    newRealEdgeReserves >= graduationEdge;

  return {
    edgeIn,
    fee,
    burnFee,
    treasuryFee,
    netEdge,
    tokensOut,
    minTokensOut: minOut,
    activeEdgeReserves: edgeReserves,
    activeTokenReserves: tokenReserves,
    newRealEdgeReserves,
    newVirtualEdgeReserves,
    newRealTokenReserves,
    newVirtualTokenReserves,
    graduatedNow,
    graduated: Boolean(graduated) || graduatedNow,
  };
}

/**
 * Sell quote:
 *   grossEdgeOut = tokensIn * eRes / (tRes + tokensIn)
 *   fee = grossEdgeOut * tradeFeeBps / 10_000
 *   burnFee = fee * burnShareBps / 10_000
 *   netEdgeOut = grossEdgeOut - fee
 */
export function computeSellQuote({
  tokensIn,
  tradeFeeBps = 100,
  burnShareBps = 8000,
  graduated = false,
  virtualEdgeReserves,
  virtualTokenReserves,
  realEdgeReserves,
  realTokenReserves,
  minEdgeOutLamports = 0n,
} = {}) {
  const tokens = asBigInt(tokensIn, "tokensIn");
  if (tokens <= 0n) throw invalid("tokensIn must be positive");
  const feeBps = asBps(tradeFeeBps, "tradeFeeBps");
  const burnBps = asBps(burnShareBps, "burnShareBps");
  const minOut = asBigInt(minEdgeOutLamports, "minEdgeOutLamports");
  const {
    edgeReserves,
    tokenReserves,
    realEdgeReserves: realEdge,
  } = poolActiveReserves({
    graduated,
    virtualEdgeReserves,
    virtualTokenReserves,
    realEdgeReserves,
    realTokenReserves,
  });
  if (edgeReserves === 0n || tokenReserves === 0n) {
    throw invalid("pool has no active liquidity");
  }

  const grossEdgeOut = (tokens * edgeReserves) / (tokenReserves + tokens);
  if (grossEdgeOut <= 0n) throw invalid("gross_edge_out must be positive");
  if (grossEdgeOut > realEdge) {
    throw invalid("sell exceeds the pool real $PQSOL reserves");
  }
  const fee = (grossEdgeOut * feeBps) / 10_000n;
  const burnFee = (fee * burnBps) / 10_000n;
  const treasuryFee = fee - burnFee;
  const netEdgeOut = grossEdgeOut - fee;
  if (netEdgeOut <= 0n) throw invalid("net_edge_out must be positive");
  if (netEdgeOut < minOut) {
    throw invalid(
      `slippage: net_edge_out ${netEdgeOut} is below min_edge_out_lamports ${minOut}`,
    );
  }

  const newRealEdgeReserves = realEdge - grossEdgeOut;
  const newVirtualEdgeReserves =
    asBigInt(virtualEdgeReserves, "virtualEdgeReserves") - grossEdgeOut;
  const newRealTokenReserves =
    asBigInt(realTokenReserves, "realTokenReserves") + tokens;
  const newVirtualTokenReserves =
    asBigInt(virtualTokenReserves, "virtualTokenReserves") + tokens;

  return {
    tokensIn: tokens,
    grossEdgeOut,
    fee,
    burnFee,
    treasuryFee,
    netEdgeOut,
    minEdgeOutLamports: minOut,
    activeEdgeReserves: edgeReserves,
    activeTokenReserves: tokenReserves,
    newRealEdgeReserves,
    newVirtualEdgeReserves,
    newRealTokenReserves,
    newVirtualTokenReserves,
  };
}

/* ------------------------------------------------------------------ */
/* edge-amm: UI/indexer quote helpers                                  */
/* ------------------------------------------------------------------ */

/** Price in whole $PQSOL per whole token (native 9 decimals, token 6 decimals). */
export function poolPriceEdge(pool = {}) {
  const { edgeReserves, tokenReserves } = poolActiveReserves(pool);
  if (tokenReserves === 0n) return 0;
  const SCALE = 10n ** 18n;
  const scaled = (edgeReserves * SCALE) / (tokenReserves * 1000n);
  return Number(scaled) / Number(SCALE);
}

/** Market cap in whole $PQSOL at the current active reserves price. */
export function poolMarketCapEdge(pool = {}) {
  const { edgeReserves, tokenReserves } = poolActiveReserves(pool);
  const totalSupply =
    pool.totalSupply === undefined
      ? AMM_DEFAULTS.totalSupplyRaw
      : asBigInt(pool.totalSupply, "totalSupply");
  if (tokenReserves === 0n) return 0;
  const SCALE = 10n ** 18n;
  const scaled =
    (edgeReserves * totalSupply * SCALE) / (tokenReserves * 1_000_000_000n);
  return Number(scaled) / Number(SCALE);
}

export function graduationProgressPct(pool = {}, graduationEdgeLamports = null) {
  if (pool.graduated) return 100;
  const graduation =
    graduationEdgeLamports === null || graduationEdgeLamports === undefined
      ? AMM_DEFAULTS.graduationEdgeLamports
      : asBigInt(graduationEdgeLamports, "graduationEdgeLamports");
  if (graduation <= 0n) return 0;
  const realEdge = asBigInt(pool.realEdgeReserves ?? 0n, "realEdgeReserves");
  if (realEdge >= graduation) return 100;
  const bps = (realEdge * 10_000n) / graduation;
  return Number(bps) / 100;
}

/* ------------------------------------------------------------------ */
/* program logs                                                        */
/* ------------------------------------------------------------------ */

const PUBKEY_RE = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const LOG_PREFIX = /^Program log:\s*/;

function stripLogPrefix(line) {
  return String(line ?? "").replace(LOG_PREFIX, "").trim();
}

export function formatReleaseLog(recipient, amountLamports) {
  const amount = toU64(amountLamports, "amountLamports");
  return `EDGE_RELEASE:${pubkeyString(recipient, "recipient")}:${amount}:${amount / LAMPORTS_PER_SPL_RAW}`;
}

export function parseReleaseLog(line) {
  const match = new RegExp(
    `^EDGE_RELEASE:(${PUBKEY_RE}):(\\d+):(\\d+)$`,
  ).exec(stripLogPrefix(line));
  if (!match) return null;
  return {
    recipient: match[1],
    amountLamports: BigInt(match[2]),
    splRaw: BigInt(match[3]),
  };
}

export function formatReturnLog(user, mainnetRecipient, amountLamports) {
  const amount = toU64(amountLamports, "amountLamports");
  return `EDGE_RETURN:${pubkeyString(user, "user")}:${pubkeyString(
    mainnetRecipient,
    "mainnetRecipient",
  )}:${amount}:${amount / LAMPORTS_PER_SPL_RAW}`;
}

export function parseReturnLog(line) {
  const match = new RegExp(
    `^EDGE_RETURN:(${PUBKEY_RE}):(${PUBKEY_RE}):(\\d+):(\\d+)$`,
  ).exec(stripLogPrefix(line));
  if (!match) return null;
  return {
    user: match[1],
    mainnetRecipient: match[2],
    amountLamports: BigInt(match[3]),
    splRaw: BigInt(match[4]),
  };
}

export function formatTradeLog({
  side,
  mint,
  trader,
  edgeAmount,
  tokenAmount,
  fee,
}) {
  if (side !== "buy" && side !== "sell") throw invalid("side must be buy or sell");
  return `EDGE_TRADE:${side}:${pubkeyString(mint, "mint")}:${pubkeyString(
    trader,
    "trader",
  )}:${toU64(edgeAmount, "edgeAmount")}:${toU64(
    tokenAmount,
    "tokenAmount",
  )}:${toU64(fee, "fee")}`;
}

export function parseTradeLog(line) {
  const clean = stripLogPrefix(line);
  const curveMatch = new RegExp(
    `^EDGE_TRADE:(buy|sell):(${PUBKEY_RE}):(${PUBKEY_RE}):(\\d+):(\\d+):(\\d+)$`,
  ).exec(clean);
  if (curveMatch) {
    return {
      side: curveMatch[1],
      mint: curveMatch[2],
      trader: curveMatch[3],
      edgeAmount: BigInt(curveMatch[4]),
      tokenAmount: BigInt(curveMatch[5]),
      fee: BigInt(curveMatch[6]),
    };
  }
  const ammMatch = new RegExp(
    `^PQ_AMM_SWAP:(buy|sell):(${PUBKEY_RE}):(${PUBKEY_RE}):(${PUBKEY_RE}):(\\d+):(\\d+):(\\d+)$`,
  ).exec(clean);
  if (ammMatch) {
    const side = ammMatch[1];
    return {
      side,
      pool: ammMatch[2],
      mint: ammMatch[3],
      trader: ammMatch[4],
      edgeAmount: BigInt(side === "buy" ? ammMatch[5] : ammMatch[6]),
      tokenAmount: BigInt(side === "buy" ? ammMatch[6] : ammMatch[5]),
      fee: BigInt(ammMatch[7]),
      venue: "pumpswap",
    };
  }
  return null;
}

export function formatGraduateLog(mint, realEdgeReserves, realTokenReserves) {
  return `EDGE_GRADUATE:${pubkeyString(mint, "mint")}:${toU64(
    realEdgeReserves,
    "realEdgeReserves",
  )}:${toU64(realTokenReserves, "realTokenReserves")}`;
}

export function parseGraduateLog(line) {
  const match = new RegExp(
    `^EDGE_GRADUATE:(${PUBKEY_RE}):(\\d+):(\\d+)$`,
  ).exec(stripLogPrefix(line));
  if (!match) return null;
  return {
    mint: match[1],
    realEdgeReserves: BigInt(match[2]),
    realTokenReserves: BigInt(match[3]),
  };
}

export function formatMarketCreateLog(mint, creator, symbol) {
  return `EDGE_MARKET_CREATE:${pubkeyString(mint, "mint")}:${pubkeyString(
    creator,
    "creator",
  )}:${symbol}`;
}

export function parseMarketCreateLog(line) {
  const match = new RegExp(
    `^EDGE_MARKET_CREATE:(${PUBKEY_RE}):(${PUBKEY_RE}):(.+)$`,
  ).exec(stripLogPrefix(line));
  if (!match) return null;
  return { mint: match[1], creator: match[2], symbol: match[3] };
}

