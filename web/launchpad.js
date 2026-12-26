/* Launchpad: metadata upload (square WebP <= 75 KiB), fee/burn preview, edge-amm::CreateMarket signing, redirect to /coin/:mint. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { apiGet, apiPost, fmt, parseUnits, escapeHtml, copyPill, txLink, coinLink, isValidAddress, unitsToDecimalString } = Edge;
  const $ = (id) => document.getElementById(id);
  const fmtPq = (h) => (h ? (String(h).endsWith('.pq') ? String(h) : `${h}.pq`) : '');
  const MAX_CREATOR_FEE_BPS = 100;
  const te = new TextEncoder();

  function u64LeBytes(value) {
    let v = BigInt(value);
    const out = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return out;
  }

  function u16LeBytes(value) {
    const n = Number(value) & 0xffff;
    return new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
  }

  function randomSaltU64() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const words = new Uint32Array(2);
      crypto.getRandomValues(words);
      return (BigInt(words[1]) << 32n) | BigInt(words[0]);
    }
    return BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  }

  async function buildCreateMarketPqTx({
    programId,
    creator,
    salt,
    name,
    symbol,
    uri,
    initialBuyLamports,
    minTokensOut,
    creatorFeeBps,
    burnSinkPda,
    treasuryPda,
  }) {
    const sdk = await Edge.loadSolanaWeb3();
    const pid = new sdk.PublicKey(programId);
    const creatorPk = new sdk.PublicKey(creator);
    const saltBytes = u64LeBytes(salt);
    const [configPda] = sdk.PublicKey.findProgramAddressSync([te.encode('amm-config')], pid);
    const burnPk = burnSinkPda
      ? new sdk.PublicKey(burnSinkPda)
      : sdk.PublicKey.findProgramAddressSync([te.encode('amm-burn-sink')], pid)[0];
    const treasuryPk = treasuryPda
      ? new sdk.PublicKey(treasuryPda)
      : sdk.PublicKey.findProgramAddressSync([te.encode('amm-treasury')], pid)[0];
    const [mintPda] = sdk.PublicKey.findProgramAddressSync(
      [te.encode('pq-mint'), creatorPk.toBytes(), saltBytes],
      pid
    );
    const [poolPda] = sdk.PublicKey.findProgramAddressSync([te.encode('pool'), mintPda.toBytes()], pid);
    const [edgeVaultPda] = sdk.PublicKey.findProgramAddressSync([te.encode('edge-vault'), mintPda.toBytes()], pid);
    const [tokenVaultPda] = sdk.PublicKey.findProgramAddressSync([te.encode('token-vault'), mintPda.toBytes()], pid);
    const [creatorTokPda] = sdk.PublicKey.findProgramAddressSync(
      [te.encode('pq-creator-tok'), creatorPk.toBytes(), mintPda.toBytes()],
      pid
    );

    const nameBytes = te.encode(name);
    const symbolBytes = te.encode(symbol);
    const uriBytes = te.encode(uri || '');
    const feeBps = Math.max(0, Math.min(MAX_CREATOR_FEE_BPS, Math.floor(Number(creatorFeeBps) || 0)));
    const initBuy = BigInt(initialBuyLamports || 0n);
    const minOut = BigInt(minTokensOut || 0n);

    const data = new Uint8Array(
      1 + 8 + 1 + nameBytes.length + 1 + symbolBytes.length + 1 + uriBytes.length + 8 + 8 + 2
    );
    let off = 0;
    data[off++] = 7; // TAG_CREATE_MARKET_PQ
    data.set(saltBytes, off); off += 8;
    data[off++] = nameBytes.length;
    data.set(nameBytes, off); off += nameBytes.length;
    data[off++] = symbolBytes.length;
    data.set(symbolBytes, off); off += symbolBytes.length;
    data[off++] = uriBytes.length;
    data.set(uriBytes, off); off += uriBytes.length;
    data.set(u64LeBytes(initBuy), off); off += 8;
    data.set(u64LeBytes(minOut), off); off += 8;
    data.set(u16LeBytes(feeBps), off);

    const keys = [
      { pubkey: creatorPk.toBase58(), isSigner: true, isWritable: true },
      { pubkey: configPda.toBase58(), isSigner: false, isWritable: true },
      { pubkey: burnPk.toBase58(), isSigner: false, isWritable: true },
      { pubkey: treasuryPk.toBase58(), isSigner: false, isWritable: true },
      { pubkey: mintPda.toBase58(), isSigner: false, isWritable: true },
      { pubkey: poolPda.toBase58(), isSigner: false, isWritable: true },
      { pubkey: edgeVaultPda.toBase58(), isSigner: false, isWritable: true },
      { pubkey: tokenVaultPda.toBase58(), isSigner: false, isWritable: true },
      { pubkey: creatorTokPda.toBase58(), isSigner: false, isWritable: true },
      { pubkey: Edge.PROGRAMS.TOKEN, isSigner: false, isWritable: false },
      { pubkey: Edge.PROGRAMS.SYSTEM, isSigner: false, isWritable: false },
      { pubkey: Edge.PROGRAMS.RENT, isSigner: false, isWritable: false },
    ];
    if (feeBps > 0) {
      const [creatorFeePda] = sdk.PublicKey.findProgramAddressSync(
        [te.encode('pq-creator-fee'), poolPda.toBytes()],
        pid
      );
      keys.push({ pubkey: creatorFeePda.toBase58(), isSigner: false, isWritable: true });
      if (initBuy > 0n) {
        const [creatorVaultPda] = sdk.PublicKey.findProgramAddressSync(
          [te.encode('creator-vault'), creatorPk.toBytes()],
          pid
        );
        keys.push({ pubkey: creatorVaultPda.toBase58(), isSigner: false, isWritable: true });
      }
    }

    const tx = await Edge.buildTxFromApiInstructions(
      { programId: pid.toBase58(), keys, dataBase64: Edge.bytesToBase64(data) },
      creatorPk.toBase58()
    );
    return { tx, mint: mintPda.toBase58(), poolPda: poolPda.toBase58() };
  }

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
    creatorFeeBps: 0,
    block0Preset: 'off',
    profile: null,
    volumeIncentives: null,
    profileBusy: false,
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

  async function loadWireSpec() {
    try {
      const spec = await apiGet('/api/pump/spec');
      const wire = spec?.pqsol?.wireComparison;
      const pq = wire?.pqsol;
      if (pq && Number.isFinite(Number(pq.totalWireBytes))) {
        const bytes = Number(pq.totalWireBytes).toLocaleString('en-US');
        const signers = Number(pq.signers || 1);
        const limit = Number(wire.limitBytes || 4928).toLocaleString('en-US');
        $('pqWireBadge').textContent = `~${bytes} B · ${signers}-signer ML-DSA-44`;
        $('pqWireBadge').title = `PQSOL V2 wire size: ${bytes} B / ${limit} B limit (${pq.headroomBytes} B headroom). Saves ${Number(wire.savingsVs2SignerBytes || 0).toLocaleString('en-US')} B vs 2-signer upstream.`;
      }
    } catch {
      /* keep default badge */
    }
  }

  async function refreshProfile() {
    const active = W.getActive();
    const errEl = $('profileError');
    const resEl = $('profileResult');
    if (errEl) errEl.hidden = true;
    if (resEl) resEl.hidden = true;
    if (!active || !active.address) {
      state.profile = null;
      state.volumeIncentives = null;
      $('profileHandleBadge').textContent = 'Wallet';
      $('profileStatus').textContent = 'Connect a wallet to check accrued creator fees and claimable cashback.';
      $('profileKpis').hidden = true;
      $('claimCashbackBtn').disabled = true;
      if ($('claimIncentivesBtn')) $('claimIncentivesBtn').disabled = true;
      return;
    }
    try {
      const [profileRes, viRes] = await Promise.allSettled([
        apiGet(`/api/pump/profile/${encodeURIComponent(active.address)}`),
        apiGet(`/api/pump/volume-incentives/${encodeURIComponent(active.address)}`),
      ]);
      if (profileRes.status !== 'fulfilled') throw profileRes.reason || new Error('Could not load creator profile.');
      const data = profileRes.value;
      const vi = viRes.status === 'fulfilled' ? viRes.value : null;
      state.profile = data;
      state.volumeIncentives = vi;
      const handle = data?.handle ? fmtPq(data.handle) : Edge.fmt.shortAddr(active.address);
      $('profileHandleBadge').textContent = handle;
      $('profileStatus').textContent = `Vault: ${Edge.fmt.shortAddr(data?.accruedCreatorFees?.vaultPda || active.address)}`;
      $('profileCreatorFees').textContent = `${fmt.edge(data?.accruedCreatorFees?.pqsol ?? 0, { maxFrac: 4 })} PQSOL`;
      $('profileCashback').textContent = `${fmt.edge(data?.cashback?.pqsol ?? 0, { maxFrac: 4 })} PQSOL`;
      if ($('profileVolume')) $('profileVolume').textContent = `${fmt.edge(vi?.totalVolumePqsol ?? 0, { maxFrac: 4 })} PQSOL`;
      if ($('profileIncentives')) $('profileIncentives').textContent = `${fmt.edge(vi?.claimableAboveRentPqsol ?? 0, { maxFrac: 4 })} PQSOL`;
      $('profileCoinsCount').textContent = String(data?.coinsCreatedCount ?? 0);
      $('profileSocialCount').textContent = `${data?.commentsCount ?? 0} / ${data?.likesReceived ?? 0}`;
      $('profileKpis').hidden = false;
      const cbLamports = Edge.toBigIntInteger(data?.cashback?.lamports ?? 0) ?? 0n;
      const viLamports = Edge.toBigIntInteger(vi?.claimableAboveRentLamports ?? 0) ?? 0n;
      $('claimCashbackBtn').disabled = state.profileBusy || cbLamports <= 0n;
      if ($('claimIncentivesBtn')) $('claimIncentivesBtn').disabled = state.profileBusy || viLamports <= 0n;
    } catch (err) {
      $('profileStatus').textContent = err?.message || 'Could not load creator profile.';
      $('profileKpis').hidden = true;
      $('claimCashbackBtn').disabled = true;
      if ($('claimIncentivesBtn')) $('claimIncentivesBtn').disabled = true;
    }
  }

  async function claimCashback() {
    if (state.profileBusy) return;
    const active = W.getActive();
    const errEl = $('profileError');
    const resEl = $('profileResult');
    errEl.hidden = true;
    resEl.hidden = true;
    if (!active || !active.address) {
      errEl.textContent = 'Connect a wallet first.';
      errEl.hidden = false;
      return;
    }
    const btn = $('claimCashbackBtn');
    state.profileBusy = true;
    btn.disabled = true;
    btn.textContent = 'Claiming…';
    try {
      const ix = await apiPost('/api/pump/build/claim-cashback', { mode: 1, trader: active.address });
      const tx = await Edge.buildTxFromApiInstructions(ix, active.address);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      resEl.hidden = false;
      resEl.className = 'result-box success';
      resEl.innerHTML = `<b>Cashback claimed</b><br>${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`;
      Edge.toast('Cashback claimed on PQSOL', 'success');
      await Promise.all([refreshBalance(), refreshProfile()]);
    } catch (err) {
      errEl.textContent = err?.code === 'CANCELLED' ? 'Unlock cancelled.' : (err?.message || 'Cashback claim failed.');
      errEl.hidden = false;
    } finally {
      state.profileBusy = false;
      btn.textContent = 'Claim Cashback';
      const cbLamports = Edge.toBigIntInteger(state.profile?.cashback?.lamports ?? 0) ?? 0n;
      btn.disabled = cbLamports <= 0n;
    }
  }

  async function claimVolumeIncentives() {
    if (state.profileBusy) return;
    const active = W.getActive();
    const errEl = $('profileError');
    const resEl = $('profileResult');
    errEl.hidden = true;
    resEl.hidden = true;
    if (!active || !active.address) {
      errEl.textContent = 'Connect a wallet first.';
      errEl.hidden = false;
      return;
    }
    const btn = $('claimIncentivesBtn');
    state.profileBusy = true;
    btn.disabled = true;
    btn.textContent = 'Claiming…';
    try {
      const ix = await apiPost('/api/pump/build/claim-volume-incentives', { trader: active.address });
      const tx = await Edge.buildTxFromApiInstructions(ix, active.address);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      resEl.hidden = false;
      resEl.className = 'result-box success';
      resEl.innerHTML = `<b>Volume incentives claimed</b><br>${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`;
      Edge.toast('Volume incentives claimed on PQSOL', 'success');
      await Promise.all([refreshBalance(), refreshProfile()]);
    } catch (err) {
      errEl.textContent = err?.code === 'CANCELLED' ? 'Unlock cancelled.' : (err?.message || 'Volume incentives claim failed.');
      errEl.hidden = false;
    } finally {
      state.profileBusy = false;
      btn.textContent = 'Claim Volume Incentives';
      const viLamports = Edge.toBigIntInteger(state.volumeIncentives?.claimableAboveRentLamports ?? 0) ?? 0n;
      btn.disabled = viLamports <= 0n;
    }
  }

  function composeDescriptionWithExtras(rawDesc) {
    const parts = [];
    const base = String(rawDesc || '').trim();
    if (base) parts.push(base);
    const tw = ($('socialTwitter')?.value || '').trim();
    const tg = ($('socialTelegram')?.value || '').trim();
    const web = ($('socialWebsite')?.value || '').trim();
    const links = [];
    if (tw) links.push(`X: ${tw}`);
    if (tg) links.push(`TG: ${tg}`);
    if (web) links.push(`Web: ${web}`);
    if (links.length) parts.push(links.join(' · '));
    const bps = Number(state.creatorFeeBps || 0);
    if (bps > 0) parts.push(`CreatorFee: ${bps}bps`);
    return parts.join('\n').slice(0, 500);
  }

  function parseBlock0Preset(val) {
    if (!val || val === 'off') return null;
    const [bpsStr, slotStr] = String(val).split(':');
    const extraBurnBps = Number(bpsStr);
    const windowSlots = Number(slotStr);
    if (!Number.isInteger(extraBurnBps) || extraBurnBps <= 0 || !Number.isInteger(windowSlots) || windowSlots <= 0) return null;
    return { extraBurnBps, windowSlots };
  }

  /* ---------- metadata cache + submit ---------- */
  function metadataKey(name, symbol, description) {
    return JSON.stringify([name, symbol, description, state.artRevision, state.artBlob?.size || 0, state.creatorFeeBps]);
  }

  $('launchForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    showError('launchError', '');
    $('launchResult').hidden = true;
    const name = $('tokenName').value.trim();
    const symbolRaw = $('tokenSymbol').value.trim().replace(/^\$/, '').toUpperCase();
    const description = composeDescriptionWithExtras($('tokenDescription').value.trim());
    const twitter = ($('socialTwitter')?.value || '').trim();
    const telegram = ($('socialTelegram')?.value || '').trim();
    const website = ($('socialWebsite')?.value || '').trim();
    const creatorFeeBps = Number(state.creatorFeeBps || 0);
    const block0Cfg = parseBlock0Preset(state.block0Preset);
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
          twitter: twitter || undefined,
          telegram: telegram || undefined,
          website: website || undefined,
          creatorFeeBps: creatorFeeBps || undefined,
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
      btn.textContent = 'Preparing 1-signer Tag 7 launch…';
      const salt = randomSaltU64();
      const txInfo = await buildCreateMarketPqTx({
        programId: state.ammProgramId,
        creator: active.address,
        salt,
        name,
        symbol,
        uri: meta.uri,
        initialBuyLamports: fees.initialBuy,
        minTokensOut: fees.minTokensOut,
        creatorFeeBps: Math.max(0, Math.min(MAX_CREATOR_FEE_BPS, creatorFeeBps)),
        burnSinkPda: state.burnSinkPda || undefined,
        treasuryPda: state.treasuryPda || undefined,
      });
      const mint = txInfo.mint;
      btn.textContent = 'Approve 1-signer launch in PQSOL wallet…';
      const sent = await W.signAndSendEdgenet(txInfo.tx, {
        waitFor: 'confirmed',
        timeoutMs: 45000,
      });
      const poolPda = txInfo.poolPda || '';
      $('launchResult').hidden = false;
      $('launchResult').className = 'result-box success';
      if (block0Cfg && poolPda) {
        $('launchResult').innerHTML = `<b>Market created on PQSOL</b><br>Mint ${copyPill(mint, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a><div class="lp-post-tax"><button type="button" class="button button-primary btn-sm" id="applyBlock0TaxBtn">Apply Block-0 Tax (${(block0Cfg.extraBurnBps / 100).toFixed(0)}% · ${block0Cfg.windowSlots} slots)</button><a class="button btn-sm" href="${coinLink(mint)}">Open token page →</a></div><span class="hint" id="block0TaxStatus" style="display:block;margin-top:6px">Submit Tag 17 right away to protect early slots.</span>`;
        $('applyBlock0TaxBtn')?.addEventListener('click', async () => {
          const taxBtn = $('applyBlock0TaxBtn');
          const statusEl = $('block0TaxStatus');
          taxBtn.disabled = true;
          taxBtn.textContent = 'Configuring Tag 17…';
          try {
            const ix = await apiPost('/api/pump/build/configure-block0-tax', {
              creator: active.address,
              pool: poolPda,
              extraBurnBps: block0Cfg.extraBurnBps,
              windowSlots: block0Cfg.windowSlots,
            });
            const taxTx = await Edge.buildTxFromApiInstructions(ix, active.address);
            const taxSent = await W.signAndSendEdgenet(taxTx, { waitFor: 'confirmed', timeoutMs: 35000 });
            taxBtn.textContent = 'Block-0 Tax Active';
            if (statusEl) statusEl.innerHTML = `Tag 17 confirmed: <a href="${txLink(taxSent.signature)}">Explorer ↗</a> — opening token page…`;
            Edge.toast('Block-0 sniper tax configured', 'success');
            setTimeout(() => window.location.assign(coinLink(mint)), 900);
          } catch (err) {
            taxBtn.disabled = false;
            taxBtn.textContent = `Retry Block-0 Tax (${(block0Cfg.extraBurnBps / 100).toFixed(0)}% · ${block0Cfg.windowSlots} slots)`;
            if (statusEl) statusEl.textContent = err?.message || 'Failed to configure Block-0 tax.';
          }
        });
      } else {
        $('launchResult').innerHTML = `<b>Market created on PQSOL</b><br>Mint ${copyPill(mint, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a><br><span class="hint">Opening token page…</span>`;
        setTimeout(() => {
          window.location.assign(coinLink(mint));
        }, 700);
      }
      Edge.toast('Token launched — opening market', 'success');
      Edge.refreshHeaderBalance();
      refreshProfile();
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
  ['socialTwitter', 'socialTelegram', 'socialWebsite'].forEach((id) => {
    $(id)?.addEventListener('input', () => { state.metadataCache = null; });
  });
  $('creatorFeeBps')?.addEventListener('input', (e) => {
    const bps = Math.max(0, Math.min(MAX_CREATOR_FEE_BPS, Number(e.target.value || 0)));
    e.target.value = String(bps);
    state.creatorFeeBps = bps;
    state.metadataCache = null;
    const pct = (bps / 100).toFixed(2);
    $('creatorFeeValue').textContent = `${bps} bps (${pct}%)`;
    $('creatorFeeBadge').textContent = `${pct}% creator fee`;
    $('creatorFeeHint').textContent = bps > 0
      ? `Creator fee of ${bps} bps (${pct}%) will be initialized on-chain via Tag 7 CREATE_MARKET_PQ.`
      : 'Enforced on-chain via 1-signer Tag 7 CREATE_MARKET_PQ (0–100 bps / 0–1.00% max).';
  });
  document.querySelectorAll('[data-b0-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.b0Preset || 'off';
      state.block0Preset = val;
      $('block0TaxPreset').value = val;
      document.querySelectorAll('[data-b0-preset]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    });
  });
  $('claimCashbackBtn')?.addEventListener('click', claimCashback);
  $('claimIncentivesBtn')?.addEventListener('click', claimVolumeIncentives);
  $('refreshProfileBtn')?.addEventListener('click', refreshProfile);
  $('initialBuy').addEventListener('input', renderFees);

  window.addEventListener('edgewallet:change', async () => {
    await refreshBalance();
    renderWallet();
    refreshProfile();
  });

  (async () => {
    try { await W.ready(); } catch {}
    renderPreview();
    renderWallet();
    loadWireSpec();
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
    await Promise.all([refreshBalance(), refreshProfile()]);
  })();
})();
