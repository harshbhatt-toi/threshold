// The team view. Every route needs the admin key.
import { db } from './db.ts';
import { describe, fail, log, OFFERINGS, PRODUCTS, q, route, type MemberRow, type Settings } from './core.ts';
import {
  addDays, hasSubscription, inTrial, istDate, maskPhone, sessionsFrom, shouldBeBlocked, streak, trialDay, TRIAL_DAYS, weekday, type Offering,
} from './logic.ts';

function requireAdmin(req: Request, cfg: Settings) {
  const key = req.headers.get('x-admin-key') ?? '';
  if (!cfg.admin_key || key.length !== cfg.admin_key.length || key !== cfg.admin_key) fail(403, 'not_admin');
}

route('GET', /^\/admin\/overview$/, async ({ req, cfg, now }) => {
  requireAdmin(req, cfg);
  const today = istDate(now);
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

route('POST', /^\/admin\/member$/, async ({ req, body, cfg, now }) => {
  requireAdmin(req, cfg);
  const id = String(body.memberId ?? '');
  const m = await q<MemberRow | null>(db.from('members').select('*').eq('id', id).maybeSingle()) ?? fail(404, 'unknown_member');
  const today = istDate(now);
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
route('POST', /^\/admin\/nightly$/, async ({ req, cfg, now }) => {
  requireAdmin(req, cfg);
  const today = istDate(now);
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

