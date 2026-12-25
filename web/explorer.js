/* Built-in explorer: /explorer, /explorer/tx/:sig, /explorer/address/:addr. */
(() => {
  const Edge = window.Edge;
  const { apiGet, fmt, escapeHtml, copyPill, addressLink, txLink, isValidAddress, isValidSignature, isV2TxId } = Edge;
  const $ = (id) => document.getElementById(id);
  const content = $('explorerContent');
  let refreshTimer = null;
  let currentToken = 0;

  function parseRoute() {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    let m = /^\/explorer\/tx\/([^/]+)$/.exec(path);
    if (m) return { view: 'tx', value: safeDecode(m[1]) };
    m = /^\/explorer\/address\/([^/]+)$/.exec(path);
    if (m) return { view: 'address', value: safeDecode(m[1]) };
    const params = new URLSearchParams(location.search);
    if (params.get('tx')) return { view: 'tx', value: params.get('tx').trim() };
    if (params.get('address')) return { view: 'address', value: params.get('address').trim() };
    return { view: 'home', value: '' };
  }
  function safeDecode(v) {
    try { return decodeURIComponent(v); } catch { return v; }
  }
  function navigate(url) {
    try {
      history.pushState({}, '', url);
      renderRoute();
    } catch {
      location.href = url;
    }
  }
  function normalizeList(value, keyNames) {
    if (!Array.isArray(value)) return [];
    return value.map((item) => {
      if (typeof item === 'string') return { [keyNames[0]]: item };
      if (item && typeof item === 'object') return item;
      return {};
    });
  }
  function sigOf(item) {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return '';
    return item.signature || item.sig || item.txSig || item.txHash || item.signatures?.[0] || '';
  }
  function statusBits(item) {
    const err = item?.err ?? item?.error;
    if (err) return { failed: true, label: 'Failed' };
    const s = item?.status ?? item?.confirmationStatus;
    if (s === false || s === 'failed' || s === 'error') return { failed: true, label: 'Failed' };
    if (s === 'success' || s === 'confirmed' || s === 'finalized' || s === 'ok' || s === true || s === undefined || s === null) return { failed: false, label: 'Success' };
    return { failed: false, label: String(s) };
  }
  function loadingPane(text) {
    return `<div class="wall is-part"><div class="pane col-1-13"><div class="loading">${escapeHtml(text)}</div></div></div>`;
  }
  function errorPane(html) {
    return `<div class="wall is-part"><div class="pane col-1-13"><div class="alert error">${html}</div></div></div>`;
  }

  async function renderHome() {
    clearTimer();
    const token = ++currentToken;
    const load = async (initial = false) => {
      try {
        const data = await apiGet('/api/explorer/recent');
        if (token !== currentToken) return;
        const blocks = normalizeList(data?.recentBlocks, ['slot']);
        const showHeight = blocks.some((block) => block.blockHeight != null);
        const txs = normalizeList(data?.recentTransactions, ['signature']);
        content.innerHTML = `
          <div class="wall is-part">
            <div class="pane is-black fact span-3">
              <p class="n">${fmt.slot(data?.slot)}</p>
              <p class="fact-label">Current slot</p>
              <p class="fact-sub">PQSOL</p>
            </div>
            <div class="pane fact span-3">
              <p class="n">${fmt.slot(data?.blockHeight)}</p>
              <p class="fact-label">Block height</p>
              <p class="fact-sub">Confirmed blocks</p>
            </div>
            <div class="pane fact span-3">
              <p class="n">${blocks.length}</p>
              <p class="fact-label">Recent blocks</p>
              <p class="fact-sub">Live feed</p>
            </div>
            <div class="pane fact span-3">
              <p class="n">${txs.length}</p>
              <p class="fact-label">Recent transactions</p>
              <p class="fact-sub">Latest activity</p>
            </div>
          </div>
          <div class="wall is-part">
            <section class="pane col-1-7">
              <div class="card-head"><h2>Latest blocks</h2><span class="badge badge-soft-mint"><span class="live-dot"></span> Live</span></div>
              ${
                blocks.length
                  ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Slot</th><th class="num">${showHeight ? 'Block height' : 'Block hash'}</th><th class="num">Txs</th><th>Time</th></tr></thead><tbody>${blocks
                      .slice(0, 12)
                      .map((b) => {
                        const hash = b.blockhash || b.hash;
                        const value = showHeight ? fmt.slot(b.blockHeight) : hash ? copyPill(hash, { short: true, mono: true }) : '—';
                        return `<tr><td class="mono">${fmt.slot(b.slot)}</td><td class="num">${value}</td><td class="num">${fmt.num(b.txCount ?? b.transactions ?? b.transactionCount ?? 0)}</td><td>${b.blockTime || b.time ? fmt.timeAgo(b.blockTime || b.time) : '—'}</td></tr>`;
                      })
                      .join('')}</tbody></table></div>`
                  : '<div class="empty">No recent blocks.</div>'
              }
            </section>
            <section class="pane col-7-13">
              <div class="card-head"><h2>Latest transactions</h2><button type="button" class="button btn-sm btn-ghost" id="explorerRefresh">Refresh</button></div>
              ${
                txs.length
                  ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Signature</th><th>Status</th><th class="num">Slot</th><th>Time</th></tr></thead><tbody>${txs
                      .slice(0, 14)
                      .map((t) => {
                        const sig = sigOf(t);
                        if (!sig) return '';
                        const st = statusBits(t);
                        const isPq = Boolean(t.isPostQuantum) || isV2TxId(sig);
                        return `<tr><td><a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 8, 8))}</a>${isPq ? ' <span class="badge badge-pq">V2</span>' : ''}</td><td><span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></td><td class="num">${fmt.slot(t.slot)}</td><td>${t.blockTime || t.time || t.timestamp ? fmt.timeAgo(t.blockTime || t.time || t.timestamp) : '—'}</td></tr>`;
                      })
                      .join('')}</tbody></table></div>`
                  : '<div class="empty">No recent transactions.</div>'
              }
            </section>
          </div>`;
        $('explorerRefresh')?.addEventListener('click', () => load(false));
      } catch (err) {
        if (token !== currentToken) return;
        if (initial) {
          content.innerHTML = errorPane(
            `${escapeHtml(err?.message || 'Explorer feed unavailable.')}<div class="actions"><button type="button" class="button btn-sm" id="explorerRetry">Retry</button></div>`
          );
        }
        const btn = $('explorerRetry');
        if (btn) btn.addEventListener('click', () => load(true));
      }
    };
    await load(true);
    refreshTimer = setInterval(() => { if (!document.hidden) load(false); }, 5000);
  }

  async function renderTx(sig) {
    clearTimer();
    const token = ++currentToken;
    if (!isValidSignature(sig)) {
      content.innerHTML = errorPane('Invalid transaction signature. <a href="/explorer">Back to explorer</a>');
      return;
    }
    content.innerHTML = loadingPane('Loading transaction…');
    try {
      const data = await apiGet(`/api/explorer/tx/${encodeURIComponent(sig)}`);
      if (token !== currentToken) return;
      document.title = `Tx ${fmt.shortSig(sig)} · Explorer · PQSOL`;
      const st = statusBits(data);
      const isPq = data.isPostQuantum === true || data.version === 2 || isV2TxId(sig);
      const txIdLabel = isV2TxId(sig) ? 'Transaction ID' : 'Signature';
      const accounts = (Array.isArray(data.accounts) ? data.accounts : Array.isArray(data.accountKeys) ? data.accountKeys : []).map((a) => (typeof a === 'string' ? a : a.pubkey || a.address || a.publicKey || '')).filter(Boolean);
      const signers = (Array.isArray(data.signers) ? data.signers : []).map((s) => (typeof s === 'string' ? s : s.pubkey || s.address || s.publicKey || '')).filter(Boolean);
      const pre = data.preBalances || data.preEdgeBalances || data.preLamports || data.meta?.preBalances || null;
      const post = data.postBalances || data.postEdgeBalances || data.postLamports || data.meta?.postBalances || null;
      const fee = data.fee ?? data.meta?.fee;
      const logs = data.logs || data.logMessages || data.meta?.logMessages || [];
      const instructions = Array.isArray(data.instructions) ? data.instructions : data.transaction?.message?.instructions || [];
      const instructionHtml = instructions.length
        ? instructions
            .map((ix, i) => {
              if (typeof ix === 'string') return `<div class="panel" style="margin-bottom:8px"><p class="label">Instruction ${i + 1}</p><pre class="log-view" style="margin-top:8px;max-height:none">${escapeHtml(ix)}</pre></div>`;
              const programId = ix.programId || ix.program || ix.programIdIndex || '';
              return `<div class="panel" style="margin-bottom:8px"><p class="label">Instruction ${i + 1}${programId ? ` · ${escapeHtml(fmt.shortAddr(String(programId), 8, 6))}` : ''}</p><pre class="log-view" style="margin-top:8px;max-height:none">${escapeHtml(JSON.stringify(ix, null, 2))}</pre></div>`;
            })
            .join('')
        : '<div class="empty">No decoded instructions.</div>';
      let balancesHtml = '';
      if (Array.isArray(pre) && Array.isArray(post) && accounts.length) {
        const n = Math.min(accounts.length, pre.length, post.length);
        balancesHtml = `<div class="table-wrap"><table class="table"><thead><tr><th>Account</th><th class="num">Pre (lamports)</th><th class="num">Post (lamports)</th><th class="num">Delta</th></tr></thead><tbody>${Array.from(
          { length: n },
          (_, i) => {
            const d = BigInt(post[i] ?? 0) - BigInt(pre[i] ?? 0);
            return `<tr><td><a href="${addressLink(accounts[i])}" class="mono tiny">${escapeHtml(fmt.shortAddr(accounts[i], 8, 6))}</a></td><td class="num">${fmt.num(pre[i])}</td><td class="num">${fmt.num(post[i])}</td><td class="num ${d > 0n ? 'success-text' : d < 0n ? 'error-text' : ''}">${d > 0n ? '+' : ''}${fmt.num(d.toString())}</td></tr>`;
          }
        ).join('')}</tbody></table></div>`;
      }
      content.innerHTML = `
        <div class="wall is-part">
          <section class="pane col-1-13">
            <div class="between" style="margin-bottom:16px">
              <a class="tiny" href="/explorer">← Explorer</a>
              <div class="row">${copyPill(sig, { short: true, mono: true })}${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : ''}<span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></div>
            </div>
            <p class="label">Transaction</p>
            <h1 class="mono" style="font-size:clamp(22px,3vw,34px);margin:10px 0 16px;overflow-wrap:anywhere">${escapeHtml(fmt.shortSig(sig, 16, 16))}</h1>
            <div class="kv-grid">
              <div><dt>Status</dt><dd><span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></dd></div>
              <div><dt>Version</dt><dd>${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : 'Legacy · Ed25519'}</dd></div>
              <div><dt>Slot</dt><dd class="mono">${fmt.slot(data.slot)}</dd></div>
              <div><dt>Block time</dt><dd>${data.blockTime || data.time ? fmt.time(data.blockTime || data.time) : '—'}</dd></div>
              <div><dt>Fee</dt><dd class="mono">${fee !== undefined ? `${fmt.lamports(fee, { maxFrac: 9 })} PQSOL (${fmt.num(fee)} lamports)` : '—'}</dd></div>
            </div>
            <p class="label" style="margin-top:18px">${txIdLabel}</p>
            <div style="margin-top:8px">${copyPill(sig, { mono: true })}</div>
            <p class="label" style="margin-top:18px">Signers</p>
            <div class="row" style="margin-top:8px">${signers.length ? signers.map((s) => `<a class="copy-pill mono" href="${addressLink(s)}">${escapeHtml(fmt.shortAddr(s, 8, 8))}</a>`).join('') : '<span class="muted">—</span>'}</div>
          </section>
        </div>
        ${balancesHtml ? `<div class="wall"><section class="pane col-1-13"><h2 style="margin-bottom:14px">Balance changes</h2>${balancesHtml}</section></div>` : ''}
        <div class="wall">
          <section class="pane col-1-7">
            <h2 style="margin-bottom:14px">Instructions</h2>
            ${instructionHtml}
          </section>
          <section class="pane col-7-13">
            <h2 style="margin-bottom:14px">Logs</h2>
            ${logs.length ? `<pre class="log-view">${escapeHtml(logs.map((l) => String(l)).join('\n'))}</pre>` : '<div class="empty">No logs recorded.</div>'}
            <details style="margin-top:14px"><summary class="tiny muted" style="cursor:pointer">Raw response</summary><pre class="log-view" style="margin-top:10px">${escapeHtml(JSON.stringify(data, null, 2))}</pre></details>
          </section>
        </div>`;
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.status === 404 ? 'Transaction not found.' : err?.message || 'Could not load transaction.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  async function renderAddress(addr) {
    clearTimer();
    const token = ++currentToken;
    if (!isValidAddress(addr)) {
      content.innerHTML = errorPane('Invalid address. <a href="/explorer">Back to explorer</a>');
      return;
    }
    content.innerHTML = loadingPane('Loading address…');
    try {
      const data = await apiGet(`/api/explorer/address/${encodeURIComponent(addr)}`);
      if (token !== currentToken) return;
      document.title = `${fmt.shortAddr(addr)} · Explorer · PQSOL`;
      const tokens = Edge.extractTokens(data.tokens || []);
      const sigs = normalizeList(data.signatures, ['signature']);
      const balLamports = data.balanceLamports !== undefined ? Edge.toBigIntInteger(data.balanceLamports) : null;
      const balEdge = data.balanceEdge !== undefined ? fmt.edge(data.balanceEdge, { maxFrac: 9 }) : balLamports !== null ? fmt.units(balLamports, 9, { maxFrac: 9 }) : '—';
      content.innerHTML = `
        <div class="wall is-part">
          <section class="pane col-1-13">
            <div class="between" style="margin-bottom:16px">
              <a class="tiny" href="/explorer">← Explorer</a>
              <div class="row">${data.isExecutable ? '<span class="badge badge-violet">Program</span>' : '<span class="badge badge-neutral">Account</span>'}${copyPill(addr, { short: true, mono: true })}</div>
            </div>
            <p class="label">Address</p>
            <h1 class="mono" style="font-size:clamp(20px,2.8vw,32px);margin:10px 0 4px;overflow-wrap:anywhere">${escapeHtml(addr)}</h1>
          </section>
        </div>
        <div class="wall is-part">
          <div class="pane is-black fact span-6">
            <p class="n">${escapeHtml(balEdge)} PQSOL</p>
            <p class="fact-label">Native $PQSOL balance</p>
            <p class="fact-sub">${balLamports !== null ? `${fmt.num(balLamports.toString())} lamports` : 'PQSOL native gas'}</p>
          </div>
          <div class="pane fact span-6">
            <p class="fact-label">Owner</p>
            <p class="fact-sub" style="font-size:15px;overflow-wrap:anywhere;margin-top:8px">${data.owner ? `<a href="${addressLink(data.owner)}">${escapeHtml(fmt.shortAddr(data.owner, 8, 8))}</a>` : '—'}</p>
            <p class="fact-sub">${data.isExecutable ? 'Executable program account' : 'Account owner program'}</p>
          </div>
        </div>
        <div class="wall is-part">
          <section class="pane col-1-7">
            <div class="card-head"><h2>SPL tokens</h2><span class="badge badge-neutral">${tokens.length}</span></div>
            ${
              tokens.length
                ? `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Token</th><th class="num">Balance</th></tr></thead><tbody>${tokens
                    .map((t) => `<tr><td><a href="${addressLink(t.mint)}" class="mono tiny">${escapeHtml(t.symbol || `${t.mint.slice(0, 6)}…${t.mint.slice(-6)}`)}</a></td><td class="num">${escapeHtml(t.balanceText)}</td></tr>`)
                    .join('')}</tbody></table></div>`
                : '<div class="empty">No SPL token balances.</div>'
            }
          </section>
          <section class="pane col-7-13">
            <div class="card-head"><h2>Transaction history</h2><span class="badge badge-neutral">${sigs.length}</span></div>
            ${
              sigs.length
                ? `<div class="activity-list">${sigs
                    .slice(0, 25)
                    .map((item) => {
                      const sig = sigOf(item);
                      if (!sig) return '';
                      const st = statusBits(item);
                      const isPq = Boolean(item.isPostQuantum) || isV2TxId(sig);
                      return `<div class="activity-item"><a href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 10, 10))}</a><span class="row">${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : ''}<span class="badge ${st.failed ? 'badge-danger' : 'badge-neutral'}">${st.failed ? 'Failed' : item.slot !== undefined ? `Slot ${fmt.slot(item.slot)}` : 'Tx'}</span></span></div>`;
                    })
                    .join('')}</div>`
                : '<div class="empty">No transactions found.</div>'
            }
          </section>
        </div>`;
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.status === 404 ? 'Address not found.' : err?.message || 'Could not load address.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  function clearTimer() {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  async function renderRoute() {
    const route = parseRoute();
    $('explorerSearchError').hidden = true;
    if (route.view === 'tx') {
      $('explorerSearchInput').value = route.value;
      await renderTx(route.value);
    } else if (route.view === 'address') {
      $('explorerSearchInput').value = route.value;
      await renderAddress(route.value);
    } else {
      $('explorerSearchInput').value = '';
      document.title = 'Explorer · PQSOL';
      await renderHome();
    }
  }
  $('explorerSearchForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $('explorerSearchInput').value.trim();
    const errEl = $('explorerSearchError');
    errEl.hidden = true;
    if (!value) {
      errEl.hidden = false;
      errEl.textContent = 'Enter a transaction signature or address.';
      return;
    }
    if (isValidSignature(value)) {
      navigate(`/explorer/tx/${encodeURIComponent(value)}`);
    } else if (isValidAddress(value)) {
      navigate(`/explorer/address/${encodeURIComponent(value)}`);
    } else {
      errEl.hidden = false;
      errEl.textContent = 'That does not look like a valid Solana signature, ML-DSA-44 V2 tx ID or address.';
    }
  });
  window.addEventListener('popstate', () => renderRoute());
  renderRoute();
})();
