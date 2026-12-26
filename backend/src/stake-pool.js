import express from "express";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  buildSignedV2Transaction,
} from "./pq.js";
import { httpError, parseU64, toPublicKey, wrap } from "./util.js";

/*
 * `pq-stake-pool` (`stPQSOL`): Post-quantum Liquid Staking Pool modeled 1:1 on
 * `solana-program/stake-pool` & Marinade, built natively for Agave 5 SBPFv3
 * and 1-signer SIMD-0759 ML-DSA-44 transactions.
 *
 * Byte layouts, seeds, discriminators, tags, and u128 math match
 * `programs/pq-stake-pool/src/{state.rs,lib.rs}` byte for byte.
 */

export const SEED_PREFIX = Buffer.from("pq-stake-pool", "utf8");
export const SEED_CONFIG = Buffer.from("config", "utf8");
export const SEED_MINT = Buffer.from("mint", "utf8");
export const SEED_RESERVE = Buffer.from("reserve", "utf8");
export const SEED_TICKET = Buffer.from("ticket", "utf8");
export const SEED_VALIDATORS = Buffer.from("validators", "utf8");
export const SEED_VSTAKE = Buffer.from("vstake", "utf8");
export const SEED_TRANSIENT = Buffer.from("transient", "utf8");
export const SEED_STAKER = Buffer.from("staker", "utf8");

export const DISC_CONFIG = Buffer.from("PQSTKP01", "ascii");
export const DISC_TICKET = Buffer.from("PQSTKT01", "ascii");
export const DISC_VALIDATOR_LIST = Buffer.from("PQSTKV01", "ascii");
export const DISC_STAKER_ROLE = Buffer.from("PQSTKR01", "ascii");

export const CONFIG_SIZE = 240;
export const TICKET_SIZE = 105;
export const STAKER_ROLE_SIZE = 48;
export const MAX_VALIDATORS = 32;
export const VALIDATOR_ENTRY_SIZE = 96;
export const VALIDATOR_LIST_HEADER_SIZE = 16;
export const VALIDATOR_LIST_SIZE =
  VALIDATOR_LIST_HEADER_SIZE + MAX_VALIDATORS * VALIDATOR_ENTRY_SIZE; // 3088 bytes
export const STAKE_ACCOUNT_SPACE = 200;

export const VALIDATOR_STATUS = Object.freeze({
  ACTIVE: 0,
  DEACTIVATING: 1,
  INACTIVE: 2,
});

export const VALIDATOR_STATUS_LABELS = Object.freeze({
  0: "active",
  1: "deactivating",
  2: "inactive",
});

export const STAKE_PROGRAM_ID = new PublicKey("Stake11111111111111111111111111111111111111");
export const STAKE_CONFIG_ID = new PublicKey("StakeConfig11111111111111111111111111111111");
export const SYSVAR_RENT_ID = new PublicKey("SysvarRent111111111111111111111111111111111");
export const SYSVAR_CLOCK_ID = new PublicKey("SysvarC1ock11111111111111111111111111111111");
export const SYSVAR_STAKE_HISTORY_ID = new PublicKey(
  "SysvarStakeHistory1111111111111111111111111",
);

export const STPQSOL_DECIMALS = 9;
export const BPS_DENOMINATOR = 10_000n;
export const MAX_FEE_BPS = 500;
export const DEFAULT_DEPOSIT_FEE_BPS = 0;
export const DEFAULT_WITHDRAWAL_FEE_BPS = 10; // 0.1% anti-flash-loan default
export const RATE_SCALE_E9 = 1_000_000_000n;
export const UNSTAKE_COOLDOWN_EPOCHS = 1n;

export const TAG_INIT_POOL = 0;
export const TAG_DEPOSIT_PQSOL = 1;
export const TAG_WITHDRAW_INSTANT = 2;
export const TAG_ORDER_UNSTAKE = 3;
export const TAG_CLAIM_UNSTAKE = 4;
export const TAG_INJECT_REWARDS = 5;
export const TAG_UPDATE_CONFIG = 6;
export const TAG_ROTATE_MANAGER = 7;
export const TAG_INIT_VALIDATOR_LIST = 8;
export const TAG_ADD_VALIDATOR_TO_POOL = 9;
export const TAG_INCREASE_VALIDATOR_STAKE = 10;
export const TAG_DECREASE_VALIDATOR_STAKE = 11;
export const TAG_HARVEST_VALIDATOR_STAKE = 12;
export const TAG_SET_STAKER = 13;
export const TAG_UPDATE_VALIDATOR_LIST_BALANCE = 14;
export const TAG_REMOVE_VALIDATOR_FROM_POOL = 15;
export const TAG_DEPOSIT_STAKE = 16;
export const TAG_WITHDRAW_STAKE = 17;

export const MAX_PQ_SINGLE_SIGNER_WIRE_BYTES = 4928;
export const UPSTREAM_SPL_STAKE_POOL_INIT_SIGNERS = 3;
export const UPSTREAM_SPL_STAKE_POOL_INIT_SIG_BYTES =
  ML_DSA_44_TYPED_SIGNATURE_BYTES * UPSTREAM_SPL_STAKE_POOL_INIT_SIGNERS;

export const UPSTREAM_COMPARISON = Object.freeze({
  pqStakePool: {
    program: "pq-stake-pool (stPQSOL)",
    elfFormat: "SBPFv3 (e_flags=3)",
    initSigners: 1,
    initWireBytesApprox: 4050,
    offCurvePdaSupport: true,
    yieldSource: "Permissionless InjectRewards (70% Ecosystem Fee Loop)",
    delayedUnstake: "DelayedUnstakeTicket PDA (epoch + 1, 0% fee, rent-refunded close)",
    v2SdkCompat: true,
  },
  upstreamSplStakePool: {
    program: "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy",
    elfFormat: "SBPFv0 (Rebuild to upgrade)",
    initSigners: 3,
    initSigBytesAlone: UPSTREAM_SPL_STAKE_POOL_INIT_SIG_BYTES,
    initNote: "stake_pool + pool_mint + validator_list = >11.2 KB with ML-DSA-44 (>4,928 B limit)",
    offCurvePdaSupport: false,
    v2SdkCompat: false,
  },
  marinade: {
    program: "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
    elfFormat: "SBPFv0 (Rebuild to upgrade)",
    v2SdkCompat: false,
    sdkBreak: "marinade-ts-sdk fails Agave 5 Transaction V2",
  },
  sanctum: {
    program: "5ocnV1qiCgaQR8Jb8xWnVbApfaygJ8tNoZfgPwsgx9kx",
    elfFormat: "SBPFv0 (Rebuild to upgrade)",
    v2SdkCompat: false,
    sdkBreak: "sanctum-router-sdk fails Agave 5 Transaction V2",
  },
});

const DEFAULT_PUBKEY = new PublicKey(Buffer.alloc(32, 0));
const U64_MAX = 0xffffffffffffffffn;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function u64Le(val, field = "u64") {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(parseU64(val, field), 0);
  return buf;
}

function u16Val(val, field, max = 0xffff) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw httpError(400, `${field} must be an integer in 0..=${max}`);
  }
  return n;
}

function u8Bool(val, field) {
  if (typeof val === "boolean") return val ? 1 : 0;
  const n = Number(val);
  if (!Number.isInteger(n) || (n !== 0 && n !== 1)) {
    throw httpError(400, `${field} must be 0, 1, or boolean`);
  }
  return n;
}

function toAccountBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "base64");
  if (Array.isArray(data) && typeof data[0] === "string") {
    return Buffer.from(data[0], "base64");
  }
  throw new Error("unsupported account data encoding");
}

function serializeIxMeta(ix) {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: !!k.isSigner,
      isWritable: !!k.isWritable,
    })),
    dataBase64: Buffer.from(ix.data).toString("base64"),
    dataHex: Buffer.from(ix.data).toString("hex"),
    dataLength: ix.data.length,
  };
}

function formatUnits(raw, decimals = STPQSOL_DECIMALS) {
  const v = BigInt(raw);
  const scale = 10n ** BigInt(decimals);
  const whole = v / scale;
  const frac = (v % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

function resolveStakePoolProgramId(override) {
  if (override) return toPublicKey(override, "programId");
  const env = process.env.STAKE_POOL_PROGRAM_ID;
  if (typeof env === "string" && env.trim()) {
    return toPublicKey(env.trim(), "STAKE_POOL_PROGRAM_ID");
  }
  throw httpError(503, "STAKE_POOL_PROGRAM_ID is not configured");
}

/* ------------------------------------------------------------------ */
/* PDA Derivation                                                      */
/* ------------------------------------------------------------------ */

export function deriveStakePoolConfigPda(programId) {
  const pid = toPublicKey(programId, "programId");
  return PublicKey.findProgramAddressSync([SEED_PREFIX, SEED_CONFIG], pid);
}

export function deriveStPqsolMintPda(programId) {
  const pid = toPublicKey(programId, "programId");
  return PublicKey.findProgramAddressSync([SEED_PREFIX, SEED_MINT], pid);
}

export function deriveReserveVaultPda(programId) {
  const pid = toPublicKey(programId, "programId");
  return PublicKey.findProgramAddressSync([SEED_PREFIX, SEED_RESERVE], pid);
}

export function deriveUnstakeTicketPda(programId, owner, ticketId) {
  const pid = toPublicKey(programId, "programId");
  const ownerKey = toPublicKey(owner, "owner");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_TICKET, ownerKey.toBuffer(), u64Le(ticketId, "ticketId")],
    pid,
  );
}

export function deriveValidatorListPda(programId) {
  const pid = toPublicKey(programId, "programId");
  return PublicKey.findProgramAddressSync([SEED_PREFIX, SEED_VALIDATORS], pid);
}

export function deriveValidatorStakePda(programId, voteAccount) {
  const pid = toPublicKey(programId, "programId");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_VSTAKE, voteKey.toBuffer()],
    pid,
  );
}

export function deriveTransientStakePda(programId, voteAccount, transientSeed) {
  const pid = toPublicKey(programId, "programId");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  return PublicKey.findProgramAddressSync(
    [
      SEED_PREFIX,
      SEED_TRANSIENT,
      voteKey.toBuffer(),
      u64Le(transientSeed, "transientSeed"),
    ],
    pid,
  );
}

export function deriveStakerRolePda(programId) {
  const pid = toPublicKey(programId, "programId");
  return PublicKey.findProgramAddressSync([SEED_PREFIX, SEED_STAKER], pid);
}

/* ------------------------------------------------------------------ */
/* Exact SPL Stake Pool BigInt Math (byte-for-byte parity with Rust)   */
/* ------------------------------------------------------------------ */

export function applyFeeBpsCeil(amount, feeBps) {
  const amt = parseU64(amount, "amount");
  const bps = u16Val(feeBps, "feeBps", MAX_FEE_BPS);
  if (amt === 0n || bps === 0) return 0n;
  const fee = (amt * BigInt(bps) + (BPS_DENOMINATOR - 1n)) / BPS_DENOMINATOR;
  if (fee > U64_MAX) {
    throw httpError(400, "fee arithmetic overflow");
  }
  return fee;
}

export function exchangeRateE9(totalLamports, poolTokenSupply) {
  const total = parseU64(totalLamports, "totalLamports");
  const supply = parseU64(poolTokenSupply, "poolTokenSupply");
  if (total === 0n || supply === 0n) return RATE_SCALE_E9;
  const rate = (total * RATE_SCALE_E9) / supply;
  if (rate > U64_MAX) {
    throw httpError(400, "exchange rate overflow");
  }
  return rate;
}

export function calcPoolTokensForDeposit(lamportsIn, totalLamports, poolTokenSupply) {
  const amt = parseU64(lamportsIn, "lamportsIn");
  const total = parseU64(totalLamports, "totalLamports");
  const supply = parseU64(poolTokenSupply, "poolTokenSupply");
  if (supply === 0n) {
    if (total > 0n) {
      throw httpError(400, "pool has zero token supply with non-zero lamports (EmptyPool)");
    }
    return amt;
  }
  if (total === 0n) return amt;
  const out = (amt * supply) / total;
  if (out > U64_MAX) {
    throw httpError(400, "deposit arithmetic overflow");
  }
  return out;
}

export function calcLamportsWithdrawAmount(poolTokensIn, totalLamports, poolTokenSupply) {
  const tokens = parseU64(poolTokensIn, "poolTokensIn");
  const total = parseU64(totalLamports, "totalLamports");
  const supply = parseU64(poolTokenSupply, "poolTokenSupply");
  const numerator = tokens * total;
  if (supply === 0n || numerator < supply) return 0n;
  const out = numerator / supply;
  if (out > U64_MAX) {
    throw httpError(400, "withdraw arithmetic overflow");
  }
  return out;
}

export function quoteDeposit({
  lamportsIn,
  totalLamports = 0n,
  poolTokenSupply = 0n,
  depositFeeBps = DEFAULT_DEPOSIT_FEE_BPS,
}) {
  const amt = parseU64(lamportsIn, "lamportsIn");
  const grossPoolTokens = calcPoolTokensForDeposit(amt, totalLamports, poolTokenSupply);
  const feePoolTokens = applyFeeBpsCeil(grossPoolTokens, depositFeeBps);
  const netPoolTokens = grossPoolTokens - feePoolTokens;
  const rate = exchangeRateE9(totalLamports, poolTokenSupply);
  return {
    side: "deposit",
    lamportsIn: amt,
    grossPoolTokens,
    feePoolTokens,
    netPoolTokens,
    depositFeeBps: Number(depositFeeBps),
    exchangeRateE9: rate,
    exchangeRateDisplay: formatUnits(rate, STPQSOL_DECIMALS),
  };
}

export function quoteWithdraw({
  poolTokensIn,
  totalLamports = 0n,
  poolTokenSupply = 0n,
  withdrawalFeeBps = DEFAULT_WITHDRAWAL_FEE_BPS,
  applyFee = true,
}) {
  const tokens = parseU64(poolTokensIn, "poolTokensIn");
  const supply = parseU64(poolTokenSupply, "poolTokenSupply");
  const grossLamports = calcLamportsWithdrawAmount(tokens, totalLamports, supply);
  // Waive withdrawal fee on the final burn so supply == 0 strictly implies totalLamports == 0.
  const isFinalWithdraw = supply > 0n && tokens === supply;
  const chargeFee = Boolean(applyFee) && !isFinalWithdraw;
  const feeLamports = chargeFee ? applyFeeBpsCeil(grossLamports, withdrawalFeeBps) : 0n;
  const netLamports = grossLamports - feeLamports;
  const rate = exchangeRateE9(totalLamports, supply);
  return {
    side: "withdraw",
    poolTokensIn: tokens,
    grossLamports,
    feeLamports,
    netLamports,
    withdrawalFeeBps: chargeFee ? Number(withdrawalFeeBps) : 0,
    applyFee: chargeFee,
    exchangeRateE9: rate,
    exchangeRateDisplay: formatUnits(rate, STPQSOL_DECIMALS),
  };
}

/* ------------------------------------------------------------------ */
/* Account Decoders                                                    */
/* ------------------------------------------------------------------ */

export function decodeStakePoolConfig(raw) {
  const buf = toAccountBuffer(raw);
  if (!buf || buf.length !== CONFIG_SIZE || !buf.subarray(0, 8).equals(DISC_CONFIG)) {
    throw httpError(400, "invalid StakePoolConfig account data");
  }
  const depositFeeBps = buf.readUInt16LE(160);
  const withdrawalFeeBps = buf.readUInt16LE(162);
  if (depositFeeBps > MAX_FEE_BPS || withdrawalFeeBps > MAX_FEE_BPS) {
    throw httpError(400, "invalid fee bps in StakePoolConfig");
  }
  const paused = buf[172];
  if (paused > 1) {
    throw httpError(400, "invalid paused flag in StakePoolConfig");
  }
  const totalLamports = buf.readBigUInt64LE(136);
  const poolTokenSupply = buf.readBigUInt64LE(144);
  const totalRewardsInjected = buf.readBigUInt64LE(152);
  const rateE9 = exchangeRateE9(totalLamports, poolTokenSupply);

  return {
    manager: new PublicKey(buf.subarray(8, 40)),
    poolMint: new PublicKey(buf.subarray(40, 72)),
    reserveVault: new PublicKey(buf.subarray(72, 104)),
    feeAccount: new PublicKey(buf.subarray(104, 136)),
    totalLamports,
    poolTokenSupply,
    totalRewardsInjected,
    depositFeeBps,
    withdrawalFeeBps,
    lastUpdateEpoch: buf.readBigUInt64LE(164),
    paused: paused === 1,
    configBump: buf[173],
    mintBump: buf[174],
    reserveBump: buf[175],
    exchangeRateE9: rateE9,
  };
}

export function decodeUnstakeTicket(raw) {
  const buf = toAccountBuffer(raw);
  if (!buf || buf.length !== TICKET_SIZE || !buf.subarray(0, 8).equals(DISC_TICKET)) {
    throw httpError(400, "invalid DelayedUnstakeTicket account data");
  }
  return {
    owner: new PublicKey(buf.subarray(8, 40)),
    ticketId: buf.readBigUInt64LE(40),
    lamportsAmount: buf.readBigUInt64LE(48),
    createdEpoch: buf.readBigUInt64LE(56),
    claimableEpoch: buf.readBigUInt64LE(64),
    bump: buf[72],
  };
}

export function decodeValidatorList(raw) {
  const buf = toAccountBuffer(raw);
  if (
    !buf ||
    buf.length !== VALIDATOR_LIST_SIZE ||
    !buf.subarray(0, 8).equals(DISC_VALIDATOR_LIST)
  ) {
    throw httpError(400, "invalid ValidatorList account data");
  }
  const count = buf.readUInt32LE(8);
  const maxValidators = buf.readUInt32LE(12);
  if (maxValidators === 0 || maxValidators > MAX_VALIDATORS || count > maxValidators) {
    throw httpError(400, "invalid ValidatorList header bounds");
  }
  const validators = [];
  for (let i = 0; i < count; i += 1) {
    const off = VALIDATOR_LIST_HEADER_SIZE + i * VALIDATOR_ENTRY_SIZE;
    const status = buf[off + 88];
    if (status > 2) {
      throw httpError(400, `invalid validator status ${status} at index ${i}`);
    }
    validators.push({
      voteAccount: new PublicKey(buf.subarray(off, off + 32)),
      stakeAccount: new PublicKey(buf.subarray(off + 32, off + 64)),
      activeStakeLamports: buf.readBigUInt64LE(off + 64),
      transientStakeLamports: buf.readBigUInt64LE(off + 72),
      lastUpdateEpoch: buf.readBigUInt64LE(off + 80),
      status,
      statusLabel: VALIDATOR_STATUS_LABELS[status] ?? "unknown",
    });
  }
  return {
    count,
    maxValidators,
    validators,
  };
}

export function decodeStakerRole(raw) {
  const buf = toAccountBuffer(raw);
  if (
    !buf ||
    buf.length !== STAKER_ROLE_SIZE ||
    !buf.subarray(0, 8).equals(DISC_STAKER_ROLE)
  ) {
    throw httpError(400, "invalid StakerRole account data");
  }
  return {
    staker: new PublicKey(buf.subarray(8, 40)),
    bump: buf[40],
  };
}

/* ------------------------------------------------------------------ */
/* Instruction Builders (Tags 0..=7)                                   */
/* ------------------------------------------------------------------ */

export function buildInitPoolIx({
  programId,
  manager,
  feeAccount,
  depositFeeBps = DEFAULT_DEPOSIT_FEE_BPS,
  withdrawalFeeBps = DEFAULT_WITHDRAWAL_FEE_BPS,
}) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const feeKey = feeAccount ? toPublicKey(feeAccount, "feeAccount") : managerKey;
  const depBps = u16Val(depositFeeBps, "depositFeeBps", MAX_FEE_BPS);
  const wdrBps = u16Val(withdrawalFeeBps, "withdrawalFeeBps", MAX_FEE_BPS);

  const [configPda] = deriveStakePoolConfigPda(pid);
  const [mintPda] = deriveStPqsolMintPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);

  const data = Buffer.alloc(5);
  data[0] = TAG_INIT_POOL;
  data.writeUInt16LE(depBps, 1);
  data.writeUInt16LE(wdrBps, 3);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: mintPda, isSigner: false, isWritable: true },
      { pubkey: reservePda, isSigner: false, isWritable: true },
      { pubkey: feeKey, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildDepositPqsolIx({
  programId,
  user,
  userTokenAccount,
  lamportsIn,
  minPoolTokensOut = 0n,
}) {
  const pid = toPublicKey(programId, "programId");
  const userKey = toPublicKey(user, "user");
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [mintPda] = deriveStPqsolMintPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);
  const ataKey = userTokenAccount
    ? toPublicKey(userTokenAccount, "userTokenAccount")
    : getAssociatedTokenAddressSync(mintPda, userKey, true);

  const amt = parseU64(lamportsIn, "lamportsIn", { allowZero: false });
  const minOut = parseU64(minPoolTokensOut, "minPoolTokensOut");

  const data = Buffer.alloc(17);
  data[0] = TAG_DEPOSIT_PQSOL;
  data.writeBigUInt64LE(amt, 1);
  data.writeBigUInt64LE(minOut, 9);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: userKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: mintPda, isSigner: false, isWritable: true },
      { pubkey: reservePda, isSigner: false, isWritable: true },
      { pubkey: ataKey, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildWithdrawInstantIx({
  programId,
  user,
  userTokenAccount,
  destination,
  poolTokensIn,
  minLamportsOut = 0n,
}) {
  const pid = toPublicKey(programId, "programId");
  const userKey = toPublicKey(user, "user");
  const destKey = destination ? toPublicKey(destination, "destination") : userKey;
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [mintPda] = deriveStPqsolMintPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);
  const ataKey = userTokenAccount
    ? toPublicKey(userTokenAccount, "userTokenAccount")
    : getAssociatedTokenAddressSync(mintPda, userKey, true);

  const tokens = parseU64(poolTokensIn, "poolTokensIn", { allowZero: false });
  const minOut = parseU64(minLamportsOut, "minLamportsOut");

  const data = Buffer.alloc(17);
  data[0] = TAG_WITHDRAW_INSTANT;
  data.writeBigUInt64LE(tokens, 1);
  data.writeBigUInt64LE(minOut, 9);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: userKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: mintPda, isSigner: false, isWritable: true },
      { pubkey: reservePda, isSigner: false, isWritable: true },
      { pubkey: ataKey, isSigner: false, isWritable: true },
      { pubkey: destKey, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildOrderUnstakeIx({
  programId,
  owner,
  ownerTokenAccount,
  ticketId,
  poolTokensIn,
}) {
  const pid = toPublicKey(programId, "programId");
  const ownerKey = toPublicKey(owner, "owner");
  const tid = parseU64(ticketId, "ticketId");
  const tokens = parseU64(poolTokensIn, "poolTokensIn", { allowZero: false });

  const [configPda] = deriveStakePoolConfigPda(pid);
  const [mintPda] = deriveStPqsolMintPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);
  const [ticketPda] = deriveUnstakeTicketPda(pid, ownerKey, tid);
  const ataKey = ownerTokenAccount
    ? toPublicKey(ownerTokenAccount, "ownerTokenAccount")
    : getAssociatedTokenAddressSync(mintPda, ownerKey, true);

  const data = Buffer.alloc(17);
  data[0] = TAG_ORDER_UNSTAKE;
  data.writeBigUInt64LE(tid, 1);
  data.writeBigUInt64LE(tokens, 9);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: ownerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: mintPda, isSigner: false, isWritable: true },
      { pubkey: reservePda, isSigner: false, isWritable: true },
      { pubkey: ticketPda, isSigner: false, isWritable: true },
      { pubkey: ataKey, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildClaimUnstakeIx({
  programId,
  owner,
  destination,
  ticketId,
}) {
  const pid = toPublicKey(programId, "programId");
  const ownerKey = toPublicKey(owner, "owner");
  const destKey = destination ? toPublicKey(destination, "destination") : ownerKey;
  const tid = parseU64(ticketId, "ticketId");

  const [configPda] = deriveStakePoolConfigPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);
  const [ticketPda] = deriveUnstakeTicketPda(pid, ownerKey, tid);

  const data = Buffer.alloc(9);
  data[0] = TAG_CLAIM_UNSTAKE;
  data.writeBigUInt64LE(tid, 1);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: ownerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: reservePda, isSigner: false, isWritable: true },
      { pubkey: ticketPda, isSigner: false, isWritable: true },
      { pubkey: destKey, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildInjectRewardsIx({
  programId,
  funder,
  lamportsIn,
}) {
  const pid = toPublicKey(programId, "programId");
  const funderKey = toPublicKey(funder, "funder");
  const amt = parseU64(lamportsIn, "lamportsIn", { allowZero: false });

  const [configPda] = deriveStakePoolConfigPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);

  const data = Buffer.alloc(9);
  data[0] = TAG_INJECT_REWARDS;
  data.writeBigUInt64LE(amt, 1);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: funderKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: reservePda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildUpdateConfigIx({
  programId,
  manager,
  depositFeeBps,
  withdrawalFeeBps,
  paused,
}) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const depBps = u16Val(depositFeeBps, "depositFeeBps", MAX_FEE_BPS);
  const wdrBps = u16Val(withdrawalFeeBps, "withdrawalFeeBps", MAX_FEE_BPS);
  const pausedByte = u8Bool(paused, "paused");

  const [configPda] = deriveStakePoolConfigPda(pid);

  const data = Buffer.alloc(6);
  data[0] = TAG_UPDATE_CONFIG;
  data.writeUInt16LE(depBps, 1);
  data.writeUInt16LE(wdrBps, 3);
  data[5] = pausedByte;

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function buildRotateManagerIx({
  programId,
  manager,
  newManager,
}) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const nextManager = toPublicKey(newManager, "newManager");
  if (nextManager.equals(DEFAULT_PUBKEY)) {
    throw httpError(400, "newManager cannot be the default pubkey");
  }

  const [configPda] = deriveStakePoolConfigPda(pid);

  const data = Buffer.alloc(33);
  data[0] = TAG_ROTATE_MANAGER;
  nextManager.toBuffer().copy(data, 1);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
    ],
    data,
  });
}

/* ------------------------------------------------------------------ */
/* Multi-Validator Stake Program CPI Builders (Tags 8..=12)            */
/* ------------------------------------------------------------------ */

export function buildInitValidatorListIx({ programId, manager }) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: validatorListPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([TAG_INIT_VALIDATOR_LIST]),
  });
}

export function buildAddValidatorToPoolIx({ programId, manager, voteAccount }) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  if (voteKey.equals(DEFAULT_PUBKEY)) {
    throw httpError(400, "voteAccount cannot be the default pubkey");
  }
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);
  const [validatorStakePda] = deriveValidatorStakePda(pid, voteKey);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: validatorListPda, isSigner: false, isWritable: true },
      { pubkey: voteKey, isSigner: false, isWritable: false },
      { pubkey: validatorStakePda, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([TAG_ADD_VALIDATOR_TO_POOL]),
  });
}

export function buildIncreaseValidatorStakeIx({
  programId,
  manager,
  voteAccount,
  lamports,
  transientSeed = null,
}) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  const amt = parseU64(lamports, "lamports", { allowZero: false });
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);
  const [validatorStakePda] = deriveValidatorStakePda(pid, voteKey);

  const hasTransient = transientSeed !== null && transientSeed !== undefined;
  const data = Buffer.alloc(hasTransient ? 17 : 9);
  data[0] = TAG_INCREASE_VALIDATOR_STAKE;
  data.writeBigUInt64LE(amt, 1);

  const keys = [
    { pubkey: managerKey, isSigner: true, isWritable: true },
    { pubkey: configPda, isSigner: false, isWritable: false },
    { pubkey: validatorListPda, isSigner: false, isWritable: true },
    { pubkey: reservePda, isSigner: false, isWritable: true },
    { pubkey: voteKey, isSigner: false, isWritable: false },
    { pubkey: validatorStakePda, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_RENT_ID, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_CLOCK_ID, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_STAKE_HISTORY_ID, isSigner: false, isWritable: false },
    { pubkey: STAKE_CONFIG_ID, isSigner: false, isWritable: false },
    { pubkey: STAKE_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];

  if (hasTransient) {
    const tSeed = parseU64(transientSeed, "transientSeed");
    data.writeBigUInt64LE(tSeed, 9);
    const [transientPda] = deriveTransientStakePda(pid, voteKey, tSeed);
    keys.push({ pubkey: transientPda, isSigner: false, isWritable: true });
  }

  return new TransactionInstruction({
    programId: pid,
    keys,
    data,
  });
}

export function buildDecreaseValidatorStakeIx({
  programId,
  manager,
  voteAccount,
}) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);
  const [validatorStakePda] = deriveValidatorStakePda(pid, voteKey);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: validatorListPda, isSigner: false, isWritable: true },
      { pubkey: voteKey, isSigner: false, isWritable: false },
      { pubkey: validatorStakePda, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_CLOCK_ID, isSigner: false, isWritable: false },
      { pubkey: STAKE_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([TAG_DECREASE_VALIDATOR_STAKE]),
  });
}

export function buildHarvestValidatorStakeIx({
  programId,
  manager,
  voteAccount,
  lamports,
}) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  const amt = parseU64(lamports, "lamports", { allowZero: false });
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);
  const [reservePda] = deriveReserveVaultPda(pid);
  const [validatorStakePda] = deriveValidatorStakePda(pid, voteKey);

  const data = Buffer.alloc(9);
  data[0] = TAG_HARVEST_VALIDATOR_STAKE;
  data.writeBigUInt64LE(amt, 1);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: validatorListPda, isSigner: false, isWritable: true },
      { pubkey: reservePda, isSigner: false, isWritable: true },
      { pubkey: voteKey, isSigner: false, isWritable: false },
      { pubkey: validatorStakePda, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_CLOCK_ID, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_STAKE_HISTORY_ID, isSigner: false, isWritable: false },
      { pubkey: STAKE_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/* ------------------------------------------------------------------ */
/* Complete Parity Builders (Tags 13..=17)                             */
/* ------------------------------------------------------------------ */

export function buildSetStakerIx({ programId, manager, newStaker }) {
  const pid = toPublicKey(programId, "programId");
  const managerKey = toPublicKey(manager, "manager");
  const stakerKey = toPublicKey(newStaker, "newStaker");
  if (stakerKey.equals(DEFAULT_PUBKEY)) {
    throw httpError(400, "newStaker cannot be the default pubkey");
  }
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [stakerRolePda] = deriveStakerRolePda(pid);

  const data = Buffer.alloc(33);
  data[0] = TAG_SET_STAKER;
  stakerKey.toBuffer().copy(data, 1);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: managerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: stakerRolePda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildUpdateValidatorBalanceIx({
  programId,
  authority,
  voteAccount,
  transientSeed = 0n,
}) {
  const pid = toPublicKey(programId, "programId");
  const authKey = toPublicKey(authority, "authority");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  const tSeed = parseU64(transientSeed, "transientSeed");
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);
  const [validatorStakePda] = deriveValidatorStakePda(pid, voteKey);
  const [transientStakePda] = deriveTransientStakePda(pid, voteKey, tSeed);

  const data = Buffer.alloc(9);
  data[0] = TAG_UPDATE_VALIDATOR_LIST_BALANCE;
  data.writeBigUInt64LE(tSeed, 1);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: authKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: validatorListPda, isSigner: false, isWritable: true },
      { pubkey: voteKey, isSigner: false, isWritable: false },
      { pubkey: validatorStakePda, isSigner: false, isWritable: true },
      { pubkey: transientStakePda, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_CLOCK_ID, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_STAKE_HISTORY_ID, isSigner: false, isWritable: false },
      { pubkey: STAKE_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildRemoveValidatorIx({
  programId,
  authority,
  voteAccount,
  useStakerRole = false,
}) {
  const pid = toPublicKey(programId, "programId");
  const authKey = toPublicKey(authority, "authority");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);

  const keys = [
    { pubkey: authKey, isSigner: true, isWritable: false },
    { pubkey: configPda, isSigner: false, isWritable: false },
    { pubkey: validatorListPda, isSigner: false, isWritable: true },
    { pubkey: voteKey, isSigner: false, isWritable: false },
  ];
  if (useStakerRole) {
    const [stakerRolePda] = deriveStakerRolePda(pid);
    keys.push({ pubkey: stakerRolePda, isSigner: false, isWritable: false });
  }

  return new TransactionInstruction({
    programId: pid,
    keys,
    data: Buffer.from([TAG_REMOVE_VALIDATOR_FROM_POOL]),
  });
}

export function buildDepositStakeIx({
  programId,
  user,
  userTokenAccount,
  userStakeAccount,
  voteAccount,
  minPoolTokensOut = 0n,
}) {
  const pid = toPublicKey(programId, "programId");
  const userKey = toPublicKey(user, "user");
  const userStakeKey = toPublicKey(userStakeAccount, "userStakeAccount");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  const minOut = parseU64(minPoolTokensOut, "minPoolTokensOut");
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);
  const [mintPda] = deriveStPqsolMintPda(pid);
  const [validatorStakePda] = deriveValidatorStakePda(pid, voteKey);
  const ataKey = userTokenAccount
    ? toPublicKey(userTokenAccount, "userTokenAccount")
    : getAssociatedTokenAddressSync(mintPda, userKey, true);

  const data = Buffer.alloc(9);
  data[0] = TAG_DEPOSIT_STAKE;
  data.writeBigUInt64LE(minOut, 1);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: userKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: validatorListPda, isSigner: false, isWritable: true },
      { pubkey: mintPda, isSigner: false, isWritable: true },
      { pubkey: ataKey, isSigner: false, isWritable: true },
      { pubkey: userStakeKey, isSigner: false, isWritable: true },
      { pubkey: voteKey, isSigner: false, isWritable: false },
      { pubkey: validatorStakePda, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_CLOCK_ID, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_STAKE_HISTORY_ID, isSigner: false, isWritable: false },
      { pubkey: STAKE_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildWithdrawStakeIx({
  programId,
  user,
  userTokenAccount,
  voteAccount,
  destStakeAccount,
  poolTokensIn,
  minLamportsOut = 0n,
  destStakeSigner = false,
}) {
  const pid = toPublicKey(programId, "programId");
  const userKey = toPublicKey(user, "user");
  const voteKey = toPublicKey(voteAccount, "voteAccount");
  const destStakeKey = toPublicKey(destStakeAccount, "destStakeAccount");
  const tokens = parseU64(poolTokensIn, "poolTokensIn", { allowZero: false });
  const minOut = parseU64(minLamportsOut, "minLamportsOut");
  const [configPda] = deriveStakePoolConfigPda(pid);
  const [validatorListPda] = deriveValidatorListPda(pid);
  const [mintPda] = deriveStPqsolMintPda(pid);
  const [validatorStakePda] = deriveValidatorStakePda(pid, voteKey);
  const ataKey = userTokenAccount
    ? toPublicKey(userTokenAccount, "userTokenAccount")
    : getAssociatedTokenAddressSync(mintPda, userKey, true);

  const data = Buffer.alloc(17);
  data[0] = TAG_WITHDRAW_STAKE;
  data.writeBigUInt64LE(tokens, 1);
  data.writeBigUInt64LE(minOut, 9);

  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: userKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: validatorListPda, isSigner: false, isWritable: true },
      { pubkey: mintPda, isSigner: false, isWritable: true },
      { pubkey: ataKey, isSigner: false, isWritable: true },
      { pubkey: voteKey, isSigner: false, isWritable: false },
      { pubkey: validatorStakePda, isSigner: false, isWritable: true },
      { pubkey: destStakeKey, isSigner: Boolean(destStakeSigner), isWritable: true },
      { pubkey: SYSVAR_CLOCK_ID, isSigner: false, isWritable: false },
      { pubkey: STAKE_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/* ------------------------------------------------------------------ */
/* Instruction Decoder (Tags 0..=7)                                    */
/* ------------------------------------------------------------------ */

export function decodeStakePoolInstruction(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < 1) {
    throw httpError(400, "empty stake pool instruction data");
  }
  const tag = buf[0];
  switch (tag) {
    case TAG_INIT_POOL:
      if (buf.length !== 5) throw httpError(400, "InitPool must be 5 bytes");
      return {
        tag,
        name: "InitPool",
        depositFeeBps: buf.readUInt16LE(1),
        withdrawalFeeBps: buf.readUInt16LE(3),
      };
    case TAG_DEPOSIT_PQSOL:
      if (buf.length !== 17) throw httpError(400, "DepositPqsol must be 17 bytes");
      return {
        tag,
        name: "DepositPqsol",
        lamportsIn: buf.readBigUInt64LE(1),
        minPoolTokensOut: buf.readBigUInt64LE(9),
      };
    case TAG_WITHDRAW_INSTANT:
      if (buf.length !== 17) throw httpError(400, "WithdrawInstant must be 17 bytes");
      return {
        tag,
        name: "WithdrawInstant",
        poolTokensIn: buf.readBigUInt64LE(1),
        minLamportsOut: buf.readBigUInt64LE(9),
      };
    case TAG_ORDER_UNSTAKE:
      if (buf.length !== 17) throw httpError(400, "OrderUnstake must be 17 bytes");
      return {
        tag,
        name: "OrderUnstake",
        ticketId: buf.readBigUInt64LE(1),
        poolTokensIn: buf.readBigUInt64LE(9),
      };
    case TAG_CLAIM_UNSTAKE:
      if (buf.length !== 9) throw httpError(400, "ClaimUnstake must be 9 bytes");
      return {
        tag,
        name: "ClaimUnstake",
        ticketId: buf.readBigUInt64LE(1),
      };
    case TAG_INJECT_REWARDS:
      if (buf.length !== 9) throw httpError(400, "InjectRewards must be 9 bytes");
      return {
        tag,
        name: "InjectRewards",
        lamportsIn: buf.readBigUInt64LE(1),
      };
    case TAG_UPDATE_CONFIG:
      if (buf.length !== 6) throw httpError(400, "UpdateConfig must be 6 bytes");
      return {
        tag,
        name: "UpdateConfig",
        depositFeeBps: buf.readUInt16LE(1),
        withdrawalFeeBps: buf.readUInt16LE(3),
        paused: buf[5] === 1,
      };
    case TAG_ROTATE_MANAGER:
      if (buf.length !== 33) throw httpError(400, "RotateManager must be 33 bytes");
      return {
        tag,
        name: "RotateManager",
        newManager: new PublicKey(buf.subarray(1, 33)),
      };
    case TAG_INIT_VALIDATOR_LIST:
      if (buf.length !== 1) throw httpError(400, "InitValidatorList must be 1 byte");
      return {
        tag,
        name: "InitValidatorList",
      };
    case TAG_ADD_VALIDATOR_TO_POOL:
      if (buf.length !== 1) throw httpError(400, "AddValidatorToPool must be 1 byte");
      return {
        tag,
        name: "AddValidatorToPool",
      };
    case TAG_INCREASE_VALIDATOR_STAKE:
      if (buf.length === 9) {
        return {
          tag,
          name: "IncreaseValidatorStake",
          lamports: buf.readBigUInt64LE(1),
        };
      }
      if (buf.length === 17) {
        return {
          tag,
          name: "IncreaseValidatorStake",
          lamports: buf.readBigUInt64LE(1),
          transientSeed: buf.readBigUInt64LE(9),
        };
      }
      throw httpError(400, "IncreaseValidatorStake must be 9 or 17 bytes");
    case TAG_DECREASE_VALIDATOR_STAKE:
      if (buf.length !== 1) throw httpError(400, "DecreaseValidatorStake must be 1 byte");
      return {
        tag,
        name: "DecreaseValidatorStake",
      };
    case TAG_HARVEST_VALIDATOR_STAKE:
      if (buf.length !== 9) throw httpError(400, "HarvestValidatorStake must be 9 bytes");
      return {
        tag,
        name: "HarvestValidatorStake",
        lamports: buf.readBigUInt64LE(1),
      };
    case TAG_SET_STAKER:
      if (buf.length !== 33) throw httpError(400, "SetStaker must be 33 bytes");
      return {
        tag,
        name: "SetStaker",
        newStaker: new PublicKey(buf.subarray(1, 33)),
      };
    case TAG_UPDATE_VALIDATOR_LIST_BALANCE:
      if (buf.length !== 9) {
        throw httpError(400, "UpdateValidatorListBalance must be 9 bytes");
      }
      return {
        tag,
        name: "UpdateValidatorListBalance",
        transientSeed: buf.readBigUInt64LE(1),
      };
    case TAG_REMOVE_VALIDATOR_FROM_POOL:
      if (buf.length !== 1) throw httpError(400, "RemoveValidatorFromPool must be 1 byte");
      return {
        tag,
        name: "RemoveValidatorFromPool",
      };
    case TAG_DEPOSIT_STAKE:
      if (buf.length !== 9) throw httpError(400, "DepositStake must be 9 bytes");
      return {
        tag,
        name: "DepositStake",
        minPoolTokensOut: buf.readBigUInt64LE(1),
      };
    case TAG_WITHDRAW_STAKE:
      if (buf.length !== 17) throw httpError(400, "WithdrawStake must be 17 bytes");
      return {
        tag,
        name: "WithdrawStake",
        poolTokensIn: buf.readBigUInt64LE(1),
        minLamportsOut: buf.readBigUInt64LE(9),
      };
    default:
      throw httpError(400, `unknown stake pool instruction tag: ${tag}`);
  }
}

/* ------------------------------------------------------------------ */
/* Wire-Size Benchmark Proof (ALL 8 instructions <= 4,928 B)           */
/* ------------------------------------------------------------------ */

export function measureStakePoolWireSizes({
  programId,
  signer,
  newManager,
  recentBlockhash = Buffer.alloc(32, 0x11),
}) {
  const pid = toPublicKey(programId, "programId");
  const owner = signer.address;
  const nextMgr = newManager ? toPublicKey(newManager, "newManager") : owner;
  const [mintPda] = deriveStPqsolMintPda(pid);
  const ownerAta = getAssociatedTokenAddressSync(mintPda, owner, true);

  const cases = {
    initPool: buildInitPoolIx({
      programId: pid,
      manager: owner,
      feeAccount: owner,
      depositFeeBps: DEFAULT_DEPOSIT_FEE_BPS,
      withdrawalFeeBps: DEFAULT_WITHDRAWAL_FEE_BPS,
    }),
    depositPqsol: buildDepositPqsolIx({
      programId: pid,
      user: owner,
      userTokenAccount: ownerAta,
      lamportsIn: 1_000_000_000n,
      minPoolTokensOut: 999_000_000n,
    }),
    withdrawInstant: buildWithdrawInstantIx({
      programId: pid,
      user: owner,
      userTokenAccount: ownerAta,
      destination: owner,
      poolTokensIn: 500_000_000n,
      minLamportsOut: 499_000_000n,
    }),
    orderUnstake: buildOrderUnstakeIx({
      programId: pid,
      owner,
      ownerTokenAccount: ownerAta,
      ticketId: 1n,
      poolTokensIn: 500_000_000n,
    }),
    claimUnstake: buildClaimUnstakeIx({
      programId: pid,
      owner,
      destination: owner,
      ticketId: 1n,
    }),
    injectRewards: buildInjectRewardsIx({
      programId: pid,
      funder: owner,
      lamportsIn: 250_000_000n,
    }),
    updateConfig: buildUpdateConfigIx({
      programId: pid,
      manager: owner,
      depositFeeBps: 0,
      withdrawalFeeBps: 10,
      paused: 0,
    }),
    rotateManager: buildRotateManagerIx({
      programId: pid,
      manager: owner,
      newManager: nextMgr,
    }),
    initValidatorList: buildInitValidatorListIx({
      programId: pid,
      manager: owner,
    }),
    addValidatorToPool: buildAddValidatorToPoolIx({
      programId: pid,
      manager: owner,
      voteAccount: nextMgr,
    }),
    increaseValidatorStake: buildIncreaseValidatorStakeIx({
      programId: pid,
      manager: owner,
      voteAccount: nextMgr,
      lamports: 1_000_000_000n,
    }),
    increaseValidatorStakeTransient: buildIncreaseValidatorStakeIx({
      programId: pid,
      manager: owner,
      voteAccount: nextMgr,
      lamports: 1_000_000_000n,
      transientSeed: 1n,
    }),
    decreaseValidatorStake: buildDecreaseValidatorStakeIx({
      programId: pid,
      manager: owner,
      voteAccount: nextMgr,
    }),
    harvestValidatorStake: buildHarvestValidatorStakeIx({
      programId: pid,
      manager: owner,
      voteAccount: nextMgr,
      lamports: 1_000_000_000n,
    }),
    setStaker: buildSetStakerIx({
      programId: pid,
      manager: owner,
      newStaker: nextMgr,
    }),
    updateValidatorBalance: buildUpdateValidatorBalanceIx({
      programId: pid,
      authority: owner,
      voteAccount: nextMgr,
      transientSeed: 1n,
    }),
    removeValidator: buildRemoveValidatorIx({
      programId: pid,
      authority: owner,
      voteAccount: nextMgr,
    }),
    depositStake: buildDepositStakeIx({
      programId: pid,
      user: owner,
      userTokenAccount: ownerAta,
      userStakeAccount: nextMgr,
      voteAccount: nextMgr,
      minPoolTokensOut: 0n,
    }),
    withdrawStake: buildWithdrawStakeIx({
      programId: pid,
      user: owner,
      userTokenAccount: ownerAta,
      voteAccount: nextMgr,
      destStakeAccount: nextMgr,
      poolTokensIn: 500_000_000n,
      minLamportsOut: 0n,
    }),
  };

  const results = {};
  for (const [name, ix] of Object.entries(cases)) {
    const built = buildSignedV2Transaction({
      feePayer: owner,
      recentBlockhash,
      instructions: [ix],
      signers: [signer],
    });
    const wireBytes = built.wireBytes.length;
    results[name] = {
      signers: built.signatures.length,
      messageBytes: built.messageBytes.length,
      wireBytes,
      withinLimit: wireBytes <= MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
      headroomBytes: MAX_PQ_SINGLE_SIGNER_WIRE_BYTES - wireBytes,
    };
  }

  return {
    limitBytes: MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
    upstreamInitSigBytesAlone: UPSTREAM_SPL_STAKE_POOL_INIT_SIG_BYTES,
    allWithinLimit: Object.values(results).every((r) => r.withinLimit),
    instructions: results,
  };
}

/* ------------------------------------------------------------------ */
/* Live RPC Helpers                                                    */
/* ------------------------------------------------------------------ */

async function fetchLiveConfig(rpc, pid) {
  const [configPda] = deriveStakePoolConfigPda(pid);
  if (!rpc || typeof rpc.getAccountInfo !== "function") {
    return { configPda, initialized: false, config: null };
  }
  const info = await rpc.getAccountInfo(configPda);
  if (!info || !info.data) {
    return { configPda, initialized: false, config: null };
  }
  return {
    configPda,
    initialized: true,
    config: decodeStakePoolConfig(info.data),
  };
}

function formatConfigJson(config, configPda) {
  if (!config) return null;
  const rateE9 = config.exchangeRateE9;
  return {
    address: configPda.toBase58(),
    manager: config.manager.toBase58(),
    poolMint: config.poolMint.toBase58(),
    reserveVault: config.reserveVault.toBase58(),
    feeAccount: config.feeAccount.toBase58(),
    totalLamports: config.totalLamports.toString(),
    tvlPqsol: formatUnits(config.totalLamports, STPQSOL_DECIMALS),
    poolTokenSupply: config.poolTokenSupply.toString(),
    stPqsolSupply: formatUnits(config.poolTokenSupply, STPQSOL_DECIMALS),
    totalRewardsInjected: config.totalRewardsInjected.toString(),
    rewardsInjectedPqsol: formatUnits(config.totalRewardsInjected, STPQSOL_DECIMALS),
    depositFeeBps: config.depositFeeBps,
    withdrawalFeeBps: config.withdrawalFeeBps,
    lastUpdateEpoch: config.lastUpdateEpoch.toString(),
    paused: config.paused,
    exchangeRateE9: rateE9.toString(),
    exchangeRateDisplay: `1 stPQSOL = ${formatUnits(rateE9, STPQSOL_DECIMALS)} PQSOL`,
  };
}

/* ------------------------------------------------------------------ */
/* Express Router                                                      */
/* ------------------------------------------------------------------ */

export function createStakePoolRouter({ rpc = null, programId = null } = {}) {
  const router = express.Router();
  const getPid = () => resolveStakePoolProgramId(programId);

  router.get(
    "/api/stake-pool/spec",
    wrap(async (_req, res) => {
      const pid = getPid();
      const [configPda] = deriveStakePoolConfigPda(pid);
      const [mintPda] = deriveStPqsolMintPda(pid);
      const [reservePda] = deriveReserveVaultPda(pid);
      const live = await fetchLiveConfig(rpc, pid);
      const rateE9 = live.config ? live.config.exchangeRateE9 : RATE_SCALE_E9;

      res.json({
        programId: pid.toBase58(),
        tokenSymbol: "stPQSOL",
        decimals: STPQSOL_DECIMALS,
        maxFeeBps: MAX_FEE_BPS,
        defaultDepositFeeBps: DEFAULT_DEPOSIT_FEE_BPS,
        defaultWithdrawalFeeBps: DEFAULT_WITHDRAWAL_FEE_BPS,
        cooldownEpochs: UNSTAKE_COOLDOWN_EPOCHS.toString(),
        maxWireBytes: MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
        accountSizes: {
          config: CONFIG_SIZE,
          ticket: TICKET_SIZE,
        },
        pdas: {
          config: configPda.toBase58(),
          poolMint: mintPda.toBase58(),
          reserveVault: reservePda.toBase58(),
        },
        initialized: live.initialized,
        exchangeRateE9: rateE9.toString(),
        exchangeRateDisplay: `1 stPQSOL = ${formatUnits(rateE9, STPQSOL_DECIMALS)} PQSOL`,
        tvlLamports: live.config ? live.config.totalLamports.toString() : "0",
        tvlPqsol: live.config ? formatUnits(live.config.totalLamports, STPQSOL_DECIMALS) : "0",
        totalRewardsInjected: live.config ? live.config.totalRewardsInjected.toString() : "0",
        state: formatConfigJson(live.config, live.configPda),
        comparison: UPSTREAM_COMPARISON,
      });
    }),
  );

  router.get(
    "/api/stake-pool/quote",
    wrap(async (req, res) => {
      const side = String(req.query.side || "").trim().toLowerCase();
      if (side !== "deposit" && side !== "withdraw") {
        throw httpError(400, "side must be 'deposit' or 'withdraw'");
      }
      const amount = parseU64(req.query.amount, "amount", { allowZero: false });
      const mode = String(req.query.mode || "instant").trim().toLowerCase();
      const applyFee = mode !== "delayed" && req.query.applyFee !== "0" && req.query.applyFee !== "false";

      const pid = getPid();
      const live = await fetchLiveConfig(rpc, pid);
      const totalLamports = live.config ? live.config.totalLamports : 0n;
      const poolTokenSupply = live.config ? live.config.poolTokenSupply : 0n;
      const depositFeeBps = live.config ? live.config.depositFeeBps : DEFAULT_DEPOSIT_FEE_BPS;
      const withdrawalFeeBps = live.config
        ? live.config.withdrawalFeeBps
        : DEFAULT_WITHDRAWAL_FEE_BPS;

      if (side === "deposit") {
        const q = quoteDeposit({
          lamportsIn: amount,
          totalLamports,
          poolTokenSupply,
          depositFeeBps,
        });
        res.json({
          side: q.side,
          lamportsIn: q.lamportsIn.toString(),
          grossPoolTokens: q.grossPoolTokens.toString(),
          feePoolTokens: q.feePoolTokens.toString(),
          netPoolTokens: q.netPoolTokens.toString(),
          netOutDisplay: formatUnits(q.netPoolTokens, STPQSOL_DECIMALS),
          depositFeeBps: q.depositFeeBps,
          exchangeRateE9: q.exchangeRateE9.toString(),
          exchangeRateDisplay: `1 stPQSOL = ${q.exchangeRateDisplay} PQSOL`,
          initialized: live.initialized,
        });
        return;
      }

      const q = quoteWithdraw({
        poolTokensIn: amount,
        totalLamports,
        poolTokenSupply,
        withdrawalFeeBps,
        applyFee,
      });
      res.json({
        side: q.side,
        mode: applyFee ? "instant" : "delayed",
        poolTokensIn: q.poolTokensIn.toString(),
        grossLamports: q.grossLamports.toString(),
        feeLamports: q.feeLamports.toString(),
        netLamports: q.netLamports.toString(),
        netOutDisplay: formatUnits(q.netLamports, STPQSOL_DECIMALS),
        withdrawalFeeBps: q.withdrawalFeeBps,
        exchangeRateE9: q.exchangeRateE9.toString(),
        exchangeRateDisplay: `1 stPQSOL = ${q.exchangeRateDisplay} PQSOL`,
        initialized: live.initialized,
      });
    }),
  );

  router.get(
    "/api/stake-pool/tickets/:owner",
    wrap(async (req, res) => {
      const pid = getPid();
      const owner = toPublicKey(req.params.owner, "owner");
      if (!rpc || typeof rpc.getProgramAccounts !== "function") {
        throw httpError(503, "RPC getProgramAccounts unavailable");
      }

      let currentEpoch = null;
      if (typeof rpc.getEpochInfo === "function") {
        try {
          const info = await rpc.getEpochInfo();
          if (info && info.epoch !== undefined) {
            currentEpoch = BigInt(info.epoch);
          }
        } catch {
          currentEpoch = null;
        }
      }

      const accounts = await rpc.getProgramAccounts(pid, {
        filters: [
          { dataSize: TICKET_SIZE },
          { memcmp: { offset: 8, bytes: owner.toBase58() } },
        ],
      });

      const tickets = [];
      for (const entry of accounts || []) {
        try {
          const decoded = decodeUnstakeTicket(entry.account?.data);
          if (!decoded.owner.equals(owner)) continue;
          tickets.push({
            address: entry.pubkey?.toBase58 ? entry.pubkey.toBase58() : String(entry.pubkey),
            owner: decoded.owner.toBase58(),
            ticketId: decoded.ticketId.toString(),
            lamportsAmount: decoded.lamportsAmount.toString(),
            pqsolAmount: formatUnits(decoded.lamportsAmount, STPQSOL_DECIMALS),
            createdEpoch: decoded.createdEpoch.toString(),
            claimableEpoch: decoded.claimableEpoch.toString(),
            claimable: currentEpoch === null ? null : currentEpoch >= decoded.claimableEpoch,
            bump: decoded.bump,
          });
        } catch {
          // Ignore unrelated accounts that fail discriminator validation.
        }
      }
      tickets.sort((a, b) => (BigInt(a.ticketId) < BigInt(b.ticketId) ? -1 : 1));

      res.json({
        programId: pid.toBase58(),
        owner: owner.toBase58(),
        currentEpoch: currentEpoch === null ? null : currentEpoch.toString(),
        tickets,
      });
    }),
  );

  router.get(
    "/api/stake-pool/metadata.json",
    wrap(async (req, res) => {
      const pid = getPid();
      const [mintPda] = deriveStPqsolMintPda(pid);
      const [configPda] = deriveStakePoolConfigPda(pid);
      const origin = `${req.protocol}://${req.get("host") || "pqsol.xyz"}`;
      res.set("Cache-Control", "public, max-age=300");
      res.json({
        name: "Liquid Staked PQSOL",
        symbol: "stPQSOL",
        description:
          "Post-quantum liquid staking token for PQSOL L1 (Agave 5 SBPFv3, SIMD-0759 ML-DSA-44). Backed 1:1+ by delegated PQSOL validator stake and the 70/27/3 ecosystem fee loop.",
        image: `${origin}/stpqsol.png`,
        external_url: `${origin}/staking`,
        decimals: STPQSOL_DECIMALS,
        mint: mintPda.toBase58(),
        poolConfig: configPda.toBase58(),
        programId: pid.toBase58(),
        attributes: [
          { trait_type: "Standard", value: "SPL Token" },
          { trait_type: "Signature Scheme", value: "ML-DSA-44 (SIMD-0759)" },
          { trait_type: "Runtime", value: "SBPFv3 (e_flags=3)" },
        ],
      });
    }),
  );

  router.get(
    "/api/stake-pool/validators",
    wrap(async (_req, res) => {
      const pid = getPid();
      const [validatorListPda] = deriveValidatorListPda(pid);
      if (!rpc || typeof rpc.getAccountInfo !== "function") {
        throw httpError(503, "RPC getAccountInfo unavailable");
      }
      const info = await rpc.getAccountInfo(validatorListPda);
      if (!info || !info.data) {
        res.json({
          programId: pid.toBase58(),
          validatorListPda: validatorListPda.toBase58(),
          initialized: false,
          count: 0,
          maxValidators: MAX_VALIDATORS,
          totalActiveStakeLamports: "0",
          totalActiveStakePqsol: "0",
          validators: [],
        });
        return;
      }
      const decoded = decodeValidatorList(info.data);
      let totalActive = 0n;
      const validators = decoded.validators.map((v) => {
        totalActive += v.activeStakeLamports;
        return {
          voteAccount: v.voteAccount.toBase58(),
          stakeAccount: v.stakeAccount.toBase58(),
          activeStakeLamports: v.activeStakeLamports.toString(),
          activeStakePqsol: formatUnits(v.activeStakeLamports, STPQSOL_DECIMALS),
          transientStakeLamports: v.transientStakeLamports.toString(),
          lastUpdateEpoch: v.lastUpdateEpoch.toString(),
          status: v.status,
          statusLabel: v.statusLabel,
        };
      });
      res.json({
        programId: pid.toBase58(),
        validatorListPda: validatorListPda.toBase58(),
        initialized: true,
        count: decoded.count,
        maxValidators: decoded.maxValidators,
        totalActiveStakeLamports: totalActive.toString(),
        totalActiveStakePqsol: formatUnits(totalActive, STPQSOL_DECIMALS),
        validators,
      });
    }),
  );

  router.post(
    "/api/stake-pool/build/:action",
    wrap(async (req, res) => {
      const pid = getPid();
      const action = String(req.params.action || "").trim().toLowerCase();
      const body = req.body || {};
      const [configPda] = deriveStakePoolConfigPda(pid);
      const [mintPda] = deriveStPqsolMintPda(pid);
      const [reservePda] = deriveReserveVaultPda(pid);

      let ix;
      const extra = {};

      switch (action) {
        case "deposit": {
          const user = toPublicKey(body.user || body.owner, "user");
          const lamportsIn = parseU64(body.lamportsIn ?? body.amount, "lamportsIn", {
            allowZero: false,
          });
          const minPoolTokensOut = parseU64(body.minPoolTokensOut ?? 0, "minPoolTokensOut");
          ix = buildDepositPqsolIx({
            programId: pid,
            user,
            userTokenAccount: body.userTokenAccount,
            lamportsIn,
            minPoolTokensOut,
          });
          break;
        }
        case "withdraw-instant": {
          const user = toPublicKey(body.user || body.owner, "user");
          const poolTokensIn = parseU64(body.poolTokensIn ?? body.amount, "poolTokensIn", {
            allowZero: false,
          });
          const minLamportsOut = parseU64(body.minLamportsOut ?? 0, "minLamportsOut");
          ix = buildWithdrawInstantIx({
            programId: pid,
            user,
            userTokenAccount: body.userTokenAccount,
            destination: body.destination,
            poolTokensIn,
            minLamportsOut,
          });
          break;
        }
        case "order-unstake": {
          const owner = toPublicKey(body.owner || body.user, "owner");
          const ticketId = parseU64(body.ticketId, "ticketId");
          const poolTokensIn = parseU64(body.poolTokensIn ?? body.amount, "poolTokensIn", {
            allowZero: false,
          });
          const [ticketPda] = deriveUnstakeTicketPda(pid, owner, ticketId);
          ix = buildOrderUnstakeIx({
            programId: pid,
            owner,
            ownerTokenAccount: body.ownerTokenAccount || body.userTokenAccount,
            ticketId,
            poolTokensIn,
          });
          extra.ticketPda = ticketPda.toBase58();
          break;
        }
        case "claim-unstake": {
          const owner = toPublicKey(body.owner || body.user, "owner");
          const ticketId = parseU64(body.ticketId, "ticketId");
          const [ticketPda] = deriveUnstakeTicketPda(pid, owner, ticketId);
          ix = buildClaimUnstakeIx({
            programId: pid,
            owner,
            destination: body.destination,
            ticketId,
          });
          extra.ticketPda = ticketPda.toBase58();
          break;
        }
        case "inject-rewards": {
          const funder = toPublicKey(body.funder || body.user || body.owner, "funder");
          const lamportsIn = parseU64(body.lamportsIn ?? body.amount, "lamportsIn", {
            allowZero: false,
          });
          ix = buildInjectRewardsIx({
            programId: pid,
            funder,
            lamportsIn,
          });
          break;
        }
        case "init-validator-list": {
          const manager = toPublicKey(body.manager || body.user || body.owner, "manager");
          const [validatorListPda] = deriveValidatorListPda(pid);
          ix = buildInitValidatorListIx({ programId: pid, manager });
          extra.validatorList = validatorListPda.toBase58();
          break;
        }
        case "add-validator": {
          const manager = toPublicKey(body.manager || body.user || body.owner, "manager");
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const [validatorListPda] = deriveValidatorListPda(pid);
          const [validatorStakePda] = deriveValidatorStakePda(pid, voteAccount);
          ix = buildAddValidatorToPoolIx({ programId: pid, manager, voteAccount });
          extra.validatorList = validatorListPda.toBase58();
          extra.validatorStake = validatorStakePda.toBase58();
          break;
        }
        case "increase-stake": {
          const manager = toPublicKey(body.manager || body.user || body.owner, "manager");
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const lamports = parseU64(body.lamports ?? body.amount, "lamports", {
            allowZero: false,
          });
          const transientSeed =
            body.transientSeed !== undefined && body.transientSeed !== null && body.transientSeed !== ""
              ? parseU64(body.transientSeed, "transientSeed")
              : null;
          const [validatorListPda] = deriveValidatorListPda(pid);
          const [validatorStakePda] = deriveValidatorStakePda(pid, voteAccount);
          ix = buildIncreaseValidatorStakeIx({
            programId: pid,
            manager,
            voteAccount,
            lamports,
            transientSeed,
          });
          extra.validatorList = validatorListPda.toBase58();
          extra.validatorStake = validatorStakePda.toBase58();
          if (transientSeed !== null) {
            const [transientPda] = deriveTransientStakePda(pid, voteAccount, transientSeed);
            extra.transientStake = transientPda.toBase58();
          }
          break;
        }
        case "decrease-stake": {
          const manager = toPublicKey(body.manager || body.user || body.owner, "manager");
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const [validatorListPda] = deriveValidatorListPda(pid);
          const [validatorStakePda] = deriveValidatorStakePda(pid, voteAccount);
          ix = buildDecreaseValidatorStakeIx({ programId: pid, manager, voteAccount });
          extra.validatorList = validatorListPda.toBase58();
          extra.validatorStake = validatorStakePda.toBase58();
          break;
        }
        case "harvest-stake": {
          const manager = toPublicKey(body.manager || body.user || body.owner, "manager");
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const lamports = parseU64(body.lamports ?? body.amount, "lamports", {
            allowZero: false,
          });
          const [validatorListPda] = deriveValidatorListPda(pid);
          const [validatorStakePda] = deriveValidatorStakePda(pid, voteAccount);
          ix = buildHarvestValidatorStakeIx({
            programId: pid,
            manager,
            voteAccount,
            lamports,
          });
          extra.validatorList = validatorListPda.toBase58();
          extra.validatorStake = validatorStakePda.toBase58();
          break;
        }
        case "set-staker": {
          const manager = toPublicKey(body.manager || body.owner || body.user, "manager");
          const newStaker = toPublicKey(body.newStaker || body.staker, "newStaker");
          const [stakerRolePda] = deriveStakerRolePda(pid);
          ix = buildSetStakerIx({ programId: pid, manager, newStaker });
          extra.stakerRole = stakerRolePda.toBase58();
          break;
        }
        case "update-validator-balance": {
          const authority = toPublicKey(
            body.authority || body.manager || body.user || body.owner,
            "authority",
          );
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const transientSeed = parseU64(body.transientSeed ?? 0, "transientSeed");
          const [validatorListPda] = deriveValidatorListPda(pid);
          const [validatorStakePda] = deriveValidatorStakePda(pid, voteAccount);
          const [transientStakePda] = deriveTransientStakePda(pid, voteAccount, transientSeed);
          ix = buildUpdateValidatorBalanceIx({
            programId: pid,
            authority,
            voteAccount,
            transientSeed,
          });
          extra.validatorList = validatorListPda.toBase58();
          extra.validatorStake = validatorStakePda.toBase58();
          extra.transientStake = transientStakePda.toBase58();
          break;
        }
        case "remove-validator": {
          const authority = toPublicKey(
            body.authority || body.manager || body.staker || body.user,
            "authority",
          );
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const [validatorListPda] = deriveValidatorListPda(pid);
          ix = buildRemoveValidatorIx({
            programId: pid,
            authority,
            voteAccount,
            useStakerRole: Boolean(body.useStakerRole),
          });
          extra.validatorList = validatorListPda.toBase58();
          if (body.useStakerRole) {
            extra.stakerRole = deriveStakerRolePda(pid)[0].toBase58();
          }
          break;
        }
        case "deposit-stake": {
          const user = toPublicKey(body.user || body.owner, "user");
          const userStakeAccount = toPublicKey(body.userStakeAccount, "userStakeAccount");
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const minPoolTokensOut = parseU64(body.minPoolTokensOut ?? 0, "minPoolTokensOut");
          const [validatorListPda] = deriveValidatorListPda(pid);
          const [validatorStakePda] = deriveValidatorStakePda(pid, voteAccount);
          ix = buildDepositStakeIx({
            programId: pid,
            user,
            userTokenAccount: body.userTokenAccount,
            userStakeAccount,
            voteAccount,
            minPoolTokensOut,
          });
          extra.validatorList = validatorListPda.toBase58();
          extra.validatorStake = validatorStakePda.toBase58();
          break;
        }
        case "withdraw-stake": {
          const user = toPublicKey(body.user || body.owner, "user");
          const voteAccount = toPublicKey(body.voteAccount, "voteAccount");
          const destStakeAccount = toPublicKey(body.destStakeAccount, "destStakeAccount");
          const poolTokensIn = parseU64(body.poolTokensIn ?? body.amount, "poolTokensIn", {
            allowZero: false,
          });
          const minLamportsOut = parseU64(body.minLamportsOut ?? 0, "minLamportsOut");
          const [validatorListPda] = deriveValidatorListPda(pid);
          const [validatorStakePda] = deriveValidatorStakePda(pid, voteAccount);
          ix = buildWithdrawStakeIx({
            programId: pid,
            user,
            userTokenAccount: body.userTokenAccount,
            voteAccount,
            destStakeAccount,
            poolTokensIn,
            minLamportsOut,
            destStakeSigner: Boolean(body.destStakeSigner),
          });
          extra.validatorList = validatorListPda.toBase58();
          extra.validatorStake = validatorStakePda.toBase58();
          break;
        }
        default:
          throw httpError(
            400,
            `unsupported stake-pool action '${action}' (expected deposit, withdraw-instant, order-unstake, claim-unstake, inject-rewards, init-validator-list, add-validator, increase-stake, decrease-stake, harvest-stake, set-staker, update-validator-balance, remove-validator, deposit-stake, withdraw-stake)`,
          );
      }

      const serialized = serializeIxMeta(ix);
      res.json({
        action,
        programId: pid.toBase58(),
        pdas: {
          config: configPda.toBase58(),
          poolMint: mintPda.toBase58(),
          reserveVault: reservePda.toBase58(),
          ...extra,
        },
        signersRequired: 1,
        maxWireBytes: MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
        instruction: serialized,
        instructions: [serialized],
      });
    }),
  );

  return router;
}
