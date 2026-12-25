// Scheduled and conditional $PQSOL payments via edge-escrow (Cadence).
// Usage:
//   node examples/cadence-escrow.mjs create <recipient> <pqsolAmount> <unlockTimestamp> [memo]
//   node examples/cadence-escrow.mjs claim <escrowPda> <recipient>
//   node examples/cadence-escrow.mjs cancel <escrowPda>
import {
  PQSOL_CONFIG,
  PqsolClient,
  deriveMlDsa44Keypair,
  deriveEscrowPda,
  deriveEscrowVaultPda,
  buildCreateScheduleInstruction,
  buildClaimScheduleInstruction,
  buildCancelScheduleInstruction,
  buildSignedV2Transaction,
} from "../index.js";

const [action = "create", a1, a2, a3, a4] = process.argv.slice(2);
const seed = Uint8Array.from(
  Buffer.from(
    process.env.PQSOL_SEED_HEX ??
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    "hex",
  ),
);
const keypair = deriveMlDsa44Keypair(seed);
const client = new PqsolClient({ rpcUrl: process.env.PQSOL_RPC_URL });
const programId = PQSOL_CONFIG.edgeEscrow;

let ix;
let meta;

if (action === "create") {
  const recipient = a1;
  const amountLamports = BigInt(a2) * 1_000_000_000n;
  const unlockTimestamp = BigInt(a3 ?? Math.floor(Date.now() / 1000) + 3600);
  const memo = a4 ?? "cadence schedule";
  const scheduleId = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const escrowPda = deriveEscrowPda(programId, keypair.address, scheduleId);
  const vaultPda = deriveEscrowVaultPda(programId, escrowPda);
  ix = buildCreateScheduleInstruction({
    sender: keypair.address,
    recipient,
    scheduleId,
    amountLamports,
    unlockTimestamp,
    cancellable: true,
    memo,
    escrowPda,
    vaultPda,
  });
  meta = { action, scheduleId: scheduleId.toString(), escrowPda: escrowPda.toBase58(), vaultPda: vaultPda.toBase58() };
} else if (action === "claim") {
  const escrowPda = a1;
  const recipient = a2 ?? keypair.addressBase58;
  const vaultPda = deriveEscrowVaultPda(programId, escrowPda);
  ix = buildClaimScheduleInstruction({ caller: keypair.address, recipient, escrowPda, vaultPda });
  meta = { action, escrowPda, vaultPda: vaultPda.toBase58(), recipient };
} else if (action === "cancel") {
  const escrowPda = a1;
  const vaultPda = deriveEscrowVaultPda(programId, escrowPda);
  ix = buildCancelScheduleInstruction({ sender: keypair.address, escrowPda, vaultPda });
  meta = { action, escrowPda, vaultPda: vaultPda.toBase58() };
} else {
  console.error("Usage: node examples/cadence-escrow.mjs <create|claim|cancel> ...");
  process.exit(1);
}

const { value } = await client.rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
const built = buildSignedV2Transaction({
  feePayer: keypair.address,
  recentBlockhash: value.blockhash,
  instructions: [ix],
  signers: [keypair],
});
console.log(JSON.stringify({ ...meta, txid: built.txid, instructionDataHex: Buffer.from(ix.data).toString("hex") }, null, 2));

if (process.env.PQSOL_SEND === "1") {
  console.log("Sent:", await client.sendV2Transaction(built));
} else {
  console.log("Dry run (set PQSOL_SEND=1 to broadcast)");
  if (action === "create") {
    const list = await client.getSchedules(keypair.addressBase58);
    console.log("Schedules for wallet:", list?.schedules?.length ?? 0);
  }
}
