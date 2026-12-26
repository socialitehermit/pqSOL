/* Latch: conditional $PQSOL escrows + full PQ Streamflow parity (linear/cliff streams, batch payroll, cranker queue, Merkle token airdrops). */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const {
    apiGet, apiPost, fmt, parseUnits, escapeHtml, copyPill, txLink, addressLink, isValidAddress,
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
  const MAX_STREAM_NAME_BYTES = 64;
  const LAMPORTS_PER_EDGE = 1e9;
  const KNOWN_KEY = 'edgenet:cadence:escrows:v1';
  const AIRDROP_TREES_KEY = 'edgenet:latch:airdrop-trees:v1';
  const CREATE_LOG_RE = /EDGE_SCHEDULE_CREATE:([1-9A-HJ-NP-Za-km-z]{32,44}):/;

  const STREAM_FLAGS = Object.freeze({
    CANCEL_SENDER: 1,
    CANCEL_RECIPIENT: 2,
    TRANSFER_SENDER: 4,
    TRANSFER_RECIPIENT: 8,
    PAUSABLE: 16,
    CAN_TOPUP: 32,
    AUTO_WITHDRAW: 64,
    CAN_UPDATE_RATE: 128,
  });

  const TAB_META = {
    escrow: {
      heading: 'Vesting & Escrow Streams',
      sub: 'Lock native PQSOL inside conditional PDAs gated by timestamp, slot, or recipient balance.',
      cta: '+ New linear stream',
      ctaTab: 'streams',
    },
    streams: {
      heading: 'Linear & Cliff Vesting Streams',
      sub: '1-signer ML-DSA-44 safe streams with cliff unlocks, pause/resume, top-up, recipient transfer, and optional auto-withdraw cranking.',
      cta: 'Batch payroll →',
      ctaTab: 'payroll',
    },
    payroll: {
      heading: 'Batch Payroll Streams',
      sub: 'Paste recipient,amountPqsol CSV rows to create individual on-chain vesting streams sequentially.',
      cta: 'Cranker queue →',
      ctaTab: 'crank',
    },
    crank: {
      heading: 'Permissionless Cranker Queue',
      sub: 'Trigger payouts on auto-withdraw streams and earn 0.1% bounty on native $PQSOL deliveries (capped at 0.01 $PQSOL).',
      cta: '+ New stream',
      ctaTab: 'streams',
    },
    airdrops: {
      heading: 'Merkle Token Airdrops',
      sub: 'Build sorted-pair SHA-256 Merkle trees, deploy on-chain distributors, claim with proof verification, and clawback unclaimed funds.',
      cta: '+ New stream',
      ctaTab: 'streams',
    },
  };

  const state = {
    activeTab: 'escrow',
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

    // PQ Streamflow state
    streamSpec: null,
    streamDir: 'all',
    streams: [],
    streamsClockOffset: 0,
    streamsBusy: false,
    expandedStreamAction: null, // { pda, mode: 'topup' | 'transfer' }
    crankable: [],
    crankBusy: false,
    airdrops: [],
    airdropsBusy: false,
    deepLinkedAirdrop: null,
    builtTree: null,
    builtTreeDecimals: 9,
    builtTreeMint: '',
    matchedClaim: null,
    payrollStatuses: [],
    payrollBusy: false,
  };

  /* ---------------- shared helpers ---------------- */

  function activeAddress() {
    return W.getActive?.()?.address || '';
  }

  function showBoxError(id, message) {
    const el = $(id);
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
  }

  function setResultBox(id, html, type = 'success') {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    el.className = `result-box ${type}`;
    el.innerHTML = html;
  }

  function hideResultBox(id) {
    const el = $(id);
    if (el) el.hidden = true;
  }

  function toUnixFromInput(value) {
    if (!value) return 0;
    const ms = new Date(value).getTime();
    if (!Number.isFinite(ms) || ms <= 0) return 0;
    return Math.floor(ms / 1000);
  }

  function toLocalDateTimeInput(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function formatDurationShort(sec) {
    const s = Number(sec);
    if (!Number.isFinite(s) || s <= 0) return '0s';
    if (s % 604800 === 0) return `${s / 604800}w`;
    if (s % 86400 === 0) return `${s / 86400}d`;
    if (s % 3600 === 0) return `${s / 3600}h`;
    if (s % 60 === 0) return `${s / 60}m`;
    return `${s}s`;
  }

  function formatStreamAmount(rawStr, isNative, mint, maxFrac = 6) {
    try {
      const raw = BigInt(String(rawStr ?? '0'));
      if (isNative) return `${fmt.units(raw, 9, { maxFrac })} $PQSOL`;
      return `${raw.toString()} raw (${fmt.shortAddr(mint, 4, 4)})`;
    } catch {
      return '—';
    }
  }

  function serverNowSec() {
    return Math.floor(Date.now() / 1000) + state.streamsClockOffset;
  }

  function newRandomU64() {
    const rand = new Uint32Array(1);
    if (window.crypto?.getRandomValues) window.crypto.getRandomValues(rand);
    else rand[0] = Math.floor(Math.random() * 0xffffffff);
    return BigInt(Date.now()) * 1000n + BigInt(rand[0] % 1000);
  }

  function parseMintInput(raw) {
    const text = String(raw || '').trim();
    if (!text) return undefined;
    if (!isValidAddress(text)) throw new Error('Enter a valid base58 mint address (or leave blank for native $PQSOL).');
    return text === SYSTEM_PROGRAM ? undefined : text;
  }

  function parseDecimalsInput(id, fallback = 9) {
    const n = Number($(id)?.value ?? fallback);
    if (!Number.isInteger(n) || n < 0 || n > 18) return fallback;
    return n;
  }

  async function sendApiInstruction(instruction, payer, options = {}) {
    const tx = await Edge.buildTxFromApiInstructions(instruction, payer);
    return W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000, ...options });
  }

  /* ---------------- local airdrop proof cache ---------------- */

  function loadAirdropTrees() {
    try {
      const parsed = JSON.parse(localStorage.getItem(AIRDROP_TREES_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveAirdropTree(distributorPda, record) {
    try {
      const map = loadAirdropTrees();
      if (distributorPda) map[distributorPda] = record;
      if (record?.rootHex) map[`root:${record.rootHex}`] = record;
      localStorage.setItem(AIRDROP_TREES_KEY, JSON.stringify(map));
    } catch {}
  }

  function findSavedTree(distributorPda, rootHex) {
    const map = loadAirdropTrees();
    return map[distributorPda] || (rootHex ? map[`root:${rootHex}`] : null) || null;
  }

  /* ---------------- tab navigation ---------------- */

  function switchTab(tab) {
    const key = TAB_META[tab] ? tab : 'escrow';
    state.activeTab = key;
    document.querySelectorAll('#latchNav [data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === key;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-tab-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.tabPanel !== key;
    });
    const meta = TAB_META[key];
    if ($('latchHeading')) $('latchHeading').textContent = meta.heading;
    if ($('latchSubheading')) $('latchSubheading').textContent = meta.sub;
    const cta = $('latchPrimaryCta');
    if (cta) {
      cta.textContent = meta.cta;
      cta.dataset.targetTab = meta.ctaTab;
    }
    if (history.replaceState) {
      const targetHash = `#${key}`;
      if (location.hash !== targetHash) history.replaceState(null, '', targetHash);
    }
    if (key === 'streams') refreshMyStreams({ silent: state.streams.length > 0 });
    if (key === 'crank') refreshCrankable({ silent: state.crankable.length > 0 });
    if (key === 'airdrops') refreshAirdrops({ silent: state.airdrops.length > 0 });
    if (key === 'payroll') renderPayrollPreview();
  }

  /* ---------------- conditional escrow (existing) ---------------- */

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

  function showError(message) { showBoxError('scheduleError', message); }
  function showDirectoryError(message) {
    state.directoryError = message || '';
    showBoxError('directoryError', message);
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
  function newScheduleId() { return newRandomU64(); }
  function loadKnown() {
    try {
      const parsed = JSON.parse(localStorage.getItem(KNOWN_KEY) || '[]');
      if (Array.isArray(parsed)) {
        for (const addr of parsed) if (isValidAddress(addr)) state.known.add(addr);
      }
    } catch {}
  }
  function saveKnown() {
    try { localStorage.setItem(KNOWN_KEY, JSON.stringify([...state.known].slice(-500))); } catch {}
  }
  async function ensureSdk() {
    if (!state.sdk) state.sdk = await loadSolanaWeb3();
    return state.sdk;
  }
  function derivePdasSync(sdk, programId, sender, scheduleId) {
    const escrowPda = pdaWithSdk(sdk, programId, [ESCROW_SEED, parseAddressBytes(sender), u64leBytes(scheduleId)]).address;
    const vaultPda = pdaWithSdk(sdk, programId, [VAULT_SEED, parseAddressBytes(escrowPda)]).address;
    return { escrowPda, vaultPda };
  }
  function makeInstruction(sdk, programId, accounts, data) {
    return new sdk.TransactionInstruction({
      programId: new sdk.PublicKey(programId),
      keys: accounts.map(([pubkey, isSigner, isWritable]) => ({ pubkey: new sdk.PublicKey(pubkey), isSigner, isWritable })),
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
  function edgeNum(raw) { return Number(raw) / LAMPORTS_PER_EDGE; }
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
  function extractEscrowsFromTx(tx, programId) {
    const found = [];
    if (!tx || tx.meta?.err) return found;
    const add = (addr) => { if (isValidAddress(addr) && !found.includes(addr)) found.push(addr); };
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
    } catch {}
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
    const recipients = [...new Set(decoded.filter((d) => d.status === 0 && d.minRecipientBalance > 0n).map((d) => d.recipient))];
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

  function updateSlotDisplays() {
    const text = state.currentSlot != null ? fmt.slot(state.currentSlot) : '—';
    for (const el of document.querySelectorAll('[data-slot-current]')) el.textContent = text;
    if ($('liveSlot')) $('liveSlot').textContent = text;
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
    if ($('navEscrowCount')) $('navEscrowCount').textContent = String(state.schedules.length);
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
    const me = activeAddress();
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
    const addr = activeAddress();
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
      if (state.filter === 'mine') msg = activeAddress() ? 'Your wallet is not a sender or recipient on any schedule yet.' : 'Connect a wallet to see your schedules.';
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

  function syncConditionInputs() {
    $('schedUnlockTime').disabled = !$('condTimeEnabled').checked;
    $('schedUnlockSlot').disabled = !$('condSlotEnabled').checked;
    $('schedMinBalance').disabled = !$('condBalanceEnabled').checked;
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
      const u = toUnixFromInput(timeValue);
      if (u > 0) unlockTimestamp = BigInt(u);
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
    const addr = activeAddress();
    if (!addr || !isValidAddress(state.programId) || !state.scheduleId) {
      host.textContent = addr ? '—' : 'Connect wallet to preview';
      vaultHost.textContent = '—';
      return;
    }
    const seq = ++state.summarySeq;
    try {
      const sdk = await ensureSdk();
      const { escrowPda, vaultPda } = derivePdasSync(sdk, state.programId, addr, state.scheduleId);
      if (seq !== state.summarySeq) return;
      host.innerHTML = copyPill(escrowPda, { short: true, mono: true, title: 'Copy escrow PDA' });
      vaultHost.innerHTML = copyPill(vaultPda, { short: true, mono: true, title: 'Copy vault PDA' });
    } catch {
      if (seq === state.summarySeq) { host.textContent = '—'; vaultHost.textContent = '—'; }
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
    const badge = $('latchWalletBadge');
    if (!active?.address) {
      host.textContent = 'No wallet connected. Create or connect one on the Wallet page.';
      if (badge) badge.textContent = 'Wallet: not connected';
      return;
    }
    const cls = active.type === 'self' ? 'badge-soft-mint' : 'badge';
    host.innerHTML = `<span class="badge ${cls}">${active.type === 'self' ? 'Self-custody' : escapeHtml(active.name || 'External')}</span> ${escapeHtml(active.address)}${active.locked ? ' · locked (unlock on submit)' : ''}`;
    if (badge) badge.textContent = `Wallet: ${fmt.shortAddr(active.address, 6, 4)}${active.type === 'self' ? ' · PQ' : ''}`;
    const claimAddr = $('claimAddress');
    if (claimAddr && !claimAddr.value.trim()) claimAddr.value = active.address;
  }

  async function refreshSchedules({ silent = false } = {}) {
    if (!silent) {
      state.loading = !state.schedules.length;
      renderDirectory();
    }
    const btn = $('refreshSchedules');
    if (btn) { btn.disabled = true; btn.textContent = 'Refreshing…'; }
    try {
      await fetchSchedules();
      state.error = '';
    } catch (err) {
      state.error = err?.message || 'Could not load on-chain schedules.';
    } finally {
      state.loading = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }
      renderAll();
    }
  }

  /* ---------------- PQ Streamflow: spec ---------------- */

  async function fetchStreamSpec() {
    try {
      const spec = await apiGet('/api/streams/spec');
      state.streamSpec = spec;
      if (isValidAddress(spec?.programId)) state.programId = spec.programId;
      const el = $('streamSpecText');
      if (el) {
        const limit = spec?.v2WireLimitBytes ? `${fmt.num(spec.v2WireLimitBytes)} B` : '4,928 B';
        const disc = spec?.discriminator || 'PQSTRM01';
        el.textContent = `${disc} · 1-signer V2 limit ${limit} · Airdrops ${spec?.airdrop?.discriminator || 'PQADRP01'}`;
      }
    } catch (err) {
      const el = $('streamSpecText');
      if (el) el.textContent = 'Spec unavailable';
    }
  }

  /* ---------------- PQ Streamflow: live vesting math ---------------- */

  function computeStreamUnlocked(s, nowUnix) {
    try {
      const deposited = BigInt(s.depositedAmount || '0');
      if (s.status === 3) return deposited;
      const effNow = s.status === 1 ? BigInt(s.pausedAt || 0) : BigInt(nowUnix);
      const totalPaused = BigInt(s.totalPausedSeconds || '0');
      const adjusted = effNow - totalPaused;
      const startTime = BigInt(s.startTime || 0);
      const cliffTime = BigInt(s.cliffTime || 0);
      const gate = cliffTime > startTime ? cliffTime : startTime;
      if (adjusted < gate) return 0n;
      const elapsed = adjusted - gate;
      const rawPeriod = BigInt(s.periodSeconds || '1');
      const period = rawPeriod > 0n ? rawPeriod : 1n;
      const amountPerPeriod = BigInt(s.amountPerPeriod || '0');
      const cliffAmount = BigInt(s.cliffAmount || '0');
      const periods = elapsed / period;
      const unlocked = periods * amountPerPeriod + cliffAmount;
      return unlocked < deposited ? unlocked : deposited;
    } catch {
      return 0n;
    }
  }

  function computeStreamWithdrawable(s, nowUnix) {
    if (s.status === 2 || s.status === 3) return 0n;
    const unlocked = computeStreamUnlocked(s, nowUnix);
    const withdrawn = BigInt(s.withdrawnAmount || '0');
    return unlocked > withdrawn ? unlocked - withdrawn : 0n;
  }

  /* ---------------- PQ Streamflow: create form ---------------- */

  function readStreamFlags() {
    let flags = 0;
    if ($('flagCancelSender').checked) flags |= STREAM_FLAGS.CANCEL_SENDER;
    if ($('flagCancelRecipient').checked) flags |= STREAM_FLAGS.CANCEL_RECIPIENT;
    if ($('flagTransferSender').checked) flags |= STREAM_FLAGS.TRANSFER_SENDER;
    if ($('flagTransferRecipient').checked) flags |= STREAM_FLAGS.TRANSFER_RECIPIENT;
    if ($('flagPausable').checked) flags |= STREAM_FLAGS.PAUSABLE;
    if ($('flagCanTopup').checked) flags |= STREAM_FLAGS.CAN_TOPUP;
    if ($('flagAutoWithdraw').checked) flags |= STREAM_FLAGS.AUTO_WITHDRAW;
    if ($('flagCanUpdateRate').checked) flags |= STREAM_FLAGS.CAN_UPDATE_RATE;
    return flags;
  }

  function computeStreamParams() {
    const decimals = parseDecimalsInput('streamDecimals', 9);
    const depositText = $('streamAmount').value.trim();
    const cliffText = $('streamCliffAmount').value.trim();
    const deposited = depositText ? parseUnits(depositText, decimals) : null;
    const cliffAmount = cliffText ? parseUnits(cliffText, decimals) : 0n;
    const periodVal = Math.max(1, Math.floor(Number($('streamPeriodValue').value || 1)));
    const periodUnit = Math.max(1, Math.floor(Number($('streamPeriodUnit').value || 60)));
    const periodSeconds = BigInt(periodVal) * BigInt(periodUnit);
    const periods = BigInt(Math.max(1, Math.floor(Number($('streamPeriods').value || 1))));
    const startUnix = toUnixFromInput($('streamStartTime').value);
    const cliffUnix = toUnixFromInput($('streamCliffTime').value);
    let amountPerPeriod = 0n;
    if (deposited !== null && cliffAmount !== null && deposited > cliffAmount) {
      const rem = deposited - cliffAmount;
      amountPerPeriod = (rem + periods - 1n) / periods;
      if (amountPerPeriod <= 0n) amountPerPeriod = 1n;
    } else if (deposited !== null && cliffAmount === deposited) {
      amountPerPeriod = 1n;
    }
    const flags = readStreamFlags();
    return { decimals, deposited, cliffAmount, periodSeconds, periods, startUnix, cliffUnix, amountPerPeriod, flags };
  }

  function updateStreamPreview() {
    const nameBytes = new TextEncoder().encode($('streamName').value || '').length;
    const nameCounter = $('streamNameBytes');
    if (nameCounter) {
      nameCounter.textContent = `${nameBytes} / ${MAX_STREAM_NAME_BYTES} bytes`;
      nameCounter.className = nameBytes > MAX_STREAM_NAME_BYTES ? 'error-text' : '';
    }
    const p = computeStreamParams();
    $('stPrevPeriod').textContent = `${formatDurationShort(p.periodSeconds)} (${p.periodSeconds.toString()}s)`;
    const native = !$('streamMint').value.trim() || $('streamMint').value.trim() === SYSTEM_PROGRAM;
    $('stPrevPerPeriod').textContent = p.deposited && p.amountPerPeriod > 0n
      ? `${fmt.units(p.amountPerPeriod, p.decimals, { maxFrac: Math.min(p.decimals, 6) })} ${native ? '$PQSOL' : 'tokens'}`
      : '—';
    const gate = Math.max(p.startUnix || Math.floor(Date.now() / 1000), p.cliffUnix || 0);
    const endUnix = gate + Number(p.periodSeconds * p.periods);
    $('stPrevEnd').textContent = Number.isFinite(endUnix) ? fmt.time(endUnix) : '—';
    $('stPrevFlags').textContent = `0x${p.flags.toString(16).padStart(2, '0')} (${p.flags})`;
  }

  /* ---------------- PQ Streamflow: stream cards & actions ---------------- */

  function streamStatusBadge(status) {
    if (status === 0) return '<span class="badge badge-soft-mint">Active</span>';
    if (status === 1) return '<span class="badge badge-warn">Paused</span>';
    if (status === 2) return '<span class="badge badge-danger">Cancelled</span>';
    if (status === 3) return '<span class="badge">Completed</span>';
    return '<span class="badge">Unknown</span>';
  }

  function streamFlagChips(s) {
    const chips = [];
    if (s.autoWithdraw) chips.push('<span class="latch-chip is-bounty">Auto-Withdraw</span>');
    if (s.canUpdateRate) chips.push('<span class="latch-chip is-warn">Updatable Rate</span>');
    if (s.pausable) chips.push('<span class="latch-chip">Pausable</span>');
    if (s.canTopup) chips.push('<span class="latch-chip">Top-up</span>');
    if (s.cancelableBySender) chips.push('<span class="latch-chip">Sender cancel</span>');
    if (s.cancelableByRecipient) chips.push('<span class="latch-chip">Recip cancel</span>');
    if (s.transferableBySender) chips.push('<span class="latch-chip">Sender xfer</span>');
    if (s.transferableByRecipient) chips.push('<span class="latch-chip">Recip xfer</span>');
    return chips.length ? `<div class="latch-flag-chips">${chips.join('')}</div>` : '';
  }

  function streamCardHtml(s) {
    const me = activeAddress();
    const isSender = me && me === s.sender;
    const isRecipient = me && me === s.recipient;
    const now = serverNowSec();
    const unlocked = computeStreamUnlocked(s, now);
    const withdrawable = computeStreamWithdrawable(s, now);
    const deposited = BigInt(s.depositedAmount || '0');
    const pct = deposited > 0n ? Math.min(100, Number((unlocked * 10000n) / deposited) / 100) : 0;

    const canWithdraw = isRecipient && s.status === 0 && withdrawable > 0n;
    const canTopup = isSender && s.canTopup && (s.status === 0 || s.status === 1);
    const canPause = isSender && s.pausable && s.status === 0;
    const canResume = isSender && s.pausable && s.status === 1;
    const canCancel = (s.status === 0 || s.status === 1) && ((isSender && s.cancelableBySender) || (isRecipient && s.cancelableByRecipient));
    const canTransfer = (s.status === 0 || s.status === 1) && ((isSender && s.transferableBySender) || (isRecipient && s.transferableByRecipient));
    const canUpdateRate = isSender && s.canUpdateRate && (s.status === 0 || s.status === 1);

    const expanded = state.expandedStreamAction?.pda === s.streamPda ? state.expandedStreamAction.mode : null;
    const pdaAttr = escapeHtml(s.streamPda);

    let inlineForm = '';
    if (expanded === 'topup') {
      inlineForm = `<div class="latch-inline-bar">
        <input type="text" inputmode="decimal" data-topup-input="${pdaAttr}" placeholder="${s.isNative ? 'Amount in $PQSOL' : 'Amount in raw base units'}" />
        <button type="button" class="button button-primary btn-sm" data-stream-action="topup-confirm" data-pda="${pdaAttr}">Confirm top up</button>
        <button type="button" class="button btn-sm" data-stream-action="close-inline" data-pda="${pdaAttr}">Cancel</button>
      </div>`;
    } else if (expanded === 'transfer') {
      inlineForm = `<div class="latch-inline-bar">
        <input type="text" spellcheck="false" data-transfer-input="${pdaAttr}" placeholder="New recipient base58 address" />
        <button type="button" class="button button-primary btn-sm" data-stream-action="transfer-confirm" data-pda="${pdaAttr}">Confirm transfer</button>
        <button type="button" class="button btn-sm" data-stream-action="close-inline" data-pda="${pdaAttr}">Cancel</button>
      </div>`;
    } else if (expanded === 'rate') {
      inlineForm = `<div class="latch-inline-bar">
        <input type="text" inputmode="decimal" data-rate-amount-input="${pdaAttr}" placeholder="${s.isNative ? 'New $PQSOL per period' : 'New raw amount per period'}" />
        <input type="number" min="1" step="1" data-rate-period-input="${pdaAttr}" value="${escapeHtml(s.periodSeconds)}" placeholder="New period (sec)" />
        <button type="button" class="button button-primary btn-sm" data-stream-action="rate-confirm" data-pda="${pdaAttr}">Confirm rate</button>
        <button type="button" class="button btn-sm" data-stream-action="close-inline" data-pda="${pdaAttr}">Cancel</button>
      </div>`;
    }

    const actions = [];
    if (canWithdraw) actions.push(`<button type="button" class="button button-primary btn-sm" data-stream-action="withdraw" data-pda="${pdaAttr}">Withdraw</button>`);
    if (canTopup) actions.push(`<button type="button" class="button btn-sm" data-stream-action="open-topup" data-pda="${pdaAttr}">Top Up</button>`);
    if (canUpdateRate) actions.push(`<button type="button" class="button btn-sm" data-stream-action="open-rate" data-pda="${pdaAttr}">Update Rate</button>`);
    if (canPause) actions.push(`<button type="button" class="button btn-sm" data-stream-action="pause" data-pda="${pdaAttr}">Pause</button>`);
    if (canResume) actions.push(`<button type="button" class="button btn-sm" data-stream-action="resume" data-pda="${pdaAttr}">Resume</button>`);
    if (canTransfer) actions.push(`<button type="button" class="button btn-sm" data-stream-action="open-transfer" data-pda="${pdaAttr}">Transfer Recipient</button>`);
    if (canCancel) actions.push(`<button type="button" class="button btn-danger btn-sm" data-stream-action="cancel" data-pda="${pdaAttr}">Cancel</button>`);

    const roleText = isSender && isRecipient ? 'Self-stream' : isSender ? 'Sending' : isRecipient ? 'Receiving' : 'Viewing';
    return `<article class="latch-stream-card" data-stream-pda="${pdaAttr}">
      <div class="between">
        <div>
          <div class="label">${escapeHtml(roleText)} · ${s.isNative ? 'Native $PQSOL' : `SPL ${escapeHtml(fmt.shortAddr(s.mint, 4, 4))}`}</div>
          <h3 style="margin:4px 0 0">${escapeHtml(s.name || `Stream #${s.streamId}`)}</h3>
        </div>
        ${streamStatusBadge(s.status)}
      </div>
      ${streamFlagChips(s)}
      <div>
        <div class="progress-meta">
          <span>Vested</span>
          <span class="mono" data-live-pct="${pdaAttr}">${pct.toFixed(2)}%</span>
        </div>
        <div class="latch-progress"><span data-live-bar="${pdaAttr}" style="width:${pct}%"></span></div>
      </div>
      <div class="facts">
        <div>Deposited <b>${escapeHtml(formatStreamAmount(s.depositedAmount, s.isNative, s.mint))}</b></div>
        <div>Unlocked <b data-live-unlocked="${pdaAttr}">${escapeHtml(formatStreamAmount(unlocked.toString(), s.isNative, s.mint))}</b></div>
        <div>Withdrawn <b>${escapeHtml(formatStreamAmount(s.withdrawnAmount, s.isNative, s.mint))}</b></div>
        <div>Withdrawable <b data-live-withdrawable="${pdaAttr}">${escapeHtml(formatStreamAmount(withdrawable.toString(), s.isNative, s.mint))}</b></div>
        <div>Sender <b><a class="mono" href="${addressLink(s.sender)}">${escapeHtml(fmt.shortAddr(s.sender, 6, 4))}</a></b></div>
        <div>Recipient <b><a class="mono" href="${addressLink(s.recipient)}">${escapeHtml(fmt.shortAddr(s.recipient, 6, 4))}</a></b></div>
        <div>Start / Cliff <b>${escapeHtml(fmt.time(s.startTime))}${s.cliffTime > s.startTime ? ` · cliff ${escapeHtml(fmt.time(s.cliffTime))}` : ''}</b></div>
        <div>Projected end <b>${escapeHtml(fmt.time(s.endTime))} · every ${escapeHtml(formatDurationShort(s.periodSeconds))}</b></div>
      </div>
      <div class="between">
        <span class="pane-note">PDA ${copyPill(s.streamPda, { short: true, mono: true, title: 'Copy stream PDA' })}</span>
        <a class="pane-link mono tiny" href="${addressLink(s.streamPda)}">Explorer ↗</a>
      </div>
      ${actions.length ? `<div class="actions tight">${actions.join('')}</div>` : ''}
      ${inlineForm}
    </article>`;
  }

  function renderStreamsList() {
    const host = $('myStreamsList');
    if (!host) return;
    const addr = activeAddress();
    let activeCount = 0;
    let withdrawableNative = 0n;
    let depositedNative = 0n;
    const now = serverNowSec();
    for (const s of state.streams) {
      if (s.status === 0 || s.status === 1) activeCount += 1;
      if (s.isNative) {
        depositedNative += BigInt(s.depositedAmount || '0');
        if (addr && s.recipient === addr) withdrawableNative += computeStreamWithdrawable(s, now);
      }
    }
    if ($('stStatTotal')) $('stStatTotal').textContent = String(state.streams.length);
    if ($('stStatActive')) $('stStatActive').textContent = String(activeCount);
    if ($('stStatWithdrawable')) $('stStatWithdrawable').textContent = `${fmt.units(withdrawableNative, 9, { maxFrac: 4 })} $PQSOL`;
    if ($('stStatDeposited')) $('stStatDeposited').textContent = `${fmt.units(depositedNative, 9, { maxFrac: 4 })} $PQSOL`;
    if ($('navStreamCount')) $('navStreamCount').textContent = String(state.streams.length);

    if (!addr) {
      host.innerHTML = '<div class="empty">Connect a wallet to load your linear / cliff streams.</div>';
      return;
    }
    if (!state.streams.length) {
      host.innerHTML = '<div class="empty">No linear or cliff streams found for this wallet yet.</div>';
      return;
    }
    host.innerHTML = state.streams.map(streamCardHtml).join('');
  }

  function tickLiveStreams() {
    const now = serverNowSec();
    for (const s of state.streams) {
      const pctEl = document.querySelector(`[data-live-pct="${s.streamPda}"]`);
      if (!pctEl) continue;
      const unlocked = computeStreamUnlocked(s, now);
      const withdrawable = computeStreamWithdrawable(s, now);
      const deposited = BigInt(s.depositedAmount || '0');
      const pct = deposited > 0n ? Math.min(100, Number((unlocked * 10000n) / deposited) / 100) : 0;
      pctEl.textContent = `${pct.toFixed(2)}%`;
      const barEl = document.querySelector(`[data-live-bar="${s.streamPda}"]`);
      if (barEl) barEl.style.width = `${pct}%`;
      const unEl = document.querySelector(`[data-live-unlocked="${s.streamPda}"]`);
      if (unEl) unEl.textContent = formatStreamAmount(unlocked.toString(), s.isNative, s.mint);
      const wEl = document.querySelector(`[data-live-withdrawable="${s.streamPda}"]`);
      if (wEl) wEl.textContent = formatStreamAmount(withdrawable.toString(), s.isNative, s.mint);
    }
  }

  async function refreshMyStreams({ silent = false } = {}) {
    const addr = activeAddress();
    showBoxError('streamsError', '');
    if (!addr) {
      state.streams = [];
      renderStreamsList();
      return;
    }
    if (!silent) $('myStreamsList').innerHTML = '<div class="loading">Loading streams from PQSOL…</div>';
    try {
      const res = await apiGet(`/api/streams/address/${encodeURIComponent(addr)}?direction=${encodeURIComponent(state.streamDir)}`);
      state.streams = Array.isArray(res?.streams) ? res.streams : [];
      if (Number.isFinite(res?.nowUnix)) {
        state.streamsClockOffset = res.nowUnix - Math.floor(Date.now() / 1000);
      }
      renderStreamsList();
    } catch (err) {
      showBoxError('streamsError', err?.message || 'Could not load streams.');
      renderStreamsList();
    }
  }

  async function handleStreamAction(action, pda) {
    const stream = state.streams.find((s) => s.streamPda === pda);
    if (!stream || state.streamsBusy) return;
    if (action === 'open-topup') { state.expandedStreamAction = { pda, mode: 'topup' }; renderStreamsList(); return; }
    if (action === 'open-transfer') { state.expandedStreamAction = { pda, mode: 'transfer' }; renderStreamsList(); return; }
    if (action === 'open-rate') { state.expandedStreamAction = { pda, mode: 'rate' }; renderStreamsList(); return; }
    if (action === 'close-inline') { state.expandedStreamAction = null; renderStreamsList(); return; }

    const addr = activeAddress();
    if (!addr) { showBoxError('streamsError', 'Connect a wallet first.'); return; }
    showBoxError('streamsError', '');
    const mint = stream.isNative ? undefined : stream.mint;
    let body;
    let endpoint = action;
    let successMsg = 'Stream updated';

    try {
      if (action === 'withdraw') {
        body = { recipient: addr, sender: stream.sender, streamPda: pda, mint, requestedAmount: '0' };
        successMsg = 'Withdrew vested stream tokens';
      } else if (action === 'pause') {
        body = { sender: addr, streamPda: pda };
        successMsg = 'Stream paused';
      } else if (action === 'resume') {
        body = { sender: addr, streamPda: pda };
        successMsg = 'Stream resumed';
      } else if (action === 'cancel') {
        body = { authority: addr, sender: stream.sender, recipient: stream.recipient, streamPda: pda, mint };
        successMsg = 'Stream cancelled';
      } else if (action === 'topup-confirm') {
        endpoint = 'topup';
        const input = document.querySelector(`[data-topup-input="${pda}"]`);
        const rawText = (input?.value || '').trim();
        let topupRaw;
        if (stream.isNative) {
          topupRaw = parseUnits(rawText, 9);
        } else if (/^\d+$/.test(rawText)) {
          topupRaw = BigInt(rawText);
        } else {
          throw new Error('For SPL streams, enter top-up amount in integer base units.');
        }
        if (topupRaw === null || topupRaw <= 0n) throw new Error('Enter a valid positive top-up amount.');
        body = { sender: addr, streamPda: pda, mint, topupAmount: topupRaw.toString() };
        successMsg = 'Stream topped up';
      } else if (action === 'transfer-confirm') {
        endpoint = 'transfer';
        const input = document.querySelector(`[data-transfer-input="${pda}"]`);
        const newRecipient = (input?.value || '').trim();
        if (!isValidAddress(newRecipient)) throw new Error('Enter a valid base58 recipient address.');
        body = { authority: addr, streamPda: pda, newRecipient };
        successMsg = 'Stream recipient transferred';
      } else if (action === 'rate-confirm') {
        endpoint = 'update-rate';
        const amtInput = document.querySelector(`[data-rate-amount-input="${pda}"]`);
        const periodInput = document.querySelector(`[data-rate-period-input="${pda}"]`);
        const rawText = (amtInput?.value || '').trim();
        let newAmountPerPeriod;
        if (stream.isNative) {
          newAmountPerPeriod = parseUnits(rawText, 9);
        } else if (/^\d+$/.test(rawText)) {
          newAmountPerPeriod = BigInt(rawText);
        } else {
          throw new Error('For SPL streams, enter new amount per period in integer base units.');
        }
        if (newAmountPerPeriod === null || newAmountPerPeriod <= 0n) throw new Error('Enter a valid positive amount per period.');
        const newPeriodSeconds = Number(periodInput?.value || 0);
        if (!Number.isInteger(newPeriodSeconds) || newPeriodSeconds < 1) throw new Error('Enter a positive integer period in seconds.');
        body = { sender: addr, streamPda: pda, newAmountPerPeriod: newAmountPerPeriod.toString(), newPeriodSeconds: String(newPeriodSeconds) };
        successMsg = 'Stream rate updated';
      } else {
        return;
      }

      state.streamsBusy = true;
      const built = await apiPost(`/api/streams/build/${endpoint}`, body);
      const sent = await sendApiInstruction(built.instruction, addr);
      state.expandedStreamAction = null;
      toast(`${successMsg} (${fmt.shortSig(sent.signature)})`, 'success');
      await refreshMyStreams({ silent: true });
      Edge.refreshHeaderBalance();
    } catch (err) {
      showBoxError('streamsError', err?.message || `Could not ${endpoint} stream.`);
    } finally {
      state.streamsBusy = false;
    }
  }

  /* ---------------- PQ Streamflow: batch payroll ---------------- */

  function parsePayrollCsv() {
    const raw = $('payrollCsv')?.value || '';
    const defaultPrefix = ($('payrollName')?.value || 'Payroll').trim() || 'Payroll';
    const periods = BigInt(Math.max(1, Math.floor(Number($('payrollPeriods')?.value || 1))));
    const lines = raw.split(/\r?\n/);
    const rows = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const cols = line.split(',').map((c) => c.trim());
      if (i === 0 && /recipient|address/i.test(cols[0]) && /amount/i.test(cols[1] || '')) continue;
      const recipient = cols[0] || '';
      const amtText = cols[1] || '';
      const name = (cols[2] || `${defaultPrefix} #${rows.length + 1}`).slice(0, MAX_STREAM_NAME_BYTES);
      const lamports = parseUnits(amtText, 9);
      let error = '';
      if (!isValidAddress(recipient)) error = 'Invalid address';
      else if (lamports === null || lamports <= 0n) error = 'Invalid amount';
      const perPeriod = lamports && lamports > 0n ? (lamports + periods - 1n) / periods : 0n;
      rows.push({ idx: rows.length, recipient, amtText, lamports, perPeriod, name, error });
    }
    return rows;
  }

  function renderPayrollPreview() {
    const rows = parsePayrollCsv();
    const tbody = $('payrollPreviewBody');
    if (!tbody) return;
    const valid = rows.filter((r) => !r.error);
    const total = valid.reduce((acc, r) => acc + r.lamports, 0n);
    if ($('payrollSummaryText')) {
      $('payrollSummaryText').textContent = `${valid.length} valid / ${rows.length} rows · ${fmt.units(total, 9, { maxFrac: 4 })} $PQSOL total`;
    }
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="hint">Paste CSV rows above to preview.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((r) => {
      const st = state.payrollStatuses[r.idx];
      let statusHtml;
      if (r.error) statusHtml = `<span class="badge badge-danger">${escapeHtml(r.error)}</span>`;
      else if (st?.state === 'signing') statusHtml = '<span class="badge badge-warn">Signing…</span>';
      else if (st?.state === 'done') statusHtml = `<span class="badge badge-soft-mint">Confirmed</span> <a class="mono tiny" href="${txLink(st.sig)}">${escapeHtml(fmt.shortSig(st.sig, 4, 4))}</a>`;
      else if (st?.state === 'error') statusHtml = `<span class="badge badge-danger" title="${escapeHtml(st.message)}">Failed</span>`;
      else statusHtml = '<span class="badge">Queued</span>';
      return `<tr>
        <td class="mono">${r.idx + 1}</td>
        <td class="mono">${escapeHtml(r.recipient ? fmt.shortAddr(r.recipient, 6, 4) : '—')}</td>
        <td>${escapeHtml(r.name)}</td>
        <td class="mono">${r.lamports ? escapeHtml(fmt.units(r.lamports, 9, { maxFrac: 6 })) : '—'}</td>
        <td class="mono">${r.perPeriod ? escapeHtml(fmt.units(r.perPeriod, 9, { maxFrac: 6 })) : '—'}</td>
        <td>${statusHtml}</td>
      </tr>`;
    }).join('');
  }

  /* ---------------- PQ Streamflow: cranker queue ---------------- */

  function renderCrankList() {
    const host = $('crankList');
    if (!host) return;
    let totalVol = 0n;
    let totalBounty = 0n;
    for (const s of state.crankable) {
      if (s.isNative) {
        totalVol += BigInt(s.withdrawableAmount || '0');
        totalBounty += BigInt(s.estimatedCrankBounty || '0');
      }
    }
    if ($('navCrankCount')) $('navCrankCount').textContent = String(state.crankable.length);
    if ($('crankStatCount')) $('crankStatCount').textContent = String(state.crankable.length);
    if ($('crankStatVolume')) $('crankStatVolume').textContent = `${fmt.units(totalVol, 9, { maxFrac: 4 })} $PQSOL`;
    if ($('crankStatBounty')) $('crankStatBounty').textContent = `${fmt.units(totalBounty, 9, { maxFrac: 6 })} $PQSOL`;

    if (!state.crankable.length) {
      host.innerHTML = '<div class="empty">No auto-withdraw streams are ready to crank right now.</div>';
      return;
    }
    const me = activeAddress();
    host.innerHTML = state.crankable.map((s) => {
      const selfCrank = me && me === s.recipient;
      const bountyText = s.isNative && !selfCrank
        ? `${fmt.units(BigInt(s.estimatedCrankBounty || '0'), 9, { maxFrac: 6 })} $PQSOL`
        : selfCrank ? '0 (self)' : '0 (SPL)';
      return `<article class="latch-stream-card">
        <div class="between">
          <div>
            <div class="label">${s.isNative ? 'Native $PQSOL' : `SPL ${escapeHtml(fmt.shortAddr(s.mint, 4, 4))}`}</div>
            <h3 style="margin:4px 0 0">${escapeHtml(s.name || `Stream #${s.streamId}`)}</h3>
          </div>
          <span class="latch-chip is-bounty">Bounty ${escapeHtml(bountyText)}</span>
        </div>
        <div class="facts">
          <div>Withdrawable <b>${escapeHtml(formatStreamAmount(s.withdrawableAmount, s.isNative, s.mint))}</b></div>
          <div>Recipient <b><a class="mono" href="${addressLink(s.recipient)}">${escapeHtml(fmt.shortAddr(s.recipient, 6, 4))}</a></b></div>
          <div>Sender <b><a class="mono" href="${addressLink(s.sender)}">${escapeHtml(fmt.shortAddr(s.sender, 6, 4))}</a></b></div>
          <div>Stream PDA <b>${copyPill(s.streamPda, { short: true, mono: true })}</b></div>
        </div>
        <div class="actions tight">
          <button type="button" class="button button-primary btn-sm" data-crank-pda="${escapeHtml(s.streamPda)}">Crank &amp; Earn 0.1% Bounty</button>
        </div>
      </article>`;
    }).join('');
  }

  async function refreshCrankable({ silent = false } = {}) {
    showBoxError('crankError', '');
    if (!silent) $('crankList').innerHTML = '<div class="loading">Loading crankable streams…</div>';
    try {
      const res = await apiGet('/api/streams/crankable');
      state.crankable = Array.isArray(res?.streams) ? res.streams : [];
      renderCrankList();
    } catch (err) {
      showBoxError('crankError', err?.message || 'Could not load crankable queue.');
      renderCrankList();
    }
  }

  /* ---------------- PQ Streamflow: Merkle airdrops ---------------- */

  function parseAirdropCsv() {
    const raw = $('airdropCsv')?.value || '';
    const decimals = parseDecimalsInput('airdropDecimals', 9);
    const lines = raw.split(/\r?\n/);
    const entries = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const cols = line.split(',').map((c) => c.trim());
      if (i === 0 && /address|claimant/i.test(cols[0]) && /amount/i.test(cols[1] || '')) continue;
      const claimant = cols[0] || '';
      const amtText = cols[1] || '';
      if (!isValidAddress(claimant)) throw new Error(`Row ${i + 1}: invalid base58 address.`);
      const rawAmt = parseUnits(amtText, decimals);
      if (rawAmt === null || rawAmt <= 0n) throw new Error(`Row ${i + 1}: invalid amount "${amtText}".`);
      entries.push({ claimant, amount: rawAmt.toString() });
    }
    if (!entries.length) throw new Error('Enter at least one address,amount row.');
    return { entries, decimals };
  }

  async function buildMerkleTreeFromForm() {
    showBoxError('airdropCreateError', '');
    const { entries, decimals } = parseAirdropCsv();
    const mint = parseMintInput($('airdropMint').value);
    const tree = await apiPost('/api/streams/airdrops/build-tree', { entries });
    state.builtTree = tree;
    state.builtTreeDecimals = decimals;
    state.builtTreeMint = mint || '';
    const preview = $('airdropTreePreview');
    const jsonPayload = JSON.stringify({
      rootHex: tree.rootHex,
      totalAmount: tree.totalAmount,
      numNodes: tree.numNodes,
      depth: tree.depth,
      decimals,
      mint: mint || SYSTEM_PROGRAM,
      proofs: tree.proofs,
    }, null, 2);
    preview.hidden = false;
    preview.innerHTML = `<div class="between"><b>Merkle tree ready</b><span class="badge badge-soft-mint">depth ${tree.depth}</span></div>
      <div class="facts mt">
        <div>Merkle root <b class="mono">${escapeHtml(fmt.shortAddr(tree.rootHex, 10, 8))}</b></div>
        <div>Total claimable <b>${escapeHtml(fmt.units(BigInt(tree.totalAmount), decimals, { maxFrac: 6 }))} ${mint ? 'tokens' : '$PQSOL'}</b></div>
        <div>Recipients <b>${tree.numNodes}</b></div>
      </div>
      <details class="mt"><summary class="hint" style="cursor:pointer">View / copy full proof JSON</summary><textarea readonly class="mono-csv mt" style="min-height:110px">${escapeHtml(jsonPayload)}</textarea></details>`;
    return { tree, decimals, mint };
  }

  function renderAirdropsList() {
    const host = $('airdropsList');
    if (!host) return;
    if ($('navAirdropCount')) $('navAirdropCount').textContent = String(state.airdrops.length);
    if (!state.airdrops.length) {
      host.innerHTML = '<div class="empty">No Merkle airdrop distributors deployed yet.</div>';
      return;
    }
    const me = activeAddress();
    host.innerHTML = state.airdrops.map((a) => {
      const saved = findSavedTree(a.distributorPda, a.merkleRootHex);
      const eligible = me && saved?.proofs?.find((p) => p.claimant === me);
      const statusBadgeHtml = a.clawedBack
        ? '<span class="badge badge-danger">Clawed back</span>'
        : a.canClawback
          ? '<span class="badge badge-warn">Clawback open</span>'
          : a.isActive
            ? '<span class="badge badge-soft-mint">Active</span>'
            : '<span class="badge">Scheduled</span>';
      const clawbackBtn = me && me === a.creator && a.canClawback && !a.clawedBack
        ? `<button type="button" class="button btn-danger btn-sm" data-airdrop-clawback="${escapeHtml(a.distributorPda)}">Clawback</button>`
        : '';
      const vestedChip = a.vested
        ? `<span class="latch-chip is-warn">Vested · Cliff ${((Number(a.unlockCliffBps || 0)) / 100).toFixed(1)}%</span>`
        : '<span class="latch-chip">Instant</span>';
      const vestedFact = a.vested
        ? `<div>Unlock schedule <b>${escapeHtml(fmt.time(a.unlockStartTs))} → ${escapeHtml(fmt.time(a.unlockEndTs))}</b></div>`
        : '';
      return `<article class="latch-stream-card">
        <div class="between">
          <div>
            <div class="label">${a.isNative ? 'Native $PQSOL Airdrop' : `SPL ${escapeHtml(fmt.shortAddr(a.mint, 4, 4))}`}</div>
            <h3 style="margin:4px 0 0">Distributor #${escapeHtml(a.distributorId)}</h3>
          </div>
          ${statusBadgeHtml}
        </div>
        <div class="latch-flag-chips">
          ${vestedChip}
          ${eligible ? '<span class="latch-chip is-bounty">Your wallet is eligible (proof saved locally)</span>' : ''}
        </div>
        <div>
          <div class="progress-meta"><span>Claimed (${escapeHtml(a.numNodesClaimed)}/${escapeHtml(a.maxNumNodes)} nodes)</span><span class="mono">${Number(a.claimedPct || 0).toFixed(1)}%</span></div>
          <div class="latch-progress"><span style="width:${Math.min(100, Number(a.claimedPct || 0))}%"></span></div>
        </div>
        <div class="facts">
          <div>Claimed <b>${escapeHtml(formatStreamAmount(a.totalClaimed, a.isNative, a.mint))}</b></div>
          <div>Max total <b>${escapeHtml(formatStreamAmount(a.maxTotalClaim, a.isNative, a.mint))}</b></div>
          <div>Creator <b><a class="mono" href="${addressLink(a.creator)}">${escapeHtml(fmt.shortAddr(a.creator, 6, 4))}</a></b></div>
          <div>Clawback after <b>${escapeHtml(fmt.time(a.clawbackTs))}</b></div>
          ${vestedFact}
          <div>Root <b class="mono">${escapeHtml(fmt.shortAddr(a.merkleRootHex, 8, 6))}</b></div>
          <div>PDA <b>${copyPill(a.distributorPda, { short: true, mono: true })}</b></div>
        </div>
        <div class="actions tight">
          <button type="button" class="button btn-sm" data-airdrop-load="${escapeHtml(a.distributorPda)}" data-airdrop-root="${escapeHtml(a.merkleRootHex)}">Load for Claim</button>
          <button type="button" class="button btn-sm" data-airdrop-copy-link="${escapeHtml(a.distributorPda)}">Copy Claim Portal Link</button>
          ${clawbackBtn}
        </div>
      </article>`;
    }).join('');
  }

  async function refreshAirdrops({ silent = false } = {}) {
    showBoxError('airdropsError', '');
    if (!silent) $('airdropsList').innerHTML = '<div class="loading">Loading on-chain airdrops…</div>';
    try {
      const res = await apiGet('/api/streams/airdrops');
      state.airdrops = Array.isArray(res?.airdrops) ? res.airdrops : [];
      renderAirdropsList();
    } catch (err) {
      showBoxError('airdropsError', err?.message || 'Could not load airdrops.');
      renderAirdropsList();
    }
  }

  function checkAirdropEligibility() {
    showBoxError('airdropClaimError', '');
    hideResultBox('airdropClaimResult');
    const box = $('claimEligibilityBox');
    const claimBtn = $('claimAirdropBtn');
    state.matchedClaim = null;
    claimBtn.disabled = true;

    const pda = $('claimDistributorPda').value.trim();
    const claimant = ($('claimAddress').value.trim() || activeAddress()).trim();
    if (!isValidAddress(pda)) { showBoxError('airdropClaimError', 'Enter a valid distributor PDA.'); box.hidden = true; return; }
    if (!isValidAddress(claimant)) { showBoxError('airdropClaimError', 'Enter a valid claimant address (or connect your wallet).'); box.hidden = true; return; }

    let treeText = $('claimProofJson').value.trim();
    const distMeta = state.airdrops.find((a) => a.distributorPda === pda)
      || (state.deepLinkedAirdrop?.distributorPda === pda ? state.deepLinkedAirdrop : null);
    if (!treeText) {
      const saved = findSavedTree(pda, distMeta?.merkleRootHex);
      if (saved) {
        treeText = JSON.stringify(saved, null, 2);
        $('claimProofJson').value = treeText;
      }
    }
    if (!treeText) {
      showBoxError('airdropClaimError', 'No proof tree saved locally for this distributor. Paste the Merkle proof JSON.');
      box.hidden = true;
      return;
    }
    let parsed;
    try { parsed = JSON.parse(treeText); } catch {
      showBoxError('airdropClaimError', 'Invalid JSON in proof tree field.');
      box.hidden = true;
      return;
    }
    const proofs = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.proofs) ? parsed.proofs : []);
    const match = proofs.find((p) => p?.claimant === claimant);
    box.hidden = false;
    if (!match) {
      box.innerHTML = `<b class="error-text">Not eligible</b><p class="hint" style="margin:4px 0 0">Address <code>${escapeHtml(fmt.shortAddr(claimant, 6, 4))}</code> was not found in the ${proofs.length} proofs.</p>`;
      return;
    }
    const decimals = Number.isInteger(parsed?.decimals) ? parsed.decimals : (distMeta?.isNative !== false ? 9 : 0);
    const isNative = distMeta ? distMeta.isNative : (!parsed?.mint || parsed.mint === SYSTEM_PROGRAM);
    const mint = distMeta ? (distMeta.isNative ? undefined : distMeta.mint) : (isNative ? undefined : parsed.mint);
    const vested = Boolean(distMeta ? distMeta.vested : parsed?.vested);
    state.matchedClaim = {
      distributorPda: pda,
      claimant,
      index: String(match.index),
      amount: String(match.amount),
      proof: match.proofHex || match.proof || [],
      mint,
      isNative,
      vested,
    };
    const amtText = isNative ? `${fmt.units(BigInt(match.amount), 9, { maxFrac: 6 })} $PQSOL` : `${match.amount} raw (${decimals}d)`;
    box.innerHTML = `<div class="between"><b>Eligible to claim${vested ? ' (Vested)' : ''}</b><span class="badge badge-soft-mint">Index #${escapeHtml(match.index)}</span></div>
      <div class="facts mt">
        <div>Allocation <b>${escapeHtml(amtText)}</b></div>
        <div>Proof depth <b>${state.matchedClaim.proof.length} hashes</b></div>
      </div>`;
    claimBtn.disabled = claimant !== activeAddress();
    if (claimant !== activeAddress()) {
      showBoxError('airdropClaimError', 'Connect the eligible claimant wallet to submit this claim.');
    }
  }

  /* ---------------- event wiring ---------------- */

  $('latchNav').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-tab]');
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });
  $('latchPrimaryCta').addEventListener('click', () => {
    switchTab($('latchPrimaryCta').dataset.targetTab || 'streams');
  });

  // Conditional escrow form submit
  $('scheduleForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    showError('');
    hideResultBox('scheduleResult');
    const addr = activeAddress();
    if (!addr) { showError('Connect or create a PQSOL wallet on the Wallet page first.'); return; }
    const inputs = readCreateInputs();
    const validation = validateCreate(inputs);
    if (validation) { showError(validation); return; }
    state.busy = true;
    const btn = $('scheduleSubmit');
    btn.disabled = true;
    btn.textContent = 'Preparing CreateSchedule transaction…';
    resetSchedRail();
    setSchedRailStep(0, 'active', 'Deriving PDAs…');
    try {
      const sdk = await ensureSdk();
      const { escrowPda, vaultPda } = derivePdasSync(sdk, state.programId, addr, state.scheduleId);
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
        [addr, true, true],
        [inputs.recipient, false, false],
        [escrowPda, false, true],
        [vaultPda, false, true],
        [SYSTEM_PROGRAM, false, false],
      ], data);
      const tx = await buildTx(sdk, addr, [ix]);
      setSchedRailStep(0, 'done', fmt.shortAddr(escrowPda, 4, 4));
      setSchedRailStep(1, 'active', 'Awaiting wallet');
      btn.textContent = 'Approve in PQSOL wallet…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
      setSchedRailStep(1, 'done', 'Signed');
      setSchedRailStep(2, 'done', 'Confirmed');
      setSchedRailStep(3, 'done', 'Escrow locked');
      state.known.add(escrowPda);
      saveKnown();
      setResultBox('scheduleResult', `<b>Scheduled payment locked on PQSOL</b><br>Amount ${escapeHtml(fmt.units(inputs.amountLamports, 9, { maxFrac: 9 }))} $PQSOL<br>Escrow ${copyPill(escrowPda, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast('Scheduled payment created', 'success');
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
      } else if (err?.code === 'CANCELLED') showError('Unlock cancelled.');
      else if (err?.code === 'REJECTED') showError('Request cancelled in wallet.');
      else showError(message || 'Could not create schedule.');
      if (logs.length) {
        setResultBox('scheduleResult', `<details><summary>Transaction logs</summary><pre class="log-view">${escapeHtml(logs.join('\n'))}</pre></details>`, 'error');
      }
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = 'Lock & schedule $PQSOL';
    }
  });

  // Conditional escrow claim / cancel
  $('schedulesGrid').addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-action]');
    if (!btn || state.actionBusy) return;
    const action = btn.dataset.action;
    const escrowPda = btn.dataset.escrow;
    const schedule = state.schedules.find((s) => s.escrowPda === escrowPda);
    if (!schedule) return;
    const addr = activeAddress();
    if (!addr) { showDirectoryError('Connect a PQSOL wallet first.'); toast('Connect a wallet first', 'error'); return; }
    if (action === 'cancel' && addr !== schedule.sender) { showDirectoryError('Only the sender can cancel this schedule.'); return; }
    state.actionBusy = `${action}:${escrowPda}`;
    btn.disabled = true;
    showDirectoryError('');
    try {
      const sdk = await ensureSdk();
      const accounts = action === 'claim'
        ? [[addr, true, false], [schedule.recipient, false, true], [schedule.escrowPda, false, true], [schedule.vaultPda, false, true], [SYSTEM_PROGRAM, false, false]]
        : [[schedule.sender, true, true], [schedule.escrowPda, false, true], [schedule.vaultPda, false, true], [SYSTEM_PROGRAM, false, false]];
      const ix = makeInstruction(sdk, state.programId, accounts, Uint8Array.of(action === 'claim' ? 1 : 2));
      const tx = await buildTx(sdk, addr, [ix]);
      await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
      toast(action === 'claim' ? `Claimed ${fmt.edge(schedule.amountEdge, { maxFrac: 9 })} $PQSOL` : 'Schedule cancelled — $PQSOL refunded', 'success');
      await refreshSchedules({ silent: true });
      Edge.refreshHeaderBalance();
    } catch (err) {
      if (err?.code === 'CANCELLED') showDirectoryError('Unlock cancelled.');
      else if (err?.code === 'REJECTED') showDirectoryError('Request cancelled in wallet.');
      else showDirectoryError(err?.message || `Could not ${action} schedule.`);
      renderDirectory();
    } finally {
      state.actionBusy = '';
    }
  });

  // Escrow controls
  for (const id of ['condTimeEnabled', 'condSlotEnabled', 'condBalanceEnabled']) {
    $(id).addEventListener('change', () => { syncConditionInputs(); renderSummary(); });
  }
  for (const id of ['schedRecipient', 'schedAmount', 'schedUnlockTime', 'schedUnlockSlot', 'schedMinBalance']) {
    $(id).addEventListener('input', renderSummary);
  }
  $('schedMemo').addEventListener('input', () => { renderMemoCount(); renderSummary(); });
  document.querySelectorAll('[data-preset-minutes]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = new Date(Date.now() + Number(btn.dataset.presetMinutes) * 60_000);
      $('condTimeEnabled').checked = true;
      $('schedUnlockTime').value = toLocalDateTimeInput(target);
      syncConditionInputs();
      renderSummary();
    });
  });
  $('slotPlus50').addEventListener('click', () => {
    if (state.currentSlot == null) { toast('Current slot unavailable — refresh first', 'error'); return; }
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

  // Linear / cliff stream form wiring
  for (const id of ['streamName', 'streamMint', 'streamDecimals', 'streamAmount', 'streamCliffAmount', 'streamStartTime', 'streamCliffTime', 'streamPeriodValue', 'streamPeriodUnit', 'streamPeriods']) {
    $(id).addEventListener('input', updateStreamPreview);
    $(id).addEventListener('change', updateStreamPreview);
  }
  for (const id of ['flagCancelSender', 'flagCancelRecipient', 'flagTransferSender', 'flagTransferRecipient', 'flagPausable', 'flagCanTopup', 'flagAutoWithdraw', 'flagCanUpdateRate']) {
    $(id).addEventListener('change', updateStreamPreview);
  }
  $('streamForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.streamsBusy) return;
    showBoxError('streamFormError', '');
    hideResultBox('streamFormResult');
    const addr = activeAddress();
    if (!addr) { showBoxError('streamFormError', 'Connect a PQSOL wallet first.'); return; }
    const recipient = $('streamRecipient').value.trim();
    const name = $('streamName').value.trim();
    if (!isValidAddress(recipient)) { showBoxError('streamFormError', 'Enter a valid base58 recipient address.'); return; }
    if (new TextEncoder().encode(name).length > MAX_STREAM_NAME_BYTES) { showBoxError('streamFormError', 'Stream name must be at most 64 UTF-8 bytes.'); return; }
    let mint;
    try { mint = parseMintInput($('streamMint').value); } catch (err) { showBoxError('streamFormError', err.message); return; }
    const p = computeStreamParams();
    if (p.deposited === null || p.deposited <= 0n) { showBoxError('streamFormError', 'Enter a valid deposit amount greater than zero.'); return; }
    if (p.cliffAmount === null || p.cliffAmount < 0n || p.cliffAmount > p.deposited) { showBoxError('streamFormError', 'Cliff amount must be between 0 and deposit amount.'); return; }
    if (p.startUnix > 0 && p.cliffUnix > 0 && p.cliffUnix < p.startUnix) { showBoxError('streamFormError', 'Cliff time must be on or after start time.'); return; }
    const btn = $('streamSubmit');
    state.streamsBusy = true;
    btn.disabled = true;
    btn.textContent = 'Building stream tx…';
    try {
      const startTime = p.startUnix > 0 ? p.startUnix : Math.floor(Date.now() / 1000);
      const cliffTime = p.cliffUnix > 0 ? p.cliffUnix : startTime;
      const built = await apiPost('/api/streams/build/create', {
        sender: addr,
        recipient,
        mint,
        streamId: newRandomU64().toString(),
        startTime,
        cliffTime,
        cliffAmount: p.cliffAmount.toString(),
        periodSeconds: p.periodSeconds.toString(),
        amountPerPeriod: p.amountPerPeriod.toString(),
        depositedAmount: p.deposited.toString(),
        flags: p.flags,
        name,
      });
      btn.textContent = 'Approve in wallet…';
      const sent = await sendApiInstruction(built.instruction, addr);
      setResultBox('streamFormResult', `<b>Stream created on-chain</b><br>Stream PDA ${copyPill(built.streamPda, { mono: true })}<br>Vault ${copyPill(built.vault, { mono: true })}<br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast('Linear/cliff stream created', 'success');
      $('streamAmount').value = '';
      $('streamCliffAmount').value = '';
      $('streamName').value = '';
      updateStreamPreview();
      await refreshMyStreams({ silent: true });
      Edge.refreshHeaderBalance();
    } catch (err) {
      showBoxError('streamFormError', err?.message || 'Could not create stream.');
    } finally {
      state.streamsBusy = false;
      btn.disabled = false;
      btn.textContent = 'Create vesting stream';
    }
  });

  $('streamDirFilters').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-dir]');
    if (!btn) return;
    state.streamDir = btn.dataset.dir;
    document.querySelectorAll('#streamDirFilters [data-dir]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    refreshMyStreams();
  });
  $('refreshStreams').addEventListener('click', () => refreshMyStreams());
  $('myStreamsList').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-stream-action]');
    if (!btn) return;
    handleStreamAction(btn.dataset.streamAction, btn.dataset.pda);
  });

  $('lookupStreamBtn').addEventListener('click', async () => {
    const pda = $('lookupStreamPda').value.trim();
    showBoxError('lookupStreamError', '');
    $('lookupStreamResult').innerHTML = '';
    if (!isValidAddress(pda)) { showBoxError('lookupStreamError', 'Enter a valid stream PDA address.'); return; }
    try {
      const s = await apiGet(`/api/streams/${encodeURIComponent(pda)}`);
      $('lookupStreamResult').innerHTML = streamCardHtml(s);
    } catch (err) {
      showBoxError('lookupStreamError', err?.message || 'Stream not found.');
    }
  });

  // Batch payroll wiring
  for (const id of ['payrollCsv', 'payrollName', 'payrollPeriods', 'payrollPeriodValue', 'payrollPeriodUnit']) {
    $(id).addEventListener('input', () => { state.payrollStatuses = []; renderPayrollPreview(); });
    $(id).addEventListener('change', () => { state.payrollStatuses = []; renderPayrollPreview(); });
  }
  $('payrollForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.payrollBusy) return;
    showBoxError('payrollError', '');
    const addr = activeAddress();
    if (!addr) { showBoxError('payrollError', 'Connect a PQSOL wallet first.'); return; }
    const rows = parsePayrollCsv();
    const valid = rows.filter((r) => !r.error);
    if (!valid.length) { showBoxError('payrollError', 'Add at least one valid recipient,amountPqsol row.'); return; }
    const periodVal = Math.max(1, Math.floor(Number($('payrollPeriodValue').value || 1)));
    const periodUnit = Math.max(1, Math.floor(Number($('payrollPeriodUnit').value || 86400)));
    const periodSeconds = BigInt(periodVal) * BigInt(periodUnit);
    const startUnix = toUnixFromInput($('payrollStart').value) || Math.floor(Date.now() / 1000);
    let flags = 0;
    if ($('payrollCancelSender').checked) flags |= STREAM_FLAGS.CANCEL_SENDER;
    if ($('payrollPausable').checked) flags |= STREAM_FLAGS.PAUSABLE;
    if ($('payrollAutoWithdraw').checked) flags |= STREAM_FLAGS.AUTO_WITHDRAW;

    state.payrollBusy = true;
    const btn = $('payrollSubmit');
    btn.disabled = true;
    let okCount = 0;
    try {
      for (const row of valid) {
        state.payrollStatuses[row.idx] = { state: 'signing' };
        renderPayrollPreview();
        btn.textContent = `Signing ${okCount + 1}/${valid.length}…`;
        try {
          const built = await apiPost('/api/streams/build/create', {
            sender: addr,
            recipient: row.recipient,
            streamId: newRandomU64().toString(),
            startTime: startUnix,
            cliffTime: startUnix,
            cliffAmount: '0',
            periodSeconds: periodSeconds.toString(),
            amountPerPeriod: row.perPeriod.toString(),
            depositedAmount: row.lamports.toString(),
            flags,
            name: row.name,
          });
          const sent = await sendApiInstruction(built.instruction, addr);
          state.payrollStatuses[row.idx] = { state: 'done', sig: sent.signature };
          okCount += 1;
          renderPayrollPreview();
        } catch (err) {
          state.payrollStatuses[row.idx] = { state: 'error', message: err?.message || 'Failed' };
          renderPayrollPreview();
          if (err?.code === 'CANCELLED' || err?.code === 'REJECTED') {
            showBoxError('payrollError', `Stopped at row ${row.idx + 1}: wallet cancelled.`);
            break;
          }
        }
      }
      toast(`Payroll complete: ${okCount}/${valid.length} streams created`, okCount === valid.length ? 'success' : 'error');
      Edge.refreshHeaderBalance();
    } finally {
      state.payrollBusy = false;
      btn.disabled = false;
      btn.textContent = 'Create payroll streams sequentially';
    }
  });

  // Cranker queue wiring
  $('refreshCrank').addEventListener('click', () => refreshCrankable());
  $('crankList').addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-crank-pda]');
    if (!btn || state.crankBusy) return;
    const pda = btn.dataset.crankPda;
    const s = state.crankable.find((x) => x.streamPda === pda);
    if (!s) return;
    const addr = activeAddress();
    if (!addr) { showBoxError('crankError', 'Connect a wallet first to crank.'); return; }
    state.crankBusy = true;
    btn.disabled = true;
    showBoxError('crankError', '');
    hideResultBox('crankResult');
    try {
      const built = await apiPost('/api/streams/build/crank', {
        cranker: addr,
        recipient: s.recipient,
        sender: s.sender,
        streamPda: pda,
        mint: s.isNative ? undefined : s.mint,
      });
      const sent = await sendApiInstruction(built.instruction, addr);
      setResultBox('crankResult', `<b>Cranked stream ${escapeHtml(fmt.shortAddr(pda, 6, 4))}</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast('Stream cranked!', 'success');
      await refreshCrankable({ silent: true });
      Edge.refreshHeaderBalance();
    } catch (err) {
      showBoxError('crankError', err?.message || 'Could not crank stream.');
    } finally {
      state.crankBusy = false;
      btn.disabled = false;
    }
  });

  // Merkle Airdrop wiring
  $('airdropVestedToggle').addEventListener('change', () => {
    $('airdropVestedFields').hidden = !$('airdropVestedToggle').checked;
  });
  $('refreshAirdrops').addEventListener('click', () => refreshAirdrops());
  $('buildAirdropTreeBtn').addEventListener('click', async () => {
    try { await buildMerkleTreeFromForm(); } catch (err) { showBoxError('airdropCreateError', err?.message || 'Could not build Merkle tree.'); }
  });
  $('airdropCreateForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.airdropsBusy) return;
    showBoxError('airdropCreateError', '');
    hideResultBox('airdropCreateResult');
    const addr = activeAddress();
    if (!addr) { showBoxError('airdropCreateError', 'Connect a PQSOL wallet first.'); return; }
    const btn = $('deployAirdropBtn');
    state.airdropsBusy = true;
    btn.disabled = true;
    try {
      const { tree, decimals, mint } = await buildMerkleTreeFromForm();
      const startTs = toUnixFromInput($('airdropStartTs').value) || Math.floor(Date.now() / 1000);
      const endTs = toUnixFromInput($('airdropEndTs').value) || 0;
      let clawbackTs = toUnixFromInput($('airdropClawbackTs').value);
      if (!clawbackTs) clawbackTs = Math.max(startTs, endTs) + 86400;
      if (clawbackTs < startTs || (endTs > 0 && clawbackTs < endTs)) {
        throw new Error('Clawback time must be on or after both start and end times.');
      }
      const distributorId = newRandomU64().toString();
      const isVested = $('airdropVestedToggle').checked;
      let endpoint = '/api/streams/airdrops/build/create';
      const payload = {
        creator: addr,
        mint,
        distributorId,
        merkleRoot: tree.rootHex,
        maxTotalClaim: tree.totalAmount,
        maxNumNodes: tree.numNodes,
        startTs,
        endTs,
        clawbackTs,
      };
      let unlockStartTs = null;
      let unlockEndTs = null;
      let unlockCliffBps = 0;
      if (isVested) {
        endpoint = '/api/streams/airdrops/build/create-vested';
        unlockStartTs = toUnixFromInput($('airdropUnlockStart').value) || startTs;
        unlockEndTs = toUnixFromInput($('airdropUnlockEnd').value) || Math.max(unlockStartTs, clawbackTs);
        unlockCliffBps = Math.floor(Number($('airdropCliffBps').value || 0));
        if (!Number.isInteger(unlockCliffBps) || unlockCliffBps < 0 || unlockCliffBps > 10000) {
          throw new Error('Cliff BPS must be an integer between 0 and 10000.');
        }
        if (unlockEndTs < unlockStartTs) {
          throw new Error('Unlock end time must be on or after unlock start time.');
        }
        payload.unlockStartTs = unlockStartTs;
        payload.unlockEndTs = unlockEndTs;
        payload.unlockCliffBps = unlockCliffBps;
      }
      const built = await apiPost(endpoint, payload);
      const sent = await sendApiInstruction(built.instruction, addr);
      saveAirdropTree(built.distributorPda, {
        distributorPda: built.distributorPda,
        rootHex: tree.rootHex,
        totalAmount: tree.totalAmount,
        numNodes: tree.numNodes,
        depth: tree.depth,
        decimals,
        mint: mint || SYSTEM_PROGRAM,
        vested: isVested,
        unlockStartTs,
        unlockEndTs,
        unlockCliffBps,
        proofs: tree.proofs,
      });
      const portalUrl = `https://pqsol.xyz/claim/${built.distributorPda}`;
      setResultBox('airdropCreateResult', `<b>${isVested ? 'Vested Merkle Airdrop' : 'Merkle Airdrop'} deployed</b><br>Distributor ${copyPill(built.distributorPda, { mono: true })}<br>Claim portal: <a href="/claim/${escapeHtml(built.distributorPda)}">${escapeHtml(portalUrl)}</a><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a><br><small>Proof tree saved in this browser for 1-click claiming.</small>`);
      toast('Merkle airdrop deployed!', 'success');
      await refreshAirdrops({ silent: true });
      Edge.refreshHeaderBalance();
    } catch (err) {
      showBoxError('airdropCreateError', err?.message || 'Could not deploy airdrop.');
    } finally {
      state.airdropsBusy = false;
      btn.disabled = false;
    }
  });

  $('checkAirdropBtn').addEventListener('click', checkAirdropEligibility);
  $('airdropClaimForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.airdropsBusy) return;
    if (!state.matchedClaim) checkAirdropEligibility();
    if (!state.matchedClaim) return;
    const addr = activeAddress();
    if (!addr || addr !== state.matchedClaim.claimant) { showBoxError('airdropClaimError', 'Connect the eligible claimant wallet first.'); return; }
    state.airdropsBusy = true;
    const btn = $('claimAirdropBtn');
    btn.disabled = true;
    showBoxError('airdropClaimError', '');
    hideResultBox('airdropClaimResult');
    try {
      const claimEndpoint = state.matchedClaim.vested
        ? '/api/streams/airdrops/build/claim-vested'
        : '/api/streams/airdrops/build/claim';
      const claimBody = state.matchedClaim.vested
        ? {
            claimant: addr,
            distributorPda: state.matchedClaim.distributorPda,
            mint: state.matchedClaim.mint,
            index: state.matchedClaim.index,
            totalAllocation: state.matchedClaim.amount,
            proof: state.matchedClaim.proof,
          }
        : {
            claimant: addr,
            distributorPda: state.matchedClaim.distributorPda,
            mint: state.matchedClaim.mint,
            index: state.matchedClaim.index,
            amount: state.matchedClaim.amount,
            proof: state.matchedClaim.proof,
          };
      const built = await apiPost(claimEndpoint, claimBody);
      const sent = await sendApiInstruction(built.instruction, addr);
      setResultBox('airdropClaimResult', `<b>Airdrop claimed!</b><br>ClaimStatus ${copyPill(built.claimStatusPda, { mono: true })}<br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast('Airdrop claimed!', 'success');
      await refreshAirdrops({ silent: true });
      Edge.refreshHeaderBalance();
    } catch (err) {
      showBoxError('airdropClaimError', err?.message || 'Could not claim airdrop.');
    } finally {
      state.airdropsBusy = false;
      btn.disabled = false;
    }
  });

  $('airdropsList').addEventListener('click', async (event) => {
    const copyLinkBtn = event.target.closest('[data-airdrop-copy-link]');
    if (copyLinkBtn) {
      const portalUrl = `https://pqsol.xyz/claim/${copyLinkBtn.dataset.airdropCopyLink}`;
      try {
        if (Edge.copyText) await Edge.copyText(portalUrl);
        else await navigator.clipboard.writeText(portalUrl);
        toast('Claim portal link copied!', 'success');
      } catch {
        toast(portalUrl, 'success');
      }
      return;
    }
    const loadBtn = event.target.closest('[data-airdrop-load]');
    if (loadBtn) {
      const pda = loadBtn.dataset.airdropLoad;
      const root = loadBtn.dataset.airdropRoot;
      $('claimDistributorPda').value = pda;
      if (!$('claimAddress').value.trim() && activeAddress()) $('claimAddress').value = activeAddress();
      const saved = findSavedTree(pda, root);
      $('claimProofJson').value = saved ? JSON.stringify(saved, null, 2) : '';
      checkAirdropEligibility();
      $('airdropClaimForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const clawBtn = event.target.closest('[data-airdrop-clawback]');
    if (clawBtn && !state.airdropsBusy) {
      const pda = clawBtn.dataset.airdropClawback;
      const dist = state.airdrops.find((a) => a.distributorPda === pda);
      const addr = activeAddress();
      if (!dist || !addr) return;
      state.airdropsBusy = true;
      clawBtn.disabled = true;
      showBoxError('airdropsError', '');
      try {
        const built = await apiPost('/api/streams/airdrops/build/clawback', {
          creator: addr,
          distributorPda: pda,
          mint: dist.isNative ? undefined : dist.mint,
        });
        await sendApiInstruction(built.instruction, addr);
        toast('Unclaimed airdrop funds clawed back', 'success');
        await refreshAirdrops({ silent: true });
        Edge.refreshHeaderBalance();
      } catch (err) {
        showBoxError('airdropsError', err?.message || 'Clawback failed.');
      } finally {
        state.airdropsBusy = false;
        clawBtn.disabled = false;
      }
    }
  });

  window.addEventListener('edgewallet:change', () => {
    renderWallet();
    renderSummary();
    renderDirectory();
    if (state.activeTab === 'streams') refreshMyStreams({ silent: true });
    if (state.activeTab === 'crank') renderCrankList();
    if (state.activeTab === 'airdrops') renderAirdropsList();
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
    if (state.activeTab === 'streams' && state.streams.length) tickLiveStreams();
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
    // Sensible default clawback time (+7 days) & unlock window for Merkle airdrop form
    $('airdropClawbackTs').value = toLocalDateTimeInput(new Date(Date.now() + 7 * 86400_000));
    $('airdropUnlockStart').value = toLocalDateTimeInput(new Date());
    $('airdropUnlockEnd').value = toLocalDateTimeInput(new Date(Date.now() + 7 * 86400_000));
    syncConditionInputs();
    renderMemoCount();
    renderWallet();
    renderSummary();
    updateStreamPreview();
    renderPayrollPreview();

    const claimMatch = location.pathname.match(/^\/claim\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    if (claimMatch) {
      switchTab('airdrops');
      const targetPda = claimMatch[1];
      $('claimDistributorPda').value = targetPda;
      const banner = $('claimDeepLinkBanner');
      banner.hidden = false;
      banner.innerHTML = `<div class="loading">Loading claim portal ${escapeHtml(fmt.shortAddr(targetPda, 6, 4))}…</div>`;
      apiGet(`/api/streams/airdrops/${encodeURIComponent(targetPda)}`).then((dist) => {
        state.deepLinkedAirdrop = dist;
        banner.innerHTML = `<div class="between"><b>Claim Portal · Distributor #${escapeHtml(dist.distributorId)}</b><span class="badge ${dist.vested ? 'badge-warn' : 'badge-soft-mint'}">${dist.vested ? `Vested (${(Number(dist.unlockCliffBps || 0) / 100).toFixed(1)}% cliff)` : 'Instant'}</span></div>
          <div class="facts mt">
            <div>Asset <b>${dist.isNative ? 'Native $PQSOL' : escapeHtml(fmt.shortAddr(dist.mint, 6, 4))}</b></div>
            <div>Claimed <b>${escapeHtml(dist.numNodesClaimed)}/${escapeHtml(dist.maxNumNodes)} (${Number(dist.claimedPct || 0).toFixed(1)}%)</b></div>
            ${dist.vested ? `<div>Unlock <b>${escapeHtml(fmt.time(dist.unlockStartTs))} → ${escapeHtml(fmt.time(dist.unlockEndTs))}</b></div>` : ''}
          </div>`;
        const saved = findSavedTree(targetPda, dist.merkleRootHex);
        if (saved && !$('claimProofJson').value.trim()) $('claimProofJson').value = JSON.stringify(saved, null, 2);
        if ($('claimProofJson').value.trim()) checkAirdropEligibility();
      }).catch((err) => {
        banner.innerHTML = `<span class="error-text">${escapeHtml(err?.message || 'Could not load airdrop distributor.')}</span>`;
      });
    } else {
      const hashTab = (location.hash || '').replace(/^#/, '').toLowerCase();
      if (TAB_META[hashTab]) switchTab(hashTab);
    }

    try { await W.ready(); } catch {}
    renderWallet();
    renderSummary();
    renderSchedHopMap();
    await Promise.allSettled([
      fetchStreamSpec(),
      refreshSchedules(),
      refreshCrankable({ silent: true }),
      refreshAirdrops({ silent: true }),
    ]);
    if (activeAddress()) refreshMyStreams({ silent: true });
    renderSchedHopMap();
    setInterval(tickCountdowns, 1000);
    setInterval(pollSlot, 2000);
    setInterval(() => {
      if (document.hidden || state.busy || state.actionBusy || state.streamsBusy || state.crankBusy || state.airdropsBusy) return;
      if (state.activeTab === 'escrow') refreshSchedules({ silent: true });
      else if (state.activeTab === 'streams') refreshMyStreams({ silent: true });
      else if (state.activeTab === 'crank') refreshCrankable({ silent: true });
      else if (state.activeTab === 'airdrops') refreshAirdrops({ silent: true });
    }, 15000);
  })();
})();
