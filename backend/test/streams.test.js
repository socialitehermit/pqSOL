import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  deriveMlDsa44Keypair,
  verifyMlDsa44TypedSignature,
} from "../src/pq.js";
import {
  AIRDROP_LEAF_PREFIX,
  AIRDROP_NODE_PREFIX,
  CLAIM_STATUS_ACCOUNT_SIZE,
  DISTRIBUTOR_ACCOUNT_SIZE,
  FLAG_AUTO_WITHDRAW,
  FLAG_CAN_UPDATE_RATE,
  MAX_CRANK_BOUNTY_LAMPORTS,
  MAX_PROOF_DEPTH,
  NATIVE_MINT,
  STREAM_ACCOUNT_SIZE,
  STREAM_DISCRIMINATOR,
  STREAM_FLAGS,
  STREAM_STATUS,
  STREAM_TAGS,
  V2_MAX_WIRE_BYTES,
  VESTED_DISTRIBUTOR_DISC,
  VESTED_DISTRIBUTOR_SIZE,
  buildAirdropMerkleTree,
  buildBatchCreateStreamInstructions,
  buildCancelStreamInstruction,
  buildClaimAirdropInstruction,
  buildClaimVestedAirdropInstruction,
  buildClawbackAirdropInstruction,
  buildCrankWithdrawStreamInstruction,
  buildCreateAirdropInstruction,
  buildCreateStreamInstruction,
  buildCreateVestedAirdropInstruction,
  buildTogglePauseStreamInstruction,
  buildTopupStreamInstruction,
  buildTransferStreamInstruction,
  buildUpdateStreamRateInstruction,
  buildWithdrawStreamInstruction,
  computeAirdropLeafHash,
  computeCrankBounty,
  computeEndTime,
  computeUnlockedAmount,
  computeVestedAirdropClaimable,
  computeVestedPct,
  computeWithdrawableAmount,
  createStreamsRouter,
  decodeAnyDistributorAccount,
  decodeClaimStatus,
  decodeDistributorAccount,
  decodeStreamAccount,
  decodeStreamInstruction,
  decodeVestedDistributorAccount,
  deriveAirdropPda,
  deriveAirdropVaultAta,
  deriveAirdropVaultPda,
  deriveClaimStatusPda,
  deriveStreamPda,
  deriveStreamVaultAta,
  deriveStreamVaultPda,
  encodeClaimStatus,
  encodeDistributorAccount,
  encodeStreamAccount,
  encodeVestedDistributorAccount,
  findCrankableStreams,
  measureStreamWireSizes,
  verifyAirdropMerkleProof,
} from "../src/streams.js";

function u64le(value) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value), 0);
  return b;
}

function makeSampleStream({
  sender = Keypair.generate().publicKey,
  recipient = Keypair.generate().publicKey,
  mint = NATIVE_MINT,
  streamId = 77n,
  createdAt = 1000n,
  startTime = 1000n,
  cliffTime = 1100n,
  cliffAmount = 200n,
  periodSeconds = 10n,
  amountPerPeriod = 100n,
  depositedAmount = 1000n,
  withdrawnAmount = 0n,
  flags = STREAM_FLAGS.ALL,
  status = STREAM_STATUS.ACTIVE,
  pausedAt = 0n,
  totalPausedSeconds = 0n,
  name = "Core Team Vesting",
  streamBump = 254,
  vaultBump = 253,
} = {}) {
  return {
    sender: sender.toBase58 ? sender.toBase58() : sender,
    recipient: recipient.toBase58 ? recipient.toBase58() : recipient,
    mint: mint.toBase58 ? mint.toBase58() : mint,
    streamId,
    createdAt,
    startTime,
    cliffTime,
    cliffAmount,
    periodSeconds,
    amountPerPeriod,
    depositedAmount,
    withdrawnAmount,
    flags,
    status,
    pausedAt,
    totalPausedSeconds,
    name,
    streamBump,
    vaultBump,
  };
}

test("StreamAccount binary layout is exact 261 bytes and matches Rust offsets", () => {
  assert.equal(STREAM_ACCOUNT_SIZE, 261);
  const sender = new PublicKey(Buffer.alloc(32, 11));
  const recipient = new PublicKey(Buffer.alloc(32, 22));
  const raw = encodeSampleBuffer(sender, recipient);
  assert.equal(raw.length, 261);
  assert.deepEqual(raw.subarray(0, 8), Buffer.from("PQSTRM01", "ascii"));
  assert.deepEqual(raw.subarray(8, 40), Buffer.alloc(32, 11));
  assert.deepEqual(raw.subarray(40, 72), Buffer.alloc(32, 22));
  assert.deepEqual(raw.subarray(72, 104), Buffer.alloc(32, 0));
  assert.deepEqual(raw.subarray(104, 112), u64le(77n));
  assert.equal(raw[176], STREAM_FLAGS.ALL);
  assert.equal(raw[177], STREAM_STATUS.ACTIVE);
  assert.equal(raw[194], 17);
  assert.equal(raw.subarray(195, 212).toString("utf8"), "Core Team Vesting");
  assert.equal(raw[259], 254);
  assert.equal(raw[260], 253);

  const decoded = decodeStreamAccount(raw);
  assert.equal(decoded.sender, sender.toBase58());
  assert.equal(decoded.recipient, recipient.toBase58());
  assert.equal(decoded.isNative, true);
  assert.equal(decoded.streamId, 77n);
  assert.equal(decoded.cliffTime, 1100n);
  assert.equal(decoded.cliffAmount, 200n);
  assert.equal(decoded.periodSeconds, 10n);
  assert.equal(decoded.amountPerPeriod, 100n);
  assert.equal(decoded.depositedAmount, 1000n);
  assert.equal(decoded.withdrawnAmount, 0n);
  assert.equal(decoded.cancelableBySender, true);
  assert.equal(decoded.cancelableByRecipient, true);
  assert.equal(decoded.transferableBySender, true);
  assert.equal(decoded.transferableByRecipient, true);
  assert.equal(decoded.pausable, true);
  assert.equal(decoded.canTopup, true);
  assert.equal(decoded.name, "Core Team Vesting");

  // Reject bad discriminator, short buffer, invalid flags, invalid status, zero period
  const badDisc = Buffer.from(raw);
  badDisc[0] = 0x5a;
  assert.throws(() => decodeStreamAccount(badDisc), /discriminator/i);
  assert.throws(() => decodeStreamAccount(raw.subarray(0, 260)), /261/);
  assert.equal(STREAM_FLAGS.ALL, 255);
  assert.equal(FLAG_CAN_UPDATE_RATE, 128);
  const allFlagsBuf = Buffer.from(raw);
  allFlagsBuf[176] = 255;
  assert.equal(decodeStreamAccount(allFlagsBuf).canUpdateRate, true);
  const badStatus = Buffer.from(raw);
  badStatus[177] = 4;
  assert.throws(() => decodeStreamAccount(badStatus), /status/i);
  const badPeriod = Buffer.from(raw);
  u64le(0n).copy(badPeriod, 144);
  assert.throws(() => decodeStreamAccount(badPeriod), /periodSeconds/i);
});

function encodeSampleBuffer(sender, recipient) {
  return encodeStreamAccount(makeSampleStream({ sender, recipient }));
}

test("PDA helpers match Rust seeds and support off-curve ML-DSA-44 keys", () => {
  const programId = new PublicKey(Buffer.alloc(32, 9));
  const pqSender = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x01));
  const mint = Keypair.generate().publicKey;

  const streamPda = deriveStreamPda(programId, pqSender.address, 77n);
  const expectedStream = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-stream"), pqSender.address.toBuffer(), u64le(77n)],
    programId,
  )[0];
  assert.ok(streamPda.equals(expectedStream));

  const vaultPda = deriveStreamVaultPda(programId, streamPda);
  const expectedVault = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-stream-vault"), streamPda.toBuffer()],
    programId,
  )[0];
  assert.ok(vaultPda.equals(expectedVault));

  const vaultAta = deriveStreamVaultAta(mint, streamPda);
  const expectedAta = getAssociatedTokenAddressSync(
    mint,
    streamPda,
    true,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  assert.ok(vaultAta.equals(expectedAta));
});

test("computeUnlockedAmount matches Rust byte-for-byte across cliff, periodic, pause, and u64 max", () => {
  const s = makeSampleStream();
  // Exact vectors from programs/edge-escrow/src/streams.rs tests
  assert.equal(computeUnlockedAmount(s, 0n), 0n);
  assert.equal(computeUnlockedAmount(s, 1000n), 0n);
  assert.equal(computeUnlockedAmount(s, 1099n), 0n);
  assert.equal(computeUnlockedAmount(s, 1100n), 200n);
  assert.equal(computeUnlockedAmount(s, 1109n), 200n);
  assert.equal(computeUnlockedAmount(s, 1110n), 300n);
  assert.equal(computeUnlockedAmount(s, 1125n), 400n);
  assert.equal(computeUnlockedAmount(s, 1180n), 1000n);
  assert.equal(computeUnlockedAmount(s, 9999n), 1000n);
  assert.equal(computeEndTime(s), 1180n);
  assert.equal(computeVestedPct(s, 1125n), 40);

  // Paused stream freezes at pausedAt
  const paused = { ...s, status: STREAM_STATUS.PAUSED, pausedAt: 1120n };
  assert.equal(computeUnlockedAmount(paused, 1120n), 400n);
  assert.equal(computeUnlockedAmount(paused, 1500n), 400n);
  assert.equal(computeUnlockedAmount(paused, 9999n), 400n);

  // Resumed after 1000s pause
  const resumed = { ...s, status: STREAM_STATUS.ACTIVE, pausedAt: 0n, totalPausedSeconds: 1000n };
  assert.equal(computeUnlockedAmount(resumed, 2120n), 400n);
  assert.equal(computeUnlockedAmount(resumed, 2130n), 500n);
  assert.equal(computeUnlockedAmount(resumed, 2180n), 1000n);
  assert.equal(computeEndTime(resumed), 2180n);

  // Withdrawable respects withdrawnAmount and returns 0 on Cancelled/Completed
  assert.equal(computeWithdrawableAmount({ ...s, withdrawnAmount: 150n }, 1120n), 250n);
  assert.equal(computeWithdrawableAmount({ ...s, status: STREAM_STATUS.CANCELLED }, 9999n), 0n);
  assert.equal(computeWithdrawableAmount({ ...s, status: STREAM_STATUS.COMPLETED }, 9999n), 0n);

  // Overflow-safe u64::MAX / i64::MAX parity
  const maxStream = makeSampleStream({
    startTime: 0n,
    cliffTime: 0n,
    cliffAmount: 0xfffffffffffffffan,
    periodSeconds: 1n,
    amountPerPeriod: 0xffffffffffffffffn,
    depositedAmount: 0xffffffffffffffffn,
  });
  assert.equal(computeUnlockedAmount(maxStream, 0x7fffffffffffffffn), 0xffffffffffffffffn);
});

test("Instruction builders & decoders roundtrip Tags 3..=8 for native and SPL", () => {
  const programId = Keypair.generate().publicKey;
  const pqSender = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x02)).address;
  const pqRecipient = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x03)).address;
  const newRecipient = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x04)).address;
  const mint = Keypair.generate().publicKey;

  // Tag 3: CreateStream (native)
  const createNative = buildCreateStreamInstruction({
    programId,
    sender: pqSender,
    recipient: pqRecipient,
    streamId: 5n,
    startTime: 1700000000n,
    cliffTime: 1700086400n,
    cliffAmount: 250n,
    periodSeconds: 60n,
    amountPerPeriod: 25n,
    depositedAmount: 1000n,
    cancelableBySender: true,
    pausable: true,
    canTopup: true,
    name: "Payroll Q1",
  });
  assert.equal(createNative.isNative, true);
  assert.equal(createNative.instruction.keys.filter((k) => k.isSigner).length, 1);
  const d3 = decodeStreamInstruction(createNative.instruction.data);
  assert.equal(d3.tag, STREAM_TAGS.CREATE_STREAM);
  assert.equal(d3.streamId, 5n);
  assert.equal(d3.depositedAmount, 1000n);
  assert.equal(d3.cancelableBySender, true);
  assert.equal(d3.cancelableByRecipient, false);
  assert.equal(d3.pausable, true);
  assert.equal(d3.canTopup, true);
  assert.equal(d3.name, "Payroll Q1");

  // Tag 3: CreateStream (SPL)
  const createSpl = buildCreateStreamInstruction({
    programId,
    sender: pqSender,
    recipient: pqRecipient,
    mint,
    streamId: 6n,
    periodSeconds: 60n,
    amountPerPeriod: 10n,
    depositedAmount: 100n,
    flags: STREAM_FLAGS.ALL,
    name: "SPL Vesting",
  });
  assert.equal(createSpl.isNative, false);
  assert.equal(createSpl.instruction.keys.filter((k) => k.isSigner).length, 1);
  assert.ok(createSpl.vault.equals(deriveStreamVaultAta(mint, createSpl.streamPda)));

  // Tag 4: WithdrawStream
  const withdrawIx = buildWithdrawStreamInstruction({
    programId,
    recipient: pqRecipient,
    sender: pqSender,
    streamPda: createNative.streamPda,
    requestedAmount: 0n,
  });
  const d4 = decodeStreamInstruction(withdrawIx.data);
  assert.equal(d4.tag, STREAM_TAGS.WITHDRAW_STREAM);
  assert.equal(d4.requestedAmount, 0n);

  // Tag 5: CancelStream
  const cancelIx = buildCancelStreamInstruction({
    programId,
    authority: pqSender,
    sender: pqSender,
    recipient: pqRecipient,
    streamPda: createNative.streamPda,
  });
  assert.equal(decodeStreamInstruction(cancelIx.data).tag, STREAM_TAGS.CANCEL_STREAM);

  // Tag 6: TransferStream
  const transferIx = buildTransferStreamInstruction({
    programId,
    authority: pqRecipient,
    streamPda: createNative.streamPda,
    newRecipient,
  });
  const d6 = decodeStreamInstruction(transferIx.data);
  assert.equal(d6.tag, STREAM_TAGS.TRANSFER_STREAM);
  assert.equal(d6.newRecipient, newRecipient.toBase58());

  // Tag 7: TopupStream
  const topupIx = buildTopupStreamInstruction({
    programId,
    sender: pqSender,
    streamPda: createNative.streamPda,
    topupAmount: 500n,
  });
  const d7 = decodeStreamInstruction(topupIx.data);
  assert.equal(d7.tag, STREAM_TAGS.TOPUP_STREAM);
  assert.equal(d7.topupAmount, 500n);

  // Tag 8: TogglePauseStream
  const pauseIx = buildTogglePauseStreamInstruction({
    programId,
    sender: pqSender,
    streamPda: createNative.streamPda,
    pause: true,
  });
  assert.equal(decodeStreamInstruction(pauseIx.data).pause, true);
  assert.equal(decodeStreamInstruction(pauseIx.data).action, "pause");

  const resumeIx = buildTogglePauseStreamInstruction({
    programId,
    sender: pqSender,
    streamPda: createNative.streamPda,
    pause: false,
  });
  assert.equal(decodeStreamInstruction(resumeIx.data).pause, false);
  assert.equal(decodeStreamInstruction(resumeIx.data).action, "resume");
});

test("Real signed V2 1-signer ML-DSA-44 CreateStream tx fits <= 4,928 B wire limit", async () => {
  const programId = Keypair.generate().publicKey;
  const senderKp = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x10));
  const recipientKp = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x20));
  const mint = Keypair.generate().publicKey;

  const bench = measureStreamWireSizes({
    programId,
    senderSigner: senderKp,
    recipient: recipientKp.address,
    mint,
    name: "PQ Streamflow Launch Vesting",
    sign: true,
  });

  console.log("PQ_STREAMFLOW_WIRE_BENCH", JSON.stringify(bench));

  assert.equal(bench.nativeCreate.numRequiredSignatures, 1);
  assert.equal(bench.nativeCreate.signatureBytes, ML_DSA_44_TYPED_SIGNATURE_BYTES);
  assert.equal(bench.nativeCreate.fitsV2Limit, true);
  assert.ok(bench.nativeCreate.wireBytes <= V2_MAX_WIRE_BYTES);

  assert.equal(bench.splCreate.numRequiredSignatures, 1);
  assert.equal(bench.splCreate.fitsV2Limit, true);
  assert.ok(bench.splCreate.wireBytes <= V2_MAX_WIRE_BYTES);

  // Confirm upstream Streamflow's 2-signer requirement strictly exceeds V2 limit
  assert.ok(bench.upstreamStreamflowMinTwoSignerSigBytes > V2_MAX_WIRE_BYTES);
  assert.equal(bench.upstreamStreamflowMinTwoSignerSigBytes, 7468);

  // Also verify real max-64-byte-name signed transaction verifies under FIPS-204 ML-DSA-44
  const maxNameBuilt = buildCreateStreamInstruction({
    programId,
    sender: senderKp.address,
    recipient: recipientKp.address,
    streamId: 99n,
    periodSeconds: 60n,
    amountPerPeriod: 1000n,
    depositedAmount: 100_000n,
    flags: STREAM_FLAGS.ALL,
    name: "A".repeat(64),
  });
  const signedMax = measureStreamWireSizes({
    programId,
    senderSigner: senderKp,
    recipient: recipientKp.address,
    mint,
    name: "A".repeat(64),
    sign: true,
  });
  console.log("PQ_STREAMFLOW_MAX_NAME_WIRE_BYTES", signedMax.nativeCreate.wireBytes, signedMax.splCreate.wireBytes);
  assert.ok(signedMax.nativeCreate.wireBytes <= V2_MAX_WIRE_BYTES);
  assert.ok(signedMax.splCreate.wireBytes <= V2_MAX_WIRE_BYTES);
  assert.equal(maxNameBuilt.instruction.keys.filter((k) => k.isSigner).length, 1);

  // Verify the actual ML-DSA-44 signature on the compiled V2 message
  const { buildSignedV2Transaction } = await import("../src/pq.js");
  const signedMaxTx = buildSignedV2Transaction({
    feePayer: senderKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [maxNameBuilt.instruction],
    signers: [senderKp],
  });
  const msgBytes = signedMaxTx.messageBytes;
  const typedSig = signedMaxTx.wireBytes.subarray(msgBytes.length);
  assert.equal(typedSig.length, ML_DSA_44_TYPED_SIGNATURE_BYTES);
  assert.equal(verifyMlDsa44TypedSignature(msgBytes, senderKp.address, typedSig), true);
  assert.equal(verifyMlDsa44TypedSignature(msgBytes, recipientKp.address, typedSig), false);
});

test("Express router serves /spec, /address/:addr, /:streamPda, and /build/:action", async () => {
  const programId = Keypair.generate().publicKey;
  const sender = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x31)).address;
  const recipient = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x32)).address;
  const streamPda = deriveStreamPda(programId, sender, 77n);
  const rawAccount = encodeStreamAccount(
    makeSampleStream({ sender, recipient, streamId: 77n }),
  );

  const mockRpc = {
    async getAccountInfo(pk) {
      if (pk.equals(streamPda)) {
        return { owner: programId, data: rawAccount, lamports: 5_000_000 };
      }
      return null;
    },
    async getProgramAccounts(_pid, opts) {
      const hasSender = opts.filters.some(
        (f) => f.memcmp?.offset === 8 && f.memcmp.bytes === sender.toBase58(),
      );
      const hasRecipient = opts.filters.some(
        (f) => f.memcmp?.offset === 40 && f.memcmp.bytes === recipient.toBase58(),
      );
      if (hasSender || hasRecipient) {
        return [{ pubkey: streamPda, account: { owner: programId, data: rawAccount } }];
      }
      return [];
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    createStreamsRouter({
      rpc: mockRpc,
      programId: programId.toBase58(),
      now: () => 1125 * 1000,
    }),
  );
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    // /api/streams/spec
    const specRes = await fetch(`${base}/api/streams/spec`);
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.equal(spec.discriminator, "PQSTRM01");
    assert.equal(spec.accountSize, 261);
    assert.equal(spec.programId, programId.toBase58());
    assert.equal(spec.singleSignerSolvesStreamflow, true);

    // /api/streams/address/:address
    const addrRes = await fetch(`${base}/api/streams/address/${sender.toBase58()}`);
    assert.equal(addrRes.status, 200);
    const addrData = await addrRes.json();
    assert.equal(addrData.count, 1);
    assert.equal(addrData.streams[0].unlockedAmount, "400");
    assert.equal(addrData.streams[0].withdrawableAmount, "400");
    assert.equal(addrData.streams[0].vestedPct, 40);

    // /api/streams/:streamPda
    const oneRes = await fetch(`${base}/api/streams/${streamPda.toBase58()}`);
    assert.equal(oneRes.status, 200);
    const one = await oneRes.json();
    assert.equal(one.streamPda, streamPda.toBase58());
    assert.equal(one.unlockedAmount, "400");
    assert.equal(one.vault, deriveStreamVaultPda(programId, streamPda).toBase58());

    // /api/streams/:missing -> 404
    const missRes = await fetch(`${base}/api/streams/${Keypair.generate().publicKey.toBase58()}`);
    assert.equal(missRes.status, 404);

    // /api/streams/build/:action for all 7 actions
    const actions = [
      ["create", { sender: sender.toBase58(), recipient: recipient.toBase58(), streamId: "1", periodSeconds: "60", amountPerPeriod: "10", depositedAmount: "100", name: "API Test", pausable: true }],
      ["withdraw", { recipient: recipient.toBase58(), sender: sender.toBase58(), streamPda: streamPda.toBase58(), requestedAmount: "0" }],
      ["cancel", { authority: sender.toBase58(), sender: sender.toBase58(), recipient: recipient.toBase58(), streamPda: streamPda.toBase58() }],
      ["transfer", { authority: recipient.toBase58(), streamPda: streamPda.toBase58(), newRecipient: Keypair.generate().publicKey.toBase58() }],
      ["topup", { sender: sender.toBase58(), streamPda: streamPda.toBase58(), topupAmount: "50" }],
      ["pause", { sender: sender.toBase58(), streamPda: streamPda.toBase58() }],
      ["resume", { sender: sender.toBase58(), streamPda: streamPda.toBase58() }],
    ];
    for (const [action, body] of actions) {
      const r = await fetch(`${base}/api/streams/build/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, `action=${action} failed`);
      const json = await r.json();
      assert.equal(json.action, action);
      const decoded = decodeStreamInstruction(Buffer.from(json.instruction.dataBase64, "base64"));
      assert.equal(decoded.action, action);
      assert.equal(json.instruction.keys.filter((k) => k.isSigner).length, 1);
    }

    // Invalid action -> 400
    const badRes = await fetch(`${base}/api/streams/build/bogus`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("FLAG_AUTO_WITHDRAW, CrankWithdrawStream (Tag 9), bounty math, and findCrankableStreams", async () => {
  assert.equal(FLAG_AUTO_WITHDRAW, 64);
  assert.equal(STREAM_FLAGS.AUTO_WITHDRAW, 64);
  assert.equal(STREAM_FLAGS.ALL, 255);

  const programId = Keypair.generate().publicKey;
  const sender = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x41)).address;
  const recipient = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x42)).address;
  const cranker = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x43)).address;
  const mint = Keypair.generate().publicKey;

  // Encode/decode autoWithdraw flag in StreamAccount
  const s = makeSampleStream({
    sender,
    recipient,
    streamId: 10n,
    flags: FLAG_AUTO_WITHDRAW | STREAM_FLAGS.PAUSABLE,
    depositedAmount: 100_000_000_000n,
    cliffAmount: 50_000_000_000n,
    amountPerPeriod: 5_000_000_000n,
  });
  const decoded = decodeStreamAccount(encodeStreamAccount(s));
  assert.equal(decoded.autoWithdraw, true);
  assert.equal(decoded.pausable, true);
  assert.equal(decoded.canTopup, false);

  // Bounty math matches Rust: min(withdrawable / 1000, 10_000_000), 0 on self-crank / SPL
  assert.equal(computeCrankBounty(400n, { isNative: true, cranker, recipient }), 0n);
  assert.equal(computeCrankBounty(5_000_000_000n, { isNative: true, cranker, recipient }), 5_000_000n);
  assert.equal(
    computeCrankBounty(50_000_000_000n, { isNative: true, cranker, recipient }),
    MAX_CRANK_BOUNTY_LAMPORTS,
  );
  assert.equal(computeCrankBounty(50_000_000_000n, { isNative: true, cranker: recipient, recipient }), 0n);
  assert.equal(computeCrankBounty(50_000_000_000n, { isNative: false, cranker, recipient }), 0n);

  // Tag 9 native & SPL builders/decoders
  const streamPda = deriveStreamPda(programId, sender, 10n);
  const crankNative = buildCrankWithdrawStreamInstruction({
    programId,
    cranker,
    recipient,
    sender,
    streamPda,
  });
  assert.equal(crankNative.keys.filter((k) => k.isSigner).length, 1);
  assert.equal(decodeStreamInstruction(crankNative.data).tag, STREAM_TAGS.CRANK_WITHDRAW_STREAM);
  assert.equal(decodeStreamInstruction(crankNative.data).action, "crank");

  const crankSpl = buildCrankWithdrawStreamInstruction({
    programId,
    cranker,
    recipient,
    streamPda,
    mint,
  });
  assert.equal(crankSpl.keys.length, 7);
  assert.equal(crankSpl.keys[0].isSigner, true);

  // findCrankableStreams filters to ACTIVE + FLAG_AUTO_WITHDRAW + withdrawable > 0
  const crankableRaw = encodeStreamAccount(s);
  const noAutoRaw = encodeStreamAccount(makeSampleStream({ sender, recipient, streamId: 11n, flags: STREAM_FLAGS.PAUSABLE }));
  const pausedRaw = encodeStreamAccount(makeSampleStream({ sender, recipient, streamId: 12n, flags: FLAG_AUTO_WITHDRAW, status: STREAM_STATUS.PAUSED, pausedAt: 1120n }));
  const notVestedRaw = encodeStreamAccount(makeSampleStream({ sender, recipient, streamId: 13n, flags: FLAG_AUTO_WITHDRAW }));

  const mockRpc = {
    async getProgramAccounts() {
      return [
        { pubkey: deriveStreamPda(programId, sender, 10n), account: { data: crankableRaw } },
        { pubkey: deriveStreamPda(programId, sender, 11n), account: { data: noAutoRaw } },
        { pubkey: deriveStreamPda(programId, sender, 12n), account: { data: pausedRaw } },
        { pubkey: deriveStreamPda(programId, sender, 13n), account: { data: notVestedRaw } },
      ];
    },
  };
  // At 1125, stream 10 has cliff 50B + 2*5B = 60B withdrawable; stream 13 also vested at 1125!
  const found = await findCrankableStreams(mockRpc, programId, 1125n);
  assert.equal(found.length, 2);
  assert.equal(found[0].streamId, "10");
  assert.equal(found[0].estimatedCrankBounty, MAX_CRANK_BOUNTY_LAMPORTS.toString());
  assert.equal(found[1].streamId, "13");
  assert.equal(found[1].estimatedCrankBounty, "0");

  // At 1050 (before cliff), zero crankable
  assert.equal((await findCrankableStreams(mockRpc, programId, 1050n)).length, 0);
});

test("Batch payroll buildBatchCreateStreamInstructions shares defaults and totals", () => {
  const programId = Keypair.generate().publicKey;
  const sender = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x50)).address;
  const r1 = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x51)).address;
  const r2 = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x52)).address;

  const batch = buildBatchCreateStreamInstructions({
    programId,
    sender,
    defaults: {
      periodSeconds: 86400n,
      flags: FLAG_AUTO_WITHDRAW | STREAM_FLAGS.CANCEL_SENDER,
      name: "Monthly Payroll",
    },
    streams: [
      { streamId: 1n, recipient: r1, amountPerPeriod: 1000n, depositedAmount: 30000n },
      { streamId: 2n, recipient: r2, amountPerPeriod: 2000n, depositedAmount: 60000n },
    ],
  });
  assert.equal(batch.count, 2);
  assert.equal(batch.totalDeposited, 90000n);
  assert.equal(batch.items[0].instruction.keys.filter((k) => k.isSigner).length, 1);
  assert.equal(decodeStreamInstruction(batch.items[0].instruction.data).autoWithdraw, true);
  assert.equal(decodeStreamInstruction(batch.items[1].instruction.data).depositedAmount, 60000n);
});

test("DistributorAccount (184 B), ClaimStatus (64 B), PDAs, and JS<->Rust Merkle root parity", () => {
  assert.equal(DISTRIBUTOR_ACCOUNT_SIZE, 184);
  assert.equal(CLAIM_STATUS_ACCOUNT_SIZE, 64);
  assert.equal(AIRDROP_LEAF_PREFIX.toString("utf8"), "PQSOL_AIRDROP_LEAF_V1");
  assert.equal(AIRDROP_NODE_PREFIX.toString("utf8"), "PQSOL_AIRDROP_NODE_V1");

  const programId = new PublicKey(Buffer.alloc(32, 9));
  const creator = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x60)).address;
  const distPda = deriveAirdropPda(programId, creator, 42n);
  assert.ok(
    distPda.equals(
      PublicKey.findProgramAddressSync(
        [Buffer.from("pq-airdrop"), creator.toBuffer(), u64le(42n)],
        programId,
      )[0],
    ),
  );
  const vaultPda = deriveAirdropVaultPda(programId, distPda);
  assert.ok(
    vaultPda.equals(
      PublicKey.findProgramAddressSync(
        [Buffer.from("pq-airdrop-vault"), distPda.toBuffer()],
        programId,
      )[0],
    ),
  );
  const claimPda = deriveClaimStatusPda(programId, distPda, 7n);
  assert.ok(
    claimPda.equals(
      PublicKey.findProgramAddressSync(
        [Buffer.from("pq-airdrop-claim"), distPda.toBuffer(), u64le(7n)],
        programId,
      )[0],
    ),
  );

  // Exact JS <-> Rust cross-language test vector (asserted verbatim in airdrop.rs!)
  const c1 = new PublicKey(Buffer.alloc(32, 1));
  const c2 = new PublicKey(Buffer.alloc(32, 2));
  const c3 = new PublicKey(Buffer.alloc(32, 3));
  const tree = buildAirdropMerkleTree([
    { index: 0, claimant: c1, amount: 250 },
    { index: 1, claimant: c2, amount: 350 },
    { index: 2, claimant: c3, amount: 400 },
  ]);
  assert.equal(
    computeAirdropLeafHash(0, c1, 250).toString("hex"),
    "7d3a70fa624ab50f622a8fac735ba4a33fe3dbe40a7a7474811c6ff35182c576",
  );
  assert.equal(
    tree.rootHex,
    "093ed0145149f8175f3e515f9e5439ca796467bae775c4a42779b93320cf3cbe",
  );
  assert.equal(tree.totalAmount, 1000n);
  assert.equal(tree.numNodes, 3);

  for (const p of tree.proofs) {
    assert.equal(
      verifyAirdropMerkleProof({
        root: tree.root,
        index: p.index,
        claimant: p.claimant,
        amount: p.amount,
        proof: p.proof,
      }),
      true,
    );
  }
  // Tampered amount / wrong claimant / wrong index rejected
  assert.equal(
    verifyAirdropMerkleProof({ root: tree.root, index: 0, claimant: c1, amount: 251, proof: tree.proofs[0].proof }),
    false,
  );
  assert.equal(
    verifyAirdropMerkleProof({ root: tree.root, index: 0, claimant: c2, amount: 250, proof: tree.proofs[0].proof }),
    false,
  );
  assert.equal(
    verifyAirdropMerkleProof({ root: tree.root, index: 1, claimant: c1, amount: 250, proof: tree.proofs[0].proof }),
    false,
  );

  // DistributorAccount & ClaimStatus roundtrip
  const distBuf = encodeDistributorAccount({
    creator,
    mint: NATIVE_MINT,
    distributorId: 42n,
    merkleRoot: tree.root,
    maxTotalClaim: 1000n,
    totalClaimed: 250n,
    maxNumNodes: 3n,
    numNodesClaimed: 1n,
    startTs: 1000n,
    endTs: 2000n,
    clawbackTs: 2500n,
    clawedBack: false,
    bump: 254,
    vaultBump: 253,
  });
  assert.equal(distBuf.length, 184);
  const distDecoded = decodeDistributorAccount(distBuf);
  assert.equal(distDecoded.merkleRootHex, tree.rootHex);
  assert.equal(distDecoded.totalClaimed, 250n);
  assert.equal(distDecoded.isNative, true);

  const csBuf = encodeClaimStatus({ distributor: distPda, index: 0n, amount: 250n, claimedAt: 1500n });
  assert.equal(csBuf.length, 64);
  const csDecoded = decodeClaimStatus(csBuf);
  assert.equal(csDecoded.distributor, distPda.toBase58());
  assert.equal(csDecoded.amount, 250n);
});

test("Real signed V2 1-signer ML-DSA-44 16-depth & 20-depth ClaimAirdrop fit <= 4,928 B", async () => {
  const { buildSignedV2Transaction } = await import("../src/pq.js");
  const programId = Keypair.generate().publicKey;
  const creatorKp = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x70));
  const claimantKp = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x71));
  const mint = Keypair.generate().publicKey;

  const dist = buildCreateAirdropInstruction({
    programId,
    creator: creatorKp.address,
    mint: NATIVE_MINT,
    distributorId: 1n,
    merkleRoot: Buffer.alloc(32, 0xaa),
    maxTotalClaim: 1_000_000n,
    maxNumNodes: 65536n,
    startTs: 1000n,
    endTs: 2000n,
    clawbackTs: 3000n,
  });
  const distTx = buildSignedV2Transaction({
    feePayer: creatorKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [dist.instruction],
    signers: [creatorKp],
  });
  assert.ok(distTx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  // 16-depth Merkle proof (65,536 recipients, 512 B proof)
  const proof16 = Array.from({ length: 16 }, (_, i) => Buffer.alloc(32, i + 1));
  const claim16Native = buildClaimAirdropInstruction({
    programId,
    claimant: claimantKp.address,
    distributorPda: dist.distributorPda,
    mint: NATIVE_MINT,
    index: 42n,
    amount: 500n,
    proof: proof16,
  });
  const claim16NativeTx = buildSignedV2Transaction({
    feePayer: claimantKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [claim16Native.instruction],
    signers: [claimantKp],
  });
  assert.equal(claim16Native.instruction.keys.filter((k) => k.isSigner).length, 1);
  assert.ok(claim16NativeTx.wireBytes.length <= V2_MAX_WIRE_BYTES);
  const msgBytes = claim16NativeTx.messageBytes;
  const typedSig = claim16NativeTx.wireBytes.subarray(msgBytes.length);
  assert.equal(verifyMlDsa44TypedSignature(msgBytes, claimantKp.address, typedSig), true);

  // 16-depth SPL ClaimAirdrop
  const claim16Spl = buildClaimAirdropInstruction({
    programId,
    claimant: claimantKp.address,
    distributorPda: dist.distributorPda,
    mint,
    index: 42n,
    amount: 500n,
    proof: proof16,
  });
  const claim16SplTx = buildSignedV2Transaction({
    feePayer: claimantKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [claim16Spl.instruction],
    signers: [claimantKp],
  });
  assert.ok(claim16SplTx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  // 20-depth max Merkle proof (1,048,576 recipients, 640 B proof)
  const proof20 = Array.from({ length: MAX_PROOF_DEPTH }, (_, i) => Buffer.alloc(32, i + 1));
  const claim20Spl = buildClaimAirdropInstruction({
    programId,
    claimant: claimantKp.address,
    distributorPda: dist.distributorPda,
    mint,
    index: 999999n,
    amount: 500n,
    proof: proof20,
  });
  const claim20SplTx = buildSignedV2Transaction({
    feePayer: claimantKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [claim20Spl.instruction],
    signers: [claimantKp],
  });
  assert.ok(claim20SplTx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  // 21-depth proof rejected
  assert.throws(
    () =>
      buildClaimAirdropInstruction({
        programId,
        claimant: claimantKp.address,
        distributorPda: dist.distributorPda,
        index: 0n,
        amount: 1n,
        proof: Array.from({ length: MAX_PROOF_DEPTH + 1 }, () => Buffer.alloc(32, 1)),
      }),
    /20/,
  );

  // ClawbackAirdrop wire size
  const clawback = buildClawbackAirdropInstruction({
    programId,
    creator: creatorKp.address,
    distributorPda: dist.distributorPda,
  });
  const clawbackTx = buildSignedV2Transaction({
    feePayer: creatorKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [clawback.instruction],
    signers: [creatorKp],
  });
  assert.ok(clawbackTx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  // CrankWithdrawStream wire size
  const crank = buildCrankWithdrawStreamInstruction({
    programId,
    cranker: creatorKp.address,
    recipient: claimantKp.address,
    sender: creatorKp.address,
    streamPda: deriveStreamPda(programId, creatorKp.address, 1n),
  });
  const crankTx = buildSignedV2Transaction({
    feePayer: creatorKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [crank],
    signers: [creatorKp],
  });
  assert.ok(crankTx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  console.log(
    "PQ_AIRDROP_CRANK_WIRE_BYTES",
    JSON.stringify({
      v2MaxWireBytes: V2_MAX_WIRE_BYTES,
      createAirdropNative: distTx.wireBytes.length,
      claim16Native: claim16NativeTx.wireBytes.length,
      claim16Spl: claim16SplTx.wireBytes.length,
      claim20Spl: claim20SplTx.wireBytes.length,
      clawbackNative: clawbackTx.wireBytes.length,
      crankNative: crankTx.wireBytes.length,
    }),
  );
});

test("Express router serves /crankable, /airdrops, /airdrops/:pda, /airdrops/build-tree, /airdrops/build/:action, and /build/crank", async () => {
  const programId = Keypair.generate().publicKey;
  const creator = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x80)).address;
  const claimant1 = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x81)).address;
  const claimant2 = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x82)).address;
  const distPda = deriveAirdropPda(programId, creator, 99n);
  const streamPda = deriveStreamPda(programId, creator, 5n);

  const tree = buildAirdropMerkleTree([
    { claimant: claimant1, amount: 400 },
    { claimant: claimant2, amount: 600 },
  ]);
  const distRaw = encodeDistributorAccount({
    creator,
    mint: NATIVE_MINT,
    distributorId: 99n,
    merkleRoot: tree.root,
    maxTotalClaim: 1000n,
    totalClaimed: 400n,
    maxNumNodes: 2n,
    numNodesClaimed: 1n,
    startTs: 1000n,
    endTs: 2000n,
    clawbackTs: 2500n,
    clawedBack: false,
    bump: 254,
    vaultBump: 253,
  });
  const crankStreamRaw = encodeStreamAccount(
    makeSampleStream({
      sender: creator,
      recipient: claimant1,
      streamId: 5n,
      flags: FLAG_AUTO_WITHDRAW,
      depositedAmount: 10_000_000_000n,
      cliffAmount: 5_000_000_000n,
    }),
  );

  const mockRpc = {
    async getAccountInfo(pk) {
      if (pk.equals(distPda)) return { owner: programId, data: distRaw, lamports: 1_000_000 };
      if (pk.equals(streamPda)) return { owner: programId, data: crankStreamRaw, lamports: 5_000_000 };
      return null;
    },
    async getProgramAccounts(_pid, opts) {
      const ds = opts.filters.find((f) => f.dataSize)?.dataSize;
      if (ds === DISTRIBUTOR_ACCOUNT_SIZE) {
        return [{ pubkey: distPda, account: { owner: programId, data: distRaw } }];
      }
      if (ds === STREAM_ACCOUNT_SIZE) {
        return [{ pubkey: streamPda, account: { owner: programId, data: crankStreamRaw } }];
      }
      return [];
    },
  };

  const app = express();
  app.use(express.json());
  app.use(createStreamsRouter({ rpc: mockRpc, programId: programId.toBase58(), now: () => 1500 * 1000 }));
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    // GET /api/streams/crankable
    const crankRes = await fetch(`${base}/api/streams/crankable`);
    assert.equal(crankRes.status, 200);
    const crankJson = await crankRes.json();
    assert.equal(crankJson.count, 1);
    assert.equal(crankJson.streams[0].streamPda, streamPda.toBase58());
    assert.equal(crankJson.streams[0].autoWithdraw, true);

    // GET /api/streams/airdrops
    const listRes = await fetch(`${base}/api/streams/airdrops`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.count, 1);
    assert.equal(listJson.airdrops[0].distributorPda, distPda.toBase58());
    assert.equal(listJson.airdrops[0].claimedPct, 40);
    assert.equal(listJson.airdrops[0].canClawback, false);
    assert.equal(listJson.airdrops[0].isActive, true);

    // GET /api/streams/airdrops/:pda
    const oneRes = await fetch(`${base}/api/streams/airdrops/${distPda.toBase58()}`);
    assert.equal(oneRes.status, 200);
    const oneJson = await oneRes.json();
    assert.equal(oneJson.merkleRootHex, tree.rootHex);
    assert.equal(oneJson.remainingAmount, "600");

    // GET /api/streams/airdrops/:missing -> 404
    const missRes = await fetch(`${base}/api/streams/airdrops/${Keypair.generate().publicKey.toBase58()}`);
    assert.equal(missRes.status, 404);

    // POST /api/streams/airdrops/build-tree
    const treeRes = await fetch(`${base}/api/streams/airdrops/build-tree`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entries: [
          { claimant: claimant1.toBase58(), amount: "400" },
          { claimant: claimant2.toBase58(), amount: "600" },
        ],
      }),
    });
    assert.equal(treeRes.status, 200);
    const treeJson = await treeRes.json();
    assert.equal(treeJson.rootHex, tree.rootHex);
    assert.equal(treeJson.totalAmount, "1000");
    assert.equal(treeJson.proofs.length, 2);

    // POST /api/streams/airdrops/build/:action (create, claim, clawback)
    const createRes = await fetch(`${base}/api/streams/airdrops/build/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        creator: creator.toBase58(),
        distributorId: "99",
        merkleRoot: treeJson.rootHex,
        maxTotalClaim: "1000",
        maxNumNodes: "2",
        startTs: "1000",
        endTs: "2000",
        clawbackTs: "2500",
      }),
    });
    assert.equal(createRes.status, 200);
    const createJson = await createRes.json();
    assert.equal(createJson.distributorPda, distPda.toBase58());
    assert.equal(
      decodeStreamInstruction(Buffer.from(createJson.instruction.dataBase64, "base64")).tag,
      STREAM_TAGS.CREATE_AIRDROP,
    );

    const claimRes = await fetch(`${base}/api/streams/airdrops/build/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        claimant: claimant1.toBase58(),
        distributorPda: distPda.toBase58(),
        index: treeJson.proofs[0].index,
        amount: treeJson.proofs[0].amount,
        proof: treeJson.proofs[0].proofHex,
      }),
    });
    assert.equal(claimRes.status, 200);
    const claimJson = await claimRes.json();
    assert.equal(
      decodeStreamInstruction(Buffer.from(claimJson.instruction.dataBase64, "base64")).tag,
      STREAM_TAGS.CLAIM_AIRDROP,
    );

    const cbRes = await fetch(`${base}/api/streams/airdrops/build/clawback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        creator: creator.toBase58(),
        distributorPda: distPda.toBase58(),
      }),
    });
    assert.equal(cbRes.status, 200);
    const cbJson = await cbRes.json();
    assert.equal(
      decodeStreamInstruction(Buffer.from(cbJson.instruction.dataBase64, "base64")).tag,
      STREAM_TAGS.CLAWBACK_AIRDROP,
    );

    // Invalid airdrop action -> 400
    const badDropRes = await fetch(`${base}/api/streams/airdrops/build/nope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(badDropRes.status, 400);

    // POST /api/streams/build/crank
    const bCrankRes = await fetch(`${base}/api/streams/build/crank`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cranker: claimant2.toBase58(),
        recipient: claimant1.toBase58(),
        sender: creator.toBase58(),
        streamPda: streamPda.toBase58(),
      }),
    });
    assert.equal(bCrankRes.status, 200);
    const bCrankJson = await bCrankRes.json();
    assert.equal(bCrankJson.action, "crank");
    assert.equal(
      decodeStreamInstruction(Buffer.from(bCrankJson.instruction.dataBase64, "base64")).tag,
      STREAM_TAGS.CRANK_WITHDRAW_STREAM,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("UpdateStreamRate (Tag 13) and Vested Merkle Airdrops (Tags 14..=15) encode, decode, wire sizes, and routes", async () => {
  const { buildSignedV2Transaction } = await import("../src/pq.js");
  assert.equal(FLAG_CAN_UPDATE_RATE, 128);
  assert.equal(VESTED_DISTRIBUTOR_SIZE, 208);
  assert.equal(VESTED_DISTRIBUTOR_DISC.toString("ascii"), "PQVDRP01");

  const programId = Keypair.generate().publicKey;
  const senderKp = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x90));
  const claimantKp = deriveMlDsa44Keypair(new Uint8Array(32).fill(0x91));
  const streamPda = deriveStreamPda(programId, senderKp.address, 44n);
  const distPda = deriveAirdropPda(programId, senderKp.address, 88n);
  const vDistPda = deriveAirdropPda(programId, senderKp.address, 89n);
  const mint = Keypair.generate().publicKey;

  // Tag 13: UpdateStreamRate
  const updateIx = buildUpdateStreamRateInstruction({
    programId,
    sender: senderKp.address,
    streamPda,
    newAmountPerPeriod: 250n,
    newPeriodSeconds: 60n,
  });
  const d13 = decodeStreamInstruction(updateIx.data);
  assert.equal(d13.tag, STREAM_TAGS.UPDATE_STREAM_RATE);
  assert.equal(d13.action, "update-rate");
  assert.equal(d13.newAmountPerPeriod, 250n);
  assert.equal(d13.newPeriodSeconds, 60n);
  const updateTx = buildSignedV2Transaction({
    feePayer: senderKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [updateIx],
    signers: [senderKp],
  });
  assert.ok(updateTx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  // VestedDistributorAccount (208 B) roundtrip & computeVestedAirdropClaimable parity
  const tree = buildAirdropMerkleTree([{ claimant: claimantKp.address, amount: 1000 }]);
  const vRaw = encodeVestedDistributorAccount({
    creator: senderKp.address,
    mint: NATIVE_MINT,
    distributorId: 89n,
    merkleRoot: tree.root,
    maxTotalClaim: 1000n,
    totalClaimed: 250n,
    maxNumNodes: 1n,
    numNodesClaimed: 1n,
    startTs: 1000n,
    endTs: 5000n,
    clawbackTs: 5500n,
    clawedBack: false,
    bump: 254,
    vaultBump: 253,
    unlockStartTs: 1000n,
    unlockEndTs: 2000n,
    unlockCliffBps: 2500,
  });
  assert.equal(vRaw.length, 208);
  const vDecoded = decodeVestedDistributorAccount(vRaw);
  assert.equal(vDecoded.vested, true);
  assert.equal(vDecoded.unlockCliffBps, 2500);
  assert.equal(decodeAnyDistributorAccount(vRaw).vested, true);

  assert.deepEqual(
    computeVestedAirdropClaimable({ totalAllocation: 1000n, unlockStartTs: 1000n, unlockEndTs: 2000n, unlockCliffBps: 2500, alreadyClaimed: 0n, nowUnix: 999n }),
    { vestedTotal: 0n, claimable: 0n },
  );
  assert.deepEqual(
    computeVestedAirdropClaimable({ totalAllocation: 1000n, unlockStartTs: 1000n, unlockEndTs: 2000n, unlockCliffBps: 2500, alreadyClaimed: 0n, nowUnix: 1000n }),
    { vestedTotal: 250n, claimable: 250n },
  );
  assert.deepEqual(
    computeVestedAirdropClaimable({ totalAllocation: 1000n, unlockStartTs: 1000n, unlockEndTs: 2000n, unlockCliffBps: 2500, alreadyClaimed: 250n, nowUnix: 1500n }),
    { vestedTotal: 625n, claimable: 375n },
  );
  assert.deepEqual(
    computeVestedAirdropClaimable({ totalAllocation: 1000n, unlockStartTs: 1000n, unlockEndTs: 2000n, unlockCliffBps: 2500, alreadyClaimed: 625n, nowUnix: 2000n }),
    { vestedTotal: 1000n, claimable: 375n },
  );

  // Tag 14: CreateVestedAirdrop + Tag 15: ClaimVestedAirdrop (16-depth & 20-depth SPL wire sizes)
  const createVested = buildCreateVestedAirdropInstruction({
    programId,
    creator: senderKp.address,
    mint: NATIVE_MINT,
    distributorId: 89n,
    merkleRoot: tree.root,
    maxTotalClaim: 1000n,
    maxNumNodes: 1n,
    startTs: 1000n,
    endTs: 5000n,
    clawbackTs: 5500n,
    unlockStartTs: 1000n,
    unlockEndTs: 2000n,
    unlockCliffBps: 2500,
  });
  assert.equal(decodeStreamInstruction(createVested.instruction.data).tag, STREAM_TAGS.CREATE_VESTED_AIRDROP);
  const createVestedTx = buildSignedV2Transaction({
    feePayer: senderKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [createVested.instruction],
    signers: [senderKp],
  });
  assert.ok(createVestedTx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  const proof16 = Array.from({ length: 16 }, (_, i) => Buffer.alloc(32, i + 1));
  const claimVested16 = buildClaimVestedAirdropInstruction({
    programId,
    claimant: claimantKp.address,
    distributorPda: vDistPda,
    mint,
    index: 0n,
    totalAllocation: 1000n,
    proof: proof16,
  });
  assert.equal(decodeStreamInstruction(claimVested16.instruction.data).tag, STREAM_TAGS.CLAIM_VESTED_AIRDROP);
  const claimVested16Tx = buildSignedV2Transaction({
    feePayer: claimantKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [claimVested16.instruction],
    signers: [claimantKp],
  });
  assert.ok(claimVested16Tx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  const proof20 = Array.from({ length: 20 }, (_, i) => Buffer.alloc(32, i + 1));
  const claimVested20 = buildClaimVestedAirdropInstruction({
    programId,
    claimant: claimantKp.address,
    distributorPda: vDistPda,
    mint,
    index: 0n,
    totalAllocation: 1000n,
    proof: proof20,
  });
  const claimVested20Tx = buildSignedV2Transaction({
    feePayer: claimantKp.address,
    recentBlockhash: Buffer.alloc(32, 0x42),
    instructions: [claimVested20.instruction],
    signers: [claimantKp],
  });
  assert.ok(claimVested20Tx.wireBytes.length <= V2_MAX_WIRE_BYTES);

  console.log(
    "PQ_ITEM3_WIRE_BYTES",
    JSON.stringify({
      v2MaxWireBytes: V2_MAX_WIRE_BYTES,
      updateStreamRate: updateTx.wireBytes.length,
      createVestedAirdropNative: createVestedTx.wireBytes.length,
      claimVested16Spl: claimVested16Tx.wireBytes.length,
      claimVested20Spl: claimVested20Tx.wireBytes.length,
    }),
  );

  // Express routes: list BOTH PQADRP01 + PQVDRP01, GET /:pda, POST update-rate / create-vested / claim-vested
  const instantRaw = encodeDistributorAccount({
    creator: senderKp.address,
    mint: NATIVE_MINT,
    distributorId: 88n,
    merkleRoot: tree.root,
    maxTotalClaim: 500n,
    totalClaimed: 0n,
    maxNumNodes: 1n,
    numNodesClaimed: 0n,
    startTs: 1000n,
    endTs: 2000n,
    clawbackTs: 2500n,
    clawedBack: false,
    bump: 254,
    vaultBump: 253,
  });
  const mockRpc = {
    async getAccountInfo(pk) {
      if (pk.equals(vDistPda)) return { owner: programId, data: vRaw, lamports: 1_000_000 };
      if (pk.equals(distPda)) return { owner: programId, data: instantRaw, lamports: 1_000_000 };
      return null;
    },
    async getProgramAccounts(_pid, opts) {
      const ds = opts.filters.find((f) => f.dataSize)?.dataSize;
      if (ds === 184) return [{ pubkey: distPda, account: { owner: programId, data: instantRaw } }];
      if (ds === 208) return [{ pubkey: vDistPda, account: { owner: programId, data: vRaw } }];
      return [];
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createStreamsRouter({ rpc: mockRpc, programId: programId.toBase58(), now: () => 1500 * 1000 }));
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const list = await (await fetch(`${base}/api/streams/airdrops`)).json();
    assert.equal(list.count, 2);
    const byPda = new Map(list.airdrops.map((a) => [a.distributorPda, a]));
    assert.equal(byPda.get(distPda.toBase58()).vested, false);
    assert.equal(byPda.get(vDistPda.toBase58()).vested, true);
    assert.equal(byPda.get(vDistPda.toBase58()).unlockCliffBps, 2500);

    const oneVested = await (await fetch(`${base}/api/streams/airdrops/${vDistPda.toBase58()}`)).json();
    assert.equal(oneVested.vested, true);
    assert.equal(oneVested.unlockStartTs, 1000);
    assert.equal(oneVested.unlockEndTs, 2000);

    const rRate = await fetch(`${base}/api/streams/build/update-rate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sender: senderKp.address.toBase58(), streamPda: streamPda.toBase58(), newAmountPerPeriod: "250", newPeriodSeconds: "60" }),
    });
    assert.equal(rRate.status, 200);
    assert.equal((await rRate.json()).action, "update-rate");

    const rCV = await fetch(`${base}/api/streams/airdrops/build/create-vested`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        creator: senderKp.address.toBase58(),
        distributorId: "89",
        merkleRoot: tree.rootHex,
        maxTotalClaim: "1000",
        maxNumNodes: "1",
        startTs: "1000",
        endTs: "5000",
        clawbackTs: "5500",
        unlockStartTs: "1000",
        unlockEndTs: "2000",
        unlockCliffBps: 2500,
      }),
    });
    assert.equal(rCV.status, 200);
    assert.equal((await rCV.json()).action, "create-vested");

    const rClV = await fetch(`${base}/api/streams/airdrops/build/claim-vested`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        claimant: claimantKp.address.toBase58(),
        distributorPda: vDistPda.toBase58(),
        index: "0",
        totalAllocation: "1000",
        proof: tree.proofs[0].proofHex,
      }),
    });
    assert.equal(rClV.status, 200);
    assert.equal((await rClV.json()).action, "claim-vested");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
