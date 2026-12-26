// SPDX-License-Identifier: GPL-3.0-or-later
// The weak-signal pages' (FT8, FT4, WSPR, CW) and SSTV's spectrum + waterfall: the bands side by side as on the Broadcast tab, with the
// stations' names on their signals and every decode as a stripe over its trace. A click on a band's header, or on its button,
// opens that band alone; another click goes back to all of them. It never tunes anything.
//   const s = weakScope({...})      fills #scope, #fallBands (buttons), #fallNote and, if there, #fallList
//     bands()   -> [{band, lo, hi (Hz), dial_hz}]     band() -> the page's band, '' for all     onBand(b)  one was chosen here ('' = all)
//     api         rows from sdrapp/bandfall.py (GET api?band=&since=): the decoder's own audio, with its recent past; without it the
//                 spectrum comes live from /ws/panels (sdrapp/panels.py)
//     smooth      seconds the spectrum line averages over (1.2)
//     keep        seconds in the waterfall      slot()  seconds between its time lines (0: none)
//     counts()  -> Map(band -> {n, calls: Set}) for the buttons, countWord
//     names()   -> [{key, band, f, text, db, age (0 new .. 1 old), on, sel}]       pickName(name)
//     decodes(band, since) -> [{id, t, f, lo, hi (Hz), hz, t0, t1, text, color, score, time}], role(d) -> '' | 'a' | 'b', pick(d)      (optional)
//     listSlots   how many slots #fallList goes back      passband() -> [lo, hi] Hz being heard, or null      onPlace(band, f)  an empty place was clicked
//   s.setBand(b), s.draw(), s.drawBands()          Load after spectheme.js; bandColor() is the page's.
'use strict';
function weakScope(o) {
  const el = (id) => document.getElementById(id), box = el('scope'), clamp = (v, a, b) => Math.max(a, Math.min(b, v)), T = () => specTheme.t();
  const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
  box.innerHTML = '<canvas id="wsSpec" role="img" aria-label="Live spectrum, the bands side by side"></canvas><div id="wsFallBox"><canvas id="wsFall" role="img" aria-label="Waterfall"></canvas></div><div id="wsOver">Waiting for the receiver…</div>';
  const spec = el('wsSpec'), fall = el('wsFall'), over = el('wsOver'), shown = () => spec.clientWidth > 0 && !document.hidden;
  const TOP = 25, B = 20, ROW = 21, LAG = o.api ? 2.6 : 0.5;      // px; LAG: s, the rows come once a second, so they are shown this late, evenly

  // ------------------------------------------------------------------ the bands, end to end. u: a place on the joined axis, Hz
  let segs = [], total = 0, view = null, cur = '';
  function lay() {
    const l = o.bands().slice().sort((a, b) => a.lo - b.lo), key = (x) => x.map((s) => s.band + s.lo).join();
    if (!l.length || key(l) === key(segs)) return;
    const was = new Map(segs.map((s) => [s.band + s.lo, s])); total = 0;
    segs = l.map((b) => { const s = was.get(b.band + b.lo) || {...b, floor: null, avg: null, last: 0, at: 0}; s.u = total; s.w = b.hi - b.lo; total += s.w; return s; });
    cur = segs.some((s) => s.band === o.band()) ? o.band() : ''; frame(); slots.clear(); for (const s of segs) s.last = 0; if (!o.api) connect(); else poll();
  }
  const seg = (b) => segs.find((s) => s.band === b), U = (s, f) => s.u + f - s.lo, X = (u, w) => (u - view[0]) / (view[1] - view[0]) * w;
  const segAt = (u) => segs.find((s) => u < s.u + s.w) || segs[segs.length - 1], inView = (s) => s.u + s.w > view[0] + 1 && s.u < view[1] - 1;
  function frame() { const s = seg(cur); setView(...(s ? [s.u, s.u + s.w] : [0, total])); }
  function setView(a, b) {
    const span = clamp(b - a, Math.min(total, (segs[0] ? segs[0].w : 1) / 8), total); a = clamp((a + b - span) / 2, 0, total - span);
    view = [a, a + span]; stale = true; placeNames(); draw();
  }
  function setBand(b) {                                    // the page's band moved ('' = all)
    if (b && !seg(b)) return; const same = b === cur; cur = b; drawBands(); if (!view || same) return;
    frame(); if (o.api) poll(); else connect();
  }
  const choose = (b) => { setBand(b); o.onBand(b); };

  // ------------------------------------------------------------------ the rows. slots: time / hop -> Map(band -> dB, any reference)
  const slots = new Map(); let hop = 0.25, newest = 0, busy = false, ws = null;
  const median = (a) => { const s = Float32Array.from(a).sort(); return s[s.length >> 1]; };
  function put(s, t, db) {
    const k = Math.round(t / hop); let m = slots.get(k); if (!m) slots.set(k, m = new Map());
    const was = m.get(s.band); m.set(s.band, was && was.length === db.length ? was.map((x, i) => Math.max(x, db[i])) : db);
    const fl = median(db); s.floor = s.floor == null ? fl : s.floor + (Math.abs(fl - s.floor) > 6 ? 0.5 : 0.04) * (fl - s.floor);
    s.at = Math.max(s.at, t); if (k > newest) newest = k; if (k < changed) changed = k;
  }
  function prune() { const old = newest - o.keep / hop - 20; for (const k of slots.keys()) if (k < old) slots.delete(k); }
  async function get(s) {
    const r = await fetch(`${o.api}?band=${encodeURIComponent(s.band)}&since=${Math.max(s.last, Date.now() / 1000 - o.keep)}`); if (!r.ok) throw new Error(r.statusText);
    const d = await r.json(); if (!d || !d.t.length) return;
    const raw = atob(d.rows); hop = d.hop; s.bin = d.bin_hz; s.first = s.dial_hz + d.hz_lo; s.last = d.t[d.t.length - 1];
    d.t.forEach((t, i) => { const db = new Float32Array(d.bins); for (let j = 0; j < d.bins; j++) db[j] = raw.charCodeAt(i * d.bins + j) * d.db_step; put(s, t, db); });
  }
  async function poll() {
    if (busy || !view || !shown()) return; busy = true;
    try { await Promise.all(segs.filter(inView).map(get)); prune(); } catch (e) { /* restarting */ }
    busy = false;
  }
  function connect() {
    if (ws) { const w = ws; ws = null; w.close(); } if (!shown() || !segs.length) return;
    const w = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/panels`), ids = new Map(), mine = cur ? [seg(cur)] : segs; w.binaryType = 'arraybuffer';
    w.onopen = () => w.send(JSON.stringify({ranges: mine.map((s) => [s.lo, s.hi]), vhf: false}));
    w.onmessage = (e) => {
      if (typeof e.data === 'string') { for (const f of JSON.parse(e.data).feeds || []) ids.set(f.id, segs.find((s) => s.lo === f.lo && s.hi === f.hi)); return; }
      const v = new DataView(e.data), s = ids.get(v.getUint32(0, true)), t = v.getFloat64(20, true); if (!s || Date.now() / 1000 - t > 3) return;      // the other radio's, or a remembered picture
      s.first = v.getFloat64(4, true); s.bin = v.getFloat32(12, true); put(s, t, new Float32Array(e.data.slice(28)));
    };
    w.onclose = () => { if (ws !== w) return; ws = null; setTimeout(() => { if (!ws) connect(); }, 1500); };
  }

  // ------------------------------------------------------------------ drawing
  function ctx(c) {
    const d = Math.min(2, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight, W = Math.round(w * d), H = Math.round(h * d);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.lineWidth = 1; g.font = '12px system-ui,sans-serif'; return [g, w, h];
  }
  // n columns of the view: the strongest bin in each, dB above the band's noise. lift(k): what the strongest of k noise bins adds
  function across(get, n, lift, out = new Float32Array(n)) {
    out.fill(NaN); const per = (view[1] - view[0]) / n;
    for (const s of segs) {
      const db = inView(s) && s.floor != null && s.bin && get(s); if (!db) continue;
      const less = s.floor + lift(Math.max(1, per / s.bin)), k = per / s.bin;
      for (let i = Math.max(0, Math.ceil(X(s.u, n))), e = Math.min(n, X(s.u + s.w, n)); i < e; i++) {
        const at = (s.lo + view[0] + i * per - s.u - s.first) / s.bin, p = Math.round(at), q = Math.max(p + 1, Math.round(at + k)); let m = NaN;
        for (let j = Math.max(0, p); j < q && j < db.length; j++) if (!(db[j] <= m)) m = db[j];
        out[i] = m - less;
      }
    }
    return out;
  }
  const ROWLIFT = (k) => 10 * Math.log10((Math.log(k) + 0.69) / 0.69), light = () => T().bgRGB[0] + T().bgRGB[1] + T().bgRGB[2] > 380;
  const off = document.createElement('canvas'); let offTop = 0, stale = true, changed = Infinity, buf = null;
  function paint(k, c, n, im) {                            // slot k as a line of the picture; its newest line is offTop
    const m = slots.get(k), v = across((s) => m && m.get(s.band), n, ROWLIFT, buf), t = T(), d = im.data, L = t.lut;
    for (let i = 0; i < n; i++) { const q = i * 4, c3 = v[i] === v[i] ? clamp(Math.round((v[i] - 2) / 24 * 255), 0, 255) * 3 : -1; for (let j = 0; j < 3; j++) d[q + j] = c3 < 0 ? t.bgRGB[j] : L[c3 + j]; d[q + 3] = 255; }
    c.putImageData(im, 0, offTop - k);
  }
  function picture(n) {
    const lines = Math.ceil((o.keep + LAG) / hop) + 4;
    if (off.width !== n || off.height !== lines) { off.width = n; off.height = lines; buf = new Float32Array(n); stale = true; }
    if (!stale && changed === Infinity) return;
    const c = off.getContext('2d', {willReadFrequently: true}), im = c.createImageData(n, 1), by = newest - offTop;
    let from = changed; if (stale || by >= lines || by < 0) from = newest - lines + 1; else if (by) { c.drawImage(off, 0, by); from = Math.min(from, offTop + 1); }
    offTop = newest; for (let k = Math.max(from, newest - lines + 1); k <= newest; k++) paint(k, c, n, im); stale = false; changed = Infinity;
  }
  function pass(g, w, y, h) {
    const p = o.passband(), s = p && segs.find((x) => p[1] > x.lo && p[0] < x.hi); if (!s) return; const x = X(U(s, Math.max(s.lo, p[0])), w), x2 = X(U(s, Math.min(s.hi, p[1])), w); if (x2 < 0 || x > w) return;
    if (s.w > 4 * (p[1] - p[0])) { g.fillStyle = T().playFill; g.fillRect(x, y, Math.max(2, x2 - x), h - y); }
    g.strokeStyle = T().play; g.lineWidth = 2; g.strokeRect(x + 1, y + 1, Math.max(2, x2 - x) - 2, h - y - 2); g.lineWidth = 1;
  }
  function tint(g, w, y, h, over_) { g.save(); if (over_) g.globalCompositeOperation = light() ? 'multiply' : 'lighter'; for (const s of segs) if (inView(s)) { g.globalAlpha = over_ ? 0.05 : 0.1; g.fillStyle = bandColor(s.band); g.fillRect(X(s.u, w), y, X(s.u + s.w, w) - X(s.u, w), h); } g.restore(); }
  function edges(g, w, y, h) { g.fillStyle = T().border; for (const s of segs) if (s.u > view[0] && s.u < view[1]) g.fillRect(Math.round(X(s.u, w)), y, 1, h); }
  let top_ = 20, live = null, hot = null; const glow = specTheme.trail();
  function average() {                                     // the slots shown since the last drawing, into each band's average
    const to = Math.min(newest, Math.floor((Date.now() / 1000 - LAG) / hop)), a = 1 - Math.exp(-hop / (o.smooth || 1.2));
    for (const s of segs) for (let k = Math.max((s.seen || 0) + 1, to - 40); k <= to; k++) {
      const db = (slots.get(k) || new Map()).get(s.band); if (!db) continue; s.seen = k; if (!s.avg || s.avg.length !== db.length) { s.avg = Float32Array.from(db); continue; }
      for (let i = 0; i < db.length; i++) s.avg[i] = 10 * Math.log10((1 - a) * 10 ** (s.avg[i] / 10) + a * 10 ** (db[i] / 10));
    }
  }
  const nRows = () => clamp(Math.floor((spec.clientHeight - 100) / 40), 1, 4), yOf = (h) => { const t = TOP + ROW * nRows() + 14; return (v) => h - B - clamp((v + 2) / (top_ + 2), 0, 1) * (h - B - t); };
  const ticks = (span, most) => { const raw = span / most, p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 5, 10].map((k) => k * p).find((k) => k >= raw); };
  function drawSpec() {
    const [g, w, h] = ctx(spec), t = T(), n = Math.round(w), Y = yOf(h);
    g.fillStyle = t.bg; g.fillRect(0, 0, w, h); tint(g, w, TOP, h - TOP);
    for (const s of segs) {
      if (!inView(s)) continue; const x = Math.max(0, X(s.u, w)), x2 = Math.min(w, X(s.u + s.w, w)), room = x2 - x - 6;
      g.globalAlpha = hot === s ? 0.75 : 0.5; g.fillStyle = bandColor(s.band); g.fillRect(x, 0, x2 - x, TOP); g.globalAlpha = 1; g.textAlign = 'center'; g.font = '600 13px system-ui,sans-serif';
      const name = [...(cur === s.band ? [`${s.band} · back to all bands`] : []), s.band, s.band.slice(0, -1)].find((q) => g.measureText(q).width < room); if (name) { g.fillStyle = t.strong; g.fillText(name, (x + x2) / 2, 17); }
      g.font = '12px system-ui,sans-serif'; const f1 = s.lo + Math.max(0, view[0] - s.u), f2 = s.lo + Math.min(s.w, view[1] - s.u), step = ticks(f2 - f1, Math.max(1, (x2 - x) / 85)); let said = 0;
      for (let f = Math.ceil(f1 / step) * step; f <= f2; f += step) {
        const q = X(U(s, f), w), l = String(+(f / 1e3).toFixed(3)), hw = g.measureText(l).width / 2; g.fillStyle = t.grid; g.fillRect(q, TOP, 1, h - B - TOP);
        if (x2 - x > 200 && q - hw > x + 2 && q + hw < x2 - 2) { said++; g.fillStyle = t.gridText; g.fillText(l, q, h - 6); }
      }
      if (!said) { const l = String(Math.round(s.dial_hz / 1e3)); if (g.measureText(l).width < room) { g.fillStyle = t.gridText; g.fillText(l, (x + x2) / 2, h - 6); } }
    }
    edges(g, w, TOP, h);
    live = across((s) => s.avg, n, (k) => 1.6 + Math.min(3, Math.log2(k) * 0.5)); const some = live.filter((v) => v === v).sort();
    if (some.length) { const want = clamp(some[some.length - 1 - Math.floor(some.length * 0.002)] + 4, 15, 60); top_ += (want > top_ ? 0.3 : 0.03) * (want - top_); }
    g.textAlign = 'left'; for (let v = 0; v < top_; v += 10) { g.fillStyle = t.grid; g.fillRect(0, Y(v), w, 1); g.fillStyle = t.gridText; g.fillText(`${v} dB`, 4, Y(v) - 3); }
    const key = `${view},${n}`; glow.push(key, live); glow.draw(g, key, (i) => i, Y, 1);
    g.strokeStyle = t.trace; g.lineWidth = 1.3; g.beginPath(); let pen = false;
    for (let i = 0; i < n; i++) { if (live[i] !== live[i]) { pen = false; continue; } if (pen) g.lineTo(i, Y(live[i])); else { g.moveTo(i, Y(live[i])); pen = true; } }
    g.stroke(); g.lineWidth = 1; pass(g, w, TOP, h - B); drawNames(g, Y);
  }
  // Names stand in rows over the spectrum, an arrow down to each signal: dimmer with age, green on the air now, boxed when selected
  let names = []; const AGE = {dark: ['#FFE45C', '#E3C94A', '#C6AF3E', '#AB9736', '#93822F', '#7D6F2B'], light: ['#0B1B33', '#2B3B54', '#485872', '#62718A', '#7685A0', '#8896AE']};
  function placeNames() {
    const w = spec.clientWidth; if (!w || !view) return;
    const g = spec.getContext('2d'), taken = Array.from({length: nRows()}, () => []), was = new Map(names.map((x) => [x.s.key, x])), idx = taken.map((_, i) => i), tier = (s) => Math.floor(s.age * 6); names = [];
    for (const s of o.names().sort((p, q) => !!q.sel - !!p.sel || !!q.on - !!p.on || tier(p) - tier(q) || q.db - p.db)) {
      const b = seg(s.band); if (!b || !inView(b) || s.f < b.lo || s.f > b.hi) continue; const x = X(U(b, s.f), w); if (x < 0 || x > w) continue;
      const old = was.get(s.key), size = Math.round(clamp(11 + s.db / 6, s.sel ? 13 : 11, 16)); g.font = `600 ${size}px system-ui,sans-serif`; const half = g.measureText(s.text).width / 2 + (s.sel ? 6 : 0);
      const to = (k) => clamp(x + k, half + 4, w - half - 4), free = (r, q) => taken[r].every((e) => Math.abs(e.p - q) > e.half + half + 6), clear = (r, q) => taken.every((l, k) => k === r || l.every((e) => (k > r ? Math.abs(e.p - x) > e.half + 3 : Math.abs(q - e.x) > half + 3)));
      let row, p; const take = (l, ok) => { for (const [r, q] of l) if (row == null && ok(r, q)) { row = r; p = q; } };
      if (old && old.w === w && Math.abs(old.x - x) < 6) take([[old.row, old.p]], (r, q) => r < idx.length && free(r, q));
      take(idx.map((r) => [r, to(0)]), (r, q) => free(r, q) && clear(r, q)); take(idx.map((r) => [r, to(0)]), free);
      for (let k = 10; k <= 60 && row == null; k += 10) take(idx.flatMap((r) => [[r, to(k)], [r, to(-k)]]), free);
      if (row == null) continue;
      const e = {s, x, p, w, half, row, size, y: TOP + 18 + ROW * row, tip: old && old.tip}; taken[row].push(e); names.push(e);
    }
  }
  function drawNames(g, Y) {
    const t = T(), color = (e) => (e.s.sel ? t.strong : e.s.on ? (light() ? '#1B7A48' : '#4FE08A') : AGE[light() ? 'light' : 'dark'][Math.min(5, Math.floor(e.s.age * 6))]); g.textAlign = 'center';
    for (const e of names) {
      let v = 0; for (let i = Math.max(0, Math.round(e.x) - 3); i <= Math.min(live.length - 1, Math.round(e.x) + 3); i++) if (live[i] > v) v = live[i];
      e.tip = e.tip == null ? Y(v) - 3 : e.tip + 0.15 * (Y(v) - 3 - e.tip); g.strokeStyle = g.fillStyle = color(e); g.globalAlpha = 0.6;
      g.beginPath(); g.moveTo(clamp(e.x, e.p - e.half, e.p + e.half), e.y + 3); if (Math.abs(e.x - e.p) > e.half) g.lineTo(e.x, Math.min(e.tip - 8, TOP + ROW * nRows() + 8)); g.lineTo(e.x, e.tip); g.stroke();
      g.globalAlpha = 1; g.beginPath(); g.moveTo(e.x, e.tip); g.lineTo(e.x - 3, e.tip - 6); g.lineTo(e.x + 3, e.tip - 6); g.closePath(); g.fill();
    }
    for (const e of [...names].reverse()) {
      if (e.s.sel) { g.beginPath(); g.roundRect(e.p - e.half, e.y - e.size * 0.75 - 4, 2 * e.half, e.size * 0.75 + 8, 4); g.fillStyle = t.bg; g.fill(); g.strokeStyle = t.strong; g.lineWidth = 2; g.stroke(); }
      g.fillStyle = color(e); g.strokeStyle = t.bg; g.lineWidth = 4; g.lineJoin = 'round'; g.font = `600 ${e.size}px system-ui,sans-serif`; g.strokeText(e.s.text, e.p, e.y); g.fillText(e.s.text, e.p, e.y); g.lineWidth = 1;
    }
  }
  // the selected station ('a') white; with a map link picked, the station at its other end ('b') amber
  const HI = {a: ['#fff', 'rgba(255,255,255,0.18)', 'rgba(255,255,255,0.07)'], b: ['#ffd84a', 'rgba(255,216,74,0.2)', 'rgba(255,216,74,0.08)']}; let hits = [], list = [];
  function drawFall() {
    const [g, w, h] = ctx(fall), t = T(), n = Math.round(w), now = Date.now() / 1000 - LAG, pxs = h / o.keep, Yt = (q) => (now - q) * pxs, SLOT = o.slot ? o.slot() : 0;
    picture(n); g.fillStyle = t.bg; g.fillRect(0, 0, w, h); g.imageSmoothingEnabled = hop * pxs < 1; g.drawImage(off, 0, Yt((offTop + 0.5) * hop), w, off.height * hop * pxs);
    tint(g, w, 0, h, true); edges(g, w, 0, h);
    if (SLOT) { g.setLineDash([4, 4]); g.strokeStyle = t.muted; g.globalAlpha = 0.5; for (let q = Math.floor(now / SLOT) * SLOT; q > now - o.keep; q -= SLOT) { const y = Math.round(Yt(q)) + 0.5; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); } g.setLineDash([]); g.globalAlpha = 1; }
    pass(g, w, 0, h); hits = []; list = []; if (!o.decodes) return;
    const stripes = [], words = [], texty = (view[1] - view[0]) < segs[0].w * 1.6 && w > 420;                 // room for the messages: about one band
    for (const s of segs.filter(inView)) for (const d of o.decodes(s.band, now - o.keep - SLOT)) { d.role = o.role(d); d.x = X(U(s, d.lo), w); d.x2 = Math.max(d.x + 3, X(U(s, d.hi), w)); list.push(d); }
    for (const k of ['a', 'b']) { const d = list.find((x) => x.role === k); if (d) { g.fillStyle = HI[k][2]; g.fillRect(d.x, 0, d.x2 - d.x, h); } }
    for (const d of list) {
      const y0 = Math.max(0, Yt(d.t1)), y1 = Yt(d.t0), hi = HI[d.role]; if (y1 < 0 || y0 > h || d.x2 < 0 || d.x > w) continue;
      if (hi) { g.fillStyle = hi[1]; g.fillRect(d.x, y0, d.x2 - d.x, y1 - y0); }
      g.strokeStyle = hi ? hi[0] : d.color; g.globalAlpha = hi ? 1 : 0.6; g.lineWidth = hi ? 2 : 1; g.strokeRect(d.x + 0.5, y0 + 0.5, d.x2 - d.x - 1, y1 - y0 - 1); g.globalAlpha = 1; g.lineWidth = 1; stripes.push({d, x0: d.x - 2, x1: d.x2 + 2, y0, y1});
    }
    if (texty) {
      g.font = '600 11px ui-monospace,Menlo,monospace'; g.textBaseline = 'bottom'; g.textAlign = 'left';
      for (const d of list.slice().sort((a, b) => a.x - b.x)) {          // at its slot's top, stacked where they collide
        const tw = g.measureText(d.text).width + 6, x = clamp(d.x, 0, w - tw); let y = Yt(d.t + SLOT) + 14; if (d.x2 < 0 || d.x > w) continue;
        while (words.some((p) => p.x0 < x + tw && x < p.x1 && Math.abs(p.y1 - y) < 13)) y += 13; if (y > h || y < 12) continue;
        const hi = HI[d.role]; words.push({d, x0: x, x1: x + tw, y0: y - 13, y1: y}); g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(x, y - 13, tw, 13); g.fillStyle = d.color; g.fillRect(x, y - 13, 2, 13); g.fillStyle = hi ? hi[0] : d.color; g.fillText(d.text, x + 4, y - 1);
      }
      g.textBaseline = 'alphabetic';
    }
    hits = [...words, ...stripes];
  }
  function drawList() {                                    // the decodes of the last slots, newest first, by frequency
    const ul = el('fallList'); if (!ul || !o.slot) return;
    const last = list.filter((d) => d.t >= Date.now() / 1000 - o.listSlots * o.slot() - 2).sort((a, b) => b.t - a.t || a.f - b.f);
    const html = last.map((d) => `<li data-id="${esc(d.id)}"${d.role ? ' class="on"' : ''} title="${Math.round(d.hz)} Hz · ${esc(d.time)}"><span class="hz">${cur ? Math.round(d.hz) : esc(d.band)}</span><span class="sc">${Math.round(d.score)}</span><span class="m" style="border-left:3px solid ${d.color}">${esc(d.text)}</span><span class="ts">${esc(d.time)}</span></li>`).join('')
      || `<li class="none">Nothing decoded${cur ? ` on ${esc(cur)}` : ''} in the last slots</li>`;
    if (ul._html !== html) { ul._html = html; ul.innerHTML = html; }
  }
  function draw() { if (!view || !shown()) return; average(); drawSpec(); drawFall(); }

  // ------------------------------------------------------------------ the band buttons
  function drawBands() {
    lay(); if (!segs.length) return; const by = o.counts(), n = (b) => (by.get(b) || {n: 0, calls: new Set()}), all = segs.reduce((a, s) => a + n(s.band).n, 0);
    const html = `<button type="button" data-band="" aria-pressed="${!cur}">All<small>${all}</small></button>` + segs.map(({band: b}) => `<button type="button" data-band="${b}" aria-pressed="${b === cur}" title="${n(b).n} ${o.countWord} · ${n(b).calls.size} stations"><i style="background:${bandColor(b)}"></i>${b}<small>${n(b).n}</small></button>`).join('');
    const e = el('fallBands'); if (e._html !== html) { e._html = html; e.innerHTML = html; }      // only when it changed: a redraw between press and release eats the click
  }
  el('fallBands').addEventListener('click', (e) => { const b = e.target.closest('button[data-band]'); if (b) choose(b.dataset.band); });
  if (el('fallList')) el('fallList').addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'), d = li && list.find((x) => String(x.id) === li.dataset.id); if (d) { o.pick(d); placeNames(); draw(); } });

  // ------------------------------------------------------------------ zoom, pan, click
  let wheelOn = false, drag = null;                        // after a click on the spectrum the wheel is its; elsewhere it scrolls the page
  document.addEventListener('pointerdown', (e) => { wheelOn = !!e.target.closest('#scope'); box.classList.toggle('wheel', wheelOn); }, true);
  addEventListener('blur', () => { wheelOn = false; box.classList.remove('wheel'); });
  box.addEventListener('wheel', (e) => {
    if (!wheelOn || !view) return; e.preventDefault(); const r = box.getBoundingClientRect(), [a, b] = view, u = e.deltaMode ? 20 : 1;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { const k = e.deltaX * u / r.width * (b - a); setView(a + k, b + k); }
    else if (e.deltaY) { const q = (e.clientX - r.left) / r.width, f = a + q * (b - a), span = clamp((b - a) * Math.exp(clamp(e.deltaY * u * 0.0025, -0.5, 0.5)), segs[0].w / 8, total); setView(f - q * span, f + (1 - q) * span); }
  }, {passive: false});
  function what(c, e) {                                    // what is under the pointer
    const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, s = segAt(view[0] + x / r.width * (view[1] - view[0])), m = e.pointerType === 'touch' ? 8 : 3;
    if (c === spec && y < TOP) return {head: s};
    if (c === spec) { const q = names.find((k) => Math.abs(x - k.p) < k.half + m && y > k.y - k.size - m && y < k.y + 4 + m) || names.filter((k) => Math.abs(k.x - x) < 5 && y > k.y).sort((p, k) => Math.abs(p.x - x) - Math.abs(k.x - x))[0]; if (q) return {name: q.s}; }
    else { const h = hits.find((p) => x >= p.x0 && x <= p.x1 && y >= p.y0 && y <= p.y1); if (h) return {d: h.d}; }
    let i = Math.round(x); if (live) for (let k = Math.max(0, i - 8); k <= Math.min(live.length - 1, Math.round(x) + 8); k++) if (live[k] > 6 && !(live[k] <= live[i])) i = k;      // the peak beside it
    const u = view[0] + (i + 0.5) / r.width * (view[1] - view[0]), at = segAt(u); return {place: at, f: at.lo + u - at.u};
  }
  for (const c of [spec, fall]) {
    c.addEventListener('pointerdown', (e) => { if (e.button || !view) return; drag = {x: e.clientX, view, moved: false}; c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', (e) => {
      if (!view) return;
      if (!drag) { const q = what(c, e), h = q.head || null; c.style.cursor = q.place ? '' : 'pointer'; c.title = q.d ? `${q.d.text} · ${Math.round(q.d.hz)} Hz · ${Math.round(q.d.score)}` : ''; if (h !== hot) { hot = h; draw(); } return; }
      const d = e.clientX - drag.x; if (Math.abs(d) > 4) drag.moved = true; if (drag.moved) { const [a, b] = drag.view, k = clamp(-d / c.clientWidth * (b - a), -a, total - b); setView(a + k, b + k); }
    });
    c.addEventListener('pointerleave', () => { if (hot) { hot = null; draw(); } });
    c.addEventListener('pointercancel', () => { drag = null; });
    c.addEventListener('pointerup', (e) => {
      const d = drag; drag = null; if (!d || d.moved) return; const q = what(c, e);
      if (q.head) choose(cur === q.head.band ? '' : q.head.band); else if (q.name) o.pickName(q.name); else if (q.d) o.pick(q.d); else o.onPlace(q.place.band, q.f); placeNames(); draw();
    });
  }

  // ------------------------------------------------------------------ the clock
  setInterval(() => {
    drawBands(); if (!shown()) { if (ws) { const w = ws; ws = null; w.close(); } return; } if (o.api) poll(); else if (!ws) connect();
    const at = Math.max(0, ...segs.filter((s) => view && inView(s)).map((s) => s.at)), t = Date.now() / 1000 - at < 8 ? '' : at ? 'No signal from the RX888. It resumes by itself.' : 'Waiting for the receiver…';
    over.hidden = !t; if (over.textContent !== t) over.textContent = t; placeNames(); drawList();
    const s = seg(cur); el('fallNote').textContent = s ? `${(s.dial_hz / 1e3).toFixed(1)} kHz USB` : '';
  }, 1000);
  setInterval(draw, 170); specTheme.onChange(() => { stale = true; draw(); }); new ResizeObserver(() => { placeNames(); draw(); }).observe(box);
  return {setBand, drawBands, draw: () => { placeNames(); draw(); drawList(); }, band: () => cur};
}
