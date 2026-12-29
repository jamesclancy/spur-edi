import { expect, it } from 'vitest';
import { childTrace, createEngineHandlers } from '../../src/index.ts';
import { createWorld, jobFor, newFile, received, stage, TENANT } from './support.ts';

it('REQ-ARC-005 the registry has one handler per queue and reports queues without a stage', async () => {
  const world = await createWorld();
  const id = await newFile(world);
  const handlers = createEngineHandlers(world.deps, [stage(async () => ({}))]);
  // CR-044: `large` serves the process stage of a received file, so it is not reported.
  // CR-092: no stage serves `webhook`; apps/worker gives it its own handler.
  expect(Object.keys(handlers).sort()).toEqual([
    'deliver',
    'flush',
    'ingest',
    'large',
    'process',
    'webhook',
  ]);
  expect(world.lines.map((l) => l.queue)).toEqual(['ingest', 'flush', 'deliver', 'webhook']);
  expect(await handlers.deliver([received(jobFor(id))])).toEqual(['m1']);
  expect(world.lines.at(-1)).toMatchObject({ message: 'job.no_handler', queue: 'deliver' });
  expect(await handlers.process([received(jobFor(id))])).toEqual([]);
  expect((await world.adapters.tracking.getArtifact(TENANT, id))?.status).toBe('ok');
});

it('REQ-ARC-005 every queue has a handler with the stages registered so far', async () => {
  const world = await createWorld();
  expect(Object.keys(createEngineHandlers(world.deps))).toHaveLength(6);
});

it('section 16 a child trace keeps an unsampled flag and refuses a bad header', () => {
  const parent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`;
  const trace = childTrace(parent);
  expect(trace.parentSpanId).toBe('b'.repeat(16));
  expect(trace.traceparent).toBe(`00-${'a'.repeat(32)}-${trace.spanId}-00`);
  expect(() => childTrace('nonsense')).toThrow('Invalid W3C traceparent');
});
