import {
  defaultFieldResolver,
  type GraphQLFieldResolver,
  type GraphQLSchema,
  getNamedType,
  isObjectType,
} from 'graphql';
import type { SpurContext } from './builder.ts';
import { forbidden } from './errors.ts';
import { SCOPED_ACTION_MESSAGE, SCOPED_FIELD_MESSAGE } from './scope.ts';

// REQ-SEC-015, CR-090, Q-966 (WP-807): what a partner-scoped principal gets from each field.
// Every query and mutation field has a class here, and so has every object field a scoped
// principal can reach from the fields it may use. The schema walk in the tests fails on a field
// without one, so a new field cannot skip the scope unnoticed; `guardScopedFields` enforces the
// `forbidden` class, and treats a query or mutation field without a class as forbidden.

/**
 * - `filtered`: answers with the scoped set only, applied in the sources (`scope.ts`).
 * - `forbidden`: FORBIDDEN for a scoped principal, before the field's own resolver runs.
 * - `free`: holds no tenant data a scope limits (the caller's own identity and invitations).
 */
export type ScopeClass = 'filtered' | 'forbidden' | 'free';

/** The class `cls` for each schema coordinate of a whitespace-separated list. */
const classes = (cls: ScopeClass, coordinates: string): Record<string, ScopeClass> =>
  Object.fromEntries(
    coordinates
      .trim()
      .split(/\s+/)
      .map((c) => [c, cls]),
  );

/** Every query and mutation field, by schema coordinate. */
export const ROOT_SCOPE_CLASSES: Readonly<Record<string, ScopeClass>> = {
  // Partners in scope with their identifiers and envelope profiles (scopePartnersSource), and
  // artifacts and counts of in-scope partners (WP-806: scopeRunsSource, scopeStatsSource). A
  // resend goes through the file's own channel only; a chosen channel is refused (Q-1036).
  ...classes(
    'filtered',
    `Query.partners Query.partner Query.artifacts Query.artifact Query.trace Query.stats
     Mutation.retryArtifacts Mutation.reprocessArtifacts Mutation.resendArtifacts
     Mutation.discardArtifacts`,
  ),
  // The caller's own user, memberships and invitations.
  // CR-091: sign-in discovery answers anyone and holds no tenant data.
  ...classes(
    'free',
    'Query.me Query.invitationPreview Mutation.acceptInvitation Query.signInOptions',
  ),
  // Runs carry no partner (WP-806 follow-up, Q-1041); runRoute and submitInbound name
  // config a scoped member cannot read (Q-1036).
  ...classes('forbidden', 'Query.runs Query.run Mutation.runRoute Mutation.submitInbound'),
  // Config: every item but partners (REQ-SEC-015).
  ...classes(
    'forbidden',
    `Query.channels Query.egressAddresses Query.mappings Query.mapping Query.partnerGroups
     Query.routes Query.translationRules Query.resolveTranslation Query.grammars Query.grammar
     Query.codeLists Query.codeList Query.alertRules Query.webhookSubscriptions
     Query.webhookDeliveries Query.configBundles
     Mutation.upsertChannel Mutation.setChannelSecret Mutation.testChannel
     Mutation.saveMappingDraft Mutation.upsertMappingTestCase Mutation.testMapping
     Mutation.publishMapping Mutation.upsertPartner Mutation.deletePartner
     Mutation.upsertPartnerGroup Mutation.upsertEnvelopeProfile Mutation.upsertRoute
     Mutation.dryRunRoute Mutation.upsertTranslationRule Mutation.saveGrammarDraft
     Mutation.publishGrammar Mutation.parseSample Mutation.upsertCodeList
     Mutation.importCodeListCsv Mutation.exportConfig Mutation.previewConfigImport
     Mutation.applyConfigImport Mutation.setAlertRules Mutation.setAlertRuleWebhook
     Mutation.upsertWebhookSubscription Mutation.setWebhookUrl Mutation.rotateWebhookSecret
     Mutation.deleteWebhookSubscription Mutation.sendTestWebhook Query.usages
     Mutation.archiveConfigItem Mutation.restoreConfigItem`,
  ),
  // Every staged upload feeds a refused field (inbound, samples, test files, bundles), and
  // counters, audit and admin data. Q-1041.
  ...classes(
    'forbidden',
    `Mutation.createUpload Query.counters Mutation.resetCounter Query.auditEvents Query.members
     Query.apiKeys Query.invitations Mutation.setRole Mutation.setMemberScope
     Mutation.removeMember Mutation.createApiKey Mutation.revokeApiKey
     Mutation.setTenantMfaRequired Mutation.setTenantMcpPayloadAccess Mutation.inviteUser
     Mutation.resendInvitation Mutation.revokeInvitation Query.tenantIdentityProvider
     Mutation.setTenantIdentityProvider Mutation.setTenantIdentityProviderEnabled
     Mutation.removeTenantIdentityProvider Mutation.claimEmailDomain Mutation.verifyEmailDomain`,
  ),
};

/**
 * Every object field a scoped principal reaches from a query or mutation field it may use. The
 * walk stops at a forbidden one, so the fields below a refused route or mapping need no class.
 */
export const NESTED_SCOPE_CLASSES: Readonly<Record<string, ScopeClass>> = {
  // Config read from an artifact or a run, and counts of every artifact of the run, out-of-scope
  // ones included (WP-806 follow-up). Q-1041: FORBIDDEN, not null.
  ...classes(
    'forbidden',
    'Artifact.route Artifact.channel Artifact.mappingVersion Run.route Run.counts',
  ),
  // The partners area hides out-of-scope partners, groups and profiles (scopePartnersSource);
  // the runs area hides out-of-scope artifacts (WP-806). The run of an in-scope artifact or of
  // the caller's own action shows its id, trigger, status and times.
  ...classes(
    'filtered',
    `Artifact.fromPartner Artifact.toPartner Partner.identifiers Partner.groups
     Partner.envelopeProfiles PartnerGroup.members EnvelopeProfile.partner
     MembershipScope.partners MembershipScope.partnerGroups PartnerConnection.edges
     PartnerEdge.node Artifact.parents Artifact.children Artifact.events Artifact.error
     ArtifactConnection.edges ArtifactEdge.node Trace.root Trace.nodes Trace.edges Stats.totals
     Stats.series Stats.errorsByCode Artifact.run RunPayload.run`,
  ),
  // No tenant data a scope limits.
  ...classes(
    'free',
    `PartnerConnection.pageInfo ArtifactConnection.pageInfo RunPayload.errors BulkPayload.errors
     Me.user Me.memberships Membership.tenant Membership.user Membership.scope
     InvitationPayload.invitation InvitationPayload.membership InvitationPayload.errors
     Invitation.invitedBy Invitation.scope`,
  ),
};

const ROOTS = ['Query', 'Mutation'] as const;

/** The class of a coordinate; undefined when it has none. */
const classOf = (coordinate: string): ScopeClass | undefined =>
  ROOT_SCOPE_CLASSES[coordinate] ?? NESTED_SCOPE_CLASSES[coordinate];

/**
 * The fields of `schema` the tables do not classify: query and mutation fields, and object
 * fields reachable for a scoped principal (through fields that are not forbidden). Empty for
 * the served schema; the WP-807 schema walk asserts it.
 */
export function unclassifiedFields(schema: GraphQLSchema): string[] {
  const missing: string[] = [];
  const queue: string[] = [];
  for (const root of ROOTS) {
    const type = schema.getType(root);
    if (!isObjectType(type)) continue;
    for (const field of Object.values(type.getFields())) {
      const coordinate = `${root}.${field.name}`;
      const cls = ROOT_SCOPE_CLASSES[coordinate];
      if (cls === undefined) missing.push(coordinate);
      if (cls !== undefined && cls !== 'forbidden') queue.push(getNamedType(field.type).name);
    }
  }
  const seen = new Set<string>();
  while (queue.length > 0) {
    const name = queue.shift() as string;
    const type = schema.getType(name);
    if (!isObjectType(type) || seen.has(name)) continue;
    seen.add(name);
    for (const field of Object.values(type.getFields())) {
      const target = getNamedType(field.type);
      if (!isObjectType(target)) continue;
      const coordinate = `${name}.${field.name}`;
      const cls = NESTED_SCOPE_CLASSES[coordinate];
      if (cls === undefined) missing.push(coordinate);
      if (cls !== undefined && cls !== 'forbidden') queue.push(target.name);
    }
  }
  return missing;
}

/** Classified coordinates `schema` does not have: a rename must update the tables. */
export function staleScopeClasses(schema: GraphQLSchema): string[] {
  return [...Object.keys(ROOT_SCOPE_CLASSES), ...Object.keys(NESTED_SCOPE_CLASSES)].filter(
    (coordinate) => {
      const [typeName = '', fieldName = ''] = coordinate.split('.');
      const type = schema.getType(typeName);
      return !isObjectType(type) || type.getFields()[fieldName] === undefined;
    },
  );
}

/** Q-1036: the run actions keep the answer decided for them. */
const ACTION_FIELDS = new Set(['Mutation.runRoute', 'Mutation.submitInbound']);

function refuseWhenScoped(
  resolve: GraphQLFieldResolver<unknown, SpurContext>,
  message: string,
): GraphQLFieldResolver<unknown, SpurContext> {
  return (parent, args, ctx, info) => {
    if (ctx.principal.partnerScope !== undefined) throw forbidden(message);
    return resolve(parent, args, ctx, info);
  };
}

/**
 * Wraps every forbidden field of `schema`, and every query or mutation field without a class
 * (fail closed), so a scoped principal gets FORBIDDEN before the field's own resolver, role
 * check and argument validation run. Marks each field with `extensions.partnerScope`. Throws
 * when a classified field is missing, so a rename cannot leave a field unguarded.
 */
export function guardScopedFields(schema: GraphQLSchema): GraphQLSchema {
  const stale = staleScopeClasses(schema);
  if (stale.length > 0) throw new Error(`Scope classes name missing fields: ${stale.join(', ')}`);
  const guard = (typeName: string, fieldName: string, cls: ScopeClass) => {
    const type = schema.getType(typeName);
    const field = isObjectType(type) ? type.getFields()[fieldName] : undefined;
    if (field === undefined) return;
    field.extensions = { ...field.extensions, partnerScope: cls };
    if (cls !== 'forbidden') return;
    const resolve = (field.resolve ?? defaultFieldResolver) as GraphQLFieldResolver<
      unknown,
      SpurContext
    >;
    const coordinate = `${typeName}.${fieldName}`;
    const message = ACTION_FIELDS.has(coordinate) ? SCOPED_ACTION_MESSAGE : SCOPED_FIELD_MESSAGE;
    field.resolve = refuseWhenScoped(resolve, message) as typeof field.resolve;
  };
  for (const root of ROOTS) {
    const type = schema.getType(root);
    if (!isObjectType(type)) continue;
    for (const name of Object.keys(type.getFields())) {
      guard(root, name, classOf(`${root}.${name}`) ?? 'forbidden');
    }
  }
  for (const [coordinate, cls] of Object.entries(NESTED_SCOPE_CLASSES)) {
    const [typeName = '', fieldName = ''] = coordinate.split('.');
    guard(typeName, fieldName, cls);
  }
  return schema;
}
