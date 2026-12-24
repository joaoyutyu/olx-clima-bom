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
  created_at timestamptz not null default now()
);

alter table public.ads enable row level security;
grant usage on schema public to anon, authenticated;
grant select, insert on public.ads to anon, authenticated;

drop policy if exists "Anyone can view ads" on public.ads;
create policy "Anyone can view ads"
  on public.ads for select
  to anon, authenticated
  using (true);

drop policy if exists "Anyone can publish ads" on public.ads;
create policy "Anyone can publish ads"
  on public.ads for insert
  to anon, authenticated
  with check (
    char_length(btrim(title)) between 1 and 80
    and price >= 0
    and char_length(btrim(description)) > 0
    and char_length(btrim(seller)) > 0
    and char_length(btrim(phone)) > 0
  );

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

drop policy if exists "Anyone can view ad photos" on storage.objects;
create policy "Anyone can view ad photos"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'ad-photos');

drop policy if exists "Anyone can upload ad photos" on storage.objects;
create policy "Anyone can upload ad photos"
  on storage.objects for insert
  to anon, authenticated
  with check (bucket_id = 'ad-photos');
