import type {
  AlertRule,
  ChannelSettings,
  CodeListEntryValues,
  Direction,
  Editype,
  EnvelopeProfileSettings,
  GrammarBody,
  MergePolicy,
  PartnerAttributes,
  RouteSettings,
  UnknownPartnerPolicy,
} from '@spur/domain';

// Compiled, versioned configuration per tenant: everything the hot path reads (REQ-ARC-006,
// Q-006). Only active and published rows. Channels carry `secretRef`, never secret values.

export interface CompiledPartnerIdentifier {
  standard: string;
  qualifier: string;
  value: string;
}

export interface CompiledPartner {
  id: string;
  code: string;
  name: string;
  isSelf: boolean;
  ackSlaMinutes: number;
  attributes: PartnerAttributes;
  identifiers: CompiledPartnerIdentifier[];
  groupIds: string[];
}

export interface CompiledPartnerGroup {
  id: string;
  code: string;
  name: string;
  partnerIds: string[];
}

export interface CompiledChannel {
  id: string;
  code: string;
  name: string;
  direction: Direction;
  type: string;
  settings: ChannelSettings;
  secretRef?: string;
  scheduleCron?: string;
  timezone: string;
  filenameTemplate?: string;
  archive: boolean;
}

export interface CompiledInboundLeg {
  id: string;
  channelId: string;
  /** Absent means auto-detect (section 8 parse). */
  editype?: Editype;
  messageType?: string;
  fixedFromPartnerId?: string;
  fixedToPartnerId?: string;
  unknownPartnerPolicy: UnknownPartnerPolicy;
  seq: number;
}

export interface CompiledOutboundLeg {
  id: string;
  channelId: string;
  editype?: Editype;
  messageType?: string;
  toPartnerId?: string;
  toGroupId?: string;
  testIndicator?: boolean;
  envelopeProfileId?: string;
  mergePolicy: MergePolicy;
  seq: number;
}

export interface CompiledRoute {
  id: string;
  code: string;
  name: string;
  mode: 'translate' | 'passthrough';
  settings: RouteSettings;
  inbound: CompiledInboundLeg[];
  outbound: CompiledOutboundLeg[];
}

export interface CompiledTranslationRule {
  id: string;
  fromEditype: Editype;
  fromMessageType: string;
  alt: string;
  fromPartnerId?: string;
  fromGroupId?: string;
  toPartnerId?: string;
  toGroupId?: string;
  mappingId: string;
  /** Pinned version, or the latest published version (REQ-SCR-010). */
  mappingVersionId: string;
  priority: number;
}

export interface CompiledGrammar {
  id: string;
  /** Absent for shared packs. */
  tenantId?: string;
  editype: Editype;
  messageType: string;
  version: number;
  checksum: string;
  body: GrammarBody;
}

/** A published mapping version, ready for the ScriptRuntime. */
export interface CompiledMappingBundle {
  mappingId: string;
  mappingVersionId: string;
  code: string;
  version: number;
  fromEditype: Editype;
  fromMessageType: string;
  toEditype: Editype;
  toMessageType: string;
  compiledJs: string;
  sourceMap?: string;
  sdkVersion: string;
  sourceHash: string;
}

export interface CompiledCodeList {
  id: string;
  code: string;
  name: string;
  columns: string[];
  entries: Record<string, CodeListEntryValues>;
}

export interface CompiledEnvelopeProfile {
  id: string;
  partnerId?: string;
  editype: Editype;
  settings: EnvelopeProfileSettings;
}

export interface CompiledConfig {
  tenantId: string;
  version: number;
  checksum: string;
  builtAt: string;
  routes: CompiledRoute[];
  translationRules: CompiledTranslationRule[];
  grammars: CompiledGrammar[];
  mappingBundles: CompiledMappingBundle[];
  codeLists: CompiledCodeList[];
  envelopeProfiles: CompiledEnvelopeProfile[];
  partners: CompiledPartner[];
  partnerGroups: CompiledPartnerGroup[];
  channels: CompiledChannel[];
  /** Tenant alert rules (section 16); webhook rules carry `urlSecretRef`, never a URL. */
  alertRules: CompiledAlertRule[];
  /** Event webhook subscriptions (REQ-API-016); active ones only, secrets by ref. */
  webhooks: CompiledWebhook[];
}

export type CompiledAlertRule = AlertRule; // from @spur/domain

export interface CompiledWebhook {
  id: string;
  name: string;
  events: Array<'received' | 'translated' | 'sent' | 'acknowledged' | 'failed'>;
  partnerIds?: string[];
  messageTypes?: string[];
  includeTest: boolean;
  /** SecretStore ref holding `url` and the signing secrets. */
  secretRef: string;
}

export interface ConfigSnapshots {
  /** Missing snapshot: SpurError NOT_FOUND. */
  current(tenantId: string): Promise<CompiledConfig>; // cached by version in worker memory
  publish(tenantId: string, config: CompiledConfig): Promise<number>; // returns new version
}
