// SPDX-License-Identifier: GPL-3.0-or-later
// The radio goes where you last clicked: Listen, or the page's spectrum tile (minispec.js), which also says where the B210 is
// when it isn't here. Its tuner stays put if it already covers this page, and what other tabs use stays on as far as it
// fits (sdrapp/ownership.py). Loading a page, reconnecting and stopping the sound never take it.
// Include with <script src="focus.js" data-focus="air|safety|hf|..."></script>, before minispec.js.
'use strict';
(function () {
  const want = window.focusWant || document.currentScript.dataset.focus;
  const page = location.pathname.split('/').pop().replace('.html', ''), me = {uhfvoice: 'uhf', ft4: 'ft8'}[page] || page;
  // -> '' or why not
  async function claim() {
    try {
      const r = await fetch('/api/voice/focus', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({focus: want, owner: me})});
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
      return '';
    } catch (e) { return e.message; } finally { window.dispatchEvent(new Event('receiver')); }
  }
  window.receiverFocus = {claim, want, me};
})();
