// SPDX-License-Identifier: GPL-3.0-or-later
// Who is talking on the amateur voice bands, without a page open: the SSB tab's own scan (web/ssb.js, read from
// there so the two can't drift apart), run in Node for hf/ssb_trial.py. Once a second one line of JSON on stdout:
//   {"t": s, "ready": bool, "voices": [{"dial": Hz, "mode": "usb", "band": "20m", "db": 9.1}]}
//   node ssb_finder.js http://127.0.0.1:8093 40m,20m        node ssb_finder.js --check   (can the scan be read?)
'use strict';
const fs = require('fs'), path = require('path');

function load(host, bands) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'ssb.js'), 'utf8');
  const line = (re) => { const m = src.match(re); if (!m) throw new Error(`web/ssb.js has changed: ${re}`); return m[0]; };
  const a = src.indexOf('let ws = null, feeds'), z = src.indexOf('let pressed = false');
  if (a < 0 || z < a) throw new Error('web/ssb.js has changed: no scan found in it');
  const head = [/^const clamp = .*$/m, /^const SCAN_MS = .*$/m, /^const KEEP_MS = .*$/m].map(line).join('\n');
  const stubs = `const wsUrl = (p) => ${JSON.stringify(host.replace(/^http/, 'ws'))} + p, shown = () => true, api = async () => ({now: []});
    const drawList = () => {}, placeNames = () => {}, drawSpec = () => {};
    const st = {bands, chans: [], sigs: [], heard: new Map(), scanned: 0};`;
  return new Function('bands', `'use strict'; ${head}\n${stubs}\n${src.slice(a, z)}\nreturn {st, open, startScan, isOn, ready, take, voices};`)(bands);
}
module.exports = load;

if (require.main === module) (async () => {
  if (process.argv[2] === '--check') { load('http://x', []); console.log('ok'); return; }
  const host = process.argv[2], want = process.argv[3].split(',');
  const list = (await (await fetch(host + '/api/ssb/channels')).json()).ham_bands.filter((b) => want.includes(b.band));
  const scan = load(host, list.map((b) => ({name: b.band, lo: b.lo_hz, hi: b.hi_hz, mode: b.mode})));
  scan.open(); let last = Date.now();
  setInterval(() => {
    const live = scan.st.bands.some((b) => Date.now() - (b.at || 0) < 3000), ready = live && scan.ready();      // no pictures (the monitor restarts): nobody is heard
    if (live) last = Date.now(); else if (Date.now() - last > 15000) { console.error('no spectrum'); process.exit(2); }      // ssb_trial.py starts it again: Node's WebSocket doesn't always say that it failed
    if (ready) scan.startScan();
    const l = ready ? scan.st.sigs.filter((s) => scan.isOn(s) && !s.tone && s.mode !== 'am') : [];
    process.stdout.write(JSON.stringify({t: Date.now() / 1000, ready, voices: l.map((s) => ({dial: s.dial, mode: s.mode, band: s.band.name, db: Math.round(s.db * 10) / 10}))}) + '\n');
  }, 1000);
  process.stdout.on('error', () => process.exit(0));
  process.stdin.on('end', () => process.exit(0)).resume();            // the trial ended, however it did
})().catch((e) => { console.error(String(e)); process.exit(1); });
