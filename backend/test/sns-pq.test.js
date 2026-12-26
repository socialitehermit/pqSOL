import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  MAX_NAME_LEN,
  NAMES_CONFIG_DISCRIMINATOR,
  NAMES_CONFIG_SIZE,
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  deriveNameRecordPda,
  deriveNamesConfigPda,
  deriveReverseRecordPda,
} from "../src/names.js";
import {
  DOMAIN_KIND_ROOT,
  DOMAIN_KIND_SUB,
  LISTING_DISCRIMINATOR,
  LISTING_SIZE,
  MARKETPLACE_FEE_BPS,
  MAX_RECORD_VALUE_LEN,
  MIN_LISTING_PRICE_LAMPORTS,
  OFFER_DISCRIMINATOR,
  OFFER_SIZE,
  PROFILE_RECORD_DISCRIMINATOR,
  PROFILE_RECORD_SIZE,
  SNS_RECORD_TYPES,
  SUBDOMAIN_DISCRIMINATOR,
  SUBDOMAIN_SIZE,
  TAG_ACCEPT_OFFER,
  TAG_BURN_NAME,
  TAG_BUY_LISTED_NAME,
  TAG_CANCEL_LISTING,
  TAG_CANCEL_OFFER,
  TAG_CLEAR_REVERSE,
  TAG_CREATE_SUBDOMAIN,
  TAG_DELETE_RECORD,
  TAG_DELETE_SUBDOMAIN,
  TAG_LIST_NAME,
  TAG_MAKE_OFFER,
  TAG_SET_RECORD,
  TAG_TRANSFER_SUBDOMAIN,
  TAG_UPDATE_SUBDOMAIN,
  TAG_VERIFY_RECORD_ROA,
  buildAcceptOfferIx,
  buildBurnNameIx,
  buildBuyListedNameIx,
  buildCancelListingIx,
  buildCancelOfferIx,
  buildClearReverseIx,
  buildCreateSubdomainIx,
  buildDeleteRecordIx,
  buildDeleteSubdomainIx,
  buildListNameIx,
  buildMakeOfferIx,
  buildSetRecordIx,
  buildTransferSubdomainIx,
  buildUpdateSubdomainIx,
  buildVerifyRecordRoaIx,
  classifyMarketplaceCategory,
  createSnsPqRouter,
  decodeAcceptOfferIx,
  decodeBurnNameIx,
  decodeBuyListedNameIx,
  decodeCancelListingIx,
  decodeCancelOfferIx,
  decodeClearReverseIx,
  decodeCreateSubdomainIx,
  decodeDeleteRecordIx,
  decodeDeleteSubdomainIx,
  decodeListNameIx,
  decodeMakeOfferIx,
  decodeNameListing,
  decodeNameOffer,
  decodeProfileRecord,
  decodeSetRecordIx,
  decodeSubdomainRecord,
  decodeTransferSubdomainIx,
  decodeUpdateSubdomainIx,
  decodeVerifyRecordRoaIx,
  deriveNameListingPda,
  deriveNameOfferPda,
  deriveOfferEscrowPda,
  deriveProfileRecordPda,
  deriveSubdomainPda,
  matchesMarketplaceCategory,
  normalizeRecordType,
  parsePqDomain,
  resolvePqProfile,
  reverseResolveBatch,
  splitMarketplaceFee,
} from "../src/sns-pq.js";
import { base58Decode } from "../src/util.js";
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

function makeProfileRecordAccount(domainPda, recordType, value, { updatedAt = 1_750_000_300, roaVerified = false } = {}) {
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
  buf[211] = roaVerified ? 1 : 0;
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

/* ------------------------------------------------------------------ */
/* On-Chain `.pq` Domain Marketplace tests (Tags 11..=16)              */
/* ------------------------------------------------------------------ */

function makeConfigAccount(authority, burnSink, treasury, { burnShareBps = 8000, paused = 0 } = {}) {
  const [pda, bump] = PublicKey.findProgramAddressSync([Buffer.from("names-config")], PROGRAM_ID);
  const buf = Buffer.alloc(NAMES_CONFIG_SIZE);
  NAMES_CONFIG_DISCRIMINATOR.copy(buf, 0);
  authority.toBuffer().copy(buf, 8);
  burnSink.toBuffer().copy(buf, 40);
  treasury.toBuffer().copy(buf, 72);
  buf.writeBigUInt64LE(10_000_000n, 104);
  buf.writeBigUInt64LE(50_000_000n, 112);
  buf.writeUInt16LE(burnShareBps, 120);
  buf.writeBigUInt64LE(1n, 122);
  buf.writeBigUInt64LE(0n, 130);
  buf[138] = paused;
  buf[139] = bump;
  return { pda, info: { owner: PROGRAM_ID, lamports: 1_865_280, data: buf } };
}

function makeListingAccount(namePda, seller, priceLamports, { createdAt = 1_750_000_000, expiresAt = 0 } = {}) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-listing"), namePda.toBuffer()],
    PROGRAM_ID,
  );
  const buf = Buffer.alloc(LISTING_SIZE);
  LISTING_DISCRIMINATOR.copy(buf, 0);
  namePda.toBuffer().copy(buf, 8);
  seller.toBuffer().copy(buf, 40);
  buf.writeBigUInt64LE(BigInt(priceLamports), 72);
  buf.writeBigInt64LE(BigInt(createdAt), 80);
  buf.writeBigInt64LE(BigInt(expiresAt), 88);
  buf[96] = bump;
  return { pda, info: { owner: PROGRAM_ID, lamports: 1_614_720, data: buf } };
}

function makeOfferAccount(namePda, buyer, priceLamports, { createdAt = 1_750_000_000, expiresAt = 0 } = {}) {
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-offer"), namePda.toBuffer(), buyer.toBuffer()],
    PROGRAM_ID,
  );
  const [escrowPda, escrowBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-offer-escrow"), namePda.toBuffer(), buyer.toBuffer()],
    PROGRAM_ID,
  );
  const buf = Buffer.alloc(OFFER_SIZE);
  OFFER_DISCRIMINATOR.copy(buf, 0);
  namePda.toBuffer().copy(buf, 8);
  buyer.toBuffer().copy(buf, 40);
  buf.writeBigUInt64LE(BigInt(priceLamports), 72);
  buf.writeBigInt64LE(BigInt(createdAt), 80);
  buf.writeBigInt64LE(BigInt(expiresAt), 88);
  buf[96] = bump;
  buf[97] = escrowBump;
  return { pda, escrowPda, escrowBump, info: { owner: PROGRAM_ID, lamports: 1_614_720, data: buf } };
}

function makeMarketplaceMockRpc(accountMap) {
  return {
    async getMultipleAccountsInfo(keys) {
      return keys.map((k) => accountMap.get(k.toBase58()) ?? null);
    },
    async getProgramAccounts(programId, { filters = [] } = {}) {
      const results = [];
      for (const [pubkeyStr, info] of accountMap.entries()) {
        if (!info.owner.equals(programId)) continue;
        const data = Buffer.from(info.data);
        let ok = true;
        for (const f of filters) {
          if (f.dataSize !== undefined && data.length !== f.dataSize) {
            ok = false;
            break;
          }
          if (f.memcmp) {
            const needle = Buffer.from(base58Decode(f.memcmp.bytes));
            const slice = data.subarray(f.memcmp.offset, f.memcmp.offset + needle.length);
            if (!slice.equals(needle)) {
              ok = false;
              break;
            }
          }
        }
        if (ok) results.push({ pubkey: new PublicKey(pubkeyStr), account: info });
      }
      return results;
    },
  };
}

test("marketplace PDAs, decoders, and 2.5% fee split match Rust layouts byte-for-byte", () => {
  assert.equal(MARKETPLACE_FEE_BPS, 250);
  assert.equal(MIN_LISTING_PRICE_LAMPORTS, 1_000_000);
  assert.equal(LISTING_SIZE, 104);
  assert.equal(OFFER_SIZE, 104);

  const seller = kpFromSeedByte(50).address;
  const buyer = kpFromSeedByte(51).address;
  const namePda = deriveNameRecordPda(PROGRAM_ID, "alice.pq");

  const lst = makeListingAccount(namePda, seller, 2_500_000_000n, { createdAt: 100, expiresAt: 200 });
  assert.equal(deriveNameListingPda(PROGRAM_ID, namePda).toBase58(), lst.pda.toBase58());
  const decLst = decodeNameListing(lst.info.data);
  assert.equal(decLst.namePda, namePda.toBase58());
  assert.equal(decLst.seller, seller.toBase58());
  assert.equal(decLst.priceLamports, 2_500_000_000n);
  assert.equal(decLst.createdAt, 100);
  assert.equal(decLst.expiresAt, 200);

  const ofr = makeOfferAccount(namePda, buyer, 1_500_000_000n, { createdAt: 111, expiresAt: 222 });
  assert.equal(deriveNameOfferPda(PROGRAM_ID, namePda, buyer).toBase58(), ofr.pda.toBase58());
  assert.equal(deriveOfferEscrowPda(PROGRAM_ID, namePda, buyer).toBase58(), ofr.escrowPda.toBase58());
  const decOfr = decodeNameOffer(ofr.info.data);
  assert.equal(decOfr.namePda, namePda.toBase58());
  assert.equal(decOfr.buyer, buyer.toBase58());
  assert.equal(decOfr.priceLamports, 1_500_000_000n);
  assert.equal(decOfr.escrowBump, ofr.escrowBump);

  assert.throws(() => decodeNameListing(Buffer.alloc(10)));
  assert.throws(() => decodeNameOffer(Buffer.alloc(10)));

  const split = splitMarketplaceFee(1_000_000_000n, 8000);
  assert.deepEqual(split, {
    totalFee: 25_000_000n,
    burnFee: 20_000_000n,
    treasuryFee: 5_000_000n,
    sellerProceeds: 975_000_000n,
  });
});

test("marketplace instruction builders roundtrip Tags 11..16 and V2 1-signer ML-DSA-44 wire sizes <= 4,928 B", () => {
  const sellerKp = kpFromSeedByte(60);
  const buyerKp = kpFromSeedByte(61);
  const burnSink = kpFromSeedByte(62).address;
  const treasury = kpFromSeedByte(63).address;
  const recentBlockhash = Buffer.alloc(32, 0xbb);
  const MAX_V2_SINGLE_SIGNER_BYTES = 4928;
  const maxName = "m".repeat(MAX_NAME_LEN);
  const price = 2_000_000_000n;
  const futureExpiry = Math.floor(Date.now() / 1000) + 86_400;

  const listIx = buildListNameIx({
    programId: PROGRAM_ID,
    seller: sellerKp.address,
    name: maxName,
    priceLamports: price,
    expiresAt: futureExpiry,
  });
  assert.deepEqual(decodeListNameIx(listIx.data), {
    tag: TAG_LIST_NAME,
    name: maxName,
    priceLamports: price,
    expiresAt: futureExpiry,
  });

  const cancelLstIx = buildCancelListingIx({
    programId: PROGRAM_ID,
    signer: sellerKp.address,
    name: maxName,
  });
  assert.deepEqual(decodeCancelListingIx(cancelLstIx.data), {
    tag: TAG_CANCEL_LISTING,
    name: maxName,
  });

  const buyIx = buildBuyListedNameIx({
    programId: PROGRAM_ID,
    buyer: buyerKp.address,
    seller: sellerKp.address,
    burnSink,
    treasury,
    name: maxName,
    maxPriceLamports: price,
  });
  assert.deepEqual(decodeBuyListedNameIx(buyIx.data), {
    tag: TAG_BUY_LISTED_NAME,
    name: maxName,
    maxPriceLamports: price,
  });

  const makeOfferIx = buildMakeOfferIx({
    programId: PROGRAM_ID,
    buyer: buyerKp.address,
    name: maxName,
    priceLamports: price,
    expiresAt: futureExpiry,
  });
  assert.deepEqual(decodeMakeOfferIx(makeOfferIx.data), {
    tag: TAG_MAKE_OFFER,
    name: maxName,
    priceLamports: price,
    expiresAt: futureExpiry,
  });

  const cancelOfferIx = buildCancelOfferIx({
    programId: PROGRAM_ID,
    buyer: buyerKp.address,
    name: maxName,
  });
  assert.deepEqual(decodeCancelOfferIx(cancelOfferIx.data), {
    tag: TAG_CANCEL_OFFER,
    name: maxName,
  });

  const acceptOfferIx = buildAcceptOfferIx({
    programId: PROGRAM_ID,
    seller: sellerKp.address,
    buyer: buyerKp.address,
    burnSink,
    treasury,
    name: maxName,
    minPriceLamports: price,
  });
  assert.deepEqual(decodeAcceptOfferIx(acceptOfferIx.data), {
    tag: TAG_ACCEPT_OFFER,
    name: maxName,
    minPriceLamports: price,
  });

  // Validation guards
  assert.throws(() => buildListNameIx({ programId: PROGRAM_ID, seller: sellerKp.address, name: "alice", priceLamports: 999_999 }));
  assert.throws(() => buildListNameIx({ programId: PROGRAM_ID, seller: sellerKp.address, name: "pay.alice.pq", priceLamports: price }));
  assert.throws(() => buildBuyListedNameIx({ programId: PROGRAM_ID, buyer: sellerKp.address, seller: sellerKp.address, burnSink, treasury, name: "alice", maxPriceLamports: price }));
  assert.throws(() => buildAcceptOfferIx({ programId: PROGRAM_ID, seller: sellerKp.address, buyer: sellerKp.address, burnSink, treasury, name: "alice", minPriceLamports: price }));

  const cases = [
    ["ListName (32B)", listIx, sellerKp],
    ["CancelListing (32B)", cancelLstIx, sellerKp],
    ["BuyListedName (32B)", buyIx, buyerKp],
    ["MakeOffer (32B)", makeOfferIx, buyerKp],
    ["CancelOffer (32B)", cancelOfferIx, buyerKp],
    ["AcceptOffer (32B)", acceptOfferIx, sellerKp],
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
  console.log("Marketplace V2 1-signer ML-DSA-44 wire sizes:", JSON.stringify(measured));
});

test("marketplace Express routes list active listings/offers and build Tags 11..16", async () => {
  const authority = kpFromSeedByte(70).address;
  const burnSink = kpFromSeedByte(71).address;
  const treasury = kpFromSeedByte(72).address;
  const alice = kpFromSeedByte(73).address;
  const bob = kpFromSeedByte(74).address;
  const carol = kpFromSeedByte(75).address;
  const nowSec = Math.floor(Date.now() / 1000);

  const map = new Map();
  const cfg = makeConfigAccount(authority, burnSink, treasury);
  map.set(cfg.pda.toBase58(), cfg.info);

  // Active listing: alice.pq by alice (with reverse handle)
  const aliceName = makeRootAccount("alice", alice, alice);
  const aliceRev = makeReverseAccount(alice, "alice");
  const aliceLst = makeListingAccount(aliceName.pda, alice, 3_000_000_000n, { createdAt: nowSec - 10, expiresAt: nowSec + 3600 });
  map.set(aliceName.pda.toBase58(), aliceName.info);
  map.set(aliceRev.pda.toBase58(), aliceRev.info);
  map.set(aliceLst.pda.toBase58(), aliceLst.info);

  // Active listing: bob.pq by bob (cheaper, no reverse handle)
  const bobName = makeRootAccount("bob", bob, bob);
  const bobLst = makeListingAccount(bobName.pda, bob, 1_500_000_000n, { createdAt: nowSec - 5, expiresAt: 0 });
  map.set(bobName.pda.toBase58(), bobName.info);
  map.set(bobLst.pda.toBase58(), bobLst.info);

  // Expired listing: old.pq (must be filtered out by default)
  const oldName = makeRootAccount("old", alice, alice);
  const oldLst = makeListingAccount(oldName.pda, alice, 1_000_000_000n, { createdAt: nowSec - 100, expiresAt: nowSec - 1 });
  map.set(oldName.pda.toBase58(), oldName.info);
  map.set(oldLst.pda.toBase58(), oldLst.info);

  // Stale listing: moved.pq owned by carol, listing seller is still alice (must be filtered out)
  const movedName = makeRootAccount("moved", carol, carol);
  const movedLst = makeListingAccount(movedName.pda, alice, 2_000_000_000n, { createdAt: nowSec - 1, expiresAt: 0 });
  map.set(movedName.pda.toBase58(), movedName.info);
  map.set(movedLst.pda.toBase58(), movedLst.info);

  // Offers on alice.pq: funded offer from carol + expired offer from bob
  const carolOffer = makeOfferAccount(aliceName.pda, carol, 2_200_000_000n, { createdAt: nowSec - 20, expiresAt: nowSec + 7200 });
  const carolRev = makeReverseAccount(carol, "carol");
  const carolName = makeRootAccount("carol", carol, carol);
  map.set(carolName.pda.toBase58(), carolName.info);
  map.set(carolRev.pda.toBase58(), carolRev.info);
  map.set(carolOffer.pda.toBase58(), carolOffer.info);
  map.set(carolOffer.escrowPda.toBase58(), { owner: SystemProgram.programId, lamports: 2_200_000_000, data: Buffer.alloc(0) });

  const bobExpOffer = makeOfferAccount(aliceName.pda, bob, 9_000_000_000n, { createdAt: nowSec - 30, expiresAt: nowSec - 5 });
  map.set(bobExpOffer.pda.toBase58(), bobExpOffer.info);
  map.set(bobExpOffer.escrowPda.toBase58(), { owner: SystemProgram.programId, lamports: 9_000_000_000, data: Buffer.alloc(0) });

  const app = express();
  app.use(createSnsPqRouter({ rpc: makeMarketplaceMockRpc(map), programId: PROGRAM_ID }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Spec exposes marketplace metadata
    const spec = await (await fetch(`${base}/api/sns/spec`)).json();
    assert.equal(spec.marketplaceFeeBps, 250);
    assert.equal(spec.tags[11], "ListName");
    assert.equal(spec.tags[16], "AcceptOffer");
    assert.equal(spec.discriminators.nameListing.disc, "PQLST001");
    assert.equal(spec.discriminators.nameOffer.disc, "PQOFR001");

    // GET /api/sns/marketplace/listings (active only, annotated, default recent sort)
    const lstRes = await fetch(`${base}/api/sns/marketplace/listings`);
    assert.equal(lstRes.status, 200);
    const lstBody = await lstRes.json();
    assert.equal(lstBody.feeBps, 250);
    assert.equal(lstBody.count, 2);
    assert.deepEqual(lstBody.listings.map((l) => l.fqdn), ["bob.pq", "alice.pq"]);
    assert.equal(lstBody.listings[0].sellerHandle, null);
    assert.equal(lstBody.listings[1].sellerHandle, "alice.pq");
    assert.equal(lstBody.listings[1].priceLamports, "3000000000");

    // sort=price_asc
    const ascBody = await (await fetch(`${base}/api/sns/marketplace/listings?sort=price_asc`)).json();
    assert.deepEqual(ascBody.listings.map((l) => l.fqdn), ["bob.pq", "alice.pq"]);
    const descBody = await (await fetch(`${base}/api/sns/marketplace/listings?sort=price_desc`)).json();
    assert.deepEqual(descBody.listings.map((l) => l.fqdn), ["alice.pq", "bob.pq"]);

    // GET /api/sns/marketplace/offers/:domain
    const ofrRes = await fetch(`${base}/api/sns/marketplace/offers/alice.pq`);
    assert.equal(ofrRes.status, 200);
    const ofrBody = await ofrRes.json();
    assert.equal(ofrBody.owner, alice.toBase58());
    assert.equal(ofrBody.count, 1);
    assert.equal(ofrBody.offers[0].buyer, carol.toBase58());
    assert.equal(ofrBody.offers[0].buyerHandle, "carol.pq");
    assert.equal(ofrBody.offers[0].funded, true);
    assert.equal(ofrBody.offers[0].escrowLamports, "2200000000");

    // POST /api/sns/marketplace/build/:action for all 6 actions
    const actions = [
      ["list", TAG_LIST_NAME, { seller: alice.toBase58(), name: "alice", priceLamports: "3000000000", expiresAt: 0 }, 4],
      ["cancel-listing", TAG_CANCEL_LISTING, { signer: alice.toBase58(), name: "alice" }, 3],
      // buy resolves burnSink + treasury automatically from on-chain NamesConfig!
      ["buy", TAG_BUY_LISTED_NAME, { buyer: carol.toBase58(), seller: alice.toBase58(), name: "alice", maxPriceLamports: "3000000000" }, 8],
      ["make-offer", TAG_MAKE_OFFER, { buyer: carol.toBase58(), name: "alice", priceLamports: "2200000000", expiresAt: 0 }, 5],
      ["cancel-offer", TAG_CANCEL_OFFER, { buyer: carol.toBase58(), name: "alice" }, 5],
      // accept-offer resolves burnSink + treasury automatically from on-chain NamesConfig!
      ["accept-offer", TAG_ACCEPT_OFFER, { seller: alice.toBase58(), buyer: carol.toBase58(), name: "alice", minPriceLamports: "2200000000" }, 9],
    ];
    for (const [action, expectedTag, payload, keyCount] of actions) {
      const r = await fetch(`${base}/api/sns/marketplace/build/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 200, `${action} failed`);
      const body = await r.json();
      assert.equal(body.tag, expectedTag);
      assert.equal(body.keys.length, keyCount);
      if (action === "buy") {
        assert.equal(body.keys[2].pubkey, deriveNamesConfigPda(PROGRAM_ID).toBase58());
        assert.equal(body.keys[5].pubkey, burnSink.toBase58());
        assert.equal(body.keys[6].pubkey, treasury.toBase58());
      }
      if (action === "accept-offer") {
        assert.equal(body.keys[2].pubkey, deriveNamesConfigPda(PROGRAM_ID).toBase58());
        assert.equal(body.keys[6].pubkey, burnSink.toBase58());
        assert.equal(body.keys[7].pubkey, treasury.toBase58());
      }
    }

    const badAction = await fetch(`${base}/api/sns/marketplace/build/invalid`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(badAction.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Item 4: Tags 17..20 roundtrip, V2 1-signer wire sizes <= 4,928 B, RoA profile exposure & category filters", async () => {
  const ownerKp = kpFromSeedByte(80);
  const subOwnerKp = kpFromSeedByte(81);
  const targetKp = kpFromSeedByte(82);
  const recentBlockhash = Buffer.alloc(32, 0xcc);
  const MAX_V2_SINGLE_SIGNER_BYTES = 4928;
  const maxName = "q".repeat(MAX_NAME_LEN);
  const maxSub = "s".repeat(MAX_NAME_LEN);

  // Builders & decoders
  const burnIx = buildBurnNameIx({
    programId: PROGRAM_ID,
    owner: ownerKp.address,
    name: maxName,
  });
  assert.deepEqual(decodeBurnNameIx(burnIx.data), {
    tag: TAG_BURN_NAME,
    name: maxName,
  });
  assert.equal(burnIx.keys.length, 4);
  assert.equal(burnIx.keys[3].isWritable, false);

  const xferSubIx = buildTransferSubdomainIx({
    programId: PROGRAM_ID,
    signer: subOwnerKp.address,
    parent: maxName,
    sub: maxSub,
    newOwner: targetKp.address,
  });
  assert.deepEqual(decodeTransferSubdomainIx(xferSubIx.data), {
    tag: TAG_TRANSFER_SUBDOMAIN,
    parent: maxName,
    sub: maxSub,
    newOwner: targetKp.address.toBase58(),
  });
  assert.equal(xferSubIx.keys.length, 3);

  const delSubIx = buildDeleteSubdomainIx({
    programId: PROGRAM_ID,
    signer: ownerKp.address,
    parent: maxName,
    sub: maxSub,
  });
  assert.deepEqual(decodeDeleteSubdomainIx(delSubIx.data), {
    tag: TAG_DELETE_SUBDOMAIN,
    parent: maxName,
    sub: maxSub,
  });
  assert.equal(delSubIx.keys.length, 3);

  const roaIx = buildVerifyRecordRoaIx({
    programId: PROGRAM_ID,
    targetSigner: targetKp.address,
    domain: `${maxSub}.${maxName}.pq`,
    recordType: "PQSOL",
  });
  assert.deepEqual(decodeVerifyRecordRoaIx(roaIx.data), {
    tag: TAG_VERIFY_RECORD_ROA,
    recordType: 0,
    recordName: "PQSOL",
  });
  assert.equal(roaIx.keys.length, 3);

  // Validation guards
  assert.throws(() => buildTransferSubdomainIx({ programId: PROGRAM_ID, signer: ownerKp.address, parent: "alice", sub: "pay", newOwner: PublicKey.default }));
  assert.throws(() => buildVerifyRecordRoaIx({ programId: PROGRAM_ID, targetSigner: targetKp.address, domain: "alice.pq", recordType: "URL" }));
  assert.throws(() => buildBurnNameIx({ programId: PROGRAM_ID, owner: ownerKp.address, name: "pay.alice.pq" }));

  // Measure V2 1-signer ML-DSA-44 wire sizes
  const cases = [
    ["BurnName (32B)", burnIx, ownerKp],
    ["TransferSubdomain (32+32)", xferSubIx, subOwnerKp],
    ["DeleteSubdomain (32+32)", delSubIx, ownerKp],
    ["VerifyRecordRoa", roaIx, targetKp],
  ];
  const measured = {};
  for (const [label, ix, signer] of cases) {
    const tx = buildSignedV2Transaction({
      feePayer: signer.address,
      recentBlockhash,
      instructions: [ix],
      signers: [signer],
    });
    measured[label] = tx.wireBytes.length;
    assert.ok(
      tx.wireBytes.length <= MAX_V2_SINGLE_SIGNER_BYTES,
      `${label} wire size ${tx.wireBytes.length} exceeds ${MAX_V2_SINGLE_SIGNER_BYTES}`,
    );
  }
  console.log("Item 4 V2 1-signer ML-DSA-44 wire sizes:", JSON.stringify(measured));

  // Category classification helpers
  assert.equal(classifyMarketplaceCategory("pq"), "short");
  assert.equal(classifyMarketplaceCategory("1234"), "short");
  assert.equal(classifyMarketplaceCategory("123456"), "digits");
  assert.equal(classifyMarketplaceCategory("satoshi"), "letters");
  assert.equal(classifyMarketplaceCategory("web3-pq"), "mixed");
  assert.equal(matchesMarketplaceCategory("123", "short"), true);
  assert.equal(matchesMarketplaceCategory("123", "digits"), true);
  assert.equal(matchesMarketplaceCategory("123", "letters"), false);
  assert.throws(() => matchesMarketplaceCategory("alice", "bogus"));

  // Express routes: RoA profile + build/burn-name, transfer-subdomain, delete-subdomain, verify-record-roa + category filters
  const nowSec = Math.floor(Date.now() / 1000);
  const map = new Map();
  const aliceName = makeRootAccount("alice", ownerKp.address, targetKp.address);
  const pqRecVerified = makeProfileRecordAccount(aliceName.pda, 0, targetKp.address.toBase58(), { roaVerified: true });
  const urlRecUnverified = makeProfileRecordAccount(aliceName.pda, 2, "https://alice.pq", { roaVerified: false });
  assert.equal(decodeProfileRecord(pqRecVerified.info.data).roaVerified, true);
  assert.equal(decodeProfileRecord(urlRecUnverified.info.data).roaVerified, false);
  map.set(aliceName.pda.toBase58(), aliceName.info);
  map.set(pqRecVerified.pda.toBase58(), pqRecVerified.info);
  map.set(urlRecUnverified.pda.toBase58(), urlRecUnverified.info);

  const listingsToSeed = [
    ["pq", 10],
    ["12345", 20],
    ["satoshi", 30],
    ["web3-pq", 40],
  ];
  for (const [name, age] of listingsToSeed) {
    const rec = makeRootAccount(name, ownerKp.address, ownerKp.address);
    const lst = makeListingAccount(rec.pda, ownerKp.address, 2_000_000_000n, { createdAt: nowSec - age, expiresAt: 0 });
    map.set(rec.pda.toBase58(), rec.info);
    map.set(lst.pda.toBase58(), lst.info);
  }

  const app = express();
  app.use(createSnsPqRouter({ rpc: makeMarketplaceMockRpc(map), programId: PROGRAM_ID }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const spec = await (await fetch(`${base}/api/sns/spec`)).json();
    assert.equal(spec.tags[17], "BurnName");
    assert.equal(spec.tags[20], "VerifyRecordRoa");
    assert.deepEqual(spec.marketplaceCategories, ["all", "short", "digits", "letters"]);

    // GET /api/sns/profile/:domain exposes roaVerified per record and verifiedRecords map
    const prof = await (await fetch(`${base}/api/sns/profile/alice.pq`)).json();
    assert.deepEqual(prof.verifiedRecords, { PQSOL: true });
    const pqEntry = prof.recordEntries.find((e) => e.name === "PQSOL");
    const urlEntry = prof.recordEntries.find((e) => e.name === "URL");
    assert.equal(pqEntry.roaVerified, true);
    assert.equal(urlEntry.roaVerified, false);

    // Marketplace ?category=all|short|digits|letters
    const allRes = await (await fetch(`${base}/api/sns/marketplace/listings?category=all`)).json();
    assert.equal(allRes.count, 4);
    assert.equal(allRes.listings.find((l) => l.name === "pq").category, "short");
    assert.equal(allRes.listings.find((l) => l.name === "12345").category, "digits");
    assert.equal(allRes.listings.find((l) => l.name === "satoshi").category, "letters");
    assert.equal(allRes.listings.find((l) => l.name === "web3-pq").category, "mixed");

    const shortRes = await (await fetch(`${base}/api/sns/marketplace/listings?category=short`)).json();
    assert.deepEqual(shortRes.listings.map((l) => l.name), ["pq"]);
    const digitsRes = await (await fetch(`${base}/api/sns/marketplace/listings?category=digits`)).json();
    assert.deepEqual(digitsRes.listings.map((l) => l.name), ["12345"]);
    const lettersRes = await (await fetch(`${base}/api/sns/marketplace/listings?category=letters`)).json();
    assert.deepEqual(lettersRes.listings.map((l) => l.name), ["pq", "satoshi"]);
    const badCat = await fetch(`${base}/api/sns/marketplace/listings?category=invalid`);
    assert.equal(badCat.status, 400);

    // POST /api/sns/build/{burn-name,transfer-subdomain,delete-subdomain,verify-record-roa}
    const buildActions = [
      ["burn-name", TAG_BURN_NAME, { owner: ownerKp.address.toBase58(), name: "alice" }, 4],
      ["transfer-subdomain", TAG_TRANSFER_SUBDOMAIN, { signer: subOwnerKp.address.toBase58(), domain: "pay.alice.pq", newOwner: targetKp.address.toBase58() }, 3],
      ["delete-subdomain", TAG_DELETE_SUBDOMAIN, { signer: ownerKp.address.toBase58(), domain: "pay.alice.pq" }, 3],
      ["verify-record-roa", TAG_VERIFY_RECORD_ROA, { targetSigner: targetKp.address.toBase58(), domain: "alice.pq", recordType: "PQSOL" }, 3],
    ];
    for (const [action, expectedTag, payload, keyCount] of buildActions) {
      const r = await fetch(`${base}/api/sns/build/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 200, `${action} failed`);
      const body = await r.json();
      assert.equal(body.tag, expectedTag);
      assert.equal(body.keys.length, keyCount);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
