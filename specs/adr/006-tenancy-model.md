# ADR-006: Tenancy model

Status: Accepted (Gate G0, 2026-12-21)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G0
Spec refs: D-06; section 15 tenant isolation; REQ-SEC-001; REQ-DB-001

## Context
- Section 15: tenancy is enforced twice, in the application and in each store, through row-level security, tenant-prefixed keys or tenant-filtered queries.
- REQ-SEC-001: RLS on every tenant table; tenant id taken from the verified token and membership, never from client input alone; DynamoDB keys and OpenSearch queries carry the tenant id and are built only in the tracking and search packages; CI runs cross-tenant read and write tests for every repository and query path.
- REQ-DB-001: every configuration table carries `tenant_id` and RLS against `current_setting('app.tenant_id')`; the application role cannot bypass RLS.

## Decision
The section 20 default: multi-tenant from day one, with tenant keys plus RLS on configuration.

## Alternatives
- One deployment per customer. Not chosen as the default; the spec gives no reason.

## Consequences
- Every port method that reads or writes tenant data takes a `tenantId` (section 4 `TrackingStore`, `SearchIndex`, `ConfigSnapshots`).
- Tenant keys are built only in `packages/tracking` and the search package; `packages/tracking/src/keys.ts` is a frozen contract.
- Config snapshots and payloads are stored per tenant in S3 (section 4).
- Cross-tenant tests are required in CI for every repository and query path.
- No section 20 risk is specific to this decision.

## Revisit when
- Gate G0, if the gatekeeper changes D-06.
- The security review at G6 finds a tenant isolation gap that cannot be closed within the shared deployment.
