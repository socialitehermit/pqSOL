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
    return `// PQSOL Node.js 20+ RPC quickstart (no dependencies)
const RPC = '${rpc}';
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

const genesis = await rpc('getGenesisHash');
if (EXPECTED_GENESIS && genesis !== EXPECTED_GENESIS) {
  throw new Error('Unexpected genesis hash: ' + genesis);
}

const [action, signature] = process.argv.slice(2);
if (!action) {
  const slot = await rpc('getSlot', [{ commitment: 'finalized' }]);
  console.log('PQSOL genesis:', genesis);
  console.log('Finalized slot:', slot);
} else if (action === 'status' && signature) {
  console.log(await rpc('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]));
} else {
  throw new Error('Usage: node pqsol.mjs | node pqsol.mjs status <SIGNATURE>');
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
    const update = () => {
      const y = window.scrollY + 110;
      let active = sections[0];
      for (const s of sections) {
        if (s.el.offsetTop <= y) active = s;
      }
      links.forEach((a) => a.classList.toggle('is-current', active && a === active.a));
    };
    window.addEventListener('scroll', update, { passive: true });
    update();
  }

  async function hydrate() {
    const rpc = window.Edge.rpcUrl();
    const curlCmd = `curl -s ${rpc} \\\n  -H 'Content-Type: application/json' \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash","params":[]}'`;

    if ($('docsRpcUrl')) $('docsRpcUrl').textContent = rpc;
    if ($('docsCurlPre')) $('docsCurlPre').textContent = curlCmd;
    setCopy('docsCurlCopy', curlCmd);

    const cliText = `solana config set --url ${rpc}\nsolana genesis-hash\ncargo-build-sbf --arch v3 --tools-version v1.57`;
    if ($('docsCliPre')) $('docsCliPre').textContent = cliText;
    setCopy('docsCliCopy', cliText);

    let net = null;
    let manifest = null;
    try {
      const [netRes, manRes] = await Promise.allSettled([
        apiGet('/api/network'),
        apiGet('/bridge-programs.json'),
      ]);
      if (netRes.status === 'fulfilled') net = netRes.value;
      if (manRes.status === 'fulfilled') manifest = manRes.value;
    } catch {}

    const genesis = net?.genesisHash || manifest?.edgenet?.genesisHash || '<GENESIS_HASH>';
    const shred = net?.shredVersion ?? '<SHRED_VERSION>';
    const vault = manifest?.bridgeVaultPda || manifest?.edgenet?.bridgeVaultPda || '—';
    const bridgeProg = net?.bridgeProgramId || manifest?.bridgeProgramId || '—';
    const ammProg = net?.ammProgramId || manifest?.ammProgramId || '—';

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

    const host = location.hostname || '<VALIDATOR_1_HOST>';
    const valCmd = `agave-validator \\\n  --identity validator-keypair.json \\\n  --vote-account vote-account-keypair.json \\\n  --ledger /var/lib/pqsol/ledger \\\n  --entrypoint ${host}:8201 \\\n  --expected-genesis-hash ${genesis} \\\n  --expected-shred-version ${shred} \\\n  --gossip-port 8201 \\\n  --dynamic-port-range 8202-8300 \\\n  --rpc-port 8899 \\\n  --private-rpc \\\n  --limit-ledger-size 50000000 \\\n  --no-xdp`;
    if ($('docsValidatorCmd')) $('docsValidatorCmd').textContent = valCmd;
    setCopy('docsValidatorCopy', valCmd);

    renderRefRows([
      ['Genesis hash', genesis],
      ['Shred version', String(shred)],
      ['Public RPC endpoint', rpc],
      ['Bridge program (edge-bridge)', bridgeProg],
      ['Bridge config PDA', manifest?.bridgeConfigPda || '—'],
      ['Bridge vault PDA (1,000,000,000 PQSOL)', vault],
      ['AMM & Launchpad program (edge-amm)', ammProg],
      ['Market config PDA', manifest?.edgenet?.marketConfigPda || '—'],
      ['Permanent $PQSOL burn sink PDA', manifest?.edgenet?.burnSinkPda || '—'],
      ['Protocol treasury PDA', manifest?.edgenet?.treasuryPda || '—'],
      ['Bridge operator authority (2-of-2)', manifest?.quorum?.operator || '—'],
      ['Bridge co-signer (2-of-2)', manifest?.quorum?.cosigner || '—'],
      ['Solana Mainnet $PQSOL mint', manifest?.mainnetMint ? `${manifest.mainnetMint}${manifest.mode === 'simulated' ? ' (simulated pre-launch)' : ''}` : 'Pending launch'],
    ]);
  }

  initDownload();
  initTocHighlight();
  hydrate();
})();
