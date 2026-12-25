import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  ML_DSA_44_PUBLIC_KEY_BYTES,
  ML_DSA_44_SEED_BYTES,
  ML_DSA_44_SIGNATURE_BYTES,
  SCHEME_ED25519,
  SCHEME_ML_DSA_44,
  V2_PREFIX,
  base58Encode,
  buildSignedV2Transaction,
  compileV2Message,
  computeV2TxId,
  deriveMlDsa44Keypair,
  signMlDsa44,
  verifyMlDsa44,
} from "../src/pq.js";
import {
  createExplorerService,
  isValidTxLookup,
} from "../src/explorer.js";

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i);
const BLOCKHASH_BYTES = new Uint8Array(32).fill(7);
const BLOCKHASH = base58Encode(BLOCKHASH_BYTES);
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

test("deriveMlDsa44Keypair is deterministic for a 32-byte seed", () => {
  assert.equal(SEED.length, ML_DSA_44_SEED_BYTES);
  const a = deriveMlDsa44Keypair(SEED);
  const b = deriveMlDsa44Keypair(SEED);
  assert.equal(a.scheme, SCHEME_ML_DSA_44);
  assert.equal(a.type, "ml-dsa-44");
  assert.equal(a.addressBase58, "ANs5WiVVQwFjf89gEkMyDbSHCfKm2UznpRjMCkhfaRGz");
  assert.equal(a.bump, 253);
  assert.equal(a.addressBase58, b.addressBase58);
  assert.equal(a.bump, b.bump);
  assert.equal(a.publicKey.length, ML_DSA_44_PUBLIC_KEY_BYTES);
  assert.deepEqual(Buffer.from(a.publicKey), Buffer.from(b.publicKey));
  assert.deepEqual(a.seed, SEED);

  const other = deriveMlDsa44Keypair(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  assert.notEqual(other.addressBase58, a.addressBase58);
  assert.notDeepEqual(Buffer.from(other.publicKey), Buffer.from(a.publicKey));
});

test("deriveMlDsa44Keypair rejects non-32-byte seeds", () => {
  assert.throws(() => deriveMlDsa44Keypair(new Uint8Array(31)), /32 bytes/);
});

test("signMlDsa44 / verifyMlDsa44 accept a valid signature and reject tampering", () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const message = Uint8Array.from([0x82, 1, 2, 3, 4, 5, 6, 7]);
  const signature = signMlDsa44(message, kp);
  assert.equal(signature.length, ML_DSA_44_SIGNATURE_BYTES);

  const base = {
    signature,
    message,
    publicKey: kp.publicKey,
    address: kp.addressBase58,
    bump: kp.bump,
  };
  assert.equal(verifyMlDsa44(base), true);

  // Flip one bit inside the 2,420-byte signature.
  const bitFlipped = signature.slice();
  bitFlipped[1337] ^= 0x01;
  assert.equal(verifyMlDsa44({ ...base, signature: bitFlipped }), false);

  // Flip one bit inside the signed message.
  const msgFlipped = message.slice();
  msgFlipped[3] ^= 0x80;
  assert.equal(verifyMlDsa44({ ...base, message: msgFlipped }), false);

  // Wrong public key / address / bump / truncated signature.
  const other = deriveMlDsa44Keypair(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  assert.equal(verifyMlDsa44({ ...base, publicKey: other.publicKey }), false);
  assert.equal(verifyMlDsa44({ ...base, address: other.addressBase58, bump: other.bump }), false);
  assert.equal(verifyMlDsa44({ ...base, bump: (kp.bump + 1) & 0xff }), false);
  assert.equal(verifyMlDsa44({ ...base, signature: signature.subarray(0, 100) }), false);
});

test("computeV2TxId returns exact 64-char lowercase hex BLAKE3 domain hash", () => {
  const id = computeV2TxId(Uint8Array.of(1, 2, 3));
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(id, "42117fe1b4ec74545cadd65db720168ec757fc55dfdb7c824e77d04251ff5614");
  assert.equal(computeV2TxId(Uint8Array.of(1, 2, 3)), id);
  assert.notEqual(computeV2TxId(Uint8Array.of(1, 2, 4)), id);
  assert.equal(computeV2TxId(new Uint8Array(0)), "794a539e81ca6392362871431c3db146c088f025db658ed4d7047d6f7e4cf7b8");
});

test("compileV2Message builds the exact SIMD-0385 / SIMD-0759 V2 message", () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const recipient = Keypair.generate().publicKey;
  const ix = SystemProgram.transfer({
    fromPubkey: kp.address,
    toPubkey: recipient,
    lamports: 1000n,
  });
  const first = compileV2Message({
    feePayer: kp.addressBase58,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
  });
  const second = compileV2Message({
    feePayer: kp.addressBase58,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
  });
  assert.deepEqual(first.messageBytes, second.messageBytes);
  assert.equal(first.messageBytes.length, 164);
  assert.equal(first.messageBytes[0], V2_PREFIX);
  assert.deepEqual(Array.from(first.messageBytes.subarray(1, 4)), [1, 0, 1]);
  assert.equal(
    Buffer.from(first.messageBytes.subarray(4, 8)).readUInt32LE(0),
    0b1100,
  );
  assert.deepEqual(
    Buffer.from(first.messageBytes.subarray(8, 40)),
    Buffer.from(BLOCKHASH_BYTES),
  );
  assert.equal(first.messageBytes[40], 1); // numIx
  assert.equal(first.messageBytes[41], 3); // feePayer, recipient, system program
  assert.equal(first.numRequiredSignatures, 1);
  assert.deepEqual(
    first.accountKeys.map((k) => k.toBase58()),
    [kp.addressBase58, recipient.toBase58(), SYSTEM_PROGRAM],
  );
  assert.deepEqual(
    first.signerKeys.map((k) => k.toBase58()),
    [kp.addressBase58],
  );
});

test("buildSignedV2Transaction produces a 3,898-byte V2 wire tx with exact txid", () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const recipient = Keypair.generate().publicKey;
  const ix = SystemProgram.transfer({
    fromPubkey: kp.address,
    toPubkey: recipient,
    lamports: 1000n,
  });
  const built = buildSignedV2Transaction({
    feePayer: kp.addressBase58,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
    signers: [kp],
  });

  assert.equal(built.messageBytes.length, 164);
  assert.equal(built.wireBytes.length, 3898);
  assert.equal(built.signatures.length, 1);
  assert.equal(built.signatures[0].scheme, "ml-dsa-44");
  assert.equal(built.signatures[0].bump, kp.bump);
  assert.equal(built.signatures[0].publicKeyBytes, 1312);
  assert.equal(built.signatures[0].signatureBytes, 2420);
  assert.ok(built.signatures[0].signMs >= 0);

  // Wire = message || [0x01, bump, pk(1312), sig(2420)]
  const typed = built.wireBytes.subarray(built.messageBytes.length);
  assert.equal(typed.length, 1 + 1 + 1312 + 2420);
  assert.equal(typed[0], SCHEME_ML_DSA_44);
  assert.equal(typed[1], kp.bump);
  assert.deepEqual(
    Buffer.from(typed.subarray(2, 2 + 1312)),
    Buffer.from(kp.publicKey),
  );
  const embeddedSig = typed.subarray(2 + 1312);
  assert.equal(
    verifyMlDsa44({
      signature: embeddedSig,
      message: built.messageBytes,
      publicKey: kp.publicKey,
      address: kp.addressBase58,
      bump: kp.bump,
    }),
    true,
  );

  // Exact 64-char hex txid = BLAKE3("solana-tx-message-v1" || messageBytes)
  assert.match(built.txid, /^[0-9a-f]{64}$/);
  assert.equal(built.txid, computeV2TxId(built.messageBytes));
  assert.equal(Buffer.from(built.base64, "base64").length, 3898);
  assert.deepEqual(Buffer.from(built.base64, "base64"), Buffer.from(built.wireBytes));
});

test("buildSignedV2Transaction supports mixed ML-DSA-44 + Ed25519 signers", () => {
  const pqKp = deriveMlDsa44Keypair(SEED);
  const edKp = Keypair.generate();
  const signerAddress = edKp.publicKey.toBase58();
  const data = Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]); // System transfer 1 lamport
  const ix = {
    programId: SYSTEM_PROGRAM,
    keys: [
      { pubkey: pqKp.addressBase58, isSigner: true, isWritable: true },
      { pubkey: signerAddress, isSigner: true, isWritable: true },
    ],
    data,
  };
  const built = buildSignedV2Transaction({
    feePayer: pqKp.addressBase58,
    recentBlockhash: BLOCKHASH_BYTES,
    instructions: [ix],
    signers: [
      pqKp,
      {
        scheme: SCHEME_ED25519,
        address: signerAddress,
        sign: (message) => ed25519.sign(message, edKp.secretKey.slice(0, 32)),
      },
    ],
  });
  assert.equal(built.messageBytes.length, 164);
  assert.equal(built.wireBytes.length, 164 + (2 + 1312 + 2420) + (1 + 64));
  assert.deepEqual(
    built.signatures.map((s) => s.scheme),
    ["ml-dsa-44", "ed25519"],
  );
  const edSig = built.signatures[1].signature;
  assert.equal(edSig.length, 64);
  assert.equal(
    ed25519.verify(edSig, built.messageBytes, edKp.publicKey.toBytes()),
    true,
  );
  assert.match(built.txid, /^[0-9a-f]{64}$/);
});

test("isValidTxLookup accepts base58 signatures and 64-char hex V2 IDs", () => {
  assert.equal(isValidTxLookup("9f9de2f52e6780f69b759ed1538b12107f78f62a59bfdda415b9a2187a43644e"), true);
  assert.equal(isValidTxLookup("9F9DE2F52E6780F69B759ED1538B12107F78F62A59BFDDA415B9A2187A43644E"), true);
  assert.equal(
    isValidTxLookup("h8SH2APf4vgDDaqCKpAx6q3r9guxAHd7mXduTuvA9c5QRJjiRy5EAfvmuGhCCxUGEYY9HGfqa4np7LsH8C8hNfm"),
    true,
  );
  assert.equal(isValidTxLookup("0x" + "a".repeat(62)), false);
  assert.equal(isValidTxLookup("a".repeat(63)), false);
  assert.equal(isValidTxLookup("not-a-transaction"), false);
});

function fakeV2TransactionResponse({ version = 2, lookup } = {}) {
  const kp = deriveMlDsa44Keypair(SEED);
  const recipient = Keypair.generate().publicKey.toBase58();
  const data = Uint8Array.from([2, 0, 0, 0, 0xe8, 0x03, 0, 0, 0, 0, 0, 0]);
  const isV2 = version === 2;
  const tx = {
    slot: 3613,
    blockTime: 1798177000,
    version: isV2 ? 2 : "legacy",
    meta: {
      err: null,
      fee: 5000,
      preBalances: [10000000, 89979985000, 1],
      postBalances: [4995000, 89984985000, 1],
      logMessages: ["Program 11111111111111111111111111111111 success"],
      loadedAddresses: { writable: [], readonly: [] },
    },
    transaction: {
      signatures: [isV2 ? "y".repeat(5099) : lookup],
      message: {
        accountKeys: [kp.addressBase58, recipient, SYSTEM_PROGRAM],
        header: {
          numRequiredSignatures: 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 1,
        },
        instructions: [
          {
            programIdIndex: 2,
            accounts: [0, 1],
            data: base58Encode(data),
            stackHeight: 1,
          },
        ],
        recentBlockhash: BLOCKHASH,
        ...(isV2 ? { transactionConfig: { computeUnitLimit: 200000 } } : {}),
      },
    },
  };
  return { tx, kp, recipient, data };
}

test("explorer.getTransaction decodes V2 hex tx IDs with maxSupportedTransactionVersion 2", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const txid = "9f9de2f52e6780f69b759ed1538b12107f78f62a59bfdda415b9a2187a43644e";
  const { tx, kp, recipient, data } = fakeV2TransactionResponse({ lookup: txid });
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
    calls.push(req);
    let result = null;
    if (req.method === "getTransaction") result = tx;
    else if (req.method === "getSignatureStatuses") {
      result = {
        context: { slot: 4000 },
        value: [{ confirmationStatus: "finalized", err: null, slot: 3613 }],
      };
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const explorer = createExplorerService({ rpcUrl: "http://mock.invalid/" });
    const out = await explorer.getTransaction(txid.toUpperCase());
    assert.equal(out.signature, txid);
    assert.equal(out.version, 2);
    assert.equal(out.isPostQuantum, true);
    assert.equal(out.signatureScheme, "ml-dsa-44");
    assert.equal(out.status, "success");
    assert.equal(out.confirmationStatus, "finalized");
    assert.deepEqual(out.signers, [kp.addressBase58]);
    assert.deepEqual(out.accounts, [kp.addressBase58, recipient, SYSTEM_PROGRAM]);
    assert.equal(out.instructions.length, 1);
    assert.equal(out.instructions[0].programId, SYSTEM_PROGRAM);
    assert.deepEqual(out.instructions[0].accounts, [kp.addressBase58, recipient]);
    assert.equal(out.instructions[0].data, Buffer.from(data).toString("base64"));

    const txCall = calls.find((c) => c.method === "getTransaction");
    assert.equal(txCall.params[0], txid);
    assert.equal(txCall.params[1].maxSupportedTransactionVersion, 2);
    assert.equal(txCall.params[1].encoding, "json");
    const statusCall = calls.find((c) => c.method === "getSignatureStatuses");
    assert.equal(statusCall.params[0][0], txid);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explorer.getTransaction keeps legacy base58 signatures working", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const legacySig =
    "h8SH2APf4vgDDaqCKpAx6q3r9guxAHd7mXduTuvA9c5QRJjiRy5EAfvmuGhCCxUGEYY9HGfqa4np7LsH8C8hNfm";
  const { tx } = fakeV2TransactionResponse({ version: "legacy", lookup: legacySig });
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
    calls.push(req);
    const result =
      req.method === "getTransaction"
        ? tx
        : req.method === "getSignatureStatuses"
          ? { value: [{ confirmationStatus: "confirmed" }] }
          : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const explorer = createExplorerService({ rpcUrl: "http://mock.invalid/" });
    const out = await explorer.getTransaction(legacySig);
    assert.equal(out.signature, legacySig);
    assert.equal(out.version, "legacy");
    assert.equal(out.isPostQuantum, false);
    assert.equal(out.signatureScheme, "ed25519");
    const txCall = calls.find((c) => c.method === "getTransaction");
    assert.equal(txCall.params[1].maxSupportedTransactionVersion, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explorer.getTransaction rejects malformed transaction IDs", async () => {
  const explorer = createExplorerService({ rpcUrl: "http://mock.invalid/" });
  await assert.rejects(() => explorer.getTransaction("not-a-tx-id"), (err) => {
    assert.equal(err.status, 400);
    return true;
  });
});

test("explorer.getRecent passes maxSupportedTransactionVersion 2 to getBlock", async () => {
  const originalFetch = globalThis.fetch;
  const blockCalls = [];
  const txid = "9f9de2f52e6780f69b759ed1538b12107f78f62a59bfdda415b9a2187a43644e";
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
    let result = null;
    if (req.method === "getSlot") result = 100;
    else if (req.method === "getBlockHeight") result = 100;
    else if (req.method === "getBlocks") result = [96, 97, 98, 99, 100];
    else if (req.method === "getBlock") {
      blockCalls.push(req);
      result = {
        blockHash: "DPLRphWXeXnyRFVQ8EkwZJ9oAj5xQaoc1GkgTgTCKXGz",
        previousBlockhash: "VTVYjkp2ZWRJH8fyPvEAc1GyT5BWVkgQdA1wZRrkniJ",
        parentSlot: req.params[0] - 1,
        blockTime: 1798177000,
        signatures: [txid],
      };
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const explorer = createExplorerService({ rpcUrl: "http://mock.invalid/" });
    const recent = await explorer.getRecent();
    assert.equal(recent.slot, 100);
    assert.equal(recent.recentBlocks.length, 5);
    assert.ok(blockCalls.length >= 1);
    for (const call of blockCalls) {
      assert.equal(call.method, "getBlock");
      assert.equal(call.params[1].maxSupportedTransactionVersion, 2);
    }
    assert.ok(recent.recentTransactions.some((tx) => tx.signature === txid));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
