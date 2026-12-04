-- Additive schema: no user data is deleted by installation.
create schema if not exists ark_private;
revoke all on schema ark_private from public;
create table public.ark_archive_receipts (
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null,
  manifest_hash text not null check(manifest_hash ~ '^[a-f0-9]{64}$'),
  files jsonb not null check(jsonb_typeof(files)='array'),
  record_ids jsonb not null check(jsonb_typeof(record_ids)='array'),
  verified_at timestamptz not null default now(),
  primary key(owner_id,project_id,manifest_hash)
);
create table public.ark_retirements (
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null,
  kind text not null check(kind in ('case','photo','original')),
  digest text not null,
  manifest_hash text not null,
  event_id uuid not null default gen_random_uuid(),
  retired_at timestamptz not null default now(),
  primary key(owner_id,project_id,kind,digest),
  unique(owner_id,event_id),
  check((kind='case' and digest='') or (kind<>'case' and digest ~ '^[a-f0-9]{64}$')),
  foreign key(owner_id,project_id,manifest_hash) references public.ark_archive_receipts
);
create table public.ark_file_claims (
  owner_id uuid not null,
  project_id uuid not null,
  kind text not null,
  digest text not null check(digest ~ '^[a-f0-9]{64}$'),
  primary key(owner_id,project_id,kind,digest),
  foreign key(owner_id,project_id) references public.ark_projects(owner_id,id) on delete cascade
);
create index ark_claim_digest on public.ark_file_claims(owner_id,digest);
create index ark_att_digest on public.ark_attachments(owner_id,digest);
create table public.ark_purgeable_files (
  owner_id uuid not null references auth.users(id) on delete cascade,
  digest text not null check(digest ~ '^[a-f0-9]{64}$'),
  primary key(owner_id,digest)
);

alter table public.ark_archive_receipts enable row level security;
alter table public.ark_retirements enable row level security;
alter table public.ark_file_claims enable row level security;
alter table public.ark_purgeable_files enable row level security;
revoke all on public.ark_archive_receipts, public.ark_retirements, public.ark_file_claims, public.ark_purgeable_files from public, anon, authenticated;
grant select, insert on public.ark_archive_receipts, public.ark_retirements, public.ark_file_claims to authenticated;
grant select, delete on public.ark_purgeable_files to authenticated;
create policy read_own_receipt on public.ark_archive_receipts for select to authenticated using(owner_id=(select auth.uid()));
create policy insert_own_receipt on public.ark_archive_receipts for insert to authenticated with check(owner_id=(select auth.uid()));
create policy read_own_retirement on public.ark_retirements for select to authenticated using(owner_id=(select auth.uid()));
create policy insert_own_retirement on public.ark_retirements for insert to authenticated with check(owner_id=(select auth.uid()));
create policy read_own_claim on public.ark_file_claims for select to authenticated using(owner_id=(select auth.uid()));
create policy insert_own_claim on public.ark_file_claims for insert to authenticated with check(owner_id=(select auth.uid()));
create policy read_own_purge_list on public.ark_purgeable_files for select to authenticated using(owner_id=(select auth.uid()));
create policy finish_own_purge on public.ark_purgeable_files for delete to authenticated using(owner_id=(select auth.uid()));

-- One lock order for case changes, then one or more digest locks in lexicographic order.
create function ark_private.case_lock(actor uuid, item uuid) returns void language sql volatile
set search_path='' as $$
 select pg_advisory_xact_lock(hashtextextended('case:'||actor::text||':'||item::text,0));
$$;
create function ark_private.file_lock(actor uuid, item text) returns void language sql volatile
set search_path='' as $$
 select pg_advisory_xact_lock(hashtextextended('file:'||actor::text||':'||item,0));
$$;

-- Blocks stale requests from an old tab/device, even if it still has a valid session.
create function ark_private.guard_case_insert() returns trigger language plpgsql security definer
set search_path='' as $$
declare p uuid; attach boolean := tg_table_name in ('ark_attachments','ark_file_claims');
begin
  if auth.uid() is not null and auth.uid()<>new.owner_id then raise exception 'ARK_ACCOUNT_CHANGED'; end if;
  if auth.uid() is distinct from new.owner_id then raise exception 'ARK_ACCOUNT_CHANGED'; end if;
  if tg_table_name='ark_projects' then p:=new.id; else p:=new.project_id; end if;
  perform ark_private.case_lock(new.owner_id,p);
  if exists(select 1 from public.ark_retirements t where t.owner_id=new.owner_id and t.project_id=p and t.kind='case') then
    raise exception 'ARK_CASE_RETIRED';
  end if;
  if attach then
    perform ark_private.file_lock(new.owner_id,new.digest);
    if exists(select 1 from public.ark_purgeable_files g where g.owner_id=new.owner_id and g.digest=new.digest) then
      raise exception 'ARK_PURGE_IN_PROGRESS';
    end if;
    if exists(select 1 from public.ark_retirements t where t.owner_id=new.owner_id and t.project_id=p
              and t.digest=new.digest and t.kind=new.kind) then raise exception 'ARK_ORIGINAL_RETIRED'; end if;
    if tg_table_name='ark_attachments' and not exists(select 1 from public.ark_file_claims c where
      c.owner_id=new.owner_id and c.project_id=p and c.kind=new.kind and c.digest=new.digest)
      and not exists(select 1 from public.ark_attachments a where a.owner_id=new.owner_id and a.project_id=p
      and a.kind=new.kind and a.digest=new.digest) then raise exception 'ARK_RESERVE_ATTACHMENT_FIRST'; end if;
  end if;
  return new;
end $$;
create trigger ark_projects_live before insert on public.ark_projects for each row execute function ark_private.guard_case_insert();
create trigger ark_attachments_live before insert on public.ark_attachments for each row execute function ark_private.guard_case_insert();
create trigger ark_file_claims_live before insert on public.ark_file_claims for each row execute function ark_private.guard_case_insert();
create trigger ark_records_live before insert on public.ark_records for each row execute function ark_private.guard_case_insert();

create function ark_private.apply_retirement() returns trigger language plpgsql security definer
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
      and not (archive_ids ? r.id::text)) or exists(
      select 1 from public.ark_records r cross join lateral (values (r.payload->'original'),(r.payload->'preview')) as asset(data)
      where r.owner_id=new.owner_id and r.project_id=new.project_id and r.payload->>'type'='media'
      and not exists(select 1 from jsonb_to_recordset(allowed) as f(kind text,hash text)
        where f.kind=asset.data->>'kind' and f.hash=asset.data->>'hash')
    ) then raise exception 'ARK_PC_ARCHIVE_OUTDATED'; end if;
  else
    if not exists(select 1 from public.ark_attachments a where a.owner_id=new.owner_id and a.project_id=new.project_id
      and a.kind=new.kind and a.digest=new.digest) then raise exception 'ARK_ORIGINAL_NOT_FOUND'; end if;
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
create trigger ark_apply_explicit_retirement after insert on public.ark_retirements for each row execute function ark_private.apply_retirement();

-- Object bytes are removed by Storage's API; raw SQL deletion of storage.objects is never used.
create policy ark_remove_archived_orphan_parts on storage.objects for delete to authenticated using(
  bucket_id='ark-files' and (storage.foldername(name))[1]=(select auth.uid())::text
  and name ~ '^[0-9a-f-]{36}/[0-9a-f]{64}/[0-9]+$'
  and exists(select 1 from public.ark_purgeable_files g where g.owner_id=(select auth.uid()) and g.digest=(storage.foldername(name))[2])
);
-- Use a transaction-scoped digest lock for the storage catalog insert, including hardware/network-delayed uploads.
create function ark_private.can_put_chunk(object_name text) returns boolean language plpgsql volatile security invoker
set search_path='' as $$
declare actor uuid:=auth.uid(); h text:=split_part(object_name,'/',2);
begin
  if actor is null or split_part(object_name,'/',1)<>actor::text or h !~ '^[0-9a-f]{64}$' then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('file:'||actor::text||':'||h,0));
  return exists(select 1 from public.ark_file_claims c where c.owner_id=actor and c.digest=h)
    and not exists(select 1 from public.ark_purgeable_files g where g.owner_id=actor and g.digest=h);
end $$;
create policy ark_require_live_claim on storage.objects as restrictive for insert to authenticated with check(
  bucket_id<>'ark-files' or ark_private.can_put_chunk(name)
);
create function ark_private.finish_purge() returns trigger language plpgsql security definer
set search_path='' as $$
begin
  perform ark_private.file_lock(old.owner_id,old.digest);
  if exists(select 1 from storage.objects o where o.bucket_id='ark-files'
    and o.name like old.owner_id::text||'/'||old.digest||'/%') then raise exception 'ARK_PARTS_REMAIN'; end if;
  return old;
end $$;
create trigger ark_purge_complete before delete on public.ark_purgeable_files for each row execute function ark_private.finish_purge();
revoke all on all functions in schema ark_private from public, anon, authenticated;
grant usage on schema ark_private to authenticated;
grant execute on function ark_private.can_put_chunk(text) to authenticated;
alter publication supabase_realtime add table public.ark_retirements;
