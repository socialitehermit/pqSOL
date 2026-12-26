import express from "express";
import WebSocket from "ws";
const WebSocketServer = WebSocket.Server ?? WebSocket.WebSocketServer;
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ED25519_SIGNATURE_BYTES,
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  SCHEME_ED25519,
  SCHEME_ML_DSA_44,
  V2_PREFIX,
  base58Decode,
  base58Encode,
  compileV2Message,
  decodeV2Message,
} from "./pq.js";
import { readDeployFile } from "./config.js";
import { buildReturnToMainnetInstruction } from "./programs.js";
import {
  REVERSE_BATCH_MAX,
  buildSetRecordIx,
  reverseResolveBatch,
} from "./sns-pq.js";
import {
  buildAmmSwapIx,
  estimatePqVsUpstreamWireBytes,
  UPSTREAM_PUMP_PROGRAM_ID,
  UPSTREAM_PUMPSWAP_PROGRAM_ID,
} from "./pump-pq.js";
import {
  STREAMFLOW_TWO_SIGNER_SIG_BYTES,
  measureStreamWireSizes,
} from "./streams.js";
import {
  MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
  PERM_ALL,
  UPSTREAM_SQUADS_V4_MULTI_SIGNER_RANGE,
  buildMultisigCreateIx,
} from "./squads.js";
import { STAKE_PROGRAM_ID } from "./staking.js";
import { deriveStPqsolMintPda, STPQSOL_DECIMALS } from "./stake-pool.js";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { httpError, normalizeEdgenetTxSig, toPublicKey, wrap } from "./util.js";

/*
 * PQ Solscan Wire-Size & Whole-Block Blowup Analyzer (`pq-metrics.js`).
 *
 * Analyzes both live Agave 5 JSON-RPC `getTransaction` / `getBlock` responses
 * (legacy, V0, and V2 with SIMD-0759 typed signatures) and raw V2 wire buffers.
 */

export const SHRED_PAYLOAD_BYTES = 1228;
export const V2_MAX_WIRE_BYTES = MAX_PQ_SINGLE_SIGNER_WIRE_BYTES; // 4,928 B (4 shreds)
export const CAP_8KIB_BYTES = 8192;
export const CAP_12KIB_BYTES = 12288;
export const BLOCK_MAX_COMPUTE_UNITS = 48_000_000;
export const SLOT_DURATION_MS = 200;
export const SLOTS_PER_SECOND = 1000 / SLOT_DURATION_MS; // 5 slots/s at 200 ms

export const CLASSICAL_ED25519_SIGNATURE_BYTES = ED25519_SIGNATURE_BYTES; // 64 B
export const ED25519_TYPED_SIGNATURE_BYTES = 1 + ED25519_SIGNATURE_BYTES; // 65 B

export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const MEMO_V1_PROGRAM_ID = "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo";

const SYSTEM_ID = SystemProgram.programId.toBase58();
const TOKEN_ID = TOKEN_PROGRAM_ID.toBase58();
const TOKEN_2022_ID = TOKEN_2022_PROGRAM_ID.toBase58();
const ATA_ID = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
const COMPUTE_BUDGET_ID = ComputeBudgetProgram.programId.toBase58();

const V2_TX_HEX_RE = /^[0-9a-f]{64}$/i;

/* ------------------------------------------------------------------ */
/* Instruction tag tables (verified against repo programs)             */
/* ------------------------------------------------------------------ */

const BRIDGE_TAGS = Object.freeze({
  0: "InitBridge",
  1: "ReleaseToEdgenet",
  2: "ReturnToMainnet",
  3: "UpdateConfig",
  4: "RotateAuthority",
});

const AMM_TAGS = Object.freeze({
  0: "InitMarketConfig",
  1: "CreateMarket",
  2: "Buy",
  3: "Sell",
  4: "WithdrawTreasury",
  5: "UpdateMarketConfig",
  6: "RotateAuthority",
  7: "CreateMarketPq",
  8: "CollectCreatorFee",
  9: "CreateAmmPool",
  10: "DepositLiquidity",
  11: "WithdrawLiquidity",
  12: "MultiHopSwap",
  13: "AmmSwap",
  14: "SetCreatorFeeSharing",
  15: "DistributeSharedCreatorFees",
  16: "AccrueOrClaimCashback",
  17: "ConfigureBlock0Tax",
  18: "TransferFeeAuthority",
  19: "EnableHolderRewards",
  20: "DistributeHolderRewards",
  21: "InitOrSyncVolumeAccumulator",
  22: "ClaimVolumeIncentives",
});

const ESCROW_TAGS = Object.freeze({
  0: "CreateSchedule",
  1: "ClaimSchedule",
  2: "CancelSchedule",
  3: "CreateStream",
  4: "WithdrawStream",
  5: "CancelStream",
  6: "TransferStream",
  7: "TopupStream",
  8: "TogglePauseStream",
  9: "CrankWithdrawStream",
  10: "CreateAirdrop",
  11: "ClaimAirdrop",
  12: "ClawbackAirdrop",
  13: "UpdateStreamRate",
  14: "CreateVestedAirdrop",
  15: "ClaimVestedAirdrop",
});

const NAMES_TAGS = Object.freeze({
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
});

const SQUADS_TAGS = Object.freeze({
  0: "MultisigCreate",
  1: "ProposalCreate",
  2: "ProposalActivate",
  3: "ProposalApprove",
  4: "ProposalReject",
  5: "ProposalCancel",
  6: "VaultTransactionCreate",
  7: "VaultTransactionExecute",
  8: "ConfigTransactionCreate",
  9: "ConfigTransactionExecute",
  10: "SpendingLimitAdd",
  11: "SpendingLimitRemove",
  12: "SpendingLimitUse",
  13: "TransactionBufferCreate",
  14: "TransactionBufferExtend",
  15: "TransactionBufferClose",
  16: "VaultTransactionCreateFromBuffer",
  17: "BatchCreate",
  18: "BatchAddTransaction",
  19: "BatchExecuteTransaction",
  20: "ProposalClose",
  21: "VaultTransactionAccountsClose",
  22: "BatchAccountsClose",
});

const STAKE_POOL_TAGS = Object.freeze({
  0: "InitPool",
  1: "DepositPqsol",
  2: "WithdrawInstant",
  3: "OrderUnstake",
  4: "ClaimUnstake",
  5: "InjectRewards",
  6: "UpdateConfig",
  7: "RotateManager",
  8: "InitValidatorList",
  9: "AddValidatorToPool",
  10: "IncreaseValidatorStake",
  11: "DecreaseValidatorStake",
  12: "HarvestValidatorStake",
  13: "SetStaker",
  14: "UpdateValidatorListBalance",
  15: "RemoveValidatorFromPool",
  16: "DepositStake",
  17: "WithdrawStake",
});

const MAINNET_VAULT_TAGS = Object.freeze({
  0: "InitVault",
  1: "OpenProposal",
  2: "WriteSig",
  3: "ExecuteUnlock",
  4: "ExecuteRotateRoots",
  5: "CloseProposal",
});

const SYSTEM_TAGS = Object.freeze({
  0: "CreateAccount",
  1: "Assign",
  2: "Transfer",
  3: "CreateAccountWithSeed",
  4: "AdvanceNonceAccount",
  5: "WithdrawNonceAccount",
  6: "InitializeNonceAccount",
  7: "AuthorizeNonceAccount",
  8: "Allocate",
  9: "AllocateWithSeed",
  10: "AssignWithSeed",
  11: "TransferWithSeed",
});

const SPL_TOKEN_TAGS = Object.freeze({
  0: "InitializeMint",
  1: "InitializeAccount",
  2: "InitializeMultisig",
  3: "Transfer",
  4: "Approve",
  5: "Revoke",
  6: "SetAuthority",
  7: "MintTo",
  8: "Burn",
  9: "CloseAccount",
  10: "FreezeAccount",
  11: "ThawAccount",
  12: "TransferChecked",
  13: "ApproveChecked",
  14: "MintToChecked",
  15: "BurnChecked",
  16: "InitializeAccount2",
  17: "SyncNative",
  18: "InitializeAccount3",
  19: "InitializeMultisig2",
  20: "InitializeMint2",
});

const ATA_TAGS = Object.freeze({
  0: "Create",
  1: "CreateIdempotent",
  2: "RecoverNested",
});

const COMPUTE_BUDGET_TAGS = Object.freeze({
  0: "RequestUnitsDeprecated",
  1: "RequestHeapFrame",
  2: "SetComputeUnitLimit",
  3: "SetComputeUnitPrice",
  4: "SetLoadedAccountsDataSizeLimit",
});

const STAKE_TAGS = Object.freeze({
  0: "Initialize",
  1: "Authorize",
  2: "DelegateStake",
  3: "Split",
  4: "Withdraw",
  5: "Deactivate",
  6: "SetLockup",
  7: "Merge",
  8: "AuthorizeWithSeed",
  9: "InitializeChecked",
  10: "AuthorizeChecked",
  11: "AuthorizeCheckedWithSeed",
  12: "SetLockupChecked",
});

/* ------------------------------------------------------------------ */
/* Low-level helpers                                                   */
/* ------------------------------------------------------------------ */

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function compactU16Len(n) {
  const v = Math.max(0, Math.trunc(n));
  if (v < 0x80) return 1;
  if (v < 0x4000) return 2;
  return 3;
}

function popcount32(x) {
  let v = x >>> 0;
  let c = 0;
  while (v) {
    c += v & 1;
    v >>>= 1;
  }
  return c;
}

function toBytes(input) {
  if (!input) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (Array.isArray(input)) return Uint8Array.from(input);
  if (typeof input === "string") {
    if (!input.length) return new Uint8Array(0);
    try {
      return new Uint8Array(base58Decode(input));
    } catch {
      try {
        return new Uint8Array(Buffer.from(input, "base64"));
      } catch {
        return new Uint8Array(0);
      }
    }
  }
  return new Uint8Array(0);
}

function keyToBase58(key) {
  if (!key) return "";
  if (typeof key === "string") return key;
  if (typeof key.toBase58 === "function") return key.toBase58();
  if (key.pubkey) return keyToBase58(key.pubkey);
  try {
    return new PublicKey(key).toBase58();
  } catch {
    return String(key);
  }
}

export function resolveKnownProgramIds(overrides = {}) {
  const deploy = readDeployFile() || {};
  const pick = (...vals) => {
    for (const v of vals) {
      if (v === null || v === false) return "";
      if (typeof v === "string" && v.trim()) return v.trim();
      if (v instanceof PublicKey) return v.toBase58();
    }
    return "";
  };
  return {
    bridgeProgramId: pick(
      overrides.bridgeProgramId,
      process.env.EDGE_BRIDGE_PROGRAM_ID,
      deploy.bridgeProgramId,
      deploy.edgeBridge?.programId,
    ),
    ammProgramId: pick(
      overrides.ammProgramId,
      process.env.EDGE_AMM_PROGRAM_ID,
      deploy.ammProgramId,
      deploy.edgeAmm?.programId,
    ),
    escrowProgramId: pick(
      overrides.escrowProgramId,
      process.env.ESCROW_PROGRAM_ID,
      deploy.escrowProgramId,
      deploy.edgeEscrow?.programId,
    ),
    namesProgramId: pick(
      overrides.namesProgramId,
      process.env.NAMES_PROGRAM_ID,
      deploy.namesProgramId,
      deploy.edgeNames?.programId,
    ),
    squadsProgramId: pick(
      overrides.squadsProgramId,
      process.env.SQUADS_PROGRAM_ID,
      deploy.squadsProgramId,
      deploy.pqSquads?.programId,
    ),
    stakePoolProgramId: pick(
      overrides.stakePoolProgramId,
      process.env.STAKE_POOL_PROGRAM_ID,
      deploy.stakePoolProgramId,
      deploy.pqStakePool?.programId,
    ),
    mainnetVaultProgramId: pick(
      overrides.mainnetVaultProgramId,
      process.env.MAINNET_PQ_VAULT_PROGRAM_ID,
      deploy.mainnetPqVaultProgramId,
      deploy.edgeMainnetVault?.programId,
    ),
  };
}

function buildProgramDirectory(programIds) {
  const map = new Map();
  const add = (id, entry) => {
    if (id) map.set(id, entry);
  };
  add(programIds.bridgeProgramId, {
    program: "edge-bridge",
    label: "PQ Bridge",
    tags: BRIDGE_TAGS,
    mode: "u8",
  });
  add(programIds.ammProgramId, {
    program: "edge-amm",
    label: "PQ Pump / PumpSwap",
    tags: AMM_TAGS,
    mode: "u8",
  });
  add(programIds.escrowProgramId, {
    program: "edge-escrow",
    label: "PQ Streamflow / Escrow",
    tags: ESCROW_TAGS,
    mode: "u8",
  });
  add(programIds.namesProgramId, {
    program: "edge-names",
    label: "PQ SNS (.pq)",
    tags: NAMES_TAGS,
    mode: "u8",
  });
  add(programIds.squadsProgramId, {
    program: "pq-squads",
    label: "PQ Squads v4",
    tags: SQUADS_TAGS,
    mode: "u8",
  });
  add(programIds.stakePoolProgramId, {
    program: "pq-stake-pool",
    label: "PQ Stake Pool",
    tags: STAKE_POOL_TAGS,
    mode: "u8",
  });
  add(programIds.mainnetVaultProgramId, {
    program: "edge-mainnet-vault",
    label: "Mainnet XMSS Vault",
    tags: MAINNET_VAULT_TAGS,
    mode: "u8",
  });
  add(SYSTEM_ID, {
    program: "System",
    label: "System Program",
    tags: SYSTEM_TAGS,
    mode: "u32le",
  });
  add(TOKEN_ID, {
    program: "SPL Token",
    label: "SPL Token",
    tags: SPL_TOKEN_TAGS,
    mode: "u8",
  });
  add(TOKEN_2022_ID, {
    program: "SPL Token",
    label: "SPL Token-2022",
    tags: SPL_TOKEN_TAGS,
    mode: "u8",
  });
  add(ATA_ID, {
    program: "ATA",
    label: "Associated Token Account",
    tags: ATA_TAGS,
    mode: "ata",
  });
  add(COMPUTE_BUDGET_ID, {
    program: "ComputeBudget",
    label: "Compute Budget",
    tags: COMPUTE_BUDGET_TAGS,
    mode: "u8",
  });
  add(MEMO_PROGRAM_ID, {
    program: "Memo",
    label: "Memo v2",
    tags: null,
    mode: "memo",
  });
  add(MEMO_V1_PROGRAM_ID, {
    program: "Memo",
    label: "Memo v1",
    tags: null,
    mode: "memo",
  });
  add(STAKE_PROGRAM_ID, {
    program: "Stake",
    label: "Stake Program",
    tags: STAKE_TAGS,
    mode: "u32le",
  });
  return map;
}

export function decodeInstructionInfo(programId, dataInput, directory, accountCount = 0) {
  const pid = keyToBase58(programId);
  const data = toBytes(dataInput);
  const spec = directory.get(pid);
  if (!spec) {
    return {
      programId: pid,
      program: "Unknown",
      label: pid ? `${pid.slice(0, 6)}...${pid.slice(-4)}` : "Unknown",
      tag: data.length > 0 ? data[0] : null,
      instruction: data.length > 0 ? `Tag${data[0]}` : "Unknown",
      dataBytes: data.length,
      accountCount,
    };
  }
  if (spec.mode === "memo") {
    let text = "";
    try {
      text = Buffer.from(data).toString("utf8").slice(0, 120);
    } catch {
      text = "";
    }
    return {
      programId: pid,
      program: spec.program,
      label: spec.label,
      tag: null,
      instruction: "Memo",
      memo: text,
      dataBytes: data.length,
      accountCount,
    };
  }
  if (spec.mode === "ata") {
    const tag = data.length === 0 ? 0 : data[0];
    return {
      programId: pid,
      program: spec.program,
      label: spec.label,
      tag,
      instruction: spec.tags[tag] ?? `Tag${tag}`,
      dataBytes: data.length,
      accountCount,
    };
  }
  if (spec.mode === "u32le") {
    if (data.length < 4) {
      return {
        programId: pid,
        program: spec.program,
        label: spec.label,
        tag: null,
        instruction: "Unknown",
        dataBytes: data.length,
        accountCount,
      };
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const tag = view.getUint32(0, true);
    return {
      programId: pid,
      program: spec.program,
      label: spec.label,
      tag,
      instruction: spec.tags[tag] ?? `Tag${tag}`,
      dataBytes: data.length,
      accountCount,
    };
  }
  const tag = data.length > 0 ? data[0] : null;
  return {
    programId: pid,
    program: spec.program,
    label: spec.label,
    tag,
    instruction: tag !== null ? (spec.tags[tag] ?? `Tag${tag}`) : "Unknown",
    dataBytes: data.length,
    accountCount,
  };
}

/* ------------------------------------------------------------------ */
/* Raw V2 wire buffer splitter (messageBytes || typedSignatures)       */
/* ------------------------------------------------------------------ */

function computeRawV2MessageLength(buf) {
  if (buf.length < 42) {
    throw new Error("raw V2 transaction too short");
  }
  if (buf[0] !== V2_PREFIX) {
    throw new Error(`expected V2 prefix 0x82, got 0x${buf[0].toString(16)}`);
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const configMask = view.getUint32(4, true);
  const numIx = buf[40];
  const numKeys = buf[41];
  let off = 42 + numKeys * 32 + popcount32(configMask) * 4;
  if (off + numIx * 4 > buf.length) {
    throw new Error("raw V2 transaction truncated in instruction headers");
  }
  let payloadBytes = 0;
  for (let i = 0; i < numIx; i += 1) {
    const numAccounts = buf[off + 1];
    const dataLen = view.getUint16(off + 2, true);
    off += 4;
    payloadBytes += numAccounts + dataLen;
  }
  const msgLen = off + payloadBytes;
  if (msgLen > buf.length) {
    throw new Error("raw V2 transaction truncated in instruction payloads");
  }
  return msgLen;
}

function classifyTypedSigEntry(entry) {
  if (!entry) return null;
  if (typeof entry === "object" && !(entry instanceof Uint8Array) && !Array.isArray(entry)) {
    const scheme = String(entry.scheme ?? entry.type ?? "").toLowerCase();
    if (scheme === "ml-dsa-44" || scheme === "mldsa44" || entry.scheme === SCHEME_ML_DSA_44) {
      return "ml-dsa-44";
    }
    if (scheme === "ed25519" || entry.scheme === SCHEME_ED25519) {
      return "ed25519";
    }
    const pkLen = entry.publicKey?.length ?? entry.publicKeyBytes ?? 0;
    const sigLen = entry.signature?.length ?? entry.signatureBytes ?? 0;
    if (pkLen === 1312 || sigLen === 2420) return "ml-dsa-44";
    if (pkLen === 32 && sigLen === 64) return "ed25519";
    if (entry.bytes) return classifyTypedSigEntry(entry.bytes);
    return null;
  }
  let bytes;
  if (entry instanceof Uint8Array) {
    bytes = entry;
  } else if (Array.isArray(entry)) {
    bytes = Uint8Array.from(entry);
  } else if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (/^[0-9a-f]+$/i.test(trimmed) && trimmed.length >= 130 && trimmed.length % 2 === 0) {
      bytes = Buffer.from(trimmed, "hex");
    } else if (trimmed.length > 120) {
      bytes = Buffer.from(trimmed, "base64");
    } else {
      return null;
    }
  } else {
    return null;
  }
  if (bytes.length === ML_DSA_44_TYPED_SIGNATURE_BYTES && bytes[0] === SCHEME_ML_DSA_44) {
    return "ml-dsa-44";
  }
  if (bytes.length === ED25519_TYPED_SIGNATURE_BYTES && bytes[0] === SCHEME_ED25519) {
    return "ed25519";
  }
  if (bytes.length === ML_DSA_44_TYPED_SIGNATURE_BYTES) return "ml-dsa-44";
  if (bytes.length === CLASSICAL_ED25519_SIGNATURE_BYTES) return "ed25519";
  return null;
}

function buildMetricsResult({
  version,
  mlDsaSigners,
  ed25519Signers,
  messageBytes,
  signatureBytes,
  wireBytes,
  computeUnits,
  accountKeys,
  decodedInstructions,
  exactWire,
}) {
  const totalSigners = mlDsaSigners + ed25519Signers;
  const classicalEquivalentBytes = Math.max(
    1,
    wireBytes - mlDsaSigners * (ML_DSA_44_TYPED_SIGNATURE_BYTES - CLASSICAL_ED25519_SIGNATURE_BYTES),
  );
  const pqOverheadBytes = Math.max(0, wireBytes - classicalEquivalentBytes);
  const overheadRatio = round2(wireBytes / classicalEquivalentBytes);
  const shredsUsed = Math.ceil(wireBytes / SHRED_PAYLOAD_BYTES);

  return {
    version,
    mlDsaSigners,
    ed25519Signers,
    totalSigners,
    messageBytes,
    signatureBytes,
    wireBytes,
    exactWire,
    classicalEquivalentBytes,
    pqOverheadBytes,
    overheadRatio,
    shredsUsed,
    fitsV2Cap: wireBytes <= V2_MAX_WIRE_BYTES,
    fits8KiB: wireBytes <= CAP_8KIB_BYTES,
    fits12KiB: wireBytes <= CAP_12KIB_BYTES,
    computeUnits: computeUnits ?? 0,
    accountKeys,
    decodedInstructions,
  };
}

/* ------------------------------------------------------------------ */
/* 1. Per-Transaction PQ Wire & Shred Analysis                         */
/* ------------------------------------------------------------------ */

export function analyzeTransactionPqMetrics(tx, options = {}) {
  const programIds = resolveKnownProgramIds(options.programIds);
  const directory = buildProgramDirectory(programIds);

  // Case A: Raw V2 wire buffer (Buffer / Uint8Array / { wireBytes })
  const rawBuf =
    tx instanceof Uint8Array
      ? tx
      : tx?.wireBytes instanceof Uint8Array
        ? tx.wireBytes
        : null;
  if (rawBuf) {
    const buf = rawBuf instanceof Uint8Array ? rawBuf : new Uint8Array(rawBuf);
    const msgLen = computeRawV2MessageLength(buf);
    const decoded = decodeV2Message(buf.subarray(0, msgLen));

    let off = msgLen;
    let mlDsaSigners = 0;
    let ed25519Signers = 0;
    while (off < buf.length) {
      const scheme = buf[off];
      if (scheme === SCHEME_ML_DSA_44) {
        if (off + ML_DSA_44_TYPED_SIGNATURE_BYTES > buf.length) {
          throw new Error("raw V2 transaction truncated in ML-DSA-44 typed signature");
        }
        mlDsaSigners += 1;
        off += ML_DSA_44_TYPED_SIGNATURE_BYTES;
      } else if (scheme === SCHEME_ED25519) {
        if (off + ED25519_TYPED_SIGNATURE_BYTES > buf.length) {
          throw new Error("raw V2 transaction truncated in Ed25519 typed signature");
        }
        ed25519Signers += 1;
        off += ED25519_TYPED_SIGNATURE_BYTES;
      } else {
        throw new Error(`unknown V2 typed signature scheme byte: 0x${scheme.toString(16)}`);
      }
    }

    const decodedInstructions = decoded.instructions.map((ix) =>
      decodeInstructionInfo(ix.programId, ix.data, directory, ix.keys.length),
    );
    const accountKeys = decoded.accountKeys.map((k) => k.toBase58());
    const sigBytes = buf.length - msgLen;
    return buildMetricsResult({
      version: 2,
      mlDsaSigners,
      ed25519Signers,
      messageBytes: msgLen,
      signatureBytes: sigBytes,
      wireBytes: buf.length,
      computeUnits: Number(tx?.meta?.computeUnitsConsumed ?? options.computeUnits ?? 0),
      accountKeys,
      decodedInstructions,
      exactWire: true,
    });
  }

  // Case B: JSON-RPC `getTransaction` response (legacy / V0 / Agave 5 V2)
  if (!tx || typeof tx !== "object") {
    throw httpError(400, "transaction object or raw V2 wire buffer is required");
  }
  const message = tx.transaction?.message ?? tx.message ?? {};
  const header = message.header ?? {};
  const rawStaticKeys = message.staticAccountKeys ?? message.accountKeys ?? [];
  const staticKeys = rawStaticKeys.map(keyToBase58);
  const loadedWritable = (tx.meta?.loadedAddresses?.writable ?? []).map(keyToBase58);
  const loadedReadonly = (tx.meta?.loadedAddresses?.readonly ?? []).map(keyToBase58);
  const allKeys = [...staticKeys, ...loadedWritable, ...loadedReadonly];

  const typedSignatures =
    tx.typedSignatures ??
    tx.transaction?.typedSignatures ??
    tx.meta?.typedSignatures ??
    null;
  const signatures = Array.isArray(tx.transaction?.signatures)
    ? tx.transaction.signatures
    : Array.isArray(tx.signatures)
      ? tx.signatures
      : [];

  let version = "legacy";
  if (
    tx.version === 2 ||
    message.version === 2 ||
    Array.isArray(typedSignatures) ||
    signatures.some((s) => typeof s === "string" && V2_TX_HEX_RE.test(s.trim()))
  ) {
    version = 2;
  } else if (
    tx.version === 0 ||
    message.version === 0 ||
    (Array.isArray(message.addressTableLookups) && message.addressTableLookups.length > 0)
  ) {
    version = 0;
  }

  const numRequiredSignatures = Number(
    header.numRequiredSignatures ??
      (Array.isArray(typedSignatures) ? typedSignatures.length : signatures.length) ??
      0,
  );

  // Count ML-DSA-44 vs Ed25519 signers
  let mlDsaSigners = 0;
  let ed25519Signers = 0;
  if (Array.isArray(typedSignatures) && typedSignatures.length > 0) {
    for (const entry of typedSignatures) {
      const kind = classifyTypedSigEntry(entry);
      if (kind === "ml-dsa-44") mlDsaSigners += 1;
      else if (kind === "ed25519") ed25519Signers += 1;
      else if (version === 2) mlDsaSigners += 1;
      else ed25519Signers += 1;
    }
  } else if (Array.isArray(tx.meta?.signatureSchemes) || Array.isArray(tx.signatureSchemes)) {
    const schemes = tx.meta?.signatureSchemes ?? tx.signatureSchemes;
    for (const s of schemes) {
      const kind = String(s).toLowerCase();
      if (kind.includes("ml-dsa") || kind.includes("mldsa")) mlDsaSigners += 1;
      else ed25519Signers += 1;
    }
  } else if (version === 2) {
    let classified = 0;
    for (const sig of signatures) {
      const kind = classifyTypedSigEntry(sig);
      if (kind === "ml-dsa-44") {
        mlDsaSigners += 1;
        classified += 1;
      } else if (kind === "ed25519") {
        ed25519Signers += 1;
        classified += 1;
      }
    }
    if (classified === 0) {
      mlDsaSigners = Math.max(1, numRequiredSignatures);
    } else if (classified < numRequiredSignatures) {
      mlDsaSigners += numRequiredSignatures - classified;
    }
  } else {
    ed25519Signers = numRequiredSignatures || signatures.length;
  }

  // Decode instructions (supports compiledInstructions, instructions, and jsonParsed)
  const rawIxs = message.compiledInstructions ?? message.instructions ?? [];
  const decodedInstructions = [];
  let ixPayloadBytes = 0;
  let legacyIxBytes = 0;

  for (const ix of rawIxs) {
    const programId =
      ix.programId !== undefined
        ? keyToBase58(ix.programId)
        : allKeys[ix.programIdIndex] ?? "";
    const accIndexes = ix.accountKeyIndexes ?? ix.accounts ?? [];
    const dataBytes = toBytes(ix.data);
    ixPayloadBytes += accIndexes.length + dataBytes.length;
    legacyIxBytes +=
      1 +
      compactU16Len(accIndexes.length) +
      accIndexes.length +
      compactU16Len(dataBytes.length) +
      dataBytes.length;
    decodedInstructions.push(
      decodeInstructionInfo(programId, dataBytes, directory, accIndexes.length),
    );
  }

  // Compute messageBytes + signatureBytes
  let messageBytes;
  let signatureBytes;
  if (version === 2) {
    const rawMask =
      message.configMask ?? message.transactionConfigMask ?? message.config_mask;
    const configValuesBytes =
      rawMask !== undefined && rawMask !== null
        ? popcount32(Number(rawMask)) * 4
        : 8; // default V2 config: compute_unit_limit + loaded_accounts_data_size_limit
    messageBytes =
      42 + // prefix(1) + header(3) + configMask(4) + blockhash(32) + numIx(1) + numKeys(1)
      staticKeys.length * 32 +
      configValuesBytes +
      rawIxs.length * 4 +
      ixPayloadBytes;
    signatureBytes =
      mlDsaSigners * ML_DSA_44_TYPED_SIGNATURE_BYTES +
      ed25519Signers * ED25519_TYPED_SIGNATURE_BYTES;
  } else {
    const lookupList = Array.isArray(message.addressTableLookups)
      ? message.addressTableLookups
      : [];
    let lookupBytes = 0;
    if (version === 0) {
      lookupBytes += compactU16Len(lookupList.length);
      for (const l of lookupList) {
        const wLen = (l.writableIndexes ?? []).length;
        const rLen = (l.readonlyIndexes ?? []).length;
        lookupBytes += 32 + compactU16Len(wLen) + wLen + compactU16Len(rLen) + rLen;
      }
    }
    messageBytes =
      (version === 0 ? 1 : 0) +
      3 +
      compactU16Len(staticKeys.length) +
      staticKeys.length * 32 +
      32 +
      compactU16Len(rawIxs.length) +
      legacyIxBytes +
      lookupBytes;
    const totalSigs = mlDsaSigners + ed25519Signers;
    signatureBytes =
      compactU16Len(totalSigs) +
      mlDsaSigners * ML_DSA_44_TYPED_SIGNATURE_BYTES +
      ed25519Signers * CLASSICAL_ED25519_SIGNATURE_BYTES;
  }

  const wireBytes = messageBytes + signatureBytes;
  const computeUnits = Number(tx.meta?.computeUnitsConsumed ?? 0);

  return buildMetricsResult({
    version,
    mlDsaSigners,
    ed25519Signers,
    messageBytes,
    signatureBytes,
    wireBytes,
    computeUnits,
    accountKeys: allKeys,
    decodedInstructions,
    exactWire: false,
  });
}

/* ------------------------------------------------------------------ */
/* 2. Whole-Block Blowup Analyzer                                      */
/* ------------------------------------------------------------------ */

export function analyzeBlockPqMetrics(block, options = {}) {
  const txs = Array.isArray(block?.transactions) ? block.transactions : [];
  const slot = Number(options.slot ?? block?.parentSlot + 1 ?? 0);

  let mlDsaTxCount = 0;
  let ed25519TxCount = 0;
  let totalMlDsaSigners = 0;
  let totalEd25519Signers = 0;
  let totalWireBytes = 0;
  let totalClassicalBytes = 0;
  let totalComputeUnits = 0;
  const programCounts = {};

  for (const tx of txs) {
    let m;
    try {
      m = analyzeTransactionPqMetrics(tx, options);
    } catch {
      continue;
    }
    if (m.mlDsaSigners > 0) mlDsaTxCount += 1;
    else ed25519TxCount += 1;
    totalMlDsaSigners += m.mlDsaSigners;
    totalEd25519Signers += m.ed25519Signers;
    totalWireBytes += m.wireBytes;
    totalClassicalBytes += m.classicalEquivalentBytes;
    totalComputeUnits += m.computeUnits;
    for (const ix of m.decodedInstructions) {
      programCounts[ix.program] = (programCounts[ix.program] ?? 0) + 1;
    }
  }

  const blockBlowupRatio =
    totalClassicalBytes > 0 ? round2(totalWireBytes / totalClassicalBytes) : 1;
  const totalDataShreds =
    totalWireBytes > 0 ? Math.ceil(totalWireBytes / SHRED_PAYLOAD_BYTES) : 0;
  const estimatedIngressMbps = round2(
    (totalWireBytes * 8 * SLOTS_PER_SECOND) / 1_000_000,
  );
  const cuUtilizationPct = round2(
    (totalComputeUnits / BLOCK_MAX_COMPUTE_UNITS) * 100,
  );

  // Compare shred-bandwidth pressure vs CU utilization.
  // Reference baseline: 48M CU/slot vs ~64 data shreds/slot (~78.6 KB/slot ~ 3.14 Mbps)
  // or explicit blowup > 2.5x while CU < 50%.
  let bottleneck = "balanced";
  const shredLoadRatio = totalDataShreds / 64;
  const cuLoadRatio = cuUtilizationPct / 100;
  if (totalWireBytes > 0) {
    if (
      (blockBlowupRatio >= 2.0 && cuUtilizationPct < 50) ||
      shredLoadRatio > cuLoadRatio * 1.5
    ) {
      bottleneck = "shred-bandwidth";
    } else if (cuLoadRatio > shredLoadRatio * 1.5 && cuUtilizationPct >= 25) {
      bottleneck = "compute-units";
    }
  }

  return {
    slot: Number.isFinite(slot) ? slot : 0,
    txCount: mlDsaTxCount + ed25519TxCount,
    mlDsaTxCount,
    ed25519TxCount,
    totalMlDsaSigners,
    totalEd25519Signers,
    totalWireBytes,
    totalClassicalBytes,
    blockBlowupRatio,
    totalDataShreds,
    estimatedIngressMbps,
    totalComputeUnits,
    cuUtilizationPct,
    maxComputeUnits: BLOCK_MAX_COMPUTE_UNITS,
    slotDurationMs: SLOT_DURATION_MS,
    bottleneck,
    programCounts,
  };
}

/* ------------------------------------------------------------------ */
/* 3. Protocol Matrix (all 9 PQSOL protocols vs upstream Solana)       */
/* ------------------------------------------------------------------ */

let matrixCache = { key: null, data: null };

export function buildProtocolMatrix(programIdsOverride = {}) {
  const deploy = readDeployFile() || {};
  const ids = resolveKnownProgramIds(programIdsOverride);
  const cacheKey = JSON.stringify(ids);
  if (matrixCache.key === cacheKey && matrixCache.data) {
    return matrixCache.data;
  }

  const dummyPayer = Keypair.generate().publicKey;
  const dummyOther = Keypair.generate().publicKey;
  const dummyBlockhash = base58Encode(Buffer.alloc(32, 0x22));
  const fallbackPid = (id) => (id ? toPublicKey(id) : Keypair.generate().publicKey);

  const pumpWire = estimatePqVsUpstreamWireBytes({
    programId: ids.ammProgramId || undefined,
  });
  const streamWire = measureStreamWireSizes({
    programId: fallbackPid(ids.escrowProgramId),
    senderSigner: { address: dummyPayer },
    recipient: dummyOther,
    mint: Keypair.generate().publicKey,
    sign: false,
  });

  // Measure exact 1-signer ML-DSA-44 V2 wire sizes using real instruction builders.
  const measure1Signer = (ix) => {
    const compiled = compileV2Message({
      feePayer: dummyPayer,
      recentBlockhash: dummyBlockhash,
      instructions: [ix],
    });
    return compiled.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES;
  };

  const bridgeReturnBytes = measure1Signer(
    buildReturnToMainnetInstruction({
      programId: fallbackPid(ids.bridgeProgramId),
      user: dummyPayer,
      amountLamports: 1_000_000_000n,
      mainnetRecipient: dummyOther,
    }),
  );
  const ammSwapBytes = measure1Signer(
    buildAmmSwapIx({
      programId: fallbackPid(ids.ammProgramId),
      user: dummyPayer,
      mint: dummyOther,
      userBaseTokenAccount: Keypair.generate().publicKey,
      poolIndex: 0,
      isBuy: true,
      amountIn: 1_000_000_000n,
      minOut: 1n,
    }),
  );
  const squadsCreateBytes = measure1Signer(
    buildMultisigCreateIx({
      programId: fallbackPid(ids.squadsProgramId),
      creator: dummyPayer,
      salt: 1n,
      threshold: 1,
      members: [{ key: dummyPayer, permissions: PERM_ALL }],
    }),
  );
  const namesSetRecordBytes = measure1Signer(
    buildSetRecordIx({
      programId: fallbackPid(ids.namesProgramId),
      owner: dummyPayer,
      domain: "alice.pq",
      recordType: "X",
      value: "@alice",
    }),
  );
  // Schedule Tag 0 wire instruction (43-byte fixed header + memo; 4 accounts).
  const escrowPid = fallbackPid(ids.escrowProgramId);
  const escrowScheduleBytes = measure1Signer(
    new TransactionInstruction({
      programId: escrowPid,
      keys: [
        { pubkey: dummyPayer, isSigner: true, isWritable: true },
        { pubkey: dummyOther, isSigner: false, isWritable: false },
        { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
        { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.alloc(1 + 42 + 8, 0),
    }),
  );

  const eFlagsLabel = (flag) => {
    if (flag === 3) return "SBPFv3 (e_flags=3)";
    if (flag === 0) return "SBPFv0 (e_flags=0)";
    return "SBPFv3 (target)";
  };

  const protocols = [
    {
      id: "edge-bridge",
      name: "PQ Bridge (L1 <-> Mainnet)",
      upstream: "Wormhole / Lock-and-Mint Bridge",
      programId: ids.bridgeProgramId || null,
      deployed: Boolean(ids.bridgeProgramId),
      runtime: eFlagsLabel(deploy.edgeBridge?.eFlags),
      elfBytes: deploy.edgeBridge?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: bridgeReturnBytes,
      fitsV2Cap: bridgeReturnBytes <= V2_MAX_WIRE_BYTES,
      upstreamWireBytes: "~250-450 B (Ed25519)",
      notes: "1-signer ReturnToMainnet measured here; ReleaseToEdgenet is 2-of-2 ML-DSA-44 co-signed.",
    },
    {
      id: "edge-mainnet-vault",
      name: "Mainnet XMSS PQ Vault",
      upstream: "Squads / SPL Multisig Vault",
      programId: ids.mainnetVaultProgramId || null,
      deployed: Boolean(ids.mainnetVaultProgramId),
      runtime: eFlagsLabel(deploy.edgeMainnetVault?.eFlags),
      elfBytes: deploy.edgeMainnetVault?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: null,
      fitsV2Cap: null,
      upstreamWireBytes: "Solana Mainnet (Ed25519 tx wrapper)",
      notes: "Stateful XMSS-SHA256-H10 2-of-2 unlock verification on Solana mainnet-beta (SBPFv0).",
    },
    {
      id: "pq-pump",
      name: "PQ Pump (Bonding Curve)",
      upstream: `Pump.fun (${UPSTREAM_PUMP_PROGRAM_ID.slice(0, 8)}...)`,
      programId: ids.ammProgramId || null,
      deployed: Boolean(ids.ammProgramId),
      runtime: eFlagsLabel(deploy.edgeAmm?.eFlags),
      elfBytes: deploy.edgeAmm?.elfBytes ?? null,
      pqSigners: pumpWire.pqsol.signers,
      pqWireBytes: pumpWire.pqsol.totalWireBytes,
      fitsV2Cap: pumpWire.pqsol.fitsLimit,
      upstreamWireBytes: `${pumpWire.upstreamRangeBytes.min}-${pumpWire.upstreamRangeBytes.max} B (2-3 ML-DSA-44 signers)`,
      notes: "Tag 7 CreateMarketPq derives mint & creator ATA as PDAs so launches fit in 1 ML-DSA-44 signer.",
    },
    {
      id: "pq-pumpswap",
      name: "PQ PumpSwap (CPMM DEX)",
      upstream: `PumpSwap (${UPSTREAM_PUMPSWAP_PROGRAM_ID.slice(0, 8)}...)`,
      programId: ids.ammProgramId || null,
      deployed: Boolean(ids.ammProgramId),
      runtime: eFlagsLabel(deploy.edgeAmm?.eFlags),
      elfBytes: deploy.edgeAmm?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: ammSwapBytes,
      fitsV2Cap: ammSwapBytes <= V2_MAX_WIRE_BYTES,
      upstreamWireBytes: "~8,000-11,500 B (pool + LP mint signers)",
      notes: "Tags 9..17: CreateAmmPool, DepositLiquidity, WithdrawLiquidity, MultiHopSwap, AmmSwap, fee sharing, cashback, block-0 tax.",
    },
    {
      id: "pq-squads",
      name: "PQ Squads v4 Multisig",
      upstream: "Squads v4 (SQDS4...)",
      programId: ids.squadsProgramId || null,
      deployed: Boolean(ids.squadsProgramId),
      runtime: eFlagsLabel(deploy.pqSquads?.eFlags),
      elfBytes: deploy.pqSquads?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: squadsCreateBytes,
      fitsV2Cap: squadsCreateBytes <= V2_MAX_WIRE_BYTES,
      upstreamWireBytes: `${UPSTREAM_SQUADS_V4_MULTI_SIGNER_RANGE.minBytes}-${UPSTREAM_SQUADS_V4_MULTI_SIGNER_RANGE.maxBytes} B`,
      notes: "Tags 0..20: PDA multisig/proposal/vault-tx/buffers/batches replaces create_key signer to fit 4,928 B V2 cap.",
    },
    {
      id: "pq-streamflow",
      name: "PQ Streamflow (Vesting Streams)",
      upstream: "Streamflow (@streamflow/common 13.5.0)",
      programId: ids.escrowProgramId || null,
      deployed: Boolean(ids.escrowProgramId),
      runtime: eFlagsLabel(deploy.edgeEscrow?.eFlags),
      elfBytes: deploy.edgeEscrow?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: streamWire.nativeCreate.wireBytes,
      fitsV2Cap: streamWire.nativeCreate.fitsV2Limit,
      upstreamWireBytes: `>${STREAMFLOW_TWO_SIGNER_SIG_BYTES} B (2 signers sigs alone)`,
      notes: "Tags 3..12: native & SPL streams, crank withdraw, and Merkle airdrops; 1 ML-DSA-44 signer.",
    },
    {
      id: "edge-escrow",
      name: "PQ Escrow (Conditional Schedules)",
      upstream: "Custom Timelock Escrow",
      programId: ids.escrowProgramId || null,
      deployed: Boolean(ids.escrowProgramId),
      runtime: eFlagsLabel(deploy.edgeEscrow?.eFlags),
      elfBytes: deploy.edgeEscrow?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: escrowScheduleBytes,
      fitsV2Cap: escrowScheduleBytes <= V2_MAX_WIRE_BYTES,
      upstreamWireBytes: "~240 B (Ed25519)",
      notes: "Tags 0..2: CreateSchedule, ClaimSchedule, CancelSchedule for conditional $PQSOL unlocks.",
    },
    {
      id: "edge-names",
      name: "PQ SNS (.pq Name Service)",
      upstream: "Solana Name Service (SNS-IP-1)",
      programId: ids.namesProgramId || null,
      deployed: Boolean(ids.namesProgramId),
      runtime: eFlagsLabel(deploy.edgeNames?.eFlags),
      elfBytes: deploy.edgeNames?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: namesSetRecordBytes,
      fitsV2Cap: namesSetRecordBytes <= V2_MAX_WIRE_BYTES,
      upstreamWireBytes: "~300 B (Ed25519) / crashes on off-curve owners",
      notes: "Tags 0..16: roots, subdomains, 12 SNS-IP-1 profile records, reverse lookup, listings & offers; off-curve PDA safe.",
    },
    {
      id: "pq-stake-pool",
      name: "PQ Stake Pool & 70/27/3 Fee Loop",
      upstream: "SPL Stake Pool (SPoo1...)",
      programId: ids.stakePoolProgramId || STAKE_PROGRAM_ID,
      deployed: Boolean(ids.stakePoolProgramId),
      runtime: ids.stakePoolProgramId
        ? eFlagsLabel(deploy.pqStakePool?.eFlags)
        : "Native Stake Program",
      elfBytes: deploy.pqStakePool?.elfBytes ?? null,
      pqSigners: 1,
      pqWireBytes: null,
      fitsV2Cap: null,
      upstreamWireBytes: "~7,700+ B (stake account keypair signer)",
      notes: "Tags 0..12: liquid stPQSOL pool, escrowed delayed unstake, multi-validator Stake CPI & 70/27/3 fee loop.",
    },
  ];

  const data = {
    network: deploy.network || "pqsol-l1",
    v2MaxWireBytes: V2_MAX_WIRE_BYTES,
    shredPayloadBytes: SHRED_PAYLOAD_BYTES,
    mlDsa44TypedSigBytes: ML_DSA_44_TYPED_SIGNATURE_BYTES,
    classicalEd25519SigBytes: CLASSICAL_ED25519_SIGNATURE_BYTES,
    blockMaxComputeUnits: BLOCK_MAX_COMPUTE_UNITS,
    slotDurationMs: SLOT_DURATION_MS,
    protocolCount: protocols.length,
    protocols,
  };
  matrixCache = { key: cacheKey, data };
  return data;
}

/* ------------------------------------------------------------------ */
/* RPC fetch helpers (supports Connection, mocks, or HTTP URL string)  */
/* ------------------------------------------------------------------ */

async function rpcJsonCall(endpoint, method, params, timeoutMs = 15_000) {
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

async function fetchTransactionForMetrics(rpc, sig) {
  const opts = {
    encoding: "json",
    commitment: "confirmed",
    maxSupportedTransactionVersion: 2,
  };
  if (typeof rpc === "string" && /^https?:\/\//.test(rpc)) {
    return rpcJsonCall(rpc, "getTransaction", [sig, opts]);
  }
  if (typeof rpc?.rpcEndpoint === "string" && /^https?:\/\//.test(rpc.rpcEndpoint)) {
    return rpcJsonCall(rpc.rpcEndpoint, "getTransaction", [sig, opts]);
  }
  if (typeof rpc?.getTransaction === "function") {
    return rpc.getTransaction(sig, opts);
  }
  throw httpError(503, "RPC client does not support getTransaction");
}

async function fetchBlockForMetrics(rpc, slot) {
  const opts = {
    encoding: "json",
    transactionDetails: "full",
    rewards: false,
    maxSupportedTransactionVersion: 2,
  };
  if (typeof rpc === "string" && /^https?:\/\//.test(rpc)) {
    return rpcJsonCall(rpc, "getBlock", [slot, opts]);
  }
  if (typeof rpc?.rpcEndpoint === "string" && /^https?:\/\//.test(rpc.rpcEndpoint)) {
    return rpcJsonCall(rpc.rpcEndpoint, "getBlock", [slot, opts]);
  }
  if (typeof rpc?.getBlock === "function") {
    return rpc.getBlock(slot, opts);
  }
  throw httpError(503, "RPC client does not support getBlock");
}

async function fetchSlotFinalized(rpc) {
  if (typeof rpc === "string" && /^https?:\/\//.test(rpc)) {
    const res = await rpcJsonCall(rpc, "getSlot", [{ commitment: "finalized" }]);
    return Number(res ?? 0);
  }
  if (typeof rpc?.rpcEndpoint === "string" && /^https?:\/\//.test(rpc.rpcEndpoint)) {
    const res = await rpcJsonCall(rpc.rpcEndpoint, "getSlot", [{ commitment: "finalized" }]);
    return Number(res ?? 0);
  }
  if (typeof rpc?.getSlot === "function") {
    const res = await rpc.getSlot("finalized");
    return Number(res ?? 0);
  }
  throw httpError(503, "RPC client does not support getSlot");
}

async function fetchTokenLargestAccounts(rpc, mintKey) {
  const mintStr = mintKey.toBase58();
  if (typeof rpc === "string" && /^https?:\/\//.test(rpc)) {
    const res = await rpcJsonCall(rpc, "getTokenLargestAccounts", [mintStr, { commitment: "confirmed" }]);
    return Array.isArray(res?.value) ? res.value : [];
  }
  if (typeof rpc?.rpcEndpoint === "string" && /^https?:\/\//.test(rpc.rpcEndpoint)) {
    const res = await rpcJsonCall(rpc.rpcEndpoint, "getTokenLargestAccounts", [mintStr, { commitment: "confirmed" }]);
    return Array.isArray(res?.value) ? res.value : [];
  }
  if (typeof rpc?.getTokenLargestAccounts === "function") {
    const res = await rpc.getTokenLargestAccounts(mintKey, "confirmed");
    return Array.isArray(res?.value) ? res.value : Array.isArray(res) ? res : [];
  }
  throw httpError(503, "RPC client does not support getTokenLargestAccounts");
}

async function fetchTokenSupply(rpc, mintKey) {
  const mintStr = mintKey.toBase58();
  if (typeof rpc === "string" && /^https?:\/\//.test(rpc)) {
    const res = await rpcJsonCall(rpc, "getTokenSupply", [mintStr, { commitment: "confirmed" }]);
    return res?.value ?? null;
  }
  if (typeof rpc?.rpcEndpoint === "string" && /^https?:\/\//.test(rpc.rpcEndpoint)) {
    const res = await rpcJsonCall(rpc.rpcEndpoint, "getTokenSupply", [mintStr, { commitment: "confirmed" }]);
    return res?.value ?? null;
  }
  if (typeof rpc?.getTokenSupply === "function") {
    const res = await rpc.getTokenSupply(mintKey, "confirmed");
    return res?.value ?? res ?? null;
  }
  throw httpError(503, "RPC client does not support getTokenSupply");
}

function parseTokenAccountOwner(accountInfo) {
  if (!accountInfo) return null;
  const parsedOwner = accountInfo?.data?.parsed?.info?.owner;
  if (typeof parsedOwner === "string" && parsedOwner.length > 0) return parsedOwner;
  let buf = null;
  if (Buffer.isBuffer(accountInfo.data)) buf = accountInfo.data;
  else if (accountInfo.data instanceof Uint8Array) buf = Buffer.from(accountInfo.data);
  else if (typeof accountInfo.data === "string") buf = Buffer.from(accountInfo.data, "base64");
  else if (Array.isArray(accountInfo.data) && typeof accountInfo.data[0] === "string") {
    buf = Buffer.from(accountInfo.data[0], "base64");
  }
  if (buf && buf.length >= 64) {
    try {
      return new PublicKey(buf.subarray(32, 64)).toBase58();
    } catch {
      return null;
    }
  }
  return null;
}

function calcPctOfSupply(amountRaw, supplyRaw) {
  const amt = BigInt(amountRaw ?? 0);
  const sup = BigInt(supplyRaw ?? 0);
  if (sup <= 0n || amt <= 0n) return 0;
  // 4-decimal basis points (10000 = 100.00%) rounded to 2 decimal places
  const bpsTimes100 = (amt * 10000n) / sup;
  return Number(bpsTimes100) / 100;
}

function computeProgramStatsFromDb(db, directory) {
  const empty = {
    hasDb: false,
    totalTxs: 0,
    totalVerifiedV2Txs: 0,
    v2AdoptionPct: 0,
    avgV2WireBytes: 0,
    archiveCounts: { txArchive: 0, pqTxArchive: 0 },
    programs: [],
  };
  if (!db || typeof db.prepare !== "function") return empty;

  let txRows = [];
  let pqRows = [];
  try {
    txRows = db
      .prepare("SELECT signature, version, is_post_quantum, summary_json FROM tx_archive")
      .all();
  } catch {
    txRows = [];
  }
  try {
    pqRows = db
      .prepare("SELECT txid, wire_bytes, summary_json FROM pq_tx_archive")
      .all();
  } catch {
    pqRows = [];
  }

  const byProgram = new Map();
  const ensure = (rawIdOrName) => {
    const keyStr = String(rawIdOrName || "Unknown");
    const spec = directory.get(keyStr);
    const canonicalProgram = spec?.program || keyStr;
    let entry = byProgram.get(canonicalProgram);
    if (!entry) {
      let matchedId = spec ? keyStr : null;
      let matchedLabel = spec?.label || canonicalProgram;
      if (!matchedId) {
        for (const [pid, meta] of directory.entries()) {
          if (meta.program === canonicalProgram) {
            matchedId = pid;
            matchedLabel = meta.label;
            break;
          }
        }
      }
      entry = {
        program: canonicalProgram,
        programId: matchedId,
        label: matchedLabel,
        totalTxs: 0,
        v2Txs: 0,
        v2WireSum: 0,
        v2WireCount: 0,
      };
      byProgram.set(canonicalProgram, entry);
    }
    return entry;
  };

  const extractPrograms = (summary) => {
    const found = new Set();
    if (!summary || typeof summary !== "object") return found;
    if (Array.isArray(summary.programs)) {
      for (const p of summary.programs) {
        if (typeof p === "string" && p.trim()) found.add(p.trim());
        else if (p && typeof p === "object") {
          const id = p.programId || p.program || p.name;
          if (id) found.add(String(id));
        }
      }
    }
    if (Array.isArray(summary.programIds)) {
      for (const pid of summary.programIds) {
        if (typeof pid === "string" && pid.trim()) found.add(pid.trim());
      }
    }
    if (Array.isArray(summary.instructions)) {
      for (const ix of summary.instructions) {
        const id = ix?.programId || ix?.program;
        if (typeof id === "string" && id.trim()) found.add(id.trim());
      }
    }
    if (Array.isArray(summary.decodedInstructions)) {
      for (const ix of summary.decodedInstructions) {
        const id = ix?.programId || ix?.program;
        if (typeof id === "string" && id.trim()) found.add(id.trim());
      }
    }
    if (typeof summary.programId === "string" && summary.programId.trim()) {
      found.add(summary.programId.trim());
    }
    if (typeof summary.program === "string" && summary.program.trim()) {
      found.add(summary.program.trim());
    }
    return found;
  };

  const seenTxIds = new Set();
  const pqWireByTxid = new Map();
  for (const row of pqRows) {
    const id = String(row.txid || "").toLowerCase();
    const wire = Number(row.wire_bytes ?? 0);
    if (id && Number.isFinite(wire) && wire > 0) pqWireByTxid.set(id, wire);
  }

  let totalTxs = 0;
  let totalVerifiedV2Txs = 0;
  let totalV2WireBytes = 0;
  let totalV2WireCount = 0;

  for (const row of txRows) {
    const sig = String(row.signature || "").toLowerCase();
    if (sig) seenTxIds.add(sig);
    let summary = {};
    try {
      summary = JSON.parse(row.summary_json || "{}");
    } catch {
      summary = {};
    }
    const isV2 =
      String(row.version ?? "") === "2" ||
      Number(row.is_post_quantum ?? 0) === 1 ||
      pqWireByTxid.has(sig);
    const wireBytes =
      Number(summary.wireBytes ?? summary.wire_bytes ?? 0) ||
      pqWireByTxid.get(sig) ||
      0;

    totalTxs += 1;
    if (isV2) {
      totalVerifiedV2Txs += 1;
      if (wireBytes > 0) {
        totalV2WireBytes += wireBytes;
        totalV2WireCount += 1;
      }
    }

    const progs = extractPrograms(summary);
    const touched = new Set();
    for (const p of progs) {
      const entry = ensure(p);
      if (touched.has(entry.program)) continue;
      touched.add(entry.program);
      entry.totalTxs += 1;
      if (isV2) {
        entry.v2Txs += 1;
        if (wireBytes > 0) {
          entry.v2WireSum += wireBytes;
          entry.v2WireCount += 1;
        }
      }
    }
  }

  // Include pq_tx_archive entries that were not already in tx_archive.
  for (const row of pqRows) {
    const id = String(row.txid || "").toLowerCase();
    if (!id || seenTxIds.has(id)) continue;
    seenTxIds.add(id);
    let summary = {};
    try {
      summary = JSON.parse(row.summary_json || "{}");
    } catch {
      summary = {};
    }
    const wireBytes = Number(row.wire_bytes ?? 0);
    totalTxs += 1;
    totalVerifiedV2Txs += 1;
    if (wireBytes > 0) {
      totalV2WireBytes += wireBytes;
      totalV2WireCount += 1;
    }
    const progs = extractPrograms(summary);
    const touched = new Set();
    for (const p of progs) {
      const entry = ensure(p);
      if (touched.has(entry.program)) continue;
      touched.add(entry.program);
      entry.totalTxs += 1;
      entry.v2Txs += 1;
      if (wireBytes > 0) {
        entry.v2WireSum += wireBytes;
        entry.v2WireCount += 1;
      }
    }
  }

  const programs = Array.from(byProgram.values())
    .map((p) => ({
      program: p.program,
      programId: p.programId,
      label: p.label,
      totalTxs: p.totalTxs,
      v2Txs: p.v2Txs,
      v2AdoptionPct: p.totalTxs > 0 ? round2((p.v2Txs / p.totalTxs) * 100) : 0,
      avgV2WireBytes: p.v2WireCount > 0 ? round2(p.v2WireSum / p.v2WireCount) : 0,
    }))
    .sort((a, b) => b.totalTxs - a.totalTxs || a.program.localeCompare(b.program));

  return {
    hasDb: true,
    totalTxs,
    totalVerifiedV2Txs,
    v2AdoptionPct: totalTxs > 0 ? round2((totalVerifiedV2Txs / totalTxs) * 100) : 0,
    avgV2WireBytes: totalV2WireCount > 0 ? round2(totalV2WireBytes / totalV2WireCount) : 0,
    archiveCounts: {
      txArchive: txRows.length,
      pqTxArchive: pqRows.length,
    },
    programs,
  };
}

function csvEscape(val) {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function queryAddressActivityFromDb(db, addressStr, { type = "all", limit = 50 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  if (!db || typeof db.prepare !== "function") {
    return { hasDb: false, items: [] };
  }

  const items = [];
  if (type !== "transfers") {
    let tradeRows = [];
    try {
      tradeRows = db
        .prepare(
          `SELECT mint, side, trader, edge_amount, token_amount, fee, signature, slot, block_time
             FROM trades_cache
            WHERE trader = ?
            ORDER BY COALESCE(block_time, 0) DESC, id DESC
            LIMIT ?`,
        )
        .all(addressStr, safeLimit);
    } catch {
      tradeRows = [];
    }
    for (const r of tradeRows) {
      items.push({
        type: "defi",
        side: String(r.side || "swap"),
        signature: String(r.signature || ""),
        slot: Number(r.slot ?? 0),
        blockTime: r.block_time === null || r.block_time === undefined ? null : Number(r.block_time),
        mint: String(r.mint || ""),
        amountEdge: String(r.edge_amount ?? "0"),
        amountToken: String(r.token_amount ?? "0"),
        fee: String(r.fee ?? "0"),
        status: "success",
        counterparty: null,
        counterpartyHandle: null,
      });
    }
  }

  if (type !== "defi") {
    let txRows = [];
    try {
      txRows = db
        .prepare(
          `SELECT a.signature, a.slot, a.block_time, a.err_json, t.status, t.fee, t.version, t.is_post_quantum, t.summary_json
             FROM tx_archive_accounts a
             LEFT JOIN tx_archive t ON t.signature = a.signature
            WHERE a.account = ?
            ORDER BY a.slot DESC
            LIMIT ?`,
        )
        .all(addressStr, safeLimit);
    } catch {
      txRows = [];
    }
    const seenSigs = new Set(items.map((it) => it.signature));
    for (const r of txRows) {
      const sig = String(r.signature || "");
      if (type === "all" && seenSigs.has(sig)) continue;
      let summary = {};
      try {
        summary = JSON.parse(r.summary_json || "{}");
      } catch {
        summary = {};
      }
      const counterparty =
        typeof summary.counterparty === "string" && summary.counterparty
          ? summary.counterparty
          : typeof summary.to === "string" && summary.to !== addressStr
            ? summary.to
            : typeof summary.from === "string" && summary.from !== addressStr
              ? summary.from
              : null;
      items.push({
        type: "transfer",
        side: String(summary.side || (Number(r.is_post_quantum) === 1 ? "v2-tx" : "tx")),
        signature: sig,
        slot: Number(r.slot ?? 0),
        blockTime: r.block_time === null || r.block_time === undefined ? null : Number(r.block_time),
        mint: summary.mint ? String(summary.mint) : null,
        amountEdge: summary.amountLamports !== undefined ? String(summary.amountLamports) : null,
        amountToken: summary.amountToken !== undefined ? String(summary.amountToken) : null,
        fee: String(r.fee ?? summary.fee ?? 0),
        status: r.status || (r.err_json && r.err_json !== "null" ? "failed" : "success"),
        counterparty,
        counterpartyHandle: null,
        isPostQuantum: Number(r.is_post_quantum ?? 0) === 1 || String(r.version ?? "") === "2",
      });
    }
  }

  items.sort((a, b) => {
    const btDiff = (b.blockTime ?? 0) - (a.blockTime ?? 0);
    if (btDiff !== 0) return btDiff;
    return (b.slot ?? 0) - (a.slot ?? 0);
  });

  return { hasDb: true, items: items.slice(0, safeLimit) };
}

function queryTokenLeaderboard(db, resolved) {
  const byMint = new Map();

  // Always include canonical stPQSOL liquid staking token when configured.
  if (resolved.stakePoolProgramId) {
    try {
      const [mintPda] = deriveStPqsolMintPda(resolved.stakePoolProgramId);
      const mintStr = mintPda.toBase58();
      byMint.set(mintStr, {
        mint: mintStr,
        symbol: "stPQSOL",
        name: "Liquid Staked PQSOL",
        imageUrl: "/stpqsol.png",
        decimals: STPQSOL_DECIMALS,
        type: "stPQSOL",
        tradeCount: 0,
        volumeEdgeLamports: 0n,
      });
    } catch {
      // Ignore malformed stakePoolProgramId override.
    }
  }

  const hasDb = Boolean(db && typeof db.prepare === "function");
  if (!hasDb) {
    const tokens = Array.from(byMint.values()).map((t, idx) => ({
      rank: idx + 1,
      mint: t.mint,
      symbol: t.symbol,
      name: t.name,
      imageUrl: t.imageUrl,
      decimals: t.decimals,
      type: t.type,
      tradeCount: t.tradeCount,
      volumeEdge: Number(t.volumeEdgeLamports) / 1e9,
    }));
    return { hasDb: false, count: tokens.length, tokens };
  }

  const ensureMeme = (mint) => {
    let entry = byMint.get(mint);
    if (!entry) {
      entry = {
        mint,
        symbol: null,
        name: null,
        imageUrl: null,
        decimals: 6,
        type: "meme",
        tradeCount: 0,
        volumeEdgeLamports: 0n,
      };
      byMint.set(mint, entry);
    }
    return entry;
  };

  try {
    const known = db.prepare("SELECT mint FROM known_markets").all();
    for (const row of known) {
      if (row.mint) ensureMeme(String(row.mint));
    }
  } catch {
    // Table may not exist on partial DB.
  }

  try {
    const metaRows = db
      .prepare("SELECT id, name, symbol, image_url, document FROM token_metadata")
      .all();
    for (const row of metaRows) {
      let doc = {};
      try {
        doc = JSON.parse(row.document || "{}");
      } catch {
        doc = {};
      }
      const mint = String(doc.mint || row.id || "");
      if (!mint) continue;
      const entry = ensureMeme(mint);
      if (entry.type !== "stPQSOL") {
        entry.name = row.name || entry.name;
        entry.symbol = row.symbol || entry.symbol;
        entry.imageUrl = row.image_url || entry.imageUrl;
        if (Number.isInteger(doc.decimals)) entry.decimals = doc.decimals;
      }
    }
  } catch {
    // Table may not exist on partial DB.
  }

  try {
    const trades = db.prepare("SELECT mint, edge_amount FROM trades_cache").all();
    for (const row of trades) {
      if (!row.mint) continue;
      const entry = ensureMeme(String(row.mint));
      entry.tradeCount += 1;
      try {
        entry.volumeEdgeLamports += BigInt(row.edge_amount ?? 0);
      } catch {
        // Ignore unparseable amount string.
      }
    }
  } catch {
    // Table may not exist on partial DB.
  }

  const tokens = Array.from(byMint.values())
    .sort((a, b) => {
      if (a.type === "stPQSOL" && b.type !== "stPQSOL") return -1;
      if (b.type === "stPQSOL" && a.type !== "stPQSOL") return 1;
      if (b.volumeEdgeLamports !== a.volumeEdgeLamports) {
        return b.volumeEdgeLamports > a.volumeEdgeLamports ? 1 : -1;
      }
      if (b.tradeCount !== a.tradeCount) return b.tradeCount - a.tradeCount;
      return a.mint.localeCompare(b.mint);
    })
    .map((t, idx) => ({
      rank: idx + 1,
      mint: t.mint,
      symbol: t.symbol || `${t.mint.slice(0, 4)}…`,
      name: t.name || t.mint,
      imageUrl: t.imageUrl,
      decimals: t.decimals,
      type: t.type,
      tradeCount: t.tradeCount,
      volumeEdge: Number(t.volumeEdgeLamports) / 1e9,
      volumeEdgeLamports: t.volumeEdgeLamports.toString(),
    }));

  return { hasDb: true, count: tokens.length, tokens };
}

/* ------------------------------------------------------------------ */
/* 4. WebSocket Firehose (/ws/explorer)                                */
/* ------------------------------------------------------------------ */

export function attachPqFirehoseWs(
  httpServer,
  { rpc, intervalMs = 1000, programIds = {} } = {},
) {
  const resolved = resolveKnownProgramIds(programIds);
  const pollMs = Math.max(100, Number(intervalMs) || 1000);
  const wss = new WebSocketServer({ noServer: true });
  let lastSlot = -1;
  let lastPayload = null;
  let timer = null;
  let polling = false;
  let closed = false;

  const broadcast = (payload) => {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        try {
          client.send(data);
        } catch {
          // Ignore broken client socket; ws will emit close.
        }
      }
    }
  };

  const pollOnce = async () => {
    if (closed || polling || wss.clients.size === 0 || !rpc) return;
    polling = true;
    try {
      const slot = await fetchSlotFinalized(rpc);
      if (!Number.isSafeInteger(slot) || slot <= lastSlot) return;
      lastSlot = slot;
      let metrics = null;
      try {
        const block = await fetchBlockForMetrics(rpc, slot);
        if (block) {
          metrics = analyzeBlockPqMetrics(block, { slot, programIds: resolved });
        }
      } catch {
        metrics = null;
      }
      const frame = {
        type: "block-metrics",
        slot,
        timestamp: Date.now(),
        metrics,
      };
      lastPayload = frame;
      broadcast(frame);
    } catch {
      // Transient RPC error — try again on next interval tick.
    } finally {
      polling = false;
    }
  };

  const startTimer = () => {
    if (timer || closed) return;
    timer = setInterval(() => {
      void pollOnce();
    }, pollMs);
    if (typeof timer.unref === "function") timer.unref();
    void pollOnce();
  };

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const onUpgrade = (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      return;
    }
    if (pathname !== "/ws/explorer") return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  };

  wss.on("connection", (ws) => {
    if (lastPayload && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(lastPayload));
      } catch {
        // Ignore immediate disconnect.
      }
    }
    startTimer();
    ws.on("close", () => {
      if (wss.clients.size === 0) stopTimer();
    });
    ws.on("error", () => {
      if (wss.clients.size === 0) stopTimer();
    });
  });

  const close = () => {
    if (closed) return;
    closed = true;
    stopTimer();
    httpServer.off("upgrade", onUpgrade);
    for (const client of wss.clients) {
      try {
        client.close();
      } catch {
        // Ignore close error.
      }
    }
    wss.close();
  };

  httpServer.on("upgrade", onUpgrade);
  httpServer.on("close", close);

  return { wss, broadcast, close };
}

/* ------------------------------------------------------------------ */
/* 5. Express Router Factory                                           */
/* ------------------------------------------------------------------ */

export function createPqMetricsRouter({ rpc, programIds = {}, db = null } = {}) {
  const router = express.Router();
  const resolved = resolveKnownProgramIds(programIds);
  const directory = buildProgramDirectory(resolved);

  router.get(
    "/api/pq/tx-metrics/:sig",
    wrap(async (req, res) => {
      const sig = normalizeEdgenetTxSig(req.params.sig);
      if (!sig) throw httpError(400, "invalid transaction signature or V2 txid");
      const tx = await fetchTransactionForMetrics(rpc, sig);
      if (!tx) throw httpError(404, "transaction not found");
      const metrics = analyzeTransactionPqMetrics(tx, { programIds: resolved });

      let handles = {};
      if (resolved.namesProgramId && metrics.accountKeys.length > 0 && rpc) {
        try {
          const validKeys = metrics.accountKeys
            .filter((k) => {
              try {
                toPublicKey(k);
                return true;
              } catch {
                return false;
              }
            })
            .slice(0, REVERSE_BATCH_MAX);
          if (validKeys.length > 0) {
            handles = await reverseResolveBatch(
              rpc,
              resolved.namesProgramId,
              validKeys,
            );
          }
        } catch {
          handles = {};
        }
      }

      res.json({
        signature: sig,
        ...metrics,
        handles,
      });
    }),
  );

  router.get(
    "/api/pq/block-metrics/:slot",
    wrap(async (req, res) => {
      const raw = String(req.params.slot ?? "").trim();
      if (!/^\d+$/.test(raw)) {
        throw httpError(400, "slot must be a non-negative integer");
      }
      const slot = Number(raw);
      if (!Number.isSafeInteger(slot) || slot < 0) {
        throw httpError(400, "slot must be a safe non-negative integer");
      }
      const block = await fetchBlockForMetrics(rpc, slot);
      if (!block) throw httpError(404, "block not found");
      res.json(analyzeBlockPqMetrics(block, { slot, programIds: resolved }));
    }),
  );

  router.get("/api/pq/protocol-matrix", (_req, res) => {
    res.json(buildProtocolMatrix(programIds));
  });

  router.get(
    "/api/pq/token-holders/:mint",
    wrap(async (req, res) => {
      const mintKey = toPublicKey(req.params.mint, "mint");
      const [largest, supply] = await Promise.all([
        fetchTokenLargestAccounts(rpc, mintKey),
        fetchTokenSupply(rpc, mintKey),
      ]);
      const supplyAmount = String(supply?.amount ?? "0");
      const supplyDecimals = Number(supply?.decimals ?? 0);

      // Resolve token account owners when getMultipleAccountsInfo is available.
      const ownerByAccount = new Map();
      if (largest.length > 0 && typeof rpc?.getMultipleAccountsInfo === "function") {
        try {
          const keys = largest.map((h) => toPublicKey(h.address));
          const infos = await rpc.getMultipleAccountsInfo(keys);
          for (let i = 0; i < largest.length; i += 1) {
            const owner = parseTokenAccountOwner(infos?.[i]);
            if (owner) ownerByAccount.set(String(largest[i].address), owner);
          }
        } catch {
          // Proceed without owners if account lookup fails.
        }
      }

      let handles = {};
      if (resolved.namesProgramId && largest.length > 0 && rpc) {
        try {
          const candidates = [];
          for (const h of largest) {
            const addr = String(h.address);
            const owner = ownerByAccount.get(addr);
            if (owner) candidates.push(owner);
            candidates.push(addr);
          }
          const unique = [...new Set(candidates)].slice(0, REVERSE_BATCH_MAX);
          if (unique.length > 0) {
            handles = await reverseResolveBatch(rpc, resolved.namesProgramId, unique);
          }
        } catch {
          handles = {};
        }
      }

      const holders = largest.map((h, idx) => {
        const address = String(h.address);
        const owner = ownerByAccount.get(address) ?? null;
        const amount = String(h.amount ?? "0");
        const decimals = Number(h.decimals ?? supplyDecimals);
        const uiAmount =
          h.uiAmount !== undefined && h.uiAmount !== null
            ? Number(h.uiAmount)
            : Number(amount) / 10 ** decimals;
        const handle = (owner && handles[owner]) || handles[address] || null;
        return {
          rank: idx + 1,
          address,
          owner,
          handle,
          amount,
          decimals,
          uiAmount,
          uiAmountString: String(h.uiAmountString ?? uiAmount),
          pctOfSupply: calcPctOfSupply(amount, supplyAmount),
        };
      });

      res.json({
        mint: mintKey.toBase58(),
        supply: {
          amount: supplyAmount,
          decimals: supplyDecimals,
          uiAmount:
            supply?.uiAmount !== undefined && supply?.uiAmount !== null
              ? Number(supply.uiAmount)
              : Number(supplyAmount) / 10 ** supplyDecimals,
          uiAmountString: String(supply?.uiAmountString ?? "0"),
        },
        holderCount: holders.length,
        holders,
      });
    }),
  );

  router.get("/api/pq/program-stats", (_req, res) => {
    res.json(computeProgramStatsFromDb(db, directory));
  });

  router.get(
    "/api/pq/address-activity/:address",
    wrap(async (req, res) => {
      const addrKey = toPublicKey(req.params.address, "address");
      const addrStr = addrKey.toBase58();
      const rawType = String(req.query.type || "all").trim().toLowerCase();
      if (rawType !== "all" && rawType !== "transfers" && rawType !== "defi") {
        throw httpError(400, "type must be 'all', 'transfers', or 'defi'");
      }
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const format = String(req.query.format || "json").trim().toLowerCase();
      if (format !== "json" && format !== "csv") {
        throw httpError(400, "format must be 'json' or 'csv'");
      }

      const { hasDb, items } = queryAddressActivityFromDb(db, addrStr, {
        type: rawType,
        limit,
      });

      let handles = {};
      if (resolved.namesProgramId && rpc) {
        try {
          const candidates = [addrStr];
          for (const it of items) {
            if (it.counterparty) candidates.push(it.counterparty);
          }
          const unique = [...new Set(candidates)].slice(0, REVERSE_BATCH_MAX);
          handles = await reverseResolveBatch(rpc, resolved.namesProgramId, unique);
        } catch {
          handles = {};
        }
      }

      const activity = items.map((it) => ({
        ...it,
        counterpartyHandle: it.counterparty ? handles[it.counterparty] || null : null,
      }));

      if (format === "csv") {
        const header =
          "timestamp,slot,type,side,signature,mint,amountEdge,amountToken,fee,status,counterparty,counterpartyHandle";
        const rows = activity.map((it) =>
          [
            it.blockTime !== null ? new Date(it.blockTime * 1000).toISOString() : "",
            it.slot,
            it.type,
            it.side,
            it.signature,
            it.mint ?? "",
            it.amountEdge ?? "",
            it.amountToken ?? "",
            it.fee ?? "",
            it.status,
            it.counterparty ?? "",
            it.counterpartyHandle ?? "",
          ]
            .map(csvEscape)
            .join(","),
        );
        const short = addrStr.slice(0, 8);
        res.set("Content-Type", "text/csv; charset=utf-8");
        res.set(
          "Content-Disposition",
          `attachment; filename="pqsol-activity-${short}.csv"`,
        );
        res.send([header, ...rows].join("\n") + "\n");
        return;
      }

      res.json({
        hasDb,
        address: addrStr,
        handle: handles[addrStr] || null,
        type: rawType,
        count: activity.length,
        activity,
      });
    }),
  );

  router.get("/api/pq/tokens", (_req, res) => {
    res.json(queryTokenLeaderboard(db, resolved));
  });

  router.use((err, _req, res, _next) => {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    res.status(status).json({ error: err?.message || "internal error" });
  });

  return router;
}
