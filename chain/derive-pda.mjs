#!/usr/bin/env node
// Deterministic Edgenet L1 PDA derivation + primordial-accounts.yml entry printer.
//
// Default keypair: <repo>/keys/bridge-program.json (i.e. /opt/pqsol/keys)
// Default output: YAML entry funding the edge-bridge vault PDA with 1,000,000,000 EDGE.
//
// Usage:
//   node derive-pda.mjs [--keypair FILE] [--amount LAMPORTS] [--format yaml|json]
//   node derive-pda.mjs --bridge-program-id PUBKEY [--amm-program-id PUBKEY]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const DEFAULT_AMOUNT = '1000000000000000000'; // 1,000,000,000 EDGE at 9 decimals
const MAX_U64 = 18446744073709551615n;

function usage() {
  return [
    'Usage: node derive-pda.mjs [options]',
    '',
    'Options:',
    '  -k, --keypair FILE           edge-bridge program keypair JSON',
    '      --bridge-program-id KEY  edge-bridge program id (instead of keypair)',
    '      --amm-keypair FILE       edge-amm program keypair JSON (default: ../keys/amm-program.json)',
    '      --amm-program-id KEY     edge-amm program id (instead of keypair)',
    '      --amount LAMPORTS        vault funding in lamports (default: 1000000000000000000)',
    '      --format yaml|json       output format (default: yaml)',
    '  -h, --help                   show this help',
  ].join('\n');
}

function loadWeb3() {
  const require = createRequire(import.meta.url);
  const candidates = [
    process.env.SOLANA_WEB3_PATH,
    '/opt/pqsol/launchpad/backend/node_modules/@solana/web3.js',
    path.join(ROOT, 'backend/node_modules/@solana/web3.js'),
    path.join(__dirname, '../backend/node_modules/@solana/web3.js'),
    '@solana/web3.js',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    'unable to load @solana/web3.js (tried /opt/pqsol/launchpad/backend/node_modules and ../backend/node_modules)',
  );
}

function parseArgs(argv) {
  const opts = {
    format: 'yaml',
    amount: DEFAULT_AMOUNT,
    bridgeKeypair: null,
    bridgeProgramId: null,
    ammKeypair: null,
    ammProgramId: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '-h':
      case '--help':
        process.stdout.write(`${usage()}\n`);
        process.exit(0);
        break;
      case '-k':
      case '--keypair':
        opts.bridgeKeypair = value();
        break;
      case '--bridge-program-id':
        opts.bridgeProgramId = value();
        break;
      case '--amm-keypair':
        opts.ammKeypair = value();
        break;
      case '--amm-program-id':
        opts.ammProgramId = value();
        break;
      case '--amount':
        opts.amount = value();
        break;
      case '--format':
        opts.format = value();
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`);
        if (opts.bridgeKeypair || opts.bridgeProgramId) {
          throw new Error(`unexpected positional argument: ${arg}`);
        }
        opts.bridgeKeypair = arg;
    }
  }
  if (!['yaml', 'json'].includes(opts.format)) {
    throw new Error(`unsupported --format: ${opts.format} (expected yaml or json)`);
  }
  if (!/^\d+$/.test(opts.amount)) {
    throw new Error(`invalid --amount: ${opts.amount}`);
  }
  const amount = BigInt(opts.amount);
  if (amount <= 0n || amount > MAX_U64) {
    throw new Error(`--amount out of u64 range: ${opts.amount}`);
  }
  opts.amount = amount.toString();
  return opts;
}

function pubkeyFromKeypairFile(web3, file) {
  if (!fs.existsSync(file)) {
    throw new Error(`keypair file not found: ${file}`);
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  let bytes;
  if (Array.isArray(parsed)) {
    bytes = Buffer.from(parsed);
  } else if (parsed && Array.isArray(parsed.secretKey)) {
    bytes = Buffer.from(parsed.secretKey);
  } else {
    throw new Error(`unsupported keypair JSON in ${file}`);
  }
  if (bytes.length < 64) {
    throw new Error(`invalid keypair length ${bytes.length} in ${file} (expected 64 bytes)`);
  }
  return new web3.PublicKey(bytes.subarray(32, 64));
}

function resolveProgram(web3, { keypair, programId, defaultKeypair, required }) {
  if (programId) return new web3.PublicKey(programId);
  const file = keypair || defaultKeypair;
  if (!file) {
    if (required) throw new Error('program keypair or program id required');
    return null;
  }
  if (!keypair && !required && !fs.existsSync(file)) return null;
  return pubkeyFromKeypairFile(web3, file);
}

function derivePda(web3, programId, seedStrings) {
  const seeds = seedStrings.map((seed) => Buffer.from(seed, 'utf8'));
  const [address, bump] = web3.PublicKey.findProgramAddressSync(seeds, programId);
  return { address: address.toBase58(), bump };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const web3 = loadWeb3();
  const defaultBridgeKeypair = path.join(ROOT, 'keys', 'bridge-program.json');
  const defaultAmmKeypair = path.join(ROOT, 'keys', 'amm-program.json');

  const bridgeProgram = resolveProgram(web3, {
    keypair: opts.bridgeKeypair,
    programId: opts.bridgeProgramId,
    defaultKeypair: defaultBridgeKeypair,
    required: true,
  });
  const ammProgram = resolveProgram(web3, {
    keypair: opts.ammKeypair,
    programId: opts.ammProgramId,
    defaultKeypair: defaultAmmKeypair,
    required: Boolean(opts.ammKeypair || opts.ammProgramId),
  });

  const bridgeConfig = derivePda(web3, bridgeProgram, ['edge-bridge-config']);
  const bridgeVault = derivePda(web3, bridgeProgram, ['edge-bridge-vault']);
  const ammConfig = ammProgram ? derivePda(web3, ammProgram, ['amm-config']) : null;
  const ammBurnSink = ammProgram ? derivePda(web3, ammProgram, ['amm-burn-sink']) : null;
  const ammTreasury = ammProgram ? derivePda(web3, ammProgram, ['amm-treasury']) : null;

  const yaml = [
    `${bridgeVault.address}:`,
    `  balance: ${opts.amount}`,
    `  owner: "${SYSTEM_PROGRAM_ID}"`,
    '  data: ""',
    '  executable: false',
    '',
  ].join('\n');

  if (opts.format === 'yaml') {
    process.stdout.write(yaml);
    return;
  }

  const result = {
    bridgeProgramId: bridgeProgram.toBase58(),
    bridgeConfigPda: bridgeConfig.address,
    bridgeConfigBump: bridgeConfig.bump,
    bridgeVaultPda: bridgeVault.address,
    bridgeVaultBump: bridgeVault.bump,
    ammProgramId: ammProgram ? ammProgram.toBase58() : null,
    ammConfigPda: ammConfig ? ammConfig.address : null,
    ammConfigBump: ammConfig ? ammConfig.bump : null,
    ammBurnSinkPda: ammBurnSink ? ammBurnSink.address : null,
    ammBurnSinkBump: ammBurnSink ? ammBurnSink.bump : null,
    ammTreasuryPda: ammTreasury ? ammTreasury.address : null,
    ammTreasuryBump: ammTreasury ? ammTreasury.bump : null,
    primordial: {
      address: bridgeVault.address,
      balance: opts.amount,
      owner: SYSTEM_PROGRAM_ID,
      data: '',
      executable: false,
    },
    yaml,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`derive-pda: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

