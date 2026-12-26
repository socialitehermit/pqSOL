#!/usr/bin/env node
/**
 * One-command live Solana Mainnet $EDGE bridge activation.
 *
 * Usage:
 *   node chain/activate-mainnet-bridge.mjs \
 *     --mainnet-mint <PUMPFUN_EDGE_MINT> \
 *     --mainnet-rpc <SOLANA_MAINNET_RPC_URL> \
 *     --mainnet-multisig <2_OF_2_SPL_MULTISIG_PUBKEY> \
 *     --mainnet-vault <MULTISIG_EDGE_ATA_PUBKEY> \
 *     [--domain <PUBLIC_DOMAIN>] \
 *     [--max-release-edge 1000000] \
 *     [--max-return-edge 1000000]
 *
 * Actions:
 * 1. Verifies the 2-of-2 Solana Mainnet SPL multisig & vault ATA on Mainnet RPC.
 * 2. Sends 2-of-2 ML-DSA-44 SIMD-0759 V2 signed edge-bridge::UpdateConfig on PQSOL L1
 *    pinning mainnet_mint, max_release_lamports, max_return_lamports, paused=0.
 * 3. Updates /opt/pqsol/deploy.json and /etc/edgenet/edgenet-{web,cosigner}.env
 *    with SIMULATE_MAINNET=false and the pinned Mainnet identifiers.
 */
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire("/opt/pqsol/backend/package.json");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { getAccount, getMint, getMultisig } = require("@solana/spl-token");
import { buildUpdateConfigInstruction, decodeBridgeConfig, deriveBridgeConfigPda } from "../backend/src/programs.js";
import { buildSignedV2Transaction, loadMlDsa44KeypairFile } from "../backend/src/pq.js";

const DEFAULT_AUTHORITY_PQ_KEY_PATH = "/var/lib/edgenet-l1/keys/authority-pq.json";
const DEFAULT_COSIGNER_PQ_KEY_PATH = "/var/lib/edgenet-l1/keys/cosigner-pq.json";
const DEFAULT_MAINNET_COSIGNER_KEY_PATH = "/var/lib/edgenet-l1/keys/cosigner.json";
const CONFIRM_TIMEOUT_MS = 60_000;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (!k.startsWith("--")) continue;
    const key = k.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = val;
      i += 1;
    }
  }
  return out;
}

const loadEd25519Kp = (p) => {
  const raw = JSON.parse(fs.readFileSync(p, "utf8"));
  const bytes = Array.isArray(raw) ? raw : raw?.secretKey;
  if (!Array.isArray(bytes) || bytes.length !== 64) {
    throw new Error(`Ed25519 keypair at ${p} must hold 64 secret key bytes`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
};

async function rpcCall(rpcUrl, method, params = [], timeoutMs = 15_000) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = await res.json();
  if (body?.error) throw new Error(body.error.message || "RPC error");
  return body?.result ?? null;
}

async function confirmV2Tx(rpcUrl, txid, lastValidBlockHeight) {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  for (;;) {
    let status = null;
    try {
      const res = await rpcCall(rpcUrl, "getSignatureStatuses", [
        [txid],
        { searchTransactionHistory: true },
      ]);
      status = res?.value?.[0] ?? null;
    } catch {
      /* retry until deadline */
    }
    if (status) {
      if (status.err) {
        throw new Error(`V2 transaction ${txid} failed: ${JSON.stringify(status.err)}`);
      }
      if (
        status.confirmationStatus === "confirmed" ||
        status.confirmationStatus === "finalized" ||
        status.confirmations === null ||
        status.confirmations === undefined
      ) {
        return status;
      }
    }
    if (Number.isSafeInteger(lastValidBlockHeight)) {
      try {
        const height = await rpcCall(rpcUrl, "getBlockHeight", [
          { commitment: "confirmed" },
        ]);
        if (Number.isSafeInteger(height) && height > lastValidBlockHeight) {
          throw new Error(`V2 transaction ${txid} expired before confirmation`);
        }
      } catch (err) {
        if (String(err?.message || "").includes("expired")) throw err;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for V2 transaction ${txid}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function upsertEnv(filePath, updates) {
  let lines = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, "utf8").split(/\r?\n/)
    : [];
  const keys = new Set(Object.keys(updates));
  lines = lines.filter((line) => {
    const eq = line.indexOf("=");
    if (eq < 0) return Boolean(line.trim());
    return !keys.has(line.slice(0, eq).trim());
  });
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined && v !== null && v !== "") lines.push(`${k}=${v}`);
  }
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, { mode: 0o600 });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  for (const req of ["mainnet-mint", "mainnet-rpc", "mainnet-multisig", "mainnet-vault"]) {
    if (!args[req]) {
      console.error(`Missing required --${req}`);
      process.exit(2);
    }
  }

  const mainnetMint = new PublicKey(args["mainnet-mint"]);
  const mainnetMultisig = new PublicKey(args["mainnet-multisig"]);
  const mainnetVault = new PublicKey(args["mainnet-vault"]);
  const mainnetRpc = String(args["mainnet-rpc"]).trim();
  const edgenetRpc = process.env.EDGENET_RPC_URL || "http://127.0.0.1:8899";
  const maxReleaseLamports = BigInt(args["max-release-edge"] || "1000000") * 1_000_000_000n;
  const maxReturnLamports = BigInt(args["max-return-edge"] || "1000000") * 1_000_000_000n;
  const domain = args.domain ? String(args.domain).replace(/^https?:\/\//, "").replace(/\/+$/, "") : "";

  const deployPath = "/opt/pqsol/deploy.json";
  const deploy = JSON.parse(fs.readFileSync(deployPath, "utf8"));
  const bridgeProgramId = new PublicKey(deploy.bridgeProgramId);
  const authorityPqPath =
    args["authority-pq-key"] ||
    process.env.AUTHORITY_PQ_KEY_PATH ||
    DEFAULT_AUTHORITY_PQ_KEY_PATH;
  const cosignerPqPath =
    args["cosigner-pq-key"] ||
    process.env.COSIGNER_PQ_KEY_PATH ||
    DEFAULT_COSIGNER_PQ_KEY_PATH;
  const mainnetCosignerPath =
    args["cosigner-mainnet-key"] ||
    process.env.COSIGNER_KEY_PATH ||
    DEFAULT_MAINNET_COSIGNER_KEY_PATH;
  const authorityPq = loadMlDsa44KeypairFile(authorityPqPath);
  const cosignerPq = loadMlDsa44KeypairFile(cosignerPqPath);
  const mainnetCosigner = loadEd25519Kp(mainnetCosignerPath);

  console.log("1. Verifying Solana Mainnet mint, 2-of-2 multisig, and vault ATA...");
  const mainnetConn = new Connection(mainnetRpc, "confirmed");
  const mintInfo = await getMint(mainnetConn, mainnetMint);
  if (mintInfo.decimals !== 6) {
    throw new Error(`Expected 6 decimals on mainnet $EDGE mint, got ${mintInfo.decimals}`);
  }
  const multisigInfo = await getMultisig(mainnetConn, mainnetMultisig);
  if (!multisigInfo.isInitialized || multisigInfo.m !== 2 || multisigInfo.n !== 2) {
    throw new Error(`Mainnet multisig must be initialized 2-of-2 (got ${multisigInfo.m}-of-${multisigInfo.n})`);
  }
  const signers = [multisigInfo.signer1, multisigInfo.signer2].map((s) => s.toBase58());
  if (!signers.includes(mainnetCosigner.publicKey.toBase58())) {
    throw new Error(`Mainnet multisig signers ${signers.join(", ")} do not include cosigner ${mainnetCosigner.publicKey.toBase58()}`);
  }
  const vaultInfo = await getAccount(mainnetConn, mainnetVault);
  if (!vaultInfo.mint.equals(mainnetMint) || !vaultInfo.owner.equals(mainnetMultisig)) {
    throw new Error("Mainnet vault ATA mint/owner mismatch with mainnetMint & mainnetMultisig");
  }
  console.log("   OK: Mainnet mint (6 dec), 2-of-2 multisig, and vault ATA verified.");

  console.log("2. Updating on-chain edge-bridge::BridgeConfig on PQSOL L1 (2-of-2 ML-DSA-44 V2)...");
  const edgenetConn = new Connection(edgenetRpc, "confirmed");
  const ix = buildUpdateConfigInstruction({
    programId: bridgeProgramId,
    authority: authorityPq.address,
    cosigner: cosignerPq.address,
    paused: 0,
    maxReleaseLamports,
    maxReturnLamports,
    mainnetMint,
  });
  const latestRes = await rpcCall(edgenetRpc, "getLatestBlockhash", [
    { commitment: "confirmed" },
  ]);
  const latest = latestRes?.value ?? latestRes;
  if (!latest?.blockhash) {
    throw new Error("PQSOL RPC did not return a recent blockhash");
  }
  const built = buildSignedV2Transaction({
    feePayer: authorityPq.address,
    recentBlockhash: latest.blockhash,
    instructions: [ix],
    signers: [authorityPq, cosignerPq],
  });
  const sig = String(
    (await rpcCall(edgenetRpc, "sendTransaction", [
      built.base64,
      {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 3,
      },
    ])) || built.txid,
  ).toLowerCase();
  await confirmV2Tx(edgenetRpc, sig, latest.lastValidBlockHeight ?? null);
  const cfgAcct = await edgenetConn.getAccountInfo(deriveBridgeConfigPda(bridgeProgramId), "confirmed");
  const cfg = decodeBridgeConfig(Buffer.from(cfgAcct.data));
  if (cfg.mainnetMint !== mainnetMint.toBase58() || cfg.paused !== 0) {
    throw new Error("On-chain BridgeConfig update verification failed");
  }
  console.log(`   OK: UpdateConfig confirmed v2 txid=${sig} (${built.wireBytes.length} B)`);

  console.log("3. Updating deploy.json and /etc/edgenet/edgenet-{web,cosigner}.env...");
  deploy.mainnetMint = mainnetMint.toBase58();
  deploy.mainnetBridgeMultisig = mainnetMultisig.toBase58();
  deploy.mainnetBridgeVault = mainnetVault.toBase58();
  deploy.maxReleaseLamports = maxReleaseLamports.toString();
  deploy.maxReturnLamports = maxReturnLamports.toString();
  fs.writeFileSync(deployPath, `${JSON.stringify(deploy, null, 2)}\n`);

  const commonEnv = {
    SIMULATE_MAINNET: "false",
    MAINNET_RPC_URL: mainnetRpc,
    EDGE_MAINNET_MINT: mainnetMint.toBase58(),
    MAINNET_BRIDGE_MULTISIG: mainnetMultisig.toBase58(),
    MAINNET_BRIDGE_VAULT: mainnetVault.toBase58(),
  };
  upsertEnv("/etc/edgenet/edgenet-cosigner.env", commonEnv);
  upsertEnv("/etc/edgenet/edgenet-web.env", {
    ...commonEnv,
    ...(domain ? { PUBLIC_BASE_URL: `https://${domain}`, PUBLIC_RPC_URL: `https://${domain}/rpc` } : {}),
  });

  console.log("Done! Restart services with: systemctl restart edgenet-cosigner edgenet-web");
}

main().catch((err) => {
  console.error("Activation failed:", err.message || err);
  process.exit(1);
});
