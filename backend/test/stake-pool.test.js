import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { Keypair, PublicKey } from "@solana/web3.js";
import { deriveMlDsa44Keypair } from "../src/pq.js";
import {
  CONFIG_SIZE,
  DISC_CONFIG,
  DISC_TICKET,
  MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
  RATE_SCALE_E9,
  TAG_CLAIM_UNSTAKE,
  TAG_DEPOSIT_PQSOL,
  TAG_INIT_POOL,
  TAG_INJECT_REWARDS,
  TAG_ORDER_UNSTAKE,
  TAG_ROTATE_MANAGER,
  TAG_UPDATE_CONFIG,
  TAG_WITHDRAW_INSTANT,
  TICKET_SIZE,
  applyFeeBpsCeil,
  buildClaimUnstakeIx,
  buildDepositPqsolIx,
  buildInitPoolIx,
  buildInjectRewardsIx,
  buildOrderUnstakeIx,
  buildRotateManagerIx,
  buildUpdateConfigIx,
  buildWithdrawInstantIx,
  calcLamportsWithdrawAmount,
  calcPoolTokensForDeposit,
  createStakePoolRouter,
  decodeStakePoolConfig,
  decodeStakePoolInstruction,
  decodeUnstakeTicket,
  deriveReserveVaultPda,
  deriveStPqsolMintPda,
  deriveStakePoolConfigPda,
  deriveUnstakeTicketPda,
  exchangeRateE9,
  measureStakePoolWireSizes,
  quoteDeposit,
  quoteWithdraw,
} from "../src/stake-pool.js";

function pqSigner(seedByte) {
  return deriveMlDsa44Keypair(
    Uint8Array.from({ length: 32 }, (_, i) => (seedByte + i) & 0xff),
  );
}

function encodeFakeConfig({
  manager,
  poolMint,
  reserveVault,
  feeAccount,
  totalLamports,
  poolTokenSupply,
  totalRewardsInjected = 0n,
  depositFeeBps = 0,
  withdrawalFeeBps = 10,
  lastUpdateEpoch = 42n,
  paused = 0,
  configBump = 254,
  mintBump = 253,
  reserveBump = 252,
}) {
  const buf = Buffer.alloc(CONFIG_SIZE);
  DISC_CONFIG.copy(buf, 0);
  manager.toBuffer().copy(buf, 8);
  poolMint.toBuffer().copy(buf, 40);
  reserveVault.toBuffer().copy(buf, 72);
  feeAccount.toBuffer().copy(buf, 104);
  buf.writeBigUInt64LE(BigInt(totalLamports), 136);
  buf.writeBigUInt64LE(BigInt(poolTokenSupply), 144);
  buf.writeBigUInt64LE(BigInt(totalRewardsInjected), 152);
  buf.writeUInt16LE(depositFeeBps, 160);
  buf.writeUInt16LE(withdrawalFeeBps, 162);
  buf.writeBigUInt64LE(BigInt(lastUpdateEpoch), 164);
  buf[172] = paused;
  buf[173] = configBump;
  buf[174] = mintBump;
  buf[175] = reserveBump;
  return buf;
}

function encodeFakeTicket({
  owner,
  ticketId,
  lamportsAmount,
  createdEpoch,
  claimableEpoch,
  bump = 251,
}) {
  const buf = Buffer.alloc(TICKET_SIZE);
  DISC_TICKET.copy(buf, 0);
  owner.toBuffer().copy(buf, 8);
  buf.writeBigUInt64LE(BigInt(ticketId), 40);
  buf.writeBigUInt64LE(BigInt(lamportsAmount), 48);
  buf.writeBigUInt64LE(BigInt(createdEpoch), 56);
  buf.writeBigUInt64LE(BigInt(claimableEpoch), 64);
  buf[72] = bump;
  return buf;
}

async function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("PDA derivation matches canonical seeds and supports off-curve ML-DSA-44 owners", () => {
  const programId = Keypair.generate().publicKey;
  const pqOwner = pqSigner(11);
  assert.equal(PublicKey.isOnCurve(pqOwner.address.toBytes()), false);

  const [cfg] = deriveStakePoolConfigPda(programId);
  const [mint] = deriveStPqsolMintPda(programId);
  const [reserve] = deriveReserveVaultPda(programId);
  const [ticket1] = deriveUnstakeTicketPda(programId, pqOwner.address, 1n);
  const [ticket2] = deriveUnstakeTicketPda(programId, pqOwner.address, 2n);

  assert.notEqual(cfg.toBase58(), mint.toBase58());
  assert.notEqual(mint.toBase58(), reserve.toBase58());
  assert.notEqual(ticket1.toBase58(), ticket2.toBase58());

  const [expectedTicket1] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("pq-stake-pool"),
      Buffer.from("ticket"),
      pqOwner.address.toBuffer(),
      Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]),
    ],
    programId,
  );
  assert.equal(ticket1.toBase58(), expectedTicket1.toBase58());
});

test("math matches Rust SPL Stake Pool u128 rounding and ceiling fee byte-for-byte", () => {
  assert.equal(exchangeRateE9(0n, 0n), RATE_SCALE_E9);
  assert.equal(calcPoolTokensForDeposit(100_000_000_000n, 0n, 0n), 100_000_000_000n);
  assert.equal(calcLamportsWithdrawAmount(100n, 100n, 0n), 0n);

  // After 25 PQSOL rewards injected on 100 PQSOL pool -> 1.25x rate
  assert.equal(exchangeRateE9(125_000_000_000n, 100_000_000_000n), 1_250_000_000n);
  const d = quoteDeposit({
    lamportsIn: 25_000_000_000n,
    totalLamports: 125_000_000_000n,
    poolTokenSupply: 100_000_000_000n,
    depositFeeBps: 0,
  });
  assert.equal(d.grossPoolTokens, 20_000_000_000n);
  assert.equal(d.feePoolTokens, 0n);
  assert.equal(d.netPoolTokens, 20_000_000_000n);

  // Ceiling fee rounds strictly in favor of the pool
  assert.equal(applyFeeBpsCeil(1n, 1), 1n);
  assert.equal(applyFeeBpsCeil(10_000n, 1), 1n);
  assert.equal(applyFeeBpsCeil(10_001n, 1), 2n);

  // Instant withdraw with 0.1% fee at 2.0x rate
  const wInstant = quoteWithdraw({
    poolTokensIn: 100_000_000n,
    totalLamports: 2_000_000_000n,
    poolTokenSupply: 1_000_000_000n,
    withdrawalFeeBps: 10,
    applyFee: true,
  });
  assert.equal(wInstant.grossLamports, 200_000_000n);
  assert.equal(wInstant.feeLamports, 200_000n);
  assert.equal(wInstant.netLamports, 199_800_000n);

  // Delayed unstake has 0% fee
  const wDelayed = quoteWithdraw({
    poolTokensIn: 100_000_000n,
    totalLamports: 2_000_000_000n,
    poolTokenSupply: 1_000_000_000n,
    withdrawalFeeBps: 500,
    applyFee: false,
  });
  assert.equal(wDelayed.feeLamports, 0n);
  assert.equal(wDelayed.netLamports, 200_000_000n);

  // Deposit fee capped at 500 bps
  assert.throws(() => applyFeeBpsCeil(1000n, 501), /feeBps/);
});

test("state decoders round-trip StakePoolConfig (240 B) and DelayedUnstakeTicket (105 B)", () => {
  const programId = Keypair.generate().publicKey;
  const manager = pqSigner(1).address;
  const feeAccount = pqSigner(2).address;
  const [poolMint] = deriveStPqsolMintPda(programId);
  const [reserveVault] = deriveReserveVaultPda(programId);

  const rawCfg = encodeFakeConfig({
    manager,
    poolMint,
    reserveVault,
    feeAccount,
    totalLamports: 150_000_000_000n,
    poolTokenSupply: 120_000_000_000n,
    totalRewardsInjected: 25_000_000_000n,
    depositFeeBps: 25,
    withdrawalFeeBps: 10,
    lastUpdateEpoch: 88n,
    paused: 1,
  });
  const cfg = decodeStakePoolConfig(rawCfg);
  assert.equal(cfg.manager.toBase58(), manager.toBase58());
  assert.equal(cfg.poolMint.toBase58(), poolMint.toBase58());
  assert.equal(cfg.reserveVault.toBase58(), reserveVault.toBase58());
  assert.equal(cfg.feeAccount.toBase58(), feeAccount.toBase58());
  assert.equal(cfg.totalLamports, 150_000_000_000n);
  assert.equal(cfg.poolTokenSupply, 120_000_000_000n);
  assert.equal(cfg.totalRewardsInjected, 25_000_000_000n);
  assert.equal(cfg.depositFeeBps, 25);
  assert.equal(cfg.withdrawalFeeBps, 10);
  assert.equal(cfg.lastUpdateEpoch, 88n);
  assert.equal(cfg.paused, true);
  assert.equal(cfg.exchangeRateE9, 1_250_000_000n);

  const rawTicket = encodeFakeTicket({
    owner: manager,
    ticketId: 7n,
    lamportsAmount: 3_000_000_000n,
    createdEpoch: 50n,
    claimableEpoch: 51n,
  });
  const ticket = decodeUnstakeTicket(rawTicket);
  assert.equal(ticket.owner.toBase58(), manager.toBase58());
  assert.equal(ticket.ticketId, 7n);
  assert.equal(ticket.lamportsAmount, 3_000_000_000n);
  assert.equal(ticket.createdEpoch, 50n);
  assert.equal(ticket.claimableEpoch, 51n);

  // Reject bad discriminator
  const bad = Buffer.from(rawCfg);
  bad[0] ^= 1;
  assert.throws(() => decodeStakePoolConfig(bad), /invalid StakePoolConfig/);
});

test("instruction builders & decoders round-trip Tags 0..=7", () => {
  const programId = Keypair.generate().publicKey;
  const user = pqSigner(3).address;
  const newMgr = pqSigner(4).address;

  const initIx = buildInitPoolIx({
    programId,
    manager: user,
    feeAccount: newMgr,
    depositFeeBps: 0,
    withdrawalFeeBps: 10,
  });
  assert.deepEqual(decodeStakePoolInstruction(initIx.data), {
    tag: TAG_INIT_POOL,
    name: "InitPool",
    depositFeeBps: 0,
    withdrawalFeeBps: 10,
  });

  const depIx = buildDepositPqsolIx({
    programId,
    user,
    lamportsIn: 5_000_000_000n,
    minPoolTokensOut: 4_900_000_000n,
  });
  assert.deepEqual(decodeStakePoolInstruction(depIx.data), {
    tag: TAG_DEPOSIT_PQSOL,
    name: "DepositPqsol",
    lamportsIn: 5_000_000_000n,
    minPoolTokensOut: 4_900_000_000n,
  });

  const wdrIx = buildWithdrawInstantIx({
    programId,
    user,
    poolTokensIn: 2_000_000_000n,
    minLamportsOut: 1_990_000_000n,
  });
  assert.deepEqual(decodeStakePoolInstruction(wdrIx.data), {
    tag: TAG_WITHDRAW_INSTANT,
    name: "WithdrawInstant",
    poolTokensIn: 2_000_000_000n,
    minLamportsOut: 1_990_000_000n,
  });

  const orderIx = buildOrderUnstakeIx({
    programId,
    owner: user,
    ticketId: 9n,
    poolTokensIn: 1_000_000_000n,
  });
  assert.deepEqual(decodeStakePoolInstruction(orderIx.data), {
    tag: TAG_ORDER_UNSTAKE,
    name: "OrderUnstake",
    ticketId: 9n,
    poolTokensIn: 1_000_000_000n,
  });

  const claimIx = buildClaimUnstakeIx({
    programId,
    owner: user,
    ticketId: 9n,
  });
  assert.deepEqual(decodeStakePoolInstruction(claimIx.data), {
    tag: TAG_CLAIM_UNSTAKE,
    name: "ClaimUnstake",
    ticketId: 9n,
  });

  const rewIx = buildInjectRewardsIx({
    programId,
    funder: user,
    lamportsIn: 100_000_000n,
  });
  assert.deepEqual(decodeStakePoolInstruction(rewIx.data), {
    tag: TAG_INJECT_REWARDS,
    name: "InjectRewards",
    lamportsIn: 100_000_000n,
  });

  const updIx = buildUpdateConfigIx({
    programId,
    manager: user,
    depositFeeBps: 25,
    withdrawalFeeBps: 50,
    paused: true,
  });
  assert.deepEqual(decodeStakePoolInstruction(updIx.data), {
    tag: TAG_UPDATE_CONFIG,
    name: "UpdateConfig",
    depositFeeBps: 25,
    withdrawalFeeBps: 50,
    paused: true,
  });

  const rotIx = buildRotateManagerIx({
    programId,
    manager: user,
    newManager: newMgr,
  });
  assert.deepEqual(decodeStakePoolInstruction(rotIx.data), {
    tag: TAG_ROTATE_MANAGER,
    name: "RotateManager",
    newManager: newMgr,
  });

  assert.throws(
    () =>
      buildRotateManagerIx({
        programId,
        manager: user,
        newManager: PublicKey.default,
      }),
    /default pubkey/,
  );
});

test("all 8 instructions fit in 1-signer SIMD-0759 ML-DSA-44 V2 tx <= 4,928 B", () => {
  const programId = Keypair.generate().publicKey;
  const signer = pqSigner(21);
  const newManager = pqSigner(22).address;

  const bench = measureStakePoolWireSizes({
    programId,
    signer,
    newManager,
  });
  assert.equal(bench.limitBytes, MAX_PQ_SINGLE_SIGNER_WIRE_BYTES);
  assert.equal(bench.allWithinLimit, true);
  assert.ok(bench.upstreamInitSigBytesAlone > MAX_PQ_SINGLE_SIGNER_WIRE_BYTES);

  for (const [name, info] of Object.entries(bench.instructions)) {
    assert.equal(info.signers, 1, `${name} must use 1 signer`);
    assert.ok(
      info.wireBytes <= MAX_PQ_SINGLE_SIGNER_WIRE_BYTES,
      `${name} exceeded wire limit: ${info.wireBytes}`,
    );
  }
  console.log("STAKE_POOL_WIRE_BENCH:", JSON.stringify(bench.instructions));
});

test("Express router serves /spec, /quote, /tickets/:owner, and /build/:action", async () => {
  const programId = Keypair.generate().publicKey;
  const manager = pqSigner(31).address;
  const owner = pqSigner(32).address;
  const [configPda] = deriveStakePoolConfigPda(programId);
  const [poolMint] = deriveStPqsolMintPda(programId);
  const [reserveVault] = deriveReserveVaultPda(programId);
  const [ticketPda] = deriveUnstakeTicketPda(programId, owner, 5n);

  const fakeConfig = encodeFakeConfig({
    manager,
    poolMint,
    reserveVault,
    feeAccount: manager,
    totalLamports: 125_000_000_000n,
    poolTokenSupply: 100_000_000_000n,
    totalRewardsInjected: 25_000_000_000n,
    depositFeeBps: 0,
    withdrawalFeeBps: 10,
  });
  const fakeTicket = encodeFakeTicket({
    owner,
    ticketId: 5n,
    lamportsAmount: 2_500_000_000n,
    createdEpoch: 10n,
    claimableEpoch: 11n,
  });

  const mockRpc = {
    async getAccountInfo(pubkey) {
      if (pubkey.equals(configPda)) return { data: fakeConfig };
      return null;
    },
    async getEpochInfo() {
      return { epoch: 11 };
    },
    async getProgramAccounts(_pid, _opts) {
      return [{ pubkey: ticketPda, account: { data: fakeTicket } }];
    },
  };

  const app = express();
  app.use(express.json());
  app.use(createStakePoolRouter({ rpc: mockRpc, programId }));
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const { server, baseUrl } = await startServer(app);
  try {
    // /spec
    const specRes = await fetch(`${baseUrl}/api/stake-pool/spec`);
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.equal(spec.initialized, true);
    assert.equal(spec.tokenSymbol, "stPQSOL");
    assert.equal(spec.exchangeRateE9, "1250000000");
    assert.equal(spec.exchangeRateDisplay, "1 stPQSOL = 1.25 PQSOL");
    assert.equal(spec.tvlPqsol, "125");
    assert.equal(spec.totalRewardsInjected, "25000000000");
    assert.equal(spec.comparison.pqStakePool.initSigners, 1);

    // /quote deposit
    const depQRes = await fetch(
      `${baseUrl}/api/stake-pool/quote?side=deposit&amount=25000000000`,
    );
    assert.equal(depQRes.status, 200);
    const depQ = await depQRes.json();
    assert.equal(depQ.netPoolTokens, "20000000000");
    assert.equal(depQ.netOutDisplay, "20");

    // /quote withdraw instant
    const wdrQRes = await fetch(
      `${baseUrl}/api/stake-pool/quote?side=withdraw&amount=20000000000`,
    );
    assert.equal(wdrQRes.status, 200);
    const wdrQ = await wdrQRes.json();
    assert.equal(wdrQ.grossLamports, "25000000000");
    assert.equal(wdrQ.feeLamports, "25000000");
    assert.equal(wdrQ.netLamports, "24975000000");

    // /quote withdraw delayed (0% fee)
    const delQRes = await fetch(
      `${baseUrl}/api/stake-pool/quote?side=withdraw&amount=20000000000&mode=delayed`,
    );
    assert.equal(delQRes.status, 200);
    const delQ = await delQRes.json();
    assert.equal(delQ.feeLamports, "0");
    assert.equal(delQ.netLamports, "25000000000");

    // /tickets/:owner
    const tRes = await fetch(
      `${baseUrl}/api/stake-pool/tickets/${owner.toBase58()}`,
    );
    assert.equal(tRes.status, 200);
    const tJson = await tRes.json();
    assert.equal(tJson.currentEpoch, "11");
    assert.equal(tJson.tickets.length, 1);
    assert.equal(tJson.tickets[0].ticketId, "5");
    assert.equal(tJson.tickets[0].claimable, true);
    assert.equal(tJson.tickets[0].pqsolAmount, "2.5");

    // /build/:action
    const buildActions = [
      ["deposit", { user: owner.toBase58(), lamportsIn: "1000000000", minPoolTokensOut: "700000000" }],
      ["withdraw-instant", { user: owner.toBase58(), poolTokensIn: "500000000", minLamportsOut: "600000000" }],
      ["order-unstake", { owner: owner.toBase58(), ticketId: "12", poolTokensIn: "500000000" }],
      ["claim-unstake", { owner: owner.toBase58(), ticketId: "12" }],
      ["inject-rewards", { funder: manager.toBase58(), lamportsIn: "999000000" }],
    ];
    for (const [action, body] of buildActions) {
      const bRes = await fetch(`${baseUrl}/api/stake-pool/build/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(bRes.status, 200, `build/${action} failed`);
      const bJson = await bRes.json();
      assert.equal(bJson.action, action);
      assert.equal(bJson.signersRequired, 1);
      assert.ok(bJson.instruction.dataBase64.length > 0);
    }

    // unknown build action -> 400
    const badRes = await fetch(`${baseUrl}/api/stake-pool/build/unknown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
