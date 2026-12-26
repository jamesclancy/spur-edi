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
/**
 * The most one batch waits for its notifications, well below the indexer's 60-second function
 * timeout, so slow or blackholed hosts never fail or stall the indexer batch (CR-042, AC6).
 */
export const ALERT_DEADLINE_MS = 20_000;
/** The most notifications one batch runs at once; the others wait their turn (AC6). */
export const ALERT_MAX_IN_FLIGHT = 16;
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
  /** How long one batch waits for its notifications; default `ALERT_DEADLINE_MS`. */
  deadlineMs?: number;
  /** Notifications run at once in one batch; default `ALERT_MAX_IN_FLIGHT`. */
  maxInFlight?: number;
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
  // Q-856: the snapshot has no tenant slug, so the link names the tenant by id.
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
// Q-855: wiring it into the local in-process indexers is outside WP-713's packages.
export function createAlertEvaluator(deps: AlertDeps): AlertEvaluator {
  const deadlineMs = deps.deadlineMs ?? ALERT_DEADLINE_MS;
  const maxInFlight = deps.maxInFlight ?? ALERT_MAX_IN_FLIGHT;

  const failed = (rule: AlertRule, error: unknown, run: RuleRun) => {
    // A rule already reported as cut off is not reported again when its send ends later.
    if (run.cut) return;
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

  async function send(target: Target, n: AlertNotification, batch: Batch): Promise<void> {
    if (target.kind === 'email') {
      await deps.mailer.send({
        to: target.to,
        subject: `Spur alert: ${n.rule}`,
        text: emailText(n),
      });
      return;
    }
    // Never past the batch's deadline: the attempt gets at most the time that is left.
    const left = Math.floor(batch.deadlineAt - performance.now());
    const timeoutMs = Math.max(1, Math.min(ALERT_TIMEOUT_MS, left));
    const body = { text: alertText(n), spur: n };
    await deps.webhooks.postJson(target.url, body, timeoutMs, batch.signal);
  }

  /**
   * Notifies once per rule and window: the window is won with a conditional `putState` on the
   * version read (AC3), so of two indexers racing on it only one sends.
   */
  async function notify(
    config: CompiledConfig,
    rule: AlertRule,
    event: AlertEvent,
    run: RuleRun,
    batch: Batch,
  ): Promise<void> {
    const tenantId = config.tenantId;
    const now = deps.clock.now().getTime();
    const window = new Date(now - (now % ALERT_WINDOW_MS)).toISOString();
    const entry = await deps.tracking.getState(tenantId, ALERTS_STATE_NAMESPACE, rule.name);
    if (entry?.value === window) return;
    const target = await targetOf(config, rule);
    if (target === undefined) return;
    // A rule cut off by the deadline does nothing more: no throttle write, no send, no retry,
    // so the next batch in the window can still notify.
    if (run.cut) return;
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
    if (run.cut) return;
    try {
      await send(target, n, batch);
    } catch (first) {
      if (final(first) || run.cut) throw first;
      await send(target, n, batch);
    }
  }

  /** Starts every matching rule of one tenant at once; each failure is that rule's only. */
  async function evaluateTenant(
    tenantId: string,
    events: AlertEvent[],
    batch: Batch,
  ): Promise<void> {
    let config: CompiledConfig;
    try {
      config = await deps.config.current(tenantId);
    } catch (error) {
      if (isSpurError(error) && error.code === 'NOT_FOUND') return;
      deps.logger.error('alert.evaluation_failed', { tenantId, ...errorIdentity(error) });
      return;
    }
    if (config.tenantId !== tenantId) return;
    // CR-042 compatibility: a snapshot compiled before the change has no rules.
    for (const rule of config.alertRules ?? []) {
      const event = events.find((e) => ruleMatches(rule, e));
      if (event === undefined) continue;
      const run: RuleRun = { rule, settled: false, cut: false };
      batch.runs.push(run);
      batch.sends.push(
        batch
          .slot(run)
          .then((started) => (started ? notify(config, rule, event, run, batch) : undefined))
          .catch((error: unknown) => failed(rule, error, run))
          .finally(() => {
            run.settled = true;
            run.release?.();
          }),
      );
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
    if (byTenant.size === 0) return;
    const controller = new AbortController();
    const batch: Batch = {
      deadlineAt: performance.now() + deadlineMs,
      signal: controller.signal,
      runs: [],
      sends: [],
      slot: inFlightQueue(maxInFlight),
    };
    const all = (async () => {
      await Promise.all(
        [...byTenant].map(([tenantId, events]) => evaluateTenant(tenantId, events, batch)),
      );
      await Promise.all(batch.sends);
    })();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), deadlineMs);
    });
    // CR-042, AC6: the indexer batch never waits on a slow host beyond the deadline.
    const outcome = await Promise.race([all.then(() => 'done' as const), deadline]);
    clearTimeout(timer);
    if (outcome === 'done') return;
    // Ends the webhook requests still open; queued rules see `cut` and never start.
    controller.abort();
    for (const run of batch.runs) {
      if (run.settled) continue;
      deps.logger.warn('alert.delivery_failed', {
        rule: run.rule.name,
        code: 'CHANNEL_UNREACHABLE',
        reason: 'deadline',
      });
      run.cut = true;
      deps.metrics.emit('AlertDeliveryFailures', 1);
    }
  };
}

/** One rule's notification in one batch. */
interface RuleRun {
  rule: AlertRule;
  settled: boolean;
  /** Reported as cut off by the deadline. */
  cut: boolean;
  /** Frees the rule's in-flight slot. */
  release?: () => void;
}

interface Batch {
  /** `performance.now()` time after which the batch stops waiting. */
  deadlineAt: number;
  /** Aborted at the deadline. */
  signal: AbortSignal;
  runs: RuleRun[];
  sends: Promise<void>[];
  /** Waits for a free slot; false when the rule was cut off before it could start. */
  slot: (run: RuleRun) => Promise<boolean>;
}

/**
 * A fixed number of notifications at once (AC6): a rule waits for a slot, which it holds until
 * its notification settles. A rule cut off while waiting gives up its turn and never starts.
 */
function inFlightQueue(limit: number): (run: RuleRun) => Promise<boolean> {
  let active = 0;
  const waiting: (() => void)[] = [];
  // A freed slot passes straight to the next waiting rule, so no caller can overtake it.
  const release = () => {
    const next = waiting.shift();
    if (next === undefined) active -= 1;
    else next();
  };
  return async (run) => {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    if (run.cut) {
      // Cut off while waiting: never starts, and passes its slot on.
      release();
      return false;
    }
    // The slot is freed when the rule's notification settles.
    run.release = release;
    return true;
  };
}
