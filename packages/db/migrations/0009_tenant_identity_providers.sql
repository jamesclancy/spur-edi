-- CR-091 (WP-809, REQ-SEC-016, Q-967): tenant identity providers and their email domains. Expand
-- only. The tables, foreign keys and the partial unique index are drizzle-kit output; RLS, grants
-- and the discovery lookup below are hand-written. Forward-only: fix forward in a new migration.
-- Domains are keyed by (tenant_id, domain), so an unverified claim never blocks another tenant
-- (SPEC-Q-1066).
CREATE TABLE "tenant_email_domain" (
	"domain" text NOT NULL,
	"tenant_id" uuid NOT NULL,
	"txt_token" text NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tenant_email_domain_pkey" PRIMARY KEY("tenant_id","domain")
);
--> statement-breakpoint
CREATE TABLE "tenant_identity_provider" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"enabled" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tenant_identity_provider_name_key" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "tenant_email_domain" ADD CONSTRAINT "tenant_email_domain_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_identity_provider" ADD CONSTRAINT "tenant_identity_provider_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_email_domain_verified_key" ON "tenant_email_domain" USING btree ("domain") WHERE verified_at is not null;
--> statement-breakpoint

-- RLS by tenant like every tenant table (REQ-DB-001, REQ-SEC-001). The partial unique index still
-- sees every tenant's verified rows, so a domain verified by one tenant cannot be by another.
ALTER TABLE tenant_identity_provider ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenant_identity_provider FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_identity_provider_tenant_isolation ON tenant_identity_provider FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_identity_provider TO spur_app;
--> statement-breakpoint
ALTER TABLE tenant_email_domain ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenant_email_domain FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_email_domain_tenant_isolation ON tenant_email_domain FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_email_domain TO spur_app;
--> statement-breakpoint

-- Sign-in discovery runs before anyone is signed in (CR-091 section 3). As in migrations 0002 and
-- 0006, the definer function names the one domain it may read in a transaction-local setting, and
-- policies for spur_owner admit only that verified domain and the provider of its tenant.
CREATE FUNCTION spur_lookup_email_domain() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT NULLIF(current_setting('app.lookup_email_domain', true), '') $$;
--> statement-breakpoint
CREATE POLICY tenant_email_domain_lookup ON tenant_email_domain FOR SELECT TO spur_owner
  USING (domain = spur_lookup_email_domain() AND verified_at IS NOT NULL);
--> statement-breakpoint
CREATE POLICY tenant_identity_provider_lookup ON tenant_identity_provider FOR SELECT TO spur_owner
  USING (spur_lookup_email_domain() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.tenant_email_domain d
     WHERE d.tenant_id = tenant_identity_provider.tenant_id
       AND d.domain = spur_lookup_email_domain() AND d.verified_at IS NOT NULL));
--> statement-breakpoint

-- The provider name of a verified domain whose provider is enabled, or null; nothing else.
CREATE FUNCTION tenant_identity_provider_for_domain(p_domain text)
  RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
DECLARE
  v_name text;
BEGIN
  PERFORM set_config('app.lookup_email_domain', COALESCE(p_domain, ''), true);
  SELECT p.name INTO v_name
    FROM public.tenant_email_domain d
    JOIN public.tenant_identity_provider p ON p.tenant_id = d.tenant_id
   WHERE d.domain = p_domain AND d.verified_at IS NOT NULL AND p.enabled
   LIMIT 1;
  PERFORM set_config('app.lookup_email_domain', '', true);
  RETURN v_name;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenant_identity_provider_for_domain(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tenant_identity_provider_for_domain(text) TO spur_app;
