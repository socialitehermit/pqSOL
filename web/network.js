/* Live PQSOL L1 telemetry: chain health, epoch, genesis, reserve, burn sink, programs. */
(() => {
  const Edge = window.Edge;
  const { apiGet, rpcCall, rpcUrl, fmt, escapeHtml, copyPill, addressLink, txLink, shortAddr, isValidAddress } = Edge;
  const $ = (id) => document.getElementById(id);
  let burnSinkPda = '';
  let lastPqSampleAt = 0;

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

  async function refreshPqTelemetry(force = false) {
    if (!force && Date.now() - lastPqSampleAt < 12000) return;
    lastPqSampleAt = Date.now();
    const rpc = typeof rpcUrl === 'function' ? rpcUrl() : 'https://pqsol.xyz/rpc';
    const benchCmd = `curl -s ${rpc} -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getRecentPerformanceSamples","params":[5]}'`;
    if ($('pqBenchCmd')) $('pqBenchCmd').textContent = benchCmd;
    if ($('pqBenchCopy')) $('pqBenchCopy').setAttribute('data-copy', benchCmd);

    try {
      const [samplesRes, procRes, finRes, sigsRes] = await Promise.allSettled([
        rpcCall('getRecentPerformanceSamples', [5]),
        rpcCall('getSlot', [{ commitment: 'processed' }]),
        rpcCall('getSlot', [{ commitment: 'finalized' }]),
        rpcCall('getSignaturesForAddress', ['11111111111111111111111111111111', { limit: 40, commitment: 'finalized' }]),
      ]);

      let avgMs = null;
      if (samplesRes.status === 'fulfilled' && Array.isArray(samplesRes.value) && samplesRes.value.length) {
        const s0 = samplesRes.value[0];
        const slots = Number(s0.numSlots);
        const secs = Number(s0.samplePeriodSecs);
        if (slots > 0 && secs > 0) {
          avgMs = (secs * 1000) / slots;
          setText('pqSlotMs', `${Math.round(avgMs)} ms (target 200 ms)`);
          setText('pqSlotsWindow', `${fmt.num(slots)} slots / ${secs}s`);
        }
      }

      if (procRes.status === 'fulfilled' && finRes.status === 'fulfilled') {
        const proc = Number(procRes.value);
        const fin = Number(finRes.value);
        if (Number.isFinite(proc) && Number.isFinite(fin)) {
          const lag = Math.max(0, proc - fin);
          const msEst = avgMs ? ` (~${Math.round(lag * avgMs)} ms)` : '';
          setText('pqFinalityLag', `${fmt.num(lag)} ${lag === 1 ? 'slot' : 'slots'}${msEst}`);
        }
      }

      let shownV2 = false;
      if (sigsRes.status === 'fulfilled' && Array.isArray(sigsRes.value)) {
        const v2Entry = sigsRes.value.find((e) => !e.err && /^[0-9a-f]{64}$/.test(e.signature || ''));
        if (v2Entry) {
          const tx = await rpcCall('getTransaction', [
            v2Entry.signature,
            { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'finalized' },
          ]);
          const b64 = tx?.transaction?.[0];
          if (tx?.version === 2 && typeof b64 === 'string') {
            const wireBytes = atob(b64).length;
            setText('pqWireObserved', `${fmt.num(wireBytes)} B`);
            setText('pqWireRatio', `${(wireBytes / 215).toFixed(1)}× (vs 215 B Ed25519)`);
            const el = $('pqLatestV2');
            if (el) {
              el.innerHTML = `<a href="${txLink(v2Entry.signature)}" class="mono">${escapeHtml(shortAddr(v2Entry.signature, 6, 6))}</a> <span class="muted">slot ${fmt.slot(tx.slot)}</span>`;
            }
            shownV2 = true;
          }
        }
      }
      if (!shownV2) {
        try {
          const arch = await apiGet('/api/pq/recent?limit=1');
          const first = arch?.transactions?.[0];
          if (first?.txid && first?.wireBytes) {
            setText('pqWireObserved', `${fmt.num(first.wireBytes)} B`);
            setText('pqWireRatio', `${(first.wireBytes / 215).toFixed(1)}× (vs 215 B Ed25519)`);
            const el = $('pqLatestV2');
            if (el) {
              el.innerHTML = `<a href="${txLink(first.txid)}" class="mono">${escapeHtml(shortAddr(first.txid, 6, 6))}</a> <span class="muted">slot ${fmt.slot(first.slot)} (archived)</span>`;
            }
            shownV2 = true;
          }
        } catch {}
      }
      if (!shownV2) {
        setText('pqWireObserved', '3,898 B (standard 1-signer)');
        setText('pqWireRatio', '18.1× (vs 215 B Ed25519)');
        setText('pqLatestV2', 'None archived yet');
      }
    } catch {}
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
      refreshPqTelemetry(false);
    } catch (err) {
      $('networkStatus').textContent = 'Unavailable';
      $('networkStatus').className = 'badge badge-danger';
    }
  }

  $('refreshNetwork').addEventListener('click', () => { refresh(); refreshPqTelemetry(true); });
  refresh();
  refreshPqTelemetry(true);
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  setInterval(() => { if (!document.hidden) refreshBurnSink(); }, 12000);
})();
