// Threshold by Deorhi: the backend, as one Supabase Edge Function.
// Routes live under /api/... . Members authenticate with our own session
// token (header x-session); the team view with an admin key (header x-admin-key).
// The member's personal Airmeet link is only ever handed out by /enter, and
// only while a session is open.

import { db } from './db.ts';
import {
  access, addDays, getSession, hasSubscription, istDate, maskPhone, normalizePhone, nudges, sessionsFrom, shouldBeBlocked, statusAt,
  streak, thisWeek, trialDay, trialLastDay, inTrial, TRIAL_DAYS, weekday,
  type DemoSession, type GitaSetting, type Member, type Offering, type Session,
} from './logic.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-session, x-admin-key, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
class HttpError extends Error { constructor(public status: number, public code: string) { super(code); } }
const fail = (status: number, code: string): never => { throw new HttpError(status, code); };

const PRODUCTS = ['subscription', 'gita-21', 'journey-vrindavan'] as const;
const OFFERINGS: Offering[] = ['dawn', 'sunday', 'gita-21'];

function randomToken(bytes = 24) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const sixDigits = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');

async function q<T>(p: PromiseLike<{ data: T; error: unknown }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw error;
  return data;
}

// ---------- settings ----------
interface Settings { admin_key: string; demo_mode: boolean; prices: Record<string, number>; demo_sessions: DemoSession[]; gita: GitaSetting }
async function settings(): Promise<Settings> {
  const rows = await q<{ key: string; value: unknown }[]>(db.from('settings').select('key, value'));
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value])) as Record<string, unknown>;
  return {
    admin_key: String(s.admin_key ?? ''),
    demo_mode: s.demo_mode !== false,
    prices: (s.prices as Record<string, number>) ?? { subscription: 999, 'gita-21': 10000, 'journey-vrindavan': 5000 },
    demo_sessions: (s.demo_sessions as DemoSession[]) ?? [],
    gita: (s.gita as GitaSetting) ?? { firstDay: '2027-03-08', start: '19:00' },
  };
}

const log = (kind: string, member_id: string | null, detail: Record<string, unknown> = {}) => db.from('activity').insert({ kind, member_id, detail });

// ---------- members ----------
type MemberRow = Member & { phone: string; name: string | null; created_at: string };
async function memberFromRequest(req: Request): Promise<MemberRow> {
  const token = req.headers.get('x-session');
  if (!token) fail(401, 'signed_out');
  const s = await q<{ member_id: string; revoked: boolean } | null>(db.from('sessions').select('member_id, revoked').eq('token', token).maybeSingle());
  if (!s) fail(401, 'signed_out');
  if (s!.revoked) fail(401, 'signed_in_elsewhere');
  const m = await q<MemberRow | null>(db.from('members').select('*').eq('id', s!.member_id).maybeSingle());
  if (!m) fail(401, 'signed_out');
  return m!;
}

async function startSession(memberId: string) {
  const token = randomToken();
  await q(db.from('sessions').insert({ token, member_id: memberId }));
  // One device at a time: signing in here signs the member out everywhere else.
  const others = await q<{ token: string }[]>(db.from('sessions').update({ revoked: true }).eq('member_id', memberId).eq('revoked', false).neq('token', token).select('token'));
  return { token, signedOutElsewhere: others.length > 0 };
}

async function dawnDates(memberId: string) {
  const rows = await q<{ day: string }[]>(db.from('attendance').select('day').eq('member_id', memberId).eq('offering', 'dawn'));
  return rows.map((r) => r.day);
}

async function state(m: MemberRow, cfg: Settings) {
  const now = Date.now(), today = istDate(now);
  const dates = await dawnDates(m.id);
  const reminders = await q<{ offering: string; enabled: boolean }[]>(db.from('reminders').select('offering, enabled').eq('member_id', m.id));
  const links = await q<{ offering: string; attendee_name: string; blocked: boolean }[]>(db.from('airmeet_links').select('offering, attendee_name, blocked').eq('member_id', m.id));
  const day = trialDay(m, today);
  return {
    now: new Date(now).toISOString(), today,
    member: { name: m.name, phone: maskPhone(m.phone), since: m.created_at, blocked: m.blocked },
    trial: { start: m.trial_start, day, daysLeft: day ? Math.max(0, TRIAL_DAYS - day + 1) : null, lastDay: trialLastDay(m), active: inTrial(m, today) },
    membership: { active: hasSubscription(m, today), paidUntil: m.paid_until },
    purchases: m.purchases, freeSundayOn: m.free_sunday_on,
    streak: streak(dates, today), week: thisWeek(dates, today), mornings: dates.length,
    nudges: nudges(m, today),
    reminders: Object.fromEntries(OFFERINGS.map((o) => [o, reminders.find((r) => r.offering === o)?.enabled ?? true])),
    airmeet: Object.fromEntries(links.map((l) => [l.offering, { attendee: l.attendee_name, blocked: l.blocked }])),
    prices: cfg.prices, demoMode: cfg.demo_mode,
  };
}

function describe(s: Session, m: MemberRow | null, now: number, today: string) {
  return {
    id: s.id, kind: s.kind, offering: s.offering, date: s.date, demo: Boolean(s.demo),
    opensAt: s.opensAt, startsAt: s.startsAt, endsAt: s.endsAt, replayUntil: s.replayUntil,
    title: s.title, topic: s.topic, move: s.move, lens: s.lens, insight: s.insight, day: s.day, chapter: s.chapter,
    status: statusAt(s, now), access: m ? access(m, s, today) : null,
  };
}

// ---------- routes ----------
type Ctx = { req: Request; body: Record<string, unknown>; url: URL; cfg: Settings };
type Handler = (c: Ctx, params: string[]) => Promise<unknown>;
const routes: [string, RegExp, Handler][] = [];
const route = (method: string, pattern: RegExp, h: Handler) => routes.push([method, pattern, h]);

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

route('POST', /^\/otp\/verify$/, async ({ body }) => {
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
  if (!m) m = await q<MemberRow>(db.from('members').insert({ phone, trial_start: istDate(Date.now()) }).select('*').single());
  const { token, signedOutElsewhere } = await startSession(m.id);
  await log(isNew ? 'joined' : 'signed_in', m.id, { signedOutElsewhere });
  return { token, needsProfile: !m.name, isNew, signedOutElsewhere };
});

// Demo only: sign in as the sample member without a code.
route('POST', /^\/demo\/skip$/, async ({ cfg }) => {
  if (!cfg.demo_mode) fail(403, 'demo_off');
  const phone = '+919876543210';
  let m = await q<MemberRow | null>(db.from('members').select('*').eq('phone', phone).maybeSingle());
  if (!m) {
    m = await q<MemberRow>(db.from('members').insert({ phone, name: 'Asha', trial_start: addDays(istDate(Date.now()), -2) }).select('*').single());
    await log('joined', m.id, { via: 'demo skip' });
  }
  const { token, signedOutElsewhere } = await startSession(m.id);
  await log('signed_in', m.id, { via: 'demo skip' });
  return { token, needsProfile: !m.name, isNew: false, signedOutElsewhere };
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

route('GET', /^\/me$/, async ({ req, cfg }) => state(await memberFromRequest(req), cfg));

route('GET', /^\/sessions$/, async ({ req, url, cfg }) => {
  const m = await memberFromRequest(req);
  const now = Date.now(), today = istDate(now);
  const only = url.searchParams.get('offering');
  let list: Session[];
  if (only === 'gita-21') list = sessionsFrom(cfg.gita.firstDay, 21, cfg.gita, cfg.demo_sessions).filter((s) => s.offering === 'gita-21' && !s.demo);
  else {
    const days = Math.min(60, Math.max(1, Number(url.searchParams.get('days')) || 15));
    list = sessionsFrom(today, days, cfg.gita, cfg.demo_sessions).filter((s) => s.replayUntil > now && (!only || s.offering === only));
  }
  return { now, sessions: list.map((s) => describe(s, m, now, today)) };
});

route('GET', /^\/sessions\/([\w-]+)$/, async ({ req, cfg }, [id]) => {
  const m = await memberFromRequest(req);
  const s = getSession(id, cfg.gita, cfg.demo_sessions) ?? fail(404, 'unknown_session');
  const now = Date.now(), today = istDate(now);
  const next = sessionsFrom(s.date, 30, cfg.gita, cfg.demo_sessions).find((x) => x.offering === s.offering && x.startsAt > s.startsAt && x.replayUntil > now && !x.demo);
  return { now, session: describe(s, m, now, today), next: next ? next.id : null };
});

// The hand-off. Checks the member, the plan and the clock, then gives back the
// member's own Airmeet link.
route('POST', /^\/enter$/, async ({ req, body, cfg }) => {
  const m = await memberFromRequest(req);
  const s = getSession(String(body.sessionId ?? ''), cfg.gita, cfg.demo_sessions) ?? fail(404, 'unknown_session');
  const now = Date.now(), today = istDate(now);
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
route('POST', /^\/pay$/, async ({ req, body, cfg }) => {
  const m = await memberFromRequest(req);
  const product = String(body.product ?? '');
  if (!(PRODUCTS as readonly string[]).includes(product)) fail(400, 'unknown_product');
  const method = body.method === 'card' ? 'card' : 'upi';
  const amount = cfg.prices[product] ?? 0;
  const reference = 'TH' + Date.now().toString(36).toUpperCase() + randomToken(3).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const today = istDate(Date.now());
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
  return { ok: true, receipt: { reference, product, amount, method, at: new Date().toISOString() } };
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

// ---------- team view ----------
function requireAdmin(req: Request, cfg: Settings) {
  const key = req.headers.get('x-admin-key') ?? '';
  if (!cfg.admin_key || key.length !== cfg.admin_key.length || key !== cfg.admin_key) fail(403, 'not_admin');
}

route('GET', /^\/admin\/overview$/, async ({ req, cfg }) => {
  requireAdmin(req, cfg);
  const now = Date.now(), today = istDate(now);
  const [members, attendance, payments, links, activity, questions] = await Promise.all([
    q<MemberRow[]>(db.from('members').select('*').order('created_at', { ascending: false })),
    q<{ member_id: string; day: string; offering: string; session_id: string; at: string }[]>(db.from('attendance').select('member_id, day, offering, session_id, at')),
    q<{ member_id: string; product: string; amount: number; method: string; reference: string; created_at: string }[]>(db.from('payments').select('member_id, product, amount, method, reference, created_at').order('created_at', { ascending: false })),
    q<{ offering: string; slot: number; attendee_name: string; member_id: string | null; blocked: boolean; assigned_at: string | null }[]>(db.from('airmeet_links').select('offering, slot, attendee_name, member_id, blocked, assigned_at').order('slot')),
    q<{ at: string; kind: string; member_id: string | null; detail: Record<string, unknown> }[]>(db.from('activity').select('at, kind, member_id, detail').order('at', { ascending: false }).limit(60)),
    q<{ member_id: string; session_id: string; text: string; created_at: string }[]>(db.from('questions').select('member_id, session_id, text, created_at').order('created_at', { ascending: false }).limit(30)),
  ]);
  const names = Object.fromEntries(members.map((m) => [m.id, m.name || maskPhone(m.phone)]));
  const rows = members.map((m) => {
    const dates = attendance.filter((a) => a.member_id === m.id && a.offering === 'dawn').map((a) => a.day);
    const mine = attendance.filter((a) => a.member_id === m.id);
    const day = trialDay(m, today);
    const status = m.blocked ? 'blocked' : hasSubscription(m, today) ? 'member' : inTrial(m, today) ? 'trial' : 'trial ended';
    return {
      id: m.id, name: m.name, phone: maskPhone(m.phone), joined: m.created_at, status,
      trialDay: day, daysLeft: day ? Math.max(0, TRIAL_DAYS - day + 1) : null, paidUntil: m.paid_until, purchases: m.purchases,
      freeSundayOn: m.free_sunday_on, streak: streak(dates, today), mornings: dates.length,
      lastSeen: mine.reduce((acc, a) => (a.at > acc ? a.at : acc), ''),
      paid: payments.filter((p) => p.member_id === m.id).reduce((s, p) => s + p.amount, 0),
      links: links.filter((l) => l.member_id === m.id).map((l) => ({ offering: l.offering, attendee: l.attendee_name, blocked: l.blocked })),
    };
  });
  const todays = sessionsFrom(today, 1, cfg.gita, cfg.demo_sessions).map((s) => ({
    ...describe(s, null, now, today),
    entered: attendance.filter((a) => a.session_id === s.id).length,
  }));
  const revenue = payments.reduce((s, p) => s + p.amount, 0);
  return {
    now, today,
    totals: {
      members: members.length, trial: rows.filter((r) => r.status === 'trial').length, paying: rows.filter((r) => r.status === 'member').length,
      ended: rows.filter((r) => r.status === 'trial ended').length, blocked: rows.filter((r) => r.status === 'blocked').length,
      revenue, payments: payments.length, enteredToday: new Set(attendance.filter((a) => a.day === today).map((a) => a.member_id)).size,
    },
    members: rows,
    payments: payments.slice(0, 30).map((p) => ({ ...p, who: names[p.member_id] ?? '' })),
    todaySessions: todays,
    pool: OFFERINGS.map((o) => ({ offering: o, total: links.filter((l) => l.offering === o).length, used: links.filter((l) => l.offering === o && l.member_id).length })),
    activity: activity.map((a) => ({ ...a, who: a.member_id ? names[a.member_id] ?? '' : '' })),
    questions: questions.map((x) => ({ ...x, who: names[x.member_id] ?? '' })),
    settings: { demoSessions: cfg.demo_sessions, prices: cfg.prices, demoMode: cfg.demo_mode, gita: cfg.gita },
  };
});

route('POST', /^\/admin\/member$/, async ({ req, body, cfg }) => {
  requireAdmin(req, cfg);
  const id = String(body.memberId ?? '');
  const m = await q<MemberRow | null>(db.from('members').select('*').eq('id', id).maybeSingle()) ?? fail(404, 'unknown_member');
  const today = istDate(Date.now());
  const action = String(body.action ?? '');
  const value = body.value;
  const set = (patch: Record<string, unknown>) => q(db.from('members').update(patch).eq('id', id));
  switch (action) {
    case 'set-trial-day': { const d = Math.min(30, Math.max(1, Number(value) || 1)); await set({ trial_start: addDays(today, -(d - 1)) }); break; }
    case 'mark-paid': await set({ paid_until: addDays(today, 30) }); break;
    case 'end-membership': await set({ paid_until: null }); break;
    case 'use-free-sunday': await set({ free_sunday_on: addDays(today, weekday(today) === 0 ? -7 : -weekday(today)) }); break;
    case 'reset-free-sunday': await set({ free_sunday_on: null }); break;
    case 'add-purchase': if ((PRODUCTS as readonly string[]).includes(String(value)) && !m!.purchases.includes(String(value))) await set({ purchases: [...m!.purchases, String(value)] }); break;
    case 'remove-purchase': await set({ purchases: m!.purchases.filter((p) => p !== value) }); break;
    case 'block': await set({ blocked: true }); await db.from('airmeet_links').update({ blocked: true }).eq('member_id', id); break;
    case 'unblock': await set({ blocked: false }); await db.from('airmeet_links').update({ blocked: false }).eq('member_id', id); break;
    case 'seed-streak': {
      const n = Math.min(30, Math.max(0, Number(value) || 0));
      await db.from('attendance').delete().eq('member_id', id).eq('offering', 'dawn').lt('day', today);
      const days: string[] = [];
      for (let d = addDays(today, -1); days.length < n; d = addDays(d, -1)) if (weekday(d) !== 0) days.push(d);
      if (days.length) await db.from('attendance').insert(days.map((day) => ({ member_id: id, day, offering: 'dawn', session_id: 'seeded' })));
      break;
    }
    case 'sign-out-everywhere': await db.from('sessions').update({ revoked: true }).eq('member_id', id); break;
    case 'delete':
      // Free the member's Airmeet attendees so the next member can be given them.
      await db.from('airmeet_links').update({ member_id: null, assigned_at: null, blocked: false }).eq('member_id', id);
      await db.from('members').delete().eq('id', id);
      break;
    default: fail(400, 'unknown_action');
  }
  await log('admin:' + action, action === 'delete' ? null : id, { value: value ?? null, name: m!.name });
  return { ok: true };
});

route('POST', /^\/admin\/demo-sessions$/, async ({ req, body, cfg }) => {
  requireAdmin(req, cfg);
  const list = Array.isArray(body.sessions) ? body.sessions : [];
  const clean = list.slice(0, 10).map((d: Record<string, unknown>) => ({
    offering: OFFERINGS.includes(d.offering as Offering) ? d.offering : 'dawn',
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(d.date)) ? d.date : istDate(Date.now()),
    start: /^\d{2}:\d{2}$/.test(String(d.start)) ? d.start : '15:00',
    minutes: Math.min(180, Math.max(5, Number(d.minutes) || 30)),
    title: String(d.title ?? '').slice(0, 60) || undefined,
  }));
  await q(db.from('settings').upsert({ key: 'demo_sessions', value: clean }));
  await log('admin:demo-sessions', null, { count: clean.length });
  return { ok: true, sessions: clean };
});

// Before a demo or rehearsal: remove every member and their history, and free
// all Airmeet attendees. Settings, prices and demo sessions stay.
route('POST', /^\/admin\/reset$/, async ({ req, body, cfg }) => {
  requireAdmin(req, cfg);
  if (body.confirm !== 'RESET') fail(400, 'confirm_required');
  await q(db.from('airmeet_links').update({ member_id: null, assigned_at: null, blocked: false }).gte('slot', 0));
  await q(db.from('members').delete().not('id', 'is', null));
  await q(db.from('otp_codes').delete().not('phone', 'is', null));
  await q(db.from('activity').delete().gte('id', 0));
  await log('reset', null, {});
  return { ok: true };
});

// What the nightly job does at 00:05: block links members are no longer entitled
// to and open the ones they are. With an Airmeet API key this would also call
// Airmeet's block and unblock endpoints.
route('POST', /^\/admin\/nightly$/, async ({ req, cfg }) => {
  requireAdmin(req, cfg);
  const today = istDate(Date.now());
  const members = await q<MemberRow[]>(db.from('members').select('*'));
  const links = await q<{ offering: Offering; slot: number; member_id: string | null; blocked: boolean }[]>(db.from('airmeet_links').select('offering, slot, member_id, blocked').not('member_id', 'is', null));
  let blocked = 0, unblocked = 0;
  for (const l of links) {
    const m = members.find((x) => x.id === l.member_id);
    if (!m) continue;
    const should = shouldBeBlocked(m, l.offering, today);
    if (should !== l.blocked) {
      await db.from('airmeet_links').update({ blocked: should }).eq('offering', l.offering).eq('slot', l.slot);
      should ? blocked++ : unblocked++;
    }
  }
  await log('nightly', null, { blocked, unblocked });
  return { ok: true, blocked, unblocked };
});

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/(functions\/v1\/)?api/, '') || '/';
  try {
    const cfg = await settings();
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
    for (const [method, pattern, h] of routes) {
      const m = pattern.exec(path);
      if (m && method === req.method) return json(await h({ req, body, url, cfg }, m.slice(1)));
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code }, e.status);
    console.error(e);
    return json({ error: 'server_error' }, 500);
  }
});
