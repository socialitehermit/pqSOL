import test, { after, before } from "node:test";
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "edgenet-bridge-"));
process.env.DATA_DIR = TMP;
process.env.DB_PATH = path.join(TMP, "bridge.db");
process.env.SIMULATE_MAINNET = "true";
process.env.COSIGNER_SHARED_SECRET = "";

const {
  MIN_BRIDGE_LAMPORTS,
  buildReleaseToEdgenetInstruction,
  buildReturnToMainnetInstruction,
  deriveBridgeConfigPda,
  deriveBridgeVaultPda,
  depositIdForSignature,
  encodeBridgeConfig,
} = await import("../src/programs.js");
const {
  MIN_BRIDGE_SPL_RAW,
  bridgeProgramsInfo,
  formatEdge,
  lamportsToSplRaw,
  parseBridgeAmountEdge,
  parseDepositMemo,
  depositMemo,
  splRawToLamports,
  validateBridgeLamports,
  createBridgeService,
  inspectReturnToMainnetTransaction,
} = await import("../src/bridge.js");
const { base58Encode, sha256 } = await import("../src/util.js");

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const PROGRAM = new PublicKey(sha256("test-bridge-program"));
const AUTHORITY = Keypair.generate();
const COSIGNER = Keypair.generate();
const MINT = new PublicKey(sha256("test-mainnet-mint"));
const USER = Keypair.generate().publicKey;
const RECIPIENT = Keypair.generate().publicKey;
const MAINNET_RECIPIENT = Keypair.generate().publicKey;
const ZERO_BLOCKHASH = "11111111111111111111111111111111";

function rawFirstSignature(rawTx) {
  // legacy transaction: shortvec count (1 byte for count <= 127), then 64-byte sigs
  assert.equal(rawTx[0], 2);
  return base58Encode(rawTx.subarray(1, 65));
}

test("6 <-> 9 decimal conversion is exact and divisibility is enforced", () => {
  assert.equal(splRawToLamports(0n), 0n);
  assert.equal(splRawToLamports(1n), 1_000n);
  assert.equal(splRawToLamports(1_000n), 1_000_000n);
  assert.equal(splRawToLamports(1_500_000n), 1_500_000_000n);
  assert.equal(splRawToLamports("1000000000000000"), 1_000_000_000_000_000_000n);
  assert.equal(lamportsToSplRaw(1_000_000n), 1_000n);
  assert.equal(lamportsToSplRaw("1500000000"), 1_500_000n);
  assert.throws(() => lamportsToSplRaw(1_000_001n), /divisible by 1000/);
  assert.throws(() => lamportsToSplRaw(999n), /divisible by 1000/);
  assert.throws(() => splRawToLamports(U64_MAX_OVER()), /u64/);

  assert.equal(MIN_BRIDGE_LAMPORTS, 1_000_000_000n);
  assert.equal(MIN_BRIDGE_SPL_RAW, 1_000_000n);
  assert.equal(bridgeProgramsInfo().bridge.minBridgeEdge, "1");
  assert.equal(bridgeProgramsInfo().bridge.minBridgeLamports, "1000000000");

  assert.equal(parseBridgeAmountEdge("1"), 1_000_000_000n);
  assert.equal(parseBridgeAmountEdge("12.5"), 12_500_000_000n);
  assert.equal(parseBridgeAmountEdge(1.25), 1_250_000_000n);
  assert.throws(() => parseBridgeAmountEdge("0.999"), /minimum/);
  assert.throws(() => parseBridgeAmountEdge("0.0000001"), /minimum|decimal places|divisible/);
  assert.throws(() => parseBridgeAmountEdge("1.0000001"), /decimal places|divisible/);
  assert.equal(validateBridgeLamports(1_000_000_000n), 1_000_000_000n);
  assert.throws(() => validateBridgeLamports(1_000_000_001n), /divisible/);
  assert.throws(() => validateBridgeLamports(500_000_000n), /minimum/);
  assert.equal(formatEdge(1_500_000_000n), "1.5");
  assert.equal(formatEdge(1_000_000n), "0.001");
  assert.equal(depositMemo(RECIPIENT), `edge:1:${RECIPIENT.toBase58()}`);
  assert.equal(parseDepositMemo(Buffer.from(depositMemo(RECIPIENT))), RECIPIENT.toBase58());
  assert.throws(() => parseDepositMemo(Buffer.from("edgy:1:abc")), /prefix/);
  assert.throws(() => parseDepositMemo(Buffer.from("edge:1:not-a-key")), /public key/);
});

function U64_MAX_OVER() {
  return (1n << 64n) - 1n;
}

function makeMockEdgenet({ returnTxSig, returnUser, amountLamports, returnRecipient }) {
  const configPda = deriveBridgeConfigPda(PROGRAM);
  const vaultPda = deriveBridgeVaultPda(PROGRAM);
  const tx = new Transaction({
    feePayer: returnUser,
    recentBlockhash: ZERO_BLOCKHASH,
  });
  tx.add(
    buildReturnToMainnetInstruction({
      programId: PROGRAM,
      user: returnUser,
      amountLamports,
      mainnetRecipient: returnRecipient,
    }),
  );
  const message = tx.compileMessage();
  const splRaw = amountLamports / 1000n;
  const returnResponse = {
    slot: 77,
    blockTime: 1_700_000_000,
    meta: {
      err: null,
      logMessages: [
        `Program ${PROGRAM.toBase58()} invoke [1]`,
        `Program log: EDGE_RETURN:${returnUser.toBase58()}:${returnRecipient.toBase58()}:${amountLamports}:${splRaw}`,
        "Program consumed 1000 of 200000 compute units",
      ],
    },
    transaction: { message, signatures: [] },
  };
  const state = {
    returnTxSig,
    sent: [],
    lastStatusChecks: 0,
  };
  const connection = {
    async getLatestBlockhash() {
      return { blockhash: ZERO_BLOCKHASH, lastValidBlockHeight: 1000 };
    },
    async sendRawTransaction(rawTx) {
      state.sent.push(rawTx);
      return rawFirstSignature(rawTx);
    },
    async getSignatureStatuses() {
      state.lastStatusChecks += 1;
      return {
        value: [{ confirmationStatus: "confirmed", confirmations: 1, err: null, slot: 78 }],
      };
    },
    async getBlockHeight() {
      return 500;
    },
    async getTransaction(sig) {
      if (sig === returnTxSig) return returnResponse;
      return null;
    },
  };
  return { connection, state, configPda, vaultPda };
}

function makeCosignerClient() {
  const requests = [];
  return {
    requests,
    async client(pathname, body) {
      requests.push({ pathname, body });
      if (pathname === "/cosign/edgenet-release") {
        const tx = Transaction.from(Buffer.from(body.txBase64, "base64"));
        tx.partialSign(COSIGNER);
        return {
          ok: true,
          cosignerPubkey: COSIGNER.publicKey.toBase58(),
          signedTxBase64: tx
            .serialize({ requireAllSignatures: false, verifySignatures: false })
            .toString("base64"),
          simulated: true,
        };
      }
      if (pathname === "/cosign/mainnet-unlock") {
        assert.equal(body.txBase64, undefined);
        return {
          ok: true,
          cosignerPubkey: COSIGNER.publicKey.toBase58(),
          attestationSigBase64: Buffer.alloc(64, 3).toString("base64"),
          simulated: true,
        };
      }
      throw new Error(`unexpected cosigner path ${pathname}`);
    },
  };
}

test("simulated deposit -> redeem -> return flow, replay protection", async () => {
  const returnTxSig = base58Encode(Buffer.alloc(64, 9));
  const returnAmount = 20_000_000_000n; // 20 PQSOL
  const { connection, state, configPda, vaultPda } = makeMockEdgenet({
    returnTxSig,
    returnUser: USER,
    amountLamports: returnAmount,
    returnRecipient: MAINNET_RECIPIENT,
  });
  const cosigner = makeCosignerClient();
  const service = createBridgeService({
    simulateMainnet: true,
    edgenetConnection: connection,
    cosignerClient: cosigner.client,
    authorityKeypair: AUTHORITY,
    cosignerPubkey: COSIGNER.publicKey,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    mainnetMultisig: COSIGNER.publicKey,
    confirmTimeoutMs: 1000,
    rpcTimeoutMs: 1000,
  });

  // 1. Prepare simulated deposit
  const prepared = await service.prepareDeposit({
    mainnetSender: USER.toBase58(),
    edgenetRecipient: RECIPIENT.toBase58(),
    amountEdge: "12.5",
  });
  assert.equal(prepared.amountLamports, "12500000000");
  assert.equal(prepared.amountSplRaw, "12500000");
  assert.equal(prepared.memo, `edge:1:${RECIPIENT.toBase58()}`);
  assert.equal(prepared.simulated, true);
  assert.match(prepared.simLockTxSig, /^sim_/);
  const depositTx = Transaction.from(Buffer.from(prepared.txBase64, "base64"));
  assert.equal(depositTx.instructions.length, 2);
  assert.equal(depositTx.instructions[0].data[0], 12); // transferChecked
  assert.equal(depositTx.instructions[0].data[9], 6);
  assert.match(depositTx.instructions[1].data.toString("utf8"), /^edge:1:/);

  // 2. Redeem: creates a real ReleaseToEdgenet Edgenet tx and submits it.
  const depositId = depositIdForSignature(prepared.simLockTxSig);
  const redeemed = await service.redeemDeposit({
    lockTxSig: prepared.simLockTxSig,
    edgenetRecipient: RECIPIENT.toBase58(),
  });
  assert.equal(redeemed.status, "completed");
  assert.equal(redeemed.transfer.direction, "deposit");
  assert.equal(redeemed.transfer.amountLamports, "12500000000");
  assert.equal(redeemed.transfer.amountSplRaw, "12500000");
  assert.equal(redeemed.transfer.mainnetLockTxSig, prepared.simLockTxSig);
  assert.equal(redeemed.transfer.edgenetRecipient, RECIPIENT.toBase58());
  assert.match(redeemed.transfer.edgenetReleaseTxSig, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  assert.equal(state.sent.length, 1);
  // Verify the signed Edgenet release transaction bytes/accounts.
  const releaseTx = Transaction.from(state.sent[0]);
  assert.equal(releaseTx.instructions.length, 1);
  const releaseIx = releaseTx.instructions[0];
  assert.ok(releaseIx.programId.equals(PROGRAM));
  assert.equal(releaseIx.data.length, 41);
  assert.equal(releaseIx.data[0], 1);
  assert.deepEqual(Buffer.from(releaseIx.data.subarray(1, 33)), depositId);
  assert.equal(releaseIx.data.readBigUInt64LE(33), 12_500_000_000n);
  assert.equal(releaseIx.keys.length, 7);
  assert.ok(releaseIx.keys[0].pubkey.equals(AUTHORITY.publicKey));
  assert.ok(releaseIx.keys[1].pubkey.equals(COSIGNER.publicKey));
  assert.ok(releaseIx.keys[2].pubkey.equals(configPda));
  assert.ok(releaseIx.keys[3].pubkey.equals(vaultPda));
  assert.ok(releaseIx.keys[5].pubkey.equals(RECIPIENT));
  assert.ok(releaseIx.keys[6].pubkey.equals(SystemProgram.programId));
  // Cosigner was asked with matching bindings.
  assert.equal(cosigner.requests[0].pathname, "/cosign/edgenet-release");
  assert.equal(cosigner.requests[0].body.mainnetLockTxSig, prepared.simLockTxSig);
  assert.equal(cosigner.requests[0].body.amountLamports, "12500000000");

  // 3. Replay of the same lock tx is rejected.
  await assert.rejects(
    () =>
      service.redeemDeposit({
        lockTxSig: prepared.simLockTxSig,
        edgenetRecipient: RECIPIENT.toBase58(),
      }),
    (err) => err.status === 409,
  );
  // Recipient mismatch on a fresh simulated lock is rejected.
  const prepared2 = await service.prepareDeposit({
    mainnetSender: USER.toBase58(),
    edgenetRecipient: RECIPIENT.toBase58(),
    amountEdge: "10",
  });
  await assert.rejects(
    () =>
      service.redeemDeposit({
        lockTxSig: prepared2.simLockTxSig,
        edgenetRecipient: MAINNET_RECIPIENT.toBase58(),
      }),
    /recipient mismatch/,
  );

  // 4. Return: verifies finalized Edgenet ReturnToMainnet + EDGE_RETURN log,
  //    asks the co-signer, records simulated Mainnet unlock.
  const returned = await service.returnToMainnet({ returnTxSig });
  assert.equal(returned.status, "completed");
  assert.equal(returned.transfer.direction, "return");
  assert.equal(returned.transfer.amountLamports, returnAmount.toString());
  assert.equal(returned.transfer.amountSplRaw, "20000000");
  assert.equal(returned.transfer.edgenetUser, USER.toBase58());
  assert.equal(returned.transfer.mainnetRecipient, MAINNET_RECIPIENT.toBase58());
  assert.equal(returned.transfer.edgenetReturnTxSig, returnTxSig);
  assert.match(returned.transfer.mainnetUnlockTxSig, /^sim_unlock_/);
  assert.equal(cosigner.requests.at(-1).pathname, "/cosign/mainnet-unlock");
  await assert.rejects(
    () => service.returnToMainnet({ returnTxSig }),
    (err) => err.status === 409,
  );

  // History includes both completed transfers and filters by address.
  const all = service.history({});
  assert.equal(all.length, 2);
  assert.equal(service.history({ address: RECIPIENT.toBase58() }).length, 1);
  assert.equal(service.history({ address: MAINNET_RECIPIENT.toBase58() }).length, 1);
  // USER is both the deposit sender and the return user.
  assert.equal(service.history({ address: USER.toBase58() }).length, 2);
});

test("return inspector rejects mismatched EDGE_RETURN log", () => {
  const amountLamports = 15_000_000_000n;
  const returnUser = USER;
  const tx = new Transaction({ feePayer: returnUser, recentBlockhash: ZERO_BLOCKHASH });
  tx.add(
    buildReturnToMainnetInstruction({
      programId: PROGRAM,
      user: returnUser,
      amountLamports,
      mainnetRecipient: MAINNET_RECIPIENT,
    }),
  );
  const message = tx.compileMessage();
  const forged = {
    slot: 1,
    blockTime: 1,
    meta: {
      err: null,
      logMessages: [
        `Program log: EDGE_RETURN:${returnUser.toBase58()}:${MAINNET_RECIPIENT.toBase58()}:${amountLamports}:999999`,
      ],
    },
    transaction: { message, signatures: [] },
  };
  assert.throws(
    () => inspectReturnToMainnetTransaction(forged, { programId: PROGRAM }),
    /EDGE_RETURN log/,
  );
  const missing = { ...forged, meta: { err: { InstructionError: [0, "Custom"] }, logMessages: [] } };
  assert.throws(
    () => inspectReturnToMainnetTransaction(missing, { programId: PROGRAM }),
    /failed on chain/,
  );
});

test("bridge status reports contract fields in simulated mode even when RPC is offline", async () => {
  const service = createBridgeService({
    simulateMainnet: true,
    edgenetRpcUrl: "http://127.0.0.1:1",
    rpcTimeoutMs: 300,
    confirmTimeoutMs: 300,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
  });
  const status = await service.bridgeStatus();
  assert.equal(status.mode, "simulated");
  assert.equal(status.rate, "1:1");
  assert.equal(status.state, "offline");
  assert.equal(status.mainnetDecimals, 6);
  assert.equal(status.nativeDecimals, 9);
  assert.equal(status.mainnetMint, MINT.toBase58());
  assert.equal(status.bridgeProgramId, PROGRAM.toBase58());
  assert.equal(status.depositsEnabled, true);
  assert.equal(status.returnsEnabled, true);
  for (const key of [
    "availableNativeEdge",
    "availableMainnetEdge",
    "maxReleaseEdge",
    "maxReturnEdge",
    "totalReleasedEdge",
    "totalReturnedEdge",
    "bridgeVaultPda",
    "mainnetVault",
    "mainnetMultisig",
  ]) {
    assert.ok(key in status, key);
  }
});

test("prepareDeposit and redeemDeposit accept pqsolRecipient and amountPqsol aliases and 1 PQSOL min", async () => {
  const { connection } = makeMockEdgenet({
    returnTxSig: base58Encode(Buffer.alloc(64, 8)),
    returnUser: USER,
    amountLamports: 1_000_000_000n,
    returnRecipient: MAINNET_RECIPIENT,
  });
  const cosigner = makeCosignerClient();
  const service = createBridgeService({
    simulateMainnet: true,
    edgenetConnection: connection,
    cosignerClient: cosigner.client,
    authorityKeypair: AUTHORITY,
    cosignerPubkey: COSIGNER.publicKey,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    mainnetMultisig: COSIGNER.publicKey,
    confirmTimeoutMs: 1000,
    rpcTimeoutMs: 1000,
  });

  const prepared = await service.prepareDeposit({
    mainnetSender: USER.toBase58(),
    pqsolRecipient: RECIPIENT.toBase58(),
    amountPqsol: "1",
  });
  assert.equal(prepared.amountEdge, "1");
  assert.equal(prepared.amountLamports, "1000000000");
  assert.equal(prepared.amountSplRaw, "1000000");
  assert.equal(prepared.memo, `edge:1:${RECIPIENT.toBase58()}`);

  const redeemed = await service.redeemDeposit({
    lockTxSig: prepared.simLockTxSig,
    pqsolRecipient: RECIPIENT.toBase58(),
  });
  assert.equal(redeemed.status, "completed");
  assert.equal(redeemed.transfer.edgenetRecipient, RECIPIENT.toBase58());
  assert.equal(redeemed.transfer.amountLamports, "1000000000");

  const directSig = base58Encode(Buffer.alloc(64, 7));
  const redeemedAlias = await service.redeemDeposit({
    lockTxSig: directSig,
    pqsolRecipient: RECIPIENT.toBase58(),
    amountPqsol: "2.5",
  });
  assert.equal(redeemedAlias.status, "completed");
  assert.equal(redeemedAlias.transfer.amountLamports, "2500000000");
});

test("bridgeStatus caches for 12s, deduplicates in-flight reads, supports force, and invalidates on completion", async () => {
  let now = 1_000_000;
  let accountInfoCalls = 0;
  let balanceCalls = 0;
  const configData = encodeBridgeConfig({
    authority: AUTHORITY.publicKey,
    cosigner: COSIGNER.publicKey,
    mainnetMint: MINT,
    maxReleaseLamports: 1_000_000_000_000n,
    maxReturnLamports: 1_000_000_000_000n,
    totalReleased: 0n,
    totalReturned: 0n,
    releaseCount: 0n,
    paused: 0,
  });
  const baseMock = makeMockEdgenet({
    returnTxSig: base58Encode(Buffer.alloc(64, 6)),
    returnUser: USER,
    amountLamports: 1_000_000_000n,
    returnRecipient: MAINNET_RECIPIENT,
  });
  const connection = {
    ...baseMock.connection,
    async getAccountInfo() {
      accountInfoCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { data: configData };
    },
    async getBalance() {
      balanceCalls += 1;
      return 500_000_000_000;
    },
  };
  const cosigner = makeCosignerClient();
  const service = createBridgeService({
    simulateMainnet: true,
    edgenetConnection: connection,
    cosignerClient: cosigner.client,
    authorityKeypair: AUTHORITY,
    cosignerPubkey: COSIGNER.publicKey,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    mainnetMultisig: COSIGNER.publicKey,
    now: () => now,
    confirmTimeoutMs: 1000,
    rpcTimeoutMs: 1000,
  });

  // Concurrent calls deduplicate into a single RPC round-trip.
  const [s1, s2] = await Promise.all([service.bridgeStatus(), service.bridgeStatus()]);
  assert.equal(accountInfoCalls, 1);
  assert.equal(balanceCalls, 1);
  assert.equal(s1.state, "active");
  assert.equal(s2.state, "active");

  // Cached within 12 seconds.
  now += 11_999;
  await service.bridgeStatus();
  assert.equal(accountInfoCalls, 1);

  // Force bypasses cache.
  await service.bridgeStatus({ force: true });
  assert.equal(accountInfoCalls, 2);

  // Expires after 12 seconds.
  now += 12_001;
  await service.bridgeStatus();
  assert.equal(accountInfoCalls, 3);

  // Completing a deposit invalidates the cache immediately.
  const prepared = await service.prepareDeposit({
    mainnetSender: USER.toBase58(),
    edgenetRecipient: RECIPIENT.toBase58(),
    amountEdge: "1",
  });
  await service.redeemDeposit({
    lockTxSig: prepared.simLockTxSig,
    edgenetRecipient: RECIPIENT.toBase58(),
  });
  await service.bridgeStatus();
  assert.equal(accountInfoCalls, 4);
});

test("live redeemDeposit throws HTTP 425 PENDING_FINALITY when tx is processed or confirmed but not yet finalized", async () => {
  const sig = base58Encode(Buffer.alloc(64, 4));
  let statusReturn = { confirmationStatus: "confirmed", err: null, slot: 123 };
  const mainnetConnection = {
    async getTransaction() {
      return null;
    },
    async getSignatureStatuses() {
      return { value: [statusReturn] };
    },
  };
  const service = createBridgeService({
    simulateMainnet: false,
    mainnetConnection,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    mainnetMultisig: COSIGNER.publicKey,
    rpcTimeoutMs: 200,
  });

  await assert.rejects(
    () =>
      service.redeemDeposit({
        lockTxSig: sig,
        pqsolRecipient: RECIPIENT.toBase58(),
      }),
    (err) =>
      err.status === 425 &&
      err.code === "PENDING_FINALITY" &&
      /awaiting finality/i.test(err.message),
  );

  statusReturn = { confirmationStatus: "processed", err: null, slot: 124 };
  await assert.rejects(
    () =>
      service.redeemDeposit({
        lockTxSig: sig,
        edgenetRecipient: RECIPIENT.toBase58(),
      }),
    (err) => err.status === 425 && err.code === "PENDING_FINALITY",
  );

  // If the tx failed on chain (err !== null) or is missing, return 400 not 425.
  statusReturn = { confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] }, slot: 125 };
  await assert.rejects(
    () =>
      service.redeemDeposit({
        lockTxSig: sig,
        edgenetRecipient: RECIPIENT.toBase58(),
      }),
    (err) => err.status === 400,
  );
});

test("EDGENET_COSIGNER_PUBKEY resolves without reading cosignerKeyPath", async () => {
  const prevEnv = process.env.EDGENET_COSIGNER_PUBKEY;
  process.env.EDGENET_COSIGNER_PUBKEY = COSIGNER.publicKey.toBase58();
  try {
    const { connection } = makeMockEdgenet({
      returnTxSig: base58Encode(Buffer.alloc(64, 3)),
      returnUser: USER,
      amountLamports: 1_000_000_000n,
      returnRecipient: MAINNET_RECIPIENT,
    });
    const cosigner = makeCosignerClient();
    const service = createBridgeService({
      simulateMainnet: true,
      edgenetConnection: connection,
      cosignerClient: cosigner.client,
      authorityKeypair: AUTHORITY,
      cosignerKeyPath: path.join(TMP, "nonexistent-cosigner.json"),
      bridgeProgramId: PROGRAM,
      mainnetMint: MINT,
      mainnetMultisig: COSIGNER.publicKey,
      confirmTimeoutMs: 1000,
      rpcTimeoutMs: 1000,
    });
    const prepared = await service.prepareDeposit({
      mainnetSender: USER.toBase58(),
      edgenetRecipient: RECIPIENT.toBase58(),
      amountEdge: "1",
    });
    const redeemed = await service.redeemDeposit({
      lockTxSig: prepared.simLockTxSig,
      edgenetRecipient: RECIPIENT.toBase58(),
    });
    assert.equal(redeemed.status, "completed");
    assert.equal(bridgeProgramsInfo().quorum.cosigner, COSIGNER.publicKey.toBase58());
  } finally {
    if (prevEnv === undefined) delete process.env.EDGENET_COSIGNER_PUBKEY;
    else process.env.EDGENET_COSIGNER_PUBKEY = prevEnv;
  }
});

