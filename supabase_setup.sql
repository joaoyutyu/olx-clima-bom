create extension if not exists pgcrypto;

create table if not exists public.ads (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 1 and 80),
  category text not null,
  price numeric(12, 2) not null default 0 check (price >= 0),
  description text not null,
  location text not null,
  seller text not null,
  phone text not null,
  image_url text,
  image_urls text[] not null default '{}'::text[],
  user_id uuid references auth.users(id),
  moderation_status text not null default 'approved',
  moderation_reason text,
  moderated_at timestamptz,
  moderation_job_id uuid,
  created_at timestamptz not null default now()
);

alter table public.ads
  add column if not exists user_id uuid references auth.users(id);

alter table public.ads
  add column if not exists image_urls text[] not null default '{}'::text[];

alter table public.ads
  add column if not exists moderation_status text not null default 'approved';

alter table public.ads
  add column if not exists moderation_reason text;

alter table public.ads
  add column if not exists moderated_at timestamptz;

alter table public.ads
  add column if not exists moderation_job_id uuid;

update public.ads
set image_urls = array[image_url]
where image_url is not null
  and cardinality(image_urls) = 0;

update public.ads
set moderation_status = 'approved'
where moderation_status is null
   or moderation_status not in ('approved', 'blocked', 'pending');

alter table public.ads
  alter column moderation_status set default 'pending',
  alter column moderation_status set not null;

alter table public.ads
  drop constraint if exists ads_moderation_status_check;

alter table public.ads
  add constraint ads_moderation_status_check
  check (moderation_status in ('approved', 'blocked', 'pending'));

create table if not exists public.user_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  avatar_url text,
  banner_url text,
  animal_avatar text not null default '🦁'
    check (animal_avatar in ('🐶', '🐱', '🐰', '🦊', '🐻', '🐼', '🦁', '🐸', '🐵', '🐢')),
  updated_at timestamptz not null default now()
);

alter table public.user_profiles
  add column if not exists banner_url text;

alter table public.user_profiles
  alter column animal_avatar set default '🦁';

alter table public.user_profiles enable row level security;
grant select on public.user_profiles to anon, authenticated;
grant insert, update on public.user_profiles to authenticated;
grant delete on public.user_profiles to service_role;

drop policy if exists "Anyone can view user profiles" on public.user_profiles;
create policy "Anyone can view user profiles"
  on public.user_profiles for select
  to anon, authenticated
  using (true);

drop policy if exists "Users can insert their own profile" on public.user_profiles;
create policy "Users can insert their own profile"
  on public.user_profiles for insert
  to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "Users can update their own profile" on public.user_profiles;
create policy "Users can update their own profile"
  on public.user_profiles for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create table if not exists public.account_plans (
  user_id uuid primary key references auth.users(id) on delete cascade,
  plan text not null default 'free' check (plan in ('free', 'partner')),
  partner_expires_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.account_plans
  add column if not exists partner_expires_at timestamptz;

create index if not exists account_plans_partner_expires_at_idx
  on public.account_plans (partner_expires_at)
  where plan = 'partner' and partner_expires_at is not null;

alter table public.account_plans enable row level security;
revoke all on public.account_plans from public, anon, authenticated;
grant select on public.account_plans to anon, authenticated;
grant all on public.account_plans to service_role;

drop policy if exists "Users can view their own account plan" on public.account_plans;
create policy "Users can view their own account plan"
  on public.account_plans for select
  to authenticated
  using (user_id = (select auth.uid()));

create or replace function public.get_partner_account_ids(requested_user_ids uuid[])
returns table(user_id uuid)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select account_plans.user_id
  from public.account_plans
  where account_plans.plan = 'partner'
    and account_plans.user_id = any(requested_user_ids);
$$;

revoke all on function public.get_partner_account_ids(uuid[]) from public, anon, authenticated;
grant execute on function public.get_partner_account_ids(uuid[]) to anon, authenticated;

create or replace function public.create_default_account_plan()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.account_plans (user_id, plan)
  values (new.id, 'free')
  on conflict (user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists create_default_account_plan on auth.users;
create trigger create_default_account_plan
  after insert on auth.users
  for each row execute function public.create_default_account_plan();

insert into public.account_plans (user_id, plan)
select id, 'free'
from auth.users
on conflict (user_id) do nothing;

create or replace function public.enforce_account_ad_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  account_plan text;
  account_ad_count bigint;
  account_ad_limit integer;
begin
  if new.user_id is null then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));

  select plan into account_plan
  from public.account_plans
  where user_id = new.user_id;

  account_plan := coalesce(account_plan, 'free');
  account_ad_limit := case when account_plan = 'partner' then 50 else 3 end;

  select count(*) into account_ad_count
  from public.ads
  where user_id = new.user_id;

  if account_ad_count >= account_ad_limit then
    raise exception using
      errcode = 'P0001',
      message = case
        when account_plan = 'partner' then 'AD_PLAN_LIMIT:partner:50'
        else 'AD_PLAN_LIMIT:free:3'
      end;
  end if;

  return new;
end;
$$;

drop trigger if exists ads_enforce_account_ad_limit on public.ads;
create trigger ads_enforce_account_ad_limit
  before insert on public.ads
  for each row execute function public.enforce_account_ad_limit();

create table if not exists public.featured_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  featured_at timestamptz not null default now(),
  featured_by uuid references auth.users(id) on delete set null
);

alter table public.featured_users enable row level security;
revoke all on public.featured_users from public, anon, authenticated;
grant select on public.featured_users to anon, authenticated;
grant all on public.featured_users to service_role;

drop policy if exists "Anyone can view featured users" on public.featured_users;
create policy "Anyone can view featured users"
  on public.featured_users for select
  to anon, authenticated
  using (true);

create table if not exists public.featured_ads (
  ad_id uuid primary key references public.ads(id) on delete cascade,
  featured_at timestamptz not null default now(),
  featured_by uuid references auth.users(id) on delete set null
);

alter table public.featured_ads enable row level security;
revoke all on public.featured_ads from public, anon, authenticated;
grant select on public.featured_ads to anon, authenticated;
grant all on public.featured_ads to service_role;

drop policy if exists "Anyone can view featured ads" on public.featured_ads;
create policy "Anyone can view featured ads"
  on public.featured_ads for select
  to anon, authenticated
  using (true);

create table if not exists public.ad_boosts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  ad_id uuid not null references public.ads(id) on delete cascade,
  duration_days integer not null check (duration_days between 1 and 3),
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  is_manual_bonus boolean not null default false,
  constraint ad_boosts_expiry_max_days_check check (expires_at <= started_at + interval '3 days')
);

alter table public.ad_boosts
  add column if not exists is_manual_bonus boolean not null default false;

alter table public.ad_boosts drop constraint if exists ad_boosts_check;
alter table public.ad_boosts drop constraint if exists ad_boosts_expiry_max_days_check;
alter table public.ad_boosts
  add constraint ad_boosts_expiry_max_days_check
  check (expires_at <= started_at + interval '3 days');

create index if not exists ad_boosts_user_started_at_idx
  on public.ad_boosts (user_id, started_at desc);
create index if not exists ad_boosts_ad_expires_at_idx
  on public.ad_boosts (ad_id, expires_at);

alter table public.ad_boosts enable row level security;
revoke all on public.ad_boosts from public, anon, authenticated;
grant select on public.ad_boosts to anon, authenticated;
grant all on public.ad_boosts to service_role;

drop policy if exists "Anyone can view active ad boosts" on public.ad_boosts;
create policy "Anyone can view active ad boosts"
  on public.ad_boosts for select
  to anon, authenticated
  using (expires_at > now());

drop policy if exists "Users can view their ad boost history" on public.ad_boosts;
create policy "Users can view their ad boost history"
  on public.ad_boosts for select
  to authenticated
  using (user_id = (select auth.uid()));

create or replace function public.create_ad_boost(target_ad_id uuid, duration_days integer)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  account_id uuid := auth.uid();
  account_plan text;
  ad_owner_id uuid;
  ad_status text;
  month_start timestamptz;
  next_month_start timestamptz;
  used_count integer;
  created_boost public.ad_boosts%rowtype;
begin
  if account_id is null then
    raise exception using errcode = '42501', message = 'Entre na sua conta para turbinar um anúncio.';
  end if;
  if duration_days is null or duration_days < 1 or duration_days > 3 then
    raise exception using errcode = '22023', message = 'A duração da turbinada deve ser de 1 a 3 dias.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(account_id::text, 0));

  select plan into account_plan
  from public.account_plans
  where user_id = account_id;
  if coalesce(account_plan, 'free') <> 'partner' then
    raise exception using errcode = 'P0001', message = 'PARTNER_PLAN_REQUIRED';
  end if;

  select user_id, moderation_status
  into ad_owner_id, ad_status
  from public.ads
  where id = target_ad_id;
  if not found or ad_owner_id <> account_id then
    raise exception using errcode = '42501', message = 'O anúncio não pertence à sua conta.';
  end if;
  if ad_status <> 'approved' then
    raise exception using errcode = 'P0001', message = 'Só anúncios aprovados podem ser turbinados.';
  end if;
  if exists (
    select 1
    from public.ad_boosts
    where ad_id = target_ad_id
      and expires_at > now()
  ) then
    raise exception using errcode = 'P0001', message = 'Este anúncio já está turbinado.';
  end if;

  month_start := date_trunc('month', now() at time zone 'America/Maceio')
    at time zone 'America/Maceio';
  next_month_start := month_start + interval '1 month';
  select count(*) into used_count
  from public.ad_boosts
  where user_id = account_id
    and started_at >= month_start
    and started_at < next_month_start
    and is_manual_bonus = false;
  if used_count >= 2 then
    raise exception using errcode = 'P0001', message = 'AD_BOOST_LIMIT:2';
  end if;

  insert into public.ad_boosts (user_id, ad_id, duration_days, expires_at)
  values (account_id, target_ad_id, duration_days, now() + make_interval(days => duration_days))
  returning * into created_boost;

  return jsonb_build_object(
    'boostId', created_boost.id,
    'expiresAt', created_boost.expires_at,
    'usedThisMonth', used_count + 1,
    'remainingThisMonth', 1 - used_count
  );
end;
$$;

revoke all on function public.create_ad_boost(uuid, integer) from public, anon;
grant execute on function public.create_ad_boost(uuid, integer) to authenticated;

create or replace function public.admin_set_account_plan(target_user_id uuid, target_plan text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  changed_at timestamptz := now();
  previous_plan text;
begin
  if target_plan not in ('free', 'partner') then
    raise exception using errcode = '22023', message = 'O plano solicitado não é válido.';
  end if;

  select plan into previous_plan
  from public.account_plans
  where user_id = target_user_id
  for update;

  insert into public.account_plans (user_id, plan, updated_at)
  values (target_user_id, target_plan, changed_at)
  on conflict (user_id) do update
    set plan = excluded.plan, updated_at = excluded.updated_at;

  if target_plan = 'free' then
    update public.ad_boosts
    set expires_at = changed_at
    where user_id = target_user_id
      and expires_at > changed_at;

    if previous_plan = 'partner' then
      delete from public.featured_ads as featured
      using public.ads as ad
      where featured.ad_id = ad.id
        and ad.user_id = target_user_id;

      delete from public.ads
      where user_id = target_user_id
        and id not in (
          select id
          from public.ads
          where user_id = target_user_id
          order by created_at desc, id desc
          limit 3
        );
    end if;
  end if;
end;
$$;

revoke all on function public.admin_set_account_plan(uuid, text) from public, anon, authenticated;
grant execute on function public.admin_set_account_plan(uuid, text) to service_role;

insert into public.featured_ads (ad_id, featured_by)
select ads.id, featured_users.featured_by
from public.featured_users
join public.ads on ads.user_id = featured_users.user_id
where ads.moderation_status = 'approved'
on conflict (ad_id) do nothing;

create or replace function public.admin_runtime_stats()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'databaseBytes', pg_catalog.pg_database_size(pg_catalog.current_database()),
    'storageBytes', coalesce((
      select pg_catalog.sum(
        case
          when (objects.metadata->>'size') ~ '^[0-9]+$'
            then (objects.metadata->>'size')::bigint
          else 0
        end
      )
      from storage.objects as objects
    ), 0),
    'storageObjects', (
      select pg_catalog.count(*)
      from storage.objects
    ),
    'activeConnections', (
      select pg_catalog.count(*)
      from pg_catalog.pg_stat_activity
      where backend_type = 'client backend'
    ),
    'maxConnections', (
      select setting::integer
      from pg_catalog.pg_settings
      where name = 'max_connections'
    )
  );
$$;

revoke all on function public.admin_runtime_stats() from public, anon, authenticated;
grant execute on function public.admin_runtime_stats() to service_role;

create or replace function public.admin_user_storage_objects(target_user_id uuid)
returns table(bucket_id text, name text)
language sql
stable
security definer
set search_path = ''
as $$
  select objects.bucket_id, objects.name
  from storage.objects as objects
  where objects.owner_id = target_user_id::text
     or objects.owner = target_user_id;
$$;

revoke all on function public.admin_user_storage_objects(uuid) from public, anon, authenticated;
grant execute on function public.admin_user_storage_objects(uuid) to service_role;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'ads_max_three_images'
      and conrelid = 'public.ads'::regclass
  ) then
    alter table public.ads
      add constraint ads_max_three_images
      check (cardinality(image_urls) <= 3);
  end if;
end
$$;

create table if not exists public.moderation_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  ad_id uuid references public.ads(id) on delete set null,
  decision text not null check (decision in ('approved', 'blocked', 'error')),
  reason text not null check (char_length(reason) <= 240),
  created_at timestamptz not null default now()
);

alter table public.moderation_logs enable row level security;
revoke all on public.moderation_logs from public, anon, authenticated;
grant all on public.moderation_logs to service_role;

drop policy if exists "Service role can access moderation logs" on public.moderation_logs;
create policy "Service role can access moderation logs"
  on public.moderation_logs for all
  to service_role
  using (true)
  with check (true);

alter table public.ads enable row level security;
grant usage on schema public to anon, authenticated;
grant select on public.ads to anon, authenticated;
revoke insert, update, delete on public.ads from anon;
revoke insert, update on public.ads from authenticated;
grant delete on public.ads to authenticated;
grant select, insert, update, delete on public.ads to service_role;

drop policy if exists "Anyone can view ads" on public.ads;
create policy "Anyone can view ads"
  on public.ads for select
  to anon, authenticated
  using (moderation_status = 'approved');

drop policy if exists ads_owner_select on public.ads;
create policy ads_owner_select
  on public.ads for select
  to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "Anyone can publish ads" on public.ads;
drop policy if exists "Authenticated users can publish ads" on public.ads;
drop policy if exists "Users can update their own ads" on public.ads;

drop policy if exists "Users can delete their own ads" on public.ads;
create policy "Users can delete their own ads"
  on public.ads for delete
  to authenticated
  using (user_id = (select auth.uid()));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'ad-photos',
  'ad-photos',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'moderation-pending-photos',
  'moderation-pending-photos',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'profile-photos',
  'profile-photos',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Anyone can view profile photos" on storage.objects;
create policy "Anyone can view profile photos"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'profile-photos');

drop policy if exists "Users can upload their own profile photos" on storage.objects;
create policy "Users can upload their own profile photos"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'profile-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

drop policy if exists "Users can replace their own profile photos" on storage.objects;
create policy "Users can replace their own profile photos"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'profile-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  )
  with check (
    bucket_id = 'profile-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

drop policy if exists "Users can delete their own profile photos" on storage.objects;
create policy "Users can delete their own profile photos"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'profile-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

drop policy if exists "Anyone can view ad photos" on storage.objects;
create policy "Anyone can view ad photos"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'ad-photos');

drop policy if exists "Anyone can upload ad photos" on storage.objects;
drop policy if exists "Users can upload their own ad photos" on storage.objects;
drop policy if exists "Only the moderation function can upload ad photos" on storage.objects;
create policy "Only the moderation function can upload ad photos"
  on storage.objects as restrictive
  for insert
  to anon, authenticated
  with check (bucket_id <> 'ad-photos');

drop policy if exists "Users can delete their own ad photos" on storage.objects;
create policy "Users can delete their own ad photos"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'ad-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

create table if not exists public.ad_reports (
  id uuid primary key default gen_random_uuid(),
  ad_id uuid not null references public.ads(id) on delete cascade,
  ad_title text not null,
  reporter_id uuid not null references auth.users(id) on delete cascade,
  reported_user_id uuid references auth.users(id) on delete set null,
  reason text not null check (char_length(btrim(reason)) between 1 and 240),
  status text not null default 'open'
    check (status in ('open', 'dismissed', 'ad_deleted', 'user_suspended')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id) on delete set null
);

delete from public.ad_reports where ad_id is null;
alter table public.ad_reports alter column ad_id set not null;
alter table public.ad_reports drop constraint if exists ad_reports_ad_id_fkey;
alter table public.ad_reports
  add constraint ad_reports_ad_id_fkey
  foreign key (ad_id) references public.ads(id) on delete cascade;

create unique index if not exists ad_reports_reporter_ad_open_idx
  on public.ad_reports (reporter_id, ad_id)
  where ad_id is not null and status = 'open';
create index if not exists ad_reports_status_created_at_idx
  on public.ad_reports (status, created_at desc);
alter table public.ad_reports enable row level security;
revoke all on public.ad_reports from public, anon, authenticated;
grant all on public.ad_reports to service_role;

create table if not exists public.ad_contact_clicks (
  id bigint generated always as identity primary key,
  ad_id uuid not null references public.ads(id) on delete cascade,
  clicked_at timestamptz not null default now()
);

create index if not exists ad_contact_clicks_ad_clicked_at_idx
  on public.ad_contact_clicks (ad_id, clicked_at desc);
alter table public.ad_contact_clicks enable row level security;
revoke all on public.ad_contact_clicks from public, anon, authenticated;
grant all on public.ad_contact_clicks to service_role;

create or replace function public.record_ad_contact_click(target_ad_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if target_ad_id is null or not exists (
    select 1 from public.ads
    where id = target_ad_id and moderation_status = 'approved'
  ) then
    raise exception using errcode = '22023', message = 'O anúncio não está disponível.';
  end if;
  insert into public.ad_contact_clicks (ad_id) values (target_ad_id);
end;
$$;
revoke all on function public.record_ad_contact_click(uuid) from public;
grant execute on function public.record_ad_contact_click(uuid) to anon, authenticated;

create or replace function public.admin_set_account_plan_with_expiry(
  target_user_id uuid,
  target_plan text,
  target_expires_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if target_plan not in ('free', 'partner') then
    raise exception using errcode = '22023', message = 'O plano solicitado não é válido.';
  end if;
  if target_plan = 'free' and target_expires_at is not null then
    raise exception using errcode = '22023', message = 'O plano gratuito não aceita validade.';
  end if;
  perform public.admin_set_account_plan(target_user_id, target_plan);
  update public.account_plans
  set partner_expires_at = case when target_plan = 'partner' then target_expires_at else null end
  where user_id = target_user_id;
end;
$$;
revoke all on function public.admin_set_account_plan_with_expiry(uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.admin_set_account_plan_with_expiry(uuid, text, timestamptz)
  to service_role;

create or replace function public.admin_business_stats()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with partner_stats as (
    select count(*)::integer as count from public.account_plans where plan = 'partner'
  ),
  active_boosts as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', boost.id, 'adId', ad.id, 'userId', boost.user_id, 'title', ad.title,
      'seller', ad.seller, 'startedAt', boost.started_at, 'expiresAt', boost.expires_at,
      'durationDays', boost.duration_days, 'manualBonus', boost.is_manual_bonus
    ) order by boost.expires_at), '[]'::jsonb) as items
    from public.ad_boosts as boost
    join public.ads as ad on ad.id = boost.ad_id
    where boost.expires_at > now()
  ),
  category_stats as (
    select coalesce(jsonb_agg(jsonb_build_object('label', category, 'count', amount)
      order by amount desc, category), '[]'::jsonb) as items
    from (
      select coalesce(nullif(btrim(category), ''), 'Sem categoria') as category, count(*)::integer as amount
      from public.ads where moderation_status = 'approved' group by 1
    ) as counts
  ),
  location_stats as (
    select coalesce(jsonb_agg(jsonb_build_object('label', location, 'count', amount)
      order by amount desc, location), '[]'::jsonb) as items
    from (
      select coalesce(nullif(btrim(location), ''), 'Sem localidade') as location, count(*)::integer as amount
      from public.ads where moderation_status = 'approved' group by 1
    ) as counts
  )
  select jsonb_build_object(
    'partnerCount', partner_stats.count,
    'mrr', partner_stats.count * 39.90,
    'activeBoosts', active_boosts.items,
    'adsByCategory', category_stats.items,
    'adsByLocation', location_stats.items,
    'whatsappClicks', (select count(*)::integer from public.ad_contact_clicks),
    'openReports', (select count(*)::integer from public.ad_reports where status = 'open')
  )
  from partner_stats, active_boosts, category_stats, location_stats;
$$;
revoke all on function public.admin_business_stats() from public, anon, authenticated;
grant execute on function public.admin_business_stats() to service_role;

create or replace function public.is_moderation_retry_secret(candidate text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select candidate is not null
    and char_length(candidate) >= 32
    and exists (
      select 1 from vault.decrypted_secrets
      where name = 'moderation_retry_secret' and decrypted_secret = candidate
    );
$$;
revoke all on function public.is_moderation_retry_secret(text) from public, anon, authenticated;
grant execute on function public.is_moderation_retry_secret(text) to service_role;

create table if not exists public.store_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.store_settings enable row level security;
grant select on public.store_settings to anon, authenticated;
grant all on public.store_settings to service_role;
drop policy if exists "Public can read store settings" on public.store_settings;
create policy "Public can read store settings"
  on public.store_settings for select
  to anon, authenticated
  using (true);

insert into public.store_settings (key, value)
values (
  'global_banner',
  jsonb_build_object(
    'enabled', true,
    'title', 'Seu bairro, suas boas escolhas',
    'subtitle', 'Encontre e anuncie produtos e serviços perto de você.',
    'buttonLabel', 'Publicar agora',
    'buttonUrl', '',
    'noticeEnabled', false,
    'noticeText', ''
  )
)
on conflict (key) do nothing;

create table if not exists public.moderation_retry_queue (
  ad_id uuid primary key references public.ads(id) on delete cascade,
  job_id uuid not null,
  photo_paths text[] not null default '{}',
  pending_photo_paths text[] not null default '{}',
  review_hold boolean not null default false,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  moderated_photo_count integer not null default 0 check (moderated_photo_count >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.moderation_retry_queue
  add column if not exists pending_photo_paths text[] not null default '{}';

alter table public.moderation_retry_queue enable row level security;
revoke all on public.moderation_retry_queue from public, anon, authenticated;
grant all on public.moderation_retry_queue to service_role;

create or replace function public.claim_moderation_retry_jobs(p_limit integer default 1)
returns table(ad_id uuid, job_id uuid, photo_paths text[], attempt_count integer, moderated_photo_count integer)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with due_rows as (
    select queue.ad_id
    from public.moderation_retry_queue as queue
    where not queue.review_hold
      and queue.next_attempt_at <= now()
      and (queue.lease_until is null or queue.lease_until <= now())
    order by queue.next_attempt_at
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 1), 5))
  )
  update public.moderation_retry_queue as queue
  set lease_until = now() + interval '15 minutes',
      updated_at = now()
  from due_rows
  where queue.ad_id = due_rows.ad_id
  returning queue.ad_id, queue.job_id, queue.photo_paths, queue.attempt_count, queue.moderated_photo_count;
end;
$$;
revoke all on function public.claim_moderation_retry_jobs(integer) from public, anon, authenticated;
grant execute on function public.claim_moderation_retry_jobs(integer) to service_role;
