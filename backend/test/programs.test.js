import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  AMM_DEFAULTS,
  AMM_IX,
  BRIDGE_IX,
  BRIDGE_CONFIG_SIZE,
  BRIDGE_CONFIG_DISCRIMINATOR,
  MARKET_CONFIG_SIZE,
  POOL_SIZE,
  POOL_DISCRIMINATOR,
  PROCESSED_DEPOSIT_SIZE,
  buildBuyInstruction,
  buildCreateMarketInstruction,
  buildInitBridgeInstruction,
  buildInitMarketConfigInstruction,
  buildReleaseToEdgenetInstruction,
  buildReturnToMainnetInstruction,
  buildSellInstruction,
  buildUpdateConfigInstruction,
  buildWithdrawTreasuryInstruction,
  computeBuyQuote,
  computeSellQuote,
  decodeAmmInstructionData,
  decodeBridgeConfig,
  decodeBridgeInstructionData,
  decodeMarketConfig,
  decodePool,
  decodeProcessedDeposit,
  depositIdForSignature,
  deriveBridgeConfigPda,
  deriveBridgeVaultPda,
  deriveBurnSinkPda,
  deriveEdgeVaultPda,
  deriveMarketConfigPda,
  derivePoolPda,
  deriveProcessedDepositPda,
  deriveTokenVaultPda,
  deriveTreasuryPda,
  encodeBridgeConfig,
  encodeMarketConfig,
  encodePool,
  encodeProcessedDeposit,
  formatReturnLog,
  formatTradeLog,
  graduationProgressPct,
  parseReturnLog,
  parseTradeLog,
  poolMarketCapEdge,
  poolPriceEdge,
} from "../src/programs.js";

const KEYS = Array.from({ length: 12 }, (_, i) => Keypair.generate().publicKey);
const PROGRAM = KEYS[0];
const OTHER_PROGRAM = KEYS[1];

function basePool(overrides = {}) {
  return {
    mint: KEYS[2].toBase58(),
    creator: KEYS[3].toBase58(),
    tokenVault: KEYS[4].toBase58(),
    edgeVault: KEYS[5].toBase58(),
    virtualEdgeReserves: AMM_DEFAULTS.virtualEdgeLamports,
    virtualTokenReserves: AMM_DEFAULTS.initialVirtualTokenReserves,
    realEdgeReserves: 0n,
    realTokenReserves: AMM_DEFAULTS.initialRealTokenReserves,
    totalSupply: AMM_DEFAULTS.totalSupplyRaw,
    createdSlot: 123n,
    graduatedSlot: 0n,
    volumeEdge: 0n,
    tradeCount: 0n,
    graduated: 0,
    decimals: 6,
    poolBump: 254,
    edgeVaultBump: 253,
    tokenVaultBump: 252,
    name: "Edgenet Test",
    symbol: "TEST",
    uri: "https://pqsol.xyz/api/metadata/abc123.json",
    ...overrides,
  };
}

test("BridgeConfig encodes/decodes exact 147-byte layout", () => {
  const config = {
    authority: KEYS[1],
    cosigner: KEYS[2],
    mainnetMint: KEYS[3],
    maxReleaseLamports: 500_000_000_000n,
    maxReturnLamports: 400_000_000_000n,
    totalReleased: 123_456_789n,
    totalReturned: 987_654_321n,
    releaseCount: 7n,
    paused: 1,
    configBump: 255,
    vaultBump: 254,
  };
  const buffer = encodeBridgeConfig(config);
  assert.equal(buffer.length, BRIDGE_CONFIG_SIZE);
  assert.equal(buffer.length, 147);
  assert.deepEqual(buffer.subarray(0, 8), BRIDGE_CONFIG_DISCRIMINATOR);
  assert.deepEqual(buffer.subarray(0, 8), Buffer.from("EDGBRG01"));
  const decoded = decodeBridgeConfig(buffer);
  assert.equal(decoded.authority, config.authority.toBase58());
  assert.equal(decoded.cosigner, config.cosigner.toBase58());
  assert.equal(decoded.mainnetMint, config.mainnetMint.toBase58());
  assert.equal(decoded.maxReleaseLamports, 500_000_000_000n);
  assert.equal(decoded.maxReturnLamports, 400_000_000_000n);
  assert.equal(decoded.totalReleased, 123_456_789n);
  assert.equal(decoded.totalReturned, 987_654_321n);
  assert.equal(decoded.releaseCount, 7n);
  assert.equal(decoded.paused, 1);
  assert.equal(decoded.configBump, 255);
  assert.equal(decoded.vaultBump, 254);
  assert.deepEqual(encodeBridgeConfig(decoded), buffer);
  assert.throws(() => decodeBridgeConfig(Buffer.alloc(146)), /147/);
  const badDisc = Buffer.from(buffer);
  badDisc[0] = 0;
  assert.throws(() => decodeBridgeConfig(badDisc), /discriminator/);
});

test("ProcessedDeposit encodes/decodes exact 56-byte layout", () => {
  const depositId = Buffer.alloc(32, 0xab);
  const buffer = encodeProcessedDeposit({
    depositId,
    amountLamports: 1_500_000_000n,
    processedSlot: 42_000n,
  });
  assert.equal(buffer.length, PROCESSED_DEPOSIT_SIZE);
  assert.equal(buffer.length, 56);
  assert.equal(buffer.subarray(0, 8).toString("ascii"), "EDGDEP01");
  const decoded = decodeProcessedDeposit(buffer);
  assert.deepEqual(decoded.depositId, depositId);
  assert.equal(decoded.amountLamports, 1_500_000_000n);
  assert.equal(decoded.processedSlot, 42_000n);
  assert.throws(() => decodeProcessedDeposit(Buffer.alloc(55)), /56/);
});

test("bridge PDA helpers use the exact contract seeds", () => {
  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("edge-bridge-config")],
    PROGRAM,
  );
  const [vaultPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("edge-bridge-vault")],
    PROGRAM,
  );
  const depositId = depositIdForSignature("5".repeat(88));
  const [processed] = PublicKey.findProgramAddressSync(
    [Buffer.from("deposit"), depositId],
    PROGRAM,
  );
  assert.ok(deriveBridgeConfigPda(PROGRAM).equals(configPda));
  assert.ok(deriveBridgeVaultPda(PROGRAM).equals(vaultPda));
  assert.ok(deriveProcessedDepositPda(PROGRAM, depositId).equals(processed));
  assert.equal(depositId.length, 32);
});

test("all four edge-bridge instructions encode exact bytes and accounts", () => {
  const authority = KEYS[1];
  const cosigner = KEYS[2];
  const mainnetMint = KEYS[3];
  const recipient = KEYS[4];
  const depositId = depositIdForSignature("abc");

  const init = buildInitBridgeInstruction({
    programId: PROGRAM,
    authority,
    cosigner,
    mainnetMint,
    maxReleaseLamports: 1_000_000n,
    maxReturnLamports: 2_000_000n,
  });
  assert.equal(init.data.length, 49);
  assert.equal(init.data[0], BRIDGE_IX.INIT_BRIDGE);
  assert.equal(init.keys.length, 5);
  assert.equal(init.keys[0].isSigner, true);
  assert.equal(init.keys[0].isWritable, true);
  assert.equal(init.keys[1].isSigner, true);
  assert.equal(init.keys[3].pubkey.toBase58(), deriveBridgeVaultPda(PROGRAM).toBase58());
  assert.deepEqual(decodeBridgeInstructionData(init.data), {
    tag: 0,
    tagName: "InitBridge",
    mainnetMint: mainnetMint.toBase58(),
    maxReleaseLamports: 1_000_000n,
    maxReturnLamports: 2_000_000n,
  });

  const release = buildReleaseToEdgenetInstruction({
    programId: PROGRAM,
    authority,
    cosigner,
    recipient,
    depositId,
    amountLamports: 5_000_000n,
  });
  assert.equal(release.data.length, 41);
  assert.equal(release.data[0], BRIDGE_IX.RELEASE_TO_EDGENET);
  assert.equal(release.keys.length, 7);
  assert.ok(release.keys[4].pubkey.equals(deriveProcessedDepositPda(PROGRAM, depositId)));
  assert.ok(release.keys[5].pubkey.equals(recipient));
  assert.ok(release.keys[6].pubkey.equals(SystemProgram.programId));
  const decodedRelease = decodeBridgeInstructionData(release.data);
  assert.equal(decodedRelease.tagName, "ReleaseToEdgenet");
  assert.deepEqual(decodedRelease.depositId, depositId);
  assert.equal(decodedRelease.amountLamports, 5_000_000n);

  const ret = buildReturnToMainnetInstruction({
    programId: PROGRAM,
    user: recipient,
    amountLamports: 2_500_000n,
    mainnetRecipient: mainnetMint,
  });
  assert.equal(ret.data.length, 41);
  assert.equal(ret.data[0], BRIDGE_IX.RETURN_TO_MAINNET);
  assert.equal(ret.keys.length, 4);
  assert.equal(ret.keys[0].isSigner, true);
  const decodedRet = decodeBridgeInstructionData(ret.data);
  assert.equal(decodedRet.amountLamports, 2_500_000n);
  assert.equal(decodedRet.mainnetRecipient, mainnetMint.toBase58());

  const update = buildUpdateConfigInstruction({
    programId: PROGRAM,
    authority,
    cosigner,
    paused: true,
    maxReleaseLamports: 9n,
    maxReturnLamports: 10n,
    mainnetMint,
  });
  assert.equal(update.data.length, 50);
  assert.equal(update.data[0], BRIDGE_IX.UPDATE_CONFIG);
  assert.equal(update.data[1], 1);
  assert.equal(update.keys.length, 3);
  assert.equal(decodeBridgeInstructionData(update.data).mainnetMint, mainnetMint.toBase58());
});

test("MarketConfig encodes/decodes exact 146-byte layout", () => {
  const config = {
    authority: KEYS[1],
    launchFeeLamports: AMM_DEFAULTS.launchFeeLamports,
    tradeFeeBps: 100,
    burnShareBps: AMM_DEFAULTS.burnShareBps,
    graduationEdgeLamports: AMM_DEFAULTS.graduationEdgeLamports,
    virtualEdgeLamports: AMM_DEFAULTS.virtualEdgeLamports,
    totalMarkets: 5n,
    totalVolumeEdge: 12_345n,
    totalFeesCollected: 1_000n,
    totalFeesBurned: 500n,
    reserved: Buffer.alloc(32, 7),
    totalTrades: 9n,
    paused: 0,
    configBump: 255,
    burnBump: 254,
    treasuryBump: 253,
    pad: 0,
  };
  const buffer = encodeMarketConfig(config);
  assert.equal(buffer.length, MARKET_CONFIG_SIZE);
  assert.equal(buffer.length, 146);
  assert.equal(buffer.subarray(0, 8).toString("ascii"), "EDGAMM01");
  const decoded = decodeMarketConfig(buffer);
  assert.equal(decoded.tradeFeeBps, 100);
  assert.equal(decoded.burnShareBps, 8000);
  assert.equal(decoded.graduationEdgeLamports, 500_000_000_000_000n);
  assert.equal(decoded.virtualEdgeLamports, 150_000_000_000_000n);
  assert.equal(decoded.totalMarkets, 5n);
  assert.equal(decoded.totalTrades, 9n);
  assert.deepEqual(decoded.reserved, Buffer.alloc(32, 7));
  assert.deepEqual(encodeMarketConfig(decoded), buffer);
  assert.throws(() => decodeMarketConfig(Buffer.alloc(145)), /146/);
});

test("Pool encodes/decodes exact 396-byte layout and rejects oversize strings", () => {
  const pool = basePool();
  const buffer = encodePool(pool);
  assert.equal(buffer.length, POOL_SIZE);
  assert.equal(buffer.length, 396);
  assert.equal(buffer.subarray(0, 8).toString("ascii"), "EDGPOL01");
  const decoded = decodePool(buffer);
  assert.equal(decoded.mint, pool.mint);
  assert.equal(decoded.creator, pool.creator);
  assert.equal(decoded.tokenVault, pool.tokenVault);
  assert.equal(decoded.edgeVault, pool.edgeVault);
  assert.equal(decoded.virtualEdgeReserves, AMM_DEFAULTS.virtualEdgeLamports);
  assert.equal(decoded.virtualTokenReserves, AMM_DEFAULTS.initialVirtualTokenReserves);
  assert.equal(decoded.realTokenReserves, AMM_DEFAULTS.initialRealTokenReserves);
  assert.equal(decoded.totalSupply, AMM_DEFAULTS.totalSupplyRaw);
  assert.equal(decoded.decimals, 6);
  assert.equal(decoded.name, "Edgenet Test");
  assert.equal(decoded.symbol, "TEST");
  assert.equal(decoded.uri, pool.uri);
  assert.equal(decoded.nameLen, Buffer.byteLength(pool.name));
  assert.equal(decoded.symbolLen, Buffer.byteLength(pool.symbol));
  assert.equal(decoded.uriLen, Buffer.byteLength(pool.uri));
  assert.deepEqual(encodePool(decoded), buffer);
  assert.throws(() => encodePool(basePool({ name: "x".repeat(33) })), /32/);
  assert.throws(() => encodePool(basePool({ symbol: "x".repeat(11) })), /10/);
  assert.throws(() => encodePool(basePool({ uri: "x".repeat(129) })), /128/);
  assert.throws(() => decodePool(Buffer.alloc(395)), /396/);
});

test("amm PDA helpers use the exact contract seeds", () => {
  const mint = KEYS[2];
  const [config] = PublicKey.findProgramAddressSync([Buffer.from("amm-config")], PROGRAM);
  const [burn] = PublicKey.findProgramAddressSync([Buffer.from("amm-burn-sink")], PROGRAM);
  const [treasury] = PublicKey.findProgramAddressSync([Buffer.from("amm-treasury")], PROGRAM);
  const [pool] = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer()], PROGRAM);
  const [edgeVault] = PublicKey.findProgramAddressSync([Buffer.from("edge-vault"), mint.toBuffer()], PROGRAM);
  const [tokenVault] = PublicKey.findProgramAddressSync([Buffer.from("token-vault"), mint.toBuffer()], PROGRAM);
  assert.ok(deriveMarketConfigPda(PROGRAM).equals(config));
  assert.ok(deriveBurnSinkPda(PROGRAM).equals(burn));
  assert.ok(deriveTreasuryPda(PROGRAM).equals(treasury));
  assert.ok(derivePoolPda(PROGRAM, mint).equals(pool));
  assert.ok(deriveEdgeVaultPda(PROGRAM, mint).equals(edgeVault));
  assert.ok(deriveTokenVaultPda(PROGRAM, mint).equals(tokenVault));
});

test("all five edge-amm instructions match contract layout", () => {
  const authority = KEYS[1];
  const creator = KEYS[2];
  const mint = KEYS[3];

  const init = buildInitMarketConfigInstruction({
    programId: PROGRAM,
    authority,
    launchFeeLamports: 100_000_000n,
    tradeFeeBps: 100,
    burnShareBps: 5000,
    graduationEdgeLamports: 50_000_000_000_000n,
    virtualEdgeLamports: 15_000_000_000_000n,
  });
  assert.equal(init.data.length, 29);
  assert.equal(init.data[0], AMM_IX.INIT_MARKET_CONFIG);
  assert.equal(init.keys.length, 5);
  const initDecoded = decodeAmmInstructionData(init.data);
  assert.equal(initDecoded.launchFeeLamports, 100_000_000n);
  assert.equal(initDecoded.tradeFeeBps, 100);
  assert.equal(initDecoded.burnShareBps, 5000);

  const createTx = buildCreateMarketInstruction({
    programId: PROGRAM,
    creator,
    name: "My Coin",
    symbol: "MYC",
    uri: "https://pqsol.xyz/api/metadata/x.json",
    initialBuyEdgeLamports: 1_000_000_000n,
    minTokensOut: 123n,
    mint,
    creatorTokenAccount: KEYS[4],
  });
  assert.equal(createTx.data[0], AMM_IX.CREATE_MARKET);
  assert.equal(createTx.keys.length, 12);
  assert.equal(createTx.keys[8].pubkey.toBase58(), KEYS[4].toBase58());
  assert.equal(createTx.keys[9].pubkey.toBase58(), TOKEN_PROGRAM_ID.toBase58());
  const decodedCreate = decodeAmmInstructionData(createTx.data);
  assert.equal(decodedCreate.tagName, "CreateMarket");
  assert.equal(decodedCreate.name, "My Coin");
  assert.equal(decodedCreate.symbol, "MYC");
  assert.equal(decodedCreate.uri, "https://pqsol.xyz/api/metadata/x.json");
  assert.equal(decodedCreate.initialBuyEdgeLamports, 1_000_000_000n);
  assert.equal(decodedCreate.minTokensOut, 123n);

  const buy = buildBuyInstruction({
    programId: PROGRAM,
    buyer: creator,
    buyerTokenAccount: KEYS[4],
    mint,
    edgeInLamports: 2_000_000_000n,
    minTokensOut: 10n,
  });
  assert.equal(buy.data.length, 17);
  assert.equal(buy.keys.length, 11);
  assert.equal(buy.data[0], AMM_IX.BUY);
  assert.equal(buy.keys[6].pubkey.toBase58(), deriveEdgeVaultPda(PROGRAM, mint).toBase58());
  assert.equal(decodeAmmInstructionData(buy.data).edgeInLamports, 2_000_000_000n);

  const sell = buildSellInstruction({
    programId: PROGRAM,
    seller: creator,
    sellerTokenAccount: KEYS[4],
    mint,
    tokensIn: 500n,
    minEdgeOutLamports: 3n,
  });
  assert.equal(sell.data.length, 17);
  assert.equal(sell.keys.length, 11);
  assert.equal(sell.data[0], AMM_IX.SELL);
  assert.equal(decodeAmmInstructionData(sell.data).tokensIn, 500n);
  assert.equal(decodeAmmInstructionData(sell.data).minEdgeOutLamports, 3n);

  const withdraw = buildWithdrawTreasuryInstruction({
    programId: PROGRAM,
    authority,
    amountLamports: 777n,
    recipient: KEYS[5],
  });
  assert.equal(withdraw.data.length, 9);
  assert.equal(withdraw.keys.length, 5);
  assert.equal(withdraw.data[0], AMM_IX.WITHDRAW_TREASURY);
  assert.equal(decodeAmmInstructionData(withdraw.data).amountLamports, 777n);
});

test("buy quote matches exact u128 fee split and constant-product math", () => {
  const quote = computeBuyQuote({
    edgeInLamports: 1_000_000_000n,
    tradeFeeBps: 100,
    burnShareBps: 5000,
    graduated: false,
    ...basePool(),
    graduationEdgeLamports: AMM_DEFAULTS.graduationEdgeLamports,
  });
  // fee = 1e9 * 100 / 10000 = 10_000_000; burn = 5_000_000; treasury = 5_000_000
  assert.equal(quote.fee, 10_000_000n);
  assert.equal(quote.burnFee, 5_000_000n);
  assert.equal(quote.treasuryFee, 5_000_000n);
  assert.equal(quote.netEdge, 990_000_000n);
  const eRes = AMM_DEFAULTS.virtualEdgeLamports;
  const tRes = 1_073_000_000_000_000n;
  const expectedTokens = (990_000_000n * tRes) / (eRes + 990_000_000n);
  assert.equal(quote.tokensOut, expectedTokens);
  assert.equal(quote.newRealEdgeReserves, 990_000_000n);
  assert.equal(quote.newVirtualEdgeReserves, eRes + 990_000_000n);
  assert.equal(quote.newRealTokenReserves, 1_000_000_000_000_000n - expectedTokens);
  assert.equal(quote.newVirtualTokenReserves, tRes - expectedTokens);
  assert.equal(quote.graduatedNow, false);

  assert.throws(
    () =>
      computeBuyQuote({
        edgeInLamports: 1_000_000_000n,
        minTokensOut: expectedTokens + 1n,
        ...basePool(),
      }),
    /slippage/,
  );

  // Fee rounding floors toward zero like Rust integer division.
  const small = computeBuyQuote({
    edgeInLamports: 9_999n,
    tradeFeeBps: 100,
    burnShareBps: 5000,
    ...basePool(),
  });
  assert.equal(small.fee, 99n); // 9999*100/10000 = 99
  assert.equal(small.burnFee, 49n); // 99*5000/10000 = 49
  assert.equal(small.treasuryFee, 50n);
});

test("buy quote triggers graduation at configured real edge threshold", () => {
  const pool = basePool({
    realEdgeReserves: 49_000_000_000_000n,
    virtualEdgeReserves: 15_000_000_000_000n + 49_000_000_000_000n,
    realTokenReserves: 900_000_000_000_000n,
    virtualTokenReserves: 973_000_000_000_000n,
  });
  const quote = computeBuyQuote({
    edgeInLamports: 2_000_000_000_000n,
    tradeFeeBps: 100,
    burnShareBps: 5000,
    graduated: false,
    ...pool,
    graduationEdgeLamports: 50_000_000_000_000n,
  });
  assert.equal(quote.newRealEdgeReserves >= 50_000_000_000_000n, true);
  assert.equal(quote.graduatedNow, true);
  assert.equal(quote.graduated, true);
  assert.equal(graduationProgressPct(pool, 50_000_000_000_000n), 98);
  assert.equal(graduationProgressPct({ ...pool, graduated: 1 }, 50_000_000_000_000n), 100);
});

test("sell quote matches exact fee split, reserves and cap checks", () => {
  // After a 1 EDGE buy, sell the bought tokens back.
  const buy = computeBuyQuote({
    edgeInLamports: 1_000_000_000n,
    ...basePool(),
  });
  const quote = computeSellQuote({
    tokensIn: buy.tokensOut,
    tradeFeeBps: 100,
    burnShareBps: 5000,
    graduated: false,
    ...basePool(),
    realEdgeReserves: buy.newRealEdgeReserves,
    virtualEdgeReserves: buy.newVirtualEdgeReserves,
    realTokenReserves: buy.newRealTokenReserves,
    virtualTokenReserves: buy.newVirtualTokenReserves,
  });
  const expectedGross =
    (buy.tokensOut * buy.newVirtualEdgeReserves) /
    (buy.newVirtualTokenReserves + buy.tokensOut);
  assert.equal(quote.grossEdgeOut, expectedGross);
  assert.equal(quote.fee, (expectedGross * 100n) / 10000n);
  assert.equal(quote.netEdgeOut, expectedGross - quote.fee);
  assert.equal(quote.newRealEdgeReserves, buy.newRealEdgeReserves - expectedGross);
  assert.equal(quote.newRealTokenReserves, buy.newRealTokenReserves + buy.tokensOut);
  assert.equal(quote.newVirtualTokenReserves, buy.newVirtualTokenReserves + buy.tokensOut);

  // Selling more than real edge can cover is rejected instead of draining.
  assert.throws(
    () =>
      computeSellQuote({
        tokensIn: 100_000_000_000_000n,
        ...basePool(),
        realEdgeReserves: 1n,
      }),
    /real \$PQSOL reserves/,
  );
  assert.throws(
    () =>
      computeSellQuote({
        tokensIn: buy.tokensOut,
        minEdgeOutLamports: quote.netEdgeOut + 1n,
        ...basePool(),
        realEdgeReserves: buy.newRealEdgeReserves,
        virtualEdgeReserves: buy.newVirtualEdgeReserves,
        realTokenReserves: buy.newRealTokenReserves,
        virtualTokenReserves: buy.newVirtualTokenReserves,
      }),
    /slippage/,
  );
});

test("price, market cap and graduation helpers are consistent", () => {
  const pool = basePool({
    realEdgeReserves: 10_000_000_000_000n,
    virtualEdgeReserves: 25_000_000_000_000n,
    realTokenReserves: 900_000_000_000_000n,
    virtualTokenReserves: 973_000_000_000_000n,
  });
  // active pre-graduation = virtual reserves
  const price = poolPriceEdge(pool);
  const expectedPrice = 25000 / 973_000_000;
  assert.ok(Math.abs(price - expectedPrice) / expectedPrice < 1e-9);
  const cap = poolMarketCapEdge(pool);
  assert.ok(Math.abs(cap - price * 1_000_000_000) / cap < 1e-9);
  assert.equal(graduationProgressPct(pool, 50_000_000_000_000n), 20);
  const graduatedPool = { ...pool, graduated: 1 };
  const graduatedPrice = poolPriceEdge(graduatedPool);
  assert.ok(
    Math.abs(graduatedPrice - 10000 / 900_000_000) /
      graduatedPrice < 1e-9,
  );
});

test("program log formatters and strict parsers round-trip", () => {
  const user = KEYS[1].toBase58();
  const recipient = KEYS[2].toBase58();
  const returnLine = formatReturnLog(user, recipient, 2_000_000n);
  assert.equal(returnLine, `EDGE_RETURN:${user}:${recipient}:2000000:2000`);
  assert.deepEqual(parseReturnLog(`Program log: ${returnLine}`), {
    user,
    mainnetRecipient: recipient,
    amountLamports: 2_000_000n,
    splRaw: 2_000n,
  });
  assert.equal(parseReturnLog("EDGE_RETURN:bad"), null);

  const tradeLine = formatTradeLog({
    side: "buy",
    mint: KEYS[3],
    trader: KEYS[4],
    edgeAmount: 1_000_000_000n,
    tokenAmount: 123_456n,
    fee: 10_000_000n,
  });
  assert.deepEqual(parseTradeLog(`Program log: ${tradeLine}`), {
    side: "buy",
    mint: KEYS[3].toBase58(),
    trader: KEYS[4].toBase58(),
    edgeAmount: 1_000_000_000n,
    tokenAmount: 123_456n,
    fee: 10_000_000n,
  });
  assert.equal(
    parseTradeLog(
      formatTradeLog({
        side: "sell",
        mint: KEYS[3],
        trader: KEYS[4],
        edgeAmount: 5n,
        tokenAmount: 6n,
        fee: 1n,
      }),
    ).side,
    "sell",
  );
  assert.throws(() => formatTradeLog({ side: "swap", mint: KEYS[3], trader: KEYS[4], edgeAmount: 1n, tokenAmount: 1n, fee: 1n }), /side/);
  // Different program id sanity check.
  assert.notEqual(derivePoolPda(PROGRAM, KEYS[2]).toBase58(), derivePoolPda(OTHER_PROGRAM, KEYS[2]).toBase58());
});

