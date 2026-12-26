/* Wallet page: self-custody manager, Wallet Standard connect, balances, SPL tokens, send $PQSOL, activity. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const { fmt, escapeHtml, copyPill, apiGet, apiPost, parseUnits, unitsToDecimalString, isValidAddress, addressLink, txLink } = Edge;
  const $ = (id) => document.getElementById(id);
  const state = { busy: false, address: '', balanceLamports: null, tokens: [], signatures: [], pendingBackup: null, pendingMnemonic: '', rawVisible: false, createScheme: 'ml-dsa-44', nameResolve: { input: '', seq: 0, result: null, error: '' }, portfolio: null, stPqsolMint: '', hdSpec: null, swap: { side: 'buy', markets: [], config: null, ammProgramId: '', quote: null }, activity: { type: 'all', items: [], loaded: false } };
  let nameResolveTimer = null;
  const SCHEME_NOTES = {
    'ml-dsa-44': 'Post-quantum ML-DSA-44 key (recommended).',
    ed25519: 'Standard Ed25519 key for classic Solana compatibility.',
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
      $('backupTitle').textContent = state.pendingMnemonic
        ? 'Back up your 12-word phrase & seed now'
        : pq
          ? 'Back up your ML-DSA-44 seed now'
          : 'Back up your secret key now';
      $('backupHint').textContent = pq
        ? 'Write down your 12-word recovery phrase and 32-byte ML-DSA-44 seed offline. Anyone with them controls your funds. PQSOL never receives them.'
        : 'This raw keypair is shown only when created or imported. Store it offline. Anyone with it controls your funds. PQSOL never receives it.';
      $('downloadKeypairJson').textContent = pq ? 'Download seed JSON' : 'Download keypair JSON';
      const wrap = $('mnemonicBackupWrap');
      const grid = $('mnemonicGrid');
      if (wrap && grid) {
        if (state.pendingMnemonic) {
          wrap.hidden = false;
          grid.innerHTML = state.pendingMnemonic
            .split(/\s+/)
            .map((w, i) => `<div class="pw-mnemonic-word"><span>${i + 1}</span><b>${escapeHtml(w)}</b></div>`)
            .join('');
        } else {
          wrap.hidden = true;
          grid.innerHTML = '';
        }
      }
    }
    renderHdSwitcher();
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

  /* ---------- 12-word HD recovery phrase + multi-account switcher ---------- */
  const HD_STORAGE_KEY = 'pqsol:hd-accounts:v1';
  const CONTACTS_STORAGE_KEY = 'pqsol:address-book:v1';
  // Deterministic 256-word curated English wordlist (1 byte = 1 word; 11 entropy bytes + 1 SHA-256 checksum byte = 12 words)
  const HD_WORDS = (
    'able acid aged also arch area atom auto away axis baby back bald ball band bank bark barn base bath beam bear beat bell ' +
    'belt bend best bike bind bird bite blow blue blur boat body bold bolt bond bone book boot born both bowl brow bulb bulk ' +
    'busy cafe cage cake calm came camp cane cape card care cart case cash cast cave cell chef chin chip city clam clap clay ' +
    'clip club clue coal coat code coil coin cold comb come cone cook cool copy cord core cork corn cost cozy crew crop crow ' +
    'cube cure curl cute dame damp dare dark dart dash data date dawn days dead deaf deal dear debt deck deep deer desk dial ' +
    'dice diet dime dine dirt dish disk dock does dome done door dose dove down drag draw drop drum duck duel dull dumb dump ' +
    'dune dusk dust duty each earn ease east easy echo edge edit eggs else emit envy epic even ever evil exam exit eyes face ' +
    'fact fade fail fair fake fall fame fang farm fast fate fear feat feed feel feet fell felt fern fest file fill film find ' +
    'fine fire firm fish fist five flag flap flat flaw flee flew flex flip flow foam foil fold folk fond font food fool foot ' +
    'ford fork form fort foul four free frog from fuel full fume fund fuse gain gale game gang gasp gate gave gaze gear gene ' +
    'gift gilt girl give glad glow glue goal goat goes gold golf gone good gown grab'
  ).split(/\s+/);
  const HD_WORD_MAP = Object.create(null);
  for (let i = 0; i < HD_WORDS.length; i += 1) HD_WORD_MAP[HD_WORDS[i]] = i;

  function bytesToHexLocal(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function generateMnemonic12() {
    const raw = new Uint8Array(12);
    crypto.getRandomValues(raw.subarray(0, 11));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw.subarray(0, 11)));
    raw[11] = digest[0];
    return Array.from(raw, (b) => HD_WORDS[b]).join(' ');
  }

  function isMnemonicCandidate(text) {
    const words = String(text || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    return words.length === 12 && words.every((w) => Object.prototype.hasOwnProperty.call(HD_WORD_MAP, w));
  }

  async function validateMnemonic12(phrase) {
    const words = String(phrase || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length !== 12) return { ok: false, error: 'Recovery phrase must be 12 words.' };
    const bytes = new Uint8Array(12);
    for (let i = 0; i < 12; i += 1) {
      const idx = HD_WORD_MAP[words[i]];
      if (idx === undefined) return { ok: false, error: `Unknown recovery word "${words[i]}".` };
      bytes[i] = idx;
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.subarray(0, 11)));
    if (bytes[11] !== digest[0]) return { ok: false, error: 'Recovery phrase checksum did not match — check word order.' };
    return { ok: true, normalized: words.join(' ') };
  }

  async function deriveHdSeedHex(phrase, accountIndex = 0) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey('raw', enc.encode(phrase.trim().toLowerCase()), 'PBKDF2', false, ['deriveBits']);
    const masterSeed64 = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt: enc.encode('mnemonic'), iterations: 2048, hash: 'SHA-512' },
        baseKey,
        512
      )
    );
    const domain = enc.encode(`pqsol:mldsa44:m/759'/501'/${Number(accountIndex)}'`);
    const buf = new Uint8Array(domain.length + masterSeed64.length);
    buf.set(domain, 0);
    buf.set(masterSeed64, domain.length);
    const childSeed32 = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return bytesToHexLocal(childSeed32);
  }

  function loadHdAccounts() {
    try {
      const raw = localStorage.getItem(HD_STORAGE_KEY);
      if (!raw) return { version: 1, activeIndex: 0, accounts: [] };
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.accounts)) return { version: 1, activeIndex: 0, accounts: [] };
      return parsed;
    } catch {
      return { version: 1, activeIndex: 0, accounts: [] };
    }
  }

  function saveHdAccounts(store) {
    try {
      localStorage.setItem(HD_STORAGE_KEY, JSON.stringify(store));
    } catch {}
  }

  function recordHdAccount(index, address) {
    const store = loadHdAccounts();
    const path = `m/759'/501'/${index}'`;
    const existing = store.accounts.find((a) => a.index === index);
    if (existing) {
      existing.address = address;
      existing.path = path;
    } else {
      store.accounts.push({ index, label: `Account ${index + 1}`, path, address });
      store.accounts.sort((a, b) => a.index - b.index);
    }
    store.activeIndex = index;
    saveHdAccounts(store);
  }

  function renderHdSwitcher() {
    const sel = $('hdAccountSelect');
    const addBtn = $('hdAddAccountBtn');
    const self = W.getSelf();
    if (!sel || !addBtn) return;
    if (!self.exists || !self.isPostQuantum) {
      sel.hidden = true;
      addBtn.hidden = true;
      return;
    }
    const store = loadHdAccounts();
    if (!store.accounts.length) {
      recordHdAccount(0, self.address);
    }
    const refreshed = loadHdAccounts();
    sel.hidden = false;
    addBtn.hidden = false;
    sel.innerHTML = refreshed.accounts
      .map((a) => `<option value="${a.index}">${escapeHtml(a.label)} · ${escapeHtml(Edge.shortAddr(a.address, 4, 4))}</option>`)
      .join('');
    sel.value = String(refreshed.activeIndex ?? 0);
  }

  $('hdAccountSelect')?.addEventListener('change', () => {
    const idx = Number($('hdAccountSelect').value);
    const store = loadHdAccounts();
    const acct = store.accounts.find((a) => a.index === idx);
    if (!acct) return;
    store.activeIndex = idx;
    saveHdAccounts(store);
    if (acct.address !== W.getSelf().address) {
      // Prompt to derive/unlock selected index via the HD panel.
      if ($('hdAddPanel')) $('hdAddPanel').hidden = false;
      if ($('hdAddMnemonic') && state.pendingMnemonic) $('hdAddMnemonic').value = state.pendingMnemonic;
      showError('hdAddError', `Enter your 12-word recovery phrase and passphrase to switch active vault to ${acct.label} (${acct.path}).`);
    }
  });

  $('hdAddAccountBtn')?.addEventListener('click', () => {
    const panel = $('hdAddPanel');
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden && state.pendingMnemonic && $('hdAddMnemonic')) {
      $('hdAddMnemonic').value = state.pendingMnemonic;
    }
    showError('hdAddError', '');
  });

  $('hdAddCancel')?.addEventListener('click', () => {
    if ($('hdAddPanel')) $('hdAddPanel').hidden = true;
  });

  $('hdAddForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('hdAddError', '');
    const phraseInput = $('hdAddMnemonic')?.value || '';
    const pass = $('hdAddPass')?.value || '';
    if (pass.length < W.PASS_MIN) return showError('hdAddError', `Passphrase must be at least ${W.PASS_MIN} characters.`);
    const check = await validateMnemonic12(phraseInput);
    if (!check.ok) return showError('hdAddError', check.error);
    const store = loadHdAccounts();
    const nextIdx = store.accounts.length ? Math.max(...store.accounts.map((a) => a.index)) + 1 : 1;
    const btn = $('hdAddSubmit');
    btn.disabled = true;
    btn.textContent = 'Deriving…';
    try {
      const seedHex = await deriveHdSeedHex(check.normalized, nextIdx);
      const backup = await W.importSelf(`ml-dsa-44:${seedHex}`, pass, { scheme: 'ml-dsa-44' });
      recordHdAccount(nextIdx, backup.address);
      state.pendingMnemonic = check.normalized;
      state.pendingBackup = backup;
      if ($('hdAddPanel')) $('hdAddPanel').hidden = true;
      if ($('hdAddPass')) $('hdAddPass').value = '';
      Edge.toast(`Switched to Account ${nextIdx + 1} (m/759'/501'/${nextIdx}')`, 'success');
      render();
      refreshAccount();
    } catch (err) {
      showError('hdAddError', err?.message || 'Could not derive HD account.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Derive & Switch';
    }
  });

  $('copyMnemonicBtn')?.addEventListener('click', async () => {
    if (!state.pendingMnemonic) return;
    await Edge.copyText(state.pendingMnemonic);
    Edge.toast('12-word recovery phrase copied', 'success');
  });

  $('createForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('createError', '');
    const pass = $('createPass').value;
    const pass2 = $('createPass2').value;
    if (pass.length < W.PASS_MIN) return showError('createError', `Passphrase must be at least ${W.PASS_MIN} characters.`);
    if (pass !== pass2) return showError('createError', 'Passphrases do not match.');
    const btn = $('createSubmit');
    btn.disabled = true;
    btn.textContent = state.createScheme === 'ml-dsa-44' ? 'Deriving 12-word ML-DSA-44 vault…' : 'Deriving key (600,000 iterations)…';
    try {
      let backup;
      if (state.createScheme === 'ml-dsa-44') {
        const phrase = await generateMnemonic12();
        const seedHex = await deriveHdSeedHex(phrase, 0);
        backup = await W.importSelf(`ml-dsa-44:${seedHex}`, pass, { scheme: 'ml-dsa-44' });
        state.pendingMnemonic = phrase;
        recordHdAccount(0, backup.address);
      } else {
        backup = await W.createSelf(pass, { scheme: state.createScheme });
        state.pendingMnemonic = '';
      }
      state.pendingBackup = backup;
      state.rawVisible = false;
      $('createPass').value = '';
      $('createPass2').value = '';
      showPanel('');
      showAlert(
        state.pendingMnemonic
          ? 'ML-DSA-44 wallet created! Write down your 12-word recovery phrase and seed backup now.'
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
      const rawInput = ($('importSecret').value || '').trim();
      let backup;
      if (isMnemonicCandidate(rawInput)) {
        const check = await validateMnemonic12(rawInput);
        if (!check.ok) throw new Error(check.error);
        const seedHex = await deriveHdSeedHex(check.normalized, 0);
        backup = await W.importSelf(`ml-dsa-44:${seedHex}`, pass, { scheme: 'ml-dsa-44' });
        state.pendingMnemonic = check.normalized;
        recordHdAccount(0, backup.address);
      } else {
        const scheme = $('importScheme')?.value || 'auto';
        backup = await W.importSelf(rawInput, pass, { scheme });
        state.pendingMnemonic = '';
        if (isBackupPq(backup)) recordHdAccount(0, backup.address);
      }
      state.pendingBackup = backup;
      state.rawVisible = false;
      $('importSecret').value = '';
      $('importPass').value = '';
      showPanel('');
      showAlert(
        state.pendingMnemonic
          ? '12-word ML-DSA-44 phrase imported and encrypted locally.'
          : isBackupPq(backup)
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
    state.pendingMnemonic = '';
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

  /* ---------- In-Wallet Swap Tab ---------- */
  function selectedSwapMarket() {
    const mint = $('swapMarketSelect')?.value || '';
    return state.swap.markets.find((m) => m.mint === mint) || null;
  }

  function setSwapSide(side) {
    state.swap.side = side === 'sell' ? 'sell' : 'buy';
    const isBuy = state.swap.side === 'buy';
    $('swapSideBuy')?.classList.toggle('is-active', isBuy);
    $('swapSideBuy')?.setAttribute('aria-selected', isBuy ? 'true' : 'false');
    $('swapSideSell')?.classList.toggle('is-active', !isBuy);
    $('swapSideSell')?.setAttribute('aria-selected', !isBuy ? 'true' : 'false');
    const m = selectedSwapMarket();
    if ($('swapUnitLabel')) $('swapUnitLabel').textContent = isBuy ? 'PQSOL' : m?.symbol || 'TOKEN';
    updateSwapQuote();
  }

  async function loadSwapMarkets() {
    const sel = $('swapMarketSelect');
    if (!sel) return;
    try {
      const data = await apiGet('/api/markets');
      state.swap.config = data?.config || null;
      state.swap.ammProgramId = data?.config?.ammProgramId || data?.ammProgramId || '';
      state.swap.markets = Array.isArray(data?.markets) ? data.markets : [];
      if (!state.swap.markets.length) {
        sel.innerHTML = '<option value="">No AMM markets found</option>';
        return;
      }
      const prev = sel.value;
      sel.innerHTML = state.swap.markets
        .map((m) => `<option value="${escapeHtml(m.mint)}">${escapeHtml(m.symbol || 'TOKEN')} · ${escapeHtml(m.name || Edge.shortAddr(m.mint, 4, 4))}${m.graduated ? ' (AMM)' : ''}</option>`)
        .join('');
      if (prev && state.swap.markets.some((m) => m.mint === prev)) sel.value = prev;
      updateSwapQuote();
    } catch {
      sel.innerHTML = '<option value="">Markets unavailable</option>';
    }
  }

  function updateSwapQuote() {
    const m = selectedSwapMarket();
    const isBuy = state.swap.side === 'buy';
    if ($('swapUnitLabel')) $('swapUnitLabel').textContent = isBuy ? 'PQSOL' : m?.symbol || 'TOKEN';
    const rawAmt = $('swapAmount')?.value || '';
    const dec = isBuy ? 9 : Number(m?.decimals ?? 6);
    const outDec = isBuy ? Number(m?.decimals ?? 6) : 9;
    const amt = parseUnits(rawAmt, dec);
    if (!m || amt === null || amt <= 0n) {
      state.swap.quote = null;
      if ($('swapQuoteOut')) $('swapQuoteOut').textContent = '—';
      if ($('swapQuoteMin')) $('swapQuoteMin').textContent = '—';
      if ($('swapQuoteFee')) $('swapQuoteFee').textContent = '—';
      if ($('swapQuotePrice')) $('swapQuotePrice').textContent = m && Edge.poolSpotPrice ? `${fmt.edge(Edge.poolSpotPrice(m))} PQSOL` : '—';
      return;
    }
    const pool = Edge.poolFromApiMarket ? Edge.poolFromApiMarket(m) : m;
    const cfg = state.swap.config || {};
    const q = isBuy ? Edge.quoteBuy(amt, pool, cfg) : Edge.quoteSell(amt, pool, cfg);
    state.swap.quote = q;
    const slipBps = BigInt(Number($('swapSlippage')?.value || 100));
    const outRaw = isBuy ? q.tokensOut : q.edgeOut;
    const minRaw = (outRaw * (10_000n - slipBps)) / 10_000n;
    const outSym = isBuy ? m.symbol || 'TOKEN' : 'PQSOL';
    if ($('swapQuoteOut')) $('swapQuoteOut').textContent = `${fmt.units(outRaw, outDec, { maxFrac: 6 })} ${outSym}`;
    if ($('swapQuoteMin')) $('swapQuoteMin').textContent = `${fmt.units(minRaw, outDec, { maxFrac: 6 })} ${outSym}`;
    if ($('swapQuoteFee')) $('swapQuoteFee').textContent = `${fmt.units(q.fee ?? 0n, 9, { maxFrac: 6 })} PQSOL`;
    if ($('swapQuotePrice') && Edge.poolSpotPrice) $('swapQuotePrice').textContent = `${fmt.edge(Edge.poolSpotPrice(pool))} PQSOL`;
  }

  $('swapSideBuy')?.addEventListener('click', () => setSwapSide('buy'));
  $('swapSideSell')?.addEventListener('click', () => setSwapSide('sell'));
  $('swapMarketSelect')?.addEventListener('change', updateSwapQuote);
  $('swapAmount')?.addEventListener('input', updateSwapQuote);
  $('swapSlippage')?.addEventListener('change', updateSwapQuote);
  $('refreshMarketsBtn')?.addEventListener('click', loadSwapMarkets);
  $('swapMaxBtn')?.addEventListener('click', () => {
    const m = selectedSwapMarket();
    if (state.swap.side === 'buy') {
      if (state.balanceLamports === null) return;
      const max = state.balanceLamports > SEND_RESERVE_LAMPORTS ? state.balanceLamports - SEND_RESERVE_LAMPORTS : 0n;
      if ($('swapAmount')) $('swapAmount').value = unitsToDecimalString(max, 9);
    } else if (m) {
      const tok = state.tokens.find((t) => t.mint === m.mint);
      if (tok && $('swapAmount')) $('swapAmount').value = tok.amountRaw ? unitsToDecimalString(tok.amountRaw, Number(m.decimals ?? 6)) : '';
    }
    updateSwapQuote();
  });

  $('walletSwapForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('swapError', '');
    if ($('swapResult')) $('swapResult').hidden = true;
    const active = W.getActive();
    if (!active) return showError('swapError', 'Connect or create a wallet first.');
    const m = selectedSwapMarket();
    if (!m) return showError('swapError', 'Select a market to swap.');
    const ammProgramId = m.ammProgramId || state.swap.ammProgramId;
    if (!isValidAddress(ammProgramId)) return showError('swapError', 'AMM program ID unavailable.');
    const isBuy = state.swap.side === 'buy';
    const dec = isBuy ? 9 : Number(m.decimals ?? 6);
    const amount = parseUnits($('swapAmount')?.value || '', dec);
    if (amount === null || amount <= 0n) return showError('swapError', 'Enter a valid swap amount.');
    updateSwapQuote();
    const slipBps = BigInt(Number($('swapSlippage')?.value || 100));
    const outRaw = isBuy ? state.swap.quote?.tokensOut ?? 0n : state.swap.quote?.edgeOut ?? 0n;
    const minOut = (outRaw * (10_000n - slipBps)) / 10_000n;
    const btn = $('swapSubmit');
    btn.disabled = true;
    btn.textContent = 'Building swap…';
    try {
      const { tx } = await Edge.buildSwapTx({
        side: state.swap.side,
        mint: m.mint,
        amount,
        minOut,
        owner: active.address,
        ammProgramId,
        poolPda: m.poolPda,
        edgeVaultPda: m.edgeVaultPda,
        tokenVaultPda: m.tokenVaultPda,
        burnSinkPda: state.swap.config?.burnSinkPda,
        treasuryPda: state.swap.config?.treasuryPda,
        creator: m.creator,
        creatorFeeBps: m.creatorFeeBps,
      });
      btn.textContent = 'Waiting for signature…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      if ($('swapResult')) {
        $('swapResult').hidden = false;
        $('swapResult').className = 'result-box success';
        $('swapResult').innerHTML = `<b>Swap submitted (${escapeHtml(state.swap.side.toUpperCase())} ${escapeHtml(m.symbol || '')})</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`;
      }
      if ($('swapAmount')) $('swapAmount').value = '';
      Edge.toast('Swap confirmed', 'success');
      Edge.refreshHeaderBalance();
      await refreshAccount();
    } catch (err) {
      showError('swapError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Swap failed.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Swap';
    }
  });

  /* ---------- Saved Address Book ---------- */
  function loadContacts() {
    try {
      const raw = localStorage.getItem(CONTACTS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveContacts(list) {
    try {
      localStorage.setItem(CONTACTS_STORAGE_KEY, JSON.stringify(list));
    } catch {}
  }

  function renderContacts() {
    const host = $('contactsList');
    if (!host) return;
    const list = loadContacts();
    if (!list.length) {
      host.innerHTML = '<div class="empty">No saved contacts yet. Add a Base58 address or .pq handle above for 1-click sends.</div>';
      return;
    }
    host.innerHTML = list
      .map(
        (c, i) => `<div class="pw-contact-row">
          <div style="min-width:0;flex:1">
            <strong style="display:block;color:#1c1829;font-size:14px">${escapeHtml(c.label)}</strong>
            <div style="margin-top:4px">${copyPill(c.address, { short: !c.address.toLowerCase().endsWith('.pq'), mono: true, title: 'Copy contact address' })}</div>
          </div>
          <div class="actions tight">
            <button type="button" class="button button-primary btn-sm" data-contact-send="${i}">Send</button>
            <button type="button" class="button btn-ghost btn-sm" data-contact-del="${i}">Delete</button>
          </div>
        </div>`
      )
      .join('');
    host.querySelectorAll('[data-contact-send]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const contact = loadContacts()[Number(btn.dataset.contactSend)];
        if (!contact) return;
        const homeTabBtn = document.querySelector('[data-app-tabs] [data-tab="wallet"]');
        homeTabBtn?.click();
        if ($('sendTo')) {
          $('sendTo').value = contact.address;
          resolvePqRecipient(contact.address);
          $('sendSection')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });
    host.querySelectorAll('[data-contact-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = loadContacts();
        next.splice(Number(btn.dataset.contactDel), 1);
        saveContacts(next);
        renderContacts();
      });
    });
  }

  $('contactForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    showError('contactError', '');
    const label = ($('contactLabel')?.value || '').trim();
    const address = ($('contactAddress')?.value || '').trim();
    if (!label) return showError('contactError', 'Enter a contact label.');
    const isPq = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.pq$/i.test(address) && !address.includes('--');
    if (!isPq && !isValidAddress(address)) return showError('contactError', 'Enter a valid Base58 PQSOL address or .pq handle.');
    const list = loadContacts();
    list.push({ label, address });
    saveContacts(list);
    if ($('contactLabel')) $('contactLabel').value = '';
    if ($('contactAddress')) $('contactAddress').value = '';
    Edge.toast('Contact saved', 'success');
    renderContacts();
  });

  /* ---------- Parsed Activity Tab ---------- */
  async function refreshActivityTab() {
    const host = $('activityTabList');
    const csvLink = $('activityCsvLink');
    const active = W.getActive();
    if (!host) return;
    if (!active || !active.address) {
      host.innerHTML = '<div class="empty">Connect a wallet to load parsed activity.</div>';
      if (csvLink) csvLink.href = '/explorer';
      return;
    }
    const type = $('activityTypeSelect')?.value || 'all';
    if (csvLink) csvLink.href = `/api/pq/address-activity/${encodeURIComponent(active.address)}?format=csv&type=${encodeURIComponent(type)}`;
    host.innerHTML = '<div class="loading">Loading parsed activity…</div>';
    try {
      const res = await apiGet(`/api/pq/address-activity/${encodeURIComponent(active.address)}?limit=25&type=${encodeURIComponent(type)}`);
      const items = Array.isArray(res?.activity) ? res.activity : [];
      if (!items.length) {
        host.innerHTML = '<div class="empty">No parsed activity found for this address yet.</div>';
        return;
      }
      host.innerHTML = `<table class="table" style="min-width:0">
        <thead><tr><th>Type</th><th>Signature</th><th>Counterparty</th><th class="num">Amount</th><th class="num">Fee</th><th>Status</th></tr></thead>
        <tbody>${items
          .map((it) => {
            const sig = it.signature || '';
            const amtText = it.amountEdge && it.amountEdge !== '0'
              ? `${fmt.units(Edge.toBigIntInteger(it.amountEdge) ?? 0n, 9, { maxFrac: 4 })} PQSOL`
              : '—';
            const feeText = it.fee && it.fee !== '0'
              ? `${fmt.units(Edge.toBigIntInteger(it.fee) ?? 0n, 9, { maxFrac: 6 })}`
              : '—';
            const cp = it.counterpartyHandle
              ? `<span class="mono">${escapeHtml(it.counterpartyHandle)}</span>`
              : it.counterparty
                ? copyPill(it.counterparty, { short: true, mono: true })
                : '—';
            return `<tr>
              <td><span class="badge ${it.type === 'defi' ? 'badge-pq' : 'badge-neutral'}">${escapeHtml(String(it.side || it.type || 'tx').toUpperCase())}</span></td>
              <td><a href="${txLink(sig)}" class="mono">${escapeHtml(fmt.shortSig(sig, 6, 6))}</a></td>
              <td>${cp}</td>
              <td class="num">${escapeHtml(amtText)}</td>
              <td class="num">${escapeHtml(feeText)}</td>
              <td><span class="badge ${it.status === 'success' ? 'badge-soft-mint' : 'badge-danger'}">${escapeHtml(String(it.status || 'ok'))}</span></td>
            </tr>`;
          })
          .join('')}</tbody>
      </table>`;
    } catch (err) {
      host.innerHTML = `<div class="empty">${escapeHtml(err?.message || 'Could not load activity.')}</div>`;
    }
  }

  $('activityTypeSelect')?.addEventListener('change', refreshActivityTab);
  $('refreshActivityTabBtn')?.addEventListener('click', refreshActivityTab);

  /* ---------- Interactive dApp Sign Approval Modal (window.__pqsolBridge) ---------- */
  function openDappApprovalModal({ kind, origin, wireBase64, messageText }) {
    const dialog = $('dappApprovalModal');
    if (!dialog) return Promise.reject(new Error('Approval dialog unavailable.'));
    if ($('dappApprovalKind')) $('dappApprovalKind').textContent = kind;
    if ($('dappApprovalOrigin')) $('dappApprovalOrigin').textContent = origin || 'Connected dApp requested your signature.';
    showError('dappApprovalError', '');
    const previewEl = $('dappApprovalPreview');
    if (previewEl) {
      if (kind === 'Message') {
        previewEl.innerHTML = `<div class="pw-code-box" style="max-height:180px;overflow:auto"><code>${escapeHtml(messageText || '')}</code></div>`;
      } else {
        previewEl.innerHTML = '<div class="loading">Running pre-sign balance-diff simulation…</div>';
        apiPost('/api/wallet/simulate-preview', { wireBase64, feePayer: W.getActive()?.address || undefined })
          .then((res) => {
            const changes = Array.isArray(res.balanceChanges) ? res.balanceChanges : [];
            const warns = Array.isArray(res.warnings) ? res.warnings : [];
            previewEl.innerHTML = `
              <div class="pw-sim-metrics" style="grid-template-columns:repeat(3,minmax(0,1fr))">
                <div class="pw-kpi"><span>Status</span><b>${res.ok ? 'OK' : 'Failed'}</b></div>
                <div class="pw-kpi"><span>Wire Size</span><b>${fmt.num(res.wireBytes)} B</b></div>
                <div class="pw-kpi"><span>Compute</span><b>${fmt.num(res.computeUnits ?? 0)} CU</b></div>
              </div>
              <div class="pw-sim-warnings ${warns.length ? '' : 'is-clean'}">${warns.length ? warns.map((w) => `<div>• ${escapeHtml(w)}</div>`).join('') : '<strong>No security warnings detected.</strong>'}</div>
              ${changes.length ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Account</th><th class="num">Delta</th></tr></thead><tbody>${changes.map((c) => { const d = formatSignedPqsolDelta(c.deltaLamports); return `<tr><td class="mono">${escapeHtml(Edge.shortAddr(c.address, 5, 5))}</td><td class="num ${d.cls}">${escapeHtml(d.text)}</td></tr>`; }).join('')}</tbody></table></div>` : ''}`;
          })
          .catch((err) => {
            previewEl.innerHTML = `<div class="pw-sim-warnings">Simulation preview unavailable: ${escapeHtml(err?.message || 'error')}</div>`;
          });
      }
    }

    return new Promise((resolve, reject) => {
      const approveBtn = $('dappApproveBtn');
      const rejectBtn = $('dappRejectBtn');
      const cleanup = () => {
        approveBtn?.removeEventListener('click', onApprove);
        rejectBtn?.removeEventListener('click', onReject);
        dialog.removeEventListener('cancel', onReject);
        if (dialog.open) dialog.close();
      };
      const onApprove = () => {
        cleanup();
        resolve(true);
      };
      const onReject = () => {
        cleanup();
        reject(new Error('User rejected the signature request.'));
      };
      approveBtn?.addEventListener('click', onApprove);
      rejectBtn?.addEventListener('click', onReject);
      dialog.addEventListener('cancel', onReject);
      dialog.showModal();
    });
  }

  function installPqsolBridge() {
    window.__pqsolBridge = {
      connect: async () => {
        const active = W.getActive();
        if (!active) throw new Error('Create or connect a Lattice Wallet first.');
        return { publicKey: active.address, accounts: [active.address] };
      },
      disconnect: async () => {},
      getAccounts: async () => {
        const active = W.getActive();
        return active ? [active.address] : [];
      },
      signTransaction: async (tx) => {
        const wireBase64 = typeof tx === 'string' ? tx : tx?.wireBase64 || '';
        await openDappApprovalModal({ kind: 'Transaction', origin: 'dApp signTransaction request', wireBase64 });
        return W.signAndSendEdgenet(tx, { confirm: false });
      },
      signAndSendTransaction: async (tx, opts = {}) => {
        const wireBase64 = typeof tx === 'string' ? tx : tx?.wireBase64 || '';
        await openDappApprovalModal({ kind: 'Transaction', origin: 'dApp signAndSendTransaction request', wireBase64 });
        return W.signAndSendEdgenet(tx, opts);
      },
      signMessage: async (message) => {
        const text = typeof message === 'string' ? message : new TextDecoder().decode(message || new Uint8Array());
        await openDappApprovalModal({ kind: 'Message', origin: 'dApp signMessage request', messageText: text });
        return W.signMessage(message);
      },
    };
  }

  $('testDappApprovalBtn')?.addEventListener('click', async () => {
    try {
      await openDappApprovalModal({
        kind: 'Message',
        origin: 'Lattice Wallet SDK Demo',
        messageText: 'Sign in to PQSOL dApp\nDomain: pqsol.xyz\nNonce: demo-12345',
      });
      Edge.toast('dApp request approved (demo)', 'success');
    } catch (err) {
      Edge.toast(err?.message || 'Rejected');
    }
  });

  /* ---------- boot ---------- */
  window.addEventListener('edgewallet:change', () => {
    render();
    refreshPortfolio();
    refreshActivityTab();
  });

  installPqsolBridge();

  (async () => {
    try {
      await W.ready();
    } catch {}
    render();
    renderContacts();
    refreshAccount();
    refreshActivityTab();
    loadSwapMarkets();
    loadHdSpec();
  })();
})();
