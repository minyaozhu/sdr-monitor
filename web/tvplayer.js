// SPDX-License-Identifier: GPL-3.0-or-later
// Plays the TV's live picture (HLS from sdrapp/tv.py; hls.js, or natively in Safari) in a <video>, for the TV tab and Explore.
//   const p = TvPlayer(video, say, onSound);  p.attach(); p.detach();        say(text): a line for the page to show
//   p.captions(onChange) -> {on, shown, all, set(label or null)}: the station's captions, 'CC1' (its main ones) to 'CC4'
// Load after audiofocus.js: with its sound on it is a page that plays, and falls silent when another one does. onSound(): it is
// about to be heard (the page stops its own other sound).
'use strict';
function TvPlayer(video, say, onSound) {
  const SRC = '/api/tv/live/live.m3u8', LIB = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.13/hls.min.js';
  let hls = null, playing = false, loading = null;
  let settling = 0;                                                            // hls.js, coming and going, hides the captions itself
  const seen = new Set();                                                     // the captions this program has sent
  const lib = () => window.Hls ? Promise.resolve() : (loading ||= new Promise((ok) => { const s = document.createElement('script'); s.src = LIB; s.onload = ok; s.onerror = () => { loading = null; s.remove(); ok(); }; document.head.append(s); }));
  async function attach() {
    if (playing) return;
    playing = true; settling = Date.now() + 2000; await lib(); if (!playing || hls) return;                 // stopped meanwhile
    if (window.Hls && Hls.isSupported()) {
      // A text track can't be taken away again, and hls.js 1.5 doesn't find its own from last time: the menu would grow
      const Timeline = class extends Hls.DefaultConfig.timelineController { getExistingTrack(label) { return [...video.textTracks].find((t) => t.label === label && t.kind === 'captions') || null; } };
      hls = new Hls({timelineController: Timeline, liveSyncDurationCount: 3, manifestLoadingMaxRetry: 30, manifestLoadingRetryDelay: 1000,
        captionsTextTrack1Label: 'CC1', captionsTextTrack2Label: 'CC2', captionsTextTrack3Label: 'CC3', captionsTextTrack4Label: 'CC4'});
      hls.loadSource(SRC); hls.attachMedia(video);
      hls.on(Hls.Events.ERROR, (_, d) => {
        if (!d.fatal || !hls) return;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad(); else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) video.src = SRC;
    else { say('This browser cannot play HLS video.'); return; }
    play();
  }
  // The browser may refuse to start with sound (no click on this page yet): start muted rather than not at all.
  function play() {
    video.play().catch((e) => {
      if (video.muted || e.name === 'AbortError') return;
      video.muted = true;
      video.play().then(() => say('Playing muted: the browser wanted a click first. Unmute with the speaker button.')).catch(() => {});
    });
  }
  function detach() {
    settling = Date.now() + 2000;
    if (hls) { hls.destroy(); hls = null; }
    if (playing) { video.removeAttribute('src'); video.load(); }
    playing = false; seen.clear(); sound();
  }
  let heard = false;
  function sound() {
    const on = playing && !video.paused && !video.muted; if (on === heard) return; heard = on;
    if (on) { if (onSound) onSound(); audioFocus.claim(() => { heard = false; video.muted = true; }); } else audioFocus.release();
  }
  for (const k of ['play', 'pause', 'volumechange']) video.addEventListener(k, sound);
  // A gap in the stream's timeline (a fade, a moment of lost data) leaves the player waiting at the hole for
  // ever: if the picture hasn't moved for 4 s while playing, jump to the live edge, and if that doesn't help,
  // load the stream again.
  let lastT = -1, stuckSince = 0, jumps = 0;
  setInterval(() => {
    if (!playing || video.paused) { stuckSince = 0; return; }
    const now = Date.now();
    if (video.currentTime !== lastT) { lastT = video.currentTime; stuckSince = 0; jumps = 0; return; }
    if (!stuckSince) { stuckSince = now; return; }
    if (now - stuckSince < 4000) return;
    stuckSince = now;
    const edge = hls && hls.liveSyncPosition;
    if (edge && jumps < 2 && edge > video.currentTime + 1) { jumps++; video.currentTime = edge; play(); }
    else { jumps = 0; detach(); attach(); }
  }, 1000);
  // Captions come inside the picture; hls.js makes a text track of each kind when its first line arrives. The browser's own
  // captions menu works on the same tracks: a choice made there counts too.
  function captions(onChange) {
    const cc = {on: false, pick: null, shown: null, all: [], set(label) { cc.on = !!label; if (label) cc.pick = label; apply(); }};
    const tracks = () => [...video.textTracks].filter((t) => /^CC[1-4]$/.test(t.label));
    function apply() {
      for (const t of tracks()) if (t.cues && t.cues.length) seen.add(t.label);
      cc.all = [...seen].sort(); cc.shown = !cc.on ? null : seen.has(cc.pick) ? cc.pick : cc.all[0] || null;
      for (const t of tracks()) { const m = t.label === cc.shown ? 'showing' : 'hidden'; if (t.mode !== m) t.mode = m; }
      onChange(cc);
    }
    video.textTracks.addEventListener('change', () => {
      if (Date.now() < settling) return;
      const s = tracks().find((t) => t.mode === 'showing'), now = s ? s.label : null;
      if (now !== cc.shown) { cc.on = !!now; if (now) { cc.pick = now; seen.add(now); } apply(); }
    });
    video.textTracks.addEventListener('addtrack', () => setTimeout(apply));
    setInterval(() => { if (playing) apply(); }, 1000);
    return cc;
  }
  // mute(): the page plays something else; the focus is that one's by then, not ours to release
  return {attach, detach, captions, mute() { if (heard) { heard = false; video.muted = true; } }};
}
