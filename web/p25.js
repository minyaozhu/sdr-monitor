// SPDX-License-Identifier: GPL-3.0-or-later
// P25 700 MHz, laid out as the Public safety tab: the trunked system as dsd-fme decodes it (sdrapp/p25.py). The band live with
// the talkgroups' names on their voice channels, the summary's incidents on a map, the calls as a transcript beside the talkgroups,
// and a timeline by talkgroup that plays back.
'use strict';

const $ = (id) => document.getElementById(id);
const api = async (p) => { const r = await fetch(p); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText); return r.json(); };
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; };
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const hms = (t) => new Date(t * 1000).toLocaleTimeString([], {hour12: false});
const ago = (t) => { const s = Date.now() / 1000 - t; return s < 90 ? `${Math.max(0, Math.round(s))} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${(s / 3600).toFixed(1)} h ago` : new Date(t * 1000).toLocaleDateString(); };
const mhz = (h) => (h ? (h / 1e6).toFixed(5) : '–');
const many = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function setHTML(node, html) { if (node.dataset.html !== html) { node.innerHTML = html; node.dataset.html = html; } }
// Refill a <select> only when its options change, and never while it is open (focused)
function setOptions(sel, html) {
  if (sel.dataset.opts === html || document.activeElement === sel) return;
  const prev = sel.value; sel.innerHTML = html; sel.dataset.opts = html;
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}
const keep = {get(k, d) { try { return localStorage.getItem('p25.' + k) ?? d; } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem('p25.' + k, v); } catch (e) { /* private window */ } }};

const CALLS = 2000;                         // the latest calls the page reads
const S = {session: null, live: false, status: {}, trunk: {}, threads: [], recs: [], sel: null, open: null, follow: true, cursor: null};
// Reset stats: only what came after it is shown and counted
const counted = (t) => !window.statsReset || statsReset.keep(t);
const clips = clipPlayer({
  url: (r) => `/api/p25/clip/${encodeURIComponent(S.session)}/${encodeURIComponent(r.clip)}`,
  next: (r) => (S.conv ? S.conv.shift() : $('playOn').checked && S.recs.find((x) => x.t > r.t && visible(x) && !x.enc)) || null,
  onStart: () => liveOff(),
  onState: (r) => { if (!r) { S.conv = null; clips.playOn = $('playOn').checked; } },
});

// ------------------------------------------------------------------ transcript
// voice_session.py transcribes each clear call with Whisper; encrypted ones are skipped (they decode to noise)
const waiting = (r) => !r.enc && !r.transcribed && r.secs >= 0.8 && Date.now() / 1000 - r.t < 120;
function visible(r) {
  if (r.enc ? !$('fEnc').checked : !r.text && !waiting(r) && !$('fEmpty').checked) return false;
  if ($('fCh').value && String(r.tg) !== $('fCh').value) return false;
  const q = $('fFind').value.trim().toLowerCase();
  return !q || (r.text || '').toLowerCase().includes(q) || (r.text_hint || '').toLowerCase().includes(q);
}
function drawLog() {
  setHTML($('log'), S.recs.filter(visible).slice(-400).reverse().map((r) => `<li data-i="${esc(r.i)}" class="${S.sel === r.i ? 'sel' : ''}">${r.enc ? '<span></span>' : clips.button(r)}<span class="num muted">${hms(r.t)}</span>
    <span class="num muted">TG ${r.tg}</span><span class="said${r.text ? '' : ' muted'}">${r.enc ? '(encrypted)' : r.text ? esc(r.text) : waiting(r) ? 'transcribing…' : '(no words)'}</span>${S.open === r.i ? more(r) : ''}</li>`).join('')
    || `<li class="none muted">${S.recs.length ? 'No calls match.' : 'No calls in this session yet.'}</li>`);
}
// A clicked line opens: the radio, the other reading, and the conversation it is part of
function more(r) {
  const n = r.th.calls.filter((c) => !c.enc).length;
  return `<div class="more"><span>radio ${r.src} · ${r.secs.toFixed(1)} s</span>${r.text_hint && r.text_hint !== r.text ? `<span>With dispatch words hinted: “${esc(r.text_hint)}”</span>` : ''}
    ${n > 1 ? `<button type="button" class="conv">Play the conversation (${n} calls)</button>` : ''}<button type="button" class="only">${$('fCh').value ? 'Show all talkgroups' : `Only TG ${r.tg}`}</button></div>`;
}
const recOf = (i) => S.recs.find((r) => r.i === i);
$('log').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]'), r = li && recOf(li.dataset.i); if (!r) return;
  if (e.target.closest('.clipplay')) { S.conv = null; clips.toggle(r); if (S.sel !== r.i) select(r); return; }
  if (e.target.closest('.conv')) { const l = r.th.calls.filter((c) => !c.enc); clips.playOn = true; S.conv = l.slice(1); clips.play(l[0]); return; }
  if (e.target.closest('.only')) { filterTg($('fCh').value ? '' : r.tg); return; }
  if (e.target.closest('.more') || String(getSelection())) return;       // reading or copying it
  S.open = S.open === r.i ? null : r.i; select(r); drawLog();
});
$('playOn').addEventListener('change', () => { clips.playOn = $('playOn').checked; });
for (const id of ['fCh', 'fEnc', 'fEmpty']) $(id).addEventListener('change', () => { $(id).blur(); drawLog(); drawTgs(); });
$('fFind').addEventListener('input', drawLog);
function filterTg(tg) {
  tg = String(tg); if (tg && ![...$('fCh').options].some((o) => o.value === tg)) $('fCh').add(new Option(`TG ${tg}`, tg));
  $('fCh').value = tg; drawLog(); drawTgs(); $('log').scrollTop = 0;
}
function select(r) {
  S.sel = r.i;
  if (!(S.follow && S.live)) S.cursor = r.t + 0.5;
  for (const li of document.querySelectorAll('#log li')) li.classList.toggle('sel', li.dataset.i === r.i);
  for (const g of tl.querySelectorAll('.ev')) g.classList.toggle('sel', g.dataset.i === r.i);
  const L = $('log'), li = [...L.children].find((x) => x.dataset.i === r.i);          // the list only: the page stays where it is
  if (li) { const a = li.getBoundingClientRect(), b = L.getBoundingClientRect(); if (a.top < b.top || a.bottom > b.bottom) L.scrollTop += a.top - b.top - b.height / 3; }
  moveCursor();
}

// ------------------------------------------------------------------ talkgroups: the control channel's, last hour, and those with calls here
const onAir = () => (S.live && S.trunk.running ? Object.values(S.trunk.slots || {}).filter((x) => (x.age ?? 99) < 5) : []);
function groups() {
  const out = new Map();
  for (const g of S.trunk.talkgroups || []) if (counted(g.last)) out.set(g.tg, {...g, n: 0, grants: window.statsReset && statsReset.since() && g.times ? g.times.filter(counted).length : g.grants, active: S.live && S.trunk.running && g.active});
  for (const r of S.recs) { const g = out.get(r.tg) || out.set(r.tg, {tg: r.tg, last: 0, n: 0, enc: true, src: r.src, old: true}).get(r.tg); g.n++; g.last = Math.max(g.last, r.t); if (g.old) { g.enc = g.enc && r.enc; g.src = r.src; } }
  return [...out.values()].sort((a, b) => !!b.active - !!a.active || b.last - a.last);
}
function drawTgs() {
  const l = groups(), enc = l.filter((g) => g.enc).length;
  $('tgN').textContent = l.length ? `${l.length} heard · ${enc} encrypted` : '';
  setHTML($('tgs'), l.map((g) => `<li data-tg="${g.tg}" tabindex="0" class="${$('fCh').value === String(g.tg) ? 'sel' : ''}"><b class="num${g.enc ? ' muted' : ''}">${g.tg}</b><span class="muted">${g.enc ? 'encrypted' : many(g.n, 'recorded call')}</span>
      <span class="${g.active ? 'air' : 'muted'}">${g.active ? 'on the air' : ago(g.last)}</span></li>`).join('') || '<li class="none muted">None heard yet.</li>');
}
const tgClick = (e) => { const li = e.target.closest('li[data-tg]'); if (li) filterTg($('fCh').value === li.dataset.tg ? '' : li.dataset.tg); };
$('tgs').addEventListener('click', tgClick);
$('tgs').addEventListener('keydown', (e) => { if (e.key === 'Enter') tgClick(e); });

// ------------------------------------------------------------------ timeline (lanes = talkgroups)
const tl = $('timeline'), axis = $('tlAxis'), LEFT = 130, RIGHT = 20, LANE = 26, TOP = 26;
function range() {
  const last = S.recs[S.recs.length - 1], t1 = S.live || !last ? Date.now() / 1000 : last.t + last.secs + 30;
  return [Math.max(last ? Math.min(S.recs[0].t - 30, t1 - 600) : t1 - 600, t1 - 3 * 3600), t1];
}
let TL = null;                              // {x(t), W, t0, t1} as last drawn
function drawTimeline() {
  if (S.follow || S.cursor == null) S.cursor = range()[1];
  const [t0, t1] = range(), W = Math.max(760, $('tlBox').clientWidth), recs = S.recs.filter((r) => r.t + r.secs >= t0 && !r.enc);
  const enc = (S.trunk.talkgroups || []).filter((g) => g.enc).map((g) => [g.tg, (g.times || []).filter((t, i, l) => t >= t0 && t <= t1 && counted(t) && !(t - l[i - 1] < 1))]).filter(([, l]) => l.length);
  const tgs = [...new Set([...recs.map((r) => r.tg), ...enc.map(([tg]) => tg)])].sort((a, b) => a - b), lane = new Map(tgs.map((g, i) => [g, i])), H = TOP + Math.max(1, tgs.length) * LANE + 10;
  axis.setAttribute('viewBox', `0 0 ${W} ${TOP}`); axis.style.height = `${TOP}px`;      // the time scale stays put above the scrolling rows
  tl.setAttribute('viewBox', `0 ${TOP} ${W} ${H - TOP}`); tl.style.height = `${H - TOP}px`;
  axis.innerHTML = tl.innerHTML = '';
  const x = (s) => LEFT + (s - t0) / (t1 - t0) * (W - LEFT - RIGHT), stepMin = [1, 2, 5, 10, 15, 30, 60].find((m) => (t1 - t0) / 60 / m <= 14) || 60;
  for (let s = Math.ceil(t0 / 60 / stepMin) * stepMin * 60; s <= t1; s += stepMin * 60) {
    el('line', {x1: x(s), x2: x(s), y1: TOP, y2: H - 6, stroke: 'var(--line)', 'stroke-width': 1}, tl);
    el('text', {x: x(s), y: 14, class: 'tick', 'text-anchor': 'middle'}, axis).textContent = hms(s).slice(0, 5);
  }
  for (const [tg, i] of lane) {
    const y = TOP + i * LANE + LANE / 2;
    el('line', {x1: LEFT, x2: W - RIGHT, y1: y, y2: y, stroke: 'var(--line)', 'stroke-width': 1, 'stroke-dasharray': '2 3'}, tl);
    el('text', {x: 12, y: y + 4, class: 'lane'}, tl).textContent = `TG ${tg}`;
  }
  const bar = (tg, a, w, fill, parent) => el('rect', {x: a, y: TOP + lane.get(tg) * LANE + 6, width: w, height: LANE - 12, rx: 2, fill}, parent);
  for (const [tg, l] of enc) for (const t of l) bar(tg, x(t), 3, 'var(--c-alt)', tl);
  for (const r of recs) {
    const a = Math.max(x(r.t), LEFT), g = el('g', {class: 'ev' + (S.sel === r.i ? ' sel' : ''), 'data-i': r.i}, tl);
    bar(r.tg, a, Math.max(3, x(r.t + r.secs) - a), `var(${r.text ? '--c-app' : '--c-other'})`, g);
    el('title', {}, g).textContent = `${hms(r.t)} TG ${r.tg}  ${r.text || '(no words)'}`;
  }
  el('rect', {id: 'tlLater', y: TOP, height: H - TOP, fill: 'var(--bar)', opacity: 0.72, 'pointer-events': 'none'}, tl);
  el('line', {id: 'tlNow', y1: TOP, y2: H - 6, stroke: 'var(--magenta)', 'stroke-width': 2}, tl);
  TL = {x, W, t0, t1}; moveCursor();
}
tl.addEventListener('click', (e) => { const g = e.target.closest('.ev'), r = g && recOf(g.dataset.i); if (r) select(r); });
function moveCursor() {
  if (!TL) return;
  const at = Math.min(TL.t1, Math.max(TL.t0, S.cursor)), x = TL.x(at);
  $('tlNow').setAttribute('x1', x); $('tlNow').setAttribute('x2', x); $('tlLater').setAttribute('x', x); $('tlLater').setAttribute('width', Math.max(0, TL.W - RIGHT - x));
  if (document.activeElement !== $('scrub') || S.follow) $('scrub').value = S.follow ? 1000 : Math.round((at - TL.t0) / (TL.t1 - TL.t0) * 1000);
  $('clock').textContent = hms(S.cursor) + (S.follow && S.live ? ' · live' : '');
}
function goTo(t) { S.cursor = t; let hit = null; for (const r of S.recs) { if (r.t > t) break; if (visible(r)) hit = r; } if (hit && hit.i !== S.sel) { select(hit); S.cursor = t; } moveCursor(); }
$('scrub').addEventListener('input', () => { const [a, b] = range(); S.follow = +$('scrub').value >= 1000; goTo(a + $('scrub').value / 1000 * (b - a)); });
let playing = null;
$('play').addEventListener('click', () => {
  if (playing) { clearInterval(playing); playing = null; $('play').textContent = 'Play'; return; }
  const [a, b] = range();
  if (S.follow || S.cursor >= b - 1) S.cursor = a;
  S.follow = false; $('play').textContent = 'Pause';
  playing = setInterval(() => {                        // the whole range in a minute
    const [p, q] = range(), t = S.cursor + (q - p) / 600;
    if (t >= q) { clearInterval(playing); playing = null; S.follow = true; $('play').textContent = 'Play'; }
    goTo(Math.min(t, q));
  }, 100);
});
new ResizeObserver(drawTimeline).observe($('tlBox'));

// ------------------------------------------------------------------ live (sdrapp/p25live.py)
// dsd-fme follows the trunk to each clear call; Listen plays what it decodes. "Follow activity" stays with the
// call it is playing and moves on when that goes quiet; a talkgroup plays only that one.
// lead: how far ahead audio is scheduled. It starts at 0.25 s and grows (to 1 s) each time a piece arrives too late
// to play on time (a gap), so a jittery link (remote, through Funnel) stops stuttering; it eases back after a quiet minute.
const LEAD_MIN = 0.25, LEAD_MAX = 1.0;
const live = {ctx: null, gain: null, ws: null, next: 0, on: false, heard: 0, lead: LEAD_MIN, lastRx: 0, lastLate: 0};
function liveConnect() {
  if (live.ws) { const w = live.ws; live.ws = null; w.onmessage = w.onclose = null; w.close(); }
  if (!live.on) return;
  const tg = $('chan').value;
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/p25/audio' + (tg ? `?tg=${tg}` : ''));
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    const rate = new DataView(e.data).getUint32(0, true), pcm = new Int16Array(e.data, 4);
    if (!pcm.length) return;
    let loud = 0; for (let i = 0; i < pcm.length; i += 8) loud = Math.max(loud, Math.abs(pcm[i]));
    if (loud > 200) live.heard = Date.now();
    const buf = live.ctx.createBuffer(1, pcm.length, rate), out = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    const src = live.ctx.createBufferSource(); src.buffer = buf; src.connect(live.gain);
    const now = live.ctx.currentTime, gap = now - live.lastRx;
    live.lastRx = now;
    if (live.next < now + 0.02) {
      // ran dry: mid-stream (pieces were arriving) it was a late piece, so keep more in reserve from now on
      if (gap < 0.5) { live.lead = Math.min(LEAD_MAX, live.lead + 0.15); live.lastLate = now; }
      live.next = now + live.lead;
    } else if (live.next > now + live.lead + 1.0) live.next = now + live.lead;     // too far behind: catch up
    if (now - live.lastLate > 60 && live.lead > LEAD_MIN) { live.lead = Math.max(LEAD_MIN, live.lead - 0.05); live.lastLate = now; }
    src.start(live.next); live.next += buf.duration;
  };
  ws.onclose = () => { if (live.ws === ws && live.on) setTimeout(liveConnect, 1000); };
  live.ws = ws;
}
function liveOff() {                     // another page or a recorded call started playing
  if (!live.on) return;
  live.on = false; liveConnect(); drawLive();
}
// the talkgroup live listening is following now (null when not listening or nothing clear is on the air)
function followTg() {
  if (!live.on) return null;
  if ($('chan').value) return Number($('chan').value);
  const slots = Object.values(S.trunk.slots || {}).filter((x) => !x.enc).sort((a, b) => (a.age ?? 99) - (b.age ?? 99));
  return Date.now() - live.heard < 6000 && slots.length ? slots[0].tg : null;
}
$('vol').value = keep.get('vol', 1);
$('listen').addEventListener('click', () => {            // Listen gives the radio to this tab (focus.js)
  live.on = !live.on;
  if (live.on) {
    clips.stop(); audioFocus.claim(liveOff); receiverFocus.claim();
    if (!live.ctx) { live.ctx = new AudioContext(); live.gain = live.ctx.createGain(); live.gain.connect(live.ctx.destination); }
    live.ctx.resume(); live.gain.gain.value = +$('vol').value;
  } else audioFocus.release();
  liveConnect(); drawLive();
});
$('chan').addEventListener('change', () => { $('chan').blur(); liveConnect(); drawLive(); });
$('vol').addEventListener('input', () => { keep.set('vol', $('vol').value); if (live.gain) live.gain.gain.value = +$('vol').value; });
function drawLive() {
  $('listen').textContent = live.on ? 'Stop' : 'Listen'; $('listen').classList.toggle('on', live.on);
  const l = groups().filter((g) => !g.enc).sort((a, b) => b.n - a.n || a.tg - b.tg), cur = $('chan').value;
  setOptions($('chan'), '<option value="">Follow activity</option>' + l.map((g) => `<option value="${g.tg}">TG ${g.tg}${g.n ? ` · ${many(g.n, 'call')}` : ''}</option>`).join('')
    + (cur && !l.some((g) => String(g.tg) === cur) ? `<option value="${esc(cur)}">TG ${esc(cur)}</option>` : ''));
  const tg = followTg();
  $('now').textContent = !live.on ? '' : Date.now() - live.heard < 1500 ? `Playing${tg != null ? ` TG ${tg}` : ''}` : tg != null ? `TG ${tg}: waiting for a reply` : 'Waiting for a clear call';
}
setInterval(drawLive, 500);
let noteTimer = null;
function note(text) { $('note').textContent = text; clearTimeout(noteTimer); noteTimer = setTimeout(() => { $('note').textContent = ''; }, 8000); }
function listenTo(tg) {
  tg = String(tg); $('chan').blur();
  if (![...$('chan').options].some((o) => o.value === tg)) $('chan').add(new Option(`TG ${tg}`, tg));
  $('chan').value = tg;
  if (live.on) { liveConnect(); drawLive(); } else $('listen').click();
}

// ------------------------------------------------------------------ situation summary (sdrapp/summary.py)
// A local model reads the session's transcripts on request; the page polls while it writes.
// md(): summary.js
const SUM = {timer: null, shown: undefined, layer: null, marks: {}};
const KIND_LABEL = {fire: 'Fire', medical: 'Medical', police: 'Police', transit: 'Transit', traffic: 'Traffic', other: 'Other'};

// opening view: this page's own (the Bay) when the receiver is there, else its locator (window.regionView, /api/region.js)
const P25_VIEW = (window.regionView ? regionView(37.33, -121.92, 11) : {lat: 37.33, lon: -121.92, zoom: 11});

// The incidents of the report on an OpenStreetMap map: numbered pins matching the numbers on the report's incident
// bullets; filled = ongoing or unclear, hollow = resolved, dashed ring = placed only by its street.
function makeMap() {
  const m = L.map('map', {zoomSnap: 0.25, zoomDelta: 0.5, scrollWheelZoom: false}).setView([P25_VIEW.lat, P25_VIEW.lon], P25_VIEW.zoom);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {      // darkened by CSS in dark mode
    maxZoom: 18, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(m);
  SUM.layer = L.layerGroup().addTo(m);
  // As the spectrum: after a click on the map the wheel zooms it; else it scrolls the page
  document.addEventListener('pointerdown', (e) => { const on = !!e.target.closest('#map'); m.scrollWheelZoom[on ? 'enable' : 'disable'](); $('map').classList.toggle('wheel', on); }, true);
  new ResizeObserver(() => m.invalidateSize()).observe($('map'));
  return m;
}
const map = typeof L === 'undefined' ? null : makeMap();
function selectPin(n, from) {
  for (const [k, mk] of Object.entries(SUM.marks)) mk.getElement()?.querySelector('.pin')?.classList.toggle('sel', +k === n);
  document.querySelectorAll('#sumText li[data-n]').forEach((li) => li.classList.toggle('sel', +li.dataset.n === n));
  const mk = SUM.marks[n];
  if (from === 'list' && mk) { $('map').scrollIntoView({block: 'nearest', behavior: 'smooth'}); map.flyTo(mk.getLatLng(), Math.max(map.getZoom(), 14), {duration: 0.6}); mk.openPopup(); }
  if (from === 'map') {                       // bring its bullet into view inside the report's own scroll box
    const li = document.querySelector(`#sumText li[data-n="${n}"]`), box = $('sumText');
    if (li) box.scrollTo({top: li.offsetTop - box.offsetTop - 40, behavior: 'smooth'});
  }
}
function drawPins(last) {
  // the map is always on: empty until there is a summary, then its pins (replaced with each new summary)
  if (!map) { $('pinNote').textContent = 'The map library didn\'t load.'; return; }
  SUM.layer.clearLayers(); SUM.marks = {};
  if (!last) {
    map.setView([P25_VIEW.lat, P25_VIEW.lon], P25_VIEW.zoom);
    $('pinLegend').innerHTML = '';
    $('pinNote').textContent = 'Summarize, below, puts its incidents here';
    return;
  }
  const pins = last.pins || [];
  // number the report's incident bullets like their pins
  const h = [...document.querySelectorAll('#sumText h3')].find((x) => /incident/i.test(x.textContent));
  const items = h && h.nextElementSibling && h.nextElementSibling.tagName === 'UL' ? [...h.nextElementSibling.children] : [];
  items.forEach((li, i) => {
    const p = pins.find((x) => x.n === i + 1);
    if (!p) return;
    li.dataset.n = p.n;
    li.insertAdjacentHTML('afterbegin', `<span class="pinno k-${p.kind} s-${p.status}${p.lat == null ? ' nopin' : ''}" title="${p.lat == null ? 'not on the map' : 'on the map'}">${p.n}</span>`);
    if (p.lat != null) { li.classList.add('pinned'); li.addEventListener('click', () => selectPin(p.n, 'list')); }
  });
  const placed = pins.filter((p) => p.lat != null);
  for (const p of placed) {
    const icon = L.divIcon({className: 'pin-ic k-' + p.kind, iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -12],
      html: `<span class="pin s-${p.status}${p.approx ? ' approx' : ''}">${p.n}</span>`});
    SUM.marks[p.n] = L.marker([p.lat, p.lon], {icon, title: `${p.n}. ${p.what}`, zIndexOffset: p.status === 'resolved' ? 0 : 100})
      .bindPopup(`<b>${p.n}. ${esc(p.what)}</b><br>${esc(p.where)}<br><span style="color:var(--muted)">${esc(p.time)} · ${esc(KIND_LABEL[p.kind] || p.kind)} · ${esc(p.status)}${p.approx ? ' · approximate (street only)' : ''}</span>`)
      .on('click', () => selectPin(p.n, 'map')).addTo(SUM.layer);
  }
  if (placed.length) map.fitBounds(L.latLngBounds(placed.map((p) => [p.lat, p.lon])).pad(0.15), {maxZoom: 14});
  const kinds = [...new Set(pins.map((p) => p.kind))];
  $('pinLegend').innerHTML = kinds.map((k) => `<span class="k-${k}"><i></i>${KIND_LABEL[k] || k}</span>`).join('')
    + (pins.length ? '<span class="k-other"><i class="hollow"></i>resolved</span><span><i class="dash"></i>street only</span>' : '');
  const missed = pins.filter((p) => p.lat == null);
  $('pinNote').innerHTML = last.pins_error ? `Map: ${esc(last.pins_error)} <button type="button" id="pinGo" class="small">Try again</button>`
    : !last.pins ? `This summary isn't on the map yet. <button type="button" id="pinGo" class="small">Pin incidents</button>`
    : !pins.length ? 'No incidents to place.'
    : `${placed.length} of ${pins.length} incidents placed`;
  $('pinNote').title = missed.length ? `Couldn't place: ${missed.map((p) => `${p.n} (${p.where || 'no place given'})`).join(', ')}` : '';
  const go = $('pinGo');
  if (go) go.addEventListener('click', async () => {
    go.disabled = true;
    const r = await fetch(`/api/p25/summary/pins?session=${encodeURIComponent(last.session || S.session)}`, {method: 'POST'}).catch(() => null);
    if (r && !r.ok) $('sumNote').textContent = 'Map: ' + ((await r.json().catch(() => ({}))).detail || r.statusText);
    pollSummary();
  });
}
function drawSummary(st) {
  const job = st.job, last = st.last, busy = st.busy;
  $('sumGo').disabled = busy;
  $('sumGo').textContent = busy ? 'Summarizing…' : 'Summarize';
  if (busy && !job) $('sumNote').textContent = 'Another summary is being written; this one can start after it.';
  else if (busy) {
    $('sumNote').innerHTML = `<b>●</b> ${esc(job.step)} · ${job.calls} transmissions · ${Math.round(Date.now() / 1000 - job.started)} s`;
  } else if (job && job.state === 'error') {
    $('sumNote').textContent = 'Summary failed: ' + job.step;
  } else {
    $('sumNote').textContent = last ? (last.session ? `From session ${last.session} (no summary in this one yet; Summarize writes one): ` : '')
      + `${last.span} · written ${last.session ? new Date(last.made * 1000).toLocaleString() : hms(last.made)} in ${last.took_sec} s by ${last.model}`
      : 'Writes up incidents, units and places from the transcripts.';
  }
  const key = last ? `${last.session || ''}:${last.made}:${last.pins ? last.pins.length : '-'}:${last.pins_error || ''}` : null;
  clearTimeout(SUM.timer);
  if (busy) SUM.timer = setTimeout(pollSummary, 1500);       // before drawing: a drawing error mustn't stop the polls
  if (key !== SUM.shown) { $('sumText').innerHTML = last ? md(last.text) : ''; SUM.shown = key; drawPins(last); }
}
async function pollSummary() {
  try { drawSummary(await api('/api/p25/summary?session=' + encodeURIComponent(S.session))); } catch (e) { /* sdrapp restarting */ }
}
$('sumGo').addEventListener('click', async () => {
  $('sumGo').disabled = true;
  try {
    const r = await fetch(`/api/p25/summary?session=${encodeURIComponent(S.session)}&minutes=${$('sumSpan').value}`, {method: 'POST'});
    if (!r.ok) $('sumNote').textContent = 'Summary: ' + ((await r.json().catch(() => ({}))).detail || r.statusText);
  } catch (e) { $('sumNote').textContent = 'Summary: ' + e.message; }
  pollSummary();
});

// ------------------------------------------------------------------ data
async function loadSession(name) {
  const info = await api('/api/p25' + (name ? `?session=${encodeURIComponent(name)}` : ''));
  Object.assign(S, {session: info.session, sel: null, open: null, follow: true, cursor: null}); SUM.shown = undefined;
  $('session').innerHTML = info.sessions.map((s) => `<option ${s === info.session ? 'selected' : ''}>${esc(s)}</option>`).join('');
  await poll(); pollSummary();
}
async function poll() {
  const name = S.session;
  try {
    const q = `?session=${encodeURIComponent(name)}`, info = await api('/api/p25' + q);
    // the voice session restarted: its new session is the live one (unless an old one was picked to read)
    if (!info.live && !S.picked && (await api('/api/p25')).session !== name) return loadSession();
    const [trunk, threads] = await Promise.all([api('/api/p25/trunk' + q), api(`/api/p25/threads${q}&limit=${CALLS}`)]);
    if (name !== S.session) return;                      // another was picked meanwhile
    Object.assign(S, {live: info.live, status: info.status || {}, trunk, threads}); take();
  } catch (e) { setHTML($('log'), `<li class="none muted">No P25 session yet: ${esc(down || e.message)}</li>`); }
}
function take() {
  S.recs = S.threads.flatMap((th) => { th.calls = th.calls.filter((c) => counted(c.t)); for (const c of th.calls) { c.i = c.clip; c.th = th; } return th.calls; }).sort((a, b) => a.t - b.t);
  $('nTx').textContent = S.recs.filter((r) => !r.enc).length + (S.recs.length >= CALLS ? '+' : '');
  setOptions($('fCh'), '<option value="">all talkgroups</option>' + [...new Set(S.recs.map((r) => r.tg))].sort((a, b) => a - b).map((g) => `<option value="${g}">TG ${g}</option>`).join('')
    + ($('fCh').value && !S.recs.some((r) => String(r.tg) === $('fCh').value) ? `<option value="${esc($('fCh').value)}">TG ${esc($('fCh').value)}</option>` : ''));
  drawSys(); drawLog(); drawTgs(); drawLive(); drawTimeline();
}
function drawSys() {
  const t = S.trunk, sys = t.system || {}, err = S.live && (t.error || (S.status.p25 && S.status.p25.error));
  $('sys').textContent = err || (!S.live || !t.running ? '' : t.locked ? `Control channel ${mhz(t.cc_hz)} MHz` : 'Looking for the control channel…');
  $('sys').title = sys.wacn ? `System: WACN ${sys.wacn}, SYS ${sys.sysid}, NAC ${sys.nac}, site ${parseInt(sys.site, 10)}` : '';
}
if (window.statsReset) statsReset.onChange(() => poll());
$('session').addEventListener('change', () => { S.picked = $('session').selectedIndex > 0; $('session').blur(); loadSession($('session').value); });

// ------------------------------------------------------------------ the spectrum (bandscope.js)
// Names stand on the voice channels: the talkgroups on each now, else the last one there in five minutes; and the control channel.
const BAND = [769e6, 775.2e6], STEP = 6250, NAME_S = 300, onScreen = () => $('scope').clientWidth > 0 && !document.hidden;
const hzOf = (tg) => {                                     // where a talkgroup is talking, or last was
  const slot = Object.entries(S.trunk.slots || {}).filter(([, x]) => x.tg === tg).sort((a, b) => a[1].age - b[1].age)[0], v = slot && (S.trunk.voice || []).find((x) => String(x.k) === slot[0].split(':')[0]);
  return v ? v.hz : ((S.trunk.talkgroups || []).find((g) => g.tg === tg) || {}).hz;
};
function chanNames() {
  const t = S.trunk, now = Date.now() / 1000; if (!S.live || !t.running) return [];
  const air = new Set(onAir().map((x) => x.tg)), cur = followTg(), at = new Map();
  for (const g of t.talkgroups || []) {
    const on = g.active || air.has(g.tg), hz = on || g.tg === cur ? hzOf(g.tg) : g.hz;
    if (!hz || (!on && g.tg !== cur && now - g.last > NAME_S)) continue;
    if (!at.has(hz)) at.set(hz, []); at.get(hz).push({...g, on});
  }
  const out = t.cc_hz ? [{f: t.cc_hz, text: 'Control', on: false, play: false, db: 20, age: 0, tgs: []}] : [];
  for (const [f, l] of at) {
    l.sort((a, b) => (b.tg === cur) - (a.tg === cur) || b.on - a.on || a.enc - b.enc || b.last - a.last);
    const on = l.filter((g) => g.on), put = on.length ? on.slice(0, 2) : l.slice(0, 1);
    out.push({f, text: put.map((g) => `TG ${g.tg}${g.enc ? ' (encrypted)' : ''}`).join(', '), on: on.length > 0, play: l.some((g) => g.tg === cur), db: 20, age: on.length ? 0 : Math.min(1, Math.max(0, (now - l[0].last) / NAME_S)), tgs: put});
  }
  return out;
}
function pick(f) {
  const n = chanNames().find((x) => Math.abs(x.f - f) <= STEP), g = n && n.tgs.find((x) => !x.enc);
  if (g) listenTo(g.tg);
  else note(!n ? 'Voice is on the named channels: click one, or pick a talkgroup.' : n.tgs.length ? `TG ${n.tgs[0].tg} is encrypted: it can't be heard.` : 'The control channel carries data, no voice.');
}
const here = () => (where.live || []).includes('p25');
let where = null, coming = 0, down = '';                              // where the B210 is (sdrapp/ownership.py); coming: until when it may be on its way
async function look() { if (!onScreen()) return; try { where = await api('/api/voice/focus'); down = ''; } catch (e) { down = /B210|RX888/.test(e.message) ? e.message : ''; if (down) where = null; } if (where && here()) coming = 0; }
setInterval(look, 2000); look(); addEventListener('receiver', look);
function awayText() {
  if (!where) return down;                                // the receiver is missing or starting
  if (here()) return '';
  if (Date.now() < coming) return 'Tuning the B210…';
  if (where.busy) return `B210 is busy: ${where.busy}`;
  const tab = where.owner && where.owner !== receiverFocus.me ? (where.label || '').replace(/^the | tab$/g, '') : '';
  return `B210 is ${tab ? `on ${tab}` : 'elsewhere'}. Click to tune here.`;
}
const scope = BandScope({lo: BAND[0], hi: BAND[1], step: STEP, minSpan: 100e3, shown: onScreen, names: chanNames, away: awayText, onPick: pick,
  passband: () => { const tg = followTg(), f = tg != null && hzOf(tg); return f ? [f - 6250, f + 6250] : null; },
  onBring: async () => { if (Date.now() < coming || (where && where.busy)) return; coming = Date.now() + 15000; const no = await receiverFocus.claim(); if (no) { coming = 0; note(no); } look(); }});
$('zin').addEventListener('click', () => scope.zoom(0.5)); $('zout').addEventListener('click', () => scope.zoom(2)); $('zall').addEventListener('click', scope.all);
$('speed').addEventListener('change', () => { scope.every = +$('speed').value; });
$('theme').append(specTheme.button());
loadSession().catch(() => poll()).finally(() => setInterval(poll, 2000));

// One action from a key or the dial (controller.js in the tab shell), and a line for its display
window.rxControl = (a) => {
  switch (a) {
    case 'chan_next': case 'chan_prev': case 'tune_up': case 'tune_down': case 'tune_up_fast': case 'tune_down_fast': {
      const l = groups().filter((g) => !g.enc).map((g) => g.tg).sort((x, y) => x - y), cur = +$('chan').value; if (!l.length) return 'No talkgroup heard yet';
      const tg = /next|up/.test(a) ? l.find((x) => x > cur) ?? l[0] : l.filter((x) => x < cur).at(-1) ?? l.at(-1); listenTo(tg); return `TG ${tg}`; }
    case 'zoom_in': scope.zoom(0.8); return 'Zoom in'; case 'zoom_out': scope.zoom(1.25); return 'Zoom out';
    case 'vol_up': case 'vol_down': $('vol').value = +$('vol').value + (a === 'vol_up' ? 0.05 : -0.05); $('vol').dispatchEvent(new Event('input')); return `Volume ${Math.round($('vol').value * 100)}%`;
    case 'listen': $('listen').click(); return live.on ? 'Listening' : 'Stopped';
  }
  return null;
};
