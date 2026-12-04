-- Send only newly inserted case and file headers. File bytes are never scanned here.
alter table public.ark_projects add column list_seq bigint;
alter table public.ark_attachments add column list_seq bigint;
with ranked as (select owner_id,id,row_number() over(partition by owner_id order by created_ms,id) as n from public.ark_projects)
update public.ark_projects p set list_seq=r.n from ranked r where p.owner_id=r.owner_id and p.id=r.id;
with ranked as (select owner_id,project_id,row_id,row_number() over(partition by owner_id,project_id order by created_ms,row_id) as n from public.ark_attachments)
update public.ark_attachments a set list_seq=r.n from ranked r where a.owner_id=r.owner_id and a.project_id=r.project_id and a.row_id=r.row_id;
alter table public.ark_projects alter column list_seq set not null;
alter table public.ark_attachments alter column list_seq set not null;
create unique index ark_case_list_seq on public.ark_projects(owner_id,list_seq);
create unique index ark_file_list_seq on public.ark_attachments(owner_id,project_id,list_seq);
-- Retain a high-water mark even if the newest project/file is subsequently retired.
create sequence ark_internal.header_seq;
select setval('ark_internal.header_seq',greatest(1,coalesce((select max(list_seq) from public.ark_projects),0),coalesce((select max(list_seq) from public.ark_attachments),0)));
grant usage on schema ark_internal to authenticated;
grant usage on sequence ark_internal.header_seq to authenticated;
create function ark_internal.number_header() returns trigger language plpgsql volatile security invoker set search_path='' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('ark-list/' || new.owner_id::text,0));
  new.list_seq:=nextval('ark_internal.header_seq');
  return new;
end $$;
revoke all on function ark_internal.number_header() from public;
create trigger zz_ark_project_seq before insert on public.ark_projects for each row execute function ark_internal.number_header();
create trigger zz_ark_file_seq before insert on public.ark_attachments for each row execute function ark_internal.number_header();
