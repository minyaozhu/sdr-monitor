// SPDX-License-Identifier: GPL-3.0-or-later
// The Survey tab's live ranges (?range=hf | vhf | lband | sband | cband; 200-1000 MHz has its own page, uhf.html), swept with
// the B210, or the RX888 for hf. The chart is the last live survey of the range (GET /api/survey/last?page=), and "Survey live" sweeps what the
// chart shows again (POST /api/survey/stream?page=, sdrapp/jobs.py Scanner.survey), redrawing window by window. The cards'
// "Last survey" lines and the signals table are worked out from that survey.
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);

// Each range: its band plan (US), for labels, and what each band could give. verdict: go | check | legal | no.
// range: the part of the chart a card covers, zoom: what its button shows (MHz).
const PRIVATE = 'Private communications: decoding the content is interception (ECPA, 18 U.S.C. 2511). Only the level is measured here.';
const RANGES = {
  hf: {lo: 0.1, hi: 64, name: 'HF', head: 'What\'s on 0.1–64 MHz', step: 0.005, rx888: true,
    note: 'What gets through changes with the hour and the season: low frequencies carry at night, high ones by day.',
    bands: [
      [0, 0.1375, 'Long wave: time and data signals'], [0.1375, 0.19, '2200 m amateur / utility'], [0.19, 0.472, 'Air navigation beacons'],
      [0.472, 0.479, '630 m amateur'], [0.479, 0.53, 'Maritime safety (NAVTEX 518 kHz)'], [0.53, 1.705, 'AM broadcast'],
      [1.705, 1.8, 'Fixed / mobile'], [1.8, 2, '160 m amateur'], [2, 2.3, 'Marine / utility'], [2.3, 2.495, '120 m broadcast'],
      [2.495, 2.505, 'Time signal (WWV)'], [2.505, 3.2, 'Aviation / utility'], [3.2, 3.4, '90 m broadcast'], [3.4, 3.5, 'Aviation'],
      [3.5, 4, '80 m amateur'], [4, 4.438, 'Marine'], [4.438, 4.75, 'Aviation / utility'], [4.75, 4.995, '60 m broadcast'],
      [4.995, 5.005, 'Time signal (WWV)'], [5.005, 5.06, '60 m broadcast'], [5.06, 5.33, 'Utility'], [5.33, 5.407, '60 m amateur'],
      [5.407, 5.73, 'Aviation'], [5.73, 5.9, 'Utility'], [5.9, 6.2, '49 m broadcast'], [6.2, 6.525, 'Marine'], [6.525, 6.765, 'Aviation'],
      [6.765, 7, 'Utility'], [7, 7.3, '40 m amateur'], [7.3, 7.6, '41 m broadcast'], [7.6, 8.195, 'Utility'], [8.195, 8.815, 'Marine'],
      [8.815, 9.04, 'Aviation'], [9.04, 9.4, 'Utility'], [9.4, 9.9, '31 m broadcast'], [9.9, 9.995, 'Utility'], [9.995, 10.005, 'Time signal (WWV)'],
      [10.005, 10.1, 'Aviation'], [10.1, 10.15, '30 m amateur'], [10.15, 11.175, 'Utility'], [11.175, 11.4, 'Aviation'], [11.4, 11.6, 'Utility'],
      [11.6, 12.1, '25 m broadcast'], [12.1, 12.23, 'Utility'], [12.23, 13.2, 'Marine'], [13.2, 13.36, 'Aviation'], [13.36, 13.57, 'Utility, 13.56 MHz tags and chargers'],
      [13.57, 13.87, '22 m broadcast'], [13.87, 14, 'Utility'], [14, 14.35, '20 m amateur'], [14.35, 14.99, 'Utility'], [14.99, 15.01, 'Time signal (WWV)'],
      [15.01, 15.1, 'Aviation'], [15.1, 15.83, '19 m broadcast'], [15.83, 16.36, 'Utility'], [16.36, 17.41, 'Marine'], [17.41, 17.48, 'Utility'],
      [17.48, 17.9, '16 m broadcast'], [17.9, 18.03, 'Aviation'], [18.03, 18.068, 'Utility'], [18.068, 18.168, '17 m amateur'], [18.168, 21, 'Utility'],
      [21, 21.45, '15 m amateur'], [21.45, 21.85, '13 m broadcast'], [21.85, 22, 'Aviation'], [22, 22.855, 'Marine'], [22.855, 24.89, 'Utility'],
      [24.89, 24.99, '12 m amateur'], [24.99, 25.01, 'Time signal (WWV)'], [25.01, 26.965, 'Utility'], [26.965, 27.41, 'Citizens band (CB)'],
      [27.41, 28, 'Utility'], [28, 29.7, '10 m amateur'], [29.7, 50, 'Low band: public safety, business, military'],
      [50, 54, '6 m amateur'], [54, 64, 'TV channels 2–3']],
    opps: [
      {id: 'hfair', title: 'Ocean flights and military air', freq: '8.815–11.4 MHz', verdict: 'go', label: 'Good candidate',
       range: [8.815, 11.4], zoom: [8.7, 11.5], shows: 'Airliners over the ocean reporting positions, and US Air Force messages on 8.992 and 11.175 MHz.',
       needs: 'USB on the first tab works now; recording needs windows in the voice session.', caveats: 'Brief transmissions: a sweep often misses them.', effort: 'effort: low'},
      {id: 'fax', title: 'Weather charts by radio', freq: '8.195–8.815 MHz', verdict: 'check', label: 'Needs a decoder',
       range: [8.195, 8.815], zoom: [8.1, 8.9], shows: 'Coast Guard weather maps for ships, sent as slow pictures.', needs: 'A radiofax decoder, close to what SSTV uses.',
       caveats: 'Sent on a timetable, not all day.', effort: 'effort: medium'},
      {id: 'navtex', title: 'Beacons and maritime safety', freq: '0.19–0.53 MHz', verdict: 'check', label: 'Best at night',
       range: [0.19, 0.53], zoom: [0.1, 0.6], shows: 'Airport beacons repeating a Morse name, and NAVTEX text warnings on 518 kHz.',
       needs: 'CW on the first tab for the beacons; a decoder for NAVTEX.', caveats: 'Household noise is strongest here, and a short antenna hears little.', effort: 'effort: low'},
      {id: 'cb', title: 'Citizens band', freq: '26.965–27.405 MHz', verdict: 'check', label: 'Local chatter',
       range: [26.965, 27.41], zoom: [26.8, 27.6], shows: 'Truckers and hobbyists; channel 19 is 27.185 MHz.', needs: 'AM on the first tab.', caveats: 'Quiet unless someone is near or the band is open.', effort: 'effort: none'},
      {id: 'six', title: '6 m amateur', freq: '50–54 MHz', verdict: 'check', label: 'Occasional openings',
       range: [50, 54], zoom: [49, 55], shows: 'FT8 on 50.313 MHz and voice above 50.125, mostly in summer.', needs: 'Nothing new.', caveats: 'Silent most days.', effort: 'effort: none'},
      {id: 'cordless', title: 'Cordless phones (old) and baby monitors', freq: '43.7–50 MHz', verdict: 'legal', label: 'Activity only',
       range: [43.7, 50], zoom: [43, 50.5], shows: 'Only that a signal is there.', needs: 'Nothing new.',
       caveats: 'Phone calls are private communications: listening to the content is interception (ECPA, 18 U.S.C. 2511).', effort: 'effort: none'},
      {id: 'have', title: 'Already in other tabs', freq: '0.53–54 MHz', verdict: 'no', label: 'Covered',
       range: [0.53, 54], zoom: [0.1, 30], shows: 'AM and shortwave (Broadcast), amateur voice (SSB), FT8, FT4, WSPR and Morse (HF Weak Signal), SSTV, low band (Public safety).',
       needs: '—', caveats: 'Nothing to add: use those tabs.', effort: ''},
    ]},
  vhf: {lo: 64, hi: 200, name: 'VHF', head: 'What\'s on 64–200 MHz',
    note: 'Much of this range is in the clear and other tabs already play it. Noise from computers, chargers and USB is strongest here too.',
    bands: [
      [64, 72, 'TV channels 3–4'], [72, 76, 'Radio control, paging, 75 MHz beacons'], [76, 88, 'TV channels 5–6'],
      [88, 108, 'FM broadcast'], [108, 118, 'Air navigation (VOR, ILS)'], [118, 137, 'Airband voice'],
      [137, 138, 'Weather and data satellites'], [138, 144, 'Federal / military'], [144, 148, '2 m amateur'],
      [148, 150.8, 'Federal / military'], [150.8, 156, 'Public safety, business'], [156, 157.45, 'Marine'],
      [157.45, 161.6, 'Public safety, business, railroad'], [161.6, 162.05, 'Marine, AIS ships'], [162.05, 162.375, 'Federal'],
      [162.375, 162.575, 'NOAA weather radio'], [162.575, 174, 'Federal agencies'], [174, 200, 'TV channels 7–11']],
    opps: [
      {id: 'ham2', title: '2 m amateur voice', freq: '144–148 MHz', verdict: 'go', label: 'Good candidate',
       range: [144, 148], zoom: [143, 149],
       shows: 'Repeater conversations and nets, recorded and transcribed. Only APRS (144.39 MHz) is taken from this band today.',
       needs: 'The FM recorder as is: a new window in voice_session.py.', caveats: 'Busiest in the evening; a short sweep misses most of it.', effort: 'effort: low'},
      {id: 'fed', title: 'Federal agencies', freq: '162.6–174 MHz', verdict: 'check', label: 'See what\'s clear',
       range: [162.6, 174], zoom: [162, 174.5],
       shows: 'Parks, forests, wildfire support and other agencies on ordinary FM, where they still use it.',
       needs: 'A new window in voice_session.py, like VHF-high.', caveats: 'Much of it is digital (P25) and some is encrypted.', effort: 'effort: low'},
      {id: 'mil', title: 'Military and federal', freq: '138–144 MHz', verdict: 'check', label: 'Probably quiet',
       range: [138, 144], zoom: [137, 145], shows: 'Base operations and air-to-air voice (AM and FM).',
       needs: 'A new window in voice_session.py.', caveats: 'Occasional, and partly digital or encrypted.', effort: 'effort: low'},
      {id: 'nav', title: 'Air navigation beacons', freq: '108–118 MHz', verdict: 'check', label: 'Steady test signals',
       range: [108, 118], zoom: [107, 119], shows: 'Always-on beacons (VOR, ILS), good for comparing antennas and positions.',
       needs: 'AM on the first tab: the Morse identifier can be heard.', caveats: 'Little voice.', effort: 'effort: none'},
      {id: 'meteor', title: 'Weather satellite images', freq: '137–138 MHz', verdict: 'check', label: 'Only during passes',
       range: [137, 138], zoom: [136.5, 138.5], shows: 'Pictures from the Meteor-M satellites as they pass over.',
       needs: 'An outdoor antenna that sees the sky (a V-dipole), and an LRPT decoder.', caveats: 'A pass lasts about 10 minutes, a few times a day.', effort: 'effort: medium'},
      {id: 'paging', title: 'Pagers', freq: '152–152.9 MHz', verdict: 'legal', label: 'Activity only',
       range: [152, 152.9], zoom: [150.8, 156], shows: 'How busy the paging channels are.', needs: 'Nothing new.', caveats: PRIVATE, effort: 'effort: low (activity only)'},
      {id: 'have', title: 'Already in other tabs', freq: '88–137 and 150.8–162.55 MHz', verdict: 'no', label: 'Covered',
       range: [88, 162.55], zoom: [88, 163], shows: 'FM (Broadcast), airband, public safety VHF-high, marine, AIS and weather radio.', needs: '—', caveats: 'Nothing to add: use those tabs.', effort: ''},
      {id: 'tv', title: 'TV channels 3–11', freq: '64–88 and 174–200 MHz', verdict: 'no', label: 'In the TV tab',
       range: [174, 200], zoom: [174, 200], shows: '—', needs: '—',
       caveats: 'A TV signal fills its whole 6 MHz, so this chart shows little more than its pilot. The TV tab finds and plays stations.', effort: ''},
    ]},
  lband: {lo: 1000, hi: 1700, name: 'L-band', head: 'What\'s on 1.0–1.7 GHz',
    note: 'Most of these signals come from satellites or aircraft, so a weak or empty sweep is expected without a dedicated antenna.',
    bands: [
  [960, 1029, 'Aeronautical (DME / TACAN)'], [1029, 1031, 'Transponder interrogation (1030)'],
  [1031, 1089, 'Aeronautical (DME / TACAN)'], [1089, 1091, 'ADS-B / transponder replies (1090)'],
  [1091, 1215, 'Aeronautical (DME / TACAN)'], [1215, 1240, 'GNSS L2 (GPS 1227.6) / radar'], [1240, 1300, '23 cm amateur'],
  [1300, 1390, 'Long-range radar'], [1390, 1400, 'Fixed / medical telemetry'], [1400, 1427, 'Radio astronomy (hydrogen 1420.4)'],
  [1427, 1435, 'Medical telemetry / fixed'], [1435, 1525, 'Aeronautical telemetry (flight test)'],
  [1525, 1559, 'Satellite downlink (Inmarsat)'], [1559, 1610, 'GNSS (GPS L1 1575.42, GLONASS)'],
  [1610, 1626.5, 'Satellite phones (Iridium, Globalstar up)'], [1626.5, 1660.5, 'Satellite uplink (Inmarsat)'],
  [1660.5, 1670, 'Radio astronomy / radiosondes'], [1670, 1700, 'Weather satellites (GOES, NOAA)']],
    opps: [
  {id: 'adsb', title: 'Aircraft positions (ADS-B)', freq: '1090 MHz', verdict: 'check', label: 'Most likely here',
   range: [1089, 1091], zoom: [1080, 1100],
   shows: 'Live aircraft positions, altitude and call signs on the Airband map, matched to the controllers\' transmissions.',
   needs: 'A 2+ MHz IQ channel at 1090 MHz into an ADS-B decoder (readsb or dump1090 reading IQ), like AIS-catcher today.',
   caveats: 'Replies are 120-microsecond bursts: a short look can show little even with planes overhead. SFO / OAK / SJC traffic is close enough to come through.',
   effort: 'effort: medium'},
  {id: 'ham23', title: '23 cm amateur', freq: '1240–1300 MHz', verdict: 'check', label: 'Probably quiet',
   range: [1240, 1300], zoom: [1240, 1300],
   shows: 'FM repeater conversations (most near 1282–1294 MHz), recorded and transcribed like the other voice bands.',
   needs: 'The FM recorder as is: a new window in voice_session.py.', caveats: 'Few stations use 23 cm; a short sweep will likely miss them.',
   effort: 'effort: low'},
  {id: 'inmarsat', title: 'Inmarsat safety broadcasts', freq: '1525–1559 MHz', verdict: 'check', label: 'Needs a pointed antenna',
   range: [1525, 1559], zoom: [1525, 1559],
   shows: 'SafetyNET maritime safety broadcasts (weather, navigation warnings, distress relays) from the Inmarsat-C service.',
   needs: 'An L-band patch antenna aimed at the satellite over the Americas, plus an STD-C decoder.',
   caveats: 'The satellite signal is weak: a sky-facing patch antenna is usually needed; this antenna is unlikely to hear it.',
   effort: 'effort: medium'},
  {id: 'iridium', title: 'Iridium satellite phones', freq: '1616–1626.5 MHz', verdict: 'legal', label: 'Activity only',
   range: [1616, 1626.5], zoom: [1610, 1630],
   shows: 'Only how busy the band is: the bursts of satellites passing overhead, from signal level.',
   needs: 'Nothing new for an activity view.',
   caveats: 'Its traffic is private calls, messages and pages: decoding the content is interception (ECPA, 18 U.S.C. 2511). Don\'t decode, store or publish it.',
   effort: 'effort: low (activity only)'},
  {id: 'gnss', title: 'GPS and other GNSS', freq: '1559–1610 MHz', verdict: 'no', label: 'Below the noise',
   range: [1559, 1610], zoom: [1559, 1610],
   shows: '—', needs: '—', caveats: 'Navigation signals arrive below the noise floor by design: a spectrum sweep can\'t show them.', effort: ''},
  {id: 'hline', title: 'Hydrogen line (radio astronomy)', freq: '1420.4 MHz', verdict: 'no', label: 'Needs a dish',
   range: [1400, 1427], zoom: [1400, 1427],
   shows: 'The Milky Way\'s neutral hydrogen.', needs: 'A dish or horn antenna and a low-noise amplifier, and long averaging.',
   caveats: 'Far too faint for this setup.', effort: ''},
  {id: 'goes', title: 'Weather satellite images (GOES)', freq: '1686.6–1694.1 MHz', verdict: 'no', label: 'Needs a dish',
   range: [1670, 1700], zoom: [1670, 1700],
   shows: 'Full-disk images of the Americas every 15 minutes (GOES-West HRIT).', needs: 'A ~1 m dish aimed at the satellite, a filtered LNA, and an HRIT decoder.',
   caveats: 'Not receivable with this antenna.', effort: ''},
    ]},
  sband: {lo: 1700, hi: 2700, name: 'S-band', head: 'What\'s on 1.7–2.7 GHz',
    note: 'Nearly all of it is mobile phones, Wi-Fi and Bluetooth: digital and encrypted, so this shows how busy it is, not what it says.',
    bands: [
      [1700, 1710, 'Weather satellites / mobile uplink'], [1710, 1780, 'Mobile phones: AWS uplink'], [1780, 1850, 'Federal'],
      [1850, 1920, 'Mobile phones: PCS uplink'], [1920, 1930, 'Cordless phones (DECT)'], [1930, 2000, 'Mobile phones: PCS towers'],
      [2000, 2025, 'Mobile (AWS-4)'], [2025, 2110, 'TV news links / space operations'], [2110, 2200, 'Mobile phones: AWS towers'],
      [2200, 2300, 'Space and flight telemetry'], [2300, 2305, '13 cm amateur'], [2305, 2320, 'Wireless (WCS)'],
      [2320, 2345, 'Satellite radio (SiriusXM)'], [2345, 2360, 'Wireless (WCS)'], [2360, 2390, 'Flight test telemetry'],
      [2390, 2400, '13 cm amateur'], [2400, 2483.5, 'Wi-Fi, Bluetooth, microwave ovens'], [2483.5, 2496, 'Satellite phones (Globalstar)'],
      [2496, 2690, 'Mobile phones: 2.5 GHz 5G'], [2690, 2700, 'Radio astronomy']],
    opps: [
      {id: 'wifi24', title: '2.4 GHz Wi-Fi and Bluetooth', freq: '2400–2483.5 MHz', verdict: 'go', label: 'Useful at home',
       range: [2400, 2483.5], zoom: [2390, 2495], shows: 'Which part of the band is quiet, to pick a Wi-Fi channel (1 is 2412, 6 is 2437, 11 is 2462 MHz).',
       needs: 'Nothing new. A 6-second look catches more.', caveats: 'Short bursts: compare the peaks, not the average. Networks\' content is private.', effort: 'effort: none'},
      {id: 'pcs', title: 'Mobile phone towers (PCS)', freq: '1930–1995 MHz', verdict: 'legal', label: 'Activity only',
       range: [1930, 1995], zoom: [1920, 2005], shows: 'Which blocks nearby towers use, and how strongly they arrive.', needs: 'Nothing new.', caveats: PRIVATE, effort: 'effort: low (activity only)'},
      {id: 'aws', title: 'Mobile phone towers (AWS)', freq: '2110–2200 MHz', verdict: 'legal', label: 'Activity only',
       range: [2110, 2200], zoom: [2100, 2210], shows: 'As for PCS.', needs: 'Nothing new.', caveats: PRIVATE, effort: 'effort: low (activity only)'},
      {id: 'n41', title: '2.5 GHz 5G', freq: '2496–2690 MHz', verdict: 'legal', label: 'Activity only',
       range: [2496, 2690], zoom: [2490, 2700], shows: 'Whether a tower nearby uses it: blocks up to 100 MHz wide.', needs: 'Nothing new.', caveats: PRIVATE, effort: 'effort: low (activity only)'},
      {id: 'sxm', title: 'Satellite radio', freq: '2320–2345 MHz', verdict: 'no', label: 'Subscription only',
       range: [2320, 2345], zoom: [2300, 2360], shows: '—', needs: '—', caveats: 'Encrypted for subscribers.', effort: ''},
      {id: 'space', title: 'Spacecraft and flight tests', freq: '2200–2300 MHz', verdict: 'no', label: 'Needs a dish',
       range: [2200, 2300], zoom: [2200, 2300], shows: '—', needs: '—', caveats: 'Too faint for a whip.', effort: ''},
    ]},
  cband: {lo: 2700, hi: 6000, name: 'C-band', head: 'What\'s on 2.7–6 GHz',
    note: 'A whip and its cable lose a lot up here, so only strong signals nearby show. There is nothing to listen to.',
    bands: [
      [2700, 2900, 'Airport and weather radar'], [2900, 3100, 'Ship and weather radar'], [3100, 3450, 'Military radar'],
      [3450, 3550, '5G (3.45 GHz)'], [3550, 3700, 'Shared 4G / 5G (CBRS)'], [3700, 3980, '5G (C-band)'], [3980, 4000, 'Guard band'],
      [4000, 4200, 'Satellite TV and data downlink'], [4200, 4400, 'Aircraft radio altimeters'], [4400, 4940, 'Federal / military'],
      [4940, 4990, 'Public-safety broadband'], [4990, 5000, 'Radio astronomy'], [5000, 5150, 'Aviation'],
      [5150, 5250, 'Wi-Fi channels 36–48'], [5250, 5350, 'Wi-Fi channels 52–64'], [5350, 5470, 'Radar'],
      [5470, 5725, 'Wi-Fi channels 100–144 / weather radar'], [5725, 5850, 'Wi-Fi channels 149–165, drones'],
      [5850, 5895, 'Wi-Fi channels 169–177'], [5895, 5925, 'Vehicle safety radio'], [5925, 6000, 'Microwave links, 6 GHz Wi-Fi']],
    opps: [
      {id: 'wifi5', title: '5 GHz Wi-Fi', freq: '5150–5895 MHz', verdict: 'go', label: 'Useful at home',
       range: [5150, 5895], zoom: [5140, 5900], shows: 'Which channels are in use nearby, to pick a quiet one.',
       needs: 'Nothing new. A 6-second look catches more.', caveats: 'Short bursts: compare the peaks, not the average. Networks\' content is private.', effort: 'effort: none'},
      {id: 'radar', title: 'Airport and weather radar', freq: '2700–3000 MHz', verdict: 'check', label: 'Try a 6 s look',
       range: [2700, 3000], zoom: [2700, 3000], shows: 'Pulses each time a radar\'s beam sweeps past, every 5 seconds or so.',
       needs: 'Nothing new.', caveats: 'Microsecond pulses: they show in the peak line only, and only if the look is long enough.', effort: 'effort: none'},
      {id: 'alt', title: 'Aircraft radio altimeters', freq: '4200–4400 MHz', verdict: 'check', label: 'Unlikely',
       range: [4200, 4400], zoom: [4190, 4410], shows: 'A faint sweep when an aircraft is low overhead.', needs: 'Luck, or a home under an approach path.',
       caveats: 'Points at the ground and is weak.', effort: 'effort: none'},
      {id: 'cb5g', title: '5G and shared mobile', freq: '3450–3980 MHz', verdict: 'legal', label: 'Activity only',
       range: [3450, 3980], zoom: [3440, 4000], shows: 'Whether a tower nearby uses it: blocks up to 100 MHz wide.', needs: 'Nothing new.', caveats: PRIVATE, effort: 'effort: low (activity only)'},
      {id: 'sat', title: 'Satellite downlink', freq: '4000–4200 MHz', verdict: 'no', label: 'Needs a dish',
       range: [4000, 4200], zoom: [3990, 4210], shows: '—', needs: '—', caveats: 'Far below the noise with a whip.', effort: ''},
    ]},
};

const PAGE = RANGES[new URLSearchParams(location.search).get('range')] ? new URLSearchParams(location.search).get('range') : 'lband';
const {lo: LO, hi: HI, name: NAME, head: HEAD, note: NOTE, bands: BANDS, opps: OPPS, step: STEP = 0.1, rx888: RX888 = false} = RANGES[PAGE];   // MHz
// a cell (jobs.py) is 100 kHz from its start; on HF 5 kHz around its centre, so stations read as their channel
const MID = RX888 ? 0 : 0.5, DEC = RX888 ? 3 : 1, SURVEY_Q = `page=${PAGE}${RX888 ? '&radio=rx888' : ''}`;
const bandOf = (mhz) => (BANDS.find(([lo, hi]) => mhz >= lo && mhz < hi) || [0, 0, '—'])[2];
const N = Math.round((HI - LO) / STEP);
const SIG_DB = 8;                                        // a cell whose peak stands this far above the floor: a signal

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
// The B210 makes weak spikes of its own (up to about 13 dB) within 1 MHz of wherever its tuner stops: the middle of each
// window of the last sweep (sdrapp/jobs.py survey: 48 MHz wide, or the range rounded up to 8 MHz).
function nearStop(mhz) {
  if (!LIVE.last) return false;
  const [lo, hi] = LIVE.last.range_mhz, use = Math.min(48, Math.ceil((hi - lo) / 8 - 1e-6) * 8);
  return mhz > lo && mhz < hi && Math.abs((mhz - lo) % use - use / 2) <= 1.05;
}
// HF stations sit side by side: a run of cells above the floor is split where the peak line dips 6 dB between two tops.
function split(i, j) {
  const out = [], v = D.mx;
  let from = i, top = i, low = i, falling = false;
  for (let k = i; k <= j; k++) {
    if (falling) {
      if (v[k] < v[low]) low = k;
      else if (v[k] - v[low] >= 6) { out.push([from, low, top]); from = low + 1; top = k; falling = false; }
    } else if (v[k] > v[top]) top = k;
    else if (v[top] - v[k] >= 6) { falling = true; low = k; }
  }
  out.push([from, j, top]);
  return out;
}
function signals() {
  const out = [];
  for (let i = 0; i < N; i++) {
    if (D.mx[i] == null || D.mx[i] < SIG_DB) continue;
    let j = i, best = i;
    while (j + 1 < N && D.mx[j + 1] != null && D.mx[j + 1] >= SIG_DB) { j++; if (D.mx[j] > D.mx[best]) best = j; }
    if (RX888) {
      for (const [a, b, k] of split(i, j)) out.push({mhz: fMhz(k), width: (b - a + 1) * 5, max: D.mx[k], avg: Math.max(...D.av.slice(a, b + 1)), kind: 'signal'});
      i = j;
      continue;
    }
    const peak = fMhz(best), ownClock = Math.abs(peak - Math.round(peak / 40) * 40) <= 0.1      // the B210's 40 MHz
      || (D.mx[best] < 16 && nearStop(peak));
    out.push({mhz: peak, width: (j - i + 1) * 100, max: D.mx[best], avg: Math.max(...D.av.slice(i, j + 1).filter((v) => v != null)),
              kind: ownClock ? 'spur' : 'signal'});
    i = j;
  }
  return out;
}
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
