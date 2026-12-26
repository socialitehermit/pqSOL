import express from "express";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { resolveNamesProgramId } from "./config.js";
import {
  MAX_NAME_LEN,
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  decodeNameRecord,
  decodeReverseRecord,
  deriveNameRecordPda,
  deriveReverseRecordPda,
  normalizePqName,
} from "./names.js";
import { httpError, toOptionalPublicKey, toPublicKey, wrap } from "./util.js";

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
 *
 * Upstream reference: SolanaNameService/sns-sdk (SNS-IP-1 record types,
 * subdomain resolution, parent revoke/reassign, reverse lookup).
 * Zero `isOnCurve` checks anywhere — off-curve ML-DSA-44 PDAs are first-class.
 */

export const SUBDOMAIN_DISCRIMINATOR = Buffer.from("PQSUB001", "ascii");
export const PROFILE_RECORD_DISCRIMINATOR = Buffer.from("PQREC001", "ascii");

export const SUBDOMAIN_SIZE = 180;
export const PROFILE_RECORD_SIZE = 216;

export const SUBDOMAIN_SEED = Buffer.from("pq-sub", "utf8");
export const PROFILE_RECORD_SEED = Buffer.from("pq-rec", "utf8");

export const MAX_RECORD_VALUE_LEN = 160;
export const RECORD_TYPE_COUNT = 12;
export const REVERSE_BATCH_MAX = 100;

export const DOMAIN_KIND_ROOT = 0;
export const DOMAIN_KIND_SUB = 1;

export const TAG_CREATE_SUBDOMAIN = 6;
export const TAG_UPDATE_SUBDOMAIN = 7;
export const TAG_SET_RECORD = 8;
export const TAG_DELETE_RECORD = 9;
export const TAG_CLEAR_REVERSE = 10;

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
    recordEntries.push({
      type: i,
      name,
      value: rec.value,
      updatedAt: rec.updatedAt,
      pda: recordPdas[i].toBase58(),
    });
  }

  return { ...base, records, recordEntries };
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
      discriminators: {
        namesConfig: { disc: "PQNAME01", size: 140 },
        nameRecord: { disc: "PQNAME02", size: NAME_RECORD_SIZE },
        reverseRecord: { disc: "PQNAME03", size: REVERSE_RECORD_SIZE },
        subdomainRecord: { disc: SUBDOMAIN_DISCRIMINATOR.toString("ascii"), size: SUBDOMAIN_SIZE },
        profileRecord: { disc: PROFILE_RECORD_DISCRIMINATOR.toString("ascii"), size: PROFILE_RECORD_SIZE },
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
        default:
          throw httpError(400, `unknown SNS build action: ${action}`);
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
