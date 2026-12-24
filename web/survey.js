// SPDX-License-Identifier: GPL-3.0-or-later
// The Survey tab's live ranges (?range=hf | vhf | lband | sband | cband; 200-1000 MHz has its own page, uhf.html), swept with
// the B210, or the RX888 for hf. The chart is the last live survey of the range (GET /api/survey/last?page=), and "Survey live" sweeps what the
// chart shows again (POST /api/survey/stream?page=, sdrapp/jobs.py Scanner.survey), redrawing window by window. The cards'
// "Last survey" lines and the signals table are worked out from that survey.
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);

// RANGES (each range's band plan and what it could give) and surveySignals: bands.js
const PAGE = RANGES[new URLSearchParams(location.search).get('range')] ? new URLSearchParams(location.search).get('range') : 'lband';
const {lo: LO, hi: HI, name: NAME, head: HEAD, note: NOTE, bands: BANDS, opps: OPPS, step: STEP = 0.1, rx888: RX888 = false} = RANGES[PAGE];   // MHz
// a cell (jobs.py) is 100 kHz from its start; on HF 5 kHz around its centre, so stations read as their channel
const MID = RX888 ? 0 : 0.5, DEC = RX888 ? 3 : 1, SURVEY_Q = `page=${PAGE}${RX888 ? '&radio=rx888' : ''}`;
const bandOf = (mhz) => (BANDS.find(([lo, hi]) => mhz >= lo && mhz < hi) || [0, 0, '—'])[2];
const N = Math.round((HI - LO) / STEP);

const PER = RX888 ? 'look' : 'per window';
const VERDICT = {go: 'v-go', check: 'v-check', legal: 'v-legal', no: 'v-no'};

const D = {av: new Array(N).fill(null), mx: new Array(N).fill(null)};
let view = null;
const LIVE = {running: false, win: null, last: null};
const fMhz = (i) => LO + (i + MID) * STEP;
const hasData = () => D.mx.some((v) => v != null);

// ------------------------------------------------------------------ chart
const W = 1200, H = 300, M = {l: 44, r: 12, t: 26, b: 28};
function draw() {
  const [lo, hi] = view.range, f = [], av = [], mx = [];
  const from = Math.max(0, Math.ceil((lo - LO) / STEP - MID - 1e-6)), to = Math.min(N, Math.floor((hi - LO) / STEP + 1 - MID + 1e-6));
  const group = Math.max(1, Math.ceil((to - from) / 8000));     // very wide: the strongest of a few cells per point
  for (let i = from; i < to; i += group) {
    let k = i;
    for (let j = i + 1; j < Math.min(to, i + group); j++) if (D.mx[j] != null && (D.mx[k] == null || D.mx[j] > D.mx[k])) k = j;
    f.push(fMhz(k)); av.push(D.av[k]); mx.push(D.mx[k]);
  }
  const top = Math.max(30, Math.ceil(Math.max(0, ...mx.filter((v) => v != null)) / 10) * 10);
  const X = (v) => M.l + (v - lo) / (hi - lo) * (W - M.l - M.r), Y = (v) => M.t + (1 - Math.max(0, Math.min(top, v)) / top) * (H - M.t - M.b);
  const parts = [];
  for (const o of OPPS) {
    const r = o.range;
    if (r[1] < lo || r[0] > hi || o.verdict === 'no') continue;
    const a = X(Math.max(lo, r[0])), b = X(Math.min(hi, r[1])), go = o.verdict !== 'legal';
    parts.push(`<rect x="${a}" y="${M.t}" width="${Math.max(2, b - a)}" height="${H - M.t - M.b}" fill="var(--${go ? 'band-go' : 'band-no'})"
      stroke="var(--${go ? 'band-go-edge' : 'magenta'})" stroke-width="1" ${go ? '' : 'stroke-dasharray="3 3"'}/>`);
    if (b - a > 34 || (hi - lo) < 50) parts.push(`<text class="bandlab" x="${(a + b) / 2}" y="${M.t - 8}" text-anchor="middle">${esc(o.title.split(' (')[0])}</text>`);
  }
  if (LIVE.running && LIVE.win && LIVE.win[1] > lo && LIVE.win[0] < hi) {
    const a = X(Math.max(lo, LIVE.win[0])), b = X(Math.min(hi, LIVE.win[1]));
    parts.push(`<rect class="sweep" x="${a}" y="${M.t}" width="${Math.max(2, b - a)}" height="${H - M.t - M.b}"/>`);
  }
  for (let v = 0; v <= top; v += 10) parts.push(`<g class="grid"><line x1="${M.l}" x2="${W - M.r}" y1="${Y(v)}" y2="${Y(v)}"/></g>
    <g class="axis"><text x="${M.l - 6}" y="${Y(v) + 4}" text-anchor="end">${v}</text></g>`);
  const span = hi - lo, tick = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500].find((t) => span / t <= 12);
  for (let t = Math.ceil(lo / tick) * tick; t <= hi + 1e-9; t += tick) {
    parts.push(`<g class="axis"><line x1="${X(t)}" x2="${X(t)}" y1="${H - M.b}" y2="${H - M.b + 4}"/><text x="${X(t)}" y="${H - 8}" text-anchor="middle">${+t.toFixed(2)}</text></g>`);
  }
  // peak (area) and average (line), broken where a cell has no data yet
  const runs = (arr) => {
    const out = []; let cur = [];
    f.forEach((x, i) => { if (arr[i] == null) { if (cur.length) out.push(cur); cur = []; } else cur.push([X(x), Y(arr[i])]); });
    if (cur.length) out.push(cur);
    return out;
  };
  for (const r of runs(mx)) parts.push(`<path d="M${r[0][0]},${Y(0)} ${r.map((p) => 'L' + p.join(',')).join(' ')} L${r[r.length - 1][0]},${Y(0)} Z" fill="var(--series-fill)" stroke="none"/>`);
  for (const r of runs(av)) parts.push(`<path d="M${r.map((p) => p.join(',')).join(' L')}" fill="none" stroke="var(--series)" stroke-width="${f.length > 1500 ? 1.2 : 2}" stroke-linejoin="round"/>`);
  if (!mx.some((v) => v != null) && !LIVE.running) parts.push(`<text class="empty" x="${W / 2}" y="${H / 2}" text-anchor="middle">Not surveyed yet: press “Survey live”</text>`);
  parts.push(`<line id="xhair" x1="0" x2="0" y1="${M.t}" y2="${H - M.b}" stroke="var(--muted)" stroke-width="1" visibility="hidden"/>`);
  parts.push(`<text class="axis" x="${M.l - 6}" y="${M.t - 10}" text-anchor="end" style="font:500 11px 'IBM Plex Mono',monospace;fill:var(--muted)">dB</text>`);
  const chart = $('chart');
  chart.querySelector('svg')?.remove();
  chart.insertAdjacentHTML('beforeend', `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Spectrum from ${lo} to ${hi} MHz: average and peak level above the noise floor">${parts.join('')}</svg>`);
  $('caption').textContent = `${lo}–${hi} MHz · strongest in each ${STEP * 1000} kHz` + (LIVE.last ? ` · ${LIVE.last.secs_per_window} s ${PER}` : '');
  const svg = chart.querySelector('svg'), tip = $('tip'), xh = svg.querySelector('#xhair');
  svg.onpointermove = (e) => {
    const r = svg.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * W;
    if (x < M.l || x > W - M.r || !f.length) { svg.onpointerleave(); return; }
    const g = lo + (x - M.l) / (W - M.l - M.r) * (hi - lo);
    let i = 0, best = Infinity;
    f.forEach((v, k) => { const d = Math.abs(v - g); if (d < best) { best = d; i = k; } });
    xh.setAttribute('x1', X(f[i])); xh.setAttribute('x2', X(f[i])); xh.setAttribute('visibility', 'visible');
    tip.innerHTML = `<b>${f[i].toFixed(DEC)} MHz</b> · ${esc(bandOf(f[i]))}<br>` + (mx[i] == null ? 'not surveyed' : `average ${av[i]} dB · peak ${mx[i]} dB`);
    tip.style.display = 'block';
    const cx = e.clientX - chart.getBoundingClientRect().left, cw = chart.clientWidth;
    tip.style.left = Math.min(cx + 12, cw - tip.offsetWidth - 4) + 'px';
    tip.style.top = Math.max(0, (e.clientY - chart.getBoundingClientRect().top) - 60) + 'px';
  };
  svg.onpointerleave = () => { tip.style.display = 'none'; xh.setAttribute('visibility', 'hidden'); };
}
function setView(v) {
  view = v;
  for (const b of $('zooms').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.key === v.key));
  draw();
}

// ------------------------------------------------------------------ what the survey found
const signals = () => surveySignals({av: D.av, mx: D.mx, lo: LO, step: STEP, hf: RX888, last: LIVE.last});
function measured(o) {
  const a = Math.max(0, Math.floor((o.range[0] - LO) / STEP)), b = Math.min(N, Math.ceil((o.range[1] - LO) / STEP));
  const cells = D.mx.slice(a, b), seen = cells.filter((v) => v != null);
  if (!seen.length) return 'Not surveyed yet';
  const real = signals().filter((s) => s.kind === 'signal' && s.mhz >= o.range[0] && s.mhz <= o.range[1]);
  if (!real.length) return 'Nothing above the noise';
  const top = real.reduce((x, s) => (s.max > x.max ? s : x));
  return `${real.length} signal${real.length === 1 ? '' : 's'}; strongest +${top.max} dB at ${top.mhz.toFixed(DEC)} MHz`;
}
function drawCards() {
  $('cards').innerHTML = OPPS.map((o) => `<article class="panel card" id="opp-${o.id}">
      <div class="top"><h3>${esc(o.title)}</h3><span class="verdict ${VERDICT[o.verdict]}">${esc(o.label)}</span></div>
      <div class="freq">${esc(o.freq)}${o.effort ? ' · ' + esc(o.effort) : ''}</div>
      <dl>
        <dt>Last survey</dt><dd>${esc(measured(o))}</dd>
        ${o.shows !== '—' ? `<dt>Could give</dt><dd>${esc(o.shows)}</dd>` : ''}
        ${o.needs !== '—' ? `<dt>Needs</dt><dd>${esc(o.needs)}</dd>` : ''}
        <dt>Catch</dt><dd>${esc(o.caveats)}</dd>
      </dl>
      <button type="button" class="zoom" data-opp="${o.id}">Show on the chart</button>
    </article>`).join('');
}
$('cards').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-opp]'); if (!b) return;
  const o = OPPS.find((x) => x.id === b.dataset.opp);
  setView({key: o.id, range: o.zoom});
  $('chartTitle').scrollIntoView({behavior: 'smooth', block: 'start'});
});
function drawTable() {
  const all = signals(), band = $('fBand').value, spurs = $('fAll').checked;
  const names = [...new Set(all.map((s) => bandOf(s.mhz)))], was = $('fBand').value;
  $('fBand').innerHTML = '<option value="">All bands</option>' + names.map((n) => `<option${n === was ? ' selected' : ''}>${esc(n)}</option>`).join('');
  const rows = all.filter((s) => (spurs || s.kind === 'signal') && (!band || bandOf(s.mhz) === band));
  $('nSig').textContent = `${rows.length} of ${all.length}`;
  $('rows').innerHTML = rows.map((s) => `<tr class="k-${s.kind}"><td>${s.mhz.toFixed(DEC)}</td><td>${esc(bandOf(s.mhz))}</td>
      <td class="num">${s.width}</td><td class="num">+${s.max}</td><td class="num">${s.avg > 0 ? '+' : ''}${s.avg}</td>
      <td>${s.kind === 'spur' ? 'likely made by the B210 itself' : 'signal'}</td></tr>`).join('')
    || `<tr><td colspan="6" style="color:var(--muted)">${hasData() ? 'No signals above the noise.' : 'Not surveyed yet.'}</td></tr>`;
}
$('fBand').addEventListener('change', drawTable); $('fAll').addEventListener('change', drawTable);
function facts() {
  const l = LIVE.last;
  $('facts').innerHTML = `<span><b>range</b>${LO}–${HI} MHz</span>` + (l
    ? `<span><b>last survey</b>${new Date(l.made * 1000).toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'})} · ${l.range_mhz[0]}–${l.range_mhz[1]} MHz${l.stopped ? ' (stopped early)' : ''}</span>
       <span><b>signals</b>${signals().filter((s) => s.kind === 'signal').length}</span>`
    : '<span><b>last survey</b>none yet</span>');
}
const refresh = () => { drawCards(); drawTable(); facts(); };

// ------------------------------------------------------------------ live survey
function merge(loMhz, start, av, mx) {
  const base = Math.round((loMhz - LO) / STEP) + start;
  av.forEach((v, j) => { const i = base + j; if (v != null && i >= 0 && i < N) { D.av[i] = v; D.mx[i] = mx[j]; } });
}
let redrawTimer = null;
const redrawSoon = () => { if (!redrawTimer) redrawTimer = setTimeout(() => { redrawTimer = null; draw(); }, 250); };
async function startSurvey() {
  let [lo, hi] = view.range;
  lo = Math.max(LO, Math.floor(lo * 10) / 10); hi = Math.min(HI, Math.ceil(hi * 10) / 10);
  const secs = +$('secs').value;
  LIVE.running = true; LIVE.win = null;
  $('survey').textContent = 'Stop'; $('survey').classList.add('on');
  $('surveyNote').textContent = 'taking the receiver…';
  try {
    if (window.receiverFocus) await receiverFocus.ensure((f) => f === 'pause');   // the recorder must not move the tuner
    if (!RX888 && (await (await fetch('/api/health')).json()).band !== 'vhf') {
      await fetch('/api/band', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({band: 'vhf'})});
      await new Promise((r) => setTimeout(r, 1500));
    }
    // a fresh sweep replaces what the chart showed for its range
    for (let i = Math.round((lo - LO) / STEP); i < Math.round((hi - LO) / STEP); i++) { D.av[i] = null; D.mx[i] = null; }
    $('surveyNote').textContent = `${RX888 ? 'looking at' : 'sweeping'} ${lo}–${hi} MHz…`;
    const t0 = Date.now();
    const r = await postStream(`/api/survey/stream?${SURVEY_Q}&lo_mhz=${lo}&hi_mhz=${hi}&secs=${secs}`, {}, (p) => {
      merge(lo, p.start, p.av, p.mx);
      LIVE.win = [lo + p.start * STEP, lo + (p.start + p.av.length) * STEP];
      const left = (Date.now() - t0) / p.window * (p.windows - p.window) / 1000;
      $('surveyNote').textContent = `${RX888 ? 'part' : 'window'} ${p.window} of ${p.windows} · ${LIVE.win[0].toFixed(1)}–${LIVE.win[1].toFixed(1)} MHz · about ${Math.ceil(left)} s left`;
      redrawSoon();
    });
    LIVE.last = r;
    const l = await (await fetch('/api/survey/last?' + SURVEY_Q)).json();      // against the floor of the whole sweep
    if (l && l.av) merge(l.range_mhz[0], 0, l.av, l.mx);
    $('surveyNote').textContent = `${r.stopped ? 'stopped' : 'done'}${RX888 ? ' ' : `: ${r.windows} windows `}in ${Math.round(r.took_sec)} s${RX888 ? '' : ' · the tuner is back where it was'}`;
  } catch (e) {
    $('surveyNote').textContent = 'survey failed: ' + e.message;
  }
  LIVE.running = false; LIVE.win = null;
  $('survey').textContent = 'Survey live'; $('survey').classList.remove('on'); $('survey').disabled = false;
  refresh(); draw();
}
$('survey').addEventListener('click', async () => {
  if (!LIVE.running) { startSurvey(); return; }
  $('survey').disabled = true; $('surveyNote').textContent = 'stopping after this part…';
  try { await fetch('/api/survey/stop?' + SURVEY_Q, {method: 'POST'}); } catch (e) { /* sdrapp restarting */ }
});

// ------------------------------------------------------------------ load
if (RX888) {                                             // no tuner to move, nothing to pause
  $('radio').textContent = 'RX888'; $('per').textContent = ''; $('secs').value = '3';
  $('focusBox').remove(); $('spurs').hidden = true;
  $('sub').textContent = 'The RX888 receives this whole range at once, so the survey moves no tuner. Levels are dB above the noise floor '
    + 'nearby, the strongest in each 5 kHz. Below the chart: what each band could give, what it would take, and what isn\'t allowed.';
  $('notice').innerHTML = '“Survey live” looks at the whole range on the chart at once, for as long as you pick. '
    + 'Listening, decoding and recording carry on meanwhile. <span id="note"></span>';
  $('sigNote').textContent = 'A signal: a peak standing 8 dB or more above the floor, and 6 dB above the dip beside it. Some are noise from chargers, '
    + 'screens and power supplies in the house.';
}
$('name').textContent = NAME; $('head').textContent = HEAD; $('note').textContent = NOTE; document.title = `Survey ${NAME}`;
if (!RX888) { const n = Math.ceil((HI - LO) / 48), s = n * 2.5; $('windows').textContent = n;
  $('takes').textContent = s < 90 ? `${Math.ceil(s / 5) * 5} seconds` : `${Math.round(s / 60)} minutes`; }
for (const a of document.querySelectorAll('.modes a[data-key]')) if (a.dataset.key === PAGE) { a.className = 'on'; a.setAttribute('aria-current', 'page'); }
(async () => {
  try {
    const l = await (await fetch('/api/survey/last?' + SURVEY_Q)).json();
    if (l && l.av) { merge(l.range_mhz[0], 0, l.av, l.mx); LIVE.last = l; }
  } catch (e) { /* none yet */ }
  const zb = [{key: 'all', label: `${LO}–${HI} MHz`, range: [LO, HI]},
    ...OPPS.filter((o) => o.verdict !== 'no').map((o) => ({key: o.id, label: `${o.freq.split(' ')[0]} ${o.title.split(' (')[0]}`, range: o.zoom}))];
  $('zooms').innerHTML = zb.map((z) => `<button type="button" data-key="${z.key}" aria-pressed="false">${esc(z.label)}</button>`).join('');
  $('zooms').addEventListener('click', (e) => { const b = e.target.closest('button[data-key]'); if (b) setView(zb.find((z) => z.key === b.dataset.key)); });
  refresh(); setView(zb[0]);
})();

// the spectrum tile (minispec.js): the survey's range; while a live survey runs, its range with the
// window being swept highlighted. Parts the tuner hasn't been on keep their last picture (or stay empty).
window.miniSpecRange = () => (LIVE.running && miniSpec.scan() ? miniSpec.scanRange(`${NAME} survey`)
  : {lo: LO * 1e6, hi: HI * 1e6, label: `${NAME} · ${LO}–${HI} MHz`});
