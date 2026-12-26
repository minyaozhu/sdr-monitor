// SPDX-License-Identifier: GPL-3.0-or-later
// SSTV: the channels live (weakscope.js) with Listen, the picture arriving or the last one, the gallery and a timeline.
'use strict';

const $ = (id) => document.getElementById(id);
const api = async (p, opts) => { const r = await fetch(p, opts); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText); return r.json(); };
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const when = (t) => new Date(t * 1000).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false});
const mhz = (f) => (f / 1e6).toFixed(3), modeName = (m) => String(m || '').replace(/_/g, ' '), keep = (t) => !window.statsReset || statsReset.keep(t);
const mem = {get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private window */ } }};
// a picture's length on the air, s
const LONG = {robot36: 36, robot72: 72, martinm1: 114, martinm2: 58, scotties1: 110, scotties2: 71, scottiesdx: 269, pd50: 50, pd90: 90, pd120: 126, pd160: 161, pd180: 187, pd240: 248, pd290: 289};
const modeSeconds = (m) => LONG[String(m).toLowerCase().replace(/[^a-z0-9]/g, '')];
const TOGETHER = 6 * 60;                                   // s between the starts of two pictures of one set

const S = {info: null, pics: [], failed: [], ids: null, sel: null, listen: null, follow: '', at: null};
const channels = () => ((S.info && S.info.channels) || []).slice().sort((a, b) => a.freq_hz - b.freq_hz);
const live = () => channels().filter((c) => c.live), chanBy = (band) => channels().find((c) => c.band === band);
function note(t) { $('note').textContent = t; clearTimeout(note.t); note.t = setTimeout(() => { $('note').textContent = ''; }, 8000); }

// ------------------------------------------------------------------ the pictures: loaded once each, scored in the browser
const loaded = new Map(), score = mem.get('sstv.score', {});           // id -> promise; id -> the share received, or 0 (mostly noise)
function load(p) {
  if (!loaded.has(p.id)) loaded.set(p.id, sstvPic.load(`/api/sstv/pictures/${p.id}.png`).then((q) => { const v = q.best ? +q.q.rows.toFixed(2) : 0; if (score[p.id] !== v) { score[p.id] = v; mem.set('sstv.score', score); } return q; }).catch((e) => { loaded.delete(p.id); throw e; }));
  return loaded.get(p.id);
}
const shownAs = (q) => ($('clean').checked ? q.clean() : q.raw);
function paint(c, q) { const s = shownAs(q); if (c.width !== s.width || c.height !== s.height) { c.width = s.width; c.height = s.height; } const g = c.getContext('2d'); g.clearRect(0, 0, c.width, c.height); g.drawImage(s, 0, 0); }
const mine = () => S.pics.filter((p) => keep(p.t) && (!$('fBand').value || p.band === $('fBand').value));
const bestOnly = () => $('best').getAttribute('aria-pressed') === 'true';
const listed = () => mine().filter((p) => !bestOnly() || score[p.id]);

// ------------------------------------------------------------------ the big picture
let heroKey = '';
function heroPic() { return S.pics.find((p) => p.id === S.sel) || listed()[0] || mine()[0] || S.pics.find((p) => score[p.id]) || S.pics[0] || null; }
async function drawHero() {
  const now = live(), l = S.sel == null && (now.find((c) => c.band === S.follow) || now.find((c) => c.ssrc === S.listen) || now[0]), p = l ? null : heroPic();
  $('hero').classList.toggle('live', !!l); $('heroTitle').classList.toggle('on', !!l); $('bar').hidden = !l; $('toLive').hidden = !now.length || !!l;
  for (const id of ['audio', 'del', 'prev']) $(id).disabled = !p; $('next').disabled = !order().length; $('save').disabled = !p && !l;
  let key, get;
  if (l) {
    const L = l.live, part = L.rows / L.height, long = modeSeconds(L.mode), left = long && Math.round(long * (1 - part));
    $('heroTitle').textContent = 'Receiving now'; $('heroMeta').textContent = `${mhz(l.freq_hz)} · ${modeName(L.mode)} · ${Math.round(100 * part)}%${left ? ` · about ${left} s left` : ''}`;
    $('bar').firstElementChild.style.width = `${100 * part}%`; key = `live ${l.band} ${L.updated}`; get = () => sstvPic.load(`/api/sstv/live/${encodeURIComponent(l.band)}.png?t=${L.updated}`);
  } else if (p) {
    $('heroTitle').textContent = S.sel == null ? 'Last picture' : 'Picture'; $('heroMeta').textContent = `${when(p.t)} · ${mhz(p.freq_hz)} · ${modeName(p.mode)}${p.complete ? '' : ' · partial'}`;
    const all = order(), i = all.indexOf(p); $('prev').disabled = i <= 0; $('next').disabled = i < 0 || i >= all.length - 1; key = `pic ${p.id}`; get = () => load(p);
  } else { $('heroTitle').textContent = 'Last picture'; $('heroMeta').textContent = ''; key = 'none'; }
  $('audio').textContent = p && clips.playing && clips.playing.i === p.i ? 'Stop audio' : 'Play audio'; S.hero = p;
  document.querySelectorAll('#gal button').forEach((b) => b.classList.toggle('sel', !!p && +b.dataset.id === p.id));
  key += $('clean').checked; if (key === heroKey) return; heroKey = key;
  if (!get) { $('heroNone').hidden = false; $('heroNone').textContent = S.ids == null ? 'Loading…' : 'No pictures yet. They appear here line by line as they arrive.'; $('heroPic').hidden = true; return; }
  try { const q = await get(); if (heroKey !== key) return; paint($('heroPic'), q); $('heroPic').hidden = false; $('heroNone').hidden = true; }
  catch (e) { if (heroKey === key) heroKey = ''; }         // try again at the next poll
}
const order = () => { const l = listed(), p = S.pics.find((x) => x.id === S.sel); return p && !l.includes(p) ? [...l, p].sort((a, b) => b.t - a.t || a.id - b.id) : l; };
function choose(p, up) { S.sel = p ? p.id : null; drawHero(); drawTimeline(); if (up && $('hero').getBoundingClientRect().top < 0) $('cols').scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'}); }
const step = (k) => { const l = order(), p = l[l.indexOf(S.hero) + k]; if (p) choose(p); };
$('prev').addEventListener('click', () => step(-1)); $('next').addEventListener('click', () => step(1));
$('toLive').addEventListener('click', () => choose(null));
$('clean').checked = mem.get('sstv.clean', true);
$('clean').addEventListener('change', () => { mem.set('sstv.clean', $('clean').checked); document.querySelectorAll('#gal canvas').forEach((c) => { c.dataset.done = ''; seen.unobserve(c); seen.observe(c); }); drawHero(); });
$('save').addEventListener('click', () => $('heroPic').toBlob((b) => {
  const a = document.createElement('a'), t = new Date(S.hero ? S.hero.t * 1000 : Date.now()), z = (n) => String(n).padStart(2, '0'); a.href = URL.createObjectURL(b);
  a.download = `sstv-${t.getFullYear()}${z(t.getMonth() + 1)}${z(t.getDate())}-${z(t.getHours())}${z(t.getMinutes())}.png`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}));
$('del').addEventListener('click', async () => {
  const p = S.hero; if (!p || !confirm(`Delete the picture of ${when(p.t)} and its audio? This can't be undone.`)) return;
  try { await api(`/api/sstv/pictures/${p.id}`, {method: 'DELETE'}); if (clips.playing && clips.playing.i === p.i) clips.stop(); loaded.delete(p.id); S.sel = null; S.ids = null; refresh(); } catch (e) { note(e.message); }
});

// ------------------------------------------------------------------ the gallery: pictures sent together are one set
function sets() {
  const out = [];
  for (const p of mine()) { const s = out.find((q) => q[0].band === p.band && q[q.length - 1].t - p.t <= TOGETHER); if (s) s.push(p); else out.push([p]); }
  return out.filter((s) => !bestOnly() || s.some((p) => score[p.id]));
}
const seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting && !e.target.dataset.done) { const c = e.target, p = S.pics.find((x) => x.id === +c.dataset.id); if (!p) continue; c.dataset.done = 1; load(p).then((q) => paint(c, q)).catch(() => { c.dataset.done = ''; }); } }, {rootMargin: '300px'});
let galHtml = '';
const FULL = (p) => p.complete * 2 + (score[p.id] || 0);
function drawGallery() {
  const bands = [...new Set(S.pics.filter((p) => keep(p.t)).map((p) => p.band))], prev = $('fBand').value, opts = '<option value="">all channels</option>' + channels().filter((c) => bands.includes(c.band)).map((c) => `<option value="${esc(c.band)}">${mhz(c.freq_hz)}</option>`).join('');
  if ($('fBand')._html !== opts) { $('fBand')._html = opts; $('fBand').innerHTML = opts; $('fBand').value = bands.includes(prev) ? prev : ''; }
  const l = sets(), n = l.reduce((a, s) => a + s.length, 0), hid = mine().length - n;
  $('count').textContent = n ? `${n} picture${n > 1 ? 's' : ''}${l.length < n ? ` in ${l.length} sets` : ''}${hid ? ` · ${hid} poor hidden` : ''}` : hid ? `${hid} poor hidden` : '';
  const pic = (p) => `<button type="button" data-id="${p.id}" title="${when(p.t)} · ${esc(modeName(p.mode))}${p.complete ? '' : ' · partial'}"><canvas data-id="${p.id}" width="${p.width}" height="${p.height}" role="img" aria-label="SSTV picture, ${when(p.t)}"></canvas></button>`;
  const html = l.map((s) => {
    const top = s.slice().sort((a, b) => FULL(b) - FULL(a) || b.t - a.t)[0], rest = s.filter((p) => p !== top);
    return `<li>${pic(top)}${rest.length ? `<div class="set">${rest.map(pic).join('')}</div>` : ''}<div class="cap"><span>${when(s[s.length - 1].t)}${s.length > 1 ? ` · ${s.length} pictures` : ''}</span><span>${mhz(top.freq_hz)} · ${esc(modeName(top.mode))}</span></div></li>`;
  }).join('') || `<li class="none">${S.pics.length && !mine().length ? 'No pictures since the reset.' : hid ? 'Only poor pictures here: All shows them.' : 'No pictures yet.'}</li>`;
  if (html !== galHtml) { galHtml = html; $('gal').innerHTML = html; seen.disconnect(); $('gal').querySelectorAll('canvas').forEach((c) => seen.observe(c)); }
  drawHero(); drawTimeline();
}
$('gal').addEventListener('click', (e) => { const b = e.target.closest('button[data-id]'); if (b) choose(S.pics.find((p) => p.id === +b.dataset.id), true); });
for (const id of ['best', 'all']) $(id).addEventListener('click', () => { for (const k of ['best', 'all']) { $(k).setAttribute('aria-pressed', k === id); $(k).classList.toggle('on', k === id); } drawGallery(); });
$('best').classList.add('on'); $('fBand').addEventListener('change', () => { S.sel = null; drawGallery(); });
if (window.statsReset) statsReset.onChange(() => { S.sel = null; drawGallery(); });

// ------------------------------------------------------------------ the timeline: every capture whose audio is kept
const LEFT = 96, RIGHT = 14, TOP = 24, LANE = 24;
const captures = () => [...S.pics.map((p) => ({i: p.i, t: p.t, s: p.seconds || (modeSeconds(p.mode) || 90) + 60, band: p.band, url: `/api/sstv/pictures/${p.id}.wav`, p, c: score[p.id] === 0 ? '--c-alt' : '--c-app', k: modeName(p.mode)})),
  ...S.failed.map((f) => ({i: 'f' + f.name, t: f.t, s: f.seconds, band: f.band, url: `/api/sstv/failed/${encodeURIComponent(f.name)}`, p: null, c: '--c-other', k: 'no picture decoded'}))].filter((c) => keep(c.t)).sort((a, b) => a.t - b.t);
function range() { const d = +$('span').value, now = Date.now() / 1000, c = captures(); return [d ? now - d * 86400 : c.length ? c[0].t - 3600 : now - 86400, now]; }
const inSpan = () => { const [a] = range(); return captures().filter((c) => c.t + c.s >= a); };
function drawTimeline() {
  const svg = $('timeline'), [a, b] = range(), rows = channels(), w = Math.max(680, $('tlBox').clientWidth), h = TOP + rows.length * LANE + 6, X = (t) => LEFT + (t - a) / (b - a) * (w - LEFT - RIGHT);
  const DAY = 86400, span = b - a, unit = [3600, 7200, 10800, 21600, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY].find((u) => span / u * 62 < w - LEFT) || 90 * DAY; let out = '';
  const d = new Date(a * 1000); d.setHours(0, 0, 0, 0);
  const put = (t) => { if (t < a) return; const x = X(t), D = new Date(t * 1000), l = D.getHours() ? D.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false}) : D.toLocaleDateString([], {month: 'short', day: 'numeric'}); out += `<line x1="${x}" x2="${x}" y1="${TOP - 4}" y2="${h}" stroke="var(--line)"/>${x < w - 24 ? `<text class="tick" x="${x}" y="14" text-anchor="middle">${l}</text>` : ''}`; };
  if (unit >= DAY) for (; d / 1000 < b; d.setDate(d.getDate() + unit / DAY)) put(d / 1000); else for (; d / 1000 < b; d.setHours(d.getHours() + unit / 3600)) put(d / 1000);
  rows.forEach((c, i) => { const y = TOP + i * LANE + LANE / 2; out += `<text class="lane" x="0" y="${y + 4}">${mhz(c.freq_hz)}</text><line x1="${LEFT}" x2="${w - RIGHT}" y1="${y}" y2="${y}" stroke="var(--line)" stroke-dasharray="2 3"/>`; });
  const on = clips.playing;
  for (const c of inSpan()) { const i = rows.findIndex((r) => r.band === c.band); if (i < 0) continue; const x = Math.max(LEFT, X(c.t)), sel = on ? on.i === c.i : c.p && S.sel === c.p.id; out += `<g class="ev${sel ? ' sel' : ''}" data-i="${esc(c.i)}"><title>${when(c.t)} · ${mhz(rows[i].freq_hz)} · ${esc(c.k)}</title><rect x="${x - 3}" y="${TOP + i * LANE}" width="${Math.max(12, X(c.t + c.s) - x + 6)}" height="${LANE}" fill="transparent" style="stroke:none"/><rect x="${x}" y="${TOP + i * LANE + 5}" width="${Math.max(5, X(c.t + c.s) - x)}" height="${LANE - 10}" rx="1.5" fill="var(${c.c})"/></g>`; }
  if (S.at != null && S.at >= a) out += `<line x1="${X(S.at)}" x2="${X(S.at)}" y1="${TOP - 4}" y2="${h}" stroke="var(--accent)" stroke-width="2"/>`;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`); svg.setAttribute('height', h); if (svg._html !== out) { svg._html = out; svg.innerHTML = out; }
  if (document.activeElement !== $('scrub')) $('scrub').value = S.at == null ? 0 : (S.at - a) / (b - a) * 1000;
  $('clock').textContent = S.at == null ? '–' : when(S.at); $('play').textContent = on ? 'Stop' : 'Play'; $('play').disabled = !on && !inSpan().length;
}
const clips = clipPlayer({url: (c) => c.url, list: '#nolist', onStart: () => stopListen(), next: (c) => inSpan().find((q) => q.t > c.t) || null,
  onState: (c) => { if (c) { S.at = c.t; if (c.p) S.sel = c.p.id; } drawHero(); drawTimeline(); }});
const playFrom = (c, on) => { clips.playOn = on; clips.play(c); };
$('audio').addEventListener('click', () => { const p = S.hero; if (!p) return; if (clips.playing && clips.playing.i === p.i) clips.stop(); else playFrom(captures().find((c) => c.i === p.i) || {i: p.i, t: p.t, s: 0, p, url: `/api/sstv/pictures/${p.id}.wav`}, false); });
$('play').addEventListener('click', () => { if (clips.playing) { clips.stop(); return; } const l = inSpan(), c = l.find((q) => q.t + q.s > (S.at ?? 0)) || l[0]; if (c) playFrom(c, true); });
$('scrub').addEventListener('input', () => { const [a, b] = range(); if (clips.playing) clips.stop(); S.at = a + $('scrub').value / 1000 * (b - a); drawTimeline(); });
$('timeline').addEventListener('click', (e) => { const g = e.target.closest('.ev'), c = g && captures().find((q) => q.i === g.dataset.i); if (!c) return; if (clips.playing && clips.playing.i === c.i) clips.stop(); else playFrom(c, false); });
$('span').addEventListener('change', () => { S.at = null; drawTimeline(); }); addEventListener('resize', drawTimeline);

// ------------------------------------------------------------------ listen to a channel: SSTV sounds like warbling tones
const audio = {ctx: null, gain: null, ws: null, next: 0};
function stopListen() {
  if (S.listen == null) return;
  audioFocus.release(); if (audio.ws) { const w = audio.ws; audio.ws = null; w.onmessage = w.onclose = null; w.close(); }
  S.listen = null; drawListen();
}
function startListen(c) {
  if (!c || c.parked) { note(c ? `${mhz(c.freq_hz)} is paused` : 'The SSTV monitor is off'); return; }
  if (clips.playing) clips.stop(); stopListen();
  if (!audio.ctx) { audio.ctx = new AudioContext(); audio.gain = audio.ctx.createGain(); audio.gain.connect(audio.ctx.destination); }
  audio.ctx.resume(); audio.gain.gain.value = +$('vol').value; audio.next = 0;
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + `/ws/audio/${c.ssrc}`); ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    const rate = new DataView(e.data).getUint32(0, true), pcm = new Int16Array(e.data, 4); if (!pcm.length) return;
    const buf = audio.ctx.createBuffer(1, pcm.length, rate), out = buf.getChannelData(0); for (let k = 0; k < pcm.length; k++) out[k] = pcm[k] / 32768;
    const src = audio.ctx.createBufferSource(), now = audio.ctx.currentTime; src.buffer = buf; src.connect(audio.gain);
    if (audio.next < now + 0.05 || audio.next > now + 1.0) audio.next = now + 0.2; src.start(audio.next); audio.next += buf.duration;
  };
  ws.onclose = () => { stopListen(); note('The sound stopped. Click Listen to go on.'); };
  audio.ws = ws; S.listen = c.ssrc; $('chan').value = c.band; audioFocus.claim(stopListen); receiverFocus.claim(); drawListen();      // Listen gives the RX888 to this tab
}
function drawListen() { const on = S.listen != null; $('listen').textContent = on ? 'Stop' : 'Listen'; $('listen').classList.toggle('on', on); if (scope) scope.draw(); }
$('listen').addEventListener('click', () => { if (S.listen != null) stopListen(); else startListen(chanBy($('chan').value)); });
$('chan').addEventListener('change', () => { if (S.listen != null) startListen(chanBy($('chan').value)); });
$('vol').value = mem.get('sstv.vol', 1); $('vol').addEventListener('input', () => { mem.set('sstv.vol', +$('vol').value); if (audio.gain) audio.gain.gain.value = +$('vol').value; });

// ------------------------------------------------------------------ the channels, end to end; named by frequency
const HUE = [210, 160, 35, 280, 340, 95], tag = (c) => mhz(c.freq_hz), byTag = (t) => channels().find((c) => tag(c) === t);
const bandColor = (t) => `hsl(${HUE[Math.max(0, channels().findIndex((c) => tag(c) === t)) % HUE.length]} 55% 50%)`;
const side = (c, a, b) => (c.mode === 'lsb' ? [c.freq_hz - b, c.freq_hz - a] : [c.freq_hz + a, c.freq_hz + b]);
let open_ = '', scope = null;
scope = weakScope({
  bands: () => channels().map((c) => { const [lo, hi] = side(c, 0, 3000); return {band: tag(c), lo, hi, dial_hz: c.freq_hz}; }), band: () => open_, onBand: (b) => { open_ = b; },
  keep: 60, counts: () => new Map(), countWord: 'pictures',
  names: () => channels().filter((c) => c.live || c.state.startsWith('capturing')).map((c) => ({key: c.band, band: tag(c), f: side(c, 1900, 1900)[0], text: c.live ? modeName(c.live.mode) : 'signal', db: 20, age: 0, on: true, sel: false})),
  pickName: (n) => { S.follow = n.key; choose(null); },
  passband: () => { const c = channels().find((q) => q.ssrc === S.listen); return c ? side(c, 0, 3000) : null; },
  onPlace: (t) => { const c = byTag(t); if (c && c.ssrc === S.listen) stopListen(); else startListen(c); },
});
$('start').addEventListener('click', async () => { $('start').disabled = true; try { S.info = await api('/api/sstv', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({on: true})}); } catch (e) { note(e.message); } $('start').disabled = false; drawState(); });
function drawState() {
  const l = channels(), opts = l.map((c) => `<option value="${esc(c.band)}">${mhz(c.freq_hz)} · ${esc(c.band.replace('-alt', ''))}</option>`).join(''), busy = l.filter((c) => c.live || c.state.startsWith('capturing')), v = $('chan').value;
  if ($('chan')._html !== opts) { $('chan')._html = opts; $('chan').innerHTML = opts; $('chan').value = chanBy(v) ? v : chanBy('20m') ? '20m' : (l[0] || {}).band; }
  $('start').hidden = !S.info || S.info.running;
  $('state').textContent = !S.info ? '' : !S.info.running ? 'The SSTV monitor is off' : busy.length ? busy.map((c) => `${mhz(c.freq_hz)}: ${c.live ? 'receiving' : 'a signal, waiting for its picture'}`).join(' · ') : l.length && l.every((c) => c.parked) ? 'Paused: the RX888 is busy' : 'Waiting for a picture';
  $('state').title = l.filter((c) => c.last && c.last.video != null).map((c) => `${mhz(c.freq_hz)}: ${c.last.video.toFixed(2)} in the picture band (starts at 0.48), ${c.triggers} signals`).join('\n');
  const c = S.listen != null && l.find((q) => q.ssrc === S.listen); if (S.listen != null && S.info && !c) { stopListen(); note('The channel restarted. Click Listen to go on.'); }
}

// ------------------------------------------------------------------ polling
async function refresh() {
  try {
    S.info = await api('/api/sstv'); drawState();
    const [pics, failed] = await Promise.all([api('/api/sstv/pictures?limit=500'), S.noFailed ? [] : api('/api/sstv/failed').catch(() => { S.noFailed = true; return []; })]), ids = pics.map((p) => p.id) + '|' + failed.map((f) => f.name);
    if (ids !== S.ids) {
      S.pics = pics.map((p) => ({...p, i: 'p' + p.id})); S.failed = failed; S.ids = ids; drawGallery();
      const fresh = S.pics.filter((p) => score[p.id] == null); for (let k = 0; k < fresh.length; k += 6) { await Promise.allSettled(fresh.slice(k, k + 6).map(load)); drawGallery(); }
    } else { drawHero(); drawTimeline(); }
  } catch (e) { $('state').textContent = /RX888/.test(e.message) ? e.message : 'The monitor isn’t reachable'; }
}
$('theme').append(specTheme.button());
let busy_ = false; const tick = async () => { if (busy_) return; busy_ = true; await refresh(); busy_ = false; };
tick(); setInterval(tick, 3000);
