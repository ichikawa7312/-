-- Authenticated, atomic recovery of immutable edits from a historical device scope.
-- Requires the existing delta schema, semantic, baseline and atomic-group supplements.
-- This installs RPCs only; it does not activate a project, change a device registration,
-- send client WAL, rewrite source envelopes, delete originals or acknowledge local data.
-- A recovery keeps every record revision/author/parent unchanged and uses a distinct
-- current-device envelope. The source reservation and exact durable mapping commit
-- together with the complete ordered batch, or none of them do.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.sentlog_delta_events,sentlog_delta_private.event_groups IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE IF NOT EXISTS sentlog_delta_private.device_recovery_ids(
  owner_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('event','group')),
  id text NOT NULL,
  disposition text NOT NULL CHECK(disposition IN ('accepted','source-reserved')),
  PRIMARY KEY(owner_id,kind,id)
);
ALTER TABLE sentlog_delta_private.device_recovery_ids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sentlog_delta_private.device_recovery_ids FROM PUBLIC,anon,authenticated;
-- A repeated installation must not conceal an inconsistent reservation ledger.
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM public.sentlog_delta_events e
   JOIN sentlog_delta_private.device_recovery_ids r
    ON r.owner_id=e.owner_id AND r.kind='event' AND r.id=e.event_id
   WHERE r.disposition<>'accepted') OR
    EXISTS(SELECT 1 FROM sentlog_delta_private.event_groups g
   JOIN sentlog_delta_private.device_recovery_ids r
    ON r.owner_id=g.owner_id AND r.kind='group' AND r.id=g.group_id
   WHERE r.disposition<>'accepted') THEN
  RAISE EXCEPTION 'RECOVERY_RESERVATION_INCONSISTENT' USING ERRCODE='55000';
 END IF;
END $guard$;
INSERT INTO sentlog_delta_private.device_recovery_ids
 SELECT owner_id,'event',event_id,'accepted' FROM public.sentlog_delta_events
 ON CONFLICT (owner_id,kind,id) DO NOTHING;
INSERT INTO sentlog_delta_private.device_recovery_ids
 SELECT owner_id,'group',group_id,'accepted' FROM sentlog_delta_private.event_groups
 ON CONFLICT (owner_id,kind,id) DO NOTHING;

CREATE OR REPLACE FUNCTION sentlog_delta_private.reserve_device_recovery_id()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF TG_ARGV[0]='event' THEN
    INSERT INTO sentlog_delta_private.device_recovery_ids VALUES(NEW.owner_id,'event',NEW.event_id,'accepted');
  ELSE
    INSERT INTO sentlog_delta_private.device_recovery_ids VALUES(NEW.owner_id,'group',NEW.group_id,'accepted');
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION sentlog_delta_private.reserve_device_recovery_id() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS device_recovery_event_reservation ON public.sentlog_delta_events;
CREATE TRIGGER device_recovery_event_reservation BEFORE INSERT ON public.sentlog_delta_events
 FOR EACH ROW EXECUTE FUNCTION sentlog_delta_private.reserve_device_recovery_id('event');
DROP TRIGGER IF EXISTS device_recovery_group_reservation ON sentlog_delta_private.event_groups;
CREATE TRIGGER device_recovery_group_reservation BEFORE INSERT ON sentlog_delta_private.event_groups
 FOR EACH ROW EXECUTE FUNCTION sentlog_delta_private.reserve_device_recovery_id('group');

CREATE TABLE IF NOT EXISTS sentlog_delta_private.device_recovery_receipts(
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
ALTER TABLE sentlog_delta_private.device_recovery_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sentlog_delta_private.device_recovery_receipts FROM PUBLIC,anon,authenticated;

-- Only the authenticated batch entry point may invoke an individual unit.
-- The existing append/group append functions perform semantic validation and
-- preserve original revision identities. The source reservation, target write,
-- and exact durable mapping either ALL commit or ALL roll back.
CREATE OR REPLACE FUNCTION sentlog_delta_private.replay_device_recovery_unit(
  pid uuid,old_did uuid,new_did uuid,bid uuid,pinned_head bigint,
  source_unit jsonb,target_unit jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
<<recovery>>
DECLARE
  u uuid; h sentlog_delta_private.heads%ROWTYPE;
  prior sentlog_delta_private.device_recovery_receipts%ROWTYPE;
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
  SELECT r.* INTO prior FROM sentlog_delta_private.device_recovery_receipts r
    WHERE r.owner_id=u AND r.source_kind=recovery.source_kind AND r.source_id=recovery.source_id;
  IF FOUND THEN
    IF prior.project_id IS DISTINCT FROM pid OR prior.old_device IS DISTINCT FROM old_did OR
       prior.current_device IS DISTINCT FROM new_did OR prior.baseline_id IS DISTINCT FROM bid OR
       prior.source_unit IS DISTINCT FROM source_unit OR prior.target_unit IS DISTINCT FROM target_unit OR
       pinned_head IS DISTINCT FROM (COALESCE(prior.acknowledgement->>'startSeq',prior.acknowledgement->>'seq')::bigint-1) THEN
      RAISE EXCEPTION 'RECOVERY_RECEIPT_CONFLICT' USING ERRCODE='23505';
    END IF;
    RETURN jsonb_build_object('status','exact-retry','ack',prior.acknowledgement);
  END IF;
  IF pinned_head IS DISTINCT FROM h.last_seq THEN RAISE EXCEPTION 'RECOVERY_STALE_HEAD' USING ERRCODE='55000'; END IF;
  -- Owner-wide unique keys are also acquired by EVERY ordinary event/group
  -- insertion. A concurrent original writer either wins or rolls back.
  -- Never infer absence from just one project's paged history.
  FOR old_event IN SELECT value FROM jsonb_array_elements(old_events) ORDER BY value->>'eventId' LOOP
    INSERT INTO sentlog_delta_private.device_recovery_ids VALUES(u,'event',old_event->>'eventId','source-reserved');
  END LOOP;
  IF is_group THEN
    INSERT INTO sentlog_delta_private.device_recovery_ids VALUES(u,'group',source_id,'source-reserved');
    ack:=sentlog_delta_private.append_group(pid,new_did,target_unit);
  ELSE
    ack:=sentlog_delta_private.append(pid,new_did,target_unit->>'eventId',target_unit->>'drawingId',target_unit->>'recordId',target_unit);
  END IF;
  -- A pre-existing alternate without OUR exact durable mapping is ambiguous.
  IF ack->'duplicate' IS DISTINCT FROM 'false'::jsonb THEN
    RAISE EXCEPTION 'RECOVERY_ALTERNATE_ALREADY_ACCEPTED' USING ERRCODE='23505';
  END IF;
  INSERT INTO sentlog_delta_private.device_recovery_receipts VALUES(
    u,source_kind,source_id,pid,old_did,new_did,bid,source_unit,target_unit,ack);
  RETURN jsonb_build_object('status','committed','ack',ack);
END $$;
REVOKE ALL ON FUNCTION sentlog_delta_private.replay_device_recovery_unit(uuid,uuid,uuid,uuid,bigint,jsonb,jsonb) FROM PUBLIC,anon,authenticated;


CREATE TABLE IF NOT EXISTS sentlog_delta_private.device_recovery_batches(
 owner_id uuid NOT NULL,
 batch_id text NOT NULL,
 project_id uuid NOT NULL,
 old_device uuid NOT NULL,
 current_device uuid NOT NULL,
 baseline_id uuid NOT NULL,
 units jsonb NOT NULL,
 acknowledgement jsonb NOT NULL,
 PRIMARY KEY(owner_id,batch_id)
);
ALTER TABLE sentlog_delta_private.device_recovery_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sentlog_delta_private.device_recovery_batches FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION sentlog_delta_private.recover_device_batch(
 pid uuid,old_did uuid,new_did uuid,bid uuid,pinned_head bigint,
 batch_key text,plan_units jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 u uuid; h sentlog_delta_private.heads%ROWTYPE;
 prior sentlog_delta_private.device_recovery_batches%ROWTYPE;
 item jsonb; reply jsonb; receipts jsonb:='[]'::jsonb; ack jsonb;
 next_head bigint;
BEGIN
 u:=sentlog_delta_private.baseline_authorize(pid,new_did);
 IF old_did IS NULL OR old_did=new_did OR
    sentlog_delta_private.baseline_authorize(pid,old_did) IS DISTINCT FROM u THEN
   RAISE EXCEPTION 'RECOVERY_SCOPE' USING ERRCODE='42501';
 END IF;
 IF batch_key IS NULL OR batch_key !~ '^recovery-batch-v1:[0-9a-f]{64}$' OR
    jsonb_typeof(plan_units) IS DISTINCT FROM 'array' THEN
   RAISE EXCEPTION 'RECOVERY_BATCH_SHAPE' USING ERRCODE='22023';
 END IF;
 IF jsonb_array_length(plan_units) NOT BETWEEN 1 AND 64 OR
    octet_length(plan_units::text)>8388608 THEN
   RAISE EXCEPTION 'RECOVERY_BATCH_SIZE' USING ERRCODE='22023';
 END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(plan_units) LOOP
   IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR
      jsonb_typeof(item->'source') IS DISTINCT FROM 'object' OR
      jsonb_typeof(item->'target') IS DISTINCT FROM 'object' OR
      item-ARRAY['source','target']<>'{}'::jsonb THEN
     RAISE EXCEPTION 'RECOVERY_BATCH_SHAPE' USING ERRCODE='22023';
   END IF;
 END LOOP;
 -- Same lock order as single replay and ordinary append; no visibility
 -- between units, including a group followed by a dependent operation.
 SELECT * INTO h FROM sentlog_delta_private.heads WHERE project_id=pid AND owner_id=u FOR UPDATE;
 IF NOT FOUND OR NOT h.enabled THEN RAISE EXCEPTION 'RECOVERY_HEAD' USING ERRCODE='55000'; END IF;
 PERFORM 1 FROM sentlog_delta_private.baselines WHERE id=bid AND project_id=pid AND owner_id=u AND state='active' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'RECOVERY_BASELINE' USING ERRCODE='55000'; END IF;
 SELECT b.* INTO prior FROM sentlog_delta_private.device_recovery_batches b
 WHERE b.owner_id=u AND b.batch_id=batch_key;
 IF FOUND THEN
   IF prior.project_id IS DISTINCT FROM pid OR prior.old_device IS DISTINCT FROM old_did OR
      prior.current_device IS DISTINCT FROM new_did OR prior.baseline_id IS DISTINCT FROM bid OR
      prior.units IS DISTINCT FROM plan_units OR
      pinned_head IS DISTINCT FROM ((prior.acknowledgement->>'startSeq')::bigint-1) THEN
     RAISE EXCEPTION 'RECOVERY_BATCH_CONFLICT' USING ERRCODE='23505';
   END IF;
   RETURN jsonb_build_object('status','exact-retry','ack',prior.acknowledgement);
 END IF;
 IF pinned_head IS DISTINCT FROM h.last_seq THEN
   RAISE EXCEPTION 'RECOVERY_STALE_HEAD' USING ERRCODE='55000';
 END IF;
 next_head:=h.last_seq;
 FOR item IN SELECT value FROM jsonb_array_elements(plan_units) LOOP
   reply:=sentlog_delta_private.replay_device_recovery_unit(pid,old_did,new_did,bid,next_head,item->'source',item->'target');
   -- Do not adopt an individual receipt into a new batch or silently skip a
   -- duplicate unit in the plan. Such a plan requires fresh reconciliation.
   IF reply->>'status' IS DISTINCT FROM 'committed' THEN
     RAISE EXCEPTION 'RECOVERY_BATCH_PRIOR_UNIT' USING ERRCODE='23505';
   END IF;
   receipts:=receipts||jsonb_build_array(reply->'ack');
   SELECT last_seq INTO STRICT next_head FROM sentlog_delta_private.heads WHERE project_id=pid;
 END LOOP;
 ack:=jsonb_build_object('startSeq',h.last_seq+1,'endSeq',next_head,'receipts',receipts);
 INSERT INTO sentlog_delta_private.device_recovery_batches VALUES(u,batch_key,pid,old_did,new_did,bid,plan_units,ack);
 RETURN jsonb_build_object('status','committed','ack',ack);
END $$;
REVOKE ALL ON FUNCTION sentlog_delta_private.recover_device_batch(uuid,uuid,uuid,uuid,bigint,text,jsonb) FROM PUBLIC,anon,authenticated;

-- Read-only receipt reconciliation for the exact persisted request.
CREATE OR REPLACE FUNCTION sentlog_delta_private.read_device_recovery_batch(
 pid uuid,old_did uuid,new_did uuid,bid uuid,pinned_head bigint,
 batch_key text,plan_units jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 u uuid; prior sentlog_delta_private.device_recovery_batches%ROWTYPE;
 h sentlog_delta_private.heads%ROWTYPE;
BEGIN
 u:=sentlog_delta_private.baseline_authorize(pid,new_did);
 IF old_did IS NULL OR old_did=new_did OR
    sentlog_delta_private.baseline_authorize(pid,old_did) IS DISTINCT FROM u THEN
   RAISE EXCEPTION 'RECOVERY_SCOPE' USING ERRCODE='42501';
 END IF;
 IF pinned_head IS NULL OR pinned_head NOT BETWEEN 0 AND 9007199254740991 OR batch_key IS NULL OR
    batch_key !~ '^recovery-batch-v1:[0-9a-f]{64}$' OR
    jsonb_typeof(plan_units) IS DISTINCT FROM 'array' THEN
   RAISE EXCEPTION 'RECOVERY_BATCH_SHAPE' USING ERRCODE='22023';
 END IF;
 IF jsonb_array_length(plan_units) NOT BETWEEN 1 AND 64 OR
    octet_length(plan_units::text)>8388608 THEN
   RAISE EXCEPTION 'RECOVERY_BATCH_SIZE' USING ERRCODE='22023';
 END IF;
 SELECT * INTO h FROM sentlog_delta_private.heads WHERE project_id=pid AND owner_id=u FOR SHARE;
 IF NOT FOUND OR NOT h.enabled THEN RAISE EXCEPTION 'RECOVERY_HEAD' USING ERRCODE='55000'; END IF;
 PERFORM 1 FROM sentlog_delta_private.baselines WHERE id=bid AND project_id=pid AND owner_id=u AND state='active' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'RECOVERY_BASELINE' USING ERRCODE='55000'; END IF;
 SELECT b.* INTO prior FROM sentlog_delta_private.device_recovery_batches b
 WHERE b.owner_id=u AND b.batch_id=batch_key;
 -- A missing receipt is normally unknown. A committed monotonically larger
 -- head, observed under this lock, permanently prevents this exact pinned
 -- request from ever committing. The caller may retain that terminal proof
 -- and prepare a new request; a timeout or equal head cannot prove rejection.
 IF NOT FOUND THEN
   IF h.last_seq>pinned_head THEN
     RETURN jsonb_build_object('status','not-accepted','reason','stale-head',
       'batchKey',batch_key,'pinnedHead',pinned_head,'head',h.last_seq);
   END IF;
   RETURN jsonb_build_object('status','unknown');
 END IF;
 IF prior.project_id IS DISTINCT FROM pid OR prior.old_device IS DISTINCT FROM old_did OR
    prior.current_device IS DISTINCT FROM new_did OR prior.baseline_id IS DISTINCT FROM bid OR
    prior.units IS DISTINCT FROM plan_units OR
    pinned_head IS DISTINCT FROM ((prior.acknowledgement->>'startSeq')::bigint-1) THEN
   RAISE EXCEPTION 'RECOVERY_BATCH_CONFLICT' USING ERRCODE='23505';
 END IF;
 RETURN jsonb_build_object('status','exact-retry','ack',prior.acknowledgement);
END $$;
REVOKE ALL ON FUNCTION sentlog_delta_private.read_device_recovery_batch(uuid,uuid,uuid,uuid,bigint,text,jsonb) FROM PUBLIC,anon,authenticated;

-- The privileged implementation lives in the non-exposed private schema. The
-- public wrappers are invoker-only. Neither anonymous callers nor authenticated
-- users receive direct table privileges or individual-unit recovery privileges.
GRANT USAGE ON SCHEMA sentlog_delta_private TO authenticated;
GRANT EXECUTE ON FUNCTION
 sentlog_delta_private.recover_device_batch(uuid,uuid,uuid,uuid,bigint,text,jsonb),
 sentlog_delta_private.read_device_recovery_batch(uuid,uuid,uuid,uuid,bigint,text,jsonb)
 TO authenticated;
CREATE OR REPLACE FUNCTION public.sentlog_delta_recover_batch_v1(
 p_project_id uuid,p_device_id uuid,p_old_device_id uuid,p_baseline_id uuid,
 p_pinned_head bigint,p_batch_key text,p_plan_units jsonb
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$
 SELECT sentlog_delta_private.recover_device_batch(
  p_project_id,p_old_device_id,p_device_id,p_baseline_id,p_pinned_head,p_batch_key,p_plan_units)
$fn$;
CREATE OR REPLACE FUNCTION public.sentlog_delta_recover_receipt_v1(
 p_project_id uuid,p_device_id uuid,p_old_device_id uuid,p_baseline_id uuid,
 p_pinned_head bigint,p_batch_key text,p_plan_units jsonb
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$
 SELECT sentlog_delta_private.read_device_recovery_batch(
  p_project_id,p_old_device_id,p_device_id,p_baseline_id,p_pinned_head,p_batch_key,p_plan_units)
$fn$;
REVOKE ALL ON FUNCTION
 public.sentlog_delta_recover_batch_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb),
 public.sentlog_delta_recover_receipt_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb)
 FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION
 public.sentlog_delta_recover_batch_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb),
 public.sentlog_delta_recover_receipt_v1(uuid,uuid,uuid,uuid,bigint,text,jsonb)
 TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
