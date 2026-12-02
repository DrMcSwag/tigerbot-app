const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const md = (d) => { const [, m, day] = d.split('-').map(Number); return `${m}/${day}`; };
async function draw() {
  $('#ver').textContent = 'v' + chrome.runtime.getManifest().version;
  const { tok, status } = await chrome.storage.local.get(['tok', 'status']);
  if (tok && !$('#tok').value) $('#tok').placeholder = 'Key saved ✓ (paste a new one to replace it)';
  const s = status || { state: 'starting', note: 'First check runs within a minute of saving your key.' };
  $('#state').textContent = s.at ? `· ${s.at.slice(5)} CT` : '';
  $('#note').innerHTML = `<span class="${s.state === 'ok' || s.state === 'idle' ? 'ok' : s.state === 'working' || s.state === 'starting' ? 'warn' : 'bad'}">${esc(s.note || s.state)}</span>`;
  $('#rows').innerHTML = (s.rows || []).map((r) => `<tr><td>${esc(r.name)} · ${md(r.date)}</td><td style="text-align:right">${
    r.status === 'ok' ? `<span class="ok">read · ${r.n} open time${r.n === 1 ? '' : 's'}</span>` :
    r.status === 'needs-you' ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">needs you: pass the robot check ↗</a>` :
    `<span class="bad">${esc(r.detail || 'could not read')}</span>`}${r.sample ? `<div class="mut" style="text-align:left">Page said: ${esc(r.sample)}</div>` : ''}</td></tr>`).join('');
}
$('#save').onclick = async () => {
  const raw = $('#tok').value.trim(); const m = raw.match(/k=([A-Za-z0-9_]+)/); const tok = m ? m[1] : raw;
  if (!/^github_pat_\w{20,}$/.test(tok)) { $('#saved').textContent = 'That does not look like a TigerBot key.'; return; }
  await chrome.storage.local.set({ tok }); $('#tok').value = ''; $('#saved').textContent = 'Saved. Checking…';
  chrome.runtime.sendMessage('tick-now', () => { $('#saved').textContent = 'Saved.'; draw(); });
};
$('#now').onclick = () => { $('#now').disabled = true; $('#now').textContent = 'Checking…'; chrome.runtime.sendMessage('tick-now', () => { $('#now').disabled = false; $('#now').textContent = 'Check now'; draw(); }); };
chrome.storage.onChanged.addListener(draw); draw();
// This page is read fresh from the folder each time it opens, so it can notice a newer helper on disk and load it.
(async () => { try {
  const m = await (await fetch(chrome.runtime.getURL('manifest.json') + '?t=' + Date.now(), { cache: 'no-store' })).json();
  const run = chrome.runtime.getManifest().version;
  if (m.version && m.version !== run) { $('#note').innerHTML = `<span class="warn">Updating helper ${esc(run)} → ${esc(m.version)}… open this again in a few seconds.</span>`; setTimeout(() => chrome.runtime.reload(), 1200); }
} catch {} })();
