drop policy if exists "Anyone can view ad photos" on storage.objects;
drop policy if exists "Users can list their own ad photos" on storage.objects;

create policy "Users can list their own ad photos"
on storage.objects
for select
to authenticated
using (
  bucket_id = 'ad-photos'
  and (storage.foldername(name))[1] = (select auth.uid()::text)
);
