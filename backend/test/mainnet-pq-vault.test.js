import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "edgenet-mainnet-pq-vault-"));
process.env.DATA_DIR = TMP;
process.env.DB_PATH = path.join(TMP, "mainnet-pq-vault.db");
process.env.COSIGNER_DB_PATH = path.join(TMP, "cosigner-pq-vault.db");
process.env.SIMULATE_MAINNET = "true";
process.env.COSIGNER_SHARED_SECRET = "xmss-vault-test-secret";

const {
  CONFIG_DISC,
  CONFIG_SIZE,
  KIND_ROTATE_ROOTS,
  KIND_UNLOCK,
  MAX_LEAVES,
  TAG_CLOSE_PROPOSAL,
  TAG_EXECUTE_ROTATE_ROOTS,
  TAG_EXECUTE_UNLOCK,
  TAG_INIT_VAULT,
  TAG_OPEN_PROPOSAL,
  TAG_WRITE_SIG,
  XMSS_SIG_BYTES,
  buildCloseProposalInstruction,
  buildExecuteRotateRootsInstruction,
  buildExecuteUnlockInstruction,
  buildInitMainnetVaultInstruction,
  buildOpenRotateProposalInstruction,
  buildOpenUnlockProposalInstruction,
  buildWriteSigInstructions,
  computeRotateDigest,
  computeUnlockDigest,
  decodeMainnetVaultConfig,
  deriveMainnetProcessedPda,
  deriveMainnetProposalPda,
  deriveMainnetVaultAuthorityPda,
  deriveMainnetVaultConfigPda,
  deriveXmssKeypair,
  findNextUnusedLeaf,
  loadXmssKeypairFile,
  saveXmssKeypairFile,
  signXmss,
  verifyXmssSignature,
} = await import("../src/mainnet-xmss.js");
const { buildReturnToMainnetInstruction } = await import("../src/programs.js");
const { createBridgeService } = await import("../src/bridge.js");
const { createCosignerApp } = await import("../src/cosigner-server.js");
const { closeDb, openDatabase } = await import("../src/db.js");
const { base58Encode, sha256 } = await import("../src/util.js");

after(() => {
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const BRIDGE_PROGRAM = new PublicKey(sha256("xmss-test-bridge-program"));
const VAULT_PROGRAM = new PublicKey(sha256("xmss-test-vault-program"));
const MINT = new PublicKey(sha256("xmss-test-mainnet-mint"));
const COSIGNER_ED = Keypair.generate();
const OPERATOR_ED = Keypair.generate();
const USER = Keypair.generate().publicKey;
const MAINNET_RECIPIENT = Keypair.generate().publicKey;
const BLOCKHASH = base58Encode(new Uint8Array(32).fill(0x3b));

let xmssAuth;
let xmssCosigner;

before(() => {
  // Derive 2 deterministic Height-10 XMSS keypairs once and reuse across all tests (~2.5s total).
  xmssAuth = deriveXmssKeypair({
    masterSeed: Buffer.alloc(32, 0x11),
    pkSeed: Buffer.alloc(32, 0x22),
  });
  xmssCosigner = deriveXmssKeypair({
    masterSeed: Buffer.alloc(32, 0x33),
    pkSeed: Buffer.alloc(32, 0x44),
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
    slot: 100,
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
  totalUnlockedRaw = 0n,
  unlockCount = 0n,
  mintDecimals = 6,
  configBump = 255,
  vaultAuthBump = 254,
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
  buf.writeBigUInt64LE(totalUnlockedRaw, 472);
  buf.writeBigUInt64LE(unlockCount, 480);
  buf[488] = mintDecimals;
  buf[489] = configBump;
  buf[490] = vaultAuthBump;
  return buf;
}

function encodeSplTokenAccount({ mint, owner, amountRaw }) {
  const buf = Buffer.alloc(165);
  mint.toBuffer().copy(buf, 0);
  owner.toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(amountRaw, 64);
  buf[108] = 1; // state = Initialized
  return buf;
}

test("mainnet-xmss: signXmss/verifyXmssSignature accept valid signatures and reject tampering", () => {
  assert.equal(xmssAuth.scheme, "xmss-sha256-h10");
  assert.equal(xmssAuth.root.length, 32);
  assert.equal(xmssAuth.pkSeed.length, 32);
  assert.equal(xmssAuth.levels.length, 11);
  assert.equal(xmssAuth.levels[0].length, MAX_LEAVES);

  const digest = sha256("xmss-unit-test-digest");
  const sig = signXmss(xmssAuth, 42, digest);
  assert.equal(sig.length, XMSS_SIG_BYTES);
  assert.equal(sig.length, 2468);

  const ok = verifyXmssSignature(sig, digest, xmssAuth.root, xmssAuth.pkSeed);
  assert.deepEqual(ok, { ok: true, leafIdx: 42 });

  // Tamper 1 bit inside WOTS+ chain element
  const flipped = Buffer.from(sig);
  flipped[4 + 100] ^= 0x01;
  assert.equal(
    verifyXmssSignature(flipped, digest, xmssAuth.root, xmssAuth.pkSeed).ok,
    false,
  );

  // Tamper 1 bit inside Merkle auth path
  const flippedAuth = Buffer.from(sig);
  flippedAuth[XMSS_SIG_BYTES - 5] ^= 0x80;
  assert.equal(
    verifyXmssSignature(flippedAuth, digest, xmssAuth.root, xmssAuth.pkSeed).ok,
    false,
  );

  // Wrong digest, wrong root, wrong seed, wrong length
  assert.equal(
    verifyXmssSignature(sig, sha256("other-digest"), xmssAuth.root, xmssAuth.pkSeed).ok,
    false,
  );
  assert.equal(
    verifyXmssSignature(sig, digest, xmssCosigner.root, xmssAuth.pkSeed).ok,
    false,
  );
  assert.equal(
    verifyXmssSignature(sig, digest, xmssAuth.root, xmssCosigner.pkSeed).ok,
    false,
  );
  assert.equal(
    verifyXmssSignature(sig.subarray(0, XMSS_SIG_BYTES - 1), digest, xmssAuth.root, xmssAuth.pkSeed).ok,
    false,
  );
  assert.throws(() => signXmss(xmssAuth, -1, digest), /leafIdx/);
  assert.throws(() => signXmss(xmssAuth, MAX_LEAVES, digest), /leafIdx/);

  // Save/load roundtrip + root mismatch detection
  const kpFile = path.join(TMP, "test-xmss.json");
  saveXmssKeypairFile(kpFile, xmssAuth);
  const loaded = loadXmssKeypairFile(kpFile);
  assert.equal(loaded.rootHex, xmssAuth.rootHex);
  assert.equal(loaded.pkSeedHex, xmssAuth.pkSeedHex);

  const badFile = path.join(TMP, "bad-xmss.json");
  const raw = JSON.parse(fs.readFileSync(kpFile, "utf8"));
  raw.rootHex = xmssCosigner.rootHex;
  fs.writeFileSync(badFile, JSON.stringify(raw));
  assert.throws(() => loadXmssKeypairFile(badFile), /root mismatch/);
});

test("mainnet-xmss: digests, findNextUnusedLeaf, instruction builders, and VaultConfig decoder", () => {
  const configPda = deriveMainnetVaultConfigPda(VAULT_PROGRAM);
  const vaultAuthPda = deriveMainnetVaultAuthorityPda(VAULT_PROGRAM);
  const vaultAta = getAssociatedTokenAddressSync(MINT, vaultAuthPda, true);
  const recipientAta = getAssociatedTokenAddressSync(MINT, MAINNET_RECIPIENT, true);
  const returnTxId = sha256("return-tx-id-1");

  const d1 = computeUnlockDigest({
    programId: VAULT_PROGRAM,
    configPda,
    epoch: 0n,
    returnTxId,
    mint: MINT,
    recipientOwner: MAINNET_RECIPIENT,
    recipientAta,
    amountRaw: 5_000_000n,
  });
  const d2 = computeUnlockDigest({
    programId: VAULT_PROGRAM,
    configPda,
    epoch: 1n,
    returnTxId,
    mint: MINT,
    recipientOwner: MAINNET_RECIPIENT,
    recipientAta,
    amountRaw: 5_000_000n,
  });
  assert.equal(d1.length, 32);
  assert.notEqual(d1.toString("hex"), d2.toString("hex"));

  const r1 = computeRotateDigest({
    programId: VAULT_PROGRAM,
    configPda,
    epoch: 0n,
    proposalId: returnTxId,
    newRootA: xmssAuth.root,
    newSeedA: xmssAuth.pkSeed,
    newRootB: xmssCosigner.root,
    newSeedB: xmssCosigner.pkSeed,
  });
  assert.equal(r1.length, 32);
  assert.notEqual(r1.toString("hex"), d1.toString("hex"));

  // findNextUnusedLeaf
  const emptyBm = new Array(16).fill(0n);
  assert.equal(findNextUnusedLeaf(emptyBm), 0);
  const partialBm = new Array(16).fill(0n);
  partialBm[0] = 0b1011n; // 0, 1, 3 used -> 2 free
  assert.equal(findNextUnusedLeaf(partialBm), 2);
  const fullBm = new Array(16).fill(0xffffffffffffffffn);
  assert.equal(findNextUnusedLeaf(fullBm), -1);

  // Instruction builders
  const initIx = buildInitMainnetVaultInstruction({
    programId: VAULT_PROGRAM,
    payer: OPERATOR_ED.publicKey,
    mint: MINT,
    vaultAta,
    rootA: xmssAuth.root,
    seedA: xmssAuth.pkSeed,
    rootB: xmssCosigner.root,
    seedB: xmssCosigner.pkSeed,
    maxUnlockRaw: 1_000_000_000_000n,
    mintDecimals: 6,
  });
  assert.equal(initIx.data[0], TAG_INIT_VAULT);
  assert.equal(initIx.data.length, 1 + 32 * 4 + 8 + 1);
  assert.equal(initIx.keys.length, 7);

  const openUnlockIx = buildOpenUnlockProposalInstruction({
    programId: VAULT_PROGRAM,
    payer: OPERATOR_ED.publicKey,
    returnTxId,
    recipientOwner: MAINNET_RECIPIENT,
    recipientAta,
    amountRaw: 5_000_000n,
  });
  assert.equal(openUnlockIx.data[0], TAG_OPEN_PROPOSAL);
  assert.equal(openUnlockIx.data[33], KIND_UNLOCK);
  assert.equal(openUnlockIx.data[34], 72);

  const openRotateIx = buildOpenRotateProposalInstruction({
    programId: VAULT_PROGRAM,
    payer: OPERATOR_ED.publicKey,
    proposalId: returnTxId,
    newRootA: xmssAuth.root,
    newSeedA: xmssAuth.pkSeed,
    newRootB: xmssCosigner.root,
    newSeedB: xmssCosigner.pkSeed,
  });
  assert.equal(openRotateIx.data[0], TAG_OPEN_PROPOSAL);
  assert.equal(openRotateIx.data[33], KIND_ROTATE_ROOTS);
  assert.equal(openRotateIx.data[34], 128);

  const sig = signXmss(xmssAuth, 0, d1);
  const proposalPda = deriveMainnetProposalPda(
    VAULT_PROGRAM,
    OPERATOR_ED.publicKey,
    returnTxId,
  );
  const writeIxs = buildWriteSigInstructions({
    programId: VAULT_PROGRAM,
    payer: OPERATOR_ED.publicKey,
    proposalPda,
    signerSlot: 0,
    sigBytes: sig,
  });
  assert.equal(writeIxs.length, 3);
  assert.equal(writeIxs[0].data[0], TAG_WRITE_SIG);
  assert.equal(writeIxs[0].data[1], 0);
  assert.equal(writeIxs[0].data.readUInt16LE(2), 0);
  assert.equal(writeIxs[1].data.readUInt16LE(2), 850);
  assert.equal(writeIxs[2].data.readUInt16LE(2), 1700);
  const totalUploaded = writeIxs.reduce((n, ix) => n + (ix.data.length - 4), 0);
  assert.equal(totalUploaded, XMSS_SIG_BYTES);

  const execUnlockIx = buildExecuteUnlockInstruction({
    programId: VAULT_PROGRAM,
    payer: OPERATOR_ED.publicKey,
    mint: MINT,
    vaultAta,
    recipientAta,
    returnTxId,
  });
  assert.deepEqual(execUnlockIx.data, Buffer.from([TAG_EXECUTE_UNLOCK]));
  assert.equal(execUnlockIx.keys.length, 10);
  assert.ok(
    execUnlockIx.keys[7].pubkey.equals(
      deriveMainnetProcessedPda(VAULT_PROGRAM, returnTxId),
    ),
  );

  const execRotIx = buildExecuteRotateRootsInstruction({
    programId: VAULT_PROGRAM,
    payer: OPERATOR_ED.publicKey,
    proposalId: returnTxId,
  });
  assert.deepEqual(execRotIx.data, Buffer.from([TAG_EXECUTE_ROTATE_ROOTS]));

  const closeIx = buildCloseProposalInstruction({
    programId: VAULT_PROGRAM,
    payer: OPERATOR_ED.publicKey,
    proposalId: returnTxId,
  });
  assert.deepEqual(closeIx.data, Buffer.from([TAG_CLOSE_PROPOSAL]));

  // VaultConfig decode roundtrip
  const rawCfg = encodeTestVaultConfig({
    mint: MINT,
    vaultAta,
    rootA: xmssAuth.root,
    seedA: xmssAuth.pkSeed,
    rootB: xmssCosigner.root,
    seedB: xmssCosigner.pkSeed,
    usedBitmapA: partialBm,
    epoch: 2n,
    maxUnlockRaw: 500_000_000n,
    totalUnlockedRaw: 12_000_000n,
    unlockCount: 3n,
  });
  const dec = decodeMainnetVaultConfig(rawCfg);
  assert.equal(dec.mint, MINT.toBase58());
  assert.equal(dec.vaultAta, vaultAta.toBase58());
  assert.equal(dec.rootA, xmssAuth.rootHex);
  assert.equal(dec.rootB, xmssCosigner.rootHex);
  assert.equal(dec.epoch, 2n);
  assert.equal(dec.maxUnlockRaw, 500_000_000n);
  assert.equal(dec.totalUnlockedRaw, 12_000_000n);
  assert.equal(dec.unlockCount, 3n);
  assert.equal(findNextUnusedLeaf(dec.usedBitmapA), 2);
});

test("loopback HTTP integration: 2-of-2 XMSS-SHA256 PDA Vault return flow, legacy rejection, idempotency, replay & validation", async (t) => {
  const returnSig1 = sha256("pq-return-tx-1").toString("hex");
  const returnSig2 = sha256("pq-return-tx-2").toString("hex");
  const amount1 = 15_000_000_000n; // 15 PQSOL
  const amount2 = 7_500_000_000n; // 7.5 PQSOL

  const returnTxs = new Map([
    [returnSig1, makeReturnTx(USER, amount1, MAINNET_RECIPIENT)],
    [returnSig2, makeReturnTx(USER, amount2, MAINNET_RECIPIENT)],
  ]);

  const mockEdgenetConn = {
    async getTransaction(sig) {
      return returnTxs.get(sig) ?? null;
    },
    async getAccountInfo() {
      return null;
    },
  };

  const cosignerInstance = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "xmss-vault-test-secret",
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

  // 1. /health reports xmss-sha256-h10 metadata
  const healthRes = await fetch(`${server.url}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.mainnetSigningScheme, "xmss-sha256-h10");
  assert.equal(health.mainnetPqVaultProgramId, VAULT_PROGRAM.toBase58());
  assert.equal(health.mainnetXmssCosignerRootHex, xmssCosigner.rootHex);

  // 2. Legacy /cosign/mainnet-unlock is REJECTED with HTTP 400 when PQ vault mode is active
  const legacyRes = await fetch(`${server.url}/cosign/mainnet-unlock`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "xmss-vault-test-secret",
    },
    body: JSON.stringify({
      returnTxSig: returnSig1,
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      amountLamports: amount1.toString(),
      mainnetMint: MINT.toBase58(),
    }),
  });
  assert.equal(legacyRes.status, 400);
  const legacyJson = await legacyRes.json();
  assert.match(legacyJson.error, /XMSS-SHA256 PDA Vault/);

  // 3. Bridge service in PQ Vault mode: resolveMainnetParams & bridgeStatus
  const bridge = createBridgeService({
    simulateMainnet: true,
    edgenetConnection: mockEdgenetConn,
    cosignerUrl: server.url,
    cosignerSecret: "xmss-vault-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssAuthorityKeypair: xmssAuth,
    mainnetXmssCosignerRootHex: xmssCosigner.rootHex,
    confirmTimeoutMs: 2000,
    rpcTimeoutMs: 2000,
  });

  const params = bridge.resolveMainnetParams();
  const expectedAuthPda = deriveMainnetVaultAuthorityPda(VAULT_PROGRAM);
  assert.ok(params.owner.equals(expectedAuthPda));
  assert.ok(
    params.vaultAta.equals(
      getAssociatedTokenAddressSync(MINT, expectedAuthPda, true),
    ),
  );

  const status = await bridge.bridgeStatus();
  assert.equal(status.mainnetSigningScheme, "xmss-sha256-h10");
  assert.equal(status.mainnetPqVaultProgramId, VAULT_PROGRAM.toBase58());
  assert.equal(
    status.mainnetPqVaultConfigPda,
    deriveMainnetVaultConfigPda(VAULT_PROGRAM).toBase58(),
  );
  assert.equal(status.mainnetPqVaultAuthorityPda, expectedAuthPda.toBase58());
  assert.equal(status.mainnetXmssAuthorityRoot, xmssAuth.rootHex);
  assert.equal(status.mainnetXmssCosignerRoot, xmssCosigner.rootHex);

  // 4. Full PQ return flow (bridge.returnToMainnet -> /cosign/mainnet-unlock-pq -> both XMSS sigs verified)
  const ret1 = await bridge.returnToMainnet({ returnTxSig: returnSig1 });
  assert.equal(ret1.status, "completed");
  assert.equal(ret1.transfer.direction, "return");
  assert.equal(ret1.transfer.amountLamports, amount1.toString());
  assert.equal(ret1.transfer.amountSplRaw, "15000000");
  assert.match(ret1.transfer.mainnetUnlockTxSig, /^sim_unlock_[0-9a-f]{64}$/);
  assert.equal(ret1.pqUnlock.scheme, "xmss-sha256-h10");
  assert.equal(ret1.pqUnlock.leafA, 0);
  assert.equal(ret1.pqUnlock.leafB, 0);

  // Bridge-level replay is rejected with HTTP 409
  await assert.rejects(
    () => bridge.returnToMainnet({ returnTxSig: returnSig1 }),
    (err) => err.status === 409,
  );

  // 5. Direct /cosign/mainnet-unlock-pq idempotent retry returns IDENTICAL leafB & sigB without consuming a new leaf
  const postPq = (body, secret = "xmss-vault-test-secret") =>
    fetch(`${server.url}/cosign/mainnet-unlock-pq`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(secret ? { "x-cosigner-secret": secret } : {}),
      },
      body: JSON.stringify(body),
    });

  const retryRes = await postPq({
    edgenetReturnTxSig: returnSig1,
    mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
    amountLamports: amount1.toString(),
    amountSplRaw: "15000000",
    mainnetMint: MINT.toBase58(),
    epoch: "0",
  });
  assert.equal(retryRes.status, 200);
  const retryJson = await retryRes.json();
  assert.equal(retryJson.ok, true);
  assert.equal(retryJson.leafB, 0);
  assert.equal(retryJson.digestHex, ret1.pqUnlock.digestHex);
  const sigBBuf = Buffer.from(retryJson.sigBBase64, "base64");
  assert.equal(sigBBuf.length, XMSS_SIG_BYTES);
  const verifyB = verifyXmssSignature(
    sigBBuf,
    Buffer.from(retryJson.digestHex, "hex"),
    xmssCosigner.root,
    xmssCosigner.pkSeed,
  );
  assert.deepEqual(verifyB, { ok: true, leafIdx: 0 });

  // 6. Replay with altered recipient/amount for same edgenetReturnTxSig rejected with HTTP 409
  const diffRecipientRes = await postPq({
    edgenetReturnTxSig: returnSig1,
    mainnetRecipient: Keypair.generate().publicKey.toBase58(),
    amountLamports: amount1.toString(),
    mainnetMint: MINT.toBase58(),
    epoch: "0",
  });
  assert.equal(diffRecipientRes.status, 409);

  // 7. Reusing leafB=0 on a brand new edgenetReturnTxSig is rejected with HTTP 409 (WOTS+ one-time protection)
  const reuseLeafRes = await postPq({
    edgenetReturnTxSig: returnSig2,
    mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
    amountLamports: amount2.toString(),
    mainnetMint: MINT.toBase58(),
    epoch: "0",
    leafB: 0,
  });
  assert.equal(reuseLeafRes.status, 409);

  // 8. Second return auto-advances leafA=1, leafB=1
  const ret2 = await bridge.returnToMainnet({ returnTxSig: returnSig2 });
  assert.equal(ret2.status, "completed");
  assert.equal(ret2.pqUnlock.leafA, 1);
  assert.equal(ret2.pqUnlock.leafB, 1);

  // 9. Auth & malformed input rejections
  const unauthRes = await postPq(
    {
      edgenetReturnTxSig: sha256("unauth-tx").toString("hex"),
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      amountLamports: "1000000000",
      mainnetMint: MINT.toBase58(),
    },
    "wrong-secret",
  );
  assert.equal(unauthRes.status, 401);

  const badSigRes = await postPq({
    edgenetReturnTxSig: "not-a-valid-sig!",
    mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
    amountLamports: "1000000000",
    mainnetMint: MINT.toBase58(),
  });
  assert.equal(badSigRes.status, 400);

  const badLeafRes = await postPq({
    edgenetReturnTxSig: sha256("bad-leaf-tx").toString("hex"),
    mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
    amountLamports: "1000000000",
    mainnetMint: MINT.toBase58(),
    leafB: 1024,
  });
  assert.equal(badLeafRes.status, 400);

  // 10. Unconfigured PQ vault cosigner returns HTTP 503 on /cosign/mainnet-unlock-pq
  const legacyCosigner = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "xmss-vault-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: "",
    mainnetXmssCosignerPath: "",
  });
  const legacyServer = await startApp(legacyCosigner.app);
  t.after(async () => {
    await legacyServer.close();
    legacyCosigner.close();
  });
  const unconfRes = await fetch(`${legacyServer.url}/cosign/mainnet-unlock-pq`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "xmss-vault-test-secret",
    },
    body: JSON.stringify({
      edgenetReturnTxSig: sha256("unconf-tx").toString("hex"),
      mainnetRecipient: MAINNET_RECIPIENT.toBase58(),
      amountLamports: "1000000000",
      mainnetMint: MINT.toBase58(),
    }),
  });
  assert.equal(unconfRes.status, 503);
});

test("live-mode PQ Vault return submits OpenUnlockProposal + 6x WriteSig + ExecuteUnlock (600k CU)", async (t) => {
  const returnSig = sha256("live-pq-return-tx-1").toString("hex");
  const amountLamports = 10_000_000_000n; // 10 PQSOL = 10_000_000 raw
  const configPda = deriveMainnetVaultConfigPda(VAULT_PROGRAM);
  const vaultAuthPda = deriveMainnetVaultAuthorityPda(VAULT_PROGRAM);
  const vaultAta = getAssociatedTokenAddressSync(MINT, vaultAuthPda, true);

  const mockVaultConfigData = encodeTestVaultConfig({
    mint: MINT,
    vaultAta,
    rootA: xmssAuth.root,
    seedA: xmssAuth.pkSeed,
    rootB: xmssCosigner.root,
    seedB: xmssCosigner.pkSeed,
    epoch: 3n,
    maxUnlockRaw: 1_000_000_000_000n,
  });
  const mockVaultAtaData = encodeSplTokenAccount({
    mint: MINT,
    owner: vaultAuthPda,
    amountRaw: 500_000_000n,
  });

  const sentMainnetTxs = [];
  const mockMainnetConn = {
    async getAccountInfo(pubkey) {
      if (pubkey.equals(configPda)) {
        return { data: mockVaultConfigData, owner: VAULT_PROGRAM };
      }
      if (pubkey.equals(vaultAta)) {
        return { data: mockVaultAtaData, owner: TOKEN_PROGRAM_ID };
      }
      return null;
    },
    async getLatestBlockhash() {
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 5000 };
    },
    async sendRawTransaction(rawTx) {
      const tx = Transaction.from(rawTx);
      sentMainnetTxs.push(tx);
      return base58Encode(Buffer.from(tx.signatures[0].signature));
    },
    async getSignatureStatuses() {
      return {
        value: [{ confirmationStatus: "confirmed", confirmations: 1, err: null, slot: 200 }],
      };
    },
    async getBlockHeight() {
      return 1000;
    },
  };
  const mockEdgenetConn = {
    async getTransaction(sig) {
      if (sig === returnSig) {
        return makeReturnTx(USER, amountLamports, MAINNET_RECIPIENT);
      }
      return null;
    },
  };

  const cosignerInstance = createCosignerApp({
    simulateMainnet: false,
    cosignerKeypair: COSIGNER_ED,
    cosignerDbPath: ":memory:",
    sharedSecret: "xmss-vault-test-secret",
    bridgeProgramId: BRIDGE_PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssCosignerKeypair: xmssCosigner,
    edgenetConnection: mockEdgenetConn,
    mainnetConnection: mockMainnetConn,
  });
  const server = await startApp(cosignerInstance.app);
  t.after(async () => {
    await server.close();
    cosignerInstance.close();
  });

  const liveDb = openDatabase(":memory:");
  t.after(() => liveDb.close());
  const bridge = createBridgeService({
    simulateMainnet: false,
    db: liveDb,
    edgenetConnection: mockEdgenetConn,
    mainnetConnection: mockMainnetConn,
    cosignerUrl: server.url,
    cosignerSecret: "xmss-vault-test-secret",
    mainnetOperatorKeypair: OPERATOR_ED,
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    mainnetPqVaultProgramId: VAULT_PROGRAM.toBase58(),
    mainnetXmssAuthorityKeypair: xmssAuth,
    mainnetXmssCosignerRootHex: xmssCosigner.rootHex,
    confirmTimeoutMs: 2000,
    rpcTimeoutMs: 2000,
  });

  const res = await bridge.returnToMainnet({ returnTxSig: returnSig });
  assert.equal(res.status, "completed");
  assert.equal(res.pqUnlock.epoch, "3");
  assert.equal(res.pqUnlock.leafA, 0);
  assert.equal(res.pqUnlock.leafB, 0);

  // Expect 1 (ATA + OpenUnlockProposal) + 3 (WriteSig slot 0) + 3 (WriteSig slot 1) + 1 (ExecuteUnlock) = 8 txs
  assert.equal(sentMainnetTxs.length, 8);
  assert.equal(sentMainnetTxs[0].instructions.length, 2); // ATA idempotent + OpenUnlockProposal
  assert.equal(sentMainnetTxs[0].instructions[1].data[0], TAG_OPEN_PROPOSAL);

  // Reassemble uploaded signatures from WriteSig txs and verify BOTH cryptographically!
  const slot0Buf = Buffer.concat(
    sentMainnetTxs.slice(1, 4).map((tx) => tx.instructions[0].data.subarray(4)),
  );
  const slot1Buf = Buffer.concat(
    sentMainnetTxs.slice(4, 7).map((tx) => tx.instructions[0].data.subarray(4)),
  );
  assert.equal(slot0Buf.length, XMSS_SIG_BYTES);
  assert.equal(slot1Buf.length, XMSS_SIG_BYTES);
  const digest = Buffer.from(res.pqUnlock.digestHex, "hex");
  assert.deepEqual(
    verifyXmssSignature(slot0Buf, digest, xmssAuth.root, xmssAuth.pkSeed),
    { ok: true, leafIdx: 0 },
  );
  assert.deepEqual(
    verifyXmssSignature(slot1Buf, digest, xmssCosigner.root, xmssCosigner.pkSeed),
    { ok: true, leafIdx: 0 },
  );

  // Final ExecuteUnlock tx has ComputeBudget (600,000 CU) + ExecuteUnlock
  const execTx = sentMainnetTxs[7];
  assert.equal(execTx.instructions.length, 2);
  assert.ok(execTx.instructions[0].programId.equals(ComputeBudgetProgram.programId));
  assert.equal(execTx.instructions[0].data.readUInt32LE(1), 600_000);
  assert.ok(execTx.instructions[1].programId.equals(VAULT_PROGRAM));
  assert.deepEqual(execTx.instructions[1].data, Buffer.from([TAG_EXECUTE_UNLOCK]));
  assert.equal(
    res.transfer.mainnetUnlockTxSig,
    base58Encode(Buffer.from(execTx.signatures[0].signature)),
  );
});
