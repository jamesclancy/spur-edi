// A memory adapter set holding the ten queued artifacts of fixtures/sqs-process-10.json.
import { createAdapters } from '@spur/adapters-local';
import { type ChannelRegistry, createChannelRegistry } from '@spur/channels';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { LogSink, StageDefinition } from '@spur/engine';
import type { AdapterSet, CompiledChannel, ReceivedJob } from '@spur/ports';
import recorded from './fixtures/sqs-process-10.json' with { type: 'json' };

export const TENANT = '01900000-0000-7000-8000-000000000001';
export const RUN = '01900000-0000-7000-8000-000000000002';

/** A fresh copy, so a test can damage it. */
export const sqsEvent = () => structuredClone(recorded);

export const messageIds = recorded.Records.map((r) => r.messageId);
export const artifactIds = recorded.Records.map(
  (r) => (JSON.parse(r.body) as { artifactId: string }).artifactId,
);

/** What the local consumer would hand over for the recorded event. */
export function recordedJobs(): ReceivedJob[] {
  return recorded.Records.map((r) => ({
    messageId: r.messageId,
    receiveCount: Number(r.attributes.ApproximateReceiveCount),
    job: JSON.parse(r.body) as ReceivedJob['job'],
  }));
}

export const channelRegistry = (): ChannelRegistry =>
  createChannelRegistry(createChannelSettingsRegistry());

export async function seededAdapters(channels: CompiledChannel[] = []): Promise<AdapterSet> {
  const adapters = createAdapters('memory', {});
  await adapters.configSnapshots.publish(TENANT, {
    tenantId: TENANT,
    version: 1,
    checksum: '',
    builtAt: '2026-12-23T00:00:00.000Z',
    alertRules: [],
    webhooks: [],
    routes: [],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [],
    partners: [],
    partnerGroups: [],
    channels,
  });
  for (const id of artifactIds) {
    await adapters.tracking.createArtifact(TENANT, {
      id,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: RUN,
    });
  }
  return adapters;
}

export async function statuses(adapters: AdapterSet): Promise<(string | undefined)[]> {
  return Promise.all(
    artifactIds.map(async (id) => (await adapters.tracking.getArtifact(TENANT, id))?.status),
  );
}

/** A stage on `process` that throws for the artifacts at these positions of the event. */
export function failingAt(...positions: number[]): StageDefinition {
  const failing = new Set(positions.map((p) => artifactIds[p]));
  return {
    queue: 'process',
    stage: 'received',
    run: async ({ artifact }) => {
      if (failing.has(artifact.id)) throw new Error('stage failed on purpose');
      return {};
    },
  };
}

export type LogLine = Record<string, unknown> & { level: string; message: string };

export function recordingLog(): { log: LogSink; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at = (level: string) => (message: string, data?: Record<string, unknown>) =>
    void lines.push({ ...data, level, message });
  return { lines, log: { info: at('info'), warn: at('warn'), error: at('error') } };
}
