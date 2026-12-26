import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "edgenet-bridge-pq-"));
process.env.DATA_DIR = TMP;
process.env.DB_PATH = path.join(TMP, "bridge-pq.db");
process.env.COSIGNER_DB_PATH = path.join(TMP, "cosigner-pq.db");
process.env.SIMULATE_MAINNET = "true";
process.env.COSIGNER_SHARED_SECRET = "pq-test-secret";

const {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  SCHEME_ML_DSA_44,
  V2_PREFIX,
  assembleV2Transaction,
  base58Encode,
  bytesToBase64,
  bytesToHex,
  compileV2Message,
  computeV2TxId,
  decodeV2Message,
  deriveMlDsa44Keypair,
  encodeMlDsa44TypedSignature,
  loadMlDsa44KeypairFile,
  signMlDsa44,
  verifyMlDsa44TypedSignature,
} = await import("../src/pq.js");
const {
  AMM_TAG_ROTATE_AUTHORITY,
  BRIDGE_TAG_ROTATE_AUTHORITY,
  buildAmmRotateAuthorityInstruction,
  buildBridgeRotateAuthorityInstruction,
  buildReleaseToEdgenetInstruction,
  decodeAmmInstructionData,
  decodeBridgeInstructionData,
  deriveBridgeConfigPda,
  deriveBridgeVaultPda,
  deriveMarketConfigPda,
  deriveProcessedDepositPda,
  depositIdForSignature,
} = await import("../src/programs.js");
const { createBridgeService } = await import("../src/bridge.js");
const { createCosignerApp } = await import("../src/cosigner-server.js");
const { closeDb } = await import("../src/db.js");
const { sha256 } = await import("../src/util.js");
const { loadAuthorityKeypair } = await import(
  "../../chain/distribute-staking-epoch.mjs"
);

after(() => {
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const AUTH_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const COSIGN_SEED = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const AUTHORITY_PQ = deriveMlDsa44Keypair(AUTH_SEED);
const COSIGNER_PQ = deriveMlDsa44Keypair(COSIGN_SEED);
const COSIGNER_ED = Keypair.generate();
const AUTHORITY_ED = Keypair.generate();

const AUTHORITY_PQ_PATH = path.join(TMP, "authority-pq.json");
const COSIGNER_PQ_PATH = path.join(TMP, "cosigner-pq.json");
const AUTHORITY_ED_PATH = path.join(TMP, "authority-ed.json");

fs.writeFileSync(
  AUTHORITY_PQ_PATH,
  JSON.stringify(
    {
      scheme: "ml-dsa-44",
      address: AUTHORITY_PQ.addressBase58,
      bump: AUTHORITY_PQ.bump,
      seedHex: bytesToHex(AUTH_SEED),
    },
    null,
    2,
  ),
);
fs.writeFileSync(
  COSIGNER_PQ_PATH,
  JSON.stringify(
    {
      scheme: "ml-dsa-44",
      address: COSIGNER_PQ.addressBase58,
      bump: COSIGNER_PQ.bump,
      seedHex: bytesToHex(COSIGN_SEED),
    },
    null,
    2,
  ),
);
fs.writeFileSync(
  AUTHORITY_ED_PATH,
  JSON.stringify(Array.from(AUTHORITY_ED.secretKey)),
);

const PROGRAM = new PublicKey(sha256("pq-test-bridge-program"));
const AMM_PROGRAM = new PublicKey(sha256("pq-test-amm-program"));
const MINT = new PublicKey(sha256("pq-test-mainnet-mint"));
const USER = Keypair.generate().publicKey;
const RECIPIENT = deriveMlDsa44Keypair(
  Uint8Array.from({ length: 32 }, (_, i) => 0x55 + i),
).address;
const BLOCKHASH = base58Encode(new Uint8Array(32).fill(0x2a));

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

test("loadMlDsa44KeypairFile loads valid keypair JSON and rejects mismatches", () => {
  const loaded = loadMlDsa44KeypairFile(AUTHORITY_PQ_PATH);
  assert.equal(loaded.address.toBase58(), AUTHORITY_PQ.addressBase58);
  assert.equal(loaded.bump, AUTHORITY_PQ.bump);
  assert.deepEqual(Buffer.from(loaded.publicKey), Buffer.from(AUTHORITY_PQ.publicKey));

  const badAddrPath = path.join(TMP, "bad-addr-pq.json");
  fs.writeFileSync(
    badAddrPath,
    JSON.stringify({
      scheme: "ml-dsa-44",
      address: COSIGNER_PQ.addressBase58,
      seedHex: bytesToHex(AUTH_SEED),
    }),
  );
  assert.throws(() => loadMlDsa44KeypairFile(badAddrPath), /address mismatch/);

  const badSchemePath = path.join(TMP, "bad-scheme-pq.json");
  fs.writeFileSync(
    badSchemePath,
    JSON.stringify({ scheme: "ed25519", seedHex: bytesToHex(AUTH_SEED) }),
  );
  assert.throws(() => loadMlDsa44KeypairFile(badSchemePath), /unsupported scheme/);

  const badSeedPath = path.join(TMP, "bad-seed-pq.json");
  fs.writeFileSync(
    badSeedPath,
    JSON.stringify({ scheme: "ml-dsa-44", seedHex: "deadbeef" }),
  );
  assert.throws(() => loadMlDsa44KeypairFile(badSeedPath), /64-char hex seedHex/);

  // Auto-detection in distribute-staking-epoch.mjs
  const pqAuth = loadAuthorityKeypair(AUTHORITY_PQ_PATH);
  assert.equal(pqAuth.scheme, "ml-dsa-44");
  assert.equal(pqAuth.pubkey.toBase58(), AUTHORITY_PQ.addressBase58);

  const edAuth = loadAuthorityKeypair(AUTHORITY_ED_PATH);
  assert.equal(edAuth.scheme, "ed25519");
  assert.equal(edAuth.pubkey.toBase58(), AUTHORITY_ED.publicKey.toBase58());
});

test("decodeV2Message roundtrips 1-signer, 2-signer, configMask variants and rejects malformed buffers", () => {
  // 1-signer SystemProgram transfer (default configMask = 0b1100)
  const ix1 = SystemProgram.transfer({
    fromPubkey: AUTHORITY_PQ.address,
    toPubkey: RECIPIENT,
    lamports: 1_000_000n,
  });
  const compiled1 = compileV2Message({
    feePayer: AUTHORITY_PQ.address,
    recentBlockhash: BLOCKHASH,
    instructions: [ix1],
  });
  const decoded1 = decodeV2Message(compiled1.messageBytes);
  assert.equal(decoded1.numRequiredSignatures, 1);
  assert.equal(decoded1.numReadonlySigned, 0);
  assert.equal(decoded1.numReadonlyUnsigned, 1);
  assert.equal(decoded1.configMask, 0b1100);
  assert.deepEqual(decoded1.configValues, [200_000, 1_048_576]);
  assert.equal(decoded1.recentBlockhash, BLOCKHASH);
  assert.deepEqual(
    decoded1.signerKeys.map((k) => k.toBase58()),
    [AUTHORITY_PQ.addressBase58],
  );
  assert.equal(decoded1.instructions.length, 1);
  assert.ok(decoded1.instructions[0].programId.equals(SystemProgram.programId));
  assert.deepEqual(decoded1.instructions[0].data, Buffer.from(ix1.data));
  assert.equal(decoded1.instructions[0].keys[0].isSigner, true);
  assert.equal(decoded1.instructions[0].keys[0].isWritable, true);
  assert.equal(decoded1.instructions[0].keys[1].isSigner, false);
  assert.equal(decoded1.instructions[0].keys[1].isWritable, true);

  // 2-signer ReleaseToEdgenet with configMask = 0
  const depositId = depositIdForSignature("sim_decode_test");
  const ix2 = buildReleaseToEdgenetInstruction({
    programId: PROGRAM,
    authority: AUTHORITY_PQ.address,
    cosigner: COSIGNER_PQ.address,
    recipient: RECIPIENT,
    depositId,
    amountLamports: 5_000_000_000n,
  });
  const compiled2 = compileV2Message({
    feePayer: AUTHORITY_PQ.address,
    recentBlockhash: BLOCKHASH,
    instructions: [ix2],
    computeUnitLimit: 0,
    loadedAccountsDataSizeLimit: 0,
  });
  const decoded2 = decodeV2Message(compiled2.messageBytes);
  assert.equal(decoded2.numRequiredSignatures, 2);
  assert.equal(decoded2.numReadonlySigned, 1);
  assert.equal(decoded2.numReadonlyUnsigned, 2); // SystemProgram + bridge program
  assert.equal(decoded2.configMask, 0);
  assert.deepEqual(decoded2.configValues, []);
  assert.deepEqual(
    decoded2.signerKeys.map((k) => k.toBase58()),
    [AUTHORITY_PQ.addressBase58, COSIGNER_PQ.addressBase58],
  );
  assert.equal(decoded2.instructions.length, 1);
  const dIx2 = decoded2.instructions[0];
  assert.ok(dIx2.programId.equals(PROGRAM));
  assert.deepEqual(dIx2.data, ix2.data);
  assert.equal(dIx2.keys.length, 7);
  assert.deepEqual(
    dIx2.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
    [
      [AUTHORITY_PQ.addressBase58, true, true],
      [COSIGNER_PQ.addressBase58, true, false],
      [deriveBridgeConfigPda(PROGRAM).toBase58(), false, true],
      [deriveBridgeVaultPda(PROGRAM).toBase58(), false, true],
      [deriveProcessedDepositPda(PROGRAM, depositId).toBase58(), false, true],
      [RECIPIENT.toBase58(), false, true],
      [SystemProgram.programId.toBase58(), false, false],
    ],
  );

  // Single-bit configMask = 0b0100
  const compiledCu = compileV2Message({
    feePayer: AUTHORITY_PQ.address,
    recentBlockhash: BLOCKHASH,
    instructions: [ix1],
    computeUnitLimit: 150_000,
    loadedAccountsDataSizeLimit: 0,
  });
  const decodedCu = decodeV2Message(compiledCu.messageBytes);
  assert.equal(decodedCu.configMask, 0b0100);
  assert.deepEqual(decodedCu.configValues, [150_000]);

  // Reject truncated, trailing, and bad prefix
  assert.throws(
    () => decodeV2Message(compiled2.messageBytes.subarray(0, compiled2.messageBytes.length - 1)),
    /truncated/,
  );
  const trailing = new Uint8Array(compiled2.messageBytes.length + 1);
  trailing.set(compiled2.messageBytes, 0);
  trailing[trailing.length - 1] = 0x00;
  assert.throws(() => decodeV2Message(trailing), /trailing/);

  const badPrefix = compiled2.messageBytes.slice();
  badPrefix[0] = 0x80;
  assert.throws(() => decodeV2Message(badPrefix), /prefix/);
  assert.throws(() => decodeV2Message(new Uint8Array(10)), /too short/);
});

test("verifyMlDsa44TypedSignature validates exact 3,734-byte entry and rejects tampering", () => {
  const msg = Uint8Array.from([V2_PREFIX, 1, 2, 3, 4, 5, 6, 7]);
  const sig = signMlDsa44(msg, AUTHORITY_PQ);
  const typed = encodeMlDsa44TypedSignature(AUTHORITY_PQ, sig);
  assert.equal(typed.length, ML_DSA_44_TYPED_SIGNATURE_BYTES);
  assert.equal(typed.length, 3734);
  assert.equal(typed[0], SCHEME_ML_DSA_44);
  assert.equal(typed[1], AUTHORITY_PQ.bump);

  assert.equal(
    verifyMlDsa44TypedSignature(msg, AUTHORITY_PQ.address, typed),
    true,
  );
  // Wrong message
  const badMsg = msg.slice();
  badMsg[2] ^= 0xff;
  assert.equal(
    verifyMlDsa44TypedSignature(badMsg, AUTHORITY_PQ.address, typed),
    false,
  );
  // Wrong expected address
  assert.equal(
    verifyMlDsa44TypedSignature(msg, COSIGNER_PQ.address, typed),
    false,
  );
  // Wrong bump
  const badBump = typed.slice();
  badBump[1] = (AUTHORITY_PQ.bump + 1) & 0xff;
  assert.equal(
    verifyMlDsa44TypedSignature(msg, AUTHORITY_PQ.address, badBump),
    false,
  );
  // Wrong scheme byte
  const badScheme = typed.slice();
  badScheme[0] = 0x00;
  assert.equal(
    verifyMlDsa44TypedSignature(msg, AUTHORITY_PQ.address, badScheme),
    false,
  );
  // Bad lengths
  assert.equal(
    verifyMlDsa44TypedSignature(msg, AUTHORITY_PQ.address, typed.subarray(0, 3733)),
    false,
  );
  const tooLong = new Uint8Array(3735);
  tooLong.set(typed, 0);
  assert.equal(
    verifyMlDsa44TypedSignature(msg, AUTHORITY_PQ.address, tooLong),
    false,
  );
  // Bit-flipped signature
  const flipped = typed.slice();
  flipped[2 + 1312 + 42] ^= 0x01;
  assert.equal(
    verifyMlDsa44TypedSignature(msg, AUTHORITY_PQ.address, flipped),
    false,
  );
});

test("programs.js RotateAuthority builders encode exact wire layouts and decode roundtrip", () => {
  assert.equal(BRIDGE_TAG_ROTATE_AUTHORITY, 4);
  assert.equal(AMM_TAG_ROTATE_AUTHORITY, 6);

  const bridgeIx = buildBridgeRotateAuthorityInstruction({
    programId: PROGRAM,
    authority: AUTHORITY_ED.publicKey,
    cosigner: COSIGNER_ED.publicKey,
    newAuthority: AUTHORITY_PQ.address,
    newCosigner: COSIGNER_PQ.address,
  });
  assert.equal(bridgeIx.data.length, 65);
  assert.equal(bridgeIx.data[0], 4);
  assert.equal(bridgeIx.keys.length, 3);
  assert.ok(bridgeIx.keys[0].pubkey.equals(AUTHORITY_ED.publicKey));
  assert.equal(bridgeIx.keys[0].isSigner, true);
  assert.equal(bridgeIx.keys[0].isWritable, false);
  assert.ok(bridgeIx.keys[1].pubkey.equals(COSIGNER_ED.publicKey));
  assert.equal(bridgeIx.keys[1].isSigner, true);
  assert.equal(bridgeIx.keys[1].isWritable, false);
  assert.ok(bridgeIx.keys[2].pubkey.equals(deriveBridgeConfigPda(PROGRAM)));
  assert.equal(bridgeIx.keys[2].isWritable, true);
  const decodedBridge = decodeBridgeInstructionData(bridgeIx.data);
  assert.equal(decodedBridge.tag, 4);
  assert.equal(decodedBridge.tagName, "RotateAuthority");
  assert.equal(decodedBridge.newAuthority, AUTHORITY_PQ.addressBase58);
  assert.equal(decodedBridge.newCosigner, COSIGNER_PQ.addressBase58);

  const ammIx = buildAmmRotateAuthorityInstruction({
    programId: AMM_PROGRAM,
    authority: AUTHORITY_ED.publicKey,
    newAuthority: AUTHORITY_PQ.address,
  });
  assert.equal(ammIx.data.length, 33);
  assert.equal(ammIx.data[0], 6);
  assert.equal(ammIx.keys.length, 2);
  assert.ok(ammIx.keys[0].pubkey.equals(AUTHORITY_ED.publicKey));
  assert.equal(ammIx.keys[0].isSigner, true);
  assert.equal(ammIx.keys[0].isWritable, false);
  assert.ok(ammIx.keys[1].pubkey.equals(deriveMarketConfigPda(AMM_PROGRAM)));
  assert.equal(ammIx.keys[1].isWritable, true);
  const decodedAmm = decodeAmmInstructionData(ammIx.data);
  assert.equal(decodedAmm.tag, 6);
  assert.equal(decodedAmm.tagName, "RotateAuthority");
  assert.equal(decodedAmm.newAuthority, AUTHORITY_PQ.addressBase58);
});

test("2-of-2 ML-DSA-44 V2 bridge + cosigner integration: release, verify, replay, and rejections", async (t) => {
  const sentRawTxs = [];
  const mockEdgenetConn = {
    async getLatestBlockhash() {
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 1200 };
    },
    async getSlot() {
      return 500;
    },
    async getBlockHeight() {
      return 480;
    },
    async sendRawTransaction(rawTx) {
      const buf = Buffer.from(rawTx);
      sentRawTxs.push(buf);
      const msgLen = buf.length - ML_DSA_44_TYPED_SIGNATURE_BYTES * 2;
      return computeV2TxId(buf.subarray(0, msgLen));
    },
    async getSignatureStatuses() {
      return {
        value: [
          {
            confirmationStatus: "confirmed",
            confirmations: 1,
            err: null,
            slot: 501,
          },
        ],
      };
    },
  };

  const cosignerInstance = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    cosignerPqKeyPath: COSIGNER_PQ_PATH,
    authorityPqPubkey: AUTHORITY_PQ.addressBase58,
    cosignerDbPath: ":memory:",
    sharedSecret: "pq-test-secret",
    bridgeProgramId: PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
    edgenetConnection: mockEdgenetConn,
  });
  const server = await startApp(cosignerInstance.app);
  t.after(async () => {
    await server.close();
    cosignerInstance.close();
  });

  // 1. /health exposes PQ co-signer metadata
  const healthRes = await fetch(`${server.url}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.cosignerPubkey, COSIGNER_ED.publicKey.toBase58());
  assert.equal(health.cosignerPqPubkey, COSIGNER_PQ.addressBase58);
  assert.equal(health.l1SigningScheme, "ml-dsa-44");

  // 2. Full bridge service redeemDeposit -> 2-of-2 ML-DSA-44 V2 wire tx
  const bridge = createBridgeService({
    simulateMainnet: true,
    edgenetConnection: mockEdgenetConn,
    cosignerUrl: server.url,
    cosignerSecret: "pq-test-secret",
    authorityPqKeyPath: AUTHORITY_PQ_PATH,
    cosignerPqPubkey: COSIGNER_PQ.addressBase58,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    mainnetMultisig: COSIGNER_ED.publicKey,
    confirmTimeoutMs: 2000,
    rpcTimeoutMs: 2000,
  });

  const prepared = await bridge.prepareDeposit({
    mainnetSender: USER.toBase58(),
    edgenetRecipient: RECIPIENT.toBase58(),
    amountEdge: "25",
  });
  const redeemed = await bridge.redeemDeposit({
    lockTxSig: prepared.simLockTxSig,
    edgenetRecipient: RECIPIENT.toBase58(),
  });

  assert.equal(redeemed.status, "completed");
  assert.equal(redeemed.transfer.amountLamports, "25000000000");
  assert.match(redeemed.transfer.edgenetReleaseTxSig, /^[0-9a-f]{64}$/);
  assert.equal(sentRawTxs.length, 1);

  const wire = sentRawTxs[0];
  assert.ok(wire.length > 7700 && wire.length < 7950, `unexpected wire length ${wire.length}`);
  const msgLen = wire.length - ML_DSA_44_TYPED_SIGNATURE_BYTES * 2;
  const msgBytes = wire.subarray(0, msgLen);
  const sig0 = wire.subarray(msgLen, msgLen + ML_DSA_44_TYPED_SIGNATURE_BYTES);
  const sig1 = wire.subarray(msgLen + ML_DSA_44_TYPED_SIGNATURE_BYTES);

  assert.equal(computeV2TxId(msgBytes), redeemed.transfer.edgenetReleaseTxSig);
  assert.equal(verifyMlDsa44TypedSignature(msgBytes, AUTHORITY_PQ.address, sig0), true);
  assert.equal(verifyMlDsa44TypedSignature(msgBytes, COSIGNER_PQ.address, sig1), true);

  const decoded = decodeV2Message(msgBytes);
  assert.equal(decoded.numRequiredSignatures, 2);
  assert.equal(decoded.instructions.length, 1);
  assert.ok(decoded.instructions[0].programId.equals(PROGRAM));
  assert.ok(decoded.instructions[0].keys[5].pubkey.equals(RECIPIENT));

  // Verify assembleV2Transaction reproduces identical bytes
  const reassembled = assembleV2Transaction(msgBytes, [sig0, sig1]);
  assert.deepEqual(Buffer.from(reassembled.wireBytes), wire);
  assert.equal(reassembled.txid, redeemed.transfer.edgenetReleaseTxSig);

  // 3. Replay rejection (HTTP 409)
  await assert.rejects(
    () =>
      bridge.redeemDeposit({
        lockTxSig: prepared.simLockTxSig,
        edgenetRecipient: RECIPIENT.toBase58(),
      }),
    (err) => err.status === 409,
  );

  // Helper to POST directly to /cosign/edgenet-release
  const postRelease = (body) =>
    fetch(`${server.url}/cosign/edgenet-release`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cosigner-secret": "pq-test-secret",
      },
      body: JSON.stringify(body),
    });

  // 4. Rejects legacy Ed25519 txBase64 when PQ mode is enabled (HTTP 400)
  const legacyLock = "sim_legacy_rejected_1";
  const legacyTx = new Transaction({
    feePayer: AUTHORITY_ED.publicKey,
    recentBlockhash: BLOCKHASH,
  });
  legacyTx.add(
    buildReleaseToEdgenetInstruction({
      programId: PROGRAM,
      authority: AUTHORITY_ED.publicKey,
      cosigner: COSIGNER_ED.publicKey,
      recipient: RECIPIENT,
      depositId: depositIdForSignature(legacyLock),
      amountLamports: 1_000_000_000n,
    }),
  );
  legacyTx.partialSign(AUTHORITY_ED);
  const legacyRes = await postRelease({
    txBase64: legacyTx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64"),
    mainnetLockTxSig: legacyLock,
    edgenetRecipient: RECIPIENT.toBase58(),
    amountLamports: "1000000000",
    mainnetMint: MINT.toBase58(),
  });
  assert.equal(legacyRes.status, 400);
  const legacyJson = await legacyRes.json();
  assert.match(legacyJson.error, /SIMD-0759 V2 ML-DSA-44/);

  // 5. Rejects tampered authority ML-DSA-44 signature (HTTP 400)
  const tamperLock = "sim_tampered_sig_1";
  const tamperIx = buildReleaseToEdgenetInstruction({
    programId: PROGRAM,
    authority: AUTHORITY_PQ.address,
    cosigner: COSIGNER_PQ.address,
    recipient: RECIPIENT,
    depositId: depositIdForSignature(tamperLock),
    amountLamports: 2_000_000_000n,
  });
  const tamperCompiled = compileV2Message({
    feePayer: AUTHORITY_PQ.address,
    recentBlockhash: BLOCKHASH,
    instructions: [tamperIx],
  });
  const tamperSig = encodeMlDsa44TypedSignature(
    AUTHORITY_PQ,
    signMlDsa44(tamperCompiled.messageBytes, AUTHORITY_PQ),
  );
  tamperSig[2 + 1312 + 100] ^= 0x01;
  const tamperRes = await postRelease({
    version: 2,
    messageBase64: bytesToBase64(tamperCompiled.messageBytes),
    authoritySigBase64: bytesToBase64(tamperSig),
    mainnetLockTxSig: tamperLock,
    edgenetRecipient: RECIPIENT.toBase58(),
    amountLamports: "2000000000",
    mainnetMint: MINT.toBase58(),
  });
  assert.equal(tamperRes.status, 400);
  const tamperJson = await tamperRes.json();
  assert.match(tamperJson.error, /invalid authority ML-DSA-44 signature/);

  // 6. Rejects mismatched recipient in V2 message (HTTP 400)
  const otherRecipient = Keypair.generate().publicKey;
  const goodTamperSig = encodeMlDsa44TypedSignature(
    AUTHORITY_PQ,
    signMlDsa44(tamperCompiled.messageBytes, AUTHORITY_PQ),
  );
  const badRecipientRes = await postRelease({
    version: 2,
    messageBase64: bytesToBase64(tamperCompiled.messageBytes),
    authoritySigBase64: bytesToBase64(goodTamperSig),
    mainnetLockTxSig: tamperLock,
    edgenetRecipient: otherRecipient.toBase58(),
    amountLamports: "2000000000",
    mainnetMint: MINT.toBase58(),
  });
  assert.equal(badRecipientRes.status, 400);

  // 7. Rejects mismatched amount in V2 message (HTTP 400)
  const badAmountRes = await postRelease({
    version: 2,
    messageBase64: bytesToBase64(tamperCompiled.messageBytes),
    authoritySigBase64: bytesToBase64(goodTamperSig),
    mainnetLockTxSig: tamperLock,
    edgenetRecipient: RECIPIENT.toBase58(),
    amountLamports: "3000000000",
    mainnetMint: MINT.toBase58(),
  });
  assert.equal(badAmountRes.status, 400);

  // 8. Rejects V2 request when cosignerPq is NOT configured (HTTP 503)
  const edOnlyCosigner = createCosignerApp({
    simulateMainnet: true,
    cosignerKeypair: COSIGNER_ED,
    cosignerPqKeyPath: "",
    cosignerDbPath: ":memory:",
    sharedSecret: "pq-test-secret",
    bridgeProgramId: PROGRAM.toBase58(),
    mainnetMint: MINT.toBase58(),
  });
  const edOnlyServer = await startApp(edOnlyCosigner.app);
  t.after(async () => {
    await edOnlyServer.close();
    edOnlyCosigner.close();
  });
  const noPqRes = await fetch(`${edOnlyServer.url}/cosign/edgenet-release`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cosigner-secret": "pq-test-secret",
    },
    body: JSON.stringify({
      version: 2,
      messageBase64: bytesToBase64(tamperCompiled.messageBytes),
      authoritySigBase64: bytesToBase64(goodTamperSig),
      mainnetLockTxSig: tamperLock,
      edgenetRecipient: RECIPIENT.toBase58(),
      amountLamports: "2000000000",
      mainnetMint: MINT.toBase58(),
    }),
  });
  assert.equal(noPqRes.status, 503);
});
