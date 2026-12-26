// SPDX-License-Identifier: GPL-3.0-or-later
// Maritime (marine.html): what safety.js needs to run it. The channel names, in place of bayps.js, and the ships from AIS
// (/api/marine/vessels) on its map and in the list beside the transcript, in place of the incidents. Load before safety.js.
'use strict';
const CH = (n, use) => [n, use];
const MARINE_CH = {156250000: CH('5A'), 156300000: CH('6', 'safety'), 156350000: CH('7A'), 156400000: CH('8'), 156450000: CH('9', 'calling'), 156500000: CH('10'),
  156550000: CH('11'), 156600000: CH('12', 'VTS San Francisco'), 156650000: CH('13', 'bridge to bridge'), 156700000: CH('14', 'VTS San Francisco'),
  156800000: CH('16', 'distress, calling'), 156900000: CH('18A'), 156950000: CH('19A'), 157000000: CH('20A'), 157050000: CH('21A', 'Coast Guard'),
  157100000: CH('22A', 'Coast Guard'), 157150000: CH('23A', 'Coast Guard'), 157200000: CH('24'), 157425000: CH('88A')};
const NOAA = {162400000: 'WX2', 162425000: 'WX4', 162450000: 'WX5', 162475000: 'WX3', 162500000: 'WX6', 162525000: 'WX7', 162550000: 'WX1'};
const PS_CHANNELS = {...Object.fromEntries(Object.entries(MARINE_CH).map(([f, [n, use]]) => [f, `ch ${n}${use ? ' ' + use : ''}`])),
  ...Object.fromEntries(Object.entries(NOAA).map(([f, n]) => [f, `${n} NOAA weather`]))};
const psKey = (hz) => { const k = String(Math.round(hz / 25e3) * 25e3); return PS_CHANNELS[k] && Math.abs(+k - hz) <= 3000 ? k : undefined; };
const psShort = (hz) => { const k = psKey(hz); return !k ? String(+(hz / 1e6).toFixed(4)) : NOAA[k] || `ch ${MARINE_CH[k][0]}`; };
const psLabel = (hz) => PS_CHANNELS[psKey(hz)] || '';
const psCodes = () => [], psActivity = () => null;          // police codes: not here

const SHIP = {cargo: ['#2A7DE1', 'Cargo'], tanker: ['#C0392B', 'Tanker'], passenger: ['#8E44AD', 'Passenger / ferry'], tug: ['#E67E22', 'Tug / towing'],
  'high speed': ['#B7791F', 'High speed'], fishing: ['#16A085', 'Fishing'], pleasure: ['#E91E63', 'Pleasure / sailing'],
  special: ['#5D6D7E', 'Pilot, rescue, police, military'], other: ['#7F8C8D', 'Other / unknown']};
// Called once by safety.js, whose $, S, map, esc and hms it uses. Returns {draw, poll, clear}
function shipMap() {
  const STALE = 900, layer = L.layerGroup().addTo(map), kind = (v) => SHIP[v.category] || SHIP.other, name = (v) => v.shipname || `MMSI ${v.mmsi}`;
  let all = [], sel = null, drawn = '';
  const knots = (v) => (v.speed != null && v.speed < 102 ? v.speed : null);                              // 102.3 = not available
  const way = (v) => [v.heading, v.course].find((h) => h != null && h >= 0 && h < 360) ?? null;           // 511 and 360 = not available
  const ago = (s) => (s < 90 ? `${Math.max(0, Math.round(s))} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${(s / 3600).toFixed(1)} h ago`);
  const now = () => (S.live && S.follow ? Date.now() / 1000 : S.cursor ?? Date.now() / 1000);
  // The ships as they stood at the timeline's cursor
  function shown() {
    const t = now(), kept = all.filter((v) => !window.statsReset || statsReset.keep(v.last));
    if (S.follow) return kept;
    return kept.filter((v) => v.first <= t).map((v) => {
      if (v.last <= t) return v;
      const track = (v.track || []).filter((p) => p[0] <= t), p = track[track.length - 1];
      return {...v, track, last: p ? p[0] : v.first, pos_t: p && p[0], lat: p ? p[1] : null, lon: p ? p[2] : null, speed: null, heading: null, course: null};
    });
  }
  const says = (v) => [kind(v)[1], knots(v) != null ? `${knots(v).toFixed(1)} kn` : '', way(v) != null ? `${Math.round(way(v))}°` : '', v.destination ? `to ${v.destination}` : '', v.status_text || ''].filter(Boolean).join(' · ');
  function icon(v, on) {
    const c = kind(v)[0], h = way(v), shape = h == null || !(knots(v) >= 0.5) ? `<circle r="5" fill="${c}" stroke="#fff" stroke-width="1.5"/>`
      : `<path d="M0,-10 L5,-2 L5,8 L-5,8 L-5,-2 Z" fill="${c}" stroke="#fff" stroke-width="1.2" transform="rotate(${Math.round(h)})"/>`;
    return L.divIcon({className: 'ship', iconSize: [24, 24], iconAnchor: [12, 12], html: `<svg width="24" height="24" viewBox="-12 -12 24 24">${on ? '<circle r="11" fill="none" stroke="var(--accent)" stroke-width="2"/>' : ''}${shape}</svg>${v.shipname && (map.getZoom() >= 12 || on) ? `<span>${esc(v.shipname)}</span>` : ''}`});
  }
  function draw(force) {
    const xs = shown().sort((a, b) => b.last - a.last), t = now(), old = (v) => t - (v.pos_t || v.last) > STALE;
    const key = JSON.stringify([sel, map.getZoom() >= 12, Math.floor(t / 15), xs.map((v) => [v.mmsi, v.last, v.lat, v.lon, v.speed])]);
    if (key === drawn && force !== true) return;            // nothing moved: a tooltip being read stays
    drawn = key; layer.clearLayers();
    for (const v of xs) {
      if (v.lat == null) continue;
      const on = v.mmsi === sel, dim = old(v);
      if (v.track && v.track.length > 1) L.polyline(v.track.map((p) => [p[1], p[2]]), {color: kind(v)[0], weight: on ? 3 : 1.5, opacity: dim ? 0.25 : 0.6, interactive: false}).addTo(layer);
      L.marker([v.lat, v.lon], {icon: icon(v, on), opacity: dim ? 0.45 : 1, zIndexOffset: on ? 1000 : 0, alt: name(v)})
        .bindTooltip(`<b>${esc(name(v))}</b><br>${esc(says(v))}<br>heard ${ago(t - v.last)}`, {className: 'pin-tip', direction: 'top', offset: [0, -10]}).on('click', () => pick(v.mmsi, false)).addTo(layer);
    }
    const ais = S.status.ais || {}, placed = xs.filter((v) => v.lat != null).length;
    $('mapStatus').textContent = xs.length ? `${placed} of ${xs.length} on the map` : ais.error ? 'AIS decoder missing' : S.live && ais.running && !ais.messages ? 'No ships heard yet' : '';
    setHTML($('incLegend'), Object.entries(SHIP).filter(([k]) => xs.some((v) => (SHIP[v.category] ? v.category : 'other') === k)).map(([, [c, n]]) => `<span><i style="background:${c}"></i>${esc(n)}</span>`).join(''));
    $('incCount').textContent = xs.length || '';
    setHTML($('incs'), xs.slice(0, 80).map((v) => `<li data-mmsi="${v.mmsi}" class="${old(v) ? 'closed' : 'open'}"><span class="num muted">${hms(v.last).slice(0, 5)}</span><span class="a"><i class="dot" style="background:${kind(v)[0]}"></i>${esc(name(v))}</span>
      <span class="muted">${ago(t - v.last)}</span><span class="w muted">${esc(says(v))}${v.lat == null ? ' · no position yet' : ''}</span></li>`).join('')
      || '<li class="muted" style="display:block;cursor:default">No ships heard in this session. They need a clear line of sight to the antenna.</li>');
    const v = sel != null && xs.find((x) => x.mmsi === sel);
    $('incBox').hidden = !v; $('incList').hidden = !!v; if (!v) return;
    setHTML($('incHead'), `<b><i class="dot" style="background:${kind(v)[0]}"></i>${esc(name(v))}</b><span class="muted">heard ${ago(t - v.last)}</span>`);
    const rows = [['Type', (v.shiptype_text || '').replace(/ - all ships of this type/i, '') || kind(v)[1]], ['Speed', knots(v) != null && `${knots(v).toFixed(1)} kn`], ['Heading', way(v) != null && `${Math.round(way(v))}°`],
      ['Status', v.status_text], ['Destination', v.destination], ['Length', v.to_bow != null && v.to_stern != null && v.to_bow + v.to_stern > 0 && `${v.to_bow + v.to_stern} m`], ['Position', v.lat != null ? `${v.lat.toFixed(4)}, ${v.lon.toFixed(4)}` : 'not sent yet'],
      ['Call sign', v.callsign], ['MMSI', v.mmsi], ['IMO', v.imo], ['First heard', hms(v.first)], ['AIS messages', v.messages]];
    setHTML($('ship'), rows.filter(([, x]) => x).map(([k, x]) => `<dt>${k}</dt><dd>${esc(x)}</dd>`).join(''));
  }
  function pick(mmsi, pan) {
    sel = mmsi; draw(true);
    const v = shown().find((x) => x.mmsi === mmsi); if (pan && v && v.lat != null) map.setView([v.lat, v.lon], Math.max(map.getZoom(), 13));
  }
  async function poll() {
    if (!S.session) return;
    try { const s = S.session, r = await api(`/api/marine/vessels?session=${s}`); if (s === S.session) { all = r.vessels || []; draw(); } } catch (e) { $('mapStatus').textContent = 'ships: ' + e.message; }
  }
  $('incs').addEventListener('click', (e) => { const li = e.target.closest('li[data-mmsi]'); if (li) pick(+li.dataset.mmsi, true); });
  $('incClose').addEventListener('click', () => { sel = null; draw(true); });
  map.on('zoomend', draw);
  return {draw, poll, clear: () => { all = []; sel = null; draw(true); }};
}
