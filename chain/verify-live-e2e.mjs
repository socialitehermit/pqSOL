#!/usr/bin/env node
/**
 * Live end-to-end proof against Slot-0 Edgenet Mainnet + edgenet-web + edgenet-cosigner.
 * Uses deployer.json (100 EDGE operational account) so the 1,000,000,000 EDGE bridge vault
 * remains 100% untouched.
 */
import fs from "node:fs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire("/opt/pqsol/backend/package.json");
const {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} = require("@solana/web3.js");
const {
  createAssociatedTokenAccountIdempotentInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMint,
} = require("@solana/spl-token");

import {
  buildBuyInstruction,
  buildCreateMarketInstruction,
  buildSellInstruction,
  deriveBurnSinkPda,
  deriveMarketConfigPda,
  deriveTreasuryPda,
} from "../backend/src/programs.js";

const WEB = process.env.WEB_URL || "http://127.0.0.1:3500";
const RPC = process.env.EDGENET_RPC_URL || "http://127.0.0.1:8899";
const DEPLOY = JSON.parse(fs.readFileSync("/opt/pqsol/deploy.json", "utf8"));
const GENESIS = JSON.parse(fs.readFileSync("/var/lib/edgenet-l1/genesis-info.json", "utf8"));

const loadKp = (p) =>
  Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));

async function httpJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const deployer = loadKp("/var/lib/edgenet-l1/keys/deployer.json");
  const ammProgramId = new PublicKey(DEPLOY.ammProgramId);
  const bridgeProgramId = DEPLOY.bridgeProgramId;
  const bridgeVaultPda = new PublicKey(GENESIS.pdas.bridgeVault);
  const burnSinkPda = deriveBurnSinkPda(ammProgramId);
  const treasuryPda = deriveTreasuryPda(ammProgramId);

  console.log("1. Checking /api/network & public /rpc...");
  const net = await httpJson(`${WEB}/api/network`);
  assert.equal(net.status, 200, `GET /api/network failed: ${JSON.stringify(net.body)}`);
  assert.equal(net.body.genesisHash, GENESIS.genesisHash);
  assert.ok(Number(net.body.slot) > 0, "validator slot must be > 0");
  assert.equal(Number(net.body.bridgeVaultEdge), 1000000000, "bridge vault must hold 1B EDGE");
  console.log(`   OK: slot=${net.body.slot}, genesis=${net.body.genesisHash}, vault=${net.body.bridgeVaultEdge} EDGE`);

  console.log("2. Confirming NO FAUCET (public /rpc rejects requestAirdrop)...");
  const airdrop = await httpJson(`${WEB}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "requestAirdrop", params: [deployer.publicKey.toBase58(), 1_000_000_000] }),
  });
  assert.ok(airdrop.body?.error, "requestAirdrop must be rejected");
  const rpcSlot = await httpJson(`${WEB}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getGenesisHash", params: [] }),
  });
  assert.equal(rpcSlot.status, 200);
  assert.equal(rpcSlot.body.result, GENESIS.genesisHash);
  console.log("   OK: requestAirdrop blocked, getGenesisHash verified via /rpc");

  console.log("3. Checking /bridge-programs.json & /api/bridge/status...");
  const manifest = await httpJson(`${WEB}/bridge-programs.json`);
  assert.equal(manifest.status, 200);
  assert.equal(manifest.body.edgenet.bridgeProgramId, bridgeProgramId);
  assert.equal(manifest.body.edgenet.ammProgramId, ammProgramId.toBase58());
  assert.equal(manifest.body.edgenet.genesisHash, GENESIS.genesisHash);
  const bStatus = await httpJson(`${WEB}/api/bridge/status`);
  assert.equal(bStatus.status, 200);
  assert.equal(bStatus.body.rate, "1:1");
  console.log(`   OK: bridge=${bridgeProgramId}, amm=${ammProgramId.toBase58()}`);

  console.log("4. Executing live atomic CreateMarket + CreateATA + Buy + Sell on edge-amm...");
  const trader = Keypair.generate();
  const burnBefore = BigInt(await conn.getBalance(burnSinkPda));
  const treasuryBefore = BigInt(await conn.getBalance(treasuryPda));

  // Fund throwaway test trader with 2 EDGE from deployer (not bridge vault!)
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: deployer.publicKey,
        toPubkey: trader.publicKey,
        lamports: 2_000_000_000,
      }),
    ),
    [deployer],
  );

  const mint = Keypair.generate();
  const traderAta = getAssociatedTokenAddressSync(mint.publicKey, trader.publicKey);
  const createIx = buildCreateMarketInstruction({
    programId: ammProgramId,
    creator: trader.publicKey,
    mint: mint.publicKey,
    creatorAta: traderAta,
    name: "Edge Genesis Test",
    symbol: "ETEST",
    uri: "https://pqsol.xyz/docs",
    initialBuyEdgeLamports: 0n,
    minTokensOut: 0n,
  });
  const ataIx = createAssociatedTokenAccountIdempotentInstruction(
    trader.publicKey,
    traderAta,
    trader.publicKey,
    mint.publicKey,
  );
  const buyIx = buildBuyInstruction({
    programId: ammProgramId,
    buyer: trader.publicKey,
    mint: mint.publicKey,
    buyerTokenAccount: traderAta,
    edgeInLamports: 500_000_000n, // 0.5 EDGE
    minTokensOut: 1n,
  });

  const launchTx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
    createIx,
    ataIx,
    buyIx,
  );
  const launchSig = await sendAndConfirmTransaction(conn, launchTx, [trader, mint]);
  const mintInfo = await getMint(conn, mint.publicKey);
  assert.equal(mintInfo.decimals, 6);
  assert.equal(mintInfo.mintAuthority, null, "mint authority must be permanently revoked");
  assert.equal(mintInfo.supply, 1_000_000_000_000_000n);
  const ataInfo = await getAccount(conn, traderAta);
  assert.ok(ataInfo.amount > 0n, "trader must hold bought tokens");
  console.log(`   OK: atomic launch+buy sig=${launchSig}, bought=${ataInfo.amount} raw tokens`);

  // Sell half the tokens back for native $EDGE
  const sellAmount = ataInfo.amount / 2n;
  const sellIx = buildSellInstruction({
    programId: ammProgramId,
    seller: trader.publicKey,
    mint: mint.publicKey,
    sellerTokenAccount: traderAta,
    tokensIn: sellAmount,
    minEdgeOutLamports: 1n,
  });
  const sellSig = await sendAndConfirmTransaction(conn, new Transaction().add(sellIx), [trader]);
  const burnAfter = BigInt(await conn.getBalance(burnSinkPda));
  const treasuryAfter = BigInt(await conn.getBalance(treasuryPda));
  assert.ok(burnAfter > burnBefore, "BurnSink PDA must receive native $EDGE burn fees");
  assert.ok(treasuryAfter > treasuryBefore, "Treasury PDA must receive native $EDGE treasury fees");
  console.log(
    `   OK: sell sig=${sellSig}, burned_delta=${burnAfter - burnBefore} lamports, treasury_delta=${treasuryAfter - treasuryBefore} lamports`,
  );

  console.log("5. Verifying /api/markets, /api/explorer/tx, /api/explorer/address, and untouched 1B bridge vault...");
  // Wait briefly if the 5s markets cache was warmed by step 1 before launch
  let found = null;
  for (let i = 0; i < 8; i += 1) {
    const mkts = await httpJson(`${WEB}/api/markets`);
    assert.equal(mkts.status, 200);
    found = mkts.body.markets.find((m) => m.mint === mint.publicKey.toBase58());
    if (found) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.ok(found, "live market must appear in GET /api/markets");
  assert.equal(found.symbol, "ETEST");
  assert.ok(Number(found.tradeCount) >= 2, "tradeCount must include buy + sell");

  const expTx = await httpJson(`${WEB}/api/explorer/tx/${launchSig}`);
  assert.equal(expTx.status, 200, `explorer tx lookup failed: ${JSON.stringify(expTx.body)}`);
  assert.equal(expTx.body.signature, launchSig);
  assert.ok(
    (expTx.body.logs ?? []).some((l) => l.includes("EDGE_MARKET_CREATE:")),
    "extended tx metadata must include EDGE_MARKET_CREATE log",
  );
  assert.ok(
    (expTx.body.logs ?? []).some((l) => l.includes("EDGE_TRADE:buy:")),
    "extended tx metadata must include EDGE_TRADE:buy log",
  );

  const expAddr = await httpJson(`${WEB}/api/explorer/address/${trader.publicKey.toBase58()}`);
  assert.equal(expAddr.status, 200);
  const held = (expAddr.body.tokens ?? []).find((t) => t.mint === mint.publicKey.toBase58());
  assert.ok(held && BigInt(held.amount) > 0n, "explorer address view must show trader's remaining token balance");

  const vaultFinal = BigInt(await conn.getBalance(bridgeVaultPda));
  assert.equal(vaultFinal, 1_000_000_000_000_000_000n, "1B EDGE bridge vault must remain untouched");
  console.log(
    `   OK: market indexed (trades=${found.tradeCount}), tx logs verified, address tokens verified (${held.uiAmount} ETEST), bridge vault=1,000,000,000 EDGE`,
  );
  console.log("LIVE E2E PROOF: ALL CHECKS PASSED");
}

main().catch((err) => {
  console.error("LIVE E2E PROOF FAILED:", err);
  process.exit(1);
});
