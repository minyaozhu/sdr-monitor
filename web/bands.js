// SPDX-License-Identifier: GPL-3.0-or-later
// Band plans and what a survey found, for the Explore tab (explore.js).
'use strict';

// Checked in Dec 2026 against the FCC's rules (47 CFR 2.106 and parts 15, 22, 24, 27, 73, 80, 87, 90, 95-97, 101) and
// NOAA's notices. The verdicts are opinions about this receiver, not from any of those.
// Each range: its band plan (US), for labels, and what each band could give. verdict: go | check | legal | no.
// range: what a card covers (MHz); on: where it is, if that isn't one piece. wifi: drawn in Wi-Fi's own colour.
const PRIVATE = 'Private: decoding the content is illegal (ECPA, 18 U.S.C. 2511).';
const RANGES = {
  hf: {lo: 0.1, hi: 64, name: 'HF',
    note: 'Low frequencies carry at night, high ones by day.',
    bands: [
      [0, 0.1357, 'Long wave: time and data signals'], [0.1357, 0.1378, '2200 m amateur'], [0.1378, 0.19, 'Utility'], [0.19, 0.472, 'Air navigation beacons'],
      [0.472, 0.479, '630 m amateur'], [0.479, 0.525, 'Maritime safety (NAVTEX 518 kHz)'], [0.525, 0.535, 'Air navigation beacons, roadside information'], [0.535, 1.705, 'AM broadcast'],
      [1.705, 1.8, 'Fixed / mobile'], [1.8, 2, '160 m amateur'], [2, 2.3, 'Marine / utility'], [2.3, 2.495, '120 m broadcast'],
      [2.495, 2.505, 'Time signal (WWV)'], [2.505, 3.2, 'Aviation / utility'], [3.2, 3.4, '90 m broadcast'], [3.4, 3.5, 'Aviation'],
      [3.5, 4, '80 m amateur'], [4, 4.438, 'Marine'], [4.438, 4.75, 'Aviation / utility'], [4.75, 4.995, '60 m broadcast'],
      [4.995, 5.005, 'Time signal (WWV)'], [5.005, 5.06, '60 m broadcast'], [5.06, 5.33, 'Utility'], [5.33, 5.407, '60 m amateur'],
      [5.407, 5.45, 'Utility'], [5.45, 5.73, 'Aviation'], [5.73, 5.9, 'Utility'], [5.9, 6.2, '49 m broadcast'], [6.2, 6.525, 'Marine'], [6.525, 6.765, 'Aviation'],
      [6.765, 7, 'Utility'], [7, 7.3, '40 m amateur'], [7.3, 7.45, '41 m broadcast'], [7.45, 8.195, 'Utility'], [8.195, 8.815, 'Marine'],
      [8.815, 9.04, 'Aviation'], [9.04, 9.4, 'Utility'], [9.4, 9.9, '31 m broadcast'], [9.9, 9.995, 'Utility'], [9.995, 10.005, 'Time signal (WWV)'],
      [10.005, 10.1, 'Aviation'], [10.1, 10.15, '30 m amateur'], [10.15, 11.175, 'Utility'], [11.175, 11.4, 'Aviation'], [11.4, 11.6, 'Utility'],
      [11.6, 12.1, '25 m broadcast'], [12.1, 12.23, 'Utility'], [12.23, 13.2, 'Marine'], [13.2, 13.36, 'Aviation'], [13.36, 13.57, 'Utility, 13.56 MHz tags and chargers'],
      [13.57, 13.87, '22 m broadcast'], [13.87, 14, 'Utility'], [14, 14.35, '20 m amateur'], [14.35, 14.99, 'Utility'], [14.99, 15.01, 'Time signal (WWV)'],
      [15.01, 15.1, 'Aviation'], [15.1, 15.8, '19 m broadcast'], [15.8, 16.36, 'Utility'], [16.36, 17.41, 'Marine'], [17.41, 17.48, 'Utility'],
      [17.48, 17.9, '16 m broadcast'], [17.9, 18.03, 'Aviation'], [18.03, 18.068, 'Utility'], [18.068, 18.168, '17 m amateur'], [18.168, 18.78, 'Utility'], [18.78, 18.9, 'Marine'],
      [18.9, 19.02, '15 m broadcast'], [19.02, 19.68, 'Utility'], [19.68, 19.8, 'Marine'], [19.8, 19.99, 'Utility'], [19.99, 20.01, 'Time signal (WWV)'], [20.01, 21, 'Utility'],
      [21, 21.45, '15 m amateur'], [21.45, 21.85, '13 m broadcast'], [21.85, 21.924, 'Utility'], [21.924, 22, 'Aviation'], [22, 22.855, 'Marine'], [22.855, 24.89, 'Utility'],
      [24.89, 24.99, '12 m amateur'], [24.99, 25.01, 'Time signal (WWV)'], [25.01, 25.67, 'Utility'], [25.67, 26.1, '11 m broadcast'], [26.1, 26.96, 'Utility'], [26.96, 27.41, 'Citizens band (CB)'],
      [27.41, 28, 'Utility'], [28, 29.7, '10 m amateur'], [29.7, 50, 'Low band: public safety, business, military'],
      [50, 54, '6 m amateur'], [54, 64, 'TV channels 2–3']],
    opps: [
      {id: 'hfair', title: 'Ocean flights and military air', freq: '8.815–9.04, 10.005–10.1 and 11.175–11.4 MHz', on: [[8.815, 9.04], [10.005, 10.1], [11.175, 11.4]], verdict: 'go', label: 'Good candidate',
       range: [8.815, 11.4], shows: 'Airliner position reports over the ocean, and US Air Force messages on 8.992 and 11.175 MHz.',
       needs: 'USB, here in Explore.', caveats: 'Brief: a sweep often misses them.', effort: ''},
      {id: 'fax', title: 'Weather charts by radio', freq: '8.195–8.815 MHz', verdict: 'check', label: 'Needs a decoder',
       range: [8.195, 8.815], shows: 'Weather charts for ships from Point Reyes on 8.682 MHz (also 4.346, 12.786, 17.151, 22.527).', needs: 'A radiofax decoder.',
       caveats: 'Sent on a timetable, and proposed to end in late 2026.', effort: 'effort: medium'},
      {id: 'navtex', title: 'Beacons and maritime safety', freq: '0.19–0.53 MHz', verdict: 'check', label: 'Best at night',
       range: [0.19, 0.53], shows: 'Airport beacons in Morse, and NAVTEX warnings on 518 kHz.',
       needs: 'CW for the beacons; a decoder for NAVTEX.', caveats: 'Household noise is strongest here.', effort: 'effort: low'},
      {id: 'cb', title: 'Citizens band', freq: '26.965–27.405 MHz', verdict: 'check', label: 'Local chatter',
       range: [26.96, 27.41], shows: 'Truckers and hobbyists; channel 19 is 27.185 MHz.', needs: 'AM, here in Explore.', caveats: 'Quiet unless someone is near.', effort: ''},
      {id: 'six', title: '6 m amateur', freq: '50–54 MHz', verdict: 'check', label: 'Occasional openings',
       range: [50, 54], shows: 'FT8 on 50.313 MHz and voice above 50.125, mostly in summer.', needs: '—', caveats: 'Silent most days.', effort: ''},
      {id: 'cordless', title: 'Cordless phones (old) and baby monitors', freq: '43.7–50 MHz', verdict: 'legal', label: 'Activity only',
       range: [43.7, 50], shows: 'Only that a signal is there.', needs: '—',
       caveats: 'Listening to phone calls is illegal (ECPA, 18 U.S.C. 2511).', effort: ''},
      {id: 'have', title: 'Already in other tabs', freq: '0.53–54 MHz', verdict: 'no', label: 'Covered',
       range: [0.53, 54], shows: 'Broadcast, SSB, FT8, FT4, WSPR, CW, SSTV and Public safety.',
       needs: '—', caveats: '—', effort: ''},
    ]},
  vhf: {lo: 64, hi: 200, name: 'VHF',
    note: 'Much of this range is in other tabs. Household noise is strong here.',
    bands: [
      [64, 72, 'TV channels 3–4'], [72, 76, 'Radio control, paging, 75 MHz beacons'], [76, 88, 'TV channels 5–6'],
      [88, 108, 'FM broadcast'], [108, 118, 'Air navigation (VOR, ILS)'], [118, 137, 'Airband voice'],
      [137, 138, 'Weather and data satellites'], [138, 144, 'Federal / military'], [144, 148, '2 m amateur'],
      [148, 150.8, 'Federal / military'], [150.8, 156.2475, 'Public safety, business'], [156.2475, 157.45, 'Marine'],
      [157.45, 161.575, 'Public safety, business, railroad'], [161.575, 162.0375, 'Marine, AIS ships'], [162.0375, 162.375, 'Federal'],
      [162.375, 162.575, 'NOAA weather radio'], [162.575, 174, 'Federal agencies'], [174, 200, 'TV channels 7–11']],
    opps: [
      {id: 'ham2', title: '2 m amateur voice', freq: '144–148 MHz', verdict: 'go', label: 'Good candidate',
       range: [144, 148],
       shows: 'Repeater conversations and nets.',
       needs: 'FM, here in Explore; recording needs a new window.', caveats: 'Busiest in the evening.', effort: 'effort: low'},
      {id: 'fed', title: 'Federal agencies', freq: '162.6–174 MHz', verdict: 'check', label: 'See what\'s clear',
       range: [162.6, 174],
       shows: 'Parks, forests and wildfire support on FM.',
       needs: 'FM, here in Explore; recording needs a new window.', caveats: 'Much is digital, some encrypted.', effort: 'effort: low'},
      {id: 'mil', title: 'Military and federal', freq: '138–144 MHz', verdict: 'check', label: 'Probably quiet',
       range: [138, 144], shows: 'Base operations and air-to-air voice.',
       needs: 'AM or FM, here in Explore; recording needs a new window.', caveats: 'Occasional, partly digital or encrypted.', effort: 'effort: low'},
      {id: 'nav', title: 'Air navigation beacons', freq: '108–118 MHz', verdict: 'check', label: 'Steady test signals',
       range: [108, 118], shows: 'Always-on beacons (VOR, ILS), good for comparing antennas.',
       needs: 'AM, to hear the Morse identifier.', caveats: 'Little voice.', effort: ''},
      {id: 'meteor', title: 'Weather satellite images', freq: '137–138 MHz', verdict: 'check', label: 'Only during passes',
       range: [137, 138], shows: 'Pictures from the Meteor-M satellites.',
       needs: 'An outdoor antenna with a view of the sky, and an LRPT decoder.', caveats: 'Passes last about 10 minutes, a few times a day.', effort: 'effort: medium'},
      {id: 'paging', title: 'Pagers', freq: '152–152.9 MHz', verdict: 'legal', label: 'Activity only',
       range: [152, 152.9], shows: 'How busy the channels are; more at 157.74, 158.10 and 158.70 MHz.', needs: '—', caveats: PRIVATE, effort: ''},
      {id: 'have', title: 'Already in other tabs', freq: '88–108, 118–137 and 150.8–162.55 MHz', on: [[88, 108], [118, 137], [150.8, 162.575]], verdict: 'no', label: 'Covered',
       range: [88, 162.55], shows: 'Broadcast, Airband, Public safety and Maritime.', needs: '—', caveats: '—', effort: ''},
      {id: 'tv', title: 'TV channels 3–11', freq: '64–72, 76–88 and 174–200 MHz', on: [[64, 72], [76, 88], [174, 200]], verdict: 'no', label: 'In the TV tab',
       range: [174, 200], shows: '—', needs: '—',
       caveats: 'Find and play stations on the TV tab.', effort: ''},
    ]},
  lband: {lo: 1000, hi: 1700, name: 'L-band',
    note: 'Mostly satellites and aircraft: expect little without a dedicated antenna.',
    bands: [
  [960, 1029, 'Aeronautical (DME / TACAN)'], [1029, 1031, 'Transponder interrogation (1030)'],
  [1031, 1089, 'Aeronautical (DME / TACAN)'], [1089, 1091, 'ADS-B / transponder replies (1090)'],
  [1091, 1164, 'Aeronautical (DME / TACAN)'], [1164, 1215, 'Aeronautical (DME) / GNSS L5'], [1215, 1240, 'GNSS L2 (GPS 1227.6) / radar'], [1240, 1300, '23 cm amateur / radar'],
  [1300, 1390, 'Long-range radar'], [1390, 1400, 'Fixed / medical telemetry'], [1400, 1427, 'Radio astronomy (hydrogen 1420.4)'],
  [1427, 1435, 'Medical telemetry / fixed'], [1435, 1525, 'Aeronautical telemetry (flight test)'],
  [1525, 1559, 'Satellite downlink (Inmarsat)'], [1559, 1610, 'GNSS (GPS L1 1575.42, GLONASS)'],
  [1610, 1626.5, 'Satellite phones (Iridium, Globalstar up)'], [1626.5, 1660.5, 'Satellite uplink (Inmarsat)'],
  [1660.5, 1670, 'Radio astronomy / radiosondes'], [1670, 1675, 'Wireless data'], [1675, 1695, 'Weather satellites (GOES), radiosondes'],
    [1695, 1700, 'Mobile phones: AWS-3 uplink']],
    opps: [
  {id: 'adsb', title: 'Aircraft positions (ADS-B)', freq: '1090 MHz', verdict: 'check', label: 'Most likely here',
   range: [1089, 1091],
   shows: 'Live aircraft on the Airband map.',
   needs: 'The B210 tuned within about 24 MHz of 1090.',
   caveats: 'Very short bursts: a quick look can miss them.',
   effort: ''},
  {id: 'ham23', title: '23 cm amateur', freq: '1240–1300 MHz', verdict: 'check', label: 'Probably quiet',
   range: [1240, 1300],
   shows: 'FM repeaters, most near 1282–1294 MHz.',
   needs: 'FM, here in Explore; recording needs a new window.', caveats: 'Few stations use it.',
   effort: 'effort: low'},
  {id: 'inmarsat', title: 'Inmarsat safety broadcasts', freq: '1525–1559 MHz', verdict: 'check', label: 'Needs a pointed antenna',
   range: [1525, 1559],
   shows: 'Maritime weather, navigation warnings and distress relays.',
   needs: 'A patch antenna aimed at the satellite, and an STD-C decoder.',
   caveats: 'Too weak for this antenna.',
   effort: 'effort: medium'},
  {id: 'iridium', title: 'Iridium satellite phones', freq: '1617.8–1626.5 MHz', verdict: 'legal', label: 'Activity only',
   range: [1617.775, 1626.5],
   shows: 'How busy the band is as satellites pass.',
   needs: '—',
   caveats: 'Private traffic: decoding it is illegal (ECPA, 18 U.S.C. 2511).',
   effort: ''},
  {id: 'gnss', title: 'GPS and other GNSS', freq: '1559–1610 MHz', verdict: 'no', label: 'Below the noise',
   range: [1559, 1610],
   shows: '—', needs: '—', caveats: 'Below the noise by design: a sweep can\'t show it.', effort: ''},
  {id: 'hline', title: 'Hydrogen line (radio astronomy)', freq: '1420.4 MHz', verdict: 'no', label: 'Needs a dish',
   range: [1400, 1427],
   shows: 'The Milky Way\'s neutral hydrogen.', needs: 'A dish, a low-noise amplifier and long averaging.',
   caveats: 'Far too faint for this setup.', effort: ''},
  {id: 'goes', title: 'Weather satellite images (GOES)', freq: '1686.6–1694.1 MHz', verdict: 'no', label: 'Needs a dish',
   range: [1675, 1695],
   shows: 'Images of the Americas every 15 minutes.', needs: 'A ~1 m dish, a filtered amplifier and an HRIT decoder.',
   caveats: 'Not receivable with this antenna.', effort: ''},
    ]},
  sband: {lo: 1700, hi: 2700, name: 'S-band',
    note: 'Nearly all phones, Wi-Fi and Bluetooth: encrypted, so only activity shows.',
    bands: [
      [1700, 1710, 'Weather satellites / mobile phones: AWS-3 uplink'], [1710, 1780, 'Mobile phones: AWS uplink'], [1780, 1850, 'Federal'],
      [1850, 1920, 'Mobile phones: PCS uplink'], [1920, 1930, 'Cordless phones (DECT)'], [1930, 2000, 'Mobile phones: PCS towers'],
      [2000, 2025, 'Mobile (AWS-4)'], [2025, 2110, 'TV news links / space operations'], [2110, 2200, 'Mobile phones: AWS towers'],
      [2200, 2300, 'Space and flight telemetry'], [2300, 2305, '13 cm amateur'], [2305, 2320, 'Wireless (WCS)'],
      [2320, 2345, 'Satellite radio (SiriusXM)'], [2345, 2360, 'Wireless (WCS)'], [2360, 2390, 'Flight test telemetry'],
      [2390, 2400, '13 cm amateur'], [2400, 2483.5, 'Wi-Fi, Bluetooth, microwave ovens'], [2483.5, 2496, 'Satellite phones (Globalstar)'],
      [2496, 2690, 'Mobile phones: 2.5 GHz 5G'], [2690, 2700, 'Radio astronomy']],
    opps: [
      {id: 'wifi24', wifi: true, title: '2.4 GHz Wi-Fi and Bluetooth', freq: '2400–2483.5 MHz', verdict: 'go', label: 'Useful at home',
       range: [2400, 2483.5], shows: 'Which part of the band is quiet (channel 1 is 2412, 6 is 2437, 11 is 2462 MHz).',
       needs: 'A 6-second look; compare the peaks.', caveats: 'Networks\' content is private.', effort: ''},
      {id: 'pcs', title: 'Mobile phone towers (PCS)', freq: '1930–2000 MHz', verdict: 'legal', label: 'Activity only',
       range: [1930, 2000], shows: 'Which blocks nearby towers use.', needs: '—', caveats: PRIVATE, effort: ''},
      {id: 'aws', title: 'Mobile phone towers (AWS)', freq: '2110–2200 MHz', verdict: 'legal', label: 'Activity only',
       range: [2110, 2200], shows: 'Which blocks nearby towers use.', needs: '—', caveats: PRIVATE, effort: ''},
      {id: 'n41', title: '2.5 GHz 5G', freq: '2496–2690 MHz', verdict: 'legal', label: 'Activity only',
       range: [2496, 2690], shows: 'Whether a tower nearby uses it.', needs: '—', caveats: PRIVATE, effort: ''},
      {id: 'sxm', title: 'Satellite radio', freq: '2320–2345 MHz', verdict: 'no', label: 'Subscription only',
       range: [2320, 2345], shows: '—', needs: '—', caveats: 'Encrypted for subscribers.', effort: ''},
      {id: 'space', title: 'Spacecraft and flight tests', freq: '2200–2300 MHz', verdict: 'no', label: 'Needs a dish',
       range: [2200, 2300], shows: '—', needs: '—', caveats: 'Too faint for a whip.', effort: ''},
    ]},
  cband: {lo: 2700, hi: 6000, name: 'C-band',
    note: 'Only strong signals nearby show, and there is nothing to listen to.',
    bands: [
      [2700, 2900, 'Airport and weather radar'], [2900, 3100, 'Ship and weather radar'], [3100, 3450, 'Military radar'],
      [3450, 3550, '5G (3.45 GHz)'], [3550, 3700, 'Shared 4G / 5G (CBRS)'], [3700, 3980, '5G (C-band)'], [3980, 4000, 'Guard band'],
      [4000, 4200, 'Satellite TV and data downlink'], [4200, 4400, 'Aircraft radio altimeters'], [4400, 4940, 'Federal / military'],
      [4940, 4990, 'Public-safety broadband'], [4990, 5000, 'Radio astronomy'], [5000, 5150, 'Aviation'],
      [5150, 5250, 'Wi-Fi channels 36–48'], [5250, 5350, 'Wi-Fi channels 52–64'], [5350, 5470, 'Radar'],
      [5470, 5725, 'Wi-Fi channels 100–144 / weather radar'], [5725, 5850, 'Wi-Fi channels 149–165, drones'],
      [5850, 5895, 'Wi-Fi channels 169–177'], [5895, 5925, 'Vehicle safety radio'], [5925, 6000, 'Microwave links, 6 GHz Wi-Fi']],
    opps: [
      {id: 'wifi5', wifi: true, title: '5 GHz Wi-Fi', freq: '5150–5895 MHz', verdict: 'go', label: 'Useful at home',
       on: [[5150, 5350], [5470, 5895]], shows: 'Which channels are in use nearby.',
       needs: 'A 6-second look; compare the peaks.', caveats: 'Networks\' content is private.', effort: ''},
      {id: 'radar', title: 'Airport and weather radar', freq: '2700–3000 MHz', verdict: 'check', label: 'Try a 6 s look',
       range: [2700, 3000], shows: 'A pulse each time a beam sweeps past, about every 5 s.',
       needs: '—', caveats: 'Shows in the peak line only.', effort: ''},
      {id: 'alt', title: 'Aircraft radio altimeters', freq: '4200–4400 MHz', verdict: 'check', label: 'Unlikely',
       range: [4200, 4400], shows: 'A faint sweep when an aircraft is low overhead.', needs: 'A home under an approach path.',
       caveats: 'Weak, and points at the ground.', effort: ''},
      {id: 'cb5g', title: '5G and shared mobile', freq: '3450–3980 MHz', verdict: 'legal', label: 'Activity only',
       range: [3450, 3980], shows: 'Whether a tower nearby uses it.', needs: '—', caveats: PRIVATE, effort: ''},
      {id: 'sat', title: 'Satellite downlink', freq: '4000–4200 MHz', verdict: 'no', label: 'Needs a dish',
       range: [4000, 4200], shows: '—', needs: '—', caveats: 'Far below the noise with a whip.', effort: ''},
    ]},
};

// Band plan (US / Bay Area), for labels
const UHF_BANDS = [
  [200, 216, 'VHF TV ch 11–13'], [216, 220, 'AMTS / data'], [220, 222, 'Business radio'], [222, 225, '1.25 m amateur'],
  [225, 328.6, 'Military UHF air, SATCOM'], [328.6, 335.4, 'Air navigation (ILS glide slope)'], [335.4, 400, 'Military UHF air, SATCOM'], [400, 406, 'Radiosondes'], [406, 406.1, '406 MHz beacons'], [406.1, 420, 'Federal land mobile'],
  [420, 433, '70 cm amateur'], [433, 435, '70 cm amateur, 433.92 sensors'], [435, 450, '70 cm amateur'], [450, 462.5375, 'UHF business / public safety'],
  [462.5375, 462.7375, 'Family radios (FRS, GMRS)'], [462.7375, 467.5375, 'UHF business / public safety'],
  [467.5375, 467.7375, 'Family radios (FRS, GMRS)'], [467.7375, 470, 'UHF business / public safety'],
  [470, 512, 'UHF T-band, TV ch 14–20'], [512, 608, 'UHF TV ch 21–36'], [608, 614, 'Radio astronomy, medical telemetry'], [614, 698, '600 MHz mobile'], [698, 758, '700 MHz LTE'],
  [758, 769, 'FirstNet LTE'], [769, 775, '700 MHz public safety'], [775, 806, '700 MHz LTE up / public safety'],
  [806, 824, '800 MHz trunking (mobile)'], [824, 849, 'Cellular uplink'], [849, 851, 'Air-ground phones'], [851, 869, '800 MHz trunking'],
  [869, 894, 'Cellular 850'], [894, 896, 'Air-ground phones'], [896, 902, 'Broadband / 900 MHz radios'], [902, 928, '33 cm ISM'], [928, 929, 'Data'], [929, 932, 'Paging'],
  [932, 935, 'Fixed links'], [935, 941, 'Broadband / 900 MHz radios'], [941, 960, 'Fixed links'], [960, 1000, 'Aeronautical (DME)']];

// What each band would give as a tab. verdict: as above; on: where it is, MHz; measured: on 8 Nov 2026, with an
// earlier receiver.
const UHF_OPPS = [
  {id: 'p25', on: [[769, 775]], title: '700 MHz public safety (P25 trunked)', freq: '769–775 MHz', verdict: 'go', label: 'On the P25 700 MHz tab',
   measured: ['772.30 MHz always on at +26 dB (control channel); 773.18, 772.60 and 774.40 MHz busy 70–85% of the time.'],
   shows: 'Live audio, transcripts and incidents.',
   needs: '—',
   caveats: 'Many police talkgroups are encrypted; fire, EMS and public works are often clear.',
   effort: ''},
  {id: 'uhf', on: [[450, 470], [482, 494]], title: 'UHF business and public safety', freq: '450–470 MHz (and 482–494)', verdict: 'go', label: 'On the UHF voice tab',
   measured: ['At least 8 channels active 10–23% of the time, up to +20 dB; T-band 483.31 and 490.21 MHz come and go.'],
   shows: 'Business, schools, transit and some public safety.',
   needs: '—',
   caveats: 'The tab covers 450–470 MHz. NXDN and encrypted calls can\'t be heard.',
   effort: ''},
  {id: 'sonde', on: [[400, 406]], title: 'Weather balloons (radiosondes)', freq: '400–406 MHz', verdict: 'check', label: 'Check at 4 pm',
   measured: ['Nothing on the air at the time.'],
   shows: 'A balloon\'s track, temperature, humidity and wind.',
   needs: 'A Vaisala RS41 decoder.',
   caveats: 'Oakland launches around 4 am and 4 pm (5 in summer); each sends for about two hours.',
   effort: 'effort: medium'},
  {id: 'adsb', title: 'Aircraft positions (ADS-B)', freq: '1090 MHz', verdict: 'check', label: 'See L-band',
   measured: ['Outside that survey; see L-band.'],
   shows: 'Live aircraft on the Airband map.',
   needs: 'The B210 tuned within about 24 MHz of 1090.',
   caveats: 'Distant aircraft are out of reach at ground level.',
   effort: ''},
  {id: 'pager', on: [[929, 932]], title: 'Pagers', freq: '929–932 MHz', verdict: 'legal', label: 'Not allowed to decode',
   measured: ['929.61 MHz on about a third of the time at +23 dB; 929.93 and 931.73 MHz active too.'],
   shows: 'How busy each channel is.',
   needs: '—',
   caveats: 'Decoding pager messages is illegal (ECPA, 18 U.S.C. 2511), and they often carry medical details.',
   effort: ''},
  {id: 'ism', on: [[433, 435], [902, 928]], title: 'Sensors on 433 / 915 MHz', freq: '433.92, 902–928 MHz', verdict: 'no', label: 'Too little here',
   measured: ['Two short bursts near 905.2 MHz in 20 s; none on 433 MHz.'],
   shows: 'Weather stations, tire pressure and doorbell sensors.',
   needs: 'rtl_433.', caveats: 'Little to show from here.', effort: 'effort: low'},
  {id: 'trunk800', on: [[851, 869]], title: '800 MHz trunked radio', freq: '851–869 MHz', verdict: 'no', label: 'Nothing heard',
   measured: ['Nothing in 20 s.'], shows: '—',
   needs: '—', caveats: 'The trunked system heard here is on 700 MHz.', effort: ''},
  {id: 'mil', on: [[225, 328.6], [335.4, 400]], title: 'Military air', freq: '225–400 MHz', verdict: 'no', label: 'Needs a long test',
   measured: ['No traffic in 3 s per window.'],
   shows: 'Aircraft and bases (Travis, Moffett).', needs: 'AM and a long listen.',
   caveats: 'Occasional.', effort: ''},
  {id: 'ham70', on: [[420, 450]], title: '70 cm amateur repeaters', freq: '420–450 MHz', verdict: 'no', label: 'Too little',
   measured: ['One short burst at 442.89 MHz'], shows: 'Repeater conversations.', needs: 'FM, here in Explore.',
   caveats: 'Busier in the evening.', effort: ''},
  {id: 'tv', on: [[470, 608], [617, 758], [869, 894]], title: 'TV and mobile phone signals', freq: '470–608, 617–758 and 869–894 MHz', verdict: 'no', label: 'Not for listening',
   measured: ['TV on channels 12, 19, 20, 28, 29, 30 and 35; mobile at 617 and 734–756 MHz.'],
   shows: '—', needs: '—', caveats: 'TV plays on the TV tab; mobile phones are private.', effort: ''},
];

// Wi-Fi channels (US), [MHz of the middle, number, main]. main: the 20 MHz ones that don't overlap; the rest of 2.4 GHz does.
const WIFI_CH = [...Array.from({length: 11}, (_, i) => [2412 + 5 * i, i + 1, i % 5 === 0]),
  ...[[36, 64], [100, 144], [149, 177]].flatMap(([a, b]) => Array.from({length: (b - a) / 4 + 1}, (_, i) => [5000 + 5 * (a + 4 * i), a + 4 * i, true]))];

// ------------------------------------------------------------------ what a survey found
const SURVEY_SIG_DB = 8;                                 // a cell whose peak stands this far above the floor: a signal
// {av, mx}: dB above the floor per cell of `step` MHz from `lo`; pf (B210, since Dec 2026): where in its cell each peak
// was, kHz. hf: 5 kHz cells centred on their frequency, else 100 kHz from it. last: the survey they came from.
// -> [{mhz, width (kHz), max, avg, exact, kind: signal | spur}]
function surveySignals({av, mx, pf, lo, step, hf, last}) {
  const N = mx.length, out = [], mid = hf ? 0 : 0.5;
  const at = (i) => (pf && pf[i] != null ? lo + i * step + pf[i] / 1000 : lo + (i + mid) * step);
  // The B210 makes weak spikes of its own (up to about 13 dB) within 1 MHz of wherever its tuner stops: the middle of each
  // window of the last sweep (sdrapp/jobs.py survey: 48 MHz wide, or the range rounded up to 8 MHz).
  // A part surveyed again later (last.parts, newest last) had its own.
  const nearStop = (mhz) => {
    if (!last) return false;
    const part = (last.parts || []).filter((p) => mhz >= p.seen_mhz[0] && mhz < p.seen_mhz[1]).pop();
    const [a, b] = (part || last).range_mhz, use = Math.min(48, Math.ceil((b - a) / 8 - 1e-6) * 8);
    return mhz > a && mhz < b && Math.abs((mhz - a) % use - use / 2) <= 1.05;
  };
  // HF stations sit side by side: a run of cells above the floor is split where the peak line dips 6 dB between two tops.
  const split = (i, j) => {
    const runs = [];
    let from = i, top = i, low = i, falling = false;
    for (let k = i; k <= j; k++) {
      if (falling) {
        if (mx[k] < mx[low]) low = k;
        else if (mx[k] - mx[low] >= 6) { runs.push([from, low, top]); from = low + 1; top = k; falling = false; }
      } else if (mx[k] > mx[top]) top = k;
      else if (mx[top] - mx[k] >= 6) { falling = true; low = k; }
    }
    runs.push([from, j, top]);
    return runs;
  };
  const avg = (i, j) => Math.max(...av.slice(i, j + 1).filter((v) => v != null));
  for (let i = 0; i < N; i++) {
    if (mx[i] == null || mx[i] < SURVEY_SIG_DB) continue;
    let j = i, best = i;
    while (j + 1 < N && mx[j + 1] != null && mx[j + 1] >= SURVEY_SIG_DB) { j++; if (mx[j] > mx[best]) best = j; }
    if (hf) {
      for (const [a, b, k] of split(i, j)) out.push({mhz: at(k), width: (b - a + 1) * 5, max: mx[k], avg: avg(a, b), exact: false, kind: 'signal'});
    } else {
      const peak = at(best), ownClock = Math.abs(peak - Math.round(peak / 40) * 40) <= 0.1      // the B210's 40 MHz
        || (mx[best] < 16 && nearStop(peak));
      out.push({mhz: peak, width: (j - i + 1) * 100, max: mx[best], avg: avg(i, j), exact: !!(pf && pf[best] != null), kind: ownClock ? 'spur' : 'signal'});
    }
    i = j;
  }
  return out;
}
