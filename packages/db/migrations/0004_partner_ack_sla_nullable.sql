-- CR-032: an empty acknowledgement deadline means the tenant default, then 24 hours.
-- partner has FORCE ROW LEVEL SECURITY, so the owner's UPDATE would see no rows; RLS is lifted
-- for the UPDATE only. The runner applies this file in one transaction.
ALTER TABLE partner ALTER COLUMN ack_sla_minutes DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE partner NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
UPDATE partner SET ack_sla_minutes = NULL WHERE ack_sla_minutes <= 0;
--> statement-breakpoint
ALTER TABLE partner FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE partner ADD CONSTRAINT partner_ack_sla_minutes_check CHECK (ack_sla_minutes > 0);
