'use strict';
/* ===== chart.js — canvas renderer, overlays, line dragging, pan/zoom gestures ===== */

/* ---------- which instrument a chart is showing (the index, or the selected strike's CE / PE) ---------- */
function instrFor(cid) {
  const k = markets[activeIdx].selectedStrike;
  const type = cid === 'c2' ? 'CE' : cid === 'c3' ? 'PE' : (mode === 'CE' ? 'CE' : mode === 'PE' ? 'PE' : 'IDX');
  const strike = type === 'IDX' ? 'SPOT' : k;
  return { idx: activeIdx, strike, type, key: `${activeIdx}|${strike}|${type}` };
}
const findHLine = (key, id) => (hLines[key] || []).find((x) => x.id === id);

function renderOverlayPills(ovId, cid, meta) {
  const ov = $(ovId), p = meta?.posRef;
  let html = '';
  if (p && meta.toY) {
    const posLtp = getPosLtp(p), pnl = p.legs.reduce((s, l) => s + posPnl(l, posLtp), 0), sameScale = meta.sameScale !== false;
    const entryY = sameScale ? Math.max(24, Math.min(meta.plotH + meta.padT - 16, meta.toY(p.entry))) : 30;
    const multi = p.legs.length > 1 ? 'TOTAL ' : '';
    const lbl = p.type === 'IDX'
      ? `${multi}${p.side} ${p.idx} AVG@${p.entry.toFixed(0)} (${p.qty})`
      : `${multi}${p.side} ${p.strike}${p.type} AVG@${p.entry.toFixed(1)} (${p.qty}) • LTP ${posLtp.toFixed(1)}`;
    const scope = sameScale ? 'ALL' : 'OPT';
    const strip = (kind, cls, name, val, top) => {
      const dragging = activeLineDrag && activeLineDrag.type === 'POS' && activeLineDrag.key === p.key && activeLineDrag.kind === kind;
      return `<div class="line-drag-strip ${dragging ? 'dragging' : ''}" data-drag="POS" data-cid="${cid}" data-key="${p.key}" data-kind="${kind}" style="top:${top}px"><span class="level-pill ${cls}">${name} ${val.toFixed(1)} (${scope}) ↕</span></div>`;
    };
    html += `<div class="trade-pill ${sameScale ? '' : 'docked-top'}" style="top:${entryY}px;border-color:${p.side === 'BUY' ? '#00d084' : '#38bdf8'}">
<span>${lbl}</span><span class="${pnl >= 0 ? 'green' : 'red'}">${pnl >= 0 ? '+' : ''}₹${pnl.toFixed(0)}</span>
<button class="tp-btn tp-mkt" data-act="exitGroup" data-key="${p.key}">MKT</button>
<button class="tp-btn tp-lmt" data-act="openLimitPop" data-key="${p.key}">LMT</button>${!p.sl ? `<button class="tp-btn tp-sl" data-act="quickLevel" data-key="${p.key}" data-kind="SL" data-pts="10">+SL</button>` : ''}${!p.tgt ? `<button class="tp-btn tp-tgt" data-act="quickLevel" data-key="${p.key}" data-kind="TGT" data-pts="20">+TGT</button>` : ''}</div>`;
    const levels = [['SL', 'sl', p.sl], ['TGT', 'tgt', p.tgt], ['LMT', 'lmt', p.exitLimit]].filter((l) => l[2]);
    levels.forEach(([kind, cls, val], i) => { html += strip(kind, cls, kind, val, sameScale ? meta.toY(val) : 62 + i * 28); });
  }
  const ik = instrFor(cid).key;
  if (meta?.toY) {
    (hLines[ik] || []).forEach((hl) => {
      const y = meta.toY(hl.price);
      if (y < meta.padT || y > meta.padT + meta.plotH) return;
      const dragging = activeLineDrag && activeLineDrag.type === 'HLINE' && activeLineDrag.key === ik && activeLineDrag.lineId === hl.id;
      html += `<div class="line-drag-strip compact ${dragging ? 'dragging' : ''}" data-drag="HLINE" data-cid="${cid}" data-key="${ik}" data-line-id="${hl.id}" style="top:${y}px"><span class="level-pill hline" style="border-color:${hl.color};color:${hl.color}">H ${hl.price.toFixed(2)} (${hl.style === 'solid' ? '—' : '•••'}) ⚙</span></div>`;
    });
  }
  ov.innerHTML = html;
}

function rrect(ctx, x, y, w, h, r) { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h); }

function drawOne(cid, ovId, hintId, arr, posRef, previewRef, oscId) {
  const canvas = $(cid), rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr; canvas.height = rect.height * dpr;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);

  const vs = viewState[cid];
  $(hintId).textContent = `${vs.scale >= 1 ? vs.scale.toFixed(1) : vs.scale.toFixed(2)}x${vs.locked ? ' 🔒' : ''}`;

  const w = rect.width, h = rect.height, padT = 24, padB = 24, padR = AXIS_W, plotW = Math.max(40, w - padR), plotH = Math.max(40, h - padT - padB);
  ctx.clearRect(0, 0, w, h);
  if (!arr || !arr.length) {
    ctx.fillStyle = '#8b9bb4'; ctx.font = '12px sans-serif';
    ctx.fillText(isRemote() ? 'Loading…' : 'No data', 12, h / 2);
    $(ovId).innerHTML = ''; $(oscId).style.display = 'none';
    return;
  }
  const volH = Math.min(54, Math.max(18, plotH * 0.22)), priceH = Math.max(28, plotH - volH);
  const step = Math.max(1.6, Math.min(48, 11 * candleZoom)), cw = Math.max(1.2, step * 0.72);
  const visibleCount = Math.max(2, Math.floor(plotW / step));
  const rightPadCount = Math.min(6, Math.floor(visibleCount * 0.15));

  const maxPan = Math.max(0, arr.length - visibleCount);
  const slider = $('panSlider');
  slider.max = maxPan;
  if (followLive) panX = 0; else panX = Math.min(panX, maxPan);
  slider.value = panX;

  const end = Math.max(1, arr.length - panX), start = Math.max(0, end - visibleCount);
  const data = arr.slice(start, end);

  let min = Infinity, max = -Infinity, maxVol = 1;
  data.forEach((d) => { if (d.l < min) min = d.l; if (d.h > max) max = d.h; if (d.v > maxVol) maxVol = d.v; });
  const chartMid = (min + max) / 2 || 1;
  const sameScale = !posRef || Math.abs(posRef.entry - chartMid) < chartMid * 0.45;
  const activeLines = sameScale ? (posRef || previewRef) : previewRef;
  if (activeLines) ['entry', 'sl', 'tgt', 'exitLimit'].forEach((k) => { if (activeLines[k]) { min = Math.min(min, activeLines[k]); max = Math.max(max, activeLines[k]); } });
  if (max === min) { max += 1; min -= 1; }
  const baseMid = (max + min) / 2, baseSpan = Math.max(1, max - min);
  const mid = baseMid + vs.pan, half = (baseSpan / 2) / vs.scale, lo = mid - half, hi = mid + half;
  const toY = (v) => padT + priceH * (1 - (v - lo) / (hi - lo));
  const toV = (y) => lo + (1 - (y - padT) / priceH) * (hi - lo);

  ctx.fillStyle = '#0d131f'; ctx.fillRect(plotW, 0, padR, h - padB);
  ctx.strokeStyle = '#182030'; ctx.font = '10px sans-serif';
  const tickCount = vs.scale > 6 ? 8 : vs.scale < 0.3 ? 4 : 6;
  for (let i = 0; i <= tickCount; i++) {
    const v = lo + (hi - lo) * (i / tickCount), y = toY(v);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke();
    ctx.fillStyle = '#3b82f6'; ctx.fillRect(plotW, y, 5, 1);
    ctx.fillStyle = '#cbd5e1'; ctx.fillText(v.toFixed(v > 1000 ? 1 : 2), plotW + 6, y + 3);
  }

  ctx.fillStyle = '#0b0f17'; ctx.fillRect(0, h - padB, w, padB);
  ctx.strokeStyle = '#222d42'; ctx.beginPath(); ctx.moveTo(0, h - padB); ctx.lineTo(w, h - padB); ctx.stroke();
  const xOffset = panX === 0 ? rightPadCount * step : 0;
  const xFor = (i) => plotW - xOffset - (data.length - 1 - i) * step;
  if (!TFS[activeTF].cal) {                 // dashed line where one trading day ends and the next begins
    for (let i = 1; i < data.length; i++) {
      if (istDayKey(data[i - 1].ts) === istDayKey(data[i].ts)) continue;
      const px = xFor(i) - step * 0.5;
      if (px <= 6 || px >= plotW - 6) continue;
      ctx.save(); ctx.strokeStyle = 'rgba(148,163,184,0.55)'; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(px, padT); ctx.lineTo(px, h); ctx.stroke(); ctx.restore();
      ctx.fillStyle = '#94a3b8'; ctx.font = 'bold 8.5px sans-serif'; ctx.fillText('15:30', px + 3, h - 14);
    }
  }
  const tTicks = Math.min(5, Math.max(2, data.length));
  ctx.fillStyle = '#94a3b8'; ctx.font = '9px sans-serif';
  for (let t = 0; t < tTicks; t++) {
    const idx = Math.round((t / (tTicks - 1)) * (data.length - 1)), d = data[idx], x = xFor(idx);
    if (!d || x < 14 || x > plotW - 46) continue;
    ctx.strokeStyle = '#1e293b'; ctx.beginPath(); ctx.moveTo(x, h - padB); ctx.lineTo(x, h - padB + 5); ctx.stroke();
    ctx.fillStyle = '#94a3b8'; ctx.fillText(fmtAxisTime(d.ts, activeTF), x - 24, h - 6);
  }  ctx.fillStyle = '#38bdf8'; ctx.font = 'bold 9px sans-serif';
  ctx.fillText(fmtClockSec(simEpochSec), plotW + 4, h - 6);

  /* volume histogram, one bar per candle of the active timeframe */
  const volBaseY = padT + plotH;
  ctx.strokeStyle = 'rgba(59,130,246,0.22)';
  ctx.beginPath(); ctx.moveTo(0, volBaseY - volH); ctx.lineTo(plotW, volBaseY - volH); ctx.stroke();
  data.forEach((d, i) => {
    const x = xFor(i), up = d.c >= d.o, barH = Math.max(2, (d.v / maxVol) * volH);
    ctx.fillStyle = up ? 'rgba(0,208,132,0.28)' : 'rgba(255,77,90,0.28)';
    ctx.fillRect(x - cw / 2, volBaseY - barH, cw, barH);
  });
  ctx.fillStyle = '#94a3b8'; ctx.font = 'bold 9px sans-serif';
  ctx.fillText(`VOL ${activeTF} ${fmtVol(data[data.length - 1]?.v ?? 0)}`, 6, volBaseY - volH + 11);

  if (indCfg.kl.enabled) [0.25, 0.5, 0.75].forEach((r) => { const y = toY(min + (max - min) * r); ctx.setLineDash([2, 4]); ctx.strokeStyle = 'rgba(245,158,11,0.55)'; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); ctx.setLineDash([]); });
  if (indCfg.fib.enabled) [0.382, 0.5, 0.618, 1.618].forEach((r) => { const y = toY(min + (max - min) * Math.min(1, r / 1.618)); ctx.strokeStyle = 'rgba(59,130,246,0.45)'; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); });

  const ik = instrFor(cid).key;
  (hLines[ik] || []).forEach((hl) => {
    const y = toY(hl.price);
    if (y < padT - 8 || y > padT + priceH + 8) return;
    ctx.save(); ctx.strokeStyle = hl.color || '#facc15'; ctx.lineWidth = hl.width || 1.5; ctx.setLineDash(hl.style === 'solid' ? [] : [5, 4]);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); ctx.restore();
    ctx.fillStyle = hl.color || '#facc15'; ctx.fillRect(plotW, y - 8, padR, 16);
    ctx.fillStyle = '#070a0f'; ctx.font = 'bold 9px sans-serif'; ctx.fillText(hl.price.toFixed(2), plotW + 3, y + 3);
  });
  data.forEach((d, i) => {
    const x = xFor(i), up = d.c >= d.o;
    ctx.strokeStyle = ctx.fillStyle = up ? '#00d084' : '#ff4d5a';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, toY(d.h)); ctx.lineTo(x, toY(d.l)); ctx.stroke();
    const yo = toY(d.o), yc = toY(d.c);
    ctx.fillRect(x - cw / 2, Math.min(yo, yc), cw, Math.max(1.5, Math.abs(yc - yo)));
    if (indCfg.frac.enabled && i > 1 && i < data.length - 2) {
      ctx.font = '9px sans-serif';
      if (d.h > data[i - 1].h && d.h > data[i - 2].h && d.h > data[i + 1].h && d.h > data[i + 2].h) { ctx.fillStyle = '#fcd34d'; ctx.fillText('▼', x - 3, toY(d.h) - 3); }
      if (d.l < data[i - 1].l && d.l < data[i - 2].l && d.l < data[i + 1].l && d.l < data[i + 2].l) { ctx.fillStyle = '#86efac'; ctx.fillText('▲', x - 3, toY(d.l) + 10); }
    }
  });

  const line = (vals, color) => { ctx.strokeStyle = color; ctx.lineWidth = 1.2; ctx.beginPath(); vals.forEach((v, i) => { const x = xFor(i), y = toY(v); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }); ctx.stroke(); ctx.lineWidth = 1; };
  if (indCfg.ema9.enabled) line(ema(data, indCfg.ema9.period), indCfg.ema9.color);
  if (indCfg.ema21.enabled) line(ema(data, indCfg.ema21.period), indCfg.ema21.color);
  if (indCfg.vwap.enabled) line(vwap(data), indCfg.vwap.color);
  if (indCfg.st.enabled) {
    const st = superTrend(data, indCfg.st.period, indCfg.st.mult);
    for (let i = 1; i < st.length; i++) { ctx.strokeStyle = st[i].dir === 1 ? '#00d084' : '#ff4d5a'; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.moveTo(xFor(i - 1), toY(st[i - 1].val)); ctx.lineTo(xFor(i), toY(st[i].val)); ctx.stroke(); }
    ctx.lineWidth = 1;
  }
  if (indCfg.ob.enabled) {
    const mOb = indCfg.ob.mult;
    for (let i = 2; i < data.length - 2; i++) {
      const prev = data[i - 1], cur = data[i];
      if (prev.c < prev.o && cur.c > cur.o && (cur.c - cur.o) > Math.abs(prev.o - prev.c) * mOb) { ctx.fillStyle = 'rgba(0,208,132,0.16)'; ctx.fillRect(xFor(i - 1), toY(prev.h), plotW - xFor(i - 1), Math.max(4, toY(prev.l) - toY(prev.h))); }
      if (prev.c > prev.o && cur.c < cur.o && (cur.o - cur.c) > Math.abs(prev.o - prev.c) * mOb) { ctx.fillStyle = 'rgba(255,77,90,0.16)'; ctx.fillRect(xFor(i - 1), toY(prev.h), plotW - xFor(i - 1), Math.max(4, toY(prev.l) - toY(prev.h))); }
    }
  }
  if (indCfg.fvg.enabled) {
    const wFvg = indCfg.fvg.width;
    for (let i = 2; i < data.length; i++) {
      const c1 = data[i - 2], c3 = data[i];
      if (c3.l > c1.h) { ctx.fillStyle = 'rgba(56,189,248,0.18)'; ctx.fillRect(xFor(i - 1), toY(c3.l), step * wFvg, Math.max(3, toY(c1.h) - toY(c3.l))); }
      else if (c3.h < c1.l) { ctx.fillStyle = 'rgba(245,158,11,0.18)'; ctx.fillRect(xFor(i - 1), toY(c1.l), step * wFvg, Math.max(3, toY(c3.h) - toY(c1.l))); }
    }
  }
  if (indCfg.ut.enabled && data.length > 1) {
    let trail = data[0].c, pos = 1;
    for (let i = 1; i < data.length; i++) {
      const d = data[i], prev = data[i - 1];
      const atr = Math.max(0.5, Math.max(d.h - d.l, Math.abs(d.h - prev.c), Math.abs(d.l - prev.c))), nLoss = indCfg.ut.mult * atr;
      trail = d.c > trail ? Math.max(trail, d.c - nLoss) : Math.min(trail, d.c + nLoss);
      const x = xFor(i);
      if (prev.c <= trail && d.c > trail && pos !== 1) { pos = 1; ctx.fillStyle = '#00d084'; ctx.fillRect(x - 13, toY(d.l) + 4, 26, 11); ctx.fillStyle = '#070a0f'; ctx.font = 'bold 8px sans-serif'; ctx.fillText('BUY', x - 8, toY(d.l) + 12); }
      else if (prev.c >= trail && d.c < trail && pos !== -1) { pos = -1; ctx.fillStyle = '#ff4d5a'; ctx.fillRect(x - 14, toY(d.h) - 15, 28, 11); ctx.fillStyle = '#fff'; ctx.font = 'bold 8px sans-serif'; ctx.fillText('SELL', x - 10, toY(d.h) - 7); }
    }
  }
  if (indCfg.fii.enabled) {
    const avgV = data.reduce((a, b) => a + b.v, 0) / data.length;
    data.forEach((d, i) => {
      if (d.v > avgV * indCfg.fii.mult) {
        const x = xFor(i), isBuy = d.c >= d.o, y = isBuy ? toY(d.l) + 20 : toY(d.h) - 20;
        ctx.fillStyle = isBuy ? 'rgba(16,185,129,0.9)' : 'rgba(239,68,68,0.9)'; ctx.fillRect(x - 22, y - 9, 48, 11);
        ctx.fillStyle = '#fff'; ctx.font = 'bold 7px sans-serif'; ctx.fillText((isBuy ? 'FII ' : 'DII ') + d.c.toFixed(0), x - 19, y - 1);
      }
    });
  }
  if (orbRange && cid === 'c1' && mode !== 'CE' && mode !== 'PE' && activeStrat === 'ORB') {
    [orbRange.high, orbRange.low].forEach((v) => { const y = toY(v); ctx.setLineDash([6, 3]); ctx.strokeStyle = 'rgba(252,211,77,0.8)'; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); ctx.setLineDash([]); });
  }

  const drawDotLine = (val, col, tag = '') => {
    if (val === null || val === undefined) return;
    const y = toY(val);
    ctx.save(); ctx.setLineDash([2, 4]); ctx.strokeStyle = col; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke(); ctx.restore();
    ctx.fillStyle = col; ctx.fillRect(plotW, y - 8, padR, 16);
    ctx.fillStyle = '#070a0f'; ctx.font = 'bold 9px sans-serif'; ctx.fillText(`${tag}${val.toFixed(1)}`, plotW + 2, y + 3);
  };
  if (posRef && sameScale) {
    drawDotLine(posRef.entry, posRef.side === 'BUY' ? '#00d084' : '#38bdf8', 'A ');
    drawDotLine(posRef.sl, '#ff4d5a'); drawDotLine(posRef.tgt, '#00d084'); drawDotLine(posRef.exitLimit, '#3b82f6');
  } else if (previewRef) {
    drawDotLine(previewRef.sl, 'rgba(255,77,90,0.8)'); drawDotLine(previewRef.tgt, 'rgba(0,208,132,0.8)');
  }

  const lastC = data[data.length - 1];
  if (lastC) {
    const ly = toY(lastC.c), up = lastC.c >= lastC.o;
    ctx.setLineDash([2, 2]); ctx.strokeStyle = up ? '#00d084' : '#ff4d5a'; ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(plotW, ly); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = up ? '#00d084' : '#ff4d5a'; ctx.fillRect(plotW, ly - 8, padR, 16);
    ctx.fillStyle = '#070a0f'; ctx.font = 'bold 9px sans-serif'; ctx.fillText(lastC.c.toFixed(1), plotW + 3, ly + 3);
  }

  const plusBtn = $('plus' + cid.slice(1));
  if (crosshairPos.active && crosshairPos.cid === cid) {
    canvas.classList.add('cross-active');
    const cx = Math.max(0, Math.min(plotW, crosshairPos.x)), cy = Math.max(padT, Math.min(padT + priceH, crosshairPos.y));
    const cp = toV(cy);
    const relIdx = Math.max(0, Math.min(data.length - 1, Math.round((cx - (plotW - xOffset - (data.length - 1) * step)) / Math.max(1, step))));
    const barTs = data[relIdx]?.ts ?? simEpochSec;
    crosshairPos.price = cp; crosshairPos.ts = barTs;
    ctx.save();
    ctx.strokeStyle = 'rgba(250,204,21,0.9)'; ctx.lineWidth = 1.1; ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, h - padB); ctx.moveTo(0, cy); ctx.lineTo(plotW, cy); ctx.stroke();
    ctx.setLineDash([]); ctx.strokeStyle = '#facc15'; ctx.lineWidth = 1.8;
    ctx.beginPath(); ctx.moveTo(cx - 8, cy); ctx.lineTo(cx + 8, cy); ctx.moveTo(cx, cy - 8); ctx.lineTo(cx, cy + 8); ctx.stroke();
    ctx.fillStyle = '#facc15'; rrect(ctx, plotW + 1, cy - 10, padR - 2, 20, 6); ctx.fill();
    ctx.fillStyle = '#0b0f17'; ctx.font = 'bold 9.5px sans-serif'; ctx.fillText(cp.toFixed(2), plotW + 5, cy + 3.5);
    const dtLbl = fmtCrossTime(barTs, activeTF);
    ctx.font = 'bold 9.5px sans-serif';
    const tw = Math.max(78, ctx.measureText(dtLbl).width + 14), tx = Math.max(4, Math.min(plotW - tw - 2, cx - tw / 2));
    ctx.fillStyle = '#facc15'; rrect(ctx, tx, h - padB + 2, tw, 19, 8); ctx.fill();
    ctx.fillStyle = '#0b0f17'; ctx.fillText(dtLbl, tx + 7, h - padB + 14.5);
    ctx.restore();
    plusBtn.style.top = `${cy}px`; plusBtn.classList.add('open');
  } else {
    canvas.classList.remove('cross-active'); plusBtn.classList.remove('open');
  }
  chartMeta[cid] = { w, h, padT, padB, padR, plotH: priceH, step, baseSpan, toY, toV, posRef, sameScale };
  renderOverlayPills(ovId, cid, chartMeta[cid]);

  const oscParts = [];
  if (indCfg.rsi.enabled) { const rv = rsi(arr, indCfg.rsi.period), tag = rv >= indCfg.rsi.ob ? 'OB' : rv <= indCfg.rsi.os ? 'OS' : ''; oscParts.push(`RSI(${indCfg.rsi.period}) ${rv.toFixed(1)}${tag ? ' ' + tag : ''}`); }
  if (indCfg.ao.enabled) oscParts.push(`AO ${ao(arr).at(-1).toFixed(1)}`);
  if (indCfg.cmf.enabled) oscParts.push(`CMF(${indCfg.cmf.period}) ${cmf(arr, indCfg.cmf.period).toFixed(2)}`);
  const ob = $(oscId); ob.style.display = oscParts.length ? 'block' : 'none'; ob.textContent = oscParts.join(' | ');
}

function getIndexChartPosition(sym) {
  const k = markets[sym].selectedStrike;
  return aggregateFor(sym, 'SPOT', 'IDX') || aggregateFor(sym, k, 'CE') || aggregateFor(sym, k, 'PE') || null;
}

function drawCharts() {
  const m = markets[activeIdx];
  if (!m) return;
  const k = m.selectedStrike, st = m.chain[k] || { ce: 0, pe: 0 };
  const slPts = parseFloat($('slInp').value) || 0, tgtPts = parseFloat($('tgtInp').value) || 0;
  const makePrev = (ltp) => (slPts > 0 || tgtPts > 0) ? { sl: slPts > 0 ? Math.max(0.5, ltp - slPts) : null, tgt: tgtPts > 0 ? ltp + tgtPts : null } : null;
  const pIdx = getIndexChartPosition(activeIdx);
  const pCE = aggregateFor(activeIdx, k, 'CE'), pPE = aggregateFor(activeIdx, k, 'PE');
  const idxArr = m.tfHist[activeTF] || [];
  const ceArr = () => histFor(activeIdx, k, 'ce'), peArr = () => histFor(activeIdx, k, 'pe');
  const clearOv = (...ids) => ids.forEach((id) => { $(id).innerHTML = ''; $('plus' + id.slice(2)).classList.remove('open'); });

  if (mode === 'SPOT') {
    $('tag1').textContent = `${activeIdx} ${activeTF}`; $('ltp1').textContent = m.spot.toFixed(2);
    drawOne('c1', 'ov1', 'axHint1', idxArr, pIdx, makePrev(m.spot), 'osc1');
    clearOv('ov2', 'ov3');
  } else if (mode === 'CE') {
    $('tag1').textContent = `${k} CE (${activeTF})`; $('ltp1').textContent = `₹${st.ce.toFixed(1)}`;
    drawOne('c1', 'ov1', 'axHint1', ceArr(), pCE, makePrev(st.ce), 'osc1');
    clearOv('ov2', 'ov3');
  } else if (mode === 'PE') {
    $('tag1').textContent = `${k} PE (${activeTF})`; $('ltp1').textContent = `₹${st.pe.toFixed(1)}`;
    drawOne('c1', 'ov1', 'axHint1', peArr(), pPE, makePrev(st.pe), 'osc1');
    clearOv('ov2', 'ov3');
  } else {
    $('tag1').textContent = `${activeIdx} ${activeTF}`; $('ltp1').textContent = m.spot.toFixed(1);
    $('tag2').textContent = `${k} CE`; $('ltp2').textContent = `₹${st.ce.toFixed(1)}`;
    $('tag3').textContent = `${k} PE`; $('ltp3').textContent = `₹${st.pe.toFixed(1)}`;
    drawOne('c1', 'ov1', 'axHint1', idxArr, pIdx, makePrev(m.spot), 'osc1');
    drawOne('c2', 'ov2', 'axHint2', ceArr(), pCE, makePrev(st.ce), 'osc2');
    drawOne('c3', 'ov3', 'axHint3', peArr(), pPE, makePrev(st.pe), 'osc3');
  }
}


/* ---------------------------------------------------------------- crosshair actions sheet + horizontal-line settings */
function closeCrossSheet() { sheetCtx = null; $('crossSheet').classList.remove('open'); }
function closeCrosshair() {
  crosshairPos.active = false; crosshairPos.cid = null;
  ['c1', 'c2', 'c3'].forEach((id) => { $(id).classList.remove('cross-active'); $('plus' + id.slice(1)).classList.remove('open'); });
  closeCrossSheet();
  drawCharts();
}
function openCrossSheet(cid) {
  if (!crosshairPos.active || crosshairPos.cid !== cid) return;
  const ins = instrFor(cid), qty = readRiskInputs().lots * CFG[activeIdx].lot, price = crosshairPos.price;
  sheetCtx = { cid, ...ins, qty, price };
  $('csBuyTxt').textContent = `Buy ${qty} at ${price.toFixed(2)} TRG`;
  $('csSellTxt').textContent = `Sell ${qty} at ${price.toFixed(2)} LMT`;
  $('csAlertTxt').textContent = `Create alert @ ${price.toFixed(2)}`;
  $('csHLineTxt').textContent = `Draw horizontal line @ ${price.toFixed(2)}`;
  $('crossSheet').classList.add('open');
}

function openHLineModal(key, lineId) {
  const hl = findHLine(key, lineId);
  if (!hl) return;
  editingHLine = { key, lineId };
  $('hl_price').value = hl.price.toFixed(2);
  $('hl_style').value = hl.style || 'dotted';
  $('hl_width').value = hl.width || 1.5;
  $('hl_color').value = hl.color || '#facc15';
  $('hlineModal').classList.add('open');
}
function closeHLineModal() { editingHLine = null; $('hlineModal').classList.remove('open'); }
function applyHLineModal() {
  if (!editingHLine) return;
  const hl = findHLine(editingHLine.key, editingHLine.lineId);
  if (hl) {
    hl.price = Math.max(0.5, parseFloat($('hl_price').value) || hl.price);
    hl.style = $('hl_style').value === 'solid' ? 'solid' : 'dotted';
    hl.width = Math.max(1, Math.min(6, parseFloat($('hl_width').value) || 1.5));
    if (/^#[0-9a-fA-F]{6}$/.test($('hl_color').value)) hl.color = $('hl_color').value;
  }
  closeHLineModal(); drawCharts();
}
function deleteHLine() {
  if (!editingHLine) return;
  hLines[editingHLine.key] = (hLines[editingHLine.key] || []).filter((x) => x.id !== editingHLine.lineId);
  closeHLineModal(); drawCharts();
}

/* ---------------------------------------------------------------- price-axis drag (vertical zoom) */
function zoomAxis(f) { ['c1', 'c2', 'c3'].forEach((id) => { viewState[id].scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, viewState[id].scale * f)); viewState[id].locked = true; }); drawCharts(); }
function resetAxisLock() { ['c1', 'c2', 'c3'].forEach((id) => { viewState[id].pan = 0; viewState[id].scale = 1.0; viewState[id].locked = false; }); }
function resetView() { candleZoom = 1.0; $('zxTag1').textContent = 'Z 1.0x'; resetAxisLock(); goLive(); }
function goLive() { followLive = true; panX = 0; $('panSlider').value = 0; drawCharts(); }
function onSliderPan(val) { followLive = false; panX = parseInt(val, 10) || 0; drawCharts(); }

[['axis1', 'c1'], ['axis2', 'c2'], ['axis3', 'c3']].forEach(([axId, cid]) => {
  const ax = $(axId);
  let activeDrag = null, lastTap = 0;
  ax.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    const now = Date.now();
    if (now - lastTap < 300) { viewState[cid].pan = 0; viewState[cid].scale = 1.0; viewState[cid].locked = false; drawCharts(); return; }
    lastTap = now;
    try { ax.setPointerCapture(e.pointerId); } catch (_) { /* unsupported */ }
    ax.classList.add('dragging'); viewState[cid].locked = true;
    activeDrag = { pointerId: e.pointerId, lastY: e.clientY };
  });
  ax.addEventListener('pointermove', (e) => {
    if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
    const dy = e.clientY - activeDrag.lastY;
    viewState[cid].scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, viewState[cid].scale * Math.exp(-dy * 0.014)));
    activeDrag.lastY = e.clientY; drawCharts();
  });
  const endDrag = (e) => {
    if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
    activeDrag = null; ax.classList.remove('dragging');
    try { if (ax.hasPointerCapture(e.pointerId)) ax.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
  };
  ax.addEventListener('pointerup', endDrag); ax.addEventListener('pointercancel', endDrag);
});

/* ---------------------------------------------------------------- SL / TGT / LMT and horizontal-line dragging */
['ov1', 'ov2', 'ov3'].forEach((ovId) => {
  $(ovId).addEventListener('pointerdown', (e) => {
    const strip = e.target.closest('.line-drag-strip');
    if (!strip) return;
    e.preventDefault(); e.stopPropagation();
    const base = { pointerId: e.pointerId, cid: strip.dataset.cid, key: strip.dataset.key, startY: e.clientY, moved: false };
    activeLineDrag = strip.dataset.drag === 'HLINE'
      ? { ...base, type: 'HLINE', lineId: parseInt(strip.dataset.lineId, 10) }
      : { ...base, type: 'POS', kind: strip.dataset.kind };
    drawCharts();
  });
});
function handleLineMove(e) {
  const d = activeLineDrag;
  if (!d || e.pointerId !== d.pointerId) return;
  e.preventDefault();
  if (Math.abs(e.clientY - d.startY) > 7) d.moved = true;
  const meta = chartMeta[d.cid], c = $(d.cid);
  if (!meta || !c) return;
  const yIn = e.clientY - c.getBoundingClientRect().top;
  if (d.type === 'HLINE') {
    const hl = findHLine(d.key, d.lineId);
    if (hl && d.moved) hl.price = Math.max(0.5, Math.round(meta.toV(yIn) * 100) / 100);
  } else {
    const legs = legsOf(d.key);
    if (!legs.length) return;
    const first = legs[0];
    let val;
    if (meta.sameScale !== false) {
      val = Math.max(0.5, Math.round(meta.toV(yIn) * 10) / 10);
    } else {
      const dy = (d.startY - e.clientY) * 0.6;
      const base = (d.kind === 'SL' ? first.sl : d.kind === 'TGT' ? first.tgt : first.exitLimit) || getPosLtp(first);
      val = Math.max(0.5, Math.round((base + dy) * 10) / 10);
      d.startY = e.clientY;
    }
    legs.forEach((p) => { if (d.kind === 'SL') p.sl = val; else if (d.kind === 'TGT') p.tgt = val; else if (d.kind === 'LMT') p.exitLimit = val; });
    legs.forEach(syncDrawerInputs);
  }
  drawCharts();
}
function handleLineEnd(e) {
  const d = activeLineDrag;
  if (!d || e.pointerId !== d.pointerId) return;
  activeLineDrag = null;
  if (!d.moved) { if (d.type === 'HLINE') openHLineModal(d.key, d.lineId); else editLevelPrompt(d.key, d.kind); }
  renderAll();
}
window.addEventListener('pointermove', handleLineMove, { passive: false });
window.addEventListener('pointerup', handleLineEnd);
window.addEventListener('pointercancel', handleLineEnd);

function syncDrawerInputs(p) {
  const slEl = $('sl_' + p.id), tgtEl = $('tgt_' + p.id);
  if (slEl && document.activeElement !== slEl) slEl.value = p.sl ? p.sl.toFixed(1) : '';
  if (tgtEl && document.activeElement !== tgtEl) tgtEl.value = p.tgt ? p.tgt.toFixed(1) : '';
}

/* ---------------------------------------------------------------- pan (swipe), pinch zoom, wheel, long-press crosshair */
const pointers = new Map();
let pinchStartDist = 0, pinchStartZoom = 1.0, swipeCarryPx = 0, longPressTimer = null, pressState = null;
const LONG_PRESS_MS = 420;

/* mouse hover: the crosshair follows the cursor (a pinned long-press / touch crosshair is never overridden) */
let hoverRaf = 0;
function hideHoverCrosshair(id) {
  if (!crosshairPos.hover || crosshairPos.cid !== id || sheetCtx) return;
  crosshairPos.active = false; crosshairPos.cid = null; crosshairPos.hover = false;
  ['c1', 'c2', 'c3'].forEach((k) => { $(k).classList.remove('cross-active'); $('plus' + k.slice(1)).classList.remove('open'); });
  drawCharts();
}
function hoverCrosshair(id, x, y, width) {
  if (activeLineDrag || sheetCtx) return;
  if (crosshairPos.active && !crosshairPos.hover) return;           // pinned crosshair wins
  if (x > width - AXIS_W) { hideHoverCrosshair(id); return; }        // price axis: no crosshair
  crosshairPos = { cid: id, x, y, price: 0, ts: 0, active: true, hover: true };
  if (!hoverRaf) hoverRaf = requestAnimationFrame(() => { hoverRaf = 0; drawCharts(); });
}
function getPinchDist() { const pts = [...pointers.values()]; return pts.length < 2 ? 0 : Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y); }
function clearLongPress() { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } }
['c1', 'c2', 'c3'].forEach((id) => {
  const c = $(id);
  c.addEventListener('pointerdown', (e) => {
    if (activeLineDrag) return;
    const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    if (x > r.width - AXIS_W) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      clearLongPress(); if (pressState) pressState.moved = true;
      pinchStartDist = Math.max(12, getPinchDist()); pinchStartZoom = candleZoom;
      return;
    }
    swipeCarryPx = 0;
    pressState = { pointerId: e.pointerId, x, y, moved: false, longTriggered: false, wasActive: crosshairPos.active && crosshairPos.cid === id && !crosshairPos.hover };
    clearLongPress();
    longPressTimer = setTimeout(() => {      // press-and-hold: drop the crosshair here
      if (!pressState || pressState.pointerId !== e.pointerId || pressState.moved || !chartMeta[id]) return;
      pressState.longTriggered = true;
      crosshairPos = { cid: id, x: pressState.x, y: pressState.y, price: 0, ts: 0, active: true };
      drawCharts();
    }, LONG_PRESS_MS);
  });
  c.addEventListener('pointermove', (e) => {
    const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    if (e.pointerType === 'mouse' && e.buttons === 0) { hoverCrosshair(id, x, y, r.width); return; }   // plain mouse hover
    const mine = pressState && pressState.pointerId === e.pointerId;
    if (mine && Math.hypot(x - pressState.x, y - pressState.y) > 8) { pressState.moved = true; clearLongPress(); }
    // while the crosshair is up, dragging moves it instead of panning the chart
    if (mine && crosshairPos.active && crosshairPos.cid === id && (pressState.longTriggered || (pressState.wasActive && pressState.moved))) {
      crosshairPos.x = Math.max(0, Math.min(x, r.width - AXIS_W)); crosshairPos.y = y;
      drawCharts();
      return;
    }
    if (activeLineDrag || !pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId), dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      candleZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinchStartZoom * (Math.max(12, getPinchDist()) / pinchStartDist)));
      $('zxTag1').textContent = `Z ${candleZoom.toFixed(1)}x`; drawCharts();
    } else if (pointers.size === 1) {
      if (crosshairPos.hover && crosshairPos.active && (Math.abs(dx) > 0 || Math.abs(dy) > 0)) { crosshairPos.active = false; crosshairPos.cid = null; }   // panning with the mouse: hide the hover crosshair
      const meta = chartMeta[id], step = meta?.step || 11;
      swipeCarryPx += dx;
      const barsDelta = Math.trunc(swipeCarryPx / Math.max(4, step));
      if (barsDelta !== 0) { followLive = false; panX = Math.max(0, panX + barsDelta); swipeCarryPx -= barsDelta * Math.max(4, step); }
      if (meta && Math.abs(dy) > 0.5) {
        const span = (meta.baseSpan || 100) / (viewState[id].scale || 1);
        viewState[id].pan += (dy / (meta.plotH || 200)) * span; viewState[id].locked = true;
      }
      drawCharts();
    }
  });
  // leaving the chart hides a hover crosshair, unless the mouse is heading for its "+" button
  c.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && e.relatedTarget !== $('plus' + id.slice(1))) hideHoverCrosshair(id); });
  $('plus' + id.slice(1)).addEventListener('pointerleave', (e) => { if (e.relatedTarget !== c) hideHoverCrosshair(id); });
  const dropPtr = (e, cancelled) => {
    clearLongPress();
    if (pressState && pressState.pointerId === e.pointerId) {
      const tap = !pressState.moved && !pressState.longTriggered && pressState.wasActive;
      pressState = null;
      if (tap && !cancelled) closeCrosshair();   // a plain tap on an active crosshair dismisses it
    }
    pointers.delete(e.pointerId); if (pointers.size < 2) pinchStartDist = 0;
  };
  c.addEventListener('pointerup', (e) => dropPtr(e, false)); c.addEventListener('pointercancel', (e) => dropPtr(e, true));
  c.addEventListener('wheel', (e) => {
    e.preventDefault(); const r = c.getBoundingClientRect();
    if (e.clientX - r.left > r.width - AXIS_W) { viewState[id].scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, viewState[id].scale * (e.deltaY < 0 ? 1.35 : 0.74))); viewState[id].locked = true; drawCharts(); }
    else { candleZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, candleZoom * (e.deltaY < 0 ? 1.25 : 0.8))); $('zxTag1').textContent = `Z ${candleZoom.toFixed(1)}x`; drawCharts(); }
  }, { passive: false });
});
