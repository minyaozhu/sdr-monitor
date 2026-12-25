// SPDX-License-Identifier: GPL-3.0-or-later
// Plays the TV's live picture (HLS from sdrapp/tv.py; hls.js, or natively in Safari) in a <video>, for the TV tab and Explore.
//   const p = TvPlayer(video, say, onSound);  p.attach(); p.detach();        say(text): a line for the page to show
// Load after audiofocus.js: with its sound on it is a page that plays, and falls silent when another one does. onSound(): it is
// about to be heard (the page stops its own other sound).
'use strict';
function TvPlayer(video, say, onSound) {
  const SRC = '/api/tv/live/live.m3u8', LIB = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.13/hls.min.js';
  let hls = null, playing = false, loading = null;
  const lib = () => window.Hls ? Promise.resolve() : (loading ||= new Promise((ok) => { const s = document.createElement('script'); s.src = LIB; s.onload = ok; s.onerror = () => { loading = null; s.remove(); ok(); }; document.head.append(s); }));
  async function attach() {
    if (playing) return;
    playing = true; await lib(); if (!playing || hls) return;                 // stopped meanwhile
    if (window.Hls && Hls.isSupported()) {
      hls = new Hls({liveSyncDurationCount: 3, manifestLoadingMaxRetry: 30, manifestLoadingRetryDelay: 1000});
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
    if (hls) { hls.destroy(); hls = null; }
    if (playing) { video.removeAttribute('src'); video.load(); }
    playing = false; sound();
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
  // mute(): the page plays something else; the focus is that one's by then, not ours to release
  return {attach, detach, mute() { if (heard) { heard = false; video.muted = true; } }};
}
