import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionsOn, sessionsFrom, getSession, statusAt, access, streak, thisWeek, nudges, istTime, normalizePhone, shouldBeBlocked } from '../supabase/functions/api/logic.ts';

const gita = { firstDay: '2027-03-08', start: '19:00' };
const demos = [{ offering: 'dawn' as const, date: '2026-12-23', start: '15:00', minutes: 30, title: 'Dawn Practice demo' }];
const base = { id: 'm', trial_start: '2026-12-22', paid_until: null, free_sunday_on: null, purchases: [] as string[], blocked: false };

test('timetable', () => {
  assert.deepEqual(sessionsOn('2026-12-22', gita).map((s) => s.id), ['dawn-20261222']);
  assert.deepEqual(sessionsOn('2026-12-27', gita).map((s) => s.id), ['sunday-20261227']);
  const g = sessionsFrom('2027-03-01', 35, gita).filter((s) => s.kind === 'gita');
  assert.equal(g.length, 18); assert.equal(g[17].chapter, 18); assert.equal(getSession('gita-20270314', gita)!.chapter, 6);
});

test('demo session at 3 pm', () => {
  const s = sessionsOn('2026-12-23', gita, demos);
  assert.deepEqual(s.map((x) => x.id), ['dawn-20261223', 'demo-dawn-20261223-1500']);
  const d = getSession('demo-dawn-20261223-1500', gita, demos)!;
  assert.equal(d.title, 'Dawn Practice demo');
  assert.equal(statusAt(d, istTime('2026-12-23', '14:45')), 'upcoming');
  assert.equal(statusAt(d, istTime('2026-12-23', '14:55')), 'open');
  assert.equal(statusAt(d, istTime('2026-12-23', '15:10')), 'live');
  assert.equal(statusAt(d, istTime('2026-12-23', '15:45')), 'replay');
  assert.equal(statusAt(d, istTime('2026-12-23', '16:01')), 'ended');
});

test('access', () => {
  const today = '2026-12-23';
  assert.deepEqual(access(base, getSession('dawn-20270104', gita)!, today), { allowed: true });
  assert.deepEqual(access(base, getSession('dawn-20270105', gita)!, today), { allowed: false, reason: 'after_trial' });
  assert.deepEqual(access(base, getSession('sunday-20261227', gita)!, today), { allowed: true, freeSunday: true });
  assert.deepEqual(access({ ...base, free_sunday_on: '2026-12-27' }, getSession('sunday-20270103', gita)!, today), { allowed: false, reason: 'free_sunday_used' });
  assert.equal((access(base, getSession('gita-20270308', gita)!, today) as { reason: string }).reason, 'not_purchased');
  assert.deepEqual(access({ ...base, blocked: true }, getSession('dawn-20261224', gita)!, today), { allowed: false, reason: 'blocked' });
  assert.deepEqual(access(base, getSession('dawn-20270106', gita)!, '2027-01-06'), { allowed: false, reason: 'trial_ended' });
});

test('streak, week, nudges, phones, nightly', () => {
  assert.equal(streak(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-28'], '2026-12-28'), 4);
  assert.equal(thisWeek(['2026-12-22'], '2026-12-23').filter((d) => d.done).length, 1);
  assert.equal(nudges(base, '2027-01-02')[0].urgent, true);
  assert.equal(normalizePhone('98765 43210'), '+919876543210');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(shouldBeBlocked(base, 'dawn', '2027-01-05'), true);
  assert.equal(shouldBeBlocked({ ...base, paid_until: '2027-02-01' }, 'dawn', '2027-01-05'), false);
});
