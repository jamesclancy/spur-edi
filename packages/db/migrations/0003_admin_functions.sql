-- Hand-written: controlled lookup for the admin API (WP-505, Q-072, REQ-SEC-001). Forward-only:
-- fix forward in a new migration.
--
-- inviteUser adds a membership for a person who has signed in once. Until then app_user rows of
-- non-members are invisible to spur_app (policy app_user_member_of_current_tenant), so this
-- SECURITY DEFINER function returns only the ids of the users with one email address, nothing
-- else about them. The API calls it only for admins.
CREATE FUNCTION spur_app_user_ids_by_email(p_email text)
  RETURNS TABLE (id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
    SELECT u.id FROM public.app_user u
    WHERE lower(u.email) = lower(p_email)
    ORDER BY u.id
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION spur_app_user_ids_by_email(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION spur_app_user_ids_by_email(text) TO spur_app;
