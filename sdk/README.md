# @pqsol/sdk

PQSOL mainnet-0 SDK: ML-DSA-44 (SIMD-0759) V2 transactions, edge-bridge / edge-amm / edge-escrow instruction builders, constant-product quotes, and a JSON-RPC client.

- RPC: `https://pqsol.xyz/rpc` · WS: `wss://pqsol.xyz/rpc`
- Genesis hash: `5CBW3bqeDjRyN49hdLoCycZGhUgTRcwBw3PZgkmd1yCF` · Shred version: `5209`
- Agave `5.0.0-alpha.2` at commit `4a6dd2f873daba301e5e67733742a0cde7295a42`

## Install

```bash
cd sdk && npm install
```

Requires Node.js 22.5+.

## Quickstart

```js
import {
  PQSOL_CONFIG,
  PqsolClient,
  deriveMlDsa44Keypair,
  buildSignedV2Transaction,
  buildBuyInstruction,
  quoteBuy,
} from "@pqsol/sdk";

const client = new PqsolClient(); // https://pqsol.xyz/rpc
console.log(await client.getNetwork());

// Keypairs are derived deterministically from a 32-byte seed.
const keypair = deriveMlDsa44Keypair(seed32);
console.log(keypair.addressBase58);

// Native $PQSOL transfer (9 decimals, 1 PQSOL = 1_000_000_000 lamports)
const sent = await client.sendTransferPq(keypair, recipient, 100_000_000n);
console.log(sent.txid, sent.signature);

// Sign any instructions as a V2 transaction
const { value } = await client.rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
const built = buildSignedV2Transaction({
  feePayer: keypair.addressBase58,
  recentBlockhash: value.blockhash,
  instructions: [buildBuyInstruction({ buyer: keypair.addressBase58, mint, edgeInLamports: 100_000_000n, minTokensOut: 0n })],
  signers: [keypair],
});
await client.sendV2Transaction(built);
```

## Exports

- **Config**: `PQSOL_CONFIG` (RPC/WS, genesis, shred version, program IDs, mainnet mint)
- **ML-DSA-44 V2**: `generateMlDsa44Keypair`, `deriveMlDsa44Keypair`, `signMlDsa44`, `verifyMlDsa44`, `compileV2Message`, `buildSignedV2Transaction`, `computeV2TxId`
- **Client**: `PqsolClient` — `rpc`, `getNetwork`, `getBalance`, `getTransaction` (`maxSupportedTransactionVersion: 2`), `sendV2Transaction`, `sendTransferPq`, `getMarkets`, `getMarket`, `getSchedules`, `getPool`
- **Instruction builders**: `buildBuyInstruction`, `buildSellInstruction`, `buildCreateMarketInstruction`, `buildReturnToMainnetInstruction`, `buildCreateScheduleInstruction`, `buildClaimScheduleInstruction`, `buildCancelScheduleInstruction`
- **PDAs / decoders**: `deriveBridgeConfigPda`, `deriveBridgeVaultPda`, `deriveProcessedDepositPda`, `deriveMarketConfigPda`, `deriveBurnSinkPda`, `deriveTreasuryPda`, `derivePoolPda`, `deriveEdgeVaultPda`, `deriveTokenVaultPda`, `deriveEscrowPda`, `deriveEscrowVaultPda`, `depositIdForSignature`, `decodeMarketConfig`, `decodePool`
- **Quotes**: `quoteBuy(edgeInLamports, pool, config)`, `quoteSell(tokensIn, pool, config)` — pass raw bigint reserves (from `client.getPool(mint)` or `/api/markets` numbers)
- **Bytes**: `base58Encode`, `base58Decode`, `bytesToHex`

## Examples

```bash
node examples/pq-transfer.mjs       # native $PQSOL transfer
node examples/verge-swap.mjs        # quote + buy/sell on edge-amm
node examples/cadence-escrow.mjs    # create/claim/cancel schedule on edge-escrow
node examples/flint-launch.mjs      # launch a new token market
```

Each example accepts `PQSOL_SEED_HEX` (32-byte hex seed) and `PQSOL_RPC_URL`; without a seed it prints a dry-run transaction summary.

## Tests

```bash
node --test test/sdk.test.js
```

Unit tests cover wire layouts, PDAs, instruction tags/accounts, quote math, V2 message/signature bytes, and mocked RPC/API client calls. No network access required.
