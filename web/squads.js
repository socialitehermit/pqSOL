/* PQ Squads v4 — Standalone post-quantum M-of-N multisig & treasury app wired to /api/squads. */
(() => {
  'use strict';

  const Edge = window.Edge;
  const W = window.EdgeWallet;
  if (!Edge || !W) return;

  const {
    apiGet,
    apiPost,
    base58Decode,
    base58Encode,
    bytesToBase64,
    base64ToBytes,
    isValidAddress,
    parseUnits,
    fmt,
    escapeHtml,
    shortAddr,
    shortSig,
    copyText,
    toast,
    txLink,
    addressLink,
    loadSolanaWeb3,
    pdaWithSdk,
  } = Edge;

  const $ = (id) => document.getElementById(id);

  const SYSTEM_PROGRAM = '11111111111111111111111111111111';
  const DEFAULT_PUBKEY = '11111111111111111111111111111111';
  const PERM_INITIATE = 1;
  const PERM_VOTE = 2;
  const PERM_EXECUTE = 4;
  const PERM_ALL = 7;

  const STATUS_META = {
    0: { label: 'Draft', cls: 'slate' },
    1: { label: 'Active', cls: 'cyan' },
    2: { label: 'Rejected', cls: 'rose' },
    3: { label: 'Approved', cls: 'green' },
    4: { label: 'Executing', cls: 'amber' },
    5: { label: 'Executed', cls: 'green' },
    6: { label: 'Cancelled', cls: 'slate' },
  };

  const PERIOD_NAMES = {
    0: 'OneTime',
    1: 'Day',
    2: 'Week',
    3: 'Month',
  };

  const state = {
    address: '',
    spec: null,
    programId: '',
    myMultisigs: [],
    pendingProposals: [],
    selectedAddress: '',
    multisig: null,
    defaultVault: null,
    proposals: [],
    batches: [],
    spendingLimits: [],
    activeTab: 'overview',
    createMembers: [],
    bufferLegs: [],
    busy: false,
  };

  /* ------------------------------------------------------------------ */
  /* Formatting & UI helpers                                             */
  /* ------------------------------------------------------------------ */

  function setAlert(id, msg, kind = 'error') {
    const el = $(id);
    if (!el) return;
    if (!msg) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.className = `sq-alert ${kind}`;
    el.innerHTML = msg;
    el.hidden = false;
  }

  function clearWsAlerts() {
    setAlert('wsNotice', '');
    setAlert('wsError', '');
  }

  function formatLamports(raw) {
    try {
      const n = BigInt(raw ?? 0);
      return `${fmt.units(n, 9, { maxFrac: 4 })} PQSOL`;
    } catch {
      return '0 PQSOL';
    }
  }

  function formatDuration(seconds) {
    const s = Number(seconds || 0);
    if (s <= 0) return 'None';
    if (s % 86400 === 0) return `${s / 86400}d`;
    if (s % 3600 === 0) return `${s / 3600}h`;
    if (s % 60 === 0) return `${s / 60}m`;
    return `${s}s`;
  }

  function permBadges(mask) {
    const m = Number(mask || 0);
    const out = [];
    if (m & PERM_INITIATE) out.push('<span class="sq-perm-badge init">INIT</span>');
    if (m & PERM_VOTE) out.push('<span class="sq-perm-badge vote">VOTE</span>');
    if (m & PERM_EXECUTE) out.push('<span class="sq-perm-badge exec">EXEC</span>');
    return out.length ? out.join('') : '<span class="sq-perm-badge">NONE</span>';
  }

  function statusPill(status, fallbackName) {
    const meta = STATUS_META[Number(status)] || { label: fallbackName || 'Unknown', cls: 'slate' };
    return `<span class="sq-pill ${meta.cls}">${escapeHtml(meta.label)}</span>`;
  }

  function errText(err) {
    return escapeHtml(err?.message || String(err || 'Request failed.'));
  }

  function resultSigHtml(label, sig) {
    const href = txLink(sig);
    const short = shortSig ? shortSig(sig) : shortAddr(sig, 8, 8);
    return `${escapeHtml(label)} · Tx: <a href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(short)} ↗</a>`;
  }

  function requireWallet() {
    const active = W.getActive();
    if (!active || !active.address) {
      throw new Error('Connect or create a wallet in Lattice Wallet first.');
    }
    state.address = active.address;
    return active.address;
  }

  async function buildAndSend(actionsOrPayloadList, payer) {
    const items = Array.isArray(actionsOrPayloadList) ? actionsOrPayloadList : [actionsOrPayloadList];
    const builtList = [];
    for (const item of items) {
      const res = await apiPost(`/api/squads/build/${encodeURIComponent(item.action)}`, item.body);
      builtList.push(res);
    }
    const tx = await Edge.buildTxFromApiInstructions(builtList, payer);
    const sent = await W.signAndSendEdgenet(tx);
    return {
      signature: sent?.signature || sent?.txid || String(sent || ''),
      wireBytes: sent?.wireBytes,
      builtList,
    };
  }

  function extractSig(sent) {
    return sent?.signature || sent?.txid || String(sent || '');
  }

  function copyWithFeedback(text, btn) {
    if (!text) return;
    copyText(text).then(() => {
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = orig; }, 1200);
      }
      if (toast) toast('Copied to clipboard', 'ok', 1800);
    }).catch(() => {});
  }

  function parseCsvAddresses(raw) {
    return String(raw || '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /* ------------------------------------------------------------------ */
  /* Binary instruction helpers (exact match to backend/src/squads.js)   */
  /* ------------------------------------------------------------------ */

  function encodeSystemTransferDataBase64(lamports) {
    const buf = new Uint8Array(12);
    const view = new DataView(buf.buffer);
    view.setUint32(0, 2, true); // SystemInstruction::Transfer
    view.setBigUint64(4, BigInt(lamports), true);
    return bytesToBase64(buf);
  }

  function makeNativeTransferIx(vaultPda, recipient, lamports) {
    return {
      programId: SYSTEM_PROGRAM,
      accounts: [
        { pubkey: vaultPda, isSigner: true, isWritable: true },
        { pubkey: recipient, isSigner: false, isWritable: true },
      ],
      data: encodeSystemTransferDataBase64(lamports),
    };
  }

  function encodeStoredInstructionsClient(instructions) {
    if (!Array.isArray(instructions) || instructions.length === 0 || instructions.length > 8) {
      throw new Error('Instructions length must be between 1 and 8.');
    }
    const chunks = [new Uint8Array([instructions.length])];
    for (const ix of instructions) {
      const pidBytes = base58Decode(ix.programId);
      if (!pidBytes || pidBytes.length !== 32) throw new Error(`Invalid instruction programId: ${ix.programId}`);
      const accounts = ix.accounts || ix.keys || [];
      if (accounts.length > 16) throw new Error('Max 16 accounts per stored instruction.');
      const rawData = typeof ix.data === 'string' ? base64ToBytes(ix.data) : new Uint8Array(ix.data || []);
      if (rawData.length > 1024) throw new Error('Stored instruction data exceeds 1,024 bytes.');
      chunks.push(pidBytes, new Uint8Array([accounts.length]));
      for (const acc of accounts) {
        const pk = base58Decode(acc.pubkey);
        if (!pk || pk.length !== 32) throw new Error(`Invalid account pubkey: ${acc.pubkey}`);
        chunks.push(pk, new Uint8Array([acc.isSigner ? 1 : 0, acc.isWritable ? 1 : 0]));
      }
      const lenBuf = new Uint8Array(2);
      new DataView(lenBuf.buffer).setUint16(0, rawData.length, true);
      chunks.push(lenBuf, rawData);
    }
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function deriveRemainingAccountsForInstructions(instructions) {
    const map = new Map();
    const order = [];
    const add = (pubkey, isWritable) => {
      if (!pubkey) return;
      if (!map.has(pubkey)) {
        map.set(pubkey, { pubkey, isSigner: false, isWritable: Boolean(isWritable) });
        order.push(pubkey);
      } else if (isWritable) {
        map.get(pubkey).isWritable = true;
      }
    };
    for (const ix of instructions || []) {
      const accs = ix.accounts || ix.keys || [];
      for (const a of accs) {
        // Vault PDA signs via invoke_signed on-chain, so outer tx meta has isSigner: false
        add(a.pubkey, Boolean(a.isWritable));
      }
      add(ix.programId, false);
    }
    return order.map((k) => map.get(k));
  }

  async function deriveConfigTxRemainingAccounts(actions, multisigAddress, multisigState) {
    const list = Array.isArray(actions) ? actions : [];
    const needsPda = list.some((a) => Number(a.kind) === 5 || a.type === 'AddSpendingLimit' || Number(a.kind) === 6 || a.type === 'RemoveSpendingLimit');
    if (!needsPda) return [];

    const programId = state.programId || state.spec?.programId;
    if (!programId) {
      throw new Error('pq-squads program ID unavailable; cannot derive spending limit PDA.');
    }
    const sdk = await loadSolanaWeb3();
    const msBytes = base58Decode(multisigAddress);
    if (!msBytes || msBytes.length !== 32) {
      throw new Error(`Invalid multisig address: ${multisigAddress}`);
    }
    const rentRecipient = (multisigState?.rentCollector && multisigState.rentCollector !== DEFAULT_PUBKEY)
      ? multisigState.rentCollector
      : multisigState?.creator;

    const remainingAccounts = [];
    for (const action of list) {
      const kind = Number(action.kind);
      if (kind === 5 || action.type === 'AddSpendingLimit') {
        const seedBytes = base58Decode(action.seed);
        if (!seedBytes || seedBytes.length !== 32) {
          throw new Error('Invalid spending limit seed in AddSpendingLimit action.');
        }
        const { address: spendingLimitPda } = pdaWithSdk(sdk, programId, [
          'pq-squads',
          'spending_limit',
          msBytes,
          seedBytes,
        ]);
        remainingAccounts.push(
          { pubkey: spendingLimitPda, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
        );
      } else if (kind === 6 || action.type === 'RemoveSpendingLimit') {
        let spendingLimitPda = action.spendingLimit;
        if (!spendingLimitPda && action.seed) {
          const seedBytes = base58Decode(action.seed);
          if (seedBytes && seedBytes.length === 32) {
            spendingLimitPda = pdaWithSdk(sdk, programId, [
              'pq-squads',
              'spending_limit',
              msBytes,
              seedBytes,
            ]).address;
          }
        }
        if (!spendingLimitPda) {
          throw new Error('Missing spendingLimit address in RemoveSpendingLimit action.');
        }
        if (!rentRecipient) {
          throw new Error('Unable to resolve rent recipient for RemoveSpendingLimit action.');
        }
        remainingAccounts.push(
          { pubkey: spendingLimitPda, isSigner: false, isWritable: true },
          { pubkey: rentRecipient, isSigner: false, isWritable: true },
        );
      }
    }
    return remainingAccounts;
  }

  function describeStoredInstructions(instructions) {
    if (!Array.isArray(instructions) || !instructions.length) return 'No stored instructions';
    return instructions.map((ix, i) => {
      if (ix.programId === SYSTEM_PROGRAM && ix.data) {
        try {
          const bytes = base64ToBytes(ix.data);
          if (bytes.length === 12) {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            if (view.getUint32(0, true) === 2) {
              const lamports = view.getBigUint64(4, true);
              const from = ix.accounts?.[0]?.pubkey ? shortAddr(ix.accounts[0].pubkey, 6, 4) : '?';
              const to = ix.accounts?.[1]?.pubkey ? shortAddr(ix.accounts[1].pubkey, 6, 4) : '?';
              return `#${i + 1} Transfer ${formatLamports(lamports)} · ${from} → ${to}`;
            }
          }
        } catch {}
      }
      return `#${i + 1} Program ${shortAddr(ix.programId, 6, 4)} (${(ix.accounts || []).length} accounts)`;
    }).join(' | ');
  }

  function describeConfigActions(actions) {
    if (!Array.isArray(actions) || !actions.length) return 'Config change';
    return actions.map((a) => {
      if (a.type === 'AddMember') return `AddMember ${shortAddr(a.key, 6, 4)} (perm ${a.permissions})`;
      if (a.type === 'RemoveMember') return `RemoveMember ${shortAddr(a.key, 6, 4)}`;
      if (a.type === 'ChangeThreshold') return `ChangeThreshold → ${a.newThreshold}`;
      if (a.type === 'SetTimeLock') return `SetTimeLock → ${formatDuration(a.newTimeLock)}`;
      if (a.type === 'SetRentCollector') return `SetRentCollector → ${shortAddr(a.newRentCollector, 6, 4)}`;
      if (a.type === 'AddSpendingLimit') return `AddSpendingLimit ${formatLamports(a.amount)} / ${a.periodName || PERIOD_NAMES[a.period] || a.period}`;
      if (a.type === 'RemoveSpendingLimit') return `RemoveSpendingLimit ${shortAddr(a.spendingLimit, 6, 4)}`;
      return `Action #${a.kind}`;
    }).join(' · ');
  }

  function randomSeedPubkeyBase58() {
    const buf = new Uint8Array(32);
    crypto.getRandomValues(buf);
    return base58Encode(buf);
  }

  /* ------------------------------------------------------------------ */
  /* Spec Hydration                                                      */
  /* ------------------------------------------------------------------ */

  async function loadSpec() {
    try {
      const spec = await apiGet('/api/squads/spec', { timeout: 8000 });
      state.spec = spec;
      if ($('specProgramId')) {
        $('specProgramId').textContent = spec.programId ? shortAddr(spec.programId, 6, 6) : 'Not configured';
        $('specProgramId').title = spec.programId || '';
      }
      if ($('specRuntime') && spec.targetRuntime) {
        $('specRuntime').textContent = spec.targetRuntime;
      }
      if ($('specPqCap') && spec.maxSingleSignerWireBytes) {
        $('specPqCap').textContent = `ML-DSA-44 V2 · ≤ ${Number(spec.maxSingleSignerWireBytes).toLocaleString()} B limit`;
      }
      const range = spec.upstreamSquadsV4?.multiSignerTxBytes;
      if ($('specLegacyWire') && range?.minBytes && range?.maxBytes) {
        $('specLegacyWire').textContent = `${(range.minBytes / 1000).toFixed(1)}–${(range.maxBytes / 1000).toFixed(1)} KB`;
      }
      if ($('specBufferCap') && spec.maxTxBufferSize) {
        const featCount = Array.isArray(spec.features) ? spec.features.length : 0;
        $('specBufferCap').textContent = `Tx buffers up to ${Number(spec.maxTxBufferSize).toLocaleString()} B${featCount ? ` · ${featCount} features` : ''}`;
      }
      if ($('bufferMaxBytesLabel') && spec.maxTxBufferSize) {
        $('bufferMaxBytesLabel').textContent = `${Number(spec.maxTxBufferSize).toLocaleString()} B`;
      }
    } catch (err) {
      if ($('specProgramId')) $('specProgramId').textContent = 'Unavailable';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Member Multisigs & Pending Votes Inbox                              */
  /* ------------------------------------------------------------------ */

  async function loadMemberSquads(forceRefresh = false) {
    const active = W.getActive();
    state.address = active?.address || '';
    const statusEl = $('walletStatusText');
    const msListEl = $('myMultisigsList');
    const inboxEl = $('pendingInboxList');
    const inboxCountEl = $('pendingInboxCount');

    if (!state.address) {
      if (statusEl) statusEl.textContent = 'Connect wallet to load memberships';
      if (msListEl) msListEl.innerHTML = '<div class="sq-empty">Connect or create a wallet in <a href="/wallet" style="color:#a5b4fc">Lattice Wallet</a> to see your multisigs.</div>';
      if (inboxEl) inboxEl.innerHTML = '<div class="sq-empty">No pending votes for the active wallet.</div>';
      if (inboxCountEl) inboxCountEl.textContent = '0';
      return;
    }

    if (statusEl) statusEl.textContent = `Wallet ${shortAddr(state.address, 6, 4)}`;
    try {
      const qs = forceRefresh ? '?refresh=1' : '';
      const res = await apiGet(`/api/squads/member/${encodeURIComponent(state.address)}${qs}`, { timeout: 12000 });
      state.myMultisigs = Array.isArray(res?.multisigs) ? res.multisigs : [];
      state.pendingProposals = Array.isArray(res?.pendingProposals) ? res.pendingProposals : [];
      renderMyMultisigs();
      renderPendingInbox();

      // Auto-select first multisig if none selected and URL has no ?multisig=
      if (!state.selectedAddress && state.myMultisigs.length) {
        selectMultisig(state.myMultisigs[0].address);
      }
    } catch (err) {
      if (msListEl) msListEl.innerHTML = `<div class="sq-empty">Could not load memberships: ${errText(err)}</div>`;
    }
  }

  function renderMyMultisigs() {
    const el = $('myMultisigsList');
    if (!el) return;
    if (!state.myMultisigs.length) {
      el.innerHTML = '<div class="sq-empty">No multisigs found for this wallet yet. Create one or inspect any PDA above.</div>';
      return;
    }
    el.innerHTML = state.myMultisigs.map((m) => {
      const active = m.address === state.selectedAddress;
      const pending = Number(m.pendingVoteCount || 0);
      return `
        <button type="button" class="sq-ms-item${active ? ' is-active' : ''}" data-select-ms="${escapeHtml(m.address)}">
          <div class="sq-ms-item-top">
            <span class="sq-ms-addr">${escapeHtml(shortAddr(m.address, 6, 6))}</span>
            <span class="sq-pill">${escapeHtml(m.threshold)}/${escapeHtml((m.members || []).length)}</span>
          </div>
          <div class="sq-ms-meta">
            <span>${escapeHtml(m.transactionIndex ?? 0)} txs</span>
            ${pending > 0 ? `<span class="sq-pill amber">${pending} pending</span>` : ''}
            <span>${permBadges(m.memberPermissions)}</span>
          </div>
        </button>`;
    }).join('');
  }

  function renderPendingInbox() {
    const el = $('pendingInboxList');
    const countEl = $('pendingInboxCount');
    if (countEl) countEl.textContent = String(state.pendingProposals.length);
    if (!el) return;
    if (!state.pendingProposals.length) {
      el.innerHTML = '<div class="sq-empty">All caught up — zero active proposals awaiting your vote.</div>';
      return;
    }
    el.innerHTML = state.pendingProposals.map((p) => `
      <div class="sq-inbox-item">
        <div class="sq-inbox-top">
          <strong style="font-family:var(--mono);color:#fcd34d">Proposal #${escapeHtml(p.transactionIndex)}</strong>
          <span class="sq-pill slate">${escapeHtml(p.transactionType || 'Tx')}</span>
        </div>
        <div class="sq-ms-meta">
          <span style="font-family:var(--mono)">${escapeHtml(shortAddr(p.multisig, 6, 4))}</span>
          <span>${(p.approved || []).length} approved</span>
        </div>
        <div class="sq-item-actions">
          <button type="button" class="sq-btn sm success" data-inbox-approve="${escapeHtml(p.multisig)}" data-tx-index="${escapeHtml(p.transactionIndex)}">Approve</button>
          <button type="button" class="sq-btn sm ghost" data-inbox-open="${escapeHtml(p.multisig)}">Open</button>
        </div>
      </div>`).join('');
  }

  /* ------------------------------------------------------------------ */
  /* Create New Multisig Panel                                           */
  /* ------------------------------------------------------------------ */

  function openCreatePanel(show) {
    const card = $('createMultisigCard');
    if (!card) return;
    card.hidden = !show;
    if (show) {
      if (!$('createSalt').value) {
        $('createSalt').value = String(Math.floor(Date.now() / 1000));
      }
      if (!state.createMembers.length) {
        state.createMembers = [
          { key: state.address || '', initiate: true, vote: true, execute: true },
        ];
      } else if (state.address && !state.createMembers[0].key) {
        state.createMembers[0].key = state.address;
      }
      renderCreateMembers();
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function renderCreateMembers() {
    const list = $('createMembersList');
    if (!list) return;
    list.innerHTML = state.createMembers.map((m, idx) => `
      <div class="sq-member-row" data-member-idx="${idx}">
        <div class="sq-member-row-top">
          <input class="sq-input mono" data-member-key="${idx}" value="${escapeHtml(m.key)}" placeholder="Member base58 address #${idx + 1}" autocomplete="off" spellcheck="false" />
          ${state.createMembers.length > 1 ? `<button type="button" class="sq-btn sm danger" data-remove-member="${idx}">Remove</button>` : ''}
        </div>
        <div class="sq-perm-checks">
          <label class="sq-check"><input type="checkbox" data-member-perm="${idx}:initiate" ${m.initiate ? 'checked' : ''} /> Initiate</label>
          <label class="sq-check"><input type="checkbox" data-member-perm="${idx}:vote" ${m.vote ? 'checked' : ''} /> Vote</label>
          <label class="sq-check"><input type="checkbox" data-member-perm="${idx}:execute" ${m.execute ? 'checked' : ''} /> Execute</label>
        </div>
      </div>`).join('');
  }

  async function handleCreateMultisig(e) {
    e.preventDefault();
    setAlert('createError', '');
    setAlert('createResult', '');
    const btn = $('createSubmitBtn');
    try {
      const creator = requireWallet();
      const threshold = Number($('createThreshold').value);
      const timeLock = Number($('createTimeLock').value || 0);
      const salt = String($('createSalt').value || Math.floor(Date.now() / 1000)).trim();
      const rentCollector = $('createRentCollector').value.trim();

      const members = state.createMembers.map((m) => {
        const key = String(m.key || '').trim();
        const permissions = (m.initiate ? PERM_INITIATE : 0) | (m.vote ? PERM_VOTE : 0) | (m.execute ? PERM_EXECUTE : 0);
        return { key, permissions };
      }).filter((m) => m.key);

      if (!members.length) throw new Error('Add at least one member address.');
      for (const m of members) {
        if (!isValidAddress(m.key)) throw new Error(`Invalid member address: ${m.key}`);
        if (m.permissions === 0) throw new Error(`Select at least one permission for ${shortAddr(m.key, 6, 4)}.`);
      }
      if (!Number.isInteger(threshold) || threshold < 1 || threshold > members.length) {
        throw new Error(`Threshold must be between 1 and ${members.length}.`);
      }
      if (rentCollector && !isValidAddress(rentCollector)) {
        throw new Error('Rent collector must be a valid base58 address.');
      }

      btn.disabled = true;
      btn.textContent = 'Building & signing…';

      const body = {
        creator,
        salt,
        threshold,
        timeLock,
        members,
      };
      if (rentCollector) body.rentCollector = rentCollector;

      const built = await apiPost('/api/squads/build/create', body);
      const tx = await Edge.buildTxFromApiInstructions(built, creator);
      const sent = await W.signAndSendEdgenet(tx);
      const sig = extractSig(sent);
      const newMs = built?.derived?.multisig || '';

      setAlert(
        'createResult',
        `Multisig created: <strong class="sq-addr-mono">${escapeHtml(newMs)}</strong><br>${resultSigHtml('Confirmed', sig)}`,
        'ok',
      );
      if (toast) toast('Multisig deployed!', 'ok', 3500);

      // Reset salt so another create won't collide
      $('createSalt').value = String(Number(salt) + 1 || Math.floor(Date.now() / 1000));

      if (newMs) {
        await selectMultisig(newMs);
      }
      await loadMemberSquads(true);
    } catch (err) {
      setAlert('createError', errText(err), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create Multisig';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Selected Multisig Workspace                                         */
  /* ------------------------------------------------------------------ */

  function setTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.sq-tab[data-tab]').forEach((b) => {
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    });
    document.querySelectorAll('[data-tab-panel]').forEach((p) => {
      p.hidden = p.dataset.tabPanel !== tab;
    });
  }

  async function selectMultisig(address) {
    const addr = String(address || '').trim();
    if (!addr || !isValidAddress(addr)) {
      setAlert('lookupError', 'Enter a valid base58 Multisig PDA address.');
      return;
    }
    setAlert('lookupError', '');
    clearWsAlerts();
    state.selectedAddress = addr;

    try {
      const url = new URL(window.location.href);
      url.searchParams.set('multisig', addr);
      window.history.replaceState({}, '', url.toString());
    } catch {}

    renderMyMultisigs();
    await refreshWorkspace();
  }

  async function refreshWorkspace() {
    if (!state.selectedAddress) return;
    const addr = state.selectedAddress;
    try {
      const [msRes, propsRes, batchesRes, limitsRes] = await Promise.all([
        apiGet(`/api/squads/multisig/${encodeURIComponent(addr)}`, { timeout: 12000 }),
        apiGet(`/api/squads/multisig/${encodeURIComponent(addr)}/proposals`, { timeout: 15000 }),
        apiGet(`/api/squads/multisig/${encodeURIComponent(addr)}/batches`, { timeout: 15000 }),
        apiGet(`/api/squads/multisig/${encodeURIComponent(addr)}/spending-limits`, { timeout: 12000 }),
      ]);
      state.multisig = msRes.multisig;
      state.programId = msRes.programId || state.spec?.programId || '';
      state.defaultVault = msRes.defaultVault;
      state.proposals = Array.isArray(propsRes?.proposals) ? propsRes.proposals : [];
      state.batches = Array.isArray(batchesRes?.batches) ? batchesRes.batches : [];
      state.spendingLimits = Array.isArray(limitsRes?.spendingLimits) ? limitsRes.spendingLimits : [];

      $('workspaceEmpty').hidden = true;
      $('workspaceCard').hidden = false;

      renderOverview(msRes);
      renderProposals();
      renderBatches();
      renderSpendingLimits();
      if (!state.bufferLegs.length) {
        state.bufferLegs = [{ recipient: '', amount: '' }];
      }
      renderBufferLegs();
    } catch (err) {
      setAlert('lookupError', `Could not load multisig ${escapeHtml(shortAddr(addr, 6, 4))}: ${errText(err)}`);
      if (!state.multisig) {
        $('workspaceEmpty').hidden = false;
        $('workspaceCard').hidden = true;
      }
    }
  }

  function renderOverview(msRes) {
    const ms = msRes.multisig;
    const vault = msRes.defaultVault || {};
    const members = Array.isArray(ms.members) ? ms.members : [];
    $('wsAddress').textContent = shortAddr(msRes.address, 8, 8);
    $('wsAddress').title = msRes.address;
    $('wsThresholdBadge').textContent = `${ms.threshold} of ${members.length}`;
    $('wsSubMeta').textContent = `Program ${shortAddr(msRes.programId, 6, 6)} · Salt ${ms.salt}`;
    $('wsExplorerLink').href = addressLink(msRes.address);

    $('wsVaultAddress').textContent = vault.address || '—';
    $('wsVaultBalance').textContent = formatLamports(vault.lamports ?? 0);
    $('vaultExplorerLink').href = vault.address ? addressLink(vault.address) : '/explorer';

    $('wsKpiThreshold').textContent = `${ms.threshold}/${members.length}`;
    $('wsKpiTimeLock').textContent = formatDuration(ms.timeLock);
    $('wsKpiTxIndex').textContent = String(ms.transactionIndex ?? 0);
    $('wsKpiStaleIndex').textContent = String(ms.staleTransactionIndex ?? 0);

    $('wsMembersCount').textContent = `${members.length} ${members.length === 1 ? 'member' : 'members'}`;
    $('wsMembersBody').innerHTML = members.map((m) => {
      const isYou = state.address && m.key === state.address;
      const isCreator = m.key === ms.creator;
      const role = [isCreator ? 'Creator' : '', isYou ? 'You' : ''].filter(Boolean).join(' · ') || 'Member';
      return `
        <tr>
          <td><span class="sq-addr-mono">${escapeHtml(m.key)}</span></td>
          <td>${permBadges(m.permissions)}</td>
          <td><span class="sq-pill ${isYou ? 'cyan' : 'slate'}">${escapeHtml(role)}</span></td>
        </tr>`;
    }).join('') || '<tr><td colspan="3" style="color:var(--sq-muted)">No members</td></tr>';

    $('wsCreator').textContent = ms.creator || '—';
    $('wsConfigAuth').textContent = ms.configAuthority === DEFAULT_PUBKEY ? 'Self-governed (default)' : (ms.configAuthority || '—');
    $('wsRentCollector').textContent = ms.rentCollector === DEFAULT_PUBKEY ? 'None (member/closer)' : (ms.rentCollector || '—');
    $('wsSaltBump').textContent = `${ms.salt ?? 0} / ${ms.bump ?? 0}`;

    $('tabProposalsCount').textContent = String(state.proposals.length);
    $('tabBatchesCount').textContent = String(state.batches.length);
    $('tabLimitsCount').textContent = String(state.spendingLimits.length);
  }

  /* ------------------------------------------------------------------ */
  /* Proposals & Voting Tab                                              */
  /* ------------------------------------------------------------------ */

  function renderProposals() {
    const el = $('proposalsList');
    if (!el) return;
    const filterVal = $('proposalFilter')?.value ?? 'all';
    const threshold = Number(state.multisig?.threshold || 1);
    const items = [...state.proposals]
      .sort((a, b) => Number(b.index) - Number(a.index))
      .filter((entry) => {
        if (filterVal === 'all') return true;
        return String(entry.proposal?.status ?? '') === filterVal;
      });

    if (!items.length) {
      el.innerHTML = '<div class="sq-empty">No matching proposals found.</div>';
      return;
    }

    el.innerHTML = items.map((entry) => {
      const p = entry.proposal;
      const idx = entry.index;
      const status = p ? Number(p.status) : null;
      const approved = p?.approved || [];
      const rejected = p?.rejected || [];
      const cancelled = p?.cancelled || [];
      const pct = Math.min(100, Math.round((approved.length / Math.max(1, threshold)) * 100));
      const isClosed = !p;

      let summary = 'No transaction data decoded';
      if (entry.transactionType === 'VaultTransaction' && entry.transaction) {
        summary = describeStoredInstructions(entry.transaction.instructions);
      } else if (entry.transactionType === 'ConfigTransaction' && entry.transaction) {
        summary = describeConfigActions(entry.transaction.actions);
      } else if (entry.transactionType === 'Batch' && entry.transaction) {
        summary = `Batch of ${entry.transaction.size} tx(s) · executed ${entry.transaction.executedTransactionIndex}/${entry.transaction.size}`;
      }

      const staleTxIndex = BigInt(state.multisig?.staleTransactionIndex ?? 0);
      const isStale = BigInt(idx) <= staleTxIndex;
      const isTerminal = status === 2 || status === 5 || status === 6;

      const canActivate = status === 0;
      const canVote = status === 1;
      const canCancel = status === 0 || status === 1 || status === 3;
      const canExecVault = (status === 3 || status === 4) && entry.transactionType === 'VaultTransaction';
      const canExecConfig = (status === 3 || status === 4) && entry.transactionType === 'ConfigTransaction';
      const canCloseVaultTx = (isTerminal || isStale || isClosed) && entry.transactionType === 'VaultTransaction' && Boolean(entry.transaction);
      const canCloseProposal = Boolean(p) && (isTerminal || isStale) && !canCloseVaultTx;

      return `
        <article class="sq-item-card">
          <div class="sq-item-head">
            <div class="sq-item-title">
              <span>Proposal #${escapeHtml(idx)}</span>
              ${isClosed ? '<span class="sq-pill slate">Closed (Rent Reclaimed)</span>' : statusPill(status, p.statusName)}
              ${isStale && !isTerminal && !isClosed ? '<span class="sq-pill amber">Stale</span>' : ''}
              ${entry.transactionType ? `<span class="sq-pill">${escapeHtml(entry.transactionType)}</span>` : ''}
            </div>
            <span class="sq-addr-mono" style="font-size:11.5px;color:var(--sq-subtle)">${escapeHtml(shortAddr(entry.proposalAddress, 6, 4))}</span>
          </div>

          <div class="sq-item-detail">${escapeHtml(summary)}</div>

          ${p ? `
          <div class="sq-vote-bar">
            <div class="sq-progress"><i style="width:${pct}%"></i></div>
            <span style="font-family:var(--mono);font-size:12px;color:#e2e8f0"><strong>${approved.length}</strong> / ${threshold} approvals</span>
            ${rejected.length ? `<span class="sq-pill rose">${rejected.length} rejected</span>` : ''}
            ${cancelled.length ? `<span class="sq-pill slate">${cancelled.length} cancelled</span>` : ''}
          </div>` : ''}

          <div class="sq-item-actions">
            ${canActivate ? `<button type="button" class="sq-btn sm cyan" data-prop-action="proposal-activate" data-tx-index="${escapeHtml(idx)}">Activate</button>` : ''}
            ${canVote ? `<button type="button" class="sq-btn sm success" data-prop-action="approve" data-tx-index="${escapeHtml(idx)}">Approve</button>` : ''}
            ${canVote ? `<button type="button" class="sq-btn sm danger" data-prop-action="reject" data-tx-index="${escapeHtml(idx)}">Reject</button>` : ''}
            ${canCancel ? `<button type="button" class="sq-btn sm ghost" data-prop-action="cancel" data-tx-index="${escapeHtml(idx)}">Cancel</button>` : ''}
            ${canExecVault ? `<button type="button" class="sq-btn sm primary" data-prop-action="execute" data-tx-index="${escapeHtml(idx)}">Execute Vault Tx</button>` : ''}
            ${canExecConfig ? `<button type="button" class="sq-btn sm primary" data-prop-action="config-tx-execute" data-tx-index="${escapeHtml(idx)}">Execute Config Tx</button>` : ''}
            ${canCloseVaultTx ? `<button type="button" class="sq-btn sm ghost" data-prop-action="vault-tx-close" data-tx-index="${escapeHtml(idx)}">Close Tx + Proposal</button>` : ''}
            ${canCloseProposal ? `<button type="button" class="sq-btn sm ghost" data-prop-action="proposal-close" data-tx-index="${escapeHtml(idx)}">Close &amp; Reclaim Rent</button>` : ''}
            <a class="sq-btn sm ghost" href="${escapeHtml(addressLink(entry.transactionAddress))}" target="_blank" rel="noopener">Account ↗</a>
          </div>
        </article>`;
    }).join('');
  }

  function resolveRentRecipient(fallback) {
    if (state.multisig?.rentCollector && state.multisig.rentCollector !== DEFAULT_PUBKEY) {
      return state.multisig.rentCollector;
    }
    return state.multisig?.creator || fallback;
  }

  async function runProposalAction(action, txIndex, multisigOverride = null) {
    clearWsAlerts();
    try {
      const member = requireWallet();
      const multisig = multisigOverride || state.selectedAddress;
      if (!multisig) throw new Error('No multisig selected.');

      let body;
      if (action === 'proposal-close' || action === 'vault-tx-close') {
        const rentRecipient = resolveRentRecipient(member);
        body = {
          closer: member,
          multisig,
          txIndex: String(txIndex),
          rentRecipient,
        };
      } else if (action === 'execute') {
        const entry = state.proposals.find((e) => String(e.index) === String(txIndex));
        const remainingAccounts = deriveRemainingAccountsForInstructions(entry?.transaction?.instructions || []);
        body = {
          member,
          multisig,
          txIndex: String(txIndex),
          remainingAccounts,
        };
      } else if (action === 'config-tx-execute') {
        const entry = state.proposals.find((e) => String(e.index) === String(txIndex));
        const remainingAccounts = await deriveConfigTxRemainingAccounts(
          entry?.transaction?.actions || [],
          multisig,
          state.multisig,
        );
        body = {
          member,
          multisig,
          txIndex: String(txIndex),
          remainingAccounts,
        };
      } else {
        body = {
          member,
          multisig,
          txIndex: String(txIndex),
        };
      }

      const res = await buildAndSend({ action, body }, member);
      setAlert('wsNotice', resultSigHtml(`${action} confirmed for Proposal #${txIndex}`, res.signature), 'ok');
      if (toast) toast(`Proposal #${txIndex}: ${action} confirmed`, 'ok', 3000);
      await Promise.all([refreshWorkspace(), loadMemberSquads(true)]);
    } catch (err) {
      setAlert('wsError', errText(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Native $PQSOL Vault Transfer Wizard                                 */
  /* ------------------------------------------------------------------ */

  async function handleVaultTransfer(e) {
    e.preventDefault();
    setAlert('transferError', '');
    setAlert('transferResult', '');
    const btn = $('transferSubmitBtn');
    try {
      const creator = requireWallet();
      if (!state.selectedAddress || !state.multisig) throw new Error('Select a multisig first.');
      const recipient = $('txRecipient').value.trim();
      const amountRaw = $('txAmount').value.trim();
      const vaultIndex = Number($('txVaultIndex').value || 0);
      const draft = Boolean($('txDraft').checked);

      if (!isValidAddress(recipient)) throw new Error('Enter a valid base58 recipient address.');
      const lamports = parseUnits(amountRaw, 9);
      if (lamports === null || lamports <= 0n) throw new Error('Enter a positive $PQSOL amount.');

      const vaultPda = state.defaultVault?.address;
      if (!vaultPda) throw new Error('Vault 0 PDA not available yet. Refresh multisig.');
      if (vaultIndex !== 0) {
        throw new Error('This wizard uses Vault 0 PDA. For other vault indices, use the Advanced JSON override in the Buffer uploader below.');
      }

      const nextTxIndex = (BigInt(state.multisig.transactionIndex || 0) + 1n).toString();
      const ix = makeNativeTransferIx(vaultPda, recipient, lamports);

      btn.disabled = true;
      btn.textContent = 'Building & signing…';

      const res = await buildAndSend([
        {
          action: 'vault-tx-create',
          body: {
            creator,
            multisig: state.selectedAddress,
            txIndex: nextTxIndex,
            vaultIndex,
            instructions: [ix],
          },
        },
        {
          action: 'proposal-create',
          body: {
            creator,
            multisig: state.selectedAddress,
            txIndex: nextTxIndex,
            draft,
          },
        },
      ], creator);

      setAlert(
        'transferResult',
        `Transfer proposal #${escapeHtml(nextTxIndex)} created for ${escapeHtml(formatLamports(lamports))} → ${escapeHtml(shortAddr(recipient, 6, 4))}.<br>${resultSigHtml('Confirmed', res.signature)}`,
        'ok',
      );
      $('txAmount').value = '';
      await Promise.all([refreshWorkspace(), loadMemberSquads(true)]);
    } catch (err) {
      setAlert('transferError', errText(err), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create Transfer Proposal';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Large Transaction Buffer Uploader                                   */
  /* ------------------------------------------------------------------ */

  function renderBufferLegs() {
    const el = $('bufferLegsList');
    if (!el) return;
    el.innerHTML = state.bufferLegs.map((leg, i) => `
      <div class="sq-leg-row" data-leg-idx="${i}">
        <input class="sq-input mono" data-leg-recipient="${i}" value="${escapeHtml(leg.recipient)}" placeholder="Recipient #${i + 1} base58 address" autocomplete="off" spellcheck="false" />
        <input class="sq-input mono" data-leg-amount="${i}" value="${escapeHtml(leg.amount)}" inputmode="decimal" placeholder="Amount PQSOL" autocomplete="off" />
        ${state.bufferLegs.length > 1 ? `<button type="button" class="sq-btn sm danger" data-remove-leg="${i}">×</button>` : '<span></span>'}
      </div>`).join('');
    updateBufferSizePreview();
  }

  function gatherBufferInstructions() {
    const custom = $('bufCustomJson')?.value?.trim();
    if (custom) {
      const parsed = JSON.parse(custom);
      if (!Array.isArray(parsed) || !parsed.length) throw new Error('Custom JSON must be a non-empty array of instructions.');
      return parsed;
    }
    const vaultPda = state.defaultVault?.address;
    if (!vaultPda) throw new Error('Vault 0 PDA unavailable.');
    const ixs = [];
    for (const leg of state.bufferLegs) {
      const recipient = String(leg.recipient || '').trim();
      const amount = String(leg.amount || '').trim();
      if (!recipient && !amount) continue;
      if (!isValidAddress(recipient)) throw new Error(`Invalid leg recipient: ${recipient}`);
      const lamports = parseUnits(amount, 9);
      if (lamports === null || lamports <= 0n) throw new Error(`Invalid leg amount: ${amount}`);
      ixs.push(makeNativeTransferIx(vaultPda, recipient, lamports));
    }
    if (!ixs.length) throw new Error('Add at least one valid transfer leg or provide custom instruction JSON.');
    return ixs;
  }

  function updateBufferSizePreview() {
    const el = $('bufSizePreview');
    if (!el) return;
    try {
      const ixs = gatherBufferInstructions();
      const bytes = encodeStoredInstructionsClient(ixs);
      const maxBuf = Number(state.spec?.maxTxBufferSize || 4096);
      const firstLimit = 780;
      const chunkLimit = 850;
      const extra = bytes.length > firstLimit ? Math.ceil((bytes.length - firstLimit) / chunkLimit) : 0;
      el.textContent = `Encoded payload: ${bytes.length} / ${maxBuf} B · ${1 + extra} buffer tx(s) + finalize + proposal`;
    } catch {
      el.textContent = 'Encoded payload: —';
    }
  }

  async function handleBufferSubmit(e) {
    e.preventDefault();
    setAlert('bufError', '');
    const logEl = $('bufLog');
    const btn = $('bufSubmitBtn');
    const log = (line) => {
      logEl.hidden = false;
      logEl.textContent = logEl.textContent ? `${logEl.textContent}\n${line}` : line;
    };
    logEl.textContent = '';
    logEl.hidden = true;

    try {
      const creator = requireWallet();
      if (!state.selectedAddress || !state.multisig) throw new Error('Select a multisig first.');
      const bufferIndex = Number($('bufIndex').value || 0);
      const vaultIndex = Number($('bufVaultIndex').value || 0);
      const maxBuf = Number(state.spec?.maxTxBufferSize || 4096);

      const instructions = gatherBufferInstructions();
      const payload = encodeStoredInstructionsClient(instructions);
      if (payload.length === 0 || payload.length > maxBuf) {
        throw new Error(`Payload size ${payload.length} B exceeds on-chain buffer limit (${maxBuf} B).`);
      }

      const hashHex = await sha256Hex(payload);
      const firstChunkLimit = 780;
      const chunkLimit = 850;
      const initialChunk = payload.subarray(0, Math.min(payload.length, firstChunkLimit));
      const nextTxIndex = (BigInt(state.multisig.transactionIndex || 0) + 1n).toString();

      btn.disabled = true;
      btn.textContent = 'Staging buffer…';

      log(`[1] buffer-create: ${payload.length} B total, SHA-256 ${hashHex.slice(0, 16)}…, initial ${initialChunk.length} B`);
      const createRes = await buildAndSend({
        action: 'buffer-create',
        body: {
          creator,
          multisig: state.selectedAddress,
          bufferIndex,
          vaultIndex,
          finalBufferHash: hashHex,
          finalBufferSize: payload.length,
          initialChunk: bytesToBase64(initialChunk),
        },
      }, creator);
      log(`    ✓ ${createRes.signature}`);

      let step = 2;
      for (let off = initialChunk.length; off < payload.length; off += chunkLimit) {
        const chunk = payload.subarray(off, Math.min(payload.length, off + chunkLimit));
        log(`[${step}] buffer-extend: offset ${off}, ${chunk.length} B`);
        const extRes = await buildAndSend({
          action: 'buffer-extend',
          body: {
            creator,
            multisig: state.selectedAddress,
            bufferIndex,
            chunk: bytesToBase64(chunk),
          },
        }, creator);
        log(`    ✓ ${extRes.signature}`);
        step += 1;
      }

      log(`[${step}] vault-tx-from-buffer + proposal-create (txIndex #${nextTxIndex})`);
      const finRes = await buildAndSend([
        {
          action: 'vault-tx-from-buffer',
          body: {
            creator,
            multisig: state.selectedAddress,
            txIndex: nextTxIndex,
            bufferIndex,
          },
        },
        {
          action: 'proposal-create',
          body: {
            creator,
            multisig: state.selectedAddress,
            txIndex: nextTxIndex,
            draft: false,
          },
        },
      ], creator);
      log(`    ✓ ${finRes.signature}`);
      log(`Done! Proposal #${nextTxIndex} is now Active.`);

      $('bufIndex').value = String((bufferIndex + 1) % 256);
      await Promise.all([refreshWorkspace(), loadMemberSquads(true)]);
    } catch (err) {
      setAlert('bufError', errText(err), 'error');
      log(`✗ ${err?.message || err}`);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Stage Buffer & Create Proposal';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Batches Tab                                                         */
  /* ------------------------------------------------------------------ */

  function renderBatches() {
    const el = $('batchesList');
    if (!el) return;
    if (!state.batches.length) {
      el.innerHTML = '<div class="sq-empty">No batches created for this multisig yet.</div>';
      return;
    }

    el.innerHTML = [...state.batches].sort((a, b) => Number(b.index) - Number(a.index)).map((entry) => {
      const b = entry.batch;
      const p = entry.proposal;
      const executed = Number(b.executedTransactionIndex || 0);
      const size = Number(b.size || 0);
      const nextExecIdx = executed + 1;
      const canExecNext = p && (Number(p.status) === 3 || Number(p.status) === 4) && nextExecIdx <= size;
      const canAddTx = !p || Number(p.status) === 0 || Number(p.status) === 1;
      const staleTxIndex = BigInt(state.multisig?.staleTransactionIndex ?? 0);
      const isStale = BigInt(entry.index) <= staleTxIndex;
      const isTerminal = p && (Number(p.status) === 2 || Number(p.status) === 5 || Number(p.status) === 6);
      const canCloseBatch = Boolean(isTerminal || isStale || !p);

      const txsHtml = (entry.transactions || []).map((t) => {
        const done = Number(t.txIdx) <= executed;
        return `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 10px;border-radius:8px;background:rgba(17,24,39,0.7);border:1px solid var(--sq-border);margin-top:6px;font-size:12px;flex-wrap:wrap">
            <span style="font-family:var(--mono);color:#cbd5e1">Tx #${escapeHtml(t.txIdx)}: ${escapeHtml(describeStoredInstructions(t.instructions))}</span>
            <div style="display:flex;gap:6px;align-items:center">
              ${done ? '<span class="sq-pill green">Executed</span>' : (canExecNext && Number(t.txIdx) === nextExecIdx ? `<button type="button" class="sq-btn sm primary" data-batch-exec="${escapeHtml(entry.index)}" data-batch-tx-idx="${escapeHtml(t.txIdx)}">Execute #${escapeHtml(t.txIdx)}</button>` : '<span class="sq-pill slate">Queued</span>')}
              ${canCloseBatch ? `<button type="button" class="sq-btn sm ghost" data-batch-close="${escapeHtml(entry.index)}" data-batch-tx-idx="${escapeHtml(t.txIdx)}">Close Batch Tx #${escapeHtml(t.txIdx)}</button>` : ''}
            </div>
          </div>`;
      }).join('');

      return `
        <article class="sq-item-card">
          <div class="sq-item-head">
            <div class="sq-item-title">
              <span>Batch #${escapeHtml(entry.index)}</span>
              ${p ? statusPill(p.status, p.statusName) : '<span class="sq-pill slate">No Proposal</span>'}
              ${isStale && !isTerminal ? '<span class="sq-pill amber">Stale</span>' : ''}
              <span class="sq-pill cyan">${executed}/${size} executed</span>
            </div>
            <span class="sq-addr-mono" style="font-size:11.5px;color:var(--sq-subtle)">Vault #${escapeHtml(b.vaultIndex)}</span>
          </div>

          <div>${txsHtml || '<div class="sq-card-sub">No transactions added yet.</div>'}</div>

          ${canCloseBatch ? `
          <div class="sq-item-actions">
            <button type="button" class="sq-btn sm ghost" data-batch-close="${escapeHtml(entry.index)}" data-batch-tx-idx="0">Close Batch + Proposal</button>
          </div>` : ''}

          ${canAddTx ? `
          <div class="sq-divider" style="margin:8px 0"></div>
          <form class="sq-leg-row" data-batch-add-form="${escapeHtml(entry.index)}" data-batch-next-tx="${escapeHtml(size + 1)}">
            <input class="sq-input mono" name="recipient" placeholder="Recipient address for Tx #${escapeHtml(size + 1)}" required />
            <input class="sq-input mono" name="amount" inputmode="decimal" placeholder="Amount PQSOL" required />
            <button type="submit" class="sq-btn sm cyan">+ Add Tx</button>
          </form>` : ''}
        </article>`;
    }).join('');
  }

  async function handleBatchCreate(e) {
    e.preventDefault();
    setAlert('batchError', '');
    setAlert('batchResult', '');
    const btn = $('batchCreateBtn');
    try {
      const creator = requireWallet();
      if (!state.selectedAddress || !state.multisig) throw new Error('Select a multisig first.');
      const vaultIndex = Number($('batchVaultIndex').value || 0);
      const withProposal = Boolean($('batchWithProposal').checked);
      const nextTxIndex = (BigInt(state.multisig.transactionIndex || 0) + 1n).toString();

      btn.disabled = true;
      btn.textContent = 'Creating…';

      const actions = [{
        action: 'batch-create',
        body: { creator, multisig: state.selectedAddress, txIndex: nextTxIndex, vaultIndex },
      }];
      if (withProposal) {
        actions.push({
          action: 'proposal-create',
          body: { creator, multisig: state.selectedAddress, txIndex: nextTxIndex, draft: false },
        });
      }
      const res = await buildAndSend(actions, creator);
      setAlert('batchResult', `Batch #${escapeHtml(nextTxIndex)} created.<br>${resultSigHtml('Confirmed', res.signature)}`, 'ok');
      await Promise.all([refreshWorkspace(), loadMemberSquads(true)]);
    } catch (err) {
      setAlert('batchError', errText(err), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create Batch';
    }
  }

  async function handleBatchAddTx(form) {
    setAlert('batchError', '');
    setAlert('batchResult', '');
    try {
      const creator = requireWallet();
      const batchIndex = form.dataset.batchAddForm;
      const txIdx = Number(form.dataset.batchNextTx);
      const recipient = form.querySelector('[name="recipient"]').value.trim();
      const amountRaw = form.querySelector('[name="amount"]').value.trim();
      if (!isValidAddress(recipient)) throw new Error('Enter a valid recipient address.');
      const lamports = parseUnits(amountRaw, 9);
      if (lamports === null || lamports <= 0n) throw new Error('Enter a positive $PQSOL amount.');
      const vaultPda = state.defaultVault?.address;
      if (!vaultPda) throw new Error('Vault 0 PDA not available.');

      const res = await buildAndSend({
        action: 'batch-add-tx',
        body: {
          creator,
          multisig: state.selectedAddress,
          batchIndex: String(batchIndex),
          txIdx,
          instructions: [makeNativeTransferIx(vaultPda, recipient, lamports)],
        },
      }, creator);
      setAlert('batchResult', `Added Tx #${txIdx} to Batch #${batchIndex}.<br>${resultSigHtml('Confirmed', res.signature)}`, 'ok');
      await refreshWorkspace();
    } catch (err) {
      setAlert('batchError', errText(err), 'error');
    }
  }

  async function handleBatchExecuteTx(batchIndex, txIdx) {
    clearWsAlerts();
    try {
      const member = requireWallet();
      const entry = state.batches.find((b) => String(b.index) === String(batchIndex));
      const btx = entry?.transactions?.find((t) => String(t.txIdx) === String(txIdx));
      const remainingAccounts = deriveRemainingAccountsForInstructions(btx?.instructions || []);

      const res = await buildAndSend({
        action: 'batch-execute-tx',
        body: {
          member,
          multisig: state.selectedAddress,
          batchIndex: String(batchIndex),
          txIdx: Number(txIdx),
          remainingAccounts,
        },
      }, member);
      setAlert('wsNotice', resultSigHtml(`Batch #${batchIndex} Tx #${txIdx} executed`, res.signature), 'ok');
      await refreshWorkspace();
    } catch (err) {
      setAlert('wsError', errText(err), 'error');
    }
  }

  async function handleBatchClose(batchIndex, batchTxIdx) {
    clearWsAlerts();
    setAlert('batchError', '');
    setAlert('batchResult', '');
    try {
      const closer = requireWallet();
      if (!state.selectedAddress) throw new Error('No multisig selected.');
      const slot = Number(batchTxIdx ?? 0);
      const rentRecipient = resolveRentRecipient(closer);
      const res = await buildAndSend({
        action: 'batch-close',
        body: {
          closer,
          multisig: state.selectedAddress,
          batchIndex: String(batchIndex),
          batchTxIdx: slot,
          rentRecipient,
        },
      }, closer);
      const label = slot === 0
        ? `Closed Batch #${batchIndex} + Proposal & reclaimed rent`
        : `Closed Batch #${batchIndex} Tx #${slot} & reclaimed rent`;
      setAlert('batchResult', resultSigHtml(label, res.signature), 'ok');
      setAlert('wsNotice', resultSigHtml(label, res.signature), 'ok');
      if (toast) toast(label, 'ok', 3000);
      await Promise.all([refreshWorkspace(), loadMemberSquads(true)]);
    } catch (err) {
      setAlert('batchError', errText(err), 'error');
      setAlert('wsError', errText(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Spending Limits Tab                                                 */
  /* ------------------------------------------------------------------ */

  function renderSpendingLimits() {
    const el = $('limitsList');
    if (!el) return;
    if (!state.spendingLimits.length) {
      el.innerHTML = '<div class="sq-empty">No spending limits configured for this multisig.</div>';
      return;
    }

    el.innerHTML = state.spendingLimits.map((sl) => {
      const amt = BigInt(sl.amount || 0);
      const rem = BigInt(sl.remainingAmount || 0);
      const pct = amt > 0n ? Number((rem * 100n) / amt) : 0;
      const dests = (sl.destinations || []).length
        ? sl.destinations.map((d) => shortAddr(d, 5, 4)).join(', ')
        : 'Any destination';
      const mems = (sl.members || []).map((m) => shortAddr(m, 5, 4)).join(', ');

      return `
        <article class="sq-item-card">
          <div class="sq-item-head">
            <div class="sq-item-title">
              <span>${escapeHtml(formatLamports(rem))} / ${escapeHtml(formatLamports(amt))}</span>
              <span class="sq-pill cyan">${escapeHtml(sl.periodName || PERIOD_NAMES[sl.period] || 'Period')}</span>
              <span class="sq-pill slate">Vault #${escapeHtml(sl.vaultIndex)}</span>
            </div>
            <span class="sq-addr-mono" style="font-size:11.5px;color:var(--sq-subtle)">${escapeHtml(shortAddr(sl.address, 6, 4))}</span>
          </div>

          <div class="sq-progress"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></div>

          <div class="sq-item-detail">
            Members: ${escapeHtml(mems || '—')} · Destinations: ${escapeHtml(dests)}
          </div>

          <form class="sq-leg-row" data-sl-use-form="${escapeHtml(sl.address)}" data-sl-vault="${escapeHtml(sl.vaultIndex)}">
            <input class="sq-input mono" name="destination" placeholder="Recipient address" required />
            <input class="sq-input mono" name="amount" inputmode="decimal" placeholder="Amount PQSOL" required />
            <div style="display:flex;gap:6px">
              <button type="submit" class="sq-btn sm success">Use Limit</button>
              <button type="button" class="sq-btn sm danger" data-sl-remove="${escapeHtml(sl.address)}">Remove</button>
            </div>
          </form>
        </article>`;
    }).join('');
  }

  function gatherSpendingLimitParams() {
    const member = requireWallet();
    const amountRaw = $('slAmount').value.trim();
    const lamports = parseUnits(amountRaw, 9);
    if (lamports === null || lamports <= 0n) throw new Error('Enter a positive limit amount in $PQSOL.');
    const period = Number($('slPeriod').value || 1);
    const vaultIndex = Number($('slVaultIndex').value || 0);
    const members = parseCsvAddresses($('slMembers').value);
    const finalMembers = members.length ? members : [member];
    for (const m of finalMembers) {
      if (!isValidAddress(m)) throw new Error(`Invalid member address: ${m}`);
    }
    const destinations = parseCsvAddresses($('slDestinations').value);
    for (const d of destinations) {
      if (!isValidAddress(d)) throw new Error(`Invalid destination address: ${d}`);
    }
    return {
      seed: randomSeedPubkeyBase58(),
      vaultIndex,
      mint: DEFAULT_PUBKEY,
      amount: lamports.toString(),
      period,
      members: finalMembers,
      destinations,
    };
  }

  async function handleSpendingLimitAdd(viaConfigProposal = false) {
    setAlert('slError', '');
    setAlert('slResult', '');
    try {
      const caller = requireWallet();
      if (!state.selectedAddress || !state.multisig) throw new Error('Select a multisig first.');
      const params = gatherSpendingLimitParams();

      if (viaConfigProposal) {
        const nextTxIndex = (BigInt(state.multisig.transactionIndex || 0) + 1n).toString();
        const res = await buildAndSend([
          {
            action: 'config-tx-create',
            body: {
              creator: caller,
              multisig: state.selectedAddress,
              txIndex: nextTxIndex,
              actions: [{ kind: 5, ...params }], // ACTION_ADD_SPENDING_LIMIT
            },
          },
          {
            action: 'proposal-create',
            body: {
              creator: caller,
              multisig: state.selectedAddress,
              txIndex: nextTxIndex,
              draft: false,
            },
          },
        ], caller);
        setAlert('slResult', `Config proposal #${escapeHtml(nextTxIndex)} created to add spending limit.<br>${resultSigHtml('Confirmed', res.signature)}`, 'ok');
      } else {
        const res = await buildAndSend({
          action: 'spending-limit-add',
          body: {
            multisig: state.selectedAddress,
            authority: caller,
            payer: caller,
            ...params,
          },
        }, caller);
        setAlert('slResult', `Spending limit added.<br>${resultSigHtml('Confirmed', res.signature)}`, 'ok');
      }
      $('slAmount').value = '';
      await refreshWorkspace();
    } catch (err) {
      setAlert('slError', errText(err), 'error');
    }
  }

  async function handleSpendingLimitUse(form) {
    setAlert('slError', '');
    setAlert('slResult', '');
    try {
      const member = requireWallet();
      const spendingLimit = form.dataset.slUseForm;
      const vaultIndex = Number(form.dataset.slVault || 0);
      const destination = form.querySelector('[name="destination"]').value.trim();
      const amountRaw = form.querySelector('[name="amount"]').value.trim();
      if (!isValidAddress(destination)) throw new Error('Enter a valid destination address.');
      const lamports = parseUnits(amountRaw, 9);
      if (lamports === null || lamports <= 0n) throw new Error('Enter a positive spend amount.');

      const res = await buildAndSend({
        action: 'spending-limit-use',
        body: {
          member,
          multisig: state.selectedAddress,
          spendingLimit,
          vaultIndex,
          destination,
          amount: lamports.toString(),
          decimals: 9,
        },
      }, member);
      setAlert('slResult', `Spent ${escapeHtml(formatLamports(lamports))} → ${escapeHtml(shortAddr(destination, 6, 4))}.<br>${resultSigHtml('Confirmed', res.signature)}`, 'ok');
      await refreshWorkspace();
    } catch (err) {
      setAlert('slError', errText(err), 'error');
    }
  }

  async function handleSpendingLimitRemove(spendingLimit) {
    setAlert('slError', '');
    setAlert('slResult', '');
    try {
      const authority = requireWallet();
      const res = await buildAndSend({
        action: 'spending-limit-remove',
        body: {
          multisig: state.selectedAddress,
          authority,
          spendingLimit,
          rentRecipient: authority,
        },
      }, authority);
      setAlert('slResult', `Spending limit removed & rent reclaimed.<br>${resultSigHtml('Confirmed', res.signature)}`, 'ok');
      await refreshWorkspace();
    } catch (err) {
      setAlert('slError', errText(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Event Binding & Init                                                */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    $('openCreateBtn')?.addEventListener('click', () => openCreatePanel(true));
    $('emptyCreateBtn')?.addEventListener('click', () => openCreatePanel(true));
    $('closeCreateBtn')?.addEventListener('click', () => openCreatePanel(false));

    $('lookupForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      selectMultisig($('lookupAddress').value.trim());
    });

    $('refreshMemberBtn')?.addEventListener('click', () => loadMemberSquads(true));
    $('refreshWsBtn')?.addEventListener('click', () => refreshWorkspace());
    $('refreshProposalsBtn')?.addEventListener('click', () => refreshWorkspace());
    $('refreshBatchesBtn')?.addEventListener('click', () => refreshWorkspace());
    $('refreshLimitsBtn')?.addEventListener('click', () => refreshWorkspace());

    $('copyMsBtn')?.addEventListener('click', (e) => copyWithFeedback(state.selectedAddress, e.currentTarget));
    $('copyVaultBtn')?.addEventListener('click', (e) => copyWithFeedback(state.defaultVault?.address, e.currentTarget));

    $('proposalFilter')?.addEventListener('change', () => renderProposals());

    // Tabs
    document.querySelectorAll('.sq-tab[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setTab(btn.dataset.tab));
    });

    // My multisigs delegation
    $('myMultisigsList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-select-ms]');
      if (btn) selectMultisig(btn.dataset.selectMs);
    });

    // Pending inbox delegation
    $('pendingInboxList')?.addEventListener('click', (e) => {
      const openBtn = e.target.closest('[data-inbox-open]');
      if (openBtn) {
        selectMultisig(openBtn.dataset.inboxOpen).then(() => setTab('proposals'));
        return;
      }
      const approveBtn = e.target.closest('[data-inbox-approve]');
      if (approveBtn) {
        runProposalAction('approve', approveBtn.dataset.txIndex, approveBtn.dataset.inboxApprove);
      }
    });

    // Create multisig member rows
    $('addMemberRowBtn')?.addEventListener('click', () => {
      if (state.createMembers.length >= 16) return;
      state.createMembers.push({ key: '', initiate: true, vote: true, execute: true });
      renderCreateMembers();
    });
    $('createMembersList')?.addEventListener('input', (e) => {
      const idx = e.target.dataset.memberKey;
      if (idx !== undefined && state.createMembers[Number(idx)]) {
        state.createMembers[Number(idx)].key = e.target.value;
      }
    });
    $('createMembersList')?.addEventListener('change', (e) => {
      const spec = e.target.dataset.memberPerm;
      if (spec) {
        const [idxStr, perm] = spec.split(':');
        const m = state.createMembers[Number(idxStr)];
        if (m) m[perm] = e.target.checked;
      }
    });
    $('createMembersList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove-member]');
      if (btn) {
        state.createMembers.splice(Number(btn.dataset.removeMember), 1);
        renderCreateMembers();
      }
    });
    $('createForm')?.addEventListener('submit', handleCreateMultisig);

    // Proposals actions
    $('proposalsList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-prop-action]');
      if (!btn) return;
      runProposalAction(btn.dataset.propAction, btn.dataset.txIndex);
    });

    // Native vault transfer form
    $('transferForm')?.addEventListener('submit', handleVaultTransfer);

    // Buffer legs & form
    $('addBufferLegBtn')?.addEventListener('click', () => {
      if (state.bufferLegs.length >= 8) return;
      state.bufferLegs.push({ recipient: '', amount: '' });
      renderBufferLegs();
    });
    $('bufferLegsList')?.addEventListener('input', (e) => {
      if (e.target.dataset.legRecipient !== undefined) {
        state.bufferLegs[Number(e.target.dataset.legRecipient)].recipient = e.target.value;
        updateBufferSizePreview();
      }
      if (e.target.dataset.legAmount !== undefined) {
        state.bufferLegs[Number(e.target.dataset.legAmount)].amount = e.target.value;
        updateBufferSizePreview();
      }
    });
    $('bufferLegsList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove-leg]');
      if (btn) {
        state.bufferLegs.splice(Number(btn.dataset.removeLeg), 1);
        renderBufferLegs();
      }
    });
    $('bufCustomJson')?.addEventListener('input', updateBufferSizePreview);
    $('bufferForm')?.addEventListener('submit', handleBufferSubmit);

    // Batches
    $('batchCreateForm')?.addEventListener('submit', handleBatchCreate);
    $('batchesList')?.addEventListener('submit', (e) => {
      const form = e.target.closest('[data-batch-add-form]');
      if (form) {
        e.preventDefault();
        handleBatchAddTx(form);
      }
    });
    $('batchesList')?.addEventListener('click', (e) => {
      const execBtn = e.target.closest('[data-batch-exec]');
      if (execBtn) {
        handleBatchExecuteTx(execBtn.dataset.batchExec, execBtn.dataset.batchTxIdx);
        return;
      }
      const closeBtn = e.target.closest('[data-batch-close]');
      if (closeBtn) {
        handleBatchClose(closeBtn.dataset.batchClose, closeBtn.dataset.batchTxIdx);
      }
    });

    // Spending Limits
    $('slAddForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleSpendingLimitAdd(false);
    });
    $('slAddConfigProposalBtn')?.addEventListener('click', () => handleSpendingLimitAdd(true));
    $('limitsList')?.addEventListener('submit', (e) => {
      const form = e.target.closest('[data-sl-use-form]');
      if (form) {
        e.preventDefault();
        handleSpendingLimitUse(form);
      }
    });
    $('limitsList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sl-remove]');
      if (btn) handleSpendingLimitRemove(btn.dataset.slRemove);
    });

    // Wallet change listener
    window.addEventListener('edgewallet:change', () => {
      loadMemberSquads(false);
      if (state.selectedAddress) refreshWorkspace();
    });
  }

  async function init() {
    bindEvents();
    state.bufferLegs = [{ recipient: '', amount: '' }];
    renderBufferLegs();

    await loadSpec();

    const params = new URLSearchParams(window.location.search);
    const msParam = params.get('multisig') || params.get('address');
    if (msParam && isValidAddress(msParam)) {
      $('lookupAddress').value = msParam;
      await selectMultisig(msParam);
    }

    await loadMemberSquads(false);
  }

  init();
})();
