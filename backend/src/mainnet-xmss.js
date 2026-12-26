/**
 * Full 256-bit XMSS-SHA256 (Height-10, 1,024 leaves) + WOTS+ (w=16, L=67)
 * signer, verifier, and instruction builders for `edge-mainnet-vault`.
 *
 * Bit-for-bit identical to `programs/edge-mainnet-vault/src/{xmss,state,lib}.rs`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

export const WOTS_W = 16;
export const WOTS_MAX_DIGIT = 15;
export const WOTS_L1 = 64;
export const WOTS_L2 = 3;
export const WOTS_L = 67;
export const HASH_BYTES = 32;
export const MERKLE_HEIGHT = 10;
export const MAX_LEAVES = 1 << MERKLE_HEIGHT; // 1024
export const RESERVED_ROTATE_LEAVES = 8;
export const MAX_UNLOCK_LEAVES = MAX_LEAVES - RESERVED_ROTATE_LEAVES; // 1016
export const XMSS_SIG_BYTES = 4 + WOTS_L * HASH_BYTES + MERKLE_HEIGHT * HASH_BYTES; // 2468
export const BPF_LOADER_UPGRADEABLE_ID = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);

export const DOMAIN_CHAIN = Buffer.from("PQSOL_XMSS_CHAIN", "utf8");
export const DOMAIN_LEAF = Buffer.from("PQSOL_XMSS_LEAF", "utf8");
export const DOMAIN_NODE = Buffer.from("PQSOL_XMSS_NODE", "utf8");
export const DOMAIN_SK = Buffer.from("PQSOL_XMSS_SK_V1", "utf8");
export const DOMAIN_UNLOCK_V1 = Buffer.from("PQSOL_MAINNET_UNLOCK_V1", "utf8");
export const DOMAIN_ROTATE_V1 = Buffer.from("PQSOL_MAINNET_ROTATE_V1", "utf8");

export const CONFIG_SEED = Buffer.from("pq-vault-config", "utf8");
export const VAULT_AUTH_SEED = Buffer.from("pq-vault-authority", "utf8");
export const PROPOSAL_SEED = Buffer.from("pq-proposal", "utf8");
export const PROCESSED_SEED = Buffer.from("pq-processed", "utf8");

export const CONFIG_DISC = Buffer.from("PQMVLT01", "utf8");
export const PROPOSAL_DISC = Buffer.from("PQMPRP01", "utf8");
export const PROCESSED_DISC = Buffer.from("PQMDON01", "utf8");
export const CONFIG_SIZE = 491;
export const PROPOSAL_HEADER_SIZE = 211;
export const PROPOSAL_SIZE = PROPOSAL_HEADER_SIZE + 2 * XMSS_SIG_BYTES; // 5147
export const PROCESSED_SIZE = 80;
export const UNLOCK_PAYLOAD_LEN = 72;
export const ROTATE_PAYLOAD_LEN = 128;

export const TAG_INIT_VAULT = 0;
export const TAG_OPEN_PROPOSAL = 1;
export const TAG_WRITE_SIG = 2;
export const TAG_EXECUTE_UNLOCK = 3;
export const TAG_EXECUTE_ROTATE_ROOTS = 4;
export const TAG_CLOSE_PROPOSAL = 5;

export const KIND_UNLOCK = 1;
export const KIND_ROTATE_ROOTS = 2;

function sha256v(...parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

function u32le(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function u64le(v) {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64LE(BigInt(v), 0);
  return b;
}

function toPubkey(v) {
  return v instanceof PublicKey ? v : new PublicKey(v);
}

function toBytes32(v, label) {
  const buf = Buffer.isBuffer(v)
    ? v
    : v instanceof Uint8Array
      ? Buffer.from(v)
      : typeof v === "string"
        ? Buffer.from(v.replace(/^0x/i, ""), "hex")
        : null;
  if (!buf || buf.length !== 32) {
    throw new Error(`${label} must be 32 bytes`);
  }
  return buf;
}

export function messageToDigits(digest32) {
  const digest = toBytes32(digest32, "digest");
  const digits = new Uint8Array(WOTS_L);
  let csum = 0;
  for (let i = 0; i < 32; i += 1) {
    const hi = (digest[i] >> 4) & 0x0f;
    const lo = digest[i] & 0x0f;
    digits[2 * i] = hi;
    digits[2 * i + 1] = lo;
    csum += WOTS_MAX_DIGIT - hi;
    csum += WOTS_MAX_DIGIT - lo;
  }
  digits[64] = (csum >> 8) & 0x0f;
  digits[65] = (csum >> 4) & 0x0f;
  digits[66] = csum & 0x0f;
  return digits;
}

export function chainStep(pkSeed, leafIdxLe, chainIdx, step, val) {
  return sha256v(DOMAIN_CHAIN, pkSeed, leafIdxLe, Buffer.from([chainIdx, step]), val);
}

export function hashLeaf(pkSeed, leafIdxLe, endpoints) {
  return sha256v(DOMAIN_LEAF, pkSeed, leafIdxLe, endpoints);
}

export function hashNode(pkSeed, level, parentIdx, left, right) {
  return sha256v(DOMAIN_NODE, pkSeed, Buffer.from([level]), u32le(parentIdx), left, right);
}

function deriveSecretElem(masterSeed, leafIdxLe, chainIdx) {
  return sha256v(DOMAIN_SK, masterSeed, leafIdxLe, Buffer.from([chainIdx]));
}

/**
 * Derives a complete Height-10 (1,024-leaf) full 256-bit XMSS-SHA256 tree.
 * Precomputes all Merkle levels so signing any leaf is O(67 * 15) (~2 ms).
 */
export function deriveXmssKeypair({ masterSeed, pkSeed }) {
  const master = toBytes32(masterSeed, "masterSeed");
  const seed = toBytes32(pkSeed, "pkSeed");
  const levels = [];
  const leaves = new Array(MAX_LEAVES);
  const endpoints = Buffer.allocUnsafe(WOTS_L * HASH_BYTES);

  for (let leafIdx = 0; leafIdx < MAX_LEAVES; leafIdx += 1) {
    const leafLe = u32le(leafIdx);
    for (let c = 0; c < WOTS_L; c += 1) {
      let cur = deriveSecretElem(master, leafLe, c);
      for (let step = 0; step < WOTS_MAX_DIGIT; step += 1) {
        cur = chainStep(seed, leafLe, c, step, cur);
      }
      cur.copy(endpoints, c * HASH_BYTES);
    }
    leaves[leafIdx] = hashLeaf(seed, leafLe, endpoints);
  }
  levels.push(leaves);

  let curLevel = leaves;
  for (let level = 0; level < MERKLE_HEIGHT; level += 1) {
    const nextLen = curLevel.length >> 1;
    const next = new Array(nextLen);
    for (let i = 0; i < nextLen; i += 1) {
      next[i] = hashNode(seed, level, i, curLevel[2 * i], curLevel[2 * i + 1]);
    }
    levels.push(next);
    curLevel = next;
  }

  const root = curLevel[0];
  return {
    scheme: "xmss-sha256-h10",
    masterSeed: master,
    pkSeed: seed,
    root,
    rootHex: root.toString("hex"),
    pkSeedHex: seed.toString("hex"),
    levels,
  };
}

export function generateXmssKeypair() {
  return deriveXmssKeypair({
    masterSeed: crypto.randomBytes(32),
    pkSeed: crypto.randomBytes(32),
  });
}

export function saveXmssKeypairFile(filePath, kp) {
  const record = {
    scheme: "xmss-sha256-h10",
    height: MERKLE_HEIGHT,
    maxLeaves: MAX_LEAVES,
    rootHex: kp.root.toString("hex"),
    pkSeedHex: kp.pkSeed.toString("hex"),
    masterSeedHex: kp.masterSeed.toString("hex"),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  return record;
}

export function loadXmssKeypairFile(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (raw?.scheme !== "xmss-sha256-h10") {
    throw new Error(`unsupported XMSS key scheme in ${filePath}`);
  }
  const kp = deriveXmssKeypair({
    masterSeed: Buffer.from(raw.masterSeedHex, "hex"),
    pkSeed: Buffer.from(raw.pkSeedHex, "hex"),
  });
  if (raw.rootHex && kp.rootHex !== raw.rootHex.toLowerCase()) {
    throw new Error(`XMSS root mismatch in ${filePath}`);
  }
  return kp;
}

export function signXmss(kp, leafIdx, digest32) {
  if (!Number.isInteger(leafIdx) || leafIdx < 0 || leafIdx >= MAX_LEAVES) {
    throw new Error(`leafIdx must be 0..${MAX_LEAVES - 1}`);
  }
  const digest = toBytes32(digest32, "digest");
  const digits = messageToDigits(digest);
  const sig = Buffer.allocUnsafe(XMSS_SIG_BYTES);
  const leafLe = u32le(leafIdx);
  leafLe.copy(sig, 0);

  for (let c = 0; c < WOTS_L; c += 1) {
    let cur = deriveSecretElem(kp.masterSeed, leafLe, c);
    for (let step = 0; step < digits[c]; step += 1) {
      cur = chainStep(kp.pkSeed, leafLe, c, step, cur);
    }
    cur.copy(sig, 4 + c * HASH_BYTES);
  }

  let idx = leafIdx;
  const authBase = 4 + WOTS_L * HASH_BYTES;
  for (let level = 0; level < MERKLE_HEIGHT; level += 1) {
    const sibling = kp.levels[level][idx ^ 1];
    sibling.copy(sig, authBase + level * HASH_BYTES);
    idx >>= 1;
  }
  return sig;
}

export function verifyXmssSignature(sigBuf, digest32, expectedRoot32, pkSeed32) {
  const sig = Buffer.isBuffer(sigBuf) ? sigBuf : Buffer.from(sigBuf);
  if (sig.length !== XMSS_SIG_BYTES) return { ok: false, leafIdx: -1 };
  const leafIdx = sig.readUInt32LE(0);
  if (leafIdx >= MAX_LEAVES) return { ok: false, leafIdx: -1 };

  const digest = toBytes32(digest32, "digest");
  const expectedRoot = toBytes32(expectedRoot32, "expectedRoot");
  const pkSeed = toBytes32(pkSeed32, "pkSeed");
  const leafLe = u32le(leafIdx);
  const digits = messageToDigits(digest);

  const endpoints = Buffer.allocUnsafe(WOTS_L * HASH_BYTES);
  for (let c = 0; c < WOTS_L; c += 1) {
    let cur = sig.subarray(4 + c * HASH_BYTES, 4 + (c + 1) * HASH_BYTES);
    for (let step = digits[c]; step < WOTS_MAX_DIGIT; step += 1) {
      cur = chainStep(pkSeed, leafLe, c, step, cur);
    }
    cur.copy(endpoints, c * HASH_BYTES);
  }

  let node = hashLeaf(pkSeed, leafLe, endpoints);
  let idx = leafIdx;
  const authBase = 4 + WOTS_L * HASH_BYTES;
  for (let level = 0; level < MERKLE_HEIGHT; level += 1) {
    const sib = sig.subarray(authBase + level * HASH_BYTES, authBase + (level + 1) * HASH_BYTES);
    const parentIdx = idx >> 1;
    node = (idx & 1) === 0
      ? hashNode(pkSeed, level, parentIdx, node, sib)
      : hashNode(pkSeed, level, parentIdx, sib, node);
    idx = parentIdx;
  }
  return { ok: node.equals(expectedRoot), leafIdx };
}

// ---------------------------------------------------------------------------
// Canonical digests + PDAs + instruction builders
// ---------------------------------------------------------------------------

export function deriveMainnetVaultConfigPda(programId) {
  return PublicKey.findProgramAddressSync([CONFIG_SEED], toPubkey(programId))[0];
}

export function deriveMainnetVaultAuthorityPda(programId) {
  return PublicKey.findProgramAddressSync([VAULT_AUTH_SEED], toPubkey(programId))[0];
}

export function deriveMainnetProposalPda(programId, payer, proposalId32) {
  return PublicKey.findProgramAddressSync(
    [PROPOSAL_SEED, toPubkey(payer).toBuffer(), toBytes32(proposalId32, "proposalId")],
    toPubkey(programId),
  )[0];
}

export function deriveMainnetProgramDataPda(programId) {
  return PublicKey.findProgramAddressSync(
    [toPubkey(programId).toBuffer()],
    BPF_LOADER_UPGRADEABLE_ID,
  )[0];
}

export function deriveMainnetProcessedPda(programId, returnTxId32) {
  return PublicKey.findProgramAddressSync(
    [PROCESSED_SEED, toBytes32(returnTxId32, "returnTxId")],
    toPubkey(programId),
  )[0];
}

export function computeUnlockDigest({
  programId,
  configPda,
  epoch,
  returnTxId,
  mint,
  recipientOwner,
  recipientAta,
  amountRaw,
}) {
  return sha256v(
    DOMAIN_UNLOCK_V1,
    toPubkey(programId).toBuffer(),
    toPubkey(configPda).toBuffer(),
    u64le(epoch),
    toBytes32(returnTxId, "returnTxId"),
    toPubkey(mint).toBuffer(),
    toPubkey(recipientOwner).toBuffer(),
    toPubkey(recipientAta).toBuffer(),
    u64le(amountRaw),
  );
}

export function computeRotateDigest({
  programId,
  configPda,
  epoch,
  proposalId,
  newRootA,
  newSeedA,
  newRootB,
  newSeedB,
}) {
  return sha256v(
    DOMAIN_ROTATE_V1,
    toPubkey(programId).toBuffer(),
    toPubkey(configPda).toBuffer(),
    u64le(epoch),
    toBytes32(proposalId, "proposalId"),
    toBytes32(newRootA, "newRootA"),
    toBytes32(newSeedA, "newSeedA"),
    toBytes32(newRootB, "newRootB"),
    toBytes32(newSeedB, "newSeedB"),
  );
}

export function buildInitMainnetVaultInstruction({
  programId,
  payer,
  mint,
  vaultAta,
  rootA,
  seedA,
  rootB,
  seedB,
  maxUnlockRaw,
  mintDecimals = 6,
}) {
  const pid = toPubkey(programId);
  const configPda = deriveMainnetVaultConfigPda(pid);
  const vaultAuthPda = deriveMainnetVaultAuthorityPda(pid);
  const programDataPda = deriveMainnetProgramDataPda(pid);
  const data = Buffer.concat([
    Buffer.from([TAG_INIT_VAULT]),
    toBytes32(rootA, "rootA"),
    toBytes32(seedA, "seedA"),
    toBytes32(rootB, "rootB"),
    toBytes32(seedB, "seedB"),
    u64le(maxUnlockRaw),
    Buffer.from([mintDecimals]),
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: toPubkey(payer), isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: vaultAuthPda, isSigner: false, isWritable: false },
      { pubkey: toPubkey(mint), isSigner: false, isWritable: false },
      { pubkey: toPubkey(vaultAta), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: programDataPda, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildOpenUnlockProposalInstruction({
  programId,
  payer,
  returnTxId,
  recipientOwner,
  recipientAta,
  amountRaw,
}) {
  const pid = toPubkey(programId);
  const payerKey = toPubkey(payer);
  const propId = toBytes32(returnTxId, "returnTxId");
  const configPda = deriveMainnetVaultConfigPda(pid);
  const proposalPda = deriveMainnetProposalPda(pid, payerKey, propId);
  const payload = Buffer.concat([
    toPubkey(recipientOwner).toBuffer(),
    toPubkey(recipientAta).toBuffer(),
    u64le(amountRaw),
  ]);
  const data = Buffer.concat([
    Buffer.from([TAG_OPEN_PROPOSAL]),
    propId,
    Buffer.from([KIND_UNLOCK, payload.length]),
    payload,
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: payerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildOpenRotateProposalInstruction({
  programId,
  payer,
  proposalId,
  newRootA,
  newSeedA,
  newRootB,
  newSeedB,
}) {
  const pid = toPubkey(programId);
  const payerKey = toPubkey(payer);
  const propId = toBytes32(proposalId, "proposalId");
  const configPda = deriveMainnetVaultConfigPda(pid);
  const proposalPda = deriveMainnetProposalPda(pid, payerKey, propId);
  const payload = Buffer.concat([
    toBytes32(newRootA, "newRootA"),
    toBytes32(newSeedA, "newSeedA"),
    toBytes32(newRootB, "newRootB"),
    toBytes32(newSeedB, "newSeedB"),
  ]);
  const data = Buffer.concat([
    Buffer.from([TAG_OPEN_PROPOSAL]),
    propId,
    Buffer.from([KIND_ROTATE_ROOTS, payload.length]),
    payload,
  ]);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: payerKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: proposalPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildWriteSigInstructions({
  programId,
  payer,
  proposalPda,
  signerSlot,
  sigBytes,
  chunkSize = 850,
  startOffset = 0,
}) {
  const pid = toPubkey(programId);
  const payerKey = toPubkey(payer);
  const propKey = toPubkey(proposalPda);
  const sig = Buffer.isBuffer(sigBytes) ? sigBytes : Buffer.from(sigBytes);
  if (sig.length !== XMSS_SIG_BYTES) {
    throw new Error(`XMSS signature must be ${XMSS_SIG_BYTES} bytes`);
  }
  const ixs = [];
  for (let off = startOffset; off < sig.length; off += chunkSize) {
    const slice = sig.subarray(off, Math.min(off + chunkSize, sig.length));
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = TAG_WRITE_SIG;
    hdr[1] = signerSlot;
    hdr.writeUInt16LE(off, 2);
    ixs.push(
      new TransactionInstruction({
        programId: pid,
        keys: [
          { pubkey: payerKey, isSigner: true, isWritable: false },
          { pubkey: propKey, isSigner: false, isWritable: true },
        ],
        data: Buffer.concat([hdr, slice]),
      }),
    );
  }
  return ixs;
}

export function buildExecuteUnlockInstruction({
  programId,
  payer,
  mint,
  vaultAta,
  recipientAta,
  returnTxId,
}) {
  const pid = toPubkey(programId);
  const payerKey = toPubkey(payer);
  const propId = toBytes32(returnTxId, "returnTxId");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: payerKey, isSigner: true, isWritable: true },
      { pubkey: deriveMainnetVaultConfigPda(pid), isSigner: false, isWritable: true },
      { pubkey: deriveMainnetVaultAuthorityPda(pid), isSigner: false, isWritable: false },
      { pubkey: toPubkey(mint), isSigner: false, isWritable: false },
      { pubkey: toPubkey(vaultAta), isSigner: false, isWritable: true },
      { pubkey: toPubkey(recipientAta), isSigner: false, isWritable: true },
      { pubkey: deriveMainnetProposalPda(pid, payerKey, propId), isSigner: false, isWritable: true },
      { pubkey: deriveMainnetProcessedPda(pid, propId), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([TAG_EXECUTE_UNLOCK]),
  });
}

export function buildExecuteRotateRootsInstruction({
  programId,
  payer,
  proposalId,
}) {
  const pid = toPubkey(programId);
  const payerKey = toPubkey(payer);
  const propId = toBytes32(proposalId, "proposalId");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: payerKey, isSigner: true, isWritable: true },
      { pubkey: deriveMainnetVaultConfigPda(pid), isSigner: false, isWritable: true },
      { pubkey: deriveMainnetProposalPda(pid, payerKey, propId), isSigner: false, isWritable: true },
    ],
    data: Buffer.from([TAG_EXECUTE_ROTATE_ROOTS]),
  });
}

export function buildCloseProposalInstruction({ programId, payer, proposalId }) {
  const pid = toPubkey(programId);
  const payerKey = toPubkey(payer);
  const propId = toBytes32(proposalId, "proposalId");
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: payerKey, isSigner: true, isWritable: true },
      { pubkey: deriveMainnetProposalPda(pid, payerKey, propId), isSigner: false, isWritable: true },
    ],
    data: Buffer.from([TAG_CLOSE_PROPOSAL]),
  });
}

export function decodeMainnetVaultConfig(buf) {
  const d = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (d.length < CONFIG_SIZE || !d.subarray(0, 8).equals(CONFIG_DISC)) {
    throw new Error("invalid Mainnet VaultConfig account");
  }
  const usedBitmapA = [];
  const usedBitmapB = [];
  for (let i = 0; i < 16; i += 1) {
    usedBitmapA.push(d.readBigUInt64LE(200 + i * 8));
    usedBitmapB.push(d.readBigUInt64LE(328 + i * 8));
  }
  return {
    mint: new PublicKey(d.subarray(8, 40)).toBase58(),
    vaultAta: new PublicKey(d.subarray(40, 72)).toBase58(),
    rootA: d.subarray(72, 104).toString("hex"),
    seedA: d.subarray(104, 136).toString("hex"),
    rootB: d.subarray(136, 168).toString("hex"),
    seedB: d.subarray(168, 200).toString("hex"),
    usedBitmapA,
    usedBitmapB,
    epoch: d.readBigUInt64LE(456),
    maxUnlockRaw: d.readBigUInt64LE(464),
    totalUnlockedRaw: d.readBigUInt64LE(472),
    unlockCount: d.readBigUInt64LE(480),
    mintDecimals: d[488],
    configBump: d[489],
    vaultAuthBump: d[490],
  };
}

export function decodeMainnetProposalHeader(buf) {
  const d = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (d.length < PROPOSAL_HEADER_SIZE || !d.subarray(0, 8).equals(PROPOSAL_DISC)) {
    throw new Error("invalid Mainnet Proposal account");
  }
  const payloadLen = d.readUInt32LE(73);
  return {
    payer: new PublicKey(d.subarray(8, 40)).toBase58(),
    proposalIdHex: d.subarray(40, 72).toString("hex"),
    kind: d[72],
    payloadLen,
    payload: Buffer.from(d.subarray(77, 77 + Math.min(payloadLen, 128))),
    sigAWritten: d.readUInt16LE(205),
    sigBWritten: d.readUInt16LE(207),
  };
}

export function findNextUnusedLeaf(
  usedBitmap,
  { minLeaf = 0, maxLeaves = MAX_UNLOCK_LEAVES } = {},
) {
  const upper = Math.min(maxLeaves, MAX_LEAVES);
  for (let i = minLeaf; i < upper; i += 1) {
    const word = Math.floor(i / 64);
    const bit = BigInt(i % 64);
    if (((usedBitmap[word] >> bit) & 1n) === 0n) return i;
  }
  return -1;
}

export function findNextRotateLeaf(usedBitmap) {
  return findNextUnusedLeaf(usedBitmap, {
    minLeaf: MAX_UNLOCK_LEAVES,
    maxLeaves: MAX_LEAVES,
  });
}
