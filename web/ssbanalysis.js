// SPDX-License-Identifier: GPL-3.0-or-later
// The SSB tab's analysis mode: record every conversation on 20 and 40 m for hours or days (hf/ssb_trial.py, a program of its
// own), read them, hear the clips, and have the local model write a digest. Uses ssb.js's $, esc, api, khz, keep and summary.js's md.
'use strict';
(function () {
  if (window.RX888_ONLY) return;
  const REC = '/both/api/ssb/record', MIN_WORDS = 25, hm = (t) => new Date(t * 1000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
  const day = (t) => new Date(t * 1000).toLocaleDateString([], {weekday: 'short'}) + ' ' + hm(t), n = (x) => (x || 0).toLocaleString();
  let on = false, s = null, list = [], open = null, drawn = '', digestAt = null, busy = false, playing = null, player = null, turn = 0;
  const say = (t) => { $('anaNote').textContent = t || ''; };
  const nothing = () => { put($('anaText'), '<span class="muted">Click a conversation to read it.</span>'); $('anaWhat').textContent = 'Transcript'; };
  const was = new Map(), put = (el, html) => { if (was.get(el) !== html) { el.innerHTML = html; was.set(el, html); } };        // only what changed: no lost clicks or scrolling

  function mode(x) {
    on = x; keep.set('analysis', x ? '1' : '0'); $('cols').hidden = $('talk').hidden = x; $('ana').hidden = !x; document.body.classList.toggle('ana', x);
    if (x) poll(true); else if (player) stopClip();
  }
  $('toAna').addEventListener('click', () => mode(true)); $('anaBack').addEventListener('click', () => mode(false));

  function drawState() {
    const b = $('anaGo'), rec = s.on && s.state === 'recording'; $('toAnaOn').hidden = !s.on;
    b.disabled = busy || (s.on && !rec); b.classList.toggle('on', rec); b.textContent = rec ? 'Stop recording' : 'Start recording';
    $('anaForBox').hidden = s.on; $('anaResume').hidden = !s.resumable; $('anaResume').disabled = busy;
    const what = `${n(s.clips)} clips, ${n(s.words)} words${s.waiting_clips ? `, ${n(s.waiting_clips)} waiting to be read` : ''}`;
    $('anaState').textContent = s.state === 'none' ? 'Nothing recorded yet' : rec ? `Following ${s.receivers} of up to ${s.slots}${s.missed_now ? ` (${s.missed_now} more waiting)` : ''} · ${what} · until ${day(s.ends)}`
      : s.on ? `${s.state[0].toUpperCase()}${s.state.slice(1)}… · ${what}` : `${s.interrupted ? 'Interrupted' : 'Finished'} · began ${day(s.began)} · ${what}`;
  }
  function drawList() {
    const l = list.filter((c) => $('anaShort').checked || c.words >= MIN_WORDS || c.id === open).sort((a, b) => b.t1 - a.t1);
    $('anaN').textContent = `Conversations (${l.length}${l.length < list.length ? ` of ${list.length}` : ''})`;
    put($('anaList'), l.map((c) => `<button class="sig" data-id="${esc(c.id)}" aria-pressed="${c.id === open}"><b>${khz(c.freq_hz)} ${esc(c.mode.toUpperCase())}</b><b class="${c.live ? 'on' : ''}">${c.live ? 'now' : hm(c.t1)}</b><span>${esc(c.band)} · ${day(c.t0)} · ${n(c.words)} words</span><span>${esc(c.last)}</span></button>`).join('')
      || `<span class="muted">${list.length ? 'Only short ones so far.' : 'None yet.'}</span>`);
  }
  async function read(scroll) {
    if (!open) return;
    const id = open, c = list.find((x) => x.id === id); let l;
    try { l = await api('GET', `${REC}/conversations/${encodeURIComponent(id)}`); } catch (e) { if (e.status === 404 && open === id) { open = null; nothing(); } return; }
    if (open !== id) return;
    if (c) $('anaWhat').textContent = `${khz(c.freq_hz)} kHz ${c.mode.toUpperCase()} · ${day(c.t0)}–${hm(c.t1)}`;
    const box = $('anaText'), end = scroll || box.scrollHeight - box.scrollTop - box.clientHeight < 30;
    put(box, l.map((r) => `<div class="anaSaid"><button data-clip="${esc(r.clip || '')}" ${r.clip ? '' : 'disabled title="The sound was deleted"'} aria-label="Play">▶</button><span class="muted num">${hm(r.t0)}</span><span>${esc(r.text)}${r.lang ? `<span class="muted"><br>${r.orig ? 'Translated from ' : ''}${esc(r.lang)}${r.orig ? ': ' + esc(r.orig) : ''}</span>` : ''}</span></div>`).join(''));
    if (end) box.scrollTop = box.scrollHeight;
    mark();
  }
  const mark = () => { for (const b of $('anaText').querySelectorAll('button')) b.textContent = b.dataset.clip && b.dataset.clip === playing ? '■' : '▶'; };
  function stopClip() { if (player) { player.onended = player.onerror = null; player.pause(); player = null; audioFocus.release(); } playing = null; mark(); }
  function play(clip) {
    const same = clip === playing; if (player) stopClip(); if (same) return;
    if (st.listening) stopAudio();                       // the receiver, in the same page
    audioFocus.claim(stopClip); playing = clip; player = new Audio(`${REC}/clip/${clip}`); player.volume = Math.min(1, +$('vol').value || 1);
    player.onended = stopClip; player.onerror = () => { stopClip(); say('That clip can’t be played'); };
    player.play().catch(() => {}); mark();
  }
  async function digest() {
    const d = await api('GET', REC + '/digest'); $('anaWrite').disabled = d.busy || !list.length; $('anaWrite').textContent = d.busy ? 'Writing…' : 'Write digest';
    $('anaWhen').textContent = d.busy ? 'takes a few minutes' : d.t ? day(d.t) : '';
    if (d.error) say(d.error);
    if (d.t !== digestAt || !drawn) { digestAt = d.t; drawn = 'y'; $('anaDigest').innerHTML = d.text ? md(d.text.replace(/^---$/m, '')) : '<span class="muted">None yet. One is written when the recording ends, or press Write digest.</span>'; }
  }
  async function poll(now) {
    if (document.hidden || (!on && !now && s && ++turn % 6)) return;
    try {
      const first = !s; s = await api('GET', REC); $('toAna').hidden = false; drawState();
      if (first && !on && keep.get('analysis', '0') === '1') { mode(true); return; }
      if (!on) return;
      list = await api('GET', REC + '/conversations'); drawList(); await read(); await digest();
    } catch (e) { if (on) say(e.message); }              // a monitor not restarted since the update has no such call: no button then
  }
  async function press(body) {
    busy = true; say(''); drawState();
    try { await api('POST', REC, body); if (body.on && !body.resume) { open = null; list = []; nothing(); } } catch (e) { say(e.message); }
    busy = false; poll(true);
  }
  $('anaGo').addEventListener('click', () => {
    if (!s.on) press({on: true, hours: +$('anaFor').value});
    else if (confirm('Stop recording now? What it has is read to the end, then the digest is written.')) press({on: false});
  });
  $('anaResume').addEventListener('click', () => press({on: true, resume: true}));
  $('anaShort').addEventListener('change', drawList);
  $('anaList').addEventListener('click', (e) => { const b = e.target.closest('[data-id]'); if (b) { open = b.dataset.id; drawList(); read(true); } });
  $('anaText').addEventListener('click', (e) => { const c = e.target.dataset.clip; if (c) play(c); });
  $('anaWrite').addEventListener('click', async () => { say(''); try { await api('POST', REC + '/digest', {minutes: +$('anaSpan').value}); } catch (e) { say(e.message); } poll(true); });
  addEventListener('ana-open', (e) => { open = e.detail; drawList(); read(true); });               // from the People view
  setInterval(poll, 5000); document.addEventListener('visibilitychange', () => poll(true)); poll(true);
})();
