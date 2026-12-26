/* PQSOL Developer Docs — Dedicated documentation tabs for all 9 ecosystem apps (100% source-verified). */
(() => {
  window.PQSOL_DOCS_TABS = window.PQSOL_DOCS_TABS || [];

  const C = {
    rpc: 'https://pqsol.xyz/rpc',
    genesis: '5CBW3bqeDjRyN49hdLoCycZGhUgTRcwBw3PZgkmd1yCF',
    shred: '5209',
    agaveCommit: '5405d4ec0fa881ade66c0d1fa3a4273300b04924',
    agaveRepo: 'https://github.com/socialitehermit/pqsol-agave',
    entrypoint: 'pqsol.xyz:8201',
    knownVal: 'CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb',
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
    stakingPool: 'DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN',
    grantsWallet: '9SmCyd1TBA7ysXCVi3BCdwM2CDHaUitGZjkTpvHPtrYQ',
    foundationWallet: '1479c5ep2ycYTZmHRcUEosLn6Lzpg2J24HPhg2tdYcS',
    bootstrapVote: 'g4Jd7B3a1gDtRuFbYytEPngwdS7Ryva9VwtUygXToRR',
    bootstrapStake: 'GARkdxhaeFwwFdx6bYM1LLGSkB4ydbrN7YSK9Fwvf9F9',
  };

  window.PQSOL_DOCS_TABS.push(
    /* ================================================================ 1. LATTICE WALLET */
    {
      id: 'lattice-wallet',
      label: 'Lattice Wallet',
      title: 'Lattice Wallet',
      kicker: 'SELF-CUSTODY WALLET',
      desc: 'Browser-native FIPS-204 ML-DSA-44 keystore encrypted with PBKDF2-SHA256 + AES-256-GCM, plus Wallet Standard support.',
      appHref: '/wallet',
      groups: [
        {
          label: 'Custody & Cryptography',
          pages: [
            {
              slug: 'overview',
              title: 'Architecture & Threat Model',
              summary: 'Client-side ML-DSA-44 custody with zero server key access, tab-scoped unlock sessions, and external Wallet Standard signing.',
              pills: ['ML-DSA-44', 'AES-256-GCM', 'Zero Server Custody'],
              keywords: 'lattice wallet signet self custody browser encrypted keypair security',
              body: `
                <h2>Custody Model</h2>
                <p><strong>Lattice Wallet</strong> (<a href="/wallet">/wallet</a>) is PQSOL's non-custodial browser wallet supporting native <strong>FIPS-204 ML-DSA-44</strong> keypairs (Transaction V2) alongside external Solana Wallet Standard wallets (Phantom, Solflare).</p>
                <ul>
                  <li><strong>Keys never leave your device:</strong> Key generation, encryption, decryption, and ML-DSA-44 signing run 100% client-side in WebCrypto and <code>pq-bundle.js</code>. No seed or passphrase is ever transmitted over HTTP or WebSocket.</li>
                  <li><strong>Persistent encrypted rest storage:</strong> Only the encrypted ciphertext record (<code>edgenet:self:v1</code>) is written to <code>localStorage</code>.</li>
                  <li><strong>Tab-scoped unlocked session:</strong> While unlocked, the active session secret stays isolated inside <code>sessionStorage</code> (<code>edgenet:self:session:v1</code>) and is wiped immediately on Lock, wallet switch, or tab close.</li>
                </ul>
                <div class="docs-callout is-warn">
                  <strong>Back Up Your Seed Before Clearing Browser Data</strong>
                  Because no server holds your keypair, clearing site storage permanently deletes your local encrypted record. Always export your <code>v: 2</code> JSON backup or <code>ml-dsa-44:&lt;seedHex&gt;</code> recovery string before funding an address.
                </div>
              `,
            },
            {
              slug: 'key-derivation',
              title: 'ML-DSA-44 Key & PDA Derivation',
              summary: 'Deterministic 32-byte seed expansion into 1,312-byte ML-DSA-44 public keys and System-Program PDA addresses.',
              pills: ['32-Byte Seed', '1,312 B Pubkey', '2,560 B Secret', 'PDA Address'],
              keywords: 'key derivation xi sha256 typed-signer pda ml-dsa-44 keygen',
              body: `
                <h2>Deterministic Derivation Pipeline</h2>
                <p>Lattice Wallet uses the exact SIMD-0759 key derivation standard shared with <code>@pqsol/sdk</code> and Agave 5:</p>
                <pre data-lang="javascript · deterministic ML-DSA-44 keygen">// Input: 32-byte cryptographically random seed (WebCrypto getRandomValues)
const domain = new TextEncoder().encode('solana-ml-dsa-44-key-derive-v1');
const xi = sha256(concatBytes(domain, seed32));

// FIPS-204 ML-DSA-44 KeyGen_internal(xi)
const { publicKey, secretKey } = ml_dsa44.keygen(xi);
// publicKey: 1,312 bytes | secretKey: 2,560 bytes

// Canonical 32-byte on-chain address + bump
const [address, bump] = PublicKey.findProgramAddressSync(
  [new TextEncoder().encode('typed-signer'), Uint8Array.of(0x01), sha256(publicKey)],
  SystemProgram.programId
);</pre>
                <h2>Export &amp; Recovery Formats</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Format</th><th>Structure</th><th>Use Case</th></tr></thead>
                    <tbody>
                      <tr><td>Prefixed Seed String</td><td><code>ml-dsa-44:&lt;64-hex-chars&gt;</code></td><td>Compact text backup &amp; 1-paste re-import</td></tr>
                      <tr><td>V2 Keypair JSON</td><td><code>{"v":2,"scheme":"ml-dsa-44","address":"...","seedHex":"...","publicKeyHex":"..."}</code></td><td>Archival backup &amp; CLI/SDK interoperability</td></tr>
                      <tr><td>Legacy Ed25519</td><td>64-byte JSON array or Base58 secret</td><td>Supported for legacy import &amp; Q-day migration</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'keystore',
              title: 'Encrypted Keystore Schema',
              summary: 'PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM envelope stored in localStorage.',
              pills: ['PBKDF2 600k', 'AES-256-GCM', 'NFKC Passphrase'],
              keywords: 'keystore pbkdf2 600000 aes-256-gcm localstorage ciphertext iv salt',
              body: `
                <h2>WebCrypto Encryption Parameters</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Parameter</th><th>Value</th></tr></thead>
                    <tbody>
                      <tr><td>KDF</td><td><code>PBKDF2-SHA256</code></td></tr>
                      <tr><td>Default Iterations</td><td><code>600,000</code> (clamped valid range: <code>100,000</code> – <code>5,000,000</code>)</td></tr>
                      <tr><td>Passphrase Normalization</td><td>Unicode <code>NFKC</code>, minimum length <code>8</code> characters</td></tr>
                      <tr><td>Salt / IV</td><td><code>16-byte</code> random salt · <code>12-byte</code> random AES-GCM IV</td></tr>
                      <tr><td>Cipher</td><td><code>AES-256-GCM</code> (authenticated encryption)</td></tr>
                      <tr><td>Plaintext Payload (v2)</td><td>UTF-8 JSON <code>{"v":2,"scheme":"ml-dsa-44","seedHex":"..."}</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Stored Record Format (<code>edgenet:self:v1</code>)</h2>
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
  "ciphertext": "&lt;base64 AES-256-GCM output + auth tag&gt;",
  "createdAt": "2026-12-26T00:00:00.000Z"
}</pre>
              `,
            },
            {
              slug: 'wallet-standard',
              title: 'Wallet Standard & External Signers',
              summary: 'How Phantom and Solflare sign PQSOL transactions safely via solana:signTransaction without misrouting to Solana Mainnet.',
              pills: ['Wallet Standard', 'solana:signTransaction', 'Phantom / Solflare'],
              keywords: 'wallet standard phantom solflare signTransaction signAndSendTransaction dual key',
              body: `
                <h2>Why PQSOL Uses <code>solana:signTransaction</code> Only</h2>
                <p>Browser wallets like Phantom and Solflare default to broadcasting <code>signAndSendTransaction</code> payloads to Solana Mainnet. Lattice Wallet strictly calls <code>solana:signTransaction</code> to obtain the raw signed bytes, then broadcasts directly to <code>${C.rpc}</code>.</p>
                <ul>
                  <li>Keep the same account selected when bridging between Solana Mainnet and PQSOL.</li>
                  <li>External Ed25519 wallets can transact on LocusPad, BasisDEX, Latch, PQNS, and StakePQ, or sign the classical side of a <a href="/docs/core/dual-key-migration">Dual-Key Q-Day Sweep</a> into an ML-DSA-44 address.</li>
                </ul>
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
      title: 'TorusBridge (1:1)',
      kicker: 'CROSS-CHAIN BRIDGE',
      desc: '1:1 Solana Mainnet SPL ↔ PQSOL native gas bridge with L1 SBPFv3 replay protection and a Solana Mainnet 2-of-2 XMSS-SHA256 PQ Vault.',
      appHref: '/bridge',
      groups: [
        {
          label: 'Bridge Architecture',
          pages: [
            {
              slug: 'overview',
              title: '1:1 Architecture & Decimal Math',
              summary: 'Exact integer 1:1 conversion between 6-decimal Solana Mainnet SPL $PQSOL and 9-decimal native L1 lamports.',
              pills: ['1:1 Peg', '6 ↔ 9 Decimals', '1B Genesis Vault'],
              keywords: 'torusbridge span 1:1 bridge decimals lamports spl vault peg',
              body: `
                <h2>1:1 Reserve Backing</h2>
                <p><strong>TorusBridge</strong> (<a href="/bridge">/bridge</a>) moves <code>$PQSOL</code> 1:1 between Solana Mainnet (SPL mint <code>${C.mainnetMint}</code>, 6 decimals) and PQSOL L1 (native gas coin, 9 decimals). At Slot 0, all <code>1,000,000,000 $PQSOL</code> were seeded into the System-owned <code>BridgeVault</code> PDA (<code>${C.bridgeVault}</code>).</p>
                <ul>
                  <li><strong>Deposit (Mainnet → PQSOL):</strong> You lock SPL <code>$PQSOL</code> into the Mainnet XMSS vault ATA (<code>${C.mainnetVaultAta}</code>) with Memo <code>edge:1:&lt;pqsolRecipient&gt;</code>. Once confirmed, the 2-of-2 ML-DSA-44 relayer/co-signer calls <code>edge-bridge::ReleaseToEdgenet</code> to release identical native <code>$PQSOL</code>.</li>
                  <li><strong>Return (PQSOL → Mainnet):</strong> You call <code>edge-bridge::ReturnToMainnet</code> on PQSOL L1, returning native <code>$PQSOL</code> to <code>BridgeVault</code>. Both signers then submit 2-of-2 <strong>XMSS-SHA256</strong> signatures to <code>edge-mainnet-vault</code> on Solana Mainnet to unlock your SPL <code>$PQSOL</code>.</li>
                </ul>

                <h2>Exact Integer Decimal Conversion</h2>
                <pre data-lang="javascript · exact integer bridge math">// 1 raw SPL unit (10^-6 PQSOL) === 1,000 native lamports (10^-9 PQSOL)
const lamports = splRaw * 1000n;
const splRaw   = lamports / 1000n; // MUST satisfy: lamports % 1000n === 0n

// Enforced protocol minimums:
// Min deposit: 1,000 SPL raw = 1,000,000 lamports (0.001 PQSOL)
// Min return:  10,000,000,000 lamports (10 PQSOL)</pre>
              `,
            },
            {
              slug: 'edge-bridge',
              title: 'L1 Program: edge-bridge',
              summary: 'Complete SBPFv3 specification for edge-bridge: PDAs, BridgeConfig (147 B), ProcessedDeposit (56 B), and Instructions Tags 0–3.',
              pills: ['SBPFv3', 'edge-bridge', '4 Instructions', 'Replay PDAs'],
              keywords: 'edge-bridge BridgeConfig ProcessedDeposit ReleaseToEdgenet ReturnToMainnet PDAs',
              body: `
                <h2>Program &amp; PDAs</h2>
                <p>Program ID: <code>${C.bridgeProg}</code></p>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>PDA</th><th>Seeds</th><th>Owner / Size</th><th>Deployed Address</th></tr></thead>
                    <tbody>
                      <tr><td><code>BridgeConfig</code></td><td><code>[b"edge-bridge-config"]</code></td><td><code>edge-bridge</code> · 147 B</td><td><code>${C.bridgeConfig}</code></td></tr>
                      <tr><td><code>BridgeVault</code></td><td><code>[b"edge-bridge-vault"]</code></td><td><code>SystemProgram</code> · 0 B</td><td><code>${C.bridgeVault}</code></td></tr>
                      <tr><td><code>ProcessedDeposit</code></td><td><code>[b"deposit", sha256(mainnet_sig)]</code></td><td><code>edge-bridge</code> · 56 B</td><td>Per deposit</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Binary Account Layouts (Little-Endian)</h2>
                <h3><code>BridgeConfig</code> (147 bytes · Discriminator <code>EDGBRG01</code>)</h3>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Offset</th><th>Field</th><th>Type</th></tr></thead>
                    <tbody>
                      <tr><td><code>0..8</code></td><td><code>discriminator</code></td><td><code>[u8; 8] = b"EDGBRG01"</code></td></tr>
                      <tr><td><code>8..40</code></td><td><code>authority</code></td><td><code>Pubkey</code> (ML-DSA-44 L1 authority)</td></tr>
                      <tr><td><code>40..72</code></td><td><code>cosigner</code></td><td><code>Pubkey</code> (ML-DSA-44 L1 co-signer)</td></tr>
                      <tr><td><code>72..104</code></td><td><code>mainnet_mint</code></td><td><code>Pubkey</code></td></tr>
                      <tr><td><code>104..112</code></td><td><code>max_release_lamports</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>112..120</code></td><td><code>max_return_lamports</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>120..128</code></td><td><code>total_released</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>128..136</code></td><td><code>total_returned</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>136..144</code></td><td><code>release_count</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>144..147</code></td><td><code>paused, config_bump, vault_bump</code></td><td><code>u8, u8, u8</code></td></tr>
                    </tbody>
                  </table>
                </div>

                <h3><code>ProcessedDeposit</code> (56 bytes · Discriminator <code>EDGDEP01</code>)</h3>
                <p><code>[0..8] b"EDGDEP01"</code> · <code>[8..40] deposit_id ([u8; 32])</code> · <code>[40..48] amount_lamports (u64)</code> · <code>[48..56] processed_slot (u64)</code>.</p>

                <h2>Instructions (Tag Byte 0–3)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th><th>Required Accounts &amp; Logs</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>InitBridge</code></td><td><code>[0, mainnet_mint(32), max_release(u64), max_return(u64)]</code> (49 B)</td><td><code>authority(s,w), cosigner(s), config_pda(w), vault_pda, system</code></td></tr>
                      <tr><td><code>1</code></td><td><code>ReleaseToEdgenet</code></td><td><code>[1, deposit_id(32), amount_lamports(u64)]</code> (41 B)</td><td><code>authority(s,w), cosigner(s), config(w), vault(w), processed_deposit(w), recipient(w), system</code><br />Log: <code>EDGE_RELEASE:&lt;recipient&gt;:&lt;lamports&gt;:&lt;spl_raw&gt;</code></td></tr>
                      <tr><td><code>2</code></td><td><code>ReturnToMainnet</code></td><td><code>[2, amount_lamports(u64), mainnet_recipient(32)]</code> (41 B)</td><td><code>user(s,w), config(w), vault(w), system</code><br />Log: <code>EDGE_RETURN:&lt;user&gt;:&lt;mainnet_recipient&gt;:&lt;lamports&gt;:&lt;spl_raw&gt;</code></td></tr>
                      <tr><td><code>3</code></td><td><code>UpdateConfig</code></td><td><code>[3, paused(u8), max_release(u64), max_return(u64), mainnet_mint(32)]</code> (50 B)</td><td><code>authority(s), cosigner(s), config(w)</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'mainnet-xmss',
              title: 'Mainnet XMSS-SHA256 Vault',
              summary: 'Immutable Solana Mainnet 2-of-2 Post-Quantum PDA Vault verifying two full 256-bit XMSS-SHA256 signatures on-chain via sol_sha256.',
              pills: ['Solana Mainnet', 'XMSS-SHA256', 'Zero Ed25519 Custody', 'WOTS+ w=16'],
              keywords: 'edge-mainnet-vault xmss sha256 wots merkle root UnlockProposal VaultConfig ProcessedReturn 6400',
              body: `
                <h2>Zero Ed25519 Custody on Solana Mainnet</h2>
                <p>Even on Solana Mainnet (which natively uses Ed25519), TorusBridge locks SPL <code>$PQSOL</code> inside an ATA (<code>${C.mainnetVaultAta}</code>) owned strictly by a PDA (<code>${C.mainnetVaultAuth}</code>) of <strong><code>edge-mainnet-vault</code></strong> (<code>${C.mainnetVaultProg}</code>). The Solana Mainnet Ed25519 transaction payer is purely an unprivileged gas relayer with zero custody authority.</p>
                <p>Unlocking tokens requires on-chain verification of <strong>two independent 256-bit XMSS-SHA256 signatures</strong> (<code>WOTS+ w=16, L=67</code>, Height-10 Merkle tree = 1,024 one-time leaves per root epoch, plus atomic 2-of-2 <code>ExecuteRotateRoots</code> for unlimited lifetime).</p>

                <h2>Account Layouts &amp; PDAs</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account</th><th>PDA Seeds</th><th>Disc / Size</th><th>Purpose</th></tr></thead>
                    <tbody>
                      <tr><td><code>VaultConfig</code></td><td><code>[b"pq-vault-config"]</code></td><td><code>PQMVLT01</code> · 491 B</td><td>Stores <code>root_a</code>, <code>seed_a</code>, <code>root_b</code>, <code>seed_b</code>, two 1,024-bit used-leaf bitmaps, epoch, unlock limits</td></tr>
                      <tr><td><code>VaultAuthority</code></td><td><code>[b"pq-vault-authority"]</code></td><td>PDA signer</td><td>Exclusive owner of the Mainnet SPL vault ATA</td></tr>
                      <tr><td><code>UnlockProposal</code></td><td><code>[b"pq-proposal", payer, proposal_id]</code></td><td><code>PQMPRP01</code> · 5,147 B</td><td>Staging buffer for chunked upload of two <code>2,468 B</code> XMSS signatures</td></tr>
                      <tr><td><code>ProcessedReturn</code></td><td><code>[b"pq-processed", return_tx_id]</code></td><td><code>PQMDON01</code> · 80 B</td><td>Permanent replay protection per PQSOL return txid</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Instructions (Tags 0–5)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>InitVault</code></td><td><code>[0, root_a(32), seed_a(32), root_b(32), seed_b(32), max_unlock_raw(u64), mint_decimals(u8)]</code></td></tr>
                      <tr><td><code>1</code></td><td><code>OpenProposal</code></td><td><code>[1, proposal_id(32), kind(u8: 1=Unlock, 2=Rotate), payload_len(u8), payload]</code></td></tr>
                      <tr><td><code>2</code></td><td><code>WriteSig</code></td><td><code>[2, signer_slot(0=A, 1=B), offset(u16 LE), chunk_bytes]</code></td></tr>
                      <tr><td><code>3</code></td><td><code>ExecuteUnlock</code></td><td><code>[3]</code> — verifies both 2,468 B XMSS sigs over <code>PQSOL_MAINNET_UNLOCK_V1</code> digest, marks leaves used, unlocks SPL</td></tr>
                      <tr><td><code>4</code></td><td><code>ExecuteRotateRoots</code></td><td><code>[4]</code> — verifies both XMSS sigs over <code>PQSOL_MAINNET_ROTATE_V1</code>, atomically rotates roots &amp; clears bitmaps</td></tr>
                      <tr><td><code>5</code></td><td><code>CloseProposal</code></td><td><code>[5]</code> — reclaims rent from staging proposal account</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2>Custom Program Error Codes (<code>VaultError</code>)</h2>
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
              title: 'Bridge REST API & Flow',
              summary: 'Step-by-step HTTP API for preparing Mainnet deposits, redeeming L1 $PQSOL, and executing Mainnet returns.',
              pills: ['REST API', '30 req/min', 'Memo edge:1:'],
              keywords: 'bridge api prepare-deposit redeem return history memo',
              body: `
                <h2>1. Prepare &amp; Redeem a Mainnet Deposit</h2>
                <pre data-lang="javascript · deposit flow">// Step 1: Request unsigned Mainnet SPL transferChecked + Memo("edge:1:<recipient>")
const prep = await fetch('https://pqsol.xyz/api/bridge/prepare-deposit', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    mainnetSender: '&lt;YOUR_MAINNET_PUBKEY&gt;',
    pqsolRecipient: '&lt;YOUR_PQSOL_ML_DSA_44_OR_ED25519_ADDRESS&gt;',
    amountPqsol: '100',
  }),
}).then((r) => r.json());

// Step 2: Sign prep.transactionBase64 on Solana Mainnet and broadcast -> lockTxSig

// Step 3: Trigger 2-of-2 L1 ReleaseToEdgenet
const redeemed = await fetch('https://pqsol.xyz/api/bridge/redeem', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ lockTxSig, pqsolRecipient }),
}).then((r) => r.json());</pre>

                <h2>2. Return Native $PQSOL to Solana Mainnet</h2>
                <pre data-lang="javascript · @pqsol/sdk return flow">import { PqsolClient, buildReturnToMainnetInstruction, buildSignedV2Transaction } from '@pqsol/sdk';

const ix = buildReturnToMainnetInstruction({
  user: keypair.addressBase58,
  amountLamports: 100_000_000_000n, // 100 PQSOL (must be >= 10 PQSOL & divisible by 1000)
  mainnetRecipient: '&lt;MAINNET_SOLANA_WALLET&gt;',
});
// Broadcast V2 tx -> returnTxSig, then notify relayer:
await fetch('https://pqsol.xyz/api/bridge/return', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ returnTxSig }),
});</pre>
              `,
            },
            {
              slug: 'security',
              title: 'Security & 2-of-2 Quorum',
              summary: 'Post-quantum 2-of-2 signing architecture, replay PDAs, and independent co-signer verification.',
              pills: ['2-of-2 ML-DSA-44', '2-of-2 XMSS', 'Replay PDAs'],
              keywords: 'bridge security quorum cosigner authority replay protection audit',
              body: `
                <h2>End-to-End Post-Quantum Custody</h2>
                <ul>
                  <li><strong>PQSOL L1 side:</strong> Controlled by 2-of-2 ML-DSA-44 signers — Authority <code>${C.l1Auth}</code> and independent Co-signer <code>${C.l1Cosigner}</code>. Neither key can release funds alone.</li>
                  <li><strong>Solana Mainnet side:</strong> Controlled by 2-of-2 XMSS-SHA256 Merkle roots — Root A <code>${C.xmssRootA.slice(0, 16)}…</code> and Root B <code>${C.xmssRootB.slice(0, 16)}…</code>. One-time leaf bitmaps prevent signature reuse on-chain.</li>
                  <li><strong>Replay protection on both chains:</strong> Every deposit creates an immutable <code>ProcessedDeposit</code> PDA on PQSOL; every return creates an immutable <code>ProcessedReturn</code> PDA on Solana Mainnet.</li>
                  <li><strong>Fail-closed verification:</strong> Both the operator and the co-signer independently query RPC finality, parse transfer amounts/mints/memos, and refuse any mismatch before signing.</li>
                </ul>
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
      desc: 'Single-transaction fair-launch token creation on edge-amm: fixed 1B supply, permanently revoked mint authority, and automatic 500k $PQSOL graduation.',
      appHref: '/launchpad',
      groups: [
        {
          label: 'Launchpad Protocol',
          pages: [
            {
              slug: 'overview',
              title: 'Fair-Launch Token Lifecycle',
              summary: 'Atomic mint creation, 1B fixed supply, revoked mint authority, 1,000 $PQSOL launch fee (80% burned), and 500k graduation.',
              pills: ['edge-amm', '1B Fixed Supply', '80% Burned', '500k Graduation'],
              keywords: 'locuspad flint launchpad token launch 1000 pqsol burn mint authority revoked',
              body: `
                <h2>One-Transaction Atomic Launch</h2>
                <p><strong>LocusPad</strong> (<a href="/launchpad">/launchpad</a>) launches native SPL tokens paired with <code>$PQSOL</code> via <code>edge-amm</code> (<code>${C.ammProg}</code>). Every launch enforces identical fair-launch invariants on-chain:</p>
                <ul>
                  <li><strong>Fixed 1,000,000,000 supply (6 decimals):</strong> Minted directly into the pool's <code>TokenVault</code> PDA.</li>
                  <li><strong>Permanently revoked mint authority:</strong> In the same instruction, <code>edge-amm</code> executes <code>SetAuthority(MintTokens, None)</code>. Nobody can ever mint additional supply.</li>
                  <li><strong>Launch fee:</strong> <code>1,000 $PQSOL</code> (<code>1,000,000,000,000</code> lamports) — split <strong>80% (800 $PQSOL)</strong> to the permanent <code>BurnSink</code> PDA and <strong>20% (200 $PQSOL)</strong> to Protocol <code>Treasury</code>.</li>
                  <li><strong>Optional atomic initial buy:</strong> Creators can purchase an initial allocation in the exact same transaction with zero slippage frontrunning.</li>
                </ul>
              `,
            },
            {
              slug: 'create-market',
              title: 'CreateMarket Instruction Spec',
              summary: 'Exact binary instruction layout and all 12 accounts required by edge-amm Tag 1 (CreateMarket).',
              pills: ['Tag 1', '12 Accounts', 'SBPFv3'],
              keywords: 'CreateMarket tag 1 accounts instruction layout edge-amm',
              body: `
                <h2>Instruction Data (Tag <code>1</code>)</h2>
                <pre data-lang="layout · little-endian">[1u8,
  name_len(u8, max 32),   name_bytes[name_len],
  symbol_len(u8, max 10), symbol_bytes[symbol_len],
  uri_len(u8, max 128),   uri_bytes[uri_len],
  initial_buy_edge_lamports(u64 LE),
  min_tokens_out(u64 LE)]</pre>

                <h2>Required Accounts (12)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>#</th><th>Account</th><th>Flags</th><th>Notes</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>creator</code></td><td>Signer, Writable</td><td>Pays rent, 1,000 $PQSOL fee, and optional initial buy</td></tr>
                      <tr><td><code>1</code></td><td><code>config_pda</code></td><td>Writable</td><td><code>[b"amm-config"]</code> → <code>${C.ammConfig}</code></td></tr>
                      <tr><td><code>2</code></td><td><code>burn_sink_pda</code></td><td>Writable</td><td><code>[b"amm-burn-sink"]</code> → <code>${C.burnSink}</code></td></tr>
                      <tr><td><code>3</code></td><td><code>treasury_pda</code></td><td>Writable</td><td><code>[b"amm-treasury"]</code> → <code>${C.treasury}</code></td></tr>
                      <tr><td><code>4</code></td><td><code>mint</code></td><td>Signer, Writable</td><td>Fresh uninitialized keypair</td></tr>
                      <tr><td><code>5</code></td><td><code>pool_pda</code></td><td>Writable</td><td><code>[b"pool", mint]</code></td></tr>
                      <tr><td><code>6</code></td><td><code>edge_vault_pda</code></td><td>Writable</td><td><code>[b"edge-vault", mint]</code></td></tr>
                      <tr><td><code>7</code></td><td><code>token_vault_pda</code></td><td>Writable</td><td><code>[b"token-vault", mint]</code></td></tr>
                      <tr><td><code>8</code></td><td><code>creator_ata</code></td><td>Writable</td><td>Required if <code>initial_buy &gt; 0</code> (off-curve ATA allowed)</td></tr>
                      <tr><td><code>9</code></td><td><code>token_program</code></td><td>Readonly</td><td><code>TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA</code></td></tr>
                      <tr><td><code>10</code></td><td><code>system_program</code></td><td>Readonly</td><td><code>11111111111111111111111111111111</code></td></tr>
                      <tr><td><code>11</code></td><td><code>rent_sysvar</code></td><td>Readonly</td><td><code>SysvarRent111111111111111111111111111111111</code></td></tr>
                    </tbody>
                  </table>
                </div>
                <p>Emits log: <code>EDGE_MARKET_CREATE:&lt;mint_b58&gt;:&lt;creator_b58&gt;:&lt;symbol&gt;</code>.</p>
              `,
            },
            {
              slug: 'bonding-curve',
              title: 'Bonding Curve & 500k Graduation',
              summary: 'Virtual reserve initialization, constant-product pricing, and seamless automatic graduation to a locked BasisDEX AMM.',
              pills: ['500,000 $PQSOL', 'Zero Migration', 'Locked Liquidity'],
              keywords: 'bonding curve virtual reserves graduation 500000 amm locked liquidity',
              body: `
                <h2>Initial Curve Reserves</h2>
                <ul>
                  <li><code>virtual_token_reserves = 1,073,000,000,000,000</code> (1.073B × 10<sup>6</sup>)</li>
                  <li><code>real_token_reserves    = 1,000,000,000,000,000</code> (1.000B × 10<sup>6</sup>)</li>
                  <li><code>virtual_edge_reserves  = config.virtual_edge_lamports</code> (live config: <code>176,437 $PQSOL</code>)</li>
                  <li><code>real_edge_reserves     = 0</code></li>
                </ul>

                <h2>Automatic Graduation</h2>
                <p>While <code>pool.graduated == 0</code>, trades price against <code>(virtual_edge_reserves, virtual_token_reserves)</code>. The instant a buy pushes <code>real_edge_reserves &gt;= 500,000 $PQSOL</code> (<code>500,000,000,000,000</code> lamports), <code>edge-amm</code> atomically flips <code>pool.graduated = 1</code>, records <code>graduated_slot</code>, and logs <code>EDGE_GRADUATE:&lt;mint&gt;:&lt;real_edge&gt;:&lt;real_token&gt;</code>.</p>
                <p>After graduation, trading continues in the exact same pool using real reserves <code>(real_edge_reserves, real_token_reserves)</code>. Because <code>edge-amm</code> has no LP withdrawal instruction, liquidity is permanently locked on-chain.</p>
              `,
            },
            {
              slug: 'metadata',
              title: 'Metadata Upload & SDK Launch',
              summary: 'Register square WebP token artwork via POST /api/markets/metadata and launch programmatically with @pqsol/sdk.',
              pills: ['WebP <= 75 KiB', 'Immutable Cache', '@pqsol/sdk'],
              keywords: 'metadata image webp upload post api markets metadata sdk launch',
              body: `
                <h2>1. Upload Token Metadata &amp; Artwork</h2>
                <pre data-lang="javascript · POST /api/markets/metadata">const meta = await fetch('https://pqsol.xyz/api/markets/metadata', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'Lattice Token',
    symbol: 'LAT',
    description: 'Post-quantum native asset on PQSOL',
    imageDataUri: 'data:image/webp;base64,...', // square WebP <= 75 KiB
  }),
}).then((r) => r.json());
// Returns { id, uri: "https://pqsol.xyz/api/metadata/<id>.json", imageUrl }</pre>

                <h2>2. Launch via <code>@pqsol/sdk</code></h2>
                <pre data-lang="javascript · @pqsol/sdk">import { Keypair } from '@solana/web3.js';
import { PqsolClient, buildCreateMarketInstruction, buildSignedV2Transaction } from '@pqsol/sdk';

const mintKp = Keypair.generate();
const ix = buildCreateMarketInstruction({
  creator: pqKeypair.addressBase58,
  mint: mintKp.publicKey.toBase58(),
  name: 'Lattice Token',
  symbol: 'LAT',
  uri: meta.uri,
  initialBuyEdgeLamports: 0n,
  minTokensOut: 0n,
});
// Sign with both pqKeypair (ML-DSA-44) and mintKp (Ed25519 fresh mint) in a single V2 tx!</pre>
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
      desc: 'Constant-product native $PQSOL AMM on edge-amm with u128 overflow-safe math, 1% swap fee (80% burned), and live quote helpers.',
      appHref: '/markets',
      groups: [
        {
          label: 'AMM Specification',
          pages: [
            {
              slug: 'overview',
              title: 'Native AMM Overview',
              summary: 'Every LocusPad token trades from block 1 on BasisDEX in native $PQSOL with 1% swap fee and 80% permanent burn.',
              pills: ['edge-amm', '1% Swap Fee', '80% Burned', 'Zero LP Rug'],
              keywords: 'basisdex verge dex amm swap liquidity constant product',
              body: `
                <h2>Unified Curve + AMM Engine</h2>
                <p><strong>BasisDEX</strong> (<a href="/markets">/markets</a>) shares the <code>edge-amm</code> SBPFv3 program (<code>${C.ammProg}</code>) with LocusPad. Every pool pairs an SPL token directly against native <code>$PQSOL</code> lamports held in a deterministic <code>EdgeVault</code> PDA.</p>
                <ul>
                  <li><strong>Zero WSOL wrapping:</strong> Swaps transfer native <code>$PQSOL</code> lamports directly — no wrapped SOL account creation or closing required.</li>
                  <li><strong>1.00% trade fee (<code>100 bps</code>):</strong> <code>80%</code> transfers directly to <code>BurnSink</code> (permanently unspendable) and <code>20%</code> transfers to <code>Treasury</code>.</li>
                  <li><strong>Post-quantum native:</strong> Both ML-DSA-44 V2 signers and external Ed25519 wallets trade on the same pools.</li>
                </ul>
              `,
            },
            {
              slug: 'program-spec',
              title: 'MarketConfig & Pool Layouts',
              summary: 'Exact binary layouts for MarketConfig (146 B, EDGAMM01) and Pool (396 B, EDGPOL01), plus all 6 edge-amm PDAs.',
              pills: ['EDGAMM01 (146 B)', 'EDGPOL01 (396 B)', '6 PDAs'],
              keywords: 'MarketConfig Pool binary layout offsets edge-amm pdas',
              body: `
                <h2><code>edge-amm</code> PDAs</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>PDA</th><th>Seeds</th><th>Size</th></tr></thead>
                    <tbody>
                      <tr><td><code>MarketConfig</code></td><td><code>[b"amm-config"]</code></td><td><code>146 B</code> (<code>EDGAMM01</code>)</td></tr>
                      <tr><td><code>BurnSink</code></td><td><code>[b"amm-burn-sink"]</code></td><td><code>0 B</code> (System-owned, no withdraw)</td></tr>
                      <tr><td><code>Treasury</code></td><td><code>[b"amm-treasury"]</code></td><td><code>0 B</code> (System-owned)</td></tr>
                      <tr><td><code>Pool</code></td><td><code>[b"pool", mint]</code></td><td><code>396 B</code> (<code>EDGPOL01</code>)</td></tr>
                      <tr><td><code>EdgeVault</code></td><td><code>[b"edge-vault", mint]</code></td><td><code>0 B</code> (native $PQSOL reserve)</td></tr>
                      <tr><td><code>TokenVault</code></td><td><code>[b"token-vault", mint]</code></td><td><code>165 B</code> (SPL Token account owned by <code>Pool</code>)</td></tr>
                    </tbody>
                  </table>
                </div>

                <h2><code>Pool</code> Binary Layout (396 bytes · <code>EDGPOL01</code>)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Offset</th><th>Field</th><th>Type</th></tr></thead>
                    <tbody>
                      <tr><td><code>0..8</code></td><td><code>discriminator</code></td><td><code>b"EDGPOL01"</code></td></tr>
                      <tr><td><code>8..40</code></td><td><code>mint</code></td><td><code>Pubkey</code></td></tr>
                      <tr><td><code>40..72</code></td><td><code>creator</code></td><td><code>Pubkey</code></td></tr>
                      <tr><td><code>72..104</code></td><td><code>token_vault</code></td><td><code>Pubkey</code></td></tr>
                      <tr><td><code>104..136</code></td><td><code>edge_vault</code></td><td><code>Pubkey</code></td></tr>
                      <tr><td><code>136..152</code></td><td><code>virtual_edge_reserves, virtual_token_reserves</code></td><td><code>u64, u64</code></td></tr>
                      <tr><td><code>152..168</code></td><td><code>real_edge_reserves, real_token_reserves</code></td><td><code>u64, u64</code></td></tr>
                      <tr><td><code>168..176</code></td><td><code>total_supply</code></td><td><code>u64</code> (<code>1e15</code>)</td></tr>
                      <tr><td><code>176..192</code></td><td><code>created_slot, graduated_slot</code></td><td><code>u64, u64</code></td></tr>
                      <tr><td><code>192..208</code></td><td><code>volume_edge, trade_count</code></td><td><code>u64, u64</code></td></tr>
                      <tr><td><code>208..213</code></td><td><code>graduated, decimals, pool_bump, edge_vault_bump, token_vault_bump</code></td><td><code>5 × u8</code></td></tr>
                      <tr><td><code>213..386</code></td><td><code>name_len + name[32], symbol_len + symbol[10], uri_len + uri[128]</code></td><td>length-prefixed UTF-8</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'buy-sell',
              title: 'Buy & Sell Math & Instructions',
              summary: 'Exact u128 constant-product pricing equations, slippage guards, and instruction layouts for Buy (Tag 2) and Sell (Tag 3).',
              pills: ['Tag 2 Buy', 'Tag 3 Sell', 'u128 Math'],
              keywords: 'buy sell swap constant product math slippage u128 fee',
              body: `
                <h2>Exact On-Chain <code>u128</code> Pricing Math</h2>
                <p>Active reserves are <code>(virtual_edge, virtual_token)</code> while <code>graduated == 0</code>, and <code>(real_edge, real_token)</code> once <code>graduated == 1</code>.</p>
                <pre data-lang="rust · Buy (Tag 2: [2, edge_in_lamports:u64, min_tokens_out:u64])">fee          = (edge_in * trade_fee_bps) / 10_000;
burn_fee     = (fee * burn_share_bps) / 10_000;
treasury_fee = fee - burn_fee;
net_edge     = edge_in - fee;
tokens_out   = (net_edge * t_res) / (e_res + net_edge);
// Enforced: tokens_out >= min_tokens_out && tokens_out <= real_token_reserves - 1</pre>

                <pre data-lang="rust · Sell (Tag 3: [3, tokens_in:u64, min_edge_out:u64])">gross_edge_out = (tokens_in * e_res) / (t_res + tokens_in);
fee            = (gross_edge_out * trade_fee_bps) / 10_000;
burn_fee       = (fee * burn_share_bps) / 10_000;
treasury_fee   = fee - burn_fee;
net_edge_out   = gross_edge_out - fee;
// Enforced: gross_edge_out <= real_edge_reserves && net_edge_out >= min_edge_out</pre>

                <p>Both instructions take 11 accounts: <code>0 trader(s,w), 1 config(w), 2 burn_sink(w), 3 treasury(w), 4 mint, 5 pool(w), 6 edge_vault(w), 7 token_vault(w), 8 trader_token_account(w), 9 token_program, 10 system_program</code>. Emits <code>EDGE_TRADE:buy|sell:&lt;mint&gt;:&lt;trader&gt;:&lt;edge&gt;:&lt;tokens&gt;:&lt;fee&gt;</code>.</p>
              `,
            },
            {
              slug: 'markets-api',
              title: 'Markets API & SDK Swaps',
              summary: 'Fetch live pool reserves, compute exact off-chain quotes, and execute ML-DSA-44 swaps via @pqsol/sdk.',
              pills: ['GET /api/markets', 'quoteBuy / quoteSell', 'SDK'],
              keywords: 'markets api quoteBuy quoteSell buildBuyInstruction buildSellInstruction swap example',
              body: `
                <h2>Quote &amp; Execute a Post-Quantum Swap</h2>
                <pre data-lang="javascript · @pqsol/sdk BasisDEX swap">import { PqsolClient, quoteBuy, buildBuyInstruction, buildSignedV2Transaction } from '@pqsol/sdk';

const client = new PqsolClient('${C.rpc}');
const { pool, config } = await client.getPool(mint);

const edgeIn = 5_000_000_000n; // 5 PQSOL
const q = quoteBuy(edgeIn, pool, config);
const minOut = (q.tokensOut * 99n) / 100n; // 1% slippage tolerance

const { value } = await client.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
const built = buildSignedV2Transaction({
  feePayer: keypair.addressBase58,
  recentBlockhash: value.blockhash,
  instructions: [
    buildBuyInstruction({
      buyer: keypair.addressBase58,
      mint,
      edgeInLamports: edgeIn,
      minTokensOut: minOut,
    }),
  ],
  signers: [keypair],
});
await client.sendV2Transaction(built);</pre>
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
      desc: 'On-chain scheduled and conditional $PQSOL payments on edge-escrow gated by Unix timestamp, slot height, and recipient balance.',
      appHref: '/schedules',
      groups: [
        {
          label: 'Escrow Specification',
          pages: [
            {
              slug: 'overview',
              title: 'Scheduled & Conditional Payments',
              summary: 'Immutable release gates, permissionless settlement, and optional sender cancellation on edge-escrow.',
              pills: ['edge-escrow', '3 Unlock Gates', 'Permissionless Claim'],
              keywords: 'latch cadence escrow scheduled payments vesting timelock',
              body: `
                <h2>How Latch Works</h2>
                <p><strong>Latch</strong> (<a href="/schedules">/schedules</a>) runs on <code>edge-escrow</code> (<code>${C.escrowProg}</code>). A sender locks native <code>$PQSOL</code> into a dedicated <code>EscrowVault</code> PDA with up to three immutable on-chain unlock conditions:</p>
                <ol>
                  <li><strong>Timestamp gate (<code>unlock_timestamp</code>):</strong> Unix epoch seconds (<code>0</code> disables).</li>
                  <li><strong>Slot gate (<code>unlock_slot</code>):</strong> Minimum PQSOL consensus slot (<code>0</code> disables).</li>
                  <li><strong>Recipient balance gate (<code>min_recipient_balance</code>):</strong> Minimum recipient lamport balance required at claim time (<code>0</code> disables).</li>
                </ol>
                <p>All configured conditions must hold simultaneously (logical AND). Once satisfied, <strong>anyone</strong> can submit <code>ClaimSchedule</code> to release funds straight to the recorded <code>recipient</code>.</p>
              `,
            },
            {
              slug: 'program-spec',
              title: 'PDAs & EscrowAccount Layout',
              summary: 'Binary layout of EscrowAccount (188 B, EDGESC01) and EscrowVault PDA derivation.',
              pills: ['EDGESC01 (188 B)', '2 PDAs', 'UTF-8 Memo'],
              keywords: 'EscrowAccount EscrowVault EDGESC01 seeds offsets',
              body: `
                <h2>PDAs</h2>
                <ul>
                  <li><code>EscrowAccount</code>: <code>[b"escrow", sender_pubkey(32), schedule_id_u64_le(8)]</code> (188 B, owned by <code>edge-escrow</code>)</li>
                  <li><code>EscrowVault</code>: <code>[b"escrow-vault", escrow_pda(32)]</code> (0 B, owned by <code>SystemProgram</code>)</li>
                </ul>
                <h2><code>EscrowAccount</code> Layout (188 bytes · <code>EDGESC01</code>)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Offset</th><th>Field</th><th>Type</th></tr></thead>
                    <tbody>
                      <tr><td><code>0..8</code></td><td><code>discriminator</code></td><td><code>b"EDGESC01"</code></td></tr>
                      <tr><td><code>8..40</code></td><td><code>sender</code></td><td><code>Pubkey</code></td></tr>
                      <tr><td><code>40..72</code></td><td><code>recipient</code></td><td><code>Pubkey</code></td></tr>
                      <tr><td><code>72..80</code></td><td><code>schedule_id</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>80..88</code></td><td><code>amount_lamports</code></td><td><code>u64 LE (&gt; 0)</code></td></tr>
                      <tr><td><code>88..96</code></td><td><code>unlock_timestamp</code></td><td><code>i64 LE</code></td></tr>
                      <tr><td><code>96..104</code></td><td><code>unlock_slot</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>104..112</code></td><td><code>min_recipient_balance</code></td><td><code>u64 LE</code></td></tr>
                      <tr><td><code>112..128</code></td><td><code>created_slot, settled_slot</code></td><td><code>u64, u64</code></td></tr>
                      <tr><td><code>128..132</code></td><td><code>status (0=Locked,1=Claimed,2=Cancelled), cancellable, escrow_bump, vault_bump</code></td><td><code>4 × u8</code></td></tr>
                      <tr><td><code>132..188</code></td><td><code>memo_len (0..=55), memo[55]</code></td><td>UTF-8</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'instructions',
              title: 'Create, Claim & Cancel Instructions',
              summary: 'Exact instruction data and account lists for Tags 0, 1, and 2 on edge-escrow.',
              pills: ['Tag 0 Create', 'Tag 1 Claim', 'Tag 2 Cancel'],
              keywords: 'CreateSchedule ClaimSchedule CancelSchedule edge-escrow instructions',
              body: `
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data Layout</th><th>Accounts</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>CreateSchedule</code></td><td><code>[0, schedule_id(u64), amount(u64), unlock_ts(i64), unlock_slot(u64), min_bal(u64), cancellable(u8), memo_len(u8), memo]</code></td><td><code>sender(s,w), escrow_pda(w), vault_pda(w), system</code></td></tr>
                      <tr><td><code>1</code></td><td><code>ClaimSchedule</code></td><td><code>[1]</code></td><td><code>claimer(s,w), escrow_pda(w), vault_pda(w), recipient(w), system</code></td></tr>
                      <tr><td><code>2</code></td><td><code>CancelSchedule</code></td><td><code>[2]</code> (requires <code>cancellable == 1</code>)</td><td><code>sender(s,w), escrow_pda(w), vault_pda(w), system</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'api-sdk',
              title: 'Schedules API & SDK Example',
              summary: 'Query live Latch escrows via REST and create/claim schedules with @pqsol/sdk.',
              pills: ['GET /api/schedules', '@pqsol/sdk'],
              keywords: 'schedules api buildCreateScheduleInstruction buildClaimScheduleInstruction',
              body: `
                <h2>Create a Time-Locked Schedule with <code>@pqsol/sdk</code></h2>
                <pre data-lang="javascript · @pqsol/sdk">import { buildCreateScheduleInstruction, buildSignedV2Transaction } from '@pqsol/sdk';

const ix = buildCreateScheduleInstruction({
  sender: keypair.addressBase58,
  recipient: recipientAddress,
  scheduleId: BigInt(Date.now()),
  amountLamports: 25_000_000_000n, // 25 PQSOL
  unlockTimestamp: Math.floor(Date.now() / 1000) + 3600,
  unlockSlot: 0n,
  minRecipientBalance: 0n,
  cancellable: true,
  memo: 'Milestone 1 payout',
});</pre>
                <h2>REST Endpoints</h2>
                <ul>
                  <li><code>GET /api/schedules?address=&lt;pubkey&gt;&amp;status=locked|claimed|cancelled</code></li>
                  <li><code>GET /api/schedules/:escrowPda</code></li>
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
      desc: 'Zero-inflation native delegation through Solana Stake Program funded per epoch by the 70 / 27 / 3 Ecosystem Fee Loop.',
      appHref: '/wallet#staking',
      groups: [
        {
          label: 'Staking & Fee Loop',
          pages: [
            {
              slug: 'overview',
              title: 'Zero-Inflation Native Staking',
              summary: 'Delegate native $PQSOL directly to PQSOL validators without inflationary dilution.',
              pills: ['0% Inflation', '1 $PQSOL Min', 'Native Stake Program'],
              keywords: 'stakepq staking delegation validator rewards zero inflation',
              body: `
                <h2>Real Yield Without Inflation</h2>
                <p><strong>StakePQ</strong> (<a href="/wallet#staking">/wallet</a>) uses the native Solana Stake Program (<code>Stake11111111111111111111111111111111111111</code>). Because PQSOL runs with <code>--inflation none</code>, staking rewards come strictly from real ecosystem revenues streamed per epoch from the <strong>70 / 27 / 3 Ecosystem Fee Loop</strong>.</p>
                <ul>
                  <li><strong>Minimum delegation:</strong> <code>1 $PQSOL</code> (<code>1,000,000,000</code> lamports).</li>
                  <li><strong>Stake account rent:</strong> <code>2,282,880</code> lamports (<code>0.00228288 $PQSOL</code>), returned in full upon withdrawal.</li>
                  <li><strong>Bootstrap validator vote account:</strong> <code>${C.bootstrapVote}</code></li>
                </ul>
              `,
            },
            {
              slug: 'fee-loop',
              title: '70 / 27 / 3 Ecosystem Fee Loop',
              summary: 'Exact basis-point allocation and public ML-DSA-44 addresses governing PQSOL protocol revenue distribution.',
              pills: ['7000 bps Staking', '2700 bps Grants', '300 bps Ops'],
              keywords: '70 27 3 fee loop stakingRewardsPool grantsBountiesWallet foundationWallet',
              body: `
                <h2>On-Chain Fee Loop Wallets (ML-DSA-44)</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Share</th><th>bps</th><th>Role</th><th>Public ML-DSA-44 Address</th></tr></thead>
                    <tbody>
                      <tr><td><strong>70%</strong></td><td><code>7000</code></td><td>Validators &amp; PQ Delegators (streamed per epoch proportional to activated stake)</td><td><code>${C.stakingPool}</code></td></tr>
                      <tr><td><strong>27%</strong></td><td><code>2700</code></td><td>Ecosystem Grants, Audits &amp; Bounties</td><td><code>${C.grantsWallet}</code></td></tr>
                      <tr><td><strong>3%</strong></td><td><code>300</code></td><td>Foundation &amp; Core Infrastructure Ops</td><td><code>${C.foundationWallet}</code></td></tr>
                    </tbody>
                  </table>
                </div>
                <p>Note: LocusPad, BasisDEX, and PQNS enforce their own separate on-chain <strong>80% BurnSink / 20% Treasury</strong> split.</p>
              `,
            },
            {
              slug: 'stake-mechanics',
              title: 'Delegate, Deactivate & Withdraw',
              summary: 'Standard Stake Program lifecycle for ML-DSA-44 and Ed25519 delegators.',
              pills: ['StakeProgram', 'Epoch Activation', 'Self-Custody'],
              keywords: 'delegate deactivate withdraw stake account rent activationEpoch',
              body: `
                <h2>Lifecycle</h2>
                <ol>
                  <li><strong>Create &amp; Delegate:</strong> Create a 200-byte Stake Program account funded with <code>delegation + 2,282,880</code> lamports, initialize staker/withdrawer authorities to your wallet address, and delegate to any active validator vote account.</li>
                  <li><strong>Warmup:</strong> Stake activates at the next epoch boundary and immediately qualifies for 70% fee-loop epoch distributions.</li>
                  <li><strong>Deactivate &amp; Withdraw:</strong> Submit <code>StakeProgram.deactivate</code>; after the cooldown epoch completes, submit <code>StakeProgram.withdraw</code> to reclaim principal + rent to your wallet.</li>
                </ol>
              `,
            },
            {
              slug: 'staking-api',
              title: 'Staking REST API',
              summary: 'Query live validator stakes, fee-loop balances, epoch distributions, and per-wallet stake accounts.',
              pills: ['GET /api/staking', 'POST /api/staking/index'],
              keywords: 'staking api accounts distributions validators',
              body: `
                <h2>Endpoints</h2>
                <ul>
                  <li><code>GET /api/staking</code> — returns current epoch, <code>splitBps</code>, all 3 fee-loop wallet balances, active <code>validators[]</code>, and <code>recentDistributions[]</code> with on-chain txids.</li>
                  <li><code>GET /api/staking/accounts/:address</code> — returns all stake accounts owned/authorized by <code>:address</code> with state (<code>activating</code>, <code>active</code>, <code>deactivating</code>, <code>inactive</code>).</li>
                  <li><code>POST /api/staking/index</code> — body <code>{"stakeAccount": "&lt;pubkey&gt;"}</code> triggers instant indexing after delegation.</li>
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
      desc: 'Permanent on-chain .pq handles and verified reverse resolution on edge-names with native ML-DSA-44 off-curve PDA support.',
      appHref: '/names',
      groups: [
        {
          label: 'Name Service Spec',
          pages: [
            {
              slug: 'overview',
              title: '.pq Handle Rules & Burn Pricing',
              summary: 'Permanent handles with zero renewals, strict ASCII rules, 80% fee burn, and verified reverse pointers.',
              pills: ['edge-names', '500 / 2,500 $PQSOL', '80% Burned'],
              keywords: 'pqns .pq names handle registration rules pricing burn',
              body: `
                <h2>Validation &amp; Pricing Rules</h2>
                <p><strong>PQNS</strong> (<a href="/names">/names</a>) is powered by <code>edge-names</code> (<code>${C.namesProg}</code>). Registrations are permanent (no annual expiry) and support ML-DSA-44 off-curve PDA signers natively.</p>
                <ul>
                  <li><strong>Allowed syntax:</strong> <code>1..=32</code> lowercase ASCII characters <code>[a-z0-9-]</code>; no leading/trailing <code>-</code>; no consecutive <code>--</code>.</li>
                  <li><strong>Standard names (5+ chars):</strong> <code>500 $PQSOL</code> (<code>500,000,000,000</code> lamports).</li>
                  <li><strong>Short names (1–4 chars):</strong> <code>2,500 $PQSOL</code> (<code>2,500,000,000,000</code> lamports).</li>
                  <li><strong>Fee split:</strong> <code>80%</code> burned permanently to <code>BurnSink</code>, <code>20%</code> to Protocol <code>Treasury</code>.</li>
                </ul>
              `,
            },
            {
              slug: 'program-spec',
              title: 'PDAs & Account Layouts',
              summary: 'Binary layouts for NamesConfig (140 B), NameRecord (122 B), and ReverseRecord (74 B).',
              pills: ['PQNAME01', 'PQNAME02', 'PQNAME03'],
              keywords: 'edge-names NamesConfig NameRecord ReverseRecord binary offsets',
              body: `
                <h2>PDAs</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Account</th><th>Seeds</th><th>Disc / Size</th></tr></thead>
                    <tbody>
                      <tr><td><code>NamesConfig</code></td><td><code>[b"names-config"]</code></td><td><code>PQNAME01</code> · 140 B (<code>${C.namesConfig}</code>)</td></tr>
                      <tr><td><code>NameRecord</code></td><td><code>[b"pq-name", lowercase_name_bytes]</code></td><td><code>PQNAME02</code> · 122 B</td></tr>
                      <tr><td><code>ReverseRecord</code></td><td><code>[b"pq-reverse", target_pubkey(32)]</code></td><td><code>PQNAME03</code> · 74 B</td></tr>
                    </tbody>
                  </table>
                </div>
                <h3><code>NameRecord</code> (122 B) &amp; <code>ReverseRecord</code> (74 B)</h3>
                <p><code>NameRecord</code>: <code>[0..8] PQNAME02</code> · <code>[8..40] owner</code> · <code>[40..72] target</code> · <code>[72..80] registered_at (i64)</code> · <code>[80..88] updated_at (i64)</code> · <code>[88] name_len</code> · <code>[89..121] name[32]</code> · <code>[121] bump</code>.</p>
                <p><code>ReverseRecord</code>: <code>[0..8] PQNAME03</code> · <code>[8..40] target</code> · <code>[40] name_len</code> · <code>[41..73] name[32]</code> · <code>[73] bump</code>. Reverse lookups are verified against the forward <code>NameRecord.target</code> so stale reverse records are ignored.</p>
              `,
            },
            {
              slug: 'instructions',
              title: 'Instruction Reference (Tags 0–4)',
              summary: 'RegisterName, UpdateTarget, TransferName, and SetReverse binary formats.',
              pills: ['5 Instructions', 'SBPFv3'],
              keywords: 'RegisterName UpdateTarget TransferName SetReverse edge-names',
              body: `
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Tag</th><th>Instruction</th><th>Data</th><th>Accounts</th></tr></thead>
                    <tbody>
                      <tr><td><code>0</code></td><td><code>InitNamesConfig</code></td><td><code>[0, burn_sink(32), treasury(32), base_fee(u64), short_fee(u64), burn_bps(u16)]</code></td><td><code>authority(s,w), config(w), system</code></td></tr>
                      <tr><td><code>1</code></td><td><code>RegisterName</code></td><td><code>[1, name_len(u8), name, target(32)]</code></td><td><code>payer(s,w), config(w), burn_sink(w), treasury(w), name_pda(w), system</code></td></tr>
                      <tr><td><code>2</code></td><td><code>UpdateTarget</code></td><td><code>[2, name_len(u8), name, new_target(32)]</code></td><td><code>owner(s), config, name_pda(w)</code></td></tr>
                      <tr><td><code>3</code></td><td><code>TransferName</code></td><td><code>[3, name_len(u8), name, new_owner(32)]</code></td><td><code>owner(s), config, name_pda(w)</code></td></tr>
                      <tr><td><code>4</code></td><td><code>SetReverse</code></td><td><code>[4, name_len(u8), name]</code></td><td><code>owner(s,w), config, name_pda, reverse_pda(w), system</code></td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'names-api',
              title: 'Forward & Reverse Resolution API',
              summary: 'Resolve .pq names and primary reverse handles over HTTP.',
              pills: ['GET /api/names/resolve', 'GET /api/names/reverse'],
              keywords: 'names api resolve reverse lookup',
              body: `
                <pre data-lang="shell · resolve .pq handle">curl -s https://pqsol.xyz/api/names/resolve/alice
curl -s https://pqsol.xyz/api/names/reverse/DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN</pre>
                <p>After sending a <code>RegisterName</code> transaction directly from a custom client, optionally call <code>POST /api/names/index</code> with <code>{"name": "alice"}</code> to refresh the directory immediately.</p>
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
      desc: 'Post-quantum block, V2 transaction, and account explorer with live ML-DSA-44 wire inspection and permanent SQLite archiving.',
      appHref: '/explorer',
      groups: [
        {
          label: 'Explorer & Indexing',
          pages: [
            {
              slug: 'overview',
              title: 'Explorer Routes & Capabilities',
              summary: 'Clean URLs for blocks, transactions, and accounts, plus Solscan-grade Overview/Summary sheets and byte-grid verification.',
              pills: ['/explorer/block/:slot', '/explorer/tx/:sig', '/explorer/address/:addr'],
              keywords: 'pqscan explorer block tx address solscan',
              body: `
                <h2>Canonical Explorer URLs</h2>
                <ul>
                  <li><code>/explorer</code> — Live 200ms block strip, recent transactions, and quick jump shortcuts (Bridge Vault, Burn Sink, Program Registry).</li>
                  <li><code>/explorer/block/:slot</code> — Slot overview, leader, epoch, rewards, compute units, programs invoked, and transaction list.</li>
                  <li><code>/explorer/tx/:sig</code> — Decoded V0/V2 transaction, signer scheme badges, balance deltas, program logs, and interactive ML-DSA-44 byte-grid inspector.</li>
                  <li><code>/explorer/address/:addr</code> — Native balance, owner, executable status, SPL token holdings, and signature history.</li>
                </ul>
              `,
            },
            {
              slug: 'v2-decoding',
              title: 'V2 Wire Decoding & Verification',
              summary: 'How PQScan parses 0x82 V2 wire payloads, extracts 1,312 B public keys & 2,420 B signatures, and verifies them in-browser.',
              pills: ['0x82 Parser', 'In-Browser Verify', 'blake3'],
              keywords: 'v2 decoding byte grid ml-dsa-44 verify pqscan wireBase64',
              body: `
                <h2>Client-Side Cryptographic Verification</h2>
                <p>For every V2 transaction, PQScan exposes the exact raw <code>wireBase64</code> bytes. The explorer parses the <code>0x82</code> header, slices out the message bytes and each typed signature (<code>0x00</code> Ed25519 or <code>0x01</code> ML-DSA-44), recomputes the <code>blake3</code> txid, and runs FIPS-204 verification directly in your browser (including a 1-click bit-flip tamper test).</p>
              `,
            },
            {
              slug: 'archive',
              title: 'Permanent SQLite Archive',
              summary: 'How PQScan preserves pruned historical blocks and V2 ML-DSA-44 transactions permanently in SQLite.',
              pills: ['pq_tx_archive', 'tx_archive', 'Pruned-Slot Fallback'],
              keywords: 'sqlite archive pruned slot 165 pq_tx_archive permanent receipt',
              body: `
                <h2>Surviving Validator Ledger Pruning</h2>
                <p>High-speed 200ms validators prune older ledger slots to keep disk usage bounded. PQScan maintains two permanent SQLite archive tables (<code>pq_tx_archive</code> and <code>tx_archive</code>) storing full V2 wire bytes, decoded summaries, slots, and block times. When a client queries a pruned slot or txid via <code>/api/explorer/block/:slot</code> or <code>/api/explorer/tx/:sig</code>, the backend transparently falls back to the permanent archive.</p>
              `,
            },
            {
              slug: 'explorer-api',
              title: 'Explorer REST API Reference',
              summary: 'HTTP endpoints for recent blocks, block details, decoded transactions, address portfolios, and archived PQ receipts.',
              pills: ['5 Endpoints', '300 req/min'],
              keywords: 'explorer api recent block tx address pq recent',
              body: `
                <pre data-lang="shell · PQScan REST API">curl -s https://pqsol.xyz/api/explorer/recent
curl -s https://pqsol.xyz/api/explorer/block/165
curl -s https://pqsol.xyz/api/explorer/tx/&lt;TXID_OR_SIG&gt;
curl -s https://pqsol.xyz/api/explorer/address/${C.bridgeVault}
curl -s 'https://pqsol.xyz/api/pq/recent?limit=10'</pre>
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
      title: 'PQNode (Validators & RPC)',
      kicker: 'NODE INFRASTRUCTURE',
      desc: 'Run a non-voting PQSOL RPC node or voting Agave 5 validator with our 1-command Ubuntu installer.',
      appHref: '/network',
      groups: [
        {
          label: 'Node Operations',
          pages: [
            {
              slug: 'overview',
              title: 'RPC Node vs Voting Validator',
              summary: 'Join PQSOL Mainnet-0 consensus or host an unfiltered private JSON-RPC / WebSocket node.',
              pills: ['Agave 5.0.0-alpha.2', 'Open Consensus', 'Ubuntu 22.04/24.04'],
              keywords: 'pqnode validator rpc node join consensus agave 5',
              body: `
                <h2>Anyone Can Join PQSOL Mainnet-0</h2>
                <p>PQSOL is an open Agave 5 network. You can run either:</p>
                <ul>
                  <li><strong>Non-Voting Full / RPC Node (default):</strong> Syncs full state from gossip &amp; snapshots, exposes local unfiltered HTTP (<code>:8899</code>) and WebSocket (<code>:8900</code>) RPC with zero rate limits, and needs zero <code>$PQSOL</code> stake.</li>
                  <li><strong>Voting Validator:</strong> Participates in consensus, earns a proportional share of the <strong>70% Ecosystem Fee Loop</strong>, and accepts delegations from <a href="/docs/stakepq/overview">StakePQ</a> users.</li>
                </ul>
              `,
            },
            {
              slug: 'join-script',
              title: '1-Command join.sh Installer',
              summary: 'Automated Ubuntu setup script: builds pinned Agave 5.0.0-alpha.2, creates keys, configures systemd, and joins gossip.',
              pills: ['curl | sudo bash', 'Pinned Commit', 'Systemd'],
              keywords: 'join.sh installer flags mode rpc validator ledger keys gossip-port',
              body: `
                <h2>Quick Install</h2>
                <div class="docs-code-group" data-code-tabs>
                  <pre data-tab="Non-Voting RPC (Default)">curl -fsSL https://pqsol.xyz/join.sh | sudo bash</pre>
                  <pre data-tab="Voting Validator">curl -fsSL https://pqsol.xyz/join.sh | sudo bash -s -- --mode validator</pre>
                  <pre data-tab="Dry-Run / Config Only">curl -fsSL https://pqsol.xyz/join.sh | sudo bash -s -- --no-start</pre>
                </div>

                <h2>All <code>join.sh</code> CLI Options</h2>
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Flag</th><th>Default</th><th>Description</th></tr></thead>
                    <tbody>
                      <tr><td><code>--mode rpc|validator</code></td><td><code>rpc</code></td><td>Non-voting full/RPC node or voting validator</td></tr>
                      <tr><td><code>--ledger &lt;dir&gt;</code></td><td><code>/var/lib/pqsol/ledger</code></td><td>NVMe ledger &amp; snapshot directory</td></tr>
                      <tr><td><code>--keys &lt;dir&gt;</code></td><td><code>/var/lib/pqsol/keys</code></td><td>Identity &amp; vote account keypairs</td></tr>
                      <tr><td><code>--gossip-port &lt;port&gt;</code></td><td><code>8201</code></td><td>Gossip TCP/UDP port (dynamic range auto-sets to <code>port+1..port+99</code>)</td></tr>
                      <tr><td><code>--rpc-port &lt;port&gt;</code></td><td><code>8899</code></td><td>Local HTTP RPC port (WebSocket binds <code>rpc-port+1</code>)</td></tr>
                      <tr><td><code>--no-start</code></td><td>off</td><td>Write keys, config, and <code>pqsol-node.service</code> without starting</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'hardware-network',
              title: 'Hardware & Firewall Specs',
              summary: 'Recommended CPU, RAM, NVMe storage, and exact TCP/UDP ports required for PQSOL Mainnet-0.',
              pills: ['12+ Cores', '32+ GiB RAM', '200+ GiB NVMe'],
              keywords: 'hardware requirements cpu ram nvme ports firewall 8201 8202 8300',
              body: `
                <div class="docs-table-wrap">
                  <table class="docs-table">
                    <thead><tr><th>Resource</th><th>Recommended Minimum</th></tr></thead>
                    <tbody>
                      <tr><td>OS &amp; Arch</td><td>Ubuntu 22.04 / 24.04 LTS · <code>x86_64</code> or <code>aarch64</code></td></tr>
                      <tr><td>CPU</td><td><code>12+</code> cores (higher clock speed improves 200ms replay)</td></tr>
                      <tr><td>RAM</td><td><code>32+ GiB</code> (avoids snapshot replay OOM)</td></tr>
                      <tr><td>Disk</td><td><code>200+ GiB</code> NVMe SSD</td></tr>
                      <tr><td>Open Inbound Ports</td><td><code>8201/tcp+udp</code> (gossip) + <code>8202–8300/udp</code> (TPU / Turbine / Repair)</td></tr>
                      <tr><td>Private Ports</td><td>Keep <code>8899</code> (RPC) and <code>8900</code> (WS) bound to <code>127.0.0.1</code> behind a firewall or reverse proxy</td></tr>
                    </tbody>
                  </table>
                </div>
              `,
            },
            {
              slug: 'validator-flags',
              title: 'Manual agave-validator Flags',
              summary: 'Exact agave-validator invocation with verified PQSOL genesis hash, shred version 5209, and gossip entrypoint.',
              pills: ['Genesis Verified', 'Shred 5209', 'Agave 5'],
              keywords: 'agave-validator flags entrypoint known-validator expected-genesis-hash shred-version',
              body: `
                <h2>Pinned Network Constants</h2>
                <ul>
                  <li><strong>Validator source:</strong> <a href="${C.agaveRepo}/commit/${C.agaveCommit}" target="_blank" rel="noopener"><code>socialitehermit/pqsol-agave@${C.agaveCommit}</code></a> (Agave <code>5.0.0-alpha.2</code> + SIMD-0772 ML-DSA-44 finality gate, <code>PQSOL_PQ_FINALITY=1</code>)</li>
                  <li><strong>Entrypoint:</strong> <code data-live="entrypoint">${C.entrypoint}</code></li>
                  <li><strong>Known bootstrap validator:</strong> <code data-live="knownValidator">${C.knownVal}</code></li>
                  <li><strong>Expected genesis hash:</strong> <code data-live="genesis">${C.genesis}</code></li>
                  <li><strong>Expected shred version:</strong> <code data-live="shred">${C.shred}</code></li>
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
              title: 'Systemd, Snapshots & Monitoring',
              summary: 'Managing pqsol-node.service, verifying catchup, checking gossip peers, and monitoring 200ms slot health.',
              pills: ['systemd', 'catchup', 'Snapshots'],
              keywords: 'systemd journalctl catchup snapshots prune monitoring health',
              body: `
                <h2>Day-2 Operations Commands</h2>
                <pre data-lang="shell · systemd & catchup">sudo systemctl status pqsol-node
sudo journalctl -u pqsol-node -f --no-pager

# Verify your local node has caught up to PQSOL Mainnet-0
solana catchup /var/lib/pqsol/keys/validator-keypair.json --url http://127.0.0.1:8899

# Check gossip peers & shred version
solana gossip --url http://127.0.0.1:8899</pre>
                <p>Snapshot downloads (<code>https://pqsol.xyz/snapshot.tar.bz2</code>) and genesis archive (<code>https://pqsol.xyz/genesis.tar.bz2</code>) are served directly from the bootstrap node during initial catchup.</p>
              `,
            },
          ],
        },
      ],
    }
  );
})();
