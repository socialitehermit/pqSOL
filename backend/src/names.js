import { PublicKey } from "@solana/web3.js";
import {
  EDGENET_RPC_URL,
  RPC_TIMEOUT_MS,
  resolveNamesProgramId,
} from "./config.js";
import {
  createConnection,
  httpError,
  toPublicKey,
  withTimeout,
} from "./util.js";
import { getDb, listKnownNames, rememberName } from "./db.js";

/*
 * `edge-names` (.pq Post-Quantum Name Service) reader.
 *
 * Account layouts and PDAs match `programs/edge-names/src/state.rs` byte for
 * byte. NamesConfig is 140 bytes (PQNAME01), NameRecord 122 bytes (PQNAME02)
 * and ReverseRecord 74 bytes (PQNAME03). All integers are little-endian.
 */

export const NAMES_CONFIG_DISCRIMINATOR = Buffer.from("PQNAME01", "ascii");
export const NAME_RECORD_DISCRIMINATOR = Buffer.from("PQNAME02", "ascii");
export const REVERSE_RECORD_DISCRIMINATOR = Buffer.from("PQNAME03", "ascii");

export const NAMES_CONFIG_SIZE = 140;
export const NAME_RECORD_SIZE = 122;
export const REVERSE_RECORD_SIZE = 74;

export const NAMES_CONFIG_SEED = Buffer.from("names-config", "utf8");
export const NAME_RECORD_SEED = Buffer.from("pq-name", "utf8");
export const REVERSE_RECORD_SEED = Buffer.from("pq-reverse", "utf8");

export const MAX_NAME_LEN = 32;
export const SHORT_NAME_MAX_LEN = 4;
export const BPS_DENOMINATOR = 10_000;
export const LAMPORTS_PER_EDGE = 1_000_000_000;

const PQ_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const DEFAULT_CONFIG_CACHE_TTL_MS = 5000;
const KNOWN_NAMES_LIMIT = 200;

/**
 * Canonicalizes a `.pq` name: trims, lowercases, strips one optional trailing
 * `.pq`, and validates `[a-z0-9-]` with no leading/trailing `-` and no `--`.
 * Throws a 400 http error when the name is invalid.
 */
export function normalizePqName(input) {
  if (typeof input !== "string") {
    throw httpError(400, "a .pq name is required");
  }
  let name = input.trim().toLowerCase();
  if (name.endsWith(".pq")) name = name.slice(0, -3);
  if (!PQ_NAME_PATTERN.test(name) || name.includes("--")) {
    throw httpError(400, "invalid .pq name");
  }
  return name;
}

/* ------------------------------------------------------------------ */
/* PDAs                                                                */
/* ------------------------------------------------------------------ */

/** Canonical NamesConfig PDA: `[b"names-config"]`. */
export function deriveNamesConfigPda(programId) {
  const programKey = toPublicKey(programId, "namesProgramId");
  return PublicKey.findProgramAddressSync([NAMES_CONFIG_SEED], programKey)[0];
}

/** Canonical NameRecord PDA: `[b"pq-name", name]`. */
export function deriveNameRecordPda(programId, rawName) {
  const programKey = toPublicKey(programId, "namesProgramId");
  const name = normalizePqName(rawName);
  return PublicKey.findProgramAddressSync(
    [NAME_RECORD_SEED, Buffer.from(name, "utf8")],
    programKey,
  )[0];
}

/** Canonical ReverseRecord PDA: `[b"pq-reverse", target]`. */
export function deriveReverseRecordPda(programId, target) {
  const programKey = toPublicKey(programId, "namesProgramId");
  const targetKey = toPublicKey(target, "target");
  return PublicKey.findProgramAddressSync(
    [REVERSE_RECORD_SEED, targetKey.toBuffer()],
    programKey,
  )[0];
}

/* ------------------------------------------------------------------ */
/* Binary decoders                                                     */
/* ------------------------------------------------------------------ */

function toAccountBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "base64");
  if (Array.isArray(data) && typeof data[0] === "string") {
    return Buffer.from(data[0], "base64");
  }
  return null;
}

function decodePubkey(buffer, offset, label) {
  try {
    return new PublicKey(buffer.subarray(offset, offset + 32)).toBase58();
  } catch {
    throw httpError(400, `${label} is not a valid public key`);
  }
}

function decodeNameField(buffer, lengthOffset, nameOffset, label) {
  const nameLen = buffer[lengthOffset];
  if (nameLen < 1 || nameLen > MAX_NAME_LEN) {
    throw httpError(400, `${label} name_len must be 1..=${MAX_NAME_LEN}`);
  }
  const name = buffer
    .subarray(nameOffset, nameOffset + nameLen)
    .toString("ascii");
  if (!PQ_NAME_PATTERN.test(name) || name.includes("--")) {
    throw httpError(400, `${label} name is invalid`);
  }
  return { nameLen, name };
}

/** Decodes the fixed 140-byte `NamesConfig` layout (PQNAME01). */
export function decodeNamesConfig(data) {
  const buffer = toAccountBuffer(data);
  if (!buffer || buffer.length < NAMES_CONFIG_SIZE) {
    throw httpError(
      400,
      `NamesConfig must be at least ${NAMES_CONFIG_SIZE} bytes`,
    );
  }
  if (!buffer.subarray(0, 8).equals(NAMES_CONFIG_DISCRIMINATOR)) {
    throw httpError(400, "NamesConfig discriminator mismatch");
  }
  const burnShareBps = buffer.readUInt16LE(120);
  if (burnShareBps > BPS_DENOMINATOR) {
    throw httpError(400, "NamesConfig burn_share_bps exceeds 10000");
  }
  return {
    authority: decodePubkey(buffer, 8, "NamesConfig authority"),
    burnSink: decodePubkey(buffer, 40, "NamesConfig burn_sink"),
    treasury: decodePubkey(buffer, 72, "NamesConfig treasury"),
    baseFeeLamports: buffer.readBigUInt64LE(104),
    shortFeeLamports: buffer.readBigUInt64LE(112),
    burnShareBps,
    totalRegistered: buffer.readBigUInt64LE(122),
    totalBurned: buffer.readBigUInt64LE(130),
    paused: buffer[138] !== 0,
    bump: buffer[139],
  };
}

/** Decodes the fixed 122-byte `NameRecord` layout (PQNAME02). */
export function decodeNameRecord(data) {
  const buffer = toAccountBuffer(data);
  if (!buffer || buffer.length < NAME_RECORD_SIZE) {
    throw httpError(
      400,
      `NameRecord must be at least ${NAME_RECORD_SIZE} bytes`,
    );
  }
  if (!buffer.subarray(0, 8).equals(NAME_RECORD_DISCRIMINATOR)) {
    throw httpError(400, "NameRecord discriminator mismatch");
  }
  const { nameLen, name } = decodeNameField(buffer, 88, 89, "NameRecord");
  return {
    owner: decodePubkey(buffer, 8, "NameRecord owner"),
    target: decodePubkey(buffer, 40, "NameRecord target"),
    registeredAt: Number(buffer.readBigInt64LE(72)),
    updatedAt: Number(buffer.readBigInt64LE(80)),
    nameLen,
    name,
    bump: buffer[121],
  };
}

/** Decodes the fixed 74-byte `ReverseRecord` layout (PQNAME03). */
export function decodeReverseRecord(data) {
  const buffer = toAccountBuffer(data);
  if (!buffer || buffer.length < REVERSE_RECORD_SIZE) {
    throw httpError(
      400,
      `ReverseRecord must be at least ${REVERSE_RECORD_SIZE} bytes`,
    );
  }
  if (!buffer.subarray(0, 8).equals(REVERSE_RECORD_DISCRIMINATOR)) {
    throw httpError(400, "ReverseRecord discriminator mismatch");
  }
  const { nameLen, name } = decodeNameField(buffer, 40, 41, "ReverseRecord");
  return {
    target: decodePubkey(buffer, 8, "ReverseRecord target"),
    nameLen,
    name,
    bump: buffer[73],
  };
}

/* ------------------------------------------------------------------ */
/* Service                                                             */
/* ------------------------------------------------------------------ */

function coerceAccountData(raw) {
  return toAccountBuffer(raw);
}

function lamportsToEdge(lamports) {
  return Number(lamports) / LAMPORTS_PER_EDGE;
}

function ownerMatches(info, programKey) {
  if (!info || !info.owner || !programKey) return false;
  try {
    return toPublicKey(info.owner, "owner").equals(programKey);
  } catch {
    return false;
  }
}

export function createNamesService(options = {}) {
  const rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const configTtlMs = options.cacheTtlMs ?? DEFAULT_CONFIG_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const dbOption = options.db ?? null;
  let connection = options.connection ?? null;
  let staticProgramKey = null;
  let resolvedProgramKey = null;
  let configCache = null;

  if (options.namesProgramId) {
    try {
      staticProgramKey = toPublicKey(options.namesProgramId, "namesProgramId");
    } catch {
      staticProgramKey = null;
    }
  }

  function currentProgramKey() {
    if (staticProgramKey) return staticProgramKey;
    if (resolvedProgramKey) return resolvedProgramKey;
    const text = resolveNamesProgramId();
    if (!text) return null;
    try {
      resolvedProgramKey = toPublicKey(text, "namesProgramId");
      return resolvedProgramKey;
    } catch {
      return null;
    }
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

  function getDbHandle() {
    return dbOption ?? getDb();
  }

  async function readAccountInfo(pubkey) {
    const conn = getConnection();
    if (typeof conn.getAccountInfo === "function") {
      return await withTimeout(
        conn.getAccountInfo(pubkey, "confirmed"),
        rpcTimeoutMs,
        "getAccountInfo timed out",
      );
    }
    if (typeof conn.getMultipleAccountsInfo === "function") {
      const infos = await withTimeout(
        conn.getMultipleAccountsInfo([pubkey], "confirmed"),
        rpcTimeoutMs,
        "getMultipleAccountsInfo timed out",
      );
      return Array.isArray(infos) ? (infos[0] ?? null) : null;
    }
    throw new Error("RPC connection unavailable");
  }

  async function readMultipleAccounts(pubkeys) {
    const conn = getConnection();
    if (typeof conn.getMultipleAccountsInfo === "function") {
      const infos = await withTimeout(
        conn.getMultipleAccountsInfo(pubkeys, "confirmed"),
        rpcTimeoutMs,
        "getMultipleAccountsInfo timed out",
      );
      return Array.isArray(infos) ? infos : [];
    }
    if (typeof conn.getMultipleAccounts === "function") {
      const result = await withTimeout(
        conn.getMultipleAccounts(pubkeys, "confirmed"),
        rpcTimeoutMs,
        "getMultipleAccounts timed out",
      );
      return Array.isArray(result?.value) ? result.value : [];
    }
    return await Promise.all(
      pubkeys.map(async (pubkey) => {
        try {
          return await readAccountInfo(pubkey);
        } catch {
          return null;
        }
      }),
    );
  }

  async function readConfig({ force = false } = {}) {
    const programKey = currentProgramKey();
    if (!programKey) return null;
    const ts = now();
    if (!force && configCache && configCache.expiresAt > ts) {
      return configCache.value;
    }
    try {
      const configPda = deriveNamesConfigPda(programKey);
      const info = await readAccountInfo(configPda);
      if (info && ownerMatches(info, programKey)) {
        const data = coerceAccountData(info.data);
        if (data) {
          const decoded = decodeNamesConfig(data);
          configCache = {
            value: decoded,
            expiresAt: ts + configTtlMs,
          };
          return decoded;
        }
      }
    } catch {
      /* graceful offline fallback */
    }
    return null;
  }

  function persistKnownName(name, owner, target) {
    try {
      rememberName(
        { name, owner, target, firstSeen: now() },
        getDbHandle(),
      );
    } catch {
      /* index persistence must never break reads */
    }
  }

  async function readVerifiedKnownNames(programKey) {
    if (!programKey) return [];
    let rows;
    try {
      rows = listKnownNames({ limit: KNOWN_NAMES_LIMIT, db: getDbHandle() });
    } catch {
      return [];
    }
    if (!rows.length) return [];
    const pdas = rows.map((row) =>
      deriveNameRecordPda(programKey, row.name),
    );
    let infos;
    try {
      infos = await readMultipleAccounts(pdas);
    } catch {
      return [];
    }
    const names = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const info = infos[i];
      if (!info || !ownerMatches(info, programKey)) continue;
      let record;
      try {
        record = decodeNameRecord(coerceAccountData(info.data));
      } catch {
        continue;
      }
      if (record.name !== row.name) continue;
      if (row.owner !== record.owner || row.target !== record.target) {
        persistKnownName(record.name, record.owner, record.target);
      }
      names.push({
        name: record.name,
        fqdn: `${record.name}.pq`,
        owner: record.owner,
        target: record.target,
        registeredAt: record.registeredAt,
        updatedAt: record.updatedAt,
        recordPda: pdas[i].toBase58(),
      });
    }
    names.sort((a, b) => b.registeredAt - a.registeredAt);
    return names;
  }

  async function getOverview() {
    const programKey = currentProgramKey();
    const programId = programKey ? programKey.toBase58() : null;
    const configPda = programKey
      ? deriveNamesConfigPda(programKey).toBase58()
      : null;
    const [config, names] = await Promise.all([
      readConfig({ force: true }),
      readVerifiedKnownNames(programKey),
    ]);
    return {
      programId,
      configPda,
      burnSinkPda: config ? config.burnSink : null,
      treasuryPda: config ? config.treasury : null,
      baseFeeEdge: config ? lamportsToEdge(config.baseFeeLamports) : 0,
      shortFeeEdge: config ? lamportsToEdge(config.shortFeeLamports) : 0,
      burnShareBps: config ? config.burnShareBps : 0,
      totalRegistered: config ? Number(config.totalRegistered) : 0,
      totalBurnedEdge: config ? lamportsToEdge(config.totalBurned) : 0,
      paused: config ? config.paused : false,
      online: Boolean(config),
      names,
    };
  }

  async function resolveName(rawName) {
    const name = normalizePqName(rawName);
    const fqdn = `${name}.pq`;
    const programKey = currentProgramKey();
    if (!programKey) {
      return { available: true, name, fqdn, feeEdge: null, recordPda: null };
    }
    const recordPda = deriveNameRecordPda(programKey, name);
    const recordPdaText = recordPda.toBase58();
    const [config, info] = await Promise.all([
      readConfig(),
      readAccountInfo(recordPda).catch((err) => {
        throw httpError(
          502,
          err?.message?.includes("timed out")
            ? "name lookup timed out"
            : "could not verify name on-chain",
        );
      }),
    ]);
    const feeEdge = config
      ? lamportsToEdge(
          name.length <= SHORT_NAME_MAX_LEN
            ? config.shortFeeLamports
            : config.baseFeeLamports,
        )
      : null;
    const available = {
      available: true,
      name,
      fqdn,
      feeEdge,
      recordPda: recordPdaText,
    };
    if (!info || !ownerMatches(info, programKey)) return available;
    const data = coerceAccountData(info.data);
    if (!data) return available;
    let record;
    try {
      record = decodeNameRecord(data);
    } catch {
      return available;
    }
    if (record.name !== name) return available;
    persistKnownName(name, record.owner, record.target);
    return {
      available: false,
      name,
      fqdn,
      owner: record.owner,
      target: record.target,
      registeredAt: record.registeredAt,
      updatedAt: record.updatedAt,
      recordPda: recordPdaText,
    };
  }

  async function reverseResolve(address) {
    const targetKey = toPublicKey(address, "address");
    const addressText = targetKey.toBase58();
    const empty = { address: addressText, name: null, fqdn: null };
    const programKey = currentProgramKey();
    if (!programKey) return empty;

    const reversePda = deriveReverseRecordPda(programKey, targetKey);
    let reverseInfo;
    try {
      reverseInfo = await readAccountInfo(reversePda);
    } catch {
      return empty;
    }
    if (!reverseInfo || !ownerMatches(reverseInfo, programKey)) return empty;
    let reverse;
    try {
      reverse = decodeReverseRecord(coerceAccountData(reverseInfo.data));
    } catch {
      return empty;
    }
    if (reverse.target !== addressText) return empty;

    // Verify the forward NameRecord still points at this address; a stale
    // reverse pointer must never resolve.
    const recordPda = deriveNameRecordPda(programKey, reverse.name);
    let recordInfo;
    try {
      recordInfo = await readAccountInfo(recordPda);
    } catch {
      return empty;
    }
    if (!recordInfo || !ownerMatches(recordInfo, programKey)) return empty;
    let record;
    try {
      record = decodeNameRecord(coerceAccountData(recordInfo.data));
    } catch {
      return empty;
    }
    if (record.name !== reverse.name || record.target !== addressText) {
      return empty;
    }
    persistKnownName(record.name, record.owner, record.target);
    return {
      address: addressText,
      name: reverse.name,
      fqdn: `${reverse.name}.pq`,
    };
  }

  async function recordRegistration(rawName) {
    const result = await resolveName(rawName);
    if (!result.available) {
      persistKnownName(result.name, result.owner, result.target);
    }
    return result;
  }

  return {
    get programId() {
      const key = currentProgramKey();
      return key ? key.toBase58() : null;
    },
    getOverview,
    resolveName,
    reverseResolve,
    recordRegistration,
  };
}
