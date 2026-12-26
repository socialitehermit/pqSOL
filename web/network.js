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
    const escrowProgram = net?.escrowProgramId || '';
    const namesProgram = net?.namesProgramId || '';
    const burnSink = config?.burnSinkPda || burnSinkPda || '';
    const treasury = config?.treasuryPda || '';
    const rows = [
      ['TorusBridge program (edge-bridge)', bridgeProgram],
      ['BasisDEX / LocusPad program (edge-amm)', ammProgram],
      ['Latch program (edge-escrow)', escrowProgram],
      ['PQNS program (edge-names)', namesProgram],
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
    let lastAvgSlotMs = 200;
    const tps = Number(net.tps);
    const valCount = net.validatorCount !== undefined ? fmt.num(net.validatorCount) : '—';
    const capTps = Math.round((1000 / lastAvgSlotMs) * (48_000_000 / 25_000));
    setText('netTps', `~${fmt.num(capTps)}`);
    setText('netValidators', `48M CU/slot${Number.isFinite(tps) && tps > 0 ? ` · live ${tps.toFixed(1)} TPS` : ''} · Validators: ${valCount}`);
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

    const pqf = net.pqConsensusFinality;
    if (pqf && typeof pqf === 'object') {
      setText('netPqSlot', pqf.slot !== undefined ? fmt.slot(pqf.slot) : '—');
      const qPct = Number.isFinite(Number(pqf.quorumBps)) ? `${(Number(pqf.quorumBps) / 100).toFixed(1)}%` : '—';
      setText('netPqQuorum', `${qPct} (${pqf.signerCount ?? 0} signer${pqf.signerCount === 1 ? '' : 's'})`);
      setText('netPqVotes', `${fmt.num(pqf.verifiedVotesTotal ?? 0)} / ${fmt.num(pqf.rejectedVotesTotal ?? 0)}`);
      const firstSigner = Array.isArray(pqf.signers) && pqf.signers[0] ? pqf.signers[0].mlDsaAddress : null;
      const signerEl = $('netPqSigner');
      if (signerEl) signerEl.innerHTML = isValidAddress(firstSigner) ? copyPill(firstSigner, { short: true, mono: true }) : '<span class="muted">—</span>';
      setText('netPqFinalityBadge', pqf.enforced ? 'ML-DSA-44 ENFORCED' : 'ML-DSA-44');
    }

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

  const MTU_BYTES = 4928;
  const WIRE_DEFAULT = 3898;
  const SLOT_TARGET_MS = 200;

  function renderWireGauge(bytes) {
    const used = Number.isFinite(Number(bytes)) && Number(bytes) > 0 ? Math.round(Number(bytes)) : WIRE_DEFAULT;
    const pct = Math.min(100, (used / MTU_BYTES) * 100);
    const free = Math.max(0, MTU_BYTES - used);
    setText('mtuWireHead', `${fmt.num(used)} B / ${fmt.num(MTU_BYTES)} B`);
    const meter = $('mtuWireMeter');
    if (meter) {
      const usedEl = meter.querySelector('.mtu-used');
      const freeEl = meter.querySelector('.mtu-free');
      if (usedEl) {
        usedEl.style.width = `${pct.toFixed(1)}%`;
        usedEl.textContent = `${fmt.num(used)} B · ${pct.toFixed(1)}%`;
      }
      if (freeEl) freeEl.textContent = `${fmt.num(free)} B headroom`;
    }
    setText('mtuLegend', `${fmt.num(used)} B V2 frame vs 4 × 1,232 B = ${fmt.num(MTU_BYTES)} B UDP shred MTU budget (${Math.max(1, Math.ceil(used / 1232))} data shreds). Legacy Ed25519 is 215 B (1 shred); ML-DSA-44 is ~${(used / 215).toFixed(1)}× larger.`);
  }

  function renderSlotGauge(ms) {
    const meter = $('mtuSlotMeter');
    if (!meter) return;
    const usedEl = meter.querySelector('.mtu-used');
    const freeEl = meter.querySelector('.mtu-free');
    if (!Number.isFinite(ms) || ms <= 0) {
      setText('mtuSlotHead', `— / ${SLOT_TARGET_MS} ms target`);
      if (usedEl) { usedEl.style.width = '0%'; usedEl.textContent = '—'; }
      if (freeEl) freeEl.textContent = `${SLOT_TARGET_MS} ms target`;
      return;
    }
    const rounded = Math.round(ms);
    const pct = Math.min(100, (ms / SLOT_TARGET_MS) * 100);
    setText('mtuSlotHead', `${rounded} ms / ${SLOT_TARGET_MS} ms target`);
    if (usedEl) {
      usedEl.style.width = `${pct.toFixed(1)}%`;
      usedEl.textContent = `${rounded} ms · ${pct.toFixed(1)}%`;
    }
    if (freeEl) {
      freeEl.textContent = ms <= SLOT_TARGET_MS
        ? `${Math.round(SLOT_TARGET_MS - ms)} ms margin`
        : `${Math.round(ms - SLOT_TARGET_MS)} ms over budget`;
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
          renderSlotGauge(avgMs);
          const capLive = Math.round((1000 / Math.max(80, avgMs)) * (48_000_000 / 25_000));
          setText('netTps', `~${fmt.num(capLive)}`);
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
            renderWireGauge(wireBytes);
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
            renderWireGauge(first.wireBytes);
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
        renderWireGauge(WIRE_DEFAULT);
      }
    } catch {}
  }

  /* ---------- Ecosystem Fee Loop (70 / 27 / 3) ---------- */
  const FEE_WALLETS = [
    { key: 'stakingRewardsPool', label: 'Validators & PQ Delegators', fallbackPct: 70 },
    { key: 'grantsBountiesWallet', label: 'Grants & Bounties', fallbackPct: 27 },
    { key: 'foundationWallet', label: 'Foundation & Core Ops', fallbackPct: 3 },
  ];

  function renderEcoLoop(staking) {
    const rowsHost = $('ecoLoopRows');
    if (!rowsHost) return;
    if (!staking) {
      rowsHost.innerHTML = '<div class="empty">Staking telemetry unavailable.</div>';
      return;
    }
    const split = staking.splitBps || {};
    const totalBps = Number(split.validatorsAndDelegators ?? 7000) + Number(split.grantsAndBounties ?? 2700) + Number(split.foundation ?? 300);
    const wallets = staking.wallets || {};
    const rows = FEE_WALLETS.map(({ key, label, fallbackPct }) => {
      const w = wallets[key] || {};
      const bps = Number(w.shareBps ?? Math.round((fallbackPct * 10000) / 100));
      const pct = totalBps > 0 ? (bps / totalBps) * 100 : fallbackPct;
      const address = w.address || '';
      const balance = w.balanceEdge !== undefined && w.balanceEdge !== null
        ? `${fmt.edge(w.balanceEdge)} PQSOL`
        : w.balanceLamports !== undefined && w.balanceLamports !== null
          ? `${fmt.units(w.balanceLamports, 9, { maxFrac: 6 })} PQSOL`
          : '—';
      const addrHtml = isValidAddress(address)
        ? `${copyPill(address, { short: true, mono: true, title: 'Copy ML-DSA-44 address' })} <a class="tiny" href="${addressLink(address)}">Explorer ↗</a>`
        : '<span class="muted">—</span>';
      return `<div class="eco-loop-row">
        <div class="eco-loop-main">
          <span class="eco-loop-pct">${escapeHtml(pct.toFixed(0))}%</span>
          <div>
            <b>${escapeHtml(label)}</b>
            <div class="row" style="margin-top:6px">${addrHtml}<span class="badge badge-pq">ML-DSA-44</span></div>
          </div>
        </div>
        <div class="eco-loop-bal">${escapeHtml(balance)}</div>
      </div>`;
    }).join('');
    rowsHost.innerHTML = rows;
  }

  function renderValidatorsTable(staking) {
    const host = $('netValidatorsTable');
    if (!host) return;
    const validators = Array.isArray(staking?.validators) ? staking.validators : [];
    setText('netStakeEpoch', staking?.epoch !== undefined && staking?.epoch !== null ? `Epoch ${fmt.slot(staking.epoch)}` : 'Epoch —');
    if (!validators.length) {
      host.innerHTML = '<div class="empty">No active validators reported yet.</div>';
      return;
    }
    host.innerHTML = `<table class="table" style="min-width:0">
      <thead><tr><th>Node / Vote</th><th class="num">Activated stake</th><th>Status</th></tr></thead>
      <tbody>${validators
        .map((v) => {
          const node = v.nodePubkey || '';
          const vote = v.votePubkey || '';
          const stake = v.activatedStakeEdge !== undefined && v.activatedStakeEdge !== null
            ? `${fmt.edge(v.activatedStakeEdge)} PQSOL`
            : v.activatedStakeLamports !== undefined && v.activatedStakeLamports !== null
              ? `${fmt.units(v.activatedStakeLamports, 9, { maxFrac: 4 })} PQSOL`
              : '—';
          const statusBadge = v.delinquent
            ? '<span class="badge badge-danger">Delinquent</span>'
            : '<span class="badge badge-soft-mint">Active</span>';
          const boot = v.isBootstrap ? ' <span class="badge badge-pq">Bootstrap</span>' : '';
          return `<tr>
            <td>
              ${node ? copyPill(node, { short: true, mono: true, title: 'Copy node pubkey' }) : '—'}
              <span class="sub">vote ${vote ? copyPill(vote, { short: true, mono: true, title: 'Copy vote pubkey' }) : '—'} · ${Number(v.commission ?? 0)}% commission</span>
            </td>
            <td class="num">${escapeHtml(stake)}</td>
            <td>${statusBadge}${boot}</td>
          </tr>`;
        })
        .join('')}</tbody></table>`;
  }

  function renderDistributions(staking) {
    const host = $('netDistributions');
    if (!host) return;
    const list = Array.isArray(staking?.recentDistributions) ? staking.recentDistributions : [];
    if (!list.length) {
      host.innerHTML = '<div class="empty">No epoch distributions yet — starts when Mainnet fees flow</div>';
      return;
    }
    host.innerHTML = list
      .slice(0, 12)
      .map((d) => {
        const total = d.totalDistributedEdge !== undefined && d.totalDistributedEdge !== null
          ? `${fmt.edge(d.totalDistributedEdge)} PQSOL`
          : d.totalDistributedLamports !== undefined
            ? `${fmt.units(d.totalDistributedLamports, 9, { maxFrac: 4 })} PQSOL`
            : '—';
        const txIds = Array.isArray(d.txIds) ? d.txIds.filter(Boolean) : [];
        const txHtml = txIds.length
          ? txIds.slice(0, 2).map((sig) => `<a class="tiny mono" href="${txLink(sig)}">${escapeHtml(shortAddr(sig, 6, 6))}</a>`).join(' ')
          : '';
        const recipients = d.recipientCount !== undefined && d.recipientCount !== null ? `${fmt.num(d.recipientCount)} recipients` : '';
        return `<div class="program-row">
          <b>Epoch ${escapeHtml(d.epoch !== undefined ? fmt.slot(d.epoch) : '—')} · ${escapeHtml(total)}</b>
          <div class="row"><span class="tiny muted">${escapeHtml([recipients, d.distributedAt ? fmt.time(d.distributedAt) : ''].filter(Boolean).join(' · '))}</span>${txHtml}</div>
        </div>`;
      })
      .join('');
  }

  async function refreshStaking() {
    try {
      const staking = await apiGet('/api/staking');
      renderEcoLoop(staking);
      renderValidatorsTable(staking);
      renderDistributions(staking);
    } catch {
      renderEcoLoop(null);
      renderValidatorsTable(null);
      renderDistributions(null);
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
      refreshPqTelemetry(false);
      refreshStaking();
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
