// SPDX-License-Identifier: GPL-3.0-or-later
// Modes, passbands, tuning steps and the band plan behind them, for the pages that tune by hand (both/, explore.html).
// Load after /api/region.js.
'use strict';

// The region's band plan (window.REGION, from /api/region.js; sdrapp/region.py): US values if it didn't load
const RG = window.REGION || {band_2m: [144e6, 148e6], band_70cm: [420e6, 450e6], personal: [462e6, 468e6, 'FRS / GMRS'],
                             mw: [530e3, 1700e3, 10e3], fm: [88.1e6, 107.9e6, 200e3], name: 'us',
                             phone: {'160m': [1.8e6, 2e6], '80m': [3.6e6, 4e6], '40m': [7.125e6, 7.3e6]}, sixty_segment: null};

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
const defaultStep = (mode, f) => mode === 'wfm' ? 100000 : f >= 30e6 ? (mode === 'am' ? 25000 : 12500) :
  (mode === 'am' && f < 1.71e6) ? 10000 : mode === 'am' ? 5000 : mode === 'nfm' ? 5000 : mode.startsWith('cw') ? 10 : 100;


// HF band plan for a click: what voice there is usually sent as. Elsewhere the current mode stays.
const HF_PLAN = [
  [RG.mw[0], RG.mw[1] + 10e3, 'am'],                         // AM broadcast
  // amateur phone (the region's band plan), LSB below 10 MHz
  [RG.phone['160m'][0], RG.phone['160m'][1], 'lsb'], [RG.phone['80m'][0], RG.phone['80m'][1], 'lsb'],
  [RG.phone['40m'][0], RG.phone['40m'][1], 'lsb'],
  RG.sixty_segment ? [RG.sixty_segment[0] - 2.5e3, RG.sixty_segment[1] + 0.5e3, 'usb'] : [5.33e6, 5.41e6, 'usb'],   // 60 m
  [14.15e6, 14.35e6, 'usb'], [18.11e6, 18.168e6, 'usb'], [21.2e6, 21.45e6, 'usb'], [24.93e6, 24.99e6, 'usb'],
  [28.3e6, 29.3e6, 'usb'], [29.5e6, 29.7e6, 'nfm'],          // 10 m: SSB, then the FM repeaters
  [26.965e6, 27.405e6, 'am'],                                // CB: AM (SSB users mostly on channel 38 LSB)
  [2.3e6, 2.5e6, 'am'], [3.2e6, 3.4e6, 'am'], [4.75e6, 5.06e6, 'am'], [5.9e6, 6.2e6, 'am'], [7.3e6, 7.45e6, 'am'],
  [9.4e6, 9.9e6, 'am'], [11.6e6, 12.1e6, 'am'], [13.57e6, 13.87e6, 'am'], [15.1e6, 15.8e6, 'am'],
  [17.48e6, 17.9e6, 'am'], [21.45e6, 21.85e6, 'am'], [25.67e6, 26.1e6, 'am'],   // shortwave broadcast
];
// The mode a frequency is usually sent in; null on HF where the plan doesn't say.
function planMode(f, band) {
  if (band === 'vhf') return f >= Math.min(87.5e6, RG.fm[0] - 0.1e6) && f < 108e6 ? 'wfm' : f >= 108e6 && f < 137e6 || f >= 225e6 && f < 400e6 ? 'am' : 'nfm';
  const plan = HF_PLAN.find(([lo, hi]) => f >= lo && f <= hi);
  return plan ? plan[2] : null;
}
