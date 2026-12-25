/* Wallet page: self-custody manager, Wallet Standard connect, balances, SPL tokens, send $PQSOL, activity. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { fmt, escapeHtml, copyPill, apiGet, parseUnits, unitsToDecimalString, isValidAddress, addressLink, txLink } = Edge;
  const $ = (id) => document.getElementById(id);
  const state = { busy: false, address: '', balanceLamports: null, tokens: [], signatures: [], pendingBackup: null, rawVisible: false, createScheme: 'ml-dsa-44', nameResolve: { input: '', seq: 0, result: null, error: '' } };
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
  }

  function render() {
    renderSelf();
    renderExternal();
    renderAccountHeader();
    renderTokens();
    renderActivity();
    updateSwapWalletNote();
    const cw = document.querySelector('.cw');
    if (cw) {
      const active = W.getActive();
      cw.classList.toggle('is-active', Boolean(active && active.address));
    }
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

  /* ---------- send ---------- */
  $('sendMax').addEventListener('click', () => {
    if (state.balanceLamports === null) return;
    const fee = 5000n;
    const max = state.balanceLamports > fee ? state.balanceLamports - fee : 0n;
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
    if (state.balanceLamports !== null && state.balanceLamports - lamports < 5000n && lamports === state.balanceLamports) {
      return showError('sendError', 'Leave a small amount of $PQSOL for the transaction fee (~0.000005 PQSOL).');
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

  /* ---------- boot ---------- */
  window.addEventListener('edgewallet:change', () => {
    render();
  });

  (async () => {
    try {
      await W.ready();
    } catch {}
    render();
    refreshAccount();
  })();
})();
