/* .pq Name Service (edge-names): search, register, manage owned names, live burn counter. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const {
    apiGet, apiPost, fmt, escapeHtml, copyPill, txLink, addressLink,
    isValidAddress, parseAddressBytes, loadSolanaWeb3, toast,
  } = Edge;
  const $ = (id) => document.getElementById(id);

  const SYSTEM_PROGRAM = '11111111111111111111111111111111';
  const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  const TAG_REGISTER = 1;
  const TAG_UPDATE_TARGET = 2;
  const TAG_TRANSFER_NAME = 3;
  const TAG_SET_REVERSE = 4;

  const state = {
    overview: null,
    loading: true,
    error: '',
    busy: false,
    search: { raw: '', result: null, loading: false, error: '' },
    selectedName: '',
    sdk: null,
  };
  let searchSeq = 0;

  function currentWallet() {
    try {
      return W.getActive?.() || null;
    } catch {
      return null;
    }
  }
  function walletAddress() {
    return currentWallet()?.address || '';
  }
  function normalizeLocal(raw) {
    if (typeof raw !== 'string') return null;
    let name = raw.trim().toLowerCase();
    if (name.endsWith('.pq')) name = name.slice(0, -3);
    if (!NAME_PATTERN.test(name) || name.includes('--')) return null;
    return name;
  }
  function setError(id, message) {
    const el = $(id);
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
  }
  function setResult(id, html, type = 'success') {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    el.className = `result-box ${type}`;
    el.innerHTML = html;
  }
  function hideResult(id) {
    const el = $(id);
    if (el) el.hidden = true;
  }
  function edgeAmount(value, maxFrac = 6) {
    if (value === null || value === undefined) return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return `${fmt.edge(n, { maxFrac })} $PQSOL`;
  }
  function burnSplit(overview) {
    const bps = Number.isFinite(Number(overview?.burnShareBps))
      ? Number(overview.burnShareBps)
      : 8000;
    const burnPct = bps / 100;
    const treasuryPct = 100 - burnPct;
    return {
      burnPct,
      treasuryPct,
      label: `${fmt.num(burnPct)}% permanently burned / ${fmt.num(treasuryPct)}% treasury`,
    };
  }

  async function ensureSdk() {
    if (state.sdk) return state.sdk;
    state.sdk = await loadSolanaWeb3();
    return state.sdk;
  }
  function derivePda(sdk, seeds) {
    return Edge.pdaWithSdk(sdk, state.overview.programId, seeds);
  }
  function encodeNameInstruction(tag, name, extraAddress) {
    const nameBytes = new TextEncoder().encode(name);
    const extra = extraAddress ? parseAddressBytes(extraAddress) : null;
    const data = new Uint8Array(2 + nameBytes.length + (extra ? 32 : 0));
    data[0] = tag;
    data[1] = nameBytes.length;
    data.set(nameBytes, 2);
    if (extra) data.set(extra, 2 + nameBytes.length);
    return data;
  }
  function makeIx(sdk, programId, accounts, data) {
    return new sdk.TransactionInstruction({
      programId: new sdk.PublicKey(programId),
      keys: accounts.map(([pubkey, isSigner, isWritable]) => ({
        pubkey: new sdk.PublicKey(pubkey),
        isSigner: Boolean(isSigner),
        isWritable: Boolean(isWritable),
      })),
      data,
    });
  }
  async function buildTx(sdk, feePayer, instructions) {
    const tx = new sdk.Transaction();
    tx.feePayer = new sdk.PublicKey(feePayer);
    tx.recentBlockhash = await Edge.latestBlockhash();
    for (const ix of instructions) tx.add(ix);
    return tx;
  }

  /* ---------------- rendering ---------------- */

  function renderWalletState() {
    const active = currentWallet();
    const addr = active?.address || '';
    const host = $('namesWallet');
    if (host) {
      if (addr) {
        host.innerHTML = `${copyPill(addr, { short: true, mono: true, title: 'Copy wallet address' })}${active?.type === 'self' ? ' <span class="badge badge-pq">ML-DSA-44 · PQ</span>' : ''}`;
      } else {
        host.textContent = 'No wallet connected. Create or connect one on the Wallet page.';
      }
    }
    const targetInput = $('registerTarget');
    if (targetInput && targetInput.dataset.touched !== '1') {
      targetInput.value = addr;
    }
  }

  function renderStats() {
    const o = state.overview;
    $('statTotal').textContent = o ? fmt.num(o.totalRegistered) : '—';
    $('statBurned').textContent = o ? edgeAmount(o.totalBurnedEdge, 6) : '—';
    $('statBaseFee').textContent = o?.online ? edgeAmount(o.baseFeeEdge, 9) : '—';
    $('statShortFee').textContent = o?.online ? edgeAmount(o.shortFeeEdge, 9) : '—';

    const split = burnSplit(o);
    $('sideTotalBurned').textContent = o ? edgeAmount(o.totalBurnedEdge, 6) : '—';
    $('burnSplitNote').textContent = split.label;
    $('sideTotalRegistered').textContent = o ? fmt.num(o.totalRegistered) : '—';
    $('sideBurnShare').textContent = o?.online
      ? `${fmt.num(split.burnPct)}% burned / ${fmt.num(split.treasuryPct)}% treasury`
      : '—';
    $('sideBaseFee').textContent = o?.online ? edgeAmount(o.baseFeeEdge, 9) : '—';
    $('sideShortFee').textContent = o?.online ? edgeAmount(o.shortFeeEdge, 9) : '—';
    $('sideBurnSink').innerHTML = isValidAddress(o?.burnSinkPda)
      ? copyPill(o.burnSinkPda, { short: true, mono: true, title: 'Copy burn sink' })
      : '—';
    $('sideTreasury').innerHTML = isValidAddress(o?.treasuryPda)
      ? copyPill(o.treasuryPda, { short: true, mono: true, title: 'Copy treasury' })
      : '—';
    $('sideConfigPda').innerHTML = isValidAddress(o?.configPda)
      ? copyPill(o.configPda, { short: true, mono: true, title: 'Copy names config PDA' })
      : '—';
    $('sideProgram').innerHTML = isValidAddress(o?.programId)
      ? copyPill(o.programId, { short: true, mono: true, title: 'Copy names program ID' })
      : '—';

    const statusBadge = $('namesStatusBadge');
    if (statusBadge) {
      if (o?.paused) {
        statusBadge.className = 'badge badge-danger';
        statusBadge.textContent = 'Paused';
      } else if (o?.online) {
        statusBadge.className = 'badge badge-soft-mint';
        statusBadge.textContent = 'On-chain';
      } else {
        statusBadge.className = 'badge badge-neutral';
        statusBadge.textContent = 'Unavailable';
      }
    }
  }

  function nameCard(n) {
    const owner = n.owner || '';
    const target = n.target || '';
    const fqdn = n.fqdn || `${n.name}.pq`;
    return `<article class="pane span-6">
      <div class="stack">
        <div class="between">
          <div>
            <div class="label">Registered .pq name</div>
            <h3><a href="/names?q=${encodeURIComponent(n.name)}">${escapeHtml(fqdn)}</a></h3>
          </div>
          <span class="badge badge-soft-mint">On-chain</span>
        </div>
        <div class="facts">
          <div>Owner <b>${isValidAddress(owner) ? `<a class="mono" href="${addressLink(owner)}">${escapeHtml(fmt.shortAddr(owner, 6, 6))}</a>` : '—'}</b></div>
          <div>Target <b>${isValidAddress(target) ? `<a class="mono" href="${addressLink(target)}">${escapeHtml(fmt.shortAddr(target, 6, 6))}</a>` : '—'}</b></div>
          <div>Registered <b>${n.registeredAt ? fmt.time(n.registeredAt) : '—'}</b></div>
          <div>Updated <b>${n.updatedAt ? fmt.time(n.updatedAt) : '—'}</b></div>
          <div>Record PDA <b>${n.recordPda ? copyPill(n.recordPda, { short: true, mono: true, title: 'Copy NameRecord PDA' }) : '—'}</b></div>
        </div>
        <div class="between">
          <span class="pane-note">${escapeHtml(fqdn)}</span>
          <a class="pane-link mono tiny" href="${addressLink(target)}">Target in explorer ↗</a>
        </div>
      </div>
    </article>`;
  }

  function renderDirectory() {
    const host = $('namesGrid');
    const o = state.overview;
    const names = Array.isArray(o?.names) ? o.names : [];
    $('namesCount').textContent = String(names.length);
    setError('directoryError', state.error && !names.length ? state.error : '');
    if (state.loading && !o) {
      host.innerHTML = '<div class="loading">Loading registered .pq names…</div>';
      return;
    }
    if (state.error && !names.length) {
      host.innerHTML = `<div class="pane col-1-13"><div class="empty">${escapeHtml(state.error)}<div class="actions"><button type="button" class="button btn-sm" id="retryNames">Retry</button></div></div></div>`;
      $('retryNames')?.addEventListener('click', () => refreshOverview());
      return;
    }
    if (!names.length) {
      host.innerHTML = '<div class="pane col-1-13"><div class="empty">No .pq names indexed yet. Search a name above and register the first one.</div></div>';
      return;
    }
    host.innerHTML = names.map(nameCard).join('');
  }

  function ownedNames() {
    const addr = walletAddress();
    if (!addr || !Array.isArray(state.overview?.names)) return [];
    return state.overview.names.filter((n) => n.owner === addr);
  }

  function syncManageFields() {
    const owned = ownedNames();
    const selected = owned.find((n) => n.name === state.selectedName) || owned[0];
    if (!selected) return;
    $('manageCurrentTarget').innerHTML = isValidAddress(selected.target)
      ? copyPill(selected.target, { short: true, mono: true, title: 'Copy current target' })
      : '—';
    $('manageCurrentOwner').textContent = selected.owner || '—';
    const targetInput = $('manageTarget');
    if (targetInput && !targetInput.value.trim()) {
      targetInput.value = selected.target || '';
    }
  }

  function renderOwned() {
    const owned = ownedNames();
    $('ownedCount').textContent = String(owned.length);
    const body = $('manageBody');
    const empty = $('manageEmpty');
    const addr = walletAddress();
    if (!addr) {
      empty.hidden = false;
      empty.textContent = 'Connect a wallet to see the .pq names it owns.';
      body.hidden = true;
      return;
    }
    if (!owned.length) {
      empty.hidden = false;
      empty.textContent = 'No .pq names owned by this wallet yet. Register one above or search a name you already own to index it.';
      body.hidden = true;
      return;
    }
    empty.hidden = true;
    body.hidden = false;
    const select = $('manageName');
    const current = state.selectedName || select.value || owned[0].name;
    const keep = owned.some((n) => n.name === current) ? current : owned[0].name;
    select.innerHTML = owned
      .map(
        (n) =>
          `<option value="${escapeHtml(n.name)}"${n.name === keep ? ' selected' : ''}>${escapeHtml(n.fqdn || `${n.name}.pq`)}</option>`,
      )
      .join('');
    state.selectedName = keep;
    syncManageFields();
  }

  function renderSearch() {
    const { raw, result, loading, error } = state.search;
    const searchError = loading ? '' : error;
    setError('nameSearchError', searchError);
    const panel = $('searchResultPanel');
    const body = $('searchResultBody');
    const registerForm = $('registerForm');

    if (loading) {
      panel.hidden = false;
      body.innerHTML = `<div class="loading">Checking ${escapeHtml(normalizeLocal(raw) || raw)}.pq on-chain…</div>`;
      registerForm.hidden = true;
      return;
    }
    if (!result) {
      panel.hidden = true;
      registerForm.hidden = true;
      return;
    }
    panel.hidden = false;
    const fqdn = result.fqdn || `${result.name}.pq`;
    if (result.available) {
      const split = burnSplit(state.overview);
      body.innerHTML = `<div class="between">
          <div>
            <p class="label">Available</p>
            <h2 class="mono" style="margin:8px 0 0">${escapeHtml(fqdn)}</h2>
          </div>
          <span class="badge badge-soft-mint">Available</span>
        </div>
        <div class="facts">
          <div>Registration fee <b>${result.feeEdge != null ? edgeAmount(result.feeEdge, 9) : '—'}</b></div>
          <div>Fee split <b>${escapeHtml(split.label)}</b></div>
          <div>NameRecord PDA <b>${result.recordPda ? copyPill(result.recordPda, { short: true, mono: true, title: 'Copy NameRecord PDA' }) : '—'}</b></div>
        </div>`;
      registerForm.hidden = false;
      $('registerNameLabel').textContent = fqdn;
      $('registerFeeBadge').textContent =
        result.feeEdge != null ? edgeAmount(result.feeEdge, 9) : 'Fee on-chain';
      $('regFee').textContent =
        result.feeEdge != null ? edgeAmount(result.feeEdge, 9) : '—';
      $('regSplit').textContent = split.label;
      $('regRecordPda').innerHTML = result.recordPda
        ? copyPill(result.recordPda, { short: true, mono: true, title: 'Copy NameRecord PDA' })
        : '—';
    } else {
      registerForm.hidden = true;
      body.innerHTML = `<div class="between">
          <div>
            <p class="label">Registered</p>
            <h2 class="mono" style="margin:8px 0 0">${escapeHtml(fqdn)}</h2>
          </div>
          <span class="badge badge-soft-mint">Registered on-chain</span>
        </div>
        <div class="facts">
          <div>Owner <b>${isValidAddress(result.owner) ? `<a class="mono" href="${addressLink(result.owner)}">${escapeHtml(fmt.shortAddr(result.owner, 8, 8))}</a>` : '—'}</b></div>
          <div>Target <b>${isValidAddress(result.target) ? `${copyPill(result.target, { short: true, mono: true, title: 'Copy target address' })} <a class="tiny" href="${addressLink(result.target)}">Explorer ↗</a>` : '—'}</b></div>
          <div>Registered <b>${result.registeredAt ? fmt.time(result.registeredAt) : '—'}</b></div>
          <div>Updated <b>${result.updatedAt ? fmt.time(result.updatedAt) : '—'}</b></div>
          <div>NameRecord PDA <b>${result.recordPda ? copyPill(result.recordPda, { short: true, mono: true, title: 'Copy NameRecord PDA' }) : '—'}</b></div>
        </div>`;
    }
  }

  function renderAll() {
    renderStats();
    renderDirectory();
    renderOwned();
    renderSearch();
  }

  async function refreshOverview({ silent = false } = {}) {
    if (!silent) {
      state.loading = true;
      renderDirectory();
    }
    try {
      const overview = await apiGet('/api/names');
      state.overview = overview;
      state.error = '';
      state.loading = false;
    } catch (err) {
      state.loading = false;
      state.error = err?.message || 'Could not load .pq names.';
    }
    renderAll();
  }

  async function runSearch(rawValue) {
    const seq = ++searchSeq;
    const raw = String(rawValue ?? '').trim();
    const name = normalizeLocal(raw);
    hideResult('registerResult');
    if (!name) {
      state.search = {
        raw,
        result: null,
        loading: false,
        error: 'Enter a valid .pq name: lowercase letters, digits and single hyphens, 1–32 characters.',
      };
      renderSearch();
      return;
    }
    state.search = { raw, result: null, loading: true, error: '' };
    renderSearch();
    try {
      const result = await apiGet(`/api/names/resolve/${encodeURIComponent(name)}`);
      if (seq !== searchSeq) return;
      state.search = { raw, result, loading: false, error: '' };
      renderSearch();
      if (result && result.available === false) {
        // The backend indexes every on-chain lookup; refresh the directory and owned list.
        refreshOverview({ silent: true });
      }
    } catch (err) {
      if (seq !== searchSeq) return;
      state.search = {
        raw,
        result: null,
        loading: false,
        error: err?.message || 'Could not resolve .pq name.',
      };
      renderSearch();
    }
  }

  /* ---------------- actions ---------------- */

  function requireProgram() {
    const overview = state.overview;
    if (!overview || !isValidAddress(overview.programId)) {
      return 'Names program is not configured on this network yet.';
    }
    return '';
  }

  async function onRegister(event) {
    event.preventDefault();
    if (state.busy) return;
    const result = state.search.result;
    if (!result || !result.available) return;
    setError('registerError', '');
    hideResult('registerResult');
    const active = currentWallet();
    if (!active?.address) {
      setError('registerError', 'Connect or create a wallet first (see Wallet page).');
      return;
    }
    const target = $('registerTarget').value.trim();
    if (!isValidAddress(target)) {
      setError('registerError', 'Enter a valid base58 target address.');
      return;
    }
    const programError = requireProgram();
    if (programError) {
      setError('registerError', programError);
      return;
    }
    const overview = state.overview;
    if (!isValidAddress(overview.burnSinkPda) || !isValidAddress(overview.treasuryPda)) {
      setError('registerError', 'Names config is not initialized on-chain yet.');
      return;
    }
    const name = result.name;
    const fqdn = result.fqdn || `${name}.pq`;
    const btn = $('registerSubmit');
    const label = btn.textContent;
    state.busy = true;
    btn.disabled = true;
    btn.textContent = 'Waiting for signature…';
    try {
      const sdk = await ensureSdk();
      const payer = active.address;
      const configPda = derivePda(sdk, ['names-config']).address;
      const recordPda = derivePda(sdk, [
        'pq-name',
        new TextEncoder().encode(name),
      ]).address;
      const accounts = [
        [payer, true, true],
        [configPda, false, true],
        [recordPda, false, true],
        [overview.burnSinkPda, false, true],
        [overview.treasuryPda, false, true],
        [SYSTEM_PROGRAM, false, false],
      ];
      if (target === payer) {
        const reversePda = derivePda(sdk, [
          'pq-reverse',
          parseAddressBytes(target),
        ]).address;
        accounts.push([reversePda, false, true]);
      }
      const ix = makeIx(
        sdk,
        overview.programId,
        accounts,
        encodeNameInstruction(TAG_REGISTER, name, target),
      );
      const tx = await buildTx(sdk, payer, [ix]);
      btn.textContent = 'Submitting to PQSOL RPC…';
      const sent = await W.signAndSendEdgenet(tx, {
        waitFor: 'confirmed',
        timeoutMs: 45000,
      });
      // Backend re-reads the on-chain record before recording it in known_names.
      try {
        await apiPost('/api/names/index', { name });
      } catch {}
      toast(`${fqdn} registered`, 'success');
      await refreshOverview({ silent: true });
      await runSearch(name);
      setResult(
        'registerResult',
        `<b>${escapeHtml(fqdn)} registered</b><br>Owner ${copyPill(payer, { mono: true })}<br>Target ${copyPill(target, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
    } catch (err) {
      setError('registerError', err?.message || 'Registration failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  function selectedOwnedName() {
    const owned = ownedNames();
    return owned.find((n) => n.name === state.selectedName) || owned[0] || null;
  }

  async function onUpdateTarget() {
    if (state.busy) return;
    setError('manageError', '');
    hideResult('manageResult');
    const selected = selectedOwnedName();
    if (!selected) {
      setError('manageError', 'Select an owned name first.');
      return;
    }
    const active = currentWallet();
    if (!active?.address) {
      setError('manageError', 'Connect the owner wallet first.');
      return;
    }
    if (active.address !== selected.owner) {
      setError('manageError', 'The active wallet is not the owner of this name.');
      return;
    }
    const newTarget = $('manageTarget').value.trim();
    if (!isValidAddress(newTarget)) {
      setError('manageError', 'Enter a valid base58 target address.');
      return;
    }
    if (newTarget === selected.target) {
      setError('manageError', 'The new target is already the current target.');
      return;
    }
    const programError = requireProgram();
    if (programError) {
      setError('manageError', programError);
      return;
    }
    const overview = state.overview;
    const btn = $('updateTargetBtn');
    const label = btn.textContent;
    state.busy = true;
    btn.disabled = true;
    btn.textContent = 'Waiting for signature…';
    try {
      const sdk = await ensureSdk();
      const recordPda = derivePda(sdk, [
        'pq-name',
        new TextEncoder().encode(selected.name),
      ]).address;
      const instructions = [
        makeIx(
          sdk,
          overview.programId,
          [
            [active.address, true, false],
            [recordPda, false, true],
          ],
          encodeNameInstruction(TAG_UPDATE_TARGET, selected.name, newTarget),
        ),
      ];
      if ($('manageReverse').checked && newTarget === active.address) {
        const reversePda = derivePda(sdk, [
          'pq-reverse',
          parseAddressBytes(newTarget),
        ]).address;
        instructions.push(
          makeIx(
            sdk,
            overview.programId,
            [
              [newTarget, true, true],
              [recordPda, false, false],
              [reversePda, false, true],
              [SYSTEM_PROGRAM, false, false],
            ],
            encodeNameInstruction(TAG_SET_REVERSE, selected.name),
          ),
        );
      }
      const tx = await buildTx(sdk, active.address, instructions);
      btn.textContent = 'Submitting to PQSOL RPC…';
      const sent = await W.signAndSendEdgenet(tx, {
        waitFor: 'confirmed',
        timeoutMs: 45000,
      });
      toast(`${selected.fqdn || `${selected.name}.pq`} target updated`, 'success');
      $('manageTarget').value = '';
      await refreshOverview({ silent: true });
      if (state.search.raw) await runSearch(state.search.raw);
      setResult(
        'manageResult',
        `<b>${escapeHtml(selected.fqdn || `${selected.name}.pq`)} updated</b><br>Target ${copyPill(newTarget, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
    } catch (err) {
      setError('manageError', err?.message || 'Update failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  async function onTransferName() {
    if (state.busy) return;
    setError('manageError', '');
    hideResult('manageResult');
    const selected = selectedOwnedName();
    if (!selected) {
      setError('manageError', 'Select an owned name first.');
      return;
    }
    const active = currentWallet();
    if (!active?.address) {
      setError('manageError', 'Connect the owner wallet first.');
      return;
    }
    if (active.address !== selected.owner) {
      setError('manageError', 'The active wallet is not the owner of this name.');
      return;
    }
    const newOwner = $('manageOwner').value.trim();
    if (!isValidAddress(newOwner)) {
      setError('manageError', 'Enter a valid base58 new owner address.');
      return;
    }
    if (newOwner === active.address) {
      setError('manageError', 'Choose a different address to transfer this name to.');
      return;
    }
    const programError = requireProgram();
    if (programError) {
      setError('manageError', programError);
      return;
    }
    const overview = state.overview;
    const btn = $('transferNameBtn');
    const label = btn.textContent;
    state.busy = true;
    btn.disabled = true;
    btn.textContent = 'Waiting for signature…';
    try {
      const sdk = await ensureSdk();
      const recordPda = derivePda(sdk, [
        'pq-name',
        new TextEncoder().encode(selected.name),
      ]).address;
      const ix = makeIx(
        sdk,
        overview.programId,
        [
          [active.address, true, false],
          [recordPda, false, true],
        ],
        encodeNameInstruction(TAG_TRANSFER_NAME, selected.name, newOwner),
      );
      const tx = await buildTx(sdk, active.address, [ix]);
      btn.textContent = 'Submitting to PQSOL RPC…';
      const sent = await W.signAndSendEdgenet(tx, {
        waitFor: 'confirmed',
        timeoutMs: 45000,
      });
      toast(`${selected.fqdn || `${selected.name}.pq`} transferred`, 'success');
      $('manageOwner').value = '';
      $('manageTarget').value = '';
      await refreshOverview({ silent: true });
      if (state.search.raw) await runSearch(state.search.raw);
      setResult(
        'manageResult',
        `<b>${escapeHtml(selected.fqdn || `${selected.name}.pq`)} transferred</b><br>New owner ${copyPill(newOwner, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
    } catch (err) {
      setError('manageError', err?.message || 'Transfer failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  /* ---------------- boot ---------------- */

  $('nameSearchForm').addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch($('nameInput').value);
  });
  $('registerForm').addEventListener('submit', onRegister);
  $('updateTargetBtn').addEventListener('click', onUpdateTarget);
  $('transferNameBtn').addEventListener('click', onTransferName);
  $('manageName').addEventListener('change', () => {
    state.selectedName = $('manageName').value;
    $('manageTarget').value = '';
    setError('manageError', '');
    hideResult('manageResult');
    syncManageFields();
  });
  $('registerTarget').addEventListener('input', () => {
    $('registerTarget').dataset.touched = '1';
  });
  $('refreshNames').addEventListener('click', () => refreshOverview());
  $('refreshDirectory').addEventListener('click', () => refreshOverview());
  window.addEventListener('edgewallet:change', () => {
    renderWalletState();
    renderOwned();
  });

  (async () => {
    try {
      await W.ready?.();
    } catch {}
    renderWalletState();
    await refreshOverview();
    const q = new URLSearchParams(location.search).get('q');
    if (q) {
      $('nameInput').value = q;
      await runSearch(q);
    }
  })();
})();
