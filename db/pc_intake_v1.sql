-- Explicit selection from the company PC's saved registration. A second PC
-- cannot replace the first through a blind retry or a concurrent claim.
create table if not exists sentlog_archive_private.pc_intake_receivers (
  owner_id uuid primary key,
  pc_device_id uuid not null references public.sentlog_devices(id) on delete restrict,
  receipt_key_hash bytea not null,
  selected_at timestamptz not null default now()
);
alter table sentlog_archive_private.pc_intake_receivers enable row level security;
revoke all on sentlog_archive_private.pc_intake_receivers from public, anon, authenticated;

create or replace function sentlog_archive_private.pc_intake_receiver(p_action text,p_pc_device_id uuid,p_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  chosen uuid;
begin
  if uid is null then raise exception 'ログインを確認してください。'; end if;
  if p_action = 'claim' then
    if coalesce(p_key,'') !~ '^[0-9a-f]{64}$' then raise exception 'この会社PCの受取確認情報が必要です'; end if;
    perform 1 from public.sentlog_devices d
      where d.id=p_pc_device_id and d.owner_id=uid and d.device_type='pc' and d.active=true
        and not exists(select 1 from sentlog_archive_private.removed_device_registrations h where h.device_id=d.id)
      for share;
    if not found then raise exception 'このブラウザの会社PC登録を確認できません。'; end if;
    insert into sentlog_archive_private.pc_intake_receivers(owner_id,pc_device_id,receipt_key_hash)
      values(uid,p_pc_device_id,sha256(convert_to(p_key,'UTF8'))) on conflict(owner_id) do nothing;
  elsif p_action is distinct from 'inspect' then
    raise exception '受取先の操作を確認できません。';
  end if;
  select c.pc_device_id into chosen from sentlog_archive_private.pc_intake_receivers c where c.owner_id=uid;
  if p_action='claim' and (chosen is distinct from p_pc_device_id or not exists(select from sentlog_archive_private.pc_intake_receivers r where r.owner_id=uid and r.receipt_key_hash=sha256(convert_to(p_key,'UTF8')))) then
    raise exception '別の会社PCが既に受取先です。登録を保持しました。';
  end if;
  return jsonb_build_object('receiver',chosen,'active',exists(
    select 1 from public.sentlog_devices d
    where d.id=chosen and d.owner_id=uid and d.device_type='pc' and d.active=true
      and not exists(select 1 from sentlog_archive_private.removed_device_registrations h where h.device_id=d.id)));
end;
$$;
revoke all on function sentlog_archive_private.pc_intake_receiver(text,uuid,text) from public, anon;
grant execute on function sentlog_archive_private.pc_intake_receiver(text,uuid,text) to authenticated;

create or replace function public.sentlog_pc_intake_receiver_v1(p_action text,p_pc_device_id uuid default null,p_key text default null)
returns jsonb language sql security invoker set search_path='' as $$
 select sentlog_archive_private.pc_intake_receiver(p_action,p_pc_device_id,p_key);
$$;
revoke all on function public.sentlog_pc_intake_receiver_v1(text,uuid,text) from public, anon;
grant execute on function public.sentlog_pc_intake_receiver_v1(text,uuid,text) to authenticated;

-- Only a manifest and immutable record versions live in these private tables.
-- Photo deliveries keep using the existing asset registry and PC file receipts.
create table if not exists sentlog_archive_private.pc_intake_sheets (
  owner_id uuid not null,
  project_id uuid not null references public.sentlog_projects(id),
  drawing_key text not null,
  sheet jsonb not null,
  primary key (owner_id,project_id,drawing_key)
);
create table if not exists sentlog_archive_private.pc_intake_records (
  seq bigint generated always as identity primary key,
  owner_id uuid not null,
  project_id uuid not null,
  drawing_key text not null,
  sender uuid not null references public.sentlog_devices(id),
  record_key text not null,
  parent bigint,
  digest text not null,
  body jsonb not null,
  received_by uuid references public.sentlog_devices(id),
  received_at timestamptz,
  foreign key(owner_id,project_id,drawing_key) references sentlog_archive_private.pc_intake_sheets,
  foreign key(parent) references sentlog_archive_private.pc_intake_records(seq)
);
create index if not exists pc_intake_source_head on sentlog_archive_private.pc_intake_records
  (owner_id,project_id,drawing_key,sender,record_key,seq desc);
create index if not exists pc_intake_pending on sentlog_archive_private.pc_intake_records(owner_id,seq) where received_at is null;
alter table sentlog_archive_private.pc_intake_sheets enable row level security;
alter table sentlog_archive_private.pc_intake_records enable row level security;
revoke all on sentlog_archive_private.pc_intake_sheets,sentlog_archive_private.pc_intake_records from public,anon,authenticated;

create table if not exists sentlog_archive_private.pc_intake_photos (
  seq bigint generated always as identity primary key,
  owner_id uuid not null, project_id uuid not null, drawing_key text not null, photo_key text not null,
  sender uuid not null references public.sentlog_devices(id), sha256 text not null, byte_size bigint not null, mime text not null,
  received_at timestamptz, unique(owner_id,project_id,drawing_key,photo_key),
  foreign key(owner_id,project_id,drawing_key) references sentlog_archive_private.pc_intake_sheets
);
alter table sentlog_archive_private.pc_intake_photos enable row level security;
revoke all on sentlog_archive_private.pc_intake_photos from public,anon,authenticated;
create index if not exists pc_intake_pending_photos on sentlog_archive_private.pc_intake_photos(owner_id,seq) where received_at is null;

create or replace function sentlog_archive_private.pc_intake(action text,actor uuid,doc jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid:=auth.uid(); receiver uuid; pid uuid; did text; rid text; sh jsonb; pr public.sentlog_projects%rowtype;
  head sentlog_archive_private.pc_intake_records%rowtype; wanted bigint; accepted bigint;
begin
  if uid is null then raise exception 'ログインが必要です'; end if;
  select r.pc_device_id into receiver from sentlog_archive_private.pc_intake_receivers r
    join public.sentlog_devices d on d.id=r.pc_device_id and d.owner_id=uid and d.active and d.device_type='pc'
    where r.owner_id=uid and not exists(select from sentlog_archive_private.removed_device_registrations x where x.device_id=d.id);
  if receiver is null or not exists(select from public.sentlog_devices d where d.id=actor and d.owner_id=uid and d.active and not exists(select from sentlog_archive_private.removed_device_registrations x where x.device_id=d.id))
    then raise exception '会社PCまたは送信端末の登録を確認してください'; end if;
  if action in ('heads','send','registerPhoto','photoHeads') and actor=receiver then raise exception '受取先から現場の記録は送信できません'; end if;
  if action in ('publish','pending','ack','pendingPhotos','ackPhoto') and (actor<>receiver or not exists(select from sentlog_archive_private.pc_intake_receivers r where r.owner_id=uid and r.receipt_key_hash=sha256(convert_to(doc->>'receiverKey','UTF8')))) then raise exception '指定した会社PCで操作してください'; end if;
  if action='catalog' then
    return coalesce((select jsonb_agg(row_data order by ord) from (
      select jsonb_build_object('projectId',p.id,'projectKey',p.client_key,'projectName',p.name,'drawingId',s.drawing_key,'sheet',s.sheet) row_data,
        row_number() over(order by p.id,s.drawing_key) ord
      from sentlog_archive_private.pc_intake_sheets s join public.sentlog_projects p on p.id=s.project_id and p.owner_id=uid
      where s.owner_id=uid and p.status='active'
      order by p.id,s.drawing_key limit 100 offset greatest(0,coalesce((doc->>'offset')::int,0))) q),'[]'::jsonb);
  end if;
  if action='pendingPhotos' then
    return coalesce((select jsonb_agg(to_jsonb(q) order by q.seq) from (
      select f.seq,f.project_id,p.client_key,f.drawing_key,f.photo_key,f.sha256,f.byte_size,f.mime
      from sentlog_archive_private.pc_intake_photos f join public.sentlog_projects p on p.id=f.project_id and p.owner_id=uid and p.status='active'
      where f.owner_id=uid and f.received_at is null and f.seq>coalesce((doc->>'after')::bigint,0) order by f.seq limit 8) q),'[]'::jsonb);
  end if;
  if action='pending' then
    return coalesce((select jsonb_agg(to_jsonb(q) order by q.seq) from (
       select e.seq,e.project_id,p.client_key,e.drawing_key,e.record_key,e.body,e.digest,b.body prior
       from sentlog_archive_private.pc_intake_records e
       join public.sentlog_projects p on p.id=e.project_id and p.owner_id=uid and p.status='active'
       left join sentlog_archive_private.pc_intake_records b on b.seq=e.parent and b.owner_id=e.owner_id
       where e.owner_id=uid and e.received_at is null and e.seq>coalesce((doc->>'after')::bigint,0)
         and not exists(select from sentlog_archive_private.pc_intake_records earlier where earlier.seq=e.parent and earlier.received_at is null)
       order by e.seq limit 8) q),'[]'::jsonb);
  end if;
  pid:=(doc->>'projectId')::uuid;did:=doc->>'drawingId';
  select * into pr from public.sentlog_projects where id=pid and owner_id=uid and status='active';
  if not found or pr.client_key::text is distinct from (doc->>'projectKey') or did is null or length(did) not between 1 and 300
    then raise exception '会社PCの案件・図面が一致しません'; end if;
  if action='publish' then
    sh:=doc->'sheet';
    if jsonb_typeof(sh) is distinct from 'object' or (sh-array['name','fileName','sha256','size','frame'])<>'{}'::jsonb or
       coalesce(sh->>'sha256','') !~ '^[0-9a-f]{64}$' or coalesce((sh->>'size')::bigint,0)<=0 or
       jsonb_typeof(sh->'frame') is distinct from 'object' or
       ((sh->'frame')-array['pageCount','pageRotations','pageSettings','width','height'])<>'{}'::jsonb or
       coalesce((sh->'frame'->>'pageCount')::int,0)<1 then raise exception '配布する原図情報が不正です'; end if;
    insert into sentlog_archive_private.pc_intake_sheets values(uid,pid,did,sh) on conflict do nothing;
    if not exists(select from sentlog_archive_private.pc_intake_sheets s where s.owner_id=uid and s.project_id=pid and s.drawing_key=did and s.sheet=sh)
      then raise exception '既に登録された原図と異なります。以前の図面を保持しました'; end if;
    return jsonb_build_object('sha256',sh->>'sha256');
  end if;
  select s.sheet into sh from sentlog_archive_private.pc_intake_sheets s where s.owner_id=uid and s.project_id=pid and s.drawing_key=did;
  if sh is null or sh->>'sha256' is distinct from doc->>'sheetHash' then raise exception '図面原本の照合が必要です'; end if;
  if action='photoHeads' then
    if jsonb_typeof(doc->'keys') is distinct from 'array' or jsonb_array_length(doc->'keys')>100 then raise exception '写真照合対象が不正です'; end if;
    return coalesce((select jsonb_object_agg(f.photo_key,jsonb_build_object('sha256',f.sha256,'received',f.received_at is not null)) from sentlog_archive_private.pc_intake_photos f
      where f.owner_id=uid and f.project_id=pid and f.drawing_key=did and (doc->'keys') ? f.photo_key),'{}'::jsonb);
  end if;
  if action in ('registerPhoto','ackPhoto') then
    rid:=doc->>'photoId';
    if rid is null or length(rid) not between 1 and 300 or coalesce(doc->>'sha256','')!~'^[0-9a-f]{64}$' or
       coalesce((doc->>'size')::bigint,0)<=0 or coalesce(doc->>'mime','') not in ('image/jpeg','image/png','image/webp','image/heic','image/heif')
       then raise exception '写真の照合情報が不正です'; end if;
    if action='registerPhoto' then
      insert into sentlog_archive_private.pc_intake_photos(owner_id,project_id,drawing_key,photo_key,sender,sha256,byte_size,mime)
        values(uid,pid,did,rid,actor,doc->>'sha256',(doc->>'size')::bigint,doc->>'mime') on conflict(owner_id,project_id,drawing_key,photo_key) do nothing;
    end if;
    perform from sentlog_archive_private.pc_intake_photos f where f.owner_id=uid and f.project_id=pid and f.drawing_key=did and f.photo_key=rid
      and f.sha256=doc->>'sha256' and f.byte_size=(doc->>'size')::bigint and f.mime=doc->>'mime';
    if not found then raise exception '同じ写真IDで内容が異なります。元の写真を保持しています'; end if;
    if action='ackPhoto' then update sentlog_archive_private.pc_intake_photos set received_at=coalesce(received_at,now())
      where owner_id=uid and project_id=pid and drawing_key=did and photo_key=rid; end if;
    return jsonb_build_object('sha256',doc->>'sha256');
  end if;
  if action='heads' then
    if jsonb_typeof(doc->'keys') is distinct from 'array' or jsonb_array_length(doc->'keys')>100 then raise exception '照合対象が不正です'; end if;
    return coalesce((select jsonb_object_agg(h.record_key,jsonb_build_object('seq',h.seq,'digest',h.digest,'received',h.received_at is not null))
      from (select distinct on(e.record_key) e.* from sentlog_archive_private.pc_intake_records e
        where e.owner_id=uid and e.project_id=pid and e.drawing_key=did and e.sender=actor and (doc->'keys') ? e.record_key
        order by e.record_key,e.seq desc) h),'{}'::jsonb);
  end if;
  rid:=doc->>'recordId';
  if rid is null or length(rid) not between 1 and 300 or coalesce(doc->>'digest','')!~'^[0-9a-f]{64}$' then raise exception '記録の照合情報が不正です'; end if;
  if action='ack' then
    update sentlog_archive_private.pc_intake_records e set received_by=actor,received_at=coalesce(e.received_at,now())
      where e.seq=(doc->>'seq')::bigint and e.owner_id=uid and e.project_id=pid and e.drawing_key=did and e.record_key=rid and e.digest=doc->>'digest';
    if not found then raise exception 'PCで保存した記録と送信内容が一致しません'; end if;
    return jsonb_build_object('received',true);
  end if;
  if action is distinct from 'send' or jsonb_typeof(doc->'record') is distinct from 'object' or doc->'record'->>'id' is distinct from rid
    then raise exception '送信する記録を確認できません'; end if;
  perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(uid,pid,did,actor,rid)::text,0));
  select * into head from sentlog_archive_private.pc_intake_records e where e.owner_id=uid and e.project_id=pid and e.drawing_key=did and e.sender=actor and e.record_key=rid order by e.seq desc limit 1;
  if head.digest=doc->>'digest' and head.body=doc->'record' then return jsonb_build_object('seq',head.seq,'digest',head.digest); end if;
  wanted:=(doc->>'parent')::bigint;
  if head.seq is distinct from wanted then raise exception '送信中に別画面の記録が更新されました。次回再照合します'; end if;
  insert into sentlog_archive_private.pc_intake_records(owner_id,project_id,drawing_key,sender,record_key,parent,digest,body)
    values(uid,pid,did,actor,rid,wanted,doc->>'digest',doc->'record') returning seq into accepted;
  return jsonb_build_object('seq',accepted,'digest',doc->>'digest');
end;
$$;
revoke all on function sentlog_archive_private.pc_intake(text,uuid,jsonb) from public,anon;
grant execute on function sentlog_archive_private.pc_intake(text,uuid,jsonb) to authenticated;
create or replace function public.sentlog_pc_intake_v1(p_action text,p_device_id uuid,p_data jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select sentlog_archive_private.pc_intake(p_action,p_device_id,p_data);
$$;
revoke all on function public.sentlog_pc_intake_v1(text,uuid,jsonb) from public,anon;
grant execute on function public.sentlog_pc_intake_v1(text,uuid,jsonb) to authenticated;
