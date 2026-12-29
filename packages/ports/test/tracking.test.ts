import { describe, expectTypeOf, it } from 'vitest';
import type {
  AckStateChange,
  Artifact,
  ArtifactEvent,
  ChildGroup,
  ChildLink,
  ConfigPointer,
  ControlNumber,
  CounterAllocation,
  CounterValue,
  FirstWrite,
  InboundSeen,
  KeyPage,
  MergeBatch,
  MergeMember,
  NewArtifact,
  NewRun,
  Run,
  RunCounts,
  ScriptHost,
  ScriptResult,
  SideEffects,
  StateEntry,
  StateIncrement,
  StatusChange,
  TrackingStore,
} from '../src/index.ts';

type Returns<K extends keyof TrackingStore> = Awaited<ReturnType<TrackingStore[K]>>;

// AC2: each of the 13 section 7 item types can be created and read, and each GSI queried.
describe('REQ-ARC-001 TrackingStore covers every section 7 item and index (Q-002)', () => {
  it('REQ-ARC-001 Artifact: createArtifact, writeChildren, getArtifact', () => {
    expectTypeOf<Returns<'createArtifact'>>().toEqualTypeOf<Artifact>();
    expectTypeOf<Returns<'getArtifact'>>().toEqualTypeOf<Artifact | null>();
    expectTypeOf<Returns<'transitionStatus'>>().toEqualTypeOf<Artifact>();
  });
  it('REQ-ARC-001 Child link: writeChildren, listChildren', () => {
    expectTypeOf<Returns<'listChildren'>>().toEqualTypeOf<KeyPage<ChildLink>>();
  });
  it('REQ-ARC-001 Event: appendEvents, listEvents', () => {
    expectTypeOf<Returns<'appendEvents'>>().toEqualTypeOf<void>();
    expectTypeOf<Returns<'listEvents'>>().toEqualTypeOf<KeyPage<ArtifactEvent>>();
  });
  it('REQ-ARC-001 Run: createRun, getRun, completeRun', () => {
    expectTypeOf<Returns<'createRun'>>().toEqualTypeOf<Run>();
    expectTypeOf<Returns<'getRun'>>().toEqualTypeOf<Run | null>();
    expectTypeOf<Returns<'completeRun'>>().toEqualTypeOf<Run>();
  });
  it('REQ-TRK-003 Run counter shard: addRunCounts on one of 16 shards, getRunCounts sums', () => {
    expectTypeOf<Parameters<TrackingStore['addRunCounts']>[2]>().toEqualTypeOf<
      0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15
    >();
    expectTypeOf<Returns<'getRunCounts'>>().toEqualTypeOf<RunCounts>();
  });
  it('REQ-TRK-003 CR-031 counts belong to the store: callers pass no pending delta', () => {
    expectTypeOf<Parameters<TrackingStore['addRunCounts']>[3]>().toEqualTypeOf<
      Partial<Pick<RunCounts, 'ok' | 'error'>>
    >();
    expectTypeOf<Parameters<TrackingStore['getRunCounts']>[2]>().toEqualTypeOf<
      { snapshot?: boolean } | undefined
    >();
    expectTypeOf<NewArtifact['counted']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<Artifact>().not.toHaveProperty('counted');
    expectTypeOf<StatusChange['runId']>().toEqualTypeOf<string | undefined>();
  });
  it('REQ-TRK-003 CR-031 writeChildGroups, open runs and sealRun', () => {
    expectTypeOf<Parameters<TrackingStore['writeChildGroups']>[1]>().toEqualTypeOf<ChildGroup[]>();
    expectTypeOf<ChildGroup>().toEqualTypeOf<{ parentId: string; children: NewArtifact[] }>();
    expectTypeOf<TrackingStore['sealRun']>().toEqualTypeOf<
      (tenantId: string, runId: string) => Promise<void>
    >();
    expectTypeOf<Run['open']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<NewRun['open']>().toEqualTypeOf<boolean | undefined>();
  });
  it('REQ-ARC-001 Merge batch: openMergeBatch, getMergeBatch, closeMergeBatch', () => {
    expectTypeOf<Returns<'openMergeBatch'>>().toEqualTypeOf<MergeBatch>();
    expectTypeOf<Returns<'getMergeBatch'>>().toEqualTypeOf<MergeBatch | null>();
    expectTypeOf<Returns<'closeMergeBatch'>>().toEqualTypeOf<MergeBatch>();
  });
  it('REQ-ARC-001 Merge member: addMergeMember, listMergeMembers', () => {
    expectTypeOf<Parameters<TrackingStore['addMergeMember']>[1]>().toEqualTypeOf<MergeMember>();
    expectTypeOf<Returns<'listMergeMembers'>>().toEqualTypeOf<KeyPage<MergeMember>>();
  });
  it('REQ-ARC-001 Counter: allocateCounter, getCounter, listCounters, resetCounter', () => {
    expectTypeOf<Returns<'allocateCounter'>>().toEqualTypeOf<bigint>();
    expectTypeOf<Returns<'getCounter'>>().toEqualTypeOf<bigint | null>();
    expectTypeOf<Returns<'listCounters'>>().toEqualTypeOf<KeyPage<CounterValue>>();
    expectTypeOf<Parameters<TrackingStore['resetCounter']>[2]>().toEqualTypeOf<bigint>();
  });
  it('REQ-SCR-007 Counter allocation: allocateCounter, listCounterAllocations', () => {
    expectTypeOf<Returns<'listCounterAllocations'>>().toEqualTypeOf<CounterAllocation[]>();
  });
  it('REQ-CH-003 Inbound seen: recordInboundSeen returns the first artifact id', () => {
    expectTypeOf<Returns<'recordInboundSeen'>>().toEqualTypeOf<FirstWrite>();
    expectTypeOf<Returns<'getInboundSeen'>>().toEqualTypeOf<InboundSeen | null>();
  });
  it('REQ-ENV-004 Control number: recordControlNumber returns the existing artifact id', () => {
    expectTypeOf<Returns<'recordControlNumber'>>().toEqualTypeOf<FirstWrite>();
    expectTypeOf<Returns<'getControlNumber'>>().toEqualTypeOf<ControlNumber | null>();
  });
  it('REQ-ST-001 State entry: getState, putState with expected version, deleteState', () => {
    expectTypeOf<Returns<'getState'>>().toEqualTypeOf<StateEntry | null>();
    expectTypeOf<Returns<'putState'>>().toEqualTypeOf<StateEntry>();
    expectTypeOf<Parameters<TrackingStore['putState']>[2]>().toEqualTypeOf<number | null>();
  });
  it('CR-095 State entry: incrementState answers the new value or a refusal', () => {
    expectTypeOf<Returns<'incrementState'>>().toEqualTypeOf<StateIncrement>();
    expectTypeOf<Parameters<TrackingStore['incrementState']>[3]>().toEqualTypeOf<{
      by: number;
      max?: number;
      ttlSeconds: number;
    }>();
  });
  it('REQ-ARC-006 Config pointer: getConfigPointer, setConfigPointer with expected version', () => {
    expectTypeOf<Returns<'getConfigPointer'>>().toEqualTypeOf<ConfigPointer | null>();
    expectTypeOf<Parameters<TrackingStore['setConfigPointer']>[2]>().toEqualTypeOf<number | null>();
  });
  it('REQ-ENG-060 CR-035 GSI1, GSI2, GSI3 and GSI5 queries', () => {
    expectTypeOf<Returns<'findByControlRef'>>().toEqualTypeOf<Artifact[]>();
    expectTypeOf<Returns<'listAckDue'>>().toEqualTypeOf<KeyPage<Artifact>>();
    expectTypeOf<Parameters<TrackingStore['listAckDue']>[1]>().toEqualTypeOf<
      0 | 1 | 2 | 3 | 4 | 5 | 6 | 7
    >();
    expectTypeOf<Returns<'listExpiredLeases'>>().toEqualTypeOf<KeyPage<Artifact>>();
    expectTypeOf<Returns<'listStaleQueued'>>().toEqualTypeOf<KeyPage<Artifact>>();
    expectTypeOf<Parameters<TrackingStore['listStaleQueued']>[0]>().toEqualTypeOf<
      Parameters<TrackingStore['listExpiredLeases']>[0]
    >();
  });
  it('CR-036 REQ-TRK-001 listStaleMergeFiles pages GSI5 merge files by RunCounterShard', () => {
    expectTypeOf<Returns<'listStaleMergeFiles'>>().toEqualTypeOf<KeyPage<Artifact>>();
    expectTypeOf<Parameters<TrackingStore['listStaleMergeFiles']>>().toEqualTypeOf<
      Parameters<TrackingStore['listStaleQueued']>
    >();
  });
  it('REQ-ACK-003 CR-034 updateAckState takes an acknowledgement-state change', () => {
    expectTypeOf<Returns<'updateAckState'>>().toEqualTypeOf<Artifact>();
    expectTypeOf<Parameters<TrackingStore['updateAckState']>[2]>().toEqualTypeOf<AckStateChange>();
    expectTypeOf<AckStateChange['to']>().toEqualTypeOf<
      'accepted' | 'partial' | 'rejected' | 'overdue'
    >();
  });
  it('REQ-ENG-005 side effects commit in one call', () => {
    expectTypeOf<Parameters<TrackingStore['commitSideEffects']>[2]>().toEqualTypeOf<SideEffects>();
  });
});

// AC2b: script results carry buffered side effects; the host exposes no write.
describe('REQ-SCR-006 scripts never write to the tracking store directly', () => {
  it('REQ-SCR-006 ScriptResult separates outputs, outcome and buffered side effects', () => {
    expectTypeOf<ScriptResult['sideEffects']>().toEqualTypeOf<SideEffects>();
    expectTypeOf<ScriptResult>().toHaveProperty('outcome');
    expectTypeOf<ScriptResult>().toHaveProperty('outputs');
    expectTypeOf<ScriptResult>().toHaveProperty('emitted');
    expectTypeOf<ScriptResult>().toHaveProperty('chained');
  });
  it('REQ-SCR-014 ScriptHost offers reads only', () => {
    expectTypeOf<keyof ScriptHost>().toEqualTypeOf<
      'codes' | 'counters' | 'state' | 'now' | 'log'
    >();
    expectTypeOf<keyof ScriptHost['counters']>().toEqualTypeOf<'read' | 'allocation'>();
    expectTypeOf<keyof ScriptHost['state']>().toEqualTypeOf<'get'>();
    expectTypeOf<keyof ScriptHost['codes']>().toEqualTypeOf<'lookup' | 'reverse'>();
    expectTypeOf<ScriptHost>().not.toMatchTypeOf<Pick<TrackingStore, 'commitSideEffects'>>();
  });
});
