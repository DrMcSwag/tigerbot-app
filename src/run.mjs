// TigerBot engine. One code path for spot checks and watches.
//   node src/run.mjs --courses all --dates 2026-11-07..2026-11-08 --start 08:00 --end 09:00 --players 2
//   node src/run.mjs --watch            (runs every active watch in watches.json)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { adapters } from './adapters.mjs';
import { expandDates, hmToMin, minToLabel, minToHm, dow, todayCT, nowCT, addDays, diffMin, TZ } from './util.mjs';
import { sendAlert } from './notify.mjs';
import { open as unlock } from './secret.mjs';

// Alert routing for a watch or spot check: { to } when its locked details open, { locked: true } when they do not, {} for the owner default.
const route = (blob) => { if (!blob) return {}; const to = unlock(blob); return to?.t ? { to } : { locked: true }; };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'out');
const COURSES = JSON.parse(fs.readFileSync(path.join(ROOT, 'courses.json'), 'utf8')).courses;

function args() {
  const a = {}; const v = process.argv.slice(2);
  for (let i = 0; i < v.length; i++) if (v[i].startsWith('--')) { const k = v[i].slice(2); a[k] = v[i + 1] && !v[i + 1].startsWith('--') ? v[++i] : true; }
  return a;
}

export function resolveCourses(spec = 'all') {
  const s = String(spec).trim().toLowerCase();
  if (s === 'all' || s === '') return COURSES.filter((c) => c.status !== 'excluded');
  const picked = [];
  for (const tok of s.split(',').map((t) => t.trim()).filter(Boolean)) {
    if (tok === 'all') { picked.push(...COURSES.filter((c) => c.status !== 'excluded')); continue; }
    const byRegion = COURSES.filter((c) => c.region?.includes(tok) && c.status !== 'excluded');
    if (byRegion.length) { picked.push(...byRegion); continue; }
    const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
    const hit = COURSES.find((c) => c.id === tok || norm(c.name).includes(norm(tok)) || norm(c.id).includes(norm(tok)));
    if (hit) picked.push(hit); else console.log(`[warn] unknown course "${tok}"`);
  }
  return [...new Map(picked.map((c) => [c.id, c])).values()];
}

export const readJson = (rel) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); } catch { return null; } };
export const sheetUrl = (c) => c.sources?.[0]?.book || c.sources?.[0]?.url || null;
// Bot-walled courses: the cloud never tries to get past the wall. The home PC (real Chrome, TIGERBOT_CHANNEL set) still reads what it can.
const isNudge = (c) => c.assist === 'nudge' && !process.env.TIGERBOT_CHANNEL;

// The home PC helper reads the bot-walled courses from a normal browser. Use its reading when it is fresh (each reading carries its own time).
// (Spot checks only. For watches the home report itself sends the alerts, so they are not sent twice.)
let remoteSnap = null; // newest home-snap.json fetched from GitHub while a spot check waits on the home PC
export function fromHome(course, date, snap = remoteSnap || readJson('state/home-snap.json')) {
  const hit = snap && process.env.TIGERBOT_USE_HOME ? (snap.results || []).find((x) => x.id === course.id && x.date === date && Date.now() - (x.atMs ?? snap.atMs) < 30 * 60000) : null;
  const homeAt = hit ? (hit.atMs ?? snap.atMs) : 0;
  if (hit && hit.status === 'ok') return { status: 'ok', platform: 'home PC', slots: hit.slots.map((x) => ({ date, ...x })), bookUrl: sheetUrl(course), detail: `read by the home PC at ${(hit.at ?? snap.at).slice(11)}`, homeAt };
  return { status: 'nudge', slots: [], bookUrl: sheetUrl(course), homeAt,
    detail: !hit ? 'bot wall — tap to check' : hit.status === 'needs-you' ? 'robot check — needs a person at the home PC' : `home PC could not read it (${hit.detail || 'no detail'})` };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A spot check started from the app can name hidden courses it wants the home PC to read (TIGERBOT_HOME_ASK). The helper sees the request
// and sends a reading within a minute or two (up to ~4 if it shows a robot check to the person first); wait for it here, up to a limit, instead of answering "check it yourself".
async function waitForHome(results, q, t0) {
  const asked = new Set((process.env.TIGERBOT_HOME_ASK || '').split(',').map((x) => x.trim()).filter(Boolean));
  if (!asked.size) return;
  const since = t0 - 3 * 60000, deadline = t0 + Number(process.env.TIGERBOT_HOME_WAIT || 330) * 1000;
  // Asked courses want a reading from the last few minutes, so an older home reading counts as pending too (it is kept if no newer one arrives).
  const pending = () => results.filter((r) => asked.has(r.course.id) && (r.status === 'nudge' || r.platform === 'home PC') && (r.homeAt || 0) < since);
  if (!pending().length) return;
  const { execSync } = await import('node:child_process');
  console.log(`Asking the home PC for ${[...new Set(pending().map((r) => r.course.name))].join(', ')}…`);
  while (pending().length && Date.now() < deadline) {
    await sleep(8000);
    try { execSync('git fetch -q --depth=1 origin main', { cwd: ROOT, stdio: 'ignore', timeout: 30000 }); remoteSnap = JSON.parse(execSync('git show FETCH_HEAD:state/home-snap.json', { cwd: ROOT, timeout: 15000 }).toString()); } catch { continue; }
    for (const r of pending()) {
      const h = fromHome(r.course, r.date);
      if ((h.homeAt || 0) < since) continue;
      Object.assign(r, { status: h.status, platform: 'home PC', detail: h.detail, homeAt: h.homeAt, total: h.slots.length, hits: h.status === 'ok' ? qualify(r.course, h.slots, q) : [] });
      console.log(`${r.course.name} ${r.date}: ${r.status} via home PC — ${r.total} slots, ${r.hits.length} in window (${r.detail})`);
    }
  }
  for (const r of pending()) if (r.status === 'nudge') r.detail = 'home PC did not answer — tap to check';
}

async function checkCourseDate(ctx, course, date, players, debug, defaultWindow = null) {
  if (course.status === 'manual' || !course.sources.length) return { status: 'manual', slots: [], bookUrl: null, detail: course.notes || 'call' };
  // No point loading a tee sheet for a date the course has not opened yet.
  // (Repeating watches look 10 days ahead; courses with no known window are only checked 8 days out.)
  const win = course.windowDays ?? defaultWindow;
  if (win != null && date > addDays(todayCT(), win)) return { status: 'ok', slots: [], bookUrl: sheetUrl(course), detail: course.windowDays != null ? `not open yet (books ${win} days ahead)` : 'not open yet' };
  if (isNudge(course)) return fromHome(course, date);
  let best = null;
  for (const src of course.sources) {
    const fn = adapters[src.platform];
    if (!fn) continue;
    let r;
    try { r = await fn(ctx, src, date, players); } catch (e) { r = { status: 'error', slots: [], detail: e.message, raw: [] }; }
    r.platform = src.platform;
    if (debug) {
      fs.mkdirSync(path.join(OUT, 'debug'), { recursive: true });
      const base = path.join(OUT, 'debug', `${course.id}-${date}-${src.platform}`);
      fs.writeFileSync(`${base}.json`, JSON.stringify({ status: r.status, detail: r.detail, text: r.text, raw: r.raw }, null, 1).slice(0, 3_000_000));
      if (r.text) console.log(`  TEXT ${JSON.stringify(r.text.slice(0, 1800))}`);
      const cls = (r.raw || []).find((x) => x.url === 'booking-classes'); if (cls) console.log(`  CLASSES ${JSON.stringify(cls.body.classes)}`);
      if (r.screenshot) fs.writeFileSync(`${base}.png`, r.screenshot);
      console.log(`::group::DEBUG ${course.id} ${date} ${src.platform} -> ${r.status} | ${r.finalUrl || ''} | ${r.title || ''}`);
      for (const s of r.seen || []) console.log(`  JSON ${s.status} ${s.size}b ${s.url}\n     ${s.peek}`);
      const sample = (b) => { let hit; const walk = (x, d) => { if (hit || !x || d > 6 || typeof x !== 'object') return; for (const [k, v] of Object.entries(x)) { if (Array.isArray(v) && v.length && typeof v[0] === 'object' && /tee|time|slot|content|data/i.test(k)) { const { facility, ...rest } = v[0]; hit = { key: k, n: v.length, first: rest }; return; } walk(v, d + 1); } }; walk(b, 0); return hit || b; };
      for (const x of (r.raw || []).slice(0, 3)) console.log(`  MATCHED ${x.url.slice(0, 160)}\n     ${JSON.stringify(sample(x.body)).slice(0, 2500)}`);
      console.log('::endgroup::');
    }
    delete r.raw; delete r.screenshot; delete r.text; delete r.seen;
    r.slots = dedupe(r.slots);
    if (new Set(r.slots.map((x) => x.sub || '')).size <= 1) r.slots = r.slots.map((x) => ({ ...x, sub: null }));
    if (!best || (r.status === 'ok' && (best.status !== 'ok' || r.slots.length > best.slots.length))) best = r;
    if (r.status === 'ok' && r.slots.length) break;
  }
  return best || { status: 'error', slots: [], bookUrl: sheetUrl(course), detail: 'no reader for this booking site' };
}

// One entry per tee time: sites sometimes send the same time twice (9/18-hole rows, repeated responses).
export function dedupe(slots) {
  const m = new Map();
  for (const s of slots) {
    const k = `${s.min}|${s.sub || s.subId || ''}`; const o = m.get(k);
    if (!o || (s.spots ?? 0) > (o.spots ?? 0) || ((s.spots ?? 0) === (o.spots ?? 0) && s.holes === 18 && o.holes !== 18)) m.set(k, s);
  }
  return [...m.values()].sort((a, b) => a.min - b.min);
}

export function qualify(course, slots, { start, end, players }) {
  const lo = hmToMin(start), hi = hmToMin(end);
  const inWin = slots.filter((s) => s.min >= lo && s.min <= hi).sort((a, b) => a.min - b.min);
  if (players <= 4) {
    if (course.minOnlinePlayers && players < course.minOnlinePlayers) return [];
    return inWin.filter((s) => (s.spots == null || s.spots >= players) && (s.minPlayers == null || s.minPlayers <= players))
      .map((s) => ({ ...s, label: minToLabel(s.min) }));
  }
  // Groups over 4: back-to-back tees on the same course/sub-course, each gap <= 20 min, total spots >= players.
  const groups = []; const bySub = {};
  for (const s of inWin) (bySub[s.sub || ''] ||= []).push(s);
  for (const list of Object.values(bySub)) {
    for (let i = 0; i < list.length; i++) {
      let total = 0; const run = [];
      for (let j = i; j < list.length; j++) {
        if (run.length && list[j].min - run[run.length - 1].min > 20) break;
        run.push(list[j]); total += list[j].spots ?? 4;
        if (total >= players) { groups.push({ ...list[i], spots: total, label: run.map((r) => minToLabel(r.min)).join(' + '), group: run.map((r) => r.spots ?? '?').join('+') }); break; }
      }
    }
  }
  return groups;
}

export async function hunt({ courses, dates, start, end, players, debug, defaultWindow = null }) {
  // Home PC: TIGERBOT_CHANNEL=chrome uses installed Google Chrome; TIGERBOT_HEADED=1 runs a real window parked off-screen.
  const { chromium } = await import('playwright');
  const headed = !!process.env.TIGERBOT_HEADED;
  const browser = await chromium.launch({ headless: !headed, channel: process.env.TIGERBOT_CHANNEL || undefined,
    args: headed ? ['--window-position=-2400,-2400', '--window-size=1366,900'] : [] });
  // Every check gets its own clean browser session. Sharing one made booking sites log each other out mid-check.
  const newCtx = () => browser.newContext({ timezoneId: TZ, locale: 'en-US', viewport: { width: 1366, height: 900 },
    ...(process.env.TIGERBOT_CHANNEL ? {} : { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' }) });
  const once = async (c, d) => { const ctx = await newCtx(); try { return await checkCourseDate(ctx, c, d, players, debug, defaultWindow); } finally { await ctx.close().catch(() => {}); } };
  const results = [];
  const jobs = courses.flatMap((c) => dates.map((d) => ({ c, d })));
  const queue = [...jobs];
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (queue.length) {
      const { c, d } = queue.shift();
      let r = await once(c, d);
      if (r.status === 'inconclusive' || r.status === 'error') { console.log(`${c.name} ${d}: ${r.status} (${r.detail || ''}) — trying once more`); r = await once(c, d); }
      const hits = r.status === 'ok' ? qualify(c, r.slots, { start, end, players }) : [];
      // Some courses only take bigger groups online; say so instead of "none in window".
      if (r.status === 'ok' && c.minOnlinePlayers && players < c.minOnlinePlayers) { r.status = 'call'; r.detail = `online booking is for ${c.minOnlinePlayers}+ players — call for ${players}`; }
      results.push({ course: c, date: d, status: r.status, platform: r.platform, detail: r.detail, bookUrl: r.bookUrl, total: r.slots.length, hits, homeAt: r.homeAt });
      console.log(`${c.name} ${d}: ${r.status} via ${r.platform || '-'} — ${r.slots.length} slots, ${hits.length} in window ${r.detail ? '(' + r.detail + ')' : ''}`);
    }
  }));
  await browser.close();
  results.sort((a, b) => a.course.name.localeCompare(b.course.name) || a.date.localeCompare(b.date));
  return results;
}

const money = (p) => (p ? `$${Number(p).toFixed(0)}` : '');
export function report(results, q, title) {
  const L = [`# ${title}`, '', `**When:** ${q.dates.map((d) => `${dow(d)} ${d}`).join(', ')} · **Window:** ${minToLabel(hmToMin(q.start))}–${minToLabel(hmToMin(q.end))} CT · **Players:** ${q.players}`, `_Checked ${nowCT()} CT_`, ''];
  const byCourse = {};
  for (const r of results) (byCourse[r.course.name] ||= []).push(r);
  const withHits = Object.entries(byCourse).filter(([, rs]) => rs.some((r) => r.hits.length));
  const rest = Object.entries(byCourse).filter(([, rs]) => !rs.some((r) => r.hits.length));
  L.push('## Openings', '');
  if (!withHits.length) L.push('_No openings in the window._', '');
  for (const [name, rs] of withHits) {
    const c = rs[0].course;
    L.push(`### ${name}${c.city ? ' — ' + c.city : ''}`);
    for (const r of rs.filter((x) => x.hits.length)) {
      const shown = r.hits.slice(0, 8); const more = r.hits.length - shown.length;
      const times = shown.map((h) => `${h.label}${h.sub ? ' (' + h.sub + ')' : ''}${h.spots != null ? ` [${h.group || h.spots} open]` : ''}${h.price ? ' ' + money(h.price) : ''}${h.rate ? ` (${h.rate})` : ''}`).join(', ') + (more > 0 ? ` (+${more} more)` : '');
      L.push(`- **${name}** · ${dow(r.date)} ${r.date}: ${times} · [Book](${r.bookUrl})`);
    }
    if (c.alwaysNote && c.notes) L.push(`- ⚠️ ${c.notes}`);
    L.push(`- Phone: ${c.phone}`, '');
  }
  L.push('## Nothing in window / could not check', '', '| Course | Result | Phone |', '|---|---|---|');
  for (const [name, rs] of rest) {
    const c = rs[0].course;
    const st = [...new Set(rs.map((r) => r.status === 'ok' ? (r.total ? 'none in window' : 'no times posted') : r.status === 'manual' ? 'call / walk-up' : r.status === 'call' ? r.detail : r.status === 'nudge' ? (/home PC/.test(r.detail || '') ? `${r.detail.replace(/ — tap to check$/, '')} — [check it yourself](${r.bookUrl})` : `bot wall — [check it yourself](${r.bookUrl}); watches send timed nudges`) : r.status === 'blocked' ? 'login/captcha wall — call' : `couldn't check (${r.detail || r.status})`))].join('; ');
    L.push(`| ${name} | ${st} | ${c.phone} |`);
  }
  return L.join('\n');
}

// When to nudge for a bot-walled course: the moments cancellations and fresh inventory tend to show up.
export function nudgeTimes(course, date, start) {
  const s = hmToMin(start); const out = [];
  if (course.windowDays && course.opensAt) out.push({ at: `${addDays(date, -course.windowDays)} ${course.opensAt}`, why: 'booking window opens now' });
  out.push({ at: `${addDays(date, -2)} 19:00`, why: '2 days out — early cancellations' });
  out.push({ at: `${addDays(date, -1)} ${minToHm(s)}`, why: '24 hours out — common cancellation cutoff' });
  out.push({ at: `${addDays(date, -1)} 19:00`, why: 'night before — late cancellations' });
  if (s - 120 >= 4 * 60) out.push({ at: `${date} ${minToHm(s - 120)}`, why: 'morning of — no-shows and drops' });
  return out;
}

async function sendNudges(w, courses, dates, seen, now) {
  const due = [];
  const home = readJson('state/home-status.json');
  const homeOk = (c) => home && home.courses?.[c.id]?.status === 'ok' && Date.now() - (home.courses[c.id].atMs ?? home.atMs) < 45 * 60000;
  for (const c of courses.filter(isNudge).filter((c) => !homeOk(c))) for (const d of dates) for (const n of nudgeTimes(c, d, w.start)) {
    const key = `nudge|${c.id}|${d}|${n.at}`;
    if (seen.has(key) || n.at > now) continue;
    seen.add(key);
    if (diffMin(n.at, now) <= 90) due.push({ c, d, n }); // skip stale ones (watch started later)
  }
  for (const { c, d, n } of due) {
    const text = `${c.name} · ${dow(d)} ${d.slice(5)} · ${minToLabel(hmToMin(w.start))}–${minToLabel(hmToMin(w.end))} · ${w.players}p\n${n.why}. Tap to look at the tee sheet.\n${sheetUrl(c)}`;
    await sendAlert(`TigerBot nudge: check ${c.name} now`, text, text.replace(/\n/g, '<br>'), sheetUrl(c), route(w.to));
    console.log(`[watch ${w.id}] nudge sent: ${c.name} ${d} (${n.why})`);
  }
}

// Compare what is open now with what this watch already alerted on, alert on anything new, and save the new memory.
export async function alertNew(w, results, q, sf, before) {
  const seen = new Set(fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : []);
  const fresh = results.flatMap((r) => r.hits.filter((h) => !seen.has(slotKey(r, h))).map((h) => ({ r, h })));
  const current = results.flatMap((r) => r.hits.map((h) => slotKey(r, h)));
  if (before) await before(seen);
  // Remember only what is open right now, so a time that gets booked and later reopens (a cancellation) alerts again.
  // Keep earlier entries for anything that could not be read this round, so a failed check never causes repeat alerts.
  // That includes course-dates this round did not cover at all (the home PC can send a partial reading). Past dates are dropped.
  const read = new Set(results.filter((r) => r.status === 'ok').map((r) => `${r.course.id}|${r.date}`));
  const today = todayCT();
  const carry = [...seen].filter((k) => { if (k.startsWith('nudge|')) return true; const [id, d] = k.split('|'); return !read.has(`${id}|${d}`) && !(/^\d{4}-\d{2}-\d{2}$/.test(d || '') && d < today); });
  fs.writeFileSync(sf, JSON.stringify([...new Set([...carry, ...current])], null, 1));
  if (fresh.length) {
    const lines = fresh.slice(0, 12).map(({ r, h }) => `${r.course.name} ${dow(r.date)} ${r.date.slice(5)} ${h.label}${h.sub ? ' ' + h.sub : ''}${h.price ? ' ' + money(h.price) : ''}${h.rate ? ` (${h.rate})` : ''}\n${r.bookUrl}${r.course.alwaysNote ? '\n' + r.course.notes : ''}`);
    const text = `⛳ TigerBot: ${fresh.length} new opening${fresh.length > 1 ? 's' : ''}\n\n${lines.join('\n\n')}${fresh.length > 12 ? `\n\n+${fresh.length - 12} more in the app` : ''}`;
    const md = report(results.filter((r) => r.hits.length), q, `TigerBot watch: ${w.label || w.id}`);
    await sendAlert(`⛳ TigerBot: ${fresh.length} new tee time${fresh.length > 1 ? 's' : ''} — ${fresh[0].r.course.name}`, text, mdToHtml(md), fresh[0].r.bookUrl, route(w.to));
    console.log(text.replace(/https?:\S+/g, '[link]'));
  } else console.log(`[watch ${w.id}] nothing new (${current.length} still open)`);
  const bad = [...new Set(results.filter((r) => !['ok', 'manual', 'nudge', 'call'].includes(r.status)).map((r) => r.course.name))];
  return { open: current.length, bad };
}

const slotKey = (r, h) => `${r.course.id}|${r.date}|${h.label}|${h.sub || ''}`;

// A watch is live while active, before its stop time, and while it still has a date left to check.
export function liveWatches(doc, now = nowCT()) {
  return (doc.watches || []).filter((w) => w.active && !(w.until && now >= w.until) && expandDates(w.dates).some((d) => d >= now.slice(0, 10)));
}

async function runWatches(debug) {
  const wf = path.join(ROOT, process.env.TIGERBOT_WATCHES || 'watches.json');
  const doc = JSON.parse(fs.readFileSync(wf, 'utf8'));
  const now = nowCT();
  const stateDir = path.join(ROOT, process.env.TIGERBOT_STATE || 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const statusFile = path.join(stateDir, 'watch-status.json');
  let status = {}; try { status = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch {}
  const live = liveWatches(doc, now);
  for (const id of Object.keys(status)) if (!live.some((w) => w.id === id)) delete status[id];
  for (const w of live) try {
    const dates = expandDates(w.dates).filter((d) => d >= todayCT());
    const q = { dates, start: w.start, end: w.end, players: Number(w.players) };
    const wc = resolveCourses(w.courses);
    const results = await hunt({ courses: wc, ...q, debug, defaultWindow: String(w.dates).startsWith('every:') ? 8 : null });
    const { open, bad } = await alertNew(w, results, q, path.join(stateDir, `${w.id}.json`), async (seen) => sendNudges(w, wc, dates, seen, now));
    status[w.id] = { lastRun: now, open, checks: (status[w.id]?.checks || 0) + 1, trouble: bad };
  } catch (e) { console.log(`[watch ${w.id}] failed: ${e.message}`); status[w.id] = { ...(status[w.id] || {}), lastRun: now, error: e.message.slice(0, 200) }; }
  fs.writeFileSync(statusFile, JSON.stringify(status, null, 1) + '\n');
  // Tidy up memory files of watches that have ended.
  for (const f of fs.readdirSync(stateDir)) if (/^(home-)?w\d.*\.json$/.test(f) && !live.some((w) => `${w.id}.json` === f.replace(/^home-/, ''))) fs.unlinkSync(path.join(stateDir, f));
}

export function mdToHtml(md) {
  return md.split('\n').map((l) => l
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/^### (.*)/, '<h3>$1</h3>').replace(/^## (.*)/, '<h2>$1</h2>').replace(/^# (.*)/, '<h1>$1</h1>').replace(/^- (.*)/, '• $1<br>')).join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = args();
  fs.mkdirSync(OUT, { recursive: true });
  if (a.watch) { await runWatches(!!a.debug); process.exit(0); }
  if (!a.dates) { console.error('Need --dates (YYYY-MM-DD, list, or A..B). TigerBot never guesses dates.'); process.exit(2); }
  process.env.TIGERBOT_USE_HOME = '1';
  const q = { dates: expandDates(a.dates), start: a.start || '06:00', end: a.end || '18:00', players: Number(a.players || 2) };
  const courses = resolveCourses(a.courses || 'all');
  const t0 = Date.now();
  const results = await hunt({ courses, ...q, debug: !!a.debug });
  await waitForHome(results, q, t0);
  const md = report(results, q, `TigerBot spot check — ${courses.length} course${courses.length > 1 ? 's' : ''}`);
  fs.writeFileSync(path.join(OUT, 'report.md'), md);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results.map((r) => ({ ...r, course: r.course.name })), null, 1));
  fs.writeFileSync(path.join(OUT, 'last-spot.json'), JSON.stringify({ checkedAt: nowCT(), checkedAtMs: Date.now(), runId: process.env.GITHUB_RUN_ID || null, query: { ...q, courses: courses.map((c) => c.name) },
    results: results.map((r) => ({ course: r.course.name, city: r.course.city, phone: r.course.phone, date: r.date, status: r.status, detail: r.detail, bookUrl: r.bookUrl, total: r.total,
      hits: r.hits.map((h) => ({ label: h.label, sub: h.sub, spots: h.group || h.spots, price: h.price, rate: h.rate || undefined })), note: r.course.alwaysNote ? r.course.notes : null })) }, null, 1));
  console.log('\n' + md);
  if (a.email) {
    const n = results.reduce((k, r) => k + r.hits.length, 0);
    const short = results.filter((r) => r.hits.length).map((r) => `${r.course.name} ${dow(r.date)} ${r.date.slice(5)}: ${r.hits.slice(0, 4).map((h) => h.label).join(', ')}${r.hits.length > 4 ? ` +${r.hits.length - 4}` : ''}${r.hits[0].price ? ' ' + money(r.hits[0].price) : ''}`).join('\n') || 'No openings in the window.';
    await sendAlert(`TigerBot spot check: ${n} openings`, short + '\n\nOpen the TigerBot app for book links.', mdToHtml(md), results.find((r) => r.hits.length)?.bookUrl, route(typeof a.to === 'string' ? a.to : ''));
  }
}
