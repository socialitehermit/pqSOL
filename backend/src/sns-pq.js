import express from "express";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { resolveNamesProgramId } from "./config.js";
import {
  BPS_DENOMINATOR,
  LAMPORTS_PER_EDGE,
  MAX_NAME_LEN,
  NAMES_CONFIG_DISCRIMINATOR,
  NAMES_CONFIG_SIZE,
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  decodeNameRecord,
  decodeNamesConfig,
  decodeReverseRecord,
  deriveNameRecordPda,
  deriveNamesConfigPda,
  deriveReverseRecordPda,
  normalizePqName,
} from "./names.js";
import {
  base58Encode,
  formatDecimal,
  httpError,
  parseU64,
  toOptionalPublicKey,
  toPublicKey,
  wrap,
} from "./util.js";

/*
 * PQ SNS (Solana Name Service) protocol module for `edge-names` on PQSOL L1
 * (Agave 5 SBPFv3 + SIMD-0759 off-curve ML-DSA-44 PDAs).
 *
 * Extends Tags 0..=5 (NamesConfig/NameRecord/ReverseRecord) with Tags 6..=10:
 *   6 CreateSubdomain  [6, parent_len:u8, parent, sub_len:u8, sub, owner:32, target:32]
 *   7 UpdateSubdomain  [7, parent_len:u8, parent, sub_len:u8, sub, new_owner:32, new_target:32]
 *   8 SetRecord        [8, domain_kind:u8, record_type:u8, val_len:u8, val]
 *   9 DeleteRecord     [9, record_type:u8]
 *  10 ClearReverse     [10]
 *  11 ListName         [11, name_len:u8, name, price_lamports:u64, expires_at:i64]
 *  12 CancelListing    [12, name_len:u8, name]
 *  13 BuyListedName    [13, name_len:u8, name, max_price_lamports:u64]
 *  14 MakeOffer        [14, name_len:u8, name, price_lamports:u64, expires_at:i64]
 *  15 CancelOffer      [15, name_len:u8, name]
 *  16 AcceptOffer      [16, name_len:u8, name, min_price_lamports:u64]
 *  17 BurnName         [17, name_len:u8, name]
 *  18 TransferSubdomain [18, parent_len:u8, parent, sub_len:u8, sub, new_owner:32]
 *  19 DeleteSubdomain  [19, parent_len:u8, parent, sub_len:u8, sub]
 *  20 VerifyRecordRoa  [20, record_type:u8]
 *
 * Upstream reference: SolanaNameService/sns-sdk (SNS-IP-1 record types,
 * Record V2 Right-of-Association, subdomain resolution/transfer/delete,
 * reverse lookup) and on-chain `.pq` domain marketplace (fixed-price listings
 * + escrowed offers, 2.5% fee with 80% burned / 20% treasury).
 * Zero `isOnCurve` checks anywhere — off-curve ML-DSA-44 PDAs are first-class.
 */

export const SUBDOMAIN_DISCRIMINATOR = Buffer.from("PQSUB001", "ascii");
export const PROFILE_RECORD_DISCRIMINATOR = Buffer.from("PQREC001", "ascii");
export const LISTING_DISCRIMINATOR = Buffer.from("PQLST001", "ascii");
export const OFFER_DISCRIMINATOR = Buffer.from("PQOFR001", "ascii");

export const SUBDOMAIN_SIZE = 180;
export const PROFILE_RECORD_SIZE = 216;
export const LISTING_SIZE = 104;
export const OFFER_SIZE = 104;

export const SUBDOMAIN_SEED = Buffer.from("pq-sub", "utf8");
export const PROFILE_RECORD_SEED = Buffer.from("pq-rec", "utf8");
export const LISTING_SEED = Buffer.from("pq-listing", "utf8");
export const OFFER_SEED = Buffer.from("pq-offer", "utf8");
export const OFFER_ESCROW_SEED = Buffer.from("pq-offer-escrow", "utf8");

export const MAX_RECORD_VALUE_LEN = 160;
export const RECORD_TYPE_COUNT = 12;
export const REVERSE_BATCH_MAX = 100;
export const MARKETPLACE_FEE_BPS = 250;
export const MIN_LISTING_PRICE_LAMPORTS = 1_000_000;
export const ROA_VERIFIED_FLAG = 1;
export const MARKETPLACE_CATEGORIES = Object.freeze(["all", "short", "digits", "letters"]);

export const DOMAIN_KIND_ROOT = 0;
export const DOMAIN_KIND_SUB = 1;

export const TAG_CREATE_SUBDOMAIN = 6;
export const TAG_UPDATE_SUBDOMAIN = 7;
export const TAG_SET_RECORD = 8;
export const TAG_DELETE_RECORD = 9;
export const TAG_CLEAR_REVERSE = 10;
export const TAG_LIST_NAME = 11;
export const TAG_CANCEL_LISTING = 12;
export const TAG_BUY_LISTED_NAME = 13;
export const TAG_MAKE_OFFER = 14;
export const TAG_CANCEL_OFFER = 15;
export const TAG_ACCEPT_OFFER = 16;
export const TAG_BURN_NAME = 17;
export const TAG_TRANSFER_SUBDOMAIN = 18;
export const TAG_DELETE_SUBDOMAIN = 19;
export const TAG_VERIFY_RECORD_ROA = 20;

export const SNS_RECORD_TYPES = Object.freeze({
  0: "PQSOL",
  1: "SOL",
  2: "URL",
  3: "IPFS",
  4: "X",
  5: "GitHub",
  6: "Discord",
  7: "Telegram",
  8: "Avatar",
  9: "Bio",
  10: "Email",
  11: "ContentHash",
});

export const SNS_RECORD_TYPE_BY_NAME = Object.freeze({
  pqsol: 0,
  sol: 1,
  url: 2,
  ipfs: 3,
  x: 4,
  twitter: 4,
  github: 5,
  discord: 6,
  telegram: 7,
  avatar: 8,
  pic: 8,
  bio: 9,
  email: 10,
  contenthash: 11,
  "content-hash": 11,
  ipns: 11,
});

export const SNS_RECORD_SPECS = Object.freeze([
  { id: 0, name: "PQSOL", snsRecord: null, maxLen: MAX_RECORD_VALUE_LEN, description: "Native PQSOL L1 address (off-curve ML-DSA-44 PDA)" },
  { id: 1, name: "SOL", snsRecord: "SOL", maxLen: MAX_RECORD_VALUE_LEN, description: "Solana mainnet address" },
  { id: 2, name: "URL", snsRecord: "url", maxLen: MAX_RECORD_VALUE_LEN, description: "Website URL" },
  { id: 3, name: "IPFS", snsRecord: "IPFS", maxLen: MAX_RECORD_VALUE_LEN, description: "IPFS CID or gateway URI" },
  { id: 4, name: "X", snsRecord: "twitter", maxLen: MAX_RECORD_VALUE_LEN, description: "X / Twitter handle" },
  { id: 5, name: "GitHub", snsRecord: "github", maxLen: MAX_RECORD_VALUE_LEN, description: "GitHub username" },
  { id: 6, name: "Discord", snsRecord: "discord", maxLen: MAX_RECORD_VALUE_LEN, description: "Discord handle" },
  { id: 7, name: "Telegram", snsRecord: "telegram", maxLen: MAX_RECORD_VALUE_LEN, description: "Telegram handle" },
  { id: 8, name: "Avatar", snsRecord: "pic", maxLen: MAX_RECORD_VALUE_LEN, description: "Avatar image URL or CID" },
  { id: 9, name: "Bio", snsRecord: "bio", maxLen: MAX_RECORD_VALUE_LEN, description: "Profile biography text" },
  { id: 10, name: "Email", snsRecord: "email", maxLen: MAX_RECORD_VALUE_LEN, description: "Contact email address" },
  { id: 11, name: "ContentHash", snsRecord: "IPNS", maxLen: MAX_RECORD_VALUE_LEN, description: "Content hash URI (IPNS/Arweave/SHDW)" },
]);

const PQ_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const DEFAULT_PUBKEY = PublicKey.default;

export { deriveNameRecordPda, deriveReverseRecordPda, normalizePqName };

/* ------------------------------------------------------------------ */
/* Domain & record type parsing                                        */
/* ------------------------------------------------------------------ */

/**
 * Parses a `.pq` root or subdomain string:
 *   "alice" | "alice.pq"       -> { kind: "root", root: "alice", sub: null, fqdn: "alice.pq", domainKind: 0 }
 *   "pay.alice" | "pay.alice.pq" -> { kind: "sub", root: "alice", sub: "pay", fqdn: "pay.alice.pq", domainKind: 1 }
 */
export function parsePqDomain(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw httpError(400, "a .pq domain is required");
  }
  let text = input.trim().toLowerCase();
  if (text.endsWith(".pq")) text = text.slice(0, -3);
  const parts = text.split(".");
  if (parts.length === 1) {
    const root = normalizePqName(parts[0]);
    return {
      kind: "root",
      domainKind: DOMAIN_KIND_ROOT,
      root,
      sub: null,
      fqdn: `${root}.pq`,
    };
  }
  if (parts.length === 2) {
    const sub = normalizePqName(parts[0]);
    const root = normalizePqName(parts[1]);
    return {
      kind: "sub",
      domainKind: DOMAIN_KIND_SUB,
      root,
      sub,
      fqdn: `${sub}.${root}.pq`,
    };
  }
  throw httpError(400, "only root (.pq) and single-level subdomains (sub.root.pq) are supported");
}

/** Normalizes a record type ID (0..=11) or name (e.g. "X", "twitter", "URL"). */
export function normalizeRecordType(input) {
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input < 0 || input >= RECORD_TYPE_COUNT) {
      throw httpError(400, `recordType must be 0..=${RECORD_TYPE_COUNT - 1}`);
    }
    return input;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (n >= 0 && n < RECORD_TYPE_COUNT) return n;
      throw httpError(400, `recordType must be 0..=${RECORD_TYPE_COUNT - 1}`);
    }
    const mapped = SNS_RECORD_TYPE_BY_NAME[trimmed.toLowerCase()];
    if (mapped !== undefined) return mapped;
  }
  throw httpError(400, `unsupported SNS record type: ${String(input)}`);
}

function validateRecordValueBytes(value) {
  if (typeof value !== "string") {
    throw httpError(400, "record value must be a UTF-8 string");
  }
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length < 1 || bytes.length > MAX_RECORD_VALUE_LEN) {
    throw httpError(
      400,
      `record value must be 1..=${MAX_RECORD_VALUE_LEN} UTF-8 bytes`,
    );
  }
  return bytes;
}

function validateDomainKind(kind) {
  if (kind === DOMAIN_KIND_ROOT || kind === "root" || kind === 0) {
    return DOMAIN_KIND_ROOT;
  }
  if (kind === DOMAIN_KIND_SUB || kind === "sub" || kind === "subdomain" || kind === 1) {
    return DOMAIN_KIND_SUB;
  }
  throw httpError(400, "domainKind must be 0 (root) or 1 (sub)");
}

/* ------------------------------------------------------------------ */
/* PDA helpers                                                         */
/* ------------------------------------------------------------------ */

/** Canonical SubdomainRecord PDA: `[b"pq-sub", parent_pda, sub_bytes]`. */
export function deriveSubdomainPda(programId, parentPda, rawSub) {
  const programKey = toPublicKey(programId, "programId");
  const parentKey = toPublicKey(parentPda, "parentPda");
  const sub = normalizePqName(rawSub);
  return PublicKey.findProgramAddressSync(
    [SUBDOMAIN_SEED, parentKey.toBuffer(), Buffer.from(sub, "utf8")],
    programKey,
  )[0];
}

/** Canonical ProfileRecord PDA: `[b"pq-rec", domain_pda, [record_type]]`. */
export function deriveProfileRecordPda(programId, domainPda, recordType) {
  const programKey = toPublicKey(programId, "programId");
  const domainKey = toPublicKey(domainPda, "domainPda");
  const rt = normalizeRecordType(recordType);
  return PublicKey.findProgramAddressSync(
    [PROFILE_RECORD_SEED, domainKey.toBuffer(), Buffer.from([rt])],
    programKey,
  )[0];
}

/** Canonical NameListing PDA: `[b"pq-listing", name_pda]`. */
export function deriveNameListingPda(programId, namePda) {
  const programKey = toPublicKey(programId, "programId");
  const nameKey = toPublicKey(namePda, "namePda");
  return PublicKey.findProgramAddressSync(
    [LISTING_SEED, nameKey.toBuffer()],
    programKey,
  )[0];
}

/** Canonical NameOffer PDA: `[b"pq-offer", name_pda, buyer]`. */
export function deriveNameOfferPda(programId, namePda, buyer) {
  const programKey = toPublicKey(programId, "programId");
  const nameKey = toPublicKey(namePda, "namePda");
  const buyerKey = toPublicKey(buyer, "buyer");
  return PublicKey.findProgramAddressSync(
    [OFFER_SEED, nameKey.toBuffer(), buyerKey.toBuffer()],
    programKey,
  )[0];
}

/** Canonical OfferEscrow PDA: `[b"pq-offer-escrow", name_pda, buyer]`. */
export function deriveOfferEscrowPda(programId, namePda, buyer) {
  const programKey = toPublicKey(programId, "programId");
  const nameKey = toPublicKey(namePda, "namePda");
  const buyerKey = toPublicKey(buyer, "buyer");
  return PublicKey.findProgramAddressSync(
    [OFFER_ESCROW_SEED, nameKey.toBuffer(), buyerKey.toBuffer()],
    programKey,
  )[0];
}

/** Matches on-chain `split_marketplace_fee` (2.5% total, split via `burnShareBps`). */
export function splitMarketplaceFee(priceLamports, burnShareBps = 8000) {
  const price = BigInt(priceLamports);
  const bps = BigInt(burnShareBps);
  const denom = BigInt(BPS_DENOMINATOR);
  const totalFee = (price * BigInt(MARKETPLACE_FEE_BPS)) / denom;
  const burnFee = (totalFee * bps) / denom;
  const treasuryFee = totalFee - burnFee;
  const sellerProceeds = price - totalFee;
  return { totalFee, burnFee, treasuryFee, sellerProceeds };
}

function deriveDomainTarget(programKey, { domain, domainPda, domainKind }) {
  if (domain !== undefined && domain !== null && String(domain).trim() !== "") {
    const parsed = parsePqDomain(String(domain));
    const parentPda = deriveNameRecordPda(programKey, parsed.root);
    const pda =
      parsed.domainKind === DOMAIN_KIND_ROOT
        ? parentPda
        : deriveSubdomainPda(programKey, parentPda, parsed.sub);
    return { domainPda: pda, domainKind: parsed.domainKind, parsed };
  }
  return {
    domainPda: toPublicKey(domainPda, "domainPda"),
    domainKind: validateDomainKind(domainKind),
    parsed: null,
  };
}

/* ------------------------------------------------------------------ */
/* State decoders                                                      */
/* ------------------------------------------------------------------ */

function toAccountBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "base64");
  if (Array.isArray(data) && typeof data[0] === "string") {
    return Buffer.from(data[0], "base64");
  }
  return null;
}

function decodePubkey(buffer, offset, label) {
  try {
    return new PublicKey(buffer.subarray(offset, offset + 32)).toBase58();
  } catch {
    throw httpError(400, `${label} is not a valid public key`);
  }
}

/** Decodes the fixed 180-byte `SubdomainRecord` layout (`PQSUB001`). */
export function decodeSubdomainRecord(data) {
  const buffer = toAccountBuffer(data);
  if (!buffer || buffer.length < SUBDOMAIN_SIZE) {
    throw httpError(400, `SubdomainRecord must be at least ${SUBDOMAIN_SIZE} bytes`);
  }
  if (!buffer.subarray(0, 8).equals(SUBDOMAIN_DISCRIMINATOR)) {
    throw httpError(400, "SubdomainRecord discriminator mismatch");
  }
  const subLen = buffer[112];
  if (subLen < 1 || subLen > MAX_NAME_LEN) {
    throw httpError(400, `SubdomainRecord sub_len must be 1..=${MAX_NAME_LEN}`);
  }
  const sub = buffer.subarray(113, 113 + subLen).toString("ascii");
  if (!PQ_LABEL_PATTERN.test(sub) || sub.includes("--")) {
    throw httpError(400, "SubdomainRecord sub name is invalid");
  }
  return {
    parentPda: decodePubkey(buffer, 8, "SubdomainRecord parent_pda"),
    owner: decodePubkey(buffer, 40, "SubdomainRecord owner"),
    target: decodePubkey(buffer, 72, "SubdomainRecord target"),
    createdAt: Number(buffer.readBigInt64LE(104)),
    subLen,
    sub,
    bump: buffer[145],
  };
}

/** Decodes the fixed 216-byte `ProfileRecord` layout (`PQREC001`). */
export function decodeProfileRecord(data) {
  const buffer = toAccountBuffer(data);
  if (!buffer || buffer.length < PROFILE_RECORD_SIZE) {
    throw httpError(
      400,
      `ProfileRecord must be at least ${PROFILE_RECORD_SIZE} bytes`,
    );
  }
  if (!buffer.subarray(0, 8).equals(PROFILE_RECORD_DISCRIMINATOR)) {
    throw httpError(400, "ProfileRecord discriminator mismatch");
  }
  const recordType = buffer[40];
  if (recordType < 0 || recordType >= RECORD_TYPE_COUNT) {
    throw httpError(400, `ProfileRecord record_type must be 0..=${RECORD_TYPE_COUNT - 1}`);
  }
  const valLen = buffer[49];
  if (valLen < 1 || valLen > MAX_RECORD_VALUE_LEN) {
    throw httpError(
      400,
      `ProfileRecord val_len must be 1..=${MAX_RECORD_VALUE_LEN}`,
    );
  }
  const valBytes = buffer.subarray(50, 50 + valLen);
  let value;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(valBytes);
  } catch {
    throw httpError(400, "ProfileRecord value is not valid UTF-8");
  }
  return {
    domainPda: decodePubkey(buffer, 8, "ProfileRecord domain_pda"),
    recordType,
    recordName: SNS_RECORD_TYPES[recordType],
    updatedAt: Number(buffer.readBigInt64LE(41)),
    valLen,
    value,
    bump: buffer[210],
    roaVerified: (buffer[211] & ROA_VERIFIED_FLAG) !== 0,
  };
}

/** Decodes the fixed 104-byte `NameListing` layout (`PQLST001`). */
export function decodeNameListing(data) {
  const buffer = toAccountBuffer(data);
  if (!buffer || buffer.length < LISTING_SIZE) {
    throw httpError(400, `NameListing must be at least ${LISTING_SIZE} bytes`);
  }
  if (!buffer.subarray(0, 8).equals(LISTING_DISCRIMINATOR)) {
    throw httpError(400, "NameListing discriminator mismatch");
  }
  return {
    namePda: decodePubkey(buffer, 8, "NameListing name_pda"),
    seller: decodePubkey(buffer, 40, "NameListing seller"),
    priceLamports: buffer.readBigUInt64LE(72),
    createdAt: Number(buffer.readBigInt64LE(80)),
    expiresAt: Number(buffer.readBigInt64LE(88)),
    bump: buffer[96],
  };
}

/** Decodes the fixed 104-byte `NameOffer` layout (`PQOFR001`). */
export function decodeNameOffer(data) {
  const buffer = toAccountBuffer(data);
  if (!buffer || buffer.length < OFFER_SIZE) {
    throw httpError(400, `NameOffer must be at least ${OFFER_SIZE} bytes`);
  }
  if (!buffer.subarray(0, 8).equals(OFFER_DISCRIMINATOR)) {
    throw httpError(400, "NameOffer discriminator mismatch");
  }
  return {
    namePda: decodePubkey(buffer, 8, "NameOffer name_pda"),
    buyer: decodePubkey(buffer, 40, "NameOffer buyer"),
    priceLamports: buffer.readBigUInt64LE(72),
    createdAt: Number(buffer.readBigInt64LE(80)),
    expiresAt: Number(buffer.readBigInt64LE(88)),
    bump: buffer[96],
    escrowBump: buffer[97],
  };
}

/* ------------------------------------------------------------------ */
/* Instruction encoders & decoders (Tags 6..=10)                       */
/* ------------------------------------------------------------------ */

function encodeSubdomainData(tag, parent, sub, ownerKey, targetKey) {
  const parentBuf = Buffer.from(parent, "utf8");
  const subBuf = Buffer.from(sub, "utf8");
  const out = Buffer.alloc(1 + 1 + parentBuf.length + 1 + subBuf.length + 32 + 32);
  let off = 0;
  out[off++] = tag;
  out[off++] = parentBuf.length;
  parentBuf.copy(out, off);
  off += parentBuf.length;
  out[off++] = subBuf.length;
  subBuf.copy(out, off);
  off += subBuf.length;
  ownerKey.toBuffer().copy(out, off);
  off += 32;
  targetKey.toBuffer().copy(out, off);
  return out;
}

function decodeSubdomainData(data, expectedTag) {
  const buf = Buffer.from(data);
  if (buf.length < 1 + 1 + 1 + 1 + 1 + 64) {
    throw httpError(400, "subdomain instruction data too short");
  }
  if (buf[0] !== expectedTag) {
    throw httpError(400, `expected tag ${expectedTag}, got ${buf[0]}`);
  }
  let off = 1;
  const parentLen = buf[off++];
  if (parentLen < 1 || parentLen > MAX_NAME_LEN || off + parentLen >= buf.length) {
    throw httpError(400, "invalid parent length in instruction data");
  }
  const parent = normalizePqName(buf.subarray(off, off + parentLen).toString("utf8"));
  off += parentLen;
  const subLen = buf[off++];
  if (subLen < 1 || subLen > MAX_NAME_LEN || off + subLen + 64 !== buf.length) {
    throw httpError(400, "invalid sub length in instruction data");
  }
  const sub = normalizePqName(buf.subarray(off, off + subLen).toString("utf8"));
  off += subLen;
  const owner = new PublicKey(buf.subarray(off, off + 32)).toBase58();
  off += 32;
  const target = new PublicKey(buf.subarray(off, off + 32)).toBase58();
  return { tag: expectedTag, parent, sub, owner, target };
}

/** Tag 6 `CreateSubdomain`. */
export function buildCreateSubdomainIx({
  programId,
  parentOwner,
  parent,
  sub,
  owner,
  target,
}) {
  const programKey = toPublicKey(programId, "programId");
  const parentOwnerKey = toPublicKey(parentOwner, "parentOwner");
  const rootName = normalizePqName(parent);
  const subName = normalizePqName(sub);
  const ownerKey = toPublicKey(owner ?? parentOwnerKey, "owner");
  const targetKey = toPublicKey(target ?? ownerKey, "target");
  if (ownerKey.equals(DEFAULT_PUBKEY) || targetKey.equals(DEFAULT_PUBKEY)) {
    throw httpError(400, "owner and target must be non-default public keys");
  }
  const parentPda = deriveNameRecordPda(programKey, rootName);
  const subdomainPda = deriveSubdomainPda(programKey, parentPda, subName);
  const data = encodeSubdomainData(
    TAG_CREATE_SUBDOMAIN,
    rootName,
    subName,
    ownerKey,
    targetKey,
  );
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: parentOwnerKey, isSigner: true, isWritable: true },
      { pubkey: parentPda, isSigner: false, isWritable: false },
      { pubkey: subdomainPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function decodeCreateSubdomainIx(data) {
  return decodeSubdomainData(data, TAG_CREATE_SUBDOMAIN);
}

/** Tag 7 `UpdateSubdomain`. Default/omitted `newOwner` or `newTarget` leaves field unchanged. */
export function buildUpdateSubdomainIx({
  programId,
  signer,
  parent,
  sub,
  newOwner,
  newTarget,
}) {
  const programKey = toPublicKey(programId, "programId");
  const signerKey = toPublicKey(signer, "signer");
  const rootName = normalizePqName(parent);
  const subName = normalizePqName(sub);
  const ownerKey = toOptionalPublicKey(newOwner, "newOwner") ?? DEFAULT_PUBKEY;
  const targetKey = toOptionalPublicKey(newTarget, "newTarget") ?? DEFAULT_PUBKEY;
  if (ownerKey.equals(DEFAULT_PUBKEY) && targetKey.equals(DEFAULT_PUBKEY)) {
    throw httpError(400, "at least one of newOwner or newTarget must be provided");
  }
  const parentPda = deriveNameRecordPda(programKey, rootName);
  const subdomainPda = deriveSubdomainPda(programKey, parentPda, subName);
  const data = encodeSubdomainData(
    TAG_UPDATE_SUBDOMAIN,
    rootName,
    subName,
    ownerKey,
    targetKey,
  );
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: signerKey, isSigner: true, isWritable: false },
      { pubkey: parentPda, isSigner: false, isWritable: false },
      { pubkey: subdomainPda, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function decodeUpdateSubdomainIx(data) {
  const decoded = decodeSubdomainData(data, TAG_UPDATE_SUBDOMAIN);
  return {
    tag: decoded.tag,
    parent: decoded.parent,
    sub: decoded.sub,
    newOwner: decoded.owner,
    newTarget: decoded.target,
  };
}

/** Tag 8 `SetRecord`. Accepts either `{ domain }` or `{ domainPda, domainKind }`. */
export function buildSetRecordIx({
  programId,
  owner,
  domain,
  domainPda,
  domainKind,
  recordType,
  value,
}) {
  const programKey = toPublicKey(programId, "programId");
  const ownerKey = toPublicKey(owner, "owner");
  const resolved = deriveDomainTarget(programKey, { domain, domainPda, domainKind });
  const rt = normalizeRecordType(recordType);
  const valBuf = validateRecordValueBytes(value);
  const recordPda = deriveProfileRecordPda(programKey, resolved.domainPda, rt);

  const data = Buffer.alloc(4 + valBuf.length);
  data[0] = TAG_SET_RECORD;
  data[1] = resolved.domainKind;
  data[2] = rt;
  data[3] = valBuf.length;
  valBuf.copy(data, 4);

  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: ownerKey, isSigner: true, isWritable: true },
      { pubkey: resolved.domainPda, isSigner: false, isWritable: false },
      { pubkey: recordPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function decodeSetRecordIx(data) {
  const buf = Buffer.from(data);
  if (buf.length < 5) {
    throw httpError(400, "SetRecord instruction data too short");
  }
  if (buf[0] !== TAG_SET_RECORD) {
    throw httpError(400, `expected tag ${TAG_SET_RECORD}, got ${buf[0]}`);
  }
  const domainKind = buf[1];
  if (domainKind !== DOMAIN_KIND_ROOT && domainKind !== DOMAIN_KIND_SUB) {
    throw httpError(400, "invalid domainKind in SetRecord data");
  }
  const recordType = normalizeRecordType(buf[2]);
  const valLen = buf[3];
  if (valLen < 1 || valLen > MAX_RECORD_VALUE_LEN || 4 + valLen !== buf.length) {
    throw httpError(400, "invalid val_len in SetRecord data");
  }
  let value;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(4));
  } catch {
    throw httpError(400, "SetRecord value is not valid UTF-8");
  }
  return {
    tag: TAG_SET_RECORD,
    domainKind,
    recordType,
    recordName: SNS_RECORD_TYPES[recordType],
    value,
  };
}

/** Tag 9 `DeleteRecord`. */
export function buildDeleteRecordIx({
  programId,
  owner,
  domain,
  domainPda,
  domainKind = DOMAIN_KIND_ROOT,
  recordType,
}) {
  const programKey = toPublicKey(programId, "programId");
  const ownerKey = toPublicKey(owner, "owner");
  const resolved = deriveDomainTarget(programKey, { domain, domainPda, domainKind });
  const rt = normalizeRecordType(recordType);
  const recordPda = deriveProfileRecordPda(programKey, resolved.domainPda, rt);

  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: ownerKey, isSigner: true, isWritable: true },
      { pubkey: resolved.domainPda, isSigner: false, isWritable: false },
      { pubkey: recordPda, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([TAG_DELETE_RECORD, rt]),
  });
}

export function decodeDeleteRecordIx(data) {
  const buf = Buffer.from(data);
  if (buf.length !== 2 || buf[0] !== TAG_DELETE_RECORD) {
    throw httpError(400, "invalid DeleteRecord instruction data");
  }
  const recordType = normalizeRecordType(buf[1]);
  return {
    tag: TAG_DELETE_RECORD,
    recordType,
    recordName: SNS_RECORD_TYPES[recordType],
  };
}

/** Tag 10 `ClearReverse`. */
export function buildClearReverseIx({ programId, owner }) {
  const programKey = toPublicKey(programId, "programId");
  const ownerKey = toPublicKey(owner, "owner");
  const reversePda = deriveReverseRecordPda(programKey, ownerKey);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: ownerKey, isSigner: true, isWritable: true },
      { pubkey: reversePda, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([TAG_CLEAR_REVERSE]),
  });
}

export function decodeClearReverseIx(data) {
  const buf = Buffer.from(data);
  if (buf.length !== 1 || buf[0] !== TAG_CLEAR_REVERSE) {
    throw httpError(400, "invalid ClearReverse instruction data");
  }
  return { tag: TAG_CLEAR_REVERSE };
}

/* ------------------------------------------------------------------ */
/* Marketplace instruction encoders & decoders (Tags 11..=16)          */
/* ------------------------------------------------------------------ */

function parseRootName(nameOrDomain) {
  const parsed = parsePqDomain(String(nameOrDomain ?? ""));
  if (parsed.kind !== "root") {
    throw httpError(400, "marketplace supports root .pq domains only");
  }
  return parsed.root;
}

function parseListingPrice(value, field = "priceLamports") {
  const lamports = parseU64(value, field, { allowZero: false });
  if (lamports < BigInt(MIN_LISTING_PRICE_LAMPORTS)) {
    throw httpError(
      400,
      `${field} must be at least ${MIN_LISTING_PRICE_LAMPORTS} lamports (0.001 PQSOL)`,
    );
  }
  return lamports;
}

function parseExpiresAt(value) {
  if (value === undefined || value === null || value === "" || value === 0 || value === "0" || value === 0n) {
    return 0n;
  }
  let n;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number" && Number.isInteger(value)) {
    n = BigInt(value);
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    n = BigInt(value.trim());
  } else {
    throw httpError(400, "expiresAt must be 0 or a positive unix timestamp");
  }
  if (n < 0n || n > 0x7fffffffffffffffn) {
    throw httpError(400, "expiresAt out of i64 range");
  }
  return n;
}

function encodePriceExpiryData(tag, name, priceLamports, expiresAt) {
  const nameBuf = Buffer.from(name, "utf8");
  const out = Buffer.alloc(1 + 1 + nameBuf.length + 8 + 8);
  let off = 0;
  out[off++] = tag;
  out[off++] = nameBuf.length;
  nameBuf.copy(out, off);
  off += nameBuf.length;
  out.writeBigUInt64LE(priceLamports, off);
  off += 8;
  out.writeBigInt64LE(expiresAt, off);
  return out;
}

function decodePriceExpiryData(data, expectedTag) {
  const buf = Buffer.from(data);
  if (buf.length < 1 + 1 + 1 + 16 || buf[0] !== expectedTag) {
    throw httpError(400, `invalid instruction data for tag ${expectedTag}`);
  }
  const nameLen = buf[1];
  if (nameLen < 1 || nameLen > MAX_NAME_LEN || 2 + nameLen + 16 !== buf.length) {
    throw httpError(400, "invalid name length in instruction data");
  }
  const name = normalizePqName(buf.subarray(2, 2 + nameLen).toString("utf8"));
  const priceLamports = buf.readBigUInt64LE(2 + nameLen);
  const expiresAt = Number(buf.readBigInt64LE(2 + nameLen + 8));
  return { tag: expectedTag, name, priceLamports, expiresAt };
}

function encodeNameOnlyData(tag, name) {
  const nameBuf = Buffer.from(name, "utf8");
  const out = Buffer.alloc(2 + nameBuf.length);
  out[0] = tag;
  out[1] = nameBuf.length;
  nameBuf.copy(out, 2);
  return out;
}

function decodeNameOnlyData(data, expectedTag) {
  const buf = Buffer.from(data);
  if (buf.length < 3 || buf[0] !== expectedTag) {
    throw httpError(400, `invalid instruction data for tag ${expectedTag}`);
  }
  const nameLen = buf[1];
  if (nameLen < 1 || nameLen > MAX_NAME_LEN || 2 + nameLen !== buf.length) {
    throw httpError(400, "invalid name length in instruction data");
  }
  const name = normalizePqName(buf.subarray(2, 2 + nameLen).toString("utf8"));
  return { tag: expectedTag, name };
}

function encodeNamePriceBoundData(tag, name, boundLamports) {
  const nameBuf = Buffer.from(name, "utf8");
  const out = Buffer.alloc(2 + nameBuf.length + 8);
  out[0] = tag;
  out[1] = nameBuf.length;
  nameBuf.copy(out, 2);
  out.writeBigUInt64LE(boundLamports, 2 + nameBuf.length);
  return out;
}

function decodeNamePriceBoundData(data, expectedTag, field) {
  const buf = Buffer.from(data);
  if (buf.length < 1 + 1 + 1 + 8 || buf[0] !== expectedTag) {
    throw httpError(400, `invalid instruction data for tag ${expectedTag}`);
  }
  const nameLen = buf[1];
  if (nameLen < 1 || nameLen > MAX_NAME_LEN || 2 + nameLen + 8 !== buf.length) {
    throw httpError(400, "invalid name length in instruction data");
  }
  const name = normalizePqName(buf.subarray(2, 2 + nameLen).toString("utf8"));
  const bound = buf.readBigUInt64LE(2 + nameLen);
  return { tag: expectedTag, name, [field]: bound };
}

/** Tag 11 `ListName`. */
export function buildListNameIx({
  programId,
  seller,
  name,
  domain,
  priceLamports,
  expiresAt = 0,
}) {
  const programKey = toPublicKey(programId, "programId");
  const sellerKey = toPublicKey(seller, "seller");
  const rootName = parseRootName(name ?? domain);
  const price = parseListingPrice(priceLamports, "priceLamports");
  const expiry = parseExpiresAt(expiresAt);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const listingPda = deriveNameListingPda(programKey, namePda);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: sellerKey, isSigner: true, isWritable: true },
      { pubkey: namePda, isSigner: false, isWritable: false },
      { pubkey: listingPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodePriceExpiryData(TAG_LIST_NAME, rootName, price, expiry),
  });
}

export function decodeListNameIx(data) {
  return decodePriceExpiryData(data, TAG_LIST_NAME);
}

/** Tag 12 `CancelListing`. */
export function buildCancelListingIx({ programId, signer, name, domain }) {
  const programKey = toPublicKey(programId, "programId");
  const signerKey = toPublicKey(signer, "signer");
  const rootName = parseRootName(name ?? domain);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const listingPda = deriveNameListingPda(programKey, namePda);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: signerKey, isSigner: true, isWritable: true },
      { pubkey: namePda, isSigner: false, isWritable: false },
      { pubkey: listingPda, isSigner: false, isWritable: true },
    ],
    data: encodeNameOnlyData(TAG_CANCEL_LISTING, rootName),
  });
}

export function decodeCancelListingIx(data) {
  return decodeNameOnlyData(data, TAG_CANCEL_LISTING);
}

/** Tag 13 `BuyListedName`. */
export function buildBuyListedNameIx({
  programId,
  buyer,
  seller,
  burnSink,
  treasury,
  name,
  domain,
  maxPriceLamports,
}) {
  const programKey = toPublicKey(programId, "programId");
  const buyerKey = toPublicKey(buyer, "buyer");
  const sellerKey = toPublicKey(seller, "seller");
  const burnSinkKey = toPublicKey(burnSink, "burnSink");
  const treasuryKey = toPublicKey(treasury, "treasury");
  const rootName = parseRootName(name ?? domain);
  const maxPrice = parseListingPrice(maxPriceLamports, "maxPriceLamports");
  if (buyerKey.equals(sellerKey)) {
    throw httpError(400, "buyer cannot be the seller");
  }
  const configPda = deriveNamesConfigPda(programKey);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const listingPda = deriveNameListingPda(programKey, namePda);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: buyerKey, isSigner: true, isWritable: true },
      { pubkey: sellerKey, isSigner: false, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: namePda, isSigner: false, isWritable: true },
      { pubkey: listingPda, isSigner: false, isWritable: true },
      { pubkey: burnSinkKey, isSigner: false, isWritable: true },
      { pubkey: treasuryKey, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeNamePriceBoundData(TAG_BUY_LISTED_NAME, rootName, maxPrice),
  });
}

export function decodeBuyListedNameIx(data) {
  return decodeNamePriceBoundData(data, TAG_BUY_LISTED_NAME, "maxPriceLamports");
}

/** Tag 14 `MakeOffer`. */
export function buildMakeOfferIx({
  programId,
  buyer,
  name,
  domain,
  priceLamports,
  expiresAt = 0,
}) {
  const programKey = toPublicKey(programId, "programId");
  const buyerKey = toPublicKey(buyer, "buyer");
  const rootName = parseRootName(name ?? domain);
  const price = parseListingPrice(priceLamports, "priceLamports");
  const expiry = parseExpiresAt(expiresAt);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const offerPda = deriveNameOfferPda(programKey, namePda, buyerKey);
  const escrowPda = deriveOfferEscrowPda(programKey, namePda, buyerKey);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: buyerKey, isSigner: true, isWritable: true },
      { pubkey: namePda, isSigner: false, isWritable: false },
      { pubkey: offerPda, isSigner: false, isWritable: true },
      { pubkey: escrowPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodePriceExpiryData(TAG_MAKE_OFFER, rootName, price, expiry),
  });
}

export function decodeMakeOfferIx(data) {
  return decodePriceExpiryData(data, TAG_MAKE_OFFER);
}

/** Tag 15 `CancelOffer`. */
export function buildCancelOfferIx({ programId, buyer, name, domain }) {
  const programKey = toPublicKey(programId, "programId");
  const buyerKey = toPublicKey(buyer, "buyer");
  const rootName = parseRootName(name ?? domain);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const offerPda = deriveNameOfferPda(programKey, namePda, buyerKey);
  const escrowPda = deriveOfferEscrowPda(programKey, namePda, buyerKey);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: buyerKey, isSigner: true, isWritable: true },
      { pubkey: namePda, isSigner: false, isWritable: false },
      { pubkey: offerPda, isSigner: false, isWritable: true },
      { pubkey: escrowPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeNameOnlyData(TAG_CANCEL_OFFER, rootName),
  });
}

export function decodeCancelOfferIx(data) {
  return decodeNameOnlyData(data, TAG_CANCEL_OFFER);
}

/** Tag 16 `AcceptOffer`. */
export function buildAcceptOfferIx({
  programId,
  seller,
  buyer,
  burnSink,
  treasury,
  name,
  domain,
  minPriceLamports,
}) {
  const programKey = toPublicKey(programId, "programId");
  const sellerKey = toPublicKey(seller, "seller");
  const buyerKey = toPublicKey(buyer, "buyer");
  const burnSinkKey = toPublicKey(burnSink, "burnSink");
  const treasuryKey = toPublicKey(treasury, "treasury");
  const rootName = parseRootName(name ?? domain);
  const minPrice = parseListingPrice(minPriceLamports, "minPriceLamports");
  if (sellerKey.equals(buyerKey)) {
    throw httpError(400, "seller cannot accept their own offer");
  }
  const configPda = deriveNamesConfigPda(programKey);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const offerPda = deriveNameOfferPda(programKey, namePda, buyerKey);
  const escrowPda = deriveOfferEscrowPda(programKey, namePda, buyerKey);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: sellerKey, isSigner: true, isWritable: true },
      { pubkey: buyerKey, isSigner: false, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: namePda, isSigner: false, isWritable: true },
      { pubkey: offerPda, isSigner: false, isWritable: true },
      { pubkey: escrowPda, isSigner: false, isWritable: true },
      { pubkey: burnSinkKey, isSigner: false, isWritable: true },
      { pubkey: treasuryKey, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeNamePriceBoundData(TAG_ACCEPT_OFFER, rootName, minPrice),
  });
}

export function decodeAcceptOfferIx(data) {
  return decodeNamePriceBoundData(data, TAG_ACCEPT_OFFER, "minPriceLamports");
}

/* ------------------------------------------------------------------ */
/* Domain burn, subdomain transfer/delete & Record V2 RoA (Tags 17..20) */
/* ------------------------------------------------------------------ */

function parseSubdomainParts({ parent, sub, domain }) {
  if (domain !== undefined && domain !== null && String(domain).trim() !== "") {
    const parsed = parsePqDomain(String(domain));
    if (parsed.kind !== "sub") {
      throw httpError(400, "a subdomain (sub.root.pq) is required");
    }
    return { parent: parsed.root, sub: parsed.sub };
  }
  return {
    parent: parseRootName(parent),
    sub: normalizePqName(sub),
  };
}

/** Tag 17 `BurnName`. */
export function buildBurnNameIx({ programId, owner, name, domain }) {
  const programKey = toPublicKey(programId, "programId");
  const ownerKey = toPublicKey(owner, "owner");
  const rootName = parseRootName(name ?? domain);
  const configPda = deriveNamesConfigPda(programKey);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const listingPda = deriveNameListingPda(programKey, namePda);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: ownerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: namePda, isSigner: false, isWritable: true },
      { pubkey: listingPda, isSigner: false, isWritable: false },
    ],
    data: encodeNameOnlyData(TAG_BURN_NAME, rootName),
  });
}

export function decodeBurnNameIx(data) {
  return decodeNameOnlyData(data, TAG_BURN_NAME);
}

/** Tag 18 `TransferSubdomain`. */
export function buildTransferSubdomainIx({
  programId,
  signer,
  parent,
  sub,
  domain,
  newOwner,
}) {
  const programKey = toPublicKey(programId, "programId");
  const signerKey = toPublicKey(signer, "signer");
  const parts = parseSubdomainParts({ parent, sub, domain });
  const newOwnerKey = toPublicKey(newOwner, "newOwner");
  if (newOwnerKey.equals(DEFAULT_PUBKEY)) {
    throw httpError(400, "newOwner must be a non-default public key");
  }
  const parentPda = deriveNameRecordPda(programKey, parts.parent);
  const subdomainPda = deriveSubdomainPda(programKey, parentPda, parts.sub);
  const parentBuf = Buffer.from(parts.parent, "utf8");
  const subBuf = Buffer.from(parts.sub, "utf8");
  const data = Buffer.alloc(1 + 1 + parentBuf.length + 1 + subBuf.length + 32);
  let off = 0;
  data[off++] = TAG_TRANSFER_SUBDOMAIN;
  data[off++] = parentBuf.length;
  parentBuf.copy(data, off);
  off += parentBuf.length;
  data[off++] = subBuf.length;
  subBuf.copy(data, off);
  off += subBuf.length;
  newOwnerKey.toBuffer().copy(data, off);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: signerKey, isSigner: true, isWritable: false },
      { pubkey: parentPda, isSigner: false, isWritable: false },
      { pubkey: subdomainPda, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function decodeTransferSubdomainIx(data) {
  const buf = Buffer.from(data);
  if (buf.length < 1 + 1 + 1 + 1 + 1 + 32 || buf[0] !== TAG_TRANSFER_SUBDOMAIN) {
    throw httpError(400, "invalid TransferSubdomain instruction data");
  }
  let off = 1;
  const parentLen = buf[off++];
  if (parentLen < 1 || parentLen > MAX_NAME_LEN || off + parentLen >= buf.length) {
    throw httpError(400, "invalid parent length in TransferSubdomain data");
  }
  const parent = normalizePqName(buf.subarray(off, off + parentLen).toString("utf8"));
  off += parentLen;
  const subLen = buf[off++];
  if (subLen < 1 || subLen > MAX_NAME_LEN || off + subLen + 32 !== buf.length) {
    throw httpError(400, "invalid sub length in TransferSubdomain data");
  }
  const sub = normalizePqName(buf.subarray(off, off + subLen).toString("utf8"));
  off += subLen;
  const newOwner = new PublicKey(buf.subarray(off, off + 32)).toBase58();
  return { tag: TAG_TRANSFER_SUBDOMAIN, parent, sub, newOwner };
}

/** Tag 19 `DeleteSubdomain`. */
export function buildDeleteSubdomainIx({
  programId,
  signer,
  parent,
  sub,
  domain,
}) {
  const programKey = toPublicKey(programId, "programId");
  const signerKey = toPublicKey(signer, "signer");
  const parts = parseSubdomainParts({ parent, sub, domain });
  const parentPda = deriveNameRecordPda(programKey, parts.parent);
  const subdomainPda = deriveSubdomainPda(programKey, parentPda, parts.sub);
  const parentBuf = Buffer.from(parts.parent, "utf8");
  const subBuf = Buffer.from(parts.sub, "utf8");
  const data = Buffer.alloc(1 + 1 + parentBuf.length + 1 + subBuf.length);
  let off = 0;
  data[off++] = TAG_DELETE_SUBDOMAIN;
  data[off++] = parentBuf.length;
  parentBuf.copy(data, off);
  off += parentBuf.length;
  data[off++] = subBuf.length;
  subBuf.copy(data, off);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: signerKey, isSigner: true, isWritable: true },
      { pubkey: parentPda, isSigner: false, isWritable: false },
      { pubkey: subdomainPda, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function decodeDeleteSubdomainIx(data) {
  const buf = Buffer.from(data);
  if (buf.length < 1 + 1 + 1 + 1 + 1 || buf[0] !== TAG_DELETE_SUBDOMAIN) {
    throw httpError(400, "invalid DeleteSubdomain instruction data");
  }
  let off = 1;
  const parentLen = buf[off++];
  if (parentLen < 1 || parentLen > MAX_NAME_LEN || off + parentLen >= buf.length) {
    throw httpError(400, "invalid parent length in DeleteSubdomain data");
  }
  const parent = normalizePqName(buf.subarray(off, off + parentLen).toString("utf8"));
  off += parentLen;
  const subLen = buf[off++];
  if (subLen < 1 || subLen > MAX_NAME_LEN || off + subLen !== buf.length) {
    throw httpError(400, "invalid sub length in DeleteSubdomain data");
  }
  const sub = normalizePqName(buf.subarray(off, off + subLen).toString("utf8"));
  return { tag: TAG_DELETE_SUBDOMAIN, parent, sub };
}

/** Tag 20 `VerifyRecordRoa` (SNS Record V2 Right-of-Association proof). */
export function buildVerifyRecordRoaIx({
  programId,
  targetSigner,
  domain,
  domainPda,
  domainKind = DOMAIN_KIND_ROOT,
  recordType,
}) {
  const programKey = toPublicKey(programId, "programId");
  const targetKey = toPublicKey(targetSigner, "targetSigner");
  const resolved = deriveDomainTarget(programKey, { domain, domainPda, domainKind });
  const rt = normalizeRecordType(recordType);
  if (rt !== 0 && rt !== 1) {
    throw httpError(400, "RoA verification is supported only for address records (PQSOL=0, SOL=1)");
  }
  const recordPda = deriveProfileRecordPda(programKey, resolved.domainPda, rt);
  return new TransactionInstruction({
    programId: programKey,
    keys: [
      { pubkey: targetKey, isSigner: true, isWritable: false },
      { pubkey: resolved.domainPda, isSigner: false, isWritable: false },
      { pubkey: recordPda, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([TAG_VERIFY_RECORD_ROA, rt]),
  });
}

export function decodeVerifyRecordRoaIx(data) {
  const buf = Buffer.from(data);
  if (buf.length !== 2 || buf[0] !== TAG_VERIFY_RECORD_ROA) {
    throw httpError(400, "invalid VerifyRecordRoa instruction data");
  }
  const recordType = normalizeRecordType(buf[1]);
  if (recordType !== 0 && recordType !== 1) {
    throw httpError(400, "invalid RoA record type");
  }
  return {
    tag: TAG_VERIFY_RECORD_ROA,
    recordType,
    recordName: SNS_RECORD_TYPES[recordType],
  };
}

/** Classifies a root `.pq` label into a primary marketplace category badge. */
export function classifyMarketplaceCategory(name) {
  if (name.length >= 1 && name.length <= 4) return "short";
  if (/^\d+$/.test(name)) return "digits";
  if (/^[a-z]+$/.test(name)) return "letters";
  return "mixed";
}

/** Matches a root `.pq` label against `?category=all|short|digits|letters`. */
export function matchesMarketplaceCategory(name, category = "all") {
  const cat = String(category || "all").trim().toLowerCase();
  if (cat === "all") return true;
  if (cat === "short") return name.length >= 1 && name.length <= 4;
  if (cat === "digits") return /^\d+$/.test(name);
  if (cat === "letters") return /^[a-z]+$/.test(name);
  throw httpError(400, `invalid marketplace category: ${category}`);
}

/* ------------------------------------------------------------------ */
/* RPC helpers + resolvers                                             */
/* ------------------------------------------------------------------ */

function ownerMatches(info, programKey) {
  if (!info || !info.owner) return false;
  try {
    return toPublicKey(info.owner, "owner").equals(programKey);
  } catch {
    return false;
  }
}

async function fetchMultipleAccounts(rpc, pubkeys) {
  if (!rpc) throw httpError(503, "RPC client unavailable");
  if (!pubkeys.length) return [];
  if (typeof rpc.getMultipleAccountsInfo === "function") {
    const res = await rpc.getMultipleAccountsInfo(pubkeys, "confirmed");
    return Array.isArray(res) ? res : [];
  }
  if (typeof rpc.getMultipleAccounts === "function") {
    const res = await rpc.getMultipleAccounts(pubkeys, "confirmed");
    return Array.isArray(res?.value) ? res.value : [];
  }
  throw httpError(503, "RPC client does not support getMultipleAccountsInfo");
}

/**
 * Resolves a full `.pq` root or subdomain profile (owner, target, and all 12
 * SNS-IP-1 records) in a SINGLE batched `getMultipleAccountsInfo` RPC call.
 */
export async function resolvePqProfile(rpc, programId, domainText) {
  const programKey = toPublicKey(programId, "programId");
  const parsed = parsePqDomain(domainText);
  const parentPda = deriveNameRecordPda(programKey, parsed.root);
  const domainPda =
    parsed.domainKind === DOMAIN_KIND_ROOT
      ? parentPda
      : deriveSubdomainPda(programKey, parentPda, parsed.sub);
  const domainPdaText = domainPda.toBase58();
  const parentPdaText = parentPda.toBase58();

  const recordPdas = Array.from({ length: RECORD_TYPE_COUNT }, (_, i) =>
    deriveProfileRecordPda(programKey, domainPda, i),
  );
  const keys =
    parsed.domainKind === DOMAIN_KIND_ROOT
      ? [domainPda, ...recordPdas]
      : [domainPda, ...recordPdas, parentPda];

  const infos = await fetchMultipleAccounts(rpc, keys);
  const domainInfo = infos[0];
  if (!domainInfo || !ownerMatches(domainInfo, programKey)) {
    return {
      found: false,
      kind: parsed.kind,
      root: parsed.root,
      sub: parsed.sub,
      fqdn: parsed.fqdn,
      domainPda: domainPdaText,
      parentPda: parsed.domainKind === DOMAIN_KIND_SUB ? parentPdaText : null,
      records: {},
      recordEntries: [],
    };
  }

  let base;
  if (parsed.domainKind === DOMAIN_KIND_ROOT) {
    let rec;
    try {
      rec = decodeNameRecord(domainInfo.data);
    } catch {
      return {
        found: false,
        kind: parsed.kind,
        root: parsed.root,
        sub: null,
        fqdn: parsed.fqdn,
        domainPda: domainPdaText,
        parentPda: null,
        records: {},
        recordEntries: [],
      };
    }
    if (rec.name !== parsed.root) {
      return {
        found: false,
        kind: parsed.kind,
        root: parsed.root,
        sub: null,
        fqdn: parsed.fqdn,
        domainPda: domainPdaText,
        parentPda: null,
        records: {},
        recordEntries: [],
      };
    }
    base = {
      found: true,
      kind: "root",
      root: parsed.root,
      sub: null,
      fqdn: parsed.fqdn,
      domainPda: domainPdaText,
      parentPda: null,
      owner: rec.owner,
      target: rec.target,
      registeredAt: rec.registeredAt,
      updatedAt: rec.updatedAt,
    };
  } else {
    const parentInfo = infos[1 + RECORD_TYPE_COUNT];
    let subRec;
    try {
      subRec = decodeSubdomainRecord(domainInfo.data);
    } catch {
      return {
        found: false,
        kind: parsed.kind,
        root: parsed.root,
        sub: parsed.sub,
        fqdn: parsed.fqdn,
        domainPda: domainPdaText,
        parentPda: parentPdaText,
        records: {},
        recordEntries: [],
      };
    }
    if (subRec.parentPda !== parentPdaText || subRec.sub !== parsed.sub) {
      return {
        found: false,
        kind: parsed.kind,
        root: parsed.root,
        sub: parsed.sub,
        fqdn: parsed.fqdn,
        domainPda: domainPdaText,
        parentPda: parentPdaText,
        records: {},
        recordEntries: [],
      };
    }
    let parentOwner = null;
    if (parentInfo && ownerMatches(parentInfo, programKey)) {
      try {
        const parentRec = decodeNameRecord(parentInfo.data);
        if (parentRec.name === parsed.root) parentOwner = parentRec.owner;
      } catch {
        parentOwner = null;
      }
    }
    base = {
      found: true,
      kind: "sub",
      root: parsed.root,
      sub: parsed.sub,
      fqdn: parsed.fqdn,
      domainPda: domainPdaText,
      parentPda: parentPdaText,
      parentOwner,
      owner: subRec.owner,
      target: subRec.target,
      createdAt: subRec.createdAt,
    };
  }

  const records = {};
  const verifiedRecords = {};
  const recordEntries = [];
  for (let i = 0; i < RECORD_TYPE_COUNT; i += 1) {
    const info = infos[1 + i];
    if (!info || !ownerMatches(info, programKey)) continue;
    let rec;
    try {
      rec = decodeProfileRecord(info.data);
    } catch {
      continue;
    }
    if (rec.domainPda !== domainPdaText || rec.recordType !== i) continue;
    const name = SNS_RECORD_TYPES[i];
    records[name] = rec.value;
    if (rec.roaVerified) verifiedRecords[name] = true;
    recordEntries.push({
      type: i,
      name,
      value: rec.value,
      roaVerified: rec.roaVerified,
      updatedAt: rec.updatedAt,
      pda: recordPdas[i].toBase58(),
    });
  }

  return { ...base, records, verifiedRecords, recordEntries };
}

/**
 * Fast batched reverse lookup verifying every reverse pointer against its
 * forward `NameRecord`. Returns `{ [address]: "alice.pq" }` for verified matches.
 */
export async function reverseResolveBatch(rpc, programId, addresses) {
  const programKey = toPublicKey(programId, "programId");
  if (!Array.isArray(addresses) || addresses.length === 0) return {};
  if (addresses.length > REVERSE_BATCH_MAX) {
    throw httpError(400, `at most ${REVERSE_BATCH_MAX} addresses per batch`);
  }
  const unique = [];
  const seen = new Set();
  for (const raw of addresses) {
    const pk = toPublicKey(raw, "address");
    const text = pk.toBase58();
    if (!seen.has(text)) {
      seen.add(text);
      unique.push({ text, pk });
    }
  }
  if (!unique.length) return {};

  const reversePdas = unique.map(({ pk }) => deriveReverseRecordPda(programKey, pk));
  const reverseInfos = await fetchMultipleAccounts(rpc, reversePdas);

  const candidates = [];
  for (let i = 0; i < unique.length; i += 1) {
    const info = reverseInfos[i];
    if (!info || !ownerMatches(info, programKey)) continue;
    let rev;
    try {
      rev = decodeReverseRecord(info.data);
    } catch {
      continue;
    }
    if (rev.target !== unique[i].text) continue;
    candidates.push({
      address: unique[i].text,
      name: rev.name,
      forwardPda: deriveNameRecordPda(programKey, rev.name),
    });
  }
  if (!candidates.length) return {};

  const forwardInfos = await fetchMultipleAccounts(
    rpc,
    candidates.map((c) => c.forwardPda),
  );
  const out = {};
  for (let i = 0; i < candidates.length; i += 1) {
    const info = forwardInfos[i];
    if (!info || !ownerMatches(info, programKey)) continue;
    let rec;
    try {
      rec = decodeNameRecord(info.data);
    } catch {
      continue;
    }
    if (rec.name === candidates[i].name && rec.target === candidates[i].address) {
      out[candidates[i].address] = `${rec.name}.pq`;
    }
  }
  return out;
}

async function fetchProgramAccounts(rpc, programKey, filters) {
  if (!rpc || typeof rpc.getProgramAccounts !== "function") {
    throw httpError(503, "RPC getProgramAccounts unavailable");
  }
  const res = await rpc.getProgramAccounts(programKey, { filters, commitment: "confirmed" });
  return Array.isArray(res) ? res : [];
}

async function fetchNamesConfig(rpc, programKey) {
  const configPda = deriveNamesConfigPda(programKey);
  const infos = await fetchMultipleAccounts(rpc, [configPda]);
  const info = infos[0];
  if (!info || !ownerMatches(info, programKey)) {
    throw httpError(503, "NamesConfig account not found on-chain");
  }
  return decodeNamesConfig(info.data);
}

async function safeReverseMap(rpc, programKey, addresses) {
  const unique = [...new Set(addresses.filter(Boolean))];
  if (!unique.length) return {};
  const out = {};
  for (let i = 0; i < unique.length; i += REVERSE_BATCH_MAX) {
    const chunk = unique.slice(i, i + REVERSE_BATCH_MAX);
    try {
      Object.assign(out, await reverseResolveBatch(rpc, programKey, chunk));
    } catch {
      // Best-effort handle annotation; never fail marketplace reads on reverse miss.
    }
  }
  return out;
}

/** Discovers & decodes active `PQLST001` listings annotated with name, category, seller handle & expiry. */
export async function listActiveMarketplaceListings(
  rpc,
  programId,
  { nowSec = Math.floor(Date.now() / 1000), includeExpired = false, sort = "recent", category = "all" } = {},
) {
  const normalizedCategory = String(category || "all").trim().toLowerCase();
  if (!MARKETPLACE_CATEGORIES.includes(normalizedCategory)) {
    throw httpError(400, `invalid marketplace category: ${category}`);
  }
  const programKey = toPublicKey(programId, "programId");
  const rawAccounts = await fetchProgramAccounts(rpc, programKey, [
    { dataSize: LISTING_SIZE },
    { memcmp: { offset: 0, bytes: base58Encode(LISTING_DISCRIMINATOR) } },
  ]);

  const decoded = [];
  for (const item of rawAccounts) {
    const account = item?.account ?? item;
    if (!account || !ownerMatches(account, programKey)) continue;
    let listing;
    try {
      listing = decodeNameListing(account.data);
    } catch {
      continue;
    }
    const expired = listing.expiresAt !== 0 && nowSec > listing.expiresAt;
    if (expired && !includeExpired) continue;
    const pubkeyText = item?.pubkey ? toPublicKey(item.pubkey, "listingPda").toBase58() : null;
    decoded.push({ listingPda: pubkeyText, expired, ...listing });
  }
  if (!decoded.length) return [];

  const nameInfos = await fetchMultipleAccounts(
    rpc,
    decoded.map((d) => new PublicKey(d.namePda)),
  );
  const active = [];
  for (let i = 0; i < decoded.length; i += 1) {
    const d = decoded[i];
    const info = nameInfos[i];
    if (!info || !ownerMatches(info, programKey)) continue;
    let rec;
    try {
      rec = decodeNameRecord(info.data);
    } catch {
      continue;
    }
    const stale = rec.owner !== d.seller;
    if (stale) continue;
    const expectedListingPda = deriveNameListingPda(programKey, new PublicKey(d.namePda)).toBase58();
    if (d.listingPda && d.listingPda !== expectedListingPda) continue;
    if (!matchesMarketplaceCategory(rec.name, normalizedCategory)) continue;
    active.push({
      listingPda: d.listingPda ?? expectedListingPda,
      namePda: d.namePda,
      name: rec.name,
      fqdn: `${rec.name}.pq`,
      category: classifyMarketplaceCategory(rec.name),
      seller: d.seller,
      priceLamports: d.priceLamports.toString(),
      pricePqsol: formatDecimal(d.priceLamports, 9),
      createdAt: d.createdAt,
      expiresAt: d.expiresAt,
      expired: d.expired,
      bump: d.bump,
      _priceBig: d.priceLamports,
    });
  }
  if (!active.length) return [];

  const sellerHandles = await safeReverseMap(
    rpc,
    programKey,
    active.map((a) => a.seller),
  );
  const result = active.map(({ _priceBig, ...rest }) => ({
    ...rest,
    sellerHandle: sellerHandles[rest.seller] ?? null,
    _priceBig,
  }));

  if (sort === "price_asc") {
    result.sort((a, b) => (a._priceBig < b._priceBig ? -1 : a._priceBig > b._priceBig ? 1 : 0));
  } else if (sort === "price_desc") {
    result.sort((a, b) => (a._priceBig > b._priceBig ? -1 : a._priceBig < b._priceBig ? 1 : 0));
  } else {
    result.sort((a, b) => b.createdAt - a.createdAt);
  }
  return result.map(({ _priceBig, ...rest }) => rest);
}

/** Lists active `PQOFR001` offers for a root `.pq` domain with escrow balance & buyer handle. */
export async function listMarketplaceOffersForDomain(
  rpc,
  programId,
  domainText,
  { nowSec = Math.floor(Date.now() / 1000), includeExpired = false } = {},
) {
  const programKey = toPublicKey(programId, "programId");
  const rootName = parseRootName(domainText);
  const namePda = deriveNameRecordPda(programKey, rootName);
  const namePdaText = namePda.toBase58();

  const [nameInfos, rawOffers] = await Promise.all([
    fetchMultipleAccounts(rpc, [namePda]),
    fetchProgramAccounts(rpc, programKey, [
      { dataSize: OFFER_SIZE },
      { memcmp: { offset: 0, bytes: base58Encode(OFFER_DISCRIMINATOR) } },
      { memcmp: { offset: 8, bytes: namePdaText } },
    ]),
  ]);

  let owner = null;
  if (nameInfos[0] && ownerMatches(nameInfos[0], programKey)) {
    try {
      const rec = decodeNameRecord(nameInfos[0].data);
      if (rec.name === rootName) owner = rec.owner;
    } catch {
      owner = null;
    }
  }

  const decoded = [];
  for (const item of rawOffers) {
    const account = item?.account ?? item;
    if (!account || !ownerMatches(account, programKey)) continue;
    let offer;
    try {
      offer = decodeNameOffer(account.data);
    } catch {
      continue;
    }
    if (offer.namePda !== namePdaText) continue;
    const expired = offer.expiresAt !== 0 && nowSec > offer.expiresAt;
    if (expired && !includeExpired) continue;
    const buyerKey = new PublicKey(offer.buyer);
    const expectedOfferPda = deriveNameOfferPda(programKey, namePda, buyerKey).toBase58();
    const pubkeyText = item?.pubkey ? toPublicKey(item.pubkey, "offerPda").toBase58() : expectedOfferPda;
    if (pubkeyText !== expectedOfferPda) continue;
    const escrowPda = deriveOfferEscrowPda(programKey, namePda, buyerKey);
    decoded.push({ offerPda: pubkeyText, escrowPda, expired, ...offer });
  }

  if (!decoded.length) {
    return { name: rootName, fqdn: `${rootName}.pq`, namePda: namePdaText, owner, offers: [] };
  }

  const [escrowInfos, buyerHandles] = await Promise.all([
    fetchMultipleAccounts(
      rpc,
      decoded.map((d) => d.escrowPda),
    ),
    safeReverseMap(
      rpc,
      programKey,
      decoded.map((d) => d.buyer),
    ),
  ]);

  const offers = decoded
    .map((d, i) => {
      const escrowLamports = BigInt(escrowInfos[i]?.lamports ?? 0);
      return {
        offerPda: d.offerPda,
        escrowPda: d.escrowPda.toBase58(),
        escrowLamports: escrowLamports.toString(),
        funded: escrowLamports >= d.priceLamports,
        namePda: d.namePda,
        buyer: d.buyer,
        buyerHandle: buyerHandles[d.buyer] ?? null,
        priceLamports: d.priceLamports.toString(),
        pricePqsol: formatDecimal(d.priceLamports, 9),
        createdAt: d.createdAt,
        expiresAt: d.expiresAt,
        expired: d.expired,
        bump: d.bump,
        escrowBump: d.escrowBump,
        _priceBig: d.priceLamports,
      };
    })
    .sort((a, b) => (a._priceBig > b._priceBig ? -1 : a._priceBig < b._priceBig ? 1 : 0))
    .map(({ _priceBig, ...rest }) => rest);

  return { name: rootName, fqdn: `${rootName}.pq`, namePda: namePdaText, owner, offers };
}

/* ------------------------------------------------------------------ */
/* Express router factory                                              */
/* ------------------------------------------------------------------ */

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

export function createSnsPqRouter({ rpc, programId } = {}) {
  const router = express.Router();

  function getProgramKey() {
    const raw = programId ?? resolveNamesProgramId();
    if (!raw) throw httpError(503, "edge-names programId is not configured");
    return toPublicKey(raw, "programId");
  }

  router.get("/api/sns/spec", (_req, res) => {
    const key = programId ? toPublicKey(programId, "programId").toBase58() : (resolveNamesProgramId() || null);
    res.json({
      protocol: "PQ SNS",
      tld: ".pq",
      programId: key,
      runtime: "Agave 5 SBPFv3 + SIMD-0759 ML-DSA-44",
      offCurvePdaOwners: true,
      maxNameLen: MAX_NAME_LEN,
      maxRecordValueLen: MAX_RECORD_VALUE_LEN,
      reverseBatchMax: REVERSE_BATCH_MAX,
      marketplaceFeeBps: MARKETPLACE_FEE_BPS,
      minListingPriceLamports: MIN_LISTING_PRICE_LAMPORTS,
      marketplaceCategories: MARKETPLACE_CATEGORIES,
      discriminators: {
        namesConfig: { disc: NAMES_CONFIG_DISCRIMINATOR.toString("ascii"), size: NAMES_CONFIG_SIZE },
        nameRecord: { disc: NAME_RECORD_DISCRIMINATOR.toString("ascii"), size: NAME_RECORD_SIZE },
        reverseRecord: { disc: REVERSE_RECORD_DISCRIMINATOR.toString("ascii"), size: REVERSE_RECORD_SIZE },
        subdomainRecord: { disc: SUBDOMAIN_DISCRIMINATOR.toString("ascii"), size: SUBDOMAIN_SIZE },
        profileRecord: { disc: PROFILE_RECORD_DISCRIMINATOR.toString("ascii"), size: PROFILE_RECORD_SIZE },
        nameListing: { disc: LISTING_DISCRIMINATOR.toString("ascii"), size: LISTING_SIZE },
        nameOffer: { disc: OFFER_DISCRIMINATOR.toString("ascii"), size: OFFER_SIZE },
      },
      tags: {
        0: "InitNamesConfig",
        1: "RegisterName",
        2: "UpdateTarget",
        3: "TransferName",
        4: "SetReverse",
        5: "RotateAuthority",
        6: "CreateSubdomain",
        7: "UpdateSubdomain",
        8: "SetRecord",
        9: "DeleteRecord",
        10: "ClearReverse",
        11: "ListName",
        12: "CancelListing",
        13: "BuyListedName",
        14: "MakeOffer",
        15: "CancelOffer",
        16: "AcceptOffer",
        17: "BurnName",
        18: "TransferSubdomain",
        19: "DeleteSubdomain",
        20: "VerifyRecordRoa",
      },
      recordTypes: SNS_RECORD_TYPES,
      records: SNS_RECORD_SPECS,
    });
  });

  router.get(
    "/api/sns/profile/:domain",
    wrap(async (req, res) => {
      const programKey = getProgramKey();
      const profile = await resolvePqProfile(rpc, programKey, req.params.domain);
      if (!profile.found) {
        res.status(404).json(profile);
        return;
      }
      res.json(profile);
    }),
  );

  router.get(
    "/api/sns/subdomains/:name",
    wrap(async (req, res) => {
      const programKey = getProgramKey();
      const parent = normalizePqName(req.params.name);
      const parentPda = deriveNameRecordPda(programKey, parent);
      const rawAccounts = await fetchProgramAccounts(rpc, programKey, [
        { dataSize: SUBDOMAIN_SIZE },
        { memcmp: { offset: 0, bytes: base58Encode(SUBDOMAIN_DISCRIMINATOR) } },
        { memcmp: { offset: 8, bytes: parentPda.toBase58() } },
      ]);
      const subdomains = [];
      for (const item of rawAccounts) {
        const account = item?.account ?? item;
        if (!account || !ownerMatches(account, programKey)) continue;
        try {
          const decoded = decodeSubdomainRecord(account.data);
          subdomains.push({
            pda: item?.pubkey ? toPublicKey(item.pubkey, "subdomainPda").toBase58() : null,
            parent,
            sub: decoded.sub,
            fqdn: `${decoded.sub}.${parent}.pq`,
            owner: decoded.owner,
            target: decoded.target,
            createdAt: decoded.createdAt,
          });
        } catch {
          /* skip malformed */
        }
      }
      res.json({
        parent,
        parentFqdn: `${parent}.pq`,
        parentPda: parentPda.toBase58(),
        count: subdomains.length,
        subdomains,
      });
    }),
  );

  router.get(
    "/api/sns/reverse-batch",
    wrap(async (req, res) => {
      const programKey = getProgramKey();
      const raw = typeof req.query.addresses === "string" ? req.query.addresses : "";
      const addresses = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const map = await reverseResolveBatch(rpc, programKey, addresses);
      res.json(map);
    }),
  );

  router.post(
    "/api/sns/build/:action",
    express.json({ limit: "32kb" }),
    wrap(async (req, res) => {
      const programKey = getProgramKey();
      const action = String(req.params.action || "").trim().toLowerCase();
      const body = req.body && typeof req.body === "object" ? req.body : {};

      let ix;
      let tag;
      switch (action) {
        case "create-subdomain":
          tag = TAG_CREATE_SUBDOMAIN;
          ix = buildCreateSubdomainIx({ programId: programKey, ...body });
          break;
        case "update-subdomain":
          tag = TAG_UPDATE_SUBDOMAIN;
          ix = buildUpdateSubdomainIx({ programId: programKey, ...body });
          break;
        case "set-record":
          tag = TAG_SET_RECORD;
          ix = buildSetRecordIx({ programId: programKey, ...body });
          break;
        case "delete-record":
          tag = TAG_DELETE_RECORD;
          ix = buildDeleteRecordIx({ programId: programKey, ...body });
          break;
        case "clear-reverse":
          tag = TAG_CLEAR_REVERSE;
          ix = buildClearReverseIx({ programId: programKey, ...body });
          break;
        case "burn-name":
          tag = TAG_BURN_NAME;
          ix = buildBurnNameIx({ programId: programKey, ...body });
          break;
        case "transfer-subdomain":
          tag = TAG_TRANSFER_SUBDOMAIN;
          ix = buildTransferSubdomainIx({ programId: programKey, ...body });
          break;
        case "delete-subdomain":
          tag = TAG_DELETE_SUBDOMAIN;
          ix = buildDeleteSubdomainIx({ programId: programKey, ...body });
          break;
        case "verify-record-roa":
          tag = TAG_VERIFY_RECORD_ROA;
          ix = buildVerifyRecordRoaIx({ programId: programKey, ...body });
          break;
        default:
          throw httpError(400, `unknown SNS build action: ${action}`);
      }
      res.json(serializeInstruction(action, tag, ix));
    }),
  );

  router.get(
    "/api/sns/marketplace/listings",
    wrap(async (req, res) => {
      const programKey = getProgramKey();
      const includeExpired = req.query.includeExpired === "1" || req.query.includeExpired === "true";
      const sort = typeof req.query.sort === "string" ? req.query.sort.trim().toLowerCase() : "recent";
      const category = typeof req.query.category === "string" ? req.query.category.trim().toLowerCase() : "all";
      const listings = await listActiveMarketplaceListings(rpc, programKey, {
        includeExpired,
        sort,
        category,
      });
      res.json({
        feeBps: MARKETPLACE_FEE_BPS,
        minPriceLamports: String(MIN_LISTING_PRICE_LAMPORTS),
        category,
        count: listings.length,
        listings,
      });
    }),
  );

  router.get(
    "/api/sns/marketplace/offers/:domain",
    wrap(async (req, res) => {
      const programKey = getProgramKey();
      const includeExpired = req.query.includeExpired === "1" || req.query.includeExpired === "true";
      const result = await listMarketplaceOffersForDomain(rpc, programKey, req.params.domain, {
        includeExpired,
      });
      res.json({
        feeBps: MARKETPLACE_FEE_BPS,
        minPriceLamports: String(MIN_LISTING_PRICE_LAMPORTS),
        count: result.offers.length,
        ...result,
      });
    }),
  );

  router.post(
    "/api/sns/marketplace/build/:action",
    express.json({ limit: "32kb" }),
    wrap(async (req, res) => {
      const programKey = getProgramKey();
      const action = String(req.params.action || "").trim().toLowerCase();
      const body = req.body && typeof req.body === "object" ? req.body : {};

      let ix;
      let tag;
      switch (action) {
        case "list":
          tag = TAG_LIST_NAME;
          ix = buildListNameIx({ programId: programKey, ...body });
          break;
        case "cancel-listing":
          tag = TAG_CANCEL_LISTING;
          ix = buildCancelListingIx({ programId: programKey, ...body });
          break;
        case "buy": {
          tag = TAG_BUY_LISTED_NAME;
          let { burnSink, treasury } = body;
          if (!burnSink || !treasury) {
            const cfg = await fetchNamesConfig(rpc, programKey);
            burnSink = burnSink ?? cfg.burnSink;
            treasury = treasury ?? cfg.treasury;
          }
          ix = buildBuyListedNameIx({ programId: programKey, ...body, burnSink, treasury });
          break;
        }
        case "make-offer":
          tag = TAG_MAKE_OFFER;
          ix = buildMakeOfferIx({ programId: programKey, ...body });
          break;
        case "cancel-offer":
          tag = TAG_CANCEL_OFFER;
          ix = buildCancelOfferIx({ programId: programKey, ...body });
          break;
        case "accept-offer": {
          tag = TAG_ACCEPT_OFFER;
          let { burnSink, treasury } = body;
          if (!burnSink || !treasury) {
            const cfg = await fetchNamesConfig(rpc, programKey);
            burnSink = burnSink ?? cfg.burnSink;
            treasury = treasury ?? cfg.treasury;
          }
          ix = buildAcceptOfferIx({ programId: programKey, ...body, burnSink, treasury });
          break;
        }
        default:
          throw httpError(400, `unknown marketplace build action: ${action}`);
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
