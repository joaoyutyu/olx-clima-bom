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
  plan text not null default 'free' check (plan in ('free', 'partner', 'featured')),
  partner_expires_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.account_plans
  drop constraint if exists account_plans_plan_check;
alter table public.account_plans
  add constraint account_plans_plan_check
  check (plan in ('free', 'partner', 'featured'));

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
  where account_plans.plan in ('partner', 'featured')
    and account_plans.user_id = any(requested_user_ids);
$$;

revoke all on function public.get_partner_account_ids(uuid[]) from public, anon, authenticated;
grant execute on function public.get_partner_account_ids(uuid[]) to anon, authenticated;

create or replace function public.get_featured_account_ids(requested_user_ids uuid[])
returns table(user_id uuid)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select account_plans.user_id
  from public.account_plans
  where account_plans.plan = 'featured'
    and account_plans.user_id = any(requested_user_ids);
$$;

revoke all on function public.get_featured_account_ids(uuid[]) from public, anon, authenticated;
grant execute on function public.get_featured_account_ids(uuid[]) to anon, authenticated;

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
  account_ad_limit := case
    when account_plan = 'featured' then 150
    when account_plan = 'partner' then 50
    else 3
  end;

  select count(*) into account_ad_count
  from public.ads
  where user_id = new.user_id;

  if account_ad_count >= account_ad_limit then
    raise exception using
      errcode = 'P0001',
      message = format('AD_PLAN_LIMIT:%s:%s', account_plan, account_ad_limit);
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
  if coalesce(account_plan, 'free') <> 'featured' then
    raise exception using errcode = 'P0001', message = 'FEATURED_PLAN_REQUIRED';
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
  if target_plan not in ('free', 'partner', 'featured') then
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

    if previous_plan in ('partner', 'featured') then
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
drop policy if exists "Users can list their own profile photos" on storage.objects;
create policy "Users can list their own profile photos"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'profile-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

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
drop policy if exists "Users can list their own ad photos" on storage.objects;
create policy "Users can list their own ad photos"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'ad-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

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
  if target_plan not in ('free', 'partner', 'featured') then
    raise exception using errcode = '22023', message = 'O plano solicitado não é válido.';
  end if;
  if target_plan = 'free' and target_expires_at is not null then
    raise exception using errcode = '22023', message = 'O plano gratuito não aceita validade.';
  end if;
  perform public.admin_set_account_plan(target_user_id, target_plan);
  update public.account_plans
  set partner_expires_at = case when target_plan <> 'free' then target_expires_at else null end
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
  featured_stats as (
    select count(*)::integer as count from public.account_plans where plan = 'featured'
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
    'featuredCount', featured_stats.count,
    'mrr', partner_stats.count * 39.90 + featured_stats.count * 79.90,
    'activeBoosts', active_boosts.items,
    'adsByCategory', category_stats.items,
    'adsByLocation', location_stats.items,
    'whatsappClicks', (select count(*)::integer from public.ad_contact_clicks),
    'openReports', (select count(*)::integer from public.ad_reports where status = 'open')
  )
  from partner_stats, featured_stats, active_boosts, category_stats, location_stats;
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

create table if not exists public.marketplace_analytics_events (
  event_date date not null,
  event_type text not null check (event_type in ('visit', 'ad_view')),
  visitor_id uuid not null,
  ad_id uuid references public.ads(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint marketplace_analytics_event_shape check (
    (event_type = 'visit' and ad_id is null)
    or (event_type = 'ad_view' and ad_id is not null)
  )
);

create unique index if not exists marketplace_analytics_daily_visit_unique
  on public.marketplace_analytics_events (event_date, visitor_id)
  where event_type = 'visit';

create unique index if not exists marketplace_analytics_daily_ad_view_unique
  on public.marketplace_analytics_events (event_date, visitor_id, ad_id)
  where event_type = 'ad_view';

create index if not exists marketplace_analytics_events_date_type_idx
  on public.marketplace_analytics_events (event_date, event_type);

alter table public.marketplace_analytics_events enable row level security;
revoke all on public.marketplace_analytics_events from public, anon, authenticated;
grant all on public.marketplace_analytics_events to service_role;

create or replace function public.record_marketplace_analytics_event(
  p_event_type text,
  p_visitor_id uuid,
  p_ad_id uuid default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  event_day date := (pg_catalog.now() at time zone 'UTC')::date;
begin
  if p_visitor_id is null
    or p_event_type is null
    or p_event_type not in ('visit', 'ad_view')
    or (p_event_type = 'visit' and p_ad_id is not null)
    or (p_event_type = 'ad_view' and p_ad_id is null)
  then
    raise exception using errcode = '22023', message = 'Evento de métricas inválido.';
  end if;

  if p_event_type = 'ad_view' and not exists (
    select 1
    from public.ads
    where id = p_ad_id
      and moderation_status = 'approved'
  ) then
    raise exception using errcode = '22023', message = 'O anúncio não está disponível.';
  end if;

  update public.admin_analytics_metadata
  set events_cleaned_through = event_day
  where singleton
    and (events_cleaned_through is null or events_cleaned_through < event_day);

  if found then
    delete from public.marketplace_analytics_events
    where event_date < event_day - 90;
  end if;

  insert into public.marketplace_analytics_events (event_date, event_type, visitor_id, ad_id)
  values (event_day, p_event_type, p_visitor_id, p_ad_id)
  on conflict do nothing;
end;
$$;

revoke all on function public.record_marketplace_analytics_event(text, uuid, uuid) from public;
grant execute on function public.record_marketplace_analytics_event(text, uuid, uuid) to anon, authenticated;

create table if not exists public.marketplace_photo_uploads_daily (
  upload_date date primary key,
  photo_count bigint not null default 0 check (photo_count >= 0)
);

alter table public.marketplace_photo_uploads_daily enable row level security;
revoke all on public.marketplace_photo_uploads_daily from public, anon, authenticated;
grant all on public.marketplace_photo_uploads_daily to service_role;

create or replace function public.track_marketplace_photo_upload()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if pg_catalog.lower(coalesce(new.metadata ->> 'mimetype', '')) like 'image/%'
    or pg_catalog.lower(new.name) ~ '\.(avif|bmp|gif|jpe?g|png|svg|webp)$'
  then
    insert into public.marketplace_photo_uploads_daily (upload_date, photo_count)
    values ((new.created_at at time zone 'UTC')::date, 1)
    on conflict (upload_date) do update
      set photo_count = public.marketplace_photo_uploads_daily.photo_count + 1;
  end if;
  return new;
end;
$$;

revoke all on function public.track_marketplace_photo_upload() from public, anon, authenticated;
drop trigger if exists marketplace_photo_upload_count on storage.objects;
create trigger marketplace_photo_upload_count
  after insert on storage.objects
  for each row execute function public.track_marketplace_photo_upload();

create table if not exists public.admin_runtime_snapshots (
  sampled_at timestamptz primary key,
  cpu_counters jsonb not null default '[]'::jsonb,
  cpu_percent double precision check (cpu_percent is null or cpu_percent between 0 and 100),
  memory_total_bytes bigint,
  memory_available_bytes bigint,
  disk_total_bytes bigint,
  disk_available_bytes bigint,
  database_bytes bigint,
  storage_bytes bigint,
  active_connections bigint
);

alter table public.admin_runtime_snapshots enable row level security;
revoke all on public.admin_runtime_snapshots from public, anon, authenticated;
grant all on public.admin_runtime_snapshots to service_role;

create table if not exists public.admin_analytics_metadata (
  singleton boolean primary key default true check (singleton),
  events_started_at timestamptz not null default now(),
  photos_started_at timestamptz not null default now(),
  snapshots_started_at timestamptz not null default now(),
  events_cleaned_through date
);

alter table public.admin_analytics_metadata
  add column if not exists events_cleaned_through date;

alter table public.admin_analytics_metadata enable row level security;
revoke all on public.admin_analytics_metadata from public, anon, authenticated;
grant all on public.admin_analytics_metadata to service_role;
insert into public.admin_analytics_metadata (singleton)
values (true)
on conflict (singleton) do nothing;

create or replace function public.admin_marketplace_analytics(period_days integer default 7)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  report_day date := (pg_catalog.now() at time zone 'UTC')::date;
  report jsonb;
begin
  if period_days is null or period_days not in (7, 30, 90) then
    raise exception using errcode = '22023', message = 'O período deve ser 7, 30 ou 90 dias.';
  end if;

  with day_series as (
    select (report_day - (period_days - 1) + offsets.day_offset)::date as report_date
    from pg_catalog.generate_series(0, period_days - 1) as offsets(day_offset)
  ),
  event_totals as (
    select
      event_date,
      pg_catalog.count(*) filter (where event_type = 'visit') as visits,
      pg_catalog.count(*) filter (where event_type = 'ad_view') as ad_views
    from public.marketplace_analytics_events
    where event_date >= report_day - (period_days - 1)
    group by event_date
  ),
  user_totals as (
    select (created_at at time zone 'UTC')::date as created_date, pg_catalog.count(*) as total
    from auth.users
    where created_at >= ((report_day - (period_days - 1))::timestamp at time zone 'UTC')
    group by 1
  ),
  ad_totals as (
    select (created_at at time zone 'UTC')::date as created_date, pg_catalog.count(*) as total
    from public.ads
    where created_at >= ((report_day - (period_days - 1))::timestamp at time zone 'UTC')
    group by 1
  ),
  photo_totals as (
    select upload_date, photo_count
    from public.marketplace_photo_uploads_daily
    where upload_date >= report_day - (period_days - 1)
  ),
  daily_series as (
    select
      day_series.report_date,
      coalesce(event_totals.visits, 0) as visits,
      coalesce(event_totals.ad_views, 0) as ad_views,
      coalesce(user_totals.total, 0) as new_users,
      coalesce(ad_totals.total, 0) as new_ads,
      coalesce(photo_totals.photo_count, 0) as uploaded_photos
    from day_series
    left join event_totals on event_totals.event_date = day_series.report_date
    left join user_totals on user_totals.created_date = day_series.report_date
    left join ad_totals on ad_totals.created_date = day_series.report_date
    left join photo_totals on photo_totals.upload_date = day_series.report_date
  ),
  photo_storage as (
    select
      pg_catalog.count(*) as photo_count,
      coalesce(pg_catalog.sum(
        case
          when (objects.metadata ->> 'size') ~ '^[0-9]+$'
            then (objects.metadata ->> 'size')::bigint
          else 0
        end
      ), 0) as photo_bytes
    from storage.objects as objects
    where pg_catalog.lower(coalesce(objects.metadata ->> 'mimetype', '')) like 'image/%'
      or pg_catalog.lower(objects.name) ~ '\.(avif|bmp|gif|jpe?g|png|svg|webp)$'
  )
  select pg_catalog.jsonb_build_object(
    'days', period_days,
    'eventsStartedAt', (select events_started_at from public.admin_analytics_metadata where singleton),
    'photosStartedAt', (select photos_started_at from public.admin_analytics_metadata where singleton),
    'visitorsToday', (
      select pg_catalog.count(*)
      from public.marketplace_analytics_events
      where event_date = report_day and event_type = 'visit'
    ),
    'uniqueVisitors30d', (
      select pg_catalog.count(distinct visitor_id)
      from public.marketplace_analytics_events
      where event_date >= report_day - 29 and event_type = 'visit'
    ),
    'users', (select pg_catalog.count(*) from auth.users),
    'publishedAds', (
      select pg_catalog.count(*)
      from public.ads
      where moderation_status = 'approved'
    ),
    'adViewsToday', (
      select pg_catalog.count(*)
      from public.marketplace_analytics_events
      where event_date = report_day and event_type = 'ad_view'
    ),
    'photosUploadedToday', coalesce((
      select photo_count
      from public.marketplace_photo_uploads_daily
      where upload_date = report_day
    ), 0),
    'photosStored', photo_storage.photo_count,
    'photoStorageBytes', photo_storage.photo_bytes,
    'runtimeSamples', coalesce((
      select pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'sampledAt', sampled_at,
          'cpuPercent', cpu_percent,
          'memoryTotalBytes', memory_total_bytes,
          'memoryAvailableBytes', memory_available_bytes,
          'databaseBytes', database_bytes,
          'storageBytes', storage_bytes
        ) order by sampled_at
      )
      from public.admin_runtime_snapshots
      where sampled_at >= pg_catalog.now() - (period_days * interval '1 day')
    ), '[]'::jsonb),
    'series', coalesce((
      select pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'date', report_date,
          'visitors', visits,
          'adViews', ad_views,
          'newUsers', new_users,
          'newAds', new_ads,
          'uploadedPhotos', uploaded_photos
        ) order by report_date
      )
      from daily_series
    ), '[]'::jsonb)
  )
  into report
  from photo_storage;

  return report;
end;
$$;

revoke all on function public.admin_marketplace_analytics(integer) from public, anon, authenticated;
grant execute on function public.admin_marketplace_analytics(integer) to service_role;

create table if not exists public.site_error_logs (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default pg_catalog.now(),
  session_id uuid not null,
  category text not null check (
    category in ('runtime', 'unhandled_rejection', 'console', 'resource')
  ),
  message text not null check (char_length(message) between 1 and 500),
  source text check (source is null or char_length(source) <= 120),
  line_number integer check (line_number is null or line_number between 0 and 10000000),
  column_number integer check (column_number is null or column_number between 0 and 10000000)
);

create index if not exists site_error_logs_created_at_idx
  on public.site_error_logs (created_at desc);

create index if not exists site_error_logs_session_created_at_idx
  on public.site_error_logs (session_id, created_at desc);

alter table public.site_error_logs enable row level security;
revoke all on public.site_error_logs from public, anon, authenticated;
grant all on public.site_error_logs to service_role;

create or replace function public.record_site_error(
  p_session_id uuid,
  p_category text,
  p_message text,
  p_source text default null,
  p_line_number integer default null,
  p_column_number integer default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  clean_message text;
  clean_source text;
begin
  if p_session_id is null
    or p_category is null
    or p_category not in ('runtime', 'unhandled_rejection', 'console', 'resource')
    or p_message is null
    or char_length(p_message) > 500
  then
    raise exception using errcode = '22023', message = 'Registro de erro inválido.';
  end if;

  clean_message := pg_catalog.btrim(p_message);
  clean_message := pg_catalog.regexp_replace(clean_message, 'https?://[^[:space:]]+', '[url]', 'gi');
  clean_message := pg_catalog.regexp_replace(clean_message, '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email]', 'g');
  clean_message := pg_catalog.regexp_replace(clean_message, 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]*)?', '[token]', 'g');
  clean_message := pg_catalog.regexp_replace(clean_message, 'sb_(secret|publishable)_[A-Za-z0-9_-]+', '[key]', 'gi');
  clean_message := pg_catalog.regexp_replace(clean_message, 'Bearer[[:space:]]+[A-Za-z0-9._~-]+', 'Bearer [token]', 'gi');
  clean_message := pg_catalog.regexp_replace(clean_message, '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', '[id]', 'gi');
  clean_message := pg_catalog.regexp_replace(clean_message, '\+?[0-9][0-9 ().-]{7,}[0-9]', '[number]', 'g');
  clean_message := pg_catalog.left(clean_message, 500);

  if clean_message = '' then
    clean_message := 'Erro sem mensagem.';
  end if;

  clean_source := case
    when p_source is null then null
    else pg_catalog.regexp_replace(p_source, '^.*[\\/]', '')
  end;
  if clean_source is not null and clean_source !~ '^[A-Za-z0-9_.-]{1,120}$' then
    clean_source := null;
  end if;

  if (
    select pg_catalog.count(*)
    from public.site_error_logs
    where session_id = p_session_id
      and created_at >= pg_catalog.now() - interval '1 hour'
  ) >= 20 then
    return false;
  end if;

  delete from public.site_error_logs
  where created_at < pg_catalog.now() - interval '90 days';

  insert into public.site_error_logs (
    session_id,
    category,
    message,
    source,
    line_number,
    column_number
  )
  values (
    p_session_id,
    p_category,
    clean_message,
    clean_source,
    case when p_line_number between 0 and 10000000 then p_line_number else null end,
    case when p_column_number between 0 and 10000000 then p_column_number else null end
  );

  return true;
end;
$$;

revoke all on function public.record_site_error(uuid, text, text, text, integer, integer) from public;
grant execute on function public.record_site_error(uuid, text, text, text, integer, integer) to anon, authenticated;
