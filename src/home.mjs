// Takes a reading sent by the home PC helper (tee sheets that cloud servers cannot see) and alerts live watches on anything new.
//   REPORT='{"v":1,"results":[{"id":"memorial-park","date":"2026-12-05","status":"ok","slots":[[450,4,1,128.48,18]]}]}' node src/home.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCourses, liveWatches, qualify, dedupe, alertNew, sheetUrl } from './run.mjs';
import { expandDates, nowCT, todayCT } from './util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COURSES = JSON.parse(fs.readFileSync(path.join(ROOT, 'courses.json'), 'utf8')).courses;

export function parseReport(raw) {
  const j = JSON.parse(raw);
  if (!j || !Array.isArray(j.results) || j.results.length > 60) throw new Error('bad report');
  const out = [];
  for (const r of j.results) {
    const course = COURSES.find((c) => c.id === r.id && c.assist === 'nudge');
    if (!course || !/^\d{4}-\d{2}-\d{2}$/.test(r.date || '')) continue; // only courses the helper is meant to read
    const status = ['ok', 'needs-you', 'error'].includes(r.status) ? r.status : 'error';
    const slots = status === 'ok' && Array.isArray(r.slots) ? r.slots.slice(0, 200).map((x) => ({ min: +x[0], spots: x[1] == null ? null : +x[1], minPlayers: x[2] == null ? null : +x[2], price: x[3] == null ? null : +x[3], holes: x[4] == null ? null : +x[4] }))
      .filter((x) => Number.isInteger(x.min) && x.min >= 240 && x.min <= 1260) : [];
    out.push({ id: course.id, date: r.date, status, detail: String(r.detail || '').replace(/[^\w .,:()'/-]/g, '').slice(0, 120), slots: dedupe(slots) });
  }
  return out;
}

const KEEP_MS = 45 * 60000;
export async function handle(results, hv = '') {
  const now = nowCT(), atMs = Date.now();
  const stateDir = path.join(ROOT, 'state'); fs.mkdirSync(stateDir, { recursive: true });
  // The helper sends full rounds for watches, single readings for a "Check now", and an empty note when idle (so the app knows the PC is on).
  // Keep earlier readings this report did not replace, each with its own time, until they are 45 minutes old.
  let prev = null; try { prev = JSON.parse(fs.readFileSync(path.join(stateDir, 'home-snap.json'), 'utf8')); } catch {}
  const mine = new Set(results.map((r) => `${r.id}|${r.date}`));
  const kept = (prev?.results || []).map((r) => ({ ...r, at: r.at ?? prev.at, atMs: r.atMs ?? prev.atMs })).filter((r) => !mine.has(`${r.id}|${r.date}`) && atMs - r.atMs < KEEP_MS && r.date >= todayCT());
  const all = [...results.map((r) => ({ ...r, at: now, atMs })), ...kept].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  fs.writeFileSync(path.join(stateDir, 'home-snap.json'), JSON.stringify({ at: now, atMs, results: all }) + '\n');
  // Per course: ok if any date read fine; needs-you if a robot check stopped it.
  const courses = {};
  for (const r of all) {
    const c = (courses[r.id] ||= { status: r.status, detail: r.detail, at: r.at, atMs: r.atMs, dates: [] });
    c.dates.push(r.date);
    if (r.atMs > c.atMs) { c.at = r.at; c.atMs = r.atMs; }
    if (r.status === 'ok') { c.status = 'ok'; c.detail = ''; } else if (c.status !== 'ok' && r.status === 'needs-you') { c.status = 'needs-you'; c.detail = r.detail; }
  }
  fs.writeFileSync(path.join(stateDir, 'home-status.json'), JSON.stringify({ at: now, atMs, helper: hv, courses }, null, 1) + '\n');
  if (!results.length) { console.log('Home PC is on (no readings this time).'); return; }

  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'watches.json'), 'utf8'));
  for (const w of liveWatches(doc, now)) try {
    const ids = new Set(resolveCourses(w.courses).map((c) => c.id));
    const dates = expandDates(w.dates).filter((d) => d >= todayCT());
    const mine = results.filter((r) => ids.has(r.id) && dates.includes(r.date));
    if (!mine.length) continue;
    const q = { dates, start: w.start, end: w.end, players: Number(w.players) };
    const rs = mine.map((r) => { const course = COURSES.find((c) => c.id === r.id); return { course, date: r.date, status: r.status === 'ok' ? 'ok' : 'blocked', platform: 'home PC', detail: r.detail, bookUrl: sheetUrl(course), total: r.slots.length, hits: r.status === 'ok' ? qualify(course, r.slots.map((s) => ({ date: r.date, ...s })), q) : [] }; });
    for (const r of rs) console.log(`${r.course.name} ${r.date}: ${r.status} via home PC — ${r.total} slots, ${r.hits.length} in window`);
    await alertNew(w, rs, q, path.join(stateDir, `home-${w.id}.json`));
  } catch (e) { console.log(`[home ${w.id}] failed: ${e.message}`); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const results = parseReport(process.env.REPORT || '');
  console.log(`Home PC report: ${results.length} readings (${results.filter((r) => r.status === 'ok').length} ok, ${results.filter((r) => r.status === 'needs-you').length} need a person)`);
  let hv = ''; try { hv = String(JSON.parse(process.env.REPORT || '{}').hv || '').replace(/[^\d.]/g, '').slice(0, 12); } catch {}
  await handle(results, hv);
  // Troubleshooting note from the helper (how a page's date controls are built): keep the latest one, plain characters only.
  try { const dbg = String(JSON.parse(process.env.REPORT || '{}').dbg || '').replace(/[^\x20-\x7E]/g, ' ').slice(0, 9500); if (dbg) fs.writeFileSync(path.join(ROOT, 'state', 'home-debug.json'), JSON.stringify({ at: nowCT(), helper: hv, note: dbg }, null, 1) + '\n'); } catch {}
}
