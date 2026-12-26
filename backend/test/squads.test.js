import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { buildSignedV2Transaction, deriveMlDsa44Keypair } from "../src/pq.js";
import { sha256 } from "../src/util.js";
import {
  ACTION_ADD_MEMBER,
  ACTION_ADD_SPENDING_LIMIT,
  ACTION_CHANGE_THRESHOLD,
  ACTION_REMOVE_MEMBER,
  ACTION_REMOVE_SPENDING_LIMIT,
  ACTION_SET_RENT_COLLECTOR,
  ACTION_SET_TIME_LOCK,
  BATCH_SIZE,
  BATCH_TX_HEADER_SIZE,
  DISC_BATCH,
  DISC_BATCH_TX,
  DISC_CONFIG_TX,
  DISC_MULTISIG,
  DISC_PROPOSAL,
  DISC_SPENDING_LIMIT,
  DISC_TX_BUFFER,
  DISC_VAULT_TX,
  MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
  MULTISIG_HEADER_SIZE,
  MULTISIG_SIZE,
  PERIOD_DAY,
  PERIOD_WEEK,
  PERM_ALL,
  PERM_EXECUTE,
  PERM_INITIATE,
  PERM_VOTE,
  PROPOSAL_APPROVED_OFFSET,
  PROPOSAL_CANCELLED_OFFSET,
  PROPOSAL_REJECTED_OFFSET,
  PROPOSAL_SIZE,
  SPENDING_LIMIT_DESTINATIONS_OFFSET,
  SPENDING_LIMIT_MEMBERS_OFFSET,
  SPENDING_LIMIT_SIZE,
  STATUS_ACTIVE,
  STATUS_APPROVED,
  TAG_BATCH_ACCOUNTS_CLOSE,
  TAG_BATCH_ADD_TX,
  TAG_BATCH_CREATE,
  TAG_BATCH_EXECUTE_TX,
  TAG_CONFIG_TX_CREATE,
  TAG_CONFIG_TX_EXECUTE,
  TAG_MULTISIG_CREATE,
  TAG_PROPOSAL_ACTIVATE,
  TAG_PROPOSAL_APPROVE,
  TAG_PROPOSAL_CANCEL,
  TAG_PROPOSAL_CLOSE,
  TAG_PROPOSAL_CREATE,
  TAG_PROPOSAL_REJECT,
  TAG_SPENDING_LIMIT_ADD,
  TAG_SPENDING_LIMIT_REMOVE,
  TAG_SPENDING_LIMIT_USE,
  TAG_TX_BUFFER_CLOSE,
  TAG_TX_BUFFER_CREATE,
  TAG_TX_BUFFER_EXTEND,
  TAG_VAULT_TX_ACCOUNTS_CLOSE,
  TAG_VAULT_TX_CREATE,
  TAG_VAULT_TX_CREATE_FROM_BUFFER,
  TAG_VAULT_TX_EXECUTE,
  TX_BUFFER_HEADER_SIZE,
  buildBatchAccountsCloseIx,
  buildBatchAddTransactionIx,
  buildBatchCreateIx,
  buildBatchExecuteTransactionIx,
  buildBufferedVaultTxInstructions,
  buildConfigTransactionCreateIx,
  buildConfigTransactionExecuteIx,
  buildMultisigCreateIx,
  buildProposalActivateIx,
  buildProposalApproveIx,
  buildProposalCancelIx,
  buildProposalCloseIx,
  buildProposalCreateIx,
  buildProposalRejectIx,
  buildSpendingLimitAddIx,
  buildSpendingLimitRemoveIx,
  buildSpendingLimitUseIx,
  buildTransactionBufferCloseIx,
  buildTransactionBufferCreateIx,
  buildTransactionBufferExtendIx,
  buildVaultTransactionAccountsCloseIx,
  buildVaultTransactionCreateFromBufferIx,
  buildVaultTransactionCreateIx,
  buildVaultTransactionExecuteIx,
  createSquadsRouter,
  decodeBatch,
  decodeBatchTransaction,
  decodeConfigTransaction,
  decodeMultisig,
  decodeProposal,
  decodeSpendingLimit,
  decodeSquadsInstruction,
  decodeTransactionBuffer,
  decodeVaultTransaction,
  deriveBatchPda,
  deriveBatchTransactionPda,
  deriveMultisigPda,
  deriveProposalPda,
  deriveSpendingLimitPda,
  deriveTransactionBufferPda,
  deriveTransactionPda,
  deriveVaultPda,
  encodeConfigActions,
  encodeStoredInstructions,
  ensureSquadsIndexSchema,
  measureSquadsWireSizes,
} from "../src/squads.js";

function pqSigner(seedByte) {
  return deriveMlDsa44Keypair(Uint8Array.from({ length: 32 }, (_, i) => (seedByte + i) & 0xff));
}

function encodeFakeMultisig({ creator, salt, threshold, timeLock, txIndex, staleIndex, members }) {
  const buf = Buffer.alloc(MULTISIG_SIZE);
  DISC_MULTISIG.copy(buf, 0);
  creator.toBuffer().copy(buf, 8);
  buf.writeBigUInt64LE(BigInt(salt), 40);
  buf.writeUInt16LE(threshold, 80);
  buf.writeUInt32LE(timeLock, 82);
  buf.writeBigUInt64LE(BigInt(txIndex), 86);
  buf.writeBigUInt64LE(BigInt(staleIndex), 94);
  buf[134] = 254;
  buf[135] = members.length;
  let off = MULTISIG_HEADER_SIZE;
  for (const m of members) {
    m.key.toBuffer().copy(buf, off);
    buf[off + 32] = m.permissions;
    off += 33;
  }
  return buf;
}

function encodeFakeProposal({ multisig, txIndex, status, timestamp, approved = [], rejected = [], cancelled = [] }) {
  const buf = Buffer.alloc(PROPOSAL_SIZE);
  DISC_PROPOSAL.copy(buf, 0);
  multisig.toBuffer().copy(buf, 8);
  buf.writeBigUInt64LE(BigInt(txIndex), 40);
  buf[48] = status;
  buf.writeBigInt64LE(BigInt(timestamp), 49);
  buf[57] = 253;
  buf[58] = approved.length;
  buf[59] = rejected.length;
  buf[60] = cancelled.length;
  approved.forEach((k, i) => k.toBuffer().copy(buf, PROPOSAL_APPROVED_OFFSET + i * 32));
  rejected.forEach((k, i) => k.toBuffer().copy(buf, PROPOSAL_REJECTED_OFFSET + i * 32));
  cancelled.forEach((k, i) => k.toBuffer().copy(buf, PROPOSAL_CANCELLED_OFFSET + i * 32));
  return buf;
}

function encodeFakeVaultTx({ multisig, creator, index, vaultIndex, instructions }) {
  const hdr = Buffer.alloc(83);
  DISC_VAULT_TX.copy(hdr, 0);
  multisig.toBuffer().copy(hdr, 8);
  creator.toBuffer().copy(hdr, 40);
  hdr.writeBigUInt64LE(BigInt(index), 72);
  hdr[80] = vaultIndex;
  hdr[81] = 254;
  hdr[82] = 253;
  return Buffer.concat([hdr, encodeStoredInstructions(instructions)]);
}

function encodeFakeConfigTx({ multisig, creator, index, actions }) {
  const hdr = Buffer.alloc(81);
  DISC_CONFIG_TX.copy(hdr, 0);
  multisig.toBuffer().copy(hdr, 8);
  creator.toBuffer().copy(hdr, 40);
  hdr.writeBigUInt64LE(BigInt(index), 72);
  hdr[80] = 252;
  return Buffer.concat([hdr, encodeConfigActions(actions)]);
}

function encodeFakeSpendingLimit({ multisig, seed, vaultIndex, mint, amount, period, remaining, lastReset, members, destinations }) {
  const buf = Buffer.alloc(SPENDING_LIMIT_SIZE);
  DISC_SPENDING_LIMIT.copy(buf, 0);
  multisig.toBuffer().copy(buf, 8);
  seed.toBuffer().copy(buf, 40);
  buf[72] = vaultIndex;
  mint.toBuffer().copy(buf, 73);
  buf.writeBigUInt64LE(BigInt(amount), 105);
  buf[113] = period;
  buf.writeBigUInt64LE(BigInt(remaining), 114);
  buf.writeBigInt64LE(BigInt(lastReset), 122);
  buf[130] = 251;
  buf[131] = members.length;
  buf[132] = destinations.length;
  members.forEach((m, i) => m.toBuffer().copy(buf, SPENDING_LIMIT_MEMBERS_OFFSET + i * 32));
  destinations.forEach((d, i) => d.toBuffer().copy(buf, SPENDING_LIMIT_DESTINATIONS_OFFSET + i * 32));
  return buf;
}

function encodeFakeTxBuffer({ multisig, creator, bufferIndex, vaultIndex = 0, hash, finalSize, written }) {
  const buf = Buffer.alloc(TX_BUFFER_HEADER_SIZE + finalSize);
  DISC_TX_BUFFER.copy(buf, 0);
  multisig.toBuffer().copy(buf, 8);
  creator.toBuffer().copy(buf, 40);
  buf[72] = bufferIndex;
  buf[73] = vaultIndex;
  hash.copy(buf, 74);
  buf.writeUInt16LE(finalSize, 106);
  buf.writeUInt16LE(written.length, 108);
  buf[110] = 249;
  written.copy(buf, TX_BUFFER_HEADER_SIZE);
  return buf;
}

function encodeFakeBatch({ multisig, creator, index, vaultIndex = 0, size = 0, executed = 0 }) {
  const buf = Buffer.alloc(BATCH_SIZE);
  DISC_BATCH.copy(buf, 0);
  multisig.toBuffer().copy(buf, 8);
  creator.toBuffer().copy(buf, 40);
  buf.writeBigUInt64LE(BigInt(index), 72);
  buf[80] = vaultIndex;
  buf[81] = 254;
  buf.writeUInt32LE(size, 82);
  buf.writeUInt32LE(executed, 86);
  buf[90] = 248;
  return buf;
}

function encodeFakeBatchTx({ multisig, batchIndex, txIdx, instructions }) {
  const hdr = Buffer.alloc(BATCH_TX_HEADER_SIZE);
  DISC_BATCH_TX.copy(hdr, 0);
  multisig.toBuffer().copy(hdr, 8);
  hdr.writeBigUInt64LE(BigInt(batchIndex), 40);
  hdr.writeUInt32LE(txIdx, 48);
  hdr[52] = 247;
  return Buffer.concat([hdr, encodeStoredInstructions(instructions)]);
}

test("PDA helpers derive distinct deterministic off-curve addresses", () => {
  const pid = Keypair.generate().publicKey;
  const creator = pqSigner(1).address;
  const [ms1, b1] = deriveMultisigPda(pid, creator, 1n);
  const [ms2] = deriveMultisigPda(pid, creator, 2n);
  assert.notEqual(ms1.toBase58(), ms2.toBase58());
  assert.equal(deriveMultisigPda(pid, creator, 1n)[1], b1);

  const [v0] = deriveVaultPda(pid, ms1, 0);
  const [v1] = deriveVaultPda(pid, ms1, 1);
  assert.notEqual(v0.toBase58(), v1.toBase58());

  const [p1] = deriveProposalPda(pid, ms1, 1n);
  const [t1] = deriveTransactionPda(pid, ms1, 1n);
  assert.notEqual(p1.toBase58(), t1.toBase58());

  const seed = Keypair.generate().publicKey;
  const [sl] = deriveSpendingLimitPda(pid, ms1, seed);
  assert.notEqual(sl.toBase58(), ms1.toBase58());
  assert.equal(PERM_INITIATE | PERM_VOTE | PERM_EXECUTE, PERM_ALL);
});

test("All 13 instruction builders & decoder roundtrip cleanly (Tags 0..=12)", () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(1).address;
  const s2 = pqSigner(2).address;
  const dest = pqSigner(3).address;
  const seed = Keypair.generate().publicKey;
  const [ms] = deriveMultisigPda(pid, s1, 7n);
  const [vault] = deriveVaultPda(pid, ms, 0);
  const [sl] = deriveSpendingLimitPda(pid, ms, seed);

  const ix0 = buildMultisigCreateIx({
    programId: pid,
    creator: s1,
    salt: 7n,
    threshold: 2,
    timeLock: 60,
    members: [
      { key: s1, permissions: PERM_ALL },
      { key: s2, permissions: PERM_ALL },
    ],
  });
  const d0 = decodeSquadsInstruction(ix0.data);
  assert.equal(d0.tag, TAG_MULTISIG_CREATE);
  assert.equal(d0.salt, 7n);
  assert.equal(d0.threshold, 2);
  assert.equal(d0.members.length, 2);

  const ix1 = buildProposalCreateIx({ programId: pid, creator: s1, multisig: ms, txIndex: 1n, draft: true });
  assert.deepEqual(decodeSquadsInstruction(ix1.data), {
    tag: TAG_PROPOSAL_CREATE,
    name: "ProposalCreate",
    txIndex: 1n,
    draft: true,
  });

  assert.equal(decodeSquadsInstruction(buildProposalActivateIx({ programId: pid, member: s1, multisig: ms, txIndex: 1n }).data).tag, TAG_PROPOSAL_ACTIVATE);
  assert.equal(decodeSquadsInstruction(buildProposalApproveIx({ programId: pid, member: s1, multisig: ms, txIndex: 1n }).data).tag, TAG_PROPOSAL_APPROVE);
  assert.equal(decodeSquadsInstruction(buildProposalRejectIx({ programId: pid, member: s1, multisig: ms, txIndex: 1n }).data).tag, TAG_PROPOSAL_REJECT);
  assert.equal(decodeSquadsInstruction(buildProposalCancelIx({ programId: pid, member: s1, multisig: ms, txIndex: 1n }).data).tag, TAG_PROPOSAL_CANCEL);

  const transferPayload = Buffer.from([2, 0, 0, 0, 1, 2, 3, 4, 0, 0, 0, 0]);
  const ix6 = buildVaultTransactionCreateIx({
    programId: pid,
    creator: s1,
    multisig: ms,
    txIndex: 1n,
    vaultIndex: 0,
    instructions: [
      {
        programId: SystemProgram.programId,
        accounts: [
          { pubkey: vault, isSigner: true, isWritable: true },
          { pubkey: dest, isSigner: false, isWritable: true },
        ],
        data: transferPayload,
      },
    ],
  });
  const d6 = decodeSquadsInstruction(ix6.data);
  assert.equal(d6.tag, TAG_VAULT_TX_CREATE);
  assert.equal(d6.instructions.length, 1);
  assert.deepEqual(d6.instructions[0].data, transferPayload);

  assert.equal(decodeSquadsInstruction(buildVaultTransactionExecuteIx({ programId: pid, member: s1, multisig: ms, txIndex: 1n }).data).tag, TAG_VAULT_TX_EXECUTE);

  const ix8 = buildConfigTransactionCreateIx({
    programId: pid,
    creator: s1,
    multisig: ms,
    txIndex: 2n,
    actions: [
      { kind: ACTION_ADD_MEMBER, key: dest, permissions: PERM_ALL },
      { kind: ACTION_REMOVE_MEMBER, key: s2 },
      { kind: ACTION_CHANGE_THRESHOLD, newThreshold: 1 },
      { kind: ACTION_SET_TIME_LOCK, newTimeLock: 300 },
      { kind: ACTION_SET_RENT_COLLECTOR, newRentCollector: s1 },
      {
        kind: ACTION_ADD_SPENDING_LIMIT,
        seed,
        vaultIndex: 0,
        mint: new PublicKey(Buffer.alloc(32)),
        amount: 1_000_000_000n,
        period: PERIOD_DAY,
        members: [s1],
        destinations: [dest],
      },
      { kind: ACTION_REMOVE_SPENDING_LIMIT, spendingLimit: sl },
    ],
  });
  const d8 = decodeSquadsInstruction(ix8.data);
  assert.equal(d8.tag, TAG_CONFIG_TX_CREATE);
  assert.equal(d8.actions.length, 7);
  assert.equal(d8.actions[5].type, "AddSpendingLimit");
  assert.equal(d8.actions[5].amount, 1_000_000_000n);

  assert.equal(decodeSquadsInstruction(buildConfigTransactionExecuteIx({ programId: pid, member: s1, multisig: ms, txIndex: 2n }).data).tag, TAG_CONFIG_TX_EXECUTE);

  const ix10 = buildSpendingLimitAddIx({
    programId: pid,
    multisig: ms,
    authority: vault,
    payer: s1,
    seed,
    vaultIndex: 0,
    amount: 2_000_000_000n,
    period: PERIOD_WEEK,
    members: [s1],
    destinations: [dest],
  });
  const d10 = decodeSquadsInstruction(ix10.data);
  assert.equal(d10.tag, TAG_SPENDING_LIMIT_ADD);
  assert.equal(d10.period, PERIOD_WEEK);

  assert.equal(decodeSquadsInstruction(buildSpendingLimitRemoveIx({ programId: pid, multisig: ms, authority: vault, spendingLimit: sl, rentRecipient: s1 }).data).tag, TAG_SPENDING_LIMIT_REMOVE);

  const ix12 = buildSpendingLimitUseIx({
    programId: pid,
    member: s1,
    multisig: ms,
    spendingLimit: sl,
    vaultIndex: 0,
    destination: dest,
    amount: 500_000_000n,
    decimals: 9,
  });
  const d12 = decodeSquadsInstruction(ix12.data);
  assert.equal(d12.tag, TAG_SPENDING_LIMIT_USE);
  assert.equal(d12.amount, 500_000_000n);
  assert.equal(d12.decimals, 9);

  // SPL Token SpendingLimitUse includes mint + token accounts + token program
  const mint = Keypair.generate().publicKey;
  const vta = Keypair.generate().publicKey;
  const dta = Keypair.generate().publicKey;
  const ix12Spl = buildSpendingLimitUseIx({
    programId: pid,
    member: s1,
    multisig: ms,
    spendingLimit: sl,
    destination: dest,
    amount: 100n,
    decimals: 6,
    mint,
    vaultTokenAccount: vta,
    destinationTokenAccount: dta,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  assert.equal(ix12Spl.keys.length, 9);
});

test("Account decoders match Rust state byte offsets exactly", () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(10).address;
  const s2 = pqSigner(11).address;
  const dest = pqSigner(12).address;
  const [ms] = deriveMultisigPda(pid, s1, 99n);
  const seed = Keypair.generate().publicKey;

  const msDec = decodeMultisig(
    encodeFakeMultisig({
      creator: s1,
      salt: 99,
      threshold: 2,
      timeLock: 60,
      txIndex: 2,
      staleIndex: 1,
      members: [
        { key: s1, permissions: PERM_ALL },
        { key: s2, permissions: PERM_VOTE | PERM_EXECUTE },
      ],
    }),
  );
  assert.equal(msDec.creator, s1.toBase58());
  assert.equal(msDec.salt, 99n);
  assert.equal(msDec.threshold, 2);
  assert.equal(msDec.transactionIndex, 2n);
  assert.equal(msDec.staleTransactionIndex, 1n);
  assert.equal(msDec.members.length, 2);

  const prDec = decodeProposal(
    encodeFakeProposal({
      multisig: ms,
      txIndex: 2,
      status: STATUS_APPROVED,
      timestamp: 1234567,
      approved: [s1, s2],
    }),
  );
  assert.equal(prDec.status, STATUS_APPROVED);
  assert.equal(prDec.statusName, "Approved");
  assert.equal(prDec.statusTimestamp, 1234567n);
  assert.deepEqual(prDec.approved, [s1.toBase58(), s2.toBase58()]);

  const vtxDec = decodeVaultTransaction(
    encodeFakeVaultTx({
      multisig: ms,
      creator: s1,
      index: 1,
      vaultIndex: 0,
      instructions: [
        {
          programId: SystemProgram.programId,
          accounts: [{ pubkey: dest, isSigner: false, isWritable: true }],
          data: Buffer.from([1, 2, 3]),
        },
      ],
    }),
  );
  assert.equal(vtxDec.index, 1n);
  assert.deepEqual(vtxDec.instructions[0].data, Buffer.from([1, 2, 3]));

  const ctxDec = decodeConfigTransaction(
    encodeFakeConfigTx({
      multisig: ms,
      creator: s1,
      index: 2,
      actions: [{ kind: ACTION_CHANGE_THRESHOLD, newThreshold: 1 }],
    }),
  );
  assert.equal(ctxDec.actions[0].type, "ChangeThreshold");
  assert.equal(ctxDec.actions[0].newThreshold, 1);

  const slDec = decodeSpendingLimit(
    encodeFakeSpendingLimit({
      multisig: ms,
      seed,
      vaultIndex: 0,
      mint: new PublicKey(Buffer.alloc(32)),
      amount: 1_000_000_000,
      period: PERIOD_DAY,
      remaining: 750_000_000,
      lastReset: 1700000000,
      members: [s1],
      destinations: [dest],
    }),
  );
  assert.equal(slDec.amount, 1_000_000_000n);
  assert.equal(slDec.remainingAmount, 750_000_000n);
  assert.equal(slDec.periodName, "Day");
  assert.deepEqual(slDec.destinations, [dest.toBase58()]);
});

test("Real V2 1-signer ML-DSA-44 wire sizes for EVERY Squads instruction fit <= 4,928 B", () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(21);
  const s2 = pqSigner(22).address;
  const s3 = pqSigner(23).address;
  const dest = pqSigner(24).address;

  const bench = measureSquadsWireSizes({
    programId: pid,
    signer: s1,
    member2: s2,
    member3: s3,
    destination: dest,
  });

  console.log("=== PQ-SQUADS V2 1-SIGNER ML-DSA-44 WIRE SIZES ===");
  for (const [name, entry] of Object.entries(bench.transactions)) {
    console.log(
      `  ${name.padEnd(18)} wire=${entry.wireBytes} B (msg=${entry.messageBytes} B, limit=${MAX_PQ_SINGLE_SIGNER_WIRE_BYTES} B, ok=${entry.fitsLimit})`,
    );
    assert.equal(
      entry.fitsLimit,
      true,
      `${name} wire size ${entry.wireBytes} B exceeded ${MAX_PQ_SINGLE_SIGNER_WIRE_BYTES} B`,
    );
    assert.ok(entry.wireBytes <= MAX_PQ_SINGLE_SIGNER_WIRE_BYTES);
    assert.ok(entry.wireBytes < bench.upstreamSquadsV4Bytes.minBytes);
  }
});

test("Express router serves spec, multisig, proposals, spending-limits, and build endpoints", async () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(31).address;
  const s2 = pqSigner(32).address;
  const dest = pqSigner(33).address;
  const seed = Keypair.generate().publicKey;
  const [msPda] = deriveMultisigPda(pid, s1, 5n);
  const [p1Pda] = deriveProposalPda(pid, msPda, 1n);
  const [t1Pda] = deriveTransactionPda(pid, msPda, 1n);
  const [slPda] = deriveSpendingLimitPda(pid, msPda, seed);

  const accounts = new Map([
    [
      msPda.toBase58(),
      {
        data: encodeFakeMultisig({
          creator: s1,
          salt: 5,
          threshold: 2,
          timeLock: 60,
          txIndex: 1,
          staleIndex: 0,
          members: [
            { key: s1, permissions: PERM_ALL },
            { key: s2, permissions: PERM_ALL },
          ],
        }),
      },
    ],
    [
      p1Pda.toBase58(),
      {
        data: encodeFakeProposal({
          multisig: msPda,
          txIndex: 1,
          status: STATUS_APPROVED,
          timestamp: 5000,
          approved: [s1, s2],
        }),
      },
    ],
    [
      t1Pda.toBase58(),
      {
        data: encodeFakeVaultTx({
          multisig: msPda,
          creator: s1,
          index: 1,
          vaultIndex: 0,
          instructions: [
            {
              programId: SystemProgram.programId,
              accounts: [{ pubkey: dest, isSigner: false, isWritable: true }],
              data: Buffer.from([2, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0]),
            },
          ],
        }),
      },
    ],
  ]);

  const slData = encodeFakeSpendingLimit({
    multisig: msPda,
    seed,
    vaultIndex: 0,
    mint: new PublicKey(Buffer.alloc(32)),
    amount: 1_000_000_000,
    period: PERIOD_DAY,
    remaining: 1_000_000_000,
    lastReset: 5000,
    members: [s1],
    destinations: [],
  });

  const rpc = {
    async getAccountInfo(pk) {
      return accounts.get(pk.toBase58()) || null;
    },
    async getBalance() {
      return 5_000_000_000;
    },
    async getProgramAccounts() {
      return [{ pubkey: slPda, account: { data: slData } }];
    },
  };

  const app = express();
  app.use(createSquadsRouter({ rpc, programId: pid }));
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const spec = await fetch(`${base}/api/squads/spec`).then((r) => r.json());
    assert.equal(spec.protocol, "pq-squads-v4");
    assert.equal(spec.programId, pid.toBase58());

    const ms = await fetch(`${base}/api/squads/multisig/${msPda.toBase58()}`).then((r) => r.json());
    assert.equal(ms.defaultVault.lamports, 5_000_000_000);
    assert.equal(ms.recentProposals.length, 1);

    const props = await fetch(`${base}/api/squads/multisig/${msPda.toBase58()}/proposals`).then((r) => r.json());
    assert.equal(props.proposals.length, 1);
    assert.equal(props.proposals[0].transactionType, "VaultTransaction");

    const sls = await fetch(`${base}/api/squads/multisig/${msPda.toBase58()}/spending-limits`).then((r) => r.json());
    assert.equal(sls.spendingLimits.length, 1);
    assert.equal(sls.spendingLimits[0].address, slPda.toBase58());

    const built = await fetch(`${base}/api/squads/build/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        member: s1.toBase58(),
        multisig: msPda.toBase58(),
        txIndex: "1",
      }),
    }).then((r) => r.json());
    assert.equal(built.action, "approve");
    assert.equal(decodeSquadsInstruction(Buffer.from(built.instruction.dataBase64, "base64")).tag, TAG_PROPOSAL_APPROVE);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Tags 13..=20 builders, decoders, PDAs, and account layouts roundtrip byte-for-byte", () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(41).address;
  const s2 = pqSigner(42).address;
  const dest = pqSigner(43).address;
  const [ms] = deriveMultisigPda(pid, s1, 12n);
  const [vault] = deriveVaultPda(pid, ms, 0);

  const [bf0] = deriveTransactionBufferPda(pid, ms, s1, 0);
  const [bf1] = deriveTransactionBufferPda(pid, ms, s1, 1);
  assert.notEqual(bf0.toBase58(), bf1.toBase58());

  const [bt1] = deriveBatchPda(pid, ms, 1n);
  const [bt2] = deriveBatchPda(pid, ms, 2n);
  assert.notEqual(bt1.toBase58(), bt2.toBase58());

  const [btx1] = deriveBatchTransactionPda(pid, ms, 1n, 1);
  const [btx2] = deriveBatchTransactionPda(pid, ms, 1n, 2);
  assert.notEqual(btx1.toBase58(), btx2.toBase58());

  const hash = sha256(Buffer.from("hello-buffer"));
  const ix13 = buildTransactionBufferCreateIx({
    programId: pid,
    creator: s1,
    multisig: ms,
    bufferIndex: 2,
    vaultIndex: 0,
    finalBufferHash: hash,
    finalBufferSize: 1200,
    initialChunk: Buffer.alloc(100, 0xab),
  });
  const d13 = decodeSquadsInstruction(ix13.data);
  assert.equal(d13.tag, TAG_TX_BUFFER_CREATE);
  assert.equal(d13.bufferIndex, 2);
  assert.equal(d13.finalBufferSize, 1200);
  assert.equal(d13.finalBufferHashHex, hash.toString("hex"));
  assert.equal(d13.initialChunk.length, 100);

  const ix14 = buildTransactionBufferExtendIx({
    programId: pid,
    creator: s1,
    multisig: ms,
    bufferIndex: 2,
    chunk: Buffer.alloc(200, 0xcd),
  });
  const d14 = decodeSquadsInstruction(ix14.data);
  assert.equal(d14.tag, TAG_TX_BUFFER_EXTEND);
  assert.equal(d14.chunk.length, 200);

  const ix15 = buildTransactionBufferCloseIx({
    programId: pid,
    closer: s2,
    creator: s1,
    multisig: ms,
    bufferIndex: 2,
    rentRecipient: s2,
  });
  assert.equal(decodeSquadsInstruction(ix15.data).tag, TAG_TX_BUFFER_CLOSE);
  assert.equal(ix15.keys[2].pubkey.toBase58(), deriveTransactionBufferPda(pid, ms, s1, 2)[0].toBase58());

  const ix16 = buildVaultTransactionCreateFromBufferIx({
    programId: pid,
    creator: s1,
    multisig: ms,
    txIndex: 5n,
    bufferIndex: 2,
  });
  assert.equal(decodeSquadsInstruction(ix16.data).tag, TAG_VAULT_TX_CREATE_FROM_BUFFER);

  const ix17 = buildBatchCreateIx({ programId: pid, creator: s1, multisig: ms, txIndex: 6n, vaultIndex: 0 });
  assert.equal(decodeSquadsInstruction(ix17.data).tag, TAG_BATCH_CREATE);

  const sampleIxs = [
    {
      programId: SystemProgram.programId,
      accounts: [
        { pubkey: vault, isSigner: true, isWritable: true },
        { pubkey: dest, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    },
  ];
  const ix18 = buildBatchAddTransactionIx({
    programId: pid,
    creator: s1,
    multisig: ms,
    batchIndex: 6n,
    txIdx: 1,
    instructions: sampleIxs,
  });
  const d18 = decodeSquadsInstruction(ix18.data);
  assert.equal(d18.tag, TAG_BATCH_ADD_TX);
  assert.equal(d18.batchIndex, 6n);
  assert.equal(d18.instructions.length, 1);

  const ix19 = buildBatchExecuteTransactionIx({
    programId: pid,
    member: s1,
    multisig: ms,
    batchIndex: 6n,
    txIdx: 1,
    remainingAccounts: [
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
  const d19 = decodeSquadsInstruction(ix19.data);
  assert.equal(d19.tag, TAG_BATCH_EXECUTE_TX);
  assert.equal(d19.batchIndex, 6n);

  const ix20 = buildProposalCloseIx({
    programId: pid,
    closer: s1,
    multisig: ms,
    txIndex: 5n,
    rentRecipient: s1,
  });
  const d20 = decodeSquadsInstruction(ix20.data);
  assert.equal(d20.tag, TAG_PROPOSAL_CLOSE);
  assert.equal(d20.txIndex, 5n);

  // Account decoder roundtrips.
  const bfData = encodeFakeTxBuffer({
    multisig: ms,
    creator: s1,
    bufferIndex: 2,
    hash,
    finalSize: 16,
    written: Buffer.from("0123456789abcdef"),
  });
  const bfDec = decodeTransactionBuffer(bfData);
  assert.equal(bfDec.bufferIndex, 2);
  assert.equal(bfDec.finalBufferSize, 16);
  assert.equal(bfDec.writtenLen, 16);
  assert.equal(bfDec.complete, true);
  assert.equal(bfDec.finalBufferHashHex, hash.toString("hex"));

  const btDec = decodeBatch(
    encodeFakeBatch({ multisig: ms, creator: s1, index: 6, vaultIndex: 0, size: 3, executed: 1 }),
  );
  assert.equal(btDec.index, 6n);
  assert.equal(btDec.size, 3);
  assert.equal(btDec.executedTransactionIndex, 1);

  const btxDec = decodeBatchTransaction(
    encodeFakeBatchTx({ multisig: ms, batchIndex: 6, txIdx: 1, instructions: sampleIxs }),
  );
  assert.equal(btxDec.batchIndex, 6n);
  assert.equal(btxDec.transactionIndex, 1);
  assert.deepEqual(btxDec.instructions[0].data, sampleIxs[0].data);
});

test("buildBufferedVaultTxInstructions chunks large payload into <= 4,928 B V2 ML-DSA-44 txs", () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(51);
  const dest = pqSigner(52).address;
  const [ms] = deriveMultisigPda(pid, s1.address, 3n);
  const [vault] = deriveVaultPda(pid, ms, 0);

  const bigIxs = [0x11, 0x22, 0x33].map((fill) => ({
    programId: SystemProgram.programId,
    accounts: [
      { pubkey: vault, isSigner: true, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
    ],
    data: Buffer.alloc(900, fill),
  }));

  const plan = buildBufferedVaultTxInstructions({
    programId: pid,
    creator: s1.address,
    multisig: ms,
    txIndex: 10n,
    bufferIndex: 1,
    vaultIndex: 0,
    instructions: bigIxs,
  });

  assert.ok(plan.finalBufferSize > 2700 && plan.finalBufferSize <= 4096);
  assert.ok(plan.extendIxs.length >= 2);
  assert.equal(plan.instructions.length, 2 + plan.extendIxs.length);

  // Reassemble chunks and verify SHA-256 hash.
  const dCreate = decodeSquadsInstruction(plan.createIx.data);
  const chunks = [dCreate.initialChunk];
  for (const ext of plan.extendIxs) {
    chunks.push(decodeSquadsInstruction(ext.data).chunk);
  }
  const reassembled = Buffer.concat(chunks);
  assert.deepEqual(reassembled, plan.payload);
  assert.equal(sha256(reassembled).toString("hex"), plan.finalBufferHashHex);

  // Every single staged tx fits within 1-signer ML-DSA-44 wire budget!
  for (let i = 0; i < plan.instructions.length; i++) {
    const built = buildSignedV2Transaction({
      feePayer: s1.address,
      recentBlockhash: Buffer.alloc(32, 0x44),
      instructions: [plan.instructions[i]],
      signers: [s1],
    });
    assert.ok(
      built.wireBytes.length <= MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
      `buffered step ${i} wire size ${built.wireBytes.length} B exceeded ${MAX_PQ_SINGLE_SIGNER_WIRE_BYTES} B`,
    );
  }
});

test("SQLite member indexer, /member/:address, /batches, and Tags 13..=20 build endpoints", async () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(61).address;
  const s2 = pqSigner(62).address;
  const s3 = pqSigner(63).address; // initiate-only (no vote perm)
  const dest = pqSigner(64).address;
  const [msPda] = deriveMultisigPda(pid, s1, 77n);
  const [p1Pda] = deriveProposalPda(pid, msPda, 1n); // Active, awaiting s1 & s2
  const [p2Pda] = deriveProposalPda(pid, msPda, 2n); // Active, s1 already approved
  const [b3Pda] = deriveBatchPda(pid, msPda, 3n);
  const [p3Pda] = deriveProposalPda(pid, msPda, 3n); // Batch proposal (Approved)
  const [b3t1Pda] = deriveBatchTransactionPda(pid, msPda, 3n, 1);
  const [b3t2Pda] = deriveBatchTransactionPda(pid, msPda, 3n, 2);
  const [vault] = deriveVaultPda(pid, msPda, 0);

  const msRaw = encodeFakeMultisig({
    creator: s1,
    salt: 77,
    threshold: 2,
    timeLock: 60,
    txIndex: 3,
    staleIndex: 0,
    members: [
      { key: s1, permissions: PERM_ALL },
      { key: s2, permissions: PERM_ALL },
      { key: s3, permissions: PERM_INITIATE },
    ],
  });

  const sampleIx = (byte) => [
    {
      programId: SystemProgram.programId,
      accounts: [
        { pubkey: vault, isSigner: true, isWritable: true },
        { pubkey: dest, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([2, 0, 0, 0, byte, 0, 0, 0, 0, 0, 0, 0]),
    },
  ];

  const accounts = new Map([
    [msPda.toBase58(), { data: msRaw }],
    [
      p1Pda.toBase58(),
      {
        data: encodeFakeProposal({
          multisig: msPda,
          txIndex: 1,
          status: STATUS_ACTIVE,
          timestamp: 1000,
          approved: [],
        }),
      },
    ],
    [
      p2Pda.toBase58(),
      {
        data: encodeFakeProposal({
          multisig: msPda,
          txIndex: 2,
          status: STATUS_ACTIVE,
          timestamp: 2000,
          approved: [s1],
        }),
      },
    ],
    [
      b3Pda.toBase58(),
      {
        data: encodeFakeBatch({
          multisig: msPda,
          creator: s1,
          index: 3,
          vaultIndex: 0,
          size: 2,
          executed: 1,
        }),
      },
    ],
    [
      p3Pda.toBase58(),
      {
        data: encodeFakeProposal({
          multisig: msPda,
          txIndex: 3,
          status: STATUS_APPROVED,
          timestamp: 3000,
          approved: [s1, s2],
        }),
      },
    ],
    [
      b3t1Pda.toBase58(),
      {
        data: encodeFakeBatchTx({
          multisig: msPda,
          batchIndex: 3,
          txIdx: 1,
          instructions: sampleIx(10),
        }),
      },
    ],
    [
      b3t2Pda.toBase58(),
      {
        data: encodeFakeBatchTx({
          multisig: msPda,
          batchIndex: 3,
          txIdx: 2,
          instructions: sampleIx(20),
        }),
      },
    ],
  ]);

  let getProgramAccountsCalls = 0;
  const rpc = {
    async getAccountInfo(pk) {
      return accounts.get(pk.toBase58()) || null;
    },
    async getBalance() {
      return 9_000_000_000;
    },
    async getProgramAccounts() {
      getProgramAccountsCalls++;
      return [{ pubkey: msPda, account: { data: msRaw } }];
    },
  };

  const db = new DatabaseSync(":memory:");
  ensureSquadsIndexSchema(db);

  const app = express();
  app.use(createSquadsRouter({ rpc, programId: pid, db }));
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // First call hits RPC fallback and populates SQLite index.
    const m1First = await fetch(`${base}/api/squads/member/${s1.toBase58()}`).then((r) => r.json());
    assert.equal(m1First.source, "sqlite+rpc");
    assert.equal(m1First.multisigs.length, 1);
    assert.equal(m1First.pendingProposals.length, 1); // only tx 1 (already voted on tx 2)
    assert.equal(m1First.pendingProposals[0].transactionIndex, "1");
    assert.equal(getProgramAccountsCalls, 1);

    // Second call for s2 serves directly from SQLite with zero RPC scan!
    const m2Indexed = await fetch(`${base}/api/squads/member/${s2.toBase58()}`).then((r) => r.json());
    assert.equal(m2Indexed.source, "sqlite");
    assert.equal(m2Indexed.pendingProposals.length, 2); // tx 1 and tx 2 await s2's vote
    assert.equal(getProgramAccountsCalls, 1);

    // Initiate-only member s3 has 0 pending votes.
    const m3Indexed = await fetch(`${base}/api/squads/member/${s3.toBase58()}`).then((r) => r.json());
    assert.equal(m3Indexed.source, "sqlite");
    assert.equal(m3Indexed.pendingProposals.length, 0);

    // Batches endpoint decodes batch + all 1-indexed BatchTransactions.
    const batchesRes = await fetch(`${base}/api/squads/multisig/${msPda.toBase58()}/batches`).then((r) => r.json());
    assert.equal(batchesRes.batches.length, 1);
    assert.equal(batchesRes.batches[0].batch.size, 2);
    assert.equal(batchesRes.batches[0].batch.executedTransactionIndex, 1);
    assert.equal(batchesRes.batches[0].transactions.length, 2);
    assert.equal(batchesRes.batches[0].transactions[0].txIdx, 1);
    assert.equal(batchesRes.batches[0].transactions[1].txIdx, 2);

    // Build endpoints for Tags 13..=20.
    const postBuild = async (action, body) =>
      fetch(`${base}/api/squads/build/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((r) => r.json());

    const b13 = await postBuild("buffer-create", {
      creator: s1.toBase58(),
      multisig: msPda.toBase58(),
      bufferIndex: 0,
      vaultIndex: 0,
      finalBufferHash: sha256(Buffer.from("abc")).toString("hex"),
      finalBufferSize: 100,
      initialChunk: Buffer.from("abc").toString("base64"),
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b13.instruction.dataBase64, "base64")).tag, TAG_TX_BUFFER_CREATE);

    const b14 = await postBuild("buffer-extend", {
      creator: s1.toBase58(),
      multisig: msPda.toBase58(),
      bufferIndex: 0,
      chunk: Buffer.from("def").toString("base64"),
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b14.instruction.dataBase64, "base64")).tag, TAG_TX_BUFFER_EXTEND);

    const b15 = await postBuild("buffer-close", {
      closer: s1.toBase58(),
      creator: s1.toBase58(),
      multisig: msPda.toBase58(),
      bufferIndex: 0,
      rentRecipient: s1.toBase58(),
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b15.instruction.dataBase64, "base64")).tag, TAG_TX_BUFFER_CLOSE);

    const b16 = await postBuild("vault-tx-from-buffer", {
      creator: s1.toBase58(),
      multisig: msPda.toBase58(),
      txIndex: "4",
      bufferIndex: 0,
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b16.instruction.dataBase64, "base64")).tag, TAG_VAULT_TX_CREATE_FROM_BUFFER);

    const b17 = await postBuild("batch-create", {
      creator: s1.toBase58(),
      multisig: msPda.toBase58(),
      txIndex: "5",
      vaultIndex: 0,
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b17.instruction.dataBase64, "base64")).tag, TAG_BATCH_CREATE);

    const b18 = await postBuild("batch-add-tx", {
      creator: s1.toBase58(),
      multisig: msPda.toBase58(),
      batchIndex: "5",
      txIdx: 1,
      instructions: [
        {
          programId: SystemProgram.programId.toBase58(),
          accounts: [{ pubkey: dest.toBase58(), isSigner: false, isWritable: true }],
          data: Buffer.from([1, 2, 3]).toString("base64"),
        },
      ],
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b18.instruction.dataBase64, "base64")).tag, TAG_BATCH_ADD_TX);

    const b19 = await postBuild("batch-execute-tx", {
      member: s1.toBase58(),
      multisig: msPda.toBase58(),
      batchIndex: "5",
      txIdx: 1,
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b19.instruction.dataBase64, "base64")).tag, TAG_BATCH_EXECUTE_TX);

    const b20 = await postBuild("proposal-close", {
      closer: s1.toBase58(),
      multisig: msPda.toBase58(),
      txIndex: "1",
      rentRecipient: s1.toBase58(),
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b20.instruction.dataBase64, "base64")).tag, TAG_PROPOSAL_CLOSE);

    // Backward-compat: proposals route detects Batch discriminator.
    const propsRes = await fetch(`${base}/api/squads/multisig/${msPda.toBase58()}/proposals`).then((r) => r.json());
    const batchProp = propsRes.proposals.find((p) => p.index === 3);
    assert.equal(batchProp.transactionType, "Batch");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test("H11: /member/:address SQLite cache refreshes automatically after TTL expiry and evicts removed members", async () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(71).address;
  const s2 = pqSigner(72).address;
  const [msPda] = deriveMultisigPda(pid, s1, 88n);
  const [p1Pda] = deriveProposalPda(pid, msPda, 1n);
  const [p2Pda] = deriveProposalPda(pid, msPda, 2n);

  let msRaw = encodeFakeMultisig({
    creator: s1,
    salt: 88,
    threshold: 1,
    timeLock: 0,
    txIndex: 1,
    staleIndex: 0,
    members: [
      { key: s1, permissions: PERM_ALL },
      { key: s2, permissions: PERM_ALL },
    ],
  });
  const accounts = new Map([
    [
      p1Pda.toBase58(),
      {
        data: encodeFakeProposal({
          multisig: msPda,
          txIndex: 1,
          status: STATUS_ACTIVE,
          timestamp: 1000,
        }),
      },
    ],
  ]);

  let calls = 0;
  const rpc = {
    async getAccountInfo(pk) {
      if (pk.toBase58() === msPda.toBase58()) return { data: msRaw };
      return accounts.get(pk.toBase58()) || null;
    },
    async getProgramAccounts() {
      calls++;
      return [{ pubkey: msPda, account: { data: msRaw } }];
    },
  };

  const db = new DatabaseSync(":memory:");
  ensureSquadsIndexSchema(db);
  const app = express();
  app.use(createSquadsRouter({ rpc, programId: pid, db, memberCacheTtlMs: 40 }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Initial fetch populates SQLite from RPC.
    const r1 = await fetch(`${base}/api/squads/member/${s1.toBase58()}`).then((r) => r.json());
    assert.equal(r1.source, "sqlite+rpc");
    assert.equal(r1.multisigs.length, 1);
    assert.equal(r1.pendingProposals.length, 1);
    assert.equal(calls, 1);

    // Burst call within TTL stays on SQLite.
    const r2 = await fetch(`${base}/api/squads/member/${s1.toBase58()}`).then((r) => r.json());
    assert.equal(r2.source, "sqlite");
    assert.equal(calls, 1);

    // Mutate chain state: remove s1 and add proposal 2.
    msRaw = encodeFakeMultisig({
      creator: s1,
      salt: 88,
      threshold: 1,
      timeLock: 0,
      txIndex: 2,
      staleIndex: 0,
      members: [{ key: s2, permissions: PERM_ALL }],
    });
    accounts.set(p2Pda.toBase58(), {
      data: encodeFakeProposal({
        multisig: msPda,
        txIndex: 2,
        status: STATUS_ACTIVE,
        timestamp: 2000,
      }),
    });

    // Wait for TTL expiry -> automatic refresh without ?refresh=1.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // s1 sees eviction immediately.
    const r3 = await fetch(`${base}/api/squads/member/${s1.toBase58()}`).then((r) => r.json());
    assert.equal(r3.source, "sqlite+rpc");
    assert.equal(r3.multisigs.length, 0);
    assert.equal(r3.pendingProposals.length, 0);
    assert.equal(calls, 2);

    // s2 refreshes and sees both proposals.
    const r4 = await fetch(`${base}/api/squads/member/${s2.toBase58()}`).then((r) => r.json());
    assert.equal(r4.source, "sqlite+rpc");
    assert.equal(r4.multisigs.length, 1);
    assert.equal(r4.pendingProposals.length, 2);
    assert.equal(calls, 3);

    // ?refresh=1 forces immediate refresh even inside the TTL window.
    const r5 = await fetch(`${base}/api/squads/member/${s2.toBase58()}?refresh=1`).then((r) => r.json());
    assert.equal(r5.source, "sqlite+rpc");
    assert.equal(calls, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test("Tags 21 & 22: VaultTransactionAccountsClose and BatchAccountsClose builders, decoders, and build routes", async () => {
  const pid = Keypair.generate().publicKey;
  const s1 = pqSigner(81).address;
  const [msPda] = deriveMultisigPda(pid, s1, 91n);

  const ix21 = buildVaultTransactionAccountsCloseIx({
    programId: pid,
    closer: s1,
    multisig: msPda,
    txIndex: 4n,
    rentRecipient: s1,
  });
  assert.equal(ix21.keys.length, 5);
  assert.deepEqual(decodeSquadsInstruction(ix21.data), {
    tag: TAG_VAULT_TX_ACCOUNTS_CLOSE,
    name: "VaultTransactionAccountsClose",
    txIndex: 4n,
  });

  const ix22Batch = buildBatchAccountsCloseIx({
    programId: pid,
    closer: s1,
    multisig: msPda,
    batchIndex: 5n,
    batchTxIdx: 0,
    rentRecipient: s1,
  });
  assert.equal(ix22Batch.keys.length, 5);
  assert.deepEqual(decodeSquadsInstruction(ix22Batch.data), {
    tag: TAG_BATCH_ACCOUNTS_CLOSE,
    name: "BatchAccountsClose",
    batchIndex: 5n,
    batchTxIdx: 0,
  });

  const ix22Tx = buildBatchAccountsCloseIx({
    programId: pid,
    closer: s1,
    multisig: msPda,
    batchIndex: 5n,
    batchTxIdx: 2,
    rentRecipient: s1,
  });
  assert.equal(ix22Tx.keys.length, 6);
  assert.deepEqual(decodeSquadsInstruction(ix22Tx.data), {
    tag: TAG_BATCH_ACCOUNTS_CLOSE,
    name: "BatchAccountsClose",
    batchIndex: 5n,
    batchTxIdx: 2,
  });

  const app = express();
  app.use(createSquadsRouter({ rpc: {}, programId: pid }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const postBuild = (action, body) =>
      fetch(`${base}/api/squads/build/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((r) => r.json());

    const b21 = await postBuild("vault-tx-close", {
      closer: s1.toBase58(),
      multisig: msPda.toBase58(),
      txIndex: "4",
      rentRecipient: s1.toBase58(),
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b21.instruction.dataBase64, "base64")).tag, TAG_VAULT_TX_ACCOUNTS_CLOSE);
    assert.equal(b21.derived.vaultTransaction, deriveTransactionPda(pid, msPda, 4n)[0].toBase58());

    const b22a = await postBuild("batch-close", {
      closer: s1.toBase58(),
      multisig: msPda.toBase58(),
      batchIndex: "5",
      batchTxIdx: 0,
      rentRecipient: s1.toBase58(),
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b22a.instruction.dataBase64, "base64")).tag, TAG_BATCH_ACCOUNTS_CLOSE);
    assert.equal(b22a.derived.batch, deriveBatchPda(pid, msPda, 5n)[0].toBase58());
    assert.equal(b22a.derived.batchTransaction, undefined);

    const b22b = await postBuild("batch-close", {
      closer: s1.toBase58(),
      multisig: msPda.toBase58(),
      batchIndex: "5",
      batchTxIdx: 2,
      rentRecipient: s1.toBase58(),
    });
    assert.equal(decodeSquadsInstruction(Buffer.from(b22b.instruction.dataBase64, "base64")).batchTxIdx, 2);
    assert.equal(b22b.derived.batchTransaction, deriveBatchTransactionPda(pid, msPda, 5n, 2)[0].toBase58());
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
