// One adapter per booking platform. Each returns { status, slots, bookUrl, detail, raw }.
// status: ok | blocked (login/captcha wall) | inconclusive (nothing loaded) | error
import { extractSlots, parseTeeTime, golfnowDate, mdy, cpsDate } from './util.mjs';

const WALL = /recaptcha|hcaptcha|verify you are human|are you a robot|sign in to (continue|book|view)|log in to (continue|book|view)|access denied|cf-challenge|just a moment\.\.\./i;

async function capture(context, url, { match, rewrite, after, settleMs = 4000, timeout = 45000 } = {}) {
  const page = await context.newPage();
  const raw = []; const seen = [];
  page.on('response', async (r) => {
    try {
      const u = r.url();
      const ct = r.headers()['content-type'] || '';
      if (!ct.includes('json')) return;
      const body = await r.json();
      seen.push({ url: u.slice(0, 160), status: r.status(), size: JSON.stringify(body).length, peek: JSON.stringify(body).slice(0, 220) });
      if (match && !match.test(u)) return;
      raw.push({ url: u, status: r.status(), body });
    } catch { /* body unavailable */ }
  });
  if (rewrite) await page.route(rewrite.pattern, (route) => route.continue({ url: rewrite.fn(route.request().url()) }));
  let status = 'ok', detail = '';
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    // Some sites show an automatic "Just a moment..." browser check. Give it time to finish by itself; never click or solve anything.
    for (let i = 0; i < 12 && /just a moment/i.test(await page.title().catch(() => '')); i++) await page.waitForTimeout(2000);
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    if (after) await after(page, raw).catch((e) => { detail += `after: ${e.message}; `; });
    await page.waitForTimeout(settleMs);
    const html = (await page.content()).slice(0, 400000);
    const hasCaptchaFrame = page.frames().some((f) => /recaptcha|hcaptcha|challenge/i.test(f.url()));
    if ((hasCaptchaFrame || WALL.test(html)) && raw.length === 0) { status = 'blocked'; detail += 'login/captcha wall'; }
    else if (raw.length === 0) { status = 'inconclusive'; detail += 'no tee-sheet data loaded'; }
    return { status, detail, raw, page, seen, finalUrl: page.url(), title: await page.title().catch(() => '') };
  } catch (e) {
    return { status: 'error', detail: e.message.split('\n')[0], raw, page, seen };
  }
}

const done = async (c, slots, bookUrl, extra = '') => {
  const out = { status: c.status, slots, bookUrl, detail: (c.detail + ' ' + extra).trim(), raw: c.raw, seen: c.seen, finalUrl: c.finalUrl, title: c.title, text: c.text };
  out.screenshot = c.page ? await c.page.screenshot({ fullPage: false }).catch(() => null) : null;
  await c.page?.close().catch(() => {});
  return out;
};
const slotsFrom = (raw, date) => raw.flatMap((r) => extractSlots(r.body, date)).filter((s) => !s.date || s.date === date).map((s) => ({ ...s, date }));

// GolfNow sends local tee times stamped "+00:00" ({ date: "2026-12-03T07:40:00+00:00", formatted: "7:40", formattedTimeMeridian: "AM" }).
// Read the clock time as written; never convert it between time zones.
export function golfnowTime(tv, fallbackDate) {
  if (tv && typeof tv === 'object') {
    const iso = String(tv.date ?? tv.value ?? tv.dateTime ?? '');
    const day = (iso.match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || fallbackDate;
    if (tv.formatted && tv.formattedTimeMeridian) { const t = parseTeeTime(`${tv.formatted} ${tv.formattedTimeMeridian}`, day); if (t) return { date: day, min: t.min }; }
    tv = iso;
  }
  if (typeof tv !== 'string') return null;
  return parseTeeTime(tv.replace(/(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/, ''), fallbackDate);
}

// Club Caddie cards read "1 - 4 / Front / 07:09 AM / $53.00 / 18 Holes" (older layout prefixed "Golfers:").
export function parseClubCaddie(text, date) {
  const slots = [];
  for (const m of text.matchAll(/(?:Golfers:\s*)?(\d)(?:\s*-\s*(\d))?\s*\n\s*\w+\s*\n\s*(\d{1,2}):(\d{2})\s*([AP]M)\s*\n\s*\$([\d.]+)\s*\n\s*(\d+) Holes/g)) {
    const h = (+m[3] % 12) + (m[5] === 'PM' ? 12 : 0);
    slots.push({ date, min: h * 60 + +m[4], spots: +(m[2] || m[1]), minPlayers: +m[1], price: +m[6], holes: +m[7] });
  }
  return slots;
}

// Each row is one open player-spot at a tee time ("Date":"20261205","Time":"0720","Slots":1,"SlotsBooked":0). Count the rows per time.
export function eagleSlots(rows, date) {
  const ymd = date.replace(/-/g, ''); const byTime = new Map();
  for (const r of rows || []) {
    if (r.Date !== ymd || r.ReserveOnline === 0 || !/^\d{4}$/.test(r.Time || '')) continue;
    const free = Math.max(0, (Number(r.Slots) || 0) - (Number(r.SlotsBooked) || 0)); if (!free) continue;
    const min = +r.Time.slice(0, 2) * 60 + +r.Time.slice(2);
    const o = byTime.get(min) || { date, min, spots: 0, minPlayers: 1, price: null, holes: 18 };
    o.spots += free;
    const p18 = Number(r.EighteenFee) + Number(r.CarriageEighteenFee || 0); if (p18 > 0) o.price = Math.round(p18 * 100) / 100;
    byTime.set(min, o);
  }
  return [...byTime.values()].map((o) => ({ ...o, spots: Math.min(o.spots, 4) })).sort((a, b) => a.min - b.min);
}

export const adapters = {
  async golfnow(ctx, src, date, players) {
    const q = players > 4 ? 2 : Math.min(Math.max(players, 1), 4);
    const PR = { Any: [1, 4], One: [1, 1], Two: [2, 2], Three: [3, 3], Four: [4, 4], OneToTwo: [1, 2], OneToThree: [1, 3], TwoToFour: [2, 4], TwoToThree: [2, 3], ThreeToFour: [3, 4] };
    const facs = src.facilities || [{ id: src.facility }];
    const slots = []; const caps = []; let book = null; const raw = []; const seen = [];
    for (const f of facs) {
      const url = `https://www.golfnow.com/tee-times/facility/${f.id}/search#date=${golfnowDate(date)}&quantity=${q}`;
      const c = await capture(ctx, url, { match: /tee-time-search-results/i, settleMs: 5000 });
      const seenT = new Set(); let n = 0;
      // GolfNow returns nearby facilities too; keep only this facility's tee times.
      for (const r of c.raw) for (const t of r.body?.ttResults?.teeTimes || []) {
        if (t.facility?.facilityId && t.facility.facilityId !== f.id) continue;
        const tp = golfnowTime(t.time ?? t.teeTime ?? t.dateTime ?? t.formattedTime, date);
        if (!tp || (tp.date && tp.date !== date) || seenT.has(tp.min)) continue;
        seenT.add(tp.min); n++;
        const rates = t.teeTimeRates || [];
        let lo = 4, hi = 0;
        for (const rt of rates) { const pr = PR[rt.playerRule] || [1, 4]; lo = Math.min(lo, pr[0]); hi = Math.max(hi, pr[1]); }
        if (t.maxPlayers) hi = t.maxPlayers;
        const prices = rates.map((rt) => rt.singlePlayerPrice?.greensFees?.value).filter((x) => x > 0);
        slots.push({ date, min: tp.min, spots: hi || null, minPlayers: rates.length ? lo : null, price: prices.length ? Math.min(...prices) : null, holes: rates[0]?.holeCount ?? null, sub: f.sub || null });
      }
      raw.push(...c.raw); seen.push(...(c.seen || []));
      if (n && !book) book = url;
      caps.push(c);
    }
    const main = caps.find((c) => c.status === 'ok') || caps[caps.length - 1];
    for (const c of caps) if (c !== main) await c.page?.close().catch(() => {});
    main.raw = raw; main.seen = seen;
    return done(main, slots, book || `https://www.golfnow.com/tee-times/facility/${facs[0].id}/search#date=${golfnowDate(date)}&quantity=${q}`);
  },

  async foreup(ctx, src, date) {
    const book = src.book || `https://foreupsoftware.com/index.php/booking/${src.courseId}/${src.scheduleId}#/teetimes`;
    const c = await capture(ctx, book, {
      match: /api\/booking\/times/i,
      after: async (page, raw) => {
        // Pull booking classes embedded in the page; try "public"-type first, then none.
        const html = await page.content();
        const classes = [...html.matchAll(/"booking_class_id"\s*:\s*"?(\d+)"?[^{}]*?"name"\s*:\s*"([^"]+)"/g)].map((m) => ({ id: m[1], name: m[2] }));
        raw.push({ url: 'booking-classes', status: 0, body: { classes } });
        // Public-type classes first. Never use classes meant for a restricted group (seniors, members, residents, passholders).
        const pub = /public|non.?res|standard|online|general|regular|tee time/i, restricted = /senior|member|pass|resident|players club|employee|junior|league|military|student/i;
        const open = classes.filter((k) => !restricted.test(k.name) || /non.?res/i.test(k.name));
        const ordered = [...open.filter((k) => pub.test(k.name)), ...open.filter((k) => !pub.test(k.name)), ...(classes.length ? [] : [{ id: '', name: 'none' }])];
        for (const k of ordered.slice(0, 4)) {
          const api = `/index.php/api/booking/times?time=all&date=${mdy(date)}&holes=all&players=0&booking_class=${k.id}&schedule_id=${src.scheduleId}&schedule_ids%5B%5D=${src.scheduleId}&specials_only=0&api_key=no_limits`;
          const res = await page.evaluate(async (u) => { const r = await fetch(u, { credentials: 'include', headers: { 'api-key': 'no_limits', 'x-fu-golfer-location': 'foreup' } }); const t = await r.text(); try { return { s: r.status, j: JSON.parse(t) }; } catch { return { s: r.status, t: t.slice(0, 300) }; } }, api);
          if (res.j !== undefined) { raw.push({ url: api, status: res.s, bookingClass: k.name, target: true, body: res.j }); if (Array.isArray(res.j) && res.j.length) break; }
        }
      },
    });
    // Only our own requests count (the page also loads today's sheet by itself). Times from a special class carry its name.
    const slots = c.raw.filter((r) => r.target && Array.isArray(r.body)).flatMap((r) => extractSlots(r.body, date).map((s) => ({ ...s, rate: /priority/i.test(r.bookingClass || '') ? 'priority booking, extra fee' : null })))
      .filter((s) => !s.date || s.date === date).map((s) => ({ ...s, date }));
    const times = c.raw.filter((r) => /api\/booking\/times/.test(r.url));
    const gotList = times.some((r) => Array.isArray(r.body));
    const msg = times.find((r) => !Array.isArray(r.body))?.body;
    if (c.status === 'inconclusive' && times.length) c.status = 'ok';
    if (c.status === 'ok' && times.length && !gotList) { c.status = 'inconclusive'; }
    return done(c, slots, book, gotList ? '' : (msg ? String(msg.msg || JSON.stringify(msg)).slice(0, 160) : ''));
  },

  async teeitup(ctx, src, date) {
    const qs = new URLSearchParams({ date }); if (src.courseParam) qs.set('course', src.courseParam); if (src.holes) qs.set('holes', src.holes);
    const url = `${src.url}?${qs}`.replace(/%2C/g, ',');
    const c = await capture(ctx, url, { match: /tee-times|teetimes/i, settleMs: 5000 });
    let slots = slotsFrom(c.raw, date);
    if (src.subNames) slots = slots.map((s) => ({ ...s, sub: s.sub || src.subNames[String(s.subId)] || null }));
    return done(c, slots, url);
  },

  async cps(ctx, src, date) {
    const url = /prophetservices/.test(src.base) ? src.base : `${src.base}/onlineresweb/search-teetime?TeeOffTimeMin=0&TeeOffTimeMax=23`;
    const c = await capture(ctx, url, {
      match: /TeeTimes|teetime/i,
      rewrite: { pattern: /TeeTimes\?/i, fn: (u) => { const x = new URL(u); if (x.searchParams.has('searchDate')) { const old = x.searchParams.get('searchDate'); x.searchParams.set('searchDate', /^\d{4}-/.test(old) ? date : cpsDate(date)); } return x.toString(); } },
      settleMs: 6000,
    });
    // CPS returns { content: [...] } or { isSuccess, messageKey: 'NO_TEETIMES' }
    const empty = c.raw.find((r) => /NO_TEETIMES/i.test(JSON.stringify(r.body)));
    return done(c, slotsFrom(c.raw, date), src.book || url, empty ? 'CPS says NO_TEETIMES' : '');
  },

  async clubcaddie(ctx, src, date) {
    const url = `${src.url}/slots?date=${encodeURIComponent(mdy(date).replace(/-/g, '/'))}&player=1&ratetype=any`;
    let text = '';
    const hasTimes = (t) => /\d{1,2}:\d{2}\s*[AP]M\s*\n\s*\$/.test(t);
    const c = await capture(ctx, url, { settleMs: 3000, after: async (page) => {
      text = await page.innerText('body');
      if (!hasTimes(text)) { // first visit only sets up the session; load the day again
        await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(2000);
        text = await page.innerText('body');
      }
      if (!hasTimes(text)) {
        const btn = page.getByRole('button', { name: /search tee times/i }).first();
        if (await btn.count()) { await btn.click().catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(2500); text = await page.innerText('body'); }
      }
    } });
    c.text = text.slice(0, 6000);
    if (c.status === 'inconclusive' && text) c.status = 'ok';
    const slots = parseClubCaddie(text, date);
    // With no times for the day the site shows a "Use Time & Day Filters" placeholder (seen for dates past its short booking window).
    return done(c, slots, src.book || url, slots.length ? '' : (text ? 'no times posted for this date yet' : ''));
  },

  // Eagle Club Systems (Silsbee / Champion Ranch): one request returns every open player-spot for the whole booking window.
  async eagleclub(ctx, src, date) {
    const c = await capture(ctx, src.url, { match: /OnlineAppointmentRetrieve/i, settleMs: 3000 });
    const rows = c.raw.flatMap((r) => (r.body?.BG?.BoolSuccess !== false && Array.isArray(r.body?.LstAppointment)) ? r.body.LstAppointment : []);
    if (c.status === 'inconclusive' && c.raw.some((r) => Array.isArray(r.body?.LstAppointment))) c.status = 'ok';
    return done(c, eagleSlots(rows, date), src.book || src.url);
  },

  async ezlinks(ctx, src, date, players) {
    // Read-only: load the public search page, set the date the way a visitor would, read the list.
    const url = `${src.base}/index.html#/search`;
    let text = '';
    const c = await capture(ctx, url, {
      match: /\/api\//i, settleMs: 3000,
      after: async (page) => {
        const [y, m, d] = date.split('-');
        const want = `${m}/${d}/${y}`;
        // Try the date input if present; fall back to whatever day the page shows.
        await page.waitForSelector('input[placeholder="MM/DD/YYYY"]', { timeout: 15000 }).catch(() => {});
        const input = page.locator('input[placeholder="MM/DD/YYYY"]:visible').first();
        if (await input.count()) {
          await input.click({ clickCount: 3 }).catch(() => {});
          await input.fill(want).catch(() => {});
          await input.press('Enter').catch(() => {});
          await input.press('Tab').catch(() => {});
        }
        // wait for the list to finish loading
        for (let i = 0; i < 15; i++) { await page.waitForTimeout(1000); const t = await page.innerText('body'); if (!/Please Wait/i.test(t) && t.includes(want)) break; }
        text = await page.innerText('body');
        if (process.env.TIGERBOT_DEBUG_TEXT) console.log(`[ezlinks text ${date}]\n${text.slice(0, 2500)}`);
      },
    });
    const shown = (text.match(/(\d{2})\/(\d{2})\/(\d{4})\s*\//) || []).slice(1);
    const shownDate = shown.length ? `${shown[2]}-${shown[0]}-${shown[1]}` : null;
    const slots = [];
    if (!shownDate || shownDate === date) {
      for (const m of text.matchAll(/(\d{1,2}):(\d{2})\s*([AP]M)\s*\n\s*\$([\d.]+)\s*\n+\s*(\d)(?:\s*[–-]\s*(\d))?\s*Players?/g)) {
        const h = (+m[1] % 12) + (m[3] === 'PM' ? 12 : 0);
        slots.push({ date, min: h * 60 + +m[2], spots: +(m[6] || m[5]), minPlayers: +m[5], price: +m[4], holes: null });
      }
    }
    if (text && c.status !== 'error' && !/Just a moment|verify you are human/i.test(text)) c.status = 'ok';
    let extra = '';
    if (shownDate && shownDate !== date) { c.status = 'inconclusive'; extra = `page showed ${shownDate}, could not switch date`; }
    return done(c, slots, src.book || url, extra);
  },

  async chronogolf(ctx, src, date) {
    const url = `${src.url}/teetimes?date=${date}`;
    const c = await capture(ctx, url, { match: /teetimes|tee_times|tee-times/i, settleMs: 5000 });
    return done(c, slotsFrom(c.raw, date), url);
  },

  async teesnap(ctx, src, date, players) {
    const p = Math.min(Math.max(players, 1), 4);
    const url = `${src.base}/?date=${date}&players=${p}`;
    const c = await capture(ctx, url, {
      match: /teetimes-day/i, settleMs: 2000,
      after: async (page, raw) => {
        const api = new URL(src.base).hostname.replace('.teesnap.net', '.api.teesnap.net');
        const u = `https://${api}/api/bookingsite/teetimes-day?course=${src.courseId}&date=${date}&players=${p}&holes=18&addons=on`;
        const res = await page.evaluate(async (x) => { const r = await fetch(x); return { s: r.status, j: await r.json().catch(() => null) }; }, u);
        if (res.j) raw.push({ url: u, status: res.s, body: res.j, target: true });
      },
    });
    c.raw = c.raw.filter((r) => r.target);
    if (c.raw.length && c.status === 'inconclusive') c.status = 'ok';
    // TeeSnap: open spots = 4 minus golfers already booked in the front-nine section; held = full.
    const slots = [];
    for (const r of c.raw) {
      const tt = r.body?.teeTimes || {};
      const golfers = new Map((tt.bookings || []).map((b) => [b.bookingId, (b.golfers || []).length]));
      for (const t of tt.teeTimes || []) {
        const sec = (t.teeOffSections || []).find((s) => s.teeOff === 'FRONT_NINE') || (t.teeOffSections || [])[0];
        if (!sec || sec.isHeld) continue;
        const used = (sec.bookings || []).reduce((n, id) => n + (golfers.get(id) ?? 1), 0);
        const m = String(t.teeTime).match(/T(\d{2}):(\d{2})/);
        const pr = (t.prices || []).find((x) => x.roundType === 'EIGHTEEN_HOLE') || (t.prices || [])[0];
        if (m && used < 4) slots.push({ date, min: +m[1] * 60 + +m[2], spots: 4 - used, minPlayers: null, price: pr ? +pr.priceWithAddOn || +pr.price : null, holes: 18 });
      }
    }
    return done(c, slots, url);
  },

  async tenfore(ctx, src, date, players) {
    // Read-only: open the public tee sheet for the date and read what a visitor sees. Never solves challenges.
    const url = `${src.url}?date=${date}&players=${Math.min(Math.max(players, 1), 4)}`;
    let text = '';
    const c = await capture(ctx, url, { settleMs: 6000, after: async (page) => { text = await page.innerText('body'); } });
    if (process.env.TIGERBOT_DEBUG_TEXT) console.log(`[tenfore text ${src.courseId} ${date}]\n${text.slice(0, 3000)}`);
    const slots = [];
    // Verified card format: "8:20 AM\n18\n1-2\n$35.55\nRegular GF ..."
    for (const m of text.matchAll(/(\d{1,2}):(\d{2})\s*([AP]M)\s*\n\s*(\d{1,2})\s*\n\s*(\d)(?:\s*-\s*(\d))?\s*\n\s*\$([\d.]+)/g)) {
      const h = (+m[1] % 12) + (m[3] === 'PM' ? 12 : 0);
      slots.push({ date, min: h * 60 + +m[2], spots: +(m[6] || m[5]), minPlayers: +m[5], price: +m[7], holes: +m[4] });
    }
    const closed = /Course (and putting greens? )?closed|closed for overseeding/i.test(text);
    const none = /No tee times match|Call For Tee Time Availability|No online bookings/i.test(text);
    if (c.status !== 'error' && text && (slots.length || closed)) c.status = 'ok';
    else if (c.status !== 'error') {
      // From cloud servers TenFore hides inventory ("Call For Tee Time Availability") even on open days.
      c.status = 'blocked'; c.detail = 'tee sheet hidden from cloud servers — checked from home PC instead';
    }
    if (closed && !slots.length) return done(c, slots, url, 'course closed this date');
    return done(c, slots, url, none && !slots.length ? 'no times offered for this date' : '');
  },
};
