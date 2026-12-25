import type { PublicKey, TransactionInstruction } from "@solana/web3.js";

export interface PqsolConfig {
  readonly rpcUrl: string;
  readonly wsUrl: string;
  readonly apiUrl: string;
  readonly entrypoint: string;
  readonly knownValidator: string;
  readonly genesisHash: string;
  readonly shredVersion: number;
  readonly agaveCommit: string;
  readonly edgeBridge: string;
  readonly edgeAmm: string;
  readonly edgeEscrow: string;
  readonly edgeNames: string;
  readonly mainnetMint: string;
}

export const PQSOL_CONFIG: PqsolConfig;

export function base58Encode(bytes: Uint8Array): string;
export function base58Decode(str: string): Uint8Array;
export function bytesToHex(bytes: Uint8Array): string;

/* ---------------------------- ML-DSA-44 V2 ---------------------------- */

export interface MlDsa44Keypair {
  scheme: 1;
  type: "ml-dsa-44";
  seed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  address: PublicKey;
  addressBase58: string;
  bump: number;
}

export interface Ed25519Signer {
  scheme?: 0;
  address: PublicKey | string;
  publicKey?: PublicKey | string;
  secretKey?: Uint8Array;
  sign?(messageBytes: Uint8Array): Uint8Array;
}

export type V2Signer = MlDsa44Keypair | Ed25519Signer;

export interface CompiledV2Message {
  messageBytes: Uint8Array;
  accountKeys: PublicKey[];
  signerKeys: PublicKey[];
  numRequiredSignatures: number;
}

export interface V2SignatureDetail {
  scheme: "ml-dsa-44" | "ed25519";
  address: string;
  bump?: number;
  publicKeyBytes: number;
  signatureBytes: number;
  publicKey?: Uint8Array;
  signature: Uint8Array;
  signMs: number;
}

export interface BuiltV2Transaction {
  wireBytes: Uint8Array;
  base64: string;
  txid: string;
  messageBytes: Uint8Array;
  signatures: V2SignatureDetail[];
}

export function generateMlDsa44Keypair(): MlDsa44Keypair;
export function deriveMlDsa44Keypair(seed: Uint8Array): MlDsa44Keypair;
export function signMlDsa44(messageBytes: Uint8Array, keypair: MlDsa44Keypair): Uint8Array;
export function verifyMlDsa44(input: {
  signature: Uint8Array;
  message: Uint8Array;
  publicKey: Uint8Array;
  address: PublicKey | string;
  bump?: number | null;
}): boolean;

export function compileV2Message(input: {
  feePayer: PublicKey | string;
  recentBlockhash: string | Uint8Array;
  instructions: TransactionInstruction[];
  computeUnitLimit?: number;
  loadedAccountsDataSizeLimit?: number;
}): CompiledV2Message;

export function buildSignedV2Transaction(input: {
  feePayer: PublicKey | string;
  recentBlockhash: string | Uint8Array;
  instructions: TransactionInstruction[];
  signers: V2Signer[];
}): BuiltV2Transaction;

export function computeV2TxId(messageBytes: Uint8Array): string;

/* ------------------------------ PDAs ---------------------------------- */

export function depositIdForSignature(signature: string): Uint8Array;
export function deriveBridgeConfigPda(programId?: PublicKey | string): PublicKey;
export function deriveBridgeVaultPda(programId?: PublicKey | string): PublicKey;
export function deriveProcessedDepositPda(
  programId: PublicKey | string,
  depositId: Uint8Array | string,
): PublicKey;
export function deriveMarketConfigPda(programId?: PublicKey | string): PublicKey;
export function deriveBurnSinkPda(programId?: PublicKey | string): PublicKey;
export function deriveTreasuryPda(programId?: PublicKey | string): PublicKey;
export function derivePoolPda(programId: PublicKey | string, mint: PublicKey | string): PublicKey;
export function deriveEdgeVaultPda(
  programId: PublicKey | string,
  mint: PublicKey | string,
): PublicKey;
export function deriveTokenVaultPda(
  programId: PublicKey | string,
  mint: PublicKey | string,
): PublicKey;
export function deriveEscrowPda(
  programId: PublicKey | string,
  sender: PublicKey | string,
  scheduleId: bigint | number | string,
): PublicKey;
export function deriveEscrowVaultPda(
  programId: PublicKey | string,
  escrowPda: PublicKey | string,
): PublicKey;

/* --------------------------- account decoders -------------------------- */

export interface DecodedMarketConfig {
  authority: string;
  launchFeeLamports: bigint;
  tradeFeeBps: number;
  burnShareBps: number;
  graduationEdgeLamports: bigint;
  virtualEdgeLamports: bigint;
  totalMarkets: bigint;
  totalVolumeEdge: bigint;
  totalFeesCollected: bigint;
  totalFeesBurned: bigint;
  reserved: Buffer;
  totalTrades: bigint;
  paused: number;
  configBump: number;
  burnBump: number;
  treasuryBump: number;
  pad: number;
}

export interface DecodedPool {
  mint: string;
  creator: string;
  tokenVault: string;
  edgeVault: string;
  virtualEdgeReserves: bigint;
  virtualTokenReserves: bigint;
  realEdgeReserves: bigint;
  realTokenReserves: bigint;
  totalSupply: bigint;
  createdSlot: bigint;
  graduatedSlot: bigint;
  volumeEdge: bigint;
  tradeCount: bigint;
  graduated: number;
  decimals: number;
  poolBump: number;
  edgeVaultBump: number;
  tokenVaultBump: number;
  nameLen: number;
  name: string;
  symbolLen: number;
  symbol: string;
  uriLen: number;
  uri: string;
}

export function decodeMarketConfig(data: Uint8Array | Buffer): DecodedMarketConfig;
export function decodePool(data: Uint8Array | Buffer): DecodedPool;

/* ------------------------- instruction builders ------------------------ */

type PubkeyLike = PublicKey | string;
type Amount = bigint | number | string;

export function buildBuyInstruction(input: {
  programId?: PubkeyLike;
  buyer: PubkeyLike;
  buyerTokenAccount?: PubkeyLike;
  edgeInLamports: Amount;
  minTokensOut?: Amount;
  mint: PubkeyLike;
  configPda?: PubkeyLike;
  burnSinkPda?: PubkeyLike;
  treasuryPda?: PubkeyLike;
  poolPda?: PubkeyLike;
  edgeVaultPda?: PubkeyLike;
  tokenVaultPda?: PubkeyLike;
  tokenProgram?: PubkeyLike;
  systemProgram?: PubkeyLike;
}): TransactionInstruction;

export function buildSellInstruction(input: {
  programId?: PubkeyLike;
  seller: PubkeyLike;
  sellerTokenAccount?: PubkeyLike;
  tokensIn: Amount;
  minEdgeOutLamports?: Amount;
  mint: PubkeyLike;
  configPda?: PubkeyLike;
  burnSinkPda?: PubkeyLike;
  treasuryPda?: PubkeyLike;
  poolPda?: PubkeyLike;
  edgeVaultPda?: PubkeyLike;
  tokenVaultPda?: PubkeyLike;
  tokenProgram?: PubkeyLike;
  systemProgram?: PubkeyLike;
}): TransactionInstruction;

export function buildCreateMarketInstruction(input: {
  programId?: PubkeyLike;
  creator: PubkeyLike;
  name: string;
  symbol: string;
  uri?: string;
  initialBuyEdgeLamports?: Amount;
  minTokensOut?: Amount;
  mint: PubkeyLike;
  configPda?: PubkeyLike;
  burnSinkPda?: PubkeyLike;
  treasuryPda?: PubkeyLike;
  poolPda?: PubkeyLike;
  edgeVaultPda?: PubkeyLike;
  tokenVaultPda?: PubkeyLike;
  creatorTokenAccount?: PubkeyLike | null;
  tokenProgram?: PubkeyLike;
  systemProgram?: PubkeyLike;
  rent?: PubkeyLike;
}): TransactionInstruction;

export function buildReturnToMainnetInstruction(input: {
  programId?: PubkeyLike;
  user: PubkeyLike;
  amountLamports: Amount;
  mainnetRecipient: PubkeyLike;
  configPda?: PubkeyLike;
  vaultPda?: PubkeyLike;
  systemProgram?: PubkeyLike;
}): TransactionInstruction;

export function buildCreateScheduleInstruction(input: {
  programId?: PubkeyLike;
  sender: PubkeyLike;
  recipient: PubkeyLike;
  scheduleId: Amount;
  amountLamports: Amount;
  unlockTimestamp?: Amount;
  unlockSlot?: Amount;
  minRecipientBalance?: Amount;
  cancellable?: boolean | 0 | 1;
  memo?: string | Uint8Array;
  escrowPda?: PubkeyLike;
  vaultPda?: PubkeyLike;
  systemProgram?: PubkeyLike;
}): TransactionInstruction;

export function buildClaimScheduleInstruction(input: {
  programId?: PubkeyLike;
  caller: PubkeyLike;
  recipient: PubkeyLike;
  escrowPda: PubkeyLike;
  vaultPda?: PubkeyLike;
  systemProgram?: PubkeyLike;
}): TransactionInstruction;

export function buildCancelScheduleInstruction(input: {
  programId?: PubkeyLike;
  sender: PubkeyLike;
  escrowPda: PubkeyLike;
  vaultPda?: PubkeyLike;
  systemProgram?: PubkeyLike;
}): TransactionInstruction;

/* ------------------------------- quotes -------------------------------- */

export interface PoolReservesInput {
  graduated?: boolean | number;
  virtualEdgeReserves?: Amount;
  virtualTokenReserves?: Amount;
  realEdgeReserves?: Amount;
  realTokenReserves?: Amount;
  tradeFeeBps?: Amount;
  burnShareBps?: Amount;
  graduationEdgeLamports?: Amount;
}

export interface PoolFeeConfigInput {
  tradeFeeBps?: Amount;
  burnShareBps?: Amount;
  graduationEdgeLamports?: Amount;
}

export interface BuyQuote {
  side: "buy";
  edgeIn: bigint;
  fee: bigint;
  burnFee: bigint;
  treasuryFee: bigint;
  netEdge: bigint;
  tokensOut: bigint;
  maxTokensOut: bigint;
  exceedsTokenReserve: boolean;
  activeEdgeReserves: bigint;
  activeTokenReserves: bigint;
  newRealEdgeReserves: bigint;
  newVirtualEdgeReserves: bigint;
  newRealTokenReserves: bigint;
  newVirtualTokenReserves: bigint;
  graduatedNow: boolean;
  graduated: boolean;
  tradeFeeBps: bigint;
  burnShareBps: bigint;
}

export interface SellQuote {
  side: "sell";
  tokensIn: bigint;
  rawGrossEdgeOut: bigint;
  grossEdgeOut: bigint;
  capped: boolean;
  fee: bigint;
  burnFee: bigint;
  treasuryFee: bigint;
  netEdgeOut: bigint;
  activeEdgeReserves: bigint;
  activeTokenReserves: bigint;
  newRealEdgeReserves: bigint;
  newVirtualEdgeReserves: bigint;
  newRealTokenReserves: bigint;
  newVirtualTokenReserves: bigint;
  tradeFeeBps: bigint;
  burnShareBps: bigint;
}

export function quoteBuy(
  edgeInLamports: Amount,
  pool?: PoolReservesInput,
  config?: PoolFeeConfigInput,
): BuyQuote;

export function quoteSell(
  tokensIn: Amount,
  pool?: PoolReservesInput,
  config?: PoolFeeConfigInput,
): SellQuote;

/* ------------------------------- client -------------------------------- */

export interface PqsolClientOptions {
  rpcUrl?: string;
  wsUrl?: string;
  apiUrl?: string;
  ammProgramId?: string;
  commitment?: "processed" | "confirmed" | "finalized";
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface TransferResult {
  signature: string;
  txid: string;
  blockhash: string;
  built: BuiltV2Transaction;
}

export class PqsolClient {
  constructor(options?: PqsolClientOptions);
  rpcUrl: string;
  wsUrl: string;
  apiUrl: string;
  ammProgramId: string;
  commitment: string;
  timeoutMs: number;
  rpc<T = any>(method: string, params?: unknown[]): Promise<T>;
  getNetwork(): Promise<any>;
  getBalance(addr: PubkeyLike): Promise<bigint>;
  getTransaction(sigOrV2Hex: string): Promise<any>;
  sendV2Transaction(built: BuiltV2Transaction | { base64?: string; wireBytes?: Uint8Array; txid?: string }): Promise<string>;
  sendTransferPq(
    keypair: MlDsa44Keypair,
    to: PubkeyLike,
    lamports: Amount,
    options?: { recentBlockhash?: string },
  ): Promise<TransferResult>;
  getMarkets(): Promise<any>;
  getMarket(mint: PubkeyLike): Promise<any>;
  getSchedules(wallet?: PubkeyLike, options?: { status?: string }): Promise<any>;
  getPool(mint: PubkeyLike): Promise<DecodedPool | null>;
}
