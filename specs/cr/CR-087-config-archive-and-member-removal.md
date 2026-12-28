# CR-087: Archive and restore for configuration items, a where-used query, and member removal

Raised by: Planner (P8), from the P8 backlog entry 3 · Date: 2026-12-28 · Status: approved
Frozen contracts: `apps/api/schema.graphql` (archive, restore, usages, `includeArchived`, `removeMember`) and `packages/db/schema` (an `archived_at` column on nine tables). `packages/ports/src` does not change for archive: the snapshot already holds only active rows, and an archived row is simply not compiled (channel secret deletion is CR-088). `packages/grammar/schema`, `packages/mapping-sdk/index.d.ts` and `packages/tracking/src/keys.ts` do not change.
Blocks: WP-803 (member removal: section 3 only) and WP-822 (archive API and store); WP-823 builds on WP-822.
Spec refs: REQ-API-012 and REQ-API-013 (added by the P8 plan); section 7 configuration tables; section 13 REQ-API-004, REQ-API-008; section 15 role matrix; Q-074 (deletePartner refused while referenced); Q-071 (keys of a removed creator); #359 (last-admin rule); Q-964

## Problem
After a year a tenant has dozens of dead channels and experimental mappings in every list and picker,
and a departed employee can only be demoted. Today:

1. `deletePartner` and `revokeApiKey` are the only removals. Channels, routes, translation rules and
   partners have an `active` flag, but inactive means "configured but not running": an inactive
   item still shows in every list. Mappings, grammars, code lists, partner groups and envelope
   profiles have no flag at all.
2. Hard deletes would break trace pages, which name routes, channels and mapping versions for years.
3. `packages/db/src/repositories/members.ts` has `list`, `get` and `upsert`; there is no remove.

## Proposed changes

### 1. `packages/db/schema`
Add `archived_at timestamptz null` to `channel`, `route`, `translation_rule`, `partner`,
`partner_group`, `envelope_profile`, `grammar`, `mapping` and `code_list`. Null means not archived.
An expand-only migration (REQ-DB-005); no data changes. RLS policies are unchanged (the column is on
tenant tables that already have them).

### 2. `apps/api/schema.graphql`
```graphql
enum ConfigKind {
  CHANNEL ROUTE TRANSLATION_RULE PARTNER PARTNER_GROUP ENVELOPE_PROFILE GRAMMAR MAPPING CODE_LIST
}

type ConfigUsage {
  kind: ConfigKind!
  id: ID!
  code: String
  name: String
  "True when the referring item is itself archived; archived referrers never block."
  archived: Boolean!
}

type ArchivePayload {
  kind: ConfigKind!
  id: ID!
  archivedAt: DateTime
  "Code IN_USE with `usages` set when an active item refers to this one."
  errors: [UserError!]!
  usages: [ConfigUsage!]!
}

extend type Query {
  "Active and archived items that refer to the given item (where-used)."
  usages(kind: ConfigKind!, id: ID!): [ConfigUsage!]!
}

extend type Mutation {
  "Developer or Admin. Refused with IN_USE while an active item refers to it."
  archiveConfigItem(kind: ConfigKind!, id: ID!): ArchivePayload!
  "Developer or Admin. Refused with CONFLICT when a restored item would collide (code, or a translation-rule tie)."
  restoreConfigItem(kind: ConfigKind!, id: ID!): ArchivePayload!
  "Admin. Refused for the last admin. The user's API keys in this tenant stop working (Q-071)."
  removeMember(userId: ID!): DeletePayload!
}
```
Each archivable type gains `archivedAt: DateTime`. The list fields `channels`, `routes`,
`translationRules`, `partners`, `partnerGroups`, `grammars`, `mappings` and `codeLists` gain
`includeArchived: Boolean = false`, and `Partner.envelopeProfiles` the same.

### 3. Behaviour (section 13, REQ-API-012 and REQ-API-013 as added by the plan)
- Archive refuses while an active item refers to the target: a route leg naming a channel, a rule
  naming a mapping, a partner group, a partner or an envelope profile, a grammar extended by another
  or named by a mapping, a code list referenced from a mapping draft or published version (by code,
  the existing reference check).
- Archive of a channel, route, rule or partner also sets `active = false`; restore leaves it inactive.
- Archived items are left out of the snapshot compile (REQ-ARC-006) and of pickers.
- `deletePartner` keeps its behaviour (Q-074).
- Bundles: an export leaves archived items out; an import whose bundle names an archived item restores
  it (a diff line says so). The existing delete-as-deactivate of bundle import (Q-074) is unchanged.

## Options
- **A. Archive only (this CR).** Restorable, keeps traces whole, no secret deletion needed.
- **B. Archive plus hard delete of items no artifact names.** Needs a scan of the tracking store per
  item, which has no index by route, channel or mapping version, so it is slow or approximate.
- **C. Hard delete with tombstones for traces.** Changes trace resolution everywhere.

## Recommendation
Option A (Q-964).

## Frozen contracts
`apps/api/schema.graphql` and `packages/db/schema`, as above.

## Compatibility
Additive: new nullable column, new optional arguments with defaults that keep today's results (no item
is archived yet), new types and fields. graphql-inspector reports no breaking change.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A.
2. **Grammars.** `grammar.status` already has `retired`. Suggested: archive is separate from
   `retired` (a retired version stays visible in history; an archived grammar disappears from lists),
   and archiving a grammar archives every version of that message type for the tenant.
3. **Who archives.** Suggested: Developer and Admin, as for edits.
4. **Member removal and invitations.** Suggested: removing a member does not touch invitations (CR-089);
   an Admin revokes those separately.

## Decision
Approved by the spec owner on 2026-12-28: option A, through Q-964 (archive and restore only). The open points take the suggested answers above: archive is separate from `retired` and archives every version of the message type; Developers and Admins archive; removing a member does not touch invitations.
