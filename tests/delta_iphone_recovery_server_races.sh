#!/usr/bin/env bash
# CI-only, two independent PostgreSQL connections. No live endpoints.
set -euo pipefail
test "$(printenv PGDATABASE)" = sentlog_delta_test || { echo "unsafe database target" >&2; exit 1; }
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
owner=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
p1=77777777-1111-4111-8111-111111111111
p2=77777777-2222-4222-8222-222222222222
old=aaaaaaaa-0000-4000-8000-000000000001
new=aaaaaaaa-0000-4000-8000-000000000071
base=77777777-aaaa-4aaa-8aaa-aaaaaaaaaaaa

# Build the synthetic payload before switching to the normal authenticated RPC.
# The alternate project is deliberate: a per-project lock alone cannot exclude
# an owner-wide source event ID collision from this independent writer.
normal() {
  local id=$1 hold=$2 app=$3
  PGAPPNAME="$app" stdbuf -oL psql -XqAt -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
    -v eid="$id" -v owner="$owner" -v pid="$p2" -v did="$old" -v hold="$hold" <<'SQL'
BEGIN;
SELECT sentlog_delta_private.test_recovery_event(:'eid',:'pid',:'did') AS payload \gset
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub',:'owner',true);
SELECT public.sentlog_delta_append_v1(:'pid',:'did',:'eid','recovery-drawing','rec-'||:'eid',:'payload'::jsonb);
\echo WRITTEN
SELECT pg_sleep(:'hold'::double precision);
COMMIT;
SQL
}
recovery() {
  local id=$1 head=$2 hold=$3 app=$4 destination=${5:-$new}
  PGAPPNAME="$app" stdbuf -oL psql -XqAt -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
    -v eid="$id" -v owner="$owner" -v pid="$p1" -v old="$old" -v new="$destination" -v base="$base" \
    -v head="$head" -v hold="$hold" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub',:'owner',true);
SELECT sentlog_delta_private.test_recovery_replay(:'pid',:'old',:'new',:'base',:'head'::bigint,e,
  sentlog_delta_private.test_recovery_alternate(e,:'new'))
FROM (SELECT sentlog_delta_private.test_recovery_event(:'eid') e) q;
\echo WRITTEN
SELECT pg_sleep(:'hold'::double precision);
COMMIT;
SQL
}
written() {
  local logfile=$1
  for _ in $(seq 1 100); do
    if grep -q '^WRITTEN$' "$logfile"; then return 0; fi
    sleep .05
  done
  cat "$logfile"; echo 'first transaction did not reach commit barrier' >&2; return 1
}
blocked() {
  local app=$1
  for _ in $(seq 1 60); do
    if test "$(psql -XqAt -v ON_ERROR_STOP=1 -v app="$app" <<'SQL'
SELECT count(*) FROM pg_stat_activity WHERE application_name=:'app' AND wait_event_type='Lock';
SQL
)" = 1; then return 0; fi
    sleep .05
  done
  echo 'contender did not overlap the open transaction' >&2; return 1
}
expect_collision() {
  local pid=$1 logfile=$2
  if wait "$pid"; then cat "$logfile"; echo 'both transactions accepted the same original ID' >&2; return 1; fi
  # Distinguish a real reservation conflict from timeout, setup, or SQL error.
  grep -q '23505' "$logfile" && grep -q 'device_recovery_ids_pkey' "$logfile" || { cat "$logfile"; return 1; }
}

normal old-wins 5 test-recovery-old-first >"$dir/old-first" 2>&1 & a=$!
written "$dir/old-first"
recovery old-wins 4 0 test-recovery-old-contender >"$dir/old-contender" 2>&1 & b=$!
if ! blocked test-recovery-old-contender; then cat "$dir/old-first" "$dir/old-contender"; wait "$a" || true; wait "$b" || true; exit 1; fi
wait "$a" || { cat "$dir/old-first"; exit 1; }
expect_collision "$b" "$dir/old-contender"

recovery new-wins 4 5 test-recovery-new-first >"$dir/new-first" 2>&1 & a=$!
written "$dir/new-first"
normal new-wins 0 test-recovery-new-contender >"$dir/new-contender" 2>&1 & b=$!
if ! blocked test-recovery-new-contender; then cat "$dir/new-first" "$dir/new-contender"; wait "$a" || true; wait "$b" || true; exit 1; fi
wait "$a" || { cat "$dir/new-first"; exit 1; }
expect_collision "$b" "$dir/new-contender"

# New connection after both commits: exact same group mapping survives a lost
# response/process restart; no further sequence or notification is allocated.
psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT set_config('request.jwt.claim.sub','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',false);
SELECT sentlog_delta_private.test_recovery_check(
 (SELECT last_seq=5 FROM sentlog_delta_private.heads WHERE project_id='77777777-1111-4111-8111-111111111111') AND
 (SELECT last_seq=1 FROM sentlog_delta_private.heads WHERE project_id='77777777-2222-4222-8222-222222222222') AND
 (SELECT count(*)=1 FROM public.sentlog_delta_events WHERE event_id='old-wins') AND
 (SELECT count(*)=0 FROM public.sentlog_delta_events WHERE event_id='new-wins') AND
 (SELECT count(*)=0 FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='old-wins') AND
 (SELECT count(*)=1 FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='new-wins') AND
 (SELECT count(*)=1 FROM public.sentlog_delta_events WHERE event_id=(SELECT target_unit->>'eventId' FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='new-wins')),
 'both race directions: exactly one commit, dense project sequences, durable source-to-target mapping');
SELECT sentlog_delta_private.test_recovery_check(
 (SELECT sentlog_delta_private.test_recovery_replay(project_id,old_device,current_device,baseline_id,1,source_unit,target_unit)
   =jsonb_build_object('status','exact-retry','ack',acknowledgement)
   FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='whole'),
 'a fresh connection recovers the entire existing group receipt without replay');
SELECT sentlog_delta_private.test_recovery_check(
 (SELECT last_seq=5 FROM sentlog_delta_private.heads WHERE project_id='77777777-1111-4111-8111-111111111111'),
 'retry did not advance the sequence');
SQL

# Two recovery clients race against the same original, rather than against
# the ordinary writer. Both start with the same pinned head. An exact retry
# on the same destination must return the first receipt after waiting; another
# destination must reject the conflicting mapping and never allocate a seq.
other=aaaaaaaa-0000-4000-8000-000000000072
recovery double-recovery 5 8 test-recovery-double-first >"$dir/double-first" 2>&1 & a=$!
written "$dir/double-first"
recovery double-recovery 5 0 test-recovery-double-retry >"$dir/double-retry" 2>&1 & b=$!
recovery double-recovery 5 0 test-recovery-double-other "$other" >"$dir/double-other" 2>&1 & c=$!
if ! blocked test-recovery-double-retry || ! blocked test-recovery-double-other; then
  cat "$dir/double-first" "$dir/double-retry" "$dir/double-other"
  wait "$a" || true; wait "$b" || true; wait "$c" || true; exit 1
fi
wait "$a" || { cat "$dir/double-first"; exit 1; }
wait "$b" || { cat "$dir/double-retry"; exit 1; }
if wait "$c"; then cat "$dir/double-other"; echo 'different destination accepted duplicate recovery' >&2; exit 1; fi
grep -q '23505.*RECOVERY_RECEIPT_CONFLICT' "$dir/double-other" || { cat "$dir/double-other"; exit 1; }
grep -q '"status": "committed"' "$dir/double-first"
grep -q '"status": "exact-retry"' "$dir/double-retry"
psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT sentlog_delta_private.test_recovery_check(
 (SELECT last_seq=6 FROM sentlog_delta_private.heads WHERE project_id='77777777-1111-4111-8111-111111111111') AND
 (SELECT count(*)=1 FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='double-recovery') AND
 (SELECT current_device='aaaaaaaa-0000-4000-8000-000000000071'::uuid FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='double-recovery') AND
 (SELECT count(*)=1 FROM public.sentlog_delta_events WHERE event_id=(SELECT target_unit->>'eventId' FROM sentlog_delta_private.test_recovery_receipts WHERE source_id='double-recovery')) AND
 (SELECT count(*)=0 FROM public.sentlog_delta_events WHERE event_id='double-recovery'),
 'three concurrent recovery clients: exact retry, different-destination rejection and one committed mapping');
SQL


# Repeat the contention test at the actual ordered-batch boundary, rather
# than just for one unit. Receipt lookup now locks the project head FOR SHARE
# to prove a definitive stale-head rejection safely. An overlapping reader
# must wait for the writer, then see the entire committed receipt, never a
# premature negative. The aborted writer below must instead yield unknown.
batch_race() {
  local destination=$1 hold=$2 app=$3 lookup=$4
  local prefix=${5:-race-batch} pinned=${6:-6} digit=${7:-9}
  PGAPPNAME="$app" stdbuf -oL psql -XqAt -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
    -v owner="$owner" -v pid="$p1" -v old="$old" -v new="$destination" -v base="$base" \
    -v hold="$hold" -v lookup="$lookup" -v prefix="$prefix" -v pinned="$pinned" -v digit="$digit" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub',:'owner',true);
WITH e AS (
 SELECT sentlog_delta_private.test_recovery_event(:'prefix'||'-a') a,
        sentlog_delta_private.test_recovery_event(:'prefix'||'-b') b,
        sentlog_delta_private.test_recovery_event(:'prefix'||'-c') c
)
SELECT jsonb_build_array(
 jsonb_build_object('source',a,'target',sentlog_delta_private.test_recovery_alternate(a,:'new')),
 jsonb_build_object('source',sentlog_delta_private.test_recovery_group(:'prefix'||'-group',jsonb_build_array(b,c)),
 'target',sentlog_delta_private.test_recovery_group('recovery-v1:'||encode(sha256(convert_to(:'prefix'||'-group'||:'new','UTF8')),'hex'),
 jsonb_build_array(sentlog_delta_private.test_recovery_alternate(b,:'new'),sentlog_delta_private.test_recovery_alternate(c,:'new')),:'new'))
) AS plan FROM e \gset
\if :lookup
SELECT sentlog_delta_private.test_recovery_batch_readback(:'pid',:'old',:'new',:'base',:'pinned'::bigint,
 'recovery-batch-v1:'||repeat(:'digit',64),:'plan'::jsonb);
\else
SELECT sentlog_delta_private.test_recovery_batch(:'pid',:'old',:'new',:'base',:'pinned'::bigint,
 'recovery-batch-v1:'||repeat(:'digit',64),:'plan'::jsonb);
\endif
\echo WRITTEN
SELECT pg_sleep(:'hold'::double precision);
COMMIT;
SQL
}
batch_race "$new" 20 test-recovery-batch-first false >"$dir/batch-first" 2>&1 & a=$!
written "$dir/batch-first"
# Start lookup asynchronously: a synchronous invocation would wait until
# COMMIT and an assertion of unknown would be incorrect.
batch_race "$new" 0 test-recovery-batch-reader true >"$dir/batch-reader" 2>&1 & reader=$!
if ! blocked test-recovery-batch-reader; then
  cat "$dir/batch-first" "$dir/batch-reader"
  wait "$a" || true; wait "$reader" || true; exit 1
fi
if grep -q '^WRITTEN$' "$dir/batch-reader"; then
  cat "$dir/batch-reader"; echo 'lookup returned before the writer resolved' >&2
  wait "$a" || true; wait "$reader" || true; exit 1
fi
batch_race "$new" 0 test-recovery-batch-retry false >"$dir/batch-retry" 2>&1 & b=$!
batch_race "$other" 0 test-recovery-batch-other false >"$dir/batch-other" 2>&1 & c=$!
if ! blocked test-recovery-batch-retry || ! blocked test-recovery-batch-other; then
  cat "$dir/batch-first" "$dir/batch-retry" "$dir/batch-other" "$dir/batch-reader"
  wait "$a" || true; wait "$b" || true; wait "$c" || true; exit 1
fi
wait "$a" || { cat "$dir/batch-first"; exit 1; }
wait "$reader" || { cat "$dir/batch-reader"; exit 1; }
grep -q '"status": "exact-retry"' "$dir/batch-reader" || { cat "$dir/batch-reader"; exit 1; }
wait "$b" || { cat "$dir/batch-retry"; exit 1; }
if wait "$c"; then cat "$dir/batch-other"; echo 'different destination accepted duplicate batch' >&2; exit 1; fi
grep -q '23505.*RECOVERY_BATCH_CONFLICT' "$dir/batch-other" || { cat "$dir/batch-other"; exit 1; }
grep -q '"status": "committed"' "$dir/batch-first"
grep -q '"status": "exact-retry"' "$dir/batch-retry"
batch_race "$new" 0 test-recovery-batch-readback true >"$dir/batch-readback" 2>&1
grep -q '"status": "exact-retry"' "$dir/batch-readback"
# The overlapping reader and both post-commit connections must return
# the exact same durable receipt (including every atomic group member).
grep '"status": "exact-retry"' "$dir/batch-retry" >"$dir/batch-retry-receipt"
grep '"status": "exact-retry"' "$dir/batch-readback" >"$dir/batch-readback-receipt"
cmp "$dir/batch-retry-receipt" "$dir/batch-readback-receipt"
grep '"status": "exact-retry"' "$dir/batch-reader" >"$dir/batch-reader-receipt"
cmp "$dir/batch-reader-receipt" "$dir/batch-readback-receipt"
psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT sentlog_delta_private.test_recovery_check(
 (SELECT last_seq=9 FROM sentlog_delta_private.heads WHERE project_id='77777777-1111-4111-8111-111111111111') AND
 (SELECT count(*)=1 FROM sentlog_delta_private.test_recovery_batches) AND
 (SELECT acknowledgement->>'startSeq'='7' AND acknowledgement->>'endSeq'='9'
   AND jsonb_array_length(acknowledgement->'receipts')=2
   AND acknowledgement#>>'{receipts,1,startSeq}'='8'
   AND acknowledgement#>>'{receipts,1,endSeq}'='9'
   AND current_device='aaaaaaaa-0000-4000-8000-000000000071'::uuid
   FROM sentlog_delta_private.test_recovery_batches WHERE batch_id='recovery-batch-v1:'||repeat('9',64)) AND
 (SELECT count(*)=2 FROM sentlog_delta_private.test_recovery_receipts WHERE source_id IN ('race-batch-a','race-batch-group')) AND
 (SELECT count(*)=0 FROM public.sentlog_delta_events WHERE event_id IN ('race-batch-a','race-batch-b','race-batch-c')),
 'concurrent ordered batch: lookup waits then returns exact receipt, one destination and complete group');
SQL

# CI only: actual backend termination before COMMIT must leave no partial batch.
batch_race "$new" 60 test-recovery-batch-abort false abort-batch 9 8 >"$dir/batch-abort" 2>&1 & a=$!
written "$dir/batch-abort"
grep -q '"status": "committed"' "$dir/batch-abort"
# The same locked lookup must return unknown when its writer is terminated
# before commit, rather than retaining a false success or terminal rejection.
batch_race "$new" 0 test-recovery-batch-abort-reader true abort-batch 9 8 >"$dir/batch-abort-reader" 2>&1 & reader=$!
if ! blocked test-recovery-batch-abort-reader; then
  cat "$dir/batch-abort" "$dir/batch-abort-reader"
  wait "$a" || true; wait "$reader" || true; exit 1
fi
test "$(psql -XqAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT pg_terminate_backend(pid,5000) FROM pg_stat_activity
 WHERE application_name='test-recovery-batch-abort' AND datname=current_database()
   AND pid<>pg_backend_pid();
SQL
)" = t
if wait "$a"; then cat "$dir/batch-abort"; echo 'terminated transaction unexpectedly succeeded' >&2; exit 1; fi
wait "$reader" || { cat "$dir/batch-abort-reader"; exit 1; }
grep -q '"status": "unknown"' "$dir/batch-abort-reader" || { cat "$dir/batch-abort-reader"; exit 1; }
batch_race "$new" 0 test-recovery-batch-abort-lookup true abort-batch 9 8 >"$dir/batch-abort-lookup" 2>&1
grep -q '"status": "unknown"' "$dir/batch-abort-lookup"
psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT sentlog_delta_private.test_recovery_check(
 (SELECT last_seq=9 FROM sentlog_delta_private.heads WHERE project_id='77777777-1111-4111-8111-111111111111') AND
 (SELECT count(*)=1 FROM sentlog_delta_private.test_recovery_batches) AND
 (SELECT count(*)=0 FROM sentlog_delta_private.test_recovery_receipts WHERE source_id LIKE 'abort-batch-%') AND
 (SELECT count(*)=0 FROM sentlog_delta_private.test_recovery_ids WHERE id LIKE 'abort-batch-%'
   OR id IN (SELECT 'recovery-v1:'||encode(sha256(convert_to(x||'aaaaaaaa-0000-4000-8000-000000000071','UTF8')),'hex')
      FROM unnest(ARRAY['abort-batch-a','abort-batch-b','abort-batch-c','abort-batch-group']) AS ids(x))),
 'backend termination before commit rolls back batch, receipt, head and source/alternate reservations');
SQL
# Explicit synthetic retry of identical request. Unknown is NOT replay authority.
batch_race "$new" 0 test-recovery-batch-abort-resend false abort-batch 9 8 >"$dir/batch-abort-resend" 2>&1
grep -q '"status": "committed"' "$dir/batch-abort-resend"
batch_race "$new" 0 test-recovery-batch-abort-exact false abort-batch 9 8 >"$dir/batch-abort-exact" 2>&1
batch_race "$new" 0 test-recovery-batch-abort-readback true abort-batch 9 8 >"$dir/batch-abort-readback" 2>&1
grep '"status": "exact-retry"' "$dir/batch-abort-exact" >"$dir/batch-abort-exact-receipt"
grep '"status": "exact-retry"' "$dir/batch-abort-readback" >"$dir/batch-abort-readback-receipt"
cmp "$dir/batch-abort-exact-receipt" "$dir/batch-abort-readback-receipt"
psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT sentlog_delta_private.test_recovery_check(
 (SELECT last_seq=12 FROM sentlog_delta_private.heads WHERE project_id='77777777-1111-4111-8111-111111111111') AND
 (SELECT count(*)=2 FROM sentlog_delta_private.test_recovery_batches) AND
 (SELECT acknowledgement->>'startSeq'='10' AND acknowledgement->>'endSeq'='12'
   AND jsonb_array_length(acknowledgement->'receipts')=2
   AND acknowledgement#>>'{receipts,1,startSeq}'='11'
   AND acknowledgement#>>'{receipts,1,endSeq}'='12'
   FROM sentlog_delta_private.test_recovery_batches WHERE batch_id='recovery-batch-v1:'||repeat('8',64)) AND
 (SELECT count(*)=2 FROM sentlog_delta_private.test_recovery_receipts WHERE source_id IN ('abort-batch-a','abort-batch-group')) AND
 (SELECT count(*)=0 FROM public.sentlog_delta_events WHERE event_id IN ('abort-batch-a','abort-batch-b','abort-batch-c')),
 'identical CI retry after backend termination commits one dense batch and exact durable receipt');
SQL
