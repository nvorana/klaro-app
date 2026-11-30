-- ─────────────────────────────────────────────────────────────────────────────
-- Close two holes found in the 2026-11-30 security pass.
--
-- 1. webhook_logs had row level security OFF. With the public anon key anyone
--    could read every customer's email, tags and webhook payload, and INSERT a
--    fake '*_pending_signup' row (e.g. access_granted_pending_signup) for their
--    own email; claimPendingTags turns those rows into real paid access at
--    signup. Every reader/writer of this table is server code on the service
--    role, which bypasses RLS, so enabling RLS with no policies breaks nothing.
--
-- 2. lock_modules_from(uuid, int) is SECURITY DEFINER and was executable by
--    anon/authenticated, so anyone with a student's id could strip their
--    unlocked modules. Its only caller is app/api/admin/batch-lock on the
--    service role. (Missed by restrict_access_rpcs_to_service_role.sql.)
--
-- Idempotent — safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.webhook_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.webhook_logs FROM anon, authenticated;

DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'lock_modules_from'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
  END LOOP;
END $$;
