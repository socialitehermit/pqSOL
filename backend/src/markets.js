import crypto from "node:crypto";
import {
  AMM_DEFAULTS,
  MARKET_CONFIG_DISCRIMINATOR,
  POOL_DISCRIMINATOR,
  decodeMarketConfig,
  decodePool,
  deriveBurnSinkPda,
  deriveMarketConfigPda,
  derivePoolPda,
  deriveTreasuryPda,
  graduationProgressPct,
  parseTradeLog,
  poolMarketCapEdge,
  poolPriceEdge,
} from "./programs.js";
import {
  EDGENET_RPC_URL,
  MARKETS_CACHE_TTL_MS,
  PORT,
  PUBLIC_API_URL,
  PUBLIC_BASE_URL,
  RPC_TIMEOUT_MS,
  resolveAmmProgramId,
} from "./config.js";
import {
  base58Encode,
  createConnection,
  fetchTransactionWithV2,
  formatDecimal,
  httpError,
  requireText,
  toPublicKey,
  withTimeout,
} from "./util.js";
import {
  getDb,
  getTokenMetadata as dbGetTokenMetadata,
  insertTokenMetadata,
  insertTrade,
  listKnownMarketMints,
  listTradesForMint,
  rememberMarketMint,
} from "./db.js";

/*
 * edge-amm market indexer + native token metadata service.
 *
 * MarketConfig and all Pool accounts are read via getProgramAccounts and
 * cached for 5 seconds. Trades are indexed from EDGE_TRADE: program logs.
 */

export const MAX_IMAGE_BYTES = 75 * 1024;
export const MIN_IMAGE_DIMENSION = 32;
export const MAX_IMAGE_DIMENSION = 1024;
export const DEFAULT_DESCRIPTION =
  "Native token launched on PQSOL L1 paired with $PQSOL.";

export const TOKEN_DECIMALS = 6;
export const EDGE_DECIMALS = 9;

function edgeNumber(raw) {
  if (raw === null || raw === undefined) return 0;
  return Number(raw) / 1e9;
}

function tokenNumber(raw) {
  if (raw === null || raw === undefined) return 0;
  return Number(raw) / 1e6;
}

/* ------------------------------------------------------------------ */
/* WebP validation                                                     */
/* ------------------------------------------------------------------ */

/** Reads the canvas size from a WebP RIFF container (VP8, VP8L or VP8X). */
 export function webpDimensions(buf) {
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + size > buf.length) return null;

    if (fourcc === "VP8X") {
      if (size < 10) return null;
      return {
        width: buf.readUIntLE(data + 4, 3) + 1,
        height: buf.readUIntLE(data + 7, 3) + 1,
      };
    }
    if (fourcc === "VP8L") {
      if (size < 5 || buf[data] !== 0x2f) return null;
      const bits = buf.readUInt32LE(data + 1);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    if (fourcc === "VP8 ") {
      if (
        size < 10 ||
        buf[data + 3] !== 0x9d ||
        buf[data + 4] !== 0x01 ||
        buf[data + 5] !== 0x2a
      ) {
        return null;
      }
      return {
        width: buf.readUInt16LE(data + 6) & 0x3fff,
        height: buf.readUInt16LE(data + 8) & 0x3fff,
      };
    }
    offset = data + size + (size % 2);
  }
  return null;
}

/**
 * Validates and decodes a square WebP data URI (<= 75 KiB, 32..1024 px).
 */
export function parseWebpDataUri(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, "imageDataUri is required");
  }
  const match = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(
    value.trim(),
  );
  if (!match) {
    throw httpError(400, "image must be a base64 data:image/webp URI");
  }
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
    throw httpError(
      400,
      `image must be at most ${Math.floor(MAX_IMAGE_BYTES / 1024)} KiB`,
    );
  }
  if (
    bytes.length < 21 ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WEBP"
  ) {
    throw httpError(400, "image is not a valid WebP file");
  }
  const size = webpDimensions(bytes);
  if (!size || !size.width || !size.height) {
    throw httpError(400, "image is not a valid WebP file");
  }
  if (size.width !== size.height) {
    throw httpError(400, "image must be square");
  }
  if (size.width < MIN_IMAGE_DIMENSION || size.width > MAX_IMAGE_DIMENSION) {
    throw httpError(
      400,
      `image must be between ${MIN_IMAGE_DIMENSION} and ${MAX_IMAGE_DIMENSION} pixels square`,
    );
  }
  return { bytes, width: size.width, height: size.height };
}

/* ------------------------------------------------------------------ */
/* metadata storage                                                    */
/* ------------------------------------------------------------------ */

function imageUrlFromMetadataUri(uri) {
  if (typeof uri !== "string" || !uri.trim()) return null;
  const match = /^(.*\/api\/metadata\/[A-Za-z0-9_-]+)\.json$/.exec(uri.trim());
  if (match) return `${match[1]}/image.webp`;
  return null;
}

export function imageUrlForMarket(uri) {
  return imageUrlFromMetadataUri(uri);
}

function normalizeApiBase(apiBaseUrl) {
  const raw = String(
    apiBaseUrl || PUBLIC_API_URL || PUBLIC_BASE_URL || `http://127.0.0.1:${PORT}`,
  ).trim();
  if (!raw) throw httpError(500, "metadata base URL is not configured");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw httpError(500, "metadata base URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw httpError(500, "metadata base URL must be http(s)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw httpError(500, "metadata base URL must not carry credentials/query");
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname === "/" ? "" : pathname}`;
}

export function registerTokenMetadata(
  {
    name,
    symbol,
    description = DEFAULT_DESCRIPTION,
    imageDataUri,
    image,
    twitter = null,
    telegram = null,
    website = null,
    creatorFeeBps = null,
    apiBaseUrl = null,
    db = getDb(),
    now = () => Date.now(),
  } = {},
) {
  const cleanName = requireText(name, "name", 32);
  if (Buffer.byteLength(cleanName, "utf8") > 32) {
    throw httpError(400, "name must be at most 32 bytes");
  }
  const cleanSymbol = requireText(symbol, "symbol", 10);
  if (Buffer.byteLength(cleanSymbol, "utf8") > 10) {
    throw httpError(400, "symbol must be at most 10 bytes");
  }
  let cleanDescription = typeof description === "string" ? description.trim() : "";
  if (!cleanDescription) cleanDescription = DEFAULT_DESCRIPTION;
  if (Buffer.byteLength(cleanDescription, "utf8") > 1024) {
    throw httpError(400, "description must be at most 1024 bytes");
  }
  const cleanOptionalUrl = (v) => {
    if (typeof v !== "string") return null;
    const s = v.trim();
    if (!s || s.length > 200) return null;
    try {
      const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
      if (u.protocol !== "https:" && u.protocol !== "http:") return null;
      return u.toString();
    } catch {
      return null;
    }
  };
  const cleanTwitter = cleanOptionalUrl(twitter);
  const cleanTelegram = cleanOptionalUrl(telegram);
  const cleanWebsite = cleanOptionalUrl(website);
  const cleanCreatorFeeBps =
    creatorFeeBps !== null && creatorFeeBps !== undefined && Number.isFinite(Number(creatorFeeBps))
      ? Math.max(0, Math.min(100, Math.floor(Number(creatorFeeBps))))
      : null;

  const artwork = parseWebpDataUri(imageDataUri ?? image);
  const base = normalizeApiBase(apiBaseUrl);
  const id = crypto.randomBytes(16).toString("hex");
  const uri = `${base}/api/metadata/${id}.json`;
  const imageUrl = `${base}/api/metadata/${id}/image.webp`;
  if (Buffer.byteLength(uri, "utf8") > 128) {
    throw httpError(
      400,
      "metadata URI exceeds 128 bytes; use a shorter public base URL",
    );
  }
  const document = {
    name: cleanName,
    symbol: cleanSymbol,
    description: cleanDescription,
    image: imageUrl,
    website: cleanWebsite || PUBLIC_BASE_URL || base,
    ...(cleanTwitter ? { twitter: cleanTwitter } : {}),
    ...(cleanTelegram ? { telegram: cleanTelegram } : {}),
    ...(cleanCreatorFeeBps !== null ? { creatorFeeBps: cleanCreatorFeeBps } : {}),
    showName: true,
  };
  insertTokenMetadata(
    {
      id,
      name: cleanName,
      symbol: cleanSymbol,
      description: cleanDescription,
      uri,
      imageUrl,
      imageBytes: artwork.bytes,
      imageWidth: artwork.width,
      imageHeight: artwork.height,
      document,
      createdAt: now(),
    },
    db,
  );
  return { id, uri, imageUrl };
}

const METADATA_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function getTokenMetadataById(id, db = getDb()) {
  if (typeof id !== "string" || !METADATA_ID_PATTERN.test(id)) return null;
  return dbGetTokenMetadata(id, db);
}

export function getMetadataDocumentById(id, db = getDb()) {
  const record = getTokenMetadataById(id, db);
  if (!record) throw httpError(404, "metadata not found");
  let document;
  try {
    document = JSON.parse(record.document);
  } catch {
    throw httpError(500, "stored metadata document is unreadable");
  }
  return { record, document };
}

export function getMetadataImageById(id, db = getDb()) {
  const record = getTokenMetadataById(id, db);
  if (!record || !record.imageBytes) {
    throw httpError(404, "metadata image not found");
  }
  return { record, bytes: Buffer.from(record.imageBytes) };
}

/* ------------------------------------------------------------------ */
/* markets service                                                     */
/* ------------------------------------------------------------------ */

function fallbackMarketConfig() {
  return {
    authority: null,
    launchFeeLamports: AMM_DEFAULTS.launchFeeLamports,
    tradeFeeBps: AMM_DEFAULTS.tradeFeeBps,
    burnShareBps: AMM_DEFAULTS.burnShareBps,
    graduationEdgeLamports: AMM_DEFAULTS.graduationEdgeLamports,
    virtualEdgeLamports: AMM_DEFAULTS.virtualEdgeLamports,
    totalMarkets: 0n,
    totalVolumeEdge: 0n,
    totalFeesCollected: 0n,
    totalFeesBurned: 0n,
    reserved: Buffer.alloc(32),
    totalTrades: 0n,
    paused: 0,
    configBump: 0,
    burnBump: 0,
    treasuryBump: 0,
    pad: 0,
  };
}

function coerceAccountData(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === "string") {
    try {
      return Buffer.from(raw, "base64");
    } catch {
      return null;
    }
  }
  if (Array.isArray(raw) && raw[0] === "base64" && typeof raw[1] === "string") {
    return Buffer.from(raw[1], "base64");
  }
  return null;
}

export function createMarketsService(options = {}) {
  const programIdText = options.ammProgramId ?? resolveAmmProgramId();
  let programKey = null;
  if (programIdText) {
    try {
      programKey = toPublicKey(programIdText, "ammProgramId");
    } catch {
      programKey = null;
    }
  }
  const ttl = options.cacheTtlMs ?? MARKETS_CACHE_TTL_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const db = options.db ?? null;
  const connectionRef = options.connection ?? null;
  let connection = connectionRef;

  function getConnection() {
    if (!connection) {
      connection = createConnection(options.rpcUrl ?? EDGENET_RPC_URL, {
        commitment: "confirmed",
        timeoutMs: rpcTimeoutMs,
      });
    }
    return connection;
  }

  function getDbHandle() {
    return db ?? getDb();
  }

  const cache = {
    config: null,
    pools: null,
    markets: null,
    tradeRefresh: new Map(),
  };
  const MAX_SEEN_PROGRAM_SIGS = 50_000;
  const knownMints = new Set();
  const seenProgramSigs = new Set();
  let hydratedMints = false;
  let poolsInFlight = null;
  const CREATE_LOG_RE = /EDGE_MARKET_CREATE:([1-9A-HJ-NP-Za-km-z]{32,44}):/;

  function rememberProgramSig(sig) {
    if (seenProgramSigs.has(sig)) return;
    if (seenProgramSigs.size >= MAX_SEEN_PROGRAM_SIGS) {
      const oldest = seenProgramSigs.values().next().value;
      if (oldest !== undefined) seenProgramSigs.delete(oldest);
    }
    seenProgramSigs.add(sig);
  }

  function hydrateKnownMints() {
    if (hydratedMints) return;
    try {
      const mints = listKnownMarketMints(getDbHandle());
      for (const mint of mints) {
        knownMints.add(mint);
      }
      hydratedMints = true;
    } catch {
      /* ignore if db unavailable */
    }
  }

  function recordKnownMint(mint) {
    if (typeof mint !== "string" || !mint) return;
    const isNew = !knownMints.has(mint);
    knownMints.add(mint);
    if (isNew) {
      try {
        rememberMarketMint(mint, getDbHandle());
      } catch {
        /* ignore if db unavailable */
      }
    }
  }

  async function discoverMintsFromSignatures() {
    if (!programKey) return;
    const conn = getConnection();
    if (typeof conn.getSignaturesForAddress !== "function") return;
    let before;
    for (let page = 0; page < 10; page += 1) {
      const sigs = await withTimeout(
        conn.getSignaturesForAddress(programKey, {
          limit: 100,
          before,
          commitment: "confirmed",
        }),
        rpcTimeoutMs,
        "getSignaturesForAddress timed out",
      );
      if (!Array.isArray(sigs) || !sigs.length) break;
      let hitSeen = false;
      for (const entry of sigs) {
        const sig = entry?.signature;
        if (!sig) continue;
        if (seenProgramSigs.has(sig)) {
          hitSeen = true;
          continue;
        }
        rememberProgramSig(sig);
        if (entry.err) continue;
        try {
          const tx = await fetchTransactionWithV2(conn, sig, {
            commitment: "confirmed",
            timeoutMs: rpcTimeoutMs,
          });
          for (const line of tx?.meta?.logMessages ?? []) {
            const match = CREATE_LOG_RE.exec(String(line));
            if (match) {
              const isNew = !knownMints.has(match[1]);
              recordKnownMint(match[1]);
              if (isNew && typeof options.onCallout === "function") {
                try {
                  options.onCallout({
                    type: "NEW_LAUNCH",
                    mint: match[1],
                    actor: match[2] || null,
                    payload: { symbol: match[3] || null, signature: sig },
                  });
                } catch {}
              }
            }
          }
          // Also inspect compiled CreateMarket (tag 1) & CreateMarketPq (tag 7) instructions directly
          // (account index 4 = mint in both) so markets are discovered even if logs were truncated.
          const msg = tx?.transaction?.message ?? {};
          const keys = [
            ...(msg.staticAccountKeys ?? msg.accountKeys ?? []),
            ...(tx?.meta?.loadedAddresses?.writable ?? []),
            ...(tx?.meta?.loadedAddresses?.readonly ?? []),
          ];
          for (const ix of msg.compiledInstructions ?? []) {
            const pid = keys[ix.programIdIndex];
            if (!pid || !pid.equals?.(programKey)) continue;
            const raw = Buffer.from(ix.data ?? []);
            if (raw.length > 0 && (raw[0] === 1 || raw[0] === 7) && ix.accountKeyIndexes?.length > 4) {
              const mintKey = keys[ix.accountKeyIndexes[4]];
              if (mintKey?.toBase58) recordKnownMint(mintKey.toBase58());
            }
          }
        } catch {
          /* skip individual failed tx fetch */
        }
      }
      if (hitSeen || sigs.length < 100) break;
      before = sigs[sigs.length - 1]?.signature;
    }
  }

  async function readRawConfig({ force = false } = {}) {
    const ts = now();
    if (!force && cache.config && cache.config.expiresAt > ts) {
      return cache.config.value;
    }
    let value = {
      config: fallbackMarketConfig(),
      online: false,
    };
    if (programKey) {
      try {
        const info = await withTimeout(
          getConnection().getAccountInfo(deriveMarketConfigPda(programKey), "confirmed"),
          rpcTimeoutMs,
          "getAccountInfo timed out",
        );
        if (info?.data) {
          const data = coerceAccountData(info.data);
          const decoded = decodeMarketConfig(data);
          value = { config: decoded, online: true };
        }
      } catch {
        /* graceful offline fallback */
      }
    }
    cache.config = { value, expiresAt: ts + ttl };
    return value;
  }

  async function readRawPools({ force = false } = {}) {
    const ts = now();
    if (!force && cache.pools && cache.pools.expiresAt > ts) {
      return cache.pools.value;
    }
    if (poolsInFlight) return poolsInFlight;
    const pending = (async () => {
      let value = { pools: [], online: false };
    if (programKey) {
      const conn = getConnection();
      let usedFallback = false;
      try {
        const accounts = await withTimeout(
          conn.getProgramAccounts(programKey, {
            commitment: "confirmed",
            filters: [
              {
                memcmp: {
                  offset: 0,
                  bytes: base58Encode(POOL_DISCRIMINATOR),
                },
              },
            ],
          }),
          rpcTimeoutMs,
          "getProgramAccounts timed out",
        );
        const pools = [];
        for (const entry of accounts ?? []) {
          const owner = entry?.account?.owner ?? entry?.owner;
          if (owner && !toPublicKey(owner).equals(programKey)) continue;
          const data = coerceAccountData(entry?.account?.data ?? entry?.data);
          if (!data) continue;
          try {
            const pool = decodePool(data);
            recordKnownMint(pool.mint);
            pools.push(pool);
          } catch {
            /* ignore malformed accounts */
          }
        }
        value = { pools, online: true };
      } catch {
        usedFallback = true;
      }

      if (usedFallback) {
        try {
          // Agave 5 removes secondary-index getProgramAccounts; discover mints from
          // program signatures (persisted in SQLite across ledger pruning/restarts)
          // and batch-read canonical Pool PDAs via getMultipleAccountsInfo.
          hydrateKnownMints();
          await discoverMintsFromSignatures();
          const mints = [...knownMints];
          const pools = [];
          for (let i = 0; i < mints.length; i += 100) {
            const slice = mints.slice(i, i + 100);
            const pdas = slice.map((m) => derivePoolPda(programKey, m));
            const infos = await withTimeout(
              conn.getMultipleAccountsInfo(pdas, "confirmed"),
              rpcTimeoutMs,
              "getMultipleAccountsInfo timed out",
            );
            for (const info of infos ?? []) {
              if (!info?.data) continue;
              if (info.owner && !toPublicKey(info.owner).equals(programKey)) continue;
              const data = coerceAccountData(info.data);
              if (!data) continue;
              try {
                pools.push(decodePool(data));
              } catch {
                /* ignore malformed pool */
              }
            }
          }
          value = { pools, online: true };
        } catch {
          /* graceful offline fallback */
        }
      }
    }
      cache.pools = { value, expiresAt: ts + ttl };
      return value;
    })();
    poolsInFlight = pending;
    try {
      return await pending;
    } finally {
      if (poolsInFlight === pending) poolsInFlight = null;
    }
  }

  function buildPublicConfig(config) {
    return {
      ammProgramId: programKey ? programKey.toBase58() : null,
      launchFeeEdge: edgeNumber(config.launchFeeLamports),
      tradeFeeBps: config.tradeFeeBps,
      burnShareBps: config.burnShareBps,
      graduationEdge: edgeNumber(config.graduationEdgeLamports),
      totalMarkets: Number(config.totalMarkets),
      totalVolumeEdge: edgeNumber(config.totalVolumeEdge),
      totalFeesBurnedEdge: edgeNumber(config.totalFeesBurned),
      burnSinkPda: programKey ? deriveBurnSinkPda(programKey).toBase58() : null,
      treasuryPda: programKey ? deriveTreasuryPda(programKey).toBase58() : null,
    };
  }

  function buildMarket(pool, config) {
    const mint = pool.mint;
    return {
      mint,
      poolPda: programKey
        ? derivePoolPda(programKey, mint).toBase58()
        : null,
      edgeVaultPda: pool.edgeVault,
      tokenVaultPda: pool.tokenVault,
      creator: pool.creator,
      name: pool.name,
      symbol: pool.symbol,
      uri: pool.uri,
      imageUrl: imageUrlForMarket(pool.uri),
      priceEdge: poolPriceEdge(pool),
      marketCapEdge: poolMarketCapEdge(pool),
      realEdgeReserves: edgeNumber(pool.realEdgeReserves),
      realEdgeReservesLamports: pool.realEdgeReserves.toString(),
      virtualEdgeReserves: edgeNumber(pool.virtualEdgeReserves),
      realTokenReserves: tokenNumber(pool.realTokenReserves),
      realTokenReservesRaw: pool.realTokenReserves.toString(),
      virtualTokenReserves: tokenNumber(pool.virtualTokenReserves),
      graduationEdge: edgeNumber(config.graduationEdgeLamports),
      graduationProgressPct: graduationProgressPct(
        pool,
        config.graduationEdgeLamports,
      ),
      graduated: Boolean(pool.graduated),
      createdSlot: Number(pool.createdSlot),
      graduatedSlot: Number(pool.graduatedSlot),
      volumeEdge: edgeNumber(pool.volumeEdge),
      volumeEdgeLamports: pool.volumeEdge.toString(),
      tradeCount: Number(pool.tradeCount),
      creatorFeeBps: Number(pool.creatorFeeBps || 0),
      feeSharingActive: Boolean(pool.feeSharingActive),
      block0ExtraBurnBps: Number(pool.block0ExtraBurnBps || 0),
      block0WindowSlots: Number(pool.block0WindowSlots || 0),
      holderRewardsActive: Boolean(pool.holderRewardsActive),
      feeAuthorityLocked: Boolean(pool.feeAuthorityLocked),
    };
  }

  async function getMarkets({ force = false } = {}) {
    const ts = now();
    if (!force && cache.markets && cache.markets.expiresAt > ts) {
      return cache.markets.value;
    }
    const [rawConfig, rawPools] = await Promise.all([
      readRawConfig({ force }),
      readRawPools({ force }),
    ]);
    const config = buildPublicConfig(rawConfig.config);
    const markets = rawPools.pools
      .map((pool) => buildMarket(pool, rawConfig.config))
      .sort((a, b) => {
        if (b.volumeEdge !== a.volumeEdge) return b.volumeEdge - a.volumeEdge;
        if (b.tradeCount !== a.tradeCount) return b.tradeCount - a.tradeCount;
        return b.createdSlot - a.createdSlot;
      });
    const value = { config, markets };
    cache.markets = { value, expiresAt: ts + ttl };
    return value;
  }

  /** Internal snapshot for /api/network (includes fees collected). */
  async function getConfigSnapshot({ force = false } = {}) {
    const raw = await readRawConfig({ force });
    const config = raw.config;
    return {
      online: raw.online,
      ammProgramId: programKey ? programKey.toBase58() : null,
      launchFeeEdge: edgeNumber(config.launchFeeLamports),
      tradeFeeBps: config.tradeFeeBps,
      burnShareBps: config.burnShareBps,
      graduationEdge: edgeNumber(config.graduationEdgeLamports),
      totalMarkets: Number(config.totalMarkets),
      totalVolumeEdge: edgeNumber(config.totalVolumeEdge),
      totalFeesCollectedEdge: edgeNumber(config.totalFeesCollected),
      totalFeesBurnedEdge: edgeNumber(config.totalFeesBurned),
      paused: config.paused !== 0,
    };
  }

  function mapTrade(row) {
    return {
      side: row.side,
      trader: row.trader,
      mint: row.mint,
      edgeAmount: edgeNumber(row.edgeAmount),
      tokenAmount: tokenNumber(row.tokenAmount),
      fee: edgeNumber(row.fee),
      edgeAmountRaw: row.edgeAmount,
      tokenAmountRaw: row.tokenAmount,
      feeRaw: row.fee,
      signature: row.signature,
      slot: row.slot,
      blockTime: row.blockTime,
      logIndex: row.logIndex,
    };
  }

  function listTrades(mint, { limit = 50 } = {}) {
    return listTradesForMint(mint, { limit, db: getDbHandle() }).map(mapTrade);
  }

  function indexTradeLogs({
    logs = [],
    signature,
    slot = null,
    blockTime = null,
  } = {}) {
    if (!signature) throw httpError(400, "signature is required");
    let inserted = 0;
    logs.forEach((line, logIndex) => {
      const parsed = parseTradeLog(line);
      if (!parsed) return;
      const ok = insertTrade(
        {
          mint: parsed.mint,
          side: parsed.side,
          trader: parsed.trader,
          edgeAmount: parsed.edgeAmount.toString(),
          tokenAmount: parsed.tokenAmount.toString(),
          fee: parsed.fee.toString(),
          signature,
          slot,
          logIndex,
          blockTime,
          createdAt: now(),
        },
        getDbHandle(),
      );
      if (ok) {
        inserted += 1;
        if (typeof options.onCallout === "function") {
          try {
            options.onCallout({
              type: parsed.side === "buy" ? "BUY" : "SELL",
              mint: parsed.mint,
              actor: parsed.trader,
              amountLamports: parsed.edgeAmount.toString(),
              payload: {
                side: parsed.side,
                tokenAmountRaw: parsed.tokenAmount.toString(),
                feeLamports: parsed.fee.toString(),
                signature,
                slot,
                venue: parsed.venue || "curve",
              },
            });
          } catch {}
        }
      }
    });
    return inserted;
  }

  async function refreshTrades({
    mint = null,
    limit = 15,
    force = false,
  } = {}) {
    if (!programKey) return 0;
    const key = mint ?? "*";
    const ts = now();
    const previous = cache.tradeRefresh.get(key);
    if (!force && previous && previous.checkedAt + ttl > ts) return 0;
    cache.tradeRefresh.set(key, { checkedAt: ts });

    let address;
    try {
      address = mint
        ? derivePoolPda(programKey, toPublicKey(mint, "mint"))
        : programKey;
    } catch {
      return 0;
    }
    let inserted = 0;
    try {
      const signatures = await withTimeout(
        getConnection().getSignaturesForAddress(address, {
          limit: Math.max(1, Math.min(50, limit)),
          commitment: "confirmed",
        }),
        rpcTimeoutMs,
        "getSignaturesForAddress timed out",
      );
      for (const entry of signatures ?? []) {
        if (!entry?.signature || entry.err) continue;
        try {
          const tx = await fetchTransactionWithV2(getConnection(), entry.signature, {
            commitment: "confirmed",
            timeoutMs: rpcTimeoutMs,
          });
          const logs = tx?.meta?.logMessages ?? [];
          if (!logs.length) continue;
          inserted += indexTradeLogs({
            logs,
            signature: entry.signature,
            slot: tx?.slot ?? entry.slot ?? null,
            blockTime: tx?.blockTime ?? entry.blockTime ?? null,
          });
        } catch {
          /* skip individual transaction fetch errors */
        }
      }
    } catch {
      /* graceful offline fallback */
    }
    return inserted;
  }

  async function getMarket(mintInput) {
    if (!programKey) {
      throw httpError(503, "AMM program id is not configured");
    }
    const mint = toPublicKey(mintInput, "mint").toBase58();
    const rawConfig = await readRawConfig();
    const rawPools = await readRawPools();
    let pool = rawPools.pools.find((candidate) => candidate.mint === mint);
    if (!pool) {
      try {
        const info = await withTimeout(
          getConnection().getAccountInfo(
            derivePoolPda(programKey, mint),
            "confirmed",
          ),
          rpcTimeoutMs,
          "getAccountInfo timed out",
        );
        if (info?.data) {
          if (!info.owner || toPublicKey(info.owner).equals(programKey)) {
            pool = decodePool(coerceAccountData(info.data));
            recordKnownMint(pool.mint);
          }
        }
      } catch {
        pool = null;
      }
    }
    if (!pool) throw httpError(404, "market not found");
    const market = buildMarket(pool, rawConfig.config);
    await refreshTrades({ mint, limit: 15 });
    return { market, trades: listTrades(mint, { limit: 50 }) };
  }

  return {
    get ammProgramId() {
      return programKey ? programKey.toBase58() : null;
    },
    getMarkets,
    getMarket,
    getConfigSnapshot,
    async getKnownMints() {
      await readRawPools();
      return [...knownMints];
    },
    refreshTrades,
    indexTradeLogs,
    listTrades,
    registerTokenMetadata(input = {}) {
      return registerTokenMetadata({ ...input, db: getDbHandle() });
    },
    getMetadata(id) {
      return getTokenMetadataById(id, getDbHandle());
    },
    getMetadataDocument(id) {
      return getMetadataDocumentById(id, getDbHandle());
    },
    getMetadataImage(id) {
      return getMetadataImageById(id, getDbHandle());
    },
  };
}

