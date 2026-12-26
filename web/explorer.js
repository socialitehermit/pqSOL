/* Built-in explorer: /explorer, /explorer/tx/:sig, /explorer/address/:addr. */
(() => {
  const Edge = window.Edge;
  const { apiGet, rpcCall, rpcUrl, fmt, escapeHtml, copyPill, addressLink, txLink, isValidAddress, isValidSignature, isV2TxId } = Edge;
  const $ = (id) => document.getElementById(id);
  const content = $('explorerContent');
  let refreshTimer = null;
  let statsRefreshTimer = null;
  let currentToken = 0;
  let activeBlockStrip = null;
  let firehoseWs = null;
  let firehoseReconnectTimer = null;
  let firehoseAttempts = 0;
  let homeHashScrolled = false;

  const SHRED_PAYLOAD_BYTES = 1228;
  const V2_MAX_WIRE_BYTES = 4928;
  const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const SPL_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

  const PROTOCOL_APP_LINKS = Object.freeze({
    'edge-bridge': { href: '/bridge', label: 'TorusBridge' },
    'edge-mainnet-vault': { href: '/bridge', label: 'XMSS Vault' },
    'pq-pump': { href: '/launchpad', label: 'LocusPad' },
    'pq-pumpswap': { href: '/markets', label: 'BasisDEX' },
    'pq-squads': { href: '/multisig', label: 'PQ Squads' },
    'pq-streamflow': { href: '/schedules', label: 'Streams' },
    'edge-escrow': { href: '/schedules', label: 'Latch' },
    'edge-names': { href: '/names', label: 'PQNS' },
    'pq-stake-pool': { href: '/stake', label: 'StakePQ' },
  });

  function destroyFirehose() {
    if (firehoseReconnectTimer) {
      clearTimeout(firehoseReconnectTimer);
      firehoseReconnectTimer = null;
    }
    if (firehoseWs) {
      const ws = firehoseWs;
      firehoseWs = null;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch {}
    }
  }

  function destroyBlockStrip() {
    if (activeBlockStrip) {
      try { activeBlockStrip.destroy(); } catch {}
      activeBlockStrip = null;
    }
  }

  function maybeScrollHomeHash() {
    if (homeHashScrolled) return;
    const h = location.hash;
    if (h !== '#pq-stats' && h !== '#pq-matrix') return;
    const target = document.getElementById(h.slice(1));
    if (target) {
      homeHashScrolled = true;
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function bottleneckClass(bottleneck) {
    if (bottleneck === 'shred-bandwidth') return 'is-bw';
    if (bottleneck === 'compute-units') return 'is-cu';
    return 'is-ok';
  }

  function bottleneckLabel(bottleneck) {
    if (bottleneck === 'shred-bandwidth') return 'Shred BW';
    if (bottleneck === 'compute-units') return 'Compute';
    return 'Balanced';
  }

  function mountFirehoseBanner(token) {
    destroyFirehose();
    const host = $('explorerFirehose');
    if (!host) return;
    host.innerHTML = `
      <section class="pqscan-firehose" aria-label="Live PQScan WebSocket firehose">
        <div class="pqscan-fh-left">
          <span class="pqscan-fh-dot is-warn" id="fhDot"></span>
          <div>
            <div class="pqscan-fh-title" id="fhStatus">Connecting firehose…</div>
            <div class="pqscan-fh-sub">wss · /ws/explorer · finalized slot metrics</div>
          </div>
        </div>
        <div class="pqscan-fh-metrics">
          <div class="pqscan-fh-stat"><span>Finalized slot</span><a id="fhSlot" href="/explorer">—</a></div>
          <div class="pqscan-fh-stat"><span>Txs</span><b id="fhTxCount">—</b></div>
          <div class="pqscan-fh-stat"><span>V2 ML-DSA-44</span><b id="fhV2Pct">—</b></div>
          <div class="pqscan-fh-stat"><span>Turbine shreds</span><b id="fhShreds">—</b></div>
          <div class="pqscan-fh-stat"><span>Blowup</span><b id="fhBlowup">—</b></div>
          <span class="pqscan-fh-pill" id="fhBottleneck">Waiting</span>
        </div>
      </section>`;

    const setStatus = (cls, text) => {
      const dot = $('fhDot');
      const label = $('fhStatus');
      if (dot) dot.className = `pqscan-fh-dot ${cls}`;
      if (label) label.textContent = text;
    };

    const connect = () => {
      if (token !== currentToken) return;
      if (typeof WebSocket !== 'function') {
        setStatus('is-warn', 'WebSocket unavailable');
        return;
      }
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}/ws/explorer`;
      let ws;
      try {
        ws = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      firehoseWs = ws;

      ws.onopen = () => {
        if (token !== currentToken || firehoseWs !== ws) return;
        firehoseAttempts = 0;
        setStatus('is-live', 'Live firehose');
      };

      ws.onmessage = (event) => {
        if (token !== currentToken || firehoseWs !== ws) return;
        let msg = null;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!msg || msg.type !== 'block-metrics') return;

        const slotEl = $('fhSlot');
        if (slotEl && msg.slot != null) {
          slotEl.textContent = `#${fmt.slot(msg.slot)}`;
          slotEl.href = blockLink(msg.slot);
        }
        const m = msg.metrics;
        const txEl = $('fhTxCount');
        const v2El = $('fhV2Pct');
        const shredEl = $('fhShreds');
        const blowupEl = $('fhBlowup');
        const pillEl = $('fhBottleneck');
        if (!m) {
          if (txEl) txEl.textContent = '0';
          if (v2El) v2El.textContent = '—';
          if (shredEl) shredEl.textContent = '0';
          if (blowupEl) blowupEl.textContent = '1.00×';
          if (pillEl) {
            pillEl.className = 'pqscan-fh-pill is-ok';
            pillEl.textContent = 'Empty slot';
          }
          return;
        }
        const txCount = Number(m.txCount ?? 0);
        const mlDsaTxCount = Number(m.mlDsaTxCount ?? 0);
        const v2Pct = txCount > 0 ? `${Math.round((mlDsaTxCount / txCount) * 100)}%` : '0%';
        const shreds = Number(m.totalDataShreds ?? 0);
        const blowup = Number(m.blockBlowupRatio ?? 1);
        if (txEl) txEl.textContent = fmt.num(txCount);
        if (v2El) v2El.textContent = v2Pct;
        if (shredEl) shredEl.textContent = `${fmt.num(shreds)} (${fmt.num(SHRED_PAYLOAD_BYTES)} B)`;
        if (blowupEl) blowupEl.textContent = `${blowup.toFixed(2)}×`;
        if (pillEl) {
          pillEl.className = `pqscan-fh-pill ${bottleneckClass(m.bottleneck)}`;
          pillEl.textContent = bottleneckLabel(m.bottleneck);
        }
      };

      ws.onerror = () => {
        if (token !== currentToken || firehoseWs !== ws) return;
        setStatus('is-warn', 'Reconnecting firehose…');
      };

      ws.onclose = () => {
        if (token !== currentToken || firehoseWs !== ws) return;
        firehoseWs = null;
        setStatus('is-warn', 'Reconnecting firehose…');
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (token !== currentToken || firehoseReconnectTimer) return;
      firehoseAttempts += 1;
      const delay = Math.min(10000, Math.round(1500 * Math.pow(1.6, firehoseAttempts - 1)));
      firehoseReconnectTimer = setTimeout(() => {
        firehoseReconnectTimer = null;
        connect();
      }, delay);
    };

    connect();
  }

  async function loadProgramStats(token) {
    const host = $('pq-stats');
    if (!host) return;
    try {
      const data = await apiGet('/api/pq/program-stats');
      if (token !== currentToken) return;
      const programs = Array.isArray(data?.programs) ? data.programs : [];
      const totalTxs = Number(data?.totalTxs ?? 0);
      const totalV2 = Number(data?.totalVerifiedV2Txs ?? 0);
      const adoptPct = Number(data?.v2AdoptionPct ?? 0);
      const avgWire = Number(data?.avgV2WireBytes ?? 0);
      host.innerHTML = `
        <section class="pqscan-section" aria-labelledby="pqStatsTitle">
          <div class="pqscan-section-head">
            <div>
              <h2 id="pqStatsTitle">Program PQ Adoption Stats</h2>
              <p>Verified ML-DSA-44 Transaction V2 adoption and average wire size across indexed PQSOL programs.</p>
            </div>
            <div class="pqscan-matrix-meta">
              <span>tx_archive: ${fmt.num(data?.archiveCounts?.txArchive ?? 0)}</span>
              <span>pq_tx_archive: ${fmt.num(data?.archiveCounts?.pqTxArchive ?? 0)}</span>
            </div>
          </div>
          <div class="pqscan-kpi-grid">
            <div class="pqscan-kpi">
              <span>Verified V2 Txs</span>
              <b>${fmt.num(totalV2)}</b>
              <small>ML-DSA-44 · FIPS-204</small>
            </div>
            <div class="pqscan-kpi">
              <span>Overall V2 Adoption</span>
              <b>${adoptPct.toFixed(1)}%</b>
              <small>Of ${fmt.num(totalTxs)} indexed txs</small>
            </div>
            <div class="pqscan-kpi">
              <span>Avg V2 Wire Bytes</span>
              <b>${avgWire > 0 ? `${fmt.num(Math.round(avgWire))} B` : '—'}</b>
              <small>Cap: ${fmt.num(V2_MAX_WIRE_BYTES)} B (4 shreds)</small>
            </div>
            <div class="pqscan-kpi">
              <span>Active Programs</span>
              <b>${fmt.num(programs.length)}</b>
              <small>With indexed activity</small>
            </div>
          </div>
          ${
            programs.length
              ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Program</th><th class="num">Total Txs</th><th class="num">V2 Txs</th><th class="num">V2 Adoption</th><th class="num">Avg V2 Wire</th></tr></thead><tbody>${programs
                  .map((p) => {
                    const pct = Math.max(0, Math.min(100, Number(p.v2AdoptionPct ?? 0)));
                    const title = p.label || p.program || 'Unknown';
                    const idLink = isValidAddress(p.programId)
                      ? ` <a class="mono tiny muted" href="${addressLink(p.programId)}">${escapeHtml(fmt.shortAddr(p.programId, 5, 5))}</a>`
                      : '';
                    return `<tr>
                      <td><strong>${escapeHtml(title)}</strong><div class="tiny muted mono">${escapeHtml(p.program || '')}${idLink}</div></td>
                      <td class="num mono">${fmt.num(p.totalTxs ?? 0)}</td>
                      <td class="num mono">${fmt.num(p.v2Txs ?? 0)}</td>
                      <td class="num mono"><span class="pqscan-bar-track is-pq"><i style="width:${pct.toFixed(1)}%"></i></span>${pct.toFixed(1)}%</td>
                      <td class="num mono">${Number(p.avgV2WireBytes ?? 0) > 0 ? `${fmt.num(Math.round(p.avgV2WireBytes))} B` : '—'}</td>
                    </tr>`;
                  })
                  .join('')}</tbody></table></div>`
              : `<div class="empty">${data?.hasDb === false ? 'Program stats database unavailable.' : 'No indexed program transactions yet.'}</div>`
          }
        </section>`;
      maybeScrollHomeHash();
    } catch {
      if (token !== currentToken) return;
      host.innerHTML = `<section class="pqscan-section"><div class="pqscan-section-head"><div><h2>Program PQ Adoption Stats</h2><p>Unable to load <code>/api/pq/program-stats</code>.</p></div></div></section>`;
    }
  }

  async function loadProtocolMatrix(token) {
    const host = $('pq-matrix');
    if (!host) return;
    try {
      const data = await apiGet('/api/pq/protocol-matrix');
      if (token !== currentToken) return;
      const protocols = Array.isArray(data?.protocols) ? data.protocols : [];
      const capBytes = Number(data?.v2MaxWireBytes ?? V2_MAX_WIRE_BYTES);
      const shredBytes = Number(data?.shredPayloadBytes ?? SHRED_PAYLOAD_BYTES);
      host.innerHTML = `
        <section class="pqscan-section" aria-labelledby="pqMatrixTitle">
          <div class="pqscan-section-head">
            <div>
              <h2 id="pqMatrixTitle">PQ Protocol Replacement Matrix</h2>
              <p>All ${fmt.num(data?.protocolCount ?? protocols.length)} core Solana protocols that break under ML-DSA-44 wire limits vs PQSOL’s live SBPFv3 / XMSS replacements.</p>
            </div>
            <div class="pqscan-matrix-meta">
              <span>V2 Cap: ${fmt.num(capBytes)} B</span>
              <span>Shred: ${fmt.num(shredBytes)} B</span>
              <span>ML-DSA-44 sig: ${fmt.num(data?.mlDsa44TypedSigBytes ?? 0)} B</span>
            </div>
          </div>
          ${
            protocols.length
              ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>PQSOL Replacement</th><th>Breaks Upstream</th><th>Runtime / Program</th><th class="num">PQ Wire</th><th>Upstream Wire</th><th>App</th></tr></thead><tbody>${protocols
                  .map((p) => {
                    const app = PROTOCOL_APP_LINKS[p.id];
                    const wireText = p.pqWireBytes != null
                      ? `${fmt.num(p.pqWireBytes)} B<br><span class="${p.fitsV2Cap ? 'pqscan-fit-ok' : 'pqscan-fit-warn'}">${p.fitsV2Cap ? `Fits ${fmt.num(capBytes)} B` : `Over ${fmt.num(capBytes)} B`}</span>`
                      : '<span class="muted">External / L1</span>';
                    const elfText = p.elfBytes ? ` · ${(Number(p.elfBytes) / 1024).toFixed(1)} KB` : '';
                    const progHtml = isValidAddress(p.programId)
                      ? `<a class="mono tiny" href="${addressLink(p.programId)}">${escapeHtml(fmt.shortAddr(p.programId, 6, 6))}</a>`
                      : '<span class="muted tiny">Pending</span>';
                    const statusBadge = p.deployed
                      ? '<span class="badge badge-soft-mint">Live</span>'
                      : '<span class="badge badge-neutral">Pending</span>';
                    return `<tr>
                      <td><strong>${escapeHtml(p.name || p.id)}</strong>${p.notes ? `<span class="pqscan-note">${escapeHtml(p.notes)}</span>` : ''}</td>
                      <td class="tiny">${escapeHtml(p.upstream || '—')}</td>
                      <td><div>${statusBadge} <span class="mono tiny">${escapeHtml(p.runtime || '—')}${escapeHtml(elfText)}</span></div><div style="margin-top:4px">${progHtml}</div></td>
                      <td class="num mono tiny">${wireText}</td>
                      <td class="tiny muted mono">${escapeHtml(p.upstreamWireBytes || '—')}</td>
                      <td>${app ? `<a class="pqscan-app-link" href="${app.href}">${escapeHtml(app.label)} ↗</a>` : '—'}</td>
                    </tr>`;
                  })
                  .join('')}</tbody></table></div>`
              : '<div class="empty">Protocol matrix unavailable.</div>'
          }
        </section>`;
      maybeScrollHomeHash();
    } catch {
      if (token !== currentToken) return;
      host.innerHTML = `<section class="pqscan-section"><div class="pqscan-section-head"><div><h2>PQ Protocol Replacement Matrix</h2><p>Unable to load <code>/api/pq/protocol-matrix</code>.</p></div></div></section>`;
    }
  }

  function safeImageUrl(url) {
    if (typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('/')) return trimmed;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return trimmed;
    } catch {}
    return '';
  }

  function tokenAvatarHtml(t) {
    const isSt = t?.type === 'stPQSOL';
    const sym = String(t?.symbol || '?').replace(/[^\w$]/g, '');
    const initials = (sym.slice(0, 2) || 'T').toUpperCase();
    const imgUrl = safeImageUrl(t?.imageUrl);
    if (imgUrl) {
      return `<span class="pqscan-tok-avatar${isSt ? ' is-st' : ''}"><img src="${escapeHtml(imgUrl)}" alt="" loading="lazy" onerror="this.remove();this.parentNode.textContent='${escapeHtml(initials)}'" /></span>`;
    }
    return `<span class="pqscan-tok-avatar${isSt ? ' is-st' : ''}">${escapeHtml(initials)}</span>`;
  }

  function renderTokensTableHtml(tokens) {
    if (!tokens.length) {
      return '<div class="empty">No tokens indexed yet.</div>';
    }
    return `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th class="num">#</th><th>Token</th><th>Type</th><th>Mint</th><th class="num">Trades</th><th class="num">Volume ($PQSOL)</th><th>Action</th></tr></thead><tbody>${tokens
      .map((t) => {
        const isSt = t.type === 'stPQSOL';
        const mint = String(t.mint || '');
        const volNum = Number(t.volumeEdge ?? 0);
        const volText = Number.isFinite(volNum) ? volNum.toLocaleString('en-US', { minimumFractionDigits: volNum > 0 && volNum < 0.01 ? 4 : 2, maximumFractionDigits: volNum < 1 ? 4 : 2 }) : '0.00';
        const badge = isSt
          ? '<span class="badge badge-pq">stPQSOL</span>'
          : '<span class="badge badge-neutral">Token</span>';
        const actionHref = isSt ? '/stake' : `/coin/${encodeURIComponent(mint)}`;
        const actionLabel = isSt ? 'Stake ↗' : 'Trade ↗';
        return `<tr>
          <td class="num mono muted">${fmt.num(t.rank ?? 0)}</td>
          <td><div class="pqscan-tok-cell">${tokenAvatarHtml(t)}<div><strong>${escapeHtml(t.symbol || 'Token')}</strong><div class="tiny muted">${escapeHtml(t.name || mint)}</div></div></div></td>
          <td>${badge}</td>
          <td>${isValidAddress(mint) ? `${copyPill(mint, { short: true, mono: true })} <a class="tiny" href="${addressLink(mint)}">Explorer ↗</a>` : escapeHtml(mint || '—')}</td>
          <td class="num mono">${fmt.num(t.tradeCount ?? 0)}</td>
          <td class="num mono">${escapeHtml(volText)} PQSOL</td>
          <td><a class="pqscan-app-link${isSt ? ' is-stake' : ''}" href="${actionHref}">${actionLabel}</a></td>
        </tr>`;
      })
      .join('')}</tbody></table></div>`;
  }

  async function loadTokensPreview(token) {
    const host = $('pq-tokens-preview');
    if (!host) return;
    try {
      const data = await apiGet('/api/pq/tokens');
      if (token !== currentToken) return;
      const all = Array.isArray(data?.tokens) ? data.tokens : [];
      const top = all.slice(0, 6);
      host.innerHTML = `
        <section class="pqscan-section" aria-labelledby="pqTokensPreviewTitle">
          <div class="pqscan-section-head">
            <div>
              <h2 id="pqTokensPreviewTitle">Top Tokens</h2>
              <p>Liquid staked <code>stPQSOL</code> and indexed SPL tokens ranked by on-chain <code>$PQSOL</code> trading volume.</p>
            </div>
            <div class="row">
              <span class="badge badge-neutral">${fmt.num(data?.count ?? all.length)} tokens</span>
              <a class="pqscan-app-link" href="/explorer/tokens">View all tokens →</a>
            </div>
          </div>
          ${renderTokensTableHtml(top)}
        </section>`;
    } catch {
      if (token !== currentToken) return;
      host.innerHTML = `<section class="pqscan-section"><div class="pqscan-section-head"><div><h2>Top Tokens</h2><p>Unable to load <code>/api/pq/tokens</code>.</p></div></div></section>`;
    }
  }

  async function renderTokens() {
    clearTimer();
    destroyBlockStrip();
    destroyFirehose();
    const token = ++currentToken;
    content.innerHTML = loadingPane('Loading token leaderboard…');
    try {
      const data = await apiGet('/api/pq/tokens');
      if (token !== currentToken) return;
      const tokens = Array.isArray(data?.tokens) ? data.tokens : [];
      const totalTrades = tokens.reduce((sum, t) => sum + Number(t.tradeCount ?? 0), 0);
      const totalVol = tokens.reduce((sum, t) => sum + Number(t.volumeEdge ?? 0), 0);
      const stCount = tokens.filter((t) => t.type === 'stPQSOL').length;
      const volText = totalVol.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: totalVol < 1 ? 4 : 2 });
      content.innerHTML = `
        <section class="pqscan-section" style="margin-top:0" aria-labelledby="pqTokensTitle">
          <div class="pqscan-section-head">
            <div>
              <h2 id="pqTokensTitle">PQSOL Token Leaderboard</h2>
              <p>Canonical liquid staking (<code>stPQSOL</code>) and indexed tokens on PQSOL ranked by trade volume.</p>
            </div>
            <div class="sol-filters" id="tokFilterBar" role="group" aria-label="Filter tokens">
              <button type="button" class="sol-filter" data-tok-filter="all" aria-pressed="true">All (${tokens.length})</button>
              <button type="button" class="sol-filter" data-tok-filter="stPQSOL" aria-pressed="false">stPQSOL (${stCount})</button>
              <button type="button" class="sol-filter" data-tok-filter="meme" aria-pressed="false">Tokens (${tokens.length - stCount})</button>
            </div>
          </div>
          <div class="pqscan-kpi-grid">
            <div class="pqscan-kpi">
              <span>Indexed Tokens</span>
              <b>${fmt.num(data?.count ?? tokens.length)}</b>
              <small>Across PQSOL L1</small>
            </div>
            <div class="pqscan-kpi">
              <span>Total Trades</span>
              <b>${fmt.num(totalTrades)}</b>
              <small>Cached swaps &amp; trades</small>
            </div>
            <div class="pqscan-kpi">
              <span>Total Volume</span>
              <b>${escapeHtml(volText)}</b>
              <small>$PQSOL traded</small>
            </div>
            <div class="pqscan-kpi">
              <span>Liquid Staking</span>
              <b>${stCount > 0 ? 'stPQSOL Live' : 'Pending'}</b>
              <small><a href="/stake">Stake on StakePQ →</a></small>
            </div>
          </div>
          <div id="tokLeaderboardBody">${renderTokensTableHtml(tokens)}</div>
        </section>`;

      const body = $('tokLeaderboardBody');
      $('tokFilterBar')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-tok-filter]');
        if (!btn || !body) return;
        const filter = btn.dataset.tokFilter;
        $('tokFilterBar').querySelectorAll('[data-tok-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        const filtered = filter === 'all' ? tokens : tokens.filter((t) => (filter === 'stPQSOL' ? t.type === 'stPQSOL' : t.type !== 'stPQSOL'));
        body.innerHTML = renderTokensTableHtml(filtered);
      });
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.message || 'Unable to load token leaderboard.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  function parseRoute() {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    if (path === '/explorer/tokens') return { view: 'tokens', value: '' };
    let m = /^\/explorer\/block\/(\d{1,12})$/.exec(path);
    if (m) return { view: 'block', value: m[1] };
    m = /^\/explorer\/tx\/([^/]+)$/.exec(path);
    if (m) return { view: 'tx', value: safeDecode(m[1]) };
    m = /^\/explorer\/address\/([^/]+)$/.exec(path);
    if (m) return { view: 'address', value: safeDecode(m[1]) };
    const params = new URLSearchParams(location.search);
    if (params.get('block') && /^\d{1,12}$/.test(params.get('block').trim())) return { view: 'block', value: params.get('block').trim() };
    if (params.get('tx')) return { view: 'tx', value: params.get('tx').trim() };
    if (params.get('address')) return { view: 'address', value: params.get('address').trim() };
    return { view: 'home', value: '' };
  }
  function blockLink(slot) {
    return `/explorer/block/${encodeURIComponent(slot)}`;
  }
  function safeDecode(v) {
    try { return decodeURIComponent(v); } catch { return v; }
  }
  function navigate(url) {
    try {
      history.pushState({}, '', url);
      renderRoute();
    } catch {
      location.href = url;
    }
  }
  function normalizeList(value, keyNames) {
    if (!Array.isArray(value)) return [];
    return value.map((item) => {
      if (typeof item === 'string') return { [keyNames[0]]: item };
      if (item && typeof item === 'object') return item;
      return {};
    });
  }
  function sigOf(item) {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return '';
    return item.signature || item.sig || item.txSig || item.txHash || item.signatures?.[0] || '';
  }
  function statusBits(item) {
    const err = item?.err ?? item?.error;
    if (err) return { failed: true, label: 'Failed' };
    const s = item?.status ?? item?.confirmationStatus;
    if (s === false || s === 'failed' || s === 'error') return { failed: true, label: 'Failed' };
    if (s === 'success' || s === 'confirmed' || s === 'finalized' || s === 'ok' || s === true || s === undefined || s === null) return { failed: false, label: 'Success' };
    return { failed: false, label: String(s) };
  }
  function loadingPane(text) {
    return `<div class="wall is-part"><div class="pane col-1-13"><div class="loading">${escapeHtml(text)}</div></div></div>`;
  }
  function errorPane(html) {
    return `<div class="wall is-part"><div class="pane col-1-13"><div class="alert error">${html}</div></div></div>`;
  }

  async function renderHome() {
    clearTimer();
    destroyBlockStrip();
    destroyFirehose();
    homeHashScrolled = false;
    const token = ++currentToken;
    const ensureHomeShell = () => {
      if ($('explorerFirehose') && $('explorerBlockStrip') && $('explorerHomePanels') && $('pq-tokens-preview') && $('pq-stats') && $('pq-matrix')) return false;
      destroyBlockStrip();
      content.innerHTML = `
        <div id="explorerFirehose"></div>
        <div id="explorerBlockStrip"></div>
        <div id="explorerHomePanels"></div>
        <div id="pq-tokens-preview"><section class="pqscan-section"><div class="loading">Loading top tokens…</div></section></div>
        <div id="pq-stats"><section class="pqscan-section"><div class="loading">Loading program PQ adoption stats…</div></section></div>
        <div id="pq-matrix"><section class="pqscan-section"><div class="loading">Loading PQ protocol replacement matrix…</div></section></div>`;
      const stripHost = $('explorerBlockStrip');
      if (stripHost && typeof Edge.mountBlockStrip === 'function') {
        activeBlockStrip = Edge.mountBlockStrip(stripHost, { title: 'Live Agave 5 block stream', keep: 12 });
      }
      mountFirehoseBanner(token);
      loadTokensPreview(token);
      loadProgramStats(token);
      loadProtocolMatrix(token);
      return true;
    };
    const load = async (initial = false) => {
      try {
        const data = await apiGet('/api/explorer/recent');
        if (token !== currentToken) return;
        const blocks = normalizeList(data?.recentBlocks, ['slot']);
        const showHeight = blocks.some((block) => block.blockHeight != null);
        const txs = normalizeList(data?.recentTransactions, ['signature']);
        ensureHomeShell();
        const panels = $('explorerHomePanels');
        if (!panels) return;
        panels.innerHTML = `
          <div class="wall is-part">
            <div class="pane is-black fact span-3">
              <p class="n">${fmt.slot(data?.slot)}</p>
              <p class="fact-label">Current slot</p>
              <p class="fact-sub">PQSOL</p>
            </div>
            <div class="pane fact span-3">
              <p class="n">${fmt.slot(data?.blockHeight)}</p>
              <p class="fact-label">Block height</p>
              <p class="fact-sub">Confirmed blocks</p>
            </div>
            <div class="pane fact span-3">
              <p class="n">${blocks.length}</p>
              <p class="fact-label">Recent blocks</p>
              <p class="fact-sub">Live feed</p>
            </div>
            <div class="pane fact span-3">
              <p class="n">${txs.length}</p>
              <p class="fact-label">Recent transactions</p>
              <p class="fact-sub">Latest activity</p>
            </div>
          </div>
          <div class="wall is-part">
            <section class="pane col-1-7">
              <div class="card-head"><h2>Latest blocks</h2><span class="badge badge-soft-mint"><span class="live-dot"></span> Live</span></div>
              ${
                blocks.length
                  ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Slot</th><th class="num">${showHeight ? 'Block height' : 'Block hash'}</th><th class="num">Txs</th><th>Time</th></tr></thead><tbody>${blocks
                      .slice(0, 12)
                      .map((b) => {
                        const hash = b.blockhash || b.hash;
                        const value = showHeight ? fmt.slot(b.blockHeight) : hash ? copyPill(hash, { short: true, mono: true }) : '—';
                        return `<tr><td class="mono"><a href="${blockLink(b.slot)}">${fmt.slot(b.slot)}</a></td><td class="num">${value}</td><td class="num">${fmt.num(b.txCount ?? b.transactions ?? b.transactionCount ?? 0)}</td><td>${b.blockTime || b.time ? fmt.timeAgo(b.blockTime || b.time) : '—'}</td></tr>`;
                      })
                      .join('')}</tbody></table></div>`
                  : '<div class="empty">No recent blocks.</div>'
              }
            </section>
            <section class="pane col-7-13">
              <div class="card-head"><h2>Latest transactions</h2><button type="button" class="button btn-sm btn-ghost" id="explorerRefresh">Refresh</button></div>
              ${
                txs.length
                  ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Signature</th><th>Status</th><th class="num">Slot</th><th>Time</th></tr></thead><tbody>${txs
                      .slice(0, 14)
                      .map((t) => {
                        const sig = sigOf(t);
                        if (!sig) return '';
                        const st = statusBits(t);
                        const isPq = Boolean(t.isPostQuantum) || isV2TxId(sig);
                        return `<tr><td><a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 8, 8))}</a>${isPq ? ' <span class="badge badge-pq">V2</span>' : ''}</td><td><span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></td><td class="num">${t.slot != null ? `<a class="mono" href="${blockLink(t.slot)}">${fmt.slot(t.slot)}</a>` : '—'}</td><td>${t.blockTime || t.time || t.timestamp ? fmt.timeAgo(t.blockTime || t.time || t.timestamp) : '—'}</td></tr>`;
                      })
                      .join('')}</tbody></table></div>`
                  : '<div class="empty">No recent transactions.</div>'
              }
            </section>
          </div>`;
        $('explorerRefresh')?.addEventListener('click', () => load(false));
      } catch (err) {
        if (token !== currentToken) return;
        if (initial) {
          destroyBlockStrip();
          content.innerHTML = errorPane(
            `${escapeHtml(err?.message || 'Explorer feed unavailable.')}<div class="actions"><button type="button" class="button btn-sm" id="explorerRetry">Retry</button></div>`
          );
        }
        const btn = $('explorerRetry');
        if (btn) btn.addEventListener('click', () => load(true));
      }
    };
    await load(true);
    if (token === currentToken) {
      refreshTimer = setInterval(() => { if (!document.hidden) load(false); }, 5000);
      statsRefreshTimer = setInterval(() => { if (!document.hidden) loadProgramStats(token); }, 15000);
    }
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function parseV2WireTransaction(raw) {
    const pq = window.EdgePQ;
    if (!pq || !raw || raw.length < 44 || raw[0] !== pq.V2_PREFIX) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const numReqSig = raw[1];
    const configMask = view.getUint32(4, true);
    const numIx = raw[40];
    const numKeys = raw[41];
    let off = 42 + numKeys * 32;
    let bits = configMask >>> 0;
    let cfgCount = 0;
    while (bits) { cfgCount += bits & 1; bits >>>= 1; }
    off += cfgCount * 4;
    if (off + numIx * 4 > raw.length) return null;
    const headers = [];
    for (let i = 0; i < numIx; i += 1) {
      headers.push({ nAcct: raw[off + 1], dataLen: view.getUint16(off + 2, true) });
      off += 4;
    }
    for (const h of headers) off += h.nAcct + h.dataLen;
    if (off > raw.length) return null;
    const messageBytes = raw.subarray(0, off);
    const signers = [];
    let sOff = off;
    for (let i = 0; i < numReqSig; i += 1) {
      if (sOff >= raw.length) return null;
      const address = pq.base58Encode(raw.subarray(42 + i * 32, 42 + (i + 1) * 32));
      const scheme = raw[sOff++];
      if (scheme === pq.SCHEME_ML_DSA_44) {
        if (sOff + 1 + pq.ML_DSA_44_PUBLIC_KEY_BYTES + pq.ML_DSA_44_SIGNATURE_BYTES > raw.length) return null;
        const bump = raw[sOff++];
        const publicKey = raw.subarray(sOff, sOff + pq.ML_DSA_44_PUBLIC_KEY_BYTES);
        sOff += pq.ML_DSA_44_PUBLIC_KEY_BYTES;
        const signature = raw.subarray(sOff, sOff + pq.ML_DSA_44_SIGNATURE_BYTES);
        sOff += pq.ML_DSA_44_SIGNATURE_BYTES;
        signers.push({ scheme: 'ml-dsa-44', address, bump, publicKey, signature });
      } else {
        if (sOff + pq.ED25519_SIGNATURE_BYTES > raw.length) return null;
        const signature = raw.subarray(sOff, sOff + pq.ED25519_SIGNATURE_BYTES);
        sOff += pq.ED25519_SIGNATURE_BYTES;
        signers.push({ scheme: 'ed25519', address, signature });
      }
    }
    if (sOff !== raw.length) return null;
    return { totalBytes: raw.length, messageBytes, signers, numIx, numKeys };
  }

  function byteCellClass(v) {
    if (v === 0) return 'is-zero';
    if (v < 86) return 'is-low';
    if (v < 171) return 'is-mid';
    return 'is-high';
  }

  async function mountPqWireVerifier(sig, token, txSummary) {
    const host = $('txPqVerifier');
    const pq = window.EdgePQ;
    if (!host || !pq || typeof rpcCall !== 'function') return;
    const rpc = typeof rpcUrl === 'function' ? rpcUrl() : 'https://pqsol.xyz/rpc';
    const curlCmd = `curl -s ${rpc} -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":["${sig}",{"encoding":"base64","maxSupportedTransactionVersion":2,"commitment":"finalized"}]}'`;
    try {
      let tx = null;
      try {
        tx = await rpcCall('getTransaction', [sig, { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'finalized' }]);
        if (!tx) tx = await rpcCall('getTransaction', [sig, { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'confirmed' }]);
      } catch {}
      if (token !== currentToken) return;
      const fromArchive = !(tx?.transaction?.[0]) && typeof txSummary?.wireBase64 === 'string' && txSummary.wireBase64.length > 0;
      const b64 = tx?.transaction?.[0] || (fromArchive ? txSummary.wireBase64 : null);
      if (!b64 || typeof b64 !== 'string') {
        host.innerHTML = `<div class="tx-pq-box"><div class="tx-pq-head"><div><p class="label">Client-side wire verification</p><h2>Raw wire bytes unavailable</h2></div></div><div class="pq-curl"><code>${escapeHtml(curlCmd)}</code><button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button></div></div>`;
        return;
      }
      const raw = base64ToBytes(b64);
      const parsed = parseV2WireTransaction(raw);
      const mlSigner = parsed?.signers?.find((s) => s.scheme === 'ml-dsa-44');
      if (!parsed || !mlSigner) {
        host.innerHTML = `<div class="tx-pq-box"><div class="tx-pq-head"><div><p class="label">Client-side wire verification</p><h2>${parsed ? `${fmt.num(parsed.totalBytes)} B wire payload` : 'Non-V2 wire format'}</h2></div></div><div class="pq-curl"><code>${escapeHtml(curlCmd)}</code><button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button></div></div>`;
        return;
      }

      const sourceLabel = fromArchive ? 'ARCHIVED WIRE BYTES (PERMANENT PROOF)' : 'LIVE RPC WIRE BYTES';
      const extractedLabel = fromArchive ? '2,420 B from permanent V2 archive' : '2,420 B extracted from RPC';
      const computedTxid = pq.computeV2TxId(parsed.messageBytes);
      const txidMatch = computedTxid === sig;
      const originalSig = new Uint8Array(mlSigner.signature);
      const FLIP_BYTE = 1337;
      let flipped = false;

      function runVerify(sigBytes) {
        const t0 = performance.now();
        const ok = pq.verifyMlDsa44({
          signature: sigBytes,
          message: parsed.messageBytes,
          publicKey: mlSigner.publicKey,
          address: mlSigner.address,
          bump: mlSigner.bump,
        });
        return { ok, ms: performance.now() - t0 };
      }

      const initial = runVerify(originalSig);
      host.innerHTML = `<div class="tx-pq-box">
        <div class="tx-pq-head">
          <div>
            <p class="label">Independent browser verification · FIPS-204 ML-DSA-44 · SIMD-0759</p>
            <h2>${fromArchive ? 'Archived Transaction V2 wire proof' : 'Live on-chain Transaction V2 wire proof'}</h2>
          </div>
          <div class="pq-actions">
            <button type="button" class="button" id="txPqFlipBtn">Flip 1 bit (tamper test)</button>
          </div>
        </div>
        <div class="pq-verdict ${initial.ok && txidMatch ? 'is-ok' : 'is-bad'}" id="txPqVerdict" role="status">
          <span>${initial.ok && txidMatch ? `VERIFIED LOCALLY FROM ${sourceLabel} (FIPS-204)` : 'VERIFICATION FAILED'}</span>
          <span class="pq-verdict-ms">verify ${initial.ms.toFixed(2)} ms</span>
        </div>
        <div class="tx-pq-body">
          <div class="tx-pq-col">
            <div class="pq-card-head"><span class="badge badge-pq">On-chain ML-DSA-44 signature</span><span class="pq-size">${extractedLabel}</span></div>
            <div class="pq-cells" id="txPqCells" role="img" aria-label="2,420-byte on-chain ML-DSA-44 signature byte map"></div>
          </div>
          <div class="tx-pq-col">
            <div class="tx-pq-checks">
              <div class="tx-pq-check"><span>Wire prefix</span><b class="ok">0x82 (V2)</b></div>
              <div class="tx-pq-check"><span>BLAKE3 V2 tx ID</span><b class="${txidMatch ? 'ok' : 'bad'}">${txidMatch ? 'MATCH' : 'MISMATCH'}</b></div>
              <div class="tx-pq-check"><span>FIPS-204 + PDA binding</span><b id="txPqSigCheck" class="${initial.ok ? 'ok' : 'bad'}">${initial.ok ? `VALID (${initial.ms.toFixed(2)} ms)` : 'INVALID'}</b></div>
            </div>
            <dl class="pq-stats" style="margin-top:0">
              <div><dt>Total wire size</dt><dd>${fmt.num(parsed.totalBytes)} B</dd></div>
              <div><dt>V2 message</dt><dd>${fmt.num(parsed.messageBytes.length)} B</dd></div>
              <div><dt>Public key</dt><dd>${fmt.num(mlSigner.publicKey.length)} B (bump ${mlSigner.bump})</dd></div>
              <div><dt>Signature</dt><dd>${fmt.num(mlSigner.signature.length)} B</dd></div>
            </dl>
          </div>
        </div>
        <div class="pq-curl">
          <code>${escapeHtml(curlCmd)}</code>
          <button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button>
        </div>
      </div>`;

      const cellsMap = $('txPqCells');
      cellsMap?.addEventListener('animationend', (event) => {
        const cell = event.target;
        if (cell instanceof HTMLElement && cell.classList.contains('is-sweep')) cell.classList.remove('is-sweep');
      });

      const renderCells = (sigBytes) => {
        const map = $('txPqCells');
        if (!map) return;
        const frag = document.createDocumentFragment();
        for (let i = 0; i < sigBytes.length; i += 1) {
          const el = document.createElement('span');
          const isTamperedByte = flipped && i === FLIP_BYTE;
          el.className = `pq-cell ${byteCellClass(sigBytes[i])}${isTamperedByte ? ' is-flipped' : ''}${isTamperedByte ? ' is-tamper-flash' : flipped ? '' : ' is-sweep'}`;
          el.style.setProperty('--sweep-delay', `${(i % 55) * 9}ms`);
          frag.appendChild(el);
        }
        map.replaceChildren(frag);
      };

      renderCells(originalSig);
      const flipBtn = $('txPqFlipBtn');
      if (flipBtn) {
        flipBtn.addEventListener('click', () => {
          flipped = !flipped;
          const testSig = new Uint8Array(originalSig);
          if (flipped) testSig[FLIP_BYTE] ^= 1;
          const res = runVerify(testSig);
          const v = $('txPqVerdict');
          const c = $('txPqSigCheck');
          if (v) {
            v.className = `pq-verdict ${res.ok ? 'is-ok' : 'is-bad'}`;
            v.innerHTML = res.ok
              ? `<span>VERIFIED LOCALLY FROM ${sourceLabel} (FIPS-204)</span><span class="pq-verdict-ms">verify ${res.ms.toFixed(2)} ms</span>`
              : `<span>REJECTED — 1 bit flipped at byte #${FLIP_BYTE} of live on-chain signature</span><span class="pq-verdict-ms">verify ${res.ms.toFixed(2)} ms</span>`;
          }
          if (c) {
            c.className = res.ok ? 'ok' : 'bad';
            c.textContent = res.ok ? `VALID (${res.ms.toFixed(2)} ms)` : `REJECTED (${res.ms.toFixed(2)} ms)`;
          }
          flipBtn.textContent = flipped ? 'Restore original signature' : 'Flip 1 bit (tamper test)';
          renderCells(testSig);
        });
      }
    } catch {
      if (token !== currentToken) return;
      host.innerHTML = `<div class="tx-pq-box"><div class="pq-curl"><code>${escapeHtml(curlCmd)}</code><button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button></div></div>`;
    }
  }

  function renderTxPqMetricsHtml(m) {
    if (!m || typeof m !== 'object') return '';
    const wire = Number(m.wireBytes ?? 0);
    const headroom = V2_MAX_WIRE_BYTES - wire;
    const usedPct = Math.max(0, Math.min(100, (wire / V2_MAX_WIRE_BYTES) * 100));
    const baseBytes = Number(m.classicalEquivalentBytes ?? 0);
    const overhead = Number(m.pqOverheadBytes ?? 0);
    const ratio = Number(m.overheadRatio ?? 1);
    const shreds = Number(m.shredsUsed ?? Math.ceil(wire / SHRED_PAYLOAD_BYTES));
    const decoded = Array.isArray(m.decodedInstructions) ? m.decodedInstructions : [];
    const handles = m.handles && typeof m.handles === 'object' ? Object.entries(m.handles).filter(([, h]) => Boolean(h)) : [];
    const fitBadge = m.fitsV2Cap
      ? '<span class="badge badge-soft-mint">Fits 4,928 B V2 cap</span>'
      : m.fits8KiB
        ? '<span class="badge badge-warn">Exceeds 4,928 B (fits 8 KiB)</span>'
        : '<span class="badge badge-danger">Exceeds 8 KiB</span>';

    const ixBadges = decoded.length
      ? `<div class="pqscan-ix-badges">${decoded
          .map((ix) => {
            const prog = ix.label || ix.program || 'Unknown';
            const op = ix.instruction || 'Unknown';
            const meta = [ix.dataBytes != null ? `${fmt.num(ix.dataBytes)} B data` : '', ix.accountCount != null ? `${ix.accountCount} accts` : ''].filter(Boolean).join(' · ');
            const memo = ix.memo ? ` · "${escapeHtml(String(ix.memo).slice(0, 48))}"` : '';
            return `<span class="pqscan-ix-badge"><strong>${escapeHtml(prog)}</strong><span>${escapeHtml(op)}</span>${meta ? `<small>${escapeHtml(meta)}${memo}</small>` : ''}</span>`;
          })
          .join('')}</div>`
      : '<div class="tiny muted" style="margin-top:6px">No decoded protocol instructions.</div>';

    const handleChips = handles.length
      ? `<div style="margin-top:14px"><p class="label">.pq handles for involved accounts</p><div class="pqscan-handle-list">${handles
          .map(([addr, fqdn]) => `<a class="pqscan-handle-chip" href="${addressLink(addr)}">${escapeHtml(fqdn)} <span>${escapeHtml(fmt.shortAddr(addr, 4, 4))}</span></a>`)
          .join('')}</div></div>`
      : '';

    return `
      <section class="pqscan-section" aria-label="PQ wire metrics and decoded protocol instructions">
        <div class="pqscan-section-head">
          <div>
            <h2>PQ Wire Metrics &amp; Protocol Decode</h2>
            <p>${m.exactWire ? 'Exact raw wire buffer measurement' : 'Computed wire size from RPC message &amp; typed signature headers'} vs 4,928 B (4 × 1,232 B) V2 limit.</p>
          </div>
          <div class="row">${fitBadge}<span class="badge badge-pq">${m.mlDsaSigners ?? 0} ML-DSA-44 · ${m.ed25519Signers ?? 0} Ed25519</span></div>
        </div>
        <div class="pqscan-kpi-grid">
          <div class="pqscan-kpi">
            <span>Wire Size</span>
            <b>${fmt.num(wire)} B</b>
            <small>Msg ${fmt.num(m.messageBytes ?? 0)} B · Sigs ${fmt.num(m.signatureBytes ?? 0)} B</small>
          </div>
          <div class="pqscan-kpi">
            <span>Headroom vs 4,928 B</span>
            <b style="color:${headroom >= 0 ? '#047857' : '#b45309'}">${headroom >= 0 ? `${fmt.num(headroom)} B` : `-${fmt.num(Math.abs(headroom))} B`}</b>
            <small>${usedPct.toFixed(1)}% of single-signer V2 cap</small>
          </div>
          <div class="pqscan-kpi">
            <span>PQ Blowup</span>
            <b>${ratio.toFixed(2)}×</b>
            <small>vs ${fmt.num(baseBytes)} B Ed25519 (+${fmt.num(overhead)} B)</small>
          </div>
          <div class="pqscan-kpi">
            <span>Turbine Shreds</span>
            <b>${fmt.num(shreds)}</b>
            <small>@ ${fmt.num(SHRED_PAYLOAD_BYTES)} B payload/shred</small>
          </div>
        </div>
        <div class="pqscan-blowup-bar" role="img" aria-label="Wire size vs 4,928 B cap">
          <div class="pqscan-blowup-seg is-pq" style="width:${Math.max(wire > 0 ? 4 : 0, usedPct).toFixed(1)}%">${fmt.num(wire)} B</div>
          ${headroom > 0 ? `<div class="pqscan-blowup-seg is-free" style="width:${Math.max(0, 100 - usedPct).toFixed(1)}%">${fmt.num(headroom)} B free</div>` : ''}
        </div>
        <div style="margin-top:12px">
          <p class="label">Decoded protocol instructions</p>
          ${ixBadges}
        </div>
        ${handleChips}
      </section>`;
  }

  async function renderTx(sig) {
    clearTimer();
    destroyBlockStrip();
    destroyFirehose();
    const token = ++currentToken;
    if (!isValidSignature(sig)) {
      content.innerHTML = errorPane('Invalid transaction signature. <a href="/explorer">Back to explorer</a>');
      return;
    }
    content.innerHTML = loadingPane('Loading transaction…');
    try {
      const [data, txMetrics] = await Promise.all([
        apiGet(`/api/explorer/tx/${encodeURIComponent(sig)}`),
        apiGet(`/api/pq/tx-metrics/${encodeURIComponent(sig)}`).catch(() => null),
      ]);
      if (token !== currentToken) return;
      document.title = `Tx ${fmt.shortSig(sig)} · Explorer · PQSOL`;
      const st = statusBits(data);
      const isPq = data.isPostQuantum === true || data.version === 2 || isV2TxId(sig);
      const txIdLabel = isV2TxId(sig) ? 'V2 Transaction ID' : 'Signature';
      const accounts = (Array.isArray(data.accounts) ? data.accounts : Array.isArray(data.accountKeys) ? data.accountKeys : []).map((a) => (typeof a === 'string' ? a : a.pubkey || a.address || a.publicKey || '')).filter(Boolean);
      const signers = (Array.isArray(data.signers) ? data.signers : []).map((s) => (typeof s === 'string' ? s : s.pubkey || s.address || s.publicKey || '')).filter(Boolean);
      const pre = data.preBalances || data.preEdgeBalances || data.preLamports || data.meta?.preBalances || null;
      const post = data.postBalances || data.postEdgeBalances || data.postLamports || data.meta?.postBalances || null;
      const fee = data.fee ?? data.meta?.fee;
      const cu = data.computeUnitsConsumed ?? data.meta?.computeUnitsConsumed ?? null;
      const logs = data.logs || data.logMessages || data.meta?.logMessages || [];
      const instructions = Array.isArray(data.instructions) ? data.instructions : data.transaction?.message?.instructions || [];
      const progIds = [...new Set(instructions.map((ix) => (typeof ix === 'object' && ix ? String(ix.programId || ix.program || '') : '')).filter(Boolean))];
      const tsRaw = data.blockTime || data.time;
      const tsSec = typeof tsRaw === 'number' && tsRaw > 0 ? (tsRaw > 1e12 ? Math.floor(tsRaw / 1000) : tsRaw) : null;
      const tsViews = tsSec
        ? [
            `${fmt.timeAgo(tsSec)}  |  ${new Date(tsSec * 1000).toISOString().replace('T', ' ').replace('.000Z', ' +UTC')}`,
            `${fmt.time(tsSec)} (Local)`,
            `Unix ${tsSec}`,
          ]
        : ['—'];

      const instructionHtml = instructions.length
        ? instructions
            .map((ix, i) => {
              if (typeof ix === 'string') return `<div class="panel" style="margin-bottom:8px"><p class="label">Instruction #${i + 1}</p><pre class="log-view" style="margin-top:8px;max-height:none">${escapeHtml(ix)}</pre></div>`;
              const pid = String(ix.programId || ix.program || '');
              return `<div class="panel" style="margin-bottom:8px"><p class="label">Instruction #${i + 1}${pid ? ` · ${escapeHtml(programLabel(pid))}` : ''}</p><pre class="log-view" style="margin-top:8px;max-height:none">${escapeHtml(JSON.stringify(ix, null, 2))}</pre></div>`;
            })
            .join('')
        : '<div class="sol-empty-bar"><span>No decoded instructions recorded.</span></div>';

      let balanceCount = 0;
      let balancesHtml = '<div class="sol-empty-bar"><span>No balance changes recorded.</span></div>';
      if (Array.isArray(pre) && Array.isArray(post) && accounts.length) {
        const n = Math.min(accounts.length, pre.length, post.length);
        balanceCount = n;
        balancesHtml = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Account</th><th class="num">Pre (PQSOL)</th><th class="num">Post (PQSOL)</th><th class="num">Change</th></tr></thead><tbody>${Array.from(
          { length: n },
          (_, i) => {
            const d = BigInt(post[i] ?? 0) - BigInt(pre[i] ?? 0);
            return `<tr><td><a href="${addressLink(accounts[i])}" class="mono tiny">${escapeHtml(programLabel(accounts[i]) === fmt.shortAddr(accounts[i], 6, 6) ? fmt.shortAddr(accounts[i], 8, 8) : `${programLabel(accounts[i])} (${fmt.shortAddr(accounts[i], 4, 4)})`)}</a></td><td class="num mono tiny">${fmt.lamports(pre[i], { maxFrac: 6 })}</td><td class="num mono tiny">${fmt.lamports(post[i], { maxFrac: 6 })}</td><td class="num mono tiny ${d > 0n ? 'success-text' : d < 0n ? 'error-text' : ''}">${d > 0n ? '+' : ''}${fmt.lamports(d, { maxFrac: 6 })}</td></tr>`;
          }
        ).join('')}</tbody></table></div>`;
      }

      const progChips = progIds.length
        ? progIds.map((p) => `<a class="sol-prog-chip" href="${addressLink(p)}">${escapeHtml(programLabel(p))}</a>`).join('')
        : '<span class="muted">—</span>';

      content.innerHTML = `
        <div class="sol-split">
          <section class="sol-sheet" aria-label="Transaction overview">
            <div class="sol-sheet-head">
              <h2>Overview</h2>
              <div class="row">${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : '<span class="badge badge-neutral">Legacy · Ed25519</span>'}<span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></div>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3 6 21M18 3l-4 18M3 9h19M2 15h19"/></svg>${txIdLabel}</dt>
                <dd><span class="sol-hash">${escapeHtml(sig)}</span>${copyIconBtn(sig, `Copy ${txIdLabel}`)}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10"/></svg>Block</dt>
                <dd>${data.slot != null ? `<a class="mono" href="${blockLink(data.slot)}">#${fmt.slot(data.slot)}</a>` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Timestamp</dt>
                <dd>${tsSec ? `<button type="button" class="sol-ts-btn" id="txTsToggle" data-ts-idx="0">${escapeHtml(tsViews[0])}</button>` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="9"/></svg>Result</dt>
                <dd><span class="sol-pill ${st.failed ? 'is-err' : 'is-ok'}">${escapeHtml(st.label)}</span><span class="sol-pill ${isPq ? 'is-pq' : ''}">${isPq ? 'Transaction V2 (0x82)' : 'Legacy / V0'}</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>Fee</dt>
                <dd class="mono">${fee !== undefined ? `${fmt.lamports(fee, { maxFrac: 9 })} PQSOL <span class="muted tiny">(${fmt.num(fee)} lamports)</span>` : '—'}</dd>
              </div>
            </dl>
          </section>

          <section class="sol-sheet" aria-label="Transaction summary">
            <div class="sol-sheet-head">
              <h2>Summary</h2>
              <span class="mono tiny muted">${instructions.length} ${instructions.length === 1 ? 'instruction' : 'instructions'}</span>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>Signer</dt>
                <dd>${signers.length ? signers.map((s) => `<a class="sol-hash" href="${addressLink(s)}">${escapeHtml(s)}</a>${copyIconBtn(s, 'Copy signer address')}`).join('') : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16"/><path d="M9 9h6v6H9z"/></svg>Programs</dt>
                <dd>${progChips}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>Accounts</dt>
                <dd><span class="sol-pill">${accounts.length} involved</span><span class="sol-pill">${balanceCount} balance entries</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/></svg>Compute / Wire</dt>
                <dd class="mono tiny">${cu != null ? `${fmt.num(cu)} CU` : isPq ? 'Native Agave 5 sigverify' : '—'}${data.wireBytes ? ` · ${fmt.num(data.wireBytes)} B wire` : ''}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>Logs</dt>
                <dd class="mono tiny muted">${logs.length} ${logs.length === 1 ? 'log line' : 'log lines'}</dd>
              </div>
            </dl>
          </section>
        </div>
        ${renderTxPqMetricsHtml(txMetrics)}
        ${isPq ? '<section class="sol-sheet" id="txPqVerifier"><div class="loading" style="padding:20px">Fetching raw Transaction V2 wire bytes from RPC and verifying ML-DSA-44 locally…</div></section>' : ''}
        <section class="sol-sheet" aria-label="Transaction details tabs">
          <div class="sol-tabs-bar">
            <div class="sol-tabs" role="tablist" id="txTabs">
              <button type="button" class="sol-tab" role="tab" data-tx-tab="ix" aria-selected="true">Instructions <span class="sol-tab-count">${instructions.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-tx-tab="bal" aria-selected="false">Balance Changes <span class="sol-tab-count">${balanceCount}</span></button>
              <button type="button" class="sol-tab" role="tab" data-tx-tab="logs" aria-selected="false">Logs <span class="sol-tab-count">${logs.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-tx-tab="raw" aria-selected="false">Raw JSON</button>
            </div>
          </div>
          <div class="sol-tab-body" id="txTabPanel"></div>
        </section>`;

      const tsBtn = $('txTsToggle');
      if (tsBtn && tsViews.length > 1) {
        tsBtn.addEventListener('click', () => {
          const next = (Number(tsBtn.dataset.tsIdx || 0) + 1) % tsViews.length;
          tsBtn.dataset.tsIdx = String(next);
          tsBtn.textContent = tsViews[next];
        });
      }
      const panel = $('txTabPanel');
      const renderTxTab = (tab) => {
        if (!panel) return;
        if (tab === 'ix') panel.innerHTML = instructionHtml;
        else if (tab === 'bal') panel.innerHTML = balancesHtml;
        else if (tab === 'logs') panel.innerHTML = logs.length ? `<pre class="log-view">${escapeHtml(logs.map((l) => String(l)).join('\n'))}</pre>` : '<div class="sol-empty-bar"><span>No program logs recorded.</span></div>';
        else panel.innerHTML = `<pre class="log-view" style="max-height:460px">${escapeHtml(JSON.stringify(data, null, 2))}</pre>`;
      };
      $('txTabs')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-tx-tab]');
        if (!btn) return;
        $('txTabs').querySelectorAll('[data-tx-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
        renderTxTab(btn.dataset.txTab);
      });
      renderTxTab('ix');
      if (isPq) mountPqWireVerifier(sig, token, data);
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.status === 404 ? 'Transaction not found.' : err?.message || 'Could not load transaction.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  const KNOWN_PROGRAMS = Object.freeze({
    '11111111111111111111111111111111': 'System Program',
    TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'SPL Token',
    ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token',
    ComputeBudget111111111111111111111111111111: 'Compute Budget',
    MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'Memo Program',
    '6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS': 'edge-escrow (Latch)',
    Vote111111111111111111111111111111111111111: 'Vote Program',
  });

  function programLabel(id) {
    const s = String(id || '');
    return KNOWN_PROGRAMS[s] || fmt.shortAddr(s, 6, 6);
  }

  function copyIconBtn(value, label) {
    return `<button type="button" class="sol-copy-icon" data-copy="${escapeHtml(value)}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg></button>`;
  }

  function renderBlockBlowupHtml(bm) {
    if (!bm || typeof bm !== 'object') return '';
    const totalWire = Number(bm.totalWireBytes ?? 0);
    const totalBase = Number(bm.totalClassicalBytes ?? 0);
    const pqOverhead = Math.max(0, totalWire - totalBase);
    const basePct = totalWire > 0 ? (totalBase / totalWire) * 100 : 100;
    const pqPct = totalWire > 0 ? (pqOverhead / totalWire) * 100 : 0;
    const ratio = Number(bm.blockBlowupRatio ?? 1);
    const shreds = Number(bm.totalDataShreds ?? 0);
    const mbps = Number(bm.estimatedIngressMbps ?? 0);
    const mlSigners = Number(bm.totalMlDsaSigners ?? 0);
    const edSigners = Number(bm.totalEd25519Signers ?? 0);
    const mlTxs = Number(bm.mlDsaTxCount ?? 0);
    const edTxs = Number(bm.ed25519TxCount ?? 0);
    const cuPct = Number(bm.cuUtilizationPct ?? 0);
    return `
      <section class="pqscan-section" id="blkPqBlowup" aria-label="Whole-block PQ blowup metrics">
        <div class="pqscan-section-head">
          <div>
            <h2>Whole-Block PQ Blowup</h2>
            <p>Measured aggregate wire overhead of ML-DSA-44 signatures vs classical Ed25519 baseline across block #${fmt.slot(bm.slot)}.</p>
          </div>
          <div class="row">
            <span class="pqscan-fh-pill ${bottleneckClass(bm.bottleneck)}">${escapeHtml(bottleneckLabel(bm.bottleneck))}</span>
            <span class="badge badge-pq">CU ${cuPct.toFixed(2)}%</span>
          </div>
        </div>
        <div class="pqscan-kpi-grid">
          <div class="pqscan-kpi">
            <span>Block Wire vs Ed25519</span>
            <b>${fmt.num(totalWire)} B</b>
            <small>Classical baseline: ${fmt.num(totalBase)} B</small>
          </div>
          <div class="pqscan-kpi">
            <span>Blowup Ratio</span>
            <b>${ratio.toFixed(2)}×</b>
            <small>+${fmt.num(pqOverhead)} B PQ overhead</small>
          </div>
          <div class="pqscan-kpi">
            <span>Turbine Shreds</span>
            <b>${fmt.num(shreds)}</b>
            <small>@ ${fmt.num(SHRED_PAYLOAD_BYTES)} B · ~${mbps.toFixed(2)} Mbps</small>
          </div>
          <div class="pqscan-kpi">
            <span>ML-DSA-44 vs Ed25519</span>
            <b>${fmt.num(mlSigners)} / ${fmt.num(edSigners)}</b>
            <small>Signers · ${fmt.num(mlTxs)} V2 / ${fmt.num(edTxs)} legacy txs</small>
          </div>
        </div>
        ${
          totalWire > 0
            ? `<div class="pqscan-blowup-bar" role="img" aria-label="Classical baseline vs ML-DSA-44 signature overhead">
                <div class="pqscan-blowup-seg is-base" style="width:${Math.max(4, basePct).toFixed(1)}%">Ed25519 ${basePct.toFixed(0)}%</div>
                ${pqPct > 0 ? `<div class="pqscan-blowup-seg is-pq" style="width:${Math.max(4, pqPct).toFixed(1)}%">ML-DSA-44 +${pqPct.toFixed(0)}%</div>` : ''}
              </div>
              <div class="pqscan-blowup-legend">
                <span>Classical baseline: ${fmt.num(totalBase)} B</span>
                <span>PQ signature overhead: +${fmt.num(pqOverhead)} B</span>
                <span>Total block wire: ${fmt.num(totalWire)} B (${fmt.num(shreds)} data shreds)</span>
              </div>`
            : '<div class="tiny muted">Empty slot — 0 bytes / 0 shreds.</div>'
        }
      </section>`;
  }

  async function renderBlock(slotStr) {
    clearTimer();
    destroyBlockStrip();
    destroyFirehose();
    const token = ++currentToken;
    if (!/^\d{1,12}$/.test(String(slotStr || ''))) {
      content.innerHTML = errorPane('Invalid slot number. <a href="/explorer">Back to explorer</a>');
      return;
    }
    const slotNum = Number(slotStr);
    content.innerHTML = loadingPane(`Loading block #${fmt.slot(slotNum)}…`);
    try {
      const [data, blockMetrics] = await Promise.all([
        apiGet(`/api/explorer/block/${encodeURIComponent(slotStr)}`),
        apiGet(`/api/pq/block-metrics/${encodeURIComponent(slotStr)}`).catch(() => null),
      ]);
      if (token !== currentToken) return;
      document.title = `Block ${fmt.slot(data.slot)} · PQSOL Explorer`;
      const txs = Array.isArray(data.transactions) ? data.transactions : [];
      const rewards = Array.isArray(data.rewards) ? data.rewards : [];
      const programs = Array.isArray(data.programs) ? data.programs : [];
      const activeSlots = Array.isArray(data.activeSlots) ? data.activeSlots : [];
      const prevSlot = data.parentSlot != null ? Number(data.parentSlot) : slotNum > 0 ? slotNum - 1 : null;
      const nextSlot = slotNum + 1;
      const totalTx = Number(data.transactionCount ?? txs.length);
      const okCount = Number(data.successCount ?? txs.filter((t) => t.status !== 'failed' && !t.err).length);
      const failCount = Number(data.failedCount ?? Math.max(0, totalTx - okCount));
      const v2Count = Number(data.v2Count ?? txs.filter((t) => t.isPostQuantum || isV2TxId(t.signature)).length);
      const totalFee = data.totalFeeLamports ?? 0;
      const totalReward = data.totalRewardLamports ?? 0;
      const totalCu = Number(data.totalComputeUnits ?? 0);
      const maxBlockCu = 48_000_000;
      const cuPct = Math.min(100, (totalCu / maxBlockCu) * 100);
      const slotsPerEpoch = Number(data.slotsPerEpoch || 8192);
      const epochPct = data.slotInEpoch != null ? Math.min(100, (Number(data.slotInEpoch) / slotsPerEpoch) * 100) : 0;

      const statePill = data.future
        ? '<span class="badge badge-warn">Not produced yet</span>'
        : data.pruned
          ? '<span class="badge badge-neutral">Pruned from hot ledger</span>'
          : data.skipped
            ? '<span class="badge badge-neutral">Skipped slot</span>'
            : '<span class="badge badge-soft-mint">Finalized</span>';

      const tsSec = typeof data.blockTime === 'number' ? data.blockTime : null;
      const tsViews = tsSec
        ? [
            `${fmt.timeAgo(tsSec)}  |  ${new Date(tsSec * 1000).toISOString().replace('T', ' ').replace('.000Z', ' +UTC')}`,
            `${fmt.time(tsSec)} (Local)`,
            `Unix ${tsSec}`,
          ]
        : ['—'];

      const jumpHtml = activeSlots.length
        ? `<div class="sol-empty-jumps"><span class="mono tiny">Recent blocks with txs:</span>${activeSlots
            .map((a) => `<a class="sol-jump-link" href="${blockLink(a.slot)}">#${fmt.slot(a.slot)}<span>${a.count} ${a.v2 ? 'V2' : 'tx'}</span></a>`)
            .join('')}</div>`
        : '';

      const emptyMsg = data.future
        ? `Slot #${fmt.slot(slotNum)} has not been produced yet${data.currentSlot != null ? ` (head is #${fmt.slot(data.currentSlot)})` : ''}.`
        : data.pruned
          ? `Slot #${fmt.slot(slotNum)} has aged past the validator’s ~4,000-slot hot RocksDB window.`
          : data.skipped
            ? `No block produced at slot #${fmt.slot(slotNum)} (leader skipped).`
            : `No transactions in block #${fmt.slot(slotNum)} (200 ms empty slot).`;

      const emptyTxHtml = `<div class="sol-empty-bar"><span>${escapeHtml(emptyMsg)}</span>${jumpHtml}</div>`;

      const progChipsHtml = programs.length
        ? programs
            .slice(0, 6)
            .map((p) => `<a class="sol-prog-chip" href="${addressLink(p.programId)}">${escapeHtml(programLabel(p.programId))}<span>×${p.invocations}</span></a>`)
            .join('')
        : '<span class="muted">None</span>';

      content.innerHTML = `
        <div class="sol-split">
          <section class="sol-sheet" aria-label="Block overview">
            <div class="sol-sheet-head">
              <h2>Overview</h2>
              <div class="row">${statePill}${v2Count > 0 ? `<span class="badge badge-pq">${v2Count} V2 ML-DSA-44</span>` : ''}</div>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10"/></svg>Block</dt>
                <dd>
                  <span class="sol-block-num">${fmt.slot(data.slot)}</span>
                  <span class="sol-stepper" aria-label="Step adjacent blocks">
                    ${prevSlot !== null ? `<a href="${blockLink(prevSlot)}" title="Previous block #${fmt.slot(prevSlot)}">‹</a>` : ''}
                    <a href="${blockLink(nextSlot)}" title="Next block #${fmt.slot(nextSlot)}">›</a>
                  </span>
                  ${copyIconBtn(String(data.slot), `Copy block ${data.slot}`)}
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Timestamp</dt>
                <dd>${
                  tsSec
                    ? `<button type="button" class="sol-ts-btn" id="blkTsToggle" data-ts-idx="0" title="Click to switch UTC / Local / Unix">${escapeHtml(tsViews[0])}</button>`
                    : '<span class="muted">—</span>'
                }</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3 6 21M18 3l-4 18M3 9h19M2 15h19"/></svg>Block Hash</dt>
                <dd>${data.blockhash ? `<span class="sol-hash">${escapeHtml(data.blockhash)}</span>${copyIconBtn(data.blockhash, 'Copy block hash')}` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>Previous Hash</dt>
                <dd>${data.previousBlockhash ? `<span class="sol-hash">${escapeHtml(data.previousBlockhash)}</span>${copyIconBtn(data.previousBlockhash, 'Copy previous block hash')}` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>Leader</dt>
                <dd>${data.leader ? `<a class="sol-hash" href="${addressLink(data.leader)}">${escapeHtml(data.leader)}</a>${copyIconBtn(data.leader, 'Copy leader address')}` : '<span class="muted">Unavailable</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M9 10.5h4.5a1.5 1.5 0 0 1 0 3H9"/></svg>Reward</dt>
                <dd><span class="mono">${fmt.lamports(totalReward, { maxFrac: 9 })} PQSOL</span><span class="muted tiny">(${fmt.num(totalReward)} lamports · 0% inflation)</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>Epoch</dt>
                <dd class="sol-epoch-bar">
                  <span class="mono">Epoch ${data.epoch != null ? fmt.num(data.epoch) : '—'}</span>
                  <span class="sol-mini-track" aria-hidden="true"><i style="width:${epochPct.toFixed(1)}%"></i></span>
                  <span class="mono tiny muted">${data.slotInEpoch != null ? `${fmt.slot(data.slotInEpoch)} / ${fmt.slot(slotsPerEpoch)} (${epochPct.toFixed(1)}%)` : ''}</span>
                </dd>
              </div>
            </dl>
          </section>

          <section class="sol-sheet" aria-label="Block summary">
            <div class="sol-sheet-head">
              <h2>Summary</h2>
              <span class="mono tiny muted">Agave 5 · 200ms</span>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>Transactions</dt>
                <dd>
                  <span class="sol-pill">Total ${fmt.num(totalTx)}</span>
                  <span class="sol-pill is-ok">Success ${fmt.num(okCount)}</span>
                  <span class="sol-pill${failCount > 0 ? ' is-err' : ''}">Failed ${fmt.num(failCount)}</span>
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/></svg>Post-Quantum</dt>
                <dd>
                  <span class="sol-pill is-pq">V2 ML-DSA-44 ${fmt.num(v2Count)}</span>
                  <span class="mono tiny muted">${totalTx ? `${Math.round((v2Count / totalTx) * 100)}% of block` : 'SIMD-0759 active'}</span>
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>Total Fees</dt>
                <dd><span class="mono">${fmt.lamports(totalFee, { maxFrac: 9 })} PQSOL</span><span class="muted tiny">(${fmt.num(totalFee)} lamports)</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16"/><path d="M9 9h6v6H9z"/></svg>Compute Units</dt>
                <dd class="sol-epoch-bar">
                  <span class="mono">${fmt.num(totalCu)}</span>
                  <span class="sol-mini-track" aria-hidden="true"><i style="width:${Math.max(totalCu > 0 ? 2 : 0, cuPct).toFixed(1)}%"></i></span>
                  <span class="mono tiny muted">/ 48M CU (${cuPct.toFixed(2)}%)</span>
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>Parent Slot</dt>
                <dd>${data.parentSlot != null ? `<a class="mono" href="${blockLink(data.parentSlot)}">#${fmt.slot(data.parentSlot)}</a>` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8"/></svg>Block Height</dt>
                <dd class="mono">${data.blockHeight != null ? fmt.slot(data.blockHeight) : '—'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>Programs</dt>
                <dd>${progChipsHtml}</dd>
              </div>
            </dl>
          </section>
        </div>

        ${renderBlockBlowupHtml(blockMetrics)}

        <section class="sol-sheet" aria-label="Block activity">
          <div class="sol-tabs-bar">
            <div class="sol-tabs" role="tablist" aria-label="Block activity tabs" id="blkTabs">
              <button type="button" class="sol-tab" role="tab" data-blk-tab="txs" aria-selected="true">Transactions <span class="sol-tab-count">${txs.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-blk-tab="rewards" aria-selected="false">Rewards <span class="sol-tab-count">${rewards.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-blk-tab="programs" aria-selected="false">Programs <span class="sol-tab-count">${programs.length}</span></button>
            </div>
            <div class="sol-filters" id="blkTxFilters" role="group" aria-label="Filter block transactions">
              <button type="button" class="sol-filter" data-tx-filter="all" aria-pressed="true">All (${txs.length})</button>
              <button type="button" class="sol-filter" data-tx-filter="ok" aria-pressed="false">Success (${okCount})</button>
              <button type="button" class="sol-filter" data-tx-filter="failed" aria-pressed="false">Failed (${failCount})</button>
              <button type="button" class="sol-filter" data-tx-filter="v2" aria-pressed="false">V2 ML-DSA-44 (${v2Count})</button>
            </div>
          </div>
          <div class="sol-tab-body" id="blkTabPanel"></div>
        </section>`;

      let activeTab = 'txs';
      let activeFilter = 'all';

      function renderTabPanel() {
        const panel = $('blkTabPanel');
        const filterBar = $('blkTxFilters');
        if (!panel) return;
        if (filterBar) filterBar.hidden = activeTab !== 'txs';

        if (activeTab === 'txs') {
          const rows = txs.filter((t) => {
            const failed = t.status === 'failed' || Boolean(t.err);
            const isPq = Boolean(t.isPostQuantum) || isV2TxId(t.signature);
            if (activeFilter === 'ok') return !failed;
            if (activeFilter === 'failed') return failed;
            if (activeFilter === 'v2') return isPq;
            return true;
          });
          if (!rows.length) {
            panel.innerHTML = txs.length ? '<div class="empty">No transactions match this filter.</div>' : emptyTxHtml;
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Signature</th><th>Block</th><th>Instructions</th><th>By</th><th class="num">Compute</th><th class="num">Fee (PQSOL)</th></tr></thead><tbody>${rows
            .map((t) => {
              const sig = t.signature || '';
              const isPq = Boolean(t.isPostQuantum) || isV2TxId(sig);
              const failed = t.status === 'failed' || Boolean(t.err);
              const fee = t.feeLamports != null ? fmt.lamports(t.feeLamports, { maxFrac: 6 }) : '—';
              const cu = t.computeUnits != null ? `${fmt.num(t.computeUnits)} CU` : '—';
              const progs = Array.isArray(t.programs) && t.programs.length
                ? t.programs.slice(0, 2).map((p) => `<a class="sol-prog-chip" href="${addressLink(p)}">${escapeHtml(programLabel(p))}</a>`).join(' ')
                : t.instructionCount ? `<span class="mono tiny muted">${t.instructionCount} ix</span>` : '<span class="muted">—</span>';
              return `<tr>
                <td><i class="sol-status-dot${failed ? ' is-err' : ''}" title="${failed ? 'Failed' : 'Success'}"></i><a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 10, 10))}</a>${isPq ? ' <span class="badge badge-pq">V2</span>' : ''}</td>
                <td class="mono tiny">${fmt.slot(data.slot)}</td>
                <td>${progs}</td>
                <td>${t.signer ? `<a class="mono tiny" href="${addressLink(t.signer)}">${escapeHtml(fmt.shortAddr(t.signer, 6, 6))}</a>` : '—'}</td>
                <td class="num mono tiny">${escapeHtml(cu)}</td>
                <td class="num mono tiny">${escapeHtml(fee)}</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>`;
          return;
        }

        if (activeTab === 'rewards') {
          if (!rewards.length) {
            panel.innerHTML = '<div class="sol-empty-bar"><span>No validator rewards recorded in this slot. PQSOL runs with 0% inflation; fee rewards appear in blocks containing transactions.</span></div>';
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Recipient</th><th>Type</th><th class="num">Reward (PQSOL)</th><th class="num">Post balance</th></tr></thead><tbody>${rewards
            .map((r) => `<tr>
              <td>${r.pubkey ? `<a class="mono tiny" href="${addressLink(r.pubkey)}">${escapeHtml(fmt.shortAddr(r.pubkey, 8, 8))}</a>` : '—'}</td>
              <td><span class="badge badge-neutral">${escapeHtml(r.rewardType || 'Fee')}</span></td>
              <td class="num mono">${fmt.lamports(r.lamports, { maxFrac: 9 })}</td>
              <td class="num mono">${r.postBalance != null ? `${fmt.lamports(r.postBalance, { maxFrac: 4 })} PQSOL` : '—'}</td>
            </tr>`)
            .join('')}</tbody></table></div>`;
          return;
        }

        if (!programs.length) {
          panel.innerHTML = '<div class="sol-empty-bar"><span>No program invocations recorded in this block.</span></div>';
          return;
        }
        panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Program</th><th>Address</th><th class="num">Invocations</th></tr></thead><tbody>${programs
          .map((p) => `<tr>
            <td><strong>${escapeHtml(programLabel(p.programId))}</strong></td>
            <td><a class="mono tiny" href="${addressLink(p.programId)}">${escapeHtml(p.programId)}</a></td>
            <td class="num mono">${fmt.num(p.invocations)}</td>
          </tr>`)
          .join('')}</tbody></table></div>`;
      }

      const tsBtn = $('blkTsToggle');
      if (tsBtn && tsViews.length > 1) {
        tsBtn.addEventListener('click', () => {
          const next = (Number(tsBtn.dataset.tsIdx || 0) + 1) % tsViews.length;
          tsBtn.dataset.tsIdx = String(next);
          tsBtn.textContent = tsViews[next];
        });
      }
      $('blkTabs')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-blk-tab]');
        if (!btn) return;
        activeTab = btn.dataset.blkTab;
        $('blkTabs').querySelectorAll('[data-blk-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
        renderTabPanel();
      });
      $('blkTxFilters')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-tx-filter]');
        if (!btn) return;
        activeFilter = btn.dataset.txFilter;
        $('blkTxFilters').querySelectorAll('[data-tx-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        renderTabPanel();
      });
      renderTabPanel();
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.message || 'Could not load block.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  async function loadTokenHolders(mint, token) {
    const host = $('addrTokenHolders');
    if (!host) return;
    try {
      const data = await apiGet(`/api/pq/token-holders/${encodeURIComponent(mint)}`);
      if (token !== currentToken) return;
      const holders = Array.isArray(data?.holders) ? data.holders : [];
      if (!holders.length) return;
      const supplyText = data?.supply?.uiAmountString || fmt.num(data?.supply?.uiAmount ?? 0);
      host.innerHTML = `
        <section class="pqscan-section" aria-label="Top token holders">
          <div class="pqscan-section-head">
            <div>
              <h2>Top Token Holders</h2>
              <p>Largest SPL token accounts for this mint with reverse-resolved <code>.pq</code> identities.</p>
            </div>
            <div class="pqscan-matrix-meta">
              <span>Supply: ${escapeHtml(String(supplyText))}</span>
              <span>Holders shown: ${fmt.num(data?.holderCount ?? holders.length)}</span>
            </div>
          </div>
          <div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th class="num">#</th><th>Owner</th><th>.pq Handle</th><th class="num">Balance</th><th class="num">% of Supply</th></tr></thead><tbody>${holders
            .map((h) => {
              const displayOwner = h.owner || h.address;
              const isFallbackAcct = !h.owner;
              const pct = Math.max(0, Math.min(100, Number(h.pctOfSupply ?? 0)));
              const balText = h.uiAmountString || fmt.num(h.uiAmount ?? 0);
              const handleHtml = h.handle
                ? `<a class="badge badge-pq name-pill" href="/names?q=${encodeURIComponent(h.handle)}">${escapeHtml(h.handle)}</a>`
                : '<span class="muted">—</span>';
              return `<tr>
                <td class="num mono muted">${fmt.num(h.rank ?? 0)}</td>
                <td><a class="mono tiny" href="${addressLink(displayOwner)}">${escapeHtml(fmt.shortAddr(displayOwner, 6, 6))}</a>${isFallbackAcct ? ' <span class="muted tiny">(token acct)</span>' : ''}</td>
                <td>${handleHtml}</td>
                <td class="num mono">${escapeHtml(String(balText))}</td>
                <td class="num mono"><span class="pqscan-bar-track is-mint"><i style="width:${pct.toFixed(1)}%"></i></span>${pct.toFixed(2)}%</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>
        </section>`;
    } catch {
      // Not an SPL mint (e.g. a token account) — keep hidden cleanly.
    }
  }

  async function renderAddress(addr) {
    clearTimer();
    destroyBlockStrip();
    destroyFirehose();
    const token = ++currentToken;
    if (!isValidAddress(addr)) {
      content.innerHTML = errorPane('Invalid address. <a href="/explorer">Back to explorer</a>');
      return;
    }
    content.innerHTML = loadingPane('Loading address…');
    try {
      const [data, reverse] = await Promise.all([
        apiGet(`/api/explorer/address/${encodeURIComponent(addr)}`),
        apiGet(`/api/names/reverse/${encodeURIComponent(addr)}`).catch(() => null),
      ]);
      if (token !== currentToken) return;
      document.title = `${fmt.shortAddr(addr)} · Explorer · PQSOL`;
      const tokens = Edge.extractTokens(data.tokens || []);
      const sigs = normalizeList(data.signatures, ['signature']);
      const balLamports = data.balanceLamports !== undefined ? Edge.toBigIntInteger(data.balanceLamports) : null;
      const balEdge = data.balanceEdge !== undefined ? fmt.edge(data.balanceEdge, { maxFrac: 9 }) : balLamports !== null ? fmt.units(balLamports, 9, { maxFrac: 9 }) : '—';
      const pqName = reverse && typeof reverse.fqdn === 'string' && reverse.fqdn ? reverse.fqdn : '';
      const pqNameBadge = pqName
        ? `<a class="badge badge-pq name-pill" href="/names?q=${encodeURIComponent(reverse.name || pqName)}" title="Forward-verified .pq name">${escapeHtml(pqName)}</a>`
        : '';
      const ownerLabel = data.owner ? programLabel(data.owner) : '—';
      const v2TxCount = sigs.filter((item) => Boolean(item.isPostQuantum) || isV2TxId(sigOf(item))).length;
      content.innerHTML = `
        <div class="sol-split">
          <section class="sol-sheet" aria-label="Account overview">
            <div class="sol-sheet-head">
              <h2>Overview</h2>
              <div class="row">${pqNameBadge}${data.isExecutable ? '<span class="badge badge-violet">Program</span>' : '<span class="badge badge-neutral">Account</span>'}</div>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>Address</dt>
                <dd><span class="sol-hash">${escapeHtml(addr)}</span>${copyIconBtn(addr, 'Copy address')}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M9 10.5h4.5a1.5 1.5 0 0 1 0 3H9"/></svg>$PQSOL Balance</dt>
                <dd><span class="sol-block-num">${escapeHtml(balEdge)} PQSOL</span><span class="mono tiny muted">${balLamports !== null ? `(${fmt.num(balLamports.toString())} lamports)` : ''}</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16"/><path d="M9 9h6v6H9z"/></svg>Owner</dt>
                <dd>${data.owner ? `<a class="sol-prog-chip" href="${addressLink(data.owner)}">${escapeHtml(ownerLabel)}</a>${ownerLabel !== fmt.shortAddr(data.owner, 6, 6) ? `<span class="mono tiny muted">${escapeHtml(fmt.shortAddr(data.owner, 6, 6))}</span>` : ''}` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/></svg>.pq Identity</dt>
                <dd>${pqName ? pqNameBadge : '<a class="tiny" href="/names">Claim a .pq name →</a>'}</dd>
              </div>
            </dl>
          </section>

          <section class="sol-sheet" aria-label="Account summary">
            <div class="sol-sheet-head">
              <h2>Summary</h2>
              <span class="mono tiny muted">${data.isExecutable ? 'SBPFv3 Executable' : 'Native PQSOL L1'}</span>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>Transactions</dt>
                <dd><span class="sol-pill">Total ${sigs.length}</span>${v2TxCount ? `<span class="sol-pill is-pq">V2 ML-DSA-44 ${v2TxCount}</span>` : ''}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12h8M12 8v8"/></svg>SPL Tokens</dt>
                <dd><span class="sol-pill">${tokens.length} ${tokens.length === 1 ? 'token' : 'tokens'}</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7z"/></svg>Executable</dt>
                <dd class="mono">${data.isExecutable ? 'Yes (program)' : 'No'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="9"/></svg>Known Label</dt>
                <dd class="mono tiny">${escapeHtml(KNOWN_PROGRAMS[addr] || (data.isExecutable ? 'On-chain Program' : 'Standard Account / PDA'))}</dd>
              </div>
            </dl>
          </section>
        </div>

        <div id="addrTokenHolders"></div>

        <section class="sol-sheet" aria-label="Account activity">
          <div class="sol-tabs-bar">
            <div class="sol-tabs" role="tablist" id="addrTabs">
              <button type="button" class="sol-tab" role="tab" data-addr-tab="txs" aria-selected="true">All Txs <span class="sol-tab-count">${sigs.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-addr-tab="transfers" aria-selected="false">Token Transfers <span class="sol-tab-count" id="addrTransfersCount">—</span></button>
              <button type="button" class="sol-tab" role="tab" data-addr-tab="defi" aria-selected="false">DeFi Swaps <span class="sol-tab-count" id="addrDefiCount">—</span></button>
              <button type="button" class="sol-tab" role="tab" data-addr-tab="tokens" aria-selected="false">SPL Tokens <span class="sol-tab-count">${tokens.length}</span></button>
            </div>
            <a class="pqscan-csv-btn" id="addrExportCsv" href="/api/pq/address-activity/${encodeURIComponent(addr)}?format=csv" download="pqsol-activity-${escapeHtml(addr.slice(0, 8))}.csv">Export CSV ↓</a>
          </div>
          <div class="sol-tab-body" id="addrTabPanel"></div>
        </section>`;

      const activityCache = { transfers: null, defi: null };
      const activityLoading = { transfers: null, defi: null };

      const fetchActivity = async (kind) => {
        if (activityCache[kind]) return activityCache[kind];
        if (activityLoading[kind]) return activityLoading[kind];
        activityLoading[kind] = apiGet(`/api/pq/address-activity/${encodeURIComponent(addr)}?type=${kind}&limit=50`)
          .then((res) => {
            const list = Array.isArray(res?.activity) ? res.activity : [];
            activityCache[kind] = list;
            const badge = $(kind === 'transfers' ? 'addrTransfersCount' : 'addrDefiCount');
            if (badge && token === currentToken) badge.textContent = String(res?.count ?? list.length);
            return list;
          })
          .catch(() => {
            const badge = $(kind === 'transfers' ? 'addrTransfersCount' : 'addrDefiCount');
            if (badge && token === currentToken) badge.textContent = '0';
            activityCache[kind] = [];
            return [];
          })
          .finally(() => {
            activityLoading[kind] = null;
          });
        return activityLoading[kind];
      };

      const sidePillHtml = (sideRaw) => {
        const s = String(sideRaw || 'swap').toLowerCase();
        const cls = s === 'buy' ? 'is-buy' : s === 'sell' ? 'is-sell' : 'is-swap';
        return `<span class="pqscan-side-pill ${cls}">${escapeHtml(s)}</span>`;
      };

      const formatLamportsOrDash = (val) => {
        if (val === null || val === undefined || val === '') return '—';
        try {
          return `${fmt.lamports(val, { maxFrac: 6 })} PQSOL`;
        } catch {
          return `${escapeHtml(String(val))}`;
        }
      };

      const panel = $('addrTabPanel');
      let activeAddrTab = 'txs';
      const renderAddrTab = async (tab) => {
        if (!panel) return;
        activeAddrTab = tab;
        if (tab === 'txs') {
          if (!sigs.length) {
            panel.innerHTML = '<div class="sol-empty-bar"><span>No transactions recorded for this address.</span></div>';
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Signature / V2 Tx ID</th><th>Scheme</th><th>Result</th><th class="num">Block</th><th>Age</th></tr></thead><tbody>${sigs
            .slice(0, 30)
            .map((item) => {
              const sig = sigOf(item);
              if (!sig) return '';
              const st = statusBits(item);
              const isPq = Boolean(item.isPostQuantum) || isV2TxId(sig);
              const t = item.blockTime || item.time;
              return `<tr>
                <td><i class="sol-status-dot${st.failed ? ' is-err' : ''}"></i><a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 12, 12))}</a></td>
                <td>${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : '<span class="badge badge-neutral">Legacy</span>'}</td>
                <td><span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></td>
                <td class="num mono tiny">${item.slot !== undefined ? `<a href="${blockLink(item.slot)}">#${fmt.slot(item.slot)}</a>` : '—'}</td>
                <td class="tiny muted">${t ? fmt.timeAgo(t) : '—'}</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>`;
          return;
        }
        if (tab === 'transfers') {
          if (!activityCache.transfers) panel.innerHTML = '<div class="loading" style="padding:18px">Loading parsed token &amp; PQSOL transfers…</div>';
          const rows = await fetchActivity('transfers');
          if (token !== currentToken || activeAddrTab !== 'transfers') return;
          if (!rows.length) {
            panel.innerHTML = '<div class="sol-empty-bar"><span>No indexed token or transfer activity recorded for this address.</span></div>';
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Transaction</th><th>Side</th><th>Mint</th><th class="num">Amount</th><th>Counterparty</th><th class="num">Block</th><th>Age</th></tr></thead><tbody>${rows
            .map((it) => {
              const sig = it.signature || '';
              const stFailed = it.status === 'failed';
              const mintHtml = it.mint && isValidAddress(it.mint)
                ? `<a class="mono tiny" href="${addressLink(it.mint)}">${escapeHtml(fmt.shortAddr(it.mint, 5, 5))}</a>`
                : '<span class="muted tiny">Native</span>';
              const amtParts = [];
              if (it.amountEdge !== null && it.amountEdge !== undefined && it.amountEdge !== '') amtParts.push(formatLamportsOrDash(it.amountEdge));
              if (it.amountToken !== null && it.amountToken !== undefined && it.amountToken !== '') amtParts.push(`${fmt.num(it.amountToken)} units`);
              const cpHtml = it.counterparty && isValidAddress(it.counterparty)
                ? `<a class="mono tiny" href="${addressLink(it.counterparty)}">${escapeHtml(fmt.shortAddr(it.counterparty, 5, 5))}</a>${it.counterpartyHandle ? ` <a class="badge badge-pq name-pill" href="/names?q=${encodeURIComponent(it.counterpartyHandle)}">${escapeHtml(it.counterpartyHandle)}</a>` : ''}`
                : '<span class="muted">—</span>';
              const pqTag = it.isPostQuantum ? ' <span class="badge badge-pq">V2</span>' : '';
              return `<tr>
                <td><i class="sol-status-dot${stFailed ? ' is-err' : ''}"></i>${sig ? `<a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 8, 8))}</a>` : '—'}${pqTag}</td>
                <td>${sidePillHtml(it.side)}</td>
                <td>${mintHtml}</td>
                <td class="num mono tiny">${amtParts.length ? escapeHtml(amtParts.join(' · ')) : '—'}</td>
                <td>${cpHtml}</td>
                <td class="num mono tiny">${it.slot ? `<a href="${blockLink(it.slot)}">#${fmt.slot(it.slot)}</a>` : '—'}</td>
                <td class="tiny muted">${it.blockTime ? fmt.timeAgo(it.blockTime) : '—'}</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>`;
          return;
        }
        if (tab === 'defi') {
          if (!activityCache.defi) panel.innerHTML = '<div class="loading" style="padding:18px">Loading DeFi swaps…</div>';
          const rows = await fetchActivity('defi');
          if (token !== currentToken || activeAddrTab !== 'defi') return;
          if (!rows.length) {
            panel.innerHTML = '<div class="sol-empty-bar"><span>No DeFi swap history recorded for this address.</span></div>';
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Transaction</th><th>Side</th><th>Mint</th><th class="num">$PQSOL Amount</th><th class="num">Token Amount</th><th class="num">Fee</th><th class="num">Block</th><th>Age</th></tr></thead><tbody>${rows
            .map((it) => {
              const sig = it.signature || '';
              const mintHtml = it.mint && isValidAddress(it.mint)
                ? `<a class="mono tiny" href="${addressLink(it.mint)}">${escapeHtml(fmt.shortAddr(it.mint, 5, 5))}</a>`
                : '<span class="muted">—</span>';
              const tokAmt = it.amountToken !== null && it.amountToken !== undefined && it.amountToken !== '' ? fmt.num(it.amountToken) : '—';
              return `<tr>
                <td><i class="sol-status-dot${it.status === 'failed' ? ' is-err' : ''}"></i>${sig ? `<a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 8, 8))}</a>` : '—'}</td>
                <td>${sidePillHtml(it.side)}</td>
                <td>${mintHtml}</td>
                <td class="num mono tiny">${escapeHtml(formatLamportsOrDash(it.amountEdge))}</td>
                <td class="num mono tiny">${escapeHtml(tokAmt)}</td>
                <td class="num mono tiny muted">${escapeHtml(formatLamportsOrDash(it.fee))}</td>
                <td class="num mono tiny">${it.slot ? `<a href="${blockLink(it.slot)}">#${fmt.slot(it.slot)}</a>` : '—'}</td>
                <td class="tiny muted">${it.blockTime ? fmt.timeAgo(it.blockTime) : '—'}</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>`;
          return;
        }
        if (!tokens.length) {
          panel.innerHTML = '<div class="sol-empty-bar"><span>No SPL token balances held by this address.</span></div>';
          return;
        }
        panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Token / Mint</th><th>Address</th><th class="num">Balance</th></tr></thead><tbody>${tokens
          .map((t) => `<tr>
            <td><strong>${escapeHtml(t.symbol || t.name || 'SPL Token')}</strong></td>
            <td><a href="${addressLink(t.mint)}" class="mono tiny">${escapeHtml(t.mint)}</a></td>
            <td class="num mono">${escapeHtml(t.balanceText)}</td>
          </tr>`)
          .join('')}</tbody></table></div>`;
      };
      $('addrTabs')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-addr-tab]');
        if (!btn) return;
        $('addrTabs').querySelectorAll('[data-addr-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
        renderAddrTab(btn.dataset.addrTab);
      });
      renderAddrTab('txs');
      fetchActivity('transfers');
      fetchActivity('defi');
      if (data.owner === SPL_TOKEN_PROGRAM_ID || data.owner === SPL_TOKEN_2022_PROGRAM_ID || data.isMint === true) {
        loadTokenHolders(addr, token);
      }
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.status === 404 ? 'Address not found.' : err?.message || 'Could not load address.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  function clearTimer() {
    clearInterval(refreshTimer);
    refreshTimer = null;
    clearInterval(statsRefreshTimer);
    statsRefreshTimer = null;
  }
  window.addEventListener('beforeunload', () => {
    clearTimer();
    destroyFirehose();
    destroyBlockStrip();
  });
  async function renderRoute() {
    destroyBlockStrip();
    const route = parseRoute();
    const isDetail = route.view !== 'home';
    document.body.classList.toggle('is-explorer-detail', isDetail);
    const bar = $('explorerDetailBar');
    if (bar) {
      bar.hidden = false;
      bar.classList.toggle('is-detail', isDetail);
    }
    const crumb = $('explorerDetailCrumb');
    if (crumb) {
      crumb.textContent =
        route.view === 'block'
          ? 'Block Details'
          : route.view === 'tx'
            ? 'Transaction Details'
            : route.view === 'address'
              ? 'Account Details'
              : route.view === 'tokens'
                ? 'Token Leaderboard'
                : 'Explorer';
    }
    $('explorerSearchError').hidden = true;
    if (route.view === 'tokens') {
      $('explorerSearchInput').value = '';
      document.title = 'Tokens · PQScan · PQSOL';
      await renderTokens();
    } else if (route.view === 'block') {
      $('explorerSearchInput').value = route.value;
      await renderBlock(route.value);
    } else if (route.view === 'tx') {
      $('explorerSearchInput').value = route.value;
      await renderTx(route.value);
    } else if (route.view === 'address') {
      $('explorerSearchInput').value = route.value;
      await renderAddress(route.value);
    } else {
      $('explorerSearchInput').value = '';
      document.title = 'Explorer · PQSOL';
      await renderHome();
    }
  }
  $('explorerSearchForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $('explorerSearchInput').value.trim();
    const errEl = $('explorerSearchError');
    errEl.hidden = true;
    if (!value) {
      errEl.hidden = false;
      errEl.textContent = 'Enter a transaction signature, address, or slot number.';
      return;
    }
    if (/^\d{1,12}$/.test(value)) {
      navigate(blockLink(value));
    } else if (isValidSignature(value)) {
      navigate(`/explorer/tx/${encodeURIComponent(value)}`);
    } else if (isValidAddress(value)) {
      navigate(`/explorer/address/${encodeURIComponent(value)}`);
    } else {
      errEl.hidden = false;
      errEl.textContent = 'That does not look like a valid Solana signature, ML-DSA-44 V2 tx ID, address, or slot number.';
    }
  });
  window.addEventListener('popstate', () => renderRoute());
  renderRoute();
})();
