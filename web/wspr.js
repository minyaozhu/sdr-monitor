// SPDX-License-Identifier: GPL-3.0-or-later
// WSPR Propagation: beacons heard (great-circle lines from home), the latest spots and a band waterfall.
'use strict';

const $ = (id) => document.getElementById(id);
const api = async (p, o) => { const r = await fetch(p, o); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText); return r.json(); };
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const utc = (t) => new Date(t * 1000).toISOString().slice(11, 16);
const BANDS = ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m', '6m'];
// bandColor, worldMap: worldmap.js (the FT8 page's map)

function gridLL(g) {
  if (!g || !/^[A-R]{2}\d{2}([A-X]{2})?$/i.test(g)) return null;
  g = g.toUpperCase();
  let lon = (g.charCodeAt(0) - 65) * 20 - 180 + (+g[2]) * 2, lat = (g.charCodeAt(1) - 65) * 10 - 90 + (+g[3]);
  if (g.length >= 6) { lon += (g.charCodeAt(4) - 65) * (2 / 24) + 1 / 24; lat += (g.charCodeAt(5) - 65) / 24 + 1 / 48; } else { lon += 1; lat += 0.5; }
  return [lat, lon];
}

const S = {spots: [], info: null, home: null, sel: null, spot: null};       // sel: 'call|band' (a station on one band); spot: the one of its spots clicked in the list
// a station's dot or line on the map, or its row in the table, selects it (again: unselects)
const map = worldMap('#map', {pickLines: true, onPick: (id) => selectId(S.sel === id ? null : id)});

// ------------------------------------------------------------------ one band everywhere
// As on the FT8 page: the map, the table, the spectrum and Listen share it, or show all bands ('') while Listen keeps its own.
function setBand(b, from) {
  if (b !== $('band').value) {
    $('band').value = b;
    if (S.sel && b && !S.sel.endsWith('|' + b)) S.sel = null;
    draw();
    if (from !== 'scope' && window.wsprScope) wsprScope.setBand(b);
  }
  if (b) syncBand(b, from);
}
function syncBand(b, from) {
  if ($('band').value && $('band').value !== b) return setBand(b, from);
  if (from !== 'listen' && window.hfListen && hfListen.setBand) hfListen.setBand(b);
}
window.pageSetBand = setBand;
function selectId(id, spot) {
  S.sel = id; S.spot = spot || null;
  if (id) syncBand(id.split('|')[1]);
  draw();
  if (window.wsprScope) wsprScope.draw();
}
$('legend').innerHTML = BANDS.map((b) => `<span><i style="background:${bandColor(b)}"></i>${b}</span>`).join('') + '<span>· line width = signal strength</span>';

function draw() {
  const cut = Date.now() / 1000 - +$('hours').value * 3600, band = $('band').value;
  const spots = S.spots.filter((s) => s.t > cut && (!band || s.band === band) && (!window.statsReset || statsReset.keep(s.t)));
  const best = new Map();                                  // one line per station and band: its best SNR
  for (const s of spots) { const k = s.call + '|' + s.band; if (!best.has(k) || s.snr > best.get(k).snr) best.set(k, s); }
  const heard = new Map();                                 // spots per station, for the dot size
  for (const s of spots) heard.set(s.call, (heard.get(s.call) || 0) + 1);
  const now = Date.now() / 1000, rows = [...best.values()].filter((s) => gridLL(s.grid));
  const fade = (t) => Math.max(0.3, 1 - (now - t) / (+$('hours').value * 3600));
  const far = rows.filter((s) => s.km).sort((a, b) => b.km - a.km).slice(0, 5);
  map.set({
    home: S.home, homeLabel: `Home · ${S.info ? S.info.qth : ''}`,
    lines: S.home ? rows.map((s) => ({id: s.call + '|' + s.band, from: S.home, to: gridLL(s.grid), band: s.band,
      w: Math.max(1, Math.min(4, (s.snr + 30) / 7)), op: 0.7 * fade(s.t), sel: S.sel === s.call + '|' + s.band,
      title: `${s.call} ${s.grid} · ${s.band} · SNR ${s.snr} dB${s.km ? ' · ' + Math.round(s.km).toLocaleString() + ' km' : ''}`})) : [],
    stations: rows.map((s) => ({id: s.call + '|' + s.band, ll: gridLL(s.grid), band: s.band, n: heard.get(s.call), op: fade(s.t),
      sel: S.sel === s.call + '|' + s.band,
      title: `${s.call} ${s.grid} · ${s.band} · SNR ${s.snr} dB${s.dbm != null ? ' · ' + s.dbm + ' dBm' : ''}${s.km ? ' · ' + Math.round(s.km).toLocaleString() + ' km' : ''} · ${utcPt(s.t)}`})),
    labels: [...far, ...rows.filter((s) => S.sel === s.call + '|' + s.band)].map((s) => ({ll: gridLL(s.grid), text: s.call})),
  });
  const calls = new Set(spots.map((s) => s.call));
  $('fSpots').textContent = spots.length; $('fSt').textContent = calls.size;
  const f = spots.filter((s) => s.km).sort((a, b) => b.km - a.km)[0];
  $('fFar').textContent = f ? `${f.call} · ${Math.round(f.km).toLocaleString()} km (${f.band})` : '–';
  $('spots').innerHTML = spots.slice(0, 200).map((s) => `<tr data-grid="${esc(s.grid || '')}" data-id="${esc(s.call + '|' + s.band)}"${S.sel === s.call + '|' + s.band ? ' class="sel"' : ''}><td>${utcPtCell(s.t)}</td><td style="color:${bandColor(s.band)}">${s.band}</td>
    <td>${esc(s.call)}</td><td>${esc(s.grid || '')}</td><td>${s.snr}</td><td>${s.km ? Math.round(s.km).toLocaleString() : ''}</td></tr>`).join('')
    || '<tr><td colspan="6" class="shut">No spots in this period.</td></tr>';
  if (window.wsprTones) wsprTones.update();
}
$('spots').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-grid]'); if (!tr) return;
  selectId(tr.dataset.id); map.focus(gridLL(tr.dataset.grid));
});
$('hours').addEventListener('change', draw);
if (window.statsReset) statsReset.onChange(draw);
$('theme').append(specTheme.button());

function drawMonitor() {
  const i = S.info; if (!i) return;
  $('monBtn').parentElement.hidden = i.running;      // they run all the time; this is for one that was stopped
  const notice = !i.decoder ? 'wsprd is not built (see README, WSPR).'
    : !i.running ? 'The WSPR monitor is stopped.'
    : i.bands.every((b) => b.parked) ? 'Paused: the RX888 isn’t receiving. It resumes by itself.'
    : !S.spots.length ? 'Listening. Spots appear 2 minutes at a time (each beacon transmits for 110 s from an even minute).' : '';
  $('notice').textContent = notice; $('notice').hidden = !notice;
}
$('monBtn').addEventListener('click', async () => {
  $('monBtn').disabled = true;
  try { S.info = await api('/api/wspr', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({on: true})}); }
  catch (e) { alert(e.message); }
  $('monBtn').disabled = false; drawMonitor();
});

async function refresh() {
  try {
    S.info = await api('/api/wspr');
    S.home = gridLL(S.info.qth);
    if (window.hfListen) hfListen.setBands(S.info.bands);
    S.spots = await api(`/api/wspr/spots?since=${Date.now() / 1000 - 24 * 3600}&limit=20000`);
    // every band the monitor decodes (not just those with spots), so the waterfall and Listen can sync to any of them
    const bands = [...new Set(S.info.bands.map((b) => b.band).concat(S.spots.map((s) => s.band)))].sort((a, b) => BANDS.indexOf(a) - BANDS.indexOf(b));
    const prev = $('band').value;
    $('band').innerHTML = '<option value="">all</option>' + bands.map((b) => `<option>${b}</option>`).join('');
    $('band').value = bands.includes(prev) ? prev : '';
    drawMonitor(); draw();
    if (window.wsprScope) { wsprScope.drawBands(); wsprScope.draw(); }
  } catch (e) { $('notice').textContent = 'sdrapp not reachable: ' + e.message; $('notice').hidden = false; }
}
refresh(); setInterval(refresh, 20000);

// ------------------------------------------------------------------ the spectrum (weakscope.js)
// WSPR sits in 1400-1600 Hz of the dial's USB audio; a beacon is 4 tones 1.46 Hz apart (6 Hz wide) for 110.6 s
// from 1 s into an even minute. So sdrapp's rows (sdrapp/bandfall.py) are 8192 samples (1.46 Hz bins, a row every
// 0.68 s) of 1380-1620 Hz, and the page shows the last 10 minutes (5 slots). wsprd's frequency is the signal's centre; drift (Hz/min) is ignored.
const KEEP = 600, dialOf = (b) => (((S.info && S.info.bands) || []).find((x) => x.band === b) || {}).dial_hz;
window.wsprScope = weakScope({
  api: '/api/wspr/waterfall', keep: KEEP, smooth: 15, slot: () => (S.info && S.info.slot_sec) || 120, listSlots: 5, countWord: 'spots',
  bands: () => ((S.info && S.info.bands) || []).map((b) => ({band: b.band, dial_hz: b.dial_hz, lo: b.dial_hz + 1380, hi: b.dial_hz + 1620})),
  band: () => $('band').value,
  counts: () => {
    const cut = Date.now() / 1000 - +$('hours').value * 3600, by = new Map();
    for (const s of S.spots) {
      if (s.t <= cut || (window.statsReset && !statsReset.keep(s.t))) continue;
      const b = by.get(s.band) || {n: 0, calls: new Set()};
      b.n++; b.calls.add(s.call); by.set(s.band, b);
    }
    return by;
  },
  names: () => {                                           // newest spot of each beacon in the last 10 minutes
    const by = new Map(), now = Date.now() / 1000;
    for (const s of S.spots) {
      const key = s.call + '|' + s.band; if (s.t < now - KEEP - 120 || by.has(key)) continue;
      by.set(key, {key, band: s.band, f: s.freq_hz, text: s.call, db: s.snr + 30, age: Math.max(0, now - s.t - 240) / KEEP, sel: S.sel === key});
    }
    return [...by.values()];
  },
  pickName: (n) => selectId(S.sel === n.key ? null : n.key),
  decodes: (band, since) => S.spots.filter((s) => s.band === band && s.t > since && dialOf(band)).map((s) => {
    const t0 = s.t + 1 + (s.dt || 0);
    return {id: s.id, s, band, t: s.t, f: s.freq_hz, hz: s.freq_hz - dialOf(band), lo: s.freq_hz - 3, hi: s.freq_hz + 3, t0, t1: t0 + 110.6, text: s.msg || `${s.call} ${s.grid || ''} ${s.dbm ?? ''}`,
            color: bandColor(s.band), score: s.snr, time: utc(s.t)};
  }),
  role: (d) => (S.sel === d.s.call + '|' + d.s.band ? 'a' : ''),
  pick: (d) => selectId(d.s.call + '|' + d.s.band, d.s),
  passband: () => (window.hfListen && hfListen.freq ? [hfListen.freq + 1380, hfListen.freq + 1620] : null),
  onPlace: (b) => { if (window.hfListen) hfListen.play(b); },
  onBand: (b) => setBand(b, 'scope'),
});

// ------------------------------------------------------------------ one beacon's tones (tonemap.js)
// The station clicked anywhere on the page (its latest spot, or the one clicked in the list), else the strongest of the latest slot.
window.wsprTones = toneMap({
  api: '/api/wspr/tones',
  pick: () => {
    if (S.sel) { const s = S.spot || S.spots.find((x) => x.call + '|' + x.band === S.sel); return s ? {r: s, auto: false} : null; }
    const band = $('band').value, seen = S.spots.filter((s) => (!band || s.band === band) && (!window.statsReset || statsReset.keep(s.t)));
    const last = seen.filter((s) => s.t === seen[0].t);           // newest first
    return last.length ? {r: last.reduce((a, b) => (b.snr > a.snr ? b : a)), auto: true} : null;
  },
});
wsprTones.onLatest = () => selectId(null);
