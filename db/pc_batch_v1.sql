-- An offer contains only a content-addressed manifest reference. Field offers
-- do not create shared projects or add drawings to the public PDF catalog.
create table sentlog_archive_private.pc_batch_offers (
 seq bigint generated always as identity primary key,
 owner_id uuid not null,
 sender uuid not null references public.sentlog_devices(id),
 project_key text not null, drawing_key text not null,
 project_name text not null, drawing_name text not null,
 digest text not null, bytes bigint not null, prior_seq bigint references sentlog_archive_private.pc_batch_offers(seq),
 received_at timestamptz
);
create index pc_batch_heads on sentlog_archive_private.pc_batch_offers(owner_id,sender,project_key,drawing_key,seq desc);
create index pc_batch_inbox on sentlog_archive_private.pc_batch_offers(owner_id,seq) where received_at is null;
alter table sentlog_archive_private.pc_batch_offers enable row level security;
revoke all on sentlog_archive_private.pc_batch_offers from public,anon,authenticated;

create function sentlog_archive_private.pc_batch(action text,actor uuid,doc jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 uid uuid:=auth.uid(); receiver uuid; secret bytea; head sentlog_archive_private.pc_batch_offers%rowtype;
 pid text:=doc->>'projectKey'; did text:=doc->>'drawingId';
begin
 select r.pc_device_id,r.receipt_key_hash into receiver,secret from sentlog_archive_private.pc_intake_receivers r
 join public.sentlog_devices d on d.id=r.pc_device_id and d.owner_id=uid and d.active and d.device_type='pc'
 where r.owner_id=uid and not exists(select from sentlog_archive_private.removed_device_registrations x where x.device_id=d.id);
 if receiver is null or not exists(select from public.sentlog_devices d where d.id=actor and d.owner_id=uid and d.active
 and not exists(select from sentlog_archive_private.removed_device_registrations x where x.device_id=d.id)) then raise exception '端末登録を確認してください'; end if;
 if action in ('head','offer') then
   if actor=receiver or pid is null or length(pid) not between 1 and 300 or did is null or length(did)>300 then raise exception '送信元または図面IDを確認してください'; end if;
   if action='offer' then perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(uid,actor,pid,did)::text,0)); end if;
   select * into head from sentlog_archive_private.pc_batch_offers e where e.owner_id=uid and e.sender=actor and e.project_key=pid and e.drawing_key=did order by e.seq desc limit 1;
   if action='offer' then
     if coalesce(doc->>'digest','') !~ '^[0-9a-f]{64}$' or coalesce((doc->>'bytes')::bigint,0)<=0 or
       coalesce(length(doc->>'projectName'),0) not between 1 and 1024 or coalesce(length(doc->>'drawingName'),0)>1024 then raise exception '端末の送信内容を確認できません'; end if;
     if head.digest is distinct from doc->>'digest' then
       if head.seq is distinct from (doc->>'parent')::bigint then raise exception '同じ端末で新しい送信がありました。再照合してください'; end if;
       insert into sentlog_archive_private.pc_batch_offers(owner_id,sender,project_key,drawing_key,project_name,drawing_name,digest,bytes,prior_seq)
       values(uid,actor,pid,did,doc->>'projectName',coalesce(doc->>'drawingName',''),doc->>'digest',(doc->>'bytes')::bigint,head.seq) returning * into head;
     end if;
   end if;
   return jsonb_build_object('seq',head.seq,'digest',head.digest,'received',head.received_at is not null);
 end if;
 if actor<>receiver or sha256(convert_to(doc->>'receiverKey','UTF8')) is distinct from secret then raise exception '指定した会社PCで操作してください'; end if;
 if action='list' then
   return coalesce((select jsonb_agg(to_jsonb(q) order by seq) from (
    select e.seq,e.sender,e.project_key,e.drawing_key,e.project_name,e.drawing_name,e.digest,e.bytes,b.digest as prior_digest,b.bytes as prior_bytes
    from sentlog_archive_private.pc_batch_offers e left join sentlog_archive_private.pc_batch_offers b on b.seq=e.prior_seq
    where e.owner_id=uid and e.received_at is null and e.seq>coalesce((doc->>'after')::bigint,0)
      and (b.seq is null or b.received_at is not null) order by e.seq limit 50) q),'[]'::jsonb);
 elsif action='ack' then
   update sentlog_archive_private.pc_batch_offers e set received_at=coalesce(received_at,now()) where e.owner_id=uid and e.seq=(doc->>'seq')::bigint
      and e.digest=doc->>'digest' and not exists(select from sentlog_archive_private.pc_batch_offers b where b.seq=e.prior_seq and b.received_at is null);
   if not found then raise exception '受取対象が一致しません'; end if; return 'true'::jsonb;
 end if;
 raise exception '操作を確認してください';
end;
$$;
revoke all on function sentlog_archive_private.pc_batch(text,uuid,jsonb) from public,anon;
grant execute on function sentlog_archive_private.pc_batch(text,uuid,jsonb) to authenticated;
create function public.sentlog_pc_batch_v1(p_action text,p_device_id uuid,p_data jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select sentlog_archive_private.pc_batch(p_action,p_device_id,p_data);
$$;
revoke all on function public.sentlog_pc_batch_v1(text,uuid,jsonb) from public,anon;
grant execute on function public.sentlog_pc_batch_v1(text,uuid,jsonb) to authenticated;
