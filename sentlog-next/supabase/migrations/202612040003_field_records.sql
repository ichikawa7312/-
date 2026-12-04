alter table public.ark_attachments drop constraint ark_attachments_kind_check;
alter table public.ark_attachments add constraint ark_attachments_kind_check check (kind in ('pdf','dxf','photo','preview','original'));

create table public.ark_records (
  owner_id uuid not null,
  project_id uuid not null,
  id uuid not null,
  drawing text not null check (char_length(drawing) between 1 and 128),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  server_seq bigint not null,
  primary key (owner_id,project_id,id),
  foreign key (owner_id,project_id) references public.ark_projects(owner_id,id) on delete cascade,
  unique(owner_id,project_id,server_seq)
);
alter table public.ark_records enable row level security;
revoke all on public.ark_records from public,anon,authenticated;
grant select,insert on public.ark_records to authenticated;
create policy "Read own field edits" on public.ark_records for select to authenticated using (owner_id=(select auth.uid()));
create policy "Append own field edits" on public.ark_records for insert to authenticated with check(owner_id=(select auth.uid()));

-- Allocate the cursor under a case lock. A later transaction cannot commit past an unseen edit.
create schema if not exists ark_internal;
create function ark_internal.number_edit() returns trigger language plpgsql volatile security invoker set search_path='' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.owner_id::text || '/' || new.project_id::text,0));
  select coalesce(max(r.server_seq),0)+1 into new.server_seq from public.ark_records r where r.owner_id=new.owner_id and r.project_id=new.project_id;
  return new;
end $$;
revoke all on function ark_internal.number_edit() from public;
create trigger ark_record_sequence before insert on public.ark_records for each row execute function ark_internal.number_edit();
alter publication supabase_realtime add table public.ark_records;
