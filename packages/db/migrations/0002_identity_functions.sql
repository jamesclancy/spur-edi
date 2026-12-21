-- Hand-written: controlled identity functions for the API server (WP-501, Q-070, Q-071,
-- REQ-SEC-001, REQ-SEC-005). spur_app calls them before it knows the caller's tenant; each one
-- returns only what authentication needs. Forward-only: fix forward in a new migration.
--
-- Every tenant table FORCEs row-level security, so these SECURITY DEFINER functions (owned by
-- spur_owner) still pass RLS. Each function names the one row set it may read in a
-- transaction-local setting, and a policy for spur_owner admits exactly that set. spur_app is
-- never spur_owner outside these functions, so setting the values itself shows it nothing.

CREATE FUNCTION spur_lookup_user_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT NULLIF(current_setting('app.lookup_user_id', true), '')::uuid $$;
--> statement-breakpoint
CREATE FUNCTION spur_lookup_api_key_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT NULLIF(current_setting('app.lookup_api_key_id', true), '')::uuid $$;
--> statement-breakpoint

CREATE POLICY membership_identity_lookup ON membership FOR SELECT TO spur_owner
  USING (user_id = spur_lookup_user_id());
--> statement-breakpoint
CREATE POLICY tenant_identity_lookup ON tenant FOR SELECT TO spur_owner
  USING (EXISTS (
    SELECT 1 FROM membership m WHERE m.tenant_id = tenant.id AND m.user_id = spur_lookup_user_id()
  ));
--> statement-breakpoint
CREATE POLICY api_key_identity_lookup ON api_key FOR SELECT TO spur_owner
  USING (id = spur_lookup_api_key_id());
--> statement-breakpoint

-- Every membership of one user across tenants, with the tenant's slug and name (Q-070): used
-- only by `me` and by tenant resolution, for the verified caller.
CREATE FUNCTION spur_memberships_of_user(p_user_id uuid)
  RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_name text, role text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM set_config('app.lookup_user_id', p_user_id::text, true);
  RETURN QUERY
    SELECT m.tenant_id, t.slug, t.name, m.role
    FROM public.membership m JOIN public.tenant t ON t.id = m.tenant_id
    WHERE m.user_id = p_user_id
    ORDER BY t.slug;
  PERFORM set_config('app.lookup_user_id', '', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION spur_memberships_of_user(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION spur_memberships_of_user(uuid) TO spur_app;
--> statement-breakpoint

-- One API key by id, for authentication (REQ-SEC-005). The caller verifies the salted hash;
-- the raw key is never stored or passed to the database.
CREATE FUNCTION spur_api_key_by_id(p_id uuid)
  RETURNS TABLE (id uuid, tenant_id uuid, key_hash text, scopes text[], created_by uuid,
                 revoked_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM set_config('app.lookup_api_key_id', p_id::text, true);
  RETURN QUERY
    SELECT k.id, k.tenant_id, k.key_hash, k.scopes, k.created_by, k.revoked_at
    FROM public.api_key k WHERE k.id = p_id;
  PERFORM set_config('app.lookup_api_key_id', '', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION spur_api_key_by_id(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION spur_api_key_by_id(uuid) TO spur_app;
--> statement-breakpoint

-- First sign-in creates the app_user row for a verified OIDC subject (Q-070); a repeat creates
-- nothing and returns the existing row. app_user stays read-only for spur_app (Q-004).
CREATE FUNCTION spur_app_user_ensure(p_id uuid, p_oidc_subject text, p_email text, p_name text)
  RETURNS TABLE (id uuid, oidc_subject text, email text, name text)
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
    INSERT INTO public.app_user AS u (id, oidc_subject, email, name)
    VALUES (p_id, p_oidc_subject, p_email, p_name)
    ON CONFLICT (oidc_subject) DO NOTHING;
    SELECT u.id, u.oidc_subject, u.email, u.name FROM public.app_user u
    WHERE u.oidc_subject = p_oidc_subject;
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION spur_app_user_ensure(uuid, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION spur_app_user_ensure(uuid, text, text, text) TO spur_app;
