// SPDX-License-Identifier: GPL-3.0-or-later
// TV tab: a guide of every program known, one click to watch it (HLS from sdrapp, tvplayer.js) or
// record it, and the recordings. sdrapp/tv.py does the work; tvband.js draws the strip over the whole TV band.
'use strict';
(function () {
  const $ = (id) => document.getElementById(id), video = $('video');
  const WEAK_DB = 15;           // under this a station rarely decodes: dimmed in the guide
  let st = {}, scanning = false, wish = null, asking = false;     // wish: the program clicked, until the station has listed it

  const mhz = (n) => ((tvBand.lowHz(n) + 3e6) / 1e6).toFixed(0);
  async function api(path, body, method) {
    const r = await fetch('/api/tv' + path, body === undefined && !method ? {cache: 'no-store'} :
      {method: method || 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {})});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.detail || r.statusText);
    return j;
  }
  const say = (t) => { if ($('msg').textContent !== (t || '')) $('msg').textContent = t || ''; };
  const put = (id, t) => { if ($(id).textContent !== t) $(id).textContent = t; };
  const isOn = () => ['tuning', 'searching', 'live'].includes(st.state);
  const blocked = () => !!(window.REGION && !REGION.tv) || scanning || st.state === 'scanning' || (st.missing || []).length > 0;

  // ---- the player. Started from another tab (Explore), it plays there: here only once this tab is looked at
  const player = TvPlayer(video, say);
  let mine = false;
  const attach = () => { if (mine || video.clientWidth) player.attach(); }, detach = player.detach;

  // ---- the sound track and the captions
  const language = (code) => { try { const n = new Intl.DisplayNames(['en'], {type: 'language'}).of(code); return n && n !== code ? n : code.toUpperCase(); } catch (e) { return code.toUpperCase(); } };
  function trackNames(tracks) {
    const names = tracks.map((t, i) => (t.lang ? language(t.lang) : `Track ${i + 1}`) + (t.kind === 'description' ? ', audio description' : t.kind ? `, ${t.kind}` : ''));
    return names.map((n, i) => (names.indexOf(n) !== names.lastIndexOf(n) ? `${n} (${i + 1})` : n));       // two the station calls the same
  }
  let soundDrawn = '';
  function renderSound() {
    const tracks = st.state === 'live' && !wish && st.tracks || [], key = JSON.stringify(tracks);
    $('audioRow').hidden = tracks.length < 2 || !!window.RX888_ONLY;
    if (key !== soundDrawn) {
      soundDrawn = key;
      $('audio').replaceChildren(...trackNames(tracks).map((n, i) => new Option(n, tracks[i].pid)));
    }
    if (st.audio && !asking && +$('audio').value !== st.audio) $('audio').value = st.audio;
    $('audio').disabled = asking;
  }
  $('audio').onchange = async () => {
    say(''); asking = true; $('audio').disabled = true;
    try { st = await api('/audio', {pid: +$('audio').value}); detach(); } catch (e) { say(e.message); }
    asking = false; render();
  };
  const store = {get() { try { return localStorage.getItem('tv.cc'); } catch (e) { return null; } }, set(v) { try { localStorage.setItem('tv.cc', v); } catch (e) { /* private window */ } }};
  let ccSince = 0;
  // Most stations send one kind; a second language comes as CC3. The station names the languages in that order, if it does
  const ccName = (label) => { const l = (st.captions || [])[label === 'CC1' ? 0 : label === 'CC3' ? 1 : 9]; return l ? language(l) : label; };
  function renderCc() {
    const b = $('cc'), live = st.state === 'live' && !!st.live;
    if (!live) ccSince = 0; else if (!ccSince) ccSince = Date.now();
    b.hidden = !live || !!window.RX888_ONLY; b.setAttribute('aria-pressed', cc.on ? 'true' : 'false');
    const t = !cc.on ? 'CC' : cc.shown ? `CC · ${ccName(cc.shown)}` : Date.now() - ccSince > 30000 ? 'CC · none sent' : 'CC · waiting';
    if (b.textContent !== t) b.textContent = t;
    b.title = !cc.on ? 'Show the station\'s captions' : cc.all.length > 1 && cc.shown !== cc.all[cc.all.length - 1] ? 'Next captions' : 'Turn the captions off';
  }
  const cc = player.captions(() => { store.set(cc.on ? cc.pick || 'CC1' : ''); renderCc(); });
  if (store.get() && !window.RX888_ONLY) cc.set(store.get());
  $('cc').onclick = () => {                          // off, then each kind the station sends, then off again
    const next = cc.on ? cc.all[cc.all.indexOf(cc.shown) + 1] : cc.pick || 'CC1';
    if (!cc.on) ccSince = Date.now();
    cc.set(cc.on && !cc.shown ? null : next || null);
  };

  // ---- the guide: the programs last seen on each channel, then the stations never watched
  const number = (p) => p.major != null ? `${p.major}.${p.minor}` : `#${p.program}`;
  const same = (a, b) => !!a && !!b && a.major != null && a.major === b.major && a.minor === b.minor;
  function guide() {
    const found = new Map((st.stations || []).map((s) => [s.channel, s])), names = st.names || {}, named = [], rest = [];
    const channels = new Set([...found.keys(), ...Object.keys(names).map(Number)]);
    if (isOn()) channels.add(st.channel);
    for (const n of channels) {
      const s = found.get(n), level = s ? s.level_db : null, now = isOn() && n === st.channel ? (st.programs || []).filter((p) => p.kind === 'tv') : [];
      const list = now.length && now.some((p) => p.major != null) ? now : names[n] || now;
      if (list.length) for (const p of list) named.push({ch: n, level, p, no: number(p), name: p.name || `channel ${n}`});
      else if (s && s.kind !== 'atsc1') rest.push({ch: n, level, no: `Ch ${n}`, name: 'ATSC 3.0', off: true});
      else rest.push({ch: n, level, no: `Ch ${n}`, name: 'no name yet'});
    }
    named.sort((a, b) => (a.p.major ?? 1e4) - (b.p.major ?? 1e4) || (a.p.minor ?? a.p.program) - (b.p.minor ?? b.p.program) || a.ch - b.ch);
    rest.sort((a, b) => !!a.off - !!b.off || (b.level ?? 0) - (a.level ?? 0));
    return [...named, ...rest];
  }
  const current = () => (st.programs || []).find((p) => p.program === st.program);
  function chosen(it) {
    if (!isOn() || it.ch !== st.channel) return false;
    if (!it.p) return true;
    if (wish) return same(it.p, wish.p);
    const c = current();
    return !!c && (same(it.p, c) || it.p.program === c.program);
  }
  let drawn = '';
  function renderGuide() {
    const items = guide(), key = JSON.stringify([items, blocked()]);
    if (key !== drawn) {                             // only when it changed: a rebuild would lose a click or the focus
      drawn = key;
      $('list').replaceChildren(...items.map((it) => {
        const b = document.createElement('button'), no = document.createElement('b'), name = document.createElement('span');
        const weak = it.level === null || it.level < WEAK_DB;
        b.type = 'button'; b.className = 'prog' + (weak ? ' weak' : ''); b.disabled = blocked() || !!it.off;
        no.textContent = it.no; name.textContent = it.name;
        const bar = document.createElement('div'), i = document.createElement('i');
        bar.className = 'bar'; if (weak) i.className = 'warn';
        i.style.width = `${Math.max(0, Math.min(100, (it.level ?? 0) / 36 * 100))}%`; bar.append(i);
        const lvl = it.level === null ? 'not seen by the last station search' : `${it.level.toFixed(0)} dB at the last station search`;
        b.title = `Channel ${it.ch} · ${mhz(it.ch)} MHz · ${lvl}${it.off ? '. Probably ATSC 3.0, which can\'t be decoded here' : ''}`;
        b.append(no, name, bar);
        b.onclick = () => pick(it);
        b._it = it;
        return b;
      }));
      if (!items.length) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = scanning ? 'Searching…' : 'No stations yet. Press Find stations.'; $('list').append(p); }
    }
    for (const b of $('list').children) if (b._it) b.setAttribute('aria-pressed', chosen(b._it) ? 'true' : 'false');
    tvBand.update(st, blocked());
  }

  // ---- watching
  async function start(channel, p) {
    say(''); mine = true;
    wish = p ? {ch: channel, p} : null;
    detach();
    st = {...st, state: 'tuning', channel, program: null, programs: [], error: null, live: false, since: Date.now() / 1000}; render();
    asking = true;
    try { st = await api('/start', {channel}); } catch (e) { wish = null; try { st = await api(''); } catch (_) { /* restarting */ } say(e.message); }
    asking = false; render();
  }
  async function select(program) {
    asking = true;
    try { st = await api('/program', {program}); detach(); } catch (e) { say(e.message); }
    asking = false; render();
  }
  const mayLeave = (n) => !st.recording || confirm(`Channel ${st.channel} is being recorded. Stop recording and go to channel ${n}?`);
  function pick(it) {
    if (isOn() && it.ch === st.channel) {
      if (!it.p || chosen(it)) return;
      say(''); wish = {ch: it.ch, p: it.p}; render(); grant();
      return;
    }
    if (mayLeave(it.ch)) start(it.ch, it.p);
  }
  // The names kept from last time don't carry the number the receiver knows a program by, so the channel is started
  // and the program chosen once the station has listed it.
  function grant() {
    if (!wish || asking || !isOn()) return;
    if (st.channel !== wish.ch) { wish = null; return; }
    const tv = (st.programs || []).filter((p) => p.kind === 'tv');
    const p = tv.find((x) => same(x, wish.p) || (wish.p.major == null && x.program === wish.p.program));
    if (p) { wish = null; if (p.program !== st.program) select(p.program); else render(); }
    else if (tv.length && tv.every((x) => x.major != null)) { say(`${number(wish.p)} isn't on channel ${wish.ch} now.`); wish = null; render(); }
  }
  tvBand.pick = (n) => {                            // a click on the band strip
    const s = (st.stations || []).find((x) => x.channel === n);
    if (isOn() && n === st.channel) return;
    if (s && s.kind !== 'atsc1' && !(st.names || {})[n]) { say(`Channel ${n} is probably ATSC 3.0, which can't be decoded here.`); return; }
    if (mayLeave(n)) start(n, null);
  };
  $('again').onclick = () => { if (st.channel) start(st.channel, lastWish); };
  $('stop').onclick = async () => {
    $('stop').disabled = true; wish = null; asking = true;
    try { st = await api('/stop', {}); say(''); } catch (e) { say(e.message); }
    asking = false; $('stop').disabled = false; detach(); render(); loadRecs();
  };
  $('rec').onclick = async () => {
    $('rec').disabled = true;
    try { st = await api('/record', {on: !st.recording}); } catch (e) { say(e.message); }
    render(); loadRecs();
  };

  // ---- state
  const dur = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
  let lastWish = null;
  function render() {
    const on = isOn(), noTv = !!(window.REGION && !REGION.tv), miss = st.missing || [];
    $('stop').hidden = !on; $('again').hidden = st.state !== 'error' || !st.channel; $('again').disabled = blocked();
    $('scan').disabled = blocked() || on; $('scan').hidden = noTv;
    const rec = $('rec');
    rec.hidden = !on; rec.disabled = st.state !== 'live';
    rec.classList.toggle('on', !!st.recording);
    rec.setAttribute('aria-pressed', st.recording ? 'true' : 'false');
    rec.textContent = st.recording ? `■ Stop recording ${dur(Date.now() / 1000 - st.recording.started)}` : '● Record';

    // Europe and elsewhere (the region setting): over-the-air TV is DVB-T / DVB-T2, which this can't decode
    $('missing').hidden = !miss.length && !noTv;
    put('missing', noTv ? 'This decodes ATSC 1.0 TV (North America, South Korea). DVB-T / DVB-T2, used in your region, isn\'t supported.'
      : miss.length ? 'Needs: ' + miss.join('; ') : '');

    const p = wish ? wish.p : current();
    if (on && p) lastWish = p; else if (on) lastWish = null;
    put('title', st.state === 'scanning' || scanning ? 'Searching for stations' : (on || st.state === 'error') && st.channel ? (on && p ? `${number(p)} ${p.name || ''}`.trim() : `Channel ${st.channel}`) : 'Pick a program');
    const f = [];
    if ((on || st.state === 'error') && st.channel) f.push(`Channel ${st.channel}, ${mhz(st.channel)} MHz`);
    if (on) f.push({tuning: 'tuning', searching: 'locking on', live: 'live'}[st.state]);
    if (on && st.mbps) f.push(`${st.mbps.toFixed(1)} Mb/s`);
    if (on && st.iq && st.iq.lost_ms) f.push(`${(st.iq.lost_ms / 1000).toFixed(1)} s of radio data lost`);
    put('sub', f.join(' · '));
    if (st.state === 'error') say(st.channel ? `No picture from channel ${st.channel}: its signal couldn't be decoded.` + (/keeps failing/.test(st.error || '') ? '' : ` (${st.error})`) : st.error);
    else if (st.error) say(st.error);             // why it stopped: another tab took the tuner

    if (st.state === 'live' && st.live) attach(); else if (st.state !== 'live') { detach(); if (st.state === 'off') mine = false; }
    renderGuide(); renderSound(); renderCc();
  }

  let wasRecording = null;
  async function refresh() {
    if (asking || scanning) return;
    let next; try { next = await api(''); } catch (e) { return; /* sdrapp restarting */ }
    if (asking || scanning) return;                 // a click meanwhile: its answer is the newer one
    st = next; render(); grant();
    const rec = st.recording ? st.recording.file : '';
    if (wasRecording !== null && rec !== wasRecording) loadRecs();   // started or ended, here or elsewhere
    wasRecording = rec;
  }
  $('scan').onclick = async () => {
    scanning = true; say(''); render();
    const bar = $('scanBar'); bar.hidden = false; bar.firstElementChild.style.width = '0';
    try {
      const found = await postStream('/api/tv/scan', {}, (p) => {
        bar.firstElementChild.style.width = `${100 * p.done / p.total}%`;
        put('scanNote', `channel ${p.done} of ${p.total}, ${p.found.length} found`);
        tvBand.update({...st, stations: p.found}, true);
      });
      put('scanNote', `${found.length} station${found.length === 1 ? '' : 's'} found`);
    } catch (e) { say(e.message); put('scanNote', ''); }
    scanning = false; bar.hidden = true;
    refresh();
  };

  // ---- recordings
  const size = (b) => b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b > 1e6 ? `${(b / 1e6).toFixed(0)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`;
  const cards = new Map();                          // file -> its card, kept so the stills aren't loaded again
  const stills = new IntersectionObserver((seen) => { for (const e of seen) if (e.isIntersecting) { stills.unobserve(e.target); e.target.src = e.target.dataset.src; } });
  function card(r) {
    const url = '/api/tv/recordings/' + encodeURIComponent(r.file), c = document.createElement('div');
    c.className = 'card';
    const still = document.createElement('button'), v = document.createElement('video'), len = document.createElement('span');
    still.type = 'button'; still.className = 'still'; still.setAttribute('aria-label', `Play ${r.label} ${r.name || ''}`);
    v.muted = true; v.preload = 'metadata'; v.playsInline = true; v.tabIndex = -1; v.dataset.src = url + '#t=1';
    still.append(v, len);
    still.onclick = () => {
      const big = document.createElement('video'), close = document.createElement('button');
      big.controls = true; big.src = url; big.autoplay = true; big.playsInline = true;
      close.type = 'button'; close.textContent = 'Close'; close.onclick = () => $('player').replaceChildren();
      video.muted = true;                            // not both at once
      $('player').replaceChildren(big, close); $('player').dataset.file = r.file; big.scrollIntoView({block: 'nearest'});
    };
    const name = document.createElement('b'), when = document.createElement('div'), row = document.createElement('div');
    name.textContent = [r.label, r.name].filter(Boolean).join(' ');
    when.className = 'muted num'; row.className = 'row';
    const dl = document.createElement('a'), del = document.createElement('button');
    dl.href = url; dl.download = r.file; dl.textContent = 'Download';
    del.type = 'button'; del.className = 'del'; del.textContent = 'Delete';
    del.onclick = async () => {
      if (!confirm(`Delete the recording ${name.textContent}? This can't be undone.`)) return;
      try { await api('/recordings/' + encodeURIComponent(r.file), undefined, 'DELETE'); } catch (e) { say(e.message); return; }
      if ($('player').dataset.file === r.file) $('player').replaceChildren();
      loadRecs();
    };
    row.append(dl, del); c.append(still, name, when, row);
    c._set = (x) => {
      const busy = !!(st.recording && st.recording.file === x.file);
      len.textContent = x.ended ? dur(x.ended - x.started) : busy ? '● recording' : 'cut short';
      when.textContent = `${new Date(x.started * 1000).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})} · ${size(x.bytes || 0)}`;
      del.hidden = busy;
      if (!busy && !c._still) { c._still = true; stills.observe(v); }
    };
    return c;
  }
  async function loadRecs() {
    let list = [];
    try { list = await (await fetch('/api/tv/recordings', {cache: 'no-store'})).json(); } catch (e) { return; }
    const box = $('recs'), keep = new Set(list.map((r) => r.file));
    for (const [f, c] of cards) if (!keep.has(f)) { c.remove(); cards.delete(f); }
    if (!list.length) { box.innerHTML = '<span class="muted">No recordings yet.</span>'; return; }
    const els = list.map((r) => { if (!cards.has(r.file)) cards.set(r.file, card(r)); const c = cards.get(r.file); c._set(r); return c; });
    if (els.length !== box.children.length || els.some((c, i) => box.children[i] !== c)) box.replaceChildren(...els);
  }

  refresh().then(loadRecs);
  setInterval(refresh, 1500);
  setInterval(() => { if (st.recording) loadRecs(); }, 10000);
})();
