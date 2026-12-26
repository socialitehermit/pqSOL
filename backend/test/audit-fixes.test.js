import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  Keypair,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "edgenet-audit-fixes-"));
process.env.DATA_DIR = TMP;
process.env.DB_PATH = path.join(TMP, "audit-fixes.db");
process.env.COSIGNER_DB_PATH = path.join(TMP, "cosigner-audit.db");
process.env.SIMULATE_MAINNET = "true";
process.env.COSIGNER_SHARED_SECRET = "audit-test-secret";

const {
  CONFIG_DISC,
  CONFIG_SIZE,
  KIND_UNLOCK,
  MAX_UNLOCK_LEAVES,
  PROPOSAL_DISC,
  PROPOSAL_SIZE,
  XMSS_SIG_BYTES,
  computeUnlockDigest,
  deriveMainnetProcessedPda,
  deriveMainnetProposalPda,
  deriveMainnetVaultAuthorityPda,
  deriveMainnetVaultConfigPda,
  deriveXmssKeypair,
  findNextUnusedLeaf,
  saveXmssKeypairFile,
  signXmss,
  verifyXmssSignature,
} = await import("../src/mainnet-xmss.js");
const {
  AMM_IX,
  AMM_UPDATE_CONFIG_DATA_SIZE,
  buildReturnToMainnetInstruction,
  decodeAmmInstructionData,
  deriveProcessedDepositPda,
  depositIdForSignature,
} = await import("../src/programs.js");
const { createBridgeService } = await import("../src/bridge.js");
const { createCosignerApp } = await import("../src/cosigner-server.js");
const { openSignatureJournal, opKeyFor } = await import("../src/signature-journal.js");
const {
  closeDb,
  findAuthorityXmssSigByDigest,
  findBridgeTransferByReturnSig,
  getAuthorityUsedXmssLeaves,
  insertBridgeTransfer,
  openDatabase,
} = await import("../src/db.js");
const {
  base58Encode,
  isValidEdgenetTxSig,
  normalizeEdgenetTxSig,
  sha256,
} = await import("../src/util.js");

after(() => {
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const BRIDGE_PROGRAM = new PublicKey(sha256("audit-bridge-program"));
const VAULT_PROGRAM = new PublicKey(sha256("audit-vault-program"));
const MINT = new PublicKey(sha256("audit-mainnet-mint"));
const COSIGNER_ED = Keypair.generate();
const OPERATOR_ED = Keypair.generate();
const USER = Keypair.generate().publicKey;
const MAINNET_RECIPIENT = Keypair.generate().publicKey;
const BLOCKHASH = base58Encode(new Uint8Array(32).fill(0x42));
const BLOCKHASH_OLD = base58Encode(new Uint8Array(32).fill(0x41));

let xmssAuth;
let xmssCosigner;

before(() => {
  xmssAuth = deriveXmssKeypair({
    masterSeed: Buffer.alloc(32, 0x51),
    pkSeed: Buffer.alloc(32, 0x62),
  });
  xmssCosigner = deriveXmssKeypair({
    masterSeed: Buffer.alloc(32, 0x73),
    pkSeed: Buffer.alloc(32, 0x84),
  });
});

function startApp(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function makeReturnTx(returnUser, amountLamports, mainnetRecipient) {
  const tx = new Transaction({
    feePayer: returnUser,
    recentBlockhash: BLOCKHASH,
  });
  tx.add(
    buildReturnToMainnetInstruction({
      programId: BRIDGE_PROGRAM,
      user: returnUser,
      amountLamports,
      mainnetRecipient,
    }),
  );
  const message = tx.compileMessage();
  const splRaw = amountLamports / 1000n;
  return {
    slot: 200,
    blockTime: 1_700_000_000,
    meta: {
      err: null,
      logMessages: [
        `Program ${BRIDGE_PROGRAM.toBase58()} invoke [1]`,
        `Program log: EDGE_RETURN:${returnUser.toBase58()}:${mainnetRecipient.toBase58()}:${amountLamports}:${splRaw}`,
        "Program consumed 1200 of 200000 compute units",
      ],
    },
    transaction: { message, signatures: [] },
  };
}

function encodeTestVaultConfig({
  mint,
  vaultAta,
  rootA,
  seedA,
  rootB,
  seedB,
  usedBitmapA = new Array(16).fill(0n),
  usedBitmapB = new Array(16).fill(0n),
  epoch = 0n,
  maxUnlockRaw = 1_000_000_000_000n,
}) {
  const buf = Buffer.alloc(CONFIG_SIZE);
  CONFIG_DISC.copy(buf, 0);
  mint.toBuffer().copy(buf, 8);
  vaultAta.toBuffer().copy(buf, 40);
  Buffer.from(rootA).copy(buf, 72);
  Buffer.from(seedA).copy(buf, 104);
  Buffer.from(rootB).copy(buf, 136);
  Buffer.from(seedB).copy(buf, 168);
  for (let i = 0; i < 16; i += 1) {
    buf.writeBigUInt64LE(usedBitmapA[i] ?? 0n, 200 + i * 8);
    buf.writeBigUInt64LE(usedBitmapB[i] ?? 0n, 328 + i * 8);
  }
  buf.writeBigUInt64LE(epoch, 456);
  buf.writeBigUInt64LE(maxUnlockRaw, 464);
  buf[488] = 6;
  buf[489] = 255;
  buf[490] = 254;
  return buf;
}

function encodeSplTokenAccount({ mint, owner, amountRaw }) {
  const buf = Buffer.alloc(165);
  mint.toBuffer().copy(buf, 0);
  owner.toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(amountRaw, 64);
  buf[108] = 1;
  return buf;
}

function encodeProposalAccount({
  payer,
  proposalId,
  kind,
  payload,
  sigAWritten = 0,
  sigBWritten = 0,
}) {
  const buf = Buffer.alloc(PROPOSAL_SIZE);
  PROPOSAL_DISC.copy(buf, 0);
  payer.toBuffer().copy(buf, 8);
  Buffer.from(proposalId).copy(buf, 40);
  buf[72] = kind;
  buf.writeUInt32LE(payload.length, 73);
  Buffer.from(payload).copy(buf, 77);
  buf.writeUInt16LE(sigAWritten, 205);
  buf.writeUInt16LE(sigBWritten, 207);
  return buf;
}

test("B-04: normalizeEdgenetTxSig canonicalizes V2 hex case, rejects non-64-byte base58, and blocks uppercase replay", async (t) => {
  const lower = sha256("case-perm-v2-return").toString("hex");
  const upper = lower.toUpperCase();
  const mixed = lower
    .split("")
    .map((ch, idx) => (idx % 2 === 0 ? ch.toUpperCase() : ch))
    .join("");

  assert.equal(normalizeEdgenetTxSig(lower), lower);
  assert.equal(normalizeEdgenetTxSig(`  ${upper}  `), lower);
  assert.equal(normalizeEdgenetTxSig(mixed), lower);
  assert.equal(isValidEdgenetTxSig(upper), true);

  // Valid 64-byte base58 Ed25519 signature passes
  const validB58 = base58Encode(Buffer.alloc(64, 0xab));
  assert.equal(normalizeEdgenetTxSig(validB58), validB58);

  // Non-64-byte base58 strings rejected
  assert.equal(normalizeEdgenetTxSig("1".repeat(88)), null);
  assert.equal(normalizeEdgenetTxSig(base58Encode(Buffer.alloc(63, 0xab))), null);
  assert.equal(normalizeEdgenetTxSig(base58Encode(Buffer.alloc(65, 0xab))), null);
  assert.equal(isValidEdgenetTxSig("1".repeat(88)), false);

  // opKeyFor produces identical key regardless of hex case
  assert.equal(opKeyFor("mainnet-unlock", lower), opKeyFor("mainnet-unlock", upper));
  assert.equal(opKeyFor("mainnet-unlock", lower), opKeyFor("mainnet-unlock", mixed));

  // End-to-end replay check: lower submitted first, UPPER rejected as 409 on same DB row
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const amount = 5_000_000_000n;
  const mockEdgenetConn = {
    async getTransaction(sig) {
      if (sig === lower) return makeReturnTx(USER, amount, MAINNET_RECIPIENT);
      return null;
    },
  };
  const cosignerInstance = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssCosignerKeypair: xmssCosigner,
    edgenetConnection: mockEdgenetConn,
  });
  const server = await startApp(cosignerInstance.app);
  t.after(async () => {
    await server.close();
    cosignerInstance.close();
  });

  const bridge = createBridgeService({
    simulateMainnet: true,
    db,
    edgenetConnection: mockEdgenetConn,
    cosignerUrl: server.url,
    cosignerSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssAuthorityKeypair: xmssAuth,
    mainnetXmssCosignerRootHex: xmssCosigner.rootHex,
    confirmTimeoutMs: 1000,
    rpcTimeoutMs: 1000,
  });

  const first = await bridge.returnToMainnet({ returnTxSig: mixed });
  assert.equal(first.status, "completed");
  assert.equal(first.transfer.edgenetReturnTxSig, lower);
  assert.ok(findBridgeTransferByReturnSig(lower, db));

  await assert.rejects(
    () => bridge.returnToMainnet({ returnTxSig: upper }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () => bridge.returnToMainnet({ returnTxSig: lower }),
    (err) => err.status === 409,
  );

  // Co-signer also canonicalizes UPPERCASE to the exact same opKey and digest (idempotent replay, no new leafB!)
  const cosignerRetry = await fetch(`${server.url}/cosign/mainnet-unlock-pq`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "audit-test-secret",
    },
    body: JSON.stringify({
      edgenetReturnTxSig: upper,
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      amountLamports: amount.toString(),
      mainnetMint: MINT.toBase58(),
      epoch: "0",
    }),
  });
  assert.equal(cosignerRetry.status, 200);
  const retryJson = await cosignerRetry.json();
  assert.equal(retryJson.digestHex, first.pqUnlock.digestHex);
  assert.equal(retryJson.leafB, first.pqUnlock.leafB);
  assert.equal(retryJson.opKey, `m_unlock:${lower}`);
});

test("B-01 + B-02 + B-10 + B-13: authority persists xmss_used_leaves, reuses sigA on retry, never sends leafB, resumes WriteSig, and verifies sigA", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  // Verify synchronous = FULL pragma on DB
  const syncRow = db.prepare("PRAGMA synchronous").get();
  assert.equal(syncRow.synchronous, 2); // FULL = 2

  const returnSig1 = sha256("auth-persist-tx-1").toString("hex");
  const returnSig2 = sha256("auth-persist-tx-2").toString("hex");
  const amount = 5_000_000_000n;
  const splRaw = 5_000_000n;
  const returnTxId1 = sha256(Buffer.from(returnSig1, "utf8"));
  const configPda = deriveMainnetVaultConfigPda(VAULT_PROGRAM);
  const vaultAuthPda = deriveMainnetVaultAuthorityPda(VAULT_PROGRAM);
  const vaultAta = getAssociatedTokenAddressSync(MINT, vaultAuthPda, true);
  const recipientAta = getAssociatedTokenAddressSync(MINT, MAINNET_RECIPIENT, true);
  const proposalPda1 = deriveMainnetProposalPda(
    VAULT_PROGRAM,
    OPERATOR_ED.publicKey,
    returnTxId1,
  );

  const mockEdgenetConn = {
    async getTransaction(sig) {
      if (sig === returnSig1 || sig === returnSig2) {
        return makeReturnTx(USER, amount, MAINNET_RECIPIENT);
      }
      return null;
    },
  };

  const cosignerBodies = [];
  let failNextCosign = true;
  const cosignerInstance = createCosignerApp({
    simulateMainnet: false,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssCosignerKeypair: xmssCosigner,
    mainnetXmssAuthorityRootHex: xmssAuth.rootHex,
    edgenetConnection: mockEdgenetConn,
    mainnetConnection: null,
  });
  const server = await startApp(cosignerInstance.app);
  t.after(async () => {
    await server.close();
    cosignerInstance.close();
  });

  // Live Mainnet mock: simulate partial proposal already on-chain with sigAWritten=850
  const expectedAmountBuf = Buffer.alloc(8);
  expectedAmountBuf.writeBigUInt64LE(splRaw, 0);
  const payload1 = Buffer.concat([
    MAINNET_RECIPIENT.toBuffer(),
    recipientAta.toBuffer(),
    expectedAmountBuf,
  ]);
  let existingProposal = encodeProposalAccount({
    payer: OPERATOR_ED.publicKey,
    proposalId: returnTxId1,
    kind: KIND_UNLOCK,
    payload: payload1,
    sigAWritten: 850,
    sigBWritten: 0,
  });
  const mockVaultCfg = encodeTestVaultConfig({
    mint: MINT,
    vaultAta,
    rootA: xmssAuth.root,
    seedA: xmssAuth.pkSeed,
    rootB: xmssCosigner.root,
    seedB: xmssCosigner.pkSeed,
    epoch: 1n,
  });
  const mockVaultAtaData = encodeSplTokenAccount({
    mint: MINT,
    owner: vaultAuthPda,
    amountRaw: 500_000_000n,
  });
  const sentMainnetTxs = [];
  const mockMainnetConn = {
    async getAccountInfo(pk) {
      if (pk.equals(configPda)) return { data: mockVaultCfg, owner: VAULT_PROGRAM };
      if (pk.equals(vaultAta)) return { data: mockVaultAtaData, owner: TOKEN_PROGRAM_ID };
      if (pk.equals(proposalPda1)) return existingProposal ? { data: existingProposal, owner: VAULT_PROGRAM } : null;
      return null;
    },
    async getLatestBlockhash() {
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 9000 };
    },
    async sendRawTransaction(rawTx) {
      const tx = Transaction.from(rawTx);
      sentMainnetTxs.push(tx);
      return base58Encode(Buffer.from(tx.signatures[0].signature));
    },
    async getSignatureStatuses() {
      return { value: [{ confirmationStatus: "confirmed", confirmations: 1, err: null, slot: 300 }] };
    },
    async getBlockHeight() {
      return 100;
    },
  };
  // Wire mockMainnetConn into cosigner by creating a fresh cosigner with it
  const liveCosigner = createCosignerApp({
    simulateMainnet: false,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssCosignerKeypair: xmssCosigner,
    mainnetXmssAuthorityRootHex: xmssAuth.rootHex,
    edgenetConnection: mockEdgenetConn,
    mainnetConnection: mockMainnetConn,
  });
  const liveServer = await startApp(liveCosigner.app);
  t.after(async () => {
    await liveServer.close();
    liveCosigner.close();
  });

  const bridge = createBridgeService({
    simulateMainnet: false,
    db,
    edgenetConnection: mockEdgenetConn,
    mainnetConnection: mockMainnetConn,
    cosignerClient: async (pathname, body) => {
      cosignerBodies.push({ pathname, body });
      assert.equal("leafB" in body, false, "bridge must NEVER send leafB");
      assert.ok(body.sigABase64, "bridge must send sigABase64");
      assert.equal(body.recipientAta, recipientAta.toBase58());
      if (failNextCosign) {
        failNextCosign = false;
        const err = new Error("transient cosigner outage");
        err.status = 503;
        throw err;
      }
      const res = await fetch(`${liveServer.url}${pathname}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cosigner-secret": "audit-test-secret",
        },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) {
        const err = new Error(json.error || "cosigner error");
        err.status = res.status;
        throw err;
      }
      return json;
    },
    mainnetOperatorKeypair: OPERATOR_ED,
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssAuthorityKeypair: xmssAuth,
    mainnetXmssCosignerRootHex: xmssCosigner.rootHex,
    confirmTimeoutMs: 1000,
    rpcTimeoutMs: 1000,
  });

  // Attempt 1 fails AFTER authority persisted leafA=0 to xmss_used_leaves
  await assert.rejects(
    () => bridge.returnToMainnet({ returnTxSig: returnSig1 }),
    /transient cosigner outage/,
  );
  assert.deepEqual([...getAuthorityUsedXmssLeaves(xmssAuth.rootHex, db)], [0]);
  const expectedDigest1 = computeUnlockDigest({
    programId: VAULT_PROGRAM,
    configPda,
    epoch: 1n,
    returnTxId: returnTxId1,
    mint: MINT,
    recipientOwner: MAINNET_RECIPIENT,
    recipientAta,
    amountRaw: splRaw,
  }).toString("hex");
  const saved1 = findAuthorityXmssSigByDigest(
    xmssAuth.rootHex,
    returnSig1,
    expectedDigest1,
    db,
  );
  assert.ok(saved1);
  assert.equal(saved1.leafIdx, 0);

  // Retry succeeds, REUSES exact saved sigA (leafA=0), skips OpenUnlockProposal & WriteSig(0,0), resumes from offset 850!
  const ret1 = await bridge.returnToMainnet({ returnTxSig: returnSig1 });
  assert.equal(ret1.status, "completed");
  assert.equal(ret1.pqUnlock.leafA, 0);
  assert.equal(cosignerBodies[0].body.sigABase64, cosignerBodies[1].body.sigABase64);
  // Expect 2 (WriteSig slot 0 from 850: off=850, 1700) + 3 (WriteSig slot 1 from 0) + 1 (ExecuteUnlock) = 6 txs!
  assert.equal(sentMainnetTxs.length, 6);
  assert.equal(sentMainnetTxs[0].instructions[0].data.readUInt16LE(2), 850);
  assert.equal(sentMainnetTxs[1].instructions[0].data.readUInt16LE(2), 1700);

  // Second return MUST advance to leafA=1 and leafB=1 (never reuses leafA=0 on a different digest!)
  existingProposal = null;
  const ret2 = await bridge.returnToMainnet({ returnTxSig: returnSig2 });
  assert.equal(ret2.status, "completed");
  assert.equal(ret2.pqUnlock.leafA, 1);
  assert.equal(ret2.pqUnlock.leafB, 1);
  assert.deepEqual([...getAuthorityUsedXmssLeaves(xmssAuth.rootHex, db)].sort(), [0, 1]);

  // Direct live co-signer request with BAD sigA must fail with 400 and NOT consume leafB=2
  const badReturnSig = sha256("auth-bad-siga-tx").toString("hex");
  const badReturnId = sha256(Buffer.from(badReturnSig, "utf8"));
  const badDigest = computeUnlockDigest({
    programId: VAULT_PROGRAM,
    configPda,
    epoch: 1n,
    returnTxId: badReturnId,
    mint: MINT,
    recipientOwner: MAINNET_RECIPIENT,
    recipientAta,
    amountRaw: splRaw,
  });
  const forgedSigA = signXmss(xmssAuth, 2, badDigest);
  forgedSigA[4 + 10] ^= 0xff;
  mockEdgenetConn.getTransaction = async (sig) =>
    sig === badReturnSig ? makeReturnTx(USER, amount, MAINNET_RECIPIENT) : null;

  const badRes = await fetch(`${liveServer.url}/cosign/mainnet-unlock-pq`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "audit-test-secret",
    },
    body: JSON.stringify({
      edgenetReturnTxSig: badReturnSig,
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      recipientAta: recipientAta.toBase58(),
      amountLamports: amount.toString(),
      mainnetMint: MINT.toBase58(),
      epoch: "1",
      sigABase64: forgedSigA.toString("base64"),
    }),
  });
  assert.equal(badRes.status, 400);
  const usedRows = liveCosigner.journal.db
    .prepare("SELECT leafIdx FROM xmss_used_leaves WHERE rootHex = ? ORDER BY leafIdx ASC")
    .all(xmssCosigner.rootHex)
    .map((r) => Number(r.leafIdx));
  assert.deepEqual(usedRows, [0, 1]);
});

test("B-10: leaves 1016..1023 are reserved on both Authority and Co-signer (MAX_UNLOCK_LEAVES = 1016)", async (t) => {
  assert.equal(MAX_UNLOCK_LEAVES, 1016);

  // Bitmap with leaves 0..1015 all marked used (words 0..14 full, word 15 lower 56 bits set, upper 8 bits clear)
  const fullUnlockBitmap = new Array(16).fill(0xffffffffffffffffn);
  fullUnlockBitmap[15] = (1n << 56n) - 1n; // bits 0..55 => leaves 960..1015 used; 1016..1023 free
  assert.equal(findNextUnusedLeaf(fullUnlockBitmap), -1);
  assert.equal(findNextUnusedLeaf(fullUnlockBitmap, { minLeaf: 1016, maxLeaves: 1024 }), 1016);

  const cosignerInstance = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssCosignerKeypair: xmssCosigner,
  });
  const server = await startApp(cosignerInstance.app);
  t.after(async () => {
    await server.close();
    cosignerInstance.close();
  });

  // Co-signer rejects explicit leafB = 1016 (reserved for root rotation)
  const res = await fetch(`${server.url}/cosign/mainnet-unlock-pq`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "audit-test-secret",
    },
    body: JSON.stringify({
      edgenetReturnTxSig: sha256("reserved-leaf-1016").toString("hex"),
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      amountLamports: "1000000000",
      mainnetMint: MINT.toBase58(),
      epoch: "0",
      leafB: 1016,
    }),
  });
  assert.equal(res.status, 400);

  // Authority refuses when all 0..1015 leaves are exhausted in SQLite
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const insertLeaf = db.prepare(
    `INSERT INTO xmss_used_leaves (root_hex, leaf_idx, return_tx_sig, digest_hex, sig_base64, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < MAX_UNLOCK_LEAVES; i += 1) {
    insertLeaf.run(xmssAuth.rootHex, i, `sig_${i}`, `dig_${i}`, "AA==", Date.now());
  }
  const exhaustSig = sha256("auth-exhausted-tx").toString("hex");
  const bridge = createBridgeService({
    simulateMainnet: true,
    db,
    edgenetConnection: {
      async getTransaction(sig) {
        return sig === exhaustSig ? makeReturnTx(USER, 1_000_000_000n, MAINNET_RECIPIENT) : null;
      },
    },
    cosignerUrl: server.url,
    cosignerSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssAuthorityKeypair: xmssAuth,
    mainnetXmssCosignerRootHex: xmssCosigner.rootHex,
  });
  await assert.rejects(
    () => bridge.returnToMainnet({ returnTxSig: exhaustSig }),
    (err) => err.status === 503 && /exhausted/i.test(err.message),
  );
});

test("B-03: co-signer xmss_used_leaves blocks leaf reuse across epochs and migrates legacy 3-col PK", async (t) => {
  // Seed a legacy DB with old 3-column PK (rootHex, epoch, leafIdx)
  const legacyDbPath = path.join(TMP, "legacy-cosigner.db");
  const legacyDb = new DatabaseSync(legacyDbPath);
  legacyDb.exec(`
    CREATE TABLE xmss_used_leaves (
      rootHex TEXT NOT NULL,
      epoch TEXT NOT NULL,
      leafIdx INTEGER NOT NULL,
      opKey TEXT NOT NULL,
      digestHex TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (rootHex, epoch, leafIdx)
    );
    INSERT INTO xmss_used_leaves (rootHex, epoch, leafIdx, opKey, digestHex, createdAt)
    VALUES ('${xmssCosigner.rootHex}', '0', 0, 'm_unlock:old', 'deadbeef', 100);
  `);
  legacyDb.close();

  const journal = openSignatureJournal({ dbPath: legacyDbPath });
  const cosignerInstance = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    journal,
    sharedSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssCosignerKeypair: xmssCosigner,
  });
  const server = await startApp(cosignerInstance.app);
  t.after(async () => {
    await server.close();
    cosignerInstance.close();
  });

  // Verify table migrated to 2-column PK (rootHex, leafIdx) preserving row
  const pkCols = journal.db
    .prepare("PRAGMA table_info(xmss_used_leaves)")
    .all()
    .filter((c) => c.pk > 0)
    .map((c) => c.name);
  assert.deepEqual(pkCols, ["rootHex", "leafIdx"]);

  // Attempting to reuse leafIdx=0 in epoch=1 for the same rootHex MUST fail with 409!
  const res = await fetch(`${server.url}/cosign/mainnet-unlock-pq`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "audit-test-secret",
    },
    body: JSON.stringify({
      edgenetReturnTxSig: sha256("cross-epoch-leaf-reuse").toString("hex"),
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      amountLamports: "1000000000",
      mainnetMint: MINT.toBase58(),
      epoch: "1",
      leafB: 0,
    }),
  });
  assert.equal(res.status, 409);

  // Also verify simulate + disk-loaded key rejects missing COSIGNER_SHARED_SECRET with 503
  const diskKeyPath = path.join(TMP, "cosigner-disk-xmss.json");
  saveXmssKeypairFile(diskKeyPath, xmssCosigner);
  const diskCosigner = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssCosignerPath: diskKeyPath,
  });
  const diskServer = await startApp(diskCosigner.app);
  t.after(async () => {
    await diskServer.close();
    diskCosigner.close();
  });
  const noSecretRes = await fetch(`${diskServer.url}/cosign/mainnet-unlock-pq`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      edgenetReturnTxSig: sha256("disk-no-secret").toString("hex"),
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      amountLamports: "1000000000",
      mainnetMint: MINT.toBase58(),
    }),
  });
  assert.equal(noSecretRes.status, 503);
});

test("B-05: readSigningContext records lastValidBlockHeight via isBlockhashValid & bridge reconciles submitted transfers", async (t) => {
  // 1. Test readSigningContext when latest.blockhash !== recentBlockhash (1 slot elapsed)
  const lockSig = base58Encode(Buffer.alloc(64, 0x33));
  const cosignerKey = Keypair.generate();
  const authKey = Keypair.generate();
  const edTx = new Transaction({ feePayer: authKey.publicKey, recentBlockhash: BLOCKHASH_OLD });
  const { buildReleaseToEdgenetInstruction } = await import("../src/programs.js");
  edTx.add(
    buildReleaseToEdgenetInstruction({
      programId: BRIDGE_PROGRAM,
      authority: authKey.publicKey,
      cosigner: cosignerKey.publicKey,
      recipient: USER,
      depositId: depositIdForSignature(lockSig),
      amountLamports: 1_000_000_000n,
    }),
  );
  edTx.partialSign(authKey);
  const mockEdgenetConn = {
    async getSlot() {
      return 100;
    },
    async getBlockHeight() {
      return 90;
    },
    async getLatestBlockhash() {
      // Different blockhash from BLOCKHASH_OLD!
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 555 };
    },
    async isBlockhashValid(bh) {
      return { value: bh === BLOCKHASH_OLD };
    },
  };
  const cosignerInstance = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: cosignerKey,
    cosignerPqKeyPath: "",
    authorityPubkey: authKey.publicKey.toBase58(),
    cosignerDbPath: ":memory:",
    sharedSecret: "audit-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    edgenetConnection: mockEdgenetConn,
  });
  const server = await startApp(cosignerInstance.app);
  t.after(async () => {
    await server.close();
    cosignerInstance.close();
  });
  const releaseRes = await fetch(`${server.url}/cosign/edgenet-release`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "audit-test-secret",
    },
    body: JSON.stringify({
      txBase64: edTx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      mainnetLockTxSig: lockSig,
      edgenetRecipient: USER.toBase58(),
      amountLamports: "1000000000",
      mainnetMint: MINT.toBase58(),
    }),
  });
  assert.equal(releaseRes.status, 200);
  const row = cosignerInstance.journal.getSignedOp(opKeyFor("edgenet-release", lockSig));
  assert.equal(row.lastValidBlockHeight, 555);

  // 2. Test bridge.js reconciling a "submitted" deposit when ProcessedDepositPda exists on-chain
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const depLockSig = base58Encode(Buffer.alloc(64, 0x77));
  const processedPda = deriveProcessedDepositPda(
    BRIDGE_PROGRAM,
    depositIdForSignature(depLockSig),
  );
  insertBridgeTransfer(
    {
      direction: "deposit",
      mainnetMint: MINT.toBase58(),
      amountSplRaw: "1000000",
      amountLamports: "1000000000",
      edgenetRecipient: USER.toBase58(),
      mainnetLockTxSig: depLockSig,
      edgenetReleaseTxSig: base58Encode(Buffer.alloc(64, 0x88)),
      status: "submitted",
    },
    db,
  );
  const bridge = createBridgeService({
    simulateMainnet: true,
    db,
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    edgenetConnection: {
      async getAccountInfo(pk) {
        if (pk.equals(processedPda)) {
          return { owner: BRIDGE_PROGRAM, data: Buffer.alloc(56) };
        }
        return null;
      },
    },
  });
  const reconciled = await bridge.redeemDeposit({
    lockTxSig: depLockSig,
    edgenetRecipient: USER.toBase58(),
    amountEdge: "1",
  });
  assert.equal(reconciled.status, "completed");
  assert.equal(reconciled.transfer.status, "completed");
  assert.equal(reconciled.idempotent, true);
});

test("B-06: fail-closed PQ config rejects mismatched MAINNET_BRIDGE_MULTISIG and missing authority key", async () => {
  const wrongMultisig = Keypair.generate().publicKey.toBase58();
  const bridgeBadMs = createBridgeService({
    simulateMainnet: false,
    mainnetMint: MINT,
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetMultisig: wrongMultisig,
  });
  assert.throws(
    () => bridgeBadMs.resolveMainnetParams(),
    (err) => err.status === 503 && /does not match/.test(err.message),
  );

  const returnSig = sha256("fail-closed-no-xmss-auth").toString("hex");
  const bridgeNoXmss = createBridgeService({
    simulateMainnet: true,
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssAuthorityPath: "",
    edgenetConnection: {
      async getTransaction(sig) {
        return sig === returnSig ? makeReturnTx(USER, 1_000_000_000n, MAINNET_RECIPIENT) : null;
      },
    },
  });
  await assert.rejects(
    () => bridgeNoXmss.returnToMainnet({ returnTxSig: returnSig }),
    (err) => err.status === 503 && /MAINNET_XMSS_AUTHORITY_PATH/.test(err.message),
  );
});

test("B-11: decodeAmmInstructionData decodes UPDATE_MARKET_CONFIG (tag 5) matching edge-amm", () => {
  const buf = Buffer.alloc(AMM_UPDATE_CONFIG_DATA_SIZE);
  buf[0] = AMM_IX.UPDATE_MARKET_CONFIG;
  buf.writeBigUInt64LE(2_000_000_000n, 1);
  buf.writeUInt16LE(150, 9);
  buf.writeUInt16LE(7500, 11);
  buf.writeBigUInt64LE(600_000_000_000_000n, 13);
  buf.writeBigUInt64LE(200_000_000_000_000n, 21);
  buf[29] = 1;

  const decoded = decodeAmmInstructionData(buf);
  assert.deepEqual(decoded, {
    tag: 5,
    tagName: "UpdateMarketConfig",
    launchFeeLamports: 2_000_000_000n,
    tradeFeeBps: 150,
    burnShareBps: 7500,
    graduationEdgeLamports: 600_000_000_000_000n,
    virtualEdgeLamports: 200_000_000_000_000n,
    paused: 1,
  });

  // Wrong length rejected
  assert.throws(() => decodeAmmInstructionData(buf.subarray(0, 29)), /30 bytes/);
  // Invalid paused value rejected
  const badPaused = Buffer.from(buf);
  badPaused[29] = 2;
  assert.throws(() => decodeAmmInstructionData(badPaused), /paused/);
});
