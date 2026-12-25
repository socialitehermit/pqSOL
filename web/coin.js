/* Single token detail + buy/sell swap terminal for bonding curve or graduated AMM. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { apiGet, fmt, escapeHtml, copyPill, parseUnits, unitsToDecimalString, isValidAddress, addressLink, txLink, safeImageUrl } = Edge;
  const $ = (id) => document.getElementById(id);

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
    const active = W.getActive();
    const note = $('swapWalletNote');
    if (!active) {
      note.innerHTML = 'No PQSOL wallet connected. <a href="/wallet">Create or connect one</a>';
    } else if (active.type === 'self' && active.locked) {
      note.textContent = `Wallet ${fmt.shortAddr(active.address)} is locked — passphrase prompt opens when you trade.`;
    } else {
      note.textContent = `Trading with ${fmt.shortAddr(active.address)} (${active.type === 'self' ? 'self-custody' : active.name || 'external wallet'}). ATA creation is included automatically if needed.`;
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

  async function refresh() {
    try {
      await fetchMarket();
      await refreshBalances();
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
      const max = state.balanceLamports > 10000n ? state.balanceLamports - 10000n : 0n;
      $('swapAmount').value = unitsToDecimalString(max, 9);
    } else {
      if (state.tokenRaw === null) return;
      $('swapAmount').value = unitsToDecimalString(state.tokenRaw, 6);
    }
    computeQuote();
  });
  $('refreshCoin').addEventListener('click', refresh);
  window.addEventListener('edgewallet:change', () => {
    renderSwapLabel();
    refreshBalances();
    computeQuote();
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
    await refresh();
    await refreshBalances();
    computeQuote();
    setInterval(() => {
      if (!document.hidden && !state.busy) refresh();
    }, 12000);
  })();
})();
