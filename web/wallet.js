/* Wallet page: self-custody manager, Wallet Standard connect, balances, SPL tokens, send $PQSOL, activity. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { fmt, escapeHtml, copyPill, apiGet, apiPost, parseUnits, unitsToDecimalString, isValidAddress, addressLink, txLink } = Edge;
  const $ = (id) => document.getElementById(id);
  const state = { busy: false, address: '', balanceLamports: null, tokens: [], signatures: [], pendingBackup: null, rawVisible: false, createScheme: 'ml-dsa-44', nameResolve: { input: '', seq: 0, result: null, error: '' }, stake: { data: null, accounts: [], loaded: false, busy: false }, portfolio: null, stPqsolMint: '', hdSpec: null };
  let nameResolveTimer = null;
  const SCHEME_NOTES = {
    'ml-dsa-44': 'ML-DSA-44 post-quantum signatures (FIPS-204, 2,420 B). Default.',
    ed25519: 'Standard Ed25519 signatures — classic Solana compatibility.',
  };
  function isBackupPq(backup) {
    return Boolean(backup && (backup.scheme === 'ml-dsa-44' || backup.isPostQuantum));
  }

  function showAlert(message, type = 'error') {
    const el = $('walletAlert');
    if (!message) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.className = `alert ${type}`;
    el.textContent = message;
  }
  function showError(id, message) {
    const el = $(id);
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
  }
  function setBusy(busy) {
    state.busy = busy;
  }

  function renderSelf() {
    const self = W.getSelf();
    const active = W.getActive();
    const badge = $('selfBadge');
    const empty = $('selfEmpty');
    const exists = $('selfExists');
    if (!self.exists) {
      badge.className = 'badge badge-neutral';
      badge.textContent = 'Not created';
      empty.hidden = false;
      exists.hidden = true;
      return;
    }
    empty.hidden = true;
    exists.hidden = false;
    const isActiveSelf = active && active.type === 'self';
    badge.className = `badge ${self.locked ? 'badge-warn' : isActiveSelf ? 'badge-soft-mint' : 'badge-neutral'}`;
    badge.textContent = `${self.locked ? 'Locked' : 'Unlocked'}${isActiveSelf ? ' · Active' : ''}`;
    $('selfAddress').innerHTML = `${copyPill(self.address, { mono: true, title: 'Copy PQSOL address' })}${self.isPostQuantum ? ' <span class="badge badge-pq">ML-DSA-44 · PQ</span>' : ''}`;
    $('selfExplorerLink').href = addressLink(self.address);
    $('selfFacts').innerHTML = `
      <div>Status <b>${self.locked ? 'Locked (passphrase required to sign)' : 'Unlocked in this tab'}</b></div>
      <div>Scheme <b>${self.isPostQuantum ? 'ML-DSA-44 (FIPS-204 · SIMD-0759)' : 'Ed25519 (classic Solana)'}</b></div>
      <div>Encryption <b>PBKDF2-SHA256 (${fmt.slot(self.iterations)} iters) + AES-256-GCM</b></div>
      <div>Created <b>${self.createdAt ? fmt.time(self.createdAt) : '—'}</b></div>
      <div>Key custody <b>Local browser only — never sent to a server</b></div>`;
    $('unlockPanel').hidden = !self.locked;
    $('useSelfBtn').textContent = isActiveSelf ? 'Active for signing' : 'Use for signing';
    $('useSelfBtn').disabled = isActiveSelf && !self.locked;
    $('lockSelfBtn').disabled = self.locked;
    $('revealRawBtn').disabled = false;

    const backup = state.pendingBackup;
    $('backupPanel').hidden = !backup;
    if (backup) {
      const pq = isBackupPq(backup);
      $('backupBase58').textContent = backup.secretKeyBase58;
      $('backupTitle').textContent = pq ? 'Back up your ML-DSA-44 seed now' : 'Back up your secret key now';
      $('backupHint').textContent = pq
        ? 'This 32-byte ML-DSA-44 seed is shown only when created or imported. Save it as ml-dsa-44:<hex> or JSON, offline. Anyone with it controls your funds. PQSOL never receives it.'
        : 'This raw keypair is shown only when created or imported. Store it offline. Anyone with it controls your funds. PQSOL never receives it.';
      $('downloadKeypairJson').textContent = pq ? 'Download seed JSON' : 'Download keypair JSON';
    }
    const pqSelf = Boolean(self.isPostQuantum);
    $('rawTitle').textContent = pqSelf ? 'ML-DSA-44 seed' : 'Raw secret key';
    $('rawHint').textContent = pqSelf
      ? 'Keep this 32-byte seed private. It imports as ml-dsa-44:<hex> or JSON.'
      : 'Keep this private. Never share it with anyone.';
    $('copyRawJson').textContent = pqSelf ? 'Copy seed JSON' : 'Copy JSON';
    $('downloadRawJson').textContent = pqSelf ? 'Download seed JSON' : 'Download Solana keypair JSON';
    $('rawKeyPanel').hidden = !(state.rawVisible && !self.locked);
  }

  function renderExternal() {
    const active = W.getActive();
    const ext = active && active.type === 'external' ? active : null;
    const box = $('externalConnected');
    if (ext) {
      box.hidden = false;
      $('externalName').textContent = ext.name || 'External wallet';
      $('externalAddress').innerHTML = copyPill(ext.address, { mono: true, title: 'Copy external wallet address' });
    } else {
      box.hidden = true;
    }
    const list = W.listExternalWallets();
    const hosts = Array.from(document.querySelectorAll('[data-wallet-list]'));
    if (!hosts.length) {
      const legacy = $('walletList');
      if (legacy) hosts.push(legacy);
    }
    hosts.forEach((host) => {
      host.innerHTML = list
        .map((w) => {
          const isActive = active && active.type === 'external' && active.walletKey === w.key;
          return `<button type="button" class="wallet-option" data-wallet="${escapeHtml(w.key)}">
            <img src="${escapeHtml(w.icon || '/assets/solana.svg')}" alt="" />
            <span><b>${escapeHtml(w.name)}</b><small>${w.kind === 'standard' ? 'Wallet Standard' : 'Browser provider'}</small></span>
            <span class="badge ${isActive ? 'badge-soft-mint' : 'badge-neutral'}">${isActive ? 'Active' : 'Connect'}</span>
          </button>`;
        })
        .join('');
      host.querySelectorAll('[data-wallet]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (state.busy) return;
          setBusy(true);
          showAlert('');
          try {
            await W.connectExternal(btn.dataset.wallet);
            Edge.toast('External wallet connected', 'success');
            render();
            refreshAccount();
          } catch (err) {
            showAlert(err?.message || 'Could not connect wallet.');
          } finally {
            setBusy(false);
          }
        });
      });
    });
    const notes = Array.from(document.querySelectorAll('[data-wallet-note]'));
    if (!notes.length) {
      const legacy = $('walletListNote');
      if (legacy) notes.push(legacy);
    }
    notes.forEach((note) => {
      if (!list.length) {
        note.innerHTML = 'No Wallet Standard wallets detected. Install <a href="https://phantom.app/" target="_blank" rel="noopener">Phantom</a> or <a href="https://www.solflare.com/" target="_blank" rel="noopener">Solflare</a>, or create a self-custody wallet above.';
      } else {
        note.textContent = 'External wallets sign PQSOL transactions without switching networks.';
      }
    });
  }

  function renderAccountHeader() {
    const active = W.getActive();
    const badge = $('selfBadge');
    if (active && active.type === 'external' && badge) {
      // self badge stays about self-custody; nav pill shows external.
    }
    const addr = active?.address || '';
    if (addr !== state.address) state.address = addr;
    const bankAddress = $('bankAddress');
    if (bankAddress) {
      bankAddress.innerHTML = active && active.address
        ? `${copyPill(active.address, { mono: true, title: 'Copy PQSOL address' })}${active.isPostQuantum ? ' <span class="badge badge-pq">ML-DSA-44 · PQ</span>' : ''}`
        : '<span class="muted">Connect a wallet</span>';
    }
    if (!active) {
      $('balanceValue').textContent = '—';
      $('sendAvailable').textContent = '—';
      $('tokenCount').textContent = '0';
      $('tokenHoldings').innerHTML = '<div class="empty">Connect or create a wallet to view SPL tokens.</div>';
      $('walletActivity').innerHTML = '<div class="empty">No wallet selected.</div>';
      $('activityExplorer').href = '/explorer';
      $('sendSubmit').disabled = true;
      updateSwapWalletNote();
      return;
    }
    $('sendSubmit').disabled = state.busy;
    $('activityExplorer').href = addressLink(active.address);
  }

  function renderBalance() {
    const active = W.getActive();
    if (!active) {
      $('balanceValue').textContent = '—';
      $('sendAvailable').textContent = '—';
      return;
    }
    const lamports = state.balanceLamports;
    if (lamports === null || lamports === undefined) {
      $('balanceValue').textContent = '—';
      $('sendAvailable').textContent = '—';
      return;
    }
    $('balanceValue').textContent = `${fmt.units(lamports, 9, { maxFrac: 6 })} PQSOL`;
    $('sendAvailable').textContent = `${fmt.units(lamports, 9, { maxFrac: 9 })} PQSOL`;
  }

  function renderTokens() {
    const host = $('tokenHoldings');
    const rows = state.tokens;
    $('tokenCount').textContent = String(rows.length);
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No SPL token holdings on PQSOL.</div>';
      return;
    }
    host.innerHTML = `<table class="table" style="min-width:0">
      <thead><tr><th>Token</th><th class="num">Balance</th></tr></thead>
      <tbody>${rows
        .map(
          (t) => `<tr>
            <td><a href="${addressLink(t.mint)}" class="mono" style="font-size:11.5px">${escapeHtml(t.symbol || t.name || `${t.mint.slice(0, 5)}…${t.mint.slice(-5)}`)}</a></td>
            <td class="num">${escapeHtml(t.balanceText)}</td>
          </tr>`
        )
        .join('')}</tbody></table>`;
  }

  function renderActivity() {
    const host = $('walletActivity');
    const sigs = state.signatures;
    if (!sigs.length) {
      host.innerHTML = '<div class="empty">No transaction history yet.</div>';
      return;
    }
    host.innerHTML = sigs
      .slice(0, 10)
      .map((item) => {
        const sig = typeof item === 'string' ? item : item.signature || item.sig || '';
        if (!sig) return '';
        const slot = typeof item === 'object' ? item.slot : null;
        const failed = typeof item === 'object' && item.err;
        const isPq = typeof item === 'object' && (item.isPostQuantum || /^[0-9a-f]{64}$/i.test(sig));
        return `<div class="activity-item">
          <a href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 8, 8))}</a>
          <span class="row">${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : ''}<span class="badge ${failed ? 'badge-danger' : 'badge-neutral'}">${failed ? 'Failed' : slot !== null && slot !== undefined ? `Slot ${fmt.slot(slot)}` : 'Tx'}</span></span>
        </div>`;
      })
      .join('');
  }

  function updateSwapWalletNote() {
    const active = W.getActive();
    $('sendSubmit').disabled = state.busy || !active;
  }

  async function refreshAccount() {
    const active = W.getActive();
    if (!active || !active.address) {
      state.balanceLamports = null;
      state.tokens = [];
      state.signatures = [];
      renderBalance();
      renderTokens();
      renderActivity();
      renderAccountHeader();
      return;
    }
    try {
      const data = await apiGet(`/api/explorer/address/${encodeURIComponent(active.address)}`);
      const lamports = data?.balanceLamports !== undefined ? Edge.toBigIntInteger(data.balanceLamports) : parseUnits(String(data?.balanceEdge ?? '0'), 9);
      state.balanceLamports = lamports ?? 0n;
      state.tokens = Edge.extractTokens(data?.tokens || []);
      state.signatures = Array.isArray(data?.signatures) ? data.signatures : [];
      renderBalance();
      renderTokens();
      renderActivity();
    } catch {
      try {
        const lamports = await W.getBalance(active.address);
        state.balanceLamports = lamports ?? 0n;
      } catch {
        state.balanceLamports = null;
      }
      state.tokens = [];
      state.signatures = [];
      renderBalance();
      renderTokens();
      renderActivity();
    }
    renderAccountHeader();
    refreshPortfolio();
  }

  function render() {
    renderSelf();
    renderExternal();
    renderAccountHeader();
    renderTokens();
    renderActivity();
    updateSwapWalletNote();
    const active = W.getActive();
    const isAct = Boolean(active && active.address);
    const cw = document.querySelector('.cw');
    if (cw) cw.classList.toggle('is-active', isAct);
    const wrap = document.querySelector('.phantom-wrap');
    if (wrap) wrap.classList.toggle('is-active', isAct);
  }

  /* ---------- self-custody actions ---------- */
  function setCreateScheme(scheme) {
    state.createScheme = scheme === 'ed25519' ? 'ed25519' : 'ml-dsa-44';
    for (const id of ['createSchemePq', 'createSchemeEd']) {
      const btn = $(id);
      if (!btn) continue;
      const selected = btn.dataset.scheme === state.createScheme;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }
    const note = $('createSchemeNote');
    if (note) note.textContent = SCHEME_NOTES[state.createScheme];
  }
  $('createSchemePq')?.addEventListener('click', () => setCreateScheme('ml-dsa-44'));
  $('createSchemeEd')?.addEventListener('click', () => setCreateScheme('ed25519'));
  setCreateScheme('ml-dsa-44');

  function showPanel(which) {
    $('createPanel').hidden = which !== 'create';
    $('importPanel').hidden = which !== 'import';
    if (which === 'create') $('createPass').focus();
    if (which === 'import') $('importSecret').focus();
  }
  $('showCreateBtn').addEventListener('click', () => showPanel('create'));
  $('showImportBtn').addEventListener('click', () => showPanel('import'));
  $('cancelCreate').addEventListener('click', () => showPanel(''));
  $('cancelImport').addEventListener('click', () => showPanel(''));

  $('createForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('createError', '');
    const pass = $('createPass').value;
    const pass2 = $('createPass2').value;
    if (pass.length < W.PASS_MIN) return showError('createError', `Passphrase must be at least ${W.PASS_MIN} characters.`);
    if (pass !== pass2) return showError('createError', 'Passphrases do not match.');
    const btn = $('createSubmit');
    btn.disabled = true;
    btn.textContent = state.createScheme === 'ml-dsa-44' ? 'Deriving ML-DSA-44 key (600,000 iterations)…' : 'Deriving key (600,000 iterations)…';
    try {
      const backup = await W.createSelf(pass, { scheme: state.createScheme });
      state.pendingBackup = backup;
      state.rawVisible = false;
      $('createPass').value = '';
      $('createPass2').value = '';
      showPanel('');
      showAlert(
        isBackupPq(backup)
          ? 'ML-DSA-44 self-custody wallet created. Back up your 32-byte seed now; it will not be shown again.'
          : 'Self-custody wallet created. Back up your secret key now; it will not be shown again.',
        'success'
      );
      render();
      refreshAccount();
      $('backupPanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (err) {
      showError('createError', err?.message || 'Could not create wallet.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create encrypted wallet';
    }
  });

  $('importForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('importError', '');
    const pass = $('importPass').value;
    if (pass.length < W.PASS_MIN) return showError('importError', `Passphrase must be at least ${W.PASS_MIN} characters.`);
    const btn = $('importSubmit');
    btn.disabled = true;
    btn.textContent = 'Encrypting…';
    try {
      const scheme = $('importScheme')?.value || 'auto';
      const backup = await W.importSelf($('importSecret').value, pass, { scheme });
      state.pendingBackup = backup;
      state.rawVisible = false;
      $('importSecret').value = '';
      $('importPass').value = '';
      showPanel('');
      showAlert(
        isBackupPq(backup)
          ? 'ML-DSA-44 seed imported and encrypted locally. Back up the seed JSON now.'
          : 'Secret key imported and encrypted locally. Back up the keypair JSON now.',
        'success'
      );
      render();
      refreshAccount();
    } catch (err) {
      showError('importError', err?.message || 'Could not import secret key.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Encrypt & import';
    }
  });

  $('unlockForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('unlockError', '');
    const pass = $('unlockPass').value;
    const btn = $('unlockSubmit');
    btn.disabled = true;
    btn.textContent = 'Unlocking…';
    try {
      await W.unlockSelf(pass);
      $('unlockPass').value = '';
      showAlert('Wallet unlocked for this tab.', 'success');
      render();
    } catch (err) {
      showError('unlockError', err?.code === 'BAD_PASSPHRASE' ? 'Wrong passphrase.' : err?.message || 'Unlock failed.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Unlock';
    }
  });

  $('useSelfBtn').addEventListener('click', () => {
    try {
      W.useSelf();
      Edge.toast('Self-custody wallet set active', 'success');
      render();
      refreshAccount();
      Edge.refreshHeaderBalance();
    } catch (err) {
      showAlert(err?.message || 'Could not activate wallet.');
    }
  });
  $('lockSelfBtn').addEventListener('click', () => {
    W.lockSelf();
    state.rawVisible = false;
    showAlert('Wallet locked. Passphrase required to sign.', 'success');
    render();
  });
  $('exportEncryptedBtn').addEventListener('click', () => {
    try {
      const name = W.downloadEncryptedBackup();
      Edge.toast(`Downloaded ${name}`, 'success');
    } catch (err) {
      showAlert(err?.message || 'Could not export backup.');
    }
  });
  $('revealRawBtn').addEventListener('click', async () => {
    try {
      await W.ensureUnlocked();
      const raw = W.exportRaw();
      $('rawBase58').textContent = raw.secretKeyBase58;
      state.rawVisible = true;
      render();
    } catch (err) {
      if (err?.code !== 'CANCELLED') showAlert(err?.message || 'Could not reveal key.');
    }
  });
  $('hideRaw').addEventListener('click', () => {
    state.rawVisible = false;
    $('rawBase58').textContent = '';
    render();
  });
  $('deleteSelfBtn').addEventListener('click', () => {
    if (!window.confirm('Delete the encrypted self-custody wallet from this browser? Make sure you have backed up the secret key. This cannot be undone.')) return;
    W.deleteSelf();
    state.pendingBackup = null;
    state.rawVisible = false;
    showAlert('Self-custody wallet deleted from this browser.', 'success');
    render();
    refreshAccount();
  });

  // backup panel buttons
  $('copyBackupBase58').addEventListener('click', async () => {
    if (!state.pendingBackup) return;
    await Edge.copyText(state.pendingBackup.secretKeyBase58);
    Edge.toast('Secret key copied', 'success');
  });
  $('copyBackupJson').addEventListener('click', async () => {
    if (!state.pendingBackup) return;
    await Edge.copyText(state.pendingBackup.secretKeyJson);
    Edge.toast('Keypair JSON copied', 'success');
  });
  $('downloadKeypairJson').addEventListener('click', () => {
    if (!state.pendingBackup) return;
    const pq = isBackupPq(state.pendingBackup);
    const blob = new Blob([state.pendingBackup.secretKeyJson + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${pq ? 'pqsol-ml-dsa-44-seed' : 'pqsol-keypair'}-${state.pendingBackup.address.slice(0, 8)}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    Edge.toast('Keypair JSON downloaded', 'success');
  });
  $('dismissBackup').addEventListener('click', () => {
    state.pendingBackup = null;
    $('backupBase58').textContent = '';
    render();
  });
  $('copyRawBase58').addEventListener('click', async () => {
    const text = $('rawBase58').textContent;
    if (text) await Edge.copyText(text);
    Edge.toast('Secret key copied', 'success');
  });
  $('copyRawJson').addEventListener('click', async () => {
    try {
      const raw = W.exportRaw();
      await Edge.copyText(raw.secretKeyJson);
      Edge.toast('Keypair JSON copied', 'success');
    } catch (err) {
      showAlert(err?.message || 'Unlock first.');
    }
  });
  $('downloadRawJson').addEventListener('click', () => {
    try {
      W.downloadRawBackup();
      Edge.toast('Raw keypair JSON downloaded', 'success');
    } catch (err) {
      showAlert(err?.message || 'Unlock first.');
    }
  });

  /* ---------- external disconnect ---------- */
  $('disconnectExternal').addEventListener('click', async () => {
    await W.disconnectExternal();
    Edge.toast('External wallet disconnected');
    render();
    refreshAccount();
  });

  /* ---------- refresh button ---------- */
  $('refreshWallet').addEventListener('click', () => {
    W.refreshWallets();
    render();
    refreshAccount();
    Edge.refreshHeaderBalance();
  });

  /* ---------- .pq name resolution in send form ---------- */
  function renderSendResolve() {
    const el = $('sendToResolve');
    if (!el) return;
    const { input, result, error } = state.nameResolve;
    if (!input || !input.toLowerCase().endsWith('.pq')) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    if (error) {
      el.innerHTML = `<span class="error-text">${escapeHtml(error)}</span>`;
      return;
    }
    if (!result) {
      el.innerHTML = `<span class="muted">Resolving ${escapeHtml(input)}…</span>`;
      return;
    }
    if (result.available) {
      el.innerHTML = `<span class="error-text">${escapeHtml(result.fqdn || input)} is not registered yet.</span> <a href="/names?q=${encodeURIComponent(result.name || input)}">Register it ↗</a>`;
      return;
    }
    el.innerHTML = `<span class="badge badge-soft-mint">.pq resolved</span> <b class="mono">${escapeHtml(result.fqdn || input)}</b> → ${copyPill(result.target, { short: true, mono: true, title: 'Copy resolved address' })}`;
  }
  function resolvePqRecipient(rawValue) {
    const raw = String(rawValue ?? '').trim();
    if (!raw.toLowerCase().endsWith('.pq')) {
      state.nameResolve = { input: raw, seq: state.nameResolve.seq + 1, result: null, error: '' };
      renderSendResolve();
      return Promise.resolve(null);
    }
    const seq = ++state.nameResolve.seq;
    state.nameResolve = { input: raw, seq, result: null, error: '' };
    renderSendResolve();
    const name = raw.replace(/\.pq$/i, '').toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(name) || name.includes('--')) {
      state.nameResolve.error = 'Enter a valid .pq name (lowercase letters, digits, single hyphens).';
      renderSendResolve();
      return Promise.resolve(null);
    }
    return apiGet(`/api/names/resolve/${encodeURIComponent(name)}`)
      .then((result) => {
        if (seq !== state.nameResolve.seq) return null;
        state.nameResolve = { input: raw, seq, result, error: '' };
        renderSendResolve();
        return result;
      })
      .catch((err) => {
        if (seq !== state.nameResolve.seq) return null;
        state.nameResolve = { input: raw, seq, result: null, error: err?.message || 'Could not resolve .pq name.' };
        renderSendResolve();
        return null;
      });
  }
  $('sendTo').addEventListener('input', () => {
    clearTimeout(nameResolveTimer);
    const value = $('sendTo').value.trim();
    if (!value.toLowerCase().endsWith('.pq')) {
      resolvePqRecipient(value);
      return;
    }
    nameResolveTimer = setTimeout(() => resolvePqRecipient(value), 350);
  });
  $('sendTo').addEventListener('blur', () => {
    const value = $('sendTo').value.trim();
    if (value.toLowerCase().endsWith('.pq') && state.nameResolve.input !== value) {
      clearTimeout(nameResolveTimer);
      resolvePqRecipient(value);
    }
  });

  const FEE_PER_SIG_LAMPORTS = 100_000_000n; // 0.1 PQSOL flat per signature
  const WALLET_RENT_FLOOR_LAMPORTS = 890_880n;
  const SEND_RESERVE_LAMPORTS = FEE_PER_SIG_LAMPORTS + WALLET_RENT_FLOOR_LAMPORTS;
  const ML_DSA_44_TYPED_SIG_BYTES = 3734; // [1, bump, 1312-byte pk, 2420-byte sig]

  /* ---------- send ---------- */
  $('sendMax').addEventListener('click', () => {
    if (state.balanceLamports === null) return;
    const max = state.balanceLamports > SEND_RESERVE_LAMPORTS ? state.balanceLamports - SEND_RESERVE_LAMPORTS : 0n;
    $('sendAmount').value = unitsToDecimalString(max, 9);
  });
  $('sendForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('sendError', '');
    $('sendResult').hidden = true;
    const active = W.getActive();
    if (!active) return showError('sendError', 'Connect or create a wallet first.');
    const rawTo = $('sendTo').value.trim();
    let to = rawTo;
    let resolvedName = '';
    if (rawTo.toLowerCase().endsWith('.pq')) {
      let resolved = state.nameResolve.input === rawTo ? state.nameResolve.result : null;
      if (!resolved || state.nameResolve.error) {
        resolved = await resolvePqRecipient(rawTo);
      }
      if (!resolved) return showError('sendError', state.nameResolve.error || `Could not resolve ${rawTo}.`);
      if (resolved.available) return showError('sendError', `${resolved.fqdn || rawTo} is not registered yet.`);
      if (!isValidAddress(resolved.target)) return showError('sendError', `${rawTo} does not resolve to a valid PQSOL address.`);
      to = resolved.target;
      resolvedName = resolved.fqdn || rawTo;
    }
    if (!isValidAddress(to)) return showError('sendError', 'Enter a valid PQSOL recipient address or .pq name.');
    const lamports = parseUnits($('sendAmount').value, 9);
    if (lamports === null) return showError('sendError', 'Enter a valid amount with up to 9 decimals.');
    if (lamports <= 0n) return showError('sendError', 'Amount must be greater than zero.');
    if (state.balanceLamports !== null && lamports > state.balanceLamports) return showError('sendError', 'Amount exceeds available $PQSOL balance.');
    if (state.balanceLamports !== null && state.balanceLamports < lamports + SEND_RESERVE_LAMPORTS) {
      return showError('sendError', 'Leave at least 0.1 PQSOL (100,000,000 lamports flat per signature) + 0.00089088 PQSOL wallet rent floor.');
    }
    const btn = $('sendSubmit');
    setBusy(true);
    btn.disabled = true;
    btn.textContent = 'Waiting for signature…';
    try {
      const { tx } = await Edge.buildSystemTransferTx({ from: active.address, to, lamports });
      btn.textContent = 'Submitting to PQSOL RPC…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 30000 });
      $('sendResult').hidden = false;
      $('sendResult').className = 'result-box success';
      const pqMeta = sent.isPostQuantum
        ? `<br><span class="badge badge-pq">ML-DSA-44 · V2</span> <span class="hint" style="display:inline">${fmt.num(sent.wireBytes)} B wire${sent.signMs ? ` · ${Number(sent.signMs).toFixed(1)} ms sign` : ''}</span>`
        : '';
      $('sendResult').innerHTML = `<b>Sent ${escapeHtml(fmt.units(lamports, 9, { maxFrac: 9 }))} PQSOL</b><br>To ${resolvedName ? `<b class="mono">${escapeHtml(resolvedName)}</b> · ` : ''}${copyPill(to, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>${pqMeta}`;
      $('sendForm').reset();
      resolvePqRecipient('');
      Edge.toast('Native $PQSOL sent', 'success');
      Edge.refreshHeaderBalance();
      await refreshAccount();
    } catch (err) {
      if (err?.code === 'CANCELLED') showError('sendError', 'Unlock cancelled.');
      else showError('sendError', err?.message || 'Send failed.');
    } finally {
      setBusy(false);
      btn.disabled = false;
      btn.textContent = 'Send $PQSOL';
      updateSwapWalletNote();
    }
  });

  /* ---------- native staking ---------- */
  const STAKE_MIN_LAMPORTS = 1_000_000_000n;
  const STAKE_RENT_FALLBACK = 2_282_880n;

  function stakeRentLamports() {
    const fromApi = Edge.toBigIntInteger(state.stake.data?.stakeRentLamports);
    return fromApi !== null && fromApi > 0n ? fromApi : STAKE_RENT_FALLBACK;
  }

  function stakeStatusKind(raw) {
    const value = String(raw ?? '').toLowerCase();
    if (value.includes('deactiv')) return { label: 'Deactivating', cls: 'badge-warn', kind: 'deactivating' };
    if (value.includes('activat')) return { label: 'Activating', cls: 'badge-neutral', kind: 'activating' };
    if (value.includes('active')) return { label: 'Active', cls: 'badge-soft-mint', kind: 'active' };
    if (value.includes('inactive') || value.includes('inactive')) return { label: 'Inactive', cls: 'badge-neutral', kind: 'inactive' };
    return { label: raw ? String(raw) : 'Inactive', cls: 'badge-neutral', kind: 'inactive' };
  }

  function renderStakeValidatorOptions() {
    const select = $('stakeValidator');
    if (!select) return;
    const validators = Array.isArray(state.stake.data?.validators) ? state.stake.data.validators : [];
    if (!validators.length) {
      select.innerHTML = '<option value="">No validators available</option>';
      return;
    }
    const current = select.value;
    select.innerHTML = validators
      .map((v) => {
        const vote = v.votePubkey || '';
        const node = v.nodePubkey || '';
        const staked = v.activatedStakeEdge !== undefined && v.activatedStakeEdge !== null ? `${fmt.edge(v.activatedStakeEdge)} PQSOL` : '—';
        const shortVote = vote ? Edge.shortAddr(vote, 6, 6) : '—';
        const shortNode = node ? Edge.shortAddr(node, 4, 4) : '';
        const flags = [v.isBootstrap ? 'Bootstrap' : '', v.delinquent ? 'Delinquent' : ''].filter(Boolean).join(' · ');
        return `<option value="${escapeHtml(vote)}">${escapeHtml(shortVote)}${shortNode ? ` · node ${escapeHtml(shortNode)}` : ''} · ${escapeHtml(staked)}${flags ? ` · ${escapeHtml(flags)}` : ''}</option>`;
      })
      .join('');
    if (current && validators.some((v) => v.votePubkey === current)) select.value = current;
    const selected = validators.find((v) => v.votePubkey === select.value) || validators[0];
    if (selected && !select.value) select.value = selected.votePubkey;
  }

  function updateStakeFacts() {
    const rent = stakeRentLamports();
    const minEl = $('stakeMin');
    const rentEl = $('stakeRent');
    if (minEl) minEl.textContent = `${fmt.units(STAKE_MIN_LAMPORTS, 9, { maxFrac: 9 })} PQSOL`;
    if (rentEl) rentEl.textContent = `${fmt.units(rent, 9, { maxFrac: 9 })} PQSOL`;
    const amount = parseUnits($('stakeAmount')?.value || '', 9);
    const totalEl = $('stakeTotal');
    if (totalEl) {
      if (amount === null || amount <= 0n) totalEl.textContent = '—';
      else totalEl.textContent = `${fmt.units(amount + rent, 9, { maxFrac: 9 })} PQSOL`;
    }
    const availableEl = $('stakeAvailable');
    if (availableEl) {
      availableEl.textContent = state.balanceLamports === null || state.balanceLamports === undefined
        ? '—'
        : `${fmt.units(state.balanceLamports, 9, { maxFrac: 9 })} PQSOL`;
    }
  }

  function renderStakeAccounts() {
    const host = $('stakeAccounts');
    if (!host) return;
    const active = W.getActive();
    if (!active || !active.address) {
      host.innerHTML = '<div class="empty">Connect or create a wallet to view stake accounts.</div>';
      return;
    }
    const rows = state.stake.accounts;
    if (!state.stake.loaded) {
      host.innerHTML = '<div class="loading">Loading stake accounts…</div>';
      return;
    }
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No stake accounts for this wallet yet. Delegate $PQSOL above to start earning the 70% fee share.</div>';
      return;
    }
    host.innerHTML = rows
      .map((a) => {
        const status = stakeStatusKind(a.state);
        const stakeAccount = a.stakeAccount || '';
        const delegated = a.delegatedEdge !== undefined && a.delegatedEdge !== null
          ? `${fmt.edge(a.delegatedEdge)} PQSOL`
          : a.delegatedLamports !== undefined
            ? `${fmt.units(a.delegatedLamports, 9, { maxFrac: 6 })} PQSOL`
            : '—';
        const lamports = Edge.toBigIntInteger(a.lamports) ?? 0n;
        const canDeactivate = status.kind === 'active' || status.kind === 'activating';
        const canWithdraw = status.kind === 'inactive';
        const actions = [
          canDeactivate ? `<button type="button" class="button btn-sm" data-stake-deactivate="${escapeHtml(stakeAccount)}">Deactivate</button>` : '',
          canWithdraw ? `<button type="button" class="button btn-sm" data-stake-withdraw="${escapeHtml(stakeAccount)}" data-stake-lamports="${escapeHtml(lamports.toString())}">Withdraw</button>` : '',
        ].filter(Boolean).join('');
        return `<div class="stake-row">
          <div class="stake-row-main">
            <div class="row">${copyPill(stakeAccount, { short: true, mono: true, title: 'Copy stake account' })}<a class="tiny" href="${addressLink(stakeAccount)}">Explorer ↗</a><span class="badge ${status.cls}">${escapeHtml(status.label)}</span></div>
            <div class="facts" style="margin-top:8px">
              <div>Delegated <b>${escapeHtml(delegated)}</b></div>
              <div>Validator vote <b>${a.voter ? copyPill(a.voter, { short: true, mono: true, title: 'Copy vote account' }) : '—'}</b></div>
              <div>Stake account lamports <b>${escapeHtml(fmt.units(lamports, 9, { maxFrac: 9 }))} PQSOL</b></div>
            </div>
          </div>
          ${actions ? `<div class="actions tight">${actions}</div>` : ''}
        </div>`;
      })
      .join('');
    host.querySelectorAll('[data-stake-deactivate]').forEach((btn) => {
      btn.addEventListener('click', () => handleDeactivate(btn.dataset.stakeDeactivate, btn));
    });
    host.querySelectorAll('[data-stake-withdraw]').forEach((btn) => {
      btn.addEventListener('click', () => handleWithdraw(btn.dataset.stakeWithdraw, btn.dataset.stakeLamports, btn));
    });
  }

  async function refreshStake() {
    const active = W.getActive();
    try {
      const data = await apiGet('/api/staking');
      state.stake.data = data;
      renderStakeValidatorOptions();
      updateStakeFacts();
    } catch {
      const select = $('stakeValidator');
      if (select && !select.value) select.innerHTML = '<option value="">Staking telemetry unavailable</option>';
    }
    if (!active || !active.address) {
      state.stake.accounts = [];
      state.stake.loaded = true;
      renderStakeAccounts();
      return;
    }
    try {
      const accountsData = await apiGet(`/api/staking/accounts/${encodeURIComponent(active.address)}`);
      state.stake.accounts = Array.isArray(accountsData?.accounts) ? accountsData.accounts : [];
    } catch {
      state.stake.accounts = [];
    }
    state.stake.loaded = true;
    renderStakeAccounts();
  }

  function setStakeError(message) {
    showError('stakeError', message);
  }

  function showStakeResult(html) {
    const box = $('stakeResult');
    if (!box) return;
    box.hidden = false;
    box.className = 'result-box success';
    box.innerHTML = html;
  }

  async function handleDeactivate(stakeAccount, btn) {
    const active = W.getActive();
    if (!active) return setStakeError('Connect or create a wallet first.');
    if (state.stake.busy) return;
    state.stake.busy = true;
    if (btn) btn.disabled = true;
    setStakeError('');
    try {
      const { tx } = await Edge.buildDeactivateStakeTx({ payer: active.address, stakeAccount });
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      Edge.toast('Stake deactivated', 'success');
      showStakeResult(`<b>Deactivation submitted</b><br>Stake account ${copyPill(stakeAccount, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
      await refreshStake();
    } catch (err) {
      setStakeError(err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Deactivation failed.');
    } finally {
      state.stake.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleWithdraw(stakeAccount, lamportsRaw, btn) {
    const active = W.getActive();
    if (!active) return setStakeError('Connect or create a wallet first.');
    if (state.stake.busy) return;
    const lamports = Edge.toBigIntInteger(lamportsRaw);
    if (lamports === null || lamports <= 0n) return setStakeError('Stake account has no withdrawable balance yet.');
    state.stake.busy = true;
    if (btn) btn.disabled = true;
    setStakeError('');
    try {
      const { tx } = await Edge.buildWithdrawStakeTx({ payer: active.address, stakeAccount, toPubkey: active.address, lamports });
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      Edge.toast('Stake withdrawn', 'success');
      showStakeResult(`<b>Withdrew ${escapeHtml(fmt.units(lamports, 9, { maxFrac: 9 }))} PQSOL</b><br>From ${copyPill(stakeAccount, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
      await refreshAccount();
      await refreshStake();
    } catch (err) {
      setStakeError(err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Withdrawal failed.');
    } finally {
      state.stake.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  $('stakeAmount')?.addEventListener('input', updateStakeFacts);
  $('stakeValidator')?.addEventListener('change', () => {
    const select = $('stakeValidator');
    const note = $('stakeValidatorNote');
    if (!select || !note) return;
    const v = (state.stake.data?.validators || []).find((x) => x.votePubkey === select.value);
    if (!v) return;
    note.textContent = `Vote ${Edge.shortAddr(v.votePubkey, 6, 6)} · commission ${Number(v.commission ?? 0)}%${v.isBootstrap ? ' · bootstrap validator' : ''}${v.delinquent ? ' · delinquent' : ''}`;
  });
  $('refreshStake')?.addEventListener('click', () => refreshStake());
  $('stakeForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    setStakeError('');
    const resultBox = $('stakeResult');
    if (resultBox) resultBox.hidden = true;
    const active = W.getActive();
    if (!active) return setStakeError('Connect or create a wallet first.');
    const votePubkey = $('stakeValidator')?.value || '';
    if (!isValidAddress(votePubkey)) return setStakeError('Select a validator vote account.');
    const lamports = parseUnits($('stakeAmount').value, 9);
    if (lamports === null) return setStakeError('Enter a valid amount with up to 9 decimals.');
    if (lamports < STAKE_MIN_LAMPORTS) return setStakeError('Minimum delegation is 1 PQSOL.');
    const rent = stakeRentLamports();
    const nativeReserve = 2n * FEE_PER_SIG_LAMPORTS + rent + WALLET_RENT_FLOOR_LAMPORTS;
    if (state.balanceLamports !== null && state.balanceLamports < lamports + nativeReserve) {
      return setStakeError(`Insufficient balance. Need ${fmt.units(lamports + nativeReserve, 9, { maxFrac: 9 })} PQSOL including stake rent, wallet rent floor, and 2 signature fees (0.2 PQSOL).`);
    }
    const btn = $('stakeSubmit');
    state.stake.busy = true;
    btn.disabled = true;
    btn.textContent = 'Building stake transaction…';
    try {
      const { tx, stakeKeypair, stakeAccount } = await Edge.buildDelegateStakeTx({
        payer: active.address,
        votePubkey,
        lamports,
        rentLamports: rent,
      });
      btn.textContent = 'Waiting for signature…';
      const sent = await W.signAndSendEdgenet(tx, {
        extraSigners: [stakeKeypair],
        waitFor: 'confirmed',
        timeoutMs: 35000,
      });
      btn.textContent = 'Indexing stake account…';
      try {
        await apiPost('/api/staking/index', { stakeAccount });
      } catch {}
      showStakeResult(`<b>Delegated ${escapeHtml(fmt.units(lamports, 9, { maxFrac: 9 }))} PQSOL</b><br>Stake account ${copyPill(stakeAccount, { mono: true })}<br>Validator ${copyPill(votePubkey, { short: true, mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
      $('stakeAmount').value = '';
      updateStakeFacts();
      Edge.toast('Stake delegated', 'success');
      Edge.refreshHeaderBalance();
      await refreshAccount();
      await refreshStake();
    } catch (err) {
      if (err?.code === 'CANCELLED') setStakeError('Unlock cancelled.');
      else setStakeError(err?.message || 'Stake delegation failed.');
    } finally {
      state.stake.busy = false;
      btn.disabled = false;
      btn.textContent = 'Delegate Stake';
    }
  });

  /* ---------- Unified PQ Portfolio ---------- */
  function renderPortfolio() {
    const pf = state.portfolio;
    const handleBadge = $('pfHandleBadge');
    const handleText = $('pfHandleText');
    const nativeEl = $('pfNativeBalance');
    const nativeSub = $('pfNativeSub');
    const tokCountEl = $('pfTokenCount');
    const tokListEl = $('pfTokenList');
    const streamsCountEl = $('pfStreamsCount');
    const streamsValEl = $('pfStreamsValue');
    const squadsCountEl = $('pfSquadsCount');
    const feesEl = $('pfCreatorFees');
    const fetchedEl = $('pfFetchedAt');

    const active = W.getActive();
    if (!active || !active.address || !pf) {
      if (handleBadge) handleBadge.hidden = true;
      if (handleText) handleText.textContent = 'None';
      if (nativeEl) nativeEl.textContent = '—';
      if (nativeSub) nativeSub.textContent = 'Available balance';
      if (tokCountEl) tokCountEl.textContent = '—';
      if (tokListEl) tokListEl.innerHTML = '';
      if (streamsCountEl) streamsCountEl.textContent = '—';
      if (streamsValEl) streamsValEl.innerHTML = '<a href="/schedules#streams">Open Latch Streams ↗</a>';
      if (squadsCountEl) squadsCountEl.textContent = '—';
      if (feesEl) feesEl.textContent = '—';
      if (fetchedEl) fetchedEl.textContent = '';
      return;
    }

    const handle = pf.sns?.primaryHandle || '';
    if (handleBadge) {
      handleBadge.hidden = !handle;
      handleBadge.textContent = handle;
    }
    if (handleText) {
      handleText.innerHTML = handle
        ? `<a href="/names?q=${encodeURIComponent(handle)}">${escapeHtml(handle)}</a>`
        : 'None';
    }

    const lamports = Edge.toBigIntInteger(pf.nativeBalance?.lamports) ?? 0n;
    if (nativeEl) nativeEl.textContent = `${fmt.units(lamports, 9, { maxFrac: 4 })} PQSOL`;
    if (nativeSub) nativeSub.textContent = `${fmt.num(Number(pf.nativeBalance?.lamports ?? 0))} lamports`;

    const tokens = Array.isArray(pf.tokens) ? pf.tokens : [];
    if (tokCountEl) tokCountEl.textContent = `${Number(pf.tokenCount ?? tokens.length)} token${tokens.length === 1 ? '' : 's'}`;
    if (tokListEl) {
      if (!tokens.length) {
        tokListEl.innerHTML = '<span class="hint" style="margin:0">No SPL / Token-2022 balances yet.</span>';
      } else {
        tokListEl.innerHTML = tokens
          .slice(0, 12)
          .map((t) => {
            const isSt = Boolean(state.stPqsolMint && t.mint === state.stPqsolMint);
            const label = isSt ? 'stPQSOL' : Edge.shortAddr(t.mint, 4, 4);
            const amtText = t.uiAmountString !== null && t.uiAmountString !== undefined
              ? t.uiAmountString
              : t.amount || '0';
            return `<a class="pw-token-chip ${isSt ? 'is-stpq' : ''}" href="${addressLink(t.mint)}" title="${escapeHtml(t.mint)}"><span>${escapeHtml(label)}</span><span>${escapeHtml(amtText)}</span></a>`;
          })
          .join('');
      }
    }

    const st = pf.streams || {};
    if (streamsCountEl) {
      streamsCountEl.textContent = st.configured ? `${Number(st.activeCount ?? 0)} active` : 'N/A';
    }
    if (streamsValEl) {
      const withdrawable = Edge.toBigIntInteger(st.totalWithdrawableLamports) ?? 0n;
      streamsValEl.innerHTML = `${escapeHtml(fmt.units(withdrawable, 9, { maxFrac: 4 }))} PQSOL claimable · <a href="/schedules#streams">Streams ↗</a>`;
    }

    const sq = pf.squads || {};
    if (squadsCountEl) {
      squadsCountEl.textContent = sq.configured ? `${Number(sq.membershipCount ?? 0)}` : 'N/A';
    }

    if (feesEl) {
      const feeLamports = Edge.toBigIntInteger(pf.creatorFees?.accruedLamports) ?? 0n;
      feesEl.textContent = `${fmt.units(feeLamports, 9, { maxFrac: 6 })} PQSOL`;
    }

    if (fetchedEl) {
      fetchedEl.textContent = pf.fetchedAt ? `Updated ${fmt.time(pf.fetchedAt)}` : '';
    }
  }

  async function refreshPortfolio() {
    const active = W.getActive();
    if (!active || !active.address) {
      state.portfolio = null;
      renderPortfolio();
      return;
    }
    try {
      const [pfRes, specRes] = await Promise.allSettled([
        apiGet(`/api/wallet/portfolio/${encodeURIComponent(active.address)}`),
        state.stPqsolMint ? Promise.resolve({ pdas: { poolMint: state.stPqsolMint } }) : apiGet('/api/stake-pool/spec'),
      ]);
      if (specRes.status === 'fulfilled' && specRes.value?.pdas?.poolMint) {
        state.stPqsolMint = specRes.value.pdas.poolMint;
      }
      state.portfolio = pfRes.status === 'fulfilled' ? pfRes.value : null;
    } catch {
      state.portfolio = null;
    }
    renderPortfolio();
  }

  /* ---------- Pre-Sign Transaction Simulator ---------- */
  function formatSignedPqsolDelta(deltaStr) {
    const d = Edge.toBigIntInteger(deltaStr) ?? 0n;
    const sign = d > 0n ? '+' : d < 0n ? '-' : '';
    const abs = d < 0n ? -d : d;
    return {
      text: `${sign}${fmt.units(abs, 9, { maxFrac: 9 })} PQSOL`,
      cls: d > 0n ? 'pw-delta-pos' : d < 0n ? 'pw-delta-neg' : '',
    };
  }

  function renderSimulationResult(res) {
    const out = $('simOutput');
    if (!out) return;
    out.hidden = false;

    const metricsEl = $('simMetrics');
    if (metricsEl) {
      const okBadge = res.ok
        ? '<span class="badge badge-soft-mint">Simulation OK</span>'
        : '<span class="badge badge-danger">Simulation Failed</span>';
      const capText = res.fitsV2Cap ? 'Fits V2 cap (≤4,928 B)' : 'Exceeds V2 cap!';
      metricsEl.innerHTML = `
        <div class="pw-kpi"><span>Status</span><b>${okBadge}</b><small>${res.err ? escapeHtml(typeof res.err === 'string' ? res.err : JSON.stringify(res.err)) : 'No execution error'}</small></div>
        <div class="pw-kpi"><span>Wire Size</span><b>${fmt.num(res.wireBytes)} B</b><small>${escapeHtml(capText)} · ${escapeHtml(String(res.shredsUsed ?? '—'))} shreds</small></div>
        <div class="pw-kpi"><span>Compute Units</span><b>${fmt.num(res.computeUnits ?? 0)} CU</b><small>ML-DSA signers: ${escapeHtml(String(res.mlDsaSigners ?? 0))}</small></div>
        <div class="pw-kpi"><span>Programs Touched</span><b>${escapeHtml(String((res.programsTouched || []).length))}</b><small>${escapeHtml(String((res.balanceChanges || []).length))} balance diffs</small></div>`;
    }

    const warnEl = $('simWarnings');
    if (warnEl) {
      const warnings = Array.isArray(res.warnings) ? res.warnings : [];
      if (!warnings.length) {
        warnEl.className = 'pw-sim-warnings is-clean';
        warnEl.innerHTML = '<strong>No security warnings detected.</strong>';
      } else {
        warnEl.className = 'pw-sim-warnings';
        warnEl.innerHTML = `<strong>${warnings.length} warning${warnings.length === 1 ? '' : 's'}</strong><ul>${warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`;
      }
    }

    const balEl = $('simBalanceChanges');
    if (balEl) {
      const changes = Array.isArray(res.balanceChanges) ? res.balanceChanges : [];
      if (!changes.length) {
        balEl.innerHTML = '<p class="hint" style="margin:10px 0">No tracked balance changes returned.</p>';
      } else {
        balEl.innerHTML = `<h3 style="margin:14px 0 8px;font:700 14px/1.2 var(--font)">Balance changes</h3>
          <div class="table-wrap plain"><table class="table" style="min-width:0">
            <thead><tr><th>Account</th><th class="num">Before</th><th class="num">After</th><th class="num">Delta</th></tr></thead>
            <tbody>${changes
              .map((c) => {
                const delta = formatSignedPqsolDelta(c.deltaLamports);
                return `<tr>
                  <td>${copyPill(c.address, { short: true, mono: true, title: 'Copy account' })}</td>
                  <td class="num">${escapeHtml(fmt.units(Edge.toBigIntInteger(c.beforeLamports) ?? 0n, 9, { maxFrac: 6 }))}</td>
                  <td class="num">${escapeHtml(fmt.units(Edge.toBigIntInteger(c.afterLamports) ?? 0n, 9, { maxFrac: 6 }))}</td>
                  <td class="num ${delta.cls}">${escapeHtml(delta.text)}</td>
                </tr>`;
              })
              .join('')}</tbody>
          </table></div>`;
      }
    }

    const progEl = $('simPrograms');
    if (progEl) {
      const progs = Array.isArray(res.programsTouched) ? res.programsTouched : [];
      if (!progs.length) {
        progEl.innerHTML = '';
      } else {
        progEl.innerHTML = `<h3 style="margin:14px 0 8px;font:700 14px/1.2 var(--font)">Programs touched</h3>
          <div class="pw-prog-list">${progs
            .map((p) => {
              const title = p.label || p.program || 'Program';
              const ixs = Array.isArray(p.instructions) && p.instructions.length ? p.instructions.join(', ') : '—';
              return `<div class="pw-prog-item">
                <div><b>${escapeHtml(title)}</b> <span class="hint" style="display:inline">· ${escapeHtml(ixs)}</span></div>
                ${p.programId ? copyPill(p.programId, { short: true, mono: true, title: 'Copy program ID' }) : '<span class="muted">—</span>'}
              </div>`;
            })
            .join('')}</div>`;
      }
    }

    const logsWrap = $('simLogsWrap');
    const logsPre = $('simLogsPre');
    const logsSummary = $('simLogsSummary');
    const logs = Array.isArray(res.logs) ? res.logs : [];
    if (logsWrap && logsPre) {
      logsWrap.hidden = !logs.length;
      if (logsSummary) logsSummary.textContent = `Simulation logs (${logs.length} line${logs.length === 1 ? '' : 's'})`;
      logsPre.textContent = logs.join('\n');
    }
  }

  async function runSimulation(wireBase64, feePayerOverride = '') {
    showError('simError', '');
    const btn = $('simRunBtn');
    const clean = String(wireBase64 || '').trim();
    if (!clean) {
      showError('simError', 'Paste a base64 transaction or click “Preview tx” in the Send form.');
      return;
    }
    const active = W.getActive();
    const feePayer = String(feePayerOverride || $('simFeePayer')?.value || active?.address || '').trim();
    if (feePayer && !isValidAddress(feePayer)) {
      showError('simError', 'Fee payer override must be a valid base58 PQSOL address.');
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Simulating…';
    }
    try {
      const payload = { wireBase64: clean };
      if (feePayer) payload.feePayer = feePayer;
      const res = await apiPost('/api/wallet/simulate-preview', payload);
      renderSimulationResult(res);
    } catch (err) {
      if ($('simOutput')) $('simOutput').hidden = true;
      showError('simError', err?.message || 'Simulation preview failed.');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Simulate Transaction';
      }
    }
  }

  $('simForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    runSimulation($('simWireInput')?.value || '', $('simFeePayer')?.value || '');
  });

  $('simClearBtn')?.addEventListener('click', () => {
    if ($('simWireInput')) $('simWireInput').value = '';
    if ($('simFeePayer')) $('simFeePayer').value = '';
    if ($('simOutput')) $('simOutput').hidden = true;
    showError('simError', '');
  });

  $('sendPreviewBtn')?.addEventListener('click', async () => {
    showError('sendError', '');
    const active = W.getActive();
    if (!active) return showError('sendError', 'Connect or create a wallet first.');
    const rawTo = $('sendTo').value.trim();
    let to = rawTo;
    if (rawTo.toLowerCase().endsWith('.pq')) {
      let resolved = state.nameResolve.input === rawTo ? state.nameResolve.result : null;
      if (!resolved || state.nameResolve.error) resolved = await resolvePqRecipient(rawTo);
      if (!resolved || resolved.available || !isValidAddress(resolved.target)) {
        return showError('sendError', `Could not resolve ${rawTo} to a valid PQSOL address.`);
      }
      to = resolved.target;
    }
    if (!isValidAddress(to)) return showError('sendError', 'Enter a valid PQSOL recipient address or .pq name.');
    const lamports = parseUnits($('sendAmount').value, 9);
    if (lamports === null || lamports <= 0n) return showError('sendError', 'Enter a valid amount greater than zero.');
    const btn = $('sendPreviewBtn');
    btn.disabled = true;
    btn.textContent = 'Building…';
    try {
      const { tx } = await Edge.buildSystemTransferTx({ from: active.address, to, lamports });
      let wireBytes;
      if (active.isPostQuantum && window.EdgePQ && typeof window.EdgePQ.compileV2Message === 'function') {
        const blockhashBytes = Edge.base58Decode(tx.recentBlockhash);
        const compiled = window.EdgePQ.compileV2Message({
          feePayer: active.address,
          recentBlockhash: blockhashBytes,
          instructions: tx.instructions.map((ix) => ({
            programId: ix.programId.toBase58(),
            keys: ix.keys.map((k) => ({
              pubkey: k.pubkey.toBase58(),
              isSigner: Boolean(k.isSigner),
              isWritable: Boolean(k.isWritable),
            })),
            data: Edge.toUint8Array(ix.data) || new Uint8Array(0),
          })),
        });
        const typedSig = new Uint8Array(ML_DSA_44_TYPED_SIG_BYTES);
        typedSig[0] = 1; // SCHEME_ML_DSA_44 placeholder [1, bump, 1312-byte pk, 2420-byte sig]
        wireBytes = new Uint8Array(compiled.messageBytes.length + typedSig.length);
        wireBytes.set(compiled.messageBytes, 0);
        wireBytes.set(typedSig, compiled.messageBytes.length);
      } else {
        wireBytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      }
      const wireBase64 = Edge.bytesToBase64(wireBytes);
      if ($('simWireInput')) $('simWireInput').value = wireBase64;
      if ($('simFeePayer')) $('simFeePayer').value = active.address;
      $('simSection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      await runSimulation(wireBase64, active.address);
    } catch (err) {
      showError('sendError', err?.message || 'Could not build preview transaction.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Preview tx';
    }
  });

  $('refreshPortfolioBtn')?.addEventListener('click', () => refreshPortfolio());

  /* ---------- window.pqsol SDK & HD Spec ---------- */
  async function loadHdSpec() {
    try {
      const spec = await apiGet('/api/wallet/hd-spec');
      state.hdSpec = spec;
      if ($('hdStandard')) $('hdStandard').textContent = spec.standard || 'PQSOL HD ML-DSA-44';
      if ($('hdDomain')) $('hdDomain').textContent = `Domain separator: ${spec.domainSeparator || '—'}`;
      if ($('hdPathTemplate')) $('hdPathTemplate').textContent = spec.pathTemplate || "m/759'/501'/{accountIndex}'";
      if ($('hdMigrationPath')) {
        $('hdMigrationPath').textContent = `Ed25519 companion: ${spec.migrationCompanion?.pathTemplate || "m/44'/501'/{accountIndex}'/0'"}`;
      }
      if ($('hdKeySizes') && spec.keySizes) {
        const ks = spec.keySizes;
        $('hdKeySizes').textContent = `pk ${ks.publicKeyBytes}B · sig ${ks.signatureBytes}B · typed ${ks.typedSignatureBytes}B`;
      }
    } catch {
      if ($('hdStandard')) $('hdStandard').textContent = 'Unavailable';
    }
  }

  $('copySdkSnippet')?.addEventListener('click', async () => {
    const snippet = '<script src="https://pqsol.xyz/api/wallet/provider-sdk.js"></script>';
    await Edge.copyText(snippet);
    Edge.toast('SDK script tag copied', 'success');
  });

  $('copySdkUsage')?.addEventListener('click', async () => {
    const snippet = $('sdkUsageCode')?.textContent || '';
    if (snippet) await Edge.copyText(snippet);
    Edge.toast('SDK usage snippet copied', 'success');
  });

  /* ---------- boot ---------- */
  window.addEventListener('edgewallet:change', () => {
    render();
    refreshPortfolio();
    refreshStake();
  });

  (async () => {
    try {
      await W.ready();
    } catch {}
    render();
    refreshAccount();
    refreshStake();
    loadHdSpec();
  })();
})();
