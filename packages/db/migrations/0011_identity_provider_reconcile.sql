-- WP-810b (Q-1067c, REQ-SEC-016): the reconcile re-applies every tenant provider to the console
-- app client after an auth-stack deploy. It is not tenant-bound, so this definer function lists
-- every row despite row-level security: names and enabled flags only (SPEC-Q-1084), no tenant
-- id, type, domain or timestamp. Expand-only, as migrations 0003 and 0005; forward-only: fix
-- forward in a new migration.
--
-- The table forces row-level security on its owner too, so, as in migration 0009, the function
-- turns on a transaction-local setting and a policy for spur_owner admits rows only while it is
-- on. spur_app cannot read through that policy: it applies to spur_owner only.
CREATE FUNCTION spur_reconcile_identity_providers() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT COALESCE(current_setting('app.reconcile_identity_providers', true), '') = 'on' $$;
--> statement-breakpoint
CREATE POLICY tenant_identity_provider_reconcile ON tenant_identity_provider FOR SELECT
  TO spur_owner USING (spur_reconcile_identity_providers());
--> statement-breakpoint
CREATE FUNCTION tenant_identity_providers_for_reconcile()
  RETURNS TABLE (name text, enabled boolean)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM set_config('app.reconcile_identity_providers', 'on', true);
  RETURN QUERY SELECT p.name, p.enabled FROM public.tenant_identity_provider p ORDER BY p.name;
  PERFORM set_config('app.reconcile_identity_providers', '', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenant_identity_providers_for_reconcile() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tenant_identity_providers_for_reconcile() TO spur_app;
