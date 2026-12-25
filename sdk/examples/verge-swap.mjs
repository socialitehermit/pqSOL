// Quote and build a buy/sell on an edge-amm market (e.g. Verge).
// Usage: PQSOL_SEED_HEX=<hex> PQSOL_SEND=1 node examples/verge-swap.mjs buy <mint> <pqsolAmount>
//        PQSOL_SEED_HEX=<hex> PQSOL_SEND=1 node examples/verge-swap.mjs sell <mint> <tokenRawAmount>
import { PublicKey } from "@solana/web3.js";
import {
  PqsolClient,
  deriveMlDsa44Keypair,
  buildBuyInstruction,
  buildSellInstruction,
  buildSignedV2Transaction,
  quoteBuy,
  quoteSell,
} from "../index.js";

const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

const [side = "buy", mintArg, amountArg] = process.argv.slice(2);
if (!mintArg || !amountArg || (side !== "buy" && side !== "sell")) {
  console.error("Usage: node examples/verge-swap.mjs <buy|sell> <mint> <amountRaw>");
  process.exit(1);
}
const mint = new PublicKey(mintArg);
const amountRaw = BigInt(amountArg);
const seed = Uint8Array.from(
  Buffer.from(
    process.env.PQSOL_SEED_HEX ??
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    "hex",
  ),
);
const keypair = deriveMlDsa44Keypair(seed);
const client = new PqsolClient({ rpcUrl: process.env.PQSOL_RPC_URL });

const pool = await client.getPool(mint);
if (!pool) throw new Error("Market pool account not found for mint " + mint.toBase58());

const [userAta] = PublicKey.findProgramAddressSync(
  [keypair.address.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
  ATA_PROGRAM_ID,
);

const quote =
  side === "buy"
    ? quoteBuy(amountRaw, pool)
    : quoteSell(amountRaw, pool);
const slippageBps = BigInt(process.env.PQSOL_SLIPPAGE_BPS ?? "100");
const minOut =
  side === "buy"
    ? (quote.tokensOut * (10_000n - slippageBps)) / 10_000n
    : (quote.netEdgeOut * (10_000n - slippageBps)) / 10_000n;

console.log(JSON.stringify({ side, mint: mint.toBase58(), quote, minOut: minOut.toString() }, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

const ix =
  side === "buy"
    ? buildBuyInstruction({
        buyer: keypair.address,
        buyerTokenAccount: userAta,
        mint,
        edgeInLamports: amountRaw,
        minTokensOut: minOut,
      })
    : buildSellInstruction({
        seller: keypair.address,
        sellerTokenAccount: userAta,
        mint,
        tokensIn: amountRaw,
        minEdgeOutLamports: minOut,
      });

const { value } = await client.rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
const built = buildSignedV2Transaction({
  feePayer: keypair.address,
  recentBlockhash: value.blockhash,
  instructions: [ix],
  signers: [keypair],
});
console.log("V2 txid:", built.txid);

if (process.env.PQSOL_SEND === "1") {
  console.log("Sent:", await client.sendV2Transaction(built));
} else {
  console.log("Dry run (set PQSOL_SEND=1 to broadcast)");
}
