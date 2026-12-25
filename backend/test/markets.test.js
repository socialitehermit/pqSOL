import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { openDatabase, listKnownMarketMints } from "../src/db.js";
import { createMarketsService } from "../src/markets.js";
import {
  deriveMarketConfigPda,
  derivePoolPda,
  encodePool,
} from "../src/programs.js";

test("discovered market mints persist in SQLite across restarts after ledger pruning", async () => {
  const db = openDatabase(":memory:");
  const programId = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const creator = Keypair.generate().publicKey;
  const poolPda = derivePoolPda(programId, mint);
  const configPda = deriveMarketConfigPda(programId);
  const poolData = encodePool({
    mint,
    creator,
    virtualEdgeReserves: 15_000_000_000_000n,
    virtualTokenReserves: 1_073_000_000_000_000n,
    realEdgeReserves: 1_000_000_000n,
    realTokenReserves: 800_000_000_000_000n,
    totalSupply: 1_000_000_000_000_000n,
    createdSlot: 100n,
    volumeEdge: 1_000_000_000n,
    tradeCount: 1n,
    name: "Edge Cat",
    symbol: "ECAT",
    uri: "https://example.com/meta.json",
  });

  let pruned = false;
  const fakeConnection = {
    async getAccountInfo(pubkey) {
      if (pubkey.equals(configPda)) return null;
      if (pubkey.equals(poolPda)) return { owner: programId, data: poolData };
      return null;
    },
    async getProgramAccounts() {
      // Simulate Agave 5 secondary-index removal
      throw new Error("RPC method getProgramAccounts is disabled");
    },
    async getSignaturesForAddress() {
      if (pruned) return [];
      return [{ signature: "sigCreateMarket1", err: null, slot: 100 }];
    },
    async getTransaction() {
      return {
        meta: {
          logMessages: [
            `Program log: EDGE_MARKET_CREATE:${mint.toBase58()}:${creator.toBase58()}`,
          ],
        },
        transaction: { message: { staticAccountKeys: [], compiledInstructions: [] } },
      };
    },
    async getMultipleAccountsInfo(pdas) {
      return pdas.map((p) =>
        p.equals(poolPda) ? { owner: programId, data: poolData } : null,
      );
    },
  };

  // First run: discovers mint from signature logs and persists to SQLite.
  const svc1 = createMarketsService({
    ammProgramId: programId.toBase58(),
    connection: fakeConnection,
    db,
  });
  const first = await svc1.getMarkets({ force: true });
  assert.equal(first.markets.length, 1);
  assert.equal(first.markets[0].mint, mint.toBase58());
  assert.deepEqual(listKnownMarketMints(db), [mint.toBase58()]);

  // Simulate ledger pruning (old creation signature gone) + backend restart.
  pruned = true;
  const svc2 = createMarketsService({
    ammProgramId: programId.toBase58(),
    connection: fakeConnection,
    db,
  });
  const afterRestart = await svc2.getMarkets({ force: true });
  assert.equal(afterRestart.markets.length, 1);
  assert.equal(afterRestart.markets[0].mint, mint.toBase58());
  assert.equal(afterRestart.markets[0].symbol, "ECAT");

  db.close();
});
