alter table public.user_profiles
  add column if not exists banner_url text;
