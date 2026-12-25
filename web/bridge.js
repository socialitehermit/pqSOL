/* Two-way 1:1 $PQSOL bridge: deposit (Solana Mainnet SPL -> PQSOL L1 native) and return. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { apiGet, apiPost, fmt, parseUnits, unitsToDecimalString, isValidAddress, escapeHtml, copyPill, txLink, solscanTx, addressLink } = Edge;
  const $ = (id) => document.getElementById(id);

  const state = {
    direction: 'deposit',
    status: null,
    network: null,
    config: null,
    ready: false,
    busy: false,
    history: [],
    lastBridgeHistory: '',
  };

  function setError(message) {
    const el = $('bridgeError');
    el.hidden = !message;
    el.textContent = message || '';
  }
  function canonicalAmountEdge(rawSpl) {
    return unitsToDecimalString(rawSpl, 6);
  }
  function parseAmount() {
    const text = $('bridgeAmount').value.trim();
    if (!text) return { raw: null, lamports: null, error: '' };
    const raw = parseUnits(text, 6);
    if (raw === null) return { raw: null, lamports: null, error: 'Use a number with at most 6 decimals (1 SPL raw unit = 0.000001 PQSOL).' };
    if (raw <= 0n) return { raw: null, lamports: null, error: 'Enter an amount greater than zero.' };
    if (raw < Edge.EDGE.minBridgeSplRaw) return { raw: null, lamports: null, error: 'Minimum bridge amount is 0.001 PQSOL.' };
    const lamports = raw * Edge.EDGE.lamportsPerSplRaw;
    return { raw, lamports, error: '' };
  }
  function amountText(raw) {
    return `${unitsToDecimalString(raw, 6)} PQSOL`;
  }

  function renderDirection() {
    const deposit = state.direction === 'deposit';
    $('dirDeposit').setAttribute('aria-pressed', String(deposit));
    $('dirReturn').setAttribute('aria-pressed', String(!deposit));
    $('depositFields').hidden = !deposit;
    $('returnFields').hidden = deposit;
    $('srcIcon').src = deposit ? '/assets/solana.svg' : '/assets/edge-mark.svg';
    $('dstIcon').src = deposit ? '/assets/edge-mark.svg' : '/assets/solana.svg';
    $('srcTitle').textContent = deposit ? 'Solana Mainnet' : 'PQSOL';
    $('srcSub').textContent = deposit ? 'SPL $PQSOL · 6 decimals' : 'Native $PQSOL · 9 decimals';
    $('dstTitle').textContent = deposit ? 'PQSOL' : 'Solana Mainnet';
    $('dstSub').textContent = deposit ? 'Native $PQSOL · 9 decimals' : 'SPL $PQSOL · 6 decimals';
    $('bridgeSubmit').textContent = deposit ? 'Deposit $PQSOL → PQSOL' : 'Return $PQSOL → Solana Mainnet';
    renderWallets();
    renderPreview();
  }

  function renderWallets() {
    const mainnet = W.getMainnet();
    const active = W.getActive();
    if (mainnet) {
      $('mainnetWalletAddress').innerHTML = `<span class="badge badge-soft-mint" style="margin-right:6px">${escapeHtml(mainnet.name || 'Wallet')}</span> ${escapeHtml(mainnet.address)}`;
      $('connectMainnetBtn').textContent = 'Change wallet';
      const recip = $('mainnetRecipient');
      if (!recip.dataset.touched && !recip.value) recip.value = mainnet.address;
    } else {
      $('mainnetWalletAddress').textContent = 'Not connected';
      $('connectMainnetBtn').textContent = 'Connect wallet';
    }
    if (active) {
      $('edgenetWalletAddress').innerHTML = `<span class="badge badge-violet" style="margin-right:6px">${active.type === 'self' ? 'Self-custody' : escapeHtml(active.name || 'External')}</span> ${escapeHtml(active.address)}${active.locked ? ' · locked' : ''}`;
      const recip = $('edgenetRecipient');
      if (!recip.dataset.touched && !recip.value) recip.value = active.address;
    } else {
      $('edgenetWalletAddress').textContent = 'Not connected';
    }
  }

  function renderMainnetWalletList() {
    const host = $('mainnetWalletList');
    if (!host.hidden) {
      host.hidden = true;
      return;
    }
    const list = W.listExternalWallets();
    host.hidden = false;
    if (!list.length) {
      host.innerHTML = '<div class="hint">No Wallet Standard wallet detected. Install Phantom or Solflare, then reload.</div>';
      return;
    }
    host.innerHTML = list
      .map(
        (w) => `<button type="button" class="wallet-option" data-mainnet-wallet="${escapeHtml(w.key)}"><img src="${escapeHtml(w.icon)}" alt=""><span><b>${escapeHtml(w.name)}</b><small>Solana Mainnet signer</small></span><span class="badge badge-neutral">Connect</span></button>`
      )
      .join('');
    host.querySelectorAll('[data-mainnet-wallet]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await W.connectMainnet(btn.dataset.mainnetWallet);
          host.hidden = true;
          renderWallets();
          Edge.toast('Solana Mainnet wallet connected', 'success');
        } catch (err) {
          setError(err?.message || 'Could not connect Solana Mainnet wallet.');
        }
      });
    });
  }

  function renderPreview() {
    const parsed = parseAmount();
    const hint = $('amountHint');
    let hintText = 'Minimum 0.001 $PQSOL. Enter up to 6 decimal places.';
    if (parsed.error) hintText = parsed.error;
    if (hint) {
      hint.textContent = hintText;
      hint.className = `hint ${parsed.error ? 'error-text' : ''}`;
    }
    if (!parsed.raw) {
      $('youSend').textContent = '—';
      $('youReceive').textContent = '—';
      $('youUnits').textContent = '—';
    } else {
      const amount = amountText(parsed.raw);
      $('youSend').textContent = amount;
      $('youReceive').textContent = amount;
      $('youUnits').textContent = `${parsed.raw.toString()} SPL raw = ${parsed.lamports.toString()} lamports`;
    }
    renderReserveLimits(parsed.lamports);
  }

  function renderReserveLimits(lamports) {
    const status = state.status || {};
    const flag = (v) => v === false;
    let disabled = state.busy || Boolean(parseAmount().error) || !parseAmount().raw;
    if (state.direction === 'deposit' && flag(status.depositsEnabled)) {
      disabled = true;
      setError('Deposits are temporarily disabled.');
    } else if (state.direction === 'return' && flag(status.returnsEnabled)) {
      disabled = true;
      setError('Returns are temporarily disabled.');
    } else if (!state.busy) {
      if ($('bridgeError').textContent === 'Deposits are temporarily disabled.' || $('bridgeError').textContent === 'Returns are temporarily disabled.') setError('');
    }
    if (lamports) {
      const maxEdge = state.direction === 'deposit' ? status.maxReleaseEdge : status.maxReturnEdge;
      const maxLamports = Edge.toUnitsLenient(maxEdge, 9);
      if (maxLamports !== null && maxLamports > 0n && lamports > maxLamports) {
        disabled = true;
        setError(`Amount exceeds the per-transfer limit of ${fmt.edge(maxEdge, { maxFrac: 9 })} PQSOL.`);
      } else if (!state.busy) {
        const cur = $('bridgeError').textContent;
        if (cur.startsWith('Amount exceeds')) setError('');
      }
    }
    $('bridgeSubmit').disabled = Boolean(disabled);
  }

  function renderFacts() {
    const s = state.status || {};
    const net = state.network || {};
    $('reserveNative').textContent = s.availableNativeEdge !== undefined && s.availableNativeEdge !== null ? `${fmt.edge(s.availableNativeEdge)} PQSOL` : net.bridgeVaultEdge !== undefined ? `${fmt.edge(net.bridgeVaultEdge)} PQSOL` : '—';
    const rows = [
      ['Mainnet reserve', s.availableMainnetEdge !== undefined && s.availableMainnetEdge !== null ? `${fmt.edge(s.availableMainnetEdge)} PQSOL` : '—'],
      ['Total released', s.totalReleasedEdge !== undefined ? `${fmt.edge(s.totalReleasedEdge)} PQSOL` : '—'],
      ['Total returned', s.totalReturnedEdge !== undefined ? `${fmt.edge(s.totalReturnedEdge)} PQSOL` : '—'],
      ['Max release', s.maxReleaseEdge !== undefined ? `${fmt.edge(s.maxReleaseEdge)} PQSOL` : '—'],
      ['Max return', s.maxReturnEdge !== undefined ? `${fmt.edge(s.maxReturnEdge)} PQSOL` : '—'],
      ['Bridge state', [s.state, s.mode].filter(Boolean).join(' · ') || '—'],
      ['Deposits / returns', `${s.depositsEnabled === false ? 'Deposits paused' : 'Deposits open'} · ${s.returnsEnabled === false ? 'Returns paused' : 'Returns open'}`],
      ['Mainnet $PQSOL mint', isValidAddress(s.mainnetMint || net.mainnetMint) ? copyPill(s.mainnetMint || net.mainnetMint, { short: true, mono: true }) : '<span class="badge badge-warn">Pending launch</span>'],
      ['Bridge vault PDA', isValidAddress(s.bridgeVaultPda) ? copyPill(s.bridgeVaultPda, { short: true, mono: true }) : '—'],
      ['Mainnet multisig', isValidAddress(s.mainnetMultisig) ? copyPill(s.mainnetMultisig, { short: true, mono: true }) : '—'],
    ];
    $('bridgeFacts').innerHTML = rows
      .map(([k, v]) => `<div>${escapeHtml(k)}<b>${typeof v === 'string' && v.includes('copy-pill') ? v : typeof v === 'string' && v.startsWith('<span') ? v : escapeHtml(String(v))}</b></div>`)
      .join('');
    if (isValidAddress(s.bridgeVaultPda)) $('bridgeVaultLink').href = addressLink(s.bridgeVaultPda);
    const simulated = s.mode === 'simulated';
    $('bridgeModeNote').textContent = simulated ? 'Simulated bridge. Do not send real Mainnet funds.'
      : s.mode ? `Bridge mode: ${s.mode}. Check both reserves before signing.` : 'Bridge mode unavailable. Check the network before signing.';
    $('solvencyBadge').textContent = simulated ? 'Simulated' : '1 : 1 fixed rate';
    $('solvencyBadge').className = `badge ${simulated ? 'badge-warn' : 'badge-neutral'}`;
  }

  function renderHistory() {
    const host = $('bridgeHistory');
    const rows = Array.isArray(state.history) ? state.history : [];
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No bridge transfers yet.</div>';
      return;
    }
    host.innerHTML = rows
      .slice(0, 12)
      .map((t) => {
        const dirRaw = String(t.direction || t.type || t.kind || '').toLowerCase();
        const isDeposit = dirRaw.includes('deposit') || dirRaw.includes('lock') || dirRaw.includes('release') ? !dirRaw.includes('return') : Boolean(t.lockTxSig || t.mainnetTxSig);
        const amount = t.amountEdge !== undefined ? `${fmt.edge(t.amountEdge, { maxFrac: 9 })} PQSOL` : t.amountLamports !== undefined ? `${fmt.lamports(t.amountLamports, { maxFrac: 9 })} PQSOL` : t.amount !== undefined ? `${fmt.edge(t.amount, { maxFrac: 9 })} PQSOL` : '—';
        const status = t.status || t.state || '—';
        const sigs = [];
        const mainSig = t.lockTxSig || t.mainnetTxSig || t.depositTxSig || t.releaseMainnetTxSig || (isDeposit ? t.mainnetSig : t.mainnetReleaseSig);
        const edgeSig = t.returnTxSig || t.edgenetTxSig || t.releaseTxSig || t.edgenetSig || (t.lockTxSig && !isDeposit ? '' : '');
        if (mainSig) sigs.push(`<a href="${solscanTx(mainSig)}" target="_blank" rel="noopener">Mainnet ${escapeHtml(fmt.shortSig(mainSig, 6, 6))} ↗</a>`);
        if (edgeSig) sigs.push(`<a href="${txLink(edgeSig)}">PQSOL ${escapeHtml(fmt.shortSig(edgeSig, 6, 6))} ↗</a>`);
        if (t.txSig && !mainSig && !edgeSig) sigs.push(`<a href="${txLink(t.txSig)}">${escapeHtml(fmt.shortSig(t.txSig, 6, 6))} ↗</a>`);
        const who = t.mainnetSender || t.edgenetRecipient || t.mainnetRecipient || t.address || '';
        const when = t.createdAt || t.timestamp || t.time || t.updatedAt;
        return `<div class="history-item">
          <b>${isDeposit ? 'Deposit → PQSOL' : 'Return → Mainnet'} · ${escapeHtml(amount)} <span class="badge ${String(status).toLowerCase() === 'completed' || String(status).toLowerCase() === 'confirmed' ? 'badge-soft-mint' : 'badge-neutral'}" style="margin-left:6px">${escapeHtml(status)}</span></b>
          <p>${who ? `Counterparty ${escapeHtml(fmt.shortAddr(who))}` : ''}${when ? ` · ${escapeHtml(fmt.timeAgo(when))}` : ''}</p>
          <p>${sigs.join(' · ') || 'No transaction signature'}</p>
        </div>`;
      })
      .join('');
  }

  async function refreshStatus() {
    try {
      const [statusRes, networkRes] = await Promise.allSettled([apiGet('/api/bridge/status'), apiGet('/api/network')]);
      state.status = statusRes.status === 'fulfilled' ? statusRes.value : state.status;
      state.network = networkRes.status === 'fulfilled' ? networkRes.value : state.network;
      renderFacts();
      renderPreview();
    } catch {}
  }

  async function refreshHistory() {
    try {
      const active = W.getActive();
      const mainnet = W.getMainnet();
      const address = active?.address || mainnet?.address || '';
      const qs = address ? `?address=${encodeURIComponent(address)}` : '';
      if (qs === state.lastBridgeHistory && state.history.length) return;
      const data = await apiGet(`/api/bridge/history${qs}`);
      const rows = Array.isArray(data) ? data : Array.isArray(data?.transfers) ? data.transfers : Array.isArray(data?.history) ? data.history : [];
      state.history = rows;
      state.lastBridgeHistory = qs;
      renderHistory();
    } catch {
      if (!state.history.length) $('bridgeHistory').innerHTML = '<div class="empty">Bridge history unavailable.</div>';
    }
  }

  async function getBridgeProgramId() {
    if (isValidAddress(state.status?.bridgeProgramId)) return state.status.bridgeProgramId;
    if (isValidAddress(state.network?.bridgeProgramId)) return state.network.bridgeProgramId;
    try {
      const programs = await apiGet('/bridge-programs.json');
      const candidates = [
        programs?.bridgeProgramId,
        programs?.edgenet?.bridgeProgramId,
        programs?.edgenet?.programs?.bridge,
        programs?.programs?.bridge,
        programs?.bridge?.programId,
      ];
      const found = candidates.find((v) => isValidAddress(v));
      if (found) return found;
    } catch {}
    return '';
  }

  function extractPreparedTx(data) {
    if (typeof data === 'string' && data.trim()) return data.trim();
    if (!data || typeof data !== 'object') return '';
    const keys = ['transaction', 'tx', 'transactionBase64', 'txBase64', 'unsignedTransaction', 'unsignedTx', 'serializedTransaction', 'base64'];
    for (const key of keys) {
      const v = data[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (v && typeof v === 'object' && typeof v.data === 'string' && v.data.trim()) return v.data.trim();
    }
    if (data.transaction && typeof data.transaction === 'object' && typeof data.transaction.base64 === 'string') return data.transaction.base64;
    if (data.data && typeof data.data === 'string') return data.data;
    return '';
  }

  async function submitDeposit(parsed) {
    const mainnet = W.getMainnet();
    if (!mainnet) throw new Error('Connect a Solana Mainnet wallet (Phantom or Solflare) first.');
    const edgenetRecipient = $('edgenetRecipient').value.trim();
    if (!isValidAddress(edgenetRecipient)) throw new Error('Enter a valid PQSOL recipient address.');
    const amountEdge = canonicalAmountEdge(parsed.raw);
    $('bridgeSubmit').textContent = 'Preparing Mainnet deposit…';
    const prepared = await apiPost('/api/bridge/prepare-deposit', {
      mainnetSender: mainnet.address,
      edgenetRecipient,
      amountEdge,
    });
    const txBase64 = extractPreparedTx(prepared);
    if (!txBase64) throw new Error('Backend did not return a prepared Mainnet transaction.');
    $('bridgeSubmit').textContent = 'Approve in Solana Mainnet wallet…';
    const sent = await W.signAndSendMainnet(txBase64);
    const lockTxSig = sent.signature;
    if (!lockTxSig) throw new Error('Mainnet wallet did not return a transaction signature.');
    showProgress(`Mainnet lock sent: ${fmt.shortSig(lockTxSig, 8, 8)}. Releasing native $PQSOL on PQSOL…`, lockTxSig, 'mainnet');
    $('bridgeSubmit').textContent = 'Redeeming on PQSOL…';
    const redeemed = await apiPost('/api/bridge/redeem', { lockTxSig, edgenetRecipient });
    return { direction: 'deposit', lockTxSig, redeemed, edgenetRecipient, amountEdge };
  }

  async function submitReturn(parsed) {
    const active = W.getActive();
    if (!active || !active.address) throw new Error('Connect or create a PQSOL wallet first.');
    const mainnetRecipient = $('mainnetRecipient').value.trim();
    if (!isValidAddress(mainnetRecipient)) throw new Error('Enter a valid Solana Mainnet recipient address.');
    const bridgeProgramId = await getBridgeProgramId();
    if (!isValidAddress(bridgeProgramId)) throw new Error('Bridge program ID unavailable. Try refreshing.');
    $('bridgeSubmit').textContent = 'Sign ReturnToMainnet in PQSOL wallet…';
    const { tx } = await Edge.buildReturnToMainnetTx({
      amountLamports: parsed.lamports,
      mainnetRecipient,
      feePayer: active.address,
      bridgeProgramId,
    });
    $('bridgeSubmit').textContent = 'Submitting ReturnToMainnet to PQSOL RPC…';
    const sent = await W.signAndSendEdgenet(tx, { waitFor: 'finalized', timeoutMs: 45000 });
    const returnTxSig = sent.signature;
    showProgress(`Return submitted on PQSOL (${fmt.shortSig(returnTxSig, 8, 8)}). Releasing SPL $PQSOL on Solana Mainnet…`, returnTxSig, 'edgenet');
    $('bridgeSubmit').textContent = 'Releasing on Solana Mainnet…';
    let released;
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        released = await apiPost('/api/bridge/return', { returnTxSig });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!/final|confirm|pending|not yet/i.test(err?.message || '')) break;
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    }
    if (lastErr) throw new Error(`${lastErr.message || 'Return release failed.'} PQSOL tx: ${returnTxSig}`);
    return { direction: 'return', returnTxSig, released, mainnetRecipient, amountEdge: canonicalAmountEdge(parsed.raw) };
  }

  function showProgress(message, sig, chain) {
    const box = $('bridgeResult');
    box.hidden = false;
    box.className = 'result-box';
    box.innerHTML = `<p style="margin:0;color:var(--muted);font-size:13px">${escapeHtml(message)}</p><p style="margin:8px 0 0">${chain === 'mainnet' ? `<a href="${solscanTx(sig)}" target="_blank" rel="noopener">Mainnet tx ${escapeHtml(fmt.shortSig(sig, 8, 8))} ↗</a>` : `<a href="${txLink(sig)}">PQSOL tx ${escapeHtml(fmt.shortSig(sig, 8, 8))} ↗</a>`}</p>`;
  }

  function showResult(result) {
    const box = $('bridgeResult');
    box.hidden = false;
    box.className = 'result-box success';
    const deposit = result.direction === 'deposit';
    const response = deposit ? result.redeemed : result.released;
    const transfer = response?.transfer || response?.result || response || {};
    const edgeSig = deposit ? transfer.releaseTxSig || transfer.edgenetTxSig || transfer.txSig || response?.releaseTxSig || response?.txSig || '' : result.returnTxSig;
    const mainSig = deposit ? result.lockTxSig : transfer.mainnetTxSig || transfer.releaseMainnetTxSig || transfer.txSig || transfer.signature || '';
    const status = response?.status || transfer.status || 'submitted';
    box.innerHTML = `
      <b>${deposit ? 'Deposit complete' : 'Return complete'} · ${escapeHtml(result.amountEdge)} PQSOL</b>
      <div class="facts" style="margin:8px 0 0">
        <div>Status <b>${escapeHtml(String(status))}</b></div>
        ${mainSig ? `<div>Solana Mainnet tx <b><a href="${solscanTx(mainSig)}" target="_blank" rel="noopener">${escapeHtml(fmt.shortSig(mainSig, 8, 8))} ↗</a></b></div>` : ''}
        ${edgeSig ? `<div>PQSOL tx <b><a href="${txLink(edgeSig)}">${escapeHtml(fmt.shortSig(edgeSig, 8, 8))} ↗</a></b></div>` : ''}
        <div>Recipient <b>${copyPill(deposit ? result.edgenetRecipient : result.mainnetRecipient, { short: true, mono: true })}</b></div>
      </div>`;
    $('bridgeReset').hidden = false;
    Edge.refreshHeaderBalance();
    refreshStatus();
    refreshHistory();
  }

  $('transferForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    setError('');
    $('bridgeResult').hidden = true;
    $('bridgeReset').hidden = true;
    const parsed = parseAmount();
    if (parsed.error || !parsed.raw) {
      setError(parsed.error || 'Enter a valid amount.');
      return;
    }
    const btn = $('bridgeSubmit');
    state.busy = true;
    btn.disabled = true;
    try {
      const result = state.direction === 'deposit' ? await submitDeposit(parsed) : await submitReturn(parsed);
      showResult(result);
      Edge.toast(result.direction === 'deposit' ? 'Deposit completed' : 'Return completed', 'success');
      $('bridgeAmount').value = '';
      renderPreview();
    } catch (err) {
      if (err?.code === 'CANCELLED') setError('Wallet unlock cancelled.');
      else if (err?.code === 'REJECTED') setError('Request cancelled in wallet.');
      else setError(err?.message || 'Bridge transfer failed.');
      if (err?.logs?.length) {
        const detail = document.createElement('details');
        detail.className = 'hint';
        detail.innerHTML = `<summary>Transaction logs</summary><pre class="log-view" style="margin-top:8px">${escapeHtml(err.logs.join('\n'))}</pre>`;
        $('bridgeResult').hidden = false;
        $('bridgeResult').className = 'result-box error';
        $('bridgeResult').innerHTML = '';
        $('bridgeResult').append(detail);
      }
    } finally {
      state.busy = false;
      renderDirection();
      btn.textContent = state.direction === 'deposit' ? 'Deposit $PQSOL → PQSOL' : 'Return $PQSOL → Solana Mainnet';
    }
  });

  $('bridgeReset').addEventListener('click', () => {
    $('bridgeResult').hidden = true;
    $('bridgeReset').hidden = true;
    setError('');
  });
  $('dirDeposit').addEventListener('click', () => {
    state.direction = 'deposit';
    $('bridgeResult').hidden = true;
    setError('');
    renderDirection();
  });
  $('dirReturn').addEventListener('click', () => {
    state.direction = 'return';
    $('bridgeResult').hidden = true;
    setError('');
    renderDirection();
  });
  $('flipDir').addEventListener('click', () => {
    state.direction = state.direction === 'deposit' ? 'return' : 'deposit';
    $('bridgeResult').hidden = true;
    setError('');
    renderDirection();
  });
  $('bridgeAmount').addEventListener('input', renderPreview);
  $('edgenetRecipient').addEventListener('input', (e) => { e.target.dataset.touched = '1'; });
  $('mainnetRecipient').addEventListener('input', (e) => { e.target.dataset.touched = '1'; });
  $('connectMainnetBtn').addEventListener('click', renderMainnetWalletList);
  $('refreshBridge').addEventListener('click', () => { refreshStatus(); refreshHistory(); });
  $('refreshHistory').addEventListener('click', () => { state.lastBridgeHistory = ''; refreshHistory(); });

  window.addEventListener('edgewallet:change', () => {
    renderWallets();
  });

  (async () => {
    try { await W.ready(); } catch {}
    renderDirection();
    await refreshStatus();
    renderWallets();
    renderPreview();
    refreshHistory();
    setInterval(() => {
      if (!document.hidden && !state.busy) refreshStatus();
    }, 10000);
    setInterval(() => {
      if (!document.hidden && !state.busy) refreshHistory();
    }, 15000);
  })();
})();
