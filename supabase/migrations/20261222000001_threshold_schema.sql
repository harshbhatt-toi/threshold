-- Threshold by Deorhi: database for the hosted demo.
-- Every table has row level security on and no policies, so only the backend
-- (the "api" Edge Function, using the service role) can read or write it.
-- Dates are calendar days in India time.

create table public.members (
  id              uuid primary key default gen_random_uuid(),
  phone           text unique not null,            -- +91XXXXXXXXXX
  name            text,
  trial_start     date,                            -- first of the 14 free days
  paid_until      date,                            -- membership: Dawn Practice + Sunday Circle
  free_sunday_on  date,                            -- the one free Sunday a trial member used
  purchases       text[] not null default '{}',    -- 'gita-21', 'journey-vrindavan'
  blocked         boolean not null default false,  -- set by the team in the admin view
  created_at      timestamptz not null default now()
);

-- Sign-in codes. In demo mode the code is shown on screen instead of sent.
create table public.otp_codes (
  phone        text primary key,
  code         text not null,
  expires_at   timestamptz not null,
  tries        int not null default 0,
  sent_count   int not null default 1,
  window_start timestamptz not null default now()
);

-- Our own sign-in sessions. Signing in on a new phone revokes the others.
create table public.sessions (
  token      text primary key,
  member_id  uuid not null references public.members(id) on delete cascade,
  created_at timestamptz not null default now(),
  revoked    boolean not null default false
);
create index on public.sessions (member_id);

-- One row per member per day per offering, written when they tap Enter.
create table public.attendance (
  member_id  uuid not null references public.members(id) on delete cascade,
  day        date not null,
  offering   text not null,                        -- 'dawn' | 'sunday' | 'gita-21'
  session_id text,
  at         timestamptz not null default now(),
  primary key (member_id, day, offering)
);

-- Personal Airmeet links. For the demo these are attendees added by hand to
-- the trial events; each member is given the next free one per event. With an
-- Airmeet API key the backend would create the attendee instead.
create table public.airmeet_links (
  offering       text not null,
  slot           int not null,
  attendee_name  text not null,
  attendee_email text not null,
  entry_link     text not null,
  member_id      uuid references public.members(id) on delete set null,
  assigned_at    timestamptz,
  blocked        boolean not null default false,
  primary key (offering, slot),
  unique (offering, member_id)
);

create table public.payments (
  id          uuid primary key default gen_random_uuid(),
  member_id   uuid not null references public.members(id) on delete cascade,
  product     text not null,                       -- 'subscription' | 'gita-21' | 'journey-vrindavan'
  amount      int not null,                        -- rupees
  method      text not null,                       -- 'upi' | 'card'
  status      text not null default 'paid',
  reference   text not null,
  created_at  timestamptz not null default now()
);
create index on public.payments (member_id);

create table public.reminders (
  member_id uuid not null references public.members(id) on delete cascade,
  offering  text not null,
  enabled   boolean not null default true,
  primary key (member_id, offering)
);

-- Questions sent before a Sunday Circle.
create table public.questions (
  id         uuid primary key default gen_random_uuid(),
  member_id  uuid not null references public.members(id) on delete cascade,
  session_id text not null,
  text       text not null,
  created_at timestamptz not null default now()
);
create index on public.questions (member_id);

-- What happened, for the admin view's activity feed.
create table public.activity (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  kind      text not null,
  member_id uuid references public.members(id) on delete set null,
  detail    jsonb not null default '{}'
);
create index on public.activity (at desc);
create index on public.activity (member_id);

-- Settings the team can change: prices, demo sessions, the admin key.
create table public.settings (
  key   text primary key,
  value jsonb not null
);

alter table public.members enable row level security;
alter table public.otp_codes enable row level security;
alter table public.sessions enable row level security;
alter table public.attendance enable row level security;
alter table public.airmeet_links enable row level security;
alter table public.payments enable row level security;
alter table public.reminders enable row level security;
alter table public.questions enable row level security;
alter table public.activity enable row level security;
alter table public.settings enable row level security;

-- Give a member their personal link for an event: the one they already have,
-- or the next free one. Two members can never get the same link.
create or replace function public.assign_airmeet_link(p_offering text, p_member uuid)
returns public.airmeet_links
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.airmeet_links;
begin
  select * into r from public.airmeet_links where offering = p_offering and member_id = p_member;
  if found then
    return r;
  end if;
  select * into r from public.airmeet_links
    where offering = p_offering and member_id is null
    order by slot
    limit 1
    for update skip locked;
  if not found then
    return null;
  end if;
  update public.airmeet_links set member_id = p_member, assigned_at = now()
    where offering = r.offering and slot = r.slot
    returning * into r;
  return r;
end;
$$;

revoke all on function public.assign_airmeet_link(text, uuid) from public, anon, authenticated;
grant execute on function public.assign_airmeet_link(text, uuid) to service_role;
