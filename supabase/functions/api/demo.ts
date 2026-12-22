// The prototype controls. Everything here works only while demo_mode is on.
import { db } from './db.ts';
import { fail, log, memberFromRequest, q, route, startSession, state, type MemberRow } from './core.ts';
import { addDays, istDate, weekday } from './logic.ts';

// Demo only: sign in as the sample member without a code.
route('POST', /^\/demo\/skip$/, async ({ cfg, now }) => {
  if (!cfg.demo_mode) fail(403, 'demo_off');
  const phone = '+919876543210';
  let m = await q<MemberRow | null>(db.from('members').select('*').eq('phone', phone).maybeSingle());
  if (!m) {
    m = await q<MemberRow>(db.from('members').insert({ phone, name: 'Asha', trial_start: addDays(istDate(now), -2) }).select('*').single());
    await log('joined', m.id, { via: 'demo skip' });
  }
  const { token, signedOutElsewhere } = await startSession(m.id);
  await log('signed_in', m.id, { via: 'demo skip' });
  return { token, needsProfile: !m.name, isNew: false, signedOutElsewhere };
});

// Puts the signed-in member in a chosen situation. Only the fields sent change.
route('POST', /^\/demo\/state$/, async ({ req, body, cfg, now }) => {
  if (!cfg.demo_mode) fail(403, 'demo_off');
  const m = await memberFromRequest(req);
  const today = istDate(now);
  if (body.otherPhone) {
    // A second sign-in, as if from another phone: this one is signed out.
    await startSession(m.id);
    await log('signed_in', m.id, { signedOutElsewhere: true, via: 'prototype controls' });
    return { ok: true };
  }
  const want: Record<string, unknown> = body.reset
    ? { trialDay: 3, paid: false, freeSunday: false, gita: false, journey: false, streak: 2 } : body;
  if (body.reset) {
    for (const t of ['attendance', 'payments', 'questions', 'reminders']) await q(db.from(t).delete().eq('member_id', m.id));
    await q(db.from('airmeet_links').update({ blocked: false }).eq('member_id', m.id));
  }
  const patch: Record<string, unknown> = body.reset ? { blocked: false } : {};
  if (want.trialDay !== undefined) patch.trial_start = addDays(today, 1 - Math.min(30, Math.max(1, Number(want.trialDay) || 1)));
  if (want.paid !== undefined) patch.paid_until = want.paid ? addDays(today, 30) : null;
  if (want.freeSunday !== undefined) patch.free_sunday_on = want.freeSunday ? addDays(today, weekday(today) === 0 ? -7 : -weekday(today)) : null;
  if (want.gita !== undefined || want.journey !== undefined) {
    const has = new Set(m.purchases);
    for (const [k, id] of [['gita', 'gita-21'], ['journey', 'journey-vrindavan']]) if (want[k] !== undefined) want[k] ? has.add(id) : has.delete(id);
    patch.purchases = [...has];
  }
  if (Object.keys(patch).length) await q(db.from('members').update(patch).eq('id', m.id));
  if (want.streak !== undefined) {
    const n = Math.min(30, Math.max(0, Number(want.streak) || 0));
    await q(db.from('attendance').delete().eq('member_id', m.id).eq('offering', 'dawn'));
    const days: string[] = [];
    for (let d = addDays(today, -1); days.length < n; d = addDays(d, -1)) if (weekday(d) !== 0) days.push(d);
    if (days.length) await q(db.from('attendance').insert(days.map((day) => ({ member_id: m.id, day, offering: 'dawn', session_id: 'seeded' }))));
  }
  return state(await q<MemberRow>(db.from('members').select('*').eq('id', m.id).single()), cfg, now);
});
