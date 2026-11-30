-- CI-only experiment: do not copy into a production migration or expose as RPC.
-- Load AFTER all existing delta supplements, in the disposable CI database.
-- All original and alternate IDs share a unique owner-wide reservation ledger.
-- This tests transaction semantics, NOT physical-device ownership or permission
-- to send real WAL. No browser integration or production migration is supplied.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF current_database()<>'sentlog_delta_test' THEN
    RAISE EXCEPTION 'Refusing non-CI database';
  END IF;
END $$;
BEGIN;
LOCK TABLE public.sentlog_delta_events,sentlog_delta_private.event_groups IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE sentlog_delta_private.test_recovery_ids(
  owner_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('event','group')),
  id text NOT NULL,
  disposition text NOT NULL CHECK(disposition IN ('accepted','source-reserved')),
  PRIMARY KEY(owner_id,kind,id)
);
ALTER TABLE sentlog_delta_private.test_recovery_ids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sentlog_delta_private.test_recovery_ids FROM PUBLIC,anon,authenticated;
INSERT INTO sentlog_delta_private.test_recovery_ids
 SELECT owner_id,'event',event_id,'accepted' FROM public.sentlog_delta_events;
INSERT INTO sentlog_delta_private.test_recovery_ids
 SELECT owner_id,'group',group_id,'accepted' FROM sentlog_delta_private.event_groups;

CREATE FUNCTION sentlog_delta_private.test_recovery_reserve_accepted()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF TG_ARGV[0]='event' THEN
    INSERT INTO sentlog_delta_private.test_recovery_ids VALUES(NEW.owner_id,'event',NEW.event_id,'accepted');
  ELSE
    INSERT INTO sentlog_delta_private.test_recovery_ids VALUES(NEW.owner_id,'group',NEW.group_id,'accepted');
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION sentlog_delta_private.test_recovery_reserve_accepted() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER test_recovery_event_reservation BEFORE INSERT ON public.sentlog_delta_events
 FOR EACH ROW EXECUTE FUNCTION sentlog_delta_private.test_recovery_reserve_accepted('event');
CREATE TRIGGER test_recovery_group_reservation BEFORE INSERT ON sentlog_delta_private.event_groups
 FOR EACH ROW EXECUTE FUNCTION sentlog_delta_private.test_recovery_reserve_accepted('group');

CREATE TABLE sentlog_delta_private.test_recovery_receipts(
  owner_id uuid NOT NULL,
  source_kind text NOT NULL,
  source_id text NOT NULL,
  project_id uuid NOT NULL,
  old_device uuid NOT NULL,
  current_device uuid NOT NULL,
  baseline_id uuid NOT NULL,
  source_unit jsonb NOT NULL,
  target_unit jsonb NOT NULL,
  acknowledgement jsonb NOT NULL,
  PRIMARY KEY(owner_id,source_kind,source_id)
);
ALTER TABLE sentlog_delta_private.test_recovery_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sentlog_delta_private.test_recovery_receipts FROM PUBLIC,anon,authenticated;

-- No grant to authenticated, anon or service role. Invoker-only CI function.
-- The existing append/group append functions perform semantic validation and
-- preserve original revision identities. The source reservation, target write,
-- and exact durable mapping either ALL commit or ALL roll back.
CREATE FUNCTION sentlog_delta_private.test_recovery_replay(
  pid uuid,old_did uuid,new_did uuid,bid uuid,pinned_head bigint,
  source_unit jsonb,target_unit jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  u uuid; h sentlog_delta_private.heads%ROWTYPE;
  prior sentlog_delta_private.test_recovery_receipts%ROWTYPE;
  is_group boolean; source_kind text; source_id text;
  old_events jsonb; new_events jsonb; old_event jsonb; new_event jsonb;
  n integer; i integer; ack jsonb;
BEGIN
  u:=sentlog_delta_private.baseline_authorize(pid,new_did);
  IF old_did IS NULL OR old_did=new_did OR
     sentlog_delta_private.baseline_authorize(pid,old_did) IS DISTINCT FROM u THEN
    RAISE EXCEPTION 'RECOVERY_SCOPE' USING ERRCODE='42501';
  END IF;
  IF jsonb_typeof(source_unit) IS DISTINCT FROM 'object' OR jsonb_typeof(target_unit) IS DISTINCT FROM 'object' OR
     source_unit->>'projectId' IS DISTINCT FROM pid::text OR target_unit->>'projectId' IS DISTINCT FROM pid::text OR
     source_unit->>'deviceId' IS DISTINCT FROM old_did::text OR target_unit->>'deviceId' IS DISTINCT FROM new_did::text THEN
    RAISE EXCEPTION 'RECOVERY_SCOPE' USING ERRCODE='42501';
  END IF;
  is_group:=source_unit->>'kind'='atomic-group';
  IF is_group IS DISTINCT FROM (target_unit->>'kind'='atomic-group') OR is_group IS NULL THEN
    RAISE EXCEPTION 'RECOVERY_UNIT_SHAPE' USING ERRCODE='22023';
  END IF;
  IF is_group THEN
    source_kind:='group';source_id:=source_unit->>'groupId';
    IF NOT sentlog_delta_private.valid_id(source_unit->'groupId') OR
       target_unit->>'groupId' IS NULL OR target_unit->>'groupId' !~ '^recovery-v1:[0-9a-f]{64}$' OR
       target_unit->>'groupId'=source_id OR
       source_unit-ARRAY['groupId','deviceId','events'] IS DISTINCT FROM target_unit-ARRAY['groupId','deviceId','events'] OR
       source_unit-ARRAY['schema','kind','groupId','projectId','deviceId','events']<>'{}'::jsonb OR
       source_unit->'schema' IS DISTINCT FROM '1'::jsonb OR
       jsonb_typeof(source_unit->'events') IS DISTINCT FROM 'array' OR
       jsonb_typeof(target_unit->'events') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'RECOVERY_GROUP_SHAPE' USING ERRCODE='22023';
    END IF;
    old_events:=source_unit->'events';new_events:=target_unit->'events';
  ELSE
    source_kind:='event';source_id:=source_unit->>'eventId';
    old_events:=jsonb_build_array(source_unit);new_events:=jsonb_build_array(target_unit);
  END IF;
  n:=jsonb_array_length(old_events);
  IF n NOT BETWEEN 1 AND 500 OR jsonb_array_length(new_events)<>n OR
     octet_length(source_unit::text)>4194304 OR octet_length(target_unit::text)>4194304 THEN
    RAISE EXCEPTION 'RECOVERY_UNIT_SIZE' USING ERRCODE='22023';
  END IF;
  FOR i IN 0..n-1 LOOP
    old_event:=old_events->i;new_event:=new_events->i;
    PERFORM sentlog_delta_private.validate_payload(old_event);
    PERFORM sentlog_delta_private.validate_payload(new_event);
    IF old_event->>'projectId' IS DISTINCT FROM pid::text OR new_event->>'projectId' IS DISTINCT FROM pid::text OR
       old_event->>'deviceId' IS DISTINCT FROM old_did::text OR new_event->>'deviceId' IS DISTINCT FROM new_did::text OR
       new_event->>'eventId' IS NULL OR new_event->>'eventId' !~ '^recovery-v1:[0-9a-f]{64}$' OR
       new_event->>'eventId'=old_event->>'eventId' OR
       old_event-ARRAY['deviceId','eventId'] IS DISTINCT FROM new_event-ARRAY['deviceId','eventId'] THEN
      RAISE EXCEPTION 'RECOVERY_PAYLOAD_CHANGED' USING ERRCODE='22023';
    END IF;
  END LOOP;
  -- Serialize same-project attempts in the same lock order as ordinary append.
  SELECT * INTO h FROM sentlog_delta_private.heads WHERE project_id=pid AND owner_id=u FOR UPDATE;
  IF NOT FOUND OR NOT h.enabled THEN RAISE EXCEPTION 'RECOVERY_HEAD' USING ERRCODE='55000'; END IF;
  PERFORM 1 FROM sentlog_delta_private.baselines WHERE id=bid AND project_id=pid AND owner_id=u AND state='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RECOVERY_BASELINE' USING ERRCODE='55000'; END IF;
  SELECT r.* INTO prior FROM sentlog_delta_private.test_recovery_receipts r
    WHERE r.owner_id=u AND r.source_kind=test_recovery_replay.source_kind AND r.source_id=test_recovery_replay.source_id;
  IF FOUND THEN
    IF prior.project_id IS DISTINCT FROM pid OR prior.old_device IS DISTINCT FROM old_did OR
       prior.current_device IS DISTINCT FROM new_did OR prior.baseline_id IS DISTINCT FROM bid OR
       prior.source_unit IS DISTINCT FROM source_unit OR prior.target_unit IS DISTINCT FROM target_unit THEN
      RAISE EXCEPTION 'RECOVERY_RECEIPT_CONFLICT' USING ERRCODE='23505';
    END IF;
    RETURN jsonb_build_object('status','exact-retry','ack',prior.acknowledgement);
  END IF;
  IF pinned_head IS DISTINCT FROM h.last_seq THEN RAISE EXCEPTION 'RECOVERY_STALE_HEAD' USING ERRCODE='55000'; END IF;
  -- Owner-wide unique keys are also acquired by EVERY ordinary event/group
  -- insertion. A concurrent original writer either wins or rolls back.
  -- Never infer absence from just one project's paged history.
  FOR old_event IN SELECT value FROM jsonb_array_elements(old_events) ORDER BY value->>'eventId' LOOP
    INSERT INTO sentlog_delta_private.test_recovery_ids VALUES(u,'event',old_event->>'eventId','source-reserved');
  END LOOP;
  IF is_group THEN
    INSERT INTO sentlog_delta_private.test_recovery_ids VALUES(u,'group',source_id,'source-reserved');
    ack:=sentlog_delta_private.append_group(pid,new_did,target_unit);
  ELSE
    ack:=sentlog_delta_private.append(pid,new_did,target_unit->>'eventId',target_unit->>'drawingId',target_unit->>'recordId',target_unit);
  END IF;
  -- A pre-existing alternate without OUR exact durable mapping is ambiguous.
  IF ack->'duplicate' IS DISTINCT FROM 'false'::jsonb THEN
    RAISE EXCEPTION 'RECOVERY_ALTERNATE_ALREADY_ACCEPTED' USING ERRCODE='23505';
  END IF;
  INSERT INTO sentlog_delta_private.test_recovery_receipts VALUES(
    u,source_kind,source_id,pid,old_did,new_did,bid,source_unit,target_unit,ack);
  RETURN jsonb_build_object('status','committed','ack',ack);
END $$;
REVOKE ALL ON FUNCTION sentlog_delta_private.test_recovery_replay(uuid,uuid,uuid,uuid,bigint,jsonb,jsonb) FROM PUBLIC,anon,authenticated;

-- Synthetic fixtures; no real user/registration/data.
INSERT INTO public.sentlog_projects(id,owner_id,status) VALUES
 ('77777777-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','active'),
 ('77777777-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','active');
INSERT INTO public.sentlog_devices(id,owner_id,active) VALUES
 ('aaaaaaaa-0000-4000-8000-000000000071','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true),
 ('aaaaaaaa-0000-4000-8000-000000000072','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true);
INSERT INTO sentlog_delta_private.heads(project_id,owner_id,enabled,activated_at) VALUES
 ('77777777-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true,now()),
 ('77777777-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true,now());
INSERT INTO sentlog_delta_private.baselines(id,project_id,owner_id,prepared_by,snapshot_revision,snapshot,snapshot_sha256,manifest_sha256,record_count,imported_count,state,activated_at)
 VALUES ('77777777-aaaa-4aaa-8aaa-aaaaaaaaaaaa','77777777-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
 'aaaaaaaa-0000-4000-8000-000000000001',1,'{"project":{"id":"recovery-fixture","drawings":[]}}',repeat('a',64),repeat('b',64),0,0,'active',now());

CREATE FUNCTION sentlog_delta_private.test_recovery_event(eid text,pid uuid DEFAULT '77777777-1111-4111-8111-111111111111',
 did uuid DEFAULT 'aaaaaaaa-0000-4000-8000-000000000001') RETURNS jsonb
 LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT jsonb_build_object('schema',1,'eventId',eid,'projectId',pid,'deviceId',did,'drawingId','recovery-drawing','recordId','rec-'||eid,'kind','create',
 'record',jsonb_build_object('id','rec-'||eid,'collab',jsonb_build_object('version',1,
 'comments',jsonb_build_object('comment',jsonb_build_object('order',0,'revisions',jsonb_build_array(jsonb_build_object(
 'id','text-'||eid,'parents','[]'::jsonb,'actor',jsonb_build_object('deviceId',did,'deviceName','synthetic'),
 'at',1,'text',eid,'deleted',false)))),
 'fields','{}'::jsonb,'photos','{}'::jsonb,'deletion',jsonb_build_object('revisions',jsonb_build_array(jsonb_build_object(
 'id','alive-'||eid,'parents','[]'::jsonb,'actor',jsonb_build_object('deviceId',did,'deviceName','synthetic'),
 'at',1,'deleted',false,'observed','[]'::jsonb))))))
$$;
CREATE FUNCTION sentlog_delta_private.test_recovery_alternate(e jsonb,did uuid DEFAULT 'aaaaaaaa-0000-4000-8000-000000000071')
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT e||jsonb_build_object('deviceId',did,'eventId','recovery-v1:'||encode(sha256(convert_to((e->>'eventId')||did::text,'UTF8')),'hex'))
$$;
CREATE FUNCTION sentlog_delta_private.test_recovery_group(gid text,events jsonb,did uuid DEFAULT 'aaaaaaaa-0000-4000-8000-000000000001')
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT jsonb_build_object('schema',1,'kind','atomic-group','groupId',gid,'projectId','77777777-1111-4111-8111-111111111111',
 'deviceId',did,'events',events)
$$;
CREATE FUNCTION sentlog_delta_private.test_recovery_check(ok boolean,label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL %',label; END IF;
 RAISE NOTICE 'PASS %',label;
END $$;
REVOKE ALL ON FUNCTION sentlog_delta_private.test_recovery_event(text,uuid,uuid),
 sentlog_delta_private.test_recovery_alternate(jsonb,uuid),
 sentlog_delta_private.test_recovery_group(text,jsonb,uuid),
 sentlog_delta_private.test_recovery_check(boolean,text) FROM PUBLIC,anon,authenticated;

SELECT sentlog_delta_private.test_recovery_check(
 NOT has_function_privilege('authenticated','sentlog_delta_private.test_recovery_replay(uuid,uuid,uuid,uuid,bigint,jsonb,jsonb)','EXECUTE') AND
 NOT has_function_privilege('anon','sentlog_delta_private.test_recovery_replay(uuid,uuid,uuid,uuid,bigint,jsonb,jsonb)','EXECUTE') AND
 NOT has_table_privilege('authenticated','sentlog_delta_private.test_recovery_ids','SELECT,INSERT,UPDATE,DELETE') AND
 NOT has_table_privilege('authenticated','sentlog_delta_private.test_recovery_receipts','SELECT,INSERT,UPDATE,DELETE'),
 'experimental server transaction not exposed to application users');
SELECT set_config('request.jwt.claim.sub','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true);
DO $$
DECLARE
 pid constant uuid:='77777777-1111-4111-8111-111111111111';
 old_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000001';
 new_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000071';
 other_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000072';
 bid constant uuid:='77777777-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 a jsonb:=sentlog_delta_private.test_recovery_event('first');
 b jsonb:=sentlog_delta_private.test_recovery_event('second');
 c jsonb:=sentlog_delta_private.test_recovery_event('third');
 d jsonb:=sentlog_delta_private.test_recovery_event('fourth');
 missing jsonb; source_group jsonb; target_group jsonb; receipt jsonb; retry jsonb; before_count bigint;
BEGIN
 receipt:=sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,0,a,sentlog_delta_private.test_recovery_alternate(a));
 PERFORM sentlog_delta_private.test_recovery_check(receipt->>'status'='committed' AND receipt#>>'{ack,seq}'='1','solo source reservation and alternate append commit');
 retry:=sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,0,a,sentlog_delta_private.test_recovery_alternate(a));
 PERFORM sentlog_delta_private.test_recovery_check(retry->>'status'='exact-retry' AND retry->'ack'=receipt->'ack','lost response retries same durable receipt even after head advances');
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,other_did,bid,1,a,sentlog_delta_private.test_recovery_alternate(a,other_did));
  RAISE EXCEPTION 'second iPhone should not remap accepted source';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,0,b,sentlog_delta_private.test_recovery_alternate(b));
  RAISE EXCEPTION 'stale head should stop';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,1,b,jsonb_set(sentlog_delta_private.test_recovery_alternate(b),'{record,collab,comments,comment,revisions,0,text}','"modified"'));
  RAISE EXCEPTION 'immutable edit should stop';
 EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
 PERFORM sentlog_delta_private.test_recovery_check((SELECT last_seq=1 FROM sentlog_delta_private.heads WHERE project_id=pid),'second-device collision, stale plan and edited payload never append');
 -- Valid atomic group: both immutable events commit and a retry returns whole receipt.
 source_group:=sentlog_delta_private.test_recovery_group('whole',jsonb_build_array(b,c));
 target_group:=sentlog_delta_private.test_recovery_group('recovery-v1:'||repeat('f',64),jsonb_build_array(
   sentlog_delta_private.test_recovery_alternate(b),sentlog_delta_private.test_recovery_alternate(c)),new_did);
 receipt:=sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,1,source_group,target_group);
 retry:=sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,1,source_group,target_group);
 PERFORM sentlog_delta_private.test_recovery_check(receipt#>>'{ack,startSeq}'='2' AND receipt#>>'{ack,endSeq}'='3' AND retry->'ack'=receipt->'ack','whole group has one complete durable retry receipt');
 -- First group member is valid; second is a valid-shaped patch to a missing record.
 missing:=(sentlog_delta_private.test_recovery_event('missing')-'record')||jsonb_build_object('kind','patch','patch',
  jsonb_build_object('comments','{}'::jsonb,'fields','{}'::jsonb,'photos','{}'::jsonb,'deletion',
    jsonb_build_array(jsonb_build_object('id','missing-delete','parents',jsonb_build_array('not-found'),
     'actor',jsonb_build_object('deviceId',old_did,'deviceName','synthetic'),'at',2,'deleted',true,'observed','[]'::jsonb))));
 source_group:=sentlog_delta_private.test_recovery_group('rollback-group',jsonb_build_array(d,missing));
 target_group:=sentlog_delta_private.test_recovery_group('recovery-v1:'||repeat('e',64),jsonb_build_array(
  sentlog_delta_private.test_recovery_alternate(d),sentlog_delta_private.test_recovery_alternate(missing)),new_did);
 SELECT count(*) INTO before_count FROM sentlog_delta_private.test_recovery_ids;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,3,source_group,target_group);
  RAISE EXCEPTION 'invalid second member should rollback';
 EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
 PERFORM sentlog_delta_private.test_recovery_check(
  (SELECT last_seq=3 FROM sentlog_delta_private.heads WHERE project_id=pid) AND
  (SELECT count(*)=3 FROM public.sentlog_delta_events WHERE project_id=pid) AND
  (SELECT count(*)=2 FROM sentlog_delta_private.test_recovery_receipts WHERE project_id=pid) AND
  (SELECT count(*)=before_count FROM sentlog_delta_private.test_recovery_ids),
  'failed second member rolls back reservations, first append, head and receipt');
 -- An alternate already accepted independently is never interpreted as a migration.
 PERFORM sentlog_delta_private.append(pid,new_did,sentlog_delta_private.test_recovery_alternate(d)->>'eventId',
   d->>'drawingId',d->>'recordId',sentlog_delta_private.test_recovery_alternate(d));
 SELECT count(*) INTO before_count FROM sentlog_delta_private.test_recovery_ids;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,4,d,sentlog_delta_private.test_recovery_alternate(d));
  RAISE EXCEPTION 'independent alternate should not be adopted';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 PERFORM sentlog_delta_private.test_recovery_check(
  (SELECT count(*)=before_count FROM sentlog_delta_private.test_recovery_ids) AND
  (SELECT count(*)=2 FROM sentlog_delta_private.test_recovery_receipts WHERE project_id=pid),
  'independently accepted alternate does not acquire a source reservation or recovery receipt');
END $$;
COMMIT;
