import { randomUUID } from 'node:crypto';
import { SystemClock } from '@spur/adapters-local';
import type { ChannelHealth, StubMdnMode } from '@spur/channels';
import {
  type Database,
  generateApiKeyFor,
  hashApiKey,
  insertValidated,
  SEED_IDS,
  type TenantTx,
  withTenant,
} from '@spur/db';
import { apiKey, membership, tenant } from '@spur/db/schema';
import type { Artifact, Clock } from '@spur/ports';
import { z } from 'zod';
import { bounded, endsOn, REQUEST_TIMEOUT_MS, sessionClosed, sleepUnless } from '../abort.ts';
import type { TenantCloser } from '../aws/cleanup.ts';
import {
  mergeTwinTokens,
  replaceTokens,
  runnerTwinTokens,
  type SecretField,
  settingsTokens,
  TokenError,
  type TwinTokens,
  type TwinValues,
  tokenValues,
} from '../bindings.ts';
import { APPLY, BIND, CHANNELS, PREVIEW, RUN, SECRET, UPLOAD } from '../documents.ts';
import { availableOnAws, PROXY_TYPES } from '../faults.ts';
import { isScenarioFolder, scenarioRoot } from '../format2.ts';
import { createScrubber } from '../report.ts';
import {
  type ArchiveCopy,
  type ArtifactView,
  type ChannelBinding,
  type ChannelHealthView,
  type EventView,
  type OutboundFile,
  type Role,
  type RunView,
  type ScenarioSetup,
  type Session,
  SetupError,
  type Target,
} from '../target.ts';
import {
  createApiClient,
  type Fetch,
  graphqlAnswer,
  type RequestBounds,
  refuseErrors,
  userErrors,
} from './api.ts';
import { scopedArchiveStore } from './archives.ts';
import { faultControl } from './fault-control.ts';
import { type FaultProxy, startFaultProxy } from './fault-proxy.ts';
import { spurMcpServer } from './mcp-server.ts';
import { resolveS3Keys } from './s3-keys.ts';
import { type ScenarioStack, type StackOpener, scenarioToken } from './stack.ts';
import {
  defaultTwinDrivers,
  type TwinChannel,
  type TwinDriver,
  type TwinDrivers,
  type TwinFolders,
  type TwinSecrets,
} from './twins/index.ts';
import { createWebhookTwin } from './twins/webhook.ts';

/**
 * An artifact as the worker reads it, or the API on the `aws` target (WP-608d): the fields the
 * runner matches, with its events when they were asked for (WP-314h).
 */
export type WorkerArtifact = Pick<
  Artifact,
  | 'id'
  | 'kind'
  | 'direction'
  | 'stage'
  | 'status'
  | 'ackState'
  | 'ackDueAt'
  | 'filename'
  | 'messageType'
  | 'businessRef'
  | 'controlRef'
  | 'channelId'
> & {
  error?: { code: string; tenantCode?: string | undefined } | undefined;
  events?: EventView[];
};

/** A run as the worker reads it: the route by its code (WP-314h). */
export type WorkerRun = RunView;

/** A running worker for one tenant: event sources and job consumers (WP-310). */
export interface TenantWorker {
  stop(): Promise<void>;
  /**
   * The tenant's artifacts, current as the tracking store holds them; with `events`, each with
   * its events (WP-314h).
   */
  artifacts(options?: { events?: boolean }): Promise<WorkerArtifact[]>;
  /** The tenant's runs, through the worker's tracking store (WP-314h). */
  runs?(): Promise<WorkerRun[]>;
  /** The health of each channel, through the worker's channel state store (WP-314h). */
  channelHealth?(channelIds: readonly string[]): Promise<Record<string, ChannelHealth>>;
  /** WP-314n: ends the worker at once, as a crash would, without waiting for jobs in flight. */
  kill?(): Promise<void>;
  /** WP-314n: the AS2 stub MDN modes by connector id (`mdn` faults). */
  setAs2Mdn?(modes: Readonly<Record<string, StubMdnMode>>): Promise<void>;
  /** Runs the 15-minute housekeeping pass now and waits for it (WP-314o). */
  housekeeping?(): Promise<void>;
  /** Sets how far the worker's clock is ahead of the system clock (WP-314o). */
  setClockOffset?(offsetMs: number): Promise<void>;
}

/**
 * The object store under the tenant's archive prefix (section 7, WP-314h): the local S3 server on
 * the compose stack, a blob folder on the memory runtime.
 */
export interface ArchiveStore {
  /** The keys of the objects directly under `prefix`, which ends in `/`. */
  list(prefix: string): Promise<string[]>;
  read(key: string): Promise<Uint8Array>;
}

/** `yyyy/mm/` of each month from `from` to `to`, in UTC (the archive key's month, section 7). */
export function monthsBetween(from: Date, to: Date): string[] {
  const out: string[] = [];
  let y = from.getUTCFullYear();
  let m = from.getUTCMonth();
  const endY = to.getUTCFullYear();
  const endM = to.getUTCMonth();
  while (y < endY || (y === endY && m <= endM)) {
    out.push(`${y}/${String(m + 1).padStart(2, '0')}/`);
    m++;
    if (m === 12) {
      m = 0;
      y++;
    }
  }
  return out;
}

export interface LocalTargetOptions {
  /**
   * Opens each scenario's own queues, API instance and worker (CR-037 section 4, WP-314k). Without
   * it, every scenario shares the API at `apiUrl` and the workers of `startWorker` (tests only).
   */
  openStack?: StackOpener;
  /** A shared API's GraphQL endpoint, used only without `openStack`. */
  apiUrl?: string;
  /** The database as spur_app: fresh tenants are created through it (dev seed rows). */
  db?: Database;
  /**
   * Starts the event sources and job consumers for a fresh tenant once its configuration is
   * applied. SPEC-Q-287 point 1: the `pnpm dev` worker starts its sources only for the tenants
   * it was started with, so the runner starts them for each scenario's tenant.
   */
  startWorker?(tenantId: string): Promise<TenantWorker>;
  fetch?: Fetch;
  /** Default the system clock. */
  clock?: Clock;
  /** Default `createScenarioTenant` on `db`; `settings` is the manifest's `tenant.settings`. */
  createTenant?: (name: string, settings: Record<string, unknown>) => Promise<ScenarioTenant>;
  /** How long an applied import may run. Default 60 s. */
  applyTimeoutMs?: number;
  /** WP-608j: the bound of each API request, its body included. Default 30 s. */
  requestTimeoutMs?: number;
  /** Twin drivers by channel type (WP-314b). Default `defaultTwinDrivers`. */
  twins?: TwinDrivers;
  /** Where the tenant's archive copies are (WP-314h). Without it `expect.archives` fails. */
  archives?: ArchiveStore;
  /** The target's kind (default `local`); the `aws` target builds on this one (WP-608d). */
  kind?: 'local' | 'aws';
  /**
   * Document text to persisted id (REQ-API-006): the runner's own operations are sent by id
   * only (WP-608d). Without it every operation is sent as text.
   */
  persisted?: ReadonlyMap<string, string>;
  /** Starts a fault proxy to a twin (WP-314n). Default `startFaultProxy`. */
  faultProxy?: (target: { host: string; port: number }) => Promise<FaultProxy>;
  /** What the target supplies for the CR-065 twin tokens, by channel type (WP-608f). */
  twinValues?: Readonly<Record<string, TwinValues>>;
  /**
   * Closes a scenario tenant down when its scenario ends, passed, failed, failed at setup or
   * interrupted (the `aws` target, WP-608f deliverable 5). The local target has none.
   */
  closeTenant?: (tenant: ScenarioTenant) => TenantCloser;
  /**
   * Base URL of the partner simulator whose event webhook receiver is the webhook twin (WP-837,
   * CR-093 section 2). Without it a scenario with `webhooks` cannot run.
   */
  webhookTwinUrl?: string;
  /** The `aws` rules for a resolved `{twin.accessKeyId}` (CR-065 Amendment 1); none on local. */
  checkS3AccessKeyId?: (accessKeyId: string) => string | undefined;
  /**
   * The command that starts the stdio MCP server for `mcp` steps (CR-093 section 5, WP-837b).
   * Default `apps/mcp`'s `spur-mcp` run by this Node.
   */
  mcpServer?: { command: string; args: readonly string[] };
}

const channelsSchema = z.object({
  channels: z.array(
    z.object({
      id: z.string(),
      code: z.string(),
      name: z.string().optional(),
      direction: z.string(),
      type: z.string(),
      settings: z.record(z.string(), z.unknown()),
    }),
  ),
});

/** A scenario's fresh tenant: its id, the admin key, and a key per role (CR-037 section 9). */
export interface ScenarioTenant {
  tenantId: string;
  key: string;
  /** API keys by role; `admin` is `key`. Without them operator actions fail (tests only). */
  keys?: Partial<Record<Role, string>>;
  /** The tenant's slug, for console paths (WP-314m). */
  slug?: string;
  /** Makes the key of a role that `keys` lacks, on first use (the `aws` target, WP-608d). */
  roleKey?(role: Exclude<Role, 'admin'>): Promise<string>;
}

/** The seeded users the runner acts as, by the role their membership of each tenant gets. */
const ROLE_USERS = {
  developer: SEED_IDS.users.developer,
  operator: SEED_IDS.users.operator,
  viewer: SEED_IDS.users.viewer,
} as const;

/**
 * Adds the seeded developer, operator and viewer users to a fresh tenant with their roles, and an
 * API key per role created by that user with that role's scope, so the key acts with that role
 * (`effectiveKeyRole`, section 15). Returns the keys by role.
 */
async function addRoleMembers(
  tx: TenantTx,
  tenantId: string,
): Promise<Record<keyof typeof ROLE_USERS, string>> {
  const keys = {} as Record<keyof typeof ROLE_USERS, string>;
  for (const [role, userId] of Object.entries(ROLE_USERS) as [keyof typeof ROLE_USERS, string][]) {
    const keyId = randomUUID();
    const key = generateApiKeyFor(keyId);
    await tx.insert(membership).values({ tenantId, userId, role });
    await tx.insert(apiKey).values({
      id: keyId,
      tenantId,
      name: `Holdout runner (${role})`,
      scopes: [role],
      createdBy: userId,
      keyHash: hashApiKey(key),
    });
    keys[role] = key;
  }
  return keys;
}

/**
 * Creates a tenant for one scenario with an admin API key, as the dev seed creates its tenants:
 * the tenant row, the seeded admin user's membership and a key, under row-level security.
 */
export async function createScenarioTenant(
  db: Database,
  name: string,
  clock: Clock,
  settings: Record<string, unknown> = {},
): Promise<ScenarioTenant> {
  const tenantId = randomUUID();
  const keyId = randomUUID();
  const key = generateApiKeyFor(keyId);
  const admin = SEED_IDS.users.admin;
  const slug = `holdout-${tenantId.slice(0, 8)}`;
  let roleKeys: Record<keyof typeof ROLE_USERS, string> | undefined;
  await withTenant(db, tenantId, async (tx) => {
    await insertValidated(tx, tenant, {
      id: tenantId,
      slug,
      name: `Holdout ${name}`.slice(0, 120),
      // WP-314g, CR-037 decision point 6: `tenant.settings`, checked with its schema at load and
      // again by insertValidated.
      settings,
      createdAt: clock.now(),
    });
    await tx.insert(membership).values({ tenantId, userId: admin, role: 'admin' });
    await tx.insert(apiKey).values({
      id: keyId,
      tenantId,
      name: 'Holdout runner',
      scopes: ['admin'],
      createdBy: admin,
      keyHash: hashApiKey(key),
    });
    // WP-314l: a member and a key per role, for `action` steps (CR-037 section 9).
    roleKeys = await addRoleMembers(tx, tenantId);
  });
  return { tenantId, key, keys: { admin: key, ...roleKeys }, slug };
}

/** A stack every scenario shares: one API, a worker per tenant, nothing to delete (tests). */
function sharedStack(options: LocalTargetOptions): StackOpener {
  const { apiUrl, startWorker } = options;
  if (apiUrl === undefined || startWorker === undefined) {
    throw new Error('createLocalTarget needs openStack, or apiUrl and startWorker');
  }
  return async () => {
    let worker: TenantWorker | undefined;
    return {
      apiUrl,
      apiBase: new URL(apiUrl).origin,
      startWorker: async (tenantId) => {
        const started = await startWorker(tenantId);
        let stopping: Promise<void> | undefined;
        worker = {
          ...started,
          stop: () => {
            stopping ??= started.stop();
            return stopping;
          },
        };
        return worker;
      },
      close: async () => worker?.stop(),
    };
  };
}

/**
 * The local target (`--target local`): per scenario a tenant, and its own queues, API instance
 * and worker (CR-037 section 4), stopped and deleted when its session closes.
 */
export function createLocalTarget(options: LocalTargetOptions): Target {
  const fetchFn = options.fetch ?? fetch;
  const clock = options.clock ?? new SystemClock();
  const kind = options.kind ?? 'local';
  const locations = locationClaims();
  const twinDrivers = options.twins ?? defaultTwinDrivers;
  const openStack = options.openStack ?? sharedStack(options);
  const twinValues = options.twinValues ?? {};
  const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  /** WP-608f deliverable 6: the run's secret values and keys, kept out of what is printed. */
  const scrubber = createScrubber();
  /** Open sessions and sessions being set up, closed by `close` (the `aws` clean-up on Ctrl-C). */
  const sessions = new Set<Session>();
  const settingUp = new Set<Promise<unknown>>();
  /** Stacks not closed yet, for `close` after an interrupt (WP-314k AC4). */
  const live = new Set<ScenarioStack>();
  /** Stacks still opening: `close` waits for them, then closes them too (WP-314k AC4). */
  const opening = new Set<Promise<unknown>>();
  /** Set by `close`: no stack opens after it, so a Ctrl-C leaves no queues behind. */
  let closed = false;
  /** Aborted by `close`: drivers waiting in `setup` give up (WP-608h). */
  const interrupt = new AbortController();
  const refuseClosed = (): SetupError =>
    new SetupError('the run was interrupted before the scenario started');
  return {
    kind,
    profile: {
      kind,
      twins: twinDrivers,
      values: twinValues,
      ...(options.webhookTwinUrl === undefined ? {} : { webhooks: true }),
    },
    scrub: (text) => scrubber.scrub(text),
    async open(setup: ScenarioSetup): Promise<Session> {
      if (closed) throw refuseClosed();
      const token = scenarioToken(setup.name);
      const pending = openStack(token).then((s) => {
        live.add(s);
        return s;
      });
      const tracked = pending.then(
        () => {},
        () => {},
      );
      opening.add(tracked);
      void tracked.finally(() => opening.delete(tracked));
      let stack: ScenarioStack;
      try {
        stack = await pending;
      } catch {
        throw new SetupError('starting the API and queues of the scenario failed');
      }
      const closeStack = async () => {
        await stack.close();
        live.delete(stack);
      };
      if (closed) {
        // `close` ran while this stack was opening: it closes the stack too (closing twice is safe).
        await closeStack().catch(() => {});
        throw refuseClosed();
      }
      // WP-314n: the session's fault proxies, closed with it or when its setup fails.
      const proxies = new Map<string, FaultProxy>();
      const holder: { closeDown?: () => Promise<string[]> } = {};
      const flow = (async () => {
        try {
          return await openSession(setup, stack, closeStack, token, proxies, holder);
        } catch (error) {
          for (const proxy of proxies.values()) await proxy.close().catch(() => {});
          await closeStack().catch(() => {});
          // WP-608f: a tenant that exists is closed down when its setup fails, too.
          const cleanup = await holder.closeDown?.().catch(() => undefined);
          if (error instanceof Error && cleanup !== undefined && cleanup.length > 0) {
            Object.assign(error, { cleanup });
          }
          throw error;
        }
      })();
      if (options.closeTenant !== undefined) {
        // Held until the setup and any clean-up after it end, so Ctrl-C waits for them.
        const tracked = flow.catch(() => {});
        settingUp.add(tracked);
        void tracked.finally(() => settingUp.delete(tracked));
      }
      return flow;
    },
    async close() {
      closed = true;
      // WP-608h: a setup waiting for an open session's agreement fails now, or it and the
      // `settingUp` wait below would wait for each other.
      interrupt.abort();
      // A stack that is opening joins `live` before its entry in `opening` settles.
      await Promise.all([...opening]);
      // WP-608f: Ctrl-C on `aws` closes every scenario tenant down, also one still setting up.
      await Promise.all([...settingUp]);
      await Promise.all([...sessions].map((session) => session.close().catch(() => {})));
      await Promise.all([...live].map((s) => s.close().catch(() => {})));
      live.clear();
    },
  };

  async function openSession(
    setup: ScenarioSetup,
    stack: ScenarioStack,
    closeStack: () => Promise<void>,
    token: string,
    proxies: Map<string, FaultProxy>,
    holder: { closeDown?: () => Promise<string[]> },
  ): Promise<Session> {
    // CR-065 Amendment 1: the s3 twin keys, before the tenant and after the bucket rule.
    const s3Keys = await resolveS3Keys(setup, token, {
      kind,
      twins: twinDrivers,
      values: twinValues,
      register: (value) => scrubber.add(value),
      checkAccessKeyId: options.checkS3AccessKeyId,
    });
    let created: ScenarioTenant;
    try {
      const db = options.db;
      const create =
        options.createTenant ??
        (db === undefined
          ? undefined
          : (n: string, settings: Record<string, unknown>) =>
              createScenarioTenant(db, n, clock, settings));
      if (create === undefined) throw new Error('no database');
      created = await create(setup.name, setup.tenantSettings ?? {});
    } catch (error) {
      throw new SetupError(
        error instanceof SetupError
          ? `creating the scenario tenant failed: ${error.message}`
          : 'creating the scenario tenant failed',
      );
    }
    const { tenantId } = created;
    // Twins of every channel the manifest names and every outbound channel (WP-314b).
    const drivers = new Map<string, TwinDriver>();
    const driverFor = (type: string): TwinDriver | undefined => {
      let driver = drivers.get(type);
      const factory = twinDrivers[type];
      if (driver === undefined && factory !== undefined) {
        driver = factory({
          scenario: token,
          tenantId,
          apiBase: stack.apiBase,
          signal: interrupt.signal,
        });
        drivers.set(type, driver);
      }
      return driver;
    };
    const closeDrivers = async (): Promise<void> => {
      for (const driver of drivers.values()) await driver.close().catch(() => {});
    };
    /** WP-608h: what the drivers' `setup` made (the `as2` agreements), removed with the tenant. */
    const releaseDrivers = async (): Promise<string[]> => {
      const left: string[] = [];
      for (const driver of drivers.values()) {
        left.push(...((await driver.release?.().catch(() => ['twin clean-up incomplete'])) ?? []));
      }
      return left;
    };
    scrubber.add(created.key);
    for (const key of Object.values(created.keys ?? {})) scrubber.add(key);
    for (const fields of Object.values(setup.secrets))
      for (const v of Object.values(fields)) scrubber.add(v);
    // WP-608f deliverable 5: channels first, then the twins (`between`), then the keys.
    const closer = options.closeTenant?.(created);
    let closedDown: Promise<string[]> | undefined;
    const closeDown = (between: () => Promise<string[]> = releaseDrivers): Promise<string[]> => {
      closedDown ??= (async () => {
        const left = (await closer?.channels()) ?? [];
        const twins = await between();
        return [...left, ...twins, ...((await closer?.keys()) ?? [])];
      })();
      return closedDown;
    };
    // WP-608h: also without a tenant closer, what the drivers made goes when the setup fails.
    holder.closeDown = () => closeDown();
    const openedAt = clock.now();
    // WP-608j: setup requests end on the interrupt; the session's own reads on its close.
    const setupBounds: RequestBounds = { timeoutMs, signal: interrupt.signal };
    const api = createApiClient(stack.apiUrl, created.key, fetchFn, options.persisted, setupBounds);
    const applyMs = options.applyTimeoutMs ?? 60_000;
    await applyBundle(api, setup.bundle, fetchFn, clock, applyMs, setupBounds);

    const { channels: rows } = await api.request(CHANNELS, {}, channelsSchema);
    const channels = new Map<string, TwinChannel>();
    const rowOf = new Map(rows.map((row) => [row.code, row]));
    for (const row of rows) {
      channels.set(row.code, {
        id: row.id,
        code: row.code,
        direction: row.direction.toLowerCase() === 'in' ? 'in' : 'out',
        type: row.type,
        settings: row.settings,
      });
    }
    /** The twin tokens of a channel for the product and for the runner (CR-065, Q-881). */
    const tokensOf = (channel: TwinChannel, resolved?: Partial<Record<SecretField, string>>) => {
      const values = twinValues[channel.type];
      const base = driverFor(channel.type)?.tokens?.(channel) ?? settingsTokens(channel.settings);
      const product = mergeTwinTokens(base, values, resolved);
      return { product, runner: runnerTwinTokens(product, values) };
    };
    // CR-065 section 1: `{twin.password}` (and a mail `{twin.user}`) in `secrets`, per channel;
    // Amendment 1: the s3 keys resolved before the tenant.
    const secrets: Record<string, Record<string, string>> = {};
    const resolveSecrets = async (): Promise<void> => {
      for (const [code, fields] of Object.entries(setup.secrets)) {
        const channel = channels.get(code);
        if (channel === undefined || !Object.values(fields).some((v) => v.startsWith('{twin.'))) {
          secrets[code] = fields;
          continue;
        }
        const resolved: Partial<Record<SecretField, string>> = { ...s3Keys.get(code) };
        if (Object.values(fields).includes('{twin.password}')) {
          const password = await twinValues[channel.type]?.password?.resolve(setup.root ?? '');
          if (password !== undefined) {
            scrubber.add(password);
            resolved.password = password;
          }
        }
        const values = tokenValues(token, tokensOf(channel, resolved).product);
        try {
          secrets[code] = replaceTokens(fields, values);
        } catch (error) {
          if (error instanceof TokenError)
            throw new SetupError(`channel ${code}: ${error.message}`);
          throw error;
        }
      }
    };

    let bound: Map<string, BoundPrepare>;
    try {
      // WP-608h: what the named channels' twins make before the bindings (the `as2` agreement).
      const named = new Map<string, TwinChannel[]>();
      for (const code of setup.channels) {
        const channel = channels.get(code);
        if (channel !== undefined)
          named.set(channel.type, [...(named.get(channel.type) ?? []), channel]);
      }
      for (const [type, list] of named) await driverFor(type)?.setup?.(list);
      await resolveSecrets();
      // WP-314n: a proxy before each faulted channel of a proxied type, to the twin the bundle names.
      for (const code of setup.faultChannels ?? []) {
        const channel = channels.get(code);
        if (channel === undefined || !PROXY_TYPES.includes(channel.type)) continue;
        const twin = driverFor(channel.type)?.tokens?.(channel) ?? {};
        if (twin.host === undefined || twin.port === undefined) {
          throw new SetupError(
            `channel ${code}: the ${channel.type} twin has no host and port to proxy`,
          );
        }
        const start = options.faultProxy ?? startFaultProxy;
        proxies.set(
          code,
          await start({ host: twin.host, port: twin.port }).catch(() => {
            throw new SetupError(`channel ${code}: starting the fault proxy failed`);
          }),
        );
      }
      bound = await bindChannels(
        api,
        setup.bindings ?? {},
        channels,
        rowOf,
        tokensOf,
        token,
        proxies,
      );
    } catch (error) {
      await closeDrivers();
      throw error;
    }
    for (const [code, secret] of Object.entries(secrets)) {
      const channel = channels.get(code);
      if (channel === undefined) throw new SetupError(`the bundle has no channel ${code}`);
      const { setChannelSecret } = await api.request(
        SECRET,
        { id: channel.id, secret },
        z.object({ setChannelSecret: z.object({ errors: userErrors }) }),
      );
      refuseErrors(`setChannelSecret for channel ${code}`, setChannelSecret.errors);
    }

    const twins = new Map<string, Twin>();
    const twinOf = (code: string): Twin => {
      const twin = twins.get(code);
      if (twin === undefined) throw new SetupError(`channel ${code} has no twin`);
      return twin;
    };
    for (const channel of channels.values()) {
      const named = setup.channels.includes(channel.code);
      if (!named && channel.direction !== 'out') continue;
      const driver = driverFor(channel.type);
      if (driver === undefined) {
        if (named) {
          // SPEC-Q-287 point 2: types without a driver yet (WP-314c to WP-314e).
          throw new SetupError(
            `channel ${channel.code}: the ${kind} target has no twin for type ${channel.type} yet`,
          );
        }
        continue;
      }
      const secret = secrets[channel.code];
      // SPEC-Q-395 point 2: an outbound channel the manifest does not name, and whose twin needs
      // a secret it does not give, is not read: the stack could not deliver to it either.
      if (!named && driver.needsSecret && secret === undefined) continue;
      let key: string;
      try {
        key = driver.claimKey(channel, secret ?? {});
      } catch (error) {
        if (!named) continue;
        throw error;
      }
      twins.set(channel.code, {
        channel,
        driver,
        secrets: secret ?? {},
        key,
        // SPEC-Q-546: inbound only; an outbound twin is prepared and cleaned, since a route may
        // deliver to it.
        observeOnly:
          channel.direction === 'in' && setup.observeOnly?.includes(channel.code) === true,
      });
    }
    for (const code of setup.channels) {
      if (!channels.has(code)) {
        await closeDrivers();
        throw new SetupError(`the bundle has no channel ${code}`);
      }
    }

    // WP-314g: prepared folders, each on its channel's twin, moved there by the driver.
    const folders: { twin: Twin; folder: string; at: TwinChannel; key: string }[] = [];
    try {
      /** WP-717 (review of #288): the `{scenario}` folder each twin location is prepared by. */
      const roots = new Map<string, string>();
      for (const [code, prepare] of bound) {
        const twin = twinOf(code);
        const { folders: support } = twin.driver;
        if (prepare.folders.length > 0 && support === undefined) {
          throw new SetupError(`channel ${code}: the ${twin.channel.type} twin has no folders`);
        }
        for (const folder of prepare.folders) {
          const at = (support as TwinFolders).at(twin.channel, folder);
          folders.push({ twin, folder, at, key: twin.driver.claimKey(at, twin.secrets) });
          // Two channels whose folders share a `{scenario}` folder on one twin would each make
          // it: refused here, before anything is made, naming both channels.
          const root = scenarioRoot(folder, token);
          const rootKey = twin.driver.claimKey(
            (support as TwinFolders).at(twin.channel, root),
            twin.secrets,
          );
          const other = roots.get(rootKey);
          if (other !== undefined && other !== code) {
            throw new SetupError(
              `channels ${other} and ${code} both prepare the folder ${root.replaceAll(token, '{scenario}')}`,
            );
          }
          roots.set(rootKey, code);
        }
      }
    } catch (error) {
      await closeDrivers();
      throw error;
    }
    /** The prepared folders this session made: the only ones it ever removes (review of #286). */
    const madeFolders: typeof folders = [];
    const removeFolders = async (): Promise<void> => {
      for (const { twin, folder } of madeFolders.splice(0).reverse()) {
        await twin.driver.folders?.remove(twin.channel, twin.secrets, folder).catch(() => {});
      }
    };

    // SPEC-Q-287 point 2: scenarios that apply the same bundle share its twin locations, so a
    // scenario waits until no open session holds one of them. Otherwise a parallel scenario's
    // worker could take this one's drop, or its output could satisfy this one's expectations.
    // WP-314g: the keys come from the bound settings, and prepared folders are held too, so
    // locations bound with `{scenario}` never wait for another scenario.
    let release: () => void;
    try {
      // WP-608j: a claim held by an open session gives up on the interrupt (no deadlock).
      release = await locations.claim(
        [...new Set([...[...twins.values()].map((t) => t.key), ...folders.map((f) => f.key)])],
        interrupt.signal,
      );
    } catch (error) {
      await closeDrivers();
      throw error;
    }
    /** WP-608j: aborted first thing in `close()`, and when the target closes. */
    const closing = new AbortController();
    const signal = AbortSignal.any([closing.signal, interrupt.signal]);
    let worker: TenantWorker;
    /** Twins a prepared file went into: cleaned when the setup fails after it. */
    const placed = new Set<Twin>();
    try {
      for (const prepared of folders) {
        const { twin, folder } = prepared;
        const support = twin.driver.folders as TwinFolders;
        // Review of #288: the `{scenario}` folder first, so the one `mkdir -p` makes is removed too.
        const root = scenarioRoot(folder, token);
        const steps =
          root === folder
            ? [prepared]
            : [{ ...prepared, folder: root, at: support.at(twin.channel, root) }, prepared];
        for (const step of steps) {
          // Made by this session already (the same twin and folder, checked absent then).
          if (madeFolders.some((c) => c.twin === twin && c.folder === step.folder)) continue;
          // Every other folder that is there already is not the scenario's: refused, never removed.
          const there = await guard(twin, 'check a prepared folder', () =>
            support.exists(twin.channel, twin.secrets, step.folder),
          );
          if (there)
            throw new SetupError(`channel ${twin.channel.code}: a prepared folder already exists`);
          madeFolders.push(step);
          await guard(twin, 'prepare a folder', () => twin.driver.prepare(step.at, twin.secrets));
        }
      }
      for (const twin of twins.values()) {
        if (twin.observeOnly) continue;
        await guard(twin, 'prepare the location', () =>
          twin.driver.prepare(twin.channel, twin.secrets),
        );
      }
      for (const [code, prepare] of bound) {
        const twin = twinOf(code);
        for (const file of prepare.files) {
          const at =
            file.folder === undefined
              ? twin.channel
              : (twin.driver.folders as TwinFolders).at(twin.channel, file.folder);
          placed.add(twin);
          await guard(twin, 'place a prepared file', () =>
            twin.driver.drop(at, twin.secrets, file.name, file.bytes),
          );
        }
      }
      worker = await stack.startWorker(tenantId, { signal }).catch(() => {
        throw new SetupError('starting the worker for the scenario tenant failed');
      });
    } catch (error) {
      for (const twin of placed)
        await twin.driver.clean(twin.channel, twin.secrets).catch(() => {});
      await removeFolders();
      await closeDrivers();
      release();
      throw error;
    }
    const faults = faultControl({
      stack,
      channels,
      proxies,
      statusFaultOf: (code) => twins.get(code)?.driver.statusFault,
    });
    const advanceClock = stack.advanceClock?.bind(stack);
    /** How far `clock` steps moved the scenario's clock: archive keys carry its month (WP-541). */
    let advancedMs = 0;
    const housekeeping = stack.housekeeping?.bind(stack);
    let sessionClosing: Promise<{ cleanup: string[] } | undefined> | undefined;
    const keyOf = async (role: Role): Promise<string> => {
      const key =
        role === 'admin' ? created.key : (created.keys?.[role] ?? (await created.roleKey?.(role)));
      if (key === undefined) throw new SetupError(`the scenario tenant has no ${role} key`);
      scrubber.add(key);
      return key;
    };
    const session: Session = {
      tenantId,
      apiBase: stack.apiBase,
      signal,
      ...(created.slug === undefined ? {} : { tenantSlug: created.slug }),
      // WP-837: the scenario's own paths on the webhook twin (CR-093 section 2).
      ...(options.webhookTwinUrl === undefined
        ? {}
        : {
            webhooks: createWebhookTwin({
              twinUrl: options.webhookTwinUrl,
              scenario: token,
              fetch: fetchFn,
              bounds: { timeoutMs },
            }),
          }),
      // WP-837: REQ-API-015 on the scenario's API, the tenant named by slug (or id).
      async sync(role, endpoint, query, body) {
        const key = await keyOf(role);
        const tenant = encodeURIComponent(created.slug ?? tenantId);
        const url = `${new URL(stack.apiUrl).origin}/sync/${tenant}/${endpoint}?${new URLSearchParams(query)}`;
        const what = `the ${endpoint} call`;
        return bounded(
          what,
          { timeoutMs, signal: signal.aborted ? undefined : signal },
          async (s) => {
            let response: Response;
            try {
              response = await fetchFn(url, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${key}`,
                  'content-type': 'application/octet-stream',
                },
                body: body as Uint8Array<ArrayBuffer>,
                signal: s,
              });
            } catch {
              throw new SetupError(`the API did not answer ${what}`);
            }
            return { status: response.status, body: await response.json().catch(() => undefined) };
          },
        );
      },
      // WP-837b: the stdio MCP server, pointed at the scenario's API with one scenario key.
      mcpStdio(key) {
        scrubber.add(key);
        const server = options.mcpServer ?? spurMcpServer();
        return {
          command: server.command,
          args: server.args,
          env: { SPUR_API_URL: stack.apiUrl, SPUR_API_KEY: key },
        };
      },
      async graphql(role, query, variables) {
        const key = await keyOf(role);
        return graphqlAnswer(stack.apiUrl, key, query, variables, fetchFn, options.persisted, {
          timeoutMs,
          // Started after the close: bounded by the timeout only, as a call before it was.
          signal: signal.aborted ? undefined : signal,
        });
      },
      outboundChannels: [...channels.values()]
        .filter((c) => c.direction === 'out' && twins.has(c.code))
        .map((c) => c.code)
        .sort(),
      async drop(code, name, bytes) {
        const twin = twinOf(code);
        await guard(twin, 'drop a file', () =>
          twin.driver.drop(twin.channel, twin.secrets, name, bytes),
        );
      },
      async dropAnswered(code, name, bytes, http) {
        const twin = twinOf(code);
        const send = twin.driver.send;
        if (send === undefined) {
          if (http !== undefined) {
            throw new SetupError(`channel ${code}: http applies to http-in channels only`);
          }
          await guard(twin, 'drop a file', () =>
            twin.driver.drop(twin.channel, twin.secrets, name, bytes),
          );
          return undefined;
        }
        const answer = await guard(twin, 'drop a file', () =>
          send(twin.channel, twin.secrets, name, bytes, http ?? {}),
        );
        // A drop without `http` must be accepted, as a format 1 drop must (CR-037 section 8).
        if (http === undefined && answer.status !== 202) {
          throw new SetupError(`http-in drop on channel ${code} answered ${answer.status}`);
        }
        return answer;
      },
      // WP-314o: clock and housekeeping steps reach this scenario's own stack only.
      ...(advanceClock === undefined
        ? {}
        : {
            advanceClock: async (seconds: number) => {
              await advanceClock(seconds).catch(() => {
                throw new SetupError('moving the scenario clock failed');
              });
              advancedMs += Math.round(seconds * 1000);
            },
          }),
      ...(housekeeping === undefined
        ? {}
        : {
            housekeeping: () =>
              housekeeping().catch(() => {
                throw new SetupError('the housekeeping pass failed (see the stack logs)');
              }),
          }),
      async outbound(code): Promise<OutboundFile[]> {
        const twin = twinOf(code);
        return guard(twin, 'list the location', () => twin.driver.list(twin.channel, twin.secrets));
      },
      async artifacts(read): Promise<ArtifactView[]> {
        const codes = new Map([...channels.values()].map((c) => [c.id, c.code]));
        return (await readArtifacts(worker, read?.events === true, signal)).map((a) => ({
          id: a.id,
          kind: a.kind,
          direction: a.direction,
          stage: a.stage,
          status: a.status,
          ackState: a.ackState,
          ackDueAt: a.ackDueAt,
          filename: a.filename,
          messageType: a.messageType,
          businessRef: a.businessRef,
          controlRef: a.controlRef,
          channel: a.channelId === undefined ? undefined : codes.get(a.channelId),
          errorCode: a.error?.code,
          tenantCode: a.error?.tenantCode,
          ...(a.events === undefined ? {} : { events: a.events }),
        }));
      },
      async runs(): Promise<RunView[]> {
        if (worker.runs === undefined) throw new SetupError('the worker cannot read runs');
        return worker.runs();
      },
      async channelHealth(code): Promise<ChannelHealthView> {
        const channel = channels.get(code);
        if (channel === undefined) throw new SetupError(`the bundle has no channel ${code}`);
        if (worker.channelHealth === undefined) {
          throw new SetupError('the worker cannot read channel health');
        }
        const h = (await worker.channelHealth([channel.id]))[channel.id];
        return {
          consecutiveFailures: h?.consecutiveFailures ?? 0,
          lastSuccess: (h?.lastSuccessAt ?? null) !== null,
          lastErrorCode: h?.lastErrorCode ?? undefined,
        };
      },
      async archives(code): Promise<ArchiveCopy[]> {
        const channel = channels.get(code);
        if (channel === undefined) throw new SetupError(`the bundle has no channel ${code}`);
        if (options.archives === undefined) throw new SetupError('the target has no archive store');
        const base = `t/${tenantId}/archive/${channel.id}/`;
        // CR-065 decision point 3: never a key outside this tenant's prefix of the channel.
        const store = scopedArchiveStore(options.archives, base);
        const copies: ArchiveCopy[] = [];
        try {
          const until = new Date(clock.now().getTime() + advancedMs);
          for (const month of monthsBetween(openedAt, until)) {
            for (const key of await store.list(`${base}${month}`)) {
              copies.push({
                name: key.slice(key.lastIndexOf('/') + 1),
                read: () =>
                  store.read(key).catch(() => {
                    throw new SetupError(`channel ${code}: reading an archive copy failed`);
                  }),
              });
            }
          }
        } catch (error) {
          if (error instanceof SetupError) throw error;
          throw new SetupError(`channel ${code}: listing the archive failed`);
        }
        return copies;
      },
      async remote(code, folder) {
        const twin = twinOf(code);
        if (twin.channel.direction !== 'in') {
          throw new SetupError(`channel ${code}: expect.remote reads inbound channels only`);
        }
        const list = twin.driver.listFolder?.bind(twin.driver);
        if (list === undefined) {
          throw new SetupError(`channel ${code}: the ${twin.channel.type} twin has no folders`);
        }
        const at = folder?.replaceAll('{scenario}', token);
        // Checked again with the token in (review of #296): never a folder of another scenario.
        if (at !== undefined && !isScenarioFolder(at, token)) {
          throw new SetupError(`channel ${code}: the remote folder is not the scenario's own`);
        }
        return guard(twin, 'list a folder', () => list(twin.channel, twin.secrets, at));
      },
      async fault(step) {
        // CR-065 section 2: `aws` runs status faults on an `http-out` channel's twin only.
        const type = step.fault === 'channel' ? channels.get(step.channel ?? '')?.type : undefined;
        if (kind === 'aws' && !availableOnAws(step, type ?? '')) {
          throw new SetupError('not available on target aws');
        }
        await faults.apply(step);
      },
      close() {
        // WP-608j: every read still pending fails now; the clean-up below keeps its own client.
        closing.abort();
        sessionClosing ??= (async () => {
          let cleanup: string[] = [];
          try {
            // WP-314n: every fault ends with the scenario, before the worker stops.
            await faults.end();
            cleanup = await closeDown(async () => {
              await worker.stop();
              // The twins are the runner's: empty them so the next run starts clean, also when
              // the scenario failed.
              for (const twin of twins.values()) {
                if (twin.observeOnly) continue;
                await twin.driver.clean(twin.channel, twin.secrets).catch(() => {});
              }
              // WP-314g: prepared folders go too, with whatever the scenario left in them.
              await removeFolders();
              return releaseDrivers();
            });
          } finally {
            await closeDrivers();
            for (const proxy of proxies.values()) await proxy.close().catch(() => {});
            release();
            sessions.delete(session);
            await closeStack();
          }
          return closer === undefined ? undefined : { cleanup };
        })();
        return sessionClosing;
      },
    };
    endReadsOnClose(session, signal);
    if (options.closeTenant !== undefined) sessions.add(session);
    return session;
  }
}

/** What a scenario reads or does through its session: each ends when the session closes. */
const SESSION_CALLS = [
  'graphql',
  'sync',
  'drop',
  'dropAnswered',
  'outbound',
  'artifacts',
  'runs',
  'channelHealth',
  'archives',
  'remote',
  'fault',
  'advanceClock',
  'housekeeping',
] as const;

/**
 * WP-608j deliverable 2: races each call of `session` against `signal`, so one pending when the
 * session closes rejects at once with `<call> failed (SESSION_CLOSED)`. Archive copies' reads end
 * the same way. A call made after the close runs as before, bounded by its own request or twin
 * bound (a test may still read the tenant through the API once its scenario has ended).
 */
function endReadsOnClose(session: Session, signal: AbortSignal): void {
  const calls = session as unknown as Record<string, unknown>;
  for (const name of SESSION_CALLS) {
    const call = calls[name];
    if (typeof call !== 'function') continue;
    calls[name] = (...args: unknown[]): Promise<unknown> => {
      if (signal.aborted) return Promise.resolve().then(() => call(...args));
      return endsOn(
        signal,
        name,
        Promise.resolve().then(() => call(...args)),
      );
    };
  }
  const archives = session.archives;
  if (archives !== undefined) {
    Object.assign(session, {
      archives: async (code: string) =>
        (await archives(code)).map((copy) => ({
          ...copy,
          read: () => (signal.aborted ? copy.read() : endsOn(signal, 'archive read', copy.read())),
        })),
    });
  }
}

/** A bound channel's preparation, tokens replaced (CR-037 section 5). */
interface BoundPrepare {
  folders: string[];
  files: { name: string; folder?: string | undefined; bytes: Uint8Array }[];
}

const bindPayload = z.object({
  upsertChannel: z.object({
    channel: z.object({ settings: z.record(z.string(), z.unknown()) }).nullish(),
    errors: userErrors,
  }),
});

/**
 * Applies the manifest's channel bindings after the bundle (CR-037 section 5, WP-314g): replaces
 * the tokens (`{scenario}` per scenario, `{twin.*}` from the driver of the channel's type), saves
 * the merged settings with `upsertChannel`, which checks them against the type's schema, and
 * updates `channels` in place. Returns each bound channel's preparation, tokens replaced. A
 * refusal names the channel and the field paths only.
 */
async function bindChannels(
  api: ReturnType<typeof createApiClient>,
  bindings: Readonly<Record<string, ChannelBinding>>,
  channels: Map<string, TwinChannel>,
  rows: ReadonlyMap<string, { name?: string | undefined; direction: string }>,
  tokensOf: (channel: TwinChannel) => { product: TwinTokens; runner: TwinTokens },
  scenario: string,
  proxies: ReadonlyMap<string, { host: string; port: number }> = new Map(),
): Promise<Map<string, BoundPrepare>> {
  const out = new Map<string, BoundPrepare>();
  for (const [code, binding] of Object.entries(bindings)) {
    const channel = channels.get(code);
    const row = rows.get(code);
    if (channel === undefined || row === undefined) {
      throw new SetupError(`the bundle has no channel ${code}`);
    }
    const { product, runner } = tokensOf(channel);
    // Q-881: the runner's own drops and reads go to the twin where the runner reaches it.
    const values = tokenValues(scenario, runner);
    // WP-314n: with a fault proxy, the product reaches the twin through it (CR-037 section 5);
    // the runner's own drops and reads still go to the twin, so a fault never stops them.
    const proxy = proxies.get(code);
    const productValues = tokenValues(
      scenario,
      proxy === undefined ? product : { ...product, host: proxy.host, port: proxy.port },
    );
    const differs =
      proxy !== undefined || runner.host !== product.host || runner.port !== product.port;
    const replace = <T>(value: T, by = values): T => {
      try {
        return replaceTokens(value, by);
      } catch (error) {
        if (error instanceof TokenError) throw new SetupError(`channel ${code}: ${error.message}`);
        throw error;
      }
    };
    if (binding.settings !== undefined) {
      const settings = { ...channel.settings, ...replace(binding.settings, productValues) };
      const { upsertChannel } = await api.request(
        BIND,
        {
          input: {
            id: channel.id,
            code,
            name: row.name ?? code,
            direction: row.direction,
            type: channel.type,
            settings,
          },
        },
        bindPayload,
      );
      if (upsertChannel.errors.length > 0) {
        const fields = upsertChannel.errors.map((e) => {
          const path = e.field ?? [];
          return (path[0] === 'input' ? path.slice(1) : path).join('.') || 'settings';
        });
        throw new SetupError(
          `channel ${code}: the binding was refused at ${[...new Set(fields)].join(', ')}`,
        );
      }
      if (upsertChannel.channel == null) {
        throw new SetupError(`channel ${code}: upsertChannel returned no channel`);
      }
      channel.settings = differs
        ? { ...upsertChannel.channel.settings, ...replace(binding.settings) }
        : upsertChannel.channel.settings;
    }
    if (binding.prepare !== undefined) {
      const folders = replace(binding.prepare.folders);
      // Review of #288: the Q-521 rule holds for the folders as the twin gets them.
      if (folders.some((f) => !isScenarioFolder(f, scenario))) {
        throw new SetupError(
          `channel ${code}: a prepared folder breaks the folder rule after its tokens are replaced`,
        );
      }
      out.set(code, {
        folders,
        files: binding.prepare.files.map((f) => ({
          name: f.name,
          folder: f.folder === undefined ? undefined : replace(f.folder),
          bytes: f.bytes,
        })),
      });
    }
  }
  return out;
}

interface Twin {
  channel: TwinChannel;
  driver: TwinDriver;
  secrets: TwinSecrets;
  /** The location the scenario holds alone (`locationClaims`). */
  key: string;
  /** Held, but never logged in to: the manifest only observes its health (SPEC-Q-546). */
  observeOnly: boolean;
}

/** Runs a twin step; a failure that is not already safe names the channel, type and step only. */
async function guard<T>(twin: Twin, what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(
      `channel ${twin.channel.code}: the ${twin.channel.type} twin failed to ${what}`,
    );
  }
}

/**
 * The twin locations (driver claim keys) held by open sessions of one target. `claim` waits until
 * none of the given locations is held, then holds them all at once (so two scenarios never wait
 * on each other) and returns the release; releasing twice is harmless.
 */
export function locationClaims(): {
  claim(keys: readonly string[], signal?: AbortSignal): Promise<() => void>;
} {
  const held = new Map<string, Promise<void>>();
  return {
    async claim(wanted, signal) {
      for (;;) {
        // WP-608j: the wait gives up when the target closes, holding nothing.
        if (signal?.aborted === true) {
          throw new SetupError('the run was interrupted before the scenario started');
        }
        // A parent and a child location overlap (review of #286).
        const busy = [...held].flatMap(([key, until]) =>
          wanted.some((k) => overlaps(k, key)) ? [until] : [],
        );
        if (busy.length === 0) break;
        const freed = Promise.race(busy);
        await (signal === undefined ? freed : endsOn(signal, 'claim', freed).catch(() => {}));
      }
      let done!: () => void;
      const released = new Promise<void>((r) => {
        done = r;
      });
      for (const key of wanted) held.set(key, released);
      return () => {
        for (const key of wanted) if (held.get(key) === released) held.delete(key);
        done();
      };
    },
  };
}

/** `child` is `parent` or a path below it; a final `/` does not count. */
function isUnder(child: string, parent: string): boolean {
  const c = child.replace(/\/+$/, '');
  const p = parent.replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

/** Two claim keys overlap when one location is the other or below it. */
const overlaps = (a: string, b: string): boolean => isUnder(a, b) || isUnder(b, a);

/** Attempts of one artifact read, and the pause after the first failure. */
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 300;

/**
 * The tenant's artifacts through its worker. On the compose stack a fresh search index can answer
 * 503 while its shards start, so a failed read is tried again before it fails the scenario.
 */
async function readArtifacts(
  worker: TenantWorker,
  events: boolean,
  signal: AbortSignal,
): Promise<WorkerArtifact[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await worker.artifacts(events ? { events } : undefined);
    } catch (error) {
      if (attempt >= READ_ATTEMPTS || signal.aborted) throw error;
      // WP-608j: the pause ends when the session closes.
      await sleepUnless(READ_RETRY_MS * attempt, signal);
      if (signal.aborted) throw sessionClosed('artifacts');
    }
  }
}

const runSchema = z.object({ id: z.string(), status: z.string() });

/** Upload, preview and apply (WP-518, WP-522); waits for the import's run (REQ-API-009). */
async function applyBundle(
  api: ReturnType<typeof createApiClient>,
  bundle: Uint8Array,
  fetchFn: Fetch,
  clock: Clock,
  timeoutMs: number,
  bounds: RequestBounds,
): Promise<void> {
  const { createUpload } = await api.request(
    UPLOAD,
    {},
    z.object({
      createUpload: z.object({
        uploadKey: z.string(),
        url: z.string(),
        headers: z.record(z.string(), z.string()).nullish(),
      }),
    }),
  );
  // WP-608j: the upload has the bound and signal of every request.
  const put = await bounded('uploading the bundle', bounds, (signal) =>
    fetchFn(createUpload.url, {
      method: 'PUT',
      headers: createUpload.headers ?? {},
      body: Buffer.from(bundle),
      signal,
    }).catch(() => undefined),
  );
  if (put === undefined || !put.ok) throw new SetupError('uploading the bundle failed');

  const { previewConfigImport } = await api.request(
    PREVIEW,
    { key: createUpload.uploadKey },
    z.object({ previewConfigImport: z.object({ diffHash: z.string() }) }),
  );
  const { applyConfigImport } = await api.request(
    APPLY,
    { key: createUpload.uploadKey, hash: previewConfigImport.diffHash },
    z.object({ applyConfigImport: z.object({ run: runSchema.nullish(), errors: userErrors }) }),
  );
  refuseErrors('applyConfigImport', applyConfigImport.errors);
  const first = applyConfigImport.run;
  if (first == null) throw new SetupError('applyConfigImport returned no run');
  let run: z.infer<typeof runSchema> = first;
  const until = clock.now().getTime() + timeoutMs;
  while (run.status === 'RUNNING') {
    if (clock.now().getTime() > until) throw new SetupError('the bundle import did not finish');
    // WP-608j: the pause ends on the interrupt, and so does the wait.
    await sleepUnless(200, bounds.signal ?? new AbortController().signal);
    if (bounds.signal?.aborted === true) throw sessionClosed('the bundle import');
    const polled: { run?: z.infer<typeof runSchema> | null | undefined } = await api.request(
      RUN,
      { id: run.id },
      z.object({ run: runSchema.nullish() }),
    );
    if (polled.run == null) throw new SetupError('the bundle import run is missing');
    run = polled.run;
  }
  if (run.status !== 'OK') throw new SetupError('the bundle import ended with an error');
}
