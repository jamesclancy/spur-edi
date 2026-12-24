import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SystemClock } from '@spur/adapters-local';
import { isTempName } from '@spur/channels';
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
import { type ScenarioStack, type StackOpener, scenarioToken } from './stack.ts';

/** A running worker for one tenant: event sources and job consumers (WP-310). */
export interface TenantWorker {
  stop(): Promise<void>;
  /** The tenant's artifacts, current as the tracking store holds them. */
  artifacts(): Promise<Artifact[]>;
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
  /** Default `createScenarioTenant` on `db`. */
  createTenant?: (name: string) => Promise<{ tenantId: string; key: string }>;
  /** How long an applied import may run. Default 60 s. */
  applyTimeoutMs?: number;
}

interface TwinChannel {
  id: string;
  code: string;
  direction: 'in' | 'out';
  type: string;
  folder?: string;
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
  const folders = folderClaims();
  const openStack = options.openStack ?? sharedStack(options);
  /** Stacks not closed yet, for `close` after an interrupt (WP-314k AC4). */
  const live = new Set<ScenarioStack>();
  /** Stacks still opening: `close` waits for them, then closes them too (WP-314k AC4). */
  const opening = new Set<Promise<unknown>>();
  /** Set by `close`: no stack opens after it, so a Ctrl-C leaves no queues behind. */
  let closed = false;
  const refuseClosed = (): SetupError =>
    new SetupError('the run was interrupted before the scenario started');
  return {
    async open(setup: ScenarioSetup): Promise<Session> {
      if (closed) throw refuseClosed();
      const pending = openStack(scenarioToken(setup.name)).then((s) => {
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
      try {
        return await openSession(setup, stack, closeStack);
      } catch (error) {
        await closeStack().catch(() => {});
        throw error;
      }
    },
    async close() {
      closed = true;
      // A stack that is opening joins `live` before its entry in `opening` settles.
      await Promise.all([...opening]);
      await Promise.all([...live].map((s) => s.close().catch(() => {})));
      live.clear();
    },
  };

  async function openSession(
    setup: ScenarioSetup,
    stack: ScenarioStack,
    closeStack: () => Promise<void>,
  ): Promise<Session> {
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
    const api = createApiClient(stack.apiUrl, created.key, fetchFn);
    await applyBundle(api, setup.bundle, fetchFn, clock, options.applyTimeoutMs ?? 60_000);

    const { channels: rows } = await api.request(
      'query HoldoutChannels { channels { id code direction type settings } }',
      {},
      channelsSchema,
    );
    const channels = new Map<string, TwinChannel>();
    for (const row of rows) {
      const folder = row.settings.folder;
      channels.set(row.code, {
        id: row.id,
        code: row.code,
        direction: row.direction.toLowerCase() === 'in' ? 'in' : 'out',
        type: row.type,
        ...(typeof folder === 'string' ? { folder } : {}),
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

    // Twins of every channel the manifest names and every outbound channel.
    const twins = new Map<string, string>();
    for (const channel of channels.values()) {
      if (!setup.channels.includes(channel.code) && channel.direction !== 'out') continue;
      if (channel.type !== 'localdir' || channel.folder === undefined) {
        if (setup.channels.includes(channel.code)) {
          // SPEC-Q-287 point 2: other twins come with WP-314b.
          throw new SetupError(
            `channel ${channel.code}: the local target has no twin for type ${channel.type} yet`,
          );
        }
        continue;
      }
      twins.set(channel.code, resolve(channel.folder));
    }
    for (const code of setup.channels) {
      if (!channels.has(code)) throw new SetupError(`the bundle has no channel ${code}`);
    }

    // SPEC-Q-287 point 2: scenarios that apply the same bundle share its twin folders, so a
    // scenario waits until no open session holds one of them. Otherwise a parallel scenario's
    // worker could take this one's drop, or its output could satisfy this one's expectations.
    const release = await folders.claim([...new Set(twins.values())]);
    let worker: TenantWorker;
    try {
      for (const [code, folder] of twins) {
        await mkdir(folder, { recursive: true });
        if ((await files(folder)).length > 0) {
          throw new SetupError(`the twin folder of channel ${code} is not empty`);
        }
      }
      worker = await stack.startWorker(tenantId).catch(() => {
        throw new SetupError('starting the worker for the scenario tenant failed');
      });
    } catch (error) {
      release();
      throw error;
    }
    const folderOf = (code: string): string => {
      const folder = twins.get(code);
      if (folder === undefined) throw new SetupError(`channel ${code} has no twin`);
      return folder;
    };
    return {
      tenantId,
      apiBase: stack.apiBase,
      outboundChannels: [...channels.values()]
        .filter((c) => c.direction === 'out' && twins.has(c.code))
        .map((c) => c.code)
        .sort(),
      async drop(channel, name, bytes) {
        const folder = folderOf(channel);
        // Written aside and renamed in, as a partner's upload lands (the watcher skips temp names).
        const temp = join(folder, `.${name}.spur-tmp`);
        await writeFile(temp, bytes);
        await rename(temp, join(folder, name));
      },
      async outbound(channel): Promise<OutboundFile[]> {
        const folder = folderOf(channel);
        const names = await files(folder);
        return Promise.all(
          names.map(async (name) => ({ name, bytes: await readFile(join(folder, name)) })),
        );
      },
      async artifacts(): Promise<ArtifactView[]> {
        const codes = new Map([...channels.values()].map((c) => [c.id, c.code]));
        return (await readArtifacts(worker)).map((a) => ({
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
        try {
          await worker.stop();
          // The twins are the runner's: empty them so the next run starts clean.
          for (const folder of new Set(twins.values())) {
            for (const name of await files(folder).catch(() => [])) {
              await unlink(join(folder, name)).catch(() => {});
            }
          }
        } finally {
          release();
          await closeStack();
        }
      },
    };
  }
}

/**
 * The twin folders held by open sessions of one target. `claim` waits until none of the given
 * folders is held, then holds them all at once (so two scenarios never wait on each other) and
 * returns the release; releasing twice is harmless.
 */
function folderClaims(): { claim(folders: readonly string[]): Promise<() => void> } {
  const held = new Map<string, Promise<void>>();
  return {
    async claim(wanted) {
      for (;;) {
        const busy = wanted.flatMap((f) => held.get(f) ?? []);
        if (busy.length === 0) break;
        await Promise.race(busy);
      }
      let done!: () => void;
      const released = new Promise<void>((r) => {
        done = r;
      });
      for (const folder of wanted) held.set(folder, released);
      return () => {
        for (const folder of wanted) if (held.get(folder) === released) held.delete(folder);
        done();
      };
    },
  };
}

/** Attempts of one artifact read, and the pause after the first failure. */
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 300;

/**
 * The tenant's artifacts through its worker. On the compose stack a fresh search index can answer
 * 503 while its shards start, so a failed read is tried again before it fails the scenario.
 */
async function readArtifacts(worker: TenantWorker): Promise<Artifact[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await worker.artifacts();
    } catch (error) {
      if (attempt >= READ_ATTEMPTS) throw error;
      await new Promise((r) => setTimeout(r, READ_RETRY_MS * attempt));
    }
  }
}

/** Regular files in a twin folder, without the temp names of uploads in progress. */
async function files(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && !isTempName(e.name))
    .map((e) => e.name)
    .sort();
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
