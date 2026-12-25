import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  PQSOL_CONFIG,
  base58Encode,
  base58Decode,
  bytesToHex,
  generateMlDsa44Keypair,
  deriveMlDsa44Keypair,
  signMlDsa44,
  verifyMlDsa44,
  compileV2Message,
  buildSignedV2Transaction,
  computeV2TxId,
  deriveBridgeConfigPda,
  deriveBridgeVaultPda,
  deriveProcessedDepositPda,
  deriveMarketConfigPda,
  deriveBurnSinkPda,
  deriveTreasuryPda,
  derivePoolPda,
  deriveEdgeVaultPda,
  deriveTokenVaultPda,
  deriveEscrowPda,
  deriveEscrowVaultPda,
  depositIdForSignature,
  decodePool,
  decodeMarketConfig,
  buildBuyInstruction,
  buildSellInstruction,
  buildCreateMarketInstruction,
  buildReturnToMainnetInstruction,
  buildCreateScheduleInstruction,
  buildClaimScheduleInstruction,
  buildCancelScheduleInstruction,
  quoteBuy,
  quoteSell,
  PqsolClient,
} from "../index.js";

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i);
const BLOCKHASH_BYTES = new Uint8Array(32).fill(7);
const BLOCKHASH = base58Encode(BLOCKHASH_BYTES);
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MAINNET_KNOWN = "CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb";
const KNOWN_TXID =
  "6677ed52af4da7d846c4c00c7c3a1d8494c1b4c61c323a491d508cac04a5c058";
const TOKEN_DECIMALS = 6;

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    const call = { url: String(url), method: init.method ?? "GET", body };
    calls.push(call);
    const out = await handler(call);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function rpcOk(body, result) {
  return { jsonrpc: "2.0", id: body.id, result };
}

function parseV2Message(raw) {
  assert.equal(raw[0], 0x82);
  let bits = Buffer.from(raw.subarray(4, 8)).readUInt32LE(0);
  let cfgCount = 0;
  while (bits) {
    cfgCount += bits & 1;
    bits >>>= 1;
  }
  const numIx = raw[40];
  const numKeys = raw[41];
  let off = 42;
  const keys = [];
  for (let i = 0; i < numKeys; i++) {
    keys.push(raw.subarray(off, off + 32));
    off += 32;
  }
  off += cfgCount * 4;
  const headers = [];
  for (let i = 0; i < numIx; i++) {
    headers.push({
      programIdIndex: raw[off],
      nAcct: raw[off + 1],
      dataLen: raw.readUInt16LE(off + 2),
    });
    off += 4;
  }
  const ixs = [];
  for (const h of headers) {
    const accounts = Array.from(raw.subarray(off, off + h.nAcct));
    off += h.nAcct;
    const data = Buffer.from(raw.subarray(off, off + h.dataLen));
    off += h.dataLen;
    ixs.push({ programIdIndex: h.programIdIndex, accounts, data });
  }
  return { messageLen: off, keys, ixs };
}

function makePoolBuffer() {
  const mint = Keypair.generate().publicKey;
  const creator = Keypair.generate().publicKey;
  const tokenVault = Keypair.generate().publicKey;
  const edgeVault = Keypair.generate().publicKey;
  const buf = Buffer.alloc(396);
  buf.write("EDGPOL01", 0, "ascii");
  mint.toBuffer().copy(buf, 8);
  creator.toBuffer().copy(buf, 40);
  tokenVault.toBuffer().copy(buf, 72);
  edgeVault.toBuffer().copy(buf, 104);
  buf.writeBigUInt64LE(150_000_000_000_000n, 136);
  buf.writeBigUInt64LE(1_073_000_000_000_000n, 144);
  buf.writeBigUInt64LE(7_000_000_000n, 152);
  buf.writeBigUInt64LE(999_000_000_000_000n, 160);
  buf.writeBigUInt64LE(1_000_000_000_000_000n, 168);
  buf.writeBigUInt64LE(123n, 176);
  buf.writeBigUInt64LE(0n, 184);
  buf.writeBigUInt64LE(456n, 192);
  buf.writeBigUInt64LE(7n, 200);
  buf[208] = 0;
  buf[209] = 6;
  buf[210] = 254;
  buf[211] = 253;
  buf[212] = 252;
  const name = Buffer.from("Verge", "utf8");
  buf[213] = name.length;
  name.copy(buf, 214);
  const symbol = Buffer.from("VRG", "utf8");
  buf[246] = symbol.length;
  symbol.copy(buf, 247);
  const uri = Buffer.from("https://pqsol.xyz/api/metadata/abc.json", "utf8");
  buf[257] = uri.length;
  uri.copy(buf, 258);
  return { buf, mint: mint.toBase58(), creator: creator.toBase58(), tokenVault: tokenVault.toBase58(), edgeVault: edgeVault.toBase58() };
}

/* ------------------------------------------------------------------ */
/* config + primitives                                                 */
/* ------------------------------------------------------------------ */

test("PQSOL_CONFIG has verified PQSOL mainnet-0 constants", () => {
  assert.equal(PQSOL_CONFIG.rpcUrl, "https://pqsol.xyz/rpc");
  assert.equal(PQSOL_CONFIG.wsUrl, "wss://pqsol.xyz/rpc");
  assert.equal(PQSOL_CONFIG.genesisHash, "5CBW3bqeDjRyN49hdLoCycZGhUgTRcwBw3PZgkmd1yCF");
  assert.equal(PQSOL_CONFIG.shredVersion, 5209);
  assert.equal(PQSOL_CONFIG.edgeBridge, "ASQwY8JA3ieFwCwZQ16Ux4WUpTrn9CyoZjUSTuxXbq1V");
  assert.equal(PQSOL_CONFIG.edgeAmm, "6KVLS1MCAWVFaVvEKWT7YePB93QcFiP4aRnJCNMAp35K");
  assert.equal(PQSOL_CONFIG.edgeEscrow, "6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS");
  assert.equal(PQSOL_CONFIG.mainnetMint, "kDSSosY1N6kYikrfgfLUnE587xqgXKZtdKjeXAupump");
  assert.equal(Object.isFrozen(PQSOL_CONFIG), true);
});

test("base58 / hex helpers round-trip", () => {
  assert.equal(base58Encode(BLOCKHASH_BYTES), "US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx");
  assert.deepEqual(Array.from(base58Decode(BLOCKHASH)), Array.from(BLOCKHASH_BYTES));
  assert.equal(bytesToHex(Uint8Array.of(0, 15, 255)), "000fff");
  assert.throws(() => base58Decode("0OIl"), /invalid base58/);
});

/* ------------------------------------------------------------------ */
/* ML-DSA-44 V2                                                        */
/* ------------------------------------------------------------------ */

test("deriveMlDsa44Keypair is deterministic with the SIMD-0759 address", () => {
  const a = deriveMlDsa44Keypair(SEED);
  const b = deriveMlDsa44Keypair(SEED);
  assert.equal(a.scheme, 1);
  assert.equal(a.type, "ml-dsa-44");
  assert.equal(a.addressBase58, "ANs5WiVVQwFjf89gEkMyDbSHCfKm2UznpRjMCkhfaRGz");
  assert.equal(a.bump, 253);
  assert.equal(a.publicKey.length, 1312);
  assert.equal(a.secretKey.length, 2560);
  assert.equal(a.addressBase58, b.addressBase58);
  assert.deepEqual(Buffer.from(a.publicKey), Buffer.from(b.publicKey));
  assert.throws(() => deriveMlDsa44Keypair(new Uint8Array(31)), /32 bytes/);

  const gen = generateMlDsa44Keypair();
  assert.equal(gen.publicKey.length, 1312);
  assert.notEqual(gen.addressBase58, a.addressBase58);
});

test("signMlDsa44 / verifyMlDsa44 accept valid signatures and reject tampering", () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const message = Uint8Array.from([0x82, 1, 2, 3, 4, 5, 6, 7]);
  const signature = signMlDsa44(message, kp);
  assert.equal(signature.length, 2420);
  const base = { signature, message, publicKey: kp.publicKey, address: kp.addressBase58, bump: kp.bump };
  assert.equal(verifyMlDsa44(base), true);

  const bitFlipped = signature.slice();
  bitFlipped[1337] ^= 0x01;
  assert.equal(verifyMlDsa44({ ...base, signature: bitFlipped }), false);

  const msgFlipped = message.slice();
  msgFlipped[3] ^= 0x80;
  assert.equal(verifyMlDsa44({ ...base, message: msgFlipped }), false);

  const other = deriveMlDsa44Keypair(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  assert.equal(verifyMlDsa44({ ...base, publicKey: other.publicKey }), false);
  assert.equal(verifyMlDsa44({ ...base, address: other.addressBase58, bump: other.bump }), false);
  assert.equal(verifyMlDsa44({ ...base, bump: (kp.bump + 1) & 0xff }), false);
  assert.equal(verifyMlDsa44({ ...base, signature: signature.subarray(0, 100) }), false);
  assert.equal(verifyMlDsa44({ ...base, bump: null }), true);
});

test("computeV2TxId matches exact BLAKE3 domain vectors", () => {
  assert.equal(
    computeV2TxId(Uint8Array.of(1, 2, 3)),
    "42117fe1b4ec74545cadd65db720168ec757fc55dfdb7c824e77d04251ff5614",
  );
  assert.equal(
    computeV2TxId(new Uint8Array(0)),
    "794a539e81ca6392362871431c3db146c088f025db658ed4d7047d6f7e4cf7b8",
  );
  assert.match(computeV2TxId(Uint8Array.of(9)), /^[0-9a-f]{64}$/);
});

test("compileV2Message builds exact 164-byte SIMD-0385/0759 V2 message", () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const recipient = Keypair.generate().publicKey;
  const ix = SystemProgram.transfer({
    fromPubkey: kp.address,
    toPubkey: recipient,
    lamports: 1000n,
  });
  const first = compileV2Message({
    feePayer: kp.addressBase58,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
  });
  const second = compileV2Message({
    feePayer: kp.addressBase58,
    recentBlockhash: BLOCKHASH_BYTES,
    instructions: [ix],
  });
  assert.deepEqual(Array.from(first.messageBytes), Array.from(second.messageBytes));
  assert.equal(first.messageBytes.length, 164);
  assert.equal(first.messageBytes[0], 0x82);
  assert.deepEqual(Array.from(first.messageBytes.subarray(1, 4)), [1, 0, 1]);
  assert.equal(Buffer.from(first.messageBytes.subarray(4, 8)).readUInt32LE(0), 0b1100);
  assert.deepEqual(
    Buffer.from(first.messageBytes.subarray(8, 40)),
    Buffer.from(BLOCKHASH_BYTES),
  );
  assert.equal(first.messageBytes[40], 1);
  assert.equal(first.messageBytes[41], 3);
  assert.equal(first.numRequiredSignatures, 1);
  assert.deepEqual(first.accountKeys.map((k) => k.toBase58()), [
    kp.addressBase58,
    recipient.toBase58(),
    SYSTEM_PROGRAM,
  ]);
  assert.deepEqual(first.signerKeys.map((k) => k.toBase58()), [kp.addressBase58]);

  assert.throws(
    () => compileV2Message({ feePayer: kp.address, recentBlockhash: BLOCKHASH, instructions: [] }),
    /at least one instruction/,
  );
  assert.throws(
    () => compileV2Message({ feePayer: kp.address, recentBlockhash: "abc", instructions: [ix] }),
    /32 bytes/,
  );
});

test("buildSignedV2Transaction matches backend wire bytes and txid", () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const dest = new PublicKey(MAINNET_KNOWN);
  const ix = SystemProgram.transfer({ fromPubkey: kp.address, toPubkey: dest, lamports: 1000n });
  const built = buildSignedV2Transaction({
    feePayer: kp.addressBase58,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
    signers: [kp],
  });
  assert.equal(built.messageBytes.length, 164);
  assert.equal(built.wireBytes.length, 3898);
  assert.equal(built.base64.length, 5200);
  assert.equal(built.txid, KNOWN_TXID);
  assert.equal(built.txid, computeV2TxId(built.messageBytes));
  assert.equal(built.signatures.length, 1);
  assert.equal(built.signatures[0].scheme, "ml-dsa-44");
  assert.equal(built.signatures[0].bump, kp.bump);
  assert.equal(built.signatures[0].publicKeyBytes, 1312);
  assert.equal(built.signatures[0].signatureBytes, 2420);

  const typed = built.wireBytes.subarray(built.messageBytes.length);
  assert.equal(typed.length, 1 + 1 + 1312 + 2420);
  assert.equal(typed[0], 0x01);
  assert.equal(typed[1], kp.bump);
  assert.deepEqual(Buffer.from(typed.subarray(2, 2 + 1312)), Buffer.from(kp.publicKey));
  const embeddedSig = typed.subarray(2 + 1312);
  assert.equal(
    verifyMlDsa44({
      signature: embeddedSig,
      message: built.messageBytes,
      publicKey: kp.publicKey,
      address: kp.addressBase58,
      bump: kp.bump,
    }),
    true,
  );
  assert.deepEqual(
    Buffer.from(built.base64, "base64"),
    Buffer.from(built.wireBytes),
  );
  assert.equal(
    Buffer.from(built.wireBytes.subarray(0, 16)).toString("hex"),
    "820100010c0000000707070707070707",
  );
});

test("buildSignedV2Transaction supports ML-DSA-44 + web3 Ed25519 Keypair mixed signers", () => {
  const creator = deriveMlDsa44Keypair(SEED);
  const mint = Keypair.generate();
  const ix = buildCreateMarketInstruction({
    creator: creator.address,
    name: "Flint",
    symbol: "FLNT",
    uri: "https://pqsol.xyz/api/metadata/flint.json",
    mint: mint.publicKey,
  });
  const compiled = compileV2Message({
    feePayer: creator.address,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
  });
  const built = buildSignedV2Transaction({
    feePayer: creator.address,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
    signers: [creator, mint],
  });
  assert.equal(compiled.numRequiredSignatures, 2);
  assert.deepEqual(
    compiled.signerKeys.map((k) => k.toBase58()),
    [creator.addressBase58, mint.publicKey.toBase58()],
  );
  assert.equal(built.signatures.length, 2);
  assert.deepEqual(built.signatures.map((s) => s.scheme), ["ml-dsa-44", "ed25519"]);
  assert.equal(built.wireBytes.length, compiled.messageBytes.length + 3734 + 65);
  assert.equal(built.txid, computeV2TxId(compiled.messageBytes));

  // Verify the embedded Ed25519 signature with Node crypto (PKCS#8/SPKI wrappers).
  const edSig = built.signatures[1].signature;
  assert.equal(edSig.length, 64);
  const spki = Buffer.from("302a300506032b6570032100", "hex");
  const key = crypto.createPublicKey({
    key: Buffer.concat([spki, Buffer.from(mint.publicKey.toBytes())]),
    format: "der",
    type: "spki",
  });
  assert.equal(crypto.verify(null, built.messageBytes, key, Buffer.from(edSig)), true);

  assert.throws(
    () =>
      buildSignedV2Transaction({
        feePayer: creator.address,
        recentBlockhash: BLOCKHASH,
        instructions: [ix],
        signers: [creator],
      }),
    /missing signer/,
  );
});

/* ------------------------------------------------------------------ */
/* PDAs + decoders                                                     */
/* ------------------------------------------------------------------ */

test("PDA helpers match deploy.json mainnet PDAs and exact seeds", () => {
  assert.equal(deriveBridgeConfigPda().toBase58(), "Bri8puQyC3qKG7gLwocjDJXpdkDjf2dxRaZdAaPSGDHG");
  assert.equal(deriveBridgeVaultPda().toBase58(), "5YXCMi8wod6adkCQbveQiKeXqmPubw8hghtK4VioMfbC");
  assert.equal(deriveMarketConfigPda().toBase58(), "HvSGaFCBCnzctLKRQq5EMqB9x7PkHYk1CPAqT262apji");
  assert.equal(deriveBurnSinkPda().toBase58(), "5QJEtH3ZZYzsgqruUA5QhjsmfwyGGKj2UH7jxyXVFuXd");
  assert.equal(deriveTreasuryPda().toBase58(), "F5rGNALvz9aSLXTts11Sw7sbhLMBb6sHP12Vqupjg8yh");

  const bridge = new PublicKey(PQSOL_CONFIG.edgeBridge);
  const program = Keypair.generate().publicKey;
  const [cfg] = PublicKey.findProgramAddressSync([Buffer.from("edge-bridge-config")], program);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("edge-bridge-vault")], program);
  assert.ok(deriveBridgeConfigPda(program).equals(cfg));
  assert.ok(deriveBridgeVaultPda(program).equals(vault));

  const depositId = depositIdForSignature("5".repeat(88));
  assert.equal(depositId.length, 32);
  const [processed] = PublicKey.findProgramAddressSync(
    [Buffer.from("deposit"), Buffer.from(depositId)],
    bridge,
  );
  assert.ok(deriveProcessedDepositPda(bridge, depositId).equals(processed));
  assert.equal(
    Buffer.from(depositIdForSignature("abc")).toString("hex"),
    crypto.createHash("sha256").update("abc").digest("hex"),
  );

  const amm = new PublicKey(PQSOL_CONFIG.edgeAmm);
  const mint = Keypair.generate().publicKey;
  for (const [seed, helper] of [
    ["pool", derivePoolPda],
    ["edge-vault", deriveEdgeVaultPda],
    ["token-vault", deriveTokenVaultPda],
  ]) {
    const [expected] = PublicKey.findProgramAddressSync(
      [Buffer.from(seed), mint.toBuffer()],
      amm,
    );
    assert.ok(helper(amm, mint).equals(expected));
  }

  const escrowProgram = new PublicKey(PQSOL_CONFIG.edgeEscrow);
  const sender = Keypair.generate().publicKey;
  const scheduleIdLe = Buffer.alloc(8);
  scheduleIdLe.writeBigUInt64LE(42n);
  const [escrow] = PublicKey.findProgramAddressSync(
    [Buffer.from("escrow"), sender.toBuffer(), scheduleIdLe],
    escrowProgram,
  );
  assert.ok(deriveEscrowPda(escrowProgram, sender, 42n).equals(escrow));
  const [escrowVault] = PublicKey.findProgramAddressSync(
    [Buffer.from("escrow-vault"), escrow.toBuffer()],
    escrowProgram,
  );
  assert.ok(deriveEscrowVaultPda(escrowProgram, escrow).equals(escrowVault));
});

test("decodePool and decodeMarketConfig match exact account layouts", () => {
  const { buf, mint, creator, tokenVault, edgeVault } = makePoolBuffer();
  const pool = decodePool(buf);
  assert.equal(pool.mint, mint);
  assert.equal(pool.creator, creator);
  assert.equal(pool.tokenVault, tokenVault);
  assert.equal(pool.edgeVault, edgeVault);
  assert.equal(pool.virtualEdgeReserves, 150_000_000_000_000n);
  assert.equal(pool.virtualTokenReserves, 1_073_000_000_000_000n);
  assert.equal(pool.realEdgeReserves, 7_000_000_000n);
  assert.equal(pool.realTokenReserves, 999_000_000_000_000n);
  assert.equal(pool.totalSupply, 1_000_000_000_000_000n);
  assert.equal(pool.createdSlot, 123n);
  assert.equal(pool.volumeEdge, 456n);
  assert.equal(pool.tradeCount, 7n);
  assert.equal(pool.decimals, 6);
  assert.equal(pool.name, "Verge");
  assert.equal(pool.symbol, "VRG");
  assert.equal(pool.uri, "https://pqsol.xyz/api/metadata/abc.json");
  assert.throws(() => decodePool(buf.subarray(0, 395)), /396 bytes/);
  const bad = Buffer.from(buf);
  bad[0] = 0x58;
  assert.throws(() => decodePool(bad), /discriminator/);

  const authority = Keypair.generate().publicKey;
  const cfg = Buffer.alloc(146);
  cfg.write("EDGAMM01", 0, "ascii");
  authority.toBuffer().copy(cfg, 8);
  cfg.writeBigUInt64LE(1_000_000_000_000n, 40);
  cfg.writeUInt16LE(100, 48);
  cfg.writeUInt16LE(8000, 50);
  cfg.writeBigUInt64LE(500_000_000_000_000n, 52);
  cfg.writeBigUInt64LE(150_000_000_000_000n, 60);
  cfg.writeBigUInt64LE(5n, 68);
  cfg.writeBigUInt64LE(12_345n, 76);
  cfg.writeBigUInt64LE(1_000n, 84);
  cfg.writeBigUInt64LE(500n, 92);
  cfg.writeBigUInt64LE(9n, 132);
  cfg[140] = 0;
  cfg[141] = 255;
  cfg[142] = 254;
  cfg[143] = 253;
  cfg.writeUInt16LE(7, 144);
  const decoded = decodeMarketConfig(cfg);
  assert.equal(decoded.authority, authority.toBase58());
  assert.equal(decoded.launchFeeLamports, 1_000_000_000_000n);
  assert.equal(decoded.tradeFeeBps, 100);
  assert.equal(decoded.burnShareBps, 8000);
  assert.equal(decoded.graduationEdgeLamports, 500_000_000_000_000n);
  assert.equal(decoded.virtualEdgeLamports, 150_000_000_000_000n);
  assert.equal(decoded.totalMarkets, 5n);
  assert.equal(decoded.totalVolumeEdge, 12_345n);
  assert.equal(decoded.totalFeesCollected, 1_000n);
  assert.equal(decoded.totalFeesBurned, 500n);
  assert.equal(decoded.totalTrades, 9n);
  assert.equal(decoded.configBump, 255);
  assert.equal(decoded.burnBump, 254);
  assert.equal(decoded.treasuryBump, 253);
  assert.equal(decoded.pad, 7);
  const badCfg = Buffer.from(cfg);
  badCfg[0] = 0x58;
  assert.throws(() => decodeMarketConfig(badCfg), /discriminator/);
});

/* ------------------------------------------------------------------ */
/* instruction builders                                                */
/* ------------------------------------------------------------------ */

test("buildBuyInstruction / buildSellInstruction encode exact bytes and account roles", () => {
  const trader = Keypair.generate().publicKey;
  const ata = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const edgeIn = 1_000_000_000n;
  const minOut = 123n;
  const buy = buildBuyInstruction({
    buyer: trader,
    buyerTokenAccount: ata,
    mint,
    edgeInLamports: edgeIn,
    minTokensOut: minOut,
  });
  assert.ok(buy.programId.equals(new PublicKey(PQSOL_CONFIG.edgeAmm)));
  assert.equal(buy.data.length, 17);
  assert.equal(buy.data[0], 2);
  assert.equal(buy.data.readBigUInt64LE(1), edgeIn);
  assert.equal(buy.data.readBigUInt64LE(9), minOut);
  assert.equal(buy.keys.length, 11);
  assert.ok(buy.keys[0].pubkey.equals(trader));
  assert.equal(buy.keys[0].isSigner, true);
  assert.equal(buy.keys[0].isWritable, true);
  assert.ok(buy.keys[1].pubkey.equals(deriveMarketConfigPda(PQSOL_CONFIG.edgeAmm)));
  assert.ok(buy.keys[2].pubkey.equals(deriveBurnSinkPda(PQSOL_CONFIG.edgeAmm)));
  assert.ok(buy.keys[3].pubkey.equals(deriveTreasuryPda(PQSOL_CONFIG.edgeAmm)));
  assert.ok(buy.keys[4].pubkey.equals(mint));
  assert.equal(buy.keys[4].isWritable, false);
  assert.ok(buy.keys[5].pubkey.equals(derivePoolPda(PQSOL_CONFIG.edgeAmm, mint)));
  assert.ok(buy.keys[6].pubkey.equals(deriveEdgeVaultPda(PQSOL_CONFIG.edgeAmm, mint)));
  assert.ok(buy.keys[7].pubkey.equals(deriveTokenVaultPda(PQSOL_CONFIG.edgeAmm, mint)));
  assert.ok(buy.keys[8].pubkey.equals(ata));
  assert.deepEqual(
    buy.keys.map((k) => [k.isSigner, k.isWritable]),
    [
      [true, true],
      [false, true],
      [false, true],
      [false, true],
      [false, false],
      [false, true],
      [false, true],
      [false, true],
      [false, true],
      [false, false],
      [false, false],
    ],
  );
  assert.equal(buy.keys[9].pubkey.toBase58(), TOKEN_PROGRAM);
  assert.equal(buy.keys[10].pubkey.toBase58(), SYSTEM_PROGRAM);

  const tokensIn = 500n;
  const minEdgeOut = 3n;
  const sell = buildSellInstruction({
    seller: trader,
    sellerTokenAccount: ata,
    mint,
    tokensIn,
    minEdgeOutLamports: minEdgeOut,
  });
  assert.equal(sell.data.length, 17);
  assert.equal(sell.data[0], 3);
  assert.equal(sell.data.readBigUInt64LE(1), tokensIn);
  assert.equal(sell.data.readBigUInt64LE(9), minEdgeOut);
  assert.equal(sell.keys.length, 11);
  assert.ok(sell.keys[0].pubkey.equals(trader));
  assert.ok(sell.keys[8].pubkey.equals(ata));
  // buyerTokenAccount omitted defaults to trader (backend parity).
  const sellDefault = buildSellInstruction({ seller: trader, mint, tokensIn: 1n });
  assert.ok(sellDefault.keys[8].pubkey.equals(trader));
});

test("buildCreateMarketInstruction encodes exact payload and 12 accounts", () => {
  const creator = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const name = "Verge";
  const symbol = "VRG";
  const uri = "https://pqsol.xyz/api/metadata/abc.json";
  const ix = buildCreateMarketInstruction({
    creator,
    name,
    symbol,
    uri,
    initialBuyEdgeLamports: 2_000_000n,
    minTokensOut: 42n,
    mint,
  });
  assert.ok(ix.programId.equals(new PublicKey(PQSOL_CONFIG.edgeAmm)));
  assert.equal(ix.data[0], 1);
  let off = 1;
  assert.equal(ix.data[off++], name.length);
  assert.equal(ix.data.subarray(off, off + name.length).toString("utf8"), name);
  off += name.length;
  assert.equal(ix.data[off++], symbol.length);
  assert.equal(ix.data.subarray(off, off + symbol.length).toString("utf8"), symbol);
  off += symbol.length;
  assert.equal(ix.data[off++], uri.length);
  assert.equal(ix.data.subarray(off, off + uri.length).toString("utf8"), uri);
  off += uri.length;
  assert.equal(ix.data.readBigUInt64LE(off), 2_000_000n);
  assert.equal(ix.data.readBigUInt64LE(off + 8), 42n);
  assert.equal(ix.data.length, off + 16);

  assert.equal(ix.keys.length, 12);
  assert.ok(ix.keys[0].pubkey.equals(creator));
  assert.equal(ix.keys[0].isSigner, true);
  assert.ok(ix.keys[1].pubkey.equals(deriveMarketConfigPda(PQSOL_CONFIG.edgeAmm)));
  assert.ok(ix.keys[2].pubkey.equals(deriveBurnSinkPda(PQSOL_CONFIG.edgeAmm)));
  assert.ok(ix.keys[3].pubkey.equals(deriveTreasuryPda(PQSOL_CONFIG.edgeAmm)));
  assert.ok(ix.keys[4].pubkey.equals(mint));
  assert.equal(ix.keys[4].isSigner, true);
  assert.equal(ix.keys[4].isWritable, true);
  assert.ok(ix.keys[5].pubkey.equals(derivePoolPda(PQSOL_CONFIG.edgeAmm, mint)));
  assert.ok(ix.keys[6].pubkey.equals(deriveEdgeVaultPda(PQSOL_CONFIG.edgeAmm, mint)));
  assert.ok(ix.keys[7].pubkey.equals(deriveTokenVaultPda(PQSOL_CONFIG.edgeAmm, mint)));
  assert.ok(ix.keys[8].pubkey.equals(creator));
  assert.equal(ix.keys[9].pubkey.toBase58(), TOKEN_PROGRAM);
  assert.equal(ix.keys[10].pubkey.toBase58(), SYSTEM_PROGRAM);
  assert.ok(ix.keys[11].pubkey.equals(SYSVAR_RENT_PUBKEY));

  const ata = Keypair.generate().publicKey;
  const withAta = buildCreateMarketInstruction({
    creator,
    name: "X",
    symbol: "X",
    mint,
    creatorTokenAccount: ata,
  });
  assert.ok(withAta.keys[8].pubkey.equals(ata));
  assert.throws(
    () => buildCreateMarketInstruction({ creator, name: "x".repeat(33), symbol: "X", mint }),
    /at most 32 bytes/,
  );
});

test("buildReturnToMainnetInstruction encodes 41-byte bridge payload", () => {
  const user = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const amount = 2_500_000_000n;
  const ix = buildReturnToMainnetInstruction({
    user,
    amountLamports: amount,
    mainnetRecipient: recipient,
  });
  assert.ok(ix.programId.equals(new PublicKey(PQSOL_CONFIG.edgeBridge)));
  assert.equal(ix.data.length, 41);
  assert.equal(ix.data[0], 2);
  assert.equal(ix.data.readBigUInt64LE(1), amount);
  assert.deepEqual(
    ix.data.subarray(9, 41),
    Buffer.from(recipient.toBytes()),
  );
  assert.equal(ix.keys.length, 4);
  assert.ok(ix.keys[0].pubkey.equals(user));
  assert.equal(ix.keys[0].isSigner, true);
  assert.equal(ix.keys[0].isWritable, true);
  assert.ok(ix.keys[1].pubkey.equals(deriveBridgeConfigPda()));
  assert.ok(ix.keys[2].pubkey.equals(deriveBridgeVaultPda()));
  assert.equal(ix.keys[3].pubkey.toBase58(), SYSTEM_PROGRAM);
});

test("schedule builders encode exact edge-escrow payloads, accounts and validation", () => {
  const sender = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const scheduleId = 42n;
  const amount = 5_000_000_000n;
  const unlockTimestamp = 1_700_000_000n;
  const unlockSlot = 1_000n;
  const minBalance = 2_000_000_000n;
  const memo = "hello";
  const escrowPda = deriveEscrowPda(PQSOL_CONFIG.edgeEscrow, sender, scheduleId);
  const vaultPda = deriveEscrowVaultPda(PQSOL_CONFIG.edgeEscrow, escrowPda);

  const create = buildCreateScheduleInstruction({
    sender,
    recipient,
    scheduleId,
    amountLamports: amount,
    unlockTimestamp,
    unlockSlot,
    minRecipientBalance: minBalance,
    cancellable: true,
    memo,
  });
  assert.ok(create.programId.equals(new PublicKey(PQSOL_CONFIG.edgeEscrow)));
  assert.equal(create.data.length, 43 + memo.length);
  assert.equal(create.data[0], 0);
  assert.equal(create.data.readBigUInt64LE(1), scheduleId);
  assert.equal(create.data.readBigUInt64LE(9), amount);
  assert.equal(create.data.readBigInt64LE(17), unlockTimestamp);
  assert.equal(create.data.readBigUInt64LE(25), unlockSlot);
  assert.equal(create.data.readBigUInt64LE(33), minBalance);
  assert.equal(create.data[41], 1);
  assert.equal(create.data[42], memo.length);
  assert.equal(create.data.subarray(43).toString("utf8"), memo);
  assert.equal(create.keys.length, 5);
  assert.ok(create.keys[0].pubkey.equals(sender));
  assert.deepEqual([create.keys[0].isSigner, create.keys[0].isWritable], [true, true]);
  assert.ok(create.keys[1].pubkey.equals(recipient));
  assert.deepEqual([create.keys[1].isSigner, create.keys[1].isWritable], [false, false]);
  assert.ok(create.keys[2].pubkey.equals(escrowPda));
  assert.equal(create.keys[2].isWritable, true);
  assert.ok(create.keys[3].pubkey.equals(vaultPda));
  assert.equal(create.keys[3].isWritable, true);
  assert.equal(create.keys[4].pubkey.toBase58(), SYSTEM_PROGRAM);

  assert.throws(
    () => buildCreateScheduleInstruction({ sender, recipient, scheduleId, amountLamports: 0n, unlockSlot: 1n }),
    /greater than zero/,
  );
  assert.throws(
    () => buildCreateScheduleInstruction({ sender, recipient, scheduleId, amountLamports: 1n }),
    /at least one release condition/,
  );
  assert.throws(
    () => buildCreateScheduleInstruction({ sender, recipient, scheduleId, amountLamports: 1n, unlockSlot: 1n, memo: "x".repeat(56) }),
    /at most 55/,
  );
  assert.throws(
    () => buildCreateScheduleInstruction({ sender, recipient, scheduleId, amountLamports: 1n, unlockTimestamp: 1n << 63n }),
    /exceeds/,
  );
  assert.throws(
    () => buildCreateScheduleInstruction({ sender, recipient, scheduleId, amountLamports: 1n, unlockSlot: 1n, cancellable: 2 }),
    /cancellable/,
  );

  const claim = buildClaimScheduleInstruction({
    caller: recipient,
    recipient,
    escrowPda,
  });
  assert.deepEqual(Array.from(claim.data), [1]);
  assert.equal(claim.keys.length, 5);
  assert.ok(claim.keys[0].pubkey.equals(recipient));
  assert.deepEqual([claim.keys[0].isSigner, claim.keys[0].isWritable], [true, false]);
  assert.ok(claim.keys[1].pubkey.equals(recipient));
  assert.equal(claim.keys[1].isWritable, true);
  assert.ok(claim.keys[2].pubkey.equals(escrowPda));
  assert.ok(claim.keys[3].pubkey.equals(vaultPda));
  assert.equal(claim.keys[4].pubkey.toBase58(), SYSTEM_PROGRAM);

  const cancel = buildCancelScheduleInstruction({ sender, escrowPda });
  assert.deepEqual(Array.from(cancel.data), [2]);
  assert.equal(cancel.keys.length, 4);
  assert.ok(cancel.keys[0].pubkey.equals(sender));
  assert.deepEqual([cancel.keys[0].isSigner, cancel.keys[0].isWritable], [true, true]);
  assert.ok(cancel.keys[1].pubkey.equals(escrowPda));
  assert.ok(cancel.keys[2].pubkey.equals(vaultPda));
  assert.equal(cancel.keys[3].pubkey.toBase58(), SYSTEM_PROGRAM);
});

/* ------------------------------------------------------------------ */
/* quotes                                                              */
/* ------------------------------------------------------------------ */

const BASE_POOL = {
  graduated: false,
  virtualEdgeReserves: 150_000_000_000_000n,
  virtualTokenReserves: 1_073_000_000_000_000n,
  realEdgeReserves: 0n,
  realTokenReserves: 1_000_000_000_000_000n,
};

test("quoteBuy matches exact u128 fee split, constant-product math and graduation", () => {
  const q = quoteBuy(1_000_000_000n, BASE_POOL);
  assert.equal(q.side, "buy");
  assert.equal(q.fee, 10_000_000n);
  assert.equal(q.burnFee, 8_000_000n);
  assert.equal(q.treasuryFee, 2_000_000n);
  assert.equal(q.netEdge, 990_000_000n);
  assert.equal(q.tokensOut, 7_081_753_260n);
  assert.equal(q.exceedsTokenReserve, false);
  assert.equal(q.maxTokensOut, 999_999_999_999_999n);
  assert.equal(q.activeEdgeReserves, 150_000_000_000_000n);
  assert.equal(q.activeTokenReserves, 1_073_000_000_000_000n);
  assert.equal(q.newRealEdgeReserves, 990_000_000n);
  assert.equal(q.newVirtualEdgeReserves, 150_000_990_000_000n);
  assert.equal(q.newRealTokenReserves, 1_000_000_000_000_000n - 7_081_753_260n);
  assert.equal(q.newVirtualTokenReserves, 1_073_000_000_000_000n - 7_081_753_260n);
  assert.equal(q.graduatedNow, false);
  assert.equal(q.graduated, false);

  // Floor rounding and fee config override.
  const small = quoteBuy(9_999n, BASE_POOL, { tradeFeeBps: 100, burnShareBps: 8000 });
  assert.equal(small.fee, 99n);
  assert.equal(small.burnFee, 79n);
  assert.equal(small.treasuryFee, 20n);

  const halfBurn = quoteBuy(1_000_000_000n, BASE_POOL, { burnShareBps: 5000 });
  assert.equal(halfBurn.burnFee, 5_000_000n);
  assert.equal(halfBurn.treasuryFee, 5_000_000n);

  // Snake_case pool keys are accepted.
  const snake = quoteBuy(1_000_000_000n, {
    virtual_edge_reserves: BASE_POOL.virtualEdgeReserves,
    virtual_token_reserves: BASE_POOL.virtualTokenReserves,
    real_edge_reserves: 0n,
    real_token_reserves: BASE_POOL.realTokenReserves,
  });
  assert.equal(snake.tokensOut, q.tokensOut);

  // Graduation threshold.
  const nearGrad = {
    graduated: false,
    virtualEdgeReserves: 64_000_000_000_000n,
    virtualTokenReserves: 973_000_000_000_000n,
    realEdgeReserves: 49_000_000_000_000n,
    realTokenReserves: 900_000_000_000_000n,
  };
  const grad = quoteBuy(2_000_000_000_000n, nearGrad, {
    graduationEdgeLamports: 50_000_000_000_000n,
  });
  assert.equal(grad.graduatedNow, true);
  assert.equal(grad.graduated, true);

  // Exhaustion guard flags instead of silently draining.
  const drained = quoteBuy(1_000_000_000n, {
    ...BASE_POOL,
    realTokenReserves: 1n,
  });
  assert.equal(drained.exceedsTokenReserve, true);
  assert.equal(drained.maxTokensOut, 0n);

  // Graduated pools use real reserves.
  const graduated = quoteBuy(1_000_000_000n, {
    graduated: true,
    virtualEdgeReserves: 150_000_000_000_000n,
    virtualTokenReserves: 1_073_000_000_000_000n,
    realEdgeReserves: 10_000_000_000n,
    realTokenReserves: 100_000_000_000n,
  });
  assert.equal(graduated.activeEdgeReserves, 10_000_000_000n);
  assert.equal(graduated.activeTokenReserves, 100_000_000_000n);
});

test("quoteSell matches exact fee split, reserves and cap checks", () => {
  const buy = quoteBuy(1_000_000_000n, BASE_POOL);
  const afterBuy = {
    graduated: false,
    virtualEdgeReserves: buy.newVirtualEdgeReserves,
    virtualTokenReserves: buy.newVirtualTokenReserves,
    realEdgeReserves: buy.newRealEdgeReserves,
    realTokenReserves: buy.newRealTokenReserves,
  };
  const q = quoteSell(buy.tokensOut, afterBuy);
  assert.equal(q.side, "sell");
  assert.equal(q.tokensIn, 7_081_753_260n);
  assert.equal(q.grossEdgeOut, 989_999_999n);
  assert.equal(q.fee, 9_899_999n);
  assert.equal(q.burnFee, 7_919_999n);
  assert.equal(q.treasuryFee, 1_980_000n);
  assert.equal(q.netEdgeOut, 980_100_000n);
  assert.equal(q.capped, false);
  assert.equal(q.activeEdgeReserves, buy.newVirtualEdgeReserves);
  assert.equal(q.activeTokenReserves, buy.newVirtualTokenReserves);
  assert.equal(q.newRealEdgeReserves, buy.newRealEdgeReserves - 989_999_999n);
  assert.equal(q.newRealTokenReserves, buy.newRealTokenReserves + buy.tokensOut);
  assert.equal(q.newVirtualEdgeReserves, buy.newVirtualEdgeReserves - 989_999_999n);
  assert.equal(q.newVirtualTokenReserves, buy.newVirtualTokenReserves + buy.tokensOut);

  const capped = quoteSell(100_000_000_000_000n, {
    ...BASE_POOL,
    realEdgeReserves: 1n,
  });
  assert.equal(capped.capped, true);
  assert.equal(capped.grossEdgeOut, 1n);
  assert.equal(capped.fee, 0n);
  assert.equal(capped.netEdgeOut, 1n);

  const halfBurn = quoteSell(1_000_000n, {
    ...BASE_POOL,
    realEdgeReserves: 1_000_000_000_000n,
  }, { burnShareBps: 5000 });
  assert.equal(halfBurn.burnFee, halfBurn.fee / 2n);
});

/* ------------------------------------------------------------------ */
/* PqsolClient                                                         */
/* ------------------------------------------------------------------ */

test("PqsolClient rpc, getBalance and getTransaction (maxSupportedTransactionVersion 2)", async () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const fetchImpl = mockFetch(({ body }) => {
    if (body.method === "getBalance") {
      return rpcOk(body, { context: { slot: 5 }, value: 123456789 });
    }
    if (body.method === "getTransaction") return rpcOk(body, null);
    if (body.method === "getHealth") {
      return { jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "boom" } };
    }
    throw new Error("unexpected method " + body.method);
  });
  const client = new PqsolClient({ rpcUrl: "https://mock.test/rpc", fetchImpl });

  assert.equal(await client.getBalance(kp.addressBase58), 123456789n);
  const balanceCall = fetchImpl.calls[0];
  assert.equal(balanceCall.method, "POST");
  assert.equal(balanceCall.body.method, "getBalance");
  assert.equal(balanceCall.body.params[0], kp.addressBase58);
  assert.equal(balanceCall.body.params[1].commitment, "confirmed");

  assert.equal(await client.getTransaction("AB".repeat(32)), null);
  const txCall = fetchImpl.calls[1];
  assert.equal(txCall.body.method, "getTransaction");
  assert.equal(txCall.body.params[0], "AB".repeat(32));
  assert.equal(txCall.body.params[1].maxSupportedTransactionVersion, 2);
  assert.equal(txCall.body.params[1].encoding, "json");
  assert.equal(txCall.body.params[1].commitment, "confirmed");

  await assert.rejects(client.rpc("getHealth"), /boom/);
});

test("PqsolClient sendV2Transaction posts base64 and checks txid", async () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const ix = SystemProgram.transfer({
    fromPubkey: kp.address,
    toPubkey: new PublicKey(MAINNET_KNOWN),
    lamports: 1000n,
  });
  const built = buildSignedV2Transaction({
    feePayer: kp.address,
    recentBlockhash: BLOCKHASH,
    instructions: [ix],
    signers: [kp],
  });
  const fetchImpl = mockFetch(({ body }) => rpcOk(body, built.txid));
  const client = new PqsolClient({ rpcUrl: "https://mock.test/rpc", fetchImpl });
  const sig = await client.sendV2Transaction(built);
  assert.equal(sig, built.txid);
  assert.equal(fetchImpl.calls[0].body.method, "sendTransaction");
  assert.equal(fetchImpl.calls[0].body.params[0], built.base64);
  assert.equal(fetchImpl.calls[0].body.params[1].encoding, "base64");
  assert.equal(fetchImpl.calls[0].body.params[1].skipPreflight, false);
  assert.equal(fetchImpl.calls[0].body.params[1].preflightCommitment, "confirmed");

  const mismatchFetch = mockFetch(({ body }) => rpcOk(body, "ff".repeat(32)));
  const mismatchClient = new PqsolClient({ rpcUrl: "https://mock.test/rpc", fetchImpl: mismatchFetch });
  await assert.rejects(mismatchClient.sendV2Transaction(built), /expected/);
});

test("PqsolClient sendTransferPq builds and broadcasts the exact V2 transfer", async () => {
  const kp = deriveMlDsa44Keypair(SEED);
  const fetchImpl = mockFetch(({ body }) => {
    if (body.method === "getLatestBlockhash") {
      return rpcOk(body, {
        context: { slot: 1 },
        value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 },
      });
    }
    if (body.method === "sendTransaction") {
      const raw = Buffer.from(body.params[0], "base64");
      const parsed = parseV2Message(raw);
      assert.equal(raw[0], 0x82);
      assert.equal(base58Encode(parsed.keys[0]), kp.addressBase58);
      assert.equal(base58Encode(parsed.keys[1]), MAINNET_KNOWN);
      assert.equal(base58Encode(parsed.keys[2]), SYSTEM_PROGRAM);
      assert.equal(parsed.ixs.length, 1);
      assert.equal(parsed.ixs[0].data[0], 2);
      assert.equal(parsed.ixs[0].data.readBigUInt64LE(4), 1000n);
      assert.equal(parsed.ixs[0].programIdIndex, 2);
      return rpcOk(body, computeV2TxId(raw.subarray(0, parsed.messageLen)));
    }
    throw new Error("unexpected method " + body.method);
  });
  const client = new PqsolClient({ rpcUrl: "https://mock.test/rpc", fetchImpl });
  const result = await client.sendTransferPq(kp, MAINNET_KNOWN, 1000n);
  assert.equal(result.signature, KNOWN_TXID);
  assert.equal(result.txid, KNOWN_TXID);
  assert.equal(result.blockhash, BLOCKHASH);
  assert.equal(result.built.wireBytes.length, 3898);
  assert.equal(fetchImpl.calls[0].body.method, "getLatestBlockhash");
  assert.equal(fetchImpl.calls[1].body.method, "sendTransaction");
  assert.equal(fetchImpl.calls[1].body.params[1].maxRetries, 3);
});

test("PqsolClient API helpers hit /api/network, /api/markets, /api/schedules and decode pool", async () => {
  const { buf, mint } = makePoolBuffer();
  const poolBuf = buf;
  const wallet = Keypair.generate().publicKey.toBase58();
  const fetchImpl = mockFetch(({ url, body }) => {
    if (url.endsWith("/api/network")) {
      return { status: "ok", genesisHash: PQSOL_CONFIG.genesisHash, slot: 10 };
    }
    if (url.endsWith("/api/markets")) return { config: { tradeFeeBps: 100 }, markets: [] };
    if (url.includes("/api/markets/")) return { market: { mint }, trades: [] };
    if (url.includes("/api/schedules")) return { schedules: [], currentSlot: 10 };
    if (body?.method === "getAccountInfo") {
      return rpcOk(body, {
        context: { slot: 10 },
        value: {
          data: [poolBuf.toString("base64"), "base64"],
          owner: PQSOL_CONFIG.edgeAmm,
          lamports: 1,
          executable: false,
        },
      });
    }
    throw new Error("unexpected url " + url);
  });
  const client = new PqsolClient({ rpcUrl: "https://mock.test/rpc", fetchImpl });

  assert.equal((await client.getNetwork()).genesisHash, PQSOL_CONFIG.genesisHash);
  assert.deepEqual(await client.getMarkets(), { config: { tradeFeeBps: 100 }, markets: [] });
  assert.equal((await client.getMarket(mint)).market.mint, mint);
  const schedules = await client.getSchedules(wallet, { status: "claimable" });
  assert.equal(schedules.currentSlot, 10);

  const urls = fetchImpl.calls.map((c) => c.url);
  assert.equal(urls[0], "https://mock.test/api/network");
  assert.equal(urls[1], "https://mock.test/api/markets");
  assert.equal(urls[2], `https://mock.test/api/markets/${mint}`);
  assert.ok(urls[3].startsWith("https://mock.test/api/schedules?"));
  assert.ok(urls[3].includes(`address=${wallet}`));
  assert.ok(urls[3].includes("status=claimable"));

  const pool = await client.getPool(mint);
  assert.equal(pool.mint, mint);
  assert.equal(pool.virtualEdgeReserves, 150_000_000_000_000n);
  assert.equal(pool.realEdgeReserves, 7_000_000_000n);
  assert.equal(pool.name, "Verge");
  const poolCall = fetchImpl.calls[4];
  assert.equal(poolCall.body.method, "getAccountInfo");
  assert.equal(
    poolCall.body.params[0],
    derivePoolPda(PQSOL_CONFIG.edgeAmm, mint).toBase58(),
  );
  assert.equal(poolCall.body.params[1].encoding, "base64");
});
