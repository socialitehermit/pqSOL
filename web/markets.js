/* Native DEX & bonding-curve directory: callouts WS ticker, KOTH spotlight, trending tabs, AMM pools & multi-hop quote. */
(() => {
  const { apiGet, fmt, escapeHtml, coinLink, tokenImageHtml, parseUnits } = window.Edge;
  const $ = (id) => document.getElementById(id);
  const fmtPq = (h) => (h ? (String(h).endsWith('.pq') ? String(h) : `${h}.pq`) : '');

  const TRENDING_TABS = new Set(['trending', 'koth', 'graduating', 'graduated', 'new']);
  const state = {
    markets: [],
    trendingRows: null,
    config: {},
    pools: [],
    callouts: [],
    koth: null,
    filter: 'all',
    sort: 'volume',
    query: '',
    loading: true,
    error: '',
    ws: null,
    wsRetry: 0,
    wsTimer: null,
    wsPing: null,
  };

  function marketByMint(mint) {
    return state.markets.find((m) => (m.mint || m.address) === mint) || null;
  }

  function renderStats() {
    const c = state.config || {};
    $('mktCount').textContent = fmt.num(c.totalMarkets ?? state.markets.length);
    $('mktVolume').textContent = c.totalVolumeEdge !== undefined ? `${fmt.edge(c.totalVolumeEdge)} PQSOL` : '—';
    $('mktBurned').textContent = c.totalFeesBurnedEdge !== undefined ? `${fmt.edge(c.totalFeesBurnedEdge)} PQSOL` : '—';
    const feeBps = Number(c.tradeFeeBps ?? 100);
    const burnBps = Number(c.burnShareBps ?? 8000);
    $('mktFee').textContent = `${(feeBps / 100).toFixed(2)}%`;
    $('mktBurnShare').textContent = `${(burnBps / 100).toFixed(0)}% of fees burned forever`;
  }

  /* ---------------- Callouts ticker + WebSocket ---------------- */
  function calloutClass(type) {
    switch (String(type || '').toUpperCase()) {
      case 'BUY': return 'is-buy';
      case 'SELL': return 'is-sell';
      case 'WHALE_ALERT': return 'is-whale';
      case 'KOTH_CROWNED': return 'is-koth';
      case 'GRADUATED': return 'is-graduated';
      case 'NEW_COMMENT': return 'is-comment';
      default: return 'is-launch';
    }
  }

  function calloutLabel(c) {
    const t = String(c.type || 'EVENT').toUpperCase();
    const actor = c.handle ? fmtPq(c.handle) : (c.actor ? fmt.shortAddr(c.actor) : '');
    const amt = c.amountPqsol !== null && c.amountPqsol !== undefined ? `${fmt.edge(c.amountPqsol, { maxFrac: 2 })} PQSOL` : '';
    const sym = c.payload?.symbol ? `$${c.payload.symbol}` : (c.mint ? fmt.shortAddr(c.mint) : '');
    if (t === 'WHALE_ALERT') return `WHALE ${c.payload?.side || ''} ${amt} ${sym}`;
    if (t === 'KOTH_CROWNED') return `KOTH ${sym} crowned`;
    if (t === 'GRADUATED') return `GRADUATED ${sym} → AMM`;
    if (t === 'NEW_LAUNCH') return `LAUNCH ${sym}${actor ? ` by ${actor}` : ''}`;
    if (t === 'NEW_COMMENT') return `CHAT ${actor || 'trader'} on ${sym}`;
    if (t === 'BUY' || t === 'SELL') return `${t} ${amt} ${sym}`;
    return `${t} ${sym}`;
  }

  function renderCallouts() {
    const track = $('calloutsTrack');
    if (!track) return;
    if (!state.callouts.length) {
      track.style.animation = 'none';
      track.innerHTML = '<span class="callout-chip">Waiting for live trades…</span>';
      return;
    }
    const items = state.callouts.slice(0, 25).map((c) => {
      const href = c.mint ? coinLink(c.mint) : '/markets';
      const label = calloutLabel(c);
      const cls = calloutClass(c.type);
      return `<a class="callout-chip" href="${href}"><span class="callout-tag ${cls}">●</span><span>${escapeHtml(label)}</span><span class="muted">${escapeHtml(fmt.timeAgo(c.createdAt))}</span></a>`;
    }).join('');
    // Duplicate track once for seamless CSS marquee scroll when enough items exist.
    if (state.callouts.length >= 4) {
      track.style.animation = '';
      track.innerHTML = items + items;
    } else {
      track.style.animation = 'none';
      track.innerHTML = items;
    }
  }

  function pushCallout(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.id && state.callouts.some((x) => x.id === ev.id)) return;
    state.callouts.unshift(ev);
    if (state.callouts.length > 30) state.callouts.length = 30;
    renderCallouts();
    if (ev.type === 'KOTH_CROWNED' || ev.type === 'GRADUATED' || ev.type === 'NEW_LAUNCH') {
      loadKoth();
    }
  }

  async function loadCallouts() {
    try {
      const data = await apiGet('/api/pump/callouts?limit=25');
      state.callouts = Array.isArray(data?.callouts) ? data.callouts : [];
      renderCallouts();
    } catch {
      renderCallouts();
    }
  }

  function setWsStatus(live, label) {
    const dot = $('calloutsDot');
    const st = $('calloutsStatus');
    if (dot) dot.className = `callouts-dot${live ? '' : ' is-off'}`;
    if (st) st.textContent = label;
  }

  function connectCalloutsWs() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/ws/pump`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      setWsStatus(false, 'Offline');
      scheduleWsReconnect();
      return;
    }
    state.ws = ws;
    ws.onopen = () => {
      state.wsRetry = 0;
      setWsStatus(true, 'Live');
      clearInterval(state.wsPing);
      state.wsPing = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send('ping'); } catch {}
        }
      }, 25000);
    };
    ws.onmessage = (msg) => {
      try {
        const parsed = JSON.parse(msg.data);
        if (parsed?.type === 'snapshot' && Array.isArray(parsed.data)) {
          if (!state.callouts.length) state.callouts = parsed.data.slice(0, 25);
          else {
            for (let i = parsed.data.length - 1; i >= 0; i--) pushCallout(parsed.data[i]);
          }
          renderCallouts();
        } else if (parsed?.type === 'callout' && parsed.data) {
          pushCallout(parsed.data);
        }
      } catch {}
    };
    ws.onerror = () => {
      setWsStatus(false, 'Retrying');
    };
    ws.onclose = () => {
      clearInterval(state.wsPing);
      state.ws = null;
      setWsStatus(false, 'Retrying');
      scheduleWsReconnect();
    };
  }

  function scheduleWsReconnect() {
    clearTimeout(state.wsTimer);
    const delay = Math.min(30000, 1500 * (2 ** Math.min(state.wsRetry++, 5)));
    state.wsTimer = setTimeout(connectCalloutsWs, delay);
  }

  /* ---------------- King of the Hill ---------------- */
  function renderKoth() {
    const banner = $('kothBanner');
    const k = state.koth;
    if (!banner) return;
    if (!k || !k.mint) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    const enriched = { ...(marketByMint(k.mint) || {}), ...k };
    const art = enriched.imageUrl
      ? `<img src="${escapeHtml(window.Edge.safeImageUrl(enriched.imageUrl))}" alt="">`
      : '♛';
    $('kothArt').innerHTML = art;
    $('kothName').textContent = `${k.name || 'Unnamed'} ($${k.symbol || '—'})`;
    const creator = k.creatorHandle ? fmtPq(k.creatorHandle) : fmt.shortAddr(k.creator);
    const realPq = Number(k.realEdgePqsol ?? 0);
    const gradPct = Math.max(0, Math.min(100, Number(k.graduationPct ?? 0)));
    $('kothMeta').textContent = `Creator: ${creator} · ${k.isKothEligible ? 'Crowned (>= 250k PQSOL)' : `${Number(k.kothPct ?? 0).toFixed(1)}% to KOTH`}`;
    $('kothProgLeft').textContent = `${fmt.edge(realPq, { maxFrac: 2 })} PQSOL reserve`;
    $('kothBarFill').style.width = `${gradPct}%`;
    $('kothPctLabel').textContent = `${gradPct.toFixed(1)}% to graduation`;
    $('kothTradesLabel').textContent = `${k.tradeCount ?? 0} trades`;
    $('kothTradeLink').href = coinLink(k.mint);
  }

  async function loadKoth() {
    try {
      const data = await apiGet('/api/pump/koth');
      state.koth = data?.koth || null;
      renderKoth();
    } catch {
      state.koth = null;
      renderKoth();
    }
  }

  /* ---------------- Markets Grid + Trending Tabs ---------------- */
  function normalizeRowsForGrid() {
    const useTrending = TRENDING_TABS.has(state.filter) && Array.isArray(state.trendingRows);
    let rows;
    if (useTrending) {
      rows = state.trendingRows.map((t) => {
        const base = marketByMint(t.mint) || {};
        return {
          ...base,
          ...t,
          volumeEdge: base.volumeEdge !== undefined ? base.volumeEdge : t.volumePqsol,
          graduationProgressPct: t.graduationPct ?? base.graduationProgressPct ?? 0,
        };
      });
      if (!rows.length && state.markets.length && state.filter === 'trending') {
        rows = [...state.markets];
      }
    } else {
      rows = [...state.markets];
      if (state.filter === 'curve') rows = rows.filter((m) => !m.graduated);
      if (state.filter === 'graduated') rows = rows.filter((m) => m.graduated);
    }

    const q = state.query.trim().toLowerCase();
    if (q) {
      rows = rows.filter((m) => [m.name, m.symbol, m.mint, m.address, m.creatorHandle].some((v) => String(v || '').toLowerCase().includes(q)));
    }
    const num = (v) => Number(v || 0);
    if (!useTrending || state.sort !== 'volume') {
      rows.sort((a, b) => {
        if (state.sort === 'mcap') return num(b.marketCapEdge) - num(a.marketCapEdge);
        if (state.sort === 'newest') return num(b.createdSlot) - num(a.createdSlot);
        if (state.sort === 'trades') return num(b.tradeCount) - num(a.tradeCount);
        return num(b.volumeEdge ?? b.volumePqsol) - num(a.volumeEdge ?? a.volumePqsol);
      });
    }
    return rows;
  }

  function renderGrid() {
    const host = $('marketsGrid');
    if (state.loading && !state.markets.length && !state.trendingRows) {
      host.innerHTML = '<div class="pane col-1-13"><div class="loading">Loading markets…</div></div>';
      return;
    }
    if (state.error && !state.markets.length) {
      host.innerHTML = `<div class="pane col-1-13"><div class="empty">${escapeHtml(state.error)}<div class="actions" style="justify-content:center"><button type="button" class="button btn-sm" id="retryMarkets">Retry</button></div></div></div>`;
      $('retryMarkets')?.addEventListener('click', load);
      return;
    }
    const rows = normalizeRowsForGrid();
    if (!rows.length) {
      if (state.markets.length || state.filter !== 'all') {
        host.innerHTML = `<div class="pane col-1-13"><div class="empty">No markets match this tab/filter. <a href="/launchpad">Launch a token</a></div></div>`;
      } else {
        host.innerHTML = `
          <div class="pane col-1-13">
            <div class="markets-empty-stage">
              <div class="markets-empty-head">
                <div>
                  <strong>No native markets live yet</strong>
                  <p>Be the first to deploy a fixed-supply token on LocusPad and open trading directly in native $PQSOL.</p>
                </div>
                <a class="button button-primary" href="/launchpad">Launch the first token</a>
              </div>
              <div class="markets-empty-steps">
                <div><span>01 · LAUNCH</span><b>1,000 $PQSOL</b><small>1B fixed supply, mint authority revoked at creation, 80% fee burned.</small></div>
                <div><span>02 · CURVE</span><b>Instant trading</b><small>Constant-product bonding curve trades from the first 200ms slot.</small></div>
                <div><span>03 · AMM LOCK</span><b>500,000 $PQSOL</b><small>Graduates automatically into permanently locked BasisDEX liquidity.</small></div>
              </div>
            </div>
          </div>`;
      }
      return;
    }
    host.innerHTML = rows
      .map((m) => {
        const mint = m.mint || m.address || '';
        const pct = Math.max(0, Math.min(100, Number(m.graduationProgressPct ?? m.graduationPct ?? (m.graduated ? 100 : 0))));
        const art = tokenImageHtml(m, { monogramClass: 'monogram' });
        const grad = Number(m.graduationEdge || 0);
        const creatorChip = m.creatorHandle ? ` · ${escapeHtml(fmtPq(m.creatorHandle))}` : '';
        const commentBadge = m.commentCount ? ` · ${m.commentCount} chat` : '';
        return `<a class="pane market-pane span-4" href="${coinLink(mint)}">
          <div class="market-top">
            <span class="market-art">${art}</span>
            <span class="market-info">
              <span class="market-name">${escapeHtml(m.name || 'Unknown token')}</span>
              <span class="market-symbol">$${escapeHtml(m.symbol || '—')} · ${escapeHtml(mint.slice(0, 4))}…${escapeHtml(mint.slice(-4))}${creatorChip}</span>
            </span>
            ${m.graduated ? '<span class="badge badge-soft-mint">AMM</span>' : '<span class="badge badge-violet">Curve</span>'}
          </div>
          <div class="market-stats">
            <div class="market-stat"><span>Price</span><b>${fmt.edge(m.priceEdge ?? 0, { maxFrac: 9 })} $PQSOL</b></div>
            <div class="market-stat"><span>Mkt Cap</span><b>${fmt.edge(m.marketCapEdge ?? 0)} $PQSOL</b></div>
            <div class="market-stat"><span>Volume</span><b>${fmt.edge(m.volumeEdge ?? m.volumePqsol ?? 0)} $PQSOL</b></div>
          </div>
          <div>
            <div class="progress-meta"><span>${m.graduated ? 'Graduated to AMM' : 'Bonding curve progress'}</span><span>${m.graduated ? '100%' : `${pct.toFixed(1)}%`}</span></div>
            <div class="progress ${m.graduated ? '' : 'mint'}"><span style="width:${m.graduated ? 100 : pct}%"></span></div>
            <div class="progress-meta" style="margin-top:4px"><span>${escapeHtml(m.tradeCount ?? 0)} trades${commentBadge}</span><span>${m.graduated ? 'AMM' : grad ? `Goal ${fmt.edge(grad)} $PQSOL` : ''}</span></div>
          </div>
          <span class="mini">Trade</span>
        </a>`;
      })
      .join('');
  }

  async function loadTrendingTab(tab) {
    if (!TRENDING_TABS.has(tab)) {
      state.trendingRows = null;
      renderGrid();
      return;
    }
    try {
      const data = await apiGet(`/api/pump/trending?tab=${encodeURIComponent(tab)}&limit=50`);
      state.trendingRows = Array.isArray(data?.markets) ? data.markets : [];
    } catch {
      state.trendingRows = null;
    }
    renderGrid();
  }

  /* ---------------- PumpSwap AMM Pools & Multi-Hop ---------------- */
  function populateMultiHopSelects() {
    const selA = $('mhMintA');
    const selB = $('mhMintB');
    if (!selA || !selB) return;
    const prevA = selA.value;
    const prevB = selB.value;
    const seen = new Map();
    for (const m of state.markets) {
      const mint = m.mint || m.address;
      if (mint && !seen.has(mint)) seen.set(mint, `${m.symbol || fmt.shortAddr(mint)} — ${m.name || 'Token'}`);
    }
    for (const p of state.pools) {
      if (p.mint && !seen.has(p.mint)) seen.set(p.mint, `AMM ${fmt.shortAddr(p.mint)}`);
    }
    const entries = [...seen.entries()];
    if (!entries.length) {
      const emptyOpt = '<option value="">No pools available</option>';
      selA.innerHTML = emptyOpt;
      selB.innerHTML = emptyOpt;
      return;
    }
    const opts = entries.map(([mint, label]) => `<option value="${escapeHtml(mint)}">${escapeHtml(label)}</option>`).join('');
    selA.innerHTML = opts;
    selB.innerHTML = opts;
    if (prevA && seen.has(prevA)) selA.value = prevA;
    if (prevB && seen.has(prevB)) selB.value = prevB;
    else if (entries.length > 1) selB.value = entries[1][0];
  }

  function renderPools() {
    const host = $('ammPoolsWrap');
    if (!host) return;
    if (!state.pools.length) {
      host.innerHTML = '<div class="empty" style="padding:18px">No PumpSwap AMM pools deployed yet. Pools appear here automatically after graduation or Tag 9 creation.</div>';
      return;
    }
    host.innerHTML = `<table class="dex-pools-table">
      <thead><tr><th>Mint</th><th class="num">Price ($PQSOL)</th><th class="num">Quote Reserve</th><th class="num">LP Fee</th><th class="num">Volume</th><th>State</th><th class="num">Trade</th></tr></thead>
      <tbody>${state.pools.map((p) => {
        const m = marketByMint(p.mint);
        const sym = m?.symbol ? `$${m.symbol}` : fmt.shortAddr(p.mint);
        const quotePq = Number(BigInt(p.quoteEdgeReserves || 0)) / 1e9;
        const volPq = Number(BigInt(p.volumeEdge || 0)) / 1e9;
        return `<tr>
          <td><a href="${coinLink(p.mint)}" class="mono">${escapeHtml(sym)}</a></td>
          <td class="num">${fmt.edge(p.priceEdge ?? 0, { maxFrac: 9 })}</td>
          <td class="num">${fmt.edge(quotePq, { maxFrac: 2 })} PQSOL</td>
          <td class="num">${(Number(p.lpFeeBps ?? 20) / 100).toFixed(2)}%</td>
          <td class="num">${fmt.edge(volPq, { maxFrac: 2 })} PQSOL</td>
          <td>${p.isGraduatedLocked ? '<span class="badge badge-soft-mint">Locked</span>' : '<span class="badge badge-neutral">LP</span>'}</td>
          <td class="num"><a href="${coinLink(p.mint)}">Swap →</a></td>
        </tr>`;
      }).join('')}</tbody>
    </table>`;
  }

  async function loadPools() {
    try {
      const data = await apiGet('/api/pump/pools');
      state.pools = Array.isArray(data?.pools) ? data.pools : [];
    } catch {
      state.pools = [];
    }
    renderPools();
    populateMultiHopSelects();
  }

  async function runMultiHopQuote(event) {
    event?.preventDefault();
    const errEl = $('mhError');
    const outEl = $('mhResult');
    errEl.hidden = true;
    outEl.hidden = true;
    const mintA = $('mhMintA').value;
    const mintB = $('mhMintB').value;
    const rawText = $('mhAmount').value.trim();
    if (!mintA || !mintB) {
      errEl.textContent = 'Select two tokens to quote.';
      errEl.hidden = false;
      return;
    }
    if (mintA === mintB) {
      errEl.textContent = 'Choose two distinct tokens for a multi-hop swap.';
      errEl.hidden = false;
      return;
    }
    const amtRaw = parseUnits(rawText, 6);
    if (amtRaw === null || amtRaw <= 0n) {
      errEl.textContent = 'Enter a positive Token A amount (up to 6 decimals).';
      errEl.hidden = false;
      return;
    }
    const btn = $('mhSubmit');
    btn.disabled = true;
    btn.textContent = 'Quoting…';
    try {
      const q = await apiGet(`/api/pump/quote-multihop?mintA=${encodeURIComponent(mintA)}&mintB=${encodeURIComponent(mintB)}&amountIn=${amtRaw.toString()}`);
      const symB = marketByMint(mintB)?.symbol || 'Token B';
      const midPq = fmt.lamports(q.midEdgeOut, { maxFrac: 6 });
      const outTok = fmt.tokens(q.amountOut, 6, { maxFrac: 4 });
      const burnPq = fmt.lamports(q.totalBurnFee, { maxFrac: 6 });
      outEl.hidden = false;
      outEl.innerHTML = `
        <div class="mh-quote-row"><span>Route</span><b>${escapeHtml(q.hop1Venue)} → PQSOL → ${escapeHtml(q.hop2Venue)}</b></div>
        <div class="mh-quote-row"><span>Mid PQSOL</span><b>${midPq} PQSOL</b></div>
        <div class="mh-quote-row"><span>Estimated Out</span><b style="color:#4ef2b8">${outTok} ${escapeHtml(symB)}</b></div>
        <div class="mh-quote-row"><span>Total Fee Burned</span><b>${burnPq} PQSOL</b></div>`;
    } catch (err) {
      errEl.textContent = err?.message || 'Multi-hop quote failed.';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Get Multi-Hop Quote';
    }
  }

  async function load() {
    state.loading = true;
    state.error = '';
    renderGrid();
    try {
      const data = await apiGet('/api/markets');
      state.config = data?.config || {};
      state.markets = Array.isArray(data?.markets) ? data.markets : [];
      state.loading = false;
      renderStats();
      populateMultiHopSelects();
      if (TRENDING_TABS.has(state.filter)) await loadTrendingTab(state.filter);
      else renderGrid();
      renderKoth();
    } catch (err) {
      state.loading = false;
      state.error = err?.message || 'Could not load markets.';
      renderGrid();
    }
  }

  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      if (TRENDING_TABS.has(state.filter)) loadTrendingTab(state.filter);
      else renderGrid();
    });
  });
  $('marketSearch').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderGrid();
  });
  $('marketSort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderGrid();
  });
  $('refreshMarkets').addEventListener('click', () => {
    load();
    loadKoth();
    loadPools();
  });
  $('refreshPoolsBtn')?.addEventListener('click', loadPools);
  $('multiHopForm')?.addEventListener('submit', runMultiHopQuote);
  $('mhFlipBtn')?.addEventListener('click', () => {
    const a = $('mhMintA');
    const b = $('mhMintB');
    const tmp = a.value;
    a.value = b.value;
    b.value = tmp;
  });

  load();
  loadCallouts();
  loadKoth();
  loadPools();
  connectCalloutsWs();
})();
