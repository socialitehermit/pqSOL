import { PublicKey } from "@solana/web3.js";
import { EDGENET_RPC_URL, RPC_TIMEOUT_MS, readDeployFile } from "./config.js";
import {
  getDb,
  listEpochDistributions,
  listKnownStakes,
  listKnownStakesByOwner,
  rememberStake,
} from "./db.js";
import { httpError, parseU64, toPublicKey, U64_MAX } from "./util.js";

/*
 * Non-inflationary staking + 70/27/3 ecosystem fee-loop telemetry.
 *
 * Agave 5 has no getProgramAccounts, so stake discovery relies on
 * getVoteAccounts, jsonParsed getAccountInfo, and SQLite known_stakes.
 */

export const ECOSYSTEM_SPLIT_BPS = Object.freeze({
  validatorsAndDelegators: 7000,
  grantsAndBounties: 2700,
  foundation: 300,
});

export const STAKE_PROGRAM_ID = "Stake11111111111111111111111111111111111111";
export const DEFAULT_BOOTSTRAP_STAKE_ACCOUNT =
  "GARkdxhaeFwwFdx6bYM1LLGSkB4ydbrN7YSK9Fwvf9F9";
export const LAMPORTS_PER_EDGE = 1_000_000_000;
export const STAKE_ACCOUNT_RENT_LAMPORTS = 2_282_880n;
const BPS_DENOMINATOR = 10_000n;
const GENESIS_EPOCH = U64_MAX;

export function lamportsToEdge(lamports) {
  return Number(lamports) / LAMPORTS_PER_EDGE;
}

function toBigIntLamports(value, field = "lamports") {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(`${field} must be a non-negative integer`);
    }
    return BigInt(Math.trunc(value));
  }
  return parseU64(value ?? 0, field);
}

function parseEpochValue(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return null;
}

function epochJson(value) {
  if (value === null || value === undefined) return null;
  if (value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  return value.toString();
}

/**
 * Splits an inflow into the exact 70/27/3 ecosystem fee loop.
 * Foundation receives the remainder so zero lamports are lost.
 */
export function splitInflowLamports(totalLamports) {
  const total = toBigIntLamports(totalLamports, "totalLamports");
  const stakingPoolLamports = (total * BigInt(ECOSYSTEM_SPLIT_BPS.validatorsAndDelegators)) / BPS_DENOMINATOR;
  const grantsLamports = (total * BigInt(ECOSYSTEM_SPLIT_BPS.grantsAndBounties)) / BPS_DENOMINATOR;
  const foundationLamports = total - stakingPoolLamports - grantsLamports;
  return { stakingPoolLamports, grantsLamports, foundationLamports };
}

/**
 * Solana stake delegation state machine.
 * Genesis stakes carry activationEpoch === u64::MAX, meaning active from genesis.
 */
export function classifyStakeState({ type, activationEpoch, deactivationEpoch, currentEpoch } = {}) {
  if (type && type !== "delegated") return "inactive";
  const current = parseEpochValue(currentEpoch);
  const activation = parseEpochValue(activationEpoch);
  const deactivation = parseEpochValue(deactivationEpoch);
  if (current === null || activation === null) return "inactive";
  const hasDeactivation = deactivation !== null && deactivation !== GENESIS_EPOCH;
  if (activation === GENESIS_EPOCH || activation <= current) {
    if (!hasDeactivation) return "active";
    if (deactivation <= current) return "inactive";
    return "deactivating";
  }
  // activation > current
  if (hasDeactivation && deactivation <= current) return "inactive";
  return "activating";
}

function normalizeStake(stake) {
  const activationEpoch = parseEpochValue(stake.activationEpoch);
  const deactivationEpoch = parseEpochValue(stake.deactivationEpoch);
  return {
    stakeAccount: stake.stakeAccount,
    staker: stake.staker ?? null,
    withdrawer: stake.withdrawer ?? null,
    voter: stake.voter ?? null,
    lamports: toBigIntLamports(stake.lamports ?? stake.delegatedLamports ?? 0),
    delegatedLamports: toBigIntLamports(stake.delegatedLamports ?? 0),
    activationEpoch,
    deactivationEpoch,
    type: stake.type ?? "delegated",
  };
}

/**
 * Pure BigInt epoch payout planner.
 * - Only active, non-delinquent validators with activatedStake > 0 participate.
 * - Pool is allocated pro-rata by activatedStake.
 * - Each validator's operator cut goes to nodePubkey; the remainder is split
 *   pro-rata across active delegated stakes for that vote account (paid to
 *   withdrawer || staker). Unindexed/self-staked remainder goes to nodePubkey.
 * - Payouts to the same recipient are merged; amounts below minPayoutLamports
 *   are skipped; totalPayoutLamports is guaranteed <= poolLamports.
 */
export function computeEpochPayoutPlan({
  poolLamports,
  validators = [],
  stakes = [],
  currentEpoch,
  validatorOperatorBps = 1000,
  minPayoutLamports = 10_000n,
} = {}) {
  const pool = toBigIntLamports(poolLamports, "poolLamports");
  const operatorBps = BigInt(validatorOperatorBps);
  if (operatorBps < 0n || operatorBps > BPS_DENOMINATOR) {
    throw new RangeError("validatorOperatorBps must be between 0 and 10000");
  }
  const minPayout = toBigIntLamports(minPayoutLamports, "minPayoutLamports");
  const epoch = parseEpochValue(currentEpoch);

  const eligible = [];
  for (const v of validators || []) {
    if (!v || v.delinquent) continue;
    const activated = toBigIntLamports(v.activatedStakeLamports ?? v.activatedStake ?? 0, "activatedStakeLamports");
    if (activated <= 0n) continue;
    const votePubkey = v.votePubkey ?? v.voteAccount ?? null;
    const nodePubkey = v.nodePubkey ?? v.nodeAccount ?? null;
    if (!votePubkey || !nodePubkey) continue;
    eligible.push({ ...v, votePubkey, nodePubkey, activated });
  }

  const totalActivated = eligible.reduce((sum, v) => sum + v.activated, 0n);
  const normalizedStakes = (stakes || []).map(normalizeStake);

  const payouts = new Map();
  let totalPayoutLamports = 0n;
  let validatorShareLamports = 0n;
  let delegatorShareLamports = 0n;
  const validatorPlans = [];

  const addPayout = (recipient, lamports, kind, votePubkey) => {
    if (!recipient || lamports <= 0n) return;
    const existing = payouts.get(recipient);
    if (existing) {
      existing.lamports += lamports;
      if (!existing.kinds.includes(kind)) existing.kinds.push(kind);
      if (votePubkey && !existing.votePubkeys.includes(votePubkey)) {
        existing.votePubkeys.push(votePubkey);
      }
    } else {
      payouts.set(recipient, {
        recipient,
        lamports,
        kinds: [kind],
        votePubkeys: votePubkey ? [votePubkey] : [],
      });
    }
  };

  if (totalActivated > 0n && pool > 0n) {
    for (const v of eligible) {
      const valShare = (pool * v.activated) / totalActivated;
      const operatorCut = (valShare * operatorBps) / BPS_DENOMINATOR;
      const delegatorPool = valShare - operatorCut;

      const delegators = [];
      if (epoch !== null) {
        for (const s of normalizedStakes) {
          if (s.voter !== v.votePubkey) continue;
          if (s.delegatedLamports <= 0n) continue;
          const state = classifyStakeState({
            type: s.type,
            activationEpoch: s.activationEpoch,
            deactivationEpoch: s.deactivationEpoch,
            currentEpoch: epoch,
          });
          if (state !== "active") continue;
          const recipient = s.withdrawer || s.staker;
          if (!recipient) continue;
          delegators.push({ ...s, recipient });
        }
      }
      const delegatorStakeTotal = delegators.reduce((sum, d) => sum + d.delegatedLamports, 0n);
      let distributedDelegators = 0n;

      if (operatorCut > 0n) {
        addPayout(v.nodePubkey, operatorCut, "validator_operator", v.votePubkey);
        validatorShareLamports += operatorCut;
      }

      if (delegatorPool > 0n) {
        if (delegatorStakeTotal > 0n) {
          for (const d of delegators) {
            const share = (delegatorPool * d.delegatedLamports) / delegatorStakeTotal;
            if (share > 0n) {
              addPayout(d.recipient, share, "delegator", v.votePubkey);
              distributedDelegators += share;
              delegatorShareLamports += share;
            }
          }
        }
        const unallocated = delegatorPool - distributedDelegators;
        if (unallocated > 0n) {
          // Unindexed / self-staked / rounding remainder goes to the validator operator.
          addPayout(v.nodePubkey, unallocated, "validator_self_stake", v.votePubkey);
          validatorShareLamports += unallocated;
        }
      }

      validatorPlans.push({
        votePubkey: v.votePubkey,
        nodePubkey: v.nodePubkey,
        activatedStakeLamports: v.activated.toString(),
        validatorShareLamports: valShare.toString(),
        operatorCutLamports: operatorCut.toString(),
        delegatorPoolLamports: delegatorPool.toString(),
        delegatorStakeLamports: delegatorStakeTotal.toString(),
        delegatorCount: delegators.length,
      });
    }
  }

  const finalPayouts = [];
  for (const entry of payouts.values()) {
    if (entry.lamports < minPayout) continue;
    totalPayoutLamports += entry.lamports;
    finalPayouts.push({
      recipient: entry.recipient,
      lamports: entry.lamports.toString(),
      lamportsBigInt: entry.lamports,
      edge: lamportsToEdge(entry.lamports),
      kind: entry.kinds.length === 1 ? entry.kinds[0] : "mixed",
      kinds: entry.kinds,
      votePubkeys: entry.votePubkeys,
    });
  }
  finalPayouts.sort((a, b) => {
    const diff = b.lamportsBigInt - a.lamportsBigInt;
    if (diff !== 0n) return diff > 0n ? 1 : -1;
    return a.recipient.localeCompare(b.recipient);
  });
  for (const p of finalPayouts) delete p.lamportsBigInt;

  if (totalPayoutLamports > pool) {
    throw new Error("payout plan exceeded pool");
  }

  return {
    poolLamports: pool.toString(),
    totalPayoutLamports: totalPayoutLamports.toString(),
    totalPayoutEdge: lamportsToEdge(totalPayoutLamports),
    validatorShareLamports: validatorShareLamports.toString(),
    delegatorShareLamports: delegatorShareLamports.toString(),
    recipientCount: finalPayouts.length,
    payouts: finalPayouts,
    validators: validatorPlans,
    totalActivatedStakeLamports: totalActivated.toString(),
    minPayoutLamports: minPayout.toString(),
    validatorOperatorBps: Number(operatorBps),
  };
}

function pickText(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/**
 * Resolves the three ecosystem fee-loop wallets from deploy.json, with env
 * overrides. Always returns the canonical 7000/2700/300 split.
 */
export function resolveEcosystemWallets(deployInfo = null) {
  const deploy = deployInfo ?? readDeployFile() ?? {};
  const loop = deploy.ecosystemFeeLoop ?? deploy.ecosystem_fee_loop ?? {};
  const wallets = loop.wallets ?? {};
  const stakingRewardsPool = pickText(
    process.env.STAKING_REWARDS_POOL,
    loop.stakingRewardsPool,
    wallets.stakingRewardsPool?.address,
  );
  const grantsBountiesWallet = pickText(
    process.env.GRANTS_BOUNTIES_WALLET,
    loop.grantsBountiesWallet,
    wallets.grantsBountiesWallet?.address,
  );
  const foundationWallet = pickText(
    process.env.FOUNDATION_WALLET,
    loop.foundationWallet,
    wallets.foundationWallet?.address,
  );
  return {
    splitBps: { ...ECOSYSTEM_SPLIT_BPS },
    stakingRewardsPool,
    grantsBountiesWallet,
    foundationWallet,
    bootstrapVoteAccount: pickText(
      process.env.BOOTSTRAP_VOTE_ACCOUNT,
      loop.bootstrapVoteAccount,
      deploy.bootstrapVoteAccount,
    ),
    bootstrapStakeAccount: pickText(
      process.env.BOOTSTRAP_STAKE_ACCOUNT,
      loop.bootstrapStakeAccount,
      deploy.bootstrapStakeAccount,
      DEFAULT_BOOTSTRAP_STAKE_ACCOUNT,
    ),
    wallets: {
      stakingRewardsPool: {
        address: stakingRewardsPool,
        scheme: "ml-dsa-44",
        shareBps: ECOSYSTEM_SPLIT_BPS.validatorsAndDelegators,
        label: wallets.stakingRewardsPool?.label ?? "Validators & PQ Delegators (70%)",
      },
      grantsBountiesWallet: {
        address: grantsBountiesWallet,
        scheme: "ml-dsa-44",
        shareBps: ECOSYSTEM_SPLIT_BPS.grantsAndBounties,
        label: wallets.grantsBountiesWallet?.label ?? "Grants & Bounties (27%)",
      },
      foundationWallet: {
        address: foundationWallet,
        scheme: "ml-dsa-44",
        shareBps: ECOSYSTEM_SPLIT_BPS.foundation,
        label: wallets.foundationWallet?.label ?? "Foundation & Core Ops (3%)",
      },
    },
  };
}

function parseStakeAccountInfo(pubkey, info, currentEpoch) {
  if (!info) return null;
  const parsed = info?.data?.parsed;
  const infoObj = parsed?.info;
  if (!infoObj) return null;
  const meta = infoObj.meta ?? {};
  const delegation = infoObj.stake?.delegation ?? null;
  const lamports = toBigIntLamports(info.lamports ?? 0, "lamports");
  const delegatedLamports = delegation?.stake !== undefined
    ? toBigIntLamports(delegation.stake, "delegatedStake")
    : 0n;
  const activationEpoch = parseEpochValue(delegation?.activationEpoch);
  const deactivationEpoch = parseEpochValue(delegation?.deactivationEpoch);
  const state = classifyStakeState({
    type: parsed?.type,
    activationEpoch,
    deactivationEpoch,
    currentEpoch,
  });
  const rentExemptReserve = toBigIntLamports(
    meta.rentExemptReserve ?? 0,
    "rentExemptReserve",
  );
  return {
    stakeAccount: pubkey,
    staker: meta.authorized?.staker ?? null,
    withdrawer: meta.authorized?.withdrawer ?? null,
    voter: delegation?.voter ?? null,
    lamports,
    delegatedLamports,
    rentExemptReserve,
    state,
    activationEpoch,
    deactivationEpoch,
    type: parsed?.type ?? "unknown",
  };
}

function stakeToApi(stake, currentEpoch) {
  const state = classifyStakeState({
    type: stake.type,
    activationEpoch: stake.activationEpoch,
    deactivationEpoch: stake.deactivationEpoch,
    currentEpoch,
  });
  return {
    stakeAccount: stake.stakeAccount,
    staker: stake.staker ?? null,
    withdrawer: stake.withdrawer ?? null,
    voter: stake.voter ?? null,
    lamports: stake.lamports.toString(),
    edge: lamportsToEdge(stake.lamports),
    delegatedLamports: stake.delegatedLamports.toString(),
    delegatedEdge: lamportsToEdge(stake.delegatedLamports),
    rentExemptReserve: stake.rentExemptReserve.toString(),
    state,
    activationEpoch: epochJson(stake.activationEpoch),
    deactivationEpoch: epochJson(stake.deactivationEpoch),
  };
}

export function createStakingService({
  rpcUrl = EDGENET_RPC_URL,
  db = null,
  deployInfo = null,
  rpcTimeoutMs = RPC_TIMEOUT_MS,
  now = () => Date.now(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const ecosystem = resolveEcosystemWallets(deployInfo);
  let rpcSeq = 0;

  function getDbHandle() {
    return db ?? getDb();
  }

  async function rpc(method, params = []) {
    if (typeof fetchImpl !== "function") throw new Error("fetch unavailable");
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcSeq, method, params }),
      signal: AbortSignal.timeout(rpcTimeoutMs),
    });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    const body = await response.json();
    if (body?.error) throw new Error(body.error.message || "RPC error");
    return body?.result ?? null;
  }

  async function getEpochInfoSafe() {
    try {
      const result = await rpc("getEpochInfo", [{ commitment: "confirmed" }]);
      if (result && Number.isSafeInteger(result.epoch)) return result;
    } catch {
      /* offline */
    }
    return null;
  }

  async function getVoteAccountsSafe() {
    try {
      const result = await rpc("getVoteAccounts", [{ commitment: "confirmed" }]);
      if (result && (Array.isArray(result.current) || Array.isArray(result.delinquent))) {
        return result;
      }
    } catch {
      /* offline */
    }
    return { current: [], delinquent: [] };
  }

  async function getBalanceSafe(address) {
    if (!address) return 0n;
    try {
      const result = await rpc("getBalance", [address, { commitment: "confirmed" }]);
      const value = result && typeof result === "object" && "value" in result ? result.value : result;
      return toBigIntLamports(value ?? 0, "balance");
    } catch {
      return 0n;
    }
  }

  async function getAccountInfoJsonParsed(pubkey) {
    const result = await rpc("getAccountInfo", [
      pubkey,
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]);
    return result?.value ?? result ?? null;
  }

  async function getStakeMinimumDelegationSafe() {
    try {
      const result = await rpc("getStakeMinimumDelegation", [{ commitment: "confirmed" }]);
      const value = result && typeof result === "object" && "value" in result ? result.value : result;
      return toBigIntLamports(value ?? 0, "minDelegation");
    } catch {
      return 0n;
    }
  }

  function mapValidator(entry, delinquent) {
    const votePubkey = entry?.votePubkey ?? null;
    const nodePubkey = entry?.nodePubkey ?? null;
    const activated = toBigIntLamports(entry?.activatedStake ?? 0, "activatedStake");
    const isBootstrap =
      (ecosystem.bootstrapVoteAccount && votePubkey === ecosystem.bootstrapVoteAccount) ||
      (ecosystem.bootstrapVoteAccount && nodePubkey === ecosystem.bootstrapVoteAccount);
    return {
      votePubkey,
      nodePubkey,
      activatedStakeLamports: activated.toString(),
      activatedStakeEdge: lamportsToEdge(activated),
      commission: Number(entry?.commission ?? 0),
      delinquent: Boolean(delinquent),
      lastVote: Number(entry?.lastVote ?? 0),
      isBootstrap: Boolean(isBootstrap),
    };
  }

  async function getAllActiveStakes() {
    const epochInfo = await getEpochInfoSafe();
    const currentEpoch = epochInfo?.epoch ?? null;
    const known = [];
    try {
      for (const row of listKnownStakes({ limit: 10000, db: getDbHandle() })) {
        known.push(row.stakeAccount);
      }
    } catch {
      /* ignore db errors */
    }
    if (ecosystem.bootstrapStakeAccount) known.push(ecosystem.bootstrapStakeAccount);
    const unique = [...new Set(known)];
    const results = [];
    for (const stakeAccount of unique) {
      let info;
      try {
        info = await getAccountInfoJsonParsed(stakeAccount);
      } catch {
        continue;
      }
      if (!info || info.owner !== STAKE_PROGRAM_ID) continue;
      const parsed = parseStakeAccountInfo(stakeAccount, info, currentEpoch);
      if (!parsed) continue;
      results.push(parsed);
    }
    return results;
  }

  async function getOverview() {
    const epochInfo = await getEpochInfoSafe();
    const epoch = epochInfo?.epoch ?? null;
    const online = Boolean(epochInfo);
    const [votes, minDelegation, poolBalance, grantsBalance, foundationBalance] = await Promise.all([
      getVoteAccountsSafe(),
      getStakeMinimumDelegationSafe(),
      getBalanceSafe(ecosystem.stakingRewardsPool),
      getBalanceSafe(ecosystem.grantsBountiesWallet),
      getBalanceSafe(ecosystem.foundationWallet),
    ]);

    const validators = [
      ...(votes.current ?? []).map((v) => mapValidator(v, false)),
      ...(votes.delinquent ?? []).map((v) => mapValidator(v, true)),
    ];
    let totalActivated = 0n;
    for (const v of validators) {
      if (!v.delinquent) totalActivated += BigInt(v.activatedStakeLamports);
    }

    let recentDistributions = [];
    try {
      recentDistributions = listEpochDistributions({ limit: 20, db: getDbHandle() }).map((row) => ({
        epoch: row.epoch,
        totalDistributedLamports: row.totalDistributedLamports,
        totalDistributedEdge: lamportsToEdge(row.totalDistributedLamports),
        validatorShareLamports: row.validatorShareLamports,
        delegatorShareLamports: row.delegatorShareLamports,
        recipientCount: row.recipientCount,
        txIds: row.txIds,
        distributedAt: row.distributedAt,
      }));
    } catch {
      recentDistributions = [];
    }

    const walletInfo = (address, shareBps) => ({
      address: address || null,
      scheme: "ml-dsa-44",
      shareBps,
      balanceLamports: "0",
      balanceEdge: 0,
    });

    return {
      online,
      epoch,
      minDelegationLamports: minDelegation.toString(),
      stakeRentLamports: STAKE_ACCOUNT_RENT_LAMPORTS.toString(),
      splitBps: { ...ECOSYSTEM_SPLIT_BPS },
      wallets: {
        stakingRewardsPool: {
          ...walletInfo(ecosystem.stakingRewardsPool, ECOSYSTEM_SPLIT_BPS.validatorsAndDelegators),
          balanceLamports: poolBalance.toString(),
          balanceEdge: lamportsToEdge(poolBalance),
        },
        grantsBountiesWallet: {
          ...walletInfo(ecosystem.grantsBountiesWallet, ECOSYSTEM_SPLIT_BPS.grantsAndBounties),
          balanceLamports: grantsBalance.toString(),
          balanceEdge: lamportsToEdge(grantsBalance),
        },
        foundationWallet: {
          ...walletInfo(ecosystem.foundationWallet, ECOSYSTEM_SPLIT_BPS.foundation),
          balanceLamports: foundationBalance.toString(),
          balanceEdge: lamportsToEdge(foundationBalance),
        },
      },
      totalActivatedStakeLamports: totalActivated.toString(),
      totalActivatedStakeEdge: lamportsToEdge(totalActivated),
      validators,
      recentDistributions,
    };
  }

  async function listStakesForWallet(address) {
    const addressText = toPublicKey(address, "address").toBase58();
    const epochInfo = await getEpochInfoSafe();
    const currentEpoch = epochInfo?.epoch ?? null;
    let rows = [];
    try {
      rows = listKnownStakesByOwner(addressText, getDbHandle());
    } catch {
      rows = [];
    }
    const candidates = new Set(rows.map((r) => r.stakeAccount));
    if (ecosystem.bootstrapStakeAccount) {
      candidates.add(ecosystem.bootstrapStakeAccount);
    }
    const accounts = [];
    for (const stakeAccount of candidates) {
      let info;
      try {
        info = await getAccountInfoJsonParsed(stakeAccount);
      } catch {
        continue;
      }
      if (!info || info.owner !== STAKE_PROGRAM_ID) continue;
      const parsed = parseStakeAccountInfo(stakeAccount, info, currentEpoch);
      if (!parsed) continue;
      if (
        parsed.staker !== addressText &&
        parsed.withdrawer !== addressText &&
        stakeAccount !== addressText
      ) {
        continue;
      }
      accounts.push(stakeToApi(parsed, currentEpoch));
    }
    return { address: addressText, epoch: currentEpoch, accounts };
  }

  async function indexStakeAccount(stakePubkey) {
    const stakeAccount = toPublicKey(stakePubkey, "stakeAccount").toBase58();
    let info;
    try {
      info = await getAccountInfoJsonParsed(stakeAccount);
    } catch (err) {
      throw httpError(502, `could not verify stake account on-chain: ${err?.message || "RPC error"}`);
    }
    if (!info || info.owner !== STAKE_PROGRAM_ID) {
      throw httpError(400, "account is not owned by the Solana Stake program");
    }
    const epochInfo = await getEpochInfoSafe();
    const currentEpoch = epochInfo?.epoch ?? null;
    const parsed = parseStakeAccountInfo(stakeAccount, info, currentEpoch);
    if (!parsed || !parsed.staker) {
      throw httpError(400, "account is not a valid stake account");
    }
    const saved = rememberStake(
      {
        stakeAccount,
        staker: parsed.staker,
        withdrawer: parsed.withdrawer,
        voter: parsed.voter,
        firstSeen: now(),
      },
      getDbHandle(),
    );
    return {
      indexed: true,
      account: {
        ...stakeToApi(parsed, currentEpoch),
        firstSeen: saved?.firstSeen ?? null,
      },
    };
  }

  async function indexStakeCandidates(accounts) {
    if (!accounts || typeof accounts[Symbol.iterator] !== "function") {
      return { checked: 0, indexed: [] };
    }
    const skipBuiltins = new Set([
      STAKE_PROGRAM_ID,
      "11111111111111111111111111111111",
      "Vote111111111111111111111111111111111111111",
      "SysvarC1ock11111111111111111111111111111111",
      "SysvarRent111111111111111111111111111111111",
      "SysvarStakeHistory1111111111111111111111111",
      "StakeConfig11111111111111111111111111111111",
    ]);
    const unique = [];
    const seen = new Set();
    for (const raw of accounts) {
      let pubkeyText;
      try {
        pubkeyText =
          raw instanceof PublicKey
            ? raw.toBase58()
            : typeof raw === "string" && raw.trim()
              ? new PublicKey(raw.trim()).toBase58()
              : null;
      } catch {
        pubkeyText = null;
      }
      if (!pubkeyText || seen.has(pubkeyText) || skipBuiltins.has(pubkeyText)) {
        continue;
      }
      seen.add(pubkeyText);
      unique.push(pubkeyText);
    }
    if (!unique.length) return { checked: 0, indexed: [] };

    const epochInfo = await getEpochInfoSafe();
    const currentEpoch = epochInfo?.epoch ?? null;
    const indexed = [];
    for (const stakeAccount of unique) {
      let info;
      try {
        info = await getAccountInfoJsonParsed(stakeAccount);
      } catch {
        continue;
      }
      if (!info || info.owner !== STAKE_PROGRAM_ID) continue;
      const parsed = parseStakeAccountInfo(stakeAccount, info, currentEpoch);
      if (!parsed || !parsed.staker) continue;
      try {
        const saved = rememberStake(
          {
            stakeAccount,
            staker: parsed.staker,
            withdrawer: parsed.withdrawer,
            voter: parsed.voter,
            firstSeen: now(),
          },
          getDbHandle(),
        );
        indexed.push({
          ...stakeToApi(parsed, currentEpoch),
          firstSeen: saved?.firstSeen ?? null,
        });
      } catch {
        /* best effort db write */
      }
    }
    return { checked: unique.length, indexed };
  }

  return {
    ecosystemFeeLoop: ecosystem,
    getOverview,
    listStakesForWallet,
    indexStakeAccount,
    indexStakeCandidates,
    getAllActiveStakes,
    getEpochInfo: getEpochInfoSafe,
    getVoteAccounts: getVoteAccountsSafe,
    getBalance: getBalanceSafe,
  };
}
