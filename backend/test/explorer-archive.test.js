import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  getArchiveCursor,
  getPqTxArchive,
  getTxArchive,
  listAddressTxArchive,
  listRecentTxArchive,
  openDatabase,
  setArchiveCursor,
  upsertPqTxArchive,
  upsertTxArchive,
} from "../src/db.js";
import { createExplorerService } from "../src/explorer.js";

const BASE58_SIG = "4".repeat(88);
const BASE58_SIG_2 = "5".repeat(88);
const HEX_SIG = "AB".repeat(32);

function jsonRpcResponse(id, result) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function fakeLegacyTransaction(slot, { account, err = null } = {}) {
  const signer = account ?? Keypair.generate().publicKey.toBase58();
  return {
    version: "legacy",
    slot,
    blockTime: 1798177000 + slot,
    meta: {
      err,
      fee: 5000,
      preBalances: [10000000, 1],
      postBalances: [9995000, 1],
      logMessages: [],
      loadedAddresses: { writable: [], readonly: [] },
    },
    transaction: {
      message: {
        header: {
          numRequiredSignatures: 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 1,
        },
        staticAccountKeys: [signer, TOKEN_PROGRAM_ID.toBase58()],
        compiledInstructions: [],
      },
    },
  };
}

test("tx_archive helpers upsert, read, list by recent and by address, and cursor roundtrip", () => {
  const db = openDatabase(":memory:");
  const accountA = Keypair.generate().publicKey.toBase58();
  const accountB = Keypair.generate().publicKey.toBase58();

  assert.equal(
    upsertTxArchive(
      {
        signature: BASE58_SIG,
        slot: 120,
        blockTime: 1798177120,
        version: "legacy",
        isPostQuantum: false,
        status: "success",
        fee: 5000,
        summary: { signature: BASE58_SIG, slot: 120, fee: 5000, err: null },
        accounts: [accountA, accountB],
      },
      db,
    ),
    true,
  );

  // Hex V2 ids are normalized to lowercase.
  assert.equal(
    upsertTxArchive(
      {
        signature: HEX_SIG,
        slot: 200,
        blockTime: 1798177200,
        version: "2",
        isPostQuantum: true,
        status: "failed",
        fee: 10000,
        summary: { signature: HEX_SIG.toLowerCase(), slot: 200, fee: 10000, err: { InstructionError: [0, "Custom"] } },
        accounts: [accountA],
      },
      db,
    ),
    true,
  );

  const stored = getTxArchive(BASE58_SIG, db);
  assert.ok(stored);
  assert.equal(stored.signature, BASE58_SIG);
  assert.equal(stored.slot, 120);
  assert.equal(stored.blockTime, 1798177120);
  assert.equal(stored.version, "legacy");
  assert.equal(stored.isPostQuantum, false);
  assert.equal(stored.status, "success");
  assert.equal(stored.fee, 5000);
  assert.equal(stored.summary.fee, 5000);

  const storedHex = getTxArchive(HEX_SIG.toUpperCase(), db);
  assert.ok(storedHex);
  assert.equal(storedHex.signature, HEX_SIG.toLowerCase());
  assert.equal(storedHex.isPostQuantum, true);
  assert.equal(storedHex.status, "failed");
  assert.deepEqual(storedHex.summary.err, { InstructionError: [0, "Custom"] });

  // Idempotent update replaces summary and account snapshot.
  upsertTxArchive(
    {
      signature: BASE58_SIG,
      slot: 120,
      blockTime: 1798177120,
      version: "legacy",
      isPostQuantum: false,
      status: "success",
      fee: 7000,
      summary: { signature: BASE58_SIG, slot: 120, fee: 7000, updated: true },
      accounts: [accountB],
    },
    db,
  );
  assert.equal(getTxArchive(BASE58_SIG, db).fee, 7000);
  assert.equal(getTxArchive(BASE58_SIG, db).summary.updated, true);
  assert.equal(listAddressTxArchive(accountA, 25, db).length, 1);
  assert.equal(listAddressTxArchive(accountB, 25, db).length, 1);

  const recent = listRecentTxArchive(25, db);
  assert.deepEqual(
    recent.map((row) => row.signature),
    [HEX_SIG.toLowerCase(), BASE58_SIG],
  );
  assert.deepEqual(
    listRecentTxArchive(1, db).map((row) => row.slot),
    [200],
  );

  const byAccount = listAddressTxArchive(accountA, 25, db);
  assert.equal(byAccount.length, 1);
  assert.equal(byAccount[0].signature, HEX_SIG.toLowerCase());
  assert.equal(byAccount[0].slot, 200);
  assert.equal(byAccount[0].isPostQuantum, true);
  assert.deepEqual(byAccount[0].err, { InstructionError: [0, "Custom"] });

  assert.equal(getArchiveCursor("last_archived_slot", db), null);
  setArchiveCursor("last_archived_slot", 999, db);
  assert.equal(getArchiveCursor("last_archived_slot", db), "999");
  db.close();
});

test("explorer.getTransaction falls back to tx_archive when RPC returns null (pruned RocksDB)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
    return jsonRpcResponse(req.id, null);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const db = openDatabase(":memory:");
  const signer = Keypair.generate().publicKey.toBase58();
  upsertTxArchive(
    {
      signature: BASE58_SIG,
      slot: 777,
      blockTime: 1798177777,
      version: "legacy",
      isPostQuantum: false,
      status: "success",
      fee: 5000,
      summary: {
        signature: BASE58_SIG,
        slot: 777,
        blockTime: 1798177777,
        version: "legacy",
        isPostQuantum: false,
        signatureScheme: "ed25519",
        status: "success",
        confirmationStatus: "confirmed",
        err: null,
        fee: 5000,
        feeEdge: 0.000005,
        signers: [signer],
        accounts: [signer],
        instructions: [],
        logs: [],
        preBalances: [10000000],
        postBalances: [9995000],
      },
      accounts: [signer],
    },
    db,
  );

  const wireBase64 = Buffer.alloc(3898, 0x42).toString("base64");
  upsertTxArchive(
    {
      signature: HEX_SIG,
      slot: 888,
      blockTime: 1798177888,
      version: "2",
      isPostQuantum: true,
      status: "success",
      fee: 5000,
      summary: {
        signature: HEX_SIG.toLowerCase(),
        slot: 888,
        blockTime: 1798177888,
        version: 2,
        isPostQuantum: true,
        signatureScheme: "ml-dsa-44",
        status: "success",
        err: null,
        fee: 5000,
        signers: [signer],
        accounts: [signer],
        instructions: [],
        logs: [],
        preBalances: [10000000],
        postBalances: [9995000],
      },
      accounts: [signer],
    },
    db,
  );
  upsertPqTxArchive(
    {
      txid: HEX_SIG,
      slot: 888,
      blockTime: 1798177888,
      wireBytes: 3898,
      wireBase64,
      summary: { signature: HEX_SIG.toLowerCase(), slot: 888 },
    },
    db,
  );

  const explorer = createExplorerService({ rpcUrl: "http://mock.invalid/", db });

  const legacy = await explorer.getTransaction(BASE58_SIG);
  assert.equal(legacy.signature, BASE58_SIG);
  assert.equal(legacy.slot, 777);
  assert.equal(legacy.archived, true);
  assert.equal(legacy.version, "legacy");
  assert.equal(legacy.isPostQuantum, false);
  assert.equal(legacy.signatureScheme, "ed25519");
  assert.equal(legacy.fee, 5000);
  assert.deepEqual(legacy.accounts, [signer]);

  const pq = await explorer.getTransaction(HEX_SIG.toUpperCase());
  assert.equal(pq.signature, HEX_SIG.toLowerCase());
  assert.equal(pq.slot, 888);
  assert.equal(pq.archived, true);
  assert.equal(pq.version, 2);
  assert.equal(pq.isPostQuantum, true);
  assert.equal(pq.signatureScheme, "ml-dsa-44");
  assert.equal(pq.wireBytes, 3898);
  assert.equal(pq.wireBase64, wireBase64);
  assert.ok(getPqTxArchive(HEX_SIG, db));

  db.close();
});

test("explorer.getTransaction persists live transactions into tx_archive and accounts", async (t) => {
  const originalFetch = globalThis.fetch;
  const signer = Keypair.generate().publicKey.toBase58();
  const tx = fakeLegacyTransaction(901, { account: signer });
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
    let result = null;
    if (req.method === "getTransaction") result = tx;
    else if (req.method === "getSignatureStatuses") {
      result = { value: [{ confirmationStatus: "finalized", err: null }] };
    }
    return jsonRpcResponse(req.id, result);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const db = openDatabase(":memory:");
  const explorer = createExplorerService({ rpcUrl: "http://mock.invalid/", db });
  const live = await explorer.getTransaction(BASE58_SIG_2);
  assert.equal(live.archived, false);
  assert.equal(live.slot, 901);

  const archived = getTxArchive(BASE58_SIG_2, db);
  assert.ok(archived);
  assert.equal(archived.slot, 901);
  assert.equal(archived.status, "success");
  assert.equal(archived.isPostQuantum, false);

  const bySigner = listAddressTxArchive(signer, 25, db);
  assert.equal(bySigner.length, 1);
  assert.equal(bySigner[0].signature, BASE58_SIG_2);

  const byProgram = listAddressTxArchive(TOKEN_PROGRAM_ID.toBase58(), 25, db);
  assert.equal(byProgram.length, 1);
  db.close();
});

test("explorer.getAddress returns archived signatures when live RPC returns [] (pruned RocksDB)", async (t) => {
  const address = Keypair.generate().publicKey;
  const canonical = address.toBase58();
  const db = openDatabase(":memory:");

  upsertTxArchive(
    {
      signature: BASE58_SIG,
      slot: 100,
      blockTime: 1798177100,
      version: "legacy",
      isPostQuantum: false,
      status: "success",
      fee: 5000,
      summary: { signature: BASE58_SIG, slot: 100, err: null },
      accounts: [canonical],
    },
    db,
  );
  upsertTxArchive(
    {
      signature: HEX_SIG,
      slot: 300,
      blockTime: 1798177300,
      version: "2",
      isPostQuantum: true,
      status: "success",
      fee: 5000,
      summary: { signature: HEX_SIG.toLowerCase(), slot: 300, err: null },
      accounts: [canonical],
    },
    db,
  );

  const connection = {
    async getBalance() {
      return 1000;
    },
    async getAccountInfo() {
      return { executable: false, owner: TOKEN_PROGRAM_ID };
    },
    async getParsedTokenAccountsByOwner() {
      return { value: [] };
    },
    async getSignaturesForAddress() {
      return [];
    },
  };

  const explorer = createExplorerService({ connection, db });
  const result = await explorer.getAddress(canonical);
  assert.equal(result.address, canonical);
  assert.equal(result.signatures.length, 2);
  assert.deepEqual(
    result.signatures.map((entry) => entry.signature),
    [HEX_SIG.toLowerCase(), BASE58_SIG],
  );
  assert.equal(result.signatures[0].slot, 300);
  assert.equal(result.signatures[0].isPostQuantum, true);
  assert.equal(result.signatures[0].version, 2);
  assert.equal(result.signatures[0].archived, true);
  assert.equal(result.signatures[1].slot, 100);
  assert.equal(result.signatures[1].isPostQuantum, false);

  // Live entries are merged and deduplicated against archived ones.
  const liveConnection = {
    ...connection,
    async getSignaturesForAddress() {
      return [
        { signature: BASE58_SIG, slot: 100, blockTime: 1798177100, err: null, confirmationStatus: "confirmed" },
        { signature: BASE58_SIG_2, slot: 400, blockTime: 1798177400, err: null, confirmationStatus: "confirmed" },
      ];
    },
  };
  const explorer2 = createExplorerService({ connection: liveConnection, db });
  const merged = await explorer2.getAddress(canonical);
  assert.deepEqual(
    merged.signatures.map((entry) => entry.signature),
    [BASE58_SIG_2, HEX_SIG.toLowerCase(), BASE58_SIG],
  );
  assert.equal(merged.signatures[2].confirmationStatus, "confirmed");
  db.close();
});

test("syncArchiveOnce initializes the cursor, scans bounded chunks, skips empty slots and archives txs", async (t) => {
  const originalFetch = globalThis.fetch;
  const signer = Keypair.generate().publicKey.toBase58();
  const db = openDatabase(":memory:");
  const blockCalls = [];
  let finalizedSlot = 2000;
  const tx = fakeLegacyTransaction(2005, { account: signer });

  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
    let result = null;
    if (req.method === "getSlot") result = finalizedSlot;
    else if (req.method === "getBlock") {
      blockCalls.push(req);
      const slot = req.params[0];
      result = {
        blockhash: "11111111111111111111111111111111",
        previousBlockhash: "11111111111111111111111111111111",
        parentSlot: slot - 1,
        blockTime: 1798177000 + slot,
        signatures: slot === 2005 ? [BASE58_SIG_2] : [],
      };
    } else if (req.method === "getTransaction") {
      result = tx;
    } else if (req.method === "getSignatureStatuses") {
      result = { value: [{ confirmationStatus: "finalized", err: null }] };
    }
    return jsonRpcResponse(req.id, result);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const explorer = createExplorerService({ rpcUrl: "http://mock.invalid/", db });

  const init = await explorer.syncArchiveOnce();
  assert.equal(init.initialized, true);
  assert.equal(init.cursor, 1950);
  assert.equal(getArchiveCursor("last_archived_slot", db), "1950");
  assert.equal(blockCalls.length, 0);

  // Advance finalized slot so the next chunk is bounded to 60 slots (1951..2010).
  finalizedSlot = 2050;
  const progress = await explorer.syncArchiveOnce();
  assert.equal(progress.scanned, 60);
  assert.equal(progress.nonEmptyBlocks, 1);
  assert.equal(progress.archived, 1);
  assert.equal(progress.cursor, 2010);
  assert.equal(getArchiveCursor("last_archived_slot", db), "2010");
  assert.equal(blockCalls.length, 60);

  const options = blockCalls[0].params[1];
  assert.equal(options.encoding, "json");
  assert.equal(options.transactionDetails, "signatures");
  assert.equal(options.rewards, false);
  assert.equal(options.maxSupportedTransactionVersion, 2);
  assert.equal(options.commitment, "finalized");

  // Empty slots wrote nothing; only the non-empty block's tx was archived.
  const recent = listRecentTxArchive(25, db);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].signature, BASE58_SIG_2);
  assert.equal(recent[0].slot, 2005);
  assert.equal(listAddressTxArchive(signer, 25, db).length, 1);
  db.close();
});
