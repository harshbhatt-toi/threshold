-- Demo data for a fresh project. The live project already holds all of this.
-- Replace the placeholders before running; keep the real values out of git.

-- The team view's key. Pick a long random string and share it only with the team.
insert into public.settings (key, value) values
  ('admin_key', '"REPLACE_WITH_A_LONG_RANDOM_KEY"'),
  ('demo_mode', 'true'),
  ('prices', '{"subscription":999,"gita-21":10000,"journey-vrindavan":5000}'),
  ('demo_sessions', '[{"offering":"dawn","date":"2026-12-23","start":"15:00","minutes":30,"title":"Dawn Practice demo"}]'),
  ('gita', '{"firstDay":"2027-03-08","start":"19:00"}')
on conflict (key) do update set value = excluded.value;

-- One row per Airmeet attendee made in advance: in Airmeet, add the attendee to
-- the event (untick the confirmation email), then copy their invite link.
-- offering is dawn, sunday or gita-21; slot counts from 1.
insert into public.airmeet_links (offering, slot, attendee_name, attendee_email, entry_link) values
  ('dawn', 1, 'Demo Member 01', 'threshold-demo-01@example.com', 'https://www.airmeet.com/e/EVENT_ID?code=ATTENDEE_CODE');
