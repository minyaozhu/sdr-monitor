// SPDX-License-Identifier: GPL-3.0-or-later
// The Transcript section of the SSB, Broadcast and Explore tabs: what was said on the channel being heard, each tab its own list.
//   const talk = Transcript({page, radios: ['rx888', ...], now, name, shown, note, volume, onClip})      fills #talk
//     now()      -> {ssrc, radio} while listening, else null         name(freq_hz, mode)  -> what a line says about where it was
//     none()     -> why what is heard can't be transcribed, or ''
//     shown()    -> is the page in front                             onClip()  a recording starts or ends (talk.clip): mute the live sound
// Each radio's sdrapp writes down one channel at a time (sdrapp/ssbvoice.py), for as long as the heartbeats of the page come.
'use strict';
function Transcript(o) {
  const box = document.getElementById('talk'), esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
  document.head.insertAdjacentHTML('beforeend', `<style>
#talk{min-height:0;display:flex;flex-direction:column;gap:6px;padding:10px 14px 0;border-top:1px solid var(--line);background:var(--bar)}
#tlog{list-style:none;margin:0;padding:0;overflow:auto;flex:1;min-height:0} #tlog li{display:grid;grid-template-columns:64px 128px minmax(0,1fr) auto;gap:4px 10px;align-items:center;padding:4px 0;border-top:1px solid var(--line)}
#tlog li.muted{display:block} #tlog button{padding:2px 9px} .said{overflow-wrap:anywhere} .said small{display:block;color:var(--muted);font-size:12.5px}
@media (max-width:820px){#tlog{max-height:50vh}#tlog li{grid-template-columns:auto 1fr auto}#tlog .said{grid-column:1/-1;grid-row:2}}</style>`);
  box.innerHTML = `<div class="row"><h2 id="tTitle">Transcript</h2><label class="muted"><input type="checkbox" id="tOn"> Transcribe</label><label class="muted"><input type="checkbox" id="tEmpty"> Show no-words</label><span class="muted push" id="tStatus" role="status"></span></div>
    <ul id="tlog"></ul><audio id="tPlayer" hidden></audio>`;
  box.setAttribute('aria-labelledby', 'tTitle');
  const $ = (id) => document.getElementById(id), KEY = `transcribe.${o.page}`, me = {clip: null, stop: stopClip, beat};
  const call = async (path, radio, body) => {
    const r = await fetch(`${path}${path.includes('?') ? '&' : '?'}radio=${radio}`, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText); return r.json();
  };
  try { $('tOn').checked = localStorage.getItem(KEY) !== '0'; } catch (e) { $('tOn').checked = true; }
  let told = null, polling = false, list = []; const newest = {};      // told: the channel the last heartbeat was for
  async function beat() {
    const on = $('tOn').checked, c = o.now();
    if (told && (!on || !c || c.ssrc !== told.ssrc)) { const t = told; told = null; call('/api/ssb/transcribe/beat', t.radio, {ssrc: t.ssrc, transcribe: false, page: o.page}).catch(() => {}); }      // done with that one
    if (!on || !c) { $('tStatus').textContent = on ? (o.none && o.none()) || 'Listen to something to transcribe it' : ''; return; }
    told = c;
    try {
      const r = await call('/api/ssb/transcribe/beat', c.radio, {ssrc: c.ssrc, transcribe: true, page: o.page});
      if (told === c) $('tStatus').textContent = r.listening ? `Listening for speech on ${o.name(r.freq_hz, r.mode)}` + (r.pending ? ` · ${r.pending} being transcribed` : '') : 'Starting…';
    } catch (e) { $('tStatus').textContent = e.message; }
  }
  function draw() {
    const l = list.filter((r) => r.text || $('tEmpty').checked).slice(0, 300);
    $('tlog').innerHTML = l.map((r) => { const on = me.clip === r.id; return `<li><span class="num muted">${new Date(r.t0 * 1000).toLocaleTimeString([], {hour12: false})}</span><span class="num muted">${r.freq_hz ? esc(o.name(r.freq_hz, r.mode)) : ''}</span>
      <span class="said${r.text ? '' : ' muted'}">${esc(r.text || '(no words)')}${r.lang ? `<small>${r.orig ? 'Translated from ' : ''}${esc(r.lang)}${r.orig ? ': ' + esc(r.orig) : ''}</small>` : ''}</span><button data-clip="${esc(r.id)}" aria-label="${on ? 'Stop' : 'Play'} the recording">${on ? '■' : '▶'}</button></li>`; }).join('') || '<li class="muted">Nothing yet.</li>';
  }
  async function poll() {
    if (polling || !o.shown()) return; polling = true;
    const got = (await Promise.all(o.radios.map(async (radio) => {
      try {
        const add = await call(`/api/ssb/transcripts?page=${o.page}&after=${newest[radio] || 0}&empty=true&limit=300`, radio);
        newest[radio] = Math.max(newest[radio] || 0, ...add.map((r) => r.t0)); return add.map((r) => ({...r, radio, id: `${r.day}/${r.clip}`}));
      } catch (e) { return []; /* restarting */ }
    }))).flat();
    if (got.length || !list.length) { list = [...got, ...list].sort((a, b) => b.t0 - a.t0).slice(0, 600); draw(); }
    polling = false;
  }
  function stopClip() { if (!me.clip) return; $('tPlayer').pause(); me.clip = null; o.onClip(); draw(); }
  $('tlog').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-clip]'), r = b && list.find((x) => x.id === b.dataset.clip); if (!r) return; if (me.clip === r.id) { stopClip(); return; }
    me.clip = r.id; o.onClip(); draw();                    // the live sound waits, muted
    $('tPlayer').volume = Math.min(1, o.volume()); $('tPlayer').src = `/api/ssb/clip/${encodeURIComponent(r.day)}/${encodeURIComponent(r.clip)}?radio=${r.radio}`;
    $('tPlayer').play().catch((x) => { if (x.name !== 'AbortError') { stopClip(); o.note('Could not play the recording', true); } });
  });
  $('tPlayer').addEventListener('ended', stopClip);
  $('tOn').addEventListener('change', () => { try { localStorage.setItem(KEY, $('tOn').checked ? '1' : '0'); } catch (e) { /* private window */ } beat(); });
  $('tEmpty').addEventListener('change', draw);
  setInterval(beat, 4000); setInterval(poll, 3000); beat(); poll();
  return me;
}
