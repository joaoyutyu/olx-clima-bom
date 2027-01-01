alter table public.account_plans
  drop constraint if exists account_plans_plan_check;

alter table public.account_plans
  add constraint account_plans_plan_check
  check (plan in ('free', 'partner', 'featured'));

create index if not exists account_plans_paid_expires_at_idx
  on public.account_plans (partner_expires_at)
  where plan in ('partner', 'featured') and partner_expires_at is not null;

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
