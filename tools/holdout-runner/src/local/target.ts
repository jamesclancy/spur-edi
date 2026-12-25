import { randomUUID } from 'node:crypto';
import { SystemClock } from '@spur/adapters-local';
import {
  type Database,
  generateApiKeyFor,
  hashApiKey,
  insertValidated,
  SEED_IDS,
  withTenant,
} from '@spur/db';
import { apiKey, membership, tenant } from '@spur/db/schema';
import type { Artifact, Clock } from '@spur/ports';
import { z } from 'zod';
import {
  type ArtifactView,
  type OutboundFile,
  type ScenarioSetup,
  type Session,
  SetupError,
  type Target,
} from '../target.ts';
import { createApiClient, type Fetch, refuseErrors, userErrors } from './api.ts';
import {
  defaultTwinDrivers,
  type TwinChannel,
  type TwinDriver,
  type TwinDrivers,
  type TwinSecrets,
} from './twins/index.ts';

/** A running worker for one tenant: event sources and job consumers (WP-310). */
export interface TenantWorker {
  stop(): Promise<void>;
  /** The tenant's artifacts, current as the tracking store holds them. */
  artifacts(): Promise<Artifact[]>;
}

export interface LocalTargetOptions {
  /** The local API's GraphQL endpoint, for example http://localhost:4000/graphql. */
  apiUrl: string;
  /** The database as spur_app: fresh tenants are created through it (dev seed rows). */
  db?: Database;
  /**
   * Starts the event sources and job consumers for a fresh tenant once its configuration is
   * applied. SPEC-Q-287 point 1: the `pnpm dev` worker starts its sources only for the tenants
   * it was started with, so the runner starts them for each scenario's tenant.
   */
  startWorker(tenantId: string): Promise<TenantWorker>;
  fetch?: Fetch;
  /** Default the system clock. */
  clock?: Clock;
  /** Default `createScenarioTenant` on `db`. */
  createTenant?: (name: string) => Promise<{ tenantId: string; key: string }>;
  /** How long an applied import may run. Default 60 s. */
  applyTimeoutMs?: number;
  /** Twin drivers by channel type (WP-314b). Default `defaultTwinDrivers`. */
  twins?: TwinDrivers;
}

const channelsSchema = z.object({
  channels: z.array(
    z.object({
      id: z.string(),
      code: z.string(),
      direction: z.string(),
      type: z.string(),
      settings: z.record(z.string(), z.unknown()),
    }),
  ),
});

/**
 * Creates a tenant for one scenario with an admin API key, as the dev seed creates its tenants:
 * the tenant row, the seeded admin user's membership and a key, under row-level security.
 */
export async function createScenarioTenant(
  db: Database,
  name: string,
  clock: Clock,
): Promise<{ tenantId: string; key: string }> {
  const tenantId = randomUUID();
  const keyId = randomUUID();
  const key = generateApiKeyFor(keyId);
  const admin = SEED_IDS.users.admin;
  await withTenant(db, tenantId, async (tx) => {
    await insertValidated(tx, tenant, {
      id: tenantId,
      slug: `holdout-${tenantId.slice(0, 8)}`,
      name: `Holdout ${name}`.slice(0, 120),
      settings: {},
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
  });
  return { tenantId, key };
}

/** The local target (`--target local`): the `pnpm dev` API and a worker per scenario tenant. */
export function createLocalTarget(options: LocalTargetOptions): Target {
  const fetchFn = options.fetch ?? fetch;
  const clock = options.clock ?? new SystemClock();
  const locations = locationClaims();
  const twinDrivers = options.twins ?? defaultTwinDrivers;
  return {
    async open(setup: ScenarioSetup): Promise<Session> {
      let created: { tenantId: string; key: string };
      try {
        const db = options.db;
        const create =
          options.createTenant ??
          (db === undefined ? undefined : (n: string) => createScenarioTenant(db, n, clock));
        if (create === undefined) throw new Error('no database');
        created = await create(setup.name);
      } catch {
        throw new SetupError('creating the scenario tenant failed');
      }
      const { tenantId } = created;
      const api = createApiClient(options.apiUrl, created.key, fetchFn);
      await applyBundle(api, setup.bundle, fetchFn, clock, options.applyTimeoutMs ?? 60_000);

      const { channels: rows } = await api.request(
        'query HoldoutChannels { channels { id code direction type settings } }',
        {},
        channelsSchema,
      );
      const channels = new Map<string, TwinChannel>();
      for (const row of rows) {
        channels.set(row.code, {
          id: row.id,
          code: row.code,
          direction: row.direction.toLowerCase() === 'in' ? 'in' : 'out',
          type: row.type,
          settings: row.settings,
        });
      }
      for (const [code, secret] of Object.entries(setup.secrets)) {
        const channel = channels.get(code);
        if (channel === undefined) throw new SetupError(`the bundle has no channel ${code}`);
        const { setChannelSecret } = await api.request(
          `mutation HoldoutSecret($id: ID!, $secret: JSON!) {
            setChannelSecret(channelId: $id, secret: $secret) { errors { code field } }
          }`,
          { id: channel.id, secret },
          z.object({ setChannelSecret: z.object({ errors: userErrors }) }),
        );
        refuseErrors(`setChannelSecret for channel ${code}`, setChannelSecret.errors);
      }

      // Twins of every channel the manifest names and every outbound channel (WP-314b).
      const drivers = new Map<string, TwinDriver>();
      const driverFor = (type: string): TwinDriver | undefined => {
        let driver = drivers.get(type);
        const factory = twinDrivers[type];
        if (driver === undefined && factory !== undefined) {
          driver = factory();
          drivers.set(type, driver);
        }
        return driver;
      };
      const twins = new Map<string, Twin>();
      for (const channel of channels.values()) {
        const named = setup.channels.includes(channel.code);
        if (!named && channel.direction !== 'out') continue;
        const driver = driverFor(channel.type);
        if (driver === undefined) {
          if (named) {
            // SPEC-Q-287 point 2: types without a driver yet (WP-314c to WP-314e).
            throw new SetupError(
              `channel ${channel.code}: the local target has no twin for type ${channel.type} yet`,
            );
          }
          continue;
        }
        const secrets = setup.secrets[channel.code];
        // SPEC-Q-395 point 2: an outbound channel the manifest does not name, and whose twin needs
        // a secret it does not give, is not read: the stack could not deliver to it either.
        if (!named && driver.needsSecret && secrets === undefined) continue;
        let key: string;
        try {
          key = driver.claimKey(channel);
        } catch (error) {
          if (!named) continue;
          throw error;
        }
        twins.set(channel.code, { channel, driver, secrets: secrets ?? {}, key });
      }
      for (const code of setup.channels) {
        if (!channels.has(code)) throw new SetupError(`the bundle has no channel ${code}`);
      }
      const closeDrivers = async (): Promise<void> => {
        for (const driver of drivers.values()) await driver.close().catch(() => {});
      };

      // SPEC-Q-287 point 2: scenarios that apply the same bundle share its twin locations, so a
      // scenario waits until no open session holds one of them. Otherwise a parallel scenario's
      // worker could take this one's drop, or its output could satisfy this one's expectations.
      const release = await locations.claim([...new Set([...twins.values()].map((t) => t.key))]);
      let worker: TenantWorker;
      try {
        for (const twin of twins.values()) {
          await guard(twin, 'prepare the location', () =>
            twin.driver.prepare(twin.channel, twin.secrets),
          );
        }
        worker = await options.startWorker(tenantId).catch(() => {
          throw new SetupError('starting the worker for the scenario tenant failed');
        });
      } catch (error) {
        await closeDrivers();
        release();
        throw error;
      }
      const twinOf = (code: string): Twin => {
        const twin = twins.get(code);
        if (twin === undefined) throw new SetupError(`channel ${code} has no twin`);
        return twin;
      };
      let closed = false;
      return {
        tenantId,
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
        async outbound(code): Promise<OutboundFile[]> {
          const twin = twinOf(code);
          return guard(twin, 'list the location', () =>
            twin.driver.list(twin.channel, twin.secrets),
          );
        },
        async artifacts(): Promise<ArtifactView[]> {
          const codes = new Map([...channels.values()].map((c) => [c.id, c.code]));
          return (await worker.artifacts()).map((a) => ({
            kind: a.kind,
            direction: a.direction,
            stage: a.stage,
            status: a.status,
            ackState: a.ackState,
            filename: a.filename,
            messageType: a.messageType,
            businessRef: a.businessRef,
            controlRef: a.controlRef,
            channel: a.channelId === undefined ? undefined : codes.get(a.channelId),
            errorCode: a.error?.code,
            tenantCode: a.error?.tenantCode,
          }));
        },
        async close() {
          if (closed) return;
          closed = true;
          try {
            await worker.stop();
            // The twins are the runner's: empty them so the next run starts clean, also when the
            // scenario failed.
            for (const twin of twins.values()) {
              await twin.driver.clean(twin.channel, twin.secrets).catch(() => {});
            }
          } finally {
            await closeDrivers();
            release();
          }
        },
      };
    },
    async close() {},
  };
}

interface Twin {
  channel: TwinChannel;
  driver: TwinDriver;
  secrets: TwinSecrets;
  /** The location the scenario holds alone (`locationClaims`). */
  key: string;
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
export function locationClaims(): { claim(keys: readonly string[]): Promise<() => void> } {
  const held = new Map<string, Promise<void>>();
  return {
    async claim(wanted) {
      for (;;) {
        const busy = wanted.flatMap((k) => held.get(k) ?? []);
        if (busy.length === 0) break;
        await Promise.race(busy);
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

const runSchema = z.object({ id: z.string(), status: z.string() });

/** Upload, preview and apply (WP-518, WP-522); waits for the import's run (REQ-API-009). */
async function applyBundle(
  api: ReturnType<typeof createApiClient>,
  bundle: Uint8Array,
  fetchFn: Fetch,
  clock: Clock,
  timeoutMs: number,
): Promise<void> {
  const { createUpload } = await api.request(
    `mutation HoldoutUpload {
      createUpload(purpose: CONFIG_BUNDLE, filename: "bundle.zip") { uploadKey url headers }
    }`,
    {},
    z.object({
      createUpload: z.object({
        uploadKey: z.string(),
        url: z.string(),
        headers: z.record(z.string(), z.string()).nullish(),
      }),
    }),
  );
  const put = await fetchFn(createUpload.url, {
    method: 'PUT',
    headers: createUpload.headers ?? {},
    body: Buffer.from(bundle),
  }).catch(() => undefined);
  if (put === undefined || !put.ok) throw new SetupError('uploading the bundle failed');

  const { previewConfigImport } = await api.request(
    'mutation HoldoutPreview($key: String!) { previewConfigImport(uploadKey: $key) { diffHash } }',
    { key: createUpload.uploadKey },
    z.object({ previewConfigImport: z.object({ diffHash: z.string() }) }),
  );
  const { applyConfigImport } = await api.request(
    `mutation HoldoutApply($key: String!, $hash: String!) {
      applyConfigImport(uploadKey: $key, expectedDiffHash: $hash) {
        run { id status } errors { code field }
      }
    }`,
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
    await new Promise((resolve) => setTimeout(resolve, 200));
    const polled: { run?: z.infer<typeof runSchema> | null | undefined } = await api.request(
      'query HoldoutRun($id: ID!) { run(id: $id) { id status } }',
      { id: run.id },
      z.object({ run: runSchema.nullish() }),
    );
    if (polled.run == null) throw new SetupError('the bundle import run is missing');
    run = polled.run;
  }
  if (run.status !== 'OK') throw new SetupError('the bundle import ended with an error');
}
