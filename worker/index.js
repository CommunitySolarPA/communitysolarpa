// CommunitySolarPA Worker: serves the static site (dist/) and adds two jobs.
//
// 1. Sign-up alerts. MailerLite calls POST /api/mailerlite-webhook. When a subscriber
//    confirms (event subscriber.active), we email ALERT_TO with their ZIP, county and the
//    page they signed up on.
// 2. Weekly report. The cron in wrangler.jsonc (Mondays) pulls the list from the MailerLite
//    API and emails a summary: new confirmed, pending, unsubscribes, totals, counties, pages.
//
// Secrets (Cloudflare dashboard > Workers > communitysolarpa > Settings > Variables and Secrets):
//   MAILERLITE_API_KEY   MailerLite API token (read access is enough)
//   ML_WEBHOOK_SECRET    the secret MailerLite shows for the webhook
//   REPORT_TOKEN         optional; lets you send the report now: /api/signup-report?token=...
// Vars (wrangler.jsonc): ALERT_TO, ALERT_FROM.

import zips from '../public/data/pa-zips.json';

const ML_API = 'https://connect.mailerlite.com/api';
const UTILITY = {
  c: 'PECO', l: 'PPL', d: 'Duquesne Light', m: 'Met-Ed', e: 'Penelec', p: 'Penn Power', w: 'West Penn Power',
  u: 'UGI', z: "Citizens'", b: 'Wellsboro', k: 'Pike County', o: 'Rural co-op',
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/mailerlite-webhook') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      return handleWebhook(request, env);
    }
    if (url.pathname === '/api/signup-report') {
      if (!env.REPORT_TOKEN || url.searchParams.get('token') !== env.REPORT_TOKEN) {
        return new Response('Not found', { status: 404 });
      }
      await sendWeeklyReport(env);
      return new Response('Report sent.', { status: 200 });
    }
    if (url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendWeeklyReport(env));
  },
};

// ---------- Webhook ----------

async function handleWebhook(request, env) {
  const raw = await request.text();
  const ok = await verifySignature(raw, request.headers.get('Signature'), env.ML_WEBHOOK_SECRET);
  if (!ok) return new Response('Bad signature', { status: 401 });

  let body;
  try { body = JSON.parse(raw); } catch { return new Response('Bad JSON', { status: 400 }); }

  // MailerLite sends either one event (flat: subscriber fields + `event`) or a batch ({ events: [...] }).
  const events = Array.isArray(body.events) ? body.events : [body];
  for (const ev of events) {
    const type = ev.event || ev.type;
    const sub = ev.subscriber || ev;
    if (type === 'subscriber.active' && sub && sub.email) {
      await sendEmail(env, {
        subject: `New CommunitySolarPA sign-up: ${placeFor(sub).label}`,
        text: alertText(sub),
      });
    }
  }
  // Any 2xx tells MailerLite the delivery worked; a failure above throws and MailerLite retries.
  return new Response('ok', { status: 200 });
}

async function verifySignature(raw, header, secret) {
  if (!header || !secret) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const given = header.trim().toLowerCase();
  if (given.length !== hex.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

function field(sub, name) {
  const f = sub.fields || {};
  return (f[name] ?? '').toString().trim();
}

function placeFor(sub) {
  const zip = field(sub, 'z_i_p').slice(0, 5);
  const z = zips[zip];
  if (!z) return { zip, county: null, utility: null, label: zip ? `ZIP ${zip} (outside PA list)` : 'no ZIP' };
  const [city, county, code] = z;
  const utility = UTILITY[(code || '').replace('?', '')] || null;
  return { zip, city, county, utility, label: `${city}, ${county} County` };
}

function alertText(sub) {
  const p = placeFor(sub);
  const lines = [
    'Someone just confirmed their sign-up for CommunitySolarPA updates.',
    '',
    `Email:    ${sub.email}`,
    `ZIP:      ${p.zip || 'not given'}${p.city ? ` (${p.city})` : ''}`,
    `County:   ${p.county ? p.county + ' County' : 'unknown'}`,
    `Utility:  ${p.utility || 'unknown'}`,
    `Page:     ${field(sub, 'signup_page') || 'not recorded'}`,
    `Source:   ${field(sub, 'signup_source') || 'not recorded'}`,
    `Confirmed: ${fmtTime(sub.opted_in_at || sub.subscribed_at || sub.updated_at)}`,
    '',
    'Weekly totals arrive Monday morning.',
  ];
  return lines.join('\n');
}

// ---------- Weekly report ----------

async function fetchAll(env, status) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 50; page++) {
    const qs = new URLSearchParams({ 'filter[status]': status, limit: '1000' });
    if (cursor) qs.set('cursor', cursor);
    const res = await fetch(`${ML_API}/subscribers?${qs}`, {
      headers: { Authorization: `Bearer ${env.MAILERLITE_API_KEY}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`MailerLite ${status} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    out.push(...(json.data || []));
    cursor = json.meta && json.meta.next_cursor;
    if (!cursor) break;
  }
  return out;
}

const DAY = 86400000;
const toMs = (s) => (s ? Date.parse(s.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z')) : NaN);
const inRange = (ms, from, to) => ms >= from && ms < to;

async function sendWeeklyReport(env) {
  const now = Date.now();
  const weekStart = now - 7 * DAY;
  const prevStart = now - 14 * DAY;

  let active, pending, unsubscribed;
  try {
    [active, pending, unsubscribed] = await Promise.all([
      fetchAll(env, 'active'), fetchAll(env, 'unconfirmed'), fetchAll(env, 'unsubscribed'),
    ]);
  } catch (err) {
    await sendEmail(env, {
      subject: 'CommunitySolarPA weekly report failed',
      text: `The weekly sign-up report couldn't read MailerLite.\n\n${err.message}\n\nCheck the MAILERLITE_API_KEY secret on the communitysolarpa Worker.`,
    });
    return;
  }

  const confirmedAt = (s) => toMs(s.opted_in_at || s.subscribed_at || s.created_at);
  const newThis = active.filter((s) => inRange(confirmedAt(s), weekStart, now));
  const newPrev = active.filter((s) => inRange(confirmedAt(s), prevStart, weekStart));
  const pendThis = pending.filter((s) => inRange(toMs(s.created_at), weekStart, now));
  const stale = pending.filter((s) => toMs(s.created_at) < now - 3 * DAY);
  const unsubThis = unsubscribed.filter((s) => inRange(toMs(s.unsubscribed_at || s.updated_at), weekStart, now));

  // Confirmation rate: people who signed up 3 to 30 days ago, and how many confirmed.
  const cohort = [...active, ...pending].filter((s) => inRange(toMs(s.created_at), now - 30 * DAY, now - 3 * DAY));
  const cohortConfirmed = cohort.filter((s) => s.status === 'active').length;
  const rate = cohort.length ? Math.round((cohortConfirmed / cohort.length) * 100) + '%' : 'n/a (no sign-ups 3 to 30 days ago)';

  // Last 6 weeks of confirmed sign-ups.
  const weeks = [];
  for (let i = 5; i >= 0; i--) {
    const to = now - i * 7 * DAY, from = to - 7 * DAY;
    weeks.push({ label: shortDate(from), n: active.filter((s) => inRange(confirmedAt(s), from, to)).length });
  }

  const top = (list, keyFn, n = 8) => {
    const m = new Map();
    for (const s of list) { const k = keyFn(s) || 'unknown'; m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  };
  const countyOf = (s) => { const p = placeFor(s); return p.county ? p.county + ' County' : (p.zip ? 'Outside PA list' : 'No ZIP'); };
  const utilityOf = (s) => placeFor(s).utility;
  const pageOf = (s) => field(s, 'signup_page');
  const sourceOf = (s) => field(s, 'signup_source');

  const change = newThis.length - newPrev.length;
  const rows = (pairs) => (pairs.length ? pairs.map(([k, v]) => `  ${String(v).padStart(4)}  ${k}`).join('\n') : '  (none)');

  const text = [
    `CommunitySolarPA sign-ups, week ending ${longDate(now)}`,
    '',
    'THIS WEEK',
    `  New confirmed subscribers:   ${newThis.length}  (${change >= 0 ? '+' : ''}${change} vs. prior week's ${newPrev.length})`,
    `  Signed up, not yet confirmed: ${pendThis.length}`,
    `  Unsubscribed:                ${unsubThis.length}`,
    '',
    'LIST TOTALS',
    `  Active subscribers:          ${active.length}`,
    `  Waiting to confirm:          ${pending.length}  (${stale.length} for more than 3 days)`,
    `  Unsubscribed, all time:      ${unsubscribed.length}`,
    `  Confirmation rate:           ${rate}`,
    '',
    'CONFIRMED SIGN-UPS BY WEEK (week starting)',
    weeks.map((w) => `  ${w.label.padEnd(7)} ${'#'.repeat(Math.min(w.n, 40))} ${w.n}`).join('\n'),
    '',
    'THIS WEEK BY COUNTY',
    rows(top(newThis, countyOf)),
    '',
    'ALL ACTIVE BY COUNTY (top 8)',
    rows(top(active, countyOf)),
    '',
    'ALL ACTIVE BY UTILITY',
    rows(top(active, utilityOf, 12)),
    '',
    'THIS WEEK BY SIGN-UP PAGE',
    rows(top(newThis, pageOf)),
    '',
    'THIS WEEK BY SOURCE',
    rows(top(newThis, sourceOf)),
    '',
    'Pages and sources show "unknown" for people who signed up before page tracking started in December 2026.',
    'Full list: https://dashboard.mailerlite.com/subscribers',
  ].join('\n');

  await sendEmail(env, { subject: `CommunitySolarPA weekly: ${newThis.length} new, ${active.length} total`, text });
}

// ---------- Helpers ----------

async function sendEmail(env, { subject, text }) {
  await env.EMAIL.send({
    to: env.ALERT_TO,
    from: { email: env.ALERT_FROM, name: 'CommunitySolarPA alerts' },
    subject,
    text,
  });
}

function fmtTime(s) {
  const ms = toMs(s);
  if (Number.isNaN(ms)) return 'just now';
  return new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET';
}
function shortDate(ms) {
  return new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });
}
function longDate(ms) {
  return new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' });
}
