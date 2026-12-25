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
  let connection = options.connection ?? null;
  const cache = new Map();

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
    if (entry && entry.expiresAt > now()) return entry.value;
    return Promise.resolve(fn()).then((value) => {
      cache.set(key, { value, expiresAt: now() + customTtl });
      return value;
    });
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
          recentTransactions: [],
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
        recentTransactions,
      };
    }, Math.min(ttl, 3000));
  }

  async function getTransaction(sig) {
    if (!isValidTxLookup(sig)) {
      throw httpError(400, "invalid transaction signature");
    }
    const lookup = normalizeTxLookup(sig);
    return cached(`tx:${lookup}`, async () => {
      let tx;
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
        throw httpError(503, `RPC unavailable: ${err?.message || "error"}`);
      }
      if (!tx) throw httpError(404, "transaction not found");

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
      const preBalances = (tx.meta?.preBalances ?? []).map((value) =>
        Number(value),
      );
      const postBalances = (tx.meta?.postBalances ?? []).map((value) =>
        Number(value),
      );
      return {
        signature: lookup,
        slot: tx.slot ?? null,
        blockTime: tx.blockTime ?? null,
        status: tx.meta?.err ? "failed" : "success",
        confirmationStatus,
        err: tx.meta?.err ?? null,
        fee: Number(tx.meta?.fee ?? 0),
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
      };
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
          signatures: [],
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
          for (let i = 0; i < mints.length; i += 100) {
            const slice = mints.slice(i, i + 100);
            const atas = slice.map((m) =>
              getAssociatedTokenAddressSync(new PublicKey(m), pubkey),
            );
            const infos = await conn.getMultipleAccountsInfo(atas, "confirmed");
            for (let j = 0; j < slice.length; j += 1) {
              const info = infos?.[j];
              if (!info?.data || info.data.length < 72) continue;
              if (info.owner && !info.owner.equals(TOKEN_PROGRAM_ID)) continue;
              const buf = Buffer.from(info.data);
              const rawAmount = buf.readBigUInt64LE(64);
              if (rawAmount === 0n) continue;
              tokens.push({
                mint: slice[j],
                tokenAccount: atas[j].toBase58(),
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
      return {
        address: canonical,
        balanceLamports: Number(balanceLamports ?? 0),
        balanceEdge: Number(balanceLamports ?? 0) / 1e9,
        isExecutable,
        owner,
        tokens,
        signatures,
      };
    }, Math.min(ttl * 2, 10000));
  }

  return { getRecent, getTransaction, getAddress };
}

