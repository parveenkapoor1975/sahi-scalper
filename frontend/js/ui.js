'use strict';
/* ===== ui.js — toolbar, modals, chain, drawer, renderAll, event delegation, startup ===== */

/* ---------------------------------------------------------------- indicators toolbar + settings modal */
function renderIndToolbar() {
  $('indToolbar').innerHTML = Object.keys(indCfg).map((k) => {
    const c = indCfg[k];
    return `<div class="ind-group ${c.enabled ? 'active' : ''}"><button class="ind-toggle" data-act="toggleInd" data-k="${k}">${c.period ? `${c.label} (${c.period})` : c.label}</button><button class="ind-gear" title="Edit ${c.label}" data-act="openIndModal" data-k="${k}">⚙</button></div>`;
  }).join('');
}
function toggleInd(k) { indCfg[k].enabled = !indCfg[k].enabled; renderIndToolbar(); drawCharts(); }
function openIndModal(k) {
  editingIndKey = k;
  const c = indCfg[k];
  $('indModalTitle').textContent = `${c.label} Settings`;
  const row = (label, input) => `<div class="cfg-row"><label>${label}</label>${input}</div>`;
  let rows = row('Enabled', `<input type="checkbox" id="cfg_enabled" ${c.enabled ? 'checked' : ''}/>`);
  if ('period' in c) rows += row('Length / Period', `<input type="number" id="cfg_period" min="1" max="200" value="${c.period}"/>`);
  if ('mult' in c) rows += row('Multiplier / Sensitivity', `<input type="number" id="cfg_mult" step="0.1" min="0.2" max="20" value="${c.mult}"/>`);
  if ('ob' in c) rows += row('Overbought Level', `<input type="number" id="cfg_ob" min="55" max="95" value="${c.ob}"/>`);
  if ('os' in c) rows += row('Oversold Level', `<input type="number" id="cfg_os" min="5" max="45" value="${c.os}"/>`);
  if ('width' in c) rows += row('Zone Width (bars)', `<input type="number" id="cfg_width" min="1" max="20" value="${c.width}"/>`);
  if ('color' in c) rows += row('Line Color', `<input type="color" id="cfg_color" value="${c.color}"/>`);
  $('indModalBody').innerHTML = rows;
  $('indModal').classList.add('open');
}
function closeIndModal() { editingIndKey = null; $('indModal').classList.remove('open'); }
function applyIndModal() {
  if (!editingIndKey) return;
  const c = indCfg[editingIndKey], num = (id) => parseFloat($(id).value);
  c.enabled = $('cfg_enabled').checked;
  if ('period' in c) c.period = Math.max(1, Math.min(200, parseInt($('cfg_period').value, 10) || c.period));
  if ('mult' in c) c.mult = Math.max(0.2, Math.min(20, num('cfg_mult') || c.mult));
  if ('ob' in c) c.ob = Math.min(99, Math.max(51, num('cfg_ob') || 70));
  if ('os' in c) c.os = Math.min(49, Math.max(1, num('cfg_os') || 30));
  if ('width' in c) c.width = Math.max(1, Math.min(20, parseInt($('cfg_width').value, 10) || 4));
  if ('color' in c && /^#[0-9a-fA-F]{6}$/.test($('cfg_color').value)) c.color = $('cfg_color').value;
  closeIndModal(); renderIndToolbar(); drawCharts();
}
function resetCurrentInd() {
  if (!editingIndKey) return;
  indCfg[editingIndKey] = JSON.parse(JSON.stringify(DEFAULT_IND[editingIndKey]));
  openIndModal(editingIndKey); renderIndToolbar(); drawCharts();
}

/* ---------------------------------------------------------------- option chain */
function openChain() { $('chainModal').classList.add('open'); renderChain(); }
function closeChain() { $('chainModal').classList.remove('open'); }
function pickStrike(k, side) {
  markets[activeIdx].selectedStrike = k;
  closeChain();
  if (mode !== 'SPLIT') setMode(side);
  renderAll();
}
function atmOf(m, cfg) { return m.atm || Math.round(m.spot / cfg.step) * cfg.step; }
function renderChain() {
  const m = markets[activeIdx], cfg = CFG[activeIdx], atm = atmOf(m, cfg);
  const exp = m.expiry ? ` · exp ${m.expiry}` : '';
  $('chainTitle').textContent = `${activeIdx} Option Chain (ATM ${atm})${exp}`;
  $('chainBody').innerHTML = m.strikes.map((k) => {
    const s = m.chain[k];
    return `<tr class="${k === atm ? 'atm' : ''}"><td style="color:#8b9bb4">${s.ceOI}</td><td class="green" style="font-weight:800" data-act="pickStrike" data-k="${k}" data-side="CE">₹${s.ce.toFixed(1)}</td><td class="stk">${k}</td><td class="red" style="font-weight:800" data-act="pickStrike" data-k="${k}" data-side="PE">₹${s.pe.toFixed(1)}</td><td style="color:#8b9bb4">${s.peOI}</td></tr>`;
  }).join('');
}

/* ---------------------------------------------------------------- positions / orders / trades drawer */
function setTab(t) {
  tab = t;
  ['POS', 'ORD', 'HIST'].forEach((k) => $('t' + (k === 'HIST' ? 'Hist' : k === 'ORD' ? 'Ord' : 'Pos')).classList.toggle('active', k === t));
  renderDrawer();
}
const money = (n) => `${n >= 0 ? '+' : ''}₹${n.toFixed(0)}`;
function renderDrawer() {
  const body = $('dbody');
  if (tab === 'POS' && body.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // don't clobber SL/TGT typing
  if (tab === 'POS') {
    body.innerHTML = positions.length ? positions.map((p) => {
      const ltp = getPosLtp(p), pnl = posPnl(p, ltp);
      return `<div class="rcard"><div><strong>#${p.id} ${p.idx} ${p.strike} ${p.type}</strong> <span class="pill">${p.side}</span> • Qty ${p.qty}${p.strat ? ` • ${p.strat}` : ''}<br>
<span class="sub">${p.time || ''} | AVG ${p.entry.toFixed(1)} | LTP ${ltp.toFixed(1)}${p.exitLimit ? ` | LMT ${p.exitLimit.toFixed(1)}` : ''}</span>
<div style="display:flex;gap:4px;margin-top:2px"><input class="edit-inp" id="sl_${p.id}" type="number" step="0.5" value="${p.sl ? p.sl.toFixed(1) : ''}" placeholder="SL"/><input class="edit-inp" id="tgt_${p.id}" type="number" step="0.5" value="${p.tgt ? p.tgt.toFixed(1) : ''}" placeholder="TGT"/><button class="btn-sm" data-act="saveLevels" data-id="${p.id}">Save</button></div></div>
<div style="text-align:right"><strong class="${pnl >= 0 ? 'green' : 'red'}">${money(pnl)}</strong><br><button class="btn-exit" style="margin-top:4px" data-act="exitPos" data-id="${p.id}">Exit</button></div></div>`;
    }).join('') : '<div class="empty">No open positions</div>';
  } else if (tab === 'ORD') {
    body.innerHTML = orders.length ? orders.slice(0, 25).map((o) => {
      const bad = /CANCEL|REJECT/.test(o.status);
      const cancel = o.pend && o.status === 'PENDING' ? `<br><button class="btn-exit" style="margin-top:3px" data-act="cancelOrder" data-oid="${o.oid}">Cancel</button>` : '';
      return `<div class="rcard"><div><strong>${o.side} ${o.sym}</strong> × ${o.qty}<br><span class="sub">${o.time} @ ₹${o.price.toFixed(2)}</span></div><div style="text-align:right"><span class="${bad ? 'red' : 'green'}" style="font-weight:700">${o.status}</span>${cancel}</div></div>`;
    }).join('') : '<div class="empty">No orders</div>';
  } else {
    body.innerHTML = trades.length ? trades.slice(0, 25).map((t) => `<div class="rcard"><div><strong>${t.sym}</strong> (${t.reason})<br><span class="sub">${t.time} • ${t.entry.toFixed(1)}→${t.exit.toFixed(1)}</span></div><strong class="${t.pnl >= 0 ? 'green' : 'red'}">${money(t.pnl)}</strong></div>`).join('') : `<div class="empty">No completed trades • Demo fees: ₹${fees}</div>`;
  }
}

/* ---------------------------------------------------------------- header + full refresh */
function renderAll() {
  const m = markets[activeIdx];
  if (!m || !(m.spot > 0)) return;
  const cfg = CFG[activeIdx], k = m.selectedStrike;
  const base = m.prevClose || cfg.open, chg = m.spot - base, pct = base ? (chg / base) * 100 : 0;
  const sp = $('spotLtp'); sp.textContent = m.spot.toFixed(2); sp.className = `ltp-main ${chg >= 0 ? 'green' : 'red'}`;
  const sc = $('spotChg'); sc.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)} (${pct.toFixed(2)}%)`; sc.className = `chg-txt ${chg >= 0 ? 'green' : 'red'}`;
  const secLeft = nextBucketStart(activeTF, simEpochSec) - simEpochSec;
  $('barTimer').textContent = `${activeTF} ${fmtCountdown(secLeft)}`;
  const open = marketOpenAt(simEpochSec);
  $('mktClock').textContent = isRemote() ? `${open ? 'OPEN' : 'CLOSED'} ${fmtClockSec(simEpochSec)}` : `CLK ${fmtClockSec(simEpochSec)}`;
  $('strikeInp').value = k;
  renderPanel();
  $('marginTxt').textContent = `₹${Math.round(margin).toLocaleString('en-IN')}`;
  let unr = 0; positions.forEach((p) => { unr += posPnl(p, getPosLtp(p)); });
  const net = realizedPnl + unr - fees, nv = $('netPnl');
  nv.textContent = money(net); nv.className = `pnl-val ${net >= 0 ? 'green' : 'red'}`;
  $('tPos').textContent = `Positions (${positions.length})`;
  $('tOrd').textContent = `Orders (${orders.length})`;
  $('tHist').textContent = `Trades (${trades.length})`;
  if ($('chainModal').classList.contains('open')) renderChain();
  renderDrawer(); drawCharts();
}

/* ---------------------------------------------------------------- order panel rendering */
const inr = (v) => `₹${Math.round(v).toLocaleString('en-IN')}`;
const fmtExpiry = (iso) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '');
function renderPanel() {
  const ins = panelInstr(), q = ins.q, kind = orderKind(), cfg = CFG[ins.idx], m = markets[ins.idx];
  const lots = readRiskInputs().lots, qty = lots * cfg.lot, split = mode === 'SPLIT';
  $('opSplit').hidden = !split; $('opLt').hidden = orderTab !== 'LMT';
  ['IDX', 'CE', 'PE'].forEach((t) => $('opI_' + t).classList.toggle('active', splitInstr === t));
  ['TAP', 'LMT'].forEach((t) => $('opTab' + t).classList.toggle('active', orderTab === t));
  $('opTitle').textContent = ins.type === 'IDX' ? `${ins.idx} Index`
    : `${ins.idx} ${fmtExpiry(m.expiry)} ${ins.strike} ${ins.type === 'CE' ? 'Call' : 'Put'}`.replace(/\s+/g, ' ');
  $('opQty').textContent = qty.toLocaleString('en-IN');
  $('opLots').textContent = `${lots} lot${lots > 1 ? 's' : ''}`;
  if (!q) return;
  $('opSub').textContent = `LTP ${q.ltp.toFixed(2)}`;
  const key = `${ins.idx}|${ins.type}|${ins.strike}|${orderTab}|${kind}`;
  if (key !== ordKey) { ordKey = key; $('ordPrice').value = q.ltp.toFixed(2); }   // prefill once per instrument / tab, never while typing
  const typed = parseFloat($('ordPrice').value), lvl = kind !== 'MKT' && typed > 0 ? typed : null;
  const buyPx = lvl ?? q.ask, sellPx = lvl ?? q.bid;
  $('opBuyLbl').textContent = `Buy at ${buyPx.toFixed(2)}`;
  $('opSellLbl').textContent = `Sell at ${sellPx.toFixed(2)}`;
  $('opBuyMg').textContent = `Margin: ${inr(marginFor(ins.type, 'BUY', buyPx, qty))}`;
  $('opSellMg').textContent = `Margin: ${inr(marginFor(ins.type, 'SELL', sellPx, qty))}`;
  $('opHint').textContent = kind === 'LMT' ? `Bid ${q.bid.toFixed(2)} · Ask ${q.ask.toFixed(2)}`
    : kind === 'TRG' ? 'Buy above · Sell below LTP' : '';
}
function lotStep(d) {
  const el = $('lotsInp'), next = Math.min(100, Math.max(1, (parseInt(el.value, 10) || 1) + d));
  el.value = next; renderAll();
}
function setOrderTab(t) { orderTab = t === 'LMT' ? 'LMT' : 'TAP'; renderPanel(); }
function setSplitInstr(i) { splitInstr = ['IDX', 'CE', 'PE'].includes(i) ? i : 'IDX'; renderAll(); }

/* crosshair sheet actions: pending order / alert (trading.js) or a horizontal line on this instrument */
function execCross(kind) {
  if (!sheetCtx) return;
  const c = sheetCtx;
  if (kind === 'HLINE') {
    (hLines[c.key] = hLines[c.key] || []).push({ id: nextHLineId++, price: c.price, style: 'dotted', color: '#facc15', width: 1.5 });
  } else {
    placeCrossOrder(kind, c);
  }
  closeCrossSheet(); drawCharts();
}

/* ---------------------------------------------------------------- event delegation (no inline handlers: CSP) */
const ACTIONS = {
  setMode: (el) => setMode(el.dataset.mode),
  setTF: (el) => setTF(el.dataset.tf, el),
  setSpeed: (el) => setSpeed(parseInt(el.dataset.spd, 10), el),
  zoomAxis: (el) => zoomAxis(parseFloat(el.dataset.f)),
  resetView, goLive, killAll, openChain, closeChain, closeIndModal, applyIndModal, resetCurrentInd,
  confirmLimitExit, closeLimitPop,
  hideBanner: () => setBanner(''),
  toggleSourceMenu,
  pickSource: (el) => pickSource(el.dataset.src),
  toggleStrat: (el) => toggleStrat(el.dataset.s),
  toggleInd: (el) => toggleInd(el.dataset.k),
  openIndModal: (el) => openIndModal(el.dataset.k),
  setTab: (el) => setTab(el.dataset.tab),
  submitOrder: (el) => submitOrder(el.dataset.side),
  setOrderTab: (el) => setOrderTab(el.dataset.tab),
  setSplitInstr: (el) => setSplitInstr(el.dataset.i),
  lotStep: (el) => lotStep(parseInt(el.dataset.d, 10)),
  toggleRisk: () => { const r = $('riskRow'); r.hidden = !r.hidden; },
  pickStrike: (el) => pickStrike(parseFloat(el.dataset.k), el.dataset.side),
  exitPos: (el) => exitPos(parseInt(el.dataset.id, 10), 'MKT EXIT'),
  exitGroup: (el) => exitGroup(el.dataset.key, 'MKT EXIT'),
  openLimitPop: (el) => { const legs = legsOf(el.dataset.key); if (legs.length) openLimitPop(el.dataset.key, getPosLtp(legs[0])); },
  quickLevel: (el) => addQuickLevel(el.dataset.key, el.dataset.kind, parseFloat(el.dataset.pts)),
  openCrossSheet: (el) => openCrossSheet(el.dataset.cid),
  closeCrossSheet,
  execCross: (el) => execCross(el.dataset.kind),
  closeHLineModal, applyHLineModal, deleteHLine,
  cancelOrder: (el) => cancelOrder(parseInt(el.dataset.oid, 10)),
  saveLevels: (el) => {
    const id = parseInt(el.dataset.id, 10);
    updatePosLevels(id, parseFloat($('sl_' + id).value) || 0, parseFloat($('tgt_' + id).value) || 0);
    toast('Levels saved');
  }
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('.src-wrap')) closeSourceMenu();      // click outside the data-source dropdown closes it
  const el = e.target.closest('[data-act]');
  if (!el) return;
  if (el.dataset.backdrop && e.target !== el) return;          // modal: only a click on the dim backdrop closes it
  const fn = ACTIONS[el.dataset.act];
  if (fn) fn(el);
});
document.addEventListener('change', (e) => {
  const t = e.target.dataset.onChange;
  if (t === 'switchIdx') switchIdx(e.target.value);
  else if (t === 'panel') { ordKey = ''; renderPanel(); }
});
document.addEventListener('input', (e) => {
  const t = e.target.dataset.onInput;
  if (t === 'sliderPan') onSliderPan(e.target.value);
  else if (t === 'redraw') drawCharts();
  else if (t === 'panel') renderPanel();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSourceMenu(); });
window.addEventListener('resize', () => drawCharts());

/* ---------------------------------------------------------------- startup */
(function init() {
  Object.keys(CFG).forEach(initSimIdx);
  renderIndToolbar();
  updateModePill();
  renderAll();
  setInterval(tickLoop, 1000);
  const tryRemote = async () => { if (!isRemote() && !remote.entering) await connectRemote(); };
  tryRemote();
  setInterval(tryRemote, 30000);   // keeps retrying while the backend is down or Sahi is not yet connected
})();
