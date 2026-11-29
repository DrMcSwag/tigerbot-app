// Shared helpers: dates, times, and a tolerant slot extractor for tee-sheet JSON.
export const TZ = 'America/Chicago';

const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

export function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; }
export function dow(ymd) { const { y, m, d } = parseYmd(ymd); return DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]; }
export function golfnowDate(ymd) { const { y, m, d } = parseYmd(ymd); return `${MON[m - 1]}+${String(d).padStart(2, '0')}+${y}`; }
export function mdy(ymd) { const { y, m, d } = parseYmd(ymd); return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}-${y}`; }
export function cpsDate(ymd) { const { y, m, d } = parseYmd(ymd); return `${DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${MON[m - 1]} ${String(d).padStart(2, '0')} ${y}`; }

export function todayCT() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
export function nowCT() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

// Expand "2026-11-07", "2026-11-07..2026-11-09", or comma lists into YYYY-MM-DD array.
// Repeating watches use "every:sat,sun": the matching days over the next 10 days (far enough to catch sheets that open 8-10 days out).
const DAY3 = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export function expandDates(spec, from = todayCT(), ahead = 10) {
  if (String(spec).startsWith('every:')) {
    const want = new Set(String(spec).slice(6).split(',').map((x) => DAY3.indexOf(x.trim().slice(0, 3).toLowerCase())).filter((i) => i >= 0));
    const days = [];
    for (let i = 0; i <= ahead; i++) { const d = addDays(from, i); const { y, m, d: dd } = parseYmd(d); if (want.has(new Date(Date.UTC(y, m - 1, dd)).getUTCDay())) days.push(d); }
    return days;
  }
  const out = [];
  for (const part of String(spec).split(',').map(s => s.trim()).filter(Boolean)) {
    if (part.includes('..')) {
      const [a, b] = part.split('..').map(s => s.trim());
      let t = Date.UTC(...(() => { const { y, m, d } = parseYmd(a); return [y, m - 1, d]; })());
      const end = Date.UTC(...(() => { const { y, m, d } = parseYmd(b); return [y, m - 1, d]; })());
      while (t <= end) { out.push(new Date(t).toISOString().slice(0, 10)); t += 86400000; }
    } else out.push(part);
  }
  return [...new Set(out)].sort();
}

export function hmToMin(hm) { const [h, m] = hm.split(':').map(Number); return h * 60 + m; }
export function minToLabel(min) { let h = Math.floor(min / 60), m = min % 60; const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12; return `${h}:${String(m).padStart(2, '0')} ${ap}`; }

// Turn many time formats into { date: 'YYYY-MM-DD'|null, min: minutes-after-midnight CT }.
export function parseTeeTime(v, fallbackDate) {
  if (v == null) return null;
  if (typeof v === 'number') {
    if (v > 1e11) v = new Date(v); else if (v > 1e9) v = new Date(v * 1000); else return null;
  }
  if (v instanceof Date || (typeof v === 'string' && /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/.test(v))) {
    const d = v instanceof Date ? v : new Date(v);
    if (isNaN(d)) return null;
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
  }
  if (typeof v !== 'string') return null;
  let m = v.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/);
  if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, min: Number(m[4]) * 60 + Number(m[5]) };
  m = v.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*([AP]M)?/i);
  if (m) { let h = Number(m[4]); if (m[6]) h = (h % 12) + (/p/i.test(m[6]) ? 12 : 0); return { date: `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`, min: h * 60 + Number(m[5]) }; }
  m = v.match(/^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]\.?M\.?)?\s*$/i);
  if (m) { let h = Number(m[1]); if (m[3]) h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0); return { date: fallbackDate || null, min: h * 60 + Number(m[2]) }; }
  return null;
}

const TIME_KEYS = ['time', 'teetime', 'tee_time', 'teeTime', 'startTime', 'start_time', 'teeOffTime', 'TeeOffTime', 'startsAt', 'dateTime', 'datetime', 'start', 'teeTimeDate', 'TeeTime'];
const SPOT_KEYS = ['available_spots', 'availableSpots', 'availableSlots', 'spotsAvailable', 'openSlots', 'maxPlayers', 'max_players', 'players', 'playersAvailable', 'availablePlayers', 'maxPlayer', 'MaxPlayer', 'AvailablePlayers', 'out_of_capacity', 'participants', 'spots'];
const MINP_KEYS = ['minPlayers', 'min_players', 'minPlayer', 'MinPlayer', 'minimumPlayers'];
const PRICE_KEYS = ['green_fee', 'greenFee', 'GreenFee', 'price', 'Price', 'rate', 'displayRate', 'amount', 'totalPrice', 'green_fee_18', 'cartFee', 'displayPrice', 'fee'];
const HOLE_KEYS = ['holes', 'Holes', 'numberOfHoles', 'holesOption'];

function pick(o, keys) { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; }
function num(v) {
  if (v == null) return undefined;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') { const n = parseFloat(v.replace(/[^0-9.]/g, '')); return isNaN(n) ? undefined : n; }
  if (typeof v === 'object') return num(v.value ?? v.amount ?? v.price ?? v.max ?? v.maxPlayers ?? v.total);
  return undefined;
}
function priceOf(o) {
  let p = pick(o, PRICE_KEYS);
  if (p === undefined) {
    for (const k of ['rates', 'Rates', 'prices', 'greenFees', 'teeTimeRates', 'displayRates']) {
      const arr = o[k];
      if (Array.isArray(arr) && arr.length) {
        const vals = arr.map(r => num(pick(r, ['greenFeeCart', 'greenFeeWalking', 'price', 'Price', 'amount', 'rate', 'singlePlayerPrice', 'green_fee']) ?? r)).filter(x => x > 0);
        if (vals.length) { const v = Math.max(...vals); return v > 1000 ? v / 100 : v; }
      }
    }
  }
  const n = num(p);
  if (n && n > 1000) return n / 100; // cents
  return n;
}
function spotsOf(o) {
  const pr = o.playerRule ?? o.PlayerRule;
  if (typeof pr === 'number' && pr > 0 && pr < 16) { // GolfNow bitmask: 1=1p, 2=2p, 4=3p, 8=4p
    const bits = [1, 2, 4, 8].map((b, i) => (pr & b ? i + 1 : 0)).filter(Boolean);
    return { spots: Math.max(...bits), min: Math.min(...bits) };
  }
  if (pr && typeof pr === 'object') { const mx = num(pr.max ?? pr.maxPlayers ?? pr.MaxPlayers); if (mx) return { spots: mx, min: num(pr.min ?? pr.minPlayers) }; }
  let s = num(pick(o, SPOT_KEYS));
  if (Array.isArray(o.players)) s = Math.max(...o.players.map(Number).filter(n => !isNaN(n)), 0) || s;
  if (Array.isArray(o.availableParticipantNo)) s = Math.max(...o.availableParticipantNo.map(Number));
  return { spots: s, min: num(pick(o, MINP_KEYS)) };
}

// Walk any JSON and pull out objects that look like tee times.
export function extractSlots(json, fallbackDate) {
  const out = []; const seen = new Set();
  const walk = (x, depth) => {
    if (!x || depth > 12) return;
    if (Array.isArray(x)) { for (const y of x) walk(y, depth + 1); return; }
    if (typeof x !== 'object') return;
    const tv = pick(x, TIME_KEYS);
    const t = parseTeeTime(typeof tv === 'object' && tv ? (tv.value ?? tv.time ?? tv.dateTime) : tv, fallbackDate);
    if (t && t.min != null) {
      const { spots, min } = spotsOf(x);
      const holes = num(pick(x, HOLE_KEYS));
      const price = priceOf(x);
      const key = `${t.date}|${t.min}|${x.course_id ?? x.courseId ?? x.CourseId ?? x.teesheet_id ?? ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ date: t.date, min: t.min, spots: spots ?? null, minPlayers: min ?? null, price: price ?? null, holes: holes ?? null,
          sub: x.course_name ?? x.courseName ?? x.CourseName ?? x.teesheet_title ?? x.courseTitle ?? (x.course && x.course.name) ?? null,
          subId: x.courseId ?? x.course_id ?? x.CourseId ?? null });
      }
      // Still descend: some payloads nest rates under the slot, but don't double count same key.
    }
    for (const v of Object.values(x)) if (v && typeof v === 'object') walk(v, depth + 1);
  };
  walk(json, 0);
  return out;
}

export function addDays(ymd, n) { const { y, m, d } = parseYmd(ymd); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); }
export function minToHm(min) { return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
// Minutes between two 'YYYY-MM-DD HH:MM' CT stamps (b - a).
export function diffMin(a, b) { const t = (s) => { const [ymd, hm] = s.split(' '); const { y, m, d } = parseYmd(ymd); return Date.UTC(y, m - 1, d) / 60000 + hmToMin(hm); }; return t(b) - t(a); }
