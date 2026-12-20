'use strict';
/* ===== data.js — SIM generator, remote (backend/Sahi) loaders, WebSocket client, tick loop ===== */

const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

function bucketIdFor(epochSec, tf) { return bucketStart(tf, epochSec); }

function nextBucketStart(tf, epochSec) {
  const start = bucketStart(tf, epochSec), cfg = TFS[tf];
  if (!cfg.cal) return start + cfg.bucketSec;
  if (tf === '1D') return start + 86400;
  if (tf === '1W') return start + 604800;
  const d = istDate(start);
  const ms = tf === '1M' ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) : Date.UTC(d.getUTCFullYear() + 1, 0, 1);
  return Math.floor(ms / 1000) - IST;
}

/* ---------------------------------------------------------------- SIM generator */
function makeCandle(o, c, w, bucketId, ts) {
  const h = Math.max(o, c) + Math.random() * w, l = Math.min(o, c) - Math.random() * w;
  const volSpike = Math.random() > 0.88 ? 3.2 : 1;
  return { o, c, h, l, v: (50 + Math.random() * 180) * volSpike, bucketId, ts };
}
function buildTFSeries(base, vol, tf, nowSec) {
  const tfCfg = TFS[tf], arr = []; let cur = base;
  const curStart = bucketIdFor(nowSec, tf);
  for (let i = 0; i < tfCfg.bars; i++) {
    const age = tfCfg.bars - 1 - i;
    const ts = age === 0 ? curStart : curStart - age * tfCfg.bucketSec;
    const wave = Math.sin(i * tfCfg.freq + tfCfg.phase) * vol * 0.75 + Math.cos(i * tfCfg.freq * 2.3) * vol * 0.35;
    const noise = (Math.random() - 0.5) * vol * 0.9;
    const nxt = Math.max(5, cur + wave * 0.28 + noise);
    arr.push(makeCandle(cur, nxt, vol * 0.65, ts, ts));
    cur = nxt;
  }
  return arr;
}
/* shift a whole series so its last close equals `price` (keeps all timeframes coherent) */
function anchorSeries(arr, price) {
  const off = price - arr[arr.length - 1].c;
  arr.forEach((d) => { d.o = Math.max(0.5, d.o + off); d.h = Math.max(0.5, d.h + off); d.l = Math.max(0.5, d.l + off); d.c = Math.max(0.5, d.c + off); });
  return arr;
}
function initSimIdx(sym) {
  const c = CFG[sym], strikes = [-4, -3, -2, -1, 0, 1, 2, 3, 4].map((i) => c.open + i * c.step), chain = {}, tfHist = {};
  tfHist['1m'] = buildTFSeries(c.open, c.vol, '1m', simEpochSec);
  const spot = tfHist['1m'][tfHist['1m'].length - 1].c;
  Object.keys(TFS).forEach((tf) => {
    if (tf !== '1m') tfHist[tf] = anchorSeries(buildTFSeries(c.open, c.vol * TFS[tf].volMult, tf, simEpochSec), spot);
  });
  strikes.forEach((k) => {
    const diff = spot - k;
    const ce = Math.max(10, 125 + diff * c.mult + Math.random() * 4);
    const pe = Math.max(10, 120 - diff * c.mult + Math.random() * 4);
    chain[k] = {
      ce, pe, ceId: null, peId: null,
      ceOI: (20 + Math.random() * 50).toFixed(1) + 'L', peOI: (20 + Math.random() * 50).toFixed(1) + 'L',
      ceHist: anchorSeries(buildTFSeries(ce, 1.2 * Math.sqrt(TFS[activeTF].volMult), activeTF, simEpochSec), ce),
      peHist: anchorSeries(buildTFSeries(pe, 1.2 * Math.sqrt(TFS[activeTF].volMult), activeTF, simEpochSec), pe)
    };
  });
  markets[sym] = { spot, strikes, chain, tfHist, selectedStrike: c.open, prevClose: c.open, remote: false, expiry: null };
}
function rebuildOptionHistForTF(sym, tf) {
  const m = markets[sym];
  Object.values(m.chain).forEach((s) => {
    if (isRemote()) { s.ceHist = null; s.peHist = null; return; }
    const v = 1.2 * Math.sqrt(TFS[tf].volMult);
    s.ceHist = anchorSeries(buildTFSeries(s.ce, v, tf, simEpochSec), s.ce);
    s.peHist = anchorSeries(buildTFSeries(s.pe, v, tf, simEpochSec), s.pe);
  });
}

/* shared candle update used by SIM ticks and live ticks */
function updateSeriesBucket(arr, bucketId, ts, newPrice, addVol) {
  const last = arr[arr.length - 1];
  if (!last || last.bucketId !== bucketId) {
    const open = last ? last.c : newPrice;
    arr.push({ o: open, c: newPrice, h: Math.max(open, newPrice), l: Math.min(open, newPrice), v: addVol || 0, bucketId, ts });
    if (arr.length > MAX_CANDLES) arr.shift();
    return;
  }
  last.c = newPrice;
  if (newPrice > last.h) last.h = newPrice;
  if (newPrice < last.l) last.l = newPrice;
  last.v += addVol || 0;
}

function simulate(steps) {
  const tfKeys = Object.keys(TFS);
  for (let i = 0; i < steps; i++) {
    const now = simEpochSec - steps + i + 1;
    const bIds = {}; tfKeys.forEach((tf) => { bIds[tf] = bucketIdFor(now, tf); });
    Object.keys(CFG).forEach((sym) => {
      const c = CFG[sym], m = markets[sym];
      const d = gauss() * c.vol * 0.13 + (c.open - m.spot) * 0.00002 * c.open / 1000;
      m.spot = Math.max(10, m.spot + d);
      tfKeys.forEach((tf) => updateSeriesBucket(m.tfHist[tf], bIds[tf], bIds[tf], m.spot, 130 * Math.random() / TFS[tf].bucketSec));
      m.strikes.forEach((k) => {
        const s = m.chain[k];
        const delta = Math.min(0.95, Math.max(0.05, 0.5 + (m.spot - k) / (c.step * 8)));
        s.ce = Math.max(0.5, s.ce + d * delta + gauss() * 0.05);
        s.pe = Math.max(0.5, s.pe - d * (1 - delta) + gauss() * 0.05);
        updateSeriesBucket(s.ceHist, bIds[activeTF], bIds[activeTF], s.ce, 130 * Math.random() / TFS[activeTF].bucketSec);
        updateSeriesBucket(s.peHist, bIds[activeTF], bIds[activeTF], s.pe, 130 * Math.random() / TFS[activeTF].bucketSec);
      });
    });
  }
}

/* ---------------------------------------------------------------- remote (backend) */
const remote = {
  ws: null, wsOk: false, idMap: new Map(), lastVol: new Map(), subscribed: '', optPending: new Set(), optBackoff: new Map(),
  entering: false, offlineMsg: null, chainTimer: null,
  gen: 0,              // bumped on every data-source switch; late responses from the old source are dropped
  switching: false,    // a user-chosen switch is in progress (trading is paused)
  connecting: null,    // 'MOCK' | 'LIVE' while waiting for the backend
  failedSrc: 'LIVE',   // which source the SIM fallback is standing in for
  available: null,     // { mock, live } from /api/status
  backendUp: null      // null = unknown, true / false after probing
};
let userSource = null; // null = follow whatever the backend runs; 'SIM' | 'MOCK' | 'LIVE' once the user picks from the pill menu
const LOADING_TEXT = 'Loading live data…';
const FATAL_CODES = new Set(['key_not_approved', 'auth_failed', 'account_locked', 'invalid_totp', 'not_configured', 'maintenance']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function setLoading(text) { const el = $('loading'); el.textContent = text || LOADING_TEXT; el.hidden = !text; }

async function apiGet(path, init) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(path, { cache: 'no-store', signal: ctl.signal, ...(init || {}) });
    let body = null; try { body = await r.json(); } catch (_) { /* non-JSON error body */ }
    if (!r.ok) {
      const msg = body?.error?.message || (typeof body?.detail === 'string' ? body.detail : '') || `Request failed (${r.status})`;
      throw Object.assign(new Error(msg), { code: body?.error?.code || null });
    }
    return body;
  } finally { clearTimeout(to); }
}
const apiPost = (path, body) => apiGet(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const toCandles = (list) => list.map((k) => ({ o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, ts: k.t, bucketId: k.t }));
const fmtOI = (oi) => (oi == null ? '–' : `${(oi / 1e5).toFixed(1)}L`);

function applyBackendConfig(cfg) {
  Object.entries(cfg.indices || {}).forEach(([k, v]) => {
    if (!CFG[k]) return;
    CFG[k].id = v.id; CFG[k].lot = v.lot; CFG[k].step = v.step; CFG[k].label = v.label;
  });
}
async function loadSeries(sym, tf) {
  const gen = remote.gen;
  const r = await apiGet(`/api/candles?sym=${encodeURIComponent(sym)}&tf=${encodeURIComponent(tf)}&bars=${TFS[tf].bars}`);
  if (gen !== remote.gen) return;
  markets[sym].tfHist[tf] = toCandles(r.candles);
}
async function loadChain(sym) {
  const gen = remote.gen;
  const r = await apiGet(`/api/chain?sym=${encodeURIComponent(sym)}&width=4`);
  if (gen !== remote.gen) return;
  const m = markets[sym], old = m.chain || {}, chain = {}, strikes = [];
  r.strikes.forEach((row) => {
    const k = row.strike, prev = old[k];
    strikes.push(k);
    chain[k] = {
      ce: row.ce.ltp, pe: row.pe.ltp, ceId: row.ce.id, peId: row.pe.id,
      ceBid: row.ce.bid, ceAsk: row.ce.ask, ceBookLtp: row.ce.ltp,
      peBid: row.pe.bid, peAsk: row.pe.ask, peBookLtp: row.pe.ltp,
      ceOI: fmtOI(row.ce.oi), peOI: fmtOI(row.pe.oi),
      ceIV: row.ce.iv, peIV: row.pe.iv,
      ceHist: prev && prev.ceId === row.ce.id ? prev.ceHist : null,
      peHist: prev && prev.peId === row.pe.id ? prev.peHist : null
    };
  });
  positions.forEach((p) => { if (p.idx === sym && p.type !== 'IDX' && !chain[p.strike] && old[p.strike]) chain[p.strike] = old[p.strike]; });
  m.chain = chain; m.strikes = strikes; m.atm = r.atm; m.expiry = r.expiry;
  if (r.prev_close) m.prevClose = r.prev_close;
  if (!m.spotLive && r.spot) m.spot = r.spot;
  if (!(m.selectedStrike in chain) || !strikes.includes(m.selectedStrike)) m.selectedStrike = r.atm;
}
async function loadIndexData(sym) {
  const m = markets[sym], gen = remote.gen;
  await Promise.all([loadSeries(sym, activeTF), loadChain(sym)]);
  if (gen !== remote.gen) return;
  if (!m.spot && m.tfHist[activeTF].length) m.spot = m.tfHist[activeTF].at(-1).c;
  m.remote = true;
}
const activeSyms = () => Object.keys(CFG).filter((s) => markets[s].remote && (s === activeIdx || positions.some((p) => p.idx === s)));

function rebuildIdMap() {
  remote.idMap.clear();
  Object.keys(CFG).forEach((sym) => { if (CFG[sym].id) remote.idMap.set(CFG[sym].id, { kind: 'idx', sym }); });
  activeSyms().forEach((sym) => {
    const m = markets[sym];
    Object.keys(m.chain).forEach((k) => {
      const s = m.chain[k], strike = Number(k);
      if (s.ceId) remote.idMap.set(s.ceId, { kind: 'opt', sym, strike, side: 'ce' });
      if (s.peId) remote.idMap.set(s.peId, { kind: 'opt', sym, strike, side: 'pe' });
    });
  });
  sendSubs();
}
function sendSubs() {
  if (!remote.ws || remote.ws.readyState !== WebSocket.OPEN) return;
  const ids = [...remote.idMap.keys()].slice(0, 40);
  const key = ids.join(',');
  if (key === remote.subscribed) return;
  remote.subscribed = key;
  remote.ws.send(JSON.stringify({ type: 'sub', ids }));
}
function connectWS() {
  if (remote.ws || !isRemote()) return;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  remote.ws = ws;
  ws.onopen = () => { remote.wsOk = true; remote.subscribed = ''; sendSubs(); updateModePill(); };
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (msg.type === 'tick') onRemoteTick(msg);
  };
  ws.onclose = () => {
    if (remote.ws !== ws) return;           // an old socket closing after a source switch must not touch the new one
    remote.ws = null; remote.wsOk = false; updateModePill();
    if (isRemote()) setTimeout(connectWS, 2000);
  };
  ws.onerror = () => { try { ws.close(); } catch (_) { /* already closing */ } };
}
function applyCandleTick(arr, price, volToday, id) {
  if (!arr) return;
  if (dataMode === 'LIVE' && !marketOpenAt(simEpochSec)) return;   // never invent candles outside market hours
  const bId = bucketIdFor(simEpochSec, activeTF);
  let add = 0;
  if (volToday != null) {
    const prev = remote.lastVol.get(id);
    if (prev != null && volToday >= prev) add = volToday - prev;
    remote.lastVol.set(id, volToday);
  }
  updateSeriesBucket(arr, bId, bId, price, add);
}
let renderPending = false;
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  setTimeout(() => { renderPending = false; checkTriggers(); runStrategies(); renderAll(); }, 200);
}
function onRemoteTick(msg) {
  const ref = remote.idMap.get(msg.id);
  if (!ref || !(msg.ltp > 0)) return;
  const m = markets[ref.sym];
  if (!m.remote) return;
  simEpochSec = Math.floor(Date.now() / 1000);
  if (ref.kind === 'idx') {
    m.spot = msg.ltp; m.spotLive = true;
    if (msg.pc) m.prevClose = msg.pc;
    if (ref.sym === activeIdx) applyCandleTick(m.tfHist[activeTF], msg.ltp, msg.vol, msg.id);
  } else {
    const s = m.chain[ref.strike];
    if (!s) return;
    s[ref.side] = msg.ltp;
    applyCandleTick(s[ref.side + 'Hist'], msg.ltp, msg.vol, msg.id);
  }
  scheduleRender();
}
function ensureOptHist(sym, strike, side) {
  const s = markets[sym].chain[strike];
  if (!isRemote() || !s || s[side + 'Hist']) return;
  const id = s[side + 'Id'], tf = activeTF, key = `${id}:${tf}`, gen = remote.gen;
  if (remote.optPending.has(key) || (remote.optBackoff.get(key) || 0) > Date.now()) return;
  remote.optPending.add(key);
  apiGet(`/api/option-candles?id=${id}&tf=${encodeURIComponent(tf)}&bars=${TFS[tf].bars}`)
    .then((r) => { if (gen === remote.gen && tf === activeTF && markets[sym].chain[strike] === s) s[side + 'Hist'] = toCandles(r.candles); })
    .catch((e) => { remote.optBackoff.set(key, Date.now() + 15000); toast(`Option chart: ${e.message}`); })
    .finally(() => { remote.optPending.delete(key); scheduleRender(); });
}
function histFor(sym, strike, side) {
  const s = markets[sym].chain[strike];
  if (!s) return [];
  if (!s[side + 'Hist']) ensureOptHist(sym, strike, side);
  return s[side + 'Hist'] || [];
}

/* Tradable price for an instrument: {ltp, bid, ask}. The index has no book, so bid = ask = spot.
   Options use the broker's top-of-book, shifted by however far the live LTP has moved since that
   book was fetched (REST refresh is every few seconds). SIM synthesises a spread; a missing book
   side (e.g. SENSEX while closed) falls back to the LTP so the order can still be placed. */
const roundTick = (v) => Math.round(v * 20) / 20;
function quoteFor(idx, strike, type) {
  const m = markets[idx];
  if (type === 'IDX') return { ltp: m.spot, bid: m.spot, ask: m.spot };
  const s = m.chain[strike];
  if (!s) return null;
  const side = type.toLowerCase(), ltp = s[side];
  let bid = s[side + 'Bid'], ask = s[side + 'Ask'];
  if (!isRemote() && ask == null) {
    const half = Math.max(0.05, roundTick(ltp * 0.0015));
    bid = ltp - half; ask = ltp + half;
  } else {
    const shift = ltp - (s[side + 'BookLtp'] ?? ltp);
    bid = bid == null ? ltp : bid + shift;
    ask = ask == null ? ltp : ask + shift;
  }
  bid = Math.max(0.05, Math.min(bid, ltp)); ask = Math.max(ask, ltp);
  return { ltp, bid: Math.floor(bid * 20 + 1e-6) / 20, ask: Math.ceil(ask * 20 - 1e-6) / 20 };
}

async function refreshChains() {
  for (const sym of activeSyms()) {
    try { await loadChain(sym); } catch (_) { /* keep stale chain; next cycle retries */ }
  }
  rebuildIdMap();
}

function updateModePill() {
  const pill = $('dataPill');
  let text = 'SIM', cls = 'mode-sim';
  if (remote.connecting) { text = `${remote.connecting} · CONNECTING…`; cls = 'mode-sim'; }
  else if (dataMode === 'LIVE') { text = remote.wsOk ? 'LIVE' : 'LIVE · RECONNECTING'; cls = remote.wsOk ? 'mode-live' : 'off'; }
  else if (dataMode === 'MOCK') { text = remote.wsOk ? 'MOCK FEED' : 'MOCK · RECONNECTING'; cls = remote.wsOk ? 'mode-mock' : 'off'; }
  else if (remote.offlineMsg) { text = `SIM · ${remote.failedSrc} OFFLINE`; cls = 'off'; }
  pill.textContent = `${text} ▾`;
  pill.className = `pill pill-btn ${cls}`;
  document.body.dataset.mode = dataMode;
}

const SIM_CFG = Object.fromEntries(Object.entries(CFG).map(([k, v]) => [k, { id: v.id, lot: v.lot, step: v.step, label: v.label }]));
const hasOpenTrading = () => positions.length > 0 || orders.some((o) => o.pend && o.status === 'PENDING');

/* drop everything that belongs to the current data source (socket, subscriptions, timers, per-source caches) */
function resetRemoteState() {
  remote.gen++;                                   // late responses from the old source are now ignored
  clearInterval(remote.chainTimer); remote.chainTimer = null;
  const old = remote.ws; remote.ws = null; remote.wsOk = false;
  if (old) { try { old.close(); } catch (_) { /* already closed */ } }
  remote.idMap.clear(); remote.lastVol.clear(); remote.subscribed = '';
  remote.optPending.clear(); remote.optBackoff.clear();
  Object.keys(CFG).forEach((s) => { if (markets[s]) { markets[s].remote = false; markets[s].spotLive = false; } });
}
/* back to the offline simulator with fresh generated data */
function toSim() {
  resetRemoteState();
  dataMode = 'SIM';
  Object.entries(SIM_CFG).forEach(([k, v]) => Object.assign(CFG[k], v));
  simEpochSec = Math.floor(Date.now() / 1000);
  Object.keys(CFG).forEach(initSimIdx);
}

/* load a backend source into the page; throws when it cannot (callers decide how to fall back) */
async function activateRemote(backendMode) {
  const gen = remote.gen;
  applyBackendConfig(await apiGet('/api/config'));
  if (gen !== remote.gen) return;
  if (hasOpenTrading()) { killAll(); toast('Closed simulated positions and pending orders before switching to real data'); }
  Object.keys(CFG).forEach((s) => { markets[s].remote = false; markets[s].spotLive = false; markets[s].chain = {}; markets[s].strikes = []; });
  dataMode = backendMode === 'live' ? 'LIVE' : 'MOCK';
  remote.offlineMsg = null;
  updateModePill();
  await loadIndexData(activeIdx);
  if (gen !== remote.gen) return;
  setBanner(dataMode === 'MOCK' ? 'MOCK feed: synthetic prices from the backend, not the real market. Safe for practice.' : '', false);
  rebuildIdMap();
  connectWS();
  clearInterval(remote.chainTimer);
  remote.chainTimer = setInterval(refreshChains, 6000);
  resetAxisLock(); goLive();
}

/* automatic path (startup / 30 s retry): on failure stay on the simulator */
async function enterRemote(backendMode) {
  if (remote.entering || remote.switching) return;
  remote.entering = true;
  try {
    $('loading').hidden = false;
    await activateRemote(backendMode);
  } catch (e) {
    toSim();
    remote.failedSrc = backendMode === 'live' ? 'LIVE' : 'MOCK';
    remote.offlineMsg = e.message; updateModePill();
    setBanner(`Could not load ${remote.failedSrc} data: ${e.message}. Showing SIMULATED data.`, true);
  } finally {
    $('loading').hidden = true;
    remote.entering = false;
    renderAll();
  }
}

/* user-chosen source (header pill menu) */
async function connectSource(target) {
  const want = target.toLowerCase();
  resetRemoteState();
  const gen0 = remote.gen;
  remote.connecting = target; updateModePill();
  setLoading(`Connecting to ${target} data…`);
  try {
    let st = await apiPost('/api/mode', { mode: want });
    remote.available = st.available || remote.available;
    const deadline = Date.now() + 30000;
    while (!st.ready) {                            // the live provider signs in asynchronously
      if (st.error && FATAL_CODES.has(st.error.code)) throw Object.assign(new Error(st.error.message), { code: st.error.code });
      if (Date.now() > deadline) throw new Error(st.error?.message || 'The data feed did not become ready in time.');
      await sleep(1000);
      if (gen0 !== remote.gen) return;
      st = await apiGet('/api/status');
    }
    remote.connecting = null;
    setLoading(`Loading ${target} data…`);
    await activateRemote(st.mode);
    if (gen0 !== remote.gen) return;
    remote.failedSrc = target;
    toast(`Switched to ${target === 'MOCK' ? 'MOCK feed' : 'LIVE'} data`);
  } catch (e) {
    if (gen0 !== remote.gen) return;
    toSim();
    remote.failedSrc = target; remote.offlineMsg = e.message;
    setBanner(`${target} data unavailable: ${e.message} Showing SIMULATED data. Pick ${target} again to retry.`, true);
  }
}

async function switchSource(target) {
  closeSourceMenu();
  if (remote.switching || remote.entering) { toast('Still connecting, please wait'); return; }
  const cur = isRemote() ? dataMode : 'SIM';
  if (target === cur) return;
  if (hasOpenTrading() && !window.confirm('Switching data source closes all open paper positions and cancels pending orders (prices differ between sources). Continue?')) return;
  remote.switching = true; userSource = target;
  closeCrosshair(); if (hasOpenTrading()) killAll();
  try {
    if (target === 'SIM') {
      toSim();
      remote.offlineMsg = null;
      setBanner('SIM: offline random-walk prices, no backend needed. Safe for practice.', false);
    } else {
      await connectSource(target);
    }
  } finally {
    remote.switching = false; remote.connecting = null;
    setLoading('');
    if (!isRemote()) { resetAxisLock(); goLive(); }
    updateModePill(); renderAll();
  }
}

/* ---- header pill dropdown */
function renderSourceMenu() {
  const cur = isRemote() ? dataMode : 'SIM', av = remote.available;
  const note = {
    SIM: 'Offline random-walk simulator',
    MOCK: remote.backendUp === false ? 'Needs the backend: python run.py' : 'Synthetic prices from the backend',
    LIVE: remote.backendUp === false ? 'Needs the backend: python run.py'
      : (av && !av.live) ? 'Add SAHI_KEY_ID / SAHI_SECRET to .env' : 'Real Sahi market data (paper trades only)'
  };
  document.querySelectorAll('#srcMenu [data-src]').forEach((el) => {
    const s = el.dataset.src;
    const off = (s === 'MOCK' && remote.backendUp === false) || (s === 'LIVE' && (remote.backendUp === false || (av && !av.live)));
    el.classList.toggle('active', s === cur); el.classList.toggle('disabled', off);
    el.setAttribute('aria-checked', String(s === cur)); el.setAttribute('aria-disabled', String(off));
    el.querySelector('.src-note').textContent = note[s];
  });
}
function closeSourceMenu() { $('srcMenu').hidden = true; $('dataPill').setAttribute('aria-expanded', 'false'); }
async function toggleSourceMenu() {
  const menu = $('srcMenu');
  if (!menu.hidden) { closeSourceMenu(); return; }
  menu.hidden = false; $('dataPill').setAttribute('aria-expanded', 'true');
  renderSourceMenu();
  if (location.protocol === 'file:') { remote.backendUp = false; renderSourceMenu(); return; }
  try {                                           // refresh what the backend can offer (credentials, availability)
    const st = await apiGet('/api/status');
    remote.backendUp = true; remote.available = st.available || remote.available;
  } catch (_) { remote.backendUp = false; }
  if (!menu.hidden) renderSourceMenu();
}
function pickSource(src) {
  const el = document.querySelector(`#srcMenu [data-src="${src}"]`);
  if (!el) return;
  if (el.classList.contains('disabled')) { toast(el.querySelector('.src-note').textContent); return; }
  switchSource(src);
}

/* try the backend; returns true when real data is flowing */
async function connectRemote() {
  if (userSource === 'SIM') return false;                                       // the user chose the simulator: do not override
  if (location.protocol === 'file:') {
    remote.backendUp = false;
    setBanner('Opened from a file: showing SIMULATED data. Run "python run.py" and open http://127.0.0.1:8765 for live data.', false);
    return false;
  }
  let st;
  try { st = await apiGet('/api/status'); remote.backendUp = true; remote.available = st.available || null; }
  catch (_) {
    remote.backendUp = false;
    remote.failedSrc = 'LIVE';
    remote.offlineMsg = 'backend unreachable';
    setBanner('Backend not reachable: showing SIMULATED data. Start it with "python run.py".', true);
    updateModePill();
    return false;
  }
  if (!st.ready) {
    remote.offlineMsg = st.error?.message || 'connecting';
    setBanner(`Live data not connected: ${remote.offlineMsg} Showing SIMULATED data; retrying automatically.`, true);
    updateModePill();
    return false;
  }
  if (userSource && st.mode !== userSource.toLowerCase()) return false;         // the user chose another source: do not follow the backend
  await enterRemote(st.mode);
  return isRemote();
}

/* ---------------------------------------------------------------- tick loop + navigation */
function tickLoop() {
  if (isRemote()) simEpochSec = Math.floor(Date.now() / 1000);
  else { simEpochSec += simSpeed; simulate(simSpeed); }
  checkTriggers(); runStrategies(); renderAll();
}

function switchIdx(sym) {
  if (!CFG[sym]) return;
  closeCrosshair();
  activeIdx = sym; goLive(); resetAxisLock(); orbRange = null;
  if (isRemote() && !markets[sym].remote) {
    $('loading').hidden = false; renderAll();
    loadIndexData(sym)
      .then(() => rebuildIdMap())
      .catch((e) => toast(`Load failed: ${e.message}`))
      .finally(() => { $('loading').hidden = true; renderAll(); });
  } else { if (isRemote()) rebuildIdMap(); renderAll(); }
}
function setMode(m) {
  closeCrosshair();
  mode = m;
  ['SPOT', 'CE', 'PE', 'SPLIT'].forEach((k) => $('m' + k).classList.toggle('active', k === m));
  const isSplit = m === 'SPLIT';
  $('cbox2').style.display = isSplit ? 'block' : 'none';
  $('cbox3').style.display = isSplit ? 'block' : 'none';
  $('chartsArea').classList.toggle('split', isSplit);
  renderPanel(); drawCharts();
}
function setTF(tf, el) {
  closeCrosshair();
  activeTF = tf; goLive(); resetAxisLock();
  document.querySelectorAll('.tf').forEach((b) => b.classList.toggle('active', b === el));
  Object.keys(CFG).forEach((sym) => rebuildOptionHistForTF(sym, tf));
  if (isRemote()) {
    const sym = activeIdx, m = markets[sym];
    remote.lastVol.clear();
    $('loading').hidden = false;
    loadSeries(sym, tf)
      .catch((e) => toast(`Load failed: ${e.message}`))
      .finally(() => { if (tf === activeTF) $('loading').hidden = true; renderAll(); });
    return;
  }
  renderAll();
}
function setSpeed(spd, el) {
  simSpeed = spd;
  document.querySelectorAll('.spd').forEach((b) => b.classList.toggle('active', b === el));
}
