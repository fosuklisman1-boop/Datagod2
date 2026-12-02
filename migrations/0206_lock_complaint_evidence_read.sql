-- 0206: Close public read access to the complaint-evidence bucket.
--
-- The policy "Admins can view all evidence" was granted TO public with only
-- USING (bucket_id = 'complaint-evidence') and no admin check. Storage policies
-- are OR'd, so anyone holding the public anon key could list and download every
-- complaint and support-chat attachment (158 files from 34 users on 2026-12-02).
--
-- Admins keep access through "Admins can view all complaint evidence"
-- (TO authenticated, with a users.role = 'admin' check). All app reads go through
-- the service role and signed URLs, which RLS does not affect.
--
-- APPLIED TO PROD 2026-12-02 after a rolled-back dry run (anon 158 -> 0, admin 158).

DROP POLICY IF EXISTS "Admins can view all evidence" ON storage.objects;
