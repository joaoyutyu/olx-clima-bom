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
