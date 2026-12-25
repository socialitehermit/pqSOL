/* Launchpad: metadata upload (square WebP <= 75 KiB), fee/burn preview, edge-amm::CreateMarket signing, redirect to /coin/:mint. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { apiGet, apiPost, fmt, parseUnits, escapeHtml, copyPill, txLink, coinLink, isValidAddress, unitsToDecimalString } = Edge;
  const $ = (id) => document.getElementById(id);

  const state = {
    config: { tradeFeeBps: 100n, burnShareBps: 8000n, launchFeeLamports: Edge.EDGE.defaultLaunchFeeLamports, graduationEdgeLamports: Edge.EDGE.defaultGraduationEdgeLamports, virtualEdgeLamports: Edge.EDGE.defaultVirtualEdgeLamports },
    ammProgramId: '',
    burnSinkPda: '',
    treasuryPda: '',
    artBlob: null,
    artDataUri: '',
    artRevision: 0,
    metadataCache: null,
    busy: false,
    balanceLamports: null,
  };

  function showError(id, message) {
    const el = $(id);
    el.hidden = !message;
    el.textContent = message || '';
  }

  function renderConfig() {
    const c = state.config;
    const feePct = Number(c.tradeFeeBps) / 100;
    const burnPct = Number(c.burnShareBps) / 100;
    $('burnShareBadge').textContent = `${burnPct.toFixed(0)}% burned`;
    $('ruleVirtualEdge').textContent = `${fmt.lamports(c.virtualEdgeLamports)} PQSOL`;
    $('ruleGraduation').textContent = `${fmt.lamports(c.graduationEdgeLamports)} PQSOL`;
    $('ruleTradeFee').textContent = `${feePct.toFixed(2)}%`;
    $('ruleBurnShare').textContent = `${burnPct.toFixed(0)}% of fees`;
    renderFees();
  }

  function computeFees() {
    const c = state.config;
    const initialText = $('initialBuy').value.trim();
    let initialBuy = 0n;
    let initialError = '';
    if (initialText) {
      const parsed = parseUnits(initialText, 9);
      if (parsed === null) initialError = 'Enter a valid $PQSOL amount with up to 9 decimals.';
      else initialBuy = parsed;
    }
    const launchFee = c.launchFeeLamports;
    const launchBurn = (launchFee * c.burnShareBps) / 10000n;
    const launchTreasury = launchFee - launchBurn;
    let fee = 0n;
    let burnFee = 0n;
    let treasuryFee = 0n;
    let tokensOut = 0n;
    let minTokensOut = 0n;
    let quoteError = '';
    if (initialBuy > 0n) {
      const pool = {
        graduated: false,
        virtualEdgeReserves: c.virtualEdgeLamports,
        virtualTokenReserves: Edge.EDGE.virtualTokenReserves,
        realEdgeReserves: 0n,
        realTokenReserves: Edge.EDGE.totalTokenSupplyRaw,
      };
      const quote = Edge.quoteBuy(initialBuy, pool, c);
      fee = quote.fee;
      burnFee = quote.burnFee;
      treasuryFee = quote.treasuryFee;
      tokensOut = quote.tokensOut;
      // The first buy executes in the same transaction that creates the pool, so nothing can trade ahead of it.
      minTokensOut = tokensOut;
      if (tokensOut <= 0n) quoteError = 'Initial buy is too small to receive tokens.';
      if (quote.exceedsTokenReserve) quoteError = 'Initial buy exceeds pool token reserve.';
    }
    if (state.balanceLamports !== null && state.balanceLamports !== undefined && initialBuy + launchFee > state.balanceLamports) {
      initialError = `Insufficient $PQSOL balance (need at least ${fmt.lamports(initialBuy + launchFee)} PQSOL plus rent/fees).`;
    }
    return { initialBuy, initialError, launchFee, launchBurn, launchTreasury, fee, burnFee, treasuryFee, tokensOut, minTokensOut, quoteError };
  }

  function renderFees() {
    const f = computeFees();
    $('feeLaunch').textContent = `${fmt.lamports(f.launchFee)} PQSOL`;
    $('feeLaunchBurn').textContent = `${fmt.lamports(f.launchBurn)} PQSOL`;
    $('feeLaunchTreasury').textContent = `${fmt.lamports(f.launchTreasury)} PQSOL`;
    $('feeInitialBuy').textContent = f.initialBuy > 0n ? `${fmt.lamports(f.initialBuy)} PQSOL` : 'None';
    $('feeTrade').textContent = f.initialBuy > 0n ? `${fmt.lamports(f.fee)} PQSOL` : '—';
    $('feeTradeBurn').textContent = f.initialBuy > 0n ? `${fmt.lamports(f.burnFee)} PQSOL` : '—';
    const tokenSymbol = $('tokenSymbol').value.trim().toUpperCase().replace(/^\$/, '');
    const tokenLabel = tokenSymbol ? `$${tokenSymbol}` : ($('tokenName').value.trim() || 'tokens');
    $('feeTokensLabel').textContent = `${tokenLabel} received`;
    $('feeTokensOut').textContent = f.initialBuy > 0n ? `${fmt.tokens(f.tokensOut, 6, { maxFrac: 2 })} ${tokenSymbol || 'tokens'}` : '—';
    const hint = $('initialBuyHint');
    if (f.initialError) {
      hint.textContent = f.initialError;
      hint.className = 'hint error-text';
    } else if (f.quoteError) {
      hint.textContent = f.quoteError;
      hint.className = 'hint error-text';
    } else if (f.initialBuy > 0n) {
      hint.textContent = `Initial buy of ${fmt.lamports(f.initialBuy)} PQSOL is the first trade on the bonding curve.`;
      hint.className = 'hint';
    } else {
      hint.textContent = 'No initial buy. You can still buy on the token page right after launch.';
      hint.className = 'hint';
    }
    return f;
  }

  function renderPreview() {
    const name = $('tokenName').value.trim() || 'Your token';
    const symbol = ($('tokenSymbol').value.trim() || 'SYMBOL').toUpperCase().replace(/^\$/, '');
    $('posterName').textContent = name;
    $('posterSymbol').textContent = `$${symbol}`;
    if (state.artDataUri) {
      $('posterArt').innerHTML = `<img src="${escapeHtml(state.artDataUri)}" alt="">`;
    } else {
      $('posterArt').innerHTML = Edge.monogramHtml(symbol.slice(0, 2), symbol || name, 'monogram');
    }
  }

  function renderWallet() {
    const active = W.getActive();
    const host = $('launchWallet');
    if (!active) {
      host.textContent = 'No wallet connected. Create or connect one on the Wallet page.';
      return;
    }
    host.innerHTML = `<span class="badge ${active.type === 'self' ? 'badge-violet' : 'badge-soft-mint'}" style="margin-right:6px">${active.type === 'self' ? 'Self-custody' : escapeHtml(active.name || 'External')}</span> ${escapeHtml(active.address)}${active.locked ? ' · locked (unlock on submit)' : ''}${state.balanceLamports !== null ? ` · ${fmt.lamports(state.balanceLamports, { maxFrac: 4 })} PQSOL` : ''}`;
  }

  async function refreshBalance() {
    const active = W.getActive();
    if (!active) {
      state.balanceLamports = null;
      renderWallet();
      return;
    }
    try {
      const data = await apiGet(`/api/explorer/address/${encodeURIComponent(active.address)}`);
      state.balanceLamports = data?.balanceLamports !== undefined ? Edge.toBigIntInteger(data.balanceLamports) : parseUnits(String(data?.balanceEdge ?? ''), 9);
    } catch {
      try {
        state.balanceLamports = await W.getBalance(active.address);
      } catch {
        state.balanceLamports = null;
      }
    }
    renderWallet();
    renderFees();
  }

  /* ---------- image processing: center-crop square WebP <= 75 KiB ---------- */
  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not decode that image.'));
      };
      img.src = url;
    });
  }
  async function processImage(file) {
    if (!file || !file.type.startsWith('image/')) throw new Error('Choose an image file (PNG, JPG, or WebP).');
    if (file.size > 12 * 1024 * 1024) throw new Error('Image is too large (max 12 MiB before compression).');
    const img = await loadImage(file);
    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const sx = ((img.naturalWidth || img.width) - side) / 2;
    const sy = ((img.naturalHeight || img.height) - side) / 2;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is unavailable in this browser.');
    for (const size of [512, 448, 384, 320, 256, 192, 128]) {
      canvas.width = size;
      canvas.height = size;
      ctx.clearRect(0, 0, size, size);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      for (const q of [0.9, 0.82, 0.74, 0.66, 0.58, 0.5, 0.4]) {
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', q));
        if (!blob) throw new Error('WebP encoding is not supported in this browser.');
        if (blob.size <= 75 * 1024) return { blob, width: size, quality: q };
      }
    }
    throw new Error('Could not compress artwork under 75 KiB. Use a simpler image.');
  }
  function blobToDataUri(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read compressed artwork.'));
      reader.readAsDataURL(blob);
    });
  }
  $('artInput').addEventListener('change', async (event) => {
    showError('artError', '');
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const label = $('artLabel');
    label.textContent = 'Converting to square WebP…';
    try {
      const { blob, width, quality } = await processImage(file);
      state.artBlob = blob;
      state.artRevision++;
      state.metadataCache = null;
      state.artDataUri = await blobToDataUri(blob);
      $('artPreviewImg').src = state.artDataUri;
      $('artPreview').hidden = false;
      $('artMeta').textContent = `${width}×${width} WebP · ${(blob.size / 1024).toFixed(1)} KiB · q${quality.toFixed(2)}`;
      label.textContent = 'Replace image';
      renderPreview();
    } catch (err) {
      state.artBlob = null;
      state.artDataUri = '';
      $('artPreview').hidden = true;
      label.textContent = 'Upload an image to crop it to a square and save as WebP';
      showError('artError', err?.message || 'Could not process image.');
    }
  });

  /* ---------- metadata cache + submit ---------- */
  function metadataKey(name, symbol, description) {
    return JSON.stringify([name, symbol, description, state.artRevision, state.artBlob?.size || 0]);
  }

  $('launchForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    showError('launchError', '');
    $('launchResult').hidden = true;
    const name = $('tokenName').value.trim();
    const symbolRaw = $('tokenSymbol').value.trim().replace(/^\$/, '').toUpperCase();
    const description = $('tokenDescription').value.trim();
    if (!name || name.length > 32 || new TextEncoder().encode(name).length > 32) return showError('launchError', 'Enter a name of 1–32 bytes.');
    if (!symbolRaw || symbolRaw.length > 10 || !/^[A-Za-z0-9]+$/.test(symbolRaw) || new TextEncoder().encode(symbolRaw).length > 10) return showError('launchError', 'Symbol must be 1–10 letters or numbers.');
    if (!state.artBlob || !state.artDataUri) return showError('launchError', 'Upload a square WebP image first.');
    if (!isValidAddress(state.ammProgramId)) return showError('launchError', 'AMM program ID unavailable. Refresh and try again.');
    const active = W.getActive();
    if (!active || !active.address) return showError('launchError', 'Connect or create a PQSOL wallet on the Wallet page first.');
    const fees = renderFees();
    if (fees.initialError) return showError('launchError', fees.initialError);
    if (fees.quoteError) return showError('launchError', fees.quoteError);
    const symbol = symbolRaw;
    const btn = $('launchSubmit');
    state.busy = true;
    btn.disabled = true;
    try {
      const key = metadataKey(name, symbol, description);
      let meta = state.metadataCache && state.metadataCache.key === key ? state.metadataCache.meta : null;
      if (!meta) {
        btn.textContent = 'Uploading metadata & artwork…';
        const res = await apiPost('/api/markets/metadata', {
          name,
          symbol,
          description,
          imageDataUri: state.artDataUri,
        });
        let uri = typeof res?.uri === 'string' ? res.uri.trim() : '';
        if (!uri && res?.id) uri = `/api/metadata/${encodeURIComponent(res.id)}.json`;
        if (!uri) throw new Error('Metadata service did not return a token URI.');
        if (new TextEncoder().encode(uri).length > 128) {
          const shortUri = res?.id ? `/api/metadata/${encodeURIComponent(res.id)}.json` : '';
          if (shortUri && new TextEncoder().encode(shortUri).length <= 128) uri = shortUri;
          else throw new Error('Metadata URI exceeds the on-chain 128-byte limit.');
        }
        meta = { ...res, uri };
        state.metadataCache = { key, meta };
      }
      btn.textContent = 'Preparing CreateMarket transaction…';
      const sdk = await Edge.loadSolanaWeb3();
      const mintKp = sdk.Keypair.generate();
      const mint = mintKp.publicKey.toBase58();
      const txInfo = await Edge.buildCreateMarketTx({
        name,
        symbol,
        uri: meta.uri,
        initialBuyLamports: fees.initialBuy,
        minTokensOut: fees.minTokensOut,
        creator: active.address,
        mint,
        ammProgramId: state.ammProgramId,
        burnSinkPda: state.burnSinkPda || undefined,
        treasuryPda: state.treasuryPda || undefined,
      });
      btn.textContent = 'Approve launch in PQSOL wallet…';
      const sent = await W.signAndSendEdgenet(txInfo.tx, {
        extraSigners: [mintKp],
        waitFor: 'confirmed',
        timeoutMs: 45000,
      });
      $('launchResult').hidden = false;
      $('launchResult').className = 'result-box success';
      $('launchResult').innerHTML = `<b>Market created on PQSOL</b><br>Mint ${copyPill(mint, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a><br><span class="hint">Opening token page…</span>`;
      Edge.toast('Token launched — opening market', 'success');
      Edge.refreshHeaderBalance();
      setTimeout(() => {
        window.location.assign(coinLink(mint));
      }, 700);
    } catch (err) {
      if (err?.code === 'CANCELLED') showError('launchError', 'Unlock cancelled.');
      else if (err?.code === 'REJECTED') showError('launchError', 'Request cancelled in wallet.');
      else showError('launchError', err?.message || 'Launch failed.');
      if (err?.logs?.length) {
        const box = $('launchResult');
        box.hidden = false;
        box.className = 'result-box error';
        box.innerHTML = `<details><summary>Transaction logs</summary><pre class="log-view" style="margin-top:8px">${escapeHtml(err.logs.join('\n'))}</pre></details>`;
      }
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = 'Launch token on PQSOL';
    }
  });

  $('tokenName').addEventListener('input', () => { renderPreview(); renderFees(); });
  $('tokenSymbol').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Za-z0-9]/g, '').slice(0, 10);
    state.metadataCache = null;
    renderPreview();
    renderFees();
  });
  $('tokenDescription').addEventListener('input', () => { state.metadataCache = null; });
  $('initialBuy').addEventListener('input', renderFees);

  window.addEventListener('edgewallet:change', async () => {
    await refreshBalance();
    renderWallet();
  });

  (async () => {
    try { await W.ready(); } catch {}
    renderPreview();
    renderWallet();
    try {
      const [marketsRes, networkRes] = await Promise.allSettled([apiGet('/api/markets'), apiGet('/api/network')]);
      const apiConfig = marketsRes.status === 'fulfilled' ? marketsRes.value?.config || {} : {};
      const network = networkRes.status === 'fulfilled' ? networkRes.value : {};
      state.ammProgramId = apiConfig.ammProgramId || network.ammProgramId || '';
      state.burnSinkPda = apiConfig.burnSinkPda || '';
      state.treasuryPda = apiConfig.treasuryPda || '';
      let onChain = null;
      if (isValidAddress(state.ammProgramId)) {
        try { onChain = await Edge.fetchOnChainMarketConfig(state.ammProgramId); } catch {}
      }
      state.config = Edge.resolveConfig(apiConfig, onChain);
      if (onChain) {
        const pdas = await Edge.deriveAmmPdas(state.ammProgramId);
        state.burnSinkPda = state.burnSinkPda || pdas.burnSinkPda;
        state.treasuryPda = state.treasuryPda || pdas.treasuryPda;
      }
      renderConfig();
    } catch (err) {
      renderConfig();
      showError('launchError', err?.message || 'Could not load launch config.');
    }
    await refreshBalance();
  })();
})();
