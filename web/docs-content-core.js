/* PQSOL Developer Docs — Unified "PQSOL" Tab (Get Started, Core Concepts, APIs & RPC, SDKs & Tooling).
 * Written clearly for human engineers, backed 100% by live codebase behavior. */
(() => {
  window.PQSOL_DOCS_TABS = window.PQSOL_DOCS_TABS || [];

  const C = {
    rpc: 'https://pqsol.xyz/rpc',
    ws: 'wss://pqsol.xyz/rpc',
    wsPump: 'wss://pqsol.xyz/ws/pump',
    wsExplorer: 'wss://pqsol.xyz/ws/explorer',
    genesis: 'AeEAq1ohxb3xFWMaiBaQx5fSkk7ptjsNd8w68sLE6Dsa',
    shred: '58158',
    entrypoint: 'pqsol.xyz:8201',
    knownVal: 'CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb',
    upgradeAuthority: '3yA5HzfPHnVWEURMf8TrtX51u6TabwhsUdP7Lc14Wmke',
    mainnetMint: 'kDSSosY1N6kYikrfgfLUnE587xqgXKZtdKjeXAupump',
    bridgeProg: 'ASQwY8JA3ieFwCwZQ16Ux4WUpTrn9CyoZjUSTuxXbq1V',
    bridgeVault: '5YXCMi8wod6adkCQbveQiKeXqmPubw8hghtK4VioMfbC',
    mainnetVaultProg: '56j7apaSE8wDSJBNuCSFavNEPAeYFEn6WTWXLFus8ABC',
    ammProg: '6KVLS1MCAWVFaVvEKWT7YePB93QcFiP4aRnJCNMAp35K',
    burnSink: '5QJEtH3ZZYzsgqruUA5QhjsmfwyGGKj2UH7jxyXVFuXd',
    treasury: 'F5rGNALvz9aSLXTts11Sw7sbhLMBb6sHP12Vqupjg8yh',
    escrowProg: '6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS',
    namesProg: '8GnTdD3aTFvvfZZtVmSqvkq9W2CVWLvgoxkY8dki9ZSE',
    squadsProg: '7Yz2UXgftVQnokTooQPxiZdtqyVAFdB2GyBEma9Esf7m',
    stakePoolProg: '7SEYZU9fwDGscDoC1EkVpQjwJpMva558nBxk9RH8ndyZ',
    stakePoolConfig: '3xS1UpX1Lvd6syhN23kr5sdmSGDNJ8ppHSy5tykcFGka',
    stPqsolMint: '9MnvTeRRtXsoCYaf33iXb9GAAPmMAfvW2eZreqyJR96L',
    stakePoolReserve: 'EbgjZZ87t69U2qRiaR8cyyPUsLzBxun6S7AizGHvT5pV',
    validatorListPda: '9r3Ms4RtpKkPKULdR7CbbWxMXxcVtkBeBXeUJY3HS6p6',
  };

  window.PQSOL_DOCS_TABS.push({
    id: 'pqsol',
    label: 'PQSOL',
    title: 'PQSOL Documentation',
    kicker: 'CHAIN & DEVELOPER DOCS',
    desc: 'Architecture, post-quantum transactions, RPC APIs, and SDKs.',
    appHref: null,
    groups: [
      {
        label: 'Get Started',
        pages: [
          {
            slug: 'overview',
            title: 'Overview',
            summary: 'How PQSOL works, how it connects to Solana Mainnet, and how to start building.',
            keywords: 'overview intro architecture agave 5 post quantum solana genesis pqsol',
            body: `
              <div class="docs-endpoint-bar" aria-label="Public PQSOL endpoints">
                <div class="docs-endpoint-cell">
                  <div>
                    <small>Public JSON-RPC (no API key)</small>
                    <code data-live="rpc">${C.rpc}</code>
                  </div>
                  <button type="button" class="docs-copy-btn" data-copy-live="rpc">Copy</button>
                </div>
                <div class="docs-endpoint-cell">
                  <div>
                    <small>WebSocket PubSub</small>
                    <code data-live="ws">${C.ws}</code>
                  </div>
                  <button type="button" class="docs-copy-btn" data-copy-live="ws">Copy</button>
                </div>
              </div>

              <h2>What PQSOL is</h2>
              <p>PQSOL is an independent Layer-1 blockchain running the Solana Virtual Machine on Agave 5. Blocks finalize on ~200ms slots, smart contracts compile to Rust SBPFv3 bytecode, and accounts can sign transactions natively with <strong>ML-DSA-44</strong> (the NIST FIPS-204 post-quantum lattice signature standard) alongside standard Ed25519 keys.</p>
              <p>If you have built on Solana before, you already know most of this stack. Accounts, Program Derived Addresses (PDAs), SPL tokens, the Stake Program, the Solana CLI, and <code>@solana/web3.js</code> all work the same way. What PQSOL adds is a live production chain where post-quantum signatures, larger 4.9 KB transactions, and Ed25519-to-lattice wallet upgrades run under real consensus today.</p>

              <h2>How the two-chain supply works</h2>
              <p>PQSOL has a fixed supply of <strong>1,000,000,000 PQSOL</strong>, 0% inflation, and no faucet. There is only one asset across both chains:</p>
              <ol>
                <li>On <strong>Solana Mainnet</strong>, PQSOL exists as a 6-decimal SPL token.</li>
                <li>On the <strong>PQSOL L1</strong>, all 1,000,000,000 native PQSOL (9 decimals) were placed into the TorusBridge vault at genesis.</li>
                <li>When you deposit SPL PQSOL on Solana Mainnet via <a href="/bridge">TorusBridge</a>, the bridge locks your SPL tokens in a post-quantum vault and releases the exact same amount of native PQSOL on the L1. Returning works in reverse at a fixed 1:1 ratio.</li>
              </ol>

              <div class="docs-cards">
                <a class="docs-card" href="/docs/pqsol/quickstart">
                  <span class="docs-card-num">01 · QUICKSTART</span>
                  <strong>Send your first PQ transaction</strong>
                  <span>Verify the chain, derive an ML-DSA-44 keypair, send a transfer, and read the block back.</span>
                </a>
                <a class="docs-card" href="/docs/pqsol/transactions-v2">
                  <span class="docs-card-num">02 · DEEP DIVE</span>
                  <strong>Transaction V2 &amp; ML-DSA-44</strong>
                  <span>Learn why post-quantum signatures need a new packet format and how validators verify them.</span>
                </a>
                <a class="docs-card" href="/docs/pqsol/http-rpc">
                  <span class="docs-card-num">03 · LIVE RPC</span>
                  <strong>JSON-RPC &amp; Playground</strong>
                  <span>Run real RPC queries against PQSOL right in your browser and inspect every supported method.</span>
                </a>
              </div>

              <h2>Key differences from Solana Mainnet</h2>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Topic</th><th>Solana Mainnet</th><th>PQSOL L1</th></tr></thead>
                  <tbody>
                    <tr><td><strong>Account signatures</strong></td><td>Ed25519 only (64 bytes)</td><td>ML-DSA-44 (2,420 bytes) and Ed25519 (64 bytes), including mixed signers in one transaction</td></tr>
                    <tr><td><strong>Consensus finality</strong></td><td>Classical BLS / Ed25519</td><td>Auxiliary FIPS-204 ML-DSA-44 finality gate (&ge; 66.67% epoch stake) in open-source <a href="https://github.com/socialitehermit/pqsol-agave" target="_blank" rel="noopener"><code>pqsol-agave</code></a></td></tr>
                    <tr><td><strong>Max transaction size</strong></td><td>1,232 bytes (V0)</td><td>4,928 bytes (Transaction V2 across 4 shreds)</td></tr>
                    <tr><td><strong>Slot time</strong></td><td>~400 ms</td><td>~200 ms on Agave 5</td></tr>
                    <tr><td><strong>Inflation</strong></td><td>Inflationary staking rewards</td><td>0% inflation; staking rewards come from the 70 / 27 / 3 Ecosystem Fee Loop</td></tr>
                    <tr><td><strong>Transaction IDs (V2)</strong></td><td>First Ed25519 signature</td><td>BLAKE3 hash of the unsigned message bytes (immune to signature malleability)</td></tr>
                  </tbody>
                </table>
              </div>

              <h2>Ecosystem applications &amp; 9-protocol PQ parity suite</h2>
              <p>PQSOL ships a <strong>9-protocol post-quantum feature-parity suite</strong> across <strong>6 live Slot-0 SBPFv3 L1 programs</strong> (<code>e_flags=3</code>, all upgraded under ML-DSA-44 authority <code>${C.upgradeAuthority}</code>) plus the Solana Mainnet XMSS vault. Inspect live wire-size comparisons anytime at <code>GET /api/pq/protocol-matrix</code>. Every app has its own documentation tab at the top of this page:</p>
              <div class="docs-cards">
                <a class="docs-card" href="/docs/lattice-wallet/overview"><span class="docs-card-num">WALLET</span><strong>Lattice Wallet</strong><span>Encrypted browser keystore, HD derivation, <code>window.pqsol</code> provider SDK, and pre-sign simulator.</span></a>
                <a class="docs-card" href="/docs/torus-bridge/overview"><span class="docs-card-num">BRIDGE</span><strong>TorusBridge</strong><span>1:1 bridge with a 2-of-2 ML-DSA-44 L1 program and a 2-of-2 XMSS Mainnet vault.</span></a>
                <a class="docs-card" href="/docs/pq-squads/overview"><span class="docs-card-num">MULTISIG</span><strong>PQ Squads v4</strong><span>1-signer PDA multisig, vaults, buffers, batches, config txs, and spending limits (Tags 0–20).</span></a>
                <a class="docs-card" href="/docs/locuspad/overview"><span class="docs-card-num">LAUNCHPAD</span><strong>LocusPad</strong><span>1-signer PDA fair-launch tokens, fee sharing, cashback, block-0 tax, and signed comments.</span></a>
                <a class="docs-card" href="/docs/basisdex/overview"><span class="docs-card-num">DEX</span><strong>BasisDEX</strong><span>Bonding curves, PumpSwap CPMM pools, LP deposit/withdraw, and multi-hop native PQSOL swaps.</span></a>
                <a class="docs-card" href="/docs/latch/overview"><span class="docs-card-num">ESCROW &amp; STREAMS</span><strong>Latch</strong><span>Timelock escrows, Streamflow linear/cliff vesting, auto-withdraw cranker, and Merkle airdrops.</span></a>
                <a class="docs-card" href="/docs/stakepq/overview"><span class="docs-card-num">LIQUID STAKING</span><strong>StakePQ</strong><span><code>stPQSOL</code> liquid staking pool, 1-epoch unstake tickets, and multi-validator Stake CPI delegation.</span></a>
                <a class="docs-card" href="/docs/pqns/overview"><span class="docs-card-num">NAMES &amp; MARKET</span><strong>PQNS</strong><span>Permanent <code>.pq</code> handles, subdomains, 12 SNS-IP-1 records, and escrowed domain marketplace.</span></a>
                <a class="docs-card" href="/docs/pqscan/overview"><span class="docs-card-num">EXPLORER</span><strong>PQScan</strong><span>Block/tx/account explorer, <code>/ws/explorer</code> firehose, V2 byte-grid verification, and protocol metrics.</span></a>
                <a class="docs-card" href="/docs/pqnode/overview"><span class="docs-card-num">INFRASTRUCTURE</span><strong>PQNode</strong><span>Run your own private RPC node or voting validator with one Ubuntu command.</span></a>
              </div>
            `,
          },
          {
            slug: 'quickstart',
            title: 'Quickstart',
            summary: 'Verify the live network, generate an ML-DSA-44 keypair, send a post-quantum transfer, and read it back.',
            keywords: 'quickstart tutorial first transaction curl sdk ml-dsa-44 verify genesis',
            body: `
              <h2>Prerequisites</h2>
              <p>You can query the public RPC immediately with no API key. To run the JavaScript examples below, use Node.js 20+ (or Node.js 22.5+ if installing <code>@pqsol/sdk</code>).</p>

              <h2>1. Verify the network identity</h2>
              <p>Before signing any transaction, ask the RPC for the genesis hash. Verifying the genesis hash confirms you are talking to PQSOL and not a misconfigured endpoint.</p>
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
console.log('Genesis hash:', result);</pre>
                <pre data-tab="Solana CLI">solana config set --url ${C.rpc}
solana genesis-hash
solana slot --commitment finalized</pre>
              </div>
              <p>You should get back <code>${C.genesis}</code>.</p>

              <h2>2. Generate a post-quantum keypair</h2>
              <p>An ML-DSA-44 keypair is derived from a 32-byte random seed. Store that seed offline in a password manager or hardware backup; anyone holding those 32 bytes controls the account.</p>
              <pre data-lang="javascript">import { randomBytes } from 'node:crypto';
import { deriveMlDsa44Keypair } from '@pqsol/sdk';

const seed = randomBytes(32);
const keypair = deriveMlDsa44Keypair(seed);

console.log('Address:', keypair.addressBase58);
console.log('Public key:', keypair.publicKey.length, 'bytes'); // 1312
console.log('PDA bump:', keypair.bump);</pre>

              <h2>3. Fund your wallet and send a V2 transfer</h2>
              <p>PQSOL has no faucet. Bridge PQSOL 1:1 from Solana Mainnet via <a href="/bridge">TorusBridge</a> (or send from an existing PQSOL wallet), then submit a transfer signed with ML-DSA-44:</p>
              <pre data-lang="javascript">import { PqsolClient } from '@pqsol/sdk';

const client = new PqsolClient('${C.rpc}');
const recipient = 'DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN';

// Native PQSOL uses 9 decimals (1 PQSOL = 1,000,000,000 lamports)
const sent = await client.sendTransferPq(keypair, recipient, 100_000_000n);
console.log('Transaction ID:', sent.txid);
console.log('Wire size:', sent.wireBytes.length, 'bytes'); // ~3,898 bytes</pre>

              <h2>4. Fetch the finalized V2 transaction</h2>
              <p>Pass <code>"maxSupportedTransactionVersion": 2</code> whenever calling <code>getTransaction</code> or <code>getBlock</code> so the node returns V2 transactions instead of rejecting them for legacy clients:</p>
              <pre data-lang="shell">curl -s ${C.rpc} \\
  -H 'Content-Type: application/json' \\
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "getTransaction",
    "params": ["&lt;TXID&gt;", {"encoding": "base64", "maxSupportedTransactionVersion": 2, "commitment": "finalized"}]
  }'</pre>

              <div class="docs-callout">
                <strong>Try it with zero dependencies</strong>
                Want to inspect a real finalized ML-DSA-44 transaction right now without installing any packages? Grab the single-file <a href="/docs/pqsol/pqsol-mjs">pqsol.mjs starter</a> and run <code>node pqsol.mjs</code>.
              </div>
            `,
          },
          {
            slug: 'consensus',
            title: 'Consensus, Slots & Finality',
            summary: 'How 200ms slots work on Agave 5, what commitment levels mean, and how 3.9 KB post-quantum transactions propagate.',
            keywords: 'consensus slots 200ms finality confirmed processed finalized agave 5 shreds mtu',
            body: `
              <h2>Slots, blocks, and epochs</h2>
              <p>PQSOL produces a new slot roughly every <strong>200 milliseconds</strong> (~5 slots per second). Each slot is assigned to a leader validator that packs incoming transactions into entries, splits those entries into network packets called shreds, and broadcasts them across the cluster.</p>
              <ul>
                <li><strong>Compute budget per slot:</strong> Each block can execute up to <strong>48,000,000 compute units</strong>. At ~200ms per slot, that gives the network roughly 10,300 simple transfers per second of theoretical capacity.</li>
                <li><strong>Epochs:</strong> Validator schedules and <a href="/docs/stakepq/overview">StakePQ</a> delegations roll over at epoch boundaries. The 70% staking fee pool also distributes once per epoch.</li>
              </ul>

              <h2>Commitment levels</h2>
              <p>Just like Solana, RPC reads and subscriptions accept a <code>commitment</code> parameter so you can trade latency against certainty:</p>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Commitment</th><th>What it means</th><th>When to use it</th></tr></thead>
                  <tbody>
                    <tr><td><code>processed</code></td><td>Executed by the current leader, not yet voted on by the cluster. Can still be dropped on a fork.</td><td>Optimistic UI feedback only. Never release funds on <code>processed</code>.</td></tr>
                    <tr><td><code>confirmed</code></td><td>Voted on by a supermajority (66%+) of active stake.</td><td>Standard for swaps, wallet balances, and interactive apps.</td></tr>
                    <tr><td><code>finalized</code></td><td>Rooted by 31+ confirmed blocks on top; cannot be rolled back.</td><td>Required for cross-chain bridge releases (<a href="/docs/torus-bridge/overview">TorusBridge</a> waits for <code>finalized</code> on both chains).</td></tr>
                  </tbody>
                </table>
              </div>

              <h2>Post-quantum consensus finality (SIMD-0772)</h2>
              <p>In addition to ML-DSA-44 user transactions, PQSOL validators enforce an auxiliary <strong>SIMD-0772 ML-DSA-44 finality gate</strong>. Validators refuse to root a slot until at least <strong>66.67%</strong> (<code>6667 bps</code>) of active epoch stake signs that slot's <code>(block_id, bank_hash)</code> with FIPS-204 ML-DSA-44. The live certificate is exposed under <code>pqConsensusFinality</code> on <code>GET /api/network</code> and visualized on <a href="/network">Network</a>.</p>

              <h2>How larger post-quantum transactions fit on the wire</h2>
              <p>A classical Ed25519 transfer is ~215 bytes and fits inside a single network packet (shred). An ML-DSA-44 transfer is <strong>3,898 bytes</strong> because it carries a 1,312-byte public key and a 2,420-byte signature.</p>
              <p>PQSOL's Transaction V2 raises the maximum packet payload to <strong>4,928 bytes</strong> (four shreds), letting validators stream full post-quantum transactions through the existing Turbine block-propagation pipeline without stalling the 200ms slot clock.</p>
            `,
          },
        ],
      },
      {
        label: 'Core Concepts',
        pages: [
          {
            slug: 'accounts',
            title: 'Accounts & PDAs',
            summary: 'How state is stored in accounts, how rent exemption works, and why ML-DSA-44 wallet addresses are PDAs.',
            keywords: 'accounts state rent exemption lamports off-curve pda ml-dsa-44 owner executable',
            body: `
              <h2>Everything on-chain is an account</h2>
              <p>Every piece of state on PQSOL lives in an account identified by a 32-byte address (displayed in Base58). Think of the blockchain as a giant key-value store where every entry has five fields:</p>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Field</th><th>What it stores</th></tr></thead>
                  <tbody>
                    <tr><td><code>lamports</code></td><td>Native PQSOL balance (<code>1 PQSOL = 1,000,000,000 lamports</code>).</td></tr>
                    <tr><td><code>data</code></td><td>Raw byte array holding either compiled SBPFv3 bytecode or application state.</td></tr>
                    <tr><td><code>owner</code></td><td>The program ID allowed to modify <code>data</code> or debit <code>lamports</code>.</td></tr>
                    <tr><td><code>executable</code></td><td>Boolean marking whether this account is a runnable program.</td></tr>
                    <tr><td><code>rent_epoch</code></td><td>Legacy epoch counter (rent is not deducted from rent-exempt accounts).</td></tr>
                  </tbody>
                </table>
              </div>
              <p>Because programs are stateless executable accounts, an application stores its state in separate data accounts that it owns. Regular user wallets are 0-byte accounts owned by the System Program.</p>

              <h2>Rent exemption</h2>
              <p>Creating any new data account requires locking a refundable deposit proportional to its byte size. Query <code>getMinimumBalanceForRentExemption(bytes)</code> before creating an account. For example, a 200-byte native stake account requires <code>2,282,880</code> lamports (<code>0.00228288 PQSOL</code>) in rent, which returns to your wallet when you close the account.</p>

              <h2>Program Derived Addresses (PDAs)</h2>
              <p>A PDA is a 32-byte address computed deterministically from a list of byte seeds and a program ID, pushed off the Ed25519 curve by a 1-byte <code>bump</code> so no private key can ever exist for it. Programs use PDAs in two ways:</p>
              <ul>
                <li><strong>Hash-map storage:</strong> Given a token mint, anyone can compute <code>findProgramAddress(["pool", mint], edge_amm)</code> to find its BasisDEX pool without querying an indexer.</li>
                <li><strong>Program-controlled vaults:</strong> A program can sign transfers out of its own PDA via <code>invoke_signed</code>, letting vaults hold billions of lamports with zero private keys.</li>
              </ul>

              <h2>How ML-DSA-44 addresses reuse PDAs</h2>
              <p>An Ed25519 public key happens to be 32 bytes long, so Solana uses the public key directly as the address. An ML-DSA-44 public key is <strong>1,312 bytes</strong>, which will not fit in a 32-byte address slot.</p>
              <p>Rather than breaking every 32-byte account reference in the SVM and SPL Token ecosystem, PQSOL derives every ML-DSA-44 address as a System Program PDA from the SHA-256 hash of its public key:</p>
              <pre data-lang="javascript">const pkHash = sha256(mlDsaPublicKey1312Bytes);
const [address, bump] = PublicKey.findProgramAddressSync(
  [new TextEncoder().encode('typed-signer'), Uint8Array.of(0x01), pkHash],
  SystemProgram.programId
);</pre>
              <p>When that wallet signs a Transaction V2, it attaches its 1,312-byte public key, 1-byte bump, and 2,420-byte signature. Validators re-derive the PDA from the attached public key, verify that it matches the account address in the transaction header, and verify the ML-DSA-44 signature.</p>

              <div class="docs-callout is-warn">
                <strong>Important rule for builders: never reject off-curve addresses</strong>
                Because ML-DSA-44 addresses are PDAs, <code>Pubkey::is_on_curve()</code> returns <code>false</code> for every post-quantum wallet. Never check <code>is_on_curve()</code> on signers or recipients in your Rust programs, and always pass <code>allowOwnerOffCurve = true</code> when deriving Associated Token Accounts (ATAs) in JavaScript.
              </div>
            `,
          },
          {
            slug: 'transactions-v2',
            title: 'Transaction V2 & ML-DSA-44',
            summary: 'Complete guide to PQSOL Transaction V2: instructions, signing context, BLAKE3 transaction IDs, and the wire format.',
            keywords: 'v2 transaction wire format 0x82 ml-dsa-44 simd-0759 blake3 signature 2420 1312 mtu shred',
            body: `
              <h2>How a transaction is structured</h2>
              <p>Every action on PQSOL is a transaction containing two halves: a <strong>message</strong> (the instructions to run, the accounts they touch, and a recent blockhash) and a list of <strong>typed signatures</strong> proving the required accounts approved that message.</p>
              <p>On Solana, V0 transactions max out at 1,232 bytes and only understand 64-byte Ed25519 signatures. On PQSOL, <strong>Transaction V2 (SIMD-0759)</strong> expands the packet limit to 4,928 bytes and tags each signature with its cryptographic algorithm:</p>
              <ul>
                <li><code>0x00</code> for <strong>Ed25519</strong> (65 bytes total: 1-byte tag + 64-byte signature)</li>
                <li><code>0x01</code> for <strong>ML-DSA-44</strong> (3,734 bytes total: 1-byte tag + 1-byte PDA bump + 1,312-byte public key + 2,420-byte signature)</li>
              </ul>

              <h2>Address-bound signing &amp; BLAKE3 transaction IDs</h2>
              <p>When an ML-DSA-44 key signs a V2 message, it passes its 32-byte PDA address as the FIPS-204 domain context. That binds the signature to one specific account address so it cannot be replayed elsewhere.</p>
              <p>Unlike legacy Solana transactions (which used the first signature as the transaction ID), a V2 transaction ID is the <strong>64-character lowercase hex</strong> BLAKE3 hash of the unsigned message bytes:</p>
              <pre data-lang="javascript">// 1. Expand 32-byte seed into an ML-DSA-44 keypair
const xi = sha256(concat(utf8('solana-ml-dsa-44-key-derive-v1'), seed32));
const { publicKey, secretKey } = ml_dsa44.keygen(xi);

// 2. Derive the 32-byte PDA address and bump
const [address, bump] = PublicKey.findProgramAddressSync(
  [utf8('typed-signer'), Uint8Array.of(0x01), sha256(publicKey)],
  SystemProgram.programId
);

// 3. Sign messageBytes with address bound as the FIPS-204 context
const signature = ml_dsa44.sign(messageBytes, secretKey, address.toBytes());

// 4. Compute the deterministic, non-malleable V2 transaction ID (64-char lowercase hex)
const txid = bytesToHex(blake3(concat(utf8('solana-tx-message-v1'), messageBytes)));</pre>
              <p>Because the transaction ID depends only on the message bytes, you know the exact <code>txid</code> before signing even happens, and re-signing with fresh randomness produces the exact same ID.</p>

              <h2>Byte-by-byte wire format</h2>
              <p>A V2 wire packet is serialized as <code>messageBytes</code> followed directly by <code>typedSignatures</code> with no compact-u16 length prefix between them. The validator reads how many signatures to expect from byte 1 (<code>num_required_signatures</code>).</p>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Offset</th><th>Field</th><th>Type / Size</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>0</code></td><td><code>version_prefix</code></td><td><code>u8</code> (<code>0x82</code>)</td><td>Marks this packet as Transaction V2 (<code>0x80 | 2</code>)</td></tr>
                    <tr><td><code>1</code></td><td><code>num_required_signatures</code></td><td><code>u8</code></td><td>Total signers required (matches entries in <code>typed_signatures</code>)</td></tr>
                    <tr><td><code>2</code></td><td><code>num_readonly_signed</code></td><td><code>u8</code></td><td>Count of signed accounts that are read-only</td></tr>
                    <tr><td><code>3</code></td><td><code>num_readonly_unsigned</code></td><td><code>u8</code></td><td>Count of unsigned accounts that are read-only</td></tr>
                    <tr><td><code>4..8</code></td><td><code>config_mask</code></td><td><code>u32 LE</code></td><td>Bitmask enabling optional inline compute/account limits</td></tr>
                    <tr><td><code>8..40</code></td><td><code>recent_blockhash</code></td><td>32 bytes</td><td>Recent blockhash (~150 slots lifetime) preventing replay</td></tr>
                    <tr><td><code>40</code></td><td><code>num_instructions</code></td><td><code>u8</code></td><td>Number of compiled instructions in this transaction</td></tr>
                    <tr><td><code>41</code></td><td><code>num_account_keys</code></td><td><code>u8</code></td><td>Number of unique 32-byte account keys referenced</td></tr>
                    <tr><td><code>42..</code></td><td><code>account_keys</code></td><td><code>32 × N</code> bytes</td><td>Ordered: writable signers, readonly signers, writable, readonly</td></tr>
                    <tr><td>variable</td><td><code>config_values</code></td><td><code>u32 LE</code> each</td><td>One 4-byte LE value per set bit in <code>config_mask</code></td></tr>
                    <tr><td>variable</td><td><code>wire_ix_headers</code></td><td>4 bytes each</td><td>Per instruction: <code>[program_idx, num_accounts, data_len (u16 LE)]</code></td></tr>
                    <tr><td>variable</td><td><code>ix_payloads</code></td><td>variable</td><td>Concatenated account index bytes followed by instruction data bytes</td></tr>
                    <tr><td>tail</td><td><code>typed_signatures</code></td><td>variable</td><td>Consecutive typed signature entries matching signer order</td></tr>
                  </tbody>
                </table>
              </div>

              <h2>Size budget in practice</h2>
              <ul>
                <li><strong>Single ML-DSA-44 transfer:</strong> ~164 bytes message + 3,734 bytes signature = <strong>3,898 bytes</strong> (1,030 bytes of headroom under the 4,928-byte cap).</li>
                <li><strong>Dual-key sweep (ML-DSA-44 + Ed25519):</strong> ~196 bytes message + 3,734 bytes + 65 bytes = <strong>~3,995 bytes</strong>.</li>
                <li><strong>Token launch or AMM swap with ML-DSA-44:</strong> Fits comfortably inside one V2 transaction even with 11–12 accounts and a fresh Ed25519 mint keypair signer.</li>
              </ul>
            `,
          },
          {
            slug: 'dual-key-migration',
            title: 'Migrating from Ed25519',
            summary: 'Move funds from a classical Ed25519 wallet into a post-quantum ML-DSA-44 wallet in one mixed-signer transaction.',
            keywords: 'q-day migration dual key sweep ed25519 ml-dsa-44 mixed signers atomic upgrade',
            body: `
              <h2>Upgrading an existing wallet in one step</h2>
              <p>If you already hold PQSOL on a classical Ed25519 wallet (like Phantom or Solflare) and want to move into a quantum-resistant ML-DSA-44 account, you do not need two separate transactions or leftover dust for gas.</p>
              <p>Because Transaction V2 lets different signers use different signature schemes inside the same packet, you can have your new ML-DSA-44 wallet pay the transaction fee while your old Ed25519 wallet signs the transfer of 100% of its lamports (and any SPL tokens) into the ML-DSA-44 address.</p>

              <h2>Dual-key sweep example</h2>
              <pre data-lang="javascript">import { Keypair, SystemProgram } from '@solana/web3.js';
import { PqsolClient, deriveMlDsa44Keypair, buildSignedV2Transaction } from '@pqsol/sdk';

const client = new PqsolClient('${C.rpc}');
const oldEd25519 = Keypair.fromSecretKey(legacySecretKey64);
const newMlDsa = deriveMlDsa44Keypair(seed32);

const balance = await client.getBalance(oldEd25519.publicKey.toBase58());
const { value } = await client.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);

// New ML-DSA-44 account pays the 0.1 PQSOL (100,000,000-lamport) flat fee per signature so the old wallet drains to 0
const sweepIx = SystemProgram.transfer({
  fromPubkey: oldEd25519.publicKey,
  toPubkey: newMlDsa.address,
  lamports: Number(balance),
});

const tx = buildSignedV2Transaction({
  feePayer: newMlDsa.addressBase58,
  recentBlockhash: value.blockhash,
  instructions: [sweepIx],
  signers: [
    newMlDsa, // 0x01 ML-DSA-44 (3,734 bytes)
    { scheme: 0, address: oldEd25519.publicKey, secretKey: oldEd25519.secretKey }, // 0x00 Ed25519 (65 bytes)
  ],
});

const txid = await client.sendV2Transaction(tx);
console.log('Migration finalized:', txid);</pre>

              <div class="docs-callout">
                <strong>Run it from the UI</strong>
                <a href="/wallet">Lattice Wallet</a> exposes this exact migration flow in the browser, letting you pair Phantom or Solflare with a freshly generated ML-DSA-44 wallet.
              </div>
            `,
          },
          {
            slug: 'fees-and-burn',
            title: 'Fees, Burn & Economics',
            summary: 'How transaction fees, the 80% app fee burn, zero inflation, and the 70 / 27 / 3 Ecosystem Fee Loop fit together.',
            keywords: 'fees burn sink treasury inflation tokenomics compute units 70 27 3 loop',
            body: `
              <h2>Fixed supply, zero inflation</h2>
              <p>PQSOL launches with <code>--inflation none</code>. All 1,000,000,000 PQSOL exist from Slot 0, matched 1:1 with the Solana Mainnet SPL mint. Validators do not mint new supply to pay staking rewards.</p>

              <h2>How fees flow across the network</h2>
              <p>There are three distinct fee layers on PQSOL:</p>
              <ol>
                <li><strong>Network transaction fees:</strong> Every transaction pays a flat base fee of <code>100,000,000</code> lamports (<strong><code>0.1 PQSOL</code></strong>) per signature, split <strong>50% protocol burn / 50% block producer</strong>, plus any optional priority fee during congestion.</li>
                <li><strong>App-level 80 / 20 burn:</strong> Native DeFi and identity programs (LocusPad launches, BasisDEX swaps, and PQNS name registrations) split their fees on-chain: <strong>80%</strong> goes into <code>BurnSink</code> (an address with no withdrawal instruction, permanently removing those tokens from supply) and <strong>20%</strong> goes to the protocol treasury.</li>
                <li><strong>Ecosystem Fee Loop (70 / 27 / 3):</strong> Protocol revenue streams into three public ML-DSA-44 pool wallets every epoch: <strong>70%</strong> to active validators and StakePQ delegators proportional to active stake, <strong>27%</strong> to ecosystem grants and bounties, and <strong>3%</strong> to core infrastructure operations.</li>
              </ol>

              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Action</th><th>Fee</th><th>Destination</th></tr></thead>
                  <tbody>
                    <tr><td>Standard transaction</td><td>0.1 PQSOL (100,000,000 lamports) flat per signature</td><td>50% protocol burn · 50% block producer</td></tr>
                    <tr><td>Launch a token (LocusPad)</td><td>1,000 PQSOL</td><td>800 PQSOL BurnSink · 200 PQSOL Treasury</td></tr>
                    <tr><td>Swap on BasisDEX</td><td>1.00% of trade volume</td><td>80% BurnSink · 20% Treasury</td></tr>
                    <tr><td>Register a .pq handle (PQNS)</td><td>500 PQSOL (5+ chars) · 2,500 PQSOL (1–4 chars)</td><td>80% BurnSink · 20% Treasury</td></tr>
                    <tr><td>Epoch staking distribution</td><td>70% of fee-loop inflows</td><td>Active validators &amp; StakePQ delegators</td></tr>
                  </tbody>
                </table>
              </div>
            `,
          },
          {
            slug: 'programs',
            title: 'Building Programs (SBPFv3)',
            summary: 'Write, compile, and deploy Rust smart contracts on PQSOL, and avoid the three common post-quantum pitfalls.',
            keywords: 'programs sbpfv3 rust deploy cargo-build-sbf pdas elf',
            body: `
              <h2>Compiling &amp; deploying</h2>
              <p>PQSOL executes Solana SBPFv3 programs. Use standard Rust <code>solana-program</code> crates, compile with <code>--arch v3</code> using Solana Platform Tools v1.57+, and deploy directly to PQSOL:</p>
              <pre data-lang="shell">solana config set --url ${C.rpc}
cargo-build-sbf --arch v3 --tools-version v1.57
solana program deploy target/deploy/your_program.so</pre>

              <h2>Three things to get right for PQSOL</h2>
              <h3>1. Accept off-curve signers and owners</h3>
              <p>Every ML-DSA-44 wallet address is a System Program PDA, which means it is off the Ed25519 curve. Check <code>account.is_signer</code> as usual, but do not reject accounts based on <code>Pubkey::is_on_curve()</code>.</p>

              <h3>2. Verify canonical bumps</h3>
              <p>When deriving PDAs with <code>Pubkey::find_program_address</code>, save the canonical bump inside your account struct on creation and verify it on every write instruction so callers cannot pass non-canonical bumps.</p>

              <h3>3. Make PDA creation safe against dust griefing</h3>
              <p>Anyone can transfer 1 lamport to an uninitialized PDA address before your user initializes it, causing a plain <code>system_instruction::create_account</code> call to fail. Instead, check the existing lamport balance, top up only the rent deficit, then call <code>allocate</code> and <code>assign</code> via <code>invoke_signed</code>:</p>
              <pre data-lang="rust">let rent_min = Rent::get()?.minimum_balance(space);
if target.lamports() &lt; rent_min {
    let deficit = rent_min - target.lamports();
    invoke(&amp;system_instruction::transfer(payer.key, target.key, deficit), &amp;[payer.clone(), target.clone(), system_ai.clone()])?;
}
invoke_signed(&amp;system_instruction::allocate(target.key, space as u64), &amp;[target.clone(), system_ai.clone()], &amp;[seeds])?;
invoke_signed(&amp;system_instruction::assign(target.key, program_id), &amp;[target.clone(), system_ai.clone()], &amp;[seeds])?;</pre>

              <h2>Live Slot-0 core programs (6 SBPFv3 L1 + Mainnet XMSS Vault)</h2>
              <p>All 6 PQSOL L1 programs are deployed at Slot 0 as <strong>SBPFv3 (<code>e_flags=3</code>)</strong> ELF binaries with ML-DSA-44 upgrade authority <code>${C.upgradeAuthority}</code>, delivering the full <strong>9-protocol PQ feature-parity suite</strong> inside the 4,928-byte Transaction V2 cap:</p>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Crate</th><th>Protocols Covered</th><th>Runtime / ELF</th><th>Chain</th><th>Program ID</th></tr></thead>
                  <tbody>
                    <tr><td><code>edge-bridge</code></td><td><a href="/docs/torus-bridge/edge-bridge">TorusBridge L1</a> (Tags 0–8)</td><td>SBPFv3 (<code>e_flags=3</code>) · 111,408 B</td><td>PQSOL</td><td><code>${C.bridgeProg}</code></td></tr>
                    <tr><td><code>edge-amm</code></td><td><a href="/docs/locuspad/overview">LocusPad</a> &amp; <a href="/docs/basisdex/overview">BasisDEX</a> / PumpSwap (Tags 0–22)</td><td>SBPFv3 (<code>e_flags=3</code>) · 318,448 B</td><td>PQSOL</td><td><code>${C.ammProg}</code></td></tr>
                    <tr><td><code>edge-escrow</code></td><td><a href="/docs/latch/overview">Latch Escrows, Streamflow &amp; Merkle Airdrops</a> (Tags 0–15)</td><td>SBPFv3 (<code>e_flags=3</code>) · 175,408 B</td><td>PQSOL</td><td><code>${C.escrowProg}</code></td></tr>
                    <tr><td><code>edge-names</code></td><td><a href="/docs/pqns/overview">PQNS</a> Subdomains, SNS-IP-1 &amp; Marketplace (Tags 0–20)</td><td>SBPFv3 (<code>e_flags=3</code>) · 153,592 B</td><td>PQSOL</td><td><code>${C.namesProg}</code></td></tr>
                    <tr><td><code>pq-squads</code></td><td><a href="/docs/pq-squads/overview">PQ Squads v4</a> Multisig &amp; Treasury (Tags 0–22)</td><td>SBPFv3 (<code>e_flags=3</code>) · 203,912 B</td><td>PQSOL</td><td><code>${C.squadsProg}</code></td></tr>
                    <tr><td><code>pq-stake-pool</code></td><td><a href="/docs/stakepq/overview">StakePQ</a> Liquid Staking <code>stPQSOL</code> &amp; Validator CPI (Tags 0–17)</td><td>SBPFv3 (<code>e_flags=3</code>) · 182,552 B</td><td>PQSOL</td><td><code>${C.stakePoolProg}</code></td></tr>
                    <tr><td><code>edge-mainnet-vault</code></td><td><a href="/docs/torus-bridge/mainnet-xmss">TorusBridge XMSS-SHA256-H10 Vault</a> (Tags 0–5)</td><td>SBPFv0 (<code>e_flags=0</code>) · 117,832 B</td><td>Solana Mainnet</td><td><code>${C.mainnetVaultProg}</code></td></tr>
                  </tbody>
                </table>
              </div>
              <p>Live 1-signer V2 wire sizes compared against upstream classical protocols are served directly by <code>GET /api/pq/protocol-matrix</code>. All 6 L1 programs are curve-independent (zero <code>is_on_curve()</code> checks) and use dust-safe PDA creation.</p>
            `,
          },
        ],
      },
      {
        label: 'APIs & RPC',
        pages: [
          {
            slug: 'http-rpc',
            title: 'HTTP JSON-RPC & Playground',
            summary: 'Public keyless JSON-RPC endpoint, live browser tester, all 37 supported methods, and rate limits.',
            keywords: 'json-rpc http methods getTransaction getAccountInfo sendTransaction rate limit playground',
            body: `
              <div class="docs-endpoint-bar">
                <div class="docs-endpoint-cell">
                  <div><small>HTTP JSON-RPC 2.0</small><code data-live="rpc">${C.rpc}</code></div>
                  <button type="button" class="docs-copy-btn" data-copy-live="rpc">Copy</button>
                </div>
                <div class="docs-endpoint-cell">
                  <div><small>Public Rate Limits</small><code>120 req/min per IP · max 10 batch · 256 KiB</code></div>
                  <button type="button" class="docs-copy-btn" data-copy="${C.rpc}">Copy URL</button>
                </div>
              </div>

              <h2>Live JSON-RPC Playground</h2>
              <p>Test any common method right against the live PQSOL validator and inspect the raw response:</p>
              <div class="docs-rpc-lab" id="docsRpcLab">
                <div class="docs-rpc-lab-head">
                  <strong>PQSOL Live RPC Tester</strong>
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
                <pre class="docs-rpc-lab-out" id="docsRpcOut">// Pick a method and click "Send Request" to query the live chain.</pre>
              </div>

              <h2>Supported direct HTTP methods (36)</h2>
              <p>The public proxy accepts standard read, simulation, and transaction submission calls while blocking admin and faucet methods. Each item in a batch counts as one rate-limit token, and responses return <code>X-RateLimit-Limit</code> and <code>X-RateLimit-Remaining</code> headers.</p>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Category</th><th>Methods</th></tr></thead>
                  <tbody>
                    <tr><td><strong>Cluster &amp; health</strong></td><td><code>getHealth</code>, <code>getVersion</code>, <code>getGenesisHash</code>, <code>getIdentity</code>, <code>getClusterNodes</code>, <code>getVoteAccounts</code>, <code>getHighestSnapshotSlot</code>, <code>getSupply</code>, <code>getInflationRate</code>, <code>getEpochSchedule</code></td></tr>
                    <tr><td><strong>Blocks &amp; slots</strong></td><td><code>getSlot</code>, <code>getSlotLeader</code>, <code>getBlockHeight</code>, <code>getBlockTime</code>, <code>getTransactionCount</code>, <code>getEpochInfo</code>, <code>getBlock</code>, <code>getBlocks</code>, <code>getRecentPerformanceSamples</code></td></tr>
                    <tr><td><strong>Accounts &amp; rent</strong></td><td><code>getBalance</code>, <code>getAccountInfo</code>, <code>getMultipleAccounts</code>, <code>getMinimumBalanceForRentExemption</code></td></tr>
                    <tr><td><strong>SPL tokens</strong></td><td><code>getTokenAccountBalance</code>, <code>getTokenAccountsByOwner</code>, <code>getTokenSupply</code>, <code>getTokenLargestAccounts</code></td></tr>
                    <tr><td><strong>Transactions &amp; fees</strong></td><td><code>getLatestBlockhash</code>, <code>isBlockhashValid</code>, <code>getSignaturesForAddress</code>, <code>getSignatureStatuses</code>, <code>getTransaction</code>, <code>getRecentPrioritizationFees</code>, <code>getFeeForMessage</code>, <code>simulateTransaction</code>, <code>sendTransaction</code></td></tr>
                  </tbody>
                </table>
              </div>

              <div class="docs-callout is-warn">
                <strong>Agave 5 note: <code>getProgramAccounts</code> removed (returns <code>-32601</code>)</strong>
                Agave 5 removed validator-side <code>getProgramAccounts</code> secondary indexing — calling it directly on the validator returns JSON-RPC error <code>-32601</code>. For custom indexers and bots, derive deterministic PDAs or use <code>getSignaturesForAddress(programId)</code> combined with <code>getMultipleAccounts</code> (<code>getMultipleAccountsInfo</code> in <code>@solana/web3.js</code>). You can also query PQSOL's indexed REST endpoints directly (<code>/api/markets</code>, <code>/api/pump/pools</code>, <code>/api/squads/*</code>, <code>/api/streams/*</code>, <code>/api/sns/*</code>, <code>/api/stake-pool/*</code>, <code>/api/schedules</code>, <code>/api/names</code>).
              </div>

              <h2>Error codes</h2>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>HTTP</th><th>JSON-RPC Code</th><th>Cause</th></tr></thead>
                  <tbody>
                    <tr><td><code>400</code></td><td><code>-32700</code></td><td>Invalid JSON body</td></tr>
                    <tr><td><code>400</code></td><td><code>-32600</code></td><td>Malformed request, empty batch, or batch over 10 calls</td></tr>
                    <tr><td><code>403</code></td><td><code>-32601</code></td><td>Method not allowed on the public proxy</td></tr>
                    <tr><td><code>413</code></td><td><code>-32600</code></td><td>Payload exceeds 256 KiB</td></tr>
                    <tr><td><code>429</code></td><td><code>-32005</code></td><td>Rate limit exceeded (see <code>Retry-After</code> header)</td></tr>
                  </tbody>
                </table>
              </div>
            `,
          },
          {
            slug: 'websockets',
            title: 'WebSocket Subscriptions',
            summary: 'Stream real-time slot ticks, account updates, pump callouts, and explorer block metrics over three WebSocket endpoints.',
            keywords: 'websocket pubsub /rpc /ws/pump /ws/explorer slotSubscribe accountSubscribe logsSubscribe signatureSubscribe rootSubscribe callout block-metrics',
            body: `
              <h2>Three live WebSocket endpoints</h2>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>Protocol</th><th>Streamed Payloads</th></tr></thead>
                  <tbody>
                    <tr><td><code>${C.ws}</code></td><td>Solana JSON-RPC PubSub</td><td>Slot ticks, account updates, logs, signature status, consensus roots</td></tr>
                    <tr><td><code>${C.wsPump}</code></td><td>Live Pump Callouts</td><td><code>snapshot</code>, <code>callout</code>, <code>WHALE_ALERT</code>, <code>NEW_COMMENT</code>, <code>pong</code></td></tr>
                    <tr><td><code>${C.wsExplorer}</code></td><td>Explorer Metrics Firehose</td><td>Live <code>block-metrics</code> stream for PQScan (wire size, ML-DSA count, CU, TPS)</td></tr>
                  </tbody>
                </table>
              </div>

              <h2>JSON-RPC PubSub (<code>${C.ws}</code>)</h2>
              <p>Connect any standard Solana WebSocket client to <code>${C.ws}</code>. Targeted subscriptions are open to the public; heavy cluster-wide firehoses like <code>programSubscribe</code> and <code>blockSubscribe</code> are blocked on the shared endpoint.</p>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Subscribe</th><th>Unsubscribe</th><th>What it delivers</th></tr></thead>
                  <tbody>
                    <tr><td><code>slotSubscribe</code></td><td><code>slotUnsubscribe</code></td><td>Live 200ms slot ticks with parent and root slot numbers</td></tr>
                    <tr><td><code>accountSubscribe</code></td><td><code>accountUnsubscribe</code></td><td>Real-time updates whenever a specific account or pool changes</td></tr>
                    <tr><td><code>logsSubscribe</code></td><td><code>logsUnsubscribe</code></td><td>Program logs for trades, bridge transfers, or custom contracts</td></tr>
                    <tr><td><code>signatureSubscribe</code></td><td><code>signatureUnsubscribe</code></td><td>Instant callback once a transaction confirms or finalizes</td></tr>
                    <tr><td><code>rootSubscribe</code></td><td><code>rootUnsubscribe</code></td><td>Finalized consensus root updates</td></tr>
                  </tbody>
                </table>
              </div>

              <h2>Example: subscribe to slots in Node.js</h2>
              <pre data-lang="javascript">const ws = new WebSocket('${C.ws}');

ws.addEventListener('open', () => {
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slotSubscribe', params: [] }));
});

ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.method === 'slotNotification') {
    const { slot, parent, root } = msg.params.result;
    console.log(\`slot=\${slot} parent=\${parent} root=\${root}\`);
  }
});</pre>

              <h2>Live app feeds (<code>/ws/pump</code> &amp; <code>/ws/explorer</code>)</h2>
              <p><code>/ws/pump</code> sends an initial <code>{"type":"snapshot","data":[...]}</code> of the latest 20 callouts on connect, then pushes <code>callout</code>, <code>WHALE_ALERT</code>, and <code>NEW_COMMENT</code> events in real time (an SSE fallback is also available at <code>GET /api/pump/stream</code>). <code>/ws/explorer</code> immediately pushes the latest <code>{"type":"block-metrics", ...}</code> snapshot and streams every new block summary live.</p>
              <pre data-lang="javascript">// Subscribe to live LocusPad/BasisDEX callouts & whale alerts
const pumpWs = new WebSocket('${C.wsPump}');
pumpWs.addEventListener('message', (ev) => {
  const { type, data } = JSON.parse(ev.data);
  console.log(type, data);
});

// Subscribe to live PQScan block metrics
const expWs = new WebSocket('${C.wsExplorer}');
expWs.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  console.log(msg.type, msg);
});</pre>
              <p>If your bot needs unfiltered <code>programSubscribe</code> streams or higher throughput, run your own non-voting RPC node with <a href="/docs/pqnode/join-script">PQNode</a> to connect to local <code>ws://127.0.0.1:8900</code>.</p>
            `,
          },
          {
            slug: 'rest-api',
            title: 'REST API Reference',
            summary: 'Complete list of indexed HTTP endpoints across all 9 PQSOL protocols under https://pqsol.xyz/api.',
            keywords: 'rest api endpoints /api/network /api/pump /api/squads /api/streams /api/sns /api/stake-pool /api/pq /api/wallet /api/markets /api/bridge /api/explorer /api/schedules /api/names /api/staking',
            body: `
              <h2>Base URL &amp; limits</h2>
              <p>All REST routes are served with CORS enabled at <code>https://pqsol.xyz</code>. Read routes allow 300 requests/minute per IP; bridge relay routes allow 30/minute; metadata uploads allow 10/minute. Write-action <code>POST .../build/:action</code> routes return unsigned instruction payloads ready for client-side ML-DSA-44 V2 signing (private keys never leave your client).</p>

              <h3>Core, Bridge &amp; Legacy Market Routes</h3>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>App</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>GET /bridge-programs.json</code></td><td>PQSOL</td><td>Full deployment manifest: all 6 SBPFv3 program IDs, PDAs, quorum keys, and Mainnet XMSS roots</td></tr>
                    <tr><td><code>GET /api/network</code></td><td>PQSOL</td><td>Live slot, epoch, genesis hash, shred version, validators, bridge vault, burn totals, and <code>pqConsensusFinality</code></td></tr>
                    <tr><td><code>GET /api/bridge/status</code></td><td>TorusBridge</td><td>Live Mainnet and L1 reserves, transfer limits, and active bridge mode</td></tr>
                    <tr><td><code>GET /api/bridge/assets</code></td><td>TorusBridge</td><td>Registered multi-asset bridged SPL tokens (<code>EDGBTC01</code>) and limits</td></tr>
                    <tr><td><code>GET /api/bridge/guardians</code></td><td>TorusBridge</td><td>Configured N-of-M ML-DSA-44 Guardian Set (<code>EDGGRD01</code>, up to 7 guardians)</td></tr>
                    <tr><td><code>POST /api/bridge/build/return-spl</code></td><td>TorusBridge</td><td>Builds unsigned Tag 7 <code>ReturnSplToMainnet</code> instruction</td></tr>
                    <tr><td><code>POST /api/bridge/prepare-deposit</code></td><td>TorusBridge</td><td>Builds an unsigned Mainnet SPL deposit + memo transaction</td></tr>
                    <tr><td><code>POST /api/bridge/redeem</code></td><td>TorusBridge</td><td>Verifies a finalized Mainnet lock and releases native PQSOL on L1</td></tr>
                    <tr><td><code>POST /api/bridge/return</code></td><td>TorusBridge</td><td>Verifies a finalized L1 return and unlocks Mainnet SPL via the XMSS vault</td></tr>
                    <tr><td><code>GET /api/bridge/history</code></td><td>TorusBridge</td><td>Recent bridge transfers (optional <code>?address=&amp;limit=</code>)</td></tr>
                    <tr><td><code>GET /api/markets</code></td><td>BasisDEX</td><td>All live markets with price, market cap, reserves, and graduation progress</td></tr>
                    <tr><td><code>GET /api/markets/:mint</code></td><td>BasisDEX</td><td>Single market detail plus recent trades</td></tr>
                    <tr><td><code>POST /api/markets/metadata</code></td><td>LocusPad</td><td>Uploads square WebP token art (max 75 KiB) and returns its metadata URI</td></tr>
                  </tbody>
                </table>
              </div>

              <h3>LocusPad &amp; BasisDEX / PumpSwap (<code>/api/pump/*</code>)</h3>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>GET /api/pump/spec</code></td><td>Tags 7–13 spec, PDA mint/ATA flags, fee caps, and V2 wire-size comparison</td></tr>
                    <tr><td><code>GET /api/pump/pools</code></td><td>All PumpSwap CPMM pools (<code>PQPSWP01</code>) with reserves, fees, and LP supply</td></tr>
                    <tr><td><code>GET /api/pump/quote-multihop</code></td><td>Multi-hop Token A &rarr; PQSOL &rarr; Token B quote with fee &amp; price-impact breakdown</td></tr>
                    <tr><td><code>GET /api/pump/candles/:mint</code></td><td>OHLCV price candles for bonding-curve and graduated AMM markets</td></tr>
                    <tr><td><code>GET /api/pump/creator-fees/:creator</code></td><td>Creator fee vault balance and accrued lamports</td></tr>
                    <tr><td><code>GET /api/pump/callouts</code></td><td>Recent live callouts, trades, graduations, and whale alerts (<code>?limit=</code>)</td></tr>
                    <tr><td><code>GET /api/pump/stream</code></td><td>Server-Sent Events (SSE) fallback for live callouts (WS at <code>/ws/pump</code>)</td></tr>
                    <tr><td><code>GET /api/pump/comments/:mint</code></td><td>Paginated signed comments for a token (<code>?limit=&amp;offset=</code>)</td></tr>
                    <tr><td><code>POST /api/pump/comments/:mint</code></td><td>Post an ML-DSA-44 or Ed25519 signed comment (<code>PQSOL_COMMENT_V1</code>)</td></tr>
                    <tr><td><code>POST /api/pump/comments/:id/like</code></td><td>Like a comment by ID</td></tr>
                    <tr><td><code>GET /api/pump/koth</code></td><td>Current King-of-the-Hill token closest to graduation</td></tr>
                    <tr><td><code>GET /api/pump/trending</code></td><td>Filtered boards: <code>koth</code>, <code>graduating</code>, <code>graduated</code>, <code>new</code>, <code>trending</code></td></tr>
                    <tr><td><code>GET /api/pump/holders/:mint</code></td><td>Token holder distribution and top balances</td></tr>
                    <tr><td><code>GET /api/pump/holder-rewards/:mint</code></td><td>Token holder rewards pool state &amp; distribution status</td></tr>
                    <tr><td><code>GET /api/pump/volume-incentives/:address</code></td><td>Trader volume accumulator &amp; claimable incentive vault</td></tr>
                    <tr><td><code>GET /api/pump/profile/:address</code></td><td>Creator/trader profile with launches, holdings, and creator fees</td></tr>
                    <tr><td><code>POST /api/pump/build/:action</code></td><td>Build unsigned ixs: <code>set-fee-sharing</code>, <code>distribute-fee-sharing</code>, <code>claim-cashback</code>, <code>accrue-cashback</code>, <code>configure-block0-tax</code>, <code>transfer-fee-authority</code>, <code>revoke-fee-authority</code>, <code>enable-holder-rewards</code>, <code>distribute-holder-rewards</code>, <code>sync-volume-incentives</code>, <code>claim-volume-incentives</code></td></tr>
                  </tbody>
                </table>
              </div>

              <h3>PQ Squads v4 Multisig (<code>/api/squads/*</code>)</h3>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>GET /api/squads/spec</code></td><td>Protocol limits, permission bitmasks, status/period enums, and upstream wire comparison</td></tr>
                    <tr><td><code>GET /api/squads/member/:address</code></td><td>All multisigs where <code>:address</code> is a member (SQLite + RPC indexed)</td></tr>
                    <tr><td><code>GET /api/squads/multisig/:address</code></td><td>Decoded <code>Multisig</code> account (threshold, time lock, members, vault PDAs)</td></tr>
                    <tr><td><code>GET /api/squads/multisig/:address/proposals</code></td><td>All proposals with vote tallies, status, and linked tx payloads</td></tr>
                    <tr><td><code>GET /api/squads/multisig/:address/batches</code></td><td>Ordered multi-transaction batches and execution progress</td></tr>
                    <tr><td><code>GET /api/squads/multisig/:address/spending-limits</code></td><td>Active recurring or one-time spending limits</td></tr>
                    <tr><td><code>POST /api/squads/build/:action</code></td><td>Unsigned ix builder for all 23 tags (<code>create</code>, <code>proposal-*</code>, <code>vault-tx-*</code>, <code>approve</code>/<code>reject</code>/<code>cancel</code>/<code>execute</code>, <code>config-tx-*</code>, <code>spending-limit-*</code>, <code>buffer-*</code>, <code>batch-*</code>, <code>vault-tx-close</code>, <code>batch-close</code>)</td></tr>
                  </tbody>
                </table>
              </div>

              <h3>Latch Escrows, Streamflow &amp; Merkle Airdrops (<code>/api/schedules*</code> &amp; <code>/api/streams/*</code>)</h3>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>GET /api/schedules</code></td><td>All conditional payment schedules (optional <code>?address=&amp;status=</code>)</td></tr>
                    <tr><td><code>GET /api/schedules/:escrow</code></td><td>Single decoded <code>EscrowAccount</code> (<code>EDGESC01</code>)</td></tr>
                    <tr><td><code>GET /api/streams/spec</code></td><td>Stream &amp; airdrop discriminators, flags, PDA seeds, crank bounty cap, and wire specs</td></tr>
                    <tr><td><code>GET /api/streams/crankable</code></td><td>Streams with <code>FLAG_AUTO_WITHDRAW=64</code> and claimable unlocked balances</td></tr>
                    <tr><td><code>GET /api/streams/address/:address</code></td><td>Streams sent or received by <code>:address</code></td></tr>
                    <tr><td><code>GET /api/streams/:streamPda</code></td><td>Single decoded <code>StreamAccount</code> (<code>PQSTRM01</code>) with live unlocked math</td></tr>
                    <tr><td><code>POST /api/streams/build/:action</code></td><td>Unsigned ix builder: <code>create</code>, <code>withdraw</code>, <code>cancel</code>, <code>transfer</code>, <code>topup</code>, <code>pause</code>, <code>resume</code>, <code>crank</code>, <code>update-rate</code></td></tr>
                    <tr><td><code>GET /api/streams/airdrops</code></td><td>List indexed instant &amp; vested SHA-256 Merkle airdrop distributors</td></tr>
                    <tr><td><code>GET /api/streams/airdrops/:pda</code></td><td>Single decoded <code>DistributorAccount</code> (<code>PQADRP01</code>) or <code>VestedDistributorAccount</code> (<code>PQVDRP01</code>, 208 B)</td></tr>
                    <tr><td><code>POST /api/streams/airdrops/build-tree</code></td><td>Build deterministic SHA-256 Merkle tree &amp; per-claimant proofs</td></tr>
                    <tr><td><code>POST /api/streams/airdrops/build/:action</code></td><td>Unsigned ix builder: <code>create</code>, <code>claim</code>, <code>clawback</code>, <code>create-vested</code>, <code>claim-vested</code></td></tr>
                  </tbody>
                </table>
              </div>

              <h3>PQNS Names, SNS-IP-1 Records &amp; Marketplace (<code>/api/names*</code> &amp; <code>/api/sns/*</code>)</h3>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>GET /api/names</code></td><td>Config, fees, burn totals, and registered root <code>.pq</code> handles</td></tr>
                    <tr><td><code>GET /api/names/resolve/:name</code></td><td>Forward lookup from a <code>.pq</code> name to its owner and target address</td></tr>
                    <tr><td><code>GET /api/names/reverse/:address</code></td><td>Verified reverse lookup from an address to its primary <code>.pq</code> name</td></tr>
                    <tr><td><code>POST /api/names/index</code></td><td>Immediately index a newly registered name</td></tr>
                    <tr><td><code>GET /api/sns/spec</code></td><td>Tags 0–20, all 12 SNS-IP-1 record types, discriminators, and marketplace fee bps</td></tr>
                    <tr><td><code>GET /api/sns/profile/:domain</code></td><td>Full domain record, subdomains, and all typed SNS-IP-1 profile records</td></tr>
                    <tr><td><code>GET /api/sns/subdomains/:name</code></td><td>List all subdomains under parent <code>.pq</code> domain <code>:name</code></td></tr>
                    <tr><td><code>GET /api/sns/reverse-batch</code></td><td>Batch reverse-resolve multiple addresses to primary <code>.pq</code> handles</td></tr>
                    <tr><td><code>POST /api/sns/build/:action</code></td><td>Unsigned ix builder: <code>create-subdomain</code>, <code>update-subdomain</code>, <code>set-record</code>, <code>delete-record</code>, <code>clear-reverse</code>, <code>burn-name</code>, <code>transfer-subdomain</code>, <code>delete-subdomain</code>, <code>verify-record-roa</code></td></tr>
                    <tr><td><code>GET /api/sns/marketplace/listings</code></td><td>Active on-chain <code>.pq</code> domain listings (<code>PQLST001</code>, supports <code>?category=all|short|digits|letters</code>)</td></tr>
                    <tr><td><code>GET /api/sns/marketplace/offers/:domain</code></td><td>Active escrowed offers (<code>PQOFR001</code>) for a domain</td></tr>
                    <tr><td><code>POST /api/sns/marketplace/build/:action</code></td><td>Unsigned ix builder: <code>list</code>, <code>cancel-listing</code>, <code>buy</code>, <code>make-offer</code>, <code>cancel-offer</code>, <code>accept-offer</code></td></tr>
                  </tbody>
                </table>
              </div>

              <h3>StakePQ Liquid Staking &amp; Native Staking (<code>/api/staking*</code> &amp; <code>/api/stake-pool/*</code>)</h3>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>GET /api/staking</code></td><td>Validators, active stake, 70/27/3 pool balances, and recent epoch payouts</td></tr>
                    <tr><td><code>GET /api/staking/accounts/:address</code></td><td>Native Stake Program accounts belonging to a wallet</td></tr>
                    <tr><td><code>POST /api/staking/index</code></td><td>Immediately index a newly delegated native stake account</td></tr>
                    <tr><td><code>GET /api/stake-pool/spec</code></td><td><code>stPQSOL</code> mint, PDAs, TVL, live exchange rate, fees, and cooldown epochs</td></tr>
                    <tr><td><code>GET /api/stake-pool/quote</code></td><td>Quote deposits, instant withdrawals, and delayed unstake tickets</td></tr>
                    <tr><td><code>GET /api/stake-pool/tickets/:owner</code></td><td>Pending <code>DelayedUnstakeTicket</code> accounts (<code>PQSTKT01</code>) for an owner</td></tr>
                    <tr><td><code>GET /api/stake-pool/metadata.json</code></td><td><code>stPQSOL</code> liquid staking token metadata JSON</td></tr>
                    <tr><td><code>GET /api/stake-pool/validators</code></td><td>Decoded <code>ValidatorList</code> PDA (<code>9r3Ms4RtpKkPKULdR7CbbWxMXxcVtkBeBXeUJY3HS6p6</code>)</td></tr>
                    <tr><td><code>POST /api/stake-pool/build/:action</code></td><td>Unsigned ix builder: <code>deposit</code>, <code>withdraw-instant</code>, <code>order-unstake</code>, <code>claim-unstake</code>, <code>inject-rewards</code>, <code>init-validator-list</code>, <code>add-validator</code>, <code>increase-stake</code>, <code>decrease-stake</code>, <code>harvest-stake</code>, <code>set-staker</code>, <code>update-validator-balance</code>, <code>remove-validator</code>, <code>deposit-stake</code>, <code>withdraw-stake</code></td></tr>
                  </tbody>
                </table>
              </div>

              <h3>PQScan Explorer, PQ Metrics &amp; Wallet SDK (<code>/api/explorer/*</code>, <code>/api/pq/*</code>, <code>/api/wallet/*</code>)</h3>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Endpoint</th><th>Description</th></tr></thead>
                  <tbody>
                    <tr><td><code>GET /api/explorer/recent</code></td><td>Latest blocks and indexed transactions</td></tr>
                    <tr><td><code>GET /api/explorer/block/:slot</code></td><td>Block leader, epoch, rewards, compute units, and transactions (with archive fallback)</td></tr>
                    <tr><td><code>GET /api/explorer/tx/:sig</code></td><td>Decoded V0 or V2 transaction, raw wire bytes, balance deltas, and logs</td></tr>
                    <tr><td><code>GET /api/explorer/address/:addr</code></td><td>Balance, owner, SPL tokens, and signature history</td></tr>
                    <tr><td><code>GET /api/pq/recent</code></td><td>Archived finalized V2 ML-DSA-44 transactions</td></tr>
                    <tr><td><code>GET /api/pq/tx-metrics/:sig</code></td><td>Wire bytes, shreds used, ML-DSA signer count, CU, programs touched, and resolved <code>.pq</code> handles</td></tr>
                    <tr><td><code>GET /api/pq/block-metrics/:slot</code></td><td>Aggregated per-block PQ telemetry (V2 share, bytes, ML-DSA verifications)</td></tr>
                    <tr><td><code>GET /api/pq/protocol-matrix</code></td><td>Live 9-protocol feature-parity matrix with ELF sizes, runtimes, and V2 wire-byte proofs</td></tr>
                    <tr><td><code>GET /api/pq/tokens</code></td><td>Token leaderboard &amp; metrics powering <code>/explorer/tokens</code></td></tr>
                    <tr><td><code>GET /api/pq/token-holders/:mint</code></td><td>Holder table &amp; distribution metrics for any SPL token mint</td></tr>
                    <tr><td><code>GET /api/pq/address-activity/:address</code></td><td>Token Transfers, DeFi Swaps, and full activity history (supports <code>?format=csv</code>)</td></tr>
                    <tr><td><code>GET /api/pq/program-stats</code></td><td>Aggregated usage counts and metrics across all 6 L1 programs</td></tr>
                    <tr><td><code>GET /api/wallet/portfolio/:address</code></td><td>Unified balances: native PQSOL, SPL tokens, <code>stPQSOL</code>, multisigs, streams, creator vaults, and <code>.pq</code> handles</td></tr>
                    <tr><td><code>GET /api/wallet/hd-spec</code></td><td>Deterministic multi-account HD derivation spec (<code>m/759'/501'/{accountIndex}'</code>)</td></tr>
                    <tr><td><code>POST /api/wallet/simulate-preview</code></td><td>Pre-sign balance-diff simulator with wire metrics, logs, and risk warnings</td></tr>
                    <tr><td><code>GET /api/wallet/provider-sdk.js</code></td><td>Zero-dependency browser dApp provider injecting <code>window.pqsol</code></td></tr>
                  </tbody>
                </table>
              </div>
            `,
          },
        ],
      },
      {
        label: 'SDKs & Tooling',
        pages: [
          {
            slug: 'sdk',
            title: '@pqsol/sdk (JS / TS)',
            summary: 'Official JavaScript and TypeScript SDK for ML-DSA-44 V2 signing, instruction builders, PDAs, and AMM quotes.',
            keywords: 'sdk @pqsol/sdk PqsolClient buildSignedV2Transaction quoteBuy buildBuyInstruction',
            body: `
              <h2>Install &amp; run tests</h2>
              <p><code>@pqsol/sdk</code> lives in the <code>sdk/</code> directory with full TypeScript types (<code>index.d.ts</code>). It requires Node.js 22.5 or newer.</p>
              <pre data-lang="shell">cd sdk && npm install
node --test test/sdk.test.js</pre>

              <h2>Available modules</h2>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Area</th><th>Exports</th></tr></thead>
                  <tbody>
                    <tr><td><strong>Network config</strong></td><td><code>PQSOL_CONFIG</code> (RPC/WS URLs, genesis hash, shred version, program IDs, Mainnet mint)</td></tr>
                    <tr><td><strong>ML-DSA-44 &amp; V2</strong></td><td><code>generateMlDsa44Keypair</code>, <code>deriveMlDsa44Keypair</code>, <code>signMlDsa44</code>, <code>verifyMlDsa44</code>, <code>compileV2Message</code>, <code>buildSignedV2Transaction</code>, <code>computeV2TxId</code></td></tr>
                    <tr><td><strong>Client</strong></td><td><code>PqsolClient</code> (<code>rpc</code>, <code>getNetwork</code>, <code>getBalance</code>, <code>getTransaction</code>, <code>sendV2Transaction</code>, <code>sendTransferPq</code>, <code>getMarkets</code>, <code>getPool</code>, <code>getSchedules</code>)</td></tr>
                    <tr><td><strong>Instruction builders</strong></td><td><code>buildCreateMarketInstruction</code>, <code>buildBuyInstruction</code>, <code>buildSellInstruction</code>, <code>buildReturnToMainnetInstruction</code>, <code>buildCreateScheduleInstruction</code>, <code>buildClaimScheduleInstruction</code>, <code>buildCancelScheduleInstruction</code></td></tr>
                    <tr><td><strong>PDAs &amp; decoders</strong></td><td><code>deriveBridgeVaultPda</code>, <code>derivePoolPda</code>, <code>deriveEscrowPda</code>, <code>depositIdForSignature</code>, <code>decodeMarketConfig</code>, <code>decodePool</code></td></tr>
                    <tr><td><strong>AMM quotes</strong></td><td><code>quoteBuy(edgeInLamports, pool, config)</code>, <code>quoteSell(tokensIn, pool, config)</code></td></tr>
                  </tbody>
                </table>
              </div>

              <h2>Example scripts</h2>
              <p>Run any script in <code>sdk/examples/</code> without a seed to preview a dry-run transaction, or set <code>PQSOL_SEED_HEX</code> (64 hex characters) to sign and send:</p>
              <pre data-lang="shell">node examples/pq-transfer.mjs
node examples/verge-swap.mjs
node examples/cadence-escrow.mjs
node examples/flint-launch.mjs</pre>
            `,
          },
          {
            slug: 'pqsol-mjs',
            title: 'pqsol.mjs Starter Script',
            summary: 'A single Node 20+ file with zero dependencies to verify the chain and decode finalized ML-DSA-44 transactions.',
            keywords: 'pqsol.mjs starter script download verify block inspect v2 wire',
            body: `
              <h2>Verify a live post-quantum block in 5 seconds</h2>
              <p>Download <code>pqsol.mjs</code> and run it with Node 20+. With zero npm installs, it verifies the genesis hash, checks live slot speed, finds the latest finalized V2 ML-DSA-44 transaction, and parses its wire bytes in your terminal.</p>
              <div class="docs-code-wrap">
                <div class="docs-code-bar">
                  <span>Usage</span>
                  <div class="docs-code-tabs">
                    <button type="button" class="docs-copy-btn" id="docsDownloadStarter">Download pqsol.mjs</button>
                    <button type="button" class="docs-copy-btn" id="docsCopyStarter">Copy source</button>
                  </div>
                </div>
                <pre><code>node pqsol.mjs
node pqsol.mjs inspect &lt;V2_TXID&gt;
node pqsol.mjs status &lt;SIGNATURE&gt;</code></pre>
              </div>

              <h2>Full source</h2>
              <div class="docs-code-wrap">
                <div class="docs-code-bar">
                  <span>pqsol.mjs</span>
                  <button type="button" class="docs-copy-btn" id="docsCopyStarter2">Copy</button>
                </div>
                <pre><code id="docsStarterSource">Loading live starter source…</code></pre>
              </div>
            `,
          },
          {
            slug: 'cli',
            title: 'Solana CLI',
            summary: 'Use the standard Solana CLI against PQSOL for cluster checks and program deployment.',
            keywords: 'solana cli config deploy cargo-build-sbf arch v3 inflation epoch-info',
            body: `
              <h2>Configure the CLI</h2>
              <p>Point your local Solana CLI at PQSOL's public RPC:</p>
              <pre data-lang="shell">solana config set --url ${C.rpc}
solana genesis-hash
solana inflation
solana epoch-info
solana validators</pre>

              <h2>Compile &amp; deploy SBPFv3 programs</h2>
              <pre data-lang="shell">cargo-build-sbf --arch v3 --tools-version v1.57
solana program deploy target/deploy/my_program.so --url ${C.rpc}</pre>
            `,
          },
          {
            slug: 'registry',
            title: 'Network Registry',
            summary: 'Live endpoints, program IDs, PDAs, and fee-loop addresses hydrated directly from the chain.',
            keywords: 'constants genesis hash shred version program ids pdas addresses registry',
            body: `
              <h2>Live addresses &amp; constants</h2>
              <p>Every address below is pulled live from <code>/api/network</code>, <code>/bridge-programs.json</code>, <code>/api/staking</code>, and <code>/api/pq/protocol-matrix</code>. All 6 Slot-0 L1 programs run as SBPFv3 (<code>e_flags=3</code>) with ML-DSA-44 upgrade authority <code>${C.upgradeAuthority}</code>. Bookmark this page whenever you need to verify a program ID, PDA, or genesis parameter.</p>
              <div class="docs-ref-list" id="docsLiveRegistry"></div>

              <h2>Agave 5 indexing notes</h2>
              <p>Current live genesis hash is <code>${C.genesis}</code> and shred version is <code>${C.shred}</code>. Note that Agave 5 removed validator-side <code>getProgramAccounts</code> (returns <code>-32601</code>); use <code>getSignaturesForAddress</code> + <code>getMultipleAccounts</code> (<code>getMultipleAccountsInfo</code>) or PQSOL's indexed REST APIs instead.</p>

              <h2>Standard Solana program addresses</h2>
              <div class="docs-table-wrap">
                <table class="docs-table">
                  <thead><tr><th>Program / Unit</th><th>Value</th><th>Role on PQSOL</th></tr></thead>
                  <tbody>
                    <tr><td>System Program</td><td><code>11111111111111111111111111111111</code></td><td>Native transfers, account allocation, ML-DSA-44 PDA derivation</td></tr>
                    <tr><td>Stake Program</td><td><code>Stake11111111111111111111111111111111111111</code></td><td>Native validator delegation (StakePQ)</td></tr>
                    <tr><td>SPL Token Program</td><td><code>TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA</code></td><td>Token mints and pool vaults (LocusPad &amp; BasisDEX)</td></tr>
                    <tr><td>Memo Program</td><td><code>MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr</code></td><td>Mainnet deposit routing memos (TorusBridge)</td></tr>
                    <tr><td>Native PQSOL unit</td><td><code>1,000,000,000</code> lamports per PQSOL</td><td>9 decimals on PQSOL L1</td></tr>
                    <tr><td>Mainnet SPL unit</td><td><code>1,000,000</code> raw units per PQSOL</td><td>6 decimals on Solana Mainnet</td></tr>
                  </tbody>
                </table>
              </div>
            `,
          },
        ],
      },
    ],
  });
})();
