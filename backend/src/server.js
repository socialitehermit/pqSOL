import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import express from "express";
import { PublicKey, Transaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  BACKEND_DIR,
  BRIDGE_RATE_LIMIT_MAX,
  CORS_ORIGIN,
  EDGE_MAINNET_MINT,
  EDGENET_RPC_URL,
  EDGENET_SHRED_VERSION,
  EXPLORER_CACHE_TTL_MS,
  HOST,
  MAINNET_BRIDGE_VAULT,
  MAINNET_RPC_URL,
  MARKETS_CACHE_TTL_MS,
  METADATA_RATE_LIMIT_MAX,
  PORT,
  PUBLIC_BASE_URL,
  PUBLIC_RPC_URL,
  RATE_LIMIT_WINDOW_MS,
  RPC_STATUS_TIMEOUT_MS,
  RPC_TIMEOUT_MS,
  SIMULATE_MAINNET,
  WEB_DIR,
  resolveAmmProgramId,
  resolveBridgeProgramId,
} from "./config.js";
import { closeDb, getDb } from "./db.js";
import {
  MEMO_PROGRAM_ID,
  bridgeProgramsInfo,
  createBridgeService,
  parseDepositMemo,
} from "./bridge.js";
import { createMarketsService } from "./markets.js";
import { createExplorerService } from "./explorer.js";
import { createSchedulesService } from "./schedules.js";
import { createRpcProxyRouter } from "./rpc-proxy.js";
import { createRateLimit } from "./rate-limit.js";
import { httpError, wrap } from "./util.js";

const WEB_PAGES = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/wallet", "wallet.html"],
  ["/wallet.html", "wallet.html"],
  ["/bridge", "bridge.html"],
  ["/bridge.html", "bridge.html"],
  ["/schedules", "schedules.html"],
  ["/schedules.html", "schedules.html"],
  ["/launchpad", "launchpad.html"],
  ["/launchpad.html", "launchpad.html"],
  ["/markets", "markets.html"],
  ["/markets.html", "markets.html"],
  ["/coin", "coin.html"],
  ["/coin.html", "coin.html"],
  ["/explorer", "explorer.html"],
  ["/explorer.html", "explorer.html"],
  ["/network", "network.html"],
  ["/network.html", "network.html"],
  ["/docs", "docs.html"],
  ["/docs.html", "docs.html"],
]);

const SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function sendWebFile(res, filename) {
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    return res.status(404).type("text").send("Not found");
  }
  const filePath = path.join(WEB_DIR, filename);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return res.status(404).type("text").send("Not found");
  }
  res.set("cache-control", "no-cache");
  return res.sendFile(filePath);
}

function solanaWeb3BundlePath() {
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("@solana/web3.js/package.json");
    return path.join(path.dirname(pkgPath), "lib", "index.iife.min.js");
  } catch {
    return path.join(
      BACKEND_DIR,
      "node_modules",
      "@solana",
      "web3.js",
      "lib",
      "index.iife.min.js",
    );
  }
}

export function createApp(options = {}) {
  const simulateMainnet = options.simulateMainnet ?? SIMULATE_MAINNET;
  const rpcUrl = options.edgenetRpcUrl ?? EDGENET_RPC_URL;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const statusTimeoutMs = options.statusTimeoutMs ?? RPC_STATUS_TIMEOUT_MS;

  // Warm the store early so schema errors surface at boot.
  if (options.initDb !== false) getDb();

  const bridge =
    options.bridgeService ??
    createBridgeService({ simulateMainnet, edgenetRpcUrl: rpcUrl, rpcTimeoutMs });
  const markets =
    options.marketsService ??
    createMarketsService({ cacheTtlMs: MARKETS_CACHE_TTL_MS, rpcTimeoutMs });
  const explorer =
    options.explorerService ??
    createExplorerService({
      cacheTtlMs: EXPLORER_CACHE_TTL_MS,
      rpcTimeoutMs,
      getKnownMints: () => markets.getKnownMints(),
    });
  const schedules =
    options.schedulesService ??
    createSchedulesService({ rpcUrl, rpcTimeoutMs });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  app.use((req, res, next) => {
    res.set("Access-Control-Allow-Origin", CORS_ORIGIN);
    res.set("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type,Accept");
    if (req.method === "OPTIONS") return res.status(204).end();
    return next();
  });

  // Public RPC proxy must be mounted before the API JSON parser so it reads raw bytes.
  app.use(
    createRpcProxyRouter({
      upstreamUrl: rpcUrl,
      timeoutMs: options.rpcProxyTimeoutMs ?? rpcTimeoutMs,
      ...(options.rpcProxy || {}),
    }),
  );

  app.use(express.json({ limit: "256kb" }));

  const bridgeLimiter = createRateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: BRIDGE_RATE_LIMIT_MAX,
  });
  const metadataLimiter = createRateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: METADATA_RATE_LIMIT_MAX,
  });

  /* ---------------- transparency ---------------- */

  app.get("/bridge-programs.json", (_req, res) => {
    res.json(bridgeProgramsInfo());
  });

  /* ---------------- network ---------------- */

  app.get(
    "/api/network",
    wrap(async (req, res) => {
      let connection;
      try {
        const { createConnection } = await import("./util.js");
        connection = createConnection(rpcUrl, {
          commitment: "confirmed",
          timeoutMs: statusTimeoutMs,
        });
      } catch {
        connection = null;
      }
      let status = "offline";
      let slot = null;
      let blockHeight = null;
      let epoch = null;
      let slotIndex = null;
      let slotsInEpoch = null;
      let genesisHash = null;
      let shredVersion = EDGENET_SHRED_VERSION;
      let tps = null;
      let validatorCount = null;
      if (connection) {
        const safeCall = (method, ...args) => {
          if (typeof connection[method] !== "function") {
            return Promise.resolve({ unavailable: true });
          }
          return Promise.resolve().then(() => connection[method](...args));
        };
        const results = await Promise.allSettled([
          safeCall("getHealth"),
          safeCall("getSlot", "confirmed"),
          safeCall("getBlockHeight", "confirmed"),
          safeCall("getEpochInfo", "confirmed"),
          safeCall("getGenesisHash"),
          safeCall("getRecentPerformanceSamples", 1),
          safeCall("getClusterNodes"),
          safeCall("getVoteAccounts", "confirmed"),
        ]);
        const [healthR, slotR, heightR, epochR, genesisR, perfR, nodesR, votesR] = results;
        if (healthR.status === "fulfilled" && healthR.value === "ok") status = "ok";
        if (slotR.status === "fulfilled" && Number.isSafeInteger(slotR.value)) slot = slotR.value;
        if (heightR.status === "fulfilled" && Number.isSafeInteger(heightR.value)) {
          blockHeight = heightR.value;
        }
        if (epochR.status === "fulfilled" && epochR.value) {
          epoch = epochR.value.epoch ?? null;
          slotIndex = epochR.value.slotIndex ?? null;
          slotsInEpoch = epochR.value.slotsInEpoch ?? null;
        }
        if (genesisR.status === "fulfilled") genesisHash = genesisR.value ?? null;
        if (perfR.status === "fulfilled" && Array.isArray(perfR.value) && perfR.value.length) {
          const sample = perfR.value[perfR.value.length - 1];
          const seconds = Number(sample.samplePeriodSecs) || 1;
          tps = Math.round((Number(sample.numTransactions) / seconds) * 100) / 100;
        }
        if (nodesR.status === "fulfilled" && Array.isArray(nodesR.value)) {
          if (nodesR.value.length > 0) validatorCount = nodesR.value.length;
          const node = nodesR.value.find((entry) => entry?.shredVersion !== undefined);
          if (node?.shredVersion !== undefined && node.shredVersion !== null) {
            shredVersion = node.shredVersion;
          }
        }
        if (
          (validatorCount === null || validatorCount === 0) &&
          votesR.status === "fulfilled" &&
          votesR.value &&
          (Array.isArray(votesR.value.current) || Array.isArray(votesR.value.delinquent))
        ) {
          const activeVotes =
            (votesR.value.current?.length ?? 0) + (votesR.value.delinquent?.length ?? 0);
          if (activeVotes > 0) validatorCount = activeVotes;
        }
        if (slot !== null) {
          status = "ok";
          if (!validatorCount) validatorCount = 1;
        }
      }
      const rawHost = req.get("host") || "";
      const isLoopback = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(rawHost);
      const reqOrigin = rawHost && !isLoopback ? `${req.protocol}://${rawHost}` : "";
      const resolvedPublicRpc =
        PUBLIC_RPC_URL ||
        (PUBLIC_BASE_URL
          ? `${PUBLIC_BASE_URL.replace(/\/+$/, "")}/rpc`
          : reqOrigin
            ? `${reqOrigin}/rpc`
            : "/rpc");
      let bridgeStatus = null;
      try {
        bridgeStatus = await bridge.bridgeStatus();
      } catch {
        bridgeStatus = null;
      }
      let marketTotals = null;
      try {
        marketTotals = await markets.getConfigSnapshot();
      } catch {
        marketTotals = null;
      }
      res.json({
        status,
        slot,
        blockHeight,
        epoch,
        slotIndex,
        slotsInEpoch,
        genesisHash,
        shredVersion,
        tps,
        validatorCount,
        rpcUrl: resolvedPublicRpc,
        bridgeVaultEdge: bridgeStatus?.availableNativeEdge ?? null,
        totalFeesBurnedEdge: marketTotals?.totalFeesBurnedEdge ?? 0,
        totalFeesCollectedEdge: marketTotals?.totalFeesCollectedEdge ?? 0,
        totalMarkets: marketTotals?.totalMarkets ?? 0,
        totalVolumeEdge: marketTotals?.totalVolumeEdge ?? 0,
        mainnetMint: bridgeStatus?.mainnetMint ?? null,
        bridgeProgramId:
          bridgeStatus?.bridgeProgramId ?? (resolveBridgeProgramId() || null),
        ammProgramId: markets.ammProgramId ?? (resolveAmmProgramId() || null),
        escrowProgramId: schedules.escrowProgramId ?? null,
      });
    }),
  );

  /* ---------------- bridge ---------------- */

  app.get(
    "/api/bridge/status",
    wrap(async (_req, res) => {
      res.json(await bridge.bridgeStatus());
    }),
  );

  app.post(
    "/api/bridge/mainnet-rpc",
    bridgeLimiter,
    wrap(async (req, res) => {
      const payload = req.body;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw httpError(400, "JSON-RPC object required");
      }
      const { id = 1, method, params } = payload;
      const upstream = options.mainnetRpcUrl ?? MAINNET_RPC_URL;
      if (method === "getSignatureStatuses") {
        if (
          !Array.isArray(params) ||
          !Array.isArray(params[0]) ||
          params[0].length !== 1 ||
          typeof params[0][0] !== "string" ||
          !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(params[0][0])
        ) {
          throw httpError(400, "getSignatureStatuses requires exactly 1 valid signature");
        }
      } else if (method === "sendTransaction") {
        if (!Array.isArray(params) || typeof params[0] !== "string" || params[0].length > 8192) {
          throw httpError(400, "sendTransaction requires base64 transaction");
        }
        let tx;
        try {
          tx = Transaction.from(Buffer.from(params[0], "base64"));
        } catch {
          throw httpError(400, "invalid Solana transaction");
        }
        const memos = tx.instructions.filter((ix) => ix.programId.equals(MEMO_PROGRAM_ID));
        if (memos.length !== 1) {
          throw httpError(403, "only $PQSOL bridge deposit transactions may use this relay");
        }
        parseDepositMemo(memos[0].data);
        const expectedMint = options.mainnetMint ?? EDGE_MAINNET_MINT;
        const expectedVault = options.mainnetVault ?? MAINNET_BRIDGE_VAULT;
        const transferOk = tx.instructions.some((ix) => {
          if (!ix.programId.equals(TOKEN_PROGRAM_ID)) return false;
          if (ix.data.length !== 10 || ix.data[0] !== 12 || ix.data[9] !== 6) return false;
          if (ix.keys.length < 4) return false;
          if (expectedMint && !ix.keys[1].pubkey.equals(new PublicKey(expectedMint))) return false;
          if (expectedVault && !ix.keys[2].pubkey.equals(new PublicKey(expectedVault))) return false;
          return true;
        });
        if (!transferOk) {
          throw httpError(403, "transaction is not a valid $PQSOL bridge deposit");
        }
      } else {
        throw httpError(403, `method ${String(method)} is not allowed on bridge mainnet relay`);
      }

      const upstreamRes = await fetch(upstream, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(rpcTimeoutMs),
      });
      const text = await upstreamRes.text();
      res.status(upstreamRes.status).type("application/json").send(text);
    }),
  );

  app.post(
    "/api/bridge/prepare-deposit",
    bridgeLimiter,
    wrap(async (req, res) => {
      const result = await bridge.prepareDeposit(req.body ?? {});
      res.json(result);
    }),
  );

  app.post(
    "/api/bridge/redeem",
    bridgeLimiter,
    wrap(async (req, res) => {
      const result = await bridge.redeemDeposit(req.body ?? {});
      res.json(result);
    }),
  );

  app.post(
    "/api/bridge/return",
    bridgeLimiter,
    wrap(async (req, res) => {
      const result = await bridge.returnToMainnet(req.body ?? {});
      res.json(result);
    }),
  );

  app.get("/api/bridge/history", (req, res, next) => {
    try {
      const address =
        typeof req.query.address === "string" && req.query.address.trim()
          ? req.query.address.trim()
          : null;
      const limit = Number.parseInt(req.query.limit, 10);
      const transfers = bridge.history({
        address,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      res.json({ transfers });
    } catch (err) {
      next(err);
    }
  });

  /* ---------------- markets + metadata ---------------- */

  app.get(
    "/api/markets",
    wrap(async (_req, res) => {
      res.json(await markets.getMarkets());
    }),
  );

  app.post(
    "/api/markets/metadata",
    metadataLimiter,
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const apiBaseUrl =
        process.env.PUBLIC_API_URL ||
        process.env.PUBLIC_BASE_URL ||
        `${req.protocol}://${req.get("host")}`;
      const result = markets.registerTokenMetadata({
        name: body.name,
        symbol: body.symbol,
        description: body.description,
        imageDataUri: body.imageDataUri ?? body.image,
        apiBaseUrl,
      });
      res.status(201).json(result);
    }),
  );

  app.get(
    "/api/markets/:mint",
    wrap(async (req, res) => {
      res.json(await markets.getMarket(req.params.mint));
    }),
  );

  app.get("/api/metadata/:id/image.webp", (req, res, next) => {
    try {
      const { bytes } = markets.getMetadataImage(req.params.id);
      res.set("content-type", "image/webp");
      res.set("cache-control", "public, max-age=31536000, immutable");
      res.send(bytes);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/metadata/:file", (req, res, next) => {
    try {
      const file = req.params.file;
      if (!file.endsWith(".json")) {
        return res.status(404).json({ error: "metadata not found" });
      }
      const id = file.slice(0, -".json".length);
      const { document } = markets.getMetadataDocument(id);
      res.set("cache-control", "public, max-age=31536000, immutable");
      return res.json(document);
    } catch (err) {
      return next(err);
    }
  });

  /* ---------------- explorer ---------------- */

  app.get(
    "/api/explorer/recent",
    wrap(async (_req, res) => {
      res.json(await explorer.getRecent());
    }),
  );

  app.get(
    "/api/explorer/tx/:sig",
    wrap(async (req, res) => {
      res.json(await explorer.getTransaction(req.params.sig));
    }),
  );

  app.get(
    "/api/explorer/address/:addr",
    wrap(async (req, res) => {
      res.json(await explorer.getAddress(req.params.addr));
    }),
  );

  /* ---------------- schedules (edge-escrow) ---------------- */

  app.get(
    "/api/schedules",
    wrap(async (req, res) => {
      const address =
        typeof req.query.address === "string" && req.query.address.trim()
          ? req.query.address.trim()
          : null;
      const status =
        typeof req.query.status === "string" && req.query.status.trim()
          ? req.query.status.trim()
          : null;
      const force = req.query.refresh === "1" || req.query.force === "1";
      res.json(await schedules.listSchedules({ address, status, force }));
    }),
  );

  app.get(
    "/api/schedules/:escrow",
    wrap(async (req, res) => {
      res.json(await schedules.getSchedule(req.params.escrow));
    }),
  );

  /* ---------------- browser SDK ---------------- */

  const web3Bundle = solanaWeb3BundlePath();
  app.get("/api/solana-web3.js", (_req, res) => {
    if (!fs.existsSync(web3Bundle) || !fs.statSync(web3Bundle).isFile()) {
      return res.status(404).type("text").send("Not found");
    }
    res.set("cache-control", "public, max-age=31536000, immutable");
    return res.sendFile(web3Bundle);
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "unknown API endpoint" });
  });

  /* ---------------- static frontend + clean URLs ---------------- */

  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path.length > 1 && req.path.endsWith("/")) {
      const canonical = req.path.replace(/\/+$/, "");
      if (canonical) return res.redirect(301, canonical);
    }
    return next();
  });

  app.get("/coin/:mint", (req, res) => {
    if (!SEGMENT_PATTERN.test(req.params.mint)) {
      return res.status(404).type("text").send("Not found");
    }
    return sendWebFile(res, "coin.html");
  });

  app.get("/explorer/tx/:sig", (req, res) => {
    if (!SEGMENT_PATTERN.test(req.params.sig)) {
      return res.status(404).type("text").send("Not found");
    }
    return sendWebFile(res, "explorer.html");
  });

  app.get("/explorer/address/:addr", (req, res) => {
    if (!SEGMENT_PATTERN.test(req.params.addr)) {
      return res.status(404).type("text").send("Not found");
    }
    return sendWebFile(res, "explorer.html");
  });

  for (const [route, filename] of WEB_PAGES) {
    app.get(route, (_req, res) => sendWebFile(res, filename));
  }

  // Static assets (styles/scripts/images) from WEB_DIR.
  app.use(
    express.static(WEB_DIR, {
      index: false,
      dotfiles: "deny",
      fallthrough: true,
    }),
  );

  app.get("*", (_req, res) => {
    res.status(404).type("text").send("Not found");
  });

  app.use((err, _req, res, _next) => {
    let status = Number.isInteger(err?.status) ? err.status : 500;
    if (err?.type === "entity.too.large") status = 413;
    if (err?.type === "entity.parse.failed") status = 400;
    const message =
      status >= 500
        ? "internal server error"
        : err?.message || "request failed";
    if (status >= 500) {
      console.error(`[server:error] status=${status} ${err?.message || ""}`);
    }
    if (res.headersSent) return;
    res.status(status).json({ error: message });
  });

  return app;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const app = createApp();
  const server = app.listen(PORT, HOST, () => {
    console.log(`PQSOL L1 backend listening on http://${HOST}:${PORT}`);
    console.log(`mainnet mode: ${SIMULATE_MAINNET ? "SIMULATE" : "LIVE"} | RPC proxy -> ${EDGENET_RPC_URL}`);
  });
  const shutdown = (signal) => {
    console.log(`received ${signal}, shutting down`);
    server.close(() => {
      closeDb();
      process.exit(0);
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

