'use strict';
/* ===== trading.js — paper-trading engine: positions, orders, SL/TGT/TSL/limit triggers, strategies ===== */
/* Nothing here talks to a broker. All fills are simulated at the latest price. */

/* Every fill is its own leg (own SL / TGT / TSL, own Exit button). The chart shows the legs of one
   instrument as a single "TOTAL" position (see aggregateFor). */
function legKey(p) { return `${p.idx}|${p.strike}|${p.type}|${p.side}`; }
function legsOf(key) {
  const [idx, strike, type, side] = key.split('|');
  return positions.filter((p) => p.idx === idx && String(p.strike) === strike && p.type === type && (side === 'NET' || p.side === side));
}
function aggregateFor(idx, strike, type) {
  const legs = positions.filter((p) => p.idx === idx && String(p.strike) === String(strike) && p.type === type);
  if (!legs.length) return null;
  const qty = legs.reduce((s, p) => s + p.qty, 0), net = legs.reduce((s, p) => s + (p.side === 'BUY' ? p.qty : -p.qty), 0);
  const sides = new Set(legs.map((p) => p.side)), last = (k) => legs.map((p) => p[k]).filter(Boolean).pop() || null;
  return {
    key: `${idx}|${strike}|${type}|${sides.size === 1 ? legs[0].side : 'NET'}`, idx, strike, type, legs, qty,
    side: sides.size === 1 ? legs[0].side : (net >= 0 ? 'BUY' : 'SELL'),
    entry: legs.reduce((s, p) => s + p.entry * p.qty, 0) / qty,
    sl: last('sl'), tgt: last('tgt'), exitLimit: last('exitLimit')
  };
}

function upsertPosition({ idx, strike, type, side, qty, price, reqMargin, slPts, tgtPts, tslPts }) {
  const slVal = slPts > 0 ? (side === 'BUY' ? Math.max(0.5, price - slPts) : price + slPts) : null;
  const tgtVal = tgtPts > 0 ? (side === 'BUY' ? price + tgtPts : Math.max(0.5, price - tgtPts)) : null;
  const p = { id: nextId++, idx, strike, type, side, qty, entry: price, reqMargin, peak: price, trough: price, sl: slVal, tgt: tgtVal, exitLimit: null, tslPts, strat: null, time: nowT() };
  positions.push(p);
  return p;
}
function readRiskInputs() {
  return {
    lots: Math.max(1, parseInt($('lotsInp').value, 10) || 1),
    slPts: parseFloat($('slInp').value) || 0,
    tgtPts: parseFloat($('tgtInp').value) || 0,
    tslPts: parseFloat($('tslInp').value) || 0
  };
}

/* virtual margin blocked for a fill: index 12 %, bought option = premium, sold option = 60 % of premium */
function marginFor(type, side, price, qty) {
  if (type === 'IDX') return price * qty * 0.12;
  return side === 'BUY' ? price * qty : price * qty * 0.6;
}

/* the one place a paper fill happens (strategies, the order panel and the legacy helpers all use it) */
function openPosition({ idx, strike, type, side, qty, price, strat }) {
  const { slPts, tgtPts, tslPts } = readRiskInputs(), fee = 10;
  if (!(price > 0)) { toast('No price yet'); return null; }
  const reqMargin = marginFor(type, side, price, qty);
  if (reqMargin + fee > margin) { toast('Insufficient virtual margin'); return null; }
  margin -= reqMargin + fee; fees += fee;
  const p = upsertPosition({ idx, strike, type, side, qty, price, reqMargin, slPts, tgtPts, tslPts });
  if (strat) p.strat = strat;
  orders.unshift({ time: nowT(), sym: `${idx} ${type === 'IDX' ? 'SPOT' : `${strike} ${type}`}`, side, qty, price, status: strat ? `EXECUTED (${strat})` : 'EXECUTED', posId: p.id });
  if (isRemote() && type !== 'IDX') rebuildIdMap();   // make sure the held contract keeps streaming
  renderAll();
  return p;
}

function placeIndexTrade(side, strat) {
  const lots = readRiskInputs().lots;
  return openPosition({ idx: activeIdx, strike: 'SPOT', type: 'IDX', side, qty: lots * CFG[activeIdx].lot, price: markets[activeIdx].spot, strat });
}

function placeTrade(type, side) {
  const m = markets[activeIdx], k = m.selectedStrike, leg = m.chain[k];
  if (!leg) { toast('Pick a strike first'); return; }
  openPosition({ idx: activeIdx, strike: k, type, side, qty: readRiskInputs().lots * CFG[activeIdx].lot, price: type === 'CE' ? leg.ce : leg.pe });
}

/* ---------------------------------------------------------------- order panel (Sahi-style Buy / Sell) */
let orderTab = 'TAP';        // 'TAP' = 1-Tap Limit (instant at best bid/ask) | 'LMT' = Limit/Trigger
let splitInstr = 'IDX';      // which instrument the panel trades while the chart view is SPLIT 3×
let ordKey = '';             // instrument the price box was last prefilled for

/* the instrument the panel trades follows the chart view: INDEX → spot, CE → call, PE → put */
function panelInstr() {
  const m = markets[activeIdx];
  const type = mode === 'CE' ? 'CE' : mode === 'PE' ? 'PE' : mode === 'SPLIT' ? splitInstr : 'IDX';
  const strike = type === 'IDX' ? 'SPOT' : m.selectedStrike;
  return { idx: activeIdx, type, strike, q: quoteFor(activeIdx, strike, type) };
}
const orderKind = () => (orderTab === 'TAP' ? 'MKT' : $('ordType').value);

function queueLevelOrder(ins, side, kind, level, qty, from) {
  const risk = readRiskInputs();
  orders.unshift({
    oid: nextOid++, time: nowT(), sym: `${ins.idx} ${ins.type === 'IDX' ? 'SPOT' : `${ins.strike} ${ins.type}`}`, side: `${side} ${kind}`, qty, price: level, status: 'PENDING',
    pend: { kind: `${side}_${kind}`, side, idx: ins.idx, strike: ins.strike, type: ins.type, qty, level, from, slPts: risk.slPts, tgtPts: risk.tgtPts, tslPts: risk.tslPts }
  });
  toast(`${side} ${kind} set @ ${level.toFixed(2)} (paper)`);
  renderAll();
}

function submitOrder(side) {
  const ins = panelInstr(), q = ins.q;
  if (!q || !(q.ltp > 0)) { toast('No price yet'); return; }
  const qty = readRiskInputs().lots * CFG[ins.idx].lot, buy = side === 'BUY', fill = buy ? q.ask : q.bid, kind = orderKind();
  if (kind === 'MKT') { openPosition({ idx: ins.idx, strike: ins.strike, type: ins.type, side, qty, price: fill }); return; }
  const level = parseFloat($('ordPrice').value);
  if (!(level > 0)) { toast('Enter a price'); return; }
  if (kind === 'LMT') {
    if (buy ? level >= q.ask : level <= q.bid) {            // marketable limit: executes straight away at the best price
      openPosition({ idx: ins.idx, strike: ins.strike, type: ins.type, side, qty, price: fill });
      return;
    }
    queueLevelOrder(ins, side, kind, level, qty, buy ? 'above' : 'below');   // buy waits for a dip, sell waits for a rise
  } else {                                                   // TRG: stop order, fires when price runs through the level
    if (buy ? level <= q.ltp : level >= q.ltp) { toast(`Trigger must be ${buy ? 'above' : 'below'} the last price (${q.ltp.toFixed(2)})`); return; }
    queueLevelOrder(ins, side, kind, level, qty, buy ? 'below' : 'above');
  }
}

function getPosLtp(p) {
  const m = markets[p.idx];
  if (p.type === 'IDX') return m.spot;
  const s = m.chain[p.strike];
  if (!s) return p.entry;
  return p.type === 'CE' ? s.ce : s.pe;
}
function posPnl(p, ltp) { return p.side === 'BUY' ? (ltp - p.entry) * p.qty : (p.entry - ltp) * p.qty; }

function openLimitPop(key, currentLtp) {
  limitTargetKey = key;
  $('limPriceInp').value = currentLtp.toFixed(1);
  $('limPop').classList.add('open');
}
function closeLimitPop() { limitTargetKey = null; $('limPop').classList.remove('open'); }
function confirmLimitExit() {
  const legs = legsOf(limitTargetKey || ''), val = parseFloat($('limPriceInp').value);
  if (legs.length && val > 0) {
    legs.forEach((p) => { p.exitLimit = val; });
    orders.unshift({ time: nowT(), sym: `${legs[0].idx} ${legs[0].strike} ${legs[0].type}`, side: 'EXIT LMT', qty: legs.reduce((s, p) => s + p.qty, 0), price: val, status: 'PENDING', legIds: legs.map((p) => p.id) });
  }
  closeLimitPop(); renderAll();
}
function addQuickLevel(key, kind, pts) {
  const legs = legsOf(key);
  if (!legs.length) return;
  const ltp = getPosLtp(legs[0]);
  legs.forEach((p) => {
    const dir = p.side === 'BUY' ? 1 : -1;
    if (kind === 'SL') p.sl = Math.max(0.5, (p.sl || ltp) - dir * pts);
    else p.tgt = Math.max(0.5, (p.tgt || ltp) + dir * pts);
  });
  renderAll();
}
function editLevelPrompt(key, kind) {
  const legs = legsOf(key);
  if (!legs.length) return;
  const f = legs[0], cur = kind === 'SL' ? f.sl : kind === 'TGT' ? f.tgt : f.exitLimit;
  const inp = prompt(`Enter ${kind} price:`, cur ? cur.toFixed(1) : '');
  if (inp === null) return;
  const num = parseFloat(inp), val = num > 0 ? num : null;
  legs.forEach((p) => { if (kind === 'SL') p.sl = val; else if (kind === 'TGT') p.tgt = val; else p.exitLimit = val; });
  renderAll();
}
function updatePosLevels(id, slV, tgtV) {
  const p = positions.find((x) => x.id === id);
  if (!p) return;
  p.sl = slV > 0 ? slV : null; p.tgt = tgtV > 0 ? tgtV : null;
  drawCharts();
}

function exitPos(id, reason = 'MKT EXIT', exitPrice) {
  const i = positions.findIndex((p) => p.id === id);
  if (i === -1) return;
  const p = positions[i], ltp = exitPrice ?? getPosLtp(p), pnl = posPnl(p, ltp), fee = 10;
  realizedPnl += pnl; fees += fee; margin += p.reqMargin + pnl - fee;
  orders.forEach((o) => { if ((o.posId === id || o.legIds?.includes(id)) && o.status === 'PENDING' && !o.pend) o.status = reason === 'LIMIT' ? 'FILLED' : 'CANCELLED'; });
  orders.unshift({ time: nowT(), sym: `${p.idx} ${p.strike} ${p.type}`, side: p.side === 'BUY' ? 'SELL' : 'BUY', qty: p.qty, price: ltp, status: `${reason} (ALL ${p.qty})` });
  trades.unshift({ time: nowT(), sym: `${p.idx} ${p.strike} ${p.type} (${p.side} ×${p.qty})`, entry: p.entry, exit: ltp, pnl, reason });
  positions.splice(i, 1);
  if (limitTargetKey && !legsOf(limitTargetKey).length) closeLimitPop();
  renderAll();
}
function exitGroup(key, reason = 'MKT EXIT') { legsOf(key).map((p) => p.id).forEach((id) => exitPos(id, reason)); }
function killAll() { cancelPending(); while (positions.length) exitPos(positions[0].id, 'KILL'); }

/* Runs every tick: trailing SL, then SL / target / limit exits. Fills at the level price (paper). */
function checkTriggers() {
  checkPending();
  for (const p of [...positions]) {
    const ltp = getPosLtp(p);
    if (!(ltp > 0)) continue;
    const buy = p.side === 'BUY';
    p.peak = Math.max(p.peak, ltp); p.trough = Math.min(p.trough, ltp);
    if (p.tslPts > 0) {
      if (buy) { const t = p.peak - p.tslPts; if (t > (p.sl || 0)) p.sl = Math.max(0.5, t); }
      else { const t = p.trough + p.tslPts; if (!p.sl || t < p.sl) p.sl = t; }
    }
    if (p.sl && (buy ? ltp <= p.sl : ltp >= p.sl)) { exitPos(p.id, p.tslPts > 0 ? 'TSL HIT' : 'SL HIT', p.sl); continue; }
    if (p.tgt && (buy ? ltp >= p.tgt : ltp <= p.tgt)) { exitPos(p.id, 'TGT HIT', p.tgt); continue; }
    if (p.exitLimit && (buy ? ltp >= p.exitLimit : ltp <= p.exitLimit)) { exitPos(p.id, 'LIMIT', p.exitLimit); }
  }
}

/* ---------------------------------------------------------------- crosshair orders (paper): BUY TRG / SELL LMT / ALERT */
/* They stay PENDING until the live price reaches the level, then fill at that level (like SL / TGT).
   Nothing is filled at a price that has not traded. */
function ltpOf(idx, strike, type) {
  const m = markets[idx];
  if (!m) return null;
  if (type === 'IDX') return m.spot > 0 ? m.spot : null;
  const s = m.chain[strike];
  const v = s ? (type === 'CE' ? s.ce : s.pe) : null;
  return v > 0 ? v : null;
}
function placeCrossOrder(kind, c) {
  const ltp = ltpOf(c.idx, c.strike, c.type);
  if (ltp === null) { toast('No live price for this instrument yet'); return; }
  const side = kind === 'BUY_TRG' ? 'BUY' : kind === 'SELL_LMT' ? 'SELL' : 'ALERT';
  const label = kind === 'BUY_TRG' ? 'BUY TRG' : kind === 'SELL_LMT' ? 'SELL LMT' : 'ALERT';
  const risk = readRiskInputs();
  orders.unshift({
    oid: nextOid++, time: nowT(), sym: `${c.idx} ${c.strike} ${c.type}`, side: label, qty: c.qty, price: c.price, status: 'PENDING',
    pend: { kind, side, idx: c.idx, strike: c.strike, type: c.type, qty: c.qty, level: c.price, from: ltp < c.price ? 'below' : 'above', slPts: risk.slPts, tgtPts: risk.tgtPts, tslPts: risk.tslPts }
  });
  toast(`${label} set @ ${c.price.toFixed(2)} (paper)`);
  renderAll();
}
function cancelOrder(oid) {
  const o = orders.find((x) => x.oid === oid);
  if (o && o.pend && o.status === 'PENDING') { o.status = 'CANCELLED'; renderAll(); }
}
function cancelPending() { orders.forEach((o) => { if (o.pend && o.status === 'PENDING') o.status = 'CANCELLED'; }); }

function fillPending(o) {
  const q = o.pend;
  if (q.kind === 'ALERT') { o.status = 'TRIGGERED'; toast(`ALERT ${q.idx} ${q.strike} ${q.type} hit ${q.level.toFixed(2)}`); return; }
  const price = q.level, fee = 10;
  const reqMargin = marginFor(q.type, q.side, price, q.qty);
  if (reqMargin + fee > margin) { o.status = 'REJECTED (MARGIN)'; toast('Pending order rejected: insufficient virtual margin'); return; }
  margin -= reqMargin + fee; fees += fee;
  const p = upsertPosition({ idx: q.idx, strike: q.strike, type: q.type, side: q.side, qty: q.qty, price, reqMargin, slPts: q.slPts, tgtPts: q.tgtPts, tslPts: q.tslPts });
  o.status = 'EXECUTED'; o.posId = p.id;
  toast(`${o.side} filled ${q.idx} ${q.strike} ${q.type} @ ${price.toFixed(2)}`);
  if (isRemote() && q.type !== 'IDX') rebuildIdMap();
}
function checkPending() {
  for (const o of orders) {
    if (!o.pend || o.status !== 'PENDING') continue;
    const q = o.pend, ltp = ltpOf(q.idx, q.strike, q.type);
    if (ltp === null) continue;
    if (q.from === 'below' ? ltp >= q.level : ltp <= q.level) fillPending(o);
  }
}
/* ---------------------------------------------------------------- strategies (paper, index only) */
const stratState = { key: '', lastTs: 0 };

function toggleStrat(s) {
  activeStrat = activeStrat === s ? null : s;
  ['ORB', 'EMA_CROSS', 'RSI_SCALP', 'ST_FLIP'].forEach((x) => $('s_' + x).classList.toggle('active', activeStrat === x));
  stratState.key = '';
  orbRange = null;
  if (activeStrat === 'ORB') {
    const h = markets[activeIdx].tfHist[activeTF].slice(-12);
    if (h.length) orbRange = { high: Math.max(...h.map((x) => x.h)), low: Math.min(...h.map((x) => x.l)) };
  }
  if (activeStrat) toast(`${s.replace('_', ' ')} armed on ${activeIdx} ${activeTF} (paper)`);
}

/* signal on the last completed bar: 'BUY' | 'SELL' | null */
function strategySignal(name, done) {
  const n = done.length;
  if (n < 3) return null;
  const last = done[n - 1], prev = done[n - 2];
  if (name === 'ORB') {
    if (!orbRange) return null;
    if (last.c > orbRange.high && prev.c <= orbRange.high) return 'BUY';
    if (last.c < orbRange.low && prev.c >= orbRange.low) return 'SELL';
  } else if (name === 'EMA_CROSS') {
    const a = ema(done, indCfg.ema9.period), b = ema(done, indCfg.ema21.period);
    if (a[n - 2] <= b[n - 2] && a[n - 1] > b[n - 1]) return 'BUY';
    if (a[n - 2] >= b[n - 2] && a[n - 1] < b[n - 1]) return 'SELL';
  } else if (name === 'RSI_SCALP') {
    const p = indCfg.rsi.period, now = rsi(done, p), before = rsi(done.slice(0, -1), p);
    if (before <= indCfg.rsi.os && now > indCfg.rsi.os) return 'BUY';
    if (before >= indCfg.rsi.ob && now < indCfg.rsi.ob) return 'SELL';
  } else if (name === 'ST_FLIP') {
    const st = superTrend(done, indCfg.st.period, indCfg.st.mult);
    if (st[n - 2].dir === -1 && st[n - 1].dir === 1) return 'BUY';
    if (st[n - 2].dir === 1 && st[n - 1].dir === -1) return 'SELL';
  }
  return null;
}

function runStrategies() {
  if (!activeStrat) return;
  const arr = markets[activeIdx]?.tfHist[activeTF];
  if (!arr || arr.length < 5) return;
  const key = `${activeIdx}|${activeTF}|${activeStrat}`, curTs = arr[arr.length - 1].ts;
  if (stratState.key !== key) { stratState.key = key; stratState.lastTs = curTs; return; }  // never fire on history
  if (curTs === stratState.lastTs) return;                                                    // wait for the next bar
  stratState.lastTs = curTs;
  const sig = strategySignal(activeStrat, arr.slice(0, -1));
  if (!sig) return;
  const open = positions.filter((p) => p.idx === activeIdx && p.type === 'IDX' && p.strat === activeStrat);
  if (open.some((p) => p.side === sig)) return;
  open.forEach((p) => exitPos(p.id, 'STRAT REVERSE'));
  const placed = placeIndexTrade(sig, activeStrat);
  if (placed) toast(`${activeStrat.replace('_', ' ')}: ${sig} ${activeIdx} @ ${placed.entry.toFixed(1)}`);
}
