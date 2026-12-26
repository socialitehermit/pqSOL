import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  base58Decode,
  base58Encode,
  isValidEdgenetTxSig,
  normalizeRpcTransaction,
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
