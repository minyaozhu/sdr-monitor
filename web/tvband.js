// SPDX-License-Identifier: GPL-3.0-or-later
// The TV tab's strip over the whole TV band: one slot per RF channel, 2 to 36, with its spectrum. The B210 shows
// about 51 MHz at once, so while the tuner is near them some 8 channels are live; the others keep the last picture
// the receiver took of them, dimmed, with its age. Drawing it never moves the tuner. A click on a slot tunes to it.
// Data: /ws/panels (sdrapp/panels.py). tv.js calls tvBand.update(state, busy) and sets tvBand.pick.
'use strict';
window.tvBand = (function () {
  const box = document.getElementById('band'), row = document.getElementById('bandRow'), cv = document.getElementById('bandCv');
  const status = document.getElementById('bandSt'), T = () => specTheme.t(), LIVE = 3;      // seconds
  const lowHz = (n) => n <= 4 ? 54e6 + (n - 2) * 6e6 : n <= 6 ? 76e6 + (n - 5) * 6e6
    : n <= 13 ? 174e6 + (n - 7) * 6e6 : 470e6 + (n - 14) * 6e6;
  const api = {lowHz, update, pick: null};
  const slots = [], level = {floor: null, ceil: null};
  const glow = specTheme.trail();
  let ws = null, queued = false, st = {}, busy = false;
  document.getElementById('bandBar').append(specTheme.button());

  for (let n = 2; n <= 36; n++) {
    const b = document.createElement('button');
    b.type = 'button';
    if (n === 5 || n === 7 || n === 14) b.className = 'gap';        // a jump in frequency
    b.innerHTML = `<b>${n}</b><span></span><i></i>`;
    b.onclick = () => { if (api.pick) api.pick(n); };
    row.append(b);
    slots.push({n, lo: lowHz(n), b, name: b.children[1], age: b.children[2], db: new Float32Array(0), t: null});
  }

  // ---- the feed, only while the tab can be seen
  const shown = () => row.clientWidth > 0 && !document.hidden;
  function follow() {
    if (!shown()) { if (ws) { const w = ws; ws = null; w.close(); } } else if (!ws) connect();
  }
  function connect() {
    const w = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/panels');
    ws.binaryType = 'arraybuffer';
    ws.onopen = ask;
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') return;
      const v = new DataView(e.data);
      if (v.getUint32(0, true) !== 0) return;                       // 0: the B210's tuner
      const n = v.getUint32(16, true);
      take({first: v.getFloat64(4, true), bin: v.getFloat32(12, true), n, t: v.getFloat64(20, true), db: new Float32Array(e.data, 28, n)});
      redraw();
    };
    ws.onclose = () => { if (ws === w) { ws = null; setTimeout(follow, 2000); } };
  }
  function ask() { if (ws && ws.readyState === 1) ws.send('{"ranges":[]}'); }        // the answer starts with the remembered pictures
  function take(f) {
    const end = f.first + f.n * f.bin;
    for (const s of slots) {
      const W = s.db.length;
      if (!W || end < s.lo || f.first > s.lo + 6e6) continue;
      for (let x = 0; x < W; x++) {
        // clipped, not skipped: the tuner's window comes in three frames, and a pixel can lie across two of them
        const a = Math.max(0, Math.floor((s.lo + x / W * 6e6 - f.first) / f.bin)), b = Math.min(f.n, Math.ceil((s.lo + (x + 1) / W * 6e6 - f.first) / f.bin));
        if (b <= a || f.t < s.t[x]) continue;
        let v = -1e9;
        for (let i = a; i < b; i++) if (f.db[i] > v) v = f.db[i];
        if (v === -1e9) continue;                                   // no level there (-inf)
        // live frames are averaged a little; a picture from another time replaces the old one
        s.db[x] = f.t - s.t[x] < 1 && isFinite(s.db[x]) ? s.db[x] + 0.4 * (v - s.db[x]) : v;
        s.t[x] = f.t;
      }
    }
  }

  // ---- drawing
  function fit() {
    const d = devicePixelRatio || 1, w = Math.round(row.clientWidth * d), h = Math.round(row.clientHeight * d);
    let changed = cv.width !== w || cv.height !== h;
    if (changed) { cv.width = w; cv.height = h; }
    for (const s of slots) {
      s.x = Math.round(s.b.offsetLeft * d); s.w = Math.round(s.b.offsetWidth * d);
      if (s.db.length !== s.w) { s.db = new Float32Array(s.w).fill(NaN); s.t = new Float64Array(s.w); changed = true; }
    }
    return changed;
  }
  function redraw() { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; draw(); }); } }
  const ago = (s) => s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
  function draw() {
    if (!row.clientWidth) return;                                   // the tab isn't shown
    if (fit()) ask();
    const c = cv.getContext('2d'), t = T(), d = devicePixelRatio || 1, H = cv.height, now = Date.now() / 1000;
    const top = 34 * d, bottom = H - 17 * d;                        // the number and name above, the age below
    const all = [];
    for (const s of slots) for (let x = 0; x < s.w; x += 3) if (isFinite(s.db[x])) all.push(s.db[x]);
    all.sort((a, b) => a - b);
    if (all.length > 20) {
      const lo = all[Math.floor(all.length * 0.05)] - 3, hi = Math.max(all[Math.floor(all.length * 0.998)] + 3, lo + 30), k = level.floor === null ? 1 : 0.15;
      level.floor = (level.floor ?? 0) + (lo - (level.floor ?? 0)) * k; level.ceil = (level.ceil ?? 0) + (hi - (level.ceil ?? 0)) * k;
    }
    const y = (v) => bottom - Math.max(0, Math.min(1, (v - level.floor) / (level.ceil - level.floor))) * (bottom - top);
    c.fillStyle = t.bg; c.fillRect(0, 0, cv.width, H);
    let live = 0;
    const lit = new Float32Array(cv.width).fill(NaN);               // the live slots' levels, for the afterglow
    for (const s of slots) {
      let oldest = Infinity, any = false;
      for (let x = 0; x < s.w; x++) if (isFinite(s.db[x])) { any = true; oldest = Math.min(oldest, s.t[x]); }
      const on = any && now - oldest < LIVE, mine = st.channel === s.n;
      live += on;
      c.fillStyle = mine ? t.playFill : t.window;
      if (mine || on) c.fillRect(s.x, 0, s.w, H);
      c.fillStyle = t.grid; c.fillRect(s.x + s.w, 0, Math.max(1, Math.round(d / 2)), H);
      if (on) lit.set(s.db.subarray(0, Math.max(0, cv.width - s.x)), s.x);
      if (any) {
        c.strokeStyle = c.fillStyle = on ? t.trace : t.old; c.lineWidth = d;
        for (const fill of [true, false]) {
          c.globalAlpha = (fill ? 0.2 : 1) * (on ? 1 : 0.75);
          c.beginPath();
          let from = null, last = 0;
          const close = () => { if (fill && from !== null) { c.lineTo(last, bottom); c.lineTo(from, bottom); c.closePath(); } from = null; };
          for (let x = 0; x < s.w; x++) {
            if (!isFinite(s.db[x])) { close(); continue; }
            const px = s.x + x + 0.5, py = y(s.db[x]);
            if (from === null) { c.moveTo(px, py); from = px; } else c.lineTo(px, py);
            last = px;
          }
          close();
          if (fill) c.fill(); else c.stroke();
        }
        c.globalAlpha = 1;
      }
      const text = on ? 'live' : any ? ago(now - oldest) : '–';
      if (s.age.textContent !== text) s.age.textContent = text;
      s.b.classList.toggle('live', on);
    }
    glow.push(String(cv.width), lit);
    glow.draw(c, String(cv.width), (x) => x + 0.5, y, d);
    status.textContent = live ? `● ${live} of ${slots.length} live` : 'tuner elsewhere';
    status.className = 'ms-st' + (live ? ' live' : '');
  }

  // ---- names, types and the channel being watched, from the page's state
  function update(state, isBusy) {
    st = state; busy = isBusy;
    const kinds = new Map((st.stations || []).map((s) => [s.channel, s])), names = st.names || {};
    for (const s of slots) {
      const k = kinds.get(s.n), known = names[s.n] || [], mine = st.channel === s.n;
      s.name.textContent = known.length ? known[0].name : k ? (k.kind === 'atsc1' ? 'station' : '3.0?') : '';
      s.b.classList.toggle('station', !!(known.length || (k && k.kind === 'atsc1')));
      s.b.disabled = busy;
      s.b.setAttribute('aria-pressed', mine ? 'true' : 'false');
      const what = known.length ? known.map((p) => (p.major != null ? `${p.major}.${p.minor} ` : '') + p.name).join(', ')
        : !k ? 'no station found' : k.kind === 'atsc1' ? 'station: its name shows once it has been watched' : 'probably ATSC 3.0, which can\'t be decoded here';
      s.b.title = `Channel ${s.n} · ${s.lo / 1e6}–${s.lo / 1e6 + 6} MHz\n${what}`;
      s.b.setAttribute('aria-label', `Channel ${s.n}, ${what}${mine ? ', watching' : ''}`);
    }
    redraw();
  }

  if (window.REGION && !REGION.tv) box.hidden = true;               // other countries' TV can't be decoded
  else { follow(); setInterval(() => { follow(); redraw(); }, 1000); document.addEventListener('visibilitychange', follow); addEventListener('resize', redraw); specTheme.onChange(redraw); }
  return api;
})();
