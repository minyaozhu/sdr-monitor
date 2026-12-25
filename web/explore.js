// SPDX-License-Identifier: GPL-3.0-or-later
// The Explore tab: the last survey of a range as a map, the signals in it as a list, and one spectrum + waterfall to look at
// any of them closely and listen. HF is the RX888, all of it live at once; the rest is the B210, live inside its tuner's
// window (about 51 MHz). Only tuning and surveying move that window; looking around never does.
//   /ws/zoom      this page's own view, at any zoom (sdrapp/zoom.py)      /api/zoom/find   a survey find's exact place
//   /both/...     the channel that is tuned, on either radio; moving the B210's tuner pauses its voice session
//   /ws/panels    everything live, for the map                            /api/survey/...  the last survey, and a new one
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keep = {get: (k, d) => { try { return localStorage.getItem('explore.' + k) ?? d; } catch (e) { return d; } },
  set: (k, v) => { try { localStorage.setItem('explore.' + k, v); } catch (e) { /* private window */ } }};
const api = async (method, path, body) => {
  const r = await fetch(path, {method, headers: body ? {'Content-Type': 'application/json'} : {}, body: body ? JSON.stringify(body) : undefined});
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  return r.json();
};
const wsUrl = (p) => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + p;

const MAPS = {hf: RANGES.hf, vhf: RANGES.vhf, uhf: {lo: 200, hi: 1000, name: 'UHF', bands: UHF_BANDS, opps: UHF_OPPS,
  note: 'Most voice here is digital, so it needs a decoder. Phones and pagers are private: only their level is shown.'}, lband: RANGES.lband, sband: RANGES.sband, cband: RANGES.cband};
// Private services: their level is shown, but there is no Listen (18 U.S.C. 2511)
const LEVEL_ONLY = /LTE|Cellular|Paging|phones|mobile$|^Mobile|5G|Wi-Fi|Broadband|[Mm]edical/;
const VHF_MODES = ['nfm', 'wfm', 'am'];                    // what vhf/sdrapp/config.py's BAND_MODES takes
const HF_TOP = 64e6, MIN_SPAN = 4e3, BINS = 2048;

const st = {
  key: MAPS[keep.get('range')] ? keep.get('range') : null,
  view: null,                       // [lo, hi] Hz shown below the map, always inside what the receiver has in front of it
  live: false,                      // the zoom feed says so
  info: null, radios: {}, center: null, half: 25.76e6,      // the B210's window
  ch: {hf: null, vhf: null}, on: null,       // the tuned channel per radio; on: which radio is tuned ('hf' | 'vhf')
  listening: false, job: 0, surveying: null, focus: undefined,
  D: null,                          // the range's survey: {av, mx, pf, last}
  opp: null,                        // the opportunity opened in the list
  sigs: [], marked: null,           // marked: the frequency (MHz) of the find that was picked
};
const hf = () => st.key === 'hf';
const radio = () => (hf() ? 'rx888' : 'b210');
const R = () => MAPS[st.key];
const stepMhz = () => (hf() ? 0.005 : 0.1);
const cur = () => (st.on ? st.ch[st.on] : null);
const bandOf = (mhz, r = R()) => (r.bands.find(([a, b]) => mhz >= a && mhz < b) || [0, 0, ''])[2];
const mapOf = (f) => Object.keys(MAPS).find((k) => f >= MAPS[k].lo * 1e6 && f < MAPS[k].hi * 1e6);
const levelOnly = (f) => { const k = mapOf(f); return !!k && f >= 600e6 && LEVEL_ONLY.test(bandOf(f / 1e6, MAPS[k])); };
const mhz = (f, d = 3) => { let s = (f / 1e6).toFixed(6); while (s.endsWith('0') && s.length - s.indexOf('.') - 1 > d) s = s.slice(0, -1); return s; };
const wide = (w) => (w >= 1e6 ? +(w / 1e6).toFixed(2) + ' MHz' : +(w / 1e3).toFixed(1) + ' kHz');

// What the receiver has in front of it now
function windowNow() {
  if (hf()) return [0, HF_TOP];
  return st.center == null ? null : [st.center - st.half + 1e4, st.center + st.half - 1e4];
}
const inWindow = (f) => { const w = windowNow(); return !!w && f >= w[0] && f <= w[1]; };

let noteTimer = null;
function note(text, bad) {
  $('note').textContent = text; $('note').style.color = bad ? 'var(--bad)' : 'var(--accent)';
  clearTimeout(noteTimer); noteTimer = setTimeout(() => { $('note').textContent = ''; }, bad ? 12000 : 7000);
}

// ------------------------------------------------------------------ the view and its feed
// Rows as they came: their own frequencies and level, so a changed view redraws from what is there.
const rows = [];                                         // newest first: {lo, bin, db (above its floor)}
let zfails = 0;                                          // the zoom feed refused this often in a row: an older backend
let zws = null, zwant = null, held = null, heldN = 0;
function floorOf(a) { const s = Float32Array.from(a).sort(); return s[Math.floor(s.length * 0.3)]; }
function setView(lo, hi) {
  const w = windowNow(); if (!w) return;
  const span = clamp(hi - lo, MIN_SPAN, w[1] - w[0]);
  lo = clamp((lo + hi - span) / 2, w[0], w[1] - span);
  st.view = [lo, lo + span];
  askView(); redraw(true); drawTop();
}
let askTimer = null;
function askView() {
  if (askTimer) return;                                  // wheel and drag bursts: one request each 120 ms
  askTimer = setTimeout(() => {
    askTimer = null;
    if (zws && zws.readyState === 1 && st.view) { const s = st.view.join(); if (s !== zwant) { zwant = s; zws.send(JSON.stringify({lo: st.view[0], hi: st.view[1]})); } }
  }, 120);
}
function openZoom() {
  const ws = zws = new WebSocket(wsUrl(`/ws/zoom?radio=${radio()}`)); ws.binaryType = 'arraybuffer';
  zwant = null;
  ws.onopen = () => { zfails = 0; askView(); };
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') { const d = JSON.parse(e.data); st.live = d.live; if (!d.live && !hf()) tuner(); overlay(); return; }
    const v = new DataView(e.data), n = v.getUint32(16, true), raw = new Float32Array(e.data.slice(28), 0, n);
    if (!st.live) { st.live = true; overlay(); }
    const fl = floorOf(raw), r = {lo: v.getFloat64(4, true), bin: v.getFloat32(12, true), db: raw.map((x) => x - fl)};
    const every = +$('speed').value;
    if (held && held.lo === r.lo && held.bin === r.bin) for (let i = 0; i < n; i++) held.db[i] = Math.max(held.db[i], r.db[i]);
    else { held = r; heldN = 0; }
    st.now = r;
    if (++heldN >= every) { rows.unshift(held); held = null; heldN = 0; if (rows.length > 900) rows.length = 900; redraw(false); }
    else drawSpec();
  };
  ws.onclose = () => { if (zws !== ws) return; zws = null; st.live = false; zfails++; overlay(); setTimeout(() => { if (!zws && shown()) openZoom(); }, 1500); };
}
function closeZoom() { const w = zws; zws = null; if (w) w.close(); }
function overlay() {
  if (!st.key) return;
  const o = $('over'), w = windowNow(), r = R();
  let t = '';
  if (st.surveying && !hf()) t = 'Surveying: the tuner is stepping through the range.';
  else if (!hf() && w && (w[1] <= r.lo * 1e6 || w[0] >= r.hi * 1e6)) t = `The tuner is at ${(st.center / 1e6).toFixed(1)} MHz, outside this range.\nPick a signal, or click the map, to go there.`;
  else if (!st.live) t = zfails > 3 ? 'No answer from the zoom feed. If the monitor was updated while it ran, restart it.' : 'Waiting for the receiver…';
  o.hidden = !t; o.textContent = t; o.style.whiteSpace = 'pre-line';
}

// ------------------------------------------------------------------ drawing
function ctx(c) {
  const d = Math.min(2, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight, W = Math.round(w * d), H = Math.round(h * d);
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0);
  return [g, w, h];
}
const T = () => specTheme.t();
let top_ = 30;                                           // dB above the floor at the top of the scale, following the signals
// a row's levels for n columns of the view: the strongest bin in each (null: nothing there)
function across(r, n, out) {
  const [lo, hi] = st.view, per = (hi - lo) / n, N = r.db.length;
  for (let i = 0; i < n; i++) {
    const a = Math.round((lo + i * per - r.lo) / r.bin), b = Math.max(a + 1, Math.round((lo + (i + 1) * per - r.lo) / r.bin));
    let m = NaN;
    for (let j = Math.max(0, a); j < Math.min(N, b); j++) if (!(r.db[j] <= m)) m = r.db[j];
    out[i] = m;
  }
  return out;
}
const off = document.createElement('canvas');
function paintRow(g, r, y, n, buf, im) {
  across(r, n, buf);
  const t = T(), L = t.lut, d = im.data;
  for (let i = 0; i < n; i++) {
    const v = buf[i], q = i * 4;
    if (v !== v) { d[q] = t.bgRGB[0]; d[q + 1] = t.bgRGB[1]; d[q + 2] = t.bgRGB[2]; }
    else { const c = clamp(Math.round((v + 1) / (top_ + 1) * 255), 0, 255) * 3; d[q] = L[c]; d[q + 1] = L[c + 1]; d[q + 2] = L[c + 2]; }
    d[q + 3] = 255;
  }
  g.putImageData(im, 0, y);
}
let raf = 0, full = true;
function redraw(all) {
  full = full || all;
  if (!all) { if (full) return schedule(); drawFall(false); drawSpec(); return; }
  schedule();
}
function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; const f = full; full = false; drawFall(f); drawSpec(); }); }
function drawFall(all) {
  const c = $('fall'); if (!c.clientWidth || !st.view) return;
  const [g, w, h] = ctx(c), n = Math.round(w), m = Math.ceil(h / 2);
  if (off.width !== n || off.height !== m) { off.width = n; off.height = m; all = true; }
  const o = off.getContext('2d', {willReadFrequently: true}), im = o.createImageData(n, 1), buf = new Float32Array(n);
  if (all) {
    o.fillStyle = T().bg; o.fillRect(0, 0, n, m);
    for (let y = 0; y < Math.min(m, rows.length); y++) paintRow(o, rows[y], y, n, buf, im);
  } else if (rows.length) { o.drawImage(off, 0, 1); paintRow(o, rows[0], 0, n, buf, im); }
  g.imageSmoothingEnabled = false; g.drawImage(off, 0, 0, w, m * 2);
  passband(g, w, h);
}
function passband(g, w, h) {
  const ch = cur(); if (!ch || !st.view) return;
  const [lo, hi] = st.view, X = (f) => (f - lo) / (hi - lo) * w, t = T();
  const [a, b] = ch.filter_hz && ch.filter_hz.length ? ch.filter_hz : bwEdges(ch.mode, BW_DEFAULT[ch.mode]);
  const x = X(ch.freq_hz + a), x2 = X(ch.freq_hz + b); if (x2 < 0 || x > w) return;
  g.fillStyle = t.playFill; g.fillRect(x, 0, Math.max(2, x2 - x), h);
  g.strokeStyle = t.play; g.lineWidth = 1; g.beginPath(); g.moveTo(X(ch.freq_hz), 0); g.lineTo(X(ch.freq_hz), h); g.stroke();
}
const ticks = (span, most) => { const raw = span / most, p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 5, 10].map((k) => k * p).find((k) => k >= raw); };
let avg = null;
function drawSpec() {
  const c = $('spec'); if (!c.clientWidth || !st.view) return;
  const [g, w, h] = ctx(c), t = T(), [lo, hi] = st.view, X = (f) => (f - lo) / (hi - lo) * w, B = 20;
  g.fillStyle = t.bg; g.fillRect(0, 0, w, h);
  const n = Math.round(w), r = st.now;
  if (r) {
    if (!avg || avg.lo !== r.lo || avg.bin !== r.bin) avg = {lo: r.lo, bin: r.bin, db: Float32Array.from(r.db)};
    else for (let i = 0; i < r.db.length; i++) avg.db[i] += 0.3 * (r.db[i] - avg.db[i]);
    const s = Float32Array.from(avg.db).sort(), want = clamp(s[s.length - 3] + 6, 25, 80), was = top_;
    top_ += (want > top_ ? 0.5 : 0.04) * (want - top_);
    if (Math.abs(top_ - was) > 4) full = true;           // the colours moved: older rows with them
  }
  const Y = (v) => h - B - clamp((v + 4) / (top_ + 6), 0, 1) * (h - B - 6);
  g.font = '12px system-ui,sans-serif'; g.lineWidth = 1;
  const step = ticks(hi - lo, w / 90), dec = Math.max(0, Math.ceil(-Math.log10(step / 1e6)));
  g.textAlign = 'center';
  for (let f = Math.ceil(lo / step) * step; f <= hi; f += step) {
    const x = X(f); g.strokeStyle = t.grid; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h - B); g.stroke();
    if (x > 30 && x < w - 30) { g.fillStyle = t.gridText; g.fillText((f / 1e6).toFixed(dec), x, h - 6); }
  }
  g.textAlign = 'left'; g.fillStyle = t.gridText;
  for (let v = 0; v < top_; v += 20) { g.strokeStyle = t.grid; g.beginPath(); g.moveTo(0, Y(v)); g.lineTo(w, Y(v)); g.stroke(); g.fillText(`${v} dB`, 4, Y(v) - 3); }
  if (avg) {
    const buf = across(avg, n, new Float32Array(n));
    g.strokeStyle = t.trace; g.lineWidth = 1.3; g.beginPath(); let pen = false;
    for (let i = 0; i < n; i++) { if (buf[i] !== buf[i]) { pen = false; continue; } if (pen) g.lineTo(i, Y(buf[i])); else { g.moveTo(i, Y(buf[i])); pen = true; } }
    g.stroke(); g.lineWidth = 1;
  }
  let last = -1e9;                                       // the finds in view, named where there is room
  g.textAlign = 'center'; g.fillStyle = t.legend;
  for (const s of st.sigs) {
    const x = X(s.mhz * 1e6); if (x < 40 || x > w - 40 || x - last < 74) continue;
    last = x; g.fillText(mhz(s.mhz * 1e6, 1), x, 13);
  }
  passband(g, w, h - B);
}

// ------------------------------------------------------------------ the map
const wideLive = new Map();                              // first bin (kHz) -> {lo, bin, db above the floor, t}
let pws = null;
function openPanels() {
  const ws = pws = new WebSocket(wsUrl('/both/ws/panels')); ws.binaryType = 'arraybuffer';
  const asHf = hf(); let feed = asHf ? null : 0;
  ws.onopen = () => ws.send(JSON.stringify({ranges: asHf ? [[0, HF_TOP]] : []}));
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') { const d = JSON.parse(e.data); if (asHf && d.feeds && d.feeds.length) feed = d.feeds[0].id; return; }
    const v = new DataView(e.data); if (v.getUint32(0, true) !== feed) return;
    const t = v.getFloat64(20, true); if (Date.now() / 1000 - t > 3) return;          // a remembered picture
    const lo = v.getFloat64(4, true), bin = v.getFloat32(12, true), db = new Float32Array(e.data.slice(28)), out = new Float32Array(db.length);
    const tile = Math.max(16, Math.round((asHf ? 1e6 : 8e6) / bin));                    // each piece above its own floor, as the survey
    for (let i = 0; i < db.length; i += tile) { const p = db.subarray(i, i + tile), f = floorOf(p); for (let j = 0; j < p.length; j++) out[i + j] = p[j] - f; }
    wideLive.set(Math.round(lo / 1e3), {lo, bin, db: out, t: Date.now()});
  };
  ws.onclose = () => { if (pws !== ws) return; pws = null; setTimeout(() => { if (!pws && shown()) openPanels(); }, 1500); };
}
function closePanels() { const w = pws; pws = null; if (w) w.close(); wideLive.clear(); }
// the level now at lo..hi Hz, or null where nothing is live
function levelNow(lo, hi) {
  let m = null; const now = Date.now();
  for (const [k, r] of wideLive) {
    if (now - r.t > 3000) { wideLive.delete(k); continue; }
    const a = Math.max(0, Math.floor((lo - r.lo) / r.bin)), b = Math.min(r.db.length, Math.ceil((hi - r.lo) / r.bin));
    for (let i = a; i < b; i++) if (m == null || r.db[i] > m) m = r.db[i];
  }
  return m;
}
function drawMap() {
  const c = $('map'); if (!c.clientWidth || !st.key) return;
  const [g, w, h] = ctx(c), t = T(), r = R(), lo = r.lo * 1e6, hi = r.hi * 1e6, X = (f) => (f - lo) / (hi - lo) * w, B = 18, step = stepMhz() * 1e6;
  g.fillStyle = t.bg; g.fillRect(0, 0, w, h);
  const win = windowNow(), Y = (v) => h - B - clamp(v / 45, 0, 1) * (h - B - 6);
  if (win && !hf()) { g.fillStyle = t.playFill; g.fillRect(X(win[0]), 0, X(win[1]) - X(win[0]), h - B); }
  const n = Math.round(w), per = (hi - lo) / n;
  if (st.D) {
    g.fillStyle = t.old; g.globalAlpha = 0.75;
    for (let i = 0; i < n; i++) {
      let m = null;
      for (let j = Math.floor(i * per / step); j <= Math.floor(((i + 1) * per - 1) / step); j++) { const v = st.D.mx[j]; if (v != null && (m == null || v > m)) m = v; }
      if (m != null) g.fillRect(i, Y(m), 1, h - B - Y(m));
    }
    g.globalAlpha = 1;
  }
  g.strokeStyle = t.trace; g.beginPath(); let pen = false;
  for (let i = 0; i < n; i++) { const v = levelNow(lo + i * per, lo + (i + 1) * per); if (v == null) { pen = false; continue; } if (pen) g.lineTo(i, Y(v)); else { g.moveTo(i, Y(v)); pen = true; } }
  g.stroke();
  if (st.surveying && st.surveying.win) { const [a, b] = st.surveying.win; g.fillStyle = t.scanFill; g.fillRect(X(a), 0, Math.max(2, X(b) - X(a)), h - B); }
  if (tipFor || st.opp) for (const [a, b] of oppOn(tipFor || st.opp)) { g.fillStyle = t.legend; g.globalAlpha = 0.22; g.fillRect(X(a * 1e6), 0, Math.max(3, X(b * 1e6) - X(a * 1e6)), h - B); g.globalAlpha = 1; }
  g.font = '12px system-ui,sans-serif'; g.textAlign = 'center'; g.fillStyle = t.gridText;
  const tk = ticks(hi - lo, w / 80); for (let f = Math.ceil(lo / tk) * tk; f <= hi; f += tk) { const x = X(f); if (x > 20 && x < w - 20) g.fillText(+(f / 1e6).toFixed(1), x, h - 4); }
  if (st.view) { const x = X(st.view[0]), x2 = X(st.view[1]); g.strokeStyle = t.legend; g.lineWidth = 2; g.strokeRect(x - (x2 - x < 5 ? 2.5 : 0), 1, Math.max(5, x2 - x), h - B - 1); g.lineWidth = 1; }
  if (!st.D && !hf()) { g.fillStyle = t.text; g.fillText('Not surveyed yet', w / 2, h / 2 - 4); }
}

// Pointing at the map: what could be heard there, the range's listening opportunities (bands.js)
let tipFor = null, tipAt = null;                         // the card shown first; the pointer's place on the page
const oppOn = (o) => o.on || (o.range ? [o.range] : []);
const oppWidth = (o) => oppOn(o).reduce((w, [a, b]) => w + b - a, 0);
function oppFound(o) {                                   // what the last survey had there
  const parts = oppOn(o), s0 = stepMhz(), lo = R().lo;
  if (!st.D || !parts.some(([a, b]) => st.D.mx.slice(Math.max(0, Math.floor((a - lo) / s0)), Math.ceil((b - lo) / s0)).some((v) => v != null))) return 'Not surveyed yet';
  const l = st.sigs.filter((s) => parts.some(([a, b]) => s.mhz >= a && s.mhz <= b));
  if (!l.length) return 'Nothing above the noise';
  const top = l.reduce((x, s) => (s.max > x.max ? s : x));
  return `${l.length} signal${l.length === 1 ? '' : 's'}; strongest +${Math.round(top.max)} dB at ${mhz(top.mhz * 1e6)} MHz`;
}
const oppCard = (o) => `<article><div class="top"><h3>${esc(o.title)}</h3><span><i class="${o.verdict}"></i>${esc(o.label)}</span></div>
  <div class="muted">${oppFreq(o)}</div>${oppMore(o)}</article>`;
const oppFreq = (o) => esc(o.freq) + (o.effort ? ' · ' + esc(o.effort) : '');
const oppMore = (o) => `<dl>
  <dt>Last survey</dt><dd>${esc(oppFound(o))}</dd>
  ${o.measured ? `<dt>8 Nov survey</dt><dd><ul>${o.measured.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></dd>` : ''}
  ${o.shows !== '—' ? `<dt>Could give</dt><dd>${esc(o.shows)}</dd>` : ''}
  ${o.needs !== '—' ? `<dt>Needs</dt><dd>${esc(o.needs)}</dd>` : ''}
  <dt>Catch</dt><dd>${esc(o.caveats)}</dd></dl>`;
function drawOpps() {                                    // the bar over the map: the narrowest on top, as the tooltip picks
  const r = R(), pc = (v) => (v - r.lo) / (r.hi - r.lo) * 100;
  $('opps').innerHTML = [...r.opps].sort((a, b) => oppWidth(b) - oppWidth(a)).flatMap((o) => oppOn(o).map(([a, b]) => [Math.max(a, r.lo), Math.min(b, r.hi), o]))
    .filter(([a, b]) => b > a).map(([a, b, o]) => `<i class="${o.verdict}" data-id="${o.id}" style="left:${pc(a)}%;width:${pc(b) - pc(a)}%"></i>`).join('');
  litOpp();
}
function litOpp() { const o = tipFor || st.opp; for (const i of $('opps').children) i.classList.toggle('lit', !!o && i.dataset.id === o.id); }
function drawTip() { showTip(); litOpp(); }
function showTip() {
  const el = $('tip'), box = $('map').getBoundingClientRect(), was = tipFor;
  if (!tipAt || !box.width) { el.hidden = true; tipFor = null; if (was) drawMap(); return; }
  const r = R(), per = (r.hi - r.lo) / box.width, f = r.lo + (tipAt - box.left) * per, near = 3 * per;       // some are a pixel wide
  const l = r.opps.filter((o) => oppOn(o).some(([a, b]) => f >= a - near && f <= b + near)).sort((a, b) => oppWidth(a) - oppWidth(b));
  tipFor = l[0] || null;                                 // the most particular one in full, wider ones by name
  el.innerHTML = `<div class="head"><b>${l.length ? 'Listening opportunities' : 'No listening opportunity listed here'}</b><span class="num">${f.toFixed(hf() ? 2 : 1)} MHz</span></div>
    <div class="muted">${esc(bandOf(f))}</div>${l.length ? oppCard(l[0]) : ''}
    ${l.slice(1).map((o) => `<article><div class="top"><span>${esc(o.title)}</span><span><i class="${o.verdict}"></i>${esc(o.label)}</span></div></article>`).join('')}`;
  el.hidden = false;
  el.style.left = clamp(tipAt - el.offsetWidth / 2, 8, Math.max(8, innerWidth - el.offsetWidth - 8)) + 'px';
  el.style.top = box.bottom + 8 + 'px';
  if (tipFor !== was) drawMap();
}
$('mapHit').addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') { tipAt = e.clientX; drawTip(); } });
$('mapHit').addEventListener('pointerleave', () => { tipAt = null; drawTip(); });
$('mapHit').addEventListener('click', () => { tipAt = null; drawTip(); });                // it covers what the click shows; moving brings it back
addEventListener('scroll', () => { if (tipAt) { tipAt = null; drawTip(); } }, true);

// The same cards as a list beside the finds, for all of the range at once. Opening one shows its band below.
function showPane(p) {
  keep.set('pane', p); $('found').hidden = p === 'opps'; $('oppPane').hidden = p !== 'opps'; $('cols').classList.toggle('opps', p === 'opps');
  for (const b of $('panes').children) b.setAttribute('aria-pressed', String(b.dataset.pane === p));
}
$('panes').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showPane(b.dataset.pane); });
const mhzBand = ([a, b]) => `${+a.toFixed(3)}–${+b.toFixed(3)} MHz`;
const elsewhere = (o) => Object.keys(MAPS).find((k) => MAPS[k].opps.some((x) => x.id === o.id && oppOn(x).length));      // UHF's ADS-B card is about 1090 MHz
function drawOppList() {
  $('oppNote').textContent = R().note || '';
  $('oppList').innerHTML = R().opps.map((o) => {
    const open = o === st.opp, on = oppOn(o), to = on.length ? null : elsewhere(o);
    return `<div class="opp${open ? ' open' : ''}" data-id="${o.id}"><button aria-expanded="${open}"><b>${esc(o.title)}</b><span>${oppFreq(o)}</span><span><i class="${o.verdict}"></i>${esc(o.label)}</span></button>
      <div class="more"${open ? '' : ' hidden'}><div class="show">${on.map((p, i) => `<button data-part="${i}">Show ${mhzBand(p)}</button>`).join('')}${to ? `<button data-to="${to}">Show it in ${esc(MAPS[to].name)}</button>` : ''}</div>${oppMore(o)}</div></div>`;
  }).join('');
}
function openOpp(o) {                                    // null: close
  st.opp = o;
  for (const el of $('oppList').children) {
    const open = !!o && el.dataset.id === o.id;
    el.classList.toggle('open', open); el.firstElementChild.setAttribute('aria-expanded', String(open)); el.querySelector('.more').hidden = !open;
    if (open) { const l = $('oppList'), d = el.getBoundingClientRect(), b = l.getBoundingClientRect(); if (d.top < b.top || d.bottom > b.bottom) l.scrollTop += d.top - b.top; }
  }
  litOpp(); drawMap(); drawSurveyChoice();
}
// How much of a..b MHz is live, against the most that could be
function liveShare([a, b]) { const w = windowNow(); return w ? Math.max(0, Math.min(w[1], b * 1e6) - Math.max(w[0], a * 1e6)) / Math.min((b - a) * 1e6, w[1] - w[0]) : 0; }
function oppParts(o) {                                   // all of it if that fits in front of the receiver, else one part: a live one first
  const on = oppOn(o), all = [on[0][0], on[on.length - 1][1]], w = windowNow();
  return hf() || (w && (all[1] - all[0]) * 1e6 <= w[1] - w[0]) ? all : on.find((p) => liveShare(p) >= 0.5) || on[0];
}
// Zoom to a..b MHz. The B210 moves only if less than half of what it could show of it is live.
async function showBand([a, b]) {
  const job = ++st.job, r = R(); a = Math.max(a, r.lo) * 1e6; b = Math.min(b, r.hi) * 1e6;
  if (st.surveying && !hf()) { note('Stop the survey first', true); return; }
  if (!hf()) { await tuner(); if (job !== st.job) return; }
  const full = windowNow(), pad = Math.max(5e3, (b - a) * 0.06); let moved = false;
  if (!full) { note('The B210 does not answer', true); return; }
  if (liveShare([a / 1e6, b / 1e6]) < 0.5) {
    let f = (a + b) / 2; const half = (full[1] - full[0]) / 2;
    if (b - a > 2 * half) {                              // wider than the window: around its strongest signal
      const s = st.sigs.filter((x) => x.mhz * 1e6 >= a && x.mhz * 1e6 <= b).sort((x, y) => y.max - x.max)[0];
      f = clamp(s ? s.mhz * 1e6 : f, a + half, b - half);
    }
    const mode = planMode(f, 'vhf') || 'am', sp = defaultStep(mode, f); st.marked = null; drawList();
    if (!await go(Math.round(f / sp) * sp, mode, {listen: false, span: b - a + 2 * pad, job}) || job !== st.job) return;
    moved = true;
  }
  const w = windowNow(), lo = Math.max(w[0], a - pad), hi = Math.min(w[1], b + pad); setView(lo, hi);
  const part = lo > a + 1e4 || hi < b - 1e4 ? `Only ${(Math.max(lo, a) / 1e6).toFixed(1)}–${(Math.min(hi, b) / 1e6).toFixed(1)} MHz of it is live` : '';
  if (moved || part) note([moved ? `The tuner moved to ${(st.center / 1e6).toFixed(1)} MHz` : '', part].filter(Boolean).join('. '));
}
$('oppList').addEventListener('click', (e) => {
  const b = e.target.closest('button'), el = e.target.closest('.opp'); if (!b) return;
  const o = R().opps.find((x) => x.id === el.dataset.id);
  if (b.dataset.to) {
    if (st.surveying) { note('Stop the survey first', true); return; }
    setRange(b.dataset.to); const there = R().opps.find((x) => x.id === o.id); openOpp(there); showBand(oppParts(there)); return;
  }
  if (b.dataset.part) { const s = $('scope').getBoundingClientRect(); if (s.bottom < 80 || s.top > innerHeight - 80) $('scope').scrollIntoView({block: 'start'}); showBand(oppOn(o)[+b.dataset.part]); return; }
  if (o === st.opp) { openOpp(null); return; }
  openOpp(o); if (oppOn(o).length) showBand(oppParts(o));
});

// ------------------------------------------------------------------ the finds
const surveyQ = (k = st.key) => `page=${k}&radio=${k === 'hf' ? 'rx888' : 'b210'}`;
function blank() { const n = Math.round((R().hi - R().lo) / stepMhz()); return {av: new Array(n).fill(null), mx: new Array(n).fill(null), pf: new Array(n).fill(null), last: null}; }
function merge(D, loMhz, start, d) {
  const base = Math.round((loMhz - R().lo) / stepMhz()) + start;
  d.mx.forEach((v, j) => { const i = base + j; if (v != null && i >= 0 && i < D.mx.length) { D.mx[i] = v; D.av[i] = d.av[j]; D.pf[i] = d.pf ? d.pf[j] : null; } });
}
async function loadSurvey() {
  const k = st.key;
  try {
    const l = await api('GET', '/api/survey/last?' + surveyQ(k));
    if (k !== st.key) return;
    st.D = null;
    if (l && l.mx) { st.D = blank(); merge(st.D, l.range_mhz[0], 0, l); const {av, mx, pf, ...last} = l; st.D.last = last; }
  } catch (e) { if (k !== st.key) return; st.D = null; note(e.message, true); }
  finds(); drawMap();
}
function finds() {
  const r = R();
  st.sigs = !st.D ? [] : surveySignals({av: st.D.av, mx: st.D.mx, pf: st.D.pf, lo: r.lo, step: stepMhz(), hf: hf(), last: st.D.last}).filter((s) => s.kind === 'signal');
  const was = $('band').value, names = [...new Set(st.sigs.map((s) => bandOf(s.mhz)))].filter(Boolean);
  $('band').innerHTML = '<option value="">All bands</option>' + names.map((n) => `<option${n === was ? ' selected' : ''}>${esc(n)}</option>`).join('');
  drawList(); drawOppList(); drawSurveyChoice(); drawTop();
}
function listed() {
  const b = $('band').value, l = st.sigs.filter((s) => !b || bandOf(s.mhz) === b);
  return $('sort').value === 'max' ? [...l].sort((a, z) => z.max - a.max) : l;
}
function drawList() {
  const l = listed(), many = l.slice(0, 400);
  $('nSig').textContent = st.D ? `${l.length} above the noise` : '';
  $('list').innerHTML = many.map((s) => `<button class="sig" data-mhz="${s.mhz}" aria-pressed="${s.mhz === st.marked}"><b>${mhz(s.mhz * 1e6)}</b><b>+${Math.round(s.max)} dB</b>
      <span>${esc(bandOf(s.mhz))}</span><span class="tag"></span></button>`).join('')
    || `<p class="muted">${st.D ? 'Nothing above the noise.' : 'Press Survey to look through this range.'}</p>`;
  liveTags();
}
function liveTags() {
  for (const b of $('list').children) {
    if (!b.dataset.mhz) continue;
    const f = +b.dataset.mhz * 1e6, lvl = levelNow(f - 15e3, f + 15e3), on = lvl != null && lvl >= 10, el = b.querySelector('.tag');
    el.textContent = on ? 'on now' : levelOnly(f) ? 'level only' : ''; el.classList.toggle('on', on);
  }
}
$('list').addEventListener('click', (e) => { const b = e.target.closest('.sig'); if (b) pick(st.sigs.find((s) => s.mhz === +b.dataset.mhz)); });
$('band').addEventListener('change', drawList); $('sort').addEventListener('change', drawList);
function walk(d) {
  const l = listed(); if (!l.length) return;
  const i = l.findIndex((s) => s.mhz === st.marked), n = l[i < 0 ? (d > 0 ? 0 : l.length - 1) : (i + d + l.length) % l.length];
  pick(n);
  const el = [...$('list').children].find((b) => +b.dataset.mhz === n.mhz); if (el) el.scrollIntoView({block: 'nearest'});
}
$('prev').addEventListener('click', () => walk(-1)); $('next').addEventListener('click', () => walk(1));

// ------------------------------------------------------------------ tuning
// A survey gives a cell; this goes there, looks at what is really on the air and tunes onto it.
async function pick(s) {
  if (!s) return;
  const job = ++st.job, f0 = s.mhz * 1e6, band = hf() ? 'hf' : 'vhf', mode = planMode(f0, band) || 'am', quiet = levelOnly(f0);
  st.marked = s.mhz; for (const b of $('list').children) b.setAttribute('aria-pressed', String(+b.dataset.mhz === s.mhz));
  if (!await go(f0, mode, {listen: !quiet, span: quiet ? 20e6 : spanFor(mode), job}) || quiet) { if (quiet && job === st.job) note('Private service: level only'); return; }
  const [reach, span] = band === 'hf' ? [2.5e3, 20e3] : mode === 'wfm' ? [100e3, 500e3] : s.exact ? [15e3, 100e3] : [50e3, 200e3];
  let m;
  try { m = await api('GET', `/api/zoom/find?near_hz=${Math.round(f0)}&reach_hz=${reach}&span_hz=${span}&radio=${radio()}`); }
  catch (e) { if (job === st.job) note(e.message, true); return; }
  if (job !== st.job) return;
  if (!m) { note(s.exact || band === 'hf' ? 'Quiet right now' : 'Quiet right now: its exact frequency is not known until it transmits'); return; }
  const f = settle(m, mode);
  if (await go(f, mode, {job}) && job === st.job) note(`Found at ${mhz(f)} MHz, about ${wide(m.width_hz)} wide` + (mode !== 'wfm' && m.width_hz > 40e3 ? ': probably data, not voice' : ''));
}
const spanFor = (mode) => ({wfm: 1.5e6, nfm: 200e3, am: 100e3}[mode] || 30e3);
// The dial setting for a measured signal in that mode
function settle(m, mode) {
  if (mode === 'wfm') return RG.fm[0] + Math.round((m.center_hz - RG.fm[0]) / RG.fm[2]) * RG.fm[2];
  if (mode === 'nfm') return Math.round(m.center_hz / 2500) * 2500;
  if (mode === 'usb') return Math.round((m.lo_hz - 200) / 100) * 100;      // no carrier: it would sit below the voice
  if (mode === 'lsb') return Math.round((m.hi_hz + 200) / 100) * 100;
  return Math.round(m.peak_hz / 1000) * 1000;                               // AM: its carrier
}
let going = Promise.resolve();
// Tune the radio that covers f. listen: true starts the sound, false stops it, undefined leaves it. True once it is there.
function go(f, mode, {listen, span, job = ++st.job} = {}) {
  const p = going.then(async () => {
    if (job !== st.job) return false;
    if (st.surveying && !hf()) { note('Stop the survey first', true); return false; }
    const band = f < HF_TOP ? 'hf' : 'vhf', k = mapOf(f);
    if (!k) { note('The radios cover 0.1 MHz to 6 GHz', true); return false; }
    if (k !== st.key) setRange(k, true);
    if (listen === false || levelOnly(f)) stopAudio();
    try {
      let ch = st.ch[band];
      const moved = !inWindow(f);
      if (!ch) ch = (await api('GET', '/both/api/channels')).find((c) => c.band === band && c.kind === 'listen');      // one another page of this made
      ch = ch ? await api('PATCH', `/both/api/channels/${ch.ssrc}`, {freq_hz: f, mode}) : await api('POST', '/both/api/channels', {freq_hz: f, mode, band});
      const other = st.on !== band || !st.ch[band] || st.ch[band].ssrc !== ch.ssrc;
      st.ch[band] = ch; st.on = band; st.tuned = Date.now(); keep.set('tuned.' + band, JSON.stringify([f, mode]));
      if (moved) await tuner();
      if (job !== st.job) return false;
      if (span || !st.view || f < st.view[0] || f > st.view[1]) { const w = span || Math.max(st.view ? Math.min(st.view[1] - st.view[0], 5e6) : 0, 40e3); setView(f - w / 2, f + w / 2); }
      if (moved && band === 'vhf') note(`The tuner moved to ${(st.center / 1e6).toFixed(1)} MHz`);
      if (!levelOnly(f) && (listen || (st.listening && other))) startAudio();
      drawTop(); redraw(true); readFocus();
      return true;
    } catch (e) { if (/gone/.test(e.message)) st.ch[band] = null; note(e.message, true); return false; }
  });
  going = p.catch(() => {});
  return p;
}
// Where the B210 really is: /api/info asks its tuner; /api/health, and the status feed from it, are seconds behind.
async function tuner() {
  let v; try { v = (await api('GET', '/api/info?radio=b210')).vhf; } catch (e) { return; }      // restarting
  if (!v || !v.center_hz) return;
  const moved = v.center_hz !== st.center; st.center = v.center_hz; st.half = v.window_hz;
  if (moved && st.key && !hf() && !st.surveying && st.view && !(inWindow(st.view[0]) && inWindow(st.view[1]))) setView(...windowNow());
  overlay(); drawTop();
}
async function patch(body) {
  const ch = cur(); if (!ch) return;
  st.tuned = Date.now();
  try { st.ch[st.on] = await api('PATCH', `/both/api/channels/${ch.ssrc}`, body); } catch (e) { note(e.message, true); }
  drawTop(); redraw(true);
}
let stepTimer = null;
// Nothing tuned yet (a dial turned, or Listen pressed, before anything was picked): where it was last, else the strongest find
function firstTune(listen) {
  listen = listen || undefined;
  let l = null; try { l = JSON.parse(keep.get('tuned.' + (hf() ? 'hf' : 'vhf'), 'null')); } catch (e) { /* none */ }
  if (l && (hf() || mapOf(l[0]) === st.key)) go(l[0], l[1], {listen});
  else { const s = st.sigs.filter((x) => !levelOnly(x.mhz * 1e6)).sort((a, b) => b.max - a.max)[0]; if (s) go(s.mhz * 1e6, planMode(s.mhz * 1e6, hf() ? 'hf' : 'vhf') || 'am', {listen}); }
}
function stepTune(dir, n = 1) {
  const ch = cur(); if (!ch) { firstTune(); return; }
  const s = +$('step').value, f = Math.round(ch.freq_hz / s) * s + dir * n * s;
  if (f <= 1e3 || f >= 6000e6) return;
  ch.freq_hz = f; st.tuned = Date.now(); drawTop(); redraw(true);
  clearTimeout(stepTimer); stepTimer = setTimeout(() => go(f, ch.mode), 90);         // a turn of the dial: one request
}
function parseFreq(s) {
  const m = s.trim().toLowerCase().replace(/,/g, '').match(/^(\d*\.?\d+)\s*(g|ghz|m|mhz|k|khz)?$/);
  return m ? m[1] * ({g: 1e9, k: 1e3}[(m[2] || 'm')[0]] || 1e6) : null;
}

// ------------------------------------------------------------------ the receiver's controls
function drawTop() {
  const ch = cur(), f = ch && ch.freq_hz, k = f && mapOf(f), only = !!f && levelOnly(f);
  if (document.activeElement !== $('freq')) $('freq').value = f ? mhz(f) : '';
  $('what').textContent = f ? `MHz · ${(k && bandOf(f / 1e6, MAPS[k])) || 'no label'}` : 'MHz · nothing tuned yet';
  $('listen').disabled = !ch || only; $('listen').textContent = only ? 'Level only' : st.listening ? 'Stop' : 'Listen'; $('listen').classList.toggle('on', st.listening);
  const on = st.on || (hf() ? 'hf' : 'vhf'), list = on === 'vhf' ? VHF_MODES : st.info ? st.info.band_modes.hf : [];
  $('modes').innerHTML = list.map((m) => `<button data-mode="${m}" aria-pressed="${!!ch && ch.mode === m}"${ch ? '' : ' disabled'}>${m.toUpperCase()}</button>`).join('');
  const mode = ch ? ch.mode : 'nfm', w = BW[mode], now = ch && ch.filter_hz && ch.filter_hz.length ? Math.round(ch.filter_hz[1] - ch.filter_hz[0]) : null;
  if (document.activeElement !== $('bw')) {
    $('bw').innerHTML = w.map((x, i) => `<option value="${i}"${x === now ? ' selected' : ''}>${fmtBw(x == null ? BW_DEFAULT[mode] : x)}${x == null ? ' (usual)' : ''}</option>`).join('');
    if (now != null && !w.includes(now)) { $('bw').add(new Option(fmtBw(now), 'custom')); $('bw').value = 'custom'; }
  }
  $('bw').disabled = !ch;
  const usual = ch ? defaultStep(mode, f) : 12500;
  if (stepFor !== mode + (f > 30e6)) { stepFor = mode + (f > 30e6); const l = [...new Set([10, 100, 1000, 5000, 10000, 12500, 25000, 100000, 200000, usual])].sort((a, b) => a - b);
    $('step').innerHTML = l.map((s) => `<option value="${s}"${s === usual ? ' selected' : ''}>${fmtBw(s)}</option>`).join(''); }
  const v = st.view;
  $('viewNote').textContent = v ? `${wide(v[1] - v[0])} wide · ${(v[1] - v[0]) / BINS >= 1000 ? ((v[1] - v[0]) / BINS / 1e3).toFixed(1) + ' kHz' : ((v[1] - v[0]) / BINS).toFixed(0) + ' Hz'} per bin` : '';
  const span = v && v[1] - v[0]; for (const b of $('zooms').children) b.setAttribute('aria-pressed', String(!!v && Math.abs(span / zoomSpan(b.dataset.z) - 1) < 0.01));
  const rd = st.radios[hf() ? 'hf' : 'vhf'];
  const strong = rd && rd.ok && (rd.overloads || (!hf() && rd.if_power_db > -12));
  const line = rd && !rd.ok ? `${hf() ? 'RX888' : 'B210'}: ${rd.error || 'offline'}` : hf() ? 'RX888: all of 0.1–64 MHz is live, surveys included.'
    : st.center ? `B210 at ${(st.center / 1e6).toFixed(1)} MHz: live from ${((st.center - st.half) / 1e6).toFixed(0)} to ${((st.center + st.half) / 1e6).toFixed(0)} MHz.` : '';
  $('radio').innerHTML = esc(line) + (strong ? ` <span class="bad">Input too strong${hf() ? '' : ': lower the gain'}.</span>` : '');
  drawGain();
}
let stepFor = '';
let gainHeld = 0;                                        // until the radio reports the value just set
function drawGain() {
  const v = st.info && st.info.vhf && st.info.vhf.gain_db; $('gainRow').hidden = hf(); $('gain').disabled = v == null;
  if (v == null || Date.now() < gainHeld) return;
  [$('gain').min, $('gain').max] = st.info.gain_range_db; $('gain').value = v; $('gainVal').textContent = `${Math.round(v)} dB`;
}
$('gain').addEventListener('input', () => { gainHeld = Date.now() + 60000; $('gainVal').textContent = `${$('gain').value} dB`; });
$('gain').addEventListener('change', async () => {
  gainHeld = Date.now() + 2500;
  try { await api('POST', '/both/api/vhf/gain', {gain_db: +$('gain').value}); } catch (e) { gainHeld = 0; note(e.message, true); }
});
$('modes').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && cur()) { const again = st.listening; patch({mode: b.dataset.mode}).then(() => { if (again) startAudio(); }); } });
$('bw').addEventListener('change', () => { const ch = cur(), i = $('bw').value; $('bw').blur(); if (ch && i !== 'custom') patch({filter_hz: bwEdges(ch.mode, BW[ch.mode][+i]) || []}); });
$('freq').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('freq').blur(); drawTop(); }
  if (e.key !== 'Enter') return;
  const f = parseFreq($('freq').value); $('freq').blur();
  if (!f) { note('Frequency? For example 162.55, or 860k', true); drawTop(); return; }
  const mode = planMode(f, f < HF_TOP ? 'hf' : 'vhf') || (cur() && cur().band === 'hf' ? cur().mode : 'am');
  st.marked = null; go(f, mode, {listen: true, span: spanFor(mode)}).then((ok) => { if (!ok) drawTop(); });
});
$('freq').addEventListener('blur', () => setTimeout(drawTop, 0));
$('down').addEventListener('click', (e) => stepTune(-1, e.shiftKey ? 10 : 1)); $('up').addEventListener('click', (e) => stepTune(1, e.shiftKey ? 10 : 1));
$('listen').addEventListener('click', async () => {
  if (st.listening) { stopAudio(); return; }
  const ch = cur(); if (ch) go(ch.freq_hz, ch.mode, {listen: true});       // also brings the tuner back, if it left
});

// ------------------------------------------------------------------ zoom, pan, click
const zoomSpan = (z) => { const w = windowNow(), ch = cur(); return z === 'all' ? (w ? w[1] - w[0] : 1) : z === 'band' ? 5e6 : z === 'near' ? 500e3 : Math.max(MIN_SPAN, 3 * BW_DEFAULT[ch ? ch.mode : 'nfm']); };
$('zooms').innerHTML = [['all', 'Everything live'], ['band', '5 MHz'], ['near', '500 kHz'], ['chan', 'Channel']].map(([z, n]) => `<button data-z="${z}">${n}</button>`).join('');
const middle = () => { const ch = cur(), v = st.view; return ch && inWindow(ch.freq_hz) && ch.band === (hf() ? 'hf' : 'vhf') ? ch.freq_hz : v ? (v[0] + v[1]) / 2 : null; };
$('zooms').addEventListener('click', (e) => {
  const b = e.target.closest('button'), c = middle(); if (!b || c == null) return;
  const s = zoomSpan(b.dataset.z); setView(c - s / 2, c + s / 2);
});
function zoomBy(k, frac) {
  if (!st.view) return;
  const [lo, hi] = st.view, ch = cur(), w = windowNow();
  if (frac == null) frac = ch && ch.freq_hz > lo && ch.freq_hz < hi ? (ch.freq_hz - lo) / (hi - lo) : 0.5;
  const f = lo + frac * (hi - lo), span = clamp((hi - lo) * k, MIN_SPAN, w[1] - w[0]);
  setView(f - frac * span, f + (1 - frac) * span);
}
$('zin').addEventListener('click', () => zoomBy(0.5)); $('zout').addEventListener('click', () => zoomBy(2));
// The wheel or two fingers act on the spectrum window clicked last (up and down zoom, sideways moves along); after a click
// anywhere else they scroll the page and its lists, as on the other tabs.
let wheelOn = null;
function wheelTo(el) { if (el === wheelOn) return; wheelOn = el; for (const x of [$('scope'), $('mapHit')]) x.classList.toggle('wheel', x === el); }
document.addEventListener('pointerdown', (e) => wheelTo(e.target.closest('#scope, #mapHit')), true);
addEventListener('blur', () => wheelTo(null));           // a click in the tab bar
for (const el of [$('scope'), $('mapHit')]) el.addEventListener('wheel', (e) => {
  if (wheelOn !== el) return;
  e.preventDefault(); if (!st.view) return;
  const box = el.getBoundingClientRect(), [lo, hi] = st.view, map = el !== $('scope'), a = map ? R().lo * 1e6 : lo, b = map ? R().hi * 1e6 : hi;
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const w = windowNow(), k = clamp(e.deltaX * (e.deltaMode ? 20 : 1) / box.width * (b - a), w[0] - lo, w[1] - hi); setView(lo + k, hi + k);
  } else if (e.deltaY) zoomBy(Math.exp(clamp(e.deltaY * (e.deltaMode ? 0.05 : 0.0025), -0.5, 0.5)), clamp((a + (e.clientX - box.left) / box.width * (b - a) - lo) / (hi - lo), 0, 1));
}, {passive: false});
// ← and → on the map, once clicked: the part shown moves a quarter of its width (Option: all of it), and at least a pixel of the
// map. At the edge of the B210's window the tuner goes on to the next one, as a click out there would.
let hopping = false;
async function mapStep(dir, far) {
  const w = windowNow(), r = R(), a = r.lo * 1e6, b = r.hi * 1e6; if (!st.view || !w || hopping) return;
  const [lo, hi] = st.view, span = hi - lo, s = dir * Math.max(span * (far ? 1 : 0.25), (b - a) / $('map').clientWidth);
  const to = clamp(lo + s, Math.min(a, lo), Math.max(b - span, lo)), end = dir > 0 ? Math.min(w[1], b) : Math.max(w[0], a);
  if (dir > 0 ? hi < end - 1 : lo > end + 1) { setView(...(dir > 0 ? [Math.min(to, end - span), Math.min(to, end - span) + span] : [Math.max(to, end), Math.max(to, end) + span])); return; }
  if (dir > 0 ? w[1] >= b : w[0] <= a) { note(hf() && span > (b - a) * 0.98 ? 'All of it is shown: zoom in to move along' : 'The end of this range'); return; }
  hopping = true;
  try {
    const f0 = clamp(dir > 0 ? Math.max(to + span / 2, w[1] + 2e5) : Math.min(to + span / 2, w[0] - 2e5), a + 1e5, b - 1e5), mode = planMode(f0, 'vhf') || 'am', sp = Math.min(defaultStep(mode, f0), 1e5);
    st.marked = null; drawList();
    if (await go(Math.round(f0 / sp) * sp, mode, {listen: false, span}) && span < (w[1] - w[0]) / 2) setView(to, to + span);
  } finally { hopping = false; }
}
addEventListener('keydown', (e) => {                     // before the tab shell's controller, which has the arrows for tuning
  if (wheelOn !== $('mapHit') || !/^Arrow(Left|Right)$/.test(e.key) || e.shiftKey || e.ctrlKey || e.metaKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  try { if (parent !== window && parent.rxCtrl && parent.rxCtrl.learning) return; } catch (err) { /* not ours */ }
  e.preventDefault(); e.stopImmediatePropagation(); mapStep(e.key === 'ArrowRight' ? 1 : -1, e.altKey);
}, true);
let drag = null;
for (const c of [$('spec'), $('fall')]) {
  const at = (e) => { const r = c.getBoundingClientRect(); return (e.clientX - r.left) / r.width; };
  c.addEventListener('pointerdown', (e) => { if (!st.view || e.button) return; drag = {x: e.clientX, view: st.view, moved: false, w: c.clientWidth}; c.setPointerCapture(e.pointerId); });
  c.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const d = e.clientX - drag.x; if (Math.abs(d) > 4) drag.moved = true;
    if (drag.moved) { const [lo, hi] = drag.view, s = d / drag.w * (hi - lo), w = windowNow(), k = clamp(-s, w[0] - lo, w[1] - hi); setView(lo + k, hi + k); }
  });
  c.addEventListener('pointercancel', () => { drag = null; });
  c.addEventListener('pointerup', (e) => {
    const d = drag; drag = null; if (!d || d.moved || !st.view || !st.live) return;
    tuneAt(at(e), c.clientWidth);
  });
}
// A click tunes: onto the strongest thing within a few pixels, else that spot on the tuning step
function tuneAt(x, w) {
  const [lo, hi] = st.view, per = (hi - lo) / w, f0 = lo + x * (hi - lo), band = hf() ? 'hf' : 'vhf', ch = cur(), same = ch && ch.band === band;
  let mode = planMode(f0, band) || (same ? ch.mode : 'am');
  if (same && (f0 - ch.freq_hz) ** 2 < 1e10) mode = ch.mode;                  // close by: the mode picked by hand stays
  const step = same && mode === ch.mode ? +$('step').value : defaultStep(mode, f0);
  let f = Math.round(f0 / step) * step;
  if (avg) {
    const m = Math.max(1, Math.round(7 * per / avg.bin)), c = Math.round((f0 - avg.lo) / avg.bin); let b = -1;
    for (let i = Math.max(0, c - m); i <= Math.min(avg.db.length - 1, c + m); i++) if (b < 0 || avg.db[i] > avg.db[b]) b = i;
    if (b >= 0 && avg.db[b] > 10) { const p = avg.lo + b * avg.bin; f = mode === 'wfm' ? settle({center_hz: p}, mode) : /^(us|ls)b$/.test(mode) ? f : avg.bin < step ? Math.round(p / Math.min(step, 1000)) * Math.min(step, 1000) : Math.round(p / step) * step; }
  }
  st.marked = null; drawList();
  go(f, mode, {listen: true});
}
$('mapHit').addEventListener('click', (e) => {
  const r = $('map').getBoundingClientRect(), k = R(), f = (k.lo + (e.clientX - r.left) / r.width * (k.hi - k.lo)) * 1e6, near = (k.hi - k.lo) / r.width * 5;
  const s = st.sigs.filter((x) => Math.abs(x.mhz - f / 1e6) <= near).sort((a, b) => b.max - a.max)[0];
  if (s) { pick(s); return; }
  if (inWindow(f)) { const w = Math.max(2e6, Math.min(8e6, st.view ? st.view[1] - st.view[0] : 8e6)); setView(f - w / 2, f + w / 2); return; }
  st.marked = null;
  const mode = planMode(f, 'vhf'), sp = defaultStep(mode, f); go(Math.round(f / sp) * sp, mode, {listen: false, span: 8e6});           // only tuning moves the B210
});

// ------------------------------------------------------------------ sound
const audio = {ctx: null, gain: null, ws: null, next: 0};
$('vol').value = keep.get('vol', '0.7');
function startAudio() {
  const ch = cur(); if (!ch) return;
  dropAudio();
  if (!audio.ctx) { audio.ctx = new AudioContext(); audio.gain = audio.ctx.createGain(); audio.gain.connect(audio.ctx.destination); }
  audio.ctx.resume(); audio.gain.gain.value = +$('vol').value; audio.next = 0;
  const ws = audio.ws = new WebSocket(wsUrl(`/both/ws/audio/${ch.ssrc}`)); ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    const h = new DataView(e.data).getUint32(0, true), rate = h & 0x7fffffff, nch = h >>> 31 ? 2 : 1, pcm = new Int16Array(e.data, 4), n = Math.floor(pcm.length / nch);
    if (!n) return;
    const buf = audio.ctx.createBuffer(nch, n, rate);
    for (let c = 0; c < nch; c++) { const o = buf.getChannelData(c); for (let i = 0; i < n; i++) o[i] = pcm[i * nch + c] / 32768; }
    const src = audio.ctx.createBufferSource(); src.buffer = buf; src.connect(audio.gain);
    const now = audio.ctx.currentTime; if (audio.next < now + 0.05 || audio.next > now + 1) audio.next = now + 0.2;     // (re)start the jitter buffer
    src.start(audio.next); audio.next += buf.duration; st.heard = Date.now();
  };
  ws.onclose = () => { if (audio.ws === ws && st.listening) setTimeout(() => { if (audio.ws === ws && st.listening) startAudio(); }, 1000); };
  st.listening = true; audioFocus.claim(() => stopAudio()); drawTop();
}
function dropAudio() { const w = audio.ws; audio.ws = null; if (w) { w.onmessage = w.onclose = null; w.close(); } }
function stopAudio() { dropAudio(); if (st.listening) audioFocus.release(); st.listening = false; drawTop(); }
$('vol').addEventListener('input', () => { keep.set('vol', $('vol').value); if (audio.gain) audio.gain.gain.value = +$('vol').value; });

// ------------------------------------------------------------------ surveying
// What to survey, MHz: the whole range, or a part of it, on the survey's own cells and with some room around it for the noise
// floor. Parts need a backend that lays them over the last survey (it says "parts"); an older one would forget the rest.
function surveyRange() {
  const r = R(), what = $('surveyPart').value, w = what === 'all' ? null : what === 'view' ? st.view && st.view.map((f) => f / 1e6) : st.opp && oppOn(st.opp).length ? [oppOn(st.opp)[0][0], oppOn(st.opp).at(-1)[1]] : null;
  if (!w) return what === 'all' ? [r.lo, r.hi] : null;
  let a = Math.max(r.lo, w[0]), b = Math.min(r.hi, w[1]); if (b <= a) return null;
  const least = hf() ? 2 : 8, more = Math.max(0, least - (b - a)) / 2;
  a = Math.max(r.lo, Math.min(a - more, r.hi - least)); b = Math.min(r.hi, Math.max(b + more, a + least));
  return [+(Math.floor(a * 10 + 1e-6) / 10).toFixed(1), +(Math.ceil(b * 10 - 1e-6) / 10).toFixed(1)];
}
function drawSurveyChoice() {
  const can = !!(st.D && st.D.last && st.D.last.parts), s = $('surveyPart');
  s.hidden = !can; if (!can) s.value = 'all';
  s.options[2].disabled = !st.opp || !oppOn(st.opp).length; if (s.options[2].disabled && s.value === 'opp') s.value = 'all';
  s.disabled = $('surveySecs').disabled = !!st.surveying;
}
$('surveySecs').addEventListener('change', () => keep.set('secs.' + radio(), $('surveySecs').value));
const setFocus = (focus) => api('POST', '/api/voice/focus?radio=b210', {focus});
async function survey() {
  if (st.surveying) { $('survey').disabled = true; $('mapNote').textContent = 'Stopping after this part…'; try { await fetch('/api/survey/stop?' + surveyQ(st.surveying.key), {method: 'POST'}); } catch (e) { /* restarting */ } return; }
  const k = st.key, r = R(), part = surveyRange(), secs = +$('surveySecs').value; let before;
  if (!part) { note('None of this range is shown below', true); return; }
  const [lo, hi] = part, job = st.surveying = {key: k, win: null}; drawSurveyChoice();
  $('survey').textContent = 'Stop'; $('mapNote').textContent = 'Taking the receiver…'; for (const b of $('ranges').children) b.disabled = true;
  overlay(); st.job++;
  if (!hf() && st.listening && st.on === 'vhf') note('The sound pauses while the B210 surveys, then comes back');
  try {
    if (k !== 'hf') {                                     // the recorder must not move the tuner meanwhile
      await going;
      before = (await api('GET', '/api/voice/focus?radio=b210')).focus;
      if (before !== 'pause') { await setFocus('pause'); await sleep(1500); }          // it looks once a second
    }
    const t0 = Date.now(); st.D = st.D || blank();
    const done = await postStream(`/api/survey/stream?${surveyQ(k)}&lo_mhz=${lo}&hi_mhz=${hi}&secs=${secs}`, {}, (p) => {
      merge(st.D, lo, p.start, p);
      job.win = [(lo + p.start * stepMhz()) * 1e6, (lo + (p.start + p.mx.length) * stepMhz()) * 1e6];
      $('mapNote').textContent = `Part ${p.window} of ${p.windows}, about ${Math.ceil((Date.now() - t0) / p.window * (p.windows - p.window) / 1000)} s left`;
      drawMap();
    });
    note(`${lo === r.lo && hi === r.hi ? 'Survey' : `${lo}–${hi} MHz:`} ${done.stopped ? 'stopped' : 'done'} in ${Math.round(done.took_sec)} s`);
  } catch (e) { note('Survey failed: ' + e.message, true); }
  if (before !== undefined && before !== 'pause') { try { await setFocus(before); } catch (e) { note(e.message, true); } }
  if (k !== 'hf') await tuner();
  st.surveying = null; $('survey').textContent = 'Survey'; $('survey').disabled = false; for (const b of $('ranges').children) b.disabled = false;
  overlay(); await loadSurvey(); mapNote(); drawSurveyChoice(); readFocus();
}
$('survey').addEventListener('click', survey);
function mapNote() {
  if (st.surveying) return;
  const l = st.D && st.D.last, r = R();
  if (!l) { $('mapNote').textContent = `${r.lo}–${r.hi} MHz, not surveyed yet`; return; }
  const age = (made) => { const min = Math.round((Date.now() / 1000 - made) / 60); return min < 1 ? 'just now' : min < 90 ? `${min} min ago` : min < 2880 ? `${Math.round(min / 60)} hours ago` : `${Math.round(min / 1440)} days ago`; };
  const part = l.range_mhz[0] > r.lo + 0.2 || l.range_mhz[1] < r.hi - 0.2 ? `only ${+l.range_mhz[0].toFixed(1)}–${+l.range_mhz[1].toFixed(1)} MHz ` : '';
  const p = (l.parts || []).at(-1);
  $('mapNote').textContent = `${r.lo}–${r.hi} MHz, ${part}surveyed ${age(l.made)}` + (p ? `, ${+p.seen_mhz[0].toFixed(1)}–${+p.seen_mhz[1].toFixed(1)} ${age(p.made)}` : '');
}

// ------------------------------------------------------------------ the voice session this pauses
async function readFocus() {
  try {
    const d = await api('GET', '/api/voice/focus?radio=b210');
    if (d.focus !== 'pause') { keep.set('focus', JSON.stringify([d.focus, d.label])); $('resume').hidden = true; } else if (!st.surveying) {
      let [, label] = [null, '']; try { [, label] = JSON.parse(keep.get('focus', '[null,""]')); } catch (e) { /* none */ }
      $('resume').hidden = false; $('resume').textContent = 'Resume recording'; $('resume').title = `The B210's voice session is paused. Resume: ${label || 'rotating through all windows'}`;
    }
  } catch (e) { /* restarting */ }
}
$('resume').addEventListener('click', async () => {
  let f = null; try { [f] = JSON.parse(keep.get('focus', '[null]')); } catch (e) { /* rotate */ }
  if (st.on === 'vhf') stopAudio();
  try { await setFocus(f); note('The voice session has the B210 again'); } catch (e) { note(e.message, true); }
  readFocus();
});

// ------------------------------------------------------------------ ranges, status, start
function setRange(k, tuning) {
  if (st.surveying && k !== st.key) return;
  const other = !st.key || (k === 'hf') !== (st.key === 'hf');
  if (other || k !== st.key) st.opp = null;
  st.key = k; keep.set('range', k); drawOpps(); if (!tuning) { st.job++; st.marked = null; }
  for (const b of $('ranges').children) b.setAttribute('aria-pressed', String(b.dataset.k === k));
  if (other) { rows.length = 0; st.now = avg = held = null; st.view = null; st.live = false; closeZoom(); closePanels(); if (shown()) { openZoom(); openPanels(); } }
  $('surveySecs').value = keep.get('secs.' + radio(), hf() ? '3' : '1.5');
  st.D = null; st.sigs = []; $('band').value = ''; finds(); mapNote(); loadSurvey().then(mapNote);
  if (!tuning) {
    const ch = st.ch[k === 'hf' ? 'hf' : 'vhf'], w = windowNow();
    if (ch && st.listening && st.on !== ch.band) { /* keep hearing the other radio; its controls stay */ } else if (ch) st.on = ch.band;
    if (w && (other || !st.view)) { const a = Math.max(w[0], R().lo * 1e6), b = Math.min(w[1], R().hi * 1e6); if (b > a) setView(a, b); else setView(...w); }
  }
  overlay(); drawTop(); drawMap();
}
$('ranges').innerHTML = Object.entries(MAPS).map(([k, r]) => `<button data-k="${k}" title="${r.lo}–${r.hi} MHz">${esc(r.name)}</button>`).join('');
$('ranges').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setRange(b.dataset.k); });
$('theme').append(specTheme.button()); specTheme.onChange(() => { redraw(true); drawMap(); });

const shown = () => $('fall').clientWidth > 0 && !document.hidden;           // another tab of the shell: no feeds, the sound goes on
function openStatus() {
  const ws = new WebSocket(wsUrl('/both/ws/status'));
  ws.onmessage = (e) => {
    const s = JSON.parse(e.data); st.info = s; st.radios = s.radios;
    const settled = Date.now() - (st.tuned || 0) > 2500;                       // its channels are read once a second
    if (settled) for (const b of ['hf', 'vhf']) {
      const mine = st.ch[b] && s.channels.find((c) => c.ssrc === st.ch[b].ssrc);
      if (mine) st.ch[b] = mine;
      else if (st.ch[b] && s.radios[b].ok) { const was = st.ch[b]; st.ch[b] = null; if (st.on === b && st.listening) go(was.freq_hz, was.mode, {listen: true}); }     // the radio restarted
    }
    if (s.vhf.center_hz && s.vhf.center_hz !== st.center) tuner();              // someone moved it, or this is old news
    const ch = cur(), p = ch && ch.power_db;
    $('lvl').style.width = p == null ? 0 : clamp((p + 130) / 90 * 100, 0, 100) + '%';
    $('lvlText').textContent = p == null ? '—' : `${p.toFixed(0)} dB · SNR ${ch.snr_db == null ? '—' : ch.snr_db.toFixed(0) + ' dB'}` + (ch.parked ? ' · tuner is elsewhere' : '');
    drawTop();
  };
  ws.onclose = () => { $('radio').textContent = 'Disconnected; trying again…'; setTimeout(openStatus, 1500); };
}
setInterval(() => {
  if (!st.key) return;
  if (!shown()) { if (zws) closeZoom(); if (pws) closePanels(); return; }
  if (!zws) openZoom(); if (!pws) openPanels();
  liveTags();
}, 700);
setInterval(() => { if (st.key && shown()) drawMap(); }, 175);        // the panels feed brings about 6 pictures a second
setInterval(() => { mapNote(); readFocus(); }, 5000);
new ResizeObserver(() => { if (st.key) { redraw(true); drawMap(); } }).observe($('fallBox'));

// One action from a key or the dial (controller.js in the tab shell), and a line for its display
const cycle = (sel, d) => { const i = clamp(sel.selectedIndex + d, 0, sel.options.length - 1); if (i !== sel.selectedIndex) { sel.selectedIndex = i; sel.dispatchEvent(new Event('change')); } return sel.selectedOptions[0].text; };
window.rxControl = (a) => {
  // From another tab a dial must not take the B210 away from what that tab is hearing: only tuning in this one moves it
  const v = st.ch.vhf, near = v && st.center && Math.abs(v.freq_hz - st.center) < st.half - 1e6;
  if (!shown() && !(st.listening && st.on === 'vhf') && (st.on ? st.on === 'vhf' : !hf()) && (/^chan_/.test(a) || (/^(tune_|listen)/.test(a) && !near))) return 'Open Explore to move the B210';
  const say = () => { const ch = cur(); return ch ? `${mhz(ch.freq_hz)} MHz ${ch.mode.toUpperCase()}` : 'nothing tuned yet'; };
  switch (a) {
    case 'tune_up': stepTune(1); return say(); case 'tune_down': stepTune(-1); return say();
    case 'tune_up_fast': stepTune(1, 10); return say(); case 'tune_down_fast': stepTune(-1, 10); return say();
    case 'zoom_in': zoomBy(0.8); return $('viewNote').textContent; case 'zoom_out': zoomBy(1.25); return $('viewNote').textContent;
    case 'step_up': return 'step ' + cycle($('step'), 1); case 'step_down': return 'step ' + cycle($('step'), -1);
    case 'step_cycle': $('step').selectedIndex = ($('step').selectedIndex + 1) % $('step').options.length; return 'step ' + $('step').selectedOptions[0].text;
    case 'bw_up': return 'bandwidth ' + cycle($('bw'), 1); case 'bw_down': return 'bandwidth ' + cycle($('bw'), -1);
    case 'vol_up': case 'vol_down': $('vol').value = +$('vol').value + (a === 'vol_up' ? 0.05 : -0.05); $('vol').dispatchEvent(new Event('input')); return `volume ${Math.round($('vol').value * 100)}%`;
    case 'listen': if (!cur()) { firstTune(true); return 'listening'; } $('listen').click(); return st.listening ? `listening: ${say()}` : say();
    case 'mode_next': case 'mode_prev': { const l = [...$('modes').children], i = l.findIndex((b) => b.getAttribute('aria-pressed') === 'true'); if (i < 0) return say(); const b = l[(i + (a === 'mode_next' ? 1 : l.length - 1)) % l.length]; b.click(); return 'mode ' + b.textContent; }
    case 'chan_next': walk(1); return 'next signal'; case 'chan_prev': walk(-1); return 'previous signal';
    case 'band': setRange(hf() ? 'vhf' : 'hf'); return R().name;
  }
  return null;
};

showPane(keep.get('pane') === 'opps' ? 'opps' : 'found');
(async () => {
  try { st.info = await api('GET', '/both/api/info'); st.radios = st.info.radios; } catch (e) { note(e.message, true); }
  await tuner();
  // carry on with what is tuned already (after a reload)
  try { for (const c of await api('GET', '/both/api/channels')) if (c.kind === 'listen' && !c.parked) st.ch[c.band] = st.ch[c.band] || c; } catch (e) { /* nothing yet */ }
  const asked = new URLSearchParams(location.search).get('range');           // an old Survey link
  setRange((MAPS[asked] && asked) || st.key || (st.center && mapOf(st.center)) || 'hf');
  openStatus(); readFocus();
})();
