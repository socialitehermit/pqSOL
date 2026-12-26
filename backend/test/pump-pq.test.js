import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  AMM_POOL_DISCRIMINATOR,
  AMM_POOL_SIZE,
  CREATOR_FEE_DISCRIMINATOR,
  CREATOR_FEE_SIZE,
  MINIMUM_LIQUIDITY,
  PQ_MAX_V2_WIRE_BYTES,
  PQ_TAGS,
  buildAmmSwapIx,
  buildCollectCreatorFeeIx,
  buildCreateAmmPoolIx,
  buildCreateMarketPqIx,
  buildDepositLiquidityIx,
  buildMultiHopSwapIx,
  buildOhlcvCandles,
  buildWithdrawLiquidityIx,
  createPumpPqRouter,
  decodeAmmPool,
  decodeAmmSwapData,
  decodeCollectCreatorFeeData,
  decodeCreateAmmPoolData,
  decodeCreateMarketPqData,
  decodeCreatorFeeConfig,
  decodeDepositLiquidityData,
  decodeMultiHopSwapData,
  decodeWithdrawLiquidityData,
  deriveAmmEdgeVaultPda,
  deriveAmmPoolPda,
  deriveAmmTokenVaultPda,
  deriveCreatorFeePda,
  deriveCreatorVaultPda,
  deriveLpMintPda,
  derivePqCreatorTokPda,
  derivePqMintPda,
  encodeAmmPool,
  encodeAmmSwapData,
  encodeCollectCreatorFeeData,
  encodeCreateAmmPoolData,
  encodeCreateMarketPqData,
  encodeCreatorFeeConfig,
  encodeDepositLiquidityData,
  encodeMultiHopSwapData,
  encodeWithdrawLiquidityData,
  estimatePqVsUpstreamWireBytes,
  isqrtBigInt,
  quoteAmmBuy,
  quoteAmmDeposit,
  quoteAmmSell,
  quoteAmmWithdraw,
  quoteInitialLpTokens,
  quoteMultiHopSwap,
  splitCreatorFee,
} from "../src/pump-pq.js";
import {
  POOL_DISCRIMINATOR,
  derivePoolPda,
  encodeMarketConfig,
  encodePool,
} from "../src/programs.js";
import {
  ML_DSA_44_TYPED_SIGNATURE_BYTES,
  compileV2Message,
  deriveMlDsa44Keypair,
} from "../src/pq.js";
import { base58Encode } from "../src/util.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const CREATOR = Keypair.generate().publicKey;
const MINT_A = Keypair.generate().publicKey;
const MINT_B = Keypair.generate().publicKey;

test("PDA derivations match Rust seeds deterministically and differ per input", () => {
  const mint1 = derivePqMintPda(PROGRAM_ID, CREATOR, 1n);
  const mint2 = derivePqMintPda(PROGRAM_ID, CREATOR, 2n);
  assert.notEqual(mint1.toBase58(), mint2.toBase58());
  const [expectedMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-mint"), CREATOR.toBuffer(), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])],
    PROGRAM_ID,
  );
  assert.equal(mint1.toBase58(), expectedMint.toBase58());

  const [expectedCv] = PublicKey.findProgramAddressSync(
    [Buffer.from("creator-vault"), CREATOR.toBuffer()],
    PROGRAM_ID,
  );
  assert.equal(deriveCreatorVaultPda(PROGRAM_ID, CREATOR).toBase58(), expectedCv.toBase58());

  const pool = derivePoolPda(PROGRAM_ID, mint1);
  const [expectedCf] = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-creator-fee"), pool.toBuffer()],
    PROGRAM_ID,
  );
  assert.equal(deriveCreatorFeePda(PROGRAM_ID, pool).toBase58(), expectedCf.toBase58());

  const ct = derivePqCreatorTokPda(PROGRAM_ID, CREATOR, mint1);
  assert.ok(ct instanceof PublicKey);

  const amm0 = deriveAmmPoolPda(PROGRAM_ID, MINT_A, 0);
  const amm1 = deriveAmmPoolPda(PROGRAM_ID, MINT_A, 1);
  assert.notEqual(amm0.toBase58(), amm1.toBase58());
  const lpMint = deriveLpMintPda(PROGRAM_ID, amm0);
  const ev = deriveAmmEdgeVaultPda(PROGRAM_ID, amm0);
  const tv = deriveAmmTokenVaultPda(PROGRAM_ID, amm0);
  assert.equal(new Set([amm0.toBase58(), lpMint.toBase58(), ev.toBase58(), tv.toBase58()]).size, 4);
});

test("State encoders & decoders roundtrip CreatorFeeConfig (64 B) and AmmPool (288 B)", () => {
  const cfRaw = encodeCreatorFeeConfig({
    creator: CREATOR,
    creatorFeeBps: 30,
    accruedLamports: 987_654_321n,
    bump: 251,
    vaultBump: 250,
  });
  assert.equal(cfRaw.length, CREATOR_FEE_SIZE);
  assert.deepEqual(cfRaw.subarray(0, 8), CREATOR_FEE_DISCRIMINATOR);
  const cf = decodeCreatorFeeConfig(cfRaw);
  assert.equal(cf.creator, CREATOR.toBase58());
  assert.equal(cf.creatorFeeBps, 30);
  assert.equal(cf.accruedLamports, 987_654_321n);
  assert.equal(cf.bump, 251);
  assert.equal(cf.vaultBump, 250);
  assert.throws(() => encodeCreatorFeeConfig({ creatorFeeBps: 101 }));

  const ammPool = deriveAmmPoolPda(PROGRAM_ID, MINT_A, 3);
  const apRaw = encodeAmmPool({
    mint: MINT_A,
    creator: CREATOR,
    lpMint: deriveLpMintPda(PROGRAM_ID, ammPool),
    edgeVault: deriveAmmEdgeVaultPda(PROGRAM_ID, ammPool),
    tokenVault: deriveAmmTokenVaultPda(PROGRAM_ID, ammPool),
    poolIndex: 3,
    lpFeeBps: 20,
    protocolFeeBps: 5,
    creatorFeeBps: 10,
    baseReserves: 1_000_000_000_000n,
    quoteEdgeReserves: 50_000_000_000n,
    lpSupply: 7_071_067_811n,
    volumeEdge: 123_456n,
    tradeCount: 9n,
    createdSlot: 555n,
    accruedCreatorFees: 11n,
    accruedProtocolFees: 22n,
    isGraduatedLocked: true,
    decimals: 6,
    poolBump: 255,
    lpMintBump: 254,
    edgeVaultBump: 253,
    tokenVaultBump: 252,
  });
  assert.equal(apRaw.length, AMM_POOL_SIZE);
  assert.deepEqual(apRaw.subarray(0, 8), AMM_POOL_DISCRIMINATOR);
  const ap = decodeAmmPool(apRaw);
  assert.equal(ap.mint, MINT_A.toBase58());
  assert.equal(ap.poolIndex, 3);
  assert.equal(ap.lpFeeBps, 20);
  assert.equal(ap.protocolFeeBps, 5);
  assert.equal(ap.creatorFeeBps, 10);
  assert.equal(ap.baseReserves, 1_000_000_000_000n);
  assert.equal(ap.quoteEdgeReserves, 50_000_000_000n);
  assert.equal(ap.lpSupply, 7_071_067_811n);
  assert.equal(ap.isGraduatedLocked, true);
  assert.equal(ap.decimals, 6);
});

test("Instruction wire roundtrips for Tags 7..13", () => {
  const d7 = encodeCreateMarketPqData({
    salt: 99n,
    name: "PQ Pump Coin",
    symbol: "PQP",
    uri: "https://pqsol.fun/m/99.json",
    initialBuyEdgeLamports: 1_500_000_000n,
    minTokensOut: 12345n,
    creatorFeeBps: 30,
  });
  const p7 = decodeCreateMarketPqData(d7);
  assert.equal(p7.tag, PQ_TAGS.CREATE_MARKET_PQ);
  assert.equal(p7.salt, 99n);
  assert.equal(p7.name, "PQ Pump Coin");
  assert.equal(p7.symbol, "PQP");
  assert.equal(p7.uri, "https://pqsol.fun/m/99.json");
  assert.equal(p7.initialBuyEdgeLamports, 1_500_000_000n);
  assert.equal(p7.minTokensOut, 12345n);
  assert.equal(p7.creatorFeeBps, 30);
  assert.throws(() => encodeCreateMarketPqData({ name: "X", symbol: "Y", creatorFeeBps: 101 }));

  const d8 = encodeCollectCreatorFeeData();
  assert.deepEqual(d8, Buffer.from([8]));
  assert.equal(decodeCollectCreatorFeeData(d8).tag, 8);

  const d9 = encodeCreateAmmPoolData({
    poolIndex: 2,
    baseAmountIn: 1_000_000n,
    quoteEdgeIn: 2_000_000n,
    lpFeeBps: 25,
  });
  const p9 = decodeCreateAmmPoolData(d9);
  assert.deepEqual(p9, {
    tag: 9,
    poolIndex: 2,
    baseAmountIn: 1_000_000n,
    quoteEdgeIn: 2_000_000n,
    lpFeeBps: 25,
  });

  const d10 = encodeDepositLiquidityData({
    lpTokensOut: 100n,
    maxBaseIn: 200n,
    maxQuoteEdgeIn: 300n,
  });
  assert.deepEqual(decodeDepositLiquidityData(d10), {
    tag: 10,
    lpTokensOut: 100n,
    maxBaseIn: 200n,
    maxQuoteEdgeIn: 300n,
  });

  const d11 = encodeWithdrawLiquidityData({
    lpTokensIn: 50n,
    minBaseOut: 20n,
    minQuoteEdgeOut: 10n,
  });
  assert.deepEqual(decodeWithdrawLiquidityData(d11), {
    tag: 11,
    lpTokensIn: 50n,
    minBaseOut: 20n,
    minQuoteEdgeOut: 10n,
  });

  const d12 = encodeMultiHopSwapData({ amountIn: 777n, minAmountOut: 1n });
  assert.deepEqual(decodeMultiHopSwapData(d12), {
    tag: 12,
    amountIn: 777n,
    minAmountOut: 1n,
  });

  const d13 = encodeAmmSwapData({ isBuy: true, amountIn: 1_000n, minOut: 42n });
  assert.deepEqual(decodeAmmSwapData(d13), {
    tag: 13,
    isBuy: true,
    amountIn: 1_000n,
    minOut: 42n,
  });
});

test("V2 1-signer ML-DSA-44 wire size proof <= 4,928 B for CreateMarketPq, CreateAmmPool, and MultiHopSwap", () => {
  const pqCreator = deriveMlDsa44Keypair(new Uint8Array(32).fill(7));
  assert.equal(PublicKey.isOnCurve(pqCreator.address.toBytes()), false); // off-curve ML-DSA-44!

  const bh = base58Encode(Buffer.alloc(32, 0x22));
  const createIx = buildCreateMarketPqIx({
    programId: PROGRAM_ID,
    creator: pqCreator.address,
    salt: 7n,
    name: "Max Metadata Length Token Name!!", // 32 bytes
    symbol: "MAXSYMB123", // 10 bytes
    uri: "https://pqsol.fun/api/metadata/" + "a".repeat(97), // 128 bytes max!
    initialBuyEdgeLamports: 2_000_000_000n,
    minTokensOut: 1n,
    creatorFeeBps: 30,
  });
  const compiledCreate = compileV2Message({
    feePayer: pqCreator.address,
    recentBlockhash: bh,
    instructions: [createIx],
  });
  assert.equal(compiledCreate.numRequiredSignatures, 1);
  const createWireLen = compiledCreate.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES;
  assert.ok(
    createWireLen <= PQ_MAX_V2_WIRE_BYTES,
    `CreateMarketPq max-metadata wire size ${createWireLen} exceeds ${PQ_MAX_V2_WIRE_BYTES}`,
  );

  const collectIx = buildCollectCreatorFeeIx({ programId: PROGRAM_ID, creator: pqCreator.address });
  const compiledCollect = compileV2Message({
    feePayer: pqCreator.address,
    recentBlockhash: bh,
    instructions: [collectIx],
  });
  assert.equal(compiledCollect.numRequiredSignatures, 1);
  assert.ok(compiledCollect.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES <= PQ_MAX_V2_WIRE_BYTES);

  const createPoolIx = buildCreateAmmPoolIx({
    programId: PROGRAM_ID,
    creator: pqCreator.address,
    mint: MINT_A,
    creatorBaseTokenAccount: Keypair.generate().publicKey,
    baseAmountIn: 1_000_000_000n,
    quoteEdgeIn: 10_000_000_000n,
    lpFeeBps: 20,
  });
  const compiledPool = compileV2Message({
    feePayer: pqCreator.address,
    recentBlockhash: bh,
    instructions: [createPoolIx],
  });
  assert.equal(compiledPool.numRequiredSignatures, 1);
  assert.ok(compiledPool.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES <= PQ_MAX_V2_WIRE_BYTES);

  const multiHopIx = buildMultiHopSwapIx({
    programId: PROGRAM_ID,
    user: pqCreator.address,
    mintA: MINT_A,
    userTokenA: Keypair.generate().publicKey,
    mintB: MINT_B,
    userTokenB: Keypair.generate().publicKey,
    amountIn: 500_000n,
    minAmountOut: 1n,
  });
  const compiledMh = compileV2Message({
    feePayer: pqCreator.address,
    recentBlockhash: bh,
    instructions: [multiHopIx],
  });
  assert.equal(compiledMh.numRequiredSignatures, 1);
  assert.ok(compiledMh.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES <= PQ_MAX_V2_WIRE_BYTES);

  const depIx = buildDepositLiquidityIx({
    programId: PROGRAM_ID,
    user: pqCreator.address,
    mint: MINT_A,
    userBaseTokenAccount: Keypair.generate().publicKey,
    lpTokensOut: 100n,
    maxBaseIn: 1000n,
    maxQuoteEdgeIn: 1000n,
  });
  const wdIx = buildWithdrawLiquidityIx({
    programId: PROGRAM_ID,
    user: pqCreator.address,
    mint: MINT_A,
    userBaseTokenAccount: Keypair.generate().publicKey,
    userLpTokenAccount: Keypair.generate().publicKey,
    lpTokensIn: 50n,
    minBaseOut: 1n,
    minQuoteEdgeOut: 1n,
  });
  const swIx = buildAmmSwapIx({
    programId: PROGRAM_ID,
    user: pqCreator.address,
    mint: MINT_A,
    userBaseTokenAccount: Keypair.generate().publicKey,
    isBuy: true,
    amountIn: 1_000_000n,
    minOut: 1n,
  });
  for (const ix of [depIx, wdIx, swIx]) {
    const c = compileV2Message({ feePayer: pqCreator.address, recentBlockhash: bh, instructions: [ix] });
    assert.equal(c.numRequiredSignatures, 1);
    assert.ok(c.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES <= PQ_MAX_V2_WIRE_BYTES);
  }

  const cmp = estimatePqVsUpstreamWireBytes({ programId: PROGRAM_ID });
  assert.equal(cmp.pqsol.signers, 1);
  assert.equal(cmp.pqsol.fitsLimit, true);
  assert.ok(cmp.pqsol.totalWireBytes < 4500);
  assert.ok(cmp.upstream2SignerEstimateBytes > 8000);
  assert.ok(cmp.upstream3SignerEstimateBytes > 11000);
  console.log(
    `[measured wire bytes] CreateMarketPq(std)=${cmp.pqsol.totalWireBytes}B CreateMarketPq(maxMeta)=${createWireLen}B multiHop=${compiledMh.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES}B createAmmPool=${compiledPool.messageBytes.length + ML_DSA_44_TYPED_SIGNATURE_BYTES}B`,
  );
});

test("LP math, creator fee split, PumpSwap swap math, and 2-hop quote math match Rust", () => {
  assert.equal(isqrtBigInt(0n), 0n);
  assert.equal(isqrtBigInt(1_000_000n), 1_000n);
  const init = quoteInitialLpTokens(1_000_000n, 1_000_000n);
  assert.equal(init.totalLpSupply, 1_000_000n);
  assert.equal(init.lockedLiquidity, MINIMUM_LIQUIDITY);
  assert.equal(init.userLpMinted, 999_000n);
  assert.throws(() => quoteInitialLpTokens(1000n, 1000n));

  const cf = splitCreatorFee(1_000_000n, 100, 5000, 30);
  assert.equal(cf.fee, 10_000n);
  assert.equal(cf.creatorFee, 3_000n);
  assert.equal(cf.burnFee, 3_500n);
  assert.equal(cf.treasuryFee, 3_500n);
  assert.equal(cf.creatorFee + cf.burnFee + cf.treasuryFee, cf.fee);

  const poolA = {
    discriminator: "PQPSWP01",
    mint: MINT_A.toBase58(),
    lpFeeBps: 20,
    protocolFeeBps: 5,
    creatorFeeBps: 5,
    baseReserves: 1_000_000_000_000n,
    quoteEdgeReserves: 100_000_000_000n,
    lpSupply: 10_000_000_000n,
    isGraduatedLocked: false,
  };
  const dep = quoteAmmDeposit(poolA, 1n);
  assert.equal(dep.baseIn, 100n);
  assert.equal(dep.quoteEdgeIn, 10n);

  const wd = quoteAmmWithdraw(poolA, 1_000_000n);
  assert.equal(wd.baseOut, 100_000_000n);
  assert.equal(wd.quoteEdgeOut, 10_000_000n);
  assert.throws(() => quoteAmmWithdraw(poolA, poolA.lpSupply - MINIMUM_LIQUIDITY + 1n));

  const locked = { ...poolA, isGraduatedLocked: true };
  assert.throws(() => quoteAmmDeposit(locked, 100n));
  assert.throws(() => quoteAmmWithdraw(locked, 100n));

  const buy = quoteAmmBuy(poolA, 10_000_000_000n, 5000, true);
  assert.equal(buy.lpFee, 20_000_000n);
  assert.equal(buy.protocolFee, 5_000_000n);
  assert.equal(buy.creatorFee, 5_000_000n);
  assert.equal(buy.vaultEdgeDelta, 9_990_000_000n);

  const sell = quoteAmmSell(poolA, 10_000_000_000n, 8000, false);
  assert.equal(sell.creatorFee, 0n);
  assert.equal(sell.amountOut + sell.totalFee, sell.grossQuote);

  const poolB = {
    ...poolA,
    mint: MINT_B.toBase58(),
    baseReserves: 500_000_000_000n,
    quoteEdgeReserves: 200_000_000_000n,
  };
  const mh = quoteMultiHopSwap(poolA, poolB, 100_000_000_000n, {
    tradeFeeBps: 100,
    burnShareBps: 5000,
  });
  assert.equal(mh.hop1.venue, "pumpswap");
  assert.equal(mh.hop2.venue, "pumpswap");
  assert.ok(mh.midEdgeOut > 0n);
  assert.ok(mh.amountOut > 0n);
  assert.equal(
    mh.hop2.burnFee + mh.hop2.treasuryFee + mh.hop2.vaultEdgeDelta,
    mh.midEdgeOut,
  );
  assert.throws(() => quoteMultiHopSwap(poolA, poolA, 1_000n));
});

test("buildOhlcvCandles aggregates db trades accurately into sorted candles", () => {
  const trades = [
    { blockTime: 965, edgeAmount: "1000000000", tokenAmount: "1000000" },  // bucket 960 price=1
    { blockTime: 975, edgeAmount: "3000000000", tokenAmount: "1000000" },  // bucket 960 price=3
    { blockTime: 985, edgeAmount: "500000000", tokenAmount: "1000000" },   // bucket 960 price=0.5
    { blockTime: 1005, edgeAmount: "2000000000", tokenAmount: "1000000" }, // bucket 960 price=2
    { blockTime: 1085, edgeAmount: "4000000000", tokenAmount: "1000000" }, // bucket 1080 price=4
  ];
  const candles = buildOhlcvCandles(trades, 60);
  assert.equal(candles.length, 2);
  assert.equal(candles[0].time, 960); // floor(1005 / 60) * 60 = 960
  assert.equal(candles[0].open, 1);
  assert.equal(candles[0].high, 3);
  assert.equal(candles[0].low, 0.5);
  assert.equal(candles[0].close, 2);
  assert.equal(candles[0].trades, 4);
  assert.equal(candles[0].volumeEdge, 6.5);
  assert.equal(candles[1].time, 1080);
  assert.equal(candles[1].open, 4);
  assert.equal(candles[1].close, 4);
});

test("createPumpPqRouter exposes all 5 endpoints with live decoded data", async () => {
  const ammA = deriveAmmPoolPda(PROGRAM_ID, MINT_A, 0);
  const ammB = deriveAmmPoolPda(PROGRAM_ID, MINT_B, 0);
  const curvePoolA = encodePool({
    mint: MINT_A,
    creator: CREATOR,
    virtualEdgeReserves: 15_000_000_000_000n,
    virtualTokenReserves: 1_073_000_000_000_000n,
    realEdgeReserves: 20_000_000_000_000n,
    realTokenReserves: 900_000_000_000_000n,
    totalSupply: 1_000_000_000_000_000n,
    graduated: 0,
  });
  const ammDataA = encodeAmmPool({
    mint: MINT_A,
    creator: CREATOR,
    lpMint: deriveLpMintPda(PROGRAM_ID, ammA),
    edgeVault: deriveAmmEdgeVaultPda(PROGRAM_ID, ammA),
    tokenVault: deriveAmmTokenVaultPda(PROGRAM_ID, ammA),
    poolIndex: 0,
    lpFeeBps: 20,
    protocolFeeBps: 5,
    baseReserves: 1_000_000_000_000n,
    quoteEdgeReserves: 100_000_000_000n,
    lpSupply: 10_000_000_000n,
  });
  const ammDataB = encodeAmmPool({
    mint: MINT_B,
    creator: CREATOR,
    lpMint: deriveLpMintPda(PROGRAM_ID, ammB),
    edgeVault: deriveAmmEdgeVaultPda(PROGRAM_ID, ammB),
    tokenVault: deriveAmmTokenVaultPda(PROGRAM_ID, ammB),
    poolIndex: 0,
    lpFeeBps: 20,
    protocolFeeBps: 5,
    baseReserves: 500_000_000_000n,
    quoteEdgeReserves: 100_000_000_000n,
    lpSupply: 7_000_000_000n,
  });
  const cv = deriveCreatorVaultPda(PROGRAM_ID, CREATOR);
  const cfgData = encodeMarketConfig({
    authority: CREATOR,
    launchFeeLamports: 1_000_000_000n,
    tradeFeeBps: 100,
    burnShareBps: 8000,
    graduationEdgeLamports: 500_000_000_000_000n,
    virtualEdgeLamports: 150_000_000_000_000n,
  });
  const mockRpc = {
    async getProgramAccounts(_pid, { filters }) {
      assert.equal(filters[0].memcmp.offset, 0);
      return [
        { pubkey: ammA, account: { data: ammDataA } },
        { pubkey: ammB, account: { data: ammDataB } },
      ];
    },
    async getAccountInfo(pk) {
      const k = pk.toBase58();
      if (k === ammA.toBase58()) return { data: ammDataA, lamports: 100_000_000_000 };
      if (k === ammB.toBase58()) return { data: ammDataB, lamports: 100_000_000_000 };
      if (k === derivePoolPda(PROGRAM_ID, MINT_A).toBase58()) return { data: curvePoolA, lamports: 0 };
      if (k === cv.toBase58()) return { data: Buffer.alloc(0), lamports: 2_500_000_000 };
      if (k === PublicKey.findProgramAddressSync([Buffer.from("amm-config")], PROGRAM_ID)[0].toBase58()) {
        return { data: cfgData, lamports: 1_000_000 };
      }
      return null;
    },
  };
  const mockDb = {
    listTradesForMint() {
      return [
        { blockTime: 1000, edgeAmount: "1000000000", tokenAmount: "1000000" },
        { blockTime: 1010, edgeAmount: "2000000000", tokenAmount: "1000000" },
      ];
    },
  };
  const router = createPumpPqRouter({
    rpc: mockRpc,
    db: mockDb,
    ammProgramId: PROGRAM_ID.toBase58(),
  });
  assert.ok(POOL_DISCRIMINATOR.length === 8);

  const express = (await import("express")).default;
  const app = express();
  app.use(router);
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const spec = await (await fetch(`${base}/api/pump/spec`)).json();
    assert.equal(spec.pqsol.wireComparison.pqsol.fitsLimit, true);

    const pools = await (await fetch(`${base}/api/pump/pools`)).json();
    assert.equal(pools.count, 2);

    const quote = await (
      await fetch(`${base}/api/pump/quote-multihop?mintA=${MINT_A.toBase58()}&mintB=${MINT_B.toBase58()}&amountIn=1000000000`)
    ).json();
    assert.ok(BigInt(quote.amountOut) > 0n);

    const candles = await (await fetch(`${base}/api/pump/candles/${MINT_A.toBase58()}?interval=60`)).json();
    assert.equal(candles.count, 1);
    assert.equal(candles.candles[0].low, 1);
    assert.equal(candles.candles[0].high, 2);

    const fees = await (await fetch(`${base}/api/pump/creator-fees/${CREATOR.toBase58()}`)).json();
    assert.equal(fees.accruedLamports, "2500000000");
    assert.equal(fees.accruedPqsol, 2.5);
  } finally {
    server.close();
  }
});
