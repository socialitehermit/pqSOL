/* PQSOL Developer Docs Portal Engine: 11 top tabs (PQSOL core + 10 ecosystem apps), 3-column Fumadocs layout,
 * real /docs/:tab/:page routing, live on-chain hydration, interactive RPC playground, full-text search, and Markdown export. */
(() => {
  const { apiGet, escapeHtml, toast, copyText } = window.Edge;
  const $ = (id) => document.getElementById(id);
  const TABS = Array.isArray(window.PQSOL_DOCS_TABS) ? window.PQSOL_DOCS_TABS : [];
  if (!TABS.length) return;

  /* ---------------- Flatten index for routing, pagination & search ---------------- */
  const flatPages = [];
  const tabById = new Map();
  const pageByKey = new Map();

  for (const tab of TABS) {
    tabById.set(tab.id, tab);
    const tabPages = [];
    for (const grp of tab.groups) {
      for (const page of grp.pages) {
        const entry = {
          tab,
          group: grp.label,
          ...page,
          href: `/docs/${tab.id}/${page.slug}`,
          plainText: stripHtml(page.body || ''),
        };
        tabPages.push(entry);
        flatPages.push(entry);
        pageByKey.set(`${tab.id}/${page.slug}`, entry);
      }
    }
    tab._pages = tabPages;
  }

  const LEGACY_HASH_MAP = {
    start: 'pqsol/overview',
    wallet: 'lattice-wallet/overview',
    bridge: 'torus-bridge/overview',
    markets: 'basisdex/overview',
    squads: 'pq-squads/overview',
    monetary: 'pqsol/fees-and-burn',
    rpc: 'pqsol/http-rpc',
    starter: 'pqsol/pqsol-mjs',
    consensus: 'pqsol/consensus',
    validators: 'pqnode/overview',
    programs: 'pqsol/programs',
  };

  const LEGACY_TAB_MAP = {
    core: 'pqsol',
    rpc: 'pqsol',
  };

  let currentEntry = flatPages[0];
  let liveState = {
    rpc: window.Edge.rpcUrl(),
    ws: window.Edge.rpcUrl().replace(/^http/i, 'ws'),
    genesis: 'B9Ke5rZEThwaFjaWZZpZRwgYv3XDTo8tbaguQPeL7aC5',
    shred: '38750',
    slot: null,
    entrypoint: 'pqsol.xyz:8201',
    knownValidator: 'CMb8QN7oyKTwBVbF6Z3hbEFxjhNYjNa7h3EhJHpH8LPb',
    net: null,
    manifest: null,
    staking: null,
    protocolMatrix: null,
    starterSource: '',
  };

  function stripHtml(html) {
    return String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function slugify(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'section';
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
  let tx = await rpc('getTransaction', [arg, { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'finalized' }]);
  let b64 = tx?.transaction?.[0], slot = tx?.slot, source = 'live RPC';
  if (!b64) {
    const res = await fetch(API + '/api/explorer/tx/' + encodeURIComponent(arg));
    if (!res.ok) throw new Error('Transaction not found on RPC or archive');
    const arch = await res.json();
    b64 = arch.wireBase64; slot = arch.slot; source = 'permanent archive';
  }
  console.log(JSON.stringify({ txid: arg, slot, source, wire: b64 ? parseV2Wire(b64) : null }, null, 2));
} else if (action === 'status' && arg) {
  console.log(await rpc('getSignatureStatuses', [[arg], { searchTransactionHistory: true }]));
} else {
  throw new Error('Usage: node pqsol.mjs | node pqsol.mjs inspect <V2_TXID> | node pqsol.mjs status <SIG>');
}
`;
  }

  /* ---------------- URL Route Resolution ---------------- */
  function resolveRoute(pathname, hash) {
    const cleanHash = String(hash || '').replace(/^#/, '').trim();
    const parts = String(pathname || '/docs')
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);

    // Legacy /docs#validators, /docs#rpc, etc.
    if (parts.length <= 1 && cleanHash && LEGACY_HASH_MAP[cleanHash]) {
      const mapped = pageByKey.get(LEGACY_HASH_MAP[cleanHash]);
      if (mapped) return { entry: mapped, anchor: '' };
    }

    if (parts[0] === 'docs' && parts[1]) {
      const tabId = LEGACY_TAB_MAP[parts[1]] || parts[1];
      const tab = tabById.get(tabId);
      if (tab) {
        if (parts[2]) {
          const slugAlias = parts[2] === 'getting-started' ? 'overview' : parts[2] === 'http-methods' ? 'http-rpc' : parts[2] === 'constants' ? 'registry' : parts[2];
          const exact = pageByKey.get(`${tab.id}/${slugAlias}`);
          if (exact) return { entry: exact, anchor: cleanHash };
        }
        return { entry: tab._pages[0], anchor: cleanHash };
      }
    }
    return { entry: flatPages[0], anchor: cleanHash };
  }

  /* ---------------- Render Top 11 Tabs ---------------- */
  function renderTopTabs(activeTabId) {
    const host = $('docsTabs');
    if (!host) return;
    host.innerHTML = TABS.map((t) => {
      const first = t._pages[0];
      const active = t.id === activeTabId;
      return `<a class="docs-tab${active ? ' is-active' : ''}" href="${first.href}" data-docs-nav="${first.href}"${active ? ' aria-current="true"' : ''}><span class="docs-tab-dot" aria-hidden="true"></span>${escapeHtml(t.label)}</a>`;
    }).join('');
  }

  /* ---------------- Render Left Sidebar ---------------- */
  function renderSidebar(entry) {
    const tab = entry.tab;
    const head = $('docsSidebarHead');
    if (head) {
      head.innerHTML = `
        <span class="docs-sidebar-kicker">${escapeHtml(tab.kicker || 'DOCUMENTATION')}</span>
        <strong>${escapeHtml(tab.title)}</strong>
        <p>${escapeHtml(tab.desc || '')}</p>
        ${tab.appHref ? `<a class="docs-sidebar-app-link" href="${escapeHtml(tab.appHref)}">Open ${escapeHtml(tab.appLabel || tab.label)} ↗</a>` : ''}
      `;
    }

    const tree = $('docsSidebarTree');
    if (tree) {
      tree.innerHTML = tab.groups
        .map((grp) => {
          const links = grp.pages
            .map((p) => {
              const href = `/docs/${tab.id}/${p.slug}`;
              const active = entry.tab.id === tab.id && entry.slug === p.slug;
              return `<a class="docs-sidebar-link${active ? ' is-active' : ''}" href="${href}" data-docs-nav="${href}"${active ? ' aria-current="page"' : ''}><span>${escapeHtml(p.title)}</span></a>`;
            })
            .join('');
          return `<div class="docs-nav-group">${escapeHtml(grp.label)}</div>${links}`;
        })
        .join('');
    }

    const mobileLabel = $('docsMobileLabel');
    if (mobileLabel) mobileLabel.textContent = `${tab.label} · ${entry.title}`;
  }

  /* ---------------- Enhance Code Blocks, Multi-Tab Switchers & RPC Lab ---------------- */
  function enhanceArticleDom(bodyEl) {
    // 1. Multi-tab code groups (<div class="docs-code-group" data-code-tabs>)
    bodyEl.querySelectorAll('.docs-code-group[data-code-tabs]').forEach((grp) => {
      const pres = Array.from(grp.querySelectorAll('pre[data-tab]'));
      if (!pres.length) return;
      const wrap = document.createElement('div');
      wrap.className = 'docs-code-wrap';
      const bar = document.createElement('div');
      bar.className = 'docs-code-bar';
      const tabRow = document.createElement('div');
      tabRow.className = 'docs-code-tabs';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'docs-copy-btn';
      copyBtn.textContent = 'Copy';

      let activeIdx = 0;
      const sync = () => {
        pres.forEach((p, idx) => {
          p.hidden = idx !== activeIdx;
        });
        tabRow.querySelectorAll('.docs-code-tab').forEach((b, idx) => {
          b.classList.toggle('is-active', idx === activeIdx);
        });
      };

      pres.forEach((p, idx) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'docs-code-tab';
        b.textContent = p.getAttribute('data-tab') || `Tab ${idx + 1}`;
        b.addEventListener('click', () => {
          activeIdx = idx;
          sync();
        });
        tabRow.append(b);
      });

      copyBtn.addEventListener('click', () => flashCopy(copyBtn, pres[activeIdx]?.textContent || ''));
      bar.append(tabRow, copyBtn);
      wrap.append(bar, ...pres);
      grp.replaceWith(wrap);
      sync();
    });

    // 2. Standalone <pre> blocks not already wrapped
    bodyEl.querySelectorAll('pre').forEach((pre) => {
      if (pre.closest('.docs-code-wrap') || pre.closest('.docs-rpc-lab')) return;
      const wrap = document.createElement('div');
      wrap.className = 'docs-code-wrap';
      const bar = document.createElement('div');
      bar.className = 'docs-code-bar';
      const label = document.createElement('span');
      label.textContent = pre.getAttribute('data-lang') || 'code';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'docs-copy-btn';
      btn.textContent = 'Copy';
      btn.addEventListener('click', () => flashCopy(btn, pre.textContent || ''));
      bar.append(label, btn);
      pre.parentNode.insertBefore(wrap, pre);
      wrap.append(bar, pre);
    });

    // 3. Inline data-copy / data-copy-live buttons
    bodyEl.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', () => flashCopy(btn, btn.getAttribute('data-copy') || ''));
    });
    bodyEl.querySelectorAll('[data-copy-live]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-copy-live');
        flashCopy(btn, liveState[key] || '');
      });
    });

    // 4. Interactive Live JSON-RPC Playground
    const rpcSend = $('docsRpcSend');
    const rpcMethod = $('docsRpcMethod');
    const rpcParams = $('docsRpcParams');
    const rpcOut = $('docsRpcOut');
    if (rpcSend && rpcMethod && rpcParams && rpcOut) {
      const PRESETS = {
        getGenesisHash: '[]',
        getSlot: '[{"commitment":"finalized"}]',
        getEpochInfo: '[{"commitment":"confirmed"}]',
        getInflationRate: '[]',
        getRecentPerformanceSamples: '[2]',
        getBalance: '["5YXCMi8wod6adkCQbveQiKeXqmPubw8hghtK4VioMfbC"]',
        getVersion: '[]',
        getVoteAccounts: '[{"commitment":"confirmed"}]',
      };
      rpcMethod.addEventListener('change', () => {
        rpcParams.value = PRESETS[rpcMethod.value] || '[]';
      });
      rpcSend.addEventListener('click', async () => {
        let params;
        try {
          params = JSON.parse(rpcParams.value || '[]');
        } catch {
          rpcOut.textContent = '// Error: params must be a valid JSON array.';
          return;
        }
        rpcSend.disabled = true;
        rpcSend.textContent = 'Running…';
        const t0 = performance.now();
        try {
          const res = await fetch(liveState.rpc, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: rpcMethod.value, params }),
          });
          const json = await res.json();
          const ms = Math.round(performance.now() - t0);
          rpcOut.textContent = `// HTTP ${res.status} · ${ms} ms · ${liveState.rpc}\n` + JSON.stringify(json, null, 2);
        } catch (err) {
          rpcOut.textContent = `// Request failed: ${err?.message || err}`;
        } finally {
          rpcSend.disabled = false;
          rpcSend.textContent = 'Send Request';
        }
      });
    }

    // 5. pqsol.mjs download & copy buttons
    const dlBtn = $('docsDownloadStarter');
    if (dlBtn) {
      dlBtn.addEventListener('click', () => {
        const src = liveState.starterSource || buildStarter(liveState.rpc, liveState.genesis);
        const blob = new Blob([src], { type: 'text/javascript;charset=utf-8' });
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
    const copyStarter = $('docsCopyStarter');
    const copyStarter2 = $('docsCopyStarter2');
    [copyStarter, copyStarter2].filter(Boolean).forEach((b) => {
      b.addEventListener('click', () =>
        flashCopy(b, liveState.starterSource || buildStarter(liveState.rpc, liveState.genesis))
      );
    });
  }

  async function flashCopy(btn, text) {
    if (!text) return;
    const orig = btn.textContent;
    try {
      await copyText(text);
      btn.textContent = 'Copied';
      btn.classList.add('is-copied');
      toast('Copied to clipboard', 'success', 1500);
      setTimeout(() => {
        btn.textContent = orig;
        btn.classList.remove('is-copied');
      }, 1500);
    } catch {
      toast('Copy failed', 'error');
    }
  }

  /* ---------------- Build Right "On This Page" TOC & Scrollspy ---------------- */
  let tocHeadings = [];
  function buildToc(bodyEl) {
    const list = $('docsTocList');
    if (!list) return;
    const used = new Set();
    tocHeadings = Array.from(bodyEl.querySelectorAll('h2, h3')).map((h) => {
      let id = h.id || slugify(h.textContent);
      while (used.has(id)) id += '-2';
      used.add(id);
      h.id = id;
      if (!h.querySelector('.docs-heading-anchor')) {
        const a = document.createElement('a');
        a.className = 'docs-heading-anchor';
        a.href = `#${id}`;
        a.textContent = '#';
        a.setAttribute('aria-label', `Link to ${h.textContent.trim()}`);
        a.addEventListener('click', (e) => {
          e.preventDefault();
          history.replaceState(null, '', `${currentEntry.href}#${id}`);
          h.scrollIntoView({ behavior: 'smooth', block: 'start' });
          copyText(`${location.origin}${currentEntry.href}#${id}`).catch(() => {});
          toast('Section link copied', 'success', 1400);
        });
        h.append(a);
      }
      return { id, el: h, level: h.tagName === 'H3' ? 3 : 2, label: h.textContent.replace(/#$/, '').trim() };
    });

    list.innerHTML = tocHeadings
      .map(
        (h) =>
          `<a href="#${h.id}" class="${h.level === 3 ? 'is-h3' : ''}" data-toc-id="${h.id}">${escapeHtml(h.label)}</a>`
      )
      .join('');
    updateScrollspy();
  }

  function updateScrollspy() {
    const bar = $('docsProgressBar');
    const pctEl = $('docsTocPct');
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const pct = Math.max(0, Math.min(100, (window.scrollY / maxScroll) * 100));
    if (bar) bar.style.width = `${pct.toFixed(1)}%`;
    if (pctEl) pctEl.textContent = `${Math.round(pct)}%`;

    if (!tocHeadings.length) return;
    let current = tocHeadings[0];
    for (const h of tocHeadings) {
      if (h.el.getBoundingClientRect().top <= 115) current = h;
    }
    const list = $('docsTocList');
    if (!list) return;
    list.querySelectorAll('a[data-toc-id]').forEach((a) => {
      a.classList.toggle('is-current', Boolean(current && a.getAttribute('data-toc-id') === current.id));
    });
  }

  /* ---------------- Render Page Content + Prev/Next ---------------- */
  function renderPage(entry, { push = false, anchor = '' } = {}) {
    currentEntry = entry;
    if (push) {
      history.pushState({ href: entry.href }, '', entry.href + (anchor ? `#${anchor}` : ''));
    }

    document.title = `${entry.title} · ${entry.tab.label} Docs · PQSOL`;
    renderTopTabs(entry.tab.id);
    renderSidebar(entry);

    const crumb = $('docsCrumb');
    if (crumb) {
      crumb.innerHTML = `<a href="/docs" data-docs-nav="/docs/pqsol/overview">Docs</a><span>/</span><a href="${entry.tab._pages[0].href}" data-docs-nav="${entry.tab._pages[0].href}">${escapeHtml(entry.tab.label)}</a><span>/</span><b>${escapeHtml(entry.title)}</b>`;
    }

    const openApp = $('docsOpenApp');
    if (openApp) {
      if (entry.tab.appHref) {
        openApp.hidden = false;
        openApp.href = entry.tab.appHref;
        openApp.textContent = `Open ${entry.tab.appLabel || entry.tab.label} ↗`;
      } else {
        openApp.hidden = true;
      }
    }

    const body = $('docsBody');
    if (body) {
      body.innerHTML = `
        <h1>${escapeHtml(entry.title)}</h1>
        <p class="docs-lead">${escapeHtml(entry.summary || '')}</p>
        ${entry.body || ''}
      `;
      enhanceArticleDom(body);
      applyLiveHydration();
      buildToc(body);
    }

    // Prev / Next pagination across all docs pages
    const pager = $('docsPager');
    if (pager) {
      const idx = flatPages.indexOf(entry);
      const prev = idx > 0 ? flatPages[idx - 1] : null;
      const next = idx >= 0 && idx < flatPages.length - 1 ? flatPages[idx + 1] : null;
      pager.innerHTML = `
        ${prev ? `<a class="docs-pager-card" href="${prev.href}" data-docs-nav="${prev.href}"><small>← Previous · ${escapeHtml(prev.tab.label)}</small><strong>${escapeHtml(prev.title)}</strong></a>` : '<div></div>'}
        ${next ? `<a class="docs-pager-card is-next" href="${next.href}" data-docs-nav="${next.href}"><small>Next · ${escapeHtml(next.tab.label)} →</small><strong>${escapeHtml(next.title)}</strong></a>` : '<div></div>'}
      `;
    }

    // Close mobile sidebar if open
    const sidebar = $('docsSidebar');
    const toggle = $('docsMobileToggle');
    if (sidebar && sidebar.classList.contains('is-open')) {
      sidebar.classList.remove('is-open');
      if (toggle) toggle.setAttribute('aria-expanded', 'false');
    }

    const shell = $('docsShell');
    if (shell && shell.hidden) shell.hidden = false;

    if (anchor) {
      const target = document.getElementById(anchor);
      if (target) {
        target.scrollIntoView({ behavior: 'auto', block: 'start' });
        updateScrollspy();
        return;
      }
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
    updateScrollspy();
  }

  /* ---------------- Live On-Chain Hydration ---------------- */
  function applyLiveHydration() {
    document.querySelectorAll('[data-live]').forEach((el) => {
      const k = el.getAttribute('data-live');
      if (liveState[k]) el.textContent = String(liveState[k]);
    });

    if ($('docsLiveRpc')) $('docsLiveRpc').textContent = liveState.rpc.replace(/^https?:\/\//, '');
    if ($('docsLiveSlot') && liveState.slot) $('docsLiveSlot').textContent = Number(liveState.slot).toLocaleString('en-US');
    if ($('docsLiveShred') && liveState.shred) $('docsLiveShred').textContent = String(liveState.shred);

    const starterPre = $('docsStarterSource');
    if (starterPre) {
      liveState.starterSource = buildStarter(liveState.rpc, liveState.genesis);
      starterPre.textContent = liveState.starterSource;
    }

    const regHost = $('docsLiveRegistry');
    if (regHost) {
      const net = liveState.net || {};
      const m = liveState.manifest || {};
      const fw = liveState.staking?.wallets || {};
      const matrixList = Array.isArray(liveState.protocolMatrix?.protocols) ? liveState.protocolMatrix.protocols : [];
      const matrixById = new Map(matrixList.map((p) => [p.id, p]));
      const bootstrapVote = liveState.staking?.validators?.find((v) => v.isBootstrap)?.votePubkey || 'g4Jd7B3a1gDtRuFbYytEPngwdS7Ryva9VwtUygXToRR';
      const squadsPid = net.squadsProgramId || m.squadsProgramId || matrixById.get('pq-squads')?.programId || '7Yz2UXgftVQnokTooQPxiZdtqyVAFdB2GyBEma9Esf7m';
      const stakePoolPid = net.stakePoolProgramId || m.stakePoolProgramId || matrixById.get('pq-stake-pool')?.programId || '7SEYZU9fwDGscDoC1EkVpQjwJpMva558nBxk9RH8ndyZ';
      const rows = [
        ['Public JSON-RPC', liveState.rpc],
        ['WebSocket PubSub', liveState.ws],
        ['Live Pump Callouts WS', liveState.ws.replace(/\/rpc\/?$/, '/ws/pump')],
        ['Live Explorer Metrics WS', liveState.ws.replace(/\/rpc\/?$/, '/ws/explorer')],
        ['Genesis hash', liveState.genesis],
        ['Shred version', String(liveState.shred)],
        ['Gossip entrypoint', liveState.entrypoint],
        ['Bootstrap validator identity', liveState.knownValidator],
        ['Bootstrap validator vote account', bootstrapVote],
        ['L1 SBPFv3 Upgrade Authority (ML-DSA-44)', m.l1UpgradeAuthority || '3yA5HzfPHnVWEURMf8TrtX51u6TabwhsUdP7Lc14Wmke'],
        ['Solana Mainnet PQSOL mint', m.mainnetMint || net.mainnetMint || 'kDSSosY1N6kYikrfgfLUnE587xqgXKZtdKjeXAupump'],
        ['TorusBridge L1 program (edge-bridge · SBPFv3)', net.bridgeProgramId || m.bridgeProgramId || matrixById.get('edge-bridge')?.programId || 'ASQwY8JA3ieFwCwZQ16Ux4WUpTrn9CyoZjUSTuxXbq1V'],
        ['TorusBridge config PDA', m.bridgeConfigPda || 'Bri8puQyC3qKG7gLwocjDJXpdkDjf2dxRaZdAaPSGDHG'],
        ['TorusBridge vault PDA (1,000,000,000 PQSOL)', m.bridgeVaultPda || '5YXCMi8wod6adkCQbveQiKeXqmPubw8hghtK4VioMfbC'],
        ['Mainnet XMSS Vault program (edge-mainnet-vault · SBPFv0)', m.mainnetPqVaultProgramId || matrixById.get('edge-mainnet-vault')?.programId || '56j7apaSE8wDSJBNuCSFavNEPAeYFEn6WTWXLFus8ABC'],
        ['Mainnet XMSS Vault ATA', m.mainnetBridgeVault || 'Tmzyc3vkaB2Mi8A7q5JAP7BgzVtrM2gp9CXDdqiKP98'],
        ['LocusPad & BasisDEX program (edge-amm · SBPFv3)', net.ammProgramId || m.ammProgramId || matrixById.get('pq-pump')?.programId || '6KVLS1MCAWVFaVvEKWT7YePB93QcFiP4aRnJCNMAp35K'],
        ['Permanent BurnSink PDA (80% app fees)', m.edgenet?.burnSinkPda || m.burnSinkPda || '5QJEtH3ZZYzsgqruUA5QhjsmfwyGGKj2UH7jxyXVFuXd'],
        ['Protocol Treasury PDA (20% app fees)', m.edgenet?.treasuryPda || m.treasuryPda || 'F5rGNALvz9aSLXTts11Sw7sbhLMBb6sHP12Vqupjg8yh'],
        ['Latch, Streams & Airdrop program (edge-escrow · SBPFv3)', net.escrowProgramId || m.escrowProgramId || matrixById.get('edge-escrow')?.programId || '6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS'],
        ['PQNS program (edge-names · SBPFv3)', net.namesProgramId || m.namesProgramId || matrixById.get('edge-names')?.programId || '8GnTdD3aTFvvfZZtVmSqvkq9W2CVWLvgoxkY8dki9ZSE'],
        ['PQ Squads v4 program (pq-squads · SBPFv3)', squadsPid],
        ['StakePQ Liquid Staking program (pq-stake-pool · SBPFv3)', stakePoolPid],
        ['StakePQ PoolConfig PDA', m.stakePoolConfigPda || '3xS1UpX1Lvd6syhN23kr5sdmSGDNJ8ppHSy5tykcFGka'],
        ['StakePQ stPQSOL Mint PDA', m.stPqsolMintPda || '9MnvTeRRtXsoCYaf33iXb9GAAPmMAfvW2eZreqyJR96L'],
        ['StakePQ ReserveVault PDA', m.stakePoolReservePda || 'EbgjZZ87t69U2qRiaR8cyyPUsLzBxun6S7AizGHvT5pV'],
        ['StakePQ ValidatorList PDA (max 32 validators)', '9r3Ms4RtpKkPKULdR7CbbWxMXxcVtkBeBXeUJY3HS6p6'],
        ['StakePQ rewards pool (70% · ML-DSA-44)', fw.stakingRewardsPool?.address || 'DHmqskJ6wuttWciVB8UyjpoHNYTHDSdHvLR4CtomEdAN'],
        ['Grants & bounties wallet (27% · ML-DSA-44)', fw.grantsBountiesWallet?.address || '9SmCyd1TBA7ysXCVi3BCdwM2CDHaUitGZjkTpvHPtrYQ'],
        ['Foundation & core ops (3% · ML-DSA-44)', fw.foundationWallet?.address || '1479c5ep2ycYTZmHRcUEosLn6Lzpg2J24HPhg2tdYcS'],
      ];
      regHost.innerHTML = rows
        .map(
          ([label, val], i) => `
            <div class="docs-ref-row">
              <strong>${escapeHtml(label)}</strong>
              <button type="button" class="docs-copy-btn" data-reg-copy="${i}">Copy</button>
              <code>${escapeHtml(val)}</code>
            </div>`
        )
        .join('');
      regHost.querySelectorAll('[data-reg-copy]').forEach((btn) => {
        const idx = Number(btn.getAttribute('data-reg-copy'));
        btn.addEventListener('click', () => flashCopy(btn, rows[idx]?.[1] || ''));
      });
    }
  }

  async function fetchLiveData() {
    try {
      const [netRes, manRes, stakeRes, matrixRes] = await Promise.allSettled([
        apiGet('/api/network'),
        apiGet('/bridge-programs.json'),
        apiGet('/api/staking'),
        apiGet('/api/pq/protocol-matrix'),
      ]);
      if (netRes.status === 'fulfilled' && netRes.value) {
        const net = netRes.value;
        liveState.net = net;
        if (net.genesisHash) liveState.genesis = net.genesisHash;
        if (net.shredVersion) liveState.shred = net.shredVersion;
        if (net.slot) liveState.slot = net.slot;
        if (net.gossipEntrypoint) liveState.entrypoint = net.gossipEntrypoint;
        if (net.bootstrapValidator) liveState.knownValidator = net.bootstrapValidator;
      }
      if (manRes.status === 'fulfilled' && manRes.value) liveState.manifest = manRes.value;
      if (stakeRes.status === 'fulfilled' && stakeRes.value) liveState.staking = stakeRes.value;
      if (matrixRes.status === 'fulfilled' && matrixRes.value) liveState.protocolMatrix = matrixRes.value;
      applyLiveHydration();
    } catch {}
  }

  /* ---------------- Copy Page as Markdown ---------------- */
  function pageToMarkdown(entry) {
    const body = $('docsBody');
    if (!body) return `# ${entry.title}\n\n${entry.summary}`;
    const lines = [`# ${entry.title}`, '', entry.summary || '', '', `Source: ${location.origin}${entry.href}`, ''];
    body.querySelectorAll('h2, h3, p, pre, li').forEach((el) => {
      if (el.closest('.docs-rpc-lab') || el.classList.contains('docs-lead')) return;
      const tag = el.tagName;
      const txt = el.textContent.replace(/#$/, '').trim();
      if (!txt) return;
      if (tag === 'H2') lines.push('', `## ${txt}`, '');
      else if (tag === 'H3') lines.push('', `### ${txt}`, '');
      else if (tag === 'PRE') lines.push('```', txt, '```', '');
      else if (tag === 'LI') lines.push(`- ${txt}`);
      else if (tag === 'P') lines.push(txt, '');
    });
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  /* ---------------- Full-Text Docs Search Modal ---------------- */
  let searchSelected = 0;
  let searchMatches = [];

  function openSearch() {
    const modal = $('docsSearchModal');
    const input = $('docsSearchInput');
    if (!modal || !input) return;
    modal.hidden = false;
    input.value = '';
    renderSearchResults('');
    setTimeout(() => input.focus(), 10);
  }

  function closeSearch() {
    const modal = $('docsSearchModal');
    if (modal) modal.hidden = true;
  }

  function renderSearchResults(query) {
    const host = $('docsSearchResults');
    if (!host) return;
    const q = String(query || '').trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];

    searchMatches = flatPages
      .map((p) => {
        if (!terms.length) return { p, score: 1 };
        const hay = `${p.tab.label} ${p.title} ${p.summary} ${p.keywords || ''} ${(p.pills || []).join(' ')} ${p.plainText}`.toLowerCase();
        let score = 0;
        for (const t of terms) {
          if (!hay.includes(t)) return null;
          if (p.title.toLowerCase().includes(t)) score += 10;
          if (p.tab.label.toLowerCase().includes(t)) score += 6;
          if ((p.keywords || '').toLowerCase().includes(t)) score += 5;
          score += 1;
        }
        return { p, score };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score)
      .slice(0, 14)
      .map((x) => x.p);

    searchSelected = 0;
    if (!searchMatches.length) {
      host.innerHTML = `<div class="docs-search-empty">No docs matched "${escapeHtml(q)}". Try "ML-DSA-44", "XMSS", "getTransaction", "BurnSink", or "join.sh".</div>`;
      return;
    }
    host.innerHTML = searchMatches
      .map(
        (p, i) => `
          <a class="docs-search-item${i === 0 ? ' is-selected' : ''}" href="${p.href}" data-search-idx="${i}">
            <div class="docs-search-item-top">
              <strong>${escapeHtml(p.title)}</strong>
              <span class="docs-search-item-tab">${escapeHtml(p.tab.label)} · ${escapeHtml(p.group)}</span>
            </div>
            <span>${escapeHtml(p.summary)}</span>
          </a>`
      )
      .join('');
  }

  function syncSearchSelection() {
    const items = document.querySelectorAll('#docsSearchResults .docs-search-item');
    items.forEach((el, i) => {
      el.classList.toggle('is-selected', i === searchSelected);
      if (i === searchSelected) el.scrollIntoView({ block: 'nearest' });
    });
  }

  /* ---------------- Global Event Wiring ---------------- */
  document.addEventListener('click', (e) => {
    const navLink = e.target.closest('a[href^="/docs"]');
    if (navLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      const url = new URL(navLink.href, location.origin);
      if (url.pathname === '/docs' || url.pathname.startsWith('/docs/')) {
        e.preventDefault();
        closeSearch();
        const { entry, anchor } = resolveRoute(url.pathname, url.hash);
        renderPage(entry, { push: true, anchor });
      }
      return;
    }
    if (e.target.closest('[data-close-docs-search]')) {
      closeSearch();
    }
  });

  window.addEventListener('popstate', () => {
    const { entry, anchor } = resolveRoute(location.pathname, location.hash);
    renderPage(entry, { push: false, anchor });
  });

  window.addEventListener('hashchange', () => {
    const clean = location.hash.replace(/^#/, '');
    if (clean && LEGACY_HASH_MAP[clean]) {
      const { entry } = resolveRoute('/docs', location.hash);
      history.replaceState({ href: entry.href }, '', entry.href);
      renderPage(entry, { push: false });
    }
  });

  window.addEventListener('scroll', updateScrollspy, { passive: true });
  window.addEventListener('resize', updateScrollspy, { passive: true });

  const copyMdBtn = $('docsCopyMd');
  if (copyMdBtn) {
    copyMdBtn.addEventListener('click', () => flashCopy(copyMdBtn, pageToMarkdown(currentEntry)));
  }

  const searchOpenBtn = $('docsSearchOpen');
  const mobileSearchBtn = $('docsMobileSearch');
  if (searchOpenBtn) searchOpenBtn.addEventListener('click', openSearch);
  if (mobileSearchBtn) mobileSearchBtn.addEventListener('click', openSearch);

  const mobileToggle = $('docsMobileToggle');
  if (mobileToggle) {
    mobileToggle.addEventListener('click', () => {
      const sb = $('docsSidebar');
      if (!sb) return;
      const open = sb.classList.toggle('is-open');
      mobileToggle.setAttribute('aria-expanded', String(open));
    });
  }

  const searchInput = $('docsSearchInput');
  if (searchInput) {
    searchInput.addEventListener('input', () => renderSearchResults(searchInput.value));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSearch();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (searchMatches.length) {
          searchSelected = (searchSelected + 1) % searchMatches.length;
          syncSearchSelection();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (searchMatches.length) {
          searchSelected = (searchSelected - 1 + searchMatches.length) % searchMatches.length;
          syncSearchSelection();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = searchMatches[searchSelected];
        if (chosen) {
          closeSearch();
          renderPage(chosen, { push: true });
        }
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    const modal = $('docsSearchModal');
    if (e.key === 'Escape' && modal && !modal.hidden) {
      closeSearch();
      return;
    }
    if (
      e.key === '/' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !/^(INPUT|TEXTAREA|SELECT)$/i.test(document.activeElement?.tagName || '')
    ) {
      e.preventDefault();
      openSearch();
    }
  });

  /* ---------------- Boot ---------------- */
  const initial = resolveRoute(location.pathname, location.hash);
  // Canonicalize legacy /docs#... hashes cleanly in URL bar
  if (location.hash && LEGACY_HASH_MAP[location.hash.slice(1)]) {
    history.replaceState({ href: initial.entry.href }, '', initial.entry.href);
  }
  renderPage(initial.entry, { push: false, anchor: initial.anchor });
  fetchLiveData();
})();
