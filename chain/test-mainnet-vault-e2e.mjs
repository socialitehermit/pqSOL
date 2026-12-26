#!/usr/bin/env node
/**
 * Live Mainnet-equivalent BPF E2E + CU Benchmark + Adversarial Test Suite for
 * `edge-mainnet-vault` (Immutable 2-of-2 Full 256-bit XMSS-SHA256 PDA Vault).
 *
 * Spawns an isolated `solana-test-validator` on port 19899, deploys the
 * compiled Mainnet BPF v0 ELF, runs real SPL unlocks, root rotations, and
 * adversarial attack simulations, prints exact on-chain CU and Mainnet SOL
 * deploy rent, and cleans up on exit.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "../backend/node_modules/@solana/web3.js/lib/index.cjs.js";
import {
  createMint,
  createAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  getAccount,
} from "../backend/node_modules/@solana/spl-token/lib/cjs/index.js";
import {
  MAX_UNLOCK_LEAVES,
  generateXmssKeypair,
  signXmss,
  computeUnlockDigest,
  computeRotateDigest,
  deriveMainnetVaultConfigPda,
  deriveMainnetVaultAuthorityPda,
  deriveMainnetProposalPda,
  deriveMainnetProcessedPda,
  buildInitMainnetVaultInstruction,
  buildOpenUnlockProposalInstruction,
  buildOpenRotateProposalInstruction,
  buildWriteSigInstructions,
  buildExecuteUnlockInstruction,
  buildExecuteRotateRootsInstruction,
  buildCloseProposalInstruction,
  decodeMainnetVaultConfig,
} from "../backend/src/mainnet-xmss.js";

const ELF_PATH = "./programs/edge-mainnet-vault/target/deploy/edge_mainnet_vault.so";
const SOLANA_BIN_DIR = path.join(process.env.HOME || os.homedir(), ".local/share/solana/install/active_release/bin");
const RPC_PORT = 19899;
const RPC_URL = `http://127.0.0.1:${RPC_PORT}`;

const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "pq-mainnet-vault-test-"));
const validator = spawn(
  path.join(SOLANA_BIN_DIR, "solana-test-validator"),
  [
    "--ledger", ledgerDir,
    "--rpc-port", String(RPC_PORT),
    "--faucet-port", "19901",
    "--gossip-port", "19902",
    "--dynamic-port-range", "19910-19930",
    "--reset",
    "--quiet",
  ],
  { stdio: "ignore" },
);

function cleanup() {
  try { validator.kill("SIGTERM"); } catch {}
  try { fs.rmSync(ledgerDir, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(1); });

async function waitForRpc() {
  const conn = new Connection(RPC_URL, "confirmed");
  for (let i = 0; i < 60; i += 1) {
    try {
      await conn.getSlot("confirmed");
      return conn;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error("solana-test-validator failed to start");
}

async function sendIxs(conn, payer, ixs, { cuLimit = null } = {}) {
  const tx = new Transaction();
  if (cuLimit) tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }));
  for (const ix of ixs) tx.add(ix);
  const sig = await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
  const info = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  return { sig, cu: info?.meta?.computeUnitsConsumed ?? null, logs: info?.meta?.logMessages ?? [] };
}

async function main() {
  const conn = await waitForRpc();
  const elfBytes = fs.statSync(ELF_PATH).size;
  const programDataRent = await conn.getMinimumBalanceForRentExemption(45 + elfBytes);
  console.log(`=== EDGE-MAINNET-VAULT LIVE MAINNET-BPF E2E ===`);
  console.log(`ELF size: ${elfBytes} bytes | Mainnet deploy rent: ${(programDataRent / 1e9).toFixed(4)} SOL`);

  // Fund a deployer and a completely separate unprivileged relayer
  const deployer = Keypair.generate();
  const relayer = Keypair.generate();
  const alice = Keypair.generate();
  const attacker = Keypair.generate();
  for (const kp of [deployer, relayer]) {
    const sig = await conn.requestAirdrop(kp.publicKey, 10_000_000_000);
    await conn.confirmTransaction(sig, "confirmed");
  }

  const deployerPath = path.join(ledgerDir, "deployer.json");
  const progKp = Keypair.generate();
  const progKpPath = path.join(ledgerDir, "prog.json");
  fs.writeFileSync(deployerPath, JSON.stringify(Array.from(deployer.secretKey)));
  fs.writeFileSync(progKpPath, JSON.stringify(Array.from(progKp.secretKey)));

  execFileSync(
    path.join(SOLANA_BIN_DIR, "solana"),
    ["program", "deploy", ELF_PATH, "--url", RPC_URL, "--keypair", deployerPath, "--program-id", progKpPath],
    { stdio: "pipe" },
  );
  const programId = progKp.publicKey;
  const configPda = deriveMainnetVaultConfigPda(programId);
  const vaultAuthPda = deriveMainnetVaultAuthorityPda(programId);
  console.log(`Deployed programId: ${programId.toBase58()}`);
  console.log(`VaultAuthority PDA: ${vaultAuthPda.toBase58()} (zero Ed25519 owner!)`);

  // Create 6-decimal SPL $PQSOL mint + PDA-owned Vault ATA + Alice/Attacker ATAs
  const mint = await createMint(conn, deployer, deployer.publicKey, null, 6);
  const vaultAtaAcc = await getOrCreateAssociatedTokenAccount(conn, deployer, mint, vaultAuthPda, true);
  const aliceAtaAcc = await getOrCreateAssociatedTokenAccount(conn, deployer, mint, alice.publicKey, false);
  const attackerAtaAcc = await getOrCreateAssociatedTokenAccount(conn, deployer, mint, attacker.publicKey, false);
  await mintTo(conn, deployer, mint, vaultAtaAcc.address, deployer, 1_000_000_000_000n); // 1,000,000 PQSOL

  // Generate 2 independent full 256-bit XMSS-SHA256 trees (Authority A + Co-signer B)
  const t0 = Date.now();
  const xmssA0 = generateXmssKeypair();
  const xmssB0 = generateXmssKeypair();
  console.log(`Generated two Height-10 (1,024-leaf) 256-bit XMSS trees in ${Date.now() - t0} ms`);

  // Helper to assert expected on-chain failure
  async function expectFail(label, fn, expectedCodeHex = null) {
    try {
      await fn();
      throw new Error(`SECURITY FAILURE: ${label} unexpectedly succeeded!`);
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.startsWith("SECURITY FAILURE")) throw err;
      if (expectedCodeHex && !msg.includes(expectedCodeHex)) {
        throw new Error(`UNEXPECTED ERROR for [${label}]: expected ${expectedCodeHex}, got: ${msg}`);
      }
      console.log(`Adversarial REJECTED [${label}]: OK${expectedCodeHex ? ` (${expectedCodeHex})` : ""}`);
    }
  }

  // V-01: InitVault MUST fail when called by a non-upgrade-authority attacker!
  await expectFail(
    "InitVault by non-upgrade-authority attacker",
    () =>
      sendIxs(conn, relayer, [
        buildInitMainnetVaultInstruction({
          programId,
          payer: relayer.publicKey,
          mint,
          vaultAta: vaultAtaAcc.address,
          rootA: xmssA0.root,
          seedA: xmssA0.pkSeed,
          rootB: xmssB0.root,
          seedB: xmssB0.pkSeed,
          maxUnlockRaw: 1_000_000_000_000n,
          mintDecimals: 6,
        }),
      ]),
    "0x1900", // VaultError::Unauthorized = 6400
  );

  // InitVault by upgrade authority MUST succeed
  const initRes = await sendIxs(conn, deployer, [
    buildInitMainnetVaultInstruction({
      programId,
      payer: deployer.publicKey,
      mint,
      vaultAta: vaultAtaAcc.address,
      rootA: xmssA0.root,
      seedA: xmssA0.pkSeed,
      rootB: xmssB0.root,
      seedB: xmssB0.pkSeed,
      maxUnlockRaw: 1_000_000_000_000n,
      mintDecimals: 6,
    }),
  ]);
  console.log(`InitVault PASS (upgrade authority verified, CU=${initRes.cu})`);

  // Helper to upload 2-of-2 XMSS sigs & execute unlock via unprivileged relayer
  async function runUnlock({
    returnTxId,
    recipientOwner,
    recipientAta,
    execRecipientAta = null,
    amountRaw,
    kpA,
    leafA,
    kpB,
    leafB,
    tamperB = false,
  }) {
    const cfg = decodeMainnetVaultConfig((await conn.getAccountInfo(configPda)).data);
    const digest = computeUnlockDigest({
      programId,
      configPda,
      epoch: cfg.epoch,
      returnTxId,
      mint,
      recipientOwner,
      recipientAta,
      amountRaw,
    });
    const sigA = signXmss(kpA, leafA, digest);
    const sigB = Buffer.from(signXmss(kpB, leafB, digest));
    if (tamperB) sigB[123] ^= 0x01;

    const proposalPda = deriveMainnetProposalPda(programId, relayer.publicKey, returnTxId);
    await sendIxs(conn, relayer, [
      buildOpenUnlockProposalInstruction({
        programId,
        payer: relayer.publicKey,
        returnTxId,
        recipientOwner,
        recipientAta,
        amountRaw,
      }),
    ]);
    for (const ix of buildWriteSigInstructions({ programId, payer: relayer.publicKey, proposalPda, signerSlot: 0, sigBytes: sigA })) {
      await sendIxs(conn, relayer, [ix]);
    }
    for (const ix of buildWriteSigInstructions({ programId, payer: relayer.publicKey, proposalPda, signerSlot: 1, sigBytes: sigB })) {
      await sendIxs(conn, relayer, [ix]);
    }
    return await sendIxs(
      conn,
      relayer,
      [
        buildExecuteUnlockInstruction({
          programId,
          payer: relayer.publicKey,
          mint,
          vaultAta: vaultAtaAcc.address,
          recipientAta: execRecipientAta || recipientAta,
          returnTxId,
        }),
      ],
      { cuLimit: 1_400_000 },
    );
  }

  // Helper to upload 2-of-2 XMSS sigs & execute root rotation
  async function runRotate({ proposalId, kpA, leafA, kpB, leafB, newRootA, newSeedA, newRootB, newSeedB }) {
    const cfgBefore = decodeMainnetVaultConfig((await conn.getAccountInfo(configPda)).data);
    const rotDigest = computeRotateDigest({
      programId,
      configPda,
      epoch: cfgBefore.epoch,
      proposalId,
      newRootA,
      newSeedA,
      newRootB,
      newSeedB,
    });
    const rotPropPda = deriveMainnetProposalPda(programId, relayer.publicKey, proposalId);
    await sendIxs(conn, relayer, [
      buildOpenRotateProposalInstruction({
        programId,
        payer: relayer.publicKey,
        proposalId,
        newRootA,
        newSeedA,
        newRootB,
        newSeedB,
      }),
    ]);
    for (const ix of buildWriteSigInstructions({ programId, payer: relayer.publicKey, proposalPda: rotPropPda, signerSlot: 0, sigBytes: signXmss(kpA, leafA, rotDigest) })) {
      await sendIxs(conn, relayer, [ix]);
    }
    for (const ix of buildWriteSigInstructions({ programId, payer: relayer.publicKey, proposalPda: rotPropPda, signerSlot: 1, sigBytes: signXmss(kpB, leafB, rotDigest) })) {
      await sendIxs(conn, relayer, [ix]);
    }
    return await sendIxs(
      conn,
      relayer,
      [buildExecuteRotateRootsInstruction({ programId, payer: relayer.publicKey, proposalId })],
      { cuLimit: 1_400_000 },
    );
  }

  // 1. Live Unlock #1 (250 PQSOL -> Alice via unprivileged relayer)
  const returnId1 = crypto.createHash("sha256").update("l1-return-tx-1").digest();
  const relayerBalBefore = await conn.getBalance(relayer.publicKey);
  const unlock1 = await runUnlock({
    returnTxId: returnId1,
    recipientOwner: alice.publicKey,
    recipientAta: aliceAtaAcc.address,
    amountRaw: 250_000_000n,
    kpA: xmssA0,
    leafA: 0,
    kpB: xmssB0,
    leafB: 0,
  });
  const aliceAfter1 = (await getAccount(conn, aliceAtaAcc.address)).amount;
  const vaultAfter1 = (await getAccount(conn, vaultAtaAcc.address)).amount;
  const propAfter1 = await conn.getAccountInfo(deriveMainnetProposalPda(programId, relayer.publicKey, returnId1));
  const procAfter1 = await conn.getAccountInfo(deriveMainnetProcessedPda(programId, returnId1));
  if (aliceAfter1 !== 250_000_000n || vaultAfter1 !== 999_750_000_000n) {
    throw new Error(`unexpected balances: alice=${aliceAfter1} vault=${vaultAfter1}`);
  }
  if (propAfter1 !== null || procAfter1 === null) {
    throw new Error("proposal was not closed or processed PDA missing");
  }
  console.log(`Unlock #1 PASS (2-of-2 256-bit XMSS-SHA256 + SPL TransferChecked): CU=${unlock1.cu} | alice=250 PQSOL | proposal closed=true`);

  // 2. Adversarial Tests (ALL 8 MUST FAIL / BEHAVE AS SPECIFIED ON-CHAIN)
  await expectFail(
    "Attack 1: Replay same returnTxId with fresh leaves",
    () =>
      runUnlock({ returnTxId: returnId1, recipientOwner: alice.publicKey, recipientAta: aliceAtaAcc.address, amountRaw: 250_000_000n, kpA: xmssA0, leafA: 1, kpB: xmssB0, leafB: 1 }),
    "0x1905", // AlreadyProcessed = 6405
  );
  await expectFail(
    "Attack 2: Reuse leaf 0 on fresh returnTxId",
    () =>
      runUnlock({ returnTxId: crypto.randomBytes(32), recipientOwner: alice.publicKey, recipientAta: aliceAtaAcc.address, amountRaw: 1_000_000n, kpA: xmssA0, leafA: 0, kpB: xmssB0, leafB: 2 }),
    "0x190f", // LeafAlreadyUsedA = 6415
  );
  await expectFail(
    "Attack 3: 1-bit tampered Signer B XMSS signature",
    () =>
      runUnlock({ returnTxId: crypto.randomBytes(32), recipientOwner: alice.publicKey, recipientAta: aliceAtaAcc.address, amountRaw: 1_000_000n, kpA: xmssA0, leafA: 3, kpB: xmssB0, leafB: 3, tamperB: true }),
    "0x190e", // InvalidSignatureB = 6414
  );
  await expectFail(
    "Attack 4: Swap recipient ATA to attacker ATA",
    () =>
      runUnlock({ returnTxId: crypto.randomBytes(32), recipientOwner: alice.publicKey, recipientAta: aliceAtaAcc.address, execRecipientAta: attackerAtaAcc.address, amountRaw: 1_000_000n, kpA: xmssA0, leafA: 4, kpB: xmssB0, leafB: 4 }),
    "0x1908", // BadTokenAccount = 6408
  );
  await expectFail(
    `Attack 5: Unlock signed with reserved leaf ${MAX_UNLOCK_LEAVES}`,
    () =>
      runUnlock({ returnTxId: crypto.randomBytes(32), recipientOwner: alice.publicKey, recipientAta: aliceAtaAcc.address, amountRaw: 1_000_000n, kpA: xmssA0, leafA: MAX_UNLOCK_LEAVES, kpB: xmssB0, leafB: 5 }),
    "0x1906", // InvalidArgument = 6406
  );

  // Create a distinct non-ATA SPL token account owned by Alice (same recipient_owner!)
  const aliceNonAtaKeypair = Keypair.generate();
  const aliceNonAta = await createAccount(conn, deployer, mint, alice.publicKey, aliceNonAtaKeypair);
  await expectFail(
    "Attack 6: Unlock diverted to non-ATA token account owned by recipient_owner",
    () =>
      runUnlock({ returnTxId: crypto.randomBytes(32), recipientOwner: alice.publicKey, recipientAta: aliceAtaAcc.address, execRecipientAta: aliceNonAta, amountRaw: 1_000_000n, kpA: xmssA0, leafA: 6, kpB: xmssB0, leafB: 6 }),
    "0x1908", // BadTokenAccount = 6408
  );

  // Attack 7: ExecuteRotateRoots reusing cfg.root_b or cfg.seed_b MUST fail,
  // while fresh distinct roots using reserved leaf 1016 MUST succeed!
  const xmssA1 = generateXmssKeypair();
  const xmssB1 = generateXmssKeypair();
  await expectFail(
    "Attack 7a: ExecuteRotateRoots reusing cfg.root_b",
    () =>
      runRotate({
        proposalId: crypto.randomBytes(32),
        kpA: xmssA0,
        leafA: MAX_UNLOCK_LEAVES,
        kpB: xmssB0,
        leafB: MAX_UNLOCK_LEAVES,
        newRootA: xmssA1.root,
        newSeedA: xmssA1.pkSeed,
        newRootB: xmssB0.root,
        newSeedB: xmssB1.pkSeed,
      }),
    "0x1906", // InvalidArgument = 6406
  );
  await expectFail(
    "Attack 7b: ExecuteRotateRoots reusing cfg.seed_b",
    () =>
      runRotate({
        proposalId: crypto.randomBytes(32),
        kpA: xmssA0,
        leafA: MAX_UNLOCK_LEAVES,
        kpB: xmssB0,
        leafB: MAX_UNLOCK_LEAVES,
        newRootA: xmssA1.root,
        newSeedA: xmssA1.pkSeed,
        newRootB: xmssB1.root,
        newSeedB: xmssB0.pkSeed,
      }),
    "0x1906", // InvalidArgument = 6406
  );

  // Attack 8: CloseProposal + re-open same proposal cleanly
  const closeTestId = crypto.createHash("sha256").update("close-reopen-test").digest();
  const closePropPda = deriveMainnetProposalPda(programId, relayer.publicKey, closeTestId);
  await sendIxs(conn, relayer, [
    buildOpenUnlockProposalInstruction({
      programId,
      payer: relayer.publicKey,
      returnTxId: closeTestId,
      recipientOwner: alice.publicKey,
      recipientAta: aliceAtaAcc.address,
      amountRaw: 1_000_000n,
    }),
  ]);
  await sendIxs(conn, relayer, [
    buildCloseProposalInstruction({ programId, payer: relayer.publicKey, proposalId: closeTestId }),
  ]);
  const closedInfo = await conn.getAccountInfo(closePropPda);
  if (closedInfo !== null) throw new Error("CloseProposal did not close/reclaim account");
  await sendIxs(conn, relayer, [
    buildOpenUnlockProposalInstruction({
      programId,
      payer: relayer.publicKey,
      returnTxId: closeTestId,
      recipientOwner: alice.publicKey,
      recipientAta: aliceAtaAcc.address,
      amountRaw: 2_000_000n,
    }),
  ]);
  const reopenedInfo = await conn.getAccountInfo(closePropPda);
  if (!reopenedInfo) throw new Error("Failed to re-open proposal after CloseProposal");
  await sendIxs(conn, relayer, [
    buildCloseProposalInstruction({ programId, payer: relayer.publicKey, proposalId: closeTestId }),
  ]);
  console.log("Attack 8 (CloseProposal + re-open same proposal cleanly): PASS");

  // 3. 2-of-2 ExecuteRotateRoots using reserved leaf 1016 (Epoch 0 -> Epoch 1)
  const rotId = crypto.createHash("sha256").update("rotate-epoch-1").digest();
  const rotRes = await runRotate({
    proposalId: rotId,
    kpA: xmssA0,
    leafA: MAX_UNLOCK_LEAVES,
    kpB: xmssB0,
    leafB: MAX_UNLOCK_LEAVES,
    newRootA: xmssA1.root,
    newSeedA: xmssA1.pkSeed,
    newRootB: xmssB1.root,
    newSeedB: xmssB1.pkSeed,
  });
  const cfgAfterRot = decodeMainnetVaultConfig((await conn.getAccountInfo(configPda)).data);
  if (cfgAfterRot.epoch !== 1n || cfgAfterRot.usedBitmapA[0] !== 0n || cfgAfterRot.usedBitmapB[0] !== 0n) {
    throw new Error("rotation failed to increment epoch or reset bitmaps");
  }
  console.log(`ExecuteRotateRoots (epoch 0 -> 1, reserved leaf ${MAX_UNLOCK_LEAVES}) PASS: CU=${rotRes.cu} | bitmaps reset=true`);

  // 4. Post-Rotation Unlock #2 (Epoch 1, reusing leaf 0 under fresh roots!)
  const returnId2 = crypto.createHash("sha256").update("l1-return-tx-2").digest();
  const unlock2 = await runUnlock({
    returnTxId: returnId2,
    recipientOwner: alice.publicKey,
    recipientAta: aliceAtaAcc.address,
    amountRaw: 50_000_000n,
    kpA: xmssA1,
    leafA: 0,
    kpB: xmssB1,
    leafB: 0,
  });
  const aliceAfter2 = (await getAccount(conn, aliceAtaAcc.address)).amount;
  if (aliceAfter2 !== 300_000_000n) throw new Error(`expected 300 PQSOL, got ${aliceAfter2}`);
  console.log(`Post-Rotation Unlock #2 (epoch 1, leaf 0) PASS: CU=${unlock2.cu} | alice=300 PQSOL`);

  // 5. Make program IMMUTABLE (upgrade authority -> None)
  execFileSync(
    path.join(SOLANA_BIN_DIR, "solana"),
    ["program", "set-upgrade-authority", programId.toBase58(), "--final", "--url", RPC_URL, "--keypair", deployerPath],
    { stdio: "pipe" },
  );
  console.log(`Program finalized IMMUTABLE (upgrade authority = None): PASS`);
  console.log(`=== ALL MAINNET PQ VAULT E2E & ADVERSARIAL CHECKS PASSED ===`);
}

main()
  .then(() => { cleanup(); process.exit(0); })
  .catch((err) => { console.error(err); cleanup(); process.exit(1); });
