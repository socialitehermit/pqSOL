import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import WebSocket from "ws";
import { attachRpcWsProxy, WS_ALLOWED_METHODS } from "../src/ws-proxy.js";

const WebSocketServer = WebSocket.Server;

function createMockUpstream() {
  const received = [];
  let serverClosedCount = 0;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const text = String(data);
      received.push(text);
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: { ok: true, method: msg.method, subId: 42 },
        }),
      );
    });
    ws.on("close", () => {
      serverClosedCount += 1;
    });
  });

  return new Promise((resolve) => {
    wss.on("listening", () => {
      const addr = wss.address();
      resolve({
        url: `ws://127.0.0.1:${addr.port}`,
        received,
        getClosedCount: () => serverClosedCount,
        close: () =>
          new Promise((done) => {
            for (const client of wss.clients) {
              try {
                client.terminate();
              } catch {
                /* ignore */
              }
            }
            wss.close(() => done());
          }),
      });
    });
  });
}

function createProxyHarness(options = {}) {
  return new Promise(async (resolve) => {
    const upstream = await createMockUpstream();
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    const proxy = attachRpcWsProxy(httpServer, {
      upstreamWsUrl: upstream.url,
      ...options,
    });
    httpServer.listen(0, "127.0.0.1", () => {
      const { port } = httpServer.address();
      resolve({
        port,
        wsUrl: `ws://127.0.0.1:${port}/rpc`,
        upstream,
        proxy,
        async close() {
          proxy.closeAll();
          await new Promise((done) => httpServer.close(() => done()));
          await upstream.close();
        },
      });
    });
  });
}

function openWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const onOpen = () => {
      ws.off("error", onError);
      ws.off("unexpected-response", onUnexpected);
      resolve(ws);
    };
    const onError = (err) => {
      ws.off("open", onOpen);
      reject(err);
    };
    const onUnexpected = (_req, res) => {
      ws.off("open", onOpen);
      ws.off("error", onError);
      const err = new Error(`unexpected HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      reject(err);
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("unexpected-response", onUnexpected);
  });
}

function nextMessage(ws, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("timed out waiting for WS message"));
    }, timeoutMs);
    const onMsg = (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(String(data)));
    };
    ws.once("message", onMsg);
  });
}

function waitForClose(ws, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve({ code: null, reason: "" });
    const timer = setTimeout(() => reject(new Error("timed out waiting for close")), timeoutMs);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: String(reason || "") });
    });
  });
}

test("ws-proxy forwards allowed PubSub methods like slotSubscribe to upstream", async (t) => {
  const harness = await createProxyHarness();
  t.after(() => harness.close());

  assert.equal(WS_ALLOWED_METHODS.includes("slotSubscribe"), true);
  assert.equal(WS_ALLOWED_METHODS.includes("programSubscribe"), false);

  const client = await openWs(harness.wsUrl);
  t.after(() => client.terminate());

  const replyPromise = nextMessage(client);
  client.send(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "slotSubscribe", params: [] }));
  const reply = await replyPromise;

  assert.equal(reply.jsonrpc, "2.0");
  assert.equal(reply.id, 7);
  assert.deepEqual(reply.result, { ok: true, method: "slotSubscribe", subId: 42 });
  assert.equal(harness.upstream.received.length, 1);

  const unsubPromise = nextMessage(client);
  client.send(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "slotUnsubscribe", params: [42] }));
  const unsubReply = await unsubPromise;
  assert.equal(unsubReply.id, 8);
  assert.equal(unsubReply.result.method, "slotUnsubscribe");
  assert.equal(harness.upstream.received.length, 2);
});

test("ws-proxy rejects blocked methods (programSubscribe, voteSubscribe, blockSubscribe) with -32601 without calling upstream", async (t) => {
  const harness = await createProxyHarness();
  t.after(() => harness.close());

  const client = await openWs(harness.wsUrl);
  t.after(() => client.terminate());

  for (const [idx, method] of [
    "programSubscribe",
    "voteSubscribe",
    "blockSubscribe",
    "unknownSubscribe",
  ].entries()) {
    const id = idx + 1;
    const replyPromise = nextMessage(client);
    client.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: [] }));
    const reply = await replyPromise;
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    assert.equal(reply.error.code, -32601);
    assert.match(reply.error.message, /Method not allowed/i);
  }

  // Invalid JSON and JSON-RPC batch arrays are also blocked locally.
  const badJsonPromise = nextMessage(client);
  client.send("{not-valid-json");
  const badJson = await badJsonPromise;
  assert.equal(badJson.error.code, -32700);

  const batchPromise = nextMessage(client);
  client.send(JSON.stringify([{ jsonrpc: "2.0", id: 99, method: "slotSubscribe" }]));
  const batchReply = await batchPromise;
  assert.equal(batchReply.error.code, -32600);

  // Upstream must have received ZERO messages.
  assert.equal(harness.upstream.received.length, 0);
});

test("ws-proxy rejects oversized frames (> maxFrameBytes) without forwarding to upstream", async (t) => {
  const harness = await createProxyHarness({ maxFrameBytes: 16384 });
  t.after(() => harness.close());

  const client = await openWs(harness.wsUrl);
  client.on("error", () => {});

  const closePromise = waitForClose(client);
  const hugePayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "slotSubscribe",
    params: ["x".repeat(20_000)],
  });
  assert.ok(Buffer.byteLength(hugePayload, "utf8") > 16384);
  client.send(hugePayload);

  const closed = await closePromise;
  assert.equal(closed.code, 1009);
  assert.equal(harness.upstream.received.length, 0);
});

test("ws-proxy rejects non-/rpc upgrade paths with HTTP 404", async (t) => {
  const harness = await createProxyHarness();
  t.after(() => harness.close());

  await assert.rejects(
    () => openWs(`ws://127.0.0.1:${harness.port}/not-rpc`),
    (err) => err.statusCode === 404,
  );
  await assert.rejects(
    () => openWs(`ws://127.0.0.1:${harness.port}/`),
    (err) => err.statusCode === 404,
  );
});

test("ws-proxy enforces per-IP concurrent connection cap (respecting loopback X-Forwarded-For) and per-IP message rate limit", async (t) => {
  const harness = await createProxyHarness({
    maxConnectionsPerIp: 2,
    maxMsgsPerMin: 2,
  });
  t.after(() => harness.close());

  const ipA = { "X-Forwarded-For": "203.0.113.10" };
  const ipB = { "X-Forwarded-For": "203.0.113.20" };

  const c1 = await openWs(harness.wsUrl, ipA);
  const c2 = await openWs(harness.wsUrl, ipA);
  t.after(() => {
    c1.terminate();
    c2.terminate();
  });

  // 3rd concurrent connection from ipA must be rejected with HTTP 429.
  await assert.rejects(
    () => openWs(harness.wsUrl, ipA),
    (err) => err.statusCode === 429,
  );

  // Spoofing leftmost XFF behind Caddy (loopback) still resolves to rightmost non-loopback ipA -> 429.
  await assert.rejects(
    () => openWs(harness.wsUrl, { "X-Forwarded-For": "198.51.100.99, 203.0.113.10" }),
    (err) => err.statusCode === 429,
  );

  // A different visitor IP (ipB) is unaffected and connects cleanly.
  const cB = await openWs(harness.wsUrl, ipB);
  t.after(() => cB.terminate());

  // Per-IP message rate limit (maxMsgsPerMin = 2) on ipB: 1st & 2nd pass, 3rd returns -32005.
  const r1 = nextMessage(cB);
  cB.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slotSubscribe" }));
  assert.equal((await r1).result.method, "slotSubscribe");

  const r2 = nextMessage(cB);
  cB.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "rootSubscribe" }));
  assert.equal((await r2).result.method, "rootSubscribe");

  const r3 = nextMessage(cB);
  cB.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "slotSubscribe" }));
  const limited = await r3;
  assert.equal(limited.error.code, -32005);
  assert.equal(harness.upstream.received.length, 2);

  // Closing c1 frees a connection slot for ipA.
  const closedPromise = waitForClose(c1);
  c1.close();
  await closedPromise;
  await new Promise((r) => setTimeout(r, 30));

  const c3 = await openWs(harness.wsUrl, ipA);
  t.after(() => c3.terminate());
  assert.equal(c3.readyState, WebSocket.OPEN);
});
