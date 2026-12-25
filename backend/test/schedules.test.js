import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { base58Encode } from "../src/util.js";
import {
  ESCROW_ACCOUNT_SIZE,
  ESCROW_DISCRIMINATOR,
  createSchedulesService,
  decodeEscrowAccount,
  deriveEscrowPda,
  deriveEscrowVaultPda,
  encodeCreateScheduleData,
} from "../src/schedules.js";

function encodeEscrowAccount({
  sender,
  recipient,
  scheduleId = 1n,
  amountLamports = 1_000n,
  unlockTimestamp = 0n,
  unlockSlot = 0n,
  minRecipientBalance = 0n,
  createdSlot = 100n,
  settledSlot = 0n,
  status = 0,
  cancellable = 0,
  escrowBump = 254,
  vaultBump = 255,
  memo = "",
}) {
  const memoBytes = Buffer.from(memo, "utf8");
  const buf = Buffer.alloc(ESCROW_ACCOUNT_SIZE);
  ESCROW_DISCRIMINATOR.copy(buf, 0);
  sender.toBuffer().copy(buf, 8);
  recipient.toBuffer().copy(buf, 40);
  buf.writeBigUInt64LE(scheduleId, 72);
  buf.writeBigUInt64LE(amountLamports, 80);
  buf.writeBigInt64LE(unlockTimestamp, 88);
  buf.writeBigUInt64LE(unlockSlot, 96);
  buf.writeBigUInt64LE(minRecipientBalance, 104);
  buf.writeBigUInt64LE(createdSlot, 112);
  buf.writeBigUInt64LE(settledSlot, 120);
  buf[128] = status;
  buf[129] = cancellable;
  buf[130] = escrowBump;
  buf[131] = vaultBump;
  buf[132] = memoBytes.length;
  memoBytes.copy(buf, 133);
  return buf;
}

function u64le(value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(value);
  return buf;
}

test("decodeEscrowAccount reads exact 188-byte layout and rejects bad discriminators", () => {
  assert.equal(ESCROW_ACCOUNT_SIZE, 188);
  const sender = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const buffer = encodeEscrowAccount({
    sender,
    recipient,
    scheduleId: 42n,
    amountLamports: 5_000_000_000n,
    unlockTimestamp: 1_700_000_000n,
    unlockSlot: 1_000n,
    minRecipientBalance: 2_000_000_000n,
    createdSlot: 123n,
    settledSlot: 0n,
    status: 1,
    cancellable: 1,
    escrowBump: 255,
    vaultBump: 254,
    memo: "hello",
  });
  const decoded = decodeEscrowAccount(buffer);
  assert.equal(decoded.sender, sender.toBase58());
  assert.equal(decoded.recipient, recipient.toBase58());
  assert.equal(decoded.scheduleId, 42n);
  assert.equal(decoded.amountLamports, 5_000_000_000n);
  assert.equal(decoded.unlockTimestamp, 1_700_000_000n);
  assert.equal(decoded.unlockSlot, 1_000n);
  assert.equal(decoded.minRecipientBalance, 2_000_000_000n);
  assert.equal(decoded.createdSlot, 123n);
  assert.equal(decoded.settledSlot, 0n);
  assert.equal(decoded.status, 1);
  assert.equal(decoded.cancellable, 1);
  assert.equal(decoded.escrowBump, 255);
  assert.equal(decoded.vaultBump, 254);
  assert.equal(decoded.memoLen, 5);
  assert.equal(decoded.memo, "hello");

  const badDiscriminator = Buffer.from(buffer);
  badDiscriminator[0] = 0x58; // 'X'
  assert.throws(() => decodeEscrowAccount(badDiscriminator), /discriminator/i);

  const tooShort = buffer.subarray(0, ESCROW_ACCOUNT_SIZE - 1);
  assert.throws(() => decodeEscrowAccount(tooShort), /188/);

  const badMemoLen = Buffer.from(buffer);
  badMemoLen[132] = 56;
  assert.throws(() => decodeEscrowAccount(badMemoLen), /memo_len/i);
});

test("deriveEscrowPda and deriveEscrowVaultPda are deterministic and match seeds", () => {
  const programId = Keypair.generate().publicKey;
  const sender = Keypair.generate().publicKey;
  const otherSender = Keypair.generate().publicKey;
  const otherProgram = Keypair.generate().publicKey;

  const expectedEscrow = PublicKey.findProgramAddressSync(
    [Buffer.from("escrow"), sender.toBuffer(), u64le(42n)],
    programId,
  )[0];
  const escrow = deriveEscrowPda(programId, sender, 42n);
  assert.ok(escrow.equals(expectedEscrow));
  assert.ok(deriveEscrowPda(programId, sender, 42n).equals(escrow));
  assert.ok(deriveEscrowPda(programId.toBase58(), sender.toBase58(), "42").equals(escrow));
  assert.ok(!deriveEscrowPda(programId, sender, 43n).equals(escrow));
  assert.ok(!deriveEscrowPda(programId, otherSender, 42n).equals(escrow));
  assert.ok(!deriveEscrowPda(otherProgram, sender, 42n).equals(escrow));

  const expectedVault = PublicKey.findProgramAddressSync(
    [Buffer.from("escrow-vault"), escrow.toBuffer()],
    programId,
  )[0];
  const vault = deriveEscrowVaultPda(programId, escrow);
  assert.ok(vault.equals(expectedVault));
  assert.ok(deriveEscrowVaultPda(programId, escrow.toBase58()).equals(vault));
  assert.ok(
    !deriveEscrowVaultPda(programId, deriveEscrowPda(programId, sender, 43n)).equals(
      vault,
    ),
  );
});

test("encodeCreateScheduleData produces exact 43 + memoLen byte payloads", () => {
  const noMemo = encodeCreateScheduleData({
    scheduleId: 9n,
    amountLamports: 1_000_000n,
    unlockTimestamp: 1_700_000_000n,
    unlockSlot: 500n,
    minRecipientBalance: 10_000n,
    cancellable: 1,
    memo: "",
  });
  assert.equal(noMemo.length, 43);
  assert.equal(noMemo[0], 0);
  assert.equal(noMemo.readBigUInt64LE(1), 9n);
  assert.equal(noMemo.readBigUInt64LE(9), 1_000_000n);
  assert.equal(noMemo.readBigInt64LE(17), 1_700_000_000n);
  assert.equal(noMemo.readBigUInt64LE(25), 500n);
  assert.equal(noMemo.readBigUInt64LE(33), 10_000n);
  assert.equal(noMemo[41], 1);
  assert.equal(noMemo[42], 0);

  const withMemo = encodeCreateScheduleData({
    scheduleId: 9,
    amountLamports: 1_000_000,
    unlockSlot: 500,
    cancellable: true,
    memo: "hello",
  });
  assert.equal(withMemo.length, 48);
  assert.equal(withMemo[42], 5);
  assert.equal(withMemo.subarray(43).toString("utf8"), "hello");

  const maxMemo = encodeCreateScheduleData({
    scheduleId: 9n,
    amountLamports: 1n,
    unlockTimestamp: 1n,
    memo: "a".repeat(55),
  });
  assert.equal(maxMemo.length, 98);

  assert.throws(
    () =>
      encodeCreateScheduleData({
        scheduleId: 1n,
        amountLamports: 1n,
        unlockSlot: 1n,
        memo: "a".repeat(56),
      }),
    /55/,
  );
  assert.throws(
    () =>
      encodeCreateScheduleData({
        scheduleId: 1n,
        amountLamports: 1n,
      }),
    /condition/i,
  );
  assert.throws(
    () =>
      encodeCreateScheduleData({
        scheduleId: 1n,
        amountLamports: 0n,
        unlockSlot: 1n,
      }),
    /greater than zero/,
  );
  assert.throws(
    () =>
      encodeCreateScheduleData({
        scheduleId: 1n,
        amountLamports: 1n,
        unlockSlot: 1n,
        cancellable: 2,
      }),
    /cancellable/,
  );
});

test("createSchedulesService persists escrows across pruning and computes claimable across all conditions", async () => {
  const db = new DatabaseSync(":memory:");
  const programId = Keypair.generate().publicKey;
  const sender = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;

  let nowUnix = 1_700_000_000;
  let currentSlot = 5_000;
  let recipientLamports = 3_000_000_000n;
  let pruned = false;

  const makeEscrow = (scheduleId, overrides = {}) => {
    const escrowPda = deriveEscrowPda(programId, sender, scheduleId);
    const vaultPda = deriveEscrowVaultPda(programId, escrowPda);
    const data = encodeEscrowAccount({
      sender,
      recipient,
      scheduleId,
      createdSlot: 1_000n + scheduleId,
      ...overrides,
    });
    return { scheduleId, escrowPda, vaultPda, data };
  };

  const readyTime = makeEscrow(1n, {
    amountLamports: 1_000_000_000n,
    unlockTimestamp: BigInt(nowUnix - 10),
    cancellable: 1,
    memo: "time ready",
  });
  const lockedTime = makeEscrow(2n, {
    amountLamports: 2_000_000_000n,
    unlockTimestamp: BigInt(nowUnix + 1_000),
    memo: "future time",
  });
  const lockedSlot = makeEscrow(3n, {
    amountLamports: 3_000_000_000n,
    unlockSlot: BigInt(currentSlot + 500),
    memo: "future slot",
  });
  const lockedBalance = makeEscrow(4n, {
    amountLamports: 4_000_000_000n,
    unlockTimestamp: BigInt(nowUnix - 10),
    unlockSlot: BigInt(currentSlot - 1),
    minRecipientBalance: 5_000_000_000n,
    memo: "balance not met",
  });
  const readyBalance = makeEscrow(5n, {
    amountLamports: 5_000_000_000n,
    unlockTimestamp: BigInt(nowUnix - 10),
    unlockSlot: BigInt(currentSlot),
    minRecipientBalance: 2_000_000_000n,
    memo: "balance met",
  });
  const claimed = makeEscrow(6n, {
    amountLamports: 100n,
    unlockTimestamp: BigInt(nowUnix - 10),
    status: 1,
    settledSlot: 4_990n,
  });
  const cancelled = makeEscrow(7n, {
    amountLamports: 100n,
    unlockTimestamp: BigInt(nowUnix - 10),
    status: 2,
    cancellable: 1,
    settledSlot: 4_995n,
  });
  const directOnly = makeEscrow(8n, {
    amountLamports: 8_000_000_000n,
    unlockTimestamp: BigInt(nowUnix - 10),
    memo: "direct lookup",
  });

  const allEscrows = [
    readyTime,
    lockedTime,
    lockedSlot,
    lockedBalance,
    readyBalance,
    claimed,
    cancelled,
    directOnly,
  ];
  const byPda = new Map(
    allEscrows.map((entry) => [entry.escrowPda.toBase58(), entry]),
  );

  const createInstruction = Buffer.alloc(43);
  createInstruction[0] = 0;

  const fakeConnection = {
    async getSignaturesForAddress() {
      if (pruned) return [];
      return [
        { signature: "sigLog", err: null, slot: 1_000 },
        { signature: "sigCompiled", err: null, slot: 1_001 },
        { signature: "sigV2Raw", err: null, slot: 1_002 },
      ];
    },
    async getTransaction(sig, options) {
      assert.equal(options.maxSupportedTransactionVersion, 2);
      if (sig === "sigLog") {
        return {
          meta: {
            err: null,
            logMessages: [
              `Program log: EDGE_SCHEDULE_CREATE:${readyTime.escrowPda.toBase58()}:${sender.toBase58()}:${recipient.toBase58()}:1000000000`,
            ],
          },
          transaction: { message: { staticAccountKeys: [], compiledInstructions: [] } },
        };
      }
      if (sig === "sigCompiled") {
        const discovered = [
          lockedTime,
          lockedSlot,
          lockedBalance,
          readyBalance,
          claimed,
          cancelled,
        ];
        const staticAccountKeys = [
          sender,
          recipient,
          SystemProgram.programId,
          programId,
          ...discovered.map((entry) => entry.escrowPda),
        ];
        return {
          meta: { err: null, logMessages: [], loadedAddresses: { writable: [], readonly: [] } },
          transaction: {
            message: {
              staticAccountKeys,
              compiledInstructions: discovered.map((entry) => ({
                programIdIndex: 3,
                accountKeyIndexes: [0, 1, staticAccountKeys.indexOf(entry.escrowPda), 2, 4],
                data: createInstruction,
              })),
            },
          },
        };
      }
      // Raw v2 JSON-RPC shape (base58 instruction data).
      const staticAccountKeys = [
        sender.toBase58(),
        recipient.toBase58(),
        SystemProgram.programId.toBase58(),
        programId.toBase58(),
        directOnly.escrowPda.toBase58(),
      ];
      return {
        version: 2,
        meta: { err: null, logMessages: [], loadedAddresses: { writable: [], readonly: [] } },
        transaction: {
          message: {
            accountKeys: staticAccountKeys,
            instructions: [
              {
                programIdIndex: 3,
                accounts: [0, 1, 4, 4, 2],
                data: base58Encode(createInstruction),
              },
            ],
          },
        },
      };
    },
    async getMultipleAccountsInfo(keys) {
      return keys.map((key) => {
        const addr = key.toBase58();
        const entry = byPda.get(addr);
        if (entry) {
          return {
            owner: programId,
            data: entry.data,
            lamports: 2_000_000,
          };
        }
        if (addr === recipient.toBase58()) {
          return {
            owner: SystemProgram.programId,
            data: Buffer.alloc(0),
            lamports: Number(recipientLamports),
          };
        }
        return null;
      });
    },
    async getAccountInfo(key) {
      const addr = key.toBase58();
      const entry = byPda.get(addr);
      if (!entry) return null;
      return { owner: programId, data: entry.data, lamports: 2_000_000 };
    },
    async getSlot() {
      return currentSlot;
    },
  };

  const makeService = () =>
    createSchedulesService({
      escrowProgramId: programId.toBase58(),
      connection: fakeConnection,
      db,
      now: () => nowUnix * 1000,
    });

  const svc1 = makeService();
  const first = await svc1.listSchedules({ force: true });
  assert.equal(first.escrowProgramId, programId.toBase58());
  assert.equal(first.currentSlot, currentSlot);
  assert.equal(first.currentTimestamp, nowUnix);
  assert.equal(first.schedules.length, 8);

  const byId = new Map(first.schedules.map((s) => [s.scheduleId, s]));
  assert.equal(byId.get("1").claimable, true);
  assert.equal(byId.get("1").statusLabel, "claimable");
  assert.equal(byId.get("1").vaultPda, readyTime.vaultPda.toBase58());
  assert.equal(byId.get("1").memo, "time ready");
  assert.equal(byId.get("1").cancellable, true);
  assert.equal(byId.get("2").claimable, false);
  assert.equal(byId.get("2").statusLabel, "locked");
  assert.equal(byId.get("3").claimable, false);
  assert.equal(byId.get("4").claimable, false);
  assert.equal(byId.get("4").balanceMet, false);
  assert.equal(byId.get("5").claimable, true);
  assert.equal(byId.get("5").balanceMet, true);
  assert.equal(byId.get("6").statusLabel, "claimed");
  assert.equal(byId.get("6").claimable, false);
  assert.equal(byId.get("7").statusLabel, "cancelled");
  assert.equal(byId.get("8").claimable, true);
  assert.deepEqual(byId.get("5").conditions, {
    unlockTimestamp: nowUnix - 10,
    unlockSlot: currentSlot,
    minRecipientBalance: "2000000000",
    minRecipientBalanceEdge: 2,
  });

  assert.deepEqual(first.stats, {
    total: 8,
    locked: 3,
    claimable: 3,
    claimed: 1,
    cancelled: 1,
    totalLockedEdge: 23,
  });

  const claimableOnly = await svc1.listSchedules({ status: "claimable", force: true });
  assert.deepEqual(
    claimableOnly.schedules.map((s) => s.scheduleId).sort(),
    ["1", "5", "8"],
  );
  const settledOnly = await svc1.listSchedules({ status: "settled", force: true });
  assert.deepEqual(
    settledOnly.schedules.map((s) => s.scheduleId).sort(),
    ["6", "7"],
  );
  const mine = await svc1.listSchedules({ address: recipient.toBase58(), force: true });
  assert.equal(mine.schedules.length, 8);

  // Every discovered escrow is persisted in SQLite.
  const persisted = db
    .prepare("SELECT escrow FROM known_schedules ORDER BY discovered_at ASC, escrow ASC")
    .all()
    .map((row) => row.escrow);
  assert.equal(persisted.length, 8);
  for (const entry of allEscrows) {
    assert.ok(persisted.includes(entry.escrowPda.toBase58()));
  }

  // Direct getAccountInfo fallback discovers and persists an escrow too.
  const direct = makeEscrow(9n, {
    amountLamports: 9_000_000_000n,
    unlockTimestamp: BigInt(nowUnix - 10),
    memo: "direct fallback",
  });
  byPda.set(direct.escrowPda.toBase58(), direct);
  const directSchedule = await svc1.getSchedule(direct.escrowPda.toBase58());
  assert.equal(directSchedule.scheduleId, "9");
  assert.equal(directSchedule.claimable, true);
  const persistedAfterDirect = db
    .prepare("SELECT escrow FROM known_schedules WHERE escrow = ?")
    .all(direct.escrowPda.toBase58());
  assert.equal(persistedAfterDirect.length, 1);
  await assert.rejects(
    () => svc1.getSchedule(Keypair.generate().publicKey.toBase58()),
    /not found/i,
  );

  // Ledger pruning + fresh service instance: known escrows survive restarts.
  pruned = true;
  const svc2 = makeService();
  const afterPrune = await svc2.listSchedules({ force: true });
  assert.equal(afterPrune.schedules.length, 9);
  assert.equal(afterPrune.stats.total, 9);
  assert.equal(afterPrune.stats.claimable, 4);

  // Advancing slot + balance makes previously locked schedules claimable.
  currentSlot = 5_600;
  recipientLamports = 6_000_000_000n;
  const afterChainMove = await svc2.listSchedules({ force: true });
  const movedById = new Map(afterChainMove.schedules.map((s) => [s.scheduleId, s]));
  assert.equal(movedById.get("3").claimable, true);
  assert.equal(movedById.get("4").claimable, true);
  assert.equal(movedById.get("2").claimable, false);

  // Advancing timestamp makes the time-locked schedule claimable.
  nowUnix += 2_000;
  const afterTime = await svc2.listSchedules({ force: true });
  const timeById = new Map(afterTime.schedules.map((s) => [s.scheduleId, s]));
  assert.equal(timeById.get("2").claimable, true);
  assert.equal(afterTime.stats.claimable, 7);

  db.close();
});
