-- CR-090, Q-1035 (WP-807, REQ-SEC-015): `me` shows each membership's scope, so the definer
-- function that reads a user's memberships across tenants returns the scope column too. Its
-- return type changes, so it is dropped and created again in this migration's transaction.
-- Forward-only: fix forward in a new migration.
DROP FUNCTION spur_memberships_of_user(uuid);
--> statement-breakpoint
CREATE FUNCTION spur_memberships_of_user(p_user_id uuid)
  RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_name text, role text, scope jsonb)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM set_config('app.lookup_user_id', p_user_id::text, true);
  RETURN QUERY
    SELECT m.tenant_id, t.slug, t.name, m.role, m.scope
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
