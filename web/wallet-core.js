/* PQSOL L1 wallet core: encrypted self-custody keypair + Wallet Standard external signing + PQSOL/Mainnet send helpers. */
(function (root) {
  'use strict';

  const Edge = root.Edge;
  if (!Edge) throw new Error('shared.js must load before wallet-core.js');

  const KEY_SELF = 'edgenet:self:v1';
  const KEY_ACTIVE = 'edgenet:active:v1';
  const KEY_EXTERNAL = 'edgenet:external:v1';
  const KEY_MAINNET = 'edgenet:mainnet:v1';
  const KEY_SESSION = 'edgenet:self:session:v1';
  const PBKDF2_ITERATIONS = 600000;
  const PBKDF2_MIN_ITERATIONS = 100000;
  const PBKDF2_MAX_ITERATIONS = 5000000;
  const PASS_MIN = 8;
  const PQ_SCHEME = 'ml-dsa-44';
  const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let record = null;
  let unlockedSecretKey = null;
  let unlockedPqKeypair = null;
  let activeKind = null; // 'self' | 'external' | null
  let external = null; // active external wallet connection
  let mainnetExternal = null; // Solana Mainnet external wallet connection
  let unlockedWaiters = null;
  let unlockGeneration = 0;
  let initPromise = null;
  let notifyScheduled = false;
  const standardWallets = [];
  const connectedKeys = new WeakSet();
  let discoveredCache = [];
  let restoreScheduled = false;

  /* ------------------------- storage utils ------------------------- */
  function readJSON(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  function writeJSON(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }
  function readSession() {
    try {
      if (typeof sessionStorage === 'undefined') return null;
      const raw = sessionStorage.getItem(KEY_SESSION);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  function writeSession(value) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      if (value === null || value === undefined) sessionStorage.removeItem(KEY_SESSION);
      else sessionStorage.setItem(KEY_SESSION, JSON.stringify(value));
    } catch {}
  }
  function clearSession() {
    writeSession(null);
  }
  function persistUnlockedSession() {
    if (!record) {
      clearSession();
      return;
    }
    if (isPqRecord(record) && unlockedPqKeypair) {
      const seed = Edge.toUint8Array(unlockedPqKeypair.seed);
      if (seed && seed.length === 32) {
        writeSession({
          address: record.address,
          scheme: PQ_SCHEME,
          secretB64: Edge.bytesToBase64(seed),
        });
        return;
      }
    } else if (!isPqRecord(record) && unlockedSecretKey && unlockedSecretKey.length === 64) {
      writeSession({
        address: record.address,
        scheme: 'ed25519',
        secretB64: Edge.bytesToBase64(unlockedSecretKey),
      });
      return;
    }
    clearSession();
  }
  function restoreUnlockedSession() {
    const sess = readSession();
    if (!sess) return;
    if (!record || sess.address !== record.address || typeof sess.secretB64 !== 'string' || !sess.secretB64) {
      clearSession();
      return;
    }
    const expectedScheme = recordScheme(record);
    if (sess.scheme !== expectedScheme) {
      clearSession();
      return;
    }
    let secretBytes;
    try {
      secretBytes = Edge.base64ToBytes(sess.secretB64);
    } catch {
      clearSession();
      return;
    }
    if (expectedScheme === PQ_SCHEME) {
      if (secretBytes.length !== 32) {
        clearSession();
        return;
      }
      const pq = root.EdgePQ;
      if (!pq || typeof pq.deriveMlDsa44Keypair !== 'function') return;
      try {
        const kp = pq.deriveMlDsa44Keypair(secretBytes);
        if (!kp || kp.addressBase58 !== record.address) {
          clearSession();
          return;
        }
        unlockedPqKeypair = kp;
        unlockedSecretKey = null;
      } catch {
        clearSession();
      }
      return;
    }
    if (secretBytes.length !== 64) {
      clearSession();
      return;
    }
    const derivedAddr = Edge.base58Encode(secretBytes.subarray(32, 64));
    if (derivedAddr !== record.address) {
      clearSession();
      return;
    }
    unlockedSecretKey = secretBytes.slice();
    unlockedPqKeypair = null;
  }
  function recordScheme(r) {
    if (!r) return null;
    if (r.scheme === PQ_SCHEME || r.version === 2 || r.v === 2) return PQ_SCHEME;
    return 'ed25519';
  }
  function isPqRecord(r) {
    return recordScheme(r) === PQ_SCHEME;
  }
  function isSelfUnlocked() {
    return Boolean(unlockedSecretKey || unlockedPqKeypair);
  }
  function bytesToHex(bytes) {
    const arr = Edge.toUint8Array(bytes);
    if (!arr) return '';
    let out = '';
    for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0');
    return out;
  }
  function hexToBytes(hex) {
    const text = String(hex ?? '').trim();
    if (!/^[0-9a-f]+$/i.test(text) || text.length % 2 !== 0) {
      throw errorWith('Invalid hex seed.', 'BAD_SECRET');
    }
    const out = new Uint8Array(text.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  function pqLib() {
    const pq = root.EdgePQ;
    if (!pq || typeof pq.deriveMlDsa44Keypair !== 'function' || typeof pq.buildSignedV2Transaction !== 'function') {
      throw errorWith('Post-quantum library is unavailable. Reload the page.', 'NO_PQ');
    }
    return pq;
  }
  function clampIterations(value) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return PBKDF2_ITERATIONS;
    return Math.min(PBKDF2_MAX_ITERATIONS, Math.max(PBKDF2_MIN_ITERATIONS, n));
  }
  function validRecord(r) {
    const base = Boolean(
      r &&
        r.kind === 'edgenet-self-custody' &&
        Edge.isValidAddress(r.address) &&
        typeof r.salt === 'string' &&
        typeof r.iv === 'string' &&
        typeof r.ciphertext === 'string' &&
        Number.isFinite(Number(r.iterations)) &&
        Number(r.iterations) >= PBKDF2_MIN_ITERATIONS &&
        Number(r.iterations) <= PBKDF2_MAX_ITERATIONS
    );
    if (!base) return false;
    if (r.version === 1) return true;
    return r.scheme === PQ_SCHEME && (r.version === 2 || r.v === 2);
  }
  function loadRecord() {
    const r = readJSON(KEY_SELF);
    return validRecord(r) ? r : null;
  }
  function saveActive(kind) {
    if (kind !== 'self' && activeKind === 'self') {
      unlockGeneration += 1;
      unlockedSecretKey = null;
      unlockedPqKeypair = null;
      clearSession();
    }
    activeKind = kind;
    writeJSON(KEY_ACTIVE, kind ? { kind } : null);
  }
  function notify() {
    if (notifyScheduled) return;
    notifyScheduled = true;
    Promise.resolve().then(() => {
      notifyScheduled = false;
      try {
        window.dispatchEvent(new CustomEvent('edgewallet:change', { detail: getActive() }));
      } catch {}
    });
  }
  function slug(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'wallet';
  }
  function errorWith(message, code, extra = {}) {
    const err = new Error(message);
    err.code = code;
    Object.assign(err, extra);
    return err;
  }

  /* ------------------------- crypto ------------------------- */
  function subtleOk() {
    return Boolean(root.crypto && root.crypto.subtle && typeof TextEncoder !== 'undefined');
  }
  async function deriveKey(passphrase, salt, iterations) {
    const base = await root.crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(String(passphrase).normalize('NFKC')),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return root.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  async function encryptSecret(secretKey, passphrase, address, options = {}) {
    if (!subtleOk()) throw errorWith('Web Crypto is unavailable in this browser.', 'NO_CRYPTO');
    const scheme = options.scheme === PQ_SCHEME ? PQ_SCHEME : 'ed25519';
    const salt = root.crypto.getRandomValues(new Uint8Array(16));
    const iv = root.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
    const encrypted = await root.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, secretKey);
    const rec = {
      version: scheme === PQ_SCHEME ? 2 : 1,
      kind: 'edgenet-self-custody',
      ...(scheme === PQ_SCHEME ? { v: 2, scheme: PQ_SCHEME } : {}),
      address,
      kdf: 'PBKDF2-SHA256',
      iterations: PBKDF2_ITERATIONS,
      cipher: 'AES-256-GCM',
      salt: Edge.bytesToBase64(salt),
      iv: Edge.bytesToBase64(iv),
      ciphertext: Edge.bytesToBase64(new Uint8Array(encrypted)),
      createdAt: new Date().toISOString(),
    };
    if (!validRecord(rec)) throw new Error('Failed to build encrypted wallet record.');
    return rec;
  }
  async function decryptSecret(rec, passphrase) {
    if (!subtleOk()) throw errorWith('Web Crypto is unavailable in this browser.', 'NO_CRYPTO');
    const salt = Edge.base64ToBytes(rec.salt);
    const iv = Edge.base64ToBytes(rec.iv);
    const ciphertext = Edge.base64ToBytes(rec.ciphertext);
    const key = await deriveKey(passphrase, salt, clampIterations(rec.iterations));
    try {
      const plain = await root.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
      return new Uint8Array(plain);
    } catch {
      throw errorWith('Wrong passphrase.', 'BAD_PASSPHRASE');
    }
  }

  /* ------------------------- self-custody ------------------------- */
  function pqBackupPayload(seedBytes, address, keypair) {
    const seed = Edge.toUint8Array(seedBytes).slice();
    const seedHex = bytesToHex(seed);
    const publicKeyHex = keypair ? bytesToHex(keypair.publicKey) : '';
    return {
      scheme: PQ_SCHEME,
      v: 2,
      isPostQuantum: true,
      address,
      seed,
      seedHex,
      publicKeyHex,
      secretKey: seed,
      secretKeyBase58: `ml-dsa-44:${seedHex}`,
      secretKeyJson: JSON.stringify({ v: 2, scheme: PQ_SCHEME, address, seedHex, publicKeyHex }, null, 2),
      publicKeyBase58: address,
    };
  }
  function backupPayload(secretKey, address, sdk, options = {}) {
    if (options.scheme === PQ_SCHEME) return pqBackupPayload(secretKey, address, options.keypair || null);
    const bytes = Edge.toUint8Array(secretKey);
    return {
      address,
      scheme: 'ed25519',
      isPostQuantum: false,
      secretKey: bytes,
      secretKeyBase58: Edge.base58Encode(bytes),
      secretKeyJson: JSON.stringify(Array.from(bytes)),
      publicKeyBase58: address,
    };
  }
  function validatePass(passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length < PASS_MIN) {
      throw errorWith(`Passphrase must be at least ${PASS_MIN} characters.`, 'BAD_PASSPHRASE');
    }
  }
  function pqPayloadBytes(seed) {
    return new TextEncoder().encode(
      JSON.stringify({ v: 2, scheme: PQ_SCHEME, seedHex: bytesToHex(seed) })
    );
  }
  async function encryptPqSeed(seed, passphrase, address) {
    const rec = await encryptSecret(pqPayloadBytes(seed), passphrase, address, { scheme: PQ_SCHEME });
    if (!validRecord(rec)) throw new Error('Failed to build encrypted wallet record.');
    return rec;
  }
  function parsePqSeedInput(input) {
    const text = String(input ?? '').trim();
    if (!text) return null;
    if (text.startsWith('{')) {
      let obj;
      try {
        obj = JSON.parse(text);
      } catch {
        return null;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      const looksPq = obj.scheme === PQ_SCHEME || obj.v === 2 || obj.v === '2' || obj.type === 'ml-dsa-44-seed';
      if (!looksPq) return null;
      let seedHex = typeof obj.seedHex === 'string' ? obj.seedHex.trim() : '';
      if (!seedHex && typeof obj.secretKeyBase58 === 'string' && /^ml-dsa-44:/i.test(obj.secretKeyBase58)) {
        seedHex = obj.secretKeyBase58.replace(/^ml-dsa-44:/i, '').trim();
      }
      if (!seedHex && typeof obj.seedBase58 === 'string') {
        const bytes = Edge.base58Decode(obj.seedBase58);
        if (bytes && bytes.length === 32) return bytes;
      }
      if (!/^[0-9a-f]{64}$/i.test(seedHex)) {
        throw errorWith('ML-DSA-44 backup JSON must contain a 64-char seedHex.', 'BAD_SECRET');
      }
      return hexToBytes(seedHex);
    }
    if (/^ml-dsa-44:/i.test(text)) {
      const hex = text.replace(/^ml-dsa-44:/i, '').trim();
      if (!/^[0-9a-f]{64}$/i.test(hex)) {
        throw errorWith('ML-DSA-44 seed must be ml-dsa-44:<64-char hex>.', 'BAD_SECRET');
      }
      return hexToBytes(hex);
    }
    if (/^[0-9a-f]{64}$/i.test(text)) return hexToBytes(text);
    return null;
  }
  async function importPqSeed(seed, passphrase) {
    validatePass(passphrase);
    const pq = pqLib();
    if (!seed || seed.length !== 32) throw errorWith('ML-DSA-44 seed must be 32 bytes.', 'BAD_SECRET');
    let kp;
    try {
      kp = pq.deriveMlDsa44Keypair(seed);
    } catch {
      throw errorWith('Invalid ML-DSA-44 seed.', 'BAD_SECRET');
    }
    const rec = await encryptPqSeed(seed, passphrase, kp.addressBase58);
    clearSession();
    record = rec;
    unlockedSecretKey = null;
    unlockedPqKeypair = kp;
    writeJSON(KEY_SELF, rec);
    persistUnlockedSession();
    saveActive('self');
    notify();
    return pqBackupPayload(seed, kp.addressBase58, kp);
  }
  async function createSelf(passphrase, options = {}) {
    validatePass(passphrase);
    const scheme = options && options.scheme === 'ed25519' ? 'ed25519' : PQ_SCHEME;
    if (scheme === PQ_SCHEME) {
      const pq = pqLib();
      const kp = pq.generateMlDsa44Keypair();
      const seed = Edge.toUint8Array(kp.seed).slice();
      const rec = await encryptPqSeed(seed, passphrase, kp.addressBase58);
      clearSession();
      record = rec;
      unlockedSecretKey = null;
      unlockedPqKeypair = kp;
      writeJSON(KEY_SELF, rec);
      persistUnlockedSession();
      saveActive('self');
      notify();
      return pqBackupPayload(seed, kp.addressBase58, kp);
    }
    const sdk = await Edge.loadSolanaWeb3();
    const kp = sdk.Keypair.generate();
    const secretKey = Edge.toUint8Array(kp.secretKey);
    const address = kp.publicKey.toBase58();
    const rec = await encryptSecret(secretKey, passphrase, address);
    clearSession();
    record = rec;
    unlockedSecretKey = secretKey.slice();
    unlockedPqKeypair = null;
    writeJSON(KEY_SELF, rec);
    persistUnlockedSession();
    saveActive('self');
    notify();
    return backupPayload(secretKey, address, sdk);
  }
  function parseSecretBytes(input, sdk) {
    const text = String(input ?? '').trim();
    if (!text) throw errorWith('Enter a secret key.', 'BAD_SECRET');
    let bytes;
    if (text.startsWith('[')) {
      let arr;
      try {
        arr = JSON.parse(text);
      } catch {
        throw errorWith('Invalid JSON keypair array.', 'BAD_SECRET');
      }
      if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        throw errorWith('JSON keypair must be an array of 64 byte values.', 'BAD_SECRET');
      }
      bytes = Uint8Array.from(arr);
    } else {
      bytes = Edge.base58Decode(text.replace(/\s+/g, ''));
      if (!bytes) throw errorWith('Invalid base58 secret key.', 'BAD_SECRET');
    }
    if (bytes.length === 32) {
      const kp = sdk.Keypair.fromSeed(bytes);
      return { keypair: kp, secretKey: Edge.toUint8Array(kp.secretKey) };
    }
    if (bytes.length === 64) {
      const seed = bytes.slice(0, 32);
      const derived = sdk.Keypair.fromSeed(seed);
      const pub = derived.publicKey.toBytes();
      let same = true;
      for (let i = 0; i < 32; i++) if (bytes[32 + i] !== pub[i]) same = false;
      if (!same) throw errorWith('Malformed secret key: public key mismatch.', 'BAD_SECRET');
      const kp = sdk.Keypair.fromSecretKey(bytes);
      return { keypair: kp, secretKey: bytes };
    }
    throw errorWith('Secret key must be a 32-byte seed or 64-byte keypair.', 'BAD_SECRET');
  }
  async function importSelf(input, passphrase, options = {}) {
    validatePass(passphrase);
    const requested = options && (options.scheme === PQ_SCHEME || options.scheme === 'ed25519') ? options.scheme : 'auto';
    const text = String(input ?? '').trim();
    if (!text) throw errorWith('Enter a secret key.', 'BAD_SECRET');
    if (text.startsWith('{')) {
      let obj;
      try {
        obj = JSON.parse(text);
      } catch {
        throw errorWith('Invalid backup JSON.', 'BAD_SECRET');
      }
      if (validRecord(obj)) {
        // Decrypt and verify obj.address matches the derived key BEFORE
        // overwriting the stored record or localStorage.
        const decrypted = await decryptVerifiedRecord(obj, passphrase);
        clearSession();
        record = obj;
        unlockedSecretKey = decrypted.secretKey;
        unlockedPqKeypair = decrypted.pqKeypair;
        writeJSON(KEY_SELF, obj);
        persistUnlockedSession();
        saveActive('self');
        notify();
        if (isPqRecord(obj)) {
          return pqBackupPayload(unlockedPqKeypair.seed, obj.address, unlockedPqKeypair);
        }
        const sdk = await Edge.loadSolanaWeb3();
        return backupPayload(unlockedSecretKey, obj.address, sdk);
      }
      if (requested !== 'ed25519') {
        const pqSeed = parsePqSeedInput(text);
        if (pqSeed) return importPqSeed(pqSeed, passphrase);
      }
      if (requested === PQ_SCHEME) throw errorWith('Unrecognized ML-DSA-44 seed JSON.', 'BAD_SECRET');
      throw errorWith('Unrecognized wallet backup JSON.', 'BAD_SECRET');
    }
    if (requested !== 'ed25519') {
      const pqSeed = parsePqSeedInput(text);
      if (pqSeed) return importPqSeed(pqSeed, passphrase);
    }
    if (requested === PQ_SCHEME) {
      throw errorWith('Enter an ML-DSA-44 seed as ml-dsa-44:<64-char hex> or JSON.', 'BAD_SECRET');
    }
    const sdk = await Edge.loadSolanaWeb3();
    const parsed = parseSecretBytes(text, sdk);
    const address = parsed.keypair.publicKey.toBase58();
    const rec = await encryptSecret(parsed.secretKey, passphrase, address);
    clearSession();
    record = rec;
    unlockedSecretKey = parsed.secretKey.slice();
    unlockedPqKeypair = null;
    writeJSON(KEY_SELF, rec);
    persistUnlockedSession();
    saveActive('self');
    notify();
    return backupPayload(parsed.secretKey, address, sdk);
  }
  async function decryptPqSeed(rec, passphrase) {
    const plain = await decryptSecret(rec, passphrase);
    if (plain.length === 32) return plain;
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(plain));
    } catch {
      throw errorWith('Stored ML-DSA-44 seed payload is invalid.', 'BAD_KEY');
    }
    if (
      !payload ||
      payload.scheme !== PQ_SCHEME ||
      !(payload.v === 2 || payload.v === '2') ||
      !/^[0-9a-f]{64}$/i.test(String(payload.seedHex || ''))
    ) {
      throw errorWith('Stored ML-DSA-44 seed payload is invalid.', 'BAD_KEY');
    }
    const seed = hexToBytes(payload.seedHex);
    if (seed.length !== 32) throw errorWith('Stored ML-DSA-44 seed is invalid.', 'BAD_KEY');
    return seed;
  }
  async function decryptVerifiedRecord(rec, passphrase) {
    if (isPqRecord(rec)) {
      const pq = pqLib();
      const seed = await decryptPqSeed(rec, passphrase);
      let kp;
      try {
        kp = pq.deriveMlDsa44Keypair(seed);
      } catch {
        throw errorWith('Stored ML-DSA-44 seed is invalid.', 'BAD_KEY');
      }
      if (kp.addressBase58 !== rec.address) {
        throw errorWith('Decrypted seed does not match the stored address.', 'BAD_KEY');
      }
      return { pqKeypair: kp, secretKey: null, address: kp.addressBase58 };
    }
    const secret = await decryptSecret(rec, passphrase);
    const sdk = await Edge.loadSolanaWeb3();
    let kp;
    try {
      kp = sdk.Keypair.fromSecretKey(secret);
    } catch {
      throw errorWith('Stored keypair is invalid.', 'BAD_KEY');
    }
    const address = kp.publicKey.toBase58();
    if (address !== rec.address) throw errorWith('Decrypted key does not match the stored address.', 'BAD_KEY');
    return { pqKeypair: null, secretKey: secret.slice(), address };
  }
  async function unlockSelf(passphrase, shouldCommit = null) {
    if (!record) throw errorWith('No self-custody wallet exists in this browser.', 'NO_SELF_WALLET');
    const decrypted = await decryptVerifiedRecord(record, passphrase);
    if (typeof shouldCommit === 'function' && !shouldCommit()) return null;
    unlockedSecretKey = decrypted.secretKey;
    unlockedPqKeypair = decrypted.pqKeypair;
    persistUnlockedSession();
    notify();
    return decrypted.address;
  }
  function lockSelf() {
    unlockGeneration += 1;
    unlockedSecretKey = null;
    unlockedPqKeypair = null;
    clearSession();
    notify();
  }
  function useSelf() {
    if (!record) throw errorWith('No self-custody wallet exists in this browser.', 'NO_SELF_WALLET');
    saveActive('self');
    notify();
    return record.address;
  }
  function deleteSelf() {
    unlockGeneration += 1;
    record = null;
    unlockedSecretKey = null;
    unlockedPqKeypair = null;
    clearSession();
    writeJSON(KEY_SELF, null);
    if (activeKind === 'self') saveActive(external ? 'external' : null);
    notify();
  }
  function exportEncrypted() {
    if (!record) throw errorWith('No self-custody wallet exists in this browser.', 'NO_SELF_WALLET');
    return JSON.parse(JSON.stringify(record));
  }
  function exportRaw() {
    if (!record) throw errorWith('No self-custody wallet exists in this browser.', 'NO_SELF_WALLET');
    if (isPqRecord(record)) {
      if (!unlockedPqKeypair) throw errorWith('Unlock the wallet first.', 'LOCKED');
      return pqBackupPayload(unlockedPqKeypair.seed, record.address, unlockedPqKeypair);
    }
    if (!unlockedSecretKey) throw errorWith('Unlock the wallet first.', 'LOCKED');
    return backupPayload(unlockedSecretKey, record.address);
  }
  function downloadFile(filename, text, type = 'application/json') {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  function downloadEncryptedBackup() {
    const data = exportEncrypted();
    const filename = `pqsol-wallet-backup-${data.address.slice(0, 8)}.json`;
    downloadFile(filename, JSON.stringify({ type: 'edgenet-self-custody-encrypted-backup', ...data }, null, 2));
    return filename;
  }
  function downloadRawBackup() {
    const raw = exportRaw();
    const isPq = raw.scheme === PQ_SCHEME;
    const filename = `${isPq ? 'pqsol-ml-dsa-44-seed' : 'pqsol-keypair'}-${raw.address.slice(0, 8)}.json`;
    downloadFile(filename, raw.secretKeyJson + '\n');
    return { filename, raw };
  }
  function getSelf() {
    if (!record) {
      return { exists: false, address: '', locked: false, createdAt: null, scheme: null, isPostQuantum: false };
    }
    const scheme = recordScheme(record);
    return {
      exists: true,
      address: record.address,
      locked: !isSelfUnlocked(),
      createdAt: record.createdAt || null,
      kdf: record.kdf || 'PBKDF2-SHA256',
      iterations: Number(record.iterations) || PBKDF2_ITERATIONS,
      cipher: record.cipher || 'AES-256-GCM',
      scheme,
      isPostQuantum: scheme === PQ_SCHEME,
      version: record.version || 1,
    };
  }

  /* ------------------------- wallet standard discovery ------------------------- */
  function normalizeError(err) {
    const msg = `${err?.message || err || ''}`.toLowerCase();
    if (err?.code === 4001 || msg.includes('user rejected') || msg.includes('user denied') || msg.includes('rejected') || msg.includes('cancelled') || msg.includes('canceled')) {
      return errorWith('Request cancelled in wallet.', 'REJECTED');
    }
    const e = new Error(err?.message || 'Wallet request failed.');
    e.code = err?.code;
    e.cause = err;
    return e;
  }
  function iconForName(name) {
    const n = String(name || '').toLowerCase();
    if (n.includes('phantom')) return '/assets/phantom.png';
    if (n.includes('solflare')) return '/assets/solflare.png';
    if (n.includes('jupiter')) return '/assets/jupiter.png';
    return '/assets/solana.svg';
  }
  function registerStandardWallets(...wallets) {
    let changed = false;
    const flattened = [];
    for (const w of wallets) {
      if (Array.isArray(w)) flattened.push(...w);
      else flattened.push(w);
    }
    for (const wallet of flattened) {
      if (!wallet || typeof wallet !== 'object' || standardWallets.includes(wallet)) continue;
      const features = wallet.features;
      if (!features || typeof features !== 'object') continue;
      standardWallets.push(wallet);
      changed = true;
    }
    if (changed) {
      refreshDiscovery();
      scheduleRestore();
      notify();
    }
    return () => {};
  }
  function initWalletStandard() {
    if (typeof window === 'undefined') return;
    if (root.__edgeWalletStandardReady) return;
    root.__edgeWalletStandardReady = true;
    try {
      window.addEventListener(
        'wallet-standard:register-wallet',
        (event) => {
          const detail = event && event.detail;
          if (typeof detail !== 'function') return;
          try {
            detail({ register: registerStandardWallets });
          } catch {}
        },
        { passive: true }
      );
    } catch {}
    try {
      window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: { register: registerStandardWallets } }));
    } catch {}
  }
  function refreshDiscovery() {
    const entries = [];
    const names = new Set();
    for (const wallet of standardWallets) {
      const name = typeof wallet.name === 'string' && wallet.name.trim() ? wallet.name.trim() : 'Solana Wallet';
      const key = `std:${slug(name)}`;
      if (entries.some((e) => e.key === key)) continue;
      names.add(name.toLowerCase());
      entries.push({
        key,
        kind: 'standard',
        name,
        icon: typeof wallet.icon === 'string' && wallet.icon ? wallet.icon : iconForName(name),
        wallet,
      });
    }
    if (typeof window !== 'undefined') {
      const slots = [
        [window.phantom?.solana, 'Phantom', 'phantom'],
        [window.solflare, 'Solflare', 'solflare'],
        [window.solana, window.solana?.isPhantom ? 'Phantom' : window.solana?.isSolflare ? 'Solflare' : 'Solana Wallet', 'solana'],
      ];
      const seenProviders = new Set();
      for (const [provider, name, id] of slots) {
        if (!provider || typeof provider.connect !== 'function' || seenProviders.has(provider)) continue;
        seenProviders.add(provider);
        if (names.has(name.toLowerCase())) continue;
        const key = `legacy:${id}`;
        if (entries.some((e) => e.key === key)) continue;
        entries.push({ key, kind: 'legacy', name, icon: iconForName(name), provider });
      }
    }
    discoveredCache = entries;
    return entries;
  }
  function listExternalWallets() {
    refreshDiscovery();
    return discoveredCache.map(({ key, kind, name, icon }) => ({ key, kind, name, icon }));
  }
  function resolveEntry(key) {
    refreshDiscovery();
    return discoveredCache.find((e) => e.key === key) || null;
  }
  function accountAddress(account) {
    if (!account) return '';
    if (typeof account === 'string') return Edge.isValidAddress(account) ? account.trim() : '';
    const candidates = [account.address, account.publicKey];
    for (const c of candidates) {
      if (typeof c === 'string' && Edge.isValidAddress(c)) return c.trim();
      if (c instanceof Uint8Array && c.length === 32) return Edge.base58Encode(c);
      if (c && typeof c.toBase58 === 'function') {
        const s = c.toBase58();
        if (Edge.isValidAddress(s)) return s;
      }
    }
    return '';
  }
  function providerAddress(provider) {
    if (!provider) return '';
    try {
      return accountAddress(provider.publicKey);
    } catch {
      return '';
    }
  }
  async function withTimeout(promise, ms) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function connectStandard(entry, silent, preferredAddress) {
    const wallet = entry.wallet;
    const feature = wallet?.features?.['standard:connect'];
    if (!feature || typeof feature.connect !== 'function') throw errorWith(`No standard connect feature on ${entry.name}.`, 'UNSUPPORTED');
    let result;
    try {
      result = await feature.connect(silent ? { silent: true } : undefined);
    } catch (err) {
      if (silent) return null;
      throw normalizeError(err);
    }
    let accounts = result && Array.isArray(result.accounts) ? result.accounts : Array.isArray(wallet.accounts) ? wallet.accounts : [];
    if (!accounts.length && !silent) {
      try {
        result = await feature.connect(undefined);
        accounts = result && Array.isArray(result.accounts) ? result.accounts : Array.isArray(wallet.accounts) ? wallet.accounts : [];
      } catch (err) {
        throw normalizeError(err);
      }
    }
    if (!accounts.length) {
      if (silent) return null;
      throw errorWith(`${entry.name} returned no accounts.`, 'NO_ACCOUNT');
    }
    let account = preferredAddress ? accounts.find((a) => accountAddress(a) === preferredAddress) : null;
    if (!account) account = accounts[0];
    const address = accountAddress(account);
    if (!address) {
      if (silent) return null;
      throw errorWith(`${entry.name} returned an invalid account address.`, 'NO_ACCOUNT');
    }
    const conn = {
      walletKey: entry.key,
      kind: 'standard',
      name: entry.name,
      icon: entry.icon,
      address,
      wallet,
      account,
    };
    wireStandardEvents(conn);
    return conn;
  }
  async function connectLegacy(entry, silent) {
    const provider = entry.provider;
    try {
      if (silent) await provider.connect({ onlyIfTrusted: true });
      else await provider.connect();
    } catch (err) {
      if (silent) return null;
      throw normalizeError(err);
    }
    const address = providerAddress(provider);
    if (!address) {
      if (silent) return null;
      throw errorWith(`${entry.name} returned no account address.`, 'NO_ACCOUNT');
    }
    return {
      walletKey: entry.key,
      kind: 'legacy',
      name: entry.name,
      icon: entry.icon,
      address,
      provider,
    };
  }
  async function connectEntry(entry, { silent = false, preferredAddress = '' } = {}) {
    if (!entry) return null;
    if (entry.kind === 'standard') return connectStandard(entry, silent, preferredAddress);
    return connectLegacy(entry, silent);
  }
  function wireStandardEvents(conn) {
    if (connectedKeys.has(conn)) return;
    connectedKeys.add(conn);
    const events = conn.wallet?.features?.['standard:events'];
    if (!events || typeof events.on !== 'function') return;
    try {
      events.on('change', (change) => {
        if (!change || !Array.isArray(change.accounts)) return;
        const accounts = change.accounts;
        const still = accounts.some((a) => accountAddress(a) === conn.address);
        if (still) return;
        if (conn === external) {
          external = null;
          writeJSON(KEY_EXTERNAL, null);
          if (activeKind === 'external') saveActive(record ? 'self' : null);
          if (conn === mainnetExternal) {
            mainnetExternal = null;
            writeJSON(KEY_MAINNET, null);
          }
          notify();
        } else if (conn === mainnetExternal) {
          mainnetExternal = null;
          writeJSON(KEY_MAINNET, null);
          notify();
        }
      });
    } catch {}
  }
  function publicConn(conn) {
    if (!conn) return null;
    return {
      type: 'external',
      kind: conn.kind,
      walletKey: conn.walletKey,
      address: conn.address,
      name: conn.name,
      icon: conn.icon,
      locked: false,
      scheme: 'ed25519',
      isPostQuantum: false,
    };
  }
  async function connectExternal(walletKey) {
    const entry = resolveEntry(walletKey);
    if (!entry) throw errorWith('Wallet not found. Install Phantom or Solflare and reload.', 'NO_WALLET');
    const conn = await connectEntry(entry, { silent: false });
    external = conn;
    if (!mainnetExternal) {
      mainnetExternal = conn;
      writeJSON(KEY_MAINNET, { key: conn.walletKey, address: conn.address });
    }
    writeJSON(KEY_EXTERNAL, { key: conn.walletKey, address: conn.address });
    saveActive('external');
    notify();
    return publicConn(conn);
  }
  async function connectMainnet(walletKey) {
    const entry = resolveEntry(walletKey);
    if (!entry) throw errorWith('Wallet not found. Install Phantom or Solflare and reload.', 'NO_WALLET');
    const conn = await connectEntry(entry, { silent: false });
    mainnetExternal = conn;
    writeJSON(KEY_MAINNET, { key: conn.walletKey, address: conn.address });
    notify();
    return publicConn(conn);
  }
  async function disconnectExternal() {
    const conn = external;
    external = null;
    writeJSON(KEY_EXTERNAL, null);
    if (mainnetExternal === conn) {
      mainnetExternal = null;
      writeJSON(KEY_MAINNET, null);
    }
    if (activeKind === 'external') saveActive(record ? 'self' : null);
    if (conn && conn.kind === 'standard') {
      try {
        const feature = conn.wallet?.features?.['standard:disconnect'];
        if (feature && typeof feature.disconnect === 'function') await feature.disconnect();
      } catch {}
    }
    notify();
  }
  function disconnectMainnet() {
    mainnetExternal = null;
    writeJSON(KEY_MAINNET, null);
    notify();
  }
  function getActive() {
    if (activeKind === 'external' && external && external.address) return publicConn(external);
    if (record) {
      const scheme = recordScheme(record);
      return {
        type: 'self',
        address: record.address,
        name: 'Self-custody',
        locked: !isSelfUnlocked(),
        scheme,
        isPostQuantum: scheme === PQ_SCHEME,
      };
    }
    if (external && external.address) return publicConn(external);
    return null;
  }
  function getAddress() {
    const active = getActive();
    return active && active.address ? active.address : '';
  }
  function getScheme() {
    const active = getActive();
    if (!active) return null;
    if (active.type === 'self') return recordScheme(record);
    return 'ed25519';
  }
  function getMainnet() {
    if (mainnetExternal && mainnetExternal.address) return publicConn(mainnetExternal);
    if (activeKind === 'external' && external && external.address) return publicConn(external);
    return null;
  }
  function activeConn() {
    if (activeKind === 'external' && external && external.address) return external;
    if (record && (activeKind === 'self' || !external)) return null;
    if (external && external.address) return external;
    return null;
  }
  function mainnetConn() {
    if (mainnetExternal) return mainnetExternal;
    if (activeKind === 'external' && external) return external;
    return null;
  }

  /* ------------------------- silent restore ------------------------- */
  async function restoreStored() {
    const storedExt = readJSON(KEY_EXTERNAL);
    const storedMain = readJSON(KEY_MAINNET);
    refreshDiscovery();
    if (storedExt && !external) {
      const entry = resolveEntry(storedExt.key);
      if (entry) {
        const conn = await withTimeout(connectEntry(entry, { silent: true, preferredAddress: storedExt.address }), 1800);
        if (conn) {
          if (!storedExt.address || conn.address === storedExt.address) {
            external = conn;
            if (!record && activeKind !== 'self') activeKind = 'external';
          }
        }
      }
    }
    if (storedMain && !mainnetExternal) {
      const entry = resolveEntry(storedMain.key);
      if (entry) {
        const conn = await withTimeout(connectEntry(entry, { silent: true, preferredAddress: storedMain.address }), 1800);
        if (conn && (!storedMain.address || conn.address === storedMain.address)) mainnetExternal = conn;
      }
    }
    if (activeKind === 'external' && !external) {
      activeKind = record ? 'self' : null;
      writeJSON(KEY_ACTIVE, activeKind ? { kind: activeKind } : null);
    }
    notify();
  }
  function scheduleRestore() {
    if (restoreScheduled) return;
    restoreScheduled = true;
    setTimeout(() => {
      restoreScheduled = false;
      restoreStored().catch(() => {});
    }, 250);
  }
  function init() {
    if (initPromise) return initPromise;
    record = loadRecord();
    const storedActive = readJSON(KEY_ACTIVE);
    activeKind = storedActive && (storedActive.kind === 'self' || storedActive.kind === 'external') ? storedActive.kind : record ? 'self' : null;
    if (activeKind === 'self') restoreUnlockedSession();
    else clearSession();
    initWalletStandard();
    refreshDiscovery();
    initPromise = restoreStored().catch(() => notify());
    return initPromise;
  }
  function ready() {
    return init();
  }

  /* ------------------------- unlock modal / unlock helper ------------------------- */
  function ensureUnlocked() {
    if (isSelfUnlocked()) return Promise.resolve(unlockedPqKeypair || unlockedSecretKey);
    if (!record) return Promise.reject(errorWith('No self-custody wallet in this browser. Create or import one on the Wallet page.', 'NO_SELF_WALLET'));
    if (typeof document === 'undefined') return Promise.reject(errorWith('Unlock is unavailable in this environment.', 'LOCKED'));
    if (unlockedWaiters) return unlockedWaiters.promise;
    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const generation = ++unlockGeneration;
    const handle = { promise, reject: rejectFn, cancelled: false, generation };
    unlockedWaiters = handle;
    const overlay = document.createElement('div');
    overlay.className = 'edge-modal';
    overlay.innerHTML = `<div class="edge-modal-backdrop"></div>
<div class="edge-modal-card" role="dialog" aria-modal="true" aria-labelledby="edgeUnlockTitle">
  <div class="edge-modal-title" id="edgeUnlockTitle">Unlock self-custody wallet</div>
  <div class="edge-modal-body">
    <p style="margin:0 0 4px">Address <span class="mono">${Edge.escapeHtml(record.address)}</span></p>
    <form id="edgeUnlockForm">
      <label style="display:block;margin-top:10px">Passphrase
        <input id="edgeUnlockPass" type="password" autocomplete="current-password" required placeholder="Enter passphrase to sign">
      </label>
      <p id="edgeUnlockError" class="error-text" role="alert" hidden style="margin:8px 0 0;font-size:13px"></p>
      <div class="edge-modal-actions">
        <button type="button" class="btn-outline btn-sm" id="edgeUnlockCancel">Cancel</button>
        <button type="submit" class="primary btn-sm" id="edgeUnlockSubmit">Unlock</button>
      </div>
    </form>
  </div>
</div>`;
    document.body.append(overlay);
    const input = overlay.querySelector('#edgeUnlockPass');
    const errEl = overlay.querySelector('#edgeUnlockError');
    const form = overlay.querySelector('#edgeUnlockForm');
    const submit = overlay.querySelector('#edgeUnlockSubmit');
    const cancel = overlay.querySelector('#edgeUnlockCancel');
    const backdrop = overlay.querySelector('.edge-modal-backdrop');
    const close = (err) => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      if (unlockedWaiters === handle) unlockedWaiters = null;
      if (err) {
        handle.cancelled = true;
        handle.generation += 1;
        unlockGeneration += 1;
        rejectFn(err);
      }
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        close(errorWith('Unlock cancelled.', 'CANCELLED'));
      }
    };
    document.addEventListener('keydown', onKey);
    cancel.addEventListener('click', () => close(errorWith('Unlock cancelled.', 'CANCELLED')));
    backdrop.addEventListener('click', () => close(errorWith('Unlock cancelled.', 'CANCELLED')));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const pass = input.value;
      if (!pass) {
        errEl.hidden = false;
        errEl.textContent = 'Enter your passphrase.';
        return;
      }
      submit.disabled = true;
      submit.textContent = 'Unlocking…';
      errEl.hidden = true;
      const attemptGeneration = handle.generation;
      try {
        await unlockSelf(
          pass,
          () => !handle.cancelled && handle.generation === attemptGeneration
        );
        if (handle.cancelled || handle.generation !== attemptGeneration) {
          // Cancelled while PBKDF2 was in flight: never leave keys unlocked.
          unlockedSecretKey = null;
          unlockedPqKeypair = null;
          clearSession();
          notify();
          return;
        }
        close(null);
        resolveFn(unlockedPqKeypair || unlockedSecretKey);
      } catch (err) {
        submit.disabled = false;
        submit.textContent = 'Unlock';
        errEl.hidden = false;
        errEl.textContent = err?.code === 'BAD_PASSPHRASE' ? 'Wrong passphrase.' : err?.message || 'Unlock failed.';
        input.focus();
        input.select();
      }
    });
    setTimeout(() => input.focus(), 30);
    return promise;
  }

  /* ------------------------- wire parsing / signing ------------------------- */
  function readShortVec(bytes, offset) {
    let value = 0;
    let shift = 0;
    let pos = offset;
    while (pos < bytes.length) {
      const b = bytes[pos++];
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return { value, offset: pos };
      shift += 7;
      if (shift > 21) break;
    }
    throw new Error('Malformed transaction bytes.');
  }
  function splitWire(bytes) {
    const b = Edge.toUint8Array(bytes);
    if (!b || !b.length) throw new Error('Empty transaction bytes.');
    const { value: sigCount, offset } = readShortVec(b, 0);
    const sigOffset = offset;
    const msgOffset = sigOffset + sigCount * 64;
    if (msgOffset > b.length) throw new Error('Malformed transaction bytes.');
    return {
      sigCount,
      sigOffset,
      signatures: b.subarray(sigOffset, msgOffset),
      message: b.subarray(msgOffset),
    };
  }
  function assertSameMessage(unsignedBytes, signedBytes) {
    const a = splitWire(unsignedBytes);
    const b = splitWire(signedBytes);
    if (a.message.length !== b.message.length) throw errorWith('Wallet altered the transaction message.', 'WALLET_TAMPER');
    let diff = 0;
    for (let i = 0; i < a.message.length; i++) diff |= a.message[i] ^ b.message[i];
    if (diff !== 0) throw errorWith('Wallet altered the transaction message.', 'WALLET_TAMPER');
  }
  function localSignatureFromWire(signedBytes) {
    const wire = splitWire(signedBytes);
    if (wire.sigCount < 1) throw new Error('Transaction has no signatures.');
    const sig = wire.signatures.subarray(0, 64);
    let nonZero = false;
    for (let i = 0; i < sig.length; i++) if (sig[i] !== 0) { nonZero = true; break; }
    if (!nonZero) throw new Error('Transaction is missing a signature.');
    return Edge.base58Encode(sig);
  }
  function sameBytes(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  async function signExternal(conn, unsignedBytes) {
    if (!conn) throw errorWith('No external wallet connected.', 'NO_EXTERNAL_WALLET');
    if (conn.kind === 'standard') {
      const feature = conn.wallet?.features?.['solana:signTransaction'];
      if (!feature || typeof feature.signTransaction !== 'function') {
        throw errorWith(`${conn.name} does not support solana:signTransaction.`, 'UNSUPPORTED');
      }
      let outputs;
      try {
        outputs = await feature.signTransaction({
          account: conn.account,
          chain: 'solana:mainnet',
          transaction: unsignedBytes,
        });
      } catch (err) {
        throw normalizeError(err);
      }
      const output = Array.isArray(outputs) ? outputs[0] : outputs;
      const signed = Edge.toUint8Array(output?.signedTransaction ?? output?.transaction ?? output);
      if (!signed || !signed.length) throw errorWith(`${conn.name} did not return a signed transaction.`, 'NO_SIGNATURE');
      assertSameMessage(unsignedBytes, signed);
      const outSig = Edge.toUint8Array(output?.signature);
      if (outSig && outSig.length === 64) {
        const wire = splitWire(signed);
        if (!sameBytes(outSig, wire.signatures.subarray(0, 64))) {
          throw errorWith('Wallet signature does not match the signed transaction.', 'WALLET_TAMPER');
        }
      }
      return signed;
    }
    const sdk = await Edge.loadSolanaWeb3();
    let tx;
    try {
      tx = sdk.Transaction.from(unsignedBytes);
    } catch {
      throw new Error('Invalid transaction bytes.');
    }
    let signedTx;
    try {
      signedTx = await conn.provider.signTransaction(tx);
    } catch (err) {
      throw normalizeError(err);
    }
    if (!signedTx) signedTx = tx;
    const signed = Edge.toUint8Array(
      typeof signedTx.serialize === 'function'
        ? signedTx.serialize({ requireAllSignatures: false, verifySignatures: false })
        : signedTx
    );
    if (!signed || !signed.length) throw errorWith(`${conn.name} did not return a signed transaction.`, 'NO_SIGNATURE');
    assertSameMessage(unsignedBytes, signed);
    return signed;
  }
  function enrichTxError(err, fallback = 'Transaction failed.') {
    if (err && err.code === 'CANCELLED') return err;
    const logs = Array.isArray(err?.logs)
      ? err.logs
      : err?.data && Array.isArray(err.data.logs)
        ? err.data.logs
        : [];
    const base = err?.message || fallback;
    const tail = logs.length ? ` — ${String(logs[logs.length - 1]).slice(0, 180)}` : '';
    const e = new Error(`${base}${tail}`);
    e.logs = logs;
    e.code = err?.code;
    e.cause = err;
    return e;
  }
  async function sendEdgenetRaw(signedBytes) {
    const base64 = Edge.bytesToBase64(signedBytes);
    let sig;
    try {
      sig = await Edge.rpcCall('sendTransaction', [
        base64,
        { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 },
      ]);
    } catch (err) {
      throw enrichTxError(err, 'PQSOL RPC rejected the transaction.');
    }
    return typeof sig === 'string' ? sig : '';
  }
  async function waitForSignature(signature, { waitFor = 'confirmed', timeoutMs = 30000, rpc = null } = {}) {
    const callRpc = rpc || ((method, params) => Edge.rpcCall(method, params));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await callRpc('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
        const list = res && Array.isArray(res.value) ? res.value : res;
        const st = Array.isArray(list) ? list[0] : null;
        if (st) {
          if (st.err) {
            const err = new Error(`Transaction failed on-chain: ${JSON.stringify(st.err)}`);
            err.code = 'TX_FAILED';
            err.err = st.err;
            throw err;
          }
          const status = st.confirmationStatus;
          const rooted = status === 'finalized' || (status == null && st.confirmations == null);
          const confirmed = status === 'confirmed' || rooted || st.confirmations === 0;
          if ((waitFor === 'finalized' && rooted) || (waitFor !== 'finalized' && confirmed)) return st;
        }
      } catch (err) {
        if (err?.code === 'TX_FAILED') throw err;
      }
      await SLEEP(750);
    }
    return null;
  }
  function toBase58Address(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value.toBase58 === 'function') return value.toBase58();
    if (value instanceof Uint8Array && value.length === 32) return Edge.base58Encode(value);
    return String(value);
  }
  function normalizeInstructions(list) {
    const arr = Array.isArray(list) ? list : [];
    return arr.map((ix) => {
      if (!ix || typeof ix !== 'object') throw errorWith('Invalid transaction instruction.', 'BAD_TX');
      const programId = toBase58Address(ix.programId ?? ix.program);
      if (!programId) throw errorWith('Transaction instruction is missing a program ID.', 'BAD_TX');
      const keys = Array.isArray(ix.keys) ? ix.keys : [];
      return {
        programId,
        keys: keys.map((k) => ({
          pubkey: toBase58Address(k.pubkey ?? k.publicKey ?? k.address),
          isSigner: Boolean(k.isSigner ?? k.signer),
          isWritable: Boolean(k.isWritable ?? k.writable),
        })),
        data: Edge.toUint8Array(ix.data) || new Uint8Array(0),
      };
    });
  }
  function extractEd25519Seed(signer) {
    if (!signer) return null;
    const secret = Edge.toUint8Array(signer.secretKey ?? signer._keypair?.secretKey ?? signer.secret_key);
    if (!secret) return null;
    if (secret.length === 64) return secret.slice(0, 32);
    if (secret.length === 32) return secret.slice();
    return null;
  }
  async function ed25519SignSeed(seed, messageBytes) {
    if (!root.crypto?.subtle) {
      throw errorWith('Web Crypto is required to sign with extra Ed25519 accounts.', 'NO_CRYPTO');
    }
    // Ed25519 PKCS#8 prefix: 302e020100300506032b657004220420 || 32-byte seed.
    const pkcs8 = new Uint8Array(48);
    pkcs8.set(
      [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20],
      0
    );
    pkcs8.set(seed, 16);
    let key;
    try {
      key = await root.crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
    } catch {
      throw errorWith('This browser cannot sign with extra Ed25519 accounts (Web Crypto Ed25519 unavailable).', 'UNSUPPORTED_SIGNER');
    }
    const sig = await root.crypto.subtle.sign({ name: 'Ed25519' }, key, messageBytes);
    return Edge.toUint8Array(sig);
  }
  function isPqKeypair(value) {
    return Boolean(
      value &&
        typeof value === 'object' &&
        (value.type === 'ml-dsa-44' ||
          value.scheme === 1 ||
          (typeof value.addressBase58 === 'string' && value.secretKey && value.secretKey.length > 100))
    );
  }
  async function signAndSendEdgenetPq(txOrInstructions, options = {}) {
    const pq = pqLib();
    const active = getActive();
    if (!active || !active.address) {
      throw errorWith('Connect or create a PQSOL wallet first.', 'NO_WALLET');
    }
    await ensureUnlocked();
    if (!unlockedPqKeypair) throw errorWith('Unlock the ML-DSA-44 wallet to sign.', 'LOCKED');
    const kp = unlockedPqKeypair;
    if (kp.addressBase58 !== active.address) {
      throw errorWith('Unlocked key does not match active wallet.', 'WALLET_MISMATCH');
    }

    let instructions = [];
    let feePayer = active.address;
    let recentBlockhash = options.recentBlockhash || options.blockhash || '';
    if (Array.isArray(txOrInstructions)) {
      instructions = txOrInstructions;
      if (options.feePayer) feePayer = toBase58Address(options.feePayer);
    } else if (txOrInstructions && typeof txOrInstructions === 'object') {
      if (Array.isArray(txOrInstructions.instructions)) {
        instructions = txOrInstructions.instructions;
      } else if (Array.isArray(txOrInstructions.transaction?.instructions)) {
        instructions = txOrInstructions.transaction.instructions;
      }
      if (txOrInstructions.feePayer) feePayer = toBase58Address(txOrInstructions.feePayer);
      if (!recentBlockhash && typeof txOrInstructions.recentBlockhash === 'string') {
        recentBlockhash = txOrInstructions.recentBlockhash;
      }
    }
    if (feePayer && feePayer !== active.address) {
      throw errorWith('Transaction fee payer does not match the active wallet.', 'WALLET_MISMATCH');
    }
    feePayer = active.address;
    if (!instructions.length) throw errorWith('Transaction has no instructions.', 'BAD_TX');
    const normalized = normalizeInstructions(instructions);

    if (!recentBlockhash) recentBlockhash = await Edge.latestBlockhash();
    const blockhashBytes =
      typeof recentBlockhash === 'string'
        ? Edge.base58Decode(recentBlockhash)
        : Edge.toUint8Array(recentBlockhash);
    if (!blockhashBytes || blockhashBytes.length !== 32) {
      throw errorWith('Transaction recent blockhash is invalid.', 'BAD_TX');
    }

    const extraSigners = Array.isArray(options.extraSigners) ? options.extraSigners : [];
    let compiled;
    try {
      compiled = pq.compileV2Message({
        feePayer,
        recentBlockhash: blockhashBytes,
        instructions: normalized,
      });
    } catch (err) {
      throw enrichTxError(err, 'Could not compile Transaction V2 message.');
    }

    const signers = [kp];
    for (const signer of extraSigners) {
      if (!signer) continue;
      if (isPqKeypair(signer)) {
        signers.push(signer);
        continue;
      }
      const address = toBase58Address(signer.publicKey ?? signer.address ?? signer.pubkey);
      if (!address) throw errorWith('Extra signer is missing a public key.', 'UNSUPPORTED_SIGNER');
      if (typeof signer.sign === 'function') {
        signers.push({
          scheme: 0,
          address,
          sign: (messageBytes) => {
            const sig = signer.sign(messageBytes);
            if (!(sig instanceof Uint8Array)) throw new Error('Extra signer returned an invalid signature.');
            return sig;
          },
        });
        continue;
      }
      const seed = extractEd25519Seed(signer);
      if (!seed) throw errorWith('Unsupported extra signer.', 'UNSUPPORTED_SIGNER');
      const precomputed = await ed25519SignSeed(seed, compiled.messageBytes);
      signers.push({
        scheme: 0,
        address,
        sign: (messageBytes) => {
          if (
            messageBytes.length !== compiled.messageBytes.length ||
            !sameBytes(messageBytes, compiled.messageBytes)
          ) {
            throw new Error('V2 message changed between compile and sign.');
          }
          return precomputed;
        },
      });
    }

    let built;
    try {
      built = pq.buildSignedV2Transaction({
        feePayer,
        recentBlockhash: blockhashBytes,
        instructions: normalized,
        signers,
      });
    } catch (err) {
      throw enrichTxError(err, 'Could not sign V2 transaction.');
    }

    const rpcSig = await sendEdgenetRaw(built.wireBytes);
    const expected = String(built.txid || '').toLowerCase();
    if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
      throw errorWith('Could not derive the Transaction V2 ID.', 'BAD_TX');
    }
    if (rpcSig && String(rpcSig).toLowerCase() !== expected) {
      throw errorWith('RPC returned a transaction ID that does not match the signed V2 transaction.', 'SIGNATURE_MISMATCH');
    }
    const signature = rpcSig ? String(rpcSig).toLowerCase() : expected;
    let status = null;
    if (options.confirm !== false) {
      try {
        status = await waitForSignature(signature, {
          waitFor: options.waitFor || 'confirmed',
          timeoutMs: options.timeoutMs || 30000,
        });
      } catch (err) {
        throw enrichTxError(err, 'Transaction failed on-chain.');
      }
    }
    const signMs = Number(built.signatures?.[0]?.signMs ?? 0);
    return {
      signature,
      status,
      confirmed: Boolean(status),
      signedBytes: built.wireBytes,
      slot: status && status.slot !== undefined ? status.slot : null,
      version: 2,
      isPostQuantum: true,
      scheme: PQ_SCHEME,
      signMs,
      wireBytes: built.wireBytes.length,
    };
  }
  async function signAndSendEdgenet(tx, options = {}) {
    const active = getActive();
    if (!active || !active.address) {
      throw errorWith('Connect or create a PQSOL wallet first.', 'NO_WALLET');
    }
    if (active.type === 'self' && isPqRecord(record)) {
      return signAndSendEdgenetPq(tx, options);
    }
    const sdk = await Edge.loadSolanaWeb3();
    const extraSigners = Array.isArray(options.extraSigners) ? options.extraSigners : [];
    const feePayer = tx && tx.feePayer && typeof tx.feePayer.toBase58 === 'function' ? tx.feePayer.toBase58() : '';
    if (feePayer && feePayer !== active.address) {
      throw errorWith('Transaction fee payer does not match the active wallet.', 'WALLET_MISMATCH');
    }
    let signedBytes;
    if (active.type === 'self') {
      const secret = await ensureUnlocked();
      const kp = sdk.Keypair.fromSecretKey(secret);
      if (kp.publicKey.toBase58() !== active.address) throw errorWith('Unlocked key does not match active wallet.', 'WALLET_MISMATCH');
      try {
        tx.sign(kp, ...extraSigners);
        signedBytes = Edge.toUint8Array(tx.serialize());
      } catch (err) {
        throw enrichTxError(err, 'Could not sign transaction.');
      }
    } else {
      const conn = activeConn();
      if (!conn) throw errorWith('External wallet is not connected.', 'NO_EXTERNAL_WALLET');
      const unsigned = Edge.toUint8Array(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
      let signed = await signExternal(conn, unsigned);
      if (extraSigners.length) {
        try {
          const parsed = sdk.Transaction.from(signed);
          parsed.partialSign(...extraSigners);
          signed = Edge.toUint8Array(parsed.serialize());
        } catch (err) {
          throw enrichTxError(err, 'Could not add local signer.');
        }
      }
      assertSameMessage(unsigned, signed);
      signedBytes = signed;
    }
    const localSig = localSignatureFromWire(signedBytes);
    const rpcSig = await sendEdgenetRaw(signedBytes);
    const signature = rpcSig || localSig;
    if (rpcSig && rpcSig !== localSig) {
      throw errorWith('RPC returned a signature that does not match the signed transaction.', 'SIGNATURE_MISMATCH');
    }
    let status = null;
    if (options.confirm !== false) {
      try {
        status = await waitForSignature(signature, { waitFor: options.waitFor || 'confirmed', timeoutMs: options.timeoutMs || 30000 });
      } catch (err) {
        throw enrichTxError(err, 'Transaction failed on-chain.');
      }
    }
    return { signature, status, signedBytes, confirmed: Boolean(status) };
  }

  /* ------------------------- mainnet deposit helper ------------------------- */
  function mainnetRpcUrl() {
    return root.EDGENET_MAINNET_RPC || '/api/bridge/mainnet-rpc';
  }
  async function mainnetRpc(method, params, timeoutMs = 25000) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetch(mainnetRpcUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: `edge-mainnet-${Date.now()}`, method, params }),
        signal: controller ? controller.signal : undefined,
      });
      if (!res.ok) throw new Error(`Solana Mainnet RPC HTTP ${res.status}.`);
      const payload = await res.json();
      if (payload && payload.error) throw new Error(payload.error.message || 'Solana Mainnet RPC error.');
      return payload ? payload.result : undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  async function broadcastMainnet(signedBytes) {
    const base64 = Edge.bytesToBase64(signedBytes);
    let sig;
    try {
      sig = await mainnetRpc('sendTransaction', [
        base64,
        { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 },
      ]);
    } catch (err) {
      throw enrichTxError(err, 'Solana Mainnet broadcast failed.');
    }
    if (typeof sig !== 'string' || !sig) throw new Error('Solana Mainnet RPC returned no signature.');
    return sig;
  }
  async function signAndSendMainnet(input) {
    const conn = mainnetConn();
    if (!conn) throw errorWith('Connect a Solana Mainnet wallet (Phantom or Solflare) to deposit.', 'NO_MAINNET_WALLET');
    let bytes;
    if (typeof input === 'string') {
      try {
        bytes = Edge.base64ToBytes(input.trim());
      } catch {
        throw errorWith('Prepared transaction is not valid base64.', 'BAD_TX');
      }
    } else {
      bytes = Edge.toUint8Array(input);
    }
    if (!bytes || !bytes.length) throw errorWith('Prepared transaction is empty.', 'BAD_TX');
    const sdk = await Edge.loadSolanaWeb3();
    try {
      const parsed = sdk.Transaction.from(bytes);
      const feePayer = parsed.feePayer ? parsed.feePayer.toBase58() : '';
      if (feePayer && feePayer !== conn.address) {
        throw errorWith('Prepared transaction fee payer does not match the connected Solana Mainnet wallet.', 'WALLET_MISMATCH');
      }
    } catch (err) {
      if (err?.code === 'WALLET_MISMATCH') throw err;
      throw errorWith('Prepared Solana Mainnet transaction is invalid.', 'BAD_TX');
    }
    // solana:signTransaction ONLY: sign with the Mainnet wallet, verify the serialized
    // message matches the prepared bytes, then broadcast the signed wire bytes ourselves.
    const signed = await signExternal(conn, bytes);
    const localSig = localSignatureFromWire(signed);
    const rpcSig = await broadcastMainnet(signed);
    const signature = rpcSig || localSig;
    if (rpcSig && rpcSig !== localSig) {
      throw errorWith('Solana Mainnet RPC returned a signature that does not match the signed transaction.', 'SIGNATURE_MISMATCH');
    }
    try {
      await waitForSignature(signature, {
        waitFor: 'confirmed',
        timeoutMs: 45000,
        rpc: (method, params) => mainnetRpc(method, params),
      });
    } catch (err) {
      throw enrichTxError(err, 'Solana Mainnet transaction failed.');
    }
    return { signature };
  }
  async function getBalance(address) {
    if (!Edge.isValidAddress(address)) return null;
    const result = await Edge.rpcCall('getBalance', [address, { commitment: 'confirmed' }]);
    const value = result && typeof result === 'object' && 'value' in result ? result.value : result;
    return Edge.toBigIntInteger(value);
  }

  async function signMessage(message) {
    const active = getActive();
    if (!active || !active.address) {
      throw errorWith('Connect or create a PQSOL wallet first.', 'NO_WALLET');
    }
    const msgBytes =
      typeof message === 'string' ? new TextEncoder().encode(message) : Edge.toUint8Array(message);
    if (!msgBytes || !msgBytes.length) {
      throw errorWith('Message to sign cannot be empty.', 'BAD_MESSAGE');
    }
    if (active.type === 'self' && isPqRecord(record)) {
      await ensureUnlocked();
      const pq = pqLib();
      if (!unlockedPqKeypair) throw errorWith('Unlock the ML-DSA-44 wallet to sign.', 'LOCKED');
      const sigBytes = pq.signMlDsa44(msgBytes, unlockedPqKeypair.secretKey);
      return {
        scheme: PQ_SCHEME,
        signingScheme: PQ_SCHEME,
        author: active.address,
        signatureBase64: Edge.bytesToBase64(sigBytes),
        publicKeyBase64: Edge.bytesToBase64(unlockedPqKeypair.publicKey),
        bump: unlockedPqKeypair.bump,
      };
    }
    if (active.type === 'self') {
      const secret = await ensureUnlocked();
      const seed = secret.slice(0, 32);
      const sigBytes = await ed25519SignSeed(seed, msgBytes);
      return {
        scheme: 'ed25519',
        signingScheme: 'ed25519',
        author: active.address,
        signatureBase64: Edge.bytesToBase64(sigBytes),
      };
    }
    throw errorWith('Message signing requires an unlocked Lattice Wallet (ML-DSA-44 or Ed25519).', 'UNSUPPORTED_WALLET');
  }

  /* ------------------------- exports ------------------------- */
  const EdgeWallet = {
    PASS_MIN,
    PBKDF2_ITERATIONS,
    init,
    ready,
    getActive,
    getSelf,
    getAddress,
    getScheme,
    getMainnet,
    listExternalWallets,
    refreshWallets: refreshDiscovery,
    createSelf,
    importSelf,
    unlockSelf,
    lockSelf,
    useSelf,
    deleteSelf,
    forgetSelf: deleteSelf,
    exportEncrypted,
    exportRaw,
    downloadEncryptedBackup,
    downloadRawBackup,
    connectExternal,
    connectMainnet,
    disconnectExternal,
    disconnectMainnet,
    ensureUnlocked,
    signMessage,
    signAndSendEdgenet,
    signAndSendMainnet,
    waitForSignature,
    sendEdgenetRaw,
    mainnetRpc,
    getBalance,
    parseSecretBytes,
  };

  root.EdgeWallet = EdgeWallet;
  // Expose native bridge for `/api/wallet/provider-sdk.js` (`window.pqsol`).
  if (!root.__pqsolBridge) {
    root.__pqsolBridge = {
      connect: async () => {
        await ready();
        const active = getActive();
        if (!active || !active.address) {
          throw errorWith('Create or unlock a Lattice Wallet at /wallet first.', 'NO_WALLET');
        }
        return {
          publicKey: active.address,
          accounts: [active.address],
          scheme: active.isPostQuantum ? PQ_SCHEME : 'ed25519',
        };
      },
      disconnect: async () => ({ ok: true }),
      getAccounts: async () => {
        await ready();
        const active = getActive();
        return active?.address ? [active.address] : [];
      },
      signMessage: async (msg) => signMessage(msg),
      signAndSendTransaction: async (tx, opts) => signAndSendEdgenet(tx, opts),
    };
  }
  init();
})(typeof window !== 'undefined' ? window : globalThis);
