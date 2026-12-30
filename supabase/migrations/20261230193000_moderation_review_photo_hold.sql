alter table public.moderation_retry_queue
  add column if not exists review_hold boolean not null default false;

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
