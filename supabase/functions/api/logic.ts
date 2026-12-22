// Pure rules for Threshold: India-time dates, the timetable, who may enter
// what, streaks and nudges. No I/O here, so it can be tested on its own.

export type Offering = 'dawn' | 'sunday' | 'gita-21';
export type Kind = 'dawn' | 'sunday' | 'gita';
export type Status = 'upcoming' | 'open' | 'live' | 'replay' | 'ended';

export interface Session {
  id: string;
  kind: Kind;
  offering: Offering;
  date: string; // YYYY-MM-DD, India time
  opensAt: number;
  startsAt: number;
  endsAt: number;
  replayUntil: number;
  title: string;
  topic: string;
  demo?: boolean;
  move?: string;
  lens?: string;
  insight?: string;
  day?: number;
  chapter?: number;
}

export interface Member {
  id: string;
  trial_start: string | null;
  paid_until: string | null;
  free_sunday_on: string | null;
  purchases: string[];
  blocked: boolean;
}

export interface DemoSession { offering: Offering; date: string; start: string; minutes: number; title?: string }
export interface GitaSetting { firstDay: string; start: string }

const IST = 330 * 60_000;
const MIN = 60_000;
export const TRIAL_DAYS = 14;

// ---------- dates ----------
export const istDate = (ms: number) => new Date(ms + IST).toISOString().slice(0, 10);
export function istTime(date: string, hhmm: string) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm) - IST;
}
export function addDays(date: string, n: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
export function daysBetween(a: string, b: string) {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}
export function weekday(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// ---------- timetable (sample topics) ----------
const DAWN: Record<number, [string, string, string]> = {
  1: ['Spine', 'a question', 'What do you want these years to hold?'],
  2: ['Balance', 'scripture', 'Gita 3.20, act for the good of the world'],
  3: ['Strength', 'other traditions', 'The Sufi idea of the open hand'],
  4: ['Hips and knees', 'science', 'Why balance fades, and how it comes back'],
  5: ['Sun salutation', 'a life story', 'Starting again at sixty-two'],
  6: ['Restore', 'practice', 'A five-minute wind-down for the evening'],
};
const SUNDAY: [string, string][] = [
  ['Ambition after sixty', 'With a founder who began late'],
  ['Money for the long years', 'With a financial planner'],
  ['Sleep, and the older body', 'With a sleep doctor'],
  ['Grandparenting from far away', 'With a family therapist'],
  ['Friendship after retirement', 'With a writer'],
];
const GITA = ["Arjuna's despair", 'The yoga of knowledge', 'The yoga of action', 'Knowledge, and letting go of action', 'Renunciation', 'Meditation',
  'Knowledge and wisdom', 'The imperishable', 'The royal secret', 'Divine glories', 'The universal form', 'Devotion', 'The field and its knower',
  'The three gunas', 'The supreme person', 'Two natures', 'Three kinds of faith', 'Freedom through letting go'];
export const KIND_OF: Record<Offering, Kind> = { dawn: 'dawn', sunday: 'sunday', 'gita-21': 'gita' };
export const OFFERING_OF: Record<Kind, Offering> = { dawn: 'dawn', sunday: 'sunday', gita: 'gita-21' };

function mk(kind: Kind, date: string, start: string, minutes: number, replayUntil: number | null, extra: Partial<Session>): Session {
  const startsAt = istTime(date, start);
  const endsAt = startsAt + minutes * MIN;
  return {
    id: `${kind}-${date.replace(/-/g, '')}`, kind, offering: OFFERING_OF[kind], date,
    opensAt: startsAt - 15 * MIN, startsAt, endsAt, replayUntil: replayUntil ?? endsAt + 60 * MIN,
    title: '', topic: '', ...extra,
  };
}

export function sessionsOn(date: string, gita: GitaSetting, demos: DemoSession[] = []): Session[] {
  const w = weekday(date);
  const out: Session[] = [];
  if (w >= 1 && w <= 6) {
    const [move, lens, insight] = DAWN[w];
    out.push(mk('dawn', date, '06:30', 60, istTime(date, '08:30'), { title: move, topic: `Insight, ${lens}: ${insight}`, move, lens, insight }));
  }
  if (w === 0) {
    const n = Math.round(daysBetween('2026-12-27', date) / 7);
    const [title, who] = SUNDAY[((n % 5) + 5) % 5];
    out.push(mk('sunday', date, '08:00', 60, istTime(date, '23:59'), { title, topic: who }));
  }
  const gd = daysBetween(gita.firstDay, date);
  if (gd >= 0 && gd < 21 && w !== 6) {
    let chapter = 0;
    for (let i = 0; i <= gd; i++) if (weekday(addDays(gita.firstDay, i)) !== 6) chapter++;
    out.push(mk('gita', date, gita.start, 60, istTime(date, '23:59'), { title: `Chapter ${chapter}: ${GITA[chapter - 1]}`, topic: `Day ${gd + 1} of 21`, day: gd + 1, chapter }));
  }
  for (const d of demos) {
    if (d.date !== date) continue;
    const kind = KIND_OF[d.offering];
    const s = mk(kind, date, d.start, d.minutes, null, { demo: true });
    s.id = `demo-${kind}-${date.replace(/-/g, '')}-${d.start.replace(':', '')}`;
    s.opensAt = s.startsAt - 10 * MIN;
    s.replayUntil = s.endsAt + 30 * MIN;
    if (kind === 'dawn') { const base = DAWN[w] || DAWN[2]; Object.assign(s, { title: d.title || 'Dawn Practice demo', topic: `Insight, ${base[1]}: ${base[2]}`, move: base[0], lens: base[1], insight: base[2] }); }
    else { s.title = d.title || (kind === 'sunday' ? SUNDAY[0][0] : `Chapter 1: ${GITA[0]}`); s.topic = kind === 'sunday' ? SUNDAY[0][1] : 'Day 1 of 21'; if (kind === 'gita') { s.day = 1; s.chapter = 1; } }
    out.push(s);
  }
  return out.sort((a, b) => a.startsAt - b.startsAt);
}

export function sessionsFrom(date: string, days: number, gita: GitaSetting, demos: DemoSession[] = []) {
  const out: Session[] = [];
  for (let i = 0; i < days; i++) out.push(...sessionsOn(addDays(date, i), gita, demos));
  return out;
}

export function getSession(id: string, gita: GitaSetting, demos: DemoSession[] = []) {
  const m = /^(?:demo-)?(dawn|sunday|gita)-(\d{4})(\d{2})(\d{2})(?:-\d{4})?$/.exec(id);
  if (!m) return null;
  return sessionsOn(`${m[2]}-${m[3]}-${m[4]}`, gita, demos).find((s) => s.id === id) || null;
}

export function statusAt(s: Session, now: number): Status {
  if (now < s.opensAt) return 'upcoming';
  if (now < s.startsAt) return 'open';
  if (now < s.endsAt) return 'live';
  if (now < s.replayUntil) return 'replay';
  return 'ended';
}

// ---------- who may enter what ----------
export const trialDay = (m: Member, today: string) => (m.trial_start ? daysBetween(m.trial_start, today) + 1 : null);
export const trialLastDay = (m: Member) => (m.trial_start ? addDays(m.trial_start, TRIAL_DAYS - 1) : null);
export const hasSubscription = (m: Member, day: string) => Boolean(m.paid_until && m.paid_until >= day);
export function inTrial(m: Member, today: string) {
  const d = trialDay(m, today);
  return d !== null && d >= 1 && d <= TRIAL_DAYS;
}

export type Access = { allowed: true; freeSunday?: boolean } | { allowed: false; reason: string };

// Judged by the plan the member holds today, for a session on any day.
export function access(m: Member, s: Session, today: string): Access {
  if (m.blocked) return { allowed: false, reason: 'blocked' };
  if (s.offering === 'gita-21') return m.purchases.includes('gita-21') ? { allowed: true } : { allowed: false, reason: 'not_purchased' };
  if (hasSubscription(m, s.date < today ? today : s.date)) return { allowed: true };
  const last = trialLastDay(m);
  if (!last) return { allowed: false, reason: 'no_trial' };
  if (today > last) return { allowed: false, reason: 'trial_ended' };
  if (s.date > last) return { allowed: false, reason: 'after_trial' };
  if (s.offering === 'sunday') {
    if (m.free_sunday_on && m.free_sunday_on !== s.date) return { allowed: false, reason: 'free_sunday_used' };
    return m.free_sunday_on ? { allowed: true } : { allowed: true, freeSunday: true };
  }
  return { allowed: true };
}

// Consecutive Dawn Practice days, Monday to Saturday; Sundays neither count
// nor break it, and today not yet done doesn't break it either.
export function streak(dates: string[], today: string) {
  const done = new Set(dates);
  let day = done.has(today) ? today : addDays(today, -1);
  let n = 0;
  for (let i = 0; i < 400; i++) {
    if (weekday(day) === 0) { day = addDays(day, -1); continue; }
    if (!done.has(day)) break;
    n++;
    day = addDays(day, -1);
  }
  return n;
}

export function thisWeek(dates: string[], today: string) {
  const w = weekday(today);
  const monday = addDays(today, -((w + 6) % 7));
  const done = new Set(dates);
  return [0, 1, 2, 3, 4, 5].map((i) => { const d = addDays(monday, i); return { date: d, done: done.has(d), future: d > today }; });
}

export function nudges(m: Member, today: string) {
  const out: { product: string; urgent?: boolean; daysLeft?: number }[] = [];
  const day = trialDay(m, today);
  if (!hasSubscription(m, today) && day !== null) {
    const daysLeft = Math.max(0, TRIAL_DAYS - day + 1);
    out.push({ product: 'subscription', urgent: daysLeft <= 3, daysLeft });
  }
  if (!m.purchases.includes('gita-21')) out.push({ product: 'gita-21' });
  if (!m.purchases.includes('journey-vrindavan')) out.push({ product: 'journey-vrindavan' });
  return out;
}

// Whether the member's Airmeet link for an offering should be blocked tonight.
export function shouldBeBlocked(m: Member, offering: Offering, today: string) {
  if (m.blocked) return true;
  if (offering === 'gita-21') return !m.purchases.includes('gita-21');
  if (hasSubscription(m, today)) return false;
  if (!inTrial(m, today)) return true;
  if (offering === 'sunday') return Boolean(m.free_sunday_on && m.free_sunday_on < today);
  return false;
}

export function normalizePhone(raw: unknown) {
  const d = String(raw ?? '').replace(/\D/g, '').replace(/^0+/, '');
  const ten = d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
  return /^[6-9]\d{9}$/.test(ten) ? `+91${ten}` : null;
}
export const maskPhone = (p: string) => `+91 ${p.slice(3, 5)}•••••${p.slice(-3)}`;
