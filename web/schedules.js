/* Cadence: scheduled & conditional $PQSOL payments via edge-escrow. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const {
    apiGet, fmt, parseUnits, escapeHtml, copyPill, txLink, addressLink, isValidAddress,
    loadSolanaWeb3, latestBlockhash, pdaWithSdk, parseAddressBytes, rpcCall, toU64,
    base58Encode, base58Decode, base64ToBytes, toast,
  } = Edge;
  const $ = (id) => document.getElementById(id);

  const DEFAULT_PROGRAM_ID = '6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS';
  const SYSTEM_PROGRAM = '11111111111111111111111111111111';
  const ESCROW_SEED = 'escrow';
  const VAULT_SEED = 'escrow-vault';
  const DISCRIMINATOR = 'EDGESC01';
  const MAX_MEMO_BYTES = 55;
  const LAMPORTS_PER_EDGE = 1e9;
  const KNOWN_KEY = 'edgenet:cadence:escrows:v1';
  const CREATE_LOG_RE = /EDGE_SCHEDULE_CREATE:([1-9A-HJ-NP-Za-km-z]{32,44}):/;

  const state = {
    programId: DEFAULT_PROGRAM_ID,
    sdk: null,
    known: new Set(),
    schedules: [],
    currentSlot: null,
    filter: 'all',
    busy: false,
    actionBusy: '',
    scheduleId: 0n,
    revocable: 0,
    loading: true,
    error: '',
    directoryError: '',
    summarySeq: 0,
    lastRefreshRequest: 0,
    activeHop: 0,
  };

  function renderSchedHopMap() {
    const nodesHost = $('schedHopNodes');
    const detailEl = $('schedHopDetail');
    if (!nodesHost || !detailEl) return;
    const progShort = fmt.shortAddr(state.programId, 6, 6);
    const slotText = state.currentSlot != null ? `slot #${fmt.slot(state.currentSlot)}` : 'live L1 clock';
    const hops = [
      {
        title: 'PQ Wallet',
        detail: `Your ML-DSA-44 or Ed25519 wallet signs a single CreateSchedule instruction targeting <code>${escapeHtml(progShort)}</code>. Conditions and cancellability are locked immutably at creation.`,
      },
      {
        title: 'Escrow PDA',
        detail: `<code>edge-escrow</code> initializes a 188-byte <code>EDGESC01</code> metadata PDA and moves your exact native $PQSOL amount into a separate system-owned vault PDA so rent and principal never mix.`,
      },
      {
        title: 'Agave 5 Clock',
        detail: `Every claim verifies on-chain Unix time, Agave 5 slot height (currently ${escapeHtml(slotText)}), and optional recipient minimum balance directly against live L1 sysvars.`,
      },
      {
        title: 'Claim Release',
        detail: `Once every condition holds, any wallet or keeper can crank Claim to release funds straight to the recipient. If marked Cancellable, only the original sender can cancel before claim.`,
      },
    ];
    const active = Math.max(0, Math.min(hops.length - 1, state.activeHop));
    state.activeHop = active;
    nodesHost.querySelectorAll('[data-hop]').forEach((btn) => {
      const isAct = Number(btn.dataset.hop) === active;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    });
    detailEl.innerHTML = `<strong>Hop 0${active + 1} · ${escapeHtml(hops[active].title)}:</strong> ${hops[active].detail}`;
  }

  function resetSchedRail() {
    const rail = $('schedSettleRail');
    if (!rail) return;
    const defs = ['Derive PDAs', 'Wallet approval', '200 ms slot', 'Escrow live'];
    rail.querySelectorAll('.settle-step').forEach((el, i) => {
      el.classList.remove('is-active', 'is-done', 'is-error');
      const s = el.querySelector('small');
      if (s && defs[i]) s.textContent = defs[i];
    });
  }

  function setSchedRailStep(index, status, note) {
    const rail = $('schedSettleRail');
    if (!rail) return;
    rail.querySelectorAll('.settle-step').forEach((el, i) => {
      if (i < index && status !== 'error') {
        el.classList.remove('is-active', 'is-error');
        el.classList.add('is-done');
      } else if (i === index) {
        el.classList.remove('is-active', 'is-done', 'is-error');
        if (status === 'active') el.classList.add('is-active');
        else if (status === 'done') el.classList.add('is-done');
        else if (status === 'error') el.classList.add('is-error');
        const s = el.querySelector('small');
        if (s && note) s.textContent = note;
      }
    });
  }

  function showError(message) {
    const el = $('scheduleError');
    el.hidden = !message;
    el.textContent = message || '';
  }
  function showDirectoryError(message) {
    state.directoryError = message || '';
    const el = $('directoryError');
    el.hidden = !message;
    el.textContent = message || '';
  }
  function writeU64LE(bytes, offset, value) {
    let v = toU64(value);
    for (let i = 0; i < 8; i += 1) {
      bytes[offset + i] = Number(v & 0xffn);
      v >>= 8n;
    }
  }
  function u64leBytes(value) {
    const bytes = new Uint8Array(8);
    writeU64LE(bytes, 0, value);
    return bytes;
  }
  function readU64LE(bytes, offset) {
    let v = 0n;
    for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(bytes[offset + i]);
    return v;
  }
  function newScheduleId() {
    const rand = new Uint32Array(1);
    if (window.crypto?.getRandomValues) window.crypto.getRandomValues(rand);
    else rand[0] = Math.floor(Math.random() * 0xffffffff);
    return BigInt(Date.now()) * 1000n + BigInt(rand[0] % 1000);
  }
  function loadKnown() {
    try {
      const parsed = JSON.parse(localStorage.getItem(KNOWN_KEY) || '[]');
      if (Array.isArray(parsed)) {
        for (const addr of parsed) if (isValidAddress(addr)) state.known.add(addr);
      }
    } catch {}
  }
  function saveKnown() {
    try {
      localStorage.setItem(KNOWN_KEY, JSON.stringify([...state.known].slice(-500)));
    } catch {}
  }
  async function ensureSdk() {
    if (!state.sdk) state.sdk = await loadSolanaWeb3();
    return state.sdk;
  }
  function derivePdasSync(sdk, programId, sender, scheduleId) {
    const escrowPda = pdaWithSdk(sdk, programId, [
      ESCROW_SEED,
      parseAddressBytes(sender),
      u64leBytes(scheduleId),
    ]).address;
    const vaultPda = pdaWithSdk(sdk, programId, [
      VAULT_SEED,
      parseAddressBytes(escrowPda),
    ]).address;
    return { escrowPda, vaultPda };
  }
  function makeInstruction(sdk, programId, accounts, data) {
    return new sdk.TransactionInstruction({
      programId: new sdk.PublicKey(programId),
      keys: accounts.map(([pubkey, isSigner, isWritable]) => ({
        pubkey: new sdk.PublicKey(pubkey),
        isSigner,
        isWritable,
      })),
      data,
    });
  }
  async function buildTx(sdk, feePayer, instructions) {
    const tx = new sdk.Transaction();
    tx.feePayer = new sdk.PublicKey(feePayer);
    tx.recentBlockhash = await latestBlockhash();
    for (const ix of instructions) tx.add(ix);
    return tx;
  }

  /* ---------------- encoding / decoding ---------------- */
  function encodeCreateScheduleData(input) {
    const memoBytes = new TextEncoder().encode(input.memo || '');
    if (memoBytes.length > MAX_MEMO_BYTES) throw new Error('Memo must be at most 55 UTF-8 bytes.');
    const data = new Uint8Array(43 + memoBytes.length);
    data[0] = 0;
    writeU64LE(data, 1, input.scheduleId);
    writeU64LE(data, 9, input.amountLamports);
    writeU64LE(data, 17, input.unlockTimestamp);
    writeU64LE(data, 25, input.unlockSlot);
    writeU64LE(data, 33, input.minRecipientBalance);
    data[41] = input.cancellable ? 1 : 0;
    data[42] = memoBytes.length;
    data.set(memoBytes, 43);
    return data;
  }
  function decodeEscrowAccount(bytes, escrowPda, vaultPda) {
    if (!bytes || bytes.length < 188) return null;
    if (new TextDecoder().decode(bytes.subarray(0, 8)) !== DISCRIMINATOR) return null;
    const memoLen = bytes[132];
    if (memoLen > MAX_MEMO_BYTES) return null;
    const rawTs = readU64LE(bytes, 88);
    return {
      escrowPda,
      vaultPda,
      sender: base58Encode(bytes.subarray(8, 40)),
      recipient: base58Encode(bytes.subarray(40, 72)),
      scheduleId: readU64LE(bytes, 72),
      amountLamports: readU64LE(bytes, 80),
      unlockTimestamp: rawTs >= 1n << 63n ? rawTs - (1n << 64n) : rawTs,
      unlockSlot: readU64LE(bytes, 96),
      minRecipientBalance: readU64LE(bytes, 104),
      createdSlot: readU64LE(bytes, 112),
      settledSlot: readU64LE(bytes, 120),
      status: bytes[128],
      cancellable: bytes[129],
      memo: new TextDecoder().decode(bytes.subarray(133, 133 + memoLen)),
    };
  }
  function edgeNum(raw) {
    return Number(raw) / LAMPORTS_PER_EDGE;
  }
  function buildSchedule(d, ctx) {
    const locked = d.status === 0;
    const timestampMet = d.unlockTimestamp <= 0n || BigInt(ctx.currentTimestamp) >= d.unlockTimestamp;
    const slotMet = d.unlockSlot === 0n || (ctx.currentSlot != null && BigInt(ctx.currentSlot) >= d.unlockSlot);
    const balanceMet = d.minRecipientBalance === 0n || (ctx.recipientLamports != null && ctx.recipientLamports >= d.minRecipientBalance);
    const claimable = locked && timestampMet && slotMet && balanceMet;
    const statusLabel = d.status === 1 ? 'claimed' : d.status === 2 ? 'cancelled' : claimable ? 'claimable' : 'locked';
    return {
      escrowPda: d.escrowPda,
      vaultPda: d.vaultPda,
      sender: d.sender,
      recipient: d.recipient,
      scheduleId: d.scheduleId.toString(),
      amountLamports: d.amountLamports.toString(),
      amountEdge: edgeNum(d.amountLamports),
      unlockTimestamp: Number(d.unlockTimestamp),
      unlockSlot: Number(d.unlockSlot),
      minRecipientBalance: d.minRecipientBalance.toString(),
      minRecipientBalanceEdge: edgeNum(d.minRecipientBalance),
      createdSlot: Number(d.createdSlot),
      settledSlot: Number(d.settledSlot),
      status: d.status,
      statusLabel,
      cancellable: d.cancellable === 1,
      claimable,
      timestampMet, slotMet, balanceMet,
      recipientBalanceLamports: ctx.recipientLamports == null ? null : ctx.recipientLamports.toString(),
      recipientBalanceEdge: ctx.recipientLamports == null ? null : edgeNum(ctx.recipientLamports),
      conditions: {
        unlockTimestamp: Number(d.unlockTimestamp),
        unlockSlot: Number(d.unlockSlot),
        minRecipientBalance: d.minRecipientBalance.toString(),
        minRecipientBalanceEdge: edgeNum(d.minRecipientBalance),
      },
      memo: d.memo,
    };
  }

  /* ---------------- on-chain discovery ---------------- */
  function extractEscrowsFromTx(tx, programId) {
    const found = [];
    if (!tx || tx.meta?.err) return found;
    const add = (addr) => {
      if (isValidAddress(addr) && !found.includes(addr)) found.push(addr);
    };
    for (const line of tx.meta?.logMessages ?? []) {
      const m = CREATE_LOG_RE.exec(String(line));
      if (m) add(m[1]);
    }
    const msg = tx.transaction?.message ?? tx.message ?? {};
    const staticKeys = msg.staticAccountKeys ?? msg.accountKeys ?? [];
    const loaded = tx.meta?.loadedAddresses ?? {};
    const keys = [...staticKeys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])];
    const keyStr = (k) => (typeof k === 'string' ? k : k && typeof k.toBase58 === 'function' ? k.toBase58() : '');
    for (const ix of msg.compiledInstructions ?? msg.instructions ?? []) {
      if (keyStr(keys[ix?.programIdIndex]) !== programId) continue;
      const accounts = ix.accountKeyIndexes ?? ix.accounts ?? [];
      if (!accounts || accounts.length <= 2) continue;
      let data = ix.data;
      if (typeof data === 'string') data = base58Decode(data);
      else if (Array.isArray(data)) data = Uint8Array.from(data);
      if (!data || data.length === 0 || data[0] !== 0) continue;
      add(keyStr(keys[accounts[2]]));
    }
    return found;
  }

  async function fetchSchedules() {
    try {
      const api = await apiGet('/api/schedules?force=1');
      if (api && Array.isArray(api.schedules)) {
        if (isValidAddress(api.escrowProgramId)) state.programId = api.escrowProgramId;
        if (Number.isSafeInteger(api.currentSlot)) state.currentSlot = api.currentSlot;
        for (const s of api.schedules) {
          if (isValidAddress(s?.escrowPda)) state.known.add(s.escrowPda);
        }
        saveKnown();
        state.schedules = api.schedules;
        return;
      }
    } catch {
      /* fall back to direct /rpc discovery */
    }
    const programId = state.programId;
    const [slotRes, sigRes] = await Promise.allSettled([
      rpcCall('getSlot', [{ commitment: 'confirmed' }]),
      rpcCall('getSignaturesForAddress', [programId, { limit: 100, commitment: 'confirmed' }]),
    ]);
    const slot = slotRes.status === 'fulfilled' ? Number(slotRes.value) : null;
    const currentSlot = Number.isSafeInteger(slot) ? slot : state.currentSlot;
    const sigs = sigRes.status === 'fulfilled' && Array.isArray(sigRes.value) ? sigRes.value : [];
    const txs = [];
    let cursor = 0;
    const workerCount = Math.min(6, sigs.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < sigs.length) {
        const entry = sigs[cursor++];
        if (!entry?.signature || entry.err) continue;
        try {
          const tx = await rpcCall('getTransaction', [
            entry.signature,
            { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 2 },
          ]);
          if (tx) txs.push(tx);
        } catch {}
      }
    }));
    for (const tx of txs) {
      for (const escrow of extractEscrowsFromTx(tx, programId)) state.known.add(escrow);
    }
    saveKnown();
    const escrowList = [...state.known].filter(isValidAddress).slice(-200);
    let infos = [];
    if (escrowList.length) {
      try {
        const res = await rpcCall('getMultipleAccounts', [escrowList, { encoding: 'base64', commitment: 'confirmed' }]);
        infos = Array.isArray(res?.value) ? res.value : [];
      } catch {}
    }
    const sdk = await ensureSdk();
    const decoded = [];
    escrowList.forEach((escrowPda, i) => {
      const info = infos[i];
      if (!info || (info.owner && info.owner !== programId)) return;
      const raw = Array.isArray(info.data) ? info.data[0] : info.data;
      if (typeof raw !== 'string') return;
      let bytes;
      try { bytes = base64ToBytes(raw); } catch { return; }
      const vaultPda = pdaWithSdk(sdk, programId, [VAULT_SEED, parseAddressBytes(escrowPda)]).address;
      const account = decodeEscrowAccount(bytes, escrowPda, vaultPda);
      if (account) decoded.push(account);
    });
    const recipients = [...new Set(decoded
      .filter((d) => d.status === 0 && d.minRecipientBalance > 0n)
      .map((d) => d.recipient))];
    const balances = new Map();
    if (recipients.length) {
      try {
        const res = await rpcCall('getMultipleAccounts', [recipients, { encoding: 'base64', commitment: 'confirmed' }]);
        (Array.isArray(res?.value) ? res.value : []).forEach((info, i) => {
          balances.set(recipients[i], BigInt(info?.lamports ?? 0));
        });
      } catch {}
    }
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const schedules = decoded.map((d) => buildSchedule(d, {
      currentSlot,
      currentTimestamp,
      recipientLamports: d.status === 0 && d.minRecipientBalance > 0n ? (balances.get(d.recipient) ?? null) : null,
    }));
    schedules.sort((a, b) => {
      if (b.createdSlot !== a.createdSlot) return b.createdSlot - a.createdSlot;
      const left = BigInt(a.scheduleId);
      const right = BigInt(b.scheduleId);
      return right > left ? 1 : right < left ? -1 : 0;
    });
    state.schedules = schedules;
    state.currentSlot = currentSlot;
  }

  /* ---------------- rendering ---------------- */
  function updateSlotDisplays() {
    const text = state.currentSlot != null ? fmt.slot(state.currentSlot) : '—';
    for (const el of document.querySelectorAll('[data-slot-current]')) el.textContent = text;
    const live = $('liveSlot');
    if (live) live.textContent = text;
  }
  function renderStats() {
    let lockedEdge = 0;
    let claimable = 0;
    let settled = 0;
    for (const s of state.schedules) {
      if (s.status === 0) lockedEdge += s.amountEdge;
      if (s.claimable) claimable += 1;
      if (s.status === 1 || s.status === 2) settled += 1;
    }
    $('statTotal').textContent = fmt.num(state.schedules.length);
    $('statLockedEdge').textContent = `${fmt.edge(lockedEdge, { maxFrac: 4 })} $PQSOL`;
    $('statClaimable').textContent = fmt.num(claimable);
    $('statSettled').textContent = fmt.num(settled);
    $('sideLockedEdge').textContent = `${fmt.edge(lockedEdge, { maxFrac: 4 })} $PQSOL`;
    $('sideClaimable').textContent = `${fmt.num(claimable)} ready`;
    const programHost = $('sideProgram');
    if (programHost && state.programId) {
      programHost.innerHTML = copyPill(state.programId, { short: true, mono: true, title: 'Copy escrow program ID' });
    }
    updateSlotDisplays();
  }
  function formatCountdown(ts) {
    let diff = ts - Math.floor(Date.now() / 1000);
    if (diff <= 0) return 'reached';
    const d = Math.floor(diff / 86400); diff -= d * 86400;
    const h = Math.floor(diff / 3600); diff -= h * 3600;
    const m = Math.floor(diff / 60); const s = diff - m * 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }
  function conditionRows(s) {
    const rows = [];
    if (s.conditions.unlockTimestamp > 0) {
      const reached = s.timestampMet;
      rows.push(`<div>Time unlock<b>${reached ? 'Reached' : `<span data-countdown="${s.conditions.unlockTimestamp}">in ${formatCountdown(s.conditions.unlockTimestamp)}</span>`} · ${escapeHtml(fmt.time(s.conditions.unlockTimestamp))}</b></div>`);
    }
    if (s.conditions.unlockSlot > 0) {
      const cur = state.currentSlot != null ? `<span data-slot-current>${fmt.slot(state.currentSlot)}</span>` : '—';
      rows.push(`<div>Slot unlock<b>${s.slotMet ? 'Reached' : `Slot ${cur} / ${fmt.slot(s.conditions.unlockSlot)}`}</b></div>`);
    }
    if (s.conditions.minRecipientBalanceEdge > 0) {
      const now = s.recipientBalanceEdge != null ? ` · now ${fmt.edge(s.recipientBalanceEdge, { maxFrac: 4 })}` : '';
      rows.push(`<div>Recipient balance ≥<b>${fmt.edge(s.conditions.minRecipientBalanceEdge, { maxFrac: 4 })} $PQSOL${s.balanceMet ? '' : now}</b></div>`);
    }
    return rows.join('');
  }
  function statusBadge(s) {
    if (s.status === 1) return '<span class="badge badge-soft-mint">Claimed</span>';
    if (s.status === 2) return '<span class="badge badge-danger">Cancelled</span>';
    if (s.claimable) return '<span class="badge badge-soft-mint">Claimable</span>';
    return '<span class="badge badge-warn">Locked</span>';
  }
  function scheduleCard(s) {
    const active = W.getActive();
    const me = active?.address || '';
    const conditions = [];
    if (s.conditions.unlockTimestamp > 0) conditions.push(s.timestampMet);
    if (s.conditions.unlockSlot > 0) conditions.push(s.slotMet);
    if (s.conditions.minRecipientBalanceEdge > 0) conditions.push(s.balanceMet);
    const met = conditions.filter(Boolean).length;
    const total = conditions.length || 1;
    const pct = s.status === 0 ? Math.round((met / total) * 100) : 100;
    const claimBtn = s.claimable
      ? `<button type="button" class="button button-primary btn-sm" data-action="claim" data-escrow="${escapeHtml(s.escrowPda)}">Claim now</button>`
      : '';
    const cancelBtn = s.status === 0 && s.cancellable && me === s.sender
      ? `<button type="button" class="button btn-danger btn-sm" data-action="cancel" data-escrow="${escapeHtml(s.escrowPda)}">Cancel &amp; refund</button>`
      : '';
    return `<article class="pane span-6" data-escrow="${escapeHtml(s.escrowPda)}">
      <div class="stack">
        <div class="between">
          <div>
            <div class="label">${s.cancellable ? 'Cancellable by sender' : 'Irrevocable'}</div>
            <h3>${fmt.edge(s.amountEdge, { maxFrac: 9 })} $PQSOL</h3>
          </div>
          ${statusBadge(s)}
        </div>
        <p class="pane-note">Sender <a class="mono" href="${addressLink(s.sender)}">${escapeHtml(fmt.shortAddr(s.sender, 6, 6))}</a> → Recipient <a class="mono" href="${addressLink(s.recipient)}">${escapeHtml(fmt.shortAddr(s.recipient, 6, 6))}</a></p>
        ${s.memo ? `<p class="pane-note">Memo: ${escapeHtml(s.memo)}</p>` : ''}
        <div class="facts">${conditionRows(s)}</div>
        ${s.status === 0
          ? `<div><div class="progress-meta"><span>Conditions met</span><span>${met}/${total}</span></div><div class="progress"><span style="width:${pct}%"></span></div></div>`
          : `<p class="pane-note">Settled at slot ${fmt.slot(s.settledSlot)}</p>`}
        <div class="between">
          <span class="pane-note">Escrow ${copyPill(s.escrowPda, { short: true, mono: true, title: 'Copy escrow PDA' })}</span>
          <a class="pane-link mono tiny" href="${addressLink(s.escrowPda)}">Explorer ↗</a>
        </div>
        ${claimBtn || cancelBtn ? `<div class="actions tight">${claimBtn}${cancelBtn}</div>` : ''}
      </div>
    </article>`;
  }
  function filteredSchedules() {
    const active = W.getActive();
    const addr = active?.address || '';
    return state.schedules.filter((s) => {
      if (state.filter === 'mine') return Boolean(addr) && (s.sender === addr || s.recipient === addr);
      if (state.filter === 'claimable') return s.claimable;
      if (state.filter === 'locked') return s.status === 0 && !s.claimable;
      if (state.filter === 'settled') return s.status === 1 || s.status === 2;
      return true;
    });
  }
  function renderDirectory() {
    const host = $('schedulesGrid');
    if (state.loading && !state.schedules.length) {
      host.innerHTML = '<div class="loading">Loading on-chain schedules…</div>';
      return;
    }
    if (state.error && !state.schedules.length) {
      host.innerHTML = `<div class="pane col-1-13"><div class="empty">${escapeHtml(state.error)}<div class="actions"><button type="button" class="button btn-sm" id="retrySchedules">Retry</button></div></div></div>`;
      $('retrySchedules')?.addEventListener('click', () => refreshSchedules());
      return;
    }
    const rows = filteredSchedules();
    if (!rows.length) {
      let msg = 'No scheduled payments on-chain yet. Create the first one on the left.';
      if (state.filter === 'mine') msg = W.getActive()?.address ? 'Your wallet is not a sender or recipient on any schedule yet.' : 'Connect a wallet to see your schedules.';
      else if (state.filter === 'claimable') msg = 'No schedules are ready to claim right now.';
      else if (state.filter === 'locked') msg = 'No locked schedules.';
      else if (state.filter === 'settled') msg = 'No settled schedules yet.';
      host.innerHTML = `<div class="pane col-1-13"><div class="empty">${escapeHtml(msg)}</div></div>`;
      return;
    }
    host.innerHTML = rows.map(scheduleCard).join('');
  }
  function renderAll() {
    renderStats();
    renderDirectory();
  }

  /* ---------------- create form ---------------- */
  function syncConditionInputs() {
    $('schedUnlockTime').disabled = !$('condTimeEnabled').checked;
    $('schedUnlockSlot').disabled = !$('condSlotEnabled').checked;
    $('schedMinBalance').disabled = !$('condBalanceEnabled').checked;
  }
  function toLocalDateTimeInput(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  function readCreateInputs() {
    const recipient = $('schedRecipient').value.trim();
    const amountText = $('schedAmount').value.trim();
    let amountLamports = null;
    if (amountText) amountLamports = parseUnits(amountText, 9);
    const timeEnabled = $('condTimeEnabled').checked;
    const timeValue = $('schedUnlockTime').value;
    let unlockTimestamp = 0n;
    if (timeEnabled && timeValue) {
      const ms = new Date(timeValue).getTime();
      if (Number.isFinite(ms) && ms > 0) unlockTimestamp = BigInt(Math.floor(ms / 1000));
    }
    const slotEnabled = $('condSlotEnabled').checked;
    const slotText = $('schedUnlockSlot').value.trim();
    const slotNum = slotText && /^\d+$/.test(slotText) ? BigInt(slotText) : null;
    const unlockSlot = slotEnabled && slotNum !== null ? slotNum : 0n;
    const balanceEnabled = $('condBalanceEnabled').checked;
    const balText = $('schedMinBalance').value.trim();
    const minRecipientBalance = balanceEnabled && balText ? (parseUnits(balText, 9) ?? 0n) : 0n;
    const memo = $('schedMemo').value;
    return {
      recipient, amountText, amountLamports, timeEnabled, timeValue, unlockTimestamp,
      slotEnabled, slotText, slotNum, unlockSlot, balanceEnabled, balText,
      minRecipientBalance, memo, cancellable: state.revocable === 1 ? 1 : 0,
    };
  }
  function validateCreate(inputs) {
    if (!isValidAddress(inputs.recipient)) return 'Enter a valid base58 recipient address.';
    if (inputs.amountLamports === null || inputs.amountLamports <= 0n) return 'Enter an amount greater than zero (max 9 decimals).';
    if (inputs.amountLamports > 0xffffffffffffffffn) return 'Amount exceeds the u64 limit.';
    if (!inputs.timeEnabled && !inputs.slotEnabled && !inputs.balanceEnabled) return 'Enable at least one release condition: date/time, slot, or recipient balance.';
    if (inputs.timeEnabled && inputs.unlockTimestamp <= 0n) return 'Choose a valid date and time for the time condition.';
    if (inputs.slotEnabled && (inputs.slotNum === null || inputs.unlockSlot <= 0n)) return 'Enter a positive slot number for the slot condition.';
    if (inputs.slotEnabled && inputs.unlockSlot > 0xffffffffffffffffn) return 'Target slot exceeds the u64 limit.';
    if (inputs.balanceEnabled && inputs.minRecipientBalance <= 0n) return 'Enter a balance threshold greater than zero $PQSOL.';
    if (inputs.minRecipientBalance > 0xffffffffffffffffn) return 'Balance threshold exceeds the u64 limit.';
    if (new TextEncoder().encode(inputs.memo).length > MAX_MEMO_BYTES) return 'Memo must be at most 55 UTF-8 bytes.';
    return '';
  }
  function conditionSummaryText(inputs) {
    const parts = [];
    if (inputs.timeEnabled) parts.push(inputs.unlockTimestamp > 0n ? `Time ${fmt.time(Number(inputs.unlockTimestamp))}` : 'Time (set a date)');
    if (inputs.slotEnabled) parts.push(inputs.unlockSlot > 0n ? `Slot ${fmt.slot(Number(inputs.unlockSlot))}` : 'Slot (set a slot)');
    if (inputs.balanceEnabled) parts.push(inputs.minRecipientBalance > 0n ? `Recipient balance ≥ ${fmt.units(inputs.minRecipientBalance, 9, { maxFrac: 9 })} $PQSOL` : 'Balance (set a threshold)');
    return parts.length ? parts.join(' · ') : 'No conditions selected';
  }
  async function renderSummaryPda() {
    const host = $('sumEscrow');
    const vaultHost = $('sumVault');
    if (!host) return;
    const active = W.getActive();
    if (!active?.address || !isValidAddress(state.programId) || !state.scheduleId) {
      host.textContent = active?.address ? '—' : 'Connect wallet to preview';
      vaultHost.textContent = '—';
      return;
    }
    const seq = ++state.summarySeq;
    try {
      const sdk = await ensureSdk();
      const { escrowPda, vaultPda } = derivePdasSync(sdk, state.programId, active.address, state.scheduleId);
      if (seq !== state.summarySeq) return;
      host.innerHTML = copyPill(escrowPda, { short: true, mono: true, title: 'Copy escrow PDA' });
      vaultHost.innerHTML = copyPill(vaultPda, { short: true, mono: true, title: 'Copy vault PDA' });
    } catch {
      if (seq === state.summarySeq) {
        host.textContent = '—';
        vaultHost.textContent = '—';
      }
    }
  }
  function renderSummary() {
    const inputs = readCreateInputs();
    $('sumAmount').textContent = inputs.amountLamports && inputs.amountLamports > 0n
      ? `${fmt.units(inputs.amountLamports, 9, { maxFrac: 9 })} $PQSOL`
      : '—';
    $('sumConditions').textContent = conditionSummaryText(inputs);
    $('sumRevocable').textContent = inputs.cancellable ? 'Cancellable by sender before claim' : 'Irrevocable, recipient guaranteed';
    $('sumScheduleId').textContent = state.scheduleId.toString();
    $('revocableHint').textContent = inputs.cancellable
      ? 'Sender can cancel and reclaim the locked $PQSOL before the schedule is claimed.'
      : 'Irrevocable. The recipient is paid once every condition holds.';
    renderSummaryPda();
  }
  function renderMemoCount() {
    const bytes = new TextEncoder().encode($('schedMemo').value).length;
    const el = $('memoBytes');
    el.textContent = `${bytes} / ${MAX_MEMO_BYTES} bytes`;
    el.className = bytes > MAX_MEMO_BYTES ? 'error-text' : '';
  }
  function renderWallet() {
    const active = W.getActive();
    const host = $('schedWallet');
    if (!active?.address) {
      host.textContent = 'No wallet connected. Create or connect one on the Wallet page.';
      return;
    }
    const badge = active.type === 'self' ? 'badge-soft-mint' : 'badge';
    host.innerHTML = `<span class="badge ${badge}">${active.type === 'self' ? 'Self-custody' : escapeHtml(active.name || 'External')}</span> ${escapeHtml(active.address)}${active.locked ? ' · locked (unlock on submit)' : ''}`;
  }

  /* ---------------- directory refresh ---------------- */
  async function refreshSchedules({ silent = false } = {}) {
    if (!silent) {
      state.loading = !state.schedules.length;
      renderDirectory();
    }
    const btn = $('refreshSchedules');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Refreshing…';
    }
    try {
      await fetchSchedules();
      state.error = '';
    } catch (err) {
      state.error = err?.message || 'Could not load on-chain schedules.';
    } finally {
      state.loading = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Refresh';
      }
      renderAll();
    }
  }

  /* ---------------- create submit ---------------- */
  $('scheduleForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    showError('');
    $('scheduleResult').hidden = true;
    const active = W.getActive();
    if (!active?.address) {
      showError('Connect or create a PQSOL wallet on the Wallet page first.');
      return;
    }
    const inputs = readCreateInputs();
    const validation = validateCreate(inputs);
    if (validation) {
      showError(validation);
      return;
    }
    state.busy = true;
    const btn = $('scheduleSubmit');
    btn.disabled = true;
    btn.textContent = 'Preparing CreateSchedule transaction…';
    resetSchedRail();
    setSchedRailStep(0, 'active', 'Deriving PDAs…');
    try {
      const sdk = await ensureSdk();
      const { escrowPda, vaultPda } = derivePdasSync(sdk, state.programId, active.address, state.scheduleId);
      const data = encodeCreateScheduleData({
        scheduleId: state.scheduleId,
        amountLamports: inputs.amountLamports,
        unlockTimestamp: inputs.unlockTimestamp,
        unlockSlot: inputs.unlockSlot,
        minRecipientBalance: inputs.minRecipientBalance,
        cancellable: inputs.cancellable,
        memo: inputs.memo,
      });
      const ix = makeInstruction(sdk, state.programId, [
        [active.address, true, true],
        [inputs.recipient, false, false],
        [escrowPda, false, true],
        [vaultPda, false, true],
        [SYSTEM_PROGRAM, false, false],
      ], data);
      const tx = await buildTx(sdk, active.address, [ix]);
      setSchedRailStep(0, 'done', fmt.shortAddr(escrowPda, 4, 4));
      setSchedRailStep(1, 'active', 'Awaiting wallet');
      btn.textContent = 'Approve in PQSOL wallet…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
      setSchedRailStep(1, 'done', 'Signed');
      setSchedRailStep(2, 'done', 'Confirmed');
      setSchedRailStep(3, 'done', 'Escrow locked');
      state.known.add(escrowPda);
      saveKnown();
      $('scheduleResult').hidden = false;
      $('scheduleResult').className = 'result-box success';
      $('scheduleResult').innerHTML = `<b>Scheduled payment locked on PQSOL</b><br>Amount ${escapeHtml(fmt.units(inputs.amountLamports, 9, { maxFrac: 9 }))} $PQSOL<br>Escrow ${copyPill(escrowPda, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`;
      toast('Scheduled payment created', 'success');
      // Reset the draft and pick a fresh schedule ID for the next escrow PDA.
      $('schedAmount').value = '';
      $('schedMemo').value = '';
      $('condTimeEnabled').checked = false;
      $('condSlotEnabled').checked = false;
      $('condBalanceEnabled').checked = false;
      $('schedUnlockTime').value = '';
      $('schedUnlockSlot').value = '';
      $('schedMinBalance').value = '';
      syncConditionInputs();
      renderMemoCount();
      state.scheduleId = newScheduleId();
      renderSummary();
      await refreshSchedules({ silent: true });
      Edge.refreshHeaderBalance();
    } catch (err) {
      const activeStep = $('schedSettleRail')?.querySelector('.settle-step.is-active');
      if (activeStep) setSchedRailStep(Number(activeStep.dataset.step || 0), 'error', 'Stopped');
      const message = String(err?.message || '');
      const logs = Array.isArray(err?.logs) ? err.logs : [];
      if (message.includes('AlreadyInitialized') || message.includes('6211') || logs.some((l) => String(l).includes('AlreadyInitialized'))) {
        state.scheduleId = newScheduleId();
        renderSummary();
        showError('That escrow PDA already exists. A new schedule ID was generated — try again.');
      } else if (err?.code === 'CANCELLED') {
        showError('Unlock cancelled.');
      } else if (err?.code === 'REJECTED') {
        showError('Request cancelled in wallet.');
      } else {
        showError(message || 'Could not create schedule.');
      }
      if (logs.length) {
        const box = $('scheduleResult');
        box.hidden = false;
        box.className = 'result-box error';
        box.innerHTML = `<details><summary>Transaction logs</summary><pre class="log-view">${escapeHtml(logs.join('\n'))}</pre></details>`;
      }
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = 'Lock & schedule $PQSOL';
    }
  });

  /* ---------------- claim / cancel ---------------- */
  $('schedulesGrid').addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-action]');
    if (!btn || state.actionBusy) return;
    const action = btn.dataset.action;
    const escrowPda = btn.dataset.escrow;
    const schedule = state.schedules.find((s) => s.escrowPda === escrowPda);
    if (!schedule) return;
    const active = W.getActive();
    if (!active?.address) {
      showDirectoryError('Connect a PQSOL wallet first.');
      toast('Connect a wallet first', 'error');
      return;
    }
    if (action === 'cancel' && active.address !== schedule.sender) {
      showDirectoryError('Only the sender can cancel this schedule.');
      return;
    }
    state.actionBusy = `${action}:${escrowPda}`;
    btn.disabled = true;
    showDirectoryError('');
    try {
      const sdk = await ensureSdk();
      const accounts = action === 'claim'
        ? [
            [active.address, true, false],
            [schedule.recipient, false, true],
            [schedule.escrowPda, false, true],
            [schedule.vaultPda, false, true],
            [SYSTEM_PROGRAM, false, false],
          ]
        : [
            [schedule.sender, true, true],
            [schedule.escrowPda, false, true],
            [schedule.vaultPda, false, true],
            [SYSTEM_PROGRAM, false, false],
          ];
      const data = Uint8Array.of(action === 'claim' ? 1 : 2);
      const ix = makeInstruction(sdk, state.programId, accounts, data);
      const tx = await buildTx(sdk, active.address, [ix]);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
      toast(action === 'claim' ? `Claimed ${fmt.edge(schedule.amountEdge, { maxFrac: 9 })} $PQSOL` : 'Schedule cancelled — $PQSOL refunded', 'success');
      await refreshSchedules({ silent: true });
      Edge.refreshHeaderBalance();
      return sent;
    } catch (err) {
      if (err?.code === 'CANCELLED') showDirectoryError('Unlock cancelled.');
      else if (err?.code === 'REJECTED') showDirectoryError('Request cancelled in wallet.');
      else showDirectoryError(err?.message || `Could not ${action} schedule.`);
      renderDirectory();
    } finally {
      state.actionBusy = '';
    }
  });

  /* ---------------- controls ---------------- */
  for (const id of ['condTimeEnabled', 'condSlotEnabled', 'condBalanceEnabled']) {
    $(id).addEventListener('change', () => {
      syncConditionInputs();
      renderSummary();
    });
  }
  for (const id of ['schedRecipient', 'schedAmount', 'schedUnlockTime', 'schedUnlockSlot', 'schedMinBalance']) {
    $(id).addEventListener('input', renderSummary);
  }
  $('schedMemo').addEventListener('input', () => {
    renderMemoCount();
    renderSummary();
  });
  document.querySelectorAll('[data-preset-minutes]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const minutes = Number(btn.dataset.presetMinutes);
      const target = new Date(Date.now() + minutes * 60_000);
      $('condTimeEnabled').checked = true;
      $('schedUnlockTime').value = toLocalDateTimeInput(target);
      syncConditionInputs();
      renderSummary();
    });
  });
  $('slotPlus50').addEventListener('click', () => {
    if (state.currentSlot == null) {
      toast('Current slot unavailable — refresh first', 'error');
      return;
    }
    $('condSlotEnabled').checked = true;
    $('schedUnlockSlot').value = String(state.currentSlot + 50);
    syncConditionInputs();
    renderSummary();
  });
  document.querySelectorAll('[data-revocable]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.revocable = Number(btn.dataset.revocable);
      document.querySelectorAll('[data-revocable]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      renderSummary();
    });
  });
  $('schedFilters').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-filter]');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    document.querySelectorAll('#schedFilters [data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    renderDirectory();
  });
  $('refreshSchedules').addEventListener('click', () => refreshSchedules());
  $('refreshSide').addEventListener('click', () => refreshSchedules({ silent: true }));
  $('schedHopNodes')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-hop]');
    if (!btn) return;
    state.activeHop = Number(btn.dataset.hop) || 0;
    renderSchedHopMap();
  });
  window.addEventListener('edgewallet:change', () => {
    renderWallet();
    renderSummary();
    renderDirectory();
  });

  /* ---------------- live ticking / slot polling ---------------- */
  function tickCountdowns() {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const el of document.querySelectorAll('[data-countdown]')) {
      const ts = Number(el.dataset.countdown);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (nowSec >= ts) {
        el.textContent = 'reached';
        if (el.dataset.reached !== '1') {
          el.dataset.reached = '1';
          if (Date.now() - state.lastRefreshRequest > 3000) {
            state.lastRefreshRequest = Date.now();
            refreshSchedules({ silent: true });
          }
        }
      } else {
        el.textContent = `in ${formatCountdown(ts)}`;
      }
    }
  }
  async function pollSlot() {
    if (document.hidden) return;
    try {
      const slot = await rpcCall('getSlot', [{ commitment: 'confirmed' }]);
      if (!Number.isSafeInteger(Number(slot))) return;
      const prev = state.currentSlot;
      state.currentSlot = Number(slot);
      updateSlotDisplays();
      if (prev !== state.currentSlot) {
        const crossed = state.schedules.some((s) =>
          s.status === 0 && s.unlockSlot > 0 && !s.slotMet && state.currentSlot >= s.unlockSlot,
        );
        if (crossed) refreshSchedules({ silent: true });
      }
    } catch {}
  }

  (async () => {
    loadKnown();
    state.scheduleId = newScheduleId();
    syncConditionInputs();
    renderMemoCount();
    renderWallet();
    renderSummary();
    try { await W.ready(); } catch {}
    renderWallet();
    renderSummary();
    renderSchedHopMap();
    await refreshSchedules();
    renderSchedHopMap();
    setInterval(tickCountdowns, 1000);
    setInterval(pollSlot, 2000);
    setInterval(() => {
      if (!document.hidden && !state.busy && !state.actionBusy) refreshSchedules({ silent: true });
    }, 15000);
  })();
})();
