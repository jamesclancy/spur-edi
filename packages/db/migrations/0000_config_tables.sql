CREATE TABLE "api_key" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"created_by" uuid NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app_user" (
	"id" uuid PRIMARY KEY NOT NULL,
	"oidc_subject" text NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "app_user_oidc_subject_key" UNIQUE("oidc_subject")
);
--> statement-breakpoint
CREATE TABLE "audit_event" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "channel" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"direction" text NOT NULL,
	"type" text NOT NULL,
	"settings" jsonb NOT NULL,
	"secret_ref" text,
	"schedule_cron" text,
	"timezone" text NOT NULL,
	"filename_template" text,
	"archive" boolean NOT NULL,
	"active" boolean NOT NULL,
	CONSTRAINT "channel_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "channel_direction_check" CHECK ("channel"."direction" in ('in', 'out'))
);
--> statement-breakpoint
CREATE TABLE "code_list" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"columns" text[] NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "code_list_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "code_list_entry" (
	"tenant_id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"key" text NOT NULL,
	"values" jsonb NOT NULL,
	CONSTRAINT "code_list_entry_list_id_key_key" UNIQUE("list_id","key")
);
--> statement-breakpoint
CREATE TABLE "config_bundle" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"manifest" jsonb NOT NULL,
	"blob_key" text NOT NULL,
	"source_env" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_snapshot" (
	"tenant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"blob_key" text NOT NULL,
	"checksum" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "config_snapshot_pkey" PRIMARY KEY("tenant_id","version")
);
--> statement-breakpoint
CREATE TABLE "envelope_profile" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"partner_id" uuid,
	"editype" text NOT NULL,
	"settings" jsonb NOT NULL,
	CONSTRAINT "envelope_profile_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "grammar" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid,
	"editype" text NOT NULL,
	"message_type" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"extends_id" uuid,
	"body" jsonb NOT NULL,
	"checksum" text NOT NULL,
	CONSTRAINT "grammar_tenant_id_editype_message_type_version_key" UNIQUE NULLS NOT DISTINCT("tenant_id","editype","message_type","version"),
	CONSTRAINT "grammar_status_check" CHECK ("grammar"."status" in ('draft', 'published', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "mapping" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"from_editype" text NOT NULL,
	"from_message_type" text NOT NULL,
	"to_editype" text NOT NULL,
	"to_message_type" text NOT NULL,
	"current_version_id" uuid,
	CONSTRAINT "mapping_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "mapping_test_case" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"mapping_id" uuid NOT NULL,
	"name" text NOT NULL,
	"input_blob_key" text NOT NULL,
	"ctx_fixture" jsonb NOT NULL,
	"expected_blob_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mapping_version" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"mapping_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"source" text NOT NULL,
	"compiled_js" text,
	"source_map" text,
	"sdk_version" text NOT NULL,
	"source_hash" text NOT NULL,
	"status" text NOT NULL,
	"notes" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mapping_version_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "mapping_version_status_check" CHECK ("mapping_version"."status" in ('draft', 'published'))
);
--> statement-breakpoint
CREATE TABLE "membership" (
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	CONSTRAINT "membership_pkey" PRIMARY KEY("tenant_id","user_id"),
	CONSTRAINT "membership_role_check" CHECK ("membership"."role" in ('admin', 'developer', 'operator', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "partner" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"is_self" boolean NOT NULL,
	"active" boolean NOT NULL,
	"ack_sla_minutes" integer NOT NULL,
	"attributes" jsonb NOT NULL,
	CONSTRAINT "partner_tenant_id_code_key" UNIQUE("tenant_id","code"),
	CONSTRAINT "partner_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "partner_group" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "partner_group_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "partner_group_member" (
	"tenant_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"partner_id" uuid NOT NULL,
	CONSTRAINT "partner_group_member_pkey" PRIMARY KEY("group_id","partner_id")
);
--> statement-breakpoint
CREATE TABLE "partner_identifier" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"partner_id" uuid NOT NULL,
	"standard" text NOT NULL,
	"qualifier" text NOT NULL,
	"value" text NOT NULL,
	CONSTRAINT "partner_identifier_tenant_id_standard_qualifier_value_key" UNIQUE("tenant_id","standard","qualifier","value")
);
--> statement-breakpoint
CREATE TABLE "route" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"mode" text NOT NULL,
	"active" boolean NOT NULL,
	"settings" jsonb NOT NULL,
	CONSTRAINT "route_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "route_mode_check" CHECK ("route"."mode" in ('translate', 'passthrough'))
);
--> statement-breakpoint
CREATE TABLE "route_inbound" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"route_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"editype" text NOT NULL,
	"message_type" text,
	"fixed_from_partner_id" uuid,
	"fixed_to_partner_id" uuid,
	"unknown_partner_policy" text NOT NULL,
	"seq" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "route_outbound" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"route_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"editype" text,
	"message_type" text,
	"to_partner_id" uuid,
	"to_group_id" uuid,
	"test_indicator" text,
	"envelope_profile_id" uuid,
	"merge_policy" jsonb NOT NULL,
	"seq" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"settings" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tenant_slug_key" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "translation_rule" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"from_editype" text NOT NULL,
	"from_message_type" text NOT NULL,
	"alt" text DEFAULT '' NOT NULL,
	"from_partner_id" uuid,
	"from_group_id" uuid,
	"to_partner_id" uuid,
	"to_group_id" uuid,
	"mapping_id" uuid NOT NULL,
	"pinned_version_id" uuid,
	"priority" integer DEFAULT 0 NOT NULL,
	"active" boolean NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_key" ADD CONSTRAINT "api_key_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel" ADD CONSTRAINT "channel_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_list" ADD CONSTRAINT "code_list_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_list_entry" ADD CONSTRAINT "code_list_entry_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_list_entry" ADD CONSTRAINT "code_list_entry_list_fk" FOREIGN KEY ("tenant_id","list_id") REFERENCES "public"."code_list"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_bundle" ADD CONSTRAINT "config_bundle_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_snapshot" ADD CONSTRAINT "config_snapshot_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "envelope_profile" ADD CONSTRAINT "envelope_profile_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "envelope_profile" ADD CONSTRAINT "envelope_profile_partner_fk" FOREIGN KEY ("tenant_id","partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grammar" ADD CONSTRAINT "grammar_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grammar" ADD CONSTRAINT "grammar_extends_id_grammar_id_fk" FOREIGN KEY ("extends_id") REFERENCES "public"."grammar"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping" ADD CONSTRAINT "mapping_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping" ADD CONSTRAINT "mapping_current_version_fk" FOREIGN KEY ("tenant_id","current_version_id") REFERENCES "public"."mapping_version"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping_test_case" ADD CONSTRAINT "mapping_test_case_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping_test_case" ADD CONSTRAINT "mapping_test_case_mapping_fk" FOREIGN KEY ("tenant_id","mapping_id") REFERENCES "public"."mapping"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping_version" ADD CONSTRAINT "mapping_version_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping_version" ADD CONSTRAINT "mapping_version_mapping_fk" FOREIGN KEY ("tenant_id","mapping_id") REFERENCES "public"."mapping"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership" ADD CONSTRAINT "membership_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership" ADD CONSTRAINT "membership_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner" ADD CONSTRAINT "partner_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_group" ADD CONSTRAINT "partner_group_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_group_member" ADD CONSTRAINT "partner_group_member_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_group_member" ADD CONSTRAINT "partner_group_member_group_fk" FOREIGN KEY ("tenant_id","group_id") REFERENCES "public"."partner_group"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_group_member" ADD CONSTRAINT "partner_group_member_partner_fk" FOREIGN KEY ("tenant_id","partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_identifier" ADD CONSTRAINT "partner_identifier_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_identifier" ADD CONSTRAINT "partner_identifier_partner_fk" FOREIGN KEY ("tenant_id","partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route" ADD CONSTRAINT "route_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_inbound" ADD CONSTRAINT "route_inbound_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_inbound" ADD CONSTRAINT "route_inbound_route_fk" FOREIGN KEY ("tenant_id","route_id") REFERENCES "public"."route"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_inbound" ADD CONSTRAINT "route_inbound_channel_fk" FOREIGN KEY ("tenant_id","channel_id") REFERENCES "public"."channel"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_inbound" ADD CONSTRAINT "route_inbound_fixed_from_partner_fk" FOREIGN KEY ("tenant_id","fixed_from_partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_inbound" ADD CONSTRAINT "route_inbound_fixed_to_partner_fk" FOREIGN KEY ("tenant_id","fixed_to_partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_outbound" ADD CONSTRAINT "route_outbound_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_outbound" ADD CONSTRAINT "route_outbound_route_fk" FOREIGN KEY ("tenant_id","route_id") REFERENCES "public"."route"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_outbound" ADD CONSTRAINT "route_outbound_channel_fk" FOREIGN KEY ("tenant_id","channel_id") REFERENCES "public"."channel"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_outbound" ADD CONSTRAINT "route_outbound_to_partner_fk" FOREIGN KEY ("tenant_id","to_partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_outbound" ADD CONSTRAINT "route_outbound_to_group_fk" FOREIGN KEY ("tenant_id","to_group_id") REFERENCES "public"."partner_group"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_outbound" ADD CONSTRAINT "route_outbound_envelope_profile_fk" FOREIGN KEY ("tenant_id","envelope_profile_id") REFERENCES "public"."envelope_profile"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD CONSTRAINT "translation_rule_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD CONSTRAINT "translation_rule_from_partner_fk" FOREIGN KEY ("tenant_id","from_partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD CONSTRAINT "translation_rule_from_group_fk" FOREIGN KEY ("tenant_id","from_group_id") REFERENCES "public"."partner_group"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD CONSTRAINT "translation_rule_to_partner_fk" FOREIGN KEY ("tenant_id","to_partner_id") REFERENCES "public"."partner"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD CONSTRAINT "translation_rule_to_group_fk" FOREIGN KEY ("tenant_id","to_group_id") REFERENCES "public"."partner_group"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD CONSTRAINT "translation_rule_mapping_fk" FOREIGN KEY ("tenant_id","mapping_id") REFERENCES "public"."mapping"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_rule" ADD CONSTRAINT "translation_rule_pinned_version_fk" FOREIGN KEY ("tenant_id","pinned_version_id") REFERENCES "public"."mapping_version"("tenant_id","id") ON DELETE no action ON UPDATE no action;