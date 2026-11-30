-- ─────────────────────────────────────────────────────────────────────────────
-- Stop students from changing protected profile fields from the browser.
--
-- Found 2026-11-30 (security pass): the RLS policy "Users can update own
-- profile" (FOR UPDATE USING auth.uid() = id) has no column restriction, so
-- any signed-in user could call, with the public anon key,
--   supabase.from('profiles').update({ role: 'admin', access_level: 'full_access',
--     unlocked_modules: [1..8], access_suspended: false, ... }).eq('id', myId)
-- and become an admin with every module, no payment hold and no expiry.
-- Proven with a rolled-back simulation as a student account; no sign it was
-- ever used (no self-made rows in profile_audit_log).
--
-- Browser-side profile writes in the app only touch name/phone/last_active_at
-- (app/profile, app/dashboard, and the signup upsert, which re-sends the same
-- email and role='student'). Every other write goes through server routes on
-- the service role, which this trigger ignores.
--
-- Rule: when the request comes from a browser session (Postgres role
-- 'authenticated' or 'anon' via PostgREST), any change to a column outside the
-- allow-list is rejected. Unchanged values pass, so the signup upsert still
-- works.
--
-- Idempotent — safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.guard_profile_self_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  -- Columns a student may change about themselves. drip_anchor is a
  -- generated column and updated_at is bookkeeping; both are ignored.
  allowed TEXT[] := ARRAY['first_name', 'last_name', 'full_name', 'phone', 'last_active_at', 'updated_at', 'drip_anchor'];
  changed TEXT[];
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    SELECT array_agg(n.key ORDER BY n.key) INTO changed
    FROM jsonb_each(to_jsonb(NEW)) n
    JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
    WHERE n.value IS DISTINCT FROM o.value
      AND NOT (n.key = ANY (allowed));

    IF changed IS NOT NULL THEN
      RAISE EXCEPTION 'Not allowed to change: %', array_to_string(changed, ', ')
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_profile_self_update ON public.profiles;
CREATE TRIGGER guard_profile_self_update
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_self_update();
