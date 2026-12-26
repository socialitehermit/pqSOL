import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import {
  EDGENET_RPC_URL,
  EXPLORER_CACHE_TTL_MS,
  RPC_STATUS_TIMEOUT_MS,
  RPC_TIMEOUT_MS,
} from "./config.js";
import { createConnection, httpError, toPublicKey } from "./util.js";
import { base58Decode } from "./pq.js";
import {
  getArchiveCursor,
  getDb,
  getPqTxArchive,
  getTxArchive,
  listAddressTxArchive,
  listPqTxArchive,
  listRecentTxArchive,
  setArchiveCursor,
  upsertPqTxArchive,
  upsertTxArchive,
} from "./db.js";

/*
 * Explorer service backed by the local PQSOL L1 validator RPC with short
 * caching and graceful offline fallbacks.
 *
 * Agave 5 Transaction V2 (SIMD-0385 + SIMD-0759) transactions carry a variable
 * typed signature and use a 64-char lowercase hex BLAKE3 message hash as their
 * transaction ID. @solana/web3.js v1 cannot deserialize `version: 2` response
 * payloads, so transaction/block lookups go through raw JSON-RPC and pass
 * `maxSupportedTransactionVersion: 2`.
 */

const TX_SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const TX_HEX_ID_PATTERN = /^[0-9a-f]{64}$/i;
const MAX_SUPPORTED_TX_VERSION = 2;
const MAX_CACHE_ENTRIES = 5_000;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/** Returns a JSON number when safe, otherwise an exact base-10 string. */
function safeIntegerJSON(value) {
  if (value === null || value === undefined) return value;
  let big;
  if (typeof value === "bigint") {
    big = value;
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) return value;
    big = BigInt(Math.trunc(value));
  } else if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    big = BigInt(value.trim());
  } else {
    return value;
  }
  if (big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT) return Number(big);
  return big.toString();
}

export function isValidTxLookup(value) {
  return (
    typeof value === "string" &&
    (TX_SIG_PATTERN.test(value) || TX_HEX_ID_PATTERN.test(value))
  );
}

function normalizeTxLookup(value) {
  return TX_HEX_ID_PATTERN.test(value) ? value.toLowerCase() : value;
}

function keyToBase58(key) {
  if (typeof key === "string") return key;
  if (key && typeof key.toBase58 === "function") return key.toBase58();
  return String(key ?? "");
}

function decodeInstructionData(data) {
  if (typeof data !== "string") {
    if (
      data &&
      typeof data === "object" &&
      data.type === "Buffer" &&
      Array.isArray(data.data)
    ) {
      return Buffer.from(data.data).toString("base64");
    }
    return Buffer.from(data ?? []).toString("base64");
  }
  try {
    return Buffer.from(base58Decode(data)).toString("base64");
  } catch {
    // Some RPC encoders already return base64; keep it untouched.
    return data;
  }
}

function extractTransactionParts(tx) {
  const message = tx?.transaction?.message ?? tx?.message ?? {};
  const staticKeys = message.staticAccountKeys ?? message.accountKeys ?? [];
  const loaded = tx?.meta?.loadedAddresses ?? {};
  const keys = [
    ...staticKeys,
    ...(loaded.writable ?? []),
    ...(loaded.readonly ?? []),
  ];
  const accounts = keys.map(keyToBase58);
  const signerCount = Number(message.header?.numRequiredSignatures ?? 0);
  let instructions = [];

  if (Array.isArray(message.compiledInstructions)) {
    instructions = message.compiledInstructions.map((ix) => ({
      programId: keyToBase58(keys[ix.programIdIndex]),
      accounts: (ix.accountKeyIndexes ?? []).map((index) =>
        keyToBase58(keys[index]),
      ),
      data: Buffer.from(ix.data ?? []).toString("base64"),
    }));
  } else {
    const rawIxs = Array.isArray(message.instructions)
      ? message.instructions
      : [];
    instructions = rawIxs.map((ix) => {
      const programIndex = ix.programIdIndex ?? ix.programIndex;
      const accountIndexes = ix.accounts ?? ix.accountKeyIndexes ?? [];
      const programId =
        typeof programIndex === "number"
          ? accounts[programIndex] ?? null
          : ix.programId
            ? keyToBase58(ix.programId)
            : null;
      return {
        programId,
        accounts: accountIndexes
          .map((index) => accounts[Number(index)] ?? null)
          .filter((value) => value !== null),
        data: decodeInstructionData(ix.data),
      };
    });
  }

  return {
    accounts,
    signers: accounts.slice(0, signerCount),
    instructions,
  };
}

export function createExplorerService(options = {}) {
  const rpcUrl = options.rpcUrl ?? EDGENET_RPC_URL;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const statusTimeoutMs = options.statusTimeoutMs ?? RPC_STATUS_TIMEOUT_MS;
  const ttl = options.cacheTtlMs ?? EXPLORER_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const getKnownMints = options.getKnownMints ?? null;
  const onTransactionArchived =
    typeof options.onTransactionArchived === "function"
      ? options.onTransactionArchived
      : null;
  let connection = options.connection ?? null;
  const cache = new Map();
  const inFlight = new Map();
  const dbHandle = () => options.db ?? getDb();

  function archivedRecentTransactions(limit = 25) {
    try {
      return listRecentTxArchive(limit, dbHandle()).map((row) => ({
        signature: row.signature,
        slot: row.slot,
        blockTime: row.blockTime,
        err: row.summary?.err ?? null,
        archived: true,
      }));
    } catch {
      return [];
    }
  }

  function mergeRecentTransactions(live, limit = 25) {
    const merged = [];
    const seen = new Set();
    for (const entry of [...(live ?? []), ...archivedRecentTransactions(limit)]) {
      if (!entry?.signature || seen.has(entry.signature)) continue;
      seen.add(entry.signature);
      merged.push(entry);
    }
    merged.sort((a, b) => (b.slot ?? -1) - (a.slot ?? -1));
    return merged.slice(0, limit);
  }

  function archivedAddressSignatures(address, limit = 25) {
    try {
      return listAddressTxArchive(address, limit, dbHandle()).map((row) => {
        const isPostQuantum =
          Boolean(row.isPostQuantum) ||
          TX_HEX_ID_PATTERN.test(row.signature ?? "");
        return {
          signature: row.signature,
          slot: row.slot ?? null,
          blockTime: row.blockTime ?? null,
          err: row.err ?? row.summary?.err ?? null,
          confirmationStatus: "finalized",
          version: isPostQuantum ? 2 : "legacy",
          isPostQuantum,
          archived: true,
        };
      });
    } catch {
      return [];
    }
  }

  function mergeAddressSignatures(live, archived, limit = 25) {
    const merged = [];
    const seen = new Set();
    for (const entry of [...(live ?? []), ...(archived ?? [])]) {
      if (!entry?.signature || seen.has(entry.signature)) continue;
      seen.add(entry.signature);
      merged.push(entry);
    }
    merged.sort((a, b) => (b.slot ?? -1) - (a.slot ?? -1));
    return merged.slice(0, limit);
  }

  function cacheSet(key, value, ttlMs) {
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, { value, expiresAt: now() + ttlMs });
  }

  async function rpcRaw(method, params) {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(rpcTimeoutMs),
    });
    if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
    const body = await res.json();
    if (body?.error) throw new Error(body.error.message || "RPC error");
    return body?.result ?? null;
  }

  function getConnection() {
    if (!connection) {
      connection = createConnection(options.rpcUrl ?? EDGENET_RPC_URL, {
        commitment: "confirmed",
        timeoutMs: rpcTimeoutMs,
      });
    }
    return connection;
  }

  function cached(key, fn, customTtl = ttl) {
    const entry = cache.get(key);
    if (entry && entry.expiresAt > now()) return Promise.resolve(entry.value);
    const pending = inFlight.get(key);
    if (pending) return pending;
    const promise = Promise.resolve()
      .then(fn)
      .then((value) => {
        cacheSet(key, value, customTtl);
        return value;
      })
      .finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
    inFlight.set(key, promise);
    return promise;
  }

  async function getRecent() {
    return cached("recent", async () => {
      const conn = getConnection();
      let slot;
      let blockHeight;
      try {
        [slot, blockHeight] = await Promise.all([
          conn.getSlot("confirmed"),
          conn.getBlockHeight("confirmed"),
        ]);
      } catch {
        return {
          slot: null,
          blockHeight: null,
          recentBlocks: [],
          recentTransactions: archivedRecentTransactions(25),
        };
      }
      const recentBlocks = [];
      const recentTransactions = [];
      try {
        let slots = [];
        if (typeof conn.getBlocks === "function" && Number.isSafeInteger(slot)) {
          slots = await conn.getBlocks(
            Math.max(0, slot - 16),
            slot,
            "confirmed",
          );
        }
        if (!Array.isArray(slots) || !slots.length) {
          slots = Number.isSafeInteger(slot) ? [slot] : [];
        }
        const tail = slots.slice(-5).reverse();
        for (const blockSlot of tail) {
          try {
            let block = null;
            if (options.connection && typeof conn.getBlock === "function") {
              try {
                block = await conn.getBlock(blockSlot, {
                  commitment: "confirmed",
                  transactionDetails: "signatures",
                  rewards: false,
                  maxSupportedTransactionVersion: MAX_SUPPORTED_TX_VERSION,
                });
              } catch {
                block = null;
              }
            }
            if (!block) {
              // Raw JSON-RPC avoids @solana/web3.js v1 struct errors for
              // transactionDetails === "signatures" and `version: 2` blocks.
              block = await rpcRaw("getBlock", [
                blockSlot,
                {
                  commitment: "confirmed",
                  transactionDetails: "signatures",
                  rewards: false,
                  maxSupportedTransactionVersion: MAX_SUPPORTED_TX_VERSION,
                },
              ]);
            }
            if (!block) continue;
            const signatures = Array.isArray(block.signatures)
              ? block.signatures.slice(0, 20)
              : [];
            const blockTime =
              typeof block.blockTime === "number" ? block.blockTime : null;
            recentBlocks.push({
              slot: blockSlot,
              blockhash: block.blockhash ?? null,
              previousBlockhash: block.previousBlockhash ?? null,
              parentSlot: block.parentSlot ?? null,
              blockTime,
              transactionCount: signatures.length,
              signatures: signatures.slice(0, 10),
            });
            for (const signature of signatures) {
              if (recentTransactions.length >= 25) break;
              if (!recentTransactions.some((tx) => tx.signature === signature)) {
                recentTransactions.push({
                  signature,
                  slot: blockSlot,
                  blockTime,
                  err: null,
                });
              }
            }
          } catch {
            /* skip unavailable block */
          }
        }
      } catch {
        /* leave recentBlocks empty */
      }
      return {
        slot: Number.isSafeInteger(slot) ? slot : null,
        blockHeight: Number.isSafeInteger(blockHeight) ? blockHeight : null,
        recentBlocks,
        recentTransactions: mergeRecentTransactions(recentTransactions, 25),
      };
    }, Math.min(ttl, 3000));
  }

  let epochScheduleCache = null;
  async function getSlotsPerEpoch() {
    if (epochScheduleCache) return epochScheduleCache;
    try {
      const sched = await rpcRaw("getEpochSchedule", []);
      if (sched && Number.isSafeInteger(Number(sched.slotsPerEpoch)) && Number(sched.slotsPerEpoch) > 0) {
        epochScheduleCache = {
          slotsPerEpoch: Number(sched.slotsPerEpoch),
          firstNormalEpoch: Number(sched.firstNormalEpoch || 0),
          firstNormalSlot: Number(sched.firstNormalSlot || 0),
        };
        return epochScheduleCache;
      }
    } catch {}
    return { slotsPerEpoch: 8192, firstNormalEpoch: 0, firstNormalSlot: 0 };
  }

  async function lookupSlotLeader(slot, rewards) {
    if (Array.isArray(rewards)) {
      const feeReward = rewards.find((r) => r && r.pubkey && String(r.rewardType || "").toLowerCase() === "fee");
      if (feeReward?.pubkey) return String(feeReward.pubkey);
    }
    try {
      const leaders = await rpcRaw("getSlotLeaders", [slot, 1]);
      if (Array.isArray(leaders) && typeof leaders[0] === "string" && leaders[0]) {
        return leaders[0];
      }
    } catch {}
    return null;
  }

  function recentActiveSlots(limit = 4, excludeSlot = null) {
    const out = [];
    const seen = new Set(excludeSlot != null ? [Number(excludeSlot)] : []);
    try {
      const d = getDb();
      if (!d) return out;
      const pq = d
        .prepare("SELECT slot, COUNT(*) AS cnt FROM pq_tx_archive GROUP BY slot ORDER BY slot DESC LIMIT ?")
        .all(limit);
      for (const r of pq) {
        const s = Number(r.slot);
        if (!Number.isSafeInteger(s) || seen.has(s)) continue;
        seen.add(s);
        out.push({ slot: s, count: Number(r.cnt) || 1, v2: true });
      }
      if (out.length < limit) {
        const rows = d
          .prepare("SELECT slot, COUNT(*) AS cnt, MAX(is_post_quantum) AS has_pq FROM tx_archive GROUP BY slot ORDER BY slot DESC LIMIT ?")
          .all(limit * 2);
        for (const r of rows) {
          if (out.length >= limit) break;
          const s = Number(r.slot);
          if (!Number.isSafeInteger(s) || seen.has(s)) continue;
          seen.add(s);
          out.push({ slot: s, count: Number(r.cnt) || 1, v2: Boolean(r.has_pq) });
        }
      }
    } catch {}
    return out;
  }

  async function getBlock(slotInput) {
    const raw = String(slotInput ?? "").trim();
    if (!/^\d{1,12}$/.test(raw)) {
      throw httpError(400, "Invalid slot number.");
    }
    const slot = Number(raw);
    if (!Number.isSafeInteger(slot) || slot < 0) {
      throw httpError(400, "Invalid slot number.");
    }
    return cached(
      `block:${slot}`,
      async () => {
        const sched = await getSlotsPerEpoch();
        const epoch =
          slot >= sched.firstNormalSlot
            ? sched.firstNormalEpoch + Math.floor((slot - sched.firstNormalSlot) / sched.slotsPerEpoch)
            : 0;
        const slotInEpoch =
          slot >= sched.firstNormalSlot
            ? (slot - sched.firstNormalSlot) % sched.slotsPerEpoch
            : slot;

        let block = null;
        let rpcErr = null;
        try {
          block = await rpcRaw("getBlock", [
            slot,
            {
              encoding: "json",
              commitment: "confirmed",
              transactionDetails: "full",
              rewards: true,
              maxSupportedTransactionVersion: MAX_SUPPORTED_TX_VERSION,
            },
          ]);
        } catch (err) {
          rpcErr = err;
          block = null;
        }
        if (block) {
          const rawTxs = Array.isArray(block.transactions) ? block.transactions : [];
          const rawRewards = Array.isArray(block.rewards) ? block.rewards : [];
          const transactions = [];
          const programCounts = new Map();
          let v2Count = 0;
          let successCount = 0;
          let failedCount = 0;
          let totalFeeLamports = 0n;
          let totalComputeUnits = 0n;

          for (const item of rawTxs) {
            const sig =
              item?.transaction?.signatures?.[0] ??
              item?.signature ??
              "";
            if (!sig) continue;
            const version = item?.version ?? "legacy";
            const isPostQuantum = version === 2 || TX_HEX_ID_PATTERN.test(sig);
            if (isPostQuantum) v2Count += 1;
            const failed = Boolean(item?.meta?.err);
            if (failed) failedCount += 1;
            else successCount += 1;
            const fee = item?.meta?.fee !== undefined && item?.meta?.fee !== null ? BigInt(item.meta.fee) : 0n;
            totalFeeLamports += fee;
            const cu = item?.meta?.computeUnitsConsumed !== undefined && item?.meta?.computeUnitsConsumed !== null
              ? BigInt(item.meta.computeUnitsConsumed)
              : null;
            if (cu !== null) totalComputeUnits += cu;

            const msg = item?.transaction?.message ?? {};
            const staticKeys = msg.accountKeys ?? msg.staticAccountKeys ?? [];
            const loaded = item?.meta?.loadedAddresses ?? {};
            const allKeys = [
              ...staticKeys,
              ...(Array.isArray(loaded.writable) ? loaded.writable : []),
              ...(Array.isArray(loaded.readonly) ? loaded.readonly : []),
            ].map(keyToBase58);
            const signer = allKeys[0] || "";
            const ixs = msg.instructions ?? msg.compiledInstructions ?? [];
            const txPrograms = [];
            for (const ix of ixs) {
              const pIdx = ix?.programIdIndex;
              const prog = typeof pIdx === "number" && allKeys[pIdx] ? allKeys[pIdx] : "";
              if (prog) {
                if (!txPrograms.includes(prog)) txPrograms.push(prog);
                programCounts.set(prog, (programCounts.get(prog) || 0) + 1);
              }
            }

            transactions.push({
              signature: sig,
              version,
              isPostQuantum,
              status: failed ? "failed" : "success",
              err: item?.meta?.err ?? null,
              feeLamports: item?.meta?.fee !== undefined ? safeIntegerJSON(item.meta.fee) : null,
              computeUnits: cu !== null ? safeIntegerJSON(cu) : null,
              instructionCount: ixs.length,
              programs: txPrograms,
              signer,
            });
          }

          let totalRewardLamports = 0n;
          const rewards = rawRewards.map((r) => {
            const lamports = r?.lamports !== undefined && r?.lamports !== null ? BigInt(r.lamports) : 0n;
            totalRewardLamports += lamports;
            return {
              pubkey: String(r?.pubkey || ""),
              lamports: safeIntegerJSON(lamports),
              postBalance: r?.postBalance !== undefined && r?.postBalance !== null ? safeIntegerJSON(r.postBalance) : null,
              rewardType: r?.rewardType || "Fee",
              commission: r?.commission ?? null,
            };
          });

          const leader = await lookupSlotLeader(slot, rawRewards);
          const programs = [...programCounts.entries()]
            .map(([programId, invocations]) => ({ programId, invocations }))
            .sort((a, b) => b.invocations - a.invocations);
          const activeSlots = transactions.length === 0 ? recentActiveSlots(4, slot) : [];

          return {
            slot,
            epoch,
            slotInEpoch,
            slotsPerEpoch: sched.slotsPerEpoch,
            leader,
            blockHeight:
              block.blockHeight !== undefined && block.blockHeight !== null
                ? safeIntegerJSON(block.blockHeight)
                : null,
            blockhash: block.blockhash ?? null,
            previousBlockhash: block.previousBlockhash ?? null,
            parentSlot:
              block.parentSlot !== undefined && block.parentSlot !== null
                ? safeIntegerJSON(block.parentSlot)
                : null,
            blockTime: typeof block.blockTime === "number" ? block.blockTime : null,
            transactionCount: transactions.length,
            successCount,
            failedCount,
            v2Count,
            totalFeeLamports: safeIntegerJSON(totalFeeLamports),
            totalRewardLamports: safeIntegerJSON(totalRewardLamports),
            totalComputeUnits: safeIntegerJSON(totalComputeUnits),
            rewards,
            programs,
            transactions,
            activeSlots,
            pruned: false,
            skipped: false,
          };
        }

        // Fallback to SQLite tx_archive + pq_tx_archive for pruned historical slots (e.g. slot 165).
        const archived = [];
        const seen = new Set();
        const programCounts = new Map();
        let archivedTime = null;
        let totalFeeLamports = 0n;
        try {
          const d = getDb();
          if (d) {
            const pqRows = d
              .prepare("SELECT txid, block_time, wire_bytes, summary_json FROM pq_tx_archive WHERE slot = ? ORDER BY txid")
              .all(slot);
            for (const row of pqRows) {
              if (!row?.txid || seen.has(row.txid)) continue;
              seen.add(row.txid);
              if (archivedTime === null && typeof row.block_time === "number") archivedTime = row.block_time;
              let signer = "";
              let feeLamports = 100_000_000;
              let txPrograms = [];
              let ixCount = 0;
              try {
                const parsed = row.summary_json ? JSON.parse(row.summary_json) : null;
                signer = parsed?.signers?.[0] || parsed?.accountKeys?.[0] || "";
                if (parsed?.fee !== undefined) feeLamports = safeIntegerJSON(parsed.fee);
                const ixs = Array.isArray(parsed?.instructions) ? parsed.instructions : [];
                ixCount = ixs.length;
                for (const ix of ixs) {
                  const prog = ix?.programId ? String(ix.programId) : "";
                  if (prog) {
                    if (!txPrograms.includes(prog)) txPrograms.push(prog);
                    programCounts.set(prog, (programCounts.get(prog) || 0) + 1);
                  }
                }
              } catch {}
              totalFeeLamports += BigInt(feeLamports || 0);
              archived.push({
                signature: row.txid,
                version: 2,
                isPostQuantum: true,
                status: "success",
                err: null,
                feeLamports,
                computeUnits: null,
                instructionCount: ixCount,
                programs: txPrograms,
                signer,
                wireBytes: row.wire_bytes ?? null,
                archived: true,
              });
            }
            const txRows = d
              .prepare("SELECT signature, block_time, version, is_post_quantum, status, fee, summary_json FROM tx_archive WHERE slot = ? ORDER BY signature")
              .all(slot);
            for (const row of txRows) {
              if (!row?.signature || seen.has(row.signature)) continue;
              seen.add(row.signature);
              if (archivedTime === null && typeof row.block_time === "number") archivedTime = row.block_time;
              const isPq = Boolean(row.is_post_quantum) || TX_HEX_ID_PATTERN.test(row.signature);
              let signer = "";
              let txPrograms = [];
              let ixCount = 0;
              try {
                const parsed = row.summary_json ? JSON.parse(row.summary_json) : null;
                signer = parsed?.signers?.[0] || parsed?.accountKeys?.[0] || "";
                const ixs = Array.isArray(parsed?.instructions) ? parsed.instructions : [];
                ixCount = ixs.length;
                for (const ix of ixs) {
                  const prog = ix?.programId ? String(ix.programId) : "";
                  if (prog) {
                    if (!txPrograms.includes(prog)) txPrograms.push(prog);
                    programCounts.set(prog, (programCounts.get(prog) || 0) + 1);
                  }
                }
              } catch {}
              const feeVal = row.fee != null ? Number(row.fee) : 0;
              totalFeeLamports += BigInt(Math.max(0, Math.trunc(feeVal)));
              archived.push({
                signature: row.signature,
                version: isPq ? 2 : row.version || "legacy",
                isPostQuantum: isPq,
                status: row.status === "failed" ? "failed" : "success",
                err: row.status === "failed" ? true : null,
                feeLamports: row.fee != null ? safeIntegerJSON(row.fee) : null,
                computeUnits: null,
                instructionCount: ixCount,
                programs: txPrograms,
                signer,
                archived: true,
              });
            }
          }
        } catch {}

        let currentSlot = null;
        try {
          const s = await getConnection().getSlot("confirmed");
          if (Number.isSafeInteger(s)) currentSlot = s;
        } catch {}

        const msg = String(rpcErr?.message || "");
        const skipped = /skipped|missing in long-term storage/i.test(msg) && archived.length === 0;
        const future = currentSlot !== null && slot > currentSlot;
        const pruned = !future && (archived.length > 0 || /cleaned up|pruned|not available/i.test(msg) || (currentSlot !== null && currentSlot - slot > 500));
        const successCount = archived.filter((t) => t.status !== "failed").length;
        const failedCount = archived.length - successCount;
        const programs = [...programCounts.entries()]
          .map(([programId, invocations]) => ({ programId, invocations }))
          .sort((a, b) => b.invocations - a.invocations);

        return {
          slot,
          epoch,
          slotInEpoch,
          slotsPerEpoch: sched.slotsPerEpoch,
          leader: null,
          blockHeight: null,
          blockhash: null,
          previousBlockhash: null,
          parentSlot: slot > 0 ? slot - 1 : null,
          blockTime: archivedTime,
          transactionCount: archived.length,
          successCount,
          failedCount,
          v2Count: archived.filter((t) => t.isPostQuantum).length,
          totalFeeLamports: safeIntegerJSON(totalFeeLamports),
          totalRewardLamports: 0,
          totalComputeUnits: 0,
          rewards: [],
          programs,
          transactions: archived,
          activeSlots: archived.length === 0 ? recentActiveSlots(4, slot) : [],
          pruned,
          skipped: skipped && !pruned,
          future,
          currentSlot,
        };
      },
      10_000,
    );
  }

  async function getTransaction(sig) {
    if (!isValidTxLookup(sig)) {
      throw httpError(400, "invalid transaction signature");
    }
    const lookup = normalizeTxLookup(sig);
    return cached(`tx:${lookup}`, async () => {
      let tx = null;
      let rpcErr = null;
      try {
        // Raw JSON-RPC with version 2 support decodes both legacy and
        // ML-DSA-44 V2 transactions (web3.js v1 rejects `version: 2`).
        tx = await rpcRaw("getTransaction", [
          lookup,
          {
            commitment: "confirmed",
            maxSupportedTransactionVersion: MAX_SUPPORTED_TX_VERSION,
            encoding: "json",
          },
        ]);
      } catch (err) {
        rpcErr = err;
      }

      if (!tx) {
        const db = dbHandle();
        let archived = null;
        let pqArchived = null;
        try {
          archived = getTxArchive(lookup, db);
        } catch {
          archived = null;
        }
        if (TX_HEX_ID_PATTERN.test(lookup)) {
          try {
            pqArchived = getPqTxArchive(lookup, db);
          } catch {
            pqArchived = null;
          }
        }
        if (archived) {
          const summary = archived.summary ?? {};
          const isPostQuantum = Boolean(
            archived.isPostQuantum ?? summary.isPostQuantum,
          );
          let version = summary.version;
          if (version === undefined || version === null) {
            version = isPostQuantum
              ? 2
              : archived.version === "legacy"
                ? "legacy"
                : /^\d+$/.test(String(archived.version ?? ""))
                  ? Number(archived.version)
                  : (archived.version ?? null);
          }
          return {
            ...summary,
            signature: archived.signature,
            slot: archived.slot,
            blockTime: archived.blockTime,
            status: archived.status ?? summary.status,
            fee: summary.fee ?? archived.fee ?? 0,
            version,
            isPostQuantum,
            signatureScheme: isPostQuantum ? "ml-dsa-44" : "ed25519",
            ...(pqArchived
              ? {
                  wireBytes: pqArchived.wireBytes,
                  wireBase64: pqArchived.wireBase64,
                }
              : {}),
            archived: true,
          };
        }
        if (pqArchived) {
          return {
            ...pqArchived.summary,
            signature: pqArchived.txid,
            slot: pqArchived.slot,
            blockTime: pqArchived.blockTime,
            version: 2,
            isPostQuantum: true,
            signatureScheme: "ml-dsa-44",
            wireBytes: pqArchived.wireBytes,
            wireBase64: pqArchived.wireBase64,
            archived: true,
          };
        }
        if (rpcErr) throw httpError(503, `RPC unavailable: ${rpcErr?.message || "error"}`);
        throw httpError(404, "transaction not found");
      }

      let confirmationStatus = null;
      try {
        const statuses = await rpcRaw("getSignatureStatuses", [
          [lookup],
          { searchTransactionHistory: true },
        ]);
        confirmationStatus =
          statuses?.value?.[0]?.confirmationStatus ?? null;
      } catch {
        /* optional */
      }

      const rawVersion = tx.version ?? tx.transaction?.message?.version ?? null;
      const version =
        rawVersion === 2 || rawVersion === "2" ? 2 : rawVersion;
      const isPostQuantum = version === 2;
      const { accounts, signers, instructions } =
        extractTransactionParts(tx);
      const preBalances = (tx.meta?.preBalances ?? []).map(safeIntegerJSON);
      const postBalances = (tx.meta?.postBalances ?? []).map(safeIntegerJSON);

      let wireBase64 = null;
      let wireBytes = null;
      if (isPostQuantum) {
        try {
          const rawTx = await rpcRaw("getTransaction", [
            lookup,
            {
              commitment: "confirmed",
              maxSupportedTransactionVersion: MAX_SUPPORTED_TX_VERSION,
              encoding: "base64",
            },
          ]);
          const b64 = rawTx?.transaction?.[0];
          if (typeof b64 === "string" && b64.length > 0) {
            wireBase64 = b64;
            wireBytes = Buffer.from(b64, "base64").length;
          }
        } catch {
          /* optional */
        }
      }

      const summary = {
        signature: lookup,
        slot: tx.slot ?? null,
        blockTime: tx.blockTime ?? null,
        status: tx.meta?.err ? "failed" : "success",
        confirmationStatus,
        err: tx.meta?.err ?? null,
        fee: safeIntegerJSON(tx.meta?.fee ?? 0),
        feeEdge: Number(tx.meta?.fee ?? 0) / 1e9,
        version,
        isPostQuantum,
        signatureScheme: isPostQuantum ? "ml-dsa-44" : "ed25519",
        signers,
        accounts,
        instructions,
        logs: tx.meta?.logMessages ?? [],
        preBalances,
        postBalances,
        preEdgeBalances: preBalances.map((value) => value / 1e9),
        postEdgeBalances: postBalances.map((value) => value / 1e9),
        ...(wireBytes !== null ? { wireBytes, wireBase64 } : {}),
        archived: false,
      };

      const db = dbHandle();
      if (isPostQuantum && wireBase64 && wireBytes > 2420 && !tx.meta?.err) {
        try {
          const toStore = { ...summary };
          delete toStore.wireBase64;
          delete toStore.archived;
          upsertPqTxArchive(
            {
              txid: lookup,
              slot: summary.slot ?? 0,
              blockTime: summary.blockTime,
              wireBytes,
              wireBase64,
              summary: toStore,
            },
            db,
          );
        } catch {
          /* best effort archival */
        }
      }

      let archivedToDb = false;
      try {
        const archivedSummary = { ...summary };
        delete archivedSummary.wireBase64;
        delete archivedSummary.archived;
        archivedToDb = upsertTxArchive(
          {
            signature: lookup,
            slot: summary.slot ?? 0,
            blockTime: summary.blockTime,
            version: version === null || version === undefined ? null : String(version),
            isPostQuantum,
            status: summary.status,
            fee: tx.meta?.fee ?? summary.fee ?? 0,
            summary: archivedSummary,
            accounts,
          },
          db,
        );
      } catch {
        /* best effort archival */
      }

      if (archivedToDb && onTransactionArchived) {
        try {
          const maybePromise = onTransactionArchived(summary);
          if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch(() => {});
          }
        } catch {
          /* best effort hook */
        }
      }

      return summary;
    }, Math.min(ttl * 2, 10000));
  }

  async function getAddress(address) {
    const addressText =
      typeof address === "string"
        ? address.trim()
        : "";
    let pubkey;
    try {
      pubkey = toPublicKey(addressText, "address");
    } catch {
      throw httpError(400, "address must be a valid base58 public key");
    }
    const canonical = pubkey.toBase58();
    return cached(`addr:${canonical}`, async () => {
      const conn = getConnection();
      let balanceLamports;
      try {
        balanceLamports = await conn.getBalance(pubkey, "confirmed");
      } catch {
        return {
          address: canonical,
          balanceLamports: null,
          balanceEdge: null,
          isExecutable: null,
          owner: null,
          tokens: [],
          signatures: archivedAddressSignatures(canonical, 25),
        };
      }
      let isExecutable = false;
      let owner = null;
      try {
        const info = await conn.getAccountInfo(pubkey, "confirmed");
        if (info) {
          isExecutable = Boolean(info.executable);
          owner = info.owner ? info.owner.toBase58() : null;
        }
      } catch {
        /* best effort */
      }
      let tokens = [];
      let tokenFallback = false;
      try {
        const result =
          typeof conn.getParsedTokenAccountsByOwner === "function"
            ? await conn.getParsedTokenAccountsByOwner(pubkey, {
                programId: TOKEN_PROGRAM_ID,
              })
            : null;
        if (!result) tokenFallback = true;
        const value = result?.value ?? [];
        tokens = value
          .map((entry) => {
            const info = entry?.account?.data?.parsed?.info;
            if (!info) return null;
            const amount = info.tokenAmount ?? {};
            return {
              mint: info.mint,
              tokenAccount: entry.pubkey?.toBase58?.() ?? entry.pubkey ?? null,
              amount: amount.amount ?? "0",
              decimals: amount.decimals ?? 0,
              uiAmount: amount.uiAmount ?? null,
            };
          })
          .filter(Boolean);
      } catch {
        tokenFallback = true;
        tokens = [];
      }
      if (tokenFallback && typeof getKnownMints === "function") {
        try {
          const mints = await getKnownMints();
          const ammPidStr = resolveAmmProgramId();
          const ammPid = ammPidStr ? new PublicKey(ammPidStr) : null;
          const pqTokSeed = Buffer.from("pq-creator-tok", "utf8");
          const candidates = [];
          for (const m of mints) {
            const mintPk = new PublicKey(m);
            candidates.push({
              mint: m,
              acct: getAssociatedTokenAddressSync(mintPk, pubkey, true),
            });
            if (ammPid) {
              const [pqTok] = PublicKey.findProgramAddressSync(
                [pqTokSeed, pubkey.toBuffer(), mintPk.toBuffer()],
                ammPid,
              );
              candidates.push({ mint: m, acct: pqTok });
            }
          }
          for (let i = 0; i < candidates.length; i += 100) {
            const slice = candidates.slice(i, i + 100);
            const infos = await conn.getMultipleAccountsInfo(
              slice.map((c) => c.acct),
              "confirmed",
            );
            for (let j = 0; j < slice.length; j += 1) {
              const info = infos?.[j];
              if (!info?.data || info.data.length < 72) continue;
              if (info.owner && !info.owner.equals(TOKEN_PROGRAM_ID)) continue;
              const buf = Buffer.from(info.data);
              const rawAmount = buf.readBigUInt64LE(64);
              if (rawAmount === 0n) continue;
              tokens.push({
                mint: slice[j].mint,
                tokenAccount: slice[j].acct.toBase58(),
                amount: rawAmount.toString(),
                decimals: 6,
                uiAmount: Number(rawAmount) / 1e6,
              });
            }
          }
        } catch {
          /* best effort */
        }
      }
      let signatures = [];
      try {
        const result = await conn.getSignaturesForAddress(pubkey, {
          limit: 25,
          commitment: "confirmed",
        });
        signatures = (result ?? []).map((entry) => {
          const signature = entry.signature;
          const isPostQuantum = TX_HEX_ID_PATTERN.test(signature);
          return {
            signature,
            slot: entry.slot ?? null,
            blockTime: entry.blockTime ?? null,
            err: entry.err ?? null,
            confirmationStatus: entry.confirmationStatus ?? null,
            version: isPostQuantum ? 2 : "legacy",
            isPostQuantum,
          };
        });
      } catch {
        signatures = [];
      }
      signatures = mergeAddressSignatures(
        signatures,
        archivedAddressSignatures(canonical, 25),
        25,
      );
      const lamports = balanceLamports ?? 0;
      return {
        address: canonical,
        balanceLamports: safeIntegerJSON(lamports),
        balanceEdge: Number(lamports) / 1e9,
        isExecutable,
        owner,
        tokens,
        signatures,
      };
    }, Math.min(ttl * 2, 10000));
  }

  function listArchivedPqTransactions({ limit = 20 } = {}) {
    try {
      return listPqTxArchive({ limit, db: options.db ?? getDb() }).map((row) => ({
        txid: row.txid,
        slot: row.slot,
        blockTime: row.blockTime,
        wireBytes: row.wireBytes,
        status: row.summary?.status ?? "success",
        signers: row.summary?.signers ?? [],
        archivedAt: row.archivedAt,
      }));
    } catch {
      return [];
    }
  }

  async function syncPqArchive() {
    let archived = 0;
    try {
      const sigs = await rpcRaw("getSignaturesForAddress", [
        "11111111111111111111111111111111",
        { limit: 50, commitment: "finalized" },
      ]);
      const db = options.db ?? getDb();
      for (const entry of sigs || []) {
        if (entry?.err || !TX_HEX_ID_PATTERN.test(entry?.signature || "")) continue;
        const txid = entry.signature.toLowerCase();
        if (getPqTxArchive(txid, db)) continue;
        try {
          const res = await getTransaction(txid);
          if (res?.isPostQuantum && res?.wireBase64) archived += 1;
        } catch {
          /* skip individual failures */
        }
      }
    } catch {
      /* RPC offline */
    }
    return archived;
  }

  const ARCHIVE_CURSOR_KEY = "last_archived_slot";
  const ARCHIVE_MAX_SLOTS_PER_TICK = 60;
  const ARCHIVE_CONCURRENCY = 8;

  function isSkippableSlotError(err) {
    const message = String(err?.message ?? "").toLowerCase();
    return /skipped|not found|not available|missing|does not exist|not rooted|blockstore/.test(
      message,
    );
  }

  async function syncArchiveOnce() {
    const db = dbHandle();
    let parsed = null;
    try {
      const raw = getArchiveCursor(ARCHIVE_CURSOR_KEY, db);
      if (raw !== null && /^-?\d+$/.test(String(raw))) {
        parsed = Number(raw);
      }
    } catch {
      parsed = null;
    }

    let finalizedSlot;
    try {
      finalizedSlot = await rpcRaw("getSlot", [{ commitment: "finalized" }]);
    } catch {
      return {
        scanned: 0,
        archived: 0,
        nonEmptyBlocks: 0,
        cursor: parsed,
        initialized: false,
        offline: true,
      };
    }
    if (!Number.isSafeInteger(finalizedSlot) || finalizedSlot < 0) {
      return {
        scanned: 0,
        archived: 0,
        nonEmptyBlocks: 0,
        cursor: parsed,
        initialized: false,
      };
    }

    if (parsed === null || !Number.isSafeInteger(parsed)) {
      const start = Math.max(0, finalizedSlot - 50);
      try {
        setArchiveCursor(ARCHIVE_CURSOR_KEY, String(start), db);
      } catch {
        /* best effort */
      }
      return {
        scanned: 0,
        archived: 0,
        nonEmptyBlocks: 0,
        cursor: start,
        initialized: true,
      };
    }

    const from = parsed + 1;
    const to = Math.min(finalizedSlot, parsed + ARCHIVE_MAX_SLOTS_PER_TICK);
    if (to < from) {
      return {
        scanned: 0,
        archived: 0,
        nonEmptyBlocks: 0,
        cursor: parsed,
        initialized: false,
      };
    }

    const slots = [];
    for (let slot = from; slot <= to; slot += 1) slots.push(slot);
    const outcomes = new Array(slots.length).fill(false);
    let nextIndex = 0;
    let scanned = 0;
    let archivedCount = 0;
    let nonEmptyBlocks = 0;

    async function worker() {
      while (nextIndex < slots.length) {
        const index = nextIndex++;
        const slot = slots[index];
        let block = null;
        let canAdvance = false;
        try {
          block = await rpcRaw("getBlock", [
            slot,
            {
              encoding: "json",
              transactionDetails: "signatures",
              rewards: false,
              maxSupportedTransactionVersion: MAX_SUPPORTED_TX_VERSION,
              commitment: "finalized",
            },
          ]);
          canAdvance = true;
        } catch (err) {
          if (isSkippableSlotError(err)) canAdvance = true;
        }
        if (!canAdvance) continue;
        outcomes[index] = true;
        scanned += 1;
        const signatures = Array.isArray(block?.signatures)
          ? block.signatures
          : [];
        if (!signatures.length) continue; // empty block: 0 bytes written
        nonEmptyBlocks += 1;
        for (const signature of signatures) {
          if (typeof signature !== "string" || !isValidTxLookup(signature)) {
            continue;
          }
          try {
            const result = await getTransaction(signature);
            if (result && !result.archived) archivedCount += 1;
          } catch {
            /* skip individual tx failures */
          }
        }
      }
    }

    await Promise.all(
      Array.from(
        { length: Math.min(ARCHIVE_CONCURRENCY, slots.length) },
        () => worker(),
      ),
    );

    let nextCursor = parsed;
    for (let index = 0; index < slots.length; index += 1) {
      if (!outcomes[index]) break;
      nextCursor = slots[index];
    }
    if (nextCursor !== parsed) {
      try {
        setArchiveCursor(ARCHIVE_CURSOR_KEY, String(nextCursor), db);
      } catch {
        /* best effort */
      }
    }
    return {
      scanned,
      archived: archivedCount,
      nonEmptyBlocks,
      cursor: nextCursor,
      initialized: false,
    };
  }

  function startTxArchiver({ intervalMs = 3000 } = {}) {
    let stopped = false;
    let inFlight = false;
    const interval =
      Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0
        ? Number(intervalMs)
        : 3000;
    const tick = () => {
      if (stopped || inFlight) return;
      inFlight = true;
      Promise.resolve()
        .then(() => syncArchiveOnce())
        .catch(() => {
          /* RPC offline or archive unavailable */
        })
        .finally(() => {
          inFlight = false;
        });
    };
    tick();
    const timer = setInterval(tick, interval);
    timer.unref?.();
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  return {
    getRecent,
    getBlock,
    getTransaction,
    getAddress,
    listArchivedPqTransactions,
    syncPqArchive,
    syncArchiveOnce,
    startTxArchiver,
  };
}

