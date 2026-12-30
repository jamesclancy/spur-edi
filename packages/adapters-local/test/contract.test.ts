import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  describeBlobStore,
  describeClock,
  describeConfigSnapshots,
  describeIdentityProviderAdmin,
  describeJobQueue,
  describeMailer,
  describeScheduleStore,
  describeSearchIndex,
  describeSecretStore,
  describeTokenVerifier,
  describeTrackingStore,
} from '@spur/ports/contract';
import {
  CronScheduleStore,
  createMemoryTrackingStore,
  EnvFileSecretStore,
  FolderBlobStore,
  type Logger,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryIdentityProviderAdmin,
  MemoryJobQueue,
  MemoryMailer,
  MemoryScheduleStore,
  MemorySearchIndex,
  MemorySecretStore,
  StaticTokenVerifier,
  SystemClock,
  TestClock,
} from '../src/index.ts';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spur-adapters-local-'));
  tempDirs.push(dir);
  return dir;
}
async function removeTempDirs(): Promise<void> {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
}

function spyLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const record = (level: string) => (message: string, data?: Record<string, unknown>) => {
    lines.push(JSON.stringify({ level, message, ...data }));
  };
  return { logger: { info: record('info'), warn: record('warn'), error: record('error') }, lines };
}

describeBlobStore('memory adapter', async () => {
  const store = new MemoryBlobStore({ clock: new TestClock() });
  return {
    store,
    tamper: async (key) => store.tamper(key),
    presignedMeta: async (key) => store.presignedMeta(key),
  };
});

describeBlobStore(
  'folder adapter',
  async () => {
    const store = new FolderBlobStore({ root: await tempDir(), clock: new TestClock() });
    return {
      store,
      presignedMeta: (key) => store.presignedMeta(key),
      tamper: async (key) => {
        const path = store.objectPath(key);
        const bytes = await readFile(path);
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        await writeFile(path, bytes);
      },
    };
  },
  removeTempDirs,
);

describeJobQueue('memory adapter', async () => {
  const clock = new TestClock();
  const queue = new MemoryJobQueue({ clock, pollIntervalMs: 2, visibilityTimeoutSeconds: 30 });
  return {
    queue,
    consumer: queue,
    visibilityTimeoutSeconds: queue.visibilityTimeoutSeconds,
    advanceSeconds: async (s) => clock.advanceSeconds(s),
    deadLetters: async (q) => queue.deadLetters(q),
    sendRaw: async (q, body) => queue.sendRaw(q, body),
  };
});

describeConfigSnapshots('memory adapter', async () => ({ snapshots: new MemoryConfigSnapshots() }));

describeScheduleStore('memory adapter', async () => {
  const store = new MemoryScheduleStore();
  return { store, list: async () => store.list() };
});

describeScheduleStore(
  'node-cron adapter',
  async () => {
    const store = new CronScheduleStore({ queue: new MemoryJobQueue() });
    return { store, list: async () => store.list() };
  },
  async (h) => {
    await (h.store as CronScheduleStore).close();
  },
);

describeSecretStore('memory adapter', async () => {
  const { logger, lines } = spyLogger();
  return { store: new MemorySecretStore({ logger }), logLines: () => lines };
});

describeSecretStore(
  'env file adapter',
  async () => {
    const { logger, lines } = spyLogger();
    const store = new EnvFileSecretStore({ path: join(await tempDir(), '.env.local'), logger });
    return { store, logLines: () => lines };
  },
  removeTempDirs,
);

describeClock('system clock', async () => ({ clock: new SystemClock() }));
describeClock('test clock', async () => ({ clock: new TestClock() }));

describeMailer('memory adapter', async () => {
  const mailer = new MemoryMailer();
  return { mailer, sent: async () => mailer.sent };
});

describeIdentityProviderAdmin('memory adapter', async () => {
  const admin = new MemoryIdentityProviderAdmin();
  return { admin, state: async () => admin.snapshot() };
});

describeTokenVerifier('static adapter', async () => {
  const expected = {
    kind: 'user' as const,
    subject: 'oidc|alice',
    tenantId: '0190a000-0000-7000-8000-00000000000a',
    role: 'operator' as const,
    scopes: [],
    email: 'alice@example.com',
  };
  const validToken = 'test-token-alice-0001';
  return { verifier: new StaticTokenVerifier({ [validToken]: expected }), validToken, expected };
});

describeSearchIndex('memory adapter', async () => ({ index: new MemorySearchIndex() }));

describeTrackingStore('memory adapter', async () => {
  const clock = new TestClock();
  return {
    store: createMemoryTrackingStore({ clock }),
    now: () => clock.now(),
    advanceSeconds: async (s) => clock.advanceSeconds(s),
  };
});
