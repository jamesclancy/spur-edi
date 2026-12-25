-- CR-039 option A, REQ-SEC-013: the API refreshes a user's email and name from the identity
-- provider's userinfo. It stores the email only when the provider says it is verified, and ''
-- otherwise. app_user stays read-only for spur_app (Q-004): this function is the one way in.
CREATE FUNCTION spur_app_user_refresh_profile(p_oidc_subject text, p_email text, p_name text)
  RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
    UPDATE public.app_user
    SET email = p_email, name = p_name
    WHERE oidc_subject = p_oidc_subject
      AND (email IS DISTINCT FROM p_email OR name IS DISTINCT FROM p_name);
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION spur_app_user_refresh_profile(text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION spur_app_user_refresh_profile(text, text, text) TO spur_app;
--> statement-breakpoint

-- REQ-SEC-013: a user without a verified email (stored as '') is never matched by inviteUser,
-- even if a caller passes ''. Matching stays lower(email) = lower(p_email) (Q-072, Q-213).
CREATE OR REPLACE FUNCTION spur_app_user_ids_by_email(p_email text)
  RETURNS TABLE (id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
    SELECT u.id FROM public.app_user u
    WHERE lower(u.email) = lower(p_email) AND u.email <> ''
    ORDER BY u.id
  $$;
