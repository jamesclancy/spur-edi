-- Hand-written: row-level security, grants and controlled functions (WP-005, REQ-DB-001,
-- REQ-SEC-001, REQ-DB-007, Q-004). Runs as spur_owner, which owns every table; spur_app is the
-- application role (NOBYPASSRLS, not the owner), both created by docker/postgres/init (WP-002).
-- Forward-only: never edit this file after it is applied; fix forward in a new migration.

-- The tenant of the current transaction, set by withTenant() with
-- set_config('app.tenant_id', <uuid>, true). Unset or empty yields null, so policies match no
-- row and every write fails its WITH CHECK.
CREATE FUNCTION spur_current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;
--> statement-breakpoint

-- tenant: a session sees and changes only the row of its own tenant.
ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON tenant FOR ALL TO PUBLIC
  USING (id = spur_current_tenant_id()) WITH CHECK (id = spur_current_tenant_id());
--> statement-breakpoint

-- Every table with tenant_id: ENABLE and FORCE (so the owner is bound too) and one policy.
ALTER TABLE membership ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE membership FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY membership_tenant_isolation ON membership FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE api_key ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE api_key FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY api_key_tenant_isolation ON api_key FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE partner ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE partner FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY partner_tenant_isolation ON partner FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE partner_identifier ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE partner_identifier FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY partner_identifier_tenant_isolation ON partner_identifier FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE partner_group ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE partner_group FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY partner_group_tenant_isolation ON partner_group FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE partner_group_member ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE partner_group_member FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY partner_group_member_tenant_isolation ON partner_group_member FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE envelope_profile ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE envelope_profile FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY envelope_profile_tenant_isolation ON envelope_profile FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE mapping ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mapping FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mapping_tenant_isolation ON mapping FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE mapping_version ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mapping_version FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mapping_version_tenant_isolation ON mapping_version FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE mapping_test_case ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mapping_test_case FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mapping_test_case_tenant_isolation ON mapping_test_case FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE translation_rule ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE translation_rule FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY translation_rule_tenant_isolation ON translation_rule FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE code_list ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE code_list FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY code_list_tenant_isolation ON code_list FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE code_list_entry ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE code_list_entry FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY code_list_entry_tenant_isolation ON code_list_entry FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE channel ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE channel FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY channel_tenant_isolation ON channel FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE route ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE route FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY route_tenant_isolation ON route FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE route_inbound ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE route_inbound FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY route_inbound_tenant_isolation ON route_inbound FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE route_outbound ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE route_outbound FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY route_outbound_tenant_isolation ON route_outbound FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE audit_event ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE audit_event FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY audit_event_tenant_isolation ON audit_event FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE config_bundle ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE config_bundle FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY config_bundle_tenant_isolation ON config_bundle FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
ALTER TABLE config_snapshot ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE config_snapshot FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY config_snapshot_tenant_isolation ON config_snapshot FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint

-- grammar: tenant rows as above; shared packs (tenant_id null) are readable by every session and
-- writable only by spur_owner (migrations or a pack loader), never by spur_app.
ALTER TABLE grammar ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE grammar FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY grammar_tenant_isolation ON grammar FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
CREATE POLICY grammar_shared_read ON grammar FOR SELECT TO PUBLIC USING (tenant_id IS NULL);
--> statement-breakpoint
CREATE POLICY grammar_shared_owner_write ON grammar FOR ALL TO spur_owner
  USING (tenant_id IS NULL) WITH CHECK (tenant_id IS NULL);
--> statement-breakpoint

-- grammar.extends_id may name a shared grammar or a grammar of the same tenant only. Runs with
-- the caller's rights, so another tenant's grammar is invisible and fails the check.
CREATE FUNCTION spur_grammar_extends_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  IF NEW.extends_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.grammar g
    WHERE g.id = NEW.extends_id AND (g.tenant_id IS NULL OR g.tenant_id = NEW.tenant_id)
  ) THEN
    RAISE EXCEPTION 'grammar.extends_id must reference a shared grammar or one of the same tenant'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER grammar_extends_check BEFORE INSERT OR UPDATE OF extends_id, tenant_id ON grammar
  FOR EACH ROW EXECUTE FUNCTION spur_grammar_extends_check();
--> statement-breakpoint

-- app_user is global (Q-004). spur_app may read only users with a membership in the current
-- tenant, or look one up by OIDC subject through the security-definer function below. RLS is
-- enabled but not forced: the owner (and so the definer function) reads the table directly.
ALTER TABLE app_user ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY app_user_member_of_current_tenant ON app_user FOR SELECT TO spur_app
  USING (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.user_id = app_user.id AND m.tenant_id = spur_current_tenant_id()
  ));
--> statement-breakpoint
CREATE FUNCTION spur_app_user_by_oidc_subject(p_oidc_subject text)
  RETURNS TABLE (id uuid, oidc_subject text, email text, name text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
    SELECT u.id, u.oidc_subject, u.email, u.name FROM public.app_user u
    WHERE u.oidc_subject = p_oidc_subject
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION spur_app_user_by_oidc_subject(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION spur_app_user_by_oidc_subject(text) TO spur_app;
--> statement-breakpoint

-- Grants: data access only, nothing else (no TRUNCATE, REFERENCES, TRIGGER or DDL).
GRANT USAGE ON SCHEMA public TO spur_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO spur_app;
--> statement-breakpoint
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO spur_app;
--> statement-breakpoint
-- audit_event is append-only for the application.
REVOKE UPDATE, DELETE ON audit_event FROM spur_app;
--> statement-breakpoint
-- app_user is read-only for the application; writes go through controlled functions (Q-004).
REVOKE INSERT, UPDATE, DELETE ON app_user FROM spur_app;
