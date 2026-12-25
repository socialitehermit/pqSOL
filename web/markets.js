/* Native DEX & bonding-curve directory: filter, sort, search, graduation progress. */
(() => {
  const { apiGet, fmt, escapeHtml, coinLink, tokenImageHtml } = window.Edge;
  const $ = (id) => document.getElementById(id);
  const state = { markets: [], config: {}, filter: 'all', sort: 'volume', query: '', loading: true, error: '' };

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

  function renderGrid() {
    const host = $('marketsGrid');
    if (state.loading && !state.markets.length) {
      host.innerHTML = '<div class="pane col-1-13"><div class="loading">Loading markets…</div></div>';
      return;
    }
    if (state.error && !state.markets.length) {
      host.innerHTML = `<div class="pane col-1-13"><div class="empty">${escapeHtml(state.error)}<div class="actions" style="justify-content:center"><button type="button" class="button btn-sm" id="retryMarkets">Retry</button></div></div></div>`;
      $('retryMarkets')?.addEventListener('click', load);
      return;
    }
    const q = state.query.trim().toLowerCase();
    let rows = state.markets.filter((m) => {
      if (state.filter === 'curve' && m.graduated) return false;
      if (state.filter === 'graduated' && !m.graduated) return false;
      if (!q) return true;
      return [m.name, m.symbol, m.mint, m.address].some((v) => String(v || '').toLowerCase().includes(q));
    });
    const num = (v) => Number(v || 0);
    rows.sort((a, b) => {
      if (state.sort === 'mcap') return num(b.marketCapEdge) - num(a.marketCapEdge);
      if (state.sort === 'newest') return num(b.createdSlot) - num(a.createdSlot);
      if (state.sort === 'trades') return num(b.tradeCount) - num(a.tradeCount);
      return num(b.volumeEdge) - num(a.volumeEdge);
    });
    if (!rows.length) {
      host.innerHTML = `<div class="pane col-1-13"><div class="empty">${state.markets.length ? 'No markets match your filter.' : 'No native markets yet.'} <a href="/launchpad">Launch a token</a></div></div>`;
      return;
    }
    host.innerHTML = rows
      .map((m) => {
        const mint = m.mint || m.address || '';
        const pct = Math.max(0, Math.min(100, Number(m.graduationProgressPct ?? (m.graduated ? 100 : 0))));
        const art = tokenImageHtml(m, { monogramClass: 'monogram' });
        const grad = Number(m.graduationEdge || 0);
        return `<a class="pane market-pane span-4" href="${coinLink(mint)}">
          <div class="market-top">
            <span class="market-art">${art}</span>
            <span class="market-info">
              <span class="market-name">${escapeHtml(m.name || 'Unknown token')}</span>
              <span class="market-symbol">$${escapeHtml(m.symbol || '—')} · ${escapeHtml(mint.slice(0, 4))}…${escapeHtml(mint.slice(-4))}</span>
            </span>
            ${m.graduated ? '<span class="badge badge-soft-mint">AMM</span>' : '<span class="badge badge-violet">Curve</span>'}
          </div>
          <div class="market-stats">
            <div class="market-stat"><span>Price</span><b>${fmt.edge(m.priceEdge ?? 0, { maxFrac: 9 })} $PQSOL</b></div>
            <div class="market-stat"><span>Mkt Cap</span><b>${fmt.edge(m.marketCapEdge ?? 0)} $PQSOL</b></div>
            <div class="market-stat"><span>Volume</span><b>${fmt.edge(m.volumeEdge ?? 0)} $PQSOL</b></div>
          </div>
          <div>
            <div class="progress-meta"><span>${m.graduated ? 'Graduated to AMM' : 'Bonding curve progress'}</span><span>${m.graduated ? '100%' : `${pct.toFixed(1)}%`}</span></div>
            <div class="progress ${m.graduated ? '' : 'mint'}"><span style="width:${m.graduated ? 100 : pct}%"></span></div>
            <div class="progress-meta" style="margin-top:4px"><span>${escapeHtml(m.tradeCount ?? 0)} trades</span><span>${m.graduated ? 'AMM' : grad ? `Goal ${fmt.edge(grad)} $PQSOL` : ''}</span></div>
          </div>
          <span class="mini">Trade</span>
        </a>`;
      })
      .join('');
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
      renderGrid();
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
      renderGrid();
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
  $('refreshMarkets').addEventListener('click', load);
  load();
})();
