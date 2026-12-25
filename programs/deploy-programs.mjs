#!/usr/bin/env node
/**
 * Deploys edge-bridge.so and edge-amm.so to PQSOL through the BPF
 * upgradeable loader (web3.js straight, no client-side ELF checks), then
 * initializes BridgeConfig and MarketConfig and writes /opt/pqsol/deploy.json.
 *
 * Re-running upgrades already-deployed programs and only initializes missing
 * config PDAs.
 *
 * Key files (generated on first run, 0600):
 *   keys/authority.json       bridge + AMM authority (signer)
 *   keys/cosigner.json        independent 2-of-2 cosigner (signer)
 *   keys/bridge-program.json  edge-bridge program keypair / program id
 *   keys/amm-program.json     edge-amm program keypair / program id
 * Env overrides: RPC_URL, AUTHORITY_KEYPAIR, COSIGNER_KEYPAIR,
 *   BRIDGE_PROGRAM_KEYPAIR, AMM_PROGRAM_KEYPAIR, MAINNET_MINT,
 *   MAX_RELEASE_LAMPORTS, MAX_RETURN_LAMPORTS, LAUNCH_FEE_LAMPORTS,
 *   TRADE_FEE_BPS, BURN_SHARE_BPS, GRADUATION_EDGE_LAMPORTS,
 *   VIRTUAL_EDGE_LAMPORTS.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function loadWeb3() {
  const candidates = [
    process.env.SOLANA_WEB3_PATH,
    "@solana/web3.js",

  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // try next location
    }
  }
  throw new Error(
    "Cannot resolve @solana/web3.js. Set SOLANA_WEB3_PATH or install it next to this script."
  );
}

const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} = loadWeb3();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, ".."); // edgenet-l1/
const KEYS_DIR = path.join(ROOT, "keys");
const DEPLOY_JSON = path.join(ROOT, "deploy.json");
const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SYSVAR_RENT = new PublicKey("SysvarRent111111111111111111111111111111111");
const SYSVAR_CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const CHUNK = 900;

const BRIDGE_SEED_CONFIG = Buffer.from("edge-bridge-config");
const BRIDGE_SEED_VAULT = Buffer.from("edge-bridge-vault");
const BRIDGE_CONFIG_DISC = "EDGBRG01";
const BRIDGE_CONFIG_LEN = 147;

const AMM_SEED_CONFIG = Buffer.from("amm-config");
const AMM_SEED_BURN = Buffer.from("amm-burn-sink");
const AMM_SEED_TREASURY = Buffer.from("amm-treasury");
const AMM_CONFIG_DISC = "EDGAMM01";
const AMM_CONFIG_LEN = 146;

const DEFAULT_MAX_RELEASE_LAMPORTS = 1_000_000_000_000_000n; // 1,000,000 EDGE
const DEFAULT_MAX_RETURN_LAMPORTS = 1_000_000_000_000_000n;
const DEFAULT_LAUNCH_FEE_LAMPORTS = 1_000_000_000_000n; // 1,000 EDGE
const DEFAULT_TRADE_FEE_BPS = 100; // 1.00%
const DEFAULT_BURN_SHARE_BPS = 8000; // 80% burn / 20% treasury
const DEFAULT_GRADUATION_EDGE_LAMPORTS = 500_000_000_000_000n; // 500,000 EDGE
const DEFAULT_VIRTUAL_EDGE_LAMPORTS = 150_000_000_000_000n; // 150,000 EDGE

const le16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
};
const le32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
};
const le64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
};

function u64Env(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return BigInt(fallback);
  return BigInt(raw);
}
function u16Env(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return Number(raw);
}

function keypairFromFile(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
}

function loadOrCreateKeypair(file, label) {
  if (fs.existsSync(file)) return keypairFromFile(file);
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), {
    mode: 0o600,
  });
  console.log(`Generated ${label} keypair: ${kp.publicKey.toBase58()} (${file})`);
  return kp;
}

function resolveSoPath(name) {
  const underscored = name.replaceAll("-", "_");
  const candidates = [
    path.join(HERE, name, "target", "deploy", `${name}.so`),
    path.join(HERE, name, "target", "deploy", `${underscored}.so`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    `Missing ${name}.so (run ./build.sh first). Looked in: ${candidates.join(", ")}`
  );
}

async function send(connection, tx, signers, label, { simulate = true } = {}) {
  if (simulate) {
    const sim = await connection.simulateTransaction(tx, signers);
    if (sim.value.err) {
      console.error(`${label} simulation failed:`, JSON.stringify(sim.value.err));
      (sim.value.logs || []).forEach((l) => console.error("  " + l));
      throw new Error(`${label} failed`);
    }
  }
  const sig = await sendAndConfirmTransaction(connection, tx, signers, {
    commitment: "confirmed",
  });
  console.log(`${label}: ${sig}`);
  return sig;
}

async function deployProgram(connection, authority, programKp, soPath) {
  const elf = fs.readFileSync(soPath);
  const eFlags = elf.readUInt32LE(48);
  if (eFlags !== 3) {
    throw new Error(`${soPath}: e_flags=${eFlags}, expected SBPFv3 (3)`);
  }
  console.log(
    `Deploying ${path.basename(soPath)}: ${elf.length} bytes, e_flags=${eFlags}, program=${programKp.publicKey.toBase58()}`
  );

  // 1. create + initialize buffer account
  const bufferKp = Keypair.generate();
  const bufferSpace = 37 + elf.length;
  const rent = await connection.getMinimumBalanceForRentExemption(bufferSpace);
  const initBuf = new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: authority.publicKey,
      newAccountPubkey: bufferKp.publicKey,
      lamports: rent,
      space: bufferSpace,
      programId: LOADER,
    }),
    new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: bufferKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: authority.publicKey, isSigner: true, isWritable: false },
      ],
      data: le32(0),
    })
  );
  await send(connection, initBuf, [authority, bufferKp], "initializeBuffer");

  // 2. write the ELF in chunks
  for (let off = 0; off < elf.length; off += CHUNK) {
    const chunk = elf.subarray(off, Math.min(off + CHUNK, elf.length));
    const tx = new Transaction().add(
      new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: bufferKp.publicKey, isSigner: false, isWritable: true },
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([le32(1), le32(off), le64(chunk.length), chunk]),
      })
    );
    await send(connection, tx, [authority], `write@${off}`, { simulate: false });
  }

  // 3. create the Program account (or upgrade), then deploy/upgrade from buffer
  const programAccount = await connection.getAccountInfo(programKp.publicKey);
  const [programData] = PublicKey.findProgramAddressSync(
    [programKp.publicKey.toBuffer()],
    LOADER
  );

  const pre = [];
  let finalIx;
  if (programAccount) {
    finalIx = new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: programKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: bufferKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: authority.publicKey, isSigner: true, isWritable: true },
        { pubkey: SYSVAR_RENT, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK, isSigner: false, isWritable: false },
        { pubkey: authority.publicKey, isSigner: true, isWritable: false },
      ],
      data: le32(3),
    });
  } else {
    pre.push(
      SystemProgram.createAccount({
        fromPubkey: authority.publicKey,
        newAccountPubkey: programKp.publicKey,
        lamports: await connection.getMinimumBalanceForRentExemption(36),
        space: 36,
        programId: LOADER,
      })
    );
    finalIx = new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: authority.publicKey, isSigner: true, isWritable: true },
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: programKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: bufferKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_RENT, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: authority.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([le32(2), le64(elf.length)]),
    });
  }

  const deployTx = new Transaction().add(...pre, finalIx);
  await send(
    connection,
    deployTx,
    [authority, programKp],
    programAccount ? "upgrade" : "deploy"
  );

  const info = await connection.getAccountInfo(programKp.publicKey);
  if (!info || info.owner.toBase58() !== LOADER.toBase58()) {
    throw new Error(`program ${programKp.publicKey.toBase58()} not owned by loader after deploy`);
  }
  console.log(
    `program account: ${programKp.publicKey.toBase58()} owner=${info.owner.toBase58()} len=${info.data.length}`
  );
  return { elfLength: elf.length, eFlags, soPath };
}

async function initBridge(connection, authority, cosigner, bridgeProgramId, mainnetMint, maxRelease, maxReturn) {
  const [configPda, configBump] = PublicKey.findProgramAddressSync(
    [BRIDGE_SEED_CONFIG],
    bridgeProgramId
  );
  const [vaultPda, vaultBump] = PublicKey.findProgramAddressSync(
    [BRIDGE_SEED_VAULT],
    bridgeProgramId
  );

  const existing = await connection.getAccountInfo(configPda);
  if (!existing) {
    const ix = new TransactionInstruction({
      programId: bridgeProgramId,
      keys: [
        { pubkey: authority.publicKey, isSigner: true, isWritable: true },
        { pubkey: cosigner.publicKey, isSigner: true, isWritable: false },
        { pubkey: configPda, isSigner: false, isWritable: true },
        { pubkey: vaultPda, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      // Tag 0: [0, mainnet_mint(32), max_release(u64), max_return(u64)]
      data: Buffer.concat([
        Buffer.from([0]),
        mainnetMint.toBuffer(),
        le64(maxRelease),
        le64(maxReturn),
      ]),
    });
    await send(
      connection,
      new Transaction().add(ix),
      [authority, cosigner],
      "InitBridge"
    );
  } else {
    console.log("BridgeConfig already initialised:", configPda.toBase58());
  }

  const account = await connection.getAccountInfo(configPda);
  if (!account) throw new Error("BridgeConfig PDA missing after initialisation");
  const disc = account.data.subarray(0, 8).toString("ascii");
  if (account.data.length !== BRIDGE_CONFIG_LEN || disc !== BRIDGE_CONFIG_DISC) {
    throw new Error(
      `unexpected BridgeConfig: len=${account.data.length} disc=${disc}`
    );
  }
  const data = account.data;
  const config = {
    authority: new PublicKey(data.subarray(8, 40)),
    cosigner: new PublicKey(data.subarray(40, 72)),
    mainnetMint: new PublicKey(data.subarray(72, 104)),
    maxReleaseLamports: data.readBigUInt64LE(104),
    maxReturnLamports: data.readBigUInt64LE(112),
    totalReleased: data.readBigUInt64LE(120),
    totalReturned: data.readBigUInt64LE(128),
    releaseCount: data.readBigUInt64LE(136),
    paused: data.readUInt8(144),
    configBump: data.readUInt8(145),
    vaultBump: data.readUInt8(146),
  };
  if (config.authority.toBase58() !== authority.publicKey.toBase58()) {
    throw new Error(
      `on-chain bridge authority ${config.authority.toBase58()} != keypair ${authority.publicKey.toBase58()}`
    );
  }
  if (config.cosigner.toBase58() !== cosigner.publicKey.toBase58()) {
    throw new Error(
      `on-chain bridge cosigner ${config.cosigner.toBase58()} != keys/cosigner.json ${cosigner.publicKey.toBase58()}`
    );
  }
  if (config.configBump !== configBump || config.vaultBump !== vaultBump) {
    throw new Error("BridgeConfig bumps do not match canonical PDAs");
  }
  return { configPda, vaultPda, configBump, vaultBump, config };
}

async function initAmm(connection, authority, ammProgramId, params) {
  const [configPda, configBump] = PublicKey.findProgramAddressSync(
    [AMM_SEED_CONFIG],
    ammProgramId
  );
  const [burnSinkPda, burnBump] = PublicKey.findProgramAddressSync(
    [AMM_SEED_BURN],
    ammProgramId
  );
  const [treasuryPda, treasuryBump] = PublicKey.findProgramAddressSync(
    [AMM_SEED_TREASURY],
    ammProgramId
  );

  const existing = await connection.getAccountInfo(configPda);
  if (!existing) {
    const ix = new TransactionInstruction({
      programId: ammProgramId,
      keys: [
        { pubkey: authority.publicKey, isSigner: true, isWritable: true },
        { pubkey: configPda, isSigner: false, isWritable: true },
        { pubkey: burnSinkPda, isSigner: false, isWritable: false },
        { pubkey: treasuryPda, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      // Tag 0: [0, launch_fee(u64), trade_fee_bps(u16), burn_share_bps(u16),
      //         graduation_edge(u64), virtual_edge(u64)]
      data: Buffer.concat([
        Buffer.from([0]),
        le64(params.launchFeeLamports),
        le16(params.tradeFeeBps),
        le16(params.burnShareBps),
        le64(params.graduationEdgeLamports),
        le64(params.virtualEdgeLamports),
      ]),
    });
    await send(
      connection,
      new Transaction().add(ix),
      [authority],
      "InitMarketConfig"
    );
  } else {
    console.log("MarketConfig already initialised:", configPda.toBase58());
  }

  const account = await connection.getAccountInfo(configPda);
  if (!account) throw new Error("MarketConfig PDA missing after initialisation");
  const disc = account.data.subarray(0, 8).toString("ascii");
  if (account.data.length !== AMM_CONFIG_LEN || disc !== AMM_CONFIG_DISC) {
    throw new Error(
      `unexpected MarketConfig: len=${account.data.length} disc=${disc}`
    );
  }
  const data = account.data;
  const config = {
    authority: new PublicKey(data.subarray(8, 40)),
    launchFeeLamports: data.readBigUInt64LE(40),
    tradeFeeBps: data.readUInt16LE(48),
    burnShareBps: data.readUInt16LE(50),
    graduationEdgeLamports: data.readBigUInt64LE(52),
    virtualEdgeLamports: data.readBigUInt64LE(60),
    totalMarkets: data.readBigUInt64LE(68),
    totalVolumeEdge: data.readBigUInt64LE(76),
    totalFeesCollected: data.readBigUInt64LE(84),
    totalFeesBurned: data.readBigUInt64LE(92),
    totalTrades: data.readBigUInt64LE(132),
    paused: data.readUInt8(140),
    configBump: data.readUInt8(141),
    burnBump: data.readUInt8(142),
    treasuryBump: data.readUInt8(143),
  };
  if (config.authority.toBase58() !== authority.publicKey.toBase58()) {
    throw new Error(
      `on-chain amm authority ${config.authority.toBase58()} != keypair ${authority.publicKey.toBase58()}`
    );
  }
  if (
    config.configBump !== configBump ||
    config.burnBump !== burnBump ||
    config.treasuryBump !== treasuryBump
  ) {
    throw new Error("MarketConfig bumps do not match canonical PDAs");
  }
  return {
    configPda,
    configBump,
    burnSinkPda,
    burnBump,
    treasuryPda,
    treasuryBump,
    config,
  };
}

async function main() {
  fs.mkdirSync(KEYS_DIR, { recursive: true });

  const authority = loadOrCreateKeypair(
    process.env.AUTHORITY_KEYPAIR || path.join(KEYS_DIR, "authority.json"),
    "authority"
  );
  const cosigner = loadOrCreateKeypair(
    process.env.COSIGNER_KEYPAIR || path.join(KEYS_DIR, "cosigner.json"),
    "cosigner"
  );
  if (authority.publicKey.equals(cosigner.publicKey)) {
    throw new Error("authority and cosigner must be distinct keypairs (2-of-2)");
  }
  const bridgeProgramKp = loadOrCreateKeypair(
    process.env.BRIDGE_PROGRAM_KEYPAIR || path.join(KEYS_DIR, "bridge-program.json"),
    "bridge program"
  );
  const ammProgramKp = loadOrCreateKeypair(
    process.env.AMM_PROGRAM_KEYPAIR || path.join(KEYS_DIR, "amm-program.json"),
    "amm program"
  );

  let priorDeploy = {};
  if (fs.existsSync(DEPLOY_JSON)) {
    try {
      priorDeploy = JSON.parse(fs.readFileSync(DEPLOY_JSON, "utf8"));
    } catch {
      priorDeploy = {};
    }
  }

  let mainnetMint;
  const mainnetMintFile = process.env.MAINNET_MINT_KEYPAIR || path.join(KEYS_DIR, "mainnet-mint.json");
  if (process.env.MAINNET_MINT) {
    mainnetMint = new PublicKey(process.env.MAINNET_MINT);
  } else if (priorDeploy.mainnetMint) {
    mainnetMint = new PublicKey(priorDeploy.mainnetMint);
  } else if (fs.existsSync(mainnetMintFile)) {
    mainnetMint = keypairFromFile(mainnetMintFile).publicKey;
  } else {
    mainnetMint = SystemProgram.programId; // placeholder until MAINNET_MINT is provided
    console.warn(
      "WARNING: MAINNET_MINT not set and no prior deploy/mainnet-mint.json; storing default pubkey."
    );
  }

  const maxRelease = u64Env("MAX_RELEASE_LAMPORTS", DEFAULT_MAX_RELEASE_LAMPORTS);
  const maxReturn = u64Env("MAX_RETURN_LAMPORTS", DEFAULT_MAX_RETURN_LAMPORTS);
  const launchFee = u64Env("LAUNCH_FEE_LAMPORTS", DEFAULT_LAUNCH_FEE_LAMPORTS);
  const tradeFeeBps = u16Env("TRADE_FEE_BPS", DEFAULT_TRADE_FEE_BPS);
  const burnShareBps = u16Env("BURN_SHARE_BPS", DEFAULT_BURN_SHARE_BPS);
  const graduationEdge = u64Env(
    "GRADUATION_EDGE_LAMPORTS",
    DEFAULT_GRADUATION_EDGE_LAMPORTS
  );
  const virtualEdge = u64Env("VIRTUAL_EDGE_LAMPORTS", DEFAULT_VIRTUAL_EDGE_LAMPORTS);

  const connection = new Connection(RPC_URL, "confirmed");
  console.log("RPC:", RPC_URL);
  console.log("authority:", authority.publicKey.toBase58());
  console.log("cosigner:", cosigner.publicKey.toBase58());
  const authorityBalance = await connection.getBalance(authority.publicKey);
  console.log("authority balance:", authorityBalance, "lamports");

  const bridgeSo = resolveSoPath("edge-bridge");
  const ammSo = resolveSoPath("edge-amm");

  const bridgeDeploy = await deployProgram(
    connection,
    authority,
    bridgeProgramKp,
    bridgeSo
  );
  const ammDeploy = await deployProgram(connection, authority, ammProgramKp, ammSo);

  const bridge = await initBridge(
    connection,
    authority,
    cosigner,
    bridgeProgramKp.publicKey,
    mainnetMint,
    maxRelease,
    maxReturn
  );
  const amm = await initAmm(connection, authority, ammProgramKp.publicKey, {
    launchFeeLamports: launchFee,
    tradeFeeBps,
    burnShareBps,
    graduationEdgeLamports: graduationEdge,
    virtualEdgeLamports: virtualEdge,
  });

  // Prefer live on-chain values when previously initialized.
  const onchainMainnetMint = bridge.config.mainnetMint.toBase58();

  const deploy = {
    ...priorDeploy,
    network: "edgenet-l1",
    rpcUrl: RPC_URL,
    custodyModel: "2-of-2",
    authority: authority.publicKey.toBase58(),
    cosigner: cosigner.publicKey.toBase58(),
    mainnetMint: onchainMainnetMint,

    bridgeProgramId: bridgeProgramKp.publicKey.toBase58(),
    ammProgramId: ammProgramKp.publicKey.toBase58(),
    bridgeConfigPda: bridge.configPda.toBase58(),
    bridgeVaultPda: bridge.vaultPda.toBase58(),
    bridgeConfigBump: bridge.configBump,
    bridgeVaultBump: bridge.vaultBump,

    ammConfigPda: amm.configPda.toBase58(),
    ammConfigBump: amm.configBump,
    burnSinkPda: amm.burnSinkPda.toBase58(),
    burnSinkBump: amm.burnBump,
    treasuryPda: amm.treasuryPda.toBase58(),
    treasuryBump: amm.treasuryBump,

    maxReleaseLamports: bridge.config.maxReleaseLamports.toString(),
    maxReturnLamports: bridge.config.maxReturnLamports.toString(),
    launchFeeLamports: amm.config.launchFeeLamports.toString(),
    tradeFeeBps: amm.config.tradeFeeBps,
    burnShareBps: amm.config.burnShareBps,
    graduationEdgeLamports: amm.config.graduationEdgeLamports.toString(),
    virtualEdgeLamports: amm.config.virtualEdgeLamports.toString(),

    edgeBridge: {
      programId: bridgeProgramKp.publicKey.toBase58(),
      soPath: bridgeDeploy.soPath,
      elfBytes: bridgeDeploy.elfLength,
      eFlags: bridgeDeploy.eFlags,
      configPda: bridge.configPda.toBase58(),
      vaultPda: bridge.vaultPda.toBase58(),
      configBump: bridge.configBump,
      vaultBump: bridge.vaultBump,
      maxReleaseLamports: bridge.config.maxReleaseLamports.toString(),
      maxReturnLamports: bridge.config.maxReturnLamports.toString(),
      totalReleased: bridge.config.totalReleased.toString(),
      totalReturned: bridge.config.totalReturned.toString(),
      releaseCount: bridge.config.releaseCount.toString(),
      paused: bridge.config.paused,
    },
    edgeAmm: {
      programId: ammProgramKp.publicKey.toBase58(),
      soPath: ammDeploy.soPath,
      elfBytes: ammDeploy.elfLength,
      eFlags: ammDeploy.eFlags,
      configPda: amm.configPda.toBase58(),
      burnSinkPda: amm.burnSinkPda.toBase58(),
      treasuryPda: amm.treasuryPda.toBase58(),
      configBump: amm.configBump,
      burnBump: amm.burnBump,
      treasuryBump: amm.treasuryBump,
      launchFeeLamports: amm.config.launchFeeLamports.toString(),
      tradeFeeBps: amm.config.tradeFeeBps,
      burnShareBps: amm.config.burnShareBps,
      graduationEdgeLamports: amm.config.graduationEdgeLamports.toString(),
      virtualEdgeLamports: amm.config.virtualEdgeLamports.toString(),
      totalMarkets: amm.config.totalMarkets.toString(),
      totalVolumeEdge: amm.config.totalVolumeEdge.toString(),
      totalFeesCollected: amm.config.totalFeesCollected.toString(),
      totalFeesBurned: amm.config.totalFeesBurned.toString(),
      totalTrades: amm.config.totalTrades.toString(),
      paused: amm.config.paused,
    },
    generatedAt: new Date().toISOString(),
  };
  // Remove any superseded nested "programs" alias if prior deploy had one.
  if (deploy.programs && typeof deploy.programs === "object") delete deploy.programs;

  fs.writeFileSync(DEPLOY_JSON, JSON.stringify(deploy, null, 2) + "\n");
  console.log("deploy.json written:", DEPLOY_JSON);
  console.log(JSON.stringify(deploy, null, 2));
}

main().catch((e) => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});

