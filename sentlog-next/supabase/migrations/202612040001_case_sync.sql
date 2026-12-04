create table public.ark_projects (
  owner_id uuid not null references auth.users(id) on delete cascade,
  id uuid not null,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  created_ms bigint not null check (created_ms >= 0),
  primary key (owner_id, id)
);
create table public.ark_attachments (
  owner_id uuid not null,
  project_id uuid not null,
  kind text not null check (kind in ('pdf','photo')),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  name text not null check (char_length(name) > 0),
  created_ms bigint not null check (created_ms >= 0),
  byte_count bigint not null check (byte_count >= 0),
  mime text not null,
  row_id uuid not null default gen_random_uuid(),
  primary key (owner_id, project_id, kind, digest),
  foreign key (owner_id, project_id) references public.ark_projects(owner_id, id) on delete cascade,
  unique(owner_id, project_id, row_id)
);
alter table public.ark_projects enable row level security;
alter table public.ark_attachments enable row level security;
revoke all on public.ark_projects, public.ark_attachments from public, anon, authenticated;
grant select, insert on public.ark_projects, public.ark_attachments to authenticated;
create policy "Read own cases" on public.ark_projects for select to authenticated
using (owner_id = (select auth.uid()));
create policy "Add own cases" on public.ark_projects for insert to authenticated
with check (owner_id = (select auth.uid()));
create policy "Read own attachments" on public.ark_attachments for select to authenticated
using (owner_id = (select auth.uid()));
create policy "Add own attachments" on public.ark_attachments for insert to authenticated
with check (owner_id = (select auth.uid()));
insert into storage.buckets (id, name, public) values ('ark-files', 'ark-files', false);
create policy "Read own file parts" on storage.objects for select to authenticated using (
  bucket_id = 'ark-files' and (storage.foldername(name))[1] = (select auth.uid())::text
);
create policy "Add own file parts" on storage.objects for insert to authenticated with check (
  bucket_id = 'ark-files' and (storage.foldername(name))[1] = (select auth.uid())::text
  and name ~ '^[0-9a-f-]{36}/[0-9a-f]{64}/[0-9]+$'
);
