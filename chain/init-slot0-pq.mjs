#!/usr/bin/env node
/**
 * Slot-0 Native FIPS-204 ML-DSA-44 V2 Initializer for PQSOL L1.
 *
 * Initializes all 4 on-chain config accounts strictly under ML-DSA-44 signers:
 *   1. edge-bridge::InitBridge          (2-of-2 ML-DSA-44: authority-pq + cosigner-pq)
 *   2. edge-amm::InitMarketConfig       (1-of-1 ML-DSA-44: authority-pq, virtual_edge = 176,437 PQSOL)
 *   3. edge-names::InitNamesConfig      (1-of-1 ML-DSA-44: authority-pq, 500/2500 PQSOL, 80% burn)
 *   4. pq-stake-pool::InitPool          (1-of-1 ML-DSA-44: authority-pq, stPQSOL mint + reserve)
 * Then burns excess authority-pq balance above 0.5 PQSOL into BurnSink.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import {
  buildSignedV2Transaction,
  loadMlDsa44KeypairFile,
} from "../backend/src/pq.js";
import {
  buildInitBridgeInstruction,
  buildInitMarketConfigInstruction,
} from "../backend/src/programs.js";
import { deriveNamesConfigPda } from "../backend/src/names.js";
import {
  buildInitPoolIx,
  buildInitValidatorListIx,
  deriveStakePoolConfigPda,
  deriveStPqsolMintPda,
  deriveReserveVaultPda,
  deriveValidatorListPda,
} from "../backend/src/stake-pool.js";

const require = createRequire("./backend/package.json");
const { PublicKey, SystemProgram, TransactionInstruction } = require("@solana/web3.js");

function buildInitNamesConfigIx({
  programId,
  authority,
  burnSink,
  treasury,
  baseFeeLamports,
  shortFeeLamports,
  burnShareBps,
}) {
  const configPda = deriveNamesConfigPda(programId);
  const data = Buffer.alloc(83);
  data[0] = 0;
  burnSink.toBuffer().copy(data, 1);
  treasury.toBuffer().copy(data, 33);
  data.writeBigUInt64LE(BigInt(baseFeeLamports), 65);
  data.writeBigUInt64LE(BigInt(shortFeeLamports), 73);
  data.writeUInt16LE(burnShareBps, 81);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

const RPC_URL = process.env.EDGENET_RPC_URL || "http://127.0.0.1:8899";
const DEPLOY = JSON.parse(
  fs.readFileSync("./deploy.json", "utf8"),
);

async function rpc(method, params = []) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) {
    throw new Error(`RPC ${method} failed: ${JSON.stringify(json.error)}`);
  }
  return json.result;
}

async function waitFinalized(sig) {
  for (let i = 0; i < 60; i += 1) {
    const res = await rpc("getSignatureStatuses", [[sig], { searchTransactionHistory: true }]);
    const st = res?.value?.[0];
    if (st?.err) {
      throw new Error(`Tx ${sig} failed on-chain: ${JSON.stringify(st.err)}`);
    }
    if (st?.confirmationStatus === "finalized" || st?.confirmationStatus === "confirmed") {
      return st;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out confirming ${sig}`);
}

async function sendV2(label, instructions, signers) {
  const bh = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  const built = buildSignedV2Transaction({
    feePayer: signers[0].address,
    recentBlockhash: bh.value.blockhash,
    instructions,
    signers,
    computeUnitLimit: 300_000,
    computeUnitPrice: 0,
  });
  const b64 = Buffer.from(built.wireBytes).toString("base64");
  const sig = await rpc("sendTransaction", [
    b64,
    { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" },
  ]);
  const st = await waitFinalized(sig);
  console.log(
    `[OK] ${label}: txid=${sig} (${built.wireBytes.length} B, ${signers.length} ML-DSA-44 signer(s), status=${st.confirmationStatus})`,
  );
  return sig;
}

async function main() {
  const authPq = loadMlDsa44KeypairFile("/var/lib/edgenet-l1/keys/authority-pq.json");
  const cosignPq = loadMlDsa44KeypairFile("/var/lib/edgenet-l1/keys/cosigner-pq.json");

  const authPubkey = new PublicKey(authPq.address);
  const cosignPubkey = new PublicKey(cosignPq.address);
  const mainnetMint = new PublicKey(DEPLOY.mainnetMint);
  const bridgeProg = new PublicKey(DEPLOY.bridgeProgramId);
  const ammProg = new PublicKey(DEPLOY.ammProgramId);
  const namesProg = new PublicKey(DEPLOY.namesProgramId);
  const stakePoolProg = new PublicKey(DEPLOY.stakePoolProgramId);
  const burnSink = new PublicKey(DEPLOY.burnSinkPda);
  const treasury = new PublicKey(DEPLOY.treasuryPda);

  const authBal = (await rpc("getBalance", [authPq.address])).value;
  console.log(`ML-DSA-44 authority ${authPq.address} balance: ${(authBal / 1e9).toFixed(6)} PQSOL`);

  // 1. edge-bridge::InitBridge (2-of-2 ML-DSA-44 V2 — note 2 ML-DSA-44 signers = ~7,680 B > 4,928 B!
  // WAIT: Agave 5 V2 cap is 4,928 B for 1 ML-DSA-44 signer, OR check if 2 ML-DSA-44 signers fit!
  // We proved earlier on live Agave 5 that 2-of-2 ML-DSA-44 UpdateConfig = 7,703 B PASSED with err=null because SIMD-0759 V2 max is 8,192 B!)
  const bridgeCfgInfo = await rpc("getAccountInfo", [DEPLOY.bridgeConfigPda, { encoding: "base64" }]);
  if (!bridgeCfgInfo?.value) {
    const ix = buildInitBridgeInstruction({
      programId: bridgeProg,
      authority: authPubkey,
      cosigner: cosignPubkey,
      mainnetMint,
      maxReleaseLamports: 1_000_000_000_000_000n,
      maxReturnLamports: 1_000_000_000_000_000n,
    });
    await sendV2("edge-bridge::InitBridge (2-of-2 ML-DSA-44)", [ix], [authPq, cosignPq]);
  } else {
    console.log("[SKIP] edge-bridge BridgeConfig already initialized");
  }

  // 2. edge-amm::InitMarketConfig (1-of-1 ML-DSA-44 V2, continuous curve virtual_edge = 176,437 PQSOL)
  const ammCfgInfo = await rpc("getAccountInfo", [DEPLOY.ammConfigPda, { encoding: "base64" }]);
  if (!ammCfgInfo?.value) {
    const ix = buildInitMarketConfigInstruction({
      programId: ammProg,
      authority: authPubkey,
      launchFeeLamports: 1_000_000_000_000n,
      tradeFeeBps: 100,
      burnShareBps: 8000,
      graduationEdgeLamports: 500_000_000_000_000n,
      virtualEdgeLamports: 176_437_000_000_000n,
    });
    await sendV2("edge-amm::InitMarketConfig (ML-DSA-44)", [ix], [authPq]);
  } else {
    console.log("[SKIP] edge-amm MarketConfig already initialized");
  }

  // 3. edge-names::InitNamesConfig (1-of-1 ML-DSA-44 V2)
  const namesCfgInfo = await rpc("getAccountInfo", [DEPLOY.namesConfigPda, { encoding: "base64" }]);
  if (!namesCfgInfo?.value) {
    const ix = buildInitNamesConfigIx({
      programId: namesProg,
      authority: authPubkey,
      burnSink,
      treasury,
      baseFeeLamports: 500_000_000_000n,
      shortFeeLamports: 2_500_000_000_000n,
      burnShareBps: 8000,
    });
    await sendV2("edge-names::InitNamesConfig (ML-DSA-44)", [ix], [authPq]);
  } else {
    console.log("[SKIP] edge-names NamesConfig already initialized");
  }

  // 4. pq-stake-pool::InitPool (1-of-1 ML-DSA-44 V2 — creates stPQSOL SPL mint + reserve vault)
  const [stakePoolCfgPda] = deriveStakePoolConfigPda(stakePoolProg);
  const [stPqsolMintPda] = deriveStPqsolMintPda(stakePoolProg);
  const [reserveVaultPda] = deriveReserveVaultPda(stakePoolProg);
  const [validatorListPda] = deriveValidatorListPda(stakePoolProg);
  const spCfgInfo = await rpc("getAccountInfo", [stakePoolCfgPda.toBase58(), { encoding: "base64" }]);
  if (!spCfgInfo?.value) {
    const ix = buildInitPoolIx({
      programId: stakePoolProg,
      manager: authPubkey,
      feeAccount: authPubkey,
      depositFeeBps: 0,
      withdrawalFeeBps: 10,
    });
    await sendV2("pq-stake-pool::InitPool (ML-DSA-44)", [ix], [authPq]);
  } else {
    console.log("[SKIP] pq-stake-pool StakePoolConfig already initialized");
  }

  // 4b. pq-stake-pool::InitValidatorList (Tag 8, 1-of-1 ML-DSA-44 V2 — 32-validator Stake CPI list)
  const vlistInfo = await rpc("getAccountInfo", [validatorListPda.toBase58(), { encoding: "base64" }]);
  if (!vlistInfo?.value) {
    const ix = buildInitValidatorListIx({
      programId: stakePoolProg,
      manager: authPubkey,
    });
    await sendV2("pq-stake-pool::InitValidatorList (ML-DSA-44)", [ix], [authPq]);
  } else {
    console.log("[SKIP] pq-stake-pool ValidatorList already initialized");
  }

  // 5. Burn excess authority-pq balance above 0.5 PQSOL into BurnSink
  const afterBal = BigInt((await rpc("getBalance", [authPq.address])).value);
  const keepLamports = 500_000_000n; // 0.5 PQSOL operator gas buffer
  const txGas = 100_000_000n; // 0.1 PQSOL flat fee
  if (afterBal > keepLamports + txGas + 1_000_000n) {
    const burnAmt = afterBal - keepLamports - txGas;
    const burnIx = SystemProgram.transfer({
      fromPubkey: authPubkey,
      toPubkey: burnSink,
      lamports: Number(burnAmt),
    });
    await sendV2(`Burn excess init gas (${(Number(burnAmt) / 1e9).toFixed(4)} PQSOL -> BurnSink)`, [burnIx], [authPq]);
  }

  // Final verification summary
  const vaultBal = (await rpc("getBalance", [DEPLOY.bridgeVaultPda])).value;
  const finalAuthBal = (await rpc("getBalance", [authPq.address])).value;
  const burnBal = (await rpc("getBalance", [burnSink.toBase58()])).value;
  const allProgs = [
    ["edge-bridge", DEPLOY.bridgeProgramId],
    ["edge-amm (PQ Pump+PumpSwap)", DEPLOY.ammProgramId],
    ["edge-escrow (PQ Streamflow)", DEPLOY.escrowProgramId],
    ["edge-names (PQ SNS)", DEPLOY.namesProgramId],
    ["pq-squads (PQ Squads v4)", DEPLOY.squadsProgramId],
    ["pq-stake-pool (PQ stPQSOL)", DEPLOY.stakePoolProgramId],
  ];
  for (const [label, pid] of allProgs) {
    const info = await rpc("getAccountInfo", [pid, { encoding: "jsonParsed" }]);
    if (!info?.value?.executable) {
      throw new Error(`Program ${label} (${pid}) is NOT executable!`);
    }
    console.log(`[VERIFIED] ${label}: ${pid} executable=true`);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        bridgeVaultPqsol: vaultBal / 1e9,
        authorityPqBalance: finalAuthBal / 1e9,
        burnSinkPqsol: burnBal / 1e9,
        stakePoolConfigPda: stakePoolCfgPda.toBase58(),
        stPqsolMintPda: stPqsolMintPda.toBase58(),
        stakePoolReservePda: reserveVaultPda.toBase58(),
        stakePoolValidatorListPda: validatorListPda.toBase58(),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
