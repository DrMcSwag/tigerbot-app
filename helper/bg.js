// TigerBot Helper: on a 15-minute beat (for watches), and within a minute of a "Check now" in the app, reads the tee sheets that hide
// from cloud servers, in this PC's own Chrome, and hands the readings to the TigerBot engine, which sends the alerts.
// It never books, never logs in, and never tries to get past a robot check: if one appears it stops and asks you.
import { nowCT, jobsFor, askFromTitle, isChallenge, parseTenfore, parseEzlinks } from './lib.js';

const DEF = { repo: 'DrMcSwag/tigerbot-app', raw: 'https://raw.githubusercontent.com', api: 'https://api.github.com', every: 15, tok: '' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cfg = async () => ({ ...DEF, ...(await chrome.storage.local.get(['tok', 'repo', 'raw', 'api', 'every'])) });
const setStatus = (s) => chrome.storage.local.set({ status: { ...s, at: nowCT() } });

// When Claude updates the files in this folder, pick them up without anyone clicking Reload.
const RUNNING = chrome.runtime.getManifest().version;
async function selfUpdate() {
  try { const m = await (await fetch(chrome.runtime.getURL('manifest.json') + '?t=' + Date.now(), { cache: 'no-store' })).json(); if (m.version && m.version !== RUNNING) { await setStatus({ state: 'working', note: `Updating helper ${RUNNING} → ${m.version}…` }); chrome.runtime.reload(); return true; } } catch {}
  return false;
}
chrome.alarms.get('tick', async (a) => { if (!a) arm((await cfg()).every); });
chrome.alarms.get('ask', (a) => { if (!a) armAsk(); });

function arm(every) { chrome.alarms.create('tick', { periodInMinutes: Math.max(5, +every || 15), delayInMinutes: 0.5 }); }
function armAsk() { chrome.alarms.create('ask', { periodInMinutes: 0.5, delayInMinutes: 0.5 }); } // looks for a "Check now" request twice a minute
chrome.runtime.onInstalled.addListener(async (d) => { arm((await cfg()).every); armAsk(); if (d.reason === 'install') chrome.runtime.openOptionsPage(); });
chrome.runtime.onStartup.addListener(async () => { arm((await cfg()).every); armAsk(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'tick') tick(); else if (a.name === 'ask') askPoll(); });
chrome.runtime.onMessage.addListener((m, _s, reply) => { if (m === 'tick-now') { tick(true).then(() => reply('done')); return true; } });
chrome.notifications.onClicked.addListener(async (id) => { const { needUrl } = await chrome.storage.local.get('needUrl'); if (id === 'needs-you' && needUrl) chrome.tabs.create({ url: needUrl, active: true }); chrome.notifications.clear(id); });

async function getJson(c, file) {
  const r = await fetch(`${c.raw}/${c.repo}/main/${file}?t=${Date.now()}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`could not load ${file} (${r.status})`);
  return r.json();
}

// One quiet window for the whole round; closed when the round ends.
let win = null;
async function load(url) {
  if (!win) { win = await chrome.windows.create({ url, state: 'minimized' }); }
  else await chrome.tabs.update(win.tabs[0].id, { url });
  const tabId = win.tabs[0].id;
  for (let i = 0; i < 40; i++) { await sleep(500); const t = await chrome.tabs.get(tabId).catch(() => null); if (!t) throw new Error('tab closed'); if (t.status === 'complete') break; }
  return tabId;
}
const run = async (tabId, func, args = []) => (await chrome.scripting.executeScript({ target: { tabId }, func, args }))[0]?.result;
const peek = (tabId) => run(tabId, () => ({ title: document.title, text: document.body ? document.body.innerText.slice(0, 30000) : '' }));

// Wait for a robot check to pass by itself (some do, for a normal browser). Never touch it.
async function settle(tabId, done, tries = 24) {
  let p = { title: '', text: '' };
  for (let i = 0; i < tries; i++) {
    await sleep(1000);
    p = (await peek(tabId).catch(() => null)) || p;
    if (!isChallenge(p.title, p.text) && done(p)) return { ...p, ok: true };
  }
  return { ...p, ok: false };
}

// A robot check that did not clear by itself: bring the small helper window up where the person can see it and wait for the check to be
// passed, for at most 2 minutes in a round. TigerBot never touches the check; it only looks to see whether the page has moved on.
// The window is tucked away again as soon as the check is gone or the 2 minutes are up, and closed at the end of the round.
const SHOW_MS = 120000;
let showLeft = 0;
async function askPerson(tabId) {
  if (showLeft <= 3000 || !win) return null;
  await chrome.windows.update(win.id, { state: 'normal', focused: true, left: 24, top: 24, width: 520, height: 700 }).catch(() => {});
  const t0 = Date.now(); let p = null, clear = false;
  while (Date.now() - t0 < showLeft) {
    await sleep(2000);
    p = (await peek(tabId).catch(() => null)) || p;
    if (p && !isChallenge(p.title, p.text) && (p.text || '').trim().length > 40) { clear = true; break; }
  }
  showLeft -= Date.now() - t0;
  await chrome.windows.update(win.id, { state: 'minimized' }).catch(() => {}); // passed or not, it never stays up
  return clear ? p : null;
}

async function readTenfore(src, date) {
  const tabId = await load(`${src.url}?date=${date}&players=1`);
  // The page shows a "call for availability" placeholder while it loads. Wait for the same reading several seconds running before trusting it.
  let p = { title: '', text: '' }, r = parseTenfore('', date), last = '', steady = 0;
  for (let i = 0; i < 35; i++) {
    await sleep(1000);
    p = (await peek(tabId).catch(() => null)) || p;
    if (isChallenge(p.title, p.text)) { if (i >= 20) break; steady = 0; continue; }
    r = parseTenfore(p.text, date);
    const sig = `${r.slots.length}|${r.none}|${r.shownDate}`;
    steady = r.known && !r.loading && sig === last ? steady + 1 : 0; last = sig;
    if (r.failed && !r.slots.length && i >= 12) break;
    if (r.slots.length ? steady >= 2 : (steady >= 4 && i >= 12)) break; // times: 2 matching reads; "no times": 4 matching reads and 12+ seconds
  }
  if (isChallenge(p.title, p.text)) return { status: 'needs-you', detail: 'robot check', sample: `${p.title} / ${p.text}` };
  if (r.wrongDate) return { status: 'error', detail: `page showed ${r.shownDate}`, sample: p.text };
  if (r.failed && !r.slots.length) return { status: 'error', detail: 'the course site failed to load its tee times', sample: p.text };
  return r.known && !r.loading ? { status: 'ok', slots: r.slots, sample: p.text } : { status: 'error', detail: 'tee sheet did not load', sample: p.text };
}

async function readEzlinks(src, date) {
  let r = await readEzlinksOnce(src, date);
  if (r.status === 'error') { await sleep(2000); r = await readEzlinksOnce(src, date); } // a slow page gets one more try
  return r;
}
async function readEzlinksOnce(src, date) {
  const tabId = await load(`${src.base}/index.html#/search`);
  // Ready = the search has finished its first load: the date line is up and the count or the rows are in (not just the page frame).
  const ready = (x) => { const q = parseEzlinks(x.text, date); return !!q.shownDate && (q.listed != null || q.slots.length > 0); };
  let first = await settle(tabId, ready, 20);
  if (isChallenge(first.title, first.text) && (await askPerson(tabId))) first = await settle(tabId, ready, 20);
  if (isChallenge(first.title, first.text)) return { status: 'needs-you', detail: 'robot check', sample: `${first.title} / ${first.text}` };
  // Pick the date the way a visitor does: open the page's calendar and click the day. (Typing into the box does not move this page.)
  const [y, m, d] = date.split('-').map(Number);
  let picked = 'same';
  if (parseEzlinks(first.text, date).shownDate !== date) picked = await run(tabId, async (y, m, d) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    // The page builds its calendar a moment after the date box appears: wait for the box and its calendar button.
    let box = null, trig = null;
    for (let i = 0; i < 40 && !trig; i++) {
      const ins = ['mobilePickerDate', 'pickerDate'].map((id) => document.getElementById(id)).filter(Boolean);
      box = ins.find((e) => e.offsetParent !== null) || ins[0] || document.querySelector('input.hasDatepicker');
      trig = box && box.parentElement && box.parentElement.querySelector('.ui-datepicker-trigger');
      if (!trig) await wait(300);
    }
    if (!box) return 'no-box';
    const cal = () => document.getElementById('ui-datepicker-div');
    const drawn = () => !!cal() && !!cal().querySelector('td');
    const waitDrawn = async () => { for (let i = 0; i < 8 && !drawn(); i++) await wait(250); return drawn(); };
    // One click on the calendar button opens it (a second click would close it again). If that does nothing, try the box itself.
    if (!drawn()) { if (trig) trig.click(); else box.click(); await waitDrawn(); }
    if (!drawn()) { box.focus(); box.dispatchEvent(new Event('focus')); box.click(); await waitDrawn(); }
    if (!drawn()) return trig ? 'no-calendar' : 'no-button';
    const monthOf = (el) => (el.tagName === 'SELECT' ? +el.value : new Date(`${el.textContent.trim()} 1, 2000`).getMonth());
    for (let i = 0; i < 3; i++) {
      const ms = cal().querySelector('.ui-datepicker-month'), ys = cal().querySelector('.ui-datepicker-year');
      if (!ms || !ys) return 'no-picker';
      if (monthOf(ms) === m - 1 && +(ys.value || ys.textContent) === y) break;
      const next = cal().querySelector('.ui-datepicker-next:not(.ui-state-disabled)');
      if (!next) return 'not-open'; // the calendar will not go that far ahead
      next.click(); await wait(400);
    }
    const cells = [...cal().querySelectorAll('td')].filter((td) => !/other-month/.test(td.className) && td.textContent.trim() === String(d));
    const cell = cells.find((td) => td.getAttribute('data-handler') === 'selectDay' && !/unselectable|disabled/.test(td.className));
    if (!cell) return cells.length ? 'not-open' : 'no-day';
    (cell.querySelector('a') || cell).click();
    return 'picked';
  }, [y, m, d]).catch((e) => `failed: ${String(e && e.message || e).slice(0, 40)}`);
  if (picked === 'not-open') return { status: 'ok', slots: [], detail: 'the course has not opened this date for booking yet' };
  const sheet = (x) => !/Please Wait/i.test(x.text) && parseEzlinks(x.text, date).known;
  let p = await settle(tabId, sheet, 18);
  if (isChallenge(p.title, p.text) && (await askPerson(tabId))) p = await settle(tabId, sheet, 18);
  if (isChallenge(p.title, p.text)) return { status: 'needs-you', detail: 'robot check', sample: `${p.title} / ${p.text}` };
  const r = parseEzlinks(p.text, date);
  if (r.wrongDate || !r.known) {
    // Could not get the page onto the asked date: note how its date controls are built (names of boxes and buttons, no personal data) for troubleshooting.
    const dbg = await run(tabId, () => {
      const d = (e) => ({ t: e.tagName, id: e.id, n: e.name, c: String(e.className).slice(0, 70), ph: e.placeholder, ty: e.type, v: String(e.value ?? '').slice(0, 20), ng: e.getAttribute('ng-model') || e.getAttribute('data-ng-model') || '', ro: e.readOnly, vis: e.offsetParent !== null });
      const x = (e) => ({ t: e.tagName, id: e.id, c: String(e.className).slice(0, 80), a: [...e.attributes].map((q) => q.name).filter((q) => /ng-|date|picker/i.test(q)).join(' ').slice(0, 80), x: (e.innerText || '').replace(/\s+/g, ' ').slice(0, 40) });
      return JSON.stringify({ url: location.href, inputs: [...document.querySelectorAll('input,select')].slice(0, 40).map(d),
        dateish: [...document.querySelectorAll('[class*=date i],[id*=date i],[class*=calendar i],[class*=picker i],[ng-click*=date i],[ng-click*=day i]')].slice(0, 30).map(x),
        head: document.body.innerText.replace(/\s+/g, ' ').slice(0, 700) }).slice(0, 9000);
    }).catch(() => '');
    if (r.wrongDate) return { status: 'error', detail: `page showed ${r.shownDate} (date pick: ${picked})`, sample: p.text, dbg };
    return { status: 'error', detail: 'tee sheet did not load', sample: p.text, dbg };
  }
  if (r.failed && !r.slots.length) return { status: 'error', detail: 'the course site failed to load its tee times', sample: p.text };
  // The page shows a first batch of rows and adds the rest as a visitor scrolls down. Scroll to the end until it stops growing.
  let best = r;
  for (let i = 0; i < 8 && best.listed != null && best.slots.length < best.listed; i++) {
    await run(tabId, () => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      for (const e of document.querySelectorAll('div,section,main,ul')) if (e.scrollHeight > e.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(e).overflowY)) e.scrollTop = e.scrollHeight;
    }).catch(() => {});
    await sleep(1300);
    const q = await peek(tabId).catch(() => null); if (!q) break;
    const r2 = parseEzlinks(q.text, date);
    if (r2.known && r2.slots.length > best.slots.length) { best = r2; p = q; }
  }
  // If the page says it lists more times than were read, say so rather than pass a short list off as complete.
  let dbg = '';
  if (best.listed != null && best.listed !== best.slots.length) dbg = await run(tabId, () => JSON.stringify({
    buttons: [...document.querySelectorAll('button,a,[role=button]')].map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 28)).filter((x) => x && !/^VIEW$/i.test(x)).slice(0, 50),
    scrollers: [...document.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(e).overflowY)).slice(0, 8).map((e) => ({ t: e.tagName, id: e.id, c: String(e.className).slice(0, 60), h: e.clientHeight, sh: e.scrollHeight })),
    page: { h: innerHeight, sh: document.documentElement.scrollHeight, vis: document.visibilityState },
    tail: document.body.innerText.replace(/\s+/g, ' ').slice(-500) }).slice(0, 6000)).catch(() => '');
  return { status: 'ok', slots: best.slots, sample: p.text, dbg, detail: best.listed != null && best.listed !== best.slots.length ? `read ${best.slots.length} of ${best.listed} listed` : '' };
}

const ghHeaders = (c) => ({ Authorization: `Bearer ${c.tok}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' });
async function send(c, results, dbg = '') {
  const res = await fetch(`${c.api}/repos/${c.repo}/actions/workflows/home-report.yml/dispatches`, { method: 'POST', headers: ghHeaders(c),
    body: JSON.stringify({ ref: 'main', inputs: { report: JSON.stringify({ v: 1, hv: RUNNING, results, ...(dbg ? { dbg } : {}) }) } }) });
  if (res.status === 204) await chrome.storage.local.set({ lastSent: Date.now() });
  return res;
}

// Read a list of tee sheets, one after another, and send the readings to TigerBot.
async function round(c, jobs, { manual = false, why = '' } = {}) {
  await setStatus({ state: 'working', note: `Reading ${jobs.length} tee sheet${jobs.length > 1 ? 's' : ''}${why}…`, rows: (await chrome.storage.local.get('status')).status?.rows || [] });
  const results = []; const rows = []; const stopped = new Set(); let dbgNote = '';
  showLeft = SHOW_MS; // the helper window may sit on screen for a robot check for at most this long in one round
  for (const { course, date } of jobs) {
    const src = course.sources[0]; let r;
    if (stopped.has(course.id)) r = { status: 'needs-you', detail: 'robot check' }; // one check per site per round is enough
    else try { r = src.platform === 'tenfore' ? await readTenfore(src, date) : await readEzlinks(src, date); } catch (e) { r = { status: 'error', detail: String(e.message || e).slice(0, 80) }; }
    if (r.status === 'needs-you') stopped.add(course.id);
    if (r.dbg && !dbgNote) dbgNote = `${course.id} ${date}: ${r.dbg}`;
    // For a robot check, add a few words of what the page said (letters only: no ids or addresses) so the stop can be understood from afar.
    const said = r.status === 'needs-you' && r.sample ? ` (page said: ${String(r.sample).replace(/[^A-Za-z .,/'-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90)})` : '';
    results.push({ id: course.id, date, status: r.status, detail: (r.detail || '') + said, slots: r.slots || [] });
    rows.push({ name: course.name, date, status: r.status, n: (r.slots || []).length, detail: r.detail || '', url: src.book || src.url || src.base,
      sample: (r.slots || []).length ? '' : String(r.sample || '').replace(/\s+/g, ' ').slice(0, 220) }); // what the page said, for troubleshooting
    await sleep(manual || why ? 1500 : 4000); // unhurried, like a person paging through dates
  }
  if (win) { await chrome.windows.remove(win.id).catch(() => {}); win = null; }
  const res = await send(c, results, dbgNote);
  const sent = res.status === 204;
  await setStatus({ state: sent ? 'ok' : 'send-failed', note: sent ? `Sent ${results.filter((r) => r.status === 'ok').length} of ${results.length} readings to TigerBot${why}.` : `TigerBot did not accept the report (${res.status}). Check the key.`, rows });
  // Robot check: ask the person, at most once every 2 hours.
  const need = rows.find((r) => r.status === 'needs-you');
  const { lastAsk = 0 } = await chrome.storage.local.get('lastAsk');
  if (need && (manual || Date.now() - lastAsk > 2 * 3600e3)) {
    await chrome.storage.local.set({ lastAsk: Date.now(), needUrl: need.url });
    chrome.notifications.create('needs-you', { type: 'basic', iconUrl: 'icon-128.png', title: `TigerBot: ${need.name} needs you`, message: 'The site wants to check you are a person. A small TigerBot window comes up for 2 minutes each round: pass the check there and TigerBot reads the times. (Clicking here just opens the site.)', priority: 2, requireInteraction: true });
  }
}

let busy = false;
async function tick(manual = false) {
  if (busy) return; busy = true;
  if (await selfUpdate()) return;
  const c = await cfg();
  try {
    if (!c.tok) { await setStatus({ state: 'needs-key', note: 'Paste your TigerBot key to start.' }); return; }
    const [watches, courseDoc] = await Promise.all([getJson(c, 'watches.json'), getJson(c, 'courses.json')]);
    const jobs = jobsFor(watches, courseDoc.courses);
    if (!jobs.length) {
      await setStatus({ state: 'idle', note: 'No live watch includes Memorial Park, Sharpstown or Highland Pines right now. Still ready for "Check now" from the app.', rows: [] });
      // Nothing to read: about once an hour, tell TigerBot this PC is on, so the app knows it can ask.
      const { lastSent = 0 } = await chrome.storage.local.get('lastSent');
      if (Date.now() - lastSent > 55 * 60000) await send(c, []);
      return;
    }
    await round(c, jobs, { manual });
  } catch (e) {
    await setStatus({ state: 'error', note: String(e.message || e).slice(0, 160) });
  } finally {
    if (win) { await chrome.windows.remove(win.id).catch(() => {}); win = null; }
    busy = false;
  }
}

// "Check now" from the app: look for a fresh request (twice a minute), read just what it asks for, send it straight back.
async function askPoll() {
  if (busy) return;
  if (await selfUpdate()) return;
  const c = await cfg(); if (!c.tok) return;
  let runs;
  try { const r = await fetch(`${c.api}/repos/${c.repo}/actions/workflows/spot.yml/runs?per_page=8&event=workflow_dispatch`, { headers: ghHeaders(c), cache: 'no-store' }); if (!r.ok) return; runs = (await r.json()).workflow_runs || []; } catch { return; }
  const { asked = [] } = await chrome.storage.local.get('asked');
  const fresh = runs.filter((x) => Date.now() - Date.parse(x.created_at) < 4 * 60000 && !asked.includes(x.id) && / · pc:[a-z0-9,-]+\s*$/.test(x.display_title || ''));
  if (!fresh.length || busy) return;
  busy = true;
  try {
    await chrome.storage.local.set({ asked: [...asked, ...fresh.map((x) => x.id)].slice(-40) });
    const courseDoc = await getJson(c, 'courses.json'); const jobs = new Map();
    for (const x of fresh) for (const j of askFromTitle(x.display_title, courseDoc.courses)) jobs.set(`${j.course.id}|${j.date}`, j);
    if (jobs.size) await round(c, [...jobs.values()].slice(0, 6), { why: ' for a Check now' });
  } catch (e) {
    await setStatus({ state: 'error', note: String(e.message || e).slice(0, 160) });
  } finally {
    if (win) { await chrome.windows.remove(win.id).catch(() => {}); win = null; }
    busy = false;
  }
}
