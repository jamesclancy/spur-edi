-- CR-090 (WP-806, REQ-SEC-015, Q-966): partner-scoped memberships. Expand only: a nullable
-- column, null for every existing membership (the whole tenant), and a check that only an
-- operator or viewer membership carries a scope. drizzle-kit output. Forward-only: fix forward in
-- a new migration.
ALTER TABLE "membership" ADD COLUMN "scope" jsonb;--> statement-breakpoint
ALTER TABLE "membership" ADD CONSTRAINT "membership_scope_role_check" CHECK ("membership"."scope" is null or "membership"."role" in ('operator', 'viewer'));
