/* Built-in explorer: /explorer, /explorer/tx/:sig, /explorer/address/:addr. */
(() => {
  const Edge = window.Edge;
  const { apiGet, rpcCall, rpcUrl, fmt, escapeHtml, copyPill, addressLink, txLink, isValidAddress, isValidSignature, isV2TxId } = Edge;
  const $ = (id) => document.getElementById(id);
  const content = $('explorerContent');
  let refreshTimer = null;
  let currentToken = 0;
  let activeBlockStrip = null;

  function destroyBlockStrip() {
    if (activeBlockStrip) {
      try { activeBlockStrip.destroy(); } catch {}
      activeBlockStrip = null;
    }
  }

  function parseRoute() {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    let m = /^\/explorer\/block\/(\d{1,12})$/.exec(path);
    if (m) return { view: 'block', value: m[1] };
    m = /^\/explorer\/tx\/([^/]+)$/.exec(path);
    if (m) return { view: 'tx', value: safeDecode(m[1]) };
    m = /^\/explorer\/address\/([^/]+)$/.exec(path);
    if (m) return { view: 'address', value: safeDecode(m[1]) };
    const params = new URLSearchParams(location.search);
    if (params.get('block') && /^\d{1,12}$/.test(params.get('block').trim())) return { view: 'block', value: params.get('block').trim() };
    if (params.get('tx')) return { view: 'tx', value: params.get('tx').trim() };
    if (params.get('address')) return { view: 'address', value: params.get('address').trim() };
    return { view: 'home', value: '' };
  }
  function blockLink(slot) {
    return `/explorer/block/${encodeURIComponent(slot)}`;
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
    destroyBlockStrip();
    const token = ++currentToken;
    const load = async (initial = false) => {
      try {
        const data = await apiGet('/api/explorer/recent');
        if (token !== currentToken) return;
        const blocks = normalizeList(data?.recentBlocks, ['slot']);
        const showHeight = blocks.some((block) => block.blockHeight != null);
        const txs = normalizeList(data?.recentTransactions, ['signature']);
        if (initial || !$('explorerBlockStrip') || !$('explorerHomePanels')) {
          destroyBlockStrip();
          content.innerHTML = `<div id="explorerBlockStrip"></div><div id="explorerHomePanels"></div>`;
          const stripHost = $('explorerBlockStrip');
          if (stripHost && typeof Edge.mountBlockStrip === 'function') {
            activeBlockStrip = Edge.mountBlockStrip(stripHost, { title: 'Live Agave 5 block stream', keep: 12 });
          }
        }
        const panels = $('explorerHomePanels');
        if (!panels) return;
        panels.innerHTML = `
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
                        return `<tr><td class="mono"><a href="${blockLink(b.slot)}">${fmt.slot(b.slot)}</a></td><td class="num">${value}</td><td class="num">${fmt.num(b.txCount ?? b.transactions ?? b.transactionCount ?? 0)}</td><td>${b.blockTime || b.time ? fmt.timeAgo(b.blockTime || b.time) : '—'}</td></tr>`;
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
                        return `<tr><td><a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 8, 8))}</a>${isPq ? ' <span class="badge badge-pq">V2</span>' : ''}</td><td><span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></td><td class="num">${t.slot != null ? `<a class="mono" href="${blockLink(t.slot)}">${fmt.slot(t.slot)}</a>` : '—'}</td><td>${t.blockTime || t.time || t.timestamp ? fmt.timeAgo(t.blockTime || t.time || t.timestamp) : '—'}</td></tr>`;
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
          destroyBlockStrip();
          content.innerHTML = errorPane(
            `${escapeHtml(err?.message || 'Explorer feed unavailable.')}<div class="actions"><button type="button" class="button btn-sm" id="explorerRetry">Retry</button></div>`
          );
        }
        const btn = $('explorerRetry');
        if (btn) btn.addEventListener('click', () => load(true));
      }
    };
    await load(true);
    if (token === currentToken) refreshTimer = setInterval(() => { if (!document.hidden) load(false); }, 5000);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function parseV2WireTransaction(raw) {
    const pq = window.EdgePQ;
    if (!pq || !raw || raw.length < 44 || raw[0] !== pq.V2_PREFIX) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const numReqSig = raw[1];
    const configMask = view.getUint32(4, true);
    const numIx = raw[40];
    const numKeys = raw[41];
    let off = 42 + numKeys * 32;
    let bits = configMask >>> 0;
    let cfgCount = 0;
    while (bits) { cfgCount += bits & 1; bits >>>= 1; }
    off += cfgCount * 4;
    if (off + numIx * 4 > raw.length) return null;
    const headers = [];
    for (let i = 0; i < numIx; i += 1) {
      headers.push({ nAcct: raw[off + 1], dataLen: view.getUint16(off + 2, true) });
      off += 4;
    }
    for (const h of headers) off += h.nAcct + h.dataLen;
    if (off > raw.length) return null;
    const messageBytes = raw.subarray(0, off);
    const signers = [];
    let sOff = off;
    for (let i = 0; i < numReqSig; i += 1) {
      if (sOff >= raw.length) return null;
      const address = pq.base58Encode(raw.subarray(42 + i * 32, 42 + (i + 1) * 32));
      const scheme = raw[sOff++];
      if (scheme === pq.SCHEME_ML_DSA_44) {
        if (sOff + 1 + pq.ML_DSA_44_PUBLIC_KEY_BYTES + pq.ML_DSA_44_SIGNATURE_BYTES > raw.length) return null;
        const bump = raw[sOff++];
        const publicKey = raw.subarray(sOff, sOff + pq.ML_DSA_44_PUBLIC_KEY_BYTES);
        sOff += pq.ML_DSA_44_PUBLIC_KEY_BYTES;
        const signature = raw.subarray(sOff, sOff + pq.ML_DSA_44_SIGNATURE_BYTES);
        sOff += pq.ML_DSA_44_SIGNATURE_BYTES;
        signers.push({ scheme: 'ml-dsa-44', address, bump, publicKey, signature });
      } else {
        if (sOff + pq.ED25519_SIGNATURE_BYTES > raw.length) return null;
        const signature = raw.subarray(sOff, sOff + pq.ED25519_SIGNATURE_BYTES);
        sOff += pq.ED25519_SIGNATURE_BYTES;
        signers.push({ scheme: 'ed25519', address, signature });
      }
    }
    if (sOff !== raw.length) return null;
    return { totalBytes: raw.length, messageBytes, signers, numIx, numKeys };
  }

  function byteCellClass(v) {
    if (v === 0) return 'is-zero';
    if (v < 86) return 'is-low';
    if (v < 171) return 'is-mid';
    return 'is-high';
  }

  async function mountPqWireVerifier(sig, token, txSummary) {
    const host = $('txPqVerifier');
    const pq = window.EdgePQ;
    if (!host || !pq || typeof rpcCall !== 'function') return;
    const rpc = typeof rpcUrl === 'function' ? rpcUrl() : 'https://pqsol.xyz/rpc';
    const curlCmd = `curl -s ${rpc} -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":["${sig}",{"encoding":"base64","maxSupportedTransactionVersion":2,"commitment":"finalized"}]}'`;
    try {
      let tx = null;
      try {
        tx = await rpcCall('getTransaction', [sig, { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'finalized' }]);
        if (!tx) tx = await rpcCall('getTransaction', [sig, { encoding: 'base64', maxSupportedTransactionVersion: 2, commitment: 'confirmed' }]);
      } catch {}
      if (token !== currentToken) return;
      const fromArchive = !(tx?.transaction?.[0]) && typeof txSummary?.wireBase64 === 'string' && txSummary.wireBase64.length > 0;
      const b64 = tx?.transaction?.[0] || (fromArchive ? txSummary.wireBase64 : null);
      if (!b64 || typeof b64 !== 'string') {
        host.innerHTML = `<div class="tx-pq-box"><div class="tx-pq-head"><div><p class="label">Client-side wire verification</p><h2>Raw wire bytes unavailable</h2></div></div><div class="pq-curl"><code>${escapeHtml(curlCmd)}</code><button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button></div></div>`;
        return;
      }
      const raw = base64ToBytes(b64);
      const parsed = parseV2WireTransaction(raw);
      const mlSigner = parsed?.signers?.find((s) => s.scheme === 'ml-dsa-44');
      if (!parsed || !mlSigner) {
        host.innerHTML = `<div class="tx-pq-box"><div class="tx-pq-head"><div><p class="label">Client-side wire verification</p><h2>${parsed ? `${fmt.num(parsed.totalBytes)} B wire payload` : 'Non-V2 wire format'}</h2></div></div><div class="pq-curl"><code>${escapeHtml(curlCmd)}</code><button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button></div></div>`;
        return;
      }

      const sourceLabel = fromArchive ? 'ARCHIVED WIRE BYTES (PERMANENT PROOF)' : 'LIVE RPC WIRE BYTES';
      const extractedLabel = fromArchive ? '2,420 B from permanent V2 archive' : '2,420 B extracted from RPC';
      const computedTxid = pq.computeV2TxId(parsed.messageBytes);
      const txidMatch = computedTxid === sig;
      const originalSig = new Uint8Array(mlSigner.signature);
      const FLIP_BYTE = 1337;
      let flipped = false;

      function runVerify(sigBytes) {
        const t0 = performance.now();
        const ok = pq.verifyMlDsa44({
          signature: sigBytes,
          message: parsed.messageBytes,
          publicKey: mlSigner.publicKey,
          address: mlSigner.address,
          bump: mlSigner.bump,
        });
        return { ok, ms: performance.now() - t0 };
      }

      const initial = runVerify(originalSig);
      host.innerHTML = `<div class="tx-pq-box">
        <div class="tx-pq-head">
          <div>
            <p class="label">Independent browser verification · FIPS-204 ML-DSA-44 · SIMD-0759</p>
            <h2>${fromArchive ? 'Archived Transaction V2 wire proof' : 'Live on-chain Transaction V2 wire proof'}</h2>
          </div>
          <div class="pq-actions">
            <button type="button" class="button" id="txPqFlipBtn">Flip 1 bit (tamper test)</button>
          </div>
        </div>
        <div class="pq-verdict ${initial.ok && txidMatch ? 'is-ok' : 'is-bad'}" id="txPqVerdict" role="status">
          <span>${initial.ok && txidMatch ? `VERIFIED LOCALLY FROM ${sourceLabel} (FIPS-204)` : 'VERIFICATION FAILED'}</span>
          <span class="pq-verdict-ms">verify ${initial.ms.toFixed(2)} ms</span>
        </div>
        <div class="tx-pq-body">
          <div class="tx-pq-col">
            <div class="pq-card-head"><span class="badge badge-pq">On-chain ML-DSA-44 signature</span><span class="pq-size">${extractedLabel}</span></div>
            <div class="pq-cells" id="txPqCells" role="img" aria-label="2,420-byte on-chain ML-DSA-44 signature byte map"></div>
          </div>
          <div class="tx-pq-col">
            <div class="tx-pq-checks">
              <div class="tx-pq-check"><span>Wire prefix</span><b class="ok">0x82 (V2)</b></div>
              <div class="tx-pq-check"><span>BLAKE3 V2 tx ID</span><b class="${txidMatch ? 'ok' : 'bad'}">${txidMatch ? 'MATCH' : 'MISMATCH'}</b></div>
              <div class="tx-pq-check"><span>FIPS-204 + PDA binding</span><b id="txPqSigCheck" class="${initial.ok ? 'ok' : 'bad'}">${initial.ok ? `VALID (${initial.ms.toFixed(2)} ms)` : 'INVALID'}</b></div>
            </div>
            <dl class="pq-stats" style="margin-top:0">
              <div><dt>Total wire size</dt><dd>${fmt.num(parsed.totalBytes)} B</dd></div>
              <div><dt>V2 message</dt><dd>${fmt.num(parsed.messageBytes.length)} B</dd></div>
              <div><dt>Public key</dt><dd>${fmt.num(mlSigner.publicKey.length)} B (bump ${mlSigner.bump})</dd></div>
              <div><dt>Signature</dt><dd>${fmt.num(mlSigner.signature.length)} B</dd></div>
            </dl>
          </div>
        </div>
        <div class="pq-curl">
          <code>${escapeHtml(curlCmd)}</code>
          <button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button>
        </div>
      </div>`;

      const cellsMap = $('txPqCells');
      cellsMap?.addEventListener('animationend', (event) => {
        const cell = event.target;
        if (cell instanceof HTMLElement && cell.classList.contains('is-sweep')) cell.classList.remove('is-sweep');
      });

      const renderCells = (sigBytes) => {
        const map = $('txPqCells');
        if (!map) return;
        const frag = document.createDocumentFragment();
        for (let i = 0; i < sigBytes.length; i += 1) {
          const el = document.createElement('span');
          const isTamperedByte = flipped && i === FLIP_BYTE;
          el.className = `pq-cell ${byteCellClass(sigBytes[i])}${isTamperedByte ? ' is-flipped' : ''}${isTamperedByte ? ' is-tamper-flash' : flipped ? '' : ' is-sweep'}`;
          el.style.setProperty('--sweep-delay', `${(i % 55) * 9}ms`);
          frag.appendChild(el);
        }
        map.replaceChildren(frag);
      };

      renderCells(originalSig);
      const flipBtn = $('txPqFlipBtn');
      if (flipBtn) {
        flipBtn.addEventListener('click', () => {
          flipped = !flipped;
          const testSig = new Uint8Array(originalSig);
          if (flipped) testSig[FLIP_BYTE] ^= 1;
          const res = runVerify(testSig);
          const v = $('txPqVerdict');
          const c = $('txPqSigCheck');
          if (v) {
            v.className = `pq-verdict ${res.ok ? 'is-ok' : 'is-bad'}`;
            v.innerHTML = res.ok
              ? `<span>VERIFIED LOCALLY FROM ${sourceLabel} (FIPS-204)</span><span class="pq-verdict-ms">verify ${res.ms.toFixed(2)} ms</span>`
              : `<span>REJECTED — 1 bit flipped at byte #${FLIP_BYTE} of live on-chain signature</span><span class="pq-verdict-ms">verify ${res.ms.toFixed(2)} ms</span>`;
          }
          if (c) {
            c.className = res.ok ? 'ok' : 'bad';
            c.textContent = res.ok ? `VALID (${res.ms.toFixed(2)} ms)` : `REJECTED (${res.ms.toFixed(2)} ms)`;
          }
          flipBtn.textContent = flipped ? 'Restore original signature' : 'Flip 1 bit (tamper test)';
          renderCells(testSig);
        });
      }
    } catch {
      if (token !== currentToken) return;
      host.innerHTML = `<div class="tx-pq-box"><div class="pq-curl"><code>${escapeHtml(curlCmd)}</code><button type="button" class="button" data-copy="${escapeHtml(curlCmd)}">Copy curl</button></div></div>`;
    }
  }

  async function renderTx(sig) {
    clearTimer();
    destroyBlockStrip();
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
      const txIdLabel = isV2TxId(sig) ? 'V2 Transaction ID' : 'Signature';
      const accounts = (Array.isArray(data.accounts) ? data.accounts : Array.isArray(data.accountKeys) ? data.accountKeys : []).map((a) => (typeof a === 'string' ? a : a.pubkey || a.address || a.publicKey || '')).filter(Boolean);
      const signers = (Array.isArray(data.signers) ? data.signers : []).map((s) => (typeof s === 'string' ? s : s.pubkey || s.address || s.publicKey || '')).filter(Boolean);
      const pre = data.preBalances || data.preEdgeBalances || data.preLamports || data.meta?.preBalances || null;
      const post = data.postBalances || data.postEdgeBalances || data.postLamports || data.meta?.postBalances || null;
      const fee = data.fee ?? data.meta?.fee;
      const cu = data.computeUnitsConsumed ?? data.meta?.computeUnitsConsumed ?? null;
      const logs = data.logs || data.logMessages || data.meta?.logMessages || [];
      const instructions = Array.isArray(data.instructions) ? data.instructions : data.transaction?.message?.instructions || [];
      const progIds = [...new Set(instructions.map((ix) => (typeof ix === 'object' && ix ? String(ix.programId || ix.program || '') : '')).filter(Boolean))];
      const tsRaw = data.blockTime || data.time;
      const tsSec = typeof tsRaw === 'number' && tsRaw > 0 ? (tsRaw > 1e12 ? Math.floor(tsRaw / 1000) : tsRaw) : null;
      const tsViews = tsSec
        ? [
            `${fmt.timeAgo(tsSec)}  |  ${new Date(tsSec * 1000).toISOString().replace('T', ' ').replace('.000Z', ' +UTC')}`,
            `${fmt.time(tsSec)} (Local)`,
            `Unix ${tsSec}`,
          ]
        : ['—'];

      const instructionHtml = instructions.length
        ? instructions
            .map((ix, i) => {
              if (typeof ix === 'string') return `<div class="panel" style="margin-bottom:8px"><p class="label">Instruction #${i + 1}</p><pre class="log-view" style="margin-top:8px;max-height:none">${escapeHtml(ix)}</pre></div>`;
              const pid = String(ix.programId || ix.program || '');
              return `<div class="panel" style="margin-bottom:8px"><p class="label">Instruction #${i + 1}${pid ? ` · ${escapeHtml(programLabel(pid))}` : ''}</p><pre class="log-view" style="margin-top:8px;max-height:none">${escapeHtml(JSON.stringify(ix, null, 2))}</pre></div>`;
            })
            .join('')
        : '<div class="sol-empty-bar"><span>No decoded instructions recorded.</span></div>';

      let balanceCount = 0;
      let balancesHtml = '<div class="sol-empty-bar"><span>No balance changes recorded.</span></div>';
      if (Array.isArray(pre) && Array.isArray(post) && accounts.length) {
        const n = Math.min(accounts.length, pre.length, post.length);
        balanceCount = n;
        balancesHtml = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Account</th><th class="num">Pre (PQSOL)</th><th class="num">Post (PQSOL)</th><th class="num">Change</th></tr></thead><tbody>${Array.from(
          { length: n },
          (_, i) => {
            const d = BigInt(post[i] ?? 0) - BigInt(pre[i] ?? 0);
            return `<tr><td><a href="${addressLink(accounts[i])}" class="mono tiny">${escapeHtml(programLabel(accounts[i]) === fmt.shortAddr(accounts[i], 6, 6) ? fmt.shortAddr(accounts[i], 8, 8) : `${programLabel(accounts[i])} (${fmt.shortAddr(accounts[i], 4, 4)})`)}</a></td><td class="num mono tiny">${fmt.lamports(pre[i], { maxFrac: 6 })}</td><td class="num mono tiny">${fmt.lamports(post[i], { maxFrac: 6 })}</td><td class="num mono tiny ${d > 0n ? 'success-text' : d < 0n ? 'error-text' : ''}">${d > 0n ? '+' : ''}${fmt.lamports(d, { maxFrac: 6 })}</td></tr>`;
          }
        ).join('')}</tbody></table></div>`;
      }

      const progChips = progIds.length
        ? progIds.map((p) => `<a class="sol-prog-chip" href="${addressLink(p)}">${escapeHtml(programLabel(p))}</a>`).join('')
        : '<span class="muted">—</span>';

      content.innerHTML = `
        <div class="sol-split">
          <section class="sol-sheet" aria-label="Transaction overview">
            <div class="sol-sheet-head">
              <h2>Overview</h2>
              <div class="row">${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : '<span class="badge badge-neutral">Legacy · Ed25519</span>'}<span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></div>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3 6 21M18 3l-4 18M3 9h19M2 15h19"/></svg>${txIdLabel}</dt>
                <dd><span class="sol-hash">${escapeHtml(sig)}</span>${copyIconBtn(sig, `Copy ${txIdLabel}`)}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10"/></svg>Block</dt>
                <dd>${data.slot != null ? `<a class="mono" href="${blockLink(data.slot)}">#${fmt.slot(data.slot)}</a>` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Timestamp</dt>
                <dd>${tsSec ? `<button type="button" class="sol-ts-btn" id="txTsToggle" data-ts-idx="0">${escapeHtml(tsViews[0])}</button>` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="9"/></svg>Result</dt>
                <dd><span class="sol-pill ${st.failed ? 'is-err' : 'is-ok'}">${escapeHtml(st.label)}</span><span class="sol-pill ${isPq ? 'is-pq' : ''}">${isPq ? 'Transaction V2 (0x82)' : 'Legacy / V0'}</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>Fee</dt>
                <dd class="mono">${fee !== undefined ? `${fmt.lamports(fee, { maxFrac: 9 })} PQSOL <span class="muted tiny">(${fmt.num(fee)} lamports)</span>` : '—'}</dd>
              </div>
            </dl>
          </section>

          <section class="sol-sheet" aria-label="Transaction summary">
            <div class="sol-sheet-head">
              <h2>Summary</h2>
              <span class="mono tiny muted">${instructions.length} ${instructions.length === 1 ? 'instruction' : 'instructions'}</span>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>Signer</dt>
                <dd>${signers.length ? signers.map((s) => `<a class="sol-hash" href="${addressLink(s)}">${escapeHtml(s)}</a>${copyIconBtn(s, 'Copy signer address')}`).join('') : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16"/><path d="M9 9h6v6H9z"/></svg>Programs</dt>
                <dd>${progChips}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>Accounts</dt>
                <dd><span class="sol-pill">${accounts.length} involved</span><span class="sol-pill">${balanceCount} balance entries</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/></svg>Compute / Wire</dt>
                <dd class="mono tiny">${cu != null ? `${fmt.num(cu)} CU` : isPq ? 'Native Agave 5 sigverify' : '—'}${data.wireBytes ? ` · ${fmt.num(data.wireBytes)} B wire` : ''}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>Logs</dt>
                <dd class="mono tiny muted">${logs.length} ${logs.length === 1 ? 'log line' : 'log lines'}</dd>
              </div>
            </dl>
          </section>
        </div>
        ${isPq ? '<section class="sol-sheet" id="txPqVerifier"><div class="loading" style="padding:20px">Fetching raw Transaction V2 wire bytes from RPC and verifying ML-DSA-44 locally…</div></section>' : ''}
        <section class="sol-sheet" aria-label="Transaction details tabs">
          <div class="sol-tabs-bar">
            <div class="sol-tabs" role="tablist" id="txTabs">
              <button type="button" class="sol-tab" role="tab" data-tx-tab="ix" aria-selected="true">Instructions <span class="sol-tab-count">${instructions.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-tx-tab="bal" aria-selected="false">Balance Changes <span class="sol-tab-count">${balanceCount}</span></button>
              <button type="button" class="sol-tab" role="tab" data-tx-tab="logs" aria-selected="false">Logs <span class="sol-tab-count">${logs.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-tx-tab="raw" aria-selected="false">Raw JSON</button>
            </div>
          </div>
          <div class="sol-tab-body" id="txTabPanel"></div>
        </section>`;

      const tsBtn = $('txTsToggle');
      if (tsBtn && tsViews.length > 1) {
        tsBtn.addEventListener('click', () => {
          const next = (Number(tsBtn.dataset.tsIdx || 0) + 1) % tsViews.length;
          tsBtn.dataset.tsIdx = String(next);
          tsBtn.textContent = tsViews[next];
        });
      }
      const panel = $('txTabPanel');
      const renderTxTab = (tab) => {
        if (!panel) return;
        if (tab === 'ix') panel.innerHTML = instructionHtml;
        else if (tab === 'bal') panel.innerHTML = balancesHtml;
        else if (tab === 'logs') panel.innerHTML = logs.length ? `<pre class="log-view">${escapeHtml(logs.map((l) => String(l)).join('\n'))}</pre>` : '<div class="sol-empty-bar"><span>No program logs recorded.</span></div>';
        else panel.innerHTML = `<pre class="log-view" style="max-height:460px">${escapeHtml(JSON.stringify(data, null, 2))}</pre>`;
      };
      $('txTabs')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-tx-tab]');
        if (!btn) return;
        $('txTabs').querySelectorAll('[data-tx-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
        renderTxTab(btn.dataset.txTab);
      });
      renderTxTab('ix');
      if (isPq) mountPqWireVerifier(sig, token, data);
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.status === 404 ? 'Transaction not found.' : err?.message || 'Could not load transaction.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  const KNOWN_PROGRAMS = Object.freeze({
    '11111111111111111111111111111111': 'System Program',
    TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'SPL Token',
    ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token',
    ComputeBudget111111111111111111111111111111: 'Compute Budget',
    MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'Memo Program',
    '6e4pHYPEBzLAv9YWZkB4imSZMtm4UReVnZmfT4QAvetS': 'edge-escrow (Cadence)',
    Vote111111111111111111111111111111111111111: 'Vote Program',
  });

  function programLabel(id) {
    const s = String(id || '');
    return KNOWN_PROGRAMS[s] || fmt.shortAddr(s, 6, 6);
  }

  function copyIconBtn(value, label) {
    return `<button type="button" class="sol-copy-icon" data-copy="${escapeHtml(value)}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg></button>`;
  }

  async function renderBlock(slotStr) {
    clearTimer();
    destroyBlockStrip();
    const token = ++currentToken;
    if (!/^\d{1,12}$/.test(String(slotStr || ''))) {
      content.innerHTML = errorPane('Invalid slot number. <a href="/explorer">Back to explorer</a>');
      return;
    }
    const slotNum = Number(slotStr);
    content.innerHTML = loadingPane(`Loading block #${fmt.slot(slotNum)}…`);
    try {
      const data = await apiGet(`/api/explorer/block/${encodeURIComponent(slotStr)}`);
      if (token !== currentToken) return;
      document.title = `Block ${fmt.slot(data.slot)} · PQSOL Explorer`;
      const txs = Array.isArray(data.transactions) ? data.transactions : [];
      const rewards = Array.isArray(data.rewards) ? data.rewards : [];
      const programs = Array.isArray(data.programs) ? data.programs : [];
      const activeSlots = Array.isArray(data.activeSlots) ? data.activeSlots : [];
      const prevSlot = data.parentSlot != null ? Number(data.parentSlot) : slotNum > 0 ? slotNum - 1 : null;
      const nextSlot = slotNum + 1;
      const totalTx = Number(data.transactionCount ?? txs.length);
      const okCount = Number(data.successCount ?? txs.filter((t) => t.status !== 'failed' && !t.err).length);
      const failCount = Number(data.failedCount ?? Math.max(0, totalTx - okCount));
      const v2Count = Number(data.v2Count ?? txs.filter((t) => t.isPostQuantum || isV2TxId(t.signature)).length);
      const totalFee = data.totalFeeLamports ?? 0;
      const totalReward = data.totalRewardLamports ?? 0;
      const totalCu = Number(data.totalComputeUnits ?? 0);
      const maxBlockCu = 48_000_000;
      const cuPct = Math.min(100, (totalCu / maxBlockCu) * 100);
      const slotsPerEpoch = Number(data.slotsPerEpoch || 8192);
      const epochPct = data.slotInEpoch != null ? Math.min(100, (Number(data.slotInEpoch) / slotsPerEpoch) * 100) : 0;

      const statePill = data.future
        ? '<span class="badge badge-warn">Not produced yet</span>'
        : data.pruned
          ? '<span class="badge badge-neutral">Pruned from hot ledger</span>'
          : data.skipped
            ? '<span class="badge badge-neutral">Skipped slot</span>'
            : '<span class="badge badge-soft-mint">Finalized</span>';

      const tsSec = typeof data.blockTime === 'number' ? data.blockTime : null;
      const tsViews = tsSec
        ? [
            `${fmt.timeAgo(tsSec)}  |  ${new Date(tsSec * 1000).toISOString().replace('T', ' ').replace('.000Z', ' +UTC')}`,
            `${fmt.time(tsSec)} (Local)`,
            `Unix ${tsSec}`,
          ]
        : ['—'];

      const jumpHtml = activeSlots.length
        ? `<div class="sol-empty-jumps"><span class="mono tiny">Recent blocks with txs:</span>${activeSlots
            .map((a) => `<a class="sol-jump-link" href="${blockLink(a.slot)}">#${fmt.slot(a.slot)}<span>${a.count} ${a.v2 ? 'V2' : 'tx'}</span></a>`)
            .join('')}</div>`
        : '';

      const emptyMsg = data.future
        ? `Slot #${fmt.slot(slotNum)} has not been produced yet${data.currentSlot != null ? ` (head is #${fmt.slot(data.currentSlot)})` : ''}.`
        : data.pruned
          ? `Slot #${fmt.slot(slotNum)} has aged past the validator’s ~10,000-slot hot RocksDB window.`
          : data.skipped
            ? `No block produced at slot #${fmt.slot(slotNum)} (leader skipped).`
            : `No transactions in block #${fmt.slot(slotNum)} (200 ms empty slot).`;

      const emptyTxHtml = `<div class="sol-empty-bar"><span>${escapeHtml(emptyMsg)}</span>${jumpHtml}</div>`;

      const progChipsHtml = programs.length
        ? programs
            .slice(0, 6)
            .map((p) => `<a class="sol-prog-chip" href="${addressLink(p.programId)}">${escapeHtml(programLabel(p.programId))}<span>×${p.invocations}</span></a>`)
            .join('')
        : '<span class="muted">None</span>';

      content.innerHTML = `
        <div class="sol-split">
          <section class="sol-sheet" aria-label="Block overview">
            <div class="sol-sheet-head">
              <h2>Overview</h2>
              <div class="row">${statePill}${v2Count > 0 ? `<span class="badge badge-pq">${v2Count} V2 ML-DSA-44</span>` : ''}</div>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10"/></svg>Block</dt>
                <dd>
                  <span class="sol-block-num">${fmt.slot(data.slot)}</span>
                  <span class="sol-stepper" aria-label="Step adjacent blocks">
                    ${prevSlot !== null ? `<a href="${blockLink(prevSlot)}" title="Previous block #${fmt.slot(prevSlot)}">‹</a>` : ''}
                    <a href="${blockLink(nextSlot)}" title="Next block #${fmt.slot(nextSlot)}">›</a>
                  </span>
                  ${copyIconBtn(String(data.slot), `Copy block ${data.slot}`)}
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Timestamp</dt>
                <dd>${
                  tsSec
                    ? `<button type="button" class="sol-ts-btn" id="blkTsToggle" data-ts-idx="0" title="Click to switch UTC / Local / Unix">${escapeHtml(tsViews[0])}</button>`
                    : '<span class="muted">—</span>'
                }</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3 6 21M18 3l-4 18M3 9h19M2 15h19"/></svg>Block Hash</dt>
                <dd>${data.blockhash ? `<span class="sol-hash">${escapeHtml(data.blockhash)}</span>${copyIconBtn(data.blockhash, 'Copy block hash')}` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>Previous Hash</dt>
                <dd>${data.previousBlockhash ? `<span class="sol-hash">${escapeHtml(data.previousBlockhash)}</span>${copyIconBtn(data.previousBlockhash, 'Copy previous block hash')}` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>Leader</dt>
                <dd>${data.leader ? `<a class="sol-hash" href="${addressLink(data.leader)}">${escapeHtml(data.leader)}</a>${copyIconBtn(data.leader, 'Copy leader address')}` : '<span class="muted">Unavailable</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M9 10.5h4.5a1.5 1.5 0 0 1 0 3H9"/></svg>Reward</dt>
                <dd><span class="mono">${fmt.lamports(totalReward, { maxFrac: 9 })} PQSOL</span><span class="muted tiny">(${fmt.num(totalReward)} lamports · 0% inflation)</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>Epoch</dt>
                <dd class="sol-epoch-bar">
                  <span class="mono">Epoch ${data.epoch != null ? fmt.num(data.epoch) : '—'}</span>
                  <span class="sol-mini-track" aria-hidden="true"><i style="width:${epochPct.toFixed(1)}%"></i></span>
                  <span class="mono tiny muted">${data.slotInEpoch != null ? `${fmt.slot(data.slotInEpoch)} / ${fmt.slot(slotsPerEpoch)} (${epochPct.toFixed(1)}%)` : ''}</span>
                </dd>
              </div>
            </dl>
          </section>

          <section class="sol-sheet" aria-label="Block summary">
            <div class="sol-sheet-head">
              <h2>Summary</h2>
              <span class="mono tiny muted">Agave 5 · 200ms</span>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>Transactions</dt>
                <dd>
                  <span class="sol-pill">Total ${fmt.num(totalTx)}</span>
                  <span class="sol-pill is-ok">Success ${fmt.num(okCount)}</span>
                  <span class="sol-pill${failCount > 0 ? ' is-err' : ''}">Failed ${fmt.num(failCount)}</span>
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/></svg>Post-Quantum</dt>
                <dd>
                  <span class="sol-pill is-pq">V2 ML-DSA-44 ${fmt.num(v2Count)}</span>
                  <span class="mono tiny muted">${totalTx ? `${Math.round((v2Count / totalTx) * 100)}% of block` : 'SIMD-0759 active'}</span>
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>Total Fees</dt>
                <dd><span class="mono">${fmt.lamports(totalFee, { maxFrac: 9 })} PQSOL</span><span class="muted tiny">(${fmt.num(totalFee)} lamports)</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16"/><path d="M9 9h6v6H9z"/></svg>Compute Units</dt>
                <dd class="sol-epoch-bar">
                  <span class="mono">${fmt.num(totalCu)}</span>
                  <span class="sol-mini-track" aria-hidden="true"><i style="width:${Math.max(totalCu > 0 ? 2 : 0, cuPct).toFixed(1)}%"></i></span>
                  <span class="mono tiny muted">/ 48M CU (${cuPct.toFixed(2)}%)</span>
                </dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>Parent Slot</dt>
                <dd>${data.parentSlot != null ? `<a class="mono" href="${blockLink(data.parentSlot)}">#${fmt.slot(data.parentSlot)}</a>` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8"/></svg>Block Height</dt>
                <dd class="mono">${data.blockHeight != null ? fmt.slot(data.blockHeight) : '—'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>Programs</dt>
                <dd>${progChipsHtml}</dd>
              </div>
            </dl>
          </section>
        </div>

        <section class="sol-sheet" aria-label="Block activity">
          <div class="sol-tabs-bar">
            <div class="sol-tabs" role="tablist" aria-label="Block activity tabs" id="blkTabs">
              <button type="button" class="sol-tab" role="tab" data-blk-tab="txs" aria-selected="true">Transactions <span class="sol-tab-count">${txs.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-blk-tab="rewards" aria-selected="false">Rewards <span class="sol-tab-count">${rewards.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-blk-tab="programs" aria-selected="false">Programs <span class="sol-tab-count">${programs.length}</span></button>
            </div>
            <div class="sol-filters" id="blkTxFilters" role="group" aria-label="Filter block transactions">
              <button type="button" class="sol-filter" data-tx-filter="all" aria-pressed="true">All (${txs.length})</button>
              <button type="button" class="sol-filter" data-tx-filter="ok" aria-pressed="false">Success (${okCount})</button>
              <button type="button" class="sol-filter" data-tx-filter="failed" aria-pressed="false">Failed (${failCount})</button>
              <button type="button" class="sol-filter" data-tx-filter="v2" aria-pressed="false">V2 ML-DSA-44 (${v2Count})</button>
            </div>
          </div>
          <div class="sol-tab-body" id="blkTabPanel"></div>
        </section>`;

      let activeTab = 'txs';
      let activeFilter = 'all';

      function renderTabPanel() {
        const panel = $('blkTabPanel');
        const filterBar = $('blkTxFilters');
        if (!panel) return;
        if (filterBar) filterBar.hidden = activeTab !== 'txs';

        if (activeTab === 'txs') {
          const rows = txs.filter((t) => {
            const failed = t.status === 'failed' || Boolean(t.err);
            const isPq = Boolean(t.isPostQuantum) || isV2TxId(t.signature);
            if (activeFilter === 'ok') return !failed;
            if (activeFilter === 'failed') return failed;
            if (activeFilter === 'v2') return isPq;
            return true;
          });
          if (!rows.length) {
            panel.innerHTML = txs.length ? '<div class="empty">No transactions match this filter.</div>' : emptyTxHtml;
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Signature</th><th>Block</th><th>Instructions</th><th>By</th><th class="num">Compute</th><th class="num">Fee (PQSOL)</th></tr></thead><tbody>${rows
            .map((t) => {
              const sig = t.signature || '';
              const isPq = Boolean(t.isPostQuantum) || isV2TxId(sig);
              const failed = t.status === 'failed' || Boolean(t.err);
              const fee = t.feeLamports != null ? fmt.lamports(t.feeLamports, { maxFrac: 6 }) : '—';
              const cu = t.computeUnits != null ? `${fmt.num(t.computeUnits)} CU` : '—';
              const progs = Array.isArray(t.programs) && t.programs.length
                ? t.programs.slice(0, 2).map((p) => `<a class="sol-prog-chip" href="${addressLink(p)}">${escapeHtml(programLabel(p))}</a>`).join(' ')
                : t.instructionCount ? `<span class="mono tiny muted">${t.instructionCount} ix</span>` : '<span class="muted">—</span>';
              return `<tr>
                <td><i class="sol-status-dot${failed ? ' is-err' : ''}" title="${failed ? 'Failed' : 'Success'}"></i><a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 10, 10))}</a>${isPq ? ' <span class="badge badge-pq">V2</span>' : ''}</td>
                <td class="mono tiny">${fmt.slot(data.slot)}</td>
                <td>${progs}</td>
                <td>${t.signer ? `<a class="mono tiny" href="${addressLink(t.signer)}">${escapeHtml(fmt.shortAddr(t.signer, 6, 6))}</a>` : '—'}</td>
                <td class="num mono tiny">${escapeHtml(cu)}</td>
                <td class="num mono tiny">${escapeHtml(fee)}</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>`;
          return;
        }

        if (activeTab === 'rewards') {
          if (!rewards.length) {
            panel.innerHTML = '<div class="sol-empty-bar"><span>No validator rewards recorded in this slot. PQSOL runs with 0% inflation; fee rewards appear in blocks containing transactions.</span></div>';
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Recipient</th><th>Type</th><th class="num">Reward (PQSOL)</th><th class="num">Post balance</th></tr></thead><tbody>${rewards
            .map((r) => `<tr>
              <td>${r.pubkey ? `<a class="mono tiny" href="${addressLink(r.pubkey)}">${escapeHtml(fmt.shortAddr(r.pubkey, 8, 8))}</a>` : '—'}</td>
              <td><span class="badge badge-neutral">${escapeHtml(r.rewardType || 'Fee')}</span></td>
              <td class="num mono">${fmt.lamports(r.lamports, { maxFrac: 9 })}</td>
              <td class="num mono">${r.postBalance != null ? `${fmt.lamports(r.postBalance, { maxFrac: 4 })} PQSOL` : '—'}</td>
            </tr>`)
            .join('')}</tbody></table></div>`;
          return;
        }

        if (!programs.length) {
          panel.innerHTML = '<div class="sol-empty-bar"><span>No program invocations recorded in this block.</span></div>';
          return;
        }
        panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Program</th><th>Address</th><th class="num">Invocations</th></tr></thead><tbody>${programs
          .map((p) => `<tr>
            <td><strong>${escapeHtml(programLabel(p.programId))}</strong></td>
            <td><a class="mono tiny" href="${addressLink(p.programId)}">${escapeHtml(p.programId)}</a></td>
            <td class="num mono">${fmt.num(p.invocations)}</td>
          </tr>`)
          .join('')}</tbody></table></div>`;
      }

      const tsBtn = $('blkTsToggle');
      if (tsBtn && tsViews.length > 1) {
        tsBtn.addEventListener('click', () => {
          const next = (Number(tsBtn.dataset.tsIdx || 0) + 1) % tsViews.length;
          tsBtn.dataset.tsIdx = String(next);
          tsBtn.textContent = tsViews[next];
        });
      }
      $('blkTabs')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-blk-tab]');
        if (!btn) return;
        activeTab = btn.dataset.blkTab;
        $('blkTabs').querySelectorAll('[data-blk-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
        renderTabPanel();
      });
      $('blkTxFilters')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-tx-filter]');
        if (!btn) return;
        activeFilter = btn.dataset.txFilter;
        $('blkTxFilters').querySelectorAll('[data-tx-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        renderTabPanel();
      });
      renderTabPanel();
    } catch (err) {
      if (token !== currentToken) return;
      content.innerHTML = errorPane(`${escapeHtml(err?.message || 'Could not load block.')} <a href="/explorer">Back to explorer</a>`);
    }
  }

  async function renderAddress(addr) {
    clearTimer();
    destroyBlockStrip();
    const token = ++currentToken;
    if (!isValidAddress(addr)) {
      content.innerHTML = errorPane('Invalid address. <a href="/explorer">Back to explorer</a>');
      return;
    }
    content.innerHTML = loadingPane('Loading address…');
    try {
      const [data, reverse] = await Promise.all([
        apiGet(`/api/explorer/address/${encodeURIComponent(addr)}`),
        apiGet(`/api/names/reverse/${encodeURIComponent(addr)}`).catch(() => null),
      ]);
      if (token !== currentToken) return;
      document.title = `${fmt.shortAddr(addr)} · Explorer · PQSOL`;
      const tokens = Edge.extractTokens(data.tokens || []);
      const sigs = normalizeList(data.signatures, ['signature']);
      const balLamports = data.balanceLamports !== undefined ? Edge.toBigIntInteger(data.balanceLamports) : null;
      const balEdge = data.balanceEdge !== undefined ? fmt.edge(data.balanceEdge, { maxFrac: 9 }) : balLamports !== null ? fmt.units(balLamports, 9, { maxFrac: 9 }) : '—';
      const pqName = reverse && typeof reverse.fqdn === 'string' && reverse.fqdn ? reverse.fqdn : '';
      const pqNameBadge = pqName
        ? `<a class="badge badge-pq name-pill" href="/names?q=${encodeURIComponent(reverse.name || pqName)}" title="Forward-verified .pq name">${escapeHtml(pqName)}</a>`
        : '';
      const ownerLabel = data.owner ? programLabel(data.owner) : '—';
      const v2TxCount = sigs.filter((item) => Boolean(item.isPostQuantum) || isV2TxId(sigOf(item))).length;
      content.innerHTML = `
        <div class="sol-split">
          <section class="sol-sheet" aria-label="Account overview">
            <div class="sol-sheet-head">
              <h2>Overview</h2>
              <div class="row">${pqNameBadge}${data.isExecutable ? '<span class="badge badge-violet">Program</span>' : '<span class="badge badge-neutral">Account</span>'}</div>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>Address</dt>
                <dd><span class="sol-hash">${escapeHtml(addr)}</span>${copyIconBtn(addr, 'Copy address')}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M9 10.5h4.5a1.5 1.5 0 0 1 0 3H9"/></svg>$PQSOL Balance</dt>
                <dd><span class="sol-block-num">${escapeHtml(balEdge)} PQSOL</span><span class="mono tiny muted">${balLamports !== null ? `(${fmt.num(balLamports.toString())} lamports)` : ''}</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16"/><path d="M9 9h6v6H9z"/></svg>Owner</dt>
                <dd>${data.owner ? `<a class="sol-prog-chip" href="${addressLink(data.owner)}">${escapeHtml(ownerLabel)}</a>${ownerLabel !== fmt.shortAddr(data.owner, 6, 6) ? `<span class="mono tiny muted">${escapeHtml(fmt.shortAddr(data.owner, 6, 6))}</span>` : ''}` : '<span class="muted">—</span>'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/></svg>.pq Identity</dt>
                <dd>${pqName ? pqNameBadge : '<a class="tiny" href="/names">Claim a .pq name →</a>'}</dd>
              </div>
            </dl>
          </section>

          <section class="sol-sheet" aria-label="Account summary">
            <div class="sol-sheet-head">
              <h2>Summary</h2>
              <span class="mono tiny muted">${data.isExecutable ? 'SBPFv3 Executable' : 'Native PQSOL L1'}</span>
            </div>
            <dl class="sol-kv">
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>Transactions</dt>
                <dd><span class="sol-pill">Total ${sigs.length}</span>${v2TxCount ? `<span class="sol-pill is-pq">V2 ML-DSA-44 ${v2TxCount}</span>` : ''}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12h8M12 8v8"/></svg>SPL Tokens</dt>
                <dd><span class="sol-pill">${tokens.length} ${tokens.length === 1 ? 'token' : 'tokens'}</span></dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7z"/></svg>Executable</dt>
                <dd class="mono">${data.isExecutable ? 'Yes (program)' : 'No'}</dd>
              </div>
              <div class="sol-kv-row">
                <dt><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="9"/></svg>Known Label</dt>
                <dd class="mono tiny">${escapeHtml(KNOWN_PROGRAMS[addr] || (data.isExecutable ? 'On-chain Program' : 'Standard Account / PDA'))}</dd>
              </div>
            </dl>
          </section>
        </div>

        <section class="sol-sheet" aria-label="Account activity">
          <div class="sol-tabs-bar">
            <div class="sol-tabs" role="tablist" id="addrTabs">
              <button type="button" class="sol-tab" role="tab" data-addr-tab="txs" aria-selected="true">Transactions <span class="sol-tab-count">${sigs.length}</span></button>
              <button type="button" class="sol-tab" role="tab" data-addr-tab="tokens" aria-selected="false">SPL Tokens <span class="sol-tab-count">${tokens.length}</span></button>
            </div>
          </div>
          <div class="sol-tab-body" id="addrTabPanel"></div>
        </section>`;

      const panel = $('addrTabPanel');
      const renderAddrTab = (tab) => {
        if (!panel) return;
        if (tab === 'txs') {
          if (!sigs.length) {
            panel.innerHTML = '<div class="sol-empty-bar"><span>No transactions recorded for this address.</span></div>';
            return;
          }
          panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Signature / V2 Tx ID</th><th>Scheme</th><th>Result</th><th class="num">Block</th><th>Age</th></tr></thead><tbody>${sigs
            .slice(0, 30)
            .map((item) => {
              const sig = sigOf(item);
              if (!sig) return '';
              const st = statusBits(item);
              const isPq = Boolean(item.isPostQuantum) || isV2TxId(sig);
              const t = item.blockTime || item.time;
              return `<tr>
                <td><i class="sol-status-dot${st.failed ? ' is-err' : ''}"></i><a class="mono tiny" href="${txLink(sig)}">${escapeHtml(fmt.shortSig(sig, 12, 12))}</a></td>
                <td>${isPq ? '<span class="badge badge-pq">ML-DSA-44 · V2</span>' : '<span class="badge badge-neutral">Legacy</span>'}</td>
                <td><span class="badge ${st.failed ? 'badge-danger' : 'badge-soft-mint'}">${escapeHtml(st.label)}</span></td>
                <td class="num mono tiny">${item.slot !== undefined ? `<a href="${blockLink(item.slot)}">#${fmt.slot(item.slot)}</a>` : '—'}</td>
                <td class="tiny muted">${t ? fmt.timeAgo(t) : '—'}</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>`;
          return;
        }
        if (!tokens.length) {
          panel.innerHTML = '<div class="sol-empty-bar"><span>No SPL token balances held by this address.</span></div>';
          return;
        }
        panel.innerHTML = `<div class="table-wrap plain"><table class="table" style="min-width:0"><thead><tr><th>Token / Mint</th><th>Address</th><th class="num">Balance</th></tr></thead><tbody>${tokens
          .map((t) => `<tr>
            <td><strong>${escapeHtml(t.symbol || t.name || 'SPL Token')}</strong></td>
            <td><a href="${addressLink(t.mint)}" class="mono tiny">${escapeHtml(t.mint)}</a></td>
            <td class="num mono">${escapeHtml(t.balanceText)}</td>
          </tr>`)
          .join('')}</tbody></table></div>`;
      };
      $('addrTabs')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-addr-tab]');
        if (!btn) return;
        $('addrTabs').querySelectorAll('[data-addr-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
        renderAddrTab(btn.dataset.addrTab);
      });
      renderAddrTab('txs');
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
    destroyBlockStrip();
    const route = parseRoute();
    const isDetail = route.view !== 'home';
    document.body.classList.toggle('is-explorer-detail', isDetail);
    const bar = $('explorerDetailBar');
    if (bar) {
      bar.hidden = false;
      bar.classList.toggle('is-detail', isDetail);
    }
    const crumb = $('explorerDetailCrumb');
    if (crumb) {
      crumb.textContent =
        route.view === 'block'
          ? 'Block Details'
          : route.view === 'tx'
            ? 'Transaction Details'
            : route.view === 'address'
              ? 'Account Details'
              : 'Explorer';
    }
    $('explorerSearchError').hidden = true;
    if (route.view === 'block') {
      $('explorerSearchInput').value = route.value;
      await renderBlock(route.value);
    } else if (route.view === 'tx') {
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
      errEl.textContent = 'Enter a transaction signature, address, or slot number.';
      return;
    }
    if (/^\d{1,12}$/.test(value)) {
      navigate(blockLink(value));
    } else if (isValidSignature(value)) {
      navigate(`/explorer/tx/${encodeURIComponent(value)}`);
    } else if (isValidAddress(value)) {
      navigate(`/explorer/address/${encodeURIComponent(value)}`);
    } else {
      errEl.hidden = false;
      errEl.textContent = 'That does not look like a valid Solana signature, ML-DSA-44 V2 tx ID, address, or slot number.';
    }
  });
  window.addEventListener('popstate', () => renderRoute());
  renderRoute();
})();
