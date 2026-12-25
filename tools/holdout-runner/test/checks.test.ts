import { describe, expect, it } from 'vitest';
import {
  artifactSymptoms,
  busy,
  controlNumberSymptoms,
  describeMatch,
  finalOutboundSymptoms,
  globToRegExp,
  outboundSymptoms,
} from '../src/checks.ts';
import { type Manifest, manifestSchema } from '../src/manifest.ts';
import type { ArtifactView, OutboundFile } from '../src/target.ts';
import { manifest, OUTPUT } from './helpers.ts';

const parse = (over: Record<string, unknown> = {}): Manifest =>
  manifestSchema.parse(manifest(over));
const file = (name: string, body = OUTPUT): OutboundFile => ({ name, bytes: Buffer.from(body) });
const art = (over: Partial<ArtifactView> = {}): ArtifactView => ({
  kind: 'file',
  direction: 'in',
  status: 'ok',
  stage: 'received',
  ackState: 'none',
  filename: 'orders.edi',
  ...over,
});

const isa = (receiver: string, control: string, st = ['0001'], gs = ['1']) =>
  `ISA*00*          *00*          *ZZ*SENDER         *ZZ*${receiver.padEnd(15)}*261221*0930*U*00401*${control}*0*P*>~` +
  gs.map((g) => `GS*ZZ*S*R*20261221*0930*${g}*X*004010~`).join('') +
  st.map((s) => `ST*999*${s}~SE*2*${s}~`).join('') +
  `GE*1*1~IEA*1*${control}~`;

describe('outbound checks (format "Outbound checks")', () => {
  it('AC3a a scenario fails when an outbound file is delivered twice', () => {
    const m = parse();
    const outbound = new Map([['out', [file('order-1.json'), file('order-2.json')]]]);
    const matched = outboundSymptoms(m, outbound, [Buffer.from(OUTPUT)]);
    expect(matched.symptoms).toEqual([]);
    expect(finalOutboundSymptoms(m, outbound, matched.used)).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
    ]);
  });

  it('WP-314c AC3 two files under one name (two AS2 stub sends) are two files: the second fails', () => {
    const m = parse();
    const outbound = new Map([['out', [file('order.json'), file('order.json')]]]);
    const matched = outboundSymptoms(m, outbound, [Buffer.from(OUTPUT)]);
    expect(matched.symptoms).toEqual([]);
    expect(finalOutboundSymptoms(m, outbound, matched.used)).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
    ]);
  });

  it('AC3a a scenario fails when a file appears that neither expect.outbound nor expect.extraOutbound covers', () => {
    const m = parse({
      expect: {
        outbound: [
          { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'byte' },
        ],
        extraOutbound: [{ channel: 'acks', name: 'CONTRL-*' }],
      },
    });
    const outbound = new Map([
      ['out', [file('order.json'), file('stray.txt', 'x')]],
      ['acks', [file('CONTRL-1.edi', 'x'), file('other.edi', 'y'), file('more.edi', 'z')]],
    ]);
    const matched = outboundSymptoms(m, outbound, [Buffer.from(OUTPUT)]);
    expect(finalOutboundSymptoms(m, outbound, matched.used)).toEqual([
      '2 unexpected outbound files on channel acks',
      '1 unexpected outbound file on channel out',
    ]);
  });

  it('AC3a a scenario fails when two interchanges to one receiver share a control number', () => {
    expect(
      controlNumberSymptoms([
        file('a.x12', isa('RECEIVER', '000000001')),
        file('b.x12', isa('RECEIVER', '000000001')),
      ]),
    ).toEqual(['two outbound x12 interchanges to one receiver share a control number']);
    // Other receivers, or other numbers, are fine.
    expect(
      controlNumberSymptoms([
        file('a', isa('ONE', '000000001')),
        file('b', isa('TWO', '000000001')),
      ]),
    ).toEqual([]);
    expect(
      controlNumberSymptoms([
        file('a', isa('ONE', '000000001')),
        file('b', isa('ONE', '000000002')),
        file('c.json'),
      ]),
    ).toEqual([]);
  });

  it('format group and message control numbers do not repeat within one interchange', () => {
    expect(
      controlNumberSymptoms([file('a', isa('R', '000000001', ['0001', '0001'], ['1', '1']))]),
    ).toEqual([
      'an outbound x12 interchange repeats a group control number',
      'an outbound x12 interchange repeats a message control number',
    ]);
    const edifact =
      "UNB+UNOC:3+S:14+R:14+261221:0930+REF'UNH+1+ORDERS:D:96A:UN'UNT+2+1'UNH+1+ORDERS:D:96A:UN'UNT+2+1'UNZ+2+REF'";
    expect(controlNumberSymptoms([file('e', edifact)])).toEqual([
      'an outbound edifact interchange repeats a message control number',
    ]);
  });

  it('format expected outbound files are found by name glob and compare', () => {
    const m = parse({
      expect: {
        outbound: [
          { channel: 'out', name: 'order-?.json', file: 'expected/order.json', compare: 'byte' },
          { channel: 'out', name: 'missing.json', file: 'expected/order.json', compare: 'byte' },
        ],
      },
    });
    const got = outboundSymptoms(m, new Map([['out', [file('order-1.json', '{"x":1}')]]]), [
      Buffer.from(OUTPUT),
      Buffer.from(OUTPUT),
    ]);
    expect(got.symptoms).toEqual([
      'expected outbound file 1 on channel out differs (byte compare)',
      'expected outbound file 2 on channel out not found',
    ]);
    expect(globToRegExp('a.*?(b)').test('a.xyz!(b)')).toBe(true);
    expect(globToRegExp('a.json').test('aXjson')).toBe(false);
  });
});

describe('artifact, acknowledgement and error expectations', () => {
  it('AC5 artifact expectations are checked by match fields, count, status and stage', () => {
    const m = parse({
      expect: {
        artifacts: [
          { match: { kind: 'file', direction: 'in' }, count: 2, status: 'ok' },
          { match: { filename: 'orders.edi' }, status: 'ok', stage: 'parsed' },
          { match: { filename: 'x.edi' }, status: 'ok' },
          { match: { messageType: 'ORDERS', businessRef: 'PO-SECRET' } },
        ],
      },
    });
    expect(
      artifactSymptoms(m, [
        art(),
        art({ status: 'error', errorCode: 'DUPLICATE_FILE', filename: 'x.edi' }),
      ]),
    ).toEqual([
      'artifact kind=file direction=in status expected ok, got error (DUPLICATE_FILE)',
      'artifact filename=orders.edi stage expected parsed, got received',
      'artifact filename=x.edi status expected ok, got error (DUPLICATE_FILE)',
      'artifact messageType=ORDERS businessRef=(given): expected at least 1 match, got 0',
    ]);
    expect(artifactSymptoms(m, [art({ stage: 'parsed' })])[0]).toBe(
      'artifact kind=file direction=in: expected 2 matches, got 1',
    );
  });

  it('AC5 acknowledgement expectations are checked by match fields, count and ackState', () => {
    const m = parse({
      expect: {
        acks: [
          { match: { direction: 'out', channel: 'out' }, ackState: 'accepted' },
          { match: { direction: 'out', channel: 'out2' }, count: 1, ackState: 'rejected' },
        ],
      },
    });
    const outFile = art({ direction: 'out', channel: 'out', ackState: 'expected' });
    expect(artifactSymptoms(m, [outFile])).toEqual([
      'acknowledgement of artifact direction=out channel=out expected accepted, got expected',
      'acknowledgement of artifact direction=out channel=out2: expected 1 match, got 0',
    ]);
    expect(
      artifactSymptoms(m, [
        { ...outFile, ackState: 'accepted' },
        art({ direction: 'out', channel: 'out2', ackState: 'rejected' }),
      ]),
    ).toEqual([]);
  });

  it('AC5 error expectations are checked by match fields, code, tenantCode and count', () => {
    const m = parse({
      expect: {
        errors: [
          { match: { filename: 'orders.edi' }, code: 'DUPLICATE_FILE', count: 1 },
          { match: {}, code: 'MAPPING_FAILED', tenantCode: 'NO_PRICE' },
        ],
      },
    });
    expect(
      artifactSymptoms(m, [
        art({ errorCode: 'DUPLICATE_FILE' }),
        art({ errorCode: 'DUPLICATE_FILE' }),
      ]),
    ).toEqual([
      'error DUPLICATE_FILE on artifact filename=orders.edi: expected 1 match, got 2',
      'error MAPPING_FAILED on artifact (any): expected at least 1 match, got 0',
    ]);
    expect(
      artifactSymptoms(m, [
        art({ errorCode: 'DUPLICATE_FILE' }),
        art({ errorCode: 'MAPPING_FAILED', tenantCode: 'NO_PRICE', filename: 'b' }),
      ]),
    ).toEqual([]);
  });

  it('format busy is true while an artifact is queued or processing', () => {
    expect(busy([art(), art({ status: 'processing' })])).toBe(true);
    expect(busy([art({ status: 'queued' })])).toBe(true);
    expect(busy([art(), art({ status: 'error' })])).toBe(false);
    expect(describeMatch({ controlRef: 'X' })).toBe('controlRef=(given)');
  });
});
