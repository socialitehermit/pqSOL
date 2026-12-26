/* PQNS (.pq Name Service): search, register, manage owned names, live burn counter + full PQ SNS marketplace, subdomains & SNS-IP-1 profile records. */
(() => {
  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const {
    apiGet, apiPost, fmt, escapeHtml, copyPill, txLink, addressLink,
    isValidAddress, parseAddressBytes, loadSolanaWeb3, toast, parseUnits,
    base58Encode, base64ToBytes, rpcCall,
  } = Edge;
  const $ = (id) => document.getElementById(id);

  const SYSTEM_PROGRAM = '11111111111111111111111111111111';
  const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  const TAG_REGISTER = 1;
  const TAG_UPDATE_TARGET = 2;
  const TAG_TRANSFER_NAME = 3;
  const TAG_SET_REVERSE = 4;
  const SUBDOMAIN_SIZE = 180;
  const SUBDOMAIN_DISC_STR = 'PQSUB001';
  const MARKETPLACE_FEE_BPS = 250;
  const LAMPORTS_PER_EDGE = 1e9;

  // Exact 12 SNS-IP-1 record types supported by backend/src/sns-pq.js (IDs 0..=11)
  const RECORD_DEFS = [
    { id: 8, key: 'Avatar', label: 'Avatar', placeholder: 'https://… or ipfs://…' },
    { id: 4, key: 'X', label: 'X / Twitter', placeholder: '@handle' },
    { id: 5, key: 'GitHub', label: 'GitHub', placeholder: 'username' },
    { id: 2, key: 'URL', label: 'Website URL', placeholder: 'https://example.com' },
    { id: 9, key: 'Bio', label: 'Bio', placeholder: 'Short profile bio (max 160 B)' },
    { id: 1, key: 'SOL', label: 'Solana (SOL)', placeholder: 'Mainnet Solana address' },
    { id: 0, key: 'PQSOL', label: 'PQSOL Address', placeholder: 'Off-curve ML-DSA-44 address' },
    { id: 6, key: 'Discord', label: 'Discord', placeholder: 'handle' },
    { id: 7, key: 'Telegram', label: 'Telegram', placeholder: '@handle' },
    { id: 10, key: 'Email', label: 'Email', placeholder: 'name@domain.com' },
    { id: 3, key: 'IPFS', label: 'IPFS', placeholder: 'ipfs://CID' },
    { id: 11, key: 'ContentHash', label: 'ContentHash', placeholder: 'ipns:// or ar://' },
  ];

  const state = {
    activeTab: 'overview',
    overview: null,
    snsSpec: null,
    loading: true,
    error: '',
    busy: false,
    search: { raw: '', result: null, loading: false, error: '' },
    selectedName: '',
    sdk: null,

    // Marketplace state
    listings: [],
    listingsSort: 'recent',
    listingsCategory: 'all',
    listingsLoaded: false,
    activeOffersDomain: '',
    activeOffersData: null,

    // Subdomains state
    subdomainsParent: '',
    subdomains: [],

    // Profile records state
    profileDomain: '',
    profileData: null,
  };
  let searchSeq = 0;

  function currentWallet() {
    try { return W.getActive?.() || null; } catch { return null; }
  }
  function walletAddress() { return currentWallet()?.address || ''; }

  function normalizeLocal(raw) {
    if (typeof raw !== 'string') return null;
    let name = raw.trim().toLowerCase();
    if (name.endsWith('.pq')) name = name.slice(0, -3);
    if (!NAME_PATTERN.test(name) || name.includes('--')) return null;
    return name;
  }

  function normalizeDomainInput(raw) {
    if (typeof raw !== 'string') return null;
    let text = raw.trim().toLowerCase();
    if (text.endsWith('.pq')) text = text.slice(0, -3);
    const parts = text.split('.');
    if (parts.length === 1 && NAME_PATTERN.test(parts[0]) && !parts[0].includes('--')) {
      return { kind: 'root', root: parts[0], sub: null, fqdn: `${parts[0]}.pq` };
    }
    if (parts.length === 2 && NAME_PATTERN.test(parts[0]) && !parts[0].includes('--') && NAME_PATTERN.test(parts[1]) && !parts[1].includes('--')) {
      return { kind: 'sub', sub: parts[0], root: parts[1], fqdn: `${parts[0]}.${parts[1]}.pq` };
    }
    return null;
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
    const bps = Number.isFinite(Number(overview?.burnShareBps)) ? Number(overview.burnShareBps) : 8000;
    const burnPct = bps / 100;
    const treasuryPct = 100 - burnPct;
    return {
      bps,
      burnPct,
      treasuryPct,
      label: `${fmt.num(burnPct)}% permanently burned / ${fmt.num(treasuryPct)}% treasury`,
    };
  }
  function feeBreakdown(priceLamportsStr) {
    const price = BigInt(String(priceLamportsStr || '0'));
    const feeBps = BigInt(state.snsSpec?.marketplaceFeeBps ?? MARKETPLACE_FEE_BPS);
    const burnShareBps = BigInt(state.overview?.burnShareBps ?? 8000);
    const totalFee = (price * feeBps) / 10000n;
    const burnFee = (totalFee * burnShareBps) / 10000n;
    const treasuryFee = totalFee - burnFee;
    const sellerProceeds = price - totalFee;
    return { totalFee, burnFee, treasuryFee, sellerProceeds };
  }
  function expiryDaysToUnix(daysStr) {
    const d = Number(daysStr);
    if (!Number.isFinite(d) || d <= 0) return 0;
    return Math.floor(Date.now() / 1000) + Math.floor(d * 86400);
  }
  function readU64LE(bytes, offset) {
    let v = 0n;
    for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(bytes[offset + i]);
    return v;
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
  async function sendSnsApiAction(url, body, payer) {
    const built = await apiPost(url, body);
    const tx = await Edge.buildTxFromApiInstructions(built, payer);
    return W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
  }

  /* ---------------- tab navigation ---------------- */

  function switchTab(tab) {
    const allowed = ['overview', 'marketplace', 'subdomains', 'records'];
    const key = allowed.includes(tab) ? tab : 'overview';
    state.activeTab = key;
    document.querySelectorAll('#pqnsTabs [data-tab]').forEach((btn) => {
      const act = btn.dataset.tab === key;
      btn.classList.toggle('is-active', act);
      btn.setAttribute('aria-selected', String(act));
    });
    document.querySelectorAll('[data-tab-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.tabPanel !== key;
    });
    if (history.replaceState && location.hash !== `#${key}`) {
      history.replaceState(null, '', `#${key}`);
    }
    if (key === 'marketplace' && !state.listingsLoaded) refreshListings();
    if (key === 'subdomains') renderQuickDomainChips();
    if (key === 'records') renderQuickDomainChips();
  }

  /* ---------------- rendering: core ---------------- */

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
    if (targetInput && targetInput.dataset.touched !== '1') targetInput.value = addr;
    const subOwner = $('subOwnerInput');
    if (subOwner && !subOwner.value.trim()) subOwner.value = addr;
  }

  function renderStats() {
    const o = state.overview;
    $('statTotal').textContent = o ? fmt.num(o.totalRegistered) : '—';
    $('statBurned').textContent = o ? edgeAmount(o.totalBurnedEdge, 6) : '—';
    $('statBaseFee').textContent = o?.online ? edgeAmount(o.baseFeeEdge, 9) : '—';
    $('statShortFee').textContent = o?.online ? edgeAmount(o.shortFeeEdge, 9) : '—';
    $('tabNamesCount').textContent = o ? String(Array.isArray(o.names) ? o.names.length : o.totalRegistered || 0) : '0';

    const split = burnSplit(o);
    $('sideTotalBurned').textContent = o ? edgeAmount(o.totalBurnedEdge, 6) : '—';
    $('burnSplitNote').textContent = split.label;
    $('sideTotalRegistered').textContent = o ? fmt.num(o.totalRegistered) : '—';
    $('sideBurnShare').textContent = o?.online ? `${fmt.num(split.burnPct)}% burned / ${fmt.num(split.treasuryPct)}% treasury` : '—';
    $('sideBaseFee').textContent = o?.online ? edgeAmount(o.baseFeeEdge, 9) : '—';
    $('sideShortFee').textContent = o?.online ? edgeAmount(o.shortFeeEdge, 9) : '—';
    const feePct = (state.snsSpec?.marketplaceFeeBps ?? MARKETPLACE_FEE_BPS) / 100;
    if ($('sideMarketFee')) $('sideMarketFee').textContent = `${feePct}% (${fmt.num(split.burnPct)}% burned)`;
    $('sideBurnSink').innerHTML = isValidAddress(o?.burnSinkPda) ? copyPill(o.burnSinkPda, { short: true, mono: true }) : '—';
    $('sideTreasury').innerHTML = isValidAddress(o?.treasuryPda) ? copyPill(o.treasuryPda, { short: true, mono: true }) : '—';
    $('sideConfigPda').innerHTML = isValidAddress(o?.configPda) ? copyPill(o.configPda, { short: true, mono: true }) : '—';
    $('sideProgram').innerHTML = isValidAddress(o?.programId) ? copyPill(o.programId, { short: true, mono: true }) : '—';

    const statusBadge = $('namesStatusBadge');
    if (statusBadge) {
      if (o?.paused) { statusBadge.className = 'badge badge-danger'; statusBadge.textContent = 'Paused'; }
      else if (o?.online) { statusBadge.className = 'badge badge-soft-mint'; statusBadge.textContent = 'On-chain'; }
      else { statusBadge.className = 'badge badge-neutral'; statusBadge.textContent = 'Unavailable'; }
    }
  }

  function nameCard(n) {
    const owner = n.owner || '';
    const target = n.target || '';
    const fqdn = n.fqdn || `${n.name}.pq`;
    const listing = state.listings.find((l) => l.name === n.name);
    return `<article class="pane span-6">
      <div class="stack">
        <div class="between">
          <div>
            <div class="label">Registered .pq name</div>
            <h3><a href="/names?q=${encodeURIComponent(n.name)}">${escapeHtml(fqdn)}</a></h3>
          </div>
          ${listing
            ? `<span class="badge badge-warn">Listed · ${escapeHtml(listing.pricePqsol)} PQSOL</span>`
            : '<span class="badge badge-soft-mint">On-chain</span>'}
        </div>
        <div class="facts">
          <div>Owner <b>${isValidAddress(owner) ? `<a class="mono" href="${addressLink(owner)}">${escapeHtml(fmt.shortAddr(owner, 6, 6))}</a>` : '—'}</b></div>
          <div>Target <b>${isValidAddress(target) ? `<a class="mono" href="${addressLink(target)}">${escapeHtml(fmt.shortAddr(target, 6, 6))}</a>` : '—'}</b></div>
          <div>Registered <b>${n.registeredAt ? fmt.time(n.registeredAt) : '—'}</b></div>
          <div>Record PDA <b>${n.recordPda ? copyPill(n.recordPda, { short: true, mono: true }) : '—'}</b></div>
        </div>
        <div class="actions tight">
          <button type="button" class="button btn-sm" data-open-records="${escapeHtml(fqdn)}">Profile</button>
          <button type="button" class="button btn-sm" data-open-offers="${escapeHtml(fqdn)}">Offers</button>
          <button type="button" class="button btn-sm" data-open-subs="${escapeHtml(n.name)}">Subdomains</button>
          <a class="button btn-sm" href="${addressLink(target)}">Explorer ↗</a>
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
    if (state.loading && !o) { host.innerHTML = '<div class="loading">Loading registered .pq names…</div>'; return; }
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

  function renderQuickDomainChips() {
    const owned = ownedNames();
    const makeChips = (attr) => owned.map((n) => `<button type="button" class="pqns-quick-chip" ${attr}="${escapeHtml(n.name)}">${escapeHtml(n.fqdn || `${n.name}.pq`)}</button>`).join('');
    if ($('offersQuickChips')) $('offersQuickChips').innerHTML = makeChips('data-chip-offer');
    if ($('subOwnedChips')) $('subOwnedChips').innerHTML = makeChips('data-chip-sub');
    if ($('recordsQuickChips')) $('recordsQuickChips').innerHTML = makeChips('data-chip-record');
  }

  function syncManageFields() {
    const owned = ownedNames();
    const selected = owned.find((n) => n.name === state.selectedName) || owned[0];
    if (!selected) return;
    $('manageCurrentTarget').innerHTML = isValidAddress(selected.target) ? copyPill(selected.target, { short: true, mono: true }) : '—';
    $('manageCurrentOwner').textContent = selected.owner || '—';
    const targetInput = $('manageTarget');
    if (targetInput && !targetInput.value.trim()) targetInput.value = selected.target || '';

    const listing = state.listings.find((l) => l.name === selected.name);
    const statusEl = $('manageListingStatus');
    const cancelBtn = $('cancelListingBtn');
    const listBtn = $('listNameBtn');
    if (listing) {
      statusEl.textContent = `Listed for ${listing.pricePqsol} $PQSOL`;
      cancelBtn.hidden = false;
      listBtn.textContent = 'Update listing price';
    } else {
      statusEl.textContent = 'Not listed';
      cancelBtn.hidden = true;
      listBtn.textContent = 'List for sale';
    }
  }

  function renderOwned() {
    const owned = ownedNames();
    $('ownedCount').textContent = String(owned.length);
    const body = $('manageBody');
    const empty = $('manageEmpty');
    const addr = walletAddress();
    renderQuickDomainChips();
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
      .map((n) => `<option value="${escapeHtml(n.name)}"${n.name === keep ? ' selected' : ''}>${escapeHtml(n.fqdn || `${n.name}.pq`)}</option>`)
      .join('');
    state.selectedName = keep;
    syncManageFields();
  }

  function renderSearch() {
    const { raw, result, loading, error } = state.search;
    setError('nameSearchError', loading ? '' : error);
    const panel = $('searchResultPanel');
    const body = $('searchResultBody');
    const registerForm = $('registerForm');

    if (loading) {
      panel.hidden = false;
      body.innerHTML = `<div class="loading">Checking ${escapeHtml(raw)}.pq on-chain…</div>`;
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
    if (result.kind === 'sub') {
      registerForm.hidden = true;
      if (result.found) {
        body.innerHTML = `<div class="between">
            <div><p class="label">Subdomain</p><h2 class="mono" style="margin:6px 0 0">${escapeHtml(fqdn)}</h2></div>
            <span class="badge badge-soft-mint">Registered</span>
          </div>
          <div class="facts mt">
            <div>Owner <b><a class="mono" href="${addressLink(result.owner)}">${escapeHtml(fmt.shortAddr(result.owner, 6, 6))}</a></b></div>
            <div>Target <b><a class="mono" href="${addressLink(result.target)}">${escapeHtml(fmt.shortAddr(result.target, 6, 6))}</a></b></div>
            <div>Parent <b>${escapeHtml(result.root)}.pq</b></div>
            <div>Records <b>${(result.recordEntries || []).length} set</b></div>
          </div>
          <div class="actions tight mt">
            <button type="button" class="button btn-sm" data-open-records="${escapeHtml(fqdn)}">Open profile records</button>
          </div>`;
      } else {
        body.innerHTML = `<div class="between">
            <div><p class="label">Subdomain</p><h2 class="mono" style="margin:6px 0 0">${escapeHtml(fqdn)}</h2></div>
            <span class="badge">Not created</span>
          </div>
          <p class="hint mt">The parent owner of <code>${escapeHtml(result.root)}.pq</code> can create this subdomain in the Subdomains tab.</p>`;
      }
      return;
    }
    if (result.available) {
      const split = burnSplit(state.overview);
      body.innerHTML = `<div class="between">
          <div><p class="label">Available</p><h2 class="mono" style="margin:8px 0 0">${escapeHtml(fqdn)}</h2></div>
          <span class="badge badge-soft-mint">Available</span>
        </div>
        <div class="facts">
          <div>Registration fee <b>${result.feeEdge != null ? edgeAmount(result.feeEdge, 9) : '—'}</b></div>
          <div>Fee split <b>${escapeHtml(split.label)}</b></div>
          <div>NameRecord PDA <b>${result.recordPda ? copyPill(result.recordPda, { short: true, mono: true }) : '—'}</b></div>
        </div>`;
      registerForm.hidden = false;
      $('registerNameLabel').textContent = fqdn;
      $('registerFeeBadge').textContent = result.feeEdge != null ? edgeAmount(result.feeEdge, 9) : 'Fee on-chain';
      $('regFee').textContent = result.feeEdge != null ? edgeAmount(result.feeEdge, 9) : '—';
      $('regSplit').textContent = split.label;
      $('regRecordPda').innerHTML = result.recordPda ? copyPill(result.recordPda, { short: true, mono: true }) : '—';
    } else {
      registerForm.hidden = true;
      const listing = state.listings.find((l) => l.name === result.name);
      body.innerHTML = `<div class="between">
          <div><p class="label">Registered</p><h2 class="mono" style="margin:8px 0 0">${escapeHtml(fqdn)}</h2></div>
          ${listing ? `<span class="badge badge-warn">For Sale · ${escapeHtml(listing.pricePqsol)} PQSOL</span>` : '<span class="badge badge-soft-mint">Registered on-chain</span>'}
        </div>
        <div class="facts">
          <div>Owner <b>${isValidAddress(result.owner) ? `<a class="mono" href="${addressLink(result.owner)}">${escapeHtml(fmt.shortAddr(result.owner, 8, 8))}</a>` : '—'}</b></div>
          <div>Target <b>${isValidAddress(result.target) ? `${copyPill(result.target, { short: true, mono: true })} <a class="tiny" href="${addressLink(result.target)}">Explorer ↗</a>` : '—'}</b></div>
          <div>Registered <b>${result.registeredAt ? fmt.time(result.registeredAt) : '—'}</b></div>
          <div>NameRecord PDA <b>${result.recordPda ? copyPill(result.recordPda, { short: true, mono: true }) : '—'}</b></div>
        </div>
        <div class="actions tight mt">
          <button type="button" class="button btn-sm" data-open-records="${escapeHtml(fqdn)}">Profile records</button>
          <button type="button" class="button btn-sm" data-open-offers="${escapeHtml(fqdn)}">Make / view offers</button>
          <button type="button" class="button btn-sm" data-open-subs="${escapeHtml(result.name)}">Subdomains</button>
        </div>`;
    }
  }

  /* ---------------- rendering: marketplace ---------------- */

  function categoryBadge(cat) {
    const c = String(cat || 'mixed').toLowerCase();
    const label = c === 'short' ? '1–4 Chars' : c === 'digits' ? 'Digits' : c === 'letters' ? 'Letters' : c;
    return `<span class="pqns-cat-pill">${escapeHtml(label)}</span>`;
  }

  function renderListings() {
    $('tabListingsCount').textContent = String(state.listings.length);
    const host = $('marketListingsGrid');
    if (!host) return;
    if (!state.listings.length) {
      host.innerHTML = '<div class="empty" style="grid-column:1/-1">No active .pq domain listings match this filter.</div>';
      return;
    }
    const me = walletAddress();
    const split = burnSplit(state.overview);
    host.innerHTML = state.listings.map((l) => {
      const fees = feeBreakdown(l.priceLamports);
      const isSeller = me && me === l.seller;
      const sellerLabel = l.sellerHandle ? `${escapeHtml(l.sellerHandle)} (${escapeHtml(fmt.shortAddr(l.seller, 4, 4))})` : escapeHtml(fmt.shortAddr(l.seller, 6, 4));
      return `<article class="pqns-listing-card">
        <div class="between">
          <div>
            <div class="row" style="gap:6px;align-items:center">
              <div class="label">${l.expired ? 'Expired listing' : 'Fixed-price listing'}</div>
              ${l.category ? categoryBadge(l.category) : ''}
            </div>
            <h3 class="mono" style="margin:4px 0 0">${escapeHtml(l.fqdn)}</h3>
          </div>
          <div class="pqns-price-tag">${escapeHtml(l.pricePqsol)} <small>$PQSOL</small></div>
        </div>
        <div class="facts">
          <div>Seller <b><a class="mono" href="${addressLink(l.seller)}">${sellerLabel}</a></b></div>
          <div>Expiry <b>${l.expiresAt > 0 ? escapeHtml(fmt.time(l.expiresAt)) : 'No expiry'}</b></div>
        </div>
        <div class="pqns-fee-note">
          2.5% fee: <b>${escapeHtml(fmt.units(fees.totalFee, 9, { maxFrac: 4 }))}</b> PQSOL
          (<b>${escapeHtml(fmt.units(fees.burnFee, 9, { maxFrac: 4 }))}</b> burned · ${fmt.num(split.burnPct)}%)
        </div>
        <div class="actions tight">
          ${isSeller
            ? `<button type="button" class="button btn-danger btn-sm" data-market-cancel="${escapeHtml(l.name)}">Cancel listing</button>`
            : `<button type="button" class="button button-primary btn-sm" data-market-buy="${escapeHtml(l.name)}">Buy Now</button>`}
          <button type="button" class="button btn-sm" data-market-offer="${escapeHtml(l.fqdn)}">Make offer</button>
          <button type="button" class="button btn-sm" data-market-view-offers="${escapeHtml(l.fqdn)}">Offers</button>
        </div>
      </article>`;
    }).join('');
  }

  async function refreshListings() {
    setError('marketError', '');
    try {
      const res = await apiGet(`/api/sns/marketplace/listings?sort=${encodeURIComponent(state.listingsSort)}&category=${encodeURIComponent(state.listingsCategory)}`);
      state.listings = Array.isArray(res?.listings) ? res.listings : [];
      state.listingsLoaded = true;
      renderListings();
      syncManageFields();
      if (state.overview) renderDirectory();
    } catch (err) {
      setError('marketError', err?.message || 'Could not load marketplace listings.');
      renderListings();
    }
  }

  async function loadOffersForDomain(domainRaw) {
    const parsed = normalizeDomainInput(domainRaw);
    if (!parsed || parsed.kind !== 'root') {
      setError('offersError', 'Enter a valid root .pq domain (e.g. alice.pq).');
      return;
    }
    setError('offersError', '');
    hideResult('offersResult');
    $('offersDomainInput').value = parsed.fqdn;
    $('offersListHost').innerHTML = '<div class="loading">Loading escrowed offers…</div>';
    try {
      const res = await apiGet(`/api/sns/marketplace/offers/${encodeURIComponent(parsed.root)}`);
      state.activeOffersDomain = parsed.root;
      state.activeOffersData = res;
      renderOffersList();
    } catch (err) {
      setError('offersError', err?.message || 'Could not load offers.');
      $('offersListHost').innerHTML = '<p class="hint">Unable to fetch offers.</p>';
    }
  }

  function renderOffersList() {
    const data = state.activeOffersData;
    const host = $('offersListHost');
    const offers = Array.isArray(data?.offers) ? data.offers : [];
    $('offersCountBadge').textContent = String(offers.length);
    if (!data) return;
    if (!offers.length) {
      host.innerHTML = `<p class="hint">No active escrowed offers on <code>${escapeHtml(data.fqdn)}</code> yet.</p>`;
      return;
    }
    const me = walletAddress();
    const isOwner = me && data.owner === me;
    host.innerHTML = `<div class="pqns-table-wrap"><table class="pqns-table">
      <thead><tr><th>Buyer</th><th>Offer ($PQSOL)</th><th>Escrow</th><th>Expiry</th><th>Action</th></tr></thead>
      <tbody>
        ${offers.map((o) => {
          const isBuyer = me && me === o.buyer;
          const buyerLabel = o.buyerHandle ? `${escapeHtml(o.buyerHandle)}` : escapeHtml(fmt.shortAddr(o.buyer, 5, 4));
          const btns = [];
          if (isOwner && o.funded) btns.push(`<button type="button" class="button button-primary btn-sm" data-accept-offer-buyer="${escapeHtml(o.buyer)}" data-accept-offer-price="${escapeHtml(o.priceLamports)}">Accept</button>`);
          if (isBuyer) btns.push(`<button type="button" class="button btn-danger btn-sm" data-cancel-offer-name="${escapeHtml(data.name)}">Cancel</button>`);
          return `<tr>
            <td class="mono"><a href="${addressLink(o.buyer)}">${buyerLabel}</a></td>
            <td class="mono"><b>${escapeHtml(o.pricePqsol)}</b></td>
            <td>${o.funded ? '<span class="badge badge-soft-mint">Funded</span>' : '<span class="badge badge-danger">Unfunded</span>'}</td>
            <td>${o.expiresAt > 0 ? escapeHtml(fmt.time(o.expiresAt)) : 'None'}</td>
            <td>${btns.length ? `<div class="actions tight">${btns.join('')}</div>` : '<span class="hint">—</span>'}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table></div>`;
  }

  /* ---------------- rendering: subdomains ---------------- */

  async function loadSubdomainsForParent(parentRaw) {
    const root = normalizeLocal(parentRaw);
    if (!root) {
      setError('subListError', 'Enter a valid root parent domain (e.g. alice).');
      return;
    }
    const programId = state.overview?.programId;
    if (!isValidAddress(programId)) {
      setError('subListError', 'Names program is not configured yet.');
      return;
    }
    setError('subListError', '');
    $('subLookupParent').value = `${root}.pq`;
    $('subParentInput').value = root;
    $('subdomainsListHost').innerHTML = '<div class="loading">Querying on-chain PQSUB001 records…</div>';
    try {
      const res = await apiGet(`/api/sns/subdomains/${encodeURIComponent(root)}`);
      state.subdomainsParent = root;
      state.subdomains = Array.isArray(res?.subdomains) ? res.subdomains : [];
      renderSubdomainsList();
    } catch (err) {
      setError('subListError', err?.message || 'Could not query subdomains on-chain.');
      $('subdomainsListHost').innerHTML = '<p class="hint">Subdomain query failed.</p>';
    }
  }

  function renderSubdomainsList() {
    const host = $('subdomainsListHost');
    $('subCountBadge').textContent = String(state.subdomains.length);
    if (!state.subdomains.length) {
      host.innerHTML = `<p class="hint">No subdomains found under <code>${escapeHtml(state.subdomainsParent || 'parent')}.pq</code> yet.</p>`;
      return;
    }
    const me = walletAddress();
    const parentRec = (state.overview?.names || []).find((n) => n.name === state.subdomainsParent);
    const isParentOwner = me && parentRec?.owner === me;
    host.innerHTML = state.subdomains.map((s) => {
      const canEdit = me && (me === s.owner || isParentOwner);
      return `<article class="pqns-record-card is-set">
        <div class="between">
          <b class="mono" style="font-size:15px">${escapeHtml(s.fqdn)}</b>
          <div class="actions tight">
            <button type="button" class="button btn-sm" data-open-records="${escapeHtml(s.fqdn)}">Records</button>
          </div>
        </div>
        <div class="facts">
          <div>Owner <b><a class="mono" href="${addressLink(s.owner)}">${escapeHtml(fmt.shortAddr(s.owner, 6, 4))}</a></b></div>
          <div>Target <b><a class="mono" href="${addressLink(s.target)}">${escapeHtml(fmt.shortAddr(s.target, 6, 4))}</a></b></div>
        </div>
        ${canEdit ? `<div class="pqns-inline-row mt">
          <input type="text" data-sub-target-edit="${escapeHtml(s.sub)}" placeholder="New target address (optional)" />
          <input type="text" data-sub-owner-edit="${escapeHtml(s.sub)}" placeholder="New owner address (optional)" />
          <button type="button" class="button button-primary btn-sm" data-sub-update="${escapeHtml(s.sub)}">Update</button>
          <button type="button" class="button btn-sm" data-sub-transfer="${escapeHtml(s.sub)}">Transfer</button>
          <button type="button" class="button btn-danger btn-sm" data-sub-delete="${escapeHtml(s.sub)}">Delete (reclaim rent)</button>
        </div>` : ''}
      </article>`;
    }).join('');
  }

  /* ---------------- rendering: profile records ---------------- */

  async function loadProfileForDomain(domainRaw) {
    const parsed = normalizeDomainInput(domainRaw);
    if (!parsed) {
      setError('recordsError', 'Enter a valid root (alice.pq) or subdomain (pay.alice.pq).');
      return;
    }
    setError('recordsError', '');
    hideResult('recordsResult');
    $('recordsDomainInput').value = parsed.fqdn;
    $('recordsGridHost').innerHTML = '<div class="loading">Hydrating profile records…</div>';
    $('profileHero').hidden = true;
    try {
      const profile = await apiGet(`/api/sns/profile/${encodeURIComponent(parsed.fqdn)}`);
      state.profileDomain = parsed.fqdn;
      state.profileData = profile;
      renderProfileRecords();
    } catch (err) {
      state.profileData = null;
      setError('recordsError', err?.message || 'Profile not found on-chain.');
      $('recordsGridHost').innerHTML = `<p class="hint">No on-chain record found for <code>${escapeHtml(parsed.fqdn)}</code>.</p>`;
    }
  }

  function renderProfileRecords() {
    const p = state.profileData;
    const hero = $('profileHero');
    const grid = $('recordsGridHost');
    if (!p) return;

    const me = walletAddress();
    const canEdit = me && (me === p.owner || (p.kind === 'sub' && me === p.parentOwner));
    const avatarUrl = p.records?.Avatar && /^https?:\/\//i.test(p.records.Avatar) ? p.records.Avatar : '';
    const initial = (p.sub || p.root || '?')[0].toUpperCase();
    hero.hidden = false;
    hero.innerHTML = `${avatarUrl
      ? `<img class="pqns-avatar" src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(p.fqdn)}" />`
      : `<div class="pqns-avatar">${escapeHtml(initial)}</div>`}
      <div style="flex:1;min-width:180px">
        <div class="row" style="gap:8px;align-items:center">
          <h3 class="mono" style="margin:0">${escapeHtml(p.fqdn)}</h3>
          <span class="badge">${p.kind === 'sub' ? 'Subdomain' : 'Root .pq'}</span>
          ${canEdit ? '<span class="badge badge-soft-mint">Editable by you</span>' : ''}
        </div>
        ${p.records?.Bio ? `<p class="hint" style="margin:4px 0 0">${escapeHtml(p.records.Bio)}</p>` : ''}
        <p class="mono tiny" style="margin:6px 0 0;color:#6b728e">Owner ${escapeHtml(fmt.shortAddr(p.owner, 6, 4))} · Target ${escapeHtml(fmt.shortAddr(p.target, 6, 4))}</p>
      </div>`;

    const entriesByType = new Map((p.recordEntries || []).map((e) => [e.type, e]));
    grid.innerHTML = RECORD_DEFS.map((def) => {
      const entry = entriesByType.get(def.id);
      const val = entry?.value || '';
      const isAddrRec = def.id === 0 || def.id === 1;
      const roaVerified = isAddrRec && Boolean(entry?.roaVerified);
      const canVerifyRoa = isAddrRec && Boolean(entry) && !roaVerified && me && me === val;
      return `<article class="pqns-record-card${entry ? ' is-set' : ''}">
        <div class="between">
          <b>${escapeHtml(def.label)}</b>
          <div class="row" style="gap:6px;align-items:center">
            ${roaVerified ? '<span class="badge badge-roa">RoA Verified ✓</span>' : ''}
            <span class="badge">${entry ? `Type #${def.id} · Set` : `Type #${def.id}`}</span>
          </div>
        </div>
        <div class="pqns-inline-row">
          <input type="text" data-rec-input="${def.id}" value="${escapeHtml(val)}" placeholder="${escapeHtml(def.placeholder)}" ${canEdit ? '' : 'disabled'} />
        </div>
        ${(canEdit || canVerifyRoa) ? `<div class="actions tight">
          ${canEdit ? `<button type="button" class="button button-primary btn-sm" data-rec-save="${def.id}">Save</button>` : ''}
          ${canVerifyRoa ? `<button type="button" class="button button-primary btn-sm" data-rec-verify="${def.id}">Verify RoA ✓</button>` : ''}
          ${(canEdit && entry) ? `<button type="button" class="button btn-danger btn-sm" data-rec-delete="${def.id}">Delete</button>` : ''}
        </div>` : ''}
      </article>`;
    }).join('');
  }

  function renderAll() {
    renderStats();
    renderDirectory();
    renderOwned();
    renderSearch();
    if (state.listingsLoaded) renderListings();
  }

  async function refreshOverview({ silent = false } = {}) {
    if (!silent) { state.loading = true; renderDirectory(); }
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

  async function fetchSnsSpec() {
    try {
      state.snsSpec = await apiGet('/api/sns/spec');
      renderStats();
    } catch {}
  }

  async function runSearch(rawValue) {
    const seq = ++searchSeq;
    const raw = String(rawValue ?? '').trim();
    const parsed = normalizeDomainInput(raw);
    hideResult('registerResult');
    if (!parsed) {
      state.search = {
        raw,
        result: null,
        loading: false,
        error: 'Enter a valid .pq name (e.g. alice or pay.alice): lowercase letters, digits, single hyphens.',
      };
      renderSearch();
      return;
    }
    state.search = { raw, result: null, loading: true, error: '' };
    renderSearch();
    try {
      if (parsed.kind === 'sub') {
        let profile;
        try {
          profile = await apiGet(`/api/sns/profile/${encodeURIComponent(parsed.fqdn)}`);
        } catch (e) {
          profile = { found: false, kind: 'sub', root: parsed.root, sub: parsed.sub, fqdn: parsed.fqdn };
        }
        if (seq !== searchSeq) return;
        state.search = { raw, result: profile, loading: false, error: '' };
        renderSearch();
        return;
      }
      const result = await apiGet(`/api/names/resolve/${encodeURIComponent(parsed.root)}`);
      if (seq !== searchSeq) return;
      state.search = { raw, result, loading: false, error: '' };
      renderSearch();
      if (result && result.available === false) refreshOverview({ silent: true });
    } catch (err) {
      if (seq !== searchSeq) return;
      state.search = { raw, result: null, loading: false, error: err?.message || 'Could not resolve .pq name.' };
      renderSearch();
    }
  }

  /* ---------------- core actions (register, update, transfer, clear reverse) ---------------- */

  function requireProgram() {
    if (!state.overview || !isValidAddress(state.overview.programId)) {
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
    if (!active?.address) { setError('registerError', 'Connect or create a wallet first (see Wallet page).'); return; }
    const target = $('registerTarget').value.trim();
    if (!isValidAddress(target)) { setError('registerError', 'Enter a valid base58 target address.'); return; }
    const programError = requireProgram();
    if (programError) { setError('registerError', programError); return; }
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
      const recordPda = derivePda(sdk, ['pq-name', new TextEncoder().encode(name)]).address;
      const accounts = [
        [payer, true, true],
        [configPda, false, true],
        [recordPda, false, true],
        [overview.burnSinkPda, false, true],
        [overview.treasuryPda, false, true],
        [SYSTEM_PROGRAM, false, false],
      ];
      if (target === payer) {
        const reversePda = derivePda(sdk, ['pq-reverse', parseAddressBytes(target)]).address;
        accounts.push([reversePda, false, true]);
      }
      const ix = makeIx(sdk, overview.programId, accounts, encodeNameInstruction(TAG_REGISTER, name, target));
      const tx = await buildTx(sdk, payer, [ix]);
      btn.textContent = 'Submitting to PQSOL RPC…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
      try { await apiPost('/api/names/index', { name }); } catch {}
      toast(`${fqdn} registered`, 'success');
      await refreshOverview({ silent: true });
      await runSearch(name);
      setResult('registerResult', `<b>${escapeHtml(fqdn)} registered</b><br>Owner ${copyPill(payer, { mono: true })}<br>Target ${copyPill(target, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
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
    if (!selected) { setError('manageError', 'Select an owned name first.'); return; }
    const active = currentWallet();
    if (!active?.address) { setError('manageError', 'Connect the owner wallet first.'); return; }
    if (active.address !== selected.owner) { setError('manageError', 'The active wallet is not the owner of this name.'); return; }
    const newTarget = $('manageTarget').value.trim();
    if (!isValidAddress(newTarget)) { setError('manageError', 'Enter a valid base58 target address.'); return; }
    if (newTarget === selected.target) { setError('manageError', 'The new target is already the current target.'); return; }
    const programError = requireProgram();
    if (programError) { setError('manageError', programError); return; }
    const overview = state.overview;
    const btn = $('updateTargetBtn');
    const label = btn.textContent;
    state.busy = true;
    btn.disabled = true;
    btn.textContent = 'Waiting for signature…';
    try {
      const sdk = await ensureSdk();
      const recordPda = derivePda(sdk, ['pq-name', new TextEncoder().encode(selected.name)]).address;
      const instructions = [
        makeIx(sdk, overview.programId, [[active.address, true, false], [recordPda, false, true]], encodeNameInstruction(TAG_UPDATE_TARGET, selected.name, newTarget)),
      ];
      if ($('manageReverse').checked && newTarget === active.address) {
        const reversePda = derivePda(sdk, ['pq-reverse', parseAddressBytes(newTarget)]).address;
        instructions.push(makeIx(sdk, overview.programId, [[newTarget, true, true], [recordPda, false, false], [reversePda, false, true], [SYSTEM_PROGRAM, false, false]], encodeNameInstruction(TAG_SET_REVERSE, selected.name)));
      }
      const tx = await buildTx(sdk, active.address, instructions);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
      toast(`${selected.fqdn || `${selected.name}.pq`} target updated`, 'success');
      $('manageTarget').value = '';
      await refreshOverview({ silent: true });
      if (state.search.raw) await runSearch(state.search.raw);
      setResult('manageResult', `<b>${escapeHtml(selected.fqdn || `${selected.name}.pq`)} updated</b><br>Target ${copyPill(newTarget, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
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
    if (!selected) { setError('manageError', 'Select an owned name first.'); return; }
    const active = currentWallet();
    if (!active?.address) { setError('manageError', 'Connect the owner wallet first.'); return; }
    if (active.address !== selected.owner) { setError('manageError', 'The active wallet is not the owner of this name.'); return; }
    const newOwner = $('manageOwner').value.trim();
    if (!isValidAddress(newOwner)) { setError('manageError', 'Enter a valid base58 new owner address.'); return; }
    if (newOwner === active.address) { setError('manageError', 'Choose a different address to transfer this name to.'); return; }
    const programError = requireProgram();
    if (programError) { setError('manageError', programError); return; }
    const btn = $('transferNameBtn');
    const label = btn.textContent;
    state.busy = true;
    btn.disabled = true;
    btn.textContent = 'Waiting for signature…';
    try {
      const sdk = await ensureSdk();
      const recordPda = derivePda(sdk, ['pq-name', new TextEncoder().encode(selected.name)]).address;
      const ix = makeIx(sdk, state.overview.programId, [[active.address, true, false], [recordPda, false, true]], encodeNameInstruction(TAG_TRANSFER_NAME, selected.name, newOwner));
      const tx = await buildTx(sdk, active.address, [ix]);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 45000 });
      toast(`${selected.fqdn || `${selected.name}.pq`} transferred`, 'success');
      $('manageOwner').value = '';
      $('manageTarget').value = '';
      await refreshOverview({ silent: true });
      if (state.search.raw) await runSearch(state.search.raw);
      setResult('manageResult', `<b>${escapeHtml(selected.fqdn || `${selected.name}.pq`)} transferred</b><br>New owner ${copyPill(newOwner, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
    } catch (err) {
      setError('manageError', err?.message || 'Transfer failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  /* ---------------- event wiring ---------------- */

  $('pqnsTabs').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-tab]');
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });

  // Cross-tab quick navigation buttons (delegated on main)
  document.querySelector('main.page').addEventListener('click', (event) => {
    const recBtn = event.target.closest('[data-open-records]');
    if (recBtn) { switchTab('records'); loadProfileForDomain(recBtn.dataset.openRecords); return; }
    const offerBtn = event.target.closest('[data-open-offers]');
    if (offerBtn) {
      switchTab('marketplace');
      $('offerDomainInput').value = offerBtn.dataset.openOffers;
      loadOffersForDomain(offerBtn.dataset.openOffers);
      return;
    }
    const subBtn = event.target.closest('[data-open-subs]');
    if (subBtn) { switchTab('subdomains'); loadSubdomainsForParent(subBtn.dataset.openSubs); return; }
    const chipOffer = event.target.closest('[data-chip-offer]');
    if (chipOffer) { loadOffersForDomain(chipOffer.dataset.chipOffer); return; }
    const chipSub = event.target.closest('[data-chip-sub]');
    if (chipSub) { loadSubdomainsForParent(chipSub.dataset.chipSub); return; }
    const chipRec = event.target.closest('[data-chip-record]');
    if (chipRec) { loadProfileForDomain(chipRec.dataset.chipRecord); }
  });

  $('nameSearchForm').addEventListener('submit', (event) => { event.preventDefault(); runSearch($('nameInput').value); });
  $('registerForm').addEventListener('submit', onRegister);
  $('updateTargetBtn').addEventListener('click', onUpdateTarget);
  $('transferNameBtn').addEventListener('click', onTransferName);
  $('manageOpenRecordsBtn').addEventListener('click', () => {
    const sel = selectedOwnedName();
    if (sel) { switchTab('records'); loadProfileForDomain(sel.fqdn || `${sel.name}.pq`); }
  });
  $('manageOpenSubsBtn').addEventListener('click', () => {
    const sel = selectedOwnedName();
    if (sel) { switchTab('subdomains'); loadSubdomainsForParent(sel.name); }
  });
  $('viewOwnedOffersBtn').addEventListener('click', () => {
    const sel = selectedOwnedName();
    if (sel) { switchTab('marketplace'); loadOffersForDomain(sel.fqdn || `${sel.name}.pq`); }
  });

  $('clearReverseBtn').addEventListener('click', async () => {
    if (state.busy) return;
    const addr = walletAddress();
    if (!addr) { setError('manageError', 'Connect a wallet first.'); return; }
    state.busy = true;
    setError('manageError', '');
    try {
      const sent = await sendSnsApiAction('/api/sns/build/clear-reverse', { owner: addr }, addr);
      setResult('manageResult', `<b>Reverse record cleared</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast('Reverse record cleared', 'success');
    } catch (err) {
      setError('manageError', err?.message || 'Could not clear reverse record.');
    } finally { state.busy = false; }
  });

  // List / Cancel Listing inside Manage card
  $('listNameBtn').addEventListener('click', async () => {
    if (state.busy) return;
    const sel = selectedOwnedName();
    const addr = walletAddress();
    if (!sel || !addr) { setError('manageError', 'Select an owned name and connect your wallet.'); return; }
    const priceLamports = parseUnits($('listPricePqsol').value.trim(), 9);
    if (!priceLamports || priceLamports < 1_000_000n) {
      setError('manageError', 'Enter a listing price of at least 0.001 $PQSOL.');
      return;
    }
    const expiresAt = expiryDaysToUnix($('listExpiryDays').value);
    state.busy = true;
    setError('manageError', '');
    try {
      const sent = await sendSnsApiAction('/api/sns/marketplace/build/list', {
        seller: addr,
        name: sel.name,
        priceLamports: priceLamports.toString(),
        expiresAt,
      }, addr);
      toast(`${sel.fqdn || `${sel.name}.pq`} listed for sale`, 'success');
      setResult('manageResult', `<b>Listed ${escapeHtml(sel.fqdn || `${sel.name}.pq`)} for ${escapeHtml(fmt.units(priceLamports, 9, { maxFrac: 4 }))} $PQSOL</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      await refreshListings();
    } catch (err) {
      setError('manageError', err?.message || 'Could not list domain.');
    } finally { state.busy = false; }
  });

  $('cancelListingBtn').addEventListener('click', async () => {
    if (state.busy) return;
    const sel = selectedOwnedName();
    const addr = walletAddress();
    if (!sel || !addr) return;
    state.busy = true;
    setError('manageError', '');
    try {
      const sent = await sendSnsApiAction('/api/sns/marketplace/build/cancel-listing', { signer: addr, name: sel.name }, addr);
      toast('Listing cancelled', 'success');
      setResult('manageResult', `<b>Listing cancelled</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      await refreshListings();
    } catch (err) {
      setError('manageError', err?.message || 'Could not cancel listing.');
    } finally { state.busy = false; }
  });

  // Burn domain (Tag 17)
  $('burnNameBtn').addEventListener('click', async () => {
    if (state.busy) return;
    const sel = selectedOwnedName();
    const addr = walletAddress();
    if (!sel || !addr) { setError('manageError', 'Select an owned name and connect your wallet.'); return; }
    const fqdn = sel.fqdn || `${sel.name}.pq`;
    if (!confirm(`Permanently burn ${fqdn} and reclaim its rent lamports? This cannot be undone.`)) return;
    state.busy = true;
    setError('manageError', '');
    try {
      const sent = await sendSnsApiAction('/api/sns/build/burn-name', { owner: addr, name: sel.name }, addr);
      toast(`${fqdn} burned — rent reclaimed`, 'success');
      setResult('manageResult', `<b>${escapeHtml(fqdn)} permanently burned</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      await Promise.allSettled([refreshOverview({ silent: true }), refreshListings()]);
      Edge.refreshHeaderBalance();
    } catch (err) {
      setError('manageError', err?.message || 'Could not burn domain.');
    } finally { state.busy = false; }
  });

  // Marketplace tab wiring
  $('marketCategoryBar').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-category]');
    if (!btn) return;
    state.listingsCategory = btn.dataset.category;
    document.querySelectorAll('#marketCategoryBar [data-category]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    refreshListings();
  });
  $('marketSortBar').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-sort]');
    if (!btn) return;
    state.listingsSort = btn.dataset.sort;
    document.querySelectorAll('#marketSortBar [data-sort]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    refreshListings();
  });
  $('refreshListingsBtn').addEventListener('click', () => refreshListings());

  $('marketListingsGrid').addEventListener('click', async (event) => {
    const buyBtn = event.target.closest('[data-market-buy]');
    if (buyBtn && !state.busy) {
      const name = buyBtn.dataset.marketBuy;
      const l = state.listings.find((x) => x.name === name);
      const addr = walletAddress();
      if (!l || !addr) { setError('marketError', 'Connect a wallet first to buy a domain.'); return; }
      state.busy = true;
      buyBtn.disabled = true;
      setError('marketError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/marketplace/build/buy', {
          buyer: addr,
          seller: l.seller,
          name: l.name,
          maxPriceLamports: l.priceLamports,
        }, addr);
        setResult('marketResult', `<b>Purchased ${escapeHtml(l.fqdn)} for ${escapeHtml(l.pricePqsol)} $PQSOL!</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast(`Purchased ${l.fqdn}`, 'success');
        await Promise.allSettled([refreshListings(), refreshOverview({ silent: true })]);
        Edge.refreshHeaderBalance();
      } catch (err) {
        setError('marketError', err?.message || 'Purchase failed.');
      } finally { state.busy = false; buyBtn.disabled = false; }
      return;
    }
    const cancelBtn = event.target.closest('[data-market-cancel]');
    if (cancelBtn && !state.busy) {
      const addr = walletAddress();
      if (!addr) return;
      state.busy = true;
      cancelBtn.disabled = true;
      setError('marketError', '');
      try {
        await sendSnsApiAction('/api/sns/marketplace/build/cancel-listing', { signer: addr, name: cancelBtn.dataset.marketCancel }, addr);
        toast('Listing cancelled', 'success');
        await refreshListings();
      } catch (err) { setError('marketError', err?.message || 'Could not cancel listing.'); }
      finally { state.busy = false; cancelBtn.disabled = false; }
      return;
    }
    const offerBtn = event.target.closest('[data-market-offer]');
    if (offerBtn) {
      $('offerDomainInput').value = offerBtn.dataset.marketOffer;
      $('offerPriceInput').focus();
      $('makeOfferForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const viewBtn = event.target.closest('[data-market-view-offers]');
    if (viewBtn) {
      loadOffersForDomain(viewBtn.dataset.marketViewOffers);
      $('offersViewerCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });

  $('makeOfferForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    setError('offerFormError', '');
    hideResult('offerFormResult');
    const addr = walletAddress();
    if (!addr) { setError('offerFormError', 'Connect a wallet first.'); return; }
    const parsed = normalizeDomainInput($('offerDomainInput').value);
    if (!parsed || parsed.kind !== 'root') { setError('offerFormError', 'Enter a valid root .pq domain.'); return; }
    const priceLamports = parseUnits($('offerPriceInput').value.trim(), 9);
    if (!priceLamports || priceLamports < 1_000_000n) { setError('offerFormError', 'Minimum offer is 0.001 $PQSOL.'); return; }
    const expiresAt = expiryDaysToUnix($('offerExpiryDays').value);
    state.busy = true;
    try {
      const sent = await sendSnsApiAction('/api/sns/marketplace/build/make-offer', {
        buyer: addr,
        name: parsed.root,
        priceLamports: priceLamports.toString(),
        expiresAt,
      }, addr);
      setResult('offerFormResult', `<b>Escrowed offer locked on ${escapeHtml(parsed.fqdn)}</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast(`Offer placed on ${parsed.fqdn}`, 'success');
      $('offerPriceInput').value = '';
      await loadOffersForDomain(parsed.fqdn);
      Edge.refreshHeaderBalance();
    } catch (err) {
      setError('offerFormError', err?.message || 'Could not place offer.');
    } finally { state.busy = false; }
  });

  $('loadOffersBtn').addEventListener('click', () => loadOffersForDomain($('offersDomainInput').value));
  $('offersListHost').addEventListener('click', async (event) => {
    const acceptBtn = event.target.closest('[data-accept-offer-buyer]');
    if (acceptBtn && !state.busy && state.activeOffersDomain) {
      const addr = walletAddress();
      if (!addr) return;
      state.busy = true;
      acceptBtn.disabled = true;
      setError('offersError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/marketplace/build/accept-offer', {
          seller: addr,
          buyer: acceptBtn.dataset.acceptOfferBuyer,
          name: state.activeOffersDomain,
          minPriceLamports: acceptBtn.dataset.acceptOfferPrice,
        }, addr);
        setResult('offersResult', `<b>Offer accepted! Domain transferred.</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast('Offer accepted', 'success');
        await Promise.allSettled([loadOffersForDomain(state.activeOffersDomain), refreshListings(), refreshOverview({ silent: true })]);
        Edge.refreshHeaderBalance();
      } catch (err) { setError('offersError', err?.message || 'Could not accept offer.'); }
      finally { state.busy = false; acceptBtn.disabled = false; }
      return;
    }
    const cancelBtn = event.target.closest('[data-cancel-offer-name]');
    if (cancelBtn && !state.busy) {
      const addr = walletAddress();
      if (!addr) return;
      state.busy = true;
      cancelBtn.disabled = true;
      setError('offersError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/marketplace/build/cancel-offer', {
          buyer: addr,
          name: cancelBtn.dataset.cancelOfferName,
        }, addr);
        setResult('offersResult', `<b>Offer cancelled &amp; escrow refunded</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast('Offer cancelled', 'success');
        await loadOffersForDomain(cancelBtn.dataset.cancelOfferName);
        Edge.refreshHeaderBalance();
      } catch (err) { setError('offersError', err?.message || 'Could not cancel offer.'); }
      finally { state.busy = false; cancelBtn.disabled = false; }
    }
  });

  // Subdomains tab wiring
  $('loadSubdomainsBtn').addEventListener('click', () => loadSubdomainsForParent($('subLookupParent').value));
  $('subdomainCreateForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    setError('subCreateError', '');
    hideResult('subCreateResult');
    const addr = walletAddress();
    if (!addr) { setError('subCreateError', 'Connect the parent owner wallet first.'); return; }
    const sub = normalizeLocal($('subLabelInput').value);
    const parent = normalizeLocal($('subParentInput').value);
    if (!sub || !parent) { setError('subCreateError', 'Enter valid subdomain and parent domain labels.'); return; }
    const owner = ($('subOwnerInput').value.trim() || addr);
    const target = ($('subTargetInput').value.trim() || owner);
    if (!isValidAddress(owner) || !isValidAddress(target)) { setError('subCreateError', 'Owner and target must be valid base58 addresses.'); return; }
    state.busy = true;
    try {
      const sent = await sendSnsApiAction('/api/sns/build/create-subdomain', {
        parentOwner: addr,
        parent,
        sub,
        owner,
        target,
      }, addr);
      setResult('subCreateResult', `<b>Created ${escapeHtml(sub)}.${escapeHtml(parent)}.pq</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast(`Created ${sub}.${parent}.pq`, 'success');
      $('subLabelInput').value = '';
      await loadSubdomainsForParent(parent);
    } catch (err) {
      setError('subCreateError', err?.message || 'Could not create subdomain.');
    } finally { state.busy = false; }
  });

  $('subdomainsListHost').addEventListener('click', async (event) => {
    const transferBtn = event.target.closest('[data-sub-transfer]');
    if (transferBtn && !state.busy) {
      const sub = transferBtn.dataset.subTransfer;
      const addr = walletAddress();
      if (!addr || !state.subdomainsParent) return;
      const newOwner = (document.querySelector(`[data-sub-owner-edit="${sub}"]`)?.value || '').trim();
      if (!isValidAddress(newOwner)) { setError('subListError', 'Enter a valid base58 new owner address to transfer.'); return; }
      state.busy = true;
      transferBtn.disabled = true;
      setError('subListError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/build/transfer-subdomain', {
          signer: addr,
          parent: state.subdomainsParent,
          sub,
          newOwner,
        }, addr);
        setResult('subUpdateResult', `<b>Transferred ${escapeHtml(sub)}.${escapeHtml(state.subdomainsParent)}.pq</b><br>New owner ${copyPill(newOwner, { mono: true })}<br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast('Subdomain transferred', 'success');
        await loadSubdomainsForParent(state.subdomainsParent);
      } catch (err) {
        setError('subListError', err?.message || 'Could not transfer subdomain.');
      } finally { state.busy = false; transferBtn.disabled = false; }
      return;
    }
    const delBtn = event.target.closest('[data-sub-delete]');
    if (delBtn && !state.busy) {
      const sub = delBtn.dataset.subDelete;
      const addr = walletAddress();
      if (!addr || !state.subdomainsParent) return;
      const fqdn = `${sub}.${state.subdomainsParent}.pq`;
      if (!confirm(`Delete subdomain ${fqdn} and reclaim its rent lamports?`)) return;
      state.busy = true;
      delBtn.disabled = true;
      setError('subListError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/build/delete-subdomain', {
          signer: addr,
          parent: state.subdomainsParent,
          sub,
        }, addr);
        setResult('subUpdateResult', `<b>Deleted ${escapeHtml(fqdn)} — rent reclaimed</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast(`Deleted ${fqdn}`, 'success');
        await loadSubdomainsForParent(state.subdomainsParent);
        Edge.refreshHeaderBalance();
      } catch (err) {
        setError('subListError', err?.message || 'Could not delete subdomain.');
      } finally { state.busy = false; delBtn.disabled = false; }
      return;
    }
    const btn = event.target.closest('[data-sub-update]');
    if (!btn || state.busy) return;
    const sub = btn.dataset.subUpdate;
    const addr = walletAddress();
    if (!addr || !state.subdomainsParent) return;
    const newTarget = (document.querySelector(`[data-sub-target-edit="${sub}"]`)?.value || '').trim();
    const newOwner = (document.querySelector(`[data-sub-owner-edit="${sub}"]`)?.value || '').trim();
    if (!newTarget && !newOwner) { setError('subListError', 'Enter a new target or new owner address.'); return; }
    if ((newTarget && !isValidAddress(newTarget)) || (newOwner && !isValidAddress(newOwner))) {
      setError('subListError', 'Invalid base58 address.');
      return;
    }
    state.busy = true;
    btn.disabled = true;
    setError('subListError', '');
    try {
      const sent = await sendSnsApiAction('/api/sns/build/update-subdomain', {
        signer: addr,
        parent: state.subdomainsParent,
        sub,
        newOwner: newOwner || undefined,
        newTarget: newTarget || undefined,
      }, addr);
      setResult('subUpdateResult', `<b>Updated ${escapeHtml(sub)}.${escapeHtml(state.subdomainsParent)}.pq</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
      toast('Subdomain updated', 'success');
      await loadSubdomainsForParent(state.subdomainsParent);
    } catch (err) {
      setError('subListError', err?.message || 'Could not update subdomain.');
    } finally { state.busy = false; btn.disabled = false; }
  });

  // Profile records tab wiring
  $('loadProfileBtn').addEventListener('click', () => loadProfileForDomain($('recordsDomainInput').value));
  $('recordsGridHost').addEventListener('click', async (event) => {
    const verifyBtn = event.target.closest('[data-rec-verify]');
    if (verifyBtn && !state.busy && state.profileDomain) {
      const rt = Number(verifyBtn.dataset.recVerify);
      const addr = walletAddress();
      if (!addr) { setError('recordsError', 'Connect the target wallet first.'); return; }
      state.busy = true;
      verifyBtn.disabled = true;
      setError('recordsError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/build/verify-record-roa', {
          targetSigner: addr,
          domain: state.profileDomain,
          recordType: rt,
        }, addr);
        setResult('recordsResult', `<b>RoA Verified ✓ for Record #${rt} on ${escapeHtml(state.profileDomain)}</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast('RoA verified!', 'success');
        await loadProfileForDomain(state.profileDomain);
      } catch (err) {
        setError('recordsError', err?.message || 'Could not verify RoA.');
      } finally { state.busy = false; verifyBtn.disabled = false; }
      return;
    }
    const saveBtn = event.target.closest('[data-rec-save]');
    if (saveBtn && !state.busy && state.profileDomain) {
      const rt = Number(saveBtn.dataset.recSave);
      const addr = walletAddress();
      if (!addr) { setError('recordsError', 'Connect the owner wallet first.'); return; }
      const input = document.querySelector(`[data-rec-input="${rt}"]`);
      const value = (input?.value || '').trim();
      if (!value) { setError('recordsError', 'Enter a non-empty record value (or use Delete).'); return; }
      if (new TextEncoder().encode(value).length > 160) { setError('recordsError', 'Record value must be at most 160 UTF-8 bytes.'); return; }
      state.busy = true;
      saveBtn.disabled = true;
      setError('recordsError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/build/set-record', {
          owner: addr,
          domain: state.profileDomain,
          recordType: rt,
          value,
        }, addr);
        setResult('recordsResult', `<b>Record #${rt} saved on ${escapeHtml(state.profileDomain)}</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast('Profile record saved', 'success');
        await loadProfileForDomain(state.profileDomain);
      } catch (err) {
        setError('recordsError', err?.message || 'Could not save record.');
      } finally { state.busy = false; saveBtn.disabled = false; }
      return;
    }
    const delBtn = event.target.closest('[data-rec-delete]');
    if (delBtn && !state.busy && state.profileDomain) {
      const rt = Number(delBtn.dataset.recDelete);
      const addr = walletAddress();
      if (!addr) return;
      state.busy = true;
      delBtn.disabled = true;
      setError('recordsError', '');
      try {
        const sent = await sendSnsApiAction('/api/sns/build/delete-record', {
          owner: addr,
          domain: state.profileDomain,
          recordType: rt,
        }, addr);
        setResult('recordsResult', `<b>Record #${rt} deleted from ${escapeHtml(state.profileDomain)}</b><br>Tx ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Explorer ↗</a>`);
        toast('Profile record deleted', 'success');
        await loadProfileForDomain(state.profileDomain);
      } catch (err) {
        setError('recordsError', err?.message || 'Could not delete record.');
      } finally { state.busy = false; delBtn.disabled = false; }
    }
  });

  $('manageName').addEventListener('change', () => {
    state.selectedName = $('manageName').value;
    $('manageTarget').value = '';
    setError('manageError', '');
    hideResult('manageResult');
    syncManageFields();
  });
  $('registerTarget').addEventListener('input', () => { $('registerTarget').dataset.touched = '1'; });
  $('refreshNames').addEventListener('click', () => refreshOverview());
  $('refreshDirectory').addEventListener('click', () => refreshOverview());
  window.addEventListener('edgewallet:change', () => {
    renderWalletState();
    renderOwned();
    if (state.listingsLoaded) renderListings();
    if (state.activeOffersData) renderOffersList();
    if (state.subdomainsParent) renderSubdomainsList();
    if (state.profileData) renderProfileRecords();
  });

  /* ---------------- boot ---------------- */

  (async () => {
    try { await W.ready?.(); } catch {}
    renderWalletState();
    await Promise.allSettled([fetchSnsSpec(), refreshOverview(), refreshListings()]);
    const hashTab = (location.hash || '').replace(/^#/, '').toLowerCase();
    if (['overview', 'marketplace', 'subdomains', 'records'].includes(hashTab)) switchTab(hashTab);
    const q = new URLSearchParams(location.search).get('q');
    if (q) {
      $('nameInput').value = q;
      await runSearch(q);
    }
  })();
})();
