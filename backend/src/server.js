import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  API_RATE_LIMIT_MAX,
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
  NAMES_RATE_LIMIT_MAX,
  PORT,
  PUBLIC_API_URL,
  PUBLIC_BASE_URL,
  PUBLIC_RPC_URL,
  RATE_LIMIT_WINDOW_MS,
  RPC_STATUS_TIMEOUT_MS,
  RPC_TIMEOUT_MS,
  SIMULATE_MAINNET,
  STAKING_RATE_LIMIT_MAX,
  WEB_DIR,
  resolveAmmProgramId,
  resolveBridgeProgramId,
  resolveEscrowProgramId,
  resolveNamesProgramId,
  resolveSquadsProgramId,
  resolveStakePoolProgramId,
  MAINNET_PQ_VAULT_PROGRAM_ID,
} from "./config.js";
import { closeDb, getDb } from "./db.js";
import {
  MEMO_PROGRAM_ID,
  MIN_BRIDGE_SPL_RAW,
  bridgeProgramsInfo,
  createBridgeService,
  parseDepositMemo,
} from "./bridge.js";
import { createMarketsService } from "./markets.js";
import { createExplorerService } from "./explorer.js";
import { createSchedulesService } from "./schedules.js";
import { createNamesService } from "./names.js";
import { createStakingService, STAKE_PROGRAM_ID } from "./staking.js";
import { createPumpPqRouter } from "./pump-pq.js";
import {
  createPumpCalloutsHub,
  createPumpSocialRouter,
} from "./pump-social.js";
import { createSquadsRouter } from "./squads.js";
import { createStreamsRouter } from "./streams.js";
import { createSnsPqRouter } from "./sns-pq.js";
import { createStakePoolRouter } from "./stake-pool.js";
import {
  attachPqFirehoseWs,
  createPqMetricsRouter,
} from "./pq-metrics.js";
import { createPqWalletRouter } from "./pq-wallet-sdk.js";
import { createRpcProxyRouter } from "./rpc-proxy.js";
import { attachRpcWsProxy } from "./ws-proxy.js";
import { createRateLimit } from "./rate-limit.js";
import {
  BRIDGED_TOKEN_DISCRIMINATOR,
  BRIDGED_TOKEN_SIZE,
  buildReturnSplToMainnetInstruction,
  decodeBridgedTokenConfig,
  decodeGuardianSet,
  deriveGuardianSetPda,
} from "./programs.js";
import { base58Encode, createConnection, httpError, readTextCapped, withAgave5ProgramAccounts, wrap } from "./util.js";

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
  ["/ecosystem", "ecosystem.html"],
  ["/ecosystem.html", "ecosystem.html"],
  ["/docs", "docs.html"],
  ["/docs.html", "docs.html"],
  ["/names", "names.html"],
  ["/names.html", "names.html"],
  ["/stake", "stake.html"],
  ["/stake.html", "stake.html"],
  ["/squads", "squads.html"],
  ["/squads.html", "squads.html"],
  ["/multisig", "squads.html"],
]);

const SUBDOMAIN_ROOT_PAGE = new Map([
  ["lattice", "wallet.html"],
  ["torus", "bridge.html"],
  ["locus", "launchpad.html"],
  ["basis", "markets.html"],
  ["latch", "schedules.html"],
  ["stake", "stake.html"],
  ["squads", "squads.html"],
  ["pqns", "names.html"],
  ["pqscan", "explorer.html"],
  ["pqnode", "network.html"],
  ["docs", "docs.html"],
]);

function resolveSubdomainPage(req) {
  const rawHost = String(req.hostname || req.get("host") || "")
    .toLowerCase()
    .replace(/:\d+$/, "");
  const match = rawHost.match(/^([a-z0-9-]+)\.pqsol\.xyz$/);
  if (!match) return null;
  return SUBDOMAIN_ROOT_PAGE.get(match[1]) || null;
}

const SUBDOMAIN_LEGACY_PATHS = new Map([
  ["lattice.pqsol.xyz", new Set(["/wallet", "/wallet.html"])],
  ["torus.pqsol.xyz", new Set(["/bridge", "/bridge.html"])],
  ["stake.pqsol.xyz", new Set(["/stake", "/stake.html"])],
  ["pqns.pqsol.xyz", new Set(["/names", "/names.html"])],
  ["basis.pqsol.xyz", new Set(["/markets", "/markets.html"])],
  ["locus.pqsol.xyz", new Set(["/launchpad", "/launchpad.html"])],
  ["latch.pqsol.xyz", new Set(["/schedules", "/schedules.html"])],
  ["pqscan.pqsol.xyz", new Set(["/explorer", "/explorer.html"])],
  ["pqnode.pqsol.xyz", new Set(["/network", "/network.html"])],
]);

function canonicalHostForPagePath(pathname) {
  const p = String(pathname || "/");
  if (p === "/ecosystem" || p === "/ecosystem.html" || p === "/squads" || p === "/multisig") return "pqsol.xyz";
  if (p === "/wallet" || p === "/wallet.html") return "lattice.pqsol.xyz";
  if (p === "/bridge" || p === "/bridge.html") return "torus.pqsol.xyz";
  if (p === "/stake" || p === "/stake.html") return "stake.pqsol.xyz";
  if (p === "/names" || p === "/names.html") return "pqns.pqsol.xyz";
  if (p === "/markets" || p === "/markets.html" || p === "/coin" || p.startsWith("/coin/")) return "basis.pqsol.xyz";
  if (p === "/launchpad" || p === "/launchpad.html") return "locus.pqsol.xyz";
  if (p === "/schedules" || p === "/schedules.html") return "latch.pqsol.xyz";
  if (p === "/explorer" || p === "/explorer.html" || p.startsWith("/explorer/")) return "pqscan.pqsol.xyz";
  if (p === "/network" || p === "/network.html") return "pqnode.pqsol.xyz";
  if (p === "/docs" || p === "/docs.html" || p.startsWith("/docs/")) return "docs.pqsol.xyz";
  return null;
}

const SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAINNET_RELAY_MAX_BYTES = 1024 * 1024;
const FORCED_REFRESH_MIN_INTERVAL_MS = 5_000;
const BRIDGE_DEPOSIT_IXS = new Set([
  TOKEN_PROGRAM_ID.toBase58(),
  MEMO_PROGRAM_ID.toBase58(),
  ComputeBudgetProgram.programId.toBase58(),
]);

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

  const pqSuiteDb = options.initDb !== false ? getDb() : options.db ?? null;
  const pumpCalloutsHub =
    options.pumpCalloutsHub ?? createPumpCalloutsHub({ db: pqSuiteDb });
  const pqProgramIds = {
    bridge: resolveBridgeProgramId() || undefined,
    amm: resolveAmmProgramId() || undefined,
    escrow: resolveEscrowProgramId() || undefined,
    names: resolveNamesProgramId() || undefined,
    squads: resolveSquadsProgramId() || undefined,
    stakePool: resolveStakePoolProgramId() || undefined,
    mainnetVault: MAINNET_PQ_VAULT_PROGRAM_ID || undefined,
  };
  const pqSuiteRpc =
    options.pqSuiteConnection ??
    withAgave5ProgramAccounts(
      createConnection(rpcUrl, {
        commitment: "confirmed",
        timeoutMs: rpcTimeoutMs,
      }),
      { timeoutMs: rpcTimeoutMs, db: pqSuiteDb },
    );
  const trackedPrograms = new Set(Object.values(pqProgramIds).filter(Boolean));

  const bridge =
    options.bridgeService ??
    createBridgeService({ simulateMainnet, edgenetRpcUrl: rpcUrl, rpcTimeoutMs });
  const markets =
    options.marketsService ??
    createMarketsService({
      cacheTtlMs: MARKETS_CACHE_TTL_MS,
      rpcTimeoutMs,
      onCallout: (ev) => pumpCalloutsHub.emitCallout(ev),
    });
  const staking =
    options.stakingService ??
    createStakingService({
      rpcUrl,
      db: options.stakingDb ?? options.db,
      deployInfo: options.deployInfo,
      rpcTimeoutMs,
    });
  const explorer =
    options.explorerService ??
    createExplorerService({
      cacheTtlMs: EXPLORER_CACHE_TTL_MS,
      rpcTimeoutMs,
      getKnownMints: () => markets.getKnownMints(),
      onTransactionArchived: (summary) => {
        if (!summary || summary.err) return;
        const accounts = Array.isArray(summary.accounts) ? summary.accounts : [];
        if (typeof pqSuiteRpc.recordProgramAccounts === "function") {
          for (const pid of trackedPrograms) {
            if (accounts.includes(pid)) {
              pqSuiteRpc.recordProgramAccounts(pid, accounts);
            }
          }
        }
        if (!accounts.includes(STAKE_PROGRAM_ID)) return;
        if (typeof staking.indexStakeCandidates === "function") {
          return staking.indexStakeCandidates(accounts);
        }
      },
    });
  const schedules =
    options.schedulesService ??
    createSchedulesService({ rpcUrl, rpcTimeoutMs });
  const names =
    options.namesService ??
    createNamesService({
      connection:
        options.namesConnection ??
        createConnection(rpcUrl, {
          commitment: "confirmed",
          timeoutMs: rpcTimeoutMs,
        }),
      namesProgramId: options.namesProgramId,
      db: options.namesDb,
      rpcTimeoutMs,
    });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");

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
  const apiReadLimiter = createRateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: API_RATE_LIMIT_MAX,
  });
  const namesIndexLimiter = createRateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: NAMES_RATE_LIMIT_MAX,
  });
  const stakingIndexLimiter = createRateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: STAKING_RATE_LIMIT_MAX,
  });
  let lastForcedSchedulesRefreshAt = 0;

  /* ---------------- transparency ---------------- */

  app.get("/bridge-programs.json", (_req, res) => {
    res.json({ ...bridgeProgramsInfo(), ecosystemFeeLoop: staking.ecosystemFeeLoop });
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
      let bootstrapValidator = null;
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
          const node = nodesR.value.find((entry) => entry?.shredVersion !== undefined) || nodesR.value[0];
          if (node?.shredVersion !== undefined && node.shredVersion !== null) {
            shredVersion = node.shredVersion;
          }
          if (node?.pubkey) {
            bootstrapValidator = node.pubkey;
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
      const publicOrigin = (PUBLIC_BASE_URL || reqOrigin || "").replace(/\/+$/, "");
      let gossipHost = null;
      if (publicOrigin) {
        try {
          gossipHost = new URL(publicOrigin).hostname;
        } catch {
          gossipHost = null;
        }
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
        bootstrapValidator,
        gossipEntrypoint: gossipHost ? `${gossipHost}:8201` : null,
        snapshotUrl: publicOrigin ? `${publicOrigin}/snapshot.tar.bz2` : null,
        genesisUrl: publicOrigin ? `${publicOrigin}/genesis.tar.bz2` : null,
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
        namesProgramId:
          names.programId ?? (resolveNamesProgramId() || null),
        ecosystemFeeLoop: staking.ecosystemFeeLoop,
        pqConsensusFinality: (() => {
          const certPath =
            process.env.PQSOL_PQ_FINALITY_CERT_PATH ||
            "/var/lib/edgenet-l1/pq-finality-cert.json";
          try {
            return JSON.parse(fs.readFileSync(certPath, "utf8"));
          } catch {
            return null;
          }
        })(),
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

  app.get(
    "/api/bridge/assets",
    apiReadLimiter,
    wrap(async (_req, res) => {
      const pid = pqProgramIds.bridge;
      const assets = [
        {
          symbol: "PQSOL",
          kind: "native",
          mainnetMint: EDGE_MAINNET_MINT || null,
          edgenetMint: "native",
          decimalsMainnet: 6,
          decimalsEdgenet: 9,
          ratio: "1:1",
          active: true,
        },
      ];
      if (pid && typeof pqSuiteRpc.getProgramAccounts === "function") {
        try {
          const rows = await pqSuiteRpc.getProgramAccounts(new PublicKey(pid), {
            filters: [
              { dataSize: BRIDGED_TOKEN_SIZE },
              { memcmp: { offset: 0, bytes: base58Encode(BRIDGED_TOKEN_DISCRIMINATOR) } },
            ],
          });
          for (const row of rows || []) {
            try {
              const dec = decodeBridgedTokenConfig(row.account?.data);
              assets.push({
                kind: "spl",
                configPda: row.pubkey?.toBase58?.() || String(row.pubkey),
                mainnetMint: dec.mainnetMint,
                edgenetMint: dec.edgenetMint,
                decimalsMainnet: dec.decimals,
                decimalsEdgenet: dec.decimals,
                maxAmountRaw: dec.maxAmountRaw.toString(),
                totalReleasedRaw: dec.totalReleasedRaw.toString(),
                totalReturnedRaw: dec.totalReturnedRaw.toString(),
                releaseCount: dec.releaseCount.toString(),
                paused: dec.paused,
                active: !dec.paused,
              });
            } catch {}
          }
        } catch {}
      }
      res.json({ programId: pid || null, count: assets.length, assets });
    }),
  );

  app.get(
    "/api/bridge/guardians",
    apiReadLimiter,
    wrap(async (_req, res) => {
      const pid = pqProgramIds.bridge;
      if (!pid) {
        return res.json({ configured: false, mode: "2-of-2", threshold: 2, count: 2, guardians: [] });
      }
      const pda = deriveGuardianSetPda(pid);
      let decoded = null;
      try {
        const info = await pqSuiteRpc.getAccountInfo(pda, "confirmed");
        if (info?.data) decoded = decodeGuardianSet(info.data);
      } catch {}
      if (!decoded) {
        const st = await bridge.bridgeStatus().catch(() => null);
        return res.json({
          programId: pid,
          guardianSetPda: pda.toBase58(),
          configured: false,
          mode: "2-of-2 ML-DSA-44 + 2-of-2 XMSS-SHA256",
          threshold: 2,
          count: 2,
          maxGuardians: 7,
          guardians: [st?.authority, st?.cosigner].filter(Boolean),
        });
      }
      return res.json({
        programId: pid,
        guardianSetPda: pda.toBase58(),
        configured: true,
        mode: `${decoded.threshold}-of-${decoded.count} ML-DSA-44 Guardians`,
        setIndex: decoded.setIndex,
        threshold: decoded.threshold,
        count: decoded.count,
        maxGuardians: 7,
        guardians: decoded.guardians,
      });
    }),
  );

  app.post(
    "/api/bridge/build/return-spl",
    bridgeLimiter,
    wrap(async (req, res) => {
      const pid = pqProgramIds.bridge;
      if (!pid) throw httpError(503, "edge-bridge program id not configured");
      const body = req.body ?? {};
      const ix = buildReturnSplToMainnetInstruction({ programId: pid, ...body });
      res.json({
        action: "return-spl",
        tag: 7,
        instruction: {
          programId: ix.programId.toBase58(),
          keys: ix.keys.map((k) => ({
            pubkey: k.pubkey.toBase58(),
            isSigner: k.isSigner,
            isWritable: k.isWritable,
          })),
          dataBase64: Buffer.from(ix.data).toString("base64"),
        },
      });
    }),
  );

  app.post(
    "/api/bridge/mainnet-rpc",
    bridgeLimiter,
    (_req, res, next) => {
      res.set("X-Content-Type-Options", "nosniff");
      next();
    },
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
        if (
          tx.instructions.some(
            (ix) => !BRIDGE_DEPOSIT_IXS.has(ix.programId.toBase58()),
          )
        ) {
          throw httpError(
            403,
            "only $PQSOL bridge deposit transactions may use this relay",
          );
        }
        const expectedMint = options.mainnetMint ?? EDGE_MAINNET_MINT;
        const expectedVault = options.mainnetVault ?? MAINNET_BRIDGE_VAULT;
        if (!simulateMainnet && (!expectedMint || !expectedVault)) {
          throw httpError(503, "mainnet bridge mint/vault is not configured");
        }
        let expectedMintKey = null;
        let expectedVaultKey = null;
        try {
          expectedMintKey = expectedMint ? new PublicKey(expectedMint) : null;
          expectedVaultKey = expectedVault ? new PublicKey(expectedVault) : null;
        } catch {
          throw httpError(503, "mainnet bridge mint/vault is misconfigured");
        }
        let transferCount = 0;
        for (const ix of tx.instructions) {
          if (!ix.programId.equals(TOKEN_PROGRAM_ID)) continue;
          if (ix.data.length !== 10 || ix.data[0] !== 12 || ix.data[9] !== 6) {
            throw httpError(403, "only TransferChecked token instructions are allowed");
          }
          if (ix.keys.length < 4) {
            throw httpError(403, "transaction is not a valid $PQSOL bridge deposit");
          }
          if (ix.data.readBigUInt64LE(1) < MIN_BRIDGE_SPL_RAW) {
            throw httpError(403, "bridge deposit is below the 1 PQSOL minimum");
          }
          if (expectedMintKey && !ix.keys[1].pubkey.equals(expectedMintKey)) {
            throw httpError(403, "transaction is not a valid $PQSOL bridge deposit");
          }
          if (expectedVaultKey && !ix.keys[2].pubkey.equals(expectedVaultKey)) {
            throw httpError(403, "transaction is not a valid $PQSOL bridge deposit");
          }
          transferCount += 1;
        }
        if (transferCount < 1) {
          throw httpError(403, "transaction is not a valid $PQSOL bridge deposit");
        }
      } else {
        throw httpError(403, `method ${String(method)} is not allowed on bridge mainnet relay`);
      }

      const forwardParams =
        method === "sendTransaction"
          ? [
              params[0],
              {
                encoding: "base64",
                skipPreflight: false,
                preflightCommitment: "confirmed",
              },
            ]
          : params;
      const upstreamRes = await fetch(upstream, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: forwardParams }),
        signal: AbortSignal.timeout(rpcTimeoutMs),
      });
      let text;
      try {
        text = await readTextCapped(
          upstreamRes,
          MAINNET_RELAY_MAX_BYTES,
          "upstream response too large",
        );
      } catch (err) {
        res.set("Content-Type", "application/json");
        res.set("X-Content-Type-Options", "nosniff");
        return res.status(502).send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32000,
              message: err?.tooLarge
                ? "upstream response too large"
                : "upstream response unreadable",
            },
          }),
        );
      }
      res.status(upstreamRes.status);
      res.set("Content-Type", "application/json");
      res.set("X-Content-Type-Options", "nosniff");
      res.send(text);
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
        PUBLIC_API_URL ||
        PUBLIC_BASE_URL ||
        `${req.protocol}://${req.get("host")}`;
      const result = markets.registerTokenMetadata({
        name: body.name,
        symbol: body.symbol,
        description: body.description,
        imageDataUri: body.imageDataUri ?? body.image,
        twitter: body.twitter,
        telegram: body.telegram,
        website: body.website,
        creatorFeeBps: body.creatorFeeBps,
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
    apiReadLimiter,
    wrap(async (_req, res) => {
      res.json(await explorer.getRecent());
    }),
  );

  app.get(
    "/api/explorer/block/:slot",
    apiReadLimiter,
    wrap(async (req, res) => {
      res.json(await explorer.getBlock(req.params.slot));
    }),
  );

  app.get(
    "/api/explorer/tx/:sig",
    apiReadLimiter,
    wrap(async (req, res) => {
      res.json(await explorer.getTransaction(req.params.sig));
    }),
  );

  app.get(
    "/api/explorer/address/:addr",
    apiReadLimiter,
    wrap(async (req, res) => {
      res.json(await explorer.getAddress(req.params.addr));
    }),
  );

  app.get(
    "/api/pq/recent",
    wrap(async (req, res) => {
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
      const transactions =
        typeof explorer.listArchivedPqTransactions === "function"
          ? explorer.listArchivedPqTransactions({ limit })
          : [];
      res.json({ transactions });
    }),
  );

  app.locals.explorer = explorer;

  /* ---------------- schedules (edge-escrow) ---------------- */

  app.get(
    "/api/schedules",
    apiReadLimiter,
    wrap(async (req, res) => {
      const address =
        typeof req.query.address === "string" && req.query.address.trim()
          ? req.query.address.trim()
          : null;
      const status =
        typeof req.query.status === "string" && req.query.status.trim()
          ? req.query.status.trim()
          : null;
      const wantsForce = req.query.refresh === "1" || req.query.force === "1";
      const nowMs = Date.now();
      const force =
        wantsForce &&
        nowMs - lastForcedSchedulesRefreshAt >= FORCED_REFRESH_MIN_INTERVAL_MS;
      if (force) lastForcedSchedulesRefreshAt = nowMs;
      res.json(await schedules.listSchedules({ address, status, force }));
    }),
  );

  app.get(
    "/api/schedules/:escrow",
    wrap(async (req, res) => {
      res.json(await schedules.getSchedule(req.params.escrow));
    }),
  );

  /* ---------------- .pq names (edge-names) ---------------- */

  app.get(
    "/api/names",
    apiReadLimiter,
    wrap(async (_req, res) => {
      res.json(await names.getOverview());
    }),
  );

  app.get(
    "/api/names/resolve/:name",
    apiReadLimiter,
    wrap(async (req, res) => {
      res.json(await names.resolveName(req.params.name));
    }),
  );

  app.get(
    "/api/names/reverse/:address",
    apiReadLimiter,
    wrap(async (req, res) => {
      res.json(await names.reverseResolve(req.params.address));
    }),
  );

  app.post(
    "/api/names/index",
    namesIndexLimiter,
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const rawName = body.name;
      if (typeof rawName !== "string" || !rawName.trim()) {
        throw httpError(400, "name is required");
      }
      const indexed = await names.recordRegistration(rawName);
      if (indexed.available) {
        throw httpError(404, "name is not registered on-chain");
      }
      res.json({ ...indexed, indexed: true });
    }),
  );

  app.locals.names = names;

  /* ---------------- staking + ecosystem fee loop ---------------- */

  app.get(
    "/api/staking",
    apiReadLimiter,
    wrap(async (_req, res) => {
      res.json(await staking.getOverview());
    }),
  );

  app.get(
    "/api/staking/accounts/:address",
    apiReadLimiter,
    wrap(async (req, res) => {
      res.json(await staking.listStakesForWallet(req.params.address));
    }),
  );

  app.post(
    "/api/staking/index",
    stakingIndexLimiter,
    wrap(async (req, res) => {
      const body = req.body ?? {};
      const stakeAccount =
        typeof body.stakeAccount === "string" ? body.stakeAccount.trim() : "";
      if (!stakeAccount) throw httpError(400, "stakeAccount is required");
      res.json(await staking.indexStakeAccount(stakeAccount));
    }),
  );

  app.locals.staking = staking;

  /* ---------------- PQ Protocol Suite APIs (Pump/PumpSwap, Squads, Streamflow, SNS, StakePool, Metrics, Wallet) ---------------- */

  app.locals.pumpCalloutsHub = pumpCalloutsHub;
  app.locals.pqSuiteRpc = pqSuiteRpc;
  app.locals.pqProgramIds = pqProgramIds;

  app.use(
    createPumpPqRouter({
      rpc: pqSuiteRpc,
      db: pqSuiteDb,
      ammProgramId: pqProgramIds.amm,
    }),
  );
  app.use(
    createPumpSocialRouter({
      rpc: pqSuiteRpc,
      db: pqSuiteDb,
      ammProgramId: pqProgramIds.amm,
      namesProgramId: pqProgramIds.names,
      calloutsHub: pumpCalloutsHub,
      listMarkets: async () => (await markets.getMarkets()).markets,
    }),
  );
  app.use(
    createSquadsRouter({
      rpc: pqSuiteRpc,
      programId: pqProgramIds.squads,
      db: pqSuiteDb,
    }),
  );
  app.use(
    createStreamsRouter({
      rpc: pqSuiteRpc,
      programId: pqProgramIds.escrow,
      rpcTimeoutMs,
    }),
  );
  app.use(
    createSnsPqRouter({
      rpc: pqSuiteRpc,
      programId: pqProgramIds.names,
    }),
  );
  app.use(
    createStakePoolRouter({
      rpc: pqSuiteRpc,
      programId: pqProgramIds.stakePool,
    }),
  );
  app.use(
    createPqMetricsRouter({
      rpc: pqSuiteRpc,
      programIds: pqProgramIds,
      db: pqSuiteDb,
    }),
  );
  app.use(
    createPqWalletRouter({
      rpc: pqSuiteRpc,
      programIds: pqProgramIds,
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
    const rawHost = String(req.hostname || req.get("host") || "")
      .toLowerCase()
      .replace(/:\d+$/, "");
    if (rawHost.endsWith(".pqsol.xyz")) {
      const expectedHost = canonicalHostForPagePath(req.path);
      if (expectedHost && expectedHost !== rawHost) {
        const qsIdx = req.originalUrl.indexOf("?");
        const qs = qsIdx >= 0 ? req.originalUrl.slice(qsIdx) : "";
        const legacySet = SUBDOMAIN_LEGACY_PATHS.get(expectedHost);
        const targetPath = legacySet && legacySet.has(req.path) ? "/" : req.path;
        return res.redirect(302, `https://${expectedHost}${targetPath}${qs}`);
      }
      const ownLegacy = SUBDOMAIN_LEGACY_PATHS.get(rawHost);
      if (ownLegacy && ownLegacy.has(req.path)) {
        const qsIdx = req.originalUrl.indexOf("?");
        const qs = qsIdx >= 0 ? req.originalUrl.slice(qsIdx) : "";
        return res.redirect(302, `/${qs}`);
      }
    }
    return next();
  });

  app.get("/coin/:mint", (req, res) => {
    if (!SEGMENT_PATTERN.test(req.params.mint)) {
      return res.status(404).type("text").send("Not found");
    }
    return sendWebFile(res, "coin.html");
  });

  app.get("/claim/:airdropPda", (req, res) => {
    if (!SEGMENT_PATTERN.test(req.params.airdropPda)) {
      return res.status(404).type("text").send("Not found");
    }
    return sendWebFile(res, "schedules.html");
  });

  app.get("/explorer/tokens", (_req, res) => {
    return sendWebFile(res, "explorer.html");
  });

  app.get("/explorer/block/:slot", (req, res) => {
    if (!/^\d{1,12}$/.test(req.params.slot)) {
      return res.status(404).type("text").send("Not found");
    }
    return sendWebFile(res, "explorer.html");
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

  app.get(["/docs/:tab", "/docs/:tab/:page"], (req, res) => {
    if (!SEGMENT_PATTERN.test(req.params.tab)) {
      return res.status(404).type("text").send("Not found");
    }
    if (req.params.page && !SEGMENT_PATTERN.test(req.params.page)) {
      return res.status(404).type("text").send("Not found");
    }
    return sendWebFile(res, "docs.html");
  });

  app.get("/join.sh", (_req, res) => {
    const filePath = path.join(WEB_DIR, "join.sh");
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return res.status(404).type("text").send("Not found");
    }
    res.set("Content-Type", "text/x-shellscript; charset=utf-8");
    res.set("cache-control", "no-cache");
    return res.sendFile(filePath);
  });

  for (const [route, filename] of WEB_PAGES) {
    app.get(route, (req, res) => {
      if (route === "/" || route === "/index.html") {
        const subPage = resolveSubdomainPage(req);
        if (subPage) return sendWebFile(res, subPage);
      }
      return sendWebFile(res, filename);
    });
  }

  // Static assets (styles/scripts/images) from WEB_DIR.
  // Cache immutable fonts and ?v=-versioned assets aggressively so page navigations
  // never revalidate fonts/CSS over the network or trigger FOUT layout shifts.
  app.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") {
      if (req.path.startsWith("/assets/fonts/") && req.path.endsWith(".woff2")) {
        res.set("Cache-Control", "public, max-age=31536000, immutable");
      } else if (req.path === "/fonts.css" || req.path.startsWith("/assets/")) {
        res.set("Cache-Control", "public, max-age=86400");
      } else if (typeof req.query.v === "string" && req.query.v.length > 0 && /\.(css|js)$/.test(req.path)) {
        res.set("Cache-Control", "public, max-age=31536000, immutable");
      }
    }
    next();
  });

  app.use(
    express.static(WEB_DIR, {
      index: false,
      dotfiles: "deny",
      fallthrough: true,
      cacheControl: false,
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
  const txArchiver = app.locals.explorer?.startTxArchiver?.();
  const upstreamWsUrl =
    process.env.EDGENET_WS_URL ||
    EDGENET_RPC_URL.replace(/^http(s?):\/\//i, "ws$1://").replace(
      /:8899(\/|$)/,
      ":8900$1",
    );
  const server = app.listen(PORT, HOST, () => {
    console.log(`PQSOL L1 backend listening on http://${HOST}:${PORT}`);
    console.log(
      `mainnet mode: ${SIMULATE_MAINNET ? "SIMULATE" : "LIVE"} | RPC proxy -> ${EDGENET_RPC_URL} | WS proxy -> ${upstreamWsUrl}`,
    );
    app.locals.explorer?.syncPqArchive?.().catch(() => {});
  });
  const wsProxy = attachRpcWsProxy(server, {
    upstreamWsUrl,
    ignorePaths: ["/ws/pump", "/ws/explorer"],
  });
  const pumpWs = app.locals.pumpCalloutsHub?.attachPumpCalloutsWs?.(server);
  const explorerFirehoseWs = attachPqFirehoseWs(server, {
    rpc: app.locals.pqSuiteRpc,
    programIds: app.locals.pqProgramIds,
  });
  const archiveTimer = setInterval(() => {
    app.locals.explorer?.syncPqArchive?.().catch(() => {});
  }, 60_000);
  archiveTimer.unref?.();
  const shutdown = (signal) => {
    console.log(`received ${signal}, shutting down`);
    txArchiver?.stop?.();
    clearInterval(archiveTimer);
    wsProxy?.closeAll?.();
    pumpWs?.close?.();
    explorerFirehoseWs?.close?.();
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    server.closeAllConnections?.();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

