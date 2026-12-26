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
  NATIVE_MINT,
  STREAM_ACCOUNT_SIZE,
  STREAM_DISCRIMINATOR,
  STREAM_FLAGS,
  STREAM_STATUS,
  STREAM_TAGS,
  V2_MAX_WIRE_BYTES,
  buildCancelStreamInstruction,
  buildCreateStreamInstruction,
  buildTogglePauseStreamInstruction,
  buildTopupStreamInstruction,
  buildTransferStreamInstruction,
  buildWithdrawStreamInstruction,
  computeEndTime,
  computeUnlockedAmount,
  computeVestedPct,
  computeWithdrawableAmount,
  createStreamsRouter,
  decodeStreamAccount,
  decodeStreamInstruction,
  deriveStreamPda,
  deriveStreamVaultAta,
  deriveStreamVaultPda,
  encodeStreamAccount,
  measureStreamWireSizes,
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
  const badFlags = Buffer.from(raw);
  badFlags[176] = 64;
  assert.throws(() => decodeStreamAccount(badFlags), /flag/i);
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
