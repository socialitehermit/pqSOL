import WebSocket from "ws";
import { RateLimiter } from "./rate-limit.js";

/*
 * Rate-limited, method-filtered WebSocket JSON-RPC proxy mounted on `/rpc`.
 *
 * Prevents public wss://pqsol.xyz/rpc connections from bypassing backend
 * rate limits or invoking heavy/unsafe PubSub methods (programSubscribe,
 * voteSubscribe, blockSubscribe, etc.) directly against agave-validator :8900.
 */

const WebSocketServer = WebSocket.Server;

export const WS_ALLOWED_METHODS = Object.freeze([
  "slotSubscribe",
  "slotUnsubscribe",
  "accountSubscribe",
  "accountUnsubscribe",
  "logsSubscribe",
  "logsUnsubscribe",
  "signatureSubscribe",
  "signatureUnsubscribe",
  "rootSubscribe",
  "rootUnsubscribe",
]);

const ALLOWED_WS_METHOD_SET = new Set(WS_ALLOWED_METHODS);
const MAX_PENDING_UPSTREAM_FRAMES = 64;

export function isAllowedWsMethod(method) {
  return typeof method === "string" && ALLOWED_WS_METHOD_SET.has(method);
}

function isLoopbackAddress(addr) {
  if (typeof addr !== "string" || !addr) return false;
  const trimmed = addr.trim().toLowerCase();
  if (trimmed === "::1" || trimmed === "127.0.0.1" || trimmed === "::ffff:127.0.0.1") {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(trimmed)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(trimmed)) return true;
  return false;
}

/**
 * Extracts client IP for upgrade requests. Only trusts `X-Forwarded-For` when
 * the direct peer is loopback (e.g. Caddy on 127.0.0.1), walking right-to-left
 * to pick the rightmost non-loopback address (matching Express `trust proxy: loopback`).
 */
export function extractWsClientIp(req) {
  const remote = req?.socket?.remoteAddress || req?.connection?.remoteAddress || "unknown";
  if (!isLoopbackAddress(remote)) return remote;
  const rawXff = req?.headers?.["x-forwarded-for"];
  const xffText = Array.isArray(rawXff) ? rawXff.join(",") : String(rawXff || "");
  if (!xffText.trim()) return remote;
  const parts = xffText
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (!isLoopbackAddress(parts[i])) return parts[i];
  }
  return parts[0] || remote;
}

function isValidWsCloseCode(code) {
  return (
    typeof code === "number" &&
    Number.isInteger(code) &&
    ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
      (code >= 3000 && code <= 4999))
  );
}

function safeCloseWs(ws, code = 1000, reason = "") {
  if (!ws) return;
  try {
    if (ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    } else if (ws.readyState === WebSocket.OPEN) {
      ws.close(isValidWsCloseCode(code) ? code : 1000, String(reason || "").slice(0, 120));
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      /* already closed */
    }
  }
}

function sendJsonRpcError(ws, id, code, message) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code, message },
      }),
    );
  } catch {
    /* socket closed */
  }
}

function writeHttpRejection(socket, statusLine, body) {
  try {
    const payload = String(body || "");
    socket.write(
      `HTTP/1.1 ${statusLine}\r\n` +
        `Connection: close\r\n` +
        `Content-Type: text/plain\r\n` +
        `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n` +
        payload,
    );
  } catch {
    /* ignore write error */
  }
  try {
    socket.destroy();
  } catch {
    /* already destroyed */
  }
}

export function attachRpcWsProxy(
  httpServer,
  {
    upstreamWsUrl = "ws://127.0.0.1:8900",
    maxConnectionsPerIp = 10,
    maxMsgsPerMin = 120,
    maxFrameBytes = 16384,
    ignorePaths = [],
    now = () => Date.now(),
  } = {},
) {
  if (!httpServer || typeof httpServer.on !== "function") {
    throw new TypeError("attachRpcWsProxy requires an HTTP server");
  }
  const ignorePathSet = new Set(Array.isArray(ignorePaths) ? ignorePaths : []);
  const connCap = Math.max(1, Math.floor(Number(maxConnectionsPerIp) || 10));
  const frameCap = Math.max(128, Math.floor(Number(maxFrameBytes) || 16384));
  const msgLimiter = new RateLimiter({
    windowMs: 60_000,
    max: Math.max(1, Math.floor(Number(maxMsgsPerMin) || 120)),
    now,
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: frameCap,
  });

  const activeCountByIp = new Map();
  const activePairs = new Set();
  let closed = false;

  const onUpgrade = (req, socket, head) => {
    if (closed) {
      writeHttpRejection(socket, "503 Service Unavailable", "Server shutting down");
      return;
    }

    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      pathname = "";
    }
    if (pathname !== "/rpc") {
      if (ignorePathSet.has(pathname)) return;
      writeHttpRejection(socket, "404 Not Found", "Not Found");
      return;
    }

    const ip = extractWsClientIp(req);
    const current = activeCountByIp.get(ip) || 0;
    if (current >= connCap) {
      writeHttpRejection(socket, "429 Too Many Requests", "Too Many Connections");
      return;
    }

    let released = false;
    const releaseIp = () => {
      if (released) return;
      released = true;
      const next = (activeCountByIp.get(ip) || 1) - 1;
      if (next <= 0) activeCountByIp.delete(ip);
      else activeCountByIp.set(ip, next);
    };

    activeCountByIp.set(ip, current + 1);
    socket.once("close", releaseIp);

    try {
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        if (closed) {
          releaseIp();
          safeCloseWs(clientWs, 1001, "server shutting down");
          return;
        }
        handleClientConnection(clientWs, ip, releaseIp);
      });
    } catch {
      releaseIp();
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  };

  function handleClientConnection(clientWs, ip, releaseIp) {
    const upstreamWs = new WebSocket(upstreamWsUrl);
    const pair = { clientWs, upstreamWs };
    activePairs.add(pair);

    const pendingToUpstream = [];
    let cleanedUp = false;

    const cleanup = (closeClientCode = null, closeClientReason = "") => {
      if (cleanedUp) return;
      cleanedUp = true;
      activePairs.delete(pair);
      pendingToUpstream.length = 0;
      releaseIp();
      if (closeClientCode !== null) {
        safeCloseWs(clientWs, closeClientCode, closeClientReason);
      }
      safeCloseWs(upstreamWs, 1000, "");
    };

    upstreamWs.on("open", () => {
      if (cleanedUp || clientWs.readyState !== WebSocket.OPEN) {
        safeCloseWs(upstreamWs, 1000, "");
        return;
      }
      while (pendingToUpstream.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        const frame = pendingToUpstream.shift();
        try {
          upstreamWs.send(frame);
        } catch {
          cleanup(1011, "upstream send failed");
          return;
        }
      }
    });

    upstreamWs.on("message", (data) => {
      if (cleanedUp || clientWs.readyState !== WebSocket.OPEN) return;
      try {
        clientWs.send(data);
      } catch {
        cleanup(1011, "client send failed");
      }
    });

    upstreamWs.on("close", (code, reason) => {
      const closeCode = isValidWsCloseCode(code) ? code : 1001;
      cleanup(closeCode, reason ? String(reason) : "upstream closed");
    });

    upstreamWs.on("error", () => {
      cleanup(1011, "upstream unavailable");
    });

    clientWs.on("close", () => {
      cleanup(null, "");
    });

    clientWs.on("error", () => {
      cleanup(null, "");
    });

    clientWs.on("message", (data) => {
      if (cleanedUp) return;

      const rawBuf = Buffer.isBuffer(data)
        ? data
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(String(data), "utf8");

      if (rawBuf.length > frameCap) {
        sendJsonRpcError(clientWs, null, -32600, "frame too large");
        cleanup(1009, "frame too large");
        return;
      }

      const limitResult = msgLimiter.consume(ip, 1);
      if (!limitResult.allowed) {
        sendJsonRpcError(clientWs, null, -32005, "rate limit exceeded");
        return;
      }

      const text = rawBuf.toString("utf8");
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        sendJsonRpcError(clientWs, null, -32700, "parse error");
        return;
      }

      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        sendJsonRpcError(
          clientWs,
          null,
          -32600,
          "invalid request: JSON-RPC object required",
        );
        return;
      }

      const id = payload.id ?? null;
      if (typeof payload.method !== "string" || !payload.method) {
        sendJsonRpcError(
          clientWs,
          id,
          -32600,
          "invalid request: method is required",
        );
        return;
      }

      if (!isAllowedWsMethod(payload.method)) {
        sendJsonRpcError(
          clientWs,
          id,
          -32601,
          `Method not allowed: ${payload.method}`,
        );
        return;
      }

      if (upstreamWs.readyState === WebSocket.OPEN) {
        try {
          upstreamWs.send(text);
        } catch {
          cleanup(1011, "upstream send failed");
        }
      } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
        if (pendingToUpstream.length >= MAX_PENDING_UPSTREAM_FRAMES) {
          sendJsonRpcError(clientWs, id, -32005, "too many pending messages");
          return;
        }
        pendingToUpstream.push(text);
      } else {
        sendJsonRpcError(clientWs, id, -32000, "upstream RPC unavailable");
        cleanup(1011, "upstream unavailable");
      }
    });
  }

  httpServer.on("upgrade", onUpgrade);

  function closeAll() {
    if (closed) return;
    closed = true;
    try {
      httpServer.off?.("upgrade", onUpgrade);
      httpServer.removeListener?.("upgrade", onUpgrade);
    } catch {
      /* ignore */
    }
    for (const pair of [...activePairs]) {
      safeCloseWs(pair.clientWs, 1001, "server shutting down");
      safeCloseWs(pair.upstreamWs, 1000, "");
    }
    activePairs.clear();
    activeCountByIp.clear();
    msgLimiter.reset();
    try {
      wss.close();
    } catch {
      /* already closed */
    }
  }

  return {
    wss,
    closeAll,
    getStats() {
      return {
        connections: activePairs.size,
        ips: activeCountByIp.size,
      };
    },
  };
}
