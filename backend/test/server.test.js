import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "edgenet-server-"));
const WEB_DIR = path.join(ROOT, "web");
const DATA_DIR = path.join(ROOT, "data");
fs.mkdirSync(WEB_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const PAGES = {
  "index.html": "INDEX_MARKER",
  "wallet.html": "WALLET_MARKER",
  "bridge.html": "BRIDGE_MARKER",
  "launchpad.html": "LAUNCHPAD_MARKER",
  "markets.html": "MARKETS_MARKER",
  "coin.html": "COIN_MARKER",
  "explorer.html": "EXPLORER_MARKER",
  "network.html": "NETWORK_MARKER",
  "ecosystem.html": "ECOSYSTEM_MARKER",
  "docs.html": "DOCS_MARKER",
  "names.html": "NAMES_MARKER",
};
for (const [file, content] of Object.entries(PAGES)) {
  fs.writeFileSync(path.join(WEB_DIR, file), `<!doctype html><html><body>${content}</body></html>`);
}
fs.writeFileSync(path.join(WEB_DIR, "styles.css"), "body { color: #fff; }");
fs.writeFileSync(path.join(WEB_DIR, "join.sh"), "#!/usr/bin/env bash\necho JOIN_MARKER\n");

const BRIDGE_PROGRAM = new PublicKey(
  Buffer.from("11".repeat(32), "hex"),
).toBase58();
const AMM_PROGRAM = new PublicKey(
  Buffer.from("22".repeat(32), "hex"),
).toBase58();
const MINT = new PublicKey(Buffer.from("33".repeat(32), "hex")).toBase58();
const MULTISIG = new PublicKey(Buffer.from("44".repeat(32), "hex")).toBase58();

process.env.DATA_DIR = DATA_DIR;
process.env.DB_PATH = path.join(DATA_DIR, "server.db");
process.env.DEPLOY_PATH = path.join(ROOT, "deploy.json");
process.env.WEB_DIR = WEB_DIR;
process.env.SIMULATE_MAINNET = "true";
process.env.EDGENET_RPC_URL = "http://127.0.0.1:1";
process.env.MAINNET_RPC_URL = "http://127.0.0.1:1";
process.env.COSIGNER_URL = "http://127.0.0.1:1";
process.env.RPC_TIMEOUT_MS = "400";
process.env.RPC_STATUS_TIMEOUT_MS = "300";
process.env.EDGE_BRIDGE_PROGRAM_ID = BRIDGE_PROGRAM;
process.env.EDGE_AMM_PROGRAM_ID = AMM_PROGRAM;
process.env.EDGE_MAINNET_MINT = MINT;
process.env.MAINNET_BRIDGE_MULTISIG = MULTISIG;
process.env.PUBLIC_RPC_URL = "https://pqsol.xyz/rpc";

const { createApp } = await import("../src/server.js");
const { closeDb } = await import("../src/db.js");

/** Minimal RIFF/WebP container with a VP8L header. */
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

const app = createApp({ rpcProxyTimeoutMs: 300 });
const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test("GET /bridge-programs.json exposes transparency data and PDAs", async () => {
  const res = await fetch(`${base}/bridge-programs.json`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.network, "PQSOL");
  assert.equal(json.mode, "simulated");
  assert.equal(json.bridgeProgramId, BRIDGE_PROGRAM);
  assert.equal(json.ammProgramId, AMM_PROGRAM);
  assert.ok("namesProgramId" in json);
  assert.ok("namesConfigPda" in json);
  assert.equal(json.mainnet.mint, MINT);
  assert.equal(json.mainnet.multisig, MULTISIG);
  assert.equal(json.quorum.custodyModel, "2-of-2");
  assert.equal(json.quorum.requiredSignatures, 2);
  assert.equal(json.quorum.totalSigners, 2);
  assert.match(json.bridgeConfigPda, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.match(json.bridgeVaultPda, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.equal(json.bridge.rate, "1:1");
  assert.equal(json.bridge.minBridgeLamports, "1000000000");
  assert.equal(json.bridge.minBridgeEdge, "1");
});

test("GET /api/network gracefully reports offline validator shape", async () => {
  const res = await fetch(`${base}/api/network`);
  assert.equal(res.status, 200);
  const json = await res.json();
  for (const key of [
    "status",
    "slot",
    "blockHeight",
    "epoch",
    "slotIndex",
    "slotsInEpoch",
    "genesisHash",
    "shredVersion",
    "tps",
    "validatorCount",
    "rpcUrl",
    "bridgeVaultEdge",
    "totalFeesBurnedEdge",
    "totalFeesCollectedEdge",
    "totalMarkets",
    "totalVolumeEdge",
    "mainnetMint",
    "bridgeProgramId",
    "ammProgramId",
    "namesProgramId",
  ]) {
    assert.ok(key in json, key);
  }
  assert.equal(json.status, "offline");
  assert.equal(json.rpcUrl, "https://pqsol.xyz/rpc");
  assert.equal(json.mainnetMint, MINT);
  assert.equal(json.bridgeProgramId, BRIDGE_PROGRAM);
  assert.equal(json.ammProgramId, AMM_PROGRAM);
  assert.equal(json.totalMarkets, 0);
});

test("GET /api/bridge/status returns contract fields in simulated mode", async () => {
  const res = await fetch(`${base}/api/bridge/status`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.rate, "1:1");
  assert.equal(json.mode, "simulated");
  assert.equal(json.mainnetDecimals, 6);
  assert.equal(json.nativeDecimals, 9);
  assert.equal(json.mainnetMint, MINT);
  assert.equal(json.mainnetMultisig, MULTISIG);
  assert.equal(json.bridgeProgramId, BRIDGE_PROGRAM);
  for (const key of [
    "state",
    "mainnetVault",
    "bridgeVaultPda",
    "availableNativeEdge",
    "availableMainnetEdge",
    "maxReleaseEdge",
    "maxReturnEdge",
    "totalReleasedEdge",
    "totalReturnedEdge",
    "depositsEnabled",
    "returnsEnabled",
  ]) {
    assert.ok(key in json, key);
  }
});

test("GET /api/markets returns config + empty list offline", async () => {
  const res = await fetch(`${base}/api/markets`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.config.ammProgramId, AMM_PROGRAM);
  assert.equal(json.config.launchFeeEdge, 1000);
  assert.equal(json.config.tradeFeeBps, 100);
  assert.equal(json.config.burnShareBps, 8000);
  assert.equal(json.config.graduationEdge, 500000);
  assert.equal(json.config.totalMarkets, 0);
  assert.deepEqual(json.markets, []);
  assert.match(json.config.burnSinkPda, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.match(json.config.treasuryPda, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
});

test("GET /api/explorer/recent falls back offline with empty arrays and null slots", async () => {
  const res = await fetch(`${base}/api/explorer/recent`);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.slot, null);
  assert.equal(json.blockHeight, null);
  assert.deepEqual(json.recentBlocks, []);
  assert.deepEqual(json.recentTransactions, []);
});

test("metadata POST validates square WebP, serves JSON and image", async () => {
  const created = await fetch(`${base}/api/markets/metadata`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Test Native Coin",
      symbol: "TNC",
      description: "A test coin",
      imageDataUri: webpDataUri(256, 256),
    }),
  });
  assert.equal(created.status, 201);
  const meta = await created.json();
  assert.match(meta.id, /^[a-f0-9]{32}$/);
  assert.equal(meta.uri, `${base}/api/metadata/${meta.id}.json`);
  assert.equal(meta.imageUrl, `${base}/api/metadata/${meta.id}/image.webp`);

  const docRes = await fetch(meta.uri);
  assert.equal(docRes.status, 200);
  const doc = await docRes.json();
  assert.equal(doc.name, "Test Native Coin");
  assert.equal(doc.symbol, "TNC");
  assert.equal(doc.image, meta.imageUrl);

  const imgRes = await fetch(meta.imageUrl);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get("content-type"), "image/webp");
  const img = Buffer.from(await imgRes.arrayBuffer());
  assert.equal(img.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(img.subarray(8, 12).toString("ascii"), "WEBP");

  const nonSquare = await fetch(`${base}/api/markets/metadata`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Bad",
      symbol: "BAD",
      imageDataUri: webpDataUri(128, 256),
    }),
  });
  assert.equal(nonSquare.status, 400);
  const badJson = await nonSquare.json();
  assert.match(badJson.error, /square/);

  const missing = await fetch(`${base}/api/metadata/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json`);
  assert.equal(missing.status, 404);
});

test("clean HTML routes map to web/*.html and assets are served", async () => {
  const routes = [
    ["/", "INDEX_MARKER"],
    ["/wallet", "WALLET_MARKER"],
    ["/bridge", "BRIDGE_MARKER"],
    ["/launchpad", "LAUNCHPAD_MARKER"],
    ["/markets", "MARKETS_MARKER"],
    [`/coin/${MINT}`, "COIN_MARKER"],
    ["/explorer", "EXPLORER_MARKER"],
    ["/explorer/block/165", "EXPLORER_MARKER"],
    [`/explorer/tx/${"1".repeat(64)}`, "EXPLORER_MARKER"],
    [`/explorer/address/${MULTISIG}`, "EXPLORER_MARKER"],
    ["/network", "NETWORK_MARKER"],
    ["/ecosystem", "ECOSYSTEM_MARKER"],
    ["/docs", "DOCS_MARKER"],
    ["/docs/torus-bridge", "DOCS_MARKER"],
    ["/docs/torus-bridge/mainnet-xmss", "DOCS_MARKER"],
    ["/docs/pqnode/join-script", "DOCS_MARKER"],
    ["/names", "NAMES_MARKER"],
  ];
  for (const [route, marker] of routes) {
    const res = await fetch(`${base}${route}`);
    assert.equal(res.status, 200, route);
    assert.match(res.headers.get("content-type") || "", /text\/html/, route);
    const text = await res.text();
    assert.match(text, new RegExp(marker), route);
  }
  const join = await fetch(`${base}/join.sh`);
  assert.equal(join.status, 200);
  assert.equal(
    join.headers.get("content-type"),
    "text/x-shellscript; charset=utf-8",
  );
  assert.match(await join.text(), /JOIN_MARKER/);
  const css = await fetch(`${base}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") || "", /text\/css/);
  const missing = await fetch(`${base}/does-not-exist`);
  assert.equal(missing.status, 404);

  const badBlockRoute = await fetch(`${base}/explorer/block/not-a-slot`);
  assert.equal(badBlockRoute.status, 404);

  // Subdomain root routing (e.g. torus.pqsol.xyz/ -> bridge.html, basis.pqsol.xyz/ -> markets.html)
  const torusRoot = await fetch(`${base}/`, { headers: { "x-forwarded-host": "torus.pqsol.xyz" } });
  assert.equal(torusRoot.status, 200);
  assert.match(await torusRoot.text(), /BRIDGE_MARKER/);

  const basisRoot = await fetch(`${base}/`, { headers: { "x-forwarded-host": "basis.pqsol.xyz" } });
  assert.equal(basisRoot.status, 200);
  assert.match(await basisRoot.text(), /MARKETS_MARKER/);

  const pqscanRoot = await fetch(`${base}/`, { headers: { "x-forwarded-host": "pqscan.pqsol.xyz" } });
  assert.equal(pqscanRoot.status, 200);
  assert.match(await pqscanRoot.text(), /EXPLORER_MARKER/);

  const blockApi = await fetch(`${base}/api/explorer/block/165`);
  assert.equal(blockApi.status, 200);
  const blockJson = await blockApi.json();
  assert.equal(blockJson.slot, 165);
  assert.equal(blockJson.epoch, 0);
  assert.ok(Array.isArray(blockJson.transactions));
  assert.ok(Array.isArray(blockJson.rewards));
  assert.ok(Array.isArray(blockJson.programs));
  assert.equal(typeof blockJson.totalFeeLamports, "number");

  const badBlockApi = await fetch(`${base}/api/explorer/block/not-a-slot`);
  assert.equal(badBlockApi.status, 400);
});

test("GET /api/names returns offline overview shape and resolve validates names", async () => {
  const overview = await fetch(`${base}/api/names`);
  assert.equal(overview.status, 200);
  const json = await overview.json();
  assert.ok("programId" in json);
  assert.ok("configPda" in json);
  assert.ok("burnSinkPda" in json);
  assert.ok("treasuryPda" in json);
  assert.equal(json.baseFeeEdge, 0);
  assert.equal(json.shortFeeEdge, 0);
  assert.equal(json.burnShareBps, 0);
  assert.equal(json.totalRegistered, 0);
  assert.equal(json.totalBurnedEdge, 0);
  assert.equal(json.paused, false);
  assert.deepEqual(json.names, []);

  const bad = await fetch(`${base}/api/names/resolve/bad--name`);
  assert.equal(bad.status, 400);

  const badIndex = await fetch(`${base}/api/names/index`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "bad--name" }),
  });
  assert.equal(badIndex.status, 400);
});

test("GET /api/solana-web3.js serves the browser IIFE bundle", async () => {
  const res = await fetch(`${base}/api/solana-web3.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /javascript/);
  const text = await res.text();
  assert.ok(text.length > 10_000);
});

test("unknown API routes return JSON 404; RPC proxy rejects requestAirdrop", async () => {
  const unknown = await fetch(`${base}/api/nope`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "unknown API endpoint" });

  const rpc = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "requestAirdrop",
      params: [MULTISIG, 1],
    }),
  });
  assert.equal(rpc.status, 403);
  const rpcJson = await rpc.json();
  assert.equal(rpcJson.error.code, -32601);
});

test("POST /api/bridge/mainnet-rpc rejects disallowed methods and non-bridge txs", async () => {
  const disallowed = await fetch(`${base}/api/bridge/mainnet-rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [MULTISIG] }),
  });
  assert.equal(disallowed.status, 403);

  const badSig = await fetch(`${base}/api/bridge/mainnet-rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSignatureStatuses", params: [["bad"]] }),
  });
  assert.equal(badSig.status, 400);

  const badTx = await fetch(`${base}/api/bridge/mainnet-rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "sendTransaction", params: ["not-a-tx"] }),
  });
  assert.equal(badTx.status, 400);
});

test("pq_tx_archive persists V2 transactions past ledger pruning and serves /api/pq/recent", async () => {
  const { upsertPqTxArchive } = await import("../src/db.js");
  const txid = "ab".repeat(32);
  const wireBase64 = Buffer.alloc(3898, 0x42).toString("base64");
  const inserted = upsertPqTxArchive({
    txid,
    slot: 165,
    blockTime: 1798185713,
    wireBytes: 3898,
    wireBase64,
    summary: {
      signature: txid,
      slot: 165,
      status: "success",
      confirmationStatus: "finalized",
      fee: 5000,
      feeEdge: 0.000005,
      signers: [MULTISIG],
      accounts: [MULTISIG],
      instructions: [],
      logs: [],
    },
  });
  assert.equal(inserted, true);

  const recentRes = await fetch(`${base}/api/pq/recent?limit=5`);
  assert.equal(recentRes.status, 200);
  const recentJson = await recentRes.json();
  assert.ok(Array.isArray(recentJson.transactions));
  assert.equal(recentJson.transactions[0].txid, txid);
  assert.equal(recentJson.transactions[0].wireBytes, 3898);

  // Even with live RPC unreachable/pruned, /api/explorer/tx/:txid serves the permanent V2 archive.
  const txRes = await fetch(`${base}/api/explorer/tx/${txid}`);
  assert.equal(txRes.status, 200);
  const txJson = await txRes.json();
  assert.equal(txJson.signature, txid);
  assert.equal(txJson.version, 2);
  assert.equal(txJson.isPostQuantum, true);
  assert.equal(txJson.archived, true);
  assert.equal(txJson.wireBytes, 3898);
  assert.equal(txJson.wireBase64, wireBase64);
});

test("POST /api/bridge/prepare-deposit accepts pqsolRecipient & amountPqsol and enforces 1 PQSOL minimum", async () => {
  const sender = Keypair.generate().publicKey.toBase58();
  const recipient = Keypair.generate().publicKey.toBase58();
  const okRes = await fetch(`${base}/api/bridge/prepare-deposit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mainnetSender: sender,
      pqsolRecipient: recipient,
      amountPqsol: "1",
    }),
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.amountEdge, "1");
  assert.equal(okJson.amountLamports, "1000000000");
  assert.equal(okJson.memo, `edge:1:${recipient}`);

  const lowRes = await fetch(`${base}/api/bridge/prepare-deposit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mainnetSender: sender,
      pqsolRecipient: recipient,
      amountPqsol: "0.5",
    }),
  });
  assert.equal(lowRes.status, 400);
  const lowJson = await lowRes.json();
  assert.match(lowJson.error, /1 PQSOL/);
});

test("POST /api/bridge/redeem surfaces HTTP 425 when Mainnet lock is awaiting finality", async () => {
  const { createBridgeService } = await import("../src/bridge.js");
  const { base58Encode } = await import("../src/util.js");
  const liveBridge = createBridgeService({
    simulateMainnet: false,
    mainnetConnection: {
      async getTransaction() {
        return null;
      },
      async getSignatureStatuses() {
        return { value: [{ confirmationStatus: "confirmed", err: null, slot: 999 }] };
      },
    },
    bridgeProgramId: BRIDGE_PROGRAM,
    mainnetMint: MINT,
    mainnetMultisig: MULTISIG,
    rpcTimeoutMs: 200,
  });
  const liveApp = createApp({ initDb: false, simulateMainnet: false, bridgeService: liveBridge });
  const liveServer = await new Promise((resolve) => {
    const s = liveApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${liveServer.address().port}/api/bridge/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        lockTxSig: base58Encode(Buffer.alloc(64, 2)),
        pqsolRecipient: Keypair.generate().publicKey.toBase58(),
      }),
    });
    assert.equal(res.status, 425);
    const json = await res.json();
    assert.match(json.error, /awaiting finality/i);
  } finally {
    await new Promise((resolve) => liveServer.close(resolve));
  }
});
