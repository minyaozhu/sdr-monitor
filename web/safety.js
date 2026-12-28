// SPDX-License-Identifier: GPL-3.0-or-later
// Public safety, UHF voice and Maritime, laid out as the Airband tab: the band live as one spectrum (bandscope.js), a map (incidents,
// the places UHF calls name, or ships: marine.js), voice_session.py's transmissions as a transcript, and a timeline that plays back.
'use strict';

// Refill a <select> only when its options change, and never while it is open (focused): the pages redraw
// every few hundred ms, and replacing the options under an open menu closes it and loses the choice.
function setOptions(sel, html) {
  if (sel.dataset.opts === html || document.activeElement === sel) return;
  const prev = sel.value;
  sel.innerHTML = html; sel.dataset.opts = html;
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

const $ = (id) => document.getElementById(id);
const api = async (p) => { const r = await fetch(p); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText); return r.json(); };
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};
const hms = (t) => new Date(t * 1000).toLocaleTimeString([], {hour12: false});
const mhz = (f) => (f / 1e6).toFixed(4);
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
// DMR and NXDN (UHF, sdrapp/dmr.py, nxdn.py): calls in the clear are decoded to speech, encrypted ones only logged
const decoded = (r) => r.mode === 'DMR' || r.mode === 'NXDN';
const digitalNote = (r) => (decoded(r) ? (r.enc ? `encrypted ${r.mode} call (not decoded)` : `${r.mode} call, not decoded: it never said whether it was encrypted`)
  : 'digital transmission (not decoded)');
const secs = (r) => (r.voice_sec ?? r.t1 - r.t0).toFixed(1);
const dmrName = (r) => (decoded(r) ? ` · ${r.mode}${r.tg != null ? ' TG ' + r.tg : ''}` : '');
const chName = (f) => `${mhz(f)}${psLabel(f) ? ' ' + psLabel(f) : ''}`;

// The same page serves public safety (safety.html), UHF business radio (uhfvoice.html) and marine radio (marine.html): <html data-service>.
const SVC = document.documentElement.dataset.service || 'safety';
const ASK = SVC !== 'safety' ? '?radio=b210' : '';      // safety.html's own fetch says which radio
const INCIDENTS = SVC === 'safety', MARINE = SVC === 'marine';      // incidents: police and CHP codes and highway places
const S = {session: null, raw: [], recs: [], after: -1, status: {}, live: false, sel: null, open: null, follow: true, cursor: null};
const clips = clipPlayer({
  url: (r) => `/api/${SVC}/clip/${S.session}/${r.clip}`,
  next: (r) => S.recs.find((x) => x.t0 > r.t0 && visible(x) && !(decoded(x) && x.kind === 'digital')) || null,      // play on: the next one in time
  onStart: () => listenOff(),
  list: '#log, #incTl',
});

// text with radio codes marked and explained on hover
function marked(text) {
  let h = esc(text);
  for (const [raw, k, meaning] of psCodes(text)) {
    h = h.replace(new RegExp(`\\b${raw.replace(/[-\s]/g, '[- ]?')}\\b`, 'i'), (m) => `<abbr class="code" title="${esc(k + ': ' + meaning)}">${m}</abbr>`);
  }
  return h;
}

// ------------------------------------------------------------------ transcript log
function visible(r) {
  if (r.kind === 'digital' && !$('fDigital').checked) return false;
  if (r.kind !== 'digital' && !r.text && !$('fEmpty').checked) return false;
  if ($('fCh').value && String(Math.round(r.freq_hz)) !== $('fCh').value) return false;
  const q = $('fFind').value.trim().toLowerCase();
  return !q || (r.text || '').toLowerCase().includes(q) || (r.text_atc || '').toLowerCase().includes(q);
}
function drawLog() {
  const items = S.recs.filter(visible).slice(-400).reverse();
  setHTML($('log'), items.map((r) => `<li data-i="${r.i}" class="${S.sel === r ? 'sel' : ''}">${decoded(r) && r.kind === 'digital' ? '<span></span>' : clips.button(r)}<span class="num muted">${hms(r.t0)}</span>
    <span class="num muted">${esc(psShort(r.freq_hz))}</span><span class="said${r.kind !== 'digital' && r.text ? '' : ' muted'}">${r.kind === 'digital' ? digitalNote(r) : r.text ? marked(r.text) : '(no words)'}</span>${S.open === r.i ? more(r) : ''}</li>`).join('')
    || '<li class="none muted">Nothing yet.</li>');
}
// A clicked line opens: the channel, the other reading, what its codes mean, and its incident
function more(r) {
  const act = INCIDENTS && psActivity(r.text, r.text_atc), codes = [...new Map([...psCodes(r.text), ...psCodes(r.text_atc)].map((c) => [c[1], c])).values()], inc = I.byI.get(r.i);
  return `<div class="more"><span>${esc(chName(r.freq_hz))} · ${secs(r)} s · +${r.peak_db} dB${r.tg != null ? ` · ${r.mode} talkgroup ${r.tg}, radio ${r.src}${r.slot ? `, slot ${r.slot}` : ''}` : ''}</span>${act ? `<span>${esc(act)}</span>` : ''}
    ${r.text_atc && r.text_atc !== r.text ? `<span>With ${MARINE ? 'marine' : 'police'} words hinted: “${marked(r.text_atc)}”</span>` : ''}${codes.length ? `<span>${codes.map(([, k, m]) => esc(`${k} = ${m}`)).join(', ')}</span>` : ''}
    ${inc ? `<button type="button" class="toInc" data-id="${esc(inc.id)}">${esc(inc.label)}${inc.place ? ' at ' + esc(inc.place.label) : ''}</button>` : ''}</div>`;
}
$('log').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]'), r = li && S.recs.find((x) => x.i === +li.dataset.i); if (!r) return;
  if (e.target.closest('.clipplay')) { clips.toggle(r); if (S.sel !== r) select(r, false); return; }
  const go = e.target.closest('.toInc'); if (go) { selectIncident(go.dataset.id, true); return; }
  if (e.target.closest('.more') || String(getSelection())) return;       // reading or copying it
  S.open = S.open === r.i ? null : r.i; select(r, true); drawLog();
});
$('playOn').addEventListener('change', (e) => { clips.playOn = e.target.checked; });
for (const id of ['fCh', 'fDigital', 'fEmpty']) $(id).addEventListener('change', () => { $(id).blur(); drawLog(); });
$('fFind').addEventListener('input', drawLog);

function select(r, pan) {
  S.sel = r;
  if (!(S.follow && S.live)) S.cursor = r.t0 + 0.5;
  const inc = I.byI.get(r.i);
  if (inc && I.sel !== inc.id) selectIncident(inc.id, pan);
  if (!INCIDENTS) drawMap(pan);
  for (const li of document.querySelectorAll('#log li, #incTl li')) li.classList.toggle('sel', +li.dataset.i === r.i);
  for (const g of tl.querySelectorAll('.ev')) g.classList.toggle('sel', +g.dataset.i === r.i);
  const L = $('log'), li = L.querySelector(`li[data-i="${r.i}"]`);          // the list only: the page stays where it is
  if (li) { const a = li.getBoundingClientRect(), b = L.getBoundingClientRect(); if (a.top < b.top || a.bottom > b.bottom) L.scrollTop += a.top - b.top - b.height / 3; }
  moveCursor();
}

// Reset stats: the page shows only what came after the reset (S.raw keeps everything fetched, S.recs is shown)
const afterReset = (raw) => (window.statsReset ? raw.filter((r) => statsReset.keep(r.t0)) : raw);
function drawCounts() {
  $('nTx').textContent = S.recs.length;
  $('nCh').textContent = new Set(S.recs.map((r) => Math.round(r.freq_hz))).size;
}
if (window.statsReset) statsReset.onChange(() => {
  S.recs = afterReset(S.raw);
  if (S.sel && !S.recs.includes(S.sel)) S.sel = null;
  drawCounts(); drawLog(); drawChans(); drawTimeline();
  drawMap();
});

// ------------------------------------------------------------------ timeline (lanes = channels)
const tl = $('timeline'), axis = $('tlAxis'), LEFT = 210, RIGHT = 20, LANE = 30, TOP = 26;
function range() {
  const now = Date.now() / 1000, last = S.recs[S.recs.length - 1], t1 = S.live || !last ? now : last.t1 + 30;
  return [Math.max(last ? Math.min(S.recs[0].t0 - 30, t1 - 600) : t1 - 600, t1 - 3 * 3600), t1];
}
let TL = null;                              // {x(t), W, H} as last drawn
function drawTimeline() {
  if (S.follow || S.cursor == null) S.cursor = range()[1];
  const [t0, t1] = range(), W = Math.max(760, $('tlBox').clientWidth), recs = S.recs.filter((r) => r.t1 >= t0);
  const freqs = [...new Set(recs.map((r) => Math.round(r.freq_hz)))].sort((a, b) => a - b), lane = new Map(freqs.map((f, i) => [f, i])), H = TOP + Math.max(1, freqs.length) * LANE + 10;
  axis.setAttribute('viewBox', `0 0 ${W} ${TOP}`); axis.style.height = `${TOP}px`;      // the time scale stays put above the scrolling rows
  tl.setAttribute('viewBox', `0 ${TOP} ${W} ${H - TOP}`); tl.style.height = `${H - TOP}px`;
  axis.innerHTML = tl.innerHTML = '';
  const x = (s) => LEFT + (s - t0) / (t1 - t0) * (W - LEFT - RIGHT), stepMin = [1, 2, 5, 10, 15, 30, 60].find((m) => (t1 - t0) / 60 / m <= 14) || 60;
  for (let s = Math.ceil(t0 / 60 / stepMin) * stepMin * 60; s <= t1; s += stepMin * 60) {
    el('line', {x1: x(s), x2: x(s), y1: TOP - 6, y2: H - 6, stroke: 'var(--line)', 'stroke-width': 1}, tl);
    el('text', {x: x(s), y: 14, class: 'tick', 'text-anchor': 'middle'}, axis).textContent = hms(s).slice(0, 5);
  }
  freqs.forEach((f, li) => {
    const y = TOP + li * LANE + LANE / 2, sub = PS_CHANNELS[psKey(f)] || '';
    el('line', {x1: LEFT, x2: W - RIGHT, y1: y, y2: y, stroke: 'var(--line)', 'stroke-width': 1, 'stroke-dasharray': '2 3'}, tl);
    el('text', {x: 12, y: sub ? y - 1 : y + 4, class: 'lane'}, tl).textContent = mhz(f);
    if (sub) el('text', {x: 12, y: y + 11, class: 'lanesub'}, tl).textContent = sub;
  });
  for (const r of recs) {
    const c = r.kind === 'digital' ? '--c-alt' : r.text ? '--c-app' : '--c-other', a = Math.max(x(r.t0), LEFT);
    const g = el('g', {class: 'ev' + (S.sel === r ? ' sel' : ''), 'data-i': r.i}, tl);
    el('rect', {x: a, y: TOP + lane.get(Math.round(r.freq_hz)) * LANE + 7, width: Math.max(3, x(r.t1) - a), height: LANE - 14, rx: 2, fill: `var(${c})`}, g);
    el('title', {}, g).textContent = `${hms(r.t0)} ${mhz(r.freq_hz)}  ${r.kind === 'digital' ? '(digital)' : r.text || '(no words)'}`;
  }
  el('rect', {id: 'tlLater', y: TOP, height: H - TOP, fill: 'var(--bar)', opacity: 0.72, 'pointer-events': 'none'}, tl);
  el('line', {id: 'tlNow', y1: TOP, y2: H - 6, stroke: 'var(--magenta)', 'stroke-width': 2}, tl);
  TL = {x, W, t0, t1}; moveCursor();
}
tl.addEventListener('click', (e) => { const g = e.target.closest('.ev'), r = g && S.recs.find((x) => x.i === +g.dataset.i); if (r) select(r, true); });
function moveCursor() {                     // what comes after it is dimmed, and not on the map yet
  if (!TL) return;
  const at = Math.min(TL.t1, Math.max(TL.t0, S.cursor)), x = TL.x(at);
  $('tlNow').setAttribute('x1', x); $('tlNow').setAttribute('x2', x); $('tlLater').setAttribute('x', x); $('tlLater').setAttribute('width', Math.max(0, TL.W - RIGHT - x));
  if (document.activeElement !== $('scrub') || S.follow) $('scrub').value = S.follow ? 1000 : Math.round((at - TL.t0) / (TL.t1 - TL.t0) * 1000);
  $('clock').textContent = hms(S.cursor) + (S.follow && S.live ? ' · live' : '');
  drawMap();
}
const lastAt = (t) => { let hit = null; for (const r of S.recs) { if (r.t0 > t) break; if (visible(r)) hit = r; } return hit; };
function goTo(t) { S.cursor = t; const r = lastAt(t); if (r && r !== S.sel) { select(r, false); S.cursor = t; } moveCursor(); }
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

// ------------------------------------------------------------------ listen (follow activity)
const audio = {ctx: null, gain: null, ws: null, next: 0, ssrc: null, on: false, lastKey: 0, den: null, rate: 0};
const keep = {get(k, d) { try { return localStorage.getItem(`${SVC}.${k}`) ?? d; } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem(`${SVC}.${k}`, v); } catch (e) { /* private window */ } }};
$('nr').value = keep.get('denoise', '18'); $('vol').value = keep.get('vol', 1);
$('nr').addEventListener('change', () => { keep.set('denoise', $('nr').value); for (const d of [audio.den, calls.den]) if (d) d.floor = +$('nr').value; });
const HANG_MS = 4000;
// Follow activity, tuned for FM dispatch: stay on the channel being heard through the pauses of a
// conversation (HANG_MS after it goes quiet, so a unit's reply comes through on it), and only move to a
// channel that has been on the air for MIN_KEY_MS without a break, so data bursts and kerchunks on the
// low band don't pull the audio around.
const MIN_KEY_MS = 800;
const keyedSince = {};                      // frequency -> when it was first seen keyed in this run of key-ups
function trackKeys() {
  const keyed = S.status.keyed || {}, now = Date.now();
  for (const f of Object.keys(keyedSince)) if (keyed[f] == null) delete keyedSince[f];
  for (const f of Object.keys(keyed)) if (!(f in keyedSince)) keyedSince[f] = now;
}
const keyedLongEnough = (f) => f in keyedSince && Date.now() - keyedSince[f] >= MIN_KEY_MS;

// Maritime: the NOAA weather stations have channels too, always on the air. {freq: dB} of those heard, this far above the floor
const WX_DB = 8, voiceCh = () => S.status.channels || {}, weather = () => (MARINE && S.status.weather) || {}, channels = () => ({...weather(), ...voiceCh()});
const wxHeard = () => Object.fromEntries(Object.entries((MARINE && S.status.weather_db) || {}).filter(([f, db]) => weather()[f] && db >= WX_DB));
function wxBest() {                         // the strongest; the one playing stays unless another is clearly stronger
  const on = wxHeard(), best = Object.keys(on).sort((a, b) => on[b] - on[a])[0], cur = freqOf(audio.ssrc);
  return best ? weather()[on[cur] != null && on[best] - on[cur] < 6 ? cur : best] : null;
}
// a frequency clicked where the voice session has no channel: one of this page's own
const own = {freq: null, ssrc: null, job: 0};
const freqOf = (ssrc) => ssrc != null && ssrc === own.ssrc ? String(own.freq) : Object.entries(channels()).find(([, s]) => s === ssrc)?.[0];
// How often a channel carries speech, from its recent transcripts on this page: the low band has strong
// channels that key up all day with data, tones or carrier and no words (~80 % without speech),
// and following the strongest keyed signal kept landing on them instead of dispatch.
const SPEECH_MIN = MARINE ? 0 : 0.34;       // (marine: calls are rare, each is worth hearing) share of recent transmissions with words, to be worth following
const SAME_HZ = 5e3;                        // a key-up this close to a channel is that channel (grid neighbour)
const NEAR_HZ = 12.5e3;                     // its speech record includes neighbours this close: a wide data
                                            // signal shows up on several grid points, all of them wordless
const CUT_IN = [0.5, 0.7];                  // a channel usually with words (>= 0.7) cuts in on one that rarely has them (< 0.5)
function speechShare(f) {
  const hz = +f; let n = 0, words = 0;
  for (let i = S.recs.length - 1; i >= 0 && n < 40; i--) {
    const r = S.recs[i];
    if (Math.abs(r.freq_hz - hz) > NEAR_HZ) continue;
    n++;
    const t = (r.text || '').trim();
    if (r.kind !== 'digital' && !decoded(r) && t && !t.startsWith('(')) words++;   // DMR: a buzz live, see playCalls
  }
  return (words + 1) / (n + 3);             // a channel not heard yet starts below SPEECH_MIN: it earns its place
}
// DMR can't be played as it arrives (an FM receiver hears a buzz, and whether a call is encrypted is only known
// once it has been read): each call in the clear plays when it has been decoded, a few seconds after it ends.
const isDmr = (f) => (S.status.dmr || []).includes(f);
const calls = {queue: [], src: null, rec: null, den: null, rate: 0};
// An analog call with words that wasn't heard live plays the same way. A channel is only followed once it is known to
// carry speech, so the first call on each (all of them, just after a restart) would otherwise never be heard.
const heard = [];                           // {hz, from, to}: what was playing live, and when (to: null, still)
const heardLive = (r) => heard.some((h) => Math.abs(h.hz - r.freq_hz) <= SAME_HZ && h.from < r.t1 && (h.to ?? Infinity) > r.t0);
function noteHeard(ssrc) {
  const now = Date.now() / 1000, last = heard[heard.length - 1], f = ssrc && audio.on ? freqOf(ssrc) : null;
  if (last && last.to == null) last.to = now;
  if (f) heard.push({hz: +f, from: now, to: null});
  while (heard.length > 100) heard.shift();
}
function queueCalls(recs) {
  if (!audio.on) return;
  const mode = $('chan').value, now = Date.now() / 1000;
  for (const r of recs) {
    if (r.kind !== 'voice' || r.t1 < now - 60) continue;
    if (!decoded(r)) {
      const t = (r.text || '').trim();
      if (mode === 'follow' && r.clip && t && !t.startsWith('(') && !heardLive(r)) calls.queue.push(r);
      continue;
    }
    if (!(r.voice_sec > 0)) continue;
    if (mode === 'follow' ? r.text : String(Math.round(r.freq_hz)) === mode) calls.queue.push(r);
  }
  calls.queue = calls.queue.slice(-8);
  playCalls();
}
async function playCalls() {
  if (calls.rec || !audio.on || !calls.queue.length) return;
  const cur = freqOf(audio.ssrc);
  if (cur && keyedNear(cur, S.status.keyed || {})) return;      // someone is talking live: wait (followTick asks again)
  const r = calls.rec = calls.queue.shift();
  const done = () => { if (calls.rec === r) { calls.rec = calls.src = null; drawChans(); playCalls(); } };
  try {
    const got = await fetch(`/api/${SVC}/clip/${S.session}/${r.clip}`);
    if (!got.ok) throw new Error(got.statusText);
    const buf = await audio.ctx.decodeAudioData(await got.arrayBuffer());
    if (calls.rec !== r || !audio.on) return;
    if (!decoded(r)) {                                    // DMR comes decoded: no hiss to take off
      if (!calls.den || calls.rate !== buf.sampleRate) { calls.den = new Denoiser(buf.sampleRate); calls.rate = buf.sampleRate; }
      calls.den.floor = +$('nr').value; buf.copyToChannel(calls.den.run(buf.getChannelData(0)), 0);
    }
    if (weather()[freqOf(audio.ssrc)]) connect(null);           // the weather waits
    calls.src = audio.ctx.createBufferSource();
    calls.src.buffer = buf; calls.src.connect(audio.gain); calls.src.onended = done; calls.src.start();
    drawChans();
  } catch (e) { done(); }
}
function stopCalls() {
  const s = calls.src;
  calls.queue = []; calls.src = calls.rec = null;
  if (s) { s.onended = null; s.stop(); }
}
const keyedNear = (f, keyed) => Object.keys(keyed).some((k) => Math.abs(+k - +f) <= SAME_HZ);
function wantedSsrc() {
  const ch = channels();
  const mode = $('chan').value;
  if (mode === 'own') return own.ssrc;
  if (mode !== 'follow') return isDmr(mode) ? null : ch[mode];
  const keyed = S.status.keyed || {}, cur = freqOf(audio.ssrc);
  // someone else, on the air long enough and on a channel that usually carries words: the most talkative first
  const on = Object.keys(keyed).filter((f) => ch[f] && keyedLongEnough(f) && speechShare(f) >= SPEECH_MIN
    && !(cur && Math.abs(+f - +cur) <= SAME_HZ))
    .sort((a, b) => speechShare(b) - speechShare(a) || keyed[b] - keyed[a]);
  const curShare = cur ? speechShare(cur) : 0;
  if (cur && on.length && curShare < CUT_IN[0] && speechShare(on[0]) >= CUT_IN[1]) {         // dispatch beats chatter
    audio.lastKey = Date.now(); return ch[on[0]];
  }
  // A channel without words isn't followed, nor stayed on: most of the strong 150-154 MHz signals here are DMR
  // repeaters, which an FM receiver plays as a steady buzz. Better quiet until someone talks.
  const curOk = cur && curShare >= SPEECH_MIN;
  if (curOk && keyedNear(cur, keyed)) { audio.lastKey = Date.now(); return audio.ssrc; }     // still talking
  if (curOk && Date.now() - audio.lastKey < HANG_MS) return audio.ssrc;                       // a pause in the exchange
  if (on.length) { audio.lastKey = Date.now(); return ch[on[0]]; }
  if (MARINE) { const wx = wxBest(); if (wx || weather()[cur]) return wx; }                   // nobody talking: the weather
  if (curOk) return audio.ssrc;                                                               // nothing worth hearing: stay
  const best = Object.keys(voiceCh()).filter((f) => speechShare(f) >= SPEECH_MIN)
    .sort((a, b) => speechShare(b) - speechShare(a))[0];                                      // starting: the most talkative
  return best ? ch[best] : null;
}
// When the page moves to a channel that has just keyed up, the first second or two is already over (it
// waits MIN_KEY_MS, and the status takes up to ~0.6 s to arrive): ask sdrapp for the transmission from its
// start (it keeps the last few seconds of every channel) and play it a little behind real time.
const PREROLL_S = 0.4;                      // before the session's key-up time: the carrier rises within a frame
function keyStart(ssrc) {
  const f = freqOf(ssrc), t0 = f && (S.status.keyed_t0 || {})[f];
  return t0 ? t0 - PREROLL_S : null;
}
function connect(ssrc, since) {
  if (audio.ws) { const w = audio.ws; audio.ws = null; w.onmessage = w.onclose = null; w.close(); }
  audio.ssrc = ssrc; noteHeard(ssrc);
  if (!ssrc || !audio.on) return;
  const q = since ? `?since=${since.toFixed(2)}` : '';
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + `/ws/audio/${ssrc}${q}`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    const rate = new DataView(e.data).getUint32(0, true);
    const pcm = new Int16Array(e.data, 4);
    if (!pcm.length) return;
    const buf = audio.ctx.createBuffer(1, pcm.length, rate), out = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    // One denoiser for all channels, as on Airband. A closed squelch is no noise to learn from
    if (!audio.den || audio.rate !== rate) { audio.den = new Denoiser(rate); audio.rate = rate; audio.den.floor = +$('nr').value; }
    if (pcm.some((v) => v)) buf.copyToChannel(audio.den.run(out), 0);
    const src = audio.ctx.createBufferSource();
    src.buffer = buf; src.connect(audio.gain);
    const now = audio.ctx.currentTime;
    // behind by up to the replayed start of a transmission; it catches up when the channel goes quiet
    if (audio.next < now + 0.05 || audio.next > now + 8.0) audio.next = now + 0.2;
    src.start(audio.next); audio.next += buf.duration;
  };
  ws.onclose = (e) => { if (audio.ws !== ws || !audio.on) return; if (e.code === 4404 && ssrc === own.ssrc) { own.ssrc = null; setTimeout(() => { if (audio.on && $('chan').value === 'own') listenTo(own.freq); }, 1000); return; } setTimeout(() => audio.on && connect(wantedSsrc()), 1000); };
  audio.ws = ws;
}
function listenOff() {                    // another page started playing
  if (!audio.on) return;
  audio.on = false; connect(null); stopCalls();
  $('listen').textContent = 'Listen'; $('listen').classList.remove('on');
}
// Listen gives the radio to this tab (focus.js)
$('listen').addEventListener('click', () => {
  audio.on = !audio.on;
  if (audio.on) { clips.stop(); audioFocus.claim(listenOff); } else audioFocus.release();
  if (audio.on && window.receiverFocus) receiverFocus.claim();
  if (audio.on) {
    if (!audio.ctx) { audio.ctx = new AudioContext(); audio.gain = audio.ctx.createGain(); audio.gain.connect(audio.ctx.destination); }
    audio.ctx.resume(); audio.gain.gain.value = +$('vol').value;
    connect(wantedSsrc());
  } else { connect(null); stopCalls(); }
  $('listen').textContent = audio.on ? 'Stop' : 'Listen';
  $('listen').classList.toggle('on', audio.on);
  drawChans();
});
$('vol').addEventListener('input', () => { keep.set('vol', $('vol').value); if (audio.gain) audio.gain.gain.value = +$('vol').value; });
$('chan').addEventListener('change', () => { $('chan').blur(); dropOwn(); stopCalls(); if (audio.on) connect(wantedSsrc()); drawChans(); });
function followTick() {
  trackKeys();
  if (!audio.on) return;
  playCalls();
  if ($('chan').value !== 'follow') {                       // picked, then found to be DMR (or not, after all)
    const want = wantedSsrc() || null;
    if (want !== (audio.ssrc || null)) { connect(want); drawChans(); }
    return;
  }
  if (calls.rec) return;                                    // a decoded call is playing: don't talk over it
  const want = wantedSsrc();
  if (want !== audio.ssrc) { connect(want, want ? keyStart(want) : null); drawChans(); }
}
setInterval(async () => {
  if (!audio.on || $('chan').value !== 'follow' || !S.session) return;
  try { S.status = (await api(`/api/${SVC}?session=${S.session}`)).status || {}; followTick(); drawChans(); } catch (e) { /* main poll reports */ }
}, 300);

// UHF is often quiet for minutes, which looks the same as broken: the last call with words, and how many signals
// without any (data, tones, encrypted calls) have been passed over since.
function waiting() {
  if (SVC !== 'uhf' || !S.live) return 'Waiting for speech';
  if (where && !here()) return 'Not receiving UHF';         // the spectrum says where the B210 is
  let n = 0, last = null;
  for (let i = S.recs.length - 1; i >= 0 && !last; i--) {
    const r = S.recs[i], t = (r.text || '').trim();
    if (r.kind !== 'digital' && t && !t.startsWith('(')) last = r; else n++;
  }
  return `Waiting for speech · ${last ? `last call ${hms(last.t0).slice(0, 5)}` : 'no calls yet'}${n ? ` · ${n} signal${n > 1 ? 's' : ''} skipped${last ? ' since' : ''}` : ''}`;
}
function drawChans() {
  const ch = voiceCh(), keyed = S.status.keyed || {}, counts = {};
  for (const r of S.recs) { const f = Math.round(r.freq_hz); counts[f] = (counts[f] || 0) + 1; }
  const name = (f) => esc(chName(+f));
  const wx = Object.keys(weather()).sort().map((f) => `<option value="${f}">${name(f)}</option>`).join('');
  setOptions($('chan'), `<option value="follow">Follow activity</option>${own.freq ? `<option value="own">${name(own.freq)}</option>` : ''}` + Object.keys(ch).sort((a, b) => a - b).map((f) => `<option value="${f}">${name(f)}${counts[f] ? ` · ${counts[f]}` : ''}</option>`).join('') + wx);
  if (!$('chan').value) $('chan').value = 'follow';
  const cur = freqOf(audio.ssrc);
  $('now').textContent = !audio.on ? '' : calls.rec ? `${psShort(calls.rec.freq_hz)}${dmrName(calls.rec)} · ${hms(calls.rec.t0)}`
    : isDmr($('chan').value) ? 'Digital: calls play when they end' : cur ? `${psShort(+cur)}${keyed[cur] != null ? ' · on the air' : ''}` : $('chan').value === 'follow' ? waiting() : '';
  $('now').title = audio.on && $('chan').value === 'follow' ? MARINE ? 'Plays NOAA weather until a ship talks' : 'The first call on a channel, and unencrypted DMR or NXDN, plays when it ends. Channels without words are skipped' : '';
}
function dropOwn() { own.job++; if (own.ssrc) fetch(`/api/channels/${own.ssrc}`, {method: 'DELETE', keepalive: true}).catch(() => {}); own.ssrc = null; }
addEventListener('pagehide', dropOwn);
let noteTimer = null;
function note(text) { $('note').textContent = text; clearTimeout(noteTimer); noteTimer = setTimeout(() => { $('note').textContent = ''; }, 8000); }
// A click on the spectrum: the voice session's channel there, else one of our own (it never moves the tuner)
async function listenTo(f, near = SAME_HZ) {
  f = Math.round(f); const had = Object.keys(channels()).filter((k) => Math.abs(+k - f) <= near).sort((a, b) => Math.abs(a - f) - Math.abs(b - f))[0]; dropOwn(); stopCalls();
  own.freq = had ? null : f; $('chan').blur(); drawChans(); $('chan').value = had || 'own';
  if (!had) {
    const job = own.job;
    if (!audio.on) $('listen').click();                   // sound may start only within the click
    try {
      const r = await fetch('/api/channels' + ASK, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({freq_hz: f, mode: 'nfm', band: RADIO === 'rx888' ? 'hf' : 'vhf', label: SVC, keep_tuner: true, squelch_db: [3, 1]})});
      const d = await r.json(); if (!r.ok) throw new Error(d.detail || r.statusText);
      if (job !== own.job) { fetch(`/api/channels/${d.ssrc}`, {method: 'DELETE'}).catch(() => {}); return; }      // a later click
      own.ssrc = d.ssrc; if (audio.on) connect(own.ssrc);
    } catch (e) { note('Could not tune: ' + e.message); }
  } else if (!audio.on) $('listen').click(); else connect(wantedSsrc());
  drawChans();
}

// ------------------------------------------------------------------ incidents (sdrapp/incidents.py)
// Transmissions grouped into incidents: a type from the radio codes and words, a place (the highway junction the
// call names, from OpenStreetMap, or a town), a track when it moves, the units on it, and a timeline. Open
// incidents are bright and labelled; closed ones (cleared, cancelled, or quiet for 90 minutes) are faded.
// opening view: this page's own (the Bay) when the receiver is there, else its locator (window.regionView, /api/region.js)
const HOME = MARINE ? [37.80, -122.36, 11] : [37.42, -121.98, 9.5], VIEW0 = window.regionView ? regionView(...HOME) : {lat: HOME[0], lon: HOME[1], zoom: HOME[2]};
const map = L.map('map', {zoomSnap: 0.25, zoomDelta: 0.5, scrollWheelZoom: false}).setView([VIEW0.lat, VIEW0.lon], VIEW0.zoom);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 17,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(map);
// As the spectrum: after a click on the map the wheel zooms it; else it scrolls the page
document.addEventListener('pointerdown', (e) => { const on = !!e.target.closest('#map'); map.scrollWheelZoom[on ? 'enable' : 'disable'](); $('map').classList.toggle('wheel', on); }, true);
new ResizeObserver(() => map.invalidateSize()).observe($('map'));
const incLayer = L.layerGroup().addTo(map);

const CAT = {
  help: ['#B3261E', 'Officer needs help'], collision: ['#D64545', 'Collision'], fire: ['#E8701A', 'Fire'],
  pursuit: ['#7A1F5C', 'Pursuit'], crime: ['#2E5FA8', 'Crime'], dui: ['#8E44AD', 'DUI / reckless'],
  medical: ['#2E8B57', 'Medical'], pedestrian: ['#C2185B', 'Pedestrian'], hazard: ['#B8941F', 'Road hazard'],
  disabled: ['#6F7782', 'Disabled vehicle'], stop: ['#4F7CAC', 'Traffic stop'], other: ['#8A8F98', 'Other call'],
};
const STATUS = {enroute: 'en route', onscene: 'on scene', tow: 'tow', ambulance: 'ambulance', clear: 'clear',
                cancel: 'cancelled', fire_dept: 'fire notified'};
const CLOSED = {cleared: 'cleared', cancelled: 'cancelled', quiet: 'quiet 90 min'};
const I = {list: [], byId: new Map(), byI: new Map(), sel: null, junctions: true};
const hm = (t) => hms(t).slice(0, 5);
const catColor = (c) => (CAT[c] || CAT.other)[0];

async function pollIncidents() {
  if (!S.session) return;
  try {
    const res = await api(`/api/safety/incidents?session=${S.session}`);
    if (res.session !== S.session) return;
    I.list = res.incidents; I.junctions = res.junctions;
    I.byId = new Map(I.list.map((x) => [x.id, x]));
    I.byI = new Map(I.list.flatMap((x) => x.entries.map((e) => [e.i, x])));
    drawIncidents();
    if (I.sel) drawIncident();
  } catch (e) { $('mapStatus').textContent = 'incidents: ' + e.message; }
}

// The incidents of the span picked, as they stood at the timeline's cursor
function shown() {
  const h = $('incWin').value, now = S.follow, ref = now ? (S.live ? Date.now() / 1000 : Math.max(0, ...I.list.map((x) => x.t1))) : S.cursor;
  return I.list.filter((x) => (now || x.t0 <= ref) && (h === 'all' || x.t1 >= ref - +h * 3600 || x.id === I.sel)
    && (!window.statsReset || statsReset.keep(x.t1))).map((x) => {           // Reset stats: incidents still going after it
    if (now || !x.track.length) return x;
    const track = x.track.filter((p) => p.t <= ref), p = track[track.length - 1];
    return {...x, track, place: p && x.place ? {...x.place, lat: p.lat, lon: p.lon, label: p.label} : null};
  }).map((x) => (now || ref > x.t1 ? x : {...x, state: 'open'}));
}

function drawIncidents() {
  const xs = shown(), key = JSON.stringify([I.sel, I.junctions, I.list.length, xs.map((x) => [x.id, x.state, x.n, x.t1, x.place && [x.place.lat, x.place.lon], x.track.length])]);
  if (key === I.drawn) return;                      // nothing moved: a tooltip being read stays
  I.drawn = key; incLayer.clearLayers();
  for (const x of [...xs].sort((a, b) => (a.state === 'open') - (b.state === 'open') || a.t1 - b.t1)) {
    if (!x.place) continue;
    const col = catColor(x.cat), open = x.state === 'open', sel = x.id === I.sel;
    const ll = [x.place.lat, x.place.lon];
    L.circle(ll, {radius: x.place.radius_km * 1000, color: col, weight: sel ? 2 : 1, opacity: open ? 0.8 : 0.4,
                  fillOpacity: open ? 0.12 : 0.04, dashArray: open ? null : '4 4', interactive: false}).addTo(incLayer);
    if (x.track.length > 1) {
      L.polyline(x.track.map((p) => [p.lat, p.lon]), {color: col, weight: sel ? 3 : 2, opacity: open ? 0.8 : 0.4, dashArray: '2 6'}).addTo(incLayer);
      for (const p of x.track.slice(0, -1)) L.circleMarker([p.lat, p.lon], {radius: 3, color: col, weight: 1, fillColor: col, fillOpacity: 0.6, interactive: false}).addTo(incLayer);
    }
    const m = L.circleMarker(ll, {radius: sel ? 10 : 7, color: sel ? 'var(--ink)' : '#fff', weight: sel ? 3 : 2,
                                  fillColor: col, fillOpacity: open ? 0.95 : 0.45, opacity: open || sel ? 1 : 0.6});
    m.bindTooltip(`<b>${esc(x.label)}</b><br>${esc(x.place.label)}<br>${hm(x.t0)}–${hm(x.t1)} · ${x.n} transmission${x.n > 1 ? 's' : ''} · ${open ? 'open' : 'closed (' + (CLOSED[x.closed_by] || x.closed_by) + ')'}`,
                  {className: 'pin-tip', direction: 'top'})
      .on('click', () => selectIncident(x.id, false)).addTo(incLayer);
    if (open || sel) {
      L.tooltip({permanent: true, direction: 'right', offset: [9, 0], className: 'pin-lab' + (open ? '' : ' old')})
        .setLatLng(ll).setContent(`<b style="color:${col}">${hm(x.t0)}</b> ${esc(x.label)}<br>${esc(x.place.label)}`).addTo(incLayer);
    }
  }
  const nOpen = xs.filter((x) => x.state === 'open').length, nMap = xs.filter((x) => x.place).length;
  $('mapStatus').textContent = I.junctions ? `${nOpen} open · ${nMap} of ${xs.length} on the map`
    : 'no junction table: run python -m sdrapp.junctions --pbf <extract>';
  const cats = [...new Set(I.list.map((x) => x.cat))];
  $('incLegend').innerHTML = Object.entries(CAT).filter(([k]) => cats.includes(k))
    .map(([, [c, n]]) => `<span><i style="background:${c}"></i>${esc(n)}</span>`).join('');
  const rows = [...xs].sort((a, b) => b.t1 - a.t1).slice(0, 80);
  setHTML($('incs'), rows.map((x) => `<li data-id="${esc(x.id)}" class="${x.state}"><span class="num muted">${hm(x.t0)}</span><span class="a"><i class="dot" style="background:${catColor(x.cat)}"></i>${esc(x.label)}</span>
      <span class="muted">${x.state === 'open' ? 'open' : esc(CLOSED[x.closed_by] || 'closed')}</span><span class="w muted">${esc(x.place ? x.place.label : 'no place heard')} · ${x.n} call${x.n > 1 ? 's' : ''}${x.units.length ? ' · ' + x.units.length + ' unit' + (x.units.length > 1 ? 's' : '') : ''}</span></li>`).join('')
    || '<li class="muted" style="display:block;cursor:default">No incidents in this span.</li>');
  $('incCount').textContent = xs.length || '';
}
// UHF: no incidents (its calls carry no police codes), just the places they name (/api/uhf/places), one pin each
const P = {list: []};
async function pollPlaces() {
  if (!S.session) return;
  try {
    const res = await api(`/api/uhf/places?session=${S.session}`);
    if (res.session === S.session) { P.list = res.places; drawPlaces(); }
  } catch (e) { console.warn('places', e); }
}
function drawPlaces(pan) {
  const byClip = new Map(S.recs.map((r) => [r.clip, r]));      // the whole session's
  const pins = new Map();
  for (const p of P.list) {
    const r = byClip.get(p.clip);
    if (!r || r.t0 > S.cursor) continue;
    const k = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
    if (!pins.has(k)) pins.set(k, {p, recs: []});
    if (!pins.get(k).recs.includes(r)) pins.get(k).recs.push(r);
  }
  const key = JSON.stringify([S.sel && S.sel.i, [...pins].map(([k, v]) => [k, v.recs.length])]);
  if (key === P.drawn && !pan) return;
  P.drawn = key; incLayer.clearLayers();
  for (const {p, recs} of pins.values()) {
    const sel = recs.includes(S.sel), last = recs[recs.length - 1], ll = [p.lat, p.lon];
    L.circle(ll, {radius: p.radius_km * 1000, color: '#2E5FA8', weight: 1, opacity: 0.6, fillOpacity: 0.08, interactive: false}).addTo(incLayer);
    L.circleMarker(ll, {radius: sel ? 10 : 7, color: sel ? 'var(--ink)' : '#fff', weight: sel ? 3 : 2, fillColor: '#2E5FA8', fillOpacity: 0.9})
      .bindTooltip(`<b>${esc(p.label)}</b><br>${recs.length} call${recs.length > 1 ? 's' : ''} · last ${hm(last.t0)} on ${mhz(last.freq_hz)}`, {className: 'pin-tip', direction: 'top'})
      .on('click', () => select(last, false)).addTo(incLayer);
    L.tooltip({permanent: true, direction: 'right', offset: [9, 0], className: 'pin-lab'})
      .setLatLng(ll).setContent(`<b>${hm(last.t0)}</b> ${esc(p.label)}`).addTo(incLayer);
    if (sel && pan) map.setView(ll, Math.max(map.getZoom(), 12));
  }
}
function setHTML(node, html) { if (node.dataset.html !== html) { node.innerHTML = html; node.dataset.html = html; } }

function selectIncident(id, pan) {
  I.sel = id;
  drawIncidents(); drawIncident();
  const x = I.byId.get(id);
  if (pan && x && x.place) {
    const pts = x.track.length > 1 ? x.track.map((p) => [p.lat, p.lon]) : [[x.place.lat, x.place.lon]];
    if (pts.length > 1) map.fitBounds(pts, {padding: [40, 40], maxZoom: 14});
    else map.setView(pts[0], Math.max(map.getZoom(), 12));
  }
}

function drawIncident() {
  const x = I.byId.get(I.sel);
  $('incBox').hidden = !x; $('incList').hidden = !!x;
  if (!x) return;
  $('incHead').innerHTML = `<b style="color:${catColor(x.cat)}">${esc(x.label)}</b><span class="muted num">${hm(x.t0)}–${hm(x.t1)} · ${x.state === 'open' ? 'open' : esc(CLOSED[x.closed_by] || 'closed')}</span>`;
  const other = x.kinds.filter((k) => k !== x.label), steps = x.status.filter((s) => STATUS[s]).map((s) => STATUS[s]);
  $('incMeta').textContent = [x.place ? x.place.label + (x.place.kind === 'city' ? ' (town only)' : ` (± ${x.place.radius_km} km)`) : 'no place heard',
    x.units.length ? 'units ' + x.units.join(', ') : '', x.freqs.map(psShort).join(', '), other.length ? 'also: ' + other.join(', ') : '', steps.join(' › ')].filter(Boolean).join(' · ');
  setHTML($('incTl'), x.entries.map((e) => {
    const r = S.recs.find((y) => y.i === e.i);
    return `<li data-i="${e.i}" class="${S.sel && S.sel.i === e.i ? 'sel' : ''}">${r ? clips.button(r) : '<span></span>'}<span class="num muted">${hms(e.t0)}</span>
      <span class="said">${e.unit ? `<b>${esc(e.unit)}</b> ` : ''}${esc(e.text)}</span><span class="w muted">${[...e.status.filter((s) => STATUS[s]).map((s) => STATUS[s]), ...e.kinds.map(esc), e.place ? 'at ' + esc(e.place) : ''].filter(Boolean).join(' · ')}</span></li>`;
  }).join(''));
}
if (INCIDENTS) {
$('incs').addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'); if (li) selectIncident(li.dataset.id, true); });
$('incTl').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]');
  const r = li && S.recs.find((x) => x.i === +li.dataset.i);
  if (!r) return;
  if (e.target.closest('.clipplay')) { clips.toggle(r); return; }
  select(r, false);
});
$('incClose').addEventListener('click', () => { I.sel = null; drawIncidents(); drawIncident(); });
$('incWin').addEventListener('change', () => { $('incWin').blur(); drawIncidents(); });
}

const ships = MARINE && shipMap();
function drawMap(pan) { if (INCIDENTS) drawIncidents(); else if (MARINE) ships.draw(); else drawPlaces(pan); }
const pollMap = () => (INCIDENTS ? pollIncidents() : MARINE ? ships.poll() : pollPlaces());

const sumPanel = !$('sum') ? {show() {}} : summaryPanel({url: `/api/${SVC}/summary`, session: () => S.session,
  hint: INCIDENTS ? 'Writes up incidents, units and places from the transcripts.' : 'Writes up what happened and what each channel is used for, from the transcripts.'});

// ------------------------------------------------------------------ data
async function loadSession(name) {
  const info = await api(`/api/${SVC}` + (name ? `?session=${name}` : ''));
  S.session = info.session; S.raw = []; S.recs = []; S.after = -1; S.sel = S.open = null; S.follow = true; S.cursor = null;
  $('session').innerHTML = info.sessions.map((s) => `<option ${s === info.session ? 'selected' : ''}>${s}</option>`).join('');
  await poll(true);
  sumPanel.show();
}
// Public safety's band switch. Two radios, both recording: this only picks what is shown. (UHF is one window.)
if (SVC === 'safety') {
  $('winSeg').innerHTML = [['rx888', 'Low band', 'RX888, 39–46 MHz'], ['b210', 'VHF-high', 'B210, 151–162 MHz']].map(([r, label, sub]) =>
    `<button type="button" data-radio="${r}" class="${RADIO === r ? 'on' : ''}" aria-pressed="${RADIO === r}" title="${sub}">${label}</button>`).join('');
  $('winSeg').addEventListener('click', (e) => {
    const r = e.target.closest('button[data-radio]'); if (!r) return;
    try { localStorage.setItem('safety.radio', r.dataset.radio); } catch (err) { /* private window */ }
    location.reload();
  });
}

async function poll(full) {
  try {
    if (!S.session) { await loadSession(); return; }       // none yet when the page opened
    const info = await api(`/api/${SVC}?session=${S.session}`);
    S.status = info.status || {}; S.live = info.live;
    // the voice session restarted: its new session is the live one (unless an old one was picked to read)
    if (!S.live && !S.picked && (await api(`/api/${SVC}`)).session !== S.session) return loadSession();
    const add = await api(`/api/${SVC}/transmissions?session=${S.session}&after=${S.after}`);
    if (add.length || full) {
      S.raw = [...S.raw, ...add.filter((r) => r.i > S.after)].sort((a, b) => a.t0 - b.t0);      // a long call arrives after shorter ones that began later
      S.after = add.reduce((m, r) => Math.max(m, r.i), S.after);
      S.recs = afterReset(S.raw);
      drawCounts();
      const freqs = [...new Set(S.recs.map((r) => Math.round(r.freq_hz)))].sort((a, b) => a - b);
      setOptions($('fCh'), '<option value="">all channels</option>' + freqs.map((f) => `<option value="${f}">${esc(chName(f))}</option>`).join(''));
      drawLog();
      if (!full) queueCalls(add);
    }
    followTick(); drawChans(); drawTimeline();
  } catch (e) {
    $('log').innerHTML = `<li class="none muted">No ${{safety: 'public-safety', uhf: 'UHF', marine: 'marine'}[SVC]} session yet: ${esc(down || e.message)}</li>`;
  }
}
$('session').addEventListener('change', () => { S.picked = $('session').selectedIndex > 0; I.sel = null; I.list = []; P.list = []; if (INCIDENTS) drawIncident(); if (MARINE) ships.clear(); loadSession($('session').value).then(pollMap); });
loadSession().catch(() => poll(true)).finally(() => { setInterval(poll, 2000); pollMap(); setInterval(pollMap, MARINE ? 4000 : 8000); });

// ------------------------------------------------------------------ the spectrum (bandscope.js)
// The names are the voice session's channels: those on the air, and those heard in the last five minutes.
const BAND = SVC === 'uhf' ? [450e6, 470e6] : MARINE ? [156e6, 162.6e6] : RADIO === 'rx888' ? [38.5e6, 46.7e6] : [150.8e6, 162e6], STEP = SVC === 'uhf' ? 6250 : MARINE ? 25e3 : 2500, NAME_S = 300;
const onScreen = () => $('scope').clientWidth > 0 && !document.hidden;
// FM broadcast stations folded into the low band by the RX888's sampling (voice_session.py's FM_LEAKS): not recorded, and named as such
const leaks = () => S.status.leaks || [], leakAt = (f) => leaks().find((x) => Math.abs(x.hz - f) <= S.status.leak_hz);
const AIS = [161.9625e6, 162.0375e6];                      // ships' positions, as data
function pick(f) { if (MARINE && f >= AIS[0] && f <= AIS[1]) { note('AIS is data: the ships it reports are on the map.'); return; } const x = leakAt(f); if (x) note(`${(x.hz / 1e6).toFixed(1)} MHz is ${x.call}, ${x.fm_mhz} FM, leaking into the receiver. Hear it on the Broadcast tab.`); else listenTo(f); }
function chanNames() {
  const now = Date.now() / 1000, keyed = S.live ? S.status.keyed || {} : {}, t0 = S.status.keyed_t0 || {}, last = new Map(), wx = S.live ? wxHeard() : {}, cur = audio.on ? freqOf(audio.ssrc) : null;
  for (const r of S.live ? S.raw : []) if (now - r.t1 < NAME_S) last.set(String(Math.round(r.freq_hz)), r);
  return [...new Set([...Object.keys(keyed), ...last.keys(), ...Object.keys(wx), ...(cur ? [cur] : [])])].filter((f) => f === cur || !leakAt(+f) && !(S.status.t - t0[f] > 60 && speechShare(f) < SPEECH_MIN))       // on for a minute without words: a data carrier
    .map((f) => { const r = last.get(f), on = keyed[f] != null || wx[f] != null; return {f: +f, text: psShort(+f) + (r && r.kind === 'digital' ? ' D' : ''), on, play: f === cur, db: on ? keyed[f] ?? wx[f] : r ? r.peak_db : 10, age: on || !r ? 0 : Math.max(0, (now - r.t1) / NAME_S)}; });
}
const LOW = SVC === 'safety' && RADIO === 'rx888';
// The low band is above 32 MHz: with the RX888 set to 0-32 MHz (Settings) there is nothing to wait for, so say so, with the way out
const lowBand = (() => {
  let box = null, busy = false, bad = '';
  function show(off) {
    if (!box) {
      if (!off) return;
      document.head.insertAdjacentHTML('beforeend', `<style>#lowOff{position:absolute;inset:0;z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:20px;text-align:center;color:var(--spec-strong);background:var(--spec-bg)}
#lowOff[hidden]{display:none} #lowOff p{margin:0;max-width:46ch} #lowOff small{max-width:46ch;opacity:.8}
#lowOff button{font:inherit;font-weight:600;padding:9px 18px;border:0;border-radius:8px;background:var(--accent);color:#fff;cursor:pointer} #lowOff button:disabled{opacity:.6;cursor:default}</style>`);
      $('scope').insertAdjacentHTML('beforeend', '<div id="lowOff" role="status"><p></p><button type="button"></button><small></small></div>');
      box = $('lowOff'); box.querySelector('button').addEventListener('click', go);
    }
    box.hidden = !off;
    const set = (q, t) => { const e = box.querySelector(q); if (e.textContent !== t) e.textContent = t; };
    set('p', 'The low band (39–46 MHz) is not being received: the RX888 is set to 0–32 MHz.');
    set('button', busy ? 'Switching…' : 'Switch to 0–64 MHz'); box.querySelector('button').disabled = busy;
    set('small', bad || 'All HF listening pauses for about 5 seconds, FT8 for up to half a minute. It uses more CPU; Settings has the way back.');
  }
  async function look() {
    if (busy) return;
    try { const rate = (await api('/api/info')).adc_rate_hz; if (!busy) show(!!rate && rate / 2 < BAND[1]); } catch (e) { /* the RX888 is missing: the spectrum says so */ }
  }
  async function go() {
    busy = true; bad = ''; show(true);
    try {
      const r = await fetch('/api/coverage', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({adc_rate_hz: 129.6e6})});
      if (!r.ok) bad = 'Not switched: ' + ((await r.json().catch(() => ({}))).detail || r.statusText);
    } catch (e) { bad = 'Not switched: the monitor isn\'t reachable'; }
    busy = false; show(true); look();
  }
  return {look};
})();
const RX = RADIO === 'rx888' ? 'RX888' : 'B210', here = () => (where.live || []).includes(SVC);
let where = null, coming = 0, down = '';                              // where the receiver is (sdrapp/ownership.py); coming: until when it may be on its way
async function look() { if (!onScreen()) return; if (LOW) lowBand.look(); try { where = await api('/api/voice/focus' + ASK); down = ''; } catch (e) { down = /B210|RX888/.test(e.message) ? e.message : ''; if (down) where = null; } if (where && here()) coming = 0; }
setInterval(look, 2000); look(); addEventListener('receiver', look);
function awayText() {
  if (!where) return down;                                // the receiver is missing or starting
  if (here()) return '';
  if (Date.now() < coming) return `Tuning the ${RX}…`;
  if (where.busy) return `${RX} is busy: ${where.busy}`;
  const tab = where.owner && where.owner !== receiverFocus.me ? (where.label || '').replace(/^the | tab$/g, '') : '';
  return `${RX} is ${tab ? `on ${tab}` : 'elsewhere'}. Click to tune here.`;
}
const scope = BandScope({radio: RADIO, lo: BAND[0], hi: BAND[1], step: STEP, snap: true, minSpan: 100e3, shown: onScreen, names: chanNames, away: awayText, onPick: pick,
  marks: () => (MARINE ? [{lo: AIS[0], hi: AIS[1], text: 'AIS'}] : leaks().map((x) => ({lo: x.hz - S.status.leak_hz, hi: x.hz + S.status.leak_hz, text: `${x.call} FM`}))),
  passband: () => { const f = audio.on && freqOf(audio.ssrc); return f ? [+f - 6250, +f + 6250] : null; },
  onBring: async () => { if (Date.now() < coming || (where && where.busy)) return; coming = Date.now() + 15000; const no = await receiverFocus.claim(); if (no) { coming = 0; note(no); } look(); }});
$('zin').addEventListener('click', () => scope.zoom(0.5)); $('zout').addEventListener('click', () => scope.zoom(2)); $('zall').addEventListener('click', scope.all);
$('speed').addEventListener('change', () => { scope.every = +$('speed').value; });
$('theme').append(specTheme.button());

// One action from a key or the dial (controller.js in the tab shell), and a line for its display
window.rxControl = (a) => {
  const cur = +(freqOf(audio.ssrc) || 0), go = (f) => { f = Math.min(BAND[1], Math.max(BAND[0], Math.round(f / STEP) * STEP)); listenTo(f, STEP / 2); return chName(f); };
  switch (a) {
    case 'tune_up': case 'tune_down': case 'tune_up_fast': case 'tune_down_fast': return cur ? go(cur + (/fast/.test(a) ? 10 : 1) * (/up/.test(a) ? 1 : -1) * (MARINE ? 1 : 2) * STEP) : 'Nothing tuned yet: click a channel';
    case 'chan_next': case 'chan_prev': { const l = chanNames().map((n) => n.f).sort((x, y) => x - y); if (!l.length) return 'No channel heard yet'; return go(a === 'chan_next' ? l.find((x) => x > cur + 1e3) || l[0] : l.filter((x) => x < cur - 1e3).at(-1) || l.at(-1)); }
    case 'zoom_in': scope.zoom(0.8); return 'Zoom in'; case 'zoom_out': scope.zoom(1.25); return 'Zoom out';
    case 'vol_up': case 'vol_down': $('vol').value = +$('vol').value + (a === 'vol_up' ? 0.05 : -0.05); $('vol').dispatchEvent(new Event('input')); return `Volume ${Math.round($('vol').value * 100)}%`;
    case 'listen': $('listen').click(); return audio.on ? 'Listening' : 'Stopped';
  }
  return null;
};
