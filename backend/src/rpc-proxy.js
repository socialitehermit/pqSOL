import express from "express";
import {
  EDGENET_RPC_URL,
  RATE_LIMIT_WINDOW_MS,
  RPC_MAX_BATCH,
  RPC_MAX_BODY_BYTES,
  RPC_RATE_LIMIT_MAX,
  RPC_TIMEOUT_MS,
} from "./config.js";
import { RateLimiter, clientIp } from "./rate-limit.js";
import { readTextCapped } from "./util.js";

/*
 * Public JSON-RPC proxy mounted at POST /rpc.
 *
 * Strict method allowlist, no administrative or faucet methods, bounded body
 * size and batch count, and per-IP rate limiting. Forwarded payloads are the
 * exact bytes the client sent after validation.
 */

export const RPC_ALLOWED_METHODS = Object.freeze([
  "getHealth",
  "getVersion",
  "getGenesisHash",
  "getIdentity",
  "getClusterNodes",
  "getVoteAccounts",
  "getHighestSnapshotSlot",
  "getSupply",
  "getInflationRate",
  "getEpochSchedule",
  "getSlot",
  "getSlotLeader",
  "getBlockHeight",
  "getBlockTime",
  "getTransactionCount",
  "getEpochInfo",
  "getLatestBlockhash",
  "isBlockhashValid",
  "getMinimumBalanceForRentExemption",
  "getBalance",
  "getAccountInfo",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getTokenAccountBalance",
  "getTokenAccountsByOwner",
  "getTokenSupply",
  "getTokenLargestAccounts",
  "getSignaturesForAddress",
  "getSignatureStatuses",
  "getTransaction",
  "getBlock",
  "getBlocks",
  "getRecentPerformanceSamples",
  "getRecentPrioritizationFees",
  "getFeeForMessage",
  "simulateTransaction",
  "sendTransaction",
]);

const ALLOWED_METHOD_SET = new Set(RPC_ALLOWED_METHODS);

export function isAllowedRpcMethod(method) {
  return typeof method === "string" && ALLOWED_METHOD_SET.has(method);
}

const UPSTREAM_MAX_BYTES = 4 * 1024 * 1024;

function rpcError(id, code, message) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}

function sendRpcError(res, status, id, code, message) {
  res.status(status).json(rpcError(id, code, message));
}

export function createRpcProxyRouter({
  upstreamUrl = EDGENET_RPC_URL,
  fetchImpl = globalThis.fetch,
  maxBatch = RPC_MAX_BATCH,
  maxBodyBytes = RPC_MAX_BODY_BYTES,
  rateLimitMax = RPC_RATE_LIMIT_MAX,
  rateLimitWindowMs = RATE_LIMIT_WINDOW_MS,
  timeoutMs = RPC_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const limiter = new RateLimiter({
    windowMs: rateLimitWindowMs,
    max: rateLimitMax,
    now,
  });
  const router = express.Router();

  function chargeLimit(req, res, cost) {
    const result = limiter.consume(clientIp(req), cost);
    res.set("X-RateLimit-Limit", String(limiter.max));
    res.set("X-RateLimit-Remaining", String(result.remaining));
    return result;
  }

  function rejectLimited(res, result) {
    res.set("Retry-After", String(result.retryAfterSeconds));
    return sendRpcError(res, 429, null, -32005, "rate limit exceeded");
  }

  router.post(
    "/rpc",
    express.raw({ type: () => true, limit: maxBodyBytes }),
    async (req, res) => {
      const raw = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(
            typeof req.body === "string"
              ? req.body
              : JSON.stringify(req.body ?? ""),
            "utf8",
          );
      if (raw.length > maxBodyBytes) {
        return sendRpcError(
          res,
          413,
          null,
          -32600,
          "request body too large",
        );
      }

      let payload;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        return sendRpcError(res, 400, null, -32700, "parse error");
      }

      const isBatch = Array.isArray(payload);
      let items;
      if (isBatch) {
        if (payload.length === 0) {
          return sendRpcError(res, 400, null, -32600, "invalid request");
        }
        if (payload.length > maxBatch) {
          return sendRpcError(
            res,
            400,
            null,
            -32600,
            `batch too large (max ${maxBatch})`,
          );
        }
        items = payload;
      } else {
        items = [payload];
      }

      // Each item in a batch consumes one token.
      const limitResult = chargeLimit(req, res, items.length);
      if (!limitResult.allowed) {
        return rejectLimited(res, limitResult);
      }

      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return sendRpcError(res, 400, null, -32600, "invalid request");
        }
        if (typeof item.method !== "string" || !item.method) {
          return sendRpcError(
            res,
            400,
            item.id ?? null,
            -32600,
            "invalid request: method is required",
          );
        }
        if (!isAllowedRpcMethod(item.method)) {
          return sendRpcError(
            res,
            403,
            isBatch ? null : item.id ?? null,
            -32601,
            `Method not allowed: ${item.method}`,
          );
        }
      }

      if (typeof fetchImpl !== "function") {
        return sendRpcError(
          res,
          502,
          null,
          -32000,
          "upstream RPC unavailable",
        );
      }

      let upstreamResponse;
      try {
        upstreamResponse = await fetchImpl(upstreamUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
        });
      } catch (err) {
        return sendRpcError(
          res,
          502,
          null,
          -32000,
          `upstream RPC error: ${err?.message || "request failed"}`,
        );
      }

      let text;
      try {
        text = await readTextCapped(
          upstreamResponse,
          UPSTREAM_MAX_BYTES,
          "upstream RPC response too large",
        );
      } catch (err) {
        return sendRpcError(
          res,
          502,
          null,
          -32000,
          err?.tooLarge
            ? "upstream RPC response too large"
            : `upstream RPC returned an unreadable response: ${err?.message || "error"}`,
        );
      }
      const status =
        Number.isInteger(upstreamResponse.status) &&
        upstreamResponse.status >= 200 &&
        upstreamResponse.status <= 599
          ? upstreamResponse.status
          : 200;
      res.status(status);
      res.set("Content-Type", "application/json");
      res.set("X-Content-Type-Options", "nosniff");
      res.send(text);
    },
  );

  // Body-parser failures (entity too large, malformed encoding, etc.).
  router.use((err, _req, res, _next) => {
    if (err?.type === "entity.too.large" || err?.status === 413) {
      return sendRpcError(res, 413, null, -32600, "request body too large");
    }
    if (err?.status && err.status < 500) {
      return sendRpcError(
        res,
        err.status,
        null,
        -32600,
        err.message || "invalid request",
      );
    }
    return sendRpcError(res, 500, null, -32603, "internal error");
  });

  return router;
}

