/* PQSOL Developer Docs — Core Protocol & RPC/SDK tabs (100% verified from live source). */
(() => {
  window.PQSOL_DOCS_TABS = window.PQSOL_DOCS_TABS || [];

  const C = {
    rpc: 'https://pqsol.xyz/rpc',
    ws: 'wss://pqsol.xyz/rpc',
    genesis: '5CBW3bqeDjRyN49hdLoCycZGhUgTRcwBw3PZgkmd1yCF',
    shred: '5209',
    agaveCommit: '5405d4ec0fa881ade66c0d1fa3a4273300b04924',
    agaveRepo: 'https://github.com/socialitehermit/pqsol-agave',
    entrypoint: 'pqsol.xyz:8201',
    knownVal: 'CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb',
    mainnetMint: 'kDSSosY1N6kYikrfgfLUnE587xqgXKZtdKjeXAupump',
    bridgeProg: 'ASQwY8JA3ieFwCwZQ16Ux4WUpTrn9CyoZjUSTuxXbq1V',
    bridgeVault: '5YXCMi8wod6adkCQbveQiKeXqmPubw8hghtK4VioMfbC',
    bridgeConfig: 'Bri8puQyC3qKG7gLwocjDJXpdkDjf2dxRaZdAaPSGDHG',
    mainnetVaultProg: '56j7apaSE8wDSJBNuCSFavNEPAeYFEn6WTWXLFus8ABC',
    ammProg: '6KVLS1MCAWVFaVvEKWT7YePB93QcFiP4aRnJCNMAp35K',
    ammConfig: 'HvSGaFCBCnzctLKRQq5EMqB9x7PkHYk1CPAqT262apji',
    burnSink: '5QJEtH3ZZYzsgqruUA5QhjsmfwyGGKj2UH7jxyXVFuXd',
    treasury: 'F5rGNALvz9aSLXTts11Sw7sbhLMBb6sHP12Vqupjg8yh',
    escrowProg: '6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS',
    namesProg: '8GnTdD3aTFvvfZZtVmSqvkq9W2CVWLvgoxkY8dki9ZSE',
    namesConfig: 'Dw3azdBEgH46NJ4mFYQCLLWRsNCj2PU97JuWRddicHAM',
    stakingPool: 'DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN',
    grantsWallet: '9SmCyd1TBA7ysXCVi3BCdwM2CDHaUitGZjkTpvHPtrYQ',
    foundationWallet: '1479c5ep2ycYTZmHRcUEosLn6Lzpg2J24HPhg2tdYcS',
    bootstrapVote: 'g4Jd7B3a1gDtRuFbYytEPngwdS7Ryva9VwtUygXToRR',
  };

  window.PQSOL_DOCS_TABS.push(
    {
      id: 'core',
      label: 'Core',
      title: 'PQSOL Core Protocol',
      kicker: 'PROTOCOL SPECIFICATION',
      desc: 'Agave 5 architecture, SIMD-0759 ML-DSA-44 Transaction V2 wire format, SBPFv3 programs, and tokenomics.',
      appHref: null,
      groups: [
        {
          label: 'Introduction',
          pages: [
            {
              slug: 'getting-started',
              title: 'Overview & Architecture',
              summary: 'Independent Slot-0 Agave 5 L1 with 200ms slots, native FIPS-204 ML-DSA-44 V2 transactions, SBPFv3 programs, and zero inflation.',
              pills: ['Agave 5.0.0-alpha.2', 'SIMD-0759 V2', 'ML-DSA-44', 'SBPFv3', '0% Inflation'],
              keywords: 'overview intro architecture agave 5 post quantum solana slot 0 genesis',
              body: `
                <div class="docs-endpoint-bar" aria-label="Live PQSOL endpoints">
                  <div class="docs-endpoint-cell">
                    <div>
                      <small>Public JSON-RPC · Keyless</small>
                      <code data-live="rpc">${C.rpc}</code>
                    </div>
                    <button type="button" class="docs-copy-btn" data-copy-live="rpc">Copy</button>
                  </div>
                  <div class="docs-endpoint-cell">
                    <div>
                      <small>WebSocket PubSub · 200ms</small>
                      <code data-live="ws">${C.ws}</code>
                    </div>
                    <button type="button" class="docs-copy-btn" data-copy-live="ws">Copy</button>
                  </div>
                </div>

                <div class="docs-cards">
                  <a class="docs-card" href="/docs/core/quickstart">
                    <span class="docs-card-num">01 · QUICKSTART</span>
                    <strong>First PQ Transaction</strong>
                    <span>Verify genesis, derive an ML-DSA-44 address, and submit a finalized V2 transaction in 60 seconds.</span>
                  </a>
                  <a class="docs-card" href="/docs/core/transactions-v2">
                    <span class="docs-card-num">02 · WIRE SPEC</span>
                    <strong>Transaction V2 (SIMD-0759)</strong>
                    <span>Byte-level layout of 0x82 V2 messages, 3,734-byte ML-DSA-44 typed signatures, and blake3 txids.</span>
                  </a>
                  <a class="docs-card" href="/docs/rpc/http-methods">
                    <span class="docs-card-num">03 · PLAYGROUND</span>
                    <strong>Live JSON-RPC Reference</strong>
                    <span>All 37 allowed HTTP methods, 10 WebSocket PubSub streams, and an interactive live RPC tester.</span>
                  </a>
                </div>

                <h2>What PQSOL Is</h2>
                <p>PQSOL (<code>$PQSOL</code>) is an independent Layer-1 blockchain launched from Slot 0 on <strong><a href="${C.agaveRepo}" target="_blank" rel="noopener">pqsol-agave</a></strong> (Agave 5.0.0-alpha.2 fork at commit <code>${C.agaveCommit}</code>). It runs the Solana SVM and SBPFv3 execution environment with <strong>all three post-quantum layers live</strong>: native <strong>FIPS-204 ML-DSA-44</strong> user &amp; admin transactions (SIMD-0759 V2), a SIMD-0772 auxiliary <strong>ML-DSA-44 consensus finality gate</strong> requiring &ge; 60% epoch stake before any validator roots a slot, and a standalone immutable <strong>2-of-2 XMSS-SHA256 Mainnet PDA Vault</strong> for 1:1 bridging — with 200ms slot cadence, fixed 1,000,000,000 supply, 0% inflation, and zero faucet.</p>
                <p>PQSOL is designed as a live, production post-quantum testing ground and L1 ecosystem built alongside Solana. Existing Solana tooling (<code>@solana/web3.js</code>, SPL Token, Stake Program, Wallet Standard, Solana CLI) works out of the box, while Transaction V2 lets any account sign natively with lattice-based ML-DSA-44 keys or execute atomic Ed25519-to-ML-DSA-44 migrations.</p>

                <h2>Protocol Parameters at a Glance</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Parameter</th><th>PQSOL Mainnet-0 Value</th><th>Notes</th></tr></thead>
                    <tbody>
                      <tr><td>Validator client</td><td><code>pqsol-agave</code> (Agave 5.0.0-alpha.2)</td><td><a href="${C.agaveRepo}/commit/${C.agaveCommit}" target="_blank" rel="noopener"><code>5405d4ec…b04924</code></a> · SIMD-0759 V2 + SIMD-0772 ML-DSA-44 finality gate (&ge; 60% stake)</td></tr>
                      <tr><td>Native gas coin</td><td><code>$PQSOL</code> (9 decimals)</td><td><code>1 PQSOL = 1,000,000,000</code> lamports</td></tr>
                      <tr><td>Solana Mainnet twin</td><td><code>$PQSOL</code> SPL (6 decimals)</td><td>Fixed <code>1,000,000,000</code> supply · 1:1 via TorusBridge</td></tr>
                      <tr><td>Signature schemes</td><td><code>ML-DSA-44</code> (0x01) + <code>Ed25519</code> (0x00)</td><td>Mixed/dual-key V2 transactions supported natively</td></tr>
                      <tr><td>Slot cadence</td><td><code>~200 ms</code></td><td>48M CU/slot · ~10,300 theoretical TPS capacity</td></tr>
                      <tr><td>Inflation schedule</td><td><code>0.0%</code> (<code>--inflation none</code>)</td><td>Staking funded by the 70 / 27 / 3 Ecosystem Fee Loop</td></tr>
                      <tr><td>Program ISA</td><td><code>SBPFv3</code> (<code>e_flags = 3</code>)</td><td>Compiled with <code>cargo-build-sbf --arch v3</code></td></tr>
                      <tr><td>Genesis hash</td><td><code data-live="genesis">${C.genesis}</code></td><td>Shred version <code data-live="shred">${C.shred}</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Ecosystem Architecture (9 Protocols)</h2>
                <p>Use the top documentation tabs to dive into any protocol's binary account layouts, instruction discriminators, PDA seeds, REST endpoints, and SDK examples:</p>
                <div class="docs-cards">
                  <a class="docs-card" href="/docs/lattice-wallet/overview"><span class="docs-card-num">CUSTODY</span><strong>Lattice Wallet</strong><span>ML-DSA-44 browser keystore (PBKDF2 600k + AES-256-GCM) &amp; Wallet Standard.</span></a>
                  <a class="docs-card" href="/docs/torus-bridge/overview"><span class="docs-card-num">BRIDGE</span><strong>TorusBridge</strong><span>1:1 Solana Mainnet ↔ PQSOL bridge with XMSS-SHA256 Mainnet vault.</span></a>
                  <a class="docs-card" href="/docs/locuspad/overview"><span class="docs-card-num">LAUNCHPAD</span><strong>LocusPad</strong><span>Fair-launch 1B fixed-supply tokens with 500k $PQSOL automatic graduation.</span></a>
                  <a class="docs-card" href="/docs/basisdex/overview"><span class="docs-card-num">DEX / AMM</span><strong>BasisDEX</strong><span>Constant-product native $PQSOL AMM with 80% fee burn and locked pools.</span></a>
                  <a class="docs-card" href="/docs/latch/overview"><span class="docs-card-num">ESCROW</span><strong>Latch</strong><span>Time, slot, and balance-gated conditional $PQSOL schedules.</span></a>
                  <a class="docs-card" href="/docs/stakepq/overview"><span class="docs-card-num">STAKING</span><strong>StakePQ</strong><span>Zero-inflation native delegation backed by the 70/27/3 fee loop.</span></a>
                  <a class="docs-card" href="/docs/pqns/overview"><span class="docs-card-num">IDENTITY</span><strong>PQNS</strong><span>On-chain .pq handles &amp; reverse records compatible with ML-DSA-44 PDAs.</span></a>
                  <a class="docs-card" href="/docs/pqscan/overview"><span class="docs-card-num">EXPLORER</span><strong>PQScan</strong><span>Block/tx/address explorer with V2 byte decoding and permanent SQLite archive.</span></a>
                  <a class="docs-card" href="/docs/pqnode/overview"><span class="docs-card-num">INFRASTRUCTURE</span><strong>PQNode</strong><span>1-command join.sh installer for non-voting RPC nodes &amp; validators.</span></a>
                </div>
              `,
            },
            {
              slug: 'quickstart',
              title: 'Quickstart (60s)',
              summary: 'Verify the live genesis hash, derive a deterministic ML-DSA-44 keypair, send a V2 transaction, and inspect its wire bytes.',
              pills: ['Node 20+', 'Zero-Dep', 'Live RPC'],
              keywords: 'quickstart tutorial first transaction curl sdk ml-dsa-44 verify genesis',
              body: `
                <h2>1. Verify Chain Identity via JSON-RPC</h2>
                <p>Before signing any transaction or bridging funds, always verify the endpoint's genesis hash matches <code>${C.genesis}</code> and inspect the latest finalized slot:</p>
                <div class="docs-code-group" data-code-tabs>
                  <pre data-tab="curl">curl -s ${C.rpc} \\
  -H 'Content-Type: application/json' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash","params":[]}'</pre>
                  <pre data-tab="JavaScript">const res = await fetch('${C.rpc}', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash', params: [] }),
});
const { result } = await res.json();
if (result !== '${C.genesis}') throw new Error('Genesis mismatch: ' + result);
console.log('Verified PQSOL mainnet-0:', result);</pre>
                  <pre data-tab="Solana CLI">solana config set --url ${C.rpc}
solana genesis-hash
solana slot --commitment finalized</pre>
                </div>

                <h2>2. Derive a Post-Quantum ML-DSA-44 Keypair</h2>
                <p>Every ML-DSA-44 keypair is deterministically derived from a 32-byte seed using domain-separated SHA-256 and FIPS-204 KeyGen, producing a 1,312-byte public key, 2,560-byte secret key, and a 32-byte System-Program PDA address:</p>
                <pre data-lang="javascript · @pqsol/sdk">import { randomBytes } from 'node:crypto';
import { deriveMlDsa44Keypair, PqsolClient } from '@pqsol/sdk';

const seed32 = randomBytes(32); // back this up offline!
const keypair = deriveMlDsa44Keypair(seed32);

console.log('PQSOL ML-DSA-44 address:', keypair.addressBase58);
console.log('PDA bump:', keypair.bump);
console.log('Public key bytes:', keypair.publicKey.length); // 1312</pre>

                <h2>3. Send a Native V2 ML-DSA-44 Transfer</h2>
                <p>Once your address holds native <code>$PQSOL</code> (bridged 1:1 from Solana Mainnet via <a href="/docs/torus-bridge/overview">TorusBridge</a>), send a native transfer signed directly by ML-DSA-44:</p>
                <pre data-lang="javascript · @pqsol/sdk">const client = new PqsolClient('${C.rpc}');
const recipient = 'DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN';

// 0.1 PQSOL = 100,000,000 lamports (9 decimals)
const sent = await client.sendTransferPq(keypair, recipient, 100_000_000n);
console.log('V2 blake3 txid:', sent.txid);
console.log('Wire size:', sent.wireBytes.length, 'bytes'); // ~3,898 B</pre>

                <h2>4. Inspect a Real Finalized V2 Transaction</h2>
                <p>Pass <code>"maxSupportedTransactionVersion": 2</code> to <code>getTransaction</code> so Agave returns the raw V2 ML-DSA-44 payload:</p>
                <pre data-lang="shell · curl">curl -s ${C.rpc} \\
  -H 'Content-Type: application/json' \\
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "getTransaction",
    "params": ["&lt;V2_TXID&gt;", {"encoding": "base64", "maxSupportedTransactionVersion": 2, "commitment": "finalized"}]
  }'</pre>
                <div class="docs-callout">
                  <strong>Zero-Dependency CLI Alternative</strong>
                  Want to test without installing npm packages? Jump to <a href="/docs/rpc/pqsol-mjs">pqsol.mjs starter</a> to download a single zero-dependency Node 20 script that verifies genesis, locates the latest finalized V2 ML-DSA-44 block, and parses every <code>0x82</code> byte locally.
                </div>
              `,
            },
            {
              slug: 'constants',
              title: 'Network Identity & Registry',
              summary: 'Authoritative live registry of PQSOL Mainnet-0 genesis, shred version, SBPFv3 program IDs, PDAs, quorum keys, and fee-loop wallets.',
              pills: ['Live Hydrated', 'Mainnet-0', 'Verifiable'],
              keywords: 'constants genesis hash shred version program ids pdas addresses registry',
              body: `
                <h2>Live Network &amp; Program Registry</h2>
                <p>Every identifier below is hydrated live from <code>/api/network</code>, <code>/bridge-programs.json</code>, and <code>/api/staking</code>. Always cross-check these values before signing transactions or deploying integrations.</p>
                <div class="docs-ref-list" id="docsLiveRegistry"></div>

                <h2>Canonical Program &amp; Token Constants</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Constant</th><th>Value</th><th>Program / Layer</th></tr></thead>
                    <tbody>
                      <tr><td><code>SystemProgram</code></td><td><code>11111111111111111111111111111111</code></td><td>Native L1 + ML-DSA-44 PDA derivation</td></tr>
                      <tr><td><code>StakeProgram</code></td><td><code>Stake11111111111111111111111111111111111111</code></td><td>StakePQ native delegation</td></tr>
                      <tr><td><code>SPL Token Program</code></td><td><code>TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA</code></td><td>LocusPad / BasisDEX pool vaults</td></tr>
                      <tr><td><code>Memo Program</code></td><td><code>MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr</code></td><td>TorusBridge <code>edge:1:&lt;recipient&gt;</code> deposit memo</td></tr>
                      <tr><td><code>Native Lamports / PQSOL</code></td><td><code>1,000,000,000</code> (10<sup>9</sup>)</td><td>L1 gas, AMM, escrow, staking</td></tr>
                      <tr><td><code>Mainnet SPL Raw / PQSOL</code></td><td><code>1,000,000</code> (10<sup>6</sup>)</td><td>Solana Mainnet Pump.fun twin</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
          ],
        },
        {
          label: 'Protocol Core',
          pages: [
            {
              slug: 'accounts',
              title: 'Accounts, State & Rent',
              summary: 'How PQSOL stores state in Solana SVM accounts, rent exemption thresholds, and how off-curve ML-DSA-44 PDAs act as first-class signers.',
              pills: ['SVM State', 'Off-Curve PDAs', 'Rent-Exempt'],
              keywords: 'accounts state rent exemption lamports off-curve pda ml-dsa-44 owner executable',
              body: `
                <h2>Account Model</h2>
                <p>PQSOL inherits the Solana Virtual Machine (SVM) account model unchanged: every piece of on-chain state is a flat byte array stored in an account keyed by a 32-byte address, with an explicit <code>owner</code> program, <code>lamports</code> balance, and <code>executable</code> flag.</p>
                <ul>
                  <li><strong>Stateless programs:</strong> All 5 custom PQSOL programs are executable SBPFv3 accounts. Mutable state lives strictly in deterministic Program Derived Addresses (PDAs) owned by each program.</li>
                  <li><strong>System-owned vaults:</strong> Native <code>$PQSOL</code> liquidity vaults (<code>BridgeVault</code>, <code>EdgeVault</code>, <code>EscrowVault</code>, <code>BurnSink</code>, <code>Treasury</code>) are 0-byte accounts owned by <code>SystemProgram</code>, signed out via <code>invoke_signed</code>.</li>
                  <li><strong>No rent collection:</strong> All newly created accounts must be funded with at least 2 years of rent exemption (<code>getMinimumBalanceForRentExemption(space)</code>). Stake accounts require <code>2,282,880</code> lamports (<code>0.00228288 PQSOL</code>) for rent.</li>
                </ul>

                <h2>Off-Curve ML-DSA-44 Signer Addresses</h2>
                <p>Unlike legacy Ed25519 accounts (whose 32-byte address is an Ed25519 curve point), an ML-DSA-44 public key is <strong>1,312 bytes</strong>. Under SIMD-0759, its 32-byte on-chain address is derived as a System-Program PDA:</p>
                <pre data-lang="pseudocode">pk_hash          = SHA256(ml_dsa_44_public_key_1312_bytes)
(address, bump)  = findProgramAddress(
                     ["typed-signer", 0x01, pk_hash],
                     SystemProgram::ID
                   )</pre>
                <div class="docs-callout is-warn">
                  <strong>Critical Rule for Program Authors: Never Assert <code>is_on_curve()</code></strong>
                  Because ML-DSA-44 addresses are PDAs, they are mathematically guaranteed to be <strong>off the Ed25519 curve</strong>. Every PQSOL program (<code>edge-bridge</code>, <code>edge-amm</code>, <code>edge-escrow</code>, <code>edge-names</code>) accepts off-curve addresses as signers, creators, and SPL token owners. When creating Associated Token Accounts (ATAs) for ML-DSA-44 users, always pass <code>allowOwnerOffCurve = true</code>.
                </div>

                <h2>Key Account Sizes Across PQSOL</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account</th><th>Program</th><th>Discriminator</th><th>Size (Bytes)</th></tr></thead>
                    <tbody>
                      <tr><td><code>BridgeConfig</code></td><td><code>edge-bridge</code></td><td><code>EDGBRG01</code></td><td><code>147</code></td></tr>
                      <tr><td><code>ProcessedDeposit</code></td><td><code>edge-bridge</code></td><td><code>EDGDEP01</code></td><td><code>56</code></td></tr>
                      <tr><td><code>VaultConfig</code> (Mainnet)</td><td><code>edge-mainnet-vault</code></td><td><code>PQMVLT01</code></td><td><code>491</code></td></tr>
                      <tr><td><code>UnlockProposal</code> (Mainnet)</td><td><code>edge-mainnet-vault</code></td><td><code>PQMPRP01</code></td><td><code>5,147</code></td></tr>
                      <tr><td><code>ProcessedReturn</code> (Mainnet)</td><td><code>edge-mainnet-vault</code></td><td><code>PQMDON01</code></td><td><code>80</code></td></tr>
                      <tr><td><code>MarketConfig</code></td><td><code>edge-amm</code></td><td><code>EDGAMM01</code></td><td><code>146</code></td></tr>
                      <tr><td><code>Pool</code></td><td><code>edge-amm</code></td><td><code>EDGPOL01</code></td><td><code>396</code></td></tr>
                      <tr><td><code>EscrowAccount</code></td><td><code>edge-escrow</code></td><td><code>EDGESC01</code></td><td><code>188</code></td></tr>
                      <tr><td><code>NamesConfig</code></td><td><code>edge-names</code></td><td><code>PQNAME01</code></td><td><code>140</code></td></tr>
                      <tr><td><code>NameRecord</code></td><td><code>edge-names</code></td><td><code>PQNAME02</code></td><td><code>122</code></td></tr>
                      <tr><td><code>ReverseRecord</code></td><td><code>edge-names</code></td><td><code>PQNAME03</code></td><td><code>74</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'transactions-v2',
              title: 'Transaction V2 & ML-DSA-44',
              summary: 'Exact SIMD-0759 Transaction V2 binary wire format, ML-DSA-44 FIPS-204 signing context, blake3 txid hashing, and shred MTU limits.',
              pills: ['SIMD-0759', 'FIPS-204', '0x82 Wire', '3,898 B / 4,928 B'],
              keywords: 'v2 transaction wire format 0x82 ml-dsa-44 simd-0759 blake3 signature 2420 1312 mtu shred',
              body: `
                <h2>Why Transaction V2 Exists</h2>
                <p>Legacy Solana V0 transactions hardcode a 1,232-byte packet cap and fixed 64-byte Ed25519 signatures. A single FIPS-204 <strong>ML-DSA-44</strong> public key is <code>1,312</code> bytes and its signature is <code>2,420</code> bytes (<code>3,734</code> bytes combined with its scheme tag and PDA bump). PQSOL runs Agave 5 with <strong>SIMD-0759 Transaction V2</strong> enabled natively at consensus, raising the transaction wire budget to fit full post-quantum signatures inside a 4-shred payload (<code>4,928</code> bytes max).</p>

                <h2>Exact V2 Binary Wire Format</h2>
                <p>A Transaction V2 packet is serialized as raw <code>messageBytes || typedSignatures</code> with <strong>no compact-u16 signature count prefix</strong> (the count is read directly from <code>header.num_required_signatures</code>):</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Offset</th><th>Field</th><th>Type / Length</th><th>Description</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>version_prefix</code></td><td><code>u8</code> (<code>0x82</code>)</td><td><code>MESSAGE_VERSION_PREFIX (0x80) | 2</code></td></tr>
                      <tr><td><code>1</code></td><td><code>num_required_signatures</code></td><td><code>u8</code></td><td>Total signers (each has 1 entry in <code>typedSignatures</code>)</td></tr>
                      <tr><td><code>2</code></td><td><code>num_readonly_signed</code></td><td><code>u8</code></td><td>Number of read-only signed accounts</td></tr>
                      <tr><td><code>3</code></td><td><code>num_readonly_unsigned</code></td><td><code>u8</code></td><td>Number of read-only unsigned accounts</td></tr>
                      <tr><td><code>4..8</code></td><td><code>config_mask</code></td><td><code>u32 LE</code></td><td>Bitmask of inline runtime config values (e.g. CU limit, loaded accounts size)</td></tr>
                      <tr><td><code>8..40</code></td><td><code>recent_blockhash</code></td><td><code>[u8; 32]</code></td><td>Recent finalized/confirmed PQSOL blockhash</td></tr>
                      <tr><td><code>40</code></td><td><code>num_instructions</code></td><td><code>u8</code></td><td>Count of compiled instructions (<code>M</code>)</td></tr>
                      <tr><td><code>41</code></td><td><code>num_account_keys</code></td><td><code>u8</code></td><td>Count of static account keys (<code>N</code>)</td></tr>
                      <tr><td><code>42..42+32N</code></td><td><code>account_keys</code></td><td><code>[Pubkey; N]</code></td><td>Ordered: writable signers, readonly signers, writable non-signers, readonly non-signers</td></tr>
                      <tr><td>variable</td><td><code>config_values</code></td><td><code>[u32 LE; popcount(mask)]</code></td><td>One 4-byte LE value per set bit in <code>config_mask</code></td></tr>
                      <tr><td>variable</td><td><code>wire_ix_headers</code></td><td><code>[4 bytes; M]</code></td><td>Per instruction: <code>[program_idx(u8), num_accounts(u8), data_len(u16 LE)]</code></td></tr>
                      <tr><td>variable</td><td><code>ix_payloads</code></td><td>variable</td><td>Concatenated <code>[account_indices(num_accounts), data(data_len)]</code> per instruction</td></tr>
                      <tr><td>tail</td><td><code>typed_signatures</code></td><td>variable</td><td><code>num_required_signatures</code> consecutive typed signature entries (below)</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Typed Signature Entries</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Scheme Byte</th><th>Algorithm</th><th>Wire Layout</th><th>Total Size</th></tr></thead>
                    <tbody>
                      <tr><td><code>0x00</code></td><td>Ed25519 (classical)</td><td><code>[0x00, signature(64)]</code></td><td><code>65 B</code></td></tr>
                      <tr><td><code>0x01</code></td><td>ML-DSA-44 (FIPS-204)</td><td><code>[0x01, bump(1), public_key(1312), signature(2420)]</code></td><td><code>3,734 B</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Signing Context &amp; BLAKE3 Transaction ID</h2>
                <p>ML-DSA-44 signatures bind the signer's 32-byte PDA address into the FIPS-204 domain context, preventing cross-account signature malleability. Transaction IDs are computed over the message bytes (not the signature), eliminating signature malleability entirely:</p>
                <pre data-lang="javascript · exact SIMD-0759 derivation">// 1. Key derivation from 32-byte seed
const xi = sha256(concat(utf8('solana-ml-dsa-44-key-derive-v1'), seed32));
const { publicKey, secretKey } = ml_dsa44.keygen(xi); // 1312 B, 2560 B

// 2. Address PDA derivation
const [address, bump] = PublicKey.findProgramAddressSync(
  [utf8('typed-signer'), Uint8Array.of(0x01), sha256(publicKey)],
  SystemProgram.programId
);

// 3. Domain-bound ML-DSA-44 signature
const sig2420 = ml_dsa44.sign(messageBytes, secretKey, address.toBytes());

// 4. Deterministic V2 transaction ID (signature-independent!)
const txid = base58Encode(blake3(concat(utf8('solana-tx-message-v1'), messageBytes)));</pre>

                <h2>Size &amp; Shred MTU Budget</h2>
                <p>A typical single-signer ML-DSA-44 native transfer is <strong>3,898 bytes</strong> (<code>164 B</code> V2 message + <code>3,734 B</code> typed signature), comfortably within the <strong>4,928-byte</strong> 4-shred payload budget (leaving <code>1,030 B</code> of headroom for multi-instruction DeFi payloads, PDA accounts, or a second classical Ed25519 co-signer).</p>
              `,
            },
            {
              slug: 'dual-key-migration',
              title: 'Dual-Key Q-Day Migration',
              summary: 'Sweep funds from a classical Ed25519 wallet into a post-quantum ML-DSA-44 address in a single atomic mixed-signer V2 transaction.',
              pills: ['Ed25519 + ML-DSA-44', 'Atomic Sweep', 'Mixed V2'],
              keywords: 'q-day migration dual key sweep ed25519 ml-dsa-44 mixed signers atomic upgrade',
              body: `
                <h2>Why Mixed-Scheme V2 Transactions Matter</h2>
                <p>When quantum computers threaten elliptic-curve cryptography, networks need a clean upgrade path from Ed25519 to lattice keys without freezing accounts or requiring a trusted custodian. Because PQSOL's V2 format tags every signature individually (<code>0x00</code> for Ed25519, <code>0x01</code> for ML-DSA-44), a single transaction can require <strong>both</strong> an Ed25519 signer and an ML-DSA-44 signer simultaneously.</p>

                <h2>How an Atomic Q-Day Sweep Works</h2>
                <ol>
                  <li>The <strong>ML-DSA-44 account</strong> acts as fee payer (<code>signer[0]</code>, scheme <code>0x01</code>, <code>3,734 B</code>) or co-signer, proving liveness and ownership of the quantum-safe destination.</li>
                  <li>The legacy <strong>Ed25519 wallet</strong> (e.g. Phantom, Solflare, or a local keypair) signs as <code>signer[1]</code> (scheme <code>0x00</code>, <code>65 B</code>), authorizing a <code>SystemProgram.transfer</code> (and any SPL token transfers) out of the classical account.</li>
                  <li>Total dual-signer overhead is <code>3,734 + 65 = 3,799 B</code> of signatures, still well inside the <code>4,928 B</code> V2 wire limit.</li>
                </ol>

                <pre data-lang="javascript · @pqsol/sdk dual-key sweep">import { Keypair, SystemProgram } from '@solana/web3.js';
import { PqsolClient, deriveMlDsa44Keypair, buildSignedV2Transaction } from '@pqsol/sdk';

const client = new PqsolClient('${C.rpc}');
const legacyEd = Keypair.fromSecretKey(legacySecret64);
const quantumPq = deriveMlDsa44Keypair(seed32);

const balance = await client.getBalance(legacyEd.publicKey.toBase58());
const { value } = await client.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);

// ML-DSA-44 pays gas so legacy Ed25519 sweeps 100% of its lamports to 0
const ix = SystemProgram.transfer({
  fromPubkey: legacyEd.publicKey,
  toPubkey: quantumPq.address,
  lamports: Number(balance),
});

const built = buildSignedV2Transaction({
  feePayer: quantumPq.addressBase58,
  recentBlockhash: value.blockhash,
  instructions: [ix],
  signers: [
    quantumPq, // 0x01 ML-DSA-44 (3,734 B)
    { scheme: 0, address: legacyEd.publicKey, secretKey: legacyEd.secretKey }, // 0x00 Ed25519 (65 B)
  ],
});

const txid = await client.sendV2Transaction(built);
console.log('Atomic Q-day sweep finalized:', txid);</pre>

                <div class="docs-callout">
                  <strong>Try It Live in Lattice Wallet</strong>
                  <a href="/wallet">Lattice Wallet</a> includes a built-in Q-day migration flow: generate an encrypted ML-DSA-44 wallet in your browser, connect an Ed25519 wallet, and sweep balances in one verified V2 transaction inspectable on <a href="/explorer">PQScan</a>.
                </div>
              `,
            },
            {
              slug: 'fees-and-burn',
              title: 'Fees, Compute & Tokenomics',
              summary: 'Zero inflation, 48M CU/slot compute limits, 80% permanent app-level $PQSOL burn, and the 70 / 27 / 3 Ecosystem Fee Loop.',
              pills: ['0% Inflation', '80% Burn', '70/27/3 Loop', '48M CU/slot'],
              keywords: 'fees burn sink treasury inflation tokenomics compute units 70 27 3 loop',
              body: `
                <h2>Zero Inflation &amp; Fixed 1B Supply</h2>
                <p>PQSOL runs with <code>--inflation none</code>. Total supply is permanently capped at <strong>1,000,000,000 $PQSOL</strong>, matched 1:1 with the Solana Mainnet SPL mint <code>${C.mainnetMint}</code> and seeded directly into the <code>edge-bridge</code> vault PDA at Slot 0. No validator or authority can mint new <code>$PQSOL</code>.</p>

                <h2>Two Distinct On-Chain Fee Flows</h2>
                <p>PQSOL separates <strong>app-level deflationary burn</strong> from <strong>protocol-level ecosystem sustainability</strong>:</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Flow</th><th>Source</th><th>Split</th><th>Enforcement</th></tr></thead>
                    <tbody>
                      <tr>
                        <td><strong>App-Level Burn (80 / 20)</strong></td>
                        <td>LocusPad (1,000 $PQSOL launch), BasisDEX (1% swap fee), PQNS (500 / 2,500 $PQSOL registration)</td>
                        <td><code>80%</code> BurnSink · <code>20%</code> Treasury</td>
                        <td>Hardcoded in <code>edge-amm</code> &amp; <code>edge-names</code>. <code>BurnSink</code> (<code>${C.burnSink}</code>) has <strong>no withdraw instruction</strong>.</td>
                      </tr>
                      <tr>
                        <td><strong>Ecosystem Fee Loop (70 / 27 / 3)</strong></td>
                        <td>Continuous L1 ecosystem revenues distributed per epoch</td>
                        <td><code>70%</code> Validators &amp; Delegators · <code>27%</code> Grants &amp; Bounties · <code>3%</code> Foundation</td>
                        <td>Public ML-DSA-44 pool wallets tracked live on <a href="/network">Network</a> and <code>/api/staking</code>.</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <h2>Compute Budget &amp; Throughput</h2>
                <ul>
                  <li><strong>Block CU limit:</strong> <code>48,000,000</code> compute units per slot (~200ms).</li>
                  <li><strong>V2 inline compute config:</strong> Transaction V2 carries compute unit limits and loaded-account data limits directly in the header <code>config_mask</code> bitmask (avoiding extra <code>ComputeBudgetProgram</code> instruction overhead).</li>
                  <li><strong>Base signature fee:</strong> <code>5,000</code> lamports (<code>0.000005 PQSOL</code>) per signature, with standard Solana prioritization fees supported via <code>getRecentPrioritizationFees</code>.</li>
                </ul>
              `,
            },
            {
              slug: 'programs',
              title: 'SBPFv3 Programs & Deployment',
              summary: 'Compiling and deploying SBPFv3 Rust smart contracts on PQSOL, PDA design rules, and the 5 live protocol programs.',
              pills: ['SBPFv3', 'e_flags=3', 'Rust', 'cargo-build-sbf'],
              keywords: 'programs sbpfv3 rust deploy cargo-build-sbf pdas elf e_flags',
              body: `
                <h2>SBPFv3 Compilation Target</h2>
                <p>All native PQSOL programs compile to <strong>SBPFv3</strong> (<code>e_flags = 3</code>) using Solana Platform Tools <code>v1.57+</code>. Programs use zero-dependency <code>solana-program</code> crates with explicit little-endian byte packing and 8-byte ASCII discriminators.</p>
                <pre data-lang="shell · build & deploy SBPFv3">solana config set --url ${C.rpc}
cargo-build-sbf --arch v3 --tools-version v1.57
solana program deploy target/deploy/your_program.so</pre>

                <h2>Deployed Protocol Programs</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Crate</th><th>Protocol</th><th>Network</th><th>Program ID</th><th>ELF Size</th></tr></thead>
                    <tbody>
                      <tr><td><code>edge-bridge</code></td><td><a href="/docs/torus-bridge/edge-bridge">TorusBridge L1</a></td><td>PQSOL L1</td><td><code>${C.bridgeProg}</code></td><td><code>82,960 B</code> (v3)</td></tr>
                      <tr><td><code>edge-mainnet-vault</code></td><td><a href="/docs/torus-bridge/mainnet-xmss">TorusBridge XMSS</a></td><td>Solana Mainnet</td><td><code>${C.mainnetVaultProg}</code></td><td><code>111,376 B</code> (v0)</td></tr>
                      <tr><td><code>edge-amm</code></td><td><a href="/docs/locuspad/overview">LocusPad</a> &amp; <a href="/docs/basisdex/overview">BasisDEX</a></td><td>PQSOL L1</td><td><code>${C.ammProg}</code></td><td><code>128,448 B</code> (v3)</td></tr>
                      <tr><td><code>edge-escrow</code></td><td><a href="/docs/latch/program-spec">Latch</a></td><td>PQSOL L1</td><td><code>${C.escrowProg}</code></td><td><code>78,904 B</code> (v3)</td></tr>
                      <tr><td><code>edge-names</code></td><td><a href="/docs/pqns/program-spec">PQNS</a></td><td>PQSOL L1</td><td><code>${C.namesProg}</code></td><td><code>97,832 B</code> (v3)</td></tr>
                    </tbody>
                  </table>
                </div>

                <div class="docs-callout is-sec">
                  <strong>Post-Quantum Program Checklist</strong>
                  1. Never reject off-curve signer pubkeys (<code>Pubkey::is_on_curve()</code> returns <code>false</code> for ML-DSA-44 addresses).<br />
                  2. Validate PDA bumps against stored canonical bumps on every instruction.<br />
                  3. Use dust-safe PDA creation (check existing lamports, top up deficit, then <code>allocate</code> + <code>assign</code>) so griefing pre-funded PDAs cannot DoS initialization.
                </div>
              `,
            },
          ],
        },
      ],
    },
    {
      id: 'rpc',
      label: 'RPC & SDK',
      title: 'RPC, WebSockets & SDK',
      kicker: 'DEVELOPER APIS',
      desc: 'Public JSON-RPC (37 methods), WebSocket PubSub (10 methods), REST API, @pqsol/sdk, and pqsol.mjs.',
      appHref: '/network',
      appLabel: 'Network Telemetry',
      groups: [
        {
          label: 'RPC Reference',
          pages: [
            {
              slug: 'http-methods',
              title: 'HTTP JSON-RPC & Playground',
              summary: 'Public keyless JSON-RPC 2.0 endpoint at https://pqsol.xyz/rpc — all 37 allowed methods, rate limits, batching, and live interactive tester.',
              pills: ['POST /rpc', '37 Methods', '120 req/min', 'Max Batch 10'],
              keywords: 'json-rpc http methods getTransaction getAccountInfo sendTransaction rate limit playground',
              body: `
                <div class="docs-endpoint-bar">
                  <div class="docs-endpoint-cell">
                    <div><small>HTTP JSON-RPC 2.0</small><code data-live="rpc">${C.rpc}</code></div>
                    <button type="button" class="docs-copy-btn" data-copy-live="rpc">Copy</button>
                  </div>
                  <div class="docs-endpoint-cell">
                    <div><small>Rate Limit &amp; Caps</small><code>120 req/min/IP · 10 batch · 256 KiB</code></div>
                    <button type="button" class="docs-copy-btn" data-copy="${C.rpc}">Copy URL</button>
                  </div>
                </div>

                <h2>Interactive Live JSON-RPC Playground</h2>
                <p>Run real JSON-RPC requests straight against <code>${C.rpc}</code> and inspect the raw validator response:</p>
                <div class="docs-rpc-lab" id="docsRpcLab">
                  <div class="docs-rpc-lab-head">
                    <strong>Live PQSOL Mainnet-0 RPC Tester</strong>
                    <span class="docs-pill is-accent">POST ${C.rpc}</span>
                  </div>
                  <div class="docs-rpc-lab-controls">
                    <select id="docsRpcMethod" aria-label="RPC method">
                      <option value="getGenesisHash">getGenesisHash</option>
                      <option value="getSlot">getSlot</option>
                      <option value="getEpochInfo">getEpochInfo</option>
                      <option value="getInflationRate">getInflationRate</option>
                      <option value="getRecentPerformanceSamples">getRecentPerformanceSamples</option>
                      <option value="getBalance">getBalance (Bridge Vault)</option>
                      <option value="getVersion">getVersion</option>
                      <option value="getVoteAccounts">getVoteAccounts</option>
                    </select>
                    <input type="text" id="docsRpcParams" value="[]" aria-label="JSON params array" />
                    <button type="button" class="button btn-sm" id="docsRpcSend">Send Request</button>
                  </div>
                  <pre class="docs-rpc-lab-out" id="docsRpcOut">// Select a method and click "Send Request" to query live PQSOL Mainnet-0.</pre>
                </div>

                <h2>Allowed HTTP Methods (37 Total)</h2>
                <p>The public proxy enforces a strict method allowlist (administrative and faucet methods are permanently disabled). Every batch item consumes 1 rate-limit token, and responses include <code>X-RateLimit-Limit</code> and <code>X-RateLimit-Remaining</code> headers.</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Category</th><th>Allowed Methods</th></tr></thead>
                    <tbody>
                      <tr><td><strong>Cluster &amp; Health</strong></td><td><code>getHealth</code>, <code>getVersion</code>, <code>getGenesisHash</code>, <code>getIdentity</code>, <code>getClusterNodes</code>, <code>getVoteAccounts</code>, <code>getHighestSnapshotSlot</code>, <code>getSupply</code>, <code>getInflationRate</code>, <code>getEpochSchedule</code></td></tr>
                      <tr><td><strong>Slots &amp; Blocks</strong></td><td><code>getSlot</code>, <code>getSlotLeader</code>, <code>getBlockHeight</code>, <code>getBlockTime</code>, <code>getTransactionCount</code>, <code>getEpochInfo</code>, <code>getBlock</code>, <code>getBlocks</code>, <code>getRecentPerformanceSamples</code></td></tr>
                      <tr><td><strong>Accounts &amp; Rent</strong></td><td><code>getBalance</code>, <code>getAccountInfo</code>, <code>getMultipleAccounts</code>, <code>getProgramAccounts</code>, <code>getMinimumBalanceForRentExemption</code></td></tr>
                      <tr><td><strong>SPL Tokens</strong></td><td><code>getTokenAccountBalance</code>, <code>getTokenAccountsByOwner</code>, <code>getTokenSupply</code>, <code>getTokenLargestAccounts</code></td></tr>
                      <tr><td><strong>Transactions &amp; Fees</strong></td><td><code>getLatestBlockhash</code>, <code>isBlockhashValid</code>, <code>getSignaturesForAddress</code>, <code>getSignatureStatuses</code>, <code>getTransaction</code>, <code>getRecentPrioritizationFees</code>, <code>getFeeForMessage</code>, <code>simulateTransaction</code>, <code>sendTransaction</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>V2 Transaction Queries</h2>
                <p>Whenever calling <code>getTransaction</code> or <code>getBlock</code>, always include <code>"maxSupportedTransactionVersion": 2</code> so Agave returns SIMD-0759 ML-DSA-44 transactions instead of throwing a version error.</p>

                <h2>Proxy Error Codes</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>HTTP</th><th>JSON-RPC Code</th><th>Cause</th></tr></thead>
                    <tbody>
                      <tr><td><code>400</code></td><td><code>-32700</code></td><td>Malformed JSON body</td></tr>
                      <tr><td><code>400</code></td><td><code>-32600</code></td><td>Invalid request object, empty batch, or batch &gt; 10 items</td></tr>
                      <tr><td><code>403</code></td><td><code>-32601</code></td><td>Method not in the 37-method public allowlist</td></tr>
                      <tr><td><code>413</code></td><td><code>-32600</code></td><td>Body exceeds 256 KiB cap</td></tr>
                      <tr><td><code>429</code></td><td><code>-32005</code></td><td>Per-IP rate limit exceeded (<code>Retry-After</code> header returned)</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'websockets',
              title: 'WebSocket PubSub',
              summary: 'Real-time 200ms slot, account, log, and signature subscriptions over wss://pqsol.xyz/rpc.',
              pills: ['WSS /rpc', '10 Methods', '200ms Streams'],
              keywords: 'websocket pubsub slotSubscribe accountSubscribe logsSubscribe signatureSubscribe rootSubscribe',
              body: `
                <h2>Endpoint &amp; Allowed Subscriptions</h2>
                <p>Connect any standard Solana WebSocket client to <code>${C.ws}</code>. The WebSocket proxy filters methods strictly before forwarding to the validator PubSub port (<code>:8900</code>), blocking heavy cluster-wide firehoses like <code>programSubscribe</code> or <code>blockSubscribe</code>.</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Subscribe Method</th><th>Unsubscribe Method</th><th>Use Case</th></tr></thead>
                    <tbody>
                      <tr><td><code>slotSubscribe</code></td><td><code>slotUnsubscribe</code></td><td>Live 200ms slot ticks and parent/root tracking</td></tr>
                      <tr><td><code>accountSubscribe</code></td><td><code>accountUnsubscribe</code></td><td>Real-time balance, pool reserve, or PDA state updates</td></tr>
                      <tr><td><code>logsSubscribe</code></td><td><code>logsUnsubscribe</code></td><td>Stream <code>EDGE_TRADE</code>, <code>EDGE_RELEASE</code>, <code>EDGE_RETURN</code> logs</td></tr>
                      <tr><td><code>signatureSubscribe</code></td><td><code>signatureUnsubscribe</code></td><td>Await instant <code>confirmed</code> / <code>finalized</code> tx notification</td></tr>
                      <tr><td><code>rootSubscribe</code></td><td><code>rootUnsubscribe</code></td><td>Track rooted consensus finality</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Live Node.js Subscription Example</h2>
                <pre data-lang="javascript · Node 22 native WebSocket">const ws = new WebSocket('${C.ws}');

ws.addEventListener('open', () => {
  ws.send(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'slotSubscribe',
    params: [],
  }));
});

ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.method === 'slotNotification') {
    const { slot, parent, root } = msg.params.result;
    console.log(\`slot=\${slot} parent=\${parent} root=\${root}\`);
  }
});</pre>

                <div class="docs-callout">
                  <strong>Need Full Unfiltered PubSub?</strong>
                  Bots requiring <code>programSubscribe</code> or higher throughput should run a local non-voting RPC node in 1 command via <a href="/docs/pqnode/join-script">PQNode join.sh</a> to access local <code>ws://127.0.0.1:8900</code> with zero rate limits.
                </div>
              `,
            },
            {
              slug: 'rest-api',
              title: 'Backend REST API Reference',
              summary: 'Complete index of every public /api/* endpoint for network telemetry, bridge, markets, explorer, schedules, names, and staking.',
              pills: ['REST JSON', 'CORS Enabled', 'Rate-Limited'],
              keywords: 'rest api endpoints /api/network /api/markets /api/bridge /api/explorer /api/schedules /api/names /api/staking',
              body: `
                <h2>Base URL &amp; Rate Limits</h2>
                <p>All REST endpoints are served from <code>https://pqsol.xyz</code> with CORS enabled. Read routes allow <code>300 req/min/IP</code>; bridge write/relay routes allow <code>30 req/min/IP</code>; metadata uploads allow <code>10 req/min/IP</code>.</p>

                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Method &amp; Path</th><th>Domain</th><th>Description</th></tr></thead>
                    <tbody>
                      <tr><td><code>GET /bridge-programs.json</code></td><td>Registry</td><td>Full transparency manifest: program IDs, PDAs, quorum, Mainnet XMSS roots, fee loop wallets</td></tr>
                      <tr><td><code>GET /api/network</code></td><td>Core</td><td>Live chain health, slot, epoch, genesis, shred version, TPS, validators, bridge vault &amp; burn totals</td></tr>
                      <tr><td><code>GET /api/bridge/status</code></td><td>TorusBridge</td><td>Live Mainnet &amp; L1 reserves, 1:1 limits, totals, paused flags</td></tr>
                      <tr><td><code>POST /api/bridge/prepare-deposit</code></td><td>TorusBridge</td><td>Builds unsigned Mainnet SPL <code>transferChecked</code> + Memo <code>edge:1:&lt;recipient&gt;</code> tx</td></tr>
                      <tr><td><code>POST /api/bridge/redeem</code></td><td>TorusBridge</td><td>Verifies Mainnet lock tx and triggers 2-of-2 L1 <code>ReleaseToEdgenet</code></td></tr>
                      <tr><td><code>POST /api/bridge/return</code></td><td>TorusBridge</td><td>Verifies L1 <code>ReturnToMainnet</code> tx and triggers 2-of-2 Mainnet XMSS unlock</td></tr>
                      <tr><td><code>GET /api/bridge/history</code></td><td>TorusBridge</td><td>Recent bridge transfers (optional <code>?address=&amp;limit=</code>)</td></tr>
                      <tr><td><code>GET /api/markets</code></td><td>BasisDEX</td><td>All <code>edge-amm</code> pools with live price, market cap, reserves, graduation %</td></tr>
                      <tr><td><code>GET /api/markets/:mint</code></td><td>BasisDEX</td><td>Single market state + recent trade history</td></tr>
                      <tr><td><code>POST /api/markets/metadata</code></td><td>LocusPad</td><td>Validates &amp; stores square WebP artwork (<code>&lt;= 75 KiB</code>) and metadata JSON</td></tr>
                      <tr><td><code>GET /api/explorer/recent</code></td><td>PQScan</td><td>Latest blocks and indexed transactions</td></tr>
                      <tr><td><code>GET /api/explorer/block/:slot</code></td><td>PQScan</td><td>Full block detail (leader, epoch, rewards, CU, txs) with SQLite archive fallback</td></tr>
                      <tr><td><code>GET /api/explorer/tx/:sig</code></td><td>PQScan</td><td>Decoded V0/V2 transaction, wire bytes, balances, logs, archive fallback</td></tr>
                      <tr><td><code>GET /api/explorer/address/:addr</code></td><td>PQScan</td><td>Balance, owner, executable flag, SPL tokens, recent signatures</td></tr>
                      <tr><td><code>GET /api/pq/recent</code></td><td>PQScan</td><td>Archived finalized V2 ML-DSA-44 transactions (<code>?limit=20</code>)</td></tr>
                      <tr><td><code>GET /api/schedules</code></td><td>Latch</td><td>All <code>edge-escrow</code> schedules (filterable by <code>?address=&amp;status=</code>)</td></tr>
                      <tr><td><code>GET /api/schedules/:escrow</code></td><td>Latch</td><td>Single decoded <code>EscrowAccount</code> state</td></tr>
                      <tr><td><code>GET /api/names</code></td><td>PQNS</td><td>Names config, fee schedule, burn totals, and registered handles</td></tr>
                      <tr><td><code>GET /api/names/resolve/:name</code></td><td>PQNS</td><td>Forward resolve <code>alice.pq</code> → owner &amp; target pubkey</td></tr>
                      <tr><td><code>GET /api/names/reverse/:address</code></td><td>PQNS</td><td>Verified reverse resolve pubkey → primary <code>.pq</code> name</td></tr>
                      <tr><td><code>POST /api/names/index</code></td><td>PQNS</td><td>Trigger immediate indexing of a newly registered on-chain name</td></tr>
                      <tr><td><code>GET /api/staking</code></td><td>StakePQ</td><td>Validators, total activated stake, 70/27/3 pool balances, epoch distributions</td></tr>
                      <tr><td><code>GET /api/staking/accounts/:address</code></td><td>StakePQ</td><td>Delegated stake accounts for a wallet address</td></tr>
                      <tr><td><code>POST /api/staking/index</code></td><td>StakePQ</td><td>Index a newly created native stake account immediately</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
          ],
        },
        {
          label: 'Clients & Tooling',
          pages: [
            {
              slug: 'sdk',
              title: '@pqsol/sdk (JS / TS)',
              summary: 'Official Node 22+ TypeScript/JavaScript SDK for ML-DSA-44 V2 transactions, all program instruction builders, PDAs, decoders, and constant-product quotes.',
              pills: ['TypeScript', 'Node 22.5+', 'ML-DSA-44', 'Full Program Builders'],
              keywords: 'sdk @pqsol/sdk PqsolClient buildSignedV2Transaction quoteBuy buildBuyInstruction',
              body: `
                <h2>Overview &amp; Installation</h2>
                <p><code>@pqsol/sdk</code> lives in <code>/sdk</code> inside the PQSOL repository with full TypeScript declarations (<code>index.d.ts</code>) and zero external custody dependencies.</p>
                <pre data-lang="shell">cd sdk && npm install
node --test test/sdk.test.js</pre>

                <h2>Exported Modules</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Category</th><th>Exports</th></tr></thead>
                    <tbody>
                      <tr><td><strong>Config</strong></td><td><code>PQSOL_CONFIG</code> (RPC, WS, API, entrypoint, knownValidator, genesisHash, shredVersion, program IDs, mainnetMint)</td></tr>
                      <tr><td><strong>ML-DSA-44 V2</strong></td><td><code>generateMlDsa44Keypair</code>, <code>deriveMlDsa44Keypair</code>, <code>signMlDsa44</code>, <code>verifyMlDsa44</code>, <code>compileV2Message</code>, <code>buildSignedV2Transaction</code>, <code>computeV2TxId</code></td></tr>
                      <tr><td><strong>Client</strong></td><td><code>PqsolClient</code> — <code>rpc()</code>, <code>getNetwork()</code>, <code>getBalance()</code>, <code>getTransaction()</code>, <code>sendV2Transaction()</code>, <code>sendTransferPq()</code>, <code>getMarkets()</code>, <code>getMarket()</code>, <code>getSchedules()</code>, <code>getPool()</code></td></tr>
                      <tr><td><strong>Instruction Builders</strong></td><td><code>buildCreateMarketInstruction</code>, <code>buildBuyInstruction</code>, <code>buildSellInstruction</code>, <code>buildReturnToMainnetInstruction</code>, <code>buildCreateScheduleInstruction</code>, <code>buildClaimScheduleInstruction</code>, <code>buildCancelScheduleInstruction</code></td></tr>
                      <tr><td><strong>PDAs &amp; Decoders</strong></td><td><code>deriveBridgeConfigPda</code>, <code>deriveBridgeVaultPda</code>, <code>deriveProcessedDepositPda</code>, <code>deriveMarketConfigPda</code>, <code>deriveBurnSinkPda</code>, <code>deriveTreasuryPda</code>, <code>derivePoolPda</code>, <code>deriveEdgeVaultPda</code>, <code>deriveTokenVaultPda</code>, <code>deriveEscrowPda</code>, <code>deriveEscrowVaultPda</code>, <code>depositIdForSignature</code>, <code>decodeMarketConfig</code>, <code>decodePool</code></td></tr>
                      <tr><td><strong>AMM Quotes</strong></td><td><code>quoteBuy(edgeInLamports, pool, config)</code>, <code>quoteSell(tokensIn, pool, config)</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Runnable Examples in <code>sdk/examples/</code></h2>
                <pre data-lang="shell">PQSOL_SEED_HEX=&lt;64-hex-chars&gt; node examples/pq-transfer.mjs
PQSOL_SEED_HEX=&lt;64-hex-chars&gt; node examples/verge-swap.mjs
PQSOL_SEED_HEX=&lt;64-hex-chars&gt; node examples/cadence-escrow.mjs
PQSOL_SEED_HEX=&lt;64-hex-chars&gt; node examples/flint-launch.mjs</pre>
                <p>Without <code>PQSOL_SEED_HEX</code>, every example runs in safe dry-run mode and prints the compiled V2 wire summary without broadcasting.</p>
              `,
            },
            {
              slug: 'pqsol-mjs',
              title: 'pqsol.mjs Zero-Dep Starter',
              summary: 'Single-file Node 20+ script with zero npm dependencies to verify genesis, measure live slot speed, and parse finalized V2 ML-DSA-44 wire bytes.',
              pills: ['Zero Dependencies', 'Node 20+', 'Downloadable'],
              keywords: 'pqsol.mjs starter script download verify block inspect v2 wire',
              body: `
                <h2>Run in 5 Seconds (Zero Dependencies)</h2>
                <p>Download <code>pqsol.mjs</code> directly below and run it with Node 20+ to verify PQSOL's genesis hash, read live slot timing, fetch the latest finalized V2 ML-DSA-44 transaction, and decode its <code>0x82</code> wire structure locally:</p>
                <div class="docs-code-wrap">
                  <div class="docs-code-bar">
                    <span>shell · pqsol.mjs CLI</span>
                    <div class="docs-code-tabs">
                      <button type="button" class="docs-copy-btn" id="docsDownloadStarter">Download pqsol.mjs</button>
                      <button type="button" class="docs-copy-btn" id="docsCopyStarter">Copy full source</button>
                    </div>
                  </div>
                  <pre><code>node pqsol.mjs
node pqsol.mjs inspect &lt;V2_TXID&gt;
node pqsol.mjs status &lt;SIGNATURE&gt;</code></pre>
                </div>

                <h2>Full Source Code (Hydrated Live)</h2>
                <div class="docs-code-wrap">
                  <div class="docs-code-bar">
                    <span>javascript · pqsol.mjs</span>
                    <button type="button" class="docs-copy-btn" id="docsCopyStarter2">Copy</button>
                  </div>
                  <pre><code id="docsStarterSource">Loading live starter source…</code></pre>
                </div>
              `,
            },
            {
              slug: 'cli',
              title: 'Solana CLI & Cargo SBPFv3',
              summary: 'Configure standard Solana CLI against PQSOL Mainnet-0 and compile/deploy SBPFv3 programs.',
              pills: ['Solana CLI', 'cargo-build-sbf', 'SBPFv3'],
              keywords: 'solana cli config deploy cargo-build-sbf arch v3 inflation epoch-info',
              body: `
                <h2>Point Solana CLI at PQSOL</h2>
                <pre data-lang="shell · solana-cli">solana config set --url ${C.rpc}
solana genesis-hash
# Expected: ${C.genesis}

solana inflation
# Expected: 0.00% (non-inflationary)

solana epoch-info
solana validators</pre>

                <h2>Build &amp; Deploy SBPFv3 Programs</h2>
                <p>PQSOL activates SBPFv3 (<code>e_flags = 3</code>). Always pass <code>--arch v3</code> when compiling custom programs:</p>
                <pre data-lang="shell · cargo-build-sbf">cargo-build-sbf --arch v3 --tools-version v1.57
solana program deploy target/deploy/my_program.so --url ${C.rpc}</pre>
              `,
            },
          ],
        },
      ],
    }
  );
})();
