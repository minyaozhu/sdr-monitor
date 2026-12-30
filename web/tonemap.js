// SPDX-License-Identifier: GPL-3.0-or-later
// FT8 / FT4 / WSPR: one transmission's tones over time, under the list of decodes (sdrapp/fttones.py measures it as it decodes).
//   const m = toneMap({api, pick()})     fills #tones; pick() -> {r: the decode to show, auto: true when it wasn't chosen by a click}
//   m.update()                           after anything pick() depends on changed        m.onLatest = fn   "Show latest" was clicked
// Load after spectheme.js.
'use strict';
function toneMap(o) {
  const el = (id) => document.getElementById(id), box = el('tones'), me = {onLatest: null};
  if (!box || window.RX888_ONLY) return {update() {}};       // not in RX888 Monitor
  box.innerHTML = `<div class="thead"><h2>Tones</h2><span class="meta" id="tnWho"></span><button type="button" id="tnLatest" class="push" hidden>Show latest</button></div>
    <canvas id="tnCv" role="img"></canvas><div class="meta" id="tnNote"></div>`;
  const cv = el('tnCv'), L = 15, B = 15;
  const kept = new Map();                                    // key -> map, or null when none is kept
  let shown = null, map = null, asked = null, off = false, hover = null;
  const key = (r) => `${r.t}|${r.band}|${r.msg}`;
  const put = (id, s) => { if (el(id).textContent !== s) el(id).textContent = s; };

  async function update() {
    if (off) return;
    const p = o.pick();
    el('tnLatest').hidden = !p || p.auto;
    if (!p) { shown = map = null; paint(); return; }
    const k = key(p.r); if (k === asked) return; asked = k;
    let m = kept.get(k);
    if (m === undefined) {
      try {
        const a = await fetch(`${o.api}?t=${p.r.t}&band=${encodeURIComponent(p.r.band)}&msg=${encodeURIComponent(p.r.msg)}`);
        const j = await a.json();
        if (a.status === 404 && j.detail === 'Not Found') { off = true; box.hidden = true; return; }     // a backend from before this
        if (!a.ok && a.status !== 404) throw new Error(a.statusText);
        m = a.ok ? j : null; kept.set(k, m); if (kept.size > 40) kept.delete(kept.keys().next().value);
      } catch (e) { if (asked === k) asked = null; return; }  // restarting: asked again with the next update
      if (asked !== k) return;                                // another one was picked meanwhile
    }
    if (!m && p.auto) return;                                 // keep the last picture
    shown = p.r; map = m; hover = null; box.hidden = false; paint();
  }

  function paint() {
    const T = specTheme.t(), w = cv.clientWidth, h = cv.clientHeight, d = window.devicePixelRatio || 1, g = cv.getContext('2d');
    if (!w || !h) return;
    if (cv.width !== Math.round(w * d) || cv.height !== Math.round(h * d)) { cv.width = Math.round(w * d); cv.height = Math.round(h * d); }
    g.setTransform(d, 0, 0, d, 0, 0); g.fillStyle = T.bg; g.fillRect(0, 0, w, h);
    put('tnWho', shown ? `${shown.from_call || shown.call || shown.msg} · ${shown.band} · ${new Date(shown.t * 1000).toISOString().slice(11, 19)}` : '');
    if (!map) {
      put('tnNote', shown ? 'No tone map is kept for this message.' : 'Waiting for a decode.');
      cv.setAttribute('aria-label', 'No tone map'); return;
    }
    const db = map.db, n = db.length, k = db[0].length, q0 = map.syncs.length ? 3 : 1;
    // WSPR's many steps take two rows, one under the other: step i is in row(i), column i % N
    const rows = n > 120 ? 2 : 1, N = Math.ceil(n / rows), W = w - L - 4, H = h / rows - B - 4, row = (i) => Math.floor(i / N);
    const x = (i) => L + i / N * W, y = (v, r = 0) => r * h / rows + 4 + (k - v) / k * H;
    const top = Math.max(q0 + 9, [...db.map((s) => Math.max(...s))].sort((a, b) => a - b)[Math.floor(n * 0.9)]);
    for (let i = 0; i < n; i++) for (let v = 0; v < k; v++) {
      const q = Math.round(255 * Math.max(0, Math.min(1, (db[i][v] - q0) / (top - q0)))) * 3; if (!q) continue;
      g.fillStyle = `rgb(${T.lut[q]},${T.lut[q + 1]},${T.lut[q + 2]})`;
      g.fillRect(x(i % N), y(v + 1, row(i)), x(1) - x(0) + 0.3, y(v) - y(v + 1) + 0.3);
    }
    g.strokeStyle = T.live; g.lineWidth = 1.5;
    for (const [a, len] of map.syncs) g.strokeRect(x(a), y(k), x(a + len) - x(a), y(0) - y(k));
    if (hover) { g.strokeStyle = T.strong; g.lineWidth = 1; g.strokeRect(x(hover[0] % N), y(hover[1] + 1, row(hover[0])), x(1) - x(0), y(0) - y(1)); }
    g.fillStyle = T.muted; g.font = '10px system-ui,sans-serif'; g.textBaseline = 'middle'; g.textAlign = 'right';
    for (let r = 0; r < rows; r++) for (let v = 0; v < k; v++) g.fillText(v, L - 4, y(v + 0.5, r));
    g.textBaseline = 'alphabetic'; g.textAlign = 'center';
    const sec = n * map.step_sec, every = sec > 60 ? 10 : sec > 8 ? 3 : 1;
    for (let s = 0; s < sec; s += every) { const c = s / map.step_sec, r = row(c); g.fillText(s ? s : '0 s', Math.min(x(c - r * N) + (s ? 0 : 4), w - 9), (r + 1) * h / rows - 3); }
    const sync = `sync ${map.sync} of ${map.of}`;
    put('tnNote', hover ? `Step ${hover[0] + 1} of ${n}, tone ${hover[1]}: ${db[hover[0]][hover[1]]} dB above the noise` : map.syncs.length ? `Brightest square: the tone sent. Boxes: ${sync}` : `Brightest square: the tone sent. ${sync[0].toUpperCase()}${sync.slice(1)} (chance: ${map.of / 2})`);
    cv.setAttribute('aria-label', `Tones of ${shown.msg} over ${sec.toFixed(1)} seconds, ${sync} steps right`);
  }
  cv.addEventListener('pointermove', (e) => {
    if (!map) return;
    const r = cv.getBoundingClientRect(), n = map.db.length, k = map.db[0].length;
    const rows = n > 120 ? 2 : 1, N = Math.ceil(n / rows), h = r.height / rows, at = Math.max(0, Math.min(rows - 1, Math.floor((e.clientY - r.top) / h)));
    const c = Math.floor((e.clientX - r.left - L) / (r.width - L - 4) * N), i = at * N + c, v = Math.floor(k - (e.clientY - r.top - at * h - 4) / (h - B - 4) * k);
    hover = c >= 0 && c < N && i < n && v >= 0 && v < k ? [i, v] : null; paint();
  });
  cv.addEventListener('pointerleave', () => { hover = null; paint(); });
  el('tnLatest').addEventListener('click', () => { if (me.onLatest) me.onLatest(); });
  specTheme.onChange(paint); new ResizeObserver(paint).observe(cv);
  me.update = update;
  return me;
}
