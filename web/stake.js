/* StakePQ — stPQSOL liquid staking + native 70% fee loop validator delegation. */
(() => {
  'use strict';

  const Edge = window.Edge;
  const W = window.EdgeWallet;
  const $ = (id) => document.getElementById(id);
  const { fmt, escapeHtml, copyPill, parseUnits, isValidAddress, apiGet, apiPost, addressLink, txLink } = Edge;

  const STAKE_MIN_LAMPORTS = 1_000_000_000n;
  const STAKE_RENT_FALLBACK = 2_282_880n;
  const FEE_PER_SIG_LAMPORTS = 100_000_000n; // 0.1 PQSOL flat per signature
  const WALLET_RENT_FLOOR_LAMPORTS = 890_880n;
  const ATA_RENT_LAMPORTS = 2_039_280n;
  const LIQ_STAKE_RESERVE_LAMPORTS = FEE_PER_SIG_LAMPORTS + WALLET_RENT_FLOOR_LAMPORTS + ATA_RENT_LAMPORTS;
  const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
  const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';

  const state = {
    address: '',
    balanceLamports: null,
    stPqsolLamports: null,
    data: null,
    accounts: [],
    loaded: false,
    busy: false,
    // stPQSOL liquid staking state
    activeTab: 'liquid',
    liqAction: 'stake',
    unstakeMode: 'instant',
    poolSpec: null,
    poolReserveLamports: null,
    poolValidators: null,
    tickets: [],
    ticketsEpoch: null,
    ticketsLoaded: false,
    depositQuote: null,
    withdrawQuote: null,
    quoteSeq: 0,
  };

  let quoteTimer = null;

  function showError(id, message) {
    const el = $(id);
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
  }

  function showResult(id, html, kind = 'success') {
    const box = $(id);
    if (!box) return;
    box.hidden = false;
    box.className = `result-box ${kind}`;
    box.innerHTML = html;
  }

  function stakeRentLamports() {
    const fromApi = Edge.toBigIntInteger(state.data?.stakeRentLamports);
    return fromApi !== null && fromApi > 0n ? fromApi : STAKE_RENT_FALLBACK;
  }

  function stakeStatusKind(raw) {
    const value = String(raw ?? '').toLowerCase();
    if (value.includes('deactiv')) return { label: 'Deactivating', cls: 'badge-warn', kind: 'deactivating' };
    if (value.includes('activat')) return { label: 'Activating', cls: 'badge-neutral', kind: 'activating' };
    if (value.includes('active')) return { label: 'Active', cls: 'badge-soft-mint', kind: 'active' };
    return { label: raw ? String(raw) : 'Inactive', cls: 'badge-neutral', kind: 'inactive' };
  }

  function poolDepositFeeBps() {
    return Number(state.poolSpec?.state?.depositFeeBps ?? state.poolSpec?.defaultDepositFeeBps ?? 0);
  }

  function poolWithdrawFeeBps() {
    return Number(state.poolSpec?.state?.withdrawalFeeBps ?? state.poolSpec?.defaultWithdrawalFeeBps ?? 10);
  }

  function formatBps(bps) {
    const n = Number(bps ?? 0);
    return `${n} bps (${(n / 100).toFixed(2).replace(/\.?0+$/, '')}%)`;
  }

  /* ---------- Mode & sub-tab switching ---------- */
  function setActiveTab(tab) {
    state.activeTab = tab === 'native' ? 'native' : 'liquid';
    const isLiquid = state.activeTab === 'liquid';
    $('tabLiquid')?.classList.toggle('is-active', isLiquid);
    $('tabLiquid')?.setAttribute('aria-selected', isLiquid ? 'true' : 'false');
    $('tabNative')?.classList.toggle('is-active', !isLiquid);
    $('tabNative')?.setAttribute('aria-selected', !isLiquid ? 'true' : 'false');
    if ($('panelLiquid')) $('panelLiquid').hidden = !isLiquid;
    if ($('panelNative')) $('panelNative').hidden = isLiquid;
  }

  function setLiqAction(action) {
    state.liqAction = action === 'unstake' ? 'unstake' : action === 'deposit-stake' ? 'deposit-stake' : 'stake';
    const isStake = state.liqAction === 'stake';
    const isUnstake = state.liqAction === 'unstake';
    const isDepositStake = state.liqAction === 'deposit-stake';
    $('liqSubStake')?.classList.toggle('is-active', isStake);
    $('liqSubStake')?.setAttribute('aria-selected', isStake ? 'true' : 'false');
    $('liqSubUnstake')?.classList.toggle('is-active', isUnstake);
    $('liqSubUnstake')?.setAttribute('aria-selected', isUnstake ? 'true' : 'false');
    $('liqSubDepositStake')?.classList.toggle('is-active', isDepositStake);
    $('liqSubDepositStake')?.setAttribute('aria-selected', isDepositStake ? 'true' : 'false');
    if ($('liquidStakeForm')) $('liquidStakeForm').hidden = !isStake;
    if ($('liquidUnstakeForm')) $('liquidUnstakeForm').hidden = !isUnstake;
    if ($('liqDepositStakeForm')) $('liqDepositStakeForm').hidden = !isDepositStake;
    showError('liqError', '');
    if ($('liqResult')) $('liqResult').hidden = true;
    if (isDepositStake) renderDepositStakeOptions();
    else scheduleQuote();
  }

  function setUnstakeMode(mode) {
    state.unstakeMode = mode === 'delayed' ? 'delayed' : mode === 'native-stake' ? 'native-stake' : 'instant';
    const isInstant = state.unstakeMode === 'instant';
    const isDelayed = state.unstakeMode === 'delayed';
    const isNativeStake = state.unstakeMode === 'native-stake';
    $('liqModeInstant')?.classList.toggle('is-active', isInstant);
    $('liqModeInstant')?.setAttribute('aria-pressed', isInstant ? 'true' : 'false');
    $('liqModeDelayed')?.classList.toggle('is-active', isDelayed);
    $('liqModeDelayed')?.setAttribute('aria-pressed', isDelayed ? 'true' : 'false');
    $('liqModeStake')?.classList.toggle('is-active', isNativeStake);
    $('liqModeStake')?.setAttribute('aria-pressed', isNativeStake ? 'true' : 'false');
    if ($('liqWithdrawStakeFields')) $('liqWithdrawStakeFields').hidden = !isNativeStake;
    if ($('liqUnstakeCooldown')) {
      const epochs = state.poolSpec?.cooldownEpochs ?? '1';
      $('liqUnstakeCooldown').textContent = isInstant ? 'Instant' : isNativeStake ? '0 epochs (native stake PDA)' : `${epochs} epoch (~27 min)`;
    }
    if (isNativeStake) renderWithdrawVoteOptions();
    updateLiquidFacts();
    scheduleQuote();
  }

  function isPoolManager() {
    const mgr = state.poolSpec?.state?.manager || '';
    return Boolean(state.address && mgr && state.address === mgr);
  }

  function renderDepositStakeOptions() {
    const select = $('liqDepositStakeSelect');
    if (!select) return;
    if (!state.address) {
      select.innerHTML = '<option value="">Connect wallet to load active stake accounts…</option>';
      updateDepositStakePreview();
      return;
    }
    const eligible = state.accounts.filter((a) => {
      const kind = stakeStatusKind(a.state).kind;
      return kind === 'active' && Boolean(a.voter);
    });
    if (!eligible.length) {
      select.innerHTML = '<option value="">No active native stake accounts found</option>';
      updateDepositStakePreview();
      return;
    }
    const prev = select.value;
    select.innerHTML = eligible
      .map((a) => {
        const delegated = Edge.toBigIntInteger(a.delegatedLamports) ?? Edge.toBigIntInteger(a.lamports) ?? 0n;
        return `<option value="${escapeHtml(a.stakeAccount)}" data-voter="${escapeHtml(a.voter || '')}" data-lamports="${escapeHtml(delegated.toString())}">${escapeHtml(Edge.shortAddr(a.stakeAccount, 6, 6))} · ${escapeHtml(fmt.units(delegated, 9, { maxFrac: 4 }))} PQSOL → ${escapeHtml(Edge.shortAddr(a.voter, 4, 4))}</option>`;
      })
      .join('');
    if (prev && eligible.some((a) => a.stakeAccount === prev)) select.value = prev;
    updateDepositStakePreview();
  }

  function updateDepositStakePreview() {
    const select = $('liqDepositStakeSelect');
    const opt = select?.selectedOptions?.[0];
    const voter = opt?.dataset?.voter || '';
    const lamports = Edge.toBigIntInteger(opt?.dataset?.lamports) ?? 0n;
    if ($('liqDepositStakeVote')) {
      $('liqDepositStakeVote').textContent = voter ? Edge.shortAddr(voter, 6, 6) : '—';
    }
    if ($('liqDepositStakeAmount')) {
      $('liqDepositStakeAmount').textContent = lamports > 0n ? `${fmt.units(lamports, 9, { maxFrac: 6 })} PQSOL` : '—';
    }
    const outEl = $('liqDepositStakeOut');
    if (outEl) {
      if (lamports <= 0n) {
        outEl.textContent = '—';
      } else {
        const rateE9 = Edge.toBigIntInteger(state.poolSpec?.exchangeRateE9) ?? 1_000_000_000n;
        const est = rateE9 > 0n ? (lamports * 1_000_000_000n) / rateE9 : lamports;
        outEl.textContent = `~${fmt.units(est, 9, { maxFrac: 6 })} stPQSOL`;
      }
    }
    const btn = $('liqDepositStakeSubmit');
    if (btn && !state.busy) {
      const ready = Boolean(state.poolSpec?.initialized && !state.poolSpec?.state?.paused);
      btn.disabled = Boolean(state.address && (!ready || !voter));
      btn.textContent = !state.address ? 'Connect Wallet to Convert' : 'Convert Native Stake → stPQSOL';
    }
  }

  function renderWithdrawVoteOptions() {
    const select = $('liqWithdrawVoteSelect');
    if (!select) return;
    const poolRows = Array.isArray(state.poolValidators?.validators) ? state.poolValidators.validators : [];
    const fallbackRows = Array.isArray(state.data?.validators) ? state.data.validators : [];
    const options = poolRows.length
      ? poolRows.map((v) => ({ vote: v.voteAccount, stake: `${v.activeStakePqsol ?? '0'} PQSOL` }))
      : fallbackRows.map((v) => ({ vote: v.votePubkey, stake: `${fmt.edge(v.activatedStakeEdge ?? 0)} PQSOL` }));
    if (!options.length) {
      select.innerHTML = '<option value="">No pool validators available</option>';
      return;
    }
    const prev = select.value;
    select.innerHTML = options
      .filter((o) => o.vote)
      .map((o) => `<option value="${escapeHtml(o.vote)}">${escapeHtml(Edge.shortAddr(o.vote, 6, 6))} · ${escapeHtml(o.stake)}</option>`)
      .join('');
    if (prev && options.some((o) => o.vote === prev)) select.value = prev;
  }

  /* ---------- Pool Overview & Validators Rendering ---------- */
  function renderPoolStrip() {
    const spec = state.poolSpec;
    const badge = $('poolStatusBadge');
    const banner = $('liqInitBanner');

    if (!spec) {
      if (badge) {
        badge.className = 'stake-pill liq-pill-warn';
        badge.textContent = 'Unavailable';
      }
      if (banner) {
        banner.hidden = false;
        banner.textContent = 'Could not load /api/stake-pool/spec. Liquid staking is temporarily unavailable.';
      }
      return;
    }

    const paused = Boolean(spec.state?.paused);
    const initialized = Boolean(spec.initialized);
    if (badge) {
      if (!initialized) {
        badge.className = 'stake-pill liq-pill-warn';
        badge.textContent = 'Not initialized';
      } else if (paused) {
        badge.className = 'stake-pill liq-pill-warn';
        badge.textContent = 'Paused';
      } else {
        badge.className = 'stake-pill liq-pill-ok';
        badge.textContent = 'Live · SBPFv3';
      }
    }

    if (banner) {
      if (!initialized) {
        banner.hidden = false;
        banner.textContent = 'The stPQSOL StakePoolConfig PDA is deployed but not initialized on-chain yet. Live PDAs and quotes are previewable below.';
      } else if (paused) {
        banner.hidden = false;
        banner.textContent = 'The stPQSOL pool is currently paused by the pool manager. New deposits and withdrawals are disabled.';
      } else {
        banner.hidden = true;
      }
    }

    if ($('poolTvl')) {
      $('poolTvl').textContent = spec.tvlPqsol !== undefined ? `${spec.tvlPqsol} PQSOL` : '—';
    }
    if ($('poolRate')) {
      $('poolRate').textContent = spec.exchangeRateDisplay || '1 stPQSOL = 1 PQSOL';
    }
    if ($('poolReserve')) {
      $('poolReserve').textContent = state.poolReserveLamports === null
        ? '—'
        : `${fmt.units(state.poolReserveLamports, 9, { maxFrac: 4 })} PQSOL`;
    }
    if ($('poolFees')) {
      $('poolFees').textContent = `${poolDepositFeeBps()} / ${poolWithdrawFeeBps()} bps`;
    }
    const mintPda = spec.pdas?.poolMint || '';
    if ($('poolMintPda')) {
      $('poolMintPda').innerHTML = mintPda
        ? `${copyPill(mintPda, { short: true, mono: true, title: 'Copy stPQSOL mint PDA' })} <a class="tiny" href="${addressLink(mintPda)}">↗</a>`
        : '—';
    }
    if ($('liqModeInstant')) {
      const sm = $('liqModeInstant').querySelector('small');
      if (sm) sm.textContent = `${(poolWithdrawFeeBps() / 100).toFixed(2).replace(/\.?0+$/, '')}% fee · Immediate $PQSOL`;
    }
  }

  function renderPoolValidators() {
    const data = state.poolValidators;
    const body = $('poolValidatorsBody');
    if (!body) return;
    if (!data) {
      if ($('poolValListPda')) $('poolValListPda').textContent = '—';
      if ($('poolValBadge')) $('poolValBadge').textContent = 'Unavailable';
      if ($('poolValCapacity')) $('poolValCapacity').textContent = '—';
      if ($('poolValTotalStake')) $('poolValTotalStake').textContent = '—';
      if ($('poolManagerBox')) $('poolManagerBox').hidden = true;
      body.innerHTML = '<tr><td colspan="7" class="liq-muted">ValidatorList PDA unavailable.</td></tr>';
      return;
    }

    if ($('poolManagerBox')) $('poolManagerBox').hidden = !isPoolManager();

    if ($('poolValListPda')) {
      $('poolValListPda').innerHTML = data.validatorListPda
        ? `${copyPill(data.validatorListPda, { short: true, mono: true, title: 'Copy ValidatorList PDA' })} <a class="tiny" href="${addressLink(data.validatorListPda)}">↗</a>`
        : '—';
    }
    if ($('poolValBadge')) {
      $('poolValBadge').textContent = data.initialized ? 'Initialized' : 'Not initialized';
    }
    if ($('poolValCapacity')) {
      $('poolValCapacity').textContent = `${Number(data.count ?? 0)} / ${Number(data.maxValidators ?? 32)} validators`;
    }
    if ($('poolValTotalStake')) {
      $('poolValTotalStake').textContent = `${data.totalActiveStakePqsol ?? '0'} PQSOL`;
    }

    const rows = Array.isArray(data.validators) ? data.validators : [];
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="7" class="liq-muted">${data.initialized ? 'No validators added to the pool list yet.' : 'ValidatorList PDA is not initialized on-chain yet.'}</td></tr>`;
      return;
    }

    const canManage = isPoolManager();
    body.innerHTML = rows
      .map((v) => {
        const label = String(v.statusLabel || 'unknown');
        const cls = label === 'active' ? 'badge-soft-mint' : label === 'deactivating' ? 'badge-warn' : 'badge-neutral';
        const transientLamports = Edge.toBigIntInteger(v.transientStakeLamports) ?? 0n;
        const btns = [];
        if (transientLamports > 0n) {
          btns.push(`<button type="button" class="button btn-sm" data-sync-validator="${escapeHtml(v.voteAccount)}" data-transient-seed="0">Sync / Merge</button>`);
        }
        if (canManage) {
          btns.push(`<button type="button" class="button btn-sm" data-remove-validator="${escapeHtml(v.voteAccount)}">Remove</button>`);
        }
        return `<tr>
          <td>${copyPill(v.voteAccount, { short: true, mono: true, title: 'Copy vote account' })} <a class="tiny" href="${addressLink(v.voteAccount)}">↗</a></td>
          <td>${copyPill(v.stakeAccount, { short: true, mono: true, title: 'Copy stake PDA' })}</td>
          <td class="num">${escapeHtml(v.activeStakePqsol ?? '0')} PQSOL</td>
          <td class="num">${escapeHtml(fmt.units(transientLamports, 9, { maxFrac: 4 }))}</td>
          <td class="num">${escapeHtml(String(v.lastUpdateEpoch ?? '—'))}</td>
          <td><span class="badge ${cls}">${escapeHtml(label)}</span></td>
          <td><div class="row" style="gap:6px">${btns.length ? btns.join('') : '<span class="liq-muted">—</span>'}</div></td>
        </tr>`;
      })
      .join('');

    body.querySelectorAll('[data-sync-validator]').forEach((btn) => {
      btn.addEventListener('click', () => handleSyncValidator(btn.dataset.syncValidator, btn.dataset.transientSeed || '0', btn));
    });
    body.querySelectorAll('[data-remove-validator]').forEach((btn) => {
      btn.addEventListener('click', () => handleRemoveValidator(btn.dataset.removeValidator, btn));
    });
    renderWithdrawVoteOptions();
  }

  function renderTickets() {
    const host = $('liqTicketsList');
    if (!host) return;
    if ($('liqTicketsEpoch')) {
      $('liqTicketsEpoch').textContent = state.ticketsEpoch !== null ? `Epoch ${state.ticketsEpoch}` : 'Epoch —';
    }
    if (!state.address) {
      host.innerHTML = '<div class="empty">Connect or create a wallet in <a href="/wallet">Lattice Wallet</a> to view your delayed unstake tickets.</div>';
      return;
    }
    if (!state.ticketsLoaded) {
      host.innerHTML = '<div class="loading">Loading delayed unstake tickets…</div>';
      return;
    }
    if (!state.tickets.length) {
      host.innerHTML = '<div class="empty">No delayed unstake tickets for this wallet. Choose "Delayed Ticket (0% Fee)" when unstaking stPQSOL to avoid the instant fee.</div>';
      return;
    }
    host.innerHTML = state.tickets
      .map((t) => {
        const isClaimable = t.claimable === true;
        const badgeCls = isClaimable ? 'badge-soft-mint' : t.claimable === false ? 'badge-warn' : 'badge-neutral';
        const badgeLabel = isClaimable ? 'Claimable' : t.claimable === false ? `Cooling down (Epoch ${t.claimableEpoch})` : `Epoch ${t.claimableEpoch}`;
        return `<div class="liq-ticket-row">
          <div style="min-width:0;flex:1">
            <div class="row" style="gap:10px;flex-wrap:wrap;align-items:center">
              <strong style="color:#fff;font-family:var(--mono)">Ticket #${escapeHtml(String(t.ticketId))}</strong>
              <span class="badge ${badgeCls}">${escapeHtml(badgeLabel)}</span>
              ${copyPill(t.address, { short: true, mono: true, title: 'Copy ticket PDA' })}
              <a class="tiny" href="${addressLink(t.address)}">Explorer ↗</a>
            </div>
            <div class="liq-ticket-meta">
              <span>Amount: <b>${escapeHtml(t.pqsolAmount ?? '0')} PQSOL</b></span>
              <span>Created epoch: <b>${escapeHtml(String(t.createdEpoch ?? '—'))}</b></span>
              <span>Claimable epoch: <b>${escapeHtml(String(t.claimableEpoch ?? '—'))}</b></span>
            </div>
          </div>
          <button type="button" class="button btn-sm" data-claim-ticket="${escapeHtml(String(t.ticketId))}" ${isClaimable ? '' : 'disabled'}>Claim ${escapeHtml(t.pqsolAmount ?? '')} PQSOL</button>
        </div>`;
      })
      .join('');

    host.querySelectorAll('[data-claim-ticket]').forEach((btn) => {
      btn.addEventListener('click', () => handleClaimTicket(btn.dataset.claimTicket, btn));
    });
  }

  function updateLiquidFacts() {
    const rateDisplay = state.poolSpec?.exchangeRateDisplay || '1 stPQSOL = 1 PQSOL';
    const walletText = state.address ? Edge.shortAddr(state.address, 6, 6) : 'Not connected';
    const pqsolText = state.balanceLamports === null ? '—' : `${fmt.units(state.balanceLamports, 9, { maxFrac: 6 })} PQSOL`;
    const stText = state.stPqsolLamports === null ? '—' : `${fmt.units(state.stPqsolLamports, 9, { maxFrac: 6 })} stPQSOL`;
    const poolReady = Boolean(state.poolSpec?.initialized && !state.poolSpec?.state?.paused);

    if ($('liqWalletLabel')) $('liqWalletLabel').textContent = walletText;
    if ($('liqAvailablePqsol')) $('liqAvailablePqsol').textContent = pqsolText;
    if ($('liqStPqsolBalance')) $('liqStPqsolBalance').textContent = stText;
    if ($('liqUnstakeStBal')) $('liqUnstakeStBal').textContent = stText;

    // Stake quote display
    if ($('liqQuoteRate')) $('liqQuoteRate').textContent = state.depositQuote?.exchangeRateDisplay || rateDisplay;
    if ($('liqQuoteFee')) $('liqQuoteFee').textContent = formatBps(state.depositQuote?.depositFeeBps ?? poolDepositFeeBps());
    if (state.depositQuote) {
      const net = Edge.toBigIntInteger(state.depositQuote.netPoolTokens) ?? 0n;
      const minOut = (net * 995n) / 1000n;
      if ($('liqQuoteOut')) $('liqQuoteOut').textContent = `${state.depositQuote.netOutDisplay} stPQSOL`;
      if ($('liqQuoteMin')) $('liqQuoteMin').textContent = `${fmt.units(minOut, 9, { maxFrac: 9 })} stPQSOL`;
    } else {
      if ($('liqQuoteOut')) $('liqQuoteOut').textContent = '—';
      if ($('liqQuoteMin')) $('liqQuoteMin').textContent = '—';
    }

    // Unstake quote display
    const isInstant = state.unstakeMode === 'instant';
    if ($('liqUnstakeRate')) $('liqUnstakeRate').textContent = state.withdrawQuote?.exchangeRateDisplay || rateDisplay;
    if ($('liqUnstakeFee')) {
      $('liqUnstakeFee').textContent = isInstant
        ? formatBps(state.withdrawQuote?.withdrawalFeeBps ?? poolWithdrawFeeBps())
        : '0 bps (0%)';
    }
    if ($('liqUnstakeOut')) {
      $('liqUnstakeOut').textContent = state.withdrawQuote ? `${state.withdrawQuote.netOutDisplay} PQSOL` : '—';
    }

    // Submit buttons
    const stakeBtn = $('liqStakeSubmit');
    if (stakeBtn && !state.busy) {
      stakeBtn.disabled = !poolReady && Boolean(state.address);
      stakeBtn.textContent = !state.address
        ? 'Connect Wallet to Stake'
        : !state.poolSpec?.initialized
          ? 'Pool Not Initialized Yet'
          : state.poolSpec?.state?.paused
            ? 'Pool Paused'
            : 'Stake PQSOL for stPQSOL';
    }
    const unstakeBtn = $('liqUnstakeSubmit');
    if (unstakeBtn && !state.busy) {
      unstakeBtn.disabled = !poolReady && Boolean(state.address);
      unstakeBtn.textContent = !state.address
        ? 'Connect Wallet to Unstake'
        : !state.poolSpec?.initialized
          ? 'Pool Not Initialized Yet'
          : state.poolSpec?.state?.paused
            ? 'Pool Paused'
            : isInstant
              ? 'Instant Unstake stPQSOL'
              : state.unstakeMode === 'native-stake'
                ? 'Withdraw to Native Stake Account'
                : 'Create 0% Fee Unstake Ticket';
    }
  }

  function scheduleQuote() {
    clearTimeout(quoteTimer);
    const isStake = state.liqAction === 'stake';
    const raw = isStake ? $('liqStakeAmount')?.value || '' : $('liqUnstakeAmount')?.value || '';
    const amount = parseUnits(raw, 9);
    if (amount === null || amount <= 0n) {
      if (isStake) state.depositQuote = null;
      else state.withdrawQuote = null;
      updateLiquidFacts();
      return;
    }
    const seq = ++state.quoteSeq;
    quoteTimer = setTimeout(async () => {
      try {
        const qs = isStake
          ? `side=deposit&amount=${amount.toString()}`
          : `side=withdraw&amount=${amount.toString()}&mode=${state.unstakeMode}`;
        const q = await apiGet(`/api/stake-pool/quote?${qs}`);
        if (seq !== state.quoteSeq) return;
        if (isStake) state.depositQuote = q;
        else state.withdrawQuote = q;
        updateLiquidFacts();
      } catch (err) {
        if (seq !== state.quoteSeq) return;
        if (isStake) state.depositQuote = null;
        else state.withdrawQuote = null;
        updateLiquidFacts();
        showError('liqError', err?.message || 'Quote unavailable.');
      }
    }, 180);
  }

  /* ---------- Liquid Staking Transaction Builders & Handlers ---------- */
  async function fetchStPqsolBalance(ownerAddr, poolMint) {
    if (!ownerAddr || !poolMint) return null;
    try {
      const res = await Edge.rpcCall('getTokenAccountsByOwner', [
        ownerAddr,
        { mint: poolMint },
        { encoding: 'jsonParsed', commitment: 'confirmed' },
      ]);
      const rows = Array.isArray(res?.value) ? res.value : [];
      let total = 0n;
      for (const row of rows) {
        const amt = Edge.toBigIntInteger(row?.account?.data?.parsed?.info?.tokenAmount?.amount);
        if (amt !== null) total += amt;
      }
      return total;
    } catch {
      return 0n;
    }
  }

  async function maybePrependCreateAtaIx(instructions, ownerAddr, mintAddr, ataAddr) {
    if (!ataAddr || !mintAddr || !ownerAddr) return instructions;
    try {
      const info = await Edge.rpcCall('getAccountInfo', [ataAddr, { encoding: 'base64', commitment: 'confirmed' }]);
      if (info && info.value) return instructions;
    } catch {
      // If lookup fails, prepend idempotent create so the deposit succeeds if missing.
    }
    const createAtaIdempotent = {
      programId: ATA_PROGRAM_ID,
      keys: [
        { pubkey: ownerAddr, isSigner: true, isWritable: true },
        { pubkey: ataAddr, isSigner: false, isWritable: true },
        { pubkey: ownerAddr, isSigner: false, isWritable: false },
        { pubkey: mintAddr, isSigner: false, isWritable: false },
        { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      dataBase64: Edge.bytesToBase64(new Uint8Array([1])),
    };
    return [createAtaIdempotent, ...instructions];
  }

  function nextTicketId() {
    let maxId = 0n;
    for (const t of state.tickets) {
      const tid = Edge.toBigIntInteger(t.ticketId);
      if (tid !== null && tid > maxId) maxId = tid;
    }
    return (maxId + 1n).toString();
  }

  async function handleLiquidStake(event) {
    event.preventDefault();
    showError('liqError', '');
    if ($('liqResult')) $('liqResult').hidden = true;
    const active = W.getActive();
    if (!active) {
      location.href = '/wallet';
      return;
    }
    if (!state.poolSpec?.initialized) return showError('liqError', 'stPQSOL pool is not initialized on-chain yet.');
    if (state.poolSpec?.state?.paused) return showError('liqError', 'stPQSOL pool is currently paused.');

    const lamportsIn = parseUnits($('liqStakeAmount').value, 9);
    if (lamportsIn === null || lamportsIn <= 0n) {
      return showError('liqError', 'Enter a valid PQSOL amount greater than zero.');
    }
    if (state.balanceLamports !== null && state.balanceLamports < lamportsIn + LIQ_STAKE_RESERVE_LAMPORTS) {
      return showError('liqError', `Insufficient $PQSOL balance. Leave ${fmt.units(LIQ_STAKE_RESERVE_LAMPORTS, 9, { maxFrac: 9 })} PQSOL for 0.1 PQSOL signature fee, wallet rent floor, and ATA rent.`);
    }

    const btn = $('liqStakeSubmit');
    state.busy = true;
    btn.disabled = true;
    btn.textContent = 'Building deposit tx…';
    try {
      const quote = await apiGet(`/api/stake-pool/quote?side=deposit&amount=${lamportsIn.toString()}`);
      const netOut = Edge.toBigIntInteger(quote.netPoolTokens) ?? 0n;
      const minPoolTokensOut = (netOut * 995n) / 1000n;
      const built = await apiPost('/api/stake-pool/build/deposit', {
        user: active.address,
        lamportsIn: lamportsIn.toString(),
        minPoolTokensOut: minPoolTokensOut.toString(),
      });
      const depositIx = built.instruction || built.instructions?.[0];
      const ataAddr = depositIx?.keys?.[4]?.pubkey || '';
      const mintAddr = built.pdas?.poolMint || state.poolSpec?.pdas?.poolMint || '';
      const ixList = await maybePrependCreateAtaIx(
        built.instructions || [depositIx],
        active.address,
        mintAddr,
        ataAddr,
      );
      const tx = await Edge.buildTxFromApiInstructions(ixList, active.address);
      btn.textContent = 'Waiting for signature…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      showResult(
        'liqResult',
        `<b>Staked ${escapeHtml(fmt.units(lamportsIn, 9, { maxFrac: 9 }))} PQSOL → ~${escapeHtml(quote.netOutDisplay)} stPQSOL</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
      $('liqStakeAmount').value = '';
      state.depositQuote = null;
      Edge.toast('Minted stPQSOL', 'success');
      Edge.refreshHeaderBalance();
      await refreshAll();
    } catch (err) {
      showError('liqError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Liquid stake failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      updateLiquidFacts();
    }
  }

  async function handleLiquidUnstake(event) {
    event.preventDefault();
    showError('liqError', '');
    if ($('liqResult')) $('liqResult').hidden = true;
    const active = W.getActive();
    if (!active) {
      location.href = '/wallet';
      return;
    }
    if (!state.poolSpec?.initialized) return showError('liqError', 'stPQSOL pool is not initialized on-chain yet.');
    if (state.poolSpec?.state?.paused) return showError('liqError', 'stPQSOL pool is currently paused.');

    const poolTokensIn = parseUnits($('liqUnstakeAmount').value, 9);
    if (poolTokensIn === null || poolTokensIn <= 0n) {
      return showError('liqError', 'Enter a valid stPQSOL amount greater than zero.');
    }
    if (state.stPqsolLamports !== null && poolTokensIn > state.stPqsolLamports) {
      return showError('liqError', 'Amount exceeds your stPQSOL balance.');
    }

    const btn = $('liqUnstakeSubmit');
    state.busy = true;
    btn.disabled = true;
    const isInstant = state.unstakeMode === 'instant';
    const isNativeStake = state.unstakeMode === 'native-stake';
    btn.textContent = isInstant ? 'Building instant unstake…' : isNativeStake ? 'Building stake withdrawal…' : 'Building unstake ticket…';
    try {
      const quoteMode = isInstant ? 'instant' : 'delayed';
      const quote = await apiGet(`/api/stake-pool/quote?side=withdraw&amount=${poolTokensIn.toString()}&mode=${quoteMode}`);
      let built;
      let ticketId = null;
      let extraSigners = [];
      let destStakeAccount = '';
      if (isInstant) {
        const netOut = Edge.toBigIntInteger(quote.netLamports) ?? 0n;
        const minLamportsOut = (netOut * 995n) / 1000n;
        built = await apiPost('/api/stake-pool/build/withdraw-instant', {
          user: active.address,
          poolTokensIn: poolTokensIn.toString(),
          minLamportsOut: minLamportsOut.toString(),
        });
      } else if (isNativeStake) {
        const voteAccount = $('liqWithdrawVoteSelect')?.value || '';
        if (!isValidAddress(voteAccount)) return showError('liqError', 'Select a pool validator vote account.');
        const providedDest = ($('liqWithdrawDestStake')?.value || '').trim();
        const netOut = Edge.toBigIntInteger(quote.netLamports) ?? 0n;
        const minLamportsOut = (netOut * 995n) / 1000n;
        let createDestIx = null;
        let destStakeSigner = false;
        if (providedDest) {
          if (!isValidAddress(providedDest)) return showError('liqError', 'Destination stake account must be a valid Base58 address.');
          destStakeAccount = providedDest;
        } else {
          const sdk = await Edge.loadSolanaWeb3();
          const destKp = sdk.Keypair.generate();
          destStakeAccount = destKp.publicKey.toBase58();
          destStakeSigner = true;
          extraSigners = [destKp];
          const rent = stakeRentLamports();
          createDestIx = sdk.SystemProgram.createAccount({
            fromPubkey: new sdk.PublicKey(active.address),
            newAccountPubkey: destKp.publicKey,
            lamports: Number(rent),
            space: 200,
            programId: new sdk.PublicKey(Edge.STAKE_PROGRAM_ID || 'Stake11111111111111111111111111111111111111'),
          });
        }
        built = await apiPost('/api/stake-pool/build/withdraw-stake', {
          user: active.address,
          voteAccount,
          destStakeAccount,
          poolTokensIn: poolTokensIn.toString(),
          minLamportsOut: minLamportsOut.toString(),
          destStakeSigner,
        });
        if (createDestIx) {
          const tx = await Edge.buildTxFromApiInstructions(built.instructions || built.instruction, active.address);
          tx.instructions.unshift(createDestIx);
          btn.textContent = 'Waiting for signature…';
          const sent = await W.signAndSendEdgenet(tx, { extraSigners, waitFor: 'confirmed', timeoutMs: 35000 });
          showResult(
            'liqResult',
            `<b>Withdrew ${escapeHtml(fmt.units(poolTokensIn, 9, { maxFrac: 9 }))} stPQSOL to native stake account</b><br>Stake PDA ${copyPill(destStakeAccount, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
          );
          $('liqUnstakeAmount').value = '';
          if ($('liqWithdrawDestStake')) $('liqWithdrawDestStake').value = '';
          state.withdrawQuote = null;
          Edge.refreshHeaderBalance();
          await refreshAll();
          return;
        }
      } else {
        ticketId = nextTicketId();
        built = await apiPost('/api/stake-pool/build/order-unstake', {
          owner: active.address,
          ticketId,
          poolTokensIn: poolTokensIn.toString(),
        });
      }
      const tx = await Edge.buildTxFromApiInstructions(built.instructions || built.instruction, active.address);
      btn.textContent = 'Waiting for signature…';
      const sent = await W.signAndSendEdgenet(tx, { extraSigners, waitFor: 'confirmed', timeoutMs: 35000 });
      if (isInstant) {
        showResult(
          'liqResult',
          `<b>Unstaked ${escapeHtml(fmt.units(poolTokensIn, 9, { maxFrac: 9 }))} stPQSOL → ~${escapeHtml(quote.netOutDisplay)} PQSOL</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
        );
        Edge.toast('Instant unstake complete', 'success');
      } else if (isNativeStake) {
        showResult(
          'liqResult',
          `<b>Withdrew ${escapeHtml(fmt.units(poolTokensIn, 9, { maxFrac: 9 }))} stPQSOL to native stake account</b><br>Stake PDA ${copyPill(destStakeAccount, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
        );
        Edge.toast('Withdrew to native stake', 'success');
      } else {
        const ticketPda = built.pdas?.ticketPda || '';
        showResult(
          'liqResult',
          `<b>Delayed unstake ticket #${escapeHtml(ticketId)} created (0% fee)</b><br>Claim ~${escapeHtml(quote.netOutDisplay)} PQSOL after 1 epoch (~27m).${ticketPda ? `<br>Ticket PDA ${copyPill(ticketPda, { short: true, mono: true })}` : ''}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
        );
        Edge.toast('Unstake ticket created', 'success');
      }
      $('liqUnstakeAmount').value = '';
      if ($('liqWithdrawDestStake')) $('liqWithdrawDestStake').value = '';
      state.withdrawQuote = null;
      Edge.refreshHeaderBalance();
      await refreshAll();
    } catch (err) {
      showError('liqError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Unstake failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      updateLiquidFacts();
    }
  }

  async function handleDepositStake(event) {
    event.preventDefault();
    showError('liqError', '');
    if ($('liqResult')) $('liqResult').hidden = true;
    const active = W.getActive();
    if (!active) {
      location.href = '/wallet';
      return;
    }
    if (!state.poolSpec?.initialized) return showError('liqError', 'stPQSOL pool is not initialized on-chain yet.');
    if (state.poolSpec?.state?.paused) return showError('liqError', 'stPQSOL pool is currently paused.');

    const select = $('liqDepositStakeSelect');
    const opt = select?.selectedOptions?.[0];
    const userStakeAccount = select?.value || '';
    const voteAccount = opt?.dataset?.voter || '';
    const lamports = Edge.toBigIntInteger(opt?.dataset?.lamports) ?? 0n;
    if (!isValidAddress(userStakeAccount) || !isValidAddress(voteAccount)) {
      return showError('liqError', 'Select an active native stake account to convert.');
    }
    const btn = $('liqDepositStakeSubmit');
    state.busy = true;
    btn.disabled = true;
    btn.textContent = 'Building DepositStake tx…';
    try {
      const rateE9 = Edge.toBigIntInteger(state.poolSpec?.exchangeRateE9) ?? 1_000_000_000n;
      const estTokens = lamports > 0n && rateE9 > 0n ? (lamports * 1_000_000_000n) / rateE9 : 0n;
      const minPoolTokensOut = (estTokens * 995n) / 1000n;
      const built = await apiPost('/api/stake-pool/build/deposit-stake', {
        user: active.address,
        userStakeAccount,
        voteAccount,
        minPoolTokensOut: minPoolTokensOut.toString(),
      });
      const depositIx = built.instruction || built.instructions?.[0];
      const ataAddr = depositIx?.keys?.[4]?.pubkey || '';
      const mintAddr = built.pdas?.poolMint || state.poolSpec?.pdas?.poolMint || '';
      const ixList = await maybePrependCreateAtaIx(
        built.instructions || [depositIx],
        active.address,
        mintAddr,
        ataAddr,
      );
      const tx = await Edge.buildTxFromApiInstructions(ixList, active.address);
      btn.textContent = 'Waiting for signature…';
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      showResult(
        'liqResult',
        `<b>Converted native stake ${copyPill(userStakeAccount, { short: true, mono: true })} → stPQSOL (0-epoch wait)</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
      Edge.toast('Converted native stake to stPQSOL', 'success');
      Edge.refreshHeaderBalance();
      await refreshAll();
    } catch (err) {
      showError('liqError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'DepositStake failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      updateDepositStakePreview();
    }
  }

  async function handleSyncValidator(voteAccount, transientSeed, btn) {
    const active = W.getActive();
    if (!active) return showError('poolActionsError', 'Connect a wallet first.');
    if (state.busy) return;
    state.busy = true;
    if (btn) btn.disabled = true;
    showError('poolActionsError', '');
    if ($('poolActionsResult')) $('poolActionsResult').hidden = true;
    try {
      const built = await apiPost('/api/stake-pool/build/update-validator-balance', {
        authority: active.address,
        voteAccount,
        transientSeed: String(transientSeed || '0'),
      });
      const tx = await Edge.buildTxFromApiInstructions(built.instructions || built.instruction, active.address);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      showResult(
        'poolActionsResult',
        `<b>Synced / merged transient stake for ${copyPill(voteAccount, { short: true, mono: true })}</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
      Edge.toast('Validator balance synced', 'success');
      await refreshAll();
    } catch (err) {
      showError('poolActionsError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Sync failed.');
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleRemoveValidator(voteAccount, btn) {
    const active = W.getActive();
    if (!active) return showError('poolActionsError', 'Connect a wallet first.');
    if (state.busy) return;
    if (!window.confirm(`Remove validator ${Edge.shortAddr(voteAccount, 6, 6)} from the pool ValidatorList?`)) return;
    state.busy = true;
    if (btn) btn.disabled = true;
    showError('poolActionsError', '');
    if ($('poolActionsResult')) $('poolActionsResult').hidden = true;
    try {
      const built = await apiPost('/api/stake-pool/build/remove-validator', {
        authority: active.address,
        voteAccount,
      });
      const tx = await Edge.buildTxFromApiInstructions(built.instructions || built.instruction, active.address);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      showResult(
        'poolActionsResult',
        `<b>Removed validator ${copyPill(voteAccount, { short: true, mono: true })}</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
      Edge.toast('Validator removed', 'success');
      await refreshAll();
    } catch (err) {
      showError('poolActionsError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Remove validator failed.');
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleSetStaker() {
    const active = W.getActive();
    if (!active) return showError('poolActionsError', 'Connect as pool manager first.');
    const newStaker = ($('poolStakerInput')?.value || '').trim();
    if (!isValidAddress(newStaker)) return showError('poolActionsError', 'Enter a valid Base58 staker bot address.');
    const btn = $('setStakerBtn');
    state.busy = true;
    if (btn) btn.disabled = true;
    showError('poolActionsError', '');
    if ($('poolActionsResult')) $('poolActionsResult').hidden = true;
    try {
      const built = await apiPost('/api/stake-pool/build/set-staker', {
        manager: active.address,
        newStaker,
      });
      const tx = await Edge.buildTxFromApiInstructions(built.instructions || built.instruction, active.address);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      showResult(
        'poolActionsResult',
        `<b>Staker bot updated to ${copyPill(newStaker, { short: true, mono: true })}</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
      if ($('poolStakerInput')) $('poolStakerInput').value = '';
      Edge.toast('Staker bot updated', 'success');
      await refreshAll();
    } catch (err) {
      showError('poolActionsError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'SetStaker failed.');
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleClaimTicket(ticketId, btn) {
    const active = W.getActive();
    if (!active) return showError('liqError', 'Connect a wallet first.');
    if (state.busy) return;
    state.busy = true;
    if (btn) btn.disabled = true;
    showError('liqError', '');
    try {
      const built = await apiPost('/api/stake-pool/build/claim-unstake', {
        owner: active.address,
        ticketId: String(ticketId),
        destination: active.address,
      });
      const tx = await Edge.buildTxFromApiInstructions(built.instructions || built.instruction, active.address);
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      showResult(
        'liqResult',
        `<b>Claimed unstake ticket #${escapeHtml(String(ticketId))}</b><br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`,
      );
      Edge.toast('Unstake ticket claimed', 'success');
      Edge.refreshHeaderBalance();
      await refreshAll();
    } catch (err) {
      showError('liqError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Ticket claim failed.');
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  /* ---------- Existing Native Validator Delegation ---------- */
  function renderValidators() {
    const select = $('stakeValidator');
    if (!select) return;
    const validators = Array.isArray(state.data?.validators) ? state.data.validators : [];
    if (!validators.length) {
      select.innerHTML = '<option value="">No active validators found</option>';
      return;
    }
    const prev = select.value;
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
    if (prev && validators.some((v) => v.votePubkey === prev)) select.value = prev;
    else if (validators[0]?.votePubkey) select.value = validators[0].votePubkey;
    updateValidatorNote();
  }

  function updateValidatorNote() {
    const select = $('stakeValidator');
    const note = $('stakeValidatorNote');
    if (!select || !note) return;
    const v = (state.data?.validators || []).find((x) => x.votePubkey === select.value);
    if (!v) return;
    note.textContent = `Vote ${Edge.shortAddr(v.votePubkey, 6, 6)} · commission ${Number(v.commission ?? 0)}%${v.isBootstrap ? ' · bootstrap validator' : ''}${v.delinquent ? ' · delinquent' : ''}`;
  }

  function updateKpis(net) {
    const validators = Array.isArray(state.data?.validators) ? state.data.validators : [];
    const totalStake = validators.reduce((acc, v) => acc + (Number(v.activatedStakeEdge) || 0), 0);
    if ($('kpiTotalStake')) {
      $('kpiTotalStake').textContent = validators.length ? `${fmt.edge(totalStake)} PQSOL` : '—';
    }
    if ($('kpiValidators')) {
      $('kpiValidators').textContent = validators.length ? String(validators.length) : '—';
    }
    if (net) {
      const ep = net.epoch !== undefined ? net.epoch : net.epochInfo?.epoch;
      if ($('kpiEpoch') && ep !== undefined && ep !== null) {
        $('kpiEpoch').textContent = `Epoch ${ep}`;
      }
      const quorumPct = net.pqConsensusFinality?.quorumBps != null
        ? Number(net.pqConsensusFinality.quorumBps) / 100
        : net.pqFinality?.quorumPct;
      if ($('kpiQuorum') && quorumPct !== undefined && quorumPct !== null && Number.isFinite(Number(quorumPct))) {
        $('kpiQuorum').textContent = `ML-DSA-44 quorum ${Number(quorumPct).toFixed(1)}%`;
      }
    }
  }

  function updateFacts() {
    const active = W.getActive();
    state.address = active?.address || '';
    const rent = stakeRentLamports();
    if ($('stakeWalletLabel')) {
      $('stakeWalletLabel').textContent = state.address ? Edge.shortAddr(state.address, 6, 6) : 'Not connected';
    }
    if ($('stakeMin')) $('stakeMin').textContent = `${fmt.units(STAKE_MIN_LAMPORTS, 9, { maxFrac: 9 })} PQSOL`;
    if ($('stakeRent')) $('stakeRent').textContent = `${fmt.units(rent, 9, { maxFrac: 9 })} PQSOL`;
    if ($('stakeAvailable')) {
      $('stakeAvailable').textContent = state.balanceLamports === null
        ? '—'
        : `${fmt.units(state.balanceLamports, 9, { maxFrac: 9 })} PQSOL`;
    }
    const amount = parseUnits($('stakeAmount')?.value || '', 9);
    if ($('stakeTotal')) {
      $('stakeTotal').textContent = amount === null || amount <= 0n ? '—' : `${fmt.units(amount + rent, 9, { maxFrac: 9 })} PQSOL`;
    }
    const btn = $('stakeSubmit');
    if (btn && !state.busy) {
      btn.textContent = state.address ? 'Delegate Stake' : 'Connect Wallet to Stake';
    }
  }

  function renderAccounts() {
    const host = $('stakeAccounts');
    if (!host) return;
    if (!state.address) {
      host.innerHTML = '<div class="empty">Connect or create a wallet in <a href="/wallet">Lattice Wallet</a> to view and manage your stake accounts.</div>';
      return;
    }
    if (!state.loaded) {
      host.innerHTML = '<div class="loading">Loading stake accounts…</div>';
      return;
    }
    if (!state.accounts.length) {
      host.innerHTML = '<div class="empty">No native stake accounts for this wallet yet. Delegate PQSOL above to start earning the 70% fee share.</div>';
      return;
    }
    host.innerHTML = state.accounts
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
          <div style="min-width:0;flex:1">
            <div class="row" style="gap:10px;flex-wrap:wrap;align-items:center">
              ${copyPill(stakeAccount, { short: true, mono: true, title: 'Copy stake account' })}
              <a class="tiny" href="${addressLink(stakeAccount)}">Explorer ↗</a>
              <span class="badge ${status.cls}">${escapeHtml(status.label)}</span>
            </div>
            <div class="stake-facts" style="margin:10px 0 0;padding:10px 12px">
              <div><span>Delegated</span><b>${escapeHtml(delegated)}</b></div>
              <div><span>Validator vote</span><b>${a.voter ? copyPill(a.voter, { short: true, mono: true, title: 'Copy vote account' }) : '—'}</b></div>
              <div><span>Total lamports</span><b>${escapeHtml(fmt.units(lamports, 9, { maxFrac: 9 }))} PQSOL</b></div>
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

  async function refreshAll() {
    const active = W.getActive();
    state.address = active?.address || '';
    const [stakingRes, netRes, specRes, poolValRes] = await Promise.allSettled([
      apiGet('/api/staking'),
      apiGet('/api/network'),
      apiGet('/api/stake-pool/spec'),
      apiGet('/api/stake-pool/validators'),
    ]);

    if (stakingRes.status === 'fulfilled') {
      state.data = stakingRes.value;
      renderValidators();
    }
    updateKpis(netRes.status === 'fulfilled' ? netRes.value : null);

    state.poolSpec = specRes.status === 'fulfilled' ? specRes.value : null;
    state.poolValidators = poolValRes.status === 'fulfilled' ? poolValRes.value : null;

    if (state.poolSpec?.pdas?.reserveVault) {
      try {
        const resBal = await Edge.rpcCall('getBalance', [state.poolSpec.pdas.reserveVault, { commitment: 'confirmed' }]);
        state.poolReserveLamports = BigInt(resBal?.value ?? 0);
      } catch {
        state.poolReserveLamports = null;
      }
    } else {
      state.poolReserveLamports = null;
    }

    if (state.address) {
      const poolMint = state.poolSpec?.pdas?.poolMint || '';
      const [balRes, acctRes, ticketsRes, stBalRes] = await Promise.allSettled([
        Edge.rpcCall('getBalance', [state.address, { commitment: 'confirmed' }]),
        apiGet(`/api/staking/accounts/${encodeURIComponent(state.address)}`),
        apiGet(`/api/stake-pool/tickets/${encodeURIComponent(state.address)}`),
        fetchStPqsolBalance(state.address, poolMint),
      ]);
      state.balanceLamports = balRes.status === 'fulfilled' ? BigInt(balRes.value?.value ?? 0) : null;
      state.accounts = acctRes.status === 'fulfilled' && Array.isArray(acctRes.value?.accounts) ? acctRes.value.accounts : [];
      if (ticketsRes.status === 'fulfilled') {
        state.tickets = Array.isArray(ticketsRes.value?.tickets) ? ticketsRes.value.tickets : [];
        state.ticketsEpoch = ticketsRes.value?.currentEpoch ?? null;
      } else {
        state.tickets = [];
        state.ticketsEpoch = null;
      }
      state.stPqsolLamports = stBalRes.status === 'fulfilled' ? stBalRes.value : null;
    } else {
      state.balanceLamports = null;
      state.stPqsolLamports = null;
      state.accounts = [];
      state.tickets = [];
      state.ticketsEpoch = null;
    }

    state.loaded = true;
    state.ticketsLoaded = true;
    renderPoolStrip();
    renderPoolValidators();
    renderTickets();
    renderDepositStakeOptions();
    renderWithdrawVoteOptions();
    updateLiquidFacts();
    updateFacts();
    renderAccounts();
  }

  async function handleDeactivate(stakeAccount, btn) {
    const active = W.getActive();
    if (!active) return showError('stakeError', 'Connect a wallet first.');
    if (state.busy) return;
    state.busy = true;
    if (btn) btn.disabled = true;
    showError('stakeError', '');
    try {
      const { tx } = await Edge.buildDeactivateStakeTx({ payer: active.address, stakeAccount });
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      Edge.toast('Stake deactivated', 'success');
      showResult('stakeResult', `<b>Deactivation submitted</b><br>Stake account ${copyPill(stakeAccount, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
      await refreshAll();
    } catch (err) {
      showError('stakeError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Deactivation failed.');
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleWithdraw(stakeAccount, lamportsRaw, btn) {
    const active = W.getActive();
    if (!active) return showError('stakeError', 'Connect a wallet first.');
    if (state.busy) return;
    const lamports = Edge.toBigIntInteger(lamportsRaw);
    if (lamports === null || lamports <= 0n) return showError('stakeError', 'Stake account has no withdrawable balance yet.');
    state.busy = true;
    if (btn) btn.disabled = true;
    showError('stakeError', '');
    try {
      const { tx } = await Edge.buildWithdrawStakeTx({ payer: active.address, stakeAccount, toPubkey: active.address, lamports });
      const sent = await W.signAndSendEdgenet(tx, { waitFor: 'confirmed', timeoutMs: 35000 });
      Edge.toast('Stake withdrawn', 'success');
      showResult('stakeResult', `<b>Withdrew ${escapeHtml(fmt.units(lamports, 9, { maxFrac: 9 }))} PQSOL</b><br>From ${copyPill(stakeAccount, { mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
      await refreshAll();
    } catch (err) {
      showError('stakeError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Withdrawal failed.');
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  /* ---------- Event wiring ---------- */
  $('tabLiquid')?.addEventListener('click', () => setActiveTab('liquid'));
  $('tabNative')?.addEventListener('click', () => setActiveTab('native'));
  $('liqSubStake')?.addEventListener('click', () => setLiqAction('stake'));
  $('liqSubUnstake')?.addEventListener('click', () => setLiqAction('unstake'));
  $('liqSubDepositStake')?.addEventListener('click', () => setLiqAction('deposit-stake'));
  $('liqModeInstant')?.addEventListener('click', () => setUnstakeMode('instant'));
  $('liqModeDelayed')?.addEventListener('click', () => setUnstakeMode('delayed'));
  $('liqModeStake')?.addEventListener('click', () => setUnstakeMode('native-stake'));
  $('liqDepositStakeSelect')?.addEventListener('change', updateDepositStakePreview);
  $('liqDepositStakeForm')?.addEventListener('submit', handleDepositStake);
  $('setStakerBtn')?.addEventListener('click', handleSetStaker);

  $('liqStakeAmount')?.addEventListener('input', scheduleQuote);
  $('liqUnstakeAmount')?.addEventListener('input', scheduleQuote);
  $('liqStakeMaxBtn')?.addEventListener('click', () => {
    if (state.balanceLamports === null) return;
    const reserve = LIQ_STAKE_RESERVE_LAMPORTS; // 1 sig (0.1 PQSOL) + wallet rent floor + ATA rent
    const max = state.balanceLamports > reserve ? state.balanceLamports - reserve : 0n;
    $('liqStakeAmount').value = max > 0n ? fmt.units(max, 9, { maxFrac: 9 }).replace(/,/g, '') : '';
    scheduleQuote();
  });
  $('liqUnstakeMaxBtn')?.addEventListener('click', () => {
    if (state.stPqsolLamports === null) return;
    $('liqUnstakeAmount').value = state.stPqsolLamports > 0n
      ? fmt.units(state.stPqsolLamports, 9, { maxFrac: 9 }).replace(/,/g, '')
      : '';
    scheduleQuote();
  });

  $('liquidStakeForm')?.addEventListener('submit', handleLiquidStake);
  $('liquidUnstakeForm')?.addEventListener('submit', handleLiquidUnstake);

  $('refreshPoolBtn')?.addEventListener('click', refreshAll);
  $('refreshTicketsBtn')?.addEventListener('click', refreshAll);
  $('refreshPoolValidatorsBtn')?.addEventListener('click', refreshAll);
  $('refreshStake')?.addEventListener('click', refreshAll);

  $('stakeAmount')?.addEventListener('input', updateFacts);
  $('stakeValidator')?.addEventListener('change', updateValidatorNote);

  $('stakeMaxBtn')?.addEventListener('click', () => {
    if (state.balanceLamports === null) return;
    const reserve = 2n * FEE_PER_SIG_LAMPORTS + stakeRentLamports() + WALLET_RENT_FLOOR_LAMPORTS;
    const max = state.balanceLamports > reserve ? state.balanceLamports - reserve : 0n;
    $('stakeAmount').value = max > 0n ? fmt.units(max, 9, { maxFrac: 9 }).replace(/,/g, '') : '';
    updateFacts();
  });

  $('stakeForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('stakeError', '');
    if ($('stakeResult')) $('stakeResult').hidden = true;
    const active = W.getActive();
    if (!active) {
      location.href = '/wallet';
      return;
    }
    const votePubkey = $('stakeValidator')?.value || '';
    if (!isValidAddress(votePubkey)) return showError('stakeError', 'Select a validator vote account.');
    const lamports = parseUnits($('stakeAmount').value, 9);
    if (lamports === null) return showError('stakeError', 'Enter a valid amount with up to 9 decimals.');
    if (lamports < STAKE_MIN_LAMPORTS) return showError('stakeError', 'Minimum delegation is 1 PQSOL.');
    const rent = stakeRentLamports();
    const nativeReserve = 2n * FEE_PER_SIG_LAMPORTS + rent + WALLET_RENT_FLOOR_LAMPORTS;
    if (state.balanceLamports !== null && state.balanceLamports < lamports + nativeReserve) {
      return showError('stakeError', `Insufficient balance. Need ${fmt.units(lamports + nativeReserve, 9, { maxFrac: 9 })} PQSOL including stake rent, wallet rent floor, and 2 signature fees (0.2 PQSOL).`);
    }
    const btn = $('stakeSubmit');
    state.busy = true;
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
      showResult('stakeResult', `<b>Delegated ${escapeHtml(fmt.units(lamports, 9, { maxFrac: 9 }))} PQSOL</b><br>Stake account ${copyPill(stakeAccount, { mono: true })}<br>Validator ${copyPill(votePubkey, { short: true, mono: true })}<br>Transaction ${copyPill(sent.signature, { mono: true })} <a href="${txLink(sent.signature)}">Open in explorer ↗</a>`);
      $('stakeAmount').value = '';
      Edge.toast('Stake delegated', 'success');
      Edge.refreshHeaderBalance();
      await refreshAll();
    } catch (err) {
      showError('stakeError', err?.code === 'CANCELLED' ? 'Unlock cancelled.' : err?.message || 'Stake delegation failed.');
    } finally {
      state.busy = false;
      btn.disabled = false;
      updateFacts();
    }
  });

  window.addEventListener('edgewallet:change', refreshAll);

  (async () => {
    try {
      await W.ready();
    } catch {}
    setActiveTab('liquid');
    setLiqAction('stake');
    setUnstakeMode('instant');
    refreshAll();
  })();
})();
