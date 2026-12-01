-- Usage counts for the Success Plan Builder (Trey, Dec 1, 2026: Keith asked how many people use
-- the tool and how many plans get finished).
--
-- Run once in the Supabase SQL editor (project "FactorLab Success Plans").
-- It only ADDS one new table and its rules. It changes nothing that's already there.
--
-- What a row holds: a plan's ID, what happened (started, exported, presented, Save to HubSpot,
-- practice changed), whether it's a prospect or customer plan and which kind, who built it,
-- the company name and HubSpot company ID, and whether it's a practice run.
-- Never anything written in the plan: no answers, transcripts, quotes, contacts or pricing.

create table public.usage_events (
  id           bigint generated always as identity primary key,
  created_at   timestamptz not null default now(),   -- set by Supabase, not by the laptop
  plan_id      text not null check (plan_id ~ '^p[a-z0-9]{6,24}$'),
  event        text not null check (event in ('started', 'exported', 'presented', 'hubspot', 'practice')),
  plan_kind    text not null check (plan_kind in ('prospect', 'customer')),
  plan_version text not null check (plan_version in ('prospect', 'guided', 'quick', 'flintco', 'custom')),
  built_by     text check (char_length(built_by) <= 80),
  company      text check (char_length(company) <= 120),
  hubspot_id   text check (hubspot_id ~ '^[0-9]{1,20}$'),
  practice     boolean not null default false
);

create index usage_events_created_at on public.usage_events (created_at);
create index usage_events_plan_id on public.usage_events (plan_id);

-- Lock 1: Row Level Security. With it on, nobody can do anything unless a rule below allows it.
alter table public.usage_events enable row level security;

-- Rule 1: anyone the tool runs for (signed in or not) can ADD a row. Nothing else.
create policy "The tool can add usage rows"
  on public.usage_events for insert
  to anon, authenticated
  with check (true);

-- Rule 2: only people signed in with a @factorlab.com Google account can READ rows.
create policy "FactorLab people can read usage"
  on public.usage_events for select
  to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) like '%@factorlab.com');

-- There is deliberately no rule for changing or deleting rows, so nobody can, from the tool or anywhere else
-- with the public key or a sign-in.

-- Lock 2: database permissions, a second wall behind the rules above.
-- Take away everything Supabase hands out by default, then give back only what's needed.
revoke all on table public.usage_events from anon, authenticated;
-- The tool may fill in these columns only (not the ID or the time, which Supabase sets).
grant insert (plan_id, event, plan_kind, plan_version, built_by, company, hubspot_id, practice)
  on table public.usage_events to anon, authenticated;
-- Signed-in people may read (Rule 2 still limits it to @factorlab.com).
grant select on table public.usage_events to authenticated;
