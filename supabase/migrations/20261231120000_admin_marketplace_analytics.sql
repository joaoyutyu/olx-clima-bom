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
