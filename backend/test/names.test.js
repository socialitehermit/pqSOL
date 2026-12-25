import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { openDatabase, listKnownNames, rememberName, closeDb } from "../src/db.js";
import {
  NAMES_CONFIG_DISCRIMINATOR,
  NAMES_CONFIG_SIZE,
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  decodeNameRecord,
  decodeNamesConfig,
  decodeReverseRecord,
  deriveNameRecordPda,
  deriveNamesConfigPda,
  deriveReverseRecordPda,
  normalizePqName,
  createNamesService,
} from "../src/names.js";

function encodeNamesConfig({
  authority,
  burnSink,
  treasury,
  baseFeeLamports = 10_000_000n,
  shortFeeLamports = 50_000_000n,
  burnShareBps = 8000,
  totalRegistered = 7n,
  totalBurned = 64_000_000n,
  paused = 0,
  bump = 254,
}) {
  const buf = Buffer.alloc(NAMES_CONFIG_SIZE);
  NAMES_CONFIG_DISCRIMINATOR.copy(buf, 0);
  authority.toBuffer().copy(buf, 8);
  burnSink.toBuffer().copy(buf, 40);
  treasury.toBuffer().copy(buf, 72);
  buf.writeBigUInt64LE(baseFeeLamports, 104);
  buf.writeBigUInt64LE(shortFeeLamports, 112);
  buf.writeUInt16LE(burnShareBps, 120);
  buf.writeBigUInt64LE(totalRegistered, 122);
  buf.writeBigUInt64LE(totalBurned, 130);
  buf[138] = paused;
  buf[139] = bump;
  return buf;
}

function encodeNameRecord({
  owner,
  target,
  registeredAt = 1_700_000_000,
  updatedAt = 1_700_000_100,
  name = "alice",
  bump = 253,
}) {
  const nameBytes = Buffer.from(name, "ascii");
  const buf = Buffer.alloc(NAME_RECORD_SIZE);
  NAME_RECORD_DISCRIMINATOR.copy(buf, 0);
  owner.toBuffer().copy(buf, 8);
  target.toBuffer().copy(buf, 40);
  buf.writeBigInt64LE(BigInt(registeredAt), 72);
  buf.writeBigInt64LE(BigInt(updatedAt), 80);
  buf[88] = nameBytes.length;
  nameBytes.copy(buf, 89);
  buf[121] = bump;
  return buf;
}

function encodeReverseRecord({ target, name = "alice", bump = 252 }) {
  const nameBytes = Buffer.from(name, "ascii");
  const buf = Buffer.alloc(REVERSE_RECORD_SIZE);
  REVERSE_RECORD_DISCRIMINATOR.copy(buf, 0);
  target.toBuffer().copy(buf, 8);
  buf[40] = nameBytes.length;
  nameBytes.copy(buf, 41);
  buf[73] = bump;
  return buf;
}

function fakeConnection(accounts) {
  return {
    async getAccountInfo(pubkey) {
      return accounts.get(pubkey.toBase58()) ?? null;
    },
    async getMultipleAccountsInfo(pubkeys) {
      return pubkeys.map((pubkey) => accounts.get(pubkey.toBase58()) ?? null);
    },
  };
}

function account(owner, data) {
  return { owner, data };
}

test("normalizePqName strips .pq, lowercases, and validates name rules", () => {
  assert.equal(normalizePqName("alice"), "alice");
  assert.equal(normalizePqName("Alice"), "alice");
  assert.equal(normalizePqName("Alice.PQ"), "alice");
  assert.equal(normalizePqName("  pq-1.pq  "), "pq-1");
  assert.equal(normalizePqName("a"), "a");
  assert.equal(normalizePqName("a".repeat(32)), "a".repeat(32));
  assert.equal(normalizePqName("a-b-c"), "a-b-c");
  assert.equal(normalizePqName("0-9"), "0-9");

  const invalid = [
    "",
    "   ",
    ".pq",
    "-alice",
    "alice-",
    "a--b",
    "--",
    "-",
    "a_b",
    "a.b",
    "a b",
    "alice.pq.pq",
    "a".repeat(33),
    null,
    undefined,
    42,
  ];
  for (const input of invalid) {
    assert.throws(
      () => normalizePqName(input),
      (err) => err?.status === 400,
      `expected invalid name: ${String(input)}`,
    );
  }
});

test("decodeNamesConfig reads the 140-byte PQNAME01 layout", () => {
  const authority = Keypair.generate().publicKey;
  const burnSink = Keypair.generate().publicKey;
  const treasury = Keypair.generate().publicKey;
  const buffer = encodeNamesConfig({
    authority,
    burnSink,
    treasury,
    baseFeeLamports: 10_000_000n,
    shortFeeLamports: 50_000_000n,
    burnShareBps: 8000,
    totalRegistered: 17n,
    totalBurned: 136_000_000n,
    paused: 1,
    bump: 254,
  });
  assert.equal(NAMES_CONFIG_SIZE, 140);
  const decoded = decodeNamesConfig(buffer);
  assert.equal(decoded.authority, authority.toBase58());
  assert.equal(decoded.burnSink, burnSink.toBase58());
  assert.equal(decoded.treasury, treasury.toBase58());
  assert.equal(decoded.baseFeeLamports, 10_000_000n);
  assert.equal(decoded.shortFeeLamports, 50_000_000n);
  assert.equal(decoded.burnShareBps, 8000);
  assert.equal(decoded.totalRegistered, 17n);
  assert.equal(decoded.totalBurned, 136_000_000n);
  assert.equal(decoded.paused, true);
  assert.equal(decoded.bump, 254);

  // base64 and [base64, "base64"] account-data shapes both decode.
  assert.equal(
    decodeNamesConfig(buffer.toString("base64")).authority,
    authority.toBase58(),
  );
  assert.equal(
    decodeNamesConfig([buffer.toString("base64"), "base64"]).bump,
    254,
  );

  assert.throws(
    () => decodeNamesConfig(buffer.subarray(0, 139)),
    (err) => err?.status === 400,
  );
  const badDisc = Buffer.from(buffer);
  badDisc[0] = 0x00;
  assert.throws(
    () => decodeNamesConfig(badDisc),
    (err) => err?.status === 400,
  );
  const badBps = encodeNamesConfig({
    authority,
    burnSink,
    treasury,
    burnShareBps: 10_001,
  });
  assert.throws(
    () => decodeNamesConfig(badBps),
    (err) => err?.status === 400,
  );
});

test("decodeNameRecord reads the 122-byte PQNAME02 layout and validates names", () => {
  const owner = Keypair.generate().publicKey;
  const target = Keypair.generate().publicKey;
  const buffer = encodeNameRecord({
    owner,
    target,
    registeredAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    name: "alice",
    bump: 253,
  });
  assert.equal(NAME_RECORD_SIZE, 122);
  const decoded = decodeNameRecord(buffer);
  assert.equal(decoded.owner, owner.toBase58());
  assert.equal(decoded.target, target.toBase58());
  assert.equal(decoded.registeredAt, 1_700_000_000);
  assert.equal(decoded.updatedAt, 1_700_000_100);
  assert.equal(decoded.nameLen, 5);
  assert.equal(decoded.name, "alice");
  assert.equal(decoded.bump, 253);

  assert.throws(
    () => decodeNameRecord(buffer.subarray(0, 121)),
    (err) => err?.status === 400,
  );
  const badDisc = Buffer.from(buffer);
  badDisc[0] = 0x00;
  assert.throws(
    () => decodeNameRecord(badDisc),
    (err) => err?.status === 400,
  );
  const zeroLen = encodeNameRecord({ owner, target, name: "" });
  assert.throws(
    () => decodeNameRecord(zeroLen),
    (err) => err?.status === 400,
  );
  const badName = encodeNameRecord({ owner, target, name: "Alice" });
  assert.throws(
    () => decodeNameRecord(badName),
    (err) => err?.status === 400,
  );
});

test("decodeReverseRecord reads the 74-byte PQNAME03 layout", () => {
  const target = Keypair.generate().publicKey;
  const buffer = encodeReverseRecord({ target, name: "alice", bump: 252 });
  assert.equal(REVERSE_RECORD_SIZE, 74);
  const decoded = decodeReverseRecord(buffer);
  assert.equal(decoded.target, target.toBase58());
  assert.equal(decoded.nameLen, 5);
  assert.equal(decoded.name, "alice");
  assert.equal(decoded.bump, 252);

  assert.throws(
    () => decodeReverseRecord(buffer.subarray(0, 73)),
    (err) => err?.status === 400,
  );
  const badDisc = Buffer.from(buffer);
  badDisc[0] = 0x00;
  assert.throws(
    () => decodeReverseRecord(badDisc),
    (err) => err?.status === 400,
  );
});

test("PDA helpers derive canonical names-config, pq-name and pq-reverse seeds", () => {
  const program = Keypair.generate().publicKey;
  const target = Keypair.generate().publicKey;
  assert.equal(
    deriveNamesConfigPda(program).toBase58(),
    PublicKey.findProgramAddressSync(
      [Buffer.from("names-config")],
      program,
    )[0].toBase58(),
  );
  assert.equal(
    deriveNameRecordPda(program, "alice").toBase58(),
    PublicKey.findProgramAddressSync(
      [Buffer.from("pq-name"), Buffer.from("alice")],
      program,
    )[0].toBase58(),
  );
  assert.equal(
    deriveNameRecordPda(program, "Alice.PQ").toBase58(),
    deriveNameRecordPda(program, "alice").toBase58(),
  );
  assert.notEqual(
    deriveNameRecordPda(program, "alice").toBase58(),
    deriveNameRecordPda(program, "bob").toBase58(),
  );
  assert.equal(
    deriveReverseRecordPda(program, target).toBase58(),
    PublicKey.findProgramAddressSync(
      [Buffer.from("pq-reverse"), target.toBuffer()],
      program,
    )[0].toBase58(),
  );
});

test("forward resolve, fee selection, known_names persistence and overview verification", async () => {
  const db = openDatabase(":memory:");
  try {
    const program = Keypair.generate().publicKey;
    const authority = Keypair.generate().publicKey;
    const burnSink = Keypair.generate().publicKey;
    const treasury = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const target = Keypair.generate().publicKey;
    const configPda = deriveNamesConfigPda(program);
    const alicePda = deriveNameRecordPda(program, "alice");
    const accounts = new Map();
    accounts.set(
      configPda.toBase58(),
      account(
        program,
        encodeNamesConfig({
          authority,
          burnSink,
          treasury,
          baseFeeLamports: 10_000_000n,
          shortFeeLamports: 50_000_000n,
          burnShareBps: 8000,
          totalRegistered: 3n,
          totalBurned: 24_000_000n,
          paused: 0,
        }),
      ),
    );
    accounts.set(
      alicePda.toBase58(),
      account(
        program,
        encodeNameRecord({
          owner,
          target,
          registeredAt: 1_700_000_000,
          updatedAt: 1_700_000_100,
          name: "alice",
        }),
      ),
    );

    const service = createNamesService({
      connection: fakeConnection(accounts),
      namesProgramId: program.toBase58(),
      db,
      rpcTimeoutMs: 1000,
    });

    const alice = await service.resolveName("Alice.PQ");
    assert.equal(alice.available, false);
    assert.equal(alice.name, "alice");
    assert.equal(alice.fqdn, "alice.pq");
    assert.equal(alice.owner, owner.toBase58());
    assert.equal(alice.target, target.toBase58());
    assert.equal(alice.registeredAt, 1_700_000_000);
    assert.equal(alice.updatedAt, 1_700_000_100);
    assert.equal(alice.recordPda, alicePda.toBase58());

    // resolveName persists the on-chain record into known_names.
    let known = listKnownNames({ db });
    assert.equal(known.length, 1);
    assert.equal(known[0].name, "alice");
    assert.equal(known[0].owner, owner.toBase58());
    assert.equal(known[0].target, target.toBase58());
    assert.ok(Number.isInteger(known[0].firstSeen));

    const shortName = await service.resolveName("bob");
    assert.equal(shortName.available, true);
    assert.equal(shortName.fqdn, "bob.pq");
    assert.equal(shortName.feeEdge, 0.05);
    assert.equal(shortName.recordPda, deriveNameRecordPda(program, "bob").toBase58());

    const longName = await service.resolveName("bobby");
    assert.equal(longName.available, true);
    assert.equal(longName.feeEdge, 0.01);

    // Seed a stale known_names row whose NameRecord no longer exists on-chain.
    rememberName(
      { name: "ghost", owner: owner.toBase58(), target: target.toBase58(), firstSeen: 1 },
      db,
    );

    const overview = await service.getOverview();
    assert.equal(overview.programId, program.toBase58());
    assert.equal(overview.configPda, configPda.toBase58());
    assert.equal(overview.burnSinkPda, burnSink.toBase58());
    assert.equal(overview.treasuryPda, treasury.toBase58());
    assert.equal(overview.baseFeeEdge, 0.01);
    assert.equal(overview.shortFeeEdge, 0.05);
    assert.equal(overview.burnShareBps, 8000);
    assert.equal(overview.totalRegistered, 3);
    assert.equal(overview.totalBurnedEdge, 0.024);
    assert.equal(overview.paused, false);
    assert.equal(overview.names.length, 1);
    assert.equal(overview.names[0].name, "alice");

    // recordRegistration verifies on-chain before recording a new name.
    const bobPda = deriveNameRecordPda(program, "bobby");
    accounts.set(
      bobPda.toBase58(),
      account(
        program,
        encodeNameRecord({
          owner,
          target,
          registeredAt: 1_700_000_200,
          updatedAt: 1_700_000_200,
          name: "bobby",
        }),
      ),
    );
    const recorded = await service.recordRegistration("bobby.pq");
    assert.equal(recorded.available, false);
    assert.equal(recorded.name, "bobby");
    known = listKnownNames({ db });
    assert.deepEqual(
      known.map((row) => row.name).sort(),
      ["alice", "bobby", "ghost"],
    );

    // An unregistered name is not recorded by recordRegistration.
    const missing = await service.recordRegistration("nobody");
    assert.equal(missing.available, true);
    assert.equal(
      listKnownNames({ db }).some((row) => row.name === "nobody"),
      false,
    );
  } finally {
    db.close();
  }
});

test("reverseResolve returns a forward-verified name and rejects stale reverse pointers", async () => {
  const db = openDatabase(":memory:");
  try {
    const program = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const target = Keypair.generate().publicKey;
    const staleTarget = Keypair.generate().publicKey;
    const alicePda = deriveNameRecordPda(program, "alice");
    const staleReversePda = deriveReverseRecordPda(program, target);
    const staleForwardPda = deriveNameRecordPda(program, "carol");
    const staleReverseForCarol = deriveReverseRecordPda(program, staleTarget);
    const accounts = new Map();
    accounts.set(
      alicePda.toBase58(),
      account(
        program,
        encodeNameRecord({ owner, target, name: "alice" }),
      ),
    );
    accounts.set(
      staleReversePda.toBase58(),
      account(
        program,
        encodeReverseRecord({ target, name: "alice", bump: 252 }),
      ),
    );
    // carol's reverse record says carol, but carol's forward record points at
    // a different address (stale pointer) — must never resolve.
    accounts.set(
      staleForwardPda.toBase58(),
      account(
        program,
        encodeNameRecord({
          owner,
          target: Keypair.generate().publicKey,
          name: "carol",
        }),
      ),
    );
    accounts.set(
      staleReverseForCarol.toBase58(),
      account(
        program,
        encodeReverseRecord({ target: staleTarget, name: "carol", bump: 251 }),
      ),
    );

    const service = createNamesService({
      connection: fakeConnection(accounts),
      namesProgramId: program.toBase58(),
      db,
      rpcTimeoutMs: 1000,
    });

    const valid = await service.reverseResolve(target.toBase58());
    assert.deepEqual(valid, {
      address: target.toBase58(),
      name: "alice",
      fqdn: "alice.pq",
    });

    const stale = await service.reverseResolve(staleTarget.toBase58());
    assert.deepEqual(stale, {
      address: staleTarget.toBase58(),
      name: null,
      fqdn: null,
    });

    // No reverse record at all.
    const none = await service.reverseResolve(
      Keypair.generate().publicKey.toBase58(),
    );
    assert.equal(none.name, null);
    assert.equal(none.fqdn, null);

    // Invalid address is a 400.
    await assert.rejects(
      () => service.reverseResolve("not-an-address"),
      (err) => err?.status === 400,
    );

    // Stale reverse pointer does not pollute known_names with carol.
    assert.equal(
      listKnownNames({ db }).some((row) => row.name === "carol"),
      false,
    );
  } finally {
    db.close();
  }
});

// Ensure the shared DB singleton is untouched by this test file.
test.after(() => closeDb());
