// SPDX-License-Identifier: GPL-3.0-or-later
// Bay Public Safety, Live: voice_session.py's public-safety transmissions as a live transcript, a
// per-channel timeline, live audio (follow whoever is talking) and incidents on a map, each with its timeline.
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
const api = async (p) => { const r = await fetch(p); if (!r.ok) throw new Error(r.statusText); return r.json(); };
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
// DMR (UHF, sdrapp/dmr.py): calls in the clear are decoded to speech, encrypted ones only logged
const digitalNote = (r) => (r.mode === 'DMR' ? (r.enc ? 'encrypted DMR call (not decoded)' : 'DMR call, not decoded: it never said whether it was encrypted')
  : 'digital transmission (not decoded)');
const secs = (r) => (r.voice_sec ?? r.t1 - r.t0).toFixed(1);
const dmrName = (r) => (r.mode === 'DMR' ? ` · DMR${r.tg != null ? ' TG ' + r.tg : ''}` : '');
const chName = (f) => `${mhz(f)}${psLabel(f) ? ' ' + psLabel(f) : ''}`;

// The same page serves public safety (safety.html) and UHF business radio (uhfvoice.html): <html data-service>.
const SVC = document.documentElement.dataset.service || 'safety';
const INCIDENTS = SVC === 'safety';             // incidents: police and CHP codes and highway places
const S = {session: null, raw: [], recs: [], after: -1, status: {}, live: false, sel: null};
const clips = clipPlayer({
  url: (r) => `/api/${SVC}/clip/${S.session}/${r.clip}`,
  next: (r) => S.recs.find((x) => x.t0 > r.t0 && visible(x) && !(x.mode === 'DMR' && x.kind === 'digital')) || null,      // play on: the next one in time
  onStart: () => listenOff(),
  list: '#log, #incTl',
  onState: (r) => { $('clip').textContent = r && S.sel && r.i === S.sel.i ? 'Stop' : 'Play clip'; },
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
  $('log').innerHTML = items.map((r) => `<li data-i="${r.i}" class="${S.sel === r ? 'sel' : ''}">${r.mode === 'DMR' && r.kind === 'digital' ? '<span></span>' : clips.button(r)}
      <span class="t">${hms(r.t0)}</span>
      <span class="tx">${r.kind === 'digital' ? '<span class="dig">' + digitalNote(r) + '</span>' : r.text ? marked(r.text) : '<span class="ns">no speech recognised</span>'}</span>
      <span class="ch">${esc(chName(r.freq_hz) + dmrName(r))} · ${secs(r)} s</span></li>`).join('')
    || '<li><span class="t">—</span><span class="tx ns">Nothing yet. The receiver also spends time on the airband, so public-safety calls arrive in bursts.</span></li>';
}
$('log').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]');
  if (!li) return;
  const r = S.recs.find((x) => x.i === +li.dataset.i);
  if (e.target.closest('.clipplay')) { clips.toggle(r); if (S.sel !== r) select(r, false); return; }
  select(r, true);
});
$('playOn').addEventListener('change', (e) => { clips.playOn = e.target.checked; });
for (const id of ['fCh', 'fDigital', 'fEmpty']) $(id).addEventListener('change', () => { $(id).blur(); drawLog(); });
$('fFind').addEventListener('input', drawLog);

function select(r, pan) {
  S.sel = r;
  $('dTime').textContent = hms(r.t0);
  const act = psActivity(r.text, r.text_atc);
  $('dCh').textContent = (act ? act + ' · ' : '') + chName(r.freq_hz);
  $('dRaw').innerHTML = r.kind === 'digital' ? (r.mode === 'DMR' ? digitalNote(r) + '.' : 'Digital transmission (P25/DMR/NXDN): logged, not decoded.')
    : r.text ? `“${marked(r.text)}”` : '(no speech recognised)';
  $('dAtc').innerHTML = r.text_atc && r.text_atc !== r.text ? `with police vocabulary hint: “${marked(r.text_atc)}”` : '';
  const codes = [...new Map([...psCodes(r.text), ...psCodes(r.text_atc)].map((c) => [c[1], c])).values()];
  $('dMeta').textContent = `${secs(r)} s · ${r.tg != null ? `DMR talkgroup ${r.tg}, radio ${r.src}, slot ${r.slot} · ` : ''}+${r.peak_db} dB over the floor`
    + (codes.length ? ' · ' + codes.map(([, k, m]) => `${k} = ${m}`).join(', ') : '');
  const inc = I.byI.get(r.i);
  if (inc) {
    $('dMeta').textContent += ` · incident: ${inc.label}${inc.place ? ' at ' + inc.place.label : ''}`;
    if (I.sel !== inc.id) selectIncident(inc.id, pan);
  }
  if (!INCIDENTS) drawPlaces(pan);
  $('clip').disabled = r.mode === 'DMR' && r.kind === 'digital';      // no recording kept
  $('clip').textContent = clips.playing && clips.playing.i === r.i ? 'Stop' : 'Play clip';
  document.querySelectorAll('#log li, #incTl li').forEach((li) => li.classList.toggle('sel', +li.dataset.i === r.i));
}
$('clip').addEventListener('click', () => { if (S.sel) clips.toggle(S.sel); });

// Reset stats: the page shows only what came after the reset (S.raw keeps everything fetched, S.recs is shown)
const afterReset = (raw) => (window.statsReset ? raw.filter((r) => statsReset.keep(r.t0)) : raw);
const counted = () => S.recs;
function drawCounts() {
  $('nTx').textContent = S.recs.length;
  $('nCh').textContent = new Set(S.recs.map((r) => Math.round(r.freq_hz))).size;
}
if (window.statsReset) statsReset.onChange(() => {
  S.recs = afterReset(S.raw);
  if (S.sel && !S.recs.includes(S.sel)) S.sel = null;
  drawCounts(); drawCodes(); drawLog(); drawChans(); drawTimeline();
  if (INCIDENTS) drawIncidents(); else drawPlaces();
});
function drawCodes() {
  const seen = new Map();
  for (const r of counted()) for (const [, k, m] of [...psCodes(r.text), ...psCodes(r.text_atc)]) seen.set(k, [m, (seen.get(k)?.[1] || 0) + 1]);
  $('codes').innerHTML = [...seen.entries()].sort((a, b) => b[1][1] - a[1][1]).slice(0, 14)
    .map(([k, [m, n]]) => `<li><b>${esc(k)}</b>${esc(m)} <span style="color:var(--muted)">×${n}</span></li>`).join('')
    || '<li style="color:var(--muted)">none yet</li>';
}

// ------------------------------------------------------------------ timeline (lanes = channels)
const tl = $('timeline'), axis = $('tlAxis');
const TL_ROWS = 20;                         // channels shown at once; the rest by scrolling
function drawTimeline() {
  const W = 1000, LEFT = 210, RIGHT = 20, LANE = 30, TOP = 26;
  const freqs = [...new Set(S.recs.map((r) => Math.round(r.freq_hz)))].sort((a, b) => a - b);
  const t1 = Date.now() / 1000, t0 = S.recs.length ? Math.max(Math.min(S.recs[0].t0 - 30, t1 - 600), t1 - 3 * 3600) : t1 - 600;
  const H = TOP + Math.max(1, freqs.length) * LANE + 10;
  axis.setAttribute('viewBox', `0 0 ${W} ${TOP}`);          // the time scale stays put above the scrolling rows
  tl.setAttribute('viewBox', `0 ${TOP} ${W} ${H - TOP}`);
  axis.innerHTML = tl.innerHTML = '';
  const px = axis.getBoundingClientRect().width / W;
  $('tlBox').style.maxHeight = px && freqs.length > TL_ROWS ? `${Math.round((TOP + TL_ROWS * LANE) * px) + 4}px` : '';
  const x = (s) => LEFT + (s - t0) / (t1 - t0) * (W - LEFT - RIGHT);
  const stepMin = [1, 2, 5, 10, 15, 30, 60].find((m) => (t1 - t0) / 60 / m <= 14) || 60;
  for (let s = Math.ceil(t0 / 60 / stepMin) * stepMin * 60; s <= t1; s += stepMin * 60) {
    el('line', {x1: x(s), x2: x(s), y1: TOP - 6, y2: H - 6, stroke: 'var(--line)', 'stroke-width': 1}, tl);
    el('text', {x: x(s), y: 14, class: 'tick', 'text-anchor': 'middle'}, axis).textContent = hms(s).slice(0, 5);
  }
  freqs.forEach((f, li) => {
    const y = TOP + li * LANE + LANE / 2;
    el('line', {x1: LEFT, x2: W - RIGHT, y1: y, y2: y, stroke: 'var(--line)', 'stroke-width': 1, 'stroke-dasharray': '2 3'}, tl);
    el('text', {x: 12, y: y - 2, class: 'lane'}, tl).textContent = mhz(f);
    el('text', {x: 12, y: y + 12, class: 'lanesub'}, tl).textContent = (psLabel(f) || '').slice(0, 30);
  });
  for (const r of S.recs) {
    if (r.t1 < t0) continue;
    const li = freqs.indexOf(Math.round(r.freq_hz));
    const c = r.kind === 'digital' ? '--c-alt' : r.text ? '--c-app' : '--c-other';
    const g = el('g', {class: 'ev' + (S.sel === r ? ' sel' : '')}, tl);
    el('rect', {x: x(r.t0), y: TOP + li * LANE + 7, width: Math.max(3, x(r.t1) - x(r.t0)), height: LANE - 14, rx: 2, fill: `var(${c})`}, g);
    el('title', {}, g).textContent = `${hms(r.t0)} ${mhz(r.freq_hz)}  ${r.kind === 'digital' ? '(digital)' : r.text || '(no speech)'}`;
    g.addEventListener('click', () => select(r));
  }
}

// ------------------------------------------------------------------ listen (follow activity)
const audio = {ctx: null, gain: null, ws: null, next: 0, ssrc: null, on: false, lastKey: 0};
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

const freqOf = (ssrc) => Object.entries(S.status.channels || {}).find(([, s]) => s === ssrc)?.[0];
// How often a channel carries speech, from its recent transcripts on this page: the low band has strong
// channels that key up all day with data, tones or carrier and no words (41.1 MHz here, ~80 % without
// speech), and following the strongest keyed signal kept landing on them instead of dispatch.
const SPEECH_MIN = 0.34;                    // share of recent transmissions with words, to be worth following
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
    if (r.kind !== 'digital' && r.mode !== 'DMR' && t && !t.startsWith('(')) words++;   // DMR: a buzz live, see playCalls
  }
  return (words + 1) / (n + 3);             // a channel not heard yet starts below SPEECH_MIN: it earns its place
}
// DMR can't be played as it arrives (an FM receiver hears a buzz, and whether a call is encrypted is only known
// once it has been read): each call in the clear plays when it has been decoded, a few seconds after it ends.
const isDmr = (f) => (S.status.dmr || []).includes(f);
const calls = {queue: [], src: null, rec: null};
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
    if (r.mode !== 'DMR') {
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
  const ch = S.status.channels || {};
  const mode = $('chan').value;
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
  if (curOk) return audio.ssrc;                                                               // nothing worth hearing: stay
  const best = Object.keys(ch).filter((f) => speechShare(f) >= SPEECH_MIN)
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
    const src = audio.ctx.createBufferSource();
    src.buffer = buf; src.connect(audio.gain);
    const now = audio.ctx.currentTime;
    // behind by up to the replayed start of a transmission; it catches up when the channel goes quiet
    if (audio.next < now + 0.05 || audio.next > now + 8.0) audio.next = now + 0.2;
    src.start(audio.next); audio.next += buf.duration;
  };
  ws.onclose = () => { if (audio.ws === ws && audio.on) setTimeout(() => audio.on && connect(wantedSsrc()), 1000); };
  audio.ws = ws;
}
function listenOff() {                    // another page started playing
  if (!audio.on) return;
  audio.on = false; connect(null); stopCalls();
  $('listen').textContent = 'Listen'; $('listen').classList.remove('on');
}
// Listen switches the receiver here (focus.js), unless it's already on one of this page's windows
const SVC_HERE = SVC;
// (no window list, i.e. no voice session status: keep a hold on a single window rather than override it)
const winService = (f) => {
  if (!f || !f.startsWith('window:')) return null;
  const ws = S.status.windows || [];
  return ws.length ? (ws.find((w) => w.name === f.slice(7)) || {}).service : SVC_HERE;
};
$('listen').addEventListener('click', () => {
  audio.on = !audio.on;
  if (audio.on) { clips.stop(); audioFocus.claim(listenOff); } else audioFocus.release();
  if (audio.on && window.receiverFocus)        // a band already picked here (Low band, Lower...) counts as here
    receiverFocus.ensure((f) => f === SVC || winService(f) === SVC || (SVC === 'safety' && f === 'hf'));
  if (audio.on) {
    if (!audio.ctx) { audio.ctx = new AudioContext(); audio.gain = audio.ctx.createGain(); audio.gain.connect(audio.ctx.destination); }
    audio.ctx.resume(); audio.gain.gain.value = +$('vol').value;
    connect(wantedSsrc());
  } else { connect(null); stopCalls(); }
  $('listen').textContent = audio.on ? 'Stop' : 'Listen';
  $('listen').classList.toggle('on', audio.on);
  drawChans();
});
$('vol').addEventListener('input', () => { if (audio.gain) audio.gain.gain.value = +$('vol').value; });
$('chan').addEventListener('change', () => { $('chan').blur(); stopCalls(); if (audio.on) connect(wantedSsrc()); drawChans(); });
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

function drawChans() {
  const ch = S.status.channels || {}, keyed = S.status.keyed || {};
  const counts = {};
  for (const r of S.recs) counts[Math.round(r.freq_hz)] = (counts[Math.round(r.freq_hz)] || 0) + 1;
  const freqs = Object.keys(ch).sort();
  setOptions($('chan'), '<option value="follow">Follow activity</option>' + freqs.map((f) => `<option value="${f}">${esc(chName(+f))}</option>`).join(''));
  if (!$('chan').value) $('chan').value = 'follow';
  const cur = freqOf(audio.ssrc);
  $('now').textContent = !audio.on ? '' : calls.rec ? `playing ${mhz(calls.rec.freq_hz)}${dmrName(calls.rec)} · ${hms(calls.rec.t0)}`
    : isDmr($('chan').value) ? 'DMR: each unencrypted call plays when it ends' : cur ? `playing ${mhz(+cur)}${keyed[cur] != null ? ' · on air' : ''}`
    : $('chan').value === 'follow' ? (SVC === 'uhf' ? 'waiting for speech (DMR calls, and the first on a channel, play when they end)' : 'waiting for speech (the first call on a channel plays when it ends; digital ones are skipped)') : '';
  chanRows(freqs.map((f) => `<li data-f="${f}" tabindex="0" class="${keyed[f] != null ? 'on' : ''} ${(ch[f] === audio.ssrc || $('chan').value === f) && audio.on ? 'sel' : ''}"
      title="${esc(`${mhz(+f)} ${psLabel(+f) || ''}`)} · ${counts[f] || 0} transmissions${keyed[f] != null ? ' · on the air now' : ''}"><i></i><b>${mhz(+f)}</b><span>${esc(psLabel(+f) || '')}</span>${counts[f] || 0}</li>`),
    freqs.filter((f) => keyed[f] != null).length, S.status.listening === false ? `not listening to ${SVC === 'safety' ? 'public safety' : 'UHF'} right now` : 'no channels yet');
}
// The channels as two lists side by side; written only when something changed, so a click or a scroll isn't lost
function chanRows(rows, onAir, none) {
  const html = rows.join('') || `<li class="none">${none}</li>`, ul = $('chans');
  $('chanHead').innerHTML = rows.length ? `<span>${rows.length} channel${rows.length > 1 ? 's' : ''} · click one to listen</span>${onAir ? `<b>${onAir} on the air</b>` : ''}` : '';
  if (ul.dataset.html === html) return;
  const at = document.activeElement?.closest?.('#chans li')?.dataset.f;
  ul.style.setProperty('--rows', Math.max(1, Math.ceil(rows.length / 2)));
  ul.innerHTML = html; ul.dataset.html = html;
  if (at) ul.querySelector(`li[data-f="${at}"]`)?.focus({preventScroll: true});
}
$('chans').addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.dataset.f) { e.preventDefault(); e.target.click(); } });
$('chans').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-f]'); if (!li) return;
  $('chan').value = li.dataset.f;
  stopCalls();
  if (!audio.on) $('listen').click(); else connect(wantedSsrc());
  drawChans();
});

// ------------------------------------------------------------------ incidents (sdrapp/incidents.py)
// Transmissions grouped into incidents: a type from the radio codes and words, a place (the highway junction the
// call names, from OpenStreetMap, or a town), a track when it moves, the units on it, and a timeline. Open
// incidents are bright and labelled; closed ones (cleared, cancelled, or quiet for 90 minutes) are faded.
// opening view: this page's own (the Bay) when the receiver is there, else its locator (window.regionView, /api/region.js)
const VIEW0 = (window.regionView ? regionView(37.42, -121.98, 9.5) : {lat: 37.42, lon: -121.98, zoom: 9.5});
const map = L.map('map', {zoomSnap: 0.25}).setView([VIEW0.lat, VIEW0.lon], VIEW0.zoom);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 17,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(map);
for (const ms of [200, 800, 2000]) setTimeout(() => map.invalidateSize(), ms);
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

function shown() {
  const h = $('incWin').value;
  const ref = S.live ? Date.now() / 1000 : Math.max(0, ...I.list.map((x) => x.t1));
  return I.list.filter((x) => (h === 'all' || x.t1 >= ref - +h * 3600 || x.id === I.sel)
    && (!window.statsReset || statsReset.keep(x.t1)));           // Reset stats: incidents still going after it
}

function drawIncidents() {
  const xs = shown();
  incLayer.clearLayers();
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
  $('mapStatus').textContent = I.junctions ? `${xs.length} incidents · ${nOpen} open · ${nMap} on the map`
    : 'no junction table: run python -m sdrapp.junctions --pbf <extract>';
  const cats = [...new Set(I.list.map((x) => x.cat))];
  $('incLegend').innerHTML = Object.entries(CAT).filter(([k]) => cats.includes(k))
    .map(([, [c, n]]) => `<span><i style="background:${c}"></i>${esc(n)}</span>`).join('');
  const rows = [...xs].sort((a, b) => b.t1 - a.t1).slice(0, 80);
  setHTML($('incs'), rows.map((x) => `<li data-id="${esc(x.id)}" class="${x.id === I.sel ? 'sel' : ''} ${x.state}">
      <span class="t">${hm(x.t0)}</span>
      <span class="a"><i style="background:${catColor(x.cat)}"></i>${esc(x.label)}</span>
      <span class="s">${x.state === 'open' ? 'open' : esc(CLOSED[x.closed_by] || 'closed')}</span>
      <span class="w">${esc(x.place ? x.place.label : 'no location heard')} · ${x.n} tx${x.units.length ? ' · ' + x.units.length + ' unit' + (x.units.length > 1 ? 's' : '') : ''}</span></li>`).join('')
    || '<li><span class="t">—</span><span class="w">No incidents recognised in this window yet.</span></li>');
  $('incCount').textContent = xs.length ? `· ${xs.length}` : '';
}
// UHF: no incidents (its calls carry no police codes), just the places they name (/api/uhf/places), one pin each
const P = {list: []};
async function pollPlaces() {
  if (!S.session) return;
  try {
    const res = await api(`/api/uhf/places?session=${S.session}`);
    if (res.session === S.session) { P.list = res.places; drawPlaces(); }
  } catch (e) { $('mapStatus').textContent = 'places: ' + e.message; }
}
function drawPlaces(pan) {
  const h = $('incWin').value, byClip = new Map(S.recs.map((r) => [r.clip, r]));
  const ref = S.live ? Date.now() / 1000 : Math.max(0, ...P.list.map((p) => p.t0));
  const pins = new Map();
  for (const p of P.list) {
    const r = byClip.get(p.clip);
    if (!r || !(h === 'all' || p.t0 >= ref - +h * 3600 || r === S.sel)) continue;
    const k = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
    if (!pins.has(k)) pins.set(k, {p, recs: []});
    if (!pins.get(k).recs.includes(r)) pins.get(k).recs.push(r);
  }
  incLayer.clearLayers();
  let calls = 0;
  for (const {p, recs} of pins.values()) {
    const sel = recs.includes(S.sel), last = recs[recs.length - 1], ll = [p.lat, p.lon];
    calls += recs.length;
    L.circle(ll, {radius: p.radius_km * 1000, color: '#2E5FA8', weight: 1, opacity: 0.6, fillOpacity: 0.08, interactive: false}).addTo(incLayer);
    L.circleMarker(ll, {radius: sel ? 10 : 7, color: sel ? 'var(--ink)' : '#fff', weight: sel ? 3 : 2, fillColor: '#2E5FA8', fillOpacity: 0.9})
      .bindTooltip(`<b>${esc(p.label)}</b><br>${recs.length} call${recs.length > 1 ? 's' : ''} · last ${hm(last.t0)} on ${mhz(last.freq_hz)}`, {className: 'pin-tip', direction: 'top'})
      .on('click', () => select(last, false)).addTo(incLayer);
    L.tooltip({permanent: true, direction: 'right', offset: [9, 0], className: 'pin-lab'})
      .setLatLng(ll).setContent(`<b>${hm(last.t0)}</b> ${esc(p.label)}`).addTo(incLayer);
    if (sel && pan) map.setView(ll, Math.max(map.getZoom(), 12));
  }
  $('mapStatus').textContent = pins.size ? `${pins.size} place${pins.size > 1 ? 's' : ''} · ${calls} call${calls > 1 ? 's' : ''}` : 'no place named in these calls yet';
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
  $('incBox').hidden = !x;
  if (!x) return;
  const col = catColor(x.cat);
  $('incHead').innerHTML = `<span class="dtime">${hm(x.t0)}–${hm(x.t1)}</span>
    <span class="dflight" style="color:${col}">${esc(x.label)}</span>
    <span class="chip" style="color:${x.state === 'open' ? col : 'var(--muted)'}">${x.state === 'open' ? 'open' : 'closed · ' + esc(CLOSED[x.closed_by] || '')}</span>`;
  const other = x.kinds.filter((k) => k !== x.label);
  $('incMeta').textContent = [x.place ? x.place.label + (x.place.kind === 'city' ? ' (town only)' : ` (± ${x.place.radius_km} km)`) : 'no location heard',
    x.units.length ? 'units ' + x.units.join(', ') : '', x.freqs.map((f) => chName(f)).join(', '),
    other.length ? 'also: ' + other.join(', ') : ''].filter(Boolean).join(' · ');
  const steps = x.status.filter((s) => STATUS[s]).map((s) => STATUS[s]);
  $('incSteps').innerHTML = ['heard', ...steps].map((s) => `<span>${esc(s)}</span>`).join('<i>›</i>');
  setHTML($('incTl'), x.entries.map((e) => {
    const r = S.recs.find((y) => y.i === e.i);
    return `<li data-i="${e.i}" class="${S.sel && S.sel.i === e.i ? 'sel' : ''}">${r ? clips.button(r) : '<span></span>'}
      <span class="t">${hms(e.t0)}</span>
      <span class="tx">${e.unit ? `<b>${esc(e.unit)}</b> ` : ''}${esc(e.text)}</span>
      <span class="ch">${[...e.status.filter((s) => STATUS[s]).map((s) => `<em>${STATUS[s]}</em>`), ...e.kinds.map(esc),
        e.place ? '📍 ' + esc(e.place) : ''].filter(Boolean).join(' · ')}</span></li>`;
  }).join(''));
}
$('incs').addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'); if (li) selectIncident(li.dataset.id, true); });
$('incTl').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]');
  const r = li && S.recs.find((x) => x.i === +li.dataset.i);
  if (!r) return;
  if (e.target.closest('.clipplay')) { clips.toggle(r); return; }
  select(r, false);
});
$('incClose').addEventListener('click', () => { I.sel = null; drawIncidents(); drawIncident(); });
$('incWin').addEventListener('change', () => { $('incWin').blur(); if (INCIDENTS) drawIncidents(); else drawPlaces(); });

const sumPanel = SVC === 'safety' && $('sumGo') ? summaryPanel({url: '/api/safety/summary', session: () => S.session,
  hint: 'Reads the transcripts and writes what went on: incidents, places, units, and how each ended.'}) : null;

// ------------------------------------------------------------------ data
async function loadSession(name) {
  const info = await api(`/api/${SVC}` + (name ? `?session=${name}` : ''));
  S.session = info.session; S.raw = []; S.recs = []; S.after = -1; S.sel = null;
  $('session').innerHTML = info.sessions.map((s) => `<option ${s === info.session ? 'selected' : ''}>${s}</option>`).join('');
  await poll(true);
  if (sumPanel) sumPanel.show();
}
// ------------------------------------------------------------------ band switch: low band / VHF-high / both
// UHF: holds the voice session on one window ("window:<name>"), or on both alternating ("uhf").
const fmtR = (lo, hi) => `${(lo / 1e6).toFixed(1)}–${(hi / 1e6).toFixed(1)} MHz`;
let winFocus = null;
async function drawWinSwitch() {
  if (SVC === 'safety') {                       // two radios, both recording: this only picks what is shown
    const html = [['rx888', 'Low band', 'RX888 · 39–46 MHz'], ['b210', 'VHF-high', 'B210 · 151–162 MHz']].map(([r, label, sub]) =>
      `<button type="button" data-radio="${r}" class="${RADIO === r ? 'on' : ''}" aria-pressed="${RADIO === r}">${label}<small>${sub}</small></button>`).join('');
    if ($('winSeg').dataset.html !== html) { $('winSeg').innerHTML = html; $('winSeg').dataset.html = html; }
    return;
  }
  const wins = (S.status.windows || []).filter((w) => w.service === SVC);
  if (!wins.length) { $('winSeg').innerHTML = ''; return; }
  try { winFocus = (await api('/api/voice/focus')).focus; } catch (e) { /* sdrapp restarting */ }
  const label = (w) => SVC === 'safety' ? (w.band === 'hf' ? 'Low band' : 'VHF-high') : (wins.length === 1 ? 'Whole band' : w === wins[0] ? 'Lower' : 'Upper');
  const opts = [...wins.map((w) => ({focus: `window:${w.name}`, label: label(w),
                                     sub: fmtR(w.lo, w.hi), also: SVC === 'safety' && w.band === 'hf' ? 'hf' : null})),
                ...(wins.length > 1 ? [{focus: SVC, label: 'Both', sub: 'alternate, 5 min each'}] : [])];
  const html = opts.map((o) => `<button type="button" data-focus="${o.focus}" class="${winFocus === o.focus || (o.also && winFocus === o.also) ? 'on' : ''}"
      aria-pressed="${winFocus === o.focus}">${o.label}<small>${o.sub}</small></button>`).join('');
  if ($('winSeg').dataset.html !== html) { $('winSeg').innerHTML = html; $('winSeg').dataset.html = html; }
  const held = opts.some((o) => winFocus === o.focus || (o.also && winFocus === o.also));
  $('winNote').textContent = held ? '' : winFocus ? 'the receiver is held elsewhere; pick a band to bring it here' : 'the receiver is rotating through every page';
}
$('winSeg').addEventListener('click', async (e) => {
  const r = e.target.closest('button[data-radio]');
  if (r) { try { localStorage.setItem('safety.radio', r.dataset.radio); } catch (err) { /* private window */ } location.reload(); return; }
  const b = e.target.closest('button[data-focus]'); if (!b) return;
  for (const x of $('winSeg').querySelectorAll('button')) x.disabled = true;
  try {
    const r = await fetch('/api/voice/focus', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({focus: b.dataset.focus})});
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  } catch (err) { $('winNote').textContent = 'could not switch: ' + err.message; }
  $('winSeg').dataset.html = ''; await drawWinSwitch();
});

async function poll(full) {
  try {
    const info = await api(`/api/${SVC}?session=${S.session}`);
    S.status = info.status || {}; S.live = info.live;
    if (SVC === 'safety' && RADIO === 'rx888' && S.status.windows) S.status.windows = S.status.windows.filter((w) => w.band === 'hf');
    // the voice session restarted: its new session is the live one (unless an old one was picked to read)
    if (!S.live && !S.picked && (await api(`/api/${SVC}`)).session !== S.session) return loadSession();
    drawWinSwitch();
    $('fLive').className = 'live' + (S.live ? '' : ' off');
    $('fLive').lastChild.textContent = S.live ? 'live' : 'recorded';
    const st = S.status, left = st.next_switch ? Math.max(0, st.next_switch - Date.now() / 1000) : null;
    const clock = left != null ? `${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')}` : '';
    $('fWin').innerHTML = !S.live ? '–' : st.listening
      ? `${esc(st.window)} ${mhz(st.lo)}–${mhz(st.hi)} MHz${clock ? ' · next switch in ' + clock : ''}`
      : `<span class="away">away on ${esc(st.window)} (${esc(st.window_service)})${clock ? ' · next switch in ' + clock : ''}</span>`;
    const add = await api(`/api/${SVC}/transmissions?session=${S.session}&after=${S.after}`);
    if (add.length || full) {
      S.raw = [...S.raw, ...add.filter((r) => r.i > S.after)].sort((a, b) => a.t0 - b.t0);      // a long call arrives after shorter ones that began later
      S.after = add.reduce((m, r) => Math.max(m, r.i), S.after);
      S.recs = afterReset(S.raw);
      drawCounts();
      const freqs = [...new Set(S.recs.map((r) => Math.round(r.freq_hz)))].sort((a, b) => a - b);
      setOptions($('fCh'), '<option value="">all channels</option>' + freqs.map((f) => `<option value="${f}">${esc(chName(f))}</option>`).join(''));
      drawLog(); drawCodes();
      if (!full) queueCalls(add);
    }
    followTick(); drawChans(); drawTimeline();
  } catch (e) {
    $('log').innerHTML = `<li><span class="t">—</span><span class="tx ns">No ${SVC === 'safety' ? 'public-safety' : 'UHF'} session yet (${esc(e.message)}). Start voice_session.py with a ${SVC} window.</span></li>`;
  }
}
if (!INCIDENTS) $('incCount').parentElement.hidden = $('incs').hidden = true;      // UHF: places on the map, no incidents
$('session').addEventListener('change', () => { S.picked = $('session').selectedIndex > 0; I.sel = null; I.list = []; P.list = []; drawIncident(); loadSession($('session').value).then(() => (INCIDENTS ? pollIncidents() : pollPlaces())); });
loadSession().catch(() => poll(true)).finally(() => { setInterval(poll, 2000); const f = INCIDENTS ? pollIncidents : pollPlaces; f(); setInterval(f, 8000); });

// the spectrum tile (minispec.js): this page's window, the channels on the air, the one listened to shaded
window.miniSpecRange = () => {
  const f = audio.on && Object.entries(S.status.channels || {}).find(([, s]) => s === audio.ssrc)?.[0];
  return miniSpec.voice(S.status, SVC, f ? [{f: +f, play: true, width: 12500, label: $('chan').value === 'follow' ? 'following' : 'listening'}] : []);
};
