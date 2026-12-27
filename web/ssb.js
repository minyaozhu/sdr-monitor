// SPDX-License-Identifier: GPL-3.0-or-later
// The SSB tab: Explore for the amateur voice bands (and the listed channels of aviation, the military and the coast guard). All of them side by side in one spectrum + waterfall, live from the
// RX888, which hears them all at once; every second a scan of the last 10 s lists who is talking.
//   /ws/panels    one feed per band      /api/ssb/channels  the bands and the listed channels
//   /api/broadcast/sw/now         whose broadcast an AM carrier is, by the schedule
//   /api/channels, /ws/audio     the channel being heard, this page's own      transcript.js   what was said on it
// The scan is done here on the feeds the page has anyway: it holds up no other tab's scan (one at a time in sdrapp/jobs.py).
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
// (its settings keep the name they had when the tab was SSB-New)
const keep = {get: (k, d) => { try { return localStorage.getItem('ssbnew.' + k) ?? d; } catch (e) { return d; } },
  set: (k, v) => { try { localStorage.setItem('ssbnew.' + k, v); } catch (e) { /* private window */ } }};
const api = async (method, path, body) => {
  const r = await fetch(path, {method, headers: body ? {'Content-Type': 'application/json'} : {}, body: body ? JSON.stringify(body) : undefined});
  if (!r.ok) throw Object.assign(new Error((await r.json().catch(() => ({}))).detail || r.statusText), {status: r.status});
  return r.json();
};
const wsUrl = (p) => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + p;
const khz = (f) => (f / 1e3).toLocaleString('en-US', {minimumFractionDigits: 1, maximumFractionDigits: 2});
const T = () => specTheme.t();

const SCAN_MS = 1000, HEAR_MS = 10000, CELL = 250, MIN_DB = 8;   // the scan: every second, over the last 10 s, in 250 Hz cells, this far above the band's floor
const KEEP_MS = 120000;                                  // a signal not heard for this long leaves the list
const TOP = 25, B = 20;                  // TOP: the bands' row, B: the frequencies' row, px
const st = {group: 'ham', data: null, heard: new Map(), bands: [], chans: [], view: null, total: 0, sigs: [], ch: null, tuned: null, listening: false, job: 0};
let noteTimer = null;
function note(text, bad) {
  $('note').textContent = text; $('note').style.color = bad ? 'var(--bad)' : 'var(--accent)';
  clearTimeout(noteTimer); noteTimer = setTimeout(() => { $('note').textContent = ''; }, 8000);
}

// ------------------------------------------------------------------ the bands, end to end
// u: a place on the joined axis. A band takes its own width in Hz, a narrow one at least 110 kHz so it can be read.
// The other groups are channels: each a strip of 30 kHz around its voice, enough to tell a voice from the noise beside it.
const GROUPS = {ham: 'Amateur', air: 'Aviation', mil: 'Military', marine: 'Marine'};
const byChannel = () => st.group !== 'ham';
function layBands() {
  const l = byChannel() ? layStrips() : layHam(st.data); l.sort((a, b) => a.lo - b.lo);
  let u = 0;
  for (const b of l) { b.u = u; b.w = b.strip ? b.hi - b.lo : Math.max(110e3, b.hi - b.lo); u += b.w; }
  st.bands = l; st.total = u; st.view = [0, u];
}
const inGroup = (g) => st.data.channels.filter((c) => c.group === g && c.reachable && c.freq_hz < 30e6);
function layStrips() {
  st.chans = inGroup(st.group).sort((a, b) => a.freq_hz - b.freq_hz);
  return st.chans.map((c) => { const usb = c.mode !== 'lsb', mid = c.freq_hz + (usb ? 1500 : -1500); return {name: khz(c.freq_hz).replace(/\.0$/, ''), title: c.name, strip: true, lo: mid - 15e3, hi: mid + 15e3, mode: c.mode, only: [c.freq_hz]}; });
}
function setGroup(g) {                                   // what is being heard goes on
  st.group = g; keep.set('group', g); close();
  st.sigs = []; st.scanned = 0; rows.length = 0; names = []; overBand = null;
  layBands(); drawGroups(); drawZooms(); drawRx(); drawList(); draw(true);
}
function drawGroups() {
  $('groups').innerHTML = Object.entries(GROUPS).filter(([g]) => inGroup(g).length).map(([g, name]) => `<button data-g="${g}" aria-pressed="${g === st.group}">${name}</button>`).join('');
}
$('groups').addEventListener('click', (e) => { const g = e.target.dataset.g; if (g && g !== st.group) setGroup(g); });
function layHam(d) {
  const l = d.ham_bands.filter((b) => b.lo_hz != null).map((b) => ({name: b.label.replace(/ \/.*(?= m)/, ''), lo: b.lo_hz, hi: b.hi_hz, mode: b.mode}));
  st.chans = inGroup('ham');
  const sixty = st.chans.filter((c) => c.freq_hz > 5.3e6 && c.freq_hz < 5.42e6);          // US: five channels rather than a band
  if (sixty.length && !l.some((b) => b.lo > 5.2e6 && b.hi < 5.5e6)) l.push({name: '60 m', lo: 5.325e6, hi: 5.41e6, mode: 'usb', only: sixty.map((c) => c.freq_hz)});
  return l;
}
const U = (b, f) => b.u + (f - b.lo) / (b.hi - b.lo) * b.w;
const F = (b, u) => b.lo + (u - b.u) / b.w * (b.hi - b.lo);
const bandAt = (u) => st.bands.find((b) => u < b.u + b.w) || st.bands.at(-1);
const bandOf = (f) => st.bands.filter((b) => f >= b.lo - 3e3 && f <= b.hi + 3e3).sort((a, b) => Math.abs(a.lo + a.hi - 2 * f) - Math.abs(b.lo + b.hi - 2 * f))[0];      // strips can overlap: the nearest
const X = (u, w) => (u - st.view[0]) / (st.view[1] - st.view[0]) * w;
const alone = () => st.bands.find((b) => Math.abs(b.u - st.view[0]) < 1 && Math.abs(b.u + b.w - st.view[1]) < 1);
function setView(a, b) {
  const span = clamp(b - a, 15e3, st.total); a = clamp((a + b - span) / 2, 0, st.total - span);
  st.view = [a, a + span]; drawZooms(); draw(true);
}
const showBand = (b) => (b && alone() !== b ? setView(b.u, b.u + b.w) : setView(0, st.total));

// ------------------------------------------------------------------ the feeds
let ws = null, feeds = new Map();                        // feeds: id -> the bands in it
const pct = (a, q) => { const s = Float32Array.from(a).sort(); return s[Math.floor(s.length * q)]; };
// A band has a feed of its own; strips near each other share one of up to 120 kHz: every feed costs radiod commands, and those are limited
function feedRanges() {
  const out = [];
  for (const b of st.bands) { const r = out.at(-1); if (b.strip && r && r.strip && b.hi - r.lo <= 120e3) { r.hi = Math.max(r.hi, b.hi); r.bands.push(b); } else out.push({lo: b.lo, hi: b.hi, strip: b.strip, bands: [b]}); }
  for (const r of out) if (r.strip) { const pad = Math.max(0, (90e3 - (r.hi - r.lo)) / 2); r.lo -= pad; r.hi += pad; }
  return out;
}
function open() {
  const want = feedRanges(), w = ws = new WebSocket(wsUrl('/ws/panels')); w.binaryType = 'arraybuffer'; feeds = new Map();
  w.onopen = () => w.send(JSON.stringify({ranges: want.map((r) => [r.lo, r.hi]), vhf: false}));
  w.onmessage = (e) => {
    if (typeof e.data === 'string') {
      for (const f of JSON.parse(e.data).feeds || []) feeds.set(f.id, (want.find((r) => r.lo === f.lo && r.hi === f.hi) || {}).bands);
      return;
    }
    const v = new DataView(e.data), to = feeds.get(v.getUint32(0, true)); if (!to || Date.now() / 1000 - v.getFloat64(20, true) > 3) return;      // the B210's, or a remembered picture
    const first = v.getFloat64(4, true), bin = v.getFloat32(12, true), db = new Float32Array(e.data.slice(28));
    for (const b of to) { const i = b.strip ? Math.max(0, Math.floor((b.lo - first) / bin)) : 0; take(b, first + i * bin, bin, b.strip ? db.slice(i, Math.ceil((b.hi - first) / bin) + 1) : db); }
  };
  w.onclose = () => { if (ws !== w) return; ws = null; setTimeout(() => { if (!ws && shown()) open(); }, 1500); };
}
function close() { const w = ws; ws = null; if (w) w.close(); for (const b of st.bands) { b.now = null; b.parts = []; } began = 0; }
function take(b, first, bin, raw) {
  const fl = pct(raw, 0.3); b.floor = b.floor == null || !b.now ? fl : b.floor + (Math.abs(fl - b.floor) > 3 ? 1 : 0.1) * (fl - b.floor);        // a jump (a feed just opened) at once
  const db = raw.map((x) => x - b.floor);
  if (!b.now) b.since = Date.now();
  b.first = first; b.bin = bin; b.now = db; b.at = Date.now();
  if (!b.avg || b.avg.length !== db.length) b.avg = Float32Array.from(db); else for (let i = 0; i < db.length; i++) b.avg[i] += 0.3 * (db[i] - b.avg[i]);
  b.held = b.held && b.held.length === db.length ? b.held.map((x, i) => Math.max(x, db[i])) : db;
  if (Date.now() - b.since < 3000) return;               // a feed just opened: its levels still settle, and a steady carrier would pass for talk
  // for the scan: the mean power of each cell, and how much it comes and goes
  const n = Math.floor((b.hi - b.lo) / CELL);
  const now = Date.now(); let q = b.parts && b.parts.at(-1);              // in parts of a second, the last 10 s of them kept
  if (!q || now - q.t >= 1000) { q = {t: now, n: 0, frames: [], sum: new Float64Array(n), log: new Float64Array(n), sq: new Float64Array(n), fine: new Float64Array(raw.length)}; b.parts = [...(b.parts || []).filter((x) => now - x.t < HEAR_MS), q]; }
  const cells = new Float32Array(n); cells.raw = raw; cells.first = first; cells.bin = bin; q.frames.push(cells);
  for (let c = 0; c < n; c++) {
    const i = Math.max(0, Math.round((b.lo + c * CELL - first) / bin)), j = Math.min(raw.length, Math.max(i + 1, Math.round((b.lo + (c + 1) * CELL - first) / bin)));
    let p = 0; for (let k = i; k < j; k++) p += 10 ** (raw[k] / 10);
    p /= Math.max(1, j - i); const l = 10 * Math.log10(p + 1e-30); cells[c] = p; q.sum[c] += p; q.log[c] += l; q.sq[c] += l * l;
  }
  if (q.fine.length === raw.length) for (let i = 0; i < raw.length; i++) q.fine[i] += 10 ** (raw[i] / 10);
  q.n++;
}

// ------------------------------------------------------------------ the scan
// As sdrapp/jobs.py's phone search (local maxima at least 3 kHz apart, FT8 / FT4 / JS8 places left out), over 10 s. Talk
// comes and goes by many dB in that time; what doesn't, or is too wide for a voice, is steady noise (a carrier, something in the house).
const DIGITAL = [1.84e6, 1.842e6, 3.573e6, 3.575e6, 3.578e6, 5.357e6, 7.0475e6, 7.074e6, 7.078e6, 14.074e6, 14.078e6, 14.08e6, 18.1e6, 18.104e6, 21.074e6, 21.078e6,
  21.14e6, 24.915e6, 24.919e6, 24.922e6, 28.074e6, 28.078e6, 28.18e6];
let began = 0;                                           // when the last scan began
function startScan() {
  if (!ready()) return;
  began = Date.now(); for (const b of st.bands) scanBand(b);
  st.sigs = st.sigs.filter((s) => Date.now() - s.at < KEEP_MS); st.scanned = Date.now();
  for (const s of st.sigs) if (s.fixed && s.mode !== 'am' && !s.tone) st.heard.set(s.dial, s.at);
  drawList(); placeNames(); drawSpec();
}
const ready = () => st.bands.some((b) => b.now && b.parts && b.parts.length > 3);          // some seconds, to tell talk from a steady tone
const isOn = (s) => s.at === s.band.scanned;
// Weaker voices: spread over 2.5 kHz they make no tall peak, but that whole width falls to the noise and comes back, several
// times in 10 s. What is always there, or only drifts, doesn't. Each picture is taken against its own middle level, so
// crashes of static over the whole band cancel out.
// A hump of interference wanders too, but is wider than a voice: as strong 3 kHz to the side.
// Two people 2 kHz apart fill that width together, but pause at different times: narrower places that rise and fall apart are two voices.
const APART = 0.3, PART = 3, PAIR_DB = 8, PAIR_UNDER = 9;       // correlation: above it, one voice; cells; dB: the weaker one, at least, and at most so far under the other (a voice's own upper part is weak)
const corr = (a, b) => { const n = a.length, m = (x) => x.reduce((p, q) => p + q, 0) / n, A = m(a), B = m(b); let ab = 0, aa = 0, bb = 0; for (let i = 0; i < n; i++) { const x = a[i] - A, y = b[i] - B; ab += x * y; aa += x * x; bb += y * y; } return ab / Math.sqrt(aa * bb + 1e-12); };
const levels = (v) => { const l = Float32Array.from(v).sort(); return [l[Math.floor(l.length * 0.1)], l[Math.floor(l.length * 0.95)]]; };
const loudStill = (v, low, high, fr) => [fr.filter((x, t) => v[t] > low + 0.6 * (high - low)), fr.filter((x, t) => v[t] < low + 0.3 * (high - low))];
// The dial, more finely than the cells: in the feed's own bins, where what rises with the voice ends on the carrier's side.
// (EDGE of its highest is some 300 Hz from the carrier; wide bins blur that outwards.)
const EDGE = 0.15, EDGE_OFF = (bin) => 340 - 1.7 * bin;
function edgeOf(loud, still, f, usb, noise) {           // noise: a level to rise from, for talk without a pause
  if (loud.length < 4 || (!still.length && !noise)) return null;
  const {first, bin, raw} = loud[0], same = (c) => c.raw.length === raw.length && c.first === first, l = loud.filter(same), s = still.filter(same); if (!s.length && !noise) return null;
  const pow = (g, i) => g.reduce((a, c) => a + 10 ** (c.raw[i] / 10), 0) / g.length, d = usb ? -1 : 1, at = Math.round((f - first) / bin), n = Math.ceil(2700 / bin), v = [];
  const rise = (i) => (i < 0 || i >= raw.length ? 0 : Math.max(0, pow(l, i) / (noise || pow(s, i)) - 1)), w = Math.max(1, Math.round(100 / bin));
  const r = Array.from({length: n + 5}, (x, j) => rise(at + d * (j - 2)));
  r.forEach((x, i) => { const g = r.slice(Math.max(0, i - w), i + w + 1); v.push(g.reduce((a, y) => a + y, 0) / g.length); });
  const lim = EDGE * Math.max(...v.slice(0, Math.ceil(600 / bin) + 3)); let e = 2; if (!(v[2] > lim)) return null;
  for (let j = 2, gap = 0; j < v.length && gap <= 400 / bin; j++) if (v[j] > lim) { e = j; gap = 0; } else gap++;
  return e >= v.length - 1 ? null : first + (at + d * (e - 2 + (v[e] - lim) / (v[e] - v[e + 1]))) * bin + d * EDGE_OFF(bin);
}
// Both talking without a pause: together they are wider than one voice, with a top and an edge each.
function pairWide(b, fr, f, noise) {
  const {first, bin, raw} = fr.at(-1), usb = b.mode === 'usb', l = fr.filter((c) => c.raw.length === raw.length && c.first === first), a = Math.max(0, Math.round((f - 4500 - first) / bin)), z = Math.min(raw.length - 1, Math.round((f + 4500 - first) / bin));
  const p = [], w = Math.max(1, Math.round(125 / bin)); for (let i = a; i <= z; i++) p.push(l.reduce((x, c) => x + 10 ** (c.raw[i] / 10), 0) / l.length / noise);
  const v = p.map((x, i) => { const g = p.slice(Math.max(0, i - w), i + w + 1); return 10 * Math.log10(g.reduce((x, y) => x + y, 0) / g.length); }), near = Math.round(700 / bin), tops = [];
  v.forEach((x, i) => { if (x >= PAIR_DB && !v.slice(Math.max(0, i - near), i + near + 1).some((y) => y > x)) tops.push({f: first + (a + i) * bin, db: x}); });
  for (const t of tops) t.dial = edgeOf(l, [], t.f, usb, noise);
  const good = tops.filter((t) => t.dial != null).sort((x, y) => y.db - x.db), one = good[0]; if (!one || Math.abs(one.f - f) > 3500) return null;
  const two = good.find((t) => { const d = Math.abs(t.dial - one.dial); return d >= 1400 && d <= 3000 && t.db >= one.db - PAIR_UNDER; }); if (!two) return null;
  const far = usb ? Math.min(one.dial, two.dial) + 3300 : Math.max(one.dial, two.dial) - 3300, g = v.filter((x, i) => { const d = (first + (a + i) * bin - far) * (usb ? 1 : -1); return d >= 0 && d <= 700; });
  return g.length && pct(g, 0.5) >= WIDE_DB ? [one, two] : null;       // sound that far from the first one's carrier isn't its own
}
const WIDE_DB = 5;
function pair(b, fr, c0, c1, need) {                     // the two voices in the cells c0 to c1, or null
  const usb = b.mode === 'usb', l = [];
  for (let c = Math.max(2, c0); c <= Math.min(fr[0].length - PART - 2, c1); c++) { const v = fr.map((f) => 10 * Math.log10(f[c] + f[c + 1] + f[c + 2] + 1e-30) - f.mid), [low, high] = levels(v); l.push({c, v, low, high}); }
  const good = l.filter((x) => x.high - x.low >= VOICE_SPREAD + 2 && x.low < VOICE_LOW + 2 && x.high >= need && !l.some((y) => Math.abs(y.c - x.c) <= 2 && y.high > x.high)).sort((x, y) => y.high - x.high);
  for (const x of good) { x.f = b.lo + (x.c + PART / 2) * CELL; x.dial = edgeOf(...loudStill(x.v, x.low, x.high, fr), x.f, usb); }
  const one = good.find((x) => x.dial != null), two = one && good.find((x) => x.dial != null && Math.abs(x.dial - one.dial) >= 1400 && Math.abs(x.dial - one.dial) <= 3500 && x.high >= Math.max(PAIR_DB, one.high - PAIR_UNDER) && corr(x.v, one.v) < APART);
  return two ? [one, two].map((x) => ({f: x.f, dial: x.dial, sure: true, db: x.high, width: VW * CELL, vary: x.high - x.low})) : null;
}
const VW = 10, VOICE_TOP = 3.5, VOICE_LOW = 1.5, VOICE_SPREAD = 3, VOICE_OVER = 2.2, WIDE = 0.6;   // VW: cells; dB: its loud moments, its quiet ones, between the two, over the band's other loud moments
function voices(b) {
  const fr = (b.parts || []).flatMap((q) => q.frames); if (fr.length < 15) return [];
  const n = fr[0].length, m = Math.floor((n - VW) / 2) + 1, by = Array.from({length: m}, () => new Float32Array(fr.length));
  fr.forEach((c, t) => {
    const v = new Float32Array(m); let sum = 0; for (let i = 0; i < VW; i++) sum += c[i];
    for (let k = 0; k < m; k++) { v[k] = 10 * Math.log10(Math.max(sum, 1e-30)); for (let i = 2 * k; i < 2 * k + 2; i++) sum += (c[i + VW] || 0) - c[i]; }
    const mid = c.mid = pct(v, 0.4); for (let k = 0; k < m; k++) by[k][t] = v[k] - mid;
  });
  const q = by.map((v) => { const l = Float32Array.from(v).sort(); return [l[Math.floor(l.length * 0.1)], l[Math.floor(l.length * 0.95)]]; }), out = [], usual = pct(q.map((x) => x[1]), 0.5);
  for (let k = 0; k < m; k++) {
    const [low, high] = q[k]; if (high < Math.max(VOICE_TOP, usual + VOICE_OVER) || low > VOICE_LOW || high - low < VOICE_SPREAD) continue;
    let top = true; for (let j = Math.max(0, k - 6); j <= Math.min(m - 1, k + 6) && top; j++) if (q[j][1] > high || (q[j][1] === high && j < k)) top = false;
    if (!top) continue;
    const two = pair(b, fr, 2 * k - 8, 2 * k + VW + 6, Math.max(VOICE_TOP, usual + VOICE_OVER)); if (two) { out.push(...two.filter((x) => !out.some((o) => Math.abs(o.dial - x.dial) < 1400))); continue; }
    if (Math.max(k >= 6 ? q[k - 6][1] : 0, k + 6 < m ? q[k + 6][1] : 0) > WIDE * high) continue;
    // which cells rise with it: the edge on the carrier's side gives the dial
    const [loud, still] = loudStill(by[k], low, high, fr), rise = [];
    if (loud.length < 4 || !still.length) continue;
    const mean = (l, c) => l.reduce((a, x) => a + x[c], 0) / l.length, c0 = Math.max(0, 2 * k - 6), c1 = Math.min(n - 1, 2 * k + VW + 5);
    for (let c = c0; c <= c1; c++) rise.push(Math.max(0, mean(loud, c) / mean(still, c) - 1));
    const most = Math.max(...rise), at = rise.indexOf(most), usb = b.mode === 'usb'; let e = at;
    if (c0 + at < 2 || c0 + at > n - 3) continue;        // on the band's edge: something outside it
    for (let j = at, gap = 0; j >= 0 && j < rise.length && gap < 2; j += usb ? -1 : 1) if (rise[j] > most * 0.2) { e = j; gap = 0; } else gap++;
    const f = b.lo + (c0 + at + 0.5) * CELL, fine = edgeOf(loud, still, f, usb), dial = fine ?? b.lo + (c0 + e + (usb ? 0 : 1)) * CELL + (usb ? -200 : 200);
    out.push({f, dial, sure: fine != null, db: high, width: VW * CELL, vary: high - low});
  }
  return out;
}
// AM (broadcasts share 40 m and 75 m with the amateurs, and some amateurs use it): a carrier, one sharp line where a voice or a hump of noise is broad.
// On the broadcasters' 5 kHz raster that is enough. Elsewhere it may be a spur, so the sound must show too: the same on both sides, rising and falling together.
const AM_SHARP = 12, AM_SIDE = 1.2, AM_MIRROR = 0.45;    // dB over what is 300-900 Hz beside it, dB of sound over the band's middle, correlation of the two sides
const SW = [[3.9e6, 4e6], [7.2e6, 7.45e6]];              // broadcast bands that amateur bands overlap
let sw = [];                                             // what is scheduled now
const loadSw = async () => { try { sw = (await api('GET', '/api/broadcast/sw/now')).now; } catch (e) { /* no names then */ } };
const station = (f) => [...new Set(sw.filter((x) => Math.abs(x.khz * 1e3 - f) < 300).map((x) => x.station))].join(' / ');
function carriers(b, now) {
  const ps = (b.parts || []).filter((q) => q.fine.length === b.now.length), fr = ps.flatMap((q) => q.frames), out = []; if (b.strip || fr.length < 5) return out;
  const n = b.now.length, sum = new Float64Array(n); for (const q of ps) for (let i = 0; i < n; i++) sum[i] += q.fine[i];
  const db = Array.from(sum, (p) => 10 * Math.log10(p / fr.length + 1e-30)), floor = pct(db, 0.3), at = (hz) => Math.round(hz / b.bin), k = at(1000);
  let mid = null;                                        // each picture's middle level: static over the whole band is on both sides of everything
  for (let i = k; i < n - k; i++) {
    const v = db[i] - floor, f0 = b.first + i * b.bin; if (v < MIN_DB - 3 || f0 < b.lo || f0 > b.hi) continue;
    let top = true; for (let j = i - k; j <= i + k && top; j++) if (db[j] > db[i] || (db[j] === db[i] && j < i)) top = false;
    if (!top) continue;
    const was = st.sigs.some((s) => s.mode === 'am' && s.band === b && now - s.at < 30000 && Math.abs(s.f - f0) < 300), less = was ? 3 : 0;
    if (v < MIN_DB - less || db[i] - pct([...db.slice(i - at(900), i - at(300) + 1), ...db.slice(i + at(300), i + at(900) + 1)], 0.5) < AM_SHARP - less) continue;
    // between two bins by their heights, for the frequency
    const l = db[i - 1], r = db[i + 1], f = f0 + clamp((l - r) / (2 * (l - 2 * db[i] + r) || 1), -0.5, 0.5) * b.bin;
    mid ||= fr.map((c) => pct(c, 0.5));
    const c0 = Math.floor((f - b.lo) / CELL), side = (d) => fr.map((c, t) => { let p = 0; for (let j = 2; j <= 10; j++) p += c[c0 + d * j] || 0; return 10 * Math.log10(p / 9 / mid[t] + 1e-3); });
    const L = side(-1), R = side(1), avg = (a) => a.reduce((x, y) => x + y, 0) / a.length, mL = avg(L), mR = avg(R), dev = (a, m) => Math.sqrt(avg(a.map((x) => (x - m) ** 2)));
    const sound = fr.length >= 15 && Math.min(mL, mR) > AM_SIDE - less / 3 && avg(L.map((x, t) => (x - mL) * (R[t] - mR))) / (dev(L, mL) * dev(R, mR) + 1e-9) > AM_MIRROR - less / 20;
    const raster = Math.round(f / 5e3) * 5e3, cast = Math.abs(f - raster) < Math.max(60, b.bin * 0.6) && SW.some(([lo, hi]) => f >= lo - 50 && f <= hi + 50);
    if (cast || sound) out.push({f, dial: cast ? raster : Math.round(f / 100) * 100, fixed: true, sound, mode: 'am', band: b, db: v, width: 10e3, vary: 0, tone: false, title: cast ? station(raster) : '', at: now});
  }
  return out;
}
// Two found this near each other are one voice. Where the dial is known well, two people 2 kHz apart are two.
const HALF = 170;                                        // Hz from the half
const near = (a, b, da = a.dial, db = b.dial) => Math.abs(da - db) < (a.sure && b.sure ? 1400 : 2500);
const alike = (a, b) => (a.mode === 'am') === (b.mode === 'am');          // a voice may sit right beside a weak carrier
function shownDial(h, was) {
  const old = was && !was.fixed && was.dial, half = h.n >= 5 && Math.abs(h.raw - Math.floor(h.raw / 1e3) * 1e3 - 500) < HALF;
  if (old && Math.abs(h.raw - old) < (old % 1e3 ? 330 : half ? 0 : 700)) return old;
  return half ? Math.floor(h.raw / 1e3) * 1e3 + 500 : Math.round(h.raw / 1e3) * 1e3;
}
function scanBand(b) {
  const now = b.scanned = Date.now(), heard = [];
  for (const v of voices(b)) {
    if (!b.only && DIGITAL.some((d) => v.f >= d - 200 && v.f <= d + 3200)) continue;
    const listed = st.chans.find((x) => (!b.only || b.only.includes(x.freq_hz)) && Math.abs(x.freq_hz - v.dial) <= (b.only ? 1500 : 700)); if (b.only && !listed) continue;
    heard.push({...v, dial: listed ? listed.freq_hz : v.dial, fixed: !!listed, mode: b.mode, band: b, tone: false, title: listed ? listed.name : '', at: now});
  }
  const spoken = heard.length; let frames = null;
  const all = {n: 0, sum: null, log: null, sq: null};
  for (const q of b.parts || []) { all.n += q.n; for (const k of ['sum', 'log', 'sq']) { if (!all[k]) all[k] = Float64Array.from(q[k]); else for (let c = 0; c < q[k].length; c++) all[k][c] += q[k][c]; } }
  if (all.n >= 5) {
    const n = all.sum.length, db = Array.from(all.sum, (p) => 10 * Math.log10(p / all.n + 1e-30)), floor = pct(db, 0.3), k = Math.round(3000 / CELL);
    const sd = (c) => Math.sqrt(Math.max(0, all.sq[c] / all.n - (all.log[c] / all.n) ** 2));
    for (let c = 0; c < n; c++) {
      const v = db[c] - floor; if (v < MIN_DB) continue;
      let top = true; for (let j = Math.max(0, c - k); j <= Math.min(n - 1, c + k) && top; j++) if (db[j] > db[c] || (db[j] === db[c] && j < c)) top = false;
      const f = b.lo + (c + 0.5) * CELL;
      if (!top || (!b.only && DIGITAL.some((d) => f >= d - 200 && f <= d + 3200))) continue;
      let lo = c, hi = c; const on = (j) => db[j] - floor > Math.max(4, v - 18);
      for (let j = c - 1, gap = 0; j >= Math.max(0, c - k) && gap < 3; j--) if (on(j)) { lo = j; gap = 0; } else gap++;
      for (let j = c + 1, gap = 0; j <= Math.min(n - 1, c + k) && gap < 3; j++) if (on(j)) { hi = j; gap = 0; } else gap++;
      const width = (hi - lo + 1) * CELL, vary = sd(c), usb = b.mode === 'usb';
      let dial = width >= 1200 && width <= 3500 ? (usb ? b.lo + lo * CELL - 250 : b.lo + (hi + 1) * CELL + 250) : f + (usb ? -600 : 600);
      const tone = vary < 2.5 || (width > 4500 && vary < 4), fine = tone || b.only || width < 1200 || width > 3500 ? null : edgeOf(frames ||= b.parts.flatMap((q) => q.frames), [], f, usb, 10 ** (floor / 10)); if (fine != null) dial = fine;
      const listed = st.chans.find((x) => (!b.only || b.only.includes(x.freq_hz)) && f - x.freq_hz > (usb ? 0 : -3e3) && f - x.freq_hz < (usb ? 3e3 : 0));
      if (b.only) { if (!listed) continue; dial = listed.freq_hz; }
      if (heard.slice(0, spoken).some((h) => Math.abs(h.f - f) < 2500)) continue;       // the same voice
      const two = !tone && !b.only && width >= 3000 && pairWide(b, frames ||= b.parts.flatMap((q) => q.frames), f, 10 ** (floor / 10));
      if (two) { for (const t of two) heard.push({f: t.f, dial: t.dial, mode: b.mode, band: b, db: t.db, width: VW * CELL, vary, sure: true, tone, title: '', at: now}); continue; }
      heard.push({f, dial, fixed: b.only, mode: b.mode, band: b, db: v, width, vary, sure: fine != null, tone, title: listed && Math.abs(listed.freq_hz - dial) < 700 ? listed.name : '', at: now});
    }
  }
  // One heard before keeps its place in the list. The places found wander by some hundred Hz, so they are averaged, and shown
  // as the nearest whole kHz, where most people talk (or as the listed channel); as a half when that is clearly nearer.
  const am = carriers(b, now), under = (h) => am.some((a) => Math.abs(h.f - a.f) < (a.sound ? 5500 : 700));       // the carrier and its sound are no voice of their own
  st.sigs = st.sigs.filter((s) => s.band !== b || s.mode === 'am' || !under(s));
  const kept = [];
  for (const h of [...am, ...heard.filter((x) => !under(x)).sort((x, y) => x.tone - y.tone || y.db - x.db)]) if (!kept.some((o) => alike(o, h) && near(o, h))) kept.push(h);
  for (const h of kept) {
    const same = st.sigs.filter((s) => s.band === b && alike(s, h) && s.at !== now && near(s, h, s.raw)).sort((x, y) => Math.abs(x.raw - h.dial) - Math.abs(y.raw - h.dial)), was = same[0];
    h.n = (was && was.n || 0) + (h.sure ? 1 : 0);         // how often its dial was measured well: the average goes over those
    const k = !was || h.fixed ? 1 : h.sure ? Math.max(0.05, 1 / h.n) : was.sure ? 0 : 0.3;
    h.raw = was && !h.fixed ? was.raw + k * (h.dial - was.raw) : h.dial; h.sure ||= !!(was && was.sure);
    if (!h.fixed) h.dial = shownDial(h, was);
    if (was) Object.assign(was, h); else st.sigs.push(h);
    const me = was || h; st.sigs = st.sigs.filter((s) => s === me || s.band !== b || !alike(s, me) || !near(s, me));
  }
}
let pressed = false, ids = 0;                            // the list isn't redrawn under a press: the click would be lost
function drawList() {
  if (pressed) return;
  if (byChannel()) { drawChannels(); return; }
  const mine = tunedSig(), tones = $('tones').checked, l = st.sigs.filter((s) => tones || !s.tone), on = l.filter(isOn), n = st.sigs.filter((s) => s.tone && isOn(s)).length;
  l.sort($('sort').value === 'mhz' ? (a, b) => a.f - b.f : (a, b) => isOn(b) - isOn(a) || b.db - a.db);
  $('nSig').textContent = st.scanned ? `${on.length} on now` + (n && !tones ? `, ${n} steady hidden` : '') : 'Signals';
  $('list').innerHTML = l.map((s) => { const now = isOn(s); return `<button class="sig${now ? '' : ' gone'}" data-id="${s.id ||= ++ids}" aria-pressed="${s === mine}"><b>${khz(s.dial)}</b><b>+${Math.round(s.db)} dB</b>
    <span>${esc(s.band.name)} ${s.mode.toUpperCase()}${s.tone ? ' · steady noise' : s.title ? ' · ' + esc(s.title) : ''}</span><span class="${now ? 'on' : ''}">${now ? 'on now' : Math.round((s.band.scanned - s.at) / 1000) + ' s ago'}</span></button>`; }).join('')
    || `<p class="muted">${st.scanned ? 'No voices in the last scan.' : 'The first scan takes a few seconds.'}</p>`;
}
// Every channel of the group, heard or not: most are silent most of the time, so one tunes in and waits
const ago = (ms) => (ms < 60e3 ? `${Math.round(ms / 1000)} s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${Math.floor(ms / 3600e3)} h`) + ' ago';
function drawChannels() {
  const tones = $('tones').checked, l = st.chans.map((c) => {
    const s = st.sigs.find((x) => x.dial === c.freq_hz && (tones || !x.tone)), at = s ? s.at : st.heard.get(c.freq_hz) || 0;
    return {c, s, at, on: !!s && isOn(s), mine: !!st.tuned && Math.abs(st.tuned.freq - c.freq_hz) < 1000};
  }), on = l.filter((x) => x.on).length, n = st.sigs.filter((s) => s.tone && isOn(s)).length;
  if ($('sort').value !== 'mhz') l.sort((a, b) => b.on - a.on || (a.on ? b.s.db - a.s.db : b.at - a.at) || a.c.freq_hz - b.c.freq_hz);
  $('nSig').textContent = `${on} of ${l.length} on now` + (n && !tones ? `, ${n} steady hidden` : '');
  $('list').innerHTML = l.map(({c, s, at, on, mine}) => `<button class="sig" data-f="${c.freq_hz}" aria-pressed="${mine}"><b>${khz(c.freq_hz)}</b><b>${on ? `+${Math.round(s.db)} dB` : ''}</b>
    <span>${esc(c.name)}${on && s.tone ? ' · steady noise' : ''}</span><span class="${on ? 'on' : ''}">${on ? 'on now' : at ? ago(Date.now() - at) : 'quiet'}</span></button>`).join('');
}
$('list').addEventListener('click', (e) => {
  const b = e.target.closest('.sig'), c = b && b.dataset.f && st.chans.find((x) => x.freq_hz === +b.dataset.f);
  if (c) { tune(c.freq_hz, c.mode, true); return; }
  const s = b && st.sigs.find((x) => x.id === +b.dataset.id); if (s) tune(s.dial, s.mode, true);
});
$('list').addEventListener('pointerdown', () => { pressed = true; });
for (const k of ['pointerup', 'pointercancel']) addEventListener(k, () => { if (pressed) setTimeout(() => { pressed = false; drawList(); }, 0); });
$('sort').value = keep.get('sort', 'max'); $('tones').checked = keep.get('tones', '0') === '1';
$('sort').addEventListener('change', () => { keep.set('sort', $('sort').value); drawList(); });
$('tones').addEventListener('change', () => { keep.set('tones', $('tones').checked ? '1' : '0'); drawList(); placeNames(); draw(false); });

// ------------------------------------------------------------------ drawing
function ctx(c) {
  const d = Math.min(2, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight, W = Math.round(w * d), H = Math.round(h * d);
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.font = '12px system-ui,sans-serif'; g.lineWidth = 1;
  return [g, w, h];
}
// n columns of the view: the strongest bin in each, dB above its band's floor. get(b) -> levels
function across(get, n) {
  const out = new Float32Array(n).fill(NaN), [a, z] = st.view, per = (z - a) / n;
  for (const b of st.bands) {
    const db = get(b); if (!db || b.u + b.w <= a || b.u >= z) continue;
    for (let i = Math.max(0, Math.ceil(X(b.u, n))); i < Math.min(n, X(b.u + b.w, n)); i++) {
      const p = Math.round((F(b, a + i * per) - b.first) / b.bin), q = Math.max(p + 1, Math.round((F(b, a + (i + 1) * per) - b.first) / b.bin));
      let m = NaN; for (let j = Math.max(0, p); j < Math.min(db.length, q); j++) if (!(db[j] <= m)) m = db[j];
      out[i] = m;
    }
  }
  return out;
}
let top_ = 30;                                           // dB at the top of the scale
const glow = specTheme.trail(), off = document.createElement('canvas'), rows = [];             // rows: newest first, Map band -> levels
const ROW = 23, nameRows = () => ($('spec').clientHeight > 280 ? 4 : $('spec').clientHeight > 190 ? 3 : $('spec').clientHeight > 150 ? 2 : 1);
const nameSize = (s) => Math.round(clamp(9 + (s.db - VOICE_TOP) * 2, 9, 25));              // px: the stronger, the bigger
const yOf = (h) => { const t = TOP + ROW * nameRows() + 14; return (v) => h - B - clamp((v + 4) / (top_ + 4), 0, 1) * (h - B - t); };
function passband(g, w, y, h) {
  const p = st.tuned, b = p && bandOf(p.freq); if (!b) return;
  const [a, z] = p.filter || bwEdges(p.mode, BW_DEFAULT[p.mode]), x = X(U(b, p.freq + a), w), x2 = X(U(b, p.freq + z), w), t = T(); if (x2 < 0 || x > w) return;
  g.fillStyle = t.playFill; g.fillRect(x, y, Math.max(2, x2 - x), h - y); g.strokeStyle = t.play; g.beginPath(); g.moveTo(X(U(b, p.freq), w), y); g.lineTo(X(U(b, p.freq), w), h); g.stroke();
}
// Each band has its own tint behind it: under the spectrum, and over the waterfall, added (dark) or taken away (light) so that
// signals keep their brightness.
function tints(g, w, y, h, over) {
  const light = lightBg(); g.save(); if (over) g.globalCompositeOperation = light ? 'multiply' : 'lighter';
  for (const b of st.bands) {
    const x = Math.max(0, Math.round(X(b.u, w))), x2 = Math.min(w, Math.round(X(b.u + b.w, w))), hue = HUES[st.bands.indexOf(b) % HUES.length]; if (x2 <= 0 || x >= w) continue;
    g.fillStyle = light ? `hsl(${hue} 70% ${over ? 95 : 94}%)` : over ? `hsl(${hue} 60% 4.5%)` : `hsl(${hue} 45% 12%)`; g.fillRect(x, y, x2 - x, h);
  }
  g.restore();
}
const lightBg = () => T().bgRGB[0] + T().bgRGB[1] + T().bgRGB[2] > 380;
const HUES = [265, 205, 165, 28, 340, 95, 225, 48, 190];                 // a band's own color, neighbors far apart
const bandColor = (b, hot) => { const h = HUES[st.bands.indexOf(b) % HUES.length]; return lightBg() ? `hsl(${h} 70% ${hot ? 72 : 82}%)` : `hsl(${h} 55% ${hot ? 42 : 32}%)`; };
let overBand = null;                                     // the header under the pointer
const ticks = (span, most) => { const raw = span / most, p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 5, 10].map((k) => k * p).find((k) => k >= raw); };
function drawSpec() {
  const c = $('spec'); if (!c.clientWidth || !st.view) return;
  const [g, w, h] = ctx(c), t = T(), Y = yOf(h), n = Math.round(w);
  g.fillStyle = t.bg; g.fillRect(0, 0, w, h); tints(g, w, TOP, h - TOP);
  g.textAlign = 'center';
  for (const b of st.bands) {
    const x = Math.max(0, X(b.u, w)), x2 = Math.min(w, X(b.u + b.w, w)); if (x2 <= 0 || x >= w) continue;
    g.fillStyle = bandColor(b, overBand === b); g.fillRect(x, 0, x2 - x, TOP); g.font = '600 13px system-ui,sans-serif';
    const full = `${b.name} ${b.strip ? b.title : b.mode.toUpperCase()}`, name = [...(alone() === b ? [`${full} · back to all ${b.strip ? 'channels' : 'bands'}`] : []), full, b.name, b.name.replace(' m', '')].find((s) => g.measureText(s).width < x2 - x - 6);
    if (name) { g.fillStyle = t.strong; g.fillText(name, (x + x2) / 2, 17); }
    g.font = '12px system-ui,sans-serif';
    const f1 = F(b, st.view[0] + x / w * (st.view[1] - st.view[0])), f2 = F(b, st.view[0] + x2 / w * (st.view[1] - st.view[0])), step = ticks(f2 - f1, Math.max(1, (x2 - x) / 75));
    let said = 0;
    if (!b.strip || f2 - f1 >= 2 * step) for (let f = Math.ceil(f1 / step) * step; f <= f2; f += step) {
      const q = X(U(b, f), w); g.fillStyle = t.grid; g.fillRect(q, TOP, 1, h - B - TOP);
      const s = String(+(f / 1e6).toFixed(4)), hw = g.measureText(s).width / 2; if (q - hw > x + 2 && q + hw < x2 - 2) { said++; g.fillStyle = t.gridText; g.fillText(s, q, h - 6); }
    }
    if (!said && !b.strip) { const s = (b.lo / 1e6).toFixed(2), hw = g.measureText(s).width; if (hw < x2 - x - 4) { g.fillStyle = t.gridText; g.fillText(s, (x + x2) / 2, h - 6); } }
  }
  const live = across((b) => b.avg && b.now && b.avg, n), some = live.filter((v) => v === v).sort();
  if (some.length) { const want = clamp(some[some.length - 1 - Math.floor(some.length * 0.002)] + 6, 25, 70); top_ += (want > top_ ? 0.3 : 0.03) * (want - top_); }
  g.textAlign = 'left';
  for (let v = 0; v < top_; v += 10) { g.fillStyle = t.grid; g.fillRect(0, Y(v), w, 1); if (v % 20 === 0) { g.fillStyle = t.gridText; g.fillText(`${v} dB`, 4, Y(v) - 3); } }
  const key = `${st.view},${n}`; glow.push(key, across((b) => b.now, n)); glow.draw(g, key, (i) => i, Y, 1);
  g.strokeStyle = t.trace; g.lineWidth = 1.3; g.beginPath(); let pen = false;
  for (let i = 0; i < n; i++) { if (live[i] !== live[i]) { pen = false; continue; } if (pen) g.lineTo(i, Y(live[i])); else { g.moveTo(i, Y(live[i])); pen = true; } }
  g.stroke(); g.lineWidth = 1;
  passband(g, w, TOP, h - B); drawNames(g, w, live, Y);
}
// Names of the last scan's signals: in rows over the spectrum, so they stand still until the next scan; the arrow reaches down to the peak
// They stay a minute after the signal was last heard, a step dimmer every 10 s (on white: paler).
let names = [];
const NAME_MS = 60000, AGE = {dark: ['#FFE45C', '#E3C94A', '#C6AF3E', '#AB9736', '#93822F', '#7D6F2B'], light: ['#0B1B33', '#2B3B54', '#485872', '#62718A', '#7685A0', '#8896AE']};
const ageOf = (s) => Date.now() - s.at;
const ageColor = (s) => AGE[lightBg() ? 'light' : 'dark'][Math.min(5, Math.floor(ageOf(s) / 10000))];
// The signal tuned to has a box around its name, and keeps the name for as long as it is tuned to. Where no signal was
// found, the frequency itself is the name.
const own = {own: true, db: 0, at: 0};
function tunedSig() {
  const p = st.tuned, b = p && bandOf(p.freq); if (!b) return null;
  const d = (s) => Math.abs(s.dial - p.freq), near = st.sigs.filter((s) => s.band === b && d(s) < 1000 && (!s.tone || $('tones').checked)).sort((x, y) => d(x) - d(y))[0];
  return near || Object.assign(own, {band: b, dial: p.freq, mode: p.mode, f: p.freq});
}
// A name points at the frequency to tune to: AM's carrier, in its middle; the edge of an SSB voice, its right one on LSB, its left one on USB.
const pointsAt = (s, boxed) => clamp(boxed ? st.tuned.freq : s.mode === 'am' ? s.f : s.dial, s.band.lo, s.band.hi);
function placeNames() {
  const c = $('spec'), w = c.clientWidth; if (!w || !st.view) return;
  const g = c.getContext('2d'), taken = Array.from({length: nameRows()}, () => []), was = new Map(names.map((n) => [n.s, n])); 
  names = []; const mine = tunedSig(), shown = st.sigs.filter((x) => x !== mine && ageOf(x) < NAME_MS && (!x.tone || $('tones').checked));
  for (const s of [...(mine ? [mine] : []), ...shown.sort((a, b) => Math.floor(ageOf(a) / 10000) - Math.floor(ageOf(b) / 10000) || b.db - a.db)]) {
    const boxed = s === mine, x = X(U(s.band, pointsAt(s, boxed)), w), text = (boxed ? khz(st.tuned.freq) : byChannel() && s.title ? s.title : khz(s.dial)) + ((boxed ? st.tuned.mode : s.mode) === 'am' ? ' AM' : ''), size = boxed ? Math.max(13, nameSize(s)) : nameSize(s); g.font = `600 ${size}px system-ui,sans-serif`; const half = g.measureText(text).width / 2 + (boxed ? 6 : 0); if (x < -0.5 || x > w + 0.5 || s.band.u > st.view[1] - 1 || s.band.u + s.band.w < st.view[0] + 1) continue;      // (or on the edge of a band beside the view)
    // where it was, else straight above in a row whose names its arrow doesn't cross, else any free row, else moved aside
    const old = was.get(s), at = (k) => clamp(x + k, half + 4, w - half - 4), rows = taken.map((_, i) => i);
    const free = (r, q) => taken[r].every((o) => Math.abs(o.p - q) > o.half + half + 6), clear = (r, q) => taken.every((l, k) => k === r || l.every((o) => (k > r ? Math.abs(o.p - x) > o.half + 3 : Math.abs(q - o.x) > half + 3)));
    let row, p; const take = (l, ok) => { for (const [r, q] of l) if (row == null && ok(r, q)) { row = r; p = q; } };
    if (old && old.w === w && Math.abs(old.x - x) < 6) take([[old.row, old.p]], (r, q) => r < rows.length && free(r, q));
    take(rows.map((r) => [r, at(0)]), (r, q) => free(r, q) && clear(r, q)); take(rows.map((r) => [r, at(0)]), free);
    for (let k = 10; k <= 160 && row == null; k += 10) take(rows.flatMap((r) => [[r, at(k)], [r, at(-k)]]), free);
    if (row == null) continue;
    const o = {s, boxed, x, p, w, half, row, text, size, y: TOP + 20 + ROW * row, tip: old && old.tip}; taken[row].push(o); names.push(o);
  }
}
function drawNames(g, w, live, Y) {
  const t = T(), color = (o) => (o.s.own ? t.strong : ageColor(o.s)); g.textAlign = 'center';
  for (const o of names) {
    let v = 0; for (let i = Math.max(0, Math.round(o.x) - 3); i <= Math.min(live.length - 1, Math.round(o.x) + 3); i++) if (live[i] > v) v = live[i];
    o.tip = o.tip == null ? Y(v) - 3 : o.tip + 0.15 * (Y(v) - 3 - o.tip);
    g.strokeStyle = g.fillStyle = color(o); g.globalAlpha = 0.75; g.beginPath(); g.moveTo(clamp(o.x, o.p - o.half, o.p + o.half), o.y + 3); if (Math.abs(o.x - o.p) > o.half) g.lineTo(o.x, Math.min(o.tip - 8, TOP + ROW * nameRows() + 10)); g.lineTo(o.x, o.tip); g.stroke();
    g.globalAlpha = 1; g.beginPath(); g.moveTo(o.x, o.tip); g.lineTo(o.x - 3, o.tip - 6); g.lineTo(o.x + 3, o.tip - 6); g.closePath(); g.fill();
  }
  for (const o of [...names].reverse()) {                // the box, placed first, is drawn last
    if (o.boxed) { g.beginPath(); g.roundRect(o.p - o.half, o.y - o.size * 0.75 - 4, 2 * o.half, o.size * 0.75 + 8, 4); g.fillStyle = t.bg; g.fill(); g.strokeStyle = t.strong; g.lineWidth = 2; g.stroke(); }
    g.fillStyle = color(o); g.strokeStyle = t.bg; g.lineWidth = 4; g.lineJoin = 'round'; g.font = `600 ${o.size}px system-ui,sans-serif`; g.strokeText(o.text, o.p, o.y); g.fillText(o.text, o.p, o.y); g.lineWidth = 1;
  }
}
function paintRow(o, r, y, n, im) {
  const v = across((b) => r.get(b), n), t = T(), L = t.lut, d = im.data;
  for (let i = 0; i < n; i++) {
    const q = i * 4;
    if (v[i] !== v[i]) { d[q] = t.bgRGB[0]; d[q + 1] = t.bgRGB[1]; d[q + 2] = t.bgRGB[2]; } else { const c = clamp(Math.round((v[i] - 2) / 32 * 255), 0, 255) * 3; d[q] = L[c]; d[q + 1] = L[c + 1]; d[q + 2] = L[c + 2]; }
    d[q + 3] = 255;
  }
  o.putImageData(im, 0, y);
}
function drawFall(all, fresh) {
  const c = $('fall'); if (!c.clientWidth || !st.view) return;
  const [g, w, h] = ctx(c), n = Math.round(w), m = Math.ceil(h / 2);
  if (off.width !== n || off.height !== m) { off.width = n; off.height = m; all = true; }
  const o = off.getContext('2d', {willReadFrequently: true}), im = o.createImageData(n, 1);
  if (all) { o.fillStyle = T().bg; o.fillRect(0, 0, n, m); for (let y = 0; y < Math.min(m, rows.length); y++) paintRow(o, rows[y], y, n, im); }
  else if (fresh) { o.drawImage(off, 0, 1); paintRow(o, rows[0], 0, n, im); }
  g.imageSmoothingEnabled = false; g.drawImage(off, 0, 0, w, m * 2); tints(g, w, 0, h, true); passband(g, w, 0, h);
}
let raf = 0;
function draw(all) { if (all) { placeNames(); if (!raf) raf = requestAnimationFrame(() => { raf = 0; drawFall(true); drawSpec(); }); } else { drawFall(false); drawSpec(); } }

// ------------------------------------------------------------------ zoom, pan, click
function drawZooms() {
  const one = alone(), all = st.view[1] - st.view[0] > st.total - 1;
  if ($('zooms').dataset.g !== st.group) { $('zooms').dataset.g = st.group; $('zooms').innerHTML = `<button data-i="-1">All ${byChannel() ? 'channels' : 'bands'}</button>` + (byChannel() ? [] : st.bands).map((b, i) => `<button data-i="${i}">${b.name}</button>`).join(''); }
  for (const x of $('zooms').children) x.setAttribute('aria-pressed', String(+x.dataset.i < 0 ? all : st.bands[+x.dataset.i] === one));
}
$('zooms').addEventListener('click', (e) => { const x = e.target.closest('button'); if (!x) return; const b = st.bands[+x.dataset.i]; if (b) setView(b.u, b.u + b.w); else setView(0, st.total); });
function zoomBy(k, frac) {
  const [a, z] = st.view, b = st.tuned && bandOf(st.tuned.freq), at = b && U(b, st.tuned.freq);
  if (frac == null) frac = at > a && at < z ? (at - a) / (z - a) : 0.5;
  const u = a + frac * (z - a), span = clamp((z - a) * k, 15e3, st.total); setView(u - frac * span, u + (1 - frac) * span);
}
$('zin').addEventListener('click', () => zoomBy(0.5)); $('zout').addEventListener('click', () => zoomBy(2));
let wheelOn = false;                                     // as in Explore: after a click on the spectrum the wheel is its
document.addEventListener('pointerdown', (e) => { wheelOn = !!e.target.closest('#scope'); $('scope').classList.toggle('wheel', wheelOn); }, true);
addEventListener('blur', () => { wheelOn = false; $('scope').classList.remove('wheel'); });
$('scope').addEventListener('wheel', (e) => {
  if (!wheelOn) return; e.preventDefault();
  const r = $('scope').getBoundingClientRect(), [a, z] = st.view;
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { const k = clamp(e.deltaX * (e.deltaMode ? 20 : 1) / r.width * (z - a), -a, st.total - z); setView(a + k, z + k); }
  else if (e.deltaY) zoomBy(Math.exp(clamp(e.deltaY * (e.deltaMode ? 0.05 : 0.0025), -0.5, 0.5)), (e.clientX - r.left) / r.width);
}, {passive: false});
let drag = null;
for (const c of [$('spec'), $('fall')]) {
  const named = (e) => { if (c !== $('spec')) return null; const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, m = e.pointerType === 'touch' ? 8 : 3; return names.find((o) => Math.abs(x - o.p) < o.half + m && y > o.y - o.size + 1 - m && y < o.y + 3 + m); };
  const header = (e) => { if (c !== $('spec') || !st.view) return null; const r = c.getBoundingClientRect(), y = e.clientY - r.top; return y >= 0 && y < TOP ? bandAt(st.view[0] + (e.clientX - r.left) / r.width * (st.view[1] - st.view[0])) : null; };
  c.addEventListener('pointerleave', () => { overBand = null; });
  c.addEventListener('pointerdown', (e) => { if (!st.view || e.button) return; drag = {x: e.clientX, view: st.view, moved: false, band: header(e), name: named(e)}; c.setPointerCapture(e.pointerId); });
  c.addEventListener('pointermove', (e) => {
    if (!drag) { const b = header(e); if (b !== overBand) { overBand = b; drawSpec(); } c.style.cursor = b || named(e) ? 'pointer' : ''; return; }
    const d = e.clientX - drag.x; if (Math.abs(d) > 4) drag.moved = true;
    if (drag.moved) { const [a, z] = drag.view, k = clamp(-d / c.clientWidth * (z - a), -a, st.total - z); setView(a + k, z + k); }
  });
  c.addEventListener('pointercancel', () => { drag = null; });
  c.addEventListener('pointerup', (e) => {
    const d = drag; drag = null; if (!d || d.moved) return;
    if (d.band) { showBand(d.band); return; }
    if (d.name) { tune(d.name.s.dial, d.name.s.mode, true); return; }
    // a signal of the scan under the pointer, else that spot
    const r = c.getBoundingClientRect(), x = e.clientX - r.left, u = st.view[0] + x / r.width * (st.view[1] - st.view[0]), b = bandAt(u), f = F(b, u);
    const s = st.sigs.filter((q) => q.band === b && !q.tone && Math.abs(X(U(b, q.f), r.width) - x) < 7).sort((p, q) => q.db - p.db)[0];
    const near = b.only && b.only.reduce((p, q) => (Math.abs(q + 1500 - f) < Math.abs(p + 1500 - f) ? q : p));
    tune(s ? s.dial : near || Math.round(f / 500) * 500, s ? s.mode : b.mode, true);
  });
}

// ------------------------------------------------------------------ the receiver
let going = Promise.resolve();
function tune(freq, mode, listen, filter = null) {
  if (freq < 1.5e6 || freq > 30e6) { note('This tab covers 1.5–30 MHz', true); return; }
  const job = ++st.job; st.tuned = {freq, mode, filter}; drawRx(); drawList(); placeNames(); draw(false);
  going = going.then(async () => {
    if (job !== st.job) return;                          // a later click or turn is on its way
    const body = {freq_hz: freq, mode, filter_hz: filter || []};
    try {
      if (listen) await api('POST', '/api/voice/focus', {focus: 'hf', owner: 'ssb'});
      if (st.ch) { try { await api('PATCH', `/api/channels/${st.ch}`, body); } catch (e) { if (e.status !== 404) throw e; st.ch = null; } }
      if (!st.ch) { st.ch = (await api('POST', '/api/channels', {freq_hz: freq, mode, band: 'hf', label: 'ssb'})).ssrc; if (filter) await api('PATCH', `/api/channels/${st.ch}`, body); }
      if (listen) startAudio();
    } catch (e) { note('Could not tune: ' + e.message, true); }
  });
}
const retune = (o) => { const p = {...st.tuned, ...o}; tune(p.freq, p.mode, false, p.filter); };
function drawRx() {
  const p = st.tuned, b = p && bandOf(p.freq);
  if (document.activeElement !== $('freq')) $('freq').value = p ? (p.freq / 1e3).toFixed(2).replace(/0$/, '') : '';
  const c = p && st.data && st.data.channels.find((x) => Math.abs(x.freq_hz - p.freq) < 1000);
  $('what').textContent = p ? `kHz · ${c ? c.name : p.mode === 'am' && SW.some(([lo, hi]) => p.freq >= lo && p.freq <= hi) && station(p.freq) || (b && !b.strip ? b.name : 'no listed channel')}` : 'kHz · nothing tuned yet';
  for (const id of ['listen', 'up', 'down', 'bw']) $(id).disabled = !p; for (const x of $('modes').children) x.disabled = !p;
  $('listen').textContent = st.listening ? 'Stop' : 'Listen'; $('listen').classList.toggle('on', st.listening);
  for (const x of $('modes').children) x.setAttribute('aria-pressed', String(!!p && p.mode === x.dataset.mode));
  const mode = p ? p.mode : 'usb', now = p && p.filter ? Math.round(p.filter[1] - p.filter[0]) : null;
  $('bw').innerHTML = BW[mode].map((x, i) => `<option value="${i}"${x === now ? ' selected' : ''}>${fmtBw(x == null ? BW_DEFAULT[mode] : x)}${x == null ? ' (usual)' : ''}</option>`).join('');
}
$('listen').addEventListener('click', () => { if (st.listening) stopAudio(); else if (st.tuned) tune(st.tuned.freq, st.tuned.mode, true, st.tuned.filter); });
$('modes').addEventListener('click', (e) => { const m = e.target.dataset.mode; if (m && m !== st.tuned.mode) retune({mode: m, filter: m === 'am' || st.tuned.mode === 'am' ? null : st.tuned.filter && bwEdges(m, Math.round(st.tuned.filter[1] - st.tuned.filter[0]))}); });      // AM is wide: its own usual width
let stepHz = keep.get('step', '100') === '20' ? 20 : 100;                    // what ‹ and › move by
function drawStep() {
  for (const x of $('step').children) x.setAttribute('aria-pressed', String(+x.dataset.n === stepHz));
  $('down').setAttribute('aria-label', `Tune down ${stepHz} Hz`); $('up').setAttribute('aria-label', `Tune up ${stepHz} Hz`);
}
$('step').addEventListener('click', (e) => { const n = +e.target.dataset.n; if (n) { stepHz = n; keep.set('step', n); drawStep(); } });
drawStep();
$('down').addEventListener('click', () => retune({freq: st.tuned.freq - stepHz})); $('up').addEventListener('click', () => retune({freq: st.tuned.freq + stepHz}));
// One action from a key or the dial (controller.js in the tab shell), and a line for its display
window.rxControl = (a) => {
  const p = st.tuned, say = () => (st.tuned ? `${khz(st.tuned.freq)} kHz ${st.tuned.mode.toUpperCase()}` : 'Nothing tuned yet: click a signal');
  const pick = (d) => { const s = $('bw'), i = clamp(s.selectedIndex + d, 0, s.options.length - 1); if (i !== s.selectedIndex) { s.selectedIndex = i; s.dispatchEvent(new Event('change')); } return 'Width ' + s.selectedOptions[0].text; };
  const step = (hz) => { $('step').querySelector(`[data-n="${hz}"]`).click(); return `Step ${hz} Hz`; };
  if (/^(tune_|bw_|mode_|listen)/.test(a) && !p) return say();
  switch (a) {
    case 'tune_up': case 'tune_down': case 'tune_up_fast': case 'tune_down_fast': retune({freq: p.freq + stepHz * (/fast/.test(a) ? 10 : 1) * (/up/.test(a) ? 1 : -1)}); return say();
    case 'step_up': return step(100); case 'step_down': return step(20); case 'step_cycle': return step(stepHz === 100 ? 20 : 100);
    case 'bw_up': return pick(1); case 'bw_down': return pick(-1);
    case 'zoom_in': zoomBy(0.8); return 'Zoom in'; case 'zoom_out': zoomBy(1.25); return 'Zoom out';
    case 'vol_up': case 'vol_down': $('vol').value = +$('vol').value + (a === 'vol_up' ? 0.05 : -0.05); $('vol').dispatchEvent(new Event('input')); return `Volume ${Math.round($('vol').value * 100)}%`;
    case 'listen': { const was = st.listening; $('listen').click(); return was ? 'Stopped' : `Listening: ${say()}`; }
    case 'mode_next': case 'mode_prev': { const l = [...$('modes').children], i = l.findIndex((b) => b.dataset.mode === p.mode); l[(i + (a === 'mode_next' ? 1 : l.length - 1)) % l.length].click(); return say(); }
    case 'chan_next': case 'chan_prev': {
      const l = byChannel() ? st.chans.map((c) => ({dial: c.freq_hz, mode: c.mode})) : st.sigs.filter((s) => isOn(s) && (!s.tone || $('tones').checked)).sort((x, y) => x.dial - y.dial); if (!l.length) return 'No signals in the last scan';
      const f = p ? p.freq : 0, s = a === 'chan_next' ? l.find((x) => x.dial > f + 700) || l[0] : l.filter((x) => x.dial < f - 700).at(-1) || l.at(-1);
      tune(s.dial, s.mode, true); return say();
    }
    case 'band': return 'SSB is always on the RX888';
  }
  return null;
};
addEventListener('keydown', (e) => {                     // ← → when the page is open by itself, without the tab shell
  if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !st.tuned) return;
  if (e.target.closest && e.target.closest('select, input:not([type=checkbox])')) return;
  e.preventDefault(); retune({freq: st.tuned.freq + (e.key === 'ArrowLeft' ? -stepHz : stepHz)});
});
$('bw').addEventListener('change', () => retune({filter: bwEdges(st.tuned.mode, BW[st.tuned.mode][+$('bw').value])}));
$('freq').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('freq').blur(); drawRx(); } if (e.key !== 'Enter') return;
  let f = parseFloat($('freq').value.replace(/,/g, '')); $('freq').blur(); if (!(f > 0)) { drawRx(); return; }
  f = Math.round(f < 100 ? f * 1e6 : f * 1e3);           // 14.2 is MHz, 14200 kHz
  const b = bandOf(f), s = st.sigs.find((x) => x.mode === 'am' && Math.abs(x.dial - f) < 300); tune(f, s ? 'am' : b ? b.mode : f < 10e6 ? 'lsb' : 'usb', true); setTimeout(drawRx, 0);
});
$('freq').addEventListener('blur', () => setTimeout(drawRx, 0));

const audio = {ctx: null, gain: null, ws: null, next: 0, ch: null, den: null, rate: 0};
$('nr').value = keep.get('denoise', '18');                    // dB taken off the noise; the level is radiod's AGC's
$('nr').addEventListener('change', () => { keep.set('denoise', $('nr').value); if (audio.den) audio.den.floor = +$('nr').value; });
$('vol').value = keep.get('vol', '1');
$('vol').addEventListener('input', () => { keep.set('vol', $('vol').value); loud(); });
const loud = () => { if (audio.gain) audio.gain.gain.value = talk && talk.clip ? 0 : +$('vol').value; if (talk) $('tPlayer').volume = Math.min(1, +$('vol').value); };
let talk = null;                                         // the transcript (transcript.js)
function startAudio() {
  if (audio.ws && audio.ch === st.ch && st.listening) return;             // tuned along: the same stream goes on
  dropAudio();
  if (!audio.ctx) { audio.ctx = new AudioContext(); audio.gain = audio.ctx.createGain(); audio.gain.connect(audio.ctx.destination); }
  audio.ctx.resume(); talk.stop(); loud(); audio.next = 0; audio.ch = st.ch; audio.den = null;
  const s = audio.ws = new WebSocket(wsUrl(`/ws/audio/${st.ch}`)); s.binaryType = 'arraybuffer';
  s.onmessage = (e) => {
    const rate = new DataView(e.data).getUint32(0, true) & 0x7fffffff, pcm = new Int16Array(e.data, 4); if (!pcm.length) return;
    if (!audio.den || audio.rate !== rate) { audio.den = new Denoiser(rate); audio.rate = rate; audio.den.floor = +$('nr').value; }
    const buf = audio.ctx.createBuffer(1, pcm.length, rate); buf.copyToChannel(audio.den.run(Float32Array.from(pcm, (v) => v / 32768)), 0);
    const src = audio.ctx.createBufferSource(), now = audio.ctx.currentTime; src.buffer = buf; src.connect(audio.gain);
    if (audio.next < now + 0.05 || audio.next > now + 1) audio.next = now + 0.25;
    src.start(audio.next); audio.next += buf.duration;
  };
  s.onclose = (e) => { if (audio.ws !== s) return; audio.ws = null; if (e.code === 4404) st.ch = null; setTimeout(() => { if (st.listening && !audio.ws && st.tuned) tune(st.tuned.freq, st.tuned.mode, true, st.tuned.filter); }, 1000); };
  st.listening = true; audioFocus.claim(stopAudio); drawRx();
}
function dropAudio() { const s = audio.ws; audio.ws = null; if (s) { s.onmessage = s.onclose = null; s.close(); } }
function stopAudio() { dropAudio(); if (st.listening) audioFocus.release(); st.listening = false; drawRx(); }
addEventListener('pagehide', () => { if (st.ch) fetch(`/api/channels/${st.ch}`, {method: 'DELETE', keepalive: true}); });
async function level() {
  if (!st.ch || !st.listening) { $('lvl').style.width = 0; $('lvlText').textContent = '—'; return; }
  try { const c = await api('GET', `/api/channels/${st.ch}/status`), p = c.power_db; $('lvl').style.width = p == null ? 0 : clamp((p + 130) / 90 * 100, 0, 100) + '%'; $('lvlText').textContent = p == null ? '—' : `${p.toFixed(0)} dB · SNR ${c.snr_db == null ? '—' : c.snr_db.toFixed(0) + ' dB'}`; } catch (e) { /* restarting */ }
}
setInterval(level, 1000);

// ------------------------------------------------------------------ start
const shown = () => $('fall').clientWidth > 0 && !document.hidden;        // another tab: no feeds and no scans, the sound goes on
let beats = 0;
talk = Transcript({page: 'ssb', radios: ['rx888'], shown, note, onClip: loud, volume: () => +$('vol').value,
  now: () => (st.listening && st.ch ? {ssrc: st.ch, radio: 'rx888'} : null), name: (f, mode) => `${khz(f)} ${String(mode || '').toUpperCase()}`});
function tick() {
  if (!st.view) return;
  if (!shown()) { if (ws) close(); return; }
  if (!ws) open();
  const now = Date.now(), live = st.bands.some((b) => b.now && now - b.at < 3000);
  $('over').hidden = live;
  if (!live) { began = 0; return; }
  if (!began) began = now;
  if (now - began >= SCAN_MS) startScan();
  if (beats % 6 === 0) placeNames();                     // the minute is up for some
  const every = +$('speed').value, fresh = ++beats % every === 0;
  if (fresh) { rows.unshift(new Map(st.bands.filter((b) => b.now).map((b) => [b, b.held || b.now]))); if (rows.length > 500) rows.length = 500; for (const b of st.bands) b.held = null; }
  drawFall(false, fresh); drawSpec();
}
$('speed').value = keep.get('speed', '1'); $('speed').addEventListener('change', () => keep.set('speed', $('speed').value));
$('theme').append(specTheme.button()); specTheme.onChange(() => draw(true));
new ResizeObserver(() => { if (st.view) draw(true); }).observe($('fallBox'));
(async function start() {
  try { st.data = await api('GET', '/api/ssb/channels'); const g = keep.get('group', 'ham'); st.group = GROUPS[g] && inGroup(g).length ? g : 'ham'; layBands(); } catch (e) { $('over').textContent = /RX888|B210/.test(e.message) ? e.message : 'Waiting for the monitor…'; setTimeout(start, 2000); return; }
  drawGroups(); drawZooms(); drawRx(); drawList(); setInterval(tick, 170); loadSw(); setInterval(loadSw, 5 * 60000);
})();
