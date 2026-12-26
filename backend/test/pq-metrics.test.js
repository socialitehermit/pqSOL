import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import WebSocket from "ws";
import { openDatabase, upsertPqTxArchive, upsertTxArchive } from "../src/db.js";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  base58Encode,
  buildSignedV2Transaction,
  deriveMlDsa44Keypair,
} from "../src/pq.js";
import {
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  deriveNameRecordPda,
  deriveReverseRecordPda,
} from "../src/names.js";
import {
  BLOCK_MAX_COMPUTE_UNITS,
  MEMO_PROGRAM_ID,
  SHRED_PAYLOAD_BYTES,
  V2_MAX_WIRE_BYTES,
  analyzeBlockPqMetrics,
  analyzeTransactionPqMetrics,
  attachPqFirehoseWs,
  buildProtocolMatrix,
  createPqMetricsRouter,
} from "../src/pq-metrics.js";
import { deriveStPqsolMintPda } from "../src/stake-pool.js";

const BLOCKHASH = base58Encode(Buffer.alloc(32, 0x42));
const BRIDGE_PID = Keypair.generate().publicKey;
const AMM_PID = Keypair.generate().publicKey;
const ESCROW_PID = Keypair.generate().publicKey;
const NAMES_PID = new PublicKey(Buffer.alloc(32, 0x09));
const SQUADS_PID = Keypair.generate().publicKey;
const STAKE_POOL_PID = Keypair.generate().publicKey;

const PROGRAM_IDS = {
  bridgeProgramId: BRIDGE_PID.toBase58(),
  ammProgramId: AMM_PID.toBase58(),
  escrowProgramId: ESCROW_PID.toBase58(),
  namesProgramId: NAMES_PID.toBase58(),
  squadsProgramId: SQUADS_PID.toBase58(),
  stakePoolProgramId: STAKE_POOL_PID.toBase58(),
};

function startServer(router) {
  const app = express();
  app.use(router);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeEd25519Signer(kp) {
  return {
    scheme: 0,
    address: kp.publicKey,
    sign: (msg) => {
      // Deterministic 64-byte dummy Ed25519 signature for wire-size testing.
      const out = new Uint8Array(64);
      out.set(msg.subarray(0, Math.min(32, msg.length)), 0);
      out.set(kp.publicKey.toBytes(), 32);
      return out;
    },
  };
}

function makeRootNameAccount(name, owner, target) {
  const pda = deriveNameRecordPda(NAMES_PID, name);
  const bump = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-name"), Buffer.from(name)],
    NAMES_PID,
  )[1];
  const buf = Buffer.alloc(NAME_RECORD_SIZE);
  NAME_RECORD_DISCRIMINATOR.copy(buf, 0);
  owner.toBuffer().copy(buf, 8);
  target.toBuffer().copy(buf, 40);
  buf.writeBigInt64LE(1_750_000_000n, 72);
  buf.writeBigInt64LE(1_750_000_000n, 80);
  buf[88] = name.length;
  Buffer.from(name, "ascii").copy(buf, 89);
  buf[121] = bump;
  return { pda, info: { owner: NAMES_PID, lamports: 2_000_000, data: buf } };
}

function makeReverseNameAccount(target, name) {
  const pda = deriveReverseRecordPda(NAMES_PID, target);
  const bump = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-reverse"), target.toBuffer()],
    NAMES_PID,
  )[1];
  const buf = Buffer.alloc(REVERSE_RECORD_SIZE);
  REVERSE_RECORD_DISCRIMINATOR.copy(buf, 0);
  target.toBuffer().copy(buf, 8);
  buf[40] = name.length;
  Buffer.from(name, "ascii").copy(buf, 41);
  buf[73] = bump;
  return { pda, info: { owner: NAMES_PID, lamports: 1_500_000, data: buf } };
}

test("analyzes real signed 1-signer ML-DSA-44 V2 wire buffer with exact metrics", () => {
  const signer = deriveMlDsa44Keypair(Buffer.alloc(32, 0x11));
  const recipient = Keypair.generate().publicKey;
  const memoIx = new TransactionInstruction({
    programId: new PublicKey(MEMO_PROGRAM_ID),
    keys: [{ pubkey: signer.address, isSigner: true, isWritable: false }],
    data: Buffer.from("hello pqsol", "utf8"),
  });
  const xferIx = SystemProgram.transfer({
    fromPubkey: signer.address,
    toPubkey: recipient,
    lamports: 1_000_000,
  });
  const signed = buildSignedV2Transaction({
    feePayer: signer.address,
    recentBlockhash: BLOCKHASH,
    instructions: [memoIx, xferIx],
    signers: [signer],
  });

  const m = analyzeTransactionPqMetrics(signed.wireBytes, {
    programIds: PROGRAM_IDS,
    computeUnits: 25_000,
  });

  assert.equal(m.version, 2);
  assert.equal(m.exactWire, true);
  assert.equal(m.mlDsaSigners, 1);
  assert.equal(m.ed25519Signers, 0);
  assert.equal(m.totalSigners, 1);
  assert.equal(m.wireBytes, signed.wireBytes.length);
  assert.equal(m.signatureBytes, ML_DSA_44_TYPED_SIGNATURE_BYTES);
  assert.equal(m.pqOverheadBytes, ML_DSA_44_TYPED_SIGNATURE_BYTES - 64);
  assert.equal(m.classicalEquivalentBytes, signed.messageBytes.length + 64);
  assert.equal(
    m.overheadRatio,
    Math.round((m.wireBytes / m.classicalEquivalentBytes) * 100) / 100,
  );
  assert.equal(m.shredsUsed, Math.ceil(m.wireBytes / SHRED_PAYLOAD_BYTES));
  assert.equal(m.fitsV2Cap, true);
  assert.equal(m.fits8KiB, true);
  assert.equal(m.fits12KiB, true);
  assert.equal(m.computeUnits, 25_000);
  assert.equal(m.decodedInstructions.length, 2);
  assert.equal(m.decodedInstructions[0].program, "Memo");
  assert.equal(m.decodedInstructions[0].memo, "hello pqsol");
  assert.equal(m.decodedInstructions[1].program, "System");
  assert.equal(m.decodedInstructions[1].instruction, "Transfer");
});

test("analyzes mixed ML-DSA-44 + Ed25519 V2 wire tx and decodes all known PQSOL programs", () => {
  const pqSigner = deriveMlDsa44Keypair(Buffer.alloc(32, 0x22));
  const edKp = Keypair.generate();
  const edSigner = makeEd25519Signer(edKp);

  const instructions = [
    new TransactionInstruction({
      programId: BRIDGE_PID,
      keys: [
        { pubkey: pqSigner.address, isSigner: true, isWritable: true },
        { pubkey: edKp.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([1]), // ReleaseToEdgenet
    }),
    new TransactionInstruction({
      programId: AMM_PID,
      keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: true }],
      data: Buffer.from([7]), // CreateMarketPq
    }),
    new TransactionInstruction({
      programId: SQUADS_PID,
      keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: true }],
      data: Buffer.from([0]), // MultisigCreate
    }),
    new TransactionInstruction({
      programId: ESCROW_PID,
      keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: true }],
      data: Buffer.from([3]), // CreateStream
    }),
    new TransactionInstruction({
      programId: NAMES_PID,
      keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: true }],
      data: Buffer.from([8]), // SetRecord
    }),
    new TransactionInstruction({
      programId: STAKE_POOL_PID,
      keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: true }],
      data: Buffer.from([1]), // DepositPqsol
    }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: true }],
      data: Buffer.from([12]), // TransferChecked
    }),
    new TransactionInstruction({
      programId: ASSOCIATED_TOKEN_PROGRAM_ID,
      keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: true }],
      data: Buffer.from([1]), // CreateIdempotent
    }),
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
  ];

  const signed = buildSignedV2Transaction({
    feePayer: pqSigner.address,
    recentBlockhash: BLOCKHASH,
    instructions,
    signers: [pqSigner, edSigner],
  });

  const m = analyzeTransactionPqMetrics(signed.wireBytes, {
    programIds: PROGRAM_IDS,
  });

  assert.equal(m.mlDsaSigners, 1);
  assert.equal(m.ed25519Signers, 1);
  assert.equal(m.totalSigners, 2);
  assert.equal(m.fitsV2Cap, m.wireBytes <= V2_MAX_WIRE_BYTES);
  assert.equal(m.fits8KiB, true);
  assert.equal(m.fits12KiB, true);

  const decoded = m.decodedInstructions.map((i) => `${i.program}:${i.instruction}`);
  assert.deepEqual(decoded, [
    "edge-bridge:ReleaseToEdgenet",
    "edge-amm:CreateMarketPq",
    "pq-squads:MultisigCreate",
    "edge-escrow:CreateStream",
    "edge-names:SetRecord",
    "pq-stake-pool:DepositPqsol",
    "SPL Token:TransferChecked",
    "ATA:CreateIdempotent",
    "ComputeBudget:SetComputeUnitLimit",
  ]);
});

test("rejects invalid raw V2 buffers", () => {
  assert.throws(() => analyzeTransactionPqMetrics(new Uint8Array([0x01, 0x02])), /too short/);
  const bad = new Uint8Array(48);
  bad[0] = 0x80;
  assert.throws(() => analyzeTransactionPqMetrics(bad), /prefix/);
});

test("analyzes JSON-RPC legacy, V0, and Agave 5 V2 getTransaction payloads", () => {
  const k0 = Keypair.generate().publicKey.toBase58();
  const k1 = Keypair.generate().publicKey.toBase58();
  const sys = SystemProgram.programId.toBase58();

  const legacyTx = {
    meta: { computeUnitsConsumed: 450 },
    transaction: {
      signatures: [base58Encode(Buffer.alloc(64, 0xaa))],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        accountKeys: [k0, k1, sys],
        instructions: [{ programIdIndex: 2, accounts: [0, 1], data: base58Encode(Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0])) }],
      },
    },
  };
  const legacyM = analyzeTransactionPqMetrics(legacyTx, { programIds: PROGRAM_IDS });
  assert.equal(legacyM.version, "legacy");
  assert.equal(legacyM.ed25519Signers, 1);
  assert.equal(legacyM.mlDsaSigners, 0);
  assert.equal(legacyM.pqOverheadBytes, 0);
  assert.equal(legacyM.overheadRatio, 1);
  assert.equal(legacyM.decodedInstructions[0].instruction, "Transfer");

  const v0Tx = {
    version: 0,
    meta: { computeUnitsConsumed: 15_000, loadedAddresses: { writable: [k1], readonly: [] } },
    transaction: {
      signatures: [base58Encode(Buffer.alloc(64, 0xbb))],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        staticAccountKeys: [k0, sys],
        addressTableLookups: [{ accountKey: k1, writableIndexes: [0], readonlyIndexes: [] }],
        compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [0, 2], data: base58Encode(Buffer.from([2, 0, 0, 0])) }],
      },
    },
  };
  const v0M = analyzeTransactionPqMetrics(v0Tx, { programIds: PROGRAM_IDS });
  assert.equal(v0M.version, 0);
  assert.equal(v0M.ed25519Signers, 1);
  assert.equal(v0M.accountKeys.length, 3);

  const v2Tx = {
    version: 2,
    meta: { computeUnitsConsumed: 120_000 },
    typedSignatures: [{ scheme: "ml-dsa-44", publicKeyBytes: 1312, signatureBytes: 2420 }],
    transaction: {
      signatures: ["ab".repeat(32)],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        staticAccountKeys: [k0, k1, AMM_PID.toBase58()],
        compiledInstructions: [{ programIdIndex: 2, accountKeyIndexes: [0, 1], data: base58Encode(Buffer.from([13])) }],
      },
    },
  };
  const v2M = analyzeTransactionPqMetrics(v2Tx, { programIds: PROGRAM_IDS });
  assert.equal(v2M.version, 2);
  assert.equal(v2M.mlDsaSigners, 1);
  assert.equal(v2M.ed25519Signers, 0);
  assert.equal(v2M.signatureBytes, ML_DSA_44_TYPED_SIGNATURE_BYTES);
  assert.equal(v2M.pqOverheadBytes, ML_DSA_44_TYPED_SIGNATURE_BYTES - 64);
  assert.equal(v2M.decodedInstructions[0].program, "edge-amm");
  assert.equal(v2M.decodedInstructions[0].instruction, "AmmSwap");
});

test("analyzeBlockPqMetrics computes blowup ratio, shreds, ingress Mbps, CU pct, and bottleneck", () => {
  const k0 = Keypair.generate().publicKey.toBase58();
  const sys = SystemProgram.programId.toBase58();
  const makeV2RpcTx = (cu) => ({
    version: 2,
    meta: { computeUnitsConsumed: cu },
    transaction: {
      signatures: ["cd".repeat(32)],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        staticAccountKeys: [k0, sys],
        compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [0], data: base58Encode(Buffer.from([2, 0, 0, 0])) }],
      },
    },
  });
  const makeLegacyRpcTx = (cu) => ({
    meta: { computeUnitsConsumed: cu },
    transaction: {
      signatures: [base58Encode(Buffer.alloc(64, 0x11))],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        accountKeys: [k0, sys],
        instructions: [{ programIdIndex: 1, accounts: [0], data: base58Encode(Buffer.from([2, 0, 0, 0])) }],
      },
    },
  });

  // Shred-bandwidth bottleneck: 10 ML-DSA-44 txs with low CU
  const pqBlock = {
    parentSlot: 99,
    transactions: Array.from({ length: 10 }, () => makeV2RpcTx(50_000)),
  };
  const bm = analyzeBlockPqMetrics(pqBlock, { programIds: PROGRAM_IDS });
  assert.equal(bm.slot, 100);
  assert.equal(bm.txCount, 10);
  assert.equal(bm.mlDsaTxCount, 10);
  assert.equal(bm.ed25519TxCount, 0);
  assert.equal(bm.totalMlDsaSigners, 10);
  assert.equal(bm.totalDataShreds, Math.ceil(bm.totalWireBytes / SHRED_PAYLOAD_BYTES));
  assert.equal(
    bm.estimatedIngressMbps,
    Math.round(((bm.totalWireBytes * 8 * 5) / 1_000_000) * 100) / 100,
  );
  assert.equal(bm.totalComputeUnits, 500_000);
  assert.equal(
    bm.cuUtilizationPct,
    Math.round((500_000 / BLOCK_MAX_COMPUTE_UNITS) * 100 * 100) / 100,
  );
  assert.ok(bm.blockBlowupRatio > 15);
  assert.equal(bm.bottleneck, "shred-bandwidth");

  // Compute-units bottleneck: 2 legacy txs burning 30M CU total
  const cuBlock = {
    parentSlot: 100,
    transactions: [makeLegacyRpcTx(15_000_000), makeLegacyRpcTx(15_000_000)],
  };
  const bmCu = analyzeBlockPqMetrics(cuBlock, { programIds: PROGRAM_IDS });
  assert.equal(bmCu.ed25519TxCount, 2);
  assert.equal(bmCu.mlDsaTxCount, 0);
  assert.equal(bmCu.blockBlowupRatio, 1);
  assert.equal(bmCu.bottleneck, "compute-units");

  // Balanced: empty block
  const bmEmpty = analyzeBlockPqMetrics({ parentSlot: 5, transactions: [] });
  assert.equal(bmEmpty.txCount, 0);
  assert.equal(bmEmpty.totalDataShreds, 0);
  assert.equal(bmEmpty.bottleneck, "balanced");
});

test("buildProtocolMatrix returns all 9 protocols with measured wire sizes under V2 cap", () => {
  const matrix = buildProtocolMatrix(PROGRAM_IDS);
  assert.equal(matrix.protocolCount, 9);
  assert.equal(matrix.protocols.length, 9);
  assert.equal(matrix.v2MaxWireBytes, 4928);
  assert.equal(matrix.shredPayloadBytes, 1228);

  const ids = matrix.protocols.map((p) => p.id);
  for (const expected of [
    "edge-bridge",
    "edge-mainnet-vault",
    "pq-pump",
    "pq-pumpswap",
    "pq-squads",
    "pq-streamflow",
    "edge-escrow",
    "edge-names",
    "pq-stake-pool",
  ]) {
    assert.ok(ids.includes(expected), `missing protocol ${expected}`);
  }
  for (const p of matrix.protocols) {
    if (p.pqWireBytes !== null) {
      assert.ok(p.pqWireBytes > ML_DSA_44_TYPED_SIGNATURE_BYTES);
      assert.equal(p.fitsV2Cap, p.pqWireBytes <= 4928, `${p.id} should fit V2 cap`);
      assert.equal(p.fitsV2Cap, true, `${p.id} wire=${p.pqWireBytes} exceeds 4928`);
    }
  }
});

test("Express router serves tx-metrics (with .pq handles), block-metrics, and protocol-matrix", async () => {
  const alice = deriveMlDsa44Keypair(Buffer.alloc(32, 0x33)).address;
  const bob = Keypair.generate().publicKey;
  const txid = "ef".repeat(32);

  const rootRec = makeRootNameAccount("alice", alice, alice);
  const revRec = makeReverseNameAccount(alice, "alice");
  const accountMap = new Map([
    [rootRec.pda.toBase58(), rootRec.info],
    [revRec.pda.toBase58(), revRec.info],
  ]);

  const sampleV2Tx = {
    version: 2,
    meta: { computeUnitsConsumed: 85_000 },
    typedSignatures: [{ scheme: "ml-dsa-44" }],
    transaction: {
      signatures: [txid],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        staticAccountKeys: [alice.toBase58(), bob.toBase58(), NAMES_PID.toBase58()],
        compiledInstructions: [
          { programIdIndex: 2, accountKeyIndexes: [0, 1], data: base58Encode(Buffer.from([8])) },
        ],
      },
    },
  };

  const mockRpc = {
    async getTransaction(sig, opts) {
      assert.equal(opts.maxSupportedTransactionVersion, 2);
      assert.equal(opts.encoding, "json");
      return sig === txid ? sampleV2Tx : null;
    },
    async getBlock(slot, opts) {
      assert.equal(opts.maxSupportedTransactionVersion, 2);
      assert.equal(opts.transactionDetails, "full");
      return slot === 777 ? { parentSlot: 776, transactions: [sampleV2Tx] } : null;
    },
    async getMultipleAccountsInfo(keys) {
      return keys.map((k) => accountMap.get(k.toBase58()) ?? null);
    },
  };

  const srv = await startServer(createPqMetricsRouter({ rpc: mockRpc, programIds: PROGRAM_IDS }));
  try {
    // 1. tx-metrics valid + .pq handle resolved
    const txRes = await fetch(`${srv.url}/api/pq/tx-metrics/${txid}`);
    assert.equal(txRes.status, 200);
    const txJson = await txRes.json();
    assert.equal(txJson.signature, txid);
    assert.equal(txJson.version, 2);
    assert.equal(txJson.mlDsaSigners, 1);
    assert.equal(txJson.handles[alice.toBase58()], "alice.pq");
    assert.equal(txJson.decodedInstructions[0].program, "edge-names");
    assert.equal(txJson.decodedInstructions[0].instruction, "SetRecord");

    // tx-metrics invalid / missing
    assert.equal((await fetch(`${srv.url}/api/pq/tx-metrics/not-a-sig`)).status, 400);
    assert.equal((await fetch(`${srv.url}/api/pq/tx-metrics/${"00".repeat(32)}`)).status, 404);

    // 2. block-metrics valid / invalid / missing
    const blkRes = await fetch(`${srv.url}/api/pq/block-metrics/777`);
    assert.equal(blkRes.status, 200);
    const blkJson = await blkRes.json();
    assert.equal(blkJson.slot, 777);
    assert.equal(blkJson.txCount, 1);
    assert.equal(blkJson.mlDsaTxCount, 1);
    assert.equal(blkJson.totalComputeUnits, 85_000);

    assert.equal((await fetch(`${srv.url}/api/pq/block-metrics/abc`)).status, 400);
    assert.equal((await fetch(`${srv.url}/api/pq/block-metrics/999`)).status, 404);

    // 3. protocol-matrix
    const matRes = await fetch(`${srv.url}/api/pq/protocol-matrix`);
    assert.equal(matRes.status, 200);
    const matJson = await matRes.json();
    assert.equal(matJson.protocolCount, 9);
    assert.equal(matJson.protocols.length, 9);
  } finally {
    await srv.close();
  }
});

test("GET /api/pq/token-holders/:mint returns top holders with pctOfSupply, uiAmount, and .pq handles", async () => {
  const mint = Keypair.generate().publicKey;
  const aliceOwner = deriveMlDsa44Keypair(Buffer.alloc(32, 0x61)).address;
  const bobOwner = Keypair.generate().publicKey;
  const aliceAta = Keypair.generate().publicKey;
  const bobAta = Keypair.generate().publicKey;

  const makeSplRaw = (m, owner, amount) => {
    const b = Buffer.alloc(165);
    m.toBuffer().copy(b, 0);
    owner.toBuffer().copy(b, 32);
    b.writeBigUInt64LE(BigInt(amount), 64);
    return b;
  };

  const rootRec = makeRootNameAccount("alice", aliceOwner, aliceOwner);
  const revRec = makeReverseNameAccount(aliceOwner, "alice");
  const accountMap = new Map([
    [aliceAta.toBase58(), { owner: TOKEN_PROGRAM_ID, lamports: 2_039_280, data: makeSplRaw(mint, aliceOwner, 750_000_000n) }],
    [bobAta.toBase58(), { owner: TOKEN_PROGRAM_ID, lamports: 2_039_280, data: makeSplRaw(mint, bobOwner, 250_000_000n) }],
    [rootRec.pda.toBase58(), rootRec.info],
    [revRec.pda.toBase58(), revRec.info],
  ]);

  const mockRpc = {
    async getTokenLargestAccounts(m) {
      assert.equal(m.toBase58(), mint.toBase58());
      return {
        value: [
          { address: aliceAta.toBase58(), amount: "750000000", decimals: 6, uiAmount: 750, uiAmountString: "750" },
          { address: bobAta.toBase58(), amount: "250000000", decimals: 6, uiAmount: 250, uiAmountString: "250" },
        ],
      };
    },
    async getTokenSupply(m) {
      assert.equal(m.toBase58(), mint.toBase58());
      return {
        value: { amount: "1000000000", decimals: 6, uiAmount: 1000, uiAmountString: "1000" },
      };
    },
    async getMultipleAccountsInfo(keys) {
      return keys.map((k) => accountMap.get(k.toBase58()) ?? null);
    },
  };

  const srv = await startServer(createPqMetricsRouter({ rpc: mockRpc, programIds: PROGRAM_IDS }));
  try {
    const res = await fetch(`${srv.url}/api/pq/token-holders/${mint.toBase58()}`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.mint, mint.toBase58());
    assert.equal(json.supply.amount, "1000000000");
    assert.equal(json.holderCount, 2);
    assert.equal(json.holders[0].rank, 1);
    assert.equal(json.holders[0].owner, aliceOwner.toBase58());
    assert.equal(json.holders[0].handle, "alice.pq");
    assert.equal(json.holders[0].uiAmount, 750);
    assert.equal(json.holders[0].pctOfSupply, 75);
    assert.equal(json.holders[1].handle, null);
    assert.equal(json.holders[1].pctOfSupply, 25);

    assert.equal((await fetch(`${srv.url}/api/pq/token-holders/invalid-mint`)).status, 400);
  } finally {
    await srv.close();
  }
});

test("GET /api/pq/program-stats handles missing db gracefully and aggregates tx_archive + pq_tx_archive", async () => {
  // 1. Backward-compatible without db
  const noDbSrv = await startServer(createPqMetricsRouter({ rpc: {}, programIds: PROGRAM_IDS }));
  try {
    const res = await fetch(`${noDbSrv.url}/api/pq/program-stats`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.hasDb, false);
    assert.equal(json.totalTxs, 0);
    assert.deepEqual(json.programs, []);
  } finally {
    await noDbSrv.close();
  }

  // 2. With populated in-memory sqlite db
  const db = openDatabase(":memory:");
  try {
    upsertTxArchive(
      {
        signature: "aa".repeat(32),
        slot: 10,
        version: "2",
        isPostQuantum: true,
        summary: { programs: [AMM_PID.toBase58()], wireBytes: 4200 },
      },
      db,
    );
    upsertTxArchive(
      {
        signature: "legacySig123",
        slot: 11,
        version: "0",
        isPostQuantum: false,
        summary: { programs: [AMM_PID.toBase58()] },
      },
      db,
    );
    // Duplicate txid already in tx_archive (must NOT double count tx total)
    upsertPqTxArchive(
      {
        txid: "aa".repeat(32),
        slot: 10,
        wireBytes: 4200,
        wireBase64: "AA==",
        summary: { programs: [AMM_PID.toBase58()] },
      },
      db,
    );
    // Unique V2 tx only in pq_tx_archive
    upsertPqTxArchive(
      {
        txid: "bb".repeat(32),
        slot: 12,
        wireBytes: 4000,
        wireBase64: "AA==",
        summary: { programs: [NAMES_PID.toBase58()] },
      },
      db,
    );

    const srv = await startServer(createPqMetricsRouter({ rpc: {}, programIds: PROGRAM_IDS, db }));
    try {
      const res = await fetch(`${srv.url}/api/pq/program-stats`);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.hasDb, true);
      assert.equal(json.totalTxs, 3);
      assert.equal(json.totalVerifiedV2Txs, 2);
      assert.equal(json.v2AdoptionPct, 66.67);
      assert.equal(json.avgV2WireBytes, 4100);
      const amm = json.programs.find((p) => p.program === "edge-amm");
      assert.ok(amm);
      assert.equal(amm.totalTxs, 2);
      assert.equal(amm.v2Txs, 1);
      assert.equal(amm.v2AdoptionPct, 50);
      assert.equal(amm.avgV2WireBytes, 4200);
      const names = json.programs.find((p) => p.program === "edge-names");
      assert.ok(names);
      assert.equal(names.totalTxs, 1);
      assert.equal(names.v2Txs, 1);
      assert.equal(names.v2AdoptionPct, 100);
      assert.equal(names.avgV2WireBytes, 4000);
    } finally {
      await srv.close();
    }
  } finally {
    db.close();
  }
});

test("attachPqFirehoseWs streams live finalized slot & block-metrics only on /ws/explorer", async () => {
  const k0 = Keypair.generate().publicKey.toBase58();
  const sampleV2Tx = {
    version: 2,
    meta: { computeUnitsConsumed: 42_000 },
    typedSignatures: [{ scheme: "ml-dsa-44" }],
    transaction: {
      signatures: ["cc".repeat(32)],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        staticAccountKeys: [k0, SystemProgram.programId.toBase58()],
        compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [0], data: base58Encode(Buffer.from([2, 0, 0, 0])) }],
      },
    },
  };

  let slotSeq = 500;
  const mockRpc = {
    async getSlot() {
      slotSeq += 1;
      return slotSeq;
    },
    async getBlock(slot) {
      return { parentSlot: slot - 1, transactions: [sampleV2Tx] };
    },
  };

  const srv = await startServer(createPqMetricsRouter({ rpc: mockRpc, programIds: PROGRAM_IDS }));
  const wsPort = srv.server.address().port;
  const firehose = attachPqFirehoseWs(srv.server, {
    rpc: mockRpc,
    intervalMs: 120,
    programIds: PROGRAM_IDS,
  });

  try {
    const frame = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws/explorer`);
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new Error("timed out waiting for firehose frame"));
      }, 3000);
      ws.on("message", (raw) => {
        clearTimeout(timeout);
        const parsed = JSON.parse(raw.toString("utf8"));
        ws.close();
        resolve(parsed);
      });
      ws.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    assert.equal(frame.type, "block-metrics");
    assert.ok(frame.slot >= 501);
    assert.equal(frame.metrics.txCount, 1);
    assert.equal(frame.metrics.mlDsaTxCount, 1);
    assert.equal(frame.metrics.totalComputeUnits, 42_000);

    // Non-matching upgrade path must NOT be handled by /ws/explorer firehose
    let nonMatchingUpgradeSawRequest = false;
    const onOtherUpgrade = (req, socket) => {
      if (req.url === "/ws/other") {
        nonMatchingUpgradeSawRequest = true;
        socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      }
    };
    srv.server.on("upgrade", onOtherUpgrade);
    await new Promise((resolve) => {
      const wsOther = new WebSocket(`ws://127.0.0.1:${wsPort}/ws/other`);
      wsOther.on("error", () => resolve());
      wsOther.on("unexpected-response", () => resolve());
    });
    srv.server.off("upgrade", onOtherUpgrade);
    assert.equal(nonMatchingUpgradeSawRequest, true);
  } finally {
    firehose.close();
    await srv.close();
  }
});

test("M6: updated instruction tag maps decode all newly added AMM, Escrow, Names, Squads, and Stake Pool tags", () => {
  const pqSigner = deriveMlDsa44Keypair(Buffer.alloc(32, 0x44));
  const instructions = [
    new TransactionInstruction({ programId: AMM_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([14]) }),
    new TransactionInstruction({ programId: AMM_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([17]) }),
    new TransactionInstruction({ programId: ESCROW_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([9]) }),
    new TransactionInstruction({ programId: ESCROW_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([12]) }),
    new TransactionInstruction({ programId: NAMES_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([11]) }),
    new TransactionInstruction({ programId: NAMES_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([16]) }),
    new TransactionInstruction({ programId: SQUADS_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([13]) }),
    new TransactionInstruction({ programId: SQUADS_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([20]) }),
    new TransactionInstruction({ programId: STAKE_POOL_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([0]) }),
    new TransactionInstruction({ programId: STAKE_POOL_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([8]) }),
    new TransactionInstruction({ programId: STAKE_POOL_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([10]) }),
    new TransactionInstruction({ programId: STAKE_POOL_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([12]) }),
    new TransactionInstruction({ programId: AMM_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([18]) }),
    new TransactionInstruction({ programId: AMM_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([22]) }),
    new TransactionInstruction({ programId: ESCROW_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([13]) }),
    new TransactionInstruction({ programId: ESCROW_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([15]) }),
    new TransactionInstruction({ programId: NAMES_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([17]) }),
    new TransactionInstruction({ programId: NAMES_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([20]) }),
    new TransactionInstruction({ programId: SQUADS_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([21]) }),
    new TransactionInstruction({ programId: SQUADS_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([22]) }),
    new TransactionInstruction({ programId: STAKE_POOL_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([13]) }),
    new TransactionInstruction({ programId: STAKE_POOL_PID, keys: [{ pubkey: pqSigner.address, isSigner: true, isWritable: false }], data: Buffer.from([17]) }),
  ];

  const signed = buildSignedV2Transaction({
    feePayer: pqSigner.address,
    recentBlockhash: BLOCKHASH,
    instructions,
    signers: [pqSigner],
  });
  const m = analyzeTransactionPqMetrics(signed.wireBytes, { programIds: PROGRAM_IDS });
  assert.deepEqual(
    m.decodedInstructions.map((i) => `${i.program}:${i.instruction}`),
    [
      "edge-amm:SetCreatorFeeSharing",
      "edge-amm:ConfigureBlock0Tax",
      "edge-escrow:CrankWithdrawStream",
      "edge-escrow:ClawbackAirdrop",
      "edge-names:ListName",
      "edge-names:AcceptOffer",
      "pq-squads:TransactionBufferCreate",
      "pq-squads:ProposalClose",
      "pq-stake-pool:InitPool",
      "pq-stake-pool:InitValidatorList",
      "pq-stake-pool:IncreaseValidatorStake",
      "pq-stake-pool:HarvestValidatorStake",
      "edge-amm:TransferFeeAuthority",
      "edge-amm:ClaimVolumeIncentives",
      "edge-escrow:UpdateStreamRate",
      "edge-escrow:ClaimVestedAirdrop",
      "edge-names:BurnName",
      "edge-names:VerifyRecordRoa",
      "pq-squads:VaultTransactionAccountsClose",
      "pq-squads:BatchAccountsClose",
      "pq-stake-pool:SetStaker",
      "pq-stake-pool:WithdrawStake",
    ],
  );
});

test("Item 7: GET /api/pq/address-activity/:address (JSON + CSV + .pq) and GET /api/pq/tokens leaderboard", async () => {
  const alice = deriveMlDsa44Keypair(Buffer.alloc(32, 0x71)).address;
  const bob = Keypair.generate().publicKey;
  const memeMint = Keypair.generate().publicKey.toBase58();
  const [stPqsolMint] = deriveStPqsolMintPda(STAKE_POOL_PID);

  const rootBob = makeRootNameAccount("bob", bob, bob);
  const revBob = makeReverseNameAccount(bob, "bob");
  const accountMap = new Map([
    [rootBob.pda.toBase58(), rootBob.info],
    [revBob.pda.toBase58(), revBob.info],
  ]);
  const mockRpc = {
    async getMultipleAccountsInfo(keys) {
      return keys.map((k) => accountMap.get(k.toBase58()) ?? null);
    },
  };

  const db = openDatabase(":memory:");
  try {
    // Seed known_markets, token_metadata, trades_cache, tx_archive
    db.prepare("INSERT INTO known_markets (mint, discovered_at) VALUES (?, ?)").run(memeMint, 1_750_000_000);
    db.prepare(
      `INSERT INTO token_metadata (id, name, symbol, description, uri, image_url, document, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      memeMint,
      "Quantum Cat",
      "QCAT",
      "PQ meme",
      "https://pqsol.xyz/meta/qcat.json",
      "/qcat.png",
      JSON.stringify({ mint: memeMint, decimals: 6 }),
      1_750_000_000,
    );
    db.prepare(
      `INSERT INTO trades_cache (mint, side, trader, edge_amount, token_amount, fee, signature, slot, log_index, block_time, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      memeMint,
      "buy",
      alice.toBase58(),
      "2500000000",
      "100000000",
      "25000000",
      "dd".repeat(32),
      200,
      0,
      1_750_000_200,
      1_750_000_200,
    );
    upsertTxArchive(
      {
        signature: "ee".repeat(32),
        slot: 201,
        blockTime: 1_750_000_300,
        version: "2",
        isPostQuantum: true,
        fee: 5000,
        summary: { side: "transfer", counterparty: bob.toBase58(), amountLamports: "1000000000" },
        accounts: [alice.toBase58(), bob.toBase58()],
      },
      db,
    );

    const srv = await startServer(createPqMetricsRouter({ rpc: mockRpc, programIds: PROGRAM_IDS, db }));
    try {
      // JSON all activity
      const allRes = await fetch(`${srv.url}/api/pq/address-activity/${alice.toBase58()}`);
      assert.equal(allRes.status, 200);
      const allJson = await allRes.json();
      assert.equal(allJson.hasDb, true);
      assert.equal(allJson.count, 2);
      assert.equal(allJson.activity[0].type, "transfer");
      assert.equal(allJson.activity[0].counterpartyHandle, "bob.pq");
      assert.equal(allJson.activity[1].type, "defi");
      assert.equal(allJson.activity[1].side, "buy");

      // Filtered defi only
      const defiRes = await fetch(`${srv.url}/api/pq/address-activity/${alice.toBase58()}?type=defi`);
      assert.equal(defiRes.status, 200);
      const defiJson = await defiRes.json();
      assert.equal(defiJson.count, 1);
      assert.equal(defiJson.activity[0].mint, memeMint);

      // CSV export
      const csvRes = await fetch(`${srv.url}/api/pq/address-activity/${alice.toBase58()}?format=csv`);
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers.get("content-type") || "", /text\/csv/);
      assert.match(csvRes.headers.get("content-disposition") || "", /pqsol-activity-/);
      const csvText = await csvRes.text();
      assert.ok(csvText.startsWith("timestamp,slot,type,side,signature,"));
      assert.ok(csvText.includes("bob.pq"));
      assert.ok(csvText.includes(memeMint));

      // Token leaderboard includes canonical stPQSOL + QCAT meme token
      const tokRes = await fetch(`${srv.url}/api/pq/tokens`);
      assert.equal(tokRes.status, 200);
      const tokJson = await tokRes.json();
      assert.equal(tokJson.count, 2);
      const st = tokJson.tokens.find((t) => t.type === "stPQSOL");
      const meme = tokJson.tokens.find((t) => t.mint === memeMint);
      assert.ok(st);
      assert.equal(st.mint, stPqsolMint.toBase58());
      assert.equal(st.symbol, "stPQSOL");
      assert.ok(meme);
      assert.equal(meme.symbol, "QCAT");
      assert.equal(meme.name, "Quantum Cat");
      assert.equal(meme.tradeCount, 1);
      assert.equal(meme.volumeEdge, 2.5);
    } finally {
      await srv.close();
    }
  } finally {
    db.close();
  }
});
