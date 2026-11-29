// Alerts. Two independent channels — either or both can be configured:
//  1) ntfy push: each person's own channel (sent locked by the app), or the owner's NTFY_TOPIC secret
//  2) Gmail SMTP: GMAIL_USER + GMAIL_APP_PASSWORD (+ ALERT_TO, SMS_TO email-to-text)

async function ntfy(subject, textBody, clickUrl, topic, email) {
  const NTFY_TOPIC = topic || process.env.NTFY_TOPIC;
  const NTFY_EMAIL = email || (topic ? '' : process.env.NTFY_EMAIL);
  const NTFY_SERVER = process.env.NTFY_SERVER || 'https://ntfy.sh';
  if (!NTFY_TOPIC) return false;
  const ascii = (s) => s.replace(/[^\x20-\x7E]/g, '').trim(); // HTTP headers must be ASCII
  const headers = { Title: ascii(subject) || 'TigerBot', Tags: 'golf', Priority: 'high' };
  if (clickUrl) headers.Click = clickUrl;
  if (NTFY_EMAIL) headers.Email = NTFY_EMAIL;
  const url = `${NTFY_SERVER}/${encodeURIComponent(NTFY_TOPIC)}`;
  let r = await fetch(url, { method: 'POST', headers, body: textBody.slice(0, 3900) });
  console.log(`[notify] ntfy push -> ${r.status} ${r.ok ? '' : (await r.text()).slice(0, 200)}`);
  if (!r.ok && headers.Email) { // email copy can be refused for anonymous senders; push without it
    delete headers.Email;
    r = await fetch(url, { method: 'POST', headers, body: textBody.slice(0, 3900) });
    console.log(`[notify] ntfy push (no email) -> ${r.status} ${r.ok ? '' : (await r.text()).slice(0, 200)}`);
  }
  return r.ok;
}

async function gmail(subject, textBody, htmlBody) {
  const { GMAIL_USER, GMAIL_APP_PASSWORD, ALERT_TO, SMS_TO } = process.env;
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD) return false;
  const nodemailer = (await import('nodemailer')).default;
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD } });
  const to = (ALERT_TO || GMAIL_USER).split(',').map((s) => s.trim()).filter(Boolean);
  await t.sendMail({ from: `TigerBot <${GMAIL_USER}>`, to, subject, text: textBody, html: htmlBody });
  if (SMS_TO) {
    const short = textBody.split('\n').filter(Boolean).slice(0, 6).join('\n').slice(0, 300);
    for (const addr of SMS_TO.split(',').map((s) => s.trim()).filter(Boolean)) {
      await t.sendMail({ from: GMAIL_USER, to: addr, subject: '', text: short }).catch((e) => console.log('[notify] sms failed', e.message));
    }
  }
  console.log('[notify] gmail sent');
  return true;
}

// opts.to = a person's unlocked alert details { t: channel, e: email }. Their alerts go only there, never to the owner's email/text.
// opts.locked = details were supplied but could not be opened: send nothing rather than alert the wrong person.
export async function sendAlert(subject, textBody, htmlBody, clickUrl, opts = {}) {
  if (opts.locked) { console.log('[notify] alert details could not be opened (is the TIGERBOT_KEY secret set?) — nothing sent'); return false; }
  const to = opts.to;
  const results = await Promise.allSettled([ntfy(subject, textBody, clickUrl, to?.t, to?.e), to ? false : gmail(subject, textBody, htmlBody)]);
  for (const r of results) if (r.status === 'rejected') console.log('[notify] failed:', r.reason?.message);
  const ok = results.some((r) => r.status === 'fulfilled' && r.value);
  if (!ok) console.log('[notify] no alert channel configured or all failed');
  return ok;
}
