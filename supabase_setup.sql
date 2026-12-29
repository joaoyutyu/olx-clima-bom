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
  animal_avatar text not null default '🐶'
    check (animal_avatar in ('🐶', '🐱', '🐰', '🦊', '🐻', '🐼', '🦁', '🐸', '🐵', '🐢')),
  updated_at timestamptz not null default now()
);

alter table public.user_profiles enable row level security;
grant select on public.user_profiles to anon, authenticated;
grant insert, update on public.user_profiles to authenticated;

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
grant select, insert, update on public.ads to service_role;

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
