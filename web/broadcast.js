// SPDX-License-Identifier: GPL-3.0-or-later
// The Broadcast tab: AM, shortwave, FM and DAB+ as one live spectrum + waterfall each, with the stations' names on it. Built like
// the SSB tab (ssb.js). AM and shortwave come from the RX888, which hears them all the time; FM and DAB+ from the B210, wherever its
// tuner is: it moves here only on a click.
//   /ws/panels    one feed per band; feed 0 is the B210's window      /api/broadcast/stations, sw/now   who is where
//   /api/channels, /ws/audio     the station being heard, this page's own      /api/broadcast/fm/stereo   who sends stereo
//   /ws/broadcast/fm/hd   the HD Radio programs of the FM station being heard: names, songs and sound      /api/broadcast/fm/hd   who sends them
//   /ws/broadcast/dab   one DAB+ multiplex: its stations, and the sound, text and pictures of one      /api/broadcast/dab   those found here
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const keep = {get: (k, d) => { try { return localStorage.getItem('broadcast.' + k) ?? d; } catch (e) { return d; } },
  set: (k, v) => { try { localStorage.setItem('broadcast.' + k, v); } catch (e) { /* private window */ } }};
const api = async (method, path, body) => {
  const r = await fetch(path, {method, headers: body ? {'Content-Type': 'application/json'} : {}, body: body ? JSON.stringify(body) : undefined});
  if (!r.ok) throw Object.assign(new Error((await r.json().catch(() => ({}))).detail || r.statusText), {status: r.status});
  return r.json();
};
const wsUrl = (p) => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + p;
const T = () => specTheme.t();
// the region's broadcast bands (window.REGION from /api/region.js; US values if it didn't load)
const BC = window.REGION || {mw: [530e3, 1700e3, 10e3], fm: [88.1e6, 107.9e6, 200e3]};
const isDab = (f) => f > 170e6, isFm = (f) => f > 30e6 && !isDab(f), onB210 = (f) => f > 30e6, isMw = (f) => f <= BC.mw[1] + 15e3;
const khz = (f) => (f / 1e3).toLocaleString('en-US', {maximumFractionDigits: 2});
// DAB+: the region says whether it is used there and on which frequencies; Settings can show or hide it anyway
const dabWanted = () => keep.get('dab', '') || (BC.dab ? 'on' : 'off'), DAB = BC.dab || [174e6, 240e6];
const dabCh = (f) => Object.keys(st.dab.ch).find((c) => Math.abs(st.dab.ch[c] - f) < 0.1e6) || '';
const fstr = (f) => (isDab(f) ? dabCh(f) || (f / 1e6).toFixed(3) : isFm(f) ? (f / 1e6).toFixed(+(f / 1e5).toFixed(3) % 1 ? 2 : 1) : khz(f)), unit = (f) => (isDab(f) ? 'DAB+' : isFm(f) ? 'MHz' : 'kHz');

const SCAN_MS = 2000, KEEP_MS = 120000;                  // a look every 2 s; a station not heard for 2 minutes leaves the list
const MIN_DB = 10, CARRIER = 8, FM_DB = 8, HUMP = 3;     // dB: above the band's floor, a carrier over what is beside it, FM above the floor, an FM station's middle over its edges
const DAB_HZ = 768e3, DAB_DB = 6, DAB_EDGE = 3;           // half a multiplex; how far it stands over the floor, and over the gaps beside it
const TOP = 25, B = 20;                                  // TOP: the bands' row, B: the frequencies' row, px
const st = {group: 'am', stations: null, sw: null, stereo: {}, hd: {}, hdOk: false, dab: {ok: false, ch: {}, known: {}}, heard: new Map(), bands: [], view: null, total: 0, sigs: [], ch: null, chFm: false, tuned: null, listening: false, job: 0, stereoAt: 0};
let noteTimer = null;
function note(text, bad) {
  $('note').textContent = text; $('note').style.color = bad ? 'var(--bad)' : 'var(--accent)';
  clearTimeout(noteTimer); noteTimer = setTimeout(() => { $('note').textContent = ''; }, 8000);
}

// ------------------------------------------------------------------ the bands, end to end
// u: a place on the joined axis. A band takes its own width in Hz, a narrow one at least 110 kHz so it can be read.
const GROUPS = {am: 'AM', sw: 'Shortwave', fm: 'FM', dab: 'DAB+'}, groups = () => Object.keys(GROUPS).filter((g) => g !== 'dab' || dabWanted() === 'on');
const STEPS = {am: [BC.mw[2], 1e3], sw: [5e3, 1e3], fm: [BC.fm[2], BC.fm[2] / 2], dab: [1712e3]};
const RANGE = {am: 55, sw: 45, fm: 45, dab: 45};         // dB, the waterfall's
const groupOf = (f) => (isDab(f) ? 'dab' : isFm(f) ? 'fm' : isMw(f) ? 'am' : 'sw');
const grid = (g, f) => { if (g === 'dab') return Object.values(st.dab.ch).reduce((a, x) => (Math.abs(x - f) < Math.abs(a - f) ? x : a), 1e12); const s = STEPS[g][0], z = g === 'sw' ? 0 : g === 'am' ? BC.mw[0] : BC.fm[0]; return z + Math.round((f - z) / s) * s; };
function layBands() {
  const l = st.group === 'am' ? [{name: 'AM', lo: BC.mw[0] - 10e3, hi: BC.mw[1] + 10e3}] : st.group === 'fm' ? [{name: 'FM', lo: BC.fm[0] - 0.6e6, hi: BC.fm[1] + 0.2e6}]
    : st.group === 'dab' ? [{name: 'DAB+', lo: DAB[0] - 0.2e6, hi: DAB[1] + 0.4e6}]
    : (st.sw ? st.sw.bands : []).map((b) => ({name: b.name.replace('m', ' m'), lo: b.start_hz, hi: b.stop_hz}));
  let u = 0; for (const b of l) { b.u = u; b.w = Math.max(110e3, b.hi - b.lo); u += b.w; }
  st.bands = l; st.total = u; st.view = l.length ? [0, u] : null;
}
function setGroup(g) {                                   // what is being heard goes on
  st.group = g; keep.set('group', g); close();
  st.sigs = []; st.scanned = 0; rows.length = 0; names = []; overBand = null; where = null; down = '';
  layBands(); drawGroups(); drawZooms(); drawRx(); drawList(); look(); if (st.view) draw(true);
}
function drawGroups() {
  $('groups').innerHTML = groups().map((g) => `<button data-g="${g}" aria-pressed="${g === st.group}">${GROUPS[g]}</button>`).join('');
  $('heard').checked = keep.get('heard.' + st.group, st.group === 'sw' ? '1' : '0') === '1'; $('probe').hidden = st.group !== 'fm' && !(st.group === 'dab' && st.dab.ok); probeName();
}
$('groups').addEventListener('click', (e) => { const g = e.target.dataset.g; if (g && g !== st.group) setGroup(g); });
const U = (b, f) => b.u + (f - b.lo) / (b.hi - b.lo) * b.w;
const F = (b, u) => b.lo + (u - b.u) / b.w * (b.hi - b.lo);
const bandAt = (u) => st.bands.find((b) => u < b.u + b.w) || st.bands.at(-1);
const bandOf = (f) => st.bands.find((b) => f >= b.lo - 3e3 && f <= b.hi + 3e3);
const X = (u, w) => (u - st.view[0]) / (st.view[1] - st.view[0]) * w;
const alone = () => st.bands.find((b) => Math.abs(b.u - st.view[0]) < 1 && Math.abs(b.u + b.w - st.view[1]) < 1);
const minSpan = () => (st.group === 'dab' ? 3e6 : st.group === 'fm' ? 1e6 : 15e3);
function setView(a, b) {
  const span = clamp(b - a, minSpan(), st.total); a = clamp((a + b - span) / 2, 0, st.total - span);
  st.view = [a, a + span]; drawZooms(); draw(true);
}
const showBand = (b) => (b && alone() !== b ? setView(b.u, b.u + b.w) : setView(0, st.total));

// Who is on a frequency: the Bay Area list, or the shortwave schedule of this hour
function who(f) {
  const g = groupOf(f);
  if (g === 'dab') { const c = dabCh(f), k = st.dab.known[c]; return c ? {name: k && k.name ? `${c} ${k.name}` : c, sub: k ? `${k.stations.length} stations` : 'Click to list its stations'} : null; }
  if (g !== 'sw') { const s = st.stations && st.stations[g].find((x) => Math.abs(x.freq_hz - f) < (g === 'fm' ? 60e3 : 2e3)); return s ? {name: s.call.replace(/-FM$/, ''), sub: `${s.format} · ${s.city}`} : null; }
  const l = (st.sw ? st.sw.now : []).filter((x) => Math.abs(x.khz * 1e3 - f) < 2.5e3); if (!l.length) return null;
  const all = (k) => [...new Set(l.map((x) => x[k]))].join(', ');
  return {name: [...new Set(l.map((x) => x.station))].join(' / '), sub: `${all('language')} → ${all('target_name')} · ${l.map((x) => eibiPt(x.time)).join(', ')}`};
}

// ------------------------------------------------------------------ the feeds
let ws = null, feeds = new Map(), tuner = null;          // feeds: id -> band; tuner: the B210's window
const pct = (a, q) => { const s = Float32Array.from(a).filter((x) => x === x).sort(); return s[Math.floor(s.length * q)]; };
function open() {
  const fm = st.group === 'fm' || st.group === 'dab', w = ws = new WebSocket(wsUrl('/ws/panels')); w.binaryType = 'arraybuffer'; feeds = new Map(fm ? [[0, st.bands[0]]] : []);
  w.onopen = () => w.send(JSON.stringify({ranges: fm ? [] : st.bands.map((b) => [b.lo, b.hi]), vhf: fm}));
  w.onmessage = (e) => {
    if (typeof e.data === 'string') {
      const d = JSON.parse(e.data); if (!fm) for (const f of d.feeds || []) feeds.set(f.id, st.bands.find((b) => b.lo === f.lo && b.hi === f.hi));
      if (d.vhf) { if (fm && tuner && tuner.center_hz !== d.vhf.center_hz) st.bands[0].raw = null; tuner = d.vhf; }
      return;
    }
    const v = new DataView(e.data), b = feeds.get(v.getUint32(0, true)); if (!b || Date.now() / 1000 - v.getFloat64(20, true) > 3) return;      // the other radio's, or a remembered picture
    const first = v.getFloat64(4, true), bin = v.getFloat32(12, true), db = new Float32Array(e.data.slice(28));
    if (fm) join(b, first, bin, db); else take(b, first, bin, db);
  };
  w.onclose = () => { if (ws !== w) return; ws = null; setTimeout(() => { if (!ws && shown()) open(); }, 1500); };
}
function close() { const w = ws; ws = null; if (w) w.close(); for (const b of st.bands) { b.now = b.raw = b.avg = b.lin = null; } began = 0; }
// The B210's window comes in three pieces, wider than FM, narrower than DAB's band: each goes into its place; what the tuner doesn't reach stays empty
function join(b, first, bin, db) {
  if (!b.raw || Math.abs(b.rawBin - bin) > 1e-3) { b.raw = new Float32Array(Math.ceil((b.hi - b.lo) / bin)).fill(NaN); b.rawBin = bin; b.now = null; }
  const at = Math.round((first - b.lo) / bin); if (at >= b.raw.length || at + db.length <= 0) return;
  for (let i = Math.max(0, -at); i < db.length && at + i < b.raw.length; i++) b.raw[at + i] = db[i];
  take(b, b.lo, bin, b.raw);
}
function take(b, first, bin, raw) {
  const fl = pct(raw, 0.2); if (fl == null) return;
  b.floor = b.floor == null || !b.now ? fl : b.floor + (Math.abs(fl - b.floor) > 3 ? 1 : 0.1) * (fl - b.floor);        // a jump (a feed just opened) at once
  const db = raw.map((x) => x - b.floor), same = (a) => a && a.length === db.length;
  if (!b.now) b.since = Date.now();
  b.first = first; b.bin = bin; b.now = db; b.at = Date.now();
  if (!same(b.avg)) b.avg = Float32Array.from(db); else for (let i = 0; i < db.length; i++) b.avg[i] = b.avg[i] === b.avg[i] ? b.avg[i] + 0.3 * (db[i] - b.avg[i]) : db[i];
  b.held = same(b.held) ? b.held.map((x, i) => (x >= db[i] ? x : db[i])) : db;
  if (Date.now() - b.since < 1000) return;
  if (!same(b.lin)) b.lin = Float64Array.from(db, (x) => 10 ** (x / 10)); else for (let i = 0; i < db.length; i++) { const p = 10 ** (db[i] / 10); b.lin[i] = b.lin[i] === b.lin[i] ? b.lin[i] + 0.1 * (p - b.lin[i]) : p; }      // for the scan: the power over some seconds
}

// ------------------------------------------------------------------ the scan
// Stations keep to a raster, so each place on it is looked at. AM: a carrier, standing over the sound beside it. FM: up on both
// sides of its middle (a neighbor's digital sidebands cover only one; two strong neighbors' both, so an unlisted one between
// such two doesn't count), and stronger there than at its edges. What is on a list, or was heard just now, may be a little weaker.
let began = 0;                                           // when the last scan began
function startScan() {
  if (!st.bands.some((b) => b.now && b.lin)) return;
  began = Date.now(); for (const b of st.bands) if (b.lin) scanBand(b);
  st.sigs = st.sigs.filter((s) => Date.now() - s.at < KEEP_MS); st.scanned = Date.now();
  for (const s of st.sigs) st.heard.set(s.dial, s.at);
  drawList(); placeNames(); drawSpec();
}
const isOn = (s) => s.at === s.band.scanned;
function scanBand(b) {
  const now = b.scanned = Date.now(), g = st.group, step = STEPS[g][0], dB = (p) => 10 * Math.log10(p + 1e-9);
  const cut = (f, lo, hi) => { const out = []; for (let i = Math.max(0, Math.round((f + lo - b.first) / b.bin)); i <= Math.min(b.lin.length - 1, Math.round((f + hi - b.first) / b.bin)); i++) out.push(b.lin[i]); return out; };
  const mean = (l) => (l.length ? dB(l.reduce((a, x) => a + x, 0) / l.length) : NaN);
  const places = g === 'dab' ? Object.values(st.dab.ch) : []; if (g !== 'dab') for (let f = grid(g, b.lo); f <= b.hi; f += step) places.push(f);
  for (const f of places) {
    if (f < b.lo + 1e3 || f > b.hi - 1e3) continue;
    const known = who(f), was = st.sigs.find((s) => s.dial === f); let v;
    if (g === 'dab') {                                   // a flat block, a gap on each side of it; a TV signal is wider
      v = mean(cut(f, -0.7e6, 0.7e6)); const less = was ? 2 : 0;
      if (!(v >= DAB_DB - less) || v - Math.max(mean(cut(f, -880e3, -830e3)), mean(cut(f, 830e3, 880e3))) < DAB_EDGE - less) continue;
    } else if (g === 'fm') {
      v = Math.min(mean(cut(f, -60e3, -5e3)), mean(cut(f, 5e3, 60e3)));
      if (!(v >= FM_DB) || v - Math.max(mean(cut(f, -100e3, -85e3)), mean(cut(f, 85e3, 100e3))) < (known ? HUMP - 1 : HUMP)) continue;
      if (!known && [-step, step].every((d) => mean(cut(f + d, -60e3, 60e3)) > v + 3)) continue;
    } else {
      v = dB(Math.max(...cut(f, -150, 150))); const side = pct([...cut(f, -step / 2 + 300, -900), ...cut(f, 900, step / 2 - 300)], 0.5);
      const less = known || was ? 3 : 0; if (!(v >= MIN_DB - less) || v - dB(side) < CARRIER - less) continue;
    }
    const h = {f, dial: f, band: b, db: was ? was.db + 0.4 * (v - was.db) : v, title: known ? known.name : '', at: now};
    if (was) Object.assign(was, h); else st.sigs.push(h);
  }
}
let pressed = false, items = [];                         // the list isn't redrawn under a press: the click would be lost
const ago = (ms) => (ms < 60e3 ? `${Math.round(ms / 1000)} s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${Math.floor(ms / 3600e3)} h`) + ' ago';
const stKey = (f) => String(Math.round(f / 1e5) * 100), sendsStereo = (f) => isFm(f) && (st.stereo[stKey(f)] || {}).stereo === true;
const hdOf = (f) => (isFm(f) && st.hd[stKey(f)] ? ` <i title="HD Radio, decoded here: ${st.hd[stKey(f)].programs} program${st.hd[stKey(f)].programs === 1 ? '' : 's'}">HD</i>` : '');
function stereoOf(f) {                                   // from the last stereo check, or heard while listening
  const v = isFm(f) && st.stereo[stKey(f)]; if (!v) return hdOf(f);
  return (v.stereo === true ? ' <i title="Sends stereo">ST</i>' : v.weak ? ' <i class="m" title="Too weak here for stereo">weak</i>' : v.stereo === false ? ' <i class="m" title="Comes in clearly, without stereo">mono</i>' : '') + hdOf(f);
}
function drawList() {
  if (pressed) return;
  if (st.group === 'dab') { drawDabList(); return; }
  const g = st.group, fs = new Set(st.sigs.map((s) => s.dial)), q = $('find').value.trim().toLowerCase(), only = $('heard').checked;
  for (const f of g === 'sw' ? (st.sw ? st.sw.now : []).map((x) => grid('sw', x.khz * 1e3)) : st.stations ? st.stations[g].map((x) => x.freq_hz) : []) fs.add(f);
  items = [...fs].map((f) => { const s = st.sigs.find((x) => x.dial === f), w = who(f), at = s ? s.at : st.heard.get(f) || 0; return {f, s, w, at, on: !!s && isOn(s)}; });
  const on = items.filter((x) => x.on).length;
  $('nSig').textContent = st.scanned ? `${on} on the air here` : 'Stations';
  items = items.filter((x) => (!only || x.s) && (!q || `${fstr(x.f)} ${x.w ? x.w.name + ' ' + x.w.sub : ''}`.toLowerCase().includes(q)));
  items.sort($('sort').value === 'mhz' ? (a, b) => a.f - b.f : (a, b) => b.on - a.on || (a.on ? b.s.db - a.s.db : b.at - a.at) || a.f - b.f);
  $('list').innerHTML = items.map(({f, s, w, at, on}) => `<button class="sig${on || !st.scanned ? '' : ' gone'}" data-f="${f}" aria-pressed="${!!st.tuned && Math.abs(st.tuned.freq - f) < 1000}"><b>${fstr(f)} ${w ? esc(w.name) : ''}${stereoOf(f)}</b><b>${on ? `+${Math.round(s.db)} dB` : ''}</b>
    <span title="${w ? esc(w.sub) : ''}">${w ? esc(w.sub) : g === 'sw' ? 'Not in this hour\'s schedule' : 'Not in the Bay Area list'}</span><span>${on ? '' : at ? ago(Date.now() - at) : st.scanned ? 'not heard' : ''}</span></button>`).join('')
    || `<p class="muted">${q ? 'No match.' : st.scanned ? 'Nothing heard.' : 'The first scan takes a few seconds.'}</p>`;
}
$('list').addEventListener('click', (e) => { const b = e.target.closest('.sig'); if (b) { if (b.dataset.sid) tuneDab(+b.dataset.f, +b.dataset.sid); else tuneTo(+b.dataset.f); } });
$('list').addEventListener('pointerdown', () => { pressed = true; });
for (const k of ['pointerup', 'pointercancel']) addEventListener(k, () => { if (pressed) setTimeout(() => { pressed = false; drawList(); }, 0); });
$('sort').value = keep.get('sort', 'mhz'); $('sort').addEventListener('change', () => { keep.set('sort', $('sort').value); drawList(); });
$('heard').addEventListener('change', () => { keep.set('heard.' + st.group, $('heard').checked ? '1' : '0'); drawList(); });
$('find').addEventListener('input', drawList);
async function loadSw() { try { st.sw = await api('GET', '/api/broadcast/sw/now'); } catch (e) { if (!st.sw) st.sw = {bands: [], now: []}; } }
setInterval(async () => { await loadSw(); if (st.group === 'sw') { if (!st.bands.length) setGroup('sw'); drawList(); } }, 5 * 60000);      // the schedule changes on the hour and half hour
const probeName = () => {
  if ($('probe').disabled) return; const d = st.group === 'dab';
  $('probe').textContent = d ? 'Scan' : st.hdOk ? 'Check stereo, HD' : 'Check stereo';
  $('probe').title = d ? 'Lists the stations of every multiplex. The B210 looks over the band for up to a minute' : 'Listens to each station heard for some seconds';
};
$('probe').addEventListener('click', async () => {       // listens to each station heard for some seconds (sdrapp/server.py)
  if (st.group === 'dab') { scanDab(); return; }
  const fs = st.sigs.filter(isOn).map((s) => s.dial); if (!fs.length) { note('No FM station heard yet', true); return; }
  $('probe').disabled = true; $('probe').textContent = 'Checking…';
  try {
    st.stereo = (await postStream('/api/broadcast/fm/stereo/stream', {freqs_hz: fs}, (part) => { st.stereo = {...st.stereo, ...part}; drawList(); })).known;
    if (st.hdOk) { $('probe').textContent = 'Checking HD…'; st.hd = (await postStream('/api/broadcast/fm/hd/stream', {freqs_hz: fs}, (part) => { st.hd = {...st.hd, ...part}; drawList(); })).known; }
  } catch (e) { note('Could not check: ' + e.message, true); }
  $('probe').disabled = false; probeName(); drawList();
});

// ------------------------------------------------------------------ where the B210 is
let where = null, coming = 0, down = '';                            // where: whose it is (sdrapp/ownership.py); coming: until when it may be on its way
const half = (f) => (isDab(f) ? 0.8e6 : 0.15e6);          // what a station needs of the tuner's window, to each side
const covers = (f) => !!tuner && !!tuner.center_hz && Math.abs(f - tuner.center_hz) < tuner.span_hz / 2 - half(f);
const b210Tab = () => st.group === 'fm' || st.group === 'dab';
const away = () => b210Tab() && !!tuner && !!tuner.center_hz && (tuner.center_hz + tuner.span_hz / 2 < st.bands[0].lo || tuner.center_hz - tuner.span_hz / 2 > st.bands[0].hi);
async function look() {
  if (!shown()) return;
  if (!b210Tab()) { try { await api('GET', '/api/health?radio=rx888'); down = ''; } catch (e) { down = /RX888/.test(e.message) ? e.message : ''; } return; }
  try { where = await api('GET', '/api/voice/focus?radio=b210'); down = ''; } catch (e) { down = /B210|RX888/.test(e.message) ? e.message : ''; if (down) where = null; }
}
setInterval(look, 2000);
function awayText() {
  if (down) return down;
  if (Date.now() < coming) return 'Tuning the B210…';
  if (where && where.busy) return `B210 is busy: ${where.busy}`;
  const tab = where && where.owner && where.owner !== 'broadcast' ? (where.label || '').replace(/^the | tab$/g, '') : '';
  return `B210 is ${tab ? `on ${tab}` : `at ${(tuner.center_hz / 1e6).toFixed(1)} MHz`}. Click to tune here.`;
}
// Makes the radio this tab's (the other tabs keep what the tuner still reaches). FM, DAB+: brings the tuner to the station unless it covers it
const claim = (f) => api('POST', `/api/voice/focus?radio=${onB210(f) ? 'b210' : 'rx888'}`, {focus: onB210(f) ? 'pause' : 'hf', owner: 'broadcast', ...(onB210(f) ? {need: [f - half(f), f + half(f)]} : {})});
async function bring() {
  if (Date.now() < coming || (where && where.busy)) return; coming = Date.now() + 15000;
  try { const [lo, hi] = st.group === 'dab' ? DAB : BC.fm; await claim(st.tuned && groupOf(st.tuned.freq) === st.group ? st.tuned.freq : (lo + hi) / 2); } catch (e) { coming = 0; note(e.message, true); }
  look();
}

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
const nameSize = (s) => Math.round(clamp(10 + (s.db - 10) / 3.5, 10, 20));              // px: the stronger, the bigger
const yOf = (h) => { const t = TOP + ROW * nameRows() + 14; return (v) => h - B - clamp((v + 4) / (top_ + 4), 0, 1) * (h - B - t); };
const HD_IN = 129e3, HD_OUT = 199e3;                     // HD Radio's digital blocks, to each side of an FM station
// What is tuned to. A station with HD is lit over its whole width, and more where the sound now comes from: the FM or the blocks
function passband(g, w, y, h) {
  const p = st.tuned, b = p && bandOf(p.freq); if (!b) return;
  const wide = isFm(p.freq) && (hdPlays() || !!st.hd[stKey(p.freq)]), own = isDab(p.freq) ? [-DAB_HZ, DAB_HZ] : p.filter || bwEdges(p.mode, BW_DEFAULT[p.mode]), t = T(), at = (f) => X(U(b, p.freq + f), w);
  const [a, z] = wide ? [Math.min(own[0], -HD_OUT), Math.max(own[1], HD_OUT)] : own; if (at(z) < 0 || at(a) > w) return;
  g.fillStyle = t.playFill;
  for (const [lo, hi] of [[a, z], ...(!wide ? [] : hdPlays() ? [[-HD_OUT, -HD_IN], [HD_IN, HD_OUT]] : [own])]) g.fillRect(at(lo), y, Math.max(2, at(hi) - at(lo)), h - y);
  g.strokeStyle = t.play; g.beginPath(); g.moveTo(at(0), y); g.lineTo(at(0), h); g.stroke();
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
    const name = [...(alone() === b && st.bands.length > 1 ? [`${b.name} · back to all bands`] : []), b.name, b.name.replace(' m', '')].find((s) => g.measureText(s).width < x2 - x - 6);
    if (name) { g.fillStyle = t.strong; g.fillText(name, (x + x2) / 2, 17); }
    g.font = '12px system-ui,sans-serif';
    const f1 = F(b, st.view[0] + x / w * (st.view[1] - st.view[0])), f2 = F(b, st.view[0] + x2 / w * (st.view[1] - st.view[0])), step = ticks(f2 - f1, Math.max(1, (x2 - x) / 75));
    let said = 0;
    for (let f = Math.ceil(f1 / step) * step; f <= f2; f += step) {
      const q = X(U(b, f), w); g.fillStyle = t.grid; g.fillRect(q, TOP, 1, h - B - TOP);
      const s = String(+(f / 1e6).toFixed(4)), hw = g.measureText(s).width / 2; if (q - hw > x + 2 && q + hw < x2 - 2) { said++; g.fillStyle = t.gridText; g.fillText(s, q, h - 6); }
    }
    if (!said) { const s = (b.lo / 1e6).toFixed(2), hw = g.measureText(s).width; if (hw < x2 - x - 4) { g.fillStyle = t.gridText; g.fillText(s, (x + x2) / 2, h - 6); } }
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
// The stations' names: in rows over the spectrum, so they stand still; the arrow reaches down to the peak
// They stay a minute after the signal was last heard, a step dimmer every 10 s (on white: paler).
let names = [];
const short = (x) => (x.length > 20 ? x.slice(0, 19).trim() + '…' : x);
const NAME_MS = 60000, AGE = {dark: ['#FFE45C', '#E3C94A', '#C6AF3E', '#AB9736', '#93822F', '#7D6F2B'], light: ['#0B1B33', '#2B3B54', '#485872', '#62718A', '#7685A0', '#8896AE']};
const ageOf = (s) => Date.now() - s.at;
const ageColor = (s) => AGE[lightBg() ? 'light' : 'dark'][Math.min(5, Math.floor(ageOf(s) / 10000))];
// The station tuned to has a box around its name, and keeps it for as long as it is tuned to, heard or not.
const own = {own: true, db: 0, at: 0};
function tunedSig() {
  const p = st.tuned, b = p && bandOf(p.freq); if (!b) return null;
  const d = (s) => Math.abs(s.dial - p.freq), near = st.sigs.filter((s) => s.band === b && d(s) < 1000).sort((x, y) => d(x) - d(y))[0];
  return near || Object.assign(own, {band: b, dial: p.freq, f: clamp(p.freq, b.lo, b.hi)});
}
function placeNames() {
  const c = $('spec'), w = c.clientWidth; if (!w || !st.view) return;
  const g = c.getContext('2d'), taken = Array.from({length: nameRows()}, () => []), was = new Map(names.map((n) => [n.s, n])); 
  names = []; const mine = tunedSig(), shown = st.sigs.filter((x) => x !== mine && ageOf(x) < NAME_MS);
  for (const s of [...(mine ? [mine] : []), ...shown.sort((a, b) => Math.floor(ageOf(a) / 10000) - Math.floor(ageOf(b) / 10000) || b.db - a.db)]) {
    const boxed = s === mine, x = X(U(s.band, s.f), w), mark = (sendsStereo(s.dial) ? ' ST' : '') + (isFm(s.dial) && st.hd[stKey(s.dial)] ? ' HD' : ''), text = short(s.own ? (who(s.dial) || {}).name || fstr(s.dial) : s.title || fstr(s.dial)) + mark, size = boxed ? Math.max(13, nameSize(s)) : nameSize(s); g.font = `600 ${size}px system-ui,sans-serif`; const half = g.measureText(text).width / 2 + (boxed ? 6 : 0); if (x < 0 || x > w) continue;
    // where it was, else straight above in a row whose names its arrow doesn't cross, else any free row, else moved aside
    const old = was.get(s), at = (k) => clamp(x + k, half + 4, w - half - 4), rows = taken.map((_, i) => i);
    const free = (r, q) => taken[r].every((o) => Math.abs(o.p - q) > o.half + half + 6), clear = (r, q) => taken.every((l, k) => k === r || l.every((o) => (k > r ? Math.abs(o.p - x) > o.half + 3 : Math.abs(q - o.x) > half + 3)));
    let row, p; const take = (l, ok) => { for (const [r, q] of l) if (row == null && ok(r, q)) { row = r; p = q; } };
    if (old && old.w === w && Math.abs(old.x - x) < 6) take([[old.row, old.p]], (r, q) => r < rows.length && free(r, q));
    take(rows.map((r) => [r, at(0)]), (r, q) => free(r, q) && clear(r, q)); take(rows.map((r) => [r, at(0)]), free);
    for (let k = 10; k <= 160 && row == null; k += 10) take(rows.flatMap((r) => [[r, at(k)], [r, at(-k)]]), free);
    if (row == null) continue;
    const o = {s, boxed, x, p, w, half, row, text, mark, size, y: TOP + 20 + ROW * row, tip: old && old.tip}; taken[row].push(o); names.push(o);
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
    g.fillStyle = color(o); g.strokeStyle = t.bg; g.lineWidth = 4; g.lineJoin = 'round'; g.font = `600 ${o.size}px system-ui,sans-serif`; g.strokeText(o.text, o.p, o.y);
    if (o.mark) {                                        // stereo, HD: green, as in the list
      const x = o.p - g.measureText(o.text).width / 2, name = o.text.slice(0, -o.mark.length); g.textAlign = 'left'; g.fillText(name, x, o.y); g.fillStyle = lightBg() ? '#1B7A48' : '#4FE08A'; g.fillText(o.mark, x + g.measureText(name).width, o.y); g.textAlign = 'center';
    } else g.fillText(o.text, o.p, o.y);
    g.lineWidth = 1;
  }
}
function paintRow(o, r, y, n, im) {
  const v = across((b) => r.get(b), n), t = T(), L = t.lut, d = im.data;
  for (let i = 0; i < n; i++) {
    const q = i * 4;
    if (v[i] !== v[i]) { d[q] = t.bgRGB[0]; d[q + 1] = t.bgRGB[1]; d[q + 2] = t.bgRGB[2]; } else { const c = clamp(Math.round((v[i] - 2) / RANGE[st.group] * 255), 0, 255) * 3; d[q] = L[c]; d[q + 1] = L[c + 1]; d[q + 2] = L[c + 2]; }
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
  if (!st.view) { $('zooms').innerHTML = ''; $('zooms').hidden = true; delete $('zooms').dataset.g; return; }
  $('zooms').hidden = st.bands.length < 2; const one = alone(), all = st.view[1] - st.view[0] > st.total - 1;
  if ($('zooms').dataset.g !== st.group) { $('zooms').dataset.g = st.group; $('zooms').innerHTML = st.bands.length > 1 ? '<button data-i="-1">All bands</button>' + st.bands.map((b, i) => `<button data-i="${i}">${b.name}</button>`).join('') : ''; }
  for (const x of $('zooms').children) x.setAttribute('aria-pressed', String(+x.dataset.i < 0 ? all : st.bands[+x.dataset.i] === one));
}
$('zooms').addEventListener('click', (e) => { const x = e.target.closest('button'); if (!x) return; const b = st.bands[+x.dataset.i]; if (b) setView(b.u, b.u + b.w); else setView(0, st.total); });
function zoomBy(k, frac) {
  if (!st.view) return;
  const [a, z] = st.view, b = st.tuned && bandOf(st.tuned.freq), at = b && U(b, st.tuned.freq);
  if (frac == null) frac = at > a && at < z ? (at - a) / (z - a) : 0.5;
  const u = a + frac * (z - a), span = clamp((z - a) * k, minSpan(), st.total); setView(u - frac * span, u + (1 - frac) * span);
}
$('zin').addEventListener('click', () => zoomBy(0.5)); $('zout').addEventListener('click', () => zoomBy(2));
let wheelOn = false;                                     // as in Explore: after a click on the spectrum the wheel is its
document.addEventListener('pointerdown', (e) => { wheelOn = !!e.target.closest('#scope'); $('scope').classList.toggle('wheel', wheelOn); }, true);
addEventListener('blur', () => { wheelOn = false; $('scope').classList.remove('wheel'); });
$('scope').addEventListener('wheel', (e) => {
  if (!wheelOn || !st.view) return; e.preventDefault();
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
    if (away()) { bring(); return; }
    if (d.band) { showBand(d.band); return; }
    if (d.name) { tuneTo(d.name.s.dial); return; }
    // a station of the scan under the pointer, else the nearest place for one
    const r = c.getBoundingClientRect(), x = e.clientX - r.left, u = st.view[0] + x / r.width * (st.view[1] - st.view[0]), b = bandAt(u), f = F(b, u);
    const s = st.sigs.filter((q) => q.band === b && Math.abs(X(U(b, q.f), r.width) - x) < 7).sort((p, q) => q.db - p.db)[0];
    tuneTo(s ? s.dial : grid(st.group, f));
  });
}

// ------------------------------------------------------------------ the receiver
let going = Promise.resolve();
// AM sync is silent below about 8 dB SNR: radiod mutes it, having no carrier to lock to. Plain AM plays there until the signal is up again
const sync = {am: false, since: 0, good: 0}, radioMode = (mode) => (mode === 'sam' && sync.am ? 'am' : mode);
function followSync(c) {                                 // c: the channel's status, once a second while listening
  const p = st.tuned; if (!p || p.mode !== 'sam' || c.ssrc !== st.ch) return;
  sync.good = c.snr_db >= 10 ? sync.good + 1 : 0;
  if (sync.am ? sync.good < 5 : Date.now() - Math.max(audio.at, sync.since) < 1000) return;
  sync.am = !sync.am; sync.good = 0; sync.since = Date.now() + 3000; const job = st.job;          // 3 s for the change to land
  going = going.then(async () => {
    if (job !== st.job || !st.ch) return;
    try { await api('PATCH', `/api/channels/${st.ch}`, {freq_hz: p.freq, mode: radioMode(p.mode), filter_hz: p.filter || []}); sync.since = Date.now(); } catch (e) { /* the next look tries again */ }
  });
}
// again: the channel was lost (the monitor restarted): make it anew, without taking the B210 from whoever has it now
function tune(freq, mode, listen, filter = null, again = false) {
  if (isDab(freq)) { tuneDab(freq, st.tuned && st.tuned.sid); return; }
  const fm = isFm(freq), b = groupOf(freq);
  if (fm ? freq < BC.fm[0] - 0.7e6 || freq > BC.fm[1] + 0.3e6 : freq < 150e3) { note(`This tab covers 150 kHz–30 MHz and ${(BC.fm[0] / 1e6 - 0.6).toFixed(1)}–${(BC.fm[1] / 1e6 + 0.1).toFixed(0)} MHz${dabWanted() === 'on' ? ', and the DAB+ channels 5A–13F' : ''}`, true); return; }
  if (fm) mode = 'wfm'; else if (mode === 'wfm') mode = 'am';
  if (!st.tuned || st.tuned.freq !== freq || st.tuned.mode !== mode) sync.am = false;
  sync.good = 0; sync.since = Date.now() + 3000;
  const job = ++st.job; st.stereoAt = 0; st.tuned = {freq, mode, filter}; if (listen && !again && b !== st.group) setGroup(b); drawRx(); drawList(); if (st.view) { placeNames(); draw(false); }
  if (listen) wake();
  going = going.then(async () => {
    if (job !== st.job) return;                          // a later click or turn is on its way
    const body = {freq_hz: freq, mode: radioMode(mode), filter_hz: filter || []};
    try {
      if (!again && (listen || (fm && !covers(freq)))) { if (fm && !covers(freq)) coming = Date.now() + 15000; await claim(freq); }
      if (st.ch && st.chFm !== fm) { const old = st.ch; dropAudio(); st.ch = null; api('DELETE', `/api/channels/${old}`).catch(() => {}); }          // the other radio's
      if (st.ch) { try { await api('PATCH', `/api/channels/${st.ch}`, body); } catch (e) { if (e.status !== 404) throw e; st.ch = null; } }
      if (!st.ch) {
        st.ch = (await api('POST', '/api/channels', {freq_hz: freq, mode: body.mode, band: fm ? 'vhf' : 'hf', label: 'broadcast', ...(again ? {keep_tuner: true} : {})})).ssrc; st.chFm = fm;
        if (filter) await api('PATCH', `/api/channels/${st.ch}`, body);
        if (fm) await api('PATCH', `/api/channels/${st.ch}`, {stereo: $('stereo').checked});
      }
      sync.since = Date.now(); if (listen) startAudio();
    } catch (e) { coming = 0; note('Could not tune: ' + e.message, true); }
  });
}
const amMode = () => (keep.get('mode', 'am') === 'sam' ? 'sam' : 'am');
const tuneTo = (f) => { if (isDab(f)) { openMux(f); return; } const p = st.tuned, m = isFm(f) ? 'wfm' : amMode(); tune(f, m, true, p && p.mode === m ? p.filter : null); };
const retune = (o) => { const p = {...st.tuned, ...o}; tune(p.freq, p.mode, false, p.filter); };
let stepN = 0;                                           // which of the two steps ‹ and › move by: the raster's, or a finer one
const steps = () => STEPS[st.tuned ? groupOf(st.tuned.freq) : st.group], stepHz = () => steps()[stepN] || steps()[0];
const move = (n) => { if (isDab(st.tuned.freq)) { nextDab(n); return; } const f = st.tuned.freq, s = stepHz(), g = groupOf(f); retune({freq: stepN === 0 && Math.abs(grid(g, f) - f) > 1 ? grid(g, f + n * s / 2) : f + n * s}); };
function drawRx() {
  const p = st.tuned, fm = p ? isFm(p.freq) : st.group === 'fm', dig = p ? isDab(p.freq) : st.group === 'dab', w = p && (dig ? dabWho(p) : who(p.freq));
  if (document.activeElement !== $('freq')) $('freq').value = p ? fstr(p.freq).replace(/,/g, '') : '';
  $('freq').placeholder = dig ? 'Channel' : fm ? 'MHz' : 'kHz'; $('freq').setAttribute('aria-label', dig ? 'Channel or MHz' : 'Frequency');
  $('what').innerHTML = p ? `${dig ? `${(p.freq / 1e6).toFixed(3)} MHz` : unit(p.freq)} · <b>${esc(w ? w.name : 'no listed station')}</b>${w ? `<br>${esc(w.sub)}` : ''}` : `${dig ? 'DAB+' : fm ? 'MHz' : 'kHz'} · nothing tuned yet`;
  for (const id of ['listen', 'up', 'down']) $(id).disabled = !p || (id === 'listen' && dig && !p.sid); for (const x of $('modes').children) x.disabled = !p;
  $('listen').textContent = st.listening ? 'Stop' : 'Listen'; $('listen').classList.toggle('on', st.listening);
  $('modes').hidden = $('nrRow').hidden = fm || dig; $('stRow').hidden = !fm; $('stepRow').hidden = $('bwRow').hidden = dig;
  $('hint').textContent = dig ? '← → previous and next station.' : '← → tune by one step. Stations: Wikipedia\'s Bay Area list; shortwave: the EiBi schedule (eibispace.de).';
  for (const x of $('modes').children) x.setAttribute('aria-pressed', String((p ? p.mode : amMode()) === x.dataset.mode));
  $('step').innerHTML = steps().map((n, i) => `<button data-n="${i}" aria-pressed="${i === stepN}">${n / 1e3} kHz</button>`).join('');
  $('down').setAttribute('aria-label', dig ? 'Previous station' : `Tune down ${stepHz() / 1e3} kHz`); $('up').setAttribute('aria-label', dig ? 'Next station' : `Tune up ${stepHz() / 1e3} kHz`);
  hdFollow(); dabFollow(); drawHd();
  drawBw(true);
}
// The Width menu sets the filter of the FM or AM heard; an HD program has its own, fixed
let bwHd = false;
function drawBw(all) {
  const p = st.tuned, on = !!p && isFm(p.freq) && hdPlays(); if (!all && on === bwHd) return;
  bwHd = on; $('bw').disabled = !p || on; $('bw').title = on ? 'An HD program always takes the whole station. Your FM width comes back with the FM' : '';
  if (on) { $('bw').innerHTML = '<option>400 kHz (HD)</option>'; return; }
  const mode = p ? p.mode : st.group === 'fm' ? 'wfm' : 'am'; if (!BW[mode]) return;
  const now = p && p.filter ? Math.round(p.filter[1] - p.filter[0]) : null;
  $('bw').innerHTML = BW[mode].map((x, i) => `<option value="${i}"${x === now ? ' selected' : ''}>${fmtBw(x == null ? BW_DEFAULT[mode] : x)}${x == null ? ' (usual)' : ''}</option>`).join('');
}
$('listen').addEventListener('click', () => { if (st.listening) stopAudio(); else if (st.tuned) tune(st.tuned.freq, st.tuned.mode, true, st.tuned.filter); });
$('modes').addEventListener('click', (e) => { const m = e.target.dataset.mode; if (m && m !== st.tuned.mode) { keep.set('mode', m); retune({mode: m}); } });
$('step').addEventListener('click', (e) => { if (e.target.dataset.n) { stepN = +e.target.dataset.n; drawRx(); } });
$('down').addEventListener('click', () => move(-1)); $('up').addEventListener('click', () => move(1));
$('bw').addEventListener('change', () => retune({filter: bwEdges(st.tuned.mode, BW[st.tuned.mode][+$('bw').value])}));
$('freq').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('freq').blur(); drawRx(); } if (e.key !== 'Enter') return;
  const c = st.dab.ch[$('freq').value.trim().toUpperCase()]; if (c) { $('freq').blur(); openMux(c); return; }
  const f = parseFloat($('freq').value.replace(/,/g, '')); $('freq').blur(); if (f > 170 && f < 241 && st.dab.ok) { openMux(grid('dab', f * 1e6)); return; } if (!(f > 0)) { drawRx(); return; }
  tuneTo(Math.round(f < 30 || (f > 80 && f < 110) ? f * 1e6 : f * 1e3)); setTimeout(drawRx, 0);         // 9.41 and 98.1 are MHz, 740 kHz
});
$('freq').addEventListener('blur', () => setTimeout(drawRx, 0));
// One action from a key or the dial (controller.js in the tab shell), and a line for its display
window.rxControl = (a) => {
  const p = st.tuned, dig = !!p && isDab(p.freq), say = () => (st.tuned && isDab(st.tuned.freq) ? `${fstr(st.tuned.freq)} ${dabWho(st.tuned).name}` : st.tuned ? `${fstr(st.tuned.freq)} ${unit(st.tuned.freq)} ${(who(st.tuned.freq) || {}).name || ''}`.trim() : 'Nothing tuned yet: click a station');
  const pick = (d) => { const s = $('bw'), i = clamp(s.selectedIndex + d, 0, s.options.length - 1); if (i !== s.selectedIndex) { s.selectedIndex = i; s.dispatchEvent(new Event('change')); } return 'Width ' + s.selectedOptions[0].text; };
  const step = (n) => { stepN = n; drawRx(); return `Step ${stepHz() / 1e3} kHz`; };
  if (/^(tune_|bw_|mode_|listen)/.test(a) && !p) return say();
  if (dig && /^(chan|tune)_/.test(a)) { nextDab(/next|up/.test(a) ? 1 : -1); return say(); }
  if (dig && /^(bw|step|mode)_/.test(a)) return say();
  switch (a) {
    case 'tune_up': case 'tune_down': case 'tune_up_fast': case 'tune_down_fast': move((/fast/.test(a) ? 10 : 1) * (/up/.test(a) ? 1 : -1)); return say();
    case 'step_up': return step(0); case 'step_down': return step(1); case 'step_cycle': return step(1 - stepN);
    case 'bw_up': return pick(1); case 'bw_down': return pick(-1);
    case 'zoom_in': zoomBy(0.8); return 'Zoom in'; case 'zoom_out': zoomBy(1.25); return 'Zoom out';
    case 'vol_up': case 'vol_down': $('vol').value = +$('vol').value + (a === 'vol_up' ? 0.05 : -0.05); $('vol').dispatchEvent(new Event('input')); return `Volume ${Math.round($('vol').value * 100)}%`;
    case 'listen': { const was = st.listening; $('listen').click(); return was ? 'Stopped' : `Listening: ${say()}`; }
    case 'mode_next': case 'mode_prev': if (isFm(p.freq)) { $('stereo').click(); return $('stereo').checked ? 'Stereo' : 'Mono'; } [...$('modes').children].find((b) => b.dataset.mode !== p.mode).click(); return say();
    case 'chan_next': case 'chan_prev': {
      const l = st.sigs.filter(isOn).map((s) => s.dial).sort((x, y) => x - y); if (!l.length) return 'No station heard yet';
      const f = p ? p.freq : 0; tuneTo(a === 'chan_next' ? l.find((x) => x > f + 700) || l[0] : l.filter((x) => x < f - 700).at(-1) || l.at(-1)); return say();
    }
    case 'band': { const g = groups(); setGroup(g[(g.indexOf(st.group) + 1) % g.length]); return GROUPS[st.group]; }
  }
  return null;
};
addEventListener('keydown', (e) => {                     // ← → when the page is open by itself, without the tab shell
  if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !st.tuned) return;
  if (e.target.closest && e.target.closest('select, input:not([type=checkbox])')) return;
  e.preventDefault(); move(e.key === 'ArrowLeft' ? -1 : 1);
});

const audio = {ctx: null, gain: null, ws: null, next: 0, ch: null, den: null, rate: 0, at: 0};       // at: when sound last came
$('nr').value = keep.get('denoise', '0'); $('nr').addEventListener('change', () => { keep.set('denoise', $('nr').value); if (audio.den) audio.den.floor = +$('nr').value; });
$('vol').value = keep.get('vol', '1'); $('vol').addEventListener('input', () => { keep.set('vol', $('vol').value); loud(); });
let talk = null;                                         // the transcript (transcript.js)
const loud = () => { if (audio.gain) audio.gain.gain.value = talk && talk.clip ? 0 : +$('vol').value; if (talk) $('tPlayer').volume = Math.min(1, +$('vol').value); };
// FM stereo: kept per browser; it needs a strong signal, mono is quieter on weak stations
try { $('stereo').checked = localStorage.getItem('rx.stereo') !== '0'; } catch (e) { /* private window */ }
$('stereo').addEventListener('change', async () => {
  try { localStorage.setItem('rx.stereo', $('stereo').checked ? '1' : '0'); } catch (e) { /* private window */ }
  if (st.ch && st.chFm) try { await api('PATCH', `/api/channels/${st.ch}`, {stereo: $('stereo').checked}); } catch (e) { note(e.message, true); }
});
function wake() {                                        // within the click: browsers allow sound only then
  if (!audio.ctx) { audio.ctx = new AudioContext(); audio.gain = audio.ctx.createGain(); audio.gain.connect(audio.ctx.destination); }
  audio.ctx.resume(); loud();
}
function play(data) {                                    // a frame of sound: u32 sample rate (top bit: stereo), then int16
  const h = new DataView(data).getUint32(0, true), rate = h & 0x7fffffff, nch = h >>> 31 ? 2 : 1, pcm = new Int16Array(data, 4), n = Math.floor(pcm.length / nch); if (!n) return;
  const buf = audio.ctx.createBuffer(nch, n, rate);
  for (let c = 0; c < nch; c++) { const out = buf.getChannelData(c); for (let k = 0; k < n; k++) out[k] = pcm[k * nch + c] / 32768; }
  if (!st.chFm && !dab.hz) { if (!audio.den || audio.rate !== rate) { audio.den = new Denoiser(rate); audio.rate = rate; audio.den.floor = +$('nr').value; } buf.copyToChannel(audio.den.run(buf.getChannelData(0)), 0); }
  const src = audio.ctx.createBufferSource(), now = audio.ctx.currentTime; src.buffer = buf; src.connect(audio.gain);
  if (audio.next < now + 0.05 || audio.next > now + 1) audio.next = now + 0.25;
  src.start(audio.next); audio.next += buf.duration;
}
// HD Radio: while an FM station plays, its digital programs are decoded too. HD1, or the one picked, plays instead of the FM; whenever
// it breaks off, the FM, which goes on arriving, is heard until it is back.
const hd = {ws: null, freq: 0, pick: null, at: 0, d: null, seen: 0};             // seen: when its programs first showed, or one was picked
const hdPlays = () => hd.pick != null && Date.now() - hd.at < 1500;
function hdFollow() {
  const p = st.tuned, f = st.hdOk && st.listening && p && isFm(p.freq) && Math.abs(grid('fm', p.freq) - p.freq) < 1 ? p.freq : 0;
  if (f === hd.freq) return;
  if (hd.ws) { hd.ws.onmessage = hd.ws.onclose = null; hd.ws.close(); }
  Object.assign(hd, {ws: null, freq: f, pick: f ? 0 : null, at: 0, d: null, seen: 0}); if (f) hdOpen();        // HD1 unless FM is picked, until another station
}
function hdOpen() {
  const s = hd.ws = new WebSocket(wsUrl(`/ws/broadcast/fm/hd?hz=${hd.freq}`)); s.binaryType = 'arraybuffer';
  s.onopen = () => { if (hd.pick != null) s.send(JSON.stringify({program: hd.pick})); };
  s.onmessage = (e) => {
    if (typeof e.data !== 'string') { hd.at = Date.now(); if (hd.pick != null && st.listening) play(e.data); return; }
    hd.d = JSON.parse(e.data); const n = hd.d.programs.length, k = stKey(hd.freq); if (n && !hd.seen) hd.seen = Date.now();
    if (n && (!st.hd[k] || st.hd[k].programs < n)) { st.hd[k] = {...st.hd[k], programs: n}; drawList(); }
    drawHd();
  };
  s.onclose = () => { if (hd.ws !== s) return; hd.ws = null; hd.d = null; drawHd(); setTimeout(() => { if (hd.freq && !hd.ws) hdOpen(); }, 5000); };
}
let hdDrawn = '';
function drawHd() {
  const l = hd.d ? hd.d.programs : [], mine = l.find((x) => x.n === (hd.pick || 0)), song = dab.hz ? dabText() : mine ? [mine.title, mine.artist].filter(Boolean).join(' · ') : '';
  $('hdRow').hidden = !l.length && !hd.pick; $('song').hidden = !song; if ($('song').textContent !== song) $('song').textContent = song;
  const html = `<button data-n="" aria-pressed="${hd.pick == null}">FM</button>` + l.map((x) => `<button data-n="${x.n}" aria-pressed="${hd.pick === x.n}" title="${esc([x.type, x.title].filter(Boolean).join(': '))}">HD${x.n + 1}</button>`).join('');
  if (html !== hdDrawn) { hdDrawn = html; $('hd').innerHTML = html; }
  const says = hd.pick == null || $('hdRow').hidden ? '' : hdPlays() ? `● HD${hd.pick + 1}` : `HD${hd.pick + 1} ${Date.now() - hd.seen < 4000 ? 'starting…' : 'too weak now: FM meanwhile'}`;
  if ($('hdLive').textContent !== says) $('hdLive').textContent = says; $('hdLive').hidden = !says; $('hdLive').classList.toggle('on', hdPlays());
  drawBw();
}
$('hd').addEventListener('click', (e) => {
  const n = e.target.dataset.n; if (n == null) return;
  hd.pick = n === '' ? null : +n; hd.at = 0; hd.seen = Date.now(); if (hd.ws && hd.ws.readyState === 1) hd.ws.send(JSON.stringify({program: hd.pick})); drawHd();
});
// ------------------------------------------------------------------ DAB+
// A multiplex carries some 10 to 20 stations. Its socket is open while one of them plays, or while its list is still to come.
const dab = {ws: null, hz: 0, sid: null, d: null, at: 0, since: 0};
const muxOf = (f) => st.dab.known[dabCh(f)], stationOf = (p) => ((muxOf(p.freq) || {}).stations || []).find((s) => s.sid === p.sid);
const about = (s) => [s.type, `${s.kbps} kbit/s`, s.plus ? '' : 'DAB, not DAB+'].filter(Boolean).join(' · ');
function dabWho(p) { const m = who(p.freq) || {name: ''}, s = stationOf(p); return s ? {name: s.name, sub: `${m.name} · ${about(s)}`} : {name: m.name, sub: p.sid ? '' : m.sub.replace('Click to list its stations', 'Looking for its stations…')}; }
const dabText = () => (st.listening && dab.sid && dab.d ? dab.d.text[dab.sid] || '' : '');
// A multiplex pressed: its stations in the list. One not listed before is listened to for them
function openMux(f) {
  if (st.group !== 'dab') setGroup('dab');
  if (!st.dab.ok) { note('The DAB+ decoder isn\'t installed: run ./setup.sh', true); return; }
  $('find').value = ''; if (!muxOf(f)) tuneDab(f, null); else drawList();
  const h = $('list').querySelector(`[data-f="${f}"]`); if (h) $('list').scrollTop = h.offsetTop - $('list').offsetTop;
}
function tuneDab(f, sid) {
  const job = ++st.job, gone = !covers(f); st.tuned = {freq: f, mode: 'dab', filter: null, sid: sid || null};
  dropAudio(); if (st.ch) { api('DELETE', `/api/channels/${st.ch}`).catch(() => {}); st.ch = null; } st.chFm = false;
  if (sid) { talk.stop(); wake(); audio.next = 0; st.listening = true; audioFocus.claim(stopAudio); } else if (st.listening) { st.listening = false; audioFocus.release(); }
  if (st.group !== 'dab') setGroup('dab'); else { drawRx(); drawList(); if (st.view) { placeNames(); draw(false); } }
  going = going.then(async () => {
    if (job !== st.job) return;
    try { if (gone) coming = Date.now() + 15000; await claim(f); } catch (e) { coming = 0; note('Could not tune: ' + e.message, true); }
  });
}
function nextDab(n) {                                    // the station before or after, through all the multiplexes known
  const l = muxes().flatMap(({f, k}) => (k ? k.stations.map((s) => [f, s.sid]) : [])); if (!l.length) return;
  const p = st.tuned, i = l.findIndex(([f, sid]) => f === p.freq && sid === p.sid), [f, sid] = l[((i < 0 && n < 0 ? 0 : i) + n + l.length) % l.length]; tuneDab(f, sid);
}
function dabFollow() {
  const p = st.tuned, mine = !!p && isDab(p.freq) && (p.sid ? st.listening : st.group === 'dab' && shown()), hz = mine ? p.freq : 0, sid = mine ? p.sid : null;
  if (hz !== dab.hz) {
    if (dab.ws) { dab.ws.onmessage = dab.ws.onclose = null; dab.ws.close(); }
    Object.assign(dab, {ws: null, hz, sid, d: null, at: 0, since: Date.now()}); slide(null); if (hz) dabOpen();
  } else if (sid !== dab.sid) { Object.assign(dab, {sid, at: 0, since: Date.now()}); slide(null); if (dab.ws && dab.ws.readyState === 1) dab.ws.send(JSON.stringify({sid})); }
}
function dabOpen() {
  const s = dab.ws = new WebSocket(wsUrl(`/ws/broadcast/dab?channel=${dabCh(dab.hz)}`)); s.binaryType = 'arraybuffer';
  s.onopen = () => { if (dab.sid) s.send(JSON.stringify({sid: dab.sid})); };
  s.onmessage = (e) => {
    if (typeof e.data !== 'string') { dab.at = Date.now(); if (dab.sid && st.listening) play(e.data); return; }
    const d = JSON.parse(e.data); if ('picture' in d) { slide(d.picture); return; }
    dab.d = d; const k = st.dab.known[d.channel], all = d.announced > 0 && d.stations.length >= d.announced;
    if (d.stations.length && (!k || k.eid !== d.eid || d.stations.length > k.stations.length || (all && !k.live))) {       // the names come one by one
      st.dab.known[d.channel] = {name: d.name || (k || {}).name || '', eid: d.eid, live: all, stations: d.stations.slice().sort((a, b) => a.name.localeCompare(b.name))}; drawList(); drawRx();
    }
    drawHd();
  };
  s.onclose = (e) => { if (dab.ws !== s) return; dab.ws = null; dab.d = null; if (e.code === 4409) note('Too many multiplexes are being listened to', true); setTimeout(() => { if (dab.hz && !dab.ws) dabOpen(); }, 3000); };
}
function slide(url) { $('slide').hidden = !url; if (url) $('slide').src = url; else $('slide').removeAttribute('src'); }
function dabLevel() {                                    // what the meter's line says
  const d = dab.d; $('lvl').style.width = d && d.sync ? clamp(d.snr / 25 * 100, 0, 100) + '%' : 0;
  $('lvlText').textContent = !dab.hz ? '—' : !d || (!d.live && Date.now() - dab.since < 4000) ? 'Starting…' : !d.live ? 'The B210 is elsewhere: press the station again' : !d.sync ? (Date.now() - dab.since < 4000 ? 'Starting…' : 'No multiplex received here')
    : `SNR ${d.snr} dB${dab.sid && Date.now() - dab.at > 1500 ? Date.now() - dab.since < 5000 ? ' · starting…' : ' · no sound: too weak, or the station is off' : ''}`;
}
function muxes() {                                       // found, or seen in the spectrum: by channel, or the strongest first
  const l = [...new Set([...Object.keys(st.dab.known).map((c) => st.dab.ch[c]), ...st.sigs.map((s) => s.dial)])].filter(Boolean).map((f) => ({f, k: muxOf(f), s: st.sigs.find((x) => x.dial === f)}));
  return l.sort($('sort').value === 'mhz' ? (a, b) => a.f - b.f : (a, b) => (b.s && isOn(b.s) ? b.s.db : 0) - (a.s && isOn(a.s) ? a.s.db : 0) || a.f - b.f);
}
function drawDabList() {
  const q = $('find').value.trim().toLowerCase(), l = muxes().filter((m) => !$('heard').checked || m.s), p = st.tuned, n = l.reduce((a, m) => a + (m.k ? m.k.stations.length : 0), 0);
  $('nSig').textContent = n ? `${n} stations on ${((x) => `${x} multiplex${x === 1 ? '' : 'es'}`)(l.filter((m) => m.k).length)}` : 'Stations';
  $('list').innerHTML = l.map(({f, k, s}) => {
    const w = who(f), all = !q || w.name.toLowerCase().includes(q), some = ((k || {}).stations || []).filter((x) => all || `${x.name} ${x.type}`.toLowerCase().includes(q)); if (q && !some.length) return '';
    const on = s && isOn(s);
    return `<button class="sig mux${on || !covers(f) ? '' : ' gone'}" data-f="${f}" aria-pressed="${!!p && p.freq === f && !p.sid}"><b>${esc(w.name)}</b><b>${on ? `+${Math.round(s.db)} dB` : ''}</b><span>${(f / 1e6).toFixed(3)} MHz · ${k ? `${k.stations.length} stations` : p && p.freq === f && !p.sid ? 'looking…' : 'press to list its stations'}</span><span></span></button>`
      + some.map((x) => `<button class="sig stn" data-f="${f}" data-sid="${x.sid}" aria-pressed="${!!p && p.freq === f && p.sid === x.sid}"><b>${esc(x.name)}</b><b></b><span>${esc(about(x))}</span><span></span></button>`).join('');
  }).join('') || `<p class="muted">${!st.dab.ok ? 'The DAB+ decoder isn\'t installed: run ./setup.sh.' : q ? 'No match.' : st.dab.scanned ? 'The scan found no DAB+ here.' : 'Press Scan to look for stations.'}</p>`;
}
async function scanDab() {
  if (st.listening && isDab(st.tuned.freq)) stopAudio();
  $('probe').disabled = true; $('probe').textContent = 'Scanning…'; const took = (d) => { st.dab.known = d.known; st.dab.scanned = true; if (st.group === 'dab') { drawList(); placeNames(); } };
  try {
    await claim((DAB[0] + DAB[1]) / 2);
    const chans = Object.keys(st.dab.ch).filter((c) => st.dab.ch[c] >= DAB[0] && st.dab.ch[c] <= DAB[1]);
    const d = await postStream('/api/broadcast/dab/scan/stream', {channels: chans}, (x) => { took(x); $('probe').textContent = `Scanning ${x.done} of ${x.total}`; }); took(d);
    note(d.found ? `Found ${d.found} multiplex${d.found === 1 ? '' : 'es'}` : 'No DAB+ found here', !d.found);
  } catch (e) { note('Could not scan: ' + e.message, true); }
  $('probe').disabled = false; probeName();
}
function startAudio() {
  if (audio.ws && audio.ch === st.ch && st.listening) return;             // tuned along: the same stream goes on
  dropAudio(); talk.stop(); wake(); audio.next = 0; audio.ch = st.ch; audio.den = null; audio.at = Date.now();
  const s = audio.ws = new WebSocket(wsUrl(`/ws/audio/${st.ch}`)); s.binaryType = 'arraybuffer';
  s.onmessage = (e) => {
    audio.at = Date.now(); if (new DataView(e.data).getUint32(0, true) >>> 31) st.stereoAt = Date.now();
    if (!hdPlays()) play(e.data);
  };
  s.onclose = (e) => { if (audio.ws !== s) return; audio.ws = null; if (e.code === 4404) st.ch = null; setTimeout(() => { if (st.listening && !audio.ws && st.tuned) tune(st.tuned.freq, st.tuned.mode, true, st.tuned.filter, true); }, 1000); };
  st.listening = true; audioFocus.claim(stopAudio); drawRx();
}
function dropAudio() { const s = audio.ws; audio.ws = null; if (s) { s.onmessage = s.onclose = null; s.close(); } }
function stopAudio() { dropAudio(); if (st.listening) audioFocus.release(); st.listening = false; drawRx(); }
addEventListener('pagehide', () => { if (st.ch) fetch(`/api/channels/${st.ch}`, {method: 'DELETE', keepalive: true}); });
async function level() {
  dabFollow(); drawHd();
  $('stLive').textContent = !st.listening || !st.chFm ? '' : Date.now() - st.stereoAt < 1500 ? '● Stereo' : 'Mono now'; $('stLive').classList.toggle('on', Date.now() - st.stereoAt < 1500);
  if (st.listening && st.chFm && Date.now() - st.stereoAt < 1000 && Math.abs(grid('fm', st.tuned.freq) - st.tuned.freq) < 1) st.stereo[stKey(st.tuned.freq)] = {stereo: true};
  if (st.tuned && isDab(st.tuned.freq)) { dabLevel(); return; }
  if (!st.ch || !st.listening) { $('lvl').style.width = 0; $('lvlText').textContent = '—'; return; }
  try { const c = await api('GET', `/api/channels/${st.ch}/status`), p = c.power_db; $('lvl').style.width = p == null ? 0 : clamp((p + 130) / 90 * 100, 0, 100) + '%'; $('lvlText').textContent = c.parked ? 'The B210 is elsewhere: press the station again' : p == null ? '—' : `${p.toFixed(0)} dB · SNR ${c.snr_db == null ? '—' : c.snr_db.toFixed(0) + ' dB'}${sync.am && st.tuned.mode === 'sam' ? ' · too weak for sync: plain AM' : ''}`; followSync(c); } catch (e) { /* restarting */ }
}
setInterval(level, 1000);

// ------------------------------------------------------------------ start
const shown = () => $('fall').clientWidth > 0 && !document.hidden;        // another tab: no feeds and no scans, the sound goes on
let beats = 0;
talk = Transcript({page: 'broadcast', radios: ['rx888', 'b210'], shown, note, onClip: loud, volume: () => +$('vol').value,
  now: () => (st.listening && st.ch ? {ssrc: st.ch, radio: st.chFm ? 'b210' : 'rx888'} : null), name: (f) => `${fstr(f)} ${(who(f) || {}).name || unit(f)}`,
  none: () => (st.listening && dab.hz ? 'DAB+ stations aren\'t transcribed' : '')});
function tick() {
  if (!shown()) { if (ws) close(); return; }
  if (!st.view) { $('over').hidden = false; $('over').textContent = 'No shortwave bands: is the monitor running?'; return; }
  if (!ws) open();
  const now = Date.now(), live = st.bands.some((b) => b.now && now - b.at < 3000), gone = away();
  if (gone && st.bands[0].now) { st.bands[0].now = st.bands[0].raw = st.bands[0].lin = null; }
  $('over').hidden = live && !gone; if (live) coming = 0;
  if (gone || !live) { const x = gone ? awayText() : down || 'Waiting for the receiver…'; if ($('over').textContent !== x) $('over').textContent = x; began = 0; if (gone && beats++ % 6 === 0) drawSpec(); return; }
  if (!began) began = now;
  if (now - began >= SCAN_MS) startScan();
  if (beats % 6 === 0) placeNames();                     // the minute is up for some
  const every = +$('speed').value, fresh = ++beats % every === 0;
  if (fresh) { rows.unshift(new Map(st.bands.filter((b) => b.now).map((b) => [b, b.held || b.now]))); if (rows.length > 500) rows.length = 500; for (const b of st.bands) b.held = null; }
  drawFall(false, fresh); drawSpec();
}
$('speed').value = keep.get('speed', '1'); $('speed').addEventListener('change', () => keep.set('speed', $('speed').value));
addEventListener('storage', (e) => { if (e.key === 'broadcast.dab') { if (st.group === 'dab' && dabWanted() !== 'on') setGroup('am'); else drawGroups(); } });      // changed in Settings
$('theme').append(specTheme.button()); specTheme.onChange(() => { if (st.view) draw(true); });
new ResizeObserver(() => { if (st.view) draw(true); }).observe($('fallBox'));
(async function start() {
  try { st.stations = await api('GET', '/api/broadcast/stations'); } catch (e) { $('over').textContent = /RX888|B210/.test(e.message) ? e.message : 'Waiting for the monitor…'; setTimeout(start, 2000); return; }
  await Promise.all([loadSw(), api('GET', '/api/broadcast/fm/stereo').then((d) => { st.stereo = d; }, () => {}), api('GET', '/api/broadcast/fm/hd').then((d) => { st.hdOk = d.available; st.hd = d.known; }, () => {}),
    api('GET', '/api/broadcast/dab').then((d) => { st.dab = {ok: d.available, ch: d.channels, known: d.known}; }, () => {})]);
  const g = keep.get('group', 'am'); setGroup(groups().includes(g) ? g : 'am'); setInterval(tick, 170);
})();
