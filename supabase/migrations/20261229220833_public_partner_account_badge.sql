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
