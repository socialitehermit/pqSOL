// Launch a new token market on edge-amm (Flint launchpad).
// Usage: PQSOL_SEED_HEX=<hex> PQSOL_SEND=1 node examples/flint-launch.mjs <name> <symbol> [uri]
import { Keypair } from "@solana/web3.js";
import {
  PQSOL_CONFIG,
  PqsolClient,
  deriveMlDsa44Keypair,
  derivePoolPda,
  deriveEdgeVaultPda,
  deriveTokenVaultPda,
  buildCreateMarketInstruction,
  buildSignedV2Transaction,
} from "../index.js";

const [name = "Flint Token", symbol = "FLINT", uri = ""] = process.argv.slice(2);
const seed = Uint8Array.from(
  Buffer.from(
    process.env.PQSOL_SEED_HEX ??
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    "hex",
  ),
);
const creator = deriveMlDsa44Keypair(seed);
const client = new PqsolClient({ rpcUrl: process.env.PQSOL_RPC_URL });

// The fresh mint must sign the CreateMarket instruction (Ed25519 Keypair).
const mint = Keypair.generate();
const poolPda = derivePoolPda(PQSOL_CONFIG.edgeAmm, mint.publicKey);
const ix = buildCreateMarketInstruction({
  creator: creator.address,
  name,
  symbol,
  uri,
  mint: mint.publicKey,
  initialBuyEdgeLamports: 0n,
  minTokensOut: 0n,
});

const { value } = await client.rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
const built = buildSignedV2Transaction({
  feePayer: creator.address,
  recentBlockhash: value.blockhash,
  instructions: [ix],
  signers: [creator, mint],
});

console.log(
  JSON.stringify(
    {
      creator: creator.addressBase58,
      mint: mint.publicKey.toBase58(),
      poolPda: poolPda.toBase58(),
      edgeVaultPda: deriveEdgeVaultPda(ix.programId, mint.publicKey).toBase58(),
      tokenVaultPda: deriveTokenVaultPda(ix.programId, mint.publicKey).toBase58(),
      txid: built.txid,
    },
    null,
    2,
  ),
);

if (process.env.PQSOL_SEND === "1") {
  console.log("Sent:", await client.sendV2Transaction(built));
} else {
  console.log("Dry run (set PQSOL_SEND=1 to broadcast; fund creator with launch fee + gas)");
}
