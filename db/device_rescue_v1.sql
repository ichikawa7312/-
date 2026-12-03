-- A private, create-only object namespace for each signed-in user's device archives.
-- The application deletes relay objects only after explicit confirmation on the PC.
BEGIN;
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('sentlog-device-rescue-v1','sentlog-device-rescue-v1',false,8388608,
        ARRAY['application/octet-stream','application/json']);
CREATE POLICY sentlog_device_rescue_select ON storage.objects FOR SELECT TO authenticated
USING (bucket_id='sentlog-device-rescue-v1' AND (storage.foldername(name))[1]=(select auth.uid())::text);
CREATE POLICY sentlog_device_rescue_insert ON storage.objects FOR INSERT TO authenticated
WITH CHECK (bucket_id='sentlog-device-rescue-v1' AND (storage.foldername(name))[1]=(select auth.uid())::text);
CREATE POLICY sentlog_device_rescue_delete ON storage.objects FOR DELETE TO authenticated
USING (bucket_id='sentlog-device-rescue-v1' AND (storage.foldername(name))[1]=(select auth.uid())::text);
COMMIT;
