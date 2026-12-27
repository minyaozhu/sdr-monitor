// SPDX-License-Identifier: GPL-3.0-or-later
// One page plays audio at a time. A page that starts playing calls audioFocus.claim(stop); every other sdrapp
// page (tab frames and separate browser tabs alike: same origin, one BroadcastChannel) that is playing then
// runs its own stop. A page that stops by itself calls audioFocus.release().
// Also what phones need: sound allowed from the tap itself, and heard with an iPhone's silent switch on.
'use strict';
(function () {
  const bc = 'BroadcastChannel' in window ? new BroadcastChannel('sdrapp-audio') : null;
  const me = Math.random().toString(36).slice(2);
  let stopper = null;
  // An iPhone mutes a page's sound in silent mode unless the page says it is playing something, as a video would.
  // Only while playing: it stops the phone's other music.
  const session = (type) => { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (e) { /* not this browser */ } };
  // Phones let sound start only inside a tap, and the pages start theirs once the radio has tuned, which is too late. So on a
  // touch screen a tap makes the page's sound output ready, and the page's own "new AudioContext()" gets that one.
  const Real = window.AudioContext;
  if (Real && matchMedia('(any-pointer: coarse)').matches) {
    let ctx = null;
    const ready = () => { if (!ctx) ctx = new Real(); if (ctx.state !== 'running') ctx.resume().catch(() => {}); return ctx; };
    window.AudioContext = function (options) { return options ? new Real(options) : ready(); };
    window.AudioContext.prototype = Real.prototype;
    for (const type of ['touchend', 'click', 'keydown']) addEventListener(type, ready, {capture: true, passive: true});   // also after a phone call
  }
  window.audioFocus = {
    claim(stop) {
      stopper = stop; session('playback');
      if (bc) bc.postMessage({playing: me});
    },
    release() { stopper = null; session('auto'); },
  };
  if (bc) bc.onmessage = (e) => {
    if (e.data && e.data.playing && e.data.playing !== me && stopper) {
      const s = stopper; stopper = null; session('auto');
      try { s(); } catch (err) { /* the page is going away */ }
    }
  };
})();
