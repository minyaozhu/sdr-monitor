// SPDX-License-Identifier: GPL-3.0-or-later
// From rx888-radio's web/app.js (its Radio tab), changed for two radios that are both live: state.band says which
// one the controls tune ("hf" the RX888, "vhf" the B210), and is this page's own. Recording, coverage, the RX888's
// gain and the voice session are left to sdrapp.
'use strict';

const $ = (id) => document.getElementById(id);
const api = async (method, path, body) => {
  const r = await fetch('/both' + path, {method, headers: body ? {'Content-Type': 'application/json'} : {},
                               body: body ? JSON.stringify(body) : undefined});
  if (!r.ok) throw new Error((await r.json().catch(() => ({detail: r.statusText}))).detail);
  return r.json();
};
const wsUrl = (p) => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/both' + p;     // the two-radio calls: sdrmon/server.py
const fmtKHz = (hz) => (hz / 1e3).toLocaleString(undefined, {minimumFractionDigits: hz % 1000 ? 2 : 0, maximumFractionDigits: 2});
const fmtMHz = (hz) => (hz / 1e6).toFixed(hz % 1000 ? 4 : 3);
// The tuning box shows kHz on HF and MHz on VHF; tables pick by size.
const fmtTune = (hz) => state.band === 'vhf' ? fmtMHz(hz) : fmtKHz(hz);
const fmtHz = (hz) => hz >= 30e6 ? fmtMHz(hz) + ' MHz' : fmtKHz(hz) + ' kHz';
const fmtTime = (t) => new Date(t * 1000).toLocaleString();

const state = {
  info: null, channels: [], selected: null,   // selected = ssrc we tune/listen
  view: {center: 1.1e6, bin: 1000, n: 2048},
  band: 'hf',
  levels: {floor: -130, ceil: -60},
  listening: false,
  last: {},                  // band -> {freq_hz, mode} last tuned, to come back to after an outage
};

// ------------------------------------------------------------------ setup
async function init() {
  state.info = await api('GET', '/api/info');
  state.channels = await api('GET', '/api/channels');
  wire();
  initPanels();
  await applyBand('hf');
  openStatus();
}

// Show the controls for the selected input and pick (or make) a channel on it.
async function applyBand(band) {
  state.band = band;
  $('bandHF').classList.toggle('active', band === 'hf');
  $('bandVHF').classList.toggle('active', band === 'vhf');
  $('unit').textContent = band === 'vhf' ? 'MHz' : 'kHz';
  const modes = state.info.band_modes[band];
  $('mode').innerHTML = ''; for (const m of modes) $('mode').add(new Option(m.toUpperCase(), m));
  const mine = state.channels.filter((c) => c.kind === 'listen' && c.band === band);
  let main = mine.find((c) => !c.parked) || mine[0];      // prefer a channel that's playing
  if (!main) {
    const dflt = state.last[band] || (band === 'vhf' ? {freq_hz: 98.5e6, mode: 'wfm'} : {freq_hz: 860e3, mode: 'am'});
    state.selected = null; $('freq').value = fmtTune(dflt.freq_hz);
    try { main = await makeChannel({...dflt, band}); } catch (e) { flash(e.message); return; }   // offline: openStatus tries again
    if (state.band !== band) return;                       // the other radio was picked meanwhile
  }
  select(main.ssrc, main);
}

// One request at a time per radio, so the status loop and a click can't both make a channel.
const making = {};
function makeChannel(body) {
  return making[body.band] ||= api('POST', '/api/channels', body).then((c) => { state.channels.push(c); state.madeAt = Date.now(); return c; })
    .finally(() => { making[body.band] = null; });
}
async function switchBand(band) {
  if (band === state.band && current()) return;
  await applyBand(band);
}
function renderGain(db) {
  if (state.gainDragging || db == null) return;
  $('gain').value = db; $('gainVal').textContent = `${Math.round(db)} dB`;
}

// ------------------------------------------------------------------ bandwidth
// Total passband width per mode; the edges are placed the way radiod's presets place them. null = the preset.
const BW = {
  am: [3e3, 4e3, 5e3, 6e3, 8e3, null, 12e3], sam: [3e3, 4e3, 5e3, 6e3, 8e3, null, 12e3],
  usb: [1.8e3, 2.1e3, 2.4e3, 2.7e3, null, 3.6e3], lsb: [1.8e3, 2.1e3, 2.4e3, 2.7e3, null, 3.6e3],
  cwu: [100, 200, 300, null, 500, 800, 1000], cwl: [100, 200, 300, null, 500, 800, 1000],
  nfm: [6e3, 8e3, 10e3, null, 16e3, 20e3], wfm: [150e3, 180e3, null],
};
const BW_DEFAULT = {am: 10e3, sam: 10e3, usb: 2.95e3, lsb: 2.95e3, cwu: 400, cwl: 400, nfm: 12.5e3, wfm: 220e3};
function bwEdges(mode, w) {
  if (w == null) return null;
  if (mode === 'usb') { const lo = w < 2.4e3 ? 300 : 100; return [lo, lo + w]; }
  if (mode === 'lsb') { const lo = w < 2.4e3 ? 300 : 100; return [-(lo + w), -lo]; }
  return [-w / 2, w / 2];
}
const fmtBw = (w) => w >= 1e3 ? (w / 1e3).toLocaleString(undefined, {maximumFractionDigits: 2}) + ' kHz' : w + ' Hz';
function renderBw(ch) {
  const sel = $('bw'), list = BW[ch.mode] || [null];
  sel.innerHTML = list.map((w, i) => `<option value="${i}">${w == null ? fmtBw(BW_DEFAULT[ch.mode]) + ' (default)' : fmtBw(w)}</option>`).join('');
  const cur = ch.filter_hz ? Math.round(ch.filter_hz[1] - ch.filter_hz[0]) : null;
  let i = list.findIndex((w) => cur == null ? w == null : w != null && Math.abs(w - cur) < 1);
  if (i < 0) { sel.add(new Option(fmtBw(cur) + ' (custom)', 'custom')); i = sel.options.length - 1; }
  sel.selectedIndex = i;
}
// ------------------------------------------------------------------ FM stereo
const stereoPref = () => { try { return localStorage.getItem('rx.stereo') !== '0'; } catch (e) { return true; } };
setInterval(() => {                           // the live stereo light: stereo frames in the last 1.5 s
  const el = $('stLive'); if (!el) return;
  const on = state.listening && performance.now() - (state.stereoAt || 0) < 1500;
  el.textContent = on ? '● stereo' : state.listening ? 'mono' : ''; el.style.color = on ? 'var(--good)' : 'var(--dim)';
}, 400);
function renderStereo(ch) {
  $('stereoWrap').style.display = ch && ch.mode === 'wfm' ? '' : 'none';
  if (!ch || ch.mode !== 'wfm') return;
  const want = stereoPref();
  $('stereo').checked = want;
  if (!!ch.stereo !== want) setStereo(want);
}
async function setStereo(on) {
  const ch = current(); if (!ch) return;
  ch.stereo = on;
  try { await api('PATCH', `/api/channels/${ch.ssrc}`, {stereo: on}); } catch (e) { flash(e.message); }
}

async function setBw() {
  const ch = current(); if (!ch || $('bw').value === 'custom') return;
  const edges = bwEdges(ch.mode, (BW[ch.mode] || [null])[+$('bw').value]);
  ch.filter_hz = edges;
  try { await api('PATCH', `/api/channels/${ch.ssrc}`, {filter_hz: edges || []}); } catch (e) { flash(e.message); }
  panelsRedraw();
}

function select(ssrc, ch) {
  state.selected = ssrc;
  ch = ch || state.channels.find((c) => c.ssrc === ssrc);
  if (!ch) return;
  $('freq').value = fmtTune(ch.freq_hz);
  $('mode').value = ch.mode;
  $('step').value = defaultStep(ch.mode, ch.freq_hz);
  renderBw(ch);
  renderStereo(ch);
  if (state.listening) startAudio();
}

const defaultStep = (mode, f) => mode === 'wfm' ? 100000 : f >= 30e6 ? (mode === 'am' ? 25000 : 12500) :
  (mode === 'am' && f < 1.71e6) ? 10000 : mode === 'am' ? 5000 : mode === 'nfm' ? 5000 : mode.startsWith('cw') ? 10 : 100;

const current = () => state.channels.find((c) => c.ssrc === state.selected);

// ------------------------------------------------------------------ tuning
function parseFreq(s) {
  s = s.trim().toLowerCase().replace(/,/g, '');
  const m = s.match(/^([\d.]+)\s*(m|mhz|k|khz|hz)?$/);
  if (!m) return null;
  const v = parseFloat(m[1]);
  if (m[2] && m[2].startsWith('m')) return v * 1e6;
  if (m[2] === 'hz') return v;
  if (m[2] && m[2].startsWith('k')) return v * 1e3;
  // bare numbers: on HF < 50 means MHz (else kHz); on VHF < 2000 means MHz
  return (state.band === 'vhf' ? v <= 6000 : v < 50) ? v * 1e6 : v * 1e3;
}

// A typed frequency goes to the radio that covers it; where both do (50-64 MHz), to the one in use
async function tuneTyped(f) {
  if (f < 1e3 || f > state.info.vhf_range_hz[1] - 0.2e6) { flash('the radios cover 1 kHz to 6 GHz'); $('freq').value = current() ? fmtTune(current().freq_hz) : ''; return; }
  const band = f < state.info.vhf_range_hz[0] ? 'hf' : f >= state.info.max_freq_hz ? 'vhf' : state.band;
  const moved = band !== state.band || !current();
  await switchBand(band);
  const mode = moved || band === 'vhf' ? modeFor(f, band) : null;
  tune(f, mode);
  if (mode) { $('mode').value = mode; $('step').value = defaultStep(mode, f); }
}

let tuneTimer = null, pendingTune = null;
async function tune(freq_hz, mode) {
  const ch = current();
  if (!ch) return;
  if (freq_hz != null) {
    const [lo, hi] = state.band === 'vhf' ? state.info.vhf_range_hz : [1e3, state.info.max_freq_hz - 1e3];
    freq_hz = Math.max(lo, Math.min(freq_hz, hi));
    ch.freq_hz = freq_hz;
    $('freq').value = fmtTune(freq_hz);
  }
  if (mode && mode !== ch.mode) { ch.mode = mode; ch.filter_hz = null; renderBw(ch); renderStereo(ch); }   // a new mode: its preset width
  state.last[ch.band] = {freq_hz: ch.freq_hz, mode: ch.mode};
  panelsRedraw();
  // coalesce wheel/drag bursts into one request every 80 ms
  pendingTune = {freq_hz: ch.freq_hz, mode: ch.mode};
  if (tuneTimer) return;
  tuneTimer = setTimeout(async () => {
    tuneTimer = null;
    const body = state.sent = pendingTune; pendingTune = null;
    try {
      await api('PATCH', `/api/channels/${ch.ssrc}`, body);
      if (mode && state.listening) startAudio();
    } catch (e) { flash(e.message); }
    finally { if (state.sent === body) state.sent = null; }          // moving the B210's tuner takes a moment
  }, 80);
}

let flashTimer = null;
function flash(msg) {
  $('flash').textContent = msg;
  clearTimeout(flashTimer); flashTimer = setTimeout(() => { $('flash').textContent = ''; }, 8000);
  console.warn(msg);
}

// ------------------------------------------------------------------ audio
let audio = {ctx: null, gain: null, ws: null, next: 0};

function startAudio() {
  stopAudio(false);
  if (!audio.ctx) {
    audio.ctx = new AudioContext();
    audio.gain = audio.ctx.createGain();
    audio.gain.connect(audio.ctx.destination);
  }
  audio.ctx.resume();
  audio.gain.gain.value = parseFloat($('volume').value);
  audio.next = 0;
  const ws = new WebSocket(wsUrl(`/ws/audio/${state.selected}`));
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    const hdr = new DataView(e.data).getUint32(0, true);
    const rate = hdr & 0x7fffffff, nch = hdr >>> 31 ? 2 : 1;      // top bit: stereo, L R interleaved
    if (nch === 2) state.stereoAt = performance.now();
    const pcm = new Int16Array(e.data, 4), frames = Math.floor(pcm.length / nch);
    if (!frames) return;
    const buf = audio.ctx.createBuffer(nch, frames, rate);
    for (let c = 0; c < nch; c++) { const out = buf.getChannelData(c); for (let i = 0; i < frames; i++) out[i] = pcm[i * nch + c] / 32768; }
    const src = audio.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(audio.gain);
    const now = audio.ctx.currentTime;
    if (audio.next < now + 0.05 || audio.next > now + 1.0) audio.next = now + 0.2;  // (re)start jitter buffer
    src.start(audio.next);
    audio.next += buf.duration;
  };
  ws.onclose = () => {   // server restart or network blip: reconnect while still listening
    if (audio.ws === ws && state.listening) setTimeout(() => state.listening && startAudio(), 1000);
  };
  audio.ws = ws;
  state.listening = true;
  audioFocus.claim(() => stopAudio());
  $('listen').textContent = '■ Stop';
  $('listen').classList.add('on');
}

function stopAudio(updateButton = true) {
  if (audio.ws) { const w = audio.ws; audio.ws = null; w.onmessage = null; w.onclose = null; w.close(); }
  if (updateButton) {
    audioFocus.release();
    state.listening = false;
    $('listen').textContent = '▶ Listen';
    $('listen').classList.remove('on');
  }
}

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

// One tuning step (or n steps) up/down, snapped to the step grid
function stepTune(dir, n = 1) {
  const ch = current(); if (!ch) return;
  const step = +$('step').value;
  tune(Math.round(ch.freq_hz / step) * step + dir * n * step);
}

// ------------------------------------------------------------------ status, channels
function openStatus() {
  const ws = new WebSocket(wsUrl('/ws/status'));
  ws.onmessage = (e) => {
    const s = JSON.parse(e.data);
    Object.assign(state.info, {vhf: s.vhf, max_freq_hz: s.max_freq_hz, radios: s.radios});
    renderHealth(s.radios); renderGain(s.vhf.gain_db);
    const sel = current();
    if ((!sel || !s.channels.some((c) => c.ssrc === sel.ssrc)) && !tuneTimer && Date.now() - (state.madeAt || 0) > 2500) {
      // no channel, or ours is gone (a radio was offline or restarted): make a new one where we were tuned
      const band = state.band, was = sel || state.last[band];
      if (sel) state.last[band] = {freq_hz: sel.freq_hz, mode: sel.mode};
      state.channels = s.channels;
      if (s.radios[band].ok && !making[band]) applyBand(band).then(() => { if (was && state.listening) startAudio(); });
      return;
    }
    state.channels = s.channels.map((c) => (sel && c.ssrc === sel.ssrc && (pendingTune || state.sent)) ? {...c, ...(pendingTune || state.sent)} : c);
    // the selected channel may be retuned elsewhere (another page): keep the box in step
    const now = current();
    if (now && document.activeElement !== $('freq') && !pendingTune && !state.sent && !tuneTimer) {
      const txt = fmtTune(now.freq_hz);
      if ($('freq').value !== txt) { $('freq').value = txt; panelsRedraw(); }
    }
    renderMeter();
  };
  ws.onclose = () => { $('health').innerHTML = '<span class="bad">disconnected</span>'; setTimeout(openStatus, 1500); };
}

function renderHealth(r) {
  const one = (name, h) => {
    if (!h.ok) return `<span class="bad">● ${name}: ${h.error || 'offline'}</span>`;
    const strong = h.overloads || (name === 'B210' && h.if_power_db > -12);
    return `<span class="ok">● ${name}</span> ${(h.samprate / 1e6).toFixed(1)} MS/s · input ${h.if_power_db?.toFixed(0)} dBFS`
      + (strong ? ` <span class="bad">too strong${name === 'B210' ? ': lower the gain' : ''}</span>` : '');
  };
  $('health').innerHTML = one('RX888', r.hf) + ' &nbsp; ' + one('B210', r.vhf);
}

function renderMeter() {
  const ch = current(); if (!ch) return;
  const p = ch.power_db;
  if (p == null) { $('meterfill').style.width = 0; $('meterText').textContent = '—'; return; }
  // S-units on HF: S9 = -73 dBm, 6 dB per S unit. radiod's baseband power is dBFS-ish, so this is relative.
  const pct = Math.max(0, Math.min(100, (p + 130) / 90 * 100));
  $('meterfill').style.width = pct + '%';
  $('meterText').textContent = `${p.toFixed(1)} dB · SNR ${ch.snr_db != null ? ch.snr_db.toFixed(1) : '—'} dB`;
}

// ------------------------------------------------------------------ wiring
function wire() {
  $('freq').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const f = parseFreq($('freq').value); f ? tuneTyped(f) : flash('frequency? e.g. 860k, 7.2M, 98.5M'); $('freq').blur(); }
  });
  $('bw').addEventListener('change', setBw);
  $('stereo').addEventListener('change', () => {
    try { localStorage.setItem('rx.stereo', $('stereo').checked ? '1' : '0'); } catch (e) { /* private window */ }
    setStereo($('stereo').checked);
  });
  $('mode').addEventListener('change', () => { tune(null, $('mode').value); $('step').value = defaultStep($('mode').value, current().freq_hz); });
  $('listen').addEventListener('click', () => {
    state.listening ? stopAudio() : startAudio();
  });
  $('volume').addEventListener('input', () => { if (audio.gain) audio.gain.gain.value = parseFloat($('volume').value); });
  $('bandHF').addEventListener('click', () => switchBand('hf'));
  $('bandVHF').addEventListener('click', () => switchBand('vhf'));
  $('gain').addEventListener('input', () => { state.gainDragging = true; $('gainVal').textContent = `${$('gain').value} dB`; });
  $('gain').addEventListener('change', () => {
    setTimeout(() => { state.gainDragging = false; }, 1500);       // until the radio reports the new value
    api('POST', '/api/vhf/gain', {gain_db: +$('gain').value}).catch((e) => flash(e.message));
  });
  // Left/right arrows always step the tuning (Shift: 10 steps), except while typing a frequency.
  // Capture phase, so a focused dropdown or slider doesn't swallow them.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    let shell = null; try { shell = window.parent !== window && window.parent.rxCtrl; } catch (err) { /* not ours */ }
    if (shell && shell.bindings[(e.shiftKey ? 'Shift+' : '') + e.code]) return;   // the tab shell's controller has the arrows
    const t = e.target;
    if (t && (t.id === 'freq' || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && t.type === 'number'))) return;
    e.preventDefault(); e.stopPropagation();
    if (t && t.blur && t !== document.body) t.blur();
    if (e.shiftKey) { panelZoomKey(e.key === 'ArrowRight' ? 1 : -1); return; }
    stepTune(e.key === 'ArrowRight' ? 1 : -1, e.altKey ? 10 : 1);
  }, true);
  $('stepDown').addEventListener('click', (e) => stepTune(-1, e.shiftKey ? 10 : 1));
  $('stepUp').addEventListener('click', (e) => stepTune(1, e.shiftKey ? 10 : 1));
  $('autoscale').addEventListener('change', () => {});
}

// ------------------------------------------------------------------ remote control (controller.js in the tab shell)
// One action from a key, the Ulanzi dial or any other controller; returns a line for the on-screen display.
function cycleSelect(sel, dir) {
  const i = Math.max(0, Math.min(sel.options.length - 1, sel.selectedIndex + dir));
  if (i === sel.selectedIndex) return false;
  sel.selectedIndex = i; sel.dispatchEvent(new Event('change')); return true;
}
window.rxControl = (action) => {
  const ch = current();
  const freqText = () => ch ? fmtHz(ch.freq_hz) + ' ' + ch.mode.toUpperCase() : '';
  switch (action) {
    case 'tune_up': stepTune(1); return freqText();
    case 'tune_down': stepTune(-1); return freqText();
    case 'zoom_in': return panelZoomKey(1);
    case 'zoom_out': return panelZoomKey(-1);
    case 'tune_up_fast': stepTune(1, 10); return freqText();
    case 'tune_down_fast': stepTune(-1, 10); return freqText();
    case 'step_up': cycleSelect($('step'), 1); return 'step ' + $('step').selectedOptions[0].text;
    case 'step_down': cycleSelect($('step'), -1); return 'step ' + $('step').selectedOptions[0].text;
    case 'bw_up': case 'bw_down': {
      const sel = $('bw'); if (!cycleSelect(sel, action === 'bw_up' ? 1 : -1)) return 'bandwidth ' + sel.selectedOptions[0].text;
      return 'bandwidth ' + sel.selectedOptions[0].text;
    }
    case 'step_cycle': {
      const sel = $('step'); sel.selectedIndex = (sel.selectedIndex + 1) % sel.options.length; sel.dispatchEvent(new Event('change'));
      return 'step ' + sel.selectedOptions[0].text;
    }
    case 'vol_up': case 'vol_down': {
      const v = Math.max(0, Math.min(1, +$('volume').value + (action === 'vol_up' ? 0.05 : -0.05)));
      $('volume').value = v; $('volume').dispatchEvent(new Event('input'));
      return `volume ${Math.round(v * 100)}%${state.listening ? '' : ' (not listening)'}`;
    }
    case 'listen': $('listen').click(); return state.listening ? '▶ listening · ' + freqText() : '■ stopped';
    case 'mode_next': case 'mode_prev': {
      const sel = $('mode'), n = sel.options.length;
      sel.selectedIndex = (sel.selectedIndex + (action === 'mode_next' ? 1 : n - 1)) % n;
      sel.dispatchEvent(new Event('change')); return 'mode ' + sel.value.toUpperCase();
    }
    case 'band': (state.band === 'hf' ? $('bandVHF') : $('bandHF')).click(); return 'switching radio';
    case 'chan_next': case 'chan_prev': {
      const list = state.channels.filter((c) => c.band === state.band && c.kind === 'listen');
      if (list.length < 2) return 'only one channel';
      const i = list.findIndex((c) => c.ssrc === state.selected);
      const next = list[(i + (action === 'chan_next' ? 1 : list.length - 1)) % list.length];
      select(next.ssrc, next); return `channel ${list.indexOf(next) + 1}/${list.length} · ${fmtHz(next.freq_hz)}`;
    }
  }
  return null;
};

init().catch((e) => { $('health').innerHTML = `<span class="bad">startup failed: ${e.message}</span>`; });
