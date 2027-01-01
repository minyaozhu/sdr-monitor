// SPDX-License-Identifier: GPL-3.0-or-later
// SSB analysis, People: who was heard, on which frequencies and at what hours, and who talks with whom (hf/ssb_people.py works it out
// from the recordings). Uses ssb.js's $, esc, api, keep and prefixes.js's prefixInfo.
'use strict';
(function () {
  if (window.RX888_ONLY) return;
  const URL_ = '/both/api/ssb/record/people', n = (x) => (x || 0).toLocaleString();
  const at = (t) => new Date(t * 1000).toLocaleString([], {weekday: 'short', hour: '2-digit', minute: '2-digit'});
  let d = null, t = 0, s = {}, on = false, pick = null, by = new Map(), ties = new Map();
  const title = (p) => p.call || p.name, label = (p) => p.call ? p.call + (p.name ? ` ${p.name}` : '') : `${p.name} (no call sign)`;
  const country = (p) => { const c = p.call && prefixInfo(p.call); return c ? c.name : ''; };
  const where = (p) => p.places.length ? p.places[0].place : country(p);
  const once = (p) => p.times < 2 && !(p.call && p.name);
  const mhz = (f) => `${f.khz.toLocaleString('en-US', {useGrouping: false})} kHz ${f.mode.toUpperCase()}`;
  const hoursOf = (h) => { const on = h.map((x, i) => x ? i : -1).filter((i) => i >= 0); return on.length ? `${String(on[0]).padStart(2, '0')}–${String((on[on.length - 1] + 1) % 24).padStart(2, '0')} h` : ''; };

  function take(x) {
    d = x; by = new Map(d.people.map((p) => [p.id, p])); ties = new Map(d.people.map((p) => [p.id, []]));
    for (const l of d.links) for (const [a, b] of [[l.a, l.b], [l.b, l.a]]) if (ties.has(a) && by.has(b)) ties.get(a).push({...l, other: b});
    for (const l of ties.values()) l.sort((x, y) => y.talked.length - x.talked.length || y.together.length - x.together.length);
    if (pick && !by.has(pick)) pick = null;
  }
  function drawList() {
    const q = $('whoFind').value.trim().toLowerCase();
    const l = d.people.filter((p) => q ? [p.call, p.name, country(p), ...p.also, ...p.other_names, ...p.places.map((x) => x.place), ...p.freqs.map((f) => String(f.khz))].some((x) => x && x.toLowerCase().includes(q)) : $('whoOnce').checked || !once(p) || p.id === pick);
    $('whoN').textContent = `Speakers (${l.length}${l.length < d.people.length ? ` of ${d.people.length}` : ''})`;
    $('whoList').innerHTML = l.map((p) => `<button class="sig" data-who="${esc(p.id)}" aria-pressed="${p.id === pick}"><b>${esc(title(p))}${p.call && p.name ? ` · ${esc(p.name)}` : ''}</b><b>${n(p.times)}×</b><span>${esc([where(p), p.call ? '' : 'no call sign heard'].filter(Boolean).join(' · ') || 'place not heard')}</span><span>${esc(p.freqs.slice(0, 3).map((f) => f.khz).join(', '))} kHz · heard ${hoursOf(p.hours)}</span></button>`).join('') || '<span class="muted">Nobody.</span>';
  }
  const bars = (h, what) => { const m = Math.max(1, ...h); return `<div class="hrs" role="img" aria-label="${esc(what)}">${h.map((x, i) => `<i class="${x ? '' : 'no'}" style="height:${x ? Math.max(12, 100 * x / m) : 2}%" title="${String(i).padStart(2, '0')}:00 · ${x}"></i>`).join('')}</div><div class="hrsAx"><span>0</span><span>6</span><span>12</span><span>18</span><span>24 h</span></div>`; };
  const person = (id) => `<button class="lnk" data-who="${esc(id)}">${esc(label(by.get(id)))}</button>`;
  const talk = (i) => { const c = d.conversations[i]; return `<button class="lnk" data-conv="${esc(c.id)}">${at(c.t0)} · ${(c.freq_hz / 1000).toFixed(1)} kHz</button>`; };

  function overview() {
    const l = d.people, calls = l.filter((p) => p.call), f = new Map(), h = Array(24).fill(0);
    for (const p of l) { p.hours.forEach((x, i) => { h[i] += x ? 1 : 0; }); for (const x of p.freqs) { const k = mhz(x), g = f.get(k) || {...x, who: []}; g.who.push(p); f.set(k, g); } }
    const top = [...f.values()].filter((x) => x.who.length > 1).sort((a, b) => b.who.length - a.who.length).slice(0, 12), net = new Map(d.nets.map((x) => [x.khz, x.name])), spoke = d.links.filter((x) => x.talked.length).length;
    const places = new Map(); for (const p of l) for (const x of p.places.slice(0, 1)) places.set(x.place, (places.get(x.place) || 0) + 1);
    return `<p>${n(calls.length)} call signs and ${n(l.length - calls.length)} first names without one, in ${n(d.conversations.length)} conversations. ${n(calls.filter((p) => p.name).length)} call signs have a name, ${n(l.filter((p) => p.places.length).length)} speakers have a place. ${n(spoke)} pairs spoke to each other.</p>
      <p class="muted">Heard by speech recognition: a call sign or name may be wrong, more so if heard once. “Heard” counts when a call or name was said, by its owner or by others.${d.unread ? ` ${n(d.unread)} conversations couldn’t be read.` : ''}</p>
      <h3>Busiest frequencies</h3><table>${top.map((x) => `<tr><td>${mhz(x)}${net.has(x.khz) ? `<br><span class="muted">${esc(net.get(x.khz))}</span>` : ''}</td><td>${x.who.slice(0, 5).map((p) => person(p.id)).join(', ')}</td><td class="num">${n(x.who.length)}</td></tr>`).join('')}</table>
      <h3>Speakers heard by hour of the day</h3>${bars(h, 'Speakers heard by hour')}
      ${places.size ? `<h3>Places given on the air</h3><p>${[...places].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([x, c]) => esc(x) + (c > 1 ? ` (${c})` : '')).join(' · ')}</p>` : ''}`;
  }
  function about(p) {
    const c = country(p), l = ties.get(p.id);
    return `<p>${[p.name ? `Name heard: <b>${esc(p.name)}</b>${p.other_names.length ? ` (also ${esc(p.other_names.join(', '))})` : ''}` : 'No name heard', p.places.length ? '' : c ? `Place not heard; call sign issued in: ${esc(c)}` : 'Place not heard'].filter(Boolean).join('. ')}.</p>
      ${p.places.map((x) => `<p>Place heard: <b>${esc(x.place)}</b>${x.quote ? ` <span class="muted">“${esc(x.quote.slice(0, 220))}”</span>` : ''}</p>`).join('')}
      ${p.also.length ? `<p class="muted">Also heard as ${esc(p.also.join(', '))}, taken for the same call sign.</p>` : ''}
      <h3>Frequencies</h3><table>${p.freqs.slice(0, 12).map((f) => `<tr><td>${mhz(f)}</td><td class="muted">${at(f.first)}${f.last - f.first > 60 ? ' – ' + at(f.last) : ''}</td><td class="num">${n(f.times)}×</td></tr>`).join('')}</table>
      <h3>Hours of the day</h3>${bars(p.hours, 'Conversations by hour')}
      <h3>Connections</h3>${l.length ? `<table>${l.slice(0, 100).map((x) => `<tr><td>${person(x.other)}</td><td class="muted">${x.talked.length ? 'spoke to each other' : 'on the same frequency'}</td><td class="num">${n(x.talked.length || x.together.length)}×</td></tr>`).join('')}</table>` : '<p class="muted">None heard.</p>'}
      <h3>Where it was heard</h3>${p.talks.slice(0, 12).map((x) => `<p>${talk(x.conv)}${x.lines.map((y) => `<br><span class="muted">“${esc(y.text.slice(0, 260))}”</span>`).join('')}</p>`).join('')}`;
  }
  // Each group of people who spoke with each other by itself, the best connected one in the middle; or the chosen one and theirs.
  function drawNet() {
    const box = $('whoNet'), w = Math.max(260, (box.clientWidth || 400) - 14), tie = (x) => ({a: x.a, b: x.b, talked: x.talked.length, n: x.talked.length || x.together.length});
    let l = d.links.filter((x) => by.has(x.a) && by.has(x.b) && x.talked.length).map(tie), cut = 0;
    if (pick) { const t = ties.get(pick), m = t.slice(0, 20), ids = new Set(m.map((x) => x.other)); cut = t.length - m.length; l = m.map(tie).concat(l.filter((x) => ids.has(x.a) && ids.has(x.b))); }
    if (!l.length) { box.innerHTML = `<span class="muted">${pick ? 'Nobody else was heard with this one.' : 'Nobody was heard speaking to another yet.'}</span>`; return; }
    const next = new Map(); for (const e of l) for (const [x, y] of [[e.a, e.b], [e.b, e.a]]) next.set(x, (next.get(x) || new Set()).add(y));
    const deg = (i) => next.get(i).size, seen = new Set(), groups = [];
    for (const id of [...next.keys()].sort((x, y) => (y === pick) - (x === pick) || deg(y) - deg(x))) {
      if (seen.has(id)) continue;
      const g = [id]; seen.add(id);
      for (let i = 0; i < g.length; i++) for (const o of next.get(g[i])) if (!seen.has(o)) { seen.add(o); g.push(o); }
      groups.push(g);
    }
    const v = new Map(), heads = [], cols = Math.max(1, Math.floor(w / 190)), cw = w / cols; let y = 0, col = 0;
    for (const g of groups.sort((x, z) => z.length - x.length)) {
      const e = l.find((x) => g.includes(x.a)), k = d.links.find((x) => x.a === e.a && x.b === e.b), c = d.conversations[(k.talked[0] ?? k.together[0])];
      if (g.length === 2 && !pick) {                       // pairs side by side
        heads.push([col * cw + 4, y + 12, c]); v.set(g[0], [col * cw + cw * 0.27, y + 30]); v.set(g[1], [col * cw + cw * 0.73, y + 30]);
        if (++col === cols) { col = 0; y += 66; }
        continue;
      }
      const ring = g.slice(1), h = pick ? Math.max(300, 90 + ring.length * 24) : 92 + ring.length * 20, rx = w / 2 - 46, ry = h / 2 - 32;
      if (!pick) heads.push([4, y + 12, c]);
      v.set(g[0], [w / 2, y + h / 2]);
      ring.forEach((id, i) => { const t = 2 * Math.PI * (i + 0.5) / ring.length, r = ring.length > 8 && i % 2 ? 0.66 : 1; v.set(id, [w / 2 + rx * r * Math.sin(t), y + h / 2 - ry * r * Math.cos(t)]); });
      y += h;
    }
    const high = y + (col ? 66 : 0) + 6;
    box.innerHTML = `${cut ? `<div class="muted">and ${n(cut)} more in the list</div>` : ''}<svg role="group" aria-label="Connections" width="${w}" height="${high}">${heads.map(([x, z, c]) => `<text class="head" x="${x}" y="${z}">${Math.round(c.freq_hz / 1000)} kHz</text>`).join('')}${l.map((e) => { const a = v.get(e.a), b = v.get(e.b); return `<line class="${e.talked ? '' : 'dash'}" x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}" stroke-width="${Math.min(5, 1 + e.n)}"></line>`; }).join('')}${[...v].map(([id, [x, z]]) => { const q = by.get(id), r = Math.min(10, 4 + deg(id)); return `<g data-who="${esc(id)}" class="${id === pick ? 'me' : ''}" tabindex="0" role="button" aria-label="${esc(label(q))}"><title>${esc(label(q))}${where(q) ? ', ' + esc(where(q)) : ''}</title><circle cx="${x.toFixed(1)}" cy="${z.toFixed(1)}" r="${r}"></circle><text x="${x.toFixed(1)}" y="${(z + r + 11).toFixed(1)}">${esc(title(q))}</text></g>`; }).join('')}</svg>`;
  }
  function draw() {
    $('whoGo').disabled = !!s.busy; $('whoGo').textContent = s.busy ? 'Reading…' : d ? 'Update' : 'Find speakers';
    $('whoWhen').textContent = s.busy ? (s.of ? `${n(s.done)} of ${n(s.of)}` : 'starting') : s.t ? at(s.t) : '';
  }
  function drawAll() {
    if (!d) { $('whoText').innerHTML = '<span class="muted">Press Find speakers: the local model reads every recorded conversation. A day’s recording takes about half an hour.</span>'; return; }
    const p = pick && by.get(pick); $('whoWhat').textContent = p ? label(p) : 'Overview'; $('whoAll').hidden = !p;
    drawList(); $('whoText').innerHTML = p ? about(p) : overview(); $('whoText').scrollTop = 0; drawNet();
  }
  async function poll() {
    if (document.hidden || $('ana').hidden || (!on && s.t !== undefined)) return;
    try {
      const first = s.t === undefined; s = await api('GET', `${URL_}?since=${t}`); $('anaView').hidden = false;
      if (s.data) { take(s.data); t = s.t; }
      if (first && keep.get('people', '0') === '1') { view(true); return; }
      draw(); if (on && (s.data || first)) drawAll();
      if (s.error) $('anaNote').textContent = s.error;
    } catch (e) { if (on) $('anaNote').textContent = e.message; }          // a monitor not restarted since the update has no such call
  }
  function view(x) {
    on = x; keep.set('people', x ? '1' : '0'); $('anaCols').hidden = x; $('whoCols').hidden = !x;
    for (const b of $('anaView').children) b.setAttribute('aria-pressed', String((b.dataset.view === 'people') === x));
    if (x) { draw(); drawAll(); poll(); }
  }
  const choose = (id) => { pick = id; drawAll(); };
  $('anaView').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) view(b.dataset.view === 'people'); });
  $('whoCols').addEventListener('click', (e) => {
    const w = e.target.closest('[data-who]'), c = e.target.closest('[data-conv]');
    if (w) choose(w.dataset.who); else if (c) { view(false); dispatchEvent(new CustomEvent('ana-open', {detail: c.dataset.conv})); }
  });
  $('whoNet').addEventListener('keydown', (e) => { const g = e.target.closest('[data-who]'); if (g && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); choose(g.dataset.who); } });
  $('whoAll').addEventListener('click', () => choose(null)); $('whoFind').addEventListener('input', () => d && drawList()); $('whoOnce').addEventListener('change', () => d && drawList());
  $('whoGo').addEventListener('click', async () => { $('anaNote').textContent = ''; try { await api('POST', URL_); } catch (e) { $('anaNote').textContent = e.message; } poll(); });
  let wait = 0; addEventListener('resize', () => { clearTimeout(wait); wait = setTimeout(() => { if (on && d) drawNet(); }, 200); });
  $('toAna').addEventListener('click', () => setTimeout(poll, 0)); setInterval(poll, 5000); document.addEventListener('visibilitychange', poll); poll();
})();
