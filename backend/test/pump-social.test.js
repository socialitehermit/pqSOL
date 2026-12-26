import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import WebSocket from "ws";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  BLOCK0_TAX_DISCRIMINATOR,
  BLOCK0_TAX_SIZE,
  FEE_SHARE_DISCRIMINATOR,
  FEE_SHARE_SIZE,
  GRADUATION_THRESHOLD_LAMPORTS,
  KOTH_THRESHOLD_LAMPORTS,
  PQ_SOCIAL_TAGS,
  SYSTEM_RENT_MIN_LAMPORTS,
  USER_VOLUME_DISCRIMINATOR,
  USER_VOLUME_SIZE,
  WHALE_ALERT_THRESHOLD_LAMPORTS,
  buildAccrueOrClaimCashbackIx,
  buildClaimVolumeIncentivesIx,
  buildConfigureBlock0TaxIx,
  buildDistributeHolderRewardsIx,
  buildDistributeSharedCreatorFeesIx,
  buildEnableHolderRewardsIx,
  buildInitOrSyncVolumeIx,
  buildSetCreatorFeeSharingIx,
  buildTransferFeeAuthorityIx,
  computeProRataHolderShares,
  createPumpCalloutsHub,
  createPumpSocialRouter,
  decodeAccrueOrClaimCashbackData,
  decodeBlock0TaxConfig,
  decodeClaimVolumeIncentivesData,
  decodeConfigureBlock0TaxData,
  decodeDistributeHolderRewardsData,
  decodeDistributeSharedCreatorFeesData,
  decodeEnableHolderRewardsData,
  decodeFeeSharingConfig,
  decodeInitOrSyncVolumeData,
  decodeSetCreatorFeeSharingData,
  decodeTransferFeeAuthorityData,
  decodeUserVolumeAccumulator,
  deriveBlock0TaxPda,
  deriveCashbackPda,
  deriveFeeSharingPda,
  deriveHolderRewardsVaultPda,
  deriveIncentiveVaultPda,
  derivePoolCreatorVaultPda,
  deriveUserVolumePda,
  encodeAccrueOrClaimCashbackData,
  encodeBlock0TaxConfig,
  encodeClaimVolumeIncentivesData,
  encodeConfigureBlock0TaxData,
  encodeDistributeHolderRewardsData,
  encodeDistributeSharedCreatorFeesData,
  encodeEnableHolderRewardsData,
  encodeFeeSharingConfig,
  encodeInitOrSyncVolumeData,
  encodeSetCreatorFeeSharingData,
  encodeTransferFeeAuthorityData,
  encodeUserVolumeAccumulator,
  ensurePumpSocialSchema,
  estimateSocialIxWireBytes,
  formatCommentMessage,
  formatLikeMessage,
  splitFeeShares,
} from "../src/pump-social.js";
import {
  deriveMlDsa44Keypair,
  encodeMlDsa44TypedSignature,
  signMlDsa44,
} from "../src/pq.js";
import {
  PQ_MAX_V2_WIRE_BYTES,
  deriveCreatorVaultPda,
  derivePqCreatorTokPda,
} from "../src/pump-pq.js";
import {
  deriveMarketConfigPda,
  derivePoolPda,
  encodeMarketConfig,
  encodePool,
} from "../src/programs.js";
import {
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  deriveNameRecordPda,
  deriveReverseRecordPda,
} from "../src/names.js";

function encodeNameRecord({ name, owner, target, registeredAt = 0n, updatedAt = 0n, bump = 255 }) {
  const buf = Buffer.alloc(NAME_RECORD_SIZE);
  NAME_RECORD_DISCRIMINATOR.copy(buf, 0);
  new PublicKey(owner).toBuffer().copy(buf, 8);
  new PublicKey(target).toBuffer().copy(buf, 40);
  buf.writeBigInt64LE(BigInt(registeredAt), 72);
  buf.writeBigInt64LE(BigInt(updatedAt), 80);
  const nameBuf = Buffer.from(name, "ascii");
  buf[88] = nameBuf.length;
  nameBuf.copy(buf, 89);
  buf[121] = bump;
  return buf;
}

function encodeReverseRecord({ name, target, bump = 255 }) {
  const buf = Buffer.alloc(REVERSE_RECORD_SIZE);
  REVERSE_RECORD_DISCRIMINATOR.copy(buf, 0);
  new PublicKey(target).toBuffer().copy(buf, 8);
  const nameBuf = Buffer.from(name, "ascii");
  buf[40] = nameBuf.length;
  nameBuf.copy(buf, 41);
  buf[73] = bump;
  return buf;
}
import crypto from "node:crypto";

const AMM_PROGRAM = Keypair.generate().publicKey;
const NAMES_PROGRAM = Keypair.generate().publicKey;

function seedMlDsa(byte) {
  return deriveMlDsa44Keypair(new Uint8Array(32).fill(byte));
}

function makeEd25519Signer() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  return {
    address: new PublicKey(rawPub),
    sign(msgBytes) {
      return crypto.sign(null, msgBytes, privateKey);
    },
  };
}

function encodeTokenAccountOwner(mintPk, ownerPk, amount = 0n) {
  const buf = Buffer.alloc(165);
  mintPk.toBuffer().copy(buf, 0);
  ownerPk.toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(amount, 64);
  buf[108] = 1; // initialized
  return buf;
}

function makeMockNamesAndRpc({
  accounts = new Map(),
  pools = [],
  largestByMint = new Map(),
} = {}) {
  const store = new Map(accounts);
  const registerHandle = (name, address) => {
    const ownerPk = new PublicKey(address);
    const namePda = deriveNameRecordPda(NAMES_PROGRAM, name);
    const revPda = deriveReverseRecordPda(NAMES_PROGRAM, ownerPk);
    store.set(namePda.toBase58(), {
      owner: NAMES_PROGRAM,
      lamports: 2_000_000,
      data: encodeNameRecord({
        name,
        owner: ownerPk,
        target: ownerPk,
        registeredAt: 1700000000n,
        updatedAt: 1700000000n,
        bump: 255,
      }),
    });
    store.set(revPda.toBase58(), {
      owner: NAMES_PROGRAM,
      lamports: 2_000_000,
      data: encodeReverseRecord({
        name,
        target: ownerPk,
        bump: 255,
      }),
    });
  };

  const rpc = {
    async getAccountInfo(pk) {
      return store.get(pk.toBase58()) || null;
    },
    async getMultipleAccountsInfo(pks) {
      return pks.map((pk) => store.get(pk.toBase58()) || null);
    },
    async getProgramAccounts(pid) {
      if (pid.toBase58() === AMM_PROGRAM.toBase58()) {
        return pools;
      }
      return [];
    },
    async getTokenLargestAccounts(mintPk) {
      return { value: largestByMint.get(mintPk.toBase58()) || [] };
    },
  };

  return { rpc, store, registerHandle };
}

async function startTestServer(router, attachWs = null) {
  const app = express();
  app.use(router);
  const server = http.createServer(app);
  const wsHandle = attachWs ? attachWs(server) : null;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = async () => {
    wsHandle?.closeAll?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { server, baseUrl, port, close };
}

test("PDAs, state layouts (256B / 64B), codecs, and splitFeeShares dust handling", () => {
  const pool = Keypair.generate().publicKey;
  const creator = Keypair.generate().publicKey;
  const r1 = Keypair.generate().publicKey;
  const r2 = Keypair.generate().publicKey;
  const r3 = Keypair.generate().publicKey;

  const [expFs] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-fee-share"), pool.toBuffer()],
    AMM_PROGRAM,
  );
  assert.equal(deriveFeeSharingPda(AMM_PROGRAM, pool).toBase58(), expFs.toBase58());

  const [expPv] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool-creator-vault"), pool.toBuffer()],
    AMM_PROGRAM,
  );
  assert.equal(derivePoolCreatorVaultPda(AMM_PROGRAM, pool).toBase58(), expPv.toBase58());

  const [expCb] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-cashback"), creator.toBuffer()],
    AMM_PROGRAM,
  );
  assert.equal(deriveCashbackPda(AMM_PROGRAM, creator).toBase58(), expCb.toBase58());

  const [expB0] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-block0-tax"), pool.toBuffer()],
    AMM_PROGRAM,
  );
  assert.equal(deriveBlock0TaxPda(AMM_PROGRAM, pool).toBase58(), expB0.toBase58());

  // FeeSharingConfig 256B roundtrip
  const fsRaw = encodeFeeSharingConfig({
    pool,
    creator,
    shares: [
      { recipient: r1, shareBps: 5000 },
      { recipient: r2, shareBps: 3000 },
      { recipient: r3, shareBps: 2000 },
    ],
    totalDistributed: 123_456n,
    bump: 251,
    vaultBump: 250,
  });
  assert.equal(fsRaw.length, FEE_SHARE_SIZE);
  assert.deepEqual(fsRaw.subarray(0, 8), FEE_SHARE_DISCRIMINATOR);
  const fs = decodeFeeSharingConfig(fsRaw);
  assert.equal(fs.pool, pool.toBase58());
  assert.equal(fs.creator, creator.toBase58());
  assert.equal(fs.numShares, 3);
  assert.equal(fs.totalDistributed, 123_456n);
  assert.equal(fs.bump, 251);
  assert.equal(fs.vaultBump, 250);

  // Block0TaxConfig 64B roundtrip
  const b0Raw = encodeBlock0TaxConfig({
    pool,
    extraBurnBps: 2500,
    windowSlots: 5,
    createdSlot: 999n,
    bump: 247,
  });
  assert.equal(b0Raw.length, BLOCK0_TAX_SIZE);
  assert.deepEqual(b0Raw.subarray(0, 8), BLOCK0_TAX_DISCRIMINATOR);
  const b0 = decodeBlock0TaxConfig(b0Raw);
  assert.equal(b0.pool, pool.toBase58());
  assert.equal(b0.extraBurnBps, 2500);
  assert.equal(b0.windowSlots, 5);
  assert.equal(b0.createdSlot, 999n);
  assert.equal(b0.bump, 247);

  // Rounding dust goes to recipient 0
  const amounts = splitFeeShares(10_001n, [
    { recipient: r1, shareBps: 3334 },
    { recipient: r2, shareBps: 3333 },
    { recipient: r3, shareBps: 3333 },
  ]);
  assert.equal(amounts[0], 3335n);
  assert.equal(amounts[1], 3333n);
  assert.equal(amounts[2], 3333n);
  assert.equal(amounts[0] + amounts[1] + amounts[2], 10_001n);

  // Instruction data roundtrip & validation rejections
  const fsData = encodeSetCreatorFeeSharingData({
    shares: [
      { recipient: r1, shareBps: 6000 },
      { recipient: r2, shareBps: 4000 },
    ],
  });
  assert.equal(decodeSetCreatorFeeSharingData(fsData).numShares, 2);
  assert.throws(() =>
    encodeSetCreatorFeeSharingData({ shares: [{ recipient: r1, shareBps: 9999 }] }),
  );
  assert.throws(() =>
    encodeSetCreatorFeeSharingData({
      shares: [
        { recipient: r1, shareBps: 5000 },
        { recipient: r1, shareBps: 5000 },
      ],
    }),
  );
  assert.throws(() =>
    encodeSetCreatorFeeSharingData({
      shares: [{ recipient: SystemProgram.programId, shareBps: 10000 }],
    }),
  );

  assert.equal(
    decodeDistributeSharedCreatorFeesData(encodeDistributeSharedCreatorFeesData()).tag,
    PQ_SOCIAL_TAGS.DISTRIBUTE_SHARED_CREATOR_FEES,
  );
  assert.throws(() => decodeDistributeSharedCreatorFeesData(Buffer.from([15, 0])));

  const cb0 = encodeAccrueOrClaimCashbackData({ mode: 0, amountLamports: 1_000_000n });
  assert.deepEqual(decodeAccrueOrClaimCashbackData(cb0), {
    tag: 16,
    mode: 0,
    amountLamports: 1_000_000n,
  });
  assert.throws(() => encodeAccrueOrClaimCashbackData({ mode: 0, amountLamports: 0n }));
  assert.throws(() => encodeAccrueOrClaimCashbackData({ mode: 2, amountLamports: 1n }));

  const b0d = encodeConfigureBlock0TaxData({ extraBurnBps: 5000, windowSlots: 10 });
  assert.deepEqual(decodeConfigureBlock0TaxData(b0d), {
    tag: 17,
    extraBurnBps: 5000,
    windowSlots: 10,
  });
  assert.throws(() => encodeConfigureBlock0TaxData({ extraBurnBps: 5001, windowSlots: 1 }));
  assert.throws(() => encodeConfigureBlock0TaxData({ extraBurnBps: 100, windowSlots: 11 }));
});

test("Tags 14..=17 1-signer V2 ML-DSA-44 wire sizes fit <= 4,928 B", () => {
  const sizes = estimateSocialIxWireBytes(AMM_PROGRAM);
  for (const [key, entry] of Object.entries(sizes)) {
    if (key === "limitBytes") continue;
    assert.equal(entry.signers, 1, `${key} must be 1 signer`);
    assert.ok(
      entry.totalWireBytes <= PQ_MAX_V2_WIRE_BYTES,
      `${key} wire size ${entry.totalWireBytes} exceeds ${PQ_MAX_V2_WIRE_BYTES}`,
    );
    assert.equal(entry.fitsLimit, true);
    assert.ok(entry.headroomBytes > 0);
  }
  console.log(
    "WIRE_SIZES_TAGS_14_22:",
    JSON.stringify({
      tag14_5recipients: sizes.setCreatorFeeSharing5.totalWireBytes,
      tag15_5recipients: sizes.distributeSharedCreatorFees5.totalWireBytes,
      tag16_accrue: sizes.accrueCashback.totalWireBytes,
      tag16_claim: sizes.claimCashback.totalWireBytes,
      tag17_block0tax: sizes.configureBlock0Tax.totalWireBytes,
      tag18_transferFeeAuth: sizes.transferFeeAuthority.totalWireBytes,
      tag19_enableHolderRewards: sizes.enableHolderRewards.totalWireBytes,
      tag20_distHolderRewards8: sizes.distributeHolderRewards8.totalWireBytes,
      tag21_syncVolume: sizes.syncVolumeIncentives.totalWireBytes,
      tag22_claimVolume: sizes.claimVolumeIncentives.totalWireBytes,
      limit: PQ_MAX_V2_WIRE_BYTES,
    }),
  );
});

test("ML-DSA-44 & Ed25519 authenticated comments, forged rejection, expiry, replies & likes", async () => {
  const db = new DatabaseSync(":memory:");
  ensurePumpSocialSchema(db);
  const { rpc, registerHandle } = makeMockNamesAndRpc();

  const mlUser = seedMlDsa(7);
  const edUser = makeEd25519Signer();
  registerHandle("quantumdev", mlUser.addressBase58);
  const mint = Keypair.generate().publicKey.toBase58();
  const fixedNowMs = 1_760_000_000_000;
  const nowSec = Math.floor(fixedNowMs / 1000);

  const hub = createPumpCalloutsHub({ db, now: () => fixedNowMs });
  const router = createPumpSocialRouter({
    rpc,
    db,
    ammProgramId: AMM_PROGRAM,
    namesProgramId: NAMES_PROGRAM,
    calloutsHub: hub,
    now: () => fixedNowMs,
  });

  const { baseUrl, close } = await startTestServer(router);
  try {
    // 1. ML-DSA-44 typed signature (3,734 B)
    const body1 = "LFG quantum bonding curve!";
    const msg1 = Buffer.from(
      formatCommentMessage({ mint, parentId: 0, timestampSec: nowSec, body: body1 }),
      "utf8",
    );
    const sig1 = signMlDsa44(msg1, mlUser);
    const typed1 = encodeMlDsa44TypedSignature(mlUser, sig1);
    const res1 = await fetch(`${baseUrl}/api/pump/comments/${mint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        author: mlUser.addressBase58,
        body: body1,
        timestampSec: nowSec,
        typedSignature: Buffer.from(typed1).toString("base64"),
      }),
    });
    assert.equal(res1.status, 201);
    const data1 = await res1.json();
    assert.equal(data1.comment.signingScheme, "ml-dsa-44");
    assert.equal(data1.comment.handle, "quantumdev.pq");
    const comment1Id = data1.comment.id;

    // 2. ML-DSA-44 raw reply (parentId = comment1Id)
    const body2 = "Replying with raw ML-DSA-44";
    const msg2 = Buffer.from(
      formatCommentMessage({ mint, parentId: comment1Id, timestampSec: nowSec, body: body2 }),
      "utf8",
    );
    const sig2 = signMlDsa44(msg2, mlUser);
    const res2 = await fetch(`${baseUrl}/api/pump/comments/${mint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        author: mlUser.addressBase58,
        parentId: comment1Id,
        body: body2,
        timestampSec: nowSec,
        publicKey: Buffer.from(mlUser.publicKey).toString("base64"),
        signature: Buffer.from(sig2).toString("base64"),
        bump: mlUser.bump,
      }),
    });
    assert.equal(res2.status, 201);
    const data2 = await res2.json();
    assert.equal(data2.comment.parentId, comment1Id);
    assert.equal(data2.comment.signingScheme, "ml-dsa-44");

    // 3. Ed25519 comment
    const body3 = "Ed25519 trader checking in";
    const msg3 = Buffer.from(
      formatCommentMessage({ mint, parentId: 0, timestampSec: nowSec, body: body3 }),
      "utf8",
    );
    const edSig = edUser.sign(msg3);
    const res3 = await fetch(`${baseUrl}/api/pump/comments/${mint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        author: edUser.address.toBase58(),
        body: body3,
        timestampSec: nowSec,
        signature: Buffer.from(edSig).toString("base64"),
      }),
    });
    assert.equal(res3.status, 201);
    const data3 = await res3.json();
    assert.equal(data3.comment.signingScheme, "ed25519");

    // 4. Forged ML-DSA-44 signature (1 bit flipped) -> 401
    const badTyped = Buffer.from(typed1);
    badTyped[badTyped.length - 1] ^= 0x01;
    const resForged = await fetch(`${baseUrl}/api/pump/comments/${mint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        author: mlUser.addressBase58,
        body: body1,
        timestampSec: nowSec,
        typedSignature: badTyped.toString("base64"),
      }),
    });
    assert.equal(resForged.status, 401);

    // 5. Tampered body with valid sig -> 401
    const resTamper = await fetch(`${baseUrl}/api/pump/comments/${mint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        author: mlUser.addressBase58,
        body: "tampered message",
        timestampSec: nowSec,
        typedSignature: Buffer.from(typed1).toString("base64"),
      }),
    });
    assert.equal(resTamper.status, 401);

    // 6. Expired timestamp (> 300s) -> 400
    const expiredTs = nowSec - 301;
    const resExpired = await fetch(`${baseUrl}/api/pump/comments/${mint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        author: mlUser.addressBase58,
        body: body1,
        timestampSec: expiredTs,
        typedSignature: Buffer.from(typed1).toString("base64"),
      }),
    });
    assert.equal(resExpired.status, 400);

    // 7. Likes auth & toggle (unsigned -> 401, forged -> 401, expired -> 400, signed Ed25519 + ML-DSA-44 -> 200)
    const unsignedLike = await fetch(`${baseUrl}/api/pump/comments/${comment1Id}/like`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ liker: edUser.address.toBase58(), timestampSec: nowSec }),
    });
    assert.equal(unsignedLike.status, 401);

    const likeMsg = Buffer.from(
      formatLikeMessage({ commentId: comment1Id, timestampSec: nowSec }),
      "utf8",
    );
    const edLikeSig = edUser.sign(likeMsg);
    const badLikeSig = Buffer.from(edLikeSig);
    badLikeSig[0] ^= 0xff;
    const forgedLike = await fetch(`${baseUrl}/api/pump/comments/${comment1Id}/like`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        liker: edUser.address.toBase58(),
        timestampSec: nowSec,
        signature: badLikeSig.toString("base64"),
      }),
    });
    assert.equal(forgedLike.status, 401);

    const expiredLike = await fetch(`${baseUrl}/api/pump/comments/${comment1Id}/like`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        liker: edUser.address.toBase58(),
        timestampSec: nowSec - 301,
        signature: Buffer.from(edLikeSig).toString("base64"),
      }),
    });
    assert.equal(expiredLike.status, 400);

    const likeRes1 = await fetch(`${baseUrl}/api/pump/comments/${comment1Id}/like`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        liker: edUser.address.toBase58(),
        timestampSec: nowSec,
        signature: Buffer.from(edLikeSig).toString("base64"),
      }),
    });
    assert.equal(likeRes1.status, 200);
    assert.deepEqual(await likeRes1.json(), {
      commentId: comment1Id,
      liker: edUser.address.toBase58(),
      liked: true,
      likesCount: 1,
      signingScheme: "ed25519",
    });
    const likeRes2 = await fetch(`${baseUrl}/api/pump/comments/${comment1Id}/like`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        liker: edUser.address.toBase58(),
        timestampSec: nowSec,
        signature: Buffer.from(edLikeSig).toString("base64"),
      }),
    });
    assert.equal(likeRes2.status, 200);
    assert.equal((await likeRes2.json()).liked, false);

    // Add ML-DSA-44 signed like back
    const mlLikeSig = signMlDsa44(likeMsg, mlUser);
    const mlLikeTyped = encodeMlDsa44TypedSignature(mlUser, mlLikeSig);
    const likeResMl = await fetch(`${baseUrl}/api/pump/comments/${comment1Id}/like`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        liker: mlUser.addressBase58,
        timestampSec: nowSec,
        typedSignature: Buffer.from(mlLikeTyped).toString("base64"),
      }),
    });
    assert.equal(likeResMl.status, 200);
    assert.deepEqual(await likeResMl.json(), {
      commentId: comment1Id,
      liker: mlUser.addressBase58,
      liked: true,
      likesCount: 1,
      signingScheme: "ml-dsa-44",
    });

    // 8. GET comments list
    const listRes = await fetch(`${baseUrl}/api/pump/comments/${mint}`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.total, 3);
    assert.equal(listData.comments.length, 3);

    // 9. Callouts received 3 NEW_COMMENT events
    const callouts = hub.listRecent(10);
    assert.equal(callouts.length, 3);
    assert.ok(callouts.every((c) => c.type === "NEW_COMMENT"));
  } finally {
    await close();
    db.close();
  }
});

test("KOTH, trending tabs, holders/dev%, creator profiles & build endpoints", async () => {
  const db = new DatabaseSync(":memory:");
  ensurePumpSocialSchema(db);

  const dev = Keypair.generate().publicKey;
  const whale = Keypair.generate().publicKey;
  const mint1 = Keypair.generate().publicKey; // active KOTH (300k PQSOL)
  const mint2 = Keypair.generate().publicKey; // smaller active (50k PQSOL)
  const mint3 = Keypair.generate().publicKey; // graduated (600k PQSOL)

  const pool1Pda = derivePoolPda(AMM_PROGRAM, mint1);
  const pool2Pda = derivePoolPda(AMM_PROGRAM, mint2);
  const pool3Pda = derivePoolPda(AMM_PROGRAM, mint3);
  const vault1 = Keypair.generate().publicKey;
  const devTok1 = derivePqCreatorTokPda(AMM_PROGRAM, dev, mint1);
  const whaleTok1 = Keypair.generate().publicKey;

  const mkPoolRow = (pda, opts) => ({
    pubkey: pda,
    account: {
      owner: AMM_PROGRAM,
      data: encodePool({
        tokenVault: Keypair.generate().publicKey,
        edgeVault: Keypair.generate().publicKey,
        virtualEdgeReserves: 150_000_000_000_000n,
        virtualTokenReserves: 1_073_000_000_000_000n,
        realTokenReserves: 600_000_000_000_000n,
        totalSupply: 1_000_000_000_000_000n,
        decimals: 6,
        ...opts,
      }),
    },
  });

  const pools = [
    mkPoolRow(pool1Pda, {
      mint: mint1,
      creator: dev,
      tokenVault: vault1,
      realEdgeReserves: 300_000_000_000_000n,
      volumeEdge: 400_000_000_000_000n,
      tradeCount: 100n,
      createdSlot: 10n,
      graduated: 0,
      name: "King Coin",
      symbol: "KING",
    }),
    mkPoolRow(pool2Pda, {
      mint: mint2,
      creator: whale,
      realEdgeReserves: 50_000_000_000_000n,
      volumeEdge: 60_000_000_000_000n,
      tradeCount: 10n,
      createdSlot: 99n,
      graduated: 0,
      name: "Baby Coin",
      symbol: "BABY",
    }),
    mkPoolRow(pool3Pda, {
      mint: mint3,
      creator: dev,
      realEdgeReserves: 600_000_000_000_000n,
      volumeEdge: 900_000_000_000_000n,
      tradeCount: 500n,
      createdSlot: 5n,
      graduatedSlot: 50n,
      graduated: 1,
      name: "Grad Coin",
      symbol: "GRAD",
    }),
  ];

  const accounts = new Map([
    [pool1Pda.toBase58(), pools[0].account],
    [pool2Pda.toBase58(), pools[1].account],
    [pool3Pda.toBase58(), pools[2].account],
    [
      deriveMarketConfigPda(AMM_PROGRAM).toBase58(),
      {
        owner: AMM_PROGRAM,
        data: encodeMarketConfig({
          authority: dev,
          launchFeeLamports: 1_000_000_000n,
          tradeFeeBps: 100,
          burnShareBps: 8000,
          graduationEdgeLamports: GRADUATION_THRESHOLD_LAMPORTS,
          virtualEdgeLamports: 150_000_000_000_000n,
        }),
      },
    ],
    [vault1.toBase58(), { owner: AMM_PROGRAM, data: encodeTokenAccountOwner(mint1, pool1Pda, 600_000_000_000_000n) }],
    [devTok1.toBase58(), { owner: AMM_PROGRAM, data: encodeTokenAccountOwner(mint1, dev, 150_000_000_000_000n) }],
    [whaleTok1.toBase58(), { owner: AMM_PROGRAM, data: encodeTokenAccountOwner(mint1, whale, 250_000_000_000_000n) }],
    [deriveCreatorVaultPda(AMM_PROGRAM, dev).toBase58(), { lamports: 12_500_000_000 }],
    [deriveCashbackPda(AMM_PROGRAM, dev).toBase58(), { lamports: 3_000_000_000 }],
  ]);

  const largestByMint = new Map([
    [
      mint1.toBase58(),
      [
        { address: vault1.toBase58(), amount: "600000000000000", decimals: 6 },
        { address: whaleTok1.toBase58(), amount: "250000000000000", decimals: 6 },
        { address: devTok1.toBase58(), amount: "150000000000000", decimals: 6 },
      ],
    ],
  ]);

  const { rpc, registerHandle } = makeMockNamesAndRpc({ accounts, pools, largestByMint });
  registerHandle("kingdev", dev.toBase58());
  registerHandle("megawhale", whale.toBase58());

  const router = createPumpSocialRouter({
    rpc,
    db,
    ammProgramId: AMM_PROGRAM,
    namesProgramId: NAMES_PROGRAM,
  });
  const { baseUrl, close } = await startTestServer(router);
  try {
    // KOTH ignores graduated mint3 and crowns mint1 (300k PQSOL)
    const kothRes = await fetch(`${baseUrl}/api/pump/koth`);
    assert.equal(kothRes.status, 200);
    const kothData = await kothRes.json();
    assert.equal(kothData.koth.mint, mint1.toBase58());
    assert.equal(kothData.koth.creatorHandle, "kingdev.pq");
    assert.equal(kothData.koth.graduationPct, 60);
    assert.equal(kothData.koth.isKothEligible, true);
    assert.equal(kothData.kothThresholdPqsol, Number(KOTH_THRESHOLD_LAMPORTS / 1_000_000_000n));
    assert.equal(kothData.graduationThresholdPqsol, 500_000);

    // Trending tabs
    const newRes = await (await fetch(`${baseUrl}/api/pump/trending?tab=new&limit=5`)).json();
    assert.equal(newRes.markets[0].mint, mint2.toBase58());
    const gradRes = await (await fetch(`${baseUrl}/api/pump/trending?tab=graduated`)).json();
    assert.equal(gradRes.markets.length, 1);
    assert.equal(gradRes.markets[0].mint, mint3.toBase58());
    const gdingRes = await (await fetch(`${baseUrl}/api/pump/trending?tab=graduating`)).json();
    assert.equal(gdingRes.markets[0].mint, mint1.toBase58());

    // Holders & dev %
    const holders = await (await fetch(`${baseUrl}/api/pump/holders/${mint1.toBase58()}`)).json();
    assert.equal(holders.bondingCurvePct, 60);
    assert.equal(holders.devHoldingPct, 15);
    assert.equal(holders.top10Pct, 40);
    assert.equal(holders.creatorHandle, "kingdev.pq");
    const whaleRow = holders.holders.find((h) => h.address === whaleTok1.toBase58());
    assert.equal(whaleRow.handle, "megawhale.pq");
    assert.equal(whaleRow.isDev, false);
    const devRow = holders.holders.find((h) => h.address === devTok1.toBase58());
    assert.equal(devRow.isDev, true);
    assert.equal(devRow.handle, "kingdev.pq");

    // Profile
    const prof = await (await fetch(`${baseUrl}/api/pump/profile/${dev.toBase58()}`)).json();
    assert.equal(prof.handle, "kingdev.pq");
    assert.equal(prof.coinsCreatedCount, 2);
    assert.equal(prof.accruedCreatorFees.lamports, "12500000000");
    assert.equal(prof.accruedCreatorFees.pqsol, 12.5);
    assert.equal(prof.cashback.lamports, "3000000000");
    assert.equal(prof.cashback.pqsol, 3);

    // Build endpoints for Tags 14..=17
    const b14 = await (
      await fetch(`${baseUrl}/api/pump/build/set-fee-sharing`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          creator: dev.toBase58(),
          pool: pool1Pda.toBase58(),
          shares: [
            { recipient: dev.toBase58(), shareBps: 7000 },
            { recipient: whale.toBase58(), shareBps: 3000 },
          ],
        }),
      })
    ).json();
    assert.equal(b14.tag, 14);
    assert.equal(b14.keys[0].isSigner, true);
    assert.equal(b14.keys[1].isWritable, true); // pool writable for fee_sharing_active flag
    assert.equal(b14.keys.length, 5); // includes pool_creator_vault for rent seeding

    const b15 = await (
      await fetch(`${baseUrl}/api/pump/build/distribute-fee-sharing`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pool: pool1Pda.toBase58(),
          recipients: [dev.toBase58(), whale.toBase58()],
        }),
      })
    ).json();
    assert.equal(b15.tag, 15);
    assert.equal(b15.keys.length, 5);

    const b16 = await (
      await fetch(`${baseUrl}/api/pump/build/claim-cashback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trader: dev.toBase58() }),
      })
    ).json();
    assert.equal(b16.tag, 16);
    assert.equal(Buffer.from(b16.dataBase64, "base64")[1], 1);

    const b17 = await (
      await fetch(`${baseUrl}/api/pump/build/configure-block0-tax`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          creator: dev.toBase58(),
          pool: pool1Pda.toBase58(),
          extraBurnBps: 2500,
          windowSlots: 4,
        }),
      })
    ).json();
    assert.equal(b17.tag, 17);
    assert.equal(b17.keys[1].isWritable, true); // pool writable for block0 tax storage
    assert.equal(b17.dataLength, 4);
  } finally {
    await close();
    db.close();
  }
});

test("Real-time callouts push to SSE + WS /ws/pump, trigger WHALE_ALERT, and leave /rpc untouched", async () => {
  const db = new DatabaseSync(":memory:");
  const hub = createPumpCalloutsHub({ db });
  const router = createPumpSocialRouter({ db, calloutsHub: hub });
  const { server, baseUrl, port, close } = await startTestServer(router, (srv) =>
    hub.attachPumpCalloutsWs(srv),
  );

  // Track if /rpc upgrade reaches a separate listener
  let rpcUpgradeReached = false;
  server.on("upgrade", (req, socket) => {
    if (new URL(req.url, "http://localhost").pathname === "/rpc") {
      rpcUpgradeReached = true;
      socket.write("HTTP/1.1 418 I'm a teapot\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });

  try {
    // Connect WebSocket client to /ws/pump
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pump`);
    const wsMessages = [];
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (buf) => wsMessages.push(JSON.parse(buf.toString("utf8"))));

    // Connect SSE client to /api/pump/stream
    const ac = new AbortController();
    const ssePromise = fetch(`${baseUrl}/api/pump/stream`, { signal: ac.signal });
    const sseRes = await ssePromise;
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /connected/);

    // Emit a whale BUY (>= 10,000 PQSOL) -> should emit BOTH BUY and WHALE_ALERT!
    hub.emitCallout({
      type: "BUY",
      mint: Keypair.generate().publicKey.toBase58(),
      actor: Keypair.generate().publicKey.toBase58(),
      handle: "whale.pq",
      amountLamports: WHALE_ALERT_THRESHOLD_LAMPORTS.toString(),
    });

    // Wait briefly for SSE + WS delivery
    let sseBody = "";
    const deadline = Date.now() + 2000;
    while (!sseBody.includes("WHALE_ALERT") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBody += new TextDecoder().decode(value);
    }
    assert.match(sseBody, /"type":"BUY"/);
    assert.match(sseBody, /"type":"WHALE_ALERT"/);

    await new Promise((r) => setTimeout(r, 50));
    const calloutTypes = wsMessages
      .filter((m) => m.type === "callout")
      .map((m) => m.data.type);
    assert.ok(calloutTypes.includes("BUY"));
    assert.ok(calloutTypes.includes("WHALE_ALERT"));

    // Confirm SQLite persisted both
    const recentRes = await (await fetch(`${baseUrl}/api/pump/callouts?limit=10`)).json();
    assert.equal(recentRes.count, 2);

    // Confirm /rpc upgrade was NOT intercepted by /ws/pump handler
    await new Promise((resolve) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/rpc",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
        },
      });
      req.on("response", resolve);
      req.on("error", resolve);
      req.end();
    });
    assert.equal(rpcUpgradeReached, true);

    ws.close();
    ac.abort();
    await reader.cancel().catch(() => {});
  } finally {
    hub.closeAllClients();
    await close();
    db.close();
  }
});

test("C4 repro: normalizeMarketEntry handles markets.js:buildMarket float PQSOL shape without RangeError", async () => {
  const db = new DatabaseSync(":memory:");
  ensurePumpSocialSchema(db);
  const creator = Keypair.generate().publicKey.toBase58();
  const mintFloat = Keypair.generate().publicKey.toBase58();
  const poolPda = Keypair.generate().publicKey.toBase58();
  const edgeVaultPda = Keypair.generate().publicKey.toBase58();
  const tokenVaultPda = Keypair.generate().publicKey.toBase58();

  const router = createPumpSocialRouter({
    db,
    ammProgramId: AMM_PROGRAM,
    listMarkets: async () => [
      {
        mint: mintFloat,
        poolPda,
        edgeVaultPda,
        tokenVaultPda,
        creator,
        name: "Float Token",
        symbol: "FLT",
        uri: "https://pqsol.fun/flt.json",
        realEdgeReserves: 0.99,
        volumeEdge: 12.345,
        graduationProgressPct: 0.198,
        graduated: false,
        createdSlot: 42,
        graduatedSlot: 0,
        tradeCount: 7,
      },
    ],
  });

  const { baseUrl, close } = await startTestServer(router);
  try {
    const kothRes = await fetch(`${baseUrl}/api/pump/koth`);
    assert.equal(kothRes.status, 200);
    const koth = (await kothRes.json()).koth;
    assert.equal(koth.mint, mintFloat);
    assert.equal(koth.pool, poolPda);
    assert.equal(koth.edgeVault, edgeVaultPda);
    assert.equal(koth.tokenVault, tokenVaultPda);
    assert.equal(koth.realEdgeReserves, "990000000");
    assert.equal(koth.realEdgePqsol, 0.99);
    assert.equal(koth.volumeEdge, "12345000000");
    assert.equal(koth.volumePqsol, 12.345);
    assert.equal(koth.graduationPct, 0.198);

    const trendRes = await fetch(`${baseUrl}/api/pump/trending?tab=trending`);
    assert.equal(trendRes.status, 200);
    const trend = await trendRes.json();
    assert.equal(trend.markets[0].realEdgePqsol, 0.99);
    assert.equal(trend.markets[0].volumePqsol, 12.345);

    const profRes = await fetch(`${baseUrl}/api/pump/profile/${creator}`);
    assert.equal(profRes.status, 200);
    const prof = await profRes.json();
    assert.equal(prof.coinsCreatedCount, 1);
    assert.equal(prof.coinsCreated[0].realEdgeReserves, "990000000");
    assert.equal(prof.coinsCreated[0].pool, poolPda);
  } finally {
    await close();
    db.close();
  }
});

test("Item 2 (Tags 18..=22): PDAs, codecs, holder rewards & volume incentive endpoints, and build routes", async () => {
  const db = new DatabaseSync(":memory:");
  ensurePumpSocialSchema(db);

  const creator = Keypair.generate().publicKey;
  const newAuth = Keypair.generate().publicKey;
  const trader = Keypair.generate().publicKey;
  const h1 = Keypair.generate().publicKey;
  const h2 = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const poolPda = derivePoolPda(AMM_PROGRAM, mint);
  const tokenVault = Keypair.generate().publicKey;
  const h1Tok = Keypair.generate().publicKey;
  const h2Tok = Keypair.generate().publicKey;
  const hrVault = deriveHolderRewardsVaultPda(AMM_PROGRAM, poolPda);
  const volAccPda = deriveUserVolumePda(AMM_PROGRAM, trader);
  const incVaultPda = deriveIncentiveVaultPda(AMM_PROGRAM, trader);

  // Verify PDA derivations match Rust seeds
  const [expHr] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-holder-rewards"), poolPda.toBuffer()],
    AMM_PROGRAM,
  );
  assert.equal(hrVault.toBase58(), expHr.toBase58());
  const [expVol] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-user-vol"), trader.toBuffer()],
    AMM_PROGRAM,
  );
  assert.equal(volAccPda.toBase58(), expVol.toBase58());
  const [expInc] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-incentive-vault"), trader.toBuffer()],
    AMM_PROGRAM,
  );
  assert.equal(incVaultPda.toBase58(), expInc.toBase58());

  // UserVolumeAccumulator 80B roundtrip
  const accRaw = encodeUserVolumeAccumulator({
    trader,
    totalVolume: 250_000_000_000n,
    totalClaimed: 5_000_000_000n,
    claimableLamports: 1_500_000_000n,
    lastSlot: 777n,
    bump: 250,
  });
  assert.equal(accRaw.length, USER_VOLUME_SIZE);
  assert.deepEqual(accRaw.subarray(0, 8), USER_VOLUME_DISCRIMINATOR);
  const decodedAcc = decodeUserVolumeAccumulator(accRaw);
  assert.equal(decodedAcc.trader, trader.toBase58());
  assert.equal(decodedAcc.totalVolume, 250_000_000_000n);
  assert.equal(decodedAcc.totalClaimed, 5_000_000_000n);
  assert.equal(decodedAcc.claimableLamports, 1_500_000_000n);

  // Ix data roundtrips & validation
  assert.equal(
    decodeTransferFeeAuthorityData(encodeTransferFeeAuthorityData({ newAuthority: newAuth }))
      .newAuthority,
    newAuth.toBase58(),
  );
  assert.equal(
    decodeEnableHolderRewardsData(encodeEnableHolderRewardsData()).tag,
    PQ_SOCIAL_TAGS.ENABLE_HOLDER_REWARDS,
  );
  assert.deepEqual(
    decodeDistributeHolderRewardsData(
      encodeDistributeHolderRewardsData({ shareBps: [6000, 4000] }),
    ),
    { tag: 20, numHolders: 2, shareBps: [6000, 4000] },
  );
  assert.throws(() => encodeDistributeHolderRewardsData({ shareBps: [9999] }));
  assert.throws(() => encodeDistributeHolderRewardsData({ shareBps: Array(9).fill(1000) }));
  assert.deepEqual(
    decodeInitOrSyncVolumeData(
      encodeInitOrSyncVolumeData({ volumeDelta: 100n, rewardLamports: 50n }),
    ),
    { tag: 21, volumeDelta: 100n, rewardLamports: 50n },
  );
  assert.equal(decodeClaimVolumeIncentivesData(encodeClaimVolumeIncentivesData()).tag, 22);

  // Pro-rata shares sum to exactly 10,000 bps and exclude bonding curve
  const proRata = computeProRataHolderShares([
    { owner: tokenVault.toBase58(), amount: "500000000", isBondingCurve: true },
    { owner: h1.toBase58(), amount: "2", isBondingCurve: false },
    { owner: h2.toBase58(), amount: "1", isBondingCurve: false },
  ]);
  assert.equal(proRata.length, 2);
  assert.equal(proRata[0].shareBps + proRata[1].shareBps, 10_000);
  assert.equal(proRata[0].wallet, h1.toBase58());

  // Pool account with holder_rewards_active = 1 in pad[6] (offset 392)
  const poolBuf = Buffer.from(
    encodePool({
      mint,
      creator,
      tokenVault,
      edgeVault: Keypair.generate().publicKey,
      virtualEdgeReserves: 150_000_000_000_000n,
      virtualTokenReserves: 1_073_000_000_000_000n,
      realEdgeReserves: 10_000_000_000n,
      realTokenReserves: 500_000_000_000_000n,
      totalSupply: 1_000_000_000_000_000n,
      decimals: 6,
    }),
  );
  poolBuf[392] = 1; // holder_rewards_active

  const accounts = new Map([
    [poolPda.toBase58(), { owner: AMM_PROGRAM, data: poolBuf }],
    [hrVault.toBase58(), { lamports: Number(SYSTEM_RENT_MIN_LAMPORTS + 10_000_000_000n) }],
    [h1Tok.toBase58(), { owner: AMM_PROGRAM, data: encodeTokenAccountOwner(mint, h1, 300_000_000_000_000n) }],
    [h2Tok.toBase58(), { owner: AMM_PROGRAM, data: encodeTokenAccountOwner(mint, h2, 200_000_000_000_000n) }],
    [volAccPda.toBase58(), { owner: AMM_PROGRAM, data: accRaw }],
    [incVaultPda.toBase58(), { lamports: Number(SYSTEM_RENT_MIN_LAMPORTS + 1_500_000_000n) }],
  ]);
  const largestByMint = new Map([
    [
      mint.toBase58(),
      [
        { address: tokenVault.toBase58(), amount: "500000000000000" },
        { address: h1Tok.toBase58(), amount: "300000000000000" },
        { address: h2Tok.toBase58(), amount: "200000000000000" },
      ],
    ],
  ]);

  const { rpc, registerHandle } = makeMockNamesAndRpc({ accounts, largestByMint });
  registerHandle("topholder", h1.toBase58());
  const router = createPumpSocialRouter({
    rpc,
    db,
    ammProgramId: AMM_PROGRAM,
    namesProgramId: NAMES_PROGRAM,
  });
  const { baseUrl, close } = await startTestServer(router);
  try {
    // GET /api/pump/holder-rewards/:mint
    const hrRes = await (await fetch(`${baseUrl}/api/pump/holder-rewards/${mint.toBase58()}`)).json();
    assert.equal(hrRes.holderRewardsActive, true);
    assert.equal(hrRes.distributableLamports, "10000000000");
    assert.equal(hrRes.distributablePqsol, 10);
    assert.equal(hrRes.eligibleCount, 2);
    assert.equal(hrRes.recipients[0].shareBps, 6000);
    assert.equal(hrRes.recipients[0].handle, "topholder.pq");
    assert.equal(hrRes.recipients[1].shareBps, 4000);

    // GET /api/pump/volume-incentives/:address
    const volRes = await (await fetch(`${baseUrl}/api/pump/volume-incentives/${trader.toBase58()}`)).json();
    assert.equal(volRes.initialized, true);
    assert.equal(volRes.totalVolumePqsol, 250);
    assert.equal(volRes.totalClaimedPqsol, 5);
    assert.equal(volRes.claimableAboveRentPqsol, 1.5);

    // Build endpoints for Tags 18..=22
    const postBuild = async (action, body) =>
      (
        await fetch(`${baseUrl}/api/pump/build/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json();

    const b18 = await postBuild("transfer-fee-authority", {
      authority: creator.toBase58(),
      pool: poolPda.toBase58(),
      newAuthority: newAuth.toBase58(),
    });
    assert.equal(b18.tag, 18);
    assert.equal(b18.keys[2].isWritable, true);

    const b18Lock = await postBuild("revoke-fee-authority", {
      authority: creator.toBase58(),
      pool: poolPda.toBase58(),
    });
    assert.equal(b18Lock.tag, 18);
    assert.equal(
      decodeTransferFeeAuthorityData(Buffer.from(b18Lock.dataBase64, "base64")).newAuthority,
      SystemProgram.programId.toBase58(),
    );

    const b19 = await postBuild("enable-holder-rewards", {
      authority: creator.toBase58(),
      pool: poolPda.toBase58(),
    });
    assert.equal(b19.tag, 19);
    assert.equal(b19.keys.length, 5);

    const b20 = await postBuild("distribute-holder-rewards", {
      cranker: trader.toBase58(),
      pool: poolPda.toBase58(),
      holders: hrRes.recipients,
    });
    assert.equal(b20.tag, 20);
    assert.equal(b20.keys.length, 6);

    const b21 = await postBuild("sync-volume-incentives", {
      signer: creator.toBase58(),
      trader: trader.toBase58(),
      volumeDelta: "10000000000",
      rewardLamports: "1000000000",
    });
    assert.equal(b21.tag, 21);
    assert.equal(b21.dataLength, 17);

    const b22 = await postBuild("claim-volume-incentives", {
      trader: trader.toBase58(),
    });
    assert.equal(b22.tag, 22);
    assert.equal(b22.keys.length, 4);
  } finally {
    await close();
    db.close();
  }
});
