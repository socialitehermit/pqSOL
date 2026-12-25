import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PublicKey } from "@solana/web3.js";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "edgenet-staking-"));
const DATA_DIR = path.join(ROOT, "data");
const WEB_DIR = path.join(ROOT, "web");
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(WEB_DIR, { recursive: true });

process.env.DATA_DIR = DATA_DIR;
process.env.DB_PATH = path.join(DATA_DIR, "staking.db");
process.env.WEB_DIR = WEB_DIR;
process.env.SIMULATE_MAINNET = "true";
process.env.EDGENET_RPC_URL = "http://127.0.0.1:1";
process.env.RPC_TIMEOUT_MS = "300";
process.env.RPC_STATUS_TIMEOUT_MS = "300";

const {
  openDatabase,
  rememberStake,
  listKnownStakes,
  listKnownStakesByOwner,
  insertEpochDistribution,
  listEpochDistributions,
  closeDb,
} = await import("../src/db.js");
const {
  ECOSYSTEM_SPLIT_BPS,
  splitInflowLamports,
  classifyStakeState,
  computeEpochPayoutPlan,
  createStakingService,
  lamportsToEdge,
} = await import("../src/staking.js");
const { createApp } = await import("../src/server.js");

const STAKE_PROGRAM_ID = "Stake11111111111111111111111111111111111111";
const BOOTSTRAP_STAKE = "GARkdxhaeFwwFdx6bYM1LLGSkB4ydbrN7YSK9Fwvf9F9";
const WALLET = new PublicKey(Buffer.from("55".repeat(32), "hex")).toBase58();
const WALLET_2 = new PublicKey(Buffer.from("66".repeat(32), "hex")).toBase58();
const NODE_A = new PublicKey(Buffer.from("77".repeat(32), "hex")).toBase58();
const NODE_B = new PublicKey(Buffer.from("88".repeat(32), "hex")).toBase58();
const VOTE_A = new PublicKey(Buffer.from("99".repeat(32), "hex")).toBase58();
const VOTE_B = new PublicKey(Buffer.from("aa".repeat(32), "hex")).toBase58();
const STAKE_1 = new PublicKey(Buffer.from("bb".repeat(32), "hex")).toBase58();
const STAKE_2 = new PublicKey(Buffer.from("cc".repeat(32), "hex")).toBase58();

after(() => {
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test("ECOSYSTEM_SPLIT_BPS is the canonical 7000/2700/300 split", () => {
  assert.deepEqual(ECOSYSTEM_SPLIT_BPS, {
    validatorsAndDelegators: 7000,
    grantsAndBounties: 2700,
    foundation: 300,
  });
  assert.equal(
    ECOSYSTEM_SPLIT_BPS.validatorsAndDelegators +
      ECOSYSTEM_SPLIT_BPS.grantsAndBounties +
      ECOSYSTEM_SPLIT_BPS.foundation,
    10000,
  );
});

test("splitInflowLamports is exact 70/27/3 with zero lamports lost", () => {
  for (const amount of [0n, 1n, 7n, 99n, 100n, 1001n, 999_999_999n, 1_000_000_000n, 123_456_789_012_345_678n]) {
    const split = splitInflowLamports(amount);
    assert.equal(
      split.stakingPoolLamports + split.grantsLamports + split.foundationLamports,
      amount,
      `sum must equal inflow for ${amount}`,
    );
    assert.ok(split.stakingPoolLamports >= 0n);
    assert.ok(split.grantsLamports >= 0n);
    assert.ok(split.foundationLamports >= 0n);
  }
  const exact = splitInflowLamports(1_000_000_000_000n);
  assert.deepEqual(exact, {
    stakingPoolLamports: 700_000_000_000n,
    grantsLamports: 270_000_000_000n,
    foundationLamports: 30_000_000_000n,
  });
  const odd = splitInflowLamports(1001n);
  assert.equal(odd.stakingPoolLamports, 700n);
  assert.equal(odd.grantsLamports, 270n);
  assert.equal(odd.foundationLamports, 31n);
});

test("classifyStakeState handles genesis u64::MAX, activating, active, deactivating, inactive", () => {
  const GENESIS = "18446744073709551615";
  assert.equal(
    classifyStakeState({
      type: "delegated",
      activationEpoch: GENESIS,
      deactivationEpoch: GENESIS,
      currentEpoch: 27,
    }),
    "active",
  );
  assert.equal(
    classifyStakeState({
      type: "delegated",
      activationEpoch: 5,
      deactivationEpoch: GENESIS,
      currentEpoch: 27,
    }),
    "active",
  );
  assert.equal(
    classifyStakeState({
      type: "delegated",
      activationEpoch: 28,
      deactivationEpoch: GENESIS,
      currentEpoch: 27,
    }),
    "activating",
  );
  assert.equal(
    classifyStakeState({
      type: "delegated",
      activationEpoch: 20,
      deactivationEpoch: 30,
      currentEpoch: 27,
    }),
    "deactivating",
  );
  assert.equal(
    classifyStakeState({
      type: "delegated",
      activationEpoch: 20,
      deactivationEpoch: 25,
      currentEpoch: 27,
    }),
    "inactive",
  );
  assert.equal(
    classifyStakeState({
      type: "uninitialized",
      activationEpoch: GENESIS,
      deactivationEpoch: GENESIS,
      currentEpoch: 27,
    }),
    "inactive",
  );
});

test("computeEpochPayoutPlan allocates pro-rata, excludes delinquent, pays delegators and self-stake fallback", () => {
  const validators = [
    {
      votePubkey: VOTE_A,
      nodePubkey: NODE_A,
      activatedStakeLamports: "6000",
      delinquent: false,
    },
    {
      votePubkey: VOTE_B,
      nodePubkey: NODE_B,
      activatedStakeLamports: "4000",
      delinquent: false,
    },
    {
      votePubkey: "delinquentVote",
      nodePubkey: "delinquentNode",
      activatedStakeLamports: "100000",
      delinquent: true,
    },
  ];
  const stakes = [
    {
      stakeAccount: STAKE_1,
      staker: WALLET,
      withdrawer: WALLET,
      voter: VOTE_A,
      delegatedLamports: "3000",
      activationEpoch: "18446744073709551615",
      deactivationEpoch: "18446744073709551615",
      type: "delegated",
    },
    {
      stakeAccount: STAKE_2,
      staker: WALLET_2,
      withdrawer: null,
      voter: VOTE_A,
      delegatedLamports: "1000",
      activationEpoch: 10,
      deactivationEpoch: "18446744073709551615",
      type: "delegated",
    },
  ];
  const pool = 100_000n;
  const plan = computeEpochPayoutPlan({
    poolLamports: pool,
    validators,
    stakes,
    currentEpoch: 27,
    validatorOperatorBps: 1000,
    minPayoutLamports: 1n,
  });

  // VOTE_A share = 60_000; VOTE_B share = 40_000.
  // VOTE_A operator cut = 6_000; delegator pool = 54_000 split 3:1 => 40_500 / 13_500.
  // VOTE_A delegators cover all 4_000 indexed stake, so no self-stake fallback.
  // VOTE_B has no indexed delegators => full 40_000 (operator + unindexed) to NODE_B.
  const byRecipient = new Map(plan.payouts.map((p) => [p.recipient, p]));
  assert.equal(byRecipient.get(WALLET).lamports, "40500");
  assert.equal(byRecipient.get(WALLET_2).lamports, "13500");
  assert.equal(byRecipient.get(NODE_A).lamports, "6000");
  assert.equal(byRecipient.get(NODE_B).lamports, "40000");
  assert.equal(byRecipient.has("delinquentNode"), false);
  assert.equal(plan.totalPayoutLamports, "100000");
  assert.ok(BigInt(plan.totalPayoutLamports) <= pool);
  assert.equal(plan.recipientCount, 4);
  assert.equal(plan.validatorShareLamports, "46000");
  assert.equal(plan.delegatorShareLamports, "54000");
  assert.equal(plan.totalActivatedStakeLamports, "10000");
});

test("computeEpochPayoutPlan merges payouts to the same recipient and enforces minPayoutLamports", () => {
  const plan = computeEpochPayoutPlan({
    poolLamports: 100_000n,
    validators: [
      { votePubkey: VOTE_A, nodePubkey: WALLET, activatedStakeLamports: "5000", delinquent: false },
      { votePubkey: VOTE_B, nodePubkey: WALLET, activatedStakeLamports: "5000", delinquent: false },
    ],
    stakes: [],
    currentEpoch: 27,
    validatorOperatorBps: 1000,
    minPayoutLamports: 1n,
  });
  assert.equal(plan.payouts.length, 1);
  assert.equal(plan.payouts[0].recipient, WALLET);
  assert.equal(plan.payouts[0].lamports, "100000");
  assert.equal(plan.payouts[0].kind, "mixed");

  const tiny = computeEpochPayoutPlan({
    poolLamports: 100n,
    validators: [{ votePubkey: VOTE_A, nodePubkey: NODE_A, activatedStakeLamports: "1000", delinquent: false }],
    stakes: [],
    currentEpoch: 27,
    minPayoutLamports: 10_000n,
  });
  assert.equal(tiny.payouts.length, 0);
  assert.equal(tiny.totalPayoutLamports, "0");
});

test("known_stakes and epoch_distributions SQLite helpers persist and query", () => {
  const db = openDatabase(":memory:");
  try {
    const saved = rememberStake(
      {
        stakeAccount: STAKE_1,
        staker: WALLET,
        withdrawer: WALLET_2,
        voter: VOTE_A,
        firstSeen: 1000,
      },
      db,
    );
    assert.equal(saved.stakeAccount, STAKE_1);
    assert.equal(saved.staker, WALLET);
    assert.equal(saved.firstSeen, 1000);

    // Refresh preserves first_seen and fills missing fields.
    rememberStake({ stakeAccount: STAKE_1, staker: WALLET, voter: VOTE_B, firstSeen: 2000 }, db);
    assert.equal(listKnownStakes({ db })[0].firstSeen, 1000);
    assert.equal(listKnownStakes({ db })[0].voter, VOTE_B);
    assert.equal(listKnownStakes({ db })[0].withdrawer, WALLET_2);

    rememberStake({ stakeAccount: STAKE_2, staker: WALLET, voter: VOTE_A, firstSeen: 1500 }, db);
    assert.equal(listKnownStakes({ db }).length, 2);
    assert.equal(listKnownStakesByOwner(WALLET, db).length, 2);
    assert.equal(listKnownStakesByOwner(WALLET_2, db).length, 1);

    insertEpochDistribution(
      {
        epoch: 27,
        totalDistributedLamports: "136000",
        validatorShareLamports: "82000",
        delegatorShareLamports: "54000",
        recipientCount: 4,
        txIds: ["tx1", "tx2"],
        distributedAt: 1234,
      },
      db,
    );
    const rows = listEpochDistributions({ db });
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      epoch: 27,
      totalDistributedLamports: "136000",
      validatorShareLamports: "82000",
      delegatorShareLamports: "54000",
      recipientCount: 4,
      txIds: ["tx1", "tx2"],
      distributedAt: 1234,
    });
  } finally {
    db.close();
  }
});

function fakeRpcFetch(overrides = {}) {
  const calls = [];
  const stakeInfo = (owner, { staker, withdrawer, voter, stake, activationEpoch, deactivationEpoch, lamports = 1_000_000_000 }) => ({
    data: {
      parsed: {
        type: "delegated",
        info: {
          meta: {
            authorized: { staker, withdrawer: withdrawer ?? staker },
            rentExemptReserve: "2282880",
          },
          stake: {
            delegation: {
              activationEpoch,
              deactivationEpoch,
              stake,
              voter,
            },
          },
        },
      },
    },
    lamports,
    owner,
  });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    let result;
    if (overrides[body.method]) {
      result = overrides[body.method](body.params);
    } else if (body.method === "getEpochInfo") {
      result = { epoch: 27, slotIndex: 1, slotsInEpoch: 8192 };
    } else if (body.method === "getVoteAccounts") {
      result = {
        current: [
          {
            votePubkey: VOTE_A,
            nodePubkey: NODE_A,
            activatedStake: 997717120,
            commission: 100,
            lastVote: 100,
          },
        ],
        delinquent: [],
      };
    } else if (body.method === "getStakeMinimumDelegation") {
      result = { value: 1_000_000_000 };
    } else if (body.method === "getBalance") {
      result = { value: body.params[0] === WALLET ? 5_000_000_000 : 2_000_000_000 };
    } else if (body.method === "getAccountInfo") {
      const pk = body.params[0];
      if (pk === BOOTSTRAP_STAKE) {
        result = {
          value: stakeInfo(STAKE_PROGRAM_ID, {
            staker: WALLET,
            withdrawer: WALLET,
            voter: VOTE_A,
            stake: "997717120",
            activationEpoch: "18446744073709551615",
            deactivationEpoch: "18446744073709551615",
          }),
        };
      } else if (pk === STAKE_1) {
        result = {
          value: stakeInfo(STAKE_PROGRAM_ID, {
            staker: WALLET,
            withdrawer: WALLET_2,
            voter: VOTE_A,
            stake: "500000000",
            activationEpoch: "10",
            deactivationEpoch: "18446744073709551615",
          }),
        };
      } else if (pk === "notStake111111111111111111111111111111111111") {
        result = { value: { owner: "11111111111111111111111111111111", lamports: 1, data: {} } };
      } else {
        result = { value: null };
      }
    } else {
      result = null;
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { jsonrpc: "2.0", id: body.id, result };
      },
    };
  };
  return { fetchImpl, calls };
}

test("createStakingService reads live RPC shapes and indexes bootstrap stake", async () => {
  const db = openDatabase(":memory:");
  try {
    const { fetchImpl } = fakeRpcFetch();
    const service = createStakingService({
      rpcUrl: "http://127.0.0.1:8899",
      db,
      rpcTimeoutMs: 500,
      fetchImpl,
      deployInfo: {
        ecosystemFeeLoop: {
          stakingRewardsPool: WALLET,
          grantsBountiesWallet: WALLET_2,
          foundationWallet: VOTE_B,
          bootstrapVoteAccount: VOTE_A,
          bootstrapStakeAccount: BOOTSTRAP_STAKE,
        },
      },
    });
    const overview = await service.getOverview();
    assert.equal(overview.online, true);
    assert.equal(overview.epoch, 27);
    assert.equal(overview.minDelegationLamports, "1000000000");
    assert.equal(overview.stakeRentLamports, "2282880");
    assert.deepEqual(overview.splitBps, {
      validatorsAndDelegators: 7000,
      grantsAndBounties: 2700,
      foundation: 300,
    });
    assert.equal(overview.wallets.stakingRewardsPool.address, WALLET);
    assert.equal(overview.wallets.stakingRewardsPool.shareBps, 7000);
    assert.equal(overview.wallets.stakingRewardsPool.balanceLamports, "5000000000");
    assert.equal(overview.wallets.stakingRewardsPool.balanceEdge, 5);
    assert.equal(overview.wallets.grantsBountiesWallet.shareBps, 2700);
    assert.equal(overview.wallets.foundationWallet.shareBps, 300);
    assert.equal(overview.totalActivatedStakeLamports, "997717120");
    assert.equal(overview.validators.length, 1);
    assert.equal(overview.validators[0].votePubkey, VOTE_A);
    assert.equal(overview.validators[0].isBootstrap, true);
    assert.equal(overview.validators[0].delinquent, false);
    assert.deepEqual(overview.recentDistributions, []);

    // Bootstrap stake is always seeded in getAllActiveStakes.
    const allStakes = await service.getAllActiveStakes();
    assert.equal(allStakes.length, 1);
    assert.equal(allStakes[0].stakeAccount, BOOTSTRAP_STAKE);
    assert.equal(allStakes[0].state, "active");

    // Indexing persists known_stakes and returns the parsed account shape.
    const indexed = await service.indexStakeAccount(STAKE_1);
    assert.equal(indexed.indexed, true);
    assert.equal(indexed.account.stakeAccount, STAKE_1);
    assert.equal(indexed.account.staker, WALLET);
    assert.equal(indexed.account.withdrawer, WALLET_2);
    assert.equal(indexed.account.state, "active");
    assert.equal(listKnownStakes({ db }).length, 1);

    // Wallet listing uses known_stakes and includes the bootstrap stake.
    const listing = await service.listStakesForWallet(WALLET);
    assert.equal(listing.address, WALLET);
    assert.equal(listing.epoch, 27);
    assert.equal(listing.accounts.length, 2);

    // Non-stake accounts are rejected.
    await assert.rejects(
      () => service.indexStakeAccount("notStake111111111111111111111111111111111111"),
      (err) => err.status === 400,
    );
  } finally {
    db.close();
  }
});

test("HTTP routes /api/staking, /api/staking/accounts/:address and /api/staking/index", async () => {
  const overview = {
    online: true,
    epoch: 27,
    minDelegationLamports: "1000000000",
    stakeRentLamports: "2282880",
    splitBps: { ...ECOSYSTEM_SPLIT_BPS },
    wallets: {
      stakingRewardsPool: { address: WALLET, scheme: "ml-dsa-44", shareBps: 7000, balanceLamports: "0", balanceEdge: 0 },
      grantsBountiesWallet: { address: WALLET_2, scheme: "ml-dsa-44", shareBps: 2700, balanceLamports: "0", balanceEdge: 0 },
      foundationWallet: { address: VOTE_B, scheme: "ml-dsa-44", shareBps: 300, balanceLamports: "0", balanceEdge: 0 },
    },
    totalActivatedStakeLamports: "997717120",
    totalActivatedStakeEdge: lamportsToEdge(997717120n),
    validators: [],
    recentDistributions: [],
  };
  const accountsPayload = {
    address: WALLET,
    epoch: 27,
    accounts: [
      {
        stakeAccount: STAKE_1,
        staker: WALLET,
        withdrawer: WALLET_2,
        voter: VOTE_A,
        lamports: "1000000000",
        edge: 1,
        delegatedLamports: "500000000",
        delegatedEdge: 0.5,
        rentExemptReserve: "2282880",
        state: "active",
        activationEpoch: 10,
        deactivationEpoch: "18446744073709551615",
      },
    ],
  };
  let indexedCall = null;
  const stakingService = {
    ecosystemFeeLoop: {
      splitBps: { ...ECOSYSTEM_SPLIT_BPS },
      stakingRewardsPool: WALLET,
      grantsBountiesWallet: WALLET_2,
      foundationWallet: VOTE_B,
      wallets: {},
    },
    async getOverview() {
      return overview;
    },
    async listStakesForWallet(address) {
      return { ...accountsPayload, address };
    },
    async indexStakeAccount(stakeAccount) {
      indexedCall = stakeAccount;
      return { indexed: true, account: accountsPayload.accounts[0] };
    },
  };
  const app = createApp({ stakingService, rpcProxyTimeoutMs: 200 });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const overviewRes = await fetch(`${base}/api/staking`);
    assert.equal(overviewRes.status, 200);
    const overviewJson = await overviewRes.json();
    assert.deepEqual(overviewJson.splitBps, overview.splitBps);
    assert.equal(overviewJson.wallets.stakingRewardsPool.address, WALLET);
    assert.equal(overviewJson.totalActivatedStakeLamports, "997717120");

    const accountsRes = await fetch(`${base}/api/staking/accounts/${WALLET}`);
    assert.equal(accountsRes.status, 200);
    const accountsJson = await accountsRes.json();
    assert.equal(accountsJson.address, WALLET);
    assert.equal(accountsJson.accounts.length, 1);
    assert.equal(accountsJson.accounts[0].state, "active");

    const missing = await fetch(`${base}/api/staking/index`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 400);

    const indexRes = await fetch(`${base}/api/staking/index`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stakeAccount: STAKE_1 }),
    });
    assert.equal(indexRes.status, 200);
    const indexJson = await indexRes.json();
    assert.equal(indexJson.indexed, true);
    assert.equal(indexJson.account.stakeAccount, STAKE_1);
    assert.equal(indexedCall, STAKE_1);

    // Transparency endpoints expose the fee loop too.
    const programsRes = await fetch(`${base}/bridge-programs.json`);
    const programsJson = await programsRes.json();
    assert.equal(programsJson.ecosystemFeeLoop.stakingRewardsPool, WALLET);
    assert.equal(programsJson.ecosystemFeeLoop.splitBps.validatorsAndDelegators, 7000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
