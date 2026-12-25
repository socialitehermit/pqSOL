/* Live PQSOL L1 telemetry: chain health, epoch, genesis, reserve, burn sink, programs. */
(() => {
  const Edge = window.Edge;
  const { apiGet, rpcCall, fmt, escapeHtml, copyPill, addressLink, isValidAddress } = Edge;
  const $ = (id) => document.getElementById(id);
  let burnSinkPda = '';

  function setText(id, value) {
    const el = $(id);
    if (el) el.textContent = value;
  }

  function renderPrograms(net, status, config) {
    const host = $('netPrograms');
    const bridgeProgram = status?.bridgeProgramId || net?.bridgeProgramId || '';
    const ammProgram = net?.ammProgramId || config?.ammProgramId || '';
    const burnSink = config?.burnSinkPda || burnSinkPda || '';
    const treasury = config?.treasuryPda || '';
    const rows = [
      ['Bridge program', bridgeProgram],
      ['AMM program', ammProgram],
      ['Bridge vault PDA', status?.bridgeVaultPda || ''],
      ['Burn sink PDA', burnSink],
      ['Treasury PDA', treasury],
    ];
    host.innerHTML = rows
      .filter(([, v]) => v)
      .map(([label, id]) => {
        const addr = typeof id === 'string' && id.includes('copy-pill') ? id : copyPill(id, { short: true, mono: true });
        const link = isValidAddress(id) ? `<a class="tiny" href="${addressLink(id)}">Explorer ↗</a>` : '';
        return `<div class="program-row"><b>${escapeHtml(label)}</b><div class="row">${addr}${link}</div></div>`;
      })
      .join('') || '<div class="empty">Program IDs unavailable.</div>';
  }

  function renderNetwork(net, status, config) {
    const ok = net && net.status !== 'error';
    const statusEl = $('networkStatus');
    statusEl.textContent = ok ? 'Connected' : 'Unavailable';
    statusEl.className = `badge ${ok ? 'badge-soft-mint' : 'badge-danger'}`;
    $('networkLiveDot').className = `live-dot ${ok ? '' : 'danger'}`;
    if (!net) return;

    setText('netSlot', fmt.slot(net.slot));
    setText('netSlotSub', ok ? 'Latest processed slot' : 'Slot unavailable');
    setText('netBlockHeight', fmt.slot(net.blockHeight));
    setText('netEpoch', net.epoch !== undefined ? fmt.slot(net.epoch) : '—');
    setText('netEpochSub', net.slotIndex !== undefined && net.slotsInEpoch ? `${fmt.slot(net.slotIndex)} / ${fmt.slot(net.slotsInEpoch)} slots` : '—');
    const tps = Number(net.tps);
    setText('netTps', Number.isFinite(tps) ? tps.toFixed(1) : '—');
    setText('netValidators', `Validators: ${net.validatorCount !== undefined ? fmt.num(net.validatorCount) : '—'}`);
    setText('netShred', net.shredVersion !== undefined ? String(net.shredVersion) : '—');
    setText('netStatusText', net.status ? String(net.status) : '—');

    const slotIndex = Number(net.slotIndex);
    const slotsInEpoch = Number(net.slotsInEpoch);
    let pct = 0;
    if (Number.isFinite(slotIndex) && Number.isFinite(slotsInEpoch) && slotsInEpoch > 0) pct = Math.max(0, Math.min(100, (slotIndex / slotsInEpoch) * 100));
    $('netEpochBar').querySelector('span').style.width = `${pct}%`;
    setText('netEpochPct', Number.isFinite(slotsInEpoch) && slotsInEpoch > 0 ? `${pct.toFixed(1)}%` : '—');
    setText('netEpochLeft', net.epoch !== undefined ? `Epoch ${fmt.slot(net.epoch)}` : '—');
    setText('netEpochRight', Number.isFinite(slotsInEpoch) && slotsInEpoch > 0 ? `${fmt.slot(slotsInEpoch)} slots per epoch` : '—');

    $('netGenesis').innerHTML = net.genesisHash ? copyPill(net.genesisHash, { mono: true }) : '<span class="muted">—</span>';
    const rpc = net.rpcUrl || window.Edge.rpcUrl();
    $('netRpc').innerHTML = copyPill(rpc, { mono: true });

    setText('netBridgeReserve', (status?.availableNativeEdge ?? net.bridgeVaultEdge) !== undefined ? `${fmt.edge(status?.availableNativeEdge ?? net.bridgeVaultEdge)} PQSOL` : '—');
    setText('netMainnetReserve', status?.availableMainnetEdge != null ? `${fmt.edge(status.availableMainnetEdge)} PQSOL` : 'Unavailable');
    setText('netTotalReleased', status?.totalReleasedEdge !== undefined ? `${fmt.edge(status.totalReleasedEdge)} PQSOL` : '—');
    setText('netTotalReturned', status?.totalReturnedEdge !== undefined ? `${fmt.edge(status.totalReturnedEdge)} PQSOL` : '—');
    setText('netBridgeMode', [status?.state, status?.mode].filter(Boolean).join(' · ') || '—');
    const mint = status?.mainnetMint || net.mainnetMint;
    if (isValidAddress(mint)) {
      $('netMainnetMint').innerHTML = copyPill(mint, { short: true, mono: true });
    } else {
      $('netMainnetMint').innerHTML = '<span class="badge badge-warn">Pending launch</span>';
    }
    const vaultPda = status?.bridgeVaultPda;
    $('netBridgeVault').innerHTML = isValidAddress(vaultPda) ? `${copyPill(vaultPda, { short: true, mono: true })} <a class="tiny" href="${addressLink(vaultPda)}">Explorer ↗</a>` : '<span class="muted">—</span>';

    const burned = net.totalFeesBurnedEdge ?? config?.totalFeesBurnedEdge;
    const collected = net.totalFeesCollectedEdge ?? config?.totalFeesCollectedEdge;
    setText('netFeesBurned', burned !== undefined && burned !== null ? `${fmt.edge(burned)} PQSOL` : '—');
    setText('netFeesCollected', collected !== undefined && collected !== null ? `${fmt.edge(collected)} PQSOL` : '—');
    const burnBps = Number(config?.burnShareBps ?? 8000);
    setText('netBurnShare', `${(burnBps / 100).toFixed(0)}% of fees`);
    const markets = net.totalMarkets ?? config?.totalMarkets;
    const volume = net.totalVolumeEdge ?? config?.totalVolumeEdge;
    setText('netMarkets', markets == null ? '—' : fmt.num(markets));
    setText('netVolume', volume == null ? '—' : `${fmt.edge(volume)} PQSOL`);
    const sink = config?.burnSinkPda || burnSinkPda;
    if (sink) burnSinkPda = sink;
    $('netBurnSink').innerHTML = isValidAddress(sink) ? `${copyPill(sink, { short: true, mono: true })} <a class="tiny" href="${addressLink(sink)}">Explorer ↗</a>` : '<span class="muted">—</span>';
    renderPrograms(net, status, config);
  }

  async function refreshBurnSink() {
    if (!isValidAddress(burnSinkPda)) return;
    try {
      const result = await rpcCall('getBalance', [burnSinkPda, { commitment: 'confirmed' }]);
      const lamports = result && typeof result === 'object' && 'value' in result ? result.value : result;
      const bi = Edge.toBigIntInteger(lamports);
      setText('netBurnSinkBalance', bi !== null ? `${fmt.units(bi, 9, { maxFrac: 6 })} PQSOL` : '—');
    } catch {
      setText('netBurnSinkBalance', '—');
    }
  }

  async function refresh() {
    try {
      const [netRes, statusRes, marketsRes] = await Promise.allSettled([apiGet('/api/network'), apiGet('/api/bridge/status'), apiGet('/api/markets')]);
      const net = netRes.status === 'fulfilled' ? netRes.value : null;
      const status = statusRes.status === 'fulfilled' ? statusRes.value : null;
      const config = marketsRes.status === 'fulfilled' ? marketsRes.value?.config || {} : null;
      if (config?.burnSinkPda) burnSinkPda = config.burnSinkPda;
      renderNetwork(net, status, config);
      refreshBurnSink();
    } catch (err) {
      $('networkStatus').textContent = 'Unavailable';
      $('networkStatus').className = 'badge badge-danger';
    }
  }

  $('refreshNetwork').addEventListener('click', refresh);
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  setInterval(() => { if (!document.hidden) refreshBurnSink(); }, 12000);
})();
