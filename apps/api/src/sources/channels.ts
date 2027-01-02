import {
  type ChannelRegistry,
  type ChannelTestResult,
  createChannelStateStore,
  DESTINATION_REFUSED_MESSAGE,
  type DestinationPolicy,
  testChannel,
  validateFilenameTemplate,
  validateSecretInput,
} from '@spur/channels';
import { type ChannelRow, type ChannelsRepository, type TenantTx, withTenant } from '@spur/db';
import { type CronScheduler, cronProblem, type Direction, isSpurError, newId } from '@spur/domain';
import {
  type BaseLogger,
  type ChannelRec,
  type ChannelsSource,
  type ChannelWrite,
  channelSecretAudit,
  defined,
  recordChangeAudit,
  type UserErrorShape,
  validate,
  withArchivedAt,
} from '@spur/graphql';
import type { CompiledChannel, SecretStore, TrackingStore } from '@spur/ports';
import {
  type ConfigArea,
  changeConfig,
  conflict,
  inOrder,
  noSuch,
  refuseIf,
  tenantOf,
} from './config-shared.ts';
import { channelDestinationIssues } from './destinations.ts';

export interface ChannelsDeps extends ConfigArea {
  channels: ChannelsRepository;
  registry: ChannelRegistry;
  secrets: SecretStore;
  egressAddresses: readonly string[];
  /** The policy the registry was built with (REQ-SEC-012); off when absent. */
  destinations?: DestinationPolicy;
  logger?: BaseLogger;
  /**
   * The Q-049 channel health entries, source of `lastSuccessAt` (CR-033), `consecutiveFailures`
   * and `lastErrorCode` (CR-065 decision point 2); none when absent.
   */
  tracking?: TrackingStore;
  /** The deployment's own buckets, refused for `s3` channels under `aws` (Q-704). */
  deploymentBuckets?: readonly string[];
  /**
   * Runs the connection test elsewhere: under `aws`, in the channel function (Q-725). The test
   * runs in this process through the registry when absent.
   */
  tester?: (channel: CompiledChannel) => Promise<ChannelTestResult>;
  /** What runs the poll schedules, which a channel's cron must suit; node-cron when absent. */
  cronScheduler?: CronScheduler;
}

/** Time zone of a channel that names none (SPEC-Q-268: the column is required). */
export const DEFAULT_TIMEZONE = 'UTC';

const toRec = ({ secretRef, ...row }: ChannelRow): ChannelRec => ({
  ...withArchivedAt(row),
  direction: row.direction as Direction,
  hasSecret: secretRef !== null,
  lastSuccessAt: null,
});

/** The channel as an adapter sees it in the snapshot. */
const toCompiled = (row: ChannelRow): CompiledChannel => ({
  id: row.id,
  code: row.code,
  name: row.name,
  direction: row.direction as Direction,
  type: row.type,
  settings: row.settings as CompiledChannel['settings'],
  timezone: row.timezone,
  archive: row.archive,
  ...(row.secretRef === null ? {} : { secretRef: row.secretRef }),
  ...(row.scheduleCron === null ? {} : { scheduleCron: row.scheduleCron }),
  ...(row.filenameTemplate === null ? {} : { filenameTemplate: row.filenameTemplate }),
});

const invalid = (field: string[], message: string): UserErrorShape => ({
  field,
  code: 'CONFIG_INVALID',
  message,
});

const isTimeZone = (value: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

/**
 * Checks a channel's type, settings, filename template (REQ-DB-004, REQ-CH-001) and schedule. A
 * schedule the store refuses would fail the sync of every schedule of the tenant, so it is
 * refused here, where the user sees it (WP-855). // SPEC-Q-1262
 */
export function channelInputErrors(
  registry: ChannelRegistry,
  input: Pick<
    ChannelWrite,
    'type' | 'direction' | 'settings' | 'filenameTemplate' | 'scheduleCron' | 'timezone'
  >,
  cronScheduler: CronScheduler = 'node-cron',
): UserErrorShape[] {
  const known = registry.types().find((t) => t.type === input.type);
  if (known === undefined) return [invalid(['input', 'type'], 'Unknown channel type')];
  if (!known.directions.includes(input.direction)) {
    return [
      invalid(['input', 'direction'], `The ${input.type} type has no ${input.direction} direction`),
    ];
  }
  const errors: UserErrorShape[] = [];
  const { settings } = registry.get(input.type, input.direction);
  const checked = validate(settings, input.settings, ['input', 'settings']);
  if (!checked.ok) errors.push(...checked.errors);
  if (input.filenameTemplate != null) {
    try {
      validateFilenameTemplate(input.filenameTemplate);
    } catch (error) {
      if (!isSpurError(error)) throw error;
      errors.push(invalid(['input', 'filenameTemplate'], error.message));
    }
  }
  if (input.scheduleCron != null) {
    const problem = cronProblem(input.scheduleCron, cronScheduler);
    if (problem !== undefined) {
      errors.push(invalid(['input', 'scheduleCron'], `Invalid cron expression: ${problem}`));
    }
  }
  if (input.timezone != null && !isTimeZone(input.timezone)) {
    errors.push(invalid(['input', 'timezone'], 'Must be an IANA time zone'));
  }
  return errors;
}

/** Checks a secret against the type's fields. Errors name fields, never values. */
export function secretInput(
  registry: ChannelRegistry,
  type: string,
  secret: Record<string, unknown>,
): { ok: Record<string, string> } | { errors: UserErrorShape[] } {
  try {
    return { ok: validateSecretInput(registry, type, secret) };
  } catch (error) {
    if (!isSpurError(error)) throw error;
    const details = (error.details ?? {}) as Partial<Record<string, string[]>>;
    const errors = [
      ...(details.unknown ?? []).map((f) => invalid(['secret', f], 'Not a secret of this type')),
      ...(details.invalid ?? []).map((f) => invalid(['secret', f], 'Must be a non-empty string')),
      ...(details.missing ?? []).map((f) => invalid(['secret', f], 'Required')),
    ];
    return { errors: errors.length > 0 ? errors : [invalid(['secret'], error.message)] };
  }
}

/**
 * Channels over Postgres for one request's tenant (WP-502). Every call runs in a `withTenant`
 * transaction (REQ-SEC-001); changes go through `changeConfig`. Secret values go only to the
 * SecretStore (REQ-CH-004).
 */
export function databaseChannelsSource(
  deps: ChannelsDeps,
  tenantId: string | null,
): ChannelsSource {
  const { channels: repo, registry, clock } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) =>
    withTenant(deps.db, tenantOf(tenantId), fn);
  const read = async (tx: TenantTx, id: string) => (await repo.getMany(tx, [id]))[0] ?? null;
  // CR-033, CR-065 decision point 2: the health fields come from the channel's Q-049 health
  // entry in the tracking store, read under the request's tenant only (REQ-SEC-001).
  const withHealth = async (rec: ChannelRec): Promise<ChannelRec> => {
    if (deps.tracking === undefined) return rec;
    const state = createChannelStateStore(deps.tracking, clock, tenantOf(tenantId));
    const health = await state.getHealth(rec.id);
    return {
      ...rec,
      lastSuccessAt: health.lastSuccessAt,
      consecutiveFailures: health.consecutiveFailures,
      lastErrorCode: health.lastErrorCode,
    };
  };
  const healthOf = <T extends ChannelRec | null>(recs: T[]) =>
    Promise.all(recs.map((r) => (r === null ? r : withHealth(r)))) as Promise<T[]>;

  return {
    getChannels: async (ids) =>
      healthOf(await inTenant(async (tx) => inOrder(ids, await repo.getMany(tx, ids), toRec))),
    list: async (direction) =>
      healthOf(await inTenant(async (tx) => (await repo.list(tx, direction)).map(toRec))),

    async upsert(input, record) {
      const errors = channelInputErrors(registry, input, deps.cronScheduler);
      if (errors.length > 0) return { errors };
      return changeConfig(deps, tenantId, async (tx, tenant) => {
        const { id, timezone, ...rest } = input;
        const existing = id === undefined ? null : await read(tx, id);
        if (id !== undefined && existing === null) refuseIf([noSuch(['input', 'id'], 'channel')]);
        if (await repo.codeTaken(tx, input.code, existing?.id ?? null)) {
          refuseIf([conflict(['input', 'code'], 'Another channel has this code')]);
        }
        const channelId = existing?.id ?? newId(clock);
        const {
          id: _,
          secretRef: __,
          ...fields
        } = {
          ...(existing ?? {
            id: channelId,
            secretRef: null,
            scheduleCron: null,
            filenameTemplate: null,
            archive: false,
            active: true,
          }),
          ...defined(rest),
          timezone:
            timezone ??
            (timezone === undefined ? existing?.timezone : undefined) ??
            DEFAULT_TIMEZONE,
        };
        // The schema of this direction: the per-type schema of a two-way type accepts either.
        const parser = {
          parse: (type: string, settings: unknown) =>
            registry.parseSettings(type, input.direction, settings),
        };
        if (existing === null) await repo.insert(tx, tenant, channelId, fields, parser);
        else await repo.update(tx, channelId, fields, parser);
        const saved = toRec((await read(tx, channelId)) as ChannelRow);
        await record(
          recordChangeAudit('upsertChannel', 'channel', existing && toRec(existing), saved),
          tx,
        );
        return saved;
      });
    },

    async setSecret(id, secret, record) {
      const channel = await inTenant((tx) => read(tx, id));
      if (channel === null) return null;
      const checked = secretInput(registry, channel.type, secret);
      if ('errors' in checked) return checked;
      const ref = `channel/${tenantOf(tenantId).toLowerCase()}/${channel.id}`;
      return changeConfig(
        deps,
        tenantId,
        async (tx) => {
          const current = await read(tx, id);
          if (current === null) refuseIf([noSuch(['channelId'], 'channel')]);
          const before = current as ChannelRow;
          if (before.type !== channel.type) {
            refuseIf([conflict(['channelId'], 'The channel type changed; set the secret again')]);
          }
          await repo.setSecretRef(tx, id, ref);
          await record(channelSecretAudit(channel.id, before.secretRef, ref), tx);
          return toRec({ ...before, secretRef: ref });
        },
        // Last, so a change that is refused or cannot be audited never replaces a stored secret.
        { field: ['channelId'], beforeCommit: () => deps.secrets.put(ref, checked.ok) },
      );
    },

    async test(id) {
      // The connection test runs outside the transaction: it can take seconds.
      const channel = await inTenant((tx) => read(tx, id));
      if (channel === null) return null;
      // A refused literal address in stored settings (saved before the policy, or seeded) gets
      // the connect-time answer, not the schema's CONFIG_INVALID, so every refused address
      // answers alike (REQ-CH-005 as amended, Q-465). Nothing connects. Stored `http://` stays
      // CONFIG_INVALID from the adapter, as Q-465 decided. // SPEC-Q-585
      const refused = channelDestinationIssues(
        deps.destinations,
        channel.type,
        channel.settings,
        deps.deploymentBuckets,
      );
      // A scheme issue wins, so stored `http://` stays CONFIG_INVALID whatever else is refused.
      const scheme = refused.some((issue) => issue.kind === 'scheme');
      if (!scheme && refused.some((issue) => issue.kind === 'address')) {
        deps.logger?.warn('channel.test', {
          channelId: channel.id,
          type: channel.type,
          ok: false,
          errorCode: 'CHANNEL_UNREACHABLE',
          latencyMs: null,
        });
        return {
          ok: false,
          latencyMs: null,
          errorCode: 'CHANNEL_UNREACHABLE',
          message: DESTINATION_REFUSED_MESSAGE,
        };
      }
      // Q-725: under `aws` the channel function connects, never this process.
      if (deps.tester !== undefined) return deps.tester(toCompiled(channel));
      return testChannel(toCompiled(channel), {
        registry,
        secrets: deps.secrets,
        clock,
        ...(deps.logger ? { logger: deps.logger } : {}),
      });
    },

    egressAddresses: () => deps.egressAddresses,
  };
}
