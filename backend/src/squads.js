import express from "express";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  base58Encode,
  buildSignedV2Transaction,
} from "./pq.js";
import { httpError, parseU64, sha256, toPublicKey, wrap } from "./util.js";

/*
 * `pq-squads`: Post-quantum Squads v4 multisig & treasury client/router.
 *
 * Byte layouts, seeds, discriminators, and instruction tags match
 * `programs/pq-squads/src/{state.rs,lib.rs}` byte for byte.
 */

export const SEED_PREFIX = Buffer.from("pq-squads", "utf8");
export const SEED_MULTISIG = Buffer.from("multisig", "utf8");
export const SEED_VAULT = Buffer.from("vault", "utf8");
export const SEED_PROPOSAL = Buffer.from("proposal", "utf8");
export const SEED_TRANSACTION = Buffer.from("transaction", "utf8");
export const SEED_SPENDING_LIMIT = Buffer.from("spending_limit", "utf8");
export const SEED_TX_BUFFER = Buffer.from("tx_buffer", "utf8");
export const SEED_BATCH = Buffer.from("batch", "utf8");
export const SEED_BATCH_TX = Buffer.from("batch_tx", "utf8");

export const DISC_MULTISIG = Buffer.from("PQSQMS01", "ascii");
export const DISC_PROPOSAL = Buffer.from("PQSQPR01", "ascii");
export const DISC_VAULT_TX = Buffer.from("PQSQVT01", "ascii");
export const DISC_CONFIG_TX = Buffer.from("PQSQCT01", "ascii");
export const DISC_SPENDING_LIMIT = Buffer.from("PQSQSL01", "ascii");
export const DISC_TX_BUFFER = Buffer.from("PQSQBF01", "ascii");
export const DISC_BATCH = Buffer.from("PQSQBT01", "ascii");
export const DISC_BATCH_TX = Buffer.from("PQSQBX01", "ascii");

export const MAX_MEMBERS = 16;
export const MAX_TIME_LOCK = 3 * 30 * 24 * 60 * 60; // 90 days
export const MAX_SPENDING_LIMIT_MEMBERS = 8;
export const MAX_SPENDING_LIMIT_DESTINATIONS = 4;
export const MAX_VAULT_TX_IXS = 8;
export const MAX_VAULT_TX_ACCOUNTS_PER_IX = 16;
export const MAX_VAULT_TX_DATA_LEN = 1024;
export const MAX_TX_BUFFER_SIZE = 4096;
export const MAX_CONFIG_ACTIONS = 8;

export const PERM_INITIATE = 1 << 0; // 1
export const PERM_VOTE = 1 << 1; // 2
export const PERM_EXECUTE = 1 << 2; // 4
export const PERM_ALL = PERM_INITIATE | PERM_VOTE | PERM_EXECUTE; // 7

export const STATUS_DRAFT = 0;
export const STATUS_ACTIVE = 1;
export const STATUS_REJECTED = 2;
export const STATUS_APPROVED = 3;
export const STATUS_EXECUTING = 4;
export const STATUS_EXECUTED = 5;
export const STATUS_CANCELLED = 6;

export const STATUS_NAMES = {
  [STATUS_DRAFT]: "Draft",
  [STATUS_ACTIVE]: "Active",
  [STATUS_REJECTED]: "Rejected",
  [STATUS_APPROVED]: "Approved",
  [STATUS_EXECUTING]: "Executing",
  [STATUS_EXECUTED]: "Executed",
  [STATUS_CANCELLED]: "Cancelled",
};

export const PERIOD_ONE_TIME = 0;
export const PERIOD_DAY = 1;
export const PERIOD_WEEK = 2;
export const PERIOD_MONTH = 3;

export const PERIOD_NAMES = {
  [PERIOD_ONE_TIME]: "OneTime",
  [PERIOD_DAY]: "Day",
  [PERIOD_WEEK]: "Week",
  [PERIOD_MONTH]: "Month",
};

export const PERIOD_SECONDS = {
  [PERIOD_ONE_TIME]: null,
  [PERIOD_DAY]: 24 * 60 * 60,
  [PERIOD_WEEK]: 7 * 24 * 60 * 60,
  [PERIOD_MONTH]: 30 * 24 * 60 * 60,
};

export const ACTION_ADD_MEMBER = 0;
export const ACTION_REMOVE_MEMBER = 1;
export const ACTION_CHANGE_THRESHOLD = 2;
export const ACTION_SET_TIME_LOCK = 3;
export const ACTION_SET_RENT_COLLECTOR = 4;
export const ACTION_ADD_SPENDING_LIMIT = 5;
export const ACTION_REMOVE_SPENDING_LIMIT = 6;

export const TAG_MULTISIG_CREATE = 0;
export const TAG_PROPOSAL_CREATE = 1;
export const TAG_PROPOSAL_ACTIVATE = 2;
export const TAG_PROPOSAL_APPROVE = 3;
export const TAG_PROPOSAL_REJECT = 4;
export const TAG_PROPOSAL_CANCEL = 5;
export const TAG_VAULT_TX_CREATE = 6;
export const TAG_VAULT_TX_EXECUTE = 7;
export const TAG_CONFIG_TX_CREATE = 8;
export const TAG_CONFIG_TX_EXECUTE = 9;
export const TAG_SPENDING_LIMIT_ADD = 10;
export const TAG_SPENDING_LIMIT_REMOVE = 11;
export const TAG_SPENDING_LIMIT_USE = 12;
export const TAG_TX_BUFFER_CREATE = 13;
export const TAG_TX_BUFFER_EXTEND = 14;
export const TAG_TX_BUFFER_CLOSE = 15;
export const TAG_VAULT_TX_CREATE_FROM_BUFFER = 16;
export const TAG_BATCH_CREATE = 17;
export const TAG_BATCH_ADD_TX = 18;
export const TAG_BATCH_EXECUTE_TX = 19;
export const TAG_PROPOSAL_CLOSE = 20;
export const TAG_VAULT_TX_ACCOUNTS_CLOSE = 21;
export const TAG_BATCH_ACCOUNTS_CLOSE = 22;

export const MULTISIG_HEADER_SIZE = 136;
export const MEMBER_SIZE = 33;
export const MULTISIG_SIZE = MULTISIG_HEADER_SIZE + MAX_MEMBERS * MEMBER_SIZE; // 664

export const PROPOSAL_APPROVED_OFFSET = 61;
export const PROPOSAL_REJECTED_OFFSET = PROPOSAL_APPROVED_OFFSET + MAX_MEMBERS * 32; // 573
export const PROPOSAL_CANCELLED_OFFSET = PROPOSAL_REJECTED_OFFSET + MAX_MEMBERS * 32; // 1085
export const PROPOSAL_SIZE = PROPOSAL_CANCELLED_OFFSET + MAX_MEMBERS * 32; // 1597

export const VAULT_TX_HEADER_SIZE = 84;
export const CONFIG_TX_HEADER_SIZE = 82;

export const SPENDING_LIMIT_HEADER_SIZE = 133;
export const SPENDING_LIMIT_MEMBERS_OFFSET = SPENDING_LIMIT_HEADER_SIZE; // 133
export const SPENDING_LIMIT_DESTINATIONS_OFFSET =
  SPENDING_LIMIT_MEMBERS_OFFSET + MAX_SPENDING_LIMIT_MEMBERS * 32; // 389
export const SPENDING_LIMIT_SIZE =
  SPENDING_LIMIT_DESTINATIONS_OFFSET + MAX_SPENDING_LIMIT_DESTINATIONS * 32; // 517

export const TX_BUFFER_HEADER_SIZE = 111; // 8+32+32+1+1+32+2+2+1
export const BATCH_SIZE = 104; // 8+32+32+8+1+1+4+4+1+13
export const BATCH_TX_HEADER_SIZE = 53; // 8+32+8+4+1

export const MAX_PQ_SINGLE_SIGNER_WIRE_BYTES = 4928;
export const UPSTREAM_SQUADS_V4_MULTI_SIGNER_RANGE = Object.freeze({
  minBytes: 12133,
  maxBytes: 15861,
});

const DEFAULT_PUBKEY = new PublicKey(Buffer.alloc(32, 0));

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function u64Le(val, field = "u64") {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(parseU64(val, field), 0);
  return buf;
}

function u32Le(val, field = "u32") {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(u32Val(val, field), 0);
  return buf;
}

function toHash32(value, field = "finalBufferHash") {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const b = Buffer.from(value);
    if (b.length !== 32) throw httpError(400, `${field} must be 32 bytes`);
    return b;
  }
  if (typeof value === "string") {
    const s = value.trim();
    const b = /^[0-9a-fA-F]{64}$/.test(s) ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
    if (b.length !== 32) throw httpError(400, `${field} must be 32 bytes (hex or base64)`);
    return b;
  }
  throw httpError(400, `${field} must be 32 bytes`);
}

function toRawBytes(value, field = "chunk") {
  if (value === undefined || value === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "base64");
  throw httpError(400, `${field} must be bytes or base64 string`);
}

function u8Val(val, field, max = 255) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw httpError(400, `${field} must be an integer in 0..=${max}`);
  }
  return n;
}

function u16Val(val, field) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw httpError(400, `${field} must be an integer in 0..=65535`);
  }
  return n;
}

function u32Val(val, field, max = 0xffffffff) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw httpError(400, `${field} must be an integer in 0..=${max}`);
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

function toSeed32(seed) {
  if (seed instanceof PublicKey) return seed.toBuffer();
  if (seed instanceof Uint8Array || Buffer.isBuffer(seed)) {
    const b = Buffer.from(seed);
    if (b.length !== 32) throw httpError(400, "seed must be 32 bytes");
    return b;
  }
  return toPublicKey(seed, "seed").toBuffer();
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

/* ------------------------------------------------------------------ */
/* PDA Derivation                                                      */
/* ------------------------------------------------------------------ */

export function deriveMultisigPda(programId, creator, salt) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_MULTISIG, creatorKey.toBuffer(), u64Le(salt, "salt")],
    pid,
  );
}

export function deriveVaultPda(programId, multisig, vaultIndex = 0) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  const idx = u8Val(vaultIndex, "vaultIndex");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_VAULT, msKey.toBuffer(), Buffer.from([idx])],
    pid,
  );
}

export function deriveProposalPda(programId, multisig, txIndex) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_PROPOSAL, msKey.toBuffer(), u64Le(txIndex, "txIndex")],
    pid,
  );
}

export function deriveTransactionPda(programId, multisig, txIndex) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_TRANSACTION, msKey.toBuffer(), u64Le(txIndex, "txIndex")],
    pid,
  );
}

export function deriveSpendingLimitPda(programId, multisig, seed) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_SPENDING_LIMIT, msKey.toBuffer(), toSeed32(seed)],
    pid,
  );
}

export function deriveTransactionBufferPda(programId, multisig, creator, bufferIndex) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  const creatorKey = toPublicKey(creator, "creator");
  const idx = u8Val(bufferIndex, "bufferIndex");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_TX_BUFFER, msKey.toBuffer(), creatorKey.toBuffer(), Buffer.from([idx])],
    pid,
  );
}

export function deriveBatchPda(programId, multisig, txIndex) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_BATCH, msKey.toBuffer(), u64Le(txIndex, "txIndex")],
    pid,
  );
}

export function deriveBatchTransactionPda(programId, multisig, batchIndex, txIdx) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  return PublicKey.findProgramAddressSync(
    [
      SEED_PREFIX,
      SEED_BATCH_TX,
      msKey.toBuffer(),
      u64Le(batchIndex, "batchIndex"),
      u32Le(txIdx, "txIdx"),
    ],
    pid,
  );
}

/* ------------------------------------------------------------------ */
/* Shared sub-codecs (stored instructions, config actions, SL params)  */
/* ------------------------------------------------------------------ */

export function encodeStoredInstructions(instructions) {
  if (
    !Array.isArray(instructions) ||
    instructions.length === 0 ||
    instructions.length > MAX_VAULT_TX_IXS
  ) {
    throw httpError(400, `instructions length must be 1..=${MAX_VAULT_TX_IXS}`);
  }
  const parts = [Buffer.from([instructions.length])];
  for (const ix of instructions) {
    const progKey = toPublicKey(ix.programId, "instruction.programId");
    const accounts = ix.accounts ?? ix.keys ?? [];
    if (
      !Array.isArray(accounts) ||
      accounts.length > MAX_VAULT_TX_ACCOUNTS_PER_IX
    ) {
      throw httpError(
        400,
        `instruction accounts length must be 0..=${MAX_VAULT_TX_ACCOUNTS_PER_IX}`,
      );
    }
    const rawData =
      typeof ix.data === "string"
        ? Buffer.from(ix.data, "base64")
        : Buffer.from(ix.data ?? []);
    if (rawData.length > MAX_VAULT_TX_DATA_LEN) {
      throw httpError(400, `instruction data exceeds ${MAX_VAULT_TX_DATA_LEN} bytes`);
    }
    parts.push(progKey.toBuffer(), Buffer.from([accounts.length]));
    for (const acc of accounts) {
      const pk = toPublicKey(acc.pubkey, "account.pubkey");
      parts.push(
        pk.toBuffer(),
        Buffer.from([acc.isSigner ? 1 : 0, acc.isWritable ? 1 : 0]),
      );
    }
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16LE(rawData.length, 0);
    parts.push(lenBuf, rawData);
  }
  return Buffer.concat(parts);
}

export function decodeStoredInstructions(buf, startOffset = 0) {
  let off = startOffset;
  if (off >= buf.length) throw new Error("truncated stored instructions");
  const numIxs = buf[off++];
  if (numIxs === 0 || numIxs > MAX_VAULT_TX_IXS) {
    throw new Error(`invalid instruction count: ${numIxs}`);
  }
  const instructions = [];
  for (let i = 0; i < numIxs; i++) {
    if (off + 33 > buf.length) throw new Error("truncated stored instruction header");
    const programId = new PublicKey(buf.subarray(off, off + 32)).toBase58();
    off += 32;
    const numAccounts = buf[off++];
    if (numAccounts > MAX_VAULT_TX_ACCOUNTS_PER_IX) {
      throw new Error(`invalid account count: ${numAccounts}`);
    }
    const accounts = [];
    for (let j = 0; j < numAccounts; j++) {
      if (off + 34 > buf.length) throw new Error("truncated stored account meta");
      const pubkey = new PublicKey(buf.subarray(off, off + 32)).toBase58();
      const isSigner = buf[off + 32];
      const isWritable = buf[off + 33];
      if (isSigner > 1 || isWritable > 1) throw new Error("invalid account meta flags");
      off += 34;
      accounts.push({
        pubkey,
        isSigner: isSigner === 1,
        isWritable: isWritable === 1,
      });
    }
    if (off + 2 > buf.length) throw new Error("truncated stored instruction data length");
    const dataLen = buf.readUInt16LE(off);
    off += 2;
    if (dataLen > MAX_VAULT_TX_DATA_LEN || off + dataLen > buf.length) {
      throw new Error("truncated stored instruction data");
    }
    const data = Buffer.from(buf.subarray(off, off + dataLen));
    off += dataLen;
    instructions.push({ programId, accounts, data });
  }
  return { instructions, bytesRead: off - startOffset };
}

export function encodeSpendingLimitParams(params) {
  const seed = toSeed32(params.seed);
  const vaultIndex = u8Val(params.vaultIndex ?? 0, "vaultIndex");
  const mint = params.mint
    ? toPublicKey(params.mint, "mint").toBuffer()
    : DEFAULT_PUBKEY.toBuffer();
  const amount = parseU64(params.amount, "amount", { allowZero: false });
  const period = u8Val(params.period ?? PERIOD_ONE_TIME, "period", PERIOD_MONTH);
  const members = params.members || [];
  if (!Array.isArray(members) || members.length === 0 || members.length > MAX_SPENDING_LIMIT_MEMBERS) {
    throw httpError(400, `members length must be 1..=${MAX_SPENDING_LIMIT_MEMBERS}`);
  }
  const destinations = params.destinations || [];
  if (!Array.isArray(destinations) || destinations.length > MAX_SPENDING_LIMIT_DESTINATIONS) {
    throw httpError(400, `destinations length must be 0..=${MAX_SPENDING_LIMIT_DESTINATIONS}`);
  }
  const amtBuf = Buffer.alloc(8);
  amtBuf.writeBigUInt64LE(amount, 0);
  const parts = [
    seed,
    Buffer.from([vaultIndex]),
    mint,
    amtBuf,
    Buffer.from([period, members.length]),
    ...members.map((m) => toPublicKey(m, "member").toBuffer()),
    Buffer.from([destinations.length]),
    ...destinations.map((d) => toPublicKey(d, "destination").toBuffer()),
  ];
  return Buffer.concat(parts);
}

export function decodeSpendingLimitParams(buf, startOffset = 0) {
  let off = startOffset;
  if (off + 75 > buf.length) throw new Error("truncated spending limit params");
  const seed = new PublicKey(buf.subarray(off, off + 32)).toBase58();
  off += 32;
  const vaultIndex = buf[off++];
  const mint = new PublicKey(buf.subarray(off, off + 32)).toBase58();
  off += 32;
  const amount = buf.readBigUInt64LE(off);
  off += 8;
  const period = buf[off++];
  const membersLen = buf[off++];
  if (membersLen === 0 || membersLen > MAX_SPENDING_LIMIT_MEMBERS) {
    throw new Error(`invalid spending limit members length: ${membersLen}`);
  }
  if (off + membersLen * 32 + 1 > buf.length) {
    throw new Error("truncated spending limit members");
  }
  const members = [];
  for (let i = 0; i < membersLen; i++) {
    members.push(new PublicKey(buf.subarray(off, off + 32)).toBase58());
    off += 32;
  }
  const destLen = buf[off++];
  if (destLen > MAX_SPENDING_LIMIT_DESTINATIONS) {
    throw new Error(`invalid spending limit destinations length: ${destLen}`);
  }
  if (off + destLen * 32 > buf.length) {
    throw new Error("truncated spending limit destinations");
  }
  const destinations = [];
  for (let i = 0; i < destLen; i++) {
    destinations.push(new PublicKey(buf.subarray(off, off + 32)).toBase58());
    off += 32;
  }
  return {
    params: {
      seed,
      vaultIndex,
      mint,
      amount,
      period,
      periodName: PERIOD_NAMES[period] ?? "Unknown",
      members,
      destinations,
    },
    bytesRead: off - startOffset,
  };
}

export function encodeConfigActions(actions) {
  if (!Array.isArray(actions) || actions.length === 0 || actions.length > MAX_CONFIG_ACTIONS) {
    throw httpError(400, `actions length must be 1..=${MAX_CONFIG_ACTIONS}`);
  }
  const parts = [Buffer.from([actions.length])];
  for (const action of actions) {
    const kind = u8Val(action.kind, "action.kind", ACTION_REMOVE_SPENDING_LIMIT);
    switch (kind) {
      case ACTION_ADD_MEMBER:
        parts.push(
          Buffer.from([ACTION_ADD_MEMBER]),
          toPublicKey(action.key, "action.key").toBuffer(),
          Buffer.from([u8Val(action.permissions ?? PERM_ALL, "action.permissions", PERM_ALL)]),
        );
        break;
      case ACTION_REMOVE_MEMBER:
        parts.push(
          Buffer.from([ACTION_REMOVE_MEMBER]),
          toPublicKey(action.key, "action.key").toBuffer(),
        );
        break;
      case ACTION_CHANGE_THRESHOLD: {
        const b = Buffer.alloc(3);
        b[0] = ACTION_CHANGE_THRESHOLD;
        b.writeUInt16LE(u16Val(action.newThreshold, "action.newThreshold"), 1);
        parts.push(b);
        break;
      }
      case ACTION_SET_TIME_LOCK: {
        const b = Buffer.alloc(5);
        b[0] = ACTION_SET_TIME_LOCK;
        b.writeUInt32LE(u32Val(action.newTimeLock, "action.newTimeLock", MAX_TIME_LOCK), 1);
        parts.push(b);
        break;
      }
      case ACTION_SET_RENT_COLLECTOR: {
        const rc = action.newRentCollector
          ? toPublicKey(action.newRentCollector, "action.newRentCollector")
          : DEFAULT_PUBKEY;
        parts.push(Buffer.from([ACTION_SET_RENT_COLLECTOR]), rc.toBuffer());
        break;
      }
      case ACTION_ADD_SPENDING_LIMIT:
        parts.push(
          Buffer.from([ACTION_ADD_SPENDING_LIMIT]),
          encodeSpendingLimitParams(action),
        );
        break;
      case ACTION_REMOVE_SPENDING_LIMIT:
        parts.push(
          Buffer.from([ACTION_REMOVE_SPENDING_LIMIT]),
          toPublicKey(action.spendingLimit, "action.spendingLimit").toBuffer(),
        );
        break;
      default:
        throw httpError(400, `unknown config action kind: ${kind}`);
    }
  }
  return Buffer.concat(parts);
}

export function decodeConfigActions(buf, startOffset = 0) {
  let off = startOffset;
  if (off >= buf.length) throw new Error("truncated config actions");
  const numActions = buf[off++];
  if (numActions === 0 || numActions > MAX_CONFIG_ACTIONS) {
    throw new Error(`invalid config action count: ${numActions}`);
  }
  const actions = [];
  for (let i = 0; i < numActions; i++) {
    if (off >= buf.length) throw new Error("truncated config action kind");
    const kind = buf[off++];
    switch (kind) {
      case ACTION_ADD_MEMBER:
        if (off + 33 > buf.length) throw new Error("truncated AddMember");
        actions.push({
          kind,
          type: "AddMember",
          key: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
          permissions: buf[off + 32],
        });
        off += 33;
        break;
      case ACTION_REMOVE_MEMBER:
        if (off + 32 > buf.length) throw new Error("truncated RemoveMember");
        actions.push({
          kind,
          type: "RemoveMember",
          key: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
        });
        off += 32;
        break;
      case ACTION_CHANGE_THRESHOLD:
        if (off + 2 > buf.length) throw new Error("truncated ChangeThreshold");
        actions.push({
          kind,
          type: "ChangeThreshold",
          newThreshold: buf.readUInt16LE(off),
        });
        off += 2;
        break;
      case ACTION_SET_TIME_LOCK:
        if (off + 4 > buf.length) throw new Error("truncated SetTimeLock");
        actions.push({
          kind,
          type: "SetTimeLock",
          newTimeLock: buf.readUInt32LE(off),
        });
        off += 4;
        break;
      case ACTION_SET_RENT_COLLECTOR:
        if (off + 32 > buf.length) throw new Error("truncated SetRentCollector");
        actions.push({
          kind,
          type: "SetRentCollector",
          newRentCollector: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
        });
        off += 32;
        break;
      case ACTION_ADD_SPENDING_LIMIT: {
        const { params, bytesRead } = decodeSpendingLimitParams(buf, off);
        actions.push({ kind, type: "AddSpendingLimit", ...params });
        off += bytesRead;
        break;
      }
      case ACTION_REMOVE_SPENDING_LIMIT:
        if (off + 32 > buf.length) throw new Error("truncated RemoveSpendingLimit");
        actions.push({
          kind,
          type: "RemoveSpendingLimit",
          spendingLimit: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
        });
        off += 32;
        break;
      default:
        throw new Error(`unknown config action kind: ${kind}`);
    }
  }
  return { actions, bytesRead: off - startOffset };
}

/* ------------------------------------------------------------------ */
/* Account Decoders                                                    */
/* ------------------------------------------------------------------ */

export function decodeMultisig(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < MULTISIG_SIZE) {
    throw new Error(`Multisig account must be >= ${MULTISIG_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_MULTISIG)) {
    throw new Error("invalid Multisig discriminator");
  }
  const membersLen = buf[135];
  if (membersLen > MAX_MEMBERS) {
    throw new Error(`invalid members length: ${membersLen}`);
  }
  const members = [];
  let off = MULTISIG_HEADER_SIZE;
  for (let i = 0; i < membersLen; i++) {
    members.push({
      key: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
      permissions: buf[off + 32],
    });
    off += MEMBER_SIZE;
  }
  return {
    creator: new PublicKey(buf.subarray(8, 40)).toBase58(),
    salt: buf.readBigUInt64LE(40),
    configAuthority: new PublicKey(buf.subarray(48, 80)).toBase58(),
    threshold: buf.readUInt16LE(80),
    timeLock: buf.readUInt32LE(82),
    transactionIndex: buf.readBigUInt64LE(86),
    staleTransactionIndex: buf.readBigUInt64LE(94),
    rentCollector: new PublicKey(buf.subarray(102, 134)).toBase58(),
    bump: buf[134],
    members,
  };
}

export function decodeProposal(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < PROPOSAL_SIZE) {
    throw new Error(`Proposal account must be >= ${PROPOSAL_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_PROPOSAL)) {
    throw new Error("invalid Proposal discriminator");
  }
  const status = buf[48];
  if (status > STATUS_CANCELLED) {
    throw new Error(`invalid Proposal status: ${status}`);
  }
  const appLen = buf[58];
  const rejLen = buf[59];
  const canLen = buf[60];
  if (appLen > MAX_MEMBERS || rejLen > MAX_MEMBERS || canLen > MAX_MEMBERS) {
    throw new Error("invalid Proposal vote array lengths");
  }
  const readKeys = (base, len) => {
    const out = [];
    for (let i = 0; i < len; i++) {
      const off = base + i * 32;
      out.push(new PublicKey(buf.subarray(off, off + 32)).toBase58());
    }
    return out;
  };
  return {
    multisig: new PublicKey(buf.subarray(8, 40)).toBase58(),
    transactionIndex: buf.readBigUInt64LE(40),
    status,
    statusName: STATUS_NAMES[status] ?? "Unknown",
    statusTimestamp: buf.readBigInt64LE(49),
    bump: buf[57],
    approved: readKeys(PROPOSAL_APPROVED_OFFSET, appLen),
    rejected: readKeys(PROPOSAL_REJECTED_OFFSET, rejLen),
    cancelled: readKeys(PROPOSAL_CANCELLED_OFFSET, canLen),
  };
}

export function decodeVaultTransaction(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < VAULT_TX_HEADER_SIZE) {
    throw new Error(`VaultTransaction account must be >= ${VAULT_TX_HEADER_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_VAULT_TX)) {
    throw new Error("invalid VaultTransaction discriminator");
  }
  const { instructions } = decodeStoredInstructions(buf, VAULT_TX_HEADER_SIZE - 1);
  return {
    multisig: new PublicKey(buf.subarray(8, 40)).toBase58(),
    creator: new PublicKey(buf.subarray(40, 72)).toBase58(),
    index: buf.readBigUInt64LE(72),
    vaultIndex: buf[80],
    vaultBump: buf[81],
    bump: buf[82],
    instructions,
  };
}

export function decodeConfigTransaction(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < CONFIG_TX_HEADER_SIZE) {
    throw new Error(`ConfigTransaction account must be >= ${CONFIG_TX_HEADER_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_CONFIG_TX)) {
    throw new Error("invalid ConfigTransaction discriminator");
  }
  const { actions } = decodeConfigActions(buf, CONFIG_TX_HEADER_SIZE - 1);
  return {
    multisig: new PublicKey(buf.subarray(8, 40)).toBase58(),
    creator: new PublicKey(buf.subarray(40, 72)).toBase58(),
    index: buf.readBigUInt64LE(72),
    bump: buf[80],
    actions,
  };
}

export function decodeSpendingLimit(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < SPENDING_LIMIT_SIZE) {
    throw new Error(`SpendingLimit account must be >= ${SPENDING_LIMIT_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_SPENDING_LIMIT)) {
    throw new Error("invalid SpendingLimit discriminator");
  }
  const membersLen = buf[131];
  const destLen = buf[132];
  if (membersLen > MAX_SPENDING_LIMIT_MEMBERS || destLen > MAX_SPENDING_LIMIT_DESTINATIONS) {
    throw new Error("invalid SpendingLimit array lengths");
  }
  const members = [];
  for (let i = 0; i < membersLen; i++) {
    const off = SPENDING_LIMIT_MEMBERS_OFFSET + i * 32;
    members.push(new PublicKey(buf.subarray(off, off + 32)).toBase58());
  }
  const destinations = [];
  for (let i = 0; i < destLen; i++) {
    const off = SPENDING_LIMIT_DESTINATIONS_OFFSET + i * 32;
    destinations.push(new PublicKey(buf.subarray(off, off + 32)).toBase58());
  }
  const period = buf[113];
  return {
    multisig: new PublicKey(buf.subarray(8, 40)).toBase58(),
    seed: new PublicKey(buf.subarray(40, 72)).toBase58(),
    vaultIndex: buf[72],
    mint: new PublicKey(buf.subarray(73, 105)).toBase58(),
    amount: buf.readBigUInt64LE(105),
    period,
    periodName: PERIOD_NAMES[period] ?? "Unknown",
    remainingAmount: buf.readBigUInt64LE(114),
    lastReset: buf.readBigInt64LE(122),
    bump: buf[130],
    members,
    destinations,
  };
}

export function decodeTransactionBuffer(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < TX_BUFFER_HEADER_SIZE) {
    throw new Error(`TransactionBuffer account must be >= ${TX_BUFFER_HEADER_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_TX_BUFFER)) {
    throw new Error("invalid TransactionBuffer discriminator");
  }
  const finalBufferSize = buf.readUInt16LE(106);
  const writtenLen = buf.readUInt16LE(108);
  if (finalBufferSize === 0 || finalBufferSize > MAX_TX_BUFFER_SIZE) {
    throw new Error(`invalid TransactionBuffer finalBufferSize: ${finalBufferSize}`);
  }
  if (writtenLen > finalBufferSize || buf.length < TX_BUFFER_HEADER_SIZE + finalBufferSize) {
    throw new Error("invalid TransactionBuffer length");
  }
  const finalBufferHash = Buffer.from(buf.subarray(74, 106));
  return {
    multisig: new PublicKey(buf.subarray(8, 40)).toBase58(),
    creator: new PublicKey(buf.subarray(40, 72)).toBase58(),
    bufferIndex: buf[72],
    vaultIndex: buf[73],
    finalBufferHash,
    finalBufferHashHex: finalBufferHash.toString("hex"),
    finalBufferSize,
    writtenLen,
    bump: buf[110],
    complete: writtenLen === finalBufferSize,
    data: Buffer.from(buf.subarray(TX_BUFFER_HEADER_SIZE, TX_BUFFER_HEADER_SIZE + writtenLen)),
  };
}

export function decodeBatch(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < BATCH_SIZE) {
    throw new Error(`Batch account must be >= ${BATCH_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_BATCH)) {
    throw new Error("invalid Batch discriminator");
  }
  const size = buf.readUInt32LE(82);
  const executedTransactionIndex = buf.readUInt32LE(86);
  if (executedTransactionIndex > size) {
    throw new Error("invalid Batch executedTransactionIndex > size");
  }
  return {
    multisig: new PublicKey(buf.subarray(8, 40)).toBase58(),
    creator: new PublicKey(buf.subarray(40, 72)).toBase58(),
    index: buf.readBigUInt64LE(72),
    vaultIndex: buf[80],
    vaultBump: buf[81],
    size,
    executedTransactionIndex,
    bump: buf[90],
  };
}

export function decodeBatchTransaction(rawData) {
  const buf = toAccountBuffer(rawData);
  if (!buf || buf.length < BATCH_TX_HEADER_SIZE) {
    throw new Error(`BatchTransaction account must be >= ${BATCH_TX_HEADER_SIZE} bytes`);
  }
  if (!buf.subarray(0, 8).equals(DISC_BATCH_TX)) {
    throw new Error("invalid BatchTransaction discriminator");
  }
  const { instructions } = decodeStoredInstructions(buf, BATCH_TX_HEADER_SIZE);
  return {
    multisig: new PublicKey(buf.subarray(8, 40)).toBase58(),
    batchIndex: buf.readBigUInt64LE(40),
    transactionIndex: buf.readUInt32LE(48),
    bump: buf[52],
    instructions,
  };
}

/* ------------------------------------------------------------------ */
/* Instruction Builders (Tags 0..=12)                                  */
/* ------------------------------------------------------------------ */

export function buildMultisigCreateIx({
  programId,
  creator,
  salt,
  configAuthority = DEFAULT_PUBKEY,
  threshold,
  timeLock = 0,
  rentCollector = DEFAULT_PUBKEY,
  members,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  if (!Array.isArray(members) || members.length === 0 || members.length > MAX_MEMBERS) {
    throw httpError(400, `members length must be 1..=${MAX_MEMBERS}`);
  }
  const [multisigPda] = deriveMultisigPda(pid, creatorKey, salt);
  const thrBuf = Buffer.alloc(2);
  thrBuf.writeUInt16LE(u16Val(threshold, "threshold"), 0);
  const tlBuf = Buffer.alloc(4);
  tlBuf.writeUInt32LE(u32Val(timeLock, "timeLock", MAX_TIME_LOCK), 0);

  const memberParts = members.map((m) => {
    const key = toPublicKey(m.key, "member.key");
    const perms = u8Val(m.permissions ?? PERM_ALL, "member.permissions", PERM_ALL);
    return Buffer.concat([key.toBuffer(), Buffer.from([perms])]);
  });
  const data = Buffer.concat([
    Buffer.from([TAG_MULTISIG_CREATE]),
    u64Le(salt, "salt"),
    toPublicKey(configAuthority, "configAuthority").toBuffer(),
    thrBuf,
    tlBuf,
    toPublicKey(rentCollector, "rentCollector").toBuffer(),
    Buffer.from([members.length]),
    ...memberParts,
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: multisigPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildProposalCreateIx({
  programId,
  creator,
  multisig,
  txIndex,
  draft = false,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const [proposalPda] = deriveProposalPda(pid, msKey, txIndex);
  const data = Buffer.concat([
    Buffer.from([TAG_PROPOSAL_CREATE]),
    u64Le(txIndex, "txIndex"),
    Buffer.from([draft ? 1 : 0]),
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

function buildProposalActionIx(tag, { programId, member, multisig, txIndex }) {
  const pid = toPublicKey(programId, "programId");
  const memberKey = toPublicKey(member, "member");
  const msKey = toPublicKey(multisig, "multisig");
  const [proposalPda] = deriveProposalPda(pid, msKey, txIndex);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: memberKey, isSigner: true, isWritable: false },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([tag]),
  });
}

export function buildProposalActivateIx(params) {
  return buildProposalActionIx(TAG_PROPOSAL_ACTIVATE, params);
}

export function buildProposalApproveIx(params) {
  return buildProposalActionIx(TAG_PROPOSAL_APPROVE, params);
}

export function buildProposalRejectIx(params) {
  return buildProposalActionIx(TAG_PROPOSAL_REJECT, params);
}

export function buildProposalCancelIx(params) {
  return buildProposalActionIx(TAG_PROPOSAL_CANCEL, params);
}

export function buildVaultTransactionCreateIx({
  programId,
  creator,
  multisig,
  txIndex,
  vaultIndex = 0,
  instructions,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const [txPda] = deriveTransactionPda(pid, msKey, txIndex);
  const data = Buffer.concat([
    Buffer.from([TAG_VAULT_TX_CREATE, u8Val(vaultIndex, "vaultIndex")]),
    encodeStoredInstructions(instructions),
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: true },
      { pubkey: txPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildVaultTransactionExecuteIx({
  programId,
  member,
  multisig,
  txIndex,
  remainingAccounts = [],
}) {
  const pid = toPublicKey(programId, "programId");
  const memberKey = toPublicKey(member, "member");
  const msKey = toPublicKey(multisig, "multisig");
  const [proposalPda] = deriveProposalPda(pid, msKey, txIndex);
  const [txPda] = deriveTransactionPda(pid, msKey, txIndex);
  const extras = remainingAccounts.map((a) => ({
    pubkey: toPublicKey(a.pubkey, "remainingAccount.pubkey"),
    isSigner: !!a.isSigner,
    isWritable: !!a.isWritable,
  }));
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: memberKey, isSigner: true, isWritable: false },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: txPda, isSigner: false, isWritable: false },
      ...extras,
    ],
    data: Buffer.from([TAG_VAULT_TX_EXECUTE]),
  });
}

export function buildConfigTransactionCreateIx({
  programId,
  creator,
  multisig,
  txIndex,
  actions,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const [txPda] = deriveTransactionPda(pid, msKey, txIndex);
  const data = Buffer.concat([
    Buffer.from([TAG_CONFIG_TX_CREATE]),
    encodeConfigActions(actions),
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: true },
      { pubkey: txPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildConfigTransactionExecuteIx({
  programId,
  member,
  multisig,
  txIndex,
  remainingAccounts = [],
}) {
  const pid = toPublicKey(programId, "programId");
  const memberKey = toPublicKey(member, "member");
  const msKey = toPublicKey(multisig, "multisig");
  const [proposalPda] = deriveProposalPda(pid, msKey, txIndex);
  const [txPda] = deriveTransactionPda(pid, msKey, txIndex);
  const extras = remainingAccounts.map((a) => ({
    pubkey: toPublicKey(a.pubkey, "remainingAccount.pubkey"),
    isSigner: !!a.isSigner,
    isWritable: !!a.isWritable,
  }));
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: memberKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: true },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: txPda, isSigner: false, isWritable: false },
      ...extras,
    ],
    data: Buffer.from([TAG_CONFIG_TX_EXECUTE]),
  });
}

export function buildSpendingLimitAddIx({
  programId,
  multisig,
  authority,
  payer,
  seed,
  vaultIndex = 0,
  mint = DEFAULT_PUBKEY,
  amount,
  period = PERIOD_DAY,
  members,
  destinations = [],
}) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  const authKey = toPublicKey(authority, "authority");
  const payerKey = toPublicKey(payer, "payer");
  const [slPda] = deriveSpendingLimitPda(pid, msKey, seed);
  const data = Buffer.concat([
    Buffer.from([TAG_SPENDING_LIMIT_ADD]),
    encodeSpendingLimitParams({
      seed,
      vaultIndex,
      mint,
      amount,
      period,
      members,
      destinations,
    }),
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: authKey, isSigner: true, isWritable: false },
      { pubkey: slPda, isSigner: false, isWritable: true },
      { pubkey: payerKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildSpendingLimitRemoveIx({
  programId,
  multisig,
  authority,
  spendingLimit,
  rentRecipient,
}) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  const authKey = toPublicKey(authority, "authority");
  const slKey = toPublicKey(spendingLimit, "spendingLimit");
  const recipientKey = toPublicKey(rentRecipient, "rentRecipient");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: authKey, isSigner: true, isWritable: false },
      { pubkey: slKey, isSigner: false, isWritable: true },
      { pubkey: recipientKey, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([TAG_SPENDING_LIMIT_REMOVE]),
  });
}

export function buildSpendingLimitUseIx({
  programId,
  member,
  multisig,
  spendingLimit,
  vaultIndex = 0,
  destination,
  amount,
  decimals = 9,
  mint = DEFAULT_PUBKEY,
  vaultTokenAccount = null,
  destinationTokenAccount = null,
  tokenProgram = TOKEN_PROGRAM_ID,
}) {
  const pid = toPublicKey(programId, "programId");
  const memberKey = toPublicKey(member, "member");
  const msKey = toPublicKey(multisig, "multisig");
  const slKey = toPublicKey(spendingLimit, "spendingLimit");
  const destKey = toPublicKey(destination, "destination");
  const mintKey = mint ? toPublicKey(mint, "mint") : DEFAULT_PUBKEY;
  const [vaultPda] = deriveVaultPda(pid, msKey, vaultIndex);

  const data = Buffer.alloc(10);
  data[0] = TAG_SPENDING_LIMIT_USE;
  data.writeBigUInt64LE(parseU64(amount, "amount", { allowZero: false }), 1);
  data[9] = u8Val(decimals, "decimals");

  const keys = [
    { pubkey: memberKey, isSigner: true, isWritable: false },
    { pubkey: msKey, isSigner: false, isWritable: false },
    { pubkey: slKey, isSigner: false, isWritable: true },
    { pubkey: vaultPda, isSigner: false, isWritable: true },
    { pubkey: destKey, isSigner: false, isWritable: true },
  ];
  if (mintKey.equals(DEFAULT_PUBKEY)) {
    keys.push({ pubkey: SystemProgram.programId, isSigner: false, isWritable: false });
  } else {
    if (!vaultTokenAccount || !destinationTokenAccount) {
      throw httpError(
        400,
        "vaultTokenAccount and destinationTokenAccount are required for SPL spending limits",
      );
    }
    keys.push(
      { pubkey: mintKey, isSigner: false, isWritable: false },
      { pubkey: toPublicKey(vaultTokenAccount, "vaultTokenAccount"), isSigner: false, isWritable: true },
      { pubkey: toPublicKey(destinationTokenAccount, "destinationTokenAccount"), isSigner: false, isWritable: true },
      { pubkey: toPublicKey(tokenProgram, "tokenProgram"), isSigner: false, isWritable: false },
    );
  }
  return new TransactionInstruction({ programId: pid, keys, data });
}

/* ------------------------------------------------------------------ */
/* Instruction Builders (Tags 13..=20)                                 */
/* ------------------------------------------------------------------ */

export function buildTransactionBufferCreateIx({
  programId,
  creator,
  multisig,
  bufferIndex,
  vaultIndex = 0,
  finalBufferHash,
  finalBufferSize,
  initialChunk = Buffer.alloc(0),
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const idx = u8Val(bufferIndex, "bufferIndex");
  const vIdx = u8Val(vaultIndex, "vaultIndex");
  const hash = toHash32(finalBufferHash, "finalBufferHash");
  const totalSize = u16Val(finalBufferSize, "finalBufferSize");
  if (totalSize === 0 || totalSize > MAX_TX_BUFFER_SIZE) {
    throw httpError(400, `finalBufferSize must be in 1..=${MAX_TX_BUFFER_SIZE}`);
  }
  const chunk = toRawBytes(initialChunk, "initialChunk");
  if (chunk.length > totalSize) {
    throw httpError(400, "initialChunk exceeds finalBufferSize");
  }
  const [bufferPda] = deriveTransactionBufferPda(pid, msKey, creatorKey, idx);
  const sizeBuf = Buffer.alloc(2);
  sizeBuf.writeUInt16LE(totalSize, 0);
  const data = Buffer.concat([
    Buffer.from([TAG_TX_BUFFER_CREATE, idx, vIdx]),
    hash,
    sizeBuf,
    chunk,
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: bufferPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildTransactionBufferExtendIx({
  programId,
  creator,
  multisig,
  bufferIndex,
  chunk,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const idx = u8Val(bufferIndex, "bufferIndex");
  const rawChunk = toRawBytes(chunk, "chunk");
  if (rawChunk.length === 0) {
    throw httpError(400, "chunk must be non-empty");
  }
  const [bufferPda] = deriveTransactionBufferPda(pid, msKey, creatorKey, idx);
  const data = Buffer.concat([Buffer.from([TAG_TX_BUFFER_EXTEND, idx]), rawChunk]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: false },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: bufferPda, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function buildTransactionBufferCloseIx({
  programId,
  closer,
  creator,
  multisig,
  bufferIndex,
  rentRecipient,
}) {
  const pid = toPublicKey(programId, "programId");
  const msKey = toPublicKey(multisig, "multisig");
  const creatorKey = toPublicKey(creator ?? closer, "creator");
  const closerKey = toPublicKey(closer ?? creator, "closer");
  const recipientKey = toPublicKey(rentRecipient ?? creatorKey, "rentRecipient");
  const idx = u8Val(bufferIndex, "bufferIndex");
  const [bufferPda] = deriveTransactionBufferPda(pid, msKey, creatorKey, idx);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: closerKey, isSigner: true, isWritable: false },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: bufferPda, isSigner: false, isWritable: true },
      { pubkey: recipientKey, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([TAG_TX_BUFFER_CLOSE, idx]),
  });
}

export function buildVaultTransactionCreateFromBufferIx({
  programId,
  creator,
  multisig,
  txIndex,
  bufferIndex,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const idx = u8Val(bufferIndex, "bufferIndex");
  const [bufferPda] = deriveTransactionBufferPda(pid, msKey, creatorKey, idx);
  const [txPda] = deriveTransactionPda(pid, msKey, txIndex);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: true },
      { pubkey: bufferPda, isSigner: false, isWritable: true },
      { pubkey: txPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([TAG_VAULT_TX_CREATE_FROM_BUFFER, idx]),
  });
}

export function buildBatchCreateIx({
  programId,
  creator,
  multisig,
  txIndex,
  vaultIndex = 0,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const [batchPda] = deriveBatchPda(pid, msKey, txIndex);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: true },
      { pubkey: batchPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([TAG_BATCH_CREATE, u8Val(vaultIndex, "vaultIndex")]),
  });
}

export function buildBatchAddTransactionIx({
  programId,
  creator,
  multisig,
  batchIndex,
  txIdx,
  instructions,
}) {
  const pid = toPublicKey(programId, "programId");
  const creatorKey = toPublicKey(creator, "creator");
  const msKey = toPublicKey(multisig, "multisig");
  const slot = u32Val(txIdx, "txIdx");
  if (slot === 0) throw httpError(400, "txIdx is 1-indexed and must be >= 1");
  const [batchPda] = deriveBatchPda(pid, msKey, batchIndex);
  const [batchTxPda] = deriveBatchTransactionPda(pid, msKey, batchIndex, slot);
  const [proposalPda] = deriveProposalPda(pid, msKey, batchIndex);
  const data = Buffer.concat([
    Buffer.from([TAG_BATCH_ADD_TX]),
    u64Le(batchIndex, "batchIndex"),
    encodeStoredInstructions(instructions),
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: creatorKey, isSigner: true, isWritable: true },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: batchPda, isSigner: false, isWritable: true },
      { pubkey: batchTxPda, isSigner: false, isWritable: true },
      { pubkey: proposalPda, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildBatchExecuteTransactionIx({
  programId,
  member,
  multisig,
  batchIndex,
  txIdx,
  remainingAccounts = [],
}) {
  const pid = toPublicKey(programId, "programId");
  const memberKey = toPublicKey(member, "member");
  const msKey = toPublicKey(multisig, "multisig");
  const slot = u32Val(txIdx, "txIdx");
  if (slot === 0) throw httpError(400, "txIdx is 1-indexed and must be >= 1");
  const [proposalPda] = deriveProposalPda(pid, msKey, batchIndex);
  const [batchPda] = deriveBatchPda(pid, msKey, batchIndex);
  const [batchTxPda] = deriveBatchTransactionPda(pid, msKey, batchIndex, slot);
  const extras = remainingAccounts.map((a) => ({
    pubkey: toPublicKey(a.pubkey, "remainingAccount.pubkey"),
    isSigner: !!a.isSigner,
    isWritable: !!a.isWritable,
  }));
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: memberKey, isSigner: true, isWritable: false },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: batchPda, isSigner: false, isWritable: true },
      { pubkey: batchTxPda, isSigner: false, isWritable: false },
      ...extras,
    ],
    data: Buffer.concat([
      Buffer.from([TAG_BATCH_EXECUTE_TX]),
      u64Le(batchIndex, "batchIndex"),
    ]),
  });
}

export function buildProposalCloseIx({
  programId,
  closer,
  multisig,
  txIndex,
  rentRecipient,
}) {
  const pid = toPublicKey(programId, "programId");
  const closerKey = toPublicKey(closer, "closer");
  const msKey = toPublicKey(multisig, "multisig");
  const recipientKey = toPublicKey(rentRecipient, "rentRecipient");
  const [proposalPda] = deriveProposalPda(pid, msKey, txIndex);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: closerKey, isSigner: true, isWritable: false },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: recipientKey, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([
      Buffer.from([TAG_PROPOSAL_CLOSE]),
      u64Le(txIndex, "txIndex"),
    ]),
  });
}

export function buildVaultTransactionAccountsCloseIx({
  programId,
  closer,
  multisig,
  txIndex,
  rentRecipient,
}) {
  const pid = toPublicKey(programId, "programId");
  const closerKey = toPublicKey(closer, "closer");
  const msKey = toPublicKey(multisig, "multisig");
  const recipientKey = toPublicKey(rentRecipient, "rentRecipient");
  const [proposalPda] = deriveProposalPda(pid, msKey, txIndex);
  const [vaultTxPda] = deriveTransactionPda(pid, msKey, txIndex);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: closerKey, isSigner: true, isWritable: false },
      { pubkey: msKey, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: vaultTxPda, isSigner: false, isWritable: true },
      { pubkey: recipientKey, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([
      Buffer.from([TAG_VAULT_TX_ACCOUNTS_CLOSE]),
      u64Le(txIndex, "txIndex"),
    ]),
  });
}

export function buildBatchAccountsCloseIx({
  programId,
  closer,
  multisig,
  batchIndex,
  batchTxIdx = 0,
  rentRecipient,
}) {
  const pid = toPublicKey(programId, "programId");
  const closerKey = toPublicKey(closer, "closer");
  const msKey = toPublicKey(multisig, "multisig");
  const recipientKey = toPublicKey(rentRecipient, "rentRecipient");
  const txSlot = u32Val(batchTxIdx, "batchTxIdx");
  const [proposalPda] = deriveProposalPda(pid, msKey, batchIndex);
  const [batchPda] = deriveBatchPda(pid, msKey, batchIndex);
  const keys =
    txSlot === 0
      ? [
          { pubkey: closerKey, isSigner: true, isWritable: false },
          { pubkey: msKey, isSigner: false, isWritable: false },
          { pubkey: proposalPda, isSigner: false, isWritable: true },
          { pubkey: batchPda, isSigner: false, isWritable: true },
          { pubkey: recipientKey, isSigner: false, isWritable: true },
        ]
      : [
          { pubkey: closerKey, isSigner: true, isWritable: false },
          { pubkey: msKey, isSigner: false, isWritable: false },
          { pubkey: proposalPda, isSigner: false, isWritable: false },
          { pubkey: batchPda, isSigner: false, isWritable: false },
          {
            pubkey: deriveBatchTransactionPda(pid, msKey, batchIndex, txSlot)[0],
            isSigner: false,
            isWritable: true,
          },
          { pubkey: recipientKey, isSigner: false, isWritable: true },
        ];
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: Buffer.concat([
      Buffer.from([TAG_BATCH_ACCOUNTS_CLOSE]),
      u64Le(batchIndex, "batchIndex"),
      u32Le(txSlot, "batchTxIdx"),
    ]),
  });
}

/**
 * Splits a large serialized VaultTransaction payload (up to 4,096 B) into
 * 1-signer ML-DSA-44-safe buffer transactions: Create + Extend... + CreateFromBuffer.
 */
export function buildBufferedVaultTxInstructions({
  programId,
  creator,
  multisig,
  txIndex,
  bufferIndex,
  vaultIndex = 0,
  instructions,
  maxChunkBytes = 850,
}) {
  const payload = encodeStoredInstructions(instructions);
  if (payload.length === 0 || payload.length > MAX_TX_BUFFER_SIZE) {
    throw httpError(
      400,
      `buffered payload size ${payload.length} B must be in 1..=${MAX_TX_BUFFER_SIZE}`,
    );
  }
  const chunkLimit = Math.max(1, Math.min(Number(maxChunkBytes) || 850, 900));
  const firstChunkLimit = Math.max(1, chunkLimit - 70); // account for Create's 35B header + SystemProgram key
  const finalBufferHash = sha256(payload);
  const initialChunk = payload.subarray(0, Math.min(payload.length, firstChunkLimit));
  const createIx = buildTransactionBufferCreateIx({
    programId,
    creator,
    multisig,
    bufferIndex,
    vaultIndex,
    finalBufferHash,
    finalBufferSize: payload.length,
    initialChunk,
  });

  const extendIxs = [];
  for (let off = initialChunk.length; off < payload.length; off += chunkLimit) {
    extendIxs.push(
      buildTransactionBufferExtendIx({
        programId,
        creator,
        multisig,
        bufferIndex,
        chunk: payload.subarray(off, Math.min(payload.length, off + chunkLimit)),
      }),
    );
  }

  const finalizeIx = buildVaultTransactionCreateFromBufferIx({
    programId,
    creator,
    multisig,
    txIndex,
    bufferIndex,
  });

  const [bufferPda] = deriveTransactionBufferPda(programId, multisig, creator, bufferIndex);
  const [transactionPda] = deriveTransactionPda(programId, multisig, txIndex);
  return {
    buffer: bufferPda.toBase58(),
    transaction: transactionPda.toBase58(),
    finalBufferHash,
    finalBufferHashHex: finalBufferHash.toString("hex"),
    finalBufferSize: payload.length,
    payload,
    createIx,
    extendIxs,
    finalizeIx,
    instructions: [createIx, ...extendIxs, finalizeIx],
  };
}

/* ------------------------------------------------------------------ */
/* Instruction Decoder                                                 */
/* ------------------------------------------------------------------ */

export function decodeSquadsInstruction(rawData) {
  const buf = Buffer.from(rawData ?? []);
  if (buf.length < 1) throw new Error("empty instruction data");
  const tag = buf[0];
  switch (tag) {
    case TAG_MULTISIG_CREATE: {
      if (buf.length < 1 + 8 + 32 + 2 + 4 + 32 + 1) {
        throw new Error("truncated MultisigCreate");
      }
      let off = 1;
      const salt = buf.readBigUInt64LE(off); off += 8;
      const configAuthority = new PublicKey(buf.subarray(off, off + 32)).toBase58(); off += 32;
      const threshold = buf.readUInt16LE(off); off += 2;
      const timeLock = buf.readUInt32LE(off); off += 4;
      const rentCollector = new PublicKey(buf.subarray(off, off + 32)).toBase58(); off += 32;
      const n = buf[off++];
      if (buf.length !== off + n * 33) throw new Error("bad MultisigCreate members length");
      const members = [];
      for (let i = 0; i < n; i++) {
        members.push({
          key: new PublicKey(buf.subarray(off, off + 32)).toBase58(),
          permissions: buf[off + 32],
        });
        off += 33;
      }
      return {
        tag,
        name: "MultisigCreate",
        salt,
        configAuthority,
        threshold,
        timeLock,
        rentCollector,
        members,
      };
    }
    case TAG_PROPOSAL_CREATE: {
      if (buf.length !== 10) throw new Error("bad ProposalCreate length");
      return {
        tag,
        name: "ProposalCreate",
        txIndex: buf.readBigUInt64LE(1),
        draft: buf[9] === 1,
      };
    }
    case TAG_PROPOSAL_ACTIVATE:
      return { tag, name: "ProposalActivate" };
    case TAG_PROPOSAL_APPROVE:
      return { tag, name: "ProposalApprove" };
    case TAG_PROPOSAL_REJECT:
      return { tag, name: "ProposalReject" };
    case TAG_PROPOSAL_CANCEL:
      return { tag, name: "ProposalCancel" };
    case TAG_VAULT_TX_CREATE: {
      if (buf.length < 3) throw new Error("truncated VaultTransactionCreate");
      const vaultIndex = buf[1];
      const { instructions } = decodeStoredInstructions(buf, 2);
      return { tag, name: "VaultTransactionCreate", vaultIndex, instructions };
    }
    case TAG_VAULT_TX_EXECUTE:
      return { tag, name: "VaultTransactionExecute" };
    case TAG_CONFIG_TX_CREATE: {
      const { actions } = decodeConfigActions(buf, 1);
      return { tag, name: "ConfigTransactionCreate", actions };
    }
    case TAG_CONFIG_TX_EXECUTE:
      return { tag, name: "ConfigTransactionExecute" };
    case TAG_SPENDING_LIMIT_ADD: {
      const { params } = decodeSpendingLimitParams(buf, 1);
      return { tag, name: "SpendingLimitAdd", ...params };
    }
    case TAG_SPENDING_LIMIT_REMOVE:
      return { tag, name: "SpendingLimitRemove" };
    case TAG_SPENDING_LIMIT_USE: {
      if (buf.length !== 10) throw new Error("bad SpendingLimitUse length");
      return {
        tag,
        name: "SpendingLimitUse",
        amount: buf.readBigUInt64LE(1),
        decimals: buf[9],
      };
    }
    case TAG_TX_BUFFER_CREATE: {
      if (buf.length < 37) throw new Error("truncated TransactionBufferCreate");
      return {
        tag,
        name: "TransactionBufferCreate",
        bufferIndex: buf[1],
        vaultIndex: buf[2],
        finalBufferHash: Buffer.from(buf.subarray(3, 35)),
        finalBufferHashHex: buf.subarray(3, 35).toString("hex"),
        finalBufferSize: buf.readUInt16LE(35),
        initialChunk: Buffer.from(buf.subarray(37)),
      };
    }
    case TAG_TX_BUFFER_EXTEND: {
      if (buf.length < 2) throw new Error("truncated TransactionBufferExtend");
      return {
        tag,
        name: "TransactionBufferExtend",
        bufferIndex: buf[1],
        chunk: Buffer.from(buf.subarray(2)),
      };
    }
    case TAG_TX_BUFFER_CLOSE: {
      if (buf.length !== 2) throw new Error("bad TransactionBufferClose length");
      return {
        tag,
        name: "TransactionBufferClose",
        bufferIndex: buf[1],
      };
    }
    case TAG_VAULT_TX_CREATE_FROM_BUFFER: {
      if (buf.length !== 2) throw new Error("bad VaultTransactionCreateFromBuffer length");
      return {
        tag,
        name: "VaultTransactionCreateFromBuffer",
        bufferIndex: buf[1],
      };
    }
    case TAG_BATCH_CREATE: {
      if (buf.length !== 2) throw new Error("bad BatchCreate length");
      return {
        tag,
        name: "BatchCreate",
        vaultIndex: buf[1],
      };
    }
    case TAG_BATCH_ADD_TX: {
      if (buf.length < 10) throw new Error("truncated BatchAddTransaction");
      const batchIndex = buf.readBigUInt64LE(1);
      const { instructions } = decodeStoredInstructions(buf, 9);
      return {
        tag,
        name: "BatchAddTransaction",
        batchIndex,
        instructions,
      };
    }
    case TAG_BATCH_EXECUTE_TX: {
      if (buf.length !== 9) throw new Error("bad BatchExecuteTransaction length");
      return {
        tag,
        name: "BatchExecuteTransaction",
        batchIndex: buf.readBigUInt64LE(1),
      };
    }
    case TAG_PROPOSAL_CLOSE: {
      if (buf.length !== 9) throw new Error("bad ProposalClose length");
      return {
        tag,
        name: "ProposalClose",
        txIndex: buf.readBigUInt64LE(1),
      };
    }
    case TAG_VAULT_TX_ACCOUNTS_CLOSE: {
      if (buf.length !== 9) throw new Error("bad VaultTransactionAccountsClose length");
      return {
        tag,
        name: "VaultTransactionAccountsClose",
        txIndex: buf.readBigUInt64LE(1),
      };
    }
    case TAG_BATCH_ACCOUNTS_CLOSE: {
      if (buf.length !== 13) throw new Error("bad BatchAccountsClose length");
      return {
        tag,
        name: "BatchAccountsClose",
        batchIndex: buf.readBigUInt64LE(1),
        batchTxIdx: buf.readUInt32LE(9),
      };
    }
    default:
      throw new Error(`unknown pq-squads instruction tag: ${tag}`);
  }
}

/* ------------------------------------------------------------------ */
/* Wire-Size Benchmark Proof (1 ML-DSA-44 signer vs Squads v4)         */
/* ------------------------------------------------------------------ */

export function measureSquadsWireSizes({
  programId,
  signer,
  member2,
  member3,
  destination,
  recentBlockhash = Buffer.alloc(32, 0x11),
}) {
  const pid = toPublicKey(programId, "programId");
  const creator = signer.address;
  const salt = 1n;
  const [msPda] = deriveMultisigPda(pid, creator, salt);
  const [vaultPda] = deriveVaultPda(pid, msPda, 0);
  const slSeed = Buffer.alloc(32, 0x22);
  const [slPda] = deriveSpendingLimitPda(pid, msPda, slSeed);

  const transferData = Buffer.alloc(12);
  transferData.writeUInt32LE(2, 0);
  transferData.writeBigUInt64LE(1_000_000_000n, 4);

  const cases = {
    multisigCreate: buildMultisigCreateIx({
      programId: pid,
      creator,
      salt,
      threshold: 2,
      timeLock: 60,
      members: [
        { key: creator, permissions: PERM_ALL },
        { key: member2, permissions: PERM_ALL },
        { key: member3, permissions: PERM_ALL },
      ],
    }),
    vaultTxCreate: buildVaultTransactionCreateIx({
      programId: pid,
      creator,
      multisig: msPda,
      txIndex: 1n,
      vaultIndex: 0,
      instructions: [
        {
          programId: SystemProgram.programId,
          accounts: [
            { pubkey: vaultPda, isSigner: true, isWritable: true },
            { pubkey: destination, isSigner: false, isWritable: true },
          ],
          data: transferData,
        },
      ],
    }),
    proposalCreate: buildProposalCreateIx({
      programId: pid,
      creator,
      multisig: msPda,
      txIndex: 1n,
      draft: false,
    }),
    proposalApprove: buildProposalApproveIx({
      programId: pid,
      member: creator,
      multisig: msPda,
      txIndex: 1n,
    }),
    proposalReject: buildProposalRejectIx({
      programId: pid,
      member: creator,
      multisig: msPda,
      txIndex: 1n,
    }),
    proposalCancel: buildProposalCancelIx({
      programId: pid,
      member: creator,
      multisig: msPda,
      txIndex: 1n,
    }),
    vaultTxExecute: buildVaultTransactionExecuteIx({
      programId: pid,
      member: creator,
      multisig: msPda,
      txIndex: 1n,
      remainingAccounts: [
        { pubkey: vaultPda, isSigner: false, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
    }),
    configTxCreate: buildConfigTransactionCreateIx({
      programId: pid,
      creator,
      multisig: msPda,
      txIndex: 2n,
      actions: [
        { kind: ACTION_CHANGE_THRESHOLD, newThreshold: 2 },
        { kind: ACTION_SET_TIME_LOCK, newTimeLock: 120 },
      ],
    }),
    configTxExecute: buildConfigTransactionExecuteIx({
      programId: pid,
      member: creator,
      multisig: msPda,
      txIndex: 2n,
    }),
    spendingLimitUse: buildSpendingLimitUseIx({
      programId: pid,
      member: creator,
      multisig: msPda,
      spendingLimit: slPda,
      vaultIndex: 0,
      destination,
      amount: 500_000_000n,
      decimals: 9,
    }),
    bufferCreate: buildTransactionBufferCreateIx({
      programId: pid,
      creator,
      multisig: msPda,
      bufferIndex: 0,
      vaultIndex: 0,
      finalBufferHash: Buffer.alloc(32, 0x33),
      finalBufferSize: 1600,
      initialChunk: Buffer.alloc(750, 0xaa),
    }),
    bufferExtend: buildTransactionBufferExtendIx({
      programId: pid,
      creator,
      multisig: msPda,
      bufferIndex: 0,
      chunk: Buffer.alloc(850, 0xbb),
    }),
    bufferClose: buildTransactionBufferCloseIx({
      programId: pid,
      closer: creator,
      creator,
      multisig: msPda,
      bufferIndex: 0,
      rentRecipient: creator,
    }),
    vaultTxFromBuffer: buildVaultTransactionCreateFromBufferIx({
      programId: pid,
      creator,
      multisig: msPda,
      txIndex: 3n,
      bufferIndex: 0,
    }),
    batchCreate: buildBatchCreateIx({
      programId: pid,
      creator,
      multisig: msPda,
      txIndex: 4n,
      vaultIndex: 0,
    }),
    batchAddTx: buildBatchAddTransactionIx({
      programId: pid,
      creator,
      multisig: msPda,
      batchIndex: 4n,
      txIdx: 1,
      instructions: [
        {
          programId: SystemProgram.programId,
          accounts: [
            { pubkey: vaultPda, isSigner: true, isWritable: true },
            { pubkey: destination, isSigner: false, isWritable: true },
          ],
          data: transferData,
        },
      ],
    }),
    batchExecuteTx: buildBatchExecuteTransactionIx({
      programId: pid,
      member: creator,
      multisig: msPda,
      batchIndex: 4n,
      txIdx: 1,
      remainingAccounts: [
        { pubkey: vaultPda, isSigner: false, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
    }),
    proposalClose: buildProposalCloseIx({
      programId: pid,
      closer: creator,
      multisig: msPda,
      txIndex: 1n,
      rentRecipient: creator,
    }),
    vaultTxClose: buildVaultTransactionAccountsCloseIx({
      programId: pid,
      closer: creator,
      multisig: msPda,
      txIndex: 1n,
      rentRecipient: creator,
    }),
    batchClose: buildBatchAccountsCloseIx({
      programId: pid,
      closer: creator,
      multisig: msPda,
      batchIndex: 4n,
      batchTxIdx: 0,
      rentRecipient: creator,
    }),
    batchTxClose: buildBatchAccountsCloseIx({
      programId: pid,
      closer: creator,
      multisig: msPda,
      batchIndex: 4n,
      batchTxIdx: 1,
      rentRecipient: creator,
    }),
  };

  const results = {};
  for (const [name, ix] of Object.entries(cases)) {
    const built = buildSignedV2Transaction({
      feePayer: creator,
      recentBlockhash,
      instructions: [ix],
      signers: [signer],
    });
    results[name] = {
      wireBytes: built.wireBytes.length,
      messageBytes: built.messageBytes.length,
      fitsLimit: built.wireBytes.length <= MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
      txid: built.txid,
    };
  }
  return {
    limitBytes: MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
    upstreamSquadsV4Bytes: UPSTREAM_SQUADS_V4_MULTI_SIGNER_RANGE,
    transactions: results,
  };
}

/* ------------------------------------------------------------------ */
/* JSON serializer helper (bigints -> strings)                         */
/* ------------------------------------------------------------------ */

function serializeBigInts(obj) {
  if (typeof obj === "bigint") return obj.toString();
  if (Buffer.isBuffer(obj)) return obj.toString("base64");
  if (Array.isArray(obj)) return obj.map(serializeBigInts);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = serializeBigInts(v);
    return out;
  }
  return obj;
}

/* ------------------------------------------------------------------ */
/* Self-contained SQLite member / proposal indexer                     */
/* ------------------------------------------------------------------ */

export function ensureSquadsIndexSchema(db) {
  if (!db) return null;
  db.exec(`
CREATE TABLE IF NOT EXISTS squads_multisigs (
  address TEXT PRIMARY KEY,
  program_id TEXT NOT NULL,
  creator TEXT NOT NULL,
  salt TEXT NOT NULL,
  config_authority TEXT NOT NULL,
  threshold INTEGER NOT NULL,
  time_lock INTEGER NOT NULL,
  transaction_index TEXT NOT NULL,
  stale_transaction_index TEXT NOT NULL,
  rent_collector TEXT NOT NULL,
  bump INTEGER NOT NULL,
  members_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS squads_multisigs_program
  ON squads_multisigs (program_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS squads_members (
  multisig TEXT NOT NULL,
  member TEXT NOT NULL,
  permissions INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (multisig, member)
);
CREATE INDEX IF NOT EXISTS squads_members_member
  ON squads_members (member);

CREATE TABLE IF NOT EXISTS squads_proposals (
  multisig TEXT NOT NULL,
  tx_index TEXT NOT NULL,
  proposal_address TEXT NOT NULL,
  status INTEGER NOT NULL,
  status_name TEXT NOT NULL,
  status_timestamp TEXT NOT NULL,
  approved_json TEXT NOT NULL,
  rejected_json TEXT NOT NULL,
  cancelled_json TEXT NOT NULL,
  tx_type TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (multisig, tx_index)
);
CREATE INDEX IF NOT EXISTS squads_proposals_status
  ON squads_proposals (status, multisig);
`);
  return db;
}

export function upsertSquadsMultisig(db, { address, programId, multisig, now = Date.now() }) {
  if (!db) return;
  const addr = typeof address === "string" ? address : address.toBase58();
  const pid = typeof programId === "string" ? programId : programId.toBase58();
  db.prepare(`
    INSERT INTO squads_multisigs (
      address, program_id, creator, salt, config_authority, threshold, time_lock,
      transaction_index, stale_transaction_index, rent_collector, bump, members_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(address) DO UPDATE SET
      program_id = excluded.program_id,
      config_authority = excluded.config_authority,
      threshold = excluded.threshold,
      time_lock = excluded.time_lock,
      transaction_index = excluded.transaction_index,
      stale_transaction_index = excluded.stale_transaction_index,
      rent_collector = excluded.rent_collector,
      members_json = excluded.members_json,
      updated_at = excluded.updated_at
  `).run(
    addr,
    pid,
    multisig.creator,
    String(multisig.salt),
    multisig.configAuthority,
    Number(multisig.threshold),
    Number(multisig.timeLock),
    String(multisig.transactionIndex),
    String(multisig.staleTransactionIndex),
    multisig.rentCollector,
    Number(multisig.bump),
    JSON.stringify(multisig.members),
    now,
  );
  db.prepare("DELETE FROM squads_members WHERE multisig = ?").run(addr);
  const insMember = db.prepare(`
    INSERT INTO squads_members (multisig, member, permissions, updated_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const m of multisig.members) {
    insMember.run(addr, m.key, Number(m.permissions), now);
  }
}

export function upsertSquadsProposal(
  db,
  { multisig, txIndex, proposalAddress, proposal, txType = null, now = Date.now() },
) {
  if (!db || !proposal) return;
  const msAddr = typeof multisig === "string" ? multisig : multisig.toBase58();
  const pAddr = typeof proposalAddress === "string" ? proposalAddress : proposalAddress.toBase58();
  db.prepare(`
    INSERT INTO squads_proposals (
      multisig, tx_index, proposal_address, status, status_name, status_timestamp,
      approved_json, rejected_json, cancelled_json, tx_type, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(multisig, tx_index) DO UPDATE SET
      proposal_address = excluded.proposal_address,
      status = excluded.status,
      status_name = excluded.status_name,
      status_timestamp = excluded.status_timestamp,
      approved_json = excluded.approved_json,
      rejected_json = excluded.rejected_json,
      cancelled_json = excluded.cancelled_json,
      tx_type = COALESCE(excluded.tx_type, squads_proposals.tx_type),
      updated_at = excluded.updated_at
  `).run(
    msAddr,
    String(txIndex),
    pAddr,
    Number(proposal.status),
    proposal.statusName ?? STATUS_NAMES[proposal.status] ?? "Unknown",
    String(proposal.statusTimestamp ?? 0),
    JSON.stringify(proposal.approved ?? []),
    JSON.stringify(proposal.rejected ?? []),
    JSON.stringify(proposal.cancelled ?? []),
    txType,
    now,
  );
}

function awaitingVoteForMember(proposal, staleTxIndex, memberAddr, memberPermissions) {
  if ((memberPermissions & PERM_VOTE) === 0) return false;
  if (proposal.status !== STATUS_ACTIVE) return false;
  if (BigInt(proposal.transactionIndex) <= BigInt(staleTxIndex)) return false;
  return (
    !proposal.approved.includes(memberAddr) &&
    !proposal.rejected.includes(memberAddr)
  );
}

export function queryMemberSquads(db, memberAddress, programId = null) {
  if (!db) return { multisigs: [], pendingProposals: [] };
  const rows = programId
    ? db
        .prepare(
          `SELECT m.*, sm.permissions AS member_permissions
           FROM squads_members sm
           JOIN squads_multisigs m ON m.address = sm.multisig
           WHERE sm.member = ? AND m.program_id = ?
           ORDER BY m.updated_at DESC`,
        )
        .all(memberAddress, programId)
    : db
        .prepare(
          `SELECT m.*, sm.permissions AS member_permissions
           FROM squads_members sm
           JOIN squads_multisigs m ON m.address = sm.multisig
           WHERE sm.member = ?
           ORDER BY m.updated_at DESC`,
        )
        .all(memberAddress);

  const selectProps = db.prepare(
    `SELECT * FROM squads_proposals WHERE multisig = ? AND status = ? ORDER BY CAST(tx_index AS INTEGER) DESC`,
  );

  const multisigs = [];
  const pendingProposals = [];
  for (const row of rows) {
    const members = JSON.parse(row.members_json);
    const msEntry = {
      address: row.address,
      programId: row.program_id,
      creator: row.creator,
      salt: row.salt,
      configAuthority: row.config_authority,
      threshold: row.threshold,
      timeLock: row.time_lock,
      transactionIndex: row.transaction_index,
      staleTransactionIndex: row.stale_transaction_index,
      rentCollector: row.rent_collector,
      bump: row.bump,
      memberPermissions: row.member_permissions,
      members,
    };
    const pendingForMs = [];
    for (const pr of selectProps.all(row.address, STATUS_ACTIVE)) {
      const proposal = {
        multisig: pr.multisig,
        transactionIndex: pr.tx_index,
        proposalAddress: pr.proposal_address,
        status: pr.status,
        statusName: pr.status_name,
        statusTimestamp: pr.status_timestamp,
        approved: JSON.parse(pr.approved_json),
        rejected: JSON.parse(pr.rejected_json),
        cancelled: JSON.parse(pr.cancelled_json),
        transactionType: pr.tx_type,
      };
      if (awaitingVoteForMember(proposal, row.stale_transaction_index, memberAddress, row.member_permissions)) {
        pendingForMs.push(proposal);
        pendingProposals.push(proposal);
      }
    }
    msEntry.pendingVoteCount = pendingForMs.length;
    multisigs.push(msEntry);
  }
  return { multisigs, pendingProposals };
}

/* ------------------------------------------------------------------ */
/* Express Router Factory                                              */
/* ------------------------------------------------------------------ */

export function createSquadsRouter({ rpc, programId, db = null, memberCacheTtlMs = 15_000 }) {
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));

  if (db) ensureSquadsIndexSchema(db);
  const memberRefreshedAt = new Map();
  const ttlMs = Math.max(0, Number(memberCacheTtlMs) || 0);

  const getProgramKey = () => toPublicKey(programId, "programId");

  router.get("/api/squads/spec", (_req, res) => {
    const pid = programId ? toPublicKey(programId, "programId").toBase58() : null;
    res.json({
      protocol: "pq-squads-v4",
      programId: pid,
      targetRuntime: "Agave 5 SBPFv3 (e_flags=3)",
      signerScheme: "SIMD-0759 V2 ML-DSA-44 (1-signer per step)",
      maxSingleSignerWireBytes: MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
      maxTxBufferSize: MAX_TX_BUFFER_SIZE,
      features: [
        "Multisig",
        "Proposals",
        "ProposalClose",
        "VaultTransactions",
        "TransactionBuffers",
        "Batches",
        "ConfigTransactions",
        "SpendingLimits",
        "SqliteMemberIndex",
      ],
      upstreamSquadsV4: {
        binaryFormat: "Immutable SBPFv0 (SQDS4e...)",
        multisigCreateSigners: 2,
        multisigCreateMlDsaBytes: 7500,
        multiSignerTxBytes: UPSTREAM_SQUADS_V4_MULTI_SIGNER_RANGE,
        curveRequirement: "rejects off-curve ML-DSA-44 signers via is_on_curve / create_key",
      },
      pqSquadsAdvantages: [
        "Compiles natively to SBPFv3 (e_flags=3)",
        "Derives Multisig PDA from (creator, salt:u64) — 1 ML-DSA-44 signer on create",
        "Zero is_on_curve checks — accepts off-curve ML-DSA-44 PDAs and Ed25519 keys",
        "Every vote/approve/reject/cancel/execute/spending-limit/buffer/batch step uses 1 ML-DSA-44 signer (<= 4,928 B)",
        "Transaction Buffers stage multi-instruction payloads up to 4,096 B across 1-signer ML-DSA-44 txs",
        "Batches execute ordered multi-tx sequences under one M-of-N approval",
      ],
      permissions: {
        PERM_INITIATE,
        PERM_VOTE,
        PERM_EXECUTE,
        PERM_ALL,
      },
      statuses: STATUS_NAMES,
      periods: PERIOD_NAMES,
    });
  });

  router.get(
    "/api/squads/member/:address",
    wrap(async (req, res) => {
      const pid = getProgramKey();
      const memberKey = toPublicKey(req.params.address, "address");
      const memberAddr = memberKey.toBase58();
      const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
      const nowMs = Date.now();
      const lastRefresh = memberRefreshedAt.get(memberAddr) ?? 0;
      const cacheFresh = ttlMs > 0 && nowMs - lastRefresh < ttlMs;

      if (db && !forceRefresh && cacheFresh) {
        const indexed = queryMemberSquads(db, memberAddr, pid.toBase58());
        if (indexed.multisigs.length > 0) {
          res.json(
            serializeBigInts({
              member: memberAddr,
              programId: pid.toBase58(),
              source: "sqlite",
              ...indexed,
            }),
          );
          return;
        }
      }

      // RPC fallback / TTL refresh: scan multisig accounts & index matches into SQLite if available.
      const accounts = rpc.getProgramAccounts
        ? await rpc.getProgramAccounts(pid, {
            filters: [{ memcmp: { offset: 0, bytes: base58Encode(DISC_MULTISIG) } }],
          })
        : [];
      const multisigs = [];
      const pendingProposals = [];
      const seenMultisigs = new Set();
      for (const acc of accounts) {
        let ms;
        try {
          ms = decodeMultisig(acc.account.data);
        } catch {
          continue;
        }
        const memberRec = ms.members.find((m) => m.key === memberAddr);
        if (!memberRec) continue;
        const msAddr = acc.pubkey.toBase58();
        seenMultisigs.add(msAddr);
        if (db) {
          upsertSquadsMultisig(db, { address: msAddr, programId: pid.toBase58(), multisig: ms, now: nowMs });
          for (const m of ms.members) {
            memberRefreshedAt.set(m.key, nowMs);
          }
        }
        const pendingForMs = [];
        const total = Number(ms.transactionIndex);
        for (let idx = 1; idx <= total; idx++) {
          const [pPda] = deriveProposalPda(pid, acc.pubkey, idx);
          const pInfo = await rpc.getAccountInfo(pPda);
          if (!pInfo) continue;
          const proposal = decodeProposal(pInfo.data);
          if (db) {
            upsertSquadsProposal(db, {
              multisig: msAddr,
              txIndex: idx,
              proposalAddress: pPda.toBase58(),
              proposal,
              now: nowMs,
            });
          }
          if (awaitingVoteForMember(proposal, ms.staleTransactionIndex, memberAddr, memberRec.permissions)) {
            const pendingEntry = {
              multisig: msAddr,
              transactionIndex: proposal.transactionIndex,
              proposalAddress: pPda.toBase58(),
              ...proposal,
            };
            pendingForMs.push(pendingEntry);
            pendingProposals.push(pendingEntry);
          }
        }
        multisigs.push({
          address: msAddr,
          programId: pid.toBase58(),
          memberPermissions: memberRec.permissions,
          pendingVoteCount: pendingForMs.length,
          ...ms,
        });
      }

      if (db) {
        // Evict stale memberships for this address that were no longer returned by RPC.
        const existingRows = db
          .prepare("SELECT sm.multisig FROM squads_members sm JOIN squads_multisigs m ON m.address = sm.multisig WHERE sm.member = ? AND m.program_id = ?")
          .all(memberAddr, pid.toBase58());
        const delMember = db.prepare("DELETE FROM squads_members WHERE multisig = ? AND member = ?");
        for (const row of existingRows) {
          if (!seenMultisigs.has(row.multisig)) {
            delMember.run(row.multisig, memberAddr);
          }
        }
        memberRefreshedAt.set(memberAddr, nowMs);
      }

      res.json(
        serializeBigInts({
          member: memberAddr,
          programId: pid.toBase58(),
          source: db ? "sqlite+rpc" : "rpc",
          multisigs,
          pendingProposals,
        }),
      );
    }),
  );

  router.get(
    "/api/squads/multisig/:address",
    wrap(async (req, res) => {
      const pid = getProgramKey();
      const msKey = toPublicKey(req.params.address, "address");
      const info = await rpc.getAccountInfo(msKey);
      if (!info) throw httpError(404, "multisig account not found");
      const ms = decodeMultisig(info.data);
      if (db) {
        upsertSquadsMultisig(db, { address: msKey.toBase58(), programId: pid.toBase58(), multisig: ms });
      }
      const [vaultPda] = deriveVaultPda(pid, msKey, 0);
      const vaultLamports = rpc.getBalance ? await rpc.getBalance(vaultPda) : 0;

      const recentProposals = [];
      const total = Number(ms.transactionIndex);
      const start = Math.max(1, total - 9);
      for (let idx = total; idx >= start; idx--) {
        const [pPda] = deriveProposalPda(pid, msKey, idx);
        const pInfo = await rpc.getAccountInfo(pPda);
        if (pInfo) {
          const decoded = decodeProposal(pInfo.data);
          if (db) {
            upsertSquadsProposal(db, {
              multisig: msKey.toBase58(),
              txIndex: idx,
              proposalAddress: pPda.toBase58(),
              proposal: decoded,
            });
          }
          recentProposals.push({
            address: pPda.toBase58(),
            ...decoded,
          });
        }
      }

      res.json(
        serializeBigInts({
          address: msKey.toBase58(),
          programId: pid.toBase58(),
          multisig: ms,
          defaultVault: {
            index: 0,
            address: vaultPda.toBase58(),
            lamports: vaultLamports,
          },
          recentProposals,
        }),
      );
    }),
  );

  router.get(
    "/api/squads/multisig/:address/proposals",
    wrap(async (req, res) => {
      const pid = getProgramKey();
      const msKey = toPublicKey(req.params.address, "address");
      const info = await rpc.getAccountInfo(msKey);
      if (!info) throw httpError(404, "multisig account not found");
      const ms = decodeMultisig(info.data);
      if (db) {
        upsertSquadsMultisig(db, { address: msKey.toBase58(), programId: pid.toBase58(), multisig: ms });
      }

      const proposals = [];
      const total = Number(ms.transactionIndex);
      for (let idx = 1; idx <= total; idx++) {
        const [pPda] = deriveProposalPda(pid, msKey, idx);
        const [tPda] = deriveTransactionPda(pid, msKey, idx);
        const [bPda] = deriveBatchPda(pid, msKey, idx);
        const [pInfo, tInfo, bInfo] = await Promise.all([
          rpc.getAccountInfo(pPda),
          rpc.getAccountInfo(tPda),
          rpc.getAccountInfo(bPda),
        ]);
        const proposal = pInfo ? decodeProposal(pInfo.data) : null;
        let transaction = null;
        let transactionType = null;
        let transactionAddress = tPda.toBase58();
        if (tInfo) {
          const buf = toAccountBuffer(tInfo.data);
          if (buf && buf.subarray(0, 8).equals(DISC_VAULT_TX)) {
            transactionType = "VaultTransaction";
            transaction = decodeVaultTransaction(buf);
          } else if (buf && buf.subarray(0, 8).equals(DISC_CONFIG_TX)) {
            transactionType = "ConfigTransaction";
            transaction = decodeConfigTransaction(buf);
          }
        } else if (bInfo) {
          const buf = toAccountBuffer(bInfo.data);
          if (buf && buf.subarray(0, 8).equals(DISC_BATCH)) {
            transactionType = "Batch";
            transaction = decodeBatch(buf);
            transactionAddress = bPda.toBase58();
          }
        }
        if (db && proposal) {
          upsertSquadsProposal(db, {
            multisig: msKey.toBase58(),
            txIndex: idx,
            proposalAddress: pPda.toBase58(),
            proposal,
            txType: transactionType,
          });
        }
        if (proposal || transaction) {
          proposals.push({
            index: idx,
            proposalAddress: pPda.toBase58(),
            transactionAddress,
            proposal,
            transactionType,
            transaction,
          });
        }
      }

      res.json(
        serializeBigInts({
          multisig: msKey.toBase58(),
          transactionIndex: ms.transactionIndex,
          staleTransactionIndex: ms.staleTransactionIndex,
          proposals,
        }),
      );
    }),
  );

  router.get(
    "/api/squads/multisig/:address/batches",
    wrap(async (req, res) => {
      const pid = getProgramKey();
      const msKey = toPublicKey(req.params.address, "address");
      const info = await rpc.getAccountInfo(msKey);
      if (!info) throw httpError(404, "multisig account not found");
      const ms = decodeMultisig(info.data);
      if (db) {
        upsertSquadsMultisig(db, { address: msKey.toBase58(), programId: pid.toBase58(), multisig: ms });
      }

      const batches = [];
      const total = Number(ms.transactionIndex);
      for (let idx = 1; idx <= total; idx++) {
        const [bPda] = deriveBatchPda(pid, msKey, idx);
        const bInfo = await rpc.getAccountInfo(bPda);
        if (!bInfo) continue;
        const batch = decodeBatch(bInfo.data);
        const [pPda] = deriveProposalPda(pid, msKey, idx);
        const pInfo = await rpc.getAccountInfo(pPda);
        const proposal = pInfo ? decodeProposal(pInfo.data) : null;
        if (db && proposal) {
          upsertSquadsProposal(db, {
            multisig: msKey.toBase58(),
            txIndex: idx,
            proposalAddress: pPda.toBase58(),
            proposal,
            txType: "Batch",
          });
        }
        const transactions = [];
        for (let txIdx = 1; txIdx <= batch.size; txIdx++) {
          const [btxPda] = deriveBatchTransactionPda(pid, msKey, idx, txIdx);
          const btxInfo = await rpc.getAccountInfo(btxPda);
          if (btxInfo) {
            transactions.push({
              txIdx,
              address: btxPda.toBase58(),
              ...decodeBatchTransaction(btxInfo.data),
            });
          }
        }
        batches.push({
          index: idx,
          batchAddress: bPda.toBase58(),
          proposalAddress: pPda.toBase58(),
          proposal,
          batch,
          transactions,
        });
      }

      res.json(
        serializeBigInts({
          multisig: msKey.toBase58(),
          transactionIndex: ms.transactionIndex,
          staleTransactionIndex: ms.staleTransactionIndex,
          batches,
        }),
      );
    }),
  );

  router.get(
    "/api/squads/multisig/:address/spending-limits",
    wrap(async (req, res) => {
      const pid = getProgramKey();
      const msKey = toPublicKey(req.params.address, "address");
      const accounts = rpc.getProgramAccounts
        ? await rpc.getProgramAccounts(pid, {
            filters: [
              { memcmp: { offset: 0, bytes: base58Encode(DISC_SPENDING_LIMIT) } },
              { memcmp: { offset: 8, bytes: msKey.toBase58() } },
            ],
          })
        : [];
      const spendingLimits = accounts.map((acc) => ({
        address: acc.pubkey.toBase58(),
        ...decodeSpendingLimit(acc.account.data),
      }));
      res.json(
        serializeBigInts({
          multisig: msKey.toBase58(),
          spendingLimits,
        }),
      );
    }),
  );

  router.post(
    "/api/squads/build/:action",
    wrap(async (req, res) => {
      const pid = getProgramKey();
      const body = req.body || {};
      const action = req.params.action;
      let ix;
      let derived = {};

      switch (action) {
        case "create": {
          const salt = body.salt ?? 0;
          ix = buildMultisigCreateIx({ programId: pid, ...body, salt });
          const [msPda] = deriveMultisigPda(pid, body.creator, salt);
          const [vaultPda] = deriveVaultPda(pid, msPda, 0);
          derived = { multisig: msPda.toBase58(), defaultVault: vaultPda.toBase58() };
          break;
        }
        case "proposal-create":
          ix = buildProposalCreateIx({ programId: pid, ...body });
          derived = {
            proposal: deriveProposalPda(pid, body.multisig, body.txIndex)[0].toBase58(),
          };
          break;
        case "proposal-activate":
          ix = buildProposalActivateIx({ programId: pid, ...body });
          break;
        case "vault-tx-create": {
          ix = buildVaultTransactionCreateIx({ programId: pid, ...body });
          derived = {
            transaction: deriveTransactionPda(pid, body.multisig, body.txIndex)[0].toBase58(),
            proposal: deriveProposalPda(pid, body.multisig, body.txIndex)[0].toBase58(),
          };
          break;
        }
        case "approve":
          ix = buildProposalApproveIx({ programId: pid, ...body });
          break;
        case "reject":
          ix = buildProposalRejectIx({ programId: pid, ...body });
          break;
        case "cancel":
          ix = buildProposalCancelIx({ programId: pid, ...body });
          break;
        case "execute":
          ix = buildVaultTransactionExecuteIx({ programId: pid, ...body });
          break;
        case "config-tx-create": {
          ix = buildConfigTransactionCreateIx({ programId: pid, ...body });
          derived = {
            transaction: deriveTransactionPda(pid, body.multisig, body.txIndex)[0].toBase58(),
            proposal: deriveProposalPda(pid, body.multisig, body.txIndex)[0].toBase58(),
          };
          break;
        }
        case "config-tx-execute":
          ix = buildConfigTransactionExecuteIx({ programId: pid, ...body });
          break;
        case "spending-limit-add": {
          ix = buildSpendingLimitAddIx({ programId: pid, ...body });
          derived = {
            spendingLimit: deriveSpendingLimitPda(pid, body.multisig, body.seed)[0].toBase58(),
          };
          break;
        }
        case "spending-limit-remove":
          ix = buildSpendingLimitRemoveIx({ programId: pid, ...body });
          break;
        case "spending-limit-use":
          ix = buildSpendingLimitUseIx({ programId: pid, ...body });
          break;
        case "buffer-create": {
          ix = buildTransactionBufferCreateIx({ programId: pid, ...body });
          derived = {
            buffer: deriveTransactionBufferPda(
              pid,
              body.multisig,
              body.creator,
              body.bufferIndex,
            )[0].toBase58(),
          };
          break;
        }
        case "buffer-extend": {
          ix = buildTransactionBufferExtendIx({ programId: pid, ...body });
          derived = {
            buffer: deriveTransactionBufferPda(
              pid,
              body.multisig,
              body.creator,
              body.bufferIndex,
            )[0].toBase58(),
          };
          break;
        }
        case "buffer-close": {
          ix = buildTransactionBufferCloseIx({ programId: pid, ...body });
          derived = {
            buffer: deriveTransactionBufferPda(
              pid,
              body.multisig,
              body.creator ?? body.closer,
              body.bufferIndex,
            )[0].toBase58(),
          };
          break;
        }
        case "vault-tx-from-buffer": {
          ix = buildVaultTransactionCreateFromBufferIx({ programId: pid, ...body });
          derived = {
            buffer: deriveTransactionBufferPda(
              pid,
              body.multisig,
              body.creator,
              body.bufferIndex,
            )[0].toBase58(),
            transaction: deriveTransactionPda(pid, body.multisig, body.txIndex)[0].toBase58(),
            proposal: deriveProposalPda(pid, body.multisig, body.txIndex)[0].toBase58(),
          };
          break;
        }
        case "batch-create": {
          ix = buildBatchCreateIx({ programId: pid, ...body });
          derived = {
            batch: deriveBatchPda(pid, body.multisig, body.txIndex)[0].toBase58(),
            proposal: deriveProposalPda(pid, body.multisig, body.txIndex)[0].toBase58(),
          };
          break;
        }
        case "batch-add-tx": {
          ix = buildBatchAddTransactionIx({ programId: pid, ...body });
          derived = {
            batch: deriveBatchPda(pid, body.multisig, body.batchIndex)[0].toBase58(),
            batchTransaction: deriveBatchTransactionPda(
              pid,
              body.multisig,
              body.batchIndex,
              body.txIdx,
            )[0].toBase58(),
            proposal: deriveProposalPda(pid, body.multisig, body.batchIndex)[0].toBase58(),
          };
          break;
        }
        case "batch-execute-tx": {
          ix = buildBatchExecuteTransactionIx({ programId: pid, ...body });
          derived = {
            batch: deriveBatchPda(pid, body.multisig, body.batchIndex)[0].toBase58(),
            batchTransaction: deriveBatchTransactionPda(
              pid,
              body.multisig,
              body.batchIndex,
              body.txIdx,
            )[0].toBase58(),
            proposal: deriveProposalPda(pid, body.multisig, body.batchIndex)[0].toBase58(),
          };
          break;
        }
        case "proposal-close": {
          ix = buildProposalCloseIx({ programId: pid, ...body });
          derived = {
            proposal: deriveProposalPda(pid, body.multisig, body.txIndex)[0].toBase58(),
          };
          break;
        }
        case "vault-tx-close": {
          ix = buildVaultTransactionAccountsCloseIx({ programId: pid, ...body });
          derived = {
            proposal: deriveProposalPda(pid, body.multisig, body.txIndex)[0].toBase58(),
            vaultTransaction: deriveTransactionPda(pid, body.multisig, body.txIndex)[0].toBase58(),
          };
          break;
        }
        case "batch-close": {
          const batchTxIdx = Number(body.batchTxIdx ?? 0);
          ix = buildBatchAccountsCloseIx({ programId: pid, ...body, batchTxIdx });
          derived = {
            proposal: deriveProposalPda(pid, body.multisig, body.batchIndex)[0].toBase58(),
            batch: deriveBatchPda(pid, body.multisig, body.batchIndex)[0].toBase58(),
            ...(batchTxIdx >= 1
              ? {
                  batchTransaction: deriveBatchTransactionPda(
                    pid,
                    body.multisig,
                    body.batchIndex,
                    batchTxIdx,
                  )[0].toBase58(),
                }
              : {}),
          };
          break;
        }
        default:
          throw httpError(400, `unknown squads build action: ${action}`);
      }

      res.json({
        action,
        programId: pid.toBase58(),
        derived,
        instruction: serializeIxMeta(ix),
      });
    }),
  );

  return router;
}
