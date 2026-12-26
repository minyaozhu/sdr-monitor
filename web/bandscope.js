// SPDX-License-Identifier: GPL-3.0-or-later
// One band as a big live spectrum + waterfall with the channels' names on it, for a page that knows its own channels
// (Airband, Public safety, Maritime, UHF voice, P25). It looks like the SSB and Broadcast tabs' and is fed by /ws/zoom (sdrapp/zoom.py): sharp at any zoom, and it
// never moves the tuner.
//   const s = BandScope({radio ('b210'), lo, hi, step, snap, minSpan, shown, names, marks, passband, away, onPick, onBring})       fills #scope
//     names()   -> [{f, text, db, age (0 new .. 1 old), on (on the air now), play (being heard)}]
//     marks()   -> [{lo, hi, text}] places that are no channel, shaded and named in grey at the bottom (optional)
//     passband()-> [lo, hi] Hz being heard, or null          away() -> why there is nothing to see here, or ''
//     onPick(f)    a name or a place was clicked, on the channel raster (snap: first moved to the peak beside it)          onBring()  a click while away
//   s.zoom(k), s.all(), s.draw()          Load after spectheme.js.
'use strict';
function BandScope(o) {
  const box = document.getElementById('scope'), clamp = (v, a, b) => Math.max(a, Math.min(b, v)), T = () => specTheme.t();
  document.head.insertAdjacentHTML('beforeend', `<style>
#scope{position:relative;display:flex;flex-direction:column;border:1px solid var(--spec-border);border-radius:6px;overflow:hidden;background:var(--spec-bg)}
#scope.wheel{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)} #scope canvas{display:block;width:100%;touch-action:none;cursor:crosshair}
#scSpec{height:49.6%;flex:none} #scFallBox{flex:1;min-height:0;position:relative} #scFall{position:absolute;inset:0;height:100%}
#scOver{position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:20px;color:var(--spec-strong);background:color-mix(in srgb,var(--spec-bg) 80%,transparent);pointer-events:none} #scOver[hidden]{display:none}</style>`);
  box.innerHTML = '<canvas id="scSpec" role="img" aria-label="Live spectrum"></canvas><div id="scFallBox"><canvas id="scFall" role="img" aria-label="Waterfall"></canvas></div><div id="scOver">Waiting for the receiver…</div>';
  const spec = document.getElementById('scSpec'), fall = document.getElementById('scFall'), over = document.getElementById('scOver');
  const me = {view: [o.lo, o.hi], every: 2, zoom, all: () => setView(o.lo, o.hi), draw: () => redraw(true)}, total = o.hi - o.lo;

  // ---- the feed. Rows keep their own frequencies, so a changed view redraws from what is there
  const rows = []; let ws = null, asked = '', live = false, at = 0, now = null, avg = null, held = null, heldN = 0, timer = null;
  function setView(a, b) {
    const span = clamp(b - a, o.minSpan, total); a = clamp((a + b - span) / 2, o.lo, o.hi - span);
    me.view = [a, a + span]; ask(); redraw(true);
  }
  function ask() { if (!timer) timer = setTimeout(() => { timer = null; const s = me.view.join(); if (ws && ws.readyState === 1 && s !== asked) { asked = s; ws.send(JSON.stringify({lo: me.view[0], hi: me.view[1]})); } }, 120); }
  function open() {
    const w = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/zoom?radio=${o.radio || 'b210'}`); w.binaryType = 'arraybuffer'; asked = '';
    w.onopen = ask;
    w.onmessage = (e) => {
      if (typeof e.data === 'string') { live = JSON.parse(e.data).live; return; }
      const v = new DataView(e.data), n = v.getUint32(16, true), raw = new Float32Array(e.data.slice(28), 0, n), fl = Float32Array.from(raw).sort()[Math.floor(n * 0.3)];
      const r = {lo: v.getFloat64(4, true), bin: v.getFloat32(12, true), db: raw.map((x) => x - fl)}, same = (x) => x && x.lo === r.lo && x.bin === r.bin && x.db.length === n;
      live = true; at = Date.now(); now = r;
      if (same(avg)) for (let i = 0; i < n; i++) avg.db[i] += 0.3 * (r.db[i] - avg.db[i]); else avg = {...r, db: Float32Array.from(r.db)};
      if (same(held)) for (let i = 0; i < n; i++) held.db[i] = Math.max(held.db[i], r.db[i]); else { held = {...r, db: Float32Array.from(r.db)}; heldN = 0; }
      if (++heldN >= me.every) { rows.unshift(held); held = null; if (rows.length > 600) rows.length = 600; redraw(false); } else drawSpec();
    };
    w.onclose = () => { if (ws !== w) return; ws = null; live = false; setTimeout(() => { if (!ws && o.shown()) open(); }, 1500); };
  }
  setInterval(() => {
    if (!o.shown()) { if (ws) { const w = ws; ws = null; live = false; w.close(); } return; }
    if (!ws) open();
    const t = o.away() || (live && Date.now() - at < 3000 ? '' : 'Waiting for the receiver…');
    over.hidden = !t; if (over.textContent !== t) over.textContent = t; if (t) drawSpec(); placeNames();
  }, 500);

  // ---- drawing
  function ctx(c) {
    const d = Math.min(2, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight, W = Math.round(w * d), H = Math.round(h * d);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.lineWidth = 1; g.font = '12px system-ui,sans-serif'; return [g, w, h];
  }
  const X = (f, w) => (f - me.view[0]) / (me.view[1] - me.view[0]) * w;
  function across(r, n) {                                  // n columns of the view: the strongest bin in each
    const out = new Float32Array(n).fill(NaN); if (!r) return out;
    const [a, b] = me.view, per = (b - a) / n;
    for (let i = 0; i < n; i++) { const p = Math.round((a + i * per - r.lo) / r.bin), q = Math.max(p + 1, Math.round((a + (i + 1) * per - r.lo) / r.bin)); let m = NaN; for (let j = Math.max(0, p); j < Math.min(r.db.length, q); j++) if (!(r.db[j] <= m)) m = r.db[j]; out[i] = m; }
    return out;
  }
  const B = 20, ROW = 23, nRows = () => (spec.clientHeight > 260 ? 4 : spec.clientHeight > 170 ? 3 : spec.clientHeight > 140 ? 2 : 1), glow = specTheme.trail(), off = document.createElement('canvas');
  const lightBg = () => T().bgRGB[0] + T().bgRGB[1] + T().bgRGB[2] > 380; let top_ = 30, raf = 0;
  function pass(g, w, y, h) { const p = o.passband(); if (!p) return; const x = X(p[0], w), x2 = X(p[1], w); if (x2 < 0 || x > w) return; g.fillStyle = T().playFill; g.fillRect(x, y, Math.max(2, x2 - x), h - y); g.strokeStyle = T().play; g.beginPath(); g.moveTo((x + x2) / 2, y); g.lineTo((x + x2) / 2, h); g.stroke(); }
  function drawSpec() {
    if (!spec.clientWidth) return;
    const [g, w, h] = ctx(spec), t = T(), n = Math.round(w), low = ROW * nRows() + 12, Y = (v) => h - B - clamp((v + 4) / (top_ + 4), 0, 1) * (h - B - low), [a, b] = me.view;
    g.fillStyle = t.bg; g.fillRect(0, 0, w, h);
    const raw = (b - a) / Math.max(2, w / 80), p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map((k) => k * p).find((k) => k >= raw); g.textAlign = 'center';
    for (let f = Math.ceil(a / step) * step; f <= b; f += step) { const x = X(f, w); g.fillStyle = t.grid; g.fillRect(x, 0, 1, h - B); if (x > 24 && x < w - 24) { g.fillStyle = t.gridText; g.fillText(String(+(f / 1e6).toFixed(4)), x, h - 6); } }
    const lv = across(avg, n), some = lv.filter((v) => v === v).sort();
    if (some.length) { const want = clamp(some[some.length - 1 - Math.floor(some.length * 0.002)] + 6, 25, 70); top_ += (want > top_ ? 0.3 : 0.03) * (want - top_); }
    g.textAlign = 'left'; for (let v = 0; v < top_; v += 10) { g.fillStyle = t.grid; g.fillRect(0, Y(v), w, 1); if (v % 20 === 0) { g.fillStyle = t.gridText; g.fillText(`${v} dB`, 4, Y(v) - 3); } }
    const key = `${me.view},${n}`; if (now) { glow.push(key, across(now, n)); glow.draw(g, key, (i) => i, Y, 1); }
    g.strokeStyle = t.trace; g.lineWidth = 1.3; g.beginPath(); let pen = false;
    for (let i = 0; i < n; i++) { if (lv[i] !== lv[i]) { pen = false; continue; } if (pen) g.lineTo(i, Y(lv[i])); else { g.moveTo(i, Y(lv[i])); pen = true; } }
    g.stroke(); g.lineWidth = 1; pass(g, w, 0, h - B); drawMarks(g, w, h); drawNames(g, lv, Y);
  }
  function drawMarks(g, w, h) {
    const ends = [], t = T(); g.font = '11px system-ui,sans-serif'; g.textAlign = 'center';
    for (const m of o.marks ? o.marks() : []) {
      const a = X(m.lo, w), b = X(m.hi, w); if (b < 0 || a > w) continue;
      g.globalAlpha = 0.18; g.fillStyle = t.gridText; g.fillRect(a, 0, Math.max(2, b - a), h - B); g.globalAlpha = 1;
      const half = g.measureText(m.text).width / 2, x = clamp((a + b) / 2, half + 4, w - half - 4); let r = 0; while (ends[r] > x - half - 6) r++;
      ends[r] = x + half; const y = h - B - 6 - 14 * r; g.strokeStyle = t.bg; g.lineWidth = 4; g.lineJoin = 'round'; g.strokeText(m.text, x, y); g.fillText(m.text, x, y); g.lineWidth = 1;
    }
  }
  // Names in rows over the spectrum, standing still, an arrow down to each peak: bigger when stronger, dimmer with age, green while
  // on the air, boxed when heard
  let names = []; const AGE = {dark: ['#FFE45C', '#E3C94A', '#C6AF3E', '#AB9736', '#93822F', '#7D6F2B'], light: ['#0B1B33', '#2B3B54', '#485872', '#62718A', '#7685A0', '#8896AE']};
  function placeNames() {
    const w = spec.clientWidth; if (!w) return;
    const g = spec.getContext('2d'), taken = Array.from({length: nRows()}, () => []), was = new Map(names.map((x) => [x.s.f, x])), idx = taken.map((_, i) => i); names = [];
    for (const s of o.names().sort((p, q) => !!q.play - !!p.play || !!q.on - !!p.on || Math.floor(p.age * 6) - Math.floor(q.age * 6) || q.db - p.db)) {
      const x = X(s.f, w); if (x < 0 || x > w) continue;
      const old = was.get(s.f), size = Math.round(clamp(10 + (s.db - 10) / 4, s.play ? 13 : 10, 18)); g.font = `600 ${size}px system-ui,sans-serif`; const half = g.measureText(s.text).width / 2 + (s.play ? 6 : 0);
      const to = (k) => clamp(x + k, half + 4, w - half - 4), free = (r, q) => taken[r].every((e) => Math.abs(e.p - q) > e.half + half + 6), clear = (r, q) => taken.every((l, k) => k === r || l.every((e) => (k > r ? Math.abs(e.p - x) > e.half + 3 : Math.abs(q - e.x) > half + 3)));
      let row, p; const take = (l, ok) => { for (const [r, q] of l) if (row == null && ok(r, q)) { row = r; p = q; } };
      if (old && old.w === w && Math.abs(old.x - x) < 1) take([[old.row, old.p]], (r, q) => r < idx.length && free(r, q));
      take(idx.map((r) => [r, to(0)]), (r, q) => free(r, q) && clear(r, q)); take(idx.map((r) => [r, to(0)]), free);
      for (let k = 10; k <= 160 && row == null; k += 10) take(idx.flatMap((r) => [[r, to(k)], [r, to(-k)]]), free);
      if (row == null) continue;
      const e = {s, x, p, w, half, row, size, y: 20 + ROW * row, tip: old && old.tip}; taken[row].push(e); names.push(e);
    }
  }
  function drawNames(g, lv, Y) {
    const t = T(), color = (e) => (e.s.on ? (lightBg() ? '#1B7A48' : '#4FE08A') : e.s.play ? t.strong : AGE[lightBg() ? 'light' : 'dark'][Math.min(5, Math.floor(e.s.age * 6))]); g.textAlign = 'center';
    for (const e of names) {
      let v = 0; for (let i = Math.max(0, Math.round(e.x) - 3); i <= Math.min(lv.length - 1, Math.round(e.x) + 3); i++) if (lv[i] > v) v = lv[i];
      e.tip = e.tip == null ? Y(v) - 3 : e.tip + 0.15 * (Y(v) - 3 - e.tip); g.strokeStyle = g.fillStyle = color(e); g.globalAlpha = 0.75;
      g.beginPath(); g.moveTo(clamp(e.x, e.p - e.half, e.p + e.half), e.y + 3); if (Math.abs(e.x - e.p) > e.half) g.lineTo(e.x, Math.min(e.tip - 8, ROW * nRows() + 8)); g.lineTo(e.x, e.tip); g.stroke();
      g.globalAlpha = 1; g.beginPath(); g.moveTo(e.x, e.tip); g.lineTo(e.x - 3, e.tip - 6); g.lineTo(e.x + 3, e.tip - 6); g.closePath(); g.fill();
    }
    for (const e of [...names].reverse()) {
      if (e.s.play) { g.beginPath(); g.roundRect(e.p - e.half, e.y - e.size * 0.75 - 4, 2 * e.half, e.size * 0.75 + 8, 4); g.fillStyle = t.bg; g.fill(); g.strokeStyle = t.strong; g.lineWidth = 2; g.stroke(); }
      g.fillStyle = color(e); g.strokeStyle = t.bg; g.lineWidth = 4; g.lineJoin = 'round'; g.font = `600 ${e.size}px system-ui,sans-serif`; g.strokeText(e.s.text, e.p, e.y); g.fillText(e.s.text, e.p, e.y); g.lineWidth = 1;
    }
  }
  function paintRow(c, r, y, n, im) {
    const v = across(r, n), t = T(), d = im.data;
    for (let i = 0; i < n; i++) { const q = i * 4, c3 = v[i] === v[i] ? clamp(Math.round((v[i] - 2) / 40 * 255), 0, 255) * 3 : -1; for (let k = 0; k < 3; k++) d[q + k] = c3 < 0 ? t.bgRGB[k] : t.lut[c3 + k]; d[q + 3] = 255; }
    c.putImageData(im, 0, y);
  }
  function drawFall(all) {
    if (!fall.clientWidth) return;
    const [g, w, h] = ctx(fall), n = Math.round(w), m = Math.ceil(h / 2); if (off.width !== n || off.height !== m) { off.width = n; off.height = m; all = true; }
    const c = off.getContext('2d', {willReadFrequently: true}), im = c.createImageData(n, 1);
    if (all) { c.fillStyle = T().bg; c.fillRect(0, 0, n, m); for (let y = 0; y < Math.min(m, rows.length); y++) paintRow(c, rows[y], y, n, im); } else if (rows[0]) { c.drawImage(off, 0, 1); paintRow(c, rows[0], 0, n, im); }
    g.imageSmoothingEnabled = false; g.drawImage(off, 0, 0, w, m * 2); pass(g, w, 0, h);
  }
  function redraw(all) { if (all) { placeNames(); if (!raf) raf = requestAnimationFrame(() => { raf = 0; drawFall(true); drawSpec(); }); } else { drawFall(false); drawSpec(); } }

  // ---- zoom, pan, click
  function zoom(k, frac) {
    const [a, b] = me.view, p = o.passband(), c = p && (p[0] + p[1]) / 2; if (frac == null) frac = c > a && c < b ? (c - a) / (b - a) : 0.5;
    const f = a + frac * (b - a), span = clamp((b - a) * k, o.minSpan, total); setView(f - frac * span, f + (1 - frac) * span);
  }
  let wheelOn = false;                                     // after a click on the spectrum the wheel is its; elsewhere it scrolls the page
  document.addEventListener('pointerdown', (e) => { wheelOn = !!e.target.closest('#scope'); box.classList.toggle('wheel', wheelOn); }, true);
  addEventListener('blur', () => { wheelOn = false; box.classList.remove('wheel'); });
  box.addEventListener('wheel', (e) => {
    if (!wheelOn) return; e.preventDefault(); const r = box.getBoundingClientRect(), [a, b] = me.view;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { const k = e.deltaX * (e.deltaMode ? 20 : 1) / r.width * (b - a); setView(a + k, b + k); } else if (e.deltaY) zoom(Math.exp(clamp(e.deltaY * (e.deltaMode ? 0.05 : 0.0025), -0.5, 0.5)), (e.clientX - r.left) / r.width);
  }, {passive: false});
  let drag = null;
  function peakBy(x, w) {                                  // where the channels are narrower than a click: the strongest place within 8 px
    const v = across(avg, Math.round(w)), per = (me.view[1] - me.view[0]) / v.length; let at = -1;
    for (let i = Math.max(0, Math.round(x) - 8); i <= Math.min(v.length - 1, x + 8); i++) if (v[i] > 6 && !(v[i] <= v[at])) at = i;
    if (at < 0) return null;
    const p = Math.max(0, Math.round((me.view[0] + at * per - avg.lo) / avg.bin)), q = Math.min(avg.db.length, Math.max(p + 1, Math.round((me.view[0] + (at + 1) * per - avg.lo) / avg.bin))); let j = p;
    for (let k = p; k < q; k++) if (avg.db[k] > avg.db[j]) j = k;
    return avg.lo + j * avg.bin;
  }
  for (const c of [spec, fall]) {
    const named = (e) => { if (c !== spec) return null; const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, m = e.pointerType === 'touch' ? 8 : 3; return names.find((q) => Math.abs(x - q.p) < q.half + m && y > q.y - q.size + 1 - m && y < q.y + 3 + m); };
    c.addEventListener('pointerdown', (e) => { if (e.button) return; drag = {x: e.clientX, view: me.view, moved: false, name: named(e)}; c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', (e) => { if (!drag) { c.style.cursor = named(e) ? 'pointer' : ''; return; } const d = e.clientX - drag.x; if (Math.abs(d) > 4) drag.moved = true; if (drag.moved) { const [a, b] = drag.view, k = clamp(-d / c.clientWidth * (b - a), o.lo - a, o.hi - b); setView(a + k, b + k); } });
    c.addEventListener('pointercancel', () => { drag = null; });
    c.addEventListener('pointerup', (e) => {
      const d = drag; drag = null; if (!d || d.moved) return; if (o.away()) { o.onBring(); return; }
      const r = c.getBoundingClientRect(), x = e.clientX - r.left, near = d.name || names.filter((q) => Math.abs(q.x - x) < 7).sort((p, q) => Math.abs(p.x - x) - Math.abs(q.x - x))[0], f = (!near && o.snap && peakBy(x, r.width)) || me.view[0] + x / r.width * (me.view[1] - me.view[0]);
      o.onPick(near ? near.s.f : Math.round(f / o.step) * o.step);
    });
  }
  specTheme.onChange(() => redraw(true)); new ResizeObserver(() => redraw(true)).observe(box);
  return me;
}
