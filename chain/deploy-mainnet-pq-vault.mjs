#!/usr/bin/env node
/**
 * Idempotent Solana Mainnet deployment & initialization script for the
 * Immutable 2-of-2 Full 256-bit XMSS-SHA256 PDA Vault (`edge-mainnet-vault`).
 *
 * Usage:
 *   node chain/deploy-mainnet-pq-vault.mjs --dry-run
 *   node chain/deploy-mainnet-pq-vault.mjs --execute [--mainnet-rpc <URL>] [--deployer-key <PATH>]
 *   node chain/deploy-mainnet-pq-vault.mjs --execute --finalize-immutable
 *
 * Defaults to --dry-run unless --execute is explicitly passed.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  buildInitMainnetVaultInstruction,
  decodeMainnetVaultConfig,
  deriveMainnetVaultAuthorityPda,
  deriveMainnetVaultConfigPda,
  loadXmssKeypairFile,
} from "../backend/src/mainnet-xmss.js";

const require = createRequire("./backend/package.json");
const {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMint,
} = require("@solana/spl-token");

const DEFAULT_ELF_PATH =
  "./programs/edge-mainnet-vault/target/deploy/edge_mainnet_vault.so";
const DEFAULT_SOLANA_BIN =
  path.join(process.env.HOME || os.homedir(), ".local/share/solana/install/active_release/bin/solana");
const DEFAULT_PROGRAM_KEY_PATH =
  "/var/lib/edgenet-l1/keys/mainnet-vault-program.json";
const DEFAULT_DEPLOYER_KEY_PATH =
  process.env.MAINNET_OPERATOR_KEY_PATH ||
  "/var/lib/edgenet-l1/keys/authority.json";
const DEFAULT_XMSS_AUTHORITY_PATH =
  process.env.MAINNET_XMSS_AUTHORITY_PATH ||
  "/var/lib/edgenet-l1/keys/mainnet-xmss-authority.json";
const DEFAULT_XMSS_COSIGNER_PATH =
  process.env.MAINNET_XMSS_COSIGNER_PATH ||
  "/var/lib/edgenet-l1/keys/mainnet-xmss-cosigner.json";
const DEFAULT_MAINNET_MINT = "kDSSosY1N6kYikrfgfLUnE587xqgXKZtdKjeXAupump";
const DEFAULT_MAINNET_RPC =
  process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";
const DEFAULT_MAX_UNLOCK_RAW = 1_000_000_000_000n;
const DEFAULT_MINT_DECIMALS = 6;
const MIN_DEPLOYER_LAMPORTS = 900_000_000n; // 0.90 SOL
const BPF_LOADER_UPGRADEABLE_ID = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function loadEd25519Keypair(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const bytes = Array.isArray(raw) ? raw : raw?.secretKey;
  if (!Array.isArray(bytes) || bytes.length !== 64) {
    throw new Error(`Keypair at ${filePath} must hold 64 secret key bytes`);
  }
  return {
    keypair: Keypair.fromSecretKey(Uint8Array.from(bytes)),
    isRawArray: Array.isArray(raw),
  };
}

function readXmssMeta(filePath, verifyTree = false) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (raw?.scheme !== "xmss-sha256-h10") {
    throw new Error(`Unsupported XMSS scheme in ${filePath}`);
  }
  if (!/^[0-9a-f]{64}$/i.test(String(raw.rootHex || ""))) {
    throw new Error(`Missing valid rootHex in ${filePath}`);
  }
  if (!/^[0-9a-f]{64}$/i.test(String(raw.pkSeedHex || ""))) {
    throw new Error(`Missing valid pkSeedHex in ${filePath}`);
  }
  if (verifyTree) {
    const kp = loadXmssKeypairFile(filePath);
    return {
      scheme: kp.scheme,
      rootHex: kp.rootHex,
      pkSeedHex: kp.pkSeedHex,
      root: kp.root,
      pkSeed: kp.pkSeed,
      treeVerified: true,
    };
  }
  const rootHex = raw.rootHex.toLowerCase();
  const pkSeedHex = raw.pkSeedHex.toLowerCase();
  return {
    scheme: raw.scheme,
    rootHex,
    pkSeedHex,
    root: Buffer.from(rootHex, "hex"),
    pkSeed: Buffer.from(pkSeedHex, "hex"),
    treeVerified: false,
  };
}

function inspectElf(elfPath) {
  const bytes = fs.readFileSync(elfPath);
  const magicOk =
    bytes.length >= 64 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46;
  const eFlags = bytes.length >= 52 ? bytes.readUInt32LE(48) : -1;
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return {
    path: elfPath,
    sizeBytes: bytes.length,
    magicOk,
    eFlags,
    sha256,
    bytes,
  };
}

async function inspectProgramAndData(conn, programId, localElf = null) {
  const info = await conn.getAccountInfo(programId, "confirmed");
  if (!info) {
    return {
      deployed: false,
      executable: false,
      programDataAddress: null,
      slot: null,
      immutable: false,
      upgradeAuthority: null,
      onChainElfSha256: null,
      onChainElfMatch: null,
    };
  }
  const data = Buffer.from(info.data);
  let programDataAddress = null;
  if (
    info.owner.equals(BPF_LOADER_UPGRADEABLE_ID) &&
    data.length >= 36 &&
    data.readUInt32LE(0) === 2
  ) {
    programDataAddress = new PublicKey(data.subarray(4, 36));
  }
  if (!programDataAddress) {
    return {
      deployed: true,
      executable: Boolean(info.executable),
      programDataAddress: null,
      slot: null,
      immutable: false,
      upgradeAuthority: null,
      onChainElfSha256: null,
      onChainElfMatch: null,
    };
  }
  const pdInfo = await conn.getAccountInfo(programDataAddress, "confirmed");
  if (!pdInfo?.data || pdInfo.data.length < 45) {
    return {
      deployed: true,
      executable: Boolean(info.executable),
      programDataAddress: programDataAddress.toBase58(),
      slot: null,
      immutable: false,
      upgradeAuthority: null,
      onChainElfSha256: null,
      onChainElfMatch: null,
    };
  }
  const pd = Buffer.from(pdInfo.data);
  const stateTag = pd.readUInt32LE(0);
  const slot = stateTag === 3 ? pd.readBigUInt64LE(4).toString() : null;
  const hasAuth = stateTag === 3 && pd[12] === 1;
  const upgradeAuthority = hasAuth
    ? new PublicKey(pd.subarray(13, 45)).toBase58()
    : null;

  let onChainElfSha256 = null;
  let onChainElfMatch = null;
  if (localElf && stateTag === 3) {
    if (pd.length >= 45 + localElf.sizeBytes) {
      const elfSlice = pd.subarray(45, 45 + localElf.sizeBytes);
      const trailing = pd.subarray(45 + localElf.sizeBytes);
      let trailingZero = true;
      for (let i = 0; i < trailing.length; i += 1) {
        if (trailing[i] !== 0) {
          trailingZero = false;
          break;
        }
      }
      onChainElfSha256 = crypto
        .createHash("sha256")
        .update(elfSlice)
        .digest("hex");
      onChainElfMatch =
        onChainElfSha256 === localElf.sha256 && trailingZero;
    } else {
      onChainElfMatch = false;
    }
  }

  return {
    deployed: true,
    executable: Boolean(info.executable),
    programDataAddress: programDataAddress.toBase58(),
    slot,
    immutable: stateTag === 3 && pd[12] === 0,
    upgradeAuthority,
    onChainElfSha256,
    onChainElfMatch,
  };
}

function withRawKeypairFile(keyPath, loaded, fn) {
  if (loaded.isRawArray) return fn(keyPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pq-vault-kp-"));
  const tmpPath = path.join(tmpDir, "keypair.json");
  fs.writeFileSync(tmpPath, JSON.stringify(Array.from(loaded.keypair.secretKey)), {
    mode: 0o600,
  });
  try {
    return fn(tmpPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const execute = Boolean(args.execute) && !args["dry-run"];
  const finalizeImmutable = Boolean(args["finalize-immutable"]);

  const elfPath = args.elf || DEFAULT_ELF_PATH;
  const solanaBin = args["solana-bin"] || DEFAULT_SOLANA_BIN;
  const programKeyPath = args["program-key"] || DEFAULT_PROGRAM_KEY_PATH;
  const deployerKeyPath = args["deployer-key"] || DEFAULT_DEPLOYER_KEY_PATH;
  const xmssAuthorityPath =
    args["xmss-authority-key"] || DEFAULT_XMSS_AUTHORITY_PATH;
  const xmssCosignerPath =
    args["xmss-cosigner-key"] || DEFAULT_XMSS_COSIGNER_PATH;
  const mainnetRpc = String(args["mainnet-rpc"] || DEFAULT_MAINNET_RPC).trim();
  const mintPubkey = new PublicKey(args.mint || DEFAULT_MAINNET_MINT);
  const maxUnlockRaw = BigInt(args["max-unlock-raw"] || DEFAULT_MAX_UNLOCK_RAW);
  const mintDecimals = Number(args["mint-decimals"] ?? DEFAULT_MINT_DECIMALS);

  const elf = inspectElf(elfPath);
  if (!elf.magicOk || elf.eFlags !== 0) {
    throw new Error(
      `ELF at ${elfPath} is invalid for Solana Mainnet (magicOk=${elf.magicOk}, e_flags=${elf.eFlags})`,
    );
  }
  if (!fs.existsSync(solanaBin)) {
    throw new Error(`solana CLI not found at ${solanaBin}`);
  }

  const programKpLoaded = loadEd25519Keypair(programKeyPath);
  const deployerLoaded = loadEd25519Keypair(deployerKeyPath);
  const programId = programKpLoaded.keypair.publicKey;
  const deployer = deployerLoaded.keypair;

  // In --execute mode, cryptographically verify both XMSS Merkle roots against their master seeds.
  const xmssA = readXmssMeta(xmssAuthorityPath, execute);
  const xmssB = readXmssMeta(xmssCosignerPath, execute);

  const configPda = deriveMainnetVaultConfigPda(programId);
  const vaultAuthorityPda = deriveMainnetVaultAuthorityPda(programId);
  const vaultAta = getAssociatedTokenAddressSync(
    mintPubkey,
    vaultAuthorityPda,
    true,
  );

  const conn = new Connection(mainnetRpc, "confirmed");

  let deployerLamports = null;
  let deployerRpcError = null;
  try {
    deployerLamports = BigInt(
      await conn.getBalance(deployer.publicKey, "confirmed"),
    );
  } catch (err) {
    deployerRpcError = err?.message || String(err);
  }

  let mintState = {
    exists: false,
    decimals: null,
    supply: null,
    freezeAuthority: null,
    error: null,
  };
  try {
    const info = await getMint(conn, mintPubkey, "confirmed");
    mintState = {
      exists: Boolean(info.isInitialized),
      decimals: info.decimals,
      supply: info.supply.toString(),
      freezeAuthority: info.freezeAuthority
        ? info.freezeAuthority.toBase58()
        : null,
      error: null,
    };
  } catch (err) {
    mintState.error = err?.message || String(err);
  }

  let programState = null;
  let programRpcError = null;
  try {
    programState = await inspectProgramAndData(conn, programId, elf);
  } catch (err) {
    programRpcError = err?.message || String(err);
  }

  let vaultAtaState = { exists: false, owner: null, mint: null, amountRaw: null };
  try {
    const acct = await getAccount(conn, vaultAta, "confirmed");
    vaultAtaState = {
      exists: true,
      owner: acct.owner.toBase58(),
      mint: acct.mint.toBase58(),
      amountRaw: acct.amount.toString(),
    };
  } catch {
    /* not created yet */
  }

  let vaultConfigState = { initialized: false, decoded: null };
  try {
    const cfgInfo = await conn.getAccountInfo(configPda, "confirmed");
    if (cfgInfo?.data && cfgInfo.owner?.equals(programId)) {
      const dec = decodeMainnetVaultConfig(Buffer.from(cfgInfo.data));
      vaultConfigState = {
        initialized: true,
        decoded: {
          mint: dec.mint,
          vaultAta: dec.vaultAta,
          rootA: dec.rootA,
          seedA: dec.seedA,
          rootB: dec.rootB,
          seedB: dec.seedB,
          epoch: dec.epoch.toString(),
          maxUnlockRaw: dec.maxUnlockRaw.toString(),
          totalUnlockedRaw: dec.totalUnlockedRaw.toString(),
          unlockCount: dec.unlockCount.toString(),
          mintDecimals: dec.mintDecimals,
        },
      };
    }
  } catch {
    /* not initialized yet */
  }

  const hasMinSol =
    deployerLamports !== null && deployerLamports >= MIN_DEPLOYER_LAMPORTS;
  const needsDeploy = !(
    programState?.deployed &&
    programState?.executable &&
    programState?.onChainElfMatch === true
  );
  const needsAta = !vaultAtaState.exists;
  const needsInitVault = !vaultConfigState.initialized;
  const needsFinalize =
    finalizeImmutable && !(programState?.immutable === true);

  if (!execute) {
    const checklist = {
      mode: "dry-run",
      mainnetRpc,
      identifiers: {
        programId: programId.toBase58(),
        vaultConfigPda: configPda.toBase58(),
        vaultAuthorityPda: vaultAuthorityPda.toBase58(),
        vaultAta: vaultAta.toBase58(),
        mainnetMint: mintPubkey.toBase58(),
        deployerPubkey: deployer.publicKey.toBase58(),
        xmssAuthorityRootHex: xmssA.rootHex,
        xmssAuthoritySeedHex: xmssA.pkSeedHex,
        xmssCosignerRootHex: xmssB.rootHex,
        xmssCosignerSeedHex: xmssB.pkSeedHex,
        maxUnlockRaw: maxUnlockRaw.toString(),
        mintDecimals,
      },
      checks: {
        elf: {
          ok: elf.magicOk && elf.eFlags === 0,
          path: elf.path,
          sizeBytes: elf.sizeBytes,
          eFlags: elf.eFlags,
          elfSha256: elf.sha256,
          onChainElfMatch: programState?.onChainElfMatch ?? null,
        },
        solanaCli: { ok: true, path: solanaBin },
        xmssKeys: {
          ok: true,
          authorityPath: xmssAuthorityPath,
          cosignerPath: xmssCosignerPath,
        },
        deployerBalance: {
          ok: needsDeploy ? hasMinSol : deployerLamports !== null,
          lamports: deployerLamports !== null ? deployerLamports.toString() : null,
          sol:
            deployerLamports !== null
              ? Number(deployerLamports) / LAMPORTS_PER_SOL
              : null,
          minRequiredSol: Number(MIN_DEPLOYER_LAMPORTS) / LAMPORTS_PER_SOL,
          rpcError: deployerRpcError,
        },
        mainnetMint: {
          ok:
            mintState.exists &&
            mintState.decimals === mintDecimals &&
            mintState.freezeAuthority === null,
          ...mintState,
        },
        onChain: {
          program: programState,
          programRpcError,
          vaultAta: vaultAtaState,
          vaultConfig: vaultConfigState,
        },
      },
      plannedActions: [
        needsDeploy
          ? `Deploy ${elf.path} (${elf.sizeBytes} B, sha256=${elf.sha256}) to ${programId.toBase58()}`
          : "Skip program deploy (already deployed, executable, and on-chain ELF SHA-256 matches local .so)",
        needsAta && needsInitVault
          ? `Atomically create PDA-owned Vault ATA ${vaultAta.toBase58()} (owner=${vaultAuthorityPda.toBase58()}, allowOwnerOffCurve=true) AND call InitVault on ${configPda.toBase58()} (maxUnlockRaw=${maxUnlockRaw.toString()}, decimals=${mintDecimals})`
          : needsAta
            ? `Create PDA-owned Vault ATA ${vaultAta.toBase58()} (owner=${vaultAuthorityPda.toBase58()}, allowOwnerOffCurve=true)`
            : "Skip Vault ATA creation (already exists)",
        needsAta && needsInitVault
          ? "Bundled atomically with Vault ATA creation above"
          : needsInitVault
            ? `Call InitVault on ${configPda.toBase58()} (maxUnlockRaw=${maxUnlockRaw.toString()}, decimals=${mintDecimals})`
            : "Skip InitVault (VaultConfig already initialized)",
        finalizeImmutable
          ? needsFinalize
            ? `Revoke upgrade authority via solana program set-upgrade-authority ${programId.toBase58()} --final`
            : "Skip finalize-immutable (program already immutable)"
          : "Upgrade authority retained (pass --finalize-immutable after verifying InitVault)",
      ],
      readyToExecute:
        elf.magicOk &&
        elf.eFlags === 0 &&
        mintState.exists &&
        mintState.decimals === mintDecimals &&
        mintState.freezeAuthority === null &&
        (!needsDeploy || hasMinSol),
    };
    console.log(JSON.stringify(checklist, null, 2));
    return;
  }

  // -------------------- EXECUTE MODE --------------------
  if (
    !mintState.exists ||
    mintState.decimals !== mintDecimals ||
    mintState.freezeAuthority !== null
  ) {
    throw new Error(
      `Mainnet mint ${mintPubkey.toBase58()} verification failed (exists=${mintState.exists}, decimals=${mintState.decimals}, freezeAuthority=${mintState.freezeAuthority}, error=${mintState.error})`,
    );
  }
  if (deployerLamports === null) {
    throw new Error(`Failed to read deployer SOL balance: ${deployerRpcError}`);
  }
  if (needsDeploy && programState?.deployed && programState?.immutable) {
    throw new Error(
      `Deployed program ${programId.toBase58()} is immutable but on-chain ELF does not match local ${elfPath} (local=${elf.sha256}, onChain=${programState.onChainElfSha256})`,
    );
  }
  if (needsDeploy && !hasMinSol) {
    throw new Error(
      `Deployer ${deployer.publicKey.toBase58()} has ${(Number(deployerLamports) / LAMPORTS_PER_SOL).toFixed(4)} SOL; requires at least 0.90 SOL for deploy rent + ATA + VaultConfig + fees`,
    );
  }

  const actions = [];

  // 1. Deploy program (idempotent, also redeploys on on-chain ELF SHA-256 mismatch)
  if (needsDeploy) {
    withRawKeypairFile(deployerKeyPath, deployerLoaded, (rawDeployerPath) =>
      withRawKeypairFile(programKeyPath, programKpLoaded, (rawProgPath) => {
        execFileSync(
          solanaBin,
          [
            "program",
            "deploy",
            elfPath,
            "--url",
            mainnetRpc,
            "--keypair",
            rawDeployerPath,
            "--program-id",
            rawProgPath,
          ],
          { stdio: "inherit" },
        );
      }),
    );
    actions.push({
      step: "deploy",
      status: "executed",
      programId: programId.toBase58(),
      elfSha256: elf.sha256,
    });
  } else {
    actions.push({ step: "deploy", status: "skipped-already-deployed" });
  }

  // 2 + 3. Bundle Vault ATA creation + InitVault atomically when both are needed.
  if (needsAta && needsInitVault) {
    const createAtaIx = createAssociatedTokenAccountIdempotentInstruction(
      deployer.publicKey,
      vaultAta,
      vaultAuthorityPda,
      mintPubkey,
      TOKEN_PROGRAM_ID,
    );
    const initIx = buildInitMainnetVaultInstruction({
      programId,
      payer: deployer.publicKey,
      mint: mintPubkey,
      vaultAta,
      rootA: xmssA.root,
      seedA: xmssA.pkSeed,
      rootB: xmssB.root,
      seedB: xmssB.pkSeed,
      maxUnlockRaw,
      mintDecimals,
    });
    const sig = await sendAndConfirmTransaction(
      conn,
      new Transaction().add(createAtaIx, initIx),
      [deployer],
      { commitment: "confirmed" },
    );
    actions.push({
      step: "createVaultAta",
      status: "executed-atomic-with-init",
      signature: sig,
      vaultAta: vaultAta.toBase58(),
    });
    actions.push({
      step: "initVault",
      status: "executed-atomic-with-ata",
      signature: sig,
    });
  } else {
    if (needsAta) {
      const tx = new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(
          deployer.publicKey,
          vaultAta,
          vaultAuthorityPda,
          mintPubkey,
          TOKEN_PROGRAM_ID,
        ),
      );
      const sig = await sendAndConfirmTransaction(conn, tx, [deployer], {
        commitment: "confirmed",
      });
      actions.push({
        step: "createVaultAta",
        status: "executed",
        signature: sig,
        vaultAta: vaultAta.toBase58(),
      });
    } else {
      if (
        vaultAtaState.owner !== vaultAuthorityPda.toBase58() ||
        vaultAtaState.mint !== mintPubkey.toBase58()
      ) {
        throw new Error(
          `Existing Vault ATA ${vaultAta.toBase58()} owner/mint mismatch`,
        );
      }
      actions.push({ step: "createVaultAta", status: "skipped-already-exists" });
    }

    if (needsInitVault) {
      const initIx = buildInitMainnetVaultInstruction({
        programId,
        payer: deployer.publicKey,
        mint: mintPubkey,
        vaultAta,
        rootA: xmssA.root,
        seedA: xmssA.pkSeed,
        rootB: xmssB.root,
        seedB: xmssB.pkSeed,
        maxUnlockRaw,
        mintDecimals,
      });
      const sig = await sendAndConfirmTransaction(
        conn,
        new Transaction().add(initIx),
        [deployer],
        { commitment: "confirmed" },
      );
      actions.push({ step: "initVault", status: "executed", signature: sig });
    } else {
      actions.push({ step: "initVault", status: "skipped-already-initialized" });
    }
  }

  // Read back and verify VaultConfig BEFORE optional immutable finalization!
  const cfgInfo = await conn.getAccountInfo(configPda, "confirmed");
  if (!cfgInfo?.data || !cfgInfo.owner?.equals(programId)) {
    throw new Error("VaultConfig verification failed after InitVault");
  }
  const verifiedCfg = decodeMainnetVaultConfig(Buffer.from(cfgInfo.data));
  const bitmapsAllZero =
    verifiedCfg.usedBitmapA.length === 16 &&
    verifiedCfg.usedBitmapB.length === 16 &&
    verifiedCfg.usedBitmapA.every((w) => BigInt(w) === 0n) &&
    verifiedCfg.usedBitmapB.every((w) => BigInt(w) === 0n);
  if (
    verifiedCfg.mint !== mintPubkey.toBase58() ||
    verifiedCfg.vaultAta !== vaultAta.toBase58() ||
    verifiedCfg.rootA !== xmssA.rootHex ||
    verifiedCfg.seedA !== xmssA.pkSeedHex ||
    verifiedCfg.rootB !== xmssB.rootHex ||
    verifiedCfg.seedB !== xmssB.pkSeedHex ||
    verifiedCfg.mintDecimals !== mintDecimals ||
    BigInt(verifiedCfg.maxUnlockRaw) !== maxUnlockRaw ||
    BigInt(verifiedCfg.epoch) !== 0n ||
    !bitmapsAllZero
  ) {
    throw new Error(
      "On-chain VaultConfig does not match expected mint/vaultAta/XMSS roots/seeds/maxUnlockRaw/epoch=0/zeroed bitmaps!",
    );
  }

  // 4. Optional immutable finalization (ONLY after VaultConfig + ELF hash verified!)
  if (finalizeImmutable) {
    const preFinal = await inspectProgramAndData(conn, programId, elf);
    if (preFinal.onChainElfMatch !== true) {
      throw new Error(
        `Refusing --finalize-immutable: on-chain ELF SHA-256 mismatch (local=${elf.sha256}, onChain=${preFinal.onChainElfSha256})`,
      );
    }
    if (!preFinal.immutable) {
      withRawKeypairFile(deployerKeyPath, deployerLoaded, (rawDeployerPath) => {
        execFileSync(
          solanaBin,
          [
            "program",
            "set-upgrade-authority",
            programId.toBase58(),
            "--final",
            "--url",
            mainnetRpc,
            "--keypair",
            rawDeployerPath,
          ],
          { stdio: "inherit" },
        );
      });
      actions.push({ step: "finalizeImmutable", status: "executed" });
    } else {
      actions.push({ step: "finalizeImmutable", status: "skipped-already-immutable" });
    }
  }

  // 5. Final verification readback
  const finalProgram = await inspectProgramAndData(conn, programId, elf);
  const finalAta = await getAccount(conn, vaultAta, "confirmed");
  const finalBalance = BigInt(
    await conn.getBalance(deployer.publicKey, "confirmed"),
  );

  const report = {
    mode: "execute",
    ok: true,
    mainnetRpc,
    elfSha256: elf.sha256,
    onChainElfMatch: finalProgram.onChainElfMatch,
    actions,
    verification: {
      programId: programId.toBase58(),
      programData: finalProgram,
      vaultConfigPda: configPda.toBase58(),
      vaultAuthorityPda: vaultAuthorityPda.toBase58(),
      vaultConfig: {
        mint: verifiedCfg.mint,
        vaultAta: verifiedCfg.vaultAta,
        rootA: verifiedCfg.rootA,
        seedA: verifiedCfg.seedA,
        rootB: verifiedCfg.rootB,
        seedB: verifiedCfg.seedB,
        epoch: verifiedCfg.epoch.toString(),
        maxUnlockRaw: verifiedCfg.maxUnlockRaw.toString(),
        totalUnlockedRaw: verifiedCfg.totalUnlockedRaw.toString(),
        unlockCount: verifiedCfg.unlockCount.toString(),
        mintDecimals: verifiedCfg.mintDecimals,
      },
      vaultAta: {
        address: vaultAta.toBase58(),
        mint: finalAta.mint.toBase58(),
        owner: finalAta.owner.toBase58(),
        amountRaw: finalAta.amount.toString(),
      },
      deployerRemainingSol: Number(finalBalance) / LAMPORTS_PER_SOL,
    },
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(
    JSON.stringify(
      { ok: false, error: err?.message || String(err) },
      null,
      2,
    ),
  );
  process.exit(1);
});
