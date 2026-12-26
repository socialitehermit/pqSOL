/**
 * PQSOL Pump.fun + PumpSwap social layer, real-time callouts (SSE + WS),
 * KOTH / trending / holders / creator profiles, and instruction codecs for
 * `edge-amm` Tags 14..=17.
 *
 * Byte-for-byte mirror of `programs/edge-amm/src/{state,math,lib}.rs`:
 *   14 SetCreatorFeeSharing        [14, num_shares:u8 (1..=5), (recipient:32, share_bps:u16 LE)*N]
 *   15 DistributeSharedCreatorFees [15]
 *   16 AccrueOrClaimCashback       [16, mode:u8 (0=fund, 1=claim), amount_lamports:u64 LE]
 *   17 ConfigureBlock0Tax          [17, extra_burn_bps:u16 LE (0..=5000), window_slots:u8 (0..=10)]
 */
import crypto from "node:crypto";
import express from "express";
import WebSocket from "ws";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  POOL_DISCRIMINATOR,
  decodeMarketConfig,
  decodePool,
  deriveMarketConfigPda,
  derivePoolPda,
} from "./programs.js";
import {
  ML_DSA_44_PUBLIC_KEY_BYTES,
  ML_DSA_44_SIGNATURE_BYTES,
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  compileV2Message,
  verifyMlDsa44,
  verifyMlDsa44TypedSignature,
} from "./pq.js";
import {
  PQ_MAX_V2_WIRE_BYTES,
  deriveCreatorVaultPda,
  derivePqCreatorTokPda,
} from "./pump-pq.js";
import {
  REVERSE_BATCH_MAX,
  resolvePqProfile,
  reverseResolveBatch,
} from "./sns-pq.js";
import { base58Encode, httpError, wrap } from "./util.js";

const WebSocketServer = WebSocket.Server;

/* ------------------------------------------------------------------ */
/* Constants & discriminators (match programs/edge-amm/src/state.rs)   */
/* ------------------------------------------------------------------ */

export const PQ_SOCIAL_TAGS = Object.freeze({
  SET_CREATOR_FEE_SHARING: 14,
  DISTRIBUTE_SHARED_CREATOR_FEES: 15,
  ACCRUE_OR_CLAIM_CASHBACK: 16,
  CONFIGURE_BLOCK0_TAX: 17,
  TRANSFER_FEE_AUTHORITY: 18,
  ENABLE_HOLDER_REWARDS: 19,
  DISTRIBUTE_HOLDER_REWARDS: 20,
  INIT_OR_SYNC_VOLUME_ACCUMULATOR: 21,
  CLAIM_VOLUME_INCENTIVES: 22,
});

export const PQ_FEE_SHARE_SEED = Buffer.from("pq-fee-share", "utf8");
export const POOL_CREATOR_VAULT_SEED = Buffer.from("pool-creator-vault", "utf8");
export const PQ_CASHBACK_SEED = Buffer.from("pq-cashback", "utf8");
export const PQ_BLOCK0_TAX_SEED = Buffer.from("pq-block0-tax", "utf8");
export const PQ_HOLDER_REWARDS_SEED = Buffer.from("pq-holder-rewards", "utf8");
export const PQ_USER_VOL_SEED = Buffer.from("pq-user-vol", "utf8");
export const PQ_INCENTIVE_VAULT_SEED = Buffer.from("pq-incentive-vault", "utf8");

export const FEE_SHARE_DISCRIMINATOR = Buffer.from("PQFSHR01", "ascii");
export const BLOCK0_TAX_DISCRIMINATOR = Buffer.from("PQB0TX01", "ascii");
export const USER_VOLUME_DISCRIMINATOR = Buffer.from("PQVOL001", "ascii");

export const MAX_FEE_SHARES = 5;
export const FEE_SHARE_ENTRY_SIZE = 34;
export const FEE_SHARE_SIZE = 256;
export const BLOCK0_TAX_SIZE = 64;
export const USER_VOLUME_SIZE = 80;
export const MAX_HOLDER_REWARD_RECIPIENTS = 8;
export const SYSTEM_RENT_MIN_LAMPORTS = 890_880n;
export const BPS_DENOMINATOR = 10_000;
export const MAX_BLOCK0_EXTRA_BURN_BPS = 5_000;
export const MAX_BLOCK0_WINDOW_SLOTS = 10;
export const BLOCK0_CONFIG_GRACE_SLOTS = 2;

export const LAMPORTS_PER_PQSOL = 1_000_000_000n;
export const KOTH_THRESHOLD_LAMPORTS = 250_000n * LAMPORTS_PER_PQSOL;
export const GRADUATION_THRESHOLD_LAMPORTS = 500_000n * LAMPORTS_PER_PQSOL;
export const WHALE_ALERT_THRESHOLD_LAMPORTS = 10_000n * LAMPORTS_PER_PQSOL;
export const COMMENT_TIMESTAMP_WINDOW_SEC = 300;
export const MAX_COMMENT_CHARS = 500;
export const MAX_COMMENT_BYTES = 1500;
export const U64_MAX = (1n << 64n) - 1n;

export const CALLOUT_TYPES = Object.freeze([
  "NEW_LAUNCH",
  "BUY",
  "SELL",
  "WHALE_ALERT",
  "KOTH_CROWNED",
  "GRADUATED",
  "NEW_COMMENT",
]);
const CALLOUT_TYPE_SET = new Set(CALLOUT_TYPES);

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const DEFAULT_PUBKEY = PublicKey.default;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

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

function toU64(value, field = "value") {
  let n;
  if (typeof value === "bigint") n = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) n = BigInt(value.trim());
  else throw invalid(`${field} must be a non-negative integer`);
  if (n < 0n || n > U64_MAX) throw invalid(`${field} out of u64 range`);
  return n;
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

function toBuffer(data, label) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "base64");
  throw invalid(`${label} data is unreadable`);
}

function decodeByteInput(value) {
  if (value === undefined || value === null || value === "") return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null;
    return Buffer.from(trimmed, "base64");
  }
  return null;
}

function resolveDb(db) {
  if (!db) return null;
  if (typeof db.prepare === "function" && typeof db.exec === "function") return db;
  if (db.db && typeof db.db.prepare === "function" && typeof db.db.exec === "function") {
    return db.db;
  }
  return null;
}

function lamportsToPqsol(raw) {
  try {
    return Number(BigInt(raw ?? 0)) / 1e9;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------------ */
/* PDA helpers (match programs/edge-amm/src/state.rs)                  */
/* ------------------------------------------------------------------ */

export function deriveFeeSharingPda(programId, pool) {
  return PublicKey.findProgramAddressSync(
    [PQ_FEE_SHARE_SEED, toPubkey(pool, "pool").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function derivePoolCreatorVaultPda(programId, pool) {
  return PublicKey.findProgramAddressSync(
    [POOL_CREATOR_VAULT_SEED, toPubkey(pool, "pool").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveCashbackPda(programId, trader) {
  return PublicKey.findProgramAddressSync(
    [PQ_CASHBACK_SEED, toPubkey(trader, "trader").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveBlock0TaxPda(programId, pool) {
  return PublicKey.findProgramAddressSync(
    [PQ_BLOCK0_TAX_SEED, toPubkey(pool, "pool").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveHolderRewardsVaultPda(programId, pool) {
  return PublicKey.findProgramAddressSync(
    [PQ_HOLDER_REWARDS_SEED, toPubkey(pool, "pool").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveUserVolumePda(programId, trader) {
  return PublicKey.findProgramAddressSync(
    [PQ_USER_VOL_SEED, toPubkey(trader, "trader").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

export function deriveIncentiveVaultPda(programId, trader) {
  return PublicKey.findProgramAddressSync(
    [PQ_INCENTIVE_VAULT_SEED, toPubkey(trader, "trader").toBuffer()],
    toPubkey(programId, "programId"),
  )[0];
}

/* ------------------------------------------------------------------ */
/* Validation & state codecs for Tags 14..=17                          */
/* ------------------------------------------------------------------ */

function normalizeShares(shares) {
  if (!Array.isArray(shares) || shares.length < 1 || shares.length > MAX_FEE_SHARES) {
    throw invalid(`shares must contain 1..=${MAX_FEE_SHARES} entries`);
  }
  const seen = new Set();
  let sumBps = 0;
  const out = [];
  for (const entry of shares) {
    if (!entry || typeof entry !== "object") {
      throw invalid("each share entry must be { recipient, shareBps }");
    }
    const recipient = toPubkey(entry.recipient, "share.recipient");
    if (recipient.equals(DEFAULT_PUBKEY)) {
      throw invalid("share recipient cannot be the default pubkey");
    }
    const b58 = recipient.toBase58();
    if (seen.has(b58)) {
      throw invalid(`duplicate fee share recipient: ${b58}`);
    }
    seen.add(b58);
    const shareBps = toU16(entry.shareBps ?? entry.share_bps, "share.shareBps");
    sumBps += shareBps;
    out.push({ recipient, shareBps });
  }
  if (sumBps !== BPS_DENOMINATOR) {
    throw invalid(`sum of shareBps must equal ${BPS_DENOMINATOR}, got ${sumBps}`);
  }
  return out;
}

export function splitFeeShares(totalLamports, shares) {
  const total = toU64(totalLamports, "totalLamports");
  const normalized = normalizeShares(shares);
  let distributed = 0n;
  const amounts = normalized.map((s) => {
    const amt = (total * BigInt(s.shareBps)) / BigInt(BPS_DENOMINATOR);
    distributed += amt;
    return amt;
  });
  amounts[0] += total - distributed;
  return amounts;
}

export function encodeFeeSharingConfig(cfg = {}) {
  const shares = normalizeShares(cfg.shares);
  const buf = Buffer.alloc(FEE_SHARE_SIZE);
  FEE_SHARE_DISCRIMINATOR.copy(buf, 0);
  toPubkey(cfg.pool ?? DEFAULT_PUBKEY, "pool").toBuffer().copy(buf, 8);
  toPubkey(cfg.creator ?? DEFAULT_PUBKEY, "creator").toBuffer().copy(buf, 40);
  buf[72] = shares.length;
  for (let i = 0; i < shares.length; i += 1) {
    const off = 73 + i * FEE_SHARE_ENTRY_SIZE;
    shares[i].recipient.toBuffer().copy(buf, off);
    buf.writeUInt16LE(shares[i].shareBps, off + 32);
  }
  buf.writeBigUInt64LE(toU64(cfg.totalDistributed ?? 0n, "totalDistributed"), 243);
  buf[251] = toU8(cfg.bump ?? 0, "bump");
  buf[252] = toU8(cfg.vaultBump ?? 0, "vaultBump");
  return buf;
}

export function decodeFeeSharingConfig(data) {
  const buf = toBuffer(data, "FeeSharingConfig");
  if (buf.length < FEE_SHARE_SIZE) {
    throw invalid(`FeeSharingConfig must be at least ${FEE_SHARE_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(FEE_SHARE_DISCRIMINATOR)) {
    throw invalid("FeeSharingConfig discriminator mismatch");
  }
  const numShares = buf[72];
  if (numShares < 1 || numShares > MAX_FEE_SHARES) {
    throw invalid(`FeeSharingConfig numShares must be 1..=${MAX_FEE_SHARES}`);
  }
  const shares = [];
  for (let i = 0; i < numShares; i += 1) {
    const off = 73 + i * FEE_SHARE_ENTRY_SIZE;
    shares.push({
      recipient: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
      shareBps: buf.readUInt16LE(off + 32),
    });
  }
  return {
    discriminator: "PQFSHR01",
    pool: new PublicKey(buf.subarray(8, 40)).toBase58(),
    creator: new PublicKey(buf.subarray(40, 72)).toBase58(),
    numShares,
    shares,
    totalDistributed: buf.readBigUInt64LE(243),
    bump: buf[251],
    vaultBump: buf[252],
  };
}

export function encodeBlock0TaxConfig(cfg = {}) {
  const extraBurnBps = toU16(cfg.extraBurnBps ?? 0, "extraBurnBps");
  const windowSlots = toU8(cfg.windowSlots ?? 0, "windowSlots");
  if (extraBurnBps > MAX_BLOCK0_EXTRA_BURN_BPS) {
    throw invalid(`extraBurnBps cannot exceed ${MAX_BLOCK0_EXTRA_BURN_BPS}`);
  }
  if (windowSlots > MAX_BLOCK0_WINDOW_SLOTS) {
    throw invalid(`windowSlots cannot exceed ${MAX_BLOCK0_WINDOW_SLOTS}`);
  }
  const buf = Buffer.alloc(BLOCK0_TAX_SIZE);
  BLOCK0_TAX_DISCRIMINATOR.copy(buf, 0);
  toPubkey(cfg.pool ?? DEFAULT_PUBKEY, "pool").toBuffer().copy(buf, 8);
  buf.writeUInt16LE(extraBurnBps, 40);
  buf[42] = windowSlots;
  buf.writeBigUInt64LE(toU64(cfg.createdSlot ?? 0n, "createdSlot"), 43);
  buf[51] = toU8(cfg.bump ?? 0, "bump");
  return buf;
}

export function decodeBlock0TaxConfig(data) {
  const buf = toBuffer(data, "Block0TaxConfig");
  if (buf.length < BLOCK0_TAX_SIZE) {
    throw invalid(`Block0TaxConfig must be at least ${BLOCK0_TAX_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(BLOCK0_TAX_DISCRIMINATOR)) {
    throw invalid("Block0TaxConfig discriminator mismatch");
  }
  return {
    discriminator: "PQB0TX01",
    pool: new PublicKey(buf.subarray(8, 40)).toBase58(),
    extraBurnBps: buf.readUInt16LE(40),
    windowSlots: buf[42],
    createdSlot: buf.readBigUInt64LE(43),
    bump: buf[51],
  };
}

export function encodeUserVolumeAccumulator(acc = {}) {
  const buf = Buffer.alloc(USER_VOLUME_SIZE);
  USER_VOLUME_DISCRIMINATOR.copy(buf, 0);
  toPubkey(acc.trader ?? DEFAULT_PUBKEY, "trader").toBuffer().copy(buf, 8);
  buf.writeBigUInt64LE(toU64(acc.totalVolume ?? 0n, "totalVolume"), 40);
  buf.writeBigUInt64LE(toU64(acc.totalClaimed ?? 0n, "totalClaimed"), 48);
  buf.writeBigUInt64LE(toU64(acc.claimableLamports ?? 0n, "claimableLamports"), 56);
  buf.writeBigUInt64LE(toU64(acc.lastSlot ?? 0n, "lastSlot"), 64);
  buf[72] = toU8(acc.bump ?? 0, "bump");
  return buf;
}

export function decodeUserVolumeAccumulator(data) {
  const buf = toBuffer(data, "UserVolumeAccumulator");
  if (buf.length < USER_VOLUME_SIZE) {
    throw invalid(`UserVolumeAccumulator must be at least ${USER_VOLUME_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(USER_VOLUME_DISCRIMINATOR)) {
    throw invalid("UserVolumeAccumulator discriminator mismatch");
  }
  return {
    discriminator: "PQVOL001",
    trader: new PublicKey(buf.subarray(8, 40)).toBase58(),
    totalVolume: buf.readBigUInt64LE(40),
    totalClaimed: buf.readBigUInt64LE(48),
    claimableLamports: buf.readBigUInt64LE(56),
    lastSlot: buf.readBigUInt64LE(64),
    bump: buf[72],
  };
}

/* ------------------------------------------------------------------ */
/* Instruction data encoders & decoders (Tags 14..=17)                 */
/* ------------------------------------------------------------------ */

export function encodeSetCreatorFeeSharingData({ shares } = {}) {
  const normalized = normalizeShares(shares);
  const buf = Buffer.alloc(2 + normalized.length * FEE_SHARE_ENTRY_SIZE);
  buf[0] = PQ_SOCIAL_TAGS.SET_CREATOR_FEE_SHARING;
  buf[1] = normalized.length;
  for (let i = 0; i < normalized.length; i += 1) {
    const off = 2 + i * FEE_SHARE_ENTRY_SIZE;
    normalized[i].recipient.toBuffer().copy(buf, off);
    buf.writeUInt16LE(normalized[i].shareBps, off + 32);
  }
  return buf;
}

export function decodeSetCreatorFeeSharingData(data) {
  const buf = toBuffer(data, "SetCreatorFeeSharing");
  if (buf.length < 2 || buf[0] !== PQ_SOCIAL_TAGS.SET_CREATOR_FEE_SHARING) {
    throw invalid("invalid SetCreatorFeeSharing instruction data");
  }
  const numShares = buf[1];
  if (numShares < 1 || numShares > MAX_FEE_SHARES) {
    throw invalid(`numShares must be 1..=${MAX_FEE_SHARES}`);
  }
  const expected = 2 + numShares * FEE_SHARE_ENTRY_SIZE;
  if (buf.length !== expected) {
    throw invalid("SetCreatorFeeSharing instruction length mismatch");
  }
  const rawShares = [];
  for (let i = 0; i < numShares; i += 1) {
    const off = 2 + i * FEE_SHARE_ENTRY_SIZE;
    rawShares.push({
      recipient: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
      shareBps: buf.readUInt16LE(off + 32),
    });
  }
  const normalized = normalizeShares(rawShares);
  return {
    tag: PQ_SOCIAL_TAGS.SET_CREATOR_FEE_SHARING,
    numShares,
    shares: normalized.map((s) => ({
      recipient: s.recipient.toBase58(),
      shareBps: s.shareBps,
    })),
  };
}

export function encodeDistributeSharedCreatorFeesData() {
  return Buffer.from([PQ_SOCIAL_TAGS.DISTRIBUTE_SHARED_CREATOR_FEES]);
}

export function decodeDistributeSharedCreatorFeesData(data) {
  const buf = toBuffer(data, "DistributeSharedCreatorFees");
  if (
    buf.length !== 1 ||
    buf[0] !== PQ_SOCIAL_TAGS.DISTRIBUTE_SHARED_CREATOR_FEES
  ) {
    throw invalid("invalid DistributeSharedCreatorFees instruction data");
  }
  return { tag: PQ_SOCIAL_TAGS.DISTRIBUTE_SHARED_CREATOR_FEES };
}

export function encodeAccrueOrClaimCashbackData({
  mode = 1,
  amountLamports = 0n,
} = {}) {
  const m = toU8(mode, "mode");
  if (m > 1) throw invalid("mode must be 0 (fund/accrue) or 1 (claim)");
  const amt = toU64(amountLamports, "amountLamports");
  if (m === 0 && amt === 0n) {
    throw invalid("amountLamports must be positive when mode=0");
  }
  const buf = Buffer.alloc(10);
  buf[0] = PQ_SOCIAL_TAGS.ACCRUE_OR_CLAIM_CASHBACK;
  buf[1] = m;
  buf.writeBigUInt64LE(amt, 2);
  return buf;
}

export function decodeAccrueOrClaimCashbackData(data) {
  const buf = toBuffer(data, "AccrueOrClaimCashback");
  if (
    buf.length !== 10 ||
    buf[0] !== PQ_SOCIAL_TAGS.ACCRUE_OR_CLAIM_CASHBACK ||
    buf[1] > 1
  ) {
    throw invalid("invalid AccrueOrClaimCashback instruction data");
  }
  return {
    tag: PQ_SOCIAL_TAGS.ACCRUE_OR_CLAIM_CASHBACK,
    mode: buf[1],
    amountLamports: buf.readBigUInt64LE(2),
  };
}

export function encodeConfigureBlock0TaxData({
  extraBurnBps = 0,
  windowSlots = 0,
} = {}) {
  const bps = toU16(extraBurnBps, "extraBurnBps");
  const slots = toU8(windowSlots, "windowSlots");
  if (bps > MAX_BLOCK0_EXTRA_BURN_BPS) {
    throw invalid(`extraBurnBps cannot exceed ${MAX_BLOCK0_EXTRA_BURN_BPS}`);
  }
  if (slots > MAX_BLOCK0_WINDOW_SLOTS) {
    throw invalid(`windowSlots cannot exceed ${MAX_BLOCK0_WINDOW_SLOTS}`);
  }
  const buf = Buffer.alloc(4);
  buf[0] = PQ_SOCIAL_TAGS.CONFIGURE_BLOCK0_TAX;
  buf.writeUInt16LE(bps, 1);
  buf[3] = slots;
  return buf;
}

export function decodeConfigureBlock0TaxData(data) {
  const buf = toBuffer(data, "ConfigureBlock0Tax");
  if (buf.length !== 4 || buf[0] !== PQ_SOCIAL_TAGS.CONFIGURE_BLOCK0_TAX) {
    throw invalid("invalid ConfigureBlock0Tax instruction data");
  }
  const extraBurnBps = buf.readUInt16LE(1);
  const windowSlots = buf[3];
  if (
    extraBurnBps > MAX_BLOCK0_EXTRA_BURN_BPS ||
    windowSlots > MAX_BLOCK0_WINDOW_SLOTS
  ) {
    throw invalid("ConfigureBlock0Tax parameters out of range");
  }
  return {
    tag: PQ_SOCIAL_TAGS.CONFIGURE_BLOCK0_TAX,
    extraBurnBps,
    windowSlots,
  };
}

export function encodeTransferFeeAuthorityData({ newAuthority = DEFAULT_PUBKEY } = {}) {
  const buf = Buffer.alloc(33);
  buf[0] = PQ_SOCIAL_TAGS.TRANSFER_FEE_AUTHORITY;
  toPubkey(newAuthority, "newAuthority").toBuffer().copy(buf, 1);
  return buf;
}

export function decodeTransferFeeAuthorityData(data) {
  const buf = toBuffer(data, "TransferFeeAuthority");
  if (buf.length !== 33 || buf[0] !== PQ_SOCIAL_TAGS.TRANSFER_FEE_AUTHORITY) {
    throw invalid("invalid TransferFeeAuthority instruction data");
  }
  return {
    tag: PQ_SOCIAL_TAGS.TRANSFER_FEE_AUTHORITY,
    newAuthority: new PublicKey(buf.subarray(1, 33)).toBase58(),
  };
}

export function encodeEnableHolderRewardsData() {
  return Buffer.from([PQ_SOCIAL_TAGS.ENABLE_HOLDER_REWARDS]);
}

export function decodeEnableHolderRewardsData(data) {
  const buf = toBuffer(data, "EnableHolderRewards");
  if (buf.length !== 1 || buf[0] !== PQ_SOCIAL_TAGS.ENABLE_HOLDER_REWARDS) {
    throw invalid("invalid EnableHolderRewards instruction data");
  }
  return { tag: PQ_SOCIAL_TAGS.ENABLE_HOLDER_REWARDS };
}

export function encodeDistributeHolderRewardsData({ shareBps } = {}) {
  if (!Array.isArray(shareBps) || shareBps.length < 1 || shareBps.length > MAX_HOLDER_REWARD_RECIPIENTS) {
    throw invalid(`shareBps must contain 1..=${MAX_HOLDER_REWARD_RECIPIENTS} entries`);
  }
  let sum = 0;
  const buf = Buffer.alloc(2 + shareBps.length * 2);
  buf[0] = PQ_SOCIAL_TAGS.DISTRIBUTE_HOLDER_REWARDS;
  buf[1] = shareBps.length;
  for (let i = 0; i < shareBps.length; i += 1) {
    const b = toU16(shareBps[i], `shareBps[${i}]`);
    sum += b;
    buf.writeUInt16LE(b, 2 + i * 2);
  }
  if (sum !== BPS_DENOMINATOR) {
    throw invalid(`sum of shareBps must equal ${BPS_DENOMINATOR}, got ${sum}`);
  }
  return buf;
}

export function decodeDistributeHolderRewardsData(data) {
  const buf = toBuffer(data, "DistributeHolderRewards");
  if (buf.length < 2 || buf[0] !== PQ_SOCIAL_TAGS.DISTRIBUTE_HOLDER_REWARDS) {
    throw invalid("invalid DistributeHolderRewards instruction data");
  }
  const numHolders = buf[1];
  if (numHolders < 1 || numHolders > MAX_HOLDER_REWARD_RECIPIENTS) {
    throw invalid(`numHolders must be 1..=${MAX_HOLDER_REWARD_RECIPIENTS}`);
  }
  if (buf.length !== 2 + numHolders * 2) {
    throw invalid("DistributeHolderRewards instruction length mismatch");
  }
  const shareBps = [];
  let sum = 0;
  for (let i = 0; i < numHolders; i += 1) {
    const b = buf.readUInt16LE(2 + i * 2);
    sum += b;
    shareBps.push(b);
  }
  if (sum !== BPS_DENOMINATOR) {
    throw invalid(`sum of shareBps must equal ${BPS_DENOMINATOR}, got ${sum}`);
  }
  return {
    tag: PQ_SOCIAL_TAGS.DISTRIBUTE_HOLDER_REWARDS,
    numHolders,
    shareBps,
  };
}

export function encodeInitOrSyncVolumeData({
  volumeDelta = 0n,
  rewardLamports = 0n,
} = {}) {
  const buf = Buffer.alloc(17);
  buf[0] = PQ_SOCIAL_TAGS.INIT_OR_SYNC_VOLUME_ACCUMULATOR;
  buf.writeBigUInt64LE(toU64(volumeDelta, "volumeDelta"), 1);
  buf.writeBigUInt64LE(toU64(rewardLamports, "rewardLamports"), 9);
  return buf;
}

export function decodeInitOrSyncVolumeData(data) {
  const buf = toBuffer(data, "InitOrSyncVolumeAccumulator");
  if (
    buf.length !== 17 ||
    buf[0] !== PQ_SOCIAL_TAGS.INIT_OR_SYNC_VOLUME_ACCUMULATOR
  ) {
    throw invalid("invalid InitOrSyncVolumeAccumulator instruction data");
  }
  return {
    tag: PQ_SOCIAL_TAGS.INIT_OR_SYNC_VOLUME_ACCUMULATOR,
    volumeDelta: buf.readBigUInt64LE(1),
    rewardLamports: buf.readBigUInt64LE(9),
  };
}

export function encodeClaimVolumeIncentivesData() {
  return Buffer.from([PQ_SOCIAL_TAGS.CLAIM_VOLUME_INCENTIVES]);
}

export function decodeClaimVolumeIncentivesData(data) {
  const buf = toBuffer(data, "ClaimVolumeIncentives");
  if (buf.length !== 1 || buf[0] !== PQ_SOCIAL_TAGS.CLAIM_VOLUME_INCENTIVES) {
    throw invalid("invalid ClaimVolumeIncentives instruction data");
  }
  return { tag: PQ_SOCIAL_TAGS.CLAIM_VOLUME_INCENTIVES };
}

/* ------------------------------------------------------------------ */
/* Instruction builders (1-signer ML-DSA-44 compatible)                */
/* ------------------------------------------------------------------ */

export function buildSetCreatorFeeSharingIx({
  programId,
  creator,
  pool,
  shares,
  seedVault = true,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const creatorPk = toPubkey(creator, "creator");
  const poolPk = toPubkey(pool, "pool");
  const fsPda = deriveFeeSharingPda(pid, poolPk);
  const keys = [
    { pubkey: creatorPk, isSigner: true, isWritable: true },
    { pubkey: poolPk, isSigner: false, isWritable: true },
    { pubkey: fsPda, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  if (seedVault) {
    keys.push({
      pubkey: derivePoolCreatorVaultPda(pid, poolPk),
      isSigner: false,
      isWritable: true,
    });
  }
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: encodeSetCreatorFeeSharingData({ shares }),
  });
}

export function buildDistributeSharedCreatorFeesIx({
  programId,
  pool,
  recipients,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const poolPk = toPubkey(pool, "pool");
  if (!Array.isArray(recipients) || recipients.length < 1 || recipients.length > MAX_FEE_SHARES) {
    throw invalid(`recipients must contain 1..=${MAX_FEE_SHARES} pubkeys`);
  }
  const fsPda = deriveFeeSharingPda(pid, poolPk);
  const vaultPda = derivePoolCreatorVaultPda(pid, poolPk);
  const keys = [
    { pubkey: fsPda, isSigner: false, isWritable: true },
    { pubkey: vaultPda, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ...recipients.map((r) => ({
      pubkey: toPubkey(r, "recipient"),
      isSigner: false,
      isWritable: true,
    })),
  ];
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: encodeDistributeSharedCreatorFeesData(),
  });
}

export function buildAccrueOrClaimCashbackIx({
  programId,
  mode = 1,
  funder = null,
  trader,
  amountLamports = 0n,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const traderPk = toPubkey(trader, "trader");
  const m = toU8(mode, "mode");
  if (m > 1) throw invalid("mode must be 0 or 1");
  const cbPda = deriveCashbackPda(pid, traderPk);
  const keys =
    m === 0
      ? [
          { pubkey: toPubkey(funder, "funder"), isSigner: true, isWritable: true },
          { pubkey: traderPk, isSigner: false, isWritable: false },
          { pubkey: cbPda, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ]
      : [
          { pubkey: traderPk, isSigner: true, isWritable: true },
          { pubkey: cbPda, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ];
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: encodeAccrueOrClaimCashbackData({ mode: m, amountLamports }),
  });
}

export function buildConfigureBlock0TaxIx({
  programId,
  creator,
  pool,
  extraBurnBps,
  windowSlots,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const creatorPk = toPubkey(creator, "creator");
  const poolPk = toPubkey(pool, "pool");
  const b0Pda = deriveBlock0TaxPda(pid, poolPk);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorPk, isSigner: true, isWritable: true },
      { pubkey: poolPk, isSigner: false, isWritable: true },
      { pubkey: b0Pda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeConfigureBlock0TaxData({ extraBurnBps, windowSlots }),
  });
}

export function buildTransferFeeAuthorityIx({
  programId,
  authority,
  pool,
  newAuthority = DEFAULT_PUBKEY,
  feeSharePda = null,
  creatorFeePda = null,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const authPk = toPubkey(authority, "authority");
  const poolPk = toPubkey(pool, "pool");
  const keys = [
    { pubkey: authPk, isSigner: true, isWritable: false },
    { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: false },
    { pubkey: poolPk, isSigner: false, isWritable: true },
  ];
  if (feeSharePda) {
    keys.push({ pubkey: toPubkey(feeSharePda, "feeSharePda"), isSigner: false, isWritable: true });
  }
  if (creatorFeePda) {
    keys.push({ pubkey: toPubkey(creatorFeePda, "creatorFeePda"), isSigner: false, isWritable: true });
  }
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: encodeTransferFeeAuthorityData({ newAuthority }),
  });
}

export function buildEnableHolderRewardsIx({
  programId,
  authority,
  pool,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const authPk = toPubkey(authority, "authority");
  const poolPk = toPubkey(pool, "pool");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: authPk, isSigner: true, isWritable: true },
      { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: false },
      { pubkey: poolPk, isSigner: false, isWritable: true },
      { pubkey: deriveHolderRewardsVaultPda(pid, poolPk), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeEnableHolderRewardsData(),
  });
}

export function buildDistributeHolderRewardsIx({
  programId,
  cranker,
  pool,
  holders,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const crankerPk = toPubkey(cranker, "cranker");
  const poolPk = toPubkey(pool, "pool");
  if (!Array.isArray(holders) || holders.length < 1 || holders.length > MAX_HOLDER_REWARD_RECIPIENTS) {
    throw invalid(`holders must contain 1..=${MAX_HOLDER_REWARD_RECIPIENTS} entries`);
  }
  const seen = new Set();
  const wallets = [];
  const shareBps = [];
  for (const h of holders) {
    const walletPk = toPubkey(h.wallet ?? h.address ?? h.recipient, "holder.wallet");
    if (walletPk.equals(DEFAULT_PUBKEY)) {
      throw invalid("holder wallet cannot be default pubkey");
    }
    const b58 = walletPk.toBase58();
    if (seen.has(b58)) throw invalid(`duplicate holder wallet: ${b58}`);
    seen.add(b58);
    wallets.push(walletPk);
    shareBps.push(toU16(h.shareBps ?? h.share_bps, "holder.shareBps"));
  }
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: crankerPk, isSigner: true, isWritable: false },
      { pubkey: poolPk, isSigner: false, isWritable: false },
      { pubkey: deriveHolderRewardsVaultPda(pid, poolPk), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...wallets.map((w) => ({ pubkey: w, isSigner: false, isWritable: true })),
    ],
    data: encodeDistributeHolderRewardsData({ shareBps }),
  });
}

export function buildInitOrSyncVolumeIx({
  programId,
  signer,
  trader,
  volumeDelta = 0n,
  rewardLamports = 0n,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const signerPk = toPubkey(signer ?? trader, "signer");
  const traderPk = toPubkey(trader, "trader");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: signerPk, isSigner: true, isWritable: true },
      { pubkey: traderPk, isSigner: false, isWritable: false },
      { pubkey: deriveUserVolumePda(pid, traderPk), isSigner: false, isWritable: true },
      { pubkey: deriveIncentiveVaultPda(pid, traderPk), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeInitOrSyncVolumeData({ volumeDelta, rewardLamports }),
  });
}

export function buildClaimVolumeIncentivesIx({
  programId,
  trader,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const traderPk = toPubkey(trader, "trader");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: traderPk, isSigner: true, isWritable: true },
      { pubkey: deriveUserVolumePda(pid, traderPk), isSigner: false, isWritable: true },
      { pubkey: deriveIncentiveVaultPda(pid, traderPk), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeClaimVolumeIncentivesData(),
  });
}

export function computeProRataHolderShares(holders, maxRecipients = MAX_HOLDER_REWARD_RECIPIENTS) {
  const eligible = (holders || [])
    .filter((h) => h && !h.isBondingCurve && BigInt(h.amount || 0) > 0n)
    .map((h) => ({
      wallet: String(h.owner || h.wallet || h.address),
      amount: BigInt(h.amount || 0),
    }))
    .filter((h) => h.wallet && h.wallet !== DEFAULT_PUBKEY.toBase58());

  // Deduplicate by wallet summing balances.
  const agg = new Map();
  for (const h of eligible) {
    agg.set(h.wallet, (agg.get(h.wallet) || 0n) + h.amount);
  }
  const top = [...agg.entries()]
    .map(([wallet, amount]) => ({ wallet, amount }))
    .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))
    .slice(0, Math.max(1, Math.min(MAX_HOLDER_REWARD_RECIPIENTS, maxRecipients)));

  if (!top.length) return [];
  const total = top.reduce((s, h) => s + h.amount, 0n);
  if (total <= 0n) return [];
  let sumBps = 0;
  const shares = top.map((h) => {
    const shareBps = Number((h.amount * BigInt(BPS_DENOMINATOR)) / total);
    sumBps += shareBps;
    return { wallet: h.wallet, amount: h.amount.toString(), shareBps };
  });
  shares[0].shareBps += BPS_DENOMINATOR - sumBps;
  return shares;
}

export function estimateSocialIxWireBytes(programId = null) {
  const pid = programId ? toPubkey(programId) : Keypair.generate().publicKey;
  const signer = Keypair.generate().publicKey;
  const pool = Keypair.generate().publicKey;
  const recipients = Array.from({ length: 5 }, () => Keypair.generate().publicKey);
  const blockhash = base58Encode(Buffer.alloc(32, 0x22));

  const measure = (name, tag, feePayer, ix) => {
    const compiled = compileV2Message({
      feePayer,
      recentBlockhash: blockhash,
      instructions: [ix],
      computeUnitLimit: 200_000,
      loadedAccountsDataSizeLimit: 1_048_576,
    });
    const totalWireBytes = compiled.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES;
    return {
      name,
      tag,
      signers: compiled.numRequiredSignatures,
      messageBytes: compiled.messageBytes.length,
      signatureBytes: ML_DSA_44_TYPED_SIGNATURE_BYTES,
      totalWireBytes,
      limitBytes: PQ_MAX_V2_WIRE_BYTES,
      fitsLimit: totalWireBytes <= PQ_MAX_V2_WIRE_BYTES,
      headroomBytes: PQ_MAX_V2_WIRE_BYTES - totalWireBytes,
    };
  };

  return {
    limitBytes: PQ_MAX_V2_WIRE_BYTES,
    setCreatorFeeSharing5: measure(
      "SetCreatorFeeSharing(5)",
      PQ_SOCIAL_TAGS.SET_CREATOR_FEE_SHARING,
      signer,
      buildSetCreatorFeeSharingIx({
        programId: pid,
        creator: signer,
        pool,
        shares: recipients.map((r) => ({ recipient: r, shareBps: 2000 })),
      }),
    ),
    distributeSharedCreatorFees5: measure(
      "DistributeSharedCreatorFees(5)",
      PQ_SOCIAL_TAGS.DISTRIBUTE_SHARED_CREATOR_FEES,
      signer,
      buildDistributeSharedCreatorFeesIx({
        programId: pid,
        pool,
        recipients,
      }),
    ),
    accrueCashback: measure(
      "AccrueCashback(mode=0)",
      PQ_SOCIAL_TAGS.ACCRUE_OR_CLAIM_CASHBACK,
      signer,
      buildAccrueOrClaimCashbackIx({
        programId: pid,
        mode: 0,
        funder: signer,
        trader: recipients[0],
        amountLamports: 1_000_000_000n,
      }),
    ),
    claimCashback: measure(
      "ClaimCashback(mode=1)",
      PQ_SOCIAL_TAGS.ACCRUE_OR_CLAIM_CASHBACK,
      signer,
      buildAccrueOrClaimCashbackIx({
        programId: pid,
        mode: 1,
        trader: signer,
      }),
    ),
    configureBlock0Tax: measure(
      "ConfigureBlock0Tax",
      PQ_SOCIAL_TAGS.CONFIGURE_BLOCK0_TAX,
      signer,
      buildConfigureBlock0TaxIx({
        programId: pid,
        creator: signer,
        pool,
        extraBurnBps: 2500,
        windowSlots: 5,
      }),
    ),
    transferFeeAuthority: measure(
      "TransferFeeAuthority",
      PQ_SOCIAL_TAGS.TRANSFER_FEE_AUTHORITY,
      signer,
      buildTransferFeeAuthorityIx({
        programId: pid,
        authority: signer,
        pool,
        newAuthority: recipients[0],
      }),
    ),
    enableHolderRewards: measure(
      "EnableHolderRewards",
      PQ_SOCIAL_TAGS.ENABLE_HOLDER_REWARDS,
      signer,
      buildEnableHolderRewardsIx({
        programId: pid,
        authority: signer,
        pool,
      }),
    ),
    distributeHolderRewards8: measure(
      "DistributeHolderRewards(8)",
      PQ_SOCIAL_TAGS.DISTRIBUTE_HOLDER_REWARDS,
      signer,
      buildDistributeHolderRewardsIx({
        programId: pid,
        cranker: signer,
        pool,
        holders: Array.from({ length: 8 }, (_, i) => ({
          wallet: i < 5 ? recipients[i] : Keypair.generate().publicKey,
          shareBps: 1250,
        })),
      }),
    ),
    syncVolumeIncentives: measure(
      "InitOrSyncVolumeAccumulator",
      PQ_SOCIAL_TAGS.INIT_OR_SYNC_VOLUME_ACCUMULATOR,
      signer,
      buildInitOrSyncVolumeIx({
        programId: pid,
        signer,
        trader: recipients[0],
        volumeDelta: 100_000_000_000n,
        rewardLamports: 1_000_000_000n,
      }),
    ),
    claimVolumeIncentives: measure(
      "ClaimVolumeIncentives",
      PQ_SOCIAL_TAGS.CLAIM_VOLUME_INCENTIVES,
      signer,
      buildClaimVolumeIncentivesIx({
        programId: pid,
        trader: signer,
      }),
    ),
  };
}

/* ------------------------------------------------------------------ */
/* SQLite schema (additive, self-contained without modifying db.js)    */
/* ------------------------------------------------------------------ */

export function ensurePumpSocialSchema(db) {
  const conn = resolveDb(db);
  if (!conn) return null;
  conn.exec(`
    CREATE TABLE IF NOT EXISTS pump_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mint TEXT NOT NULL,
      parent_id INTEGER,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      signing_scheme TEXT NOT NULL,
      signature_b64 TEXT NOT NULL,
      public_key_b64 TEXT,
      bump INTEGER,
      timestamp_sec INTEGER NOT NULL,
      likes_count INTEGER NOT NULL DEFAULT 0,
      handle TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pump_comments_mint ON pump_comments (mint, id DESC);
    CREATE INDEX IF NOT EXISTS idx_pump_comments_author ON pump_comments (author, id DESC);

    CREATE TABLE IF NOT EXISTS pump_comment_likes (
      comment_id INTEGER NOT NULL,
      liker TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (comment_id, liker)
    );
    CREATE INDEX IF NOT EXISTS idx_pump_comment_likes_comment ON pump_comment_likes (comment_id);

    CREATE TABLE IF NOT EXISTS pump_callouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      mint TEXT,
      actor TEXT,
      handle TEXT,
      amount_lamports TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pump_callouts_id ON pump_callouts (id DESC);
  `);
  return conn;
}

/* ------------------------------------------------------------------ */
/* Real-time Callouts Hub (SSE + WebSocket /ws/pump)                   */
/* ------------------------------------------------------------------ */

export function createPumpCalloutsHub({
  db = null,
  maxRecent = 100,
  now = () => Date.now(),
} = {}) {
  const conn = ensurePumpSocialSchema(db);
  const cap = Math.max(1, Math.min(1000, Math.floor(Number(maxRecent) || 100)));
  const ring = []; // newest first
  const sseClients = new Set();
  const wsClients = new Set();
  let nextMemId = 1;

  if (conn) {
    try {
      const rows = conn
        .prepare(
          "SELECT id, type, mint, actor, handle, amount_lamports, payload_json, created_at FROM pump_callouts ORDER BY id DESC LIMIT ?",
        )
        .all(cap);
      for (const row of rows) {
        let payload = {};
        try {
          payload = JSON.parse(row.payload_json || "{}");
        } catch {
          payload = {};
        }
        ring.push({
          id: Number(row.id),
          type: row.type,
          mint: row.mint || null,
          actor: row.actor || null,
          handle: row.handle || null,
          amountLamports: row.amount_lamports || null,
          amountPqsol: row.amount_lamports ? lamportsToPqsol(row.amount_lamports) : null,
          payload,
          createdAt: Number(row.created_at),
        });
        if (Number(row.id) >= nextMemId) nextMemId = Number(row.id) + 1;
      }
    } catch {
      /* empty table or mock */
    }
  }

  function pushAndBroadcast(callout) {
    ring.unshift(callout);
    if (ring.length > cap) ring.length = cap;

    const sseFrame = `event: callout\nid: ${callout.id}\ndata: ${JSON.stringify(callout)}\n\n`;
    for (const res of [...sseClients]) {
      try {
        if (res.writableEnded || res.destroyed) {
          sseClients.delete(res);
          continue;
        }
        res.write(sseFrame);
      } catch {
        sseClients.delete(res);
      }
    }

    const wsFrame = JSON.stringify({ type: "callout", data: callout });
    for (const ws of [...wsClients]) {
      try {
        if (ws.readyState !== WebSocket.OPEN) {
          wsClients.delete(ws);
          continue;
        }
        ws.send(wsFrame);
      } catch {
        wsClients.delete(ws);
      }
    }
  }

  function persistCallout(event) {
    const createdAt = Number.isFinite(Number(event.createdAt))
      ? Number(event.createdAt)
      : now();
    const amountLamports =
      event.amountLamports !== undefined && event.amountLamports !== null
        ? String(event.amountLamports)
        : null;
    const payload =
      event.payload && typeof event.payload === "object" ? event.payload : {};
    let id;
    if (conn) {
      const info = conn
        .prepare(
          `INSERT INTO pump_callouts (type, mint, actor, handle, amount_lamports, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.type,
          event.mint || null,
          event.actor || null,
          event.handle || null,
          amountLamports,
          JSON.stringify(payload),
          createdAt,
        );
      id = Number(info.lastInsertRowid);
      if (id >= nextMemId) nextMemId = id + 1;
    } else {
      id = nextMemId++;
    }
    return {
      id,
      type: event.type,
      mint: event.mint || null,
      actor: event.actor || null,
      handle: event.handle || null,
      amountLamports,
      amountPqsol: amountLamports !== null ? lamportsToPqsol(amountLamports) : null,
      payload,
      createdAt,
    };
  }

  function emitCallout(event) {
    if (!event || typeof event !== "object") {
      throw invalid("callout event object is required");
    }
    const type = String(event.type || "").trim().toUpperCase();
    if (!CALLOUT_TYPE_SET.has(type)) {
      throw invalid(`unsupported callout type: ${type}`);
    }
    const callout = persistCallout({ ...event, type });
    pushAndBroadcast(callout);

    // Automatically emit a WHALE_ALERT for BUY/SELL >= 10,000 $PQSOL.
    if (
      (type === "BUY" || type === "SELL") &&
      !event._suppressWhale &&
      callout.amountLamports !== null
    ) {
      try {
        const amt = BigInt(callout.amountLamports);
        if (amt >= WHALE_ALERT_THRESHOLD_LAMPORTS) {
          const whale = persistCallout({
            type: "WHALE_ALERT",
            mint: callout.mint,
            actor: callout.actor,
            handle: callout.handle,
            amountLamports: callout.amountLamports,
            payload: { ...callout.payload, side: type },
            createdAt: callout.createdAt,
          });
          pushAndBroadcast(whale);
        }
      } catch {
        /* ignore non-integer amountLamports */
      }
    }

    return callout;
  }

  function listRecent(limit = 50) {
    const n = Math.max(1, Math.min(cap, Math.floor(Number(limit) || 50)));
    return ring.slice(0, n);
  }

  function addSseClient(req, res) {
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.write("retry: 3000\n: connected\n\n");
    sseClients.add(res);

    const cleanup = () => {
      sseClients.delete(res);
    };
    req.on?.("close", cleanup);
    res.on?.("close", cleanup);
    res.on?.("error", cleanup);
    return cleanup;
  }

  function attachPumpCalloutsWs(httpServer, { maxConnections = 200 } = {}) {
    if (!httpServer || typeof httpServer.on !== "function") {
      throw new TypeError("attachPumpCalloutsWs requires an HTTP server");
    }
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    let closed = false;

    const onUpgrade = (req, socket, head) => {
      if (closed) return;
      let pathname = "";
      try {
        pathname = new URL(req.url || "/", "http://localhost").pathname;
      } catch {
        return;
      }
      // Strictly leave /rpc and all other upgrade paths untouched!
      if (pathname !== "/ws/pump") return;

      if (wsClients.size >= maxConnections) {
        try {
          socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {
          /* ignore */
        }
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        if (closed) {
          try {
            ws.close(1001, "server shutting down");
          } catch {
            /* ignore */
          }
          return;
        }
        wsClients.add(ws);
        try {
          ws.send(JSON.stringify({ type: "snapshot", data: listRecent(20) }));
        } catch {
          /* ignore */
        }
        ws.on("message", (msg) => {
          const text = Buffer.isBuffer(msg) ? msg.toString("utf8") : String(msg || "");
          if (text === "ping" || text.includes('"ping"')) {
            try {
              ws.send(JSON.stringify({ type: "pong", ts: now() }));
            } catch {
              /* ignore */
            }
          }
        });
        const cleanup = () => wsClients.delete(ws);
        ws.on("close", cleanup);
        ws.on("error", cleanup);
      });
    };

    httpServer.on("upgrade", onUpgrade);

    function closeAll() {
      if (closed) return;
      closed = true;
      httpServer.off?.("upgrade", onUpgrade);
      httpServer.removeListener?.("upgrade", onUpgrade);
      for (const ws of [...wsClients]) {
        try {
          ws.close(1001, "server shutting down");
        } catch {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
        }
      }
      wsClients.clear();
      try {
        wss.close();
      } catch {
        /* ignore */
      }
    }

    return {
      wss,
      closeAll,
      getStats() {
        return { wsClients: wsClients.size, sseClients: sseClients.size };
      },
    };
  }

  function closeAllClients() {
    for (const res of [...sseClients]) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();
    for (const ws of [...wsClients]) {
      try {
        ws.close(1001, "closing");
      } catch {
        /* ignore */
      }
    }
    wsClients.clear();
  }

  return {
    emitCallout,
    listRecent,
    addSseClient,
    attachPumpCalloutsWs,
    closeAllClients,
    getStats() {
      return {
        buffered: ring.length,
        sseClients: sseClients.size,
        wsClients: wsClients.size,
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* ML-DSA-44 / Ed25519 comment signature verification                  */
/* ------------------------------------------------------------------ */

export function formatCommentMessage({
  mint,
  parentId = 0,
  timestampSec,
  body,
} = {}) {
  return `PQSOL_COMMENT_V1:${mint}:${parentId || 0}:${timestampSec}:${body}`;
}

export function formatLikeMessage({ commentId, timestampSec } = {}) {
  return `PQSOL_LIKE_V1:${commentId}:${timestampSec}`;
}

function verifyEd25519Raw(messageBytes, pubkeyBytes, signatureBytes) {
  if (
    !pubkeyBytes ||
    pubkeyBytes.length !== 32 ||
    !signatureBytes ||
    signatureBytes.length !== 64
  ) {
    return false;
  }
  try {
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, pubkeyBytes]);
    const keyObj = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
    return crypto.verify(null, messageBytes, keyObj, signatureBytes);
  } catch {
    return false;
  }
}

function verifySignedPayload({
  message,
  author,
  timestampSec,
  signingScheme = null,
  typedSignature = null,
  signature = null,
  publicKey = null,
  bump = null,
  nowMs = Date.now(),
  label = "action",
} = {}) {
  const authorPk = toPubkey(author, label === "like" ? "liker" : "author");
  const ts = Number(timestampSec);
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    throw invalid("timestampSec must be a positive integer");
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - ts) > COMMENT_TIMESTAMP_WINDOW_SEC) {
    throw httpError(
      400,
      `${label} timestamp expired or too far in the future (+/-${COMMENT_TIMESTAMP_WINDOW_SEC}s)`,
    );
  }

  const msgBytes = Buffer.from(message, "utf8");
  const reqScheme = signingScheme ? String(signingScheme).trim().toLowerCase() : "";
  const typedBuf = decodeByteInput(typedSignature);
  const sigBuf = decodeByteInput(signature);
  const pkBuf = decodeByteInput(publicKey);

  // 1. Try ML-DSA-44 typed signature (3,734 B)
  if (
    reqScheme !== "ed25519" &&
    typedBuf &&
    typedBuf.length === ML_DSA_44_TYPED_SIGNATURE_BYTES
  ) {
    if (verifyMlDsa44TypedSignature(msgBytes, authorPk, typedBuf)) {
      return {
        ok: true,
        signingScheme: "ml-dsa-44",
        author: authorPk.toBase58(),
        timestampSec: ts,
        signatureB64: typedBuf.subarray(2 + ML_DSA_44_PUBLIC_KEY_BYTES).toString("base64"),
        publicKeyB64: typedBuf.subarray(2, 2 + ML_DSA_44_PUBLIC_KEY_BYTES).toString("base64"),
        bump: typedBuf[1],
      };
    }
    throw httpError(401, "invalid ML-DSA-44 typed signature");
  }

  // 2. Try ML-DSA-44 raw (publicKey 1,312 B + signature 2,420 B)
  if (
    reqScheme !== "ed25519" &&
    pkBuf &&
    pkBuf.length === ML_DSA_44_PUBLIC_KEY_BYTES &&
    sigBuf &&
    sigBuf.length === ML_DSA_44_SIGNATURE_BYTES
  ) {
    const bumpVal =
      bump !== null && bump !== undefined && Number.isInteger(Number(bump))
        ? Number(bump)
        : null;
    if (
      verifyMlDsa44({
        message: msgBytes,
        signature: sigBuf,
        publicKey: pkBuf,
        address: authorPk,
        bump: bumpVal,
      })
    ) {
      return {
        ok: true,
        signingScheme: "ml-dsa-44",
        author: authorPk.toBase58(),
        timestampSec: ts,
        signatureB64: sigBuf.toString("base64"),
        publicKeyB64: pkBuf.toString("base64"),
        bump: bumpVal,
      };
    }
    throw httpError(401, "invalid ML-DSA-44 signature");
  }

  // 3. Try Ed25519 (64-byte sig verified against author's 32-byte key)
  if (reqScheme !== "ml-dsa-44" && sigBuf && sigBuf.length === 64) {
    const edPk = pkBuf && pkBuf.length === 32 ? pkBuf : authorPk.toBuffer();
    if (!Buffer.from(edPk).equals(authorPk.toBuffer())) {
      throw httpError(401, "Ed25519 publicKey does not match signer");
    }
    if (verifyEd25519Raw(msgBytes, edPk, sigBuf)) {
      return {
        ok: true,
        signingScheme: "ed25519",
        author: authorPk.toBase58(),
        timestampSec: ts,
        signatureB64: sigBuf.toString("base64"),
        publicKeyB64: authorPk.toBuffer().toString("base64"),
        bump: null,
      };
    }
    throw httpError(401, "invalid Ed25519 signature");
  }

  throw httpError(401, `missing or invalid ${label} signature`);
}

export function verifyCommentSignature({
  mint,
  parentId = 0,
  timestampSec,
  body,
  author,
  signingScheme = null,
  typedSignature = null,
  signature = null,
  publicKey = null,
  bump = null,
  nowMs = Date.now(),
} = {}) {
  const mintPk = toPubkey(mint, "mint");
  const cleanParent = Number(parentId || 0);
  if (!Number.isSafeInteger(cleanParent) || cleanParent < 0) {
    throw invalid("parentId must be a non-negative integer");
  }
  if (typeof body !== "string") throw invalid("comment body is required");
  const trimmedBody = body.trim();
  if (!trimmedBody.length) throw invalid("comment body cannot be empty");
  if (
    trimmedBody.length > MAX_COMMENT_CHARS ||
    Buffer.byteLength(trimmedBody, "utf8") > MAX_COMMENT_BYTES
  ) {
    throw invalid(`comment body exceeds ${MAX_COMMENT_CHARS} chars`);
  }

  const verified = verifySignedPayload({
    message: formatCommentMessage({
      mint: mintPk.toBase58(),
      parentId: cleanParent,
      timestampSec,
      body: trimmedBody,
    }),
    author,
    timestampSec,
    signingScheme,
    typedSignature,
    signature,
    publicKey,
    bump,
    nowMs,
    label: "comment",
  });

  return {
    ...verified,
    mint: mintPk.toBase58(),
    parentId: cleanParent,
    body: trimmedBody,
  };
}

export function verifyLikeSignature({
  commentId,
  timestampSec,
  liker,
  signingScheme = null,
  typedSignature = null,
  signature = null,
  publicKey = null,
  bump = null,
  nowMs = Date.now(),
} = {}) {
  const id = Number(commentId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw invalid("invalid comment id");
  }
  const verified = verifySignedPayload({
    message: formatLikeMessage({ commentId: id, timestampSec }),
    author: liker,
    timestampSec,
    signingScheme,
    typedSignature,
    signature,
    publicKey,
    bump,
    nowMs,
    label: "like",
  });
  return {
    ...verified,
    commentId: id,
    liker: verified.author,
  };
}

/* ------------------------------------------------------------------ */
/* Helpers for RPC market reads, handles & Express serialization       */
/* ------------------------------------------------------------------ */

async function safeReverseBatch(rpc, namesProgramId, addresses) {
  if (!rpc || !namesProgramId || !Array.isArray(addresses) || !addresses.length) {
    return {};
  }
  const unique = [...new Set(addresses.filter(Boolean))].slice(0, REVERSE_BATCH_MAX);
  if (!unique.length) return {};
  try {
    return await reverseResolveBatch(rpc, namesProgramId, unique);
  } catch {
    return {};
  }
}

async function fetchCurveMarkets(rpc, ammProgramId, graduationTargetLamports = GRADUATION_THRESHOLD_LAMPORTS) {
  if (!rpc || !ammProgramId || typeof rpc.getProgramAccounts !== "function") return [];
  const pid = toPubkey(ammProgramId);
  const filters = [{ memcmp: { offset: 0, bytes: base58Encode(POOL_DISCRIMINATOR) } }];
  const rows = (await rpc.getProgramAccounts(pid, { filters })) || [];
  let gradTarget = BigInt(graduationTargetLamports);
  try {
    if (typeof rpc.getAccountInfo === "function") {
      const cfgInfo = await rpc.getAccountInfo(deriveMarketConfigPda(pid));
      if (cfgInfo?.data) {
        const cfg = decodeMarketConfig(cfgInfo.data);
        if (BigInt(cfg.graduationEdgeLamports) > 0n) {
          gradTarget = BigInt(cfg.graduationEdgeLamports);
        }
      }
    }
  } catch {
    /* use default 500k PQSOL */
  }
  const out = [];
  for (const row of rows) {
    try {
      const decoded = decodePool(row.account?.data);
      const realEdge = BigInt(decoded.realEdgeReserves);
      const volEdge = BigInt(decoded.volumeEdge);
      const graduated = Boolean(decoded.graduated);
      const gradPct =
        gradTarget > 0n
          ? Math.min(100, Math.max(0, (Number(realEdge) / Number(gradTarget)) * 100))
          : 0;
      const kothPct = Math.min(
        100,
        Math.max(0, (Number(realEdge) / Number(KOTH_THRESHOLD_LAMPORTS)) * 100),
      );
      out.push({
        pool: row.pubkey?.toBase58?.() || String(row.pubkey),
        mint: decoded.mint,
        creator: decoded.creator,
        tokenVault: decoded.tokenVault,
        edgeVault: decoded.edgeVault,
        name: decoded.name || "",
        symbol: decoded.symbol || "",
        uri: decoded.uri || "",
        graduated,
        realEdgeReserves: realEdge.toString(),
        realEdgePqsol: Number(realEdge) / 1e9,
        realTokenReserves: BigInt(decoded.realTokenReserves).toString(),
        totalSupply: BigInt(decoded.totalSupply).toString(),
        volumeEdge: volEdge.toString(),
        volumePqsol: Number(volEdge) / 1e9,
        tradeCount: Number(decoded.tradeCount),
        createdSlot: Number(decoded.createdSlot),
        graduatedSlot: Number(decoded.graduatedSlot),
        graduationPct: Number(gradPct.toFixed(4)),
        kothPct: Number(kothPct.toFixed(4)),
        isKothEligible: !graduated && realEdge >= KOTH_THRESHOLD_LAMPORTS,
      });
    } catch {
      /* skip malformed pool accounts */
    }
  }
  return out;
}

function toLamportsBigInt(rawLamports, fallbackValue, { isPqsolNumber = false } = {}) {
  if (rawLamports !== undefined && rawLamports !== null && rawLamports !== "") {
    if (typeof rawLamports === "bigint") return rawLamports >= 0n ? rawLamports : 0n;
    const s = String(rawLamports).trim();
    if (/^\d+$/.test(s)) return BigInt(s);
    const n = Number(s);
    if (Number.isFinite(n) && n >= 0) return BigInt(Math.round(n * 1e9));
  }
  if (fallbackValue === undefined || fallbackValue === null || fallbackValue === "") {
    return 0n;
  }
  if (typeof fallbackValue === "bigint") {
    return fallbackValue >= 0n ? fallbackValue : 0n;
  }
  if (typeof fallbackValue === "number") {
    if (!Number.isFinite(fallbackValue) || fallbackValue < 0) return 0n;
    if (isPqsolNumber || !Number.isInteger(fallbackValue)) {
      return BigInt(Math.round(fallbackValue * 1e9));
    }
    return BigInt(fallbackValue);
  }
  const s = String(fallbackValue).trim();
  if (/^\d+$/.test(s)) {
    return BigInt(s);
  }
  const n = Number(s);
  if (Number.isFinite(n) && n >= 0) {
    return BigInt(Math.round(n * 1e9));
  }
  return 0n;
}

function normalizeMarketEntry(m) {
  // `markets.js:buildMarket` outputs PQSOL floats (`realEdgeReserves: 0.99`)
  // alongside `poolPda`, `tokenVaultPda`, `edgeVaultPda`, `graduationProgressPct`.
  const fromMarketsJs = typeof m.poolPda === "string" && !m.pool;
  const realEdge = toLamportsBigInt(
    m.realEdgeReservesLamports ?? m.realEdgeLamports,
    m.realEdgeReserves,
    { isPqsolNumber: fromMarketsJs },
  );
  const volEdge = toLamportsBigInt(
    m.volumeEdgeLamports ?? m.volumeLamports,
    m.volumeEdge,
    { isPqsolNumber: fromMarketsJs },
  );
  const graduated = Boolean(m.graduated);
  const gradTarget = GRADUATION_THRESHOLD_LAMPORTS;
  const gradPctRaw = m.graduationPct ?? m.graduationProgressPct;
  const gradPct =
    gradPctRaw !== undefined && gradPctRaw !== null
      ? Number(gradPctRaw)
      : Math.min(100, Math.max(0, (Number(realEdge) / Number(gradTarget)) * 100));
  const kothPct =
    m.kothPct !== undefined && m.kothPct !== null
      ? Number(m.kothPct)
      : Math.min(100, Math.max(0, (Number(realEdge) / Number(KOTH_THRESHOLD_LAMPORTS)) * 100));
  return {
    pool: m.pool || m.poolPda || null,
    mint: m.mint,
    creator: m.creator,
    tokenVault: m.tokenVault || m.tokenVaultPda || null,
    edgeVault: m.edgeVault || m.edgeVaultPda || null,
    name: m.name || "",
    symbol: m.symbol || "",
    uri: m.uri || "",
    graduated,
    realEdgeReserves: realEdge.toString(),
    realEdgePqsol: Number(realEdge) / 1e9,
    realTokenReserves: String(m.realTokenReserves ?? 0),
    totalSupply: String(m.totalSupply ?? "1000000000000000"),
    volumeEdge: volEdge.toString(),
    volumePqsol: Number(volEdge) / 1e9,
    tradeCount: Number(m.tradeCount ?? 0),
    createdSlot: Number(m.createdSlot ?? 0),
    graduatedSlot: Number(m.graduatedSlot ?? 0),
    graduationPct: Number(gradPct.toFixed(4)),
    kothPct: Number(kothPct.toFixed(4)),
    isKothEligible: !graduated && realEdge >= KOTH_THRESHOLD_LAMPORTS,
  };
}

function serializeInstruction(action, tag, ix) {
  return {
    action,
    tag,
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    dataBase64: Buffer.from(ix.data).toString("base64"),
    dataHex: Buffer.from(ix.data).toString("hex"),
    dataLength: ix.data.length,
  };
}

function mapCommentRow(row, handleMap = {}) {
  return {
    id: Number(row.id),
    mint: row.mint,
    parentId: row.parent_id ? Number(row.parent_id) : null,
    author: row.author,
    handle: handleMap[row.author] || row.handle || null,
    body: row.body,
    signingScheme: row.signing_scheme,
    timestampSec: Number(row.timestamp_sec),
    likesCount: Number(row.likes_count || 0),
    createdAt: Number(row.created_at),
  };
}

/* ------------------------------------------------------------------ */
/* Express router factory                                              */
/* ------------------------------------------------------------------ */

export function createPumpSocialRouter({
  rpc = null,
  db = null,
  ammProgramId = null,
  namesProgramId = null,
  calloutsHub = null,
  listMarkets = null,
  now = () => Date.now(),
} = {}) {
  const conn = ensurePumpSocialSchema(db);
  const hub = calloutsHub || createPumpCalloutsHub({ db: conn, now });
  const router = express.Router();

  async function loadAllMarkets() {
    if (typeof listMarkets === "function") {
      const items = (await listMarkets()) || [];
      return items.map(normalizeMarketEntry);
    }
    return fetchCurveMarkets(rpc, ammProgramId);
  }

  function commentCountsByMint() {
    const map = new Map();
    if (!conn) return map;
    try {
      const rows = conn
        .prepare("SELECT mint, COUNT(*) AS c FROM pump_comments GROUP BY mint")
        .all();
      for (const r of rows) map.set(r.mint, Number(r.c));
    } catch {
      /* ignore */
    }
    return map;
  }

  function requireSocialDb() {
    if (!conn) throw httpError(503, "SQLite database unavailable for social features");
    return conn;
  }

  /* ---- Callouts & SSE stream ---- */

  router.get("/api/pump/callouts", (req, res) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 50) || 50));
    const callouts = hub.listRecent(limit);
    res.json({ count: callouts.length, callouts });
  });

  router.get("/api/pump/stream", (req, res) => {
    hub.addSseClient(req, res);
  });

  /* ---- Comments & likes ---- */

  router.get(
    "/api/pump/comments/:mint",
    wrap(async (req, res) => {
      const socialDb = requireSocialDb();
      const mint = toPubkey(req.params.mint, "mint").toBase58();
      const limit = Math.max(1, Math.min(200, Number(req.query.limit ?? 50) || 50));
      const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
      const rows = socialDb
        .prepare(
          "SELECT * FROM pump_comments WHERE mint = ? ORDER BY id DESC LIMIT ? OFFSET ?",
        )
        .all(mint, limit, offset);
      const handles = await safeReverseBatch(
        rpc,
        namesProgramId,
        rows.map((r) => r.author),
      );
      const comments = rows.map((r) => mapCommentRow(r, handles));
      const totalRow = socialDb
        .prepare("SELECT COUNT(*) AS c FROM pump_comments WHERE mint = ?")
        .get(mint);
      res.json({ mint, total: Number(totalRow?.c ?? comments.length), count: comments.length, comments });
    }),
  );

  router.post(
    "/api/pump/comments/:mint",
    express.json({ limit: "64kb" }),
    wrap(async (req, res) => {
      const socialDb = requireSocialDb();
      const mint = toPubkey(req.params.mint, "mint").toBase58();
      const body = req.body && typeof req.body === "object" ? req.body : {};

      const verified = verifyCommentSignature({
        mint,
        parentId: body.parentId ?? body.parent_id ?? 0,
        timestampSec: body.timestampSec ?? body.timestamp_sec ?? body.timestamp,
        body: body.body,
        author: body.author,
        signingScheme: body.signingScheme ?? body.scheme ?? null,
        typedSignature:
          body.typedSignature ??
          body.typedSignatureBase64 ??
          body.typedSignatureB64 ??
          null,
        signature:
          body.signature ?? body.signatureBase64 ?? body.signatureB64 ?? null,
        publicKey:
          body.publicKey ?? body.publicKeyBase64 ?? body.publicKeyB64 ?? null,
        bump: body.bump ?? null,
        nowMs: now(),
      });

      if (verified.parentId > 0) {
        const parent = socialDb
          .prepare("SELECT id, mint FROM pump_comments WHERE id = ?")
          .get(verified.parentId);
        if (!parent) throw httpError(404, "parent comment not found");
        if (parent.mint !== mint) {
          throw httpError(400, "parent comment belongs to a different mint");
        }
      }

      const handles = await safeReverseBatch(rpc, namesProgramId, [verified.author]);
      const handle = handles[verified.author] || null;
      const createdAt = now();

      const info = socialDb
        .prepare(
          `INSERT INTO pump_comments
            (mint, parent_id, author, body, signing_scheme, signature_b64, public_key_b64, bump, timestamp_sec, likes_count, handle, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          mint,
          verified.parentId > 0 ? verified.parentId : null,
          verified.author,
          verified.body,
          verified.signingScheme,
          verified.signatureB64,
          verified.publicKeyB64,
          verified.bump,
          verified.timestampSec,
          handle,
          createdAt,
        );

      const comment = {
        id: Number(info.lastInsertRowid),
        mint,
        parentId: verified.parentId > 0 ? verified.parentId : null,
        author: verified.author,
        handle,
        body: verified.body,
        signingScheme: verified.signingScheme,
        timestampSec: verified.timestampSec,
        likesCount: 0,
        createdAt,
      };

      hub.emitCallout({
        type: "NEW_COMMENT",
        mint,
        actor: verified.author,
        handle,
        payload: {
          commentId: comment.id,
          parentId: comment.parentId,
          snippet: comment.body.slice(0, 120),
          signingScheme: comment.signingScheme,
        },
        createdAt,
      });

      res.status(201).json({ comment });
    }),
  );

  router.post(
    "/api/pump/comments/:id/like",
    express.json({ limit: "64kb" }),
    wrap(async (req, res) => {
      const socialDb = requireSocialDb();
      const commentId = Number(req.params.id);
      if (!Number.isSafeInteger(commentId) || commentId <= 0) {
        throw invalid("invalid comment id");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const verified = verifyLikeSignature({
        commentId,
        timestampSec: body.timestampSec ?? body.timestamp_sec ?? body.timestamp,
        liker: body.liker ?? body.author,
        signingScheme: body.signingScheme ?? body.scheme ?? null,
        typedSignature:
          body.typedSignature ??
          body.typedSignatureBase64 ??
          body.typedSignatureB64 ??
          null,
        signature:
          body.signature ?? body.signatureBase64 ?? body.signatureB64 ?? null,
        publicKey:
          body.publicKey ?? body.publicKeyBase64 ?? body.publicKeyB64 ?? null,
        bump: body.bump ?? null,
        nowMs: now(),
      });
      const liker = verified.liker;
      const comment = socialDb
        .prepare("SELECT id, likes_count FROM pump_comments WHERE id = ?")
        .get(commentId);
      if (!comment) throw httpError(404, "comment not found");

      const existing = socialDb
        .prepare(
          "SELECT 1 FROM pump_comment_likes WHERE comment_id = ? AND liker = ?",
        )
        .get(commentId, liker);

      let liked;
      if (existing) {
        socialDb
          .prepare(
            "DELETE FROM pump_comment_likes WHERE comment_id = ? AND liker = ?",
          )
          .run(commentId, liker);
        liked = false;
      } else {
        socialDb
          .prepare(
            "INSERT INTO pump_comment_likes (comment_id, liker, created_at) VALUES (?, ?, ?)",
          )
          .run(commentId, liker, now());
        liked = true;
      }
      const countRow = socialDb
        .prepare(
          "SELECT COUNT(*) AS c FROM pump_comment_likes WHERE comment_id = ?",
        )
        .get(commentId);
      const likesCount = Number(countRow?.c ?? 0);
      socialDb
        .prepare("UPDATE pump_comments SET likes_count = ? WHERE id = ?")
        .run(likesCount, commentId);

      res.json({
        commentId,
        liker,
        liked,
        likesCount,
        signingScheme: verified.signingScheme,
      });
    }),
  );

  /* ---- King of the Hill & Trending ---- */

  router.get(
    "/api/pump/koth",
    wrap(async (_req, res) => {
      const markets = await loadAllMarkets();
      const active = markets
        .filter((m) => !m.graduated)
        .sort((a, b) => {
          const diff = BigInt(b.realEdgeReserves) - BigInt(a.realEdgeReserves);
          if (diff !== 0n) return diff > 0n ? 1 : -1;
          const vDiff = BigInt(b.volumeEdge) - BigInt(a.volumeEdge);
          if (vDiff !== 0n) return vDiff > 0n ? 1 : -1;
          return b.tradeCount - a.tradeCount;
        });
      const crown = active[0] || null;
      if (crown) {
        const handles = await safeReverseBatch(rpc, namesProgramId, [crown.creator]);
        crown.creatorHandle = handles[crown.creator] || null;
      }
      res.json({
        koth: crown,
        kothThresholdLamports: KOTH_THRESHOLD_LAMPORTS.toString(),
        kothThresholdPqsol: Number(KOTH_THRESHOLD_LAMPORTS / LAMPORTS_PER_PQSOL),
        graduationThresholdLamports: GRADUATION_THRESHOLD_LAMPORTS.toString(),
        graduationThresholdPqsol: Number(GRADUATION_THRESHOLD_LAMPORTS / LAMPORTS_PER_PQSOL),
        updatedAt: now(),
      });
    }),
  );

  router.get(
    "/api/pump/trending",
    wrap(async (req, res) => {
      const tab = String(req.query.tab || "trending").trim().toLowerCase();
      const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 30) || 30));
      const all = await loadAllMarkets();
      const commentsMap = commentCountsByMint();

      const scored = all.map((m) => {
        const commentCount = commentsMap.get(m.mint) || 0;
        const trendingScore = Number(
          (
            m.volumePqsol * 2 +
            m.tradeCount * 10 +
            m.graduationPct * 5 +
            commentCount * 3
          ).toFixed(4),
        );
        return { ...m, commentCount, trendingScore };
      });

      let filtered;
      switch (tab) {
        case "koth":
          filtered = scored
            .filter((m) => !m.graduated)
            .sort((a, b) => {
              const d = BigInt(b.realEdgeReserves) - BigInt(a.realEdgeReserves);
              if (d !== 0n) return d > 0n ? 1 : -1;
              return b.trendingScore - a.trendingScore;
            });
          break;
        case "graduating":
          filtered = scored
            .filter((m) => !m.graduated && BigInt(m.realEdgeReserves) > 0n)
            .sort((a, b) => b.graduationPct - a.graduationPct);
          break;
        case "graduated":
          filtered = scored
            .filter((m) => m.graduated)
            .sort(
              (a, b) =>
                b.graduatedSlot - a.graduatedSlot || b.volumePqsol - a.volumePqsol,
            );
          break;
        case "new":
          filtered = scored.sort((a, b) => b.createdSlot - a.createdSlot);
          break;
        case "trending":
        default:
          filtered = scored.sort((a, b) => b.trendingScore - a.trendingScore);
          break;
      }

      const slice = filtered.slice(0, limit);
      const handles = await safeReverseBatch(
        rpc,
        namesProgramId,
        slice.map((m) => m.creator),
      );
      const markets = slice.map((m) => ({
        ...m,
        creatorHandle: handles[m.creator] || null,
      }));
      res.json({ tab, count: markets.length, total: filtered.length, markets });
    }),
  );

  /* ---- Holders & dev holding % ---- */

  router.get(
    "/api/pump/holders/:mint",
    wrap(async (req, res) => {
      if (!rpc || typeof rpc.getTokenLargestAccounts !== "function") {
        throw httpError(503, "RPC getTokenLargestAccounts unavailable");
      }
      const mintPk = toPubkey(req.params.mint, "mint");
      const mint = mintPk.toBase58();

      let pool = null;
      if (ammProgramId && typeof rpc.getAccountInfo === "function") {
        try {
          const poolInfo = await rpc.getAccountInfo(derivePoolPda(ammProgramId, mintPk));
          if (poolInfo?.data) pool = decodePool(poolInfo.data);
        } catch {
          pool = null;
        }
      }

      const largestRes = await rpc.getTokenLargestAccounts(mintPk);
      const rawHolders = Array.isArray(largestRes?.value)
        ? largestRes.value
        : Array.isArray(largestRes)
          ? largestRes
          : [];

      const totalSupply = pool
        ? BigInt(pool.totalSupply)
        : rawHolders.reduce((acc, h) => acc + BigInt(h.amount || 0), 0n);

      const devTokPda =
        pool && ammProgramId
          ? derivePqCreatorTokPda(ammProgramId, pool.creator, mintPk).toBase58()
          : null;

      // Resolve SPL TokenAccount owners when not provided by RPC.
      const ownerByTokenAcct = new Map();
      const missingOwnerKeys = [];
      for (const h of rawHolders) {
        const addr = String(h.address?.toBase58?.() || h.address);
        if (h.owner) {
          ownerByTokenAcct.set(addr, String(h.owner?.toBase58?.() || h.owner));
        } else {
          missingOwnerKeys.push(addr);
        }
      }
      if (missingOwnerKeys.length && typeof rpc.getMultipleAccountsInfo === "function") {
        try {
          const infos = await rpc.getMultipleAccountsInfo(
            missingOwnerKeys.map((a) => new PublicKey(a)),
          );
          for (let i = 0; i < missingOwnerKeys.length; i += 1) {
            const d = infos?.[i]?.data;
            if (!d) continue;
            const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
            if (buf.length >= 64) {
              ownerByTokenAcct.set(
                missingOwnerKeys[i],
                new PublicKey(buf.subarray(32, 64)).toBase58(),
              );
            }
          }
        } catch {
          /* owner lookup is best-effort */
        }
      }

      let curveAmount = 0n;
      let devAmount = 0n;
      const nonCurveAmounts = [];
      const holders = rawHolders.map((h) => {
        const address = String(h.address?.toBase58?.() || h.address);
        const amount = BigInt(h.amount || 0);
        const owner = ownerByTokenAcct.get(address) || null;
        const isBondingCurve =
          Boolean(pool && (address === pool.tokenVault || owner === pool.tokenVault));
        const isDev =
          Boolean(
            pool &&
              !isBondingCurve &&
              (owner === pool.creator ||
                address === pool.creator ||
                (devTokPda && address === devTokPda)),
          );
        if (isBondingCurve) curveAmount += amount;
        else nonCurveAmounts.push(amount);
        if (isDev) devAmount += amount;
        const pct =
          totalSupply > 0n
            ? Number(((Number(amount) / Number(totalSupply)) * 100).toFixed(4))
            : 0;
        return {
          address,
          owner,
          amount: amount.toString(),
          decimals: Number(h.decimals ?? pool?.decimals ?? 6),
          pct,
          isBondingCurve,
          isDev,
        };
      });

      // Fallback bonding curve reserve from on-chain pool state if vault wasn't in largest accounts.
      if (curveAmount === 0n && pool) {
        curveAmount = BigInt(pool.realTokenReserves || 0);
      }

      const top10Amount = nonCurveAmounts
        .sort((a, b) => (b > a ? 1 : b < a ? -1 : 0))
        .slice(0, 10)
        .reduce((acc, v) => acc + v, 0n);

      const pctOf = (amt) =>
        totalSupply > 0n
          ? Number(((Number(amt) / Number(totalSupply)) * 100).toFixed(4))
          : 0;

      const lookupAddrs = holders.map((h) => h.owner || h.address);
      if (pool?.creator) lookupAddrs.push(pool.creator);
      const handles = await safeReverseBatch(rpc, namesProgramId, lookupAddrs);

      const annotated = holders.map((h) => ({
        ...h,
        handle: handles[h.owner || h.address] || null,
      }));

      res.json({
        mint,
        creator: pool?.creator || null,
        creatorHandle: pool?.creator ? handles[pool.creator] || null : null,
        totalSupply: totalSupply.toString(),
        bondingCurvePct: pctOf(curveAmount),
        devHoldingPct: pctOf(devAmount),
        top10Pct: pctOf(top10Amount),
        holders: annotated,
      });
    }),
  );

  /* ---- Creator profile ---- */

  router.get(
    "/api/pump/profile/:address",
    wrap(async (req, res) => {
      const addrPk = toPubkey(req.params.address, "address");
      const address = addrPk.toBase58();

      let handle = null;
      let snsProfile = null;
      if (namesProgramId && rpc) {
        const map = await safeReverseBatch(rpc, namesProgramId, [address]);
        handle = map[address] || null;
        if (handle) {
          try {
            snsProfile = await resolvePqProfile(rpc, namesProgramId, handle);
          } catch {
            snsProfile = null;
          }
        }
      }

      const allMarkets = await loadAllMarkets();
      const coinsCreated = allMarkets.filter((m) => m.creator === address);

      let commentsPosted = [];
      let commentsCount = 0;
      let likesReceived = 0;
      if (conn) {
        const commentRows = conn
          .prepare(
            "SELECT * FROM pump_comments WHERE author = ? ORDER BY id DESC LIMIT 50",
          )
          .all(address);
        commentsPosted = commentRows.map((r) =>
          mapCommentRow(r, handle ? { [address]: handle } : {}),
        );
        const countRow = conn
          .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(likes_count), 0) AS likes FROM pump_comments WHERE author = ?")
          .get(address);
        commentsCount = Number(countRow?.c ?? 0);
        likesReceived = Number(countRow?.likes ?? 0);
      }

      let accruedCreatorFeesLamports = "0";
      let creatorVaultPda = null;
      let cashbackLamports = "0";
      let cashbackPda = null;
      if (ammProgramId) {
        creatorVaultPda = deriveCreatorVaultPda(ammProgramId, addrPk).toBase58();
        cashbackPda = deriveCashbackPda(ammProgramId, addrPk).toBase58();
        if (rpc && typeof rpc.getAccountInfo === "function") {
          try {
            const [cvInfo, cbInfo] = await Promise.all([
              rpc.getAccountInfo(new PublicKey(creatorVaultPda)),
              rpc.getAccountInfo(new PublicKey(cashbackPda)),
            ]);
            accruedCreatorFeesLamports = String(BigInt(cvInfo?.lamports ?? 0));
            cashbackLamports = String(BigInt(cbInfo?.lamports ?? 0));
          } catch {
            /* best effort */
          }
        }
      }

      res.json({
        address,
        handle,
        snsProfile,
        coinsCreatedCount: coinsCreated.length,
        coinsCreated,
        commentsCount,
        likesReceived,
        commentsPosted,
        accruedCreatorFees: {
          vaultPda: creatorVaultPda,
          lamports: accruedCreatorFeesLamports,
          pqsol: lamportsToPqsol(accruedCreatorFeesLamports),
        },
        cashback: {
          vaultPda: cashbackPda,
          lamports: cashbackLamports,
          pqsol: lamportsToPqsol(cashbackLamports),
        },
      });
    }),
  );

  /* ---- Holder Rewards & Volume Incentives ---- */

  router.get(
    "/api/pump/holder-rewards/:mint",
    wrap(async (req, res) => {
      if (!ammProgramId) {
        throw httpError(503, "edge-amm programId is not configured");
      }
      const mintPk = toPubkey(req.params.mint, "mint");
      const mint = mintPk.toBase58();
      const poolPda = derivePoolPda(ammProgramId, mintPk);
      const vaultPda = deriveHolderRewardsVaultPda(ammProgramId, poolPda);

      let pool = null;
      let vaultLamports = 0n;
      let holderRewardsActive = false;
      if (rpc && typeof rpc.getAccountInfo === "function") {
        const [poolInfo, vaultInfo] = await Promise.all([
          rpc.getAccountInfo(poolPda),
          rpc.getAccountInfo(vaultPda),
        ]);
        if (poolInfo?.data) {
          pool = decodePool(poolInfo.data);
          const rawBuf = Buffer.isBuffer(poolInfo.data)
            ? poolInfo.data
            : Buffer.from(poolInfo.data);
          if (rawBuf.length >= 396) {
            holderRewardsActive = rawBuf[392] !== 0; // Pool.pad[6]
          }
        }
        vaultLamports = BigInt(vaultInfo?.lamports ?? 0);
      }

      let rawHolders = [];
      if (rpc && typeof rpc.getTokenLargestAccounts === "function") {
        const largestRes = await rpc.getTokenLargestAccounts(mintPk);
        rawHolders = Array.isArray(largestRes?.value)
          ? largestRes.value
          : Array.isArray(largestRes)
            ? largestRes
            : [];
      }

      const ownerByTokenAcct = new Map();
      const missingOwnerKeys = [];
      for (const h of rawHolders) {
        const addr = String(h.address?.toBase58?.() || h.address);
        if (h.owner) ownerByTokenAcct.set(addr, String(h.owner?.toBase58?.() || h.owner));
        else missingOwnerKeys.push(addr);
      }
      if (missingOwnerKeys.length && rpc && typeof rpc.getMultipleAccountsInfo === "function") {
        try {
          const infos = await rpc.getMultipleAccountsInfo(
            missingOwnerKeys.map((a) => new PublicKey(a)),
          );
          for (let i = 0; i < missingOwnerKeys.length; i += 1) {
            const d = infos?.[i]?.data;
            if (!d) continue;
            const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
            if (buf.length >= 64) {
              ownerByTokenAcct.set(
                missingOwnerKeys[i],
                new PublicKey(buf.subarray(32, 64)).toBase58(),
              );
            }
          }
        } catch {
          /* best effort */
        }
      }

      const normalizedHolders = rawHolders.map((h) => {
        const address = String(h.address?.toBase58?.() || h.address);
        const owner = ownerByTokenAcct.get(address) || address;
        const isBondingCurve = Boolean(
          pool && (address === pool.tokenVault || owner === pool.tokenVault),
        );
        return { address, owner, amount: String(h.amount || 0), isBondingCurve };
      });
      const shares = computeProRataHolderShares(normalizedHolders, MAX_HOLDER_REWARD_RECIPIENTS);
      const handles = await safeReverseBatch(
        rpc,
        namesProgramId,
        shares.map((s) => s.wallet),
      );
      const distributableLamports =
        vaultLamports > SYSTEM_RENT_MIN_LAMPORTS
          ? vaultLamports - SYSTEM_RENT_MIN_LAMPORTS
          : 0n;

      res.json({
        mint,
        poolPda: poolPda.toBase58(),
        holderRewardsVaultPda: vaultPda.toBase58(),
        holderRewardsActive,
        vaultLamports: vaultLamports.toString(),
        rentReserveLamports: SYSTEM_RENT_MIN_LAMPORTS.toString(),
        distributableLamports: distributableLamports.toString(),
        distributablePqsol: lamportsToPqsol(distributableLamports),
        eligibleCount: shares.length,
        recipients: shares.map((s) => ({
          ...s,
          handle: handles[s.wallet] || null,
        })),
      });
    }),
  );

  router.get(
    "/api/pump/volume-incentives/:address",
    wrap(async (req, res) => {
      if (!ammProgramId) {
        throw httpError(503, "edge-amm programId is not configured");
      }
      const traderPk = toPubkey(req.params.address, "address");
      const accumulatorPda = deriveUserVolumePda(ammProgramId, traderPk);
      const incentiveVaultPda = deriveIncentiveVaultPda(ammProgramId, traderPk);

      let acc = null;
      let vaultLamports = 0n;
      if (rpc && typeof rpc.getAccountInfo === "function") {
        const [accInfo, vaultInfo] = await Promise.all([
          rpc.getAccountInfo(accumulatorPda),
          rpc.getAccountInfo(incentiveVaultPda),
        ]);
        if (accInfo?.data) {
          try {
            acc = decodeUserVolumeAccumulator(accInfo.data);
          } catch {
            acc = null;
          }
        }
        vaultLamports = BigInt(vaultInfo?.lamports ?? 0);
      }

      const claimableAboveRent =
        vaultLamports > SYSTEM_RENT_MIN_LAMPORTS
          ? vaultLamports - SYSTEM_RENT_MIN_LAMPORTS
          : 0n;

      res.json({
        trader: traderPk.toBase58(),
        accumulatorPda: accumulatorPda.toBase58(),
        incentiveVaultPda: incentiveVaultPda.toBase58(),
        initialized: Boolean(acc),
        totalVolumeLamports: acc ? acc.totalVolume.toString() : "0",
        totalVolumePqsol: acc ? lamportsToPqsol(acc.totalVolume) : 0,
        totalClaimedLamports: acc ? acc.totalClaimed.toString() : "0",
        totalClaimedPqsol: acc ? lamportsToPqsol(acc.totalClaimed) : 0,
        claimableLamports: acc ? acc.claimableLamports.toString() : "0",
        vaultLamports: vaultLamports.toString(),
        claimableAboveRentLamports: claimableAboveRent.toString(),
        claimableAboveRentPqsol: lamportsToPqsol(claimableAboveRent),
        lastSlot: acc ? acc.lastSlot.toString() : "0",
      });
    }),
  );

  /* ---- Instruction builders for Tags 14..=22 ---- */

  router.post(
    "/api/pump/build/:action",
    express.json({ limit: "32kb" }),
    wrap(async (req, res) => {
      if (!ammProgramId) {
        throw httpError(503, "edge-amm programId is not configured");
      }
      const action = String(req.params.action || "").trim().toLowerCase();
      const body = req.body && typeof req.body === "object" ? req.body : {};

      let ix;
      let tag;
      switch (action) {
        case "set-fee-sharing":
          tag = PQ_SOCIAL_TAGS.SET_CREATOR_FEE_SHARING;
          ix = buildSetCreatorFeeSharingIx({ programId: ammProgramId, ...body });
          break;
        case "distribute-fee-sharing":
          tag = PQ_SOCIAL_TAGS.DISTRIBUTE_SHARED_CREATOR_FEES;
          ix = buildDistributeSharedCreatorFeesIx({
            programId: ammProgramId,
            ...body,
          });
          break;
        case "claim-cashback":
          tag = PQ_SOCIAL_TAGS.ACCRUE_OR_CLAIM_CASHBACK;
          ix = buildAccrueOrClaimCashbackIx({
            programId: ammProgramId,
            mode: body.mode ?? 1,
            funder: body.funder ?? null,
            trader: body.trader,
            amountLamports: body.amountLamports ?? 0n,
          });
          break;
        case "accrue-cashback":
          tag = PQ_SOCIAL_TAGS.ACCRUE_OR_CLAIM_CASHBACK;
          ix = buildAccrueOrClaimCashbackIx({
            programId: ammProgramId,
            mode: 0,
            funder: body.funder,
            trader: body.trader,
            amountLamports: body.amountLamports,
          });
          break;
        case "configure-block0-tax":
          tag = PQ_SOCIAL_TAGS.CONFIGURE_BLOCK0_TAX;
          ix = buildConfigureBlock0TaxIx({ programId: ammProgramId, ...body });
          break;
        case "transfer-fee-authority":
          tag = PQ_SOCIAL_TAGS.TRANSFER_FEE_AUTHORITY;
          ix = buildTransferFeeAuthorityIx({ programId: ammProgramId, ...body });
          break;
        case "revoke-fee-authority":
          tag = PQ_SOCIAL_TAGS.TRANSFER_FEE_AUTHORITY;
          ix = buildTransferFeeAuthorityIx({
            programId: ammProgramId,
            authority: body.authority,
            pool: body.pool,
            newAuthority: DEFAULT_PUBKEY,
            feeSharePda: body.feeSharePda ?? null,
            creatorFeePda: body.creatorFeePda ?? null,
          });
          break;
        case "enable-holder-rewards":
          tag = PQ_SOCIAL_TAGS.ENABLE_HOLDER_REWARDS;
          ix = buildEnableHolderRewardsIx({ programId: ammProgramId, ...body });
          break;
        case "distribute-holder-rewards":
          tag = PQ_SOCIAL_TAGS.DISTRIBUTE_HOLDER_REWARDS;
          ix = buildDistributeHolderRewardsIx({ programId: ammProgramId, ...body });
          break;
        case "sync-volume-incentives":
          tag = PQ_SOCIAL_TAGS.INIT_OR_SYNC_VOLUME_ACCUMULATOR;
          ix = buildInitOrSyncVolumeIx({ programId: ammProgramId, ...body });
          break;
        case "claim-volume-incentives":
          tag = PQ_SOCIAL_TAGS.CLAIM_VOLUME_INCENTIVES;
          ix = buildClaimVolumeIncentivesIx({ programId: ammProgramId, ...body });
          break;
        default:
          throw httpError(400, `unknown pump build action: ${action}`);
      }
      res.json(serializeInstruction(action, tag, ix));
    }),
  );

  router.use((err, _req, res, _next) => {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    res.status(status).json({ error: err?.message || "internal error" });
  });

  return router;
}
