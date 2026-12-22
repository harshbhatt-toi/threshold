// What a member can do: sign in, see sessions, enter, pay, ask.
import { db } from './db.ts';
import {
  describe, fail, log, memberFromRequest, OFFERINGS, PRODUCTS, q, randomToken, route, sixDigits, startSession, state, type MemberRow,
} from './core.ts';
import {
  access, addDays, getSession, hasSubscription, istDate, maskPhone, normalizePhone, sessionsFrom, shouldBeBlocked, statusAt, type Offering, type Session,
} from './logic.ts';

route('GET', /^\/health$/, async () => ({ ok: true }));

route('POST', /^\/otp\/start$/, async ({ body, cfg }) => {
  const phone = normalizePhone(body.phone) ?? fail(400, 'invalid_phone');
  const now = Date.now();
  const old = await q<{ sent_count: number; window_start: string } | null>(db.from('otp_codes').select('sent_count, window_start').eq('phone', phone).maybeSingle());
  const inWindow = old && now - Date.parse(old.window_start) < 3_600_000;
  if (inWindow && old!.sent_count >= 5) fail(429, 'too_many_codes');
  const code = sixDigits();
  await q(db.from('otp_codes').upsert({
    phone, code, tries: 0, expires_at: new Date(now + 10 * 60_000).toISOString(),
    sent_count: inWindow ? old!.sent_count + 1 : 1, window_start: inWindow ? old!.window_start : new Date(now).toISOString(),
  }));
  // A live site sends the code by SMS or WhatsApp here. In demo mode it is shown on screen.
  return { ok: true, sentTo: maskPhone(phone), demoCode: cfg.demo_mode ? code : undefined };
});

route('POST', /^\/otp\/verify$/, async ({ body, now }) => {
  const phone = normalizePhone(body.phone) ?? fail(400, 'invalid_phone');
  const row = await q<{ code: string; tries: number; expires_at: string } | null>(db.from('otp_codes').select('code, tries, expires_at').eq('phone', phone).maybeSingle());
  if (!row) fail(400, 'no_code');
  if (row!.tries >= 5) fail(429, 'too_many_tries');
  if (Date.parse(row!.expires_at) < Date.now()) fail(400, 'code_expired');
  if (String(body.code ?? '').trim() !== row!.code) {
    await db.from('otp_codes').update({ tries: row!.tries + 1 }).eq('phone', phone);
    fail(400, 'wrong_code');
  }
  await db.from('otp_codes').delete().eq('phone', phone);
  let m = await q<MemberRow | null>(db.from('members').select('*').eq('phone', phone).maybeSingle());
  const isNew = !m;
  if (!m) m = await q<MemberRow>(db.from('members').insert({ phone, trial_start: istDate(now) }).select('*').single());
  const { token, signedOutElsewhere } = await startSession(m.id);
  await log(isNew ? 'joined' : 'signed_in', m.id, { signedOutElsewhere });
  return { token, needsProfile: !m.name, isNew, signedOutElsewhere };
});

route('POST', /^\/signout$/, async ({ req }) => {
  const token = req.headers.get('x-session');
  if (token) await db.from('sessions').update({ revoked: true }).eq('token', token);
  return { ok: true };
});

route('POST', /^\/profile$/, async ({ req, body }) => {
  const m = await memberFromRequest(req);
  const name = String(body.name ?? '').trim().slice(0, 40) || fail(400, 'name_required');
  await q(db.from('members').update({ name }).eq('id', m.id));
  return { ok: true };
});

route('GET', /^\/me$/, async ({ req, cfg, now }) => state(await memberFromRequest(req), cfg, now));

route('GET', /^\/sessions$/, async ({ req, url, cfg, now }) => {
  const m = await memberFromRequest(req);
  const today = istDate(now);
  const only = url.searchParams.get('offering');
  let list: Session[];
  if (only === 'gita-21') list = sessionsFrom(cfg.gita.firstDay, 21, cfg.gita, cfg.demo_sessions).filter((s) => s.offering === 'gita-21' && !s.demo);
  else {
    const days = Math.min(60, Math.max(1, Number(url.searchParams.get('days')) || 15));
    list = sessionsFrom(today, days, cfg.gita, cfg.demo_sessions).filter((s) => s.replayUntil > now && (!only || s.offering === only));
  }
  return { now, sessions: list.map((s) => describe(s, m, now, today)) };
});

route('GET', /^\/sessions\/([\w-]+)$/, async ({ req, cfg, now }, [id]) => {
  const m = await memberFromRequest(req);
  const s = getSession(id, cfg.gita, cfg.demo_sessions) ?? fail(404, 'unknown_session');
  const today = istDate(now);
  const next = sessionsFrom(s.date, 30, cfg.gita, cfg.demo_sessions).find((x) => x.offering === s.offering && x.startsAt > s.startsAt && x.replayUntil > now && !x.demo);
  return { now, session: describe(s, m, now, today), next: next ? next.id : null };
});

// The hand-off. Checks the member, the plan and the clock, then gives back the
// member's own Airmeet link.
route('POST', /^\/enter$/, async ({ req, body, cfg, now }) => {
  const m = await memberFromRequest(req);
  const s = getSession(String(body.sessionId ?? ''), cfg.gita, cfg.demo_sessions) ?? fail(404, 'unknown_session');
  const today = istDate(now);
  const a = access(m, s, today);
  if (!a.allowed) return { allowed: false, reason: a.reason };
  const st = statusAt(s, now);
  if (!['open', 'live', 'replay'].includes(st)) return { allowed: false, reason: st === 'upcoming' ? 'not_open_yet' : 'ended' };
  const link = await q<{ entry_link: string; attendee_name: string; blocked: boolean } | null>(db.rpc('assign_airmeet_link', { p_offering: s.offering, p_member: m.id }));
  if (!link || !link.entry_link) { await log('no_link_left', m.id, { offering: s.offering }); return { allowed: false, reason: 'no_link_left' }; }
  if (link.blocked) {
    // The member passed every check above, so a blocked attendee is left over from
    // an earlier lapse: lift the block (with an API key, Airmeet's unblock call).
    await db.from('airmeet_links').update({ blocked: false }).eq('offering', s.offering).eq('member_id', m.id);
    await log('unblocked', m.id, { offering: s.offering, attendee: link.attendee_name });
  }
  await db.from('attendance').upsert({ member_id: m.id, day: today, offering: s.offering, session_id: s.id }, { onConflict: 'member_id,day,offering', ignoreDuplicates: true });
  if (s.offering === 'sunday' && !hasSubscription(m, today) && !m.free_sunday_on) await db.from('members').update({ free_sunday_on: today }).eq('id', m.id);
  await log('entered', m.id, { session: s.id, status: st, attendee: link.attendee_name });
  return { allowed: true, url: link.entry_link, attendee: link.attendee_name };
});

// Mock checkout: records the payment and applies it, as the gateway's webhook would.
route('POST', /^\/pay$/, async ({ req, body, cfg, now }) => {
  const m = await memberFromRequest(req);
  const product = String(body.product ?? '');
  if (!(PRODUCTS as readonly string[]).includes(product)) fail(400, 'unknown_product');
  const method = body.method === 'card' ? 'card' : 'upi';
  const amount = cfg.prices[product] ?? 0;
  const reference = 'TH' + Date.now().toString(36).toUpperCase() + randomToken(3).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const today = istDate(now);
  if (product === 'subscription') {
    const from = m.paid_until && m.paid_until >= today ? m.paid_until : today;
    await q(db.from('members').update({ paid_until: addDays(from, 30) }).eq('id', m.id));
  } else if (!m.purchases.includes(product)) {
    await q(db.from('members').update({ purchases: [...m.purchases, product] }).eq('id', m.id));
  }
  await q(db.from('payments').insert({ member_id: m.id, product, amount, method, reference }));
  // Open any Airmeet link the member is now entitled to again.
  const fresh = await q<MemberRow>(db.from('members').select('*').eq('id', m.id).single());
  for (const o of OFFERINGS) if (!shouldBeBlocked(fresh, o, today)) await db.from('airmeet_links').update({ blocked: false }).eq('member_id', m.id).eq('offering', o);
  await log('paid', m.id, { product, amount, method, reference });
  return { ok: true, receipt: { reference, product, amount, method, at: new Date(now).toISOString() } };
});

route('POST', /^\/reminders$/, async ({ req, body }) => {
  const m = await memberFromRequest(req);
  const offering = String(body.offering ?? '');
  if (!OFFERINGS.includes(offering as Offering)) fail(400, 'unknown_offering');
  await q(db.from('reminders').upsert({ member_id: m.id, offering, enabled: body.enabled !== false }));
  return { ok: true };
});

route('POST', /^\/questions$/, async ({ req, body }) => {
  const m = await memberFromRequest(req);
  const text = String(body.text ?? '').trim().slice(0, 400) || fail(400, 'question_required');
  const sessionId = String(body.sessionId ?? '');
  await q(db.from('questions').insert({ member_id: m.id, session_id: sessionId, text }));
  await log('question', m.id, { session: sessionId });
  return { ok: true };
});

