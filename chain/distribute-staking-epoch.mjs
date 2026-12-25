#!/usr/bin/env node
/**
 * Edgenet L1 ML-DSA-44 V2 Epoch Staking Distributor CLI.
 *
 * Modes:
 *   node chain/distribute-staking-epoch.mjs --dry-run
 *     Reads live RPC validators + known stakes + pool balance, prints payout plan.
 *   node chain/distribute-staking-epoch.mjs --split-inflow <edgeAmount> [--dry-run|--execute]
 *     Computes and optionally sends the exact 70/27/3 ecosystem fee-loop split.
 *   node chain/distribute-staking-epoch.mjs --execute [--force-epoch] [--epoch <n>]
 *     Signs and broadcasts real ML-DSA-44 V2 SystemProgram transfers, keeping a
 *     0.05 PQSOL gas reserve in the pool, batching up to 10 transfers per V2 tx,
 *     confirms each tx, and records the epoch in SQLite epoch_distributions.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  buildSignedV2Transaction,
  deriveMlDsa44Keypair,
} from "../backend/src/pq.js";
import {
  computeEpochPayoutPlan,
  createStakingService,
  lamportsToEdge,
  resolveEcosystemWallets,
  splitInflowLamports,
  STAKE_ACCOUNT_RENT_LAMPORTS,
} from "../backend/src/staking.js";
import {
  getEpochDistribution,
  insertEpochDistribution,
  openDatabase,
} from "../backend/src/db.js";
import {
  formatDecimal,
  parseDecimalToRaw,
  toPublicKey,
} from "../backend/src/util.js";
import { DB_PATH, EDGENET_RPC_URL, readDeployFile } from "../backend/src/config.js";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireBackend = createRequire(path.join(PROJECT_DIR, "backend", "package.json"));
const { SystemProgram } = requireBackend("@solana/web3.js");
const DEFAULT_KEY_PATH = "/var/lib/pqsol/keys/staking-rewards-pq.json";
const GAS_RESERVE_LAMPORTS = 50_000_000n; // 0.05 PQSOL kept in the pool
const LAMPORTS_PER_SIGNATURE = 5_000n;
const MAX_TRANSFERS_PER_TX = 10;
const MAX_V2_WIRE_BYTES = 8_192;
const CONFIRM_TIMEOUT_MS = 60_000;

function parseArgs(argv) {
  const args = {
    dryRun: false,
    execute: false,
    forceEpoch: false,
    splitInflow: null,
    epoch: null,
    keyPath: process.env.STAKING_REWARDS_KEY_PATH || DEFAULT_KEY_PATH,
    rpcUrl: process.env.EDGENET_RPC_URL || null,
  };
  let explicitDryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") {
      args.dryRun = true;
      explicitDryRun = true;
    } else if (a === "--execute") {
      args.execute = true;
    } else if (a === "--force-epoch") {
      args.forceEpoch = true;
    } else if (a === "--split-inflow") {
      args.splitInflow = argv[++i];
      if (args.splitInflow === undefined) throw new Error("--split-inflow requires <edgeAmount>");
    } else if (a === "--epoch") {
      const raw = argv[++i];
      if (raw === undefined) throw new Error("--epoch requires <n>");
      args.epoch = Number(raw);
      if (!Number.isSafeInteger(args.epoch) || args.epoch < 0) {
        throw new Error("--epoch must be a non-negative integer");
      }
    } else if (a === "--key") {
      args.keyPath = argv[++i];
    } else if (a === "--rpc") {
      args.rpcUrl = argv[++i];
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!explicitDryRun && !args.execute) args.dryRun = true;
  if (args.dryRun && args.execute) throw new Error("choose either --dry-run or --execute");
  return args;
}

function usage() {
  return `Usage:
  node chain/distribute-staking-epoch.mjs --dry-run
  node chain/distribute-staking-epoch.mjs --split-inflow <edgeAmount> [--dry-run|--execute]
  node chain/distribute-staking-epoch.mjs --execute [--force-epoch] [--epoch <n>]

Options:
  --key <path>     staking rewards pool key file (default ${DEFAULT_KEY_PATH})
  --rpc <url>      Edgenet JSON-RPC URL (default ${EDGENET_RPC_URL})
  --force-epoch    overwrite an existing epoch_distributions row
`;
}

function loadPoolKeypair(keyPath) {
  if (!fs.existsSync(keyPath)) {
    throw new Error(`staking rewards key file not found: ${keyPath}`);
  }
  const keyDoc = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  if (!keyDoc.seedHex || !/^[0-9a-fA-F]{64}$/.test(keyDoc.seedHex)) {
    throw new Error(`key file ${keyPath} is missing a 32-byte seedHex`);
  }
  const keypair = deriveMlDsa44Keypair(Buffer.from(keyDoc.seedHex, "hex"));
  if (keyDoc.address && keyDoc.address !== keypair.addressBase58) {
    throw new Error(
      `derived address ${keypair.addressBase58} does not match key file address ${keyDoc.address}`,
    );
  }
  return { keypair, keyDoc };
}

function printPayoutTable(plan) {
  console.log("");
  console.log(
    `Epoch payout plan: pool=${plan.poolLamports} lamports (${formatDecimal(BigInt(plan.poolLamports), 9)} PQSOL) ` +
      `total=${plan.totalPayoutLamports} recipients=${plan.recipientCount} ` +
      `validatorShare=${plan.validatorShareLamports} delegatorShare=${plan.delegatorShareLamports}`,
  );
  if (!plan.payouts.length) {
    console.log("(no payouts above minPayoutLamports)");
    return;
  }
  const rows = plan.payouts.map((p) => ({
    recipient: p.recipient,
    kind: p.kind,
    lamports: p.lamports,
    edge: formatDecimal(BigInt(p.lamports), 9),
  }));
  const widths = {
    recipient: Math.max(9, ...rows.map((r) => r.recipient.length)),
    kind: Math.max(4, ...rows.map((r) => r.kind.length)),
    lamports: Math.max(8, ...rows.map((r) => r.lamports.length)),
    edge: Math.max(4, ...rows.map((r) => r.edge.length)),
  };
  const line = (r) =>
    `${r.recipient.padEnd(widths.recipient)}  ${r.kind.padEnd(widths.kind)}  ` +
    `${r.lamports.padStart(widths.lamports)}  ${r.edge.padStart(widths.edge)}`;
  console.log(line({ recipient: "recipient", kind: "kind", lamports: "lamports", edge: "PQSOL" }));
  console.log("-".repeat(widths.recipient + widths.kind + widths.lamports + widths.edge + 6));
  for (const r of rows) console.log(line(r));
}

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

async function getLatestBlockhash(rpcUrl) {
  const res = await rpcCall(rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }]);
  const value = res?.value ?? res;
  if (!value?.blockhash) throw new Error("RPC did not return a recent blockhash");
  return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight ?? null };
}

async function confirmTx(rpcUrl, txid, lastValidBlockHeight) {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  for (;;) {
    let status = null;
    try {
      const res = await rpcCall(rpcUrl, "getSignatureStatuses", [[txid], { searchTransactionHistory: true }]);
      status = res?.value?.[0] ?? null;
    } catch {
      /* retry */
    }
    if (status) {
      if (status.err) throw new Error(`transaction ${txid} failed: ${JSON.stringify(status.err)}`);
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
        const height = await rpcCall(rpcUrl, "getBlockHeight", [{ commitment: "confirmed" }]);
        if (Number.isSafeInteger(height) && height > lastValidBlockHeight) {
          throw new Error(`transaction ${txid} expired before confirmation`);
        }
      } catch (err) {
        if (String(err?.message || "").includes("expired")) throw err;
      }
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${txid}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function sendTransferBatches({ rpcUrl, keypair, transfers, label }) {
  const results = [];
  const batches = chunk(transfers, MAX_TRANSFERS_PER_TX);
  for (let b = 0; b < batches.length; b += 1) {
    const batch = batches[b];
    const { blockhash, lastValidBlockHeight } = await getLatestBlockhash(rpcUrl);
    const instructions = batch.map((t) =>
      SystemProgram.transfer({
        fromPubkey: keypair.address,
        toPubkey: toPublicKey(t.recipient, "recipient"),
        lamports: BigInt(t.lamports),
      }),
    );
    const built = buildSignedV2Transaction({
      feePayer: keypair.address,
      recentBlockhash: blockhash,
      instructions,
      signers: [keypair],
    });
    if (built.wireBytes.length > MAX_V2_WIRE_BYTES) {
      throw new Error(
        `V2 tx ${b + 1} is ${built.wireBytes.length} bytes (> ${MAX_V2_WIRE_BYTES}); reduce batch size`,
      );
    }
    const signature = await rpcCall(rpcUrl, "sendTransaction", [
      built.base64,
      {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 3,
      },
    ]);
    const txid = String(signature || built.txid).toLowerCase();
    await confirmTx(rpcUrl, txid, lastValidBlockHeight);
    results.push({
      batch: b + 1,
      txid,
      wireBytes: built.wireBytes.length,
      instructionCount: batch.length,
      totalLamports: batch.reduce((sum, t) => sum + BigInt(t.lamports), 0n).toString(),
    });
    console.error(`[${label}] confirmed batch ${b + 1}/${batches.length}: ${txid} (${built.wireBytes.length} B, ${batch.length} ix)`);
  }
  return results;
}

async function runSplitInflow({ args, rpcUrl, wallets, keypair, db }) {
  if (args.splitInflow === null) throw new Error("--split-inflow requires <edgeAmount>");
  const inflowLamports = parseDecimalToRaw(args.splitInflow, 9, "edgeAmount");
  const split = splitInflowLamports(inflowLamports);
  const plan = {
    mode: args.execute ? "execute" : "dry-run",
    inflowLamports: inflowLamports.toString(),
    inflowEdge: lamportsToEdge(inflowLamports),
    splitBps: wallets.splitBps,
    stakingPoolLamports: split.stakingPoolLamports.toString(),
    grantsLamports: split.grantsLamports.toString(),
    foundationLamports: split.foundationLamports.toString(),
    transfers: [
      {
        recipient: wallets.grantsBountiesWallet,
        lamports: split.grantsLamports.toString(),
        shareBps: wallets.wallets.grantsBountiesWallet.shareBps,
        role: "grantsAndBounties",
      },
      {
        recipient: wallets.foundationWallet,
        lamports: split.foundationLamports.toString(),
        shareBps: wallets.wallets.foundationWallet.shareBps,
        role: "foundation",
      },
    ],
    retainedInPoolLamports: split.stakingPoolLamports.toString(),
  };
  if (!args.execute) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const transfers = plan.transfers.filter((t) => BigInt(t.lamports) > 0n);
  if (!transfers.length) {
    console.log(JSON.stringify({ ...plan, txIds: [] }, null, 2));
    return;
  }
  const poolBalance = BigInt(
    (await rpcCall(rpcUrl, "getBalance", [keypair.addressBase58, { commitment: "confirmed" }]))?.value ?? 0,
  );
  const needed = transfers.reduce((sum, t) => sum + BigInt(t.lamports), 0n) + LAMPORTS_PER_SIGNATURE;
  if (poolBalance < needed) {
    throw new Error(
      `pool balance ${poolBalance} lamports cannot cover split transfers ${needed} lamports`,
    );
  }
  const txResults = await sendTransferBatches({
    rpcUrl,
    keypair,
    transfers,
    label: "split-inflow",
  });
  console.log(
    JSON.stringify(
      { ...plan, txIds: txResults.map((r) => r.txid), transactions: txResults },
      null,
      2,
    ),
  );
  void db;
}

async function runEpochDistribution({ args, rpcUrl, wallets, keypair, db, service }) {
  const epochInfo = await service.getEpochInfo();
  if (!epochInfo) throw new Error(`could not read getEpochInfo from ${rpcUrl}`);
  const currentEpoch = args.epoch !== null ? args.epoch : epochInfo.epoch;
  const votes = await service.getVoteAccounts();
  const validators = [
    ...(votes.current ?? []).map((v) => ({ ...v, delinquent: false })),
    ...(votes.delinquent ?? []).map((v) => ({ ...v, delinquent: true })),
  ].map((v) => ({
    votePubkey: v.votePubkey,
    nodePubkey: v.nodePubkey,
    activatedStakeLamports: String(v.activatedStake ?? v.activatedStakeLamports ?? "0"),
    commission: Number(v.commission ?? 0),
    delinquent: Boolean(v.delinquent),
    lastVote: Number(v.lastVote ?? 0),
  }));

  const poolBalance = await service.getBalance(keypair.addressBase58);
  const stakes = await service.getAllActiveStakes();
  const knownStakeCount = stakes.length;
  const gasBuffer = GAS_RESERVE_LAMPORTS;
  const spendable = poolBalance > gasBuffer ? poolBalance - gasBuffer : 0n;
  const plan = computeEpochPayoutPlan({
    poolLamports: spendable,
    validators,
    stakes,
    currentEpoch,
    minPayoutLamports: 10_000n,
  });

  const existing = getEpochDistribution(currentEpoch, db);
  const output = {
    mode: args.execute ? "execute" : "dry-run",
    epoch: currentEpoch,
    currentEpoch: epochInfo.epoch,
    poolAddress: keypair.addressBase58,
    poolBalanceLamports: poolBalance.toString(),
    poolBalanceEdge: lamportsToEdge(poolBalance),
    gasReserveLamports: gasBuffer.toString(),
    spendableLamports: spendable.toString(),
    stakeRentLamports: STAKE_ACCOUNT_RENT_LAMPORTS.toString(),
    knownStakeCount,
    existingDistribution: existing
      ? {
          epoch: existing.epoch,
          totalDistributedLamports: existing.totalDistributedLamports,
          recipientCount: existing.recipientCount,
          txIds: existing.txIds,
          distributedAt: existing.distributedAt,
        }
      : null,
    plan,
  };

  if (!args.execute) {
    console.log(JSON.stringify(output, null, 2));
    printPayoutTable(plan);
    return;
  }

  if (existing && !args.forceEpoch) {
    throw new Error(
      `epoch ${currentEpoch} was already distributed at ${existing.distributedAt}; pass --force-epoch to overwrite`,
    );
  }
  if (!plan.payouts.length) {
    console.error(`[epoch ${currentEpoch}] no payouts to distribute (spendable=${spendable} lamports)`);
    console.log(JSON.stringify({ ...output, txIds: [] }, null, 2));
    return;
  }

  const transfers = plan.payouts.map((p) => ({ recipient: p.recipient, lamports: p.lamports }));
  const totalTransfers = transfers.reduce((sum, t) => sum + BigInt(t.lamports), 0n);
  const batchCount = Math.ceil(transfers.length / MAX_TRANSFERS_PER_TX);
  const fees = BigInt(batchCount) * LAMPORTS_PER_SIGNATURE;
  if (totalTransfers + fees > poolBalance) {
    throw new Error(
      `pool balance ${poolBalance} cannot cover payouts ${totalTransfers} + fees ${fees}`,
    );
  }

  const txResults = await sendTransferBatches({
    rpcUrl,
    keypair,
    transfers,
    label: `epoch-${currentEpoch}`,
  });
  const record = insertEpochDistribution(
    {
      epoch: currentEpoch,
      totalDistributedLamports: plan.totalPayoutLamports,
      validatorShareLamports: plan.validatorShareLamports,
      delegatorShareLamports: plan.delegatorShareLamports,
      recipientCount: plan.recipientCount,
      txIds: txResults.map((r) => r.txid),
      distributedAt: Date.now(),
    },
    db,
  );
  console.log(
    JSON.stringify(
      { ...output, txIds: txResults.map((r) => r.txid), transactions: txResults, record },
      null,
      2,
    ),
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const deploy = readDeployFile() ?? {};
  const rpcUrl = args.rpcUrl || deploy.rpcUrl || EDGENET_RPC_URL || "http://127.0.0.1:8899";
  const wallets = resolveEcosystemWallets(deploy);
  const db = openDatabase(process.env.DB_PATH || DB_PATH);
  try {
    let keypair = null;
    if (args.execute || args.splitInflow === null) {
      ({ keypair } = loadPoolKeypair(args.keyPath));
    } else {
      // dry-run split inflow only needs the address, not the secret.
      let address = wallets.stakingRewardsPool;
      if (!address && fs.existsSync(args.keyPath)) {
        try {
          address = JSON.parse(fs.readFileSync(args.keyPath, "utf8")).address;
        } catch {
          address = null;
        }
      }
      keypair = { addressBase58: address };
    }
    const service = createStakingService({ rpcUrl, db, deployInfo: deploy });
    if (args.splitInflow !== null) {
      await runSplitInflow({ args, rpcUrl, wallets, keypair, db });
    } else {
      if (args.execute) {
        ({ keypair } = loadPoolKeypair(args.keyPath));
      }
      await runEpochDistribution({ args, rpcUrl, wallets, keypair, db, service });
    }
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err) => {
    console.error(`distribute-staking-epoch: ${err?.message || err}`);
    process.exit(1);
  });
}
