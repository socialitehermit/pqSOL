import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  MAX_NAME_LEN,
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  deriveNameRecordPda,
  deriveReverseRecordPda,
} from "../src/names.js";
import {
  DOMAIN_KIND_ROOT,
  DOMAIN_KIND_SUB,
  MAX_RECORD_VALUE_LEN,
  PROFILE_RECORD_DISCRIMINATOR,
  PROFILE_RECORD_SIZE,
  SNS_RECORD_TYPES,
  SUBDOMAIN_DISCRIMINATOR,
  SUBDOMAIN_SIZE,
  TAG_CLEAR_REVERSE,
  TAG_CREATE_SUBDOMAIN,
  TAG_DELETE_RECORD,
  TAG_SET_RECORD,
  TAG_UPDATE_SUBDOMAIN,
  buildClearReverseIx,
  buildCreateSubdomainIx,
  buildDeleteRecordIx,
  buildSetRecordIx,
  buildUpdateSubdomainIx,
  createSnsPqRouter,
  decodeClearReverseIx,
  decodeCreateSubdomainIx,
  decodeDeleteRecordIx,
  decodeProfileRecord,
  decodeSetRecordIx,
  decodeSubdomainRecord,
  decodeUpdateSubdomainIx,
  deriveProfileRecordPda,
  deriveSubdomainPda,
  normalizeRecordType,
  parsePqDomain,
  resolvePqProfile,
  reverseResolveBatch,
} from "../src/sns-pq.js";
import { buildSignedV2Transaction, deriveMlDsa44Keypair } from "../src/pq.js";

const PROGRAM_ID = new PublicKey(Buffer.alloc(32, 0x07));

function makeRootAccount(name, owner, target, { registeredAt = 1_750_000_000, updatedAt = 1_750_000_100 } = {}) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-name"), Buffer.from(name)],
    PROGRAM_ID,
  );
  const buf = Buffer.alloc(NAME_RECORD_SIZE);
  NAME_RECORD_DISCRIMINATOR.copy(buf, 0);
  owner.toBuffer().copy(buf, 8);
  target.toBuffer().copy(buf, 40);
  buf.writeBigInt64LE(BigInt(registeredAt), 72);
  buf.writeBigInt64LE(BigInt(updatedAt), 80);
  buf[88] = name.length;
  Buffer.from(name, "ascii").copy(buf, 89);
  buf[121] = bump;
  return { pda, info: { owner: PROGRAM_ID, lamports: 1_800_000, data: buf } };
}

function makeSubAccount(parentPda, sub, owner, target, { createdAt = 1_750_000_200 } = {}) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-sub"), parentPda.toBuffer(), Buffer.from(sub)],
    PROGRAM_ID,
  );
  const buf = Buffer.alloc(SUBDOMAIN_SIZE);
  SUBDOMAIN_DISCRIMINATOR.copy(buf, 0);
  parentPda.toBuffer().copy(buf, 8);
  owner.toBuffer().copy(buf, 40);
  target.toBuffer().copy(buf, 72);
  buf.writeBigInt64LE(BigInt(createdAt), 104);
  buf[112] = sub.length;
  Buffer.from(sub, "ascii").copy(buf, 113);
  buf[145] = bump;
  return { pda, info: { owner: PROGRAM_ID, lamports: 2_144_640, data: buf } };
}

function makeProfileRecordAccount(domainPda, recordType, value, { updatedAt = 1_750_000_300 } = {}) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-rec"), domainPda.toBuffer(), Buffer.from([recordType])],
    PROGRAM_ID,
  );
  const valBuf = Buffer.from(value, "utf8");
  assert.ok(valBuf.length >= 1 && valBuf.length <= MAX_RECORD_VALUE_LEN);
  const buf = Buffer.alloc(PROFILE_RECORD_SIZE);
  PROFILE_RECORD_DISCRIMINATOR.copy(buf, 0);
  domainPda.toBuffer().copy(buf, 8);
  buf[40] = recordType;
  buf.writeBigInt64LE(BigInt(updatedAt), 41);
  buf[49] = valBuf.length;
  valBuf.copy(buf, 50);
  buf[210] = bump;
  return { pda, info: { owner: PROGRAM_ID, lamports: 2_394_240, data: buf } };
}

function makeReverseAccount(target, name) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-reverse"), target.toBuffer()],
    PROGRAM_ID,
  );
  const buf = Buffer.alloc(REVERSE_RECORD_SIZE);
  REVERSE_RECORD_DISCRIMINATOR.copy(buf, 0);
  target.toBuffer().copy(buf, 8);
  buf[40] = name.length;
  Buffer.from(name, "ascii").copy(buf, 41);
  buf[73] = bump;
  return { pda, info: { owner: PROGRAM_ID, lamports: 1_405_920, data: buf } };
}

function makeMockRpc(accountMap) {
  let batchCalls = 0;
  let totalKeys = 0;
  return {
    get stats() {
      return { batchCalls, totalKeys };
    },
    async getMultipleAccountsInfo(keys) {
      batchCalls += 1;
      totalKeys += keys.length;
      return keys.map((k) => accountMap.get(k.toBase58()) ?? null);
    },
  };
}

function kpFromSeedByte(b) {
  const kp = deriveMlDsa44Keypair(new Uint8Array(32).fill(b));
  assert.equal(PublicKey.isOnCurve(kp.address.toBytes()), false, "ML-DSA-44 PDA must be off-curve");
  return kp;
}

test("SNS_RECORD_TYPES covers exact 12 SNS-IP-1 types and aliases", () => {
  assert.deepEqual(Object.values(SNS_RECORD_TYPES), [
    "PQSOL",
    "SOL",
    "URL",
    "IPFS",
    "X",
    "GitHub",
    "Discord",
    "Telegram",
    "Avatar",
    "Bio",
    "Email",
    "ContentHash",
  ]);
  assert.equal(normalizeRecordType(0), 0);
  assert.equal(normalizeRecordType("twitter"), 4);
  assert.equal(normalizeRecordType("X"), 4);
  assert.equal(normalizeRecordType("pic"), 8);
  assert.equal(normalizeRecordType("11"), 11);
  assert.throws(() => normalizeRecordType(12));
  assert.throws(() => normalizeRecordType(-1));
  assert.throws(() => normalizeRecordType("unknown"));
});

test("PDA derivation and state decoders match Rust layouts byte-for-byte", () => {
  const aliceKp = kpFromSeedByte(1);
  const subOwnerKp = kpFromSeedByte(2);
  const targetKp = kpFromSeedByte(3);

  const rootPda = deriveNameRecordPda(PROGRAM_ID, "alice.pq");
  const subPda = deriveSubdomainPda(PROGRAM_ID, rootPda, "pay");
  const [expectedSub] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-sub"), rootPda.toBuffer(), Buffer.from("pay")],
    PROGRAM_ID,
  );
  assert.equal(subPda.toBase58(), expectedSub.toBase58());

  const subAcc = makeSubAccount(rootPda, "pay", subOwnerKp.address, targetKp.address);
  const decodedSub = decodeSubdomainRecord(subAcc.info.data);
  assert.equal(decodedSub.parentPda, rootPda.toBase58());
  assert.equal(decodedSub.owner, subOwnerKp.address.toBase58());
  assert.equal(decodedSub.target, targetKp.address.toBase58());
  assert.equal(decodedSub.sub, "pay");
  assert.equal(decodedSub.subLen, 3);

  for (let rt = 0; rt < 12; rt += 1) {
    const recPda = deriveProfileRecordPda(PROGRAM_ID, subPda, rt);
    const [expectedRec] = PublicKey.findProgramAddressSync(
      [Buffer.from("pq-rec"), subPda.toBuffer(), Buffer.from([rt])],
      PROGRAM_ID,
    );
    assert.equal(recPda.toBase58(), expectedRec.toBase58());
    const val = `val-${SNS_RECORD_TYPES[rt]}`;
    const recAcc = makeProfileRecordAccount(subPda, rt, val);
    const decodedRec = decodeProfileRecord(recAcc.info.data);
    assert.equal(decodedRec.domainPda, subPda.toBase58());
    assert.equal(decodedRec.recordType, rt);
    assert.equal(decodedRec.recordName, SNS_RECORD_TYPES[rt]);
    assert.equal(decodedRec.value, val);
  }
  assert.throws(() => decodeSubdomainRecord(Buffer.alloc(10)));
  assert.throws(() => decodeProfileRecord(Buffer.alloc(10)));
});

test("resolvePqProfile fetches root and subdomain + all 12 SNS records in ONE batched RPC call", async () => {
  const alice = kpFromSeedByte(10).address;
  const payOwner = kpFromSeedByte(11).address;
  const payTarget = kpFromSeedByte(12).address;

  const map = new Map();
  const root = makeRootAccount("alice", alice, alice);
  map.set(root.pda.toBase58(), root.info);

  const sampleValues = {
    0: alice.toBase58(),
    1: "So11111111111111111111111111111111111111112",
    2: "https://alice.pq",
    3: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    4: "@alice_pq",
    5: "alice-pq",
    6: "alice#0001",
    7: "@alice_tg",
    8: "https://alice.pq/avatar.png",
    9: "Post-quantum builder on PQSOL L1",
    10: "alice@pqsol.org",
    11: "ipns://k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8",
  };
  for (const [rt, val] of Object.entries(sampleValues)) {
    const rec = makeProfileRecordAccount(root.pda, Number(rt), val);
    map.set(rec.pda.toBase58(), rec.info);
  }

  const sub = makeSubAccount(root.pda, "pay", payOwner, payTarget);
  map.set(sub.pda.toBase58(), sub.info);
  const subUrl = makeProfileRecordAccount(sub.pda, 2, "https://pay.alice.pq");
  map.set(subUrl.pda.toBase58(), subUrl.info);
  const subPq = makeProfileRecordAccount(sub.pda, 0, payTarget.toBase58());
  map.set(subPq.pda.toBase58(), subPq.info);

  // Root profile: EXACTLY 1 batched RPC call with 13 pubkeys (domain + 12 records)
  const rpcRoot = makeMockRpc(map);
  const rootProfile = await resolvePqProfile(rpcRoot, PROGRAM_ID, "alice.pq");
  assert.equal(rpcRoot.stats.batchCalls, 1);
  assert.equal(rpcRoot.stats.totalKeys, 13);
  assert.equal(rootProfile.found, true);
  assert.equal(rootProfile.kind, "root");
  assert.equal(rootProfile.fqdn, "alice.pq");
  assert.equal(rootProfile.owner, alice.toBase58());
  assert.equal(rootProfile.target, alice.toBase58());
  assert.equal(rootProfile.recordEntries.length, 12);
  assert.equal(rootProfile.records.X, "@alice_pq");
  assert.equal(rootProfile.records.ContentHash, sampleValues[11]);

  // Subdomain profile: EXACTLY 1 batched RPC call with 14 pubkeys (sub + 12 records + parent)
  const rpcSub = makeMockRpc(map);
  const subProfile = await resolvePqProfile(rpcSub, PROGRAM_ID, "PAY.ALICE.PQ");
  assert.equal(rpcSub.stats.batchCalls, 1);
  assert.equal(rpcSub.stats.totalKeys, 14);
  assert.equal(subProfile.found, true);
  assert.equal(subProfile.kind, "sub");
  assert.equal(subProfile.fqdn, "pay.alice.pq");
  assert.equal(subProfile.owner, payOwner.toBase58());
  assert.equal(subProfile.parentOwner, alice.toBase58());
  assert.equal(subProfile.target, payTarget.toBase58());
  assert.equal(subProfile.recordEntries.length, 2);
  assert.equal(subProfile.records.URL, "https://pay.alice.pq");
  assert.equal(subProfile.records.PQSOL, payTarget.toBase58());

  // Missing domain
  const rpcMiss = makeMockRpc(map);
  const missing = await resolvePqProfile(rpcMiss, PROGRAM_ID, "nobody.pq");
  assert.equal(missing.found, false);
  assert.equal(rpcMiss.stats.batchCalls, 1);
});

test("reverseResolveBatch verifies forward pointers and drops stale reverse records", async () => {
  const alice = kpFromSeedByte(20).address;
  const bob = kpFromSeedByte(21).address;
  const stale = kpFromSeedByte(22).address;
  const other = kpFromSeedByte(23).address;
  const map = new Map();

  // Valid alice -> alice.pq
  const aliceName = makeRootAccount("alice", alice, alice);
  const aliceRev = makeReverseAccount(alice, "alice");
  map.set(aliceName.pda.toBase58(), aliceName.info);
  map.set(aliceRev.pda.toBase58(), aliceRev.info);

  // Stale reverse: bob's reverse says "bob", but forward bob.pq moved target to other
  const bobName = makeRootAccount("bob", other, other);
  const bobRev = makeReverseAccount(bob, "bob");
  map.set(bobName.pda.toBase58(), bobName.info);
  map.set(bobRev.pda.toBase58(), bobRev.info);

  // Orphan reverse: stale points to non-existent domain
  const staleRev = makeReverseAccount(stale, "gone");
  map.set(staleRev.pda.toBase58(), staleRev.info);

  const rpc = makeMockRpc(map);
  const res = await reverseResolveBatch(rpc, PROGRAM_ID, [
    alice.toBase58(),
    bob.toBase58(),
    stale.toBase58(),
    alice.toBase58(), // duplicate
  ]);
  assert.deepEqual(res, { [alice.toBase58()]: "alice.pq" });
  assert.equal(rpc.stats.batchCalls, 2);
});

test("instruction builders/decoders roundtrip Tags 6..10 and V2 1-signer ML-DSA-44 wire sizes <= 4,928 B", () => {
  const aliceKp = kpFromSeedByte(30);
  const subOwnerKp = kpFromSeedByte(31);
  const targetKp = kpFromSeedByte(32);
  const recentBlockhash = Buffer.alloc(32, 0xaa);
  const MAX_V2_SINGLE_SIGNER_BYTES = 4928;

  const createIx = buildCreateSubdomainIx({
    programId: PROGRAM_ID,
    parentOwner: aliceKp.address,
    parent: "alice",
    sub: "pay",
    owner: subOwnerKp.address,
    target: targetKp.address,
  });
  assert.deepEqual(decodeCreateSubdomainIx(createIx.data), {
    tag: TAG_CREATE_SUBDOMAIN,
    parent: "alice",
    sub: "pay",
    owner: subOwnerKp.address.toBase58(),
    target: targetKp.address.toBase58(),
  });
  assert.equal(createIx.keys[3].pubkey.equals(SystemProgram.programId), true);

  const updateIx = buildUpdateSubdomainIx({
    programId: PROGRAM_ID,
    signer: aliceKp.address,
    parent: "alice",
    sub: "pay",
    newTarget: aliceKp.address,
  });
  assert.deepEqual(decodeUpdateSubdomainIx(updateIx.data), {
    tag: TAG_UPDATE_SUBDOMAIN,
    parent: "alice",
    sub: "pay",
    newOwner: PublicKey.default.toBase58(),
    newTarget: aliceKp.address.toBase58(),
  });

  // Worst-case 160-byte UTF-8 record payload
  const maxValue = "a".repeat(MAX_RECORD_VALUE_LEN);
  const setRecIx = buildSetRecordIx({
    programId: PROGRAM_ID,
    owner: aliceKp.address,
    domain: "alice.pq",
    recordType: "Bio",
    value: maxValue,
  });
  assert.deepEqual(decodeSetRecordIx(setRecIx.data), {
    tag: TAG_SET_RECORD,
    domainKind: DOMAIN_KIND_ROOT,
    recordType: 9,
    recordName: "Bio",
    value: maxValue,
  });

  const setSubRecIx = buildSetRecordIx({
    programId: PROGRAM_ID,
    owner: subOwnerKp.address,
    domain: "pay.alice.pq",
    recordType: "URL",
    value: "https://pay.alice.pq",
  });
  assert.equal(decodeSetRecordIx(setSubRecIx.data).domainKind, DOMAIN_KIND_SUB);

  // Max-length parent (32) + sub (32) CreateSubdomain worst case
  const maxCreateIx = buildCreateSubdomainIx({
    programId: PROGRAM_ID,
    parentOwner: aliceKp.address,
    parent: "a".repeat(MAX_NAME_LEN),
    sub: "b".repeat(MAX_NAME_LEN),
    owner: subOwnerKp.address,
    target: targetKp.address,
  });

  const delIx = buildDeleteRecordIx({
    programId: PROGRAM_ID,
    owner: aliceKp.address,
    domain: "alice.pq",
    recordType: "Bio",
  });
  assert.deepEqual(decodeDeleteRecordIx(delIx.data), {
    tag: TAG_DELETE_RECORD,
    recordType: 9,
    recordName: "Bio",
  });

  const clearRevIx = buildClearReverseIx({
    programId: PROGRAM_ID,
    owner: aliceKp.address,
  });
  assert.deepEqual(decodeClearReverseIx(clearRevIx.data), { tag: TAG_CLEAR_REVERSE });

  const cases = [
    ["CreateSubdomain (max 32+32)", maxCreateIx, aliceKp],
    ["UpdateSubdomain", updateIx, aliceKp],
    ["SetRecord (max 160B)", setRecIx, aliceKp],
    ["DeleteRecord", delIx, aliceKp],
    ["ClearReverse", clearRevIx, aliceKp],
  ];
  const measured = {};
  for (const [label, ix, signer] of cases) {
    const tx = buildSignedV2Transaction({
      feePayer: signer.address,
      recentBlockhash,
      instructions: [ix],
      signers: [signer],
    });
    const wireLen = tx.wireBytes.length;
    measured[label] = wireLen;
    assert.ok(
      wireLen <= MAX_V2_SINGLE_SIGNER_BYTES,
      `${label} wire size ${wireLen} exceeds ${MAX_V2_SINGLE_SIGNER_BYTES}`,
    );
  }
  console.log("V2 1-signer ML-DSA-44 wire sizes:", JSON.stringify(measured));
});

test("createSnsPqRouter serves spec, profile, reverse-batch, and build endpoints", async () => {
  const alice = kpFromSeedByte(40).address;
  const subOwner = kpFromSeedByte(41).address;
  const map = new Map();
  const root = makeRootAccount("alice", alice, alice);
  const rev = makeReverseAccount(alice, "alice");
  const xRec = makeProfileRecordAccount(root.pda, 4, "@alice_pq");
  map.set(root.pda.toBase58(), root.info);
  map.set(rev.pda.toBase58(), rev.info);
  map.set(xRec.pda.toBase58(), xRec.info);

  const app = express();
  app.use(createSnsPqRouter({ rpc: makeMockRpc(map), programId: PROGRAM_ID }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // /api/sns/spec
    const specRes = await fetch(`${base}/api/sns/spec`);
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.equal(spec.protocol, "PQ SNS");
    assert.equal(spec.recordTypes[4], "X");
    assert.equal(spec.offCurvePdaOwners, true);
    assert.equal(spec.discriminators.subdomainRecord.size, 180);
    assert.equal(spec.discriminators.profileRecord.size, 216);

    // /api/sns/profile/:domain
    const profRes = await fetch(`${base}/api/sns/profile/alice.pq`);
    assert.equal(profRes.status, 200);
    const prof = await profRes.json();
    assert.equal(prof.owner, alice.toBase58());
    assert.equal(prof.records.X, "@alice_pq");

    const missRes = await fetch(`${base}/api/sns/profile/missing.pq`);
    assert.equal(missRes.status, 404);

    // /api/sns/reverse-batch
    const revRes = await fetch(`${base}/api/sns/reverse-batch?addresses=${alice.toBase58()},${subOwner.toBase58()}`);
    assert.equal(revRes.status, 200);
    assert.deepEqual(await revRes.json(), { [alice.toBase58()]: "alice.pq" });

    // POST /api/sns/build/:action
    const buildRes = await fetch(`${base}/api/sns/build/create-subdomain`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        parentOwner: alice.toBase58(),
        parent: "alice",
        sub: "pay",
        owner: subOwner.toBase58(),
        target: subOwner.toBase58(),
      }),
    });
    assert.equal(buildRes.status, 200);
    const built = await buildRes.json();
    assert.equal(built.tag, TAG_CREATE_SUBDOMAIN);
    assert.equal(built.keys.length, 4);
    assert.equal(decodeCreateSubdomainIx(Buffer.from(built.dataBase64, "base64")).sub, "pay");

    const badAction = await fetch(`${base}/api/sns/build/nope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(badAction.status, 400);

    // POST /api/sns/build/set-record works for all 12 SNS-IP-1 types
    for (let rt = 0; rt < 12; rt += 1) {
      const r = await fetch(`${base}/api/sns/build/set-record`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: alice.toBase58(),
          domain: "alice.pq",
          recordType: SNS_RECORD_TYPES[rt],
          value: `test-${rt}`,
        }),
      });
      assert.equal(r.status, 200);
      const data = await r.json();
      assert.equal(data.tag, TAG_SET_RECORD);
      const dec = decodeSetRecordIx(Buffer.from(data.dataBase64, "base64"));
      assert.equal(dec.recordType, rt);
      assert.equal(dec.value, `test-${rt}`);
    }

    // reverse-batch enforces valid addresses and batch limit
    const badRev = await fetch(`${base}/api/sns/reverse-batch?addresses=not-a-pubkey`);
    assert.equal(badRev.status, 400);
    const tooMany = Array.from({ length: 101 }, () => alice.toBase58()).join(",");
    const overRev = await fetch(`${base}/api/sns/reverse-batch?addresses=${tooMany}`);
    assert.equal(overRev.status, 400);

    // parsePqDomain sanity
    assert.equal(parsePqDomain("pay.alice").fqdn, "pay.alice.pq");
    assert.equal(parsePqDomain("alice").kind, "root");
    assert.throws(() => parsePqDomain("a.b.c.pq"));
    assert.equal(deriveReverseRecordPda(PROGRAM_ID, alice).toBase58(), rev.pda.toBase58());
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
