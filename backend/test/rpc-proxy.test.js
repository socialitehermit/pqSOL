import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  RPC_ALLOWED_METHODS,
  createRpcProxyRouter,
  isAllowedRpcMethod,
} from "../src/rpc-proxy.js";

function startApp(router) {
  const app = express();
  app.use(router);
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/rpc`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function upstreamJson(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("allowlist includes exactly the public methods and rejects admin/airdrop", () => {
  assert.equal(RPC_ALLOWED_METHODS.length, 37);
  assert.equal(isAllowedRpcMethod("getSlot"), true);
  assert.equal(isAllowedRpcMethod("getSupply"), true);
  assert.equal(isAllowedRpcMethod("getInflationRate"), true);
  assert.equal(isAllowedRpcMethod("getClusterNodes"), true);
  assert.equal(isAllowedRpcMethod("getHighestSnapshotSlot"), true);
  assert.equal(isAllowedRpcMethod("getIdentity"), true);
  assert.equal(isAllowedRpcMethod("getVoteAccounts"), true);
  assert.equal(isAllowedRpcMethod("sendTransaction"), true);
  assert.equal(isAllowedRpcMethod("requestAirdrop"), false);
  assert.equal(isAllowedRpcMethod("setAccount"), false);
  assert.equal(isAllowedRpcMethod("setLogFilter"), false);
  assert.equal(isAllowedRpcMethod("__proto__"), false);
});

test("allowed method forwards raw payload and returns upstream JSON", async (t) => {
  let calls = 0;
  let seenBody = null;
  const router = createRpcProxyRouter({
    upstreamUrl: "http://upstream.invalid/",
    fetchImpl: async (_url, init) => {
      calls += 1;
      seenBody = JSON.parse(Buffer.from(init.body).toString("utf8"));
      return upstreamJson({ jsonrpc: "2.0", id: 1, result: 42 });
    },
  });
  const app = await startApp(router);
  t.after(() => app.close());
  const payload = { jsonrpc: "2.0", id: 1, method: "getSlot", params: [] };
  const res = await fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(json, { jsonrpc: "2.0", id: 1, result: 42 });
  assert.equal(calls, 1);
  assert.deepEqual(seenBody, payload);
});

test("batch of <=10 is forwarded; >10 is rejected before upstream", async (t) => {
  let calls = 0;
  const router = createRpcProxyRouter({
    upstreamUrl: "http://upstream.invalid/",
    fetchImpl: async (_url, init) => {
      calls += 1;
      const parsed = JSON.parse(Buffer.from(init.body).toString("utf8"));
      return upstreamJson(parsed.map((item) => ({ jsonrpc: "2.0", id: item.id, result: true })));
    },
  });
  const app = await startApp(router);
  t.after(() => app.close());

  const ten = Array.from({ length: 10 }, (_, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: "getSlot",
  }));
  const okRes = await fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ten),
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.length, 10);
  assert.equal(calls, 1);

  const eleven = Array.from({ length: 11 }, (_, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: "getSlot",
  }));
  const badRes = await fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(eleven),
  });
  assert.equal(badRes.status, 400);
  const badJson = await badRes.json();
  assert.equal(badJson.error.code, -32600);
  assert.equal(calls, 1);
});

test("requestAirdrop and admin methods are rejected without calling upstream", async (t) => {
  let calls = 0;
  const router = createRpcProxyRouter({
    upstreamUrl: "http://upstream.invalid/",
    fetchImpl: async () => {
      calls += 1;
      return upstreamJson({ jsonrpc: "2.0", id: 1, result: null });
    },
  });
  const app = await startApp(router);
  t.after(() => app.close());
  for (const method of ["requestAirdrop", "setLogFilter", "setAccount", "getLeaderSchedule"]) {
    const res = await fetch(app.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: [] }),
    });
    assert.equal(res.status, 403, method);
    const json = await res.json();
    assert.equal(json.id, 7);
    assert.equal(json.error.code, -32601);
    assert.match(json.error.message, /not allowed/i);
  }
  assert.equal(calls, 0);
});

test("rejects bodies over 256 KiB with 413", async (t) => {
  let calls = 0;
  const router = createRpcProxyRouter({
    upstreamUrl: "http://upstream.invalid/",
    fetchImpl: async () => {
      calls += 1;
      return upstreamJson({ jsonrpc: "2.0", id: 1, result: null });
    },
  });
  const app = await startApp(router);
  t.after(() => app.close());
  const huge = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getSlot",
    params: ["x".repeat(260 * 1024)],
  });
  const res = await fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: huge,
  });
  assert.equal(res.status, 413);
  const json = await res.json();
  assert.equal(json.error.code, -32600);
  assert.equal(calls, 0);
});

test("rejects invalid JSON with 400 parse error", async (t) => {
  const router = createRpcProxyRouter({
    upstreamUrl: "http://upstream.invalid/",
    fetchImpl: async () => upstreamJson({}),
  });
  const app = await startApp(router);
  t.after(() => app.close());
  const res = await fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(json.error.code, -32700);
});

test("per-IP rate limit returns 429 after the configured allowance", async (t) => {
  let calls = 0;
  const router = createRpcProxyRouter({
    upstreamUrl: "http://upstream.invalid/",
    fetchImpl: async () => {
      calls += 1;
      return upstreamJson({ jsonrpc: "2.0", id: 1, result: "ok" });
    },
    rateLimitMax: 3,
    rateLimitWindowMs: 60_000,
  });
  const app = await startApp(router);
  t.after(() => app.close());
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(app.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "getSlot" }),
    });
    assert.equal(res.status, 200);
  }
  const limited = await fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "getSlot" }),
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  const json = await limited.json();
  assert.equal(json.error.code, -32005);
  assert.equal(calls, 3);
});

