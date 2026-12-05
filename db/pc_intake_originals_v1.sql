-- Immutable PDF parts for a second field device to collect the same base later.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('sentlog-pc-originals','sentlog-pc-originals',false,4194304,array['application/octet-stream']);
create policy sentlog_pc_originals_read on storage.objects for select to authenticated
using(bucket_id='sentlog-pc-originals' and (storage.foldername(name))[1]=(select auth.uid())::text);
create policy sentlog_pc_originals_create on storage.objects for insert to authenticated
with check(bucket_id='sentlog-pc-originals' and (storage.foldername(name))[1]=(select auth.uid())::text);
