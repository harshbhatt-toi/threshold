// Shared pieces: replies, settings, the clock, who is signed in, and the route list.

import { db } from './db.ts';
import {
  access, hasSubscription, inTrial, istDate, maskPhone, nudges, statusAt, streak, thisWeek, trialDay, trialLastDay, TRIAL_DAYS,
  type DemoSession, type GitaSetting, type Member, type Offering, type Session,
} from './logic.ts';

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-session, x-admin-key, x-demo-clock, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
export class HttpError extends Error { constructor(public status: number, public code: string) { super(code); } }
export const fail = (status: number, code: string): never => { throw new HttpError(status, code); };

export const PRODUCTS = ['subscription', 'gita-21', 'journey-vrindavan'] as const;
export const OFFERINGS: Offering[] = ['dawn', 'sunday', 'gita-21'];

export function randomToken(bytes = 24) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export const sixDigits = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');

export async function q<T>(p: PromiseLike<{ data: T; error: unknown }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw error;
  return data;
}

// ---------- settings ----------
export interface Settings { admin_key: string; demo_mode: boolean; prices: Record<string, number>; demo_sessions: DemoSession[]; gita: GitaSetting }
export async function settings(): Promise<Settings> {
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

export const log = (kind: string, member_id: string | null, detail: Record<string, unknown> = {}) => db.from('activity').insert({ kind, member_id, detail });

// ---------- members ----------
export type MemberRow = Member & { phone: string; name: string | null; created_at: string };
export async function memberFromRequest(req: Request): Promise<MemberRow> {
  const token = req.headers.get('x-session');
  if (!token) fail(401, 'signed_out');
  const s = await q<{ member_id: string; revoked: boolean } | null>(db.from('sessions').select('member_id, revoked').eq('token', token).maybeSingle());
  if (!s) fail(401, 'signed_out');
  if (s!.revoked) fail(401, 'signed_in_elsewhere');
  const m = await q<MemberRow | null>(db.from('members').select('*').eq('id', s!.member_id).maybeSingle());
  if (!m) fail(401, 'signed_out');
  return m!;
}

export async function startSession(memberId: string) {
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

export async function state(m: MemberRow, cfg: Settings, now: number) {
  const today = istDate(now);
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

export function describe(s: Session, m: MemberRow | null, now: number, today: string) {
  return {
    id: s.id, kind: s.kind, offering: s.offering, date: s.date, demo: Boolean(s.demo),
    opensAt: s.opensAt, startsAt: s.startsAt, endsAt: s.endsAt, replayUntil: s.replayUntil,
    title: s.title, topic: s.topic, move: s.move, lens: s.lens, insight: s.insight, day: s.day, chapter: s.chapter,
    status: statusAt(s, now), access: m ? access(m, s, today) : null,
  };
}

// ---------- routes ----------
export type Ctx = { req: Request; body: Record<string, unknown>; url: URL; cfg: Settings; now: number };

// The time every rule uses. In demo mode the prototype controls can shift it,
// for that browser only, with the header x-demo-clock (milliseconds from now).
export function clock(req: Request, cfg: Settings) {
  const shift = Number(req.headers.get('x-demo-clock'));
  return Date.now() + (cfg.demo_mode && Number.isFinite(shift) && Math.abs(shift) < 400 * 864e5 ? shift : 0);
}

type Handler = (c: Ctx, params: string[]) => Promise<unknown>;
export const routes: [string, RegExp, Handler][] = [];
export const route = (method: string, pattern: RegExp, h: Handler) => routes.push([method, pattern, h]);

