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
});

export const STREAM_FLAGS = Object.freeze({
  CANCEL_SENDER: 1,
  CANCEL_RECIPIENT: 2,
  TRANSFER_SENDER: 4,
  TRANSFER_RECIPIENT: 8,
  PAUSABLE: 16,
  CAN_TOPUP: 32,
  ALL: 1 | 2 | 4 | 8 | 16 | 32,
});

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
    canTopup !== undefined;
  const flagByte = hasFlagBooleans
    ? resolveFlags({
        cancelableBySender,
        cancelableByRecipient,
        transferableBySender,
        transferableByRecipient,
        pausable,
        canPause,
        canTopup,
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
      });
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
        default:
          throw httpError(
            400,
            `unsupported stream action '${action}' (expected create|withdraw|cancel|transfer|topup|pause|resume)`,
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
