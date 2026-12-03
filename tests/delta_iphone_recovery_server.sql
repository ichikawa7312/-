-- Disposable synthetic assertions for the deployable recovery SQL supplement.
-- Load AFTER all existing delta supplements. No real user data is accepted.
-- Test wrappers remain private; separate assertions exercise the public RPC as
-- authenticated. Passing these tests is not physical iPhone recovery evidence.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF current_database()<>'sentlog_delta_test' THEN
    RAISE EXCEPTION 'Refusing non-CI database';
  END IF;
END $$;
-- Exercise the deployable implementation; these compatibility aliases only
-- preserve the existing native race/planner harness names. No duplicate core.
\ir ../db/device_scope_recovery_v1.sql
BEGIN;
CREATE VIEW sentlog_delta_private.test_recovery_ids AS
 SELECT * FROM sentlog_delta_private.device_recovery_ids;
CREATE VIEW sentlog_delta_private.test_recovery_receipts AS
 SELECT * FROM sentlog_delta_private.device_recovery_receipts;
CREATE VIEW sentlog_delta_private.test_recovery_batches AS
 SELECT * FROM sentlog_delta_private.device_recovery_batches;
REVOKE ALL ON sentlog_delta_private.test_recovery_ids,
 sentlog_delta_private.test_recovery_receipts,sentlog_delta_private.test_recovery_batches
 FROM PUBLIC,anon,authenticated;
CREATE FUNCTION sentlog_delta_private.test_recovery_replay(
 pid uuid,old_did uuid,new_did uuid,bid uuid,pinned_head bigint,source_unit jsonb,target_unit jsonb
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT sentlog_delta_private.replay_device_recovery_unit($1,$2,$3,$4,$5,$6,$7)
$$;
CREATE FUNCTION sentlog_delta_private.test_recovery_batch(
 pid uuid,old_did uuid,new_did uuid,bid uuid,pinned_head bigint,batch_key text,plan_units jsonb
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT sentlog_delta_private.recover_device_batch($1,$2,$3,$4,$5,$6,$7)
$$;
CREATE FUNCTION sentlog_delta_private.test_recovery_batch_readback(
 pid uuid,old_did uuid,new_did uuid,bid uuid,pinned_head bigint,batch_key text,plan_units jsonb
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT sentlog_delta_private.read_device_recovery_batch($1,$2,$3,$4,$5,$6,$7)
$$;
REVOKE ALL ON FUNCTION
 sentlog_delta_private.test_recovery_replay(uuid,uuid,uuid,uuid,bigint,jsonb,jsonb),
 sentlog_delta_private.test_recovery_batch(uuid,uuid,uuid,uuid,bigint,text,jsonb),
 sentlog_delta_private.test_recovery_batch_readback(uuid,uuid,uuid,uuid,bigint,text,jsonb)
 FROM PUBLIC,anon,authenticated;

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
 -- A request with a newly observed head is not the exact frozen request.
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,1,a,sentlog_delta_private.test_recovery_alternate(a));
  RAISE EXCEPTION 'changed solo pinned head accepted';
 EXCEPTION WHEN unique_violation THEN
  IF SQLERRM IS DISTINCT FROM 'RECOVERY_RECEIPT_CONFLICT' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,NULL,a,sentlog_delta_private.test_recovery_alternate(a));
  RAISE EXCEPTION 'null solo pinned head accepted';
 EXCEPTION WHEN unique_violation THEN
  IF SQLERRM IS DISTINCT FROM 'RECOVERY_RECEIPT_CONFLICT' THEN RAISE; END IF;
 END;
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
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_replay(pid,old_did,new_did,bid,3,source_group,target_group);
  RAISE EXCEPTION 'changed group pinned head accepted';
 EXCEPTION WHEN unique_violation THEN
  IF SQLERRM IS DISTINCT FROM 'RECOVERY_RECEIPT_CONFLICT' THEN RAISE; END IF;
 END;
 PERFORM sentlog_delta_private.test_recovery_check(
  (SELECT last_seq=3 FROM sentlog_delta_private.heads WHERE project_id=pid) AND
  (SELECT count(*)=3 FROM public.sentlog_delta_events WHERE project_id=pid) AND
  (SELECT count(*)=2 FROM sentlog_delta_private.test_recovery_receipts WHERE project_id=pid),
  'changed or null pinned head does not change accepted events or durable receipts');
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


-- The ordered-batch and receipt functions above delegate to the same
-- deployable implementation tested through authenticated RPC below.

-- Roll back all test fixtures so the existing separate-connection race suite
-- still starts at the original committed head and receipt count.
BEGIN;
SELECT set_config('request.jwt.claim.sub','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true);
DO $$
DECLARE
 pid constant uuid:='77777777-1111-4111-8111-111111111111';
 old_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000001';
 new_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000071';
 other_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000072';
 bid constant uuid:='77777777-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 key1 constant text:='recovery-batch-v1:'||repeat('1',64);
 key2 constant text:='recovery-batch-v1:'||repeat('2',64);
 a jsonb:=sentlog_delta_private.test_recovery_event('batch-a');
 b jsonb:=sentlog_delta_private.test_recovery_event('batch-b');
 c jsonb:=sentlog_delta_private.test_recovery_event('batch-c');
 d jsonb:=sentlog_delta_private.test_recovery_event('batch-d');
 e jsonb:=sentlog_delta_private.test_recovery_event('batch-e');
 g jsonb; alt_g jsonb; plan jsonb; broken jsonb; receipt jsonb; retry jsonb;
 before_ids bigint; before_events bigint; before_receipts bigint;
BEGIN
 PERFORM sentlog_delta_private.test_recovery_check(
  NOT has_function_privilege('authenticated','sentlog_delta_private.test_recovery_batch(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE') AND
  NOT has_function_privilege('anon','sentlog_delta_private.test_recovery_batch(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE') AND
  NOT has_table_privilege('authenticated','sentlog_delta_private.test_recovery_batches','SELECT,INSERT,UPDATE,DELETE'),
  'batch recovery receipt is private to disposable CI');
 PERFORM sentlog_delta_private.test_recovery_check(
  NOT has_function_privilege('authenticated','sentlog_delta_private.test_recovery_batch_readback(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE') AND
  NOT has_function_privilege('anon','sentlog_delta_private.test_recovery_batch_readback(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE'),
  'readback remains private to disposable CI');
 g:=sentlog_delta_private.test_recovery_group('batch-group',jsonb_build_array(b,c));
 alt_g:=sentlog_delta_private.test_recovery_group('recovery-v1:'||repeat('3',64),jsonb_build_array(
  sentlog_delta_private.test_recovery_alternate(b),sentlog_delta_private.test_recovery_alternate(c)),new_did);
 plan:=jsonb_build_array(jsonb_build_object('source',a,'target',sentlog_delta_private.test_recovery_alternate(a)),
                         jsonb_build_object('source',g,'target',alt_g));
 SELECT count(*) INTO before_ids FROM sentlog_delta_private.test_recovery_ids;
 SELECT count(*) INTO before_events FROM public.sentlog_delta_events WHERE project_id=pid;
 SELECT count(*) INTO before_receipts FROM sentlog_delta_private.test_recovery_receipts WHERE project_id=pid;
 PERFORM sentlog_delta_private.test_recovery_check(
  sentlog_delta_private.test_recovery_batch_readback(pid,old_did,new_did,bid,4,key1,plan)='{"status":"unknown"}'::jsonb AND
  (SELECT count(*)=before_ids FROM sentlog_delta_private.test_recovery_ids) AND
  (SELECT last_seq=4 FROM sentlog_delta_private.heads WHERE project_id=pid),
  'missing readback remains unknown and never appends or reserves');
 -- First unit would be valid. Second is rejected for changed immutable text.
 broken:=jsonb_set(plan,'{1,target,events,1,record,collab,comments,comment,revisions,0,text}','"changed"');
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch(pid,old_did,new_did,bid,4,key1,broken);
  RAISE EXCEPTION 'invalid second unit should abort entire batch';
 EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
 PERFORM sentlog_delta_private.test_recovery_check(
  (SELECT last_seq=4 FROM sentlog_delta_private.heads WHERE project_id=pid) AND
  (SELECT count(*)=before_ids FROM sentlog_delta_private.test_recovery_ids) AND
  (SELECT count(*)=before_events FROM public.sentlog_delta_events WHERE project_id=pid) AND
  (SELECT count(*)=before_receipts FROM sentlog_delta_private.test_recovery_receipts WHERE project_id=pid) AND
  (SELECT count(*)=0 FROM sentlog_delta_private.test_recovery_batches),
  'failed later recovery unit rolls back every earlier unit and receipt');
 receipt:=sentlog_delta_private.test_recovery_batch(pid,old_did,new_did,bid,4,key1,plan);
 PERFORM sentlog_delta_private.test_recovery_check(
  receipt->>'status'='committed' AND receipt#>>'{ack,startSeq}'='5' AND receipt#>>'{ack,endSeq}'='7' AND
  jsonb_array_length(receipt#>'{ack,receipts}')=2 AND
  receipt#>>'{ack,receipts,1,startSeq}'='6' AND receipt#>>'{ack,receipts,1,endSeq}'='7',
  'one atomic recovery batch commits solo and complete group in original order');
 -- Simulate unrelated writer and loss of the original response.
 PERFORM sentlog_delta_private.append(pid,old_did,d->>'eventId',d->>'drawingId',d->>'recordId',d);
 retry:=sentlog_delta_private.test_recovery_batch(pid,old_did,new_did,bid,4,key1,plan);
 PERFORM sentlog_delta_private.test_recovery_check(
  retry->>'status'='exact-retry' AND retry->'ack'=receipt->'ack' AND
  (SELECT last_seq=8 FROM sentlog_delta_private.heads WHERE project_id=pid),
  'lost batch response retries exact durable receipt after unrelated append');
 SELECT count(*) INTO before_ids FROM sentlog_delta_private.test_recovery_ids;
 SELECT count(*) INTO before_events FROM public.sentlog_delta_events WHERE project_id=pid;
 SELECT count(*) INTO before_receipts FROM sentlog_delta_private.test_recovery_receipts WHERE project_id=pid;
 PERFORM sentlog_delta_private.test_recovery_check(
  sentlog_delta_private.test_recovery_batch_readback(pid,old_did,new_did,bid,4,key1,plan)=retry AND
  sentlog_delta_private.test_recovery_batch_readback(pid,old_did,new_did,bid,8,key2,plan)='{"status":"unknown"}'::jsonb,
  'readback returns exact durable receipt without reapplying and distinguishes unknown');
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch_readback(pid,old_did,new_did,bid,5,key1,plan);
  RAISE EXCEPTION 'changed frozen head should conflict';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch(pid,old_did,new_did,bid,5,key1,plan);
  RAISE EXCEPTION 'changed frozen head on retry should conflict';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch_readback(pid,old_did,other_did,bid,4,key1,plan);
  RAISE EXCEPTION 'different destination receipt should conflict';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch_readback(pid,old_did,new_did,bid,4,key1,jsonb_build_array(plan->1,plan->0));
  RAISE EXCEPTION 'reordered receipt request should conflict';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 PERFORM sentlog_delta_private.test_recovery_check(
  (SELECT last_seq=8 FROM sentlog_delta_private.heads WHERE project_id=pid) AND
  (SELECT count(*)=before_ids FROM sentlog_delta_private.test_recovery_ids) AND
  (SELECT count(*)=before_events FROM public.sentlog_delta_events WHERE project_id=pid) AND
  (SELECT count(*)=before_receipts FROM sentlog_delta_private.test_recovery_receipts WHERE project_id=pid) AND
  (SELECT count(*)=1 FROM sentlog_delta_private.test_recovery_batches),
  'receipt lookup and conflicting exact-request retries leave all rows unchanged');
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch(pid,old_did,new_did,bid,8,key1,jsonb_build_array(plan->1,plan->0));
  RAISE EXCEPTION 'reordered batch should conflict';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch(pid,old_did,other_did,bid,8,key1,plan);
  RAISE EXCEPTION 'different destination should conflict';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch(pid,old_did,new_did,bid,7,key2,
   jsonb_build_array(jsonb_build_object('source',e,'target',sentlog_delta_private.test_recovery_alternate(e))));
  RAISE EXCEPTION 'stale new batch should stop';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
 -- A new batch with a new first unit and an already mapped second unit must
 -- roll back the new first unit rather than adopt an individual receipt.
 SELECT count(*) INTO before_ids FROM sentlog_delta_private.test_recovery_ids;
 BEGIN
  PERFORM sentlog_delta_private.test_recovery_batch(pid,old_did,new_did,bid,8,key2,
   jsonb_build_array(jsonb_build_object('source',e,'target',sentlog_delta_private.test_recovery_alternate(e)),plan->0));
  RAISE EXCEPTION 'new batch must not adopt prior single-unit receipt';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 PERFORM sentlog_delta_private.test_recovery_check(
  (SELECT last_seq=8 FROM sentlog_delta_private.heads WHERE project_id=pid) AND
  (SELECT count(*)=1 FROM sentlog_delta_private.test_recovery_batches) AND
  (SELECT count(*)=before_ids FROM sentlog_delta_private.test_recovery_ids) AND
  NOT EXISTS(SELECT 1 FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='batch-e'),
  'changed destination, reordered units, stale head and prior-unit adoption do not write');
END $$;
ROLLBACK;
