-- Read-only candidates from the published checkpoint. A registered file always
-- wins, including archived or deleted storage entries with a PC receipt.
CREATE OR REPLACE FUNCTION public.sentlog_missing_shared_photos_v1(
  p_project_id uuid, p_device_id uuid, p_after text DEFAULT '', p_limit integer DEFAULT 12
) RETURNS TABLE(client_key text, drawing_id text, drawing_name text, photo_id text,
                record_id text, record_label text, file_name text, mime_type text,
                byte_size bigint, sha256 text, captured_ms bigint)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH project AS MATERIALIZED (
    SELECT s.payload FROM public.sentlog_project_snapshots s
    JOIN public.sentlog_projects p ON p.id=s.project_id AND p.owner_id=s.owner_id
    WHERE p.id=p_project_id AND p.owner_id=(SELECT auth.uid()) AND p.status='active'
      AND EXISTS (SELECT 1 FROM public.sentlog_devices d WHERE d.id=p_device_id
        AND d.owner_id=p.owner_id AND d.active)
  ), photos AS (
    SELECT 'photo:'||(d->'meta'->>'id')||':'||(ph->>'id') AS k,
      d->'meta'->>'id' AS did, d->'meta'->>'name' AS dname,
      ph->>'id' AS pid, r->>'id' AS rid, r->>'autoLabel' AS label,
      ph->>'name' AS fname, ph->>'type' AS mime,
      CASE WHEN (ph->>'size') ~ '^[0-9]{1,9}$' THEN (ph->>'size')::bigint END AS bytes,
      lower(ph->>'sha256') AS sha,
      CASE WHEN (ph->>'createdAt') ~ '^[0-9]{13}$' THEN (ph->>'createdAt')::bigint END AS captured
    FROM project CROSS JOIN LATERAL jsonb_array_elements(payload->'drawings') d
    CROSS JOIN LATERAL jsonb_array_elements(d->'state'->'shapes') r
    CROSS JOIN LATERAL jsonb_array_elements(r->'photos') ph
    WHERE coalesce(ph->>'variant','shared')='shared'
  )
  SELECT k,min(did),min(dname),min(pid),min(rid),min(label),min(fname),min(mime),min(bytes),min(sha),min(captured)
  FROM photos WHERE k COLLATE "C" > coalesce(p_after,'') COLLATE "C"
    AND NOT EXISTS (SELECT 1 FROM public.sentlog_assets a WHERE a.project_id=p_project_id AND a.client_key=k)
  GROUP BY k HAVING count(DISTINCT (did,pid,rid,sha,bytes,mime))=1
    AND bool_and(coalesce(bytes>0 AND sha ~ '^[a-f0-9]{64}$' AND mime IN
      ('image/jpeg','image/png','image/webp','image/heic','image/heif'),false))
  ORDER BY k COLLATE "C" LIMIT greatest(0,least(coalesce(p_limit,12),24))
$$;
REVOKE ALL ON FUNCTION public.sentlog_missing_shared_photos_v1(uuid,uuid,text,integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sentlog_missing_shared_photos_v1(uuid,uuid,text,integer) TO authenticated;
