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
    host.innerHTML = blocks.slice(0, 5).map((block) => {
      const slot = block.slot ?? block.blockHeight;
      const count = block.transactionCount ?? block.txCount ?? block.signatures?.length ?? 0;
      const hash = block.blockhash || block.hash;
      const href = slot != null ? `/explorer/block/${encodeURIComponent(slot)}` : '/explorer';
      return `<a class="block-row" href="${href}">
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

  /* #1 Live mempool-style FLIP block strip inside hero */
  function initBlockStrip() {
    const host = $('homeBlockStrip');
    if (host && typeof window.Edge.mountBlockStrip === 'function') {
      window.Edge.mountBlockStrip(host, { title: 'Live Agave 5 blocks', keep: 8, hero: true });
    }
  }

  /* #6 Interactive isometric V2 pipeline diagram */
  function initV2Pipeline() {
    const stage = $('v2PipeStage');
    const detail = $('v2LayerDetail');
    const pauseBtn = $('v2PipePause');
    const replayBtn = $('v2PipeReplay');
    if (!stage || !detail) return;
    const layers = [
      {
        title: '01 · FIPS-204 ML-DSA-44 lattice key',
        copy: 'Self-custody PQSOL wallets generate a 1,312-byte public key locally and derive a standard 32-byte Solana address PDA. Every transaction carries a 2,420-byte ML-DSA-44 signature produced in the browser.',
        spec: 'scheme=0x01 · bump=1 B · pubkey=1,312 B · sig=2,420 B',
      },
      {
        title: '02 · 0x82 Transaction V2 wire frame',
        copy: 'Prefix byte 0x82 opens a SIMD-0759 V2 message with a compact configMask bitfield, account keys, blockhash, and instructions. Its 64-char hex transaction ID is the BLAKE3 hash of the message and signature payload.',
        spec: 'prefix=0x82 · configMask popcount · wire=3,898 B · txid=BLAKE3(32 B)',
      },
      {
        title: '03 · Native Agave 5 sigverify',
        copy: 'Validators verify ML-DSA-44 signatures natively inside consensus sigverify before execution instead of burning SBPF compute units inside an escrow contract. Flat network fee is 0.1 PQSOL (50% protocol burn).',
        spec: 'agave=5.0.0-alpha.2 · feature=enable_tx_v2 · base_fee=0.1 PQSOL (100M lamports)',
      },
      {
        title: '04 · Alpenglow / Votor 200 ms finality',
        copy: 'Once sigverify passes, the 4-shred V2 transaction commits in a ~200 ms Alpenglow slot with zero inflation and is immediately queryable via getTransaction(maxSupportedTransactionVersion: 2).',
        spec: 'target_slot=200 ms · shreds=4 × 1,232 B · inflation=0%',
      },
    ];
    let userPaused = false;
    let inView = true;

    function syncPause() {
      stage.classList.toggle('is-paused', userPaused || !inView);
      if (pauseBtn) {
        pauseBtn.textContent = userPaused ? 'Resume' : 'Pause';
        pauseBtn.setAttribute('aria-pressed', String(userPaused));
      }
    }

    function selectLayer(idx) {
      const i = Math.max(0, Math.min(layers.length - 1, Number(idx) || 0));
      document.querySelectorAll('[data-v2-layer]').forEach((el) => {
        const active = Number(el.dataset.v2Layer) === i;
        el.classList.toggle('is-active', active);
        if (el.tagName === 'BUTTON') el.setAttribute('aria-selected', String(active));
      });
      const item = layers[i];
      detail.innerHTML = `<h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.copy)}</p><code>${escapeHtml(item.spec)}</code>`;
    }

    document.querySelectorAll('[data-v2-layer]').forEach((el) => {
      el.addEventListener('click', () => selectLayer(el.dataset.v2Layer));
      if (el.tagName !== 'BUTTON') {
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            selectLayer(el.dataset.v2Layer);
          }
        });
      }
    });

    if (pauseBtn) {
      pauseBtn.addEventListener('click', () => {
        userPaused = !userPaused;
        syncPause();
      });
    }
    if (replayBtn) {
      replayBtn.addEventListener('click', () => {
        userPaused = false;
        syncPause();
        stage.querySelectorAll('.v2-pulse').forEach((p) => {
          p.style.animation = 'none';
          void p.getBoundingClientRect();
          p.style.animation = '';
        });
      });
    }
    if (typeof IntersectionObserver !== 'undefined') {
      const io = new IntersectionObserver((entries) => {
        inView = Boolean(entries[0]?.isIntersecting);
        syncPause();
      }, { threshold: 0.05 });
      io.observe(stage);
    }
    selectLayer(0);
  }

  /* #7 Expandable comparison matrix + mobile column tabs */
  function initCompare() {
    const root = $('pqCompare');
    if (!root) return;
    root.querySelectorAll('[data-cmp-row]').forEach((row) => {
      const toggle = () => {
        const next = row.getAttribute('aria-expanded') !== 'true';
        row.setAttribute('aria-expanded', String(next));
      };
      row.addEventListener('click', toggle);
      row.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          toggle();
        }
      });
    });
    const tabs = [...root.querySelectorAll('[data-cmp-select]')];
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.cmpSelect;
        tabs.forEach((b) => b.setAttribute('aria-selected', String(b === tab)));
        root.querySelectorAll('[data-cmp-col]').forEach((cell) => {
          cell.classList.toggle('is-active-col', cell.dataset.cmpCol === target);
        });
      });
    });
  }

  initBlockStrip();
  initV2Pipeline();
  initCompare();
  refresh();
  setInterval(refresh, 10000);
})();
