drop policy if exists "Anyone can view profile photos" on storage.objects;
drop policy if exists "Users can list their own profile photos" on storage.objects;

create policy "Users can list their own profile photos"
on storage.objects
for select
to authenticated
using (
  bucket_id = 'profile-photos'
  and (storage.foldername(name))[1] = (select auth.uid()::text)
);
