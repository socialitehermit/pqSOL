#!/usr/bin/env node
/**
 * Edgenet L1 ML-DSA-44 V2 Epoch Staking Distributor CLI.
 *
 * Modes:
 *   node chain/distribute-staking-epoch.mjs --dry-run
 *     Reads live RPC validators + known stakes + pool balance, prints payout plan.
 *   node chain/distribute-staking-epoch.mjs --sweep-treasury [--dry-run|--execute]
 *     Checks edge-amm Treasury PDA balance; if > 1 PQSOL above rent, withdraws excess
 *     via edge-amm::WithdrawTreasury (tag 4, signed by authority-pq.json as a native
 *     SIMD-0759 V2 ML-DSA-44 tx, or legacy Ed25519 if explicitly passed), splits
 *     70/27/3 into stakingRewardsPool / grantsBountiesWallet / foundationWallet,
 *     then runs the epoch staking payout from stakingRewardsPool.
 *   node chain/distribute-staking-epoch.mjs --split-inflow <edgeAmount> [--dry-run|--execute]
 *     Computes and optionally sends the exact 70/27/3 ecosystem fee-loop split.
 *   node chain/distribute-staking-epoch.mjs --execute [--force-epoch] [--epoch <n>]
 *     Signs and broadcasts real ML-DSA-44 V2 SystemProgram transfers, keeping a
 *     0.05 PQSOL gas reserve in the pool, batching up to 10 transfers per V2 tx,
 *     persisting each confirmed batch into SQLite epoch_payout_batches for 100%
 *     idempotent partial-timeout recovery, and recording the epoch in epoch_distributions.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  buildSignedV2Transaction,
  deriveMlDsa44Keypair,
  loadMlDsa44KeypairFile,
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
  insertEpochPayoutBatch,
  listEpochPayoutBatches,
  openDatabase,
} from "../backend/src/db.js";
import {
  buildWithdrawTreasuryInstruction,
  deriveMarketConfigPda,
  deriveTreasuryPda,
} from "../backend/src/programs.js";
import {
  formatDecimal,
  parseDecimalToRaw,
  toPublicKey,
} from "../backend/src/util.js";
import {
  AUTHORITY_PQ_KEY_PATH,
  DB_PATH,
  EDGENET_RPC_URL,
  readDeployFile,
  resolveAmmProgramId,
} from "../backend/src/config.js";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireBackend = createRequire(path.join(PROJECT_DIR, "backend", "package.json"));
const { Keypair, SystemProgram, Transaction } = requireBackend("@solana/web3.js");
const DEFAULT_KEY_PATH = "/var/lib/edgenet-l1/keys/staking-rewards-pq.json";
const DEFAULT_AUTHORITY_KEY_PATH = "/var/lib/edgenet-l1/keys/authority-pq.json";
const DEFAULT_TREASURY_PDA = "F5rGNALvz9aSLXTts11Sw7sbhLMBb6sHP12Vqupjg8yh";
export const TREASURY_SWEEP_RESERVE_LAMPORTS = 1_000_000_000n; // 1 PQSOL kept above rent
const WALLET_RENT_FLOOR_LAMPORTS = 890_880n;
const LAMPORTS_PER_SIGNATURE = 100_000_000n; // 0.1 PQSOL flat L1 fee per signature
const GAS_RESERVE_LAMPORTS = 200_890_880n; // >= 2 tx signatures + wallet rent floor
export const MAX_TRANSFERS_PER_TX = 10;
const MAX_V2_WIRE_BYTES = 8_192;
const CONFIRM_TIMEOUT_MS = 60_000;

export function parseArgs(argv) {
  const args = {
    dryRun: false,
    execute: false,
    forceEpoch: false,
    sweepTreasury: false,
    splitInflow: null,
    epoch: null,
    keyPath: process.env.STAKING_REWARDS_KEY_PATH || DEFAULT_KEY_PATH,
    authorityKeyPath:
      process.env.AUTHORITY_PQ_KEY_PATH ||
      AUTHORITY_PQ_KEY_PATH ||
      DEFAULT_AUTHORITY_KEY_PATH,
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
    } else if (a === "--sweep-treasury") {
      args.sweepTreasury = true;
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
    } else if (a === "--authority-key") {
      args.authorityKeyPath = argv[++i];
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
  if (args.sweepTreasury && args.splitInflow !== null) {
    throw new Error("--sweep-treasury cannot be combined with --split-inflow");
  }
  return args;
}

function usage() {
  return `Usage:
  node chain/distribute-staking-epoch.mjs --dry-run
  node chain/distribute-staking-epoch.mjs --sweep-treasury [--dry-run|--execute] [--epoch <n>]
  node chain/distribute-staking-epoch.mjs --split-inflow <edgeAmount> [--dry-run|--execute]
  node chain/distribute-staking-epoch.mjs --execute [--force-epoch] [--epoch <n>]

Options:
  --key <path>            staking rewards pool key file (default ${DEFAULT_KEY_PATH})
  --authority-key <path>  edge-amm authority keypair file (default ${DEFAULT_AUTHORITY_KEY_PATH})
  --rpc <url>             Edgenet JSON-RPC URL (default ${EDGENET_RPC_URL})
  --sweep-treasury        withdraw edge-amm Treasury excess (> 1 PQSOL), split 70/27/3, then pay epoch
  --force-epoch           overwrite an existing epoch_distributions row (still skips already-paid batches)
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

export function loadAuthorityKeypair(keyPath) {
  if (!fs.existsSync(keyPath)) {
    throw new Error(`authority key file not found: ${keyPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    (raw.scheme === "ml-dsa-44" || typeof raw.seedHex === "string")
  ) {
    const keypair = loadMlDsa44KeypairFile(keyPath);
    return {
      scheme: "ml-dsa-44",
      keypair,
      pubkey: keypair.address,
    };
  }
  const secretBytes = Array.isArray(raw) ? raw : raw?.secretKey;
  if (Array.isArray(secretBytes) && secretBytes.length === 64) {
    const keypair = Keypair.fromSecretKey(Uint8Array.from(secretBytes));
    return {
      scheme: "ed25519",
      keypair,
      pubkey: keypair.publicKey,
    };
  }
  throw new Error(
    `authority key file ${keyPath} must be an ML-DSA-44 JSON keypair ({ scheme: "ml-dsa-44", seedHex }) or a 64-byte Ed25519 keypair`,
  );
}

export async function sendV2Transaction(rpcUrl, built, lastValidBlockHeight) {
  if (built.wireBytes.length > MAX_V2_WIRE_BYTES) {
    throw new Error(
      `V2 tx is ${built.wireBytes.length} bytes (> ${MAX_V2_WIRE_BYTES})`,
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
  return { txid, wireBytes: built.wireBytes.length };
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

/**
 * Sends SystemProgram transfer batches as ML-DSA-44 V2 transactions.
 * When `epoch` and `db` are provided, each confirmed batch is persisted
 * immediately to `epoch_payout_batches` and any already-recorded `batch_index`
 * is skipped on re-run so partial-timeout recovery has zero double-pay risk.
 */
export async function sendTransferBatches({
  rpcUrl,
  keypair,
  transfers,
  label,
  epoch = null,
  db = null,
  maxTransfersPerTx = MAX_TRANSFERS_PER_TX,
  sendBatchImpl = null,
  now = () => Date.now(),
}) {
  const results = [];
  const batches = chunk(transfers, maxTransfersPerTx);
  const existingBatchMap =
    epoch !== null && db
      ? new Map(
          listEpochPayoutBatches(epoch, db).map((row) => [row.batchIndex, row]),
        )
      : new Map();

  for (let b = 0; b < batches.length; b += 1) {
    const batch = batches[b];
    if (existingBatchMap.has(b)) {
      const prev = existingBatchMap.get(b);
      results.push({
        batch: b + 1,
        batchIndex: b,
        txid: prev.txId,
        skipped: true,
        wireBytes: null,
        instructionCount: prev.recipients.length || batch.length,
        totalLamports: prev.totalLamports,
      });
      console.error(
        `[${label}] skipping already-recorded batch ${b + 1}/${batches.length} (batch_index=${b}): ${prev.txId}`,
      );
      continue;
    }

    const totalLamports = batch.reduce((sum, t) => sum + BigInt(t.lamports), 0n);
    let txid;
    let wireBytes = null;

    if (typeof sendBatchImpl === "function") {
      const custom = await sendBatchImpl({
        batch,
        batchIndex: b,
        totalBatches: batches.length,
        totalLamports,
      });
      txid = String(typeof custom === "string" ? custom : custom.txid).toLowerCase();
      wireBytes = typeof custom === "object" && custom ? (custom.wireBytes ?? null) : null;
    } else {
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
      ({ txid, wireBytes } = await sendV2Transaction(
        rpcUrl,
        built,
        lastValidBlockHeight,
      ));
    }

    if (epoch !== null && db) {
      insertEpochPayoutBatch(
        {
          epoch,
          batchIndex: b,
          recipients: batch.map((t) => ({
            recipient: t.recipient,
            lamports: String(t.lamports),
          })),
          totalLamports: totalLamports.toString(),
          txId: txid,
          sentAt: now(),
        },
        db,
      );
    }

    results.push({
      batch: b + 1,
      batchIndex: b,
      txid,
      skipped: false,
      wireBytes,
      instructionCount: batch.length,
      totalLamports: totalLamports.toString(),
    });
    console.error(
      `[${label}] confirmed batch ${b + 1}/${batches.length} (batch_index=${b}): ${txid}` +
        (wireBytes !== null ? ` (${wireBytes} B, ${batch.length} ix)` : ` (${batch.length} ix)`),
    );
  }
  return results;
}

/**
 * Checks the edge-amm Treasury PDA live balance. When balance exceeds
 * TREASURY_SWEEP_RESERVE_LAMPORTS (1 PQSOL above rent), withdraws the excess
 * via edge-amm::WithdrawTreasury (tag 4, signed by authority.json) in a single
 * atomic 70/27/3 split to stakingRewardsPool, grantsBountiesWallet, and
 * foundationWallet.
 */
export async function sweepTreasury({
  args,
  rpcUrl,
  deploy = {},
  wallets,
  service,
  authorityKeyPath = args.authorityKeyPath || DEFAULT_AUTHORITY_KEY_PATH,
}) {
  const ammProgramId =
    deploy?.ammProgramId ||
    deploy?.edgeAmm?.programId ||
    resolveAmmProgramId() ||
    "";
  const treasuryPda =
    deploy?.treasuryPda ||
    deploy?.edgeAmm?.treasuryPda ||
    (ammProgramId ? deriveTreasuryPda(ammProgramId).toBase58() : DEFAULT_TREASURY_PDA);
  const configPda =
    deploy?.ammConfigPda ||
    deploy?.edgeAmm?.configPda ||
    (ammProgramId ? deriveMarketConfigPda(ammProgramId).toBase58() : "");

  const treasuryBalance = await service.getBalance(treasuryPda);
  const excessLamports =
    treasuryBalance > TREASURY_SWEEP_RESERVE_LAMPORTS
      ? treasuryBalance - TREASURY_SWEEP_RESERVE_LAMPORTS
      : 0n;
  const split = splitInflowLamports(excessLamports);

  const transfers = [
    {
      role: "stakingRewardsPool",
      recipient: wallets.stakingRewardsPool,
      lamports: split.stakingPoolLamports.toString(),
      shareBps: wallets.wallets.stakingRewardsPool.shareBps,
    },
    {
      role: "grantsAndBounties",
      recipient: wallets.grantsBountiesWallet,
      lamports: split.grantsLamports.toString(),
      shareBps: wallets.wallets.grantsBountiesWallet.shareBps,
    },
    {
      role: "foundation",
      recipient: wallets.foundationWallet,
      lamports: split.foundationLamports.toString(),
      shareBps: wallets.wallets.foundationWallet.shareBps,
    },
  ];

  const resolvedAuth =
    authorityKeyPath && fs.existsSync(authorityKeyPath)
      ? loadAuthorityKeypair(authorityKeyPath)
      : null;

  const report = {
    mode: args.execute ? "execute" : "dry-run",
    ammProgramId: ammProgramId || null,
    configPda: configPda || null,
    treasuryPda,
    authorityKeyPath: authorityKeyPath || null,
    authority: resolvedAuth ? resolvedAuth.pubkey.toBase58() : null,
    signingScheme: resolvedAuth ? resolvedAuth.scheme : null,
    treasuryBalanceLamports: treasuryBalance.toString(),
    treasuryBalanceEdge: lamportsToEdge(treasuryBalance),
    reserveLamports: TREASURY_SWEEP_RESERVE_LAMPORTS.toString(),
    excessLamports: excessLamports.toString(),
    excessEdge: lamportsToEdge(excessLamports),
    eligible: excessLamports > 0n,
    swept: false,
    txId: null,
    split: {
      stakingPoolLamports: split.stakingPoolLamports.toString(),
      grantsLamports: split.grantsLamports.toString(),
      foundationLamports: split.foundationLamports.toString(),
    },
    transfers,
  };

  if (excessLamports === 0n || !args.execute) {
    return report;
  }

  if (!ammProgramId || !configPda) {
    throw new Error("edge-amm programId / configPda could not be resolved for --sweep-treasury");
  }
  const activeLegs = transfers.filter((t) => BigInt(t.lamports) > 0n);
  for (const leg of activeLegs) {
    if (!leg.recipient) {
      throw new Error(`ecosystem wallet for ${leg.role} is not configured`);
    }
    toPublicKey(leg.recipient, leg.role);
  }

  const authority = resolvedAuth ?? loadAuthorityKeypair(authorityKeyPath);
  const instructions = activeLegs.map((leg) =>
    buildWithdrawTreasuryInstruction({
      programId: ammProgramId,
      authority: authority.pubkey,
      configPda,
      treasuryPda,
      recipient: leg.recipient,
      amountLamports: BigInt(leg.lamports),
    }),
  );

  const { blockhash, lastValidBlockHeight } = await getLatestBlockhash(rpcUrl);
  let txid;
  if (authority.scheme === "ml-dsa-44") {
    const built = buildSignedV2Transaction({
      feePayer: authority.pubkey,
      recentBlockhash: blockhash,
      instructions,
      signers: [authority.keypair],
    });
    const sent = await sendV2Transaction(rpcUrl, built, lastValidBlockHeight);
    txid = sent.txid;
    report.wireBytes = sent.wireBytes;
  } else {
    const tx = new Transaction();
    tx.feePayer = authority.pubkey;
    tx.recentBlockhash = blockhash;
    for (const ix of instructions) tx.add(ix);
    tx.sign(authority.keypair);

    const serialized = tx.serialize().toString("base64");
    const signature = await rpcCall(rpcUrl, "sendTransaction", [
      serialized,
      {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 3,
      },
    ]);
    txid = String(signature);
    await confirmTx(rpcUrl, txid, lastValidBlockHeight);
  }

  report.authority = authority.pubkey.toBase58();
  report.signingScheme = authority.scheme;
  report.swept = true;
  report.txId = txid;
  console.error(
    `[sweep-treasury] confirmed ${authority.scheme} withdrawal of ${excessLamports} lamports ` +
      `(${formatDecimal(excessLamports, 9)} PQSOL) split 70/27/3: ${txid}`,
  );
  return report;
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
  const needed =
    transfers.reduce((sum, t) => sum + BigInt(t.lamports), 0n) +
    LAMPORTS_PER_SIGNATURE +
    WALLET_RENT_FLOOR_LAMPORTS;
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

async function runEpochDistribution({
  args,
  rpcUrl,
  wallets,
  keypair,
  db,
  service,
  treasurySweep = null,
}) {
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
  const estBatches = Math.max(2, Math.ceil((knownStakeCount + validators.length + 1) / MAX_TRANSFERS_PER_TX));
  const gasBuffer = BigInt(estBatches) * LAMPORTS_PER_SIGNATURE + WALLET_RENT_FLOOR_LAMPORTS;

  const existingBatches = listEpochPayoutBatches(currentEpoch, db);
  const existingBatchMap = new Map(existingBatches.map((row) => [row.batchIndex, row]));
  const alreadyPaidLamports = existingBatches.reduce(
    (sum, row) => sum + BigInt(row.totalLamports),
    0n,
  );
  const projectedSweepInflow =
    !args.execute && treasurySweep && BigInt(treasurySweep.split?.stakingPoolLamports ?? 0) > 0n
      ? BigInt(treasurySweep.split.stakingPoolLamports)
      : 0n;
  const effectivePoolBalance = poolBalance + alreadyPaidLamports + projectedSweepInflow;
  const spendable = effectivePoolBalance > gasBuffer ? effectivePoolBalance - gasBuffer : 0n;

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
    ...(projectedSweepInflow > 0n
      ? {
          projectedPoolBalanceLamports: (poolBalance + projectedSweepInflow).toString(),
          projectedPoolBalanceEdge: lamportsToEdge(poolBalance + projectedSweepInflow),
        }
      : {}),
    gasReserveLamports: gasBuffer.toString(),
    spendableLamports: spendable.toString(),
    stakeRentLamports: STAKE_ACCOUNT_RENT_LAMPORTS.toString(),
    knownStakeCount,
    recordedBatches: existingBatches.map((b) => ({
      batchIndex: b.batchIndex,
      txId: b.txId,
      totalLamports: b.totalLamports,
      recipientCount: b.recipients.length,
      sentAt: b.sentAt,
    })),
    existingDistribution: existing
      ? {
          epoch: existing.epoch,
          totalDistributedLamports: existing.totalDistributedLamports,
          recipientCount: existing.recipientCount,
          txIds: existing.txIds,
          distributedAt: existing.distributedAt,
        }
      : null,
    ...(treasurySweep ? { treasurySweep } : {}),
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
  const batches = chunk(transfers, MAX_TRANSFERS_PER_TX);
  const unsentBatches = batches.filter((_, idx) => !existingBatchMap.has(idx));
  const remainingTransfers = unsentBatches
    .flat()
    .reduce((sum, t) => sum + BigInt(t.lamports), 0n);
  const fees = BigInt(unsentBatches.length) * LAMPORTS_PER_SIGNATURE;
  if (remainingTransfers + fees + WALLET_RENT_FLOOR_LAMPORTS > poolBalance) {
    throw new Error(
      `pool balance ${poolBalance} cannot cover remaining payouts ${remainingTransfers} + fees ${fees} + rent ${WALLET_RENT_FLOOR_LAMPORTS}`,
    );
  }

  const txResults = await sendTransferBatches({
    rpcUrl,
    keypair,
    transfers,
    label: `epoch-${currentEpoch}`,
    epoch: currentEpoch,
    db,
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
    if (args.execute) {
      ({ keypair } = loadPoolKeypair(args.keyPath));
    } else if (args.splitInflow === null && fs.existsSync(args.keyPath)) {
      ({ keypair } = loadPoolKeypair(args.keyPath));
    } else {
      // dry-run only needs the address, not the secret.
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
      let treasurySweep = null;
      if (args.sweepTreasury) {
        treasurySweep = await sweepTreasury({
          args,
          rpcUrl,
          deploy,
          wallets,
          service,
          authorityKeyPath: args.authorityKeyPath,
        });
      }
      await runEpochDistribution({
        args,
        rpcUrl,
        wallets,
        keypair,
        db,
        service,
        treasurySweep,
      });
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
