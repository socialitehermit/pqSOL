import express from "express";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  KEY_DERIVATION_DOMAIN,
  ML_DSA_44_PUBLIC_KEY_BYTES,
  ML_DSA_44_SEED_BYTES,
  ML_DSA_44_SIGNATURE_BYTES,
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  TYPED_SIGNER_SEED,
  base58Encode,
  concatBytes,
  deriveMlDsa44Keypair,
} from "./pq.js";
import { resolvePqProfile, reverseResolveBatch } from "./sns-pq.js";
import {
  DISC_MULTISIG,
  decodeMultisig,
} from "./squads.js";
import {
  STREAM_DISCRIMINATOR,
  STREAM_OFFSET_RECIPIENT,
  STREAM_OFFSET_SENDER,
  STREAM_STATUS,
  computeWithdrawableAmount,
  decodeStreamAccount,
} from "./streams.js";
import { deriveCreatorVaultPda } from "./pump-pq.js";
import { analyzeTransactionPqMetrics } from "./pq-metrics.js";
import { readDeployFile } from "./config.js";
import { httpError, toPublicKey, wrap } from "./util.js";

/*
 * PQ Phantom Multi-Account HD Wallet & Unified Portfolio API (`pq-wallet-sdk.js`).
 *
 * Deterministic FIPS-204 ML-DSA-44 multi-account HD derivation:
 *   childSeed = SHA-256("pqsol-hd-mldsa44-v1" || masterSeed32 || u32le(accountIndex))
 *   keypair   = deriveMlDsa44Keypair(childSeed)
 *   path      = m/759'/501'/${accountIndex}'
 */

export const HD_ML_DSA_44_DOMAIN = new TextEncoder().encode("pqsol-hd-mldsa44-v1");
export const HD_ED25519_DOMAIN = new TextEncoder().encode("pqsol-hd-ed25519-v1");
export const HD_COIN_TYPE = 501;
export const HD_PQ_PURPOSE = 759;
export const HD_MAX_ACCOUNT_INDEX = 0x7fffffff;
export const HD_DEFAULT_BATCH_COUNT = 5;
export const HD_MAX_BATCH_COUNT = 100;

export const LAMPORTS_PER_PQSOL = 1_000_000_000;

/* ------------------------------------------------------------------ */
/* Validation & derivation helpers                                     */
/* ------------------------------------------------------------------ */

function validateMasterSeed32(masterSeed32) {
  if (!(masterSeed32 instanceof Uint8Array)) {
    throw new TypeError("masterSeed32 must be a Uint8Array or Buffer of 32 bytes");
  }
  if (masterSeed32.length !== ML_DSA_44_SEED_BYTES) {
    throw new RangeError(
      `masterSeed32 must be exactly ${ML_DSA_44_SEED_BYTES} bytes (got ${masterSeed32.length})`,
    );
  }
  return masterSeed32;
}

function validateAccountIndex(accountIndex) {
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > HD_MAX_ACCOUNT_INDEX
  ) {
    throw new RangeError(
      `accountIndex must be a safe integer in 0..${HD_MAX_ACCOUNT_INDEX}`,
    );
  }
  return accountIndex;
}

function u32le(n) {
  const buf = new Uint8Array(4);
  buf[0] = n & 0xff;
  buf[1] = (n >>> 8) & 0xff;
  buf[2] = (n >>> 16) & 0xff;
  buf[3] = (n >>> 24) & 0xff;
  return buf;
}

function deriveChildSeed(domainBytes, masterSeed32, accountIndex) {
  const seed = validateMasterSeed32(masterSeed32);
  const idx = validateAccountIndex(accountIndex);
  return sha256(concatBytes(domainBytes, seed, u32le(idx)));
}

/* ------------------------------------------------------------------ */
/* 1. Multi-Account HD ML-DSA-44 + Ed25519 Migration Derivation        */
/* ------------------------------------------------------------------ */

/**
 * Derives a deterministic SIMD-0759 ML-DSA-44 account for `m/759'/501'/${accountIndex}'`.
 */
export function deriveHdMlDsa44Account(masterSeed32, accountIndex = 0) {
  const idx = validateAccountIndex(accountIndex);
  const childSeed = deriveChildSeed(HD_ML_DSA_44_DOMAIN, masterSeed32, idx);
  const kp = deriveMlDsa44Keypair(childSeed);
  return {
    accountIndex: idx,
    path: `m/${HD_PQ_PURPOSE}'/${HD_COIN_TYPE}'/${idx}'`,
    address: kp.addressBase58,
    bump: kp.bump,
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    seed: kp.seed,
  };
}

/**
 * Derives a deterministic companion Ed25519 migration key for legacy Solana
 * compatibility and 1-click Ed25519 -> ML-DSA-44 account migration.
 */
export function deriveHdEd25519MigrationKey(masterSeed32, accountIndex = 0) {
  const idx = validateAccountIndex(accountIndex);
  const childSeed = deriveChildSeed(HD_ED25519_DOMAIN, masterSeed32, idx);
  const kp = Keypair.fromSeed(childSeed);
  return {
    accountIndex: idx,
    path: `m/44'/${HD_COIN_TYPE}'/${idx}'/0'`,
    scheme: "ed25519",
    address: kp.publicKey.toBase58(),
    publicKey: kp.publicKey.toBytes(),
    secretKey: kp.secretKey,
    seed: childSeed,
    keypair: kp,
  };
}

/**
 * Derives accounts `0..count-1` deterministically.
 */
export function deriveHdAccountsBatch(masterSeed32, count = HD_DEFAULT_BATCH_COUNT) {
  validateMasterSeed32(masterSeed32);
  if (!Number.isSafeInteger(count) || count < 1 || count > HD_MAX_BATCH_COUNT) {
    throw new RangeError(`count must be a safe integer in 1..${HD_MAX_BATCH_COUNT}`);
  }
  const accounts = [];
  for (let i = 0; i < count; i += 1) {
    accounts.push(deriveHdMlDsa44Account(masterSeed32, i));
  }
  return accounts;
}

export function getHdDerivationSpec() {
  return {
    standard: "PQSOL HD ML-DSA-44 v1 (SIMD-0759)",
    purpose: HD_PQ_PURPOSE,
    coinType: HD_COIN_TYPE,
    pathTemplate: `m/${HD_PQ_PURPOSE}'/${HD_COIN_TYPE}'/{accountIndex}'`,
    domainSeparator: new TextDecoder().decode(HD_ML_DSA_44_DOMAIN),
    formula:
      'childSeed = SHA-256(utf8("pqsol-hd-mldsa44-v1") || masterSeed32 || u32le(accountIndex))',
    keyDerivationDomain: new TextDecoder().decode(KEY_DERIVATION_DOMAIN),
    typedSignerPdaSeeds: [new TextDecoder().decode(TYPED_SIGNER_SEED), "[0x01]", "sha256(publicKey)"],
    keySizes: {
      masterSeedBytes: ML_DSA_44_SEED_BYTES,
      childSeedBytes: ML_DSA_44_SEED_BYTES,
      publicKeyBytes: ML_DSA_44_PUBLIC_KEY_BYTES,
      signatureBytes: ML_DSA_44_SIGNATURE_BYTES,
      typedSignatureBytes: ML_DSA_44_TYPED_SIGNATURE_BYTES,
    },
    maxAccountIndex: HD_MAX_ACCOUNT_INDEX,
    migrationCompanion: {
      scheme: "ed25519",
      pathTemplate: `m/44'/${HD_COIN_TYPE}'/{accountIndex}'/0'`,
      domainSeparator: new TextDecoder().decode(HD_ED25519_DOMAIN),
      formula:
        'childSeed = SHA-256(utf8("pqsol-hd-ed25519-v1") || masterSeed32 || u32le(accountIndex))',
      purpose: "Legacy Solana compatibility & 1-click Ed25519 -> ML-DSA-44 migration",
    },
  };
}

/* ------------------------------------------------------------------ */
/* 2. Unified Portfolio Aggregator                                     */
/* ------------------------------------------------------------------ */

function resolvePortfolioProgramIds(overrides = {}) {
  const deploy = readDeployFile() || {};
  const pick = (key, envKey, ...fallbacks) => {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      const v = overrides[key];
      if (!v) return "";
      return toPublicKey(v, key).toBase58();
    }
    const envVal = process.env[envKey];
    if (typeof envVal === "string" && envVal.trim()) return envVal.trim();
    for (const f of fallbacks) {
      if (typeof f === "string" && f.trim()) return f.trim();
    }
    return "";
  };
  return {
    namesProgramId: pick(
      "namesProgramId",
      "NAMES_PROGRAM_ID",
      deploy.namesProgramId,
      deploy.edgeNames?.programId,
    ),
    escrowProgramId: pick(
      "escrowProgramId",
      "ESCROW_PROGRAM_ID",
      deploy.escrowProgramId,
      deploy.edgeEscrow?.programId,
    ),
    squadsProgramId: pick(
      "squadsProgramId",
      "SQUADS_PROGRAM_ID",
      deploy.squadsProgramId,
      deploy.pqSquads?.programId,
    ),
    ammProgramId: pick(
      "ammProgramId",
      "EDGE_AMM_PROGRAM_ID",
      deploy.ammProgramId,
      deploy.edgeAmm?.programId,
    ),
  };
}

function parseTokenAccountItem(item, tokenProgramLabel) {
  const pubkey =
    item?.pubkey?.toBase58?.() ?? (typeof item?.pubkey === "string" ? item.pubkey : "");
  const account = item?.account ?? item;
  const parsed = account?.data?.parsed?.info;
  if (parsed && parsed.mint && parsed.tokenAmount) {
    return {
      address: pubkey,
      mint: String(parsed.mint),
      owner: String(parsed.owner ?? ""),
      program: tokenProgramLabel,
      amount: String(parsed.tokenAmount.amount ?? "0"),
      decimals: Number(parsed.tokenAmount.decimals ?? 0),
      uiAmountString: String(parsed.tokenAmount.uiAmountString ?? "0"),
    };
  }
  let buf = null;
  if (Buffer.isBuffer(account?.data)) buf = account.data;
  else if (account?.data instanceof Uint8Array) buf = Buffer.from(account.data);
  else if (typeof account?.data === "string") buf = Buffer.from(account.data, "base64");
  else if (Array.isArray(account?.data) && typeof account.data[0] === "string") {
    buf = Buffer.from(account.data[0], "base64");
  }
  if (buf && buf.length >= 72) {
    const mint = new PublicKey(buf.subarray(0, 32)).toBase58();
    const owner = new PublicKey(buf.subarray(32, 64)).toBase58();
    const amount = buf.readBigUInt64LE(64).toString();
    return {
      address: pubkey,
      mint,
      owner,
      program: tokenProgramLabel,
      amount,
      decimals: null,
      uiAmountString: null,
    };
  }
  return null;
}

async function fetchBalanceSafe(rpc, pubkey) {
  if (!rpc) return 0n;
  if (typeof rpc.getBalance === "function") {
    const res = await rpc.getBalance(pubkey, "confirmed");
    const val = typeof res === "object" && res !== null ? res.value : res;
    return BigInt(val ?? 0);
  }
  if (typeof rpc.getAccountInfo === "function") {
    const info = await rpc.getAccountInfo(pubkey, "confirmed");
    return BigInt(info?.lamports ?? 0);
  }
  return 0n;
}

async function fetchTokenAccountsSafe(rpc, ownerKey, programId, label) {
  if (!rpc || typeof rpc.getTokenAccountsByOwner !== "function") return [];
  const res = await rpc.getTokenAccountsByOwner(ownerKey, { programId }, "confirmed");
  const rows = Array.isArray(res?.value) ? res.value : Array.isArray(res) ? res : [];
  const out = [];
  for (const row of rows) {
    const parsed = parseTokenAccountItem(row, label);
    if (parsed) out.push(parsed);
  }
  return out;
}

async function fetchSnsSafe(rpc, namesProgramId, addressStr) {
  if (!rpc || !namesProgramId) return { primaryHandle: null, profile: null };
  const map = await reverseResolveBatch(rpc, namesProgramId, [addressStr]);
  const primaryHandle = map[addressStr] ?? null;
  if (!primaryHandle) return { primaryHandle: null, profile: null };
  const profile = await resolvePqProfile(rpc, namesProgramId, primaryHandle);
  return {
    primaryHandle,
    profile: profile?.found
      ? {
          fqdn: profile.fqdn,
          owner: profile.owner,
          target: profile.target,
          domainPda: profile.domainPda,
          records: profile.records,
        }
      : null,
  };
}

async function fetchStreamsSafe(rpc, escrowProgramId, addressStr, nowUnix) {
  if (!rpc || !escrowProgramId || typeof rpc.getProgramAccounts !== "function") {
    return {
      configured: Boolean(escrowProgramId),
      senderCount: 0,
      recipientCount: 0,
      activeCount: 0,
      totalWithdrawableLamports: "0",
      streams: [],
    };
  }
  const pid = toPublicKey(escrowProgramId, "escrowProgramId");
  const discBytes = base58Encode(STREAM_DISCRIMINATOR);
  const [sentRaw, recvRaw] = await Promise.all([
    rpc.getProgramAccounts(pid, {
      filters: [
        { memcmp: { offset: 0, bytes: discBytes } },
        { memcmp: { offset: STREAM_OFFSET_SENDER, bytes: addressStr } },
      ],
    }),
    rpc.getProgramAccounts(pid, {
      filters: [
        { memcmp: { offset: 0, bytes: discBytes } },
        { memcmp: { offset: STREAM_OFFSET_RECIPIENT, bytes: addressStr } },
      ],
    }),
  ]);
  const seen = new Map();
  let senderCount = 0;
  let recipientCount = 0;
  let activeCount = 0;
  let totalWithdrawable = 0n;
  const streams = [];

  for (const row of [...(sentRaw || []), ...(recvRaw || [])]) {
    const pda = row?.pubkey?.toBase58?.() ?? String(row?.pubkey ?? "");
    if (!pda || seen.has(pda)) continue;
    let decoded;
    try {
      decoded = decodeStreamAccount(row?.account?.data);
    } catch {
      continue;
    }
    seen.set(pda, true);
    const isSender = decoded.sender === addressStr;
    const isRecipient = decoded.recipient === addressStr;
    if (isSender) senderCount += 1;
    if (isRecipient) recipientCount += 1;
    if (decoded.status === STREAM_STATUS.ACTIVE) activeCount += 1;
    const withdrawable = isRecipient ? computeWithdrawableAmount(decoded, nowUnix) : 0n;
    totalWithdrawable += withdrawable;
    streams.push({
      streamPda: pda,
      streamId: decoded.streamId.toString(),
      name: decoded.name,
      sender: decoded.sender,
      recipient: decoded.recipient,
      mint: decoded.mint,
      isNative: decoded.isNative,
      status: decoded.statusLabel,
      role: isSender && isRecipient ? "both" : isSender ? "sender" : "recipient",
      withdrawableAmount: withdrawable.toString(),
      depositedAmount: decoded.depositedAmount.toString(),
    });
  }

  return {
    configured: true,
    senderCount,
    recipientCount,
    activeCount,
    totalWithdrawableLamports: totalWithdrawable.toString(),
    streams,
  };
}

async function fetchSquadsSafe(rpc, squadsProgramId, addressStr) {
  if (!rpc || !squadsProgramId || typeof rpc.getProgramAccounts !== "function") {
    return {
      configured: Boolean(squadsProgramId),
      membershipCount: 0,
      multisigs: [],
    };
  }
  const pid = toPublicKey(squadsProgramId, "squadsProgramId");
  const raw = await rpc.getProgramAccounts(pid, {
    filters: [{ memcmp: { offset: 0, bytes: base58Encode(DISC_MULTISIG) } }],
  });
  const multisigs = [];
  for (const row of raw || []) {
    let ms;
    try {
      ms = decodeMultisig(row?.account?.data);
    } catch {
      continue;
    }
    const member = ms.members.find((m) => m.key === addressStr);
    if (!member) continue;
    multisigs.push({
      multisig: row?.pubkey?.toBase58?.() ?? String(row?.pubkey ?? ""),
      threshold: ms.threshold,
      memberCount: ms.members.length,
      permissions: member.permissions,
      transactionIndex: ms.transactionIndex.toString(),
    });
  }
  return {
    configured: true,
    membershipCount: multisigs.length,
    multisigs,
  };
}

async function fetchCreatorFeesSafe(rpc, ammProgramId, addrKey) {
  if (!rpc || !ammProgramId) {
    return {
      configured: Boolean(ammProgramId),
      creatorVaultPda: null,
      accruedLamports: "0",
      accruedPqsol: 0,
    };
  }
  const pid = toPublicKey(ammProgramId, "ammProgramId");
  const vaultPda = deriveCreatorVaultPda(pid, addrKey);
  const lamports = await fetchBalanceSafe(rpc, vaultPda);
  return {
    configured: true,
    creatorVaultPda: vaultPda.toBase58(),
    accruedLamports: lamports.toString(),
    accruedPqsol: Number(lamports) / LAMPORTS_PER_PQSOL,
  };
}

/**
 * Aggregates a unified PQ Phantom portfolio in parallel. Gracefully tolerates
 * missing, uninitialized, or failing optional programs.
 */
export async function getUnifiedPqPortfolio(rpc, address, programIds = {}) {
  const addrKey = toPublicKey(address, "address");
  const addressStr = addrKey.toBase58();
  const ids = resolvePortfolioProgramIds(programIds);
  const nowUnix = BigInt(Math.floor(Date.now() / 1000));

  const settled = async (fn, fallback) => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };

  const emptyStreams = {
    configured: Boolean(ids.escrowProgramId),
    senderCount: 0,
    recipientCount: 0,
    activeCount: 0,
    totalWithdrawableLamports: "0",
    streams: [],
  };
  const emptySquads = {
    configured: Boolean(ids.squadsProgramId),
    membershipCount: 0,
    multisigs: [],
  };
  const emptyFees = {
    configured: Boolean(ids.ammProgramId),
    creatorVaultPda: null,
    accruedLamports: "0",
    accruedPqsol: 0,
  };

  const [
    lamports,
    splTokens,
    token2022,
    sns,
    streams,
    squads,
    creatorFees,
  ] = await Promise.all([
    settled(() => fetchBalanceSafe(rpc, addrKey), 0n),
    settled(() => fetchTokenAccountsSafe(rpc, addrKey, TOKEN_PROGRAM_ID, "spl-token"), []),
    settled(() => fetchTokenAccountsSafe(rpc, addrKey, TOKEN_2022_PROGRAM_ID, "token-2022"), []),
    settled(() => fetchSnsSafe(rpc, ids.namesProgramId, addressStr), {
      primaryHandle: null,
      profile: null,
    }),
    settled(() => fetchStreamsSafe(rpc, ids.escrowProgramId, addressStr, nowUnix), emptyStreams),
    settled(() => fetchSquadsSafe(rpc, ids.squadsProgramId, addressStr), emptySquads),
    settled(() => fetchCreatorFeesSafe(rpc, ids.ammProgramId, addrKey), emptyFees),
  ]);

  const tokens = [...splTokens, ...token2022];

  return {
    address: addressStr,
    nativeBalance: {
      symbol: "PQSOL",
      lamports: lamports.toString(),
      pqsol: Number(lamports) / LAMPORTS_PER_PQSOL,
    },
    tokens,
    tokenCount: tokens.length,
    sns,
    streams,
    squads,
    creatorFees,
    programs: ids,
    fetchedAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* 3. Phantom-Style Pre-Sign Simulation Preview & Provider SDK         */
/* ------------------------------------------------------------------ */

async function rpcJsonCallWallet(endpoint, method, params, timeoutMs = 15_000) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
  });
  if (!res.ok) throw httpError(502, `RPC HTTP ${res.status}`);
  const payload = await res.json();
  if (payload?.error) {
    throw httpError(502, payload.error.message || `RPC ${method} failed`);
  }
  return payload?.result ?? null;
}

function decodeTxMetricsFromWire(wireBuf, programIds = {}) {
  if (!wireBuf || wireBuf.length === 0) {
    throw httpError(400, "wireBase64 decoded to empty bytes");
  }
  // Agave 5 Transaction V2 raw wire bytes begin with 0x82.
  if (wireBuf[0] === 0x82) {
    return analyzeTransactionPqMetrics(wireBuf, { programIds });
  }
  // Otherwise try V0 / legacy VersionedTransaction deserialization.
  try {
    const vtx = VersionedTransaction.deserialize(wireBuf);
    const msg = vtx.message;
    const isV0 = msg.version === 0;
    const staticKeys = (msg.staticAccountKeys || []).map((k) => k.toBase58());
    const compiledInstructions = (msg.compiledInstructions || []).map((ix) => ({
      programIdIndex: ix.programIdIndex,
      accountKeyIndexes: Array.from(ix.accountKeyIndexes || []),
      data: Buffer.from(ix.data || []),
    }));
    const metrics = analyzeTransactionPqMetrics(
      {
        version: isV0 ? 0 : "legacy",
        transaction: {
          signatures: vtx.signatures.map((s) => base58Encode(s)),
          message: {
            header: msg.header,
            staticAccountKeys: staticKeys,
            addressTableLookups: msg.addressTableLookups || [],
            compiledInstructions,
          },
        },
      },
      { programIds },
    );
    // Use exact supplied wire length for V0/legacy preview reporting.
    return {
      ...metrics,
      wireBytes: wireBuf.length,
      exactWire: true,
      shredsUsed: Math.ceil(wireBuf.length / 1228),
      fitsV2Cap: wireBuf.length <= 4928,
    };
  } catch (err) {
    throw httpError(400, `failed to decode transaction wire bytes: ${err?.message || err}`);
  }
}

async function simulateWireTransaction(rpc, wireBase64, addresses) {
  const opts = {
    encoding: "base64",
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    accounts: {
      encoding: "base64",
      addresses,
    },
  };
  if (typeof rpc === "string" && /^https?:\/\//.test(rpc)) {
    const res = await rpcJsonCallWallet(rpc, "simulateTransaction", [wireBase64, opts]);
    return res?.value ?? res ?? null;
  }
  if (typeof rpc?.rpcEndpoint === "string" && /^https?:\/\//.test(rpc.rpcEndpoint)) {
    const res = await rpcJsonCallWallet(rpc.rpcEndpoint, "simulateTransaction", [wireBase64, opts]);
    return res?.value ?? res ?? null;
  }
  if (typeof rpc?.simulateTransaction === "function") {
    const res = await rpc.simulateTransaction(wireBase64, opts);
    return res?.value ?? res ?? null;
  }
  throw httpError(503, "RPC client does not support simulateTransaction");
}

export async function simulatePreSignPreview(
  rpc,
  { wireBase64, feePayer = null, trackedAccounts = [] } = {},
  programIds = {},
) {
  if (typeof wireBase64 !== "string" || !wireBase64.trim()) {
    throw httpError(400, "wireBase64 is required");
  }
  const cleanB64 = wireBase64.trim();
  const wireBuf = Buffer.from(cleanB64, "base64");
  if (wireBuf.length === 0) {
    throw httpError(400, "wireBase64 must be valid non-empty base64");
  }

  const metrics = decodeTxMetricsFromWire(wireBuf, programIds);

  const feePayerKey = feePayer ? toPublicKey(feePayer, "feePayer").toBase58() : metrics.accountKeys[0] || null;
  const candidateAccounts = [];
  if (feePayerKey) candidateAccounts.push(feePayerKey);
  if (Array.isArray(trackedAccounts)) {
    for (const a of trackedAccounts) {
      if (a) candidateAccounts.push(toPublicKey(a, "trackedAccounts[]").toBase58());
    }
  }
  for (const k of metrics.accountKeys.slice(0, 8)) {
    if (k) candidateAccounts.push(k);
  }
  const accountsToTrack = [...new Set(candidateAccounts)].slice(0, 32);

  // Read pre-simulation lamport balances when available.
  const beforeMap = new Map();
  if (accountsToTrack.length > 0 && typeof rpc?.getMultipleAccountsInfo === "function") {
    try {
      const pubkeys = accountsToTrack.map((a) => new PublicKey(a));
      const infos = await rpc.getMultipleAccountsInfo(pubkeys, "confirmed");
      for (let i = 0; i < accountsToTrack.length; i += 1) {
        beforeMap.set(accountsToTrack[i], BigInt(infos?.[i]?.lamports ?? 0));
      }
    } catch {
      // Fallback to simulation preBalances or 0 below.
    }
  }

  const sim = await simulateWireTransaction(rpc, cleanB64, accountsToTrack);
  const err = sim?.err ?? null;
  const ok = err === null;
  const logs = Array.isArray(sim?.logs) ? sim.logs : [];
  const computeUnits = Number(sim?.unitsConsumed ?? metrics.computeUnits ?? 0);
  const simAccounts = Array.isArray(sim?.accounts) ? sim.accounts : [];
  const preBalances = Array.isArray(sim?.preBalances) ? sim.preBalances : null;

  const balanceChanges = [];
  for (let i = 0; i < accountsToTrack.length; i += 1) {
    const address = accountsToTrack[i];
    const afterAcct = simAccounts[i];
    const hasBefore = beforeMap.has(address) || (preBalances && preBalances[i] !== undefined);
    const before = beforeMap.has(address)
      ? beforeMap.get(address)
      : preBalances && preBalances[i] !== undefined
        ? BigInt(preBalances[i])
        : 0n;
    const after = afterAcct && afterAcct.lamports !== undefined && afterAcct.lamports !== null
      ? BigInt(afterAcct.lamports)
      : before;
    const delta = after - before;
    if (hasBefore || (afterAcct && afterAcct.lamports !== undefined)) {
      balanceChanges.push({
        address,
        beforeLamports: before.toString(),
        afterLamports: after.toString(),
        deltaLamports: delta.toString(),
      });
    }
  }

  // Group touched programs cleanly.
  const progMap = new Map();
  for (const ix of metrics.decodedInstructions) {
    const key = ix.programId || ix.program;
    let entry = progMap.get(key);
    if (!entry) {
      entry = {
        programId: ix.programId,
        program: ix.program,
        label: ix.label,
        instructions: [],
      };
      progMap.set(key, entry);
    }
    entry.instructions.push(ix.instruction);
  }
  const programsTouched = Array.from(progMap.values());

  // Human-readable Phantom-style warnings.
  const warnings = [];
  if (!ok) {
    warnings.push(`Simulation failed: ${typeof err === "string" ? err : JSON.stringify(err)}`);
  }
  if (!metrics.fitsV2Cap) {
    warnings.push(`Transaction exceeds Agave 5 single-signer V2 cap (${metrics.wireBytes} > 4928 B)`);
  }
  if (metrics.mlDsaSigners > 1) {
    warnings.push(`Multiple ML-DSA-44 signers (${metrics.mlDsaSigners}) significantly increase wire size`);
  }
  for (const p of programsTouched) {
    if (p.program === "Unknown") {
      warnings.push(`Interacts with unrecognized program ${p.programId || "unknown"}`);
    }
  }
  if (feePayerKey) {
    const fpChange = balanceChanges.find((b) => b.address === feePayerKey);
    if (fpChange) {
      const delta = BigInt(fpChange.deltaLamports);
      if (delta <= -10_000_000_000n) {
        const pqsolOut = Number(-delta) / LAMPORTS_PER_PQSOL;
        warnings.push(`Large outbound balance change on fee payer (-${pqsolOut} PQSOL)`);
      }
    }
  }

  return {
    ok,
    err,
    wireBytes: metrics.wireBytes,
    shredsUsed: metrics.shredsUsed,
    fitsV2Cap: metrics.fitsV2Cap,
    mlDsaSigners: metrics.mlDsaSigners,
    computeUnits,
    logs,
    balanceChanges,
    programsTouched,
    warnings,
  };
}

export const PQ_PROVIDER_SDK_JS = `/* PQ Phantom Browser Provider SDK (window.pqsol) — zero dependencies */
(function (root) {
  "use strict";
  if (root.pqsol && root.pqsol.isPQSol) return;

  var defaultApiBase = "";
  try {
    if (typeof document !== "undefined" && document.currentScript && document.currentScript.src) {
      defaultApiBase = new URL(document.currentScript.src).origin;
    }
  } catch (_err) {
    defaultApiBase = "";
  }

  var listeners = Object.create(null);
  var state = {
    connected: false,
    publicKey: null,
    accounts: [],
    apiBase: defaultApiBase
  };

  function emit(event, payload) {
    var list = listeners[event];
    if (!list || !list.length) return;
    for (var i = 0; i < list.length; i += 1) {
      try { list[i](payload); } catch (_err) { /* isolate listener errors */ }
    }
  }

  function on(event, handler) {
    if (typeof event !== "string" || typeof handler !== "function") return function () {};
    if (!listeners[event]) listeners[event] = [];
    listeners[event].push(handler);
    return function off() {
      var arr = listeners[event];
      if (!arr) return;
      var idx = arr.indexOf(handler);
      if (idx !== -1) arr.splice(idx, 1);
    };
  }

  function off(event, handler) {
    var arr = listeners[event];
    if (!arr) return;
    if (!handler) {
      delete listeners[event];
      return;
    }
    var idx = arr.indexOf(handler);
    if (idx !== -1) arr.splice(idx, 1);
  }

  function requireBridge(methodName) {
    var bridge = root.__pqsolBridge;
    if (!bridge || typeof bridge[methodName] !== "function") {
      throw new Error("PQ Phantom wallet bridge unavailable for " + methodName + "()");
    }
    return bridge[methodName].bind(bridge);
  }

  var provider = {
    isPQSol: true,
    name: "PQ Phantom",
    version: "1.0.0",
    get isConnected() { return state.connected; },
    get publicKey() { return state.publicKey; },
    configure: function (opts) {
      if (opts && typeof opts.apiBase === "string") {
        state.apiBase = opts.apiBase.replace(/\\/+$/, "");
      }
      return provider;
    },
    connect: async function (opts) {
      var fn = root.__pqsolBridge && root.__pqsolBridge.connect;
      if (typeof fn !== "function") {
        throw new Error("PQ Phantom extension/bridge not detected");
      }
      var res = await fn(opts || {});
      var pk = (res && (res.publicKey || (res.accounts && res.accounts[0]))) || null;
      state.connected = Boolean(pk);
      state.publicKey = pk;
      state.accounts = res && Array.isArray(res.accounts) ? res.accounts.slice() : pk ? [pk] : [];
      emit("connect", { publicKey: state.publicKey, accounts: state.accounts.slice() });
      emit("accountChanged", state.publicKey);
      return { publicKey: state.publicKey, accounts: state.accounts.slice() };
    },
    disconnect: async function () {
      if (root.__pqsolBridge && typeof root.__pqsolBridge.disconnect === "function") {
        await root.__pqsolBridge.disconnect();
      }
      state.connected = false;
      state.publicKey = null;
      state.accounts = [];
      emit("disconnect", {});
      emit("accountChanged", null);
    },
    getAccounts: async function () {
      if (root.__pqsolBridge && typeof root.__pqsolBridge.getAccounts === "function") {
        var accts = await root.__pqsolBridge.getAccounts();
        state.accounts = Array.isArray(accts) ? accts.slice() : [];
        state.publicKey = state.accounts[0] || null;
        state.connected = state.accounts.length > 0;
      }
      return state.accounts.slice();
    },
    signTransaction: async function (tx) {
      var fn = requireBridge("signTransaction");
      return fn(tx);
    },
    signAndSendTransaction: async function (tx, opts) {
      var fn = requireBridge("signAndSendTransaction");
      return fn(tx, opts || {});
    },
    signMessage: async function (message) {
      var fn = requireBridge("signMessage");
      return fn(message);
    },
    simulatePreview: async function (params) {
      var url = state.apiBase + "/api/wallet/simulate-preview";
      var res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params || {})
      });
      var data = await res.json();
      if (!res.ok) {
        throw new Error((data && data.error) || ("simulatePreview HTTP " + res.status));
      }
      return data;
    },
    on: on,
    off: off,
    emit: emit
  };

  root.pqsol = provider;
  if (typeof root.dispatchEvent === "function" && typeof root.CustomEvent === "function") {
    root.dispatchEvent(new root.CustomEvent("pqsol#initialized", { detail: provider }));
  }
})(typeof window !== "undefined" ? window : globalThis);
`;

/* ------------------------------------------------------------------ */
/* 4. Express Router Factory                                           */
/* ------------------------------------------------------------------ */

export function createPqWalletRouter({ rpc, programIds = {} } = {}) {
  const router = express.Router();
  router.use(express.json({ limit: "1mb" }));

  router.get(
    "/api/wallet/portfolio/:address",
    wrap(async (req, res) => {
      const portfolio = await getUnifiedPqPortfolio(
        rpc,
        req.params.address,
        programIds,
      );
      res.json(portfolio);
    }),
  );

  router.get("/api/wallet/hd-spec", (_req, res) => {
    res.json(getHdDerivationSpec());
  });

  router.post(
    "/api/wallet/simulate-preview",
    wrap(async (req, res) => {
      const preview = await simulatePreSignPreview(rpc, req.body || {}, programIds);
      res.json(preview);
    }),
  );

  router.get("/api/wallet/provider-sdk.js", (_req, res) => {
    res.set("Content-Type", "application/javascript; charset=utf-8");
    res.set("Cache-Control", "public, max-age=300");
    res.send(PQ_PROVIDER_SDK_JS);
  });

  router.use((err, _req, res, _next) => {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    res.status(status).json({ error: err?.message || "internal error" });
  });

  return router;
}
