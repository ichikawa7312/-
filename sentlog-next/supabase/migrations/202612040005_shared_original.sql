create or replace function ark_private.apply_retirement() returns trigger language plpgsql security definer
set search_path='' as $$
declare allowed jsonb; archive_ids jsonb; hashes text[]; h text;
begin
  if auth.uid() is distinct from new.owner_id then raise exception 'ARK_ACCOUNT_CHANGED'; end if;
  perform ark_private.case_lock(new.owner_id,new.project_id);
  if not exists(select 1 from public.ark_projects p where p.owner_id=new.owner_id and p.id=new.project_id) then
    raise exception 'ARK_CASE_NOT_FOUND';
  end if;
  select r.files,r.record_ids into strict allowed,archive_ids from public.ark_archive_receipts r
    where r.owner_id=new.owner_id and r.project_id=new.project_id and r.manifest_hash=new.manifest_hash;
  if new.kind='case' then
    if exists(select 1 from public.ark_attachments a where a.owner_id=new.owner_id and a.project_id=new.project_id and not
      exists(select 1 from jsonb_to_recordset(allowed) as f(kind text,hash text) where f.kind=a.kind and f.hash=a.digest)) or
       exists(select 1 from public.ark_file_claims c where c.owner_id=new.owner_id and c.project_id=new.project_id and not
      exists(select 1 from jsonb_to_recordset(allowed) as f(kind text,hash text) where f.kind=c.kind and f.hash=c.digest)) or
       exists(select 1 from public.ark_records r where r.owner_id=new.owner_id and r.project_id=new.project_id
      and not exists(select 1 from jsonb_array_elements_text(archive_ids) as i(value) where i.value=r.id::text)) or exists(
      select 1 from public.ark_records r cross join lateral (values (r.payload->'original'),(r.payload->'preview')) as asset(data)
      where r.owner_id=new.owner_id and r.project_id=new.project_id and r.payload->>'type'='media'
      and not exists(select 1 from jsonb_to_recordset(allowed) as f(kind text,hash text)
        where f.kind=asset.data->>'kind' and f.hash=asset.data->>'hash')
    ) then raise exception 'ARK_PC_ARCHIVE_OUTDATED'; end if;
  else
    if not exists(select 1 from public.ark_attachments a where a.owner_id=new.owner_id and a.project_id=new.project_id
      and a.kind=new.kind and a.digest=new.digest) then raise exception 'ARK_ORIGINAL_NOT_FOUND'; end if;
    if (select count(distinct coalesce(r.payload->>'photoId',r.id::text)) from public.ark_records r where
      r.owner_id=new.owner_id and r.project_id=new.project_id and r.payload->>'type'='media'
      and r.payload->'original'->>'hash'=new.digest)>1 then raise exception 'ARK_SHARED_ORIGINAL'; end if;
    if not exists(select 1 from jsonb_to_recordset(allowed) as f(kind text,hash text) where f.kind=new.kind and f.hash=new.digest)
      then raise exception 'ARK_ORIGINAL_NOT_ARCHIVED'; end if;
  end if;
  select array_agg(distinct x.digest order by x.digest) into hashes from (
    select a.digest from public.ark_attachments a where a.owner_id=new.owner_id and a.project_id=new.project_id
      and (new.kind='case' or (a.kind=new.kind and a.digest=new.digest))
    union select c.digest from public.ark_file_claims c where c.owner_id=new.owner_id and c.project_id=new.project_id
      and (new.kind='case' or (c.kind=new.kind and c.digest=new.digest))
    union select asset.data->>'hash' from public.ark_records r
      cross join lateral (values (r.payload->'original'),(r.payload->'preview')) as asset(data)
      where new.kind='case' and r.owner_id=new.owner_id and r.project_id=new.project_id and r.payload->>'type'='media'
      and (asset.data->>'hash') ~ '^[a-f0-9]{64}$'
  ) x;
  foreach h in array coalesce(hashes,array[]::text[]) loop perform ark_private.file_lock(new.owner_id,h); end loop;
  if new.kind='case' then
    delete from public.ark_projects p where p.owner_id=new.owner_id and p.id=new.project_id;
  else
    delete from public.ark_attachments a where a.owner_id=new.owner_id and a.project_id=new.project_id and a.kind=new.kind and a.digest=new.digest;
    delete from public.ark_file_claims c where c.owner_id=new.owner_id and c.project_id=new.project_id and c.kind=new.kind and c.digest=new.digest;
  end if;
  foreach h in array coalesce(hashes,array[]::text[]) loop
    if not exists(select 1 from public.ark_attachments a where a.owner_id=new.owner_id and a.digest=h)
    and not exists(select 1 from public.ark_file_claims c where c.owner_id=new.owner_id and c.digest=h)
    and not exists(select 1 from public.ark_records r where r.owner_id=new.owner_id and r.project_id<>new.project_id
      and r.payload->>'type'='media' and (r.payload->'original'->>'hash'=h or r.payload->'preview'->>'hash'=h)
      and not exists(select 1 from public.ark_retirements t where t.owner_id=r.owner_id and t.project_id=r.project_id
        and t.kind='original' and t.digest=h)) then
      insert into public.ark_purgeable_files(owner_id,digest) values(new.owner_id,h) on conflict do nothing;
    end if;
  end loop;
  return null;
end $$;
