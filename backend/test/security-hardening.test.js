import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createTransferCheckedInstruction } from "@solana/spl-token";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "edgenet-security-"));
process.env.DATA_DIR = TMP;
process.env.DB_PATH = path.join(TMP, "security.db");
process.env.EDGENET_RPC_URL = "http://127.0.0.1:1";
process.env.MAINNET_RPC_URL = "http://127.0.0.1:1";
process.env.COSIGNER_URL = "http://127.0.0.1:1";
process.env.RPC_TIMEOUT_MS = "300";
process.env.RPC_STATUS_TIMEOUT_MS = "200";
process.env.PUBLIC_API_URL = "https://public.example/api";
process.env.PUBLIC_BASE_URL = "https://public.example";
delete process.env.SIMULATE_MAINNET;

const { SIMULATE_MAINNET } = await import("../src/config.js");
const {
  base58Decode,
  base58Encode,
  normalizeRpcTransaction,
} = await import("../src/util.js");
const { createRpcProxyRouter } = await import("../src/rpc-proxy.js");
const { createApp } = await import("../src/server.js");
const { openDatabase, findBridgeTransferByLockSig, closeDb } = await import("../src/db.js");
const {
  MEMO_PROGRAM_ID,
  MIN_BRIDGE_SPL_RAW,
  createBridgeService,
  depositMemo,
} = await import("../src/bridge.js");
const { createExplorerService } = await import("../src/explorer.js");
const {
  ESCROW_ACCOUNT_SIZE,
  ESCROW_DISCRIMINATOR,
  createSchedulesService,
  decodeEscrowAccount,
} = await import("../src/schedules.js");

after(() => {
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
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

function startUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => handler(Buffer.concat(chunks), res));
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function webpDataUri(width, height) {
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(bits, 1);
  const padding = payload.length % 2;
  const buffer = Buffer.alloc(12 + 8 + payload.length + padding);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(4 + 8 + payload.length + padding, 4);
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8L", 12, "ascii");
  buffer.writeUInt32LE(payload.length, 16);
  payload.copy(buffer, 20);
  return `data:image/webp;base64,${buffer.toString("base64")}`;
}

const PROGRAM = new PublicKey(Buffer.from("aa".repeat(32), "hex"));
const MINT = new PublicKey(Buffer.from("bb".repeat(32), "hex"));
const VAULT = new PublicKey(Buffer.from("cc".repeat(32), "hex"));
const RECIPIENT = new PublicKey(Buffer.from("dd".repeat(32), "hex"));
const ZERO_BLOCKHASH = "11111111111111111111111111111111";

test("normalizeRpcTransaction normalizes string staticAccountKeys and base58 compiled instruction data", () => {
  const programId = Keypair.generate().publicKey;
  const payer = Keypair.generate().publicKey;
  const ixData = Buffer.from([1, 2, 3, 4, 5]);
  const tx = {
    meta: {
      err: null,
      loadedAddresses: {
        writable: [Keypair.generate().publicKey.toBase58()],
        readonly: [],
      },
    },
    transaction: {
      message: {
        staticAccountKeys: [payer.toBase58(), programId.toBase58()],
        compiledInstructions: [
          {
            programIdIndex: 1,
            accountKeyIndexes: [0],
            data: base58Encode(ixData),
          },
        ],
      },
    },
  };
  const normalized = normalizeRpcTransaction(tx);
  assert.ok(normalized.transaction.message.staticAccountKeys[0] instanceof PublicKey);
  assert.equal(
    normalized.transaction.message.staticAccountKeys[0].toBase58(),
    payer.toBase58(),
  );
  assert.ok(Buffer.isBuffer(normalized.transaction.message.compiledInstructions[0].data));
  assert.deepEqual(
    normalized.transaction.message.compiledInstructions[0].data,
    ixData,
  );
  assert.ok(normalized.meta.loadedAddresses.writable[0] instanceof PublicKey);
  // Idempotent on already-normalized input.
  const again = normalizeRpcTransaction(normalized);
  assert.ok(again.transaction.message.staticAccountKeys[0] instanceof PublicKey);
  assert.ok(Buffer.isBuffer(again.transaction.message.compiledInstructions[0].data));
});

test("SIMULATE_MAINNET defaults to false (fail closed)", () => {
  assert.equal(SIMULATE_MAINNET, false);
});

test("RPC proxy charges batch length and forces application/json Content-Type", async (t) => {
  let calls = 0;
  let seenBody = null;
  const router = createRpcProxyRouter({
    upstreamUrl: "http://upstream.invalid/",
    rateLimitMax: 5,
    rateLimitWindowMs: 60_000,
    fetchImpl: async (_url, init) => {
      calls += 1;
      seenBody = Buffer.from(init.body).toString("utf8");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
  const app = await startApp(express().use(router));
  t.after(() => app.close());

  const batch = [
    { jsonrpc: "2.0", id: 1, method: "getSlot" },
    { jsonrpc: "2.0", id: 2, method: "getSlot" },
    { jsonrpc: "2.0", id: 3, method: "getSlot" },
  ];
  // Send pretty-printed JSON: upstream must receive normalized JSON.stringify(payload).
  const first = await fetch(`${app.url}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(batch, null, 2),
  });
  assert.equal(first.status, 200);
  assert.match(first.headers.get("content-type") || "", /^application\/json/);
  assert.equal(first.headers.get("x-content-type-options"), "nosniff");
  assert.equal(first.headers.get("x-ratelimit-remaining"), "2");
  assert.equal(seenBody, JSON.stringify(batch));

  // A 3-item batch would exceed the remaining 2 tokens.
  const second = await fetch(`${app.url}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(batch),
  });
  assert.equal(second.status, 429);
  assert.match(second.headers.get("content-type") || "", /^application\/json/);
  assert.equal(calls, 1);
});

test("/api/bridge/mainnet-rpc rejects dust, extra instructions, and unconfigured live mode", async (t) => {
  let upstreamRequests = 0;
  const upstream = await startUpstream((_body, res) => {
    upstreamRequests += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "sig" }));
  });
  t.after(() => upstream.close());

  const app = createApp({
    initDb: false,
    simulateMainnet: true,
    mainnetMint: MINT.toBase58(),
    mainnetVault: VAULT.toBase58(),
    mainnetRpcUrl: upstream.url,
  });
  const server = await startApp(app);
  t.after(() => server.close());

  const feePayer = Keypair.generate().publicKey;
  const makeTx = (amount, extra) => {
    const tx = new Transaction({ feePayer, recentBlockhash: ZERO_BLOCKHASH });
    tx.add(
      createTransferCheckedInstruction(
        Keypair.generate().publicKey,
        MINT,
        VAULT,
        feePayer,
        amount,
        6,
      ),
      new TransactionInstruction({
        programId: MEMO_PROGRAM_ID,
        keys: [],
        data: Buffer.from(depositMemo(RECIPIENT), "utf8"),
      }),
    );
    if (extra) tx.add(extra);
    return tx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
  };
  const postSend = (base64, options = {}) =>
    fetch(`${server.url}/api/bridge/mainnet-rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "sendTransaction",
        params: [base64, options],
      }),
    });

  // Dust: 5 PQSOL (5_000_000 raw) < 10 PQSOL minimum.
  const dust = await postSend(makeTx(5_000_000n));
  assert.equal(dust.status, 403);
  assert.equal(upstreamRequests, 0);

  // Extra non-bridge instruction (SystemProgram) is rejected.
  const extra = await postSend(
    makeTx(
      MIN_BRIDGE_SPL_RAW,
      SystemProgram.transfer({
        fromPubkey: feePayer,
        toPubkey: RECIPIENT,
        lamports: 1,
      }),
    ),
  );
  assert.equal(extra.status, 403);
  assert.equal(upstreamRequests, 0);

  // ComputeBudgetProgram is allowed, and send options are replaced with fixed ones.
  const valid = await postSend(
    makeTx(
      MIN_BRIDGE_SPL_RAW,
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ),
    { encoding: "base64", skipPreflight: true, preflightCommitment: "processed" },
  );
  assert.equal(valid.status, 200);
  assert.match(valid.headers.get("content-type") || "", /^application\/json/);
  assert.equal(valid.headers.get("x-content-type-options"), "nosniff");
  assert.equal(upstreamRequests, 1);

  // Live mode without mint/vault fails closed with 503.
  const liveApp = createApp({
    initDb: false,
    simulateMainnet: false,
    mainnetMint: "",
    mainnetVault: "",
    mainnetRpcUrl: upstream.url,
  });
  const liveServer = await startApp(liveApp);
  t.after(() => liveServer.close());
  const memoOnly = new Transaction({ feePayer, recentBlockhash: ZERO_BLOCKHASH });
  memoOnly.add(
    new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [],
      data: Buffer.from(depositMemo(RECIPIENT), "utf8"),
    }),
  );
  const liveRes = await fetch(`${liveServer.url}/api/bridge/mainnet-rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "sendTransaction",
      params: [
        memoOnly
          .serialize({ requireAllSignatures: false, verifySignatures: false })
          .toString("base64"),
        {},
      ],
    }),
  });
  assert.equal(liveRes.status, 503);
});

test("mainnet-rpc forwards fixed sendTransaction options", async (t) => {
  let seen = null;
  const upstream = await startUpstream((body, res) => {
    seen = JSON.parse(body.toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "sig" }));
  });
  t.after(() => upstream.close());
  const app = createApp({
    initDb: false,
    simulateMainnet: true,
    mainnetMint: MINT.toBase58(),
    mainnetVault: VAULT.toBase58(),
    mainnetRpcUrl: upstream.url,
  });
  const server = await startApp(app);
  t.after(() => server.close());
  const feePayer = Keypair.generate().publicKey;
  const tx = new Transaction({ feePayer, recentBlockhash: ZERO_BLOCKHASH });
  tx.add(
    createTransferCheckedInstruction(
      Keypair.generate().publicKey,
      MINT,
      VAULT,
      feePayer,
      MIN_BRIDGE_SPL_RAW,
      6,
    ),
    new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [],
      data: Buffer.from(depositMemo(RECIPIENT), "utf8"),
    }),
  );
  const res = await fetch(`${server.url}/api/bridge/mainnet-rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "sendTransaction",
      params: [
        tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
        { encoding: "base64", skipPreflight: true, preflightCommitment: "processed", maxRetries: 9 },
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen.params[1], {
    encoding: "base64",
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });
});

test("metadata uses PUBLIC_API_URL instead of the Host header", async (t) => {
  const app = createApp({
    initDb: false,
    simulateMainnet: true,
    mainnetMint: MINT.toBase58(),
    mainnetVault: VAULT.toBase58(),
  });
  const server = await startApp(app);
  t.after(() => server.close());
  const res = await fetch(`${server.url}/api/markets/metadata`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "evil.example" },
    body: JSON.stringify({
      name: "Hardened Coin",
      symbol: "HARD",
      imageDataUri: webpDataUri(64, 64),
    }),
  });
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.match(json.uri, /^https:\/\/public\.example\/api\/api\/metadata\/[a-f0-9]{32}\.json$/);
  assert.match(json.imageUrl, /^https:\/\/public\.example\/api\/api\/metadata\/[a-f0-9]{32}\/image\.webp$/);
});

test("/api/schedules throttles forced refreshes to once per 5 seconds", async (t) => {
  const forces = [];
  const app = createApp({
    initDb: false,
    simulateMainnet: true,
    mainnetMint: MINT.toBase58(),
    mainnetVault: VAULT.toBase58(),
    schedulesService: {
      async listSchedules({ force }) {
        forces.push(Boolean(force));
        return {
          escrowProgramId: PROGRAM.toBase58(),
          currentSlot: null,
          currentTimestamp: 0,
          stats: { total: 0, locked: 0, claimable: 0, claimed: 0, cancelled: 0, totalLockedEdge: 0 },
          schedules: [],
        };
      },
    },
  });
  const server = await startApp(app);
  t.after(() => server.close());
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(`${server.url}/api/schedules?force=1`);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(forces, [true, false]);
});

test("failed pre-submit bridge attempt can be retried and in-flight retries get 409", async () => {
  const db = openDatabase(":memory:");
  const authority = Keypair.generate();
  const cosigner = Keypair.generate();
  const edgenet = makeMockEdgenetConnection();
  let failNext = true;
  const cosignerClient = async (pathname, body) => {
    if (pathname !== "/cosign/edgenet-release") {
      throw new Error(`unexpected cosigner path ${pathname}`);
    }
    if (failNext) {
      failNext = false;
      throw new Error("co-signer temporarily unavailable");
    }
    const tx = Transaction.from(Buffer.from(body.txBase64, "base64"));
    tx.partialSign(cosigner);
    return {
      ok: true,
      cosignerPubkey: cosigner.publicKey.toBase58(),
      signedTxBase64: tx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64"),
      simulated: true,
    };
  };
  const service = createBridgeService({
    simulateMainnet: true,
    db,
    edgenetConnection: edgenet.connection,
    cosignerClient,
    authorityKeypair: authority,
    cosignerPubkey: cosigner.publicKey,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    confirmTimeoutMs: 500,
    rpcTimeoutMs: 500,
  });
  const prepared = await service.prepareDeposit({
    mainnetSender: Keypair.generate().publicKey.toBase58(),
    edgenetRecipient: RECIPIENT.toBase58(),
    amountEdge: "12",
  });

  await assert.rejects(
    () =>
      service.redeemDeposit({
        lockTxSig: prepared.simLockTxSig,
        edgenetRecipient: RECIPIENT.toBase58(),
      }),
    /co-signer temporarily unavailable/,
  );
  const failedRow = findBridgeTransferByLockSig(prepared.simLockTxSig, db);
  assert.equal(failedRow.status, "failed");

  // Retry succeeds and reuses the failed row instead of returning 409.
  const retried = await service.redeemDeposit({
    lockTxSig: prepared.simLockTxSig,
    edgenetRecipient: RECIPIENT.toBase58(),
  });
  assert.equal(retried.status, "completed");
  assert.equal(retried.transfer.id, failedRow.id);
  assert.equal(edgenet.sent.length, 1);

  // Concurrent retry while one attempt is in flight returns 409.
  const gate = {};
  gate.promise = new Promise((resolve) => {
    gate.release = resolve;
  });
  let started = 0;
  const slowClient = async (pathname, body) => {
    started += 1;
    await gate.promise;
    const tx = Transaction.from(Buffer.from(body.txBase64, "base64"));
    tx.partialSign(cosigner);
    return {
      ok: true,
      cosignerPubkey: cosigner.publicKey.toBase58(),
      signedTxBase64: tx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64"),
      simulated: true,
    };
  };
  const slowService = createBridgeService({
    simulateMainnet: true,
    db,
    edgenetConnection: edgenet.connection,
    cosignerClient: slowClient,
    authorityKeypair: authority,
    cosignerPubkey: cosigner.publicKey,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    confirmTimeoutMs: 500,
    rpcTimeoutMs: 500,
  });
  const prepared2 = await slowService.prepareDeposit({
    mainnetSender: Keypair.generate().publicKey.toBase58(),
    edgenetRecipient: RECIPIENT.toBase58(),
    amountEdge: "11",
  });
  const first = slowService.redeemDeposit({
    lockTxSig: prepared2.simLockTxSig,
    edgenetRecipient: RECIPIENT.toBase58(),
  });
  await assert.rejects(
    () =>
      slowService.redeemDeposit({
        lockTxSig: prepared2.simLockTxSig,
        edgenetRecipient: RECIPIENT.toBase58(),
      }),
    (err) => err.status === 409,
  );
  gate.release();
  const completed = await first;
  assert.equal(completed.status, "completed");
  assert.equal(started, 1);
  db.close();
});

test("live Mainnet lock verification uses finalized commitment", async () => {
  const seen = [];
  const mainnetConnection = {
    async getTransaction(_sig, options) {
      seen.push(options);
      return { meta: null };
    },
  };
  const service = createBridgeService({
    simulateMainnet: false,
    mainnetConnection,
    bridgeProgramId: PROGRAM,
    mainnetMint: MINT,
    mainnetMultisig: Keypair.generate().publicKey,
    mainnetVault: VAULT,
    rpcTimeoutMs: 200,
    now: () => Date.now(),
  });
  const sig = base58Encode(Buffer.alloc(64, 5));
  await assert.rejects(
    () =>
      service.redeemDeposit({
        lockTxSig: sig,
        edgenetRecipient: RECIPIENT.toBase58(),
      }),
    /failed on chain/,
  );
  assert.ok(seen.length >= 1);
  for (const options of seen) {
    assert.equal(options.commitment, "finalized");
    assert.equal(options.maxSupportedTransactionVersion, 0);
  }
});

function makeMockEdgenetConnection() {
  const sent = [];
  const connection = {
    async getLatestBlockhash() {
      return { blockhash: ZERO_BLOCKHASH, lastValidBlockHeight: 1000 };
    },
    async sendRawTransaction(rawTx) {
      sent.push(rawTx);
      return base58Encode(rawTx.subarray(1, 65));
    },
    async getSignatureStatuses() {
      return { value: [{ confirmationStatus: "confirmed", confirmations: 1, err: null, slot: 78 }] };
    },
    async getBlockHeight() {
      return 500;
    },
  };
  return { connection, sent };
}

test("explorer deduplicates in-flight reads and serializes unsafe integers as strings", async (t) => {
  let balanceCalls = 0;
  const address = Keypair.generate().publicKey;
  const connection = {
    async getBalance() {
      balanceCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return "9007199254740993";
    },
    async getAccountInfo() {
      return { executable: false, owner: TOKEN_PROGRAM_ID };
    },
    async getParsedTokenAccountsByOwner() {
      return { value: [] };
    },
    async getSignaturesForAddress() {
      return [];
    },
  };
  const explorer = createExplorerService({ connection, now: () => 1_000 });
  const [a, b] = await Promise.all([
    explorer.getAddress(address.toBase58()),
    explorer.getAddress(address.toBase58()),
  ]);
  assert.equal(balanceCalls, 1);
  assert.equal(a.balanceLamports, "9007199254740993");
  assert.equal(b.balanceLamports, "9007199254740993");

  // getTransaction serializes unsafe pre/post balances and fee as strings.
  const originalFetch = globalThis.fetch;
  const txid = "ab".repeat(32);
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
    calls.push(req);
    let result = null;
    if (req.method === "getTransaction") {
      result = {
        version: "legacy",
        slot: 10,
        blockTime: 100,
        meta: {
          err: null,
          fee: "9007199254740993",
          preBalances: ["9007199254740993", "100"],
          postBalances: ["9007199254740992", "0"],
          logMessages: [],
          loadedAddresses: { writable: [], readonly: [] },
        },
        transaction: {
          message: {
            header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
            staticAccountKeys: [address.toBase58()],
            compiledInstructions: [],
          },
        },
      };
    } else if (req.method === "getSignatureStatuses") {
      result = { value: [{ confirmationStatus: "finalized" }] };
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const txExplorer = createExplorerService({ rpcUrl: "http://mock.invalid/" });
  const [tx1, tx2] = await Promise.all([
    txExplorer.getTransaction(txid),
    txExplorer.getTransaction(txid),
  ]);
  assert.equal(tx1.fee, "9007199254740993");
  assert.deepEqual(tx1.preBalances, ["9007199254740993", 100]);
  assert.deepEqual(tx1.postBalances, ["9007199254740992", 0]);
  assert.equal(tx2.fee, "9007199254740993");
  assert.equal(calls.filter((c) => c.method === "getTransaction").length, 1);
});

test("schedules rejects negative unlockTimestamp and retries hydration after DB failure", async () => {
  const sender = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const buffer = Buffer.alloc(ESCROW_ACCOUNT_SIZE);
  ESCROW_DISCRIMINATOR.copy(buffer, 0);
  sender.toBuffer().copy(buffer, 8);
  recipient.toBuffer().copy(buffer, 40);
  buffer.writeBigUInt64LE(1n, 72);
  buffer.writeBigUInt64LE(1_000n, 80);
  buffer.writeBigInt64LE(-1n, 88);
  assert.throws(() => decodeEscrowAccount(buffer), /non-negative/);

  const escrow = Keypair.generate().publicKey;
  let fail = true;
  const flakyDb = {
    exec() {},
    prepare() {
      if (fail) {
        fail = false;
        throw new Error("db temporarily unavailable");
      }
      return {
        all: () => [{ escrow: escrow.toBase58() }],
        run: () => {},
      };
    },
  };
  const service = createSchedulesService({
    escrowProgramId: PROGRAM.toBase58(),
    db: flakyDb,
    connection: {
      async getSignaturesForAddress() {
        return [];
      },
      async getMultipleAccountsInfo() {
        return [];
      },
      async getSlot() {
        return 1;
      },
    },
  });
  assert.deepEqual(await service.getKnownEscrows(), []);
  assert.deepEqual(await service.getKnownEscrows(), [escrow.toBase58()]);
});
