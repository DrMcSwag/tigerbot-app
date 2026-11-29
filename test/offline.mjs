// Offline checks of the parser and slot filter using payloads shaped like each platform.
import assert from 'node:assert/strict';
import { extractSlots, expandDates, parseTeeTime } from '../src/util.mjs';
import { qualify, resolveCourses } from '../src/run.mjs';

const D = '2026-11-07';
const course = { id: 'x', name: 'X' };
const q = (slots, players, start = '08:00', end = '09:00', c = course) => qualify(c, slots, { start, end, players });

// ForeUP
const foreup = [
  { time: '2026-11-07 07:50', available_spots: 4, green_fee: '35.00', holes: 18 },
  { time: '2026-11-07 08:10', available_spots: 2, green_fee: '35.00', holes: 18 },
  { time: '2026-11-07 08:20', available_spots: 4, green_fee: '35.00', holes: 18 },
];
let s = extractSlots(foreup, D);
assert.equal(s.length, 3); assert.equal(s[1].min, 490); assert.equal(s[1].spots, 2); assert.equal(s[1].price, 35);
assert.deepEqual(q(s, 4).map((h) => h.label), ['8:20 AM']);
assert.deepEqual(q(s, 2).map((h) => h.label), ['8:10 AM', '8:20 AM']);
assert.deepEqual(q(s, 6).map((h) => h.label), ['8:10 AM + 8:20 AM']);

// TeeItUp / Kenna (UTC times, cents)
const kenna = [{ courseId: 632, teetimes: [{ teetime: '2026-11-07T14:15:00.000Z', maxPlayers: 4, minPlayers: 2, rates: [{ greenFeeCart: 12500 }] }] }];
s = extractSlots(kenna, D);
assert.equal(s.length, 1); assert.equal(s[0].min, 8 * 60 + 15); assert.equal(s[0].price, 125); assert.equal(s[0].minPlayers, 2);
assert.equal(q(s, 1).length, 0, 'min 2 players respected');

// GolfNow (bitmask playerRule)
const gn = { ttResults: { teeTimes: [{ time: '2026-11-07T08:40:00', playerRule: 14, displayRate: { value: 32 } }] } };
s = extractSlots(gn, D);
assert.equal(s[0].spots, 4); assert.equal(s[0].minPlayers, 2); assert.equal(s[0].price, 32);

// ChronoGolf (time only)
s = extractSlots([{ start_time: '08:30', date: D, green_fees: [{ green_fee: 15 }] }], D);
assert.equal(s[0].min, 510); assert.equal(s[0].date, D);

// CPS
s = extractSlots({ content: [{ startTime: '2026-11-07T08:05:00', maxPlayer: 4, shItemPrices: [] }] }, D);
assert.equal(s[0].min, 485);

// Babe Z: pairs blocked online
const babe = resolveCourses('babe')[0];
assert.equal(qualify(babe, extractSlots(foreup, D), { start: '08:00', end: '09:00', players: 2 }).length, 0);

// Dates + course resolving
assert.deepEqual(expandDates('2026-11-07..2026-11-09'), ['2026-11-07', '2026-11-08', '2026-11-09']);
assert.ok(!resolveCourses('all').some((c) => c.id === 'brentwood'), 'Brentwood excluded from all');
assert.ok(resolveCourses('all').some((c) => c.id === 'idylwild'), 'Idylwild in all');
assert.ok(resolveCourses('brentwood').length === 1, 'Brentwood when named');
assert.ok(resolveCourses('houston').every((c) => c.region.includes('houston')));
assert.equal(parseTeeTime('8:05 PM', D).min, 20 * 60 + 5);

console.log('offline tests passed');

// Nudge schedule for bot-walled courses
{
  const { nudgeTimes } = await import('../src/run.mjs');
  const hp = { windowDays: 5, opensAt: '06:00' };
  const n = nudgeTimes(hp, '2026-11-21', '07:00').map((x) => x.at);
  assert.deepEqual(n, ['2026-11-16 06:00', '2026-11-19 19:00', '2026-11-20 07:00', '2026-11-20 19:00', '2026-11-21 05:00']);
  assert.equal(nudgeTimes({}, '2026-11-21', '05:00').length, 3, 'no open nudge without opensAt; no pre-dawn day-of nudge');
  console.log('nudge schedule ok');
}

// "all" inside a list (ALL courses + extras) must expand, and named excluded courses must be added
{
  const ids = resolveCourses('all,brentwood').map((c) => c.id);
  assert.ok(ids.length > 15 && ids.includes('brentwood') && ids.includes('gus-wortham'), 'all + extras');
  console.log('all+extras ok');
}

// GolfNow clock times are local even though they are stamped +00:00
{
  const { golfnowTime } = await import('../src/adapters.mjs');
  assert.equal(golfnowTime({ date: '2026-12-03T07:40:00+00:00', formatted: '7:40', formattedTimeMeridian: 'AM' }, D).min, 7 * 60 + 40);
  assert.equal(golfnowTime({ date: '2026-12-03T18:00:00+00:00', formatted: '6:00', formattedTimeMeridian: 'PM' }, D).min, 18 * 60);
  assert.equal(golfnowTime({ date: '2026-12-03T13:10:00+00:00' }, D).min, 13 * 60 + 10, 'no formatted field: still read as written');
  assert.equal(golfnowTime('2026-12-03T07:40:00', D).min, 460);
  const { dedupe } = await import('../src/run.mjs');
  const dd = dedupe([{ min: 500, spots: 2, holes: 9 }, { min: 500, spots: 2, holes: 18 }, { min: 490, spots: 4 }, { min: 500, spots: 2, holes: 18 }]);
  assert.deepEqual(dd.map((x) => [x.min, x.holes ?? null]), [[490, null], [500, 18]]);
  console.log('golfnow time + dedupe ok');
}

// Live-watch rules: stopped, expired and past-date watches are not live
{
  const { liveWatches } = await import('../src/run.mjs');
  const doc = { watches: [
    { id: 'a', active: true, dates: '2026-12-05', until: '2026-12-05 10:00' },
    { id: 'b', active: false, dates: '2026-12-05', until: '2026-12-05 10:00' },
    { id: 'c', active: true, dates: '2026-12-05', until: '2026-12-01 18:00' },
    { id: 'd', active: true, dates: '2026-11-20..2026-11-21' } ] };
  assert.deepEqual(liveWatches(doc, '2026-12-02 09:00').map((w) => w.id), ['a']);
  console.log('live watches ok');
}

// Club Caddie (Eagle Pointe) new and old card layouts
{
  const { parseClubCaddie } = await import('../src/adapters.mjs');
  const neu = parseClubCaddie('Find your next round\n1 - 4\nFront\n07:09 AM\n$53.00\n18 Holes\nBook Now\n2 - 4\nFront\n12:06 PM\n$45.00\n18 Holes\nBook Now\n1\nBack\n03:06 PM\n$37.00\n9 Holes', D);
  assert.deepEqual(neu.map((x) => [x.min, x.spots, x.minPlayers, x.price, x.holes]), [[429, 4, 1, 53, 18], [726, 4, 2, 45, 18], [906, 1, 1, 37, 9]]);
  assert.equal(parseClubCaddie('Golfers: 1 - 4\nFront\n08:15 AM\n$45.00\n18 Holes', D)[0].min, 495);
  console.log('club caddie ok');
}

// Locked alert details: only the right key opens them
{
  const { open, publicKey } = await import('../src/secret.mjs');
  assert.equal(open('', 'k'), null); assert.equal(open('v1.AAAA', 'k'), null); assert.equal(publicKey('k').length, 87);
  console.log('secret ok');
}

// Home PC report: only helper courses accepted, slots cleaned, watches alerted through the shared path
{
  const { parseReport } = await import('../src/home.mjs');
  const rep = parseReport(JSON.stringify({ v: 1, results: [
    { id: 'memorial-park', date: '2026-12-05', status: 'ok', slots: [[450, 4, 1, 128.48, 18], [450, 4, 1, 128.48, 18], [9999, 4], ['x']] },
    { id: 'gus-wortham', date: '2026-12-05', status: 'ok', slots: [[450, 4]] },
    { id: 'highland-pines', date: '2026-12-05', status: 'needs-you', detail: 'robot check <script>' } ] }));
  assert.deepEqual(rep.map((r) => [r.id, r.status, r.slots.length]), [['memorial-park', 'ok', 1], ['highland-pines', 'needs-you', 0]]);
  assert.equal(rep[1].detail, 'robot check script');
  console.log('home report ok');
}

// Eagle Club Systems (Silsbee): one row per open player-spot
{
  const { eagleSlots } = await import('../src/adapters.mjs');
  const row = (Date, Time, extra = {}) => ({ Date, Time, Slots: 1, SlotsBooked: 0, ReserveOnline: 1, EighteenFee: '27.71', CarriageEighteenFee: '15.25', ...extra });
  const out = eagleSlots([row('20261205', '0720'), row('20261205', '0720'), row('20261205', '0720'), row('20261205', '0740', { SlotsBooked: 1 }), row('20261205', '1400'), row('20261206', '0800'), row('20261205', '0900', { ReserveOnline: 0 })], '2026-12-05');
  assert.deepEqual(out.map((x) => [x.min, x.spots, x.price]), [[440, 3, 42.96], [840, 1, 42.96]]);
  console.log('eagle club ok');
}

// Repeating watches: "every:sat,sun" means the matching days in the next 10 days
{
  assert.deepEqual(expandDates('every:sat,sun', '2026-12-03'), ['2026-12-05', '2026-12-06', '2026-12-12', '2026-12-13']); // Thursday
  assert.deepEqual(expandDates('every:sat', '2026-12-05'), ['2026-12-05', '2026-12-12']);
  assert.deepEqual(expandDates('every:fri,sat,sun', '2026-11-29'), ['2026-11-29', '2026-12-04', '2026-12-05', '2026-12-06']);
  const { liveWatches } = await import('../src/run.mjs');
  assert.equal(liveWatches({ watches: [{ id: 'r', active: true, dates: 'every:sat,sun', until: '2027-01-24 23:59' }] }, '2026-12-02 09:00').length, 1);
  const L = await import('../helper/lib.js');
  assert.deepEqual(L.expandDates('every:sat,sun', '2026-12-03'), expandDates('every:sat,sun', '2026-12-03'));
  console.log('repeat ok');
}
