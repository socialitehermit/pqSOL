/**
 * PQ Pump.fun + PumpSwap protocol helpers, instruction codecs (Tags 7..13),
 * state decoders, exact u128-equivalent math, OHLCV candle aggregation,
 * ML-DSA-44 wire-size comparison, and Express API router for `edge-amm`.
 *
 * Byte-for-byte mirror of `programs/edge-amm/src/{state,math,lib}.rs`.
 */
import express from "express";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  AMM_DEFAULTS,
  POOL_DISCRIMINATOR,
  computeBuyQuote,
  computeSellQuote,
  decodeMarketConfig,
  decodePool,
  deriveBurnSinkPda,
  deriveEdgeVaultPda,
  deriveMarketConfigPda,
  derivePoolPda,
  deriveTokenVaultPda,
  deriveTreasuryPda,
} from "./programs.js";
import {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  compileV2Message,
} from "./pq.js";
import { base58Encode, httpError } from "./util.js";

/* ------------------------------------------------------------------ */
/* Constants & discriminators (match programs/edge-amm/src/state.rs)   */
/* ------------------------------------------------------------------ */

export const PQ_TAGS = Object.freeze({
  CREATE_MARKET_PQ: 7,
  COLLECT_CREATOR_FEE: 8,
  CREATE_AMM_POOL: 9,
  DEPOSIT_LIQUIDITY: 10,
  WITHDRAW_LIQUIDITY: 11,
  MULTI_HOP_SWAP: 12,
  AMM_SWAP: 13,
});

export const PQ_MINT_SEED = Buffer.from("pq-mint", "utf8");
export const PQ_CREATOR_TOK_SEED = Buffer.from("pq-creator-tok", "utf8");
export const PQ_CREATOR_FEE_SEED = Buffer.from("pq-creator-fee", "utf8");
export const CREATOR_VAULT_SEED = Buffer.from("creator-vault", "utf8");
export const PQ_AMM_POOL_SEED = Buffer.from("pq-amm-pool", "utf8");
export const PQ_LP_MINT_SEED = Buffer.from("pq-lp-mint", "utf8");
export const PQ_AMM_EDGE_VAULT_SEED = Buffer.from("pq-amm-edge", "utf8");
export const PQ_AMM_TOKEN_VAULT_SEED = Buffer.from("pq-amm-tok", "utf8");

export const CREATOR_FEE_DISCRIMINATOR = Buffer.from("PQCFEE01", "ascii");
export const AMM_POOL_DISCRIMINATOR = Buffer.from("PQPSWP01", "ascii");

export const CREATOR_FEE_SIZE = 64;
export const AMM_POOL_SIZE = 288;

export const MAX_NAME_LEN = 32;
export const MAX_SYMBOL_LEN = 10;
export const MAX_URI_LEN = 128;
export const MAX_CREATOR_FEE_BPS = 100;
export const MAX_LP_FEE_BPS = 300;
export const PUMPSWAP_DEFAULT_PROTOCOL_FEE_BPS = 5;
export const MINIMUM_LIQUIDITY = 1000n;
export const BPS_DENOMINATOR = 10_000n;
export const U64_MAX = (1n << 64n) - 1n;

export const PQ_MAX_V2_WIRE_BYTES = 4928;
export const UPSTREAM_PUMP_PROGRAM_ID =
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const UPSTREAM_PUMPSWAP_PROGRAM_ID =
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";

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

function u64Buf(value, field) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(toU64(value, field), 0);
  return b;
}

function u16Buf(value, field) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(toU16(value, field), 0);
  return b;
}

function utf8Capped(value, maxLen, field) {
  if (typeof value !== "string") throw invalid(`${field} must be a string`);
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > maxLen) {
    throw invalid(`${field} exceeds ${maxLen} bytes`);
  }
  return bytes;
}

function toBuffer(data, label) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "base64");
  throw invalid(`${label} data is unreadable`);
}

function readPubkey(buf, off) {
  return new PublicKey(buf.subarray(off, off + 32));
}

function writePubkey(buf, off, value, field) {
  toPubkey(value, field).toBuffer().copy(buf, off);
}

/* ------------------------------------------------------------------ */
/* PDA helpers (match programs/edge-amm/src/state.rs)                  */
/* ------------------------------------------------------------------ */

export function derivePqMintPda(programId, creator, salt) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [PQ_MINT_SEED, toPubkey(creator, "creator").toBuffer(), u64Buf(salt, "salt")],
    toPubkey(programId, "programId"),
  );
  return pda;
}

export function derivePqCreatorTokPda(programId, creator, mint) {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      PQ_CREATOR_TOK_SEED,
      toPubkey(creator, "creator").toBuffer(),
      toPubkey(mint, "mint").toBuffer(),
    ],
    toPubkey(programId, "programId"),
  );
  return pda;
}

export function deriveCreatorFeePda(programId, pool) {
  const [pda] = PublicKey.findProgramAddressSync(
    [PQ_CREATOR_FEE_SEED, toPubkey(pool, "pool").toBuffer()],
    toPubkey(programId, "programId"),
  );
  return pda;
}

export function deriveCreatorVaultPda(programId, creator) {
  const [pda] = PublicKey.findProgramAddressSync(
    [CREATOR_VAULT_SEED, toPubkey(creator, "creator").toBuffer()],
    toPubkey(programId, "programId"),
  );
  return pda;
}

export function deriveAmmPoolPda(programId, mint, poolIndex = 0) {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      PQ_AMM_POOL_SEED,
      toPubkey(mint, "mint").toBuffer(),
      u16Buf(poolIndex, "poolIndex"),
    ],
    toPubkey(programId, "programId"),
  );
  return pda;
}

export function deriveLpMintPda(programId, ammPool) {
  const [pda] = PublicKey.findProgramAddressSync(
    [PQ_LP_MINT_SEED, toPubkey(ammPool, "ammPool").toBuffer()],
    toPubkey(programId, "programId"),
  );
  return pda;
}

export function deriveAmmEdgeVaultPda(programId, ammPool) {
  const [pda] = PublicKey.findProgramAddressSync(
    [PQ_AMM_EDGE_VAULT_SEED, toPubkey(ammPool, "ammPool").toBuffer()],
    toPubkey(programId, "programId"),
  );
  return pda;
}

export function deriveAmmTokenVaultPda(programId, ammPool) {
  const [pda] = PublicKey.findProgramAddressSync(
    [PQ_AMM_TOKEN_VAULT_SEED, toPubkey(ammPool, "ammPool").toBuffer()],
    toPubkey(programId, "programId"),
  );
  return pda;
}

/* ------------------------------------------------------------------ */
/* State encoders & decoders                                           */
/* ------------------------------------------------------------------ */

export function encodeCreatorFeeConfig(cfg = {}) {
  const buf = Buffer.alloc(CREATOR_FEE_SIZE);
  CREATOR_FEE_DISCRIMINATOR.copy(buf, 0);
  writePubkey(buf, 8, cfg.creator ?? SystemProgram.programId, "creator");
  const bps = toU16(cfg.creatorFeeBps ?? 0, "creatorFeeBps");
  if (bps > MAX_CREATOR_FEE_BPS) {
    throw invalid(`creatorFeeBps cannot exceed ${MAX_CREATOR_FEE_BPS}`);
  }
  buf.writeUInt16LE(bps, 40);
  buf.writeBigUInt64LE(toU64(cfg.accruedLamports ?? 0n, "accruedLamports"), 42);
  buf[50] = toU8(cfg.bump ?? 0, "bump");
  buf[51] = toU8(cfg.vaultBump ?? 0, "vaultBump");
  return buf;
}

export function decodeCreatorFeeConfig(data) {
  const buf = toBuffer(data, "CreatorFeeConfig");
  if (buf.length < CREATOR_FEE_SIZE) {
    throw invalid(`CreatorFeeConfig must be at least ${CREATOR_FEE_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(CREATOR_FEE_DISCRIMINATOR)) {
    throw invalid("CreatorFeeConfig discriminator mismatch");
  }
  const creator = readPubkey(buf, 8);
  return {
    discriminator: "PQCFEE01",
    creator: creator.toBase58(),
    creatorPubkey: creator,
    creatorFeeBps: buf.readUInt16LE(40),
    accruedLamports: buf.readBigUInt64LE(42),
    bump: buf[50],
    vaultBump: buf[51],
  };
}

export function encodeAmmPool(pool = {}) {
  const buf = Buffer.alloc(AMM_POOL_SIZE);
  AMM_POOL_DISCRIMINATOR.copy(buf, 0);
  writePubkey(buf, 8, pool.mint ?? SystemProgram.programId, "mint");
  writePubkey(buf, 40, pool.creator ?? SystemProgram.programId, "creator");
  writePubkey(buf, 72, pool.lpMint ?? SystemProgram.programId, "lpMint");
  writePubkey(buf, 104, pool.edgeVault ?? SystemProgram.programId, "edgeVault");
  writePubkey(buf, 136, pool.tokenVault ?? SystemProgram.programId, "tokenVault");
  buf.writeUInt16LE(toU16(pool.poolIndex ?? 0, "poolIndex"), 168);
  buf.writeUInt16LE(toU16(pool.lpFeeBps ?? 20, "lpFeeBps"), 170);
  buf.writeUInt16LE(
    toU16(pool.protocolFeeBps ?? PUMPSWAP_DEFAULT_PROTOCOL_FEE_BPS, "protocolFeeBps"),
    172,
  );
  buf.writeUInt16LE(toU16(pool.creatorFeeBps ?? 0, "creatorFeeBps"), 174);
  buf.writeBigUInt64LE(toU64(pool.baseReserves ?? 0n, "baseReserves"), 176);
  buf.writeBigUInt64LE(toU64(pool.quoteEdgeReserves ?? 0n, "quoteEdgeReserves"), 184);
  buf.writeBigUInt64LE(toU64(pool.lpSupply ?? 0n, "lpSupply"), 192);
  buf.writeBigUInt64LE(toU64(pool.volumeEdge ?? 0n, "volumeEdge"), 200);
  buf.writeBigUInt64LE(toU64(pool.tradeCount ?? 0n, "tradeCount"), 208);
  buf.writeBigUInt64LE(toU64(pool.createdSlot ?? 0n, "createdSlot"), 216);
  buf.writeBigUInt64LE(toU64(pool.accruedCreatorFees ?? 0n, "accruedCreatorFees"), 224);
  buf.writeBigUInt64LE(toU64(pool.accruedProtocolFees ?? 0n, "accruedProtocolFees"), 232);
  buf[240] = pool.isGraduatedLocked ? 1 : 0;
  buf[241] = toU8(pool.decimals ?? 6, "decimals");
  buf[242] = toU8(pool.poolBump ?? 0, "poolBump");
  buf[243] = toU8(pool.lpMintBump ?? 0, "lpMintBump");
  buf[244] = toU8(pool.edgeVaultBump ?? 0, "edgeVaultBump");
  buf[245] = toU8(pool.tokenVaultBump ?? 0, "tokenVaultBump");
  return buf;
}

export function decodeAmmPool(data) {
  const buf = toBuffer(data, "AmmPool");
  if (buf.length < AMM_POOL_SIZE) {
    throw invalid(`AmmPool must be at least ${AMM_POOL_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(AMM_POOL_DISCRIMINATOR)) {
    throw invalid("AmmPool discriminator mismatch");
  }
  const mint = readPubkey(buf, 8);
  const creator = readPubkey(buf, 40);
  const lpMint = readPubkey(buf, 72);
  const edgeVault = readPubkey(buf, 104);
  const tokenVault = readPubkey(buf, 136);
  const baseReserves = buf.readBigUInt64LE(176);
  const quoteEdgeReserves = buf.readBigUInt64LE(184);
  const decimals = buf[241];
  const priceEdge =
    baseReserves > 0n
      ? (Number(quoteEdgeReserves) / 1e9) / (Number(baseReserves) / 10 ** decimals)
      : 0;
  return {
    discriminator: "PQPSWP01",
    kind: "amm",
    mint: mint.toBase58(),
    creator: creator.toBase58(),
    lpMint: lpMint.toBase58(),
    edgeVault: edgeVault.toBase58(),
    tokenVault: tokenVault.toBase58(),
    poolIndex: buf.readUInt16LE(168),
    lpFeeBps: buf.readUInt16LE(170),
    protocolFeeBps: buf.readUInt16LE(172),
    creatorFeeBps: buf.readUInt16LE(174),
    baseReserves,
    quoteEdgeReserves,
    lpSupply: buf.readBigUInt64LE(192),
    volumeEdge: buf.readBigUInt64LE(200),
    tradeCount: buf.readBigUInt64LE(208),
    createdSlot: buf.readBigUInt64LE(216),
    accruedCreatorFees: buf.readBigUInt64LE(224),
    accruedProtocolFees: buf.readBigUInt64LE(232),
    isGraduatedLocked: buf[240] !== 0,
    decimals,
    poolBump: buf[242],
    lpMintBump: buf[243],
    edgeVaultBump: buf[244],
    tokenVaultBump: buf[245],
    priceEdge,
  };
}

/* ------------------------------------------------------------------ */
/* Instruction data encoders & decoders (Tags 7..13)                   */
/* ------------------------------------------------------------------ */

export function encodeCreateMarketPqData({
  salt = 0n,
  name,
  symbol,
  uri = "",
  initialBuyEdgeLamports = 0n,
  minTokensOut = 0n,
  creatorFeeBps = 0,
} = {}) {
  const nameBytes = utf8Capped(name, MAX_NAME_LEN, "name");
  const symbolBytes = utf8Capped(symbol, MAX_SYMBOL_LEN, "symbol");
  const uriBytes = utf8Capped(uri, MAX_URI_LEN, "uri");
  const feeBps = toU16(creatorFeeBps, "creatorFeeBps");
  if (feeBps > MAX_CREATOR_FEE_BPS) {
    throw invalid(`creatorFeeBps cannot exceed ${MAX_CREATOR_FEE_BPS}`);
  }
  const total =
    1 + 8 + 1 + nameBytes.length + 1 + symbolBytes.length + 1 + uriBytes.length + 8 + 8 + 2;
  const buf = Buffer.alloc(total);
  let off = 0;
  buf[off++] = PQ_TAGS.CREATE_MARKET_PQ;
  buf.writeBigUInt64LE(toU64(salt, "salt"), off);
  off += 8;
  buf[off++] = nameBytes.length;
  nameBytes.copy(buf, off);
  off += nameBytes.length;
  buf[off++] = symbolBytes.length;
  symbolBytes.copy(buf, off);
  off += symbolBytes.length;
  buf[off++] = uriBytes.length;
  uriBytes.copy(buf, off);
  off += uriBytes.length;
  buf.writeBigUInt64LE(toU64(initialBuyEdgeLamports, "initialBuyEdgeLamports"), off);
  off += 8;
  buf.writeBigUInt64LE(toU64(minTokensOut, "minTokensOut"), off);
  off += 8;
  buf.writeUInt16LE(feeBps, off);
  return buf;
}

export function decodeCreateMarketPqData(data) {
  const buf = toBuffer(data, "CreateMarketPq");
  if (buf.length < 1 + 8 + 3 + 18 || buf[0] !== PQ_TAGS.CREATE_MARKET_PQ) {
    throw invalid("invalid CreateMarketPq instruction data");
  }
  let off = 1;
  const salt = buf.readBigUInt64LE(off);
  off += 8;
  const nameLen = buf[off++];
  if (nameLen > MAX_NAME_LEN || off + nameLen >= buf.length) {
    throw invalid("invalid CreateMarketPq name");
  }
  const name = buf.subarray(off, off + nameLen).toString("utf8");
  off += nameLen;
  const symbolLen = buf[off++];
  if (symbolLen > MAX_SYMBOL_LEN || off + symbolLen >= buf.length) {
    throw invalid("invalid CreateMarketPq symbol");
  }
  const symbol = buf.subarray(off, off + symbolLen).toString("utf8");
  off += symbolLen;
  const uriLen = buf[off++];
  if (uriLen > MAX_URI_LEN || off + uriLen + 18 !== buf.length) {
    throw invalid("invalid CreateMarketPq uri or trailing bytes");
  }
  const uri = buf.subarray(off, off + uriLen).toString("utf8");
  off += uriLen;
  const initialBuyEdgeLamports = buf.readBigUInt64LE(off);
  off += 8;
  const minTokensOut = buf.readBigUInt64LE(off);
  off += 8;
  const creatorFeeBps = buf.readUInt16LE(off);
  if (creatorFeeBps > MAX_CREATOR_FEE_BPS) {
    throw invalid(`creatorFeeBps exceeds ${MAX_CREATOR_FEE_BPS}`);
  }
  return {
    tag: PQ_TAGS.CREATE_MARKET_PQ,
    salt,
    name,
    symbol,
    uri,
    initialBuyEdgeLamports,
    minTokensOut,
    creatorFeeBps,
  };
}

export function encodeCollectCreatorFeeData() {
  return Buffer.from([PQ_TAGS.COLLECT_CREATOR_FEE]);
}

export function decodeCollectCreatorFeeData(data) {
  const buf = toBuffer(data, "CollectCreatorFee");
  if (buf.length !== 1 || buf[0] !== PQ_TAGS.COLLECT_CREATOR_FEE) {
    throw invalid("invalid CollectCreatorFee instruction data");
  }
  return { tag: PQ_TAGS.COLLECT_CREATOR_FEE };
}

export function encodeCreateAmmPoolData({
  poolIndex = 0,
  baseAmountIn,
  quoteEdgeIn,
  lpFeeBps = 20,
} = {}) {
  const fee = toU16(lpFeeBps, "lpFeeBps");
  if (fee > MAX_LP_FEE_BPS) throw invalid(`lpFeeBps exceeds ${MAX_LP_FEE_BPS}`);
  const base = toU64(baseAmountIn, "baseAmountIn");
  const quote = toU64(quoteEdgeIn, "quoteEdgeIn");
  if (base === 0n || quote === 0n) {
    throw invalid("baseAmountIn and quoteEdgeIn must be positive");
  }
  const buf = Buffer.alloc(21);
  buf[0] = PQ_TAGS.CREATE_AMM_POOL;
  buf.writeUInt16LE(toU16(poolIndex, "poolIndex"), 1);
  buf.writeBigUInt64LE(base, 3);
  buf.writeBigUInt64LE(quote, 11);
  buf.writeUInt16LE(fee, 19);
  return buf;
}

export function decodeCreateAmmPoolData(data) {
  const buf = toBuffer(data, "CreateAmmPool");
  if (buf.length !== 21 || buf[0] !== PQ_TAGS.CREATE_AMM_POOL) {
    throw invalid("invalid CreateAmmPool instruction data");
  }
  return {
    tag: PQ_TAGS.CREATE_AMM_POOL,
    poolIndex: buf.readUInt16LE(1),
    baseAmountIn: buf.readBigUInt64LE(3),
    quoteEdgeIn: buf.readBigUInt64LE(11),
    lpFeeBps: buf.readUInt16LE(19),
  };
}

export function encodeDepositLiquidityData({
  lpTokensOut,
  maxBaseIn,
  maxQuoteEdgeIn,
} = {}) {
  const buf = Buffer.alloc(25);
  buf[0] = PQ_TAGS.DEPOSIT_LIQUIDITY;
  buf.writeBigUInt64LE(toU64(lpTokensOut, "lpTokensOut"), 1);
  buf.writeBigUInt64LE(toU64(maxBaseIn, "maxBaseIn"), 9);
  buf.writeBigUInt64LE(toU64(maxQuoteEdgeIn, "maxQuoteEdgeIn"), 17);
  return buf;
}

export function decodeDepositLiquidityData(data) {
  const buf = toBuffer(data, "DepositLiquidity");
  if (buf.length !== 25 || buf[0] !== PQ_TAGS.DEPOSIT_LIQUIDITY) {
    throw invalid("invalid DepositLiquidity instruction data");
  }
  return {
    tag: PQ_TAGS.DEPOSIT_LIQUIDITY,
    lpTokensOut: buf.readBigUInt64LE(1),
    maxBaseIn: buf.readBigUInt64LE(9),
    maxQuoteEdgeIn: buf.readBigUInt64LE(17),
  };
}

export function encodeWithdrawLiquidityData({
  lpTokensIn,
  minBaseOut,
  minQuoteEdgeOut,
} = {}) {
  const buf = Buffer.alloc(25);
  buf[0] = PQ_TAGS.WITHDRAW_LIQUIDITY;
  buf.writeBigUInt64LE(toU64(lpTokensIn, "lpTokensIn"), 1);
  buf.writeBigUInt64LE(toU64(minBaseOut, "minBaseOut"), 9);
  buf.writeBigUInt64LE(toU64(minQuoteEdgeOut, "minQuoteEdgeOut"), 17);
  return buf;
}

export function decodeWithdrawLiquidityData(data) {
  const buf = toBuffer(data, "WithdrawLiquidity");
  if (buf.length !== 25 || buf[0] !== PQ_TAGS.WITHDRAW_LIQUIDITY) {
    throw invalid("invalid WithdrawLiquidity instruction data");
  }
  return {
    tag: PQ_TAGS.WITHDRAW_LIQUIDITY,
    lpTokensIn: buf.readBigUInt64LE(1),
    minBaseOut: buf.readBigUInt64LE(9),
    minQuoteEdgeOut: buf.readBigUInt64LE(17),
  };
}

export function encodeMultiHopSwapData({ amountIn, minAmountOut } = {}) {
  const amt = toU64(amountIn, "amountIn");
  const minOut = toU64(minAmountOut, "minAmountOut");
  if (amt === 0n || minOut === 0n) {
    throw invalid("amountIn and minAmountOut must be positive");
  }
  const buf = Buffer.alloc(17);
  buf[0] = PQ_TAGS.MULTI_HOP_SWAP;
  buf.writeBigUInt64LE(amt, 1);
  buf.writeBigUInt64LE(minOut, 9);
  return buf;
}

export function decodeMultiHopSwapData(data) {
  const buf = toBuffer(data, "MultiHopSwap");
  if (buf.length !== 17 || buf[0] !== PQ_TAGS.MULTI_HOP_SWAP) {
    throw invalid("invalid MultiHopSwap instruction data");
  }
  return {
    tag: PQ_TAGS.MULTI_HOP_SWAP,
    amountIn: buf.readBigUInt64LE(1),
    minAmountOut: buf.readBigUInt64LE(9),
  };
}

export function encodeAmmSwapData({ isBuy, amountIn, minOut = 0n } = {}) {
  const amt = toU64(amountIn, "amountIn");
  if (amt === 0n) throw invalid("amountIn must be positive");
  const buf = Buffer.alloc(18);
  buf[0] = PQ_TAGS.AMM_SWAP;
  buf[1] = isBuy ? 1 : 0;
  buf.writeBigUInt64LE(amt, 2);
  buf.writeBigUInt64LE(toU64(minOut, "minOut"), 10);
  return buf;
}

export function decodeAmmSwapData(data) {
  const buf = toBuffer(data, "AmmSwap");
  if (buf.length !== 18 || buf[0] !== PQ_TAGS.AMM_SWAP || buf[1] > 1) {
    throw invalid("invalid AmmSwap instruction data");
  }
  return {
    tag: PQ_TAGS.AMM_SWAP,
    isBuy: buf[1] === 1,
    amountIn: buf.readBigUInt64LE(2),
    minOut: buf.readBigUInt64LE(10),
  };
}

/* ------------------------------------------------------------------ */
/* Instruction builders (1-signer ML-DSA-44 compatible)                */
/* ------------------------------------------------------------------ */

export function buildCreateMarketPqIx({
  programId,
  creator,
  salt = 0n,
  name,
  symbol,
  uri = "",
  initialBuyEdgeLamports = 0n,
  minTokensOut = 0n,
  creatorFeeBps = 0,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const creatorPk = toPubkey(creator, "creator");
  const mint = derivePqMintPda(pid, creatorPk, salt);
  const pool = derivePoolPda(pid, mint);
  const edgeVault = deriveEdgeVaultPda(pid, mint);
  const tokenVault = deriveTokenVaultPda(pid, mint);
  const creatorTok = derivePqCreatorTokPda(pid, creatorPk, mint);
  const keys = [
    { pubkey: creatorPk, isSigner: true, isWritable: true },
    { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: true },
    { pubkey: deriveBurnSinkPda(pid), isSigner: false, isWritable: true },
    { pubkey: deriveTreasuryPda(pid), isSigner: false, isWritable: true },
    { pubkey: mint, isSigner: false, isWritable: true },
    { pubkey: pool, isSigner: false, isWritable: true },
    { pubkey: edgeVault, isSigner: false, isWritable: true },
    { pubkey: tokenVault, isSigner: false, isWritable: true },
    { pubkey: creatorTok, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
  ];
  const feeBps = toU16(creatorFeeBps, "creatorFeeBps");
  const initBuy = toU64(initialBuyEdgeLamports, "initialBuyEdgeLamports");
  if (feeBps > 0) {
    keys.push({
      pubkey: deriveCreatorFeePda(pid, pool),
      isSigner: false,
      isWritable: true,
    });
    if (initBuy > 0n) {
      keys.push({
        pubkey: deriveCreatorVaultPda(pid, creatorPk),
        isSigner: false,
        isWritable: true,
      });
    }
  }
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: encodeCreateMarketPqData({
      salt,
      name,
      symbol,
      uri,
      initialBuyEdgeLamports: initBuy,
      minTokensOut,
      creatorFeeBps: feeBps,
    }),
  });
}

export function buildCollectCreatorFeeIx({ programId, creator } = {}) {
  const pid = toPubkey(programId, "programId");
  const creatorPk = toPubkey(creator, "creator");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorPk, isSigner: true, isWritable: true },
      {
        pubkey: deriveCreatorVaultPda(pid, creatorPk),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeCollectCreatorFeeData(),
  });
}

export function buildCreateAmmPoolIx({
  programId,
  creator,
  mint,
  creatorBaseTokenAccount,
  creatorLpTokenAccount = null,
  poolIndex = 0,
  baseAmountIn,
  quoteEdgeIn,
  lpFeeBps = 20,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const creatorPk = toPubkey(creator, "creator");
  const mintPk = toPubkey(mint, "mint");
  const ammPool = deriveAmmPoolPda(pid, mintPk, poolIndex);
  const lpMint = deriveLpMintPda(pid, ammPool);
  const edgeVault = deriveAmmEdgeVaultPda(pid, ammPool);
  const tokenVault = deriveAmmTokenVaultPda(pid, ammPool);
  const lpTok = creatorLpTokenAccount
    ? toPubkey(creatorLpTokenAccount, "creatorLpTokenAccount")
    : derivePqCreatorTokPda(pid, creatorPk, lpMint);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorPk, isSigner: true, isWritable: true },
      { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: false },
      { pubkey: mintPk, isSigner: false, isWritable: false },
      { pubkey: ammPool, isSigner: false, isWritable: true },
      { pubkey: lpMint, isSigner: false, isWritable: true },
      { pubkey: edgeVault, isSigner: false, isWritable: true },
      { pubkey: tokenVault, isSigner: false, isWritable: true },
      {
        pubkey: toPubkey(creatorBaseTokenAccount, "creatorBaseTokenAccount"),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: lpTok, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: encodeCreateAmmPoolData({
      poolIndex,
      baseAmountIn,
      quoteEdgeIn,
      lpFeeBps,
    }),
  });
}

export function buildDepositLiquidityIx({
  programId,
  user,
  mint,
  userBaseTokenAccount,
  userLpTokenAccount = null,
  poolIndex = 0,
  lpTokensOut,
  maxBaseIn,
  maxQuoteEdgeIn,
  includeRent = true,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const userPk = toPubkey(user, "user");
  const mintPk = toPubkey(mint, "mint");
  const ammPool = deriveAmmPoolPda(pid, mintPk, poolIndex);
  const lpMint = deriveLpMintPda(pid, ammPool);
  const lpTok = userLpTokenAccount
    ? toPubkey(userLpTokenAccount, "userLpTokenAccount")
    : derivePqCreatorTokPda(pid, userPk, lpMint);
  const keys = [
    { pubkey: userPk, isSigner: true, isWritable: true },
    { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: false },
    { pubkey: mintPk, isSigner: false, isWritable: false },
    { pubkey: ammPool, isSigner: false, isWritable: true },
    { pubkey: lpMint, isSigner: false, isWritable: true },
    {
      pubkey: deriveAmmEdgeVaultPda(pid, ammPool),
      isSigner: false,
      isWritable: true,
    },
    {
      pubkey: deriveAmmTokenVaultPda(pid, ammPool),
      isSigner: false,
      isWritable: true,
    },
    {
      pubkey: toPubkey(userBaseTokenAccount, "userBaseTokenAccount"),
      isSigner: false,
      isWritable: true,
    },
    { pubkey: lpTok, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  if (includeRent) {
    keys.push({ pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false });
  }
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: encodeDepositLiquidityData({ lpTokensOut, maxBaseIn, maxQuoteEdgeIn }),
  });
}

export function buildWithdrawLiquidityIx({
  programId,
  user,
  mint,
  userBaseTokenAccount,
  userLpTokenAccount,
  poolIndex = 0,
  lpTokensIn,
  minBaseOut,
  minQuoteEdgeOut,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const userPk = toPubkey(user, "user");
  const mintPk = toPubkey(mint, "mint");
  const ammPool = deriveAmmPoolPda(pid, mintPk, poolIndex);
  const lpMint = deriveLpMintPda(pid, ammPool);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: userPk, isSigner: true, isWritable: true },
      { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: false },
      { pubkey: mintPk, isSigner: false, isWritable: false },
      { pubkey: ammPool, isSigner: false, isWritable: true },
      { pubkey: lpMint, isSigner: false, isWritable: true },
      {
        pubkey: deriveAmmEdgeVaultPda(pid, ammPool),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: deriveAmmTokenVaultPda(pid, ammPool),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: toPubkey(userBaseTokenAccount, "userBaseTokenAccount"),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: toPubkey(userLpTokenAccount, "userLpTokenAccount"),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeWithdrawLiquidityData({
      lpTokensIn,
      minBaseOut,
      minQuoteEdgeOut,
    }),
  });
}

export function buildMultiHopSwapIx({
  programId,
  user,
  mintA,
  poolA,
  edgeVaultA,
  tokenVaultA,
  userTokenA,
  mintB,
  poolB,
  edgeVaultB,
  tokenVaultB,
  userTokenB,
  amountIn,
  minAmountOut,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const userPk = toPubkey(user, "user");
  const mintAPk = toPubkey(mintA, "mintA");
  const mintBPk = toPubkey(mintB, "mintB");
  const poolAPk = poolA ? toPubkey(poolA, "poolA") : derivePoolPda(pid, mintAPk);
  const poolBPk = poolB ? toPubkey(poolB, "poolB") : derivePoolPda(pid, mintBPk);
  const evA = edgeVaultA
    ? toPubkey(edgeVaultA, "edgeVaultA")
    : deriveEdgeVaultPda(pid, mintAPk);
  const tvA = tokenVaultA
    ? toPubkey(tokenVaultA, "tokenVaultA")
    : deriveTokenVaultPda(pid, mintAPk);
  const evB = edgeVaultB
    ? toPubkey(edgeVaultB, "edgeVaultB")
    : deriveEdgeVaultPda(pid, mintBPk);
  const tvB = tokenVaultB
    ? toPubkey(tokenVaultB, "tokenVaultB")
    : deriveTokenVaultPda(pid, mintBPk);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: userPk, isSigner: true, isWritable: true },
      { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: true },
      { pubkey: deriveBurnSinkPda(pid), isSigner: false, isWritable: true },
      { pubkey: deriveTreasuryPda(pid), isSigner: false, isWritable: true },
      { pubkey: mintAPk, isSigner: false, isWritable: false },
      { pubkey: poolAPk, isSigner: false, isWritable: true },
      { pubkey: evA, isSigner: false, isWritable: true },
      { pubkey: tvA, isSigner: false, isWritable: true },
      { pubkey: toPubkey(userTokenA, "userTokenA"), isSigner: false, isWritable: true },
      { pubkey: mintBPk, isSigner: false, isWritable: false },
      { pubkey: poolBPk, isSigner: false, isWritable: true },
      { pubkey: evB, isSigner: false, isWritable: true },
      { pubkey: tvB, isSigner: false, isWritable: true },
      { pubkey: toPubkey(userTokenB, "userTokenB"), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeMultiHopSwapData({ amountIn, minAmountOut }),
  });
}

export function buildAmmSwapIx({
  programId,
  user,
  mint,
  userBaseTokenAccount,
  poolIndex = 0,
  isBuy,
  amountIn,
  minOut = 0n,
  creatorVault = null,
} = {}) {
  const pid = toPubkey(programId, "programId");
  const userPk = toPubkey(user, "user");
  const mintPk = toPubkey(mint, "mint");
  const ammPool = deriveAmmPoolPda(pid, mintPk, poolIndex);
  const keys = [
    { pubkey: userPk, isSigner: true, isWritable: true },
    { pubkey: deriveMarketConfigPda(pid), isSigner: false, isWritable: true },
    { pubkey: deriveBurnSinkPda(pid), isSigner: false, isWritable: true },
    { pubkey: deriveTreasuryPda(pid), isSigner: false, isWritable: true },
    { pubkey: mintPk, isSigner: false, isWritable: false },
    { pubkey: ammPool, isSigner: false, isWritable: true },
    {
      pubkey: deriveAmmEdgeVaultPda(pid, ammPool),
      isSigner: false,
      isWritable: true,
    },
    {
      pubkey: deriveAmmTokenVaultPda(pid, ammPool),
      isSigner: false,
      isWritable: true,
    },
    {
      pubkey: toPubkey(userBaseTokenAccount, "userBaseTokenAccount"),
      isSigner: false,
      isWritable: true,
    },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  if (creatorVault) {
    keys.push({
      pubkey: toPubkey(creatorVault, "creatorVault"),
      isSigner: false,
      isWritable: true,
    });
  }
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: encodeAmmSwapData({ isBuy, amountIn, minOut }),
  });
}

/* ------------------------------------------------------------------ */
/* Exact BigInt math (mirrors programs/edge-amm/src/math.rs)           */
/* ------------------------------------------------------------------ */

export function isqrtBigInt(n) {
  const x = BigInt(n);
  if (x < 0n) throw invalid("isqrt requires non-negative input");
  if (x < 2n) return x;
  let bits = x.toString(2).length;
  let x0 = 1n << BigInt((bits + 1) >> 1);
  while (true) {
    const x1 = (x0 + x / x0) >> 1n;
    if (x1 >= x0) return x0;
    x0 = x1;
  }
}

export function bpsOf(amount, bps) {
  const a = toU64(amount, "amount");
  const b = toU16(bps, "bps");
  if (b > 10_000) throw invalid("bps exceeds 10000");
  return (a * BigInt(b)) / BPS_DENOMINATOR;
}

export function splitCreatorFee(
  amount,
  tradeFeeBps = 100,
  burnShareBps = 8000,
  creatorFeeBps = 0,
) {
  const fee = bpsOf(amount, tradeFeeBps);
  const rawCreator = bpsOf(amount, creatorFeeBps);
  const creatorFee = rawCreator < fee ? rawCreator : fee;
  const protocolFee = fee - creatorFee;
  const burnFee = bpsOf(protocolFee, burnShareBps);
  const treasuryFee = protocolFee - burnFee;
  return { fee, creatorFee, protocolFee, burnFee, treasuryFee };
}

export function mulDivCeil(a, b, d) {
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(d);
  if (den === 0n) throw invalid("division by zero");
  if (num === 0n) return 0n;
  return (num - 1n) / den + 1n;
}

export function quoteInitialLpTokens(baseAmountIn, quoteEdgeIn) {
  const base = toU64(baseAmountIn, "baseAmountIn");
  const quote = toU64(quoteEdgeIn, "quoteEdgeIn");
  if (base === 0n || quote === 0n) {
    throw invalid("initial amounts must be positive");
  }
  const totalLp = isqrtBigInt(base * quote);
  if (totalLp <= MINIMUM_LIQUIDITY) {
    throw invalid("initial liquidity must exceed MINIMUM_LIQUIDITY (1000)");
  }
  return {
    totalLpSupply: totalLp,
    lockedLiquidity: MINIMUM_LIQUIDITY,
    userLpMinted: totalLp - MINIMUM_LIQUIDITY,
  };
}

export function quoteAmmDeposit(pool, lpTokensOut) {
  if (pool.isGraduatedLocked) throw invalid("pool liquidity is permanently locked");
  const lpOut = toU64(lpTokensOut, "lpTokensOut");
  if (lpOut === 0n) throw invalid("lpTokensOut must be positive");
  const lpSupply = BigInt(pool.lpSupply);
  const baseReserves = BigInt(pool.baseReserves);
  const quoteReserves = BigInt(pool.quoteEdgeReserves);
  if (lpSupply === 0n || baseReserves === 0n || quoteReserves === 0n) {
    throw invalid("pool has no liquidity");
  }
  const baseIn = mulDivCeil(lpOut, baseReserves, lpSupply);
  const quoteEdgeIn = mulDivCeil(lpOut, quoteReserves, lpSupply);
  return { lpTokensOut: lpOut, baseIn, quoteEdgeIn };
}

export function quoteAmmWithdraw(pool, lpTokensIn) {
  if (pool.isGraduatedLocked) throw invalid("pool liquidity is permanently locked");
  const lpIn = toU64(lpTokensIn, "lpTokensIn");
  if (lpIn === 0n) throw invalid("lpTokensIn must be positive");
  const lpSupply = BigInt(pool.lpSupply);
  const maxWithdrawable = lpSupply > MINIMUM_LIQUIDITY ? lpSupply - MINIMUM_LIQUIDITY : 0n;
  if (lpIn > maxWithdrawable) {
    throw invalid("cannot withdraw locked MINIMUM_LIQUIDITY");
  }
  const baseOut = (lpIn * BigInt(pool.baseReserves)) / lpSupply;
  const quoteEdgeOut = (lpIn * BigInt(pool.quoteEdgeReserves)) / lpSupply;
  return { lpTokensIn: lpIn, baseOut, quoteEdgeOut };
}

export function quoteAmmBuy(
  pool,
  edgeIn,
  burnShareBps = 8000,
  chargeCreatorFee = false,
) {
  const input = toU64(edgeIn, "edgeIn");
  const baseRes = BigInt(pool.baseReserves);
  const quoteRes = BigInt(pool.quoteEdgeReserves);
  if (input === 0n || baseRes === 0n || quoteRes === 0n) {
    throw invalid("invalid AMM buy input or empty reserves");
  }
  const lpFee = bpsOf(input, pool.lpFeeBps);
  const protocolFee = bpsOf(input, pool.protocolFeeBps);
  const creatorFee = chargeCreatorFee ? bpsOf(input, pool.creatorFeeBps ?? 0) : 0n;
  const totalFee = lpFee + protocolFee + creatorFee;
  const netForSwap = input - totalFee;
  if (netForSwap <= 0n) throw invalid("zero net swap amount");
  const burnFee = bpsOf(protocolFee, burnShareBps);
  const treasuryFee = protocolFee - burnFee;
  const amountOut = (netForSwap * baseRes) / (quoteRes + netForSwap);
  if (amountOut <= 0n || amountOut >= baseRes) {
    throw invalid("invalid AMM buy output");
  }
  return {
    amountOut,
    grossQuote: input,
    lpFee,
    protocolFee,
    burnFee,
    treasuryFee,
    creatorFee,
    totalFee,
    vaultEdgeDelta: netForSwap + lpFee,
  };
}

export function quoteAmmSell(
  pool,
  baseIn,
  burnShareBps = 8000,
  chargeCreatorFee = false,
) {
  const input = toU64(baseIn, "baseIn");
  const baseRes = BigInt(pool.baseReserves);
  const quoteRes = BigInt(pool.quoteEdgeReserves);
  if (input === 0n || baseRes === 0n || quoteRes === 0n) {
    throw invalid("invalid AMM sell input or empty reserves");
  }
  const grossQuote = (input * quoteRes) / (baseRes + input);
  if (grossQuote <= 0n || grossQuote > quoteRes) {
    throw invalid("invalid AMM sell gross quote");
  }
  const lpFee = bpsOf(grossQuote, pool.lpFeeBps);
  const protocolFee = bpsOf(grossQuote, pool.protocolFeeBps);
  const creatorFee = chargeCreatorFee ? bpsOf(grossQuote, pool.creatorFeeBps ?? 0) : 0n;
  const totalFee = lpFee + protocolFee + creatorFee;
  const amountOut = grossQuote - totalFee;
  if (amountOut <= 0n) throw invalid("zero net sell output");
  const burnFee = bpsOf(protocolFee, burnShareBps);
  const treasuryFee = protocolFee - burnFee;
  return {
    amountOut,
    grossQuote,
    lpFee,
    protocolFee,
    burnFee,
    treasuryFee,
    creatorFee,
    totalFee,
    vaultEdgeDelta: grossQuote - lpFee,
  };
}

function isAmmPoolObj(pool) {
  return pool?.discriminator === "PQPSWP01" || pool?.kind === "amm";
}

export function quoteMultiHopSwap(
  poolA,
  poolB,
  amountIn,
  { tradeFeeBps = 100, burnShareBps = 8000 } = {},
) {
  const amtIn = toU64(amountIn, "amountIn");
  if (amtIn === 0n) throw invalid("amountIn must be positive");
  if (poolA.mint && poolB.mint && poolA.mint === poolB.mint) {
    throw invalid("multi-hop swap requires two distinct mints");
  }

  let hop1;
  if (isAmmPoolObj(poolA)) {
    const q = quoteAmmSell(poolA, amtIn, burnShareBps, false);
    hop1 = {
      venue: "pumpswap",
      midEdgeOut: q.amountOut,
      burnFee: q.burnFee,
      treasuryFee: q.treasuryFee,
      lpFee: q.lpFee,
      protocolFee: q.protocolFee,
      vaultEdgeDelta: q.vaultEdgeDelta,
    };
  } else {
    const q = computeSellQuote({
      tokensIn: amtIn,
      tradeFeeBps,
      burnShareBps,
      graduated: Boolean(poolA.graduated),
      virtualEdgeReserves: poolA.virtualEdgeReserves,
      virtualTokenReserves: poolA.virtualTokenReserves,
      realEdgeReserves: poolA.realEdgeReserves,
      realTokenReserves: poolA.realTokenReserves,
    });
    hop1 = {
      venue: "bonding-curve",
      midEdgeOut: q.netEdgeOut,
      burnFee: q.burnFee,
      treasuryFee: q.treasuryFee,
      lpFee: 0n,
      protocolFee: q.fee,
      vaultEdgeDelta: q.grossEdgeOut,
    };
  }

  let hop2;
  if (isAmmPoolObj(poolB)) {
    const q = quoteAmmBuy(poolB, hop1.midEdgeOut, burnShareBps, false);
    hop2 = {
      venue: "pumpswap",
      amountOut: q.amountOut,
      burnFee: q.burnFee,
      treasuryFee: q.treasuryFee,
      lpFee: q.lpFee,
      protocolFee: q.protocolFee,
      vaultEdgeDelta: q.vaultEdgeDelta,
    };
  } else {
    const q = computeBuyQuote({
      edgeInLamports: hop1.midEdgeOut,
      tradeFeeBps,
      burnShareBps,
      graduated: Boolean(poolB.graduated),
      virtualEdgeReserves: poolB.virtualEdgeReserves,
      virtualTokenReserves: poolB.virtualTokenReserves,
      realEdgeReserves: poolB.realEdgeReserves,
      realTokenReserves: poolB.realTokenReserves,
    });
    hop2 = {
      venue: "bonding-curve",
      amountOut: q.tokensOut,
      burnFee: q.burnFee,
      treasuryFee: q.treasuryFee,
      lpFee: 0n,
      protocolFee: q.fee,
      vaultEdgeDelta: q.netEdge,
    };
  }

  return {
    amountIn: amtIn,
    midEdgeOut: hop1.midEdgeOut,
    amountOut: hop2.amountOut,
    totalBurnFee: hop1.burnFee + hop2.burnFee,
    totalTreasuryFee: hop1.treasuryFee + hop2.treasuryFee,
    totalLpFee: hop1.lpFee + hop2.lpFee,
    hop1,
    hop2,
  };
}

/* ------------------------------------------------------------------ */
/* OHLCV candlestick aggregator                                        */
/* ------------------------------------------------------------------ */

export function buildOhlcvCandles(trades = [], intervalSec = 60) {
  const interval = Math.max(1, Math.floor(Number(intervalSec) || 60));
  const buckets = new Map();

  for (const t of trades) {
    if (!t || typeof t !== "object") continue;
    const rawTs = t.blockTime ?? t.block_time ?? t.timestamp;
    let tsSec;
    if (rawTs !== null && rawTs !== undefined && Number.isFinite(Number(rawTs))) {
      const n = Number(rawTs);
      tsSec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    } else if (t.createdAt !== undefined || t.created_at !== undefined) {
      const c = Number(t.createdAt ?? t.created_at);
      if (!Number.isFinite(c)) continue;
      tsSec = c > 1e12 ? Math.floor(c / 1000) : Math.floor(c);
    } else {
      continue;
    }

    let price;
    let volEdge = 0;
    let volTokens = 0;
    const edgeRaw = t.edgeAmount ?? t.edge_amount;
    const tokRaw = t.tokenAmount ?? t.token_amount;
    if (t.price !== undefined && Number.isFinite(Number(t.price))) {
      price = Number(t.price);
      volEdge = Number(t.volumeEdge ?? t.volume ?? 0);
      volTokens = Number(t.volumeTokens ?? 0);
    } else if (edgeRaw !== undefined && tokRaw !== undefined) {
      const e = Number(edgeRaw) / 1e9;
      const tok = Number(tokRaw) / 1e6;
      if (!Number.isFinite(e) || !Number.isFinite(tok) || tok <= 0) continue;
      price = e / tok;
      volEdge = e;
      volTokens = tok;
    } else {
      continue;
    }
    if (!Number.isFinite(price) || price <= 0) continue;

    const bucketTime = Math.floor(tsSec / interval) * interval;
    const existing = buckets.get(bucketTime);
    if (!existing) {
      buckets.set(bucketTime, {
        time: bucketTime,
        open: price,
        high: price,
        low: price,
        close: price,
        volumeEdge: volEdge,
        volumeTokens: volTokens,
        trades: 1,
        _firstTs: tsSec,
        _lastTs: tsSec,
      });
    } else {
      if (tsSec < existing._firstTs) {
        existing.open = price;
        existing._firstTs = tsSec;
      }
      if (tsSec >= existing._lastTs) {
        existing.close = price;
        existing._lastTs = tsSec;
      }
      if (price > existing.high) existing.high = price;
      if (price < existing.low) existing.low = price;
      existing.volumeEdge += volEdge;
      existing.volumeTokens += volTokens;
      existing.trades += 1;
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.time - b.time)
    .map(({ _firstTs, _lastTs, ...candle }) => candle);
}

/* ------------------------------------------------------------------ */
/* Live ML-DSA-44 wire size comparison helper                          */
/* ------------------------------------------------------------------ */

export function estimatePqVsUpstreamWireBytes({
  name = "PQ Pump",
  symbol = "PQP",
  uri = "https://pqsol.fun/m/1.json",
  initialBuyEdgeLamports = 1_000_000_000n,
  creatorFeeBps = 30,
  programId = null,
} = {}) {
  const pid = programId ? toPubkey(programId) : Keypair.generate().publicKey;
  const creator = Keypair.generate().publicKey;
  const blockhash = base58Encode(Buffer.alloc(32, 0x11));

  const createPqIx = buildCreateMarketPqIx({
    programId: pid,
    creator,
    salt: 1n,
    name,
    symbol,
    uri,
    initialBuyEdgeLamports,
    minTokensOut: 1n,
    creatorFeeBps,
  });
  const compiled = compileV2Message({
    feePayer: creator,
    recentBlockhash: blockhash,
    instructions: [createPqIx],
    computeUnitLimit: 300_000,
    loadedAccountsDataSizeLimit: 1_048_576,
  });

  const pqMessageBytes = compiled.messageBytes.length;
  const pqTypedSigBytes = ML_DSA_44_TYPED_SIGNATURE_BYTES; // 3,734 B
  const pqTotalBytes = pqMessageBytes + pqTypedSigBytes;

  // Upstream Pump.fun create_v2 + buy requires 2–3 signers (creator, mint, optional creator_ata).
  const upstream2SignerBytes = pqMessageBytes + 2 * 32 + 2 * pqTypedSigBytes + 600;
  const upstream3SignerBytes = pqMessageBytes + 3 * 32 + 3 * pqTypedSigBytes + 600;

  return {
    limitBytes: PQ_MAX_V2_WIRE_BYTES,
    pqsol: {
      signers: 1,
      messageBytes: pqMessageBytes,
      signatureBytes: pqTypedSigBytes,
      totalWireBytes: pqTotalBytes,
      fitsLimit: pqTotalBytes <= PQ_MAX_V2_WIRE_BYTES,
      headroomBytes: PQ_MAX_V2_WIRE_BYTES - pqTotalBytes,
    },
    upstream2SignerEstimateBytes: upstream2SignerBytes,
    upstream3SignerEstimateBytes: upstream3SignerBytes,
    upstreamRangeBytes: { min: 8400, max: 12400 },
    savingsVs2SignerBytes: upstream2SignerBytes - pqTotalBytes,
    savingsVs3SignerBytes: upstream3SignerBytes - pqTotalBytes,
  };
}

/* ------------------------------------------------------------------ */
/* Express router factory                                              */
/* ------------------------------------------------------------------ */

async function fetchProgramAccountsByDisc(rpc, programId, discBuf) {
  if (!rpc) return [];
  const pid = toPubkey(programId);
  const filters = [{ memcmp: { offset: 0, bytes: base58Encode(discBuf) } }];
  if (typeof rpc.getProgramAccounts === "function") {
    return (await rpc.getProgramAccounts(pid, { filters })) || [];
  }
  return [];
}

async function fetchAccountData(rpc, address) {
  if (!rpc) return null;
  const pk = toPubkey(address);
  if (typeof rpc.getAccountInfo === "function") {
    const info = await rpc.getAccountInfo(pk);
    return info ?? null;
  }
  return null;
}

export function createPumpPqRouter({ rpc = null, db = null, ammProgramId = null } = {}) {
  const router = express.Router();

  router.get("/api/pump/spec", (_req, res) => {
    const wire = estimatePqVsUpstreamWireBytes({
      programId: ammProgramId || undefined,
    });
    res.json({
      protocol: "PQSOL Pump.fun + PumpSwap (edge-amm Tags 7..13)",
      upstream: {
        pumpProgramId: UPSTREAM_PUMP_PROGRAM_ID,
        pumpSwapProgramId: UPSTREAM_PUMPSWAP_PROGRAM_ID,
        arch: "SBPFv0 (legacy 2-3 signer)",
        txWireBytesEstimate: "8,400 - 12,400 B (exceeds 4,928 B V2 ML-DSA-44 limit)",
        requiresMintKeypairSigner: true,
        requiresCreatorAtaSigner: true,
        maxUriLen: 200,
      },
      pqsol: {
        programId: ammProgramId || null,
        arch: "SBPFv3 (e_flags=3, SIMD-0759 ML-DSA-44, 1-signer PDA launch)",
        tags: PQ_TAGS,
        pdaDerivedMint: true,
        pdaDerivedCreatorTokenAccount: true,
        offCurveMlDsa44Safe: true,
        dustSafePdaCreation: true,
        minimumLiquidityLocked: MINIMUM_LIQUIDITY.toString(),
        maxCreatorFeeBps: MAX_CREATOR_FEE_BPS,
        maxLpFeeBps: MAX_LP_FEE_BPS,
        defaultProtocolFeeBps: PUMPSWAP_DEFAULT_PROTOCOL_FEE_BPS,
        maxUriLen: MAX_URI_LEN,
        wireComparison: wire,
      },
    });
  });

  router.get("/api/pump/pools", async (_req, res, next) => {
    try {
      if (!ammProgramId) return res.json({ pools: [], count: 0 });
      const rows = await fetchProgramAccountsByDisc(
        rpc,
        ammProgramId,
        AMM_POOL_DISCRIMINATOR,
      );
      const pools = [];
      for (const row of rows) {
        try {
          const decoded = decodeAmmPool(row.account?.data);
          pools.push({
            address: row.pubkey?.toBase58?.() || String(row.pubkey),
            ...decoded,
            baseReserves: decoded.baseReserves.toString(),
            quoteEdgeReserves: decoded.quoteEdgeReserves.toString(),
            lpSupply: decoded.lpSupply.toString(),
            volumeEdge: decoded.volumeEdge.toString(),
            tradeCount: decoded.tradeCount.toString(),
            createdSlot: decoded.createdSlot.toString(),
            accruedCreatorFees: decoded.accruedCreatorFees.toString(),
            accruedProtocolFees: decoded.accruedProtocolFees.toString(),
          });
        } catch {
          /* skip malformed */
        }
      }
      res.json({ pools, count: pools.length });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/pump/quote-multihop", async (req, res, next) => {
    try {
      if (!ammProgramId) throw httpError(503, "edge-amm program id not configured");
      const mintA = toPubkey(req.query.mintA, "mintA");
      const mintB = toPubkey(req.query.mintB, "mintB");
      const amountIn = toU64(req.query.amountIn, "amountIn");
      const poolIndexA = Number(req.query.poolIndexA ?? 0);
      const poolIndexB = Number(req.query.poolIndexB ?? 0);
      const venueA = String(req.query.venueA ?? "auto");
      const venueB = String(req.query.venueB ?? "auto");

      async function loadPoolForMint(mint, poolIndex, venue) {
        if (venue === "pumpswap" || venue === "auto") {
          const ammAddr = deriveAmmPoolPda(ammProgramId, mint, poolIndex);
          const info = await fetchAccountData(rpc, ammAddr);
          if (info?.data && Buffer.from(info.data).subarray(0, 8).equals(AMM_POOL_DISCRIMINATOR)) {
            return { address: ammAddr.toBase58(), pool: decodeAmmPool(info.data) };
          }
          if (venue === "pumpswap") throw httpError(404, `PumpSwap pool not found for ${mint.toBase58()}`);
        }
        const curveAddr = derivePoolPda(ammProgramId, mint);
        const info = await fetchAccountData(rpc, curveAddr);
        if (info?.data && Buffer.from(info.data).subarray(0, 8).equals(POOL_DISCRIMINATOR)) {
          return { address: curveAddr.toBase58(), pool: decodePool(info.data) };
        }
        throw httpError(404, `no pool found for mint ${mint.toBase58()}`);
      }

      const configInfo = await fetchAccountData(rpc, deriveMarketConfigPda(ammProgramId));
      const cfg = configInfo?.data ? decodeMarketConfig(configInfo.data) : AMM_DEFAULTS;

      const [a, b] = await Promise.all([
        loadPoolForMint(mintA, poolIndexA, venueA),
        loadPoolForMint(mintB, poolIndexB, venueB),
      ]);
      const q = quoteMultiHopSwap(a.pool, b.pool, amountIn, {
        tradeFeeBps: cfg.tradeFeeBps,
        burnShareBps: cfg.burnShareBps,
      });
      res.json({
        mintA: mintA.toBase58(),
        mintB: mintB.toBase58(),
        poolA: a.address,
        poolB: b.address,
        amountIn: q.amountIn.toString(),
        midEdgeOut: q.midEdgeOut.toString(),
        amountOut: q.amountOut.toString(),
        totalBurnFee: q.totalBurnFee.toString(),
        totalTreasuryFee: q.totalTreasuryFee.toString(),
        totalLpFee: q.totalLpFee.toString(),
        hop1Venue: q.hop1.venue,
        hop2Venue: q.hop2.venue,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/pump/candles/:mint", (req, res, next) => {
    try {
      const mint = toPubkey(req.params.mint, "mint").toBase58();
      const intervalSec = Math.max(1, Math.min(86_400, Number(req.query.interval ?? 60) || 60));
      const limit = Math.max(1, Math.min(200, Number(req.query.limit ?? 200) || 200));
      let trades = [];
      if (db && typeof db.listTradesForMint === "function") {
        trades = db.listTradesForMint(mint, { limit });
      } else if (db && typeof db.prepare === "function") {
        trades = db
          .prepare("SELECT * FROM trades_cache WHERE mint = ? ORDER BY id DESC LIMIT ?")
          .all(mint, limit);
      }
      const candles = buildOhlcvCandles(trades, intervalSec);
      res.json({ mint, intervalSec, count: candles.length, candles });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/pump/creator-fees/:creator", async (req, res, next) => {
    try {
      if (!ammProgramId) throw httpError(503, "edge-amm program id not configured");
      const creator = toPubkey(req.params.creator, "creator");
      const vaultPda = deriveCreatorVaultPda(ammProgramId, creator);
      const info = await fetchAccountData(rpc, vaultPda);
      const lamports = BigInt(info?.lamports ?? 0);
      res.json({
        creator: creator.toBase58(),
        creatorVaultPda: vaultPda.toBase58(),
        accruedLamports: lamports.toString(),
        accruedPqsol: Number(lamports) / 1e9,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
