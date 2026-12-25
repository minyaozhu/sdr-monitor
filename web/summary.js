// SPDX-License-Identifier: GPL-3.0-or-later
// Situation summaries (sdrapp/summary.py): a local model reads the transcripts on request. md() is shared with p25.js, which
// adds a map; summaryPanel() is the plain panel. Needs the page's esc(), hms() and api().
'use strict';
function md(text) {                          // the little Markdown the model writes: ## headings, bullets, **bold**
  const inline = (x) => esc(x).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  const out = []; let list = false, table = false;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;                     // a blank line between bullets doesn't end the list
    const h = line.match(/^#{1,4}\s+(.*)/), li = line.match(/^(?:[-*•]|\d+\.)\s+(.*)/), row = /^\|.*\|$/.test(line);
    if (!li && list) { out.push('</ul>'); list = false; }
    if (!row && table) { out.push('</table>'); table = false; }
    if (row) {                               // a Markdown table: | a | b |, its |---| rule skipped
      const cells = line.slice(1, -1).split('|').map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      out.push((table ? '' : '<table>') + '<tr>' + cells.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>');
      table = true;
    } else if (h) out.push(`<h3>${inline(h[1])}</h3>`);
    else if (li) { if (!list) { out.push('<ul>'); list = true; } out.push(`<li>${inline(li[1])}</li>`); }
    else out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push('</ul>');
  if (table) out.push('</table>');
  return out.join('');
}
// url: the summary's API; session(): the one shown; hint: what the empty panel says. Returns {show}: call it when the session changes.
function summaryPanel({url, session, hint}) {
  const el = (id) => document.getElementById(id);
  let timer = null, shown;
  const q = () => `${url}?session=${encodeURIComponent(session())}`;
  function draw(st) {
    const {job, last, busy} = st;
    el('sumGo').disabled = busy; el('sumGo').textContent = busy ? 'Summarizing…' : 'Summarize';
    if (busy && !job) el('sumNote').textContent = 'Another summary is being written; this one can start after it.';
    else if (busy) el('sumNote').textContent = `${job.step} · ${job.calls} transmissions · ${Math.round(Date.now() / 1000 - job.started)} s`;
    else if (job && job.state === 'error') el('sumNote').textContent = 'Summary failed: ' + job.step;
    else el('sumNote').textContent = last ? (last.session ? `From session ${last.session}: ` : '')
      + `${last.span} · written ${new Date(last.made * 1000).toLocaleString()} in ${last.took_sec} s by ${last.model}` : hint;
    clearTimeout(timer);
    if (busy) timer = setTimeout(poll, 1500);
    const key = last ? `${last.session || ''}:${last.made}` : null;
    if (key !== shown) { el('sumText').innerHTML = last ? md(last.text) : ''; shown = key; }
  }
  async function poll() {
    const s = session();
    try { const st = await api(q()); if (s === session()) draw(st); }
    catch (e) { clearTimeout(timer); timer = setTimeout(poll, 5000); }      // sdrapp restarting
  }
  el('sumGo').addEventListener('click', async () => {
    el('sumGo').disabled = true;
    let failed = '';
    try {
      const r = await fetch(`${q()}&minutes=${el('sumSpan').value}`, {method: 'POST'});
      if (!r.ok) failed = (await r.json().catch(() => ({}))).detail || r.statusText;
    } catch (e) { failed = e.message; }
    await poll();
    if (failed) el('sumNote').textContent = 'Summary: ' + failed;
  });
  return {show: () => { shown = undefined; poll(); }};
}
