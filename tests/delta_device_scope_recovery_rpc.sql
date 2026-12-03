-- Disposable fixture only. Run after delta_iphone_recovery_server.sql.
-- The public RPC is called as authenticated, with synthetic auth claims.
-- Every assertion/fixture below rolls back; never point this file at user data.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO public.sentlog_projects(id,owner_id,status) VALUES
 ('88888888-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','active');
INSERT INTO public.sentlog_devices(id,owner_id,active) VALUES
 ('aaaaaaaa-0000-4000-8000-000000000081','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true),
 ('aaaaaaaa-0000-4000-8000-000000000082','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true);
INSERT INTO sentlog_delta_private.heads(project_id,owner_id,enabled,activated_at) VALUES
 ('88888888-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true,now());
INSERT INTO sentlog_delta_private.baselines(id,project_id,owner_id,prepared_by,snapshot_revision,
 snapshot,snapshot_sha256,manifest_sha256,record_count,imported_count,state,activated_at) VALUES
 ('88888888-aaaa-4aaa-8aaa-aaaaaaaaaaaa','88888888-1111-4111-8111-111111111111',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','aaaaaaaa-0000-4000-8000-000000000001',1,
  '{"project":{"id":"rpc-recovery-fixture","drawings":[]}}',repeat('a',64),repeat('b',64),0,0,'active',now());

DO $$
DECLARE
 pid constant uuid:='88888888-1111-4111-8111-111111111111';
 bid constant uuid:='88888888-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 old_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000001';
 new_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000081';
 second_did constant uuid:='aaaaaaaa-0000-4000-8000-000000000082';
 key1 constant text:='recovery-batch-v1:'||repeat('a',64);
 key2 constant text:='recovery-batch-v1:'||repeat('b',64);
 a jsonb:=sentlog_delta_private.test_recovery_event('rpc-a',pid,old_did);
 b jsonb:=sentlog_delta_private.test_recovery_event('rpc-b',pid,old_did);
 c jsonb:=sentlog_delta_private.test_recovery_event('rpc-c',pid,old_did);
 ordinary jsonb:=sentlog_delta_private.test_recovery_event('rpc-ordinary',pid,new_did);
 later_a jsonb:=sentlog_delta_private.test_recovery_event('rpc-later-a',pid,old_did);
 later_b jsonb:=sentlog_delta_private.test_recovery_event('rpc-later-b',pid,old_did);
 source_group jsonb; target_group jsonb; plan jsonb; competing jsonb; broken jsonb;
 result jsonb; saved jsonb; retry jsonb; proof jsonb; before_count bigint;
BEGIN
 IF NOT has_function_privilege('authenticated','public.sentlog_delta_recover_batch_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE') OR
    NOT has_function_privilege('authenticated','public.sentlog_delta_recover_receipt_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE') OR
    has_function_privilege('anon','public.sentlog_delta_recover_batch_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE') OR
    has_function_privilege('anon','public.sentlog_delta_recover_receipt_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb)','EXECUTE') OR
    has_function_privilege('authenticated','sentlog_delta_private.replay_device_recovery_unit(uuid,uuid,uuid,uuid,bigint,jsonb,jsonb)','EXECUTE') OR
    has_table_privilege('authenticated','sentlog_delta_private.device_recovery_ids','SELECT,INSERT,UPDATE,DELETE') OR
    has_table_privilege('authenticated','sentlog_delta_private.device_recovery_receipts','SELECT,INSERT,UPDATE,DELETE') OR
    has_table_privilege('authenticated','sentlog_delta_private.device_recovery_batches','SELECT,INSERT,UPDATE,DELETE') THEN
   RAISE EXCEPTION 'FAIL recovery RPC/table privilege boundary';
 END IF;
 IF EXISTS(SELECT 1 FROM pg_class WHERE oid IN
   ('sentlog_delta_private.device_recovery_ids'::regclass,
    'sentlog_delta_private.device_recovery_receipts'::regclass,
    'sentlog_delta_private.device_recovery_batches'::regclass) AND NOT relrowsecurity) THEN
   RAISE EXCEPTION 'FAIL recovery ledger RLS';
 END IF;
 source_group:=jsonb_build_object('schema',1,'kind','atomic-group','groupId','rpc-group',
   'projectId',pid,'deviceId',old_did,'events',jsonb_build_array(b,c));
 target_group:=source_group||jsonb_build_object('groupId','recovery-v1:'||repeat('d',64),'deviceId',new_did,
   'events',jsonb_build_array(sentlog_delta_private.test_recovery_alternate(b,new_did),
                            sentlog_delta_private.test_recovery_alternate(c,new_did)));
 plan:=jsonb_build_array(
   jsonb_build_object('source',a,'target',sentlog_delta_private.test_recovery_alternate(a,new_did)),
   jsonb_build_object('source',source_group,'target',target_group));
 competing:=jsonb_build_array(jsonb_build_object('source',a,
   'target',sentlog_delta_private.test_recovery_alternate(a,second_did)));
 broken:=jsonb_build_array(
   jsonb_build_object('source',later_a,'target',sentlog_delta_private.test_recovery_alternate(later_a,new_did)),
   jsonb_build_object('source',later_b,'target',jsonb_set(sentlog_delta_private.test_recovery_alternate(later_b,new_did),
     '{record,collab,comments,comment,revisions,0,text}','"tampered"')));
 SELECT count(*) INTO before_count FROM sentlog_delta_private.device_recovery_ids;

 SET LOCAL ROLE authenticated;
 PERFORM set_config('request.jwt.claim.sub','',true);
 BEGIN
   PERFORM public.sentlog_delta_recover_batch_v1(pid,new_did,old_did,bid,0,key1,plan);
   RAISE EXCEPTION 'FAIL missing user accepted';
 EXCEPTION WHEN SQLSTATE '28000' THEN NULL; END;
 PERFORM set_config('request.jwt.claim.sub','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',true);
 BEGIN
   PERFORM public.sentlog_delta_recover_batch_v1(pid,new_did,old_did,bid,0,key1,plan);
   RAISE EXCEPTION 'FAIL foreign user accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('request.jwt.claim.sub','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true);
 BEGIN
   PERFORM public.sentlog_delta_recover_batch_v1(pid,'aaaaaaaa-0000-4000-8000-000000000002',old_did,bid,0,key1,plan);
   RAISE EXCEPTION 'FAIL inactive target accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.sentlog_delta_recover_batch_v1(pid,new_did,'bbbbbbbb-0000-4000-8000-000000000003',bid,0,key1,plan);
   RAISE EXCEPTION 'FAIL foreign source registration accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 result:=public.sentlog_delta_recover_receipt_v1(pid,new_did,old_did,bid,0,key1,plan);
 IF result IS DISTINCT FROM '{"status":"unknown"}'::jsonb THEN RAISE EXCEPTION 'FAIL absent receipt at current head'; END IF;

 saved:=public.sentlog_delta_recover_batch_v1(pid,new_did,old_did,bid,0,key1,plan);
 IF saved->>'status' IS DISTINCT FROM 'committed' OR saved#>>'{ack,startSeq}' IS DISTINCT FROM '1' OR
    saved#>>'{ack,endSeq}' IS DISTINCT FROM '3' OR jsonb_array_length(saved#>'{ack,receipts}')<>2 THEN
   RAISE EXCEPTION 'FAIL authenticated ordered solo/group commit';
 END IF;
 -- Model a lost HTTP response: use the exact retained request again.
 retry:=public.sentlog_delta_recover_batch_v1(pid,new_did,old_did,bid,0,key1,plan);
 IF retry->>'status' IS DISTINCT FROM 'exact-retry' OR retry->'ack' IS DISTINCT FROM saved->'ack' THEN
   RAISE EXCEPTION 'FAIL exact retry receipt';
 END IF;
 PERFORM public.sentlog_delta_append_v1(pid,new_did,ordinary->>'eventId',ordinary->>'drawingId',ordinary->>'recordId',ordinary);
 retry:=public.sentlog_delta_recover_receipt_v1(pid,new_did,old_did,bid,0,key1,plan);
 IF retry->>'status' IS DISTINCT FROM 'exact-retry' OR retry->'ack' IS DISTINCT FROM saved->'ack' THEN
   RAISE EXCEPTION 'FAIL receipt survives a later ordinary append';
 END IF;
 BEGIN
   PERFORM public.sentlog_delta_recover_batch_v1(pid,second_did,old_did,bid,4,key2,competing);
   RAISE EXCEPTION 'FAIL cloned source recovered into a second device';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
   PERFORM public.sentlog_delta_recover_batch_v1(pid,new_did,old_did,bid,1,key1,plan);
   RAISE EXCEPTION 'FAIL changed frozen head accepted';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
   PERFORM public.sentlog_delta_recover_receipt_v1(pid,new_did,old_did,bid,0,key1,jsonb_build_array(plan->1,plan->0));
   RAISE EXCEPTION 'FAIL changed frozen order accepted';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 -- A stale request with no committed receipt can never pass the pinned-head
 -- precondition. The authenticated server proves this while holding the head.
 proof:=public.sentlog_delta_recover_receipt_v1(pid,new_did,old_did,bid,0,key2,plan);
 IF proof IS DISTINCT FROM jsonb_build_object('status','not-accepted','reason','stale-head',
   'batchKey',key2,'pinnedHead',0,'head',4) THEN RAISE EXCEPTION 'FAIL terminal stale-head proof'; END IF;
 IF public.sentlog_delta_recover_receipt_v1(pid,new_did,old_did,bid,4,key2,plan)
    IS DISTINCT FROM '{"status":"unknown"}'::jsonb THEN RAISE EXCEPTION 'FAIL equal head incorrectly proves rejection'; END IF;
 BEGIN
   PERFORM public.sentlog_delta_recover_batch_v1(pid,new_did,old_did,bid,4,key2,broken);
   RAISE EXCEPTION 'FAIL changed second unit committed';
 EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
 BEGIN
   PERFORM public.sentlog_delta_append_v1(pid,old_did,a->>'eventId',a->>'drawingId',a->>'recordId',a);
   RAISE EXCEPTION 'FAIL original replay bypassed reservation';
 EXCEPTION WHEN unique_violation THEN NULL;
 WHEN invalid_parameter_value THEN
   -- The semantic create guard may reject even before the ID reservation
   -- trigger when the recovered record already exists in this project.
   IF SQLERRM IS DISTINCT FROM 'DELTA_RECORD_ALREADY_EXISTS' THEN RAISE; END IF;
 END;
 RESET ROLE;

 IF (SELECT last_seq FROM sentlog_delta_private.heads WHERE project_id=pid)<>4 OR
    (SELECT count(*) FROM public.sentlog_delta_events WHERE project_id=pid)<>4 OR
    (SELECT count(*) FROM sentlog_delta_private.device_recovery_batches WHERE project_id=pid)<>1 OR
    (SELECT count(*) FROM sentlog_delta_private.device_recovery_receipts WHERE project_id=pid)<>2 OR
    (SELECT count(*) FROM sentlog_delta_private.device_recovery_ids)<>before_count+9 OR
    EXISTS(SELECT 1 FROM public.sentlog_delta_events WHERE project_id=pid AND event_id IN ('rpc-a','rpc-b','rpc-c','rpc-later-a','rpc-later-b')) THEN
   RAISE EXCEPTION 'FAIL rejected attempts leaked rows or changed ordering';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM sentlog_delta_private.device_recovery_receipts
   WHERE project_id=pid AND source_id='rpc-a' AND source_unit=a AND target_unit=plan#>'{0,target}') OR
    NOT EXISTS(SELECT 1 FROM sentlog_delta_private.device_recovery_receipts
   WHERE project_id=pid AND source_id='rpc-group' AND source_unit=source_group AND target_unit=target_group) THEN
   RAISE EXCEPTION 'FAIL exact original provenance was not retained';
 END IF;
 UPDATE public.sentlog_devices SET active=false WHERE id=new_did;
 SET LOCAL ROLE authenticated;
 BEGIN
   PERFORM public.sentlog_delta_recover_receipt_v1(pid,new_did,old_did,bid,0,key1,plan);
   RAISE EXCEPTION 'FAIL stopped current registration retained API access';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 RESET ROLE;
 RAISE NOTICE 'PASS actual authenticated recovery RPC: ordered commit, exact retry/readback, ownership, clone protection, stale proof, full rollback and original provenance';
END $$;
ROLLBACK;
