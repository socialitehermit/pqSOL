# PQSOL

PQSOL is an independent Solana L1 running Agave 5 (`5.0.0-alpha.2`) from Slot 0 with 200ms slots, zero inflation, no faucet, and native post-quantum ML-DSA-44 transactions (SIMD-0759 V2).

Live site & public RPC: [pqsol.xyz](https://pqsol.xyz)

## Live deployment (`mainnet-0`)

| Parameter | Value |
| --- | --- |
| Genesis hash | `5CBW3bqeDjRyN49hdLoCycZGhUgTRcwBw3PZgkmd1yCF` |
| Shred version | `5209` |
| Gossip entrypoint | `pqsol.xyz:8201` |
| Bootstrap validator | `CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb` |
| Public RPC / WS | `https://pqsol.xyz/rpc` · `wss://pqsol.xyz/rpc` |

```
Solana Mainnet (SPL $PQSOL, 6 dec)
        │  1:1 2-of-2 custody bridge (edge-bridge)
        ▼
┌──────────────────────────────────────────────────────────────┐
│  PQSOL L1  (Agave 5 · 200ms slots · SBPFv3 · SIMD-0759)      │
│                                                              │
│  edge-bridge   1:1 native custody + replay PDAs              │
│  edge-amm      1B launchpad + bonding curves + AMM DEX       │
│  edge-escrow   slot / timestamp / balance escrows            │
│  edge-names    .pq post-quantum name service                 │
│                                                              │
│  Tx V2 (0x82): native ML-DSA-44 (FIPS-204) + Ed25519         │
└──────────────────────────────────────────────────────────────┘
        │
        ├── /rpc        rate-limited JSON-RPC proxy
        ├── /api/*      market, bridge, schedule, names & explorer indexers
        ├── /join.sh    one-command full/RPC node or validator installer
        └── web/        Signet wallet, explorer, launchpad, bridge, schedules, .pq names
```

## Chain parameters

| Parameter | Value |
| --- | --- |
| Runtime | Agave 5 (`5.0.0-alpha.2`), Alpenglow / Votor, SBPFv3 |
| Slot time | 200ms |
| Inflation | None (`--inflation none`, no faucet) |
| Native token | `$PQSOL` (9 decimals; 1:1 with 6-decimal Mainnet SPL) |
| Base L1 gas | `0.1 PQSOL` per signature, uniform; 50% fee burn |
| Genesis supply | `1,000,000,000 $PQSOL` locked in the `edge-bridge` Vault PDA at Slot 0 |
| Active tx features | `enable_tx_v1`, `increase_tx_v1_size_limit`, `enable_tx_v2` |

## Post-quantum transactions (SIMD-0759 V2)

PQSOL activates Agave 5's Version 2 transaction format (`0x82`) with typed ML-DSA-44 signers alongside standard Ed25519 wallets.

- Key derivation uses FIPS-204 `ML-DSA-44` (`solana-ml-dsa-44-key-derive-v1`), deriving a 1,312-byte public key, 2,420-byte signature, and off-curve Base58 signer address.
- A signed V2 native transfer is `3,898` bytes on the wire and indexed by its 64-char hex BLAKE3 transaction ID.
- New browser wallets in Signet (`/wallet`) default to `ML-DSA-44` and encrypt keys locally with PBKDF2 (600,000 iterations) + AES-256-GCM.
- Standard Ed25519 wallets (Phantom, Solflare, and imported Solana keypairs) remain supported via Wallet Standard (`solana:signTransaction`). Bridge releases, mint creation, and connected Ed25519 wallets use Ed25519; PQ wallets sign directly with ML-DSA-44 V2.

The JS/Node codec lives in [`backend/src/pq.js`](backend/src/pq.js) and is bundled for the browser in [`web/pq-bundle.js`](web/pq-bundle.js).

## On-chain programs (`programs/`)

All four programs compile to SBPFv3 (`e_flags = 3`) in Rust with zero Anchor runtime overhead:

| Program | Live program ID | Directory | What it does |
| --- | --- | --- | --- |
| `edge-bridge` | `ASQwY8JA3ieFwCwZQ16Ux4WUpTrn9CyoZjUSTuxXbq1V` | [`programs/edge-bridge`](programs/edge-bridge) | 1:1 two-way bridge between Mainnet SPL `$PQSOL` and native `$PQSOL`. Requires 2-of-2 authority + isolated co-signer signatures to release from the genesis Vault PDA and records a per-deposit `ProcessedDeposit` PDA to prevent replay. |
| `edge-amm` | `6KVLS1MCAWVFaVvEKWT7YePB93QcFiP4aRnJCNMAp35K` | [`programs/edge-amm`](programs/edge-amm) | Permissionless token launchpad (1B fixed supply, mint authority revoked in the same tx) + bonding curve that auto-graduates into a permanently locked constant-product AMM at `500,000 $PQSOL` real reserves. |
| `edge-escrow` | `6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS` | [`programs/edge-escrow`](programs/edge-escrow) | On-chain scheduled and conditional `$PQSOL` payments (*Cadence*). Locks native funds in a PDA vault until a target Unix timestamp, slot height, and/or recipient balance threshold is reached, with permissionless claims and optional irrevocability. Works with ML-DSA-44 V2 wallets. |
| `edge-names` | `8GnTdD3aTFvvfZZtVmSqvkq9W2CVWLvgoxkY8dki9ZSE` | [`programs/edge-names`](programs/edge-names) | `.pq` post-quantum name service: 122-byte `NameRecord` PDAs, 74-byte `ReverseRecord` PDAs, and a fixed-fee registration split between an unwithdrawable burn sink and treasury (short names <= 4 chars pay a higher fee). |

### Fees and burn

`edge-amm` charges `1,000 $PQSOL` per launch and `1%` per swap:

- `80%` goes directly to the `BurnSink` PDA (`[b"amm-burn-sink"]`), which has no withdraw instruction in the program.
- `20%` goes to the `Treasury` PDA (`[b"amm-treasury"]`), withdrawable only by `config.authority`.

`edge-names` charges a flat registration fee (`500 $PQSOL` base, `2,500 $PQSOL` for names of length <= 4) with the same 80% burn / 20% treasury split.

## Developer SDK (`sdk/`)

[`@pqsol/sdk`](sdk/) is a zero-build ESM package for Node 22.5+ containing the ML-DSA-44 V2 transaction compiler, `edge-bridge` / `edge-amm` / `edge-escrow` instruction builders, PDA helpers, constant-product quotes, and a `PqsolClient` JSON-RPC wrapper.

```js
import { PqsolClient, deriveMlDsa44Keypair } from "@pqsol/sdk";

const client = new PqsolClient(); // https://pqsol.xyz/rpc
console.log(await client.getNetwork());
```

## Run a node (one command)

Install Agave 5, generate keys, and start a non-voting full/RPC node on Ubuntu:

```bash
curl -sSL https://pqsol.xyz/join.sh | bash
```

Pass `--mode validator` (or `PQSOL_MODE=validator`) for a voting validator. The script verifies the pinned genesis hash, shred version, and bootstrap validator before writing `/etc/systemd/system/pqsol-node.service`.

## Repository layout

```
programs/
  edge-bridge/   SBPFv3 2-of-2 bridge custody program
  edge-amm/      SBPFv3 launchpad + bonding curve + AMM
  edge-escrow/   SBPFv3 scheduled/conditional payment escrow
  edge-names/    SBPFv3 .pq name service
  build.sh       builds all four .so binaries
  deploy-programs.mjs
backend/
  src/           Express API, public RPC proxy, SQLite indexers, co-signer, PQ V2 codec
  test/          unit + HTTP + PQ V2 wire tests
sdk/
  index.js, index.d.ts, examples/, test/
web/
  index.html, wallet.html, bridge.html, launchpad.html,
  markets.html, coin.html, schedules.html, names.html,
  ecosystem.html, explorer.html, network.html, docs.html, join.sh
chain/
  build-agave-release.sh   builds pinned Agave 5 binaries
  init-genesis.sh          Slot-0 genesis + primordial bridge vault funding
  prune-ledger.sh          online blockstore pruning
  pqsol-*.service          systemd units + Caddy template
  verify-live-e2e.mjs      live end-to-end verification script
CONTRACT.md                  byte layouts, PDA seeds, and HTTP/JSON contract
```

## Public RPC

The gateway at `/rpc` proxies read and transaction-submission JSON-RPC 2.0 calls directly to the local Agave validator (256 KiB request cap, up to 10-call batches, IP rate-limited). Admin methods and `requestAirdrop` are blocked.

```bash
curl -s https://pqsol.xyz/rpc \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}'
```

Because Agave 5 does not serve secondary-index scans (`getProgramAccounts`, `getTokenAccountsByOwner`), the backend exposes indexed reads at `/api/network`, `/api/markets`, `/api/schedules`, `/api/bridge/status`, `/api/names`, and `/api/explorer/*`.

## Running tests

A completed security hardening pass covers 87 Rust unit tests, 73 backend tests, and 20 SDK tests.

### Rust programs
```bash
cd programs/edge-bridge && cargo test
cd ../edge-amm && cargo test
cd ../edge-escrow && cargo test
cd ../edge-names && cargo test
```

To compile all four SBPFv3 `.so` artifacts:
```bash
cd programs && ./build.sh
```

### Backend and ML-DSA-44 V2 codec
```bash
cd backend
npm ci
npm test
```

By default `SIMULATE_MAINNET` is `false`. The test suite sets `SIMULATE_MAINNET=true` explicitly in `backend/test/{bridge,server}.test.js` for offline bridge tests.

### SDK
```bash
cd sdk
npm install
npm test
```

## Running a validator or local node

See [`chain/README.md`](chain/README.md) for building the Agave 5 binaries, generating Slot-0 genesis, deploying the four SBPFv3 programs, starting the systemd services, and joining an existing cluster as an additional validator. For most operators `curl -sSL https://pqsol.xyz/join.sh | bash` is the fastest path.
