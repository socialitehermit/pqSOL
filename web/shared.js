/* PQSOL L1 shared frontend foundation: navbar, API/RPC client, formatters, binary encoders, quotes, tx builders. */
(function (root) {
  'use strict';

  const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const BASE58_MAP = Object.create(null);
  for (let i = 0; i < BASE58_ALPHABET.length; i++) BASE58_MAP[BASE58_ALPHABET[i]] = i;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const hasDOM = typeof document !== 'undefined';

  const PUBLIC_ORIGIN = typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '';
  const PUBLIC_RPC = PUBLIC_ORIGIN ? `${PUBLIC_ORIGIN}/rpc` : '/rpc';

  const SYSTEM_PROGRAM = '11111111111111111111111111111111';
  const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
  const RENT_SYSVAR = 'SysvarRent111111111111111111111111111111111';
  const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
  const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

  const EDGE = Object.freeze({
    name: 'PQSOL',
    symbol: 'PQSOL',
    nativeName: 'PQSOL ($PQSOL)',
    nativeDecimals: 9,
    splDecimals: 6,
    lamportsPerEdge: 1_000_000_000n,
    splRawPerEdge: 1_000_000n,
    lamportsPerSplRaw: 1000n,
    minBridgeLamports: 10_000_000_000n,
    minBridgeSplRaw: 10_000_000n,
    minBridgeEdge: '10',
    totalTwinSupplyEdge: '1000000000',
    totalTwinSupplySplRaw: 1_000_000_000_000_000n,
    totalTokenSupplyRaw: 1_000_000_000_000_000n,
    virtualTokenReserves: 1_073_000_000_000_000n,
    defaultTradeFeeBps: 100n,
    defaultBurnShareBps: 8000n,
    defaultLaunchFeeLamports: 1_000_000_000_000n,
    defaultGraduationEdgeLamports: 500_000_000_000_000n,
    defaultVirtualEdgeLamports: 150_000_000_000_000n,
  });

  const SEEDS = Object.freeze({
    BRIDGE_CONFIG: 'edge-bridge-config',
    BRIDGE_VAULT: 'edge-bridge-vault',
    AMM_CONFIG: 'amm-config',
    BURN_SINK: 'amm-burn-sink',
    TREASURY: 'amm-treasury',
    POOL: 'pool',
    EDGE_VAULT: 'edge-vault',
    TOKEN_VAULT: 'token-vault',
  });

  const DISCRIMINATORS = Object.freeze({
    BRIDGE_CONFIG: 'EDGBRG01',
    PROCESSED_DEPOSIT: 'EDGDEP01',
    MARKET_CONFIG: 'EDGAMM01',
    POOL: 'EDGPOL01',
  });

  const TAGS = Object.freeze({
    BRIDGE: Object.freeze({ INIT: 0, RELEASE_TO_EDGENET: 1, RETURN_TO_MAINNET: 2, UPDATE_CONFIG: 3 }),
    AMM: Object.freeze({ INIT_MARKET_CONFIG: 0, CREATE_MARKET: 1, BUY: 2, SELL: 3, WITHDRAW_TREASURY: 4 }),
  });

  const PROGRAMS = Object.freeze({
    SYSTEM: SYSTEM_PROGRAM,
    TOKEN: TOKEN_PROGRAM,
    ASSOCIATED_TOKEN: ATA_PROGRAM,
    RENT: RENT_SYSVAR,
    COMPUTE_BUDGET: COMPUTE_BUDGET_PROGRAM,
    MEMO: MEMO_PROGRAM,
  });

  /* ------------------------------------------------------------------ */
  /* Origin / paths                                                      */
  /* ------------------------------------------------------------------ */

  function getOrigin() {
    try {
      if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') return location.origin;
    } catch {}
    return PUBLIC_ORIGIN;
  }

  function rpcUrl() {
    const origin = getOrigin();
    return origin ? `${origin}/rpc` : '/rpc';
  }

  function normalizePath(pathname) {
    let p = String(pathname || '/');
    if (p.endsWith('/index.html')) p = '/';
    else if (/^\/[^/]+\.html$/.test(p)) p = p.replace(/\.html$/, '');
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p || '/';
  }

  function currentPath() {
    try {
      if (typeof location !== 'undefined') return normalizePath(location.pathname || '/');
    } catch {}
    return '/';
  }

  /* ------------------------------------------------------------------ */
  /* Byte / base58 / base64 primitives                                   */
  /* ------------------------------------------------------------------ */

  function toUint8Array(value) {
    if (value === null || value === undefined) return null;
    if (value instanceof Uint8Array) return value;
    if (typeof ArrayBuffer !== 'undefined') {
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (Array.isArray(value)) return Uint8Array.from(value);
    return null;
  }

  function base58Encode(value) {
    const bytes = toUint8Array(value);
    if (!bytes || bytes.length === 0) return '';
    let zeros = 0;
    while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    const size = Math.ceil(((bytes.length - zeros) * 138) / 100) + 1;
    const digits = new Uint8Array(size);
    let length = 0;
    for (let i = zeros; i < bytes.length; i++) {
      let carry = bytes[i];
      let j = 0;
      for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k--, j++) {
        carry += 256 * digits[k];
        digits[k] = carry % 58;
        carry = Math.floor(carry / 58);
      }
      length = j;
    }
    let index = size - length;
    while (index < size && digits[index] === 0) index++;
    let out = '1'.repeat(zeros);
    for (; index < size; index++) out += BASE58_ALPHABET[digits[index]];
    return out;
  }

  function base58Decode(value) {
    if (typeof value !== 'string' || value.length === 0) return null;
    const text = value.trim();
    if (!text) return null;
    let zeros = 0;
    while (zeros < text.length && text[zeros] === '1') zeros++;
    const size = Math.ceil(((text.length - zeros) * 733) / 1000) + 1;
    const bytes = new Uint8Array(size);
    let length = 0;
    for (let i = zeros; i < text.length; i++) {
      const digit = BASE58_MAP[text[i]];
      if (digit === undefined) return null;
      let carry = digit;
      let j = 0;
      for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k--, j++) {
        carry += 58 * bytes[k];
        bytes[k] = carry & 0xff;
        carry >>= 8;
      }
      length = j;
    }
    let index = size - length;
    while (index < size && bytes[index] === 0) index++;
    const out = new Uint8Array(zeros + (size - index));
    out.set(bytes.subarray(index), zeros);
    return out;
  }

  function bytesToBase64(value) {
    const bytes = toUint8Array(value);
    if (!bytes) return '';
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(text) {
    if (typeof text !== 'string' || !text) return new Uint8Array(0);
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function isValidAddress(value) {
    if (typeof value !== 'string') return false;
    const text = value.trim();
    if (text.length < 32 || text.length > 44) return false;
    const bytes = base58Decode(text);
    return Boolean(bytes && bytes.length === 32);
  }

  function isV2TxId(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value.trim());
  }

  function isValidSignature(value) {
    if (typeof value !== 'string') return false;
    const text = value.trim();
    // Agave 5 Transaction V2 transaction IDs are 64-char hex BLAKE3 hashes.
    if (isV2TxId(text)) return true;
    if (text.length < 64 || text.length > 90) return false;
    const bytes = base58Decode(text);
    return Boolean(bytes && bytes.length === 64);
  }

  function parseAddressBytes(value) {
    if (value instanceof Uint8Array) {
      if (value.length !== 32) throw new Error('Public key must be 32 bytes.');
      return value;
    }
    if (value && typeof value.toBytes === 'function') {
      const bytes = toUint8Array(value.toBytes());
      if (bytes && bytes.length === 32) return bytes;
    }
    if (typeof value === 'string') {
      const bytes = base58Decode(value.trim());
      if (bytes && bytes.length === 32) return bytes;
    }
    throw new Error('Invalid Solana address.');
  }

  /* ------------------------------------------------------------------ */
  /* Integer / decimal helpers                                           */
  /* ------------------------------------------------------------------ */

  function toBigIntInteger(value) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null;
      return BigInt(Math.trunc(value));
    }
    if (typeof value === 'string') {
      const s = value.trim();
      if (/^-?\d+$/.test(s)) return BigInt(s);
      if (/^-?\d*\.\d+$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n)) return BigInt(Math.trunc(n));
      }
    }
    return null;
  }

  function toU64(value, name = 'value') {
    let v;
    if (typeof value === 'bigint') v = value;
    else if (typeof value === 'number') {
      if (!Number.isFinite(value) || !Number.isInteger(value)) throw new RangeError(`${name} must be an integer.`);
      v = BigInt(value);
    } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) v = BigInt(value.trim());
    else throw new TypeError(`${name} must be an unsigned integer.`);
    if (v < 0n || v > 0xffffffffffffffffn) throw new RangeError(`${name} is out of u64 range.`);
    return v;
  }

  function readU16(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8);
  }

  function readU64(bytes, offset) {
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[offset + i]);
    return v;
  }

  function writeU64(bytes, offset, value) {
    let v = toU64(value);
    for (let i = 0; i < 8; i++) {
      bytes[offset + i] = Number(v & 0xffn);
      v >>= 8n;
    }
  }

  function writeU32(bytes, offset, value) {
    let v = Number(value) >>> 0;
    bytes[offset] = v & 0xff;
    bytes[offset + 1] = (v >>> 8) & 0xff;
    bytes[offset + 2] = (v >>> 16) & 0xff;
    bytes[offset + 3] = (v >>> 24) & 0xff;
  }

  function parseUnits(input, decimals = 9) {
    if (typeof input === 'number') input = String(input);
    if (typeof input !== 'string') return null;
    let s = input.trim().replace(/,/g, '');
    if (!s) return null;
    if (/^\.\d+$/.test(s)) s = '0' + s;
    const match = /^(\d+)(?:\.(\d+))?$/.exec(s);
    if (!match) return null;
    const frac = match[2] || '';
    if (frac.length > decimals) return null;
    const padded = frac + '0'.repeat(decimals - frac.length);
    return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt(padded || '0');
  }

  function parseUnitsLooseString(s, decimals) {
    if (/^\.\d+$/.test(s)) s = '0' + s;
    const match = /^(\d+)(?:\.(\d+))?$/.exec(s);
    if (!match) return null;
    const frac = match[2] || '';
    const padded = (frac + '0'.repeat(decimals)).slice(0, decimals);
    return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt(padded || '0');
  }

  function toUnitsLenient(value, decimals = 9) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'bigint') return value >= 0n ? value : null;
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0) return null;
      let s = String(value);
      if (/[eE]/.test(s)) s = value.toFixed(Math.min(decimals, 20));
      return parseUnitsLooseString(s.replace(/,/g, ''), decimals);
    }
    let s = String(value).trim().replace(/,/g, '');
    if (!s) return null;
    if (/[eE]/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n) || n < 0) return null;
      s = n.toFixed(Math.min(decimals, 20));
    }
    return parseUnitsLooseString(s, decimals);
  }

  function unitsToDecimalString(raw, decimals = 9) {
    const v = toBigIntInteger(raw);
    if (v === null || v < 0n) return '';
    const base = 10n ** BigInt(decimals);
    const whole = (v / base).toString();
    const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : whole;
  }

  function formatUnits(raw, decimals = 9, options = {}) {
    let v;
    if (typeof raw === 'bigint') v = raw;
    else if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) return '—';
      v = BigInt(Math.trunc(raw));
    } else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) v = BigInt(raw.trim());
    else return '—';
    const neg = v < 0n;
    if (neg) v = -v;
    const base = 10n ** BigInt(decimals);
    let whole = (v / base).toString();
    let frac = (v % base).toString().padStart(decimals, '0');
    const maxFrac = Math.min(decimals, options.maxFrac === undefined ? decimals : options.maxFrac);
    if (frac.length > maxFrac) frac = frac.slice(0, maxFrac);
    frac = frac.replace(/0+$/, '');
    if (options.group !== false) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`;
  }

  function formatDecimalNumber(value, options = {}) {
    if (value === null || value === undefined || value === '') return '—';
    let n;
    if (typeof value === 'bigint') n = Number(value);
    else if (typeof value === 'number') n = value;
    else n = Number(String(value).replace(/,/g, ''));
    if (!Number.isFinite(n)) return '—';
    const maxFrac = options.maxFrac === undefined ? 4 : options.maxFrac;
    const abs = Math.abs(n);
    if (abs !== 0 && abs < 1e-12) return n.toExponential(3);
    let frac = maxFrac;
    if (abs > 0 && abs < 0.01) frac = Math.max(maxFrac, 9);
    if (abs > 0 && abs < 0.000001) frac = Math.max(maxFrac, 12);
    try {
      return n.toLocaleString('en-US', {
        maximumFractionDigits: frac,
        minimumFractionDigits: 0,
        useGrouping: options.group !== false,
      });
    } catch {
      return String(n);
    }
  }

  function formatPillBalance(lamports) {
    const v = toBigIntInteger(lamports);
    if (v === null) return '';
    if (v === 0n) return '0 PQSOL';
    let s = formatUnits(v, 9, { maxFrac: 2 });
    if (s === '0' && v > 0n) s = formatUnits(v, 9, { maxFrac: 9 });
    return `${s} PQSOL`;
  }

  function shortAddr(address, head = 4, tail = 4) {
    const s = String(address || '').trim();
    if (!s) return '—';
    if (s.length <= head + tail + 1) return s;
    return `${s.slice(0, head)}…${s.slice(-tail)}`;
  }

  function shortSig(sig, head = 6, tail = 6) {
    const s = String(sig || '').trim();
    if (!s) return '—';
    if (s.length <= head + tail + 1) return s;
    return `${s.slice(0, head)}…${s.slice(-tail)}`;
  }

  function toMillis(ts) {
    if (ts === null || ts === undefined || ts === '') return null;
    if (typeof ts === 'number') {
      if (!Number.isFinite(ts)) return null;
      return ts < 1e12 ? ts * 1000 : ts;
    }
    const n = Number(ts);
    if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function formatTime(ts) {
    const ms = toMillis(ts);
    if (ms === null) return '—';
    try {
      return new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return new Date(ms).toISOString();
    }
  }

  function timeAgo(ts) {
    const ms = toMillis(ts);
    if (ms === null) return '—';
    const diff = Date.now() - ms;
    if (diff < 0) return formatTime(ts);
    const sec = Math.floor(diff / 1000);
    if (sec < 5) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    if (day < 14) return `${day}d ago`;
    return formatTime(ts);
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case '&': return '&amp;';
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '"': return '&quot;';
        case "'": return '&#39;';
        default: return ch;
      }
    });
  }

  const fmt = {
    num: (value, options = {}) => formatDecimalNumber(value, { maxFrac: 2, ...options }),
    compact: (value) => {
      const n = Number(value);
      if (!Number.isFinite(n)) return '—';
      try {
        return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n);
      } catch {
        return formatDecimalNumber(n, { maxFrac: 2 });
      }
    },
    edge: (value, options = {}) => formatDecimalNumber(value, { maxFrac: 4, ...options }),
    lamports: (value, options = {}) => formatUnits(value, 9, options),
    tokens: (value, decimalsOrOptions = 6, maybeOptions = {}) => {
      if (typeof decimalsOrOptions === 'object' && decimalsOrOptions !== null) return formatUnits(value, 6, decimalsOrOptions);
      return formatUnits(value, decimalsOrOptions, maybeOptions);
    },
    units: (value, decimals = 9, options = {}) => formatUnits(value, decimals, options),
    pct: (value, digits = 1) => {
      const n = Number(value);
      if (!Number.isFinite(n)) return '—';
      return `${formatDecimalNumber(n, { maxFrac: digits })}%`;
    },
    shortAddr,
    shortSig,
    slot: (value) => {
      if (value === null || value === undefined || value === '') return '—';
      const n = Number(value);
      if (Number.isFinite(n)) return n.toLocaleString('en-US');
      const b = toBigIntInteger(value);
      return b === null ? '—' : b.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    },
    time: formatTime,
    timeAgo,
    date: (ts) => {
      const ms = toMillis(ts);
      if (ms === null) return '—';
      try {
        return new Date(ms).toLocaleDateString('en-US', { dateStyle: 'medium' });
      } catch {
        return new Date(ms).toISOString().slice(0, 10);
      }
    },
  };

  /* ------------------------------------------------------------------ */
  /* API / RPC client                                                    */
  /* ------------------------------------------------------------------ */

  let rpcSeq = 0;

  function timeoutSignal(ms) {
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    } catch {}
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    } catch {
      return undefined;
    }
  }

  function resolveApiPath(path) {
    const p = String(path || '');
    if (/^https?:\/\//i.test(p)) return p;
    if (p.startsWith('/')) return p;
    return `/api/${p.replace(/^\/+/, '')}`;
  }

  async function apiGet(path, options = {}) {
    const url = resolveApiPath(path);
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: timeoutSignal(options.timeout ?? 15000),
      });
    } catch (error) {
      const err = new Error(error && error.name === 'AbortError' ? 'Request timed out.' : 'Network request failed.');
      err.cause = error;
      throw err;
    }
    return parseApiResponse(response, url);
  }

  async function apiPost(path, body = {}, options = {}) {
    const url = resolveApiPath(path);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(body === undefined ? {} : body),
        signal: timeoutSignal(options.timeout ?? 30000),
      });
    } catch (error) {
      const err = new Error(error && error.name === 'AbortError' ? 'Request timed out.' : 'Network request failed.');
      err.cause = error;
      throw err;
    }
    return parseApiResponse(response, url);
  }

  async function parseApiResponse(response, url) {
    if (!response.ok) {
      let message = response.status >= 500 ? `Service unavailable (${response.status}).` : `Request failed (${response.status}).`;
      let payload = null;
      try {
        payload = await response.json();
        if (payload && typeof payload === 'object') {
          const detail = payload.error ?? payload.message ?? payload.detail;
          if (typeof detail === 'string' && detail.trim()) message = `${detail.trim().slice(0, 260)} (${response.status})`;
        }
      } catch {}
      const error = new Error(message);
      error.status = response.status;
      error.payload = payload;
      error.url = url;
      throw error;
    }
    try {
      return await response.json();
    } catch {
      const error = new Error('Invalid server response.');
      error.status = response.status;
      error.url = url;
      throw error;
    }
  }

  async function rpcCall(method, params = [], options = {}) {
    const url = options.url || rpcUrl();
    const body = {
      jsonrpc: '2.0',
      id: `edge-${++rpcSeq}`,
      method,
      params: Array.isArray(params) ? params : [params],
    };
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(body),
        signal: timeoutSignal(options.timeout ?? 20000),
      });
    } catch (error) {
      const err = new Error(error && error.name === 'AbortError' ? 'RPC request timed out.' : 'RPC network request failed.');
      err.cause = error;
      throw err;
    }
    if (!response.ok) {
      const err = new Error(`RPC HTTP ${response.status}.`);
      err.status = response.status;
      throw err;
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error('Invalid RPC response.');
    }
    if (payload && payload.error) {
      const detail = payload.error.data;
      const logs = detail && typeof detail === 'object' && Array.isArray(detail.logs) ? detail.logs : undefined;
      const err = new Error(payload.error.message || `RPC error ${payload.error.code ?? ''}`.trim());
      err.code = payload.error.code;
      err.data = detail;
      err.logs = logs;
      throw err;
    }
    return payload ? payload.result : undefined;
  }

  /* ------------------------------------------------------------------ */
  /* Binary instruction encoders (CONTRACT.md byte-for-byte)             */
  /* ------------------------------------------------------------------ */

  function encodeReturnToMainnet(amountLamports, mainnetRecipient) {
    const amount = toU64(amountLamports, 'amount_lamports');
    const recipient = parseAddressBytes(mainnetRecipient);
    const data = new Uint8Array(41);
    data[0] = TAGS.BRIDGE.RETURN_TO_MAINNET;
    writeU64(data, 1, amount);
    data.set(recipient, 9);
    return data;
  }

  function encodeBuy(edgeInLamports, minTokensOut) {
    const edgeIn = toU64(edgeInLamports, 'edge_in_lamports');
    const minOut = toU64(minTokensOut, 'min_tokens_out');
    const data = new Uint8Array(17);
    data[0] = TAGS.AMM.BUY;
    writeU64(data, 1, edgeIn);
    writeU64(data, 9, minOut);
    return data;
  }

  function encodeSell(tokensIn, minEdgeOutLamports) {
    const tokens = toU64(tokensIn, 'tokens_in');
    const minOut = toU64(minEdgeOutLamports, 'min_edge_out_lamports');
    const data = new Uint8Array(17);
    data[0] = TAGS.AMM.SELL;
    writeU64(data, 1, tokens);
    writeU64(data, 9, minOut);
    return data;
  }

  function encodeCreateMarket(options = {}) {
    const name = String(options.name ?? '');
    const symbol = String(options.symbol ?? '');
    const uri = String(options.uri ?? '');
    const initialBuy = toU64(options.initialBuyLamports ?? options.initialBuyEdgeLamports ?? 0n, 'initial_buy_edge_lamports');
    const minOut = toU64(options.minTokensOut ?? options.min_tokens_out ?? 0n, 'min_tokens_out');
    const nameBytes = encoder.encode(name);
    const symbolBytes = encoder.encode(symbol);
    const uriBytes = encoder.encode(uri);
    if (!nameBytes.length || nameBytes.length > 32) throw new RangeError('Market name must be 1–32 bytes.');
    if (!symbolBytes.length || symbolBytes.length > 10) throw new RangeError('Market symbol must be 1–10 bytes.');
    if (uriBytes.length > 128) throw new RangeError('Market URI must be at most 128 bytes.');
    const size = 1 + 1 + nameBytes.length + 1 + symbolBytes.length + 1 + uriBytes.length + 8 + 8;
    const data = new Uint8Array(size);
    let offset = 0;
    data[offset++] = TAGS.AMM.CREATE_MARKET;
    data[offset++] = nameBytes.length;
    data.set(nameBytes, offset);
    offset += nameBytes.length;
    data[offset++] = symbolBytes.length;
    data.set(symbolBytes, offset);
    offset += symbolBytes.length;
    data[offset++] = uriBytes.length;
    data.set(uriBytes, offset);
    offset += uriBytes.length;
    writeU64(data, offset, initialBuy);
    offset += 8;
    writeU64(data, offset, minOut);
    return data;
  }

  /* ------------------------------------------------------------------ */
  /* Constant-product quote preview (matches Rust u128 math)             */
  /* ------------------------------------------------------------------ */

  function pickBigInt(obj, keys, fallback = 0n) {
    if (!obj || typeof obj !== 'object') return fallback;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const value = obj[key];
        if (value === null || value === undefined || value === '') continue;
        const bi = toBigIntInteger(value);
        if (bi !== null) return bi;
      }
    }
    return fallback;
  }

  function readBool(obj, keys) {
    if (!obj || typeof obj !== 'object') return false;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const v = obj[key];
        return v === true || v === 1 || v === 1n || v === '1' || v === 'true';
      }
    }
    return false;
  }

  function readPoolFields(pool) {
    const p = pool || {};
    return {
      graduated: readBool(p, ['graduated']),
      virtualEdgeReserves: pickBigInt(p, ['virtualEdgeReserves', 'virtual_edge_reserves'], 0n),
      virtualTokenReserves: pickBigInt(p, ['virtualTokenReserves', 'virtual_token_reserves'], 0n),
      realEdgeReserves: pickBigInt(p, ['realEdgeReserves', 'real_edge_reserves'], 0n),
      realTokenReserves: pickBigInt(p, ['realTokenReserves', 'real_token_reserves'], 0n),
    };
  }

  function readFeeConfig(config, pool) {
    const merged = { ...(pool || {}), ...(config || {}) };
    return {
      tradeFeeBps: pickBigInt(merged, ['tradeFeeBps', 'trade_fee_bps', 'feeBps'], EDGE.defaultTradeFeeBps),
      burnShareBps: pickBigInt(merged, ['burnShareBps', 'burn_share_bps'], EDGE.defaultBurnShareBps),
      graduationEdgeLamports: pickBigInt(merged, ['graduationEdgeLamports', 'graduation_edge_lamports', 'graduationEdge'], 0n),
    };
  }

  function quoteBuy(edgeInLamports, pool, config = {}) {
    const edgeIn = toU64(edgeInLamports, 'edgeInLamports');
    const fields = readPoolFields(pool);
    const fees = readFeeConfig(config, pool);
    const fee = (edgeIn * fees.tradeFeeBps) / 10_000n;
    const burnFee = (fee * fees.burnShareBps) / 10_000n;
    const treasuryFee = fee - burnFee;
    const netEdge = edgeIn - fee;
    const eRes = fields.graduated ? fields.realEdgeReserves : fields.virtualEdgeReserves;
    const tRes = fields.graduated ? fields.realTokenReserves : fields.virtualTokenReserves;
    const denom = eRes + netEdge;
    const tokensOut = denom === 0n ? 0n : (netEdge * tRes) / denom;
    const maxTokensOut = fields.realTokenReserves > 0n ? fields.realTokenReserves - 1n : 0n;
    const exceedsTokenReserve = fields.realTokenReserves === 0n || tokensOut > maxTokensOut;
    const newRealEdgeReserves = fields.realEdgeReserves + netEdge;
    const newVirtualEdgeReserves = fields.virtualEdgeReserves + netEdge;
    const newRealTokenReserves = fields.realTokenReserves - tokensOut;
    const newVirtualTokenReserves = fields.virtualTokenReserves - tokensOut;
    const graduatedNow =
      !fields.graduated &&
      fees.graduationEdgeLamports > 0n &&
      newRealEdgeReserves >= fees.graduationEdgeLamports;
    return {
      side: 'buy',
      edgeIn,
      fee,
      burnFee,
      treasuryFee,
      netEdge,
      tokensOut,
      maxTokensOut,
      exceedsTokenReserve,
      activeEdgeReserves: eRes,
      activeTokenReserves: tRes,
      newRealEdgeReserves,
      newVirtualEdgeReserves,
      newRealTokenReserves,
      newVirtualTokenReserves,
      graduatedNow,
      tradeFeeBps: fees.tradeFeeBps,
      burnShareBps: fees.burnShareBps,
    };
  }

  function quoteSell(tokensIn, pool, config = {}) {
    const tokens = toU64(tokensIn, 'tokensIn');
    const fields = readPoolFields(pool);
    const fees = readFeeConfig(config, pool);
    const eRes = fields.graduated ? fields.realEdgeReserves : fields.virtualEdgeReserves;
    const tRes = fields.graduated ? fields.realTokenReserves : fields.virtualTokenReserves;
    const denom = tRes + tokens;
    const rawGrossEdgeOut = denom === 0n ? 0n : (tokens * eRes) / denom;
    const capped = rawGrossEdgeOut > fields.realEdgeReserves;
    const grossEdgeOut = capped ? fields.realEdgeReserves : rawGrossEdgeOut;
    const fee = (grossEdgeOut * fees.tradeFeeBps) / 10_000n;
    const burnFee = (fee * fees.burnShareBps) / 10_000n;
    const treasuryFee = fee - burnFee;
    const netEdgeOut = grossEdgeOut - fee;
    const newRealEdgeReserves = fields.realEdgeReserves - grossEdgeOut;
    const newVirtualEdgeReserves = fields.virtualEdgeReserves - grossEdgeOut;
    const newRealTokenReserves = fields.realTokenReserves + tokens;
    const newVirtualTokenReserves = fields.virtualTokenReserves + tokens;
    return {
      side: 'sell',
      tokensIn: tokens,
      rawGrossEdgeOut,
      grossEdgeOut,
      capped,
      fee,
      burnFee,
      treasuryFee,
      netEdgeOut,
      activeEdgeReserves: eRes,
      activeTokenReserves: tRes,
      newRealEdgeReserves,
      newVirtualEdgeReserves,
      newRealTokenReserves,
      newVirtualTokenReserves,
      tradeFeeBps: fees.tradeFeeBps,
      burnShareBps: fees.burnShareBps,
    };
  }

  function poolSpotPrice(pool) {
    const fields = readPoolFields(pool);
    const e = fields.graduated ? fields.realEdgeReserves : fields.virtualEdgeReserves;
    const t = fields.graduated ? fields.realTokenReserves : fields.virtualTokenReserves;
    if (t === 0n) return 0;
    const edge = Number(e) / 1e9;
    const tokens = Number(t) / 1e6;
    return tokens > 0 ? edge / tokens : 0;
  }

  /* ------------------------------------------------------------------ */
  /* On-chain account decoders                                           */
  /* ------------------------------------------------------------------ */

  function hasDiscriminator(bytes, expected) {
    const exp = encoder.encode(expected);
    if (!bytes || bytes.length < exp.length) return false;
    for (let i = 0; i < exp.length; i++) if (bytes[i] !== exp[i]) return false;
    return true;
  }

  function readPubkeyAt(bytes, offset) {
    return base58Encode(bytes.subarray(offset, offset + 32));
  }

  function decodeBytesString(bytes, offset, length) {
    try {
      return decoder.decode(bytes.subarray(offset, offset + length)).replace(/\0+$/g, '').trim();
    } catch {
      return '';
    }
  }

  function decodeMarketConfig(value) {
    const bytes = toUint8Array(value);
    if (!bytes || bytes.length < 146) return null;
    if (!hasDiscriminator(bytes, DISCRIMINATORS.MARKET_CONFIG)) return null;
    return {
      authority: readPubkeyAt(bytes, 8),
      launchFeeLamports: readU64(bytes, 40),
      tradeFeeBps: BigInt(readU16(bytes, 48)),
      burnShareBps: BigInt(readU16(bytes, 50)),
      graduationEdgeLamports: readU64(bytes, 52),
      virtualEdgeLamports: readU64(bytes, 60),
      totalMarkets: readU64(bytes, 68),
      totalVolumeRaw: readU64(bytes, 76),
      totalFeesCollected: readU64(bytes, 84),
      totalFeesBurned: readU64(bytes, 92),
      totalTrades: readU64(bytes, 132),
      paused: bytes[140] === 1,
      configBump: bytes[141],
      burnBump: bytes[142],
      treasuryBump: bytes[143],
    };
  }

  function decodePool(value) {
    const bytes = toUint8Array(value);
    if (!bytes || bytes.length < 396) return null;
    if (!hasDiscriminator(bytes, DISCRIMINATORS.POOL)) return null;
    const nameLen = Math.min(bytes[213], 32);
    const symbolLen = Math.min(bytes[246], 10);
    const uriLen = Math.min(bytes[257], 128);
    return {
      mint: readPubkeyAt(bytes, 8),
      creator: readPubkeyAt(bytes, 40),
      tokenVault: readPubkeyAt(bytes, 72),
      edgeVault: readPubkeyAt(bytes, 104),
      virtualEdgeReserves: readU64(bytes, 136),
      virtualTokenReserves: readU64(bytes, 144),
      realEdgeReserves: readU64(bytes, 152),
      realTokenReserves: readU64(bytes, 160),
      totalSupply: readU64(bytes, 168),
      createdSlot: readU64(bytes, 176),
      graduatedSlot: readU64(bytes, 184),
      volumeEdgeLamports: readU64(bytes, 192),
      tradeCount: readU64(bytes, 200),
      graduated: bytes[208] === 1,
      decimals: bytes[209],
      poolBump: bytes[210],
      edgeVaultBump: bytes[211],
      tokenVaultBump: bytes[212],
      name: decodeBytesString(bytes, 214, nameLen),
      symbol: decodeBytesString(bytes, 247, symbolLen),
      uri: decodeBytesString(bytes, 258, uriLen),
    };
  }

  function poolFromApiMarket(market) {
    if (!market || typeof market !== 'object') return null;
    const edgeToRaw = (v) => {
      if (v === null || v === undefined || v === '') return 0n;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return 0n;
      if (n >= 1e11) return BigInt(Math.round(n));
      return toUnitsLenient(v, 9) ?? 0n;
    };
    const tokenToRaw = (v) => {
      if (v === null || v === undefined || v === '') return 0n;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return 0n;
      if (n >= 1e12) return BigInt(Math.round(n));
      return toUnitsLenient(v, 6) ?? 0n;
    };
    return {
      mint: market.mint || market.address || '',
      creator: market.creator || '',
      tokenVault: market.tokenVaultPda || market.tokenVault || '',
      edgeVault: market.edgeVaultPda || market.edgeVault || '',
      graduated: Boolean(market.graduated),
      virtualEdgeReserves: edgeToRaw(market.virtualEdgeReserves ?? market.virtual_edge_reserves),
      virtualTokenReserves: tokenToRaw(market.virtualTokenReserves ?? market.virtual_token_reserves),
      realEdgeReserves: edgeToRaw(market.realEdgeReserves ?? market.real_edge_reserves),
      realTokenReserves: tokenToRaw(market.realTokenReserves ?? market.real_token_reserves),
      createdSlot: toBigIntInteger(market.createdSlot) ?? 0n,
      graduatedSlot: toBigIntInteger(market.graduatedSlot) ?? 0n,
      volumeEdgeLamports: 0n,
      tradeCount: toBigIntInteger(market.tradeCount) ?? 0n,
    };
  }

  function resolveConfig(apiConfig, onChainConfig) {
    const tradeFeeBps = onChainConfig?.tradeFeeBps ?? pickBigInt(apiConfig, ['tradeFeeBps'], EDGE.defaultTradeFeeBps);
    const burnShareBps = onChainConfig?.burnShareBps ?? pickBigInt(apiConfig, ['burnShareBps'], EDGE.defaultBurnShareBps);
    const launchFeeLamports =
      onChainConfig?.launchFeeLamports ??
      toUnitsLenient(apiConfig?.launchFeeEdge ?? apiConfig?.launchFeeLamports ?? 1000, 9) ??
      EDGE.defaultLaunchFeeLamports;
    const graduationEdgeLamports =
      onChainConfig?.graduationEdgeLamports ??
      toUnitsLenient(apiConfig?.graduationEdge ?? 50_000, 9) ??
      EDGE.defaultGraduationEdgeLamports;
    const virtualEdgeLamports =
      onChainConfig?.virtualEdgeLamports ??
      toUnitsLenient(apiConfig?.virtualEdgeEdge ?? apiConfig?.virtualEdge ?? 15_000, 9) ??
      EDGE.defaultVirtualEdgeLamports;
    return {
      tradeFeeBps: BigInt(tradeFeeBps),
      burnShareBps: BigInt(burnShareBps),
      launchFeeLamports: BigInt(launchFeeLamports),
      graduationEdgeLamports: BigInt(graduationEdgeLamports),
      virtualEdgeLamports: BigInt(virtualEdgeLamports),
    };
  }

  /* ------------------------------------------------------------------ */
  /* Solana web3 lazy loader + transaction builders                      */
  /* ------------------------------------------------------------------ */

  let web3Promise = null;

  function solanaWeb3FromWindow() {
    if (typeof window === 'undefined') return null;
    const sdk = window.solanaWeb3 || window.web3;
    return sdk && typeof sdk.Transaction === 'function' && typeof sdk.PublicKey === 'function' ? sdk : null;
  }

  function loadSolanaWeb3() {
    const existing = solanaWeb3FromWindow();
    if (existing) return Promise.resolve(existing);
    if (web3Promise) return web3Promise;
    if (typeof document === 'undefined') return Promise.reject(new Error('Solana web3 is unavailable in this environment.'));
    web3Promise = new Promise((resolve, reject) => {
      let script = null;
      let timer = null;
      const finish = () => {
        clearTimeout(timer);
        const sdk = solanaWeb3FromWindow();
        if (!sdk) {
          web3Promise = null;
          reject(new Error('The Solana web3 library did not load.'));
          return;
        }
        resolve(sdk);
      };
      const fail = () => {
        clearTimeout(timer);
        if (script && !solanaWeb3FromWindow()) script.remove();
        web3Promise = null;
        reject(new Error('Could not load /api/solana-web3.js.'));
      };
      try {
        script = document.querySelector('script[data-solana-web3]');
      } catch {}
      if (!script) {
        script = document.createElement('script');
        script.src = '/api/solana-web3.js';
        script.async = true;
        script.dataset.solanaWeb3 = '';
        document.head.append(script);
      }
      script.addEventListener('load', finish, { once: true });
      script.addEventListener('error', fail, { once: true });
      timer = setTimeout(fail, 15000);
      if (solanaWeb3FromWindow()) finish();
    });
    return web3Promise;
  }

  function pdaWithSdk(sdk, programId, seeds) {
    const programKey = new sdk.PublicKey(programId);
    const seedBytes = seeds.map((seed) => {
      if (typeof seed === 'string') return encoder.encode(seed);
      if (seed instanceof Uint8Array) return seed;
      if (seed && typeof seed.toBytes === 'function') return toUint8Array(seed.toBytes());
      if (seed && typeof seed.toBuffer === 'function') return toUint8Array(seed.toBuffer());
      throw new TypeError('Invalid PDA seed.');
    });
    const [address, bump] = sdk.PublicKey.findProgramAddressSync(seedBytes, programKey);
    return { address: address.toBase58(), bump, publicKey: address };
  }

  function makeInstruction(sdk, programId, keys, data) {
    return new sdk.TransactionInstruction({
      programId: new sdk.PublicKey(programId),
      keys: keys.map(([pubkey, isSigner, isWritable]) => ({
        pubkey: new sdk.PublicKey(pubkey),
        isSigner: Boolean(isSigner),
        isWritable: Boolean(isWritable),
      })),
      data: data instanceof Uint8Array ? data : Uint8Array.from(data || []),
    });
  }

  function computeBudgetInstruction(sdk, units) {
    const data = new Uint8Array(5);
    data[0] = 2; // SetComputeUnitLimit
    writeU32(data, 1, units);
    return makeInstruction(sdk, COMPUTE_BUDGET_PROGRAM, [], data);
  }

  function deriveAtaWithSdk(sdk, owner, mint) {
    return pdaWithSdk(sdk, ATA_PROGRAM, [
      parseAddressBytes(owner),
      parseAddressBytes(TOKEN_PROGRAM),
      parseAddressBytes(mint),
    ]);
  }

  function createAtaIdempotentInstruction(sdk, payer, owner, mint) {
    const ata = deriveAtaWithSdk(sdk, owner, mint);
    const instruction = makeInstruction(
      sdk,
      ATA_PROGRAM,
      [
        [payer, true, true],
        [ata.address, false, true],
        [owner, false, false],
        [mint, false, false],
        [SYSTEM_PROGRAM, false, false],
        [TOKEN_PROGRAM, false, false],
      ],
      Uint8Array.of(1)
    );
    return { ata: ata.address, instruction };
  }

  async function latestBlockhash() {
    const result = await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    const value = result && result.value !== undefined ? result.value : result;
    const blockhash = value && typeof value.blockhash === 'string' ? value.blockhash : '';
    if (!blockhash) throw new Error('RPC did not return a recent blockhash.');
    return blockhash;
  }

  function makeTransaction(sdk, feePayer, blockhash, instructions) {
    const tx = new sdk.Transaction();
    tx.feePayer = new sdk.PublicKey(feePayer);
    tx.recentBlockhash = blockhash;
    tx.add(...instructions);
    return tx;
  }

  async function deriveBridgePdas(bridgeProgramId) {
    if (!isValidAddress(bridgeProgramId)) throw new Error('Invalid bridge program ID.');
    const sdk = await loadSolanaWeb3();
    const config = pdaWithSdk(sdk, bridgeProgramId, [SEEDS.BRIDGE_CONFIG]);
    const vault = pdaWithSdk(sdk, bridgeProgramId, [SEEDS.BRIDGE_VAULT]);
    return { configPda: config.address, vaultPda: vault.address, configBump: config.bump, vaultBump: vault.bump };
  }

  async function deriveAmmPdas(ammProgramId, mint) {
    if (!isValidAddress(ammProgramId)) throw new Error('Invalid AMM program ID.');
    const sdk = await loadSolanaWeb3();
    const result = {
      configPda: pdaWithSdk(sdk, ammProgramId, [SEEDS.AMM_CONFIG]).address,
      burnSinkPda: pdaWithSdk(sdk, ammProgramId, [SEEDS.BURN_SINK]).address,
      treasuryPda: pdaWithSdk(sdk, ammProgramId, [SEEDS.TREASURY]).address,
    };
    if (mint) {
      if (!isValidAddress(mint)) throw new Error('Invalid mint address.');
      const mintBytes = parseAddressBytes(mint);
      result.poolPda = pdaWithSdk(sdk, ammProgramId, [SEEDS.POOL, mintBytes]).address;
      result.edgeVaultPda = pdaWithSdk(sdk, ammProgramId, [SEEDS.EDGE_VAULT, mintBytes]).address;
      result.tokenVaultPda = pdaWithSdk(sdk, ammProgramId, [SEEDS.TOKEN_VAULT, mintBytes]).address;
    }
    return result;
  }

  async function buildReturnToMainnetTx(options = {}) {
    const { amountLamports, mainnetRecipient, feePayer, bridgeProgramId } = options;
    const amount = toU64(amountLamports, 'amountLamports');
    if (amount < EDGE.minBridgeLamports) throw new Error('Minimum bridge amount is 10 PQSOL.');
    if (amount % EDGE.lamportsPerSplRaw !== 0n) throw new Error('Amount must be a multiple of 0.000001 PQSOL (1 SPL raw unit).');
    if (!isValidAddress(mainnetRecipient)) throw new Error('Invalid Solana Mainnet recipient address.');
    if (!isValidAddress(feePayer)) throw new Error('Connect a PQSOL wallet first.');
    if (!isValidAddress(bridgeProgramId)) throw new Error('Bridge program ID is unavailable.');
    const data = encodeReturnToMainnet(amount, mainnetRecipient);
    const sdk = await loadSolanaWeb3();
    const config = pdaWithSdk(sdk, bridgeProgramId, [SEEDS.BRIDGE_CONFIG]);
    const vault = pdaWithSdk(sdk, bridgeProgramId, [SEEDS.BRIDGE_VAULT]);
    const instruction = makeInstruction(
      sdk,
      bridgeProgramId,
      [
        [feePayer, true, true],
        [config.address, false, true],
        [vault.address, false, true],
        [SYSTEM_PROGRAM, false, false],
      ],
      data
    );
    const instructions = [];
    if (options.computeUnits) instructions.push(computeBudgetInstruction(sdk, options.computeUnits));
    instructions.push(instruction);
    const blockhash = options.blockhash || (await latestBlockhash());
    const tx = makeTransaction(sdk, feePayer, blockhash, instructions);
    return { tx, configPda: config.address, vaultPda: vault.address, data };
  }

  async function buildSwapTx(options = {}) {
    const { side, mint, amount, owner, ammProgramId } = options;
    if (side !== 'buy' && side !== 'sell') throw new Error('Unknown swap side.');
    if (!isValidAddress(mint)) throw new Error('Invalid token mint.');
    if (!isValidAddress(owner)) throw new Error('Connect a PQSOL wallet first.');
    if (!isValidAddress(ammProgramId)) throw new Error('AMM program ID is unavailable.');
    const amountRaw = toU64(amount, 'amount');
    const minOut = toU64(options.minOut ?? 0n, 'minOut');
    const data = side === 'buy' ? encodeBuy(amountRaw, minOut) : encodeSell(amountRaw, minOut);
    const sdk = await loadSolanaWeb3();
    const mintBytes = parseAddressBytes(mint);
    const config = pdaWithSdk(sdk, ammProgramId, [SEEDS.AMM_CONFIG]);
    const burn = isValidAddress(options.burnSinkPda)
      ? { address: options.burnSinkPda }
      : pdaWithSdk(sdk, ammProgramId, [SEEDS.BURN_SINK]);
    const treasury = isValidAddress(options.treasuryPda)
      ? { address: options.treasuryPda }
      : pdaWithSdk(sdk, ammProgramId, [SEEDS.TREASURY]);
    const pool = isValidAddress(options.poolPda)
      ? { address: options.poolPda }
      : pdaWithSdk(sdk, ammProgramId, [SEEDS.POOL, mintBytes]);
    const edgeVault = isValidAddress(options.edgeVaultPda)
      ? { address: options.edgeVaultPda }
      : pdaWithSdk(sdk, ammProgramId, [SEEDS.EDGE_VAULT, mintBytes]);
    const tokenVault = isValidAddress(options.tokenVaultPda)
      ? { address: options.tokenVaultPda }
      : pdaWithSdk(sdk, ammProgramId, [SEEDS.TOKEN_VAULT, mintBytes]);
    const ata = deriveAtaWithSdk(sdk, owner, mint);
    const interfaceIx = makeInstruction(
      sdk,
      ammProgramId,
      [
        [owner, true, true],
        [config.address, false, true],
        [burn.address, false, true],
        [treasury.address, false, true],
        [mint, false, false],
        [pool.address, false, true],
        [edgeVault.address, false, true],
        [tokenVault.address, false, true],
        [ata.address, false, true],
        [TOKEN_PROGRAM, false, false],
        [SYSTEM_PROGRAM, false, false],
      ],
      data
    );
    const instructions = [];
    if (options.computeUnits !== 0) instructions.push(computeBudgetInstruction(sdk, options.computeUnits ?? 300_000));
    if (options.createAta !== false) instructions.push(createAtaIdempotentInstruction(sdk, owner, owner, mint).instruction);
    instructions.push(interfaceIx);
    const blockhash = options.blockhash || (await latestBlockhash());
    const tx = makeTransaction(sdk, owner, blockhash, instructions);
    return {
      tx,
      data,
      configPda: config.address,
      burnSinkPda: burn.address,
      treasuryPda: treasury.address,
      poolPda: pool.address,
      edgeVaultPda: edgeVault.address,
      tokenVaultPda: tokenVault.address,
      userAta: ata.address,
    };
  }

  async function buildCreateMarketTx(options = {}) {
    const { name, symbol, uri, creator, mint, ammProgramId } = options;
    if (!isValidAddress(creator)) throw new Error('Connect a PQSOL wallet first.');
    if (!isValidAddress(mint)) throw new Error('Mint keypair is invalid.');
    if (!isValidAddress(ammProgramId)) throw new Error('AMM program ID is unavailable.');
    const initialBuy = toU64(options.initialBuyLamports ?? options.initialBuyEdgeLamports ?? 0n, 'initialBuyLamports');
    const minOut = toU64(options.minTokensOut ?? 0n, 'minTokensOut');
    // When initialBuy > 0, keep CreateMarket at initialBuy=0 so the mint exists first,
    // then atomically create the creator's canonical ATA and execute Buy in the same tx.
    const data = encodeCreateMarket({ name, symbol, uri, initialBuyLamports: 0n, minTokensOut: 0n });
    const sdk = await loadSolanaWeb3();
    const mintBytes = parseAddressBytes(mint);
    const config = pdaWithSdk(sdk, ammProgramId, [SEEDS.AMM_CONFIG]);
    const burn = isValidAddress(options.burnSinkPda)
      ? { address: options.burnSinkPda }
      : pdaWithSdk(sdk, ammProgramId, [SEEDS.BURN_SINK]);
    const treasury = isValidAddress(options.treasuryPda)
      ? { address: options.treasuryPda }
      : pdaWithSdk(sdk, ammProgramId, [SEEDS.TREASURY]);
    const pool = pdaWithSdk(sdk, ammProgramId, [SEEDS.POOL, mintBytes]);
    const edgeVault = pdaWithSdk(sdk, ammProgramId, [SEEDS.EDGE_VAULT, mintBytes]);
    const tokenVault = pdaWithSdk(sdk, ammProgramId, [SEEDS.TOKEN_VAULT, mintBytes]);
    const creatorAta = deriveAtaWithSdk(sdk, creator, mint);
    const createIx = makeInstruction(
      sdk,
      ammProgramId,
      [
        [creator, true, true],
        [config.address, false, true],
        [burn.address, false, true],
        [treasury.address, false, true],
        [mint, true, true],
        [pool.address, false, true],
        [edgeVault.address, false, true],
        [tokenVault.address, false, true],
        [creatorAta.address, false, false],
        [TOKEN_PROGRAM, false, false],
        [SYSTEM_PROGRAM, false, false],
        [RENT_SYSVAR, false, false],
      ],
      data
    );
    const instructions = [];
    if (options.computeUnits !== 0) instructions.push(computeBudgetInstruction(sdk, options.computeUnits ?? 600_000));
    instructions.push(createIx);
    if (initialBuy > 0n) {
      instructions.push(createAtaIdempotentInstruction(sdk, creator, creator, mint).instruction);
      const buyData = encodeBuy(initialBuy, minOut);
      instructions.push(
        makeInstruction(
          sdk,
          ammProgramId,
          [
            [creator, true, true],
            [config.address, false, true],
            [burn.address, false, true],
            [treasury.address, false, true],
            [mint, false, false],
            [pool.address, false, true],
            [edgeVault.address, false, true],
            [tokenVault.address, false, true],
            [creatorAta.address, false, true],
            [TOKEN_PROGRAM, false, false],
            [SYSTEM_PROGRAM, false, false],
          ],
          buyData
        )
      );
    }
    const blockhash = options.blockhash || (await latestBlockhash());
    const tx = makeTransaction(sdk, creator, blockhash, instructions);
    return {
      tx,
      data,
      configPda: config.address,
      burnSinkPda: burn.address,
      treasuryPda: treasury.address,
      poolPda: pool.address,
      edgeVaultPda: edgeVault.address,
      tokenVaultPda: tokenVault.address,
      creatorAta: creatorAta.address,
    };
  }

  async function buildSystemTransferTx(options = {}) {
    const { from, to, lamports } = options;
    if (!isValidAddress(from)) throw new Error('Connect a wallet first.');
    if (!isValidAddress(to)) throw new Error('Invalid recipient address.');
    const amount = toU64(lamports, 'lamports');
    if (amount <= 0n) throw new Error('Amount must be greater than zero.');
    const sdk = await loadSolanaWeb3();
    const data = new Uint8Array(12);
    writeU32(data, 0, 2); // SystemInstruction::Transfer
    writeU64(data, 4, amount);
    const instruction = makeInstruction(
      sdk,
      SYSTEM_PROGRAM,
      [
        [from, true, true],
        [to, false, true],
      ],
      data
    );
    const blockhash = options.blockhash || (await latestBlockhash());
    const tx = makeTransaction(sdk, from, blockhash, [instruction]);
    return { tx, data };
  }

  async function fetchAccountData(address) {
    const result = await rpcCall('getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }]);
    const value = result && result.value !== undefined ? result.value : result;
    if (!value) return null;
    let data = value.data;
    if (Array.isArray(data)) data = data[0];
    if (typeof data !== 'string') return null;
    return {
      owner: value.owner || '',
      lamports: toBigIntInteger(value.lamports) ?? 0n,
      executable: Boolean(value.executable),
      data: base64ToBytes(data),
    };
  }

  async function fetchOnChainPool(poolPda) {
    if (!isValidAddress(poolPda)) return null;
    const account = await fetchAccountData(poolPda);
    if (!account) return null;
    return decodePool(account.data);
  }

  async function fetchOnChainMarketConfig(ammProgramId) {
    if (!isValidAddress(ammProgramId)) return null;
    const sdk = await loadSolanaWeb3();
    const config = pdaWithSdk(sdk, ammProgramId, [SEEDS.AMM_CONFIG]);
    const account = await fetchAccountData(config.address);
    if (!account) return null;
    return decodeMarketConfig(account.data);
  }

  /* ------------------------------------------------------------------ */
  /* Token / market helpers                                              */
  /* ------------------------------------------------------------------ */

  function extractTokens(tokens) {
    const rows = [];
    if (!Array.isArray(tokens)) return rows;
    for (const entry of tokens) {
      if (!entry) continue;
      const t = typeof entry === 'string' ? { mint: entry } : entry;
      const mint = t.mint || t.tokenMint || t.address || '';
      if (!isValidAddress(mint)) continue;
      const decimals = Number.isInteger(t.decimals) ? t.decimals : Number.isFinite(Number(t.decimals)) ? Number(t.decimals) : 6;
      const info = t.tokenAmount || t.info?.tokenAmount || null;
      const parseRaw = (v) => {
        if (v === null || v === undefined || v === '') return null;
        if (typeof v === 'bigint') return v;
        if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
        if (typeof v === 'string' && /^\d+$/.test(v.trim())) return BigInt(v.trim());
        return null;
      };
      let raw = parseRaw(t.rawAmount ?? t.raw ?? info?.amount ?? t.amount);
      if (raw === null) {
        const uiStr = t.uiAmountString ?? info?.uiAmountString;
        if (typeof uiStr === 'string' && uiStr.trim()) raw = toUnitsLenient(uiStr, decimals);
        else if (t.uiAmount !== undefined || info?.uiAmount !== undefined) raw = toUnitsLenient(t.uiAmount ?? info?.uiAmount, decimals);
        else if (t.balance !== undefined) raw = toUnitsLenient(t.balance, decimals);
      }
      if (raw === null) raw = 0n;
      const uiStr = t.uiAmountString ?? info?.uiAmountString;
      const balanceText =
        typeof uiStr === 'string' && uiStr.trim()
          ? formatDecimalNumber(uiStr, { maxFrac: Math.max(decimals, 2) })
          : formatUnits(raw, decimals, { maxFrac: Math.min(decimals, 6) });
      rows.push({
        mint,
        symbol: t.symbol || t.meta?.symbol || '',
        name: t.name || t.meta?.name || '',
        decimals,
        raw,
        balanceText,
        account: t.ata || t.account || t.tokenAccount || t.pubkey || info?.account || '',
        uri: t.uri || t.meta?.uri || '',
        imageUrl: t.imageUrl || '',
      });
    }
    return rows;
  }

  function safeImageUrl(url) {
    if (typeof url !== 'string' || !url.trim()) return '';
    const value = url.trim();
    if (value.startsWith('/') || value.startsWith('https://') || value.startsWith('http://') || value.startsWith('data:image/')) return value;
    return '';
  }

  function monogramHtml(symbol, seedText, className = 'monogram') {
    const label = String(symbol || seedText || '?').trim().slice(0, 2).toUpperCase() || '?';
    const source = String(seedText || symbol || 'PQSOL');
    let hash = 0;
    for (let i = 0; i < source.length; i++) hash = (hash * 31 + source.charCodeAt(i)) % 360;
    return `<span class="${className}" style="--tone:${hash}">${escapeHtml(label)}</span>`;
  }

  function tokenImageHtml(market, options = {}) {
    const imageUrl = safeImageUrl(market?.imageUrl || '');
    const cls = options.className || 'token-art-img';
    if (imageUrl) {
      return `<img class="${cls}" src="${escapeHtml(imageUrl)}" alt="" loading="lazy">`;
    }
    return monogramHtml(market?.symbol || market?.name, market?.mint || market?.address || '', options.monogramClass || 'monogram');
  }

  function copyPill(text, options = {}) {
    const value = String(text ?? '');
    if (!value) return '<span class="muted">—</span>';
    const display = options.label !== undefined ? options.label : options.short ? shortAddr(value) : value;
    const title = options.title || `Copy ${value}`;
    return `<button type="button" class="copy-pill${options.mono ? ' mono' : ''}" data-copy="${escapeHtml(value)}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"><span>${escapeHtml(display)}</span><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg></button>`;
  }

  function txLink(sig) {
    return `/explorer/tx/${encodeURIComponent(sig)}`;
  }

  function addressLink(addr) {
    return `/explorer/address/${encodeURIComponent(addr)}`;
  }

  function coinLink(mint) {
    return `/coin/${encodeURIComponent(mint)}`;
  }

  function solscanTx(sig) {
    return `https://solscan.io/tx/${encodeURIComponent(sig)}`;
  }

  function solscanAddress(addr) {
    return `https://solscan.io/account/${encodeURIComponent(addr)}`;
  }

  /* ------------------------------------------------------------------ */
  /* Clipboard / toast                                                   */
  /* ------------------------------------------------------------------ */

  async function copyText(text) {
    const value = String(text ?? '');
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {}
    if (!hasDOM) return false;
    try {
      const field = document.createElement('textarea');
      field.value = value;
      field.setAttribute('readonly', '');
      field.style.position = 'fixed';
      field.style.opacity = '0';
      document.body.append(field);
      field.select();
      const ok = document.execCommand('copy');
      field.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function ensureToastStack() {
    if (!hasDOM) return null;
    let stack = document.getElementById('toastStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'toastStack';
      stack.className = 'toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.append(stack);
    }
    return stack;
  }

  function toast(message, type = 'info', timeout = 4200) {
    const stack = ensureToastStack();
    if (!stack) return;
    const node = document.createElement('div');
    node.className = `toast ${type}`;
    node.textContent = String(message);
    stack.append(node);
    setTimeout(() => {
      node.classList.add('leaving');
      setTimeout(() => node.remove(), 240);
    }, timeout);
  }

  /* ------------------------------------------------------------------ */
  /* Shared navbar / footer / wallet pill                                */
  /* ------------------------------------------------------------------ */

  const NAV_ITEMS = [
    { key: 'markets', href: '/markets', label: 'Markets' },
    { key: 'ecosystem', href: '/ecosystem', label: 'Ecosystem' },
    { key: 'launchpad', href: '/launchpad', label: 'Launchpad' },
    { key: 'bridge', href: '/bridge', label: 'Bridge' },
    { key: 'explorer', href: '/explorer', label: 'Explorer' },
    { key: 'network', href: '/network', label: 'Network' },
    { key: 'docs', href: '/docs', label: 'Docs' },
  ];

  function isRouteActive(href, path) {
    if (href === '/markets') return path === '/markets' || path.startsWith('/coin/');
    if (href === '/explorer') return path === '/explorer' || path.startsWith('/explorer/');
    if (href === '/ecosystem') return path === '/ecosystem' || path === '/schedules';
    return path === href || path.startsWith(`${href}/`);
  }

  function brandInner() {
    return `<img class="brand-mark" src="/assets/edge-mark.svg" alt="" width="26" height="26" /><span class="brand-name">PQSOL</span>`;
  }

  function brandHtml() {
    return `<a class="brand" href="/" aria-label="PQSOL home">${brandInner()}</a>`;
  }

  function initHeader() {
    const header = document.querySelector('header.wrap') || document.querySelector('header');
    if (!header) return;
    const path = currentPath();
    const navHtml = NAV_ITEMS.map((item) => {
      const active = isRouteActive(item.href, path);
      return `<a class="nav-link${active ? ' active' : ''}" href="${item.href}"${active ? ' aria-current="page"' : ''}>${escapeHtml(item.label)}</a>`;
    }).join('');
    header.className = 'site-header';
    header.innerHTML = `<div class="wrap bar">
  ${brandHtml()}
  <button type="button" class="menu-toggle" aria-expanded="false" aria-label="Menu" aria-controls="mainNav">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18"/></svg>
  </button>
  <nav class="nav-links" id="mainNav" aria-label="Primary">${navHtml}</nav>
  <a class="nav-status" id="navSlot" href="/network" title="Current PQSOL slot">Slot —</a>
  <div class="nav-wallet is-blue" id="navWallet">
    <a class="wallet-button" id="walletPill" href="/wallet" aria-label="Wallet">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 8V5a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V6"/><path d="M21 12h-5a2 2 0 0 0 0 4h5"/></svg>
      <span class="wallet-dot" id="walletPillDot"></span>
      <span class="wallet-pill-text" id="walletPillText">Connect wallet</span>
      <span class="wallet-pill-balance" id="walletPillBalance"></span>
    </a>
  </div>
</div>`;
    const toggle = header.querySelector('.menu-toggle');
    const expanded = () => toggle.getAttribute('aria-expanded') === 'true';
    toggle.addEventListener('click', () => toggle.setAttribute('aria-expanded', String(!expanded())));
    header.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && expanded()) {
        toggle.setAttribute('aria-expanded', 'false');
        toggle.focus();
      }
    });
    document.addEventListener('click', (event) => {
      if (expanded() && !header.contains(event.target)) toggle.setAttribute('aria-expanded', 'false');
    });
  }

  function initFooter() {
    const footer = document.querySelector('footer.wrap') || document.querySelector('footer');
    if (!footer) return;
    footer.className = 'site-footer';
    footer.innerHTML = `<div class="wrap foot">
  <div class="foot-row">
    ${brandHtml()}
    <nav class="foot-links" aria-label="Footer">
      <a href="/markets">Markets</a>
      <a href="/ecosystem">Ecosystem</a>
      <a href="/launchpad">Launchpad</a>
      <a href="/bridge">Bridge</a>
      <a href="/schedules">Schedules</a>
      <a href="/wallet">Wallet</a>
      <a href="/explorer">Explorer</a>
      <a href="/network">Network</a>
      <a href="/docs">Docs</a>
      <a href="/bridge-programs.json">bridge-programs.json</a>
    </nav>
  </div>
  <div class="foot-row foot-meta">
    <span>Native gas: $PQSOL (9 decimals)</span>
    <span>Public RPC ${copyPill(rpcUrl(), { title: 'Copy public RPC URL' })}</span>
  </div>
</div>`;
  }

  function initMintStrip() {
    const strip = document.getElementById('mintStrip');
    if (!strip) return;
    if (!strip.closest('main')) document.querySelector('.foot-meta').prepend(strip);
    strip.className = 'mint-line';
    strip.innerHTML = `<img src="/assets/solana.svg" alt="Solana" width="18" height="18" />
      <span id="solanaMintLabel">$PQSOL mainnet mint</span><span id="solanaMintPill">—</span>`;
  }

  async function refreshSharedStatus() {
    if (!hasDOM) return;
    try {
      const results = await Promise.allSettled([apiGet('/api/network'), apiGet('/api/bridge/status')]);
      const net = results[0].status === 'fulfilled' ? results[0].value : null;
      const status = results[1].status === 'fulfilled' ? results[1].value : null;
      const slotEl = document.getElementById('navSlot');
      if (slotEl) {
        slotEl.textContent = net?.slot != null ? `Slot ${fmt.slot(net.slot)}` : 'Slot unavailable';
        slotEl.classList.toggle('online', net?.slot != null && net.status !== 'error');
      }
      const mint = (net && net.mainnetMint) || (status && status.mainnetMint) || '';
      const vault = (status && status.bridgeVaultPda) || '';
      const pill = document.getElementById('solanaMintPill');
      if (pill) {
        document.getElementById('solanaMintLabel').textContent =
          status?.mode === 'simulated'
            ? '$PQSOL mint (simulated)'
            : isValidAddress(mint)
              ? '$PQSOL mainnet mint'
              : 'Genesis bridge vault';
      }
      const targetAddr = isValidAddress(mint) ? mint : vault;
      if (pill && (!targetAddr || pill.dataset.mint !== targetAddr)) {
        pill.dataset.mint = targetAddr;
        pill.innerHTML = isValidAddress(mint)
          ? copyPill(mint, { short: true, mono: true, title: 'Copy Solana Mainnet $PQSOL mint' })
          : isValidAddress(vault)
            ? copyPill(vault, { short: true, mono: true, title: 'Copy PQSOL 1B $PQSOL Bridge Vault PDA' })
            : (net || status ? 'Pending Mainnet mint' : 'Unavailable');
      }
      document.dispatchEvent(new CustomEvent('edge:status', { detail: { net, status } }));
    } catch {}
  }

  const pillState = { address: '', lamports: null, fetchedAt: 0, pending: false };

  function getActiveWalletState() {
    try {
      const wallet = root.EdgeWallet;
      if (wallet && typeof wallet.getActive === 'function') return wallet.getActive();
    } catch {}
    return null;
  }

  function renderPillBalance() {
    if (!hasDOM) return;
    const bal = document.getElementById('walletPillBalance');
    if (!bal) return;
    const active = getActiveWalletState();
    if (!active || !active.address || pillState.address !== active.address) {
      if (!active || !active.address) bal.textContent = '';
      return;
    }
    bal.textContent = pillState.lamports === null ? '' : `${formatPillBalance(pillState.lamports).replace(/ PQSOL$/, '')} $PQSOL`;
  }

  async function refreshHeaderBalance(force = false) {
    if (!hasDOM) return;
    const active = getActiveWalletState();
    if (!active || !active.address) {
      pillState.address = '';
      pillState.lamports = null;
      pillState.fetchedAt = 0;
      renderPillBalance();
      return;
    }
    if (pillState.address !== active.address) {
      pillState.address = active.address;
      pillState.lamports = null;
      pillState.fetchedAt = 0;
    }
    if (!force && pillState.fetchedAt && Date.now() - pillState.fetchedAt < 12000) {
      renderPillBalance();
      return;
    }
    if (pillState.pending) return;
    pillState.pending = true;
    try {
      const result = await rpcCall('getBalance', [active.address, { commitment: 'confirmed' }]);
      const lamports = result && typeof result === 'object' && 'value' in result ? result.value : result;
      const parsed = toBigIntInteger(lamports);
      if (pillState.address === active.address) {
        pillState.lamports = parsed;
        pillState.fetchedAt = Date.now();
      }
    } catch {
      if (pillState.address === active.address) {
        pillState.lamports = null;
        pillState.fetchedAt = Date.now();
      }
    } finally {
      pillState.pending = false;
      renderPillBalance();
    }
  }

  function renderWalletPill() {
    if (!hasDOM) return;
    const pill = document.getElementById('walletPill');
    const navWallet = document.getElementById('navWallet');
    if (!pill) return;
    const dot = document.getElementById('walletPillDot');
    const text = document.getElementById('walletPillText');
    const balance = document.getElementById('walletPillBalance');
    const active = getActiveWalletState();
    if (!active || !active.address) {
      if (navWallet) {
        navWallet.classList.add('is-blue');
        navWallet.classList.remove('is-black');
      }
      if (dot) dot.className = 'wallet-dot';
      if (text) text.textContent = 'Connect wallet';
      if (balance) balance.textContent = '';
      pill.setAttribute('aria-label', 'Wallet — connect a self-custody or external wallet');
      pill.removeAttribute('title');
      pillState.address = '';
      pillState.lamports = null;
      pillState.fetchedAt = 0;
      return;
    }
    if (navWallet) {
      navWallet.classList.add('is-black');
      navWallet.classList.remove('is-blue');
    }
    const kind = active.type === 'self' ? (active.locked ? 'locked' : 'self') : 'external';
    if (dot) dot.className = `wallet-dot ${kind}`;
    if (text) text.textContent = shortAddr(active.address, 4, 4);
    const label =
      active.type === 'self'
        ? `Self-custody · ${active.locked ? 'locked' : 'unlocked'}`
        : active.name || 'External wallet';
    pill.setAttribute('title', `${label} · ${active.address}`);
    pill.setAttribute('aria-label', `Wallet ${active.address} (${label})`);
    if (pillState.address !== active.address) {
      pillState.address = active.address;
      pillState.lamports = null;
      pillState.fetchedAt = 0;
    }
    renderPillBalance();
    refreshHeaderBalance(false);
  }

  /* ------------------------------------------------------------------ */
  /* DOM boot                                                            */
  /* ------------------------------------------------------------------ */

  let sharedBooted = false;

  function initShared() {
    if (!hasDOM || sharedBooted) return;
    sharedBooted = true;
    initHeader();
    initFooter();
    initMintStrip();
    ensureToastStack();
    // Defer the first snapshot until page scripts have registered their listeners.
    if (document.readyState === 'complete') refreshSharedStatus();
    else document.addEventListener('DOMContentLoaded', refreshSharedStatus, { once: true });
    try {
      setInterval(() => {
        if (hasDOM && !document.hidden) refreshSharedStatus();
      }, 10000);
    } catch {}

    document.addEventListener('click', async (event) => {
      const target = event.target && event.target.closest ? event.target.closest('[data-copy]') : null;
      if (!target) return;
      const value = target.getAttribute('data-copy') || '';
      if (!value) return;
      const ok = await copyText(value);
      if (ok) {
        target.classList.add('copied');
        toast('Copied to clipboard', 'success', 1800);
        setTimeout(() => target.classList.remove('copied'), 1200);
      } else {
        toast('Could not copy', 'error');
      }
    });

    try {
      window.addEventListener('edgewallet:change', () => {
        pillState.address = '';
        pillState.lamports = null;
        pillState.fetchedAt = 0;
        renderWalletPill();
      });
    } catch {}

    renderWalletPill();
    try {
      setInterval(() => {
        if (hasDOM && !document.hidden && getActiveWalletState()) refreshHeaderBalance(true);
      }, 15000);
    } catch {}
  }

  if (hasDOM) {
    if (document.readyState === 'loading') document.addEventListener('readystatechange', initShared, { once: true });
    else initShared();
  }

  /* ------------------------------------------------------------------ */
  /* Public namespace                                                    */
  /* ------------------------------------------------------------------ */

  const Edge = {
    EDGE,
    SEEDS,
    DISCRIMINATORS,
    TAGS,
    PROGRAMS,
    PUBLIC_ORIGIN,
    PUBLIC_RPC,
    tokens: EDGE,
    base58Encode,
    base58Decode,
    bytesToBase64,
    base64ToBytes,
    toUint8Array,
    isValidAddress,
    isValidSignature,
    isV2TxId,
    parseAddressBytes,
    toBigIntInteger,
    toU64,
    readU16,
    readU64,
    writeU64,
    writeU32,
    parseUnits,
    toUnitsLenient,
    unitsToDecimalString,
    formatUnits,
    formatDecimalNumber,
    escapeHtml,
    shortAddr,
    shortSig,
    fmt,
    apiGet,
    apiPost,
    rpcCall,
    rpcUrl,
    latestBlockhash,
    loadSolanaWeb3,
    pdaWithSdk,
    deriveBridgePdas,
    deriveAmmPdas,
    deriveAtaWithSdk,
    encodeReturnToMainnet,
    encodeCreateMarket,
    encodeBuy,
    encodeSell,
    instructions: {
      returnToMainnet: encodeReturnToMainnet,
      createMarket: encodeCreateMarket,
      buy: encodeBuy,
      sell: encodeSell,
    },
    quoteBuy,
    quoteSell,
    poolSpotPrice,
    decodeMarketConfig,
    decodePool,
    poolFromApiMarket,
    resolveConfig,
    fetchAccountData,
    fetchOnChainPool,
    fetchOnChainMarketConfig,
    buildReturnToMainnetTx,
    buildSwapTx,
    buildCreateMarketTx,
    buildSystemTransferTx,
    extractTokens,
    safeImageUrl,
    monogramHtml,
    tokenImageHtml,
    copyPill,
    copyText,
    toast,
    txLink,
    addressLink,
    coinLink,
    solscanTx,
    solscanAddress,
    extractConfig: (apiConfig) => ({
      tradeFeeBps: BigInt(pickBigInt(apiConfig, ['tradeFeeBps'], EDGE.defaultTradeFeeBps)),
      burnShareBps: BigInt(pickBigInt(apiConfig, ['burnShareBps'], EDGE.defaultBurnShareBps)),
      launchFeeLamports: toUnitsLenient(apiConfig?.launchFeeEdge ?? 1000, 9) ?? EDGE.defaultLaunchFeeLamports,
      graduationEdgeLamports: toUnitsLenient(apiConfig?.graduationEdge ?? 50_000, 9) ?? EDGE.defaultGraduationEdgeLamports,
      virtualEdgeLamports: toUnitsLenient(apiConfig?.virtualEdgeEdge ?? 15_000, 9) ?? EDGE.defaultVirtualEdgeLamports,
    }),
    refreshHeaderBalance: () => refreshHeaderBalance(true),
    refreshWalletPill: () => renderWalletPill(),
    initShared,
  };

  root.Edge = Edge;
  if (typeof module !== 'undefined' && module.exports) module.exports = Edge;
})(typeof window !== 'undefined' ? window : globalThis);
