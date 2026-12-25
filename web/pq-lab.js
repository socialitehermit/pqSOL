/* Post-Quantum Signature Inspector: real ML-DSA-44 (FIPS-204 / SIMD-0759) sign & verify lab. */
(() => {
  'use strict';
  const Edge = window.Edge;
  const mount = document.querySelector('[data-pq-lab]') || document.getElementById('pqLab');
  if (!mount || !Edge) return;

  const ML_DSA_SIG_BYTES = 2420;
  const ED25519_SIG_BYTES = 64;
  const FLIP_BYTE = 1337;
  const FLIP_BIT = 0;
  const SYSTEM_PROGRAM = '11111111111111111111111111111111';
  const RECIPIENT = '8yioGXKf3FLCVbgmykbzcx9sdTy8thCY77crQTQnepZj';
  const state = {
    running: false,
    kp: null,
    built: null,
    original: null,
    signature: null,
    flipped: false,
    edSig: null,
    blockhash: '',
    liveBlockhash: false,
  };

  function formatMs(ms) {
    const n = Number(ms);
    return Number.isFinite(n) ? `${n.toFixed(2)} ms` : '—';
  }
  function toneForByte(value) {
    if (value === 0) return 'is-zero';
    if (value < 86) return 'is-low';
    if (value < 171) return 'is-mid';
    return 'is-high';
  }
  function renderShell() {
    mount.innerHTML = `<div class="pq-lab">
  <div class="pq-lab-head">
    <div>
      <p class="label">FIPS-204 · SIMD-0759 · Agave 5 Transaction V2</p>
      <h3 id="pqLabTitle">Post-Quantum Signature Inspector</h3>
      <p>Real ML-DSA-44 key generation, signing and local verification run in this browser through <span class="mono">window.EdgePQ</span>. Flip one bit to watch the signature fail.</p>
    </div>
    <div class="pq-actions">
      <button type="button" class="button" id="pqRunBtn">Sign &amp; verify live (ML-DSA-44)</button>
      <button type="button" class="button" id="pqFlipBtn" disabled>Flip 1 bit</button>
      <a class="button button-primary" href="/wallet">Create a live ML-DSA-44 wallet →</a>
    </div>
  </div>
  <div class="pq-verdict" id="pqVerdict" role="status">Running local ML-DSA-44 keygen, sign and verify…</div>
  <div class="pq-grid">
    <div class="pq-card">
      <div class="pq-card-head"><span class="badge badge-pq">ML-DSA-44 · SIMD-0759</span><span class="pq-size">2,420 B signature</span></div>
      <div class="pq-cells" id="pqSigMap" role="img" aria-label="2,420-byte ML-DSA-44 signature byte map"></div>
      <dl class="pq-stats">
        <div><dt>Signature</dt><dd>2,420 B</dd></div>
        <div><dt>Public key</dt><dd>1,312 B</dd></div>
        <div><dt>V2 transaction</dt><dd id="pqWireSize">—</dd></div>
        <div><dt>Signing time</dt><dd id="pqSignMs">—</dd></div>
      </dl>
    </div>
    <div class="pq-card">
      <div class="pq-card-head"><span class="label">Ed25519 · legacy baseline</span><span class="pq-size">64 B signature</span></div>
      <div class="pq-cells pq-cells-ed" id="pqEdMap" role="img" aria-label="64-byte Ed25519 signature byte map"></div>
      <dl class="pq-stats">
        <div><dt>Signature</dt><dd>64 B</dd></div>
        <div><dt>Public key</dt><dd>32 B</dd></div>
        <div><dt>Legacy transaction</dt><dd>215 B</dd></div>
        <div><dt>Verify time</dt><dd id="pqVerifyMs">—</dd></div>
      </dl>
    </div>
  </div>
  <div class="pq-meta">
    <div>Address <b id="pqAddress">—</b></div>
    <div>V2 tx ID <b id="pqTxid">—</b></div>
    <div>Blockhash <b id="pqBlockhash">—</b></div>
    <div>Status <b id="pqMode">—</b></div>
  </div>
</div>`;
    const runBtn = document.getElementById('pqRunBtn');
    const flipBtn = document.getElementById('pqFlipBtn');
    if (runBtn) runBtn.addEventListener('click', () => run());
    if (flipBtn) flipBtn.addEventListener('click', () => toggleFlip());
  }

  function renderPqMap() {
    const host = document.getElementById('pqSigMap');
    if (!host) return;
    const sig = state.signature;
    if (!sig || sig.length !== ML_DSA_SIG_BYTES) {
      host.innerHTML = '';
      return;
    }
    let html = '';
    for (let i = 0; i < sig.length; i++) {
      const cls = state.flipped && i === FLIP_BYTE ? 'is-flipped' : toneForByte(sig[i]);
      html += `<span class="pq-cell ${cls}"></span>`;
    }
    host.innerHTML = html;
  }

  function renderEdMap() {
    const host = document.getElementById('pqEdMap');
    if (!host) return;
    const sig = state.edSig || new Uint8Array(ED25519_SIG_BYTES);
    let html = '';
    for (let i = 0; i < ED25519_SIG_BYTES; i++) {
      html += `<span class="pq-cell ${toneForByte(sig[i])}"></span>`;
    }
    host.innerHTML = html;
  }

  function setVerdict(verified, verifyMs) {
    const verdict = document.getElementById('pqVerdict');
    const mode = document.getElementById('pqMode');
    if (verdict) {
      if (verified) {
        verdict.className = 'pq-verdict is-ok';
        verdict.innerHTML = `<span>VERIFIED (FIPS-204 · SIMD-0759)</span><span class="pq-verdict-ms">verify ${formatMs(verifyMs)}</span>`;
      } else {
        verdict.className = 'pq-verdict is-bad';
        verdict.innerHTML = `<span>REJECTED — bit flipped at byte #${FLIP_BYTE} (bit ${FLIP_BIT})</span><span class="pq-verdict-ms">verify ${formatMs(verifyMs)}</span>`;
      }
    }
    if (mode) {
      mode.textContent = state.flipped
        ? `Tampered · byte #${FLIP_BYTE} bit ${FLIP_BIT}`
        : 'Verified locally';
    }
    const verifyEl = document.getElementById('pqVerifyMs');
    if (verifyEl) verifyEl.textContent = formatMs(verifyMs);
  }

  async function fetchBlockhash() {
    try {
      const result = await Edge.rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }], { timeout: 4000 });
      const value = result && result.value !== undefined ? result.value : result;
      const blockhash = value && typeof value.blockhash === 'string' ? value.blockhash : '';
      const bytes = blockhash ? Edge.base58Decode(blockhash) : null;
      if (bytes && bytes.length === 32) return { blockhash, live: true };
    } catch {}
    const bytes = new Uint8Array(32);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 32; i++) bytes[i] = (i * 13 + 7) & 0xff;
    }
    return { blockhash: Edge.base58Encode(bytes), live: false };
  }

  async function makeEd25519Signature(messageBytes) {
    try {
      if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.generateKey === 'function') {
        const pair = await window.crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
        const raw = await window.crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, messageBytes);
        const sig = Edge.toUint8Array(raw);
        if (sig && sig.length === ED25519_SIG_BYTES) return sig;
      }
    } catch {}
    const fallback = new Uint8Array(ED25519_SIG_BYTES);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(fallback);
    } else {
      for (let i = 0; i < ED25519_SIG_BYTES; i++) fallback[i] = (i * 37 + 11) & 0xff;
    }
    return fallback;
  }

  async function run() {
    if (state.running) return;
    state.running = true;
    const runBtn = document.getElementById('pqRunBtn');
    const flipBtn = document.getElementById('pqFlipBtn');
    const verdict = document.getElementById('pqVerdict');
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = 'Signing live…';
    }
    if (flipBtn) {
      flipBtn.disabled = true;
      flipBtn.textContent = 'Flip 1 bit';
    }
    if (verdict) {
      verdict.className = 'pq-verdict';
      verdict.textContent = 'Generating ML-DSA-44 keypair and signing a Transaction V2 message…';
    }
    try {
      const PQ = window.EdgePQ;
      if (!PQ || typeof PQ.generateMlDsa44Keypair !== 'function' || typeof PQ.verifyMlDsa44 !== 'function') {
        throw new Error('EdgePQ bundle is not loaded.');
      }
      const kp = PQ.generateMlDsa44Keypair();
      const { blockhash, live } = await fetchBlockhash();
      const blockhashBytes = Edge.base58Decode(blockhash);
      if (!blockhashBytes || blockhashBytes.length !== 32) throw new Error('Invalid recent blockhash.');

      const data = new Uint8Array(12);
      data[0] = 2; // SystemInstruction::Transfer
      let amount = 1000n;
      for (let i = 0; i < 8; i++) {
        data[4 + i] = Number(amount & 0xffn);
        amount >>= 8n;
      }
      const instruction = {
        programId: SYSTEM_PROGRAM,
        keys: [
          { pubkey: kp.addressBase58, isSigner: true, isWritable: true },
          { pubkey: RECIPIENT, isSigner: false, isWritable: true },
        ],
        data,
      };

      const built = PQ.buildSignedV2Transaction({
        feePayer: kp.addressBase58,
        recentBlockhash: blockhashBytes,
        instructions: [instruction],
        signers: [kp],
      });
      const sigInfo = built.signatures && built.signatures[0] ? built.signatures[0] : null;
      const signature = sigInfo && sigInfo.signature ? Edge.toUint8Array(sigInfo.signature) : null;
      if (!signature || signature.length !== ML_DSA_SIG_BYTES) {
        throw new Error('ML-DSA-44 signature missing from V2 transaction.');
      }

      const t0 = performance.now();
      const verified = PQ.verifyMlDsa44({
        signature,
        message: built.messageBytes,
        publicKey: kp.publicKey,
        address: kp.addressBase58,
        bump: kp.bump,
      });
      const verifyMs = performance.now() - t0;

      const edSig = await makeEd25519Signature(built.messageBytes);

      state.kp = kp;
      state.built = built;
      state.original = signature.slice();
      state.signature = signature.slice();
      state.flipped = false;
      state.edSig = edSig;
      state.blockhash = blockhash;
      state.liveBlockhash = live;

      const wireEl = document.getElementById('pqWireSize');
      const signEl = document.getElementById('pqSignMs');
      const addrEl = document.getElementById('pqAddress');
      const txidEl = document.getElementById('pqTxid');
      const bhEl = document.getElementById('pqBlockhash');
      if (wireEl) wireEl.textContent = `${built.wireBytes.length.toLocaleString('en-US')} B`;
      if (signEl) signEl.textContent = formatMs(Number(sigInfo.signMs ?? 0));
      if (addrEl) addrEl.textContent = kp.addressBase58;
      if (txidEl) txidEl.textContent = built.txid;
      if (bhEl) bhEl.textContent = `${blockhash.slice(0, 12)}… (${live ? 'live RPC' : 'local demo'})`;

      renderPqMap();
      renderEdMap();
      setVerdict(verified, verifyMs);
      if (flipBtn) {
        flipBtn.disabled = false;
        flipBtn.textContent = 'Flip 1 bit';
      }
    } catch (err) {
      if (verdict) {
        verdict.className = 'pq-verdict is-bad';
        verdict.textContent = `Error — ${err && err.message ? err.message : 'ML-DSA-44 run failed'}`;
      }
    } finally {
      state.running = false;
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.textContent = 'Sign & verify live (ML-DSA-44)';
      }
    }
  }

  function toggleFlip() {
    if (!state.built || !state.original || !state.kp) return;
    const PQ = window.EdgePQ;
    if (!PQ || typeof PQ.verifyMlDsa44 !== 'function') return;
    state.flipped = !state.flipped;
    if (state.flipped) {
      const tampered = state.original.slice();
      tampered[FLIP_BYTE] ^= 1 << FLIP_BIT;
      state.signature = tampered;
    } else {
      state.signature = state.original.slice();
    }
    const t0 = performance.now();
    const verified = PQ.verifyMlDsa44({
      signature: state.signature,
      message: state.built.messageBytes,
      publicKey: state.kp.publicKey,
      address: state.kp.addressBase58,
      bump: state.kp.bump,
    });
    const verifyMs = performance.now() - t0;
    const flipBtn = document.getElementById('pqFlipBtn');
    if (flipBtn) flipBtn.textContent = state.flipped ? 'Restore' : 'Flip 1 bit';
    renderPqMap();
    setVerdict(verified, verifyMs);
  }

  renderShell();
  run();
})();
