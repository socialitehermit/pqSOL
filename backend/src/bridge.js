import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import {
  AUTHORITY_KEY_PATH,
  AUTHORITY_PQ_KEY_PATH,
  BRIDGE_CONFIRM_TIMEOUT_MS,
  COSIGNER_REQUEST_TIMEOUT_MS,
  COSIGNER_SHARED_SECRET,
  COSIGNER_URL,
  EDGE_MAINNET_MINT,
  EDGENET_AUTHORITY_PQ_PUBKEY,
  EDGENET_COSIGNER_PQ_PUBKEY,
  EDGENET_RPC_URL,
  MAINNET_BRIDGE_MULTISIG,
  MAINNET_BRIDGE_VAULT,
  MAINNET_OPERATOR_KEY_PATH,
  MAINNET_PQ_VAULT_PROGRAM_ID,
  MAINNET_RPC_URL,
  MAINNET_XMSS_AUTHORITY_PATH,
  MAINNET_XMSS_AUTHORITY_ROOT,
  MAINNET_XMSS_COSIGNER_ROOT,
  PUBLIC_BASE_URL,
  PUBLIC_RPC_URL,
  RPC_TIMEOUT_MS,
  SIMULATE_MAINNET,
  resolveAmmProgramId,
  resolveAuthorityPubkey,
  resolveBridgeProgramId,
  resolveCosignerPubkey,
  resolveGenesisHash,
  resolveL1AuthorityPubkey,
  resolveL1CosignerPubkey,
  resolveNamesProgramId,
  readDeployFile,
} from "./config.js";
import {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  bytesToBase64,
  compileV2Message,
  computeV2TxId,
  encodeMlDsa44TypedSignature,
  loadMlDsa44KeypairFile,
  signMlDsa44,
  verifyMlDsa44TypedSignature,
} from "./pq.js";
import {
  KIND_UNLOCK,
  MAX_UNLOCK_LEAVES,
  XMSS_SIG_BYTES,
  buildCloseProposalInstruction,
  buildExecuteUnlockInstruction,
  buildOpenUnlockProposalInstruction,
  buildWriteSigInstructions,
  computeUnlockDigest,
  decodeMainnetProposalHeader,
  decodeMainnetVaultConfig,
  deriveMainnetProcessedPda,
  deriveMainnetProposalPda,
  deriveMainnetVaultAuthorityPda,
  deriveMainnetVaultConfigPda,
  loadXmssKeypairFile,
  signXmss,
  verifyXmssSignature,
} from "./mainnet-xmss.js";
import { deriveNamesConfigPda } from "./names.js";
import {
  BRIDGE_CONFIG_SIZE,
  MIN_BRIDGE_LAMPORTS,
  LAMPORTS_PER_SPL_RAW,
  decodeBridgeConfig,
  decodeBridgeInstructionData,
  depositIdForSignature,
  deriveBridgeConfigPda,
  deriveBridgeVaultPda,
  deriveMarketConfigPda,
  deriveBurnSinkPda,
  deriveProcessedDepositPda,
  deriveTreasuryPda,
  buildReleaseToEdgenetInstruction,
  parseReturnLog,
} from "./programs.js";
import {
  U64_MAX,
  base58Encode,
  createConnection,
  fetchTransactionWithV2,
  formatDecimal,
  httpError,
  normalizeEdgenetTxSig,
  parseDecimalToRaw,
  parseU64,
  sha256,
  sha256Hex,
  sleep,
  toPublicKey,
} from "./util.js";
import {
  findAuthorityXmssSigByDigest,
  findBridgeTransferByLockSig,
  findBridgeTransferByReturnSig,
  getAuthorityUsedXmssLeaves,
  getDb,
  getOperation,
  insertBridgeTransfer,
  insertOperation,
  listBridgeTransfers,
  recordAuthorityXmssLeaf,
  updateBridgeTransfer,
} from "./db.js";

export { depositIdForSignature };

export const NATIVE_DECIMALS = 9;
export const MAINNET_DECIMALS = 6;
export const TOTAL_SUPPLY_SPL_RAW = 1_000_000_000_000_000n;
export const GENESIS_RESERVE_LAMPORTS = 1_000_000_000_000_000_000n;
export const MIN_BRIDGE_SPL_RAW = 1_000_000n;
export const DEPOSIT_MEMO_PREFIX = "edge:1:";
export const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
);
const TX_SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const SYSTEM_PUBKEY = new PublicKey(Buffer.alloc(32));

/* ---------------- 6 <-> 9 decimal conversion ---------------- */

export function splRawToLamports(splRaw) {
  const raw = parseU64(splRaw, "splRaw", { allowZero: true });
  const lamports = raw * LAMPORTS_PER_SPL_RAW;
  if (lamports > U64_MAX) throw httpError(400, "lamports exceeds a u64");
  return lamports;
}

export function lamportsToSplRaw(lamports) {
  const value = parseU64(lamports, "lamports", { allowZero: true });
  if (value % LAMPORTS_PER_SPL_RAW !== 0n) {
    throw httpError(400, "lamports must be divisible by 1000");
  }
  return value / LAMPORTS_PER_SPL_RAW;
}

export function validateBridgeLamports(value, field = "amountLamports") {
  const lamports = parseU64(value, field, { allowZero: false });
  if (lamports < MIN_BRIDGE_LAMPORTS) {
    throw httpError(400, "minimum bridge amount is 1 PQSOL (1_000_000_000 lamports)");
  }
  lamportsToSplRaw(lamports);
  return lamports;
}

export function parseBridgeAmountEdge(amountEdge) {
  const lamports = parseDecimalToRaw(amountEdge, 9, "amountEdge");
  if (lamports <= 0n) throw httpError(400, "amountEdge must be positive");
  if (lamports < MIN_BRIDGE_LAMPORTS) {
    throw httpError(400, "minimum bridge amount is 1 PQSOL");
  }
  lamportsToSplRaw(lamports);
  return lamports;
}

export function formatEdge(lamports) {
  return formatDecimal(parseU64(lamports, "lamports", { allowZero: true }), 9);
}

export function depositMemo(recipient) {
  return `${DEPOSIT_MEMO_PREFIX}${toPublicKey(recipient, "edgenetRecipient").toBase58()}`;
}

export function parseDepositMemo(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  const text = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(text, "utf8"))) {
    throw httpError(400, "deposit memo must be utf8");
  }
  if (!text.startsWith(DEPOSIT_MEMO_PREFIX)) {
    throw httpError(400, "deposit memo prefix mismatch");
  }
  const rest = text.slice(DEPOSIT_MEMO_PREFIX.length);
  if (!rest || rest.includes(":") || /\s/.test(rest)) {
    throw httpError(400, "deposit memo recipient is invalid");
  }
  let pk;
  try {
    pk = new PublicKey(rest);
  } catch {
    throw httpError(400, "deposit memo recipient is not a valid public key");
  }
  if (pk.toBase58() !== rest) {
    throw httpError(400, "deposit memo recipient is not canonical base58");
  }
  return pk.toBase58();
}

/* ---------------- transaction inspection helpers ---------------- */

export function transactionAccountKeys(tx) {
  const message = tx?.transaction?.message ?? tx?.message ?? {};
  const staticKeys = message.staticAccountKeys ?? message.accountKeys ?? [];
  const loaded = tx?.meta?.loadedAddresses ?? {};
  return [...staticKeys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])];
}

export function transactionInstructions(tx) {
  const message = tx?.transaction?.message ?? tx?.message ?? {};
  const keys = transactionAccountKeys(tx);
  const header = message.header ?? {};
  const signerCount = header.numRequiredSignatures ?? 0;
  const readonlySigned = header.numReadonlySignedAccounts ?? 0;
  const readonlyUnsigned = header.numReadonlyUnsignedAccounts ?? 0;
  const staticKeys =
    message.staticAccountKeys ?? message.accountKeys ?? [];
  const loadedWritable = tx?.meta?.loadedAddresses?.writable ?? [];
  const isWritableIndex = (index) => {
    if (index < staticKeys.length) {
      if (index < signerCount) {
        return index < signerCount - readonlySigned;
      }
      return index < staticKeys.length - readonlyUnsigned;
    }
    return index >= staticKeys.length && index < staticKeys.length + loadedWritable.length;
  };
  return (message.compiledInstructions ?? []).map((ix) => ({
    programId: keys[ix.programIdIndex],
    keys: ix.accountKeyIndexes.map((index) => ({
      pubkey: keys[index],
      isSigner: index < signerCount,
      isWritable: isWritableIndex(index),
    })),
    data: Buffer.from(ix.data),
  }));
}

function tokenMovements(tx, mintText) {
  const keys = transactionAccountKeys(tx);
  const entries = new Map();
  const touch = (balance, side) => {
    if (!balance || balance.mint !== mintText) return;
    const index = balance.accountIndex;
    const address = Number.isInteger(index) ? keys[index] ?? null : null;
    const entry = entries.get(index) ?? {
      accountIndex: index,
      address,
      owner: null,
      pre: 0n,
      post: 0n,
      decimals: null,
    };
    if (balance.owner) entry.owner = balance.owner;
    if (balance.uiTokenAmount?.decimals !== undefined) {
      entry.decimals = balance.uiTokenAmount.decimals;
    }
    entry[side] = BigInt(balance.uiTokenAmount?.amount ?? "0");
    entries.set(index, entry);
  };
  for (const balance of tx.meta?.preTokenBalances ?? []) touch(balance, "pre");
  for (const balance of tx.meta?.postTokenBalances ?? []) touch(balance, "post");
  return [...entries.values()];
}

export function inspectMainnetLockTransaction(
  tx,
  { mainnetMint, vaultOwner = null, vaultAta, recipient, amountSplRaw = null } = {},
) {
  if (!tx?.meta || tx.meta.err) {
    throw httpError(400, "mainnet lock transaction failed on chain");
  }
  const mintKey = toPublicKey(mainnetMint, "mainnetMint");
  const mintText = mintKey.toBase58();
  const expectedVault = toPublicKey(vaultAta, "vaultAta");
  const expectedRecipient = toPublicKey(recipient, "edgenetRecipient").toBase58();
  const instructions = transactionInstructions(tx);
  const memos = instructions.filter((ix) => ix.programId?.equals(MEMO_PROGRAM_ID));
  if (memos.length !== 1) {
    throw httpError(400, "mainnet lock transaction must contain exactly one memo");
  }
  const memoRecipient = parseDepositMemo(memos[0].data);
  if (memoRecipient !== expectedRecipient) {
    throw httpError(400, "mainnet lock memo does not bind the PQSOL recipient");
  }
  const movements = tokenMovements(tx, mintText);
  const ownerText = vaultOwner
    ? (vaultOwner instanceof PublicKey ? vaultOwner : new PublicKey(vaultOwner)).toBase58()
    : null;
  const vaultMovement =
    movements.find((m) => m.address?.equals(expectedVault)) ??
    movements.find((m) => ownerText && m.owner === ownerText);
  const delta = vaultMovement ? vaultMovement.post - vaultMovement.pre : 0n;
  if (delta <= 0n) {
    throw httpError(400, "mainnet bridge vault did not receive tokens");
  }
  if (vaultMovement.decimals !== null && vaultMovement.decimals !== MAINNET_DECIMALS) {
    throw httpError(400, "mainnet token decimals must be 6");
  }
  const expected = amountSplRaw === null ? delta : parseU64(amountSplRaw, "amountSplRaw", { allowZero: false });
  if (delta !== expected) {
    throw httpError(400, `mainnet bridge vault received ${delta}, expected ${expected}`);
  }
  const transferOk = instructions.some((ix) => {
    if (!ix.programId?.equals(TOKEN_PROGRAM_ID)) return false;
    if (ix.data.length !== 10 || ix.data[0] !== 12) return false;
    if (ix.data.readBigUInt64LE(1) !== delta) return false;
    if (ix.data[9] !== MAINNET_DECIMALS) return false;
    if (ix.keys.length < 4) return false;
    return (
      ix.keys[1].pubkey?.equals(mintKey) &&
      ix.keys[2].pubkey?.equals(expectedVault)
    );
  });
  if (!transferOk) {
    throw httpError(400, "mainnet lock must contain SPL transferChecked to bridge vault");
  }
  const lamports = splRawToLamports(delta);
  validateBridgeLamports(lamports);
  const senderMove = movements
    .filter((m) => m.pre > m.post)
    .sort((a, b) => (a.pre - a.post > b.pre - b.post ? -1 : 1))[0];
  const keys = transactionAccountKeys(tx);
  const sender =
    senderMove?.owner ??
    senderMove?.address?.toBase58?.() ??
    keys[0]?.toBase58?.() ??
    null;
  return {
    recipient: memoRecipient,
    amountSplRaw: delta,
    amountLamports: lamports,
    sender,
  };
}

export function inspectReturnToMainnetTransaction(
  tx,
  { programId, amountLamports = null, mainnetRecipient = null } = {},
) {
  if (!tx?.meta || tx.meta.err) {
    throw httpError(400, "PQSOL return transaction failed on chain");
  }
  const programKey = toPublicKey(programId, "bridgeProgramId");
  const instructions = transactionInstructions(tx);
  const programIxs = instructions.filter((ix) => ix.programId?.equals(programKey));
  if (programIxs.length !== 1) {
    throw httpError(400, "return transaction must contain exactly one ReturnToMainnet instruction");
  }
  const ix = programIxs[0];
  const decoded = decodeBridgeInstructionData(ix.data);
  if (decoded.tag !== 2) {
    throw httpError(400, "program instruction is not ReturnToMainnet");
  }
  const expectedAmount =
    amountLamports === null ? decoded.amountLamports : parseU64(amountLamports, "amountLamports");
  if (decoded.amountLamports !== expectedAmount) {
    throw httpError(400, "ReturnToMainnet amount mismatch");
  }
  validateBridgeLamports(decoded.amountLamports);
  if (decoded.mainnetRecipient === SYSTEM_PUBKEY.toBase58()) {
    throw httpError(400, "mainnet recipient must not be the default pubkey");
  }
  if (mainnetRecipient !== null) {
    const expected = toPublicKey(mainnetRecipient, "mainnetRecipient").toBase58();
    if (decoded.mainnetRecipient !== expected) {
      throw httpError(400, "ReturnToMainnet mainnet recipient mismatch");
    }
  }
  if (ix.keys.length !== 4) throw httpError(400, "ReturnToMainnet accounts are incomplete");
  const [user, configPda, vaultPda, system] = ix.keys;
  if (!user.isSigner || !user.isWritable) throw httpError(400, "ReturnToMainnet user must sign");
  if (!configPda.pubkey.equals(deriveBridgeConfigPda(programKey)) || !configPda.isWritable) {
    throw httpError(400, "ReturnToMainnet config account mismatch");
  }
  if (!vaultPda.pubkey.equals(deriveBridgeVaultPda(programKey)) || !vaultPda.isWritable) {
    throw httpError(400, "ReturnToMainnet vault account mismatch");
  }
  if (!system.pubkey.equals(SystemProgram.programId)) {
    throw httpError(400, "ReturnToMainnet system program mismatch");
  }
  const userText = user.pubkey.toBase58();
  const logs = (tx.meta.logMessages ?? []).map(parseReturnLog).filter(Boolean);
  if (logs.length !== 1) {
    throw httpError(400, "PQSOL return transaction is missing exactly one EDGE_RETURN log");
  }
  const log = logs[0];
  if (
    log.user !== userText ||
    log.mainnetRecipient !== decoded.mainnetRecipient ||
    log.amountLamports !== decoded.amountLamports ||
    log.splRaw !== decoded.amountLamports / LAMPORTS_PER_SPL_RAW
  ) {
    throw httpError(400, "EDGE_RETURN log does not match the ReturnToMainnet instruction");
  }
  return {
    user: userText,
    mainnetRecipient: decoded.mainnetRecipient,
    amountLamports: decoded.amountLamports,
    splRaw: decoded.amountLamports / LAMPORTS_PER_SPL_RAW,
  };
}

/* ---------------- keys + simulated mainnet ---------------- */

export function loadKeypairFile(keyPath, { createIfMissing = false } = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw httpError(500, `keypair at ${keyPath} is unreadable: ${err.message}`);
    }
    raw = null;
  }
  if (raw) {
    const bytes = Array.isArray(raw) ? raw : raw?.secretKey;
    if (!Array.isArray(bytes) || bytes.length !== 64) {
      throw httpError(500, `keypair at ${keyPath} must hold a 64-byte secretKey`);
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

function publicKeyFromKeyFile(keyPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    if (typeof raw?.pubkey === "string") return new PublicKey(raw.pubkey);
    const bytes = Array.isArray(raw) ? raw : raw?.secretKey;
    if (Array.isArray(bytes) && bytes.length === 64) {
      return Keypair.fromSecretKey(Uint8Array.from(bytes)).publicKey;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function pqAddressFromKeyFile(keyPath) {
  if (!keyPath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    if (typeof raw?.address === "string" && raw.address.trim()) {
      return new PublicKey(raw.address.trim()).toBase58();
    }
    return loadMlDsa44KeypairFile(keyPath).address.toBase58();
  } catch {
    return null;
  }
}

function xmssRootFromKeyFile(keyPath) {
  if (!keyPath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    if (
      typeof raw?.rootHex === "string" &&
      /^[0-9a-f]{64}$/i.test(raw.rootHex.trim())
    ) {
      return raw.rootHex.trim().toLowerCase();
    }
    return loadXmssKeypairFile(keyPath).rootHex;
  } catch {
    return null;
  }
}

function resolveConfiguredCosignerPubkey() {
  const envPubkey = (
    process.env.EDGENET_COSIGNER_PUBKEY ||
    process.env.EDGE_COSIGNER_PUBKEY ||
    ""
  ).trim();
  if (envPubkey) return envPubkey;
  return resolveCosignerPubkey() || "";
}

export function simulatedMainnetMint() {
  return new PublicKey(sha256("edgenet-l1:simulated:mainnet-mint"));
}

export function simulatedVaultOwner() {
  return new PublicKey(sha256("edgenet-l1:simulated:bridge-owner"));
}

function syntheticBlockhash() {
  return base58Encode(sha256("edgenet-l1:simulated:recent-blockhash"));
}

function resolveMainnetParams(cfg) {
  const simulate = cfg.simulateMainnet;
  let mint;
  if (cfg.mainnetMint) mint = toPublicKey(cfg.mainnetMint, "EDGE_MAINNET_MINT");
  else if (simulate) mint = simulatedMainnetMint();
  else throw httpError(503, "EDGE_MAINNET_MINT is required for live Mainnet bridging");
  const pqVaultAuthPda = cfg.mainnetPqVaultProgramId
    ? deriveMainnetVaultAuthorityPda(
        toPublicKey(cfg.mainnetPqVaultProgramId, "MAINNET_PQ_VAULT_PROGRAM_ID"),
      )
    : null;
  let owner;
  if (pqVaultAuthPda) {
    if (
      cfg.mainnetMultisig &&
      !toPublicKey(cfg.mainnetMultisig, "MAINNET_BRIDGE_MULTISIG").equals(
        pqVaultAuthPda,
      )
    ) {
      throw httpError(
        503,
        "MAINNET_BRIDGE_MULTISIG does not match MAINNET_PQ_VAULT_PROGRAM_ID authority PDA",
      );
    }
    owner = pqVaultAuthPda;
  } else if (cfg.mainnetMultisig) {
    owner = toPublicKey(cfg.mainnetMultisig, "MAINNET_BRIDGE_MULTISIG");
  } else if (simulate) {
    owner = simulatedVaultOwner();
  } else {
    throw httpError(503, "MAINNET_BRIDGE_MULTISIG is required for live Mainnet bridging");
  }
  const vaultAta = cfg.mainnetVault
    ? toPublicKey(cfg.mainnetVault, "MAINNET_BRIDGE_VAULT")
    : getAssociatedTokenAddressSync(mint, owner, true);
  return {
    mint,
    owner,
    vaultAta,
    configured: Boolean(cfg.mainnetMint),
  };
}

/* ---------------- mainnet unlock tx builder ---------------- */

export function buildMainnetUnlockTransaction({
  operator,
  cosigner,
  multisig,
  mainnetMint,
  vaultAta,
  mainnetRecipient,
  amountSplRaw,
  decimals = MAINNET_DECIMALS,
  blockhash,
}) {
  const operatorKey = toPublicKey(operator, "operator");
  const mintKey = toPublicKey(mainnetMint, "mainnetMint");
  const owner = toPublicKey(multisig, "multisig");
  const recipient = toPublicKey(mainnetRecipient, "mainnetRecipient");
  const source = toPublicKey(vaultAta, "vaultAta");
  const cosignerKey = toPublicKey(cosigner, "cosigner");
  const destAta = getAssociatedTokenAddressSync(mintKey, recipient, true);
  const tx = new Transaction({ feePayer: operatorKey, recentBlockhash: blockhash });
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(
      operatorKey,
      destAta,
      recipient,
      mintKey,
    ),
    createTransferCheckedInstruction(
      source,
      mintKey,
      destAta,
      owner,
      parseU64(amountSplRaw, "amountSplRaw", { allowZero: false }),
      decimals,
      [operatorKey, cosignerKey],
      TOKEN_PROGRAM_ID,
    ),
  );
  return { tx, destAta };
}

/* ---------------- service factory ---------------- */

export function createBridgeService(options = {}) {
  const cfg = {
    simulateMainnet: options.simulateMainnet ?? SIMULATE_MAINNET,
    edgenetRpcUrl: options.edgenetRpcUrl ?? EDGENET_RPC_URL,
    mainnetRpcUrl: options.mainnetRpcUrl ?? MAINNET_RPC_URL,
    edgenetConnection: options.edgenetConnection ?? null,
    mainnetConnection: options.mainnetConnection ?? null,
    cosignerUrl: (options.cosignerUrl ?? COSIGNER_URL).replace(/\/+$/, ""),
    cosignerClient: options.cosignerClient ?? null,
    cosignerSecret:
      options.cosignerSecret !== undefined
        ? options.cosignerSecret
        : COSIGNER_SHARED_SECRET,
    cosignerRequestTimeoutMs:
      options.cosignerRequestTimeoutMs ?? COSIGNER_REQUEST_TIMEOUT_MS,
    authorityKeypair: options.authorityKeypair ?? null,
    cosignerPubkey: options.cosignerPubkey ? toPublicKey(options.cosignerPubkey, "cosignerPubkey") : null,
    authorityPqKeypair: options.authorityPqKeypair ?? null,
    authorityPqKeyPath:
      options.authorityPqKeyPath !== undefined
        ? String(options.authorityPqKeyPath || "").trim()
        : AUTHORITY_PQ_KEY_PATH,
    cosignerPqPubkey: options.cosignerPqPubkey
      ? toPublicKey(options.cosignerPqPubkey, "cosignerPqPubkey")
      : null,
    authorityKeyPath: options.authorityKeyPath ?? AUTHORITY_KEY_PATH,
    mainnetKeyPath: options.mainnetKeyPath ?? MAINNET_OPERATOR_KEY_PATH,
    mainnetOperatorKeypair: options.mainnetOperatorKeypair ?? null,
    bridgeProgramId: options.bridgeProgramId ?? options.programId ?? resolveBridgeProgramId(),
    mainnetMint: options.mainnetMint ?? EDGE_MAINNET_MINT,
    mainnetMultisig: options.mainnetMultisig ?? MAINNET_BRIDGE_MULTISIG,
    mainnetVault: options.mainnetVault ?? MAINNET_BRIDGE_VAULT,
    mainnetPqVaultProgramId:
      options.mainnetPqVaultProgramId !== undefined
        ? options.mainnetPqVaultProgramId instanceof PublicKey
          ? options.mainnetPqVaultProgramId.toBase58()
          : String(options.mainnetPqVaultProgramId || "").trim()
        : MAINNET_PQ_VAULT_PROGRAM_ID,
    mainnetXmssAuthorityPath:
      options.mainnetXmssAuthorityPath !== undefined
        ? String(options.mainnetXmssAuthorityPath || "").trim()
        : MAINNET_XMSS_AUTHORITY_PATH,
    mainnetXmssAuthorityKeypair: options.mainnetXmssAuthorityKeypair ?? null,
    mainnetXmssCosignerRootHex:
      options.mainnetXmssCosignerRootHex !== undefined
        ? String(options.mainnetXmssCosignerRootHex || "").trim().toLowerCase()
        : MAINNET_XMSS_COSIGNER_ROOT.toLowerCase(),
    rpcTimeoutMs: options.rpcTimeoutMs ?? RPC_TIMEOUT_MS,
    confirmTimeoutMs: options.confirmTimeoutMs ?? BRIDGE_CONFIRM_TIMEOUT_MS,
    db: options.db ?? null,
    now: options.now ?? (() => Date.now()),
    statusCacheTtlMs: options.statusCacheTtlMs ?? 12_000,
  };
  let edgenetConnection = cfg.edgenetConnection;
  let mainnetConnection = cfg.mainnetConnection;
  let cachedAuthorityPq = cfg.authorityPqKeypair;
  let cachedMainnetXmssAuthority = cfg.mainnetXmssAuthorityKeypair;
  const redeemInFlight = new Set();
  const returnInFlight = new Set();
  let unlockMutex = Promise.resolve();
  let statusCache = { value: null, expiresAt: 0 };
  let statusInFlight = null;

  function invalidateStatusCache() {
    statusCache = { value: null, expiresAt: 0 };
  }

  /** Serializes live Mainnet unlocks so vault balance checks cannot race. */
  function withUnlockMutex(fn) {
    const run = unlockMutex.then(fn, fn);
    unlockMutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function getDbHandle() {
    return cfg.db ?? getDb();
  }
  function getEdgenetConnection() {
    if (!edgenetConnection) {
      edgenetConnection = createConnection(cfg.edgenetRpcUrl, {
        commitment: "confirmed",
        timeoutMs: cfg.rpcTimeoutMs,
      });
    }
    return edgenetConnection;
  }
  function getMainnetConnection() {
    if (!mainnetConnection) {
      mainnetConnection = createConnection(cfg.mainnetRpcUrl, {
        commitment: "confirmed",
        timeoutMs: cfg.rpcTimeoutMs,
      });
    }
    return mainnetConnection;
  }
  function resolveProgramKey() {
    if (!cfg.bridgeProgramId) {
      throw httpError(503, "bridge program id is not configured");
    }
    return toPublicKey(cfg.bridgeProgramId, "bridgeProgramId");
  }
  function getAuthorityKeypair() {
    if (cfg.authorityKeypair) return cfg.authorityKeypair;
    const keypair = loadKeypairFile(cfg.authorityKeyPath, {
      createIfMissing: cfg.simulateMainnet,
    });
    if (!keypair) {
      throw httpError(503, `authority keypair not found at ${cfg.authorityKeyPath}`);
    }
    return keypair;
  }
  function getL1AuthorityPq() {
    if (cachedAuthorityPq) return cachedAuthorityPq;
    if (!cfg.authorityPqKeyPath) return null;
    try {
      cachedAuthorityPq = loadMlDsa44KeypairFile(cfg.authorityPqKeyPath);
    } catch (err) {
      throw httpError(
        503,
        `L1 ML-DSA-44 authority keypair at ${cfg.authorityPqKeyPath} is unreadable: ${err?.message || "error"}`,
      );
    }
    return cachedAuthorityPq;
  }
  function getMainnetXmssAuthority() {
    if (cachedMainnetXmssAuthority) return cachedMainnetXmssAuthority;
    if (!cfg.mainnetXmssAuthorityPath) return null;
    try {
      cachedMainnetXmssAuthority = loadXmssKeypairFile(
        cfg.mainnetXmssAuthorityPath,
      );
    } catch (err) {
      throw httpError(
        503,
        `Mainnet XMSS authority keypair at ${cfg.mainnetXmssAuthorityPath} is unreadable: ${err?.message || "error"}`,
      );
    }
    return cachedMainnetXmssAuthority;
  }
  function getMainnetOperatorKeypair() {
    if (cfg.mainnetOperatorKeypair) return cfg.mainnetOperatorKeypair;
    const operator = loadKeypairFile(cfg.mainnetKeyPath, {
      createIfMissing: false,
    });
    if (!operator) {
      throw httpError(
        503,
        `Mainnet operator keypair not found at ${cfg.mainnetKeyPath}`,
      );
    }
    return operator;
  }
  async function getL1CosignerPqPubkey() {
    if (cfg.cosignerPqPubkey) return cfg.cosignerPqPubkey;
    const envPq = (
      process.env.EDGENET_COSIGNER_PQ_PUBKEY ||
      EDGENET_COSIGNER_PQ_PUBKEY ||
      ""
    ).trim();
    if (envPq) return toPublicKey(envPq, "EDGENET_COSIGNER_PQ_PUBKEY");
    const deploy = readDeployFile();
    const deployPq = String(
      deploy?.l1Cosigner ||
        deploy?.cosignerPq ||
        deploy?.bridge?.l1Cosigner ||
        "",
    ).trim();
    if (deployPq) return toPublicKey(deployPq, "l1Cosigner");
    try {
      const res = await fetch(`${cfg.cosignerUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      const payload = await res.json();
      if (payload?.cosignerPqPubkey) {
        return new PublicKey(payload.cosignerPqPubkey);
      }
    } catch {
      /* fall through */
    }
    throw httpError(
      503,
      "L1 ML-DSA-44 co-signer public key is not configured or reachable",
    );
  }
  async function getCosignerPubkey() {
    if (cfg.cosignerPubkey) return cfg.cosignerPubkey;
    const configured = resolveConfiguredCosignerPubkey();
    if (configured) return toPublicKey(configured, "EDGENET_COSIGNER_PUBKEY");
    try {
      const res = await fetch(`${cfg.cosignerUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      const payload = await res.json();
      if (payload?.cosignerPubkey) return new PublicKey(payload.cosignerPubkey);
    } catch {
      /* fall through */
    }
    throw httpError(503, "co-signer public key is not configured or reachable");
  }
  async function postCosigner(pathname, body) {
    if (typeof cfg.cosignerClient === "function") {
      return cfg.cosignerClient(pathname, body);
    }
    const headers = { "content-type": "application/json" };
    if (cfg.cosignerSecret) headers["x-cosigner-secret"] = cfg.cosignerSecret;
    let response;
    try {
      response = await fetch(`${cfg.cosignerUrl}${pathname}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.cosignerRequestTimeoutMs),
      });
    } catch (err) {
      throw httpError(503, `co-signer request failed: ${err?.message || "network error"}`);
    }
    let text;
    let payload;
    try {
      text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok || !payload || payload.ok !== true) {
      const message = payload?.error || text || `HTTP ${response.status}`;
      throw httpError(
        response.status >= 400 && response.status < 500 ? response.status : 502,
        `co-signer rejected request: ${message}`,
      );
    }
    return payload;
  }

  async function confirmSignature(conn, signature, lastValidBlockHeight, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      let status = null;
      try {
        const result = await conn.getSignatureStatuses([signature], {
          searchTransactionHistory: false,
        });
        status = result?.value?.[0] ?? null;
      } catch {
        /* retry until deadline */
      }
      if (status) {
        if (status.err) {
          throw httpError(502, `transaction failed on chain: ${JSON.stringify(status.err)}`);
        }
        if (
          status.confirmationStatus === "confirmed" ||
          status.confirmationStatus === "finalized" ||
          status.confirmations === null ||
          status.confirmations === undefined
        ) {
          return status;
        }
      }
      if (Number.isSafeInteger(lastValidBlockHeight)) {
        try {
          const height = await conn.getBlockHeight("confirmed");
          if (Number.isSafeInteger(height) && height > lastValidBlockHeight) {
            throw httpError(504, "transaction expired before confirmation");
          }
        } catch (err) {
          if (err.status) throw err;
        }
      }
      if (Date.now() >= deadline) {
        throw httpError(504, "timed out waiting for transaction confirmation");
      }
      await sleep(150);
    }
  }

  function decodeSignedTx(base64, original) {
    if (typeof base64 !== "string" || !base64) {
      throw httpError(502, "co-signer returned no signed transaction");
    }
    let signed;
    try {
      signed = Transaction.from(Buffer.from(base64, "base64"));
    } catch (err) {
      throw httpError(502, `co-signer returned an unreadable transaction: ${err.message}`);
    }
    if (!signed.serializeMessage().equals(original.serializeMessage())) {
      throw httpError(502, "co-signer changed the transaction message");
    }
    let rawTx;
    try {
      rawTx = signed.serialize({ requireAllSignatures: true, verifySignatures: true });
    } catch (err) {
      throw httpError(502, `co-signer returned an invalid transaction: ${err.message}`);
    }
    const sig = signed.signatures?.[0]?.signature;
    if (!sig || sig.length !== 64) {
      throw httpError(502, "co-signed transaction is missing its fee payer signature");
    }
    return { signed, rawTx, txSig: base58Encode(Buffer.from(sig)) };
  }

  function decodeSignedV2Tx(
    payload,
    { messageBytes, authorityTypedSig, cosignerPubkey },
  ) {
    const base64 = payload?.signedTxBase64;
    if (typeof base64 !== "string" || !base64) {
      throw httpError(502, "co-signer returned no signed V2 transaction");
    }
    const rawTx = Buffer.from(base64, "base64");
    const msgBuf = Buffer.from(messageBytes);
    const authSigBuf = Buffer.from(authorityTypedSig);
    const expectedLen = msgBuf.length + ML_DSA_44_TYPED_SIGNATURE_BYTES * 2;
    if (rawTx.length !== expectedLen) {
      throw httpError(
        502,
        `co-signer returned V2 transaction of ${rawTx.length} bytes, expected ${expectedLen}`,
      );
    }
    if (!rawTx.subarray(0, msgBuf.length).equals(msgBuf)) {
      throw httpError(502, "co-signer changed the V2 transaction message");
    }
    const slot0Start = msgBuf.length;
    const slot1Start = slot0Start + ML_DSA_44_TYPED_SIGNATURE_BYTES;
    if (!rawTx.subarray(slot0Start, slot1Start).equals(authSigBuf)) {
      throw httpError(502, "co-signer altered the authority ML-DSA-44 signature slot");
    }
    const cosignerTypedSig = rawTx.subarray(slot1Start, expectedLen);
    if (!verifyMlDsa44TypedSignature(msgBuf, cosignerPubkey, cosignerTypedSig)) {
      throw httpError(502, "co-signer returned an invalid ML-DSA-44 signature");
    }
    const expectedTxId = computeV2TxId(msgBuf);
    if (
      payload?.txid !== undefined &&
      payload?.txid !== null &&
      String(payload.txid).trim().toLowerCase() !== expectedTxId
    ) {
      throw httpError(
        502,
        `co-signer returned V2 txid ${payload.txid}, expected ${expectedTxId}`,
      );
    }
    return { rawTx, txSig: expectedTxId };
  }

  async function prepareDeposit({
    mainnetSender,
    edgenetRecipient,
    pqsolRecipient,
    amountEdge,
    amountPqsol,
    amountLamports = null,
  } = {}) {
    const sender = toPublicKey(mainnetSender, "mainnetSender");
    const recipientInput = edgenetRecipient ?? pqsolRecipient;
    const recipient = toPublicKey(recipientInput, "edgenetRecipient");
    const edgeInput = amountEdge ?? amountPqsol;
    const lamports =
      edgeInput !== undefined && edgeInput !== null
        ? parseBridgeAmountEdge(edgeInput)
        : validateBridgeLamports(amountLamports, "amountLamports");
    const splRaw = lamportsToSplRaw(lamports);
    const params = resolveMainnetParams(cfg);
    let blockhash;
    let lastValidBlockHeight = null;
    if (cfg.simulateMainnet) {
      blockhash = syntheticBlockhash();
    } else {
      const latest = await getMainnetConnection().getLatestBlockhash("confirmed");
      if (!latest?.blockhash) throw httpError(502, "Mainnet RPC returned no blockhash");
      blockhash = latest.blockhash;
      lastValidBlockHeight = latest.lastValidBlockHeight ?? null;
    }
    const sourceAta = getAssociatedTokenAddressSync(params.mint, sender, false);
    const tx = new Transaction({ feePayer: sender, recentBlockhash: blockhash });
    tx.add(
      createTransferCheckedInstruction(
        sourceAta,
        params.mint,
        params.vaultAta,
        sender,
        splRaw,
        MAINNET_DECIMALS,
      ),
      new TransactionInstruction({
        programId: MEMO_PROGRAM_ID,
        keys: [],
        data: Buffer.from(depositMemo(recipient), "utf8"),
      }),
    );
    const txBase64 = tx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
    let simLockTxSig = null;
    if (cfg.simulateMainnet) {
      simLockTxSig = `sim_${crypto.randomBytes(16).toString("hex")}`;
      insertOperation(
        {
          id: `simdep:${simLockTxSig}`,
          kind: "simulated-deposit",
          owner: sender.toBase58(),
          stage: "prepared",
          status: "pending",
          refs: {
            mainnetSender: sender.toBase58(),
            edgenetRecipient: recipient.toBase58(),
            amountLamports: lamports.toString(),
            amountSplRaw: splRaw.toString(),
            mainnetMint: params.mint.toBase58(),
            mainnetVault: params.vaultAta.toBase58(),
            createdAt: cfg.now(),
          },
        },
        getDbHandle(),
      );
    }
    return {
      txBase64,
      blockhash,
      lastValidBlockHeight,
      memo: depositMemo(recipient),
      mainnetMint: params.mint.toBase58(),
      mainnetVault: params.vaultAta.toBase58(),
      mainnetVaultOwner: params.owner.toBase58(),
      sourceTokenAccount: sourceAta.toBase58(),
      amountEdge: formatEdge(lamports),
      amountLamports: lamports.toString(),
      amountSplRaw: splRaw.toString(),
      decimals: MAINNET_DECIMALS,
      simulated: cfg.simulateMainnet,
      simLockTxSig,
    };
  }

  async function checkSubmittedOnChain(conn, { txSig, processedPda, programKey }) {
    if (processedPda && programKey && typeof conn.getAccountInfo === "function") {
      try {
        const info = await conn.getAccountInfo(processedPda, "confirmed");
        if (info?.owner?.equals(programKey)) {
          return "completed";
        }
      } catch {
        /* fall through to signature check */
      }
    }
    if (txSig && typeof conn.getSignatureStatuses === "function") {
      try {
        const result = await conn.getSignatureStatuses([txSig], {
          searchTransactionHistory: true,
        });
        const status = result?.value?.[0] ?? null;
        if (status) {
          if (
            status.err === null &&
            (status.confirmationStatus === "confirmed" ||
              status.confirmationStatus === "finalized" ||
              status.confirmations === null ||
              status.confirmations === undefined)
          ) {
            return "completed";
          }
          if (status.err && status.confirmationStatus === "finalized") {
            return "retry";
          }
          return "pending";
        }
      } catch {
        return "pending";
      }
      if (typeof conn.getTransaction === "function") {
        try {
          const tx = await fetchTransactionWithV2(conn, txSig, {
            commitment: "finalized",
            timeoutMs: cfg.rpcTimeoutMs,
          });
          if (tx && tx.meta && tx.meta.err == null) return "completed";
          if (tx && tx.meta && tx.meta.err != null) return "retry";
        } catch {
          return "pending";
        }
      }
      return "retry";
    }
    return "pending";
  }

  function getOrSignAuthorityXmss({
    rootHex,
    returnTxSig,
    digest,
    digestHex,
    usedBitmapA,
    db,
    xmssAuth,
  }) {
    const saved = findAuthorityXmssSigByDigest(
      rootHex,
      returnTxSig,
      digestHex,
      db,
    );
    if (saved) {
      const savedSig = Buffer.from(saved.sigBase64, "base64");
      if (savedSig.length !== XMSS_SIG_BYTES) {
        throw httpError(
          500,
          "persisted XMSS authority signature has invalid length",
        );
      }
      const check = verifyXmssSignature(
        savedSig,
        digest,
        xmssAuth.root,
        xmssAuth.pkSeed,
      );
      if (!check.ok || check.leafIdx !== saved.leafIdx) {
        throw httpError(
          500,
          "persisted XMSS authority signature failed verification",
        );
      }
      if (saved.leafIdx >= MAX_UNLOCK_LEAVES) {
        throw httpError(
          503,
          "persisted XMSS leafA is in reserved rotation range",
        );
      }
      return { leafA: saved.leafIdx, sigA: savedSig, reused: true };
    }

    const localUsed = getAuthorityUsedXmssLeaves(rootHex, db);
    let leafA = -1;
    for (let i = 0; i < MAX_UNLOCK_LEAVES; i += 1) {
      if (localUsed.has(i)) continue;
      if (usedBitmapA) {
        const word = Math.floor(i / 64);
        const bit = BigInt(i % 64);
        if (((usedBitmapA[word] >> bit) & 1n) !== 0n) continue;
      }
      leafA = i;
      break;
    }
    if (leafA < 0) {
      throw httpError(
        503,
        "XMSS leaf tree exhausted — rotate roots required",
      );
    }
    const sigA = signXmss(xmssAuth, leafA, digest);
    const checkA = verifyXmssSignature(
      sigA,
      digest,
      xmssAuth.root,
      xmssAuth.pkSeed,
    );
    if (!checkA.ok || checkA.leafIdx !== leafA) {
      throw httpError(500, "local XMSS authority signature self-check failed");
    }
    recordAuthorityXmssLeaf(
      {
        rootHex,
        leafIdx: leafA,
        returnTxSig,
        digestHex,
        sigBase64: sigA.toString("base64"),
        createdAt: cfg.now(),
      },
      db,
    );
    return { leafA, sigA, reused: false };
  }

  async function redeemDeposit({
    lockTxSig,
    edgenetRecipient,
    pqsolRecipient,
    amountEdge,
    amountPqsol,
    amountLamports,
    amountSplRaw,
    mainnetSender,
  } = {}) {
    if (typeof lockTxSig !== "string" || !lockTxSig.trim()) {
      throw httpError(400, "lockTxSig is required");
    }
    let lockSig = lockTxSig.trim();
    if (!(cfg.simulateMainnet && lockSig.startsWith("sim_"))) {
      const normalized = normalizeEdgenetTxSig(lockSig);
      if (!normalized) {
        throw httpError(400, "lockTxSig must be a base58 transaction signature");
      }
      lockSig = normalized;
    }
    const recipientInput = edgenetRecipient ?? pqsolRecipient;
    const recipient = toPublicKey(recipientInput, "edgenetRecipient");
    const recipientText = recipient.toBase58();
    const edgeInput = amountEdge ?? amountPqsol;
    const db = getDbHandle();
    let lamports;
    let splRaw;
    let mainnetMintText;
    let senderText = null;

    if (cfg.simulateMainnet && lockSig.startsWith("sim_")) {
      const op = getOperation(`simdep:${lockSig}`, db);
      if (!op) throw httpError(400, "unknown simulated lock transaction");
      const refs = op.refs ?? {};
      if (refs.edgenetRecipient !== recipientText) {
        throw httpError(400, "simulated lock recipient mismatch");
      }
      lamports = validateBridgeLamports(refs.amountLamports);
      splRaw = lamportsToSplRaw(lamports);
      mainnetMintText = refs.mainnetMint;
      senderText = refs.mainnetSender ?? null;
    } else if (cfg.simulateMainnet) {
      if (edgeInput !== undefined && edgeInput !== null) {
        lamports = parseBridgeAmountEdge(edgeInput);
      } else if (amountLamports !== undefined && amountLamports !== null) {
        lamports = validateBridgeLamports(amountLamports);
      } else if (amountSplRaw !== undefined && amountSplRaw !== null) {
        splRaw = parseU64(amountSplRaw, "amountSplRaw", { allowZero: false });
        lamports = validateBridgeLamports(splRawToLamports(splRaw));
      } else {
        throw httpError(
          400,
          "simulated redeem requires a prepared sim lockTxSig or amountEdge/amountLamports",
        );
      }
      splRaw = lamportsToSplRaw(lamports);
      mainnetMintText = resolveMainnetParams(cfg).mint.toBase58();
      senderText = mainnetSender
        ? toPublicKey(mainnetSender, "mainnetSender").toBase58()
        : null;
    } else {
      if (!TX_SIG_PATTERN.test(lockSig)) {
        throw httpError(400, "lockTxSig must be a base58 transaction signature");
      }
      const params = resolveMainnetParams(cfg);
      const mainnetConn = getMainnetConnection();
      let tx = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          tx = await mainnetConn.getTransaction(lockSig, {
            commitment: "finalized",
            maxSupportedTransactionVersion: 0,
          });
        } catch (err) {
          throw httpError(502, `Mainnet RPC unavailable: ${err?.message || "error"}`);
        }
        if (tx) break;
        if (typeof mainnetConn.getSignatureStatuses === "function") {
          let sigStatus = null;
          try {
            const statuses = await mainnetConn.getSignatureStatuses([lockSig], {
              searchTransactionHistory: true,
            });
            sigStatus = statuses?.value?.[0] ?? null;
          } catch {
            sigStatus = null;
          }
          if (
            sigStatus &&
            sigStatus.err === null &&
            (sigStatus.confirmationStatus === "processed" ||
              sigStatus.confirmationStatus === "confirmed")
          ) {
            const pendingErr = httpError(
              425,
              "Mainnet lock transaction is confirmed and awaiting finality (~15s); retrying automatically",
            );
            pendingErr.code = "PENDING_FINALITY";
            throw pendingErr;
          }
          if (sigStatus && sigStatus.err) {
            throw httpError(400, "mainnet lock transaction failed on chain");
          }
        }
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      if (!tx) {
        throw httpError(400, `mainnet lock transaction ${lockSig} was not found on chain`);
      }
      const lock = inspectMainnetLockTransaction(tx, {
        mainnetMint: params.mint,
        vaultOwner: params.owner,
        vaultAta: params.vaultAta,
        recipient: recipientText,
      });
      lamports = lock.amountLamports;
      splRaw = lock.amountSplRaw;
      mainnetMintText = params.mint.toBase58();
      senderText = lock.sender;
    }

    validateBridgeLamports(lamports);
    const existing = findBridgeTransferByLockSig(lockSig, db);
    if (existing) {
      if (existing.status === "completed") {
        throw httpError(409, "deposit already redeemed");
      }
      if (existing.edgenetRecipient && existing.edgenetRecipient !== recipientText) {
        throw httpError(409, "deposit already redeemed");
      }
      if (existing.status === "submitted") {
        const programKey = resolveProgramKey();
        const processedPda = deriveProcessedDepositPda(
          programKey,
          depositIdForSignature(lockSig),
        );
        const onChainState = await checkSubmittedOnChain(getEdgenetConnection(), {
          txSig: existing.edgenetReleaseTxSig,
          processedPda,
          programKey,
        });
        if (onChainState === "completed") {
          const updated = updateBridgeTransfer(
            existing.id,
            { status: "completed", error: null, updatedAt: cfg.now() },
            db,
          );
          invalidateStatusCache();
          return { status: "completed", transfer: updated, idempotent: true };
        }
        if (onChainState === "pending") {
          throw httpError(409, "deposit already submitted and awaiting finality");
        }
      }
      if (redeemInFlight.has(lockSig)) {
        throw httpError(409, "deposit already in progress");
      }
    }
    if (redeemInFlight.has(lockSig)) {
      throw httpError(409, "deposit already in progress");
    }
    redeemInFlight.add(lockSig);
    try {
    const programKey = resolveProgramKey();
    const authorityPq = getL1AuthorityPq();
    let authority = null;
    let cosignerPubkey = null;
    let cosignerPqPubkey = null;
    if (authorityPq) {
      cosignerPqPubkey = await getL1CosignerPqPubkey();
      if (authorityPq.address.equals(cosignerPqPubkey)) {
        throw httpError(503, "co-signer must be a different key than the authority");
      }
    } else {
      authority = getAuthorityKeypair();
      cosignerPubkey = await getCosignerPubkey();
      if (authority.publicKey.equals(cosignerPubkey)) {
        throw httpError(503, "co-signer must be a different key than the authority");
      }
    }
    let transfer;
    if (existing) {
      transfer = updateBridgeTransfer(
        existing.id,
        {
          status: "pending",
          error: null,
          edgenetReleaseTxSig: null,
          amountSplRaw: splRaw,
          amountLamports: lamports,
          mainnetSender: senderText,
          updatedAt: cfg.now(),
        },
        db,
      );
    } else {
      try {
        transfer = insertBridgeTransfer(
          {
            direction: "deposit",
            mainnetMint: mainnetMintText,
            amountSplRaw: splRaw,
            amountLamports: lamports,
            mainnetSender: senderText,
            edgenetRecipient: recipientText,
            mainnetLockTxSig: lockSig,
            status: "pending",
            createdAt: cfg.now(),
            updatedAt: cfg.now(),
          },
          db,
        );
      } catch (err) {
        if (String(err?.message || "").includes("UNIQUE")) {
          throw httpError(409, "deposit already redeemed");
        }
        throw err;
      }
    }

    try {
      const depositId = depositIdForSignature(lockSig);
      const conn = getEdgenetConnection();
      const latest = await conn.getLatestBlockhash("confirmed");
      if (!latest?.blockhash) throw httpError(502, "PQSOL RPC returned no blockhash");
      let rawTx;
      let txSig;
      if (authorityPq) {
        const releaseIx = buildReleaseToEdgenetInstruction({
          programId: programKey,
          authority: authorityPq.address,
          cosigner: cosignerPqPubkey,
          recipient: recipientText,
          depositId,
          amountLamports: lamports,
        });
        const compiled = compileV2Message({
          feePayer: authorityPq.address,
          recentBlockhash: latest.blockhash,
          instructions: [releaseIx],
        });
        const authoritySig = signMlDsa44(compiled.messageBytes, authorityPq);
        const authorityTypedSig = encodeMlDsa44TypedSignature(
          authorityPq,
          authoritySig,
        );
        const payload = await postCosigner("/cosign/edgenet-release", {
          version: 2,
          messageBase64: bytesToBase64(compiled.messageBytes),
          authoritySigBase64: bytesToBase64(authorityTypedSig),
          mainnetLockTxSig: lockSig,
          edgenetRecipient: recipientText,
          amountLamports: lamports.toString(),
          mainnetMint: mainnetMintText,
        });
        ({ rawTx, txSig } = decodeSignedV2Tx(payload, {
          messageBytes: compiled.messageBytes,
          authorityTypedSig,
          cosignerPubkey: cosignerPqPubkey,
        }));
      } else {
        const tx = new Transaction({
          feePayer: authority.publicKey,
          recentBlockhash: latest.blockhash,
        });
        tx.add(
          buildReleaseToEdgenetInstruction({
            programId: programKey,
            authority: authority.publicKey,
            cosigner: cosignerPubkey,
            recipient: recipientText,
            depositId,
            amountLamports: lamports,
          }),
        );
        tx.partialSign(authority);
        const unsignedBase64 = tx
          .serialize({ requireAllSignatures: false, verifySignatures: false })
          .toString("base64");
        const payload = await postCosigner("/cosign/edgenet-release", {
          txBase64: unsignedBase64,
          mainnetLockTxSig: lockSig,
          edgenetRecipient: recipientText,
          amountLamports: lamports.toString(),
          mainnetMint: mainnetMintText,
        });
        ({ rawTx, txSig } = decodeSignedTx(payload.signedTxBase64, tx));
      }
      let returned;
      try {
        returned = await conn.sendRawTransaction(rawTx, {
          skipPreflight: false,
          maxRetries: 0,
        });
      } catch (err) {
        throw httpError(502, `PQSOL release submission failed: ${err?.message || "error"}`);
      }
      const normalizedReturned = authorityPq
        ? String(returned ?? "").toLowerCase()
        : returned;
      if (normalizedReturned !== txSig) {
        throw httpError(
          502,
          `PQSOL RPC returned signature ${returned}, expected ${txSig}`,
        );
      }
      transfer = updateBridgeTransfer(
        transfer.id,
        {
          edgenetReleaseTxSig: txSig,
          status: "submitted",
          updatedAt: cfg.now(),
        },
        db,
      );
      try {
        await confirmSignature(
          conn,
          txSig,
          latest.lastValidBlockHeight,
          cfg.confirmTimeoutMs,
        );
      } catch (err) {
        updateBridgeTransfer(
          transfer.id,
          { status: "submitted", error: err?.message || "confirmation pending", updatedAt: cfg.now() },
          db,
        );
        throw err;
      }
      transfer = updateBridgeTransfer(
        transfer.id,
        { status: "completed", error: null, updatedAt: cfg.now() },
        db,
      );
      invalidateStatusCache();
      return { status: "completed", transfer };
    } catch (err) {
      updateBridgeTransfer(
        transfer.id,
        {
          status: transfer.edgenetReleaseTxSig ? "submitted" : "failed",
          error: err?.message || "release failed",
          updatedAt: cfg.now(),
        },
        db,
      );
      throw err;
    }
    } finally {
      redeemInFlight.delete(lockSig);
    }
  }

  async function returnToMainnet({ returnTxSig } = {}) {
    if (typeof returnTxSig !== "string" || !returnTxSig.trim()) {
      throw httpError(400, "returnTxSig is required");
    }
    const sig = normalizeEdgenetTxSig(returnTxSig);
    if (!sig) {
      throw httpError(400, "returnTxSig must be a base58 signature or 64-char hex V2 transaction ID");
    }
    const db = getDbHandle();
    const existingReturn = findBridgeTransferByReturnSig(sig, db);
    if (existingReturn) {
      if (existingReturn.status === "completed") {
        throw httpError(409, "return already released");
      }
      if (existingReturn.status === "submitted") {
        let onChainState = "pending";
        if (!cfg.simulateMainnet) {
          const mainnetConn = getMainnetConnection();
          const returnTxId = sha256(Buffer.from(sig, "utf8"));
          const vaultProgramKey = cfg.mainnetPqVaultProgramId
            ? toPublicKey(
                cfg.mainnetPqVaultProgramId,
                "MAINNET_PQ_VAULT_PROGRAM_ID",
              )
            : null;
          const processedPda = vaultProgramKey
            ? deriveMainnetProcessedPda(vaultProgramKey, returnTxId)
            : null;
          onChainState = await checkSubmittedOnChain(mainnetConn, {
            txSig: existingReturn.mainnetUnlockTxSig,
            processedPda,
            programKey: vaultProgramKey,
          });
        }
        if (onChainState === "completed") {
          const updated = updateBridgeTransfer(
            existingReturn.id,
            { status: "completed", error: null, updatedAt: cfg.now() },
            db,
          );
          invalidateStatusCache();
          return { status: "completed", transfer: updated, idempotent: true };
        }
        if (onChainState === "pending") {
          throw httpError(409, "return already submitted and awaiting finality");
        }
      }
    }
    if (returnInFlight.has(sig)) {
      throw httpError(409, "return already in progress");
    }
    returnInFlight.add(sig);
    try {
    const programKey = resolveProgramKey();
    const conn = getEdgenetConnection();
    let tx = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        tx = await fetchTransactionWithV2(conn, sig, {
          commitment: "finalized",
          timeoutMs: cfg.rpcTimeoutMs,
        });
      } catch (err) {
        throw httpError(502, `PQSOL RPC unavailable: ${err?.message || "error"}`);
      }
      if (tx) break;
      if (attempt < 2) await sleep(200);
    }
    if (!tx) {
      throw httpError(400, `PQSOL transaction ${sig} was not found or is not finalized`);
    }
    const parsed = inspectReturnToMainnetTransaction(tx, { programId: programKey });
    const lamports = parsed.amountLamports;
    const splRaw = parsed.splRaw;
    validateBridgeLamports(lamports);
    const params = resolveMainnetParams(cfg);
    const mainnetMintText = params.mint.toBase58();
    const recipientText = parsed.mainnetRecipient;

    let transfer;
    if (existingReturn) {
      if (existingReturn.mainnetRecipient !== recipientText) {
        throw httpError(409, "return already released");
      }
      transfer = updateBridgeTransfer(
        existingReturn.id,
        {
          status: "pending",
          error: null,
          mainnetUnlockTxSig: null,
          amountSplRaw: splRaw,
          amountLamports: lamports,
          mainnetMint: mainnetMintText,
          updatedAt: cfg.now(),
        },
        db,
      );
    } else {
      try {
        transfer = insertBridgeTransfer(
          {
            direction: "return",
            mainnetMint: mainnetMintText,
            amountSplRaw: splRaw,
            amountLamports: lamports,
            edgenetUser: parsed.user,
            mainnetRecipient: recipientText,
            edgenetReturnTxSig: sig,
            status: "pending",
            createdAt: cfg.now(),
            updatedAt: cfg.now(),
          },
          db,
        );
      } catch (err) {
        if (String(err?.message || "").includes("UNIQUE")) {
          throw httpError(409, "return already released");
        }
        throw err;
      }
    }

    try {
      const xmssAuth = cfg.mainnetPqVaultProgramId
        ? getMainnetXmssAuthority()
        : null;
      if (cfg.mainnetPqVaultProgramId && !xmssAuth) {
        throw httpError(
          503,
          "MAINNET_XMSS_AUTHORITY_PATH is required when MAINNET_PQ_VAULT_PROGRAM_ID is configured",
        );
      }

      if (cfg.mainnetPqVaultProgramId && xmssAuth) {
        const vaultProgramKey = toPublicKey(
          cfg.mainnetPqVaultProgramId,
          "MAINNET_PQ_VAULT_PROGRAM_ID",
        );
        const configPda = deriveMainnetVaultConfigPda(vaultProgramKey);
        const returnTxId = sha256(Buffer.from(sig, "utf8"));
        const mainnetRecipientKey = toPublicKey(
          recipientText,
          "mainnetRecipient",
        );
        const recipientAta = getAssociatedTokenAddressSync(
          params.mint,
          mainnetRecipientKey,
          true,
        );

        if (cfg.simulateMainnet) {
          return await withUnlockMutex(async () => {
            const epoch = 0n;
            const digest = computeUnlockDigest({
              programId: vaultProgramKey,
              configPda,
              epoch,
              returnTxId,
              mint: params.mint,
              recipientOwner: mainnetRecipientKey,
              recipientAta,
              amountRaw: splRaw,
            });
            const digestHex = digest.toString("hex");
            const { leafA, sigA } = getOrSignAuthorityXmss({
              rootHex: xmssAuth.rootHex,
              returnTxSig: sig,
              digest,
              digestHex,
              usedBitmapA: null,
              db,
              xmssAuth,
            });
            const payload = await postCosigner("/cosign/mainnet-unlock-pq", {
              edgenetReturnTxSig: sig,
              mainnetRecipient: recipientText,
              recipientAta: recipientAta.toBase58(),
              amountLamports: lamports.toString(),
              amountSplRaw: splRaw.toString(),
              mainnetMint: mainnetMintText,
              epoch: epoch.toString(),
              sigABase64: sigA.toString("base64"),
            });
            if (
              payload.ok !== true ||
              payload.scheme !== "xmss-sha256-h10" ||
              payload.digestHex !== digestHex
            ) {
              throw httpError(
                502,
                "co-signer returned invalid XMSS unlock payload",
              );
            }
            const returnedRootBHex = String(payload.rootBHex || "")
              .trim()
              .toLowerCase();
            if (
              cfg.mainnetXmssCosignerRootHex &&
              returnedRootBHex !== cfg.mainnetXmssCosignerRootHex
            ) {
              throw httpError(
                502,
                "co-signer XMSS rootB does not match configured mainnetXmssCosignerRootHex",
              );
            }
            const expectedRootBHex =
              cfg.mainnetXmssCosignerRootHex || returnedRootBHex;
            const seedBHex = String(payload.pkSeedBHex || "")
              .trim()
              .toLowerCase();
            if (
              !/^[0-9a-f]{64}$/.test(expectedRootBHex) ||
              !/^[0-9a-f]{64}$/.test(seedBHex)
            ) {
              throw httpError(
                502,
                "co-signer response missing XMSS rootBHex or pkSeedBHex",
              );
            }
            const sigB = Buffer.from(
              String(payload.sigBBase64 || ""),
              "base64",
            );
            if (sigB.length !== XMSS_SIG_BYTES) {
              throw httpError(
                502,
                "co-signer returned invalid XMSS signature length",
              );
            }
            const checkB = verifyXmssSignature(
              sigB,
              digest,
              Buffer.from(expectedRootBHex, "hex"),
              Buffer.from(seedBHex, "hex"),
            );
            if (
              !checkB.ok ||
              checkB.leafIdx !== payload.leafB ||
              checkB.leafIdx >= MAX_UNLOCK_LEAVES
            ) {
              throw httpError(
                502,
                "co-signer returned an invalid XMSS signature",
              );
            }
            const simSig = `sim_unlock_${digestHex}`;
            transfer = updateBridgeTransfer(
              transfer.id,
              {
                mainnetUnlockTxSig: simSig,
                status: "completed",
                error: null,
                updatedAt: cfg.now(),
              },
              db,
            );
            invalidateStatusCache();
            return {
              status: "completed",
              transfer,
              pqUnlock: {
                scheme: "xmss-sha256-h10",
                vaultProgramId: vaultProgramKey.toBase58(),
                epoch: epoch.toString(),
                leafA,
                leafB: checkB.leafIdx,
                digestHex,
              },
            };
          });
        }

        return await withUnlockMutex(async () => {
          const operator = getMainnetOperatorKeypair();
          const mainnetConn = getMainnetConnection();
          const processedPda = deriveMainnetProcessedPda(
            vaultProgramKey,
            returnTxId,
          );
          // 1. Check ProcessedPda first: if already executed on Mainnet, mark completed and return.
          try {
            const processedInfo = await mainnetConn.getAccountInfo(
              processedPda,
              "confirmed",
            );
            if (processedInfo?.owner?.equals(vaultProgramKey)) {
              transfer = updateBridgeTransfer(
                transfer.id,
                { status: "completed", error: null, updatedAt: cfg.now() },
                db,
              );
              invalidateStatusCache();
              return { status: "completed", transfer, alreadyProcessed: true };
            }
          } catch (err) {
            throw httpError(
              502,
              `Mainnet RPC unavailable: ${err?.message || "error"}`,
            );
          }

          let configInfo;
          try {
            configInfo = await mainnetConn.getAccountInfo(
              configPda,
              "confirmed",
            );
          } catch (err) {
            throw httpError(
              502,
              `Mainnet RPC unavailable: ${err?.message || "error"}`,
            );
          }
          if (
            !configInfo?.data ||
            !configInfo.owner?.equals(vaultProgramKey)
          ) {
            throw httpError(
              503,
              "Mainnet PQ VaultConfig account is not initialized",
            );
          }
          let vaultCfg;
          try {
            vaultCfg = decodeMainnetVaultConfig(Buffer.from(configInfo.data));
          } catch (err) {
            throw httpError(
              503,
              `invalid Mainnet PQ VaultConfig: ${err?.message || "error"}`,
            );
          }
          if (vaultCfg.mint !== params.mint.toBase58()) {
            throw httpError(503, "Mainnet PQ VaultConfig mint mismatch");
          }
          if (
            vaultCfg.rootA !== xmssAuth.rootHex ||
            vaultCfg.seedA !== xmssAuth.pkSeedHex
          ) {
            throw httpError(
              503,
              "Mainnet PQ VaultConfig rootA/seedA does not match authority XMSS keypair",
            );
          }
          if (
            cfg.mainnetXmssCosignerRootHex &&
            vaultCfg.rootB !== cfg.mainnetXmssCosignerRootHex
          ) {
            throw httpError(
              503,
              "Mainnet PQ VaultConfig rootB does not match configured co-signer root",
            );
          }
          if (splRaw > vaultCfg.maxUnlockRaw) {
            throw httpError(
              400,
              "unlock amount exceeds Mainnet PQ Vault maxUnlockRaw",
            );
          }
          const vaultAtaKey = toPublicKey(
            vaultCfg.vaultAta,
            "vaultCfg.vaultAta",
          );
          const vaultAuthPda = deriveMainnetVaultAuthorityPda(vaultProgramKey);
          const vaultInfo = await mainnetConn.getAccountInfo(
            vaultAtaKey,
            "confirmed",
          );
          const vaultData = vaultInfo?.data
            ? Buffer.from(vaultInfo.data)
            : null;
          if (
            !vaultInfo ||
            !vaultInfo.owner?.equals(TOKEN_PROGRAM_ID) ||
            !vaultData ||
            vaultData.length < 72 ||
            !new PublicKey(vaultData.subarray(0, 32)).equals(params.mint) ||
            !new PublicKey(vaultData.subarray(32, 64)).equals(vaultAuthPda) ||
            vaultData.readBigUInt64LE(64) < splRaw
          ) {
            throw httpError(
              503,
              "Mainnet PQ Vault ATA is invalid or underfunded",
            );
          }

          const digest = computeUnlockDigest({
            programId: vaultProgramKey,
            configPda,
            epoch: vaultCfg.epoch,
            returnTxId,
            mint: params.mint,
            recipientOwner: mainnetRecipientKey,
            recipientAta,
            amountRaw: splRaw,
          });
          const digestHex = digest.toString("hex");
          const { leafA, sigA } = getOrSignAuthorityXmss({
            rootHex: xmssAuth.rootHex,
            returnTxSig: sig,
            digest,
            digestHex,
            usedBitmapA: vaultCfg.usedBitmapA,
            db,
            xmssAuth,
          });

          // Never send leafB: co-signer picks and persists its own next unused leafB < MAX_UNLOCK_LEAVES.
          const payload = await postCosigner("/cosign/mainnet-unlock-pq", {
            edgenetReturnTxSig: sig,
            mainnetRecipient: recipientText,
            recipientAta: recipientAta.toBase58(),
            amountLamports: lamports.toString(),
            amountSplRaw: splRaw.toString(),
            mainnetMint: params.mint.toBase58(),
            epoch: vaultCfg.epoch.toString(),
            sigABase64: sigA.toString("base64"),
          });
          if (
            payload.ok !== true ||
            payload.scheme !== "xmss-sha256-h10" ||
            payload.digestHex !== digestHex
          ) {
            throw httpError(
              502,
              "co-signer returned invalid XMSS unlock payload",
            );
          }
          const sigB = Buffer.from(
            String(payload.sigBBase64 || ""),
            "base64",
          );
          if (sigB.length !== XMSS_SIG_BYTES) {
            throw httpError(
              502,
              "co-signer returned invalid XMSS signature length",
            );
          }
          const checkB = verifyXmssSignature(
            sigB,
            digest,
            Buffer.from(vaultCfg.rootB, "hex"),
            Buffer.from(vaultCfg.seedB, "hex"),
          );
          if (!checkB.ok || checkB.leafIdx >= MAX_UNLOCK_LEAVES) {
            throw httpError(
              502,
              "co-signer returned an invalid XMSS signature",
            );
          }

          async function sendAndConfirmMainnetTx(ixs, label) {
            const latest = await mainnetConn.getLatestBlockhash("confirmed");
            if (!latest?.blockhash) {
              throw httpError(502, "Mainnet RPC returned no blockhash");
            }
            const tx = new Transaction({
              feePayer: operator.publicKey,
              recentBlockhash: latest.blockhash,
            });
            for (const ix of ixs) tx.add(ix);
            tx.sign(operator);
            const rawTx = tx.serialize({
              requireAllSignatures: true,
              verifySignatures: true,
            });
            const expectedSig = base58Encode(
              Buffer.from(tx.signatures[0].signature),
            );
            let returned;
            try {
              returned = await mainnetConn.sendRawTransaction(rawTx, {
                skipPreflight: false,
                maxRetries: 2,
              });
            } catch (err) {
              throw httpError(
                502,
                `Mainnet PQ ${label} submission failed: ${err?.message || "error"}`,
              );
            }
            if (returned !== expectedSig) {
              throw httpError(
                502,
                `Mainnet RPC returned signature ${returned}, expected ${expectedSig}`,
              );
            }
            await confirmSignature(
              mainnetConn,
              expectedSig,
              latest.lastValidBlockHeight,
              cfg.confirmTimeoutMs,
            );
            return expectedSig;
          }

          const proposalPda = deriveMainnetProposalPda(
            vaultProgramKey,
            operator.publicKey,
            returnTxId,
          );
          const expectedAmountBuf = Buffer.alloc(8);
          expectedAmountBuf.writeBigUInt64LE(splRaw, 0);
          const expectedPayload = Buffer.concat([
            mainnetRecipientKey.toBuffer(),
            recipientAta.toBuffer(),
            expectedAmountBuf,
          ]);

          // 2. Check existing Proposal PDA for resume or stale cleanup.
          const proposalInfo = await mainnetConn.getAccountInfo(
            proposalPda,
            "confirmed",
          );
          let sigAWritten = 0;
          let sigBWritten = 0;
          let needOpen = true;
          if (proposalInfo?.data && proposalInfo.owner?.equals(vaultProgramKey)) {
            let hdr = null;
            try {
              hdr = decodeMainnetProposalHeader(Buffer.from(proposalInfo.data));
            } catch {
              hdr = null;
            }
            if (
              hdr &&
              hdr.payer === operator.publicKey.toBase58() &&
              hdr.proposalIdHex === returnTxId.toString("hex") &&
              hdr.kind === KIND_UNLOCK &&
              hdr.payloadLen === expectedPayload.length &&
              hdr.payload.equals(expectedPayload)
            ) {
              needOpen = false;
              sigAWritten = hdr.sigAWritten;
              sigBWritten = hdr.sigBWritten;
            } else {
              await sendAndConfirmMainnetTx(
                [
                  buildCloseProposalInstruction({
                    programId: vaultProgramKey,
                    payer: operator.publicKey,
                    proposalId: returnTxId,
                  }),
                ],
                "CloseProposal(stale)",
              );
              needOpen = true;
            }
          }

          if (needOpen) {
            await sendAndConfirmMainnetTx(
              [
                createAssociatedTokenAccountIdempotentInstruction(
                  operator.publicKey,
                  recipientAta,
                  mainnetRecipientKey,
                  params.mint,
                ),
                buildOpenUnlockProposalInstruction({
                  programId: vaultProgramKey,
                  payer: operator.publicKey,
                  returnTxId,
                  recipientOwner: mainnetRecipientKey,
                  recipientAta,
                  amountRaw: splRaw,
                }),
              ],
              "OpenUnlockProposal",
            );
          }

          // 3. Resume uploading Signer A (slot 0) and Signer B (slot 1) XMSS signatures.
          if (sigAWritten < XMSS_SIG_BYTES) {
            const slot0Ixs = buildWriteSigInstructions({
              programId: vaultProgramKey,
              payer: operator.publicKey,
              proposalPda,
              signerSlot: 0,
              sigBytes: sigA,
              startOffset: sigAWritten,
            });
            for (let i = 0; i < slot0Ixs.length; i += 1) {
              await sendAndConfirmMainnetTx(
                [slot0Ixs[i]],
                `WriteSig(0, chunk ${i})`,
              );
            }
          }
          if (sigBWritten < XMSS_SIG_BYTES) {
            const slot1Ixs = buildWriteSigInstructions({
              programId: vaultProgramKey,
              payer: operator.publicKey,
              proposalPda,
              signerSlot: 1,
              sigBytes: sigB,
              startOffset: sigBWritten,
            });
            for (let i = 0; i < slot1Ixs.length; i += 1) {
              await sendAndConfirmMainnetTx(
                [slot1Ixs[i]],
                `WriteSig(1, chunk ${i})`,
              );
            }
          }

          // 4. ExecuteUnlock with 600k CU budget (measured ~258k CU on Mainnet BPF).
          const execLatest = await mainnetConn.getLatestBlockhash("confirmed");
          if (!execLatest?.blockhash) {
            throw httpError(502, "Mainnet RPC returned no blockhash");
          }
          const execTx = new Transaction({
            feePayer: operator.publicKey,
            recentBlockhash: execLatest.blockhash,
          });
          execTx.add(
            ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
            buildExecuteUnlockInstruction({
              programId: vaultProgramKey,
              payer: operator.publicKey,
              mint: params.mint,
              vaultAta: vaultAtaKey,
              recipientAta,
              returnTxId,
            }),
          );
          execTx.sign(operator);
          const execRawTx = execTx.serialize({
            requireAllSignatures: true,
            verifySignatures: true,
          });
          const txSig = base58Encode(
            Buffer.from(execTx.signatures[0].signature),
          );
          let returned;
          try {
            returned = await mainnetConn.sendRawTransaction(execRawTx, {
              skipPreflight: false,
              maxRetries: 2,
            });
          } catch (err) {
            const msg = String(err?.message || "error");
            const isTimeout = /timeout|timed out|abort|ECONNRESET|ETIMEDOUT|network/i.test(msg);
            if (!isTimeout) {
              try {
                const pCheck = await mainnetConn.getAccountInfo(
                  processedPda,
                  "confirmed",
                );
                if (!pCheck?.owner?.equals(vaultProgramKey)) {
                  await sendAndConfirmMainnetTx(
                    [
                      buildCloseProposalInstruction({
                        programId: vaultProgramKey,
                        payer: operator.publicKey,
                        proposalId: returnTxId,
                      }),
                    ],
                    "CloseProposal(cleanup)",
                  );
                }
              } catch {
                /* best-effort rent reclaim; never delete spent leaves */
              }
            }
            throw httpError(
              502,
              `Mainnet PQ ExecuteUnlock submission failed: ${msg}`,
            );
          }
          if (returned !== txSig) {
            throw httpError(
              502,
              `Mainnet RPC returned signature ${returned}, expected ${txSig}`,
            );
          }
          transfer = updateBridgeTransfer(
            transfer.id,
            {
              mainnetUnlockTxSig: txSig,
              status: "submitted",
              updatedAt: cfg.now(),
            },
            db,
          );
          try {
            await confirmSignature(
              mainnetConn,
              txSig,
              execLatest.lastValidBlockHeight,
              cfg.confirmTimeoutMs,
            );
          } catch (err) {
            updateBridgeTransfer(
              transfer.id,
              {
                status: "submitted",
                error: err?.message || "confirmation pending",
                updatedAt: cfg.now(),
              },
              db,
            );
            throw err;
          }
          transfer = updateBridgeTransfer(
            transfer.id,
            { status: "completed", error: null, updatedAt: cfg.now() },
            db,
          );
          invalidateStatusCache();
          return {
            status: "completed",
            transfer,
            pqUnlock: {
              scheme: "xmss-sha256-h10",
              vaultProgramId: vaultProgramKey.toBase58(),
              epoch: vaultCfg.epoch.toString(),
              leafA,
              leafB: checkB.leafIdx,
              digestHex,
            },
          };
        });
      }

      if (cfg.simulateMainnet) {
        const payload = await postCosigner("/cosign/mainnet-unlock", {
          returnTxSig: sig,
          mainnetRecipient: recipientText,
          amountLamports: lamports.toString(),
          mainnetMint: mainnetMintText,
        });
        if (payload.ok !== true) {
          throw httpError(502, "co-signer did not approve the Mainnet unlock");
        }
        const simSig = `sim_unlock_${sha256Hex(
          `${sig}|${recipientText}|${splRaw}|${mainnetMintText}`,
        ).slice(0, 64)}`;
        transfer = updateBridgeTransfer(
          transfer.id,
          {
            mainnetUnlockTxSig: simSig,
            status: "completed",
            error: null,
            updatedAt: cfg.now(),
          },
          db,
        );
        invalidateStatusCache();
        return { status: "completed", transfer };
      }

      return await withUnlockMutex(async () => {
      const operator = loadKeypairFile(cfg.mainnetKeyPath, {
        createIfMissing: false,
      });
      if (!operator) {
        throw httpError(503, `Mainnet operator keypair not found at ${cfg.mainnetKeyPath}`);
      }
      const cosignerPubkey = await getCosignerPubkey();
      if (operator.publicKey.equals(cosignerPubkey)) {
        throw httpError(503, "co-signer must be a different key than the operator");
      }
      if (!cfg.mainnetMultisig) {
        throw httpError(503, "MAINNET_BRIDGE_MULTISIG is required for live Mainnet unlocks");
      }
      const multisigKey = toPublicKey(cfg.mainnetMultisig, "MAINNET_BRIDGE_MULTISIG");
      const mainnetConn = getMainnetConnection();
      let multisigInfo;
      try {
        multisigInfo = await mainnetConn.getAccountInfo(multisigKey, "confirmed");
      } catch (err) {
        throw httpError(502, `Mainnet RPC unavailable: ${err?.message || "error"}`);
      }
      if (
        !multisigInfo?.data ||
        !multisigInfo.owner?.equals(TOKEN_PROGRAM_ID) ||
        multisigInfo.data.length < 3 + 2 * 32 ||
        multisigInfo.data[2] !== 1 ||
        multisigInfo.data[0] !== 2 ||
        multisigInfo.data[1] !== 2
      ) {
        throw httpError(503, "MAINNET_BRIDGE_MULTISIG is not a valid 2-of-2 SPL multisig");
      }
      const members = [
        new PublicKey(multisigInfo.data.subarray(3, 35)),
        new PublicKey(multisigInfo.data.subarray(35, 67)),
      ];
      if (
        !members.some((key) => key.equals(operator.publicKey)) ||
        !members.some((key) => key.equals(cosignerPubkey))
      ) {
        throw httpError(503, "operator/co-signer are not the 2-of-2 multisig members");
      }
      let mintInfo;
      try {
        mintInfo = await getMint(mainnetConn, params.mint, "confirmed");
      } catch (err) {
        throw httpError(502, `Mainnet mint read failed: ${err?.message || "error"}`);
      }
      if (!mintInfo.isInitialized || mintInfo.decimals !== MAINNET_DECIMALS) {
        throw httpError(503, "mainnet $PQSOL mint must be an initialized 6-decimal SPL mint");
      }
      const vaultInfo = await mainnetConn.getAccountInfo(params.vaultAta, "confirmed");
      const vaultData = vaultInfo?.data ? Buffer.from(vaultInfo.data) : null;
      if (
        !vaultInfo ||
        !vaultInfo.owner?.equals(TOKEN_PROGRAM_ID) ||
        !vaultData ||
        vaultData.length < 72 ||
        !new PublicKey(vaultData.subarray(0, 32)).equals(params.mint) ||
        !new PublicKey(vaultData.subarray(32, 64)).equals(multisigKey) ||
        vaultData.readBigUInt64LE(64) < splRaw
      ) {
        throw httpError(503, "mainnet bridge vault account is invalid or underfunded");
      }
      const latest = await mainnetConn.getLatestBlockhash("confirmed");
      if (!latest?.blockhash) throw httpError(502, "Mainnet RPC returned no blockhash");
      const { tx: unlockTx } = buildMainnetUnlockTransaction({
        operator,
        cosigner: cosignerPubkey,
        multisig: multisigKey,
        mainnetMint: params.mint,
        vaultAta: params.vaultAta,
        mainnetRecipient: recipientText,
        amountSplRaw: splRaw,
        decimals: MAINNET_DECIMALS,
        blockhash: latest.blockhash,
      });
      unlockTx.partialSign(operator);
      const unsignedBase64 = unlockTx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64");
      const payload = await postCosigner("/cosign/mainnet-unlock", {
        txBase64: unsignedBase64,
        returnTxSig: sig,
        mainnetRecipient: recipientText,
        amountLamports: lamports.toString(),
        mainnetMint: mainnetMintText,
      });
      const { rawTx, txSig } = decodeSignedTx(payload.signedTxBase64, unlockTx);
      let returned;
      try {
        returned = await mainnetConn.sendRawTransaction(rawTx, {
          skipPreflight: false,
          maxRetries: 0,
        });
      } catch (err) {
        throw httpError(502, `Mainnet unlock submission failed: ${err?.message || "error"}`);
      }
      if (returned !== txSig) {
        throw httpError(502, `Mainnet RPC returned signature ${returned}, expected ${txSig}`);
      }
      transfer = updateBridgeTransfer(
        transfer.id,
        {
          mainnetUnlockTxSig: txSig,
          status: "submitted",
          updatedAt: cfg.now(),
        },
        db,
      );
      try {
        await confirmSignature(
          mainnetConn,
          txSig,
          latest.lastValidBlockHeight,
          cfg.confirmTimeoutMs,
        );
      } catch (err) {
        updateBridgeTransfer(
          transfer.id,
          { status: "submitted", error: err?.message || "confirmation pending", updatedAt: cfg.now() },
          db,
        );
        throw err;
      }
      transfer = updateBridgeTransfer(
        transfer.id,
        { status: "completed", error: null, updatedAt: cfg.now() },
        db,
      );
      invalidateStatusCache();
      return { status: "completed", transfer };
      });
    } catch (err) {
      updateBridgeTransfer(
        transfer.id,
        {
          status: transfer.mainnetUnlockTxSig ? "submitted" : "failed",
          error: err?.message || "return failed",
          updatedAt: cfg.now(),
        },
        db,
      );
      throw err;
    }
    } finally {
      returnInFlight.delete(sig);
    }
  }

  async function computeBridgeStatus() {
    const simulate = cfg.simulateMainnet;
    let params = null;
    try {
      params = resolveMainnetParams(cfg);
    } catch {
      params = null;
    }
    let programKey = null;
    if (cfg.bridgeProgramId) {
      try {
        programKey = toPublicKey(cfg.bridgeProgramId, "bridgeProgramId");
      } catch {
        programKey = null;
      }
    }
    let config = null;
    let vaultLamports = null;
    if (programKey) {
      try {
        const conn = getEdgenetConnection();
        const info = await conn.getAccountInfo(
          deriveBridgeConfigPda(programKey),
          "confirmed",
        );
        if (info?.data) {
          const data = Buffer.isBuffer(info.data)
            ? info.data
            : Buffer.from(info.data);
          if (data.length >= BRIDGE_CONFIG_SIZE) config = decodeBridgeConfig(data);
        }
        if (config) {
          const balance = await conn.getBalance(
            deriveBridgeVaultPda(programKey),
            "confirmed",
          );
          if (Number.isFinite(balance)) vaultLamports = BigInt(Math.trunc(balance));
        }
      } catch {
        /* offline */
      }
    }
    let availableMainnetEdge = null;
    if (!simulate && params) {
      try {
        const balance = await getMainnetConnection().getTokenAccountBalance(
          params.vaultAta,
          "confirmed",
        );
        if (balance?.value?.amount) {
          availableMainnetEdge = Number(BigInt(balance.value.amount)) / 1e6;
        }
      } catch {
        availableMainnetEdge = null;
      }
    }
    const paused = config ? config.paused !== 0 : false;
    let mainnetMultisigText = null;
    if (cfg.mainnetMultisig) {
      try {
        mainnetMultisigText = new PublicKey(cfg.mainnetMultisig).toBase58();
      } catch {
        mainnetMultisigText = null;
      }
    }
    let pqVaultKey = null;
    if (cfg.mainnetPqVaultProgramId) {
      try {
        pqVaultKey = new PublicKey(cfg.mainnetPqVaultProgramId);
      } catch {
        pqVaultKey = null;
      }
    }
    const mainnetXmssAuthorityRoot =
      cachedMainnetXmssAuthority?.rootHex ||
      xmssRootFromKeyFile(cfg.mainnetXmssAuthorityPath) ||
      (pqVaultKey && MAINNET_XMSS_AUTHORITY_ROOT
        ? MAINNET_XMSS_AUTHORITY_ROOT.toLowerCase()
        : null);
    const mainnetXmssCosignerRoot = cfg.mainnetXmssCosignerRootHex || null;
    return {
      state: config ? (paused ? "paused" : "active") : "offline",
      mode: simulate ? "simulated" : "live",
      rate: "1:1",
      mainnetSigningScheme: pqVaultKey ? "xmss-sha256-h10" : "ed25519",
      mainnetPqVaultProgramId: pqVaultKey ? pqVaultKey.toBase58() : null,
      mainnetPqVaultConfigPda: pqVaultKey
        ? deriveMainnetVaultConfigPda(pqVaultKey).toBase58()
        : null,
      mainnetPqVaultAuthorityPda: pqVaultKey
        ? deriveMainnetVaultAuthorityPda(pqVaultKey).toBase58()
        : null,
      mainnetXmssAuthorityRoot,
      mainnetXmssCosignerRoot,
      mainnetMint: params ? params.mint.toBase58() : null,
      mainnetVault: params ? params.vaultAta.toBase58() : null,
      mainnetMultisig: mainnetMultisigText,
      mainnetDecimals: MAINNET_DECIMALS,
      nativeDecimals: NATIVE_DECIMALS,
      bridgeProgramId: programKey ? programKey.toBase58() : null,
      bridgeVaultPda: programKey ? deriveBridgeVaultPda(programKey).toBase58() : null,
      availableNativeEdge:
        vaultLamports === null ? null : Number(vaultLamports) / 1e9,
      availableMainnetEdge,
      maxReleaseEdge: config ? Number(config.maxReleaseLamports) / 1e9 : 0,
      maxReturnEdge: config ? Number(config.maxReturnLamports) / 1e9 : 0,
      totalReleasedEdge: config ? Number(config.totalReleased) / 1e9 : 0,
      totalReturnedEdge: config ? Number(config.totalReturned) / 1e9 : 0,
      depositsEnabled: !paused && (simulate || Boolean(config && params)),
      returnsEnabled: !paused && (simulate ? Boolean(programKey) : Boolean(config && params)),
    };
  }

  async function bridgeStatus({ force = false } = {}) {
    const now = cfg.now();
    if (!force && statusCache.value && now < statusCache.expiresAt) {
      return statusCache.value;
    }
    if (!force && statusInFlight) {
      return statusInFlight;
    }
    const run = computeBridgeStatus()
      .then((result) => {
        statusCache = {
          value: result,
          expiresAt: cfg.now() + cfg.statusCacheTtlMs,
        };
        return result;
      })
      .finally(() => {
        if (statusInFlight === run) statusInFlight = null;
      });
    if (!force) statusInFlight = run;
    return run;
  }

  function history({ address = null, limit = 50 } = {}) {
    const rows = listBridgeTransfers({
      address: address || null,
      limit,
      db: getDbHandle(),
    });
    return rows.map((row) => ({
      ...row,
      amountEdge: Number(row.amountLamports) / 1e9,
      amountMainnetEdge: Number(row.amountSplRaw) / 1e6,
    }));
  }

  return {
    prepareDeposit,
    redeemDeposit,
    returnToMainnet,
    bridgeStatus,
    history,
    resolveMainnetParams: () => resolveMainnetParams(cfg),
  };
}

/* ---------------- transparency JSON ---------------- */

export function bridgeProgramsInfo() {
  const simulate = SIMULATE_MAINNET;
  const bridgeProgramText = resolveBridgeProgramId() || null;
  const ammProgramText = resolveAmmProgramId() || null;
  const namesProgramText = resolveNamesProgramId() || null;
  let bridgeKey = null;
  let ammKey = null;
  let namesKey = null;
  try {
    if (bridgeProgramText) bridgeKey = new PublicKey(bridgeProgramText);
  } catch {
    bridgeKey = null;
  }
  try {
    if (ammProgramText) ammKey = new PublicKey(ammProgramText);
  } catch {
    ammKey = null;
  }
  try {
    if (namesProgramText) namesKey = new PublicKey(namesProgramText);
  } catch {
    namesKey = null;
  }
  const deploy = readDeployFile();
  const mainnetPqVaultProgramText =
    MAINNET_PQ_VAULT_PROGRAM_ID ||
    (process.env.MAINNET_PQ_VAULT_PROGRAM_ID || "").trim() ||
    String(
      deploy?.mainnetPqVaultProgramId ||
        deploy?.edgeMainnetVault?.programId ||
        "",
    ).trim() ||
    null;
  let pqVaultKey = null;
  try {
    if (mainnetPqVaultProgramText) {
      pqVaultKey = new PublicKey(mainnetPqVaultProgramText);
    }
  } catch {
    pqVaultKey = null;
  }
  const mainnetSigningScheme = pqVaultKey ? "xmss-sha256-h10" : "ed25519";
  const mainnetPqVaultProgramId = pqVaultKey ? pqVaultKey.toBase58() : null;
  const mainnetPqVaultConfigPda = pqVaultKey
    ? deriveMainnetVaultConfigPda(pqVaultKey).toBase58()
    : null;
  const mainnetPqVaultAuthorityPda = pqVaultKey
    ? deriveMainnetVaultAuthorityPda(pqVaultKey).toBase58()
    : null;
  const mainnetXmssAuthorityRoot =
    (
      MAINNET_XMSS_AUTHORITY_ROOT ||
      (process.env.MAINNET_XMSS_AUTHORITY_ROOT || "").trim() ||
      xmssRootFromKeyFile(MAINNET_XMSS_AUTHORITY_PATH) ||
      String(deploy?.mainnetXmssAuthorityRoot || "").trim()
    ).toLowerCase() || null;
  const mainnetXmssCosignerRoot =
    (
      MAINNET_XMSS_COSIGNER_ROOT ||
      (process.env.MAINNET_XMSS_COSIGNER_ROOT || "").trim() ||
      String(deploy?.mainnetXmssCosignerRoot || "").trim()
    ).toLowerCase() || null;

  let params = null;
  try {
    params = resolveMainnetParams({
      simulateMainnet: simulate,
      mainnetMint: EDGE_MAINNET_MINT,
      mainnetMultisig: MAINNET_BRIDGE_MULTISIG,
      mainnetVault: MAINNET_BRIDGE_VAULT,
      mainnetPqVaultProgramId: mainnetPqVaultProgramId || "",
    });
  } catch {
    params = null;
  }
  const authorityPubkey =
    resolveAuthorityPubkey() ||
    publicKeyFromKeyFile(AUTHORITY_KEY_PATH)?.toBase58() ||
    null;
  const cosignerPubkey = resolveConfiguredCosignerPubkey() || null;
  const hasL1Pq = Boolean(
    AUTHORITY_PQ_KEY_PATH ||
      EDGENET_AUTHORITY_PQ_PUBKEY ||
      process.env.EDGENET_AUTHORITY_PQ_PUBKEY ||
      deploy?.l1Authority ||
      deploy?.authorityPq,
  );
  const l1SigningScheme = hasL1Pq ? "ml-dsa-44" : "ed25519";
  const l1AuthorityPubkey =
    (hasL1Pq
      ? pqAddressFromKeyFile(AUTHORITY_PQ_KEY_PATH) || resolveL1AuthorityPubkey()
      : authorityPubkey) || null;
  const l1CosignerPubkey =
    (hasL1Pq ? resolveL1CosignerPubkey() : cosignerPubkey) || null;
  const edgenet = {
    genesisHash: resolveGenesisHash() || null,
    bridgeProgramId: bridgeKey ? bridgeKey.toBase58() : bridgeProgramText,
    ammProgramId: ammKey ? ammKey.toBase58() : ammProgramText,
    namesProgramId: namesKey ? namesKey.toBase58() : namesProgramText,
    namesConfigPda: namesKey ? deriveNamesConfigPda(namesKey).toBase58() : null,
    bridgeConfigPda: bridgeKey ? deriveBridgeConfigPda(bridgeKey).toBase58() : null,
    bridgeVaultPda: bridgeKey ? deriveBridgeVaultPda(bridgeKey).toBase58() : null,
    bridgeVaultSeed: "edge-bridge-vault",
    marketConfigPda: ammKey ? deriveMarketConfigPda(ammKey).toBase58() : null,
    burnSinkPda: ammKey ? deriveBurnSinkPda(ammKey).toBase58() : null,
    treasuryPda: ammKey ? deriveTreasuryPda(ammKey).toBase58() : null,
    nativeDecimals: NATIVE_DECIMALS,
    genesisBridgeReserveLamports: GENESIS_RESERVE_LAMPORTS.toString(),
    genesisBridgeReserveEdge: "1000000000",
  };
  const mainnet = {
    cluster: "mainnet-beta",
    signingScheme: mainnetSigningScheme,
    pqVaultProgramId: mainnetPqVaultProgramId,
    pqVaultConfigPda: mainnetPqVaultConfigPda,
    pqVaultAuthorityPda: mainnetPqVaultAuthorityPda,
    xmssAuthorityRoot: mainnetXmssAuthorityRoot,
    xmssCosignerRoot: mainnetXmssCosignerRoot,
    mint: params ? params.mint.toBase58() : null,
    decimals: MAINNET_DECIMALS,
    multisig: MAINNET_BRIDGE_MULTISIG || null,
    vault: params ? params.vaultAta.toBase58() : MAINNET_BRIDGE_VAULT || null,
    vaultOwner: params ? params.owner.toBase58() : null,
    totalSupplyRaw: TOTAL_SUPPLY_SPL_RAW.toString(),
    totalSupplyEdge: "1000000000",
  };
  return {
    network: "PQSOL",
    publicDomain: PUBLIC_BASE_URL || null,
    publicRpc: PUBLIC_RPC_URL || (PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL.replace(/\/+$/, "")}/rpc` : "/rpc"),
    mode: simulate ? "simulated" : "live",
    mainnetMint: mainnet.mint,
    mainnetVault: mainnet.vault,
    mainnetMultisig: mainnet.multisig,
    mainnetSigningScheme,
    mainnetPqVaultProgramId,
    mainnetPqVaultConfigPda,
    mainnetPqVaultAuthorityPda,
    mainnetXmssAuthorityRoot,
    mainnetXmssCosignerRoot,
    bridgeProgramId: edgenet.bridgeProgramId,
    ammProgramId: edgenet.ammProgramId,
    namesProgramId: edgenet.namesProgramId,
    namesConfigPda: edgenet.namesConfigPda,
    bridgeConfigPda: edgenet.bridgeConfigPda,
    bridgeVaultPda: edgenet.bridgeVaultPda,
    l1SigningScheme,
    l1AuthorityPubkey,
    l1CosignerPubkey,
    mainnetAuthorityPubkey: authorityPubkey,
    mainnetCosignerPubkey: cosignerPubkey,
    mainnet,
    edgenet,
    quorum: {
      custodyModel: "2-of-2",
      requiredSignatures: 2,
      totalSigners: 2,
      l1SigningScheme,
      l1Authority: l1AuthorityPubkey,
      l1Cosigner: l1CosignerPubkey,
      mainnetSigningScheme,
      mainnetPqVaultProgramId,
      mainnetXmssAuthorityRoot,
      mainnetXmssCosignerRoot,
      operator: authorityPubkey,
      cosigner: cosignerPubkey,
      mainnetMultisig: mainnet.multisig,
    },
    bridge: {
      rate: "1:1",
      conversion: "lamports = spl_raw * 1000",
      minBridgeLamports: MIN_BRIDGE_LAMPORTS.toString(),
      minBridgeEdge: formatEdge(MIN_BRIDGE_LAMPORTS),
      mainnetDecimals: MAINNET_DECIMALS,
      nativeDecimals: NATIVE_DECIMALS,
    },
  };
}
