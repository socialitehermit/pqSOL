/* The header and network overview use the same network and vault snapshot. */
(() => {
  const { apiGet, fmt, copyPill, escapeHtml, coinLink, shortAddr, addressLink, isValidAddress, tokenImageHtml } = window.Edge;
  const $ = (id) => document.getElementById(id);
  const amount = (value) => value == null ? '—' : `${fmt.edge(value)} PQSOL`;
  let config = {};
  let network;

  function renderTotals() {
    $('statBurned').textContent = amount(network?.totalFeesBurnedEdge ?? config.totalFeesBurnedEdge);
    const count = network?.totalMarkets ?? config.totalMarkets;
    const volume = network?.totalVolumeEdge ?? config.totalVolumeEdge;
    $('statMarkets').textContent = count == null ? 'Market count unavailable' : `${fmt.num(count)} ${Number(count) === 1 ? 'market' : 'markets'}`;
    $('statVolume').textContent = volume == null ? '' : `${amount(volume)} total volume`;
  }

  document.addEventListener('edge:status', ({ detail: { net, status } }) => {
    network = net;
    $('statSlot').textContent = fmt.slot(net?.slot);
    $('statEpoch').textContent = fmt.slot(net?.epoch);
    const validators = net?.validatorCount;
    $('statValidators').textContent = validators == null ? '' : `${fmt.num(validators)} ${validators === 1 ? 'validator' : 'validators'}`;
    $('statReserve').textContent = amount(status?.availableNativeEdge ?? net?.bridgeVaultEdge);
    if (isValidAddress(status?.bridgeVaultPda)) $('homeVault').href = addressLink(status.bridgeVaultPda);
    const genesis = $('ledgerGenesis');
    if (genesis.querySelector('button')?.dataset.copy !== net?.genesisHash) {
      genesis.innerHTML = copyPill(net?.genesisHash, { short: true, mono: true, title: 'Copy PQSOL genesis hash' });
    }
    renderTotals();
  });

  function renderMarkets(payload) {
    const host = $('featuredMarkets');
    const markets = Array.isArray(payload) ? payload : payload?.markets;
    if (!Array.isArray(markets)) {
      host.innerHTML = '<p>Market data unavailable. <a href="/markets">Try the markets page</a>.</p>';
      return;
    }
    config = { totalMarkets: markets.length, ...payload.config };
    if (isValidAddress(config.burnSinkPda)) $('homeBurn').href = addressLink(config.burnSinkPda);
    if (isValidAddress(config.treasuryPda)) $('homeTreasury').href = addressLink(config.treasuryPda);
    renderTotals();
    if (!markets.length) {
      host.innerHTML = '<p>No markets yet. <a href="/launchpad">Launch the first token</a>.</p>';
      return;
    }
    const rows = [...markets].sort((a, b) => Number(b.volumeEdge || 0) - Number(a.volumeEdge || 0)).slice(0, 4);
    host.innerHTML = rows.map((m) => {
      const mint = m.mint || m.address || '';
      const pct = Math.max(0, Math.min(100, Number(m.graduationProgressPct ?? (m.graduated ? 100 : 0))));
      return `<a class="market-pane" href="${coinLink(mint)}">
        <div class="market-top">
          <span class="market-art">${tokenImageHtml(m, { monogramClass: 'monogram' })}</span>
          <div class="market-info">
            <h3>${escapeHtml(m.name || 'Unknown token')}</h3>
            <p class="market-symbol">$${escapeHtml(m.symbol || '—')} (${escapeHtml(shortAddr(mint, 4, 4))})</p>
          </div>
        </div>
        <p class="market-state">${m.graduated ? 'Graduated AMM' : 'Bonding curve'}</p>
        <p class="market-price">Price: ${m.priceEdge == null ? '—' : `${fmt.edge(m.priceEdge, { maxFrac: 9 })} PQSOL`}<br>Market cap: ${amount(m.marketCapEdge)}<br>Volume: ${amount(m.volumeEdge)}</p>
        <div>
          <div class="progress-meta"><span>${m.graduated ? 'AMM liquidity locked' : 'Graduation'}</span><span>${pct.toFixed(1)}%</span></div>
          <div class="progress"><span style="width:${m.graduated ? 100 : pct}%"></span></div>
        </div>
        <span class="mini">Trade</span>
      </a>`;
    }).join('');
  }

  function renderBlocks(data) {
    const host = $('homeBlocks');
    const blocks = data?.recentBlocks;
    $('chainSummary').textContent = data?.blockHeight == null ? '' : `Block height ${fmt.slot(data.blockHeight)}`;
    if (!blocks?.length) {
      host.textContent = data ? 'Waiting for the next block…' : 'Block data unavailable. Retrying in 10 seconds.';
      return;
    }
    host.innerHTML = blocks.slice(0, 4).map((block) => {
      const slot = block.slot ?? block.blockHeight;
      const count = block.transactionCount ?? block.txCount ?? block.signatures?.length ?? 0;
      const hash = block.blockhash || block.hash;
      return `<a class="block-row" href="/explorer">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10"/></svg>
        <span>Slot ${fmt.slot(slot)}</span>
        <span>${fmt.num(count)} ${count === 1 ? 'tx' : 'txs'}</span>
        <span class="mono">${hash ? escapeHtml(shortAddr(hash, 5, 5)) : '—'}</span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
      </a>`;
    }).join('');
  }

  function refresh() {
    if (document.hidden) return;
    apiGet('/api/markets').then(renderMarkets, () => renderMarkets(null));
    apiGet('/api/explorer/recent').then(renderBlocks, () => renderBlocks(null));
  }

  refresh();
  setInterval(refresh, 10000);
})();
