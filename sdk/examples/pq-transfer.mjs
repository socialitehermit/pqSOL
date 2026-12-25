// Send native $PQSOL on PQSOL mainnet-0 using an ML-DSA-44 (SIMD-0759) V2 transaction.
// Usage: PQSOL_SEED_HEX=<64 hex chars> PQSOL_SEND=1 node examples/pq-transfer.mjs <recipient> <lamports>
import { PqsolClient, deriveMlDsa44Keypair } from "../index.js";

const seedHex =
  process.env.PQSOL_SEED_HEX ??
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const seed = Uint8Array.from(Buffer.from(seedHex, "hex"));
if (seed.length !== 32) throw new Error("PQSOL_SEED_HEX must be 32 bytes (64 hex chars)");

const keypair = deriveMlDsa44Keypair(seed);
const client = new PqsolClient({ rpcUrl: process.env.PQSOL_RPC_URL });
const recipient = process.argv[2] ?? keypair.addressBase58;
const lamports = BigInt(process.argv[3] ?? "1000");

console.log("PQSOL address:", keypair.addressBase58);
console.log("Balance:", (await client.getBalance(keypair.addressBase58)).toString(), "lamports");

if (process.env.PQSOL_SEND === "1") {
  const sent = await client.sendTransferPq(keypair, recipient, lamports);
  console.log("Sent V2 tx:", sent.txid);
  console.log("Explorer: https://pqsol.xyz/explorer/tx/" + sent.signature);
} else {
  const network = await client.getNetwork();
  console.log("Network genesis:", network.genesisHash);
  console.log("Dry run (set PQSOL_SEND=1 to broadcast):", lamports.toString(), "lamports ->", recipient);
}
