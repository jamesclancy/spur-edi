-- CR-087 (WP-822, REQ-API-012, Q-964): archive and restore of configuration items. Expand only:
-- a nullable `archived_at` on the nine archivable tables, null (not archived) for every existing
-- row. RLS policies are unchanged. drizzle-kit output. Forward-only: fix forward in a new migration.
ALTER TABLE "channel" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "code_list" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "envelope_profile" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "grammar" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mapping" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "partner" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "partner_group" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "route" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD COLUMN "archived_at" timestamp with time zone;