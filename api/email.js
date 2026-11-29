/* CM Padel Academy: automatic emails.

   This one file runs on Vercel as /api/email and does three jobs:
   1. Waitlists. After any booking change, the app asks this file to check that court or match.
      Anyone who has just joined a waitlist, or has just moved up from one, gets an email and a
      message in the app's Messages. It works from what is really in the database, so the same
      change never sends twice.
   2. Monthly report. On the 1st of every month Vercel calls this file (see vercel.json) and every
      coach gets last month's analytics by email, with a spreadsheet (CSV) of every player attached.
   3. "Email me this month so far" button in the coach's Analytics tab.

   Settings it needs in Vercel → Project → Settings → Environment Variables:
     FIREBASE_SERVICE_ACCOUNT  the whole private key file from Firebase (Project settings → Service accounts)
     GMAIL_USER                the Gmail address the emails come from
     GMAIL_APP_PASSWORD        a 16-letter Google app password for that Gmail (not the normal password)
     CRON_SECRET               optional: any long random text, so only Vercel can start the monthly email
*/
const nodemailer = require('nodemailer');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

const SITE = (process.env.SITE_URL || 'https://cmpadelacad.vercel.app').replace(/\/$/, '');
const ACADEMY = 'CM Padel Academy';
const SYSTEM = 'system';
const DUBAI = 4 * 3600e3;            // Dubai is UTC+4 all year
const DAY = 24 * 3600e3;
const PER_COURT = 4, WAIT_MAX = 4, CANCEL_HOURS = 12;
/* Same fixed schedule as the app. */
const SESSIONS = {
  mon: { title: 'Ladies Academy', dow: 1, time: '08:30', dur: 90, price: 135, courts: [['D+'], ['D+']] },
  wed: { title: 'Ladies Academy', dow: 3, time: '10:00', dur: 90, price: 135, courts: [['D+'], ['D+'], ['C-', 'C']] },
  fri: { title: 'High Performance Training', dow: 5, time: '08:30', dur: 120, price: 180, courts: [['C', 'C+'], ['C', 'C+'], ['C', 'C+']] },
};
const ORDER = ['mon', 'wed', 'fri'];

/* ---------- connections ---------- */
let deps = null;
function setup() {
  if (deps) return deps;
  let db = null, auth = null, fbError = null;
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set in Vercel.');
    let sa;
    try { sa = JSON.parse(raw); } catch (e) { throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid. Paste the whole key file, from { to }.'); }
    if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
    const app = getApps()[0] || initializeApp({ credential: cert(sa) });
    db = getFirestore(app); auth = getAuth(app);
  } catch (e) { fbError = e.message; }
  const user = (process.env.GMAIL_USER || '').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  const mailer = user && pass ? nodemailer.createTransport({ service: 'gmail', auth: { user, pass } }) : null;
  deps = { db, auth, mailer, from: user, fbError };
  return deps;
}

/* ---------- dates (all in Dubai time) ---------- */
const pad = n => String(n).padStart(2, '0');
const ymdUTC = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const todayYmd = now => ymdUTC(new Date(now + DUBAI));
const dateOf = ymd => new Date(ymd + 'T00:00:00Z');
const startMs = (ymd, time) => { const [y, m, d] = ymd.split('-').map(Number), [h, mi] = time.split(':').map(Number); return Date.UTC(y, m - 1, d, h, mi) - DUBAI; };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const shortDay = ymd => { const d = dateOf(ymd); return `${DAYS[d.getUTCDay()].slice(0, 3)} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`; };
const longDay = ymd => { const d = dateOf(ymd); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const clock = t => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`; };
const addMin = (t, min) => { const [h, m] = t.split(':').map(Number), x = h * 60 + m + min; return `${pad(Math.floor(x / 60) % 24)}:${pad(x % 60)}`; };
const span = (time, dur) => `${clock(time)} – ${clock(addMin(time, dur))}`;
const range = levels => (levels || []).join('/');
function month(y, m) {           // m is 0-based and may overflow; Date.UTC tidies it up
  const s = new Date(Date.UTC(y, m, 1)), e = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1));
  return { start: ymdUTC(s), end: ymdUTC(e), key: ymdUTC(s).slice(0, 7), label: `${MONTHS[s.getUTCMonth()]} ${s.getUTCFullYear()}` };
}
function lastMonth(now) { const t = new Date(now + DUBAI); return month(t.getUTCFullYear(), t.getUTCMonth() - 1); }
function monthSoFar(now) {
  const t = new Date(now + DUBAI), r = month(t.getUTCFullYear(), t.getUTCMonth());
  const tomorrow = ymdUTC(new Date(now + DUBAI + DAY));
  return { ...r, end: tomorrow < r.end ? tomorrow : r.end, label: `${r.label}, 1–${t.getUTCDate()} ${MONTHS[t.getUTCMonth()].slice(0, 3)} so far` };
}
function datesBetween(start, end) { const out = []; for (let d = dateOf(start); ymdUTC(d) < end; d = new Date(d.getTime() + DAY)) out.push(ymdUTC(d)); return out; }

/* ---------- email layout ---------- */
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const INK = '#15160c', GREEN = '#b9cc7e', DEEP = '#4f6b1f', LINE = '#e3e6d8', SOFT = '#f4f6ee', MUTED = '#5d6152';
function layout(title, body, footer) {
  return `<!doctype html><html><body style="margin:0;background:${SOFT};font-family:Helvetica,Arial,sans-serif;color:${INK}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SOFT};padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid ${LINE};border-radius:12px;overflow:hidden">
<tr><td style="background:${INK};padding:18px 24px;color:#ffffff;font-size:13px;letter-spacing:3px;font-weight:bold">CM&nbsp;PADEL&nbsp;ACADEMY</td></tr>
<tr><td style="height:4px;background:${GREEN}"></td></tr>
<tr><td style="padding:26px 24px 8px"><h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:${INK}">${esc(title)}</h1>${body}</td></tr>
<tr><td style="padding:8px 24px 26px"><a href="${SITE}" style="display:inline-block;background:${GREEN};color:${INK};text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px">Open CM Padel Academy</a></td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid ${LINE};font-size:12px;line-height:1.5;color:${MUTED}">${footer}</td></tr>
</table></td></tr></table></body></html>`;
}
const p = (html, extra = '') => `<p style="margin:0 0 12px;font-size:15px;line-height:1.55${extra}">${html}</p>`;
const detailRows = rows => `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:6px 0 16px;border:1px solid ${LINE};border-radius:8px;border-collapse:separate">${rows.map(([k, v], i) =>
  `<tr><td style="padding:10px 14px;font-size:13px;color:${MUTED};width:34%;${i ? `border-top:1px solid ${LINE}` : ''}">${esc(k)}</td><td style="padding:10px 14px;font-size:14px;font-weight:bold;${i ? `border-top:1px solid ${LINE}` : ''}">${esc(v)}</td></tr>`).join('')}</table>`;
const PLAYER_FOOTER = `You're getting this because you have a player account at ${ACADEMY}. To stop these emails, open the app, go to <b>Account</b> and untick <i>Email me about waitlists</i>.`;

/* ---------- 1. waitlist emails and messages ---------- */
function describe(col, id, d) {
  if (col === 'bookings') {
    const s = SESSIONS[d.wid]; if (!s || !d.date || d.court == null) return null;
    const court = +d.court, levels = (s.courts[court] || []);
    return { title: s.title, date: d.date, time: s.time, dur: s.dur, price: s.price, where: `Court ${court + 1}`, levels, cap: PER_COURT,
      label: `Court ${court + 1}, ${s.title}, ${shortDay(d.date)} ${span(s.time, s.dur)}` };
  }
  if (!d.date || !d.time || d.cancelled) return null;
  return { title: d.title || 'Coach match', date: d.date, time: d.time, dur: d.dur || 90, price: d.price, where: d.byName ? `With ${d.byName}` : 'Coach match', levels: d.levels || [], cap: d.spots,
    label: `${d.title || 'Coach match'}, ${shortDay(d.date)} ${span(d.time, d.dur || 90)}` };
}
function waitlistMail(name, ev, pos) {
  const subject = `You're on the waitlist: ${ev.title}, ${shortDay(ev.date)}`;
  const body = p(`Hi ${esc(name || 'there')},`) +
    p(`That session is full, so you're <b>#${pos} of ${WAIT_MAX}</b> on the waitlist. If a spot opens, you'll move up and be booked automatically, and we'll email you.`) +
    detailRows([['Session', ev.title], ['When', `${longDay(ev.date)}, ${span(ev.time, ev.dur)}`], ['Court', ev.where], ['Level', range(ev.levels)], ['Price', ev.price != null ? `AED ${ev.price} per person` : '—']]) +
    p(`Changed your mind? Open the app and tap <b>Leave waitlist</b>.`, `;color:${MUTED};font-size:14px`);
  const text = `Hi ${name || 'there'},\n\nThat session is full, so you're #${pos} of ${WAIT_MAX} on the waitlist for ${ev.label}. If a spot opens, you'll move up and be booked automatically, and we'll email you.\n\n${SITE}`;
  return { subject, html: layout(`You're #${pos} on the waitlist`, body, PLAYER_FOOTER), text };
}
function movedUpMail(name, ev, now) {
  const hrs = (startMs(ev.date, ev.time) - now) / 3600e3;
  const cancelNote = hrs >= CANCEL_HOURS
    ? `Can't make it? Cancel in the app at least ${CANCEL_HOURS} hours before the start so the next player gets your spot.`
    : `The session starts in less than ${CANCEL_HOURS} hours, so it can't be cancelled in the app any more. Message your coach if you can't make it.`;
  const subject = `You're in! ${ev.title}, ${shortDay(ev.date)}`;
  const body = p(`Hi ${esc(name || 'there')},`) +
    p(`Good news: a spot opened up. You've moved up from the waitlist and <b>you're now booked</b>.`) +
    detailRows([['Session', ev.title], ['When', `${longDay(ev.date)}, ${span(ev.time, ev.dur)}`], ['Court', ev.where], ['Level', range(ev.levels)], ['Price', ev.price != null ? `AED ${ev.price} per person` : '—']]) +
    p(esc(cancelNote), `;color:${MUTED};font-size:14px`);
  const text = `Hi ${name || 'there'},\n\nGood news: a spot opened up on ${ev.label}. You've moved up from the waitlist and you're now booked.\n\n${cancelNote}\n\n${SITE}`;
  return { subject, html: layout("You're in: a spot opened up", body, PLAYER_FOOTER), text };
}

async function sync(d, col, id, now) {
  const ref = d.db.collection(col).doc(id), logRef = d.db.collection('mailLog').doc(`${col}_${id}`);
  const r = await d.db.runTransaction(async tx => {
    const [s, l] = await Promise.all([tx.get(ref), tx.get(logRef)]);
    if (!s.exists) { if (l.exists) tx.delete(logRef); return null; }
    const cur = s.data(), prev = l.exists ? l.data() : { in: [], wait: [] };
    const curIn = cur.in || [], curWait = cur.wait || [], pIn = prev.in || [], pWait = prev.wait || [];
    tx.set(logRef, { in: curIn, wait: curWait, at: now });
    return {
      cur,
      joined: curWait.filter(u => !pWait.includes(u) && !pIn.includes(u)).map(u => [u, curWait.indexOf(u) + 1]),
      movedUp: curIn.filter(u => pWait.includes(u)),
    };
  });
  if (!r) return { ok: true, note: 'gone' };
  const ev = describe(col, id, r.cur);
  if (!ev || startMs(ev.date, ev.time) <= now) return { ok: true, note: 'past or cancelled' };
  const targets = [...r.joined.map(([u, pos]) => ({ u, kind: 'waitlist', pos })), ...r.movedUp.map(u => ({ u, kind: 'movedup' }))];
  if (!targets.length) return { ok: true, waitlisted: 0, movedUp: 0, emailed: 0 };

  const snaps = await d.db.getAll(...targets.map(t => d.db.collection('users').doc(t.u)));
  const people = Object.fromEntries(snaps.map(s => [s.id, s.exists ? s.data() : null]));
  const batch = d.db.batch();
  for (const t of targets) {
    const who = people[t.u] || {};
    const text = t.kind === 'waitlist'
      ? `You're #${t.pos} of ${WAIT_MAX} on the waitlist for ${ev.label}. If a spot opens, you'll move up and be booked automatically.`
      : `A spot opened on ${ev.label}. You've moved up from the waitlist and are now booked.`;
    batch.set(d.db.collection('messages').doc(), { from: SYSTEM, fromName: ACADEMY, by: SYSTEM, private: true, audience: ['u:' + t.u],
      to: { type: 'player', id: t.u, name: who.name || '' }, text, at: now, read: [], kind: t.kind });
  }
  await batch.commit();

  let emailed = 0; const failed = [];
  if (d.mailer) {
    for (const t of targets) {
      const who = people[t.u];
      if (!who || !who.email || who.mailWaitlist === false) continue;
      const m = t.kind === 'waitlist' ? waitlistMail(who.name, ev, t.pos) : movedUpMail(who.name, ev, now);
      try { await d.mailer.sendMail({ from: `"${ACADEMY}" <${d.from}>`, to: who.email, subject: m.subject, html: m.html, text: m.text }); emailed++; }
      catch (e) { console.error('email failed', t.u, e && e.message); failed.push(t.u); }
    }
  }
  return { ok: true, waitlisted: r.joined.length, movedUp: r.movedUp.length, emailed, failed: failed.length, gmail: !!d.mailer };
}

/* ---------- 2. monthly report ---------- */
const millis = v => typeof v === 'number' ? v : v && typeof v.toMillis === 'function' ? v.toMillis() : 0;
async function buildReport(d, period) {
  const [usersSnap, bookSnap, matchSnap] = await Promise.all([
    d.db.collection('users').get(),
    d.db.collection('bookings').where('date', '>=', period.start).where('date', '<', period.end).get(),
    d.db.collection('matches').where('date', '>=', period.start).where('date', '<', period.end).get(),
  ]);
  const users = usersSnap.docs.map(s => ({ id: s.id, ...s.data() }));
  const players = users.filter(u => u.role !== 'coach');
  const known = new Set(users.map(u => u.id));
  const per = Object.fromEntries(players.map(u => [u.id, { group: 0, matches: 0, value: 0 }]));
  const dates = datesBetween(period.start, period.end);

  const sessions = ORDER.map(k => {
    const s = SESSIONS[k], days = dates.filter(x => dateOf(x).getUTCDay() === s.dow);
    return { k, s, days: days.length, cap: days.length * s.courts.length * PER_COURT, booked: 0, wait: 0 };
  });
  for (const b of bookSnap.docs.map(x => x.data())) {
    const row = sessions.find(r => r.k === b.wid); if (!row) continue;
    const ins = (b.in || []).filter(u => known.has(u));
    row.booked += ins.length; row.wait += (b.wait || []).filter(u => known.has(u)).length;
    ins.forEach(u => { if (per[u]) { per[u].group++; per[u].value += row.s.price; } });
  }
  const matches = matchSnap.docs.map(x => x.data()).filter(m => !m.cancelled);
  let mBooked = 0, mCap = 0;
  for (const m of matches) {
    const ins = (m.in || []).filter(u => known.has(u)); mBooked += ins.length; mCap += m.spots || 0;
    ins.forEach(u => { if (per[u]) { per[u].matches++; per[u].value += +m.price || 0; } });
  }
  const cap = sessions.reduce((a, r) => a + r.cap, 0), booked = sessions.reduce((a, r) => a + r.booked, 0);
  const waits = sessions.reduce((a, r) => a + r.wait, 0);
  const fill = cap ? Math.round(booked / cap * 100) : 0;
  const active = players.filter(u => per[u.id].group + per[u.id].matches > 0).length;
  const joined = players.filter(u => { const t = millis(u.createdAt); return t && ymdUTC(new Date(t + DUBAI)) >= period.start && ymdUTC(new Date(t + DUBAI)) < period.end; }).length;
  const rows = players.map(u => ({ u, ...per[u.id], total: per[u.id].group + per[u.id].matches }))
    .sort((a, b) => b.total - a.total || String(a.u.name || '').localeCompare(String(b.u.name || '')));
  const levels = ['D-', 'D', 'D+', 'C-', 'C', 'C+'].map(l => [l, players.filter(u => u.level === l).length]).filter(([, n]) => n);
  const noLevel = players.filter(u => !u.level).length;

  /* email */
  const tile = (v, k) => `<td style="width:25%;padding:12px 10px;background:${SOFT};border-radius:8px;vertical-align:top"><div style="font-size:22px;font-weight:bold;color:${INK}">${v}</div><div style="font-size:12px;color:${MUTED};margin-top:2px">${k}</div></td>`;
  const th = (t, right) => `<th style="padding:8px 10px;font-size:12px;color:${MUTED};text-align:${right ? 'right' : 'left'};border-bottom:2px solid ${LINE};font-weight:bold">${t}</th>`;
  const td = (t, right, bold) => `<td style="padding:8px 10px;font-size:13px;text-align:${right ? 'right' : 'left'};border-bottom:1px solid ${LINE}${bold ? ';font-weight:bold' : ''}">${t}</td>`;
  const bar = pct => `<div style="background:${LINE};border-radius:4px;height:8px;width:100%"><div style="background:${DEEP};border-radius:4px;height:8px;width:${Math.min(100, pct)}%"></div></div>`;
  const h2 = t => `<h2 style="margin:22px 0 8px;font-size:16px;color:${INK}">${t}</h2>`;

  const sessTable = `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse">
    <tr>${th('Session')}${th('Dates', 1)}${th('Booked', 1)}${th('Fill')}${th('Waitlisted', 1)}</tr>
    ${sessions.map(r => { const pct = r.cap ? Math.round(r.booked / r.cap * 100) : 0;
      return `<tr>${td(`<b>${esc(r.s.title)}</b><br><span style="color:${MUTED};font-size:12px">${DAYS[r.s.dow]} ${span(r.s.time, r.s.dur)} · ${r.s.courts.length} courts · AED ${r.s.price}</span>`)}${td(r.days, 1)}${td(`${r.booked}/${r.cap}`, 1)}<td style="padding:8px 10px;border-bottom:1px solid ${LINE};width:22%">${bar(pct)}<div style="font-size:11px;color:${MUTED};margin-top:3px">${pct}%</div></td>${td(r.wait, 1)}</tr>`; }).join('')}
    ${matches.length ? `<tr>${td(`<b>Coach matches</b><br><span style="color:${MUTED};font-size:12px">${matches.length} match${matches.length > 1 ? 'es' : ''}</span>`)}${td(matches.length, 1)}${td(`${mBooked}/${mCap}`, 1)}<td style="padding:8px 10px;border-bottom:1px solid ${LINE}">${bar(mCap ? Math.round(mBooked / mCap * 100) : 0)}<div style="font-size:11px;color:${MUTED};margin-top:3px">${mCap ? Math.round(mBooked / mCap * 100) : 0}%</div></td>${td('—', 1)}</tr>` : ''}
  </table>`;
  const playerTable = rows.length ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse">
    <tr>${th('Player')}${th('Level')}${th('Group', 1)}${th('Matches', 1)}${th('Total', 1)}${th('Value', 1)}</tr>
    ${rows.map(r => `<tr${r.total ? '' : ` style="color:${MUTED}"`}>${td(esc(r.u.name || r.u.email || 'Player'))}${td(esc(r.u.level || '—'))}${td(r.group, 1)}${td(r.matches, 1)}${td(r.total, 1, 1)}${td(r.value ? `AED ${r.value.toLocaleString('en-US')}` : '—', 1)}</tr>`).join('')}
  </table>` : p('No players yet.');
  const body = p(`Here's how the academy did in <b>${esc(period.label)}</b>.`) +
    `<table role="presentation" cellpadding="0" cellspacing="6" style="width:100%;margin:4px -6px 4px"><tr>${tile(fill + '%', 'Average fill')}${tile(`${booked}/${cap}`, 'Group spots booked')}${tile(active, 'Active players')}${tile(matches.length, 'Coach matches')}</tr></table>` +
    h2('Group training') + sessTable +
    h2('Every player') + playerTable +
    p(`<span style="font-size:12px;color:${MUTED}">Counts only sessions where the player was booked, not waitlisted. "Value" is sessions × the listed price, to help with packages and payments. ${players.length} players in total (${joined} new this month)${levels.length ? `: ${levels.map(([l, n]) => `${n} at ${l}`).join(', ')}${noLevel ? `, ${noLevel} without a level` : ''}` : ''}. ${waits === 1 ? '1 person was' : `${waits} people were`} still on a waitlist. The attached spreadsheet has the same player list.</span>`, ';margin-top:12px');
  const html = layout(`Monthly report: ${period.label}`, body, `Sent automatically to every coach at ${ACADEMY} on the 1st of each month. A coach can turn it off under <b>Account</b> in the app.`);
  const text = `${ACADEMY} monthly report: ${period.label}\n\nAverage fill ${fill}% (${booked}/${cap} group spots), ${active} active players, ${matches.length} coach matches.\n\n` +
    sessions.map(r => `${r.s.title} (${DAYS[r.s.dow]}): ${r.booked}/${r.cap} booked over ${r.days} dates, ${r.wait} waitlisted`).join('\n') +
    `\n\nPlayers:\n` + rows.map(r => `${r.u.name || r.u.email} (${r.u.level || 'no level'}): ${r.group} group, ${r.matches} matches, AED ${r.value}`).join('\n') + `\n\n${SITE}`;
  const q = v => { const s = String(v == null ? '' : v); return /^[=+\-@\t\r]/.test(s) ? `"'${s.replace(/"/g, '""')}"` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = '﻿' + [['Name', 'Email', 'Phone', 'Level', 'Group sessions', 'Coach matches', 'Total sessions', 'Value (AED)'],
    ...rows.map(r => [r.u.name, r.u.email, r.u.phone, r.u.level || '', r.group, r.matches, r.total, r.value])].map(r => r.map(q).join(',')).join('\r\n');
  return { subject: `${ACADEMY} report: ${period.label}`, html, text, csv, stats: { fill, booked, cap, active, matches: matches.length, players: players.length } };
}
async function sendReport(d, period, to) {
  const r = await buildReport(d, period);
  for (const addr of to) {
    await d.mailer.sendMail({ from: `"${ACADEMY}" <${d.from}>`, to: addr, subject: r.subject, html: r.html, text: r.text,
      attachments: [{ filename: `cm-padel-report-${period.key}.csv`, content: r.csv, contentType: 'text/csv; charset=utf-8' }] });
  }
  return r;
}
async function monthly(d, now) {
  const period = lastMonth(now), logRef = d.db.collection('mailLog').doc('report-' + period.key);
  const go = await d.db.runTransaction(async tx => {
    const l = await tx.get(logRef), x = l.exists ? l.data() : null;
    if (x && (x.status === 'sent' || (x.status === 'sending' && now - x.at < 10 * 60e3))) return false;
    tx.set(logRef, { status: 'sending', at: now }); return true;
  });
  if (!go) return { ok: true, skipped: `The ${period.label} report was already sent.` };
  try {
    const coaches = (await d.db.collection('users').where('role', '==', 'coach').get()).docs.map(s => s.data())
      .filter(c => c.email && c.mailMonthly !== false).map(c => c.email);
    const r = await sendReport(d, period, coaches);
    await logRef.set({ status: 'sent', at: now, to: coaches, stats: r.stats });
    return { ok: true, sent: coaches.length, period: period.label };
  } catch (e) { await logRef.set({ status: 'failed', at: now, error: String(e && e.message || e) }); throw e; }
}

/* ---------- web handler ---------- */
async function caller(d, req) {
  const h = req.headers.authorization || '', t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!t) return null;
  try { return await d.auth.verifyIdToken(t); } catch (e) { return null; }
}
function bodyOf(req) { if (req.body && typeof req.body === 'object') return req.body; try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; } }

async function handler(req, res) {
  const d = setup(), now = Date.now();
  try {
    if (req.method === 'GET') {                                   // Vercel's monthly timer
      const secret = process.env.CRON_SECRET;
      if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Not allowed.' });
      if (!d.db) return res.status(503).json({ error: `Firebase isn't connected: ${d.fbError}` });
      if (!d.mailer) return res.status(503).json({ error: "Gmail isn't connected: set GMAIL_USER and GMAIL_APP_PASSWORD in Vercel." });
      return res.status(200).json(await monthly(d, now));
    }
    if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ error: 'Method not allowed.' }); }
    if (!d.db) return res.status(503).json({ error: `Emails aren't set up yet. Firebase isn't connected: ${d.fbError}` });
    const who = await caller(d, req);
    if (!who) return res.status(401).json({ error: 'Please sign in again.' });
    const b = bodyOf(req);
    if (b.action === 'sync') {
      if (!['bookings', 'matches'].includes(b.col) || !/^[A-Za-z0-9_-]{1,120}$/.test(String(b.id || ''))) return res.status(400).json({ error: 'Unknown court or match.' });
      return res.status(200).json(await sync(d, b.col, String(b.id), now));
    }
    if (b.action === 'report') {
      const me = await d.db.collection('users').doc(who.uid).get();
      if (!me.exists || me.data().role !== 'coach' || who.email_verified !== true) return res.status(403).json({ error: 'Only coaches can get the report.' });
      const ul = await d.db.collection('coachUnlock').doc(who.uid).get();
      if (!ul.exists || Number(ul.data().authTime) !== Number(who.auth_time)) return res.status(403).json({ error: 'Enter the coach code first: sign out, then sign in again with the coach code.' });
      if (!d.mailer) return res.status(503).json({ error: "Gmail isn't connected yet: add GMAIL_USER and GMAIL_APP_PASSWORD in Vercel, then redeploy." });
      const to = me.data().email || who.email;
      const period = monthSoFar(now);
      await sendReport(d, period, [to]);
      return res.status(200).json({ ok: true, msg: `Report for ${period.label} sent to ${to}.` });
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error(e);
    const auth = /invalid login|username and password|535/i.test(String(e && e.message));
    return res.status(500).json({ error: auth ? 'Gmail refused the login. Check GMAIL_USER and make a new app password.' : 'Something went wrong sending emails. Check the Vercel logs.' });
  }
}
module.exports = handler;
/* For tests only. */
module.exports._test = { useDeps: x => { deps = x; }, reset: () => { deps = null; }, lastMonth, monthSoFar, buildReport, SESSIONS };
