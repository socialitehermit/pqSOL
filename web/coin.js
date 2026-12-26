/* Single token detail + buy/sell swap terminal for bonding curve or graduated AMM. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { apiGet, apiPost, fmt, escapeHtml, copyPill, parseUnits, unitsToDecimalString, isValidAddress, addressLink, txLink, safeImageUrl } = Edge;
  const $ = (id) => document.getElementById(id);
  const fmtPq = (h) => (h ? (String(h).endsWith('.pq') ? String(h) : `${h}.pq`) : '');

  const state = {
    mint: '',
    market: null,
    trades: [],
    apiConfig: {},
    rawConfig: null,
    rawPool: null,
    ammProgramId: '',
    burnSinkPda: '',
    treasuryPda: '',
    poolPda: '',
    edgeVaultPda: '',
    tokenVaultPda: '',
    side: 'buy',
    slippageBps: 100,
    balanceLamports: null,
    tokenRaw: null,
    busy: false,
    quote: null,
    minOut: 0n,
    candleInterval: 60,
    candles: [],
    holdersData: null,
    comments: [],
    replyParentId: 0,
    commentBusy: false,
    feeShares: [{ recipient: '', shareBps: 10000 }],
    holderRewards: null,
  };

  function parseMint() {
    const match = /^\/coin\/([^/]+)\/?$/.exec(location.pathname);
    if (match) {
      try { return decodeURIComponent(match[1]); } catch { return match[1]; }
    }
    return new URLSearchParams(location.search).get('mint') || '';
  }
  function getApiConfig() {
    return {
      tradeFeeBps: state.rawConfig?.tradeFeeBps ?? BigInt(Number(state.apiConfig.tradeFeeBps ?? 100)),
      burnShareBps: state.rawConfig?.burnShareBps ?? BigInt(Number(state.apiConfig.burnShareBps ?? 8000)),
      graduationEdgeLamports: state.rawConfig?.graduationEdgeLamports ?? Edge.toUnitsLenient(state.apiConfig.graduationEdge ?? 50_000, 9) ?? Edge.EDGE.defaultGraduationEdgeLamports,
      virtualEdgeLamports: state.rawConfig?.virtualEdgeLamports ?? Edge.EDGE.defaultVirtualEdgeLamports,
      launchFeeLamports: state.rawConfig?.launchFeeLamports ?? Edge.toUnitsLenient(state.apiConfig.launchFeeEdge ?? 1000, 9) ?? Edge.EDGE.defaultLaunchFeeLamports,
    };
  }

  function showError(message) {
    const el = $('swapError');
    el.hidden = !message;
    el.textContent = message || '';
  }

  function renderHeaderAndStats() {
    const m = state.market;
    $('coinView').hidden = false;
    $('coinLoading').hidden = true;
    $('coinError').hidden = true;
    document.title = `${m.name || 'Token'} ($${m.symbol || '—'}) · PQSOL`;
    const imageUrl = safeImageUrl(m.imageUrl || '');
    $('coinArt').innerHTML = imageUrl ? `<img src="${escapeHtml(imageUrl)}" alt="" />` : Edge.monogramHtml(m.symbol || m.name, m.mint || state.mint, 'monogram');
    $('coinBadges').innerHTML = `${m.graduated ? '<span class="badge badge-soft-mint">Graduated AMM</span>' : '<span class="badge badge-violet">Bonding Curve</span>'}<span class="badge badge-neutral">Native $PQSOL pair</span>`;
    $('coinName').textContent = m.name || 'Unknown token';
    $('coinSymbol').textContent = `$${m.symbol || '—'}`;
    $('coinMint').innerHTML = copyPill(m.mint || state.mint, { short: true, mono: true, title: 'Copy token mint' });
    const poolPda = m.poolPda || state.poolPda;
    $('coinPoolLink').href = isValidAddress(poolPda) ? addressLink(poolPda) : '/explorer';
    $('swapBadge').textContent = m.graduated ? 'Graduated AMM' : 'Bonding Curve';
    $('swapBadge').className = `badge ${m.graduated ? 'badge-soft-mint' : 'badge-violet'}`;

    const pool = state.rawPool;
    let price = Number(m.priceEdge);
    let mcap = Number(m.marketCapEdge);
    if (pool) {
      const p = Edge.poolSpotPrice(pool);
      if (Number.isFinite(p) && p > 0) price = p;
      mcap = price * 1_000_000_000;
    }
    const realEdge = pool ? fmt.lamports(pool.realEdgeReserves) : m.realEdgeReserves !== undefined ? fmt.edge(m.realEdgeReserves) : '—';
    const virtualEdge = pool ? fmt.lamports(pool.virtualEdgeReserves) : m.virtualEdgeReserves !== undefined ? fmt.edge(m.virtualEdgeReserves) : '—';
    const realTokens = pool ? fmt.tokens(pool.realTokenReserves, 6, { maxFrac: 2 }) : m.realTokenReserves !== undefined ? fmt.tokens(m.realTokenReserves, 6, { maxFrac: 2 }) : '—';
    const virtualTokens = pool ? fmt.tokens(pool.virtualTokenReserves, 6, { maxFrac: 2 }) : m.virtualTokenReserves !== undefined ? fmt.tokens(m.virtualTokenReserves, 6, { maxFrac: 2 }) : '—';
    const volume = pool ? fmt.lamports(pool.volumeEdgeLamports) : m.volumeEdge !== undefined ? fmt.edge(m.volumeEdge) : '—';
    const trades = pool ? pool.tradeCount.toString() : m.tradeCount !== undefined ? String(m.tradeCount) : '—';

    $('coinStats').innerHTML = `
      <div class="pane coin-stat">
        <p class="n">${fmt.edge(price, { maxFrac: 9 })}</p>
        <p class="fact-label">Price</p>
        <p class="fact-sub">$PQSOL per ${escapeHtml(m.symbol || 'token')}</p>
      </div>
      <div class="pane is-black coin-stat">
        <p class="n">${fmt.edge(mcap, { maxFrac: 2 })}</p>
        <p class="fact-label">Market cap</p>
        <p class="fact-sub">$PQSOL</p>
      </div>
      <div class="pane coin-stat">
        <p class="n">${realEdge}</p>
        <p class="fact-label">Real $PQSOL reserve</p>
        <p class="fact-sub">$PQSOL in pool vault</p>
      </div>
      <div class="pane coin-stat">
        <p class="n">${volume}</p>
        <p class="fact-label">Volume</p>
        <p class="fact-sub">${trades} trades</p>
      </div>`;

    const grad = state.rawConfig?.graduationEdgeLamports ?? Edge.toUnitsLenient(m.graduationEdge || state.apiConfig.graduationEdge || 500000, 9) ?? Edge.EDGE.defaultGraduationEdgeLamports;
    let pct = Number(m.graduationProgressPct);
    if (pool) {
      pct = pool.graduated ? 100 : grad > 0n ? Math.min(100, Number((pool.realEdgeReserves * 10000n) / grad) / 100) : 0;
    }
    if (!Number.isFinite(pct)) pct = m.graduated ? 100 : 0;
    pct = Math.max(0, Math.min(100, pct));
    $('graduationTitle').textContent = m.graduated ? 'Graduated to AMM' : 'Bonding curve progress';
    $('graduationBadge').textContent = m.graduated ? 'Graduated AMM' : `${pct.toFixed(1)}%`;
    $('graduationBadge').className = `badge ${m.graduated ? 'badge-soft-mint' : 'badge-violet'}`;
    $('graduationBar').querySelector('span').style.width = `${m.graduated ? 100 : pct}%`;
    $('graduationLeft').textContent = m.graduated ? `Graduated at slot ${fmt.slot(pool?.graduatedSlot ?? m.graduatedSlot)}` : `${fmt.lamports(pool?.realEdgeReserves ?? 0, { maxFrac: 2 })} PQSOL raised`;
    $('graduationRight').textContent = m.graduated ? 'Trading on AMM reserves' : `Goal ${fmt.lamports(grad, { maxFrac: 2 })} PQSOL`;

    $('coinFacts').innerHTML = `
      <div>Mint <b>${escapeHtml(m.mint || state.mint)}</b></div>
      <div>Pool PDA <b>${escapeHtml(state.poolPda || m.poolPda || '—')}</b></div>
      <div>PQSOL vault PDA <b>${escapeHtml(state.edgeVaultPda || m.edgeVaultPda || '—')}</b></div>
      <div>Token vault PDA <b>${escapeHtml(state.tokenVaultPda || m.tokenVaultPda || '—')}</b></div>
      <div>Creator <b>${escapeHtml(m.creator || pool?.creator || '—')}</b></div>
      <div>Real token reserve <b>${realTokens}</b></div>
      <div>Virtual token reserve <b>${virtualTokens}</b></div>
      <div>Virtual $PQSOL reserve <b>${virtualEdge} PQSOL</b></div>
      <div>Total supply <b>1,000,000,000 (6 decimals)</b></div>
      <div>Created slot <b>${fmt.slot(pool?.createdSlot ?? m.createdSlot)}</b></div>
      <div>Trade fee <b>${(Number(getApiConfig().tradeFeeBps) / 100).toFixed(2)}%</b></div>
      <div>Burn share <b>${(Number(getApiConfig().burnShareBps) / 100).toFixed(0)}% of fees</b></div>`;
    renderBalances();
    renderSwapLabel();
  }

  function renderTrades() {
    const host = $('tradesWrap');
    const rows = state.trades || [];
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No trades recorded yet.</div>';
      return;
    }
    const edgeText = (t) => {
      if (t.edgeAmount !== undefined) return `${fmt.edge(t.edgeAmount, { maxFrac: 6 })} PQSOL`;
      if (t.edgeLamports !== undefined) return `${fmt.lamports(t.edgeLamports, { maxFrac: 6 })} PQSOL`;
      if (t.edgeIn !== undefined) return `${fmt.lamports(t.edgeIn, { maxFrac: 6 })} PQSOL`;
      if (t.edgeOut !== undefined) return `${fmt.lamports(t.edgeOut, { maxFrac: 6 })} PQSOL`;
      if (t.edge !== undefined) return `${fmt.edge(t.edge, { maxFrac: 6 })} PQSOL`;
      return '—';
    };
    const tokenText = (t) => {
      const v = t.tokenAmount ?? t.tokensOut ?? t.tokensIn ?? t.tokens;
      if (v === undefined || v === null) return '—';
      if (typeof v === 'string' && v.includes('.')) return fmt.edge(v, { maxFrac: 4 });
      const bi = Edge.toBigIntInteger(v);
      if (bi !== null && bi >= 1000000000000n) return `${fmt.tokens(bi, 6, { maxFrac: 2 })}`;
      return fmt.edge(v, { maxFrac: 4 });
    };
    host.innerHTML = `<table class="table">
      <thead><tr><th>Time</th><th>Side</th><th class="num">$PQSOL</th><th class="num">Tokens</th><th>Trader</th><th class="num">Tx</th></tr></thead>
      <tbody>${rows
        .slice(0, 25)
        .map((t) => {
          const sideRaw = String(t.side || t.type || t.kind || (t.edgeIn !== undefined ? 'buy' : t.edgeOut !== undefined ? 'sell' : '')).toLowerCase();
          const buy = sideRaw.includes('buy');
          const sig = t.signature || t.txSig || t.sig || t.tx || '';
          const trader = t.trader || t.wallet || t.buyer || t.seller || t.user || '';
          const time = t.blockTime || t.timestamp || t.time || t.createdAt || t.slot;
          return `<tr>
            <td>${escapeHtml(time ? fmt.timeAgo(time) : '—')}</td>
            <td><span class="badge ${buy ? 'badge-soft-mint' : 'badge-danger'}">${buy ? 'Buy' : sideRaw.includes('sell') ? 'Sell' : '—'}</span></td>
            <td class="num">${escapeHtml(edgeText(t))}</td>
            <td class="num">${escapeHtml(tokenText(t))}</td>
            <td>${trader && isValidAddress(trader) ? `<a href="${addressLink(trader)}" class="mono tiny">${escapeHtml(fmt.shortAddr(trader))}</a>` : '—'}</td>
            <td class="num">${sig ? `<a href="${txLink(sig)}" class="mono tiny">${escapeHtml(fmt.shortSig(sig, 5, 5))}</a>` : '—'}</td>
          </tr>`;
        })
        .join('')}</tbody></table>`;
  }

  function renderBalances() {
    const active = W.getActive();
    const symbol = state.market?.symbol || 'TOKEN';
    if (!active) {
      $('swapBalance').textContent = 'Balance: —';
      return;
    }
    if (state.side === 'buy') {
      $('swapBalance').textContent = state.balanceLamports !== null ? `Balance: ${fmt.lamports(state.balanceLamports, { maxFrac: 6 })} PQSOL` : 'Balance: —';
    } else {
      $('swapBalance').textContent = state.tokenRaw !== null ? `Balance: ${fmt.tokens(state.tokenRaw, 6, { maxFrac: 4 })} ${symbol}` : `Balance: — ${symbol}`;
    }
  }
  function renderSwapLabel() {
    const side = state.side;
    const symbol = state.market?.symbol || 'TOKEN';
    $('tabBuy').setAttribute('aria-pressed', String(side === 'buy'));
    $('tabSell').setAttribute('aria-pressed', String(side === 'sell'));
    $('swapSuffix').textContent = side === 'buy' ? 'PQSOL' : symbol;
    $('swapSubmit').textContent = `${side === 'buy' ? 'Buy' : 'Sell'} ${symbol}`;
    $('swapAmount').placeholder = side === 'buy' ? '0.0 PQSOL' : `0.0 ${symbol}`;
    const qbr = $('quickBuyRow');
    if (qbr) qbr.hidden = side !== 'buy';
    const active = W.getActive();
    const note = $('swapWalletNote');
    if (!active) {
      note.innerHTML = 'No PQSOL wallet connected. <a href="/wallet">Create or connect one</a>';
    } else if (active.type === 'self' && active.locked) {
      note.textContent = `Wallet ${fmt.shortAddr(active.address)} is locked — passphrase prompt opens when you trade.`;
    } else {
      note.textContent = `Trading with ${fmt.shortAddr(active.address)} (${active.type === 'self' ? 'self-custody' : active.name || 'external wallet'}). ATA creation is included automatically if needed.`;
    }
    const cNote = $('commentSchemeNote');
    if (cNote) {
      if (!active) cNote.textContent = 'Connect a Lattice Wallet to post signed comments.';
      else if (active.type === 'self') cNote.textContent = `Signing as ${fmt.shortAddr(active.address)} (${active.scheme === 'ml-dsa-44' ? 'ML-DSA-44' : 'Ed25519'}).`;
      else cNote.textContent = 'External wallets cannot sign raw PQSOL_COMMENT_V1 messages yet. Use Lattice Wallet.';
    }
    renderBalances();
  }

  async function refreshBalances() {
    const active = W.getActive();
    if (!active || !active.address) {
      state.balanceLamports = null;
      state.tokenRaw = null;
      renderBalances();
      return;
    }
    try {
      const data = await apiGet(`/api/explorer/address/${encodeURIComponent(active.address)}`);
      state.balanceLamports = data?.balanceLamports !== undefined ? Edge.toBigIntInteger(data.balanceLamports) : parseUnits(String(data?.balanceEdge ?? ''), 9);
      const tokens = Edge.extractTokens(data?.tokens || []);
      const match = tokens.find((t) => t.mint === state.mint);
      state.tokenRaw = match ? match.raw : 0n;
    } catch {
      try {
        state.balanceLamports = await W.getBalance(active.address);
      } catch {}
      state.tokenRaw = null;
    }
    renderBalances();
  }

  function getRawPool() {
    return state.rawPool || Edge.poolFromApiMarket(state.market) || {
      graduated: Boolean(state.market?.graduated),
      virtualEdgeReserves: 0n,
      virtualTokenReserves: 0n,
      realEdgeReserves: 0n,
      realTokenReserves: 0n,
    };
  }

  function computeQuote() {
    const text = $('swapAmount').value.trim();
    const symbol = state.market?.symbol || 'TOKEN';
    const reset = () => {
      state.quote = null;
      state.minOut = 0n;
      for (const id of ['qPay', 'qReceive', 'qFee', 'qBurn', 'qMin']) $(id).textContent = '—';
      $('swapSubmit').disabled = !W.getActive();
    };
    if (!text) {
      reset();
      showError('');
      return;
    }
    const pool = getRawPool();
    const config = getApiConfig();
    const slip = BigInt(Number($('slippageBps').value || 100));
    state.slippageBps = Number(slip);
    if (state.side === 'buy') {
      const lamports = parseUnits(text, 9);
      if (lamports === null) {
        reset();
        showError('Enter a valid $PQSOL amount (max 9 decimals).');
        return;
      }
      if (lamports <= 0n) {
        reset();
        showError('Amount must be greater than zero.');
        return;
      }
      let quote;
      try { quote = Edge.quoteBuy(lamports, pool, config); } catch (err) { reset(); showError(err?.message || 'Quote failed.'); return; }
      if (quote.tokensOut <= 0n) {
        reset();
        showError('Amount is too small to receive tokens.');
        return;
      }
      if (quote.exceedsTokenReserve) {
        reset();
        showError('Amount exceeds the pool token reserve.');
        return;
      }
      if (state.balanceLamports !== null && lamports > state.balanceLamports) {
        reset();
        showError('Insufficient $PQSOL balance.');
        return;
      }
      const minOut = (quote.tokensOut * (10000n - slip)) / 10000n;
      state.quote = quote;
      state.minOut = minOut;
      showError('');
      $('qPay').textContent = `${fmt.lamports(lamports, { maxFrac: 9 })} PQSOL`;
      $('qReceive').textContent = `${fmt.tokens(quote.tokensOut, 6, { maxFrac: 4 })} ${symbol}`;
      $('qFee').textContent = `${fmt.lamports(quote.fee, { maxFrac: 9 })} PQSOL`;
      $('qBurn').textContent = `${fmt.lamports(quote.burnFee, { maxFrac: 9 })} PQSOL`;
      $('qMin').textContent = `${fmt.tokens(minOut, 6, { maxFrac: 4 })} ${symbol}`;
      $('swapSubmit').disabled = !W.getActive() || state.busy;
    } else {
      const tokens = parseUnits(text, 6);
      if (tokens === null) {
        reset();
        showError('Enter a valid token amount (max 6 decimals).');
        return;
      }
      if (tokens <= 0n) {
        reset();
        showError('Amount must be greater than zero.');
        return;
      }
      let quote;
      try { quote = Edge.quoteSell(tokens, pool, config); } catch (err) { reset(); showError(err?.message || 'Quote failed.'); return; }
      if (quote.netEdgeOut <= 0n) {
        reset();
        showError('Amount is too small to receive $PQSOL.');
        return;
      }
      if (state.tokenRaw !== null && tokens > state.tokenRaw) {
        reset();
        showError(`Insufficient ${symbol} balance.`);
        return;
      }
      const minOut = (quote.netEdgeOut * (10000n - slip)) / 10000n;
      state.quote = quote;
      state.minOut = minOut;
      showError('');
      $('qPay').textContent = `${fmt.tokens(tokens, 6, { maxFrac: 4 })} ${symbol}`;
      $('qReceive').textContent = `${fmt.lamports(quote.netEdgeOut, { maxFrac: 9 })} PQSOL`;
      $('qFee').textContent = `${fmt.lamports(quote.fee, { maxFrac: 9 })} PQSOL`;
      $('qBurn').textContent = `${fmt.lamports(quote.burnFee, { maxFrac: 9 })} PQSOL`;
      $('qMin').textContent = `${fmt.lamports(minOut, { maxFrac: 9 })} PQSOL`;
      $('swapSubmit').disabled = !W.getActive() || state.busy;
    }
  }

  async function fetchMarket() {
    const [detailRes, listRes] = await Promise.allSettled([
      apiGet(`/api/markets/${encodeURIComponent(state.mint)}`),
      apiGet('/api/markets'),
    ]);
    if (detailRes.status !== 'fulfilled') throw detailRes.reason || new Error('Token market not found.');
    const detail = detailRes.value || {};
    const market = detail.market || detail;
    if (!market || typeof market !== 'object' || (!market.mint && !market.symbol && !market.name)) {
      throw new Error('Token market not found.');
    }
    state.market = { ...market, mint: market.mint || state.mint };
    state.trades = Array.isArray(detail.trades) ? detail.trades : Array.isArray(detail.recentTrades) ? detail.recentTrades : Array.isArray(market.trades) ? market.trades : state.trades;
    const list = listRes.status === 'fulfilled' ? listRes.value : null;
    state.apiConfig = detail.config || list?.config || state.apiConfig || {};
    state.ammProgramId = state.apiConfig.ammProgramId || market.ammProgramId || '';
    state.burnSinkPda = state.apiConfig.burnSinkPda || state.burnSinkPda || '';
    state.treasuryPda = state.apiConfig.treasuryPda || state.treasuryPda || '';
    state.poolPda = market.poolPda || state.poolPda;
    state.edgeVaultPda = market.edgeVaultPda || state.edgeVaultPda;
    state.tokenVaultPda = market.tokenVaultPda || state.tokenVaultPda;

    if (isValidAddress(state.ammProgramId)) {
      try {
        const onChainConfig = await Edge.fetchOnChainMarketConfig(state.ammProgramId);
        if (onChainConfig) state.rawConfig = onChainConfig;
        if (!state.poolPda) {
          const pdas = await Edge.deriveAmmPdas(state.ammProgramId, state.mint);
          state.poolPda = pdas.poolPda;
          state.edgeVaultPda = state.edgeVaultPda || pdas.edgeVaultPda;
          state.tokenVaultPda = state.tokenVaultPda || pdas.tokenVaultPda;
        }
      } catch {}
    }
    if (!state.rawConfig) state.rawConfig = getApiConfig();
    if (isValidAddress(state.poolPda)) {
      try {
        state.rawPool = await Edge.fetchOnChainPool(state.poolPda);
      } catch {}
    }
    if (!state.rawPool) state.rawPool = Edge.poolFromApiMarket(state.market);
    renderHeaderAndStats();
    renderTrades();
    computeQuote();
    if (state.market.uri) loadDescription(state.market.uri);
  }

  let descLoaded = '';
  async function loadDescription(uri) {
    if (descLoaded === uri) return;
    descLoaded = uri;
    try {
      if (typeof uri !== 'string' || !(uri.startsWith('/') || uri.startsWith('https://'))) return;
      const meta = await apiGet(uri);
      const desc = typeof meta?.description === 'string' ? meta.description.trim() : '';
      if (desc) {
        $('coinDescription').textContent = desc;
        $('coinDescription').hidden = false;
      }
    } catch {}
  }

  /* ---------- OHLCV Candlestick Chart ---------- */
  function drawCandles() {
    const canvas = $('candleCanvas');
    const emptyEl = $('candleEmpty');
    const metaEl = $('candleMeta');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(240, Math.floor(rect.width || 640));
    const height = Math.max(180, Math.floor(rect.height || 280));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, width, height);

    const candles = state.candles || [];
    if (!candles.length) {
      if (emptyEl) emptyEl.hidden = false;
      if (metaEl) metaEl.textContent = `Interval: ${state.candleInterval}s · 0 candles`;
      return;
    }
    if (emptyEl) emptyEl.hidden = true;

    const padLeft = 12;
    const padRight = 76;
    const padTop = 16;
    const padBottom = 26;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;
    const volH = Math.floor(plotH * 0.22);
    const priceH = plotH - volH - 8;

    let minP = Infinity;
    let maxP = -Infinity;
    let maxV = 0;
    for (const c of candles) {
      if (c.low < minP) minP = c.low;
      if (c.high > maxP) maxP = c.high;
      if (c.volumeEdge > maxV) maxV = c.volumeEdge;
    }
    if (!Number.isFinite(minP) || !Number.isFinite(maxP)) return;
    if (maxP <= minP) {
      const pad = maxP * 0.05 || 0.000001;
      minP -= pad;
      maxP += pad;
    } else {
      const span = maxP - minP;
      minP -= span * 0.08;
      maxP += span * 0.08;
    }
    const yForPrice = (p) => padTop + (1 - (p - minP) / (maxP - minP)) * priceH;

    // Horizontal grid + price labels
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px "Chivo Mono", ui-monospace, monospace';
    ctx.textAlign = 'left';
    for (let i = 0; i <= 4; i++) {
      const y = Math.round(padTop + (priceH * i) / 4) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();
      const pv = maxP - ((maxP - minP) * i) / 4;
      ctx.fillText(pv < 0.001 ? pv.toExponential(2) : pv.toFixed(6), width - padRight + 6, y + 3);
    }

    const visible = candles.slice(-80);
    const step = plotW / Math.max(1, visible.length);
    const bodyW = Math.max(2, Math.min(18, step * 0.66));

    for (let i = 0; i < visible.length; i++) {
      const c = visible[i];
      const cx = padLeft + step * i + step / 2;
      const up = c.close >= c.open;
      const color = up ? '#22c55e' : '#ef4444';

      // Volume bar
      if (maxV > 0 && c.volumeEdge > 0) {
        const vh = Math.max(2, (c.volumeEdge / maxV) * volH);
        ctx.fillStyle = up ? 'rgba(34, 197, 94, 0.35)' : 'rgba(239, 68, 68, 0.35)';
        ctx.fillRect(cx - bodyW / 2, padTop + plotH - vh, bodyW, vh);
      }

      // Wick
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx, yForPrice(c.high));
      ctx.lineTo(cx, yForPrice(c.low));
      ctx.stroke();

      // Body
      const yOpen = yForPrice(c.open);
      const yClose = yForPrice(c.close);
      const top = Math.min(yOpen, yClose);
      const bh = Math.max(2, Math.abs(yClose - yOpen));
      ctx.fillStyle = color;
      ctx.fillRect(cx - bodyW / 2, top, bodyW, bh);
    }

    const last = candles[candles.length - 1];
    if (metaEl && last) {
      const fp = (v) => (v < 0.001 ? v.toExponential(2) : v.toFixed(6));
      metaEl.textContent = `O ${fp(last.open)} · H ${fp(last.high)} · L ${fp(last.low)} · C ${fp(last.close)} · Vol ${fmt.edge(last.volumeEdge, { maxFrac: 2 })} PQSOL · ${candles.length} candles`;
    }
  }

  async function fetchCandles() {
    if (!state.mint) return;
    try {
      const data = await apiGet(`/api/pump/candles/${encodeURIComponent(state.mint)}?interval=${state.candleInterval}&limit=200`);
      state.candles = Array.isArray(data?.candles) ? data.candles : [];
    } catch {
      state.candles = [];
    }
    drawCandles();
  }

  /* ---------- Top Holders & Dev Distribution ---------- */
  function renderHolders() {
    const d = state.holdersData;
    const host = $('holdersWrap');
    if (!host) return;
    if (!d) {
      host.innerHTML = '<div class="empty">Holders unavailable right now.</div>';
      return;
    }
    $('hCurvePct').textContent = `${Number(d.bondingCurvePct ?? 0).toFixed(1)}%`;
    $('hDevPct').textContent = `${Number(d.devHoldingPct ?? 0).toFixed(1)}%`;
    $('hTop10Pct').textContent = `${Number(d.top10Pct ?? 0).toFixed(1)}%`;
    const rows = Array.isArray(d.holders) ? d.holders : [];
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No token holders indexed yet.</div>';
      return;
    }
    host.innerHTML = rows.slice(0, 20).map((h, i) => {
      const label = h.handle ? fmtPq(h.handle) : fmt.shortAddr(h.owner || h.address);
      const targetAddr = h.owner || h.address;
      const badge = h.isBondingCurve
        ? '<span class="badge badge-violet">CURVE</span>'
        : h.isDev
          ? '<span class="badge badge-danger">DEV</span>'
          : '';
      return `<div class="holder-row">
        <span class="holder-left">
          <span class="muted">#${i + 1}</span>
          <a href="${addressLink(targetAddr)}" class="mono tiny">${escapeHtml(label)}</a>
          ${badge}
        </span>
        <b>${Number(h.pct ?? 0).toFixed(2)}%</b>
      </div>`;
    }).join('');
  }

  async function fetchHolders() {
    if (!state.mint) return;
    try {
      state.holdersData = await apiGet(`/api/pump/holders/${encodeURIComponent(state.mint)}`);
    } catch {
      state.holdersData = null;
    }
    renderHolders();
  }

  /* ---------- ML-DSA-44 Signed Comments ---------- */
  function setReplyTarget(parentId) {
    state.replyParentId = parentId || 0;
    const bar = $('commentReplyBar');
    if (state.replyParentId > 0) {
      bar.hidden = false;
      $('commentReplyLabel').textContent = `Replying to comment #${state.replyParentId}`;
      $('commentBody')?.focus();
    } else {
      bar.hidden = true;
    }
  }

  function renderComments() {
    const list = $('commentsList');
    const countEl = $('commentsCount');
    if (!list) return;
    const rows = state.comments || [];
    if (countEl) countEl.textContent = `${rows.length} comment${rows.length === 1 ? '' : 's'}`;
    if (!rows.length) {
      list.innerHTML = '<div class="empty">No comments yet. Be the first to post a signed thesis.</div>';
      return;
    }
    // Group replies directly below parents while preserving chronological readability.
    const byId = new Map(rows.map((c) => [c.id, c]));
    const roots = rows.filter((c) => !c.parentId || !byId.has(c.parentId));
    const repliesByParent = new Map();
    for (const c of rows) {
      if (c.parentId && byId.has(c.parentId)) {
        if (!repliesByParent.has(c.parentId)) repliesByParent.set(c.parentId, []);
        repliesByParent.get(c.parentId).push(c);
      }
    }
    const renderOne = (c, isReply = false) => {
      const author = c.handle ? fmtPq(c.handle) : fmt.shortAddr(c.author);
      const schemeLabel = String(c.signingScheme || '').toLowerCase() === 'ml-dsa-44' ? 'ML-DSA-44' : 'Ed25519';
      return `<article class="comment-item${isReply ? ' is-reply' : ''}" data-cid="${c.id}">
        <div class="comment-head">
          <b>${escapeHtml(author)}</b>
          <span class="badge ${schemeLabel === 'ML-DSA-44' ? 'badge-soft-mint' : 'badge-neutral'}">${schemeLabel}</span>
          <span>#${c.id}</span>
          <span>${escapeHtml(fmt.timeAgo(c.createdAt || c.timestampSec))}</span>
        </div>
        <div class="comment-body">${escapeHtml(c.body)}</div>
        <div class="comment-actions">
          <button type="button" class="comment-action-btn" data-like-id="${c.id}">▲ ${Number(c.likesCount || 0)}</button>
          ${!isReply ? `<button type="button" class="comment-action-btn" data-reply-id="${c.id}">Reply</button>` : ''}
        </div>
      </article>`;
    };
    const html = [];
    for (const root of roots) {
      html.push(renderOne(root, false));
      const kids = (repliesByParent.get(root.id) || []).slice().sort((a, b) => a.id - b.id);
      for (const kid of kids) html.push(renderOne(kid, true));
    }
    list.innerHTML = html.join('');
    list.querySelectorAll('[data-reply-id]').forEach((btn) => {
      btn.addEventListener('click', () => setReplyTarget(Number(btn.dataset.replyId)));
    });
    list.querySelectorAll('[data-like-id]').forEach((btn) => {
      btn.addEventListener('click', () => toggleCommentLike(Number(btn.dataset.likeId), btn));
    });
  }

  async function fetchComments() {
    if (!state.mint) return;
    try {
      const data = await apiGet(`/api/pump/comments/${encodeURIComponent(state.mint)}?limit=100`);
      state.comments = Array.isArray(data?.comments) ? data.comments : [];
    } catch {
      state.comments = [];
    }
    renderComments();
  }

  async function postComment(event) {
    event.preventDefault();
    if (state.commentBusy) return;
    const errEl = $('commentError');
    errEl.hidden = true;
    const active = W.getActive();
    if (!active || !active.address) {
      errEl.textContent = 'Connect a Lattice Wallet first.';
      errEl.hidden = false;
      return;
    }
    const body = ($('commentBody')?.value || '').trim();
    if (!body) {
      errEl.textContent = 'Enter a comment before signing.';
      errEl.hidden = false;
      return;
    }
    const parentId = state.replyParentId || 0;
    const timestampSec = Math.floor(Date.now() / 1000);
    const msg = `PQSOL_COMMENT_V1:${state.mint}:${parentId}:${timestampSec}:${body}`;
    const btn = $('commentSubmit');
    state.commentBusy = true;
    btn.disabled = true;
    btn.textContent = 'Signing…';
    try {
      const sig = await W.signMessage(msg);
      btn.textContent = 'Posting…';
      await apiPost(`/api/pump/comments/${encodeURIComponent(state.mint)}`, {
        parentId,
        timestampSec,
        body,
        ...sig,
      });
      $('commentBody').value = '';
      setReplyTarget(0);
      Edge.toast('Signed comment posted', 'success');
      await fetchComments();
    } catch (err) {
      errEl.textContent = err?.code === 'CANCELLED' ? 'Unlock cancelled.' : (err?.message || 'Failed to post comment.');
      errEl.hidden = false;
    } finally {
      state.commentBusy = false;
      btn.disabled = false;
      btn.textContent = 'Sign & Post';
    }
  }

  async function toggleCommentLike(commentId, btn) {
    const errEl = $('commentError');
    errEl.hidden = true;
    const active = W.getActive();
    if (!active || !active.address) {
      errEl.textContent = 'Connect a wallet to like comments.';
      errEl.hidden = false;
      return;
    }
    btn.disabled = true;
    try {
      const ts = Math.floor(Date.now() / 1000);
      const signed = await W.signMessage(`PQSOL_LIKE_V1:${commentId}:${ts}`);
      const res = await apiPost(`/api/pump/comments/${commentId}/like`, {
        liker: signed.author,
        timestampSec: ts,
        signingScheme: signed.signingScheme,
        signatureBase64: signed.signatureBase64,
        publicKeyBase64: signed.publicKeyBase64,
        bump: signed.bump,
      });
      const target = state.comments.find((c) => c.id === commentId);
      if (target) target.likesCount = res.likesCount;
      renderComments();
    } catch (err) {
      errEl.textContent = err?.code === 'CANCELLED' ? 'Unlock cancelled.' : (err?.message || 'Failed to toggle like.');
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------- Creator Tools (Tags 14, 15, 17) ---------- */
  function renderShareRows() {
    const host = $('ctShareRows');
    if (!host) return;
    if (!state.feeShares.length) {
      const active = W.getActive();
      state.feeShares = [{ recipient: active?.address || '', shareBps: 10000 }];
    }
    host.innerHTML = state.feeShares.map((row, idx) => `<div class="ct-share-row">
      <input type="text" data-share-addr="${idx}" value="${escapeHtml(row.recipient)}" placeholder="Recipient pubkey" />
      <input type="number" data-share-bps="${idx}" min="0" max="10000" step="100" value="${Number(row.shareBps || 0)}" placeholder="bps" />
      <button type="button" class="comment-action-btn" data-share-del="${idx}" ${state.feeShares.length <= 1 ? 'disabled' : ''}>×</button>
    </div>`).join('');
    updateShareSum();
    host.querySelectorAll('[data-share-addr]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        state.feeShares[Number(e.target.dataset.shareAddr)].recipient = e.target.value.trim();
      });
    });
    host.querySelectorAll('[data-share-bps]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        state.feeShares[Number(e.target.dataset.shareBps)].shareBps = Number(e.target.value || 0);
        updateShareSum();
      });
    });
    host.querySelectorAll('[data-share-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const i = Number(e.target.dataset.shareDel);
        if (state.feeShares.length > 1) {
          state.feeShares.splice(i, 1);
          renderShareRows();
        }
      });
    });
    const addBtn = $('ctAddShareBtn');
    if (addBtn) addBtn.disabled = state.feeShares.length >= 5;
  }

  function updateShareSum() {
    const sum = state.feeShares.reduce((acc, r) => acc + (Number(r.shareBps) || 0), 0);
    const el = $('ctShareSum');
    if (!el) return;
    el.textContent = `Total: ${sum} / 10000 bps`;
    el.style.color = sum === 10000 ? 'var(--online)' : 'var(--error)';
  }

  async function runCreatorBuildAction(action, body, errId, resId, btn, idleText) {
    const errEl = $(errId);
    const resEl = $(resId);
    errEl.hidden = true;
    resEl.hidden = true;
    const active = W.getActive();
    if (!active || !active.address) {
      errEl.textContent = 'Connect a wallet first.';
      errEl.hidden = false;
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Building…';
    try {
      const ix = await apiPost(`/api/pump/build/${action}`, body);
      const tx = await Edge.buildTxFromApiInstructions(ix, active.address);
      btn.textContent = 'Signing…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      resEl.hidden = false;
      resEl.className = 'result-box success';
      resEl.innerHTML = `<b>Confirmed</b> ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`;
      Edge.toast(`${action} confirmed`, 'success');
    } catch (err) {
      errEl.textContent = err?.code === 'CANCELLED' ? 'Unlock cancelled.' : (err?.message || `${action} failed.`);
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = idleText;
    }
  }

  function renderFeeAuthorityState() {
    const badge = $('ctAuthBadge');
    const transferBtn = $('ctTransferAuthBtn');
    const revokeBtn = $('ctRevokeAuthBtn');
    const input = $('ctNewAuthority');
    const locked = Boolean(state.rawPool?.feeAuthorityLocked ?? state.market?.feeAuthorityLocked);
    if (badge) {
      badge.textContent = locked ? 'Locked' : 'Active';
      badge.className = `badge ${locked ? 'badge-danger' : 'badge-soft-mint'}`;
    }
    if (transferBtn) transferBtn.disabled = locked;
    if (revokeBtn) revokeBtn.disabled = locked;
    if (input) input.disabled = locked;
  }

  function renderHolderRewards() {
    const d = state.holderRewards;
    const badge = $('ctHrStatusBadge');
    const vaultEl = $('ctHrVault');
    const distEl = $('ctHrDistributable');
    const listEl = $('ctHrRecipients');
    const enableBtn = $('ctHrEnableBtn');
    const distBtn = $('ctHrDistributeBtn');
    if (!badge || !listEl) return;

    const active = Boolean(d?.holderRewardsActive ?? state.rawPool?.holderRewardsActive ?? state.market?.holderRewardsActive);
    badge.textContent = active ? 'Active' : 'Off';
    badge.className = `badge ${active ? 'badge-soft-mint' : 'badge-neutral'}`;
    if (enableBtn) {
      enableBtn.disabled = active;
      enableBtn.textContent = active ? 'Holder Rewards Enabled' : 'Enable Holder Rewards (Irreversible)';
    }
    if (!d) {
      if (vaultEl) vaultEl.textContent = '—';
      if (distEl) distEl.textContent = '0 PQSOL';
      listEl.innerHTML = '<div class="hint" style="margin:0">Holder rewards data unavailable.</div>';
      if (distBtn) distBtn.disabled = true;
      return;
    }
    if (vaultEl) {
      vaultEl.innerHTML = d.holderRewardsVaultPda
        ? copyPill(d.holderRewardsVaultPda, { short: true, mono: true, title: 'Copy holder rewards vault PDA' })
        : '—';
    }
    if (distEl) distEl.textContent = `${fmt.edge(d.distributablePqsol ?? 0, { maxFrac: 6 })} PQSOL`;
    const recipients = Array.isArray(d.recipients) ? d.recipients : [];
    if (!recipients.length) {
      listEl.innerHTML = '<div class="hint" style="margin:0">No eligible non-curve holders yet.</div>';
    } else {
      listEl.innerHTML = recipients.map((r, i) => {
        const label = r.handle ? fmtPq(r.handle) : fmt.shortAddr(r.wallet);
        return `<div class="ct-hr-row"><span>#${i + 1} <a href="${addressLink(r.wallet)}" class="mono tiny">${escapeHtml(label)}</a></span><b>${(Number(r.shareBps || 0) / 100).toFixed(2)}%</b></div>`;
      }).join('');
    }
    const distributableRaw = Edge.toBigIntInteger(d.distributableLamports ?? 0) ?? 0n;
    if (distBtn) distBtn.disabled = !active || distributableRaw <= 0n || !recipients.length;
  }

  async function fetchHolderRewards() {
    if (!state.mint) return;
    try {
      state.holderRewards = await apiGet(`/api/pump/holder-rewards/${encodeURIComponent(state.mint)}`);
    } catch {
      state.holderRewards = null;
    }
    renderHolderRewards();
  }

  async function refresh() {
    try {
      await fetchMarket();
      renderFeeAuthorityState();
      await Promise.all([refreshBalances(), fetchCandles(), fetchHolders(), fetchComments(), fetchHolderRewards()]);
      computeQuote();
    } catch (err) {
      if (!state.market) {
        $('coinLoading').hidden = true;
        $('coinView').hidden = true;
        const el = $('coinError');
        el.hidden = false;
        el.innerHTML = `${escapeHtml(err?.message || 'Could not load token market.')} <a href="/markets">Back to markets ↗</a>`;
      }
    }
  }

  /* ---------- swap submit ---------- */
  $('swapForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    showError('');
    $('swapResult').hidden = true;
    const active = W.getActive();
    if (!active || !active.address) return showError('Connect or create a PQSOL wallet first.');
    const text = $('swapAmount').value.trim();
    if (!text) return showError('Enter an amount.');
    const pool = getRawPool();
    const config = getApiConfig();
    const slip = BigInt(state.slippageBps);
    if (!isValidAddress(state.ammProgramId)) return showError('AMM program ID unavailable.');
    const buy = state.side === 'buy';
    let amountRaw;
    if (buy) {
      amountRaw = parseUnits(text, 9);
      if (amountRaw === null || amountRaw <= 0n) return showError('Enter a valid $PQSOL amount.');
    } else {
      amountRaw = parseUnits(text, 6);
      if (amountRaw === null || amountRaw <= 0n) return showError('Enter a valid token amount.');
    }
    const btn = $('swapSubmit');
    state.busy = true;
    btn.disabled = true;
    try {
      // Refresh pool right before signing so minOut tracks current reserves.
      if (isValidAddress(state.poolPda)) {
        try {
          const fresh = await Edge.fetchOnChainPool(state.poolPda);
          if (fresh) state.rawPool = fresh;
        } catch {}
      }
      const latestPool = getRawPool();
      const quote = buy ? Edge.quoteBuy(amountRaw, latestPool, config) : Edge.quoteSell(amountRaw, latestPool, config);
      if (buy && (quote.tokensOut <= 0n || quote.exceedsTokenReserve)) throw new Error('Quote invalid: amount exceeds pool limits.');
      if (!buy && quote.netEdgeOut <= 0n) throw new Error('Quote invalid: amount is too small.');
      const minOut = buy ? (quote.tokensOut * (10000n - slip)) / 10000n : (quote.netEdgeOut * (10000n - slip)) / 10000n;
      const { tx } = await Edge.buildSwapTx({
        side: buy ? 'buy' : 'sell',
        mint: state.mint,
        amount: amountRaw,
        minOut,
        owner: active.address,
        ammProgramId: state.ammProgramId,
        poolPda: state.poolPda || undefined,
        edgeVaultPda: state.edgeVaultPda || undefined,
        creator: latestPool?.creator || state.market?.creator || undefined,
        creatorFeeBps: latestPool?.creatorFeeBps ?? state.market?.creatorFeeBps ?? 0,
        feeSharingActive: Boolean(latestPool?.feeSharingActive ?? state.market?.feeSharingActive),
        holderRewardsActive: Boolean(latestPool?.holderRewardsActive ?? state.market?.holderRewardsActive),
        tokenVaultPda: state.tokenVaultPda || undefined,
        burnSinkPda: state.burnSinkPda || undefined,
        treasuryPda: state.treasuryPda || undefined,
        createAta: true,
      });
      btn.textContent = 'Waiting for wallet signature…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      $('swapResult').hidden = false;
      $('swapResult').className = 'result-box success';
      $('swapResult').innerHTML = `<b>${buy ? 'Buy' : 'Sell'} confirmed</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`;
      Edge.toast(`${buy ? 'Buy' : 'Sell'} confirmed on PQSOL`, 'success');
      $('swapAmount').value = '';
      state.quote = null;
      Edge.refreshHeaderBalance();
      await new Promise((resolve) => setTimeout(resolve, 600));
      await refresh();
    } catch (err) {
      if (err?.code === 'CANCELLED') showError('Unlock cancelled.');
      else if (err?.code === 'REJECTED') showError('Request cancelled in wallet.');
      else showError(err?.message || 'Swap failed.');
      if (err?.logs?.length) {
        const box = $('swapResult');
        box.hidden = false;
        box.className = 'result-box error';
        box.innerHTML = `<details><summary>Transaction logs</summary><pre class="log-view" style="margin-top:8px">${escapeHtml(err.logs.join('\n'))}</pre></details>`;
      }
    } finally {
      state.busy = false;
      renderSwapLabel();
      btn.textContent = `${state.side === 'buy' ? 'Buy' : 'Sell'} ${state.market?.symbol || 'TOKEN'}`;
      computeQuote();
    }
  });

  $('tabBuy').addEventListener('click', () => {
    state.side = 'buy';
    $('swapResult').hidden = true;
    renderSwapLabel();
    computeQuote();
  });
  $('tabSell').addEventListener('click', () => {
    state.side = 'sell';
    $('swapResult').hidden = true;
    renderSwapLabel();
    computeQuote();
  });
  $('swapAmount').addEventListener('input', computeQuote);
  $('slippageBps').addEventListener('change', computeQuote);
  $('swapMax').addEventListener('click', () => {
    if (state.side === 'buy') {
      if (state.balanceLamports === null) return;
      const TX_FEE_LAMPORTS = 100_000_000n;
      const WALLET_RENT_FLOOR = 890_880n;
      const ATA_RENT_LAMPORTS = 2_039_280n;
      const needsAtaRent = state.tokenRaw === null || state.tokenRaw === 0n;
      const reserve = TX_FEE_LAMPORTS + WALLET_RENT_FLOOR + (needsAtaRent ? ATA_RENT_LAMPORTS : 0n);
      const max = state.balanceLamports > reserve ? state.balanceLamports - reserve : 0n;
      $('swapAmount').value = unitsToDecimalString(max, 9);
    } else {
      if (state.tokenRaw === null) return;
      $('swapAmount').value = unitsToDecimalString(state.tokenRaw, 6);
    }
    computeQuote();
  });
  $('refreshCoin').addEventListener('click', refresh);
  $('refreshHolders')?.addEventListener('click', fetchHolders);
  $('commentForm')?.addEventListener('submit', postComment);
  $('commentReplyCancel')?.addEventListener('click', () => setReplyTarget(0));
  document.querySelectorAll('[data-qbuy]').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (state.side !== 'buy') return;
      $('swapAmount').value = chip.dataset.qbuy;
      computeQuote();
    });
  });
  document.querySelectorAll('[data-interval]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.candleInterval = Number(btn.dataset.interval || 60);
      document.querySelectorAll('[data-interval]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      fetchCandles();
    });
  });
  $('ctAddShareBtn')?.addEventListener('click', () => {
    if (state.feeShares.length >= 5) return;
    state.feeShares.push({ recipient: '', shareBps: 0 });
    renderShareRows();
  });
  $('ctSetSharingBtn')?.addEventListener('click', async () => {
    const active = W.getActive();
    const pool = state.poolPda || state.market?.poolPda || '';
    if (!pool) {
      $('ctShareError').textContent = 'Pool PDA unavailable.';
      $('ctShareError').hidden = false;
      return;
    }
    const shares = state.feeShares.map((r) => ({ recipient: r.recipient.trim(), shareBps: Number(r.shareBps) || 0 }));
    await runCreatorBuildAction(
      'set-fee-sharing',
      { creator: active?.address || '', pool, shares },
      'ctShareError',
      'ctShareResult',
      $('ctSetSharingBtn'),
      'Set Fee Sharing'
    );
  });
  $('ctDistributeBtn')?.addEventListener('click', async () => {
    const pool = state.poolPda || state.market?.poolPda || '';
    const recipients = state.feeShares.map((r) => r.recipient.trim()).filter(Boolean);
    if (!pool || !recipients.length) {
      $('ctShareError').textContent = 'Enter at least one recipient pubkey and ensure pool PDA is loaded.';
      $('ctShareError').hidden = false;
      return;
    }
    await runCreatorBuildAction(
      'distribute-fee-sharing',
      { pool, recipients },
      'ctShareError',
      'ctShareResult',
      $('ctDistributeBtn'),
      'Distribute Fees'
    );
  });
  document.querySelectorAll('[data-ct-b0]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [b, s] = String(btn.dataset.ctB0 || '0:0').split(':');
      $('ctBlock0Bps').value = b;
      $('ctBlock0Slots').value = s;
    });
  });
  $('ctSetBlock0Btn')?.addEventListener('click', async () => {
    const active = W.getActive();
    const pool = state.poolPda || state.market?.poolPda || '';
    if (!pool) {
      $('ctBlock0Error').textContent = 'Pool PDA unavailable.';
      $('ctBlock0Error').hidden = false;
      return;
    }
    const extraBurnBps = Number($('ctBlock0Bps').value || 0);
    const windowSlots = Number($('ctBlock0Slots').value || 0);
    await runCreatorBuildAction(
      'configure-block0-tax',
      { creator: active?.address || '', pool, extraBurnBps, windowSlots },
      'ctBlock0Error',
      'ctBlock0Result',
      $('ctSetBlock0Btn'),
      'Configure Block-0 Tax'
    );
  });
  $('ctHrRefreshBtn')?.addEventListener('click', fetchHolderRewards);
  $('ctHrEnableBtn')?.addEventListener('click', async () => {
    const active = W.getActive();
    const pool = state.poolPda || state.market?.poolPda || '';
    if (!pool) {
      $('ctHrError').textContent = 'Pool PDA unavailable.';
      $('ctHrError').hidden = false;
      return;
    }
    await runCreatorBuildAction(
      'enable-holder-rewards',
      { authority: active?.address || '', pool },
      'ctHrError',
      'ctHrResult',
      $('ctHrEnableBtn'),
      'Enable Holder Rewards (Irreversible)'
    );
    await refresh();
  });
  $('ctHrDistributeBtn')?.addEventListener('click', async () => {
    const active = W.getActive();
    const pool = state.poolPda || state.market?.poolPda || '';
    const recipients = Array.isArray(state.holderRewards?.recipients) ? state.holderRewards.recipients : [];
    if (!pool || !recipients.length) {
      $('ctHrError').textContent = 'No eligible holders loaded for distribution.';
      $('ctHrError').hidden = false;
      return;
    }
    const holders = recipients.map((r) => ({ wallet: r.wallet, shareBps: Number(r.shareBps) || 0 }));
    await runCreatorBuildAction(
      'distribute-holder-rewards',
      { cranker: active?.address || '', pool, holders },
      'ctHrError',
      'ctHrResult',
      $('ctHrDistributeBtn'),
      'Distribute Holder Rewards'
    );
    await fetchHolderRewards();
  });
  $('ctTransferAuthBtn')?.addEventListener('click', async () => {
    const active = W.getActive();
    const pool = state.poolPda || state.market?.poolPda || '';
    const newAuthority = ($('ctNewAuthority')?.value || '').trim();
    if (!pool) {
      $('ctAuthError').textContent = 'Pool PDA unavailable.';
      $('ctAuthError').hidden = false;
      return;
    }
    if (!isValidAddress(newAuthority)) {
      $('ctAuthError').textContent = 'Enter a valid base58 new fee authority address.';
      $('ctAuthError').hidden = false;
      return;
    }
    await runCreatorBuildAction(
      'transfer-fee-authority',
      { authority: active?.address || '', pool, newAuthority },
      'ctAuthError',
      'ctAuthResult',
      $('ctTransferAuthBtn'),
      'Transfer Authority'
    );
    await refresh();
  });
  $('ctRevokeAuthBtn')?.addEventListener('click', async () => {
    const active = W.getActive();
    const pool = state.poolPda || state.market?.poolPda || '';
    if (!pool) {
      $('ctAuthError').textContent = 'Pool PDA unavailable.';
      $('ctAuthError').hidden = false;
      return;
    }
    await runCreatorBuildAction(
      'revoke-fee-authority',
      { authority: active?.address || '', pool },
      'ctAuthError',
      'ctAuthResult',
      $('ctRevokeAuthBtn'),
      'Revoke / Lock Authority'
    );
    await refresh();
  });
  window.addEventListener('resize', () => {
    if (state.candles.length) drawCandles();
  });
  window.addEventListener('edgewallet:change', () => {
    renderSwapLabel();
    refreshBalances();
    computeQuote();
    if (!state.feeShares[0]?.recipient) {
      const active = W.getActive();
      if (active?.address) {
        state.feeShares[0].recipient = active.address;
        renderShareRows();
      }
    }
  });

  (async () => {
    state.mint = parseMint();
    if (!isValidAddress(state.mint)) {
      $('coinLoading').hidden = true;
      const el = $('coinError');
      el.hidden = false;
      el.innerHTML = 'Invalid or missing token mint. <a href="/markets">Browse markets ↗</a>';
      return;
    }
    try { await W.ready(); } catch {}
    const active = W.getActive();
    if (active?.address) state.feeShares = [{ recipient: active.address, shareBps: 10000 }];
    renderShareRows();
    await refresh();
    await refreshBalances();
    computeQuote();
    setInterval(() => {
      if (!document.hidden && !state.busy) refresh();
    }, 12000);
  })();
})();
