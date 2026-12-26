import crypto from "node:crypto";
import express from "express";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { readDeployFile, RPC_TIMEOUT_MS } from "./config.js";
import {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  buildSignedV2Transaction,
  compileV2Message,
} from "./pq.js";
import {
  createConnection,
  httpError,
  parseU64,
  toPublicKey,
  withTimeout,
  wrap,
} from "./util.js";

/*
 * PQ Streamflow — backend SDK, decoder, instruction builder, wire-size proof,
 * and Express router for `edge-escrow` Tags 3..=8.
 *
 * Solves both Streamflow Edgenet breaks:
 *   1. Upstream `@streamflow/common 13.5.0` crashes on V2 ("Reached end of buffer unexpectedly").
 *   2. Upstream `create` requires 2 signers (sender + metadata keypair = 7,468 B of
 *      ML-DSA-44 signatures alone > PQSOL L1's 4,928 B V2 tx limit).
 *   Our `CreateStream` derives `stream_pda` and `stream_vault_pda` as PDAs, so
 *   creating a stream requires exactly 1 ML-DSA-44 signer (~4.0 KB <= 4,928 B)
 *   and supports off-curve ML-DSA-44 PDAs for both sender and recipient.
 *
 * Every offset and math edge case matches programs/edge-escrow/src/state.rs
 * and programs/edge-escrow/src/streams.rs byte-for-byte.
 */

export const STREAM_SEED = Buffer.from("pq-stream", "utf8");
export const STREAM_VAULT_SEED = Buffer.from("pq-stream-vault", "utf8");
export const STREAM_DISCRIMINATOR = Buffer.from("PQSTRM01", "ascii");
export const STREAM_ACCOUNT_SIZE = 261;
export const MAX_STREAM_NAME_LEN = 64;
export const CREATE_STREAM_HEADER_LEN = 58;

export const NATIVE_MINT = PublicKey.default;
export const V2_MAX_WIRE_BYTES = 4928;
export const STREAMFLOW_TWO_SIGNER_SIG_BYTES =
  ML_DSA_44_TYPED_SIGNATURE_BYTES * 2;

export const STREAM_TAGS = Object.freeze({
  CREATE_STREAM: 3,
  WITHDRAW_STREAM: 4,
  CANCEL_STREAM: 5,
  TRANSFER_STREAM: 6,
  TOPUP_STREAM: 7,
  TOGGLE_PAUSE_STREAM: 8,
  CRANK_WITHDRAW_STREAM: 9,
  CREATE_AIRDROP: 10,
  CLAIM_AIRDROP: 11,
  CLAWBACK_AIRDROP: 12,
  UPDATE_STREAM_RATE: 13,
  CREATE_VESTED_AIRDROP: 14,
  CLAIM_VESTED_AIRDROP: 15,
});

export const FLAG_AUTO_WITHDRAW = 64;
export const FLAG_CAN_UPDATE_RATE = 128;
export const MAX_CRANK_BOUNTY_LAMPORTS = 10_000_000n;

export const STREAM_FLAGS = Object.freeze({
  CANCEL_SENDER: 1,
  CANCEL_RECIPIENT: 2,
  TRANSFER_SENDER: 4,
  TRANSFER_RECIPIENT: 8,
  PAUSABLE: 16,
  CAN_TOPUP: 32,
  AUTO_WITHDRAW: FLAG_AUTO_WITHDRAW,
  CAN_UPDATE_RATE: FLAG_CAN_UPDATE_RATE,
  ALL: 1 | 2 | 4 | 8 | 16 | 32 | FLAG_AUTO_WITHDRAW | FLAG_CAN_UPDATE_RATE,
});

// Merkle Token Airdrop Distributor (Tags 10..=12, 14..=15)
export const AIRDROP_SEED = Buffer.from("pq-airdrop", "utf8");
export const AIRDROP_VAULT_SEED = Buffer.from("pq-airdrop-vault", "utf8");
export const CLAIM_STATUS_SEED = Buffer.from("pq-airdrop-claim", "utf8");
export const DISTRIBUTOR_DISCRIMINATOR = Buffer.from("PQADRP01", "ascii");
export const VESTED_DISTRIBUTOR_DISC = Buffer.from("PQVDRP01", "ascii");
export const VESTED_DISTRIBUTOR_DISCRIMINATOR = VESTED_DISTRIBUTOR_DISC;
export const CLAIM_STATUS_DISCRIMINATOR = Buffer.from("PQACLM01", "ascii");
export const DISTRIBUTOR_ACCOUNT_SIZE = 184;
export const VESTED_DISTRIBUTOR_SIZE = 208;
export const CLAIM_STATUS_ACCOUNT_SIZE = 64;
export const CREATE_AIRDROP_PAYLOAD_LEN = 80;
export const CREATE_VESTED_AIRDROP_PAYLOAD_LEN = 98;
export const CLAIM_AIRDROP_HEADER_LEN = 17;
export const MAX_PROOF_DEPTH = 20;
export const AIRDROP_LEAF_PREFIX = Buffer.from("PQSOL_AIRDROP_LEAF_V1", "utf8");
export const AIRDROP_NODE_PREFIX = Buffer.from("PQSOL_AIRDROP_NODE_V1", "utf8");

export const STREAM_STATUS = Object.freeze({
  ACTIVE: 0,
  PAUSED: 1,
  CANCELLED: 2,
  COMPLETED: 3,
});

const STATUS_LABELS = Object.freeze({
  [STREAM_STATUS.ACTIVE]: "active",
  [STREAM_STATUS.PAUSED]: "paused",
  [STREAM_STATUS.CANCELLED]: "cancelled",
  [STREAM_STATUS.COMPLETED]: "completed",
});

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

// StreamAccount byte offsets (matching programs/edge-escrow/src/state.rs)
export const STREAM_OFFSET_SENDER = 8;
export const STREAM_OFFSET_RECIPIENT = 40;
export const STREAM_OFFSET_MINT = 72;

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function resolveEscrowProgramId(override) {
  if (override) return toPublicKey(override, "programId").toBase58();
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

function u64le(value, field = "value") {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(parseU64(value, field), 0);
  return buf;
}

function parseI64(value, field = "timestamp") {
  let parsed;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw httpError(400, `${field} must be an integer`);
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw httpError(400, `${field} must be an integer`);
  }
  if (parsed < I64_MIN || parsed > I64_MAX) {
    throw httpError(400, `${field} exceeds the i64 range`);
  }
  return parsed;
}

function saturatingSubI64(a, b) {
  const diff = a - b;
  if (diff < I64_MIN) return I64_MIN;
  if (diff > I64_MAX) return I64_MAX;
  return diff;
}

function coerceBuffer(raw, label = "StreamAccount") {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === "string") return Buffer.from(raw, "base64");
  if (Array.isArray(raw) && typeof raw[0] === "string") {
    return Buffer.from(raw[0], "base64");
  }
  throw httpError(400, `${label} data is unreadable`);
}

function encodeNameBytes(name) {
  let bytes;
  if (Buffer.isBuffer(name) || name instanceof Uint8Array) {
    bytes = Buffer.from(name);
  } else if (name === undefined || name === null) {
    bytes = Buffer.alloc(0);
  } else {
    bytes = Buffer.from(String(name), "utf8");
  }
  if (bytes.length > MAX_STREAM_NAME_LEN) {
    throw httpError(
      400,
      `name must be at most ${MAX_STREAM_NAME_LEN} UTF-8 bytes`,
    );
  }
  return bytes;
}

function resolveFlags(input) {
  if (typeof input === "number" || typeof input === "bigint") {
    const n = Number(input);
    if (!Number.isInteger(n) || n < 0 || (n & ~STREAM_FLAGS.ALL) !== 0) {
      throw httpError(400, `flags must be a subset of 0x${STREAM_FLAGS.ALL.toString(16)}`);
    }
    return n;
  }
  if (input && typeof input === "object") {
    let flags = 0;
    if (input.cancelableBySender ?? input.cancelSender) {
      flags |= STREAM_FLAGS.CANCEL_SENDER;
    }
    if (input.cancelableByRecipient ?? input.cancelRecipient) {
      flags |= STREAM_FLAGS.CANCEL_RECIPIENT;
    }
    if (input.transferableBySender ?? input.transferSender) {
      flags |= STREAM_FLAGS.TRANSFER_SENDER;
    }
    if (input.transferableByRecipient ?? input.transferRecipient) {
      flags |= STREAM_FLAGS.TRANSFER_RECIPIENT;
    }
    if (input.pausable ?? input.canPause) {
      flags |= STREAM_FLAGS.PAUSABLE;
    }
    if (input.canTopup ?? input.topupable) {
      flags |= STREAM_FLAGS.CAN_TOPUP;
    }
    if (input.autoWithdraw ?? input.automaticWithdrawal) {
      flags |= STREAM_FLAGS.AUTO_WITHDRAW;
    }
    if (input.canUpdateRate ?? input.updateable) {
      flags |= STREAM_FLAGS.CAN_UPDATE_RATE;
    }
    return flags;
  }
  return 0;
}

export function isNativeMint(mint) {
  if (mint === undefined || mint === null || mint === "") return true;
  return toPublicKey(mint, "mint").equals(NATIVE_MINT);
}

/* ------------------------------------------------------------------ */
/* PDA derivations (off-curve ML-DSA-44 safe)                          */
/* ------------------------------------------------------------------ */

/** Canonical stream PDA: `[b"pq-stream", sender, stream_id_le8]`. */
export function deriveStreamPda(programId, sender, streamId) {
  const programKey = toPublicKey(programId, "programId");
  const senderKey = toPublicKey(sender, "sender");
  const streamIdLe = u64le(streamId, "streamId");
  return PublicKey.findProgramAddressSync(
    [STREAM_SEED, senderKey.toBuffer(), streamIdLe],
    programKey,
  )[0];
}

/** Canonical native stream vault PDA: `[b"pq-stream-vault", stream_pda]`. */
export function deriveStreamVaultPda(programId, streamPda) {
  const programKey = toPublicKey(programId, "programId");
  const streamKey = toPublicKey(streamPda, "streamPda");
  return PublicKey.findProgramAddressSync(
    [STREAM_VAULT_SEED, streamKey.toBuffer()],
    programKey,
  )[0];
}

/** Canonical SPL Token vault ATA owned by `stream_pda` (`allowOwnerOffCurve=true`). */
export function deriveStreamVaultAta(mint, streamPda) {
  const mintKey = toPublicKey(mint, "mint");
  const streamKey = toPublicKey(streamPda, "streamPda");
  return getAssociatedTokenAddressSync(
    mintKey,
    streamKey,
    true,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
}

/* ------------------------------------------------------------------ */
/* StreamAccount encode / decode (exact 261-byte layout)               */
/* ------------------------------------------------------------------ */

export function decodeStreamAccount(data) {
  const buf = coerceBuffer(data, "StreamAccount");
  if (buf.length < STREAM_ACCOUNT_SIZE) {
    throw httpError(
      400,
      `StreamAccount must be at least ${STREAM_ACCOUNT_SIZE} bytes`,
    );
  }
  if (!buf.subarray(0, 8).equals(STREAM_DISCRIMINATOR)) {
    throw httpError(400, "StreamAccount discriminator mismatch");
  }
  const periodSeconds = buf.readBigUInt64LE(144);
  const amountPerPeriod = buf.readBigUInt64LE(152);
  if (periodSeconds === 0n || amountPerPeriod === 0n) {
    throw httpError(400, "StreamAccount periodSeconds and amountPerPeriod must be >= 1");
  }
  const flags = buf[176];
  if ((flags & ~STREAM_FLAGS.ALL) !== 0) {
    throw httpError(400, "StreamAccount contains invalid flag bits");
  }
  const status = buf[177];
  if (status > STREAM_STATUS.COMPLETED) {
    throw httpError(400, "StreamAccount contains invalid status");
  }
  const nameLen = buf[194];
  if (nameLen > MAX_STREAM_NAME_LEN) {
    throw httpError(400, `StreamAccount name_len exceeds ${MAX_STREAM_NAME_LEN}`);
  }
  const mintKey = new PublicKey(buf.subarray(72, 104));
  return {
    sender: new PublicKey(buf.subarray(8, 40)).toBase58(),
    recipient: new PublicKey(buf.subarray(40, 72)).toBase58(),
    mint: mintKey.toBase58(),
    isNative: mintKey.equals(NATIVE_MINT),
    streamId: buf.readBigUInt64LE(104),
    createdAt: buf.readBigInt64LE(112),
    startTime: buf.readBigInt64LE(120),
    cliffTime: buf.readBigInt64LE(128),
    cliffAmount: buf.readBigUInt64LE(136),
    periodSeconds,
    amountPerPeriod,
    depositedAmount: buf.readBigUInt64LE(160),
    withdrawnAmount: buf.readBigUInt64LE(168),
    flags,
    cancelableBySender: Boolean(flags & STREAM_FLAGS.CANCEL_SENDER),
    cancelableByRecipient: Boolean(flags & STREAM_FLAGS.CANCEL_RECIPIENT),
    transferableBySender: Boolean(flags & STREAM_FLAGS.TRANSFER_SENDER),
    transferableByRecipient: Boolean(flags & STREAM_FLAGS.TRANSFER_RECIPIENT),
    pausable: Boolean(flags & STREAM_FLAGS.PAUSABLE),
    canTopup: Boolean(flags & STREAM_FLAGS.CAN_TOPUP),
    autoWithdraw: Boolean(flags & STREAM_FLAGS.AUTO_WITHDRAW),
    canUpdateRate: Boolean(flags & STREAM_FLAGS.CAN_UPDATE_RATE),
    status,
    statusLabel: STATUS_LABELS[status] ?? "unknown",
    pausedAt: buf.readBigInt64LE(178),
    totalPausedSeconds: buf.readBigUInt64LE(186),
    nameLen,
    name: buf.subarray(195, 195 + nameLen).toString("utf8"),
    streamBump: buf[259],
    vaultBump: buf[260],
  };
}

export function encodeStreamAccount(stream) {
  const sender = toPublicKey(stream.sender, "sender");
  const recipient = toPublicKey(stream.recipient, "recipient");
  const mint = isNativeMint(stream.mint)
    ? NATIVE_MINT
    : toPublicKey(stream.mint, "mint");
  const flags = resolveFlags(stream.flags ?? stream);
  const status = Number(stream.status ?? STREAM_STATUS.ACTIVE);
  if (!Number.isInteger(status) || status < 0 || status > STREAM_STATUS.COMPLETED) {
    throw httpError(400, "invalid stream status");
  }
  const periodSeconds = parseU64(stream.periodSeconds, "periodSeconds", {
    allowZero: false,
  });
  const amountPerPeriod = parseU64(stream.amountPerPeriod, "amountPerPeriod", {
    allowZero: false,
  });
  const nameBytes = encodeNameBytes(stream.name);
  const buf = Buffer.alloc(STREAM_ACCOUNT_SIZE);
  STREAM_DISCRIMINATOR.copy(buf, 0);
  sender.toBuffer().copy(buf, 8);
  recipient.toBuffer().copy(buf, 40);
  mint.toBuffer().copy(buf, 72);
  buf.writeBigUInt64LE(parseU64(stream.streamId ?? 0n, "streamId"), 104);
  buf.writeBigInt64LE(parseI64(stream.createdAt ?? 0n, "createdAt"), 112);
  buf.writeBigInt64LE(parseI64(stream.startTime ?? 0n, "startTime"), 120);
  buf.writeBigInt64LE(parseI64(stream.cliffTime ?? 0n, "cliffTime"), 128);
  buf.writeBigUInt64LE(parseU64(stream.cliffAmount ?? 0n, "cliffAmount"), 136);
  buf.writeBigUInt64LE(periodSeconds, 144);
  buf.writeBigUInt64LE(amountPerPeriod, 152);
  buf.writeBigUInt64LE(parseU64(stream.depositedAmount, "depositedAmount"), 160);
  buf.writeBigUInt64LE(parseU64(stream.withdrawnAmount ?? 0n, "withdrawnAmount"), 168);
  buf[176] = flags;
  buf[177] = status;
  buf.writeBigInt64LE(parseI64(stream.pausedAt ?? 0n, "pausedAt"), 178);
  buf.writeBigUInt64LE(
    parseU64(stream.totalPausedSeconds ?? 0n, "totalPausedSeconds"),
    186,
  );
  buf[194] = nameBytes.length;
  nameBytes.copy(buf, 195);
  buf[259] = Number(stream.streamBump ?? 0) & 0xff;
  buf[260] = Number(stream.vaultBump ?? 0) & 0xff;
  return buf;
}

/* ------------------------------------------------------------------ */
/* Exact Streamflow unlocked_amount(now) parity with Rust              */
/* ------------------------------------------------------------------ */

/**
 * Computes exact unlocked token amount in base units (BigInt), matching
 * `StreamAccount::unlocked_amount(now)` in `programs/edge-escrow/src/state.rs`
 * byte-for-byte with overflow-safe BigInt math.
 */
export function computeUnlockedAmount(stream, nowUnix) {
  const status = Number(stream.status ?? STREAM_STATUS.ACTIVE);
  const deposited = parseU64(stream.depositedAmount, "depositedAmount");
  if (status === STREAM_STATUS.COMPLETED) {
    return deposited;
  }
  const now = parseI64(nowUnix, "nowUnix");
  const effNow =
    status === STREAM_STATUS.PAUSED
      ? parseI64(stream.pausedAt ?? 0n, "pausedAt")
      : now;
  const totalPaused = parseU64(stream.totalPausedSeconds ?? 0n, "totalPausedSeconds");
  const pausedI64 = totalPaused > I64_MAX ? I64_MAX : totalPaused;
  const adjusted = saturatingSubI64(effNow, pausedI64);
  const startTime = parseI64(stream.startTime ?? 0n, "startTime");
  const cliffTime = parseI64(stream.cliffTime ?? 0n, "cliffTime");
  const gate = cliffTime > startTime ? cliffTime : startTime;
  if (adjusted < gate) {
    return 0n;
  }
  const elapsed = adjusted - gate;
  const rawPeriod = parseU64(stream.periodSeconds, "periodSeconds");
  const period = rawPeriod > 0n ? rawPeriod : 1n;
  const amountPerPeriod = parseU64(stream.amountPerPeriod, "amountPerPeriod");
  const cliffAmount = parseU64(stream.cliffAmount ?? 0n, "cliffAmount");
  const periods = elapsed / period;
  const unlocked = periods * amountPerPeriod + cliffAmount;
  const capped = unlocked > U64_MAX ? U64_MAX : unlocked;
  return capped < deposited ? capped : deposited;
}

export function computeWithdrawableAmount(stream, nowUnix) {
  const status = Number(stream.status ?? STREAM_STATUS.ACTIVE);
  if (status === STREAM_STATUS.CANCELLED || status === STREAM_STATUS.COMPLETED) {
    return 0n;
  }
  const unlocked = computeUnlockedAmount(stream, nowUnix);
  const withdrawn = parseU64(stream.withdrawnAmount ?? 0n, "withdrawnAmount");
  return unlocked > withdrawn ? unlocked - withdrawn : 0n;
}

export function computeEndTime(stream) {
  const deposited = parseU64(stream.depositedAmount, "depositedAmount");
  const cliffAmount = parseU64(stream.cliffAmount ?? 0n, "cliffAmount");
  const startTime = parseI64(stream.startTime ?? 0n, "startTime");
  const cliffTime = parseI64(stream.cliffTime ?? 0n, "cliffTime");
  const gate = cliffTime > startTime ? cliffTime : startTime;
  const totalPaused = parseU64(stream.totalPausedSeconds ?? 0n, "totalPausedSeconds");
  if (cliffAmount >= deposited) {
    return gate + totalPaused;
  }
  const remaining = deposited - cliffAmount;
  const period = parseU64(stream.periodSeconds, "periodSeconds", {
    allowZero: false,
  });
  const amountPerPeriod = parseU64(stream.amountPerPeriod, "amountPerPeriod", {
    allowZero: false,
  });
  const periodsNeeded = (remaining + amountPerPeriod - 1n) / amountPerPeriod;
  return gate + periodsNeeded * period + totalPaused;
}

export function computeVestedPct(stream, nowUnix) {
  const deposited = parseU64(stream.depositedAmount, "depositedAmount");
  if (deposited === 0n) return 0;
  const unlocked = computeUnlockedAmount(stream, nowUnix);
  // Basis points precision converted to float percentage (0..100).
  return Number((unlocked * 10000n) / deposited) / 100;
}

export function serializeStreamView(stream, { streamPda, vaultAddress, nowUnix }) {
  const unlockedAmount = computeUnlockedAmount(stream, nowUnix);
  const withdrawableAmount = computeWithdrawableAmount(stream, nowUnix);
  const vestedPct = computeVestedPct(stream, nowUnix);
  const endTime = computeEndTime(stream);
  return {
    streamPda,
    vault: vaultAddress,
    sender: stream.sender,
    recipient: stream.recipient,
    mint: stream.mint,
    isNative: stream.isNative,
    streamId: stream.streamId.toString(),
    createdAt: Number(stream.createdAt),
    startTime: Number(stream.startTime),
    cliffTime: Number(stream.cliffTime),
    endTime: Number(endTime),
    cliffAmount: stream.cliffAmount.toString(),
    periodSeconds: stream.periodSeconds.toString(),
    amountPerPeriod: stream.amountPerPeriod.toString(),
    depositedAmount: stream.depositedAmount.toString(),
    withdrawnAmount: stream.withdrawnAmount.toString(),
    unlockedAmount: unlockedAmount.toString(),
    withdrawableAmount: withdrawableAmount.toString(),
    remainingAmount: (stream.depositedAmount - stream.withdrawnAmount).toString(),
    vestedPct,
    flags: stream.flags,
    cancelableBySender: stream.cancelableBySender,
    cancelableByRecipient: stream.cancelableByRecipient,
    transferableBySender: stream.transferableBySender,
    transferableByRecipient: stream.transferableByRecipient,
    pausable: stream.pausable,
    canTopup: stream.canTopup,
    autoWithdraw: stream.autoWithdraw,
    canUpdateRate: stream.canUpdateRate,
    status: stream.status,
    statusLabel: stream.statusLabel,
    pausedAt: Number(stream.pausedAt),
    totalPausedSeconds: stream.totalPausedSeconds.toString(),
    name: stream.name,
    streamBump: stream.streamBump,
    vaultBump: stream.vaultBump,
  };
}

/* ------------------------------------------------------------------ */
/* Instruction data encoders & decoders (Tags 3..=8)                   */
/* ------------------------------------------------------------------ */

export function encodeCreateStreamData({
  streamId,
  startTime = 0n,
  cliffTime = 0n,
  cliffAmount = 0n,
  periodSeconds,
  amountPerPeriod,
  depositedAmount,
  flags = 0,
  name = "",
  cancelableBySender,
  cancelableByRecipient,
  transferableBySender,
  transferableByRecipient,
  pausable,
  canPause,
  canTopup,
  autoWithdraw,
  canUpdateRate,
} = {}) {
  const sid = parseU64(streamId, "streamId");
  const start = parseI64(startTime, "startTime");
  const cliff = parseI64(cliffTime, "cliffTime");
  const cliffAmt = parseU64(cliffAmount, "cliffAmount");
  const period = parseU64(periodSeconds, "periodSeconds", { allowZero: false });
  const perPeriod = parseU64(amountPerPeriod, "amountPerPeriod", {
    allowZero: false,
  });
  const deposited = parseU64(depositedAmount, "depositedAmount", {
    allowZero: false,
  });
  if (cliffAmt > deposited) {
    throw httpError(400, "cliffAmount cannot exceed depositedAmount");
  }
  if (start < 0n || cliff < 0n) {
    throw httpError(400, "startTime and cliffTime must be non-negative");
  }
  if (start > 0n && cliff > 0n && cliff < start) {
    throw httpError(400, "cliffTime must be >= startTime");
  }
  const hasFlagBooleans =
    cancelableBySender !== undefined ||
    cancelableByRecipient !== undefined ||
    transferableBySender !== undefined ||
    transferableByRecipient !== undefined ||
    pausable !== undefined ||
    canPause !== undefined ||
    canTopup !== undefined ||
    autoWithdraw !== undefined ||
    canUpdateRate !== undefined;
  const flagByte = hasFlagBooleans
    ? resolveFlags({
        cancelableBySender,
        cancelableByRecipient,
        transferableBySender,
        transferableByRecipient,
        pausable,
        canPause,
        canTopup,
        autoWithdraw,
        canUpdateRate,
      })
    : resolveFlags(flags);
  const nameBytes = encodeNameBytes(name);
  const buf = Buffer.alloc(1 + CREATE_STREAM_HEADER_LEN + nameBytes.length);
  buf[0] = STREAM_TAGS.CREATE_STREAM;
  buf.writeBigUInt64LE(sid, 1);
  buf.writeBigInt64LE(start, 9);
  buf.writeBigInt64LE(cliff, 17);
  buf.writeBigUInt64LE(cliffAmt, 25);
  buf.writeBigUInt64LE(period, 33);
  buf.writeBigUInt64LE(perPeriod, 41);
  buf.writeBigUInt64LE(deposited, 49);
  buf[57] = flagByte;
  buf[58] = nameBytes.length;
  nameBytes.copy(buf, 59);
  return buf;
}

export function decodeCreateStreamData(data) {
  const buf = coerceBuffer(data, "CreateStream");
  if (buf.length < 1 + CREATE_STREAM_HEADER_LEN) {
    throw httpError(400, "CreateStream data truncated");
  }
  if (buf[0] !== STREAM_TAGS.CREATE_STREAM) {
    throw httpError(400, `expected tag ${STREAM_TAGS.CREATE_STREAM}, got ${buf[0]}`);
  }
  const nameLen = buf[58];
  if (nameLen > MAX_STREAM_NAME_LEN) {
    throw httpError(400, `CreateStream name_len exceeds ${MAX_STREAM_NAME_LEN}`);
  }
  if (buf.length !== 1 + CREATE_STREAM_HEADER_LEN + nameLen) {
    throw httpError(400, "CreateStream data length mismatch");
  }
  const flags = buf[57];
  if ((flags & ~STREAM_FLAGS.ALL) !== 0) {
    throw httpError(400, "CreateStream invalid flags");
  }
  return {
    tag: STREAM_TAGS.CREATE_STREAM,
    action: "create",
    streamId: buf.readBigUInt64LE(1),
    startTime: buf.readBigInt64LE(9),
    cliffTime: buf.readBigInt64LE(17),
    cliffAmount: buf.readBigUInt64LE(25),
    periodSeconds: buf.readBigUInt64LE(33),
    amountPerPeriod: buf.readBigUInt64LE(41),
    depositedAmount: buf.readBigUInt64LE(49),
    flags,
    cancelableBySender: Boolean(flags & STREAM_FLAGS.CANCEL_SENDER),
    cancelableByRecipient: Boolean(flags & STREAM_FLAGS.CANCEL_RECIPIENT),
    transferableBySender: Boolean(flags & STREAM_FLAGS.TRANSFER_SENDER),
    transferableByRecipient: Boolean(flags & STREAM_FLAGS.TRANSFER_RECIPIENT),
    pausable: Boolean(flags & STREAM_FLAGS.PAUSABLE),
    canTopup: Boolean(flags & STREAM_FLAGS.CAN_TOPUP),
    autoWithdraw: Boolean(flags & STREAM_FLAGS.AUTO_WITHDRAW),
    canUpdateRate: Boolean(flags & STREAM_FLAGS.CAN_UPDATE_RATE),
    nameLen,
    name: buf.subarray(59, 59 + nameLen).toString("utf8"),
  };
}

export function encodeWithdrawStreamData(requestedAmount = 0n) {
  const buf = Buffer.alloc(9);
  buf[0] = STREAM_TAGS.WITHDRAW_STREAM;
  buf.writeBigUInt64LE(parseU64(requestedAmount, "requestedAmount"), 1);
  return buf;
}

export function decodeWithdrawStreamData(data) {
  const buf = coerceBuffer(data, "WithdrawStream");
  if (buf.length !== 9 || buf[0] !== STREAM_TAGS.WITHDRAW_STREAM) {
    throw httpError(400, "invalid WithdrawStream instruction data");
  }
  return {
    tag: STREAM_TAGS.WITHDRAW_STREAM,
    action: "withdraw",
    requestedAmount: buf.readBigUInt64LE(1),
  };
}

export function encodeCancelStreamData() {
  return Buffer.from([STREAM_TAGS.CANCEL_STREAM]);
}

export function decodeCancelStreamData(data) {
  const buf = coerceBuffer(data, "CancelStream");
  if (buf.length !== 1 || buf[0] !== STREAM_TAGS.CANCEL_STREAM) {
    throw httpError(400, "invalid CancelStream instruction data");
  }
  return {
    tag: STREAM_TAGS.CANCEL_STREAM,
    action: "cancel",
  };
}

export function encodeTransferStreamData(newRecipient) {
  const recipientKey = toPublicKey(newRecipient, "newRecipient");
  const buf = Buffer.alloc(33);
  buf[0] = STREAM_TAGS.TRANSFER_STREAM;
  recipientKey.toBuffer().copy(buf, 1);
  return buf;
}

export function decodeTransferStreamData(data) {
  const buf = coerceBuffer(data, "TransferStream");
  if (buf.length !== 33 || buf[0] !== STREAM_TAGS.TRANSFER_STREAM) {
    throw httpError(400, "invalid TransferStream instruction data");
  }
  return {
    tag: STREAM_TAGS.TRANSFER_STREAM,
    action: "transfer",
    newRecipient: new PublicKey(buf.subarray(1, 33)).toBase58(),
  };
}

export function encodeTopupStreamData(topupAmount) {
  const amount = parseU64(topupAmount, "topupAmount", { allowZero: false });
  const buf = Buffer.alloc(9);
  buf[0] = STREAM_TAGS.TOPUP_STREAM;
  buf.writeBigUInt64LE(amount, 1);
  return buf;
}

export function decodeTopupStreamData(data) {
  const buf = coerceBuffer(data, "TopupStream");
  if (buf.length !== 9 || buf[0] !== STREAM_TAGS.TOPUP_STREAM) {
    throw httpError(400, "invalid TopupStream instruction data");
  }
  return {
    tag: STREAM_TAGS.TOPUP_STREAM,
    action: "topup",
    topupAmount: buf.readBigUInt64LE(1),
  };
}

export function encodeTogglePauseStreamData(pause) {
  let byte;
  if (pause === true || pause === 1 || pause === "1" || pause === "pause") {
    byte = 1;
  } else if (
    pause === false ||
    pause === 0 ||
    pause === "0" ||
    pause === "resume"
  ) {
    byte = 0;
  } else {
    throw httpError(400, "pause must be 0/false (resume) or 1/true (pause)");
  }
  return Buffer.from([STREAM_TAGS.TOGGLE_PAUSE_STREAM, byte]);
}

export function decodeTogglePauseStreamData(data) {
  const buf = coerceBuffer(data, "TogglePauseStream");
  if (buf.length !== 2 || buf[0] !== STREAM_TAGS.TOGGLE_PAUSE_STREAM) {
    throw httpError(400, "invalid TogglePauseStream instruction data");
  }
  if (buf[1] !== 0 && buf[1] !== 1) {
    throw httpError(400, "TogglePauseStream pause byte must be 0 or 1");
  }
  return {
    tag: STREAM_TAGS.TOGGLE_PAUSE_STREAM,
    action: buf[1] === 1 ? "pause" : "resume",
    pause: buf[1] === 1,
  };
}

export function decodeStreamInstruction(data) {
  const buf = coerceBuffer(data, "StreamInstruction");
  if (buf.length === 0) {
    throw httpError(400, "empty stream instruction data");
  }
  switch (buf[0]) {
    case STREAM_TAGS.CREATE_STREAM:
      return decodeCreateStreamData(buf);
    case STREAM_TAGS.WITHDRAW_STREAM:
      return decodeWithdrawStreamData(buf);
    case STREAM_TAGS.CANCEL_STREAM:
      return decodeCancelStreamData(buf);
    case STREAM_TAGS.TRANSFER_STREAM:
      return decodeTransferStreamData(buf);
    case STREAM_TAGS.TOPUP_STREAM:
      return decodeTopupStreamData(buf);
    case STREAM_TAGS.TOGGLE_PAUSE_STREAM:
      return decodeTogglePauseStreamData(buf);
    case STREAM_TAGS.CRANK_WITHDRAW_STREAM:
      return decodeCrankWithdrawStreamData(buf);
    case STREAM_TAGS.CREATE_AIRDROP:
      return decodeCreateAirdropData(buf);
    case STREAM_TAGS.CLAIM_AIRDROP:
      return decodeClaimAirdropData(buf);
    case STREAM_TAGS.CLAWBACK_AIRDROP:
      return decodeClawbackAirdropData(buf);
    case STREAM_TAGS.UPDATE_STREAM_RATE:
      return decodeUpdateStreamRateData(buf);
    case STREAM_TAGS.CREATE_VESTED_AIRDROP:
      return decodeCreateVestedAirdropData(buf);
    case STREAM_TAGS.CLAIM_VESTED_AIRDROP:
      return decodeClaimVestedAirdropData(buf);
    default:
      throw httpError(400, `unknown stream instruction tag ${buf[0]}`);
  }
}

/* ------------------------------------------------------------------ */
/* TransactionInstruction builders (1 signer ML-DSA-44 safe!)          */
/* ------------------------------------------------------------------ */

export function buildCreateStreamInstruction({
  programId,
  sender,
  recipient,
  mint = NATIVE_MINT,
  streamId,
  startTime = 0n,
  cliffTime = 0n,
  cliffAmount = 0n,
  periodSeconds,
  amountPerPeriod,
  depositedAmount,
  flags = 0,
  name = "",
  cancelableBySender,
  cancelableByRecipient,
  transferableBySender,
  transferableByRecipient,
  pausable,
  canPause,
  canTopup,
  autoWithdraw,
  canUpdateRate,
  senderTokenAccount,
  streamVaultAccount,
  includeAtaProgram = true,
}) {
  const programKey = toPublicKey(programId, "programId");
  const senderKey = toPublicKey(sender, "sender");
  const recipientKey = toPublicKey(recipient, "recipient");
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const streamPda = deriveStreamPda(programKey, senderKey, streamId);
  const vaultKey = native
    ? deriveStreamVaultPda(programKey, streamPda)
    : streamVaultAccount
      ? toPublicKey(streamVaultAccount, "streamVaultAccount")
      : deriveStreamVaultAta(mintKey, streamPda);

  const keys = [
    { pubkey: senderKey, isSigner: true, isWritable: true },
    { pubkey: recipientKey, isSigner: false, isWritable: false },
    { pubkey: mintKey, isSigner: false, isWritable: false },
    { pubkey: streamPda, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (!native) {
    const senderAta = senderTokenAccount
      ? toPublicKey(senderTokenAccount, "senderTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, senderKey, true);
    keys.push(
      { pubkey: senderAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
    if (includeAtaProgram) {
      keys.push({
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      });
    }
  }

  const data = encodeCreateStreamData({
    streamId,
    startTime,
    cliffTime,
    cliffAmount,
    periodSeconds,
    amountPerPeriod,
    depositedAmount,
    flags,
    name,
    cancelableBySender,
    cancelableByRecipient,
    transferableBySender,
    transferableByRecipient,
    pausable,
    canPause,
    canTopup,
    autoWithdraw,
    canUpdateRate,
  });

  return {
    instruction: new TransactionInstruction({ programId: programKey, keys, data }),
    streamPda,
    vault: vaultKey,
    mint: mintKey,
    isNative: native,
  };
}

export function buildWithdrawStreamInstruction({
  programId,
  recipient,
  sender,
  streamPda,
  mint = NATIVE_MINT,
  requestedAmount = 0n,
  recipientTokenAccount,
  streamVaultAccount,
}) {
  const programKey = toPublicKey(programId, "programId");
  const recipientKey = toPublicKey(recipient, "recipient");
  const streamKey = toPublicKey(streamPda, "streamPda");
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const vaultKey = native
    ? deriveStreamVaultPda(programKey, streamKey)
    : streamVaultAccount
      ? toPublicKey(streamVaultAccount, "streamVaultAccount")
      : deriveStreamVaultAta(mintKey, streamKey);

  const keys = [
    { pubkey: recipientKey, isSigner: true, isWritable: true },
    { pubkey: streamKey, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (native) {
    if (sender) {
      keys.push({
        pubkey: toPublicKey(sender, "sender"),
        isSigner: false,
        isWritable: true,
      });
    }
  } else {
    const recipientAta = recipientTokenAccount
      ? toPublicKey(recipientTokenAccount, "recipientTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, recipientKey, true);
    keys.push(
      { pubkey: recipientAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
  }

  return new TransactionInstruction({
    programId: programKey,
    keys,
    data: encodeWithdrawStreamData(requestedAmount),
  });
}

export function buildCancelStreamInstruction({
  programId,
  authority,
  sender,
  recipient,
  streamPda,
  mint = NATIVE_MINT,
  senderTokenAccount,
  recipientTokenAccount,
  streamVaultAccount,
}) {
  const programKey = toPublicKey(programId, "programId");
  const authorityKey = toPublicKey(authority, "authority");
  const senderKey = toPublicKey(sender, "sender");
  const recipientKey = toPublicKey(recipient, "recipient");
  const streamKey = toPublicKey(streamPda, "streamPda");
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const vaultKey = native
    ? deriveStreamVaultPda(programKey, streamKey)
    : streamVaultAccount
      ? toPublicKey(streamVaultAccount, "streamVaultAccount")
      : deriveStreamVaultAta(mintKey, streamKey);

  const keys = [
    { pubkey: authorityKey, isSigner: true, isWritable: false },
    { pubkey: senderKey, isSigner: false, isWritable: true },
    { pubkey: recipientKey, isSigner: false, isWritable: true },
    { pubkey: streamKey, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (!native) {
    const senderAta = senderTokenAccount
      ? toPublicKey(senderTokenAccount, "senderTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, senderKey, true);
    const recipientAta = recipientTokenAccount
      ? toPublicKey(recipientTokenAccount, "recipientTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, recipientKey, true);
    keys.push(
      { pubkey: senderAta, isSigner: false, isWritable: true },
      { pubkey: recipientAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
  }

  return new TransactionInstruction({
    programId: programKey,
    keys,
    data: encodeCancelStreamData(),
  });
}

export function buildTransferStreamInstruction({
  programId,
  authority,
  streamPda,
  newRecipient,
}) {
  const programKey = toPublicKey(programId, "programId");
  const authorityKey = toPublicKey(authority, "authority");
  const streamKey = toPublicKey(streamPda, "streamPda");
  const newRecipientKey = toPublicKey(newRecipient, "newRecipient");

  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: authorityKey, isSigner: true, isWritable: false },
      { pubkey: streamKey, isSigner: false, isWritable: true },
    ],
    data: encodeTransferStreamData(newRecipientKey),
  });
}

export function buildTopupStreamInstruction({
  programId,
  sender,
  streamPda,
  topupAmount,
  mint = NATIVE_MINT,
  senderTokenAccount,
  streamVaultAccount,
}) {
  const programKey = toPublicKey(programId, "programId");
  const senderKey = toPublicKey(sender, "sender");
  const streamKey = toPublicKey(streamPda, "streamPda");
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const vaultKey = native
    ? deriveStreamVaultPda(programKey, streamKey)
    : streamVaultAccount
      ? toPublicKey(streamVaultAccount, "streamVaultAccount")
      : deriveStreamVaultAta(mintKey, streamKey);

  const keys = [
    { pubkey: senderKey, isSigner: true, isWritable: true },
    { pubkey: streamKey, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (!native) {
    const senderAta = senderTokenAccount
      ? toPublicKey(senderTokenAccount, "senderTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, senderKey, true);
    keys.push(
      { pubkey: senderAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
  }

  return new TransactionInstruction({
    programId: programKey,
    keys,
    data: encodeTopupStreamData(topupAmount),
  });
}

export function buildTogglePauseStreamInstruction({
  programId,
  sender,
  streamPda,
  pause,
}) {
  const programKey = toPublicKey(programId, "programId");
  const senderKey = toPublicKey(sender, "sender");
  const streamKey = toPublicKey(streamPda, "streamPda");

  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: senderKey, isSigner: true, isWritable: false },
      { pubkey: streamKey, isSigner: false, isWritable: true },
    ],
    data: encodeTogglePauseStreamData(pause),
  });
}

function serializeInstruction(ix) {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    dataBase64: Buffer.from(ix.data).toString("base64"),
    dataHex: Buffer.from(ix.data).toString("hex"),
    dataLen: ix.data.length,
  };
}

/* ------------------------------------------------------------------ */
/* Auto-Withdraw Cranker (Tag 9) & Batch Payroll Helpers               */
/* ------------------------------------------------------------------ */

export function computeCrankBounty(
  withdrawable,
  { isNative = true, cranker, recipient } = {},
) {
  const amount = parseU64(withdrawable, "withdrawable");
  if (!isNative || amount === 0n) return 0n;
  if (cranker && recipient) {
    const ck = toPublicKey(cranker, "cranker");
    const rk = toPublicKey(recipient, "recipient");
    if (ck.equals(rk)) return 0n;
  }
  const pct = amount / 1000n;
  return pct < MAX_CRANK_BOUNTY_LAMPORTS ? pct : MAX_CRANK_BOUNTY_LAMPORTS;
}

export function encodeCrankWithdrawStreamData() {
  return Buffer.from([STREAM_TAGS.CRANK_WITHDRAW_STREAM]);
}

export function decodeCrankWithdrawStreamData(data) {
  const buf = coerceBuffer(data, "CrankWithdrawStream");
  if (buf.length !== 1 || buf[0] !== STREAM_TAGS.CRANK_WITHDRAW_STREAM) {
    throw httpError(400, "invalid CrankWithdrawStream instruction data");
  }
  return {
    tag: STREAM_TAGS.CRANK_WITHDRAW_STREAM,
    action: "crank",
  };
}

export function buildCrankWithdrawStreamInstruction({
  programId,
  cranker,
  recipient,
  sender,
  streamPda,
  mint = NATIVE_MINT,
  recipientTokenAccount,
  streamVaultAccount,
}) {
  const programKey = toPublicKey(programId, "programId");
  const crankerKey = toPublicKey(cranker, "cranker");
  const recipientKey = toPublicKey(recipient, "recipient");
  const streamKey = toPublicKey(streamPda, "streamPda");
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const vaultKey = native
    ? deriveStreamVaultPda(programKey, streamKey)
    : streamVaultAccount
      ? toPublicKey(streamVaultAccount, "streamVaultAccount")
      : deriveStreamVaultAta(mintKey, streamKey);

  const keys = [
    { pubkey: crankerKey, isSigner: true, isWritable: native },
    { pubkey: recipientKey, isSigner: false, isWritable: native },
    { pubkey: streamKey, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (native) {
    if (sender) {
      keys.push({
        pubkey: toPublicKey(sender, "sender"),
        isSigner: false,
        isWritable: true,
      });
    }
  } else {
    const recipientAta = recipientTokenAccount
      ? toPublicKey(recipientTokenAccount, "recipientTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, recipientKey, true);
    keys.push(
      { pubkey: recipientAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
  }

  return new TransactionInstruction({
    programId: programKey,
    keys,
    data: encodeCrankWithdrawStreamData(),
  });
}

/**
 * Streamflow Batch Payroll helper: builds an ordered batch of 1-signer
 * `CreateStream` instructions sharing optional defaults (`mint`, `periodSeconds`,
 * `startTime`, `cliffTime`, `flags`, etc.).
 */
export function buildBatchCreateStreamInstructions({
  programId,
  sender,
  mint = NATIVE_MINT,
  senderTokenAccount,
  defaults = {},
  streams,
}) {
  if (!Array.isArray(streams) || streams.length === 0) {
    throw httpError(400, "streams must be a non-empty array");
  }
  let totalDeposited = 0n;
  const items = streams.map((entry, i) => {
    if (!entry || typeof entry !== "object") {
      throw httpError(400, `streams[${i}] must be an object`);
    }
    const merged = {
      ...defaults,
      ...entry,
      programId,
      sender,
      mint: entry.mint ?? mint,
      senderTokenAccount: entry.senderTokenAccount ?? senderTokenAccount,
    };
    const built = buildCreateStreamInstruction(merged);
    const depositedAmount = parseU64(merged.depositedAmount, `streams[${i}].depositedAmount`, {
      allowZero: false,
    });
    totalDeposited += depositedAmount;
    return {
      index: i,
      streamId: parseU64(merged.streamId, `streams[${i}].streamId`).toString(),
      recipient: toPublicKey(merged.recipient, `streams[${i}].recipient`).toBase58(),
      depositedAmount: depositedAmount.toString(),
      streamPda: built.streamPda,
      vault: built.vault,
      mint: built.mint,
      isNative: built.isNative,
      instruction: built.instruction,
    };
  });
  return {
    count: items.length,
    totalDeposited,
    items,
  };
}

/**
 * Discovers all `Active` streams with `FLAG_AUTO_WITHDRAW` set and
 * `withdrawableAmount > 0` at `nowUnix`.
 */
export async function findCrankableStreams(rpc, programId, nowUnix) {
  const programKey = toPublicKey(programId, "programId");
  const nowBig =
    nowUnix === undefined || nowUnix === null
      ? BigInt(Math.floor(Date.now() / 1000))
      : parseI64(nowUnix, "nowUnix");
  const accounts = await rpc.getProgramAccounts(programKey, {
    commitment: "confirmed",
    filters: [
      { dataSize: STREAM_ACCOUNT_SIZE },
      {
        memcmp: {
          offset: 0,
          bytes: Buffer.from(STREAM_DISCRIMINATOR).toString("base64"),
          encoding: "base64",
        },
      },
    ],
  });
  const list = Array.isArray(accounts) ? accounts : [];
  const crankable = [];
  for (const item of list) {
    try {
      const decoded = decodeStreamAccount(item.account.data);
      if (decoded.status !== STREAM_STATUS.ACTIVE) continue;
      if ((decoded.flags & FLAG_AUTO_WITHDRAW) === 0) continue;
      const withdrawable = computeWithdrawableAmount(decoded, nowBig);
      if (withdrawable <= 0n) continue;
      const vaultAddress = decoded.isNative
        ? deriveStreamVaultPda(programKey, item.pubkey).toBase58()
        : deriveStreamVaultAta(decoded.mint, item.pubkey).toBase58();
      const view = serializeStreamView(decoded, {
        streamPda: item.pubkey.toBase58(),
        vaultAddress,
        nowUnix: nowBig,
      });
      view.estimatedCrankBounty = computeCrankBounty(withdrawable, {
        isNative: decoded.isNative,
      }).toString();
      crankable.push(view);
    } catch {
      /* skip malformed accounts */
    }
  }
  crankable.sort((a, b) => {
    const diff = BigInt(b.withdrawableAmount) - BigInt(a.withdrawableAmount);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  });
  return crankable;
}

/* ------------------------------------------------------------------ */
/* Merkle Token Airdrop Distributor (Tags 10..=12)                     */
/* ------------------------------------------------------------------ */

function parseHash32(value, field = "hash") {
  if (Buffer.isBuffer(value) && value.length === 32) return Buffer.from(value);
  if (value instanceof Uint8Array && value.length === 32) return Buffer.from(value);
  if (typeof value === "string") {
    const clean = value.trim().replace(/^0x/i, "");
    if (/^[0-9a-fA-F]{64}$/.test(clean)) {
      return Buffer.from(clean, "hex");
    }
    const b64 = Buffer.from(value.trim(), "base64");
    if (b64.length === 32) return b64;
  }
  throw httpError(400, `${field} must be 32 bytes (hex, base64, or Buffer)`);
}

function sha256v(parts) {
  const hash = crypto.createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** Canonical distributor PDA: `[b"pq-airdrop", creator, distributor_id_le8]`. */
export function deriveAirdropPda(programId, creator, distributorId) {
  const programKey = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const idLe = u64le(distributorId, "distributorId");
  return PublicKey.findProgramAddressSync(
    [AIRDROP_SEED, creatorKey.toBuffer(), idLe],
    programKey,
  )[0];
}

/** Canonical native airdrop vault PDA: `[b"pq-airdrop-vault", distributor_pda]`. */
export function deriveAirdropVaultPda(programId, distributorPda) {
  const programKey = toPublicKey(programId, "programId");
  const distKey = toPublicKey(distributorPda, "distributorPda");
  return PublicKey.findProgramAddressSync(
    [AIRDROP_VAULT_SEED, distKey.toBuffer()],
    programKey,
  )[0];
}

/** Canonical SPL Token vault ATA owned by `distributor_pda` (`allowOwnerOffCurve=true`). */
export function deriveAirdropVaultAta(mint, distributorPda) {
  const mintKey = toPublicKey(mint, "mint");
  const distKey = toPublicKey(distributorPda, "distributorPda");
  return getAssociatedTokenAddressSync(
    mintKey,
    distKey,
    true,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
}

/** Canonical claim status PDA: `[b"pq-airdrop-claim", distributor_pda, index_le8]`. */
export function deriveClaimStatusPda(programId, distributorPda, index) {
  const programKey = toPublicKey(programId, "programId");
  const distKey = toPublicKey(distributorPda, "distributorPda");
  const indexLe = u64le(index, "index");
  return PublicKey.findProgramAddressSync(
    [CLAIM_STATUS_SEED, distKey.toBuffer(), indexLe],
    programKey,
  )[0];
}

/** Exact SHA-256 leaf hash matching Rust `compute_leaf_hash`. */
export function computeAirdropLeafHash(index, claimant, amount) {
  const claimantKey = toPublicKey(claimant, "claimant");
  return sha256v([
    AIRDROP_LEAF_PREFIX,
    u64le(index, "index"),
    claimantKey.toBuffer(),
    u64le(amount, "amount"),
  ]);
}

/** Exact sorted-pair SHA-256 internal node matching Rust `compute_parent_hash`. */
export function computeAirdropParentHash(a, b) {
  const left = parseHash32(a, "left");
  const right = parseHash32(b, "right");
  if (Buffer.compare(left, right) <= 0) {
    return sha256v([AIRDROP_NODE_PREFIX, left, right]);
  }
  return sha256v([AIRDROP_NODE_PREFIX, right, left]);
}

/**
 * Builds a sorted-pair SHA-256 Merkle tree matching `programs/edge-escrow/src/airdrop.rs`
 * byte-for-byte. Odd trailing nodes are promoted unchanged to the next layer.
 */
export function buildAirdropMerkleTree(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw httpError(400, "entries must be a non-empty array");
  }
  let totalAmount = 0n;
  const normalized = entries.map((entry, i) => {
    if (!entry || typeof entry !== "object") {
      throw httpError(400, `entries[${i}] must be an object`);
    }
    const index =
      entry.index !== undefined ? parseU64(entry.index, `entries[${i}].index`) : BigInt(i);
    const claimantKey = toPublicKey(entry.claimant, `entries[${i}].claimant`);
    const amount = parseU64(entry.amount, `entries[${i}].amount`, { allowZero: false });
    totalAmount += amount;
    if (totalAmount > U64_MAX) {
      throw httpError(400, "total airdrop amount exceeds u64 limit");
    }
    const leaf = computeAirdropLeafHash(index, claimantKey, amount);
    return { index, claimant: claimantKey.toBase58(), amount, leaf };
  });

  const proofBuffers = normalized.map(() => []);
  let layer = normalized.map((n, i) => ({ indices: [i], hash: n.leaf }));
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      if (i + 1 < layer.length) {
        const left = layer[i];
        const right = layer[i + 1];
        for (const idx of left.indices) proofBuffers[idx].push(right.hash);
        for (const idx of right.indices) proofBuffers[idx].push(left.hash);
        next.push({
          indices: left.indices.concat(right.indices),
          hash: computeAirdropParentHash(left.hash, right.hash),
        });
      } else {
        next.push(layer[i]);
      }
    }
    layer = next;
  }

  const root = layer[0].hash;
  const maxDepth = proofBuffers.reduce((m, p) => Math.max(m, p.length), 0);
  if (maxDepth > MAX_PROOF_DEPTH) {
    throw httpError(400, `merkle tree depth ${maxDepth} exceeds max ${MAX_PROOF_DEPTH}`);
  }
  const proofs = normalized.map((item, i) => ({
    index: item.index.toString(),
    claimant: item.claimant,
    amount: item.amount.toString(),
    leafHex: item.leaf.toString("hex"),
    proof: proofBuffers[i],
    proofHex: proofBuffers[i].map((p) => p.toString("hex")),
  }));

  return {
    root,
    rootHex: root.toString("hex"),
    rootBase64: root.toString("base64"),
    leaves: normalized.map((n) => n.leaf),
    proofs,
    totalAmount,
    numNodes: normalized.length,
    depth: maxDepth,
  };
}

export function verifyAirdropMerkleProof({ root, index, claimant, amount, proof }) {
  if (!Array.isArray(proof) || proof.length > MAX_PROOF_DEPTH) return false;
  const rootBuf = parseHash32(root, "root");
  let computed = computeAirdropLeafHash(index, claimant, amount);
  for (const node of proof) {
    computed = computeAirdropParentHash(computed, node);
  }
  return computed.equals(rootBuf);
}

export function decodeDistributorAccount(data) {
  const buf = coerceBuffer(data, "DistributorAccount");
  if (buf.length < DISTRIBUTOR_ACCOUNT_SIZE) {
    throw httpError(
      400,
      `DistributorAccount must be at least ${DISTRIBUTOR_ACCOUNT_SIZE} bytes`,
    );
  }
  if (!buf.subarray(0, 8).equals(DISTRIBUTOR_DISCRIMINATOR)) {
    throw httpError(400, "DistributorAccount discriminator mismatch");
  }
  const clawedBackByte = buf[168];
  if (clawedBackByte > 1) {
    throw httpError(400, "DistributorAccount invalid clawed_back flag");
  }
  const mintKey = new PublicKey(buf.subarray(40, 72));
  const merkleRoot = Buffer.from(buf.subarray(80, 112));
  return {
    creator: new PublicKey(buf.subarray(8, 40)).toBase58(),
    mint: mintKey.toBase58(),
    isNative: mintKey.equals(NATIVE_MINT),
    distributorId: buf.readBigUInt64LE(72),
    merkleRoot,
    merkleRootHex: merkleRoot.toString("hex"),
    maxTotalClaim: buf.readBigUInt64LE(112),
    totalClaimed: buf.readBigUInt64LE(120),
    maxNumNodes: buf.readBigUInt64LE(128),
    numNodesClaimed: buf.readBigUInt64LE(136),
    startTs: buf.readBigInt64LE(144),
    endTs: buf.readBigInt64LE(152),
    clawbackTs: buf.readBigInt64LE(160),
    clawedBack: clawedBackByte === 1,
    bump: buf[169],
    vaultBump: buf[170],
  };
}

export function encodeDistributorAccount(dist) {
  const creator = toPublicKey(dist.creator, "creator");
  const mint = isNativeMint(dist.mint)
    ? NATIVE_MINT
    : toPublicKey(dist.mint, "mint");
  const merkleRoot = parseHash32(dist.merkleRoot ?? dist.merkleRootHex, "merkleRoot");
  const buf = Buffer.alloc(DISTRIBUTOR_ACCOUNT_SIZE);
  DISTRIBUTOR_DISCRIMINATOR.copy(buf, 0);
  creator.toBuffer().copy(buf, 8);
  mint.toBuffer().copy(buf, 40);
  buf.writeBigUInt64LE(parseU64(dist.distributorId ?? 0n, "distributorId"), 72);
  merkleRoot.copy(buf, 80);
  buf.writeBigUInt64LE(parseU64(dist.maxTotalClaim, "maxTotalClaim"), 112);
  buf.writeBigUInt64LE(parseU64(dist.totalClaimed ?? 0n, "totalClaimed"), 120);
  buf.writeBigUInt64LE(parseU64(dist.maxNumNodes, "maxNumNodes"), 128);
  buf.writeBigUInt64LE(parseU64(dist.numNodesClaimed ?? 0n, "numNodesClaimed"), 136);
  buf.writeBigInt64LE(parseI64(dist.startTs ?? 0n, "startTs"), 144);
  buf.writeBigInt64LE(parseI64(dist.endTs ?? 0n, "endTs"), 152);
  buf.writeBigInt64LE(parseI64(dist.clawbackTs ?? 0n, "clawbackTs"), 160);
  buf[168] = dist.clawedBack ? 1 : 0;
  buf[169] = Number(dist.bump ?? 0) & 0xff;
  buf[170] = Number(dist.vaultBump ?? 0) & 0xff;
  return buf;
}

export function decodeClaimStatus(data) {
  const buf = coerceBuffer(data, "ClaimStatus");
  if (buf.length < CLAIM_STATUS_ACCOUNT_SIZE) {
    throw httpError(
      400,
      `ClaimStatus must be at least ${CLAIM_STATUS_ACCOUNT_SIZE} bytes`,
    );
  }
  if (!buf.subarray(0, 8).equals(CLAIM_STATUS_DISCRIMINATOR)) {
    throw httpError(400, "ClaimStatus discriminator mismatch");
  }
  return {
    distributor: new PublicKey(buf.subarray(8, 40)).toBase58(),
    index: buf.readBigUInt64LE(40),
    amount: buf.readBigUInt64LE(48),
    claimedAt: buf.readBigInt64LE(56),
  };
}

export function encodeClaimStatus(cs) {
  const distributor = toPublicKey(cs.distributor, "distributor");
  const buf = Buffer.alloc(CLAIM_STATUS_ACCOUNT_SIZE);
  CLAIM_STATUS_DISCRIMINATOR.copy(buf, 0);
  distributor.toBuffer().copy(buf, 8);
  buf.writeBigUInt64LE(parseU64(cs.index ?? 0n, "index"), 40);
  buf.writeBigUInt64LE(parseU64(cs.amount ?? 0n, "amount"), 48);
  buf.writeBigInt64LE(parseI64(cs.claimedAt ?? 0n, "claimedAt"), 56);
  return buf;
}

export function serializeDistributorView(dist, { distributorPda, vaultAddress, nowUnix }) {
  const nowBig = parseI64(nowUnix, "nowUnix");
  const remaining =
    dist.maxTotalClaim > dist.totalClaimed
      ? dist.maxTotalClaim - dist.totalClaimed
      : 0n;
  const claimedPct =
    dist.maxTotalClaim > 0n
      ? Number((dist.totalClaimed * 10000n) / dist.maxTotalClaim) / 100
      : 0;
  const canClawback = !dist.clawedBack && nowBig >= dist.clawbackTs;
  const isActive =
    !dist.clawedBack &&
    nowBig >= dist.startTs &&
    (dist.endTs === 0n || nowBig <= dist.endTs);
  return {
    distributorPda,
    vault: vaultAddress,
    creator: dist.creator,
    mint: dist.mint,
    isNative: dist.isNative,
    distributorId: dist.distributorId.toString(),
    merkleRootHex: dist.merkleRootHex,
    maxTotalClaim: dist.maxTotalClaim.toString(),
    totalClaimed: dist.totalClaimed.toString(),
    remainingAmount: remaining.toString(),
    maxNumNodes: dist.maxNumNodes.toString(),
    numNodesClaimed: dist.numNodesClaimed.toString(),
    claimedPct,
    startTs: Number(dist.startTs),
    endTs: Number(dist.endTs),
    clawbackTs: Number(dist.clawbackTs),
    clawedBack: dist.clawedBack,
    canClawback,
    isActive,
    bump: dist.bump,
    vaultBump: dist.vaultBump,
    vested: Boolean(dist.vested),
    unlockStartTs: dist.vested ? Number(dist.unlockStartTs) : null,
    unlockEndTs: dist.vested ? Number(dist.unlockEndTs) : null,
    unlockCliffBps: dist.vested ? dist.unlockCliffBps : null,
  };
}

/**
 * Computes exact cumulative vested total & incremental claimable delta for a
 * cliffed/linear Merkle airdrop, matching Rust `compute_vested_airdrop_total`.
 */
export function computeVestedAirdropClaimable({
  totalAllocation,
  unlockStartTs,
  unlockEndTs,
  unlockCliffBps,
  alreadyClaimed = 0n,
  nowUnix,
}) {
  const total = parseU64(totalAllocation, "totalAllocation");
  const start = parseI64(unlockStartTs, "unlockStartTs");
  const end = parseI64(unlockEndTs, "unlockEndTs");
  const cliffBps = Number(unlockCliffBps ?? 0);
  if (!Number.isInteger(cliffBps) || cliffBps < 0 || cliffBps > 10_000) {
    throw httpError(400, "unlockCliffBps must be an integer in 0..=10000");
  }
  const claimed = parseU64(alreadyClaimed, "alreadyClaimed");
  const now = parseI64(nowUnix, "nowUnix");
  let vestedTotal;
  if (now < start) {
    vestedTotal = 0n;
  } else if (now >= end || end <= start) {
    vestedTotal = total;
  } else {
    const cliffAmt = (total * BigInt(cliffBps)) / 10_000n;
    const linearRemaining = total > cliffAmt ? total - cliffAmt : 0n;
    const elapsed = now - start;
    const duration = end - start;
    const linearUnlocked = (linearRemaining * elapsed) / duration;
    const sum = cliffAmt + linearUnlocked;
    vestedTotal = sum < total ? sum : total;
  }
  const claimable = vestedTotal > claimed ? vestedTotal - claimed : 0n;
  return { vestedTotal, claimable };
}

export function decodeVestedDistributorAccount(data) {
  const buf = coerceBuffer(data, "VestedDistributorAccount");
  if (buf.length < VESTED_DISTRIBUTOR_SIZE) {
    throw httpError(
      400,
      `VestedDistributorAccount must be at least ${VESTED_DISTRIBUTOR_SIZE} bytes`,
    );
  }
  if (!buf.subarray(0, 8).equals(VESTED_DISTRIBUTOR_DISC)) {
    throw httpError(400, "VestedDistributorAccount discriminator mismatch");
  }
  const clawedBackByte = buf[168];
  if (clawedBackByte > 1) {
    throw httpError(400, "VestedDistributorAccount invalid clawed_back flag");
  }
  const unlockCliffBps = buf.readUInt16LE(200);
  if (unlockCliffBps > 10_000) {
    throw httpError(400, "VestedDistributorAccount unlockCliffBps exceeds 10000");
  }
  const mintKey = new PublicKey(buf.subarray(40, 72));
  const merkleRoot = Buffer.from(buf.subarray(80, 112));
  return {
    creator: new PublicKey(buf.subarray(8, 40)).toBase58(),
    mint: mintKey.toBase58(),
    isNative: mintKey.equals(NATIVE_MINT),
    distributorId: buf.readBigUInt64LE(72),
    merkleRoot,
    merkleRootHex: merkleRoot.toString("hex"),
    maxTotalClaim: buf.readBigUInt64LE(112),
    totalClaimed: buf.readBigUInt64LE(120),
    maxNumNodes: buf.readBigUInt64LE(128),
    numNodesClaimed: buf.readBigUInt64LE(136),
    startTs: buf.readBigInt64LE(144),
    endTs: buf.readBigInt64LE(152),
    clawbackTs: buf.readBigInt64LE(160),
    clawedBack: clawedBackByte === 1,
    bump: buf[169],
    vaultBump: buf[170],
    vested: true,
    unlockStartTs: buf.readBigInt64LE(184),
    unlockEndTs: buf.readBigInt64LE(192),
    unlockCliffBps,
  };
}

export function encodeVestedDistributorAccount(dist) {
  const cliffBps = Number(dist.unlockCliffBps ?? 0);
  if (!Number.isInteger(cliffBps) || cliffBps < 0 || cliffBps > 10_000) {
    throw httpError(400, "unlockCliffBps must be an integer in 0..=10000");
  }
  const baseBuf = encodeDistributorAccount(dist);
  const buf = Buffer.alloc(VESTED_DISTRIBUTOR_SIZE);
  baseBuf.copy(buf, 0);
  VESTED_DISTRIBUTOR_DISC.copy(buf, 0);
  buf.writeBigInt64LE(parseI64(dist.unlockStartTs ?? 0n, "unlockStartTs"), 184);
  buf.writeBigInt64LE(parseI64(dist.unlockEndTs ?? 0n, "unlockEndTs"), 192);
  buf.writeUInt16LE(cliffBps, 200);
  return buf;
}

export function decodeAnyDistributorAccount(data) {
  const buf = coerceBuffer(data, "DistributorAccount");
  if (buf.length >= 8 && buf.subarray(0, 8).equals(VESTED_DISTRIBUTOR_DISC)) {
    return decodeVestedDistributorAccount(buf);
  }
  return { ...decodeDistributorAccount(buf), vested: false };
}

export function encodeUpdateStreamRateData({ newAmountPerPeriod, newPeriodSeconds }) {
  const app = parseU64(newAmountPerPeriod, "newAmountPerPeriod", { allowZero: false });
  const period = parseU64(newPeriodSeconds, "newPeriodSeconds", { allowZero: false });
  const buf = Buffer.alloc(17);
  buf[0] = STREAM_TAGS.UPDATE_STREAM_RATE;
  buf.writeBigUInt64LE(app, 1);
  buf.writeBigUInt64LE(period, 9);
  return buf;
}

export function decodeUpdateStreamRateData(data) {
  const buf = coerceBuffer(data, "UpdateStreamRate");
  if (buf.length !== 17 || buf[0] !== STREAM_TAGS.UPDATE_STREAM_RATE) {
    throw httpError(400, "invalid UpdateStreamRate instruction data");
  }
  return {
    tag: STREAM_TAGS.UPDATE_STREAM_RATE,
    action: "update-rate",
    newAmountPerPeriod: buf.readBigUInt64LE(1),
    newPeriodSeconds: buf.readBigUInt64LE(9),
  };
}

export function buildUpdateStreamRateInstruction({
  programId,
  sender,
  streamPda,
  newAmountPerPeriod,
  newPeriodSeconds,
}) {
  const programKey = toPublicKey(programId, "programId");
  const senderKey = toPublicKey(sender, "sender");
  const streamKey = toPublicKey(streamPda, "streamPda");
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: senderKey, isSigner: true, isWritable: false },
      { pubkey: streamKey, isSigner: false, isWritable: true },
    ],
    data: encodeUpdateStreamRateData({ newAmountPerPeriod, newPeriodSeconds }),
  });
}

export function encodeCreateVestedAirdropData({
  distributorId,
  merkleRoot,
  maxTotalClaim,
  maxNumNodes,
  startTs = 0n,
  endTs = 0n,
  clawbackTs,
  unlockStartTs,
  unlockEndTs,
  unlockCliffBps = 0,
}) {
  const baseBuf = encodeCreateAirdropData({
    distributorId,
    merkleRoot,
    maxTotalClaim,
    maxNumNodes,
    startTs,
    endTs,
    clawbackTs,
  });
  const uStart = parseI64(unlockStartTs, "unlockStartTs");
  const uEnd = parseI64(unlockEndTs, "unlockEndTs");
  const cliffBps = Number(unlockCliffBps);
  if (!Number.isInteger(cliffBps) || cliffBps < 0 || cliffBps > 10_000) {
    throw httpError(400, "unlockCliffBps must be an integer in 0..=10000");
  }
  if (uStart < 0n || uEnd < 0n || uEnd < uStart) {
    throw httpError(400, "unlockEndTs must be >= unlockStartTs >= 0");
  }
  const buf = Buffer.alloc(1 + CREATE_VESTED_AIRDROP_PAYLOAD_LEN);
  baseBuf.copy(buf, 0);
  buf[0] = STREAM_TAGS.CREATE_VESTED_AIRDROP;
  buf.writeBigInt64LE(uStart, 81);
  buf.writeBigInt64LE(uEnd, 89);
  buf.writeUInt16LE(cliffBps, 97);
  return buf;
}

export function decodeCreateVestedAirdropData(data) {
  const buf = coerceBuffer(data, "CreateVestedAirdrop");
  if (
    buf.length !== 1 + CREATE_VESTED_AIRDROP_PAYLOAD_LEN ||
    buf[0] !== STREAM_TAGS.CREATE_VESTED_AIRDROP
  ) {
    throw httpError(400, "invalid CreateVestedAirdrop instruction data");
  }
  const merkleRoot = Buffer.from(buf.subarray(9, 41));
  return {
    tag: STREAM_TAGS.CREATE_VESTED_AIRDROP,
    action: "create-vested",
    distributorId: buf.readBigUInt64LE(1),
    merkleRoot,
    merkleRootHex: merkleRoot.toString("hex"),
    maxTotalClaim: buf.readBigUInt64LE(41),
    maxNumNodes: buf.readBigUInt64LE(49),
    startTs: buf.readBigInt64LE(57),
    endTs: buf.readBigInt64LE(65),
    clawbackTs: buf.readBigInt64LE(73),
    unlockStartTs: buf.readBigInt64LE(81),
    unlockEndTs: buf.readBigInt64LE(89),
    unlockCliffBps: buf.readUInt16LE(97),
  };
}

export function encodeClaimVestedAirdropData({
  index,
  totalAllocation,
  amount,
  proof = [],
}) {
  const alloc = totalAllocation ?? amount;
  const buf = encodeClaimAirdropData({ index, amount: alloc, proof });
  buf[0] = STREAM_TAGS.CLAIM_VESTED_AIRDROP;
  return buf;
}

export function decodeClaimVestedAirdropData(data) {
  const buf = coerceBuffer(data, "ClaimVestedAirdrop");
  if (
    buf.length < 1 + CLAIM_AIRDROP_HEADER_LEN ||
    buf[0] !== STREAM_TAGS.CLAIM_VESTED_AIRDROP
  ) {
    throw httpError(400, "invalid ClaimVestedAirdrop instruction data");
  }
  const clone = Buffer.from(buf);
  clone[0] = STREAM_TAGS.CLAIM_AIRDROP;
  const decoded = decodeClaimAirdropData(clone);
  return {
    ...decoded,
    tag: STREAM_TAGS.CLAIM_VESTED_AIRDROP,
    action: "claim-vested",
    totalAllocation: decoded.amount,
  };
}

export function buildCreateVestedAirdropInstruction({
  programId,
  creator,
  mint = NATIVE_MINT,
  distributorId,
  merkleRoot,
  maxTotalClaim,
  maxNumNodes,
  startTs = 0n,
  endTs = 0n,
  clawbackTs,
  unlockStartTs,
  unlockEndTs,
  unlockCliffBps = 0,
  creatorTokenAccount,
  vaultAccount,
  includeAtaProgram = true,
}) {
  const built = buildCreateAirdropInstruction({
    programId,
    creator,
    mint,
    distributorId,
    merkleRoot,
    maxTotalClaim,
    maxNumNodes,
    startTs,
    endTs,
    clawbackTs,
    creatorTokenAccount,
    vaultAccount,
    includeAtaProgram,
  });
  return {
    ...built,
    instruction: new TransactionInstruction({
      programId: built.instruction.programId,
      keys: built.instruction.keys,
      data: encodeCreateVestedAirdropData({
        distributorId,
        merkleRoot,
        maxTotalClaim,
        maxNumNodes,
        startTs,
        endTs,
        clawbackTs,
        unlockStartTs,
        unlockEndTs,
        unlockCliffBps,
      }),
    }),
  };
}

export function buildClaimVestedAirdropInstruction({
  programId,
  claimant,
  distributorPda,
  mint = NATIVE_MINT,
  index,
  totalAllocation,
  amount,
  proof = [],
  claimantTokenAccount,
  vaultAccount,
}) {
  const alloc = totalAllocation ?? amount;
  const built = buildClaimAirdropInstruction({
    programId,
    claimant,
    distributorPda,
    mint,
    index,
    amount: alloc,
    proof,
    claimantTokenAccount,
    vaultAccount,
  });
  return {
    ...built,
    instruction: new TransactionInstruction({
      programId: built.instruction.programId,
      keys: built.instruction.keys,
      data: encodeClaimVestedAirdropData({ index, totalAllocation: alloc, proof }),
    }),
  };
}

export function encodeCreateAirdropData({
  distributorId,
  merkleRoot,
  maxTotalClaim,
  maxNumNodes,
  startTs = 0n,
  endTs = 0n,
  clawbackTs,
}) {
  const id = parseU64(distributorId, "distributorId");
  const root = parseHash32(merkleRoot, "merkleRoot");
  const maxTotal = parseU64(maxTotalClaim, "maxTotalClaim", { allowZero: false });
  const maxNodes = parseU64(maxNumNodes, "maxNumNodes", { allowZero: false });
  const start = parseI64(startTs, "startTs");
  const end = parseI64(endTs, "endTs");
  const clawback = parseI64(clawbackTs, "clawbackTs");
  if (start < 0n || end < 0n || clawback <= 0n) {
    throw httpError(400, "invalid airdrop timestamps (clawbackTs must be > 0)");
  }
  if (start > 0n && end > 0n && end < start) {
    throw httpError(400, "endTs must be >= startTs");
  }
  if (start > 0n && clawback < start) {
    throw httpError(400, "clawbackTs must be >= startTs");
  }
  if (end > 0n && clawback < end) {
    throw httpError(400, "clawbackTs must be >= endTs");
  }
  const buf = Buffer.alloc(1 + CREATE_AIRDROP_PAYLOAD_LEN);
  buf[0] = STREAM_TAGS.CREATE_AIRDROP;
  buf.writeBigUInt64LE(id, 1);
  root.copy(buf, 9);
  buf.writeBigUInt64LE(maxTotal, 41);
  buf.writeBigUInt64LE(maxNodes, 49);
  buf.writeBigInt64LE(start, 57);
  buf.writeBigInt64LE(end, 65);
  buf.writeBigInt64LE(clawback, 73);
  return buf;
}

export function decodeCreateAirdropData(data) {
  const buf = coerceBuffer(data, "CreateAirdrop");
  if (
    buf.length !== 1 + CREATE_AIRDROP_PAYLOAD_LEN ||
    buf[0] !== STREAM_TAGS.CREATE_AIRDROP
  ) {
    throw httpError(400, "invalid CreateAirdrop instruction data");
  }
  const merkleRoot = Buffer.from(buf.subarray(9, 41));
  return {
    tag: STREAM_TAGS.CREATE_AIRDROP,
    action: "create",
    distributorId: buf.readBigUInt64LE(1),
    merkleRoot,
    merkleRootHex: merkleRoot.toString("hex"),
    maxTotalClaim: buf.readBigUInt64LE(41),
    maxNumNodes: buf.readBigUInt64LE(49),
    startTs: buf.readBigInt64LE(57),
    endTs: buf.readBigInt64LE(65),
    clawbackTs: buf.readBigInt64LE(73),
  };
}

export function encodeClaimAirdropData({ index, amount, proof = [] }) {
  if (!Array.isArray(proof)) {
    throw httpError(400, "proof must be an array of 32-byte hashes");
  }
  if (proof.length > MAX_PROOF_DEPTH) {
    throw httpError(400, `proof length exceeds max ${MAX_PROOF_DEPTH}`);
  }
  const idx = parseU64(index, "index");
  const amt = parseU64(amount, "amount", { allowZero: false });
  const nodes = proof.map((n, i) => parseHash32(n, `proof[${i}]`));
  const buf = Buffer.alloc(1 + CLAIM_AIRDROP_HEADER_LEN + nodes.length * 32);
  buf[0] = STREAM_TAGS.CLAIM_AIRDROP;
  buf.writeBigUInt64LE(idx, 1);
  buf.writeBigUInt64LE(amt, 9);
  buf[17] = nodes.length;
  nodes.forEach((n, i) => n.copy(buf, 18 + i * 32));
  return buf;
}

export function decodeClaimAirdropData(data) {
  const buf = coerceBuffer(data, "ClaimAirdrop");
  if (
    buf.length < 1 + CLAIM_AIRDROP_HEADER_LEN ||
    buf[0] !== STREAM_TAGS.CLAIM_AIRDROP
  ) {
    throw httpError(400, "invalid ClaimAirdrop instruction data");
  }
  const proofLen = buf[17];
  if (proofLen > MAX_PROOF_DEPTH) {
    throw httpError(400, `proof length exceeds max ${MAX_PROOF_DEPTH}`);
  }
  if (buf.length !== 1 + CLAIM_AIRDROP_HEADER_LEN + proofLen * 32) {
    throw httpError(400, "ClaimAirdrop proof length mismatch");
  }
  const proof = [];
  for (let i = 0; i < proofLen; i++) {
    proof.push(Buffer.from(buf.subarray(18 + i * 32, 18 + (i + 1) * 32)));
  }
  return {
    tag: STREAM_TAGS.CLAIM_AIRDROP,
    action: "claim",
    index: buf.readBigUInt64LE(1),
    amount: buf.readBigUInt64LE(9),
    proofLen,
    proof,
    proofHex: proof.map((p) => p.toString("hex")),
  };
}

export function encodeClawbackAirdropData() {
  return Buffer.from([STREAM_TAGS.CLAWBACK_AIRDROP]);
}

export function decodeClawbackAirdropData(data) {
  const buf = coerceBuffer(data, "ClawbackAirdrop");
  if (buf.length !== 1 || buf[0] !== STREAM_TAGS.CLAWBACK_AIRDROP) {
    throw httpError(400, "invalid ClawbackAirdrop instruction data");
  }
  return {
    tag: STREAM_TAGS.CLAWBACK_AIRDROP,
    action: "clawback",
  };
}

export function buildCreateAirdropInstruction({
  programId,
  creator,
  mint = NATIVE_MINT,
  distributorId,
  merkleRoot,
  maxTotalClaim,
  maxNumNodes,
  startTs = 0n,
  endTs = 0n,
  clawbackTs,
  creatorTokenAccount,
  vaultAccount,
  includeAtaProgram = true,
}) {
  const programKey = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const distributorPda = deriveAirdropPda(programKey, creatorKey, distributorId);
  const vaultKey = native
    ? deriveAirdropVaultPda(programKey, distributorPda)
    : vaultAccount
      ? toPublicKey(vaultAccount, "vaultAccount")
      : deriveAirdropVaultAta(mintKey, distributorPda);

  const keys = [
    { pubkey: creatorKey, isSigner: true, isWritable: true },
    { pubkey: mintKey, isSigner: false, isWritable: false },
    { pubkey: distributorPda, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (!native) {
    const creatorAta = creatorTokenAccount
      ? toPublicKey(creatorTokenAccount, "creatorTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, creatorKey, true);
    keys.push(
      { pubkey: creatorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
    if (includeAtaProgram) {
      keys.push({
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      });
    }
  }

  return {
    instruction: new TransactionInstruction({
      programId: programKey,
      keys,
      data: encodeCreateAirdropData({
        distributorId,
        merkleRoot,
        maxTotalClaim,
        maxNumNodes,
        startTs,
        endTs,
        clawbackTs,
      }),
    }),
    distributorPda,
    vault: vaultKey,
    mint: mintKey,
    isNative: native,
  };
}

export function buildClaimAirdropInstruction({
  programId,
  claimant,
  distributorPda,
  mint = NATIVE_MINT,
  index,
  amount,
  proof = [],
  claimantTokenAccount,
  vaultAccount,
}) {
  const programKey = toPublicKey(programId, "programId");
  const claimantKey = toPublicKey(claimant, "claimant");
  const distKey = toPublicKey(distributorPda, "distributorPda");
  const claimStatusPda = deriveClaimStatusPda(programKey, distKey, index);
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const vaultKey = native
    ? deriveAirdropVaultPda(programKey, distKey)
    : vaultAccount
      ? toPublicKey(vaultAccount, "vaultAccount")
      : deriveAirdropVaultAta(mintKey, distKey);

  const keys = [
    { pubkey: claimantKey, isSigner: true, isWritable: true },
    { pubkey: distKey, isSigner: false, isWritable: true },
    { pubkey: claimStatusPda, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (!native) {
    const claimantAta = claimantTokenAccount
      ? toPublicKey(claimantTokenAccount, "claimantTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, claimantKey, true);
    keys.push(
      { pubkey: claimantAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
  }

  return {
    instruction: new TransactionInstruction({
      programId: programKey,
      keys,
      data: encodeClaimAirdropData({ index, amount, proof }),
    }),
    claimStatusPda,
    vault: vaultKey,
    mint: mintKey,
    isNative: native,
  };
}

export function buildClawbackAirdropInstruction({
  programId,
  creator,
  distributorPda,
  mint = NATIVE_MINT,
  creatorTokenAccount,
  vaultAccount,
}) {
  const programKey = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const distKey = toPublicKey(distributorPda, "distributorPda");
  const native = isNativeMint(mint);
  const mintKey = native ? NATIVE_MINT : toPublicKey(mint, "mint");
  const vaultKey = native
    ? deriveAirdropVaultPda(programKey, distKey)
    : vaultAccount
      ? toPublicKey(vaultAccount, "vaultAccount")
      : deriveAirdropVaultAta(mintKey, distKey);

  const keys = [
    { pubkey: creatorKey, isSigner: true, isWritable: true },
    { pubkey: distKey, isSigner: false, isWritable: true },
    { pubkey: vaultKey, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (!native) {
    const creatorAta = creatorTokenAccount
      ? toPublicKey(creatorTokenAccount, "creatorTokenAccount")
      : getAssociatedTokenAddressSync(mintKey, creatorKey, true);
    keys.push(
      { pubkey: creatorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    );
  }

  return {
    instruction: new TransactionInstruction({
      programId: programKey,
      keys,
      data: encodeClawbackAirdropData(),
    }),
    vault: vaultKey,
    mint: mintKey,
    isNative: native,
  };
}

/* ------------------------------------------------------------------ */
/* Wire-size benchmark proof (1 ML-DSA-44 signer <= 4,928 B)           */
/* ------------------------------------------------------------------ */

export function measureStreamWireSizes({
  programId,
  senderSigner,
  recipient,
  mint,
  recentBlockhash = Buffer.alloc(32, 0x42),
  name = "Team Vesting",
  sign = false,
}) {
  const senderKey = senderSigner.address
    ? toPublicKey(senderSigner.address)
    : toPublicKey(senderSigner.publicKey);
  const recipientKey = toPublicKey(recipient, "recipient");
  const mintKey = toPublicKey(mint, "mint");

  const nativeBuilt = buildCreateStreamInstruction({
    programId,
    sender: senderKey,
    recipient: recipientKey,
    mint: NATIVE_MINT,
    streamId: 1n,
    startTime: 1_700_000_000n,
    cliffTime: 1_700_086_400n,
    cliffAmount: 250_000_000n,
    periodSeconds: 60n,
    amountPerPeriod: 10_000_000n,
    depositedAmount: 1_000_000_000n,
    flags: STREAM_FLAGS.ALL,
    name,
  });

  const splBuilt = buildCreateStreamInstruction({
    programId,
    sender: senderKey,
    recipient: recipientKey,
    mint: mintKey,
    streamId: 2n,
    startTime: 1_700_000_000n,
    cliffTime: 1_700_086_400n,
    cliffAmount: 250_000_000n,
    periodSeconds: 60n,
    amountPerPeriod: 10_000_000n,
    depositedAmount: 1_000_000_000n,
    flags: STREAM_FLAGS.ALL,
    name,
  });

  const measure = (ix) => {
    if (sign && senderSigner.secretKey) {
      const signed = buildSignedV2Transaction({
        feePayer: senderKey,
        recentBlockhash,
        instructions: [ix],
        signers: [senderSigner],
      });
      return {
        messageBytes: signed.messageBytes.length,
        signatureBytes: ML_DSA_44_TYPED_SIGNATURE_BYTES,
        wireBytes: signed.wireBytes.length,
        numRequiredSignatures: 1,
        fitsV2Limit: signed.wireBytes.length <= V2_MAX_WIRE_BYTES,
        headroomBytes: V2_MAX_WIRE_BYTES - signed.wireBytes.length,
        txid: signed.txid,
      };
    }
    const compiled = compileV2Message({
      feePayer: senderKey,
      recentBlockhash,
      instructions: [ix],
    });
    const wireBytes =
      compiled.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES;
    return {
      messageBytes: compiled.messageBytes.length,
      signatureBytes: ML_DSA_44_TYPED_SIGNATURE_BYTES,
      wireBytes,
      numRequiredSignatures: compiled.numRequiredSignatures,
      fitsV2Limit: wireBytes <= V2_MAX_WIRE_BYTES,
      headroomBytes: V2_MAX_WIRE_BYTES - wireBytes,
    };
  };

  return {
    v2MaxWireBytes: V2_MAX_WIRE_BYTES,
    nativeCreate: measure(nativeBuilt.instruction),
    splCreate: measure(splBuilt.instruction),
    upstreamStreamflowMinTwoSignerSigBytes: STREAMFLOW_TWO_SIGNER_SIG_BYTES,
    upstreamStreamflowExceedsByBytes:
      STREAMFLOW_TWO_SIGNER_SIG_BYTES - V2_MAX_WIRE_BYTES,
  };
}

/* ------------------------------------------------------------------ */
/* Express router factory                                              */
/* ------------------------------------------------------------------ */

export function createStreamsRouter({ rpc, programId, rpcTimeoutMs = RPC_TIMEOUT_MS, now = () => Date.now() } = {}) {
  const router = express.Router();
  const programIdText = resolveEscrowProgramId(programId);

  function getConnection() {
    if (rpc && typeof rpc === "object") return rpc;
    return createConnection(typeof rpc === "string" ? rpc : undefined);
  }

  function requireProgramKey() {
    if (!programIdText) {
      throw httpError(503, "escrow program id is not configured");
    }
    return toPublicKey(programIdText, "programId");
  }

  function vaultAddressFor(programKey, streamPda, stream) {
    return stream.isNative
      ? deriveStreamVaultPda(programKey, streamPda).toBase58()
      : deriveStreamVaultAta(stream.mint, streamPda).toBase58();
  }

  async function fetchStreamsByOffset(programKey, offset, addrKey) {
    const conn = getConnection();
    const accounts = await withTimeout(
      conn.getProgramAccounts(programKey, {
        commitment: "confirmed",
        filters: [
          { dataSize: STREAM_ACCOUNT_SIZE },
          { memcmp: { offset: 0, bytes: Buffer.from(STREAM_DISCRIMINATOR).toString("base64"), encoding: "base64" } },
          { memcmp: { offset, bytes: addrKey.toBase58() } },
        ],
      }),
      rpcTimeoutMs,
      "getProgramAccounts timed out",
    );
    return Array.isArray(accounts) ? accounts : [];
  }

  router.get(
    "/api/streams/spec",
    wrap(async (_req, res) => {
      res.json({
        name: "PQ Streamflow",
        programId: programIdText || null,
        discriminator: "PQSTRM01",
        accountSize: STREAM_ACCOUNT_SIZE,
        maxNameLen: MAX_STREAM_NAME_LEN,
        seeds: {
          stream: ["pq-stream", "sender:32", "stream_id:u64 LE"],
          nativeVault: ["pq-stream-vault", "stream_pda:32"],
          splVault: "ATA(stream_pda, mint, allowOwnerOffCurve=true)",
        },
        tags: STREAM_TAGS,
        flags: STREAM_FLAGS,
        status: STREAM_STATUS,
        v2WireLimitBytes: V2_MAX_WIRE_BYTES,
        mlDsa44TypedSignatureBytes: ML_DSA_44_TYPED_SIGNATURE_BYTES,
        singleSignerSolvesStreamflow: true,
        upstreamStreamflowTwoSignerSigBytes: STREAMFLOW_TWO_SIGNER_SIG_BYTES,
        maxCrankBountyLamports: MAX_CRANK_BOUNTY_LAMPORTS.toString(),
        airdrop: {
          discriminator: "PQADRP01",
          accountSize: DISTRIBUTOR_ACCOUNT_SIZE,
          vestedDiscriminator: "PQVDRP01",
          vestedAccountSize: VESTED_DISTRIBUTOR_SIZE,
          claimStatusDiscriminator: "PQACLM01",
          claimStatusAccountSize: CLAIM_STATUS_ACCOUNT_SIZE,
          maxProofDepth: MAX_PROOF_DEPTH,
          leafPrefix: "PQSOL_AIRDROP_LEAF_V1",
          nodePrefix: "PQSOL_AIRDROP_NODE_V1",
          seeds: {
            distributor: ["pq-airdrop", "creator:32", "distributor_id:u64 LE"],
            nativeVault: ["pq-airdrop-vault", "distributor_pda:32"],
            splVault: "ATA(distributor_pda, mint, allowOwnerOffCurve=true)",
            claimStatus: ["pq-airdrop-claim", "distributor_pda:32", "index:u64 LE"],
          },
        },
      });
    }),
  );

  router.get(
    "/api/streams/crankable",
    wrap(async (_req, res) => {
      const programKey = requireProgramKey();
      const nowUnix = BigInt(Math.floor(now() / 1000));
      const streams = await withTimeout(
        findCrankableStreams(getConnection(), programKey, nowUnix),
        rpcTimeoutMs,
        "getProgramAccounts timed out",
      );
      res.json({
        programId: programIdText,
        nowUnix: Number(nowUnix),
        count: streams.length,
        streams,
      });
    }),
  );

  router.get(
    "/api/streams/airdrops",
    wrap(async (_req, res) => {
      const programKey = requireProgramKey();
      const conn = getConnection();
      const nowUnix = BigInt(Math.floor(now() / 1000));
      const [instantAccounts, vestedAccounts] = await withTimeout(
        Promise.all([
          conn.getProgramAccounts(programKey, {
            commitment: "confirmed",
            filters: [
              { dataSize: DISTRIBUTOR_ACCOUNT_SIZE },
              {
                memcmp: {
                  offset: 0,
                  bytes: Buffer.from(DISTRIBUTOR_DISCRIMINATOR).toString("base64"),
                  encoding: "base64",
                },
              },
            ],
          }),
          conn.getProgramAccounts(programKey, {
            commitment: "confirmed",
            filters: [
              { dataSize: VESTED_DISTRIBUTOR_SIZE },
              {
                memcmp: {
                  offset: 0,
                  bytes: Buffer.from(VESTED_DISTRIBUTOR_DISC).toString("base64"),
                  encoding: "base64",
                },
              },
            ],
          }),
        ]),
        rpcTimeoutMs,
        "getProgramAccounts timed out",
      );
      const byPda = new Map();
      const combined = [
        ...(Array.isArray(instantAccounts) ? instantAccounts : []),
        ...(Array.isArray(vestedAccounts) ? vestedAccounts : []),
      ];
      for (const item of combined) {
        const pda = item.pubkey.toBase58();
        if (byPda.has(pda)) continue;
        try {
          const decoded = decodeAnyDistributorAccount(item.account.data);
          const vaultAddress = decoded.isNative
            ? deriveAirdropVaultPda(programKey, item.pubkey).toBase58()
            : deriveAirdropVaultAta(decoded.mint, item.pubkey).toBase58();
          byPda.set(
            pda,
            serializeDistributorView(decoded, {
              distributorPda: pda,
              vaultAddress,
              nowUnix,
            }),
          );
        } catch {
          /* skip malformed accounts */
        }
      }
      const airdrops = [...byPda.values()].sort(
        (a, b) =>
          b.startTs - a.startTs ||
          Number(BigInt(b.distributorId) - BigInt(a.distributorId)),
      );
      res.json({
        programId: programIdText,
        nowUnix: Number(nowUnix),
        count: airdrops.length,
        airdrops,
      });
    }),
  );

  router.post(
    "/api/streams/airdrops/build-tree",
    wrap(async (req, res) => {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const tree = buildAirdropMerkleTree(body.entries);
      res.json({
        rootHex: tree.rootHex,
        rootBase64: tree.rootBase64,
        totalAmount: tree.totalAmount.toString(),
        numNodes: tree.numNodes,
        depth: tree.depth,
        proofs: tree.proofs.map((p) => ({
          index: p.index,
          claimant: p.claimant,
          amount: p.amount,
          leafHex: p.leafHex,
          proofHex: p.proofHex,
        })),
      });
    }),
  );

  router.post(
    "/api/streams/airdrops/build/:action",
    wrap(async (req, res) => {
      const programKey = requireProgramKey();
      const action = String(req.params.action || "").toLowerCase();
      const body = req.body && typeof req.body === "object" ? req.body : {};

      switch (action) {
        case "create": {
          const result = buildCreateAirdropInstruction({
            programId: programKey,
            ...body,
          });
          res.json({
            action,
            distributorPda: result.distributorPda.toBase58(),
            vault: result.vault.toBase58(),
            mint: result.mint.toBase58(),
            isNative: result.isNative,
            instruction: serializeInstruction(result.instruction),
          });
          return;
        }
        case "claim": {
          const result = buildClaimAirdropInstruction({
            programId: programKey,
            ...body,
            proof: body.proof ?? body.proofHex ?? [],
          });
          res.json({
            action,
            claimStatusPda: result.claimStatusPda.toBase58(),
            vault: result.vault.toBase58(),
            mint: result.mint.toBase58(),
            isNative: result.isNative,
            instruction: serializeInstruction(result.instruction),
          });
          return;
        }
        case "clawback": {
          const result = buildClawbackAirdropInstruction({
            programId: programKey,
            ...body,
          });
          res.json({
            action,
            vault: result.vault.toBase58(),
            mint: result.mint.toBase58(),
            isNative: result.isNative,
            instruction: serializeInstruction(result.instruction),
          });
          return;
        }
        case "create-vested": {
          const result = buildCreateVestedAirdropInstruction({
            programId: programKey,
            ...body,
          });
          res.json({
            action,
            distributorPda: result.distributorPda.toBase58(),
            vault: result.vault.toBase58(),
            mint: result.mint.toBase58(),
            isNative: result.isNative,
            instruction: serializeInstruction(result.instruction),
          });
          return;
        }
        case "claim-vested": {
          const result = buildClaimVestedAirdropInstruction({
            programId: programKey,
            ...body,
            proof: body.proof ?? body.proofHex ?? [],
          });
          res.json({
            action,
            claimStatusPda: result.claimStatusPda.toBase58(),
            vault: result.vault.toBase58(),
            mint: result.mint.toBase58(),
            isNative: result.isNative,
            instruction: serializeInstruction(result.instruction),
          });
          return;
        }
        default:
          throw httpError(
            400,
            `unsupported airdrop action '${action}' (expected create|claim|clawback|create-vested|claim-vested)`,
          );
      }
    }),
  );

  router.get(
    "/api/streams/airdrops/:pda",
    wrap(async (req, res) => {
      const programKey = requireProgramKey();
      const distKey = toPublicKey(req.params.pda, "pda");
      const conn = getConnection();
      const info = await withTimeout(
        conn.getAccountInfo(distKey, "confirmed"),
        rpcTimeoutMs,
        "getAccountInfo timed out",
      );
      if (!info?.data || !info.owner?.equals?.(programKey)) {
        throw httpError(404, "airdrop distributor not found");
      }
      const decoded = decodeAnyDistributorAccount(info.data);
      const nowUnix = BigInt(Math.floor(now() / 1000));
      const vaultAddress = decoded.isNative
        ? deriveAirdropVaultPda(programKey, distKey).toBase58()
        : deriveAirdropVaultAta(decoded.mint, distKey).toBase58();
      res.json(
        serializeDistributorView(decoded, {
          distributorPda: distKey.toBase58(),
          vaultAddress,
          nowUnix,
        }),
      );
    }),
  );

  router.get(
    "/api/streams/address/:address",
    wrap(async (req, res) => {
      const programKey = requireProgramKey();
      const addrKey = toPublicKey(req.params.address, "address");
      const direction = String(req.query.direction || "all").toLowerCase();
      const nowUnix = BigInt(Math.floor(now() / 1000));

      const batches = [];
      if (direction === "all" || direction === "outgoing" || direction === "sender") {
        batches.push(fetchStreamsByOffset(programKey, STREAM_OFFSET_SENDER, addrKey));
      }
      if (direction === "all" || direction === "incoming" || direction === "recipient") {
        batches.push(fetchStreamsByOffset(programKey, STREAM_OFFSET_RECIPIENT, addrKey));
      }
      const results = await Promise.all(batches);
      const byPda = new Map();
      for (const batch of results) {
        for (const item of batch) {
          const pda = item.pubkey.toBase58();
          if (byPda.has(pda)) continue;
          try {
            const decoded = decodeStreamAccount(item.account.data);
            byPda.set(
              pda,
              serializeStreamView(decoded, {
                streamPda: pda,
                vaultAddress: vaultAddressFor(programKey, item.pubkey, decoded),
                nowUnix,
              }),
            );
          } catch {
            /* skip malformed accounts */
          }
        }
      }
      const streams = [...byPda.values()].sort(
        (a, b) => b.createdAt - a.createdAt || Number(BigInt(b.streamId) - BigInt(a.streamId)),
      );
      res.json({
        programId: programIdText,
        address: addrKey.toBase58(),
        nowUnix: Number(nowUnix),
        count: streams.length,
        streams,
      });
    }),
  );

  router.get(
    "/api/streams/:streamPda",
    wrap(async (req, res) => {
      const programKey = requireProgramKey();
      const streamKey = toPublicKey(req.params.streamPda, "streamPda");
      const conn = getConnection();
      const info = await withTimeout(
        conn.getAccountInfo(streamKey, "confirmed"),
        rpcTimeoutMs,
        "getAccountInfo timed out",
      );
      if (!info?.data || !info.owner?.equals?.(programKey)) {
        throw httpError(404, "stream not found");
      }
      const decoded = decodeStreamAccount(info.data);
      const nowUnix = BigInt(Math.floor(now() / 1000));
      res.json(
        serializeStreamView(decoded, {
          streamPda: streamKey.toBase58(),
          vaultAddress: vaultAddressFor(programKey, streamKey, decoded),
          nowUnix,
        }),
      );
    }),
  );

  router.post(
    "/api/streams/build/:action",
    wrap(async (req, res) => {
      const programKey = requireProgramKey();
      const action = String(req.params.action || "").toLowerCase();
      const body = req.body && typeof req.body === "object" ? req.body : {};

      let built;
      switch (action) {
        case "create": {
          const result = buildCreateStreamInstruction({
            programId: programKey,
            ...body,
          });
          res.json({
            action,
            streamPda: result.streamPda.toBase58(),
            vault: result.vault.toBase58(),
            mint: result.mint.toBase58(),
            isNative: result.isNative,
            instruction: serializeInstruction(result.instruction),
          });
          return;
        }
        case "withdraw":
          built = buildWithdrawStreamInstruction({
            programId: programKey,
            ...body,
          });
          break;
        case "cancel":
          built = buildCancelStreamInstruction({
            programId: programKey,
            ...body,
          });
          break;
        case "transfer":
          built = buildTransferStreamInstruction({
            programId: programKey,
            ...body,
          });
          break;
        case "topup":
          built = buildTopupStreamInstruction({
            programId: programKey,
            ...body,
          });
          break;
        case "pause":
          built = buildTogglePauseStreamInstruction({
            programId: programKey,
            sender: body.sender,
            streamPda: body.streamPda,
            pause: true,
          });
          break;
        case "resume":
          built = buildTogglePauseStreamInstruction({
            programId: programKey,
            sender: body.sender,
            streamPda: body.streamPda,
            pause: false,
          });
          break;
        case "crank":
          built = buildCrankWithdrawStreamInstruction({
            programId: programKey,
            ...body,
          });
          break;
        case "update-rate":
          built = buildUpdateStreamRateInstruction({
            programId: programKey,
            ...body,
          });
          break;
        default:
          throw httpError(
            400,
            `unsupported stream action '${action}' (expected create|withdraw|cancel|transfer|topup|pause|resume|crank|update-rate)`,
          );
      }

      res.json({
        action,
        instruction: serializeInstruction(built),
      });
    }),
  );

  return router;
}
