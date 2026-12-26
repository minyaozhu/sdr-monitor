// SPDX-License-Identifier: GPL-3.0-or-later
// Explore's live picture of a signal as dots (WS /ws/constellation, sdrapp/iqscope.py). Symbols (P25): one dot per symbol, the angle is
// the phase change since the symbol before, two bits each. Raw IQ: the samples themselves. The distance from the middle is the strength.
// The page brings #conPlot, #conTrend (canvases), #conState, #conWhy and #conRead (dl), and hands in the pictures: take(picture, or null
// and why), after view('symbols' | 'iq').
'use strict';
function Constellation({idle}) {
  const plot = $('conPlot'), trend = $('conTrend'), past = [], KEEP = 3, TREND_MS = 120000;     // past: the last pictures, newest first
  const QUAD = [['+45°', '00', 1, 1], ['+135°', '01', -1, 1], ['−135°', '11', -1, -1], ['−45°', '10', 1, -1]];
  const hist = [];                                         // {at, deg} deg null: no signal
  const READ = {
    symbols: [['Spread', 'How far the dots stray from their arm. At 45° a dot is read as the wrong bits; noise alone gives about 26°'], ['Tuning error', 'How far off frequency the signal arrives, taken out of the picture'], ['Symbols/s', '4,800: control channel or Phase 1 voice. 6,000: Phase 2 voice']],
    iq: [['Strength varies', 'How much the distance from the middle changes: near 0% for FM, about 52% for noise alone (60 to 70% on HF)'], ['Carrier offset', 'How far off the tuned frequency the carrier is, taken out of the picture. FM and digital signals have no steady carrier'], ['Width', 'How much spectrum around the tuned frequency goes into the picture: set by Width above']]};
  const TREND = {symbols: [30, [10, 20], '°', 'Spread over the last 2 minutes: lower is better'], iq: [75, [25, 50], '%', 'How much the strength varied over the last 2 minutes']};
  const PLOT = {symbols: 'One dot per symbol. The angle carries two bits, the distance from the middle is the strength', iq: 'The signal itself, 600 moments of the last 0.1 s. The distance from the middle is the strength, the angle the phase'};
  const SHAPE = {dot: ['Dot', 'A steady carrier with little or no sound on it.'], ring: ['Ring', 'The strength is constant and only the phase moves, as in FM.'],
    line: ['Line', 'A carrier whose strength changes, as in AM.'], cloud: ['Cloud', 'Strength and phase both change: noise, or a digital or sideband signal.'], busy: ['Cloud', 'The strength jumps more than in steady noise: voice on SSB, Morse, or static.']};
  let last = null, kind = null;
  const fit = (c) => { const r = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; if (c.width !== Math.round(w * r) || c.height !== Math.round(h * r)) { c.width = Math.round(w * r); c.height = Math.round(h * r); } const g = c.getContext('2d'); g.setTransform(r, 0, 0, r, 0, 0); return [g, w, h]; };
  function draw() {
    const T = specTheme.t(), [g, w, h] = fit(plot); if (!w) return;
    const R = Math.min(w, h) / 2, cx = w / 2, cy = h / 2, k = R / 2.4;
    g.fillStyle = T.bg; g.fillRect(0, 0, w, h);
    g.strokeStyle = T.grid; g.lineWidth = 1; g.beginPath();
    g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.moveTo(cx + k, cy); g.arc(cx, cy, k, 0, 7); g.stroke();
    past.forEach((p, i) => {                               // older pictures stay behind, fading, as on the spectrum
      const iq = kind === 'iq'; g.globalAlpha = iq || p.locked ? [0.8, 0.28, 0.12][i] : [0.45, 0.15, 0.07][i];
      for (const [x, y] of p.points) { g.fillStyle = iq ? T.trace : p.locked ? T.ink[y >= 0 ? (x >= 0 ? 0 : 1) : (x >= 0 ? 4 : 3)] : T.muted; g.fillRect(cx + x * k - 1.2, cy - y * k - 1.2, 2.4, 2.4); }
    });
    g.globalAlpha = 1; g.textBaseline = 'middle';
    if (kind === 'symbols') for (const [deg, bits, x, y] of QUAD) {
      g.textAlign = x > 0 ? 'right' : 'left'; const tx = cx + x * (R - 8), ty = cy - y * (R - 14);
      g.font = '600 13px system-ui,sans-serif'; g.fillStyle = T.text; g.fillText(bits, tx, ty); g.font = '11px system-ui,sans-serif'; g.fillStyle = T.muted; g.fillText(deg, tx, ty + y * 15);
    }
    drawTrend(T);
  }
  function drawTrend(T) {
    const [g, w, h] = fit(trend), now = Date.now(), [top, lines, unit] = TREND[kind], Y = (d) => h - 4 - Math.min(top, d) / top * (h - 8); if (!w) return;
    g.fillStyle = T.bg; g.fillRect(0, 0, w, h); g.font = '11px system-ui,sans-serif'; g.textBaseline = 'bottom'; g.textAlign = 'left';
    for (const d of lines) { g.strokeStyle = T.grid; g.beginPath(); g.moveTo(0, Y(d)); g.lineTo(w, Y(d)); g.stroke(); g.fillStyle = T.gridText; g.fillText(d + unit, 4, Y(d) - 1); }
    g.strokeStyle = T.trace; g.lineWidth = 1.5; g.beginPath(); let pen = false, was = 0;
    for (const p of hist) { if (p.deg == null || p.at - was > 5000) pen = false; was = p.at; if (p.deg == null) continue; const x = w * (1 - (now - p.at) / TREND_MS); if (pen) g.lineTo(x, Y(p.deg)); else { g.moveTo(x, Y(p.deg)); pen = true; } }
    g.stroke();
  }
  const value = (...v) => v.forEach((x, i) => { $('conRead').querySelectorAll('dd')[i].textContent = x; });
  function sayRaw(c, why) {
    const on = c && c.points.length, s = on ? SHAPE[c.shape === 'cloud' && c.varies > 0.75 ? 'busy' : c.shape] : ['No signal', why || idle];
    $('conState').textContent = s[0]; $('conWhy').textContent = s[1];
    value(on ? `${Math.round(c.varies * 100)}%` : '–', on && c.offset_hz != null ? `${c.offset_hz > 0 ? '+' : ''}${c.offset_hz.toLocaleString()} Hz` : '–', on ? c.width : '–');
  }
  function view(v) {
    if (v === kind) return;
    kind = v; hist.length = past.length = 0; last = null;
    $('conRead').innerHTML = READ[v].map(([a, t]) => `<div title="${t}"><dt>${a}</dt><dd>–</dd></div>`).join('');
    plot.title = PLOT[v]; trend.title = TREND[v][3]; trend.setAttribute('aria-label', TREND[v][3]); plot.setAttribute('aria-label', v === 'iq' ? 'Raw IQ samples' : 'Constellation: the phase change of each symbol');
    say(null, ' '); draw();
  }
  function say(c, why) {
    if (kind === 'iq') { sayRaw(c, why); return; }
    const s = !c || !c.points.length ? ['No signal', why || idle] :
      !c.locked ? ['No clear signal', 'The dots are noise: no four arms.'] :
      c.spread_deg < 10 ? ['Clean', 'Four tight arms: bits are rarely misread.'] : c.spread_deg < 15 ? ['Fair', 'The arms are wider: a few bits are misread, and error correction mends most.'] : ['Weak', 'Dots stray between the arms: more bits are misread than can always be mended.'];
    $('conState').textContent = s[0]; $('conWhy').textContent = s[1];
    const on = c && c.points.length;
    value(on ? `${c.spread_deg.toFixed(1)}°` : '–', on && c.locked ? `${c.error_hz > 0 ? '+' : ''}${c.error_hz} Hz` : '–', on ? c.rate.toLocaleString() : '–');
  }
  function take(c, why) {
    const on = c && c.points.length;
    if (on && c.t === last) return;                        // the same picture still
    last = on ? c.t : null;
    if (on) { past.unshift(c); past.length = Math.min(past.length, KEEP); } else past.length = 0;
    hist.push({at: Date.now(), deg: !on ? null : kind === 'iq' ? c.varies * 100 : c.spread_deg}); while (hist.length && Date.now() - hist[0].at > TREND_MS) hist.shift();
    say(c, why); draw();
  }
  view('symbols'); say(null);
  new ResizeObserver(draw).observe(plot); specTheme.onChange(draw);
  return {take, view};
}
