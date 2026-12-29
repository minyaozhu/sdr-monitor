// SPDX-License-Identifier: GPL-3.0-or-later
// The Explore tab: the last survey of a range as a map, the signals in it as a list, and one spectrum + waterfall to look at
// any of them closely and listen. HF is the RX888, all of it live at once; the rest is the B210, live inside its tuner's
// window (about 51 MHz). Only tuning and surveying move that window; looking around never does.
//   /ws/zoom      this page's own view, at any zoom (sdrapp/zoom.py)      /api/zoom/find   a survey find's exact place
//   /both/...     the channel that is tuned, on either radio; tuning gives the radio to this tab (sdrapp/ownership.py)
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
  note: 'Phones and pagers are private: only their level is shown.'}, lband: RANGES.lband, sband: RANGES.sband, cband: RANGES.cband};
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
  listening: false, job: 0, hand: 0,           // hand: counts the moves of the view by hand
  surveying: null, focus: undefined,
  D: null,                          // the range's survey: {av, mx, pf, last}
  opp: null,                        // the opportunity opened in the list
  sigs: [], marked: null,           // marked: the frequency (MHz) of the find that was picked
};
const hf = () => st.key === 'hf';
// What the RX888 hears of its 0-64 MHz: only the lower half when Settings says so. A feed asked for more than that stays empty.
const hfTop = () => (st.info && st.info.max_freq_hz < HF_TOP ? HF_TOP / 2 : HF_TOP);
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
  if (hf()) return [0, hfTop()];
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
// HF, unless switched off: each MHz above its own background, as the map and the SSB tab have it, so noise that comes and goes over many MHz
// doesn't lift the picture. Between the middles of two pieces the background goes in a straight line. A view under 2 MHz has one floor.
let evenOn = keep.get('even', '1') === '1';
function aboveFloor(raw, bin) {
  const n = raw.length, k = evenOn && hf() ? Math.min(Math.floor(n * bin / 1e6), Math.floor(n / 16)) : 1;
  if (k < 2) { const f = floorOf(raw); return raw.map((x) => x - f); }
  const w = n / k, fl = Array.from({length: k}, (_, i) => floorOf(raw.subarray(Math.round(i * w), Math.round((i + 1) * w))));
  return raw.map((x, i) => { const p = clamp((i + 0.5) / w - 0.5, 0, k - 1), a = Math.min(k - 2, Math.floor(p)); return x - fl[a] - (p - a) * (fl[a + 1] - fl[a]); });
}
function floorOf(a) { const s = Float32Array.from(a).sort(); return s[Math.floor(s.length * 0.3)]; }
function setView(lo, hi, lim) {                             // lim: how far it may go; else what the receiver has in front of it
  const w = windowNow(); if (!w) return;
  const span = clamp(hi - lo, MIN_SPAN, w[1] - w[0]); lim = lim || w;
  lo = clamp((lo + hi - span) / 2, lim[0], lim[1] - span);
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
    const bin = v.getFloat32(12, true), r = {lo: v.getFloat64(4, true), bin, db: aboveFloor(raw, bin)};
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
  else if (roaming()) t = '';                            // on its way: the last picture stays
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
// What is where on the spectrum: the services along its top, and the strongest signals on the air by name
const TOP = 18;                                          // px, the services' row
const shorter = (n) => [n, n.split(/ \(|: |, /)[0]];
const services = Object.values(MAPS).flatMap((r) => r.bands.map(([a, b, n]) => [Math.max(a, r.lo) * 1e6, Math.min(b, r.hi) * 1e6, n])).filter(([a, b]) => b > a);
function drawServices(g, w, X, t) {
  const [lo, hi] = st.view;
  g.textAlign = 'center';
  for (const [a, b, n] of services) {
    if (b <= lo || a >= hi) continue;
    const x = Math.max(0, X(a)), x2 = Math.min(w, X(b)), room = x2 - x - 10;
    g.fillStyle = t.bar; g.fillRect(x, 0, x2 - x, TOP);
    if (a > lo) { g.fillStyle = t.border; g.fillRect(x, 0, 1, TOP); }
    const name = shorter(n).find((k) => g.measureText(k).width <= room);
    if (name) { g.fillStyle = t.text; g.fillText(name, (x + x2) / 2, 13); }
  }
}
// Wi-Fi's channel numbers, under the services: a line as wide as each 20 MHz channel; those between 1, 6 and 11 only where there's room
function drawWifi(g, w, X, t) {
  const [lo, hi] = st.view, ink = t.name === 'light' ? '#6a3fe0' : '#b79cff', put = [];
  g.textAlign = 'center'; g.lineJoin = 'round';
  const text = (s, x, c) => { g.strokeStyle = t.bg; g.lineWidth = 3; g.strokeText(s, x, TOP + 13); g.fillStyle = c; g.fillText(s, x, TOP + 13); };
  for (const [f, n, main] of WIFI_CH) {
    const a = (f - 10) * 1e6, b = (f + 10) * 1e6; if (!main || b <= lo || a >= hi) continue;
    const x = Math.max(0, X(a) + 2), x2 = Math.min(w, X(b) - 2); if (x2 <= x) continue;
    g.fillStyle = ink; g.fillRect(x, TOP + 18, x2 - x, 3);
    const s = `Ch ${n}`, half = g.measureText(s).width / 2 + 3; if (x2 - x < 2 * half) continue;
    const at = clamp(X(f * 1e6), x + half, x2 - half); text(s, at, ink); put.push([at, half]);      // partly out of view: on the part that shows
  }
  if (5e6 / (hi - lo) * w >= 22) for (const [f, n, main] of WIFI_CH) {
    const x = X(f * 1e6); if (main || x < 10 || x > w - 10 || put.some(([at, half]) => Math.abs(at - x) < half + 10)) continue;
    text(n, x, t.muted);
  }
  g.lineWidth = 1;
}
// Channels with a fixed use (US), MHz
const KNOWN = [[2.5, 'WWV'], [5, 'WWV'], [10, 'WWV'], [15, 'WWV'], [20, 'WWV'], [25, 'WWV'], [121.5, 'Air emergency'],
  [156.3, 'Marine 6'], [156.45, 'Marine 9'], [156.6, 'Marine 12'], [156.65, 'Marine 13'], [156.7, 'Marine 14'], [156.8, 'Marine 16'], [157.1, 'Marine 22A'],
  [161.975, 'AIS 161.975'], [162.025, 'AIS 162.025'], [1090, 'Aircraft (ADS-B)']].map(([f, n]) => [f * 1e6, n]);
if (RG.aprs_hz) KNOWN.push([RG.aprs_hz, 'APRS']);
for (const f of RG.weather_hz || []) KNOWN.push([f, `NOAA ${mhz(f, 2)}`]);
let stations = {am: [], fm: []};
api('GET', '/api/broadcast/stations').then((s) => { stations = s; }).catch(() => { /* frequencies only */ });
// The name of a signal seen at f, on bins this wide, and where that is exactly; without one, its frequency as finely as they tell
function nameAt(f, bin) {
  const near = (l, at, reach) => l.filter((x) => Math.abs(at(x) - f) <= reach).sort((a, b) => Math.abs(at(a) - f) - Math.abs(at(b) - f))[0];
  if (f >= RG.fm[0] - 1e5 && f <= RG.fm[1] + 1e5) { const c = settle({center_hz: f}, 'wfm'), s = near(stations.fm, (x) => x.freq_hz, 1e5); return [(s ? s.call + ' ' : '') + mhz(c, 1), c]; }
  if (bin < 6e3 && f >= RG.mw[0] && f <= RG.mw[1]) { const s = near(stations.am, (x) => x.freq_hz, 4e3); if (s) return [`${s.call} ${s.freq_hz / 1e3}`, s.freq_hz]; }
  const k = bin < 26e3 && near(KNOWN, (x) => x[0], Math.max(2.5e3, bin / 2));
  return k ? [k[1], k[0]] : [(f / 1e6).toFixed(bin > 5e3 ? 2 : bin > 100 ? 3 : 4), null];
}
const TV = [[54, 72, 2], [76, 88, 5], [174, 216, 7], [470, 608, 14]].flatMap(([a, b, n]) => Array.from({length: (b - a) / 6}, (_, i) => [(a + 6 * i) * 1e6, n + i]));
let marks = [], marksAt = 0, marksOf = '';               // [{f, name, exact (Hz, where known), tv}], strongest first
let spots = [];                                          // the names as drawn, to click
function findMarks(w, h) {                               // 2: another view, 1: a new look, 0: neither
  const [lo, hi] = st.view, k = `${lo},${hi},${avg.lo},${avg.bin},${w},${h}`, now = Date.now();
  if (k === marksOf && now - marksAt < 1000) return 0;
  const still = k === marksOf, had = still ? marks : [], {bin, db} = avg, F = (i) => avg.lo + i * bin, I = (f) => Math.round((f - avg.lo) / bin);
  marksOf = k; marksAt = now; marks = [];
  const tv = TV.filter(([a]) => {                        // a station fills its 6 MHz evenly
    const i = I(a + 5e5), j = I(a + 5.5e6); if (a < lo - 3e6 || a > hi - 3e6 || i < 0 || j > db.length || j - i < 20) return false;
    const s = db.slice(i, j).sort(); return s[Math.floor(s.length * 0.2)] > 5;
  });
  for (const [a, n] of tv) marks.push({f: a + 3e6, name: `TV ${n}`, tv: a});
  const side = Math.max(3, Math.round(14 * (hi - lo) / w / bin)), found = [];
  for (let i = Math.max(1, I(lo)); i <= Math.min(db.length - 2, I(hi)); i++) {
    const v = db[i]; if (v < 8) continue;
    let top = true, l = v, r = v;                        // the highest for some pixels around, and well above what is on both sides
    for (let j = 1; j <= side && top; j++) { const a = db[i - j], b = db[i + j]; if (a > v || b >= v) top = false; if (a < l) l = a; if (b < r) r = b; }
    if (!top || v - Math.max(l, r) < 6) continue;
    const f = F(i);
    if (tv.some(([a]) => f >= a && f < a + 6e6) || levelOnly(f)) continue;
    if (!hf() && (Math.abs(f - st.center) < Math.max(3e3, bin) || Math.abs(f - Math.round(f / 40e6) * 40e6) < Math.max(3e3, bin))) continue;      // the B210's own
    const was = had.find((m) => !m.tv && Math.abs(m.f - f) <= 1.5 * bin);
    if (v < (was ? 8 : 12)) continue;
    const at = was ? was.f : f, [name, exact] = nameAt(at, bin), s = was ? was.s + 0.15 * (v - was.s) : v;
    found.push({f: at, name, exact, s, v: s + (spots.some((o) => o.m.name === name) ? 8 : 0)});      // ranked by its level over some seconds; one that is shown stays, unless clearly beaten
  }
  const same = new Set(); for (const m of found.sort((a, b) => b.v - a.v)) if (!same.has(m.name)) { same.add(m.name); marks.push(m); }
  for (const o of spots) {                               // one that dips for a moment stays for two more looks
    const m = o.m, i = I(m.f); if (!still || m.tv || same.has(m.name) || (m.missed || 0) >= 2 || marks.some((x) => Math.abs(x.f - m.f) < 3 * bin)) continue;
    if (Math.max(...db.slice(Math.max(0, i - 3), i + 4)) > 4) marks.push({...m, missed: (m.missed || 0) + 1});
  }
  marks.sort((a, b) => (b.v ?? 99) - (a.v ?? 99));
  return still ? 1 : 2;
}
const hit = (a, b) => !!a && !!b && a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];      // [x, y, x2, y2]
function arrow(g, [x, y], [x2, y2], t) {
  const d = Math.atan2(y2 - y, x2 - x), P = (k) => [x2 - 6 * Math.cos(d + k), y2 - 6 * Math.sin(d + k)];
  g.strokeStyle = t.legend; g.lineWidth = 1; g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.stroke();
  g.beginPath(); g.moveTo(x2, y2); g.lineTo(...P(0.45)); g.lineTo(...P(-0.45)); g.closePath(); g.fill();
}
// Which names, and on what side of their peaks: once a second. Five times a second they follow the peaks, in small steps.
let movedAt = 0;
function drawMarks(g, w, h, X, Y, t) {
  g.textAlign = 'center'; g.lineJoin = 'round';
  const look = findMarks(w, h), now = Date.now();
  if (look || now - movedAt >= 190) { movedAt = now; if (look) placeMarks(g, w, X, Y, look === 2); else for (const o of spots) follow(o, w, X, Y); }
  for (const s of spots) {
    g.fillStyle = t.legend; g.strokeStyle = t.bg; g.lineWidth = 3; g.strokeText(s.m.name, s.p, s.q); g.fillText(s.m.name, s.p, s.q);
    if (!s.m.tv) arrow(g, s.from, s.to, t);
  }
  g.lineWidth = 1;
}
// The peak under a name now: its frequency and level, followed a little if it drifts
function peakOf(m, w) {
  const {bin, db} = avg, i = Math.round((m.f - avg.lo) / bin);
  const near = m.tv ? Math.round(2.5e6 / bin) : Math.max(2, Math.round(Math.min(3e3, 5 * (st.view[1] - st.view[0]) / w) / bin));
  let v = -9, k = i; for (let j = Math.max(0, i - near); j <= Math.min(db.length - 1, i + near); j++) if (db[j] > v) { v = db[j]; k = j; }
  return [m.tv ? m.f : avg.lo + k * bin, v];
}
// A name on side i of its peak: over it, higher, higher still, right, left; the arrow goes from the name to the peak's tip
function spotOf(m, i, f, v, half, w, X, Y) {
  const x = clamp(X(m.f), half + 42, w - half - 4), px = X(f), tip = Math.max(TOP + 20, Y(v) - 2), side = half + 16;       // the dB scale is on the left
  const p = i < 3 ? x : i === 3 ? px + side : px - side, q = i > 2 ? tip + 9 : Math.max(TOP + 13, tip - (m.tv ? 3 : 16)) - 14 * i;
  return aim({m, i, f, v, half, p, q, px, tip});
}
function aim(o) {
  const {i, p, q, px, tip, half} = o;
  o.from = i < 3 ? [clamp(px, p - half, p + half), q + 3] : [p + (i === 3 ? -1 : 1) * (half + 3), q - 4]; o.to = i < 3 ? [px, tip] : [px + (i === 3 ? 2 : -2), tip + 3];
  o.text = [p - half - 4, q - 11, p + half + 4, q + 3];
  o.arrow = o.m.tv ? null : [Math.min(o.from[0], o.to[0]) - 3, Math.min(o.from[1], o.to[1]), Math.max(o.from[0], o.to[0]) + 3, Math.max(o.from[1], o.to[1])];
  return o;
}
function follow(o, w, X, Y) {
  const [f, v] = peakOf(o.m, w), to = spotOf(o.m, o.i, o.f = f, o.v += 0.3 * (v - o.v), o.half, w, X, Y);
  const by = (k, most) => { o[k] += clamp(0.4 * (to[k] - o[k]), -most, most); };
  by('p', 14); by('q', 4); by('px', 6); by('tip', 6); aim(o);
}
function placeMarks(g, w, X, Y, fresh) {
  const taken = [], most = Math.max(3, Math.round(w / 110)), was = new Map(spots.map((o) => [o.m.name, o]));
  for (const m of marks) {
    if (taken.length >= most) break;
    const half = g.measureText(m.name).width / 2; if (X(m.f) < 38 || X(m.f) > w) continue;
    const old = was.get(m.name), [f, v0] = peakOf(m, w), v = old && !fresh ? old.v : v0;
    const order = [0, 1, 2, 3, 4]; if (old) order.sort((a, b) => (b === old.i) - (a === old.i));      // it keeps its side if it can
    const spot = order.map((i) => spotOf(m, i, f, v, half, w, X, Y)).find((c) => c.q >= TOP + 12 && c.p - half >= 38 && c.p + half <= w
      && !taken.some((o) => hit(c.text, o.at.text) || hit(c.text, o.at.arrow) || hit(c.arrow, o.at.text)));
    if (!spot) continue;
    const o = {...spot, at: spot}; if (old && !fresh) { o.p = old.p; o.q = old.q; o.px = old.px; o.tip = old.tip; follow(o, w, X, Y); }      // from where it is
    taken.push(o);
  }
  spots = taken;
}
let avg = null, glowed = null;                           // glowed: the frame last given to the afterglow
const specGlow = specTheme.trail(), mapGlow = specTheme.trail();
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
  const Y = (v) => h - B - clamp((v + 4) / (top_ + 6), 0, 1) * (h - B - TOP - 32);
  g.font = '12px system-ui,sans-serif'; g.lineWidth = 1;
  const step = ticks(hi - lo, w / 90), dec = Math.max(0, Math.ceil(-Math.log10(step / 1e6)));
  g.textAlign = 'center';
  for (let f = Math.ceil(lo / step) * step; f <= hi; f += step) {
    const x = X(f); g.strokeStyle = t.grid; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h - B); g.stroke();
    if (x > 30 && x < w - 30) { g.fillStyle = t.gridText; g.fillText((f / 1e6).toFixed(dec), x, h - 6); }
  }
  g.textAlign = 'left'; g.fillStyle = t.gridText;
  for (let v = 0; v < top_; v += 20) { g.strokeStyle = t.grid; g.beginPath(); g.moveTo(0, Y(v)); g.lineTo(w, Y(v)); g.stroke(); g.fillText(`${v} dB`, 4, Y(v) - 3); }
  const gk = `${lo},${hi},${n}`;
  if (r && r !== glowed) { glowed = r; specGlow.push(gk, across(r, n, new Float32Array(n))); }
  specGlow.draw(g, gk, (i) => i, Y, 1);
  if (avg) {
    const buf = across(avg, n, new Float32Array(n));
    g.strokeStyle = t.trace; g.lineWidth = 1.3; g.beginPath(); let pen = false;
    for (let i = 0; i < n; i++) { if (buf[i] !== buf[i]) { pen = false; continue; } if (pen) g.lineTo(i, Y(buf[i])); else { g.moveTo(i, Y(buf[i])); pen = true; } }
    g.stroke(); g.lineWidth = 1;
  }
  passband(g, w, h - B);
  if (avg) drawMarks(g, w, h, X, Y, t); else spots = [];
  drawServices(g, w, X, t); drawWifi(g, w, X, t);
}

// ------------------------------------------------------------------ the map
const wideLive = new Map();                              // first bin (kHz) -> {lo, bin, db above the floor, t}
let pws = null;
function openPanels() {
  const ws = pws = new WebSocket(wsUrl('/both/ws/panels')); ws.binaryType = 'arraybuffer';
  const asHf = hf(); let feed = asHf ? null : 0;
  ws.onopen = () => ws.send(JSON.stringify({ranges: asHf ? [[0, hfTop()]] : [], vhf: !asHf}));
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
  const now = new Float32Array(n), gk = `${st.key},${n}`;
  for (let i = 0; i < n; i++) now[i] = levelNow(lo + i * per, lo + (i + 1) * per) ?? NaN;
  mapGlow.push(gk, now); mapGlow.draw(g, gk, (i) => i, Y, 1);
  g.strokeStyle = t.trace; g.beginPath(); let pen = false;
  for (let i = 0; i < n; i++) { const v = now[i]; if (v !== v) { pen = false; continue; } if (pen) g.lineTo(i, Y(v)); else { g.moveTo(i, Y(v)); pen = true; } }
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
const look = (o) => (o.wifi ? 'wifi' : o.verdict);          // its colour
const oppWidth = (o) => oppOn(o).reduce((w, [a, b]) => w + b - a, 0);
function oppFound(o) {                                   // what the last survey had there
  const parts = oppOn(o), s0 = stepMhz(), lo = R().lo;
  if (!st.D || !parts.some(([a, b]) => st.D.mx.slice(Math.max(0, Math.floor((a - lo) / s0)), Math.ceil((b - lo) / s0)).some((v) => v != null))) return 'Not surveyed yet';
  const l = st.sigs.filter((s) => parts.some(([a, b]) => s.mhz >= a && s.mhz <= b));
  if (!l.length) return 'Nothing above the noise';
  const top = l.reduce((x, s) => (s.max > x.max ? s : x));
  return `${l.length} signal${l.length === 1 ? '' : 's'}; strongest +${Math.round(top.max)} dB at ${mhz(top.mhz * 1e6)} MHz`;
}
const oppCard = (o) => `<article><div class="top"><h3>${esc(o.title)}</h3><span><i class="${look(o)}"></i>${esc(o.label)}</span></div>
  <div class="muted">${oppFreq(o)}</div>${oppMore(o)}</article>`;
const oppFreq = (o) => esc(o.freq) + (o.effort ? ' · ' + esc(o.effort) : '');
const oppMore = (o) => `<dl>
  <dt>Last survey</dt><dd>${esc(oppFound(o))}</dd>
  ${o.measured ? `<dt>8 Nov survey</dt><dd><ul>${o.measured.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></dd>` : ''}
  ${o.shows !== '—' ? `<dt>Could give</dt><dd>${esc(o.shows)}</dd>` : ''}
  ${o.needs !== '—' ? `<dt>Needs</dt><dd>${esc(o.needs)}</dd>` : ''}
  ${o.caveats !== '—' ? `<dt>Catch</dt><dd>${esc(o.caveats)}</dd>` : ''}</dl>`;
function drawOpps() {                                    // the bar over the map: the narrowest on top, as the tooltip picks
  const r = R(), pc = (v) => (v - r.lo) / (r.hi - r.lo) * 100;
  $('opps').innerHTML = [...r.opps].sort((a, b) => oppWidth(b) - oppWidth(a)).flatMap((o) => oppOn(o).map(([a, b]) => [Math.max(a, r.lo), Math.min(b, r.hi), o]))
    .filter(([a, b]) => b > a).map(([a, b, o]) => `<i class="${look(o)}" data-id="${o.id}" style="left:${pc(a)}%;width:${pc(b) - pc(a)}%">${o.wifi ? 'Wi-Fi' : ''}</i>`).join('');
  $('wifiKey').hidden = !r.opps.some((o) => o.wifi);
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
    ${l.slice(1).map((o) => `<article><div class="top"><span>${esc(o.title)}</span><span><i class="${look(o)}"></i>${esc(o.label)}</span></div></article>`).join('')}`;
  el.hidden = false;
  el.style.left = clamp(tipAt - el.offsetWidth / 2, 8, Math.max(8, innerWidth - el.offsetWidth - 8)) + 'px';
  el.style.top = box.bottom + 8 + 'px';
  if (tipFor !== was) drawMap();
}
$('mapHit').addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') { tipAt = e.clientX; drawTip(); } });
$('mapHit').addEventListener('pointerleave', () => { tipAt = null; drawTip(); });
$('mapHit').addEventListener('click', () => { tipAt = null; drawTip(); });                // it covers what the click shows; moving brings it back
addEventListener('scroll', () => { if (tipAt) { tipAt = null; drawTip(); } }, true);

// The map's cursor, a trapezoid: the higher up in it, the narrower the part of the spectrum a click lands on. Its shape is a
// symbol; the faint box behind it is what would be shown, to scale.
const AXIS = 18, LAND = () => (hf() ? [10e3, 20e6] : [200e3, 50e6]);          // px of the scale under the map; Hz at the top and at the bottom
function landing(y) {                                    // y: the pointer's place on the page; null over the bar above the map. The wide end gets more of the height
  const box = $('map').getBoundingClientRect(); if (y < box.top) return null;
  const [a, b] = LAND(), q = clamp((y - box.top) / (box.height - AXIS), 0, 1), w = a * (b / a) ** (q + 0.4 * q * (1 - q)), p = 10 ** (Math.floor(Math.log10(w)) - 1);
  return Math.round(w / p) * p;
}
let aimed = null;                                         // the width the cursor shows now: what a click then gives
function drawAim(e) {
  const c = $('mapAim'), m = $('map'), box = m.getBoundingClientRect(), land = e && e.pointerType !== 'touch' ? landing(e.clientY) : null;
  aimed = land; c.hidden = land == null; m.classList.toggle('aim', land != null); if (land == null) return;
  c.style.left = m.offsetLeft + 'px'; c.style.top = m.offsetTop + 'px'; c.style.width = box.width + 'px'; c.style.height = box.height + 'px';
  const [g, w, h] = ctx(c), t = T(), H = h - AXIS, x = e.clientX - box.left, y = clamp(e.clientY - box.top, 1, H - 1), half = (q) => 5 + 40 * q / H;
  const real = land / ((R().hi - R().lo) * 1e6) * w, text = `${wide(land)} wide`;
  g.clearRect(0, 0, w, h);
  g.fillStyle = t.legend; g.globalAlpha = 0.14; g.fillRect(x - real / 2, 0, Math.max(1, real), H);
  g.beginPath(); g.moveTo(x - half(0), 1); g.lineTo(x + half(0), 1); g.lineTo(x + half(H), H - 1); g.lineTo(x - half(H), H - 1); g.closePath();
  g.globalAlpha = 0.25; g.fill(); g.globalAlpha = 1; g.strokeStyle = t.legend; g.lineWidth = 1.5; g.stroke();
  g.lineWidth = 3; g.beginPath(); g.moveTo(x - half(y), y); g.lineTo(x + half(y), y); g.stroke();
  g.font = '12px system-ui,sans-serif'; const tw = g.measureText(text).width, left = x + half(H) + 8 + tw > w, tx = left ? x - half(H) - 8 - tw : x + half(H) + 8, ty = clamp(y + 4, 13, H - 4);
  g.lineJoin = 'round'; g.strokeStyle = t.bg; g.lineWidth = 4; g.strokeText(text, tx, ty); g.fillText(text, tx, ty);
}
$('mapHit').addEventListener('pointermove', drawAim);
$('mapHit').addEventListener('pointerleave', () => drawAim());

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
    return `<div class="opp${open ? ' open' : ''}" data-id="${o.id}"><button aria-expanded="${open}"><b>${esc(o.title)}</b><span>${oppFreq(o)}</span><span><i class="${look(o)}"></i>${esc(o.label)}</span></button>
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
  if (hf() && a >= full[1]) { note(TOO_HIGH, true); return; }
  if (!hf() && liveShare([a / 1e6, b / 1e6]) < 0.5) {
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
async function pick(s, land) {                             // land: how much to show around it, Hz
  if (!s) return;
  const job = ++st.job, f0 = s.mhz * 1e6, band = hf() ? 'hf' : 'vhf', mode = planMode(f0, band) || 'am', quiet = levelOnly(f0);
  st.marked = s.mhz; for (const b of $('list').children) b.setAttribute('aria-pressed', String(+b.dataset.mhz === s.mhz));
  if (!await go(f0, mode, {listen: !quiet, span: land || (quiet ? 20e6 : spanFor(mode)), job}) || quiet) { if (quiet && job === st.job) note('Private service: level only'); return; }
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
const TOO_HIGH = 'The RX888 hears only 0–32 MHz now. Settings has 0–64 MHz';
let going = Promise.resolve();                           // one thing at a time moves the tuner
// Tune the radio that covers f. listen: true starts the sound, false stops it, undefined leaves it. True once it is there.
// auto: puts back a channel a restart lost. That is no click, so the tuner isn't taken for it.
// Tuning takes a moment. Once the view has been moved by hand since the click (at: st.hand then), it stays where the hand put it.
function go(f, mode, {listen, span, job = ++st.job, auto = false, at = st.hand} = {}) {
  const p = going.then(async () => {
    if (job !== st.job) return false;
    if (st.surveying && !hf()) { note('Stop the survey first', true); return false; }
    const band = f < HF_TOP ? 'hf' : 'vhf', k = mapOf(f);
    if (!k) { note('The radios cover 0.1 MHz to 6 GHz', true); return false; }
    if (band === 'hf' && f > hfTop()) { note(TOO_HIGH, true); return false; }
    const left = () => at !== st.hand;
    if (left() && !hf() && !inWindow(f)) return false;       // moved on already, tuner and all
    if (k !== st.key && !left() && !(auto && st.view)) setRange(k, true);
    if (listen === false || levelOnly(f)) stopAudio();
    try {
      let ch = st.ch[band];
      const moved = !inWindow(f);
      if (!ch && !auto) ch = (await api('GET', '/both/api/channels')).find((c) => c.band === band && c.kind === 'listen');      // one another page of this made
      ch = ch ? await api('PATCH', `/both/api/channels/${ch.ssrc}`, {freq_hz: f, mode}) : await api('POST', '/both/api/channels', {freq_hz: f, mode, band, auto});
      const other = st.on !== band || !st.ch[band] || st.ch[band].ssrc !== ch.ssrc;
      st.ch[band] = ch; st.on = band; st.tuned = Date.now(); keep.set('tuned.' + band, JSON.stringify([f, mode]));
      if (moved) await tuner(true);
      if (left() || (auto && st.view)) follow();
      else if (job !== st.job) return false;
      else if (span || !st.view || f < st.view[0] || f > st.view[1]) { const w = span || Math.max(st.view ? st.view[1] - st.view[0] : 5e6, 40e3); setView(f - w / 2, f + w / 2); }
      if (moved && band === 'vhf') note(`The tuner moved to ${(st.center / 1e6).toFixed(1)} MHz`);
      if (!levelOnly(f) && (listen || (st.listening && other))) startAudio();
      drawTop(); redraw(true);
      return true;
    } catch (e) { if (/gone/.test(e.message)) st.ch[band] = null; note(e.message, true); return false; }
  });
  going = p.catch(() => {});
  return p;
}
// Where the B210 really is: /api/info asks its tuner; /api/health, and the status feed from it, are seconds behind.
let asked = 0, answered = 0;
async function tuner(still) {                              // still: the caller sees to the view
  const n = ++asked;
  let v; try { v = (await api('GET', '/api/info?radio=b210')).vhf; } catch (e) { return; }      // restarting
  if (!v || !v.center_hz || n < answered) return;        // a later question was answered already
  answered = n;
  const moved = v.center_hz !== st.center; st.center = v.center_hz; st.half = v.window_hz;
  if (moved && !still && st.key && !hf() && !st.surveying && !roam.busy && st.view && !(inWindow(st.view[0]) && inWindow(st.view[1]))) setView(...windowNow());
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
  const line = rd && !rd.ok ? `${hf() ? 'RX888' : 'B210'}: ${rd.error || 'offline'}` : hf() ? `RX888: all of 0.1–${hfTop() / 1e6} MHz is live, surveys included.`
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
// Moving along past the end of the B210's window takes the tuner along: it goes before the end is reached, to a window that lies
// mostly ahead. A jump takes about 0.2 s, at most 0.5 (measured Dec 2026). A station being heard stays in the window as long as
// both fit; a fast flick is waited out, for one jump at its end.
const ROAM = [MAPS.vhf.lo * 1e6, MAPS.cband.hi * 1e6], NEED = 25.5e6;        // NEED: half of what is asked for; the server's window is a little wider
const roam = {dir: 1, turn: 0, at: 0, speed: 0, busy: false, timer: null, until: 0};    // turn: Hz moved against dir; speed: Hz/s; until: not again before then, after a refusal
const outside = () => { const w = windowNow(), v = st.view; return !hf() && !!w && !!v && (v[0] < w[0] - 1 || v[1] > w[1] + 1); };
const pace = () => (Date.now() - roam.at < 120 ? roam.speed : 0);
const roaming = () => roam.busy || outside();
function stuck() {                                       // why the tuner stays where it is
  if (hf()) return '';
  if (st.surveying) return 'A survey is running';
  if (tv.busy || tvOn()) return 'TV is using the B210: stop it to move further';
  return tv.st && tv.st.state === 'scanning' ? 'The TV tab is searching for stations' : '';
}
function limits() {
  const w = windowNow();
  return hf() || !w || stuck() || Date.now() < roam.until ? w : [Math.min((st.view || w)[0], ROAM[0]), Math.max(w[1], ROAM[1])];
}
function pan(by) {                                       // by hand only; true if it moved
  const lim = limits(); if (!lim || !st.view) return false;
  const [lo, hi] = st.view, to = clamp(lo + by, lim[0], Math.max(lim[0], lim[1] - (hi - lo))), d = to - lo;
  if (Math.abs(d) < 1) { if (by && stuck()) note(stuck()); return false; }
  setView(to, to + hi - lo, lim); st.hand++;
  if (hf()) return true;
  const now = Date.now(), dt = now - roam.at;
  roam.speed = dt > 150 ? 0 : 0.6 * roam.speed + 0.4 * Math.abs(d) / Math.max(dt, 8) * 1000; roam.at = now;
  roam.turn = d * roam.dir < 0 ? roam.turn + Math.abs(d) : Math.max(0, roam.turn - Math.abs(d));      // a hand trembles: only a real way back turns it
  if (roam.turn > (hi - lo) * 0.15) { roam.dir = -roam.dir; roam.turn = 0; }
  const c = to + (hi - lo) / 2, r = R(), k = mapOf(c), out = Math.max(r.lo * 1e6 - c, c - r.hi * 1e6);
  if (k && k !== 'hf' && k !== st.key && out > (hi - lo) * 0.05) setRange(k, true);        // into the next range: the map goes along
  follow();
  return true;
}
// Where the tuner should go for the view and the way it is moving: {c, drop: the station left behind}, or null to stay
function ahead() {
  const w = windowNow(), [lo, hi] = st.view, span = hi - lo, spare = Math.max(0, w[1] - w[0] - span), up = roam.dir > 0, off = outside();
  const left = up ? w[1] - hi : lo - w[0], ends = up ? w[1] >= ROAM[1] : w[0] <= ROAM[0];
  if (!off && (ends || left >= Math.min(Math.max(span, 5e6, pace() * 0.35), spare / 4))) return null;
  // what stays behind is more than what makes it jump, or turning round would send it straight back
  const back = Math.min(Math.max(span, 5e6) * 1.3, spare * 0.3), fit = (c) => clamp(c, 50e6 + NEED, 6000e6 - NEED);
  let c = fit(up ? lo - back + st.half : hi + back - st.half), drop = null;
  const ch = st.listening && st.on === 'vhf' ? cur() : null, f = ch && ch.freq_hz;
  if (f && inWindow(f)) {
    const m = 4e5, k = clamp(c, f - st.half + m, f + st.half - m);
    if (lo >= k - st.half + m / 2 && hi <= k + st.half - m / 2) c = k;
    else if (off) drop = f; else return null;
    if (Math.abs(c - f) < m) c = fit(f + (c < f ? -m : m));                               // the tuner's own spike beside it
  }
  return Math.abs(c - st.center) < (off ? 2e5 : 1e6) ? null : {c, drop, room: spare - back};
}
function follow() {
  clearTimeout(roam.timer); roam.timer = null;
  if (roam.busy || hf() || !st.view || !windowNow() || stuck() || Date.now() < roam.until) return;
  const to = ahead(); if (!to) return;
  if (Date.now() - roam.at < 120 && (to.room < 5e6 || pace() * 0.3 > to.room)) { roam.timer = setTimeout(follow, 60); return; }       // too fast, or so wide a view that every move leaves the window
  roam.busy = true; going = going.then(hop).catch(() => {});
}
async function hop() {
  try {
    if (!tv.busy) { try { const s = await api('GET', '/api/tv'); if (!tv.busy) tv.st = s; } catch (e) { /* no TV here */ } }      // it may have been started elsewhere just now
    if (stuck()) throw new Error(stuck());
    const to = !hf() && st.view ? ahead() : null; if (!to) return;
    st.job++;                                            // a click still looking for its signal must not pull the view back
    await setFocus({focus: 'pause', owner: 'explore', need: [to.c - NEED, to.c + NEED]});
    await tuner();
    if (to.drop && st.listening && st.on === 'vhf' && !inWindow(cur().freq_hz)) { stopAudio(); note(`${mhz(to.drop)} MHz is too far from here to keep hearing it`); }
  } catch (e) { roam.until = Date.now() + 3000; note(e.message, true); if (outside()) setView(...st.view); }
  finally {
    roam.busy = false;
    if (outside() && ahead() === null) setView(...st.view);             // a hair over the end
    overlay(); follow();
  }
}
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
  setView(f - frac * span, f + (1 - frac) * span, outside() ? limits() : null); if (outside()) follow(); st.hand++;
}
$('zin').addEventListener('click', () => zoomBy(0.5)); $('zout').addEventListener('click', () => zoomBy(2));
// The wheel or two fingers act on the spectrum window clicked last (up and down zoom, sideways moves along); after a click
// anywhere else they scroll the page and its lists, as on the other tabs.
let wheelOn = null;
// What two fingers mean, for a whole swipe (until they rest 0.25 s): nothing until they have gone 10 px, then zoom only if that
// was clearly up or down (and 30 px), else moving along. Moving along never turns into zoom, not even for a stray pinch; zoom turns into
// moving along once sideways leads. Gives [sideways px, zoom px].
const swipe = {at: 0, x: 0, y: 0, pinch: 0, kind: null, rx: 0, ry: 0};
function fingers(e, now = Date.now()) {
  const u = e.deltaMode ? 20 : 1, dx = e.deltaX * u, dy = e.deltaY * u, w = swipe;
  if (now - w.at > (w.kind ? 250 : 1500)) Object.assign(w, {x: 0, y: 0, pinch: 0, kind: null, rx: 0, ry: 0});
  w.at = now;
  if (w.kind === 'side') return [e.ctrlKey ? 0 : dx, 0];
  const r = Math.abs(e.wheelDeltaY / dy);                // a mouse's wheel, each notch: 120s, and not the touchpad's 3 x delta
  if (!e.ctrlKey && !dx && (e.deltaMode || (e.wheelDeltaY && e.wheelDeltaY % 120 === 0 && (r < 1.5 || r > 6)))) return [0, dy];
  if (e.ctrlKey) {                                       // a pinch, as browsers report it
    w.pinch += dy; if (w.kind) return [0, dy];
    if (Math.abs(w.pinch) < 6) return [0, 0];
    w.kind = 'zoom'; return [0, w.pinch];
  }
  w.x += dx; w.y += dy; w.rx = 0.8 * w.rx + Math.abs(dx); w.ry = 0.8 * w.ry + Math.abs(dy);
  if (!w.kind) {
    const up = Math.abs(w.y) > 2.5 * Math.abs(w.x);
    if (Math.hypot(w.x, w.y) < (up ? 30 : 10)) return [0, 0];
    w.kind = up ? 'zoom' : 'side';
    return w.kind === 'side' ? [w.x, 0] : [0, w.y];
  }
  if (w.rx > w.ry && w.rx > 10) { w.kind = 'side'; return [dx, 0]; }
  return [0, dy];
}
function wheelTo(el) { if (el === wheelOn) return; wheelOn = el; for (const x of [$('scope'), $('mapHit')]) x.classList.toggle('wheel', x === el); }
document.addEventListener('pointerdown', (e) => wheelTo(e.target.closest('#scope, #mapHit')), true);
addEventListener('blur', () => wheelTo(null));           // a click in the tab bar
for (const el of [$('scope'), $('mapHit')]) el.addEventListener('wheel', (e) => {
  if (wheelOn !== el) return;
  e.preventDefault(); if (!st.view) return;
  const box = el.getBoundingClientRect(), [lo, hi] = st.view, map = el !== $('scope'), a = map ? R().lo * 1e6 : lo, b = map ? R().hi * 1e6 : hi;
  const [dx, dy] = fingers(e);
  if (dx) pan(dx / box.width * (b - a));
  if (dy) zoomBy(Math.exp(clamp(dy * 0.0025, -0.5, 0.5)), clamp((a + (e.clientX - box.left) / box.width * (b - a) - lo) / (hi - lo), 0, 1));
}, {passive: false});
// ← and → on the map, once clicked: the part shown moves a quarter of its width (Option: all of it), and at least a pixel of the map
function mapStep(dir, far) {
  if (!st.view) return;
  const [lo, hi] = st.view, r = R();
  if (!pan(dir * Math.max((hi - lo) * (far ? 1 : 0.25), (r.hi - r.lo) * 1e6 / $('map').clientWidth)) && !stuck()) note(hf() && hi - lo > hfTop() * 0.98 ? 'All of it is shown: zoom in to move along' : 'The end of what the radio covers');
}
addEventListener('keydown', (e) => {                     // before the tab shell's controller, which has the arrows for tuning
  if (wheelOn !== $('mapHit') || !/^Arrow(Left|Right)$/.test(e.key) || e.shiftKey || e.ctrlKey || e.metaKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  try { if (parent !== window && parent.rxCtrl && parent.rxCtrl.learning) return; } catch (err) { /* not ours */ }
  e.preventDefault(); e.stopImmediatePropagation(); mapStep(e.key === 'ArrowRight' ? 1 : -1, e.altKey);
}, true);
let drag = null;
for (const c of [$('spec'), $('fall')]) {
  const at = (e) => { const r = c.getBoundingClientRect(); return (e.clientX - r.left) / r.width; };
  const named = (e) => {                                 // the name pointed at; a finger needs more room
    if (c !== $('spec')) return null;
    const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, more = e.pointerType === 'touch' ? 9 : 2;
    const off = ({text: [a, b, a2, b2]}) => Math.hypot(Math.max(a - x, 0, x - a2), Math.max(b - y, 0, y - b2));
    return spots.filter((s) => off(s) <= more).sort((a, b) => off(a) - off(b))[0] || null;
  };
  c.addEventListener('pointerdown', (e) => { if (!st.view || e.button) return; drag = {x: e.clientX, view: st.view, moved: false, w: c.clientWidth, name: named(e)}; c.setPointerCapture(e.pointerId); });
  c.addEventListener('pointermove', (e) => {
    if (!drag) { c.style.cursor = named(e) ? 'pointer' : ''; return; }
    const d = e.clientX - drag.x; if (Math.abs(d) > 4) drag.moved = true;
    if (drag.moved) { const [lo, hi] = drag.view; pan(lo - d / drag.w * (hi - lo) - st.view[0]); }
  });
  c.addEventListener('pointercancel', () => { drag = null; });
  c.addEventListener('pointerup', (e) => {
    const d = drag; drag = null; if (!d || d.moved || !st.view || !st.live) return;
    if (d.name) tuneName(d.name); else tuneAt(at(e), c.clientWidth);
  });
}
// A click on a name tunes to that signal: where it is known to be, else where a close look finds it
async function tuneName({m, f: seen}) {
  st.marked = null; drawList();
  if (m.tv) { tvWatch(+m.name.slice(3)); return; }
  const job = ++st.job, hand = st.hand, band = hf() ? 'hf' : 'vhf', ch = cur(), bin = avg.bin, f0 = m.exact || (bin < 1e3 ? seen : m.f);      // zoomed in: where it has drifted to
  const mode = planMode(f0, band) || (!m.exact && ch && ch.band === band ? ch.mode : 'am');
  const fine = /^(us|ls)b$/.test(mode) ? 100 : 1000, f = m.exact || Math.round(f0 / fine) * fine;
  if (!await go(f, mode, {listen: true, job, at: hand}) || m.exact) return;
  const reach = Math.round(Math.max(2.5e3, 0.75 * bin)), span = Math.max(band === 'hf' ? 20e3 : 100e3, 3 * reach);
  let q; try { q = await api('GET', `/api/zoom/find?near_hz=${Math.round(f0)}&reach_hz=${reach}&span_hz=${span}&radio=${radio()}`); } catch (e) { return; }
  if (q && job === st.job) { const to = settle(q, mode); if (Math.abs(to - f) >= 100) go(to, mode, {job, at: hand}); }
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
  const land = aimed || landing(e.clientY);
  if (s) { pick(s, land); return; }
  if (inWindow(f)) { const w = land || Math.max(2e6, Math.min(8e6, st.view ? st.view[1] - st.view[0] : 8e6)); setView(f - w / 2, f + w / 2); return; }
  st.marked = null;
  const mode = planMode(f, 'vhf'), sp = defaultStep(mode, f); go(Math.round(f / sp) * sp, mode, {listen: false, span: land || 8e6});           // only tuning moves the B210
});

// ------------------------------------------------------------------ sound
const audio = {ctx: null, gain: null, ws: null, next: 0};
$('vol').value = keep.get('vol', '0.7');
function startAudio() {
  const ch = cur(); if (!ch) return;
  dropAudio();
  if (!audio.ctx) { audio.ctx = new AudioContext(); audio.gain = audio.ctx.createGain(); audio.gain.connect(audio.ctx.destination); }
  audio.ctx.resume(); talk.stop(); tvPlay.mute(); loud(); audio.next = 0;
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
let talk = null;                                         // the transcript (transcript.js)
const loud = () => { if (audio.gain) audio.gain.gain.value = talk && talk.clip ? 0 : +$('vol').value; if (talk) $('tPlayer').volume = +$('vol').value; };
$('vol').addEventListener('input', () => { keep.set('vol', $('vol').value); loud(); });

// ------------------------------------------------------------------ TV
// A small picture beside the spectrum (sdrapp/tv.py; recording and finding stations are on the TV tab). It holds the B210
// until Stop, or until something is tuned that it can't cover.
const tvSay = (t) => { $('tvNote').textContent = t || ''; }, tvPlay = TvPlayer($('tvVideo'), tvSay, () => stopAudio());
const tv = {st: null, mine: false, busy: false, list: ''};           // mine: watched here, not on the TV tab
const tvOn = () => !!tv.st && ['tuning', 'searching', 'live'].includes(tv.st.state);
const tvName = (n) => { const l = ((tv.st || {}).names || {})[n] || [], p = l[0]; return `${n}${p ? ` · ${p.name}` : ''}`; };
const tvCan = (n) => { const s = tv.st.stations.find((x) => x.channel === n); return !s || s.kind === 'atsc1' || !!tv.st.names[n]; };
async function tvCall(path, body) { const r = await api('POST', '/api/tv' + path, body || {}); tv.st = r; drawTv(); }
function drawTv() {
  const s = tv.st;
  showPic(); if (!tvUsable()) return;
  const l = s.stations.filter((x) => x.kind === 'atsc1' && x.level_db >= 15).map((x) => x.channel), on = tvOn();
  if (on && !l.includes(s.channel)) l.push(s.channel); if (tv.pick && !l.includes(tv.pick)) l.push(tv.pick); l.sort((a, b) => a - b);
  const opts = l.map((n) => `<option value="${n}">${esc(tvName(n))}</option>`).join('') || '<option value="">No stations found yet</option>';
  if (opts !== tv.list && document.activeElement !== $('tvChan')) { const was = $('tvChan').value || keep.get('tv', '') || ([...s.stations].filter((x) => l.includes(x.channel)).sort((a, b) => b.level_db - a.level_db)[0] || {}).channel; $('tvChan').innerHTML = tv.list = opts; if (l.includes(+was)) $('tvChan').value = was; }
  if (on && tv.mine && document.activeElement !== $('tvChan')) $('tvChan').value = s.channel;
  const progs = on ? (s.programs || []).filter((p) => p.kind === 'tv') : [], po = progs.map((p) => `<option value="${p.program}"${p.program === s.program ? ' selected' : ''}>${esc(`${p.major != null ? `${p.major}.${p.minor}` : p.program} ${p.name || ''}`)}</option>`).join('');
  $('tvProg').hidden = progs.length < 2; if (document.activeElement !== $('tvProg') && $('tvProg').dataset.o !== po) { $('tvProg').innerHTML = po; $('tvProg').dataset.o = po; }
  $('tvGo').disabled = tv.busy || !l.length || s.state === 'scanning' || (on && tv.mine && +$('tvChan').value === s.channel); $('tvStop').disabled = tv.busy || !on;
  const live = s.state === 'live' && s.live;
  if (tv.mine && live) tvPlay.attach(); else tvPlay.detach();
  if (!on && !tv.busy) tv.mine = false;
  const t = tv.busy ? 'Tuning…' : !on ? (s.state === 'scanning' ? 'The TV tab is searching for stations' : !l.length ? 'Find stations on the TV tab first' : s.error || 'Off') : !tv.mine ? `${tvName(s.channel)} is on in the TV tab` : live ? '' : 'Locking on…';
  $('tvVideo').controls = !t; $('tvOver').hidden = !t; $('tvOver').textContent = t;
}
async function tvWatch(n) {
  if (!tv.st || tv.busy) return;
  if (!tvCan(n)) { note(`TV ${n} is probably ATSC 3.0, which can't be decoded here`, true); return; }
  if (tvOn() && tv.st.channel === n) { tv.mine = true; tvSay(''); $('tvVideo').muted = false; stopAudio(); drawTv(); return; }
  if (tv.st.recording && !confirm(`Channel ${tv.st.channel} is being recorded. Stop recording and go to channel ${n}?`)) { drawTv(); return; }
  if (st.surveying) { note('A survey is running', true); return; }
  tv.pick = n; tv.list = ''; tv.busy = tv.mine = true; tvSay(''); tvPlay.detach(); $('tvVideo').muted = false; if (st.on === 'vhf') stopAudio(); keep.set('tv', n);
  { const k = mapOf((TV.find(([, c]) => c === n) || [470e6])[0] + 3e6); if (k && k !== st.key) setRange(k, true); } $('tvChan').blur(); drawTv(); $('tvChan').value = n; $('pic').scrollIntoView({block: 'nearest'});
  try { const r = await api('POST', '/api/tv/start', {channel: n}); tv.st = r; } catch (e) { tv.mine = false; note('TV: ' + e.message, true); }
  tv.busy = false; drawTv(); tuner();
}
async function tvPoll() { if (tv.busy || !(shown() || tv.mine)) return; try { const r = await api('GET', '/api/tv'); if (!tv.busy) { tv.st = r; drawTv(); } } catch (e) { /* restarting */ } }
$('tvGo').addEventListener('click', () => { const n = +$('tvChan').value; if (n) tvWatch(n); });
$('tvChan').addEventListener('change', () => { $('tvChan').blur(); const n = +$('tvChan').value; keep.set('tv', n); if (tvOn() && tv.mine) tvWatch(n); else drawTv(); });
$('tvProg').addEventListener('change', async () => { $('tvProg').blur(); tvPlay.detach(); try { await tvCall('/program', {program: +$('tvProg').value}); } catch (e) { tvSay(e.message); } });
$('tvStop').addEventListener('click', async () => {
  if (tv.st.recording && !confirm(`Channel ${tv.st.channel} is being recorded. Stop it?`)) return;
  tv.busy = true; tvPlay.detach(); drawTv(); try { tv.st = await api('POST', '/api/tv/stop', {}); } catch (e) { note(e.message, true); } tv.busy = tv.mine = false; drawTv(); tuner();
});
setInterval(tvPoll, 1500);

// ------------------------------------------------------------------ the picture: the signal as dots, or TV
// One place. Dots: what is tuned, as P25 symbols or raw IQ (/ws/constellation, each radio's sdrapp/iqscope.py; constellation.js
// draws); a signal that is only looked at isn't measured: tune it. The view follows the band: TV on TV frequencies, P25 in the P25
// bands (channels there stand on a 6.25 kHz raster), Raw IQ elsewhere. P25 or Raw IQ picked outside the TV bands is kept for
// that kind of band; any other pick lasts until the kind changes. HF has Raw IQ only.
const P25_BANDS = [[769e6, 775e6], [851e6, 869e6]], inP25 = (f) => P25_BANDS.some(([a, b]) => f >= a && f <= b);
const con = {ws: null, radio: null, asked: null, plot: Constellation({idle: 'Click a signal on the spectrum to see it.'})};
const conTuned = () => { const b = hf() ? 'hf' : 'vhf', c = st.ch[b]; return st.on === b && c ? c : null; };
const conAt = () => { const c = conTuned(), v = st.view; return c && (!v || (c.freq_hz >= v[0] && c.freq_hz <= v[1])) ? c.freq_hz : v ? (v[0] + v[1]) / 2 : null; };
const tvStation = (f) => { const t = TV.find(([a]) => f >= a && f < a + 6e6), s = tv.st; return !!t && !!s && (!!s.names[t[1]] || s.stations.some((x) => x.channel === t[1] && x.kind === 'atsc1' && x.level_db >= 15)); };
const TALK = UHF_OPPS.filter((o) => o.id === 'uhf').flatMap(oppOn);         // two-way radio, part of it inside the TV band
const tvUsable = () => !!tv.st && !(window.REGION && !REGION.tv) && !(tv.st.missing || []).length, watching = () => tv.busy || (tvOn() && tv.mine);
const tvBand = (f) => tvStation(f) || (TV.some(([a]) => f >= a && f < a + 6e6) && !TALK.some(([a, b]) => f >= a * 1e6 && f < b * 1e6));
const picKind = () => { const f = conAt(); return watching() ? 'tv' : hf() ? 'hf' : f != null && tvUsable() && tvBand(f) ? 'tv' : f != null && inP25(f) ? 'p25' : 'other'; };
function picView() {
  const k = picKind(); if (con.pick && con.pick[0] !== k) con.pick = null;
  const v = watching() ? 'tv' : con.pick ? con.pick[1] : k === 'tv' ? 'tv' : k === 'hf' ? 'iq' : keep.get('con.' + k, k === 'p25' ? 'symbols' : 'iq');
  return v === 'tv' && !tvUsable() ? 'iq' : v;
}
function showPic() {
  const v = picView(); $('pic').hidden = false; $('tv').hidden = v !== 'tv'; $('con').hidden = v === 'tv';
  for (const b of $('conView').children) { const x = b.dataset.view; b.setAttribute('aria-pressed', x === v); b.hidden = x === 'tv' ? !tvUsable() || (hf() && !watching()) : x === 'symbols' && hf(); if (x !== 'tv') b.disabled = watching(); }
  const t = v === 'tv' && !tvOn() && TV.find(([a]) => conAt() >= a && conAt() < a + 6e6), n = t ? t[1] : null;       // the channel tuned, once
  if (n !== con.chan) { con.chan = n; if (n && [...$('tvChan').options].some((o) => +o.value === n)) $('tvChan').value = n; }
  return v === 'tv' ? null : v;
}
function conAsk(c, view) {                                 // what the feed is asked for a tuned channel
  const f = c.freq_hz, e = c.filter_hz && c.filter_hz.length ? c.filter_hz : bwEdges(c.mode, BW_DEFAULT[c.mode]) || [BW_DEFAULT[c.mode] / 2];
  if (hf()) return {hz: f, view: 'iq', edges: e.length === 2 ? e : [-e[0], e[0]]};          // only what is heard: one sideband for SSB
  return {hz: inP25(f) ? Math.round(f / 6250) * 6250 : f, view, ...(view === 'iq' ? {half: Math.max(...e.map(Math.abs))} : {})};
}
function drawCon() {
  const v = showPic(), c = v ? conTuned() : null, no = !!c && levelOnly(c.freq_hz), ask = c && !no && shown() ? conAsk(c, v) : null, key = ask && JSON.stringify(ask), radio = hf() ? 'rx888' : 'b210';
  if (v) con.plot.view(v);
  if (no && $('conWhy').textContent !== NO_PIC) con.plot.take(null, NO_PIC);
  if (con.ws && con.radio !== radio) { const w = con.ws; con.ws = con.asked = null; w.close(); }                    // the other radio's feed
  if (key === con.asked && (!key || con.ws)) return;
  if (key !== con.asked && !no) con.plot.take(null, key ? 'Listening…' : '');
  con.asked = key; con.ask = ask;
  if (!key) { const w = con.ws; con.ws = null; if (w) w.close(); return; }
  if (con.ws) { if (con.ws.readyState === 1) con.ws.send(key); return; }
  const ws = con.ws = new WebSocket(wsUrl('/ws/constellation?radio=' + radio)); con.radio = radio; let opened = false;
  ws.onopen = () => { opened = true; if (con.ws === ws && con.asked) ws.send(con.asked); };
  ws.onmessage = (e) => {
    const p = JSON.parse(e.data), a = con.ask; if (con.ws !== ws || !a || p.hz !== a.hz) return;
    if ((p.view || 'symbols') !== a.view) { if (!p.view) con.plot.take(null, 'Raw IQ needs the monitor restarted once.'); return; }       // an older backend
    if (!p.live) con.plot.take(null, radio === 'rx888' ? 'Outside what the RX888 receives.' : 'The B210 is elsewhere: tune here again.'); else if (p.points.length) con.plot.take({...p, width: a.edges ? wide(a.edges[1] - a.edges[0]) : a.half ? wide(2 * a.half) : ''});
  };
  ws.onclose = () => { if (con.ws !== ws) return; con.plot.take(null, opened ? 'Waiting for the receiver…' : 'No answer. If the monitor was updated while it ran, restart it.'); setTimeout(() => { if (con.ws === ws) con.ws = null; }, 3000); };
}
const NO_PIC = 'Private service: only its level is shown.';
$('conView').addEventListener('click', (e) => {
  const b = e.target.closest('button'), k = picKind(); if (!b || b.disabled) return;
  const v = b.dataset.view; if (v === 'tv' || k === 'tv') con.pick = [k, v]; else { con.pick = null; keep.set('con.' + k, v); }
  drawCon(); if (v === 'tv') drawTv();
});
setInterval(drawCon, 300);

// ------------------------------------------------------------------ surveying
// What to survey, MHz: the whole range, or a part of it, on the survey's own cells and with some room around it for the noise
// floor. Parts need a backend that lays them over the last survey (it says "parts"); an older one would forget the rest.
function surveyRange() {
  const r = hf() ? {lo: R().lo, hi: Math.min(R().hi, hfTop() / 1e6)} : R(), what = $('surveyPart').value, w = what === 'all' ? null : what === 'view' ? st.view && st.view.map((f) => f / 1e6) : st.opp && oppOn(st.opp).length ? [oppOn(st.opp)[0][0], oppOn(st.opp).at(-1)[1]] : null;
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
const setFocus = (body) => api('POST', '/api/voice/focus?radio=b210', body);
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
      before = await api('GET', '/api/voice/focus?radio=b210');
      await setFocus({focus: 'pause', owner: 'explore'});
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
  if (before && before.focus !== 'pause') { try { await setFocus({focus: before.focus, owner: before.owner, if_owner: 'explore'}); } catch (e) { note(e.message, true); } }
  if (k !== 'hf') await tuner();
  st.surveying = null; $('survey').textContent = 'Survey'; $('survey').disabled = false; for (const b of $('ranges').children) b.disabled = false;
  overlay(); await loadSurvey(); mapNote(); drawSurveyChoice();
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

// ------------------------------------------------------------------ ranges, status, start
function setRange(k, tuning) {
  if (st.surveying && k !== st.key) return;
  const other = !st.key || (k === 'hf') !== (st.key === 'hf');
  if (other || k !== st.key) st.opp = null;
  st.key = k; keep.set('range', k); drawOpps(); if (!tuning) { st.job++; st.marked = null; }
  for (const b of $('ranges').children) b.setAttribute('aria-pressed', String(b.dataset.k === k));
  if (other) { rows.length = 0; st.now = avg = held = null; st.view = null; st.live = false; closeZoom(); closePanels(); if (shown()) { openZoom(); openPanels(); } }
  drawEven(); $('surveySecs').value = keep.get('secs.' + radio(), hf() ? '3' : '1.5');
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
function drawEven() { $('even').hidden = !hf(); $('even').setAttribute('aria-pressed', String(evenOn)); }
$('even').addEventListener('click', () => { evenOn = !evenOn; keep.set('even', evenOn ? '1' : '0'); rows.length = 0; st.now = avg = held = null; heldN = 0; drawEven(); redraw(true); });
$('theme').append(specTheme.button()); specTheme.onChange(() => { redraw(true); drawMap(); });

const shown = () => $('fall').clientWidth > 0 && !document.hidden;           // another tab of the shell: no feeds, the sound goes on
function rangeChanged(was) {                              // another HF range was picked in Settings: ask the feeds for what there is now
  if (!hf()) return;
  closePanels(); if (shown()) openPanels();
  if (st.view) { if (st.view[1] - st.view[0] > was * 0.98) setView(0, hfTop()); else setView(...st.view); }
  overlay(); drawMap();
}
function openStatus() {
  const ws = new WebSocket(wsUrl('/both/ws/status'));
  ws.onmessage = (e) => {
    const s = JSON.parse(e.data), top = hfTop(); st.info = s; st.radios = s.radios; if (hfTop() !== top) rangeChanged(top);
    const settled = Date.now() - (st.tuned || 0) > 2500;                       // its channels are read once a second
    if (settled) for (const b of ['hf', 'vhf']) {
      const mine = st.ch[b] && s.channels.find((c) => c.ssrc === st.ch[b].ssrc);
      if (mine) st.ch[b] = mine;
      else if (st.ch[b] && s.radios[b].ok) { const was = st.ch[b]; st.ch[b] = null; if (st.on === b && st.listening) go(was.freq_hz, was.mode, {listen: true, auto: true}); }     // the radio restarted
    }
    if (s.vhf.center_hz && s.vhf.center_hz !== st.center) tuner();              // someone moved it, or this is old news
    const ch = cur(), p = ch && ch.power_db;
    $('lvl').style.width = p == null ? 0 : clamp((p + 130) / 90 * 100, 0, 100) + '%';
    $('lvlText').textContent = p == null ? '—' : `${p.toFixed(0)} dB · SNR ${ch.snr_db == null ? '—' : ch.snr_db.toFixed(0) + ' dB'}` + (ch.parked ? ' · tuner is elsewhere' : '');
    drawTop();
  };
  ws.onclose = () => { $('radio').textContent = 'Disconnected; trying again…'; setTimeout(openStatus, 1500); };
}
talk = Transcript({page: 'explore', radios: ['rx888', 'b210'], shown, note, onClip: loud, volume: () => +$('vol').value,
  now: () => { const ch = cur(); return st.listening && ch ? {ssrc: ch.ssrc, radio: ch.band === 'hf' ? 'rx888' : 'b210'} : null; }, name: (f, mode) => `${mhz(f)} ${String(mode || '').toUpperCase()}`});
setInterval(() => {
  if (!st.key) return;
  if (!shown()) { if (zws) closeZoom(); if (pws) closePanels(); return; }
  if (!zws) openZoom(); if (!pws) openPanels();
  liveTags();
}, 700);
setInterval(() => { if (st.key && shown()) drawMap(); }, 175);        // the panels feed brings about 6 pictures a second
setInterval(mapNote, 5000);
new ResizeObserver(() => { if (st.key) { redraw(true); drawMap(); } }).observe($('fallBox'));

// One action from a key or the dial (controller.js in the tab shell), and a line for its display
const cycle = (sel, d) => { const i = clamp(sel.selectedIndex + d, 0, sel.options.length - 1); if (i !== sel.selectedIndex) { sel.selectedIndex = i; sel.dispatchEvent(new Event('change')); } return sel.selectedOptions[0].text; };
window.rxControl = (a) => {
  // From another tab a dial must not take the B210 away from what that tab is hearing: only tuning in this one moves it
  const v = st.ch.vhf, near = v && st.center && Math.abs(v.freq_hz - st.center) < st.half - 1e6;
  if (!shown() && !(st.listening && st.on === 'vhf') && (st.on ? st.on === 'vhf' : !hf()) && (/^chan_/.test(a) || (/^(tune_|listen)/.test(a) && !near))) return 'Open Explore to move the B210';
  const say = () => { const ch = cur(); return ch ? `${mhz(ch.freq_hz)} MHz ${ch.mode.toUpperCase()}` : 'nothing tuned yet'; };
  if (/^tune_/.test(a) && Date.now() - swipe.at < 500) return say();        // fingers on the spectrum, not the dial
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
  openStatus();
})();
