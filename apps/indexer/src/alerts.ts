import { destinationRefusalOf, type WebhookClient } from '@spur/channels';
import { type AlertRule, isSpurError, SpurError } from '@spur/domain';
import type {
  Artifact,
  Clock,
  CompiledConfig,
  ConfigSnapshots,
  Mailer,
  SecretStore,
  TrackingStore,
} from '@spur/ports';
import { errorIdentity, isIndexable, type TrackingChangeRecord } from '@spur/search';
import { decodeArtifact } from '@spur/tracking';

// Tenant alert rules (section 16 as CR-042 expands it): evaluated on the tracking changes the
// indexer already receives, at most one notification per rule per 15 minutes.

/** The state namespace of the throttle, beside the schedule sync's `sys.schedules`. */
export const ALERTS_STATE_NAMESPACE = 'sys.alerts';
/** CR-042 open point 3: one notification per rule per window. */
export const ALERT_WINDOW_MS = 15 * 60 * 1000;
/** CR-042: a 5-second timeout per attempt, and one retry. */
export const ALERT_TIMEOUT_MS = 5_000;
/** A throttle entry outlives its window, then expires (REQ-ST-001 TTL). */
const THROTTLE_TTL_SECONDS = 24 * 60 * 60;

/** An artifact that has just entered `error`, or whose `ackState` has just become `overdue`. */
export interface AlertEvent {
  kind: 'error' | 'overdue';
  artifact: Artifact;
}

export interface AlertDeps {
  config: Pick<ConfigSnapshots, 'current'>;
  tracking: Pick<TrackingStore, 'getState' | 'putState'>;
  secrets: Pick<SecretStore, 'get'>;
  mailer: Mailer;
  webhooks: Pick<WebhookClient, 'postJson'>;
  clock: Clock;
  metrics: { emit(name: 'AlertDeliveryFailures', value: number): void };
  logger: {
    warn(message: string, data?: Record<string, unknown>): void;
    error(message: string, data?: Record<string, unknown>): void;
  };
  /** The console's base URL, such as `https://console.example.com`. */
  consoleUrl: string;
}

/** Evaluates the alert rules for a batch of changes. It never rejects. */
export type AlertEvaluator = (records: readonly TrackingChangeRecord[]) => Promise<void>;

function decoded(image: TrackingChangeRecord['newImage']): Artifact | undefined {
  if (image === undefined) return undefined;
  try {
    return decodeArtifact(image);
  } catch {
    // The indexer reports unreadable images; alerts only skip them.
    return undefined;
  }
}

/** The alert events of one change: none for most, at most one of each kind. */
export function alertEventsOf(record: TrackingChangeRecord): AlertEvent[] {
  if (!isIndexable(record)) return [];
  const artifact = decoded(record.newImage);
  if (artifact === undefined) return [];
  const before = decoded(record.oldImage);
  const events: AlertEvent[] = [];
  if (artifact.status === 'error' && before?.status !== 'error') {
    events.push({ kind: 'error', artifact });
  }
  if (artifact.ackState === 'overdue' && before?.ackState !== 'overdue') {
    events.push({ kind: 'overdue', artifact });
  }
  return events;
}

const partnersOf = (a: Artifact): string[] =>
  [a.fromPartnerId, a.toPartnerId].filter((p): p is string => p !== undefined);

/** CR-042 open point 2: every condition the rule names must hold. */
export function ruleMatches(rule: AlertRule, event: AlertEvent): boolean {
  const { errorCodes, partnerIds, ackOverdue } = rule.on;
  if (errorCodes !== undefined) {
    const code = event.artifact.error?.code;
    if (event.kind !== 'error' || code === undefined) return false;
    if (!(errorCodes as readonly string[]).includes(code)) return false;
  }
  if (ackOverdue === true && event.kind !== 'overdue') return false;
  if (partnerIds !== undefined) {
    if (!partnersOf(event.artifact).some((p) => partnerIds.includes(p))) return false;
  }
  return true;
}

/** The notification of CR-042: never payload content, never the error message. */
export interface AlertNotification {
  rule: string;
  tenant: string;
  artifactId: string;
  errorCode: string | null;
  partnerId: string | null;
  at: string;
  consoleUrl: string;
}

export function notificationOf(
  rule: AlertRule,
  event: AlertEvent,
  consoleUrl: string,
): AlertNotification {
  const { artifact } = event;
  const errorCode =
    event.kind === 'error' ? (artifact.error?.code ?? null) : ('ACK_OVERDUE' as const);
  const partnerId =
    (artifact.direction === 'in' ? artifact.fromPartnerId : artifact.toPartnerId) ??
    partnersOf(artifact)[0] ??
    null;
  const query = new URLSearchParams();
  if (event.kind === 'error' && errorCode !== null) query.set('code', errorCode);
  if (partnerId !== null) query.set('partnerId', partnerId);
  // SPEC-Q-856: the snapshot has no tenant slug, so the link names the tenant by id.
  const base = consoleUrl.replace(/\/+$/, '');
  const link = `${base}/t/${encodeURIComponent(artifact.tenantId)}/errors?${query}`;
  return {
    rule: rule.name,
    tenant: artifact.tenantId,
    artifactId: artifact.id,
    errorCode,
    partnerId,
    at: artifact.updatedAt,
    consoleUrl: link,
  };
}

/** One line, for chat webhooks (CR-042 open point 6) and the email subject line's body. */
export function alertText(n: AlertNotification): string {
  const what = n.errorCode === 'ACK_OVERDUE' ? 'acknowledgement overdue' : `error ${n.errorCode}`;
  const partner = n.partnerId === null ? '' : `, partner ${n.partnerId}`;
  return `Spur alert "${n.rule}": artifact ${n.artifactId}, ${what}${partner}, at ${n.at}. ${n.consoleUrl}`;
}

function emailText(n: AlertNotification): string {
  return [
    `Rule: ${n.rule}`,
    `Artifact: ${n.artifactId}`,
    `Error code: ${n.errorCode ?? '-'}`,
    `Partner: ${n.partnerId ?? '-'}`,
    `Time: ${n.at}`,
    `Console: ${n.consoleUrl}`,
    '',
    'This message names the artifact only; open the console link to see it.',
  ].join('\n');
}

type Target = { kind: 'email'; to: string[] } | { kind: 'webhook'; url: string };

/** Errors that a second attempt cannot change. */
const final = (error: unknown) =>
  destinationRefusalOf(error) !== undefined ||
  (isSpurError(error) && error.code === 'CONFIG_INVALID');

/**
 * The tenant alert evaluator the indexer calls after each batch (CR-042, WP-713). The Streams
 * handler calls it in AWS; the in-process indexers of apps/worker and apps/api do not yet.
 */
// SPEC-Q-855: wiring it into the local in-process indexers is outside WP-713's packages.
export function createAlertEvaluator(deps: AlertDeps): AlertEvaluator {
  const failed = (rule: AlertRule, error: unknown) => {
    // REQ-CON-008: rule name and error code only, never the URL, recipients or payload.
    deps.logger.warn('alert.delivery_failed', { rule: rule.name, code: errorIdentity(error).code });
    deps.metrics.emit('AlertDeliveryFailures', 1);
  };

  /** The rule's destination, or undefined when it has none (Q-805: no URL means no webhook). */
  async function targetOf(config: CompiledConfig, rule: AlertRule): Promise<Target | undefined> {
    if (rule.notify.kind === 'email') return { kind: 'email', to: [...rule.notify.to] };
    const ref = rule.notify.urlSecretRef;
    if (ref === undefined) return undefined;
    // Q-806: a ref of another tenant is refused, whatever the snapshot says.
    if (!ref.startsWith(`alert/${config.tenantId}/`)) {
      throw new SpurError('CONFIG_INVALID', 'Alert secret ref names another tenant');
    }
    let value: Record<string, string>;
    try {
      value = await deps.secrets.get(ref);
    } catch (error) {
      if (isSpurError(error) && error.code === 'NOT_FOUND') return undefined;
      throw error;
    }
    const url = value.url;
    return url === undefined || url === '' ? undefined : { kind: 'webhook', url };
  }

  async function send(target: Target, n: AlertNotification): Promise<void> {
    if (target.kind === 'email') {
      await deps.mailer.send({
        to: target.to,
        subject: `Spur alert: ${n.rule}`,
        text: emailText(n),
      });
      return;
    }
    await deps.webhooks.postJson(target.url, { text: alertText(n), spur: n }, ALERT_TIMEOUT_MS);
  }

  /**
   * Notifies once per rule and window: the window is won with a conditional `putState` on the
   * version read (AC3), so of two indexers racing on it only one sends.
   */
  async function notify(config: CompiledConfig, rule: AlertRule, event: AlertEvent) {
    const tenantId = config.tenantId;
    const now = deps.clock.now().getTime();
    const window = new Date(now - (now % ALERT_WINDOW_MS)).toISOString();
    const entry = await deps.tracking.getState(tenantId, ALERTS_STATE_NAMESPACE, rule.name);
    if (entry?.value === window) return;
    let target: Target | undefined;
    try {
      target = await targetOf(config, rule);
    } catch (error) {
      failed(rule, error);
      return;
    }
    if (target === undefined) return;
    try {
      await deps.tracking.putState(
        tenantId,
        {
          namespace: ALERTS_STATE_NAMESPACE,
          key: rule.name,
          value: window,
          ttlSeconds: THROTTLE_TTL_SECONDS,
        },
        entry?.version ?? null,
      );
    } catch (error) {
      // AC3: another indexer won this window.
      if (isSpurError(error) && error.code === 'CONFLICT') return;
      throw error;
    }
    const n = notificationOf(rule, event, deps.consoleUrl);
    try {
      await send(target, n);
    } catch (first) {
      if (final(first)) return failed(rule, first);
      try {
        await send(target, n);
      } catch (second) {
        failed(rule, second);
      }
    }
  }

  async function evaluateTenant(tenantId: string, events: AlertEvent[]): Promise<void> {
    let config: CompiledConfig;
    try {
      config = await deps.config.current(tenantId);
    } catch (error) {
      if (isSpurError(error) && error.code === 'NOT_FOUND') return;
      throw error;
    }
    if (config.tenantId !== tenantId) return;
    // CR-042 compatibility: a snapshot compiled before the change has no rules.
    for (const rule of config.alertRules ?? []) {
      const event = events.find((e) => ruleMatches(rule, e));
      if (event !== undefined) await notify(config, rule, event);
    }
  }

  return async (records) => {
    const byTenant = new Map<string, AlertEvent[]>();
    for (const record of records) {
      for (const event of alertEventsOf(record)) {
        const list = byTenant.get(event.artifact.tenantId) ?? [];
        list.push(event);
        byTenant.set(event.artifact.tenantId, list);
      }
    }
    for (const [tenantId, events] of byTenant) {
      try {
        await evaluateTenant(tenantId, events);
      } catch (error) {
        deps.logger.error('alert.evaluation_failed', { tenantId, ...errorIdentity(error) });
      }
    }
  };
}
