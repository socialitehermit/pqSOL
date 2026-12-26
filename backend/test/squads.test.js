import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { deriveMlDsa44Keypair } from "../src/pq.js";
import {
  ACTION_ADD_MEMBER,
  ACTION_ADD_SPENDING_LIMIT,
  ACTION_CHANGE_THRESHOLD,
  ACTION_REMOVE_MEMBER,
  ACTION_REMOVE_SPENDING_LIMIT,
  ACTION_SET_RENT_COLLECTOR,
  ACTION_SET_TIME_LOCK,
  DISC_CONFIG_TX,
  DISC_MULTISIG,
  DISC_PROPOSAL,
  DISC_SPENDING_LIMIT,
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
  STATUS_APPROVED,
  TAG_CONFIG_TX_CREATE,
  TAG_CONFIG_TX_EXECUTE,
  TAG_MULTISIG_CREATE,
  TAG_PROPOSAL_ACTIVATE,
  TAG_PROPOSAL_APPROVE,
  TAG_PROPOSAL_CANCEL,
  TAG_PROPOSAL_CREATE,
  TAG_PROPOSAL_REJECT,
  TAG_SPENDING_LIMIT_ADD,
  TAG_SPENDING_LIMIT_REMOVE,
  TAG_SPENDING_LIMIT_USE,
  TAG_VAULT_TX_CREATE,
  TAG_VAULT_TX_EXECUTE,
  buildConfigTransactionCreateIx,
  buildConfigTransactionExecuteIx,
  buildMultisigCreateIx,
  buildProposalActivateIx,
  buildProposalApproveIx,
  buildProposalCancelIx,
  buildProposalCreateIx,
  buildProposalRejectIx,
  buildSpendingLimitAddIx,
  buildSpendingLimitRemoveIx,
  buildSpendingLimitUseIx,
  buildVaultTransactionCreateIx,
  buildVaultTransactionExecuteIx,
  createSquadsRouter,
  decodeConfigTransaction,
  decodeMultisig,
  decodeProposal,
  decodeSpendingLimit,
  decodeSquadsInstruction,
  decodeVaultTransaction,
  deriveMultisigPda,
  deriveProposalPda,
  deriveSpendingLimitPda,
  deriveTransactionPda,
  deriveVaultPda,
  encodeConfigActions,
  encodeStoredInstructions,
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
