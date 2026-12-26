/* Ecosystem interactive category filter + live on-chain metric pills across all 9 protocols. */
(() => {
  'use strict';
  const Edge = window.Edge;
  if (!Edge) return;
  const { apiGet, rpcCall, fmt } = Edge;
  const $ = (id) => document.getElementById(id);

  function initFilters() {
    const bar = $('ecoFilters');
    const grid = $('ecoGrid');
    const countEl = $('ecoCount');
    if (!bar || !grid) return;
    const cards = [...grid.querySelectorAll('.eco-card')];
    bar.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-eco-filter]');
      if (!btn) return;
      const cat = btn.dataset.ecoFilter || 'all';
      bar.querySelectorAll('[data-eco-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      let shown = 0;
      cards.forEach((card) => {
        const match = cat === 'all' || card.dataset.ecoCat === cat;
        card.hidden = !match;
        if (match) shown += 1;
      });
      if (countEl) countEl.textContent = `Showing ${shown} of ${cards.length} live apps`;
    });
  }

  async function hydrateMetrics() {
    const [netRes, bridgeRes, mktsRes, namesRes, schedRes, stakeRes, sampleRes] = await Promise.allSettled([
      apiGet('/api/network', { timeout: 6000 }),
      apiGet('/api/bridge/status', { timeout: 6000 }),
      apiGet('/api/markets', { timeout: 6000 }),
      apiGet('/api/names', { timeout: 6000 }),
      apiGet('/api/schedules', { timeout: 6000 }),
      apiGet('/api/staking', { timeout: 6000 }),
      rpcCall('getRecentPerformanceSamples', [2], { timeout: 6000 }),
    ]);

    const net = netRes.status === 'fulfilled' ? netRes.value : null;
    const bridge = bridgeRes.status === 'fulfilled' ? bridgeRes.value : null;
    const mkts = mktsRes.status === 'fulfilled' ? mktsRes.value : null;
    const names = namesRes.status === 'fulfilled' ? namesRes.value : null;
    const scheds = schedRes.status === 'fulfilled' ? schedRes.value : null;
    const stake = stakeRes.status === 'fulfilled' ? stakeRes.value : null;
    const samples = sampleRes.status === 'fulfilled' && Array.isArray(sampleRes.value) ? sampleRes.value : null;

    if ($('ecoBridgeMetric')) {
      const avail = bridge?.availableNativeEdge ?? net?.bridgeVaultEdge;
      if (avail != null) $('ecoBridgeMetric').textContent = `${fmt.compact(avail)} PQSOL vault`;
    }
    if ($('ecoMarketsMetric')) {
      const list = Array.isArray(mkts?.markets) ? mkts.markets : [];
      $('ecoMarketsMetric').textContent = list.length
        ? `${fmt.num(list.length)} ${list.length === 1 ? 'market' : 'markets'} · 80% burn`
        : '500k AMM lock · 80% burn';
    }
    if ($('ecoNamesMetric') && names) {
      const n = Number(names.totalRegistered ?? names.names?.length ?? 0);
      $('ecoNamesMetric').textContent = `${fmt.num(n)} ${n === 1 ? 'name' : 'names'} · 80% burn`;
    }
    if ($('ecoSchedMetric') && scheds) {
      const list = Array.isArray(scheds.schedules) ? scheds.schedules : [];
      const active = list.filter((s) => s.status === 0).length;
      $('ecoSchedMetric').textContent = active ? `${fmt.num(active)} active escrows` : `${fmt.num(list.length)} escrows · on-chain`;
    }
    if ($('ecoStakeMetric') && stake) {
      const vals = Array.isArray(stake.validators) ? stake.validators.length : 1;
      $('ecoStakeMetric').textContent = `70% loop · ${fmt.num(vals)} ${vals === 1 ? 'validator' : 'validators'}`;
    }
    if ($('ecoSlotMetric') && net?.slot != null) {
      $('ecoSlotMetric').textContent = `Slot #${fmt.slot(net.slot)}`;
    }
    if ($('ecoRpcMetric') && samples?.length) {
      const s0 = samples[0];
      if (s0?.numSlots > 0 && s0?.samplePeriodSecs > 0) {
        const ms = Math.round((s0.samplePeriodSecs * 1000) / s0.numSlots);
        $('ecoRpcMetric').textContent = `~${ms} ms / slot · Agave 5`;
      }
    }
  }

  initFilters();
  hydrateMetrics();
})();
