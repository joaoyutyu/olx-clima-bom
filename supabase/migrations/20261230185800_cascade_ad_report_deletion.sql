delete from public.ad_reports where ad_id is null;
alter table public.ad_reports alter column ad_id set not null;
alter table public.ad_reports drop constraint if exists ad_reports_ad_id_fkey;
alter table public.ad_reports
  add constraint ad_reports_ad_id_fkey
  foreign key (ad_id) references public.ads(id) on delete cascade;
