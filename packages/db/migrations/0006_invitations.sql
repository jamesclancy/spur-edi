-- CR-089 (WP-804, REQ-SEC-014, Q-965): pending invitations by email. Expand only. The table, its
-- foreign key and the partial unique index are drizzle-kit output; RLS, grants and the token
-- lookup below are hand-written. Forward-only: fix forward in a new migration.
CREATE TABLE "invitation" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"scope" jsonb,
	"token_hash" text NOT NULL,
	"invited_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_by" uuid,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "invitation_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invitation_pending_key" ON "invitation" USING btree ("tenant_id","email") WHERE accepted_at is null and revoked_at is null;
--> statement-breakpoint

-- RLS by tenant like every tenant table (REQ-DB-001, REQ-SEC-001).
ALTER TABLE invitation ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE invitation FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY invitation_tenant_isolation ON invitation FOR ALL TO PUBLIC
  USING (tenant_id = spur_current_tenant_id()) WITH CHECK (tenant_id = spur_current_tenant_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON invitation TO spur_app;
--> statement-breakpoint

-- Accepting looks an invitation up by token hash before a tenant is chosen (CR-089). As in
-- migration 0002, the definer function names the one row it may read in a transaction-local
-- setting, and a policy for spur_owner admits exactly that row.
CREATE FUNCTION spur_lookup_invitation_token_hash() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT NULLIF(current_setting('app.lookup_invitation_token_hash', true), '') $$;
--> statement-breakpoint
CREATE POLICY invitation_token_lookup ON invitation FOR SELECT TO spur_owner
  USING (token_hash = spur_lookup_invitation_token_hash());
--> statement-breakpoint

-- At most one invitation, by the hash of its token, and nothing else. The caller compares the
-- hash again in constant time; the token itself never reaches the database.
CREATE FUNCTION invitation_by_token_hash(p_token_hash text)
  RETURNS TABLE (id uuid, tenant_id uuid, email text, role text, scope jsonb, token_hash text,
                 invited_by uuid, created_at timestamptz, expires_at timestamptz,
                 accepted_at timestamptz, accepted_by uuid, revoked_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM set_config('app.lookup_invitation_token_hash', COALESCE(p_token_hash, ''), true);
  RETURN QUERY
    SELECT i.id, i.tenant_id, i.email, i.role, i.scope, i.token_hash, i.invited_by, i.created_at,
           i.expires_at, i.accepted_at, i.accepted_by, i.revoked_at
    FROM public.invitation i WHERE i.token_hash = p_token_hash
    LIMIT 1;
  PERFORM set_config('app.lookup_invitation_token_hash', '', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION invitation_by_token_hash(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION invitation_by_token_hash(text) TO spur_app;
