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
    minBridgeLamports: 1_000_000_000n,
    minBridgeSplRaw: 1_000_000n,
    minBridgeEdge: '1',
    totalTwinSupplyEdge: '1000000000',
    totalTwinSupplySplRaw: 1_000_000_000_000_000n,
    totalTokenSupplyRaw: 1_000_000_000_000_000n,
    virtualTokenReserves: 1_073_000_000_000_000n,
    defaultTradeFeeBps: 100n,
    defaultBurnShareBps: 8000n,
    defaultLaunchFeeLamports: 1_000_000_000_000n,
    defaultGraduationEdgeLamports: 500_000_000_000_000n,
    defaultVirtualEdgeLamports: 176_437_000_000_000n,
    lamportsPerSignature: 100_000_000n,
    walletRentFloorLamports: 890_880n,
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
      creatorFeeBps: readU16(bytes, 386),
      feeSharingActive: bytes[388] !== 0,
      block0ExtraBurnBps: readU16(bytes, 389),
      block0WindowSlots: bytes[391],
      holderRewardsActive: bytes[392] !== 0,
      feeAuthorityLocked: bytes[393] !== 0,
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
    if (amount < EDGE.minBridgeLamports) throw new Error('Minimum bridge amount is 1 PQSOL.');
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
    const swapKeys = [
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
    ];
    if (Number(options.creatorFeeBps || 0) > 0 && isValidAddress(options.creator)) {
      const poolBytes = parseAddressBytes(pool.address);
      const cfPda = pdaWithSdk(sdk, ammProgramId, ['pq-creator-fee', poolBytes]);
      const cvPda = options.holderRewardsActive
        ? pdaWithSdk(sdk, ammProgramId, ['pq-holder-rewards', poolBytes])
        : options.feeSharingActive
          ? pdaWithSdk(sdk, ammProgramId, ['pool-creator-vault', poolBytes])
          : pdaWithSdk(sdk, ammProgramId, ['creator-vault', parseAddressBytes(options.creator)]);
      swapKeys.push([cfPda.address, false, false], [cvPda.address, false, true]);
    }
    const interfaceIx = makeInstruction(sdk, ammProgramId, swapKeys, data);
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

  function isPqsolDomain() {
    if (!hasDOM) return false;
    const h = (location.hostname || '').toLowerCase();
    return h === 'pqsol.xyz' || h.endsWith('.pqsol.xyz');
  }

  function canonicalTargetForPath(pathOnly) {
    const p = String(pathOnly || '/');
    if (p === '/' || p === '/index.html') return { origin: 'https://pqsol.xyz', path: '/' };
    if (p === '/ecosystem' || p === '/ecosystem.html') return { origin: 'https://pqsol.xyz', path: '/ecosystem' };
    if (p === '/squads' || p === '/squads.html' || p === '/multisig') return { origin: 'https://pqsol.xyz', path: '/squads' };
    if (p === '/wallet' || p === '/wallet.html') return { origin: 'https://lattice.pqsol.xyz', path: '/' };
    if (p === '/bridge' || p === '/bridge.html') return { origin: 'https://torus.pqsol.xyz', path: '/' };
    if (p === '/stake' || p === '/stake.html') return { origin: 'https://stake.pqsol.xyz', path: '/' };
    if (p === '/names' || p === '/names.html') return { origin: 'https://pqns.pqsol.xyz', path: '/' };
    if (p === '/markets' || p === '/markets.html') return { origin: 'https://basis.pqsol.xyz', path: '/' };
    if (p === '/coin' || p.startsWith('/coin/')) return { origin: 'https://basis.pqsol.xyz', path: p };
    if (p === '/launchpad' || p === '/launchpad.html') return { origin: 'https://locus.pqsol.xyz', path: '/' };
    if (p === '/schedules' || p === '/schedules.html') return { origin: 'https://latch.pqsol.xyz', path: '/' };
    if (p === '/explorer' || p === '/explorer.html') return { origin: 'https://pqscan.pqsol.xyz', path: '/' };
    if (p.startsWith('/explorer/')) return { origin: 'https://pqscan.pqsol.xyz', path: p };
    if (p === '/network' || p === '/network.html') return { origin: 'https://pqnode.pqsol.xyz', path: '/' };
    if (p === '/docs' || p === '/docs.html') return { origin: 'https://docs.pqsol.xyz', path: '/' };
    if (p.startsWith('/docs/')) return { origin: 'https://docs.pqsol.xyz', path: p };
    return null;
  }

  function canonicalHref(href) {
    const raw = String(href || '');
    if (!raw.startsWith('/') || raw.startsWith('//') || !isPqsolDomain()) return raw;
    const m = raw.match(/^([^?#]*)(\?[^#]*)?(#.*)?$/);
    const pathOnly = m ? m[1] : raw;
    const qs = (m && m[2]) || '';
    const hash = (m && m[3]) || '';
    const target = canonicalTargetForPath(pathOnly);
    if (!target) return raw;
    const cleanPath = target.path + qs + hash;
    if (hasDOM && location.origin.toLowerCase() === target.origin) return cleanPath;
    return `${target.origin}${cleanPath}`;
  }

  function canonicalizePageLinks(rootEl) {
    if (!hasDOM || !isPqsolDomain()) return;
    const scope = rootEl || document;
    scope.querySelectorAll('a[href^="/"]').forEach((a) => {
      const raw = a.getAttribute('href');
      if (!raw || raw.startsWith('//') || raw === '/bridge-programs.json' || raw.startsWith('/api/')) return;
      const next = canonicalHref(raw);
      if (next !== raw) a.setAttribute('href', next);
    });
  }

  function txLink(sig) {
    return canonicalHref(`/explorer/tx/${encodeURIComponent(sig)}`);
  }

  function addressLink(addr) {
    return canonicalHref(`/explorer/address/${encodeURIComponent(addr)}`);
  }

  function coinLink(mint) {
    return canonicalHref(`/coin/${encodeURIComponent(mint)}`);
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
    const sub = hasDOM ? (location.hostname || '').toLowerCase().match(/^([a-z0-9-]+)\.pqsol\.xyz$/)?.[1] : null;
    if (sub && path === '/') {
      if (href === '/markets') return sub === 'basis';
      if (href === '/launchpad') return sub === 'locus';
      if (href === '/bridge') return sub === 'torus';
      if (href === '/explorer') return sub === 'pqscan';
      if (href === '/network') return sub === 'pqnode';
      if (href === '/docs') return sub === 'docs';
      if (href === '/ecosystem') return sub === 'latch' || sub === 'pqns' || sub === 'stake' || sub === 'squads';
      return false;
    }
    if (href === '/markets') return path === '/markets' || path === '/coin' || path.startsWith('/coin/');
    if (href === '/explorer') return path === '/explorer' || path.startsWith('/explorer/');
    if (href === '/ecosystem') {
      return (
        path === '/ecosystem' ||
        path === '/schedules' ||
        path === '/names' ||
        path === '/stake' ||
        path === '/squads' ||
        path === '/multisig'
      );
    }
    return path === href || path.startsWith(`${href}/`);
  }

  const SUBDOMAIN_BRANDS = {
    lattice: { name: 'Lattice Wallet', logo: '/assets/ecosystem/signet.svg?v=20261226k', home: '/wallet', accent: '#0A0D14' },
    torus: { name: 'TorusBridge', logo: '/assets/ecosystem/span.svg?v=20261226k', home: '/bridge', accent: '#0044FF' },
    locus: { name: 'LocusPad', logo: '/assets/ecosystem/flint.svg?v=20261226k', home: '/launchpad', accent: '#FF4D2E' },
    basis: { name: 'BasisDEX', logo: '/assets/ecosystem/verge.svg?v=20261226k', home: '/markets', accent: '#0D9468' },
    latch: { name: 'Latch', logo: '/assets/ecosystem/cadence.svg?v=20261226k', home: '/schedules', accent: '#6D28D9' },
    stake: { name: 'StakePQ', logo: '/assets/ecosystem/staking.svg?v=20261226k', home: '/stake', accent: '#0891B2' },
    squads: { name: 'PQ Squads', logo: '/assets/ecosystem/cadence.svg?v=20261226k', home: '/squads', accent: '#6366F1' },
    pqns: { name: 'PQNS', logo: '/assets/ecosystem/names.svg?v=20261226k', home: '/names', accent: '#3B38F5' },
    pqscan: { name: 'PQScan', logo: '/assets/ecosystem/edgescan.svg?v=20261226k', home: '/explorer', accent: '#2563EB' },
    pqnode: { name: 'PQNode', logo: '/assets/ecosystem/edgenode.svg?v=20261226k', home: '/network', accent: '#D97706' },
  };

  function detectSubdomainApp() {
    const host = (location.hostname || '').toLowerCase();
    const m = host.match(/^([a-z0-9-]+)\.pqsol\.xyz$/);
    if (!m) return null;
    return SUBDOMAIN_BRANDS[m[1]] || null;
  }

  function applySubdomainFavicon(sub) {
    if (!sub || !sub.logo) return;
    let link = document.querySelector('link[rel="icon"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      link.type = 'image/svg+xml';
      document.head.appendChild(link);
    }
    link.href = sub.logo;
  }

  function brandInner() {
    return `<img class="brand-mark" src="/assets/edge-mark.svg" alt="" width="26" height="26" /><span class="brand-name">PQSOL</span>`;
  }

  function brandHtml() {
    return `<a class="brand" href="${canonicalHref('/')}" aria-label="PQSOL home">${brandInner()}</a>`;
  }

  function initHeader() {
    const header = document.querySelector('header.wrap') || document.querySelector('header');
    if (!header) return;
    const subApp = detectSubdomainApp();
    if (subApp) applySubdomainFavicon(subApp);
    const path = currentPath();
    const navHtml = NAV_ITEMS.map((item) => {
      const active = isRouteActive(item.href, path);
      return `<a class="nav-link${active ? ' active' : ''}" href="${canonicalHref(item.href)}"${active ? ' aria-current="page"' : ''}>${escapeHtml(item.label)}</a>`;
    }).join('');
    const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
    const kbdLabel = isMac ? '⌘K' : 'Ctrl K';
    header.className = 'site-header';
    header.innerHTML = `<div class="wrap bar">
  ${brandHtml()}
  <button type="button" class="menu-toggle" aria-expanded="false" aria-label="Menu" aria-controls="mainNav">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18"/></svg>
  </button>
  <nav class="nav-links" id="mainNav" aria-label="Primary">${navHtml}</nav>
  <button type="button" class="nav-finder-btn" id="finderOpen" aria-label="Quick search (${kbdLabel})" title="Quick jump (${kbdLabel})">
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>
    <span>Jump</span>
    <kbd>${kbdLabel}</kbd>
  </button>
  <div class="nav-slot-wrap" id="navSlotWrap">
    <a class="nav-status" id="navSlot" href="${canonicalHref('/network')}" title="Current PQSOL slot">Slot —</a>
    <div class="wire-popover" id="wirePopover" role="region" aria-label="Live chain telemetry">
      <div class="wire-pop-head">
        <span>PQSOL Agave 5 L1</span>
        <span class="wire-pop-badge" id="wirePopState"><i></i>Syncing</span>
      </div>
      <dl class="wire-pop-grid">
        <div><dt>Head slot</dt><dd id="wirePopSlot">—</dd></div>
        <div><dt>Slot time</dt><dd id="wirePopMs">—</dd></div>
        <div><dt>Finality lag</dt><dd id="wirePopLag">—</dd></div>
        <div><dt>Validators</dt><dd id="wirePopVals">—</dd></div>
      </dl>
      <div class="wire-pop-actions">
        <button type="button" class="wire-pop-copy" data-copy="${escapeHtml(rpcUrl())}">Copy RPC URL</button>
        <a class="wire-pop-link" href="${canonicalHref('/network')}">Telemetry →</a>
      </div>
    </div>
  </div>
  <div class="nav-wallet is-blue" id="navWallet">
    <a class="wallet-button" id="walletPill" href="${canonicalHref('/wallet')}" aria-label="Wallet">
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

  /* ------------------------------------------------------------------ */
  /* #8 Global ⌘K Quick Finder (<dialog>)                                */
  /* ------------------------------------------------------------------ */

  const FINDER_STATIC = [
    { group: 'Apps', title: 'BasisDEX · Markets', desc: 'Live bonding curves and locked AMM pools', href: '/markets', tag: 'DEX' },
    { group: 'Apps', title: 'LocusPad · Launchpad', desc: 'Launch a fixed-supply token in native $PQSOL', href: '/launchpad', tag: 'Launch' },
    { group: 'Apps', title: 'TorusBridge', desc: '1:1 Solana Mainnet SPL ↔ native PQSOL bridge', href: '/bridge', tag: 'Bridge' },
    { group: 'Apps', title: 'Latch · Escrow', desc: 'Conditional & scheduled transfers signed with ML-DSA-44', href: '/schedules', tag: 'Escrow' },
    { group: 'Apps', title: 'PQNS (.pq Names)', desc: 'Human-readable post-quantum name registry', href: '/names', tag: 'PQNS' },
    { group: 'Apps', title: 'Lattice Wallet', desc: 'Create or unlock an ML-DSA-44 self-custody wallet', href: '/wallet', tag: 'Wallet' },
    { group: 'Apps', title: 'StakePQ · Liquid & Native Staking', desc: 'stPQSOL liquid staking & 70% epoch fee loop delegation', href: '/stake', tag: 'Stake' },
    { group: 'Apps', title: 'PQ Squads · Multisig v4', desc: 'Post-quantum M-of-N treasury multisig, spending limits & batches', href: '/squads', tag: 'Multisig' },
    { group: 'Apps', title: 'PQScan Explorer', desc: 'Inspect blocks, accounts, and 0x82 V2 wire proofs', href: '/explorer', tag: 'Explorer' },
    { group: 'Apps', title: 'Ecosystem', desc: 'All live post-quantum protocols on PQSOL', href: '/ecosystem', tag: 'Directory' },
    { group: 'Apps', title: 'Network Telemetry', desc: 'Live 200ms block times, validators, and MTU budget', href: '/network', tag: 'Status' },
    { group: 'Docs', title: 'Docs overview', desc: 'RPC endpoints, V2 wire format, and protocol specs', href: '/docs', tag: 'Docs' },
    { group: 'Docs', title: 'PQNode · Run a validator', desc: 'Join consensus with Agave 5 and Alpenglow', href: '/docs#validators', tag: 'Docs' },
    { group: 'Docs', title: 'Zero-dep pqsol.mjs starter', desc: 'Verify a live ML-DSA-44 block from your terminal', href: '/docs#starter', tag: 'Docs' },
    { group: 'Docs', title: 'TorusBridge transparency', desc: 'Vault PDAs, 2-of-2 signers, and replay protection', href: '/docs#bridge', tag: 'Docs' },
  ];

  function initFinder() {
    if (!hasDOM || document.getElementById('pqFinder')) return;
    const dialog = document.createElement('dialog');
    dialog.id = 'pqFinder';
    dialog.className = 'pq-finder';
    dialog.setAttribute('aria-label', 'Quick finder');
    dialog.innerHTML = `<div class="pq-finder-shell">
  <div class="pq-finder-head">
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>
    <input type="text" role="searchbox" class="pq-finder-input" id="pqFinderInput" placeholder="Jump to app, market, alice.pq, address, V2 tx ID, or slot…" autocomplete="off" spellcheck="false" />
    <button type="button" class="pq-finder-close" id="pqFinderClose" aria-label="Close">ESC</button>
  </div>
  <div class="pq-finder-list" id="pqFinderList" role="listbox"></div>
  <div class="pq-finder-foot">
    <span>↑↓ move · ↵ open</span>
    <span>Supports .pq names, 64-hex V2 tx IDs, addresses &amp; slots</span>
  </div>
</div>`;
    document.body.append(dialog);

    const input = document.getElementById('pqFinderInput');
    const list = document.getElementById('pqFinderList');
    const closeBtn = document.getElementById('pqFinderClose');
    let dynamicMarkets = [];
    let marketsLoaded = false;
    let selectedIndex = 0;

    async function ensureMarkets() {
      if (marketsLoaded) return;
      marketsLoaded = true;
      try {
        const res = await apiGet('/api/markets', { timeout: 6000 });
        const rows = Array.isArray(res?.markets) ? res.markets : Array.isArray(res) ? res : [];
        dynamicMarkets = rows.slice(0, 40).map((m) => ({
          group: 'Markets',
          title: `${m.symbol || 'TOKEN'} · ${m.name || shortAddr(m.mint)}`,
          desc: m.graduated ? 'Locked AMM pool' : `Bonding curve · ${shortAddr(m.mint)}`,
          href: coinLink(m.mint),
          tag: m.graduated ? 'AMM' : 'Curve',
          search: `${m.symbol || ''} ${m.name || ''} ${m.mint || ''}`.toLowerCase(),
        }));
        if (dialog.open) render(input.value);
      } catch {
        marketsLoaded = false;
      }
    }

    function directMatches(raw) {
      const q = String(raw || '').trim();
      if (!q) return [];
      const out = [];
      if (/^[a-z0-9][a-z0-9-]{0,31}\.pq$/i.test(q)) {
        const clean = q.toLowerCase();
        out.push({
          group: 'Direct lookup',
          title: clean,
          desc: 'Resolve or register in PQNS',
          href: `/names?q=${encodeURIComponent(clean.replace(/\.pq$/, ''))}`,
          tag: '.pq',
        });
      }
      if (/^\d{1,12}$/.test(q)) {
        out.push({
          group: 'Direct lookup',
          title: `Slot #${fmt.slot(q)}`,
          desc: 'Inspect block in PQScan Explorer',
          href: `/explorer/block/${encodeURIComponent(q)}`,
          tag: 'Block',
        });
      }
      if (isValidSignature(q)) {
        out.push({
          group: 'Direct lookup',
          title: shortSig(q, 10, 10),
          desc: isV2TxId(q) ? 'Open V2 ML-DSA-44 transaction & wire verifier' : 'Open transaction in PQScan Explorer',
          href: txLink(q),
          tag: isV2TxId(q) ? 'V2 Tx' : 'Tx',
        });
      } else if (isValidAddress(q)) {
        out.push({
          group: 'Direct lookup',
          title: shortAddr(q, 8, 8),
          desc: 'Inspect account or PDA in PQScan Explorer',
          href: addressLink(q),
          tag: 'Address',
        });
      }
      return out;
    }

    function render(rawQuery) {
      const q = String(rawQuery || '').trim().toLowerCase();
      const terms = q ? q.split(/\s+/).filter(Boolean) : [];
      const pool = [...directMatches(rawQuery), ...FINDER_STATIC, ...dynamicMarkets];
      const filtered = terms.length
        ? pool.filter((item) => {
            if (item.group === 'Direct lookup') return true;
            const hay = item.search || `${item.title} ${item.desc} ${item.group} ${item.tag}`.toLowerCase();
            return terms.every((t) => hay.includes(t));
          })
        : pool.slice(0, 18);

      if (!filtered.length) {
        list.innerHTML = `<div class="pq-finder-empty">No matches for “${escapeHtml(rawQuery)}”. Try an app name, .pq handle, address, slot, or 64-hex V2 tx ID.</div>`;
        selectedIndex = 0;
        return;
      }

      if (selectedIndex >= filtered.length) selectedIndex = 0;
      let html = '';
      let lastGroup = '';
      filtered.forEach((item, idx) => {
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          html += `<div class="pq-finder-group">${escapeHtml(item.group)}</div>`;
        }
        html += `<a class="pq-finder-item${idx === selectedIndex ? ' is-selected' : ''}" role="option" aria-selected="${idx === selectedIndex ? 'true' : 'false'}" data-idx="${idx}" href="${escapeHtml(canonicalHref(item.href))}">
  <span class="pq-finder-item-main"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.desc)}</small></span>
  <span class="pq-finder-tag">${escapeHtml(item.tag)}</span>
</a>`;
      });
      list.innerHTML = html;
    }

    function updateSelection(next) {
      const items = [...list.querySelectorAll('.pq-finder-item')];
      if (!items.length) return;
      selectedIndex = ((next % items.length) + items.length) % items.length;
      items.forEach((el, i) => {
        const active = i === selectedIndex;
        el.classList.toggle('is-selected', active);
        el.setAttribute('aria-selected', active ? 'true' : 'false');
        if (active) el.scrollIntoView({ block: 'nearest' });
      });
    }

    function openFinder() {
      if (dialog.open) return;
      selectedIndex = 0;
      input.value = '';
      render('');
      dialog.showModal();
      input.focus();
      ensureMarkets();
    }

    const trigger = document.getElementById('finderOpen');
    if (trigger) trigger.addEventListener('click', openFinder);
    closeBtn.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    input.addEventListener('input', () => {
      selectedIndex = 0;
      render(input.value);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dialog.close();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        updateSelection(selectedIndex + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        updateSelection(selectedIndex - 1);
      } else if (event.key === 'Enter') {
        const active = list.querySelector('.pq-finder-item.is-selected') || list.querySelector('.pq-finder-item');
        if (active) {
          event.preventDefault();
          dialog.close();
          window.location.href = active.getAttribute('href');
        }
      }
    });
    document.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (dialog.open) dialog.close();
        else openFinder();
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* #1 Shared mempool-style FLIP live block strip                       */
  /* ------------------------------------------------------------------ */

  function mountBlockStrip(host, options = {}) {
    if (!hasDOM || !host) return { destroy() {} };
    const keep = Math.max(4, Math.min(18, Number(options.keep) || 10));
    const title = options.title || 'Live block stream';
    const reduceMotion = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const SLIDE_MS = 560;
    const EASE = 'cubic-bezier(0.2, 0.7, 0.2, 1)';
    const VISUAL_INTERVAL_MS = Number(options.visualIntervalMs) || 650;
    const shellClass = options.hero ? 'pq-strip-shell is-hero' : 'pq-strip-shell';

    host.innerHTML = `<section class="${shellClass}" aria-label="${escapeHtml(title)}">
  <div class="pq-strip-head">
    <span class="pq-strip-title"><i class="pq-strip-dot" aria-hidden="true"></i>${escapeHtml(title)}</span>
    <span class="pq-strip-summary" data-strip-summary>Connecting to Agave 5…</span>
  </div>
  <div class="pq-strip" role="region" aria-label="Latest PQSOL slots, newest first">
    <div class="pq-strip-pending">
      <span class="pq-strip-slot">Next slot</span>
      <div class="pq-cube is-pending" data-strip-pending>
        <b>#—</b>
        <span>Finalizing</span>
        <span class="pq-strip-prog" aria-hidden="true"><i data-strip-bar></i></span>
      </div>
      <span class="pq-strip-meta" data-strip-clock>target 200ms</span>
    </div>
    <div class="pq-strip-divider" aria-hidden="true"></div>
    <ol class="pq-strip-track" data-strip-track></ol>
  </div>
</section>`;

    const track = host.querySelector('[data-strip-track]');
    const pendingBox = host.querySelector('[data-strip-pending]');
    const pendingBar = host.querySelector('[data-strip-bar]');
    const pendingClock = host.querySelector('[data-strip-clock]');
    const summaryEl = host.querySelector('[data-strip-summary]');

    let destroyed = false;
    let ws = null;
    let reconnectTimer = null;
    let pollTimer = null;
    let tickTimer = null;
    let headSlot = null;
    let lastAddedAt = 0;
    let slotStartedAt = performance.now();
    let avgSlotMs = 200;
    let blocks = [];
    const v2Slots = new Set();

    function makeItemHtml(b) {
      const slotStr = fmt.slot(b.slot);
      const isV2 = Boolean(b.hasV2 || v2Slots.has(Number(b.slot)));
      const txText = b.txCount === null || b.txCount === undefined ? (isV2 ? 'V2 ML-DSA' : 'finalized') : `${b.txCount} ${b.txCount === 1 ? 'tx' : 'txs'}`;
      const ageText = b.ts ? timeAgo(b.ts) : 'just now';
      return `<li class="pq-strip-item" data-slot="${b.slot}">
  <a class="pq-strip-slot" href="/explorer/block/${b.slot}">#${slotStr}</a>
  <a class="pq-cube${isV2 ? ' has-v2' : ''}" href="/explorer/block/${b.slot}" aria-label="Slot ${slotStr}">
    <b>${isV2 ? '0x82 V2' : 'Agave 5'}</b>
    <span>${escapeHtml(txText)}</span>
    <span>${b.ms ? `${Math.round(b.ms)}ms` : '~200ms'}</span>
  </a>
  <span class="pq-strip-meta" data-ts="${b.ts || Date.now()}">${escapeHtml(ageText)}</span>
</li>`;
    }

    function updatePending() {
      if (!pendingBox) return;
      const next = headSlot !== null ? headSlot + 1 : null;
      const bEl = pendingBox.querySelector('b');
      if (bEl) bEl.textContent = next !== null ? `#${fmt.slot(next)}` : '#—';
      if (summaryEl && headSlot !== null) {
        summaryEl.textContent = `Slot #${fmt.slot(headSlot)} · ~${Math.round(avgSlotMs)}ms/slot · V2 active`;
      }
    }

    function pushBlock(slotNum, meta = {}) {
      const s = Number(slotNum);
      if (!Number.isFinite(s) || s <= 0) return;
      if (headSlot !== null && s <= headSlot) return;
      const prev = headSlot;
      headSlot = s;
      const now = performance.now();
      if (prev !== null && s > prev) {
        const dt = (now - slotStartedAt) / Math.max(1, s - prev);
        if (dt >= 80 && dt <= 2500) avgSlotMs = avgSlotMs * 0.78 + dt * 0.22;
      }
      slotStartedAt = now;
      updatePending();

      // Throttle visual cube insertions so 200ms slots feel crisp instead of frantic
      if (blocks.length > 0 && now - lastAddedAt < VISUAL_INTERVAL_MS && !meta.force) return;
      lastAddedAt = now;

      const entry = {
        slot: s,
        txCount: meta.txCount ?? null,
        hasV2: Boolean(meta.hasV2 || v2Slots.has(s)),
        ms: avgSlotMs,
        ts: meta.ts || Date.now(),
      };

      const before = new Map();
      for (const li of track.children) before.set(li, li.getBoundingClientRect().left);
      const fromLeft = pendingBox ? pendingBox.getBoundingClientRect().left : 0;

      blocks = [entry, ...blocks.filter((x) => x.slot !== s)].slice(0, keep);
      const tpl = document.createElement('template');
      tpl.innerHTML = makeItemHtml(entry);
      const item = tpl.content.firstElementChild;
      track.prepend(item);
      while (track.children.length > keep) track.lastElementChild.remove();

      if (reduceMotion || typeof item.animate !== 'function' || blocks.length < 2) return;
      for (const [li, oldLeft] of before) {
        if (!li.isConnected) continue;
        const dx = oldLeft - li.getBoundingClientRect().left;
        if (dx) li.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: SLIDE_MS, easing: EASE });
      }
      const cube = item.querySelector('.pq-cube');
      if (cube) {
        const dx = fromLeft - cube.getBoundingClientRect().left;
        if (Math.abs(dx) > 4 && Math.abs(dx) < 600) {
          item.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: SLIDE_MS, easing: EASE });
        }
        if (!entry.hasV2) {
          cube.animate(
            [
              { backgroundColor: '#dce7ff', color: '#0b0e14', borderColor: '#0044ff' },
              { backgroundColor: '#dce7ff', color: '#0b0e14', borderColor: '#0044ff', offset: 0.35 },
              { backgroundColor: '#f6f8ff', color: '#000000', borderColor: '#000000' },
            ],
            { duration: SLIDE_MS + 140, easing: 'ease-out' },
          );
        }
      }
    }

    async function seed() {
      try {
        const [netRes, pqRes, samplesRes] = await Promise.allSettled([
          apiGet('/api/network', { timeout: 6000 }),
          apiGet('/api/pq/recent?limit=12', { timeout: 6000 }),
          rpcCall('getRecentPerformanceSamples', [4], { timeout: 6000 }),
        ]);
        if (destroyed) return;
        if (pqRes.status === 'fulfilled' && Array.isArray(pqRes.value?.transactions)) {
          for (const tx of pqRes.value.transactions) {
            if (tx && tx.slot) v2Slots.add(Number(tx.slot));
          }
        }
        if (samplesRes.status === 'fulfilled' && Array.isArray(samplesRes.value) && samplesRes.value.length) {
          let totalSlots = 0;
          let totalSecs = 0;
          for (const s of samplesRes.value) {
            if (s && s.numSlots > 0 && s.samplePeriodSecs > 0) {
              totalSlots += Number(s.numSlots);
              totalSecs += Number(s.samplePeriodSecs);
            }
          }
          if (totalSlots > 0 && totalSecs > 0) avgSlotMs = (totalSecs * 1000) / totalSlots;
        }
        const net = netRes.status === 'fulfilled' ? netRes.value : null;
        const tip = Number(net?.slot);
        if (Number.isFinite(tip) && tip > 0) {
          const initial = [];
          const step = 3;
          for (let i = keep - 1; i >= 0; i--) {
            const s = Math.max(1, tip - i * step);
            initial.push({
              slot: s,
              txCount: null,
              hasV2: v2Slots.has(s),
              ms: avgSlotMs,
              ts: Date.now() - i * step * avgSlotMs,
            });
          }
          headSlot = tip;
          blocks = initial.reverse();
          track.innerHTML = blocks.map(makeItemHtml).join('');
          lastAddedAt = performance.now();
          updatePending();
        }
      } catch {}
    }

    function connectWs() {
      if (destroyed || typeof WebSocket === 'undefined') return;
      try {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${proto}//${location.host}/rpc`);
        ws.addEventListener('open', () => {
          if (destroyed) return;
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slotSubscribe', params: [] }));
        });
        ws.addEventListener('message', (ev) => {
          if (destroyed || document.hidden) return;
          try {
            const msg = JSON.parse(ev.data);
            const slot = msg?.params?.result?.slot;
            if (slot != null) pushBlock(slot);
          } catch {}
        });
        ws.addEventListener('close', () => {
          ws = null;
          if (!destroyed) reconnectTimer = setTimeout(connectWs, 4000);
        });
        ws.addEventListener('error', () => {
          try { ws && ws.close(); } catch {}
        });
      } catch {}
    }

    tickTimer = setInterval(() => {
      if (destroyed || document.hidden) return;
      const elapsed = Math.max(0, performance.now() - slotStartedAt);
      const pct = Math.min(100, (elapsed / Math.max(120, avgSlotMs)) * 100);
      if (pendingBar) pendingBar.style.width = `${pct.toFixed(0)}%`;
      if (pendingClock) pendingClock.textContent = `${Math.min(Math.round(elapsed), Math.round(avgSlotMs))} / ${Math.round(avgSlotMs)}ms`;
      for (const el of track.querySelectorAll('.pq-strip-meta[data-ts]')) {
        el.textContent = timeAgo(Number(el.dataset.ts));
      }
    }, 80);

    pollTimer = setInterval(async () => {
      if (destroyed || document.hidden || (ws && ws.readyState === 1)) return;
      try {
        const slot = await rpcCall('getSlot', [{ commitment: 'confirmed' }], { timeout: 5000 });
        if (slot != null) pushBlock(slot);
      } catch {}
    }, 1500);

    seed().then(() => {
      if (!destroyed) connectWs();
    });

    return {
      pushBlock,
      destroy() {
        destroyed = true;
        clearInterval(tickTimer);
        clearInterval(pollTimer);
        clearTimeout(reconnectTimer);
        try { ws && ws.close(); } catch {}
      },
    };
  }

  function initFooter() {
    const footer = document.querySelector('footer.wrap') || document.querySelector('footer');
    if (!footer) return;
    footer.className = 'site-footer';
    footer.innerHTML = `<div class="wrap foot">
  <div class="foot-row">
    ${brandHtml()}
    <nav class="foot-links" aria-label="Footer">
      <a href="${canonicalHref('/markets')}">Markets</a>
      <a href="${canonicalHref('/ecosystem')}">Ecosystem</a>
      <a href="${canonicalHref('/launchpad')}">Launchpad</a>
      <a href="${canonicalHref('/bridge')}">Bridge</a>
      <a href="${canonicalHref('/names')}">PQNS</a>
      <a href="${canonicalHref('/schedules')}">Latch</a>
      <a href="${canonicalHref('/stake')}">StakePQ</a>
      <a href="${canonicalHref('/wallet')}">Wallet</a>
      <a href="${canonicalHref('/explorer')}">Explorer</a>
      <a href="${canonicalHref('/network')}">Network</a>
      <a href="${canonicalHref('/docs')}">Docs</a>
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
      const results = await Promise.allSettled([
        apiGet('/api/network'),
        apiGet('/api/bridge/status'),
        rpcCall('getRecentPerformanceSamples', [3], { timeout: 6000 }),
      ]);
      const net = results[0].status === 'fulfilled' ? results[0].value : null;
      const status = results[1].status === 'fulfilled' ? results[1].value : null;
      const samples = results[2].status === 'fulfilled' && Array.isArray(results[2].value) ? results[2].value : null;
      const online = net?.slot != null && net.status !== 'error';
      const slotEl = document.getElementById('navSlot');
      if (slotEl) {
        slotEl.textContent = net?.slot != null ? `Slot ${fmt.slot(net.slot)}` : 'Slot unavailable';
        slotEl.classList.toggle('online', online);
      }
      // #9 Populate header live Slot / RPC popover
      const popState = document.getElementById('wirePopState');
      const popSlot = document.getElementById('wirePopSlot');
      const popMs = document.getElementById('wirePopMs');
      const popLag = document.getElementById('wirePopLag');
      const popVals = document.getElementById('wirePopVals');
      if (popState) popState.innerHTML = `<i></i>${online ? 'Live' : 'Offline'}`;
      if (popSlot) popSlot.textContent = net?.slot != null ? `#${fmt.slot(net.slot)}` : '—';
      if (popMs) {
        let msText = '~200 ms';
        if (samples && samples.length) {
          let totalSlots = 0;
          let totalSecs = 0;
          for (const s of samples) {
            if (s && s.numSlots > 0 && s.samplePeriodSecs > 0) {
              totalSlots += Number(s.numSlots);
              totalSecs += Number(s.samplePeriodSecs);
            }
          }
          if (totalSlots > 0 && totalSecs > 0) msText = `${Math.round((totalSecs * 1000) / totalSlots)} ms`;
        }
        popMs.textContent = msText;
      }
      if (popLag) {
        const lag =
          net?.slot != null && net?.finalizedSlot != null
            ? Math.max(0, Number(net.slot) - Number(net.finalizedSlot))
            : null;
        popLag.textContent = lag !== null ? `${lag} ${lag === 1 ? 'slot' : 'slots'}` : '1 slot';
      }
      if (popVals) {
        const vCount = net?.validators?.active ?? net?.validatorCount ?? (Array.isArray(net?.validators) ? net.validators.length : null);
        popVals.textContent = vCount != null ? `${vCount} active` : 'Agave 5';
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

  /* ------------------------------------------------------------------ */
  /* Immersive moving blue-pixel backdrop for on-chain PQSOL apps       */
  /* Derived from the BitoField FBM/grid shader architecture (ONE),     */
  /* implemented in zero-dependency WebGL1 with 2D-canvas fallback.     */
  /* ------------------------------------------------------------------ */

  const ONCHAIN_APP_CLASSES = [
    'page-launchpad',
    'page-markets',
    'page-coin',
    'page-bridge',
    'page-schedules',
    'page-names',
    'page-wallet',
    'page-explorer',
  ];

  function initAppBackdrop() {
    if (!hasDOM || !document.body) return;
    // Standalone branded app sites use their own native product surfaces.
    if (document.body.classList.contains('app-standalone')) return;
    const isApp = ONCHAIN_APP_CLASSES.some((cls) => document.body.classList.contains(cls));
    if (!isApp) return;
    document.body.classList.add('is-onchain-app');
    if (document.querySelector('.pq-app-field')) return;

    const canvas = document.createElement('canvas');
    canvas.className = 'pq-app-field';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.prepend(canvas);

    const reducedMotion = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });

    const VS = `
      attribute vec2 aPos;
      varying vec2 vUv;
      void main() {
        vUv = aPos * 0.5 + 0.5;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }
    `;

    // Layered drifting FBM Perlin field quantized into crisp moving cobalt-blue square pixels,
    // reacting smoothly to time and pointer proximity.
    const FS = `
      precision highp float;
      uniform float uTime;
      uniform vec2 uResolution;
      uniform vec2 uMouse;
      uniform float uPixelSize;
      uniform float uAspect;
      varying vec2 vUv;

      const float PI = 3.14159265359;

      vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
      vec4 permute(vec4 x) { return mod289(((x * 34.0) + 1.0) * x); }
      vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
      vec2 fade(vec2 t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }

      float cnoise(vec2 P) {
        vec4 Pi = floor(P.xyxy) + vec4(0.0, 0.0, 1.0, 1.0);
        vec4 Pf = fract(P.xyxy) - vec4(0.0, 0.0, 1.0, 1.0);
        Pi = mod289(Pi);
        vec4 ix = Pi.xzxz;
        vec4 iy = Pi.yyww;
        vec4 fx = Pf.xzxz;
        vec4 fy = Pf.yyww;
        vec4 i = permute(permute(ix) + iy);
        vec4 gx = fract(i * (1.0 / 41.0)) * 2.0 - 1.0;
        vec4 gy = abs(gx) - 0.5;
        vec4 tx = floor(gx + 0.5);
        gx = gx - tx;
        vec2 g00 = vec2(gx.x, gy.x);
        vec2 g10 = vec2(gx.y, gy.y);
        vec2 g01 = vec2(gx.z, gy.z);
        vec2 g11 = vec2(gx.w, gy.w);
        vec4 norm = taylorInvSqrt(vec4(dot(g00, g00), dot(g01, g01), dot(g10, g10), dot(g11, g11)));
        g00 *= norm.x; g01 *= norm.y; g10 *= norm.z; g11 *= norm.w;
        float n00 = dot(g00, vec2(fx.x, fy.x));
        float n10 = dot(g10, vec2(fx.y, fy.y));
        float n01 = dot(g01, vec2(fx.z, fy.z));
        float n11 = dot(g11, vec2(fx.w, fy.w));
        vec2 fadeXY = fade(Pf.xy);
        vec2 nx = mix(vec2(n00, n01), vec2(n10, n11), fadeXY.x);
        return 2.3 * mix(nx.x, nx.y, fadeXY.y);
      }

      float fbm(vec2 p) {
        float value = 0.0;
        float amp = 0.58;
        for (int i = 0; i < 3; i++) {
          value += amp * (0.5 + 0.5 * cnoise(p));
          p *= 1.85;
          amp *= 0.48;
        }
        return value;
      }

      void main() {
        float grid = floor(uPixelSize);
        vec2 frag = gl_FragCoord.xy;
        vec2 cell = floor(frag / grid);
        vec2 cellUv = (cell + 0.5) * grid / uResolution;
        vec2 local = fract(frag / grid) * 2.0 - 1.0;

        // Smaller, tighter organic clusters moving slowly across the viewport
        vec2 p = vec2(cellUv.x * uAspect, cellUv.y) * 2.4;
        float waveA = fbm(p - vec2(uTime * 0.028, uTime * 0.015));
        float waveB = fbm(p * 1.9 + vec2(uTime * 0.020, -uTime * 0.024));

        // Gentle radial pointer lift
        vec2 cp = vec2(cellUv.x * uAspect, cellUv.y);
        vec2 mp = vec2(uMouse.x * uAspect, uMouse.y);
        float dist = distance(cp, mp) / 0.36;
        float wake = dist < 1.0 ? 0.16 * (0.5 + 0.5 * cos(dist * PI)) : 0.0;

        float tone = clamp(waveA * 0.65 + waveB * 0.35 + wake, 0.0, 1.0);

        // 3 tight tonal shades of the exact same PQSOL cobalt hue (R=0, same G/B ratio)
        vec3 grout = vec3(0.000, 0.082, 0.355); // #00155b dark cobalt grout
        vec3 step1 = vec3(0.000, 0.165, 0.655); // #002aa7 deeper shade
        vec3 step2 = vec3(0.000, 0.220, 0.835); // #0038d5 mid shade
        vec3 step3 = vec3(0.000, 0.278, 1.000); // #0047ff core PQSOL cobalt

        vec3 pixelCol = tone < 0.45 ? step1 : (tone < 0.57 ? step2 : step3);

        // Fixed uniform square tile size (zero thickness change) with thick dark grout
        float d = max(abs(local.x), abs(local.y));
        vec3 col = d < 0.68 ? pixelCol : grout;

        gl_FragColor = vec4(col, 1.0);
      }
    `;

    function run2DFallback() {
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      let w = 0, h = 0, raf = 0;
      const palette = ['#03124a', '#042a9e', '#0044ff', '#3d7eff', '#94c2ff'];
      const resize = () => {
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        w = Math.max(1, window.innerWidth);
        h = Math.max(1, window.innerHeight);
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      };
      resize();
      window.addEventListener('resize', resize, { passive: true });
      const draw = (ms) => {
        const t = reducedMotion ? 0 : ms * 0.001;
        const step = 16;
        ctx.fillStyle = palette[0];
        ctx.fillRect(0, 0, w, h);
        for (let y = 0; y < h; y += step) {
          for (let x = 0; x < w; x += step) {
            const v = Math.sin(x * 0.014 - t * 0.7) * Math.cos(y * 0.014 + t * 0.45)
              + Math.sin((x + y) * 0.009 - t * 0.55) * 0.6;
            const lvl = v > 1.05 ? 4 : v > 0.55 ? 3 : v > 0.05 ? 2 : v > -0.45 ? 1 : 0;
            if (!lvl) continue;
            const sz = lvl >= 3 ? 12 : lvl === 2 ? 10 : 7;
            const pad = (step - sz) * 0.5;
            ctx.fillStyle = palette[lvl];
            ctx.fillRect(x + pad, y + pad, sz, sz);
          }
        }
        if (!reducedMotion && !document.hidden) raf = requestAnimationFrame(draw);
      };
      raf = requestAnimationFrame(draw);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && !reducedMotion) raf = requestAnimationFrame(draw);
        else cancelAnimationFrame(raf);
      });
    }

    if (!gl) {
      run2DFallback();
      return;
    }

    function compile(type, src) {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    }

    const vs = compile(gl.VERTEX_SHADER, VS);
    const fs = compile(gl.FRAGMENT_SHADER, FS);
    const prog = vs && fs ? gl.createProgram() : null;
    if (!prog) {
      run2DFallback();
      return;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      run2DFallback();
      return;
    }
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const locPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

    const uTime = gl.getUniformLocation(prog, 'uTime');
    const uRes = gl.getUniformLocation(prog, 'uResolution');
    const uMouse = gl.getUniformLocation(prog, 'uMouse');
    const uPx = gl.getUniformLocation(prog, 'uPixelSize');
    const uAspect = gl.getUniformLocation(prog, 'uAspect');

    let mx = 0.5, my = 0.5, tmx = 0.5, tmy = 0.5;
    let raf = 0;
    const startAt = performance.now();

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const w = Math.max(1, window.innerWidth);
      const h = Math.max(1, window.innerHeight);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uAspect, w / h);
      gl.uniform1f(uPx, Math.max(12, Math.round(14 * dpr)));
    };

    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener('pointermove', (e) => {
      tmx = e.clientX / Math.max(1, window.innerWidth);
      tmy = 1 - e.clientY / Math.max(1, window.innerHeight);
    }, { passive: true });

    resize();

    const frame = (now) => {
      mx += (tmx - mx) * 0.08;
      my += (tmy - my) * 0.08;
      gl.uniform1f(uTime, reducedMotion ? 1.2 : (now - startAt) * 0.001);
      gl.uniform2f(uMouse, mx, my);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (!reducedMotion && !document.hidden) raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !reducedMotion) raf = requestAnimationFrame(frame);
      else cancelAnimationFrame(raf);
    });
  }

  function initAppTabs() {
    if (!hasDOM) return;
    const navs = document.querySelectorAll('[data-app-tabs]');
    if (!navs.length) return;
    const panels = [...document.querySelectorAll('[data-tab-panel]')];
    if (!panels.length) return;
    const buttons = [...document.querySelectorAll('[data-app-tabs] [data-tab]')];
    const valid = new Set(panels.map((p) => p.getAttribute('data-tab-panel')));

    function activate(tabName) {
      if (!valid.has(tabName)) return;
      buttons.forEach((b) => {
        const on = b.getAttribute('data-tab') === tabName;
        b.setAttribute('aria-selected', String(on));
        b.classList.toggle('is-active', on);
      });
      panels.forEach((p) => {
        const on = p.getAttribute('data-tab-panel') === tabName;
        p.hidden = !on;
      });
      // Never pollute the address bar with #tab hashtags
      if (location.hash && valid.has(location.hash.replace(/^#/, '').toLowerCase())) {
        try {
          history.replaceState(null, '', location.pathname + location.search);
        } catch {}
      }
      window.scrollTo({ top: 0, behavior: 'instant' });
    }

    buttons.forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        activate(b.getAttribute('data-tab'));
      });
    });

    document.querySelectorAll('[data-goto-tab]').forEach((el) => {
      el.addEventListener('click', (e) => {
        const target = el.getAttribute('data-goto-tab');
        if (valid.has(target)) {
          e.preventDefault();
          activate(target);
        }
      });
    });

    const fromHash = () => {
      const h = (location.hash || '').replace(/^#/, '').toLowerCase();
      if (valid.has(h)) return activate(h);
      if (h === 'pq-lab' && valid.has('inspector')) return activate('inspector');
      if (h === 'reserves' && valid.has('reserves')) return activate('reserves');
    };

    window.addEventListener('hashchange', fromHash);
    fromHash();
  }

  function observeDynamicLinks() {
    if (!hasDOM || !isPqsolDomain() || typeof MutationObserver === 'undefined') return;
    const main = document.querySelector('main');
    if (!main) return;
    let scheduled = false;
    const obs = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        canonicalizePageLinks(main);
      });
    });
    obs.observe(main, { childList: true, subtree: true });
  }

  function initShared() {
    if (!hasDOM || sharedBooted) return;
    sharedBooted = true;
    initAppBackdrop();
    initHeader();
    initFinder();
    initFooter();
    initMintStrip();
    ensureToastStack();
    canonicalizePageLinks(document);
    observeDynamicLinks();
    initAppTabs();
    // Defer the first snapshot until page scripts have registered their listeners.
    if (document.readyState === 'complete') refreshSharedStatus();
    else document.addEventListener('DOMContentLoaded', () => { canonicalizePageLinks(document); initAppTabs(); refreshSharedStatus(); }, { once: true });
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
  /* Native stake transaction builders                                   */
  /* ------------------------------------------------------------------ */

  const STAKE_PROGRAM_ID = 'Stake11111111111111111111111111111111111111';
  const STAKE_ACCOUNT_RENT_LAMPORTS = 2_282_880n;

  function stakePublicKey(sdk, value, label) {
    try {
      return value instanceof sdk.PublicKey ? value : new sdk.PublicKey(String(value || ''));
    } catch {
      throw new Error(`Invalid ${label}.`);
    }
  }

  function mergeStakeTransactions(sdk, feePayer, blockhash, parts) {
    const tx = new sdk.Transaction();
    tx.feePayer = feePayer;
    tx.recentBlockhash = blockhash;
    for (const part of parts) tx.add(...part.instructions);
    return tx;
  }

  async function buildDelegateStakeTx(options = {}) {
    const { payer, votePubkey, lamports } = options;
    if (!isValidAddress(payer)) throw new Error('Connect a wallet first.');
    if (!isValidAddress(votePubkey)) throw new Error('Select a validator vote account.');
    const amount = toU64(lamports, 'lamports');
    const rentLamports = toU64(options.rentLamports ?? STAKE_ACCOUNT_RENT_LAMPORTS, 'rentLamports');
    if (amount < 1_000_000_000n) throw new Error('Minimum delegation is 1 PQSOL.');
    const total = amount + rentLamports;
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Delegation amount is too large.');
    const sdk = await loadSolanaWeb3();
    const payerPk = stakePublicKey(sdk, payer, 'payer address');
    const votePk = stakePublicKey(sdk, votePubkey, 'validator vote account');
    const stakeKeypair = sdk.Keypair.generate();
    const createTx = sdk.StakeProgram.createAccount({
      fromPubkey: payerPk,
      stakePubkey: stakeKeypair.publicKey,
      authorized: new sdk.Authorized(payerPk, payerPk),
      lockup: new sdk.Lockup(0, 0, payerPk),
      lamports: Number(total),
    });
    const delegateTx = sdk.StakeProgram.delegate({
      stakePubkey: stakeKeypair.publicKey,
      authorizedPubkey: payerPk,
      votePubkey: votePk,
    });
    const blockhash = options.blockhash || (await latestBlockhash());
    const tx = mergeStakeTransactions(sdk, payerPk, blockhash, [createTx, delegateTx]);
    return { tx, stakeKeypair, stakeAccount: stakeKeypair.publicKey.toBase58() };
  }

  async function buildDeactivateStakeTx(options = {}) {
    const { payer, stakeAccount } = options;
    if (!isValidAddress(payer)) throw new Error('Connect a wallet first.');
    if (!isValidAddress(stakeAccount)) throw new Error('Invalid stake account.');
    const sdk = await loadSolanaWeb3();
    const payerPk = stakePublicKey(sdk, payer, 'payer address');
    const stakePk = stakePublicKey(sdk, stakeAccount, 'stake account');
    const part = sdk.StakeProgram.deactivate({ stakePubkey: stakePk, authorizedPubkey: payerPk });
    const blockhash = options.blockhash || (await latestBlockhash());
    return { tx: mergeStakeTransactions(sdk, payerPk, blockhash, [part]) };
  }

  async function buildWithdrawStakeTx(options = {}) {
    const { payer, stakeAccount, toPubkey, lamports } = options;
    if (!isValidAddress(payer)) throw new Error('Connect a wallet first.');
    if (!isValidAddress(stakeAccount)) throw new Error('Invalid stake account.');
    if (!isValidAddress(toPubkey)) throw new Error('Invalid withdrawal recipient.');
    const amount = toU64(lamports, 'lamports');
    if (amount <= 0n) throw new Error('Withdraw amount must be greater than zero.');
    if (amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Withdraw amount is too large.');
    const sdk = await loadSolanaWeb3();
    const payerPk = stakePublicKey(sdk, payer, 'payer address');
    const stakePk = stakePublicKey(sdk, stakeAccount, 'stake account');
    const toPk = stakePublicKey(sdk, toPubkey, 'withdrawal recipient');
    const part = sdk.StakeProgram.withdraw({
      stakePubkey: stakePk,
      authorizedPubkey: payerPk,
      toPubkey: toPk,
      lamports: Number(amount),
    });
    const blockhash = options.blockhash || (await latestBlockhash());
    return { tx: mergeStakeTransactions(sdk, payerPk, blockhash, [part]) };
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
    buildTxFromApiInstructions: async (ixOrList, payer, options = {}) => {
      const sdk = await loadSolanaWeb3();
      const list = Array.isArray(ixOrList) ? ixOrList : [ixOrList];
      const tx = new sdk.Transaction();
      tx.feePayer = new sdk.PublicKey(payer);
      tx.recentBlockhash = options.blockhash || (await latestBlockhash());
      for (const item of list) {
        if (!item) continue;
        const meta = item.instruction && typeof item.instruction === 'object' ? item.instruction : item;
        const dataBytes = meta.dataBase64
          ? base64ToBytes(meta.dataBase64)
          : toUint8Array(meta.data || new Uint8Array(0));
        tx.add(
          new sdk.TransactionInstruction({
            programId: new sdk.PublicKey(meta.programId),
            keys: (meta.keys || []).map((k) => ({
              pubkey: new sdk.PublicKey(k.pubkey),
              isSigner: Boolean(k.isSigner),
              isWritable: Boolean(k.isWritable),
            })),
            data: dataBytes,
          })
        );
      }
      return tx;
    },
    STAKE_PROGRAM_ID,
    STAKE_ACCOUNT_RENT_LAMPORTS,
    LAMPORTS_PER_SIGNATURE: EDGE.lamportsPerSignature,
    WALLET_RENT_FLOOR: EDGE.walletRentFloorLamports,
    buildDelegateStakeTx,
    buildDeactivateStakeTx,
    buildWithdrawStakeTx,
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
      launchFeeLamports: toUnitsLenient(apiConfig?.launchFeeEdge, 9) ?? EDGE.defaultLaunchFeeLamports,
      graduationEdgeLamports: toUnitsLenient(apiConfig?.graduationEdge, 9) ?? EDGE.defaultGraduationEdgeLamports,
      virtualEdgeLamports: toUnitsLenient(apiConfig?.virtualEdgeEdge, 9) ?? EDGE.defaultVirtualEdgeLamports,
    }),
    refreshHeaderBalance: () => refreshHeaderBalance(true),
    refreshWalletPill: () => renderWalletPill(),
    mountBlockStrip,
    initShared,
  };

  root.Edge = Edge;
  if (typeof module !== 'undefined' && module.exports) module.exports = Edge;
})(typeof window !== 'undefined' ? window : globalThis);
