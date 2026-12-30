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
