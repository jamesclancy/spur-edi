import type { Role } from '@spur/domain';
import { createContext, createMockSources, createMockWorld, schema } from '@spur/graphql';
import type { CompiledChannel, CompiledConfig, CompiledRoute } from '@spur/ports';
import { graphql } from 'graphql';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as sourcesModule from '../src/sources/index.ts';
import { buildApi } from '../src/wiring.ts';
import { captureLogger } from './fakes.ts';

// WP-309e AC4: `runRoute` over the sources the wiring builds, on the memory adapter set.

vi.mock('../src/sources/index.ts', async (original) => {
  const actual = await original<typeof import('../src/sources/index.ts')>();
  return { ...actual, realSources: vi.fn(actual.realSources) };
});

// Port 1 on loopback refuses connections; `runRoute` never reaches the database.
const DOWN = 'postgres://spur_app:dev-only@127.0.0.1:1/spur';
const TENANT = '01940000-0000-7000-8000-00000000000a';
const USER = '01940000-0000-7000-8000-000000000101';
const LOCALDIR = '01940000-0000-7000-8000-0000000000c1';
const HTTP_IN = '01940000-0000-7000-8000-0000000000c2';
const POLLED = '01940000-0000-7000-8000-0000000000d1';
const PUSHED = '01940000-0000-7000-8000-0000000000d2';
const RUN_ROUTE = `mutation ($id: ID!) { runRoute(routeId: $id) {
  run { id trigger status } errors { field code } } }`;

const channel = (
  id: string,
  type: string,
  settings: CompiledChannel['settings'],
): CompiledChannel => ({
  id,
  code: `in-${id.slice(-2)}`,
  name: id,
  direction: 'in',
  type,
  settings,
  timezone: 'UTC',
  archive: false,
});

const route = (id: string, channelId: string): CompiledRoute => ({
  id,
  code: `r-${id.slice(-2)}`,
  name: id,
  mode: 'passthrough',
  settings: {} as CompiledRoute['settings'],
  inbound: [
    {
      id: `${id.slice(0, -2)}e${id.slice(-1)}`,
      channelId,
      seq: 1,
      unknownPartnerPolicy: 'error',
    } as CompiledRoute['inbound'][number],
  ],
  outbound: [],
});

/** The API built from a development environment, and its sources for an operator of TENANT. */
async function wiredApi() {
  const realSources = vi.mocked(sourcesModule.realSources);
  realSources.mockClear();
  const api = buildApi({ SPUR_DATABASE_URL: DOWN }, captureLogger());
  onTestFinished(() => api.close());
  const deps = realSources.mock.calls[0]?.[0];
  const forPrincipal = realSources.mock.results[0]?.value as ReturnType<
    typeof sourcesModule.realSources
  >;
  if (deps === undefined || forPrincipal === undefined) throw new Error('realSources not called');
  const config: CompiledConfig = {
    tenantId: TENANT,
    version: 1,
    checksum: 'x',
    builtAt: deps.clock.now().toISOString(),
    alertRules: [],
    webhooks: [],
    routes: [route(POLLED, LOCALDIR), route(PUSHED, HTTP_IN)],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [],
    partners: [],
    partnerGroups: [],
    channels: [
      channel(LOCALDIR, 'localdir', { folder: '/nonexistent/in' }),
      channel(HTTP_IN, 'http-in', {}),
    ],
  };
  await deps.snapshots.publish(TENANT, config);

  const role: Role = 'operator';
  const principal = { kind: 'user' as const, userId: USER, tenantId: TENANT, role };
  // biome-ignore lint/suspicious/noExplicitAny: results are read dynamically per operation
  const runRoute = async (id: string): Promise<any> => {
    const world = createMockWorld();
    const { actions } = forPrincipal(principal);
    if (actions === undefined) throw new Error('the wiring gave no engine actions');
    const contextValue = createContext({
      principal,
      clock: deps.clock,
      world,
      sources: { ...createMockSources(world, TENANT, deps.clock), actions },
      auditWriter: { write: async () => {} },
    });
    return graphql({ schema, source: RUN_ROUTE, variableValues: { id }, contextValue });
  };
  return { deps, runRoute };
}

describe('runRoute through the wired API (WP-309e)', () => {
  it('REQ-ARC-002 Q-302 WP-309e AC4 the channel sources and the run functions share one registry', async () => {
    const { deps } = await wiredApi();
    expect(deps.engine?.channels).toBe(deps.channelRegistry);
  });

  it('REQ-API-009 Q-300 WP-309e AC4 an http-in-only route is a CONFIG_INVALID user error and no run', async () => {
    const { deps, runRoute } = await wiredApi();
    const result = await runRoute(PUSHED);
    expect(result.errors).toBeUndefined();
    expect(result.data.runRoute).toEqual({
      run: null,
      errors: [{ field: ['routeId'], code: 'CONFIG_INVALID' }],
    });
    expect((await deps.tracking.listRuns(TENANT, {})).items).toEqual([]);
  });

  it('REQ-API-009 section 13 WP-309e AC4 a localdir route returns a MANUAL run', async () => {
    const { deps, runRoute } = await wiredApi();
    const result = await runRoute(POLLED);
    expect(result.errors).toBeUndefined();
    expect(result.data.runRoute).toMatchObject({
      run: { trigger: 'MANUAL', status: 'RUNNING' },
      errors: [],
    });
    expect((await deps.tracking.listRuns(TENANT, {})).items).toEqual([
      expect.objectContaining({ trigger: 'manual', routeId: POLLED }),
    ]);
  });
});
