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
  animal_avatar text not null default '🦁'
    check (animal_avatar in ('🐶', '🐱', '🐰', '🦊', '🐻', '🐼', '🦁', '🐸', '🐵', '🐢')),
  updated_at timestamptz not null default now()
);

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
  updated_at timestamptz not null default now()
);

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
  constraint ad_boosts_expiry_max_days_check check (expires_at <= started_at + interval '3 days')
);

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
    and started_at < next_month_start;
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
