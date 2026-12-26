-- Documents per tenant, partner and status for one day (WP-609, section 7 Analytics).
-- Set the day in both bounds. The changed_at range selects one day partition of the Iceberg
-- table (partitioned by tenant_id and day(changed_at)), so Athena reads only that day's files.
-- Rows are append-only change records: each document counts once, in its highest-version state
-- of the day, so a row delivered twice changes nothing.
WITH latest AS (
  SELECT
    tenant_id,
    artifact_id,
    max_by(from_partner_id, version) AS from_partner_id,
    max_by(to_partner_id, version) AS to_partner_id,
    max_by(status, version) AS status
  FROM artifacts
  WHERE changed_at >= TIMESTAMP '2026-12-01 00:00:00 UTC'
    AND changed_at < TIMESTAMP '2026-12-02 00:00:00 UTC'
    AND kind = 'document'
    AND change <> 'REMOVE'
  GROUP BY tenant_id, artifact_id
)
SELECT tenant_id, from_partner_id, to_partner_id, status, count(*) AS documents
FROM latest
GROUP BY tenant_id, from_partner_id, to_partner_id, status
ORDER BY tenant_id, documents DESC;
