// Shared logic for the TigerBot Helper (no browser APIs here, so it can be tested on its own).
export const TZ = 'America/Chicago';
export function nowCT(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}
export function addDays(ymd, n) { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); }
export function expandDates(spec, from = nowCT().slice(0, 10), ahead = 10) {
  if (String(spec).startsWith('every:')) {
    const D = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const want = new Set(String(spec).slice(6).split(',').map((x) => D.indexOf(x.trim().slice(0, 3).toLowerCase())).filter((i) => i >= 0));
    const days = [];
    for (let i = 0; i <= ahead; i++) { const d = addDays(from, i); const [y, m, dd] = d.split('-').map(Number); if (want.has(new Date(Date.UTC(y, m - 1, dd)).getUTCDay())) days.push(d); }
    return days;
  }
  const out = [];
  for (const part of String(spec || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (part.includes('..')) { let [a, b] = part.split('..').map((s) => s.trim()); for (let i = 0; a <= b && i < 60; i++, a = addDays(a, 1)) out.push(a); } else out.push(part);
  }
  return [...new Set(out)].sort();
}
export function liveWatches(doc, now = nowCT()) {
  return (doc.watches || []).filter((w) => w.active && !(w.until && now >= w.until) && expandDates(w.dates).some((d) => d >= now.slice(0, 10)));
}
export function resolveCourses(all, spec = 'all') {
  const s = String(spec).trim().toLowerCase(); const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (s === 'all' || s === '') return all.filter((c) => c.status !== 'excluded');
  const picked = [];
  for (const tok of s.split(',').map((t) => t.trim()).filter(Boolean)) {
    if (tok === 'all') { picked.push(...all.filter((c) => c.status !== 'excluded')); continue; }
    const byRegion = all.filter((c) => c.region?.includes(tok) && c.status !== 'excluded');
    if (byRegion.length) { picked.push(...byRegion); continue; }
    const hit = all.find((c) => c.id === tok || norm(c.name).includes(norm(tok)) || norm(c.id).includes(norm(tok)));
    if (hit) picked.push(hit);
  }
  return [...new Map(picked.map((c) => [c.id, c])).values()];
}
// Which helper course + date pairs do the live watches need? Soonest dates first, capped so the PC stays gentle on the sites.
export const HOME_PLATFORMS = ['tenfore', 'ezlinks'];
export function jobsFor(watchDoc, courses, now = nowCT(), cap = 10) {
  const today = now.slice(0, 10); const jobs = new Map();
  const home = courses.filter((c) => c.assist === 'nudge' && HOME_PLATFORMS.includes(c.sources?.[0]?.platform));
  for (const w of liveWatches(watchDoc, now)) {
    const ids = new Set(resolveCourses(courses, w.courses).map((c) => c.id));
    for (const c of home.filter((c) => ids.has(c.id))) for (const d of expandDates(w.dates)) {
      if (d < today || d > addDays(today, c.windowDays ?? 14)) continue;
      jobs.set(`${c.id}|${d}`, { course: c, date: d });
    }
  }
  return [...jobs.values()].sort((a, b) => a.date.localeCompare(b.date) || a.course.id.localeCompare(b.course.id)).slice(0, cap);
}
// A "Check now" in the app can ask this PC for hidden courses. The request rides in the title of the check's run:
//   "Spot <id> · <course> · 2026-12-06 2026-12-07 · 07:00-10:00 · 2p · pc:highland-pines,memorial-park"
// Only known hidden courses and dates inside their booking window are accepted; at most `cap` readings.
export function askFromTitle(title, courses, now = nowCT(), cap = 6) {
  const t = String(title || '');
  const pc = t.match(/ · pc:([a-z0-9,-]{1,120})\s*$/); const dm = t.match(/ · (\d{4}-\d{2}-\d{2})(?: (\d{4}-\d{2}-\d{2}))?\s+· /);
  if (!pc || !dm) return [];
  const today = now.slice(0, 10); const ids = new Set(pc[1].split(','));
  const home = courses.filter((c) => ids.has(c.id) && c.assist === 'nudge' && HOME_PLATFORMS.includes(c.sources?.[0]?.platform));
  const dates = []; for (let d = dm[1], i = 0; d <= (dm[2] || dm[1]) && i < 7; d = addDays(d, 1), i++) dates.push(d);
  const jobs = [];
  for (const d of dates) for (const c of home) if (d >= today && d <= addDays(today, c.windowDays ?? 14)) jobs.push({ course: c, date: d });
  return jobs.slice(0, cap);
}
export const isChallenge = (title, text) => /just a moment|attention required/i.test(title || '') || /performing security verification|verify you are human|verifying you are human|are you a robot|i'm not a robot|complete the captcha/i.test(text || '');

const clock = (h, m, ap) => ((+h % 12) + (/p/i.test(ap) ? 12 : 0)) * 60 + +m;
// TenFore cards: "8:20 AM / 18 / 1-2 / $35.55 / Regular GF". The page prints the date it is showing under "DATE" ("Dec 3, 2026").
// While it loads, the page briefly shows "Call For Tee Time Availability" before the real times arrive, so callers must wait for a steady reading.
const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export function parseTenfore(text, date) {
  const t = String(text); const slots = [];
  for (const m of t.matchAll(/(\d{1,2}):(\d{2})\s*([AP]M)\s*\n\s*(\d{1,2})\s*\n\s*(\d)(?:\s*-\s*(\d))?\s*\n\s*\$([\d.]+)/g)) slots.push([clock(m[1], m[2], m[3]), +(m[6] || m[5]), +m[5], +m[7], +m[4]]);
  const none = /No tee times match|Call For Tee Time Availability|No online bookings|Course (and putting greens? )?closed|closed for overseeding/i.test(t);
  const d = t.match(/DATE\s*\n\s*([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})/);
  const shownDate = d && MON.includes(d[1].toLowerCase()) ? `${d[3]}-${String(MON.indexOf(d[1].toLowerCase()) + 1).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}` : null;
  const wrongDate = !!(date && shownDate && shownDate !== date);
  const failed = /Failed to load tee times/i.test(t); // the site's own error box: its "no times" text underneath is not a real answer
  return { slots, none, shownDate, wrongDate, failed, loading: /Loading\.\.\./.test(t), known: (slots.length > 0 || (none && !failed)) && !wrongDate };
}
// EZLinks rows: "8:10 AM / $95.00 / 2 – 4 Players"; the page also prints the date it is showing as "MM/DD/YYYY /".
export function parseEzlinks(text, date) {
  const t = String(text);
  const shown = (t.match(/(\d{2})\/(\d{2})\/(\d{4})\s*\//) || []).slice(1);
  const shownDate = shown.length ? `${shown[2]}-${shown[0]}-${shown[1]}` : null;
  // Each row reads "7:51 AM  $125.00  1 – 4 Players" (or "1 Player"), on one line or several.
  const slots = [];
  for (const m of t.matchAll(/(\d{1,2}):(\d{2})\s*([AP]M)\s*\$([\d,]+(?:\.\d+)?)\s*(\d)(?:\s*[^\dA-Za-z$]{1,3}\s*(\d))?\s*Players?/g)) slots.push([clock(m[1], m[2], m[3]), +(m[6] || m[5]), +m[5], +m[4].replace(/,/g, ''), null]);
  const listed = +(t.match(/(\d+)\s+tee times?\b/i) || [])[1]; // the page's own count, when it shows one
  const none = /no tee times|no results|no times available/i.test(t) || listed === 0;
  return { slots, shownDate, listed: Number.isFinite(listed) ? listed : null, wrongDate: !!shownDate && shownDate !== date, known: (slots.length > 0 || none) && (!shownDate || shownDate === date) };
}
