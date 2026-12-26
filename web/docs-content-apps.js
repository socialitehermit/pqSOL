/* PQSOL Developer Docs — Dedicated tabs for all 10 ecosystem apps & infrastructure (9-protocol PQ parity suite).
 * Plain, human explanations paired with exact source-verified references. */
(() => {
  window.PQSOL_DOCS_TABS = window.PQSOL_DOCS_TABS || [];

  const C = {
    rpc: 'https://pqsol.xyz/rpc',
    wsPump: 'wss://pqsol.xyz/ws/pump',
    wsExplorer: 'wss://pqsol.xyz/ws/explorer',
    genesis: 'AeEAq1ohxb3xFWMaiBaQx5fSkk7ptjsNd8w68sLE6Dsa',
    shred: '58158',
    agaveCommit: 'e06f5f3c071417afe930072b3552606fe4b0cddf',
    entrypoint: 'pqsol.xyz:8201',
    knownVal: 'CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb',
    upgradeAuthority: '3yA5HzfPHnVWEURMf8TrtX51u6TabwhsUdP7Lc14Wmke',
    mainnetMint: 'kDSSosY1N6kYikrfgfLUnE587xqgXKZtdKjeXAupump',
    bridgeProg: 'ASQwY8JA3ieFwCwZQ16Ux4WUpTrn9CyoZjUSTuxXbq1V',
    bridgeConfig: 'Bri8puQyC3qKG7gLwocjDJXpdkDjf2dxRaZdAaPSGDHG',
    bridgeVault: '5YXCMi8wod6adkCQbveQiKeXqmPubw8hghtK4VioMfbC',
    mainnetVaultProg: '56j7apaSE8wDSJBNuCSFavNEPAeYFEn6WTWXLFus8ABC',
    mainnetVaultConfig: 's1pAZQydfBfoAxh39P4EMNM9C7Yiag1c8hvWhT1Gh78',
    mainnetVaultAuth: '7wHyoZ1W9psYhuNU3FD7wHyiGgmfP8vaa6srvsguvc6F',
    mainnetVaultAta: 'Tmzyc3vkaB2Mi8A7q5JAP7BgzVtrM2gp9CXDdqiKP98',
    xmssRootA: '27accd80c40314732d2692b3efc0fae3ab0dcf75756530aa0ef924200625aa50',
    xmssRootB: 'd575fcdb1f8ef46d8bef05c76b76e933a58a8b8ad0a3f7781807c39e684f3d82',
    l1Auth: '3yA5HzfPHnVWEURMf8TrtX51u6TabwhsUdP7Lc14Wmke',
    l1Cosigner: '3vtRr62YfEcEYQCsw94iPT3kBtSup6NmwqdSae8wRgGu',
    ammProg: '6KVLS1MCAWVFaVvEKWT7YePB93QcFiP4aRnJCNMAp35K',
    ammConfig: 'HvSGaFCBCnzctLKRQq5EMqB9x7PkHYk1CPAqT262apji',
    burnSink: '5QJEtH3ZZYzsgqruUA5QhjsmfwyGGKj2UH7jxyXVFuXd',
    treasury: 'F5rGNALvz9aSLXTts11Sw7sbhLMBb6sHP12Vqupjg8yh',
    escrowProg: '6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS',
    namesProg: '8GnTdD3aTFvvfZZtVmSqvkq9W2CVWLvgoxkY8dki9ZSE',
    namesConfig: 'Dw3azdBEgH46NJ4mFYQCLLWRsNCj2PU97JuWRddicHAM',
    squadsProg: '7Yz2UXgftVQnokTooQPxiZdtqyVAFdB2GyBEma9Esf7m',
    stakePoolProg: '7SEYZU9fwDGscDoC1EkVpQjwJpMva558nBxk9RH8ndyZ',
    stakePoolConfig: '3xS1UpX1Lvd6syhN23kr5sdmSGDNJ8ppHSy5tykcFGka',
    stPqsolMint: '9MnvTeRRtXsoCYaf33iXb9GAAPmMAfvW2eZreqyJR96L',
    stakePoolReserve: 'EbgjZZ87t69U2qRiaR8cyyPUsLzBxun6S7AizGHvT5pV',
    validatorListPda: '9r3Ms4RtpKkPKULdR7CbbWxMXxcVtkBeBXeUJY3HS6p6',
    stakingPool: 'DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN',
    grantsWallet: '9SmCyd1TBA7ysXCVi3BCdwM2CDHaUitGZjkTpvHPtrYQ',
    foundationWallet: '1479c5ep2ycYTZmHRcUEosLn6Lzpg2J24HPhg2tdYcS',
    bootstrapVote: 'g4Jd7B3a1gDtRuFbYytEPngwdS7Ryva9VwtUygXToRR',
  };

  window.PQSOL_DOCS_TABS.push(
    /* ================================================================ 1. LATTICE WALLET */
    {
      id: 'lattice-wallet',
      label: 'Lattice Wallet',
      title: 'Lattice Wallet',
      kicker: 'SELF-CUSTODY WALLET',
      desc: 'Post-quantum browser wallet and Wallet Standard support.',
      appHref: '/wallet',
      groups: [
        {
          label: 'Using & Integrating',
          pages: [
            {
              slug: 'overview',
              title: 'How Lattice Wallet Works',
              summary: 'Client-side custody for ML-DSA-44 keys with encrypted local storage and support for Phantom and Solflare.',
              keywords: 'lattice wallet signet self custody browser encrypted keypair security',
              body: `
                <h2>Two ways to sign on PQSOL</h2>
                <p><a href="/wallet">Lattice Wallet</a> lets you use PQSOL in two ways: either generate a native post-quantum <strong>ML-DSA-44</strong> wallet right inside your browser, or connect an existing Solana wallet like Phantom or Solflare.</p>
                <p>When you create an ML-DSA-44 wallet in Lattice, key generation, encryption, and transaction signing all run locally in your browser via WebCrypto and <code>pq-bundle.js</code>. Your seed phrase and passphrase never touch a server.</p>

                <h2>How sessions and locking work</h2>
                <ul>
                  <li><strong>At rest (<code>localStorage</code>):</strong> Only your encrypted vault blob (key <code>edgenet:self:v1</code>) is saved to disk. Without your passphrase, the stored ciphertext is unreadable.</li>
                  <li><strong>While unlocked (<code>sessionStorage</code>):</strong> Unlocking your wallet decrypts the 32-byte seed into the current browser tab's <code>sessionStorage</code> (<code>edgenet:self:session:v1</code>) so you do not have to retype your passphrase on every page click.</li>
                  <li><strong>Automatic wipe:</strong> Clicking Lock, switching to an external wallet, or closing the browser tab clears the unlocked secret from memory immediately.</li>
                </ul>

                <div class="docs-callout is-warn">
                  <strong>Save a backup before funding</strong>
                  Because no server stores your seed, clearing browser site data deletes your local encrypted vault. Export your JSON backup or <code>ml-dsa-44:&lt;seedHex&gt;</code> recovery string right after creating a wallet.
                </div>
              `,
            },
            {
              slug: 'key-derivation',
              title: 'Key Derivation & Backups',
              summary: 'How a 32-byte seed becomes an ML-DSA-44 keypair and 32-byte PQSOL address, plus supported backup formats.',
              keywords: 'key derivation xi sha256 typed-signer pda ml-dsa-44 keygen backup',
              body: `
                <h2>From 32-byte seed to on-chain address</h2>
                <p>Lattice Wallet follows the same deterministic derivation path used by <code>@pqsol/sdk</code> and Agave 5, so any wallet created in the browser imports cleanly into Node.js scripts and back again:</p>
                <pre data-lang="javascript">// 1. Hash the 32-byte seed with the SIMD-0759 domain label
const xi = sha256(concatBytes(utf8('solana-ml-dsa-44-key-derive-v1'), seed32));

// 2. Run FIPS-204 ML-DSA-44 KeyGen (produces 1,312 B public key, 2,560 B secret key)
const { publicKey, secretKey } = ml_dsa44.keygen(xi);

// 3. Derive the 32-byte System Program PDA address + bump
const [address, bump] = PublicKey.findProgramAddressSync(
  [utf8('typed-signer'), Uint8Array.of(0x01), sha256(publicKey)],
  SystemProgram.programId
);</pre>

                <h2>Backup &amp; import formats</h2>
                <p>Lattice Wallet supports three import and export formats:</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Format</th><th>Example / Shape</th><th>When to use</th></tr></thead>
                    <tbody>
                      <tr><td>Prefixed seed string</td><td><code>ml-dsa-44:&lt;64-hex-chars&gt;</code></td><td>Fastest format for password managers and copy-paste recovery.</td></tr>
                      <tr><td>V2 Keypair JSON</td><td><code>{"v":2,"scheme":"ml-dsa-44","address":"...","seedHex":"...","publicKeyHex":"..."}</code></td><td>Archival file backup and sharing with <code>@pqsol/sdk</code> scripts.</td></tr>
                      <tr><td>Legacy Ed25519</td><td>64-byte JSON array or Base58 secret</td><td>Importing an older Solana keypair so you can migrate it to ML-DSA-44.</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'keystore',
              title: 'Encrypted Keystore Schema',
              summary: 'How Lattice encrypts your seed in browser storage using PBKDF2-SHA256 and AES-256-GCM.',
              keywords: 'keystore pbkdf2 600000 aes-256-gcm localstorage ciphertext iv salt',
              body: `
                <h2>Encryption parameters</h2>
                <p>Every browser wallet is encrypted with the browser's built-in WebCrypto API before touching <code>localStorage</code>:</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Setting</th><th>Value</th></tr></thead>
                    <tbody>
                      <tr><td>Key derivation (KDF)</td><td><code>PBKDF2-SHA256</code></td></tr>
                      <tr><td>Iterations</td><td><code>600,000</code> (accepts <code>100,000</code> to <code>5,000,000</code> on import)</td></tr>
                      <tr><td>Passphrase rules</td><td>Unicode <code>NFKC</code> normalized, minimum 8 characters</td></tr>
                      <tr><td>Cipher &amp; nonce</td><td><code>AES-256-GCM</code> with a fresh 16-byte salt and 12-byte random IV</td></tr>
                      <tr><td>Encrypted payload (v2)</td><td>UTF-8 JSON: <code>{"v":2,"scheme":"ml-dsa-44","seedHex":"..."}</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Stored JSON envelope</h2>
                <pre data-lang="json">{
  "version": 2,
  "v": 2,
  "kind": "edgenet-self-custody",
  "scheme": "ml-dsa-44",
  "address": "DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN",
  "kdf": "PBKDF2-SHA256",
  "iterations": 600000,
  "cipher": "AES-256-GCM",
  "salt": "&lt;base64 16 bytes&gt;",
  "iv": "&lt;base64 12 bytes&gt;",
  "ciphertext": "&lt;base64 ciphertext + GCM tag&gt;",
  "createdAt": "2026-12-26T00:00:00.000Z"
}</pre>
              `,
            },
            {
              slug: 'wallet-standard',
              title: 'Phantom & Solflare Integration',
              summary: 'Why Lattice only uses solana:signTransaction with external wallets so transactions never misroute to Solana Mainnet.',
              keywords: 'wallet standard phantom solflare signTransaction signAndSendTransaction',
              body: `
                <h2>How external wallets talk to PQSOL</h2>
                <p>Solana browser extensions like Phantom and Solflare do not let websites switch their internal RPC network. If an app calls <code>signAndSendTransaction</code>, the wallet extension broadcasts the transaction straight to Solana Mainnet instead of PQSOL.</p>
                <p>To prevent misrouted transactions, Lattice Wallet only calls <code>solana:signTransaction</code>. The external wallet signs the PQSOL transaction locally and hands the signed bytes back to the app, which then sends them directly to <code>${C.rpc}</code>.</p>
                <ul>
                  <li>Keep the same account selected in Phantom or Solflare when bridging between Solana Mainnet and PQSOL.</li>
                  <li>External Ed25519 wallets work across TorusBridge, PQ Squads v4, LocusPad, BasisDEX, Latch, PQNS, and StakePQ, and can sign the source side of a <a href="/docs/pqsol/dual-key-migration">dual-key migration</a> into an ML-DSA-44 address.</li>
                </ul>
              `,
            },
            {
              slug: 'provider-sdk',
              title: 'window.pqsol, HD Spec & Simulator',
              summary: 'Injectable browser dApp provider SDK, multi-account HD derivation, pre-sign balance-diff simulator, and unified portfolio API.',
              keywords: 'window.pqsol provider-sdk.js simulate-preview portfolio hd-spec m/759/501 pqsol#initialized',
              body: `
                <h2>Injectable dApp provider (<code>window.pqsol</code>)</h2>
                <p>Embed the zero-dependency browser provider script to expose <code>window.pqsol</code> and emit the <code>pqsol#initialized</code> DOM event:</p>
                <pre data-lang="html">&lt;script src="https://pqsol.xyz/api/wallet/provider-sdk.js"&gt;&lt;/script&gt;</pre>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Member / Method</th><th>Description</th></tr></thead>
                    <tbody>
                      <tr><td><code>isPQSol</code>, <code>name</code>, <code>version</code></td><td><code>true</code>, <code>"PQ Phantom"</code>, <code>"1.0.0"</code></td></tr>
                      <tr><td><code>configure({ apiBase })</code></td><td>Set custom API origin for simulation calls</td></tr>
                      <tr><td><code>connect(opts)</code> / <code>disconnect()</code></td><td>Connect or disconnect account; emits <code>connect</code>, <code>disconnect</code>, <code>accountChanged</code></td></tr>
                      <tr><td><code>getAccounts()</code></td><td>Return connected account addresses</td></tr>
                      <tr><td><code>signTransaction(tx)</code></td><td>Sign a V0/V2 transaction locally without broadcasting</td></tr>
                      <tr><td><code>signAndSendTransaction(tx, opts)</code></td><td>Sign and broadcast via wallet bridge</td></tr>
                      <tr><td><code>signMessage(message)</code></td><td>Sign arbitrary bytes (used for <code>PQSOL_COMMENT_V1</code> etc.)</td></tr>
                      <tr><td><code>simulatePreview(params)</code></td><td>Calls <code>POST /api/wallet/simulate-preview</code> before prompting to sign</td></tr>
                      <tr><td><code>on(event, fn)</code> / <code>off(event, fn)</code></td><td>Subscribe/unsubscribe to provider lifecycle events</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Pre-sign balance-diff simulator</h2>
                <p><code>POST /api/wallet/simulate-preview</code> dry-runs a serialized transaction and returns <code>ok</code>, <code>err</code>, <code>wireBytes</code>, <code>shredsUsed</code>, <code>fitsV2Cap</code>, <code>mlDsaSigners</code>, <code>computeUnits</code>, <code>logs</code>, <code>balanceChanges</code>, <code>programsTouched</code>, and human-readable <code>warnings</code>.</p>

                <h2>Unified portfolio API</h2>
                <p><code>GET /api/wallet/portfolio/:address</code> aggregates native PQSOL, SPL tokens, <code>stPQSOL</code> liquid staking positions, pending unstake tickets, PQ Squads v4 multisigs, active/vesting streams, creator fee vaults, and resolved <code>.pq</code> handles in one call.</p>

                <h2>Interactive Lattice Wallet features</h2>
                <ul>
                  <li><strong>12-word recovery phrase &amp; multi-account HD switcher:</strong> Generate or restore wallets from a 12-word phrase and derive/switch deterministic ML-DSA-44 accounts along <code>m/759'/501'/{i}'</code>.</li>
                  <li><strong>In-wallet Swap:</strong> Quote and execute native PQSOL &harr; token swaps directly against <code>edge-amm</code> bonding-curve and PumpSwap pools.</li>
                  <li><strong>Address Book:</strong> Save named ML-DSA-44, Ed25519, and <code>.pq</code> recipients locally for fast transfers.</li>
                  <li><strong>Activity tab:</strong> Live balance changes, token transfers, swaps, and clickable PQScan deep links.</li>
                  <li><strong>Interactive <code>window.pqsol</code> approval modal:</strong> Review decoded instructions, wire bytes, and pre-sign balance diffs before signing any dApp transaction or message.</li>
                </ul>

                <h2>Multi-account HD derivation spec (<code>GET /api/wallet/hd-spec</code>)</h2>
                <p>Derive unlimited deterministic ML-DSA-44 accounts from a single 32-byte master seed:</p>
                <pre data-lang="javascript">// ML-DSA-44 account path: m/759'/501'/{accountIndex}'
childSeed = SHA-256(utf8("pqsol-hd-mldsa44-v1") || masterSeed32 || u32le(accountIndex))
keypair   = deriveMlDsa44Keypair(childSeed)

// Companion Ed25519 migration key: m/44'/501'/{accountIndex}'/0'
edSeed    = SHA-256(utf8("pqsol-hd-ed25519-v1") || masterSeed32 || u32le(accountIndex))</pre>
                <p>Key sizes: <code>masterSeedBytes=32</code>, <code>childSeedBytes=32</code>, <code>publicKeyBytes=1312</code>, <code>signatureBytes=2420</code>, <code>typedSignatureBytes=3734</code>, <code>maxAccountIndex=0x7fffffff</code>.</p>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 2. TORUSBRIDGE */
    {
      id: 'torus-bridge',
      label: 'TorusBridge',
      title: 'TorusBridge',
      kicker: '1:1 BRIDGE',
      desc: 'Move PQSOL 1:1 between Solana Mainnet and PQSOL L1.',
      appHref: '/bridge',
      groups: [
        {
          label: 'Bridge Guide & Specs',
          pages: [
            {
              slug: 'overview',
              title: 'How TorusBridge Works',
              summary: 'Lock-and-release 1:1 transfers between 6-decimal Solana Mainnet SPL PQSOL and 9-decimal PQSOL L1.',
              keywords: 'torusbridge span 1:1 bridge decimals lamports spl vault peg',
              body: `
                <h2>One fixed supply across two chains</h2>
                <p><a href="/bridge">TorusBridge</a> connects Solana Mainnet and PQSOL at a fixed 1:1 rate. At genesis, all 1,000,000,000 native PQSOL were placed inside the L1 bridge vault. Tokens only enter circulation on PQSOL when an equal amount of SPL PQSOL is locked on Solana Mainnet.</p>
                <ol>
                  <li><strong>Deposit (Mainnet to PQSOL):</strong> You lock SPL PQSOL in the Mainnet vault ATA along with a Memo instruction containing <code>edge:1:&lt;your-pqsol-address&gt;</code>. After Mainnet finality, the 2-of-2 ML-DSA-44 bridge signers call <code>ReleaseToEdgenet</code> on PQSOL to pay out the matching native PQSOL.</li>
                  <li><strong>Return (PQSOL to Mainnet):</strong> You call <code>ReturnToMainnet</code> on PQSOL, sending native PQSOL back into the L1 vault and specifying your Solana Mainnet recipient address. After L1 finality, the 2-of-2 signers submit two XMSS-SHA256 signatures to the Mainnet vault program to unlock your SPL tokens.</li>
                </ol>

                <h2>Exact decimal conversion</h2>
                <p>Solana Mainnet SPL PQSOL uses <strong>6 decimals</strong>, while native PQSOL uses <strong>9 decimals</strong> (just like SOL). All bridge math uses exact integers with zero floating-point rounding:</p>
                <pre data-lang="javascript">// 1 raw SPL unit (0.000001 PQSOL) equals 1,000 native lamports
const lamports = splRaw * 1000n;
const splRaw   = lamports / 1000n; // Return amounts must be divisible by 1,000

// Minimum transfer amount (both directions):
// 1 PQSOL (1,000,000 SPL raw = 1,000,000,000 lamports)</pre>
              `,
            },
            {
              slug: 'edge-bridge',
              title: 'L1 Program (edge-bridge)',
              summary: 'PDAs, account byte layouts, and instruction reference for the PQSOL L1 bridge program.',
              keywords: 'edge-bridge BridgeConfig ProcessedDeposit ReleaseToEdgenet ReturnToMainnet PDAs',
              body: `
                <h2>Program &amp; PDAs</h2>
                <p>Program ID: <code>${C.bridgeProg}</code></p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account</th><th>PDA Seeds</th><th>Size &amp; Owner</th><th>Purpose</th></tr></thead>
                    <tbody>
                      <tr><td><code>BridgeConfig</code></td><td><code>[b"edge-bridge-config"]</code></td><td>147 B · <code>edge-bridge</code></td><td>Stores authority, cosigner, mint, transfer caps, totals, and pause flag.</td></tr>
                      <tr><td><code>BridgeVault</code></td><td><code>[b"edge-bridge-vault"]</code></td><td>0 B · System Program</td><td>Holds locked native PQSOL reserve; signed out via <code>invoke_signed</code>.</td></tr>
                      <tr><td><code>ProcessedDeposit</code></td><td><code>[b"deposit", sha256(mainnet_sig)]</code></td><td>56 B · <code>edge-bridge</code></td><td>Created on every release so a Mainnet deposit can never be replayed.</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Account layouts (little-endian)</h2>
                <h3><code>BridgeConfig</code> (147 bytes, discriminator <code>EDGBRG01</code>)</h3>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Offset</th><th>Field</th><th>Type</th></tr></thead>
                    <tbody>
                      <tr><td><code>0..8</code></td><td><code>discriminator</code></td><td><code>b"EDGBRG01"</code></td></tr>
                      <tr><td><code>8..40</code></td><td><code>authority</code></td><td>Pubkey (L1 ML-DSA-44 operator)</td></tr>
                      <tr><td><code>40..72</code></td><td><code>cosigner</code></td><td>Pubkey (L1 ML-DSA-44 co-signer)</td></tr>
                      <tr><td><code>72..104</code></td><td><code>mainnet_mint</code></td><td>Pubkey</td></tr>
                      <tr><td><code>104..120</code></td><td><code>max_release_lamports</code>, <code>max_return_lamports</code></td><td><code>u64</code>, <code>u64</code></td></tr>
                      <tr><td><code>120..144</code></td><td><code>total_released</code>, <code>total_returned</code>, <code>release_count</code></td><td><code>u64</code>, <code>u64</code>, <code>u64</code></td></tr>
                      <tr><td><code>144..147</code></td><td><code>paused</code>, <code>config_bump</code>, <code>vault_bump</code></td><td><code>u8</code>, <code>u8</code>, <code>u8</code></td></tr>
                    </tbody>
                  </table>
                </div>
                <p><code>ProcessedDeposit</code> (56 bytes): <code>[0..8] b"EDGDEP01"</code>, <code>[8..40] deposit_id</code>, <code>[40..48] amount_lamports (u64)</code>, <code>[48..56] processed_slot (u64)</code>.</p>

                <h2>Instructions</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Name</th><th>Data Layout</th><th>Accounts &amp; Emitted Log</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>InitBridge</code></td><td><code>[0, mainnet_mint(32), max_release(u64), max_return(u64)]</code></td><td>Authority (signer, writable), cosigner (signer), config PDA (writable), vault PDA, System Program.</td></tr>
                      <tr><td><code>1</code></td><td><code>ReleaseToEdgenet</code></td><td><code>[1, deposit_id(32), amount_lamports(u64)]</code></td><td>Authority, cosigner, config PDA, vault PDA, processed deposit PDA, recipient, System Program.<br />Log: <code>EDGE_RELEASE:&lt;recipient&gt;:&lt;lamports&gt;:&lt;spl_raw&gt;</code></td></tr>
                      <tr><td><code>2</code></td><td><code>ReturnToMainnet</code></td><td><code>[2, amount_lamports(u64), mainnet_recipient(32)]</code></td><td>User (signer, writable), config PDA (writable), vault PDA (writable), System Program.<br />Log: <code>EDGE_RETURN:&lt;user&gt;:&lt;mainnet_recipient&gt;:&lt;lamports&gt;:&lt;spl_raw&gt;</code></td></tr>
                      <tr><td><code>3</code></td><td><code>UpdateConfig</code></td><td><code>[3, paused(u8), max_release(u64), max_return(u64), mainnet_mint(32)]</code></td><td>Authority (signer), cosigner (signer), config PDA (writable).</td></tr>
                      <tr><td><code>4</code></td><td><code>RotateAuthority</code></td><td><code>[4, new_authority(32), new_cosigner(32)]</code></td><td>Authority (signer), cosigner (signer), config PDA (writable).</td></tr>
                      <tr><td><code>5</code></td><td><code>RegisterBridgedToken</code></td><td><code>[5, mainnet_mint(32), edgenet_mint(32), decimals(u8), max_amount_raw(u64), paused(u8)]</code></td><td>Registers multi-asset SPL bridge config (<code>EDGBTC01</code>, 128 B, seeds <code>["bridged-token", mainnet_mint]</code>) &amp; vault (<code>["bridged-token-vault", mainnet_mint]</code>).</td></tr>
                      <tr><td><code>6</code></td><td><code>ReleaseSplToEdgenet</code></td><td><code>[6, deposit_id(32), amount_raw(u64)]</code></td><td>2-of-2 release of registered SPL token from bridged vault PDA to recipient ATA.</td></tr>
                      <tr><td><code>7</code></td><td><code>ReturnSplToMainnet</code></td><td><code>[7, amount_raw(u64), mainnet_recipient(32)]</code></td><td>Locks bridged SPL tokens back into the vault PDA for Mainnet release.</td></tr>
                      <tr><td><code>8</code></td><td><code>ConfigureGuardians</code></td><td><code>[8, threshold(u8), count(u8), guardian_keys(32*count)]</code></td><td>Configures N-of-M ML-DSA-44 Guardian Set (<code>EDGGRD01</code>, 248 B, seeds <code>["guardian-set"]</code>, up to <strong>7 guardians</strong>, threshold &ge; 2).</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Multi-asset &amp; guardian REST endpoints</h2>
                <ul>
                  <li><code>GET /api/bridge/assets</code> — registered bridged SPL tokens (<code>EDGBTC01</code>) and caps</li>
                  <li><code>GET /api/bridge/guardians</code> — active N-of-M ML-DSA-44 Guardian Set (<code>EDGGRD01</code>)</li>
                  <li><code>POST /api/bridge/build/return-spl</code> — build unsigned Tag 7 <code>ReturnSplToMainnet</code> instruction</li>
                </ul>
              `,
            },
            {
              slug: 'mainnet-xmss',
              title: 'Mainnet XMSS Vault',
              summary: 'How TorusBridge secures SPL PQSOL on Solana Mainnet with post-quantum XMSS-SHA256 signatures verified on-chain.',
              keywords: 'edge-mainnet-vault xmss sha256 wots merkle root UnlockProposal VaultConfig ProcessedReturn 6400',
              body: `
                <h2>Why a normal Solana multisig was not enough</h2>
                <p>Solana Mainnet only verifies Ed25519 signatures at the base protocol layer. If TorusBridge held locked SPL PQSOL in a standard Ed25519 multisig on Mainnet, the bridge's Mainnet custody would still depend on elliptic-curve cryptography.</p>
                <p>Instead, TorusBridge locks SPL PQSOL inside a Token Account whose owner is a PDA of <strong><code>edge-mainnet-vault</code></strong> (<code>${C.mainnetVaultProg}</code>). To move tokens out, the program verifies <strong>two independent 256-bit XMSS-SHA256 signatures</strong> right inside the Solana contract using the <code>sol_sha256</code> syscall. The Ed25519 wallet submitting the transaction only pays Solana gas; it has zero custody authority over the vault.</p>

                <h2>Why unlocks use a staging proposal account</h2>
                <p>Each XMSS-SHA256 signature (WOTS+ with <code>w=16, L=67</code> and a Height-10 Merkle tree of 1,024 leaves) is <strong>2,468 bytes</strong>. Two signatures total 4,936 bytes, which is larger than Solana Mainnet's 1,232-byte transaction limit.</p>
                <p>To handle this cleanly on Mainnet, every unlock follows a 4-step flow:</p>
                <ol>
                  <li><code>OpenProposal</code> allocates a 5,147-byte <code>UnlockProposal</code> staging account for a specific return transaction and recipient.</li>
                  <li><code>WriteSig</code> uploads both 2,468-byte XMSS signatures in chunks across small Mainnet transactions.</li>
                  <li><code>ExecuteUnlock</code> verifies both signatures against the stored Merkle roots, marks both one-time leaf indices as spent in on-chain bitmaps, creates a permanent <code>ProcessedReturn</code> PDA, and transfers SPL PQSOL to the recipient.</li>
                  <li><code>CloseProposal</code> closes the staging account and reclaims its rent.</li>
                </ol>
                <p>Each 1,024-leaf tree reserves leaves <code>0..1015</code> for unlocks and leaves <code>1016..1023</code> strictly for <code>ExecuteRotateRoots</code> so normal withdrawals can never exhaust rotation capacity. Both signers rotate to fresh distinct roots and seeds for unlimited lifetime.</p>

                <h2>Accounts &amp; PDAs</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account</th><th>PDA Seeds</th><th>Size</th><th>Purpose</th></tr></thead>
                    <tbody>
                      <tr><td><code>VaultConfig</code></td><td><code>[b"pq-vault-config"]</code></td><td>491 B (<code>PQMVLT01</code>)</td><td>Stores both XMSS roots &amp; seeds, two 1,024-bit used-leaf bitmaps, epoch, and unlock cap.</td></tr>
                      <tr><td><code>VaultAuthority</code></td><td><code>[b"pq-vault-authority"]</code></td><td>PDA signer</td><td>Exclusive owner of the Mainnet SPL vault token account.</td></tr>
                      <tr><td><code>UnlockProposal</code></td><td><code>[b"pq-proposal", payer, proposal_id]</code></td><td>5,147 B (<code>PQMPRP01</code>)</td><td>Temporary staging buffer holding both uploaded 2,468-byte XMSS signatures.</td></tr>
                      <tr><td><code>ProcessedReturn</code></td><td><code>[b"pq-processed", return_tx_id]</code></td><td>80 B (<code>PQMDON01</code>)</td><td>Prevents any PQSOL return transaction from ever unlocking twice.</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Instructions (Tags 0–5)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>InitVault</code></td><td><code>[0, root_a(32), seed_a(32), root_b(32), seed_b(32), max_unlock_raw(u64), mint_decimals(u8)]</code> (upgrade-authority only; verifies mint decimals &amp; no freeze authority)</td></tr>
                      <tr><td><code>1</code></td><td><code>OpenProposal</code></td><td><code>[1, proposal_id(32), kind(1=Unlock, 2=Rotate), payload_len(u8), payload]</code> (72 B unlock: owner + ATA + amount; 128 B rotate)</td></tr>
                      <tr><td><code>2</code></td><td><code>WriteSig</code></td><td><code>[2, signer_slot(0=A, 1=B), offset(u16 LE), chunk_bytes]</code></td></tr>
                      <tr><td><code>3</code></td><td><code>ExecuteUnlock</code></td><td><code>[3]</code> (verifies both XMSS sigs over <code>PQSOL_MAINNET_UNLOCK_V1</code> binding mint + recipient ATA; rejects delegated ATAs &amp; leaves &ge; 1016)</td></tr>
                      <tr><td><code>4</code></td><td><code>ExecuteRotateRoots</code></td><td><code>[4]</code> (verifies both XMSS sigs over <code>PQSOL_MAINNET_ROTATE_V1</code>; forbids reusing previous roots/seeds)</td></tr>
                      <tr><td><code>5</code></td><td><code>CloseProposal</code></td><td><code>[5]</code> (reclaims rent from staging proposal)</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Custom error codes</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Code</th><th>Error</th><th>Code</th><th>Error</th></tr></thead>
                    <tbody>
                      <tr><td><code>6400</code></td><td><code>Unauthorized</code></td><td><code>6409</code></td><td><code>InvalidTokenProgram</code></td></tr>
                      <tr><td><code>6401</code></td><td><code>BadPda</code></td><td><code>6410</code></td><td><code>AmountOutOfRange</code></td></tr>
                      <tr><td><code>6402</code></td><td><code>BadConfig</code></td><td><code>6411</code></td><td><code>IncompleteSignature</code></td></tr>
                      <tr><td><code>6403</code></td><td><code>BadProposal</code></td><td><code>6412</code></td><td><code>BadWriteOffset</code></td></tr>
                      <tr><td><code>6404</code></td><td><code>AlreadyInitialized</code></td><td><code>6413</code></td><td><code>InvalidSignatureA</code></td></tr>
                      <tr><td><code>6405</code></td><td><code>AlreadyProcessed</code></td><td><code>6414</code></td><td><code>InvalidSignatureB</code></td></tr>
                      <tr><td><code>6406</code></td><td><code>InvalidArgument</code></td><td><code>6415</code></td><td><code>LeafAlreadyUsedA</code></td></tr>
                      <tr><td><code>6407</code></td><td><code>InvalidInstruction</code></td><td><code>6416</code></td><td><code>LeafAlreadyUsedB</code></td></tr>
                      <tr><td><code>6408</code></td><td><code>BadTokenAccount</code></td><td><code>6417</code></td><td><code>MathOverflow</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'relay-api',
              title: 'Bridge REST API',
              summary: 'Automate Mainnet-to-PQSOL deposits and PQSOL-to-Mainnet returns over HTTP.',
              keywords: 'bridge api prepare-deposit redeem return history memo',
              body: `
                <h2>Deposit flow (Solana Mainnet to PQSOL)</h2>
                <pre data-lang="javascript">// 1. Ask the backend to build an unsigned Mainnet SPL deposit + memo transaction
// Canonical fields: edgenetRecipient, amountEdge (aliases pqsolRecipient &amp; amountPqsol are also accepted)
const prep = await fetch('https://pqsol.xyz/api/bridge/prepare-deposit', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    mainnetSender: '&lt;YOUR_MAINNET_WALLET&gt;',
    edgenetRecipient: '&lt;YOUR_PQSOL_ADDRESS&gt;',
    amountEdge: '100',
  }),
}).then((r) => r.json());

// 2. Sign prep.transactionBase64 on Solana Mainnet and wait for finality -> lockTxSig

// 3. Submit lockTxSig so both signers verify finality and release native PQSOL
const result = await fetch('https://pqsol.xyz/api/bridge/redeem', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ lockTxSig, edgenetRecipient }),
}).then((r) => r.json());</pre>

                <h2>Return flow (PQSOL to Solana Mainnet)</h2>
                <pre data-lang="javascript">import { buildReturnToMainnetInstruction } from '@pqsol/sdk';

// 1. Build and send ReturnToMainnet on PQSOL L1 (min 1 PQSOL, divisible by 1,000 lamports)
const ix = buildReturnToMainnetInstruction({
  user: keypair.addressBase58,
  amountLamports: 100_000_000_000n,
  mainnetRecipient: '&lt;YOUR_MAINNET_WALLET&gt;',
});
// Wait for L1 finality -> returnTxSig

// 2. Trigger the 2-of-2 Mainnet XMSS vault unlock
const unlock = await fetch('https://pqsol.xyz/api/bridge/return', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ returnTxSig }),
}).then((r) => r.json());</pre>
              `,
            },
            {
              slug: 'security',
              title: 'Security Model',
              summary: '2-of-2 post-quantum custody on both chains, independent co-signer verification, and replay protection.',
              keywords: 'bridge security quorum cosigner authority replay protection',
              body: `
                <h2>Defense in depth on both sides</h2>
                <ul>
                  <li><strong>PQSOL L1 custody:</strong> Releases require both the L1 authority (<code>${C.l1Auth}</code>) and the independent co-signer (<code>${C.l1Cosigner}</code>) to sign an ML-DSA-44 V2 transaction.</li>
                  <li><strong>Solana Mainnet custody:</strong> Unlocks require two independent XMSS-SHA256 signatures verified on-chain by <code>edge-mainnet-vault</code>. Spent leaf indices are permanently marked in on-chain bitmaps.</li>
                  <li><strong>Independent verification:</strong> The co-signer runs as a separate process with its own database and RPC checks. It verifies finality, token mint, vault address, amount, and memo before signing anything.</li>
                  <li><strong>On-chain replay protection:</strong> Every deposit creates a permanent <code>ProcessedDeposit</code> PDA on PQSOL; every return creates a permanent <code>ProcessedReturn</code> PDA on Mainnet.</li>
                </ul>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 2.5 PQ SQUADS V4 */
    {
      id: 'pq-squads',
      label: 'PQ Squads v4',
      title: 'PQ Squads v4',
      kicker: 'MULTISIG & TREASURY',
      desc: 'Post-quantum M-of-N multisig, vaults, buffers, batches & spending limits.',
      appHref: '/squads',
      groups: [
        {
          label: 'Multisig Guide & Specs',
          pages: [
            {
              slug: 'overview',
              title: 'Overview & Why Classical Breaks',
              summary: 'Why upstream Squads v4 overflows Transaction V2 at 12.1–15.8 KB and how pq-squads fits every instruction in one ML-DSA-44 signer.',
              keywords: 'pq-squads squads v4 multisig treasury 12133 15861 4032 3987 pda sbpfv3',
              body: `
                <h2>Program identity</h2>
                <p><code>pq-squads</code> is deployed at Slot 0 as an Agave 5 <strong>SBPFv3 (<code>e_flags=3</code>)</strong> binary (<code>203,912 B</code>) under ML-DSA-44 upgrade authority <code>${C.upgradeAuthority}</code>:</p>
                <p>Program ID: <code>${C.squadsProg}</code></p>

                <h2>Why classical Squads v4 breaks on PQSOL</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Property</th><th>Upstream Squads v4 (<code>SQDS4e…</code>)</th><th>PQ Squads v4 (<code>pq-squads</code>)</th></tr></thead>
                    <tbody>
                      <tr><td>Runtime format</td><td>Immutable SBPFv0</td><td>Native SBPFv3 (<code>e_flags=3</code>)</td></tr>
                      <tr><td><code>MultisigCreate</code> signers</td><td>2 signers (creator + random <code>create_key</code>)</td><td><strong>1 signer</strong> (PDA derived from <code>creator + salt:u64</code>)</td></tr>
                      <tr><td>Wire size (ML-DSA-44)</td><td><code>12,133 – 15,861 B</code> (exceeds 4,928 B cap)</td><td><strong>~3,987 – 4,032 B</strong> (<code>MultisigCreate</code> measured at <code>4,032 B</code>)</td></tr>
                      <tr><td>Off-curve PDA signers</td><td>Rejects off-curve ML-DSA-44 keys</td><td>Zero <code>is_on_curve()</code> checks; curve-independent</td></tr>
                      <tr><td>Large multi-ix payloads</td><td>Hits single-tx limit</td><td><strong>Transaction Buffers</strong> stage up to <code>4,096 B</code> across 1-signer txs</td></tr>
                      <tr><td>Batch execution</td><td>Classical Ed25519 batches</td><td><strong>Batches</strong> execute ordered multi-tx sequences under 1 M-of-N approval</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Key governance constants</h2>
                <ul>
                  <li><strong>Max members:</strong> <code>16</code> (<code>MEMBER_SIZE = 33 B</code>: 32 B key + 1 B permission bitmask)</li>
                  <li><strong>Permission bitmask:</strong> <code>PERM_INITIATE = 1</code>, <code>PERM_VOTE = 2</code>, <code>PERM_EXECUTE = 4</code>, <code>PERM_ALL = 7</code></li>
                  <li><strong>Max time lock:</strong> <code>7,776,000 s</code> (90 days, exact Squads v4 parity)</li>
                  <li><strong>Proposal statuses:</strong> <code>0=Draft</code>, <code>1=Active</code>, <code>2=Rejected</code>, <code>3=Approved</code>, <code>4=Executing</code>, <code>5=Executed</code>, <code>6=Cancelled</code></li>
                  <li><strong>Spending limit periods:</strong> <code>0=OneTime</code>, <code>1=Day</code>, <code>2=Week</code>, <code>3=Month</code></li>
                </ul>
              `,
            },
            {
              slug: 'program-spec',
              title: 'PDAs & Account Layouts',
              summary: 'All 8 pq-squads account types, seeds, discriminators, byte sizes, and error codes (6400–6447).',
              keywords: 'Multisig VaultTransaction Proposal ConfigTransaction SpendingLimit TransactionBuffer Batch BatchTransaction PQSQMS01',
              body: `
                <h2>All 8 account layouts &amp; PDA seeds</h2>
                <p>All PDAs share prefix <code>b"pq-squads"</code> and all integers are little-endian:</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account</th><th>Disc</th><th>Size</th><th>PDA Seeds</th><th>Key Fields</th></tr></thead>
                    <tbody>
                      <tr><td><code>Multisig</code></td><td><code>PQSQMS01</code></td><td>664 B</td><td><code>["pq-squads","multisig",creator,salt_le8]</code></td><td>creator, salt, config_authority, threshold(u16), time_lock(u32), tx_index, stale_tx_index, rent_collector, bump, members[16]</td></tr>
                      <tr><td><code>Vault</code></td><td>—</td><td>0 B</td><td><code>["pq-squads","vault",multisig,vault_idx_u8]</code></td><td>System-owned treasury PDA signed out via <code>invoke_signed</code></td></tr>
                      <tr><td><code>Proposal</code></td><td><code>PQSQPR01</code></td><td>1,597 B</td><td><code>["pq-squads","proposal",multisig,tx_index_le8]</code></td><td>multisig, tx_index, status(u8), status_timestamp(i64), bump, approved/rejected/cancelled pubkey arrays (16 each)</td></tr>
                      <tr><td><code>VaultTransaction</code></td><td><code>PQSQVT01</code></td><td>84 B hdr + ixs</td><td><code>["pq-squads","transaction",multisig,tx_index_le8]</code></td><td>multisig, creator, index, vault_index, vault_bump, bump, num_ixs (max 8 ixs, 16 accts/ix, 1,024 B data)</td></tr>
                      <tr><td><code>ConfigTransaction</code></td><td><code>PQSQCT01</code></td><td>82 B hdr + actions</td><td><code>["pq-squads","transaction",multisig,tx_index_le8]</code></td><td>multisig, creator, index, bump, num_actions (max 8 config actions)</td></tr>
                      <tr><td><code>SpendingLimit</code></td><td><code>PQSQSL01</code></td><td>517 B</td><td><code>["pq-squads","spending_limit",multisig,seed32]</code></td><td>multisig, seed, vault_index, mint, amount, period(u8), remaining_amount, last_reset, members[8], destinations[4]</td></tr>
                      <tr><td><code>TransactionBuffer</code></td><td><code>PQSQBF01</code></td><td>111 B hdr + data</td><td><code>["pq-squads","tx_buffer",multisig,creator,buf_idx]</code></td><td>multisig, creator, buffer_index, vault_index, final_buffer_hash(32), final_buffer_size(u16, max 4,096 B), written_len, bump</td></tr>
                      <tr><td><code>Batch</code></td><td><code>PQSQBT01</code></td><td>104 B</td><td><code>["pq-squads","batch",multisig,tx_index_le8]</code></td><td>multisig, creator, index, vault_index, vault_bump, size(u32), executed_transaction_index(u32), bump</td></tr>
                      <tr><td><code>BatchTransaction</code></td><td><code>PQSQBX01</code></td><td>53 B hdr + ixs</td><td><code>["pq-squads","batch_tx",multisig,batch_idx_le8,tx_idx_le4]</code></td><td>multisig, batch_index, transaction_index, bump, serialized instructions</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Config action tags (used in <code>ConfigTransaction</code>)</h2>
                <ul>
                  <li><code>0</code> AddMember · <code>1</code> RemoveMember · <code>2</code> ChangeThreshold · <code>3</code> SetTimeLock · <code>4</code> SetRentCollector · <code>5</code> AddSpendingLimit · <code>6</code> RemoveSpendingLimit</li>
                </ul>

                <h2>Custom error codes (<code>6400–6447</code>)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Range</th><th>Errors</th></tr></thead>
                    <tbody>
                      <tr><td><code>6400–6409</code></td><td><code>InvalidInstruction</code>, <code>InvalidPda</code>, <code>InvalidAccountOwner</code>, <code>AlreadyInitialized</code>, <code>NotAMember</code>, <code>Unauthorized</code>, <code>DuplicateMember</code>, <code>EmptyMembers</code>, <code>TooManyMembers</code>, <code>UnknownPermission</code></td></tr>
                      <tr><td><code>6410–6419</code></td><td><code>NoProposers</code>, <code>NoVoters</code>, <code>NoExecutors</code>, <code>InvalidThreshold</code>, <code>TimeLockExceedsMax</code>, <code>InvalidTransactionIndex</code>, <code>InvalidProposalStatus</code>, <code>AlreadyApproved</code>, <code>AlreadyRejected</code>, <code>AlreadyCancelled</code></td></tr>
                      <tr><td><code>6420–6429</code></td><td><code>StaleProposal</code>, <code>TimeLockNotReleased</code>, <code>RemoveLastMember</code>, <code>InvalidVaultIndex</code>, <code>InvalidTransactionMessage</code>, <code>ProtectedAccount</code>, <code>MissingAccount</code>, <code>SpendingLimitInvalidAmount</code>, <code>SpendingLimitInvalidPeriod</code>, <code>SpendingLimitExceeded</code></td></tr>
                      <tr><td><code>6430–6439</code></td><td><code>InvalidMint</code>, <code>InvalidDestination</code>, <code>DecimalsMismatch</code>, <code>BadSystemProgram</code>, <code>BadTokenProgram</code>, <code>InvalidTokenAccount</code>, <code>ArithmeticOverflow</code>, <code>InvalidMemberKey</code>, <code>TooManyDestinations</code>, <code>InvalidAccountData</code></td></tr>
                      <tr><td><code>6440–6447</code></td><td><code>PrivilegeEscalation</code>, <code>InvalidBufferSize</code>, <code>BufferOverflow</code>, <code>BufferNotComplete</code>, <code>BufferHashMismatch</code>, <code>BatchEmpty</code>, <code>BatchExecutionComplete</code>, <code>ProposalNotClosable</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'instructions',
              title: 'Instructions (Tags 0–22)',
              summary: 'Complete binary instruction reference for all 23 pq-squads instructions.',
              keywords: 'MultisigCreate ProposalCreate ProposalApprove VaultTransactionCreate ConfigTransactionCreate SpendingLimitAdd TransactionBufferCreate BatchCreate ProposalClose VaultTransactionAccountsClose BatchAccountsClose',
              body: `
                <p>Every instruction below fits inside a single 1-signer SIMD-0759 ML-DSA-44 Transaction V2 (&le; 4,928 bytes):</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>MultisigCreate</code></td><td><code>[0, salt:u64, config_auth:32, threshold:u16, time_lock:u32, rent_collector:32, n:u8, (key:32, perms:u8)*n]</code></td></tr>
                      <tr><td><code>1</code></td><td><code>ProposalCreate</code></td><td><code>[1, tx_index:u64, draft:u8]</code></td></tr>
                      <tr><td><code>2</code></td><td><code>ProposalActivate</code></td><td><code>[2]</code></td></tr>
                      <tr><td><code>3</code></td><td><code>ProposalApprove</code></td><td><code>[3]</code></td></tr>
                      <tr><td><code>4</code></td><td><code>ProposalReject</code></td><td><code>[4]</code></td></tr>
                      <tr><td><code>5</code></td><td><code>ProposalCancel</code></td><td><code>[5]</code></td></tr>
                      <tr><td><code>6</code></td><td><code>VaultTransactionCreate</code></td><td><code>[6, vault_index:u8, num_ixs:u8, ixs...]</code></td></tr>
                      <tr><td><code>7</code></td><td><code>VaultTransactionExecute</code></td><td><code>[7]</code></td></tr>
                      <tr><td><code>8</code></td><td><code>ConfigTransactionCreate</code></td><td><code>[8, num_actions:u8, actions...]</code></td></tr>
                      <tr><td><code>9</code></td><td><code>ConfigTransactionExecute</code></td><td><code>[9]</code></td></tr>
                      <tr><td><code>10</code></td><td><code>SpendingLimitAdd</code></td><td><code>[10, seed:32, vault_index:u8, mint:32, amount:u64, period:u8, m_len:u8, m*32, d_len:u8, d*32]</code></td></tr>
                      <tr><td><code>11</code></td><td><code>SpendingLimitRemove</code></td><td><code>[11]</code></td></tr>
                      <tr><td><code>12</code></td><td><code>SpendingLimitUse</code></td><td><code>[12, amount:u64, decimals:u8]</code></td></tr>
                      <tr><td><code>13</code></td><td><code>TransactionBufferCreate</code></td><td><code>[13, buffer_index:u8, vault_index:u8, final_buffer_hash:32, final_buffer_size:u16 LE, initial_chunk...]</code></td></tr>
                      <tr><td><code>14</code></td><td><code>TransactionBufferExtend</code></td><td><code>[14, buffer_index:u8, chunk...]</code></td></tr>
                      <tr><td><code>15</code></td><td><code>TransactionBufferClose</code></td><td><code>[15, buffer_index:u8]</code></td></tr>
                      <tr><td><code>16</code></td><td><code>VaultTxCreateFromBuffer</code></td><td><code>[16, buffer_index:u8]</code></td></tr>
                      <tr><td><code>17</code></td><td><code>BatchCreate</code></td><td><code>[17, vault_index:u8]</code></td></tr>
                      <tr><td><code>18</code></td><td><code>BatchAddTransaction</code></td><td><code>[18, batch_index:u64 LE, serialized_ixs...]</code></td></tr>
                      <tr><td><code>19</code></td><td><code>BatchExecuteTransaction</code></td><td><code>[19, batch_index:u64 LE]</code></td></tr>
                      <tr><td><code>20</code></td><td><code>ProposalClose</code></td><td><code>[20, tx_index:u64 LE]</code></td></tr>
                      <tr><td><code>21</code></td><td><code>VaultTransactionAccountsClose</code></td><td><code>[21, tx_index:u64 LE]</code> — close executed/rejected/cancelled vault tx &amp; proposal accounts and reclaim rent</td></tr>
                      <tr><td><code>22</code></td><td><code>BatchAccountsClose</code></td><td><code>[22, batch_index:u64 LE, batch_tx_idx:u32 LE]</code> — close batch &amp; batch-tx accounts and reclaim rent</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'api-sdk',
              title: 'REST API & SDK Examples',
              summary: 'Query multisigs, proposals, batches, and spending limits and build unsigned 1-signer instructions via /api/squads/*.',
              keywords: 'squads api build create approve execute buffer-create batch-create spending-limit-use',
              body: `
                <h2>Read endpoints</h2>
                <pre data-lang="shell">curl -s https://pqsol.xyz/api/squads/spec
curl -s https://pqsol.xyz/api/squads/member/&lt;MEMBER_PUBKEY&gt;
curl -s https://pqsol.xyz/api/squads/multisig/&lt;MULTISIG_PDA&gt;
curl -s https://pqsol.xyz/api/squads/multisig/&lt;MULTISIG_PDA&gt;/proposals
curl -s https://pqsol.xyz/api/squads/multisig/&lt;MULTISIG_PDA&gt;/batches
curl -s https://pqsol.xyz/api/squads/multisig/&lt;MULTISIG_PDA&gt;/spending-limits</pre>

                <h2>Build unsigned instructions (<code>POST /api/squads/build/:action</code>)</h2>
                <p>Supported <code>:action</code> values (all 23 instructions): <code>create</code>, <code>proposal-create</code>, <code>proposal-activate</code>, <code>vault-tx-create</code>, <code>approve</code>, <code>reject</code>, <code>cancel</code>, <code>execute</code>, <code>config-tx-create</code>, <code>config-tx-execute</code>, <code>spending-limit-add</code>, <code>spending-limit-remove</code>, <code>spending-limit-use</code>, <code>buffer-create</code>, <code>buffer-extend</code>, <code>buffer-close</code>, <code>vault-tx-from-buffer</code>, <code>batch-create</code>, <code>batch-add-tx</code>, <code>batch-execute-tx</code>, <code>proposal-close</code>, <code>vault-tx-close</code>, <code>batch-close</code>.</p>
                <pre data-lang="javascript">// Build a 1-signer ML-DSA-44 MultisigCreate instruction (no create_key signer needed)
const res = await fetch('https://pqsol.xyz/api/squads/build/create', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    creator: keypair.addressBase58,
    salt: '1',
    threshold: 2,
    timeLock: 0,
    members: [
      { key: memberA, permissions: 7 }, // PERM_ALL
      { key: memberB, permissions: 7 },
    ],
  }),
}).then((r) => r.json());
// Sign res.instruction with ML-DSA-44 V2 (~4,032 B total wire size)</pre>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 3. LOCUSPAD */
    {
      id: 'locuspad',
      label: 'LocusPad',
      title: 'LocusPad',
      kicker: 'TOKEN LAUNCHPAD',
      desc: 'Permissionless fair-launch token creation on PQSOL.',
      appHref: '/launchpad',
      groups: [
        {
          label: 'Launchpad Guide',
          pages: [
            {
              slug: 'overview',
              title: 'How LocusPad Works',
              summary: 'Launch a fixed-supply token in one transaction with revoked mint authority and automatic graduation at 500,000 PQSOL.',
              keywords: 'locuspad flint launchpad token launch 1000 pqsol burn mint authority revoked',
              body: `
                <h2>Fair-launch rules enforced in code</h2>
                <p><a href="/launchpad">LocusPad</a> runs on the <code>edge-amm</code> program (<code>${C.ammProg}</code>). When a creator launches a token, one single transaction sets up the mint, pool, and optional first buy with the same rules for everyone:</p>
                <ul>
                  <li><strong>Fixed 1,000,000,000 supply (6 decimals):</strong> The entire supply is minted directly into the pool's token vault.</li>
                  <li><strong>Mint authority revoked at creation:</strong> Inside the same instruction, the program revokes mint authority to <code>None</code>. Neither the creator nor the protocol can ever mint more tokens.</li>
                  <li><strong>1,000 PQSOL launch fee:</strong> Split 80% (800 PQSOL) to the permanent <code>BurnSink</code> and 20% (200 PQSOL) to the protocol treasury.</li>
                  <li><strong>Instant trading from block 1:</strong> As soon as the launch transaction confirms, anyone can buy and sell on <a href="/markets">BasisDEX</a>.</li>
                </ul>
              `,
            },
            {
              slug: 'create-market',
              title: 'CreateMarket Instruction',
              summary: 'Exact instruction layout and account list for launching a token via edge-amm Tag 1.',
              keywords: 'CreateMarket tag 1 accounts instruction layout edge-amm',
              body: `
                <h2>Instruction data (Tag <code>1</code>)</h2>
                <pre data-lang="layout">[1u8,
  name_len(u8, max 32),   name_bytes[name_len],
  symbol_len(u8, max 10), symbol_bytes[symbol_len],
  uri_len(u8, max 128),   uri_bytes[uri_len],
  initial_buy_lamports(u64 LE),
  min_tokens_out(u64 LE)]</pre>

                <h2>Required accounts (12)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Index</th><th>Account</th><th>Flags</th><th>Role</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>creator</code></td><td>Signer, Writable</td><td>Pays rent, 1,000 PQSOL launch fee, and optional initial buy.</td></tr>
                      <tr><td><code>1</code></td><td><code>config_pda</code></td><td>Writable</td><td>Global <code>MarketConfig</code> PDA (<code>[b"amm-config"]</code>).</td></tr>
                      <tr><td><code>2</code></td><td><code>burn_sink_pda</code></td><td>Writable</td><td>Receives 80% of the launch fee (no withdraw instruction).</td></tr>
                      <tr><td><code>3</code></td><td><code>treasury_pda</code></td><td>Writable</td><td>Receives 20% of the launch fee.</td></tr>
                      <tr><td><code>4</code></td><td><code>mint</code></td><td>Signer, Writable</td><td>Brand-new uninitialized SPL Token mint keypair.</td></tr>
                      <tr><td><code>5</code></td><td><code>pool_pda</code></td><td>Writable</td><td>Pool state PDA (<code>[b"pool", mint]</code>).</td></tr>
                      <tr><td><code>6</code></td><td><code>edge_vault_pda</code></td><td>Writable</td><td>Holds real PQSOL reserves (<code>[b"edge-vault", mint]</code>).</td></tr>
                      <tr><td><code>7</code></td><td><code>token_vault_pda</code></td><td>Writable</td><td>SPL Token vault owned by <code>pool_pda</code> (<code>[b"token-vault", mint]</code>).</td></tr>
                      <tr><td><code>8</code></td><td><code>creator_ata</code></td><td>Writable</td><td>Creator's token account for the initial buy (pass <code>allowOwnerOffCurve</code> for ML-DSA-44).</td></tr>
                      <tr><td><code>9</code></td><td><code>token_program</code></td><td>Read-only</td><td>SPL Token Program.</td></tr>
                      <tr><td><code>10</code></td><td><code>system_program</code></td><td>Read-only</td><td>System Program.</td></tr>
                      <tr><td><code>11</code></td><td><code>rent_sysvar</code></td><td>Read-only</td><td>Rent Sysvar.</td></tr>
                    </tbody>
                  </table>
                </div>
                <p>Emits program log: <code>EDGE_MARKET_CREATE:&lt;mint&gt;:&lt;creator&gt;:&lt;symbol&gt;</code>.</p>

                <h2>1-signer PQ launch: <code>CreateMarketPq</code> (Tag <code>7</code>)</h2>
                <p>Upstream Pump.fun requires 2–3 signers (creator + mint keypair + creator ATA), which balloons to <code>8,400–12,400 B</code> under ML-DSA-44 and fails the 4,928 B V2 cap. Tag <code>7</code> derives both the mint (<code>["pq-mint", creator, salt_le8]</code>) and creator token account (<code>["pq-creator-tok", creator, mint]</code>) as PDAs — fitting a full launch into <strong>1 ML-DSA-44 signer at 4,348 bytes</strong>.</p>
                <pre data-lang="layout">[7u8,
  salt(u64 LE),
  name_len(u8, max 32),   name_bytes[name_len],
  symbol_len(u8, max 10), symbol_bytes[symbol_len],
  uri_len(u8, max 128),   uri_bytes[uri_len],
  initial_buy_edge(u64 LE),
  min_tokens_out(u64 LE),
  creator_fee_bps(u16 LE, max 100)] // 1% creator fee cap</pre>

                <h2>Creator fees, sharing, cashback, Block-0 tax, holder rewards &amp; volume incentives (Tags 8, 14–22)</h2>
                <p><code>edge-amm</code> (<code>318,448 B</code> SBPFv3) now supports <strong>23 instructions (Tags <code>0..=22</code>)</strong>:</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout &amp; Purpose</th></tr></thead>
                    <tbody>
                      <tr><td><code>8</code></td><td><code>CollectCreatorFee</code></td><td><code>[8]</code> — Withdraw accrued lamports from <code>creator_vault</code> PDA (<code>["creator-vault", creator]</code>).</td></tr>
                      <tr><td><code>14</code></td><td><code>SetCreatorFeeSharing</code></td><td><code>[14, num_shares:u8 (1..=5), (recipient:32, share_bps:u16)*N]</code> — Split creator fees across 1–5 wallets (<code>PQFSHR01</code>).</td></tr>
                      <tr><td><code>15</code></td><td><code>DistributeSharedCreatorFees</code></td><td><code>[15]</code> — Distribute pooled fees from <code>pool-creator-vault</code> PDA according to configured shares.</td></tr>
                      <tr><td><code>16</code></td><td><code>AccrueOrClaimCashback</code></td><td><code>[16, mode:u8 (0=fund, 1=claim), amount_lamports:u64]</code> — Trader cashback vault (<code>["pq-cashback", trader]</code>).</td></tr>
                      <tr><td><code>17</code></td><td><code>ConfigureBlock0Tax</code></td><td><code>[17, extra_burn_bps:u16 (0..=5000), window_slots:u8 (0..=10)]</code> — Optional anti-sniper extra burn window (<code>PQB0TX01</code>, configurable within 2 grace slots of launch).</td></tr>
                      <tr><td><code>18</code></td><td><code>TransferFeeAuthority</code></td><td><code>[18, new_authority:32]</code> — Transfer creator fee authority (CTO) or pass zero pubkey to permanently lock.</td></tr>
                      <tr><td><code>19</code></td><td><code>EnableHolderRewards</code></td><td><code>[19]</code> — Initialize holder-rewards pool PDA (<code>["pq-holder-rewards", pool]</code>).</td></tr>
                      <tr><td><code>20</code></td><td><code>DistributeHolderRewards</code></td><td><code>[20, num_holders:u8 (1..=8), (share_bps:u16)*N]</code> — Distribute accrued rewards pro-rata across up to 8 holders per tx.</td></tr>
                      <tr><td><code>21</code></td><td><code>InitOrSyncVolumeAccumulator</code></td><td><code>[21, volume_delta:u64, reward_lamports:u64]</code> — Track trader volume (<code>PQVOL001</code>, 80 B, seeds <code>["pq-user-vol", trader]</code>) and fund incentive vault (<code>["pq-incentive-vault", trader]</code>).</td></tr>
                      <tr><td><code>22</code></td><td><code>ClaimVolumeIncentives</code></td><td><code>[22]</code> — Claim accrued volume incentives from trader's vault PDA.</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'bonding-curve',
              title: 'Bonding Curve & Graduation',
              summary: 'How virtual reserves price early trades and how pools graduate into locked AMM liquidity at 500,000 PQSOL.',
              keywords: 'bonding curve virtual reserves graduation 500000 amm locked liquidity',
              body: `
                <h2>Starting curve state</h2>
                <p>Every new pool starts on a constant-product bonding curve seeded with virtual reserves so trading has smooth price discovery from zero liquidity:</p>
                <ul>
                  <li><code>virtual_token_reserves</code> = <code>1,073,000,000</code> tokens (6 decimals)</li>
                  <li><code>real_token_reserves</code> = <code>1,000,000,000</code> tokens</li>
                  <li><code>virtual_edge_reserves</code> = <code>176,437</code> PQSOL (configured on <code>MarketConfig</code>)</li>
                  <li><code>real_edge_reserves</code> = <code>0</code> PQSOL</li>
                </ul>

                <h2>Automatic graduation at 500,000 PQSOL</h2>
                <p>When a buy brings <code>real_edge_reserves</code> up to <strong>500,000 PQSOL</strong>, the program flips <code>pool.graduated = 1</code>, saves <code>graduated_slot</code>, and logs <code>EDGE_GRADUATE</code>.</p>
                <p>There is no manual liquidity migration step and no LP tokens to pull. Trading continues in the exact same pool using real reserves (<code>real_edge_reserves</code> and <code>real_token_reserves</code>), and because <code>edge-amm</code> has no liquidity-withdrawal instruction, pool liquidity stays locked forever.</p>
              `,
            },
            {
              slug: 'metadata',
              title: 'Artwork Upload & SDK Launch',
              summary: 'Store a square WebP token image via REST and launch programmatically with @pqsol/sdk.',
              keywords: 'metadata image webp upload post api markets metadata sdk launch',
              body: `
                <h2>1. Upload token artwork &amp; metadata</h2>
                <p>Send a square WebP image (up to 75 KiB) to <code>POST /api/markets/metadata</code>. The backend validates dimensions and returns immutable URLs for both the JSON metadata and image:</p>
                <pre data-lang="javascript">const meta = await fetch('https://pqsol.xyz/api/markets/metadata', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'Lattice Token',
    symbol: 'LAT',
    description: 'Post-quantum native token on PQSOL',
    imageDataUri: 'data:image/webp;base64,...',
  }),
}).then((r) => r.json());
// -> { id, uri: "https://pqsol.xyz/api/metadata/<id>.json", imageUrl }</pre>

                <h2>2. Launch with <code>@pqsol/sdk</code></h2>
                <pre data-lang="javascript">import { Keypair } from '@solana/web3.js';
import { buildCreateMarketInstruction, buildSignedV2Transaction } from '@pqsol/sdk';

const mintKeypair = Keypair.generate();
const ix = buildCreateMarketInstruction({
  creator: pqKeypair.addressBase58,
  mint: mintKeypair.publicKey.toBase58(),
  name: 'Lattice Token',
  symbol: 'LAT',
  uri: meta.uri,
  initialBuyEdgeLamports: 0n,
  minTokensOut: 0n,
});
// Sign with both pqKeypair (ML-DSA-44) and mintKeypair (Ed25519) in one V2 transaction</pre>

                <h2>Live callouts, KOTH, trending &amp; signed comments</h2>
                <ul>
                  <li><strong>Live callouts:</strong> Connect to <code>${C.wsPump}</code> (emits <code>snapshot</code>, <code>callout</code>, <code>WHALE_ALERT</code>, <code>NEW_COMMENT</code>) or SSE fallback <code>GET /api/pump/stream</code> and recent list <code>GET /api/pump/callouts?limit=50</code>.</li>
                  <li><strong>Discovery, rewards &amp; holders:</strong> <code>GET /api/pump/koth</code>, <code>GET /api/pump/trending</code> (<code>koth</code>, <code>graduating</code>, <code>graduated</code>, <code>new</code>, <code>trending</code>), <code>GET /api/pump/holders/:mint</code>, <code>GET /api/pump/holder-rewards/:mint</code>, <code>GET /api/pump/volume-incentives/:address</code>, and <code>GET /api/pump/profile/:address</code>.</li>
                  <li><strong>Signed comments (<code>PQSOL_COMMENT_V1</code>):</strong> <code>POST /api/pump/comments/:mint</code> verifies either a typed ML-DSA-44 signature (3,734 B), raw ML-DSA-44 (1,312 B pk + 2,420 B sig), or Ed25519 (64 B) over the exact message:
                    <br /><code>PQSOL_COMMENT_V1:{mint}:{parentId || 0}:{timestampSec}:{body}</code>
                  </li>
                  <li><strong>Unsigned build API:</strong> <code>POST /api/pump/build/:action</code> supports <code>set-fee-sharing</code>, <code>distribute-fee-sharing</code>, <code>claim-cashback</code>, <code>accrue-cashback</code>, <code>configure-block0-tax</code>, <code>transfer-fee-authority</code>, <code>revoke-fee-authority</code>, <code>enable-holder-rewards</code>, <code>distribute-holder-rewards</code>, <code>sync-volume-incentives</code>, and <code>claim-volume-incentives</code>.</li>
                </ul>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 4. BASISDEX */
    {
      id: 'basisdex',
      label: 'BasisDEX',
      title: 'BasisDEX',
      kicker: 'NATIVE AMM DEX',
      desc: 'Constant-product pools trading directly in native PQSOL.',
      appHref: '/markets',
      groups: [
        {
          label: 'DEX Reference',
          pages: [
            {
              slug: 'overview',
              title: 'How BasisDEX Works',
              summary: 'Swap any LocusPad token directly against native PQSOL with no wrapped-SOL overhead and 80% fee burn.',
              keywords: 'basisdex verge dex amm swap liquidity constant product',
              body: `
                <h2>Direct native PQSOL swaps</h2>
                <p><a href="/markets">BasisDEX</a> runs on the same <code>edge-amm</code> program (<code>${C.ammProg}</code>) as LocusPad. Pools hold real native PQSOL lamports in a System-owned vault PDA, so traders never need to wrap or unwrap tokens before swapping.</p>
                <ul>
                  <li><strong>1.00% swap fee:</strong> Every buy and sell pays a 100 bps fee. On-chain, 80% transfers straight to <code>BurnSink</code> and 20% transfers to the protocol treasury.</li>
                  <li><strong>One pool from launch to graduation:</strong> Early bonding-curve markets and graduated AMM pools use the exact same <code>Buy</code> and <code>Sell</code> instructions.</li>
                  <li><strong>Works with any wallet:</strong> Both ML-DSA-44 V2 wallets and external Ed25519 wallets trade against the same liquidity.</li>
                </ul>
              `,
            },
            {
              slug: 'program-spec',
              title: 'PDAs & Account Layouts',
              summary: 'Seeds and byte layouts for MarketConfig (146 bytes) and Pool (396 bytes) on edge-amm.',
              keywords: 'MarketConfig Pool binary layout offsets edge-amm pdas',
              body: `
                <h2>Program PDAs</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>PDA</th><th>Seeds</th><th>Role</th></tr></thead>
                    <tbody>
                      <tr><td><code>MarketConfig</code></td><td><code>[b"amm-config"]</code></td><td>Global fees, graduation threshold, and cumulative volume/burn counters (146 B, <code>EDGAMM01</code>).</td></tr>
                      <tr><td><code>BurnSink</code></td><td><code>[b"amm-burn-sink"]</code></td><td>Receives 80% of all fees. No withdrawal instruction exists.</td></tr>
                      <tr><td><code>Treasury</code></td><td><code>[b"amm-treasury"]</code></td><td>Receives 20% of all fees.</td></tr>
                      <tr><td><code>Pool</code></td><td><code>[b"pool", mint]</code></td><td>Per-token reserves, metadata, and graduation state (396 B, <code>EDGPOL01</code>).</td></tr>
                      <tr><td><code>EdgeVault</code></td><td><code>[b"edge-vault", mint]</code></td><td>Holds the pool's native PQSOL lamports.</td></tr>
                      <tr><td><code>TokenVault</code></td><td><code>[b"token-vault", mint]</code></td><td>SPL Token account holding the pool's token inventory.</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2><code>Pool</code> binary layout (396 bytes, <code>EDGPOL01</code>)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Offset</th><th>Field</th><th>Type</th></tr></thead>
                    <tbody>
                      <tr><td><code>0..8</code></td><td><code>discriminator</code></td><td><code>b"EDGPOL01"</code></td></tr>
                      <tr><td><code>8..136</code></td><td><code>mint</code>, <code>creator</code>, <code>token_vault</code>, <code>edge_vault</code></td><td>4 × Pubkey (32 B each)</td></tr>
                      <tr><td><code>136..152</code></td><td><code>virtual_edge_reserves</code>, <code>virtual_token_reserves</code></td><td><code>u64</code>, <code>u64</code></td></tr>
                      <tr><td><code>152..168</code></td><td><code>real_edge_reserves</code>, <code>real_token_reserves</code></td><td><code>u64</code>, <code>u64</code></td></tr>
                      <tr><td><code>168..176</code></td><td><code>total_supply</code></td><td><code>u64</code> (<code>1,000,000,000,000,000</code>)</td></tr>
                      <tr><td><code>176..208</code></td><td><code>created_slot</code>, <code>graduated_slot</code>, <code>volume_edge</code>, <code>trade_count</code></td><td>4 × <code>u64</code></td></tr>
                      <tr><td><code>208..213</code></td><td><code>graduated</code>, <code>decimals</code>, <code>pool_bump</code>, <code>edge_vault_bump</code>, <code>token_vault_bump</code></td><td>5 × <code>u8</code></td></tr>
                      <tr><td><code>213..386</code></td><td><code>name</code> (1+32 B), <code>symbol</code> (1+10 B), <code>uri</code> (1+128 B)</td><td>Length-prefixed UTF-8</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>PumpSwap CPMM Pools &amp; Extended PDAs (Tags 9–17)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account / PDA</th><th>Disc / Size</th><th>Seeds</th></tr></thead>
                    <tbody>
                      <tr><td><code>CreatorFeeConfig</code></td><td><code>PQCFEE01</code> · 64 B</td><td><code>["pq-creator-fee", pool]</code></td></tr>
                      <tr><td><code>AmmPool</code></td><td><code>PQPSWP01</code> · 288 B</td><td><code>["pq-amm-pool", mint, pool_index_le2]</code></td></tr>
                      <tr><td><code>LP Mint</code></td><td>SPL Mint (6 dec)</td><td><code>["pq-lp-mint", amm_pool]</code></td></tr>
                      <tr><td><code>AmmEdgeVault</code> / <code>AmmTokenVault</code></td><td>Native / SPL</td><td><code>["pq-amm-edge", amm_pool]</code> · <code>["pq-amm-tok", amm_pool]</code></td></tr>
                      <tr><td><code>FeeSharingConfig</code></td><td><code>PQFSHR01</code> · 256 B</td><td><code>["pq-fee-share", pool]</code></td></tr>
                      <tr><td><code>Block0TaxConfig</code></td><td><code>PQB0TX01</code> · 64 B</td><td><code>["pq-block0-tax", pool]</code></td></tr>
                      <tr><td><code>CashbackVault</code></td><td>Native PDA</td><td><code>["pq-cashback", trader]</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>PumpSwap AMM instructions (Tags 9–13)</h2>
                <p>Upstream PumpSwap requires <code>~8,000–11,500 B</code> with pool + LP mint signers. On PQSOL, PDA-derived pool/LP vaults keep <code>AmmSwap</code> at <strong>4,201 B</strong> (1 ML-DSA-44 signer, <code>MINIMUM_LIQUIDITY = 1,000</code> locked, max LP fee <code>300 bps</code>, default protocol fee <code>5 bps</code>):</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th></tr></thead>
                    <tbody>
                      <tr><td><code>9</code></td><td><code>CreateAmmPool</code></td><td><code>[9, pool_index:u16, base_amount_in:u64, quote_edge_in:u64, lp_fee_bps:u16]</code></td></tr>
                      <tr><td><code>10</code></td><td><code>DepositLiquidity</code></td><td><code>[10, lp_tokens_out:u64, max_base_in:u64, max_quote_edge_in:u64]</code></td></tr>
                      <tr><td><code>11</code></td><td><code>WithdrawLiquidity</code></td><td><code>[11, lp_tokens_in:u64, min_base_out:u64, min_quote_edge_out:u64]</code></td></tr>
                      <tr><td><code>12</code></td><td><code>MultiHopSwap</code></td><td><code>[12, amount_in:u64, min_amount_out:u64]</code> (Token A &rarr; PQSOL &rarr; Token B)</td></tr>
                      <tr><td><code>13</code></td><td><code>AmmSwap</code></td><td><code>[13, is_buy:u8, amount_in:u64, min_out:u64]</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'buy-sell',
              title: 'Buy & Sell Math',
              summary: 'Constant-product pricing equations, slippage guards, and instruction layouts for Buy (Tag 2) and Sell (Tag 3).',
              keywords: 'buy sell swap constant product math slippage u128 fee',
              body: `
                <h2>Exact u128 swap equations</h2>
                <p>Before graduation (<code>graduated == 0</code>), pricing uses <code>(virtual_edge_reserves, virtual_token_reserves)</code>. After graduation (<code>graduated == 1</code>), pricing switches to <code>(real_edge_reserves, real_token_reserves)</code>.</p>
                <pre data-lang="rust">// Buy (Tag 2): [2u8, edge_in_lamports: u64 LE, min_tokens_out: u64 LE]
fee          = (edge_in * trade_fee_bps) / 10_000;
burn_fee     = (fee * burn_share_bps) / 10_000;
treasury_fee = fee - burn_fee;
net_edge     = edge_in - fee;
tokens_out   = (net_edge * t_res) / (e_res + net_edge);
// Fails if tokens_out < min_tokens_out or if pool would empty to 0 tokens</pre>

                <pre data-lang="rust">// Sell (Tag 3): [3u8, tokens_in: u64 LE, min_edge_out: u64 LE]
gross_edge_out = (tokens_in * e_res) / (t_res + tokens_in);
fee            = (gross_edge_out * trade_fee_bps) / 10_000;
burn_fee       = (fee * burn_share_bps) / 10_000;
treasury_fee   = fee - burn_fee;
net_edge_out   = gross_edge_out - fee;
// Fails if gross_edge_out > real_edge_reserves or net_edge_out < min_edge_out</pre>

                <h2>Account order (11 accounts for both Buy &amp; Sell)</h2>
                <ol>
                  <li><code>trader</code> (signer, writable)</li>
                  <li><code>config_pda</code> (writable)</li>
                  <li><code>burn_sink_pda</code> (writable)</li>
                  <li><code>treasury_pda</code> (writable)</li>
                  <li><code>mint</code> (read-only)</li>
                  <li><code>pool_pda</code> (writable)</li>
                  <li><code>edge_vault_pda</code> (writable)</li>
                  <li><code>token_vault_pda</code> (writable)</li>
                  <li><code>trader_token_account</code> (writable)</li>
                  <li><code>token_program</code> (read-only)</li>
                  <li><code>system_program</code> (read-only)</li>
                </ol>
              `,
            },
            {
              slug: 'markets-api',
              title: 'Markets API & SDK Swaps',
              summary: 'Fetch live pool reserves, calculate exact quotes, and submit a post-quantum swap using @pqsol/sdk.',
              keywords: 'markets api quoteBuy quoteSell buildBuyInstruction buildSellInstruction swap example',
              body: `
                <h2>Quote and swap with <code>@pqsol/sdk</code></h2>
                <pre data-lang="javascript">import { PqsolClient, quoteBuy, buildBuyInstruction, buildSignedV2Transaction } from '@pqsol/sdk';

const client = new PqsolClient('${C.rpc}');
const { pool, config } = await client.getPool(mint);

// Quote a 5 PQSOL buy with 1% slippage protection
const edgeIn = 5_000_000_000n;
const quote = quoteBuy(edgeIn, pool, config);
const minTokensOut = (quote.tokensOut * 99n) / 100n;

const { value } = await client.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
const tx = buildSignedV2Transaction({
  feePayer: keypair.addressBase58,
  recentBlockhash: value.blockhash,
  instructions: [
    buildBuyInstruction({
      buyer: keypair.addressBase58,
      mint,
      edgeInLamports: edgeIn,
      minTokensOut,
    }),
  ],
  signers: [keypair],
});

const txid = await client.sendV2Transaction(tx);
console.log('Swap finalized:', txid);</pre>

                <h2>PumpSwap REST endpoints</h2>
                <ul>
                  <li><code>GET /api/pump/spec</code> — full Tags 7–13 spec and V2 wire-byte comparison</li>
                  <li><code>GET /api/pump/pools</code> — all PumpSwap CPMM pools (<code>PQPSWP01</code>) with reserves, LP supply, and fees</li>
                  <li><code>GET /api/pump/quote-multihop</code> — quote Token A &rarr; PQSOL &rarr; Token B routes</li>
                  <li><code>GET /api/pump/candles/:mint</code> — OHLCV price candles</li>
                  <li><code>GET /api/pump/creator-fees/:creator</code> — accrued creator vault balances</li>
                  <li><code>GET /api/pump/holder-rewards/:mint</code> — holder rewards pool state &amp; distribution progress</li>
                  <li><code>GET /api/pump/volume-incentives/:address</code> — trader volume accumulator (<code>PQVOL001</code>) &amp; claimable incentives</li>
                </ul>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 5. LATCH */
    {
      id: 'latch',
      label: 'Latch',
      title: 'Latch',
      kicker: 'CONDITIONAL ESCROW',
      desc: 'Time, slot, and balance-gated PQSOL payment schedules.',
      appHref: '/schedules',
      groups: [
        {
          label: 'Escrow Guide & Specs',
          pages: [
            {
              slug: 'overview',
              title: 'How Latch Works',
              summary: 'Lock PQSOL on-chain with immutable release conditions and permissionless claiming.',
              keywords: 'latch cadence escrow scheduled payments vesting timelock',
              body: `
                <h2>Trustless scheduled &amp; conditional payments</h2>
                <p><a href="/schedules">Latch</a> runs on the <code>edge-escrow</code> program (<code>${C.escrowProg}</code>). A sender locks native PQSOL inside a dedicated vault PDA and sets up to three release conditions at creation time:</p>
                <ol>
                  <li><strong>Timestamp gate:</strong> Do not unlock before a specific Unix timestamp (set to <code>0</code> to ignore).</li>
                  <li><strong>Slot gate:</strong> Do not unlock before a target PQSOL slot height (set to <code>0</code> to ignore).</li>
                  <li><strong>Recipient balance gate:</strong> Do not unlock until the recipient's wallet holds at least a minimum lamport balance (set to <code>0</code> to ignore).</li>
                </ol>
                <p>Conditions are immutable once created and all enabled conditions must be met together. As soon as they are satisfied, <strong>anyone</strong> (the recipient, sender, or a keeper bot) can call <code>ClaimSchedule</code> to push the funds to the recipient's address. If the sender marked the schedule as cancellable, only the sender can cancel it before it is claimed.</p>
              `,
            },
            {
              slug: 'program-spec',
              title: 'PDAs & Account Layout',
              summary: 'Seeds and binary offsets for EscrowAccount (188 bytes) and EscrowVault.',
              keywords: 'EscrowAccount EscrowVault EDGESC01 seeds offsets',
              body: `
                <h2>PDAs</h2>
                <ul>
                  <li><code>EscrowAccount</code>: <code>[b"escrow", sender_pubkey, schedule_id_u64_le]</code> (188 bytes, owned by <code>edge-escrow</code>)</li>
                  <li><code>EscrowVault</code>: <code>[b"escrow-vault", escrow_pda]</code> (0 bytes, owned by System Program, holds the locked PQSOL)</li>
                </ul>

                <h2><code>EscrowAccount</code> binary layout (188 bytes, <code>EDGESC01</code>)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Offset</th><th>Field</th><th>Type</th></tr></thead>
                    <tbody>
                      <tr><td><code>0..8</code></td><td><code>discriminator</code></td><td><code>b"EDGESC01"</code></td></tr>
                      <tr><td><code>8..72</code></td><td><code>sender</code>, <code>recipient</code></td><td>2 × Pubkey</td></tr>
                      <tr><td><code>72..88</code></td><td><code>schedule_id</code>, <code>amount_lamports</code></td><td><code>u64</code>, <code>u64</code></td></tr>
                      <tr><td><code>88..112</code></td><td><code>unlock_timestamp</code> (<code>i64</code>), <code>unlock_slot</code> (<code>u64</code>), <code>min_recipient_balance</code> (<code>u64</code>)</td><td>Release conditions</td></tr>
                      <tr><td><code>112..128</code></td><td><code>created_slot</code>, <code>settled_slot</code></td><td><code>u64</code>, <code>u64</code></td></tr>
                      <tr><td><code>128..132</code></td><td><code>status</code> (0=Locked, 1=Claimed, 2=Cancelled), <code>cancellable</code>, <code>escrow_bump</code>, <code>vault_bump</code></td><td>4 × <code>u8</code></td></tr>
                      <tr><td><code>132..188</code></td><td><code>memo_len</code> (0–55), <code>memo[55]</code></td><td>UTF-8 note</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'instructions',
              title: 'Instructions (Tags 0–15)',
              summary: 'Conditional escrows (Tags 0–2), Streamflow streams/cranker/rate updates (Tags 3–9, 13), and instant/vested SHA-256 Merkle airdrops (Tags 10–12, 14–15).',
              keywords: 'CreateSchedule ClaimSchedule CancelSchedule CreateStream WithdrawStream CrankWithdrawStream UpdateStreamRate FLAG_CAN_UPDATE_RATE CreateAirdrop ClaimAirdrop CreateVestedAirdrop ClaimVestedAirdrop PQVDRP01',
              body: `
                <h2>Conditional escrows (Tags 0–2)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th><th>Accounts</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>CreateSchedule</code></td><td><code>[0, schedule_id(u64), amount(u64), unlock_ts(i64), unlock_slot(u64), min_bal(u64), cancellable(u8), memo_len(u8), memo]</code></td><td>Sender (signer, writable), escrow PDA (writable), vault PDA (writable), System Program.</td></tr>
                      <tr><td><code>1</code></td><td><code>ClaimSchedule</code></td><td><code>[1]</code></td><td>Claimer (signer, writable), escrow PDA (writable), vault PDA (writable), recipient (writable), System Program.</td></tr>
                      <tr><td><code>2</code></td><td><code>CancelSchedule</code></td><td><code>[2]</code> (only when <code>cancellable == 1</code> and still Locked)</td><td>Sender (signer, writable), escrow PDA (writable), vault PDA (writable), System Program.</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Streamflow 1:1 token streams &amp; auto-withdraw cranker (Tags 3–9)</h2>
                <p>Upstream Streamflow exceeds <code>7,468 B</code> in signatures alone for 2 signers. On PQSOL, PDA-derived stream &amp; vault accounts fit <code>CreateStream</code> in <strong>4,057 B (1 ML-DSA-44 signer)</strong>.</p>
                <ul>
                  <li><code>StreamAccount</code> (<strong>261 B</strong>, disc <code>PQSTRM01</code>): seeds <code>["pq-stream", sender, stream_id_le8]</code></li>
                  <li>Native vault: <code>["pq-stream-vault", stream_pda]</code> · SPL vault: <code>ATA(stream_pda, mint, allowOwnerOffCurve=true)</code></li>
                  <li><strong>Status enum:</strong> <code>0=Active</code>, <code>1=Paused</code>, <code>2=Cancelled</code>, <code>3=Completed</code></li>
                  <li><strong>Flags bitmask:</strong> <code>1</code> cancelSender · <code>2</code> cancelRecipient · <code>4</code> transferSender · <code>8</code> transferRecipient · <code>16</code> pausable · <code>32</code> canTopup · <strong><code>64</code> <code>FLAG_AUTO_WITHDRAW</code></strong> (enables permissionless Tag 9 cranker; max bounty <code>10,000,000</code> lamports / <code>0.01 PQSOL</code>)</li>
                </ul>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th></tr></thead>
                    <tbody>
                      <tr><td><code>3</code></td><td><code>CreateStream</code></td><td><code>[3, stream_id:u64, start_time:i64, cliff_time:i64, cliff_amount:u64, period_seconds:u64, amount_per_period:u64, deposited_amount:u64, flags:u8, name_len:u8, name]</code></td></tr>
                      <tr><td><code>4</code></td><td><code>WithdrawStream</code></td><td><code>[4, requested_amount:u64]</code> (<code>0</code> = withdraw max unlocked)</td></tr>
                      <tr><td><code>5</code></td><td><code>CancelStream</code></td><td><code>[5]</code> (splits unlocked to recipient, remainder refunded to sender)</td></tr>
                      <tr><td><code>6</code></td><td><code>TransferStream</code></td><td><code>[6, new_recipient:32]</code></td></tr>
                      <tr><td><code>7</code></td><td><code>TopupStream</code></td><td><code>[7, topup_amount:u64]</code></td></tr>
                      <tr><td><code>8</code></td><td><code>TogglePauseStream</code></td><td><code>[8, pause:u8]</code> (<code>1</code> = pause, <code>0</code> = resume)</td></tr>
                      <tr><td><code>9</code></td><td><code>CrankWithdrawStream</code></td><td><code>[9]</code> (permissionless auto-withdraw cranker when <code>FLAG_AUTO_WITHDRAW=64</code>)</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>SHA-256 Merkle token airdrop distributor (Tags 10–12)</h2>
                <p>Supports Merkle trees up to <strong>depth 20 (1,048,576 recipients)</strong> using the native <code>sol_sha256</code> syscall. A full depth-20 SPL <code>ClaimAirdrop</code> (640 B proof) fits in <strong>~4,701–4,709 B</strong> (&le; 4,928 B V2 cap, 1 ML-DSA-44 signer).</p>
                <ul>
                  <li><code>DistributorAccount</code> (<strong>184 B</strong>, disc <code>PQADRP01</code>): seeds <code>["pq-airdrop", creator, distributor_id_le8]</code></li>
                  <li><code>ClaimStatus</code> (<strong>64 B</strong>, disc <code>PQACLM01</code>): seeds <code>["pq-airdrop-claim", distributor_pda, index_le8]</code></li>
                  <li>Vault: native <code>["pq-airdrop-vault", distributor_pda]</code> · SPL <code>ATA(distributor_pda, mint, allowOwnerOffCurve=true)</code></li>
                  <li><strong>Domain hashes:</strong> leaf = <code>SHA-256("PQSOL_AIRDROP_LEAF_V1" || index_le8 || claimant || amount_le8)</code>; node = <code>SHA-256("PQSOL_AIRDROP_NODE_V1" || min(a,b) || max(a,b))</code></li>
                </ul>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th></tr></thead>
                    <tbody>
                      <tr><td><code>10</code></td><td><code>CreateAirdrop</code></td><td><code>[10, distributor_id:u64, merkle_root:32, max_total_claim:u64, max_num_nodes:u64, start_ts:i64, end_ts:i64, clawback_ts:i64]</code></td></tr>
                      <tr><td><code>11</code></td><td><code>ClaimAirdrop</code></td><td><code>[11, index:u64, amount:u64, proof_len:u8 (&le;20), proof_nodes:32*proof_len]</code></td></tr>
                      <tr><td><code>12</code></td><td><code>ClawbackAirdrop</code></td><td><code>[12]</code> (accepts both <code>PQADRP01</code> and <code>PQVDRP01</code> after <code>clawback_ts</code>)</td></tr>
                      <tr><td><code>13</code></td><td><code>UpdateStreamRate</code></td><td><code>[13, new_amount_per_period:u64, new_period_seconds:u64]</code> (requires <code>FLAG_CAN_UPDATE_RATE = 128</code>)</td></tr>
                      <tr><td><code>14</code></td><td><code>CreateVestedAirdrop</code></td><td><code>[14, distributor_id:u64, merkle_root:32, max_total_claim:u64, max_num_nodes:u64, start_ts:i64, end_ts:i64, clawback_ts:i64, unlock_start_ts:i64, unlock_end_ts:i64, unlock_cliff_bps:u16]</code> (writes 208 B <code>PQVDRP01</code>)</td></tr>
                      <tr><td><code>15</code></td><td><code>ClaimVestedAirdrop</code></td><td><code>[15, index:u64, total_allocation:u64, proof_len:u8 (&le;20), proof_nodes:32*proof_len]</code> (multi-tranche vested claims)</td></tr>
                    </tbody>
                  </table>
                </div>
                <p>Shareable airdrop claim portals are served directly at <code>/claim/:airdropPda</code>. <code>edge-escrow</code> is <code>175,408 B</code> SBPFv3 (<strong>16 instructions: Tags <code>0..=15</code></strong>). Custom errors span <code>6200–6231</code>.</p>
              `,
            },
            {
              slug: 'api-sdk',
              title: 'API & SDK Example',
              summary: 'Create a time-locked payment with @pqsol/sdk and query schedules via REST.',
              keywords: 'schedules api buildCreateScheduleInstruction buildClaimScheduleInstruction',
              body: `
                <h2>Create a schedule with <code>@pqsol/sdk</code></h2>
                <pre data-lang="javascript">import { buildCreateScheduleInstruction } from '@pqsol/sdk';

const ix = buildCreateScheduleInstruction({
  sender: keypair.addressBase58,
  recipient: recipientAddress,
  scheduleId: BigInt(Date.now()),
  amountLamports: 25_000_000_000n, // 25 PQSOL
  unlockTimestamp: Math.floor(Date.now() / 1000) + 3600, // 1 hour from now
  unlockSlot: 0n,
  minRecipientBalance: 0n,
  cancellable: true,
  memo: 'Milestone 1 payout',
});</pre>

                <h2>REST endpoints (Schedules, Streams &amp; Airdrops)</h2>
                <ul>
                  <li><code>GET /api/schedules?address=&lt;pubkey&gt;&amp;status=locked|claimed|cancelled</code></li>
                  <li><code>GET /api/schedules/:escrowPda</code></li>
                  <li><code>GET /api/streams/spec</code> — discriminators, flags, PDA seeds, crank bounty cap &amp; airdrop spec</li>
                  <li><code>GET /api/streams/crankable</code> — streams with <code>FLAG_AUTO_WITHDRAW=64</code> ready to crank</li>
                  <li><code>GET /api/streams/address/:address</code> &amp; <code>GET /api/streams/:streamPda</code></li>
                  <li><code>POST /api/streams/build/:action</code> — <code>create</code>, <code>withdraw</code>, <code>cancel</code>, <code>transfer</code>, <code>topup</code>, <code>pause</code>, <code>resume</code>, <code>crank</code>, <code>update-rate</code></li>
                  <li><code>GET /api/streams/airdrops</code> &amp; <code>GET /api/streams/airdrops/:pda</code> (supports <code>PQADRP01</code> &amp; <code>PQVDRP01</code>)</li>
                  <li><code>POST /api/streams/airdrops/build-tree</code> — compute deterministic SHA-256 Merkle root &amp; proofs</li>
                  <li><code>POST /api/streams/airdrops/build/:action</code> — <code>create</code>, <code>claim</code>, <code>clawback</code>, <code>create-vested</code>, <code>claim-vested</code></li>
                  <li><strong>Shareable Claim Portal:</strong> <code>/claim/:airdropPda</code></li>
                </ul>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 6. STAKEPQ */
    {
      id: 'stakepq',
      label: 'StakePQ',
      title: 'StakePQ',
      kicker: 'NATIVE STAKING',
      desc: 'Zero-inflation delegation funded by protocol fees.',
      appHref: '/wallet#staking',
      groups: [
        {
          label: 'Staking Guide',
          pages: [
            {
              slug: 'overview',
              title: 'How StakePQ Works',
              summary: 'Delegate native PQSOL to validators and earn real protocol fees with zero inflation.',
              keywords: 'stakepq staking delegation validator rewards zero inflation',
              body: `
                <h2>Staking yield without diluting supply</h2>
                <p><a href="/wallet#staking">StakePQ</a> combines the native Solana Stake Program (<code>Stake11111111111111111111111111111111111111</code>) with the live Slot-0 <strong><code>pq-stake-pool</code> (<code>stPQSOL</code>)</strong> SBPFv3 liquid staking program (<code>${C.stakePoolProg}</code>, <code>182,552 B</code>, <code>e_flags=3</code>). Because PQSOL has 0% inflation, staking rewards come from real network revenues distributed every epoch through the 70 / 27 / 3 Ecosystem Fee Loop.</p>
                <ul>
                  <li><strong>Liquid staking token:</strong> <code>stPQSOL</code> Mint PDA <code>${C.stPqsolMint}</code> (9 decimals)</li>
                  <li><strong>PoolConfig PDA (240 B, <code>PQSTKP01</code>):</strong> <code>${C.stakePoolConfig}</code></li>
                  <li><strong>ReserveVault PDA:</strong> <code>${C.stakePoolReserve}</code></li>
                  <li><strong>ValidatorList PDA (3,088 B, <code>PQSTKV01</code>, max 32 validators):</strong> <code>${C.validatorListPda}</code></li>
                  <li><strong>Withdrawal modes:</strong> instant withdrawal (default <code>10 bps</code> / 0.1% anti-flash-loan fee) OR <strong>1-epoch zero-fee delayed unstake ticket</strong> (<code>DelayedUnstakeTicket</code>, 105 B, <code>PQSTKT01</code>).</li>
                  <li><strong>Bootstrap validator vote account:</strong> <code>${C.bootstrapVote}</code></li>
                </ul>
              `,
            },
            {
              slug: 'fee-loop',
              title: '70 / 27 / 3 Ecosystem Fee Loop',
              summary: 'How protocol fees split across validators, delegators, grants, and operations every epoch.',
              keywords: '70 27 3 fee loop stakingRewardsPool grantsBountiesWallet foundationWallet',
              body: `
                <h2>Public ML-DSA-44 fee-loop wallets</h2>
                <p>Inflows into the Ecosystem Fee Loop split by basis points into three transparent ML-DSA-44 accounts that anyone can audit live on <a href="/network">Network</a> or <a href="/explorer">PQScan</a>:</p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Share</th><th>Purpose</th><th>Public ML-DSA-44 Address</th></tr></thead>
                    <tbody>
                      <tr><td><strong>70%</strong> (7,000 bps)</td><td>Validators &amp; StakePQ delegators, distributed per epoch proportional to active stake</td><td><code>${C.stakingPool}</code></td></tr>
                      <tr><td><strong>27%</strong> (2,700 bps)</td><td>Ecosystem grants, security audits, and developer bounties</td><td><code>${C.grantsWallet}</code></td></tr>
                      <tr><td><strong>3%</strong> (300 bps)</td><td>Foundation and core infrastructure operations</td><td><code>${C.foundationWallet}</code></td></tr>
                    </tbody>
                  </table>
                </div>
                <p>App-level fees from LocusPad, BasisDEX, and PQNS are separate: they execute their own 80% burn / 20% treasury split on-chain.</p>
              `,
            },
            {
              slug: 'stake-mechanics',
              title: 'Delegate, Deactivate & Withdraw',
              summary: 'Lifecycle of a native stake account from warmup to withdrawal.',
              keywords: 'delegate deactivate withdraw stake account rent activationEpoch',
              body: `
                <h2>Stake account lifecycle</h2>
                <ol>
                  <li><strong>Create &amp; delegate:</strong> Allocate a 200-byte Stake Program account funded with your delegation amount plus 2,282,880 lamports of rent, assign your wallet as staker and withdrawer, and delegate to a validator's vote account.</li>
                  <li><strong>Activation (warmup):</strong> Your stake becomes active at the next epoch boundary and begins receiving pro-rata payouts from the 70% staking rewards pool.</li>
                  <li><strong>Deactivate &amp; withdraw:</strong> Submit <code>StakeProgram.deactivate</code> whenever you want to unstake. Once the cooldown epoch finishes, call <code>StakeProgram.withdraw</code> to pull your full balance and rent back into your wallet.</li>
                </ol>
              `,
            },
            {
              slug: 'staking-api',
              title: 'Liquid Staking (Tags 0–17) & API',
              summary: 'pq-stake-pool stPQSOL instructions (18 total), SetStaker role, transient merges, DepositStake/WithdrawStake, and /api/stake-pool/* endpoints.',
              keywords: 'pq-stake-pool stPQSOL SetStaker PQSTKR01 UpdateValidatorListBalance RemoveValidatorFromPool DepositStake WithdrawStake metadata.json',
              body: `
                <h2><code>pq-stake-pool</code> instructions (Tags 0–17, all 1 ML-DSA-44 signer)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th><th>Group</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>InitPool</code></td><td><code>[0, deposit_fee_bps:u16, withdrawal_fee_bps:u16]</code></td><td>Pool Admin (max 500 bps)</td></tr>
                      <tr><td><code>1</code></td><td><code>DepositPqsol</code></td><td><code>[1, lamports_in:u64, min_pool_tokens_out:u64]</code></td><td>Mint <code>stPQSOL</code></td></tr>
                      <tr><td><code>2</code></td><td><code>WithdrawInstant</code></td><td><code>[2, pool_tokens_in:u64, min_lamports_out:u64]</code></td><td>Instant reserve exit (default 10 bps fee)</td></tr>
                      <tr><td><code>3</code></td><td><code>OrderUnstake</code></td><td><code>[3, ticket_id:u64, pool_tokens_in:u64]</code></td><td>1-epoch zero-fee ticket (<code>PQSTKT01</code>)</td></tr>
                      <tr><td><code>4</code></td><td><code>ClaimUnstake</code></td><td><code>[4, ticket_id:u64]</code></td><td>Claim unlocked lamports</td></tr>
                      <tr><td><code>5</code></td><td><code>InjectRewards</code></td><td><code>[5, lamports_in:u64]</code></td><td>Inject 70% fee-loop yield (raises rate)</td></tr>
                      <tr><td><code>6</code></td><td><code>UpdateConfig</code></td><td><code>[6, deposit_fee_bps:u16, withdrawal_fee_bps:u16, paused:u8]</code></td><td>Pool Admin</td></tr>
                      <tr><td><code>7</code></td><td><code>RotateManager</code></td><td><code>[7, new_manager:32]</code></td><td>Pool Admin</td></tr>
                      <tr><td><code>8</code></td><td><code>InitValidatorList</code></td><td><code>[8]</code></td><td>Init <code>ValidatorList</code> PDA</td></tr>
                      <tr><td><code>9</code></td><td><code>AddValidatorToPool</code></td><td><code>[9]</code></td><td>Register validator (max 32)</td></tr>
                      <tr><td><code>10</code></td><td><code>IncreaseValidatorStake</code></td><td><code>[10, lamports:u64]</code> or <code>[10, lamports:u64, transient_seed:u64]</code></td><td>CPI delegate via Stake Program</td></tr>
                      <tr><td><code>11</code></td><td><code>DecreaseValidatorStake</code></td><td><code>[11]</code></td><td>CPI deactivate validator stake</td></tr>
                      <tr><td><code>12</code></td><td><code>HarvestValidatorStake</code></td><td><code>[12, lamports:u64]</code></td><td>CPI withdraw back to reserve</td></tr>
                      <tr><td><code>13</code></td><td><code>SetStaker</code></td><td><code>[13, new_staker:32]</code></td><td>Delegated staker role (<code>PQSTKR01</code>, 48 B)</td></tr>
                      <tr><td><code>14</code></td><td><code>UpdateValidatorListBalance</code></td><td><code>[14, transient_seed:u64]</code></td><td>Permissionless transient stake merge</td></tr>
                      <tr><td><code>15</code></td><td><code>RemoveValidatorFromPool</code></td><td><code>[15]</code></td><td>Remove inactive validator from list</td></tr>
                      <tr><td><code>16</code></td><td><code>DepositStake</code></td><td><code>[16, min_pool_tokens_out:u64]</code></td><td>Deposit active native stake for <code>stPQSOL</code></td></tr>
                      <tr><td><code>17</code></td><td><code>WithdrawStake</code></td><td><code>[17, pool_tokens_in:u64, min_lamports_out:u64]</code></td><td>Redeem <code>stPQSOL</code> into a stake account</td></tr>
                    </tbody>
                  </table>
                </div>
                <p>Custom error codes span <code>6600–6627</code> (<code>InvalidInstruction</code> through <code>InvalidVoteAccount</code>). Multi-validator PDAs derive from <code>["pq-stake-pool", "validators"]</code> (<code>${C.validatorListPda}</code>) and <code>["pq-stake-pool", "vstake", vote_account]</code>.</p>

                <h2>Liquid staking &amp; native staking REST endpoints</h2>
                <ul>
                  <li><code>GET /api/stake-pool/spec</code> — live exchange rate, TVL, PDAs, fees, and cooldown epochs</li>
                  <li><code>GET /api/stake-pool/metadata.json</code> — <code>stPQSOL</code> liquid staking token metadata JSON</li>
                  <li><code>GET /api/stake-pool/quote</code> — exact u128 deposit &amp; withdrawal quotes</li>
                  <li><code>GET /api/stake-pool/tickets/:owner</code> — pending delayed unstake tickets</li>
                  <li><code>GET /api/stake-pool/validators</code> — decoded <code>ValidatorList</code> entries &amp; statuses</li>
                  <li><code>POST /api/stake-pool/build/:action</code> — <code>deposit</code>, <code>withdraw-instant</code>, <code>order-unstake</code>, <code>claim-unstake</code>, <code>inject-rewards</code>, <code>init-validator-list</code>, <code>add-validator</code>, <code>increase-stake</code>, <code>decrease-stake</code>, <code>harvest-stake</code>, <code>set-staker</code>, <code>update-validator-balance</code>, <code>remove-validator</code>, <code>deposit-stake</code>, <code>withdraw-stake</code></li>
                  <li><code>GET /api/staking</code> — epoch, <code>splitBps</code>, 70/27/3 ML-DSA-44 pool wallets, validators &amp; payouts</li>
                  <li><code>GET /api/staking/accounts/:address</code> &amp; <code>POST /api/staking/index</code></li>
                </ul>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 7. PQNS */
    {
      id: 'pqns',
      label: 'PQNS',
      title: 'PQNS (.pq Names)',
      kicker: 'NAME SERVICE',
      desc: 'Permanent .pq handles and verified reverse lookups.',
      appHref: '/names',
      groups: [
        {
          label: 'Name Service Guide',
          pages: [
            {
              slug: 'overview',
              title: 'How PQNS Works',
              summary: 'Register permanent .pq handles with 80% fee burn and built-in support for off-curve ML-DSA-44 wallets.',
              keywords: 'pqns .pq names handle registration rules pricing burn',
              body: `
                <h2>Permanent handles, no renewals</h2>
                <p><a href="/names">PQNS</a> runs on <code>edge-names</code> (<code>${C.namesProg}</code>). You pay once to register a <code>.pq</code> name; there are no recurring renewal fees, and you can update the target address or transfer ownership at any time.</p>
                <ul>
                  <li><strong>Name rules:</strong> 1 to 32 lowercase ASCII characters (<code>a–z</code>, <code>0–9</code>, and <code>-</code>). No leading or trailing hyphens, and no consecutive <code>--</code>.</li>
                  <li><strong>Pricing:</strong> <strong>500 PQSOL</strong> for names of 5 or more characters; <strong>2,500 PQSOL</strong> for short 1–4 character names.</li>
                  <li><strong>80% fee burn:</strong> 80% of every registration fee transfers to <code>BurnSink</code> and 20% transfers to the protocol treasury.</li>
                  <li><strong>Post-quantum compatible:</strong> The program never asserts <code>is_on_curve()</code>, so ML-DSA-44 PDA wallets register and own names just like Ed25519 wallets.</li>
                </ul>
              `,
            },
            {
              slug: 'program-spec',
              title: 'PDAs & Account Layouts',
              summary: 'Seeds and binary layouts for NamesConfig, NameRecord, and ReverseRecord.',
              keywords: 'edge-names NamesConfig NameRecord ReverseRecord binary offsets',
              body: `
                <h2>Accounts &amp; PDAs</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account</th><th>PDA Seeds</th><th>Size</th><th>Purpose</th></tr></thead>
                    <tbody>
                      <tr><td><code>NamesConfig</code></td><td><code>[b"names-config"]</code></td><td>140 B (<code>PQNAME01</code>)</td><td>Stores authority, burn sink, treasury, fees, and total registrations/burn.</td></tr>
                      <tr><td><code>NameRecord</code></td><td><code>[b"pq-name", lowercase_name]</code></td><td>122 B (<code>PQNAME02</code>)</td><td>Maps a <code>.pq</code> name to its <code>owner</code> and resolved <code>target</code> address.</td></tr>
                      <tr><td><code>ReverseRecord</code></td><td><code>[b"pq-reverse", target_pubkey]</code></td><td>74 B (<code>PQNAME03</code>)</td><td>Maps an address back to its primary display name.</td></tr>
                      <tr><td><code>SubdomainRecord</code></td><td><code>[b"pq-sub", parent_pda, sub]</code></td><td>180 B (<code>PQSUB001</code>)</td><td>Hierarchical subdomain record owned independently from parent.</td></tr>
                      <tr><td><code>ProfileRecord</code></td><td><code>[b"pq-rec", domain_pda, type_u8]</code></td><td>216 B (<code>PQREC001</code>)</td><td>Typed SNS-IP-1 record (<code>0..=11</code>, value UTF-8 max 160 B).</td></tr>
                      <tr><td><code>NameListing</code></td><td><code>[b"pq-listing", name_pda]</code></td><td>104 B (<code>PQLST001</code>)</td><td>Fixed-price listing with optional expiry (<code>0</code> = never expires).</td></tr>
                      <tr><td><code>NameOffer</code></td><td><code>[b"pq-offer", name_pda, buyer]</code></td><td>104 B (<code>PQOFR001</code>)</td><td>Escrowed buyer offer; funds sit in <code>["pq-offer-escrow", offer_pda]</code>.</td></tr>
                    </tbody>
                  </table>
                </div>
                <h2>All 12 SNS-IP-1 typed profile records (<code>0..=11</code>)</h2>
                <p><code>0</code> PQSOL · <code>1</code> SOL · <code>2</code> URL · <code>3</code> IPFS · <code>4</code> X · <code>5</code> GitHub · <code>6</code> Discord · <code>7</code> Telegram · <code>8</code> Avatar · <code>9</code> Bio · <code>10</code> Email · <code>11</code> ContentHash</p>
                <p>Marketplace trades charge a <strong>2.5% fee (<code>250 bps</code>)</strong> split <strong>80% burned</strong> to <code>BurnSink</code> and <strong>20% treasury</strong> (min listing price <code>1,000,000</code> lamports / <code>0.001 PQSOL</code>). Custom errors span <code>6300–6326</code>.</p>
                <p>Reverse lookups always verify that the forward <code>NameRecord.target</code> still points to the queried address, so stale reverse records are automatically ignored if a name is transferred or repointed.</p>
              `,
            },
            {
              slug: 'instructions',
              title: 'Instructions (Tags 0–20)',
              summary: 'Names, subdomains, typed SNS-IP-1 records, ClearReverse, domain marketplace, burn, subdomain lifecycle, and Record V2 RoA verification.',
              keywords: 'RegisterName UpdateTarget TransferName SetReverse CreateSubdomain SetRecord ClearReverse ListName BuyListedName MakeOffer AcceptOffer BurnName TransferSubdomain DeleteSubdomain VerifyRecordRoa edge-names',
              body: `
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>InitNamesConfig</code></td><td><code>[0, burn_sink(32), treasury(32), base_fee(u64), short_fee(u64), burn_bps(u16)]</code></td></tr>
                      <tr><td><code>1</code></td><td><code>RegisterName</code></td><td><code>[1, name_len(u8), name_bytes, target(32)]</code></td></tr>
                      <tr><td><code>2</code></td><td><code>UpdateTarget</code></td><td><code>[2, name_len(u8), name_bytes, new_target(32)]</code></td></tr>
                      <tr><td><code>3</code></td><td><code>TransferName</code></td><td><code>[3, name_len(u8), name_bytes, new_owner(32)]</code></td></tr>
                      <tr><td><code>4</code></td><td><code>SetReverse</code></td><td><code>[4, name_len(u8), name_bytes]</code></td></tr>
                      <tr><td><code>5</code></td><td><code>RotateAuthority</code></td><td><code>[5, new_authority(32)]</code></td></tr>
                      <tr><td><code>6</code></td><td><code>CreateSubdomain</code></td><td><code>[6, parent_len(u8), parent, sub_len(u8), sub, owner(32), target(32)]</code></td></tr>
                      <tr><td><code>7</code></td><td><code>UpdateSubdomain</code></td><td><code>[7, parent_len(u8), parent, sub_len(u8), sub, new_owner(32), new_target(32)]</code></td></tr>
                      <tr><td><code>8</code></td><td><code>SetRecord</code></td><td><code>[8, domain_kind(0=root,1=sub), record_type(0..=11), val_len(u8), val]</code></td></tr>
                      <tr><td><code>9</code></td><td><code>DeleteRecord</code></td><td><code>[9, record_type(0..=11)]</code></td></tr>
                      <tr><td><code>10</code></td><td><code>ClearReverse</code></td><td><code>[10]</code></td></tr>
                      <tr><td><code>11</code></td><td><code>ListName</code></td><td><code>[11, name_len(u8), name_bytes, price_lamports(u64), expires_at(i64)]</code></td></tr>
                      <tr><td><code>12</code></td><td><code>CancelListing</code></td><td><code>[12, name_len(u8), name_bytes]</code></td></tr>
                      <tr><td><code>13</code></td><td><code>BuyListedName</code></td><td><code>[13, name_len(u8), name_bytes, max_price_lamports(u64)]</code> (2.5% fee / 80% burned)</td></tr>
                      <tr><td><code>14</code></td><td><code>MakeOffer</code></td><td><code>[14, name_len(u8), name_bytes, price_lamports(u64), expires_at(i64)]</code> (escrowed)</td></tr>
                      <tr><td><code>15</code></td><td><code>CancelOffer</code></td><td><code>[15, name_len(u8), name_bytes]</code></td></tr>
                      <tr><td><code>16</code></td><td><code>AcceptOffer</code></td><td><code>[16, name_len(u8), name_bytes, min_price_lamports(u64)]</code> (2.5% fee / 80% burned)</td></tr>
                      <tr><td><code>17</code></td><td><code>BurnName</code></td><td><code>[17, name_len(u8), name_bytes]</code> — permanently burn a <code>.pq</code> domain record</td></tr>
                      <tr><td><code>18</code></td><td><code>TransferSubdomain</code></td><td><code>[18, parent_len(u8), parent, sub_len(u8), sub, new_owner(32)]</code></td></tr>
                      <tr><td><code>19</code></td><td><code>DeleteSubdomain</code></td><td><code>[19, parent_len(u8), parent, sub_len(u8), sub]</code></td></tr>
                      <tr><td><code>20</code></td><td><code>VerifyRecordRoa</code></td><td><code>[20, record_type:u8]</code> — cryptographic Record V2 Right-of-Association verification</td></tr>
                    </tbody>
                  </table>
                </div>
                <p><code>edge-names</code> is <code>153,592 B</code> SBPFv3 (<strong>21 instructions: Tags <code>0..=20</code></strong>).</p>
              `,
            },
            {
              slug: 'names-api',
              title: 'SNS & Marketplace REST API',
              summary: 'Resolve .pq names, fetch typed profile records, query active listings/offers, and build unsigned instructions.',
              keywords: 'names api sns resolve reverse profile listings offers marketplace',
              body: `
                <h2>Forward, reverse &amp; profile lookups</h2>
                <pre data-lang="shell">curl -s https://pqsol.xyz/api/names/resolve/alice
curl -s https://pqsol.xyz/api/names/reverse/DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN
curl -s https://pqsol.xyz/api/sns/spec
curl -s https://pqsol.xyz/api/sns/profile/alice.pq
curl -s https://pqsol.xyz/api/sns/subdomains/alice
curl -s 'https://pqsol.xyz/api/sns/reverse-batch?addresses=addr1,addr2'
curl -s 'https://pqsol.xyz/api/sns/marketplace/listings?category=all'
curl -s https://pqsol.xyz/api/sns/marketplace/offers/alice.pq</pre>
                <ul>
                  <li><code>POST /api/names/index</code> — immediately index a newly registered name (<code>{"name": "alice"}</code>).</li>
                  <li><code>GET /api/sns/subdomains/:name</code> — list subdomains registered under parent <code>.pq</code> name.</li>
                  <li><code>GET /api/sns/marketplace/listings?category=all|short|digits|letters</code> — filter active listings by category.</li>
                  <li><code>POST /api/sns/build/:action</code> — build unsigned <code>create-subdomain</code>, <code>update-subdomain</code>, <code>set-record</code>, <code>delete-record</code>, <code>clear-reverse</code>, <code>burn-name</code>, <code>transfer-subdomain</code>, <code>delete-subdomain</code>, or <code>verify-record-roa</code> instructions.</li>
                  <li><code>POST /api/sns/marketplace/build/:action</code> — build unsigned <code>list</code>, <code>cancel-listing</code>, <code>buy</code>, <code>make-offer</code>, <code>cancel-offer</code>, or <code>accept-offer</code> instructions.</li>
                </ul>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 8. PQSCAN */
    {
      id: 'pqscan',
      label: 'PQScan',
      title: 'PQScan Explorer',
      kicker: 'BLOCK EXPLORER',
      desc: 'Inspect blocks, decoded V2 transactions, and archived receipts.',
      appHref: '/explorer',
      groups: [
        {
          label: 'Explorer Guide',
          pages: [
            {
              slug: 'overview',
              title: 'Explorer URLs & Views',
              summary: 'Deep links for blocks, transactions, and addresses on PQScan.',
              keywords: 'pqscan explorer block tx address',
              body: `
                <h2>Direct URLs</h2>
                <p><a href="/explorer">PQScan</a> gives every block, transaction, and account its own clean URL so you can link straight from wallets, bots, or social posts:</p>
                <ul>
                  <li><code>/explorer</code>: Live 200ms block stream, recent transactions, and quick links to the bridge vault, burn sink, and program registry.</li>
                  <li><code>/explorer/block/:slot</code>: Slot overview, block leader, epoch, rewards, compute units, invoked programs, and transaction table.</li>
                  <li><code>/explorer/tx/:sig</code>: Decoded V0 or V2 transaction with balance changes, program logs, and client-side ML-DSA-44 verification.</li>
                  <li><code>/explorer/tokens</code>: Live token leaderboard &amp; metrics view powered by <code>GET /api/pq/tokens</code>.</li>
                  <li><code>/explorer/address/:addr</code>: Native balance, account owner, SPL token holdings, and recent signature history.</li>
                </ul>
              `,
            },
            {
              slug: 'v2-decoding',
              title: 'Client-Side V2 Verification',
              summary: 'How PQScan parses 0x82 V2 wire bytes and verifies ML-DSA-44 signatures directly in your browser.',
              keywords: 'v2 decoding byte grid ml-dsa-44 verify pqscan wireBase64',
              body: `
                <h2>Independent cryptographic proof</h2>
                <p>When you open any Transaction V2 on PQScan, the explorer fetches the raw <code>wireBase64</code> bytes rather than trusting a pre-computed "valid" flag. Right in your browser, it parses the <code>0x82</code> header, slices out the 1,312-byte public key and 2,420-byte signature, recomputes the BLAKE3 transaction ID, and runs FIPS-204 verification locally. You can even flip a single byte in the inspector to watch verification fail in real time.</p>
              `,
            },
            {
              slug: 'archive',
              title: 'Permanent Historical Archive',
              summary: 'How PQScan keeps pruned blocks and V2 receipts queryable long after validator ledger rotation.',
              keywords: 'sqlite archive pruned slot 165 pq_tx_archive permanent receipt',
              body: `
                <h2>Surviving validator ledger pruning</h2>
                <p>At ~5 blocks per second, validators prune older slots from local RocksDB to keep disk usage manageable. PQScan mirrors finalized transactions and V2 wire bytes into permanent SQLite archive tables (<code>tx_archive</code> and <code>pq_tx_archive</code>).</p>
                <p>When you query an older block or transaction (such as genesis-era V2 proof slot <code>165</code>), the explorer transparently falls back to the archive so links never break.</p>
              `,
            },
            {
              slug: 'explorer-api',
              title: 'Explorer, Metrics API & WS Firehose',
              summary: 'HTTP endpoints and /ws/explorer WebSocket firehose for blocks, transactions, PQ metrics, token holders, and the 9-protocol matrix.',
              keywords: 'explorer api recent block tx address pq tx-metrics block-metrics token-holders program-stats protocol-matrix /ws/explorer',
              body: `
                <h2>Live WebSocket block-metrics firehose (<code>${C.wsExplorer}</code>)</h2>
                <p>Connect to <code>${C.wsExplorer}</code> to receive an immediate snapshot of the latest block followed by real-time <code>{"type":"block-metrics", ...}</code> frames on every block update.</p>

                <h2>Explorer &amp; PQ telemetry REST API</h2>
                <pre data-lang="shell">curl -s https://pqsol.xyz/api/explorer/recent
curl -s https://pqsol.xyz/api/explorer/block/165
curl -s https://pqsol.xyz/api/explorer/tx/&lt;TXID_OR_SIG&gt;
curl -s https://pqsol.xyz/api/explorer/address/${C.bridgeVault}
curl -s 'https://pqsol.xyz/api/pq/recent?limit=10'
curl -s https://pqsol.xyz/api/pq/tx-metrics/&lt;TXID_OR_SIG&gt;
curl -s https://pqsol.xyz/api/pq/block-metrics/&lt;SLOT&gt;
curl -s https://pqsol.xyz/api/pq/tokens
curl -s https://pqsol.xyz/api/pq/token-holders/&lt;MINT&gt;
curl -s 'https://pqsol.xyz/api/pq/address-activity/&lt;ADDRESS&gt;?format=json'
curl -s 'https://pqsol.xyz/api/pq/address-activity/&lt;ADDRESS&gt;?format=csv'
curl -s https://pqsol.xyz/api/pq/program-stats
curl -s https://pqsol.xyz/api/pq/protocol-matrix</pre>
                <ul>
                  <li><code>/api/pq/tx-metrics/:sig</code> — wire bytes, shreds used, ML-DSA signer count, compute units, programs touched, and resolved <code>.pq</code> handles.</li>
                  <li><code>/api/pq/block-metrics/:slot</code> — aggregated V2 transaction share, total wire bytes, and ML-DSA verifications for a slot.</li>
                  <li><code>/api/pq/tokens</code> — token leaderboard &amp; metrics powering <code>/explorer/tokens</code>.</li>
                  <li><code>/api/pq/token-holders/:mint</code> — top holders and distribution metrics for any SPL mint.</li>
                  <li><code>/api/pq/address-activity/:address</code> — Token Transfers, DeFi Swaps, and full activity history (supports <code>?format=csv</code> download).</li>
                  <li><code>/api/pq/program-stats</code> — live usage statistics across all 6 Slot-0 L1 programs.</li>
                  <li><code>/api/pq/protocol-matrix</code> — canonical 9-protocol PQ parity matrix with live ELF sizes, runtimes, and V2 wire-byte proofs.</li>
                </ul>
              `,
            },
          ],
        },
      ],
    },

    /* ================================================================ 9. PQNODE */
    {
      id: 'pqnode',
      label: 'PQNode',
      title: 'PQNode',
      kicker: 'VALIDATORS & RPC NODES',
      desc: 'Run a private PQSOL RPC node or voting validator.',
      appHref: '/network',
      groups: [
        {
          label: 'Running a Node',
          pages: [
            {
              slug: 'overview',
              title: 'RPC Node vs Validator',
              summary: 'Choose between hosting a private non-voting RPC node or joining consensus as a voting validator.',
              keywords: 'pqnode validator rpc node join consensus agave 5',
              body: `
                <h2>Two node modes</h2>
                <p>Anyone can run a PQSOL node on Ubuntu 22.04 or 24.04. Pick the mode that fits what you are doing:</p>
                <ul>
                  <li><strong>Non-voting RPC node (default):</strong> Syncs full state from gossip and snapshots, exposes local HTTP (<code>:8899</code>) and WebSocket (<code>:8900</code>) RPC with no rate limits or method restrictions, and requires zero staked PQSOL.</li>
                  <li><strong>Voting validator:</strong> Participates in consensus, accepts delegations from <a href="/docs/stakepq/overview">StakePQ</a> users, and earns a share of the 70% Ecosystem Fee Loop proportional to active stake.</li>
                </ul>
              `,
            },
            {
              slug: 'join-script',
              title: '1-Command Installer (join.sh)',
              summary: 'Install pinned Agave 5, generate keys, configure systemd, and connect to PQSOL gossip in one command.',
              keywords: 'join.sh installer flags mode rpc validator ledger keys gossip-port',
              body: `
                <h2>Quick install</h2>
                <div class="docs-code-group" data-code-tabs>
                  <pre data-tab="Private RPC Node (Default)">curl -fsSL https://pqsol.xyz/join.sh | sudo bash</pre>
                  <pre data-tab="Voting Validator">curl -fsSL https://pqsol.xyz/join.sh | sudo bash -s -- --mode validator</pre>
                  <pre data-tab="Config Only (No Start)">curl -fsSL https://pqsol.xyz/join.sh | sudo bash -s -- --no-start</pre>
                </div>

                <h2>Installer flags</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Flag</th><th>Default</th><th>What it sets</th></tr></thead>
                    <tbody>
                      <tr><td><code>--mode rpc|validator</code></td><td><code>rpc</code></td><td>Non-voting RPC node or voting validator.</td></tr>
                      <tr><td><code>--ledger &lt;dir&gt;</code></td><td><code>/var/lib/pqsol/ledger</code></td><td>Directory for ledger state and snapshots.</td></tr>
                      <tr><td><code>--keys &lt;dir&gt;</code></td><td><code>/var/lib/pqsol/keys</code></td><td>Directory for validator identity and vote keypairs.</td></tr>
                      <tr><td><code>--gossip-port &lt;port&gt;</code></td><td><code>8201</code></td><td>Gossip port (dynamic TPU/Turbine range uses <code>port+1..port+99</code>).</td></tr>
                      <tr><td><code>--rpc-port &lt;port&gt;</code></td><td><code>8899</code></td><td>Local HTTP RPC port (WebSocket binds <code>rpc-port+1</code>).</td></tr>
                      <tr><td><code>--no-start</code></td><td>off</td><td>Generate keys and systemd unit without enabling or starting the service.</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'hardware-network',
              title: 'Hardware & Firewall',
              summary: 'Server sizing and exact TCP/UDP ports to open before starting your node.',
              keywords: 'hardware requirements cpu ram nvme ports firewall 8201 8202 8300',
              body: `
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Requirement</th><th>Recommended Minimum</th></tr></thead>
                    <tbody>
                      <tr><td>Operating system</td><td>Ubuntu 22.04 or 24.04 LTS (<code>x86_64</code> or <code>aarch64</code>)</td></tr>
                      <tr><td>CPU</td><td>12+ cores (higher single-thread clock speed helps 200ms replay)</td></tr>
                      <tr><td>Memory</td><td>32+ GiB RAM</td></tr>
                      <tr><td>Storage</td><td>200+ GiB NVMe SSD</td></tr>
                      <tr><td>Public inbound ports</td><td><code>8201/tcp+udp</code> (gossip) and <code>8202–8300/udp</code> (TPU, Turbine, Repair)</td></tr>
                      <tr><td>Local-only ports</td><td>Keep <code>8899</code> (RPC) and <code>8900</code> (WebSocket) bound to <code>127.0.0.1</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'validator-flags',
              title: 'Manual Build & Flags',
              summary: 'Exact Agave 5 commit, genesis hash, shred version, and CLI flags for custom deployments.',
              keywords: 'agave-validator flags entrypoint known-validator expected-genesis-hash shred-version commit',
              body: `
                <h2>Network build constants</h2>
                <p>If you prefer compiling manually instead of using <code>join.sh</code>, build <code>agave-validator</code> from our open-source fork <a href="https://github.com/socialitehermit/pqsol-agave/commit/${C.agaveCommit}" target="_blank" rel="noopener"><code>socialitehermit/pqsol-agave@${C.agaveCommit}</code></a> (Agave <code>5.0.0-alpha.2</code> + SIMD-0772 ML-DSA-44 consensus finality gate) and verify these parameters:</p>
                <ul>
                  <li><strong>Gossip entrypoint:</strong> <code data-live="entrypoint">${C.entrypoint}</code></li>
                  <li><strong>Known bootstrap validator:</strong> <code data-live="knownValidator">${C.knownVal}</code></li>
                  <li><strong>Expected genesis hash:</strong> <code data-live="genesis">${C.genesis}</code></li>
                  <li><strong>Expected shred version:</strong> <code data-live="shred">${C.shred}</code></li>
                  <li><strong>PQ finality env vars:</strong> <code>PQSOL_PQ_FINALITY=1 PQSOL_PQ_FINALITY_THRESHOLD_BPS=6667</code></li>
                </ul>

                <div class="docs-code-group" data-code-tabs>
                  <pre data-tab="Non-Voting RPC Node" id="docsRpcNodeCmd">agave-validator \\
  --identity /var/lib/pqsol/keys/validator-keypair.json \\
  --ledger /var/lib/pqsol/ledger \\
  --entrypoint ${C.entrypoint} \\
  --known-validator ${C.knownVal} \\
  --expected-genesis-hash ${C.genesis} \\
  --expected-shred-version ${C.shred} \\
  --no-voting \\
  --gossip-port 8201 \\
  --dynamic-port-range 8202-8300 \\
  --rpc-bind-address 127.0.0.1 \\
  --rpc-port 8899 \\
  --private-rpc \\
  --full-rpc-api \\
  --limit-ledger-size 50000000 \\
  --no-xdp</pre>
                  <pre data-tab="Voting Validator" id="docsValidatorCmd">agave-validator \\
  --identity /var/lib/pqsol/keys/validator-keypair.json \\
  --vote-account /var/lib/pqsol/keys/vote-account-keypair.json \\
  --ledger /var/lib/pqsol/ledger \\
  --entrypoint ${C.entrypoint} \\
  --known-validator ${C.knownVal} \\
  --expected-genesis-hash ${C.genesis} \\
  --expected-shred-version ${C.shred} \\
  --gossip-port 8201 \\
  --dynamic-port-range 8202-8300 \\
  --rpc-bind-address 127.0.0.1 \\
  --rpc-port 8899 \\
  --private-rpc \\
  --full-rpc-api \\
  --limit-ledger-size 50000000 \\
  --no-xdp</pre>
                </div>
              `,
            },
            {
              slug: 'operations',
              title: 'Operations & Monitoring',
              summary: 'Check systemd logs, verify slot catchup, and inspect gossip peers.',
              keywords: 'systemd journalctl catchup snapshots prune monitoring health',
              body: `
                <h2>Day-2 commands</h2>
                <pre data-lang="shell">sudo systemctl status pqsol-node
sudo journalctl -u pqsol-node -f --no-pager

# Confirm your node has caught up to the tip of the chain
solana catchup /var/lib/pqsol/keys/validator-keypair.json --url http://127.0.0.1:8899

# Inspect connected gossip peers and shred version
solana gossip --url http://127.0.0.1:8899</pre>
                <p>Initial snapshots (<code>https://pqsol.xyz/snapshot.tar.bz2</code>) and genesis archives (<code>https://pqsol.xyz/genesis.tar.bz2</code>) are served automatically by the bootstrap validator during startup.</p>
              `,
            },
          ],
        },
      ],
    }
  );
})();
