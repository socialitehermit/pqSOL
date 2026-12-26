import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  base58Decode,
  base58Encode,
  isValidEdgenetTxSig,
  normalizeRpcTransaction,
  withAgave5ProgramAccounts,
} from "../src/util.js";
import { inspectReturnToMainnetTransaction } from "../src/bridge.js";
import {
  deriveBridgeConfigPda,
  deriveBridgeVaultPda,
  formatReturnLog,
} from "../src/programs.js";

test("isValidEdgenetTxSig accepts both base58 64-byte Ed25519 and 64-char hex V2 txids", () => {
  assert.equal(
    isValidEdgenetTxSig("1eea833175ff49eb59f0d2e9bb7df21e3b427918a9b6c558abf711435c0b2be4"),
    true,
  );
  assert.equal(
    isValidEdgenetTxSig("1EEA833175FF49EB59F0D2E9BB7DF21E3B427918A9B6C558ABF711435C0B2BE4"),
    true,
  );
  assert.equal(isValidEdgenetTxSig(base58Encode(Buffer.alloc(64, 0x55))), true);
  assert.equal(isValidEdgenetTxSig("1".repeat(88)), false);
  assert.equal(isValidEdgenetTxSig("1eea8331"), false);
  assert.equal(isValidEdgenetTxSig("OOOO".repeat(16)), false);
});

test("normalizeRpcTransaction decodes raw V2 ReturnToMainnet JSON-RPC response for bridge verification", () => {
  const programId = Keypair.generate().publicKey;
  const user = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const configPda = deriveBridgeConfigPda(programId);
  const vaultPda = deriveBridgeVaultPda(programId);
  const amountLamports = 25_000_000_000n; // 25 PQSOL

  const ixData = Buffer.alloc(41);
  ixData[0] = 2; // ReturnToMainnet
  ixData.writeBigUInt64LE(amountLamports, 1);
  recipient.toBuffer().copy(ixData, 9);

  // Base58 roundtrip check
  const b58 = base58Encode(ixData);
  assert.deepEqual(base58Decode(b58), ixData);

  const rawV2Tx = {
    version: 2,
    slot: 12345,
    meta: {
      err: null,
      logMessages: [
        `Program ${programId.toBase58()} invoke [1]`,
        `Program log: ${formatReturnLog(user, recipient, amountLamports)}`,
        `Program ${programId.toBase58()} success`,
      ],
    },
    transaction: {
      message: {
        header: {
          numRequiredSignatures: 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 2,
        },
        accountKeys: [
          user.toBase58(),
          configPda.toBase58(),
          vaultPda.toBase58(),
          SystemProgram.programId.toBase58(),
          programId.toBase58(),
        ],
        instructions: [
          {
            programIdIndex: 4,
            accounts: [0, 1, 2, 3],
            data: b58,
          },
        ],
      },
    },
  };

  const normalized = normalizeRpcTransaction(rawV2Tx);
  const parsed = inspectReturnToMainnetTransaction(normalized, { programId });
  assert.equal(parsed.amountLamports, amountLamports);
  assert.equal(parsed.mainnetRecipient, recipient.toBase58());
  assert.equal(parsed.user, user.toBase58());
  assert.equal(parsed.splRaw, amountLamports / 1000n);
});

test("withAgave5ProgramAccounts falls back on -32601 Method not found, filters memcmp/dataSize, and caches seen sigs", async () => {
  const programId = Keypair.generate().publicKey;
  const matchingPda = Keypair.generate().publicKey;
  const wrongDiscPda = Keypair.generate().publicKey;
  const foreignAcct = Keypair.generate().publicKey;
  const disc = Buffer.from("PQLST001", "ascii");
  const matchingData = Buffer.concat([disc, Buffer.alloc(96, 0xaa)]);
  const wrongDiscData = Buffer.concat([Buffer.from("PQOFR001", "ascii"), Buffer.alloc(96, 0xbb)]);

  let gpaCalls = 0;
  let txFetchCalls = 0;
  const mockConn = {
    async getProgramAccounts() {
      gpaCalls += 1;
      throw new Error("failed to get accounts owned by program: Method not found (-32601)");
    },
    async getSignaturesForAddress() {
      return [{ signature: "ab".repeat(32), err: null }];
    },
    async getTransaction() {
      txFetchCalls += 1;
      return {
        version: 2,
        transaction: {
          message: {
            accountKeys: [
              matchingPda.toBase58(),
              wrongDiscPda.toBase58(),
              foreignAcct.toBase58(),
              programId.toBase58(),
            ],
            instructions: [],
          },
        },
      };
    },
    async getMultipleAccountsInfo(keys) {
      return keys.map((k) => {
        const s = k.toBase58();
        if (s === matchingPda.toBase58()) return { owner: programId, data: matchingData, lamports: 1000 };
        if (s === wrongDiscPda.toBase58()) return { owner: programId, data: wrongDiscData, lamports: 1000 };
        if (s === foreignAcct.toBase58()) return { owner: SystemProgram.programId, data: matchingData, lamports: 1000 };
        return null;
      });
    },
  };

  withAgave5ProgramAccounts(mockConn);

  const res1 = await mockConn.getProgramAccounts(programId, {
    filters: [
      { dataSize: 104 },
      { memcmp: { offset: 0, bytes: base58Encode(disc) } },
    ],
  });
  assert.equal(res1.length, 1);
  assert.equal(res1[0].pubkey.toBase58(), matchingPda.toBase58());
  assert.equal(gpaCalls, 1);
  assert.equal(txFetchCalls, 1);

  // Second call skips native getProgramAccounts (remembered -32601) and skips already-seen sigs.
  const res2 = await mockConn.getProgramAccounts(programId, {
    filters: [{ memcmp: { offset: 0, bytes: base58Encode(disc) } }],
  });
  assert.equal(res2.length, 1);
  assert.equal(gpaCalls, 1);
  assert.equal(txFetchCalls, 1);
});
