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
