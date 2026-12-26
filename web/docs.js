/* PQSOL Docs: live genesis/program/RPC injection, downloadable pqsol.mjs starter, copy controls. */
(() => {
  const { apiGet, escapeHtml, toast, copyText } = window.Edge;
  const $ = (id) => document.getElementById(id);

  let starterSource = '';

  function setCopy(btnId, text) {
    const btn = $(btnId);
    if (!btn) return;
    btn.setAttribute('data-copy', text);
    btn.onclick = async () => {
      try {
        await copyText(text);
        toast('Copied to clipboard', 'ok');
      } catch {
        toast('Copy failed', 'error');
      }
    };
  }

  function buildStarter(rpc, genesis) {
    const origin = rpc.replace(/\/rpc\/?$/, '');
    return `// PQSOL Node.js 20+ RPC & Transaction V2 (ML-DSA-44) starter — zero dependencies
const RPC = '${rpc}';
const API = '${origin}';
const EXPECTED_GENESIS = '${genesis}';

async function rpc(method, params = []) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('RPC HTTP ' + res.status);
  const reply = await res.json();
  if (reply.error || reply.id !== 1 || !('result' in reply)) {
    throw new Error(reply.error?.message || 'Invalid RPC response');
  }
  return reply.result;
}

function parseV2Wire(b64) {
  const raw = Buffer.from(b64, 'base64');
  if (raw.length < 44 || raw[0] !== 0x82) return null;
  const numReqSig = raw[1];
  let bits = raw.readUInt32LE(4) >>> 0, cfgCount = 0;
  while (bits) { cfgCount += bits & 1; bits >>>= 1; }
  const numIx = raw[40], numKeys = raw[41];
  let off = 42 + numKeys * 32 + cfgCount * 4;
  const ixs = [];
  for (let i = 0; i < numIx; i++) {
    ixs.push({ nAcct: raw[off + 1], dataLen: raw.readUInt16LE(off + 2) });
    off += 4;
  }
  for (const ix of ixs) off += ix.nAcct + ix.dataLen;
  const signers = [];
  let sOff = off;
  for (let i = 0; i < numReqSig; i++) {
    const scheme = raw[sOff++];
    if (scheme === 1) {
      const bump = raw[sOff++];
      sOff += 1312 + 2420;
      signers.push({ scheme: 'ml-dsa-44', bump, publicKeyBytes: 1312, signatureBytes: 2420 });
    } else {
      sOff += 64;
      signers.push({ scheme: 'ed25519', publicKeyBytes: 32, signatureBytes: 64 });
    }
  }
  return { totalBytes: raw.length, messageBytes: off, consumedExact: sOff === raw.length, signers };
}

async function inspectTx(txid) {
  let tx = await rpc('getTransaction', [txid, { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'finalized' }]);
  let source = 'live RPC';
  let b64 = tx?.transaction?.[0];
  let slot = tx?.slot;
  if (!b64) {
    const res = await fetch(API + '/api/explorer/tx/' + encodeURIComponent(txid));
    if (!res.ok) throw new Error('Transaction not found on RPC or archive');
    const arch = await res.json();
    b64 = arch.wireBase64;
    slot = arch.slot;
    source = 'permanent archive';
  }
  const parsed = b64 ? parseV2Wire(b64) : null;
  console.log(JSON.stringify({ txid, slot, source, version: parsed ? 2 : tx?.version, wire: parsed }, null, 2));
}

const genesis = await rpc('getGenesisHash');
if (EXPECTED_GENESIS && genesis !== EXPECTED_GENESIS) {
  throw new Error('Unexpected genesis hash: ' + genesis);
}

const [action, arg] = process.argv.slice(2);
if (!action) {
  const [slot, samples] = await Promise.all([
    rpc('getSlot', [{ commitment: 'finalized' }]),
    rpc('getRecentPerformanceSamples', [1]),
  ]);
  const s0 = samples?.[0];
  const avgMs = s0?.numSlots > 0 ? Math.round((s0.samplePeriodSecs * 1000) / s0.numSlots) : null;
  console.log('PQSOL genesis:', genesis);
  console.log('Finalized slot:', slot, avgMs ? '(' + avgMs + ' ms/slot)' : '');
  const recent = await fetch(API + '/api/pq/recent?limit=1').then((r) => r.ok ? r.json() : null).catch(() => null);
  const latest = recent?.transactions?.[0];
  if (latest) {
    console.log('Latest V2 ML-DSA-44 tx:', latest.txid, '(' + latest.wireBytes + ' B, slot ' + latest.slot + ')');
    console.log('Run: node pqsol.mjs inspect ' + latest.txid);
  }
} else if (action === 'inspect' && arg) {
  await inspectTx(arg);
} else if (action === 'status' && arg) {
  console.log(await rpc('getSignatureStatuses', [[arg], { searchTransactionHistory: true }]));
} else {
  throw new Error('Usage: node pqsol.mjs | node pqsol.mjs inspect <V2_TXID> | node pqsol.mjs status <SIG>');
}
`;
  }

  function renderRefRows(rows) {
    const host = $('docsRefList');
    if (!host) return;
    host.innerHTML = rows
      .map(
        ([label, value], i) => `
          <div class="guide-id">
            <strong>${escapeHtml(label)}</strong>
            ${value && value !== '—' ? `<button type="button" class="text-action" data-ref-copy="${i}">Copy</button>` : '<span></span>'}
            <code>${escapeHtml(value || '—')}</code>
          </div>`
      )
      .join('');
    host.querySelectorAll('[data-ref-copy]').forEach((btn) => {
      const idx = Number(btn.getAttribute('data-ref-copy'));
      const val = rows[idx]?.[1];
      if (!val) return;
      btn.addEventListener('click', async () => {
        try {
          await copyText(val);
          toast(`Copied ${rows[idx][0]}`, 'ok');
        } catch {
          toast('Copy failed', 'error');
        }
      });
    });
  }

  function initDownload() {
    const btn = $('docsDownloadStarter');
    if (!btn) return;
    btn.addEventListener('click', () => {
      if (!starterSource) return;
      const blob = new Blob([starterSource], { type: 'text/javascript;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'pqsol.mjs';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
  }

  function initTocHighlight() {
    const links = Array.from(document.querySelectorAll('.guide nav a[href^="#"]'));
    if (!links.length) return;
    const sections = links
      .map((a) => ({ a, el: document.querySelector(a.getAttribute('href')) }))
      .filter((x) => x.el);
    const bar = $('docsProgressBar');
    const update = () => {
      const y = window.scrollY + 130;
      let active = sections[0];
      for (const s of sections) {
        if (s.el.offsetTop <= y) active = s;
      }
      links.forEach((a) => {
        const isAct = Boolean(active && a === active.a);
        a.classList.toggle('is-current', isAct);
        if (isAct) a.setAttribute('aria-current', 'location');
        else a.removeAttribute('aria-current');
      });
      if (bar) {
        const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        const pct = Math.max(0, Math.min(100, (window.scrollY / maxScroll) * 100));
        bar.style.width = `${pct.toFixed(1)}%`;
      }
    };
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update, { passive: true });
    update();
  }

  function inferCodeLabel(pre) {
    const id = String(pre.id || '').toLowerCase();
    const text = String(pre.textContent || '').trim();
    if (id.includes('starter') || /^\/\/|const |async function/.test(text)) return 'javascript · pqsol.mjs';
    if (id.includes('curl') || /^curl\s/.test(text)) return 'shell · curl';
    if (id.includes('cli') || /^solana\s/.test(text)) return 'shell · solana-cli';
    if (id.includes('node') || id.includes('validator') || /^agave-validator/.test(text)) return 'shell · agave-validator';
    if (/^\s*[\[{]/.test(text)) return 'json';
    if (/^(export|curl|node|cargo|systemctl|git|sh|bash)\b/m.test(text)) return 'shell';
    return 'code';
  }

  function initCodeBlocks() {
    const pres = Array.from(document.querySelectorAll('.guide article pre'));
    for (const pre of pres) {
      if (pre.closest('.docs-code-wrap')) continue;
      const wrap = document.createElement('div');
      wrap.className = 'docs-code-wrap';
      const bar = document.createElement('div');
      bar.className = 'docs-code-bar';
      const label = document.createElement('span');
      label.textContent = inferCodeLabel(pre);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'docs-copy-btn';
      btn.textContent = 'Copy';
      btn.addEventListener('click', async () => {
        const text = pre.textContent || '';
        if (!text.trim()) return;
        try {
          await copyText(text);
          btn.textContent = 'Copied';
          btn.classList.add('is-copied');
          toast('Snippet copied', 'success', 1600);
          setTimeout(() => {
            btn.textContent = 'Copy';
            btn.classList.remove('is-copied');
          }, 1600);
        } catch {
          toast('Copy failed', 'error');
        }
      });
      bar.append(label, btn);
      pre.parentNode.insertBefore(wrap, pre);
      wrap.append(bar, pre);
    }
  }

  function initHeadingAnchors() {
    const sections = Array.from(document.querySelectorAll('.guide article section[id]'));
    for (const sec of sections) {
      const h = sec.querySelector('h2');
      if (!h || h.querySelector('.docs-heading-anchor')) continue;
      const id = sec.getAttribute('id');
      const a = document.createElement('a');
      a.className = 'docs-heading-anchor';
      a.href = `#${id}`;
      a.setAttribute('aria-label', `Link to ${h.textContent.trim()}`);
      a.textContent = '#';
      a.addEventListener('click', async () => {
        try {
          const url = `${location.origin}${location.pathname}#${id}`;
          await copyText(url);
          toast('Section link copied', 'success', 1500);
        } catch {}
      });
      h.append(a);
    }
  }

  async function hydrate() {
    const rpc = window.Edge.rpcUrl();
    const curlCmd = `curl -s ${rpc} \\\n  -H 'Content-Type: application/json' \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash","params":[]}'`;

    if ($('docsRpcUrl')) $('docsRpcUrl').textContent = rpc;
    if ($('docsCurlPre')) $('docsCurlPre').textContent = curlCmd;
    setCopy('docsCurlCopy', curlCmd);

    const wsUrl = rpc.replace(/^http/i, 'ws');
    if ($('docsWsUrl')) $('docsWsUrl').textContent = wsUrl;

    const cliText = `solana config set --url ${rpc}\nsolana genesis-hash\nsolana inflation\nsolana epoch-info\ncargo-build-sbf --arch v3 --tools-version v1.57\nsolana program deploy target/deploy/your_program.so`;
    if ($('docsCliPre')) $('docsCliPre').textContent = cliText;
    setCopy('docsCliCopy', cliText);

    let net = null;
    let manifest = null;
    let staking = null;
    try {
      const [netRes, manRes, stakingRes] = await Promise.allSettled([
        apiGet('/api/network'),
        apiGet('/bridge-programs.json'),
        apiGet('/api/staking'),
      ]);
      if (netRes.status === 'fulfilled') net = netRes.value;
      if (manRes.status === 'fulfilled') manifest = manRes.value;
      if (stakingRes.status === 'fulfilled') staking = stakingRes.value;
    } catch {}

    const genesis = net?.genesisHash || manifest?.edgenet?.genesisHash || '<GENESIS_HASH>';
    const shred = net?.shredVersion ?? '<SHRED_VERSION>';
    const vault = manifest?.bridgeVaultPda || manifest?.edgenet?.bridgeVaultPda || '—';
    const bridgeProg = net?.bridgeProgramId || manifest?.bridgeProgramId || '—';
    const ammProg = net?.ammProgramId || manifest?.ammProgramId || '—';
    const escrowProg = net?.escrowProgramId || manifest?.escrowProgramId || '—';
    const namesProg = net?.namesProgramId || manifest?.namesProgramId || '—';

    if ($('docsRpcGenesis')) $('docsRpcGenesis').textContent = genesis;
    setCopy('docsRpcGenesisCopy', genesis);
    if ($('docsRpcVault')) $('docsRpcVault').textContent = vault;
    setCopy('docsRpcVaultCopy', vault);

    starterSource = buildStarter(rpc, genesis === '<GENESIS_HASH>' ? '' : genesis);
    if ($('docsStarterSource')) $('docsStarterSource').textContent = starterSource;
    setCopy('docsCopyStarter', starterSource);

    if (net?.slot && $('docsInspectSlotBtn')) {
      $('docsInspectSlotBtn').textContent = `Inspect slot ${Number(net.slot).toLocaleString('en-US')} in explorer`;
    }

    const host = location.hostname || 'pqsol.xyz';
    const entrypoint = net?.gossipEntrypoint || `${host}:8201`;
    const knownVal = net?.bootstrapValidator || 'CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb';
    if ($('docsGossipEntrypoint')) $('docsGossipEntrypoint').textContent = entrypoint;
    if ($('docsKnownValidator')) $('docsKnownValidator').textContent = knownVal;

    const rpcNodeCmd = `agave-validator \\\n  --identity validator-keypair.json \\\n  --ledger /var/lib/pqsol/ledger \\\n  --entrypoint ${entrypoint} \\\n  --known-validator ${knownVal} \\\n  --expected-genesis-hash ${genesis} \\\n  --expected-shred-version ${shred} \\\n  --no-voting \\\n  --gossip-port 8201 \\\n  --dynamic-port-range 8202-8300 \\\n  --rpc-bind-address 127.0.0.1 \\\n  --rpc-port 8899 \\\n  --private-rpc \\\n  --full-rpc-api \\\n  --limit-ledger-size 50000000 \\\n  --no-xdp`;
    if ($('docsRpcNodeCmd')) $('docsRpcNodeCmd').textContent = rpcNodeCmd;
    setCopy('docsRpcNodeCopy', rpcNodeCmd);

    const valCmd = `agave-validator \\\n  --identity validator-keypair.json \\\n  --vote-account vote-account-keypair.json \\\n  --ledger /var/lib/pqsol/ledger \\\n  --entrypoint ${entrypoint} \\\n  --known-validator ${knownVal} \\\n  --expected-genesis-hash ${genesis} \\\n  --expected-shred-version ${shred} \\\n  --gossip-port 8201 \\\n  --dynamic-port-range 8202-8300 \\\n  --rpc-bind-address 127.0.0.1 \\\n  --rpc-port 8899 \\\n  --private-rpc \\\n  --limit-ledger-size 50000000 \\\n  --no-xdp`;
    if ($('docsValidatorCmd')) $('docsValidatorCmd').textContent = valCmd;
    setCopy('docsValidatorCopy', valCmd);

    const feeWallets = staking?.wallets || {};
    const bootstrapVote = staking?.validators?.find((v) => v.isBootstrap)?.votePubkey || staking?.validators?.[0]?.votePubkey || '—';

    renderRefRows([
      ['Genesis hash', genesis],
      ['Shred version', String(shred)],
      ['Gossip entrypoint', entrypoint],
      ['Bootstrap validator identity', knownVal],
      ['Public RPC endpoint', rpc],
      ['Bridge program (edge-bridge)', bridgeProg],
      ['Bridge config PDA', manifest?.bridgeConfigPda || '—'],
      ['Bridge vault PDA (1,000,000,000 PQSOL)', vault],
      ['AMM & Launchpad program (edge-amm)', ammProg],
      ['Market config PDA', manifest?.edgenet?.marketConfigPda || '—'],
      ['Scheduled escrow program (edge-escrow)', escrowProg],
      ['.pq Name Service program (edge-names)', namesProg],
      ['Names config PDA', manifest?.namesConfigPda || manifest?.edgenet?.namesConfigPda || '—'],
      ['Permanent $PQSOL burn sink PDA', manifest?.edgenet?.burnSinkPda || '—'],
      ['Protocol treasury PDA', manifest?.edgenet?.treasuryPda || '—'],
      ['Bridge operator authority (2-of-2)', manifest?.quorum?.operator || '—'],
      ['Bridge co-signer (2-of-2)', manifest?.quorum?.cosigner || '—'],
      ['Solana Mainnet $PQSOL mint', manifest?.mainnetMint ? `${manifest.mainnetMint}${manifest.mode === 'simulated' ? ' (simulated pre-launch)' : ''}` : 'Pending launch'],
      ['Staking rewards pool (70% · ML-DSA-44)', feeWallets.stakingRewardsPool?.address || '—'],
      ['Grants & bounties wallet (27% · ML-DSA-44)', feeWallets.grantsBountiesWallet?.address || '—'],
      ['Foundation & core ops (3% · ML-DSA-44)', feeWallets.foundationWallet?.address || '—'],
      ['Bootstrap validator vote account', bootstrapVote],
    ]);
  }

  initDownload();
  initCodeBlocks();
  initHeadingAnchors();
  initTocHighlight();
  hydrate();
})();
