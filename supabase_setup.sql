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
  image_urls text[] not null default '{}'::text[],
  user_id uuid references auth.users(id),
  created_at timestamptz not null default now()
);

alter table public.ads
  add column if not exists user_id uuid references auth.users(id);

alter table public.ads
  add column if not exists image_urls text[] not null default '{}'::text[];

update public.ads
set image_urls = array[image_url]
where image_url is not null
  and cardinality(image_urls) = 0;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'ads_max_three_images'
      and conrelid = 'public.ads'::regclass
  ) then
    alter table public.ads
      add constraint ads_max_three_images
      check (cardinality(image_urls) <= 3);
  end if;
end
$$;

alter table public.ads enable row level security;
grant usage on schema public to anon, authenticated;
grant select on public.ads to anon, authenticated;
grant insert, update, delete on public.ads to authenticated;
revoke insert, update, delete on public.ads from anon;

drop policy if exists "Anyone can view ads" on public.ads;
create policy "Anyone can view ads"
  on public.ads for select
  to anon, authenticated
  using (true);

drop policy if exists "Anyone can publish ads" on public.ads;
drop policy if exists "Authenticated users can publish ads" on public.ads;
create policy "Authenticated users can publish ads"
  on public.ads for insert
  to authenticated
  with check (
    user_id = (select auth.uid())
    and
    char_length(btrim(title)) between 1 and 80
    and price >= 0
    and char_length(btrim(description)) > 0
    and char_length(btrim(seller)) > 0
    and char_length(btrim(phone)) > 0
  );

drop policy if exists "Users can update their own ads" on public.ads;
create policy "Users can update their own ads"
  on public.ads for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and char_length(btrim(title)) between 1 and 80
    and price >= 0
    and char_length(btrim(description)) > 0
    and char_length(btrim(seller)) > 0
    and char_length(btrim(phone)) > 0
  );

drop policy if exists "Users can delete their own ads" on public.ads;
create policy "Users can delete their own ads"
  on public.ads for delete
  to authenticated
  using (user_id = (select auth.uid()));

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
drop policy if exists "Users can upload their own ad photos" on storage.objects;
create policy "Users can upload their own ad photos"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'ad-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

drop policy if exists "Users can delete their own ad photos" on storage.objects;
create policy "Users can delete their own ad photos"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'ad-photos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );
