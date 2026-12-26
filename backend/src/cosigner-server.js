import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  MULTISIG_SIZE,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import {
  AUTHORITY_KEY_PATH,
  COSIGNER_DB_PATH,
  COSIGNER_KEY_PATH,
  COSIGNER_PORT,
  COSIGNER_PQ_KEY_PATH,
  COSIGNER_SHARED_SECRET,
  COSIGNER_URL,
  EDGE_MAINNET_MINT,
  EDGENET_AUTHORITY_PQ_PUBKEY,
  EDGENET_RPC_URL,
  HOST,
  MAINNET_BRIDGE_MULTISIG,
  MAINNET_BRIDGE_VAULT,
  MAINNET_PQ_VAULT_PROGRAM_ID,
  MAINNET_RPC_URL,
  MAINNET_XMSS_AUTHORITY_ROOT,
  MAINNET_XMSS_COSIGNER_PATH,
  RPC_TIMEOUT_MS,
  SIMULATE_MAINNET,
  readDeployFile,
  resolveAuthorityPubkey,
  resolveBridgeProgramId,
  resolveCosignerPubkey,
} from "./config.js";
import {
  assembleV2Transaction,
  computeV2TxId,
  decodeV2Message,
  encodeMlDsa44TypedSignature,
  loadMlDsa44KeypairFile,
  signMlDsa44,
  verifyMlDsa44TypedSignature,
} from "./pq.js";
import {
  MAX_UNLOCK_LEAVES,
  XMSS_SIG_BYTES,
  computeUnlockDigest,
  decodeMainnetVaultConfig,
  deriveMainnetProcessedPda,
  deriveMainnetVaultAuthorityPda,
  deriveMainnetVaultConfigPda,
  loadXmssKeypairFile,
  signXmss,
  verifyXmssSignature,
} from "./mainnet-xmss.js";
import {
  BRIDGE_CONFIG_SIZE,
  LAMPORTS_PER_SPL_RAW,
  MIN_BRIDGE_LAMPORTS,
  buildReleaseToEdgenetInstruction,
  decodeBridgeConfig,
  deriveBridgeConfigPda,
  deriveBridgeVaultPda,
  deriveProcessedDepositPda,
  depositIdForSignature,
} from "./programs.js";
import {
  U64_MAX,
  base58Encode,
  createConnection,
  fetchTransactionWithV2,
  httpError,
  normalizeEdgenetTxSig,
  parseU64,
  toPublicKey,
  wrap,
} from "./util.js";
import {
  hashTransactionMessage,
  openSignatureJournal,
  opKeyFor,
  proveTransactionNonLanding,
  transactionId,
} from "./signature-journal.js";
import {
  inspectMainnetLockTransaction,
  parseDepositMemo,
  transactionAccountKeys,
  transactionInstructions,
} from "./bridge.js";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);
const TX_SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const SIM_PROOF_PATTERN = /^sim_[A-Za-z0-9_]{1,180}$/;
const U64_MAX_BIGINT = U64_MAX;

function requireBodyPubkey(value, field) {
  return toPublicKey(value, field);
}

function requireTxSig(value, field = "returnTxSig") {
  const normalized = normalizeEdgenetTxSig(value);
  if (!normalized) {
    throw httpError(400, `${field} must be a base58 signature or 64-char hex V2 transaction ID`);
  }
  return normalized;
}

function requireLockProof(value, field = "mainnetLockTxSig", simulate) {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `${field} is required`);
  }
  const text = value.trim();
  if (simulate && SIM_PROOF_PATTERN.test(text)) return text;
  if (TX_SIG_PATTERN.test(text)) {
    const normalized = normalizeEdgenetTxSig(text);
    if (normalized) return normalized;
  }
  throw httpError(400, `${field} must be a base58 transaction signature`);
}

function requireAmountLamports(body, simulate) {
  let lamports;
  if (body.amountLamports !== undefined) {
    lamports = parseU64(body.amountLamports, "amountLamports", {
      allowZero: false,
    });
  } else if (body.amountSplRaw !== undefined) {
    const raw = parseU64(body.amountSplRaw, "amountSplRaw", { allowZero: false });
    lamports = raw * LAMPORTS_PER_SPL_RAW;
    if (lamports > U64_MAX_BIGINT) throw httpError(400, "amount exceeds u64");
  } else {
    throw httpError(400, "amountLamports is required");
  }
  if (body.amountSplRaw !== undefined) {
    const raw = parseU64(body.amountSplRaw, "amountSplRaw", { allowZero: false });
    if (raw * LAMPORTS_PER_SPL_RAW !== lamports) {
      throw httpError(400, "amountLamports and amountSplRaw disagree");
    }
  }
  if (lamports < MIN_BRIDGE_LAMPORTS) {
    throw httpError(400, "minimum bridge amount is 1 PQSOL");
  }
  if (lamports % LAMPORTS_PER_SPL_RAW !== 0n) {
    throw httpError(400, "amountLamports must be divisible by 1000");
  }
  return { lamports, splRaw: lamports / LAMPORTS_PER_SPL_RAW };
}

function requireBase64Tx(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, "txBase64 is required");
  }
  const buffer = Buffer.from(value.trim(), "base64");
  if (!buffer.length) throw httpError(400, "txBase64 is not valid base64");
  let tx;
  try {
    tx = Transaction.from(buffer);
  } catch (err) {
    throw httpError(400, `txBase64 is not a valid Solana transaction: ${err.message}`);
  }
  if (!tx.instructions.length) throw httpError(400, "transaction has no instructions");
  return tx;
}

function loadKeypairFile(keyPath, { createIfMissing = false } = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw new Error(`keypair at ${keyPath} is unreadable: ${err.message}`);
    }
    raw = null;
  }
  if (raw) {
    const bytes = Array.isArray(raw) ? raw : raw?.secretKey;
    if (!Array.isArray(bytes) || bytes.length !== 64) {
      throw new Error(`keypair at ${keyPath} must hold a 64-byte secretKey`);
    }
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  }
  if (!createIfMissing) return null;
  const keypair = Keypair.generate();
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    keyPath,
    `${JSON.stringify({ pubkey: keypair.publicKey.toBase58(), secretKey: Array.from(keypair.secretKey) }, null, 2)}\n`,
    { mode: 0o600 },
  );
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    /* best effort */
  }
  return keypair;
}

function transactionMessageHash(tx) {
  return crypto.createHash("sha256").update(tx.serializeMessage()).digest("hex");
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createCosigner(options = {}) {
  const simulate =
    options.simulateMainnet !== undefined
      ? Boolean(options.simulateMainnet)
      : SIMULATE_MAINNET;
  const cosigner =
    options.cosignerKeypair ??
    loadKeypairFile(options.cosignerKeyPath ?? COSIGNER_KEY_PATH, {
      createIfMissing: simulate,
    });
  if (!cosigner) {
    throw new Error(`cosigner keypair not found at ${options.cosignerKeyPath ?? COSIGNER_KEY_PATH}`);
  }
  const cosignerPqKeyPath =
    options.cosignerPqKeyPath !== undefined
      ? String(options.cosignerPqKeyPath || "").trim()
      : COSIGNER_PQ_KEY_PATH;
  let cosignerPq = options.cosignerPqKeypair ?? null;
  if (!cosignerPq && cosignerPqKeyPath) {
    // Fail fast if a PQ co-signer key path is configured but unreadable or invalid.
    cosignerPq = loadMlDsa44KeypairFile(cosignerPqKeyPath);
  }
  const mainnetPqVaultProgramText =
    options.mainnetPqVaultProgramId !== undefined
      ? options.mainnetPqVaultProgramId instanceof PublicKey
        ? options.mainnetPqVaultProgramId.toBase58()
        : String(options.mainnetPqVaultProgramId || "").trim()
      : MAINNET_PQ_VAULT_PROGRAM_ID;
  let mainnetPqVaultProgramKey = null;
  if (mainnetPqVaultProgramText) {
    try {
      mainnetPqVaultProgramKey = new PublicKey(mainnetPqVaultProgramText);
    } catch {
      throw new Error(
        `invalid mainnetPqVaultProgramId: ${mainnetPqVaultProgramText}`,
      );
    }
  }
  const mainnetXmssCosignerPath =
    options.mainnetXmssCosignerPath !== undefined
      ? String(options.mainnetXmssCosignerPath || "").trim()
      : MAINNET_XMSS_COSIGNER_PATH;
  let mainnetXmssCosigner = options.mainnetXmssCosignerKeypair ?? null;
  const mainnetXmssCosignerFromDisk =
    !mainnetXmssCosigner && Boolean(mainnetXmssCosignerPath);
  if (!mainnetXmssCosigner && mainnetXmssCosignerPath) {
    // Fail fast if a Mainnet XMSS co-signer key path is configured but unreadable or invalid.
    mainnetXmssCosigner = loadXmssKeypairFile(mainnetXmssCosignerPath);
  }
  const configuredAuthorityXmssRoot = (
    options.mainnetXmssAuthorityRootHex !== undefined
      ? String(options.mainnetXmssAuthorityRootHex || "")
      : MAINNET_XMSS_AUTHORITY_ROOT
  )
    .trim()
    .toLowerCase();
  const journal =
    options.journal ??
    openSignatureJournal({ dbPath: options.cosignerDbPath ?? COSIGNER_DB_PATH });
  const memoryUsedXmssLeaves = new Set();
  if (journal?.db && typeof journal.db.exec === "function") {
    const existingTable = journal.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'xmss_used_leaves'",
      )
      .get();
    if (existingTable) {
      const cols = journal.db
        .prepare("PRAGMA table_info(xmss_used_leaves)")
        .all();
      const pkCols = cols.filter((c) => c.pk > 0).map((c) => c.name);
      if (pkCols.includes("epoch") || pkCols.length !== 2) {
        journal.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE xmss_used_leaves_v2 (
            rootHex TEXT NOT NULL,
            leafIdx INTEGER NOT NULL,
            epoch TEXT NOT NULL DEFAULT '0',
            opKey TEXT NOT NULL,
            digestHex TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            PRIMARY KEY (rootHex, leafIdx)
          );
          INSERT OR IGNORE INTO xmss_used_leaves_v2
            (rootHex, leafIdx, epoch, opKey, digestHex, createdAt)
          SELECT LOWER(rootHex), leafIdx, epoch, opKey, digestHex, createdAt
          FROM xmss_used_leaves
          ORDER BY createdAt ASC;
          DROP TABLE xmss_used_leaves;
          ALTER TABLE xmss_used_leaves_v2 RENAME TO xmss_used_leaves;
          COMMIT;
        `);
      }
    } else {
      journal.db.exec(`
        CREATE TABLE IF NOT EXISTS xmss_used_leaves (
          rootHex TEXT NOT NULL,
          leafIdx INTEGER NOT NULL,
          epoch TEXT NOT NULL DEFAULT '0',
          opKey TEXT NOT NULL,
          digestHex TEXT NOT NULL,
          createdAt INTEGER NOT NULL,
          PRIMARY KEY (rootHex, leafIdx)
        );
      `);
    }
  }
  const cosignerDbPath = options.cosignerDbPath ?? COSIGNER_DB_PATH;
  const cosignerSecret =
    options.sharedSecret !== undefined
      ? options.sharedSecret
      : COSIGNER_SHARED_SECRET;
  const bridgeProgramText =
    options.bridgeProgramId ?? resolveBridgeProgramId();
  let bridgeProgramKey = null;
  if (bridgeProgramText) {
    try {
      bridgeProgramKey = new PublicKey(bridgeProgramText);
    } catch {
      bridgeProgramKey = null;
    }
  }
  const configuredMainnetMint = options.mainnetMint ?? EDGE_MAINNET_MINT;
  const configuredMultisig = options.mainnetMultisig ?? MAINNET_BRIDGE_MULTISIG;
  const configuredVault = options.mainnetVault ?? MAINNET_BRIDGE_VAULT;
  const authorityText = options.authorityPubkey ?? resolveAuthorityPubkey();
  let configuredAuthority = null;
  if (authorityText) {
    try {
      configuredAuthority = new PublicKey(authorityText);
    } catch {
      configuredAuthority = null;
    }
  }
  const deploy = readDeployFile();
  const authorityPqText =
    options.authorityPqPubkey !== undefined
      ? String(options.authorityPqPubkey || "").trim()
      : EDGENET_AUTHORITY_PQ_PUBKEY ||
        String(
          deploy?.l1Authority ||
            deploy?.authorityPq ||
            deploy?.bridge?.l1Authority ||
            "",
        ).trim();
  let configuredAuthorityPq = null;
  if (authorityPqText) {
    try {
      configuredAuthorityPq = new PublicKey(authorityPqText);
    } catch {
      configuredAuthorityPq = null;
    }
  }
  if (!configuredAuthority && simulate) {
    const authorityFile = options.authorityKeyPath ?? AUTHORITY_KEY_PATH;
    try {
      const raw = JSON.parse(fs.readFileSync(authorityFile, "utf8"));
      if (typeof raw?.pubkey === "string") configuredAuthority = new PublicKey(raw.pubkey);
      else {
        const bytes = Array.isArray(raw) ? raw : raw?.secretKey;
        if (Array.isArray(bytes) && bytes.length === 64) {
          configuredAuthority = Keypair.fromSecretKey(Uint8Array.from(bytes)).publicKey;
        }
      }
    } catch {
      /* fall through */
    }
  }
  const rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  let edgenetConnection = options.edgenetConnection ?? null;
  let mainnetConnection = options.mainnetConnection ?? null;
  let mainnetUnlockMutex = Promise.resolve();

  /** Serializes live Mainnet unlock co-signing so vault checks cannot race. */
  function withMainnetUnlockMutex(fn) {
    const run = mainnetUnlockMutex.then(fn, fn);
    mainnetUnlockMutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  function getEdgenetConnection() {
    if (!edgenetConnection) {
      edgenetConnection = createConnection(options.edgenetRpcUrl ?? EDGENET_RPC_URL, {
        commitment: "confirmed",
        timeoutMs: rpcTimeoutMs,
      });
    }
    return edgenetConnection;
  }
  function getMainnetConnection() {
    if (!mainnetConnection) {
      mainnetConnection = createConnection(options.mainnetRpcUrl ?? MAINNET_RPC_URL, {
        commitment: "confirmed",
        timeoutMs: rpcTimeoutMs,
      });
    }
    return mainnetConnection;
  }
  const attestationKey = crypto.createPrivateKey({
    key: Buffer.concat([
      ED25519_PKCS8_PREFIX,
      Buffer.from(cosigner.secretKey.subarray(0, 32)),
    ]),
    format: "der",
    type: "pkcs8",
  });
  if (configuredAuthority && configuredAuthority.equals(cosigner.publicKey)) {
    throw new Error("authority public key must differ from the co-signer key");
  }
  if (
    configuredAuthorityPq &&
    cosignerPq &&
    configuredAuthorityPq.equals(cosignerPq.address)
  ) {
    throw new Error(
      "L1 PQ authority public key must differ from the PQ co-signer key",
    );
  }

  function requireBridgeProgram() {
    if (!bridgeProgramKey) {
      throw httpError(503, "bridge program id is not configured");
    }
    return bridgeProgramKey;
  }

  function resolveMainnetMint(requested) {
    if (requested !== undefined && requested !== null && requested !== "") {
      const requestedKey = requireBodyPubkey(requested, "mainnetMint");
      if (configuredMainnetMint) {
        const configured = new PublicKey(configuredMainnetMint);
        if (!requestedKey.equals(configured)) {
          throw httpError(400, "mainnetMint does not match EDGE_MAINNET_MINT");
        }
      }
      return requestedKey;
    }
    if (configuredMainnetMint) return new PublicKey(configuredMainnetMint);
    if (simulate) {
      return new PublicKey(
        crypto
          .createHash("sha256")
          .update("edgenet-l1:simulated:mainnet-mint")
          .digest(),
      );
    }
    throw httpError(503, "EDGE_MAINNET_MINT is required");
  }

  function assertEdgenetSignOrder(tx, authority) {
    let message;
    try {
      message = tx.compileMessage();
    } catch {
      throw httpError(400, "PQSOL release transaction is malformed");
    }
    if (message.header.numRequiredSignatures !== 2) {
      throw httpError(400, "PQSOL release transaction must require exactly 2 signers");
    }
    if (!Array.isArray(tx.signatures) || tx.signatures.length !== 2) {
      throw httpError(400, "PQSOL release transaction must require exactly 2 signatures");
    }
    if (!tx.feePayer || !tx.feePayer.equals(authority)) {
      throw httpError(400, "PQSOL release fee payer must be the authority");
    }
    if (
      !tx.signatures[0]?.publicKey?.equals(authority) ||
      !tx.signatures[1]?.publicKey?.equals(cosigner.publicKey)
    ) {
      throw httpError(400, "PQSOL release signer order must be authority then cosigner");
    }
    const authoritySig = tx.signatures[0].signature;
    if (
      !authoritySig ||
      authoritySig.length !== 64 ||
      Buffer.from(authoritySig).every((byte) => byte === 0)
    ) {
      throw httpError(400, "PQSOL release transaction is missing the authority signature");
    }
    if (tx.signatures[1].signature !== null && tx.signatures[1].signature !== undefined) {
      throw httpError(400, "PQSOL release transaction must not include a cosigner signature");
    }
    if (!tx.verifySignatures(false)) {
      throw httpError(400, "PQSOL release transaction contains an invalid signature");
    }
  }

  function inspectEdgenetReleaseTx(tx, {
    programKey,
    authority,
    recipient,
    depositId,
    amountLamports,
    mainnetLockTxSig,
  }) {
    assertEdgenetSignOrder(tx, authority);
    const expectedData = buildReleaseToEdgenetInstruction({
      programId: programKey,
      authority,
      cosigner: cosigner.publicKey,
      recipient,
      depositId,
      amountLamports,
    }).data;
    const configPda = deriveBridgeConfigPda(programKey);
    const vaultPda = deriveBridgeVaultPda(programKey);
    const processedPda = deriveProcessedDepositPda(programKey, depositId);
    let programCount = 0;
    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
      if (!ix.programId.equals(programKey)) {
        throw httpError(400, `unsupported instruction program ${ix.programId.toBase58()}`);
      }
      programCount += 1;
      if (programCount > 1) {
        throw httpError(400, "transaction contains more than one ReleaseToPQSOL instruction");
      }
      if (!ix.data.equals(expectedData)) {
        throw httpError(400, "ReleaseToPQSOL instruction bytes do not match the expected release");
      }
      if (ix.keys.length !== 7) {
        throw httpError(400, "ReleaseToEdgenet accounts are incomplete");
      }
      const [kAuthority, kCosigner, kConfig, kVault, kProcessed, kRecipient, kSystem] = ix.keys;
      if (!kAuthority.pubkey.equals(authority) || !kAuthority.isSigner || !kAuthority.isWritable) {
        throw httpError(400, "ReleaseToEdgenet authority account mismatch");
      }
      if (!kCosigner.pubkey.equals(cosigner.publicKey) || !kCosigner.isSigner) {
        throw httpError(400, "ReleaseToEdgenet cosigner account mismatch");
      }
      if (!kConfig.pubkey.equals(configPda) || !kConfig.isWritable) {
        throw httpError(400, "ReleaseToEdgenet config PDA mismatch");
      }
      if (!kVault.pubkey.equals(vaultPda) || !kVault.isWritable) {
        throw httpError(400, "ReleaseToEdgenet vault PDA mismatch");
      }
      if (!kProcessed.pubkey.equals(processedPda) || !kProcessed.isWritable) {
        throw httpError(400, "ReleaseToEdgenet ProcessedDeposit PDA mismatch");
      }
      if (!kRecipient.pubkey.equals(recipient) || !kRecipient.isWritable) {
        throw httpError(400, "ReleaseToPQSOL recipient mismatch");
      }
      if (!kSystem.pubkey.equals(SystemProgram.programId)) {
        throw httpError(400, "ReleaseToEdgenet system program mismatch");
      }
    }
    if (programCount !== 1) {
      throw httpError(400, "transaction is missing the ReleaseToPQSOL instruction");
    }
    // Deposit id must be sha256(mainnetLockTxSig canonical string).
    const expectedDepositId = depositIdForSignature(mainnetLockTxSig);
    if (!depositId.equals(expectedDepositId)) {
      throw httpError(400, "deposit_id does not match sha256(mainnetLockTxSig)");
    }
  }

  function inspectEdgenetReleaseV2Message(
    decoded,
    messageBytes,
    authorityTypedSig,
    {
      programKey,
      authority,
      cosignerKey,
      recipient,
      depositId,
      amountLamports,
      mainnetLockTxSig,
    },
  ) {
    if (decoded.numRequiredSignatures !== 2 || decoded.signerKeys.length !== 2) {
      throw httpError(
        400,
        "PQSOL V2 release message must require exactly 2 signers",
      );
    }
    if (
      !decoded.signerKeys[0]?.equals(authority) ||
      !decoded.signerKeys[1]?.equals(cosignerKey)
    ) {
      throw httpError(
        400,
        "PQSOL V2 release signer order must be L1 PQ authority then L1 PQ cosigner",
      );
    }
    // Only allow optional compute_unit_limit (bit 2) and loaded_accounts_data_size_limit (bit 3).
    if ((decoded.configMask & ~0b1100) !== 0) {
      throw httpError(
        400,
        `PQSOL V2 release message has unsupported configMask 0x${decoded.configMask.toString(16)}`,
      );
    }
    if (decoded.instructions.length !== 1) {
      throw httpError(
        400,
        "PQSOL V2 release message must contain exactly 1 ReleaseToEdgenet instruction",
      );
    }
    const ix = decoded.instructions[0];
    if (!ix.programId.equals(programKey)) {
      throw httpError(
        400,
        `unsupported V2 instruction program ${ix.programId.toBase58()}`,
      );
    }
    const expectedData = buildReleaseToEdgenetInstruction({
      programId: programKey,
      authority,
      cosigner: cosignerKey,
      recipient,
      depositId,
      amountLamports,
    }).data;
    if (!ix.data.equals(expectedData)) {
      throw httpError(
        400,
        "ReleaseToPQSOL V2 instruction bytes do not match the expected release",
      );
    }
    if (ix.keys.length !== 7) {
      throw httpError(400, "ReleaseToEdgenet V2 accounts are incomplete");
    }
    const configPda = deriveBridgeConfigPda(programKey);
    const vaultPda = deriveBridgeVaultPda(programKey);
    const processedPda = deriveProcessedDepositPda(programKey, depositId);
    const [kAuthority, kCosigner, kConfig, kVault, kProcessed, kRecipient, kSystem] =
      ix.keys;
    if (
      !kAuthority.pubkey.equals(authority) ||
      !kAuthority.isSigner ||
      !kAuthority.isWritable
    ) {
      throw httpError(400, "ReleaseToEdgenet V2 authority account mismatch");
    }
    if (
      !kCosigner.pubkey.equals(cosignerKey) ||
      !kCosigner.isSigner ||
      kCosigner.isWritable
    ) {
      throw httpError(400, "ReleaseToEdgenet V2 cosigner account mismatch");
    }
    if (
      !kConfig.pubkey.equals(configPda) ||
      kConfig.isSigner ||
      !kConfig.isWritable
    ) {
      throw httpError(400, "ReleaseToEdgenet V2 config PDA mismatch");
    }
    if (
      !kVault.pubkey.equals(vaultPda) ||
      kVault.isSigner ||
      !kVault.isWritable
    ) {
      throw httpError(400, "ReleaseToEdgenet V2 vault PDA mismatch");
    }
    if (
      !kProcessed.pubkey.equals(processedPda) ||
      kProcessed.isSigner ||
      !kProcessed.isWritable
    ) {
      throw httpError(400, "ReleaseToEdgenet V2 ProcessedDeposit PDA mismatch");
    }
    if (
      !kRecipient.pubkey.equals(recipient) ||
      kRecipient.isSigner ||
      !kRecipient.isWritable
    ) {
      throw httpError(400, "ReleaseToPQSOL V2 recipient mismatch");
    }
    if (
      !kSystem.pubkey.equals(SystemProgram.programId) ||
      kSystem.isSigner ||
      kSystem.isWritable
    ) {
      throw httpError(400, "ReleaseToEdgenet V2 system program mismatch");
    }
    const allowedKeys = new Set([
      programKey.toBase58(),
      ...ix.keys.map((k) => k.pubkey.toBase58()),
    ]);
    for (const ak of decoded.accountKeys) {
      if (!allowedKeys.has(ak.toBase58())) {
        throw httpError(
          400,
          `PQSOL V2 release message contains unreferenced account ${ak.toBase58()}`,
        );
      }
    }
    const expectedDepositId = depositIdForSignature(mainnetLockTxSig);
    if (!depositId.equals(expectedDepositId)) {
      throw httpError(400, "deposit_id does not match sha256(mainnetLockTxSig)");
    }
    if (
      !verifyMlDsa44TypedSignature(messageBytes, authority, authorityTypedSig)
    ) {
      throw httpError(
        400,
        "PQSOL V2 release contains an invalid authority ML-DSA-44 signature",
      );
    }
  }

  async function assertBridgeConfigOnChain(programKey, {
    authority,
    cosignerPubkey = cosigner.publicKey,
    mainnetMint,
    amountLamports,
  }) {
    const configPda = deriveBridgeConfigPda(programKey);
    const info = await getEdgenetConnection().getAccountInfo(configPda, "confirmed");
    if (!info?.data || Buffer.from(info.data).length < BRIDGE_CONFIG_SIZE) {
      throw httpError(400, "BridgeConfig account is not initialized");
    }
    if (info.owner && !info.owner.equals(programKey)) {
      throw httpError(400, "BridgeConfig is not owned by the bridge program");
    }
    const config = decodeBridgeConfig(Buffer.from(info.data));
    if (config.authority !== authority.toBase58()) {
      throw httpError(400, "BridgeConfig authority does not match the authority signer");
    }
    if (config.cosigner !== cosignerPubkey.toBase58()) {
      throw httpError(400, "BridgeConfig cosigner does not match this co-signer");
    }
    if (config.mainnetMint !== mainnetMint.toBase58()) {
      throw httpError(400, "BridgeConfig mainnet mint mismatch");
    }
    if (config.paused !== 0) throw httpError(400, "bridge is paused");
    if (amountLamports > config.maxReleaseLamports) {
      throw httpError(400, "release amount exceeds max_release_lamports");
    }
    return config;
  }

  async function fetchFinalized(connection, signature, label, attempts = 4) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const tx = await connection.getTransaction(signature, {
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        });
        if (tx) return tx;
      } catch (err) {
        if (attempt === attempts - 1) {
          throw httpError(502, `${label} RPC read failed: ${err?.message || "error"}`);
        }
      }
      if (attempt < attempts - 1) await wait(300);
    }
    throw httpError(400, `${label} ${signature} was not found on chain`);
  }

  async function readSigningContext(connection, recentBlockhash) {
    const context = {
      signedAtSlot: null,
      signedAtBlockHeight: null,
      lastValidBlockHeight: null,
    };
    try {
      const slot = await connection.getSlot("confirmed");
      if (Number.isSafeInteger(slot) && slot >= 0) context.signedAtSlot = slot;
    } catch {
      /* optional coverage metadata */
    }
    try {
      const height = await connection.getBlockHeight("confirmed");
      if (Number.isSafeInteger(height) && height >= 0) {
        context.signedAtBlockHeight = height;
      }
    } catch {
      /* optional */
    }
    if (typeof recentBlockhash === "string" && recentBlockhash.trim()) {
      const targetBh = recentBlockhash.trim();
      try {
        const latest = await connection.getLatestBlockhash("confirmed");
        let isValid = latest?.blockhash === targetBh;
        if (!isValid && typeof connection.isBlockhashValid === "function") {
          try {
            const validity = await connection.isBlockhashValid(targetBh, {
              commitment: "confirmed",
            });
            isValid = validity?.value === true;
          } catch {
            isValid = false;
          }
        }
        if (
          isValid &&
          Number.isSafeInteger(latest?.lastValidBlockHeight) &&
          latest.lastValidBlockHeight >= 0
        ) {
          context.lastValidBlockHeight = latest.lastValidBlockHeight;
        }
      } catch {
        /* optional */
      }
    }
    return context;
  }

  async function proveStoredOperationNonLanding({
    direction,
    txSignature,
    recentBlockhash,
    signedAtSlot,
    signedAtBlockHeight,
    lastValidBlockHeight,
    response,
  }) {
    if (response?.simulated === true) return true;
    if (!txSignature) return false;
    const connection =
      direction === "mainnet-unlock"
        ? getMainnetConnection()
        : getEdgenetConnection();
    return proveTransactionNonLanding(connection, {
      txSignature,
      recentBlockhash,
      signedAtSlot,
      signedAtBlockHeight,
      lastValidBlockHeight,
    });
  }

  function resolveLiveMainnetVaultOwner() {
    const multisigText = (configuredMultisig || "").trim();
    if (mainnetPqVaultProgramKey) {
      const pqAuthPda = deriveMainnetVaultAuthorityPda(mainnetPqVaultProgramKey);
      if (
        multisigText &&
        !toPublicKey(multisigText, "MAINNET_BRIDGE_MULTISIG").equals(pqAuthPda)
      ) {
        throw httpError(
          503,
          "MAINNET_BRIDGE_MULTISIG does not match MAINNET_PQ_VAULT_PROGRAM_ID authority PDA",
        );
      }
      return pqAuthPda;
    }
    if (!multisigText) {
      throw httpError(
        503,
        "MAINNET_BRIDGE_MULTISIG is required for live deposits",
      );
    }
    return new PublicKey(multisigText);
  }

  /* ---------------- cosign/edgenet-release ---------------- */

  async function cosignEdgenetReleaseV2(body, programKey) {
    if (!cosignerPq) {
      throw httpError(503, "ML-DSA-44 co-signer key is not configured");
    }
    if (typeof body.messageBase64 !== "string" || !body.messageBase64.trim()) {
      throw httpError(
        400,
        "L1 bridge releases require SIMD-0759 V2 ML-DSA-44 transactions",
      );
    }
    if (
      typeof body.authoritySigBase64 !== "string" ||
      !body.authoritySigBase64.trim()
    ) {
      throw httpError(
        400,
        "authoritySigBase64 is required for SIMD-0759 V2 ML-DSA-44 bridge releases",
      );
    }
    const messageBytes = Buffer.from(body.messageBase64.trim(), "base64");
    const authorityTypedSig = Buffer.from(
      body.authoritySigBase64.trim(),
      "base64",
    );
    if (!messageBytes.length) {
      throw httpError(400, "messageBase64 is not valid base64");
    }
    let decoded;
    try {
      decoded = decodeV2Message(messageBytes);
    } catch (err) {
      throw httpError(
        400,
        `messageBase64 is not a valid SIMD-0759 V2 message: ${err.message}`,
      );
    }
    const mainnetLockTxSig = requireLockProof(
      body.mainnetLockTxSig ?? body.lockTxSig,
      "mainnetLockTxSig",
      simulate,
    );
    const recipient = requireBodyPubkey(
      body.edgenetRecipient ?? body.recipient,
      "edgenetRecipient",
    );
    const { lamports, splRaw } = requireAmountLamports(body, simulate);
    const mainnetMint = resolveMainnetMint(body.mainnetMint);
    let l1Authority = configuredAuthorityPq;
    if (!l1Authority) {
      if (!simulate) {
        throw httpError(
          503,
          "EDGENET_AUTHORITY_PQ_PUBKEY is required for live ML-DSA-44 co-signing",
        );
      }
      l1Authority = decoded.signerKeys[0];
    }
    if (l1Authority.equals(cosignerPq.address)) {
      throw httpError(503, "authority must differ from the co-signer key");
    }
    const depositId = depositIdForSignature(mainnetLockTxSig);
    inspectEdgenetReleaseV2Message(decoded, messageBytes, authorityTypedSig, {
      programKey,
      authority: l1Authority,
      cosignerKey: cosignerPq.address,
      recipient,
      depositId,
      amountLamports: lamports,
      mainnetLockTxSig,
    });
    const direction = "edgenet-release";
    const bindings = {
      direction,
      proofTxSig: mainnetLockTxSig,
      owner: l1Authority.toBase58(),
      destination: recipient.toBase58(),
      amountRaw: splRaw.toString(),
      amountLamports: lamports.toString(),
      mainnetMint: mainnetMint.toBase58(),
      programId: programKey.toBase58(),
      vaultPda: deriveBridgeVaultPda(programKey).toBase58(),
      depositId: depositId.toString("hex"),
      signingScheme: "ml-dsa-44",
      cosigner: cosignerPq.address.toBase58(),
    };
    const messageHash = hashTransactionMessage(messageBytes);
    const recentBlockhash = decoded.recentBlockhash;
    const opKey = opKeyFor(direction, mainnetLockTxSig);

    return journal.sign({
      direction,
      lockTxSig: mainnetLockTxSig,
      bindings,
      txMessageHash: messageHash,
      recentBlockhash,
      proveNonLanded: proveStoredOperationNonLanding,
      sign: async () => {
        if (!simulate) {
          await assertBridgeConfigOnChain(programKey, {
            authority: l1Authority,
            cosignerPubkey: cosignerPq.address,
            mainnetMint,
            amountLamports: lamports,
          });
          const vaultOwnerKey = resolveLiveMainnetVaultOwner();
          const vaultAta = configuredVault
            ? toPublicKey(configuredVault, "MAINNET_BRIDGE_VAULT")
            : getAssociatedTokenAddressSync(mainnetMint, vaultOwnerKey, true);
          const lockTx = await fetchFinalized(
            getMainnetConnection(),
            mainnetLockTxSig,
            "mainnet lock transaction",
          );
          inspectMainnetLockTransaction(lockTx, {
            mainnetMint,
            vaultOwner: vaultOwnerKey,
            vaultAta,
            recipient: recipient.toBase58(),
            amountSplRaw: splRaw,
          });
        }
        const signingContext = await readSigningContext(
          getEdgenetConnection(),
          decoded.recentBlockhash,
        );
        const cosignerSig = signMlDsa44(messageBytes, cosignerPq);
        const cosignerTypedSig = encodeMlDsa44TypedSignature(
          cosignerPq,
          cosignerSig,
        );
        const assembled = assembleV2Transaction(messageBytes, [
          authorityTypedSig,
          cosignerTypedSig,
        ]);
        return {
          response: {
            ok: true,
            version: 2,
            scheme: "ml-dsa-44",
            cosignerPubkey: cosignerPq.address.toBase58(),
            signedTxBase64: assembled.base64,
            txid: assembled.txid,
            opKey,
            simulated: simulate,
          },
          txSignature: assembled.txid,
          recentBlockhash: decoded.recentBlockhash,
          ...signingContext,
        };
      },
    });
  }

  async function cosignEdgenetRelease(body = {}) {
    const programKey = requireBridgeProgram();
    if (
      cosignerPq ||
      body.version === 2 ||
      body.messageBase64 !== undefined
    ) {
      return cosignEdgenetReleaseV2(body, programKey);
    }
    const txBase64 = body.txBase64;
    const tx = requireBase64Tx(txBase64);
    const mainnetLockTxSig = requireLockProof(
      body.mainnetLockTxSig ?? body.lockTxSig,
      "mainnetLockTxSig",
      simulate,
    );
    const recipient = requireBodyPubkey(
      body.edgenetRecipient ?? body.recipient,
      "edgenetRecipient",
    );
    const { lamports, splRaw } = requireAmountLamports(body, simulate);
    const mainnetMint = resolveMainnetMint(body.mainnetMint);
    const feePayer = tx.feePayer;
    if (!feePayer) throw httpError(400, "transaction has no fee payer");
    let authority = configuredAuthority;
    if (!authority) {
      if (!simulate) {
        throw httpError(503, "EDGENET_AUTHORITY_PUBKEY is required for live co-signing");
      }
      authority = feePayer;
    }
    if (authority.equals(cosigner.publicKey)) {
      throw httpError(503, "authority must differ from the co-signer key");
    }
    const direction = "edgenet-release";
    const depositId = depositIdForSignature(mainnetLockTxSig);
    const bindings = {
      direction,
      proofTxSig: mainnetLockTxSig,
      owner: authority.toBase58(),
      destination: recipient.toBase58(),
      amountRaw: splRaw.toString(),
      amountLamports: lamports.toString(),
      price: null,
      mainnetMint: mainnetMint.toBase58(),
      programId: programKey.toBase58(),
      vaultPda: deriveBridgeVaultPda(programKey).toBase58(),
      depositId: depositId.toString("hex"),
    };
    delete bindings.price;
    const messageHash = transactionMessageHash(tx);
    const recentBlockhash = tx.recentBlockhash ?? null;
    const opKey = opKeyFor(direction, mainnetLockTxSig);

    return journal.sign({
      direction,
      lockTxSig: mainnetLockTxSig,
      bindings,
      txMessageHash: messageHash,
      recentBlockhash,
      proveNonLanded: proveStoredOperationNonLanding,
      sign: async () => {
        inspectEdgenetReleaseTx(tx, {
          programKey,
          authority,
          recipient,
          depositId,
          amountLamports: lamports,
          mainnetLockTxSig,
        });
        if (!simulate) {
          await assertBridgeConfigOnChain(programKey, {
            authority,
            mainnetMint,
            amountLamports: lamports,
          });
          const vaultOwnerKey = resolveLiveMainnetVaultOwner();
          const vaultAta = configuredVault
            ? toPublicKey(configuredVault, "MAINNET_BRIDGE_VAULT")
            : getAssociatedTokenAddressSync(mainnetMint, vaultOwnerKey, true);
          const lockTx = await fetchFinalized(
            getMainnetConnection(),
            mainnetLockTxSig,
            "mainnet lock transaction",
          );
          inspectMainnetLockTransaction(lockTx, {
            mainnetMint,
            vaultOwner: vaultOwnerKey,
            vaultAta,
            recipient: recipient.toBase58(),
            amountSplRaw: splRaw,
          });
        }
        const signingContext = await readSigningContext(
          getEdgenetConnection(),
          tx.recentBlockhash,
        );
        tx.partialSign(cosigner);
        const signedTxBase64 = tx
          .serialize({ requireAllSignatures: false, verifySignatures: false })
          .toString("base64");
        return {
          response: {
            ok: true,
            cosignerPubkey: cosigner.publicKey.toBase58(),
            signedTxBase64,
            opKey,
            simulated: simulate,
          },
          txSignature: transactionId(tx),
          recentBlockhash: tx.recentBlockhash,
          ...signingContext,
        };
      },
    });
  }

  /* ---------------- cosign/mainnet-unlock ---------------- */

  function inspectMainnetUnlockTx(tx, {
    operator,
    multisigKey,
    mainnetMint,
    vaultAta,
    mainnetRecipient,
    splRaw,
  }) {
    let message;
    try {
      message = tx.compileMessage();
    } catch {
      throw httpError(400, "Mainnet unlock transaction is malformed");
    }
    if (message.header.numRequiredSignatures !== 2) {
      throw httpError(400, "Mainnet unlock transaction must require exactly 2 signers");
    }
    if (!Array.isArray(tx.signatures) || tx.signatures.length !== 2) {
      throw httpError(400, "Mainnet unlock transaction must require exactly 2 signatures");
    }
    if (!tx.feePayer || !tx.feePayer.equals(operator)) {
      throw httpError(400, "Mainnet unlock fee payer must be the operator");
    }
    if (
      !tx.signatures[0]?.publicKey?.equals(operator) ||
      !tx.signatures[1]?.publicKey?.equals(cosigner.publicKey)
    ) {
      throw httpError(400, "Mainnet unlock signer order must be operator then cosigner");
    }
    const operatorSig = tx.signatures[0].signature;
    if (
      !operatorSig ||
      operatorSig.length !== 64 ||
      Buffer.from(operatorSig).every((byte) => byte === 0)
    ) {
      throw httpError(400, "Mainnet unlock transaction is missing the operator signature");
    }
    if (tx.signatures[1].signature !== null && tx.signatures[1].signature !== undefined) {
      throw httpError(400, "Mainnet unlock transaction must not include a cosigner signature");
    }
    if (!tx.verifySignatures(false)) {
      throw httpError(400, "Mainnet unlock transaction contains an invalid signature");
    }
    const destAta = getAssociatedTokenAddressSync(mainnetMint, mainnetRecipient, true);
    let transferCount = 0;
    let ataCount = 0;
    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
      if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
        if (!(ix.data.length === 1 && (ix.data[0] === 0 || ix.data[0] === 1))) {
          throw httpError(400, "unsupported associated-token-program instruction");
        }
        if (ix.keys.length !== 6) {
          throw httpError(400, "associated token account instruction is incomplete");
        }
        ataCount += 1;
        if (ataCount > 1) throw httpError(400, "more than one ATA create instruction");
        const [payer, ata, owner, mint, systemProgram, tokenProgram] = ix.keys;
        if (!payer.pubkey.equals(operator) || !payer.isSigner) {
          throw httpError(400, "ATA payer must be the operator");
        }
        if (!ata.pubkey.equals(destAta)) throw httpError(400, "ATA address mismatch");
        if (!owner.pubkey.equals(mainnetRecipient)) {
          throw httpError(400, "ATA owner mismatch");
        }
        if (!mint.pubkey.equals(mainnetMint)) throw httpError(400, "ATA mint mismatch");
        if (!systemProgram.pubkey.equals(SystemProgram.programId)) {
          throw httpError(400, "ATA system program mismatch");
        }
        if (!tokenProgram.pubkey.equals(TOKEN_PROGRAM_ID)) {
          throw httpError(400, "ATA token program mismatch");
        }
        continue;
      }
      if (ix.programId.equals(TOKEN_PROGRAM_ID)) {
        if (ix.data.length !== 10 || ix.data[0] !== 12) {
          throw httpError(400, "token instruction must be SPL TransferChecked");
        }
        transferCount += 1;
        if (transferCount > 1) throw httpError(400, "more than one TransferChecked instruction");
        if (ix.data.readBigUInt64LE(1) !== splRaw) {
          throw httpError(400, "TransferChecked amount mismatch");
        }
        if (ix.data[9] !== 6) throw httpError(400, "TransferChecked decimals must be 6");
        if (ix.keys.length !== 6) {
          throw httpError(400, "TransferChecked accounts are incomplete");
        }
        const [source, mint, destination, authority, opSigner, cosignerSigner] = ix.keys;
        if (!source.pubkey.equals(vaultAta)) {
          throw httpError(400, "TransferChecked source is not the bridge vault");
        }
        if (!mint.pubkey.equals(mainnetMint)) {
          throw httpError(400, "TransferChecked mint mismatch");
        }
        if (!destination.pubkey.equals(destAta)) {
          throw httpError(400, "TransferChecked destination mismatch");
        }
        if (!authority.pubkey.equals(multisigKey)) {
          throw httpError(400, "TransferChecked authority is not the 2-of-2 multisig");
        }
        if (!opSigner.pubkey.equals(operator) || !opSigner.isSigner) {
          throw httpError(400, "TransferChecked operator signer mismatch");
        }
        if (
          !cosignerSigner.pubkey.equals(cosigner.publicKey) ||
          !cosignerSigner.isSigner
        ) {
          throw httpError(400, "TransferChecked cosigner signer mismatch");
        }
        continue;
      }
      throw httpError(400, `unsupported instruction program ${ix.programId.toBase58()}`);
    }
    if (transferCount !== 1) {
      throw httpError(400, "transaction is missing the SPL TransferChecked instruction");
    }
  }

  async function assertEdgenetReturn(returnTxSig, {
    programKey,
    mainnetRecipient,
    amountLamports,
    splRaw,
  }) {
    let tx = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        tx = await fetchTransactionWithV2(getEdgenetConnection(), returnTxSig, {
          commitment: "finalized",
          timeoutMs: rpcTimeoutMs,
        });
      } catch (err) {
        throw httpError(502, `PQSOL RPC read failed: ${err?.message || "error"}`);
      }
      if (tx) break;
      if (attempt < 2) await wait(200);
    }
    if (!tx) {
      throw httpError(400, `PQSOL return transaction ${returnTxSig} was not found or is not finalized`);
    }
    // Local structural verification (mirrors bridge.inspectReturn...).
    if (!tx.meta || tx.meta.err) {
      throw httpError(400, "PQSOL return transaction failed on chain");
    }
    const keys = transactionAccountKeys(tx);
    const instructions = transactionInstructions(tx);
    const programIxs = instructions.filter((ix) => ix.programId?.equals(programKey));
    if (programIxs.length !== 1) {
      throw httpError(400, "return transaction must contain exactly one ReturnToMainnet instruction");
    }
    const ix = programIxs[0];
    if (ix.data.length !== 41 || ix.data[0] !== 2) {
      throw httpError(400, "PQSOL instruction is not ReturnToMainnet");
    }
    const amount = ix.data.readBigUInt64LE(1);
    const recipient = new PublicKey(ix.data.subarray(9, 41)).toBase58();
    if (amount < MIN_BRIDGE_LAMPORTS || amount % LAMPORTS_PER_SPL_RAW !== 0n) {
      throw httpError(400, "ReturnToMainnet amount is invalid");
    }
    if (amount !== amountLamports || recipient !== mainnetRecipient.toBase58()) {
      throw httpError(400, "ReturnToMainnet instruction does not match the unlock request");
    }
    if (ix.keys.length !== 4) throw httpError(400, "ReturnToMainnet accounts are incomplete");
    const [user, configPda, vaultPda, system] = ix.keys;
    if (!user.isSigner || !user.isWritable) throw httpError(400, "ReturnToMainnet user must sign");
    if (!configPda.pubkey.equals(deriveBridgeConfigPda(programKey)) || !configPda.isWritable) {
      throw httpError(400, "ReturnToMainnet config PDA mismatch");
    }
    if (!vaultPda.pubkey.equals(deriveBridgeVaultPda(programKey)) || !vaultPda.isWritable) {
      throw httpError(400, "ReturnToMainnet vault PDA mismatch");
    }
    if (!system.pubkey.equals(SystemProgram.programId)) {
      throw httpError(400, "ReturnToMainnet system program mismatch");
    }
    const logs = (tx.meta.logMessages ?? [])
      .map((line) =>
        /^EDGE_RETURN:([1-9A-HJ-NP-Za-km-z]{32,44}):([1-9A-HJ-NP-Za-km-z]{32,44}):(\d+):(\d+)$/.exec(
          String(line).replace(/^Program log:\s*/, "").trim(),
        ),
      )
      .filter(Boolean);
    if (logs.length !== 1) {
      throw httpError(400, "PQSOL return transaction is missing exactly one EDGE_RETURN log");
    }
    const [, logUser, logRecipient, logAmount, logSpl] = logs[0];
    if (
      logUser !== user.pubkey.toBase58() ||
      logRecipient !== recipient ||
      BigInt(logAmount) !== amount ||
      BigInt(logSpl) !== splRaw
    ) {
      throw httpError(400, "EDGE_RETURN log does not match the ReturnToMainnet instruction");
    }
    return { user: user.pubkey, mainnetRecipient: recipient, amountLamports: amount, splRaw };
  }

  async function resolveMultisigCustody() {
    const multisigText = (configuredMultisig || "").trim();
    if (!multisigText) {
      throw httpError(503, "MAINNET_BRIDGE_MULTISIG is required for live Mainnet unlocks");
    }
    const multisigKey = new PublicKey(multisigText);
    const info = await getMainnetConnection().getAccountInfo(multisigKey, "confirmed");
    if (
      !info?.data ||
      !info.owner?.equals(TOKEN_PROGRAM_ID) ||
      Buffer.from(info.data).length < MULTISIG_SIZE
    ) {
      throw httpError(400, "MAINNET_BRIDGE_MULTISIG is not an initialized SPL multisig");
    }
    const data = Buffer.from(info.data);
    if (data[2] !== 1) throw httpError(400, "MAINNET_BRIDGE_MULTISIG is not initialized");
    if (data[0] !== 2 || data[1] !== 2) {
      throw httpError(400, `MAINNET_BRIDGE_MULTISIG must be 2-of-2, found ${data[0]}-of-${data[1]}`);
    }
    const members = [
      new PublicKey(data.subarray(3, 35)),
      new PublicKey(data.subarray(35, 67)),
    ];
    if (!members.some((member) => member.equals(cosigner.publicKey))) {
      throw httpError(400, "cosigner is not a member of MAINNET_BRIDGE_MULTISIG");
    }
    const operator = members.find((member) => !member.equals(cosigner.publicKey));
    if (!operator) throw httpError(400, "MAINNET_BRIDGE_MULTISIG members must be distinct");
    return { multisigKey, operator };
  }

  function isLeafUsedInBitmap(bitmap, idx) {
    const word = Math.floor(idx / 64);
    const bit = BigInt(idx % 64);
    return ((bitmap[word] >> bit) & 1n) !== 0n;
  }

  function getLocallyUsedXmssLeaves(rootHex) {
    const root = String(rootHex ?? "").trim().toLowerCase();
    const used = new Set();
    if (journal?.db && typeof journal.db.prepare === "function") {
      const rows = journal.db
        .prepare("SELECT leafIdx FROM xmss_used_leaves WHERE rootHex = ?")
        .all(root);
      for (const row of rows) used.add(Number(row.leafIdx));
    } else {
      const prefix = `${root}:`;
      for (const entry of memoryUsedXmssLeaves) {
        if (entry.startsWith(prefix)) {
          used.add(Number(entry.slice(prefix.length)));
        }
      }
    }
    return used;
  }

  function recordUsedXmssLeaf(rootHex, epochStr, leafIdx, opKey, digestHex) {
    const root = String(rootHex ?? "").trim().toLowerCase();
    if (journal?.db && typeof journal.db.prepare === "function") {
      try {
        journal.db
          .prepare(
            `INSERT INTO xmss_used_leaves (rootHex, leafIdx, epoch, opKey, digestHex, createdAt)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(root, leafIdx, epochStr, opKey, digestHex, Date.now());
      } catch (err) {
        if (String(err?.message || "").includes("UNIQUE")) {
          throw httpError(409, `XMSS leafB ${leafIdx} is already used`);
        }
        throw err;
      }
      return;
    }
    const key = `${root}:${leafIdx}`;
    if (memoryUsedXmssLeaves.has(key)) {
      throw httpError(409, `XMSS leafB ${leafIdx} is already used`);
    }
    memoryUsedXmssLeaves.add(key);
  }

  function pickNextUnusedXmssLeaf(usedBitmap, locallyUsed) {
    for (let i = 0; i < MAX_UNLOCK_LEAVES; i += 1) {
      if (locallyUsed.has(i)) continue;
      if (usedBitmap && isLeafUsedInBitmap(usedBitmap, i)) continue;
      return i;
    }
    return -1;
  }

  async function cosignMainnetUnlockPq(body = {}) {
    if (!mainnetPqVaultProgramKey || !mainnetXmssCosigner) {
      throw httpError(
        503,
        "Mainnet 2-of-2 XMSS-SHA256 PDA Vault is not configured",
      );
    }
    const programKey = requireBridgeProgram();
    const edgenetReturnTxSig = requireTxSig(
      body.edgenetReturnTxSig ?? body.returnTxSig ?? body.lockTxSig,
      "edgenetReturnTxSig",
    );
    const mainnetRecipient = requireBodyPubkey(
      body.mainnetRecipient ?? body.recipient,
      "mainnetRecipient",
    );
    const { lamports, splRaw } = requireAmountLamports(body, simulate);
    const mainnetMint = resolveMainnetMint(body.mainnetMint);
    const canonicalRecipientAta = getAssociatedTokenAddressSync(
      mainnetMint,
      mainnetRecipient,
      true,
    );
    if (
      body.recipientAta !== undefined &&
      body.recipientAta !== null &&
      body.recipientAta !== ""
    ) {
      const providedAta = requireBodyPubkey(body.recipientAta, "recipientAta");
      if (!providedAta.equals(canonicalRecipientAta)) {
        throw httpError(400, "recipientAta does not match canonical ATA");
      }
    }
    let epoch;
    if (body.epoch !== undefined && body.epoch !== null && body.epoch !== "") {
      epoch = parseU64(body.epoch, "epoch", { allowZero: true });
    } else if (simulate) {
      epoch = 0n;
    } else {
      throw httpError(400, "epoch is required");
    }
    let requestedLeafB = null;
    if (body.leafB !== undefined && body.leafB !== null && body.leafB !== "") {
      const parsedLeaf =
        typeof body.leafB === "number"
          ? body.leafB
          : /^\d+$/.test(String(body.leafB).trim())
            ? Number(String(body.leafB).trim())
            : NaN;
      if (
        !Number.isInteger(parsedLeaf) ||
        parsedLeaf < 0 ||
        parsedLeaf >= MAX_UNLOCK_LEAVES
      ) {
        throw httpError(
          400,
          `leafB must be an integer between 0 and ${MAX_UNLOCK_LEAVES - 1}`,
        );
      }
      requestedLeafB = parsedLeaf;
    }
    let sigA = null;
    if (body.sigABase64 !== undefined && body.sigABase64 !== null && body.sigABase64 !== "") {
      sigA = Buffer.from(String(body.sigABase64).trim(), "base64");
      if (sigA.length !== XMSS_SIG_BYTES) {
        throw httpError(400, `sigABase64 must decode to ${XMSS_SIG_BYTES} bytes`);
      }
      const leafA = sigA.readUInt32LE(0);
      if (leafA >= MAX_UNLOCK_LEAVES) {
        throw httpError(
          400,
          `sigA leaf index ${leafA} is outside unlock range 0..${MAX_UNLOCK_LEAVES - 1}`,
        );
      }
    } else if (!simulate) {
      throw httpError(400, "sigABase64 is required for live XMSS co-signing");
    }

    const returnTxId = crypto
      .createHash("sha256")
      .update(Buffer.from(edgenetReturnTxSig, "utf8"))
      .digest();
    const configPda = deriveMainnetVaultConfigPda(mainnetPqVaultProgramKey);
    const digest = computeUnlockDigest({
      programId: mainnetPqVaultProgramKey,
      configPda,
      epoch,
      returnTxId,
      mint: mainnetMint,
      recipientOwner: mainnetRecipient,
      recipientAta: canonicalRecipientAta,
      amountRaw: splRaw,
    });
    const digestHex = digest.toString("hex");
    const epochStr = epoch.toString();

    let ownerText = mainnetRecipient.toBase58();
    if (!simulate) {
      const parsed = await assertEdgenetReturn(edgenetReturnTxSig, {
        programKey,
        mainnetRecipient,
        amountLamports: lamports,
        splRaw,
      });
      ownerText = parsed.user.toBase58();
    }

    const direction = "mainnet-unlock";
    const bindings = {
      direction,
      proofTxSig: edgenetReturnTxSig,
      owner: ownerText,
      destination: mainnetRecipient.toBase58(),
      recipientAta: canonicalRecipientAta.toBase58(),
      amountRaw: splRaw.toString(),
      amountLamports: lamports.toString(),
      mainnetMint: mainnetMint.toBase58(),
      programId: programKey.toBase58(),
      vaultProgramId: mainnetPqVaultProgramKey.toBase58(),
      vaultConfigPda: configPda.toBase58(),
      signingScheme: "xmss-sha256-h10",
    };
    const opKey = opKeyFor(direction, edgenetReturnTxSig);
    const epochRef = `xmss-epoch-${epochStr}`;

    const proveEpochRotatedNonLanded = async ({ response }) => {
      if (response?.simulated === true) return false;
      if (response?.epoch === undefined || response?.epoch === null) return false;
      let storedEpoch;
      try {
        storedEpoch = parseU64(response.epoch, "storedEpoch", { allowZero: true });
      } catch {
        return false;
      }
      const configInfo = await getMainnetConnection().getAccountInfo(
        configPda,
        "finalized",
      );
      if (
        !configInfo?.data ||
        !configInfo.owner?.equals(mainnetPqVaultProgramKey)
      ) {
        return false;
      }
      let vaultCfg;
      try {
        vaultCfg = decodeMainnetVaultConfig(Buffer.from(configInfo.data));
      } catch {
        return false;
      }
      if (vaultCfg.epoch <= storedEpoch) {
        return false;
      }
      const processedPda = deriveMainnetProcessedPda(
        mainnetPqVaultProgramKey,
        returnTxId,
      );
      const processedInfo = await getMainnetConnection().getAccountInfo(
        processedPda,
        "finalized",
      );
      return processedInfo === null;
    };

    return withMainnetUnlockMutex(() =>
      journal.sign({
        direction,
        lockTxSig: edgenetReturnTxSig,
        bindings,
        txMessageHash: digestHex,
        recentBlockhash: epochRef,
        proveNonLanded: proveEpochRotatedNonLanded,
        sign: async () => {
          let onChainBitmapB = null;
          if (!simulate) {
            let configInfo;
            try {
              configInfo = await getMainnetConnection().getAccountInfo(
                configPda,
                "confirmed",
              );
            } catch (err) {
              throw httpError(
                502,
                `Mainnet RPC VaultConfig read failed: ${err?.message || "error"}`,
              );
            }
            if (
              !configInfo?.data ||
              !configInfo.owner?.equals(mainnetPqVaultProgramKey)
            ) {
              throw httpError(
                400,
                "Mainnet PQ VaultConfig account is not initialized",
              );
            }
            let vaultCfg;
            try {
              vaultCfg = decodeMainnetVaultConfig(Buffer.from(configInfo.data));
            } catch (err) {
              throw httpError(
                400,
                `invalid Mainnet PQ VaultConfig: ${err?.message || "error"}`,
              );
            }
            if (vaultCfg.mint !== mainnetMint.toBase58()) {
              throw httpError(400, "Mainnet PQ VaultConfig mint mismatch");
            }
            if (vaultCfg.rootB !== mainnetXmssCosigner.rootHex) {
              throw httpError(
                400,
                "Mainnet PQ VaultConfig rootB does not match this co-signer",
              );
            }
            if (vaultCfg.seedB !== mainnetXmssCosigner.pkSeedHex) {
              throw httpError(
                400,
                "Mainnet PQ VaultConfig seedB does not match this co-signer",
              );
            }
            if (
              configuredAuthorityXmssRoot &&
              vaultCfg.rootA !== configuredAuthorityXmssRoot
            ) {
              throw httpError(
                400,
                "Mainnet PQ VaultConfig rootA does not match configured MAINNET_XMSS_AUTHORITY_ROOT",
              );
            }
            if (splRaw > vaultCfg.maxUnlockRaw) {
              throw httpError(
                400,
                "unlock amount exceeds Mainnet PQ Vault maxUnlockRaw",
              );
            }
            if (epoch !== vaultCfg.epoch) {
              throw httpError(
                400,
                `epoch mismatch: requested ${epochStr}, on-chain ${vaultCfg.epoch.toString()}`,
              );
            }
            if (!sigA) {
              throw httpError(400, "sigABase64 is required for live XMSS co-signing");
            }
            const leafA = sigA.readUInt32LE(0);
            if (leafA >= MAX_UNLOCK_LEAVES) {
              throw httpError(
                400,
                `sigA leaf index ${leafA} is outside unlock range 0..${MAX_UNLOCK_LEAVES - 1}`,
              );
            }
            if (isLeafUsedInBitmap(vaultCfg.usedBitmapA, leafA)) {
              throw httpError(409, `XMSS leafA ${leafA} is already used on-chain`);
            }
            const checkA = verifyXmssSignature(
              sigA,
              digest,
              Buffer.from(vaultCfg.rootA, "hex"),
              Buffer.from(vaultCfg.seedA, "hex"),
            );
            if (!checkA.ok || checkA.leafIdx !== leafA) {
              throw httpError(
                400,
                "invalid authority XMSS signature (sigABase64)",
              );
            }
            onChainBitmapB = vaultCfg.usedBitmapB;
          }

          const locallyUsed = getLocallyUsedXmssLeaves(
            mainnetXmssCosigner.rootHex,
          );
          let chosenLeafB;
          if (requestedLeafB !== null) {
            if (
              locallyUsed.has(requestedLeafB) ||
              (onChainBitmapB && isLeafUsedInBitmap(onChainBitmapB, requestedLeafB))
            ) {
              throw httpError(
                409,
                `XMSS leafB ${requestedLeafB} is already used`,
              );
            }
            chosenLeafB = requestedLeafB;
          } else {
            chosenLeafB = pickNextUnusedXmssLeaf(onChainBitmapB, locallyUsed);
            if (chosenLeafB < 0) {
              throw httpError(
                503,
                "XMSS co-signer leaf tree exhausted — rotate roots required",
              );
            }
          }

          const sigB = signXmss(mainnetXmssCosigner, chosenLeafB, digest);
          recordUsedXmssLeaf(
            mainnetXmssCosigner.rootHex,
            epochStr,
            chosenLeafB,
            opKey,
            digestHex,
          );

          return {
            response: {
              ok: true,
              scheme: "xmss-sha256-h10",
              vaultProgramId: mainnetPqVaultProgramKey.toBase58(),
              recipientAta: canonicalRecipientAta.toBase58(),
              rootBHex: mainnetXmssCosigner.rootHex,
              pkSeedBHex: mainnetXmssCosigner.pkSeedHex,
              leafB: chosenLeafB,
              epoch: epochStr,
              digestHex,
              sigBBase64: sigB.toString("base64"),
              opKey,
              simulated: simulate,
            },
            txSignature: digestHex,
            recentBlockhash: epochRef,
          };
        },
      }),
    );
  }

  async function cosignMainnetUnlock(body = {}) {
    if (mainnetPqVaultProgramKey || mainnetXmssCosigner) {
      throw httpError(
        400,
        "Mainnet unlocks require 2-of-2 XMSS-SHA256 PDA Vault (/cosign/mainnet-unlock-pq)",
      );
    }
    const programKey = requireBridgeProgram();
    const returnTxSig = requireTxSig(
      body.returnTxSig ?? body.edgenetReturnTxSig ?? body.lockTxSig,
      "returnTxSig",
    );
    const mainnetRecipient = requireBodyPubkey(
      body.mainnetRecipient ?? body.recipient,
      "mainnetRecipient",
    );
    const { lamports, splRaw } = requireAmountLamports(body, simulate);
    const mainnetMint = resolveMainnetMint(body.mainnetMint);
    const parsed = await assertEdgenetReturn(returnTxSig, {
      programKey,
      mainnetRecipient,
      amountLamports: lamports,
      splRaw,
    });

    let tx = null;
    let operator = null;
    let multisigKey = null;
    let messageHash;
    let recentBlockhash = null;
    if (simulate) {
      messageHash = crypto
        .createHash("sha256")
        .update(
          `simulated-mainnet-unlock|${returnTxSig}|${mainnetMint.toBase58()}|${splRaw}|${mainnetRecipient.toBase58()}`,
        )
        .digest("hex");
    } else {
      tx = requireBase64Tx(body.txBase64);
      const custody = await resolveMultisigCustody();
      multisigKey = custody.multisigKey;
      operator = custody.operator;
      if (!tx.feePayer || !tx.feePayer.equals(operator)) {
        throw httpError(400, "Mainnet unlock fee payer must be the multisig operator member");
      }
      messageHash = transactionMessageHash(tx);
      recentBlockhash = tx.recentBlockhash ?? null;
    }
    const direction = "mainnet-unlock";
    const bindings = {
      direction,
      proofTxSig: returnTxSig,
      owner: parsed.user.toBase58(),
      destination: mainnetRecipient.toBase58(),
      amountRaw: splRaw.toString(),
      amountLamports: lamports.toString(),
      mainnetMint: mainnetMint.toBase58(),
      programId: programKey.toBase58(),
      multisig: multisigKey ? multisigKey.toBase58() : null,
      operator: operator ? operator.toBase58() : null,
    };
    const opKey = opKeyFor(direction, returnTxSig);
    const signUnlock = () =>
      journal.sign({
        direction,
        lockTxSig: returnTxSig,
        bindings,
        txMessageHash: messageHash,
        recentBlockhash,
        proveNonLanded: proveStoredOperationNonLanding,
        sign: async () => {
        if (simulate) {
          const message = Buffer.from(
            `simulated-mainnet-unlock|${returnTxSig}|${mainnetMint.toBase58()}|${splRaw}|${mainnetRecipient.toBase58()}`,
          );
          const attestation = crypto.sign(null, message, attestationKey);
          return {
            response: {
              ok: true,
              cosignerPubkey: cosigner.publicKey.toBase58(),
              attestationSigBase64: attestation.toString("base64"),
              opKey,
              simulated: true,
            },
            txSignature: null,
            recentBlockhash: null,
          };
        }
        let mintInfo;
        try {
          mintInfo = await getMint(getMainnetConnection(), mainnetMint, "confirmed");
        } catch (err) {
          throw httpError(400, `mainnet mint read failed: ${err?.message || "error"}`);
        }
        if (!mintInfo.isInitialized || mintInfo.decimals !== 6) {
          throw httpError(400, "mainnet $PQSOL mint must be an initialized 6-decimal SPL mint");
        }
        const vaultAta = configuredVault
          ? toPublicKey(configuredVault, "MAINNET_BRIDGE_VAULT")
          : getAssociatedTokenAddressSync(mainnetMint, multisigKey, true);
        inspectMainnetUnlockTx(tx, {
          operator,
          multisigKey,
          mainnetMint,
          vaultAta,
          mainnetRecipient,
          splRaw,
        });
        const vaultInfo = await getMainnetConnection().getAccountInfo(vaultAta, "confirmed");
        const vaultData = vaultInfo?.data ? Buffer.from(vaultInfo.data) : null;
        if (
          !vaultInfo ||
          !vaultInfo.owner?.equals(TOKEN_PROGRAM_ID) ||
          !vaultData ||
          vaultData.length < 72 ||
          !new PublicKey(vaultData.subarray(0, 32)).equals(mainnetMint) ||
          !new PublicKey(vaultData.subarray(32, 64)).equals(multisigKey) ||
          vaultData.readBigUInt64LE(64) < splRaw
        ) {
          throw httpError(400, "mainnet bridge vault account is invalid or underfunded");
        }
        const signingContext = await readSigningContext(
          getMainnetConnection(),
          tx.recentBlockhash,
        );
        tx.partialSign(cosigner);
        const signedTxBase64 = tx
          .serialize({ requireAllSignatures: false, verifySignatures: false })
          .toString("base64");
        return {
          response: {
            ok: true,
            cosignerPubkey: cosigner.publicKey.toBase58(),
            signedTxBase64,
            opKey,
            simulated: false,
          },
          txSignature: transactionId(tx),
          recentBlockhash: tx.recentBlockhash,
          ...signingContext,
        };
      },
      });
    return simulate ? signUnlock() : withMainnetUnlockMutex(signUnlock);
  }

  /* ---------------- HTTP app ---------------- */

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "256kb" }));

  function secretMatches(provided) {
    const givenHash = crypto
      .createHash("sha256")
      .update(Buffer.from(String(provided ?? ""), "utf8"))
      .digest();
    const expectedHash = crypto
      .createHash("sha256")
      .update(Buffer.from(String(cosignerSecret ?? ""), "utf8"))
      .digest();
    return crypto.timingSafeEqual(givenHash, expectedHash);
  }

  function requireSecret(req, _res, next) {
    if (!cosignerSecret) {
      if (!simulate || mainnetXmssCosignerFromDisk) {
        return next(
          httpError(503, "COSIGNER_SHARED_SECRET is required for live co-signer requests"),
        );
      }
      return next();
    }
    if (!secretMatches(req.header("x-cosigner-secret"))) {
      return next(httpError(401, "invalid cosigner secret"));
    }
    return next();
  }

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      custodyModel: "2-of-2",
      cosignerPubkey: cosigner.publicKey.toBase58(),
      cosignerPqPubkey: cosignerPq?.address?.toBase58() ?? null,
      l1SigningScheme: cosignerPq ? "ml-dsa-44" : "ed25519",
      mainnetSigningScheme: mainnetXmssCosigner ? "xmss-sha256-h10" : "ed25519",
      mainnetPqVaultProgramId: mainnetPqVaultProgramKey
        ? mainnetPqVaultProgramKey.toBase58()
        : null,
      mainnetXmssCosignerRootHex: mainnetXmssCosigner?.rootHex ?? null,
      simulateMainnet: simulate,
      bridgeProgramId: bridgeProgramKey ? bridgeProgramKey.toBase58() : null,
      signedCount: journal.countSignedOps(),
    });
  });

  app.post(
    "/cosign/edgenet-release",
    requireSecret,
    wrap(async (req, res) => {
      const response = await cosignEdgenetRelease(req.body ?? {});
      res.json(response);
    }),
  );

  app.post(
    "/cosign/mainnet-unlock",
    requireSecret,
    wrap(async (req, res) => {
      const response = await cosignMainnetUnlock(req.body ?? {});
      res.json(response);
    }),
  );

  app.post(
    "/cosign/mainnet-unlock-pq",
    requireSecret,
    wrap(async (req, res) => {
      const response = await cosignMainnetUnlockPq(req.body ?? {});
      res.json(response);
    }),
  );

  app.use((_req, res) => {
    res.status(404).json({ error: "unknown cosigner endpoint" });
  });

  app.use((err, _req, res, _next) => {
    const status = Number.isInteger(err.status) ? err.status : 500;
    const message = status >= 500 ? "internal server error" : err.message || "request failed";
    if (status >= 500) console.error(`[cosigner:error] status=${status} ${err.message}`);
    if (res.headersSent) return;
    res.status(status).json({ error: message });
  });

  return {
    app,
    journal,
    cosignerKeypair: cosigner,
    cosignerPqKeypair: cosignerPq,
    mainnetXmssCosignerKeypair: mainnetXmssCosigner,
    mainnetPqVaultProgramId: mainnetPqVaultProgramKey
      ? mainnetPqVaultProgramKey.toBase58()
      : null,
    simulateMainnet: simulate,
    bridgeProgramId: bridgeProgramKey ? bridgeProgramKey.toBase58() : null,
    close() {
      try {
        journal.close();
      } catch {
        /* already closed */
      }
    },
  };
}

export const createCosignerApp = createCosigner;

/* Auto-start only when executed directly. */
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const instance = createCosigner();
  const server = instance.app.listen(COSIGNER_PORT, HOST, () => {
    console.log(`2-of-2 co-signer listening on http://${HOST}:${COSIGNER_PORT}`);
    console.log(
      `cosigner ${instance.cosignerKeypair.publicKey.toBase58()}${
        instance.cosignerPqKeypair
          ? ` | l1 pq ${instance.cosignerPqKeypair.address.toBase58()} (ml-dsa-44)`
          : " | l1 ed25519"
      }${
        instance.mainnetXmssCosignerKeypair
          ? ` | mainnet pq xmss-sha256-h10 root=${instance.mainnetXmssCosignerKeypair.rootHex.slice(0, 12)}...`
          : " | mainnet ed25519"
      } | mainnet mode: ${
        instance.simulateMainnet ? "SIMULATE" : "LIVE"
      }`,
    );
  });
  const shutdown = (signal) => {
    console.log(`received ${signal}, shutting down`);
    server.close(() => {
      instance.close();
      process.exit(0);
    });
    server.closeAllConnections?.();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

