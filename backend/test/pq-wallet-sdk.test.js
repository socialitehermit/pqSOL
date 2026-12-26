import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import vm from "node:vm";
import express from "express";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  ML_DSA_44_PUBLIC_KEY_BYTES,
  ML_DSA_44_SEED_BYTES,
  base58Encode,
  buildSignedV2Transaction,
  deriveMlDsa44Keypair,
} from "../src/pq.js";
import {
  NAME_RECORD_DISCRIMINATOR,
  NAME_RECORD_SIZE,
  REVERSE_RECORD_DISCRIMINATOR,
  REVERSE_RECORD_SIZE,
  deriveNameRecordPda,
  deriveReverseRecordPda,
} from "../src/names.js";
import {
  PROFILE_RECORD_DISCRIMINATOR,
  PROFILE_RECORD_SIZE,
  deriveProfileRecordPda,
} from "../src/sns-pq.js";
import {
  DISC_MULTISIG,
  MAX_MEMBERS,
  MEMBER_SIZE,
  MULTISIG_HEADER_SIZE,
  MULTISIG_SIZE,
  PERM_ALL,
} from "../src/squads.js";
import {
  STREAM_DISCRIMINATOR,
  STREAM_OFFSET_RECIPIENT,
  STREAM_OFFSET_SENDER,
  STREAM_STATUS,
  encodeStreamAccount,
} from "../src/streams.js";
import { deriveCreatorVaultPda } from "../src/pump-pq.js";
import {
  deriveHdAccountsBatch,
  deriveHdEd25519MigrationKey,
  deriveHdMlDsa44Account,
  getUnifiedPqPortfolio,
  createPqWalletRouter,
} from "../src/pq-wallet-sdk.js";

const NAMES_PID = new PublicKey(Buffer.alloc(32, 0x07));
const ESCROW_PID = new PublicKey(Buffer.alloc(32, 0x08));
const SQUADS_PID = new PublicKey(Buffer.alloc(32, 0x09));
const AMM_PID = new PublicKey(Buffer.alloc(32, 0x0a));

function startServer(router) {
  const app = express();
  app.use(router);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeMultisigData({ creator, members, threshold = 1, txIndex = 3n }) {
  const buf = Buffer.alloc(MULTISIG_SIZE);
  DISC_MULTISIG.copy(buf, 0);
  creator.toBuffer().copy(buf, 8);
  buf.writeBigUInt64LE(1n, 40);
  buf.writeUInt16LE(threshold, 80);
  buf.writeUInt32LE(0, 82);
  buf.writeBigUInt64LE(txIndex, 86);
  buf[134] = 254;
  buf[135] = members.length;
  for (let i = 0; i < Math.min(members.length, MAX_MEMBERS); i += 1) {
    const off = MULTISIG_HEADER_SIZE + i * MEMBER_SIZE;
    members[i].key.toBuffer().copy(buf, off);
    buf[off + 32] = members[i].permissions;
  }
  return buf;
}

function makeNameAccounts(name, owner, target, records = {}) {
  const rootPda = deriveNameRecordPda(NAMES_PID, name);
  const rootBump = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-name"), Buffer.from(name)],
    NAMES_PID,
  )[1];
  const rootBuf = Buffer.alloc(NAME_RECORD_SIZE);
  NAME_RECORD_DISCRIMINATOR.copy(rootBuf, 0);
  owner.toBuffer().copy(rootBuf, 8);
  target.toBuffer().copy(rootBuf, 40);
  rootBuf.writeBigInt64LE(1_750_000_000n, 72);
  rootBuf.writeBigInt64LE(1_750_000_100n, 80);
  rootBuf[88] = name.length;
  Buffer.from(name, "ascii").copy(rootBuf, 89);
  rootBuf[121] = rootBump;

  const revPda = deriveReverseRecordPda(NAMES_PID, target);
  const revBump = PublicKey.findProgramAddressSync(
    [Buffer.from("pq-reverse"), target.toBuffer()],
    NAMES_PID,
  )[1];
  const revBuf = Buffer.alloc(REVERSE_RECORD_SIZE);
  REVERSE_RECORD_DISCRIMINATOR.copy(revBuf, 0);
  target.toBuffer().copy(revBuf, 8);
  revBuf[40] = name.length;
  Buffer.from(name, "ascii").copy(revBuf, 41);
  revBuf[73] = revBump;

  const map = new Map([
    [rootPda.toBase58(), { owner: NAMES_PID, lamports: 2_000_000, data: rootBuf }],
    [revPda.toBase58(), { owner: NAMES_PID, lamports: 1_500_000, data: revBuf }],
  ]);

  for (const [rt, value] of Object.entries(records)) {
    const rtNum = Number(rt);
    const recPda = deriveProfileRecordPda(NAMES_PID, rootPda, rtNum);
    const recBuf = Buffer.alloc(PROFILE_RECORD_SIZE);
    PROFILE_RECORD_DISCRIMINATOR.copy(recBuf, 0);
    rootPda.toBuffer().copy(recBuf, 8);
    recBuf[40] = rtNum;
    recBuf.writeBigInt64LE(1_750_000_200n, 41);
    const valBytes = Buffer.from(value, "utf8");
    recBuf[49] = valBytes.length;
    valBytes.copy(recBuf, 50);
    recBuf[210] = 253;
    map.set(recPda.toBase58(), { owner: NAMES_PID, lamports: 1_800_000, data: recBuf });
  }
  return map;
}

function makeRawSplAccount(mint, owner, amount) {
  const buf = Buffer.alloc(165);
  mint.toBuffer().copy(buf, 0);
  owner.toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(BigInt(amount), 64);
  return buf;
}

test("deriveHdMlDsa44Account is deterministic, unique across 0..4, and validates inputs", () => {
  const seed = Buffer.alloc(32, 0x55);
  const seedOther = Buffer.alloc(32, 0x56);

  const acc0a = deriveHdMlDsa44Account(seed, 0);
  const acc0b = deriveHdMlDsa44Account(seed, 0);
  assert.equal(acc0a.accountIndex, 0);
  assert.equal(acc0a.path, "m/759'/501'/0'");
  assert.equal(acc0a.address, acc0b.address);
  assert.equal(acc0a.bump, acc0b.bump);
  assert.deepEqual(acc0a.seed, acc0b.seed);
  assert.deepEqual(acc0a.publicKey, acc0b.publicKey);
  assert.deepEqual(acc0a.secretKey, acc0b.secretKey);
  assert.equal(acc0a.publicKey.length, ML_DSA_44_PUBLIC_KEY_BYTES);
  assert.equal(acc0a.seed.length, ML_DSA_44_SEED_BYTES);

  // Batch matches individual derivations and produces 5 unique addresses
  const batch = deriveHdAccountsBatch(seed, 5);
  assert.equal(batch.length, 5);
  const addrs = new Set(batch.map((a) => a.address));
  assert.equal(addrs.size, 5);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(batch[i].path, `m/759'/501'/${i}'`);
    assert.equal(batch[i].accountIndex, i);
    // Matches direct deriveMlDsa44Keypair(childSeed)
    const direct = deriveMlDsa44Keypair(batch[i].seed);
    assert.equal(batch[i].address, direct.addressBase58);
  }

  // Different master seed -> different account 0
  const other0 = deriveHdMlDsa44Account(seedOther, 0);
  assert.notEqual(other0.address, acc0a.address);

  // Validation errors
  assert.throws(() => deriveHdMlDsa44Account("not-bytes", 0), TypeError);
  assert.throws(() => deriveHdMlDsa44Account(Buffer.alloc(31), 0), RangeError);
  assert.throws(() => deriveHdMlDsa44Account(Buffer.alloc(33), 0), RangeError);
  assert.throws(() => deriveHdMlDsa44Account(seed, -1), RangeError);
  assert.throws(() => deriveHdMlDsa44Account(seed, 1.5), RangeError);
  assert.throws(() => deriveHdMlDsa44Account(seed, 0x80000000), RangeError);
  assert.throws(() => deriveHdAccountsBatch(seed, 0), RangeError);
});

test("deriveHdEd25519MigrationKey is deterministic and distinct from ML-DSA-44", () => {
  const seed = Buffer.alloc(32, 0x77);
  const pq0 = deriveHdMlDsa44Account(seed, 0);
  const ed0a = deriveHdEd25519MigrationKey(seed, 0);
  const ed0b = deriveHdEd25519MigrationKey(seed, 0);
  const ed1 = deriveHdEd25519MigrationKey(seed, 1);

  assert.equal(ed0a.scheme, "ed25519");
  assert.equal(ed0a.path, "m/44'/501'/0'/0'");
  assert.equal(ed0a.address, ed0b.address);
  assert.notEqual(ed0a.address, ed1.address);
  assert.notEqual(ed0a.address, pq0.address);
  assert.equal(ed0a.publicKey.length, 32);
  assert.equal(ed0a.keypair.publicKey.toBase58(), ed0a.address);
});

test("getUnifiedPqPortfolio aggregates all sources in parallel and returns clean JSON", async () => {
  const seed = Buffer.alloc(32, 0x99);
  const wallet = deriveHdMlDsa44Account(seed, 0);
  const walletKey = new PublicKey(wallet.address);
  const peer = Keypair.generate().publicKey;
  const mintSpl = Keypair.generate().publicKey;
  const mint2022 = Keypair.generate().publicKey;
  const creatorVault = deriveCreatorVaultPda(AMM_PID, walletKey);

  const snsMap = makeNameAccounts("nyx", walletKey, walletKey, {
    4: "@nyx_pq", // X
    9: "Post-quantum builder", // Bio
  });

  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const incomingStreamData = encodeStreamAccount({
    sender: peer,
    recipient: walletKey,
    streamId: 10n,
    startTime: nowSec - 100n,
    cliffTime: 0n,
    cliffAmount: 0n,
    periodSeconds: 10n,
    amountPerPeriod: 100_000_000n,
    depositedAmount: 2_000_000_000n,
    withdrawnAmount: 200_000_000n,
    status: STREAM_STATUS.ACTIVE,
    name: "grant",
  });
  const outgoingStreamData = encodeStreamAccount({
    sender: walletKey,
    recipient: peer,
    streamId: 11n,
    startTime: nowSec - 50n,
    cliffTime: 0n,
    cliffAmount: 0n,
    periodSeconds: 10n,
    amountPerPeriod: 50_000_000n,
    depositedAmount: 500_000_000n,
    withdrawnAmount: 0n,
    status: STREAM_STATUS.ACTIVE,
    name: "payroll",
  });

  const msPda = Keypair.generate().publicKey;
  const otherMsPda = Keypair.generate().publicKey;
  const msData = makeMultisigData({
    creator: peer,
    members: [
      { key: peer, permissions: PERM_ALL },
      { key: walletKey, permissions: PERM_ALL },
    ],
    threshold: 2,
    txIndex: 7n,
  });
  const otherMsData = makeMultisigData({
    creator: peer,
    members: [{ key: peer, permissions: PERM_ALL }],
    threshold: 1,
    txIndex: 1n,
  });

  const mockRpc = {
    async getBalance(pubkey) {
      const k = pubkey.toBase58();
      if (k === wallet.address) return 12_500_000_000;
      if (k === creatorVault.toBase58()) return 3_200_000_000;
      return 0;
    },
    async getTokenAccountsByOwner(_owner, { programId }) {
      if (programId.equals(TOKEN_PROGRAM_ID)) {
        return {
          value: [
            {
              pubkey: Keypair.generate().publicKey,
              account: {
                data: {
                  parsed: {
                    info: {
                      mint: mintSpl.toBase58(),
                      owner: wallet.address,
                      tokenAmount: { amount: "42000000", decimals: 6, uiAmountString: "42" },
                    },
                  },
                },
              },
            },
          ],
        };
      }
      if (programId.equals(TOKEN_2022_PROGRAM_ID)) {
        return {
          value: [
            {
              pubkey: Keypair.generate().publicKey,
              account: { data: makeRawSplAccount(mint2022, walletKey, 999_000n) },
            },
          ],
        };
      }
      return { value: [] };
    },
    async getMultipleAccountsInfo(keys) {
      return keys.map((k) => snsMap.get(k.toBase58()) ?? null);
    },
    async getProgramAccounts(pid, { filters }) {
      if (pid.equals(ESCROW_PID)) {
        assert.equal(filters[0].memcmp.bytes, base58Encode(STREAM_DISCRIMINATOR));
        if (filters[1].memcmp.offset === STREAM_OFFSET_SENDER) {
          return [{ pubkey: Keypair.generate().publicKey, account: { data: outgoingStreamData } }];
        }
        if (filters[1].memcmp.offset === STREAM_OFFSET_RECIPIENT) {
          return [{ pubkey: Keypair.generate().publicKey, account: { data: incomingStreamData } }];
        }
      }
      if (pid.equals(SQUADS_PID)) {
        return [
          { pubkey: msPda, account: { data: msData } },
          { pubkey: otherMsPda, account: { data: otherMsData } },
        ];
      }
      return [];
    },
  };

  const p = await getUnifiedPqPortfolio(mockRpc, wallet.address, {
    namesProgramId: NAMES_PID.toBase58(),
    escrowProgramId: ESCROW_PID.toBase58(),
    squadsProgramId: SQUADS_PID.toBase58(),
    ammProgramId: AMM_PID.toBase58(),
  });

  // Must serialize cleanly (no raw BigInts)
  assert.doesNotThrow(() => JSON.stringify(p));

  assert.equal(p.address, wallet.address);
  assert.equal(p.nativeBalance.symbol, "PQSOL");
  assert.equal(p.nativeBalance.lamports, "12500000000");
  assert.equal(p.nativeBalance.pqsol, 12.5);
  assert.equal(p.tokenCount, 2);
  assert.equal(p.tokens[0].program, "spl-token");
  assert.equal(p.tokens[0].uiAmountString, "42");
  assert.equal(p.tokens[1].program, "token-2022");
  assert.equal(p.tokens[1].amount, "999000");
  assert.equal(p.sns.primaryHandle, "nyx.pq");
  assert.equal(p.sns.profile.records.X, "@nyx_pq");
  assert.equal(p.sns.profile.records.Bio, "Post-quantum builder");
  assert.equal(p.streams.senderCount, 1);
  assert.equal(p.streams.recipientCount, 1);
  assert.equal(p.streams.activeCount, 2);
  assert.ok(BigInt(p.streams.totalWithdrawableLamports) >= 800_000_000n);
  assert.equal(p.squads.membershipCount, 1);
  assert.equal(p.squads.multisigs[0].multisig, msPda.toBase58());
  assert.equal(p.squads.multisigs[0].threshold, 2);
  assert.equal(p.creatorFees.creatorVaultPda, creatorVault.toBase58());
  assert.equal(p.creatorFees.accruedLamports, "3200000000");
  assert.equal(p.creatorFees.accruedPqsol, 3.2);
});

test("getUnifiedPqPortfolio tolerates missing/failing optional programs gracefully", async () => {
  const wallet = Keypair.generate().publicKey.toBase58();
  const flakyRpc = {
    async getBalance() {
      return 5_000_000_000;
    },
    async getTokenAccountsByOwner() {
      throw new Error("token index unavailable");
    },
    async getMultipleAccountsInfo() {
      throw new Error("names program not deployed");
    },
    async getProgramAccounts() {
      throw new Error("getProgramAccounts disabled on Agave 5");
    },
  };

  const p = await getUnifiedPqPortfolio(flakyRpc, wallet, {
    namesProgramId: NAMES_PID.toBase58(),
    escrowProgramId: ESCROW_PID.toBase58(),
    squadsProgramId: SQUADS_PID.toBase58(),
    ammProgramId: "",
  });

  assert.equal(p.nativeBalance.lamports, "5000000000");
  assert.equal(p.tokenCount, 0);
  assert.equal(p.sns.primaryHandle, null);
  assert.equal(p.streams.activeCount, 0);
  assert.equal(p.squads.membershipCount, 0);
  assert.equal(p.creatorFees.configured, false);
  assert.equal(p.creatorFees.accruedLamports, "0");
});

test("Express router serves /api/wallet/portfolio/:address and /api/wallet/hd-spec", async () => {
  const wallet = deriveHdMlDsa44Account(Buffer.alloc(32, 0xaa), 2).address;
  const mockRpc = {
    async getBalance() {
      return 9_000_000_000;
    },
    async getTokenAccountsByOwner() {
      return { value: [] };
    },
  };

  const srv = await startServer(
    createPqWalletRouter({
      rpc: mockRpc,
      programIds: {
        namesProgramId: "",
        escrowProgramId: "",
        squadsProgramId: "",
        ammProgramId: "",
      },
    }),
  );
  try {
    const portRes = await fetch(`${srv.url}/api/wallet/portfolio/${wallet}`);
    assert.equal(portRes.status, 200);
    const portJson = await portRes.json();
    assert.equal(portJson.address, wallet);
    assert.equal(portJson.nativeBalance.pqsol, 9);

    assert.equal((await fetch(`${srv.url}/api/wallet/portfolio/bad-address`)).status, 400);

    const specRes = await fetch(`${srv.url}/api/wallet/hd-spec`);
    assert.equal(specRes.status, 200);
    const specJson = await specRes.json();
    assert.equal(specJson.pathTemplate, "m/759'/501'/{accountIndex}'");
    assert.equal(specJson.domainSeparator, "pqsol-hd-mldsa44-v1");
    assert.equal(specJson.keySizes.publicKeyBytes, 1312);
    assert.equal(specJson.keySizes.typedSignatureBytes, 3734);
    assert.equal(specJson.migrationCompanion.scheme, "ed25519");
    assert.equal(specJson.migrationCompanion.pathTemplate, "m/44'/501'/{accountIndex}'/0'");
  } finally {
    await srv.close();
  }
});

test("POST /api/wallet/simulate-preview returns Phantom-style pre-sign preview with exact balance diff & warnings", async () => {
  const signer = deriveMlDsa44Keypair(Buffer.alloc(32, 0xb1));
  const recipient = Keypair.generate().publicKey;
  const blockhash = base58Encode(Buffer.alloc(32, 0x33));

  const signedV2 = buildSignedV2Transaction({
    feePayer: signer.address,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({
        fromPubkey: signer.address,
        toPubkey: recipient,
        lamports: 15_000_000_000,
      }),
    ],
    signers: [signer],
  });
  const wireBase64 = Buffer.from(signedV2.wireBytes).toString("base64");

  const mockRpc = {
    async getMultipleAccountsInfo(keys) {
      return keys.map((k) => {
        if (k.equals(signer.address)) return { lamports: 20_000_000_000 };
        if (k.equals(recipient)) return { lamports: 1_000_000_000 };
        return { lamports: 0 };
      });
    },
    async simulateTransaction(_b64, opts) {
      assert.equal(opts.encoding, "base64");
      assert.equal(opts.replaceRecentBlockhash, true);
      const accounts = opts.accounts.addresses.map((addr) => {
        if (addr === signer.address.toBase58()) return { lamports: 4_999_995_000 };
        if (addr === recipient.toBase58()) return { lamports: 16_000_000_000 };
        return { lamports: 0 };
      });
      return {
        value: {
          err: null,
          unitsConsumed: 450,
          logs: ["Program 11111111111111111111111111111111 invoke [1]", "Program 11111111111111111111111111111111 success"],
          accounts,
        },
      };
    },
  };

  const srv = await startServer(createPqWalletRouter({ rpc: mockRpc }));
  try {
    // Valid V2 ML-DSA-44 preview
    const res = await fetch(`${srv.url}/api/wallet/simulate-preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        wireBase64,
        feePayer: signer.address.toBase58(),
        trackedAccounts: [recipient.toBase58()],
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.err, null);
    assert.equal(json.wireBytes, signedV2.wireBytes.length);
    assert.equal(json.shredsUsed, Math.ceil(signedV2.wireBytes.length / 1228));
    assert.equal(json.fitsV2Cap, true);
    assert.equal(json.mlDsaSigners, 1);
    assert.equal(json.computeUnits, 450);
    assert.equal(json.logs.length, 2);

    const fpDiff = json.balanceChanges.find((b) => b.address === signer.address.toBase58());
    const recDiff = json.balanceChanges.find((b) => b.address === recipient.toBase58());
    assert.deepEqual(fpDiff, {
      address: signer.address.toBase58(),
      beforeLamports: "20000000000",
      afterLamports: "4999995000",
      deltaLamports: "-15000005000",
    });
    assert.deepEqual(recDiff, {
      address: recipient.toBase58(),
      beforeLamports: "1000000000",
      afterLamports: "16000000000",
      deltaLamports: "15000000000",
    });
    assert.equal(json.programsTouched[0].program, "System");
    assert.ok(json.warnings.some((w) => w.includes("Large outbound balance change")));

    // V0 VersionedTransaction wire bytes also supported
    const kp = Keypair.generate();
    const v0Msg = new TransactionMessage({
      payerKey: kp.publicKey,
      recentBlockhash: blockhash,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: kp.publicKey,
          toPubkey: recipient,
          lamports: 1_000,
        }),
      ],
    }).compileToV0Message();
    const v0Tx = new VersionedTransaction(v0Msg);
    v0Tx.sign([kp]);
    const v0Res = await fetch(`${srv.url}/api/wallet/simulate-preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        wireBase64: Buffer.from(v0Tx.serialize()).toString("base64"),
      }),
    });
    assert.equal(v0Res.status, 200);
    const v0Json = await v0Res.json();
    assert.equal(v0Json.mlDsaSigners, 0);
    assert.equal(v0Json.fitsV2Cap, true);

    // Missing wireBase64 -> 400
    const badRes = await fetch(`${srv.url}/api/wallet/simulate-preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(badRes.status, 400);
  } finally {
    await srv.close();
  }
});

test("GET /api/wallet/provider-sdk.js serves zero-dependency window.pqsol SDK with events", async () => {
  const srv = await startServer(createPqWalletRouter({ rpc: {} }));
  try {
    const res = await fetch(`${srv.url}/api/wallet/provider-sdk.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /application\/javascript/);
    const code = await res.text();

    // Execute inside isolated browser-like VM sandbox
    const fakeWindow = {
      __pqsolBridge: {
        connect: async () => ({ publicKey: "PQADDR111", accounts: ["PQADDR111"] }),
        disconnect: async () => {},
        getAccounts: async () => ["PQADDR111"],
        signTransaction: async (tx) => ({ signed: tx }),
        signAndSendTransaction: async (tx) => ({ signature: "SIG111", tx }),
        signMessage: async (msg) => ({ signature: `MSG:${msg}` }),
      },
      dispatchEvent() {},
      CustomEvent: class CustomEvent {
        constructor(name, init) {
          this.name = name;
          this.detail = init?.detail;
        }
      },
    };
    fakeWindow.window = fakeWindow;
    vm.runInNewContext(code, fakeWindow);

    const pqsol = fakeWindow.pqsol;
    assert.ok(pqsol);
    assert.equal(pqsol.isPQSol, true);

    const seenEvents = [];
    pqsol.on("accountChanged", (pk) => seenEvents.push(pk));

    const connected = await pqsol.connect();
    assert.equal(connected.publicKey, "PQADDR111");
    assert.equal(pqsol.isConnected, true);
    assert.deepEqual(await pqsol.getAccounts(), ["PQADDR111"]);
    assert.deepEqual(await pqsol.signTransaction("tx1"), { signed: "tx1" });
    assert.deepEqual(await pqsol.signAndSendTransaction("tx2"), { signature: "SIG111", tx: "tx2" });
    assert.deepEqual(await pqsol.signMessage("hello"), { signature: "MSG:hello" });
    assert.equal(typeof pqsol.simulatePreview, "function");

    await pqsol.disconnect();
    assert.equal(pqsol.isConnected, false);
    assert.deepEqual(seenEvents, ["PQADDR111", null]);

    // M4: infers default apiBase origin from document.currentScript.src for external dApps
    let capturedUrl = null;
    const crossOriginWindow = {
      document: { currentScript: { src: "https://pqsol.xyz/api/wallet/provider-sdk.js" } },
      URL,
      fetch: async (url) => {
        capturedUrl = url;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
      dispatchEvent() {},
    };
    crossOriginWindow.window = crossOriginWindow;
    vm.runInNewContext(code, crossOriginWindow);
    await crossOriginWindow.pqsol.simulatePreview({ wireBase64: "AA==" });
    assert.equal(capturedUrl, "https://pqsol.xyz/api/wallet/simulate-preview");
  } finally {
    await srv.close();
  }
});
