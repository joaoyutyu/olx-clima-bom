alter table public.account_plans
  add column if not exists partner_expires_at timestamptz;

create index if not exists account_plans_partner_expires_at_idx
  on public.account_plans (partner_expires_at)
  where plan = 'partner' and partner_expires_at is not null;

alter table public.ad_boosts
  add column if not exists is_manual_bonus boolean not null default false;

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

create table if not exists public.moderation_retry_queue (
  ad_id uuid primary key references public.ads(id) on delete cascade,
  job_id uuid not null,
  photo_paths text[] not null default '{}',
  attempt_count integer not null default 0 check (attempt_count >= 0),
  moderated_photo_count integer not null default 0 check (moderated_photo_count >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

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
    where queue.next_attempt_at <= now()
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

create table if not exists public.ad_reports (
  id uuid primary key default gen_random_uuid(),
  ad_id uuid references public.ads(id) on delete set null,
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
    select count(*)::integer as count
    from public.account_plans
    where plan = 'partner'
  ),
  active_boosts as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', boost.id,
      'adId', ad.id,
      'userId', boost.user_id,
      'title', ad.title,
      'seller', ad.seller,
      'startedAt', boost.started_at,
      'expiresAt', boost.expires_at,
      'durationDays', boost.duration_days,
      'manualBonus', boost.is_manual_bonus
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
      from public.ads
      where moderation_status = 'approved'
      group by 1
    ) as counts
  ),
  location_stats as (
    select coalesce(jsonb_agg(jsonb_build_object('label', location, 'count', amount)
      order by amount desc, location), '[]'::jsonb) as items
    from (
      select coalesce(nullif(btrim(location), ''), 'Sem localidade') as location, count(*)::integer as amount
      from public.ads
      where moderation_status = 'approved'
      group by 1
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
      select 1
      from vault.decrypted_secrets
      where name = 'moderation_retry_secret'
        and decrypted_secret = candidate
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
