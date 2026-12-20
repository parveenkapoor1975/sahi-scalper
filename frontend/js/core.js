'use strict';
/* ===== core.js — constants, shared state, formatting, bucket maths, indicator maths ===== */

const IST = 19800;                       // UTC+05:30 in seconds
const SESSION_OPEN_SEC = 9 * 3600 + 15 * 60;
const SESSION_CLOSE_SEC = 15 * 3600 + 30 * 60;

// Fallback values for offline SIM mode. In LIVE/MOCK mode the backend overrides lot/step/id.
const CFG = {
  NIFTY:     { open: 24500, step: 50,  lot: 65, vol: 7,  mult: 0.52, label: 'NIFTY 50', id: null },
  BANKNIFTY: { open: 52000, step: 100, lot: 30, vol: 18, mult: 0.45, label: 'BANKNIFTY', id: null },
  SENSEX:    { open: 81000, step: 100, lot: 25, vol: 26, mult: 0.42, label: 'SENSEX', id: null }
};
const TFS = {
  '1m':  { bars: 300, bucketSec: 60,       volMult: 1.0,   freq: 0.09,  phase: 0.2 },
  '5m':  { bars: 300, bucketSec: 300,      volMult: 2.5,   freq: 0.06,  phase: 1.4 },
  '15m': { bars: 300, bucketSec: 900,      volMult: 4.8,   freq: 0.045, phase: 2.7 },
  '1h':  { bars: 300, bucketSec: 3600,     volMult: 9.0,   freq: 0.032, phase: 4.1 },
  '4h':  { bars: 300, bucketSec: 14400,    volMult: 16.5,  freq: 0.025, phase: 5.2 },
  '1D':  { bars: 300, bucketSec: 86400,    volMult: 36.0,  freq: 0.02,  phase: 6.5, cal: true },
  '1W':  { bars: 300, bucketSec: 604800,   volMult: 78.0,  freq: 0.016, phase: 7.8, cal: true },
  '1M':  { bars: 300, bucketSec: 2592000,  volMult: 165.0, freq: 0.013, phase: 9.1, cal: true },
  '1Y':  { bars: 260, bucketSec: 31536000, volMult: 420.0, freq: 0.01,  phase: 10.4, cal: true }
};
const MAX_CANDLES = 340;

const DEFAULT_IND = {
  ema9:  { label: 'EMA 1',      enabled: true,  period: 9,  color: '#38bdf8' },
  ema21: { label: 'EMA 2',      enabled: true,  period: 21, color: '#f59e0b' },
  vwap:  { label: 'VWAP',       enabled: true,  color: '#c084fc' },
  st:    { label: 'SuperTrend', enabled: false, period: 7,  mult: 2.5 },
  kl:    { label: 'Key Levels', enabled: false },
  fib:   { label: 'Auto Fib',   enabled: false },
  frac:  { label: 'Fractals',   enabled: false },
  rsi:   { label: 'RSI+Div',    enabled: false, period: 14, ob: 70, os: 30 },
  ao:    { label: 'AO',         enabled: false },
  cmf:   { label: 'CMF',        enabled: false, period: 14 },
  ob:    { label: 'Order Block', enabled: false, mult: 1.4 },
  fvg:   { label: 'FVG',        enabled: false, width: 4 },
  ut:    { label: 'UT Bot',     enabled: false, period: 1,  mult: 1.6 },
  fii:   { label: 'FII/DII',    enabled: false, mult: 1.45 }
};
let indCfg = JSON.parse(JSON.stringify(DEFAULT_IND));
let editingIndKey = null;

let activeIdx = 'NIFTY', activeTF = '1m', mode = 'SPOT', tab = 'POS', simSpeed = 1;
let candleZoom = 1.0, panX = 0, followLive = true;
let limitTargetKey = null, activeLineDrag = null;
const AXIS_W = 74;                        // width of the right-hand price axis (px)
let crosshairPos = { cid: null, x: 0, y: 0, price: 0, ts: 0, active: false };
let sheetCtx = null, editingHLine = null, nextHLineId = 1, nextOid = 1;
const hLines = {};                        // user horizontal lines, keyed per instrument: "NIFTY|SPOT|IDX", "NIFTY|25750|CE"
let simEpochSec = Math.floor(Date.now() / 1000);
const MIN_SCALE = 0.02, MAX_SCALE = 25.0, MIN_ZOOM = 0.22, MAX_ZOOM = 6.0;
const viewState = {
  c1: { pan: 0, scale: 1.0, locked: false },
  c2: { pan: 0, scale: 1.0, locked: false },
  c3: { pan: 0, scale: 1.0, locked: false }
};
let activeStrat = null, orbRange = null;
let margin = 200000, realizedPnl = 0, fees = 0, nextId = 1;
let positions = [], orders = [], trades = [];
const markets = {}, chartMeta = {};

/* data source: 'SIM' (offline random data) | 'LIVE' (Sahi) | 'MOCK' (backend demo feed) */
let dataMode = 'SIM';
const isRemote = () => dataMode !== 'SIM';

const $ = (id) => document.getElementById(id);

/* ---------- time / bucket helpers (all intraday buckets align to 09:15 IST) ---------- */
function istDate(epochSec) { return new Date((epochSec + IST) * 1000); }

function bucketStart(tf, epochSec) {
  const cfg = TFS[tf];
  if (!cfg.cal) {
    return Math.floor((epochSec + IST - SESSION_OPEN_SEC) / cfg.bucketSec) * cfg.bucketSec + SESSION_OPEN_SEC - IST;
  }
  const d = istDate(epochSec);
  let ms;
  if (tf === '1D') ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  else if (tf === '1W') {
    const back = (d.getUTCDay() + 6) % 7; // Monday = 0
    ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back);
  } else if (tf === '1M') ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  else ms = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.floor(ms / 1000) - IST;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

function fmtTimeFromEpoch(epochSec) {
  const d = istDate(epochSec);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
function fmtClockSec(epochSec) {
  const d = istDate(epochSec);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}
function fmtDayMonthTime(epochSec) {
  const d = istDate(epochSec);
  return `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${fmtTimeFromEpoch(epochSec)}`;
}
/* label shown by the crosshair: intraday bars show date + time, calendar bars show the date only */
function fmtCrossTime(epochSec, tf) {
  if (!TFS[tf].cal) return fmtDayMonthTime(epochSec);
  const d = istDate(epochSec), y = d.getUTCFullYear();
  if (tf === '1Y') return String(y);
  if (tf === '1M') return `${MONTHS[d.getUTCMonth()]} ${y}`;
  return `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${y}`;
}
const istDayKey = (epochSec) => Math.floor((epochSec + IST) / 86400);
function fmtAxisTime(epochSec, tf) {
  if (!TFS[tf].cal) return fmtDayMonthTime(epochSec);
  const d = istDate(epochSec);
  if (tf === '1Y') return String(d.getUTCFullYear());
  if (tf === '1M') return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
  return `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]}`;
}
function marketOpenAt(epochSec) {
  const d = istDate(epochSec);
  if (d.getUTCDay() === 0 || d.getUTCDay() === 6) return false;
  const s = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  return s >= SESSION_OPEN_SEC && s < SESSION_CLOSE_SEC;
}
function fmtCountdown(secLeft) {
  const s = Math.max(0, Math.floor(secLeft));
  if (s >= 86400) return `${Math.floor(s / 86400)}d${pad2(Math.floor((s % 86400) / 3600))}h`;
  if (s >= 3600) return `${pad2(Math.floor(s / 3600))}h${pad2(Math.floor((s % 3600) / 60))}m`;
  return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
}
function fmtVol(v) {
  if (v >= 1e7) return `${(v / 1e7).toFixed(1)}Cr`;
  if (v >= 1e5) return `${(v / 1e5).toFixed(1)}L`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return `${Math.round(v)}`;
}
const nowT = () => fmtTimeFromEpoch(simEpochSec);

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}
function setBanner(text, isErr) {
  const b = $('banner');
  if (!text) { b.hidden = true; return; }
  $('bannerText').textContent = text;
  b.classList.toggle('err', !!isErr);
  b.hidden = false;
}

/* ---------- indicator maths ---------- */
function ema(arr, p) {
  const out = [], k = 2 / (p + 1);
  let prev = arr[0]?.c || 0;
  arr.forEach((d, i) => { prev = i === 0 ? d.c : d.c * k + prev * (1 - k); out.push(prev); });
  return out;
}
function vwap(arr) {
  let pv = 0, vol = 0;
  return arr.map((d) => { const t = (d.h + d.l + d.c) / 3; pv += t * d.v; vol += d.v; return vol ? pv / vol : d.c; });
}
function rsi(arr, p = 14) {
  if (arr.length <= p) return 50;
  let g = 0, l = 0;
  for (let i = arr.length - p; i < arr.length; i++) { const df = arr[i].c - arr[i - 1].c; if (df >= 0) g += df; else l -= df; }
  if (!l) return 100;
  return 100 - 100 / (1 + (g / p) / (l / p));
}
function superTrend(arr, p = 7, mult = 2.5) {
  const out = []; let up = -Infinity, dn = Infinity, dir = 1;
  arr.forEach((d, i) => {
    const tr = i === 0 ? d.h - d.l : Math.max(d.h - d.l, Math.abs(d.h - arr[i - 1].c), Math.abs(d.l - arr[i - 1].c));
    const hl2 = (d.h + d.l) / 2, cup = hl2 + mult * tr, cdn = hl2 - mult * tr;
    up = (cup < up || arr[i - 1]?.c > up) ? cup : up;
    dn = (cdn > dn || arr[i - 1]?.c < dn) ? cdn : dn;
    if (i > 0) { if (dir === -1 && d.c > up) dir = 1; else if (dir === 1 && d.c < dn) dir = -1; }
    out.push({ val: dir === 1 ? dn : up, dir });
  });
  return out;
}
function ao(arr) {
  const mid = arr.map((d) => (d.h + d.l) / 2);
  const sma = (a, p) => a.map((_, i) => a.slice(Math.max(0, i - p + 1), i + 1).reduce((x, y) => x + y, 0) / Math.min(i + 1, p));
  const s5 = sma(mid, 5), s34 = sma(mid, 34);
  return mid.map((_, i) => s5[i] - s34[i]);
}
function cmf(arr, p = 14) {
  const slice = arr.slice(-p); let mfv = 0, vol = 0;
  slice.forEach((d) => { const rng = Math.max(0.01, d.h - d.l); mfv += (((d.c - d.l) - (d.h - d.c)) / rng) * d.v; vol += d.v; });
  return vol ? mfv / vol : 0;
}
