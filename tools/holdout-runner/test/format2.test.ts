import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.ts';
import { FEATURES, featuresOf, unsupported } from '../src/features.ts';
import { loadScenario, loadScenarios, type Manifest } from '../src/manifest.ts';
import { fakeTarget, tempRoot, v2, writeScenario } from './helpers.ts';

/** Runs the CLI on one scenario; the exit code and what it wrote to stderr. */
async function cli(over: Record<string, unknown>, files: Record<string, string> = {}) {
  const root = await tempRoot();
  await writeScenario(root, 'bad', over, files);
  const err: string[] = [];
  const code = await main(['run', '--scenarios', root], {
    env: {},
    out: () => {},
    err: (t) => err.push(t),
    target: async () => fakeTarget(),
  });
  return { code, err: err.join('') };
}

const VALUE = 'value-never-printed';

describe('format 2 manifest (CR-037 sections 1 to 14, WP-314f)', () => {
  it('WP-314f AC2 a format 1 manifest with a format 2 field is rejected with exit 2', async () => {
    for (const [field, value] of [
      ['steps', [{ do: 'drop', channel: 'in', file: 'inbound/orders.edi' }]],
      ['settleSeconds', 3],
      ['exclusive', true],
    ] as const) {
      const { code, err } = await cli({ [field]: value });
      expect(code).toBe(2);
      expect(err).toContain(`(root): unknown field ${field}`);
    }
  });

  it('WP-314f AC2 format 2 with both inbound and steps, or neither, is rejected', async () => {
    const both = await cli(v2({ inbound: [{ channel: 'in', file: 'inbound/orders.edi' }] }));
    expect(both.code).toBe(2);
    expect(both.err).toContain('invalid manifest (steps: give inbound or steps, not both)');
    const neither = await cli(v2({ steps: undefined }));
    expect(neither.err).toContain('invalid manifest (steps: give inbound or steps)');
    // Format 2 with inbound alone keeps the format 1 meaning.
    const root = await tempRoot();
    await writeScenario(root, 'ok', { format: 2 });
    expect((await loadScenarios(root))[0]?.manifest.format).toBe(2);
  });

  it('WP-314f AC2 a duplicate step id is rejected naming the field, not the id', async () => {
    const drop = { do: 'drop', channel: 'in', file: 'inbound/orders.edi', id: VALUE };
    const { code, err } = await cli(v2({ steps: [drop, drop] }));
    expect(code).toBe(2);
    expect(err).toContain('steps.1.id: duplicate step id');
    expect(err).not.toContain(VALUE);
  });

  it('WP-314i Q-550 a match names an artifact id by a capture only: a literal id or an unknown capture is refused at load', async () => {
    const literal = await cli(v2({ expect: { artifacts: [{ match: { id: VALUE }, count: 1 }] } }));
    expect(literal.code).toBe(2);
    expect(literal.err).toContain('expect.artifacts.0.match.id: id takes a captured value only');
    expect(literal.err).not.toContain(VALUE);
    const unknown = await cli(
      v2({ expect: { artifacts: [{ match: { id: '{{capture:nowhere}}' } }] } }),
    );
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('expect.artifacts.0.match.id: capture used before it is defined');
    const inStep = await cli(
      v2({ steps: [{ do: 'wait', until: { errors: [{ match: { id: VALUE }, code: 'X' }] } }] }),
    );
    expect(inStep.err).toContain('steps.0.until.errors.0.match.id: id takes a captured value only');
    // Format 1 has no captures, so it has no id field either.
    const one = await cli({ expect: { artifacts: [{ match: { id: '{{capture:x}}' } }] } });
    expect(one.code).toBe(2);
    expect(one.err).toContain('unknown field id');
    // A defined capture loads.
    const root = await tempRoot();
    await writeScenario(
      root,
      'ok',
      v2({
        steps: [
          { do: 'drop', id: 'd', channel: 'in', file: 'inbound/orders.edi' },
          { do: 'capture', name: 'c', from: { drop: 'd', field: 'artifactId' } },
        ],
        expect: { artifacts: [{ match: { id: '{{capture:c}}' }, count: 1 }] },
      }),
    );
    expect((await loadScenarios(root))[0]?.manifest.format).toBe(2);
  });

  it('WP-314f AC2 a capture used before it is defined is rejected, in a match or a template', async () => {
    const capture = {
      do: 'capture',
      name: 'icn',
      from: { outbound: { channel: 'out', name: '*' }, field: 'ISA:13' },
    };
    const waitOn = {
      do: 'wait',
      until: { artifacts: [{ match: { controlRef: '{{capture:icn}}' } }] },
    };
    const early = await cli(v2({ steps: [waitOn, capture] }));
    expect(early.code).toBe(2);
    expect(early.err).toContain(
      'steps.0.until.artifacts.0.match.controlRef: capture used before it is defined',
    );
    const inExpect = await cli(
      v2({
        expect: { acks: [{ match: { controlRef: '{{capture:icn}}' }, ackState: 'expected' }] },
      }),
    );
    expect(inExpect.err).toContain(
      'expect.acks.0.match.controlRef: capture used before it is defined',
    );
    const template = await cli(
      v2({
        steps: [
          { do: 'drop', channel: 'in', file: 'templates/ack.edi', substitute: true },
          capture,
        ],
      }),
      { 'templates/ack.edi': `ISA*{{capture:icn}}*${VALUE}~` },
    );
    expect(template.code).toBe(2);
    expect(template.err).toContain('steps.0.file: capture used before it is defined');
    expect(template.err).not.toContain(VALUE);
    // After the capture, both are fine; without substitute, tokens are bytes like any other.
    const root = await tempRoot();
    await writeScenario(
      root,
      'ok',
      v2({
        steps: [
          { do: 'drop', channel: 'in', file: 'templates/ack.edi' },
          capture,
          waitOn,
          { do: 'drop', channel: 'in', file: 'templates/ack.edi', substitute: true },
        ],
        expect: { artifacts: [{ match: { controlRef: '{{capture:icn}}' } }] },
      }),
      { 'templates/ack.edi': 'ISA*{{capture:icn}}~' },
    );
    await expect(loadScenarios(root)).resolves.toHaveLength(1);
    const dup = await cli(v2({ steps: [capture, capture] }));
    expect(dup.err).toContain('steps.1.name: duplicate capture name');
  });

  it('WP-314f AC2 an unknown token is rejected naming the field, not the token', async () => {
    const bound = await cli(
      v2({
        channels: {
          sftp: {
            settings: { inboundPath: `/upload/{tenant}/${VALUE}`, host: '{twin.host}' },
            prepare: { folders: ['/upload/{scenario}/in', '/x/{oops'] },
          },
        },
      }),
    );
    expect(bound.code).toBe(2);
    expect(bound.err).toContain('channels.sftp.settings.inboundPath: unknown token');
    expect(bound.err).toContain('channels.sftp.prepare.folders.1: unknown token');
    expect(bound.err).not.toContain('{tenant}');
    expect(bound.err).not.toContain(VALUE);
    const inMatch = await cli(
      v2({ expect: { artifacts: [{ match: { filename: `{{captur:${VALUE}}}` } }] } }),
    );
    expect(inMatch.err).toContain('expect.artifacts.0.match.filename: unknown token');
    expect(inMatch.err).not.toContain(VALUE);
    const inTemplate = await cli(
      v2({ steps: [{ do: 'drop', channel: 'in', file: 't.edi', substitute: true }] }),
      { 't.edi': '{{capture:Not_A_Name}}' },
    );
    expect(inTemplate.err).toContain('steps.0.file: unknown token');
  });

  it('WP-314f AC2 a wait holds exactly one expectation with one entry', async () => {
    const art = { match: { kind: 'file' } };
    for (const until of [{}, { artifacts: [art, art] }, { artifacts: [art], acks: [] }]) {
      const { code, err } = await cli(v2({ steps: [{ do: 'wait', until }] }));
      expect(code).toBe(2);
      expect(err).toContain(
        'steps.0.until: wait.until holds exactly one expectation with one entry',
      );
    }
  });

  it('WP-314f AC2 every path of a format 2 manifest stays inside the scenario folder', async () => {
    const cases = [
      { steps: [{ do: 'drop', channel: 'in', file: '../outside.edi' }] },
      {
        channels: { c: { prepare: { files: [{ file: '/etc/passwd', name: 'p' }] } } },
      },
      { expect: { archives: [{ channel: 'c', name: '*', file: '../x', compare: 'byte' }] } },
      {
        steps: [
          {
            do: 'wait',
            until: { outbound: [{ channel: 'o', name: '*', file: '../x', compare: 'byte' }] },
          },
        ],
      },
    ];
    for (const over of cases) {
      const { code, err } = await cli(v2(over));
      expect(code).toBe(2);
      expect(err).toContain('a manifest path leaves the scenario folder');
    }
    const missing = await cli(v2({ steps: [{ do: 'drop', channel: 'in', file: 'nope.edi' }] }));
    expect(missing.err).toContain('a file the manifest names is missing');
    const badAddress = await cli(
      v2({
        steps: [
          {
            do: 'capture',
            name: 'x',
            from: { outbound: { channel: 'o', name: '*' }, field: 'A[0]:1' },
          },
        ],
      }),
    );
    expect(badAddress.err).toContain('ignore entry index starts at 1');
  });

  it('WP-314f AC2 per-kind rules of actions and faults name the field', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [
        { do: 'action', action: 'discard', target: { match: {} } },
        'steps.0.reason: discard needs a reason',
      ],
      [
        { do: 'action', action: 'retry', target: { route: 'r' } },
        'steps.0.target: the retry action needs target.match',
      ],
      [
        { do: 'action', action: 'runRoute', target: { route: 'r' }, reason: 'x' },
        'steps.0.reason: only discard takes a reason',
      ],
      [
        { do: 'action', action: 'retry', target: { match: {} }, channel: 'c' },
        'steps.0.channel: only resend takes a channel',
      ],
      [
        { do: 'action', action: 'retry', target: { match: {} }, code: 'X' },
        'steps.0.code: code goes with expect test-failed or refused',
      ],
      [
        { do: 'action', action: 'retry', target: { match: {} }, expect: 'test-failed' },
        'steps.0.expect: test-failed goes with testChannel',
      ],
      [
        { do: 'fault', fault: 'channel', channel: 'c', mode: 'slow' },
        'steps.0.latencyMs: required for this fault',
      ],
      [
        { do: 'fault', fault: 'worker', state: 'stopped', channel: 'c' },
        'steps.0.channel: not a field of this fault',
      ],
      [{ do: 'fault', fault: 'worker' }, 'steps.0.state: required for this fault'],
      [
        {
          do: 'drop',
          channel: 'in',
          file: 'inbound/orders.edi',
          http: { headers: { 'X-Spur-Api-Key': 'k' } },
        },
        'steps.0.http.headers',
      ],
      [
        {
          do: 'drop',
          channel: 'in',
          file: 'inbound/orders.edi',
          id: 'a',
          http: { sameArtifactAs: 'b' },
        },
        'steps.0.http.sameArtifactAs: names no earlier drop step',
      ],
      [
        { do: 'capture', name: 'x', from: { drop: 'nope', field: 'artifactId' } },
        'steps.0.from.drop: names no earlier drop step',
      ],
    ];
    for (const [step, message] of cases) {
      const { code, err } = await cli(v2({ steps: [step] }));
      expect(code, message).toBe(2);
      expect(err).toContain(message);
    }
    const archive = await cli(
      v2({ expect: { archives: [{ channel: 'c', name: '*', file: 'expected/order.json' }] } }),
    );
    expect(archive.err).toContain('expect.archives.0.compare: file and compare go together');
  });

  it('WP-314f AC2 a manifest using every format 2 field loads, and lists its features', async () => {
    const root = await tempRoot();
    const match = { kind: 'file', direction: 'out' };
    const full = v2({
      settleSeconds: 2,
      exclusive: true,
      tenant: { settings: { defaultAckSlaMinutes: 60 } },
      channels: {
        sftp: {
          settings: {
            inboundPath: '/upload/{scenario}/in',
            host: '{twin.host}',
            port: '{twin.port}',
          },
          prepare: {
            folders: ['/upload/{scenario}/in'],
            files: [
              { file: 'inbound/orders.edi', name: 'left.edi', folder: '/upload/{scenario}/in' },
            ],
          },
        },
        hook: { settings: { url: '{twin.url}/hook' } },
      },
      steps: [
        {
          do: 'drop',
          id: 'first',
          channel: 'in',
          file: 'inbound/orders.edi',
          http: {
            auth: 'wrong',
            headers: { 'X-Trace': '1' },
            idempotencyKey: 'k',
            expectStatus: 401,
          },
        },
        {
          do: 'drop',
          id: 'again',
          channel: 'in',
          file: 'inbound/orders.edi',
          http: { sameArtifactAs: 'first' },
          delaySeconds: 1,
        },
        { do: 'capture', name: 'art', from: { drop: 'first', field: 'artifactId' } },
        { do: 'capture', name: 'ref', from: { artifact: match, field: 'businessRef' } },
        {
          do: 'wait',
          until: {
            events: [
              {
                match: { controlRef: '{{capture:ref}}' },
                level: 'warn',
                code: 'AS2_MDN',
                data: { k: '*' },
              },
            ],
          },
          timeoutSeconds: 5,
        },
        {
          do: 'wait',
          until: { runs: [{ match: { trigger: 'manual', route: 'r' }, status: 'ok' }] },
        },
        {
          do: 'wait',
          until: {
            channels: [
              {
                channel: 'c',
                failures: { min: 1 },
                lastSuccess: 'unset',
                errorCode: 'CHANNEL_AUTH',
              },
            ],
          },
        },
        {
          do: 'wait',
          until: {
            remote: [{ channel: 'c', name: '*', state: 'absent', folder: '/done/{scenario}' }],
          },
        },
        {
          do: 'action',
          action: 'resend',
          target: { match, count: 1 },
          channel: 'c',
          as: 'operator',
          via: 'api',
        },
        {
          do: 'action',
          action: 'testChannel',
          target: { channel: 'c' },
          expect: 'test-failed',
          code: 'CHANNEL_AUTH',
        },
        { do: 'action', action: 'publishMapping', target: { mapping: 'm' }, as: 'developer' },
        {
          do: 'action',
          action: 'discard',
          target: { match },
          reason: 'holdout',
          as: 'viewer',
          expect: 'forbidden',
        },
        {
          do: 'console',
          as: 'operator',
          input: 'keyboard',
          theme: 'dark',
          journey: [
            { goto: { screen: 'errors' } },
            { goto: { item: { type: 'partner', code: 'p' } } },
            { goto: { trace: { match } } },
            { see: { role: 'row', name: '*X*', count: 1 } },
            { notSee: { role: 'button', name: 'Discard' } },
            { click: { role: 'button', name: 'Retry' } },
            { fill: { label: 'Reason', text: 'x' } },
            { select: { label: 'Partner', option: 'P' } },
            { check: { label: 'A' } },
            { uncheck: { label: 'A' } },
            { press: 'Enter' },
            { audit: {} },
          ],
        },
        { do: 'fault', fault: 'worker', state: 'stopped' },
        {
          do: 'fault',
          fault: 'channel',
          channel: 'sftp',
          mode: 'slow',
          latencyMs: 100,
          bytesPerSecond: 10,
        },
        { do: 'fault', fault: 'channel', channel: 'hook', mode: 'status', status: 503, times: 3 },
        { do: 'fault', fault: 'channel', channel: 'as2', mode: 'mdn', mdn: 'negative' },
        { do: 'fault', fault: 'channel', channel: 'sftp', mode: 'cut', afterBytes: 10 },
        { do: 'fault', fault: 'channel', channel: 'sftp', mode: 'clear' },
        { do: 'clock', advanceSeconds: 3600 },
        { do: 'housekeeping' },
        // WP-837 (CR-093 sections 4 and 5).
        { do: 'sync', endpoint: 'validate', file: 'inbound/orders.edi', grammar: 'ORDERS' },
        { do: 'mcp', tool: 'list_errors', expect: { noPayload: true } },
      ],
      webhooks: [{ name: 'erp', events: ['sent'] }],
      tenantSettings: { mcpPayloadAccess: true },
      expect: {
        webhooks: [{ subscription: 'erp', match: { event: 'sent' } }],
        outbound: [
          {
            channel: 'out',
            name: '*',
            file: 'expected/order.json',
            compare: 'semantic',
            order: 'unordered',
            ignore: ['DTM:2?'],
            grammar: 'csv/orders/1',
            http: { method: 'PUT', headers: { 'content-type': '*json*' } },
          },
        ],
        acks: [{ match, ackState: 'none' }],
        archives: [
          { channel: 'c', name: '*', count: 1, file: 'expected/order.json', compare: 'byte' },
        ],
      },
    });
    await writeScenario(root, 'full', full);
    const [scenario] = await loadScenarios(root);
    const m = scenario?.manifest as Manifest;
    expect(featuresOf(m)).toEqual(Object.keys(FEATURES));
    // A later package flips its entry; this build implements drop, wait, capture and settle.
    expect(unsupported(m)).not.toContain('step drop');
    expect(unsupported(m, { ...FEATURES, 'step action': false })).toContain('step action');
    // WP-314l switched the action step on.
    expect(unsupported(m)).not.toContain('step action');
    expect(await readFile(join(scenario?.folder ?? '', 'scenario.json'), 'utf8')).toContain(
      '"format":2',
    );
  });

  it('WP-314f AC6 format 1 and plain format 2 scenarios use no gated feature', async () => {
    const root = await tempRoot();
    const one = await writeScenario(root, 'one');
    const two = await writeScenario(
      root,
      'two',
      v2({ settleSeconds: 0, expect: { outbound: [] } }),
    );
    expect(featuresOf((await loadScenario(one, 'A')).manifest)).toEqual([]);
    expect(unsupported((await loadScenario(two, 'A')).manifest)).toEqual([]);
  });
});
